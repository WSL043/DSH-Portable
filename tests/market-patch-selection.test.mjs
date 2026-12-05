import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { detectCommunityPluginMarket, layoutForRoot, resolveDesktopBridgePatch } from '../launcher/portable-core.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function makeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-market-patch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const layout = layoutForRoot(root)
  const bridgeDir = path.dirname(layout.desktopBridgePatch)
  const desktopOnlyPatch = path.join(bridgeDir, 'cordis.desktop-only.patch.yml')
  await mkdir(bridgeDir, { recursive: true })
  await writeFile(layout.desktopBridgePatch, await readFile(path.join(projectRoot, 'desktop-bridge/cordis.patch.yml'), 'utf8'))
  await writeFile(desktopOnlyPatch, await readFile(path.join(projectRoot, 'desktop-bridge/cordis.desktop-only.patch.yml'), 'utf8'))
  const profileDir = path.join(layout.dshHome, 'profiles', 'web')
  await mkdir(profileDir, { recursive: true })
  return { root, layout, profileDir, desktopOnlyPatch }
}

test('desktop-only patch keeps desktop bridge and workspace root while omitting builtin plugin market', async () => {
  const text = await readFile(path.join(projectRoot, 'desktop-bridge/cordis.desktop-only.patch.yml'), 'utf8')
  assert.match(text, /dsh-portable-desktop-bridge/)
  assert.match(text, /workspace-controller/)
  assert.doesNotMatch(text, /dsh-portable-plugin-market/)
})

test('auto mode yields builtin plugin market when community dshmarket is installed in the profile', async (t) => {
  const { layout, profileDir, desktopOnlyPatch } = await makeFixture(t)
  // No community market -> builtin patch
  const initial = resolveDesktopBridgePatch(layout, { profile: 'web', env: {} })
  assert.equal(initial.patch, layout.desktopBridgePatch)
  assert.equal(initial.marketDisabled, false)

  // Install community dshmarket -> auto yields to desktop-only patch
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'web',
    dependencies: { dshmarket: '^1.85.0' },
  }))
  assert.equal(detectCommunityPluginMarket(layout, { profile: 'web' }), 'dshmarket')
  const yielded = resolveDesktopBridgePatch(layout, { profile: 'web', env: {} })
  assert.equal(yielded.patch, desktopOnlyPatch)
  assert.equal(yielded.marketDisabled, true)
  assert.equal(yielded.reason, 'community-market-detected')
  assert.equal(yielded.communityMarket, 'dshmarket')

  // Explicit builtin override still forces builtin patch
  const forcedBuiltin = resolveDesktopBridgePatch(layout, { profile: 'web', env: { DSH_PORTABLE_MARKET_MODE: 'builtin' } })
  assert.equal(forcedBuiltin.patch, layout.desktopBridgePatch)
  assert.equal(forcedBuiltin.marketDisabled, false)

  // Disabled community market in cordis.patch.yml does not disable builtin market
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), '- id: dshmarket\n  disabled: true\n')
  assert.equal(detectCommunityPluginMarket(layout, { profile: 'web' }), null)
  const restored = resolveDesktopBridgePatch(layout, { profile: 'web', env: {} })
  assert.equal(restored.patch, layout.desktopBridgePatch)
  assert.equal(restored.marketDisabled, false)

  // Explicit community / off modes always skip builtin market
  for (const mode of ['community', 'off']) {
    const explicit = resolveDesktopBridgePatch(layout, { profile: 'web', env: { DSH_PORTABLE_MARKET_MODE: mode } })
    assert.equal(explicit.patch, desktopOnlyPatch)
    assert.equal(explicit.marketDisabled, true)
    assert.equal(explicit.reason, `explicit-${mode}`)
  }
})

test('older cores without static cordis.desktop-only.patch.yml generate an isolated desktop-only overlay when community market is present', async (t) => {
  const { layout, profileDir, desktopOnlyPatch } = await makeFixture(t)
  await rm(desktopOnlyPatch, { force: true })
  // Detect community market via node_modules even if package.json lacks it
  const installedMarketDir = path.join(profileDir, 'node_modules', 'dshmarket')
  await mkdir(installedMarketDir, { recursive: true })
  await writeFile(path.join(installedMarketDir, 'package.json'), JSON.stringify({ name: 'dshmarket', version: '1.85.0' }))
  const resolved = resolveDesktopBridgePatch(layout, { profile: 'web', env: {} })
  assert.equal(resolved.marketDisabled, true)
  assert.equal(resolved.reason, 'community-market-detected')
  assert.equal(resolved.communityMarket, 'dshmarket')
  assert.equal(resolved.patch, path.join(path.dirname(layout.processState), 'cordis.desktop-only.patch.yml'))
  const generatedText = await readFile(resolved.patch, 'utf8')
  assert.match(generatedText, /dsh-portable-desktop-bridge/)
  assert.match(generatedText, /workspace-controller/)
  assert.doesNotMatch(generatedText, /dsh-portable-plugin-market/)
})
