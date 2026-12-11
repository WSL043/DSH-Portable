import { existsSync } from 'node:fs'
import path from 'node:path'
import { cleanUnusedRuntimeCaches, portableFolderCacheEnabled } from './runtime-capsule.mjs'
import { cleanProfileLogs, cleanRetainedStorage } from './storage-maintenance.mjs'
import { appendStartupTrace } from './startup-trace.mjs'

function hasRetiredPortableCache(baseStateRoot) {
  if (!baseStateRoot) return false
  const cacheRoot = path.join(path.resolve(baseStateRoot), 'data', 'cache')
  return ['runtime-cache', 'webview2-cache', 'webview2'].some(name => existsSync(path.join(cacheRoot, name)))
}

function resolveBaseStateRoot(root, stateRoot, baseStateRoot, env = process.env) {
  if (baseStateRoot) return path.resolve(baseStateRoot)
  if (env?.DSH_PORTABLE_BASE_STATE_ROOT) return path.resolve(env.DSH_PORTABLE_BASE_STATE_ROOT)
  if (stateRoot) {
    const resolvedState = path.resolve(stateRoot)
    const envId = String(env?.DSH_PORTABLE_ENVIRONMENT || '').trim().toLowerCase()
    if (envId && envId !== 'default' && path.basename(path.dirname(resolvedState)).toLowerCase() === 'environments') {
      return path.dirname(path.dirname(resolvedState))
    }
    return resolvedState
  }
  return root ? path.resolve(root) : undefined
}

export function scheduleHostMaintenance({ root, runtimeRoot, stateRoot, baseStateRoot, trace }, {
  delayMs = 60000, intervalMs = 6 * 60 * 60000,
  cleanRuntime = cleanUnusedRuntimeCaches,
  cleanUpdateOperations = async () => ({ removed: [], deferred: false }),
  cleanLogs = options => cleanProfileLogs({ root, runtimeRoot, stateRoot }, options),
  cleanLegacyCache = options => cleanRetainedStorage({ root, runtimeRoot, stateRoot, baseStateRoot: resolveBaseStateRoot(root, stateRoot, baseStateRoot) }, options),
  record = (component, phase, fields) => appendStartupTrace(trace, component, phase, fields),
} = {}) {
  let stopped = false
  let running = false
  const controller = new AbortController()
  const resolvedBaseStateRoot = resolveBaseStateRoot(root, stateRoot, baseStateRoot)
  const run = async () => {
    if (stopped || running) return
    running = true
    try {
      try {
        const result = await cleanRuntime(root, {
          signal: controller.signal,
          budgetMs: 1000,
          maxEntries: 100000,
          measure: false,
          ...(resolvedBaseStateRoot ? { baseStateRoot: resolvedBaseStateRoot } : {}),
        })
        const failed = result.retained.filter(entry => entry.reason === 'cleanup-failed')
        if (result.removed.length || failed.length || result.limited) record('runtime-cache', 'maintenance-complete', {
          removed: result.removed.length,
          removedIncomplete: result.removed.filter(entry => entry.incomplete).length,
          reclaimedBytes: result.removed.every(entry => Number.isFinite(entry.bytes))
            ? result.removed.reduce((sum, entry) => sum + entry.bytes, 0) : null,
          retained: result.retained.length, failureCount: failed.length,
          ...(result.limited ? { limited: true } : {}),
          failures: failed.slice(0, 8).map(({ hash, code }) => ({ hash, code })),
        })
      } catch (error) { record('runtime-cache', 'maintenance-failed', { code: error?.code || 'unknown' }) }
      if (stopped) return
      try {
        const result = await cleanUpdateOperations({ signal: controller.signal })
        if (result.removed?.length || result.deferred) record('update-operations', 'maintenance-complete', {
          removed: result.removed?.length || 0,
          ...(result.deferred ? { deferred: true, reason: result.reason || 'busy-or-unsafe' } : {}),
        })
      } catch (error) { record('update-operations', 'maintenance-deferred', { code: error?.code || 'unknown' }) }
      if (stopped) return
      try {
        const result = await cleanLogs({ signal: controller.signal })
        if (result.removed || result.deferred || result.limited || result.failures?.length) record('plugin-logs', 'maintenance-complete', result)
      } catch (error) { record('plugin-logs', 'maintenance-deferred', { code: error?.code || 'unsupported' }) }
      if (stopped) return
      if (portableFolderCacheEnabled(root, resolvedBaseStateRoot) || hasRetiredPortableCache(resolvedBaseStateRoot)) {
        try {
          const result = await cleanLegacyCache({ signal: controller.signal })
          if (result.runtimes || result.webviews || !result.complete) {
            record('legacy-cache', result.complete ? 'maintenance-complete' : 'maintenance-deferred', {
              runtimes: result.runtimes,
              webviews: result.webviews,
              deferred: result.deferred,
              limited: result.limited,
              failures: result.failures,
            })
          }
        } catch (error) { record('legacy-cache', 'maintenance-deferred', { code: error?.code || 'unknown' }) }
      }
    } finally { running = false }
  }
  const first = setTimeout(run, delayMs)
  const periodic = setInterval(run, intervalMs)
  first.unref()
  periodic.unref()
  return () => { stopped = true; controller.abort(); clearTimeout(first); clearInterval(periodic) }
}
