import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { safeDataTarget, writeDataFileAtomic } from './data-paths.mjs'

const PACKAGE_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/
const PROFILE_MANIFEST = 'data/dsh-home/profiles/web/package.json'
const RECOVERY_JOURNAL = 'data/runtime/startup-profile-recovery.json'

// Foundation web profile bundles and plugin-manager core packages required to boot
// and manage the web workbench. Optional, experimental, connector, or non-web CLI/MCP
// official bundles (such as @deepseek-ai/dsh-cua-mcp) added to profiles/web/package.json
// are NOT in this set so DSH-Recovery can temporarily pause them when they break startup.
export const PROTECTED_WEB_OFFICIAL_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-plugin-manager',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-host-plugin-inventory',
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/dsh-api-remote-access',
  '@deepseek-ai/cordis-plugin-timer',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-host-frontend-static',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-hmr',
])

function kindOf(name) {
  if (name.startsWith('@deepseek-ai/')) return 'official'
  if (name === '@wsl043/dsh-portable-desktop-bridge' || name === '@wsl043/dsh-portable-plugin-market') return 'portable'
  return 'community'
}

export function isProtectedWebStartupBundle(name, resolvedStatus) {
  const kind = kindOf(name)
  if (kind === 'portable') return true
  if (kind === 'official' && resolvedStatus !== 'missing' && PROTECTED_WEB_OFFICIAL_BUNDLES.has(name)) return true
  return false
}

async function manifestPath(layout) {
  return safeDataTarget(layout.stateRoot, PROFILE_MANIFEST, { createParents: false })
}

async function readProfile(layout) {
  const filename = await manifestPath(layout)
  if (!filename) return null
  const source = await readFile(filename, 'utf8')
  const manifest = JSON.parse(source)
  if (!Array.isArray(manifest?.dsh?.profile?.bundles)
    || !manifest.dsh.profile.bundles.every(name => typeof name === 'string')) {
    throw new Error('The web profile bundle list is invalid; no recovery edit was made.')
  }
  return { filename, source, manifest, bundles: manifest.dsh.profile.bundles }
}

async function packageVersion(root, name) {
  if (!PACKAGE_NAME.test(name)) return null
  const filename = path.join(root, 'node_modules', ...name.split('/'), 'package.json')
  try {
    const manifest = JSON.parse(await readFile(filename, 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    // A broken package manifest is unavailable for startup even if the path exists.
    return null
  }
}

async function resolveBundle(layout, profileRoot, name) {
  for (const [status, root] of [
    ['profile', profileRoot],
    ['resolver', path.dirname(profileRoot)],
    ['runtime', layout.appDir],
  ]) {
    const version = await packageVersion(root, name)
    if (version !== null) return { status, version }
  }
  return { status: 'missing', version: null }
}

async function readJournal(layout) {
  const filename = await safeDataTarget(layout.stateRoot, RECOVERY_JOURNAL, { createParents: false })
  if (!filename) return { filename: null, pauses: [] }
  const parsed = JSON.parse(await readFile(filename, 'utf8'))
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.pauses)
    || !parsed.pauses.every(item => item && typeof item.name === 'string' && PACKAGE_NAME.test(item.name) && kindOf(item.name) !== 'portable'
      && Number.isSafeInteger(item.position) && item.position >= 0)) {
    throw new Error('Startup profile recovery journal is invalid; no recovery edit was made.')
  }
  return { filename, pauses: parsed.pauses }
}

async function saveJournal(layout, pauses) {
  const filename = await safeDataTarget(layout.stateRoot, RECOVERY_JOURNAL)
  await writeDataFileAtomic(filename, `${JSON.stringify({ schemaVersion: 1, pauses }, null, 2)}\n`)
}

export async function inspectStartupProfile(layout) {
  let profile
  try { profile = await readProfile(layout) } catch {
    return { status: 'invalid-profile', bundles: [], paused: [], detail: 'web profile manifest is invalid or unsafe' }
  }
  let journal
  let journalError = false
  try { journal = await readJournal(layout) } catch {
    journal = { pauses: [] }
    journalError = true
  }
  if (!profile) return { status: journalError ? 'invalid-journal' : 'absent', bundles: [], paused: [], journalError }
  const root = path.dirname(profile.filename)
  const bundles = []
  for (const [position, name] of profile.bundles.entries()) {
    if (!PACKAGE_NAME.test(name)) {
      bundles.push({ index: position + 1, name, kind: 'unknown', status: 'invalid', version: null })
      continue
    }
    const resolved = await resolveBundle(layout, root, name)
    bundles.push({
      index: position + 1,
      name,
      kind: kindOf(name),
      ...resolved,
    })
  }
  return {
    status: journalError || bundles.some(item => item.status === 'missing' || item.status === 'invalid') ? 'attention' : 'ok',
    bundles,
    paused: journal.pauses.map((item, index) => ({ index: index + 1, name: item.name, pausedAt: item.pausedAt })),
    journalError,
  }
}

export async function pauseStartupProfileBundle(layout, index) {
  const profile = await readProfile(layout)
  if (!profile) throw new Error('Web profile does not exist; no plugin was paused.')
  const position = index - 1
  const name = profile.bundles[position]
  if (!Number.isSafeInteger(index) || index < 1 || !name || !PACKAGE_NAME.test(name)) {
    throw new Error('Select an active bundle from the recovery list.')
  }
  const resolved = await resolveBundle(layout, path.dirname(profile.filename), name)
  if (isProtectedWebStartupBundle(name, resolved.status)) {
    throw Object.assign(new Error('Only community plugins, optional/extra official bundles, or an unavailable official bundle can be temporarily paused; Portable and required web foundation bundles are protected.'), { code: 'RECOVERY_BUNDLE_PROTECTED' })
  }
  const journal = await readJournal(layout)
  if (journal.pauses.some(item => item.name === name)) throw new Error('This plugin already has a pending recovery record.')
  const backup = await safeDataTarget(layout.stateRoot, `data/runtime/startup-profile-backup-${randomUUID()}.json`)
  await writeDataFileAtomic(backup, profile.source)
  const pauses = [...journal.pauses, {
    name, position, pausedAt: new Date().toISOString(),
    backup: path.relative(layout.stateRoot, backup).replaceAll('\\', '/'),
  }]
  // The undo record precedes the manifest change. A crash between these writes
  // leaves a harmless active bundle plus a record that restore can clear.
  await saveJournal(layout, pauses)
  profile.manifest.dsh.profile.bundles = profile.bundles.filter(item => item !== name)
  try { await writeDataFileAtomic(profile.filename, `${JSON.stringify(profile.manifest, null, 2)}\n`) } catch (error) {
    await saveJournal(layout, journal.pauses)
    throw error
  }
  return { status: 'paused', name, backup, preserved: ['dependencies', 'plugin files', 'settings', 'sessions', 'workspace'] }
}

export async function restoreStartupProfileBundle(layout, index) {
  const journal = await readJournal(layout)
  const record = journal.pauses[index - 1]
  if (!Number.isSafeInteger(index) || index < 1 || !record) throw new Error('Select a paused plugin from the recovery list.')
  const profile = await readProfile(layout)
  if (!profile) throw new Error('Web profile does not exist; no plugin was restored.')
  const name = record.name
  if (profile.bundles.includes(name)) {
    await saveJournal(layout, journal.pauses.filter((_, position) => position !== index - 1))
    return { status: 'already-active', name }
  }
  if ((await resolveBundle(layout, path.dirname(profile.filename), name)).status === 'missing') {
    throw Object.assign(new Error(`Plugin ${name} is not installed in the web profile; restore its package before enabling it.`), { code: 'RECOVERY_BUNDLE_UNAVAILABLE' })
  }
  profile.manifest.dsh.profile.bundles.splice(Math.min(record.position, profile.bundles.length), 0, name)
  await writeDataFileAtomic(profile.filename, `${JSON.stringify(profile.manifest, null, 2)}\n`)
  try { await saveJournal(layout, journal.pauses.filter((_, position) => position !== index - 1)) } catch (error) {
    await writeDataFileAtomic(profile.filename, profile.source)
    throw error
  }
  return { status: 'restored', name }
}
