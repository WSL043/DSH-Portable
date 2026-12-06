import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import path from 'node:path'
import { layoutForRoot } from './launcher/portable-core.mjs'
import { ensureRuntimeCapsule } from './launcher/runtime-capsule.mjs'
import {
  copyVerifiedLocalComponent, installAvailableAppUpdate, listEngineVersions,
  prepareOfflineUpdateFiles, readInstalledUpdateState, readLocalUpdate,
} from './launcher/update-core.mjs'
import { installSystemProxy } from './launcher/system-proxy.mjs'

// Embedded in the Windows updater. Node runs this with the verified package as its working directory.
// This child is started by the updater, not by portable-cli, so it must install the same system proxy
// portable-cli installs for every other maintenance command; otherwise the core package download
// goes direct and can stall behind the proxy users already have.
try { installSystemProxy() } catch { /* a proxy lookup problem must never stop staging */ }
if (!process.env.DSH_PORTABLE_UPDATE_MIRRORS && process.env.DSH_PORTABLE_BASE_STATE_ROOT) {
  try {
    const raw = JSON.parse(readFileSync(path.join(process.env.DSH_PORTABLE_BASE_STATE_ROOT, 'data', 'launcher-settings.json'), 'utf8'))
    const candidate = String(raw?.customUpdateMirror ?? '').trim()
    if (candidate && !/\s/.test(candidate)) {
      const parsed = new URL(candidate)
      const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())
      if ((parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback))
        && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
        process.env.DSH_PORTABLE_UPDATE_MIRRORS = parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
      }
    }
  } catch { /* ignore invalid or missing settings */ }
}
const root = process.cwd()
const state = process.env.DSH_PORTABLE_STAGE_STATE
const version = process.env.DSH_PORTABLE_STAGE_CORE
if (!state || !version) throw new Error('Missing Portable core staging inputs.')

const installed = await readInstalledUpdateState({ root })
const capsule = installed.runtimeLayout === 'capsule-v1'
const layout = layoutForRoot(root, process.platform, state, capsule ? path.join(state, 'runtime') : root)
const { versions } = await listEngineVersions({ layout })
const entry = versions.find(item => item.version === version && item.status === 'available')
if (!entry) throw new Error('The current core is not qualified for this Portable package.')
const saved = await prepareOfflineUpdateFiles({ layout, output: state, scope: 'engine', manifestUrl: entry.manifestUrl })
if (saved.status !== 'saved' || saved.version !== version) throw new Error('The signed core package does not match the selected version.')
const update = await readLocalUpdate({ layout, input: saved.files.manifest, scope: 'engine' })
if (update.status !== 'available' || update.component.dshVersion !== version) throw new Error('The signed core package is incompatible.')
await installAvailableAppUpdate({
  layout, update,
  download: options => copyVerifiedLocalComponent({ ...options, source: update.localArchive }),
  healthCheck: async () => {
    const runtimeRoot = capsule ? (await ensureRuntimeCapsule(root)).runtimeRoot : root
    const { dshBin } = layoutForRoot(root, process.platform, state, runtimeRoot)
    const { stdout } = await promisify(execFile)(process.execPath, [dshBin, '--version'], { windowsHide: true, timeout: 15000 })
    return stdout.trim() === version
  },
})
