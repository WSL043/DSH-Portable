import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdCompress, zstdDecompressSync } from 'node:zlib'

const PACK_MAGIC = 'DSHSMALL'
const PACK_PREFIX = 'startup-modules-'
const PROFILE_INDEX_PREFIX = 'profile-index-'
const IS_WINDOWS = process.platform === 'win32'

function isEmptyAttributes(attributes) {
  if (!attributes) return true
  for (const key in attributes) {
    if (Object.hasOwn(attributes, key)) return false
  }
  return true
}

function isOnlyJsonAttribute(attributes) {
  if (!attributes || attributes.type !== 'json') return false
  for (const key in attributes) {
    if (Object.hasOwn(attributes, key) && key !== 'type') return false
  }
  return true
}

function hasStandardAttributes(attributes, format) {
  return format === 'json' ? isOnlyJsonAttribute(attributes) : isEmptyAttributes(attributes)
}

function conditionsKey(conditions) {
  return Array.isArray(conditions) && conditions.length > 0 ? conditions.join(',') : ''
}

function attributesKey(attributes) {
  if (isEmptyAttributes(attributes)) return ''
  if (isOnlyJsonAttribute(attributes)) return 'json'
  return JSON.stringify(attributes)
}

function statStamp(filename) {
  try {
    const info = statSync(filename)
    return `${info.size}:${Math.trunc(info.mtimeMs)}`
  } catch {
    return 'missing'
  }
}

function recordNestedOwner(entryPath, nestedOwners) {
  const prefix = 'app/node_modules/'
  if (!entryPath.startsWith(prefix)) return
  const rest = entryPath.slice(prefix.length)
  const firstSlash = rest.indexOf('/')
  if (firstSlash === -1) return
  let pkgEnd = firstSlash
  if (rest.startsWith('@')) {
    const secondSlash = rest.indexOf('/', firstSlash + 1)
    if (secondSlash === -1) return
    pkgEnd = secondSlash
  }
  if (rest.indexOf('/node_modules/', pkgEnd) !== -1) {
    nestedOwners.add(rest.slice(0, pkgEnd))
  }
}

function preindexProfileNodeModules(capsuleSha, env, options) {
  const started = performance.now()
  const profileName = typeof options.profile === 'string' && options.profile ? options.profile : 'web'
  const stateRoot = options.stateRoot || env.DSH_PORTABLE_STATE_ROOT || null
  const dshHome = env.DSH_HOME
    ? path.resolve(env.DSH_HOME)
    : stateRoot
      ? path.join(path.resolve(stateRoot), 'data', 'dsh-home')
      : null
  if (!dshHome) {
    return {
      profileReady: false,
      profilePackages: 0,
      profileStateKey: 'none',
      profileIndexMs: 0,
      profileIndexReused: false,
    }
  }
  const profileDir = path.join(dshHome, 'profiles', profileName)
  const modulesDir = path.join(profileDir, 'node_modules')
  const manifestStamp = statStamp(path.join(profileDir, 'package.json'))
  const lockStamp = statStamp(path.join(profileDir, 'pnpm-lock.yaml'))
  const modulesStamp = statStamp(path.join(modulesDir, '.modules.yaml'))

  const packageNames = []
  let profileReady = false
  try {
    const entries = readdirSync(modulesDir, { withFileTypes: true })
    profileReady = true
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('@')) {
        try {
          const scopedEntries = readdirSync(path.join(modulesDir, entry.name), { withFileTypes: true })
          for (const scoped of scopedEntries) {
            if (!scoped.name.startsWith('.') && (scoped.isDirectory() || scoped.isSymbolicLink())) {
              packageNames.push(`${entry.name}/${scoped.name}`)
            }
          }
        } catch {}
      } else {
        packageNames.push(entry.name)
      }
    }
  } catch {
    profileReady = false
  }
  packageNames.sort()
  const profileStateKey = createHash('sha256')
    .update(JSON.stringify({ capsuleSha, profileName, manifestStamp, lockStamp, modulesStamp, packageNames }))
    .digest('hex')
    .slice(0, 16)

  let profileIndexReused = false
  const cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : null
  const markerFile = cacheDir ? path.join(cacheDir, `${PROFILE_INDEX_PREFIX}${capsuleSha}-${profileName}.json`) : null
  if (markerFile) {
    try {
      const existing = JSON.parse(readFileSync(markerFile, 'utf8'))
      if (existing?.schema === 1 && existing.capsuleSha256 === capsuleSha && existing.profileStateKey === profileStateKey) {
        profileIndexReused = true
      }
    } catch {}
    if (!profileIndexReused && (profileReady || manifestStamp !== 'missing')) {
      try {
        mkdirSync(cacheDir, { recursive: true })
        const temporary = `${markerFile}.${process.pid}.tmp`
        writeFileSync(temporary, JSON.stringify({
          schema: 1,
          capsuleSha256: capsuleSha,
          profile: profileName,
          profileStateKey,
          profilePackages: packageNames.length,
          profileReady,
        }))
        renameSync(temporary, markerFile)
      } catch {}
    }
  }
  return {
    profileReady,
    profilePackages: packageNames.length,
    profileStateKey,
    profileIndexMs: Math.round(performance.now() - started),
    profileIndexReused,
  }
}

// The hash-addressed runtime is immutable. Serve the modules a start actually loads from memory instead of the disk:
// weak disks and antivirus scanners make hundreds of small reads slow.
//
// Two sources, cheapest first:
//  1. A learned pack in the user's cache directory: just the ~900 modules a real start loaded (about 2 MB packed).
//     Preparing it takes a few milliseconds.
//  2. The shipped capsule, used when no pack exists yet (first start after an install or core update): it is hashed
//     and fully inflated (about half a second), and the modules that were loaded are written out as the pack for the
//     next start.
// Both only ever serve bytes that came out of the integrity-checked capsule; mutable profile plugins and user files
// are never cached, and a module missing from the pack simply loads from disk.
export function startSourceCache(portableRoot, runtimeRoot, env = process.env, options = {}) {
  const started = performance.now()
  const sources = new Map()
  const sourcesLower = IS_WINDOWS ? new Map() : null
  const sourcesByUrl = new Map()
  const parentInfoCache = new Map()
  const resolveCache = new Map()
  const relativeResolveCache = new Map()
  const nestedOwners = new Set()
  const result = {
    status: 'skipped',
    files: 0,
    bytes: 0,
    hits: 0,
    servedBytes: 0,
    prepareMs: 0,
    resolveCalls: 0,
    resolveCacheHits: 0,
    resolveHookMs: 0,
    loadCalls: 0,
    loadHookMs: 0,
    profileReady: false,
    profilePackages: 0,
    profileStateKey: 'none',
    profileIndexMs: 0,
    profileIndexReused: false,
  }
  let resolveHookAccMs = 0
  let loadHookAccMs = 0
  let hook
  let learn = null
  const onModuleMilestone = typeof options.onModuleMilestone === 'function' ? options.onModuleMilestone : null
  const finish = () => {
    hook?.deregister(); hook = undefined
    if (learn) { try { learn() } catch { /* the pack is an optimisation only */ } learn = null }
    sources.clear()
    sourcesLower?.clear()
    sourcesByUrl.clear()
    parentInfoCache.clear()
    resolveCache.clear()
    relativeResolveCache.clear()
    nestedOwners.clear()
    result.resolveHookMs = Math.round(resolveHookAccMs)
    result.loadHookMs = Math.round(loadHookAccMs)
    return { ...result }
  }
  if (env.DSH_PORTABLE_STARTUP_SOURCE_CACHE === '0' || !runtimeRoot) return { result, finish }
  try {
    const manifest = JSON.parse(readFileSync(path.join(portableRoot, 'runtime-capsule.json'), 'utf8'))
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256) || path.basename(runtimeRoot) !== manifest.sha256) return { result, finish }
    // Node resolves module URLs through directory aliases (notably /var on macOS). Resolve the root once, rather than
    // doing filesystem IO per module.
    const resolvedRoot = path.resolve(runtimeRoot)
    const canonicalRoot = realpathSync(runtimeRoot)
    const rootAliasActive = resolvedRoot !== canonicalRoot
    const resolvedPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
    const canonicalPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`
    const appModulesPrefix = path.join(canonicalRoot, 'app', 'node_modules') + path.sep
    const appModulesPrefixLower = IS_WINDOWS ? appModulesPrefix.toLowerCase() : ''

    const normalizeFilename = filename => {
      if (rootAliasActive && filename.startsWith(resolvedPrefix)) {
        return `${canonicalPrefix}${filename.slice(resolvedPrefix.length)}`
      }
      return filename
    }
    const toCanonicalFilename = entryPath => (
      IS_WINDOWS
        ? `${canonicalPrefix}${entryPath.replaceAll('/', '\\')}`
        : `${canonicalPrefix}${entryPath}`
    )
    const entryFileUrl = range => {
      if (!range.fileUrl) {
        range.fileUrl = pathToFileURL(range.filename).href
        sourcesByUrl.set(range.fileUrl, range)
      }
      return range.fileUrl
    }
    const indexSource = (filename, entry) => {
      sources.set(filename, entry)
      if (sourcesLower) sourcesLower.set(filename.toLowerCase(), entry)
    }
    const lookupSource = filename => {
      const normalized = normalizeFilename(filename)
      return sources.get(normalized) ?? (sourcesLower ? sourcesLower.get(normalized.toLowerCase()) : undefined)
    }

    const cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : null
    const packFile = cacheDir ? path.join(cacheDir, `${PACK_PREFIX}${manifest.sha256}.pack`) : null
    let payload
    let fromPack = false
    const loaded = new Set()
    const sourceRanges = []

    const pack = packFile ? readPack(packFile, manifest.sha256) : null
    // A newly extracted runtime is already hot in the filesystem cache. Avoid
    // inflating the whole capsule again before the first workspace can open.
    if (!pack && env.DSH_PORTABLE_RUNTIME_FRESH === '1' && env.DSH_PORTABLE_STARTUP_SOURCE_CACHE !== '1') {
      result.reason = 'fresh-runtime'
      return { result, finish }
    }
    if (pack) {
      payload = pack.payload
      fromPack = true
      for (const entry of pack.entries) {
        recordNestedOwner(entry.path, nestedOwners)
        const filename = toCanonicalFilename(entry.path)
        indexSource(filename, { filename, offset: entry.offset, end: entry.end, format: entry.format })
        result.files++
        result.bytes += entry.end - entry.offset
      }
    } else {
      const compressed = readFileSync(path.join(portableRoot, 'runtime', 'DSH-App.dshpack'))
      if (compressed.length !== manifest.bytes || createHash('sha256').update(compressed).digest('hex') !== manifest.sha256)
        throw new Error('capsule-integrity')
      payload = zstdDecompressSync(compressed)
      if (payload.subarray(0, 8).toString('ascii') !== 'DSHPACK1') throw new Error('capsule-format')
      const headerLength = payload.readUInt32LE(8)
      const header = JSON.parse(payload.subarray(12, 12 + headerLength).toString('utf8'))
      const scopes = new Map()
      let offset = 12 + headerLength
      for (const entry of header.files) {
        const end = offset + entry.size
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || end > payload.length) throw new Error('capsule-entry')
        if (entry.path.endsWith('/package.json')) {
          try { scopes.set(path.posix.dirname(entry.path), JSON.parse(payload.toString('utf8', offset, end)).type ?? 'commonjs') } catch { scopes.set(path.posix.dirname(entry.path), null) }
        }
        if (entry.path.startsWith('app/node_modules/') && /\.(?:mjs|cjs|js|json)$/.test(entry.path)
          && !entry.path.split('/').some(part => part === '..' || part === '.')) {
          recordNestedOwner(entry.path, nestedOwners)
          const filename = toCanonicalFilename(entry.path)
          // Index byte ranges, then decode only modules actually requested. Eager decoding also loads unused
          // package-manager/tooling sources into V8.
          indexSource(filename, { filename, offset, end })
          sourceRanges.push({ path: entry.path, filename, offset, end })
          result.files++
          result.bytes += entry.size
        }
        offset = end
      }
      for (const entry of sourceRanges) {
        if (!entry.path.endsWith('.js')) continue
        for (let directory = path.posix.dirname(entry.path); directory.startsWith('app/node_modules/'); directory = path.posix.dirname(directory)) {
          if (scopes.has(directory)) {
            const format = scopes.get(directory)
            if (format === 'commonjs' || format === 'module') {
              entry.format = format
              sources.get(entry.filename).format = format
            }
            break
          }
          if (directory.endsWith('/node_modules')) break
        }
      }
    }

    Object.assign(result, preindexProfileNodeModules(manifest.sha256, env, options))
    result.capsuleSha = manifest.sha256.slice(0, 12)

    const isInsideAppModules = filename => IS_WINDOWS
      ? filename.toLowerCase().startsWith(appModulesPrefixLower)
      : filename.startsWith(appModulesPrefix)

    const packageOwnerFor = filename => {
      const relative = filename.slice(appModulesPrefix.length)
      const firstSep = relative.indexOf(path.sep)
      if (firstSep === -1) return null
      if (relative.startsWith('@')) {
        const secondSep = relative.indexOf(path.sep, firstSep + 1)
        if (secondSep === -1) return null
        return relative.slice(0, secondSep).replaceAll('\\', '/')
      }
      return relative.slice(0, firstSep)
    }

    const extensionFormat = (filename, range) => {
      if (filename.endsWith('.mjs')) return 'module'
      if (filename.endsWith('.cjs')) return 'commonjs'
      if (filename.endsWith('.json')) return 'json'
      if (filename.endsWith('.js')) return range?.format
      return undefined
    }

    const getParentInfo = parentURL => {
      let info = parentInfoCache.get(parentURL)
      if (info !== undefined) return info
      const parentFile = normalizeFilename(fileURLToPath(parentURL))
      const insideAppModules = isInsideAppModules(parentFile)
      info = insideAppModules
        ? {
            parentFile,
            parentDir: path.dirname(parentFile),
            insideAppModules: true,
            owner: packageOwnerFor(parentFile),
          }
        : { parentFile, parentDir: '', insideAppModules: false, owner: null }
      parentInfoCache.set(parentURL, info)
      return info
    }

    const resolveRelativeCandidate = (parentDir, specifier) => {
      if (specifier.startsWith('./') && !specifier.includes('/../') && !specifier.includes('/./') && !specifier.endsWith('/..') && !specifier.endsWith('/.')) {
        return IS_WINDOWS
          ? `${parentDir}\\${specifier.slice(2).replaceAll('/', '\\')}`
          : `${parentDir}/${specifier.slice(2)}`
      }
      return path.resolve(parentDir, specifier)
    }

    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        const begin = performance.now()
        result.resolveCalls++
        try {
          if (specifier.startsWith('node:') || specifier.startsWith('data:')) {
            return nextResolve(specifier, context)
          }
          const parentURL = context.parentURL
          if (parentURL && parentURL.startsWith('file:')) {
            const parentInfo = getParentInfo(parentURL)
            if (parentInfo.insideAppModules && !specifier.includes('?') && !specifier.includes('#')) {
              const attributes = context.importAttributes
              if (specifier.startsWith('./') || specifier.startsWith('../')) {
                if (isEmptyAttributes(attributes) || isOnlyJsonAttribute(attributes)) {
                  const relKey = `${parentInfo.parentDir}\0${specifier}`
                  let resolvedRel = relativeResolveCache.get(relKey)
                  if (resolvedRel === undefined) {
                    const candidate = resolveRelativeCandidate(parentInfo.parentDir, specifier)
                    const range = lookupSource(candidate)
                    if (range !== undefined) {
                      const format = extensionFormat(range.filename, range)
                      resolvedRel = (format === 'module' || format === 'commonjs' || format === 'json')
                        ? { url: entryFileUrl(range), format }
                        : null
                    } else {
                      resolvedRel = null
                    }
                    relativeResolveCache.set(relKey, resolvedRel)
                  }
                  if (resolvedRel !== null) {
                    result.resolveCacheHits++
                    return {
                      url: resolvedRel.url,
                      format: resolvedRel.format,
                      importAttributes: attributes,
                      shortCircuit: true,
                    }
                  }
                }
              } else if (!specifier.startsWith('/') && !specifier.includes(':')) {
                const owner = parentInfo.owner
                if (owner && !nestedOwners.has(owner)) {
                  const cacheKey = `${owner}\0${specifier}\0${conditionsKey(context.conditions)}\0${attributesKey(attributes)}`
                  const cached = resolveCache.get(cacheKey)
                  if (cached !== undefined) {
                    result.resolveCacheHits++
                    return { ...cached, shortCircuit: true }
                  }
                  const resolved = nextResolve(specifier, context)
                  if (resolved?.url?.startsWith('file:')) {
                    resolveCache.set(cacheKey, {
                      url: resolved.url,
                      format: resolved.format,
                      importAttributes: resolved.importAttributes,
                    })
                  }
                  return resolved
                }
              }
            }
          }
          return nextResolve(specifier, context)
        } finally {
          resolveHookAccMs += performance.now() - begin
          result.resolveHookMs = Math.round(resolveHookAccMs)
        }
      },
      load(url, context, nextLoad) {
        const begin = performance.now()
        result.loadCalls++
        try {
          if (url.startsWith('file:') && hasStandardAttributes(context.importAttributes, context.format)) {
            let range = sourcesByUrl.get(url)
            let filename = range?.filename
            if (range === undefined) {
              filename = fileURLToPath(url)
              range = lookupSource(filename)
              if (range !== undefined) sourcesByUrl.set(url, range)
            }
            if (onModuleMilestone) {
              try { onModuleMilestone(filename) } catch {}
            }
            const format = context.format ?? range?.format
            if (range !== undefined && (format === 'module' || format === 'commonjs' || format === 'json')) {
              // The gap between the import start and the first served module is loader work; the span
              // between the first and last hit is the module-read window. Both land in the
              // "startup-source-cache-released" trace so a slow start is attributable without guessing.
              const hitAt = Math.round(performance.now() - started)
              if (result.hits === 0) result.firstHitMs = hitAt
              result.lastHitMs = hitAt
              result.hits++
              result.servedBytes += range.end - range.offset
              if (!fromPack) loaded.add(range.filename)
              return { format, source: payload.toString('utf8', range.offset, range.end), shortCircuit: true }
            }
            if (/(?:^|[\\/])dsh-home[\\/]profiles[\\/]/.test(filename)) {
              const profileAt = Math.round(performance.now() - started)
              if (result.firstProfileModuleMs === undefined) result.firstProfileModuleMs = profileAt
              result.lastProfileModuleMs = profileAt
              result.profileModuleMisses = (result.profileModuleMisses || 0) + 1
            }
          }
          return nextLoad(url, context)
        } finally {
          loadHookAccMs += performance.now() - begin
          result.loadHookMs = Math.round(loadHookAccMs)
        }
      },
    })
    if (!fromPack && packFile) {
      // Copy out only what this start loaded, so the 350 MB payload can be released before the (asynchronous) write.
      learn = () => {
        if (loaded.size < 50) return
        const chosen = sourceRanges.filter(item => loaded.has(item.filename))
        const copies = chosen.map(item => Buffer.from(payload.subarray(item.offset, item.end)))
        writePack(packFile, cacheDir, manifest.sha256, chosen.map(item => ({ path: item.path, format: item.format })), copies)
      }
    }
    result.status = 'ready'
    result.source = fromPack ? 'pack' : 'capsule'
  } catch (error) {
    finish()
    result.status = 'fallback'
    result.reason = error.code || error.message
  }
  result.prepareMs = Math.round(performance.now() - started)
  return { result, finish }
}

function readPack(packFile, capsuleSha) {
  try {
    const manifest = JSON.parse(readFileSync(`${packFile}.json`, 'utf8'))
    if (manifest.schema !== 1 || manifest.capsuleSha256 !== capsuleSha || !/^[a-f0-9]{64}$/.test(manifest.sha256)) return null
    const compressed = readFileSync(packFile)
    if (compressed.length !== manifest.bytes || createHash('sha256').update(compressed).digest('hex') !== manifest.sha256) return null
    const payload = zstdDecompressSync(compressed)
    if (payload.subarray(0, 8).toString('ascii') !== PACK_MAGIC) return null
    const headerLength = payload.readUInt32LE(8)
    const header = JSON.parse(payload.subarray(12, 12 + headerLength).toString('utf8'))
    let offset = 12 + headerLength
    const entries = []
    for (const entry of header.files) {
      const end = offset + entry.size
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || end > payload.length
        || typeof entry.path !== 'string' || !entry.path.startsWith('app/node_modules/')
        || entry.path.split('/').some(part => part === '..' || part === '.' || part === '')) return null
      if (entry.format !== undefined && !['module', 'commonjs'].includes(entry.format)) return null
      entries.push({ path: entry.path, offset, end, format: entry.format })
      offset = end
    }
    return { payload, entries }
  } catch { return null }
}

function writePack(packFile, cacheDir, capsuleSha, paths, buffers) {
  const header = Buffer.from(JSON.stringify({ files: paths.map((entry, index) => ({ ...entry, size: buffers[index].length })) }))
  const length = Buffer.alloc(4)
  length.writeUInt32LE(header.length)
  const raw = Buffer.concat([Buffer.from(PACK_MAGIC), length, header, ...buffers])
  // Compress off the start-up path; failures are ignored because the capsule route still works.
  zstdCompress(raw, (error, compressed) => {
    if (error) return
    try {
      mkdirSync(cacheDir, { recursive: true })
      const temporary = `${packFile}.${process.pid}.tmp`
      const manifest = { schema: 1, capsuleSha256: capsuleSha, sha256: createHash('sha256').update(compressed).digest('hex'), bytes: compressed.length, files: paths.length }
      writeFileSync(temporary, compressed)
      renameSync(temporary, packFile)
      writeFileSync(`${packFile}.json`, JSON.stringify(manifest))
      // Packs of runtimes that are no longer installed are dead weight.
      for (const name of readdirSync(cacheDir)) {
        if (name.startsWith(PACK_PREFIX) && !name.startsWith(`${PACK_PREFIX}${capsuleSha}.`)) rmSync(path.join(cacheDir, name), { force: true })
      }
    } catch { /* optimisation only */ }
  })
}
