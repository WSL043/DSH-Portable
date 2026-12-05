import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const COMMUNITY_PLUGIN_MARKET_PACKAGES = ['dshmarket', 'dsh-market', '@dsh-market/dsh-market', '@dshmarket/dshmarket']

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
