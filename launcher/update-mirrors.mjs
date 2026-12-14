import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

// Public GitHub proxies that serve release assets, for users who cannot reach github.com directly. When a custom
// mirror is configured (via settings or DSH_PORTABLE_UPDATE_MIRRORS), it is tried before GitHub origin while
// keeping DEFAULT_UPDATE_MIRRORS and origin as fallbacks. Metadata from a mirror must be signed (update-signature.mjs)
// and every archive is checked against the digest in that signed metadata, so a mirror can fail but cannot tamper.
// DSH_PORTABLE_UPDATE_MIRRORS prepends custom URL prefixes ahead of defaults or turns mirrors off with "off".
export const DEFAULT_UPDATE_MIRRORS = [
  'https://gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
  'https://gh.llkk.cc/',
]

const RELEASE_ASSET = /^\/WSL043\/DSH-Portable(?:-Updates)?\/releases\/download\/[^/]+\/[^/]+$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export function isLoopbackHttpUrl(value) {
  let parsed
  try {
    parsed = value instanceof URL ? value : new URL(String(value ?? '').trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

export function normalizeCustomUpdateMirror(value) {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) return ''
  let parsed
  try { parsed = new URL(trimmed) } catch {
    throw new Error('Custom update mirror must be a valid HTTPS URL.')
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) throw new Error('Custom update mirror must not contain whitespace or control characters.')
  if (/[?#]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(trimmed)) {
    throw new Error('Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.')
  }
  if ((parsed.protocol !== 'https:' && !isLoopbackHttpUrl(parsed)) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.')
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

export function readCustomUpdateMirror(stateRoot, env = process.env) {
  const candidates = []
  const pushCandidate = (candidate, { unwrapEnv = true } = {}) => {
    const raw = String(candidate ?? '').trim()
    if (!raw) return
    const resolved = path.resolve(raw)
    if (unwrapEnv && path.basename(path.dirname(resolved)).toLowerCase() === 'environments') {
      const parentBase = path.dirname(path.dirname(resolved))
      if (!candidates.includes(parentBase)) candidates.push(parentBase)
    }
    if (!candidates.includes(resolved)) candidates.push(resolved)
  }
  if (stateRoot) pushCandidate(String(stateRoot))
  pushCandidate(env?.DSH_PORTABLE_BASE_STATE_ROOT, { unwrapEnv: false })
  pushCandidate(env?.DSH_PORTABLE_STATE_ROOT)
  pushCandidate(env?.DSH_PORTABLE_ROOT, { unwrapEnv: false })

  for (const candidate of candidates) {
    const settingsPath = path.join(candidate, 'data', 'launcher-settings.json')
    try {
      if (!existsSync(settingsPath)) continue
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
      if (parsed && Object.hasOwn(parsed, 'customUpdateMirror')) {
        return normalizeCustomUpdateMirror(parsed.customUpdateMirror)
      }
    } catch {
      // Ignore unreadable or invalid settings and continue fallback search.
    }
  }
  return ''
}

export function hasCustomUpdateMirror(env = process.env, stateRoot = '') {
  const value = String(env?.DSH_PORTABLE_UPDATE_MIRRORS ?? '').trim()
  if (/^(off|none|0|false)$/i.test(value)) return false
  if (value) {
    for (const item of value.split(',')) {
      try {
        if (normalizeCustomUpdateMirror(item)) return true
      } catch {}
    }
  }
  return Boolean(readCustomUpdateMirror(stateRoot, env))
}

export function configuredMirrors(env = process.env, customMirror = '') {
  const value = String(env?.DSH_PORTABLE_UPDATE_MIRRORS ?? '').trim()
  if (/^(off|none|0|false)$/i.test(value)) return []

  const prioritized = []
  const pushUnique = (item) => {
    if (item && !prioritized.includes(item)) prioritized.push(item)
  }

  const effectiveCustom = customMirror || readCustomUpdateMirror(
    env?.DSH_PORTABLE_BASE_STATE_ROOT || env?.DSH_PORTABLE_STATE_ROOT || env?.DSH_PORTABLE_ROOT,
    env,
  )
  if (effectiveCustom) {
    try { pushUnique(normalizeCustomUpdateMirror(effectiveCustom)) } catch {}
  }
  if (value) {
    for (const item of value.split(',')) {
      try { pushUnique(normalizeCustomUpdateMirror(item)) } catch {}
    }
  }
  for (const fallback of DEFAULT_UPDATE_MIRRORS) pushUnique(fallback)
  return prioritized
}

// Mirror routes for one GitHub release-asset URL; anything else (other hosts, other repositories) has no mirror.
export function mirrorUrls(urlValue, mirrors = configuredMirrors()) {
  let url
  try { url = new URL(urlValue) } catch { return [] }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || !RELEASE_ASSET.test(url.pathname)) return []
  url.searchParams.delete('_portable_check')
  const origin = `${url.origin}${url.pathname}${url.search}`
  return mirrors.map(prefix => `${prefix}${origin}`)
}
