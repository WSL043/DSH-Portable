import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, utimes, access, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { cleanRetainedStorage } from '../launcher/storage-maintenance.mjs'
import { acquireRuntimeLease } from '../launcher/runtime-capsule.mjs'

test('manual cleanup uses the official writer lock and retains dependency and backup data', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'portable-manual-clean-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const runtimeRoot = fileURLToPath(new URL('..', import.meta.url))
  const profile = path.join(root, 'data/dsh-home/profiles/web')
  const old = path.join(profile, '.plugin-manager/logs/operation-AAAAAA/pnpm.log')
  const recent = path.join(profile, '.plugin-manager/logs/operation-BBBBBB/pnpm.log')
  const retained = ['data/pnpm-store/blob', 'data/backups/keep', 'data/recovery/keep', 'data/browser/Cookies', 'workspace/keep']
  for (const filename of [old, recent, path.join(profile, 'package.json'), ...retained.map(name => path.join(root, name))]) {
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, filename.endsWith('package.json') ? '{}' : 'sentinel')
  }
  const age = new Date(Date.now() - 30 * 86400000)
  await utimes(old, age, age)
  const requireRuntime = createRequire(path.join(runtimeRoot, 'app/package.json'))
  const { withFileLock } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-atomic-write')).href)
  await withFileLock(path.join(profile, 'package.json'), async () => {
    const result = await cleanRetainedStorage({ root, runtimeRoot })
    assert.equal(result.complete, false)
    assert.equal(result.deferred, 1)
    assert.equal(result.logs, 0)
    await access(old)
  })
  const result = await cleanRetainedStorage({ root, runtimeRoot })
  assert.equal(result.complete, true)
  assert.equal(result.logs, 1)
  await assert.rejects(access(old), { code: 'ENOENT' })
  await access(recent)
  for (const name of retained) assert.equal(await readFile(path.join(root, name), 'utf8'), 'sentinel')
  assert.equal((await cleanRetainedStorage({ root, runtimeRoot })).logs, 0)
})

test('partial cleanup keeps real progress, sanitizes errors and still attempts independent logs', async () => {
  const result = await cleanRetainedStorage({ root: '.' }, {
    cleanRuntime: async () => { throw Object.assign(new Error('private path and credential'), { code: 'EACCES' }) },
    cleanLogs: async () => ({ removed: 2, deferred: 1, limited: true }),
  })
  assert.equal(result.logs, 2)
  assert.equal(result.complete, false)
  assert.equal(result.limited, true)
  assert.deepEqual(result.failures, [{ component: 'runtime', code: 'EACCES' }])
  assert.doesNotMatch(JSON.stringify(result), /private path/)
})

test('portable cache mode also reclaims unleased legacy system runtime caches while preserving active leases', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'portable-legacy-cache-clean-'))
  const localAppData = path.join(root, 'local-appdata')
  const portableRoot = path.join(root, 'portable')
  t.after(() => rm(root, { recursive: true, force: true }))

  const currentHash = 'a'.repeat(64)
  const staleHash = 'b'.repeat(64)
  const leasedHash = 'c'.repeat(64)
  await mkdir(path.join(portableRoot, 'data', 'cache', 'runtime-cache', currentHash), { recursive: true })
  await writeFile(path.join(portableRoot, 'portable-cache.flag'), '1\n')
  await writeFile(path.join(portableRoot, 'runtime-capsule.json'), JSON.stringify({
    schemaVersion: 1,
    format: 'dshpack-zstd-v1',
    sha256: currentHash,
    filename: 'runtime/DSH-App.dshpack',
    platform: process.platform,
    arch: process.arch,
    required: ['app/package.json'],
  }))

  const legacyParent = path.join(localAppData, 'DSH-Portable', 'runtime-cache')
  const legacyCurrent = path.join(legacyParent, currentHash)
  const legacyStale = path.join(legacyParent, staleHash)
  const legacyLeased = path.join(legacyParent, leasedHash)
  await mkdir(legacyCurrent, { recursive: true })
  await mkdir(legacyStale, { recursive: true })
  await mkdir(legacyLeased, { recursive: true })
  await writeFile(path.join(legacyCurrent, 'sentinel.txt'), 'old C-drive copy')
  await writeFile(path.join(legacyStale, 'sentinel.txt'), 'older C-drive copy')
  await writeFile(path.join(legacyLeased, 'sentinel.txt'), 'leased C-drive copy')
  const releaseLease = await acquireRuntimeLease(legacyLeased)
  t.after(() => releaseLease())

  const result = await cleanRetainedStorage({ root: portableRoot }, {
    env: { ...process.env, LOCALAPPDATA: localAppData, DSH_PORTABLE_RUNTIME_CACHE: '', DSH_PORTABLE_WEBVIEW_CACHE: '' },
    cleanLogs: async () => ({ removed: 0, deferred: 0, limited: false, failures: [] }),
  })
  assert.equal(result.runtimes, 2)
  assert.equal(result.deferred, 1)
  assert.equal(result.complete, false)
  await access(path.join(portableRoot, 'data', 'cache', 'runtime-cache', currentHash))
  await access(legacyLeased)
  await assert.rejects(access(legacyCurrent), { code: 'ENOENT' })
  await assert.rejects(access(legacyStale), { code: 'ENOENT' })
})

test('portable cache GC cleans strictly this installation retired webview2 dir and leaves other instances untouched', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'portable-scoped-webview-gc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const localAppData = path.join(root, 'mock-localappdata')
  const portableRoot = path.join(root, 'portable')
  const baseStateRoot = path.join(root, 'external-state')
  const envStateRoot = path.join(baseStateRoot, 'environments', 'research')
  await mkdir(path.join(portableRoot, 'data'), { recursive: true })
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await mkdir(path.join(envStateRoot, 'data'), { recursive: true })

  const thisInstanceId = '11111111111111111111111111111111'
  const otherInstanceId = '22222222222222222222222222222222'
  const otherLocationKey = '99999999999999999999999999999999'
  await writeFile(path.join(portableRoot, 'data', 'portable-instance.id'), `${thisInstanceId}\n`)
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({ keepCacheInPortableFolder: true }))

  const resolvedRoot = process.platform === 'win32' ? path.win32.resolve(portableRoot) : path.resolve(portableRoot)
  const thisLocationKey = createHash('sha256').update(resolvedRoot.toUpperCase(), 'utf8').digest().subarray(0, 16).toString('hex')
  const thisUserDataDir = path.join(localAppData, 'DSH-Portable', 'webview2', thisInstanceId, thisLocationKey)
  const otherLocSameInstanceDir = path.join(localAppData, 'DSH-Portable', 'webview2', thisInstanceId, otherLocationKey)
  const decoyDailyDir = path.join(localAppData, 'DSH-Portable', 'webview2', otherInstanceId, otherLocationKey)

  await mkdir(path.join(thisUserDataDir, 'EBWebView'), { recursive: true })
  await mkdir(path.join(otherLocSameInstanceDir, 'EBWebView'), { recursive: true })
  await mkdir(path.join(decoyDailyDir, 'EBWebView'), { recursive: true })
  await writeFile(path.join(thisUserDataDir, 'EBWebView', 'dummy.bin'), 'retired')
  await writeFile(path.join(otherLocSameInstanceDir, 'EBWebView', 'keep-loc.bin'), 'other-location')
  await writeFile(path.join(decoyDailyDir, 'EBWebView', 'daily-keep.bin'), 'daily-dsh')

  const env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    DSH_PORTABLE_RUNTIME_CACHE: '',
    DSH_PORTABLE_WEBVIEW_CACHE: '',
    DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot,
    DSH_PORTABLE_DATA_ROOT: path.join(baseStateRoot, 'data', 'cache'),
  }
  const cleanLogs = async () => ({ removed: 0, deferred: 0, limited: false, failures: [] })

  // Active msedgewebview2.exe referencing this retired directory must defer GC.
  const activeResult = await cleanRetainedStorage({ root: portableRoot, stateRoot: envStateRoot, baseStateRoot }, {
    env,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [{
      ProcessId: 9001,
      Name: 'msedgewebview2.exe',
      CommandLine: `"msedgewebview2.exe" --user-data-dir="${path.join(thisUserDataDir, 'environments', 'research')}"`,
    }],
  })
  assert.equal(activeResult.complete, false)
  assert.equal(activeResult.deferred, 1)
  assert.equal(activeResult.webviews, 0)
  await access(path.join(thisUserDataDir, 'EBWebView', 'dummy.bin'))

  // Unreadable CommandLine must fail closed and defer GC.
  const unreadableResult = await cleanRetainedStorage({ root: portableRoot, stateRoot: envStateRoot, baseStateRoot }, {
    env,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [{ ProcessId: 9002, Name: 'DeepSeek-Herness.exe', CommandLine: null }],
  })
  assert.equal(unreadableResult.complete, false)
  assert.equal(unreadableResult.deferred, 1)
  await access(path.join(thisUserDataDir, 'EBWebView', 'dummy.bin'))

  // When zero processes reference this directory, clean ONLY <thisInstanceId>/<thisLocationKey>.
  const cleaned = await cleanRetainedStorage({ root: portableRoot, stateRoot: envStateRoot, baseStateRoot }, {
    env,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [{
      ProcessId: 9003,
      Name: 'msedgewebview2.exe',
      CommandLine: `"msedgewebview2.exe" --user-data-dir="${path.join(baseStateRoot, 'data', 'cache', 'webview2', thisInstanceId, thisLocationKey)}"`,
    }],
  })
  assert.equal(cleaned.complete, true)
  assert.equal(cleaned.webviews, 1)
  await assert.rejects(access(thisUserDataDir), { code: 'ENOENT' })
  // Sibling locationKey under same instanceId and daily DSH decoy must remain untouched.
  assert.equal(await readFile(path.join(otherLocSameInstanceDir, 'EBWebView', 'keep-loc.bin'), 'utf8'), 'other-location')
  assert.equal(await readFile(path.join(decoyDailyDir, 'EBWebView', 'daily-keep.bin'), 'utf8'), 'daily-dsh')

  // If <thisInstanceId> becomes empty after removing its only locationKey, parent <thisInstanceId> is removed,
  // while <otherInstanceId> still prevents removing webview2/ or DSH-Portable/.
  await mkdir(path.join(thisUserDataDir, 'EBWebView'), { recursive: true })
  await writeFile(path.join(thisUserDataDir, 'EBWebView', 'dummy2.bin'), 'retired-2')
  await rm(otherLocSameInstanceDir, { recursive: true, force: true })
  const emptyParentResult = await cleanRetainedStorage({ root: portableRoot, stateRoot: envStateRoot, baseStateRoot }, {
    env,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [],
  })
  assert.equal(emptyParentResult.complete, true)
  assert.equal(emptyParentResult.webviews, 1)
  await assert.rejects(access(path.join(localAppData, 'DSH-Portable', 'webview2', thisInstanceId)), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(decoyDailyDir, 'EBWebView', 'daily-keep.bin'), 'utf8'), 'daily-dsh')
})

test('toggling portable cache ON prunes empty legacy runtime-cache and DSH-Portable dirs, and toggling OFF cleans portable data/cache dirs symmetrically', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'portable-symmetric-cache-gc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const localAppData = path.join(root, 'local-appdata')
  const portableRoot = path.join(root, 'portable')
  const currentHash = 'd'.repeat(64)
  const instanceId = '33333333333333333333333333333333'
  const resolvedRoot = process.platform === 'win32' ? path.win32.resolve(portableRoot) : path.resolve(portableRoot)
  const locationKey = createHash('sha256').update(resolvedRoot.toUpperCase(), 'utf8').digest().subarray(0, 16).toString('hex')

  await mkdir(path.join(portableRoot, 'data', 'cache', 'runtime-cache', currentHash), { recursive: true })
  await mkdir(path.join(portableRoot, 'data', 'cache', 'market-indexes'), { recursive: true })
  await writeFile(path.join(portableRoot, 'data', 'cache', 'market-indexes', 'keep.json'), '{"ok":true}')
  await writeFile(path.join(portableRoot, 'data', 'portable-instance.id'), `${instanceId}\n`)
  await writeFile(path.join(portableRoot, 'data', 'launcher-settings.json'), JSON.stringify({ keepCacheInPortableFolder: true }))
  await writeFile(path.join(portableRoot, 'runtime-capsule.json'), JSON.stringify({
    schemaVersion: 1,
    format: 'dshpack-zstd-v1',
    sha256: currentHash,
    filename: 'runtime/DSH-App.dshpack',
    platform: process.platform,
    arch: process.arch,
    required: ['app/package.json'],
  }))

  // 1) Portable cache ON: legacy LOCALAPPDATA\DSH-Portable\runtime-cache and webview2 should be cleaned AND empty dirs removed.
  const legacyRuntimeDir = path.join(localAppData, 'DSH-Portable', 'runtime-cache', currentHash)
  const legacyWebViewDir = path.join(localAppData, 'DSH-Portable', 'webview2', instanceId, locationKey, 'EBWebView')
  await mkdir(legacyRuntimeDir, { recursive: true })
  await mkdir(legacyWebViewDir, { recursive: true })
  await writeFile(path.join(legacyRuntimeDir, 'old.bin'), 'legacy')
  await writeFile(path.join(legacyWebViewDir, 'old-wv.bin'), 'legacy-wv')

  const baseEnv = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    DSH_PORTABLE_DATA_ROOT: '',
    DSH_PORTABLE_RUNTIME_CACHE: '',
    DSH_PORTABLE_WEBVIEW_CACHE: '',
  }
  const cleanLogs = async () => ({ removed: 0, deferred: 0, limited: false, failures: [] })
  const onResult = await cleanRetainedStorage({ root: portableRoot }, {
    env: baseEnv,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [],
  })
  assert.equal(onResult.complete, true)
  assert.equal(onResult.runtimes, 1)
  assert.equal(onResult.webviews, 1)
  await assert.rejects(access(path.join(localAppData, 'DSH-Portable', 'runtime-cache')), { code: 'ENOENT' })
  await assert.rejects(access(path.join(localAppData, 'DSH-Portable')), { code: 'ENOENT' })

  // 2) Toggle portable cache OFF: retired portable data\cache\runtime-cache and data\cache\webview2 are cleaned symmetrically,
  //    while data\cache\market-indexes is preserved!
  await writeFile(path.join(portableRoot, 'data', 'launcher-settings.json'), JSON.stringify({ keepCacheInPortableFolder: false }))
  const portableWebViewDir = path.join(portableRoot, 'data', 'cache', 'webview2', instanceId, locationKey, 'EBWebView')
  await mkdir(portableWebViewDir, { recursive: true })
  await writeFile(path.join(portableWebViewDir, 'portable-wv.bin'), 'portable-wv')
  await mkdir(path.join(localAppData, 'DSH-Portable', 'runtime-cache', currentHash), { recursive: true })

  const offResult = await cleanRetainedStorage({ root: portableRoot }, {
    env: baseEnv,
    cleanLogs,
    inspectWebViewUserDataProcesses: async () => [],
  })
  assert.equal(offResult.complete, true)
  assert.equal(offResult.runtimes, 1)
  assert.equal(offResult.webviews, 1)
  await assert.rejects(access(path.join(portableRoot, 'data', 'cache', 'runtime-cache')), { code: 'ENOENT' })
  await assert.rejects(access(path.join(portableRoot, 'data', 'cache', 'webview2')), { code: 'ENOENT' })
  // Active system runtime cache & unrelated market index cache remain intact.
  await access(path.join(localAppData, 'DSH-Portable', 'runtime-cache', currentHash))
  assert.equal(await readFile(path.join(portableRoot, 'data', 'cache', 'market-indexes', 'keep.json'), 'utf8'), '{"ok":true}')

  // 3) Unix-like env without LOCALAPPDATA must not throw in webview retired-cache cleanup.
  const unixResult = await cleanRetainedStorage({ root: portableRoot }, {
    env: { PATH: process.env.PATH || '', HOME: root, DSH_PORTABLE_RUNTIME_CACHE: path.join(root, 'unix-runtime-cache') },
    cleanLogs,
  })
  assert.equal(unixResult.complete, true)
  assert.deepEqual(unixResult.failures, [])
})
