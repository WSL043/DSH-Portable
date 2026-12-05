import { writeDataFileAtomic } from './data-paths.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { lstat, mkdtemp, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import path from 'node:path'

const DEFAULT_PORT = 3080
const MAX_PORT = 3180
export const DEFAULT_ENVIRONMENT_ID = 'default'
const ENVIRONMENT_ID = /^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$/
const WINDOWS_RESERVED_ENVIRONMENT_ID = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function normalizeEnvironmentId(value = DEFAULT_ENVIRONMENT_ID) {
  const normalized = String(value ?? '').trim().toLowerCase()
  if (!ENVIRONMENT_ID.test(normalized) || WINDOWS_RESERVED_ENVIRONMENT_ID.test(normalized)) {
    throw new Error('Portable environment must be a 1-32 character slug using letters, numbers, dots, dashes, or underscores.')
  }
  return normalized
}

export function environmentStateRoot(baseStateRoot, environmentId = DEFAULT_ENVIRONMENT_ID, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const base = paths.resolve(baseStateRoot)
  const normalized = normalizeEnvironmentId(environmentId)
  return normalized === DEFAULT_ENVIRONMENT_ID ? base : paths.join(base, 'environments', normalized)
}

export function layoutForRoot(root, platform = process.platform, stateRoot = root, runtimeRoot = root, environmentId = DEFAULT_ENVIRONMENT_ID) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const portableRoot = paths.resolve(root)
  const durableRoot = paths.resolve(stateRoot)
  const normalizedEnvironmentId = normalizeEnvironmentId(environmentId)
  const baseStateRoot = normalizedEnvironmentId === DEFAULT_ENVIRONMENT_ID
    ? durableRoot
    : paths.dirname(paths.dirname(durableRoot))
  const immutableRoot = paths.resolve(runtimeRoot)
  const dataDir = paths.join(durableRoot, 'data')
  const runtimeDir = paths.join(portableRoot, 'runtime')
  const nodeDir = paths.join(runtimeDir, 'node')
  const appDir = paths.join(immutableRoot, 'app')
  const appBinDir = paths.join(appDir, 'node_modules', '.bin')
  const stateDir = paths.join(dataDir, 'runtime')
  const productStateDir = paths.join(baseStateRoot, 'data', 'runtime')
  const dshHome = paths.join(dataDir, 'dsh-home')
  return {
    root: portableRoot,
    immutableRoot,
    capsuleMode: immutableRoot !== portableRoot,
    appDir,
    appBinDir,
    baseStateRoot,
    browserProfile: paths.join(dataDir, 'browser'),
    browserState: paths.join(stateDir, 'browser.json'),
    dataDir,
    desktopBridgePatch: paths.join(
      appDir,
      'node_modules',
      '@wsl043',
      'dsh-portable-desktop-bridge',
      'cordis.patch.yml',
    ),
    desktopBridgeFallback: paths.join(
      dshHome,
      'profiles',
      'node_modules',
      '@wsl043',
      'dsh-portable-desktop-bridge',
    ),
    desktopExe: platform === 'win32' ? paths.join(portableRoot, 'DeepSeek-Herness.exe') : null,
    pluginMarketRoot: paths.join(appDir, 'node_modules', '@wsl043', 'dsh-portable-plugin-market'),
    pluginMarketFallback: paths.join(dshHome, 'profiles', 'node_modules', '@wsl043', 'dsh-portable-plugin-market'),
    dshBin: paths.join(appDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    dshHome,
    extensionCache: paths.join(stateDir, 'extension-cache'),
    extensionPending: paths.join(stateDir, 'pending-extension.json'),
    extensionReceipts: paths.join(stateDir, 'extension-receipts.json'),
    extensionRecovery: paths.join(stateDir, 'extension-recovery'),
    extensionResult: paths.join(stateDir, 'extension-result.json'),
    environmentId: normalizedEnvironmentId,
    hostBin: paths.join(portableRoot, 'launcher', 'portable-host.mjs'),
    launchLock: paths.join(stateDir, 'launcher.lock'),
    logsDir: paths.join(dataDir, 'logs'),
    launcherSettings: paths.join(baseStateRoot, 'data', 'launcher-settings.json'),
    nodeDir,
    nodeExe: platform === 'win32' ? paths.join(nodeDir, 'node.exe') : paths.join(nodeDir, 'bin', 'node'),
    packageManagerStore: paths.join(dataDir, 'pnpm-store'),
    packageManagerBin: platform === 'win32'
      ? paths.join(appBinDir, 'pnpm.cmd')
      : platform === 'linux'
        ? paths.join(portableRoot, 'launcher', 'pnpm')
        : paths.join(appBinDir, 'pnpm'),
    platform,
    portableCli: paths.join(portableRoot, 'launcher', 'portable-cli.mjs'),
    portableMeta: paths.join(dataDir, 'portable.json'),
    productOperationLock: paths.join(productStateDir, 'product-operation.lock'),
    productStateDir,
    runtimeCapsule: paths.join(portableRoot, 'runtime-capsule.json'),
    processState: paths.join(stateDir, 'process.json'),
    profileResolverState: paths.join(stateDir, 'profile-resolver.json'),
    repairRequest: paths.join(stateDir, 'repair-requested.json'),
    repairResult: paths.join(stateDir, 'repair-result.json'),
    runtimeDir,
    stateRoot: durableRoot,
    stateDir,
    updateCheckCache: paths.join(productStateDir, 'update-check.json'),
    productUpdateCheckCache: paths.join(productStateDir, 'update-check.json'),
    engineUpdateCheckCache: paths.join(productStateDir, 'engine-update-check.json'),
    updateDir: paths.join(portableRoot, '.dsh-portable-update'),
    updateJournal: paths.join(productStateDir, 'update.json'),
    webView2Core: platform === 'win32' ? paths.join(portableRoot, 'Microsoft.Web.WebView2.Core.dll') : null,
    webView2Loader: platform === 'win32' ? paths.join(portableRoot, 'WebView2Loader.dll') : null,
    webView2WinForms: platform === 'win32' ? paths.join(portableRoot, 'Microsoft.Web.WebView2.WinForms.dll') : null,
    workspace: paths.join(durableRoot, 'workspace'),
  }
}

export async function retirePendingExtensionOperation(layout) {
  let pendingText
  try {
    pendingText = await readFile(layout.extensionPending, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }

  let pending
  try {
    pending = JSON.parse(pendingText)
  } catch {
    throw new Error('A retired Portable Extensions operation requires recovery; the pending state was left unchanged.')
  }
  if (pending?.status !== 'queued') {
    throw new Error('A retired Portable Extensions operation requires recovery; the pending state was left unchanged.')
  }

  await writeJsonAtomic(layout.extensionResult, {
    schemaVersion: 1,
    operationId: String(pending.operationId || ''),
    id: String(pending.id || ''),
    action: String(pending.action || ''),
    status: 'failed',
    code: 'portable_extensions_retired',
  })
  await rm(layout.extensionPending, { force: true })
  return true
}

// One state model shared by startup, doctor and repair; inspecting never mutates data.
export async function inspectPackageFallback(layout, target, fallback, expectedName) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  if (!existsSync(paths.join(target, 'package.json'))) return { state: 'missing-target', repairable: false }
  let current
  try { current = await lstat(fallback) } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', repairable: true }
    throw error
  }
  if (current.isSymbolicLink()) {
    try {
      const matches = sameComparablePath(await realpath(fallback), await realpath(target), layout.platform)
      return { state: matches ? 'linked' : 'stale-link', repairable: true }
    } catch (error) {
      if (error.code === 'ENOENT') return { state: 'stale-link', repairable: true }
      throw error
    }
  }
  if (!current.isDirectory()) return { state: 'unknown-file', repairable: false }
  if ((await readdir(fallback)).length === 0) return { state: 'empty-directory', repairable: true }
  let manifest
  try { manifest = JSON.parse(await readFile(paths.join(fallback, 'package.json'), 'utf8')) } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  return manifest?.name === expectedName
    ? { state: 'materialized-package', repairable: true }
    : { state: 'unknown-directory', repairable: false }
}

export async function inspectDesktopBridgeFallbacks(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  return Promise.all([
    ['generated.desktopBridgeResolver', paths.dirname(layout.desktopBridgePatch), layout.desktopBridgeFallback, '@wsl043/dsh-portable-desktop-bridge'],
    ['generated.pluginMarketResolver', layout.pluginMarketRoot, layout.pluginMarketFallback, '@wsl043/dsh-portable-plugin-market'],
  ].map(async ([id, target, fallback, name]) => {
    const { state, repairable } = await inspectPackageFallback(layout, target, fallback, name)
    return { id, status: ['linked', 'missing'].includes(state) ? 'ok' : 'error', repairable,
      detail: state === 'missing' ? 'created-on-start' : state, requiresPackage: state === 'missing-target' }
  }))
}

async function ensurePackageFallback(layout, target, fallback, label) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const expectedName = label === 'desktop bridge'
    ? '@wsl043/dsh-portable-desktop-bridge' : '@wsl043/dsh-portable-plugin-market'
  const { state } = await inspectPackageFallback(layout, target, fallback, expectedName)
  if (state === 'missing-target') throw new Error(`Portable ${label} is missing: ${paths.join(target, 'package.json')}`)
  if (state.startsWith('unknown-')) throw new Error(`Portable ${label} fallback contains unrecognized content; preserved unchanged: ${fallback}`)
  if (state === 'linked') return false
  await mkdir(paths.dirname(fallback), { recursive: true })
  const current = state !== 'missing'
  if (current) {
    if (state === 'materialized-package' || state === 'empty-directory') {
      // Preserve the whole materialized package outside node_modules before rebuilding its link.
      const recoveryRoot = paths.join(layout.dataDir, 'recovery', 'managed-packages')
      await mkdir(recoveryRoot, { recursive: true })
      const recovery = await mkdtemp(paths.join(recoveryRoot, 'fallback-'))
      const backup = paths.join(recovery, 'original')
      await writeFile(paths.join(recovery, 'recovery.json'), JSON.stringify({
        schemaVersion: 1, package: expectedName, fallback, target, backup,
        createdAt: new Date().toISOString(), reason: state,
      }, null, 2) + '\n')
      await rename(fallback, backup)
      try {
        await symlink(target, fallback, layout.platform === 'win32' ? 'junction' : 'dir')
      } catch (error) {
        try {
          await rename(backup, fallback)
        } catch (restoreError) {
          throw new AggregateError([error, restoreError], `Portable ${label} link repair failed; original content is preserved at ${backup}`)
        }
        throw error
      }
      return true
    }
    await unlink(fallback)
  }

  await symlink(target, fallback, layout.platform === 'win32' ? 'junction' : 'dir')
  return true
}

export async function ensureDesktopBridgeFallback(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const bridgeChanged = await ensurePackageFallback(
    layout,
    paths.dirname(layout.desktopBridgePatch),
    layout.desktopBridgeFallback,
    'desktop bridge',
  )
  const marketChanged = existsSync(path.join(layout.pluginMarketRoot, 'package.json'))
    ? await ensurePackageFallback(
      layout,
      layout.pluginMarketRoot,
      layout.pluginMarketFallback,
      'plugin market',
    )
    : false
  return bridgeChanged || marketChanged
}

// Finds the directory a package resolves to from an anchor manifest, with the same answer as probing every search root for
// <root>/<name>/package.json. A dependency walk asks thousands of times, almost always about directories that do not exist,
// and each probe is a filesystem call that antivirus scanning makes slow, so directory listings are shared across the walk
// and a root that does not list the package's first path segment is skipped without a probe.
export function createPackageLocator(platform = process.platform) {
  const insensitive = platform === 'win32'
  const normalise = name => (insensitive ? name.toLowerCase() : name)
  const listings = new Map()
  const requires = new Map()
  const listing = directory => {
    let names = listings.get(directory)
    if (names === undefined) {
      try { names = new Set(readdirSync(directory).map(normalise)) } catch { names = null }
      listings.set(directory, names)
    }
    return names
  }
  return (anchor, packageName) => {
    let anchored = requires.get(anchor)
    if (anchored === undefined) { anchored = createRequire(anchor); requires.set(anchor, anchored) }
    const first = normalise(packageName.split('/')[0])
    for (const searchRoot of anchored.resolve.paths(packageName) ?? []) {
      const names = listing(searchRoot)
      if (names === null || !names.has(first)) continue
      const candidate = path.join(searchRoot, packageName)
      if (existsSync(path.join(candidate, 'package.json'))) return candidate
    }
    return null
  }
}

export async function packagedDshDependencyClosure(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const dshRoot = paths.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh')
  const dshManifestPath = paths.join(dshRoot, 'package.json')
  if (!existsSync(dshManifestPath)) {
    throw new Error(`The packaged DSH runtime is incomplete: missing @deepseek-ai/dsh (${dshManifestPath}).`)
  }

  const links = new Map([['@deepseek-ai/dsh', dshRoot]])
  const queue = [{ anchor: dshManifestPath, manifest: JSON.parse(await readFile(dshManifestPath, 'utf8')) }]
  const missing = []
  const locate = createPackageLocator(layout.platform)
  while (queue.length) {
    const current = queue.shift()
    const requiredPeers = Object.keys(current.manifest.peerDependencies ?? {})
      .filter(name => current.manifest.peerDependenciesMeta?.[name]?.optional !== true)
    const required = new Set([
      ...Object.keys(current.manifest.dependencies ?? {}),
      ...requiredPeers,
    ])
    const optional = new Set([
      ...Object.keys(current.manifest.optionalDependencies ?? {}),
      ...Object.keys(current.manifest.peerDependencies ?? {})
        .filter(name => current.manifest.peerDependenciesMeta?.[name]?.optional === true),
    ])
    // Decide in the original order (the first resolution of a name wins), but read the new manifests together.
    const found = []
    for (const name of [...required, ...optional]) {
      // DefinitelyTyped packages describe source types only. Some production
      // packages publish them as dependencies or required peers even though
      // Node never loads them at runtime, and production pruning legitimately
      // removes them from a finished application bundle.
      if (name.startsWith('@types/')) continue
      if (links.has(name) || found.some(item => item.name === name)) continue
      const target = locate(current.anchor, name)
      if (!target) {
        if (required.has(name)) missing.push(name)
        continue
      }
      const manifestPath = paths.join(target, 'package.json')
      found.push({ name, target, manifestPath, read: readFile(manifestPath, 'utf8').then(text => ({ text }), error => ({ error })) })
    }
    for (const item of found) {
      const result = await item.read
      let manifest
      try {
        if (result.error) throw result.error
        manifest = JSON.parse(result.text)
      } catch (error) {
        throw new Error(`The packaged DSH runtime is incomplete: ${item.name} has an unreadable package manifest (${item.manifestPath}).`, { cause: error })
      }
      links.set(item.name, item.target)
      queue.push({ anchor: item.manifestPath, manifest })
    }
  }
  if (missing.length) {
    throw new Error(`The packaged DSH runtime is incomplete: missing ${[...new Set(missing)].sort().join(', ')}.`)
  }
  return links
}

// Share a dependency snapshot only within one read-only assessment. Repair and
// subsequent assessments always read the installed manifests again.
export async function inspectDshRuntimeState(layout, { inspectProfileResolver = true } = {}) {
  let links
  try {
    links = await packagedDshDependencyClosure(layout)
  } catch (error) {
    const detail = error?.message ?? String(error)
    return {
      runtime: { ok: false, packages: 0, detail },
      profileResolver: inspectProfileResolver
        ? { ok: false, repairable: false, expected: 0, missing: [], wrongTarget: [], stale: [], detail }
        : { ok: true, repairable: true, detail: 'created-on-start' },
    }
  }
  return {
    runtime: { ok: true, packages: links.size, detail: `${links.size} packages verified` },
    profileResolver: inspectProfileResolver
      ? await inspectManagedProfileModuleFallbackWithLinks(layout, links)
      : { ok: true, repairable: true, detail: 'created-on-start' },
  }
}

function managedProfileExpectedPackages(layout, links) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const expected = new Set(links.keys())
  if (existsSync(paths.join(paths.dirname(layout.desktopBridgePatch), 'package.json'))) {
    expected.add('@wsl043/dsh-portable-desktop-bridge')
  }
  if (existsSync(paths.join(layout.pluginMarketRoot, 'package.json'))) {
    expected.add('@wsl043/dsh-portable-plugin-market')
  }
  return expected
}

async function managedProfileResolverEntries(fallbackRoot, paths) {
  const packages = []
  let topLevel = []
  try {
    topLevel = await readdir(fallbackRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return packages
    throw error
  }
  for (const entry of topLevel) {
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of await readdir(paths.join(fallbackRoot, entry.name), { withFileTypes: true })) {
        packages.push(`${entry.name}/${child.name}`)
      }
    } else {
      packages.push(entry.name)
    }
  }
  return packages
}

function resolverDetail({ missing, wrongTarget, stale }) {
  const parts = []
  const describe = (label, names) => {
    if (!names.length) return
    const shown = names.slice(0, 8)
    const suffix = names.length > shown.length ? ` (+${names.length - shown.length} more)` : ''
    parts.push(`${label}: ${shown.join(', ')}${suffix}`)
  }
  describe('missing', missing)
  describe('wrong-target', wrongTarget)
  describe('stale', stale)
  return parts.length ? parts.join('; ') : 'all managed profile packages resolve to the packaged runtime'
}

async function inspectManagedProfileModuleFallbackWithLinks(layout, links) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const fallbackRoot = paths.join(layout.dshHome, 'profiles', 'node_modules')

  const expectedPackages = managedProfileExpectedPackages(layout, links)
  const missing = []
  const wrongTarget = []
  const entries = [...links]
  // Read-only probes are independent. Bound filesystem concurrency while
  // preserving the same sorted diagnostic result and validating every target.
  for (let index = 0; index < entries.length; index += 32) {
    await Promise.all(entries.slice(index, index + 32).map(async ([packageName, target]) => {
      const fallback = paths.join(fallbackRoot, packageName)
      let info
      try {
        info = await lstat(fallback)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          missing.push(packageName)
          return
        }
        throw error
      }
      if (!info.isSymbolicLink()) {
        wrongTarget.push(packageName)
        return
      }
      try {
        const [actualPath, expectedPath] = await Promise.all([realpath(fallback), realpath(target)])
        if (!sameComparablePath(actualPath, expectedPath, layout.platform)) {
          wrongTarget.push(packageName)
        }
      } catch {
        wrongTarget.push(packageName)
      }
    }))
  }

  const presentPackages = await managedProfileResolverEntries(fallbackRoot, paths)
  const stale = presentPackages.filter(packageName => !expectedPackages.has(packageName)).sort()
  missing.sort()
  wrongTarget.sort()
  const result = { missing, wrongTarget, stale }
  return {
    ok: missing.length === 0 && wrongTarget.length === 0 && stale.length === 0,
    repairable: true,
    expected: links.size,
    ...result,
    detail: resolverDetail(result),
  }
}

export async function repairManagedProfileModuleFallback(layout) {
  return repairManagedProfileModuleFallbackWithLinks(layout, await packagedDshDependencyClosure(layout))
}

async function repairManagedProfileModuleFallbackWithLinks(layout, links) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const fallbackRoot = paths.join(layout.dshHome, 'profiles', 'node_modules')
  let changed = false

  // This root is DSH's generated module resolver, not a profile's plugin
  // installation directory. Reconcile stale packages left by an older app
  // component while preserving the two Portable-owned private bridges that
  // are refreshed immediately after this step.
  const expectedPackages = managedProfileExpectedPackages(layout, links)
  let topLevel = []
  try {
    topLevel = await readdir(fallbackRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const entry of topLevel) {
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      const scopeRoot = paths.join(fallbackRoot, entry.name)
      for (const child of await readdir(scopeRoot, { withFileTypes: true })) {
        const packageName = `${entry.name}/${child.name}`
        if (expectedPackages.has(packageName)) continue
        const candidate = paths.join(scopeRoot, child.name)
        const info = await lstat(candidate)
        if (info.isSymbolicLink()) await unlink(candidate)
        else await rm(candidate, { recursive: true, force: true })
        changed = true
      }
      if ((await readdir(scopeRoot)).length === 0) await rmdir(scopeRoot)
      continue
    }
    if (expectedPackages.has(entry.name)) continue
    const candidate = paths.join(fallbackRoot, entry.name)
    const info = await lstat(candidate)
    if (info.isSymbolicLink()) await unlink(candidate)
    else await rm(candidate, { recursive: true, force: true })
    changed = true
  }

  const entries = [...links]
  // Many packages share a scope directory. Create each parent once instead
  // of issuing the same recursive mkdir for every package on every launch.
  const parents = [...new Set(entries.map(([packageName]) => paths.dirname(paths.join(fallbackRoot, packageName))))]
  for (let index = 0; index < parents.length; index += 32) {
    await Promise.all(parents.slice(index, index + 32).map(parent => mkdir(parent, { recursive: true })))
  }
  for (let index = 0; index < entries.length; index += 32) {
    const results = await Promise.all(entries.slice(index, index + 32).map(async ([packageName, target]) => {
      const fallback = paths.join(fallbackRoot, packageName)
      let current = null
      try {
        current = await lstat(fallback)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (current) {
        if (current.isSymbolicLink()) {
          try {
            if (sameComparablePath(await realpath(fallback), await realpath(target), layout.platform)) return false
          } catch {
            // A moved or partially updated portable directory leaves a dangling link.
          }
          await unlink(fallback)
        } else {
          // This location is DSH's generated installation fallback, never the
          // profile-local third-party plugin directory. Replace only this leaf.
          await rm(fallback, { recursive: true, force: true })
        }
      }
      await symlink(target, fallback, layout.platform === 'win32' ? 'junction' : 'dir')
      return true
    }))
    if (results.some(Boolean)) changed = true
  }
  return changed
}

async function profileResolverIdentity(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const files = [
    paths.join(layout.appDir, 'package.json'),
    paths.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    paths.join(layout.immutableRoot, 'licenses', 'COMPONENTS.json'),
  ]
  const hash = createHash('sha256')
  hash.update(layout.platform)
  for (const filename of files) {
    hash.update('\0')
    try {
      hash.update(await readFile(filename))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      hash.update('<missing>')
    }
  }
  return hash.digest('hex')
}

export async function ensureManagedProfileModuleFallback(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const fallbackRoot = paths.join(layout.dshHome, 'profiles', 'node_modules')
  const identity = await profileResolverIdentity(layout)
  let previous = null
  try {
    previous = JSON.parse(await readFile(layout.profileResolverState, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT' && error instanceof SyntaxError === false) throw error
  }

  if (previous?.schemaVersion === 2 && previous.identity === identity
    && Array.isArray(previous.packages) && previous.targets && typeof previous.targets === 'object') {
    const links = new Map()
    let valid = true
    for (const [packageName, relativeTarget] of Object.entries(previous.targets)) {
      if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(packageName)
        || typeof relativeTarget !== 'string' || paths.isAbsolute(relativeTarget)) {
        valid = false
        break
      }
      const target = paths.resolve(layout.appDir, relativeTarget)
      const relative = paths.relative(layout.appDir, target)
      if (!relative || relative.startsWith(`..${paths.sep}`) || relative === '..') {
        valid = false
        break
      }
      links.set(packageName, target)
    }
    if (valid && links.size > 0) {
      const changed = await repairManagedProfileModuleFallbackWithLinks(layout, links)
      const packages = (await managedProfileResolverEntries(fallbackRoot, paths)).sort()
      if (packages.length === previous.packages.length
        && packages.every((packageName, index) => packageName === previous.packages[index])) {
        return { changed, cached: true, packages: packages.length }
      }
    }
  }

  const links = await packagedDshDependencyClosure(layout)
  const changed = await repairManagedProfileModuleFallbackWithLinks(layout, links)
  const packages = (await managedProfileResolverEntries(fallbackRoot, paths)).sort()
  const targets = Object.fromEntries([...links].map(([packageName, target]) => [
    packageName,
    paths.relative(layout.appDir, target),
  ]))
  await writeJsonAtomic(layout.profileResolverState, {
    schemaVersion: 2,
    identity,
    packages,
    targets,
    verifiedAt: new Date().toISOString(),
  })
  return { changed, cached: false, packages: packages.length }
}

export async function clearPortableMoveLinks(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const fallbackRoot = paths.join(layout.dshHome, 'profiles', 'node_modules')
  let changed = false
  if (existsSync(fallbackRoot)) {
    await rm(fallbackRoot, { recursive: true, force: true })
    changed = true
  }

  let storeVersions = []
  try {
    storeVersions = await readdir(layout.packageManagerStore, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const entry of storeVersions) {
    if (!entry.isDirectory() || !/^v\d+$/.test(entry.name)) continue
    const projects = paths.join(layout.packageManagerStore, entry.name, 'projects')
    if (!existsSync(projects)) continue
    await rm(projects, { recursive: true, force: true })
    changed = true
  }
  return changed
}

export function buildDshEnv(layout, source = process.env) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const separator = layout.platform === 'win32' ? ';' : ':'
  const environment = {
    ...source,
    DSH_HOME: layout.dshHome,
    DSH_PORTABLE: '1',
    DSH_PORTABLE_ENVIRONMENT: layout.environmentId,
    DSH_PORTABLE_BASE_STATE_ROOT: layout.baseStateRoot,
    DSH_PORTABLE_ROOT: layout.root,
    DSH_PORTABLE_STATE_ROOT: layout.stateRoot,
    DSH_PORTABLE_RUNTIME_ROOT: layout.immutableRoot,
    DSH_TELEMETRY_MODE: 'DISABLED',
    PATH: [paths.dirname(layout.nodeExe), paths.dirname(layout.packageManagerBin), source.PATH ?? ''].filter(Boolean).join(separator),
  }
  try {
    const components = JSON.parse(readFileSync(paths.join(layout.root, 'licenses', 'COMPONENTS.json'), 'utf8'))
    if (typeof components.portableVersion === 'string') environment.DSH_PORTABLE_VERSION = components.portableVersion
    if (typeof components.dshVersion === 'string') environment.DSH_PORTABLE_DSH_VERSION = components.dshVersion
    if (typeof components.dshCommit === 'string') environment.DSH_PORTABLE_DSH_COMMIT = components.dshCommit
  } catch {
    // Source checkouts and early bootstrap stages may not have COMPONENTS.json yet.
  }
  for (const key of Object.keys(environment)) {
    if (key.toLowerCase() === 'pnpm_config_store_dir') delete environment[key]
  }
  environment.pnpm_config_store_dir = layout.packageManagerStore
  return environment
}

export function browserLaunchSpec(executable, url, layout) {
  return {
    command: executable,
    args: [
      `--app=${url}`,
      `--user-data-dir=${layout.browserProfile}`,
      '--no-first-run',
      '--disable-default-apps',
    ],
  }
}

export function parseCli(argv) {
  let command = 'start'
  let commandSeen = false
  let noBrowser = false
  let json = false
  let allowHttp = false
  let force = false
  let updateManifest = ''
  let updateScope = 'product'
  let updateChannel
  let progressJson = false
  let waitForLockMs = 0
  let output
  let input
  let passwordFile
  let categories
  let conflict
  let allowUnencryptedCredentials = false
  let environment
  let recoveryIndex
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--diagnostic-root-json') {
      if (commandSeen) throw new Error('Specify no more than one command.')
      command = 'diagnostic-root'
      commandSeen = true
      json = true
    }
    else if (arg === '--no-browser') noBrowser = true
    else if (arg === '--allow-unencrypted-credentials') allowUnencryptedCredentials = true
    else if (arg === '--json') json = true
    else if (arg === '--allow-http') allowHttp = true
    else if (arg === '--force') force = true
    else if (arg === '--progress-json') progressJson = true
    else if (arg === '--environment') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--environment requires a value.')
      environment = normalizeEnvironmentId(argv[index + 1])
      index += 1
    }
    else if (arg === '--recovery-index') {
      const value = Number(argv[index + 1])
      if (!Number.isSafeInteger(value) || value < 1 || value > 1000) throw new Error('--recovery-index requires an integer from 1 to 1000.')
      recoveryIndex = value
      index += 1
    }
    else if (arg === '--wait-for-lock-ms') {
      const value = Number(argv[index + 1])
      if (!Number.isSafeInteger(value) || value < 0 || value > 60000) throw new Error('--wait-for-lock-ms requires an integer from 0 to 60000.')
      waitForLockMs = value
      index += 1
    }
    else if (arg === '--update-manifest') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--update-manifest requires a value.')
      updateManifest = argv[index + 1]
      index += 1
    }
    else if (arg === '--scope') {
      const value = argv[index + 1]
      if (!['product', 'engine'].includes(value)) throw new Error('--scope requires product or engine.')
      updateScope = value
      index += 1
    }
    else if (arg === '--channel') {
      const value = argv[index + 1]
      if (!['stable', 'candidate'].includes(value)) throw new Error('--channel requires stable or candidate.')
      updateChannel = 'stable'
      index += 1
    }
    else if (arg === '--output') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--output requires a value.')
      output = argv[index + 1]
      index += 1
    }
    else if (arg === '--input') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--input requires a value.')
      input = argv[index + 1]
      index += 1
    }
    else if (arg === '--password-file') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--password-file requires a value.')
      passwordFile = argv[index + 1]
      index += 1
    }
    else if (arg === '--categories') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--categories requires a comma-separated value.')
      categories = argv[index + 1].split(',').map(value => value.trim()).filter(Boolean)
      index += 1
    }
    else if (arg === '--conflict') {
      if (!['keep', 'replace'].includes(argv[index + 1])) throw new Error('--conflict requires keep or replace.')
      conflict = argv[index + 1]
      index += 1
    }
    else if (arg === 'plugin-storage') {
      if (commandSeen) throw new Error('Specify no more than one command.')
      if (argv[++index] !== 'migrate') throw new Error('Usage: plugin-storage migrate [--environment NAME] [--json]')
      command = 'plugin-storage-migrate'
      commandSeen = true
    }
    else if (['start', 'stop', 'status', 'open', 'doctor', 'repair', 'recovery-plugins', 'recovery-pause-plugin', 'recovery-restore-plugin', 'recover-update', 'recover-data', 'support-report', 'backup-data', 'inspect-data', 'restore-data', 'runtime-cache-status', 'runtime-cache-clean', 'plugin-cache-clean', 'check-update', 'list-updates', 'defer-update', 'ignore-update', 'prepare-update-files', 'update'].includes(arg)) {
      if (commandSeen) throw new Error('Specify no more than one command.')
      command = arg
      commandSeen = true
    }
    else throw new Error(`Unknown command or option: ${arg}`)
  }
  const result = { command, noBrowser, json, allowHttp, force, updateManifest, progressJson, waitForLockMs, updateScope }
  if (updateChannel !== undefined) result.updateChannel = updateChannel
  if (output !== undefined) result.output = output
  if (input !== undefined) result.input = input
  if (passwordFile !== undefined) result.passwordFile = passwordFile
  if (categories !== undefined) result.categories = categories
  if (conflict !== undefined) result.conflict = conflict
  if (allowUnencryptedCredentials) result.allowUnencryptedCredentials = true
  if (environment !== undefined) result.environment = environment
  if (recoveryIndex !== undefined) result.recoveryIndex = recoveryIndex
  return result
}

function comparable(value, platform = process.platform) {
  const source = String(value ?? '')
  if (platform === 'win32') return path.win32.resolve(source).replaceAll('/', '\\').toLowerCase()
  return path.posix.resolve(source.replaceAll('\\', '/'))
}

function comparableAliases(value, platform = process.platform) {
  const aliases = new Set([comparable(value, platform)])
  if (platform !== 'win32' || !value) return aliases
  try {
    aliases.add(comparable(realpathSync.native(String(value)), platform))
  } catch {
    // A missing path cannot have a filesystem alias; retain the normalized input.
  }
  return aliases
}

function sameComparablePath(left, right, platform = process.platform) {
  if (!left || !right) return false
  const leftAliases = comparableAliases(left, platform)
  return [...comparableAliases(right, platform)].some((alias) => leftAliases.has(alias))
}

function commandIncludesComparablePath(commandLine, expected, platform = process.platform) {
  if (!expected) return false
  if (platform === 'win32') {
    // Canonicalize the paths reported by CIM too. Expanding only the expected
    // path recognizes long commands from short layouts, but misses the reverse
    // and can orphan a backend launched through an 8.3 path.
    const argumentsInCommand = String(commandLine ?? '').match(/"[^"]*"|[^\s"]+/g) ?? []
    return argumentsInCommand.some((argument) => {
      const value = argument.replace(/^"|"$/g, '')
      return path.win32.isAbsolute(value) && sameComparablePath(value, expected, platform)
    })
  }
  return [...comparableAliases(expected, platform)].some((alias) => commandLine.includes(alias))
}

function commandHasExactPathArgument(commandLine, flag, expected, platform = process.platform) {
  const source = platform === 'win32'
    ? String(commandLine ?? '').replaceAll('/', '\\').toLowerCase()
    : String(commandLine ?? '').replaceAll('\\', '/')
  for (const alias of comparableAliases(expected, platform)) {
    for (const prefix of [`${flag}=`, `"${flag}=`, `'${flag}=`]) {
      for (const value of [alias, `"${alias}`, `'${alias}`]) {
        const needle = `${prefix}${value}`
        let index = source.indexOf(needle)
        while (index >= 0) {
          const next = source[index + needle.length]
          if (!next || /[\s"']/.test(next)) return true
          index = source.indexOf(needle, index + 1)
        }
      }
    }
  }
  return false
}

function supportedBrowserExecutable(filename, platform = process.platform) {
  if (!filename) return false
  const paths = platform === 'win32' ? path.win32 : path.posix
  const name = paths.basename(String(filename)).toLowerCase()
  if (platform === 'win32') return name === 'chrome.exe' || name === 'msedge.exe'
  return name === 'google chrome' || name === 'microsoft edge'
}

function supportedBrowserCommandLine(commandLine, platform = process.platform) {
  if (platform === 'win32') return false
  const source = String(commandLine ?? '').toLowerCase()
  return source.includes('/google chrome.app/contents/macos/google chrome')
    || source.includes('/microsoft edge.app/contents/macos/microsoft edge')
}

export function isOwnedPortableBrowserProcess(processInfo, layout, executable = '') {
  if (!processInfo) return false
  const platform = layout.platform ?? process.platform
  const commandLine = String(processInfo.commandLine ?? '')
  if (!commandHasExactPathArgument(commandLine, '--user-data-dir', layout.browserProfile, platform)) return false
  if (executable) {
    if (platform === 'win32' && processInfo.executablePath && !sameComparablePath(processInfo.executablePath, executable, platform)) return false
    if ((platform !== 'win32' || !processInfo.executablePath) && !commandIncludesComparablePath(
      platform === 'win32' ? commandLine.replaceAll('/', '\\').toLowerCase() : commandLine.replaceAll('\\', '/'),
      executable,
      platform,
    )) return false
    return supportedBrowserExecutable(executable, platform)
  }
  return supportedBrowserExecutable(processInfo.executablePath, platform)
    || supportedBrowserExecutable(processInfo.processName, platform)
    || supportedBrowserCommandLine(commandLine, platform)
}

export function isOwnedDshProcess(processInfo, layout, port) {
  if (!processInfo) return false
  const platform = layout.platform ?? process.platform
  const commandLine = platform === 'win32'
    ? String(processInfo.commandLine ?? '').replaceAll('/', '\\').toLowerCase()
    : String(processInfo.commandLine ?? '').replaceAll('\\', '/')
  if (processInfo.executablePath && !sameComparablePath(processInfo.executablePath, layout.nodeExe, platform)) return false
  return commandIncludesComparablePath(commandLine, layout.nodeExe, platform)
    && commandIncludesComparablePath(commandLine, layout.hostBin, platform)
    && commandIncludesComparablePath(commandLine, layout.dshBin, platform)
    && commandLine.includes(`--port ${Number(port)}`)
}

export function isOwnedLauncherProcess(processInfo, layout) {
  if (!processInfo) return false
  const platform = layout.platform ?? process.platform
  const commandLine = platform === 'win32'
    ? String(processInfo.commandLine ?? '').replaceAll('/', '\\').toLowerCase()
    : String(processInfo.commandLine ?? '').replaceAll('\\', '/')
  if (processInfo.executablePath && !sameComparablePath(processInfo.executablePath, layout.nodeExe, platform)) return false
  return commandIncludesComparablePath(commandLine, layout.nodeExe, platform)
    && commandIncludesComparablePath(commandLine, layout.portableCli, platform)
}

export function queryWindowsProcess(pid, adapters = {}) {
  let processId
  try {
    processId = Number(pid)
  } catch {
    return null
  }
  if (!Number.isSafeInteger(processId) || processId <= 0) return null
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$utf8 = New-Object System.Text.UTF8Encoding($false)',
    '[Console]::OutputEncoding = $utf8',
    '$OutputEncoding = $utf8',
    `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${processId}\" -ErrorAction Stop`,
    'if ($null -ne $p) {',
    '  [pscustomobject]@{ executablePath=$p.ExecutablePath; commandLine=$p.CommandLine } | ConvertTo-Json -Compress',
    '}',
  ].join('; ')
  try {
    const execute = adapters.execute ?? execFileSync
    const powershell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const run = () => String(execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    }) ?? '').trim()
    // A loaded machine can stall PowerShell start-up past the timeout; one more attempt is cheap and safe.
    let output
    try { output = run() } catch (error) {
      if (error?.code !== 'ETIMEDOUT' && !error?.killed) throw error
      output = run()
    }
    if (!output) return null
    const parsed = JSON.parse(output)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.commandLine !== 'string' || !parsed.commandLine.trim()) {
      // CIM can retain a process row briefly after its command line disappears
      // during exit. Only a separate PID absence check may classify it as gone.
      const emptyCommand = parsed && !Array.isArray(parsed)
        && (parsed.commandLine === null || (typeof parsed.commandLine === 'string' && !parsed.commandLine.trim()))
      if (emptyCommand && !(adapters.pidExists ?? processExists)(processId)) return null
      throw new Error('Windows process query returned invalid process data.')
    }
    return parsed
  } catch (error) {
    throw new Error(`Could not inspect process ${processId} on Windows.`, { cause: error })
  }
}

export function queryWindowsBrowserProcesses(adapters = {}) {
  const script = [
    '$utf8 = New-Object System.Text.UTF8Encoding($false)',
    '[Console]::OutputEncoding = $utf8',
    '$OutputEncoding = $utf8',
    '$items = @(Get-CimInstance Win32_Process -Filter "Name = \'chrome.exe\' OR Name = \'msedge.exe\'" -ErrorAction SilentlyContinue | ForEach-Object {',
    '  [pscustomobject]@{ pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; processName=$_.Name; executablePath=$_.ExecutablePath; commandLine=$_.CommandLine }',
    '})',
    '$items | ConvertTo-Json -Compress',
  ].join('; ')
  try {
    const execute = adapters.execute ?? execFileSync
    const powershell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const output = execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    const parsed = output ? JSON.parse(output) : []
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch (error) {
    throw new Error('Could not inspect browser processes on Windows.', { cause: error })
  }
}

export function queryPosixBrowserProcesses(adapters = {}) {
  try {
    const execute = adapters.execute ?? execFileSync
    const output = execute('ps', ['-ww', '-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' })
    return output.split(/\r?\n/).map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)
      if (!match) return null
      const commandLine = match[4]
      const executablePath = commandLine.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)?.slice(1).find(Boolean) ?? ''
      return {
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        processGroupId: Number(match[3]),
        executablePath,
        commandLine,
      }
    }).filter(Boolean)
  } catch (error) {
    throw new Error('Could not inspect browser processes on macOS.', { cause: error })
  }
}

export function queryBrowserProcesses(platform = process.platform, adapters = {}) {
  return platform === 'win32' ? queryWindowsBrowserProcesses(adapters) : queryPosixBrowserProcesses(adapters)
}

export function queryPosixProcess(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return null
  try {
    const commandLine = execFileSync('ps', ['-ww', '-p', String(Number(pid)), '-o', 'command='], {
      encoding: 'utf8',
    }).trim()
    return commandLine ? { executablePath: '', commandLine } : null
  } catch {
    return null
  }
}

export function queryProcess(pid, platform = process.platform) {
  return platform === 'win32' ? queryWindowsProcess(pid) : queryPosixProcess(pid)
}

export function projectKey(cwd) {
  if (!cwd) throw new Error('cannot encode an empty workspace path')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character === '/' || character === '\\' || character === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) {
      readable += character
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

async function atomicWrite(filename, bytes) {
  await writeDataFileAtomic(filename, bytes)
}

async function readJson(filename, fallback = null) {
  try {
    return JSON.parse(await readFile(filename, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJsonAtomic(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true })
  await atomicWrite(filename, `${JSON.stringify(value, null, 2)}\n`)
}

function replaceExactStrings(value, before, after) {
  if (value === before) return after
  if (Array.isArray(value)) return value.map((item) => replaceExactStrings(item, before, after))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceExactStrings(item, before, after)]))
  }
  return value
}

async function migrateStorageJson(dshHome, before, after) {
  const storageDir = path.join(dshHome, 'storages')
  if (!existsSync(storageDir)) return 0
  let changed = 0
  for (const entry of await readdir(storageDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const filename = path.join(storageDir, entry.name)
    const parsed = await readJson(filename)
    const migrated = replaceExactStrings(parsed, before, after)
    if (JSON.stringify(migrated) === JSON.stringify(parsed)) continue
    await writeJsonAtomic(filename, migrated)
    changed += 1
  }
  return changed
}

function firstZstdFrameEnd(buffer) {
  let offset = 0
  if (buffer.length < 5 || buffer.readUInt32LE(0) !== 0xFD2FB528) throw new Error('session artifact has an invalid Zstandard header')
  offset += 4
  const descriptor = buffer.readUInt8(offset)
  offset += 1
  if ((descriptor & 24) !== 0) throw new Error('session artifact has an invalid Zstandard frame descriptor')
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 32) !== 0
  const checksum = (descriptor & 4) !== 0
  const dictionaryFlag = descriptor & 3
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  if (buffer.length - offset < remainingHeaderBytes) throw new Error('session artifact has an incomplete Zstandard frame header')
  offset += remainingHeaderBytes
  for (;;) {
    if (buffer.length - offset < 3) throw new Error('session artifact has an incomplete Zstandard block header')
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 3
    const blockSize = blockHeader >>> 3
    if (blockType === 3) throw new Error('session artifact has an invalid Zstandard block type')
    const payloadBytes = blockType === 1 ? 1 : blockSize
    if (buffer.length - offset < payloadBytes) throw new Error('session artifact has an incomplete Zstandard block')
    offset += payloadBytes
    if (lastBlock) break
  }
  if (checksum) {
    if (buffer.length - offset < 4) throw new Error('session artifact has an incomplete Zstandard checksum')
    offset += 4
  }
  return offset
}

export const SESSION_LOG_FILENAMES = Object.freeze(['session.jsonl.zstd', 'session.jsonl', 'session.v2.jsonl.zstd', 'session.v2.jsonl', 'session.v3.jsonl.zstd', 'session.v3.jsonl', 'session.v4.jsonl.zstd', 'session.v4.jsonl'])

export function relocateSessionHeaderBytes(source, before, after, compressed) {
  const frameEnd = compressed ? firstZstdFrameEnd(source) : source.length
  const decoded = compressed ? zstdDecompressSync(source.subarray(0, frameEnd)) : source
  const newline = decoded.indexOf(10)
  if (newline < 0) throw new Error('session artifact has no header')
  const header = JSON.parse(decoded.subarray(0, newline).toString('utf8'))
  if (header.cwd !== before) return source
  header.cwd = after
  const rest = decoded.subarray(newline + 1)
  const next = Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), rest])
  if (!compressed) return next
  const headerFrame = zstdCompressSync(next, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
  return Buffer.concat([headerFrame, source.subarray(frameEnd)])
}

async function migrateSessionHeader(filename, before, after, compressed) {
  const source = await readFile(filename)
  const migrated = relocateSessionHeaderBytes(source, before, after, compressed)
  if (migrated === source) return false
  await atomicWrite(filename, migrated)
  return true
}

async function migrateSessionDirectory(dshHome, before, after) {
  const root = path.join(dshHome, 'sessions')
  if (!existsSync(root)) return 0
  const sourceDir = path.join(root, projectKey(before))
  const targetDir = path.join(root, projectKey(after))
  await mkdir(targetDir, { recursive: true })

  if (existsSync(sourceDir) && comparable(sourceDir) !== comparable(targetDir)) {
    for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const sourceSession = path.join(sourceDir, entry.name)
      const targetSession = path.join(targetDir, entry.name)
      if (existsSync(targetSession)) throw new Error(`portable session migration collision: ${entry.name}`)
      await rename(sourceSession, targetSession)
    }
    await rmdir(sourceDir)
  }

  let changed = 0
  for (const entry of await readdir(targetDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const sessionDir = path.join(targetDir, entry.name)
    let migrated = false
    // Preview cores can retain legacy logs alongside their v2/v3/v4 session logs.
    // Update every existing header, without rewriting historical events.
    for (const name of SESSION_LOG_FILENAMES) {
      const filename = path.join(sessionDir, name)
      if (existsSync(filename) && await migrateSessionHeader(filename, before, after, name.endsWith('.zstd'))) migrated = true
    }
    if (migrated) changed += 1
  }
  return changed
}

export async function migratePortableRoot(layout) {
  await ensurePortableDirectories(layout)
  const previous = await readJson(layout.portableMeta, null)
  const current = { schemaVersion: 1, lastRoot: layout.root, workspace: layout.workspace }
  const oldWorkspaces = previous?.lastRoot
    ? [...new Set([previous.workspace || path.join(previous.lastRoot, 'workspace'), ...(previous.workspaceAliases || [])])]
    : []
  if (!previous?.lastRoot || sameComparablePath(previous.lastRoot, layout.root, layout.platform)) {
    // A running backend can still write the previous path spelling. Remember it
    // without moving its sessions; a later physical move must migrate both.
    const aliases = oldWorkspaces.filter((workspace) => workspace !== layout.workspace)
    if (aliases.length) current.workspaceAliases = aliases
    await writeJsonAtomic(layout.portableMeta, current)
    return { moved: false, sessionCount: 0, storageCount: 0 }
  }

  let storageCount = 0
  let sessionCount = 0
  for (const oldWorkspace of oldWorkspaces) {
    storageCount += await migrateStorageJson(layout.dshHome, oldWorkspace, layout.workspace)
    sessionCount += await migrateSessionDirectory(layout.dshHome, oldWorkspace, layout.workspace)
  }
  await writeJsonAtomic(layout.portableMeta, current)
  return { moved: true, sessionCount, storageCount }
}

export async function ensurePortableDirectories(layout) {
  await Promise.all([
    mkdir(layout.browserProfile, { recursive: true }),
    mkdir(layout.dshHome, { recursive: true }),
    mkdir(layout.logsDir, { recursive: true }),
    mkdir(layout.productStateDir, { recursive: true }),
    mkdir(layout.stateDir, { recursive: true }),
    mkdir(layout.workspace, { recursive: true }),
  ])
}

export async function listEnvironmentLayouts(layout) {
  const paths = layout.platform === 'win32' ? path.win32 : path.posix
  const environmentRoot = paths.join(layout.baseStateRoot, 'environments')
  const ids = [DEFAULT_ENVIRONMENT_ID]
  for (const entry of await readdir(environmentRoot, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return []
    throw error
  })) {
    if (!entry.isDirectory()) continue
    try {
      const id = normalizeEnvironmentId(entry.name)
      if (id !== DEFAULT_ENVIRONMENT_ID) ids.push(id)
    } catch {
      // Ignore unrelated directories instead of treating them as environments.
    }
  }
  return [...new Set(ids)].sort((left, right) => {
    if (left === DEFAULT_ENVIRONMENT_ID) return -1
    if (right === DEFAULT_ENVIRONMENT_ID) return 1
    return left.localeCompare(right)
  }).map((environmentId) => layoutForRoot(
    layout.root,
    layout.platform,
    environmentStateRoot(layout.baseStateRoot, environmentId, layout.platform),
    layout.immutableRoot,
    environmentId,
  ))
}

export async function findRunningPortableEnvironments(layout, adapters = {}) {
  const processQuery = adapters.processQuery ?? ((pid) => queryProcess(pid, layout.platform))
  const running = []
  for (const candidate of await listEnvironmentLayouts(layout)) {
    let state
    try {
      state = JSON.parse(await readFile(candidate.processState, 'utf8'))
    } catch { state = null }
    let backend = null
    if (state?.pid && state?.port) {
      const processInfo = processQuery(Number(state.pid), candidate, 'backend')
      if (isOwnedDshProcess(processInfo, candidate, Number(state.port))) {
        backend = { pid: Number(state.pid), port: Number(state.port) }
      }
    }

    let desktopPid = 0
    if (candidate.platform === 'win32' && candidate.desktopExe) {
      const desktopState = path.join(candidate.stateDir, 'desktop-host.pid')
      try { desktopPid = Number.parseInt((await readFile(desktopState, 'utf8')).trim(), 10) || 0 } catch { /* no native host */ }
      if (desktopPid > 0) {
        const desktopInfo = processQuery(desktopPid, candidate, 'desktop')
        if (!desktopInfo?.executablePath || !sameComparablePath(desktopInfo.executablePath, candidate.desktopExe, candidate.platform)) desktopPid = 0
      }
    }
    if (!backend && !desktopPid) continue
    running.push({
      environmentId: candidate.environmentId,
      pid: backend?.pid || 0,
      port: backend?.port || 0,
      desktopPid,
      stateRoot: candidate.stateRoot,
    })
  }
  return running
}

function processExists(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

async function acquireOwnedLauncherLock(layout, filename, busyMessage, adapters = {}) {
  await mkdir(path.dirname(filename), { recursive: true })
  const processQuery = adapters.processQuery ?? ((pid) => queryProcess(pid, layout.platform))
  const pidExists = adapters.pidExists ?? processExists

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(filename, 'wx')
      await handle.writeFile(`${process.pid}\n`)
      let released = false
      return async () => {
        if (released) return
        released = true
        await handle.close().catch(() => {})
        await rm(filename, { force: true }).catch(() => {})
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error

      const ownerPid = Number.parseInt((await readFile(filename, 'utf8').catch(() => '')).trim(), 10)
      // Product mutations may be owned by the host's settings route or plugin
      // CLI, not only portable-cli. Never steal their live lock based on argv.
      if (filename === layout.productOperationLock) {
        if (pidExists(ownerPid) || (!Number.isSafeInteger(ownerPid) && Date.now() - (await lstat(filename)).mtimeMs < 30000))
          throw new Error(busyMessage)
      }
      let owner = null
      try {
        owner = processQuery(ownerPid)
      } catch {
        owner = null
      }
      if (isOwnedLauncherProcess(owner, layout) || (!owner && pidExists(ownerPid))) {
        throw new Error(busyMessage)
      }

      const stale = `${filename}.stale-${process.pid}-${Date.now()}`
      try {
        await rename(filename, stale)
        await rm(stale, { force: true })
      } catch (reclaimError) {
        if (reclaimError?.code !== 'ENOENT') {
          throw new Error(busyMessage)
        }
      }
    }
  }
  throw new Error(busyMessage)
}

export async function acquireLaunchLock(layout, adapters = {}) {
  return acquireOwnedLauncherLock(
    layout,
    layout.launchLock,
    'Another portable launcher is already starting or stopping DSH.',
    adapters,
  )
}

export async function acquireProductMutationLock(layout, adapters = {}) {
  return acquireOwnedLauncherLock(
    layout,
    layout.productOperationLock,
    'The shared Portable components are being changed by another environment.',
    adapters,
  )
}

export async function acquireProductMutationLockWithWait(layout, waitForLockMs = 0, adapters = {}) {
  const timeout = Math.max(0, Number(waitForLockMs) || 0)
  const deadline = Date.now() + timeout
  while (true) {
    try {
      return await acquireProductMutationLock(layout, adapters)
    } catch (error) {
      if (!String(error?.message ?? error).includes('shared Portable components are being changed') || Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))))
    }
  }
}

export async function acquireLaunchLockWithWait(layout, waitForLockMs = 0, adapters = {}) {
  const timeout = Math.max(0, Number(waitForLockMs) || 0)
  const deadline = Date.now() + timeout
  while (true) {
    try {
      return await acquireLaunchLock(layout, adapters)
    } catch (error) {
      if (!String(error?.message ?? error).includes('Another portable launcher is already starting or stopping DSH.') || Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))))
    }
  }
}

const COMMUNITY_PLUGIN_MARKET_PACKAGES = ['dshmarket', 'dsh-market', '@dsh-market/dsh-market', '@dshmarket/dshmarket']

const DESKTOP_ONLY_PATCH_CONTENT = [
  '- insert:',
  '    - id: dsh-portable-desktop-bridge',
  "      name: '@wsl043/dsh-portable-desktop-bridge'",
  '# The official first-use Workspace lives under the system Documents folder. Point that lookup at the',
  '# portable state root so a first-use default stays inside the folder if it is ever created.',
  '- id: workspace-controller',
  '  config:',
  '    documentsDirectory: !!js process.env.DSH_PORTABLE_STATE_ROOT || undefined',
  '',
].join('\n')

function isCommunityMarketDisabledInPatch(patchText, packageName) {
  if (!patchText) return false
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match a YAML block referencing the community market id/name followed by disabled: true before the next list item.
  const blockPattern = new RegExp(`(?:^|\\n)[ \\t]*-[ \\t]+(?:id|name):[ \\t]*['"]?${escaped}['"]?(?:\\n(?![ \\t]*-[ \\t]).*)*?\\n[ \\t]+disabled:[ \\t]*true\\b`, 'm')
  return blockPattern.test(patchText)
}

function referencesCommunityMarketInYaml(yamlText, packageName) {
  if (!yamlText) return false
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const namePattern = new RegExp(`(?:^|\\n)[ \\t]*-?[ \\t]*name:[ \\t]*['"]?${escaped}(?:\\/[\\w.-]+)?['"]?(?:[ \\t]*#.*)?$`, 'm')
  return namePattern.test(yamlText)
}

function materializeDesktopOnlyPatch(layout, { exists = existsSync, mkdirFn = mkdirSync, writeFn = writeFileSync } = {}) {
  const staticPatch = path.join(path.dirname(layout.desktopBridgePatch), 'cordis.desktop-only.patch.yml')
  if (exists(staticPatch)) return staticPatch
  // Older cores that share the same shell contract do not bundle cordis.desktop-only.patch.yml.
  // Generate an equivalent desktop-only overlay inside the portable runtime state directory so
  // community dshmarket still takes precedence cleanly without breaking older cores.
  const targetDir = layout.processState ? path.dirname(layout.processState) : path.join(layout.dataDir, 'runtime')
  const generated = path.join(targetDir, 'cordis.desktop-only.patch.yml')
  try {
    mkdirFn(targetDir, { recursive: true })
    writeFn(generated, DESKTOP_ONLY_PATCH_CONTENT, 'utf8')
    return generated
  } catch {
    return null
  }
}

export function detectCommunityPluginMarket(layout, { profile = 'web', exists = existsSync, read = readFileSync } = {}) {
  const profileDir = path.join(layout.dshHome, 'profiles', profile)
  const declared = new Set()
  const manifestPath = path.join(profileDir, 'package.json')
  if (exists(manifestPath)) {
    try {
      const manifest = JSON.parse(read(manifestPath, 'utf8'))
      for (const name of [
        ...Object.keys(manifest?.dependencies ?? {}),
        ...Object.keys(manifest?.optionalDependencies ?? {}),
      ]) declared.add(name)
    } catch {}
  }
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  let patchText = ''
  if (exists(patchPath)) {
    try { patchText = read(patchPath, 'utf8') } catch {}
  }
  const configPath = path.join(profileDir, 'cordis.yml')
  let configText = ''
  if (exists(configPath)) {
    try { configText = read(configPath, 'utf8') } catch {}
  }
  for (const name of COMMUNITY_PLUGIN_MARKET_PACKAGES) {
    const installedPath = path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
    const present = declared.has(name)
      || exists(installedPath)
      || referencesCommunityMarketInYaml(configText, name)
      || referencesCommunityMarketInYaml(patchText, name)
    if (!present) continue
    if (isCommunityMarketDisabledInPatch(patchText, name) || isCommunityMarketDisabledInPatch(configText, name)) continue
    return name
  }
  return null
}

export function resolveDesktopBridgePatch(layout, { profile = 'web', env = process.env, exists = existsSync, read = readFileSync, mkdirFn = mkdirSync, writeFn = writeFileSync } = {}) {
  const rawMode = String(env?.DSH_PORTABLE_MARKET_MODE ?? 'auto').trim().toLowerCase()
  const mode = ['auto', 'builtin', 'community', 'off'].includes(rawMode) ? rawMode : 'auto'

  if (mode === 'builtin') {
    return { patch: layout.desktopBridgePatch, mode, marketDisabled: false, reason: 'explicit-builtin', communityMarket: null }
  }
  if (mode === 'community' || mode === 'off') {
    const desktopOnly = materializeDesktopOnlyPatch(layout, { exists, mkdirFn, writeFn })
    if (desktopOnly) {
      return { patch: desktopOnly, mode, marketDisabled: true, reason: `explicit-${mode}`, communityMarket: null }
    }
    return { patch: layout.desktopBridgePatch, mode, marketDisabled: false, reason: 'desktop-only-patch-missing', communityMarket: null }
  }
  const communityMarket = detectCommunityPluginMarket(layout, { profile, exists, read })
  if (communityMarket) {
    const desktopOnly = materializeDesktopOnlyPatch(layout, { exists, mkdirFn, writeFn })
    if (desktopOnly) {
      return { patch: desktopOnly, mode, marketDisabled: true, reason: 'community-market-detected', communityMarket }
    }
  }
  return { patch: layout.desktopBridgePatch, mode, marketDisabled: false, reason: 'default-builtin', communityMarket }
}

export const PORT_RANGE = Object.freeze({ first: DEFAULT_PORT, last: MAX_PORT })
