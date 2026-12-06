import { timingSafeEqual } from 'node:crypto'
import { chmodSync, rmSync } from 'node:fs'
import http from 'node:http'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { acquireRuntimeLease } from './runtime-capsule.mjs'
import { appendStartupTrace, createStartupSubphaseTracker, traceFromEnvironment } from './startup-trace.mjs'
import { startRuntimeHealth, startStartupProfile } from './runtime-health.mjs'
import { startSourceCache } from './startup-source-cache.mjs'
import { scheduleHostMaintenance } from './host-maintenance.mjs'

const [dshBin, ...dshArgs] = process.argv.slice(2)
const controlPipe = process.env.DSH_PORTABLE_CONTROL_PIPE
const controlToken = process.env.DSH_PORTABLE_CONTROL_TOKEN
const runtimeRoot = process.env.DSH_PORTABLE_RUNTIME_ROOT
const stateRoot = process.env.DSH_PORTABLE_STATE_ROOT
const logDirectory = stateRoot
  ? path.join(path.resolve(stateRoot), 'data', 'logs')
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'logs')
const startupTrace = traceFromEnvironment(logDirectory)
appendStartupTrace(startupTrace, 'portable-host', 'module-begin')
const healthPhase = startRuntimeHealth(logDirectory, startupTrace?.startupId || '')

if (!dshBin) throw new Error('portable host requires the official DSH bin path')
if (!controlPipe || !controlToken) throw new Error('portable host control channel is not configured')

const releaseRuntimeLease = runtimeRoot ? await acquireRuntimeLease(runtimeRoot) : async () => {}
const portableRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function cleanStaleUpdateOperations({ signal } = {}) {
  if (signal?.aborted) return { removed: [], deferred: true, reason: 'cancelled' }
  const [{ cleanStaleUpdateOperationDirectories }, { acquireProductMutationLock, environmentStateRoot, layoutForRoot }] = await Promise.all([
    import('./update-core.mjs'),
    import('./portable-core.mjs'),
  ])
  const environmentId = process.env.DSH_PORTABLE_ENVIRONMENT || 'default'
  const baseStateRoot = process.env.DSH_PORTABLE_BASE_STATE_ROOT
    || process.env.DSH_PORTABLE_STATE_ROOT
    || portableRoot
  const layout = layoutForRoot(
    portableRoot,
    process.platform,
    environmentStateRoot(baseStateRoot, environmentId, process.platform),
    runtimeRoot || portableRoot,
    environmentId,
  )
  let release
  try { release = await acquireProductMutationLock(layout) }
  catch (error) {
    if (String(error?.message ?? error).includes('shared Portable components are being changed'))
      return { removed: [], deferred: true, reason: 'product-operation-busy' }
    throw error
  }
  try { return await cleanStaleUpdateOperationDirectories(layout) }
  finally { await release() }
}

const stopMaintenance = scheduleHostMaintenance({
  root: portableRoot,
  runtimeRoot, stateRoot, trace: startupTrace,
}, {
  cleanUpdateOperations: cleanStaleUpdateOperations,
})

function tokenMatches(header) {
  const supplied = Buffer.from(String(header ?? '').replace(/^Bearer\s+/i, ''), 'utf8')
  const expected = Buffer.from(controlToken, 'utf8')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

let shutdownAccepted = false
function cleanupControlSocket() {
  if (process.platform !== 'win32' && controlPipe) rmSync(controlPipe, { force: true })
}

const control = http.createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/shutdown') {
    response.writeHead(404).end()
    return
  }
  if (!tokenMatches(request.headers.authorization)) {
    response.writeHead(401).end()
    return
  }
  response.writeHead(202).end()
  if (shutdownAccepted) return
  shutdownAccepted = true
  stopMaintenance()
  healthPhase('shutdown-accepted')
  appendStartupTrace(startupTrace, 'portable-host', 'shutdown-accepted', { pid: process.pid })
  control.close()
  setImmediate(() => {
    if (!process.emit('SIGTERM')) process.exit(0)
  })
})
control.on('clientError', (_error, socket) => socket.destroy())
control.on('close', cleanupControlSocket)
process.on('beforeExit', releaseRuntimeLease)
process.on('exit', code => {
  stopMaintenance()
  appendStartupTrace(startupTrace, 'portable-host', 'process-exit', { pid: process.pid, exitCode: code })
  cleanupControlSocket()
  if (releaseRuntimeLease.filename) rmSync(releaseRuntimeLease.filename, { force: true })
})

await new Promise((resolve, reject) => {
  control.once('error', reject)
  control.listen(controlPipe, () => {
    if (process.platform !== 'win32') chmodSync(controlPipe, 0o600)
    control.off('error', reject)
    resolve()
  })
})
appendStartupTrace(startupTrace, 'portable-host', 'control-ready')

const PLUGIN_MILESTONE = /(?:[\\/]dsh-home[\\/]profiles[\\/]|[\\/]@wsl043[\\/]dsh-portable-|[\\/]@deepseek-ai[\\/]dsh-(?:base|web-app|host-webserver|plugin-market|workspace|session|agent|llm|tools)\b)/
const subphases = createStartupSubphaseTracker(startupTrace, 'portable-host')
let cliStarted = false
let pluginsMilestoneSeen = false
let oneShotHook

const markPluginsLoad = filename => {
  if (!cliStarted || pluginsMilestoneSeen) return
  if (!PLUGIN_MILESTONE.test(filename)) return
  pluginsMilestoneSeen = true
  oneShotHook?.deregister()
  oneShotHook = undefined
  subphases.complete('profile-resolve')
  subphases.begin('plugins-load')
}

process.argv = [process.execPath, path.resolve(dshBin), ...dshArgs]
const sourceCache = startSourceCache(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), runtimeRoot, process.env, {
  cacheDir: stateRoot ? path.join(path.resolve(stateRoot), 'data', 'cache') : null,
  stateRoot: stateRoot ? path.resolve(stateRoot) : null,
  onModuleMilestone: markPluginsLoad,
})
appendStartupTrace(startupTrace, 'portable-host', 'startup-source-cache-ready', sourceCache.result)
// Detailed V8/module profiling is diagnostic work, not part of a normal start.
const finishStartupProfile = process.env.DSH_PORTABLE_STARTUP_PROFILE === '1'
  ? await startStartupProfile(logDirectory, startupTrace?.startupId || '', progress => healthPhase(null, progress))
  : async () => {}

if (sourceCache.result.status !== 'ready') {
  try {
    oneShotHook = registerHooks({
      load(url, context, nextLoad) {
        if (cliStarted && !pluginsMilestoneSeen && url.startsWith('file:')) {
          try { markPluginsLoad(fileURLToPath(url)) } catch {}
        }
        return nextLoad(url, context)
      },
    })
  } catch {}
}

const originalServerListen = http.Server.prototype.listen
let serverListenObserved = false
let listenRestored = false
const restoreServerListen = () => {
  if (listenRestored) return
  listenRestored = true
  if (http.Server.prototype.listen === wrappedServerListen) {
    http.Server.prototype.listen = originalServerListen
  }
}
function wrappedServerListen(...args) {
  if (!serverListenObserved) {
    serverListenObserved = true
    subphases.complete('profile-resolve')
    subphases.complete('plugins-load')
    const requestedPort = typeof args[0] === 'number'
      ? args[0]
      : (typeof args[0]?.port === 'number' ? args[0].port : 0)
    subphases.begin('server-listen', { requestedPort })
    this.once('listening', () => {
      const address = typeof this.address === 'function' ? this.address() : null
      subphases.complete('server-listen', {
        port: typeof address === 'object' && address && typeof address.port === 'number' ? address.port : 0,
      })
    })
    this.once('error', error => {
      subphases.complete('server-listen', { errorCode: error?.code || 'error' })
    })
  }
  return Reflect.apply(originalServerListen, this, args)
}
http.Server.prototype.listen = wrappedServerListen

appendStartupTrace(startupTrace, 'portable-host', 'official-dsh-import-begin')
healthPhase('official-dsh-import')
const importStartedAt = performance.now()
const importCpu = process.cpuUsage()
let startupOutcome = 'startup-complete'
try {
  subphases.begin('cordis-import')
  const entry = await import(pathToFileURL(path.resolve(dshBin)).href)
  const explicitCli = typeof entry.runCli === 'function'
  subphases.complete('cordis-import', { mode: explicitCli ? 'exported-cli' : 'self-executing' })
  appendStartupTrace(startupTrace, 'portable-host', 'official-dsh-entry-ready', {
    mode: explicitCli ? 'exported-cli' : 'self-executing',
    durationMs: Math.round(performance.now() - importStartedAt),
  })
  if (explicitCli) {
    cliStarted = true
    subphases.begin('profile-resolve')
    healthPhase('official-dsh-cli-start')
    appendStartupTrace(startupTrace, 'portable-host', 'official-dsh-cli-start')
    await entry.runCli()
  }
  subphases.closeOpen()
  healthPhase('official-dsh-import-complete')
  const cpu = process.cpuUsage(importCpu)
  appendStartupTrace(startupTrace, 'portable-host', 'official-dsh-import-complete', {
    pid: process.pid,
    durationMs: Math.round(performance.now() - importStartedAt),
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    ...subphases.summary(),
    esmResolveCalls: sourceCache.result.resolveCalls,
    esmResolveCacheHits: sourceCache.result.resolveCacheHits,
    esmLoadCalls: sourceCache.result.loadCalls,
    esmLoadHookMs: sourceCache.result.loadHookMs,
    sourceCacheStatus: sourceCache.result.status,
    profileReady: sourceCache.result.profileReady,
    profilePackages: sourceCache.result.profilePackages,
  })
} catch (error) {
  subphases.closeOpen({ outcome: 'failed' })
  stopMaintenance()
  startupOutcome = 'startup-failed'
  healthPhase('official-dsh-import-failed')
  appendStartupTrace(startupTrace, 'portable-host', 'official-dsh-import-failed', {
    type: error?.constructor?.name || 'Error',
    code: error?.code || 'none',
    ...subphases.summary(),
  })
  control.close()
  throw error
} finally {
  restoreServerListen()
  oneShotHook?.deregister()
  oneShotHook = undefined
  await finishStartupProfile(startupOutcome)
  appendStartupTrace(startupTrace, 'portable-host', 'startup-source-cache-released', sourceCache.finish())
}
