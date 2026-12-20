import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFile, spawn } from 'node:child_process'
import { copyFile, readFile, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { readLogTail, redactDiagnosticText } from '../launcher/diagnostic-policy.mjs'
import { ensureRuntimeCapsule } from '../launcher/runtime-capsule.mjs'
import { comparePortableVersions } from '../launcher/update-core.mjs'

const execFileAsync = promisify(execFile)
// Finish only this disposable installation; the desktop may outlive its updater.
function validatePendingUpdate() {
  return new Promise((resolve, reject) => {
    const updater = spawn(path.join(destination, 'launcher', 'DSH-FullUpdater.exe'), [
      '--destination', destination, '--manifest', 'http://127.0.0.1:1/unreachable.json',
      '--allow-http', '--result', resultPath,
    ], { windowsHide: true, shell: false, stdio: 'ignore', timeout: 10 * 60 * 1000 })
    updater.once('error', reject)
    updater.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`The full updater exited with ${signal || code}.`)))
  })
}

const projectRoot = path.resolve(import.meta.dirname, '..')
const oldArchive = path.resolve(process.argv[2] || '')
const artifacts = path.resolve(process.argv[3] || path.join(projectRoot, 'artifacts'))
const runningHostUpgrade = process.argv.includes('--running-host')
const sourceOverlay = process.argv.includes('--source-overlay')
const simulateWebViewBusy = process.argv.includes('--simulate-webview-busy')
const newArchive = path.join(artifacts, 'DSH-Portable-windows-x64-offline.zip')
const componentArchive = path.join(artifacts, 'DSH-Portable-update-windows-x64.zip')
const fullManifestPath = path.join(artifacts, 'portable-manifest.json')
const componentManifestPath = path.join(artifacts, 'portable-update-windows-x64.json')

assert.equal(process.platform, 'win32', 'the release upgrade smoke requires Windows')
assert.ok(oldArchive, 'pass the prior Windows offline ZIP as the first argument')

const [newArchiveBytes, componentArchiveBytes, fullManifestSource, componentManifestSource] = await Promise.all([
  readFile(newArchive),
  readFile(componentArchive),
  readFile(fullManifestPath, 'utf8').then(JSON.parse),
  readFile(componentManifestPath, 'utf8').then(JSON.parse),
])
const payload = fullManifestSource?.payloads?.windowsX64
assert.ok(['stable', 'candidate'].includes(fullManifestSource.releaseChannel), 'the complete-package manifest must target a product release channel')
assert.equal(componentManifestSource.releaseChannel, fullManifestSource.releaseChannel, 'the component and complete-package manifests must target the same channel')
assert.equal(newArchiveBytes.length, payload?.bytes, 'new full archive size does not match its manifest')
assert.equal(createHash('sha256').update(newArchiveBytes).digest('hex'), payload?.sha256, 'new full archive digest does not match its manifest')

// Published predecessors do not all recognize short-path command lines from a
// long-path desktop. Initialize the predecessor consistently; the candidate's
// bidirectional alias behavior is tested separately.
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-release-upgrade-')))
const extracted = path.join(root, 'DSH-Portable')
const destination = path.join(root, 'DSH Portable 旧版迁移 ü')
const targetSourceRoot = path.join(root, 'target-source')
const resultPath = path.join(root, 'upgrade-result.json')
let activeProductRoot = destination
let fullManifestBody = null
let componentManifestBody = null
let oldHost = null
let productUpgradeLogOffset = 0
let expectedPluginVersions = null

async function waitFor(predicate, message, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(message)
}

async function launcherLog(productRoot = activeProductRoot) {
  return readFile(path.join(productRoot, 'data', 'logs', 'launcher.log'), 'utf8').catch(() => '')
}

async function stopFinishedProduct({ bestEffort = false } = {}) {
  const executable = path.join(activeProductRoot, 'DeepSeek-Herness.exe')
  if (!await stat(executable).then(() => true, () => false)) return
  try {
    await execFileAsync(executable, ['stop', '--no-browser', '--json'], {
      cwd: destination,
      timeout: 90_000,
      windowsHide: true,
    })
  } catch (error) {
    if (!bestEffort) throw error
  }
}

async function failureDiagnostics() {
  const diagnostics = {}
  for (const relative of ['data/logs/launcher.log', 'data/logs/portable-errors.jsonl', 'data/runtime/process.json', 'data/runtime/desktop-host.pid']) {
    try { diagnostics[relative] = readLogTail(path.join(activeProductRoot, relative), 16000) } catch {}
  }
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:DSH_UPGRADE_DIAGNOSTIC_SCOPE) } | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'], {
      env: { ...process.env, DSH_UPGRADE_DIAGNOSTIC_SCOPE: path.basename(root) },
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    })
    diagnostics.processes = stdout
  } catch (error) { diagnostics.processes = String(error.message) }
  return redactDiagnosticText(JSON.stringify(diagnostics))
}
const server = createServer((request, response) => {
  if (request.url === '/portable-manifest.json') {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': fullManifestBody.length })
    response.end(fullManifestBody)
    return
  }
  if (request.url === '/portable-update-windows-x64.json') {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': componentManifestBody.length })
    response.end(componentManifestBody)
    return
  }
  if (request.url === '/payload.zip') {
    response.writeHead(200, { 'content-type': 'application/zip', 'content-length': newArchiveBytes.length })
    response.end(newArchiveBytes)
    return
  }
  if (request.url === '/component.zip') {
    response.writeHead(200, { 'content-type': 'application/zip', 'content-length': componentArchiveBytes.length })
    response.end(componentArchiveBytes)
    return
  }
  response.writeHead(404).end()
})

upgrade: try {
  await mkdir(targetSourceRoot, { recursive: true })
  await execFileAsync('tar.exe', ['-x', '-f', newArchive, '-C', targetSourceRoot, 'DSH-Portable/launcher', 'DSH-Portable/licenses/COMPONENTS.json'], {
    timeout: 5 * 60 * 1000, windowsHide: true,
  })
  const targetComponents = JSON.parse(await readFile(path.join(targetSourceRoot, 'DSH-Portable', 'licenses', 'COMPONENTS.json'), 'utf8'))
  const { defaultsForProduct } = await import(pathToFileURL(path.join(targetSourceRoot, 'DSH-Portable', 'launcher', 'default-plugins.mjs')).href)
  expectedPluginVersions = Object.fromEntries(defaultsForProduct({ root: path.join(targetSourceRoot, 'DSH-Portable') }).map(plugin => [plugin.name, plugin.version]))
  await execFileAsync('tar.exe', ['-x', '-f', oldArchive, '-C', root], { timeout: 5 * 60 * 1000, windowsHide: true })
  await rename(extracted, destination)
  const oldComponents = JSON.parse(await readFile(path.join(destination, 'licenses', 'COMPONENTS.json'), 'utf8'))
  assert.notEqual(oldComponents.portableVersion, fullManifestSource.version, 'the prior package must differ from the target release')
  if (runningHostUpgrade) {
    // Initialize a real old-version profile before inserting preservation markers.
    // A marker-only directory is not an already-running user's profile.
    const oldNode = path.join(destination, 'runtime', 'node', 'node.exe')
    const oldEntry = await stat(path.join(destination, 'runtime-capsule.json')).then(
      () => [path.join(destination, 'launcher', 'runtime-entry.mjs'), 'portable-cli.mjs'],
      () => [path.join(destination, 'launcher', 'portable-cli.mjs')],
    )
    await execFileAsync(oldNode, [...oldEntry, 'start', '--no-browser', '--json'], {
      timeout: 120_000, windowsHide: true,
    })
  }
  const historicalCommunityNames = ['dsh-image-viewer', 'dsh-chat-manager']
  const emptyDefaultTarget = Object.keys(expectedPluginVersions).length === 0
  const priorProfile = await readFile(path.join(destination, 'data/dsh-home/profiles/web/package.json'), 'utf8').then(JSON.parse, error => { if (error.code === 'ENOENT') return {}; throw error })
  const priorCommunitySelection = (priorProfile.dsh?.profile?.bundles ?? []).filter(name => historicalCommunityNames.includes(name))
  if (emptyDefaultTarget) {
    for (const name of historicalCommunityNames) {
      const prior = await readFile(path.join(destination, 'data/dsh-home/profiles/web/node_modules', name, 'package.json'), 'utf8').then(JSON.parse, error => { if (error.code === 'ENOENT') return null; throw error })
      expectedPluginVersions[name] = prior?.version ?? null
    }
  }
  const markers = new Map([
    [path.join(destination, 'data', 'dsh-home', 'settings.yaml'), 'locale:\n  preference: zh\n'],
    [path.join(destination, 'data', 'dsh-home', 'portable-upgrade-session.marker'), 'keep-session\n'],
    [path.join(destination, 'data', 'dsh-home', 'profiles', 'web', 'portable-upgrade-plugin.marker'), 'keep-plugin\n'],
    // A comment-only YAML document stands in for the real credential store.
    [path.join(destination, 'data', 'dsh-home', '.credentials.yaml'), '# keep-credentials\n'],
    [path.join(destination, 'workspace', 'portable-upgrade-project.txt'), 'keep-workspace\n'],
    [path.join(destination, 'environments', 'research', 'data', 'dsh-home', 'settings.yaml'), 'locale: zh-CN\n'],
    [path.join(destination, 'environments', 'research', 'workspace', 'project.txt'), 'keep environment workspace\n'],
  ])
  for (const [filename, value] of markers) {
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, value)
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  fullManifestBody = Buffer.from(JSON.stringify({
    ...fullManifestSource,
    payloads: { windowsX64: { ...payload, url: `${origin}/payload.zip` } },
  }))
  componentManifestBody = Buffer.from(JSON.stringify({
    ...componentManifestSource,
    component: { ...componentManifestSource.component, urls: [`${origin}/component.zip`] },
  }))

  assert.ok(
    oldComponents.releaseChannel === fullManifestSource.releaseChannel
      || (oldComponents.releaseChannel === 'candidate' && fullManifestSource.releaseChannel === 'stable'),
    'only legacy candidate-to-stable migration or same-line upgrades are supported',
  )
  const canPreserveCoreAcrossUpgrade = Boolean(
    oldComponents.dshVersion
    && Number(oldComponents.shellContract) > 0
    && Number(oldComponents.shellContract) === Number(targetComponents.shellContract)
    && oldComponents.nodeVersion
    && oldComponents.nodeVersion === targetComponents.nodeVersion,
  )
  if (fullManifestSource.dshVersion && oldComponents.dshVersion !== fullManifestSource.dshVersion && !canPreserveCoreAcrossUpgrade) {
    const installedComponents = path.join(destination, 'licenses', 'COMPONENTS.json')
    const before = await readFile(installedComponents, 'utf8')
    await assert.rejects(execFileAsync(path.join(targetSourceRoot, 'DSH-Portable', 'launcher', 'DSH-FullUpdater.exe'), [
      '--upgrade-existing', '--manifest', `${origin}/portable-manifest.json`,
      '--destination', destination, '--allow-http', '--no-launch', '--result', resultPath,
    ], { timeout: 300_000, windowsHide: true }), { code: 1 })
    const refusal = JSON.parse(await readFile(resultPath, 'utf8'))
    assert.equal(refusal.status, 'failed')
    assert.match(refusal.message, /Could not prepare the current DSH core|未能为新版便携包准备当前 DSH 内核/)
    assert.equal(await readFile(installedComponents, 'utf8'), before)
    for (const [filename, value] of markers) assert.equal(await readFile(filename, 'utf8'), value)
    console.log('[upgrade-smoke] refused a mismatched core without changing the installation')
    break upgrade
  }
  const oldNode = path.join(destination, 'runtime', 'node', 'node.exe')
  const oldCli = path.join(destination, 'launcher', 'portable-cli.mjs')
  const oldEntry = await stat(path.join(destination, 'runtime-capsule.json')).then(
    () => [path.join(destination, 'launcher', 'runtime-entry.mjs'), 'portable-cli.mjs'],
    () => [oldCli],
  )
  const { stdout: decisionText } = await execFileAsync(oldNode, [
    ...oldEntry,
    'check-update',
    '--update-manifest', `${origin}/portable-update-windows-x64.json`,
    '--allow-http',
    '--force',
    '--json',
  ], { timeout: 60 * 1000, windowsHide: true })
  const decision = JSON.parse(decisionText)
  assert.ok(['available', 'full-package-required'].includes(decision.status), `unexpected update decision: ${decision.status}`)
  assert.equal(decision.delivery, decision.status === 'available' ? 'component' : 'full-package')

  const needsNewBootstrap = fullManifestSource.schemaVersion === 2
    && comparePortableVersions(oldComponents.portableVersion, '0.9.7') < 0
  let launcherLogOffset = 0
  if (decision.delivery === 'full-package') {
    if (runningHostUpgrade) {
      const oldExecutable = path.join(destination, 'DeepSeek-Herness.exe')
      oldHost = spawn(oldExecutable, [], {
        cwd: destination,
        env: {
          ...process.env,
          DSH_PORTABLE_SKIP_UPDATE_CHECK: '1',
          DSH_PORTABLE_TEST_HIDDEN: '1',
        },
        windowsHide: true,
        stdio: 'ignore',
      })
      await waitFor(
        async () => (await launcherLog()).includes('dsh-first-paint-ready'),
        'the old native desktop host did not become usable before the update',
      )
      launcherLogOffset = (await launcherLog()).length
    }
    if (needsNewBootstrap) {
      const refusalPath = path.join(root, 'legacy-updater-refusal.json')
      await assert.rejects(execFileAsync(path.join(destination, 'launcher', 'DSH-FullUpdater.exe'), [
        '--upgrade-existing', '--manifest', `${origin}/portable-manifest.json`,
        '--destination', destination, '--allow-http', '--no-launch', '--result', refusalPath,
      ], { timeout: 60_000, windowsHide: true }))
      const refusal = JSON.parse(await readFile(refusalPath, 'utf8'))
      assert.equal(refusal.status, 'failed')
      assert.match(refusal.message, /latest (?:launcher|bootstrap)|最新版启动器/i)
      for (const [filename, value] of markers) assert.equal(await readFile(filename, 'utf8'), value)
      assert.equal(JSON.parse(await readFile(path.join(destination, 'licenses', 'COMPONENTS.json'), 'utf8')).portableVersion, oldComponents.portableVersion)
      if (runningHostUpgrade) assert.equal(oldHost.exitCode, null, 'schema refusal must not stop the installed desktop')
      console.log('[upgrade-smoke] legacy updater refused full schema 2 before modifying the installation')
    }
    if (runningHostUpgrade && sourceOverlay) {
      await stopFinishedProduct()
      await waitFor(() => oldHost?.exitCode !== null, 'the old product host did not stop before the source-overlay upgrade', 30_000)
    }
    productUpgradeLogOffset = (await launcherLog()).length
    try {
      const updaterArguments = [
        '--upgrade-existing',
        '--manifest', `${origin}/portable-manifest.json`,
        '--destination', destination,
        '--allow-http',
        '--result', resultPath,
      ]
      if (!runningHostUpgrade || sourceOverlay) updaterArguments.push('--no-launch')
      // A relaunched desktop can inherit redirected pipes from the old updater.
      // Await the updater's exit, not pipe EOF from the long-lived new desktop.
      const updaterExecutable = needsNewBootstrap
        ? path.join(artifacts, 'DSH-Portable-windows-x64.exe')
        : path.join(destination, 'launcher', 'DSH-FullUpdater.exe')
      const updater = spawn(updaterExecutable, updaterArguments, {
        windowsHide: true,
        stdio: 'ignore',
        env: runningHostUpgrade ? {
          ...process.env,
          DSH_PORTABLE_SKIP_UPDATE_CHECK: '1',
          DSH_PORTABLE_TEST_HIDDEN: '1',
        } : process.env,
      })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          updater.kill()
          reject(new Error('The full updater exceeded its 10-minute limit.'))
        }, 10 * 60 * 1000)
        updater.once('error', error => { clearTimeout(timer); reject(error) })
        updater.once('exit', code => {
          clearTimeout(timer)
          if (code === 0) resolve()
          else reject(new Error(`The full updater exited with status ${code}.`))
        })
      })
    } catch (error) {
      const diagnostic = await readFile(resultPath, 'utf8').catch(() => 'no updater result was written')
      throw new Error(`the prior full updater failed: ${diagnostic}`, { cause: error })
    }
    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    const deferredValidation = !runningHostUpgrade || sourceOverlay
    if (deferredValidation && needsNewBootstrap) assert.equal(result.status, 'pending-validation')
    else assert.ok(result.status === 'updated' || (deferredValidation && result.status === 'pending-validation'),
      'a full update must be validated or explicitly pending validation')
    assert.equal(result.version, fullManifestSource.version)
    if (result.status === 'pending-validation') {
      await validatePendingUpdate()
      assert.equal(JSON.parse(await readFile(resultPath, 'utf8')).status, 'updated')
      assert.deepEqual((await readdir(path.dirname(destination))).filter(name => /^\.dsh-portable-(backup-|update-)/.test(name)), [])
      await stopFinishedProduct()
    }
  } else {
    const oldNode = path.join(destination, 'runtime', 'node', 'node.exe')
    const oldCli = path.join(destination, 'launcher', 'portable-cli.mjs')
    const oldEntry = await stat(path.join(destination, 'runtime-capsule.json')).then(
      () => [path.join(destination, 'launcher', 'runtime-entry.mjs'), 'portable-cli.mjs'],
      () => [oldCli],
    )
    const { stdout } = await execFileAsync(oldNode, [
      ...oldEntry,
      'update',
      '--update-manifest', `${origin}/portable-update-windows-x64.json`,
      '--allow-http',
      '--force',
      '--no-browser',
      '--json',
      '--progress-json',
    ], { timeout: 5 * 60 * 1000, windowsHide: true })
    const records = stdout.trim().split(/\r?\n/).map(JSON.parse)
    assert.equal(records.at(-1)?.status, 'updated', 'the prior shell did not finish the compatible component update')
    assert.ok(records.some((entry) => entry.phase === 'validating'), 'the prior shell did not validate the updated runtime')
  }

  const newComponents = JSON.parse(await readFile(path.join(destination, 'licenses', 'COMPONENTS.json'), 'utf8'))
  assert.equal(newComponents.portableVersion, fullManifestSource.version)
  assert.equal(newComponents.shellSchema, componentManifestSource.requiredShellSchema)
  const expectedDshVersion = oldComponents.dshVersion
    && fullManifestSource.dshVersion
    && oldComponents.dshVersion !== fullManifestSource.dshVersion
    && canPreserveCoreAcrossUpgrade
    ? oldComponents.dshVersion
    : componentManifestSource.component.dshVersion
  assert.equal(newComponents.dshVersion, expectedDshVersion)
  assert.equal(newComponents.runtimeLayout, 'capsule-v1')
  assert.ok((await stat(path.join(destination, 'runtime-capsule.json'))).isFile())
  assert.ok((await stat(path.join(destination, 'runtime', 'DSH-App.dshpack'))).isFile())
  await assert.rejects(stat(path.join(destination, 'app', 'node_modules')), { code: 'ENOENT' })
  for (const [filename, value] of markers) {
    try {
      const actual = await readFile(filename, 'utf8')
      // DSH appends its own records to the credential store after startup; the original bytes must stay first.
      if (path.basename(filename) === '.credentials.yaml') assert.ok(actual.startsWith(value), 'credential store prefix was not retained')
      else assert.equal(actual, value)
    }
    catch (error) {
      if (error.code !== 'ENOENT' || path.basename(filename) !== 'settings.yaml') throw error
      // Official 0.1.7 imports legacy settings into the active profile and keeps
      // the original as .imported. Require both retained bytes and effective config.
      assert.equal(await readFile(`${filename}.imported`, 'utf8'), value)
      const profile = path.join(destination, 'data', 'dsh-home', 'profiles', 'web')
      const prepared = await ensureRuntimeCapsule(destination)
      const { load } = createRequire(path.join(prepared.runtimeRoot, 'app', 'package.json'))('js-yaml')
      await waitFor(async () => {
        const patch = load(await readFile(path.join(profile, 'cordis.patch.yml'), 'utf8'))
        return Array.isArray(patch) && patch.some(entry => entry.id === 'locale' && entry.config?.preference === 'zh')
      }, 'official settings migration did not preserve the selected locale')
    }
  }
  assert.ok((await stat(path.join(destination, 'DeepSeek-Herness.exe'))).isFile())

  if (runningHostUpgrade && !sourceOverlay && decision.delivery === 'full-package') {
    await waitFor(async () => {
      const currentLog = await launcherLog()
      return currentLog.slice(launcherLogOffset).includes('dsh-first-paint-ready')
    }, 'the updated native desktop host did not become ready after the running-host handoff')
    const updateLog = (await launcherLog()).slice(launcherLogOffset)
    assert.doesNotMatch(updateLog, /0x800700AA|requested resource is in use|要求されたリソースは使用中/i)
    await stopFinishedProduct()

    if (simulateWebViewBusy) {
      launcherLogOffset = (await launcherLog()).length
      oldHost = spawn(path.join(destination, 'DeepSeek-Herness.exe'), [], {
        cwd: destination,
        env: {
          ...process.env,
          DSH_PORTABLE_SKIP_UPDATE_CHECK: '1',
          DSH_PORTABLE_TEST_HIDDEN: '1',
          DSH_PORTABLE_TEST_WEBVIEW2_BUSY_ONCE: '1',
        },
        windowsHide: true,
        stdio: 'ignore',
      })
      await waitFor(async () => {
        const currentLog = await launcherLog()
        return currentLog.slice(launcherLogOffset).includes('dsh-first-paint-ready')
      }, 'the updated product did not recover from the injected WebView2 resource-in-use race')
      const recoveryLog = (await launcherLog()).slice(launcherLogOffset)
      assert.match(recoveryLog, /environment-busy-retry:/)
      assert.doesNotMatch(recoveryLog, /0x800700AA|requested resource is in use|要求されたリソースは使用中/i)
      await stopFinishedProduct()
    }
  }

  if (sourceOverlay) {
    const launcherSource = path.join(projectRoot, 'launcher')
    const launcherTarget = path.join(destination, 'launcher')
    for (const entry of await readdir(launcherSource, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.mjs')) {
        await copyFile(path.join(launcherSource, entry.name), path.join(launcherTarget, entry.name))
      }
    }
  }

  const { stdout: smokePortableOutput } = await execFileAsync(process.execPath, [path.join(projectRoot, 'scripts', 'smoke-portable.mjs'), destination], {
    timeout: 10 * 60 * 1000,
    windowsHide: true,
  })
  const smokePortableResult = JSON.parse(smokePortableOutput.trim().split(/\r?\n/).at(-1))
  activeProductRoot = smokePortableResult.movedRoot
  const actualPluginVersions = {}
  const pluginRefreshFailures = []
  for (const name of ['dsh-image-viewer', 'dsh-chat-manager']) {
    const manifestPath = path.join(activeProductRoot, 'data', 'dsh-home', 'profiles', 'web', 'node_modules', name, 'package.json')
    const installedManifest = await readFile(manifestPath, 'utf8').then(JSON.parse, () => null)
    actualPluginVersions[name] = installedManifest?.version ?? null
    if (actualPluginVersions[name] !== expectedPluginVersions[name]) {
      pluginRefreshFailures.push(`${name}: expected ${expectedPluginVersions[name]}, found ${actualPluginVersions[name] ?? 'not installed'}`)
    }
  }
  if (emptyDefaultTarget) {
    const currentProfile = await readFile(path.join(activeProductRoot, 'data/dsh-home/profiles/web/package.json'), 'utf8').then(JSON.parse, error => { if (error.code === 'ENOENT') return {}; throw error })
    assert.deepEqual((currentProfile.dsh?.profile?.bundles ?? []).filter(name => historicalCommunityNames.includes(name)), priorCommunitySelection, 'removing defaults preserves existing community-plugin enablement')
    for (const name of historicalCommunityNames) {
      assert.equal(currentProfile.dependencies?.[name], priorProfile.dependencies?.[name], 'removing defaults preserves existing community-plugin dependency choices')
    }
  }
  const updatedLauncherLog = (await launcherLog(activeProductRoot)).slice(productUpgradeLogOffset)
  const pluginRefreshLogLines = updatedLauncherLog.split(/\r?\n/).filter(line => line.includes('phase=default-plugins-ready'))
  if (pluginRefreshLogLines.length === 0) pluginRefreshFailures.push('launcher.log has no post-upgrade default-plugins-ready record')
  if (updatedLauncherLog.includes('default_plugin_update_failed')) pluginRefreshFailures.push('launcher.log contains default_plugin_update_failed after upgrade')
  if (pluginRefreshLogLines.some(line => /status=warning/.test(line))) pluginRefreshFailures.push('launcher.log contains default-plugins-ready status=warning after upgrade')
  assert.deepEqual(pluginRefreshFailures, [], JSON.stringify({
    expectedPluginVersions,
    actualPluginVersions,
    pluginRefreshLogLines,
  }, null, 2))
  console.log(JSON.stringify({
    status: 'passed',
    from: oldComponents.portableVersion,
    to: newComponents.portableVersion,
    dshVersion: newComponents.dshVersion,
    preserved: markers.size,
    delivery: decision.delivery,
    sourceOverlay,
    pluginVersions: actualPluginVersions,
    pluginRefreshLogLines,
  }))
} catch (error) {
  console.error(await failureDiagnostics())
  throw error
} finally {
  await stopFinishedProduct({ bestEffort: true })
  if (oldHost && oldHost.exitCode === null) oldHost.kill()
  if (server.listening) await new Promise((resolve) => server.close(resolve))
  if (!process.env.CI) await rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 })
}
