import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  cleanUnusedRuntimeCaches,
  defaultSystemRuntimeCacheParent,
  portableFolderCacheEnabled,
  runtimeCacheParent,
} from './runtime-capsule.mjs'
import { maintainPluginLogs } from './plugin-log-maintenance.mjs'
import { cleanWebViewCaches, webViewCacheEnvironment } from './webview-cache.mjs'

const execFileAsync = promisify(execFile)
const INSTANCE_ID_PATTERN = /^[0-9a-f]{32}$/i

function resolveBaseStateRoot(context, env = process.env) {
  if (context?.baseStateRoot) return path.resolve(context.baseStateRoot)
  if (env?.DSH_PORTABLE_BASE_STATE_ROOT) return path.resolve(env.DSH_PORTABLE_BASE_STATE_ROOT)
  if (context?.stateRoot) {
    const resolvedState = path.resolve(context.stateRoot)
    const envId = String(env?.DSH_PORTABLE_ENVIRONMENT || '').trim().toLowerCase()
    if (envId && envId !== 'default' && path.basename(path.dirname(resolvedState)).toLowerCase() === 'environments') {
      return path.dirname(path.dirname(resolvedState))
    }
    return resolvedState
  }
  return path.resolve(context.root)
}

function canonicalPath(value, platform = process.platform) {
  const cleaned = String(value ?? '').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  if (platform === 'win32') return path.win32.resolve(cleaned).replaceAll('/', '\\').toLowerCase()
  return path.posix.resolve(cleaned.replaceAll('\\', '/'))
}

function pathAliases(value, platform = process.platform) {
  const aliases = new Set([canonicalPath(value, platform)])
  if (!value) return aliases
  try {
    aliases.add(canonicalPath(realpathSync.native(String(value)), platform))
  } catch {}
  return aliases
}

function sameComparablePath(left, right, platform = process.platform) {
  const leftAliases = pathAliases(left, platform)
  return [...pathAliases(right, platform)].some(alias => leftAliases.has(alias))
}

function extractUserDataDirs(commandLine) {
  const tokens = String(commandLine ?? '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const dirs = []
  const stripQuotes = value => value.replace(/^(['"])(.*)\1$/, '$2')
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = stripQuotes(tokens[index])
    const lower = raw.toLowerCase()
    if (lower.startsWith('--user-data-dir=')) {
      const val = stripQuotes(raw.slice('--user-data-dir='.length)).trim()
      if (val) dirs.push(val)
    } else if (lower === '--user-data-dir' && index + 1 < tokens.length) {
      const val = stripQuotes(tokens[index + 1]).trim()
      if (val) dirs.push(val)
      index += 1
    }
  }
  return dirs
}

async function inspectWebViewUserDataProcessesDefault() {
  if (process.platform !== 'win32') return []
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await execFileAsync(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter \"Name = 'DeepSeek-Herness.exe' OR Name = 'DSH-Bootstrap.exe' OR Name = 'msedgewebview2.exe'\" | Select-Object ProcessId,Name,ExecutablePath,CommandLine) | ConvertTo-Json -Compress",
  ], { windowsHide: true, timeout: 4000, maxBuffer: 1024 * 1024 })
  const value = JSON.parse(stdout.trim() || '[]')
  return Array.isArray(value) ? value : [value]
}

function portableLocationKey(portableRoot, platform = process.platform) {
  const resolved = platform === 'win32' ? path.win32.resolve(portableRoot) : path.resolve(portableRoot)
  return createHash('sha256').update(resolved.toUpperCase(), 'utf8').digest().subarray(0, 16).toString('hex')
}

async function readPortableInstanceId(portableRoot, baseStateRoot) {
  const candidates = [path.join(portableRoot, 'data', 'portable-instance.id')]
  if (baseStateRoot && path.resolve(baseStateRoot) !== path.resolve(portableRoot)) {
    candidates.push(path.join(baseStateRoot, 'data', 'portable-instance.id'))
  }
  for (const filename of candidates) {
    try {
      const info = await lstat(filename)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 256) continue
      const text = (await readFile(filename, 'ascii')).trim()
      if (INSTANCE_ID_PATTERN.test(text)) return text.toLowerCase()
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

async function pruneEmptyDirectories(directories) {
  for (const dir of directories) {
    if (!dir) break
    try {
      const info = await lstat(dir)
      if (!info.isDirectory() || info.isSymbolicLink()) break
      await rmdir(dir)
    } catch {
      break
    }
  }
}

async function cleanScopedRetiredWebViewUserData({
  root,
  baseStateRoot,
  env,
  signal,
  retiredParentDir,
  activeParentDir,
  inspectProcesses = inspectWebViewUserDataProcessesDefault,
}) {
  if (signal?.aborted) return { removed: 0, deferred: 0, cancelled: true }
  if (!retiredParentDir || !activeParentDir || existsSync(path.join(root, 'installed-mode.json'))) {
    return { removed: 0, deferred: 0, cancelled: false }
  }
  const instanceId = await readPortableInstanceId(root, baseStateRoot)
  if (!instanceId) return { removed: 0, deferred: 0, cancelled: false }
  const locationKey = portableLocationKey(root)
  const webviewRootDir = path.join(retiredParentDir, 'webview2')
  const instanceDir = path.join(webviewRootDir, instanceId)
  const targetDir = path.join(instanceDir, locationKey)

  const activeTarget = path.join(activeParentDir, 'webview2', instanceId, locationKey)
  if (sameComparablePath(targetDir, activeTarget)) return { removed: 0, deferred: 0, cancelled: false }

  let targetInfo
  try {
    targetInfo = await lstat(targetDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      await pruneEmptyDirectories([instanceDir, webviewRootDir, retiredParentDir])
      return { removed: 0, deferred: 0, cancelled: false }
    }
    throw error
  }
  if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) {
    return { removed: 0, deferred: 1, cancelled: false }
  }
  for (const ancestor of [retiredParentDir, webviewRootDir, instanceDir]) {
    const info = await lstat(ancestor)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { removed: 0, deferred: 1, cancelled: false }
    }
  }

  let processes
  try {
    processes = await inspectProcesses()
  } catch {
    return { removed: 0, deferred: 1, cancelled: false }
  }
  if (!Array.isArray(processes)) return { removed: 0, deferred: 1, cancelled: false }

  const targetAliases = new Set([canonicalPath(targetDir)])
  try {
    targetAliases.add(canonicalPath(await realpath(targetDir)))
  } catch {}
  const sep = process.platform === 'win32' ? '\\' : '/'
  for (const item of processes) {
    if (!item || typeof item.CommandLine !== 'string' || !item.CommandLine.trim()) {
      return { removed: 0, deferred: 1, cancelled: false }
    }
    for (const userDataDir of extractUserDataDirs(item.CommandLine)) {
      for (const argAlias of pathAliases(userDataDir)) {
        for (const targetAlias of targetAliases) {
          if (argAlias === targetAlias || argAlias.startsWith(`${targetAlias}${sep}`)) {
            return { removed: 0, deferred: 1, cancelled: false }
          }
        }
      }
    }
  }

  if (signal?.aborted) return { removed: 0, deferred: 0, cancelled: true }
  await rm(targetDir, { recursive: true, force: false })
  await pruneEmptyDirectories([instanceDir, webviewRootDir, retiredParentDir])
  return { removed: 1, deferred: 0, cancelled: false }
}

export async function cleanProfileLogs({ root, runtimeRoot, stateRoot }, options) {
  const requireRuntime = createRequire(path.join(runtimeRoot || root, 'app', 'package.json'))
  const { withFileLock } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-atomic-write')).href)
  return maintainPluginLogs(path.join(stateRoot || root, 'data', 'dsh-home'), withFileLock, options)
}

// The explicit user action uses the same age, owner and lock protections as
// background maintenance. Never prune dependencies or delete recovery material.
export async function cleanRetainedStorage(context, {
  signal,
  env = process.env,
  cleanRuntime = cleanUnusedRuntimeCaches,
  cleanLogs = cleanProfileLogs,
  cleanWebView = cleanWebViewCaches,
  inspectWebViewUserDataProcesses = inspectWebViewUserDataProcessesDefault,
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
  const baseStateRoot = resolveBaseStateRoot(context, env)
  const portableCacheActive = portableFolderCacheEnabled(context.root, baseStateRoot, env)
  const configuredDataRoot = String(env.DSH_PORTABLE_DATA_ROOT ?? '').trim()
  const portableCacheRoot = path.resolve(baseStateRoot, 'data', 'cache')
  const systemCacheRoot = env.LOCALAPPDATA ? path.resolve(env.LOCALAPPDATA, 'DSH-Portable') : null

  try {
    absorbRuntime(await cleanRuntime(context.root, { signal, env, baseStateRoot, budgetMs: 3000, maxEntries: 100000, measure: false }))
    if (!env.DSH_PORTABLE_RUNTIME_CACHE && !signal?.aborted) {
      const activeRuntimeParent = path.resolve(runtimeCacheParent(env, context.root, baseStateRoot))
      const retiredRuntimeParent = portableCacheActive
        ? path.resolve(defaultSystemRuntimeCacheParent(env))
        : (!configuredDataRoot ? path.join(portableCacheRoot, 'runtime-cache') : null)
      if (retiredRuntimeParent && retiredRuntimeParent !== activeRuntimeParent && existsSync(retiredRuntimeParent)) {
        absorbRuntime(await cleanRuntime(context.root, {
          signal,
          env: { ...env, DSH_PORTABLE_RUNTIME_CACHE: retiredRuntimeParent },
          baseStateRoot,
          cleanCurrentHash: true,
          budgetMs: 3000,
          maxEntries: 100000,
          measure: false,
        }))
        await pruneEmptyDirectories([retiredRuntimeParent, path.dirname(retiredRuntimeParent)])
      }
    }
  } catch (error) {
    fail('runtime', error?.code)
  }
  if (signal?.aborted) result.limited = true
  else {
    try {
      absorbWebView(await cleanWebView(context.root, { signal, env, baseStateRoot, budgetMs: 3000, maxEntries: 100000, measure: false }))
      if (!env.DSH_PORTABLE_WEBVIEW_CACHE && !signal?.aborted) {
        const retiredWebViewBase = portableCacheActive && systemCacheRoot
          ? path.join(systemCacheRoot, 'webview2-cache')
          : (!portableCacheActive && !configuredDataRoot ? path.join(portableCacheRoot, 'webview2-cache') : null)
        if (retiredWebViewBase && existsSync(retiredWebViewBase)) {
          let activeWebViewCache = null
          try {
            activeWebViewCache = path.resolve(webViewCacheEnvironment(env, context.root, baseStateRoot).DSH_PORTABLE_RUNTIME_CACHE)
          } catch {}
          if (path.resolve(retiredWebViewBase, 'managed-v1') !== activeWebViewCache) {
            absorbWebView(await cleanWebView(context.root, {
              signal,
              env: { ...env, DSH_PORTABLE_WEBVIEW_CACHE: retiredWebViewBase },
              baseStateRoot,
              cleanCurrentHash: true,
              budgetMs: 3000,
              maxEntries: 100000,
              measure: false,
            }))
            await pruneEmptyDirectories([
              path.join(retiredWebViewBase, 'managed-v1'),
              retiredWebViewBase,
              path.dirname(retiredWebViewBase),
            ])
          }
        }
      }
      if (systemCacheRoot && !signal?.aborted) {
        const retiredParentDir = portableCacheActive
          ? systemCacheRoot
          : (!configuredDataRoot ? portableCacheRoot : null)
        const activeParentDir = portableCacheActive
          ? (configuredDataRoot ? path.resolve(configuredDataRoot) : portableCacheRoot)
          : systemCacheRoot
        if (retiredParentDir && existsSync(path.join(retiredParentDir, 'webview2'))) {
          const scoped = await cleanScopedRetiredWebViewUserData({
            root: context.root,
            baseStateRoot,
            env,
            signal,
            retiredParentDir,
            activeParentDir,
            inspectProcesses: inspectWebViewUserDataProcesses,
          })
          result.webviews += scoped.removed
          result.deferred += scoped.deferred
          result.limited ||= scoped.cancelled
        }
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
