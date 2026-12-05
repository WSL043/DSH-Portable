import assert from 'node:assert/strict'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { mountPortableRoutes, registerPortableWorkspace } from '../desktop-bridge/lib/index.js'

function request(method, body = null) {
  const source = body === null ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield* source },
  }
}

function response() {
  return {
    status: 0,
    headers: {},
    chunks: [],
    writeHead(status, headers = {}) { this.status = status; this.headers = headers },
    end(value = '') { this.chunks.push(String(value)) },
    json() { return JSON.parse(this.chunks.join('')) },
  }
}

test('desktop catalogs normalize legacy channel preferences to stable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-inprocess-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const directory of ['launcher', 'licenses', 'data']) await mkdir(path.join(root, directory))
  for (const filename of ['update-core.mjs', 'update-mirrors.mjs', 'update-signature.mjs', 'portable-core.mjs', 'market-patch.mjs', 'data-paths.mjs']) {
    await copyFile(new URL(`../launcher/${filename}`, import.meta.url), path.join(root, 'launcher', filename))
  }
  await writeFile(path.join(root, 'licenses', 'COMPONENTS.json'), JSON.stringify({ portableVersion: '0.6.8', dshVersion: '0.1.5-rc.2' }))
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('', { status: 404 })
  t.after(() => { globalThis.fetch = originalFetch })
  const routes = new Map()
  // The host reads catalogs through the CLI process (which follows the system proxy); run the same code in-process.
  const { listInstalledVersions } = await import(pathToFileURL(path.join(root, 'launcher', 'update-core.mjs')).href)
  const runCli = async args => listInstalledVersions({ root, baseStateRoot: root, scope: args[args.indexOf('--scope') + 1] })
  const dispose = mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root, runCli })
  t.after(dispose)
  for (const channel of ['stable', 'candidate']) {
    await writeFile(path.join(root, 'data', 'launcher-settings.json'), JSON.stringify({ updateChannel: channel }))
    for (const scope of ['engine', 'product']) {
      const result = response()
      await routes.get(`/dsh-portable/${scope}-versions`).handler(request('GET'), result)
      assert.equal(result.status, 200)
      assert.equal(result.json().releaseChannel, 'stable')
      assert.deepEqual(result.json().versions, [])
    }
  }
})

test('a new desktop bridge can still list versions using an older launcher', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-legacy-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'launcher'))
  await writeFile(path.join(root, 'launcher', 'update-core.mjs'), 'export const legacy = true;')
  await writeFile(path.join(root, 'launcher', 'runtime-entry.mjs'), "console.log(JSON.stringify({versions:[],scope:process.argv[process.argv.indexOf('--scope')+1]}));")
  const routes = new Map()
  const dispose = mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root })
  t.after(dispose)
  const result = response()
  await routes.get('/dsh-portable/engine-versions').handler(request('GET'), result)
  assert.equal(result.status, 200)
  assert.equal(result.json().scope, 'engine')
})

test('Portable settings routes default to privacy-safe updates and preserve unrelated settings', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-settings-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const routes = new Map()
  const dispose = mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }, {
    root: stateRoot,
    stateRoot,
    runCli: () => ({ status: 'ok' }),
    notificationAvailability: async () => ({ status: 'disabled-system' }),
  })
  t.after(dispose)

  const getBefore = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), getBefore)
  assert.equal(getBefore.status, 200)
  assert.deepEqual(getBefore.json().settings, {
    schemaVersion: 2,
    updateCheckEnabled: false,
    productUpdateCheckEnabled: false,
    engineUpdateCheckEnabled: false,
    updateChannel: 'stable',
    taskNotificationsEnabled: true,
    closeBehavior: 'tray',
    keepCacheInPortableFolder: false,
    customUpdateMirror: '',
  })
  assert.deepEqual(getBefore.json().versions, { portable: '', engine: '' })
  assert.deepEqual(getBefore.json().notificationAvailability, { status: 'disabled-system' })
  assert.equal(getBefore.json().lastRepair, null)

  const update = response()
  await routes.get('/dsh-portable/settings').handler(request('POST', {
    productUpdateCheckEnabled: true,
    engineUpdateCheckEnabled: true,
  }), update)
  assert.equal(update.status, 200)
  const saved = JSON.parse(await readFile(path.join(stateRoot, 'data', 'launcher-settings.json'), 'utf8'))
  assert.equal(saved.updateCheckEnabled, true)
  assert.equal(saved.productUpdateCheckEnabled, true)
  assert.equal(saved.engineUpdateCheckEnabled, true)
  assert.equal(saved.updateChannel, 'stable')
  assert.equal(saved.taskNotificationsEnabled, true)
  assert.equal(saved.closeBehavior, 'tray')
})

test('legacy candidate settings read as stable and POST channel fields are ignored', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-channel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'data'), { recursive: true })
  await writeFile(path.join(root, 'data', 'launcher-settings.json'), JSON.stringify({ updateChannel: 'candidate' }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route) } }, { root, stateRoot: root })

  const initial = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), initial)
  assert.equal(initial.status, 200)
  assert.equal(initial.json().settings.updateChannel, 'stable')

  const changed = response()
  await routes.get('/dsh-portable/settings').handler(request('POST', { updateChannel: 'candidate' }), changed)
  assert.equal(changed.status, 200)
  assert.equal(changed.json().settings.updateChannel, 'stable')
  assert.equal(JSON.parse(await readFile(path.join(root, 'data', 'launcher-settings.json'), 'utf8')).updateChannel, 'stable')

  const ignored = response()
  await routes.get('/dsh-portable/settings').handler(request('POST', { updateChannel: 'nightly' }), ignored)
  assert.equal(ignored.status, 200)
  assert.equal(ignored.json().settings.updateChannel, 'stable')
})

test('shared product preferences do not diverge across isolated environments', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-shared-settings-'))
  const environmentRoot = path.join(root, 'environments', 'research')
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root, stateRoot: environmentRoot, baseStateRoot: root, environmentId: 'research',
  })
  const changed = response()
  await routes.get('/dsh-portable/settings').handler(request('POST', { updateChannel: 'candidate' }), changed)
  assert.equal(JSON.parse(await readFile(path.join(root, 'data', 'launcher-settings.json'), 'utf8')).updateChannel, 'stable')
  await assert.rejects(readFile(path.join(environmentRoot, 'data', 'launcher-settings.json'), 'utf8'), /ENOENT/)
})

test('Portable environments are explicit, isolated, and created without changing the current environment', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-environments-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root,
    stateRoot: root,
    baseStateRoot: root,
    environmentId: 'default',
  })

  const before = response()
  await routes.get('/dsh-portable/environments').handler(request('GET'), before)
  assert.deepEqual(before.json(), { current: 'default', items: [{ id: 'default', name: '' }] })

  const created = response()
  await routes.get('/dsh-portable/environments').handler(request('POST', { name: '研究任务' }), created)
  assert.equal(created.status, 201)
  assert.equal(created.json().created.name, '研究任务')
  assert.match(created.json().created.id, /^env-[a-f0-9]{10}$/)
  assert.equal(created.json().current, 'default')
  const target = path.join(root, 'environments', created.json().created.id)
  await access(path.join(target, 'data'))
  await access(path.join(target, 'workspace'))

  const duplicate = response()
  await routes.get('/dsh-portable/environments').handler(request('POST', { name: '研究任务' }), duplicate)
  assert.equal(duplicate.status, 400)
})

test('environment controls require an explicitly capable desktop host', async () => {
  const source = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /openEnvironment: false/)
  assert.match(source, /webView2HostCapabilities[\s\S]+openEnvironment: true/)
  assert.match(source, /environmentsSupported && h\('section'/)
  assert.match(source, /dsh-portable\/open-environment/)
  assert.match(source, /pendingEnvironmentRequests/)
  assert.match(source, /dsh-portable\/open-environment-result/)
})

test('Portable settings expose product and official DSH checks as separate bounded actions', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-update-settings-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const calls = []
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root: stateRoot,
    stateRoot,
    async runCli(args) { calls.push(args); return { status: 'current', updateKind: args[2] } },
  })

  const product = response()
  await routes.get('/dsh-portable/check-update').handler(request('POST', { scope: 'product' }), product)
  assert.equal(product.status, 200)
  assert.deepEqual(product.json(), { status: 'current', updateKind: 'product' })
  assert.deepEqual(calls[0], ['check-update', '--scope', 'product', '--json', '--force', '--wait-for-lock-ms', '10000'])

  const engine = response()
  await routes.get('/dsh-portable/check-update').handler(request('POST', { scope: 'engine' }), engine)
  assert.equal(engine.status, 200)
  assert.deepEqual(calls[1], ['check-update', '--scope', 'engine', '--json', '--force', '--wait-for-lock-ms', '10000'])

  const background = response()
  await routes.get('/dsh-portable/check-update').handler(request('POST', { scope: 'engine', background: true }), background)
  assert.equal(background.status, 200)
  assert.deepEqual(calls[2], ['check-update', '--scope', 'engine', '--json', '--wait-for-lock-ms', '10000'])

  const versions = response()
  await routes.get('/dsh-portable/engine-versions').handler(request('GET'), versions)
  assert.equal(versions.status, 200)
  assert.deepEqual(calls[3], ['list-updates', '--scope', 'engine', '--json', '--wait-for-lock-ms', '10000'])

  const invalid = response()
  await routes.get('/dsh-portable/check-update').handler(request('POST', { scope: 'all' }), invalid)
  assert.equal(invalid.status, 400)
  assert.equal(calls.length, 4)
})

test('Portable settings expose recovery and only select versions returned by the verified catalog', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-update-recovery-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  await mkdir(path.join(stateRoot, 'data', 'runtime'), { recursive: true })
  await writeFile(path.join(stateRoot, 'data', 'runtime', 'last-update-result.json'), JSON.stringify({
    schemaVersion: 1,
    status: 'rolled-back',
    restoredVersion: '0.5.2',
    targetVersion: '0.6.0-beta.1',
    recordedAt: '2026-08-28T00:00:00.0000000Z',
  }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root: stateRoot, stateRoot })
  const settings = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), settings)
  assert.equal(settings.status, 200)
  assert.deepEqual(settings.json().lastUpdate, {
    schemaVersion: 1,
    status: 'rolled-back',
    restoredVersion: '0.5.2',
    targetVersion: '0.6.0-beta.1',
    recordedAt: '2026-08-28T00:00:00.0000000Z',
  })

  const client = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')
  assert.match(client, /新版本无法正常启动时，会自动恢复更新前的程序/)
  assert.match(client, /上次更新未通过启动验证，已自动恢复/)
  assert.match(client, /\/dsh-portable\/engine-versions/)
  assert.match(client, /engineVersionManifestUrls/)
})

test('data import review exposes the real package contents before restart', async () => {
  const source = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /"?dataImportFiles"?:/)
  assert.match(source, /styles\.importFileList/)
  assert.match(source, /importInfo\.files\.map/)
})

test('Portable maintenance routes are same-origin, bounded, and delegate only official CLI commands', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-maintenance-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const calls = []
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root: stateRoot,
    stateRoot,
    runCli(args) { calls.push(args); return args[0] === 'doctor' ? { ok: true, checks: [] } : { output: 'support.json', bytes: 100 } },
  })

  const doctor = response()
  await routes.get('/dsh-portable/doctor').handler(request('POST'), doctor)
  assert.equal(doctor.status, 200)
  assert.deepEqual(calls[0], ['doctor', '--json'])

  const repair = response()
  await routes.get('/dsh-portable/repair').handler(request('POST'), repair)
  assert.equal(repair.status, 202)
  assert.equal(repair.json().scheduled, true)

  const reportOutput = path.join(stateRoot, 'chosen-support.json')
  const report = response()
  await routes.get('/dsh-portable/support-report').handler(request('POST', { output: reportOutput }), report)
  assert.equal(report.status, 200)
  assert.deepEqual(calls.at(-1), ['support-report', '--json', '--output', reportOutput])

  const untrusted = response()
  const bad = request('POST')
  bad.headers.origin = 'https://example.com'
  await routes.get('/dsh-portable/doctor').handler(bad, untrusted)
  assert.equal(untrusted.status, 403)
})

test('Portable data export offers a small migration package and password-protected private package', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-data-export-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const calls = []
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root: stateRoot,
    stateRoot,
    async runCli(args) {
      calls.push(args)
      const passwordIndex = args.indexOf('--password-file')
      if (passwordIndex >= 0) assert.equal(await readFile(args[passwordIndex + 1], 'utf8'), 'private-password')
      return { output: args[args.indexOf('--output') + 1], encrypted: passwordIndex >= 0 }
    },
  })

  const standard = response()
  const chosenStandard = path.join(stateRoot, 'chosen', 'migration.dshdata')
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'standard', output: chosenStandard }), standard)
  assert.equal(standard.status, 200)
  assert.deepEqual(calls[0].slice(0, 4), ['backup-data', '--json', '--categories', 'settings,sessions,plugins,credentials'])
  assert.ok(calls[0].includes('--allow-unencrypted-credentials'))
  assert.equal(calls[0][calls[0].indexOf('--output') + 1], chosenStandard)

  const privateExport = response()
  const chosenPrivate = path.join(stateRoot, 'chosen', 'private.dshdata')
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'private', password: 'private-password', output: chosenPrivate }), privateExport)
  assert.equal(privateExport.status, 200)
  assert.equal(calls[1][calls[1].indexOf('--categories') + 1], calls[0][calls[0].indexOf('--categories') + 1])
  assert.equal(calls[1][calls[1].indexOf('--output') + 1], chosenPrivate)
  const passwordFile = calls[1][calls[1].indexOf('--password-file') + 1]
  await assert.rejects(readFile(passwordFile, 'utf8'), /ENOENT/)

  const dataOnly = response()
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'standard', scope: 'data-only' }), dataOnly)
  assert.equal(dataOnly.status, 200)
  assert.equal(calls.at(-1)[calls.at(-1).indexOf('--categories') + 1], 'settings,sessions')
  const invalidScope = response()
  const callsBefore = calls.length
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'standard', scope: 'everything' }), invalidScope)
  assert.equal(invalidScope.status, 400)
  assert.equal(calls.length, callsBefore)

  const missingPassword = response()
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'private', password: '' }), missingPassword)
  assert.equal(missingPassword.status, 400)

  const relativeOutput = response()
  await routes.get('/dsh-portable/data-export').handler(request('POST', { kind: 'standard', output: 'relative.dshdata' }), relativeOutput)
  assert.equal(relativeOutput.status, 400)
})

test('Portable data import inspects plain and encrypted packages without retaining a password', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-data-import-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const plain = path.join(stateRoot, 'plain.dshdata')
  const encrypted = path.join(stateRoot, 'private.dshdata')
  await writeFile(plain, Buffer.from('DSHDAT1Ufixture'))
  await writeFile(encrypted, Buffer.from('DSHDAT1Efixture'))
  const calls = []
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, {
    root: stateRoot,
    stateRoot,
    async runCli(args) {
      calls.push(args)
      const passwordIndex = args.indexOf('--password-file')
      if (passwordIndex >= 0) assert.equal(await readFile(args[passwordIndex + 1], 'utf8'), 'private-password')
      return { categories: ['settings', 'sessions', 'plugins', 'credentials'], files: ['data/dsh-home/settings.yaml'] }
    },
  })

  const plainResponse = response()
  await routes.get('/dsh-portable/data-inspect').handler(request('POST', { input: plain }), plainResponse)
  assert.equal(plainResponse.status, 200)
  assert.equal(plainResponse.json().encrypted, false)
  assert.deepEqual(calls[0], ['inspect-data', '--input', plain, '--json'])

  const lockedResponse = response()
  await routes.get('/dsh-portable/data-inspect').handler(request('POST', { input: encrypted }), lockedResponse)
  assert.equal(lockedResponse.status, 401)
  assert.equal(lockedResponse.json().requiresPassword, true)
  assert.equal(calls.length, 1)

  const privateResponse = response()
  await routes.get('/dsh-portable/data-inspect').handler(request('POST', { input: encrypted, password: 'private-password' }), privateResponse)
  assert.equal(privateResponse.status, 200)
  assert.equal(privateResponse.json().encrypted, true)
  const passwordFile = calls[1][calls[1].indexOf('--password-file') + 1]
  await assert.rejects(readFile(passwordFile, 'utf8'), /ENOENT/)
})

test('Portable preferences use the official settings navigation', async () => {
  const client = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')

  assert.match(client, /settings\.section/)
  assert.doesNotMatch(client, /settings\.general\.item/)
  const settingsRegistration = client.slice(client.indexOf("name: 'settings.section'"), client.indexOf('}, SettingsSection)'))
  assert.match(settingsRegistration, /label:/)
  assert.match(client, /borderBottom:\s*['"]\.5px solid var\(--dsw-alias-border-l2\)['"]/);
  assert.match(client, /padding:\s*['"]0 0 8px['"]/);
  assert.match(client, /section:\s*\{[^}]*gap:\s*8[^}]*marginTop:\s*20/s)
  // Same surface and row rhythm as DSH's own settings pages: a card per group, hairline dividers, 16px page title.
  assert.match(client, /\.dshPortableCard\{border:\.5px solid var\(--dsw-alias-settings-card-stroke\);background:var\(--dsw-alias-settings-card-fill\);border-radius:var\(--dsw-radius-xl\)/)
  assert.match(client, /pageTitle:\s*\{[^}]*fontSize:\s*16[^}]*fontWeight:\s*500[^}]*lineHeight:\s*['"]24px['"]/s)
  assert.match(client, /\.dshPortableSelector\{[^}]*border-radius:var\(--dsw-radius-md\)/)
  assert.match(client, /item:\s*\{[^}]*padding:\s*['"]16px 0['"][^}]*borderBottom:\s*['"]\.5px solid var\(--dsw-alias-border-l2\)['"][^}]*flexWrap:\s*['"]wrap['"]/s)
  assert.match(client, /text:\s*\{[^}]*gap:\s*4/s)
  assert.match(client, /primitives\.Menu/)
  assert.match(client, /primitives\.Modal/)
  assert.match(client, /dataPasswordConfirm/)
  assert.match(client, /dsh-portable\/pick-data-export/)
  assert.match(client, /dsh-portable\/pick-data-import/)
  assert.match(client, /\/dsh-portable\/data-inspect/)
  assert.match(client, /dataImportRestart/)
  assert.doesNotMatch(client, /const privateDisclosure/)
  assert.match(client, /primitives\.IconChevronDownOutline14/)
  assert.match(client, /aria-haspopup['"]?:\s*['"]menu['"]/)
  assert.doesNotMatch(client, /h\(['"]select['"]/)
  const smoke = await readFile(new URL('../scripts/smoke-windows-tray-bridge.mjs', import.meta.url), 'utf8')
  assert.match(smoke, /settingsRoundTrip/)
  assert.doesNotMatch(client, /row:\s*\{[^}]*minHeight:\s*44/s)
  assert.doesNotMatch(client, /borderRadius:\s*10|background:\s*['"]var\(--dsw-alias-bg-layer-1/)
  assert.match(client, /productUpdateCheckEnabled/)
  assert.match(client, /engineUpdateCheckEnabled/)
  assert.match(client, /DeepSeek Harness/)
  assert.match(client, /\/dsh-portable\/check-update/)
  assert.match(client, /channel-unpublished/)
  assert.match(client, /engine-follows-product/)
  assert.match(client, /暂时没有匹配的内核更新包/)
  assert.match(client, /暂时没有可用更新包/)
  assert.match(client, /taskNotificationsEnabled/)
  assert.match(client, /closeBehavior/)
  assert.match(client, /\/dsh-portable\/doctor/)
  assert.match(client, /\/dsh-portable\/repair/)
  assert.match(client, /\/dsh-portable\/support-report/)
  assert.match(client, /\/dsh-portable\/data-export/)
  assert.match(client, /modalInput:\s*\{[^}]*width:\s*['"]100%['"][^}]*boxSizing:\s*['"]border-box['"]/s)
  assert.match(client, /style:\s*styles\.modalInput/)
})

test('Portable settings keep action feedback beside its source and group related controls', async () => {
  const client = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')

  assert.match(client, /const \[messages, setMessages\] = useState\(\{\}\)/)
  assert.match(client, /aria-live['"]?:\s*['"]polite['"]/)
  assert.match(client, /inlineStatus\(`update-\$\{scope\}`\)/)
  assert.match(client, /inlineStatus\(['"]maintenance['"]\)/)
  assert.match(client, /inlineStatus\(['"]data['"]\)/)
  assert.match(client, /sectionHeading/)
  assert.match(client, /t\(['"]desktop['"]\)/)
  assert.doesNotMatch(client, /message\s*&&\s*h\(['"]div['"],\s*\{\s*style:\s*styles\.status/)
  assert.doesNotMatch(client, /dataPassword[^\n]+h\(['"]input['"]/)
  assert.match(client, /setDataDialog\(['"]private['"]\)/)
  assert.match(client, /scrollIntoView/)
})

test('Portable settings expose the owned workspace path to the official client bridge', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-workspace-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root, stateRoot: root })
  const reply = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), reply)
  assert.equal(reply.json().workspacePath, path.join(root, 'workspace'))
})

test('local settings do not wait for the OS probe and simultaneous status queries share one probe', async t => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-local-settings-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const routes = new Map(); let finish, probes = 0
  const pending = new Promise(resolve => { finish = resolve })
  const dispose = mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }, {
    root: stateRoot, stateRoot, notificationAvailability: () => { probes++; return pending },
  })
  t.after(dispose)
  const req = request('GET'); req.headers['x-dsh-portable-settings'] = 'local-only'
  const fast = response()
  await routes.get('/dsh-portable/settings').handler(req, fast)
  assert.equal(fast.json().settings.schemaVersion, 2)
  assert.equal(fast.json().notificationAvailability.status, 'unknown')
  assert.equal(probes, 0)
  const a = response(), b = response(), legacy = response()
  const jobs = [routes.get('/dsh-portable/notification-status').handler(request('GET'), a),
    routes.get('/dsh-portable/notification-status').handler(request('GET'), b),
    routes.get('/dsh-portable/settings').handler(request('GET'), legacy)]
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probes, 1)
  finish({ status: 'disabled-system' }); await Promise.all(jobs)
  assert.equal(a.json().status, 'disabled-system')
  assert.equal(b.json().status, 'disabled-system')
  assert.equal(legacy.json().notificationAvailability.status, 'disabled-system')
})

test('storage route rejects external requests and shares only an active scan', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-storage-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'launcher'))
  await writeFile(path.join(root, 'launcher/storage-report.mjs'), `
    let count = 0;
    export async function inspectStorage() {
      const scan = ++count;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { scan };
    }
  `)
  const routes = new Map()
  t.after(mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root }))
  const handler = routes.get('/dsh-portable/storage').handler
  const external = request('GET')
  external.headers.origin = 'https://example.com'
  const rejected = response()
  await handler(external, rejected)
  assert.equal(rejected.status, 403)
  const invalid = response()
  await handler(request('POST'), invalid)
  assert.equal(invalid.status, 405)
  const first = response(), second = response()
  await Promise.all([handler(request('GET'), first), handler(request('GET'), second)])
  assert.equal(first.status, 200)
  assert.equal(first.json().scan, 1)
  assert.equal(second.json().scan, 1)
  const refreshed = response()
  await handler(request('GET'), refreshed)
  assert.equal(refreshed.json().scan, 2)
})

test('storage cleanup rejects external and read-only requests and coalesces concurrent clicks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-storage-clean-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'launcher'))
  await writeFile(path.join(root, 'launcher/storage-maintenance.mjs'), `
    let calls = 0;
    export async function cleanRetainedStorage({stateRoot}) {
      const invocation = ++calls;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { invocation, stateRoot };
    }
  `)
  const routes = new Map()
  const stateRoot = path.join(root, 'relocated')
  t.after(mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root, stateRoot }))
  const handler = routes.get('/dsh-portable/storage-clean').handler
  const external = request('POST')
  external.headers.origin = 'https://example.com'
  const denied = response(), readOnly = response()
  await handler(external, denied)
  await handler(request('GET'), readOnly)
  assert.equal(denied.status, 403)
  assert.equal(readOnly.status, 405)
  const first = response(), second = response()
  await Promise.all([handler(request('POST'), first), handler(request('POST'), second)])
  assert.equal(first.json().invocation, 1)
  assert.equal(second.json().invocation, 1)
  assert.equal(first.json().stateRoot, stateRoot)
  const next = response()
  await handler(request('POST'), next)
  assert.equal(next.json().invocation, 2)
})

test('storage route measures real relocated data, including profile logs, without scanning workspaces', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-storage-integrated-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateRoot = path.join(root, 'relocated-state')
  await mkdir(path.join(root, 'launcher'))
  for (const name of ['storage-report.mjs', 'plugin-log-maintenance.mjs']) {
    await copyFile(new URL(`../launcher/${name}`, import.meta.url), path.join(root, 'launcher', name))
  }
  for (const [name, text] of Object.entries({
    'data/pnpm-store/blob': 'store', 'data/backups/saved': 'backup',
    'data/recovery/saved': 'recovery', 'data/logs/host.log': 'host',
    'data/dsh-home/profiles/web/.plugin-manager/logs/operation-abcdef/pnpm.log': 'plugin',
    'workspace/private': 'must stay outside the report',
  })) {
    const filename = path.join(stateRoot, name)
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, text)
  }
  const routes = new Map()
  t.after(mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root, stateRoot }))
  const reply = response()
  await routes.get('/dsh-portable/storage').handler(request('GET'), reply)
  assert.equal(reply.status, 200)
  assert.equal(reply.json().complete, true)
  assert.deepEqual(reply.json().categories.map(({ id, bytes, files }) => ({ id, bytes, files })), [
    { id: 'pnpm-store', bytes: 5, files: 1 }, { id: 'backups', bytes: 6, files: 1 },
    { id: 'recovery', bytes: 8, files: 1 }, { id: 'logs', bytes: 10, files: 2 },
  ])
  assert.equal(await readFile(path.join(stateRoot, 'workspace/private'), 'utf8'), 'must stay outside the report')
})

test('dependency cleanup is same-origin POST, coalesces work, and sanitizes failure details', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-store-clean-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'launcher'))
  await writeFile(path.join(root, 'launcher/store-maintenance.mjs'), `
    let calls = 0;
    export async function cleanPluginStores() {
      const invocation = ++calls;
      await new Promise(resolve => setTimeout(resolve, 20));
      if (invocation > 1) throw Object.assign(new Error('secret private path'), {code:'STORE_OFFLINE_PREPARE_FAILED'});
      return {complete:true,invocation};
    }
  `)
  const routes = new Map()
  t.after(mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root }))
  const handler = routes.get('/dsh-portable/plugin-cache-clean').handler
  const external = request('POST'); external.headers.origin = 'https://example.com'
  const denied = response(), readOnly = response()
  await handler(external, denied); await handler(request('GET'), readOnly)
  assert.equal(denied.status, 403); assert.equal(readOnly.status, 405)
  const a = response(), b = response()
  await Promise.all([handler(request('POST'), a), handler(request('POST'), b)])
  assert.equal(a.json().invocation, 1); assert.equal(b.json().invocation, 1)
  const failed = response()
  await handler(request('POST'), failed)
  assert.equal(failed.status, 409)
  assert.equal(failed.json().code, 'STORE_OFFLINE_PREPARE_FAILED')
  assert.doesNotMatch(JSON.stringify(failed.json()), /secret|private path/)
})

test('a new folder registers its portable workspace before the official Documents default can be created', async () => {
  const created = []
  const empty = { list: () => [], create: async directory => { created.push(directory) } }
  const noSessions = { list: () => [] }
  assert.equal(await registerPortableWorkspace(empty, noSessions, path.join('P:', 'DSH-Portable')), true)
  assert.deepEqual(created, [path.join('P:', 'DSH-Portable', 'workspace')])

  // Existing folders keep whatever the user registered or removed.
  assert.equal(await registerPortableWorkspace({ ...empty, list: () => [{}] }, noSessions, 'P:/x'), false)
  assert.equal(await registerPortableWorkspace(empty, { list: () => [{}] }, 'P:/x'), false)
  assert.equal(await registerPortableWorkspace(empty, noSessions, ''), false)
  assert.equal(created.length, 1)
})

test('the bridge points the official first-use Documents lookup at the portable state root', async () => {
  const patch = await readFile(new URL('../desktop-bridge/cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: workspace-controller\n  config:\n    documentsDirectory: !!js process\.env\.DSH_PORTABLE_STATE_ROOT \|\| undefined/)
})

test('Portable settings tell the updates page which chosen core has not been restored and why', async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-core-restore-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  await mkdir(path.join(stateRoot, 'data'), { recursive: true })
  await writeFile(path.join(stateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    preferredCore: '0.2.1-alpha.2',
    coreRestore: { status: 'awaiting-qualification', version: '0.2.1-alpha.2', checkedAt: 1 },
  }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { root: stateRoot, stateRoot })
  const settings = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), settings)
  assert.deepEqual(settings.json().coreRestore, { preferredCore: '0.2.1-alpha.2', status: 'awaiting-qualification' })

  await writeFile(path.join(stateRoot, 'data', 'launcher-settings.json'), JSON.stringify({ preferredCore: '0.2.1-alpha.2', coreRestore: { status: 'failed', version: '0.2.0-rc.1' } }))
  const stale = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), stale)
  assert.deepEqual(stale.json().coreRestore, { preferredCore: '0.2.1-alpha.2', status: null }, 'a record about another core is not reported')

  const client = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')
  assert.match(client, /你选择的内核 \{0\} 还在为这个 Portable 做验收/)
  assert.match(client, /Your chosen engine \{0\} is still being qualified/)
  assert.match(client, /productDowngradeHint/)
  assert.match(client, /startupCheckEngine/)
})

test('a fresh install checks for neither product nor core updates at start', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-fresh-checks-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  mountPortableRoutes({ register(route) { routes.set(route.path, route) } }, { root, stateRoot: root })
  const initial = response()
  await routes.get('/dsh-portable/settings').handler(request('GET'), initial)
  const settings = initial.json().settings
  assert.equal(settings.productUpdateCheckEnabled, false)
  assert.equal(settings.engineUpdateCheckEnabled, false)
  assert.equal(settings.updateCheckEnabled, false)
})

test('concurrent update reads share only identical in-flight CLI work within one environment', async t => {
  const routes = new Map(), calls = []
  const pending = []
  const runCli = args => new Promise((resolve, reject) => { calls.push(args); pending.push({ resolve, reject }) })
  t.after(mountPortableRoutes({ register(route) { routes.set(route.path, route); return () => {} } }, { runCli }))
  const invoke = (route, body = null) => {
    const result = response()
    return { result, done: routes.get(route).handler(request(body ? 'POST' : 'GET', body), result) }
  }
  const specs = [
    ['/dsh-portable/engine-versions', null], ['/dsh-portable/product-versions', null],
    ['/dsh-portable/check-update', { scope: 'engine' }],
    ['/dsh-portable/check-update', { scope: 'product' }],
    ['/dsh-portable/check-update', { scope: 'engine', background: true }],
  ]
  const requests = specs.flatMap(([route, body]) => [invoke(route, body), invoke(route, body)])
  // POST bodies and the deferred CLI callbacks settle on microtasks.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, specs.length, 'ten concurrent requests use five distinct CLI reads')
  assert.equal(new Set(calls.map(args => JSON.stringify(args))).size, specs.length, 'scope, command and force remain distinct')
  pending.forEach((item, index) => item.resolve({ status: 'current', request: index }))
  await Promise.all(requests.map(item => item.done))
  for (let index = 0; index < requests.length; index += 2) {
    assert.equal(requests[index].result.status, 200)
    assert.deepEqual(requests[index].result.json(), requests[index + 1].result.json())
  }
  const failed = invoke('/dsh-portable/engine-versions')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 6, 'a later refresh never receives a cached result')
  pending.at(-1).reject(new Error('temporary network failure'))
  await failed.done
  assert.equal(failed.result.status, 500)
  const retry = invoke('/dsh-portable/engine-versions')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 7, 'failed work is also removed')
  const otherRoutes = new Map()
  t.after(mountPortableRoutes({ register(route) { otherRoutes.set(route.path, route); return () => {} } }, { environmentId: 'another', runCli }))
  const otherResponse = response()
  const other = otherRoutes.get('/dsh-portable/engine-versions').handler(request('GET'), otherResponse)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 8, 'other environments never share the pending child')
  pending.at(-2).resolve({ environment: 'default' })
  pending.at(-1).resolve({ environment: 'another' })
  await Promise.all([retry.done, other])
  assert.equal(retry.result.json().environment, 'default')
  assert.equal(otherResponse.json().environment, 'another')
})
