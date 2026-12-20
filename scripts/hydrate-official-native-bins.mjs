import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const OFFICIAL_SCOPE_NAME = /^@deepseek-ai\/([a-z0-9][a-z0-9._-]*)$/
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?$/
const SHA256_HEX = /^[a-f0-9]{64}$/
const SHA512_SRI = /^sha512-([A-Za-z0-9+/]+={0,2})$/
const DEFAULT_REGISTRY_ORIGIN = 'https://registry.npmjs.org'

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256File(filename) {
  return sha256Bytes(await readFile(filename))
}

function within(parent, child) {
  const rel = path.relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function safePosixRelative(entry) {
  if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\\') || entry.includes('\0')) return null
  if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) return null
  const segments = entry.split('/')
  if (segments.some(part => part === '..' || part === '.')) return null
  return segments.filter(Boolean).join('/')
}

async function findWorkspacePackagesNeedingNativeBin(sourceRoot) {
  const packagesRoot = path.join(sourceRoot, 'packages')
  if (!existsSync(packagesRoot)) return []
  const candidates = []
  const queue = [packagesRoot]
  while (queue.length > 0) {
    const dir = queue.pop()
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const hasManifest = entries.some(entry => entry.isFile() && entry.name === 'package.json')
    if (hasManifest) {
      const manifestPath = path.join(dir, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const files = Array.isArray(manifest?.files) ? manifest.files : []
      if (!manifest?.private && typeof manifest?.name === 'string' && OFFICIAL_SCOPE_NAME.test(manifest.name) && files.includes('native/bin')) {
        const nativeBinDir = path.join(dir, 'native', 'bin')
        if (!existsSync(nativeBinDir)) {
          candidates.push({
            packageDir: dir,
            name: manifest.name,
            version: manifest.version,
            files,
          })
        }
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib' || entry.name === '.git' || entry.name === 'native') continue
      queue.push(path.join(dir, entry.name))
    }
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name))
}

export function validateTarballListing(verboseLines, pathLines) {
  assert.ok(pathLines.length > 0, 'Official npm tarball is empty')
  for (const rawLine of verboseLines) {
    const line = rawLine.trim()
    if (!line) continue
    assert.match(line, /^[-d]/, `Official npm tarball contains a link or special entry: ${line}`)
  }
  for (const rawPath of pathLines) {
    const trimmed = rawPath.trim().replace(/\/+$/, '')
    if (!trimmed) continue
    const safe = safePosixRelative(trimmed)
    assert.ok(safe && (safe === 'package' || safe.startsWith('package/')), `Official npm tarball entry escapes package/: ${rawPath}`)
  }
}

async function assertPlainTree(root) {
  const canonicalRoot = await realpath(root)
  const stack = [canonicalRoot]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      const info = await lstat(full)
      assert.equal(info.isSymbolicLink(), false, `Extracted native payload contains a symbolic link: ${full}`)
      const canonical = await realpath(full)
      assert.equal(within(canonicalRoot, canonical), true, `Extracted native payload escaped staging root: ${full}`)
      if (info.isDirectory()) stack.push(canonical)
      else assert.equal(info.isFile(), true, `Extracted native payload contains a non-regular file: ${full}`)
    }
  }
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*))?$/.exec(String(version ?? '').trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : [],
  }
}

function compareSemver(left, right) {
  for (const field of ['major', 'minor', 'patch']) {
    if (left[field] !== right[field]) return left[field] - right[field]
  }
  const a = left.prerelease
  const b = right.prerelease
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) return -1
    if (i >= b.length) return 1
    if (a[i] === b[i]) continue
    if (typeof a[i] === 'number' && typeof b[i] === 'number') return a[i] - b[i]
    if (typeof a[i] === 'number') return -1
    if (typeof b[i] === 'number') return 1
    return String(a[i]).localeCompare(String(b[i]))
  }
  return 0
}

export function assertCompatibleHelperManifestVersion(helper, expectedVersion, label) {
  const actualRaw = String(helper?.version ?? '')
  if (helper?.buildKey !== undefined) {
    assert.match(String(helper.buildKey), SHA256_HEX, `${label} cua-helper.json has invalid buildKey: ${helper.buildKey}`)
  }
  if (actualRaw === expectedVersion) return
  const actual = parseSemver(actualRaw)
  const expected = parseSemver(expectedVersion)
  assert.ok(actual && expected, `${label} cua-helper.json version mismatch: ${actualRaw} !== ${expectedVersion}`)
  // Upstream caches signed native CUA helpers by content-addressed buildKey; a newer patch/rc
  // tarball in the same major.minor line legitimately carries the unchanged helper's build version.
  const sameMinorLine = actual.major === expected.major && actual.minor === expected.minor
  const hasBuildKey = typeof helper?.buildKey === 'string' && SHA256_HEX.test(helper.buildKey)
  assert.ok(
    sameMinorLine && hasBuildKey && compareSemver(actual, expected) <= 0,
    `${label} cua-helper.json version mismatch: ${actualRaw} !== ${expectedVersion}`,
  )
}

export async function verifyExtractedNativeHelperPackage(extractedPackageDir, expectedVersion) {
  const nativeBinDir = path.join(extractedPackageDir, 'native', 'bin')
  assert.equal(existsSync(nativeBinDir), true, `Official npm package is missing native/bin: ${extractedPackageDir}`)
  await assertPlainTree(nativeBinDir)

  const verifiedHelpers = []
  const rootHelperPath = path.join(extractedPackageDir, 'cua-helper.json')
  if (existsSync(rootHelperPath)) {
    const helper = JSON.parse(await readFile(rootHelperPath, 'utf8'))
    assertCompatibleHelperManifestVersion(helper, expectedVersion, 'macOS')
    assert.ok(Array.isArray(helper.applications) && helper.applications.length > 0, 'macOS cua-helper.json has no applications')
    for (const app of helper.applications) {
      assert.match(String(app?.architecture ?? ''), /^(?:arm64|x64)$/, `Unsupported macOS helper architecture: ${app?.architecture}`)
      assert.match(String(app?.bundle ?? ''), SHA256_HEX, `Invalid macOS helper bundle digest: ${app?.bundle}`)
      const archDir = path.join(nativeBinDir, `darwin-${app.architecture}`)
      const current = JSON.parse(await readFile(path.join(archDir, 'current.json'), 'utf8'))
      assert.equal(current.bundle, app.bundle, `macOS current.json bundle mismatch for darwin-${app.architecture}`)
      const appRoot = path.join(archDir, app.bundle, 'DSH Computer Use.app', 'Contents')
      const mainBin = path.join(appRoot, 'MacOS', 'dsh-cua-native')
      const codeResources = path.join(appRoot, '_CodeSignature', 'CodeResources')
      assert.equal(existsSync(mainBin), true, `Missing macOS CUA executable: ${mainBin}`)
      assert.equal(existsSync(codeResources), true, `Missing macOS CUA signature resources: ${codeResources}`)
      const castHelper = path.join(appRoot, 'Helpers', 'dsh-app-cast-helper')
      if (process.platform !== 'win32') {
        await chmod(mainBin, 0o755)
        if (existsSync(castHelper)) await chmod(castHelper, 0o755)
      }
      verifiedHelpers.push({
        platform: `darwin-${app.architecture}`,
        bundle: app.bundle,
        executableSha256: await sha256File(mainBin),
      })
    }
  }

  for (const entry of await readdir(nativeBinDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('win-')) continue
    const archDir = path.join(nativeBinDir, entry.name)
    const helperPath = path.join(archDir, 'cua-helper.json')
    assert.equal(existsSync(helperPath), true, `Windows native helper directory is missing cua-helper.json: ${archDir}`)
    const helper = JSON.parse(await readFile(helperPath, 'utf8'))
    assertCompatibleHelperManifestVersion(helper, expectedVersion, 'Windows')
    assert.match(String(helper.sha256 ?? ''), SHA256_HEX, 'Windows cua-helper.json missing executable sha256')
    const exeSafe = safePosixRelative(String(helper.executable ?? ''))
    assert.ok(exeSafe && !exeSafe.includes('/'), `Invalid Windows CUA executable name: ${helper.executable}`)
    assert.equal(await sha256File(path.join(archDir, exeSafe)), helper.sha256, `Windows CUA executable SHA-256 mismatch: ${exeSafe}`)
    assert.ok(helper.files && typeof helper.files === 'object', 'Windows cua-helper.json missing files map')
    const fileEntries = Object.entries(helper.files)
    assert.ok(fileEntries.length > 0, 'Windows cua-helper.json files map is empty')
    for (const [relFile, expectedDigest] of fileEntries) {
      const safeRel = safePosixRelative(relFile)
      assert.ok(safeRel, `Unsafe file path in Windows cua-helper.json: ${relFile}`)
      assert.match(String(expectedDigest ?? ''), SHA256_HEX, `Invalid SHA-256 for ${relFile}`)
      const targetFile = path.join(archDir, ...safeRel.split('/'))
      assert.equal(within(archDir, targetFile), true, `Helper file escapes ${entry.name}: ${relFile}`)
      assert.equal(await sha256File(targetFile), expectedDigest, `Helper file SHA-256 mismatch: ${relFile}`)
    }
    verifiedHelpers.push({
      platform: entry.name,
      executable: exeSafe,
      executableSha256: helper.sha256,
      verifiedFileCount: fileEntries.length,
    })
  }

  assert.ok(verifiedHelpers.length > 0, `No verified cua-helper.json receipt found in ${extractedPackageDir}`)
  return verifiedHelpers
}

function requiresPrebuiltCuaNativeBin(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 0 || minor >= 3
}

export async function verifyStagedNativeHelpers(stagedAppDir, platform) {
  const cuaWinRoot = path.join(stagedAppDir, 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
  const cuaMacRoot = path.join(stagedAppDir, 'node_modules', '@deepseek-ai', 'dsh-cua-macos')
  if (platform === 'windows' || platform === 'linux') {
    if (existsSync(path.join(cuaWinRoot, 'package.json'))) {
      const manifest = JSON.parse(await readFile(path.join(cuaWinRoot, 'package.json'), 'utf8'))
      if (Array.isArray(manifest.files) && manifest.files.includes('native/bin')
          && (existsSync(path.join(cuaWinRoot, 'native', 'bin')) || requiresPrebuiltCuaNativeBin(manifest.version))) {
        await verifyExtractedNativeHelperPackage(cuaWinRoot, manifest.version)
      }
    }
  } else if (platform === 'macos') {
    if (existsSync(path.join(cuaMacRoot, 'package.json'))) {
      const manifest = JSON.parse(await readFile(path.join(cuaMacRoot, 'package.json'), 'utf8'))
      if (Array.isArray(manifest.files) && manifest.files.includes('native/bin')
          && (existsSync(path.join(cuaMacRoot, 'native', 'bin')) || requiresPrebuiltCuaNativeBin(manifest.version))) {
        await verifyExtractedNativeHelperPackage(cuaMacRoot, manifest.version)
      }
    }
  }
}

export async function hydrateOfficialNativeBins({
  sourceRoot,
  registryOrigin = DEFAULT_REGISTRY_ORIGIN,
  fetchImpl = globalThis.fetch,
}) {
  const canonicalSource = await realpath(path.resolve(sourceRoot))
  const originUrl = new URL(registryOrigin)
  assert.equal(originUrl.protocol === 'https:' || (originUrl.protocol === 'http:' && originUrl.hostname === '127.0.0.1'), true,
    `Unsupported npm registry origin: ${registryOrigin}`)

  const candidates = await findWorkspacePackagesNeedingNativeBin(canonicalSource)
  if (candidates.length === 0) {
    return { schemaVersion: 1, hydratedCount: 0, packages: [] }
  }

  const batchScratch = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-bin-batch-'))
  try {
    const prepared = []
    const skipped = []
    for (const [index, candidate] of candidates.entries()) {
      const scopeMatch = OFFICIAL_SCOPE_NAME.exec(candidate.name)
      assert.ok(scopeMatch, `Refusing non-official package name: ${candidate.name}`)
      assert.match(String(candidate.version ?? ''), EXACT_VERSION, `Refusing non-exact package version for ${candidate.name}: ${candidate.version}`)

      const canonicalPackageDir = await realpath(candidate.packageDir)
      assert.equal(within(canonicalSource, canonicalPackageDir), true, `Package directory escapes upstream checkout: ${candidate.packageDir}`)

      const metadataUrl = new URL(`/@deepseek-ai/${encodeURIComponent(scopeMatch[1])}/${encodeURIComponent(candidate.version)}`, originUrl)
      assert.equal(metadataUrl.origin, originUrl.origin)
      const metaRes = await fetchImpl(metadataUrl)
      assert.equal(metaRes.ok, true, `Failed to query npm metadata for ${candidate.name}@${candidate.version}: HTTP ${metaRes.status}`)
      const meta = await metaRes.json()
      assert.equal(meta?.name, candidate.name, 'Registry metadata package name mismatch')
      assert.equal(meta?.version, candidate.version, 'Registry metadata package version mismatch')

      const integrityMatch = SHA512_SRI.exec(String(meta?.dist?.integrity ?? ''))
      assert.ok(integrityMatch, `Missing SHA-512 dist.integrity for ${candidate.name}@${candidate.version}`)
      const tarballUrl = new URL(String(meta?.dist?.tarball ?? ''))
      assert.equal(tarballUrl.origin, originUrl.origin, `Refusing cross-origin tarball URL: ${tarballUrl.href}`)

      const tarRes = await fetchImpl(tarballUrl)
      assert.equal(tarRes.ok, true, `Failed to download tarball for ${candidate.name}@${candidate.version}: HTTP ${tarRes.status}`)
      const tarballBytes = Buffer.from(await tarRes.arrayBuffer())
      const actualSha512 = createHash('sha512').update(tarballBytes).digest('base64')
      assert.equal(`sha512-${actualSha512}`, meta.dist.integrity, `Tarball SHA-512 integrity mismatch for ${candidate.name}@${candidate.version}`)

      const itemScratch = path.join(batchScratch, String(index))
      const tarballPath = path.join(itemScratch, 'package.tgz')
      const extractDir = path.join(itemScratch, 'extracted')
      await mkdir(extractDir, { recursive: true })
      await writeFile(tarballPath, tarballBytes)

      const verboseLines = execFileSync('tar', ['-ztvf', tarballPath], { encoding: 'utf8', windowsHide: true, shell: false }).split(/\r?\n/)
      const pathLines = execFileSync('tar', ['-ztf', tarballPath], { encoding: 'utf8', windowsHide: true, shell: false }).split(/\r?\n/)
      validateTarballListing(verboseLines, pathLines)

      // Pre-0.3.0 releases (e.g. 0.2.1-rc.5) list "native/bin" in package.json "files"
      // before publishing prebuilt helpers in the official npm tarball. Skip only when
      // the SHA-512-verified <0.3.0 tarball omits native/bin; 0.3.0+ always requires it.
      const hasPublishedNativeBin = pathLines.some(line => line.trim().startsWith('package/native/bin/'))
      if (!hasPublishedNativeBin && !requiresPrebuiltCuaNativeBin(candidate.version)) {
        skipped.push({
          name: candidate.name,
          version: candidate.version,
          integrity: meta.dist.integrity,
          reason: 'not-in-official-tarball',
        })
        continue
      }

      execFileSync('tar', ['-xzpf', tarballPath, '-C', extractDir], { encoding: 'utf8', windowsHide: true, shell: false })
      const extractedPkg = path.join(extractDir, 'package')
      const verifiedHelpers = await verifyExtractedNativeHelperPackage(extractedPkg, candidate.version)

      prepared.push({
        candidate,
        canonicalPackageDir,
        extractedPkg,
        integrity: meta.dist.integrity,
        tarballSha256: sha256Bytes(tarballBytes),
        verifiedHelpers,
      })
    }

    // Commit phase: only runs once every candidate has passed SHA-512 and inner helper verification.
    const hydrated = []
    for (const item of prepared) {
      const targetNativeBin = path.join(item.canonicalPackageDir, 'native', 'bin')
      assert.equal(within(item.canonicalPackageDir, targetNativeBin), true)
      await mkdir(path.dirname(targetNativeBin), { recursive: true })
      await cp(path.join(item.extractedPkg, 'native', 'bin'), targetNativeBin, { recursive: true, preserveTimestamps: true })

      const copiedPaths = ['native/bin']
      if (item.candidate.files.includes('cua-helper.json') && !existsSync(path.join(item.canonicalPackageDir, 'cua-helper.json'))) {
        const extractedHelper = path.join(item.extractedPkg, 'cua-helper.json')
        assert.equal(existsSync(extractedHelper), true, `Expected cua-helper.json in ${item.candidate.name}@${item.candidate.version}`)
        await cp(extractedHelper, path.join(item.canonicalPackageDir, 'cua-helper.json'), { preserveTimestamps: true })
        copiedPaths.push('cua-helper.json')
      }

      await verifyExtractedNativeHelperPackage(item.canonicalPackageDir, item.candidate.version)
      hydrated.push({
        name: item.candidate.name,
        version: item.candidate.version,
        integrity: item.integrity,
        tarballSha256: item.tarballSha256,
        copiedPaths,
        verifiedHelpers: item.verifiedHelpers,
      })
    }

    return {
      schemaVersion: 1,
      hydratedCount: hydrated.length,
      packages: hydrated,
      ...(skipped.length > 0 ? { skipped } : {}),
    }
  } finally {
    await rm(batchScratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      output: { type: 'string' },
      registry: { type: 'string' },
      'verify-staged': { type: 'string' },
      platform: { type: 'string' },
    },
  })
  if (values['verify-staged']) {
    if (!values.platform) throw new Error('--verify-staged requires --platform <windows|macos|linux>')
    await verifyStagedNativeHelpers(path.resolve(values['verify-staged']), values.platform)
    console.log(JSON.stringify({ verifiedStaged: true, platform: values.platform }))
    process.exit(0)
  }
  if (!values.source) {
    throw new Error('usage: node scripts/hydrate-official-native-bins.mjs --source <upstream-dir> [--output <receipt.json>]')
  }
  const receipt = await hydrateOfficialNativeBins({
    sourceRoot: values.source,
    registryOrigin: values.registry || DEFAULT_REGISTRY_ORIGIN,
  })
  if (values.output) {
    const outPath = path.resolve(values.output)
    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
  }
  console.log(JSON.stringify(receipt))
}
