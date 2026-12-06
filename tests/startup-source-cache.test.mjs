import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { createRuntimeCapsule } from '../scripts/create-runtime-capsule.mjs'
import { startSourceCache } from '../launcher/startup-source-cache.mjs'

test('startup cache preserves ESM, CommonJS and JSON, leaves profile files alone and releases hooks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-source-cache-'))
  try {
    const app = path.join(root, 'build')
    await mkdir(path.join(app, 'node_modules', 'fixture'), { recursive: true })
    const sources = { 'package.json': '{"type":"module"}', 'main.mjs': 'export default 41', 'legacy.cjs': 'module.exports = require("./nested/main.js")', 'nested/package.json': '{}', 'nested/main.js': 'module.exports = require("./child.js")', 'nested/child.js': 'module.exports = 7', 'esm.js': 'export default 43', 'data.json': '{"answer":42}' }
    for (const [name, source] of Object.entries(sources)) { await mkdir(path.dirname(path.join(app, 'node_modules', 'fixture', name)), {recursive:true}); await writeFile(path.join(app, 'node_modules', 'fixture', name), source) }
    const manifest = await createRuntimeCapsule(app, path.join(root, 'runtime/DSH-App.dshpack'), path.join(root, 'runtime-capsule.json'), { level: 1 })
    const runtime = path.join(root, manifest.sha256)
    const target = path.join(runtime, 'app/node_modules/fixture')
    await mkdir(target, { recursive: true })
    for (const [name, source] of Object.entries(sources)) { await mkdir(path.dirname(path.join(target, name)), {recursive:true}); await writeFile(path.join(target, name), name.endsWith('package.json') ? source : name === 'data.json' ? '{"answer":0}' : 'throw Error("disk source read")') }
    const mutable = path.join(root, 'profile.mjs')
    await writeFile(mutable, 'export default 99')
    const alias = path.join(root, 'root-alias')
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const code = `import assert from 'node:assert/strict';
      import {startSourceCache} from ${JSON.stringify(new URL('../launcher/startup-source-cache.mjs', import.meta.url).href)};
      const cache=startSourceCache(${JSON.stringify(root)},${JSON.stringify(path.join(alias, manifest.sha256))},{});
      assert.equal(cache.result.status,'ready');
      assert.equal((await import(${JSON.stringify(pathToFileURL(path.join(target, 'main.mjs')).href)})).default,41);
      assert.equal((await import(${JSON.stringify(pathToFileURL(path.join(target, 'legacy.cjs')).href)})).default,7);
      assert.equal((await import(${JSON.stringify(pathToFileURL(path.join(target, 'data.json')).href)},{with:{type:'json'}})).default.answer,42);
      assert.equal((await import(${JSON.stringify(pathToFileURL(mutable).href)})).default,99);
      await assert.rejects(import(${JSON.stringify(pathToFileURL(path.join(target, 'data.json')).href + '?no-attribute')}),{code:'ERR_IMPORT_ATTRIBUTE_MISSING'});
      assert.equal((await import(${JSON.stringify(pathToFileURL(path.join(target, 'esm.js')).href)})).default,43);
      const done = cache.finish();
      assert.equal(done.hits,6);
      assert.ok(Number.isFinite(done.firstHitMs) && done.firstHitMs >= 0, 'the first served module is timed');
      assert.ok(done.lastHitMs >= done.firstHitMs, 'the hit window spans the import');
      await assert.rejects(import(${JSON.stringify(pathToFileURL(path.join(target, 'main.mjs')).href + '?after')}),/disk source read/);`
    execFileSync(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true })
    await writeFile(path.join(root, 'runtime/DSH-App.dshpack'), 'damaged')
    const corrupt = startSourceCache(root, runtime, {})
    assert.equal(corrupt.result.status, 'fallback')
    assert.equal(corrupt.result.reason, 'capsule-integrity')
    corrupt.finish()
    // A fresh runtime was already verified during extraction. Reading the
    // capsule again is unnecessary; an explicit diagnostic request still reads it.
    const fresh = startSourceCache(root, runtime, { DSH_PORTABLE_RUNTIME_FRESH: '1' })
    assert.equal(fresh.result.status, 'skipped')
    assert.equal(fresh.result.reason, 'fresh-runtime')
    fresh.finish()
    const forced = startSourceCache(root, runtime, { DSH_PORTABLE_RUNTIME_FRESH: '1', DSH_PORTABLE_STARTUP_SOURCE_CACHE: '1' })
    assert.equal(forced.result.status, 'fallback')
    assert.equal(forced.result.reason, 'capsule-integrity')
    forced.finish()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('missing capsule falls back and explicit disable does not read one', () => {
  const fallback = startSourceCache(path.join(os.tmpdir(), 'missing-dsh-capsule'), 'runtime', {})
  assert.equal(fallback.result.status, 'fallback')
  fallback.finish()
  assert.equal(startSourceCache('', '', { DSH_PORTABLE_STARTUP_SOURCE_CACHE: '0' }).result.status, 'skipped')
})

test('modules loaded by one start are packed for the next, which skips the capsule and rejects a tampered pack', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-source-pack-'))
  try {
    const app = path.join(root, 'build')
    const modules = path.join(app, 'node_modules', 'fixture')
    await mkdir(modules, { recursive: true })
    await writeFile(path.join(modules, 'package.json'), '{}')
    // 60 small modules: the pack is only worth writing for a real start, which loads hundreds.
    for (let index = 0; index < 60; index++) await writeFile(path.join(modules, `m${index}.js`), `module.exports = ${index}`)
    const manifest = await createRuntimeCapsule(app, path.join(root, 'runtime/DSH-App.dshpack'), path.join(root, 'runtime-capsule.json'), { level: 1 })
    const runtime = path.join(root, manifest.sha256)
    const target = path.join(runtime, 'app/node_modules/fixture')
    await mkdir(target, { recursive: true })
    await writeFile(path.join(target, 'package.json'), '{}')
    // The disk copies differ so every served value proves where the bytes came from.
    for (let index = 0; index < 60; index++) await writeFile(path.join(target, `m${index}.js`), `module.exports = -${index}`)
    const cacheDir = path.join(root, 'data', 'cache')
    const driver = (extra = '', env = {}) => `import assert from 'node:assert/strict';
      import {startSourceCache} from ${JSON.stringify(new URL('../launcher/startup-source-cache.mjs', import.meta.url).href)};
      const cache=startSourceCache(${JSON.stringify(root)},${JSON.stringify(runtime)},${JSON.stringify(env)},{cacheDir:${JSON.stringify(cacheDir)}});
      console.log(JSON.stringify(cache.result));
      for (let i=0;i<60;i++) assert.equal((await import(${JSON.stringify(pathToFileURL(target).href + '/m')}+i+'.js')).default, i);
      ${extra}
      console.log(JSON.stringify(cache.finish()));
      await new Promise(resolve => setTimeout(resolve, 500));`
    const run = code => execFileSync(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true, encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line))
    const first = run(driver())
    assert.equal(first[0].source, 'capsule')
    assert.equal(first[1].hits, 60)
    const { readdirSync, readFileSync, writeFileSync } = await import('node:fs')
    const names = readdirSync(cacheDir)
    assert.equal(names.filter(name => name.endsWith('.pack')).length, 1, 'the first start wrote a pack')
    // Remove the capsule: the second start can only succeed from the pack.
    await rm(path.join(root, 'runtime/DSH-App.dshpack'))
    const second = run(driver())
    assert.equal(second[0].status, 'ready')
    assert.equal(second[0].source, 'pack')
    assert.equal(second[1].hits, 60)
    assert.equal(run(driver('', { DSH_PORTABLE_RUNTIME_FRESH: '1' }))[0].source, 'pack')
    // A modified pack fails its hash check, and with no capsule the cache then steps aside entirely.
    const packFile = path.join(cacheDir, names.find(name => name.endsWith('.pack')))
    const bytes = readFileSync(packFile)
    bytes[bytes.length - 1] ^= 0xff
    writeFileSync(packFile, bytes)
    const third = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import {startSourceCache} from ${JSON.stringify(new URL('../launcher/startup-source-cache.mjs', import.meta.url).href)};
      const cache=startSourceCache(${JSON.stringify(root)},${JSON.stringify(runtime)},{},{cacheDir:${JSON.stringify(cacheDir)}});
      console.log(JSON.stringify(cache.result)); cache.finish()`], { windowsHide: true, encoding: 'utf8' })
    assert.equal(JSON.parse(third).status, 'fallback')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('source cache pre-indexes profile node_modules keyed by capsule/profile state and caches ESM resolves', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-source-profile-index-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = path.join(root, 'build')
  const pkgA = path.join(app, 'node_modules', 'pkg-a')
  const pkgB = path.join(app, 'node_modules', 'pkg-b')
  await mkdir(pkgA, { recursive: true })
  await mkdir(pkgB, { recursive: true })
  await writeFile(path.join(pkgA, 'package.json'), JSON.stringify({ name: 'pkg-a', type: 'module', exports: { '.': './index.mjs' } }))
  await writeFile(path.join(pkgA, 'index.mjs'), 'import { b } from "pkg-b"; import { helper } from "./helper.mjs"; export default b + helper')
  await writeFile(path.join(pkgA, 'helper.mjs'), 'import { b } from "pkg-b"; export const helper = b + 1')
  await writeFile(path.join(pkgB, 'package.json'), JSON.stringify({ name: 'pkg-b', type: 'module', exports: { '.': './index.mjs' } }))
  await writeFile(path.join(pkgB, 'index.mjs'), 'export const b = 20')

  const manifest = await createRuntimeCapsule(app, path.join(root, 'runtime/DSH-App.dshpack'), path.join(root, 'runtime-capsule.json'), { level: 1 })
  const runtime = path.join(root, manifest.sha256)
  for (const [pkg, files] of [
    ['pkg-a', { 'package.json': '{"name":"pkg-a","type":"module","exports":{".":"./index.mjs"}}', 'index.mjs': 'throw Error("disk")', 'helper.mjs': 'throw Error("disk")' }],
    ['pkg-b', { 'package.json': '{"name":"pkg-b","type":"module","exports":{".":"./index.mjs"}}', 'index.mjs': 'throw Error("disk")' }],
  ]) {
    const dir = path.join(runtime, 'app', 'node_modules', pkg)
    await mkdir(dir, { recursive: true })
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content)
  }

  const profileDir = path.join(root, 'data', 'dsh-home', 'profiles', 'web')
  const scopedPlugin = path.join(profileDir, 'node_modules', '@scope', 'demo')
  const unscopedPlugin = path.join(profileDir, 'node_modules', 'alpha-plugin')
  await mkdir(scopedPlugin, { recursive: true })
  await mkdir(unscopedPlugin, { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@scope/demo': '1.0.0' } }))
  await writeFile(path.join(scopedPlugin, 'index.mjs'), 'export const value = "fresh-v1"')
  await writeFile(path.join(unscopedPlugin, 'package.json'), JSON.stringify({ name: 'alpha-plugin', version: '1.0.0' }))

  const cacheDir = path.join(root, 'data', 'cache')
  const driver = `import assert from 'node:assert/strict';
    import { startSourceCache } from ${JSON.stringify(new URL('../launcher/startup-source-cache.mjs', import.meta.url).href)};
    const cache = startSourceCache(${JSON.stringify(root)}, ${JSON.stringify(runtime)}, {}, { cacheDir: ${JSON.stringify(cacheDir)}, stateRoot: ${JSON.stringify(root)} });
    assert.equal(cache.result.status, 'ready');
    assert.equal((await import(${JSON.stringify(pathToFileURL(path.join(runtime, 'app/node_modules/pkg-a/index.mjs')).href)})).default, 41);
    const plugin = await import(${JSON.stringify(pathToFileURL(path.join(scopedPlugin, 'index.mjs')).href)});
    console.log(JSON.stringify({ pluginValue: plugin.value, ...cache.finish() }));`

  const first = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', driver], { windowsHide: true, encoding: 'utf8' }).trim())
  assert.equal(first.pluginValue, 'fresh-v1')
  assert.equal(first.profileReady, true)
  assert.equal(first.profilePackages, 2)
  assert.match(first.profileStateKey, /^[a-f0-9]{16}$/)
  assert.equal(first.profileIndexReused, false)
  assert.ok(first.resolveCalls >= 3)
  assert.ok(first.resolveCacheHits >= 2, 'relative fast-path + package-scoped bare specifier memoization')
  assert.ok(first.loadCalls >= 4)
  assert.ok(first.profileModuleMisses >= 1)

  const second = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', driver], { windowsHide: true, encoding: 'utf8' }).trim())
  assert.equal(second.profileReady, true)
  assert.equal(second.profilePackages, 2)
  assert.equal(second.profileStateKey, first.profileStateKey)
  assert.equal(second.profileIndexReused, true)

  // Mutate profile plugin & add package: profile code stays fresh and profileStateKey invalidates cleanly.
  await writeFile(path.join(scopedPlugin, 'index.mjs'), 'export const value = "fresh-v2"')
  await mkdir(path.join(profileDir, 'node_modules', 'beta-plugin'), { recursive: true })
  const third = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', driver], { windowsHide: true, encoding: 'utf8' }).trim())
  assert.equal(third.pluginValue, 'fresh-v2')
  assert.equal(third.profilePackages, 3)
  assert.notEqual(third.profileStateKey, first.profileStateKey)
  assert.equal(third.profileIndexReused, false)
})

test('portable-host and startup-trace record granular official-dsh-import subphases without blocking startup', { skip: process.platform !== 'win32' }, async (t) => {
  const { readFile } = await import('node:fs/promises')
  const { spawn } = await import('node:child_process')
  const { randomUUID } = await import('node:crypto')
  const { beginStartupTrace, createStartupSubphaseTracker } = await import('../launcher/startup-trace.mjs')

  const traceRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-subphase-unit-'))
  t.after(() => rm(traceRoot, { recursive: true, force: true }))
  const unitTrace = beginStartupTrace(traceRoot, { startupId: 'e'.repeat(32), startedAt: Date.now() })
  const tracker = createStartupSubphaseTracker(unitTrace, 'portable-host')
  tracker.begin('cordis-import')
  tracker.complete('cordis-import')
  tracker.begin('profile-resolve')
  tracker.complete('profile-resolve')
  tracker.begin('plugins-load')
  tracker.complete('plugins-load')
  tracker.begin('server-listen')
  tracker.complete('server-listen', { port: 3080 })
  const summary = tracker.summary()
  assert.equal(summary.subphaseCount, 4)
  assert.ok(summary.cordisImportMs >= 0 && summary.profileResolveMs >= 0 && summary.pluginsLoadMs >= 0 && summary.serverListenMs >= 0)
  assert.match(summary.subphases, /^cordis-import:\d+ms,profile-resolve:\d+ms,plugins-load:\d+ms,server-listen:\d+ms$/)

  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-host-subphases-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const profilePlugin = path.join(temp, 'data', 'dsh-home', 'profiles', 'web', 'node_modules', 'sample-plugin', 'index.mjs')
  await mkdir(path.dirname(profilePlugin), { recursive: true })
  await writeFile(profilePlugin, 'export const loaded = true\n')

  const fakeDsh = path.join(temp, 'fake-dsh.mjs')
  await writeFile(fakeDsh, `
    import http from 'node:http'
    import { pathToFileURL } from 'node:url'
    export async function runCli() {
      await import(${JSON.stringify(pathToFileURL(profilePlugin).href)})
      const server = http.createServer((_req, res) => res.end('ok'))
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      process.on('SIGTERM', () => { server.close(); process.exit(0) })
      setInterval(() => {}, 1000)
    }
  `)

  const hostPath = path.join(path.resolve(import.meta.dirname, '..'), 'launcher', 'portable-host.mjs')
  const pipe = `\\\\.\\pipe\\dsh-subphases-${process.pid}-${randomUUID()}`
  const token = randomUUID()
  const startupId = 'f'.repeat(32)
  const child = spawn(process.execPath, [hostPath, fakeDsh], {
    env: {
      ...process.env,
      DSH_PORTABLE_CONTROL_PIPE: pipe,
      DSH_PORTABLE_CONTROL_TOKEN: token,
      DSH_PORTABLE_STATE_ROOT: temp,
      DSH_PORTABLE_STARTUP_ID: startupId,
      DSH_PORTABLE_STARTUP_STARTED_AT: String(Date.now()),
    },
    stdio: 'ignore',
    windowsHide: true,
  })
  t.after(() => child.kill())

  const traceFile = path.join(temp, 'data', 'logs', 'startup-latest.jsonl')
  const deadline = Date.now() + 8000
  let rawTrace = ''
  while (Date.now() < deadline) {
    rawTrace = await readFile(traceFile, 'utf8').catch(() => '')
    if (rawTrace.includes('official-dsh-import-complete')) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.match(rawTrace, /official-dsh-import-complete/)

  await new Promise((resolve, reject) => {
    const http = globalThis.fetch
    void http
    import('node:http').then(({ default: nodeHttp }) => {
      const req = nodeHttp.request({ socketPath: pipe, path: '/shutdown', method: 'POST', headers: { authorization: `Bearer ${token}` } }, res => {
        res.resume(); res.once('end', resolve)
      })
      req.once('error', reject)
      req.end()
    })
  })
  await new Promise(resolve => child.once('exit', resolve))

  const events = (await readFile(traceFile, 'utf8')).trim().split('\n').map(JSON.parse)
  const subphaseEvents = events.filter(event => event.phase === 'official-dsh-subphase')
  assert.deepEqual(
    subphaseEvents.map(event => event.subphase),
    ['cordis-import', 'profile-resolve', 'plugins-load', 'server-listen'],
  )
  for (const event of subphaseEvents) {
    assert.ok(Number.isFinite(event.offsetMs) && event.offsetMs >= 0)
    assert.ok(Number.isFinite(event.endOffsetMs) && event.endOffsetMs >= event.offsetMs)
    assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 0)
  }
  const complete = events.find(event => event.phase === 'official-dsh-import-complete')
  assert.ok(Number.isFinite(complete.cordisImportMs) && complete.cordisImportMs >= 0)
  assert.ok(Number.isFinite(complete.profileResolveMs) && complete.profileResolveMs >= 0)
  assert.ok(Number.isFinite(complete.pluginsLoadMs) && complete.pluginsLoadMs >= 0)
  assert.ok(Number.isFinite(complete.serverListenMs) && complete.serverListenMs >= 0)
  assert.equal(complete.sourceCacheStatus, 'skipped')
  assert.ok(Number.isFinite(complete.esmLoadCalls) && complete.esmLoadCalls >= 0)
})
