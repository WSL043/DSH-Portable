import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

import { acquireLaunchLockWithWait, writeJsonAtomic } from './portable-core.mjs'
import { mirrorUrls } from './update-mirrors.mjs'
import { verifyUpdateSignature } from './update-signature.mjs'

export const UPDATE_SCHEMA_VERSION = 1
export const UPDATE_CHECK_TTL_MS = 12 * 60 * 60 * 1000
export const UPDATE_FAILURE_TTL_MS = 60 * 60 * 1000
const execFileAsync = promisify(execFile)
const UPDATE_OPERATION_MAX_AGE_MS = 24 * 60 * 60 * 1000
const UPDATE_OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UPDATE_LICENSE_FILES = [
  'COMPONENTS.json',
  'DeepSeek-Harness-LICENSE.txt',
  'DeepSeek-Harness-THIRD_PARTY_NOTICES.md',
  'dsh-market-LICENSE.txt',
  'pnpm-LICENSE.txt',
]

export function platformUpdateKey(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'windows-x64'
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return `macos-${arch}`
  if (platform === 'linux' && ['arm64', 'x64'].includes(arch)) return `linux-${arch}`
  throw new Error(`Unsupported update platform: ${platform}-${arch}`)
}



function normalizeReleaseChannel(value, portableVersion) {
  if (value && !['stable', 'candidate'].includes(value)) throw new Error(`Unsupported release channel: ${value}`)
  if (portableVersion) parseSemanticVersion(portableVersion)
  return 'stable'
}

export function defaultUpdateManifestUrl(releaseChannel = 'stable', platform = process.platform, arch = process.arch) {
  const channel = normalizeReleaseChannel(releaseChannel, '0.0.0')
  return `https://github.com/WSL043/DSH-Portable/releases/download/update-channel-${channel}/portable-update-${platformUpdateKey(platform, arch)}.json`
}

function engineChannelTag(releaseChannel, portableVersion) {
  if (portableVersion) parseSemanticVersion(portableVersion)
  return `update-channel-core-${releaseChannel}${portableVersion?.includes('-') ? `-${portableVersion}` : ''}`
}

export function defaultEngineUpdateManifestUrl(releaseChannel = 'stable', platform = process.platform, arch = process.arch, portableVersion) {
  const channel = normalizeReleaseChannel(releaseChannel, portableVersion || '0.0.0')
  return `https://github.com/WSL043/DSH-Portable-Updates/releases/download/${engineChannelTag(channel, portableVersion)}/dsh-core-update-${platformUpdateKey(platform, arch)}.json`
}

export function defaultEngineUpdateIndexUrl(releaseChannel = 'stable', platform = process.platform, arch = process.arch, portableVersion) {
  const channel = normalizeReleaseChannel(releaseChannel, portableVersion || '0.0.0')
  return `https://github.com/WSL043/DSH-Portable-Updates/releases/download/${engineChannelTag(channel, portableVersion)}/dsh-core-index-${platformUpdateKey(platform, arch)}.json`
}

export function defaultProductUpdateIndexUrl(releaseChannel = 'stable', platform = process.platform, arch = process.arch) {
  const channel = normalizeReleaseChannel(releaseChannel, '0.0.0')
  return `https://github.com/WSL043/DSH-Portable/releases/download/update-channel-${channel}/portable-index-${platformUpdateKey(platform, arch)}.json`
}

function parseSemanticVersion(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(value ?? ''))
  if (!match) throw new Error(`${value} is not a valid semantic version.`)
  const portablePreview = /^rc\.(\d+)-portable\.(\d+)$/.exec(match[4] ?? '')
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: portablePreview
      ? ['rc', portablePreview[1], 'portable', portablePreview[2]]
      : match[4] ? match[4].split('.') : null,
  }
}

function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return Number(left) === Number(right) ? 0 : Number(left) < Number(right) ? -1 : 1
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
  return left === right ? 0 : left < right ? -1 : 1
}

// The cores offered to users: the newest five versions, where at least two are release candidates or finals. Alphas
// never push the newest release candidates out: when fewer than two non-alpha versions fall inside the newest five, the
// oldest alpha slots go to the newest non-alpha versions instead. Input must be sorted newest first.
// Keep this identical to selectCoreWindow() in DSH-Portable-Updates scripts/core-window.mjs.
const CORE_WINDOW_SIZE = 5
const CORE_WINDOW_MIN_RELEASE_CANDIDATES = 2

export function coreWindow(items, versionOf = item => item) {
  const window = items.slice(0, CORE_WINDOW_SIZE)
  const isAlpha = item => /-alpha[.]/.test(versionOf(item))
  const missing = CORE_WINDOW_MIN_RELEASE_CANDIDATES - window.filter(item => !isAlpha(item)).length
  if (missing <= 0) return window
  for (const extra of items.slice(CORE_WINDOW_SIZE).filter(item => !isAlpha(item)).slice(0, missing)) {
    const alphaAt = window.map(isAlpha).lastIndexOf(true)
    if (alphaAt === -1) break
    window.splice(alphaAt, 1)
    window.push(extra)
  }
  return window
}

export function comparePortableVersions(leftValue, rightValue) {
  const left = parseSemanticVersion(leftValue)
  const right = parseSemanticVersion(rightValue)
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index] < right.core[index] ? -1 : 1
  }
  if (!left.prerelease || !right.prerelease) {
    if (!left.prerelease && !right.prerelease) return 0
    return left.prerelease ? -1 : 1
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    if (left.prerelease[index] === undefined) return -1
    if (right.prerelease[index] === undefined) return 1
    const compared = compareIdentifier(left.prerelease[index], right.prerelease[index])
    if (compared) return compared
  }
  return 0
}

function assertManifestShape(manifest) {
  if (!manifest || manifest.schemaVersion !== UPDATE_SCHEMA_VERSION) throw new Error('Unsupported update manifest schema.')
  if (!manifest.portableVersion || !manifest.platform) throw new Error('Update manifest is incomplete.')
  if (!Number.isSafeInteger(Number(manifest.minimumUpdaterSchema)) || Number(manifest.minimumUpdaterSchema) < 1
    || !Number.isSafeInteger(Number(manifest.requiredShellSchema)) || Number(manifest.requiredShellSchema) < 1) {
    throw new Error('Update manifest compatibility metadata is invalid.')
  }
  parseSemanticVersion(manifest.portableVersion)
  normalizeReleaseChannel(manifest.releaseChannel, manifest.portableVersion)
  if (manifest.updateKind != null && !['product', 'engine'].includes(manifest.updateKind)) {
    throw new Error(`Unsupported update kind: ${manifest.updateKind}`)
  }
  if (manifest.requiredShellFingerprint != null && !/^[a-f0-9]{64}$/i.test(String(manifest.requiredShellFingerprint))) {
    throw new Error('Update manifest shell fingerprint is invalid.')
  }
  if (manifest.requiredShellContract != null && (!Number.isSafeInteger(manifest.requiredShellContract) || manifest.requiredShellContract < 1)) {
    throw new Error('Update manifest shell contract is invalid.')
  }
}

// A core update names the shell interface it was built for (requiredShellContract). Such a package is accepted by any
// shell that carries the same contract number, whatever its Portable version or fingerprint, so a user who never
// follows Portable releases still receives cores. Manifests from before the contract existed bind to one exact shell.
function usesShellContract(manifest, updateKind) {
  return updateKind === 'engine' && manifest.requiredShellContract != null
}

export function evaluateUpdate(manifest, installed, platform, {
  allowEngineVersionChange = false, allowProductVersionChange = false, forDownload = false, offline = false,
} = {}) {
  assertManifestShape(manifest)
  const updateKind = manifest.updateKind || 'product'
  const installedReleaseChannel = normalizeReleaseChannel(installed.releaseChannel, installed.portableVersion)
  const manifestReleaseChannel = normalizeReleaseChannel(manifest.releaseChannel, manifest.portableVersion)
  const engineCurrent = String(installed.dshVersion ?? '')
  const engineLatest = String(manifest.component?.dshVersion ?? engineCurrent)
  const releaseTag = `v${manifest.portableVersion}`
  const updateIdentity = updateKind === 'engine'
    ? `engine:${engineLatest}:${String(manifest.component?.dshCommit || manifest.component?.sha256 || '')}`
    : `product:${manifest.portableVersion}`
  const describe = (status, delivery) => ({
    status,
    updateKind,
    updateIdentity,
    current: installed.portableVersion,
    latest: manifest.portableVersion,
    productCurrent: installed.portableVersion,
    productLatest: manifest.portableVersion,
    engineCurrent,
    engineLatest,
    delivery,
    releaseChannel: manifestReleaseChannel,
    releaseUrl: `https://github.com/WSL043/DSH-Portable/releases/tag/${releaseTag}`,
    fullPackageManifestUrl: `https://github.com/WSL043/DSH-Portable/releases/download/${releaseTag}/portable-manifest.json`,
    product: {
      name: 'DSH-Portable',
      current: installed.portableVersion,
      latest: manifest.portableVersion,
    },
    engine: {
      name: 'DeepSeek Harness',
      current: engineCurrent,
      latest: engineLatest,
      changed: Boolean(engineCurrent && engineLatest && engineCurrent !== engineLatest),
    },
  })
  if (manifest.platform !== platform) return describe('wrong-platform', 'none')
  const productComparison = comparePortableVersions(installed.portableVersion, manifest.portableVersion)
  let engineAlreadyCurrent = false
  if (updateKind === 'engine') {
    const engineComparison = engineCurrent ? comparePortableVersions(engineCurrent, engineLatest) : -1
    engineAlreadyCurrent = engineComparison === 0
    if (!allowEngineVersionChange && engineComparison >= 0) return describe('current', 'none')
    if (usesShellContract(manifest, updateKind)) {
      const installedContract = Number(installed.shellContract ?? 0)
      // A newer interface than this shell speaks needs a Portable update first; an older one is a core that was
      // never qualified for this shell's interface and will not be offered.
      if (manifest.requiredShellContract > installedContract) return describe('core-incompatible', 'none')
      if (manifest.requiredShellContract < installedContract) return describe('core-awaiting-qualification', 'none')
    } else {
      // A core package without a contract is qualified for exactly one Portable shell. A newer installed Portable
      // simply has not been qualified against this core yet; only an older one needs a Portable update first.
      if (productComparison > 0) return describe('core-awaiting-qualification', 'none')
      if (productComparison !== 0) return describe('core-incompatible', 'none')
    }
  } else if (productComparison === 0 || (productComparison > 0 && !allowProductVersionChange)) {
    return describe('current', 'none')
  } else if (!forDownload && engineCurrent !== engineLatest) {
    if (platform === 'windows-x64' && !offline) return describe('full-package-required', 'full-package')
    return { ...describe('product-core-mismatch', 'none'), message: productCoreMismatchMessage(engineCurrent, engineLatest) }
  }
  if (Number(manifest.minimumUpdaterSchema) > Number(installed.updaterSchema ?? 0)
    || !['dsh-app', 'dsh-runtime-capsule'].includes(manifest.component?.kind)) {
    return describe('full-package-required', 'full-package')
  }
  const component = manifest.component
  if (
    Number(manifest.requiredShellSchema ?? 0) > Number(installed.shellSchema ?? 0)
    || (!usesShellContract(manifest, updateKind) && manifest.requiredShellFingerprint && manifest.requiredShellFingerprint !== installed.shellFingerprint)
    || (manifest.targetRuntimeLayout && manifest.targetRuntimeLayout !== (installed.runtimeLayout || 'expanded-v1'))
    || !component.requiredNodeVersion
    || component.requiredNodeVersion !== installed.nodeVersion
    || (component.runtimeLayout && component.runtimeLayout !== (installed.runtimeLayout || 'expanded-v1'))
  ) {
    return describe('full-package-required', 'full-package')
  }
  if (!component.dshVersion || !Array.isArray(component.urls) || component.urls.length === 0) throw new Error('Update component is incomplete.')
  if (!Number.isSafeInteger(Number(component.bytes)) || Number(component.bytes) <= 0) throw new Error('Update component size is invalid.')
  if (!/^[a-f0-9]{64}$/i.test(String(component.sha256 ?? ''))) throw new Error('Update component digest is invalid.')
  // Explicit catalogs still validate same-version packages: a matching DSH
  // version does not imply that the package targets this Portable shell.
  if (engineAlreadyCurrent) return describe('current', 'none')
  return {
    ...describe('available', 'component'),
    platform: manifest.platform,
    minimumUpdaterSchema: Number(manifest.minimumUpdaterSchema),
    requiredShellSchema: Number(manifest.requiredShellSchema),
    // Feed aliases do not change the channel declared by the downloaded package.
    declaredReleaseChannel: manifest.releaseChannel ?? manifestReleaseChannel,
    requiredShellFingerprint: manifest.requiredShellFingerprint || null,
    requiredShellContract: usesShellContract(manifest, updateKind) ? manifest.requiredShellContract : null,
    component,
  }
}

function productCoreMismatchMessage(current, bundled) {
  return `This Portable package bundles DSH ${bundled} and cannot keep your current DSH ${current}. The update was blocked. To switch cores, use Core Updates.`
}

function updateCacheForScope(layout, scope) {
  if (scope === 'engine') return layout.engineUpdateCheckCache
  if (scope === 'product') return layout.productUpdateCheckCache || layout.updateCheckCache
  throw new Error(`Unsupported update scope: ${scope}`)
}

function validateRemoteUrl(value, allowHttp) {
  const url = new URL(value)
  if (url.protocol === 'https:') return url
  if (allowHttp && url.protocol === 'http:') return url
  throw new Error(`Update URL must use HTTPS: ${url}`)
}

// GitHub first by default, then mirror routes. When a custom mirror is explicitly configured, try it first
// and fall back to GitHub and default mirrors. The verified manifest digest always decides what is accepted.
export function withMirrorRoutes(urls, mirrors, { preferMirrors = false } = {}) {
  const originUrls = [...(urls ?? [])]
  const mirrorList = []
  for (const url of originUrls) {
    for (const mirror of mirrorUrls(url, mirrors)) {
      if (!originUrls.includes(mirror) && !mirrorList.includes(mirror)) mirrorList.push(mirror)
    }
  }
  return preferMirrors ? [...mirrorList, ...originUrls] : [...originUrls, ...mirrorList]
}

export async function downloadVerifiedComponent({
  urls,
  destination,
  bytes,
  sha256,
  allowHttp = false,
  fetchImpl = fetch,
  timeoutMs = 120000,
  firstByteTimeoutMs = 20000,
  onProgress = () => {},
  signal,
}) {
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('No update download routes are available.')
  await mkdir(path.dirname(destination), { recursive: true })
  const failures = []
  for (let index = 0; index < urls.length; index += 1) {
    signal?.throwIfAborted()
    const url = validateRemoteUrl(urls[index], allowHttp)
    const temporary = `${destination}.route-${process.pid}-${index}.part`
    await rm(temporary, { force: true })
    const controller = new AbortController()
    const cancel = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    let timer
    let started = false
    const armInactivityTimeout = () => {
      clearTimeout(timer)
      // With fallback routes available, a route that sends nothing is abandoned quickly instead of after minutes.
      const limit = !started && urls.length > 1 ? Math.min(timeoutMs, firstByteTimeoutMs) : timeoutMs
      timer = setTimeout(() => controller.abort(), limit)
    }
    armInactivityTimeout()
    const report = (receivedBytes) => onProgress({
      phase: 'downloading',
      route: index + 1,
      routeCount: urls.length,
      receivedBytes,
      totalBytes: Number(bytes),
      percent: Math.max(0, Math.min(100, Math.floor(receivedBytes * 100 / Number(bytes)))),
    })
    report(0)
    try {
      const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      const digest = createHash('sha256')
      let received = 0
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          started = true
          armInactivityTimeout()
          received += chunk.length
          if (received > Number(bytes)) {
            callback(new Error(`component size exceeds the declared ${bytes} bytes`))
            return
          }
          digest.update(chunk)
          report(received)
          callback(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(temporary, { flags: 'wx' }))
      if (received !== Number(bytes)) throw new Error(`component size mismatch: expected ${bytes}, received ${received}`)
      const actual = digest.digest('hex')
      if (actual !== String(sha256).toLowerCase()) throw new Error(`component digest mismatch: expected ${sha256}, received ${actual}`)
      await rm(destination, { force: true })
      await rename(temporary, destination)
      return { bytes: received, sha256: actual, url: url.toString() }
    } catch (error) {
      failures.push(`${url}: ${error?.message ?? error}`)
      await rm(temporary, { force: true }).catch(() => {})
      if (signal?.aborted) throw signal.reason
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }
  throw new Error(`Update download failed: ${failures.join(' | ')}`)
}

export function validateArchiveEntries(entries) {
  const allowedLicenses = new Set([
    'licenses/COMPONENTS.json',
    'licenses/DeepSeek-Harness-LICENSE.txt',
    'licenses/DeepSeek-Harness-THIRD_PARTY_NOTICES.md',
    'licenses/dsh-market-LICENSE.txt',
    'licenses/pnpm-LICENSE.txt',
  ])
  for (const rawEntry of entries) {
    const source = String(rawEntry ?? '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '')
    if (!source || source === '.') continue
    const segments = source.split('/')
    if (source.startsWith('/') || /^[A-Za-z]:/.test(source) || segments.includes('..') || source.includes('\0')) {
      throw new Error(`Unsafe update archive entry: ${rawEntry}`)
    }
    if (source === 'component.json'
      || source === 'app' || source.startsWith('app/')
      || source === 'runtime-capsule.json'
      || source === 'runtime' || source === 'runtime/DSH-App.dshpack'
      || source === 'licenses' || allowedLicenses.has(source)) continue
    throw new Error(`Update archive entry is not allowed: ${rawEntry}`)
  }
}

export async function extractUpdateArchive(archive, stagedRoot, {
  platform = process.platform,
  exec = execFileAsync,
  windowsExtractor = path.join(import.meta.dirname, 'DSH-UpdateExtractor.exe'),
} = {}) {
  if (platform === 'win32') {
    if (!existsSync(windowsExtractor)) throw new Error('Windows update extractor is missing.')
    await exec(windowsExtractor, [archive, stagedRoot], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true })
    return stagedRoot
  }
  if (platform === 'linux') {
    const listed = await exec('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    validateArchiveEntries(String(listed.stdout ?? listed).split(/\r?\n/))
    await mkdir(path.dirname(stagedRoot), { recursive: true })
    await exec('unzip', ['-q', archive, '-d', stagedRoot], { encoding: 'utf8' })
    return stagedRoot
  }
  const listed = await exec('tar', ['-t', '-f', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  validateArchiveEntries(String(listed.stdout ?? listed).split(/\r?\n/))
  await mkdir(path.dirname(stagedRoot), { recursive: true })
  await exec('ditto', ['-x', '-k', archive, stagedRoot], { encoding: 'utf8' })
  return stagedRoot
}

async function readJson(filename, fallback = null) {
  try {
    return JSON.parse(await readFile(filename, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

export function freshUpdateMetadataUrl(urlValue, nonce = Date.now()) {
  const url = new URL(urlValue)
  // GitHub caches mutable release assets even for a forced update check.
  // Leave custom/signed endpoints and immutable component downloads alone.
  if (url.hostname === 'github.com' && /^\/WSL043\/DSH-Portable(?:-Updates)?\/releases\/download\/update-channel[^/]*\/[^/]+\.json$/i.test(url.pathname)) {
    url.searchParams.set('_portable_check', String(nonce))
  }
  return url
}

// Callers must hold Portable's product-mutation lock so a live updater cannot
// be mistaken for an abandoned operation. Only direct UUID-v4 children of the
// dedicated update root are candidates; a pending transaction journal protects
// its operation directory until recovery has completed.
export async function cleanStaleUpdateOperationDirectories(layout, { now = Date.now() } = {}) {
  const updateRoot = path.resolve(layout.updateDir)
  let rootInfo
  try { rootInfo = await lstat(updateRoot) }
  catch (error) {
    if (error?.code === 'ENOENT') return { removed: [], deferred: false }
    throw error
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return { removed: [], deferred: true, reason: 'unsafe-update-root' }
  }

  // Ancestors may legitimately be links (macOS /var, Windows short names, a folder reached through a
  // symlink); the root itself was checked above, and every candidate below is built from the real path.
  const canonicalRoot = await realpath(updateRoot)
  let protectedOperationId = null
  try {
    const journal = JSON.parse(await readFile(layout.updateJournal, 'utf8'))
    if (typeof journal?.operationId !== 'string' || !UPDATE_OPERATION_ID_PATTERN.test(journal.operationId)) {
      return { removed: [], deferred: true, reason: 'invalid-update-journal' }
    }
    protectedOperationId = journal.operationId
  } catch (error) {
    if (error?.code !== 'ENOENT') return { removed: [], deferred: true, reason: 'unreadable-update-journal' }
  }

  const entries = await readdir(canonicalRoot, { withFileTypes: true })
  const removed = []
  for (const entry of entries) {
    if (!UPDATE_OPERATION_ID_PATTERN.test(entry.name)
      || entry.name.toLowerCase() === protectedOperationId?.toLowerCase()) continue
    const candidate = path.resolve(canonicalRoot, entry.name)
    const relative = path.relative(canonicalRoot, candidate)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
    if (path.dirname(candidate) !== canonicalRoot) continue

    let candidateInfo
    try { candidateInfo = await lstat(candidate) }
    catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (!candidateInfo.isDirectory() || candidateInfo.isSymbolicLink()) continue
    if (now - candidateInfo.mtimeMs <= UPDATE_OPERATION_MAX_AGE_MS) continue

    // Resolve and re-check immediately before removal. fs.rm does not follow
    // directory symlinks, and the candidate remains a direct child by contract.
    const checkedCandidate = path.resolve(canonicalRoot, entry.name)
    const checkedRelative = path.relative(canonicalRoot, checkedCandidate)
    if (!checkedRelative || checkedRelative === '..' || checkedRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(checkedRelative) || path.dirname(checkedCandidate) !== canonicalRoot) continue
    await rm(checkedCandidate, { recursive: true, force: false })
    removed.push(entry.name)
  }
  return { removed, deferred: false }
}

async function fetchMetadataBytes(url, { fetchImpl, timeoutMs, signal }) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > 256 * 1024) throw new Error('Update manifest is too large.')
    const chunks = []
    let size = 0
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > 256 * 1024) throw new Error('Update manifest is too large.')
        chunks.push(chunk)
      }
    }
    return Buffer.concat(chunks, size)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
  }
}

export async function fetchJson(urlValue, { allowHttp, fetchImpl, timeoutMs, mirrors }) {
  const url = freshUpdateMetadataUrl(validateRemoteUrl(urlValue, allowHttp))
  try {
    return JSON.parse((await fetchMetadataBytes(url, { fetchImpl, timeoutMs })).toString('utf8'))
  } catch (error) {
    // A proxy denial or rate limit can affect GitHub alone. A missing asset stays final.
    const status = /^HTTP (\d{3})$/.exec(error?.message)?.[1]
    if (status && status !== '403' && status !== '429' && !status.startsWith('5')) throw error
    for (const mirror of mirrorUrls(urlValue, mirrors)) {
      try {
        const bytes = await fetchMetadataBytes(mirror, { fetchImpl, timeoutMs: Math.max(timeoutMs, 8000) })
        const signature = (await fetchMetadataBytes(`${mirror}.sig`, { fetchImpl, timeoutMs: Math.max(timeoutMs, 8000) })).toString('utf8')
        // A mirror is untrusted: the bytes are only used when the release signature over them verifies.
        if (verifyUpdateSignature(bytes, signature)) return JSON.parse(bytes.toString('utf8'))
      } catch { /* try the next route */ }
    }
    throw error
  }
}

export async function readInstalledUpdateState(layout) {
  const components = await readJson(path.join(layout.root, 'licenses', 'COMPONENTS.json'), null)
  if (!components?.portableVersion || !components?.dshVersion) throw new Error('Installed component metadata is missing or incomplete.')
  return {
    portableVersion: components.portableVersion,
    releaseChannel: normalizeReleaseChannel(components.releaseChannel, components.portableVersion),
    dshVersion: components.dshVersion,
    updaterSchema: Number(components.updaterSchema ?? 0),
    shellSchema: Number(components.shellSchema ?? 0),
    shellFingerprint: components.shellFingerprint ?? '',
    shellContract: Number(components.shellContract ?? 0),
    nodeVersion: components.nodeVersion ?? '',
    runtimeLayout: components.runtimeLayout || 'expanded-v1',
  }
}

// Offline input is the original release manifest, its detached .sig and the ZIP named by its URLs,
// kept in one directory. Unlike a direct GitHub request, a local file is always untrusted.
export async function readLocalUpdate({ layout, input, scope = 'product', signal }, { verifySignature = verifyUpdateSignature } = {}) {
  try { return await readLocalUpdateFiles({ layout, input, scope, signal }, verifySignature) }
  catch (cause) {
    if (signal?.aborted) throw signal.reason
    throw Object.assign(new Error('The local update package is invalid or incomplete.', { cause }), {
      code: 'UPDATE_LOCAL_PACKAGE_INVALID', reason: cause?.localUpdateReason || 'invalid-package',
    })
  }
}

const localUpdateFailure = (reason, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { localUpdateReason: reason })

async function readLocalUpdateFiles({ layout, input, scope, signal }, verifySignature) {
  signal?.throwIfAborted()
  if (!['product', 'engine'].includes(scope)) throw new Error('Unsupported update scope.')
  const manifestFile = path.resolve(input)
  if (path.extname(manifestFile).toLowerCase() !== '.json') throw localUpdateFailure('manifest-required', 'Choose the original update manifest (.json).')
  let directory
  try { directory = await realpath(path.dirname(manifestFile)) }
  catch (error) {
    if (error.code === 'ENOENT') throw localUpdateFailure('missing-manifest', 'The local update manifest directory is missing.', error)
    throw error
  }
  const localFile = async (filename, limit, missingReason) => {
    const candidate = path.join(directory, filename)
    let info
    try { info = await lstat(candidate) }
    catch (error) {
      if (error.code === 'ENOENT') throw localUpdateFailure(missingReason, 'A required local update file is missing.', error)
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink() || (limit && info.size > limit)) throw new Error(`Invalid local update file: ${filename}`)
    return { filename: candidate, info }
  }
  const metadata = await localFile(path.basename(manifestFile), 256 * 1024, 'missing-manifest')
  const sidecar = await localFile(`${path.basename(manifestFile)}.sig`, 1024, 'missing-signature')
  const bytes = await readFile(metadata.filename)
  if (!verifySignature(bytes, await readFile(sidecar.filename, 'utf8'))) throw localUpdateFailure('signature-mismatch', 'The local update manifest signature is invalid.')
  const manifest = JSON.parse(bytes.toString('utf8'))
  const installed = await readInstalledUpdateState(layout)
  const { result, component, archiveName } = localUpdatePlan(manifest, installed, platformUpdateKey(layout.platform, process.arch), scope, metadata.filename)
  if (!component) return result
  const archive = await localFile(archiveName, undefined, 'missing-archive')
  if (archive.info.size !== Number(component.bytes)) throw localUpdateFailure('archive-mismatch', 'Local update component size mismatch.')
  // The read-only check verifies the actual attachment; installation verifies again while copying its bytes.
  const actual = await boundedFileDigest(archive.filename, Number(component.bytes), signal)
  if (actual.bytes > Number(component.bytes)) throw localUpdateFailure('archive-mismatch', 'Local update component size mismatch.')
  if (actual.bytes !== Number(component.bytes) || actual.sha256 !== component.sha256.toLowerCase()) throw localUpdateFailure('archive-mismatch', 'Local update component digest mismatch.')
  return { ...result, localArchive: archive.filename }
}

function localUpdatePlan(manifest, installed, platform, scope, manifestFile, forDownload = false) {
  let result, component, archiveName
  const assertArchiveName = name => {
    if (typeof name !== 'string' || !/^[^\\/:*?"<>|\x00-\x1f]+\.zip$/i.test(name)) throw new Error('Invalid local update archive name.')
    return name
  }
  if (!manifest.portableVersion && manifest.version && manifest.payloads) {
    if (scope !== 'product') throw localUpdateFailure('scope-mismatch', 'Update kind mismatch: a complete Portable package requires product scope.')
    // Full schema 2 requires an updater that preserves named environments; component schema stays independent.
    if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) throw new Error('Unsupported update manifest schema.')
    parseSemanticVersion(manifest.version)
    const releaseChannel = normalizeReleaseChannel(manifest.releaseChannel, manifest.version)
    result = { status: 'full-package-required', updateKind: 'product', delivery: 'full-package', existingFullUpdater: true,
      current: installed.portableVersion, latest: manifest.version, productCurrent: installed.portableVersion, productLatest: manifest.version,
      engineCurrent: installed.dshVersion, releaseChannel, fullPackageManifestFile: manifestFile }
    if (platform !== 'windows-x64') return { result: { ...result, status: 'wrong-platform', existingFullUpdater: false } }
    const offlinePreservesCore = Number.isSafeInteger(manifest.shellContract)
      && manifest.shellContract > 0
      && manifest.shellContract === Number(installed.shellContract ?? 0)
      && typeof manifest.nodeVersion === 'string'
      && manifest.nodeVersion.length > 0
      && manifest.nodeVersion === installed.nodeVersion
    if (!forDownload && manifest.dshVersion && manifest.dshVersion !== installed.dshVersion && !offlinePreservesCore) {
      return { result: { ...result, status: 'product-core-mismatch', delivery: 'none', existingFullUpdater: false,
        engineLatest: manifest.dshVersion, message: productCoreMismatchMessage(installed.dshVersion, manifest.dshVersion) } }
    }
    if (offlinePreservesCore && manifest.dshVersion && manifest.dshVersion !== installed.dshVersion) {
      result = { ...result, preservesCurrentCore: true }
    }
    component = manifest.payloads.windowsX64
    if (!component || !Number.isSafeInteger(component.bytes) || component.bytes <= 0 || !/^[a-f0-9]{64}$/i.test(String(component.sha256 ?? ''))) {
      throw new Error('Complete Portable package metadata is invalid.')
    }
    validateRemoteUrl(component.url, false)
    archiveName = assertArchiveName(component.filename)
  } else {
    if ((manifest.updateKind || 'product') !== scope) throw localUpdateFailure('scope-mismatch', `Update kind mismatch: expected ${scope}.`)
    result = evaluateUpdate(manifest, installed, platform, {
      allowEngineVersionChange: scope === 'engine', allowProductVersionChange: scope === 'product', forDownload, offline: true,
    })
    if (result.status !== 'available' && !(forDownload && result.status === 'current')) return { result }
    component = result.component || manifest.component
    const names = new Set(component.urls.map(value => {
      const url = validateRemoteUrl(value, false)
      return assertArchiveName(decodeURIComponent(url.pathname.split('/').at(-1)))
    }))
    if (names.size !== 1) throw new Error('The local update manifest names ambiguous archives.')
    archiveName = [...names][0]
  }
  return { result, component, archiveName }
}

export async function prepareOfflineUpdateFiles({
  layout, output, scope = 'product', manifestUrl, allowHttp = false, fetchImpl = fetch,
  timeoutMs = 120000, onProgress = () => {}, signal,
}, { verifySignature = verifyUpdateSignature } = {}) {
  if (!output || !['product', 'engine'].includes(scope)) throw new Error('Preparing update files requires an output folder and product or engine scope.')
  signal?.throwIfAborted()
  const parent = await realpath(path.resolve(output))
  if (!(await lstat(parent)).isDirectory()) throw new Error('The update download destination must be a folder.')
  const installed = await readInstalledUpdateState(layout)
  const platform = platformUpdateKey(layout.platform, process.arch)
  manifestUrl ||= scope === 'engine'
    ? defaultEngineUpdateManifestUrl(installed.releaseChannel, layout.platform, process.arch, installed.portableVersion)
    : defaultUpdateManifestUrl(installed.releaseChannel, layout.platform, process.arch)

  const fetchManifest = async source => {
    validateRemoteUrl(source, allowHttp)
    let failure
    for (const route of [source, ...mirrorUrls(source)]) {
      signal?.throwIfAborted()
      try {
        const signatureUrl = new URL(route)
        signatureUrl.pathname += '.sig'
        const results = await Promise.allSettled([route, signatureUrl].map(url => fetchMetadataBytes(
          freshUpdateMetadataUrl(validateRemoteUrl(url, allowHttp)),
          { fetchImpl, timeoutMs: Math.min(timeoutMs, 8000), signal },
        )))
        const rejected = results.find(result => result.status === 'rejected')
        if (rejected) throw rejected.reason
        const [bytes, signature] = results.map(result => result.value)
        if (signature.length > 1024 || !verifySignature(bytes, signature.toString('utf8'))) {
          throw Object.assign(new Error('The update manifest signature is invalid.'), {
            code: 'UPDATE_LOCAL_PACKAGE_INVALID', reason: 'signature-mismatch',
          })
        }
        return { bytes, signature, manifest: JSON.parse(bytes.toString('utf8')), source }
      } catch (error) {
        if (signal?.aborted) throw signal.reason
        if (error.code === 'UPDATE_LOCAL_PACKAGE_INVALID' || /^HTTP [1-4]\d\d$/.test(error.message)) throw error
        failure = error
      }
    }
    throw failure
  }

  let original = await fetchManifest(manifestUrl)
  let plan = localUpdatePlan(original.manifest, installed, platform, scope, undefined, true)
  // Files may be carried to an older Windows installation: the connected machine's
  // fingerprint must not decide whether that machine receives a complete package.
  if (scope === 'product' && platform === 'windows-x64' && original.manifest.portableVersion
    && plan.result.status !== 'wrong-platform') {
    const expected = original.manifest.portableVersion
    original = await fetchManifest(plan.result.fullPackageManifestUrl)
    if (original.manifest.version !== expected) throw new Error('The complete update manifest does not match the selected Portable version.')
    plan = localUpdatePlan(original.manifest, installed, platform, scope, undefined, true)
  }
  if (!plan.component) return plan.result
  const version = scope === 'engine' ? original.manifest.component.dshVersion
    : original.manifest.version || original.manifest.portableVersion
  parseSemanticVersion(version)
  const manifestName = decodeURIComponent(new URL(original.source).pathname.split('/').at(-1))
  if (!/^[^\\/:*?"<>|\x00-\x1f]+\.json$/i.test(manifestName)) throw new Error('The update manifest filename is invalid.')
  signal?.throwIfAborted()
  const directory = path.join(parent, `DSH-Portable-${scope}-${version}-${randomUUID()}`)
  await mkdir(directory)
  const files = { manifest: path.join(directory, manifestName), signature: path.join(directory, `${manifestName}.sig`),
    archive: path.join(directory, plan.archiveName) }
  const created = []
  try {
    await downloadVerifiedComponent({
      urls: withMirrorRoutes(plan.component.urls || [plan.component.url]), destination: files.archive,
      bytes: plan.component.bytes, sha256: plan.component.sha256, allowHttp, fetchImpl, timeoutMs, onProgress, signal,
    })
    created.push(files.archive)
    for (const [filename, bytes] of [[files.manifest, original.bytes], [files.signature, original.signature]]) {
      signal?.throwIfAborted()
      const handle = await open(filename, 'wx')
      created.push(filename)
      try { await handle.writeFile(bytes, { signal }) } finally { await handle.close() }
    }
    onProgress({ phase: 'verifying', percent: 100 })
    await readLocalUpdate({ layout, input: files.manifest, scope, signal }, { verifySignature })
    signal?.throwIfAborted()
    onProgress({ phase: 'complete', percent: 100 })
    return { status: 'saved', version, scope, directory, files }
  } catch (error) {
    // Only this invocation's exclusive files are removed; an unrelated file prevents removing the folder.
    let cleanupPending = false
    for (const filename of created.reverse()) {
      try { await rm(filename, { force: true }) } catch { cleanupPending = true }
    }
    try { await rmdir(directory) } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') cleanupPending = true }
    if (cleanupPending) Object.assign(error, { offlineUpdateCleanupPending: true, offlineUpdateDirectory: directory })
    throw error
  }
}

async function boundedFileDigest(filename, maxBytes, signal) {
  signal?.throwIfAborted()
  const digest = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(filename)) {
    signal?.throwIfAborted()
    bytes += chunk.length
    if (bytes > maxBytes) return { bytes, sha256: null }
    digest.update(chunk)
  }
  signal?.throwIfAborted()
  return { bytes, sha256: digest.digest('hex') }
}

export async function copyVerifiedLocalComponent({ source, destination, bytes, sha256, onProgress = () => {} }) {
  const digest = createHash('sha256')
  let received = 0
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    received += chunk.length
    if (received > Number(bytes)) return callback(Object.assign(new Error('Local update component size mismatch.'), { code: 'UPDATE_LOCAL_PACKAGE_INVALID', reason: 'archive-mismatch' }))
    digest.update(chunk)
    onProgress({ phase: 'downloading', receivedBytes: received, totalBytes: Number(bytes), percent: Math.floor(received * 100 / Number(bytes)) })
    callback(null, chunk)
  } })
  await pipeline(createReadStream(source), meter, createWriteStream(destination, { flags: 'wx' }))
  if (received !== Number(bytes) || digest.digest('hex') !== String(sha256).toLowerCase()) {
    throw Object.assign(new Error('Local update component digest or size mismatch.'), { code: 'UPDATE_LOCAL_PACKAGE_INVALID', reason: 'archive-mismatch' })
  }
  return { bytes: received, sha256 }
}

// Shared read-only entry point for the desktop bridge and command line.
// Read preferences on every request so switching channels needs no restart.
export async function listInstalledVersions({ root, baseStateRoot = root, scope, releaseChannel, ...options }) {
  if (!['engine', 'product'].includes(scope)) throw new Error('Unsupported update scope.')
  if (!releaseChannel) {
    const settings = await readJson(path.join(baseStateRoot, 'data', 'launcher-settings.json'), null).catch(() => null)
    if (['stable', 'candidate'].includes(settings?.updateChannel)) releaseChannel = settings.updateChannel
  }
  return (scope === 'engine' ? listEngineVersions : listProductVersions)({
    ...options, layout: { root, platform: process.platform }, releaseChannel,
  })
}

// A full Portable update ships its own bundled core, so upgrading would silently replace a newer core the user
// had selected, and sessions written by that core then render wrongly. Decide whether the previous core can be
// put back on the new shell: only a core already qualified for it (listed by the catalog) is restored.
export async function planCoreRestore({ layout, previousCore, appliedCore, releaseChannel, allowHttp = false, list = listEngineVersions }) {
  if (!previousCore || !appliedCore || comparePortableVersions(previousCore, appliedCore) <= 0) return { status: 'not-needed' }
  let catalog
  try { catalog = await list({ layout, releaseChannel, allowHttp }) } catch (error) {
    return { status: 'catalog-unavailable', version: previousCore, reason: String(error?.message ?? error).slice(0, 200) }
  }
  const entry = catalog?.versions?.find(item => item.version === previousCore && item.status === 'available')
  if (!entry) return { status: 'awaiting-qualification', version: previousCore }
  return { status: 'ready', version: previousCore, manifestUrl: entry.manifestUrl }
}

const CORE_RESTORE_BACKOFF_MS = 15 * 60 * 1000

async function writeLauncherSettings(layout, change) {
  const settings = (await readJson(layout.launcherSettings, null).catch(() => null)) ?? {}
  const next = { ...settings, ...change }
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
  await writeJsonAtomic(layout.launcherSettings, next)
}

// Remember which core the user chose. A later Portable upgrade, by any route (in-app component update, the full
// package updater, a re-extracted folder), starts on its bundled core; the preference is what lets it go back.
export async function recordPreferredCore(layout, version) {
  if (!version) return
  const settings = await readJson(layout.launcherSettings, null).catch(() => null)
  if (settings?.preferredCore === version && !settings.coreRestore) return
  await writeLauncherSettings(layout, { preferredCore: version, coreRestore: undefined })
}

// Called at every start. When the installed core is older than the one the user chose, put the chosen core back,
// but only if the catalog already lists it as qualified for this Portable. Otherwise remember why and retry
// later, so an upgrade never leaves the user on the wrong core without a record.
export async function reconcilePreferredCore({ layout, releaseChannel, allowHttp = false, now = Date.now(), list, apply }) {
  const settings = await readJson(layout.launcherSettings, null).catch(() => null)
  const preferred = settings?.preferredCore
  if (!preferred) return { status: 'none' }
  const installed = await readInstalledUpdateState(layout)
  const order = comparePortableVersions(preferred, installed.dshVersion)
  if (order === 0) return { status: 'in-sync' }
  if (order < 0) {
    // The bundled core is newer than the old choice: follow it instead of downgrading.
    await recordPreferredCore(layout, installed.dshVersion)
    return { status: 'preference-advanced', version: installed.dshVersion }
  }
  const last = settings.coreRestore
  if (last?.version === preferred && last.status !== 'ready' && now - Number(last.checkedAt) < CORE_RESTORE_BACKOFF_MS) {
    return { status: 'backoff', version: preferred, last: last.status }
  }
  const remember = status => writeLauncherSettings(layout, { coreRestore: { status, version: preferred, checkedAt: now } })
  const plan = await planCoreRestore({ layout, previousCore: preferred, appliedCore: installed.dshVersion, releaseChannel, allowHttp, list })
  if (plan.status !== 'ready') { await remember(plan.status); return plan }
  let result
  try { result = await apply(plan) } catch (error) { result = { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) } }
  if (result?.status !== 'updated') {
    await remember('failed')
    return { status: 'failed', version: preferred, reason: result?.reason ?? result?.status ?? 'not-applied' }
  }
  await recordPreferredCore(layout, preferred)
  return { status: 'restored', version: preferred }
}

export async function listEngineVersions({
  layout,
  indexUrl,
  releaseChannel,
  allowHttp = false,
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  const installed = await readInstalledUpdateState(layout)
  if (releaseChannel) installed.releaseChannel = normalizeReleaseChannel(releaseChannel, installed.portableVersion)
  const explicitIndex = Boolean(indexUrl)
  indexUrl ||= defaultEngineUpdateIndexUrl(installed.releaseChannel, layout.platform, process.arch, installed.portableVersion)
  let index
  try { index = await fetchJson(indexUrl, { allowHttp, fetchImpl, timeoutMs }) } catch (error) {
    if (!explicitIndex && error.message === 'HTTP 404') return {
      schemaVersion: 1, status: 'channel-unpublished', current: installed.dshVersion,
      releaseChannel: installed.releaseChannel, versions: [], unavailable: [],
    }
    throw error
  }
  if (!index || index.schemaVersion !== 1 || !Array.isArray(index.versions) || index.versions.length > 20) {
    throw new Error('Unsupported engine version catalog.')
  }
  const platform = platformUpdateKey(layout.platform, process.arch)
  const versions = []
  const unavailable = []
  const seen = new Set()
  for (const entry of index.versions) {
    const version = String(entry?.version || '')
    const manifestUrl = String(entry?.manifestUrl || '')
    const manifest = entry?.manifest
    parseSemanticVersion(version)
    validateRemoteUrl(manifestUrl, allowHttp)
    if (seen.has(version) || manifest?.updateKind !== 'engine' || manifest?.component?.dshVersion !== version) continue
    const evaluated = evaluateUpdate(manifest, installed, platform, { allowEngineVersionChange: true })
    seen.add(version)
    if (!['available', 'current'].includes(evaluated.status)) {
      unavailable.push({ version, status: evaluated.status, reason: evaluated.status,
        requiredPortableVersion: manifest.portableVersion })
      continue
    }
    versions.push({ version, manifestUrl, status: evaluated.status })
  }
  versions.sort((left, right) => comparePortableVersions(right.version, left.version))
  // Offer only the core window; a catalog that briefly lists more must not break update checks.
  versions.splice(0, versions.length, ...coreWindow(versions, entry => entry.version))
  unavailable.sort((left, right) => comparePortableVersions(right.version, left.version))
  return { schemaVersion: 1, current: installed.dshVersion, releaseChannel: installed.releaseChannel, versions, unavailable }
}

export async function listProductVersions({ layout, indexUrl, releaseChannel, allowHttp = false, fetchImpl = fetch, timeoutMs = 5000 }) {
  const installed = await readInstalledUpdateState(layout)
  if (releaseChannel) installed.releaseChannel = normalizeReleaseChannel(releaseChannel, installed.portableVersion)
  const explicitIndex = Boolean(indexUrl)
  indexUrl ||= defaultProductUpdateIndexUrl(installed.releaseChannel, layout.platform, process.arch)
  let index
  try { index = await fetchJson(indexUrl, { allowHttp, fetchImpl, timeoutMs }) }
  catch (error) { if (explicitIndex || error.message !== 'HTTP 404') throw error; index = { schemaVersion: 1, releaseChannel: installed.releaseChannel, versions: [] } }
  if (index?.schemaVersion !== 1 || index.releaseChannel !== installed.releaseChannel || !Array.isArray(index.versions) || index.versions.length > 20) throw new Error('Invalid Portable version catalog.')
  const platform = platformUpdateKey(layout.platform, process.arch)
  const versions = [], seen = new Set()
  for (const entry of index.versions) {
    const version = String(entry?.version || ''), manifest = entry?.manifest
    const parsedVersion = parseSemanticVersion(version)
    const url = new URL(String(entry?.manifestUrl || ''))
    if (url.origin !== 'https://github.com' || !['stable', 'candidate'].some(channel => url.pathname === `/WSL043/DSH-Portable/releases/download/update-channel-${channel}/portable-update-${platform}-${version}.json`) || url.search || url.hash) throw new Error('Untrusted Portable version manifest.')
    if (parsedVersion.prerelease) continue
    if (manifest?.portableVersion !== version || (manifest.updateKind || 'product') !== 'product') throw new Error('Portable catalog version mismatch.')
    if (seen.has(version)) continue
    seen.add(version)
    const result = evaluateUpdate(manifest, installed, platform, { allowProductVersionChange: true })
    if (['available', 'current', 'full-package-required'].includes(result.status)) versions.push({ version, manifestUrl: url.href, status: result.status })
  }
  versions.sort((a, b) => comparePortableVersions(b.version, a.version))
  return { schemaVersion: 1, current: installed.portableVersion, releaseChannel: installed.releaseChannel, versions }
}

async function withUpdateCacheLock(layout, scope, action) {
  // Feed requests and notification choices share a cache, not the start/stop lock.
  const cacheLayout = { ...layout, launchLock: `${updateCacheForScope(layout, scope)}.lock` }
  let release
  try {
    release = await acquireLaunchLockWithWait(cacheLayout, 15000, { processQuery: () => null })
  } catch (error) {
    if (!String(error?.message).includes('Another portable launcher is already starting or stopping DSH.')) throw error
    throw new Error('Another update check is still running. Try again shortly.', { cause: error })
  }
  try { return await action() } finally { await release() }
}

export async function checkForUpdate(options) {
  return withUpdateCacheLock(options.layout, options.scope || 'product', () => checkForUpdateUnlocked(options))
}

async function checkForUpdateUnlocked({
  layout,
  manifestUrl,
  allowProductVersionChange = false,
  expectedProductVersion,
  scope = 'product',
  releaseChannel,
  allowHttp = false,
  force = false,
  fetchImpl = fetch,
  timeoutMs = 5000,
  now = Date.now(),
}) {
  const installed = await readInstalledUpdateState(layout)
  if (releaseChannel) installed.releaseChannel = normalizeReleaseChannel(releaseChannel, installed.portableVersion)
  const updateCheckCache = updateCacheForScope(layout, scope)
  const explicitManifest = Boolean(manifestUrl)
  manifestUrl ||= scope === 'engine'
    ? defaultEngineUpdateManifestUrl(installed.releaseChannel, layout.platform, process.arch, installed.portableVersion)
    : defaultUpdateManifestUrl(installed.releaseChannel, layout.platform, process.arch)
  const platform = platformUpdateKey(layout.platform, process.arch)
  const evaluationOptions = { allowEngineVersionChange: scope === 'engine' && explicitManifest, allowProductVersionChange: scope === 'product' && explicitManifest && allowProductVersionChange }
  let cached = null
  try { cached = await readJson(updateCheckCache, null) } catch (error) {
    // A broken cache is not installed state or an authenticated offline package. Re-fetch it;
    // permission and I/O errors still surface instead of silently discarding user choices.
    if (!(error instanceof SyntaxError)) throw error
  }
  let cachedResult = null
  if (cached?.manifest) {
    try {
      if ((cached.manifest.updateKind || 'product') !== scope) throw new Error('Cached update scope mismatch.')
      cachedResult = evaluateUpdate(cached.manifest, installed, platform, evaluationOptions)
    } catch { cached = null }
  }
  if (!force && cached?.manifestUrl === manifestUrl && cached?.retryAfter > now) {
    return {
      status: cached.errorStatus || 'unavailable', updateKind: scope,
      current: scope === 'engine' ? installed.dshVersion : installed.portableVersion,
      cached: true, checkedAt: cached.checkedAt, message: cached.error,
    }
  }
  if (!force && cached?.error === undefined && cachedResult && cached?.manifestUrl === manifestUrl && cached?.checkedAt
    && now >= cached.checkedAt && now - cached.checkedAt < UPDATE_CHECK_TTL_MS
    && (!expectedProductVersion || cached.manifest.portableVersion === expectedProductVersion)) {
    const evaluated = cachedResult
    const ignoredIdentity = cached.ignoredIdentity || (cached.ignoredVersion ? `product:${cached.ignoredVersion}` : '')
    if (evaluated.updateIdentity && ignoredIdentity === evaluated.updateIdentity) {
      return { ...evaluated, status: 'ignored', cached: true, checkedAt: cached.checkedAt }
    }
    if (evaluated.status === 'available' && cached.deferredUntil > now) {
      return { ...evaluated, status: 'deferred', cached: true, checkedAt: cached.checkedAt, deferredUntil: cached.deferredUntil }
    }
    return { ...evaluated, cached: true, checkedAt: cached.checkedAt }
  }
  try {
    const manifest = await fetchJson(manifestUrl, { allowHttp, fetchImpl, timeoutMs })
    if (expectedProductVersion && manifest.portableVersion !== expectedProductVersion) throw new Error('Selected Portable version does not match the downloaded manifest.')
    const manifestKind = manifest.updateKind || 'product'
    if (manifestKind !== scope) throw new Error(`Update kind mismatch: expected ${scope}, received ${manifestKind}.`)
    const result = evaluateUpdate(manifest, installed, platform, evaluationOptions)
    const deferredUntil = cachedResult?.updateIdentity === result.updateIdentity ? Number(cached.deferredUntil ?? 0) : 0
    const ignoredIdentity = (cached?.ignoredIdentity || (cached?.ignoredVersion ? `product:${cached.ignoredVersion}` : '')) === result.updateIdentity
      ? result.updateIdentity
      : ''
    await writeJsonAtomic(updateCheckCache, { schemaVersion: 2, checkedAt: now, manifestUrl, manifest, deferredUntil, ignoredIdentity })
    if (!force && result.updateIdentity && ignoredIdentity === result.updateIdentity) {
      return { ...result, status: 'ignored', cached: false, checkedAt: now }
    }
    if (!force && result.status === 'available' && deferredUntil > now) {
      return { ...result, status: 'deferred', cached: false, checkedAt: now, deferredUntil }
    }
    return { ...result, cached: false, checkedAt: now }
  } catch (error) {
    const message = error?.message ?? String(error)
    const errorStatus = !explicitManifest && message === 'HTTP 404'
      ? 'channel-unpublished'
      : 'unavailable'
    await writeJsonAtomic(updateCheckCache, {
      // Keep reminder choices through a temporary outage, but never present the old manifest
      // as a successful fresh check. retryAfter and error govern all automatic reads until re-fetch.
      ...(cached?.manifestUrl === manifestUrl ? cached : {}),
      schemaVersion: 2,
      checkedAt: now,
      manifestUrl,
      error: message,
      errorStatus,
      retryAfter: now + UPDATE_FAILURE_TTL_MS,
    }).catch(() => {})
    return {
      status: errorStatus,
      updateKind: scope,
      current: scope === 'engine' ? installed.dshVersion : installed.portableVersion,
      cached: false,
      checkedAt: now,
      message,
    }
  }
}

export async function deferUpdate(layout, options = {}) {
  return withUpdateCacheLock(layout, options.scope || 'product', () => deferUpdateUnlocked(layout, options))
}

async function deferUpdateUnlocked(layout, { now = Date.now(), durationMs = 24 * 60 * 60 * 1000, scope = 'product' } = {}) {
  const updateCheckCache = updateCacheForScope(layout, scope)
  const cached = await readJson(updateCheckCache, null)
  if (!cached?.manifest) return { status: 'none' }
  const deferredUntil = now + Math.max(60 * 1000, Number(durationMs) || 0)
  await writeJsonAtomic(updateCheckCache, { ...cached, deferredUntil, ignoredIdentity: '', ignoredVersion: '' })
  const latest = scope === 'engine' ? cached.manifest.component?.dshVersion : cached.manifest.portableVersion
  return { status: 'deferred', updateKind: scope, latest, deferredUntil }
}

export async function ignoreUpdate(layout, version = '', options = {}) {
  return withUpdateCacheLock(layout, options.scope || 'product', () => ignoreUpdateUnlocked(layout, version, options))
}

async function ignoreUpdateUnlocked(layout, version = '', { scope = 'product' } = {}) {
  const updateCheckCache = updateCacheForScope(layout, scope)
  const cached = await readJson(updateCheckCache, null)
  const latest = String(version || (scope === 'engine' ? cached?.manifest?.component?.dshVersion : cached?.manifest?.portableVersion) || '')
  if (!latest) return { status: 'none' }
  parseSemanticVersion(latest)
  const evaluatedIdentity = cached?.manifest
    ? (scope === 'engine'
        ? `engine:${cached.manifest.component?.dshVersion}:${String(cached.manifest.component?.dshCommit || cached.manifest.component?.sha256 || '')}`
        : `product:${cached.manifest.portableVersion}`)
    : `${scope}:${latest}`
  await writeJsonAtomic(updateCheckCache, { ...cached, schemaVersion: 2, ignoredIdentity: evaluatedIdentity, ignoredVersion: '', deferredUntil: 0 })
  return { status: 'ignored', updateKind: scope, latest }
}

function operationFromStage(layout, stagedRoot) {
  const operationRoot = path.dirname(path.resolve(stagedRoot))
  const relative = path.relative(path.resolve(layout.updateDir), operationRoot)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
    throw new Error('Update staging directory is outside the product update area.')
  }
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(relative)) throw new Error('Update operation identifier is invalid.')
  return { operationId: relative, operationRoot }
}

function transactionPaths(layout, operationId) {
  const operationRoot = path.join(layout.updateDir, operationId)
  const backupRoot = path.join(operationRoot, 'backup')
  return {
    operationRoot,
    backupApp: path.join(backupRoot, 'app'),
    backupCapsuleManifest: path.join(backupRoot, 'runtime-capsule.json'),
    backupCapsuleFile: path.join(backupRoot, 'DSH-App.dshpack'),
    backupLicenses: path.join(backupRoot, 'licenses'),
    rootCapsuleManifest: path.join(layout.root, 'runtime-capsule.json'),
    rootCapsuleFile: path.join(layout.root, 'runtime', 'DSH-App.dshpack'),
    rootLicenses: path.join(layout.root, 'licenses'),
  }
}

async function writeJournal(layout, value) {
  await writeJsonAtomic(layout.updateJournal, { schemaVersion: UPDATE_SCHEMA_VERSION, ...value })
}

export async function rollbackPendingAppUpdate(layout, { beforeRestore = async () => {} } = {}) {
  const journal = await readJson(layout.updateJournal, null)
  if (!journal) return { status: 'none' }
  if (journal.schemaVersion !== UPDATE_SCHEMA_VERSION || typeof journal.operationId !== 'string'
    || !/^[A-Za-z0-9._-]{1,100}$/.test(journal.operationId) || ['.', '..'].includes(journal.operationId)) {
    throw new Error('Update recovery journal is invalid.')
  }
  const paths = transactionPaths(layout, journal.operationId)
  if (journal.phase === 'committed') {
    await rm(paths.operationRoot, { recursive: true, force: true })
    await rm(layout.updateJournal, { force: true })
    return { status: 'committed-cleaned', operationId: journal.operationId }
  }
  await beforeRestore(journal)
  if (journal.kind === 'dsh-runtime-capsule') {
    const files = [
      [paths.backupCapsuleManifest, paths.rootCapsuleManifest],
      [paths.backupCapsuleFile, paths.rootCapsuleFile],
    ]
    // Backup moves can be interrupted separately. Keep originals that have not
    // moved yet, and files already restored by an interrupted recovery attempt.
    for (const [backup, current] of files) {
      if (!existsSync(backup) && !existsSync(current)) throw new Error('Update recovery is missing both a runtime file and its backup.')
    }
    for (const [backup, current] of files) {
      if (!existsSync(backup)) continue
      await mkdir(path.dirname(current), { recursive: true })
      await rm(current, { force: true })
      await rename(backup, current)
    }
  } else if (existsSync(paths.backupApp)) {
    await rm(layout.appDir, { recursive: true, force: true })
    await rename(paths.backupApp, layout.appDir)
  }
  const hadLicenses = new Set(Array.isArray(journal.hadLicenses)
    ? journal.hadLicenses
    : journal.hadComponents ? ['COMPONENTS.json'] : [])
  await mkdir(paths.rootLicenses, { recursive: true })
  for (const name of UPDATE_LICENSE_FILES) {
    const rootFile = path.join(paths.rootLicenses, name)
    const backupFile = path.join(paths.backupLicenses, name)
    if (existsSync(backupFile)) {
      await rm(rootFile, { force: true })
      await rename(backupFile, rootFile)
    } else if (!hadLicenses.has(name)) {
      await rm(rootFile, { force: true })
    }
  }
  await rm(paths.operationRoot, { recursive: true, force: true })
  await rm(layout.updateJournal, { force: true })
  return { status: 'rolled-back', operationId: journal.operationId }
}

export async function resetManagedProfileModuleFallback(layout) {
  const fallback = path.join(layout.dshHome, 'profiles', 'node_modules')
  await rm(fallback, { recursive: true, force: true })
  return fallback
}

export async function applyStagedAppUpdate({ layout, stagedRoot, healthCheck, preflight, beforeRollback = async () => {}, onProgress = () => {} }) {
  if (await readJson(layout.updateJournal, null)) throw new Error('A prior update must be recovered before another update can start.')
  const metadata = await readJson(path.join(stagedRoot, 'component.json'), null)
  if (metadata?.schemaVersion !== UPDATE_SCHEMA_VERSION || metadata.kind !== 'dsh-app') throw new Error('Staged update metadata is invalid.')
  const stagedApp = path.join(stagedRoot, 'app')
  const stagedDsh = path.join(stagedApp, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const stagedLicenses = path.join(stagedRoot, 'licenses')
  const stagedComponents = await readJson(path.join(stagedLicenses, 'COMPONENTS.json'), null)
  if (!stagedComponents
    || stagedComponents.portableVersion !== metadata.portableVersion
    || stagedComponents.dshVersion !== metadata.dshVersion
    || (metadata.dshCommit && stagedComponents.dshCommit !== metadata.dshCommit)) {
    throw new Error('Staged component metadata does not agree with its application payload.')
  }
  if (!existsSync(stagedDsh) || UPDATE_LICENSE_FILES.some((name) => !existsSync(path.join(stagedLicenses, name)))) {
    throw new Error('Staged update is incomplete.')
  }
  if (!existsSync(layout.appDir)) throw new Error('The current DSH application is missing.')

  let preflightWarnings = []
  if (typeof preflight === 'function') {
    onProgress({ phase: 'preflighting' })
    const result = await preflight({ layout, stagedRoot, metadata })
    if (Array.isArray(result?.warnings)) preflightWarnings = result.warnings
  }
  onProgress({ phase: 'installing' })

  const { operationId, operationRoot } = operationFromStage(layout, stagedRoot)
  const paths = transactionPaths(layout, operationId)
  const hadLicenses = UPDATE_LICENSE_FILES.filter((name) => existsSync(path.join(paths.rootLicenses, name)))
  await mkdir(path.dirname(paths.backupApp), { recursive: true })
  await mkdir(paths.backupLicenses, { recursive: true })
  await writeJournal(layout, { operationId, phase: 'prepared', hadLicenses })

  try {
    await rename(layout.appDir, paths.backupApp)
    await writeJournal(layout, { operationId, phase: 'app-backed-up', hadLicenses })
    await rename(stagedApp, layout.appDir)
    await mkdir(paths.rootLicenses, { recursive: true })
    for (const name of UPDATE_LICENSE_FILES) {
      const rootFile = path.join(paths.rootLicenses, name)
      if (existsSync(rootFile)) await rename(rootFile, path.join(paths.backupLicenses, name))
      await rename(path.join(stagedLicenses, name), rootFile)
    }
    await resetManagedProfileModuleFallback(layout)
    await writeJournal(layout, { operationId, phase: 'testing', hadLicenses })

    onProgress({ phase: 'validating' })
    const healthy = await healthCheck(metadata)
    if (!healthy) throw new Error('The updated DSH runtime did not pass its health check.')
    await writeJournal(layout, { operationId, phase: 'committed', hadLicenses })
  } catch (error) {
    if (error?.leavePending) throw error
    onProgress({ phase: 'rolling-back' })
    await beforeRollback(error)
    await rollbackPendingAppUpdate(layout)
    onProgress({ phase: 'rollback-complete' })
    throw new Error(`Update failed and was rolled back: ${error?.message ?? error}`, { cause: error })
  }
  let cleanupPending = false
  try {
    await rm(operationRoot, { recursive: true, force: true })
    await rm(layout.updateJournal, { force: true })
  } catch {
    cleanupPending = true
  }
  return { status: 'updated', portableVersion: metadata.portableVersion, dshVersion: metadata.dshVersion, cleanupPending, warnings: preflightWarnings }
}

export async function applyStagedCapsuleUpdate({ layout, stagedRoot, healthCheck, preflight, beforeRollback = async () => {}, onProgress = () => {} }) {
  if (await readJson(layout.updateJournal, null)) throw new Error('A prior update must be recovered before another update can start.')
  if (!layout.capsuleMode) throw new Error('A compact runtime update cannot be applied to an expanded installation.')
  const metadata = await readJson(path.join(stagedRoot, 'component.json'), null)
  if (metadata?.schemaVersion !== UPDATE_SCHEMA_VERSION || metadata.kind !== 'dsh-runtime-capsule') {
    throw new Error('Staged compact runtime metadata is invalid.')
  }
  const stagedManifestFile = path.join(stagedRoot, 'runtime-capsule.json')
  const stagedCapsuleFile = path.join(stagedRoot, 'runtime', 'DSH-App.dshpack')
  const stagedManifest = await readJson(stagedManifestFile, null)
  const stagedLicenses = path.join(stagedRoot, 'licenses')
  const stagedComponents = await readJson(path.join(stagedLicenses, 'COMPONENTS.json'), null)
  if (!stagedManifest || stagedManifest.schemaVersion !== 1
    || stagedManifest.filename !== 'runtime/DSH-App.dshpack'
    || !/^[a-f0-9]{64}$/i.test(String(stagedManifest.sha256 ?? ''))
    || !Number.isSafeInteger(Number(stagedManifest.bytes)) || Number(stagedManifest.bytes) <= 0
    || !Array.isArray(stagedManifest.required) || stagedManifest.required.length === 0) {
    throw new Error('Staged compact runtime manifest is invalid.')
  }
  if (!stagedComponents
    || stagedComponents.portableVersion !== metadata.portableVersion
    || stagedComponents.dshVersion !== metadata.dshVersion
    || stagedComponents.runtimeLayout !== 'capsule-v1'
    || (metadata.dshCommit && stagedComponents.dshCommit !== metadata.dshCommit)) {
    throw new Error('Staged component metadata does not agree with its compact runtime payload.')
  }
  if (!existsSync(stagedCapsuleFile) || UPDATE_LICENSE_FILES.some((name) => !existsSync(path.join(stagedLicenses, name)))) {
    throw new Error('Staged compact runtime update is incomplete.')
  }
  const capsuleDigest = await boundedFileDigest(stagedCapsuleFile, Number(stagedManifest.bytes))
  if (capsuleDigest.bytes !== Number(stagedManifest.bytes)
    || capsuleDigest.sha256 !== stagedManifest.sha256) {
    throw new Error('Staged compact runtime failed integrity verification.')
  }

  let preflightWarnings = []
  if (typeof preflight === 'function') {
    onProgress({ phase: 'preflighting' })
    const result = await preflight({ layout, stagedRoot, metadata })
    if (Array.isArray(result?.warnings)) preflightWarnings = result.warnings
  }
  onProgress({ phase: 'installing' })

  const { operationId, operationRoot } = operationFromStage(layout, stagedRoot)
  const paths = transactionPaths(layout, operationId)
  const hadLicenses = UPDATE_LICENSE_FILES.filter((name) => existsSync(path.join(paths.rootLicenses, name)))
  await mkdir(path.dirname(paths.backupCapsuleManifest), { recursive: true })
  await mkdir(paths.backupLicenses, { recursive: true })
  await writeJournal(layout, { operationId, kind: metadata.kind, phase: 'prepared', hadLicenses })

  try {
    if (existsSync(paths.rootCapsuleManifest)) await rename(paths.rootCapsuleManifest, paths.backupCapsuleManifest)
    if (existsSync(paths.rootCapsuleFile)) await rename(paths.rootCapsuleFile, paths.backupCapsuleFile)
    await writeJournal(layout, { operationId, kind: metadata.kind, phase: 'runtime-backed-up', hadLicenses })
    await mkdir(path.dirname(paths.rootCapsuleFile), { recursive: true })
    await rename(stagedManifestFile, paths.rootCapsuleManifest)
    await rename(stagedCapsuleFile, paths.rootCapsuleFile)
    await mkdir(paths.rootLicenses, { recursive: true })
    for (const name of UPDATE_LICENSE_FILES) {
      const rootFile = path.join(paths.rootLicenses, name)
      if (existsSync(rootFile)) await rename(rootFile, path.join(paths.backupLicenses, name))
      await rename(path.join(stagedLicenses, name), rootFile)
    }
    await writeJournal(layout, { operationId, kind: metadata.kind, phase: 'testing', hadLicenses })
    onProgress({ phase: 'validating' })
    if (!await healthCheck(metadata)) throw new Error('The updated compact DSH runtime did not pass its health check.')
    await writeJournal(layout, { operationId, kind: metadata.kind, phase: 'committed', hadLicenses })
  } catch (error) {
    if (error?.leavePending) throw error
    onProgress({ phase: 'rolling-back' })
    await beforeRollback(error)
    await rollbackPendingAppUpdate(layout)
    onProgress({ phase: 'rollback-complete' })
    throw new Error(`Update failed and was rolled back: ${error?.message ?? error}`, { cause: error })
  }
  let cleanupPending = false
  try {
    await rm(operationRoot, { recursive: true, force: true })
    await rm(layout.updateJournal, { force: true })
  } catch {
    cleanupPending = true
  }
  return { status: 'updated', portableVersion: metadata.portableVersion, dshVersion: metadata.dshVersion, cleanupPending, warnings: preflightWarnings }
}

// Fields of COMPONENTS.json that describe the installed shell rather than the runtime inside the capsule. A core
// qualified on another Portable version must not rewrite them: the shell on disk did not change, and the product update
// check, the fingerprint and the about page all read this file. The default plugin list is one of them: the archives
// sit beside the launcher (default-plugins/), and the launcher checks every entry against its own pinned table.
const SHELL_IDENTITY_KEYS = [
  'portableVersion', 'releaseChannel', 'updaterSchema', 'shellSchema', 'shellFingerprint', 'shellContract',
  'defaultPlugins', 'nodeVersion', 'nodeSha256', 'webView2Package', 'webView2Version', 'webView2Sha256', 'windowsNotificationRuntime',
]

/** Rewrites the staged component metadata so the installed shell keeps its identity while the runtime is replaced. */
export async function adoptInstalledShellIdentity(layout, stagedRoot) {
  const installed = await readJson(path.join(layout.root, 'licenses', 'COMPONENTS.json'), null)
  const componentsFile = path.join(stagedRoot, 'licenses', 'COMPONENTS.json')
  const staged = await readJson(componentsFile, null)
  const metadataFile = path.join(stagedRoot, 'component.json')
  const metadata = await readJson(metadataFile, null)
  if (!installed || !staged || !metadata) throw new Error('Cannot keep the installed shell identity: component metadata is missing.')
  const merged = { ...staged }
  for (const key of SHELL_IDENTITY_KEYS) {
    if (Object.hasOwn(installed, key)) merged[key] = installed[key]
    else delete merged[key]
  }
  await writeJsonAtomic(componentsFile, merged)
  await writeJsonAtomic(metadataFile, { ...metadata, portableVersion: merged.portableVersion })
  return merged
}

export async function installAvailableAppUpdate({
  layout,
  update,
  allowHttp = false,
  healthCheck,
  preflight,
  beforeApply,
  beforeRollback,
  download = downloadVerifiedComponent,
  extract = extractUpdateArchive,
  onProgress = () => {},
  cleanOperationDirectories = cleanStaleUpdateOperationDirectories,
  onCleanupError = (error) => console.warn(`Stale update-operation cleanup failed (${error?.code || error?.name || 'unknown'}).`),
}) {
  if (update?.status !== 'available' || !['dsh-app', 'dsh-runtime-capsule'].includes(update.component?.kind)) {
    throw new Error('No compatible application update is available.')
  }
  if (layout.capsuleMode !== (update.component.kind === 'dsh-runtime-capsule')) {
    throw new Error('The update runtime layout is not compatible with this installation.')
  }
  if (typeof healthCheck !== 'function') throw new Error('Update health check is required.')
  try { await cleanOperationDirectories(layout) }
  catch (error) {
    try { onCleanupError(error) } catch { /* Cleanup diagnostics must not block an update. */ }
  }
  const operationId = randomUUID()
  const operationRoot = path.join(layout.updateDir, operationId)
  const archive = path.join(operationRoot, 'component.zip')
  const stagedRoot = path.join(operationRoot, 'staged')
  await mkdir(operationRoot, { recursive: true })
  try {
    onProgress({ phase: 'preparing' })
    await download({
      urls: withMirrorRoutes(update.component.urls),
      destination: archive,
      bytes: update.component.bytes,
      sha256: update.component.sha256,
      allowHttp,
      onProgress,
    })
    onProgress({ phase: 'verifying' })
    await extract(archive, stagedRoot)
    const metadata = await readJson(path.join(stagedRoot, 'component.json'), null)
    const components = await readJson(path.join(stagedRoot, 'licenses', 'COMPONENTS.json'), null)
    if (metadata?.schemaVersion !== UPDATE_SCHEMA_VERSION || metadata.kind !== update.component.kind) throw new Error('Downloaded update metadata is invalid.')
    if (metadata.portableVersion !== update.latest || metadata.dshVersion !== update.component.dshVersion) throw new Error('Downloaded update version does not match its manifest.')
    const declaredReleaseChannel = update.declaredReleaseChannel ?? update.releaseChannel
    if (metadata.releaseChannel !== declaredReleaseChannel) throw new Error('Downloaded update channel does not match its manifest.')
    if (update.component.dshCommit && metadata.dshCommit !== update.component.dshCommit) throw new Error('Downloaded update commit does not match its manifest.')
    if (!components
      || components.nodeVersion !== update.component.requiredNodeVersion
      || components.releaseChannel !== declaredReleaseChannel
      || components.platform !== update.platform
      || Number(components.updaterSchema) < Number(update.minimumUpdaterSchema)
      || Number(components.shellSchema) < Number(update.requiredShellSchema)) {
      throw new Error('Downloaded component compatibility metadata does not match its manifest.')
    }
    if (update.requiredShellContract != null) {
      const installed = await readInstalledUpdateState(layout)
      if (Number(components.shellContract) !== update.requiredShellContract || installed.shellContract !== update.requiredShellContract) {
        throw new Error('Downloaded component shell contract does not match its manifest or this installation.')
      }
    } else if (update.requiredShellFingerprint && components.shellFingerprint !== update.requiredShellFingerprint) {
      throw new Error('Downloaded component shell fingerprint does not match its manifest.')
    }
    if ((update.updateKind || 'product') === 'product') {
      const installed = await readInstalledUpdateState(layout)
      if (metadata.dshVersion !== installed.dshVersion || components.dshVersion !== installed.dshVersion) {
        throw new Error(productCoreMismatchMessage(installed.dshVersion, metadata.dshVersion))
      }
    }
    if (typeof beforeApply === 'function') await beforeApply({ layout, stagedRoot, metadata })
    if (update.requiredShellContract != null) metadata.portableVersion = (await adoptInstalledShellIdentity(layout, stagedRoot)).portableVersion
    const applied = metadata.kind === 'dsh-runtime-capsule'
      ? await applyStagedCapsuleUpdate({ layout, stagedRoot, healthCheck, preflight, beforeRollback, onProgress })
      : await applyStagedAppUpdate({ layout, stagedRoot, healthCheck, preflight, beforeRollback, onProgress })
    const result = { ...applied, updateKind: update.updateKind || 'product' }
    onProgress({ phase: 'complete', percent: 100, warnings: result.warnings ?? [] })
    return result
  } catch (error) {
    if (!await readJson(layout.updateJournal, null)) await rm(operationRoot, { recursive: true, force: true })
    throw error
  }
}
