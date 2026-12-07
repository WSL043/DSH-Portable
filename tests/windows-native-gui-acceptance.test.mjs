import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  assertDDrivePath,
  buildAcceptancePaths,
  buildHiddenLaunchEnv,
  diffDirectorySnapshots,
  parseHiddenWindowInspection,
  parseRecycleBinInfoFile,
  patchBridgeSourcesToLegacy,
  snapshotDirectoryTree,
  validateStartupTelemetryEvents,
} from '../scripts/acceptance-windows-native-gui.mjs'
import { openLocalNativeAcceptance } from '../scripts/lib/local-native-acceptance.mjs'

const projectRoot = path.resolve(import.meta.dirname, '..')

test('D:-drive acceptance path guardrails reject C:\\ and AppData targets', () => {
  assert.equal(assertDDrivePath('D:\\DSH-DevAcceptance-Temp'), 'D:\\DSH-DevAcceptance-Temp')
  assert.throws(() => assertDDrivePath('C:\\Users\\Alice\\AppData\\Local\\Temp\\x'), /strictly on D:\\/)
  assert.throws(() => assertDDrivePath('C:\\DSH-Acceptance'), /strictly on D:\\/)
  assert.throws(() => assertDDrivePath('D:\\Users\\Alice\\AppData\\Local\\DSH-Portable'), /never point into AppData/)

  const paths = buildAcceptancePaths({ stamp: '20261206-120000' })
  assert.equal(paths.sandboxRoot, 'D:\\DSH-DevAcceptance-20261206-120000')
  assert.equal(paths.cacheDir, 'D:\\DSH-DevAcceptance-Cache')
  assert.equal(paths.tempDir, 'D:\\DSH-DevAcceptance-20261206-120000\\tmp')
  assert.equal(paths.primaryRoot, 'D:\\DSH-DevAcceptance-20261206-120000\\primary-portable')
  assert.equal(paths.legacyRoot, 'D:\\DSH-DevAcceptance-20261206-120000\\legacy-portable')
})

test('hidden WebView2 launch environment sets non-focus-stealing flags and rejects invalid ports', () => {
  const env = buildHiddenLaunchEnv('D:\\DSH-DevAcceptance-20261206\\primary-portable', 9222, {
    baseEnv: { PATH: 'C:\\Windows\\System32' },
    tempDir: 'D:\\DSH-DevAcceptance-Temp',
  })
  assert.equal(env.DSH_PORTABLE_TEST_HIDDEN, '1')
  assert.equal(env.DSH_PORTABLE_TEST_AUTOMATION, '1')
  assert.equal(env.DSH_PORTABLE_SKIP_UPDATE_CHECK, '1')
  assert.equal(env.DSH_PORTABLE_TEST_WEBVIEW2_ARGUMENTS, '--remote-debugging-port=9222')
  assert.equal(env.TEMP, 'D:\\DSH-DevAcceptance-Temp')
  assert.equal(env.TMP, 'D:\\DSH-DevAcceptance-Temp')
  assert.equal(env.DSH_PORTABLE_ROOT, 'D:\\DSH-DevAcceptance-20261206\\primary-portable')

  assert.throws(() => buildHiddenLaunchEnv('C:\\Temp\\portable', 9222), /strictly on D:\\/)
  assert.throws(() => buildHiddenLaunchEnv('D:\\DSH-DevAcceptance-20261206\\primary', 0), /Invalid WebView2 debug port/)
  assert.throws(() => buildHiddenLaunchEnv('D:\\DSH-DevAcceptance-20261206\\primary', 70000), /Invalid WebView2 debug port/)
})

test('hidden window inspector parser enforces noActivate, non-foreground, and offscreen bounds', () => {
  const valid = parseHiddenWindowInspection('[{"noActivate":true,"foreground":false,"left":-32000,"top":-32000}]')
  assert.equal(valid.length, 1)
  assert.throws(() => parseHiddenWindowInspection('[]'), /at least one native launcher window/)
  assert.throws(() => parseHiddenWindowInspection('[{"noActivate":false,"foreground":false,"left":-32000,"top":-32000}]'), /WS_EX_NOACTIVATE/)
  assert.throws(() => parseHiddenWindowInspection('[{"noActivate":true,"foreground":true,"left":-32000,"top":-32000}]'), /steal foreground focus/)
  assert.throws(() => parseHiddenWindowInspection('[{"noActivate":true,"foreground":false,"left":100,"top":100}]'), /offscreen/)
})

test('directory snapshot diff detects clean state as well as added, modified, and removed files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-snapshot-diff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'webview2', 'abc'), { recursive: true })
  const keepFile = path.join(root, 'webview2', 'abc', 'state.dat')
  await writeFile(keepFile, 'initial')

  const before = await snapshotDirectoryTree(root)
  const cleanAfter = await snapshotDirectoryTree(root)
  assert.deepEqual(diffDirectorySnapshots(before, cleanAfter), {
    clean: true,
    added: [],
    removed: [],
    modified: [],
  })

  await writeFile(path.join(root, 'webview2', 'abc', 'leak.bin'), 'leak')
  const later = new Date(Date.now() + 5000)
  await utimes(keepFile, later, later)
  const dirtyAfter = await snapshotDirectoryTree(root)
  const diff = diffDirectorySnapshots(before, dirtyAfter)
  assert.equal(diff.clean, false)
  assert.deepEqual(diff.added, ['webview2/abc/leak.bin'])
  assert.equal(diff.modified.length, 1)
  assert.equal(diff.modified[0].path, 'webview2/abc/state.dat')
})

test('Recycle Bin $I parser decodes Windows v1 and v2 metadata headers', () => {
  const originalPath = 'D:\\DSH-DevAcceptance-20261206-120000'
  const utf16WithNul = Buffer.from(`${originalPath}\0`, 'utf16le')

  // v2 header (28 bytes + UTF-16LE path)
  const v2 = Buffer.alloc(28 + utf16WithNul.length)
  v2.writeBigInt64LE(2n, 0)
  v2.writeBigInt64LE(4096n, 8)
  v2.writeBigInt64LE(134000000000000000n, 16)
  v2.writeUInt32LE(originalPath.length + 1, 24)
  utf16WithNul.copy(v2, 28)
  assert.deepEqual(parseRecycleBinInfoFile(v2), {
    version: 2,
    fileSize: 4096,
    deletedFileTime: '134000000000000000',
    originalPath,
  })

  // v1 header (24 bytes + 520-byte fixed UTF-16LE path)
  const v1 = Buffer.alloc(544)
  v1.writeBigInt64LE(1n, 0)
  v1.writeBigInt64LE(1024n, 8)
  v1.writeBigInt64LE(134000000000000000n, 16)
  utf16WithNul.copy(v1, 24)
  assert.deepEqual(parseRecycleBinInfoFile(v1), {
    version: 1,
    fileSize: 1024,
    deletedFileTime: '134000000000000000',
    originalPath,
  })
})

test('startup telemetry validator verifies monotonic official-dsh-import subphases and sourceCache metrics', () => {
  const summary = validateStartupTelemetryEvents([
    { phase: 'official-dsh-import-begin' },
    { phase: 'official-dsh-subphase', subphase: 'cordis-import', offsetMs: 0, endOffsetMs: 120, durationMs: 120 },
    { phase: 'official-dsh-subphase', subphase: 'profile-resolve', offsetMs: 121, endOffsetMs: 145, durationMs: 24 },
    { phase: 'official-dsh-subphase', subphase: 'plugins-load', offsetMs: 145, endOffsetMs: 310, durationMs: 165 },
    { phase: 'official-dsh-subphase', subphase: 'server-listen', offsetMs: 310, endOffsetMs: 325, durationMs: 15 },
    {
      phase: 'official-dsh-import-complete',
      durationMs: 326,
      cordisImportMs: 120,
      profileResolveMs: 24,
      pluginsLoadMs: 165,
      serverListenMs: 15,
      esmResolveCalls: 48,
      esmResolveCacheHits: 36,
      esmLoadCalls: 50,
      sourceCacheStatus: 'ready',
    },
  ])
  assert.deepEqual(summary.subphases, ['cordis-import', 'profile-resolve', 'plugins-load', 'server-listen'])
  assert.equal(summary.sourceCacheStatus, 'ready')

  assert.throws(() => validateStartupTelemetryEvents([
    { phase: 'official-dsh-import-begin' },
    { phase: 'official-dsh-subphase', subphase: 'profile-resolve', offsetMs: 10, endOffsetMs: 20, durationMs: 10 },
    { phase: 'official-dsh-import-complete', durationMs: 20 },
  ]), /missing official-dsh-subphase "cordis-import"/)
})

test('legacy bridge patcher strips new settings controls and /dsh-portable/settings fields cleanly', async () => {
  const clientSource = await readFile(path.join(projectRoot, 'desktop-bridge', 'lib', 'client.js'), 'utf8')
  const indexSource = await readFile(path.join(projectRoot, 'desktop-bridge', 'lib', 'index.js'), 'utf8')
  const patched = patchBridgeSourcesToLegacy({ clientSource, indexSource })

  assert.doesNotMatch(patched.clientSource, /data-dsh-portable-field/)
  assert.doesNotMatch(patched.clientSource, /booleanRow\('keepCacheInPortableFolder'/)
  assert.doesNotMatch(patched.indexSource, /keepCacheInPortableFolder/)
  assert.doesNotMatch(patched.indexSource, /body\.customUpdateMirror/)
  // Ensure both patched JS files parse cleanly.
  new Function(patched.clientSource)
  new Function(
    patched.indexSource
      .replace(/^\s*import\b[^\n]*$/gmu, '')
      .replace(/\bexport\s+(?=async\s+function|function|const|let|var)/gu, '')
      .replace(/\bimport\.meta\.dirname\b/gu, JSON.stringify(projectRoot)),
  )
  assert.equal(typeof openLocalNativeAcceptance, 'function')
})
