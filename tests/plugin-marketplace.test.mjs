import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const read = (name) => readFile(path.join(root, name), 'utf8')

test('the shipped market client matches its source and build inputs', () => {
  execFileSync(process.execPath, ['scripts/normalize-client-banner.mjs', '--check'], {
    cwd: path.join(root, 'app/vendor/dsh-portable-plugin-market'), windowsHide: true, stdio: 'pipe',
  })
})

test('retired cloud backup routes and credential discovery are absent from the shipped market', async () => {
  const [routes, server] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/lib/index.js'),
  ])
  for (const source of [routes, server]) {
    assert.doesNotMatch(source, /\/dsh-market\/(?:webdav|gist)/)
    assert.doesNotMatch(source, /DSH_GITHUB_TOKEN|api\.github\.com\/gists/)
    assert.match(source, /\/dsh-market\/rollback/)
    assert.match(source, /\/dsh-market\/restore/)
  }
  const client = await read('app/vendor/dsh-portable-plugin-market/client/client.js')
  assert.doesNotMatch(client, /DSH_GITHUB_TOKEN|dshm-webdav|gistExport|webdavUpload/)
})

test('scheme-less proxy settings are normalized before the market creates its HTTP agent', async () => {
  const keys = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    for (const key of keys) delete process.env[key]
    process.env.HTTPS_PROXY = '127.0.0.1:7890'
    const { configuredProxy } = await import('../app/vendor/dsh-portable-plugin-market/src/net.ts')
    assert.equal(configuredProxy(), 'http://127.0.0.1:7890')
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

function caretPrereleaseRangeCovers(range, version) {
  const rangeMatch = /^\^(\d+)\.(\d+)\.(\d+)-(alpha|beta|rc)\.(\d+)$/.exec(range)
  const versionMatch = /^(\d+)\.(\d+)\.(\d+)-(alpha|beta|rc)\.(\d+)$/.exec(version)
  if (!rangeMatch || !versionMatch) return false
  return rangeMatch.slice(1, 5).every((part, index) => part === versionMatch[index + 1])
    && Number(versionMatch[5]) >= Number(rangeMatch[5])
}

test('the bundled market peer ranges cover each verified official DSH channel', async () => {
  const [manifest, upstream, preview] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/package.json').then(JSON.parse),
    read('upstream.lock.json').then(JSON.parse),
    read('upstream.preview.lock.json').then(JSON.parse),
  ])
  const ranges = manifest.peerDependencies['@deepseek-ai/dsh-settings'].split(/\s*\|\|\s*/)
  assert.equal(new Set(ranges).size, ranges.length)
  assert.ok(ranges.every(range => /^\^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/.test(range)))
  assert.ok(ranges.some(range => caretPrereleaseRangeCovers(range, upstream.dsh.version)))
  assert.ok(ranges.some(range => caretPrereleaseRangeCovers(range, preview.dsh.version)))
})

test('market settings support the stable helper and the Alpha 2 service method', async () => {
  const source = await read('app/vendor/dsh-portable-plugin-market/src/settings.ts')
  assert.match(source, /import \* as dshSettings from '@deepseek-ai\/dsh-settings'/)
  assert.doesNotMatch(source, /import \{[^}]*settingsNamespace/)
  assert.match(source, /Reflect\.get\(dshSettings, 'installSettingsSection'\)/)
  assert.match(source, /ctx\.inject\(\['settings'\]/)
  assert.match(source, /installSection/)
})

test('partial market-state writes preserve the user-selected release channel', async (t) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'dshm-market-state-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const { readMarketState, writeMarketState } = await import('../app/vendor/dsh-portable-plugin-market/src/hot.ts')

  writeMarketState(profile, {
    disabled: new Set(),
    groups: {},
    groupOrder: [],
    channel: 'beta',
  })
  writeMarketState(profile, {
    disabled: new Set(['example-plugin']),
    groups: {},
    groupOrder: [],
  })

  const restored = readMarketState(profile)
  assert.equal(restored.channel, 'beta')
  assert.deepEqual([...restored.disabled], ['example-plugin'])
})

test('every rejected update and deferred update rollback restores the exact prior build', async () => {
  const routes = await read('app/vendor/dsh-portable-plugin-market/src/routes.ts')
  const updateRoute = routes.slice(routes.indexOf("path: '/dsh-market/update'"), routes.indexOf("path: '/dsh-market/setup-pnpm'"))
  const rollbackRoute = routes.slice(routes.indexOf("path: '/dsh-market/rollback'"), routes.indexOf("path: '/dsh-market/install'"))

  assert.doesNotMatch(updateRoute, /rollbackUpdateBuild/)
  assert.match(updateRoute, /rollbackExactUpdateBuild\(name, manifestBefore, updateSource\)/)
  assert.match(updateRoute, /updateSource,/)
  assert.match(rollbackRoute, /rollbackExactUpdateBuild\(name, pending\.manifestBefore!, pending\.updateSource\)/)
})

test('the current product line pins one live visual catalog and no curated extension cards', async () => {
  const [product, app, lock, patch, chinese, english] = await Promise.all([
    read('package.json').then(JSON.parse),
    read('app/package.json').then(JSON.parse),
    read('app/package-lock.json').then(JSON.parse),
    read('desktop-bridge/cordis.patch.yml'),
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
  ])

  assert.match(product.version, /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/)
  assert.equal(app.dependencies['@wsl043/dsh-portable-plugin-market'], 'file:vendor/dsh-portable-plugin-market')
  assert.equal(app.dependencies.dshmarket, undefined)

  const market = lock.packages['node_modules/@wsl043/dsh-portable-plugin-market']
  assert.equal(market.resolved, 'vendor/dsh-portable-plugin-market')
  assert.equal(market.link, true)
  assert.match(lock.packages['vendor/dsh-portable-plugin-market'].version, /^0\.1\.0-beta\.\d+$/)

  assert.match(patch, /id:\s*dsh-portable-plugin-market/)
  assert.match(patch, /name:\s*['"]@wsl043\/dsh-portable-plugin-market['"]/)
  assert.match(patch, /profile:\s*web/)
  assert.match(patch, /allowRestart:\s*false/)
  assert.doesNotMatch(patch, /session-delete|dsh-codex-subscription|ChatGPT\s*\/\s*Codex/i)
  assert.doesNotMatch(chinese, /^可选 Provider：/m)
  assert.doesNotMatch(english, /^Optional provider:/m)
  assert.match(chinese, /新版本不再默认安装社区插件/)
  assert.match(chinese, /普通升级会保留现有 Profile/)
  assert.match(english, /New packages do not install community plugins by default/i)
  assert.match(english, /Normal upgrades preserve the existing Profile/i)
})

test('the packaged market ships runtime artifacts only', async () => {
  const manifest = JSON.parse(await read('app/vendor/dsh-portable-plugin-market/package.json'))
  assert.deepEqual(manifest.files, [
    'lib/*.js',
    'client/client.js',
    'cordis.patch.yml',
    'LICENSE',
    'NOTICE.md',
  ])
  assert.equal(manifest.files.some((entry) => entry === 'src' || entry.includes('*.map') || entry.includes('types')), false)
  const runtimeFiles = await readdir(path.join(root, 'app/vendor/dsh-portable-plugin-market/lib'))
  assert.ok(runtimeFiles.includes('index.js') && runtimeFiles.includes('import-preflight.js'))
  for (const file of runtimeFiles) assert.match(file, /^(?:index|import-preflight(?:-[A-Za-z0-9_-]+)?)\.js$/)
  const sizes = await Promise.all(runtimeFiles.map(file => stat(path.join(root, 'app/vendor/dsh-portable-plugin-market/lib', file))))
  assert.ok(sizes.reduce((total, entry) => total + entry.size, 0) < 200_000)

  assert.ok((await stat(path.join(root, 'app/vendor/dsh-portable-plugin-market/lib/index.js'))).size < 200_000)
  assert.ok((await stat(path.join(root, 'app/vendor/dsh-portable-plugin-market/client/client.js'))).size < 220_000)
})

test('official management stays primary and only a missing manager slot retains the legacy fallback', async () => {
  const [app, market, registration, compat, action, section, styles, clientBundle] = await Promise.all([
    read('app/package.json').then(JSON.parse),
    read('app/vendor/dsh-portable-plugin-market/package.json').then(JSON.parse),
    read('app/vendor/dsh-portable-plugin-market/src/client/index.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/slot-compat.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketAction.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('app/vendor/dsh-portable-plugin-market/client/client.js'),
  ])

  assert.equal(app.dependencies['@wsl043/dsh-portable-plugin-market'], 'file:vendor/dsh-portable-plugin-market')
  assert.equal(market.name, '@wsl043/dsh-portable-plugin-market')
  assert.match(market.version, /^0\.1\.0-beta\.\d+$/)
  assert.match(registration, /coordinateMarketSurfaces/)
  assert.match(registration, /PORTABLE_ACTIONS_SLOT/)
  assert.match(registration, /LEGACY_PLUGIN_TAB_SLOT/)
  assert.match(compat, /settings\.plugins\.tab/)
  assert.match(compat, /spec\?/)
  assert.match(compat, /subscribe\?/)
  assert.match(action, /return\s*(?:\(\s*)?<MarketErrorBoundary\s+view=(['"])installed\1\s*>\s*<PluginUpdateStatus\b/)
  assert.doesNotMatch(action, /useOfficialMarket|readOfficialMarket|MarketSection|<Modal|<Button/)
  assert.doesNotMatch(registration, /dsh-portable-plugin-advanced|navAdvanced/)
  assert.doesNotMatch(registration, /plugins\.item/)
  assert.doesNotMatch(registration, /ctx\.slots\.inject\('settings\.section'/)
  // Row-major grid: cards read left, right, left, right. A column-count gallery filled the left column first.
  assert.match(styles, /\.grid\s*\{[^}]*display:grid[^}]*repeat\(2,minmax\(0,1fr\)\)/s)
  assert.doesNotMatch(styles, /\.grid\s*\{[^}]*column-count/s)
  assert.doesNotMatch(styles, /\.card\s*\{[^}]*break-inside/s)
  assert.match(section, /<CardPreview/)
  assert.match(section, /dshm-market-view/)
  assert.match(section, /localStorage\.setItem\('dshm-market-view'/)
  assert.match(section, /aria-pressed=\{marketView === 'cards'\}/)
  assert.match(section, /aria-pressed=\{marketView === 'compact'\}/)
  assert.match(styles, /\.compactGrid\s*\{/)
  assert.match(styles, /\.compactGrid\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/s)
  assert.match(section, /href=\{p\.url\}/)
  assert.doesNotMatch(section, /className=\{css\.nameLink\}\s+href=\{p\.page/)
  assert.match(section, /className=\{css\.nameLink\}/)
  assert.match(section, /title=\{t\('openProject'\)\}/)
  assert.match(section, /IconLinkOutline14/)
  assert.doesNotMatch(section, /t\('viewSource'\)/)
  assert.doesNotMatch(await read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'), /^\s*viewSource:/m)
  assert.match(section, /FishLogo/)
  assert.doesNotMatch(section, /function MarketLogo[\s\S]{0,500}<svg/)
  assert.match(styles, /\.logoMark\s*\{[^}]*color:\s*var\(--dsw-alias-label-primary/s)
  assert.doesNotMatch(styles, /\.logoPlug|@keyframes\s+dshmPlug\b/)
  assert.doesNotMatch(section, /https:\/\/github\.com\/dsh-market\/dsh-market/)
  assert.match(clientBundle, /^window\.__ModuleLoader__\.load\(\{\s*id:\s*"@wsl043\/dsh-portable-plugin-market"/)
})

test('the legacy fallback has one navigation layer and public maintenance adds no manager tab', async () => {
  const [entry, section, styles] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/index.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
  ])

  assert.match(entry, /id:\s*'market'[\s\S]*id:\s*'installed'/)
  assert.match(entry, /official:\s*\(\) => \(\) => \{\}/)
  assert.doesNotMatch(entry, /registerPublicMarket|readOfficialMarket|forgetOfficialMarket/)
  assert.match(entry, /name: 'sidebar\.panellist\.actions', id: 'dsh-portable-plugin-maintenance'/)
  assert.doesNotMatch(section, /tabDiscover|marketViewSwitch/)
  assert.doesNotMatch(section, /className=\{css\.subTabs\}/)
  assert.doesNotMatch(styles, /^\.subTabs\b/m)
  assert.match(section, /className=\{css\.installedToolbar\}/)
  assert.match(section, /onClick=\{\(\) => setTab\('diagnostics'\)\}/)
  assert.doesNotMatch(section, /tab === 'backup'/)
})

test('legacy diagnostic styles remain readable and current recovery text is checked in both DSH themes', async () => {
  const [styles, browserSmoke] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('scripts/smoke-windows-tray-bridge.mjs'),
  ])

  const overrideStyle = styles.match(/\.ovByTag\s*\{[^}]+\}/s)?.[0] ?? ''
  assert.match(overrideStyle, /border:\s*1px solid var\(--dsw-alias-border-l3/)
  assert.match(overrideStyle, /color:\s*var\(--dsw-alias-label-primary/)
  assert.doesNotMatch(overrideStyle, /background:\s*var\(--dsw-alias-brand-primary/)
  assert.match(browserSmoke, /for\s*\(const theme of \[['"]light['"],\s*['"]dark['"]\]\)/)
  assert.match(browserSmoke, /await\s+verifyLegacyRecoveryContrast\(theme\)/)
  assert.match(browserSmoke, /openMaintenance\(themeLabel\)/)
  assert.match(browserSmoke, /opening legacy recovery must not write configuration/)
  assert.match(browserSmoke, /legacy recovery must not query a second compatibility assessment/)
  assert.match(browserSmoke, /contrastRatio >= 4\.5/)
})

test('the Portable market never flashes a console window for background commands on Windows', async () => {
  const [processLayer, restartLayer] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/dsh-cli.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/restart.ts'),
  ])

  assert.match(processLayer, /function spawnShim[\s\S]+windowsHide:\s*true/)
  assert.match(processLayer, /spawn\('taskkill',[\s\S]+windowsHide:\s*true/)
  assert.match(restartLayer, /spawn\(nodeExecutable\(\),[\s\S]+windowsHide:\s*true/)
  assert.match(restartLayer, /child = spawn\(file, args, \{[\s\S]+windowsHide: true/)
})

test('the market keeps implementation metadata and support controls out of the primary header', async () => {
  const [section, operations, styles, source] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/OperationsPanel.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
  ])

  const header = section.match(/<div className=\{css\.titleRow\}>[\s\S]*?<div className=\{css\.tabs\}>/)?.[0] ?? ''
  assert.doesNotMatch(header, /DSH-Portable|versionHint|doExportLog/)
  assert.doesNotMatch(section, /doExportLog|\/dsh-market\/logs|exportState/)
  assert.doesNotMatch(source, /exportLogs|\/dsh-market\/logs/)
  assert.match(operations, /if \(records\.length === 0\) return null/)
  assert.doesNotMatch(operations, /opEntryQuiet/)
  assert.doesNotMatch(styles, /\.repoLink|\.version|\.opEntryQuiet/)
  assert.doesNotMatch(header, /marketUpdate|dshmarket|dsh-market/)
})

test('plugin operations expose one truthful activation action after every mutation', async () => {
  const [{ completionAction, summarize }, section, panel, locales, routes] = await Promise.all([
    import('../app/vendor/dsh-portable-plugin-market/src/client/operations.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/OperationsPanel.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
  ])

  assert.equal(completionAction({ hot: true }), 'refresh')
  assert.equal(completionAction({ hot: false }), 'restart')
  assert.equal(completionAction({ activationAction: 'none', hot: false }), 'none')
  assert.equal(completionAction({ activationAction: 'refresh', hot: false }), 'refresh')
  assert.equal(completionAction({ activationAction: 'restart', hot: true }), 'restart')
  assert.equal(completionAction({ activation: { plugin: { state: 'restart' } } }), 'restart')
  assert.equal(completionAction({ activation: { plugin: { state: 'live' } } }), 'refresh')

  const summary = summarize([
    { id: '1', kind: 'install', name: 'a', state: 'done', nextAction: 'refresh' },
    { id: '2', kind: 'update', name: 'b', state: 'done', nextAction: 'restart' },
  ])
  assert.equal(summary.actionable, 2)

  assert.match(section, /completionAction\(body\)/)
  assert.doesNotMatch(section, /classified === 'none' \? 'restart'/)
  assert.doesNotMatch(section, /needsRefresh:\s*body\.hot\s*!==\s*true/)
  assert.match(section, /kind:\s*'uninstall'[\s\S]{0,200}state:\s*'running'/)
  assert.match(panel, /onRestart/)
  assert.match(panel, /record\.nextAction === 'refresh'/)
  assert.match(panel, /record\.nextAction === 'restart'/)
  assert.match(locales, /opDoneLive:/)
  assert.match(locales, /opDoneRestart:/)
  assert.match(routes, /activationAction: ok \|\| halfGone/)
  assert.match(routes, /addedPackages\.some\(name => packageHasClientPart/)
  assert.match(routes, /activation\?\.\[name\]\?\.state === 'restart'/)
})

test('the Plugins page owns the title and each market surface starts at its content', async () => {
  const [section, styles, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])

  assert.doesNotMatch(section, /className=\{css\.head\}|className=\{css\.titleRow\}|t\('subtitle'\)|t\('submitPlugin'\)/)
  assert.doesNotMatch(styles, /^\.(head|title|sub|submitLink)\b/m)
  assert.doesNotMatch(locales, /^\s*(subtitle|submitPlugin):/m)
  assert.match(section, /<div className=\{`\$\{css\.root\} notranslate`\} translate="no">\s*\{records\.length > 0/)
  assert.doesNotMatch(section, /marketViewSwitch|tabDiscover|tabInstalled/)
})

test('the Portable-owned market consumes Awesome directly without plugin-specific trust labels', async () => {
  const [registry, locales, routes, notice, manifest] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/registry.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/NOTICE.md'),
    read('app/vendor/dsh-portable-plugin-market/package.json').then(JSON.parse),
  ])

  assert.match(registry, /https:\/\/awesome-dsh-plugin\.com\/plugins\.json/)
  assert.doesNotMatch(`${registry}\n${locales}\n${routes}`, /dsh-codex-subscription/i)
  assert.doesNotMatch(await read('app/vendor/dsh-portable-plugin-market/src/client/market-data.ts'), /looksTerminal|\bcli\b[^\n]+终端/i)
  assert.doesNotMatch(locales, /危险|恶意|dangerous|malicious|unsafe/i)
  assert.match(routes, /这个版本刚发布|newly published/i)
  assert.match(routes, /force/)
  assert.match(notice, /dsh-market/i)
  assert.match(notice, /MIT/i)
  assert.equal(manifest.homepage, 'https://github.com/WSL043/DSH-Portable')
})

test('the catalog opens from a durable snapshot and coalesces background revalidation', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'dshm-registry-cache-'))
  const cacheFile = path.join(temporary, 'registry-cache.json')
  const registry = {
    updated: '2026-08-27T00:00:00Z',
    count: 1,
    categories: { utility: { zh: '工具', en: 'Utilities' } },
    plugins: [{
      name: 'fixture-plugin',
      owner: 'fixture',
      url: 'https://github.com/example/fixture-plugin',
      category: 'utility',
      description: { zh: '测试', en: 'Fixture' },
      install: 'fixture-plugin',
      added: '2026-08-27',
    }],
  }
  let requests = 0
  const server = createServer((request, response) => {
    requests += 1
    if (request.headers['if-none-match'] === '"fixture-v1"') {
      response.writeHead(304, { etag: '"fixture-v1"' })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json', etag: '"fixture-v1"' })
    response.end(JSON.stringify(registry))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const previous = process.env.DSHM_REGISTRY_URL
  process.env.DSHM_REGISTRY_URL = `http://127.0.0.1:${server.address().port}/plugins.json`
  try {
    const module = await import(`../app/vendor/dsh-portable-plugin-market/src/registry.ts?cache=${Date.now()}`)
    assert.deepEqual(await module.loadRegistry({ cacheFile }), registry)
    assert.equal(requests, 1)

    module.forgetCatalog()
    const snapshot = await module.readRegistrySnapshot(cacheFile)
    assert.deepEqual(snapshot?.registry, registry)
    assert.equal(typeof snapshot?.savedAt, 'string')

    const [first, second] = await Promise.all([
      module.revalidateRegistry({ cacheFile }),
      module.revalidateRegistry({ cacheFile }),
    ])
    assert.equal(first.changed, false)
    assert.equal(second.changed, false)
    assert.equal(requests, 2)
  } finally {
    if (previous === undefined) delete process.env.DSHM_REGISTRY_URL
    else process.env.DSHM_REGISTRY_URL = previous
    server.close()
    await once(server, 'close')
    await rm(temporary, { recursive: true, force: true })
  }
})

test('the market paints a cached catalog before its explicit freshness check completes', async () => {
  const [section, routes, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])
  assert.match(section, /mode=cache/)
  assert.match(section, /mode=refresh/)
  assert.match(routes, /readRegistrySnapshot/)
  assert.match(routes, /revalidateRegistry/)
  assert.match(locales, /catalogRefreshing:/)
  assert.match(locales, /catalogStale:/)
})

test('market provenance is explicit in the distribution notice without occupying product UI', async () => {
  const notice = await read('NOTICE.md')
  assert.match(notice, /https:\/\/github\.com\/dsh-market\/dsh-market/)
  assert.match(notice, /https:\/\/github\.com\/deepseek-ai\/awesome-dsh-plugin/)
})

test('the screenshot lightbox owns its portal container instead of sharing document.body with the host root', async () => {
  const [section, builtClient] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/client/client.js'),
  ])
  assert.match(section, /data-dsh-market-portal/)
  assert.match(section, /useMarketPortalHost\(\)/)
  assert.match(section, /useLayoutEffect\(\(\) => \{[\s\S]{0,500}document\.body\.appendChild\(host\)/)
  const portalFactory = section.match(/function marketPortalHost\(\): HTMLElement \{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.doesNotMatch(portalFactory, /document\.body\.appendChild/)
  assert.match(section, /useAutoCarousel\(shots\.length, startIndex, 0\)/)
  assert.doesNotMatch(section, /createPortal\([\s\S]{0,1800}document\.body/)
  assert.match(builtClient, /data-dsh-market-portal/)
})

test('the Portable market carries applicable upstream safety fixes as independently tested contracts', async () => {
  const [{ classifyPnpmFailure }, { resolvedNpmUpdateFailure }, verify, backup, patchSource, compatibilitySource] = await Promise.all([
    import('../app/vendor/dsh-portable-plugin-market/src/pnpm-compat.ts'),
    import('../app/vendor/dsh-portable-plugin-market/src/updates.ts'),
    import('../app/vendor/dsh-portable-plugin-market/src/verify.ts'),
    import('../app/vendor/dsh-portable-plugin-market/src/backup.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/patch.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/compatibility.ts'),
  ])

  assert.equal(classifyPnpmFailure('ERR_PNPM_UNEXPECTED_STORE Unexpected store location')?.code, 'unexpected-store')
  assert.equal(classifyPnpmFailure('ERR_PNPM_PATCH_FAILED Could not apply patch C:/p/a.patch')?.code, 'patch-failed')
  assert.equal(classifyPnpmFailure('{"message":"Cannot install package \\"fixture@https://example.invalid/fixture.tgz\\" because it has no \\"integrity\\" field"}')?.code, 'missing-tarball-integrity')
  assert.equal(classifyPnpmFailure(JSON.stringify({ err: { message: "EPERM: operation not permitted, rename 'C:\\profile\\node_modules\\@scope\\plugin_tmp_1234'" } }))?.code, 'windows-file-locked')

  assert.equal(resolvedNpmUpdateFailure({ before: '2.0.0', target: '2.1.0', after: '1.9.0' }), 'DOWNGRADE_DETECTED')
  assert.equal(resolvedNpmUpdateFailure({ before: '2.0.0', target: '2.1.0', after: '2.0.5' }), 'RESOLVED_VERSION_MISMATCH')
  assert.equal(resolvedNpmUpdateFailure({ before: '2.0.0', target: '2.1.0', after: '2.1.0' }), null)
  assert.equal(resolvedNpmUpdateFailure({ before: '2.0.0', target: '2.1.0-beta.1', after: '2.1.0', requireExactTarget: true }), 'RESOLVED_VERSION_MISMATCH')
  assert.equal(resolvedNpmUpdateFailure({ before: '2.1.0-beta.1', target: '2.0.0', after: '2.0.0', allowDowngrade: true }), null)

  assert.match(compatibilitySource, /export function introducedDuplicateNames/)
  assert.match(compatibilitySource, /before\.duplicateNames[\s\S]+after\.duplicateNames\.filter/)

  const root = await mkdtemp(path.join(os.tmpdir(), 'dshm-safety-'))
  try {
    assert.match(patchSource, /export function carrierDisableIds/)
    assert.match(patchSource, /disabled === true/)

    const profile = path.join(root, 'profile')
    const client = path.join(profile, 'node_modules', 'broken-client')
    await mkdir(client, { recursive: true })
    await writeFile(path.join(client, 'package.json'), JSON.stringify({ name: 'broken-client', dsh: { client: {} }, exports: { './client': './client.js' } }))
    await writeFile(path.join(client, 'client.js'), 'function {')
    assert.equal(verify.checkClientBundle('web', 'broken-client', profile).ok, false)

    const esmClient = path.join(profile, 'node_modules', 'esm-client')
    await mkdir(esmClient, { recursive: true })
    await writeFile(path.join(esmClient, 'package.json'), JSON.stringify({ name: 'esm-client', dsh: { client: {} }, exports: { './client': './client.js' } }))
    await writeFile(path.join(esmClient, 'client.js'), 'export const ready = true')
    await writeFile(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'broken-client': '1.0.0', 'esm-client': '1.0.0' } }))

    assert.equal(typeof verify.brokenClientBundles, 'function')
    assert.equal(typeof verify.newlyBrokenBundles, 'function')
    assert.deepEqual(verify.brokenClientBundles('web', profile).map(entry => entry.name), ['broken-client'])
    assert.deepEqual(
      verify.newlyBrokenBundles(
        [{ name: 'already-broken', reason: 'old' }],
        [{ name: 'already-broken', reason: 'old' }, { name: 'newly-broken', reason: 'new' }],
      ),
      [{ name: 'newly-broken', reason: 'new' }],
    )

    const files = path.join(root, 'backup-source')
    await mkdir(files, { recursive: true })
    await writeFile(path.join(files, 'package.json'), JSON.stringify({ name: 'profile' }))
    await writeFile(path.join(files, 'keep.txt'), 'ok')
    await writeFile(path.join(files, 'package.json.bak-asm'), 'stale')
    const archive = backup.createProfileBackup('web', files)
    assert.ok(archive.files.some((file) => file.path === 'keep.txt'))
    assert.equal(archive.files.some((file) => /\.bak\b/.test(file.path)), false)

    assert.deepEqual(backup.unportableDeps({
      portable: '^1.0.0',
      absoluteFile: 'file:C:\\work\\plugin',
      absoluteLink: 'link:/opt/plugin',
      relativeFile: 'file:../plugin',
    }), [
      { name: 'absoluteFile', spec: 'file:C:\\work\\plugin' },
      { name: 'absoluteLink', spec: 'link:/opt/plugin' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('all activation cleanups run on uninstall and unpublished host peers get one scoped retry', async () => {
  const [routes, install] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/install.ts'),
  ])
  assert.match(routes, /const unmounted = await hotUnmount\(name\)[\s\S]{0,240}await themes\.setEntryDisabled\(name, true\)/)
  assert.match(install, /AUTO_INSTALL_PEERS_OFF\s*=\s*'--config\.auto-install-peers=false'/)
  assert.match(install, /isUnpublishedHostPeer/)
})

test('profile checks distinguish an unknown in-box bundle from a missing community bundle', async () => {
  const { buildBundleLayers } = await import('../app/vendor/dsh-portable-plugin-market/src/check.ts')
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'dshm-inbox-resolution-'))
  try {
    const profile = path.join(temporary, 'profiles', 'web')
    const inbox = '@deepseek-ai/dsh-web-app'
    const direct = path.join(profile, 'node_modules', '@deepseek-ai', 'dsh-web-app')
    const parent = path.join(temporary, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-web-app')
    await mkdir(direct, { recursive: true })
    await mkdir(parent, { recursive: true })
    await writeFile(path.join(profile, 'package.json'), JSON.stringify({ name: 'profile' }))
    await writeFile(path.join(direct, 'package.json'), JSON.stringify({ name: inbox, version: '0.0.1' }))
    await writeFile(path.join(parent, 'package.json'), JSON.stringify({ name: inbox, dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
    await writeFile(path.join(parent, 'cordis.patch.yml'), '[]\n')

    const resolved = buildBundleLayers(profile, [inbox], {}, null).bundles[0]
    assert.equal(path.resolve(resolved.directory), path.resolve(parent), 'a stale direct profile copy must not shadow the host/workspace layer')
    assert.equal(resolved.error, null)

    await rm(path.join(temporary, 'profiles', 'node_modules'), { recursive: true, force: true })
    const unknown = buildBundleLayers(profile, [inbox, 'missing-community'], {}, null).bundles
    assert.equal(unknown[0].unresolvedInbox, true)
    assert.equal(unknown[0].error, null)
    assert.match(unknown[1].error, /not installed/)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test('validation reconciles a manifest when pnpm removed a broken package before failing', async () => {
  const { validateAddedPlugins } = await import('../app/vendor/dsh-portable-plugin-market/src/install.ts')
  const profile = await mkdtemp(path.join(os.tmpdir(), 'dshm-validation-reconcile-'))
  try {
    const packageDir = path.join(profile, 'node_modules', 'broken-plugin')
    await mkdir(packageDir, { recursive: true })
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'broken-plugin', version: '1.0.0' }))
    await writeFile(path.join(profile, 'package.json'), JSON.stringify({
      dependencies: { 'broken-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['broken-plugin'] } },
    }))
    const run = async () => {
      await rm(packageDir, { recursive: true, force: true })
      return { exitCode: 1, timedOut: false, cancelled: false, stdout: '', stderr: 'partial remove' }
    }
    const result = await validateAddedPlugins(run, 'web', new Set(), profile)
    const manifest = JSON.parse(await readFile(path.join(profile, 'package.json'), 'utf8'))
    assert.deepEqual(result.removedBroken, ['broken-plugin'])
    assert.equal(manifest.dependencies['broken-plugin'], undefined)
    assert.deepEqual(manifest.dsh.profile.bundles, [])
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})

test('catalog state changes reset scrolling without browser scroll anchoring', async () => {
  const [section, styles] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
  ])
  assert.match(section, /useLayoutEffect\(\(\) => \{[\s\S]{0,300}bodyRef\.current[\s\S]{0,300}\}, \[tab, q, cat, sortField, sortDir, timeRange, qInstalled, installedView\]\)/)
  assert.match(styles, /\.body\s*\{[^}]*overflow-anchor:\s*none/s)
})

test('uninstall refuses to orphan user-authored patch references', async () => {
  const [patchSource, routes] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/patch.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
  ])
  assert.match(patchSource, /export function userPatchPackageReferences/)
  assert.match(patchSource, /row\.group === true && Array\.isArray\(row\.config\)/)
  assert.match(patchSource, /name === packageName \|\| name\.startsWith\(`\$\{packageName\}\/`\)/)
  const uninstall = routes.slice(routes.indexOf("path: '/dsh-market/uninstall'"), routes.indexOf("path: '/dsh-market/rollback'"))
  assert.match(uninstall, /userPatchPackageReferences/)
  assert.match(uninstall, /userPatchReferenced/)
  assert.match(uninstall, /userPatchInspectionFailed/)
})

test('the host-peer retry is scoped to DSH runtime peers and runs at most once', async () => {
  const { withHoistRecovery, AUTO_INSTALL_PEERS_OFF } = await import('../app/vendor/dsh-portable-plugin-market/src/install.ts')
  const profile = await mkdtemp(path.join(os.tmpdir(), 'dshm-host-peer-'))
  try {
    await writeFile(path.join(profile, 'package.json'), JSON.stringify({ dependencies: {} }))
    const calls = []
    const run = async (_profile, args) => {
      calls.push(args)
      if (calls.length === 1) {
        return {
          exitCode: 1, timedOut: false, cancelled: false, stdout: '',
          stderr: 'ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/@deepseek-ai%2Fdsh-runtime: Not Found - 404\nThis error happened while installing a direct dependency',
        }
      }
      return { exitCode: 0, timedOut: false, cancelled: false, stdout: 'ok', stderr: '' }
    }
    const result = await withHoistRecovery(run, 'web', ['add', 'demo'], profile)
    assert.equal(result.exitCode, 0)
    assert.deepEqual(calls, [
      ['add', 'demo'],
      ['add', AUTO_INSTALL_PEERS_OFF, 'demo'],
    ])

    calls.length = 0
    const ordinary = async (_profile, args) => {
      calls.push(args)
      return {
        exitCode: 1, timedOut: false, cancelled: false, stdout: '',
        stderr: 'ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/ordinary-missing: Not Found - 404',
      }
    }
    await withHoistRecovery(ordinary, 'web', ['add', 'ordinary-missing'], profile)
    assert.deepEqual(calls.filter((args) => args[0] === 'add'), [['add', 'ordinary-missing']])
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})

test('opening the market revalidates installed-plugin updates instead of serving the 30-minute cache', async () => {
  const section = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  const initialEffect = section.match(/useEffect\(\(\) => \{\s*void loadCatalog\(\)[\s\S]*?\n\s*\}, \[refreshInstalled, loadCatalog\]\)/)?.[0] ?? ''

  assert.match(initialEffect, /refreshInstalled\(true\)/)
  assert.doesNotMatch(initialEffect, /refreshInstalled\(\)\s*$/m)
})

test('plugin market keeps old-host tabs and modern manager action mutually exclusive', async () => {
  const [entry, compat, section] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/index.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/slot-compat.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
  ])
  assert.match(entry, /coordinateMarketSurfaces\(ctx\.slots/)
  assert.match(compat, /PORTABLE_ACTIONS_SLOT/)
  assert.match(compat, /LEGACY_PLUGIN_TAB_SLOT/)
  assert.match(compat, /factories\.legacy/)
  assert.match(entry, /id:\s*'market'[\s\S]*view:\s*'discover'/)
  assert.match(entry, /id:\s*'installed'[\s\S]*view:\s*'installed'/)
  assert.match(entry, /label:\s*\(\)\s*=>\s*t\('tabInstalled'\)/)
  assert.match(section, /view:\s*'discover'\s*\|\s*'installed'/)
  assert.doesNotMatch(section, /marketViewSwitch/)
})

test('installed plugins surface keeps its count and update state visible', async () => {
  const [section, styles, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])

  assert.match(section, /const installedCount = Object\.keys\(installed\)\.filter\(/)
  assert.match(section, /className=\{css\.installedSummary\}/)
  assert.match(section, /updatableNames\.length > 0[\s\S]*css\.installedUpdateDot/)
  assert.match(styles, /\.installedSummary\s*\{/)
  assert.match(styles, /\.installedUpdateDot\s*\{/)
  assert.match(locales, /^\s*installedCount:/m)
  assert.match(locales, /^\s*updatesAvailable:/m)
})

test('plugin updates remain visible in the market activity panel', async () => {
  const section = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  const updateFlow = section.slice(section.indexOf('const doUpdate ='), section.indexOf('const doUseSkin ='))
  assert.match(updateFlow, /kind:\s*'update'/)
  assert.match(updateFlow, /state:\s*'running'/)
  assert.match(updateFlow, /state:\s*'done'/)
  assert.match(updateFlow, /state:\s*'failed'/)
  assert.match(updateFlow, /drop\(list, updateRecordId\)/)
})

test('an explicit plugin update applies fresh releases without a second age confirmation', async () => {
  const [routes, client, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])
  const updateRoute = routes.slice(routes.indexOf("path: '/dsh-market/update'"), routes.indexOf("path: '/dsh-market/setup-pnpm'"))

  assert.doesNotMatch(updateRoute, /if \(!force && !isGit[\s\S]*latestPublishedRecently\(name\)/)
  assert.doesNotMatch(updateRoute, /confirmationRequired/)
  assert.ok(updateRoute.includes('await runPlugin(config.profile, addArgs)'))
  assert.match(updateRoute, /const addArgs = \['add', RELEASE_AGE_OVERRIDE, target\]/)
  assert.doesNotMatch(client, /freshReleaseConfirmation|confirmationRequired/)
  assert.doesNotMatch(locales, /freshUpdateConfirm:/)
})

test('AI repair prompt does not recommend bundle surgery for peer-range-only warnings', async () => {
  const [diagnostics, promptSource, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/client/Diagnostics.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/ai-fix.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])

  assert.match(diagnostics, /buildAiFixPrompt\(report, t\)/)
  assert.match(promptSource, /peerRangeOnly/)
  assert.match(promptSource, /peerRangeOnly \? 'aiFixPeerRange' : 'aiFixScope'/)
  assert.match(locales, /aiFixPeerRange:/)

  const { buildAiFixPrompt } = await import('../app/vendor/dsh-portable-plugin-market/src/client/ai-fix.ts')
  const messages = {
    aiFixIntro: 'repair {0}', checkErrors: 'errors', checkWarnings: 'warnings', catOrder: 'order',
    aiFixPeerRange: 'UPDATE THE PLUGIN; DO NOT EDIT THE PROFILE', aiFixScope: 'EDIT BUNDLES', aiFixConservative: 'ONLY THIS ISSUE',
  }
  const prompt = buildAiFixPrompt({
    profile: 'portable/web', duplicates: [], multiVersion: [], orderConflicts: [],
    peerMismatches: [{ satisfied: false }, { satisfied: true }, { satisfied: null }],
    summary: { errors: [], warnings: ['plugin peer range does not match host'] },
  }, key => messages[key])
  assert.match(prompt, /UPDATE THE PLUGIN/)
  assert.doesNotMatch(prompt, /EDIT BUNDLES/)
})

test('catalog release archives are accepted only when bound to the entry repository', async () => {
  const { installTargetFor, verifiedNpmTargetFor } = await import('../app/vendor/dsh-portable-plugin-market/src/sources.ts')
  const own = 'https://github.com/example/plugin/releases/download/v1.2.3/plugin-1.2.3.tgz'
  const digest = '00'.repeat(64)
  const integrity = `sha512-${Buffer.from(digest, 'hex').toString('base64')}`
  const provenance = repository => ({
    attestations: [{
      predicateType: 'https://slsa.dev/provenance/v1',
      bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify({
        subject: [{ name: 'pkg:npm/example-plugin@1.2.3', digest: { sha512: digest } }],
        predicate: { buildDefinition: { externalParameters: { workflow: { repository } } } },
      })).toString('base64') } },
    }],
  })
  const metadata = repository => ({
    name: 'example-plugin', version: '1.2.3', repository,
    dist: { integrity },
  })

  assert.equal(installTargetFor({ url: 'https://github.com/example/plugin', tarball: own }), own)
  assert.equal(
    installTargetFor({
      url: 'https://github.com/example/plugin',
      tarball: 'https://github.com/other/repo/releases/download/v1/plugin.tgz',
    }),
    'github:example/plugin',
  )
  assert.equal(
    installTargetFor({
      url: 'https://github.com/example/plugin',
      tarball: 'https://release-assets.githubusercontent.com/unsafe/plugin.tgz',
    }),
    'github:example/plugin',
  )

  assert.equal(verifiedNpmTargetFor(
    { name: 'example-plugin', url: 'https://github.com/example/plugin' },
    metadata({ type: 'git', url: 'git+https://github.com/example/plugin.git' }),
    provenance('https://github.com/example/plugin'),
  ), 'example-plugin')
  assert.equal(verifiedNpmTargetFor(
    { name: 'example-plugin', url: 'https://github.com/example/plugin' },
    metadata({ url: 'https://github.com/attacker/lookalike.git' }),
    provenance('https://github.com/example/plugin'),
  ), null)
  assert.equal(verifiedNpmTargetFor(
    { name: 'example-plugin', url: 'https://github.com/example/plugin' },
    metadata({ url: 'https://github.com/example/plugin.git' }),
    provenance('https://github.com/attacker/lookalike'),
  ), null)
  assert.equal(verifiedNpmTargetFor(
    { name: 'example-plugin', url: 'https://github.com/example/collection/tree/main/packages/plugin' },
    metadata({ url: 'https://github.com/example/collection.git', directory: 'packages/other' }),
    provenance('https://github.com/example/collection'),
  ), null)
  assert.equal(verifiedNpmTargetFor(
    { name: 'example-plugin', url: 'https://github.com/example/collection/tree/main/packages/plugin' },
    metadata({ url: 'https://github.com/example/collection.git', directory: 'packages/plugin' }),
    provenance('https://github.com/example/collection'),
  ), 'example-plugin')
})

test('install resolves a missing catalog npm mapping only through repository-verified metadata', async () => {
  const routes = await readFile(path.join(root, 'app/vendor/dsh-portable-plugin-market/src/routes.ts'), 'utf8')
  assert.match(routes, /await resolveInstallTarget\(entry\)/)
  assert.match(routes, /registry\.npmjs\.org/)
  assert.match(routes, /verifiedNpmTargetFor\(entry, metadata, attestations\)/)
  assert.match(routes, /parsed\.hostname === 'registry\.npmjs\.org'/)
  assert.match(routes, /parsed\.pathname\.startsWith\('\/-\/npm\/v1\/attestations\/'\)/)
})

test('a half-failed uninstall can atomically remove a vanished plugin from both manifest lists', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dshm-half-uninstall-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: 'profile',
    dependencies: { keep: '1.0.0', ghost: '2.0.0' },
    dsh: { profile: { bundles: ['keep', 'ghost'] } },
  }, null, 2))
  const { dropFromManifest } = await import('../app/vendor/dsh-portable-plugin-market/src/profile.ts')

  assert.equal(dropFromManifest('web', 'ghost', root), true)
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dependencies, { keep: '1.0.0' })
  assert.deepEqual(manifest.dsh.profile.bundles, ['keep'])
  assert.equal(dropFromManifest('web', 'ghost', root), false)
})

test('a failed install restores the exact dependency and bundle state without touching other profile fields', async (t) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'dshm-failed-install-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const manifestFile = path.join(profile, 'package.json')
  await writeFile(manifestFile, JSON.stringify({
    name: 'profile',
    dependencies: { keep: '1.0.0' },
    dsh: { profile: { bundles: ['keep'], preset: 'standard' } },
    portableMarker: { preserve: true },
  }, null, 2))
  const {
    readProfileManifestSnapshot,
    restoreProfileManifest,
  } = await import('../app/vendor/dsh-portable-plugin-market/src/profile.ts')

  const snapshot = readProfileManifestSnapshot('web', profile)
  await writeFile(manifestFile, JSON.stringify({
    name: 'profile',
    dependencies: { keep: '1.0.0', ghost: '2.0.0' },
    dsh: { profile: { bundles: ['keep', 'ghost'], preset: 'standard' } },
    portableMarker: { preserve: true },
  }, null, 2))

  assert.deepEqual(restoreProfileManifest('web', snapshot, profile).sort(), ['ghost'])
  const restored = JSON.parse(await readFile(manifestFile, 'utf8'))
  assert.deepEqual(restored.dependencies, { keep: '1.0.0' })
  assert.deepEqual(restored.dsh.profile, { bundles: ['keep'], preset: 'standard' })
  assert.deepEqual(restored.portableMarker, { preserve: true })
})

test('manifest rollback preserves whether the bundle field existed and its exact order', async (t) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'dshm-bundle-shape-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const manifestFile = path.join(profile, 'package.json')
  const {
    readProfileManifestSnapshot,
    restoreProfileManifest,
  } = await import('../app/vendor/dsh-portable-plugin-market/src/profile.ts')

  await writeFile(manifestFile, JSON.stringify({ dependencies: {}, dsh: { profile: { preset: 'standard' } } }, null, 2))
  const absent = readProfileManifestSnapshot('web', profile)
  await writeFile(manifestFile, JSON.stringify({ dependencies: {}, dsh: { profile: { preset: 'standard', bundles: ['ghost'] } } }, null, 2))
  assert.deepEqual(restoreProfileManifest('web', absent, profile), ['ghost'])
  assert.equal(Object.hasOwn(JSON.parse(await readFile(manifestFile, 'utf8')).dsh.profile, 'bundles'), false)

  await writeFile(manifestFile, JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: ['b', 'a', 'b'] } } }, null, 2))
  const ordered = readProfileManifestSnapshot('web', profile)
  await writeFile(manifestFile, JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: ['a', 'b'] } } }, null, 2))
  assert.deepEqual(restoreProfileManifest('web', ordered, profile), ['dsh.profile.bundles'])
  assert.deepEqual(JSON.parse(await readFile(manifestFile, 'utf8')).dsh.profile.bundles, ['b', 'a', 'b'])
})

test('post-operation health detects only newly unresolved profile bundles', async (t) => {
  const { introducedUnresolvedBundles } = await import('../app/vendor/dsh-portable-plugin-market/src/profile.ts')
  assert.deepEqual(introducedUnresolvedBundles(['old'], ['old', 'ghost']), ['ghost'])
  assert.deepEqual(introducedUnresolvedBundles(['old'], ['old']), [])
  assert.deepEqual(introducedUnresolvedBundles(['old'], ['new', 'new']), ['new'])
})

test('install and update routes gate success on post-operation profile health', async () => {
  const routes = await read('app/vendor/dsh-portable-plugin-market/src/routes.ts')
  assert.match(routes, /introducedUnresolvedBundles/)
  assert.match(routes, /installBootBefore/)
  assert.match(routes, /updateBootBefore/)
  assert.match(routes, /profile-health/)
  assert.match(routes, /resolvedNpmUpdateFailure/)
  assert.match(routes, /failureCode: versionFailure/)
  assert.match(routes, /layer\.unresolvedInbox !== true/)
})

test('diagnostics classify peer mismatches before exposing repair actions', async () => {
  const [routes, diagnostics, promptSource, locales] = await Promise.all([
    read('app/vendor/dsh-portable-plugin-market/src/routes.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Diagnostics.tsx'),
    read('app/vendor/dsh-portable-plugin-market/src/client/ai-fix.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts'),
  ])

  assert.match(routes, /row\.verdict\s*=\s*row\.satisfied === false[\s\S]*classifyPeer/)
  assert.match(diagnostics, /peerRisk/)
  assert.match(diagnostics, /peerWarning/)
  assert.match(diagnostics, /catRisk > 0/)
  assert.match(promptSource, /aiFixDetect/)
  assert.match(promptSource, /aiFixIfSelf/)
  assert.match(locales, /aiFixDetect:/)
  assert.match(locales, /aiFixIfSelf:/)
})

test('workspace and unknown peer protocols never become false incompatibility warnings', async () => {
  const source = await read('app/vendor/dsh-portable-plugin-market/src/check.ts')
  assert.match(source, /const workspaceSemver = \/workspace:/)
  assert.match(source, /normalizedRange = range\.replace\(workspaceSemver/)
  assert.match(source, /if \(parseSemver\(target\) === null\) return null/)
  assert.match(source, /if \(outcomes\.some\(out => out === null\)\) return null/)
})

test('catalog entries remain visible when upstream assigns more than one category', async () => {
  const { visiblePlugins, themePlugins } = await import('../app/vendor/dsh-portable-plugin-market/src/client/market-data.ts')
  const plugin = {
    name: 'multi', owner: 'author', url: 'https://github.com/author/multi',
    category: ['ui', 'theme'], description: { en: 'test' },
  }
  assert.deepEqual(visiblePlugins([plugin], { category: 'ui', query: '', lang: 'en', sort: 'stars-desc' }), [plugin])
  assert.deepEqual(themePlugins([plugin]), [plugin])
})

test('catalog search treats adjacent Han and Latin terms like their spaced forms', async () => {
  const { visiblePlugins } = await import('../app/vendor/dsh-portable-plugin-market/src/client/market-data.ts')
  const plugin = {
    name: 'mcp-tools', owner: 'author', url: 'https://github.com/author/mcp-tools',
    category: 'tools', description: { zh: 'MCP 管理工具' },
  }
  const search = query => visiblePlugins([plugin], {
    category: 'all', query, lang: 'zh', sort: 'stars-desc',
  })
  assert.deepEqual(search('MCP管理'), [plugin])
  assert.deepEqual(search('管理MCP'), [])
  plugin.description.zh = '管理 MCP 工具'
  assert.deepEqual(search('管理MCP'), [plugin])
})

test('the discover pager stays compact on the real settings-column width', async () => {
  const [{ pageItems }, css, section] = await Promise.all([
    import('../app/vendor/dsh-portable-plugin-market/src/client/market-data.ts'),
    read('app/vendor/dsh-portable-plugin-market/src/client/Market.module.css'),
    read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx'),
  ])
  assert.ok(pageItems(1, 17).filter(item => typeof item === 'number').length <= 5)
  assert.match(css, /\.root\{[^}]*container-type:inline-size/)
  assert.match(css, /\.pager\{[^}]*flex-wrap:nowrap/)
  assert.match(css, /\.pagerMeta\{[^}]*flex-wrap:nowrap/)
  assert.match(section, /className=\{css\.pagerMeta\}/)
  assert.doesNotMatch(section, /aria-label=\{t\('(?:first|last)Page'\)\}/)
})

test('an in-flight install remains visible after the settings page remounts', async () => {
  const section = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  assert.match(section, /dshm-pending[\s\S]*name:\s*plugin\.name/)
  assert.match(section, /recovered-install:/)
  assert.match(section, /record\.url === busyUrl[\s\S]*state:\s*'done'/)
  assert.match(section, /record\.url === busyUrl[\s\S]*state:\s*'failed'/)
})

test('native restart transport loss is verified by the next boot before reporting failure', async () => {
  const section = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  const restart = await read('app/vendor/dsh-portable-plugin-market/src/client/restart-app.ts')
  assert.match(section, /restartApp\(bootId\)/)
  assert.match(restart, /DSH_PORTABLE_RESTART_UNCONFIRMED/)
  assert.match(section, /setInstallError\(t\('restartFail'\)/)
  assert.match(restart, /next\.boot !== previousBoot[\s\S]*location\.reload\(\)/)
})

test('GitHub plugin update checks use the unmetered git ref advertisement', async () => {
  const source = await read('app/vendor/dsh-portable-plugin-market/src/updates.ts')
  assert.match(source, /export function parseGitHeadAdvertisement/)
  assert.ok(source.includes('return /([0-9a-f]{40}) HEAD/.exec(payload)?.[1] ?? null'))
  assert.match(source, /info\/refs\?service=git-upload-pack/)
  assert.doesNotMatch(source, /api\.github\.com\/repos\/\$\{gh\[1\]\}\/commits\/HEAD/)
})

test('plugin profile transfer no longer duplicates Portable data migration in market navigation', async () => {
  const locales = await read('app/vendor/dsh-portable-plugin-market/src/client/locales.ts')
  const section = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  assert.doesNotMatch(locales, /^\s*tabBackup:/m)
  assert.doesNotMatch(section, /setTab\(['"]backup['"]\)/)
  assert.doesNotMatch(locales, /^\s*(?:backupLocal|backupHint|webdav|gist):/m)
})

test('finished products verify and smoke the visual market through the real DSH host', async () => {
  const [runtime, smoke, browserSmoke, workflow, windows, mac, linux, officialCycle, defaultPluginUi] = await Promise.all([
    read('scripts/verify-runtime.mjs'),
    read('scripts/smoke-plugin-marketplace.mjs'),
    read('scripts/smoke-windows-tray-bridge.mjs'),
    read('.github/workflows/ci.yml'),
    read('scripts/build-windows.ps1'),
    read('scripts/build-macos.sh'),
    read('scripts/build-linux.sh'),
    read('scripts/smoke-windows-official-plugin-cycle.mjs'),
    read('scripts/verify-default-plugin-ui.mjs'),
  ])

  assert.match(runtime, /@wsl043\/dsh-portable-plugin-market\/package\.json/)
  assert.match(runtime, /@wsl043\/dsh-portable-plugin-market\/client/)
  assert.match(runtime, /assert\.match\(marketManifest\.version,\s*\/\^0\\\.1\\\.0-beta/s)
  assert.match(smoke, /\/dsh-market\/status/)
  assert.match(smoke, /\/dsh-market\/installed/)
  assert.match(smoke, /defaultsForProduct/)
  assert.match(smoke, /configuredDefaultNames/)
  assert.match(smoke, /productDefaults/)
  assert.doesNotMatch(smoke, /['"]1\.0\.4['"]|['"]1\.0\.6['"]/) // version is read from the finished product
  assert.match(smoke, /--dump-config/)
  assert.doesNotMatch(smoke, /dsh-chat-manager|dsh-image-viewer|ui-workspace-session-delete/)
  assert.match(smoke, /\/dsh-market\/registry/)
  assert.match(smoke, /registry[^\n]+plugins/)
  assert.match(smoke, /plugins\.length\s*>=\s*1_000/)
  assert.match(smoke, /canonicalPluginIdentity/)
  assert.match(smoke, /plugin\.screenshots/)
  assert.match(browserSmoke, /DSH_PORTABLE_OFFICIAL_MARKET:\s*['"]1['"]/)
  assert.match(browserSmoke, /data-plugin-panel/)
  assert.match(browserSmoke, /official Discover remains available without a default community index/)
  assert.match(browserSmoke, /data-plugin-tab/)
  assert.doesNotMatch(browserSmoke, /data-market-entry|data-portable-shot|data-portable-viewer|projectHref/)
  assert.match(browserSmoke, /retiredPluginOptions/)
  assert.doesNotMatch(browserSmoke, /Plugin Market settings section|persisted compact market view|localStorage\.getItem\('dshm-market-view'\)/)
  assert.match(workflow, /node scripts\/smoke-windows-official-plugin-cycle\.mjs/)
  assert.match(workflow, /node scripts\/verify-default-plugin-ui\.mjs/)
  assert.match(officialCycle, /cycle\.cancelUninstall = true/)
  assert.match(officialCycle, /cycle\.reinstalledAndEnabled = true/)
  assert.match(officialCycle, /probeConcurrentWriters/)
  assert.match(officialCycle, /update must preserve enablement/)
  assert.match(defaultPluginUi, /draftPreserved:\s*true/)
  assert.equal((workflow.match(/smoke-plugin-marketplace\.mjs/g) || []).length, 3)

  for (const build of [windows, mac, linux]) {
    assert.match(build, /dsh-market-LICENSE\.txt/)
    assert.match(build, /app[\\/]vendor/)
  }
})

test('the built-in market resolves from the movable profile fallback after a folder move', async () => {
  const core = await import('../launcher/portable-core.mjs')
  const parent = await mkdtemp(path.join(os.tmpdir(), 'dsh-market-fallback-'))
  const first = path.join(parent, 'first')
  const second = path.join(parent, 'second')
  try {
    const marketRoot = path.join(first, 'app', 'node_modules', '@wsl043', 'dsh-portable-plugin-market')
    const bridgeRoot = path.join(first, 'app', 'node_modules', '@wsl043', 'dsh-portable-desktop-bridge')
    await mkdir(marketRoot, { recursive: true })
    await mkdir(bridgeRoot, { recursive: true })
    await writeFile(path.join(marketRoot, 'package.json'), '{"name":"@wsl043/dsh-portable-plugin-market"}\n')
    await writeFile(path.join(bridgeRoot, 'package.json'), '{"name":"@wsl043/dsh-portable-desktop-bridge"}\n')

    const layout = core.layoutForRoot(first, process.platform)
    await core.ensureDesktopBridgeFallback(layout)
    assert.equal(await realpath(layout.pluginMarketFallback), await realpath(marketRoot))

    await rename(first, second)
    const moved = core.layoutForRoot(second, process.platform)
    await core.ensureDesktopBridgeFallback(moved)
    assert.equal(await realpath(moved.pluginMarketFallback), await realpath(path.join(second, 'app', 'node_modules', '@wsl043', 'dsh-portable-plugin-market')))
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('release candidates never replace the stable automatic-update channel', async () => {
  const [workflow, policy] = await Promise.all([
    read('.github/workflows/publish.yml'),
    import('../scripts/version-policy.mjs'),
  ])
  assert.equal(policy.classifyProductVersion('0.4.0').updateChannelTag, 'update-channel-stable')
  assert.equal(policy.classifyProductVersion('0.4.0-rc.2').channel, 'candidate')
  assert.equal(policy.classifyProductVersion('0.4.0-rc.2').updateChannelTag, 'update-channel-stable')
  assert.match(workflow, /UPDATE_CHANNEL_TAG:\s*update-channel-stable/)
  assert.match(workflow, /if \[ "\$RELEASE_CHANNEL" = stable \]; then[\s\S]+update-channel-candidate/)
})


test('market loading requirements match the services its client entry uses', async () => {
  const base = 'app/vendor/dsh-portable-plugin-market/'
  const manifest = JSON.parse(await read(base + 'package.json'))
  const source = await read(base + 'src/client/index.ts')
  const providers = {
    '@deepseek-ai/dsh-client-locale': 'locale',
    '@deepseek-ai/dsh-client-ui-settings': 'slots',
    '@deepseek-ai/dsh-client-ui-theme': 'theme',
    '@deepseek-ai/dsh-client-connection': 'connection',
    '@deepseek-ai/dsh-client-runtime': 'runtime',
  }
  const used = [...new Set([...source.matchAll(/\bctx\.([A-Za-z][A-Za-z0-9]*)/g)].map(match => match[1]))]
    .filter(service => service !== 'effect').sort()
  const declared = manifest.dsh.client.inject.map(seam => {
    assert.ok(providers[seam], `Declare the service supplied by ${seam}`)
    return providers[seam]
  }).sort()
  assert.deepEqual(declared, used, 'unused requirements can block the whole client entry')
})

test('batch updates leave disabled and pending plugins untouched without hiding individual updates', async () => {
  const { batchUpdateNames } = await import('../app/vendor/dsh-portable-plugin-market/src/client/market-data.ts')
  const installed = { enabled: '1', disabled: '1', pending: '1', current: '1', 'dsh-market': '1' }
  const updates = Object.fromEntries(['enabled', 'disabled', 'pending', 'dsh-market', 'not-installed'].map(name => [name, { updateAvailable: true }]))
  assert.deepEqual(batchUpdateNames(installed, updates, new Set(['disabled']), ['pending'], 'dsh-market'), ['enabled'])
  assert.deepEqual(batchUpdateNames(installed, updates, new Set(), ['pending'], 'dsh-market'), ['enabled', 'disabled'])
  assert.equal(updates.disabled.updateAvailable, true)
  const source = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  assert.match(source, /batchUpdateNames\(installed, updates, effectiveDisabledSet, updatedNames, selfName\)/)
  assert.match(source, /: status && status\.updateAvailable\s*\? \([\s\S]*?onClick=\{\(\) => doUpdate\(name\)\}/)
})

test('market discovery does not retain hidden cloud-backup side effects', async () => {
  const source = await read('app/vendor/dsh-portable-plugin-market/src/client/MarketSection.tsx')
  assert.doesNotMatch(source, /dshm-webdav|dshm-gist|\/dsh-market\/(?:webdav|gist|backup|restore)\b/)
  assert.doesNotMatch(source, /\{false\s*\?\s*\(/)
})

test('removal reads the patch rows a package inserted before its directory is deleted (dsh-market #800)', async () => {
  const routes = await readFile(new URL('../app/vendor/dsh-portable-plugin-market/src/routes.ts', import.meta.url), 'utf8')
  const removeCall = "runPlugin(config.profile, ['remove', name])"
  let from = 0
  let paths = 0
  while (routes.indexOf(removeCall, from) !== -1) {
    const at = routes.indexOf(removeCall, from)
    const before = routes.lastIndexOf('const patchRowIds = rowIdsForPackage(host, activeProfileDir, name)', at)
    assert.ok(before !== -1 && at - before < 600, 'rows must be read right before the remove at offset ' + at)
    const after = routes.indexOf('removeRowBlocks(userPatchPath, patchRowIds)', at)
    assert.ok(after !== -1 && after - at < 3500, 'the saved rows must be removed after the remove at offset ' + at)
    paths += 1
    from = at + removeCall.length
  }
  assert.equal(paths, 2, 'both the single uninstall and the market-managed removal keep this order')
  assert.ok(!routes.includes('removeRowBlocks(userPatchPath, rowIdsForPackage(host, activeProfileDir, name))'), 'rows are never derived after the package is gone')
})

test('a refused Beta or stable move drops the update cache, and a failed update re-checks the offer', async () => {
  const routes = await readFile(new URL('../app/vendor/dsh-portable-plugin-market/src/routes.ts', import.meta.url), 'utf8')
  for (const message of ['The selected Beta is no longer a newer available release', 'The selected stable release is no longer a valid return from this Beta']) {
    const at = routes.indexOf(message)
    assert.ok(at !== -1)
    assert.ok(routes.slice(Math.max(0, at - 120), at).includes('invalidateUpdates()'), message + ' must refresh the cache first')
  }
  const client = await readFile(new URL('../app/vendor/dsh-portable-plugin-market/src/client/PluginUpdates.tsx', import.meta.url), 'utf8')
  assert.ok(client.includes('setTimeout(() => { void check(true) }, 0)'))
})

test('desktop bridge emits legacy-overlay field markers, admits loopback HTTP mirrors, and forwards baseStateRoot on storage cleanup', async (t) => {
  const [clientSource, bridgeIndex] = await Promise.all([
    read('desktop-bridge/lib/client.js'),
    import('../desktop-bridge/lib/index.js'),
  ])

  assert.match(clientSource, /'data-dsh-portable-field':\s*key/)
  assert.match(clientSource, /booleanRow\('keepCacheInPortableFolder'/)
  assert.match(clientSource, /'data-dsh-portable-field':\s*'customUpdateMirror'/)

  assert.equal(bridgeIndex.normalizeCustomUpdateMirror(''), '')
  assert.equal(bridgeIndex.normalizeCustomUpdateMirror('https://mirror.example/prefix'), 'https://mirror.example/prefix/')
  assert.equal(bridgeIndex.normalizeCustomUpdateMirror('http://127.0.0.1:8080/mirror'), 'http://127.0.0.1:8080/mirror/')
  assert.equal(bridgeIndex.normalizeCustomUpdateMirror('http://localhost:9000'), 'http://localhost:9000/')
  assert.equal(bridgeIndex.normalizeCustomUpdateMirror('http://[::1]:8443/prefix'), 'http://[::1]:8443/prefix/')
  assert.throws(() => bridgeIndex.normalizeCustomUpdateMirror('http://insecure.example/'), /HTTPS/)
  assert.throws(() => bridgeIndex.normalizeCustomUpdateMirror('http://user:pass@127.0.0.1:8080/'), /HTTPS/)
  assert.throws(() => bridgeIndex.normalizeCustomUpdateMirror('http://127.0.0.1:8080/?q=1'), /HTTPS/)

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-bridge-parity-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const envRoot = path.join(tempRoot, 'environments', 'dev')
  await mkdir(path.join(tempRoot, 'data'), { recursive: true })
  await mkdir(path.join(tempRoot, 'launcher'), { recursive: true })
  await writeFile(path.join(tempRoot, 'data', 'launcher-settings.json'), JSON.stringify({ preferredCore: '0.2.2-rc.5' }))
  await writeFile(path.join(tempRoot, 'launcher', 'storage-maintenance.mjs'), `
    export async function cleanRetainedStorage(context) {
      return { complete: true, runtimes: 0, webviews: 0, logs: 0, context }
    }
  `)
  const routes = new Map()
  const dispose = bridgeIndex.mountPortableRoutes(
    { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    { root: tempRoot, stateRoot: envRoot, baseStateRoot: tempRoot, environmentId: 'dev' },
  )
  t.after(dispose)

  const makeResponse = () => ({
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(payload = '') { this.body = payload },
    json() { return JSON.parse(this.body) },
  })
  const makeRequest = (method, body = null) => ({
    method,
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(JSON.stringify(body))
    },
  })

  const postOk = makeResponse()
  await routes.get('/dsh-portable/settings').handler(makeRequest('POST', {
    keepCacheInPortableFolder: true,
    customUpdateMirror: 'http://127.0.0.1:8765/gh',
  }), postOk)
  assert.equal(postOk.status, 200)
  assert.equal(postOk.json().settings.keepCacheInPortableFolder, true)
  assert.equal(postOk.json().settings.customUpdateMirror, 'http://127.0.0.1:8765/gh/')
  assert.equal(postOk.json().settings.preferredCore, '0.2.2-rc.5')

  const persisted = JSON.parse(await readFile(path.join(tempRoot, 'data', 'launcher-settings.json'), 'utf8'))
  assert.equal(persisted.keepCacheInPortableFolder, true)
  assert.equal(persisted.customUpdateMirror, 'http://127.0.0.1:8765/gh/')
  assert.equal(persisted.preferredCore, '0.2.2-rc.5')

  const postRejected = makeResponse()
  await routes.get('/dsh-portable/settings').handler(makeRequest('POST', {
    customUpdateMirror: 'http://insecure.example/mirror',
  }), postRejected)
  assert.equal(postRejected.status, 400)

  const cleanRes = makeResponse()
  await routes.get('/dsh-portable/storage-clean').handler(makeRequest('POST'), cleanRes)
  assert.equal(cleanRes.status, 200)
  assert.equal(cleanRes.json().context.stateRoot, envRoot)
  assert.equal(cleanRes.json().context.baseStateRoot, tempRoot)
})

test('official plugin market adapter increases default timeout safely without mutating cordis patches or weakening redirect guards', async (t) => {
  const [patchYml, desktopOnlyYml, { mountPortableRoutes, installOfficialPluginMarketDiagnostics }] = await Promise.all([
    read('desktop-bridge/cordis.patch.yml'),
    read('desktop-bridge/cordis.desktop-only.patch.yml'),
    import('../desktop-bridge/lib/index.js'),
  ])
  assert.ok(mountPortableRoutes)
  assert.doesNotMatch(patchYml, /\bid:\s*plugin-market\b/)
  assert.doesNotMatch(desktopOnlyYml, /\bid:\s*plugin-market\b/)

  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const dshReq = createRequire(path.join(root, 'app/node_modules/@deepseek-ai/dsh/package.json'))
  const marketPkgPath = dshReq.resolve('@deepseek-ai/dsh-plugin-market/package.json')
  const marketReq = createRequire(marketPkgPath)
  const { Context } = await import(pathToFileURL(marketReq.resolve('@deepseek-ai/cordis')).href)
  const { default: PluginMarket } = await import(pathToFileURL(marketReq.resolve('@deepseek-ai/dsh-plugin-market')).href)

  const defaultConfig = PluginMarket.Config({})
  assert.equal(defaultConfig.fetchTimeoutMs, 15000)

  const server = createServer((request, response) => {
    if (request.url === '/redirect.json') {
      response.writeHead(302, { location: '/slow.json' })
      response.end()
      return
    }
    if (request.url === '/slow.json') {
      setTimeout(() => {
        if (!response.writableEnded) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end('{}')
        }
      }, 400)
      return
    }
    response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const ctx = new Context()
  const detailCacheDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-market-detail-cache-'))
  t.after(() => rm(detailCacheDir, { recursive: true, force: true }))
  const mockConfig = {
    indexes: { get: () => [`${baseUrl}/slow.json`, `${baseUrl}/redirect.json`] },
    fetchTimeoutMs: 15000,
    maxBytes: 128 * 1024 * 1024,
    cacheTtlMs: 600000,
    detailCacheDir,
    detailGitlabHosts: [],
    detailNpmFileSources: [],
  }
  const market = new PluginMarket(ctx, mockConfig)
  t.after(() => ctx.fiber?.dispose?.())

  const warnings = []
  const disposeAdapter = installOfficialPluginMarketDiagnostics(market, { warn: msg => warnings.push(msg) })
  assert.equal(mockConfig.fetchTimeoutMs, 60000, 'default 15s timeout is raised safely to 60s')

  mockConfig.fetchTimeoutMs = 40
  await assert.rejects(
    market.fetchIndex(`${baseUrl}/slow.json`),
    error => {
      assert.equal(error.code, 'plugin-market/fetch-failed')
      assert.match(error.message, /Timed out after \d+ms \(limit 40ms\)/)
      assert.match(error.message, /awesome-index\.json/)
      return true
    },
  )
  assert.ok(warnings.some(line => line.includes('slow.json') && line.includes('timeout=40ms')))

  await assert.rejects(
    market.fetchIndex(`${baseUrl}/redirect.json`),
    error => error.code === 'plugin-market/fetch-failed',
    'redirect: error guard remains enforced',
  )

  disposeAdapter()
  const explicitConfig = { fetchTimeoutMs: 45000, maxBytes: 1024 }
  const disposeExplicit = installOfficialPluginMarketDiagnostics({ config: explicitConfig, fetchIndex: async () => ({}) })
  assert.equal(explicitConfig.fetchTimeoutMs, 45000, 'explicit non-default timeout is respected')
  disposeExplicit()
})

test('market timeout diagnostics handle getter-only DOMException and frozen errors on chunked streams without throwing TypeError', async (t) => {
  const { installOfficialPluginMarketDiagnostics, buildPortableCliEnv } = await import('../desktop-bridge/lib/index.js')

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' })
    response.write('{"plugins":[')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const slowChunkedUrl = `http://127.0.0.1:${server.address().port}/awesome-index.json`

  const warnings = []
  const streamMarket = {
    config: { fetchTimeoutMs: 50, maxBytes: 128 * 1024 * 1024 },
    async fetchIndex(url) {
      const response = await fetch(url, { signal: AbortSignal.timeout(this.config.fetchTimeoutMs) })
      await response.text()
    },
  }
  const disposeStream = installOfficialPluginMarketDiagnostics(streamMarket, { warn: msg => warnings.push(msg) })
  t.after(disposeStream)

  await assert.rejects(
    streamMarket.fetchIndex(slowChunkedUrl),
    error => {
      assert.notEqual(error?.name, 'TypeError')
      assert.equal(error?.name, 'TimeoutError')
      assert.match(error.message, /Timed out after \d+ms \(limit 50ms\)/)
      assert.match(error.message, /awesome-index\.json/)
      return true
    },
  )
  assert.ok(warnings.some(line => line.includes('awesome-index.json') && line.includes('Timed out after')))

  const frozenDomError = Object.freeze(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  const frozenMarket = {
    config: { fetchTimeoutMs: 50, maxBytes: 1024 },
    async fetchIndex() { throw frozenDomError },
  }
  const disposeFrozen = installOfficialPluginMarketDiagnostics(frozenMarket)
  t.after(disposeFrozen)
  await assert.rejects(
    frozenMarket.fetchIndex(slowChunkedUrl),
    error => {
      assert.notEqual(error?.name, 'TypeError')
      assert.equal(error?.name, 'TimeoutError')
      assert.equal(error?.cause, frozenDomError)
      assert.match(error.message, /Timed out after \d+ms \(limit 50ms\)/)
      return true
    },
  )

  const stateTemp = await mkdtemp(path.join(os.tmpdir(), 'dsh-cli-env-'))
  t.after(() => rm(stateTemp, { recursive: true, force: true }))
  await mkdir(path.join(stateTemp, 'data'), { recursive: true })
  const settingsPath = path.join(stateTemp, 'data', 'launcher-settings.json')
  await writeFile(settingsPath, JSON.stringify({ customUpdateMirror: 'https://new.example/' }))

  const updatedEnv = buildPortableCliEnv(
    stateTemp,
    { DSH_PORTABLE_UPDATE_MIRRORS: 'https://old.example/' },
    { initialMirror: 'https://old.example/', mirrorUpdatedInSession: true },
  )
  assert.equal(updatedEnv.DSH_PORTABLE_BASE_STATE_ROOT, stateTemp)
  assert.equal(updatedEnv.DSH_PORTABLE_STATE_ROOT, stateTemp)
  assert.equal(updatedEnv.DSH_PORTABLE_UPDATE_MIRRORS, 'https://new.example/')

  await writeFile(settingsPath, JSON.stringify({ customUpdateMirror: '' }))
  const clearedEnv = buildPortableCliEnv(
    stateTemp,
    { DSH_PORTABLE_UPDATE_MIRRORS: 'https://old.example/' },
    { initialMirror: 'https://old.example/', mirrorUpdatedInSession: true },
  )
  assert.equal(clearedEnv.DSH_PORTABLE_BASE_STATE_ROOT, stateTemp)
  assert.equal(Object.hasOwn(clearedEnv, 'DSH_PORTABLE_UPDATE_MIRRORS'), false)

  const disabledEnv = buildPortableCliEnv(
    stateTemp,
    { DSH_PORTABLE_UPDATE_MIRRORS: 'off' },
    { initialMirror: 'https://old.example/', mirrorUpdatedInSession: true },
  )
  assert.equal(disabledEnv.DSH_PORTABLE_UPDATE_MIRRORS, 'off')
})

test('official plugin market adapter caches indexes on disk with SWR, offline fallback, and multi-source CDN failover', async (t) => {
  const { installOfficialPluginMarketDiagnostics } = await import('../desktop-bridge/lib/index.js')
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-market-index-cache-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))

  const primaryUrl = 'https://cdn.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'
  const fallbackUrl = 'https://fastly.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'
  let currentTime = 1_700_000_000_000
  let fetchCount = 0
  let mode = 'primary-v1'
  const requestedUrls = []
  const warnings = []

  const market = {
    config: { fetchTimeoutMs: 15000, maxBytes: 128 * 1024 * 1024 },
    async fetchIndex(url) {
      requestedUrls.push(url)
      fetchCount += 1
      if (mode === 'primary-v1') return { format: 1, version: 'v1', plugins: [{ name: 'a' }] }
      if (mode === 'primary-v2') return { format: 1, version: 'v2', plugins: [{ name: 'a' }, { name: 'b' }] }
      if (mode === 'offline') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      if (mode === 'failover') {
        if (url === primaryUrl) throw new Error('fetch failed')
        if (url === fallbackUrl) return { format: 1, version: 'fallback-ok', plugins: [{ name: 'c' }] }
        throw new Error('unexpected url: ' + url)
      }
      throw new Error('unexpected mode')
    },
  }

  const dispose = installOfficialPluginMarketDiagnostics(market, { warn: msg => warnings.push(msg) }, {
    cacheDir,
    freshTtlMs: 1000,
    staleTtlMs: 10000,
    now: () => currentTime,
  })
  t.after(dispose)

  // 1. Cold load populates disk cache.
  const first = await market.fetchIndex(primaryUrl)
  assert.equal(first.version, 'v1')
  assert.equal(fetchCount, 1)

  // 2. Fresh hit within freshTtlMs returns immediately without hitting network.
  currentTime += 500
  const second = await market.fetchIndex(primaryUrl)
  assert.equal(second.version, 'v1')
  assert.equal(fetchCount, 1)

  // 3. Stale-While-Revalidate returns cached v1 immediately and refreshes v2 in the background.
  currentTime += 2000
  mode = 'primary-v2'
  const third = await market.fetchIndex(primaryUrl)
  assert.equal(third.version, 'v1')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(fetchCount, 2)
  const fourth = await market.fetchIndex(primaryUrl)
  assert.equal(fourth.version, 'v2')
  assert.equal(fetchCount, 2)

  // 4. Expired cache + offline timeout degrades gracefully to last known cached v2.
  currentTime += 50000
  mode = 'offline'
  const offline = await market.fetchIndex(primaryUrl)
  assert.equal(offline.version, 'v2')
  assert.ok(warnings.some(line => line.includes('serving cached index')))

  // 5. Cold cache with primary network failure fails over to fastly.jsdelivr.net.
  await rm(cacheDir, { recursive: true, force: true })
  requestedUrls.length = 0
  mode = 'failover'
  const failover = await market.fetchIndex(primaryUrl)
  assert.equal(failover.version, 'fallback-ok')
  assert.deepEqual(requestedUrls.slice(0, 2), [primaryUrl, fallbackUrl])

  // 6. Generic cdn.jsdelivr.net indexes (such as dsh-plugin-catalog/index.json) also fail over to fastly/gcore.
  const catalogUrl = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
  const catalogFastly = 'https://fastly.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
  const catalogGcore = 'https://gcore.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
  const catalogTried = []
  const catalogMarket = {
    config: { fetchTimeoutMs: 15000, maxBytes: 128 * 1024 * 1024 },
    async fetchIndex(url) {
      catalogTried.push(url)
      if (url === catalogUrl || url === catalogFastly) throw new Error('fetch failed')
      if (url === catalogGcore) return { format: 1, title: 'catalog', plugins: [] }
      throw new Error('unexpected url: ' + url)
    },
  }
  const disposeCatalog = installOfficialPluginMarketDiagnostics(catalogMarket, null, { cacheDir: null })
  try {
    const res = await catalogMarket.fetchIndex(catalogUrl)
    assert.equal(res.title, 'catalog')
    assert.deepEqual(catalogTried, [catalogUrl, catalogFastly, catalogGcore])
  } finally {
    disposeCatalog()
  }
})
