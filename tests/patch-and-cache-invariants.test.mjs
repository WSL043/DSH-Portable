import test from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { cleanRetainedStorage } from '../launcher/storage-maintenance.mjs'
import { patchLoginBrowserOpen } from '../scripts/patch-account-login.mjs'
import { patchClientModuleStartup } from '../scripts/patch-client-module-startup.mjs'
import { patchLoopbackConnection } from '../scripts/patch-loopback-connection.mjs'
import { patchPortableHeroContext } from '../scripts/patch-portable-hero-context.mjs'
import { patchThemeBootstrap } from '../scripts/patch-theme-bootstrap.mjs'

test('property: active 0.x upstream patchers are strictly idempotent across repeated applications', () => {
  const loginFixture = `function Dialog(){ (0, react.useEffect)(() => { setCopyResult(null); }, [attempt?.id, attempt?.authorizeUrl]); }`
  const loginOnce = patchLoginBrowserOpen(loginFixture)
  assert.notEqual(loginOnce, loginFixture)
  assert.equal(patchLoginBrowserOpen(loginOnce), loginOnce)

  const newlineFixture = `function newlineCount(value) {\n\tlet count = 0;\n\tfor (const char of value) if (char === "\\n") count += 1;\n\treturn count;\n}`
  const newlineOnce = patchClientModuleStartup(newlineFixture)
  assert.notEqual(newlineOnce, newlineFixture)
  assert.equal(patchClientModuleStartup(newlineOnce), newlineOnce)

  for (const watchExpr of [
    'watchBrowserNetwork(controller)',
    'controller.followsBrowserNetwork ? watchBrowserNetwork(controller) : () => {}',
  ]) {
    const connFixture = `const x = { stopNetworkWatch: ${watchExpr}, other: 1 };`
    const connOnce = patchLoopbackConnection(connFixture)
    assert.notEqual(connOnce, connFixture)
    assert.equal(patchLoopbackConnection(connOnce), connOnce)
  }

  for (const scope of ['root', 'session-maybe']) {
    const heroFixture = `const s = { "conversation.hero.agentPreset": { kind: "single", scope: "${scope}" } }; renderSlot("conversation.hero.agentPreset", {});`
    const heroOnce = patchPortableHeroContext(heroFixture)
    assert.notEqual(heroOnce, heroFixture)
    assert.equal(patchPortableHeroContext(heroOnce), heroOnce)
  }

  const themeLegacy = `this.host = host;\n\t\t\t\tthis.preference = DEFAULT_PREFERENCE;`
  const themeOnce = patchThemeBootstrap(themeLegacy)
  assert.notEqual(themeOnce, themeLegacy)
  assert.equal(patchThemeBootstrap(themeOnce), themeOnce)

  const themeOfficial = `function bootstrapPreference() { const preference = document.documentElement.dataset.dsThemeSource; return isThemePreference(preference) ? preference : DEFAULT_PREFERENCE; } this.preference = bootstrapPreference();`
  assert.equal(patchThemeBootstrap(themeOfficial), themeOfficial)
})

test('property: cleanRetainedStorage symmetric mode never touches unrelated cache folders or external symlink targets', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-cache-inv-'))
  try {
    const portableRoot = path.join(tmp, 'portable')
    const localAppData = path.join(tmp, 'localappdata')
    const externalDir = path.join(tmp, 'external-user-data')
    const sentinel = path.join(portableRoot, 'data', 'cache', 'market-indexes', 'index.json')
    const externalFile = path.join(externalDir, 'precious.txt')
    const instanceId = 'abcdef0123456789abcdef0123456789'
    const currentHash = 'a'.repeat(64)
    await mkdir(path.dirname(sentinel), { recursive: true })
    await mkdir(externalDir, { recursive: true })
    await mkdir(localAppData, { recursive: true })
    await mkdir(path.join(portableRoot, 'data', 'cache', 'runtime-cache', currentHash), { recursive: true })
    await writeFile(path.join(portableRoot, 'data', 'cache', 'runtime-cache', currentHash, 'a.txt'), 'x')
    await writeFile(path.join(portableRoot, 'data', 'portable-instance.id'), `${instanceId}\n`)
    await writeFile(path.join(portableRoot, 'data', 'launcher-settings.json'), JSON.stringify({ keepCacheInPortableFolder: false }))
    await writeFile(path.join(portableRoot, 'runtime-capsule.json'), JSON.stringify({
      schemaVersion: 1, format: 'dshpack-zstd-v1', sha256: currentHash,
      filename: 'runtime/DSH-App.dshpack', platform: process.platform, arch: process.arch, required: ['app/package.json'],
    }))
    await writeFile(sentinel, '{"ok":true}')
    await writeFile(externalFile, 'do-not-delete')

    // Pre-place a junction/symlink at retired webview2 pointing outside portableRoot
    const retiredWebview = path.join(portableRoot, 'data', 'cache', 'webview2')
    let symlinkCreated = false
    try {
      await symlink(externalDir, retiredWebview, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      // Restricted environments without symlink permissions still exercise the remaining invariants.
    }

    const res = await cleanRetainedStorage({ root: portableRoot }, {
      env: {
        ...process.env,
        LOCALAPPDATA: localAppData,
        DSH_PORTABLE_DATA_ROOT: '',
        DSH_PORTABLE_RUNTIME_CACHE: '',
        DSH_PORTABLE_WEBVIEW_CACHE: '',
      },
      cleanLogs: async () => ({ removed: 0, deferred: 0, limited: false, failures: [] }),
      inspectWebViewUserDataProcesses: async () => [],
    })
    assert.equal(res.complete, true)
    assert.equal((await lstat(sentinel)).isFile(), true)
    assert.equal((await lstat(externalFile)).isFile(), true)
    if (symlinkCreated) {
      assert.equal((await lstat(externalDir)).isDirectory(), true)
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
