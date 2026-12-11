import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createRuntimeCapsule } from '../scripts/create-runtime-capsule.mjs'
import { scheduleHostMaintenance } from '../launcher/host-maintenance.mjs'
import { buildDshEnv, environmentStateRoot, layoutForRoot } from '../launcher/portable-core.mjs'
import {
  acquireRuntimeLease,
  capsulePaths,
  cleanUnusedRuntimeCaches,
  portableFolderCacheEnabled,
  resolveControlRuntimeRoot,
  runtimeCacheParent,
  runtimeCacheStatus,
} from '../launcher/runtime-capsule.mjs'
import { cleanWebViewCaches, prepareManagedWebView, webViewCacheEnvironment } from '../launcher/webview-cache.mjs'

const execFileAsync = promisify(execFile)
const webviewRuntimeScript = path.resolve(import.meta.dirname, '..', 'launcher', 'webview-runtime.mjs')

test('named-environment baseStateRoot drives portableFolderCacheEnabled, runtimeCacheParent, and resolveControlRuntimeRoot', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-named-env-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const portableRoot = path.join(root, 'portable')
  const baseStateRoot = path.join(root, 'state')
  const envStateRoot = environmentStateRoot(baseStateRoot, 'research')
  await mkdir(path.join(portableRoot, 'app'), { recursive: true })
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await mkdir(path.join(envStateRoot, 'data', 'runtime'), { recursive: true })
  await writeFile(path.join(portableRoot, 'app', 'package.json'), '{"name":"dsh-fixture"}\n')
  const manifest = await createRuntimeCapsule(
    path.join(portableRoot, 'app'),
    path.join(portableRoot, 'runtime', 'DSH-App.dshpack'),
    path.join(portableRoot, 'runtime-capsule.json'),
    { level: 1, required: ['app/package.json'] },
  )

  // Settings live in <baseStateRoot>/data/launcher-settings.json, never in portableRoot or envStateRoot.
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    keepCacheInPortableFolder: true,
  }))

  assert.equal(portableFolderCacheEnabled(portableRoot, null, {}), false)
  assert.equal(portableFolderCacheEnabled(portableRoot, baseStateRoot, {}), true)
  assert.equal(portableFolderCacheEnabled(portableRoot, null, { DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot }), true)

  const expectedCacheParent = path.join(path.resolve(baseStateRoot), 'data', 'cache', 'runtime-cache')
  assert.equal(runtimeCacheParent({}, portableRoot, baseStateRoot), expectedCacheParent)
  assert.equal(capsulePaths(portableRoot, {}, baseStateRoot).cacheParent, expectedCacheParent)

  const cachedRuntimeRoot = path.join(expectedCacheParent, manifest.sha256)
  await mkdir(cachedRuntimeRoot, { recursive: true })
  const releaseLease = await acquireRuntimeLease(cachedRuntimeRoot)
  t.after(() => releaseLease())

  const resolvedFromArg = await resolveControlRuntimeRoot(portableRoot, { pid: process.pid }, { LOCALAPPDATA: path.join(root, 'c-local') }, baseStateRoot)
  assert.equal(resolvedFromArg, cachedRuntimeRoot)

  const resolvedFromEnv = await resolveControlRuntimeRoot(portableRoot, { pid: process.pid }, {
    LOCALAPPDATA: path.join(root, 'c-local'),
    DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot,
  })
  assert.equal(resolvedFromEnv, cachedRuntimeRoot)

  const status = await runtimeCacheStatus(portableRoot, { env: {}, baseStateRoot })
  assert.equal(status.cacheParent, expectedCacheParent)
  assert.equal(status.caches.length, 1)

  const staleHash = 'd'.repeat(64)
  await mkdir(path.join(expectedCacheParent, staleHash), { recursive: true })
  const cleaned = await cleanUnusedRuntimeCaches(portableRoot, { env: {}, baseStateRoot })
  assert.deepEqual(cleaned.removed.map(item => item.hash), [staleHash])
})

test('layoutForRoot preserves 5-arg signature and buildDshEnv propagates DSH_PORTABLE_DATA_ROOT for portable cache', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-layout-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const portableRoot = path.join(root, 'app-root')
  const baseStateRoot = path.join(root, 'state-root')
  const runtimeRoot = path.join(root, 'runtime-root')
  const envStateRoot = environmentStateRoot(baseStateRoot, 'work')
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    keepCacheInPortableFolder: true,
  }))

  const layout = layoutForRoot(portableRoot, process.platform, envStateRoot, runtimeRoot, 'work')
  assert.equal(layout.immutableRoot, path.resolve(runtimeRoot))
  assert.equal(layout.baseStateRoot, path.resolve(baseStateRoot))
  assert.equal(layout.stateRoot, path.resolve(envStateRoot))

  const dshEnv = buildDshEnv(layout, { PATH: '' })
  assert.equal(dshEnv.DSH_PORTABLE_BASE_STATE_ROOT, path.resolve(baseStateRoot))
  assert.equal(dshEnv.DSH_PORTABLE_DATA_ROOT, path.join(path.resolve(baseStateRoot), 'data', 'cache'))
  assert.equal(dshEnv.pnpm_config_cache_dir, path.join(path.resolve(baseStateRoot), 'data', 'cache', 'pnpm-cache'))
  assert.equal(dshEnv.pnpm_config_state_dir, path.join(path.resolve(baseStateRoot), 'data', 'cache', 'pnpm-state'))
})

test('host-maintenance forwards resolved baseStateRoot from named-env stateRoot or context', async () => {
  let capturedOptions
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const stop = scheduleHostMaintenance({
    root: path.resolve('C:\\Portable\\Root'),
    stateRoot: path.resolve('C:\\Portable\\State\\environments\\research'),
    baseStateRoot: path.resolve('C:\\Portable\\State'),
  }, {
    delayMs: 1,
    intervalMs: 60000,
    cleanRuntime: async (_root, options) => {
      capturedOptions = options
      resolveDone()
      return { removed: [], retained: [] }
    },
    cleanLogs: async () => ({ removed: 0 }),
    record() {},
  })
  try {
    await done
    assert.equal(capturedOptions.baseStateRoot, path.resolve('C:\\Portable\\State'))
  } finally {
    stop()
  }
})

test('webview-cache honors DSH_PORTABLE_DATA_ROOT and portable cache settings without LOCALAPPDATA', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-wv-cache-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataRoot = path.join(root, 'portable-data-cache')
  const baseStateRoot = path.join(root, 'base-state')
  const portableRoot = path.join(root, 'portable')
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    keepCacheInPortableFolder: true,
  }))

  // 1. Explicit DSH_PORTABLE_DATA_ROOT works with LOCALAPPDATA unset
  const fromDataRoot = webViewCacheEnvironment({ DSH_PORTABLE_DATA_ROOT: dataRoot })
  assert.equal(fromDataRoot.DSH_PORTABLE_RUNTIME_CACHE, path.join(path.resolve(dataRoot), 'webview2-cache', 'managed-v1'))
  assert.throws(() => webViewCacheEnvironment({ DSH_PORTABLE_DATA_ROOT: 'relative/cache' }), /DSH_PORTABLE_DATA_ROOT must be an absolute path/)

  // 2. Named-env baseStateRoot portable cache works with LOCALAPPDATA unset
  const fromBaseState = webViewCacheEnvironment({}, portableRoot, baseStateRoot)
  assert.equal(fromBaseState.DSH_PORTABLE_RUNTIME_CACHE, path.join(path.resolve(baseStateRoot), 'data', 'cache', 'webview2-cache', 'managed-v1'))

  // 3. No LOCALAPPDATA and no portable cache throws
  assert.throws(() => webViewCacheEnvironment({}), /WebView cache location is unavailable/)

  // 4. End-to-end prepareManagedWebView + cleanWebViewCaches using DSH_PORTABLE_DATA_ROOT without LOCALAPPDATA
  const sourceApp = path.join(root, 'wv-src')
  await mkdir(sourceApp, { recursive: true })
  await writeFile(path.join(sourceApp, 'msedgewebview2.exe'), 'webview2-binary')
  const capsuleDir = path.join(portableRoot, 'runtime', 'webview2')
  await createRuntimeCapsule(
    sourceApp,
    path.join(capsuleDir, 'WebView2.dshpack'),
    path.join(capsuleDir, 'runtime-capsule.json'),
    { level: 1, required: ['app/msedgewebview2.exe'] },
  )
  const prepared = await prepareManagedWebView(portableRoot, process.pid, {
    env: { DSH_PORTABLE_DATA_ROOT: dataRoot },
  })
  assert.ok(prepared.runtimeRoot.startsWith(path.join(path.resolve(dataRoot), 'webview2-cache', 'managed-v1')))
  const cleanResult = await cleanWebViewCaches(portableRoot, { env: { DSH_PORTABLE_DATA_ROOT: dataRoot } })
  assert.equal(cleanResult.removed.length, 0)
})

test('webview-runtime stages bundled WebView2 under DSH_PORTABLE_DATA_ROOT or baseStateRoot even when LOCALAPPDATA is unset', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-wv-runtime-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const portableRoot = path.join(root, 'portable')
  const baseStateRoot = path.join(root, 'base-state')
  const envStateRoot = path.join(baseStateRoot, 'environments', 'research')
  const dataRoot = path.join(root, 'explicit-data-cache')
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await mkdir(path.join(envStateRoot, 'data', 'logs'), { recursive: true })
  const sourceApp = path.join(root, 'wv-src')
  await mkdir(sourceApp, { recursive: true })
  await writeFile(path.join(sourceApp, 'msedgewebview2.exe'), 'webview2-binary')
  const capsuleDir = path.join(portableRoot, 'runtime', 'webview2')
  await createRuntimeCapsule(
    sourceApp,
    path.join(capsuleDir, 'WebView2.dshpack'),
    path.join(capsuleDir, 'runtime-capsule.json'),
    { level: 1, required: ['app/msedgewebview2.exe'] },
  )

  const envWithoutLocalAppData = { ...process.env }
  delete envWithoutLocalAppData.LOCALAPPDATA
  delete envWithoutLocalAppData.DSH_PORTABLE_WEBVIEW_CACHE

  const explicitRun = await execFileAsync(process.execPath, [
    webviewRuntimeScript,
    portableRoot,
    String(process.pid),
  ], {
    windowsHide: true,
    env: {
      ...envWithoutLocalAppData,
      DSH_PORTABLE_DATA_ROOT: dataRoot,
      DSH_PORTABLE_STATE_ROOT: envStateRoot,
    },
  })
  const explicitOutput = JSON.parse(explicitRun.stdout.trim())
  assert.ok(explicitOutput.browserFolder.startsWith(path.join(path.resolve(dataRoot), 'webview2-cache', 'managed-v1')))

  // Now verify fallback via DSH_PORTABLE_BASE_STATE_ROOT + launcher-settings.json without DSH_PORTABLE_DATA_ROOT or LOCALAPPDATA
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    keepCacheInPortableFolder: true,
  }))
  const settingsRun = await execFileAsync(process.execPath, [
    webviewRuntimeScript,
    portableRoot,
    String(process.pid),
  ], {
    windowsHide: true,
    env: {
      ...envWithoutLocalAppData,
      DSH_PORTABLE_DATA_ROOT: '',
      DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot,
      DSH_PORTABLE_STATE_ROOT: envStateRoot,
      DSH_PORTABLE_ENVIRONMENT: 'research',
    },
  })
  const settingsOutput = JSON.parse(settingsRun.stdout.trim())
  assert.ok(settingsOutput.browserFolder.startsWith(path.join(path.resolve(baseStateRoot), 'data', 'cache', 'webview2-cache', 'managed-v1')))
})
