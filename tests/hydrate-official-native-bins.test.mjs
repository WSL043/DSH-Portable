import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  assertCompatibleHelperManifestVersion,
  hydrateOfficialNativeBins,
  validateTarballListing,
} from '../scripts/hydrate-official-native-bins.mjs'

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex')
}

function sha512Sri(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

async function packTarball(scratch, packageContents) {
  const pkgRoot = path.join(scratch, 'package')
  await mkdir(pkgRoot, { recursive: true })
  for (const [rel, content] of Object.entries(packageContents)) {
    const file = path.join(pkgRoot, ...rel.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const tgz = path.join(scratch, 'out.tgz')
  execFileSync('tar', ['-czf', tgz, '-C', scratch, 'package'], { windowsHide: true, shell: false })
  return readFile(tgz)
}

test('hydrateOfficialNativeBins is a verified no-op when no workspace package declares missing native/bin', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hydrate-noop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pkgDir = path.join(root, 'packages', 'core', 'base')
  await mkdir(pkgDir, { recursive: true })
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-base',
    version: '0.2.1-rc.5',
    files: ['lib/index.js'],
  }))

  let fetchCalls = 0
  const receipt = await hydrateOfficialNativeBins({
    sourceRoot: root,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('unexpected network call') },
  })
  assert.equal(fetchCalls, 0)
  assert.equal(receipt.hydratedCount, 0)
  assert.deepEqual(receipt.packages, [])
})

test('hydrateOfficialNativeBins hydrates verified Windows and macOS signed CUA native/bin payloads and rejects tampered digests', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hydrate-cua-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const winSrc = path.join(root, 'packages', 'computer-use', 'cua-windows')
  const macSrc = path.join(root, 'packages', 'computer-use', 'cua-macos')
  await mkdir(path.join(winSrc, 'lib'), { recursive: true })
  await mkdir(path.join(macSrc, 'lib'), { recursive: true })
  await writeFile(path.join(winSrc, 'lib', 'index.js'), '// reviewed source build\n')
  await writeFile(path.join(macSrc, 'lib', 'index.js'), '// reviewed source build\n')
  await writeFile(path.join(winSrc, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-cua-windows',
    version: '0.3.0-rc.3',
    files: ['lib/index.js', 'native/bin'],
  }))
  await writeFile(path.join(macSrc, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-cua-macos',
    version: '0.3.0-rc.3',
    files: ['lib/index.js', 'native/bin', 'cua-helper.json'],
  }))

  const winExe = Buffer.from('MZ-official-signed-dsh-cua-windows')
  const winDll = Buffer.from('MZ-CuaProtocol-dll')
  const winHelper = JSON.stringify({
    schemaVersion: 1,
    platform: 'windows',
    version: '0.3.0-rc.3',
    architecture: 'x64',
    executable: 'dsh-cua-windows.exe',
    sha256: sha256Hex(winExe),
    signing: 'authenticode',
    files: {
      'dsh-cua-windows.exe': sha256Hex(winExe),
      'CuaProtocol.dll': sha256Hex(winDll),
    },
  })

  const bundleArm = '34d73eda7a98f952774fa4a1c46c315eb54947406dd00122bf3f1b14b4c13792'
  const bundleX64 = 'a79fd05a91c980c6230e222e8176ee43ebb566954615850d18c37b658fa56411'
  const macNativeBin = Buffer.from('Mach-O-signed-cua-native')
  const macHelper = JSON.stringify({
    schemaVersion: 2,
    version: '0.3.0-rc.3',
    applications: [
      { architecture: 'arm64', bundle: bundleArm },
      { architecture: 'x64', bundle: bundleX64 },
    ],
  })

  const tarScratch1 = await mkdtemp(path.join(os.tmpdir(), 'dsh-tar-win-'))
  const tarScratch2 = await mkdtemp(path.join(os.tmpdir(), 'dsh-tar-mac-'))
  t.after(async () => {
    await rm(tarScratch1, { recursive: true, force: true })
    await rm(tarScratch2, { recursive: true, force: true })
  })

  const winTgz = await packTarball(tarScratch1, {
    'package.json': '{"name":"@deepseek-ai/dsh-cua-windows","version":"0.3.0-rc.3"}',
    'lib/index.js': '// registry js must NOT overwrite source js\n',
    'native/bin/win-x64/dsh-cua-windows.exe': winExe,
    'native/bin/win-x64/CuaProtocol.dll': winDll,
    'native/bin/win-x64/cua-helper.json': winHelper,
  })
  const macTgz = await packTarball(tarScratch2, {
    'package.json': '{"name":"@deepseek-ai/dsh-cua-macos","version":"0.3.0-rc.3"}',
    'cua-helper.json': macHelper,
    'native/bin/darwin-arm64/current.json': JSON.stringify({ bundle: bundleArm }),
    [`native/bin/darwin-arm64/${bundleArm}/DSH Computer Use.app/Contents/MacOS/dsh-cua-native`]: macNativeBin,
    [`native/bin/darwin-arm64/${bundleArm}/DSH Computer Use.app/Contents/_CodeSignature/CodeResources`]: '<plist/>',
    'native/bin/darwin-x64/current.json': JSON.stringify({ bundle: bundleX64 }),
    [`native/bin/darwin-x64/${bundleX64}/DSH Computer Use.app/Contents/MacOS/dsh-cua-native`]: macNativeBin,
    [`native/bin/darwin-x64/${bundleX64}/DSH Computer Use.app/Contents/_CodeSignature/CodeResources`]: '<plist/>',
  })

  let tamperSha512 = false
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`
    if (req.url === '/@deepseek-ai/dsh-cua-windows/0.3.0-rc.3') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name: '@deepseek-ai/dsh-cua-windows',
        version: '0.3.0-rc.3',
        dist: {
          tarball: `${base}/tarballs/cua-windows.tgz`,
          integrity: tamperSha512 ? 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' : sha512Sri(winTgz),
        },
      }))
      return
    }
    if (req.url === '/@deepseek-ai/dsh-cua-macos/0.3.0-rc.3') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name: '@deepseek-ai/dsh-cua-macos',
        version: '0.3.0-rc.3',
        dist: {
          tarball: `${base}/tarballs/cua-macos.tgz`,
          integrity: sha512Sri(macTgz),
        },
      }))
      return
    }
    if (req.url === '/tarballs/cua-windows.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(winTgz)
      return
    }
    if (req.url === '/tarballs/cua-macos.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(macTgz)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const registryOrigin = `http://127.0.0.1:${server.address().port}`

  tamperSha512 = true
  await assert.rejects(hydrateOfficialNativeBins({ sourceRoot: root, registryOrigin }), /SHA-512 integrity mismatch/)
  assert.equal(existsSync(path.join(winSrc, 'native', 'bin')), false)

  tamperSha512 = false
  const receipt = await hydrateOfficialNativeBins({ sourceRoot: root, registryOrigin })
  assert.equal(receipt.hydratedCount, 2)
  assert.equal(existsSync(path.join(winSrc, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe')), true)
  assert.equal(existsSync(path.join(macSrc, 'cua-helper.json')), true)
  assert.equal(existsSync(path.join(macSrc, 'native', 'bin', 'darwin-arm64', bundleArm, 'DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native')), true)
  // Reviewed source JS was not overwritten by registry tarball JS.
  assert.equal(await readFile(path.join(winSrc, 'lib', 'index.js'), 'utf8'), '// reviewed source build\n')
})

test('validateTarballListing rejects symlinks and path traversal entries', () => {
  assert.throws(() => validateTarballListing(['lrwxrwxrwx 0 0 0 10 Oct 26 1985 package/link -> /etc/passwd'], ['package/link']), /link or special entry/)
  assert.throws(() => validateTarballListing(['-rw-r--r-- 0 0 0 10 Oct 26 1985 ../escape'], ['../escape']), /escapes package/)
})

test('hydrateOfficialNativeBins skips pre-0.3.0 packages whose official npm tarball omits native/bin while rejecting 0.3.0+ omissions', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hydrate-pre030-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const pkgDir = path.join(root, 'packages', 'computer-use', 'cua-macos')
  await mkdir(path.join(pkgDir, 'lib'), { recursive: true })
  await writeFile(path.join(pkgDir, 'lib', 'index.js'), '// source\n')
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-cua-macos',
    version: '0.2.1-rc.5',
    files: ['lib/index.js', 'native/bin'],
  }))

  const tarScratch = await mkdtemp(path.join(os.tmpdir(), 'dsh-tar-pre030-'))
  t.after(() => rm(tarScratch, { recursive: true, force: true }))
  const tgzNoNative = await packTarball(tarScratch, {
    'package.json': '{"name":"@deepseek-ai/dsh-cua-macos","version":"0.2.1-rc.5"}',
    'lib/index.js': '// published without native/bin\n',
  })

  let currentVersion = '0.2.1-rc.5'
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`
    if (req.url === `/@deepseek-ai/dsh-cua-macos/${currentVersion}`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name: '@deepseek-ai/dsh-cua-macos',
        version: currentVersion,
        dist: { tarball: `${base}/tarballs/cua-macos.tgz`, integrity: sha512Sri(tgzNoNative) },
      }))
      return
    }
    if (req.url === '/tarballs/cua-macos.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(tgzNoNative)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const registryOrigin = `http://127.0.0.1:${server.address().port}`

  const skippedReceipt = await hydrateOfficialNativeBins({ sourceRoot: root, registryOrigin })
  assert.equal(skippedReceipt.hydratedCount, 0)
  assert.equal(skippedReceipt.skipped?.length, 1)
  assert.equal(skippedReceipt.skipped[0].reason, 'not-in-official-tarball')

  currentVersion = '0.3.0-rc.3'
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-cua-macos',
    version: '0.3.0-rc.3',
    files: ['lib/index.js', 'native/bin'],
  }))
  await assert.rejects(hydrateOfficialNativeBins({ sourceRoot: root, registryOrigin }), /missing native\/bin/)
})

test('assertCompatibleHelperManifestVersion accepts buildKey-cached earlier rc in same minor line and rejects future or cross-minor versions', () => {
  const validBuildKey = '564ca57b7a44b4ca5d6100676700b53cb6fe27ab51fff6985071f9acfe224899'
  assert.doesNotThrow(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.4', buildKey: validBuildKey }, '0.3.0-rc.4', 'macOS'))
  assert.doesNotThrow(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.3', buildKey: validBuildKey }, '0.3.0-rc.4', 'macOS'))
  assert.doesNotThrow(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.3', buildKey: validBuildKey }, '0.3.0', 'macOS'))
  // Without buildKey, an earlier helper version must still fail closed.
  assert.throws(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.3' }, '0.3.0-rc.4', 'macOS'), /version mismatch/)
  // Future or cross-minor versions must fail closed even with a buildKey.
  assert.throws(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.5', buildKey: validBuildKey }, '0.3.0-rc.4', 'macOS'), /version mismatch/)
  assert.throws(() => assertCompatibleHelperManifestVersion({ version: '0.2.3-alpha.4', buildKey: validBuildKey }, '0.3.0-rc.4', 'macOS'), /version mismatch/)
  assert.throws(() => assertCompatibleHelperManifestVersion({ version: '0.3.0-rc.4', buildKey: 'not-hex' }, '0.3.0-rc.4', 'macOS'), /invalid buildKey/)
})
