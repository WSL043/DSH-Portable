import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, open, opendir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { safeDataTarget } from './data-paths.mjs'

// Below this hashing speed (MB/s of the whole capsule, measured during extraction) the PC is treated as constrained. A fast PC
// hashes at well over 1,000 MB/s; the emulated slow PC (0.6 core) at about 380.
const CONSTRAINED_HASH_MBPS = 600
// NTFS allows 1,023 hard links to one file; stay well below it.
const MAX_LINKS_PER_FILE = 1000
const MAGIC = Buffer.from('DSHPACK1', 'ascii')
const HEADER_BYTES = 12
const READY_FILE = '.dsh-runtime-ready.json'
const HASH_PATTERN = /^[a-f0-9]{64}$/
const INCOMPLETE_CACHE_PATTERN = /^\.([a-f0-9]{64})\.([1-9][0-9]*)\.([0-9]{13})$/
const INCOMPLETE_CACHE_GRACE_MS = 24 * 60 * 60 * 1000

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0')) return null
  const normalized = path.posix.normalize(value)
  if (normalized === '.' || normalized.startsWith('../') || normalized.includes('/../') || path.posix.isAbsolute(normalized)) return null
  if (/^[a-zA-Z]:/.test(normalized)) return null
  return normalized
}

export function portableFolderCacheEnabled(portableRoot, baseStateRoot = null, env = process.env) {
  if (!portableRoot && !baseStateRoot) return false
  try {
    if (portableRoot && existsSync(path.join(portableRoot, 'portable-cache.flag'))) return true
    const effectiveBase = baseStateRoot || env?.DSH_PORTABLE_BASE_STATE_ROOT || portableRoot
    if (!effectiveBase) return false
    const settingsPath = path.join(path.resolve(effectiveBase), 'data', 'launcher-settings.json')
    if (!existsSync(settingsPath)) return false
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
    return parsed?.keepCacheInPortableFolder === true
  } catch {
    return false
  }
}

export function defaultSystemRuntimeCacheParent(env = process.env) {
  const local = env.LOCALAPPDATA || (process.platform === 'win32'
    ? path.join(os.homedir(), 'AppData', 'Local')
    : path.join(os.homedir(), '.cache'))
  return path.join(local, 'DSH-Portable', 'runtime-cache')
}

export function runtimeCacheParent(env = process.env, portableRoot = null, baseStateRoot = null) {
  if (env.DSH_PORTABLE_RUNTIME_CACHE) return path.resolve(env.DSH_PORTABLE_RUNTIME_CACHE)
  // One root for every portable cache keeps a portable folder self-contained; the specific
  // DSH_PORTABLE_RUNTIME_CACHE override still wins.
  const configuredDataRoot = String(env.DSH_PORTABLE_DATA_ROOT ?? '').trim()
  if (configuredDataRoot) {
    if (!path.isAbsolute(configuredDataRoot)) {
      throw new Error('DSH_PORTABLE_DATA_ROOT must be an absolute path.')
    }
    return path.join(path.resolve(configuredDataRoot), 'runtime-cache')
  }
  if ((portableRoot || baseStateRoot) && portableFolderCacheEnabled(portableRoot, baseStateRoot, env)) {
    const effectiveBase = path.resolve(baseStateRoot || env.DSH_PORTABLE_BASE_STATE_ROOT || portableRoot)
    return path.join(effectiveBase, 'data', 'cache', 'runtime-cache')
  }
  return defaultSystemRuntimeCacheParent(env)
}

function runtimeGcLock(cacheParent, hash) {
  return path.join(cacheParent, `${hash}.gc.lock`)
}

function runtimeLeasePrefix(hash) {
  return `${hash}.lease.`
}

export function capsulePaths(root, env = process.env, baseStateRoot = null) {
  const portableRoot = path.resolve(root)
  const manifestFile = path.join(portableRoot, 'runtime-capsule.json')
  if (!existsSync(manifestFile)) {
    return { mode: 'expanded', portableRoot, runtimeRoot: portableRoot, manifestFile }
  }
  return { mode: 'capsule', portableRoot, manifestFile, cacheParent: runtimeCacheParent(env, portableRoot, baseStateRoot) }
}

/**
 * One compact, support-safe line for the launcher's existing lifecycle log.
 * It deliberately distinguishes the one-time materialisation cost from the
 * normal ready-marker path; otherwise a slow first run is indistinguishable
 * from every later startup in a user report.
 */
export function runtimePreparationDiagnostic(result, elapsedMs) {
  const elapsed = Math.max(0, Math.round(Number(elapsedMs) || 0))
  if (result?.mode !== 'capsule') return `expanded-layout elapsed=${elapsed}ms`
  const manifest = result.manifest ?? {}
  const hash = typeof manifest.sha256 === 'string' ? manifest.sha256.slice(0, 12) : 'unknown'
  const files = Number.isSafeInteger(manifest.fileCount) ? manifest.fileCount : 0
  if (result.reused === true) return `reused hash=${hash} files=${files} elapsed=${elapsed}ms`
  const packed = Number.isSafeInteger(manifest.bytes) ? manifest.bytes : 0
  const raw = Number.isSafeInteger(manifest.rawBytes) ? manifest.rawBytes : 0
  return `prepared hash=${hash} files=${files} packed=${packed} raw=${raw} elapsed=${elapsed}ms`
}

async function readManifest(filename) {
  const manifest = JSON.parse(await readFile(filename, 'utf8'))
  if (manifest?.schemaVersion !== 1 || manifest?.format !== 'dshpack-zstd-v1') {
    throw new Error('Unsupported DSH runtime capsule manifest.')
  }
  if (!/^[a-f0-9]{64}$/.test(String(manifest.sha256 || ''))) throw new Error('Runtime capsule manifest has no valid SHA-256.')
  if (!Array.isArray(manifest.required) || manifest.required.length === 0) throw new Error('Runtime capsule manifest has no required-file contract.')
  return manifest
}

async function readyRuntime(target, manifest) {
  let ready
  try {
    ready = JSON.parse(await readFile(path.join(target, READY_FILE), 'utf8'))
  } catch {
    return false
  }
  if (ready?.schemaVersion !== 1 || ready?.sha256 !== manifest.sha256) return false
  for (const relative of manifest.required) {
    const safe = safeRelativePath(relative)
    if (!safe || !existsSync(path.join(target, ...safe.split('/')))) return false
  }
  return true
}

async function waitForReady(target, manifest, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await readyRuntime(target, manifest)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

async function extractPayload(payload, target, expectedCount, progress = () => {}) {
  if (!payload.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Runtime capsule magic is invalid.')
  const headerLength = payload.readUInt32LE(MAGIC.length)
  if (headerLength <= 0 || HEADER_BYTES + headerLength > payload.length) throw new Error('Runtime capsule header is invalid.')
  const header = JSON.parse(payload.subarray(HEADER_BYTES, HEADER_BYTES + headerLength).toString('utf8'))
  if (header?.schemaVersion !== 1 || !Array.isArray(header.files)) throw new Error('Runtime capsule file index is invalid.')
  if (Number.isSafeInteger(expectedCount) && header.files.length !== expectedCount) throw new Error('Runtime capsule file count does not match its manifest.')

  let offset = HEADER_BYTES + headerLength
  const files = []
  const directories = new Set()
  const firstByHash = new Map()
  const verifyStarted = performance.now()
  let verifiedBytes = 0
  for (const entry of header.files) {
    const relative = safeRelativePath(entry?.path)
    const size = Number(entry?.size)
    if (!relative || !Number.isSafeInteger(size) || size < 0 || offset + size > payload.length) {
      throw new Error('Runtime capsule contains an unsafe or truncated entry.')
    }
    const bytes = payload.subarray(offset, offset + size)
    offset += size
    if (entry.sha256 && sha256(bytes) !== entry.sha256) throw new Error(`Runtime capsule entry failed verification: ${relative}`)
    if (entry.sha256) verifiedBytes += size
    const filename = path.join(target, ...relative.split('/'))
    directories.add(path.dirname(filename))
    // Identical contents (a nested dependency copied under dozens of packages) are written once and hard linked.
    let source = null
    if (entry.sha256 && size > 0) {
      const first = firstByHash.get(entry.sha256)
      if (first && first.links < MAX_LINKS_PER_FILE) { source = first.filename; first.links++ }
      else firstByHash.set(entry.sha256, { filename, links: 0 })
    }
    files.push({ filename, bytes, source })
  }
  if (offset !== payload.length) throw new Error('Runtime capsule contains trailing data.')
  // How fast this PC just hashed the whole capsule says how it will cope with thousands of tiny file writes (see below).
  const hashMBps = verifiedBytes > 0 ? Math.round(verifiedBytes / 1048576 / Math.max(0.001, (performance.now() - verifyStarted) / 1000)) : 0
  // DSH_PORTABLE_EXTRACT_MODE=sync|parallel forces a mode for diagnostics and tests; anything else decides by speed.
  const forcedMode = process.env.DSH_PORTABLE_EXTRACT_MODE
  const constrained = forcedMode === 'sync' ? true : forcedMode === 'parallel' ? false : hashMBps > 0 && hashMBps < CONSTRAINED_HASH_MBPS
  const linkCount = files.reduce((count, item) => count + (item.source ? 1 : 0), 0)
  progress('extract-index-verified', { files: files.length, directories: directories.size, links: linkCount, hashMBps, writeMode: constrained ? 'sync' : 'parallel' })
  // The extraction root is new. Create each ancestor once, parent levels first,
  // instead of repeatedly walking the same ancestor chain with recursive mkdir.
  const levels = new Map()
  const unique = new Set()
  for (const leaf of directories) {
    for (let directory = leaf; directory !== target; directory = path.dirname(directory)) {
      if (unique.has(directory)) break
      unique.add(directory)
      const depth = path.relative(target, directory).split(path.sep).length
      if (!levels.has(depth)) levels.set(depth, [])
      levels.get(depth).push(directory)
    }
  }
  if (constrained) return extractSynchronously(levels, unique.size, files, progress)
  let preparedDirectories = 0
  let lastDirectoryReport = performance.now()
  progress('extract-directories-progress', { completed: 0, total: unique.size })
  for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
    for (let index = 0; index < level.length; index += 64) {
      await Promise.all(level.slice(index, index + 64).map(directory => mkdir(directory)))
      preparedDirectories += Math.min(64, level.length - index)
      if (performance.now() - lastDirectoryReport >= 500 || preparedDirectories === unique.size) {
        progress('extract-directories-progress', { completed: preparedDirectories, total: unique.size })
        lastDirectoryReport = performance.now()
      }
    }
  }
  progress('extract-directories-ready')
  // Keep a bounded queue busy instead of waiting for the slowest write in each
  // batch. Drain in-flight writes before propagating errors and deleting staging.
  const writes = files.filter(item => !item.source)
  const links = files.filter(item => item.source)
  let next = 0
  let completed = 0
  let failure
  let lastFileReport = performance.now()
  await Promise.all(Array.from({ length: Math.min(32, writes.length) }, async () => {
    while (!failure && next < writes.length) {
      const { filename, bytes } = writes[next++]
      try { await writeFile(filename, bytes) } catch (error) { failure ??= error; return }
      completed++
      if (performance.now() - lastFileReport >= 500 || completed === files.length) {
        progress('extract-files-progress', { completed, total: files.length })
        lastFileReport = performance.now()
      }
    }
  }))
  if (failure) throw failure
  // Links come after every first copy exists. A link is a metadata call, so a plain loop in short slices is enough.
  let sliceStart = performance.now()
  for (const item of links) {
    placeLink(item)
    completed++
    if (performance.now() - lastFileReport >= 500 || completed === files.length) {
      progress('extract-files-progress', { completed, total: files.length })
      lastFileReport = performance.now()
    }
    if (performance.now() - sliceStart >= 40) { await new Promise(resolve => setImmediate(resolve)); sliceStart = performance.now() }
  }
}

// Hard link a duplicate to its first copy; where links are unavailable (FAT/exFAT volumes, restricted file systems) write it.
function placeLink(item) {
  try {
    linkSync(item.source, item.filename)
  } catch {
    writeFileSync(item.filename, item.bytes)
  }
}

// Extraction is a long run of tiny filesystem calls. On a slow or busy CPU the per-call cost of the promise API (thread-pool
// round trips, many threads competing for little CPU) is larger than the call itself: on an emulated slow PC (0.6 of one
// core) the 9,446 files took about 7.5 s through the 32-wide async queue and about 3.5 s with plain synchronous calls, while
// a fast PC needs the same 2.5 s either way. So when hashing ran slowly, write synchronously, in short slices that hand
// control back to the event loop, which keeps the startup progress lines flowing to the native loading screen.
async function extractSynchronously(levels, directoryCount, files, progress) {
  const SLICE_MS = 40
  const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve))
  let sliceStart = performance.now()
  let preparedDirectories = 0
  let lastReport = performance.now()
  progress('extract-directories-progress', { completed: 0, total: directoryCount })
  for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
    for (const directory of level) {
      mkdirSync(directory)
      preparedDirectories += 1
      if (performance.now() - lastReport >= 500 || preparedDirectories === directoryCount) {
        progress('extract-directories-progress', { completed: preparedDirectories, total: directoryCount })
        lastReport = performance.now()
      }
      if (performance.now() - sliceStart >= SLICE_MS) { await yieldToEventLoop(); sliceStart = performance.now() }
    }
  }
  progress('extract-directories-ready')
  let completed = 0
  lastReport = performance.now()
  // Every first copy before any link to it.
  for (const item of [...files.filter(entry => !entry.source), ...files.filter(entry => entry.source)]) {
    if (item.source) placeLink(item)
    else writeFileSync(item.filename, item.bytes)
    completed++
    if (performance.now() - lastReport >= 500 || completed === files.length) {
      progress('extract-files-progress', { completed, total: files.length })
      lastReport = performance.now()
    }
    if (performance.now() - sliceStart >= SLICE_MS) { await yieldToEventLoop(); sliceStart = performance.now() }
  }
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    // EPERM means the process exists but this user cannot signal it. Failing
    // closed avoids deleting another live preparer's lock.
    return true
  }
}

async function waitForMissing(filename, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (existsSync(filename) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  return !existsSync(filename)
}

async function readLock(filename) {
  try {
    const text = (await readFile(filename, 'utf8')).trim()
    if (/^\d+$/.test(text)) return { pid: Number(text), legacy: true }
    const value = JSON.parse(text)
    return {
      pid: Number(value?.pid),
      token: typeof value?.token === 'string' ? value.token : '',
      schemaVersion: Number(value?.schemaVersion),
    }
  } catch {
    return null
  }
}

async function reclaimCrashedLock(filename) {
  const prior = await readLock(filename)
  if (!prior || processExists(prior.pid)) return false
  // Re-read immediately before removal. A different preparer may have replaced
  // the file between the first read and the liveness check.
  const current = await readLock(filename)
  if (!current || current.pid !== prior.pid || current.token !== prior.token) return false
  await rm(filename, { force: true })
  return true
}

async function createProcessRecord(filename, token, ownerPid = process.pid) {
  const handle = await open(filename, 'wx')
  try {
    await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, pid: ownerPid, token, startedAt: new Date().toISOString() })}\n`, 'utf8')
    return handle
  } catch (error) {
    // Only an exclusively created record is ours to remove. In particular, an
    // EEXIST from open above must never remove another process's lock.
    await handle.close().catch(() => {})
    await rm(filename, { force: true }).catch(() => {})
    throw error
  }
}

async function acquireLock(filename) {
  await mkdir(path.dirname(filename), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const token = randomUUID()
      const handle = await createProcessRecord(filename, token)
      return async () => {
        await handle.close().catch(() => {})
        const owned = await readLock(filename)
        if (owned?.pid === process.pid && owned?.token === token) await rm(filename, { force: true }).catch(() => {})
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (attempt === 0 && await reclaimCrashedLock(filename)) continue
      return null
    }
  }
  return null
}

export async function acquireRuntimeLease(runtimeRoot, options = {}) {
  const ownerPid = options.ownerPid ?? process.pid
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !processExists(ownerPid)) throw new Error('Runtime lease owner is not alive.')
  const target = path.resolve(runtimeRoot)
  const hash = path.basename(target)
  const cacheParent = path.dirname(target)
  if (!HASH_PATTERN.test(hash)) return async () => {}

  await mkdir(cacheParent, { recursive: true })
  const gcLock = runtimeGcLock(cacheParent, hash)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!await waitForMissing(gcLock, options.waitMs)) throw new Error('The DSH runtime cache is currently being maintained.')
    const token = randomUUID()
    const leaseFile = path.join(cacheParent, `${runtimeLeasePrefix(hash)}${ownerPid}.${token}.json`)
    const handle = await createProcessRecord(leaseFile, token, ownerPid)
    await handle.close()
    if (existsSync(gcLock)) {
      await rm(leaseFile, { force: true }).catch(() => {})
      continue
    }
    const release = async () => {
      const owned = await readLock(leaseFile)
      if (owned?.pid === ownerPid && owned?.token === token) await rm(leaseFile, { force: true }).catch(() => {})
    }
    release.filename = leaseFile
    return release
  }
  throw new Error('The DSH runtime cache changed while it was being opened.')
}

async function activeRuntimeLeases(cacheParent, hash, { reclaimStale = false } = {}) {
  let names = []
  try { names = await readdir(cacheParent) } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const active = []
  for (const name of names.filter((value) => value.startsWith(runtimeLeasePrefix(hash)) && value.endsWith('.json'))) {
    const filename = path.join(cacheParent, name)
    const lease = await readLock(filename)
    // A killed writer may leave empty JSON; our own UUID filename still records
    // its PID. Unknown filenames remain protected rather than guessed away.
    const namedOwner = /^([1-9][0-9]*)\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/.exec(name.slice(runtimeLeasePrefix(hash).length))
    const pid = lease?.pid ?? (namedOwner ? Number(namedOwner[1]) : null)
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      // An unreadable lease is not evidence that its owner has exited.
      if (existsSync(filename)) active.push({ filename, pid: null, uncertain: true })
    } else if (processExists(pid)) active.push({ filename, pid })
    else if (reclaimStale) await rm(filename, { force: true }).catch(() => {})
  }
  return active
}

async function directoryFootprint(root, checkpoint = () => {}) {
  let bytes = 0
  let files = 0
  let batch = []
  const flush = async () => {
    checkpoint()
    const sizes = await Promise.all(batch.map(async filename => (await stat(filename)).size))
    bytes += sizes.reduce((total, size) => total + size, 0)
    files += sizes.length
    batch = []
  }
  checkpoint()
  for await (const entry of await opendir(root)) {
    checkpoint(1)
    const filename = path.join(root, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isFile()) {
      batch.push(filename)
      if (batch.length === 32) await flush()
    } else if (entry.isDirectory()) {
      // Flush before descending so pending file work never multiplies by depth.
      await flush()
      const nested = await directoryFootprint(filename, checkpoint)
      bytes += nested.bytes
      files += nested.files
    }
  }
  await flush()
  return { bytes, files }
}

export async function commitRuntimeDirectory(temporary, target, options = {}) {
  const renameImpl = options.renameImpl ?? rename
  const sleepImpl = options.sleepImpl ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  const platform = options.platform ?? process.platform
  const retryDelays = [100, 250, 500, 1000]
  const retryableCodes = new Set(['EPERM', 'EBUSY', 'EACCES'])

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      return await renameImpl(temporary, target)
    } catch (error) {
      if (platform !== 'win32' || !retryableCodes.has(error?.code) || attempt >= retryDelays.length) throw error
      options.onRetry?.({ attempt: attempt + 1, delayMs: retryDelays[attempt], code: error.code })
      await sleepImpl(retryDelays[attempt])
    }
  }
}

export async function runtimeCacheStatus(root, options = {}) {
  const paths = capsulePaths(root, options.env, options.baseStateRoot)
  if (paths.mode === 'expanded') return { mode: 'expanded', caches: [], bytes: 0, files: 0, complete: true, errors: [] }
  const manifest = await readManifest(paths.manifestFile)
  let names = []
  try { names = await readdir(paths.cacheParent, { withFileTypes: true }) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const caches = []
  const errors = []
  for (const entry of names) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const incomplete = INCOMPLETE_CACHE_PATTERN.exec(entry.name)
    if (!incomplete && !HASH_PATTERN.test(entry.name)) continue
    const hash = incomplete ? incomplete[1] : entry.name
    const target = path.join(paths.cacheParent, entry.name)
    try {
      const footprint = await directoryFootprint(target)
      const leases = await activeRuntimeLeases(paths.cacheParent, hash)
      caches.push({ hash, current: !incomplete && hash === manifest.sha256,
        active: incomplete ? processExists(Number(incomplete[2])) : leases.length > 0,
        ...(incomplete ? { incomplete: true, directory: entry.name } : {}),
        ...(leases.some(lease => lease.uncertain) ? { uncertainLease: true } : {}), ...footprint })
    } catch (error) {
      if (error?.code === 'ENOENT' && !existsSync(target)) continue
      errors.push({ directory: entry.name, code: error?.code || 'unknown' })
    }
  }
  return {
    mode: 'capsule',
    cacheParent: paths.cacheParent,
    currentHash: manifest.sha256,
    caches,
    bytes: caches.reduce((sum, item) => sum + item.bytes, 0),
    files: caches.reduce((sum, item) => sum + item.files, 0),
    complete: errors.length === 0,
    errors,
  }
}

export async function cleanUnusedRuntimeCaches(root, options = {}) {
  const deadline = Date.now() + (options.budgetMs ?? Infinity)
  let inspected = 0
  let interruption = null
  const checkpoint = (entries = 0) => {
    inspected += entries
    const reason = options.signal?.aborted ? 'cancelled'
      : Date.now() >= deadline || inspected > (options.maxEntries ?? Infinity) ? 'budget-exhausted' : null
    if (reason) throw Object.assign(new Error('Runtime maintenance paused.'), { maintenanceReason: reason })
  }
  const paths = capsulePaths(root, options.env, options.baseStateRoot)
  if (paths.mode !== 'capsule') return { mode: 'expanded', caches: [], removed: [], retained: [] }
  const manifest = await readManifest(paths.manifestFile)
  let names = []
  try { names = await readdir(paths.cacheParent, { withFileTypes: true }) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const removed = []
  const retained = []
  for (const entry of names) {
    try { checkpoint(1) } catch (error) { interruption = error.maintenanceReason; break }
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const incomplete = INCOMPLETE_CACHE_PATTERN.exec(entry.name)
    if (!incomplete && !HASH_PATTERN.test(entry.name)) continue
    const hash = incomplete ? incomplete[1] : entry.name
    const identity = incomplete ? { hash, directory: entry.name, incomplete: true } : { hash }
    if (incomplete && (Date.now() - Number(incomplete[3]) < INCOMPLETE_CACHE_GRACE_MS
        || !Number.isSafeInteger(Number(incomplete[2])) || processExists(Number(incomplete[2])))) {
      retained.push({ ...identity, reason: 'incomplete-recent-or-active' })
      continue
    }
    if (!incomplete && hash === manifest.sha256 && !options.cleanCurrentHash) {
      await activeRuntimeLeases(paths.cacheParent, hash, { reclaimStale: true })
      retained.push({ ...identity, reason: 'current' })
      continue
    }
    const gcLock = runtimeGcLock(paths.cacheParent, hash)
    let release
    let releasePreparation
    try {
      release = await acquireLock(gcLock)
      if (!release) {
        retained.push({ ...identity, reason: 'busy' })
        continue
      }
      // A preparer can have passed the GC check before we acquired its lock.
      // Serialize against its commit, not only against consumers' leases.
      releasePreparation = await acquireLock(path.join(paths.cacheParent, `${hash}.lock`))
      if (!releasePreparation) {
        retained.push({ ...identity, reason: 'preparing' })
        continue
      }
      if ((!incomplete && (await activeRuntimeLeases(paths.cacheParent, hash, { reclaimStale: true })).length > 0)
          || (incomplete && processExists(Number(incomplete[2])))) {
        retained.push({ ...identity, reason: 'active' })
        continue
      }
      const target = path.join(paths.cacheParent, entry.name)
      if (path.dirname(target) !== path.resolve(paths.cacheParent)
          || (!HASH_PATTERN.test(path.basename(target)) && !INCOMPLETE_CACHE_PATTERN.test(path.basename(target)))) {
        throw new Error('Refusing to clean an unsafe runtime cache path.')
      }
      if (options.acceptTarget && !await options.acceptTarget(target, identity)) {
        retained.push({ ...identity, reason: 'unknown-owner' })
        continue
      }
      // Background reclamation does not need a full size walk before deletion.
      // Otherwise a large old runtime can exhaust every pass's scan budget and
      // never be reclaimed. Explicit/manual calls retain exact measurement.
      const footprint = options.measure === false ? { files: null, bytes: null }
        : await directoryFootprint(target, checkpoint)
      checkpoint()
      await rm(target, { recursive: true, force: true })
      removed.push({ ...identity, ...footprint })
    } catch (error) {
      if (error.maintenanceReason) {
        interruption = error.maintenanceReason
        retained.push({ ...identity, reason: interruption })
        break
      }
      if (error?.code === 'ENOENT' && !existsSync(path.join(paths.cacheParent, entry.name))) continue
      retained.push({ ...identity, reason: 'cleanup-failed', code: error?.code || 'unknown' })
    } finally {
      try { await releasePreparation?.() } finally { await release?.() }
    }
  }
  return { mode: 'capsule', cacheParent: paths.cacheParent, currentHash: manifest.sha256, removed, retained,
    ...(interruption ? { limited: interruption === 'budget-exhausted', cancelled: interruption === 'cancelled' } : {}) }
}

export async function ensureRuntimeCapsule(root, options = {}) {
  const progress = (phase, fields = {}) => { try { options.onProgress?.(phase, fields) } catch { /* diagnostics cannot break preparation */ } }
  progress('cache-inspect')
  const paths = capsulePaths(root, options.env, options.baseStateRoot)
  if (paths.mode === 'expanded') return { mode: 'expanded', runtimeRoot: paths.runtimeRoot, reused: true }

  const manifest = await readManifest(paths.manifestFile)
  if (manifest.platform && manifest.platform !== process.platform) throw new Error('Runtime capsule does not match this operating system.')
  if (manifest.arch && manifest.arch !== process.arch) throw new Error('Runtime capsule does not match this CPU architecture.')
  const capsuleFile = path.join(paths.portableRoot, manifest.filename)
  const target = path.join(paths.cacheParent, manifest.sha256)
  // Full ZIPs can carry the verified tree so their first launch only opens it.
  // An explicit cache selection keeps its existing isolation semantics.
  if (!(options.env ?? process.env).DSH_PORTABLE_RUNTIME_CACHE) {
    const packagedRoot = path.join(paths.portableRoot, 'runtime', 'prepared', manifest.sha256)
    try {
      const marker = await safeDataTarget(paths.portableRoot, `runtime/prepared/${manifest.sha256}/${READY_FILE}`, { createParents: false })
      if (marker && await readyRuntime(packagedRoot, manifest)) {
        // Read-only distributions use the ordinary writable cache instead.
        const release = await acquireRuntimeLease(packagedRoot)
        await release()
        return { mode: 'capsule', runtimeRoot: packagedRoot, reused: true, manifest, packaged: true }
      }
    } catch { /* Missing, redirected or unwritable packaged trees fall back to the cache. */ }
  }
  if (await readyRuntime(target, manifest)) return { mode: 'capsule', runtimeRoot: target, reused: true, manifest }

  if (!await waitForMissing(runtimeGcLock(paths.cacheParent, manifest.sha256), options.waitMs)) {
    throw new Error('The DSH runtime cache is currently being maintained.')
  }

  progress('cache-lock-acquire')
  const lockFile = path.join(paths.cacheParent, `${manifest.sha256}.lock`)
  const release = await acquireLock(lockFile)
  if (!release) {
    if (await waitForReady(target, manifest, options.waitMs)) return { mode: 'capsule', runtimeRoot: target, reused: true, manifest }
    throw new Error('Another DSH-Portable instance is still preparing this runtime capsule.')
  }

  const temporary = path.join(paths.cacheParent, `.${manifest.sha256}.${process.pid}.${Date.now()}`)
  try {
    if (await readyRuntime(target, manifest)) return { mode: 'capsule', runtimeRoot: target, reused: true, manifest }
    progress('capsule-read')
    const compressed = await readFile(capsuleFile)
    if (compressed.length !== manifest.bytes || sha256(compressed) !== manifest.sha256) {
      throw new Error('Runtime capsule failed SHA-256 verification.')
    }
    await rm(temporary, { recursive: true, force: true })
    await mkdir(temporary, { recursive: true })
    progress('capsule-verified')
    const payload = zstdDecompressSync(compressed)
    progress('capsule-decompressed')
    await extractPayload(payload, temporary, manifest.fileCount, progress)
    for (const relative of manifest.required) {
      const safe = safeRelativePath(relative)
      if (!safe || !existsSync(path.join(temporary, ...safe.split('/')))) throw new Error(`Runtime capsule is incomplete: ${relative}`)
    }
    await writeFile(path.join(temporary, READY_FILE), `${JSON.stringify({ schemaVersion: 1, sha256: manifest.sha256 })}\n`, 'utf8')
    if (existsSync(target)) await rm(target, { recursive: true, force: true })
    progress('cache-commit')
    await commitRuntimeDirectory(temporary, target, options)
    progress('cache-committed')
    return { mode: 'capsule', runtimeRoot: target, reused: false, manifest }
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
    await release()
  }
}


export async function resolveControlRuntimeRoot(root, state, env = process.env, baseStateRoot = null) {
  if (!Number.isSafeInteger(state?.pid) || state.pid <= 0) throw new Error('Cannot identify a runtime without a valid process ID.')
  if (typeof state?.runtimeRoot === 'string' && path.isAbsolute(state.runtimeRoot)) return path.resolve(state.runtimeRoot)
  // Older process records did not retain the runtime path. Their existing lease
  // identifies it without opening a new lease or touching the capsule contents.
  const effectiveBaseStateRoot = baseStateRoot || env?.DSH_PORTABLE_BASE_STATE_ROOT || root
  const configuredParent = runtimeCacheParent(env, root, effectiveBaseStateRoot)
  let parent
  let names = []
  try {
    // The configured root is the user's trust anchor; canonicalize its alias once.
    parent = await realpath(configuredParent)
    if (!(await stat(parent)).isDirectory()) throw new Error('Runtime cache root is not a directory.')
    names = await readdir(parent)
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error
  }
  const pattern = new RegExp(`^([a-f0-9]{64})\\.lease\\.${Number(state.pid)}\\.([a-f0-9-]{36})\\.json$`)
  const roots = new Set()
  for (const name of names) {
    const match = pattern.exec(name)
    if (!match) continue
    try {
      const leaseFile = await safeDataTarget(parent, name, { createParents: false })
      if (!leaseFile) continue
      const record = JSON.parse(await readFile(leaseFile, 'utf8'))
      if (record.schemaVersion === 1 && record.pid === state.pid && record.token === match[2]) roots.add(path.join(configuredParent, match[1]))
    } catch { /* an unreadable or half-written record is not proof of ownership */ }
  }
  if (roots.size === 1) return [...roots][0]
  if (roots.size > 1) throw new Error('Cannot identify the running runtime unambiguously; process state was preserved.')
  const location = capsulePaths(root, env, effectiveBaseStateRoot)
  if (location.mode === 'capsule') {
    const manifest = await readManifest(location.manifestFile)
    return path.join(location.cacheParent, manifest.sha256)
  }
  if (!existsSync(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) {
    throw new Error('Cannot identify the running runtime; process state was preserved.')
  }
  return path.resolve(root)
}
