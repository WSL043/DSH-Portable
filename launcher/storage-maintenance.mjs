import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  cleanUnusedRuntimeCaches,
  defaultSystemRuntimeCacheParent,
  portableFolderCacheEnabled,
  runtimeCacheParent,
} from './runtime-capsule.mjs'
import { maintainPluginLogs } from './plugin-log-maintenance.mjs'
import { cleanWebViewCaches } from './webview-cache.mjs'

export async function cleanProfileLogs({ root, runtimeRoot, stateRoot }, options) {
  const requireRuntime = createRequire(path.join(runtimeRoot || root, 'app', 'package.json'))
  const { withFileLock } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-atomic-write')).href)
  return maintainPluginLogs(path.join(stateRoot || root, 'data', 'dsh-home'), withFileLock, options)
}

// The explicit user action uses the same age, owner and lock protections as
// background maintenance. Never prune dependencies or delete recovery material.
export async function cleanRetainedStorage(context, {
  signal, env = process.env, cleanRuntime = cleanUnusedRuntimeCaches, cleanLogs = cleanProfileLogs, cleanWebView = cleanWebViewCaches,
} = {}) {
  const result = { schemaVersion: 1, complete: true, runtimes: 0, webviews: 0, logs: 0, deferred: 0, limited: false, failures: [] }
  const fail = (component, code) => {
    if (result.failures.length < 8) result.failures.push({ component, code: /^[A-Z][A-Z_0-9]{0,63}$/.test(code || '') ? code : 'unknown' })
  }
  const absorbRuntime = (runtime) => {
    result.runtimes += runtime.removed.length
    result.deferred += runtime.retained.filter(item => ['busy', 'preparing', 'active', 'cleanup-failed', 'incomplete-recent-or-active'].includes(item.reason)).length
    result.limited ||= Boolean(runtime.limited || runtime.cancelled)
    for (const item of runtime.retained.filter(item => item.reason === 'cleanup-failed')) {
      fail('runtime', item.code)
    }
  }
  const absorbWebView = (browser) => {
    result.webviews += browser.removed.length
    result.deferred += browser.retained.filter(item => item.reason !== 'current').length
    result.limited ||= Boolean(browser.limited || browser.cancelled)
    for (const item of browser.retained.filter(item => item.reason === 'cleanup-failed').slice(0, 8))
      fail('webview', item.code)
  }
  const portableCacheActive = portableFolderCacheEnabled(context.root)

  try {
    absorbRuntime(await cleanRuntime(context.root, { signal, env, budgetMs: 3000, maxEntries: 100000, measure: false }))
    if (portableCacheActive && !env.DSH_PORTABLE_RUNTIME_CACHE && !signal?.aborted) {
      const legacyRuntimeParent = path.resolve(defaultSystemRuntimeCacheParent(env))
      const activeRuntimeParent = path.resolve(runtimeCacheParent(env, context.root))
      if (legacyRuntimeParent !== activeRuntimeParent) {
        absorbRuntime(await cleanRuntime(context.root, {
          signal,
          env: { ...env, DSH_PORTABLE_RUNTIME_CACHE: legacyRuntimeParent },
          cleanCurrentHash: true,
          budgetMs: 3000,
          maxEntries: 100000,
          measure: false,
        }))
      }
    }
  } catch (error) {
    fail('runtime', error?.code)
  }
  if (signal?.aborted) result.limited = true
  else {
    try {
      absorbWebView(await cleanWebView(context.root, { signal, env, budgetMs: 3000, maxEntries: 100000, measure: false }))
      if (portableCacheActive && !env.DSH_PORTABLE_WEBVIEW_CACHE && env.LOCALAPPDATA && !signal?.aborted) {
        const legacyWebViewBase = path.join(env.LOCALAPPDATA, 'DSH-Portable', 'webview2-cache')
        absorbWebView(await cleanWebView(context.root, {
          signal,
          env: { ...env, DSH_PORTABLE_WEBVIEW_CACHE: legacyWebViewBase },
          cleanCurrentHash: true,
          budgetMs: 3000,
          maxEntries: 100000,
          measure: false,
        }))
      }
    } catch (error) { fail('webview', error?.code) }
  }
  if (!signal?.aborted) {
    try {
      const logs = await cleanLogs(context, { signal, budgetMs: 3000 })
      result.logs = logs.removed
      result.deferred += logs.deferred
      result.limited ||= Boolean(logs.limited || logs.cancelled)
      for (const code of logs.failures ?? []) fail('logs', code)
    } catch (error) {
      fail('logs', error?.code)
    }
  }
  result.complete = !result.limited && result.deferred === 0 && result.failures.length === 0
  return result
}
