import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { installOfficialPnpmRecovery } from './pnpm-service.mjs'

export const name = 'dsh-portable-desktop-bridge'
export const inject = ['webServer']

const MAX_BODY = 16 * 1024
const execFileAsync = promisify(execFile)

function sendJson(response, status, value) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function sameOrigin(request) {
  const remote = String(request.socket?.remoteAddress || '')
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return false
  const origin = String(request.headers?.origin || '')
  if (!origin) return true
  try {
    const url = new URL(origin)
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase()) && url.host === request.headers.host
  } catch { return false }
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('request too large')
    chunks.push(chunk)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase())
}

export function normalizeCustomUpdateMirror(value) {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) return ''
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) throw new Error('Custom update mirror must not contain whitespace or control characters.')
  if (/[?#]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(trimmed)) {
    throw new Error('Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.')
  }
  let parsed
  try { parsed = new URL(trimmed) } catch {
    throw new Error('Custom update mirror must be a valid HTTPS URL.')
  }
  const protocolAllowed = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!protocolAllowed || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.')
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

function readSettings(filename) {
  let source = {}
  try { source = JSON.parse(readFileSync(filename, 'utf8')) } catch {}
  const legacyUpdateCheck = source.updateCheckEnabled === true
  const productUpdateCheckEnabled = typeof source.productUpdateCheckEnabled === 'boolean'
    ? source.productUpdateCheckEnabled
    : legacyUpdateCheck
  const engineUpdateCheckEnabled = typeof source.engineUpdateCheckEnabled === 'boolean'
    ? source.engineUpdateCheckEnabled
    : legacyUpdateCheck
  let customUpdateMirror = ''
  try { customUpdateMirror = normalizeCustomUpdateMirror(source.customUpdateMirror) } catch {}
  return {
    ...source,
    schemaVersion: 2,
    updateCheckEnabled: productUpdateCheckEnabled,
    productUpdateCheckEnabled,
    engineUpdateCheckEnabled,
    updateChannel: 'stable',
    taskNotificationsEnabled: source.taskNotificationsEnabled !== false,
    closeBehavior: source.closeBehavior === 'exit' ? 'exit' : 'tray',
    keepCacheInPortableFolder: source.keepCacheInPortableFolder === true,
    customUpdateMirror,
  }
}

function readJsonFile(filename) {
  try { return JSON.parse(readFileSync(filename, 'utf8')) } catch { return null }
}

const WINDOWS_RENAME_WAIT = new Int32Array(new SharedArrayBuffer(4))

export function writeSettings(filename, settings) {
  mkdirSync(path.dirname(filename), { recursive: true })
  const temporary = `${filename}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(fd, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    try { fsyncSync(fd) } catch {}
  } finally {
    try { closeSync(fd) } catch {}
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temporary, filename)
        break
      } catch (error) {
        if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || attempt >= 24) {
          throw error
        }
        Atomics.wait(WINDOWS_RENAME_WAIT, 0, 0, 8)
      }
    }
  } finally {
    try { unlinkSync(temporary) } catch {}
  }
}

export function buildPortableCliEnv(baseStateRoot, sourceEnv = process.env, { initialMirror = '', mirrorUpdatedInSession = false } = {}) {
  const settings = readSettings(path.join(baseStateRoot, 'data', 'launcher-settings.json'))
  const childEnv = {
    ...sourceEnv,
    DSH_PORTABLE_STATE_ROOT: baseStateRoot,
    DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot,
  }
  const existingMirrorEnv = String(childEnv.DSH_PORTABLE_UPDATE_MIRRORS ?? '').trim()
  const mirrorsDisabledByEnv = /^(off|none|0|false)$/i.test(existingMirrorEnv)
  if (!mirrorsDisabledByEnv) {
    const mirrorCameFromInitialSettings = Boolean(initialMirror) && existingMirrorEnv === initialMirror
    if (mirrorUpdatedInSession || mirrorCameFromInitialSettings || !existingMirrorEnv) {
      if (settings.customUpdateMirror) childEnv.DSH_PORTABLE_UPDATE_MIRRORS = settings.customUpdateMirror
      else delete childEnv.DSH_PORTABLE_UPDATE_MIRRORS
    }
  }
  return childEnv
}

async function defaultRunCli(root, baseStateRoot, environmentId, args, envState = {}) {
  const forwarded = environmentId === 'default' ? args : [...args, '--environment', environmentId]
  const childEnv = buildPortableCliEnv(baseStateRoot, process.env, envState)
  const { stdout = '' } = await execFileAsync(process.execPath, [path.join(root, 'launcher', 'runtime-entry.mjs'), 'portable-cli.mjs', ...forwarded], {
    cwd: root,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  })
  const output = stdout.trim()
  return output ? JSON.parse(output.split(/\r?\n/).at(-1)) : {}
}

export async function windowsNotificationAvailability() {
  if (process.platform !== 'win32') return { status: 'not-windows' }
  try {
    const { stdout = '' } = await execFileAsync('reg.exe', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications',
      '/v', 'ToastEnabled',
    ], { encoding: 'utf8', windowsHide: true, timeout: 3000 })
    const match = /ToastEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout)
    return { status: match && Number.parseInt(match[1], 16) === 0 ? 'disabled-system' : 'available' }
  } catch {
    // Windows normally omits the value when notifications use their default.
    return { status: 'available' }
  }
}

const ENVIRONMENT_ID = /^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$/
const RESERVED_ENVIRONMENT_ID = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function validEnvironmentId(value) {
  return ENVIRONMENT_ID.test(String(value || '')) && !RESERVED_ENVIRONMENT_ID.test(String(value || ''))
}

function readEnvironmentRegistry(filename) {
  const value = readJsonFile(filename)
  const items = Array.isArray(value?.environments) ? value.environments : []
  return {
    schemaVersion: 1,
    environments: items
      .map(item => ({ id: String(item?.id || ''), name: String(item?.name || '').trim() }))
      .filter(item => validEnvironmentId(item.id) && item.id !== 'default' && item.name),
  }
}

function environmentSnapshot(baseStateRoot, currentEnvironment, registryFile) {
  const registry = readEnvironmentRegistry(registryFile)
  const names = new Map(registry.environments.map(item => [item.id, item.name]))
  const ids = new Set(['default'])
  try {
    for (const entry of readdirSync(path.join(baseStateRoot, 'environments'), { withFileTypes: true })) {
      if (entry.isDirectory() && validEnvironmentId(entry.name) && entry.name !== 'default') ids.add(entry.name)
    }
  } catch {}
  return {
    current: currentEnvironment,
    items: [...ids]
      .map(id => ({ id, name: id === 'default' ? '' : names.get(id) || id }))
      .sort((left, right) => left.id === 'default' ? -1 : right.id === 'default' ? 1 : left.name.localeCompare(right.name)),
  }
}

function createEnvironment(baseStateRoot, registryFile, requestedName) {
  const name = String(requestedName || '').trim()
  if (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('environment name must contain 1-40 visible characters')
  const current = environmentSnapshot(baseStateRoot, 'default', registryFile)
  if (current.items.some(item => (item.name || item.id).localeCompare(name, undefined, { sensitivity: 'accent' }) === 0))
    throw new Error('an environment with this name already exists')
  let id = name.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 32)
  if (!validEnvironmentId(id) || id === 'default') id = `env-${randomBytes(5).toString('hex')}`
  const environmentRoot = path.join(baseStateRoot, 'environments')
  while (current.items.some(item => item.id === id)) id = `env-${randomBytes(5).toString('hex')}`
  const target = path.join(environmentRoot, id)
  mkdirSync(path.join(target, 'data'), { recursive: true })
  mkdirSync(path.join(target, 'workspace'), { recursive: true })
  const registry = readEnvironmentRegistry(registryFile)
  registry.environments.push({ id, name })
  writeSettings(registryFile, registry)
  return { id, name }
}

function encryptedDataPackage(filename) {
  const descriptor = openSync(path.resolve(filename), 'r')
  try {
    const magic = Buffer.alloc(8)
    if (readSync(descriptor, magic, 0, magic.length, 0) !== magic.length) throw new Error('The data package is incomplete.')
    if (magic.equals(Buffer.from('DSHDAT1E'))) return true
    if (magic.equals(Buffer.from('DSHDAT1U'))) return false
    throw new Error('Unsupported DSH-Portable data package.')
  } finally { closeSync(descriptor) }
}

function temporaryPasswordFile(stateRoot, password) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('password must contain at least 8 characters')
  const runtime = path.join(stateRoot, 'data', 'runtime')
  mkdirSync(runtime, { recursive: true })
  const filename = path.join(runtime, `data-password-${process.pid}-${randomBytes(8).toString('hex')}.txt`)
  writeFileSync(filename, password, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return filename
}

export function mountPortableRoutes(webServer, options = {}) {
  const root = path.resolve(options.root || process.env.DSH_PORTABLE_ROOT || path.join(import.meta.dirname, '..', '..'))
  const stateRoot = path.resolve(options.stateRoot || process.env.DSH_PORTABLE_STATE_ROOT || root)
  const currentEnvironment = String(options.environmentId || process.env.DSH_PORTABLE_ENVIRONMENT || 'default')
  const baseStateRoot = path.resolve(options.baseStateRoot || process.env.DSH_PORTABLE_BASE_STATE_ROOT
    || (currentEnvironment === 'default' ? stateRoot : path.dirname(path.dirname(stateRoot))))
  const environmentRegistryFile = path.join(baseStateRoot, 'data', 'environment-registry.json')
  const settingsFile = path.join(baseStateRoot, 'data', 'launcher-settings.json')
  const initialMirror = readSettings(settingsFile).customUpdateMirror
  let mirrorUpdatedInSession = false
  const componentsFile = path.join(root, 'licenses', 'COMPONENTS.json')
  const repairRequest = path.join(stateRoot, 'data', 'runtime', 'repair-requested.json')
  const repairResult = path.join(stateRoot, 'data', 'runtime', 'repair-result.json')
  const updateResult = path.join(stateRoot, 'data', 'runtime', 'last-update-result.json')
  const runCli = options.runCli || ((args) => defaultRunCli(root, baseStateRoot, currentEnvironment, args, {
    initialMirror,
    mirrorUpdatedInSession,
  }))
  // The catalog is read by the CLI process, which follows the system proxy; this host process must not, because
  // its own traffic (model requests) keeps the user's routing.
  // Share only reads that are already running in this environment. There is no result TTL:
  // a later refresh still reaches the CLI, and manual checks never join a cached/background check.
  const updateReads = new Map()
  const runUpdateRead = args => {
    const key = JSON.stringify(args)
    if (!updateReads.has(key)) updateReads.set(key, Promise.resolve().then(() => runCli(args)).finally(() => updateReads.delete(key)))
    return updateReads.get(key)
  }
  const listVersions = scope => runUpdateRead(['list-updates', '--scope', scope, '--json', '--wait-for-lock-ms', '10000'])
  const probeNotifications = options.notificationAvailability || windowsNotificationAvailability
  let notificationProbe = null
  const notificationAvailability = () => {
    if (!notificationProbe) notificationProbe = Promise.resolve().then(probeNotifications).finally(() => { notificationProbe = null })
    return notificationProbe
  }
  const disposers = []
  const register = route => disposers.push(webServer.register(route))
  register({ kind: 'exact', path: '/dsh-portable/settings', handler: async (request, response) => {
    if (request.method === 'GET') return sendJson(response, 200, {
      settings: readSettings(settingsFile),
      versions: (() => {
        const components = readJsonFile(componentsFile)
        return {
          portable: String(components?.portableVersion || ''),
          engine: String(components?.dshVersion || ''),
        }
      })(),
      lastRepair: readJsonFile(repairResult),
      lastUpdate: readJsonFile(updateResult),
      // The core the user chose and why it is not installed yet, so the updates page can say so after a full-package update.
      coreRestore: (() => {
        const raw = readJsonFile(settingsFile)
        if (typeof raw?.preferredCore !== 'string' || !raw.preferredCore) return null
        const record = raw.coreRestore?.version === raw.preferredCore ? raw.coreRestore : null
        return { preferredCore: raw.preferredCore, status: typeof record?.status === 'string' ? record.status : null }
      })(),
      // New clients fetch the OS status separately; preserve older client behavior.
      notificationAvailability: request.headers?.['x-dsh-portable-settings'] === 'local-only'
        ? { status: 'unknown' } : await notificationAvailability(),
      workspacePath: path.join(stateRoot, 'workspace'),
      environments: environmentSnapshot(baseStateRoot, currentEnvironment, environmentRegistryFile),
    })
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      const body = await readJson(request)
      const current = readSettings(settingsFile)
      if (typeof body.updateCheckEnabled === 'boolean') current.productUpdateCheckEnabled = body.updateCheckEnabled
      if (typeof body.productUpdateCheckEnabled === 'boolean') current.productUpdateCheckEnabled = body.productUpdateCheckEnabled
      if (typeof body.engineUpdateCheckEnabled === 'boolean') current.engineUpdateCheckEnabled = body.engineUpdateCheckEnabled
      current.updateCheckEnabled = current.productUpdateCheckEnabled
      if (typeof body.taskNotificationsEnabled === 'boolean') current.taskNotificationsEnabled = body.taskNotificationsEnabled
      if (body.closeBehavior === 'tray' || body.closeBehavior === 'exit') current.closeBehavior = body.closeBehavior
      if (typeof body.keepCacheInPortableFolder === 'boolean') current.keepCacheInPortableFolder = body.keepCacheInPortableFolder
      if (Object.hasOwn(body, 'customUpdateMirror')) {
        current.customUpdateMirror = normalizeCustomUpdateMirror(body.customUpdateMirror)
        mirrorUpdatedInSession = true
      }
      writeSettings(settingsFile, current)
      sendJson(response, 200, { settings: current })
    } catch (error) { sendJson(response, 400, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/environments', handler: async (request, response) => {
    if (request.method === 'GET') return sendJson(response, 200, environmentSnapshot(baseStateRoot, currentEnvironment, environmentRegistryFile))
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      const body = await readJson(request)
      const created = createEnvironment(baseStateRoot, environmentRegistryFile, body.name)
      sendJson(response, 201, { created, ...environmentSnapshot(baseStateRoot, currentEnvironment, environmentRegistryFile) })
    } catch (error) { sendJson(response, 400, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/check-update', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      const body = await readJson(request)
      if (!['product', 'engine'].includes(body.scope)) return sendJson(response, 400, { error: 'invalid update scope' })
      const args = ['check-update', '--scope', body.scope, '--json']
      if (body.background !== true) args.push('--force')
      args.push('--wait-for-lock-ms', '10000')
      sendJson(response, 200, await runUpdateRead(args))
    } catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/engine-versions', handler: async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try { sendJson(response, 200, await listVersions('engine')) }
    catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/product-versions', handler: async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try { sendJson(response, 200, await listVersions('product')) }
    catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/doctor', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try { sendJson(response, 200, await runCli(['doctor', '--json'])) }
    catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/notification-status', handler: async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' })
    try { sendJson(response, 200, await notificationAvailability()) }
    catch { sendJson(response, 200, { status: 'unknown' }) }
  } })

  let storageProbe = null
  register({ kind: 'exact', path: '/dsh-portable/storage', handler: async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      if (!storageProbe) storageProbe = import(pathToFileURL(path.join(root, 'launcher', 'storage-report.mjs')).href)
        .then(module => module.inspectStorage(stateRoot)).finally(() => { storageProbe = null })
      sendJson(response, 200, await storageProbe)
    } catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  let storageCleanup = null
  register({ kind: 'exact', path: '/dsh-portable/storage-clean', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      if (!storageCleanup) storageCleanup = import(pathToFileURL(path.join(root, 'launcher', 'storage-maintenance.mjs')).href)
        .then(module => module.cleanRetainedStorage({ root, stateRoot, baseStateRoot, runtimeRoot: process.env.DSH_PORTABLE_RUNTIME_ROOT || root }))
        .finally(() => { storageCleanup = null })
      sendJson(response, 200, await storageCleanup)
    } catch { sendJson(response, 500, { error: 'Storage maintenance is unavailable.' }) }
  } })

  let dependencyCleanup = null
  register({ kind: 'exact', path: '/dsh-portable/plugin-cache-clean', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      if (!dependencyCleanup) dependencyCleanup = import(pathToFileURL(path.join(root, 'launcher', 'store-maintenance.mjs')).href)
        .then(module => module.cleanPluginStores({ root, stateRoot,
          baseStateRoot,
          runtimeRoot: process.env.DSH_PORTABLE_RUNTIME_ROOT || root }))
        .finally(() => { dependencyCleanup = null })
      sendJson(response, 200, await dependencyCleanup)
    } catch (error) {
      const code = /^STORE_[A-Z_]+$/.test(error?.code || '') ? error.code : 'STORE_MAINTENANCE_FAILED'
      sendJson(response, 409, { code, error: 'Dependency cleanup did not complete. Existing plugins and recovery material were retained.' })
    }
  } })

  register({ kind: 'exact', path: '/dsh-portable/repair', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    mkdirSync(path.dirname(repairRequest), { recursive: true })
    writeFileSync(repairRequest, `${JSON.stringify({ schemaVersion: 1, requestedAt: new Date().toISOString() })}\n`, { mode: 0o600 })
    sendJson(response, 202, { scheduled: true, appliesOnNextStart: true })
  } })

  register({ kind: 'exact', path: '/dsh-portable/support-report', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    try {
      const body = await readJson(request)
      const requestedOutput = typeof body.output === 'string' ? body.output.trim() : ''
      if (!requestedOutput || !path.isAbsolute(requestedOutput)) return sendJson(response, 400, { error: 'output path must be absolute' })
      sendJson(response, 200, await runCli(['support-report', '--json', '--output', requestedOutput]))
    }
    catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
  } })

  register({ kind: 'exact', path: '/dsh-portable/data-export', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    let passwordFile = ''
    try {
      const body = await readJson(request)
      const kind = body.kind === 'private' ? 'private' : body.kind === 'standard' ? 'standard' : ''
      if (!kind) return sendJson(response, 400, { error: 'invalid data package kind' })
      const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z')
      const requestedOutput = typeof body.output === 'string' ? body.output.trim() : ''
      if (requestedOutput && !path.isAbsolute(requestedOutput)) return sendJson(response, 400, { error: 'output path must be absolute' })
      const output = requestedOutput || path.join(stateRoot, 'data', 'backups', `DSH-Portable-${kind}-${stamp}.dshdata`)
      mkdirSync(path.dirname(output), { recursive: true })
      if (body.scope !== undefined && !['full', 'data-only'].includes(body.scope)) return sendJson(response, 400, { error: 'invalid migration scope' })
      const categories = body.scope === 'data-only' ? 'settings,sessions' : 'settings,sessions,plugins,credentials'
      const args = ['backup-data', '--json', '--categories', categories, '--output', output]
      if (kind === 'standard') args.push('--allow-unencrypted-credentials')
      if (kind === 'private') {
        if (typeof body.password !== 'string' || body.password.length < 8)
          return sendJson(response, 400, { error: 'password must contain at least 8 characters' })
        passwordFile = temporaryPasswordFile(stateRoot, body.password)
        args.push('--password-file', passwordFile)
      }
      sendJson(response, 200, await runCli(args))
    } catch (error) { sendJson(response, 500, { error: String(error?.message || error) }) }
    finally { if (passwordFile) try { unlinkSync(passwordFile) } catch {} }
  } })

  register({ kind: 'exact', path: '/dsh-portable/data-inspect', handler: async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' })
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    let passwordFile = ''
    try {
      const body = await readJson(request)
      const input = typeof body.input === 'string' ? body.input.trim() : ''
      if (!input || !path.isAbsolute(input)) return sendJson(response, 400, { error: 'input path must be absolute' })
      const encrypted = encryptedDataPackage(input)
      if (encrypted && !body.password) return sendJson(response, 401, { requiresPassword: true, encrypted: true })
      const args = ['inspect-data', '--input', input, '--json']
      if (encrypted) {
        passwordFile = temporaryPasswordFile(stateRoot, body.password)
        args.push('--password-file', passwordFile)
      }
      sendJson(response, 200, { ...(await runCli(args)), input, encrypted })
    } catch (error) { sendJson(response, 400, { error: String(error?.message || error) }) }
    finally { if (passwordFile) try { unlinkSync(passwordFile) } catch {} }
  } })

  return () => { for (const dispose of disposers.reverse()) dispose?.() }
}

// The official first-use step creates a default Workspace under the system Documents folder when the
// registry and Session history are both empty. Registering the portable workspace first keeps a new
// folder's first Workspace and Session inside the folder, where root moves already migrate it.
export async function registerPortableWorkspace(registry, sessions, stateRoot = process.env.DSH_PORTABLE_STATE_ROOT) {
  if (!stateRoot) return false
  if (registry.list().length > 0 || sessions.list().length > 0) return false
  await registry.create(path.join(stateRoot, 'workspace'))
  return true
}

const DEFAULT_MARKET_FETCH_TIMEOUT_MS = 15000
const RECOMMENDED_MARKET_FETCH_TIMEOUT_MS = 60000

function attachDiagnosticMessage(error, enrichedMessage) {
  if (typeof error.message === 'string' && error.message === enrichedMessage) return error
  try {
    const own = Object.getOwnPropertyDescriptor(error, 'message')
    if (Object.isExtensible(error) && (!own || own.configurable)) {
      Object.defineProperty(error, 'message', {
        value: enrichedMessage,
        writable: true,
        enumerable: false,
        configurable: true,
      })
      if (error.message === enrichedMessage) return error
    }
  } catch {}
  const fallback = new Error(enrichedMessage, { cause: error })
  if (typeof error.name === 'string' && error.name) fallback.name = error.name
  if (typeof error.code === 'string' && error.code) fallback.code = error.code
  if (error.details && typeof error.details === 'object') {
    try { fallback.details = { ...error.details } } catch {}
  }
  return fallback
}

const MARKET_INDEX_FRESH_TTL_MS = 30 * 60 * 1000
const MARKET_INDEX_STALE_TTL_MS = 24 * 60 * 60 * 1000
const MARKET_DIAGNOSTICS_FLAG = Symbol.for('dsh.portable.marketDiagnosticsInstalled')
const AWESOME_INDEX_PRIMARY_URL = 'https://cdn.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'
const AWESOME_INDEX_FALLBACK_URLS = Object.freeze([
  'https://fastly.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json',
  'https://gcore.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json',
  'https://raw.githubusercontent.com/WSL043/DSH-Portable-Updates/market-index/awesome-index.json',
])

function isRetryableMarketFetchError(error) {
  if (!error || typeof error !== 'object') return false
  const rawReason = String(error?.details?.reason || error?.message || error)
  if (/Plugin market disposed/i.test(rawReason)) return false
  if (/\bredirect\b/i.test(rawReason) || /\bexceeds\s+\d+\s+bytes\b/i.test(rawReason)) return false
  return error?.cause?.name === 'TimeoutError'
    || error?.name === 'TimeoutError'
    || /\b(?:TimeoutError|AbortError|timed?\s*out|aborted due to timeout|fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|UND_ERR_|HTTP\s+(?:429|5\d\d))\b/i.test(rawReason)
}

function resolveMarketIndexCacheDir(options = {}) {
  if (options.cacheDir === null || options.cacheDir === false) return null
  if (typeof options.cacheDir === 'string' && options.cacheDir.trim()) {
    return path.resolve(options.cacheDir)
  }
  const baseStateRoot = String(
    options.baseStateRoot
    || process.env.DSH_PORTABLE_BASE_STATE_ROOT
    || process.env.DSH_PORTABLE_STATE_ROOT
    || '',
  ).trim()
  if (!baseStateRoot) return null
  return path.join(path.resolve(baseStateRoot), 'data', 'cache', 'market-indexes')
}

const MARKET_INDEX_CACHE_PATH_MEMO = new Map()

function marketIndexCacheFile(cacheDir, url) {
  const memoKey = `${cacheDir}\0${url}`
  let filename = MARKET_INDEX_CACHE_PATH_MEMO.get(memoKey)
  if (filename !== undefined) return filename
  const key = createHash('sha256').update(String(url)).digest('hex')
  filename = path.join(cacheDir, `${key}.json`)
  if (MARKET_INDEX_CACHE_PATH_MEMO.size >= 64) {
    const oldest = MARKET_INDEX_CACHE_PATH_MEMO.keys().next().value
    if (oldest !== undefined) MARKET_INDEX_CACHE_PATH_MEMO.delete(oldest)
  }
  MARKET_INDEX_CACHE_PATH_MEMO.set(memoKey, filename)
  return filename
}

const MARKET_INDEX_MEMORY_CACHE_LIMIT = 8

function rememberMarketIndex(memoryCache, key, entry) {
  if (!memoryCache) return
  if (memoryCache.has(key)) memoryCache.delete(key)
  memoryCache.set(key, entry)
  if (memoryCache.size > MARKET_INDEX_MEMORY_CACHE_LIMIT) {
    const oldest = memoryCache.keys().next().value
    if (oldest !== undefined) memoryCache.delete(oldest)
  }
}

async function readMarketIndexCache(cacheDir, url, maxBytes, memoryCache = null) {
  if (!cacheDir) return null
  const key = String(url)
  const filename = marketIndexCacheFile(cacheDir, key)
  try {
    const info = await stat(filename)
    if (!info.isFile() || info.size <= 0 || info.size > Math.max(maxBytes, 16 * 1024 * 1024) + 1024 * 1024) {
      memoryCache?.delete(key)
      return null
    }
    const inMemory = memoryCache?.get(key)
    if (inMemory && inMemory.mtimeMs === info.mtimeMs && inMemory.size === info.size) {
      return { cachedAt: inMemory.cachedAt, data: inMemory.data }
    }
    const parsed = JSON.parse(await readFile(filename, 'utf8'))
    if (parsed?.schemaVersion !== 1 || parsed?.url !== key
      || !Number.isFinite(Number(parsed?.cachedAt))
      || !parsed?.data || typeof parsed.data !== 'object') {
      memoryCache?.delete(key)
      return null
    }
    const entry = { cachedAt: Number(parsed.cachedAt), data: parsed.data, mtimeMs: info.mtimeMs, size: info.size }
    rememberMarketIndex(memoryCache, key, entry)
    return { cachedAt: entry.cachedAt, data: entry.data }
  } catch {
    memoryCache?.delete(key)
    return null
  }
}

async function writeMarketIndexCache(cacheDir, url, data, now = Date.now(), memoryCache = null) {
  if (!cacheDir || !data || typeof data !== 'object') return
  const key = String(url)
  const filename = marketIndexCacheFile(cacheDir, key)
  const tempFile = `${filename}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await mkdir(cacheDir, { recursive: true })
    await writeFile(tempFile, JSON.stringify({ schemaVersion: 1, url: key, cachedAt: now, data }), 'utf8')
    await rename(tempFile, filename)
    if (memoryCache) {
      const info = await stat(filename)
      rememberMarketIndex(memoryCache, key, { cachedAt: now, data, mtimeMs: info.mtimeMs, size: info.size })
    }
  } catch {
    await rm(tempFile, { force: true }).catch(() => {})
  }
}

function fallbackMarketIndexUrls(url, options = {}) {
  const normalized = String(url ?? '')
  if (options.fallbackUrls && typeof options.fallbackUrls === 'object' && Array.isArray(options.fallbackUrls[normalized])) {
    return options.fallbackUrls[normalized]
  }
  if (normalized === AWESOME_INDEX_PRIMARY_URL) return AWESOME_INDEX_FALLBACK_URLS
  if (normalized.startsWith('https://cdn.jsdelivr.net/')) {
    const suffix = normalized.slice('https://cdn.jsdelivr.net/'.length)
    return [
      `https://fastly.jsdelivr.net/${suffix}`,
      `https://gcore.jsdelivr.net/${suffix}`,
    ]
  }
  return []
}

function enrichMarketFetchError(error, timeoutMs, elapsedMs, maxBytes) {
  if (!error || typeof error !== 'object') return error
  const rawReason = String(error?.details?.reason || error?.message || error)
  if (/Plugin market disposed/i.test(rawReason)) return error
  const isTimeout = error?.cause?.name === 'TimeoutError'
    || error?.name === 'TimeoutError'
    || /\b(?:TimeoutError|AbortError|timed?\s*out|aborted due to timeout)\b/i.test(rawReason)
  const isNetwork = /\b(?:fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|UND_ERR_)/i.test(rawReason)
  const isTooLarge = /\bexceeds\s+\d+\s+bytes\b/i.test(rawReason)
  let diagnostic = ''
  if (isTimeout) {
    diagnostic = `Timed out after ${elapsedMs}ms (limit ${timeoutMs}ms). Large indexes such as awesome-index.json (~9.8 MB) may stall over slow or throttled CDNs; verify network/proxy connectivity or try a faster index URL.`
  } else if (isTooLarge) {
    diagnostic = `Index exceeds maximum allowed size (${maxBytes} bytes).`
  } else if (isNetwork) {
    diagnostic = `Network error after ${elapsedMs}ms while downloading index; verify network/proxy connectivity or try an alternative index URL.`
  }
  if (!diagnostic) return error
  if (error.details && typeof error.details === 'object' && typeof error.details.reason === 'string'
    && !error.details.reason.includes(diagnostic)) {
    try {
      const desc = Object.getOwnPropertyDescriptor(error.details, 'reason')
      if (!desc || desc.writable || desc.configurable) {
        error.details.reason = `${error.details.reason} — ${diagnostic}`
      }
    } catch {}
  }
  const baseMessage = typeof error.message === 'string' ? error.message : String(error)
  if (!baseMessage.includes(diagnostic)) {
    return attachDiagnosticMessage(error, `${baseMessage} (${diagnostic})`)
  }
  return error
}

export function installOfficialPluginMarketDiagnostics(pluginMarket, logger = null, options = {}) {
  if (typeof pluginMarket?.fetchIndex !== 'function') return undefined
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_MARKET_FETCH_TIMEOUT_MS
  const targetTimeout = options.recommendedTimeoutMs ?? RECOMMENDED_MARKET_FETCH_TIMEOUT_MS
  const freshTtlMs = Math.max(0, Number(options.freshTtlMs ?? MARKET_INDEX_FRESH_TTL_MS))
  const staleTtlMs = Math.max(freshTtlMs, Number(options.staleTtlMs ?? MARKET_INDEX_STALE_TTL_MS))
  const nowFn = typeof options.now === 'function' ? options.now : Date.now
  const cacheDir = resolveMarketIndexCacheDir(options)
  const config = pluginMarket.config
  let raisedTimeout = false
  if (config && typeof config === 'object' && config.fetchTimeoutMs === defaultTimeout && targetTimeout > defaultTimeout) {
    const descriptor = Object.getOwnPropertyDescriptor(config, 'fetchTimeoutMs')
    if (!descriptor || descriptor.writable || descriptor.set) {
      try {
        config.fetchTimeoutMs = targetTimeout
        raisedTimeout = config.fetchTimeoutMs === targetTimeout
      } catch {}
    }
  }
  const originalFetchIndex = pluginMarket.fetchIndex
  const inFlightForeground = new Map()
  const inFlightBackground = new Map()
  const memoryCache = new Map()
  let disposed = false

  async function fetchWithFallback(receiver, url, rest) {
    try {
      return await Reflect.apply(originalFetchIndex, receiver, [url, ...rest])
    } catch (primaryError) {
      if (disposed || !isRetryableMarketFetchError(primaryError)) throw primaryError
      const fallbacks = fallbackMarketIndexUrls(url, options)
      for (const fallbackUrl of fallbacks) {
        if (disposed) break
        logger?.warn?.(`plugin-market primary fetch failed for ${url}; trying fallback ${fallbackUrl}`)
        try {
          return await Reflect.apply(originalFetchIndex, receiver, [fallbackUrl, ...rest])
        } catch (fallbackError) {
          if (!isRetryableMarketFetchError(fallbackError)) throw fallbackError
        }
      }
      throw primaryError
    }
  }

  function triggerBackgroundRefresh(receiver, url, rest) {
    const key = String(url)
    if (disposed || !cacheDir || inFlightBackground.has(key) || inFlightForeground.has(key)) return
    const task = fetchWithFallback(receiver, url, rest)
      .then(fresh => {
        if (!disposed) return writeMarketIndexCache(cacheDir, url, fresh, nowFn(), memoryCache)
      })
      .catch(error => {
        if (!disposed) logger?.warn?.(`plugin-market background refresh skipped for ${url}: ${error?.message || error}`)
      })
      .finally(() => { inFlightBackground.delete(key) })
    inFlightBackground.set(key, task)
  }

  async function wrappedFetchIndex(url, ...rest) {
    const startedAt = nowFn()
    const timeoutMs = Number(this?.config?.fetchTimeoutMs) || targetTimeout
    const maxBytes = Number(this?.config?.maxBytes) || 128 * 1024 * 1024
    const key = String(url)
    const forceRefresh = Boolean(rest[0] && typeof rest[0] === 'object'
      && (rest[0].force === true || rest[0].forceRefresh === true || rest[0].bypassCache === true))
    const cached = cacheDir ? await readMarketIndexCache(cacheDir, url, maxBytes, memoryCache) : null
    if (!forceRefresh && cached) {
      const ageMs = Math.max(0, startedAt - cached.cachedAt)
      if (ageMs <= freshTtlMs) return cached.data
      if (ageMs <= staleTtlMs) {
        triggerBackgroundRefresh(this, url, rest)
        return cached.data
      }
    }

    let pending = inFlightForeground.get(key)
    if (!pending) {
      pending = (async () => {
        const fresh = await fetchWithFallback(this, url, rest)
        if (cacheDir && !disposed) await writeMarketIndexCache(cacheDir, url, fresh, nowFn(), memoryCache)
        return fresh
      })().finally(() => { inFlightForeground.delete(key) })
      inFlightForeground.set(key, pending)
    }

    try {
      return await pending
    } catch (error) {
      if (!disposed && cached?.data) {
        logger?.warn?.(`plugin-market fetch failed for ${url}; serving cached index (${error?.message || error})`)
        return cached.data
      }
      if (!disposed) {
        const elapsedMs = Math.max(0, nowFn() - startedAt)
        const enriched = enrichMarketFetchError(error, timeoutMs, elapsedMs, maxBytes)
        logger?.warn?.(`plugin-market fetch failed for ${url} after ${elapsedMs}ms (timeout=${timeoutMs}ms): ${enriched?.message || enriched}`)
        throw enriched
      }
      throw error
    }
  }
  pluginMarket.fetchIndex = wrappedFetchIndex
  globalThis[MARKET_DIAGNOSTICS_FLAG] = true
  return () => {
    disposed = true
    inFlightForeground.clear()
    inFlightBackground.clear()
    memoryCache.clear()
    if (pluginMarket.fetchIndex === wrappedFetchIndex) {
      pluginMarket.fetchIndex = originalFetchIndex
      delete globalThis[MARKET_DIAGNOSTICS_FLAG]
    }
    if (raisedTimeout && config?.fetchTimeoutMs === targetTimeout) {
      try { config.fetchTimeoutMs = defaultTimeout } catch {}
    }
  }
}

export function apply(ctx) {
  ctx.effect(() => mountPortableRoutes(ctx.webServer), 'dsh-portable: settings and maintenance routes')
  ctx.inject?.(['workspaceRegistry', 'sessions'], child => {
    registerPortableWorkspace(child.workspaceRegistry, child.sessions)
      .catch(error => child.logger?.('dsh-portable')?.warn?.(`portable workspace registration skipped: ${error?.message || error}`))
  })
  ctx.inject?.(['pluginManager'], child => {
    child.effect(() => installOfficialPnpmRecovery(child.pluginManager),
      'dsh-portable: official package manager release-age recovery')
  })
  ctx.inject?.(['pluginMarket'], child => {
    child.effect(() => installOfficialPluginMarketDiagnostics(child.pluginMarket, child.logger?.('dsh-portable')),
      'dsh-portable: official plugin market timeout and diagnostics')
  })
}
