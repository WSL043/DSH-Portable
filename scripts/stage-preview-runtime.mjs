import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { classifyProductVersion } from './version-policy.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
    windowsHide: true,
    shell: false,
  }).trim()
}

function readPackedManifest(tarball) {
  return JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json']))
}

async function sha256(filename) {
  const bytes = await readFile(filename)
  return createHash('sha256').update(bytes).digest('hex')
}

export function npmCliCandidates(executable = process.execPath, npmExecPath = process.env.npm_execpath) {
  const executableDirectory = path.dirname(executable)
  const runtimePrefix = path.dirname(executableDirectory)
  return [...new Set([
    npmExecPath,
    path.join(executableDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(runtimePrefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(runtimePrefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean))]
}

function npmCliFromRuntime(explicit) {
  if (explicit) return path.resolve(explicit)
  const candidates = npmCliCandidates()
  const candidate = candidates.find((filename) => existsSync(filename))
  if (!candidate) throw new Error(`npm CLI not found; pass --npm-cli. Checked:\n${candidates.join('\n')}`)
  return candidate
}

const MIN_SAFE_OFFICE_FFLATE = '0.8.3'

function parseSemverTuple(version) {
  const match = String(version ?? '').trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  return match ? match.slice(1).map(Number) : null
}

function compareSemverTuple(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

export function verifyOfficeZipParserPolicy(overrides, office, installedFflate) {
  const minSafe = parseSemverTuple(MIN_SAFE_OFFICE_FFLATE)
  const actual = parseSemverTuple(installedFflate?.version)
  assert.ok(actual && compareSemverTuple(actual, minSafe) >= 0,
    `staged Office ZIP parser fflate@${installedFflate?.version ?? 'unknown'} must be >= ${MIN_SAFE_OFFICE_FFLATE}`)
  const exactOverride = overrides?.[`@deepseek-ai/libreoffice-kit@${office?.version}`]?.fflate
  const rangeOverride = overrides?.['fflate@>=0.8.0 <0.8.3']
  const reviewedParser = exactOverride ?? rangeOverride
  if (reviewedParser) {
    const reviewedTuple = parseSemverTuple(reviewedParser)
    assert.ok(reviewedTuple && compareSemverTuple(reviewedTuple, minSafe) >= 0,
      `Office ZIP parser override for ${office?.version} must be >= ${MIN_SAFE_OFFICE_FFLATE}`)
    assert.ok(compareSemverTuple(actual, reviewedTuple) >= 0,
      'staged Office ZIP parser must use the reviewed patched version or newer')
  }
  return installedFflate.version
}

export async function installedDependencyManifest(ownerManifest, packageName) {
  // Resolve the public entry point first. Packages may deliberately omit
  // ./package.json from exports, so requiring that private subpath is invalid.
  const entry = createRequire(ownerManifest).resolve(packageName)
  for (let directory = path.dirname(entry); ; directory = path.dirname(directory)) {
    const manifestPath = path.join(directory, 'package.json')
    let manifest
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (manifest?.name) {
      assert.equal(manifest.name, packageName, `resolved ${packageName} entry belongs to the expected package`)
      return manifest
    }
    if (directory === path.dirname(directory)) throw new Error(`package manifest not found for ${packageName}`)
  }
}

export async function inventoryPackedRuntime({ packedRoot, lock }) {
  const families = [
    ['dsh', 'npm'],
    ['vendor', 'npm-vendor'],
    ['landlock', 'npm-landlock'],
  ]
  const packages = []
  for (const [family, directoryName] of families) {
    const directory = path.join(packedRoot, directoryName)
    const filenames = (await readdir(directory).catch(error => {
      if (error.code === 'ENOENT' && lock.dsh.packedFamilies[family] === 0) return []
      throw error
    })).filter((name) => name.endsWith('.tgz')).sort()
    assert.equal(filenames.length, lock.dsh.packedFamilies[family], `${family} packed package count`)
    for (const filename of filenames) {
      const tarball = path.join(directory, filename)
      const manifest = readPackedManifest(tarball)
      assert.match(manifest.name ?? '', /^@deepseek-ai\//, `${filename} package scope`)
      if (family === 'dsh') assert.equal(manifest.version, lock.dsh.version, `${manifest.name} preview version`)
      packages.push({ family, filename, tarball, name: manifest.name, version: manifest.version, manifest, sha256: await sha256(tarball) })
    }
  }
  const byName = new Map(packages.map((entry) => [entry.name, entry]))
  assert.equal(byName.size, packages.length, 'packed package names must be unique')
  assert.equal(byName.get(lock.dsh.package)?.version, lock.dsh.version, 'preview entry package')
  return packages
}

export function productionPackageClosure(packages, entryName) {
  const byName = new Map(packages.map((entry) => [entry.name, entry]))
  assert.equal(byName.has(entryName), true, `preview entry package is missing: ${entryName}`)
  const selected = new Map()
  const pending = [[entryName, false]]
  while (pending.length > 0) {
    const [name, optional] = pending.pop()
    const previous = selected.get(name)
    // A required path upgrades an optional subtree and revisits its descendants.
    if (previous && (!previous.optional || optional)) continue
    const entry = byName.get(name)
    if (!entry) continue
    selected.set(name, { ...entry, optional })
    const manifest = entry.manifest ?? {}
    const optionalDependencies = manifest.optionalDependencies ?? {}
    const peerMeta = manifest.peerDependenciesMeta ?? {}
    const required = new Set([
      ...Object.keys(manifest.dependencies ?? {}).filter((dependency) => !Object.hasOwn(optionalDependencies, dependency)),
      ...Object.keys(manifest.peerDependencies ?? {}).filter((dependency) => peerMeta[dependency]?.optional !== true),
    ])
    for (const dependency of required) {
      if (byName.has(dependency)) pending.push([dependency, optional])
    }
    for (const dependency of Object.keys(optionalDependencies)) {
      if (byName.has(dependency)) pending.push([dependency, true])
    }
  }
  return [...selected.values()].sort((left, right) => left.name.localeCompare(right.name))
}

// Prereleases and malformed versions are unknown rather than an inferred pass.
function affectedClientVersion(version) {
  if (typeof version !== 'string') return null
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (!match) return null
  const parts = match.slice(1, 4).map(Number)
  if (!parts.every(Number.isSafeInteger)) return null
  return parts[0] === 2 && parts[1] < 3
}

export async function verifyInstalledRuntimeDependencies(runtimeRoot, { sourceWorkspaceRoots = [] } = {}) {
  // Source-pack staging resolves a fresh graph, then discards its generated lock.
  // Check every matching lock location against installed manifests first, including
  // nested packages and local vendor packages; root-only resolution misses exact pins.
  const minimums = { zod: { 4: [4, 6, 7] }, undici: { 7: [7, 30, 1], 8: [8, 12, 2] }, 'fast-uri': { 3: [3, 1, 9] } }
  const lock = JSON.parse(await readFile(path.join(runtimeRoot, 'package-lock.json'), 'utf8'))
  assert.ok(lock.packages && typeof lock.packages === 'object', 'staged npm lock must inventory installed packages')
  const checked = []
  const checkedLocations = new Set()
  const checkedManifests = new Set()
  const mcpName = /^@modelcontextprotocol\/(?:client|core)$/
  const lockedName = /(?:^|\/)node_modules\/(zod|undici|fast-uri|@modelcontextprotocol\/(?:client|core))$/
  const canonicalRoot = await realpath(runtimeRoot)
  const sourceWorkspaces = []
  function within(directory, filename) {
    const relative = path.relative(directory, filename)
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  // Development npm installs retain source file links. This opt-in is only for
  // explicitly reviewed link targets; production staging passes no extra roots.
  for (const sourceRoot of sourceWorkspaceRoots) {
    assert.ok(path.isAbsolute(sourceRoot), 'source workspace root must be explicit and absolute')
    const canonical = await realpath(sourceRoot)
    assert.ok(!within(canonical, canonicalRoot) && !within(canonicalRoot, canonical),
      'source workspace must be separate from the runtime, not its repository ancestor')
    let sourceLocation
    for (const [linkLocation, entry] of Object.entries(lock.packages)) {
      if (entry.link !== true || typeof entry.resolved !== 'string') continue
      if (await realpath(path.resolve(runtimeRoot, entry.resolved)) === canonical) {
        assert.ok(!path.isAbsolute(linkLocation) && !path.win32.isAbsolute(linkLocation)
          && !linkLocation.split(/[\\/]/).includes('..'), 'source workspace link must be inside the runtime')
        assert.equal(await realpath(path.resolve(runtimeRoot, linkLocation)), canonical,
          'installed source workspace file link must match its generated lock target')
        sourceLocation = entry.resolved.replaceAll('\\', '/')
        break
      }
    }
    assert.ok(sourceLocation && Object.hasOwn(lock.packages, sourceLocation),
      `source workspace must match a generated lock file-link target: ${sourceRoot}`)
    sourceWorkspaces.push({ canonical, sourceLocation })
  }
  function assertContained(filename) {
    assert.ok([canonicalRoot, ...sourceWorkspaces.map(source => source.canonical)].some(directory => within(directory, filename)),
      `dependency path escapes runtime: ${filename}`)
  }
  async function checkInstalled(location, name, entry, bytes) {
    const manifestPath = path.resolve(runtimeRoot, location, 'package.json')
    const relative = path.relative(path.resolve(runtimeRoot), manifestPath)
    const sourceLocation = sourceWorkspaces.some(source => location.startsWith(`${source.sourceLocation}/`)
      && !location.slice(source.sourceLocation.length + 1).split(/[\\/]/).includes('..'))
    assert.ok(!path.isAbsolute(location) && !path.win32.isAbsolute(location) && (sourceLocation
      || !location.split(/[\\/]/).includes('..') && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)),
      `dependency location escapes runtime: ${location}`)
    const canonicalManifest = await realpath(manifestPath)
    assertContained(canonicalManifest)
    bytes ??= await readFile(manifestPath)
    const installed = JSON.parse(bytes.toString('utf8'))
    assert.equal(installed.name, name, `installed package at ${location}`)
    if (entry.name !== undefined) assert.equal(installed.name, entry.name, `installed name at ${location} must match the generated lock`)
    assert.equal(installed.version, entry.version, `installed version at ${location} must match the generated lock`)
    assert.ok(typeof installed.version === 'string' && installed.version.length > 0, `installed version at ${location} is missing`)
    if (name === '@modelcontextprotocol/client') {
      assert.equal(affectedClientVersion(installed.version), false,
        `GHSA-6prh-2h8m-c8cw: affected or unknown MCP client version at ${location}@${installed.version}`)
    }
    const version = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(installed.version)
    const major = Number(installed.version.split('.')[0])
    const minimum = minimums[name]?.[major]
    if (minimum) {
      assert.ok(version, `${location} must use a patched stable version`)
      const actual = version.slice(1, 4).map(Number)
      const comparison = actual.map((part, index) => part - minimum[index]).find((difference) => difference !== 0) ?? 0
      assert.ok(comparison >= 0, `${location}@${installed.version} requires >=${minimum.join('.')}`)
    }
    checked.push({ path: location, name, version: installed.version,
      ...(mcpName.test(name) ? { manifestSha256: createHash('sha256').update(bytes).digest('hex') } : {}),
    })
    checkedLocations.add(location)
    checkedManifests.add(canonicalManifest)
  }
  for (const [location, entry] of Object.entries(lock.packages)) {
    const name = lockedName.exec(location)?.[1]
    if (name) await checkInstalled(location, name, entry)
  }

  // Bundled or vendored copies may be absent from npm's generated lock. Inspect
  // actual package metadata too, including aliases, without reading SDK code.
  const seenDirectories = new Set()
  const pending = [{ directory: path.resolve(runtimeRoot), location: '' }]
  while (pending.length) {
    const { directory, location } = pending.pop()
    const canonical = await realpath(directory)
    assertContained(canonical)
    if (seenDirectories.has(canonical)) continue
    seenDirectories.add(canonical)
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name)
      let directoryEntry = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        assertContained(await realpath(filename))
        directoryEntry = (await stat(filename)).isDirectory()
      }
      if (directoryEntry) {
        pending.push({ directory: filename, location: location ? `${location}/${entry.name}` : entry.name })
      } else if (entry.name === 'package.json') {
        const bytes = await readFile(filename)
        let installed
        try { installed = JSON.parse(bytes.toString('utf8')) }
        catch (error) { if (mcpName.test(lockedName.exec(location)?.[1] ?? '')) throw error; continue }
        const expected = lockedName.exec(location)?.[1]
        if (!mcpName.test(installed?.name ?? '') && !mcpName.test(expected ?? '')) continue
        let lockLocation = location
        if (!Object.hasOwn(lock.packages, lockLocation) && sourceWorkspaces.length) {
          const canonicalManifest = await realpath(filename)
          if (checkedManifests.has(canonicalManifest)) continue
          const source = sourceWorkspaces.find(source => within(source.canonical, canonicalManifest))
          if (source) lockLocation = `${source.sourceLocation}/${path.relative(source.canonical, path.dirname(canonicalManifest)).split(path.sep).join('/')}`
        }
        assert.ok(Object.hasOwn(lock.packages, lockLocation), `installed MCP copy is missing from the generated lock: ${location}`)
        if (!checkedLocations.has(lockLocation)) await checkInstalled(lockLocation, expected ?? installed.name, lock.packages[lockLocation], bytes)
      }
    }
  }
  return checked
}

async function reviewedBuildInputs(packedRoot, lock, stableLock) {
  const frontend = JSON.parse(await readFile(path.join(packedRoot, 'source-dependency-receipt.json'), 'utf8'));
  assert.equal(frontend.sourceCommit, lock.dsh.reviewedCommit, 'reviewed frontend source');
  assert.equal(frontend.dependency?.version, stableLock.dsh.buildDependencies.zod.version, 'reviewed frontend Zod');
  assert.ok(['patched', 'upstream-already-fixed-or-no-v4'].includes(frontend.status), 'source dependency preparation succeeded');
  const build = stableLock.pnpm.sourceBuild;
  const report = JSON.parse(await readFile(path.join(packedRoot, 'pnpm', 'report.json'), 'utf8'));
  assert.equal(report.passed, true, 'package-manager build and actual consumer probes passed');
  assert.equal(report.sourceCommit, build.reviewedCommit, 'reviewed package-manager source');
  assert.equal(report.sourcePatchSha256, build.patchSha256, 'reviewed package-manager patch');
  assert.equal(report.resolvedLockSha256, build.resolvedLockSha256, 'reviewed package-manager dependency graph');
  assert.equal(report.packageFile, `pnpm-${stableLock.pnpm.version}.tgz`, 'expected package-manager filename');
  const tarball = path.join(packedRoot, 'pnpm', report.packageFile);
  assert.equal(await sha256(tarball), report.packageSha256, 'built package-manager archive');
  const manifest = readPackedManifest(tarball);
  assert.equal(manifest.name, stableLock.pnpm.package);
  assert.equal(manifest.version, stableLock.pnpm.version);
  const embedded = JSON.parse(run('tar', ['-xOf', tarball, 'package/dist/portable-source-build.json']));
  assert.equal(embedded.sourceCommit, build.reviewedCommit);
  assert.equal(embedded.sourcePatchSha256, build.patchSha256);
  assert.deepEqual(embedded.inlineUndiciVersions, [build.inlineUndici]);
  assert.equal(embedded.distributedUndici, build.distributedUndici);
  assert.ok(report.consumers.some(c => c.mode === 'normal' && c.code === 0 && c.uncaught === 0 && c.calls === 0));
  assert.ok(report.consumers.some(c => c.mode === 'malformed' && c.code === 1 && c.uncaught === 0 && c.calls === 0));
  return { tarball, embedded, frontend, report };
}

export async function stagePreviewRuntime({ packedRoot, output, npmCli, lockFile }) {
  const product = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  lockFile ||= classifyProductVersion(product.version).channel === 'candidate' ? 'upstream.preview.lock.json' : 'upstream.lock.json'
  const [lock, stableLock] = await Promise.all([
    readFile(path.resolve(root, lockFile), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'upstream.lock.json'), 'utf8').then(JSON.parse),
  ])
  const stableRuntimeManifest = JSON.parse(await readFile(path.join(root, 'app', 'package.json'), 'utf8'))
  const packages = await inventoryPackedRuntime({ packedRoot, lock })
  const runtimePackages = productionPackageClosure(packages, lock.dsh.package)
  const reviewedBuild = stableLock.pnpm.sourceBuild ? await reviewedBuildInputs(packedRoot, lock, stableLock) : undefined
  await rm(output, { recursive: true, force: true })
  await mkdir(path.join(output, 'vendor'), { recursive: true })
  const sourceFilter = (source) => !source.split(path.sep).includes('node_modules')
  await cp(path.join(root, 'desktop-bridge'), path.join(output, 'desktop-bridge'), { recursive: true, filter: sourceFilter })
  await cp(
    path.join(root, 'app', 'vendor', 'dsh-portable-plugin-market'),
    path.join(output, 'vendor', 'dsh-portable-plugin-market'),
    { recursive: true, filter: sourceFilter },
  )

  // The official dist directory also contains development fixtures and
  // separately installable providers. A normal npm install starts at the DSH
  // entry package and follows production dependencies; mirror that contract
  // instead of turning every packed tarball into a product dependency.
  const dependencies = {}
  const optionalDependencies = {}
  for (const entry of runtimePackages) {
    const target = entry.optional ? optionalDependencies : dependencies
    target[entry.name] = pathToFileURL(entry.tarball).href
  }
  dependencies['@wsl043/dsh-portable-desktop-bridge'] = 'file:desktop-bridge'
  dependencies[stableLock.pluginMarket.package] = 'file:vendor/dsh-portable-plugin-market'
  const pnpmSpec = reviewedBuild ? `file:vendor/pnpm-${stableLock.pnpm.version}-portable.tgz` : stableLock.pnpm.version
  if (reviewedBuild) await cp(reviewedBuild.tarball, path.join(output, 'vendor', `pnpm-${stableLock.pnpm.version}-portable.tgz`))
  dependencies[stableLock.pnpm.package] = pnpmSpec
  const manifest = {
    name: 'deepseek-harness-portable-preview-runtime',
    version: lock.dsh.version,
    private: true,
    license: 'Apache-2.0',
    dependencies,
    optionalDependencies,
    overrides: stableRuntimeManifest.overrides,
  }
  await writeFile(path.join(output, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const cli = npmCliFromRuntime(npmCli)
  run(process.execPath, [cli, 'install', '--no-audit', '--no-fund', '--install-links'], {
    cwd: output,
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      DSH_TELEMETRY_DISABLED: '1',
    },
    timeout: 30 * 60 * 1000,
  })

  if (reviewedBuild) {
    const managerRoot = path.join(output, 'node_modules', stableLock.pnpm.package)
    for (const [name, digest] of Object.entries(reviewedBuild.embedded.outputHashes)) assert.equal(await sha256(path.join(managerRoot, 'dist', name)), digest, `installed package-manager ${name}`)
    const distributed = JSON.parse(await readFile(path.join(managerRoot, 'dist/node_modules/undici/package.json'), 'utf8'))
    assert.equal(distributed.version, stableLock.pnpm.sourceBuild.distributedUndici, 'installed distributed Undici')
    await writeFile(path.join(output, 'source-build-dependencies.json'), `${JSON.stringify({ frontend: reviewedBuild.frontend, pnpm: reviewedBuild.embedded }, null, 2)}\n`)
  }
  const dependencySecurity = await verifyInstalledRuntimeDependencies(output)
  console.log(`Staged dependency security checks: ${JSON.stringify(dependencySecurity)}`)

  const installed = JSON.parse(await readFile(path.join(output, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
  assert.equal(installed.version, lock.dsh.version, 'installed preview entry version')
  const officeManifest = path.join(output, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'package.json')
  if (existsSync(officeManifest)) {
    const office = JSON.parse(await readFile(officeManifest, 'utf8'))
    const fflate = await installedDependencyManifest(officeManifest, 'fflate')
    verifyOfficeZipParserPolicy(manifest.overrides, office, fflate)
  }
  const runtimeManifest = {
    name: manifest.name,
    version: manifest.version,
    private: true,
    license: manifest.license,
    overrides: manifest.overrides,
    dependencies: {
      [lock.dsh.package]: lock.dsh.version,
      '@wsl043/dsh-portable-desktop-bridge': 'file:desktop-bridge',
      [stableLock.pluginMarket.package]: 'file:vendor/dsh-portable-plugin-market',
      [stableLock.pnpm.package]: pnpmSpec,
    },
  }
  await writeFile(path.join(output, 'package.json'), `${JSON.stringify(runtimeManifest, null, 2)}\n`, 'utf8')
  await rm(path.join(output, 'package-lock.json'), { force: true })
  const aggregate = createHash('sha256')
  for (const entry of packages) aggregate.update(`${entry.family}\0${entry.name}\0${entry.version}\0${entry.sha256}\n`)
  const receipt = {
    schemaVersion: 1,
    channel: lock.channel,
    dshVersion: lock.dsh.version,
    dshCommit: lock.dsh.reviewedCommit,
    packageCount: packages.length,
    runtimePackageCount: runtimePackages.length,
    packageSetSha256: aggregate.digest('hex'),
    dependencySecurity,
    packages: packages.map(({ family, name, version, sha256: digest }) => ({ family, name, version, sha256: digest })),
  }
  await writeFile(path.join(output, 'preview-runtime.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
  return receipt
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'packed-root': { type: 'string' },
      output: { type: 'string' },
      'npm-cli': { type: 'string' },
      'lock-file': { type: 'string' },
    },
  })
  if (!values['packed-root'] || !values.output) {
    throw new Error('usage: node scripts/stage-preview-runtime.mjs --packed-root <dist> --output <app> [--npm-cli <npm-cli.js>]')
  }
  const receipt = await stagePreviewRuntime({
    packedRoot: path.resolve(values['packed-root']),
    output: path.resolve(values.output),
    npmCli: values['npm-cli'],
    lockFile: values['lock-file'],
  })
  console.log(JSON.stringify(receipt, null, 2))
}
