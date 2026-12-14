import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { writeJsonAtomic } from './portable-core.mjs'
import { validateArchiveEntries } from './update-core.mjs'

const execFileAsync = promisify(execFile)
const UPDATE_SCHEMA_VERSION = 1
const UPDATE_OPERATION_MAX_AGE_MS = 24 * 60 * 60 * 1000
const UPDATE_OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UPDATE_LICENSE_FILES = [
  'COMPONENTS.json',
  'DeepSeek-Harness-LICENSE.txt',
  'DeepSeek-Harness-THIRD_PARTY_NOTICES.md',
  'dsh-market-LICENSE.txt',
  'pnpm-LICENSE.txt',
]

// Fields of COMPONENTS.json that describe the installed shell rather than the runtime inside the capsule. A core
// qualified on another Portable version must not rewrite them: the shell on disk did not change, and the product update
// check, the fingerprint and the about page all read this file. The default plugin list is one of them: the archives
// sit beside the launcher (default-plugins/), and the launcher checks every entry against its own pinned table.
const SHELL_IDENTITY_KEYS = [
  'portableVersion', 'releaseChannel', 'updaterSchema', 'shellSchema', 'shellFingerprint', 'shellContract',
  'defaultPlugins', 'nodeVersion', 'nodeSha256', 'webView2Package', 'webView2Version', 'webView2Sha256', 'windowsNotificationRuntime',
]

async function readJson(filename, fallback = null) {
  try {
    return JSON.parse(await readFile(filename, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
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
    // Minimal distributions and WSL images ship without unzip; fail before touching the staging area with a
    // coded error the UI can explain, instead of a generic spawn ENOENT.
    const unzip = async (args, options) => {
      try {
        return await exec('unzip', args, options)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        throw Object.assign(new Error('Installing this update on Linux requires the system unzip command.', { cause: error }), {
          code: 'UPDATE_LINUX_UNZIP_MISSING',
        })
      }
    }
    const listed = await unzip(['-Z1', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    validateArchiveEntries(String(listed.stdout ?? listed).split(/\r?\n/))
    await mkdir(path.dirname(stagedRoot), { recursive: true })
    await unzip(['-q', archive, '-d', stagedRoot], { encoding: 'utf8' })
    return stagedRoot
  }
  const listed = await exec('tar', ['-t', '-f', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  validateArchiveEntries(String(listed.stdout ?? listed).split(/\r?\n/))
  await mkdir(path.dirname(stagedRoot), { recursive: true })
  await exec('ditto', ['-x', '-k', archive, stagedRoot], { encoding: 'utf8' })
  return stagedRoot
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

    const checkedCandidate = path.resolve(canonicalRoot, entry.name)
    const checkedRelative = path.relative(canonicalRoot, checkedCandidate)
    if (!checkedRelative || checkedRelative === '..' || checkedRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(checkedRelative) || path.dirname(checkedCandidate) !== canonicalRoot) continue
    await rm(checkedCandidate, { recursive: true, force: false })
    removed.push(entry.name)
  }
  return { removed, deferred: false }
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
    || (metadata.dshCommit && stagedComponents.dshCommit !== metadata.dshCommit)
    || (metadata.dshPackageSetSha256 && stagedComponents.dshPackageSetSha256 !== metadata.dshPackageSetSha256)) {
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
    || (metadata.dshCommit && stagedComponents.dshCommit !== metadata.dshCommit)
    || (metadata.dshPackageSetSha256 && stagedComponents.dshPackageSetSha256 !== metadata.dshPackageSetSha256)) {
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
