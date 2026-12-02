import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installedDependencyManifest, npmCliCandidates, productionPackageClosure, verifyInstalledRuntimeDependencies, verifyOfficeZipParserPolicy } from '../scripts/stage-preview-runtime.mjs'
import { DEFAULT_PLUGINS, PREVIEW_DEFAULT_PLUGINS, defaultsForProduct } from '../launcher/default-plugins.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('stable and candidate cores have independently pinned official source locks', async () => {
  const [stable, preview] = await Promise.all([
    readFile(path.join(root, 'upstream.lock.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'upstream.preview.lock.json'), 'utf8').then(JSON.parse),
  ])
  const app = JSON.parse(await readFile(path.join(root, 'app/package.json'), 'utf8'))
  assert.equal(app.overrides['@deepseek-ai/libreoffice-kit@0.1.0']?.fflate, '0.8.3',
    'the RC Office kit must retain the reviewed ZIP parser fix')
  assert.equal(app.overrides['@deepseek-ai/libreoffice-kit@0.1.1']?.fflate, '0.8.3',
    'the newer RC Office kit must retain the reviewed ZIP parser fix')
  // 0.1.5 (DSH 0.2.1-alpha.1) imports the same fflate API (strFromU8, unzipSync, zlibSync) as 0.1.1.
  assert.equal(app.overrides['@deepseek-ai/libreoffice-kit@0.1.5']?.fflate, '0.8.3',
    'the alpha Office kit must use the reviewed ZIP parser fix')
  // GHSA-6qxp-vccf-f47h: the official MCP client 2.0.0 (pinned exactly by dsh-mcp-client up to 0.2.1-alpha.1) can send
  // OAuth credentials to a server-chosen authorization server; 2.2.0 fixes it. GHSA-6prh-2h8m-c8cw also affects
  // 2.2.0 through cross-origin redirects, so both older cores and the current RC need client 2.3.0. The override is keyed
  // by the requested client version, not by dsh-mcp-client: the preview runtime stages every official package as a
  // direct file: dependency, and npm rejects an override on a direct dependency (EOVERRIDE).
  assert.equal(app.overrides['@modelcontextprotocol/client@>=2.0.0 <2.3.0'], '2.3.0',
    'stable and candidate cores requesting affected MCP clients must use the patched version')
  const lock = JSON.parse(await readFile(path.join(root, 'app/package-lock.json'), 'utf8'))
  assert.equal(lock.packages['node_modules/@modelcontextprotocol/client'].version, '2.3.0')
  assert.equal(stable.dsh.version, app.dependencies['@deepseek-ai/dsh'])
  assert.match(stable.dsh.integrity, /^sha512-/)
  assert.match(stable.dsh.reviewedCommit, /^[0-9a-f]{40}$/)
  for (const family of ['dsh', 'vendor']) assert.ok(Number.isSafeInteger(stable.dsh.packedFamilies[family]) && stable.dsh.packedFamilies[family] > 0)
  assert.ok([0, 1].includes(stable.dsh.packedFamilies.landlock))
  assert.equal(preview.channel, 'beta')
  assert.match(preview.dsh.version, /^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.[1-9]\d*$/)
  assert.equal(preview.dsh.tag, `dsh-v${preview.dsh.version}`)
  assert.match(preview.dsh.npmIntegrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/)
  assert.match(preview.dsh.reviewedCommit, /^[0-9a-f]{40}$/)
  assert.equal(preview.dsh.buildProfile, 'official')
  for (const family of ['dsh', 'vendor']) {
    const count = preview.dsh.packedFamilies[family]
    assert.ok(Number.isSafeInteger(count) && count > 0)
  }
  assert.ok([0, 1].includes(preview.dsh.packedFamilies.landlock), 'standalone landlock is optional in newer official sources')
  assert.deepEqual(Object.keys(preview.defaultPlugins).sort(), Object.keys(stable.defaultPlugins).sort())
  for (const [lock, reviewed] of [[stable, DEFAULT_PLUGINS], [preview, PREVIEW_DEFAULT_PLUGINS]]) {
    const entries = Object.values(lock.defaultPlugins)
    const selected = defaultsForProduct({ root }, { existsSync: () => true,
      readFileSync: () => JSON.stringify({ defaultPlugins: entries }),
    })
    assert.deepEqual(selected, reviewed)
    for (const entry of entries) {
      assert.equal(entry.spec, entry.version)
      assert.match(entry.sha256, /^[a-f0-9]{64}$/)
      assert.match(entry.reviewedCommit, /^[a-f0-9]{40}$/)
    }
  }
})

test('preview staging is an explicit build input and never rewrites the stable app lock', async () => {
  const script = await readFile(path.join(root, 'scripts', 'stage-preview-runtime.mjs'), 'utf8')
  assert.match(script, /--packed-root/)
  assert.match(script, /preview-runtime\.json/)
  assert.match(script, /packageSetSha256/)
  assert.match(script, /dependencySecurity,/)
  assert.doesNotMatch(script, /writeFile\([^\n]+upstream\.lock\.json/)
  assert.doesNotMatch(script, /writeFile\([^\n]+app[^\n]+package-lock\.json/)
})

test('preview staging follows the production dependency closure instead of every packed package', () => {
  const packages = [
    { name: '@deepseek-ai/dsh', manifest: { dependencies: { '@deepseek-ai/runtime': '1' }, devDependencies: { '@deepseek-ai/dev-only': '1' } } },
    { name: '@deepseek-ai/runtime', manifest: { peerDependencies: { '@deepseek-ai/peer': '1', '@deepseek-ai/optional-peer': '1' }, peerDependenciesMeta: { '@deepseek-ai/optional-peer': { optional: true } } } },
    { name: '@deepseek-ai/peer', manifest: {} },
    { name: '@deepseek-ai/optional-peer', manifest: {} },
    { name: '@deepseek-ai/dev-only', manifest: {} },
    { name: '@deepseek-ai/separate-provider', manifest: {} },
  ]
  assert.deepEqual(
    productionPackageClosure(packages, '@deepseek-ai/dsh').map((entry) => entry.name),
    ['@deepseek-ai/dsh', '@deepseek-ai/peer', '@deepseek-ai/runtime'],
  )
})

test('preview staging preserves optional platform branches and their production descendants', () => {
  const packages = [
    { name: 'entry', manifest: { dependencies: { shadowed: '1' }, optionalDependencies: { platform: '1', shadowed: '2' } } },
    { name: 'platform', manifest: { os: ['darwin'], dependencies: { child: '1' }, peerDependencies: { peer: '1', skipped: '1' }, peerDependenciesMeta: { skipped: { optional: true } } } },
    { name: 'child', manifest: { dependencies: { platform: '1' } } },
    { name: 'peer', manifest: {} },
    { name: 'shadowed', manifest: { dependencies: { descendant: '1' } } },
    { name: 'descendant', manifest: {} },
    { name: 'skipped', manifest: {} },
  ]
  assert.deepEqual(Object.fromEntries(productionPackageClosure(packages, 'entry').map(({ name, optional }) => [name, optional])), {
    child: true, descendant: true, entry: false, peer: true, platform: true, shadowed: true,
  })
})

test('preview staging upgrades shared optional subtrees when a required path reaches them later', () => {
  const packages = [
    { name: 'entry', manifest: { dependencies: { required: '1' }, optionalDependencies: { platform: '1' } } },
    { name: 'platform', manifest: { os: ['darwin'], dependencies: { shared: '1', optionalOnly: '1' } } },
    { name: 'required', manifest: { dependencies: { shared: '1' } } },
    { name: 'shared', manifest: { dependencies: { child: '1' } } },
    { name: 'child', manifest: { dependencies: { shared: '1', entry: '1' } } },
    { name: 'optionalOnly', manifest: {} },
  ]
  for (const entries of [packages, [...packages].reverse()]) {
    assert.deepEqual(Object.fromEntries(productionPackageClosure(entries, 'entry').map(({ name, optional }) => [name, optional])), {
      child: false, entry: false, optionalOnly: true, platform: true, required: false, shared: false,
    })
  }
})

test('preview staging resolves npm from standard Windows and Unix Node layouts', () => {
  const candidates = npmCliCandidates(process.execPath, undefined)
  assert.ok(candidates.some((candidate) => candidate.endsWith(path.join('node_modules', 'npm', 'bin', 'npm-cli.js'))))
  assert.ok(candidates.some((candidate) => candidate.endsWith(path.join('lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'))))
})

test('preview staging reads the installed Office parser version when its package manifest is not exported', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-export-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const owner = path.join(fixture, 'office')
  const parser = path.join(owner, 'node_modules', 'fflate')
  await mkdir(parser, { recursive: true })
  const ownerManifest = path.join(owner, 'package.json')
  await writeFile(ownerManifest, JSON.stringify({ name: 'office' }))
  await writeFile(path.join(parser, 'package.json'), JSON.stringify({
    name: 'fflate', version: '0.8.3', exports: { '.': './index.cjs' },
  }))
  await writeFile(path.join(parser, 'index.cjs'), 'module.exports = {}\n')
  assert.equal((await installedDependencyManifest(ownerManifest, 'fflate')).version, '0.8.3')
})

test('Windows packaging consumes preview runtime only through an explicit receipt', async () => {
  const build = await readFile(path.join(root, 'scripts', 'build-windows.ps1'), 'utf8')
  assert.match(build, /\[string\]\$PreviewAppSource/)
  assert.match(build, /preview-runtime\.json/)
  assert.match(build, /upstream\.preview\.lock\.json/)
  assert.match(build, /Source-pack receipt does not match selected upstream lock/)
  assert.match(build, /if \(-not \$PreviewAppSource\) \{[\s\S]+verify-lock\.mjs[\s\S]+npm ci failed/)
  assert.match(build, /dshChannel = if \(\$ReleaseChannel -eq 'candidate'\) \{ 'preview' \} else \{ 'stable' \}/)
  assert.match(build, /footprint-budgets-preview\.json/)
  assert.match(build, /Candidate builds require -PreviewAppSource/)
  assert.match(build, /Stable source-pack receipt does not match upstream\.lock\.json/)
  assert.match(build, /\$ReleaseChannel -eq 'candidate'[\s\S]+footprint-budgets-preview\.json/)
})

test('macOS and Linux packaging fail closed unless the staged official source pack matches the selected lock', async () => {
  for (const filename of ['build-macos.sh', 'build-linux.sh']) {
    const build = await readFile(path.join(root, 'scripts', filename), 'utf8')
    assert.match(build, /PREVIEW_APP_SOURCE/)
    assert.match(build, /Candidate builds require PREVIEW_APP_SOURCE/)
    assert.match(build, /preview-runtime\.json/)
    assert.match(build, /upstream\.preview\.lock\.json/)
    assert.match(build, /source-pack receipt does not match selected upstream lock/i)
    assert.match(build, /dshPackageSetSha256/)
    assert.match(build, /footprint-budgets-preview\.json/)
  }
})

test('all product builds use measured relative baselines and defer baseline updates until release', async () => {
  const [windows, macos, linux, baseline, budgets, releaseNotes, updater] = await Promise.all([
    readFile(path.join(root, 'scripts', 'build-windows.ps1'), 'utf8'),
    readFile(path.join(root, 'scripts', 'build-macos.sh'), 'utf8'),
    readFile(path.join(root, 'scripts', 'build-linux.sh'), 'utf8'),
    readFile(path.join(root, 'config', 'footprint-baseline.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'config', 'footprint-budgets.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'docs', 'release-writing.md'), 'utf8'),
    readFile(path.join(root, 'scripts', 'update-footprint-baseline.mjs'), 'utf8'),
  ])
  assert.ok(baseline.platforms['windows-x64'])
  for (const [platform, metrics] of Object.entries(baseline.platforms)) {
    assert.deepEqual(Object.keys(metrics).sort(), Object.keys(budgets.platforms[platform]).sort())
  }
  assert.match(windows, /--relative-baseline \$FootprintBaseline/)
  assert.match(macos, /--relative-baseline "\$FOOTPRINT_BASELINE"/)
  assert.match(linux, /--relative-baseline "\$FOOTPRINT_BASELINE"/)
  for (const build of [windows, macos, linux]) assert.doesNotMatch(build, /update-footprint-baseline/)
  assert.match(releaseNotes, /发布成功后[\s\S]+node scripts\/update-footprint-baseline\.mjs <footprint\.json>/)
  assert.match(updater, /usage: node scripts\/update-footprint-baseline\.mjs <footprint\.json>/)
})

function assertReviewedSourceRouting(workflow, stableLock) {
  const expected = workflow.match(/const expected=preview\?'([^']+)':'([^']+)'/)
  const pnpm = workflow.match(/pnpm\.sourceBuild\.reviewedCommit!=='([^']+)'/)?.[1]
  assert.ok(expected, 'the main guard must name its fixed source pins')
  const [, preview, stable] = expected
  for (const pin of [preview, stable, pnpm]) assert.match(pin ?? '', /^[0-9a-f]{40}$/)
  assert.equal(stable, stableLock.dsh.reviewedCommit)
  assert.equal(pnpm, stableLock.pnpm.sourceBuild.reviewedCommit)
  assert.ok(workflow.includes("if(process.env.GITHUB_REF==='refs/heads/main')"))
  assert.ok(workflow.includes("if(lock.dsh.reviewedCommit!==expected||require('./upstream.lock.json').pnpm.sourceBuild.reviewedCommit!=='" + pnpm + "')throw Error"))
  assert.ok(workflow.includes("ref: ${{ github.ref == 'refs/heads/main' && (steps.preview.outputs.lockFile == 'upstream.preview.lock.json' && '" + preview + "' || '" + stable + "') || steps.preview.outputs.commit }}"))
  assert.ok(workflow.includes("ref: ${{ github.ref == 'refs/heads/main' && '" + pnpm + "' || steps.preview.outputs.pnpmCommit }}"))
}

test('CI builds one immutable official source package set and stages it natively on every platform', async () => {
  const workflow = await readFile(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(workflow, /preview-packed-runtime:/)
  assert.match(workflow, /repository: deepseek-ai\/deepseek-harness/)
  const stableLock = JSON.parse(await readFile(path.join(root, 'upstream.lock.json'), 'utf8'))
  assertReviewedSourceRouting(workflow, stableLock)
  assert.match(workflow, /pnpm --dir upstream run build:official/)
  assert.match(workflow, /pnpm --dir upstream run release:pack --family dsh --out dist\/npm --concurrency 8/)
  assert.match(workflow, /pnpm --dir upstream run release:pack --family vendor --out dist\/npm-vendor --concurrency 8/)
  assert.match(workflow, /pnpm --dir upstream\/native\/landlock-run\/packages\/entry pack --pack-destination/)
  assert.equal((workflow.match(/stage-preview-runtime\.mjs/g) ?? []).length, 3)
  assert.equal((workflow.match(/--packed-root preview-packed(?:\s|$)/gm) ?? []).length, 3)
  assert.doesNotMatch(workflow, /if: steps\.preview\.outputs\.channel == 'candidate'/)
  assert.match(workflow, /build-windows\.ps1 -PreviewAppSource preview-app/)
  assert.match(workflow, /PREVIEW_APP_SOURCE="\$PWD\/preview-app" bash scripts\/build-macos\.sh/)
  assert.match(workflow, /PREVIEW_APP_SOURCE="\$PWD\/preview-app" bash scripts\/build-linux\.sh/)
})

test('source routing rejects mismatched fixed pins and a pinned non-main checkout', async () => {
  const workflow = await readFile(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  const stable = JSON.parse(await readFile(path.join(root, 'upstream.lock.json'), 'utf8'))
  const changedGuard = workflow.replace(/const expected=preview\?'([0-9a-f]{40})'/,
    (_match, pin) => "const expected=preview?'" + (pin[0] === '0' ? '1' : '0') + pin.slice(1) + "'")
  assert.throws(() => assertReviewedSourceRouting(changedGuard, stable))
  const pinnedCandidate = workflow.replace('|| steps.preview.outputs.commit }}', "|| '" + '0'.repeat(40) + "' }}")
  assert.throws(() => assertReviewedSourceRouting(pinnedCandidate, stable))
})

test('preview footprint has a separate reviewed budget without weakening stable releases', async () => {
  const [stable, preview] = await Promise.all([
    readFile(path.join(root, 'config', 'footprint-budgets.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'config', 'footprint-budgets-preview.json'), 'utf8').then(JSON.parse),
  ])
  for (const platform of ['windows-x64', 'macos-x64', 'macos-arm64', 'linux-x64', 'linux-arm64']) {
    assert.ok(preview.platforms[platform])
    const budget = preview.platforms[platform]
    assert.ok(budget.officeRuntimeBytes > 0 && budget.officeRuntimeBytes <= 350000000)
    assert.ok(budget.speechRuntimeBytes > 0 && budget.speechRuntimeBytes <= 41000000)
    assert.ok(budget.extractedBytesWithoutOfficeAndSpeechRuntime <= stable.platforms[platform].extractedBytes * 1.01 + 10000000,
      `${platform} unrelated growth is limited to the reviewed document-preview allowance`)
    assert.ok(budget.extractedBytesWithoutOfficeRuntime <= budget.extractedBytesWithoutOfficeAndSpeechRuntime + budget.speechRuntimeBytes)
    assert.ok(budget.extractedBytes <= budget.extractedBytesWithoutOfficeRuntime + budget.officeRuntimeBytes)
    assert.ok(budget.archiveBytes < budget.extractedBytes)
  }
})

test('promoted stable source packs retain realistic headroom from candidate qualification', async (t) => {
  const [stableLock, previewLock, stable, preview] = await Promise.all([
    readFile(path.join(root, 'upstream.lock.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'upstream.preview.lock.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'config', 'footprint-budgets.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'config', 'footprint-budgets-preview.json'), 'utf8').then(JSON.parse),
  ])
  if (stableLock.dsh.reviewedCommit !== previewLock.dsh.reviewedCommit) {
    t.skip('Stable and candidate target different commits; this promotion-only comparison does not apply.')
    return
  }
  for (const platform of Object.keys(preview.platforms)) {
    for (const metric of ['archiveBytes', 'extractedBytes', 'files', 'directories', 'items']) {
      assert.ok(
        stable.platforms[platform][metric] >= preview.platforms[platform][metric] * 0.95,
        `${platform} stable ${metric} budget must retain at least 95% of its qualified candidate headroom`,
      )
    }
  }
})

test('source-pack staging rejects affected nested and vendor dependencies before discarding its lock', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-security-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const versions = {
    'node_modules/zod': ['zod', '4.6.7'],
    'node_modules/official/node_modules/zod': ['zod', '4.6.7'],
    'node_modules/undici': ['undici', '8.12.2'],
    'vendor/market/node_modules/undici': ['undici', '7.30.1'],
    'node_modules/fast-uri': ['fast-uri', '3.1.9'],
    'node_modules/legacy/node_modules/zod': ['zod', '3.25.76'],
  }
  async function writeGraph() {
    const packages = {}
    for (const [location, [name, version]] of Object.entries(versions)) {
      await mkdir(path.join(fixture, location), { recursive: true })
      await writeFile(path.join(fixture, location, 'package.json'), JSON.stringify({ name, version }))
      packages[location] = { version }
    }
    await writeFile(path.join(fixture, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  }
  await writeGraph()
  assert.equal((await verifyInstalledRuntimeDependencies(fixture)).length, 6)
  for (const [location, affected] of [
    ['node_modules/official/node_modules/zod', '4.4.3'],
    ['node_modules/undici', '8.11.2'],
    ['vendor/market/node_modules/undici', '7.30.0'],
    ['node_modules/fast-uri', '3.1.8'],
  ]) {
    const original = versions[location][1]
    versions[location][1] = affected
    await writeGraph()
    await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /requires >=/)
    versions[location][1] = original
  }
  await writeGraph()
  await writeFile(path.join(fixture, 'node_modules/official/node_modules/zod/package.json'),
    JSON.stringify({ name: 'zod', version: '4.4.3' }))
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /must match the generated lock/)
  for (const location of ['../escape/node_modules/zod', '/outside/node_modules/zod', 'C:/outside/node_modules/zod']) {
    await writeFile(path.join(fixture, 'package-lock.json'), JSON.stringify({
      packages: { [location]: { version: '4.6.7' } },
    }))
    await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /dependency location escapes runtime/)
  }
})

test('source-pack staging checks actual root, nested and vendor MCP manifests against the lock and shared advisory', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-mcp-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const clients = [
    'node_modules/@modelcontextprotocol/client',
    'node_modules/official/node_modules/@modelcontextprotocol/client',
    'vendor/market/node_modules/@modelcontextprotocol/client',
  ]
  const core = 'node_modules/@modelcontextprotocol/core'
  const packages = Object.fromEntries([...clients, core].map(location => [location, { version: '2.3.0' }]))
  async function writeManifest(location, name, version) {
    await mkdir(path.join(fixture, location), { recursive: true })
    await writeFile(path.join(fixture, location, 'package.json'), JSON.stringify({ name, version }))
  }
  async function writeLock() {
    await writeFile(path.join(fixture, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  }
  for (const location of clients) await writeManifest(location, '@modelcontextprotocol/client', '2.3.0')
  await writeManifest(core, '@modelcontextprotocol/core', '2.3.0')
  await writeLock()
  const checked = await verifyInstalledRuntimeDependencies(fixture)
  assert.equal(checked.length, 4)
  for (const entry of checked) {
    assert.equal(entry.version, '2.3.0')
    assert.equal(entry.manifestSha256, createHash('sha256').update(await readFile(path.join(fixture, entry.path, 'package.json'))).digest('hex'))
  }
  for (const location of clients) {
    for (const version of ['2.2.0', '2.3.0-rc.1']) {
      packages[location].version = version
      await writeManifest(location, '@modelcontextprotocol/client', version)
      await writeLock()
      await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /GHSA-6prh-2h8m-c8cw: affected or unknown MCP client/)
    }
    packages[location].version = '2.3.0'
    await writeManifest(location, '@modelcontextprotocol/client', '2.3.0')
  }
  await writeLock()
  await writeManifest(core, '@modelcontextprotocol/core', '2.2.0')
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /must match the generated lock/)
  packages[core].version = '2.2.0'
  await writeLock()
  assert.equal((await verifyInstalledRuntimeDependencies(fixture)).find(entry => entry.path === core).version, '2.2.0',
    'the shared advisory applies to client; core is recorded and must match its actual locked version')
  const bundled = 'node_modules/bundler/dist/mcp-copy'
  await writeManifest(bundled, '@modelcontextprotocol/client', '2.3.0')
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /installed MCP copy is missing from the generated lock/)
  packages[bundled] = { name: '@modelcontextprotocol/client', version: '2.3.0' }
  await writeLock()
  assert.ok((await verifyInstalledRuntimeDependencies(fixture)).some(entry => entry.path === bundled && entry.manifestSha256))
})

test('source-pack staging rejects external links unless a development source workspace matches its installed lock link', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-mcp-links-'))
  const external = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-mcp-external-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  t.after(() => rm(external, { recursive: true, force: true }))
  await writeFile(path.join(fixture, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }))
  const cycle = path.join(fixture, 'cycle')
  await symlink(fixture, cycle, process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await verifyInstalledRuntimeDependencies(fixture), [])
  await mkdir(path.join(fixture, 'node_modules'), { recursive: true })
  await symlink(external, path.join(fixture, 'node_modules', 'bridge'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /dependency path escapes runtime/)
  const options = { sourceWorkspaceRoots: [external] }
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture, options), /must match a generated lock file-link target/)
  const sourceLocation = path.relative(fixture, external).split(path.sep).join('/')
  const packages = {
    'node_modules/bridge': { resolved: sourceLocation, link: true },
    [sourceLocation]: { name: 'bridge', version: '1.0.0' },
  }
  await writeFile(path.join(external, 'package.json'), JSON.stringify({ name: 'bridge', version: '1.0.0' }))
  const writeLock = () => writeFile(path.join(fixture, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  await writeLock()
  assert.deepEqual(await verifyInstalledRuntimeDependencies(fixture, options), [])
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture), /dependency path escapes runtime/,
    'the same lock file link remains forbidden for production staging without explicit development roots')
  const mcp = 'node_modules/@modelcontextprotocol/client'
  await mkdir(path.join(external, mcp), { recursive: true })
  const writeClient = version => writeFile(path.join(external, mcp, 'package.json'), JSON.stringify({ name: '@modelcontextprotocol/client', version }))
  await writeClient('2.2.0')
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture, options), /installed MCP copy is missing from the generated lock/)
  packages[`${sourceLocation}/${mcp}`] = { version: '2.2.0' }
  await writeLock()
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture, options), /GHSA-6prh-2h8m-c8cw: affected or unknown MCP client/)
  packages[`${sourceLocation}/${mcp}`].version = '2.3.0'
  await writeClient('2.3.0')
  await writeLock()
  const [checked] = await verifyInstalledRuntimeDependencies(fixture, options)
  assert.equal(checked.path, `${sourceLocation}/${mcp}`)
  assert.equal(checked.version, '2.3.0')
  assert.equal(checked.manifestSha256, createHash('sha256').update(await readFile(path.join(external, mcp, 'package.json'))).digest('hex'))
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture, { sourceWorkspaceRoots: [path.dirname(fixture)] }),
    /not its repository ancestor/)
  const third = await mkdtemp(path.join(os.tmpdir(), 'dsh-preview-mcp-third-'))
  t.after(() => rm(third, { recursive: true, force: true }))
  await symlink(third, path.join(external, 'third'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verifyInstalledRuntimeDependencies(fixture, options), /dependency path escapes runtime/)
})

test('Office ZIP parser policy covers newer libreoffice-kit versions via range override and rejects vulnerable fflate', async () => {
  const app = JSON.parse(await readFile(path.join(root, 'app/package.json'), 'utf8'))
  assert.equal(app.overrides['fflate@>=0.8.0 <0.8.3'], '0.8.3',
    'range override ensures newer libreoffice-kit releases still receive the patched ZIP parser')
  assert.equal(
    verifyOfficeZipParserPolicy(app.overrides, { version: '0.2.4' }, { version: '0.8.3' }),
    '0.8.3',
  )
  assert.equal(
    verifyOfficeZipParserPolicy(app.overrides, { version: '0.3.0' }, { version: '0.8.4' }),
    '0.8.4',
  )
  assert.throws(
    () => verifyOfficeZipParserPolicy(app.overrides, { version: '0.2.4' }, { version: '0.8.2' }),
    /must be >= 0\.8\.3/,
  )
})
