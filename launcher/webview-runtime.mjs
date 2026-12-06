// Reuse the same integrity, atomic extraction, and cache locking as the DSH
// runtime. WebView2 has its own cache so DSH core updates cannot evict it.
import path from 'node:path'
import { portableFolderCacheEnabled } from './runtime-capsule.mjs'
import { prepareManagedWebView } from './webview-cache.mjs'
import { appendStartupTrace, traceFromEnvironment } from './startup-trace.mjs'

if (process.platform !== 'win32' || !process.argv[2]) {
  throw new Error('A Windows Portable root is required.')
}
const root = path.resolve(process.argv[2])
const stateRoot = process.env.DSH_PORTABLE_STATE_ROOT ? path.resolve(process.env.DSH_PORTABLE_STATE_ROOT) : root
const envId = String(process.env.DSH_PORTABLE_ENVIRONMENT || '').trim().toLowerCase()
const baseStateRoot = process.env.DSH_PORTABLE_BASE_STATE_ROOT
  ? path.resolve(process.env.DSH_PORTABLE_BASE_STATE_ROOT)
  : (envId && envId !== 'default' && path.basename(path.dirname(stateRoot)).toLowerCase() === 'environments')
    ? path.dirname(path.dirname(stateRoot))
    : stateRoot
const hasPortableCache = Boolean(
  String(process.env.DSH_PORTABLE_DATA_ROOT ?? '').trim()
  || String(process.env.DSH_PORTABLE_WEBVIEW_CACHE ?? '').trim()
  || portableFolderCacheEnabled(root, baseStateRoot, process.env)
)
if (!process.env.LOCALAPPDATA && !hasPortableCache) {
  throw new Error('A Windows Portable root and LOCALAPPDATA are required.')
}
const trace = traceFromEnvironment(path.join(stateRoot, 'data/logs'))
const started = performance.now()
const ownerPid = Number(process.argv[3])
const prepared = await prepareManagedWebView(root, ownerPid, {
  baseStateRoot,
  leaseOnly: process.argv[4] === '--lease-only',
  onProgress: (phase, fields) => appendStartupTrace(trace, 'webview-runtime', phase, fields),
})
appendStartupTrace(trace, 'webview-runtime', 'prepared', {reused:prepared.reused, preparationMs:Math.round(performance.now()-started)})
console.log(JSON.stringify({browserFolder:path.join(prepared.runtimeRoot, 'app'), reused:prepared.reused}))
