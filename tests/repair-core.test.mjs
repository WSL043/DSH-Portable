import assert from 'node:assert/strict'
import { copyFile, cp, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  diagnosePortable,
  exportPortableSupportReport,
  repairPortable,
  summarizeWindowsTasklist,
} from '../launcher/repair-core.mjs'
import { appendHistoryLog } from '../launcher/log-history.mjs'
import { layoutForRoot } from '../launcher/portable-core.mjs'

async function fixture(t) {
  // macOS exposes temp directories through /var -> /private/var; Node resolves
  // the CLI module path before deriving its installation root. Use the same root.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-repair-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const layout = layoutForRoot(root, process.platform)
  const required = [layout.nodeExe, layout.dshBin, layout.hostBin, layout.desktopBridgePatch, layout.packageManagerBin]
  if (layout.platform === 'win32') required.push(layout.desktopExe, layout.webView2Core, layout.webView2WinForms, layout.webView2Loader)
  for (const filename of required) {
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, filename.endsWith('package.json') ? '{}' : 'fixture')
  }
  await writeFile(path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    dependencies: {},
  }))
  const packagedDsh = path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh')
  const profileDsh = path.join(layout.dshHome, 'profiles', 'node_modules', '@deepseek-ai', 'dsh')
  await mkdir(path.dirname(profileDsh), { recursive: true })
  await symlink(packagedDsh, profileDsh, process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(path.join(path.dirname(layout.desktopBridgePatch), 'package.json'), '{"name":"bridge"}')
  await mkdir(path.dirname(path.join(layout.pluginMarketRoot, 'package.json')), { recursive: true })
  await writeFile(path.join(layout.pluginMarketRoot, 'package.json'), '{"name":"market"}')
  await mkdir(layout.workspace, { recursive: true })
  await mkdir(path.join(layout.dshHome, 'sessions', 'keep'), { recursive: true })
  await writeFile(path.join(layout.workspace, 'keep.txt'), 'workspace')
  await writeFile(path.join(layout.dshHome, 'sessions', 'keep', 'session.jsonl'), 'private conversation')
  return layout
}

test('doctor is read-only and distinguishes repairable generated state from a missing payload', async (t) => {
  const layout = await fixture(t)
  const first = await diagnosePortable(layout)
  assert.equal(first.ok, true)
  assert.equal(first.checks.every((check) => check.status === 'ok'), true)

  await rm(layout.desktopBridgePatch)
  const broken = await diagnosePortable(layout)
  assert.equal(broken.ok, false)
  assert.equal(broken.needsFullPackage, true)
  assert.equal(broken.checks.some((check) => check.id === 'runtime.desktopBridge' && check.status === 'error'), true)
  await assert.rejects(readFile(layout.desktopBridgePatch), { code: 'ENOENT' })
})

test('the recovery CLI returns failure for missing payloads instead of exit zero', async t => {
  const layout = await fixture(t)
  await cp(new URL('../launcher/', import.meta.url), path.join(layout.root, 'launcher'), { recursive: true })
  const run = promisify(execFile)
  const cli = path.join(layout.root, 'launcher', 'portable-cli.mjs')
  const env = { ...process.env }
  for (const key of ['DSH_PORTABLE_STATE_ROOT', 'DSH_PORTABLE_RUNTIME_ROOT', 'DSH_PORTABLE_ENVIRONMENT']) delete env[key]
  await rm(layout.desktopBridgePatch)
  await assert.rejects(run(process.execPath, [cli, 'repair', '--json'], { env, windowsHide: true }), error => {
    assert.equal(error.code, 1)
    const result = JSON.parse(error.stdout.trim())
    assert.equal(result.ok, false)
    assert.equal(result.deferred, false)
    assert.equal(result.needsFullPackage, true)
    return true
  })
})

test('the recovery CLI reports running-process deferral as exit two', async t => {
  const layout = await fixture(t)
  await cp(new URL('../launcher/', import.meta.url), path.join(layout.root, 'launcher'), { recursive: true })
  await rm(layout.nodeExe)
  try { await link(process.execPath, layout.nodeExe) }
  catch (error) { if (error?.code === 'EXDEV') await copyFile(process.execPath, layout.nodeExe); else throw error }
  await writeFile(layout.hostBin, 'setInterval(() => {}, 1000)')
  const child = spawn(layout.nodeExe, [layout.hostBin, layout.dshBin, '--port', '14199'], { windowsHide: true, stdio: 'ignore' })
  await once(child, 'spawn')
  try {
    await mkdir(path.dirname(layout.processState), { recursive: true })
    await writeFile(layout.processState, JSON.stringify({ pid: child.pid, port: 14199 }))
    const env = { ...process.env }
    for (const key of ['DSH_PORTABLE_STATE_ROOT', 'DSH_PORTABLE_RUNTIME_ROOT', 'DSH_PORTABLE_ENVIRONMENT']) delete env[key]
    await assert.rejects(promisify(execFile)(process.execPath, [path.join(layout.root, 'launcher/portable-cli.mjs'), 'repair', '--json'], { env, windowsHide: true }), error => {
      assert.equal(error.code, 2)
      const result = JSON.parse(error.stdout.trim())
      assert.equal(result.reason, 'portable-running')
      assert.deepEqual(result.actions, [])
      return true
    })
  } finally { const exited = once(child, 'exit'); child.kill(); await exited }
})

test('doctor reports a missing Windows desktop dependency as a complete-package repair', { skip: process.platform !== 'win32' }, async (t) => {
  const layout = await fixture(t)
  await rm(layout.webView2Loader)
  const broken = await diagnosePortable(layout)
  assert.equal(broken.ok, false)
  assert.equal(broken.needsFullPackage, true)
  assert.equal(broken.checks.some((check) => check.id === 'shell.webView2Loader' && check.status === 'error'), true)
})

test('doctor accepts shutdown-cleaned links but detects their loss while a host is recorded', async t => {
  const layout = await fixture(t)
  const resolverRoot = path.join(layout.dshHome, 'profiles', 'node_modules')
  await rm(resolverRoot, { recursive: true })
  const stopped = await diagnosePortable(layout)
  assert.equal(stopped.ok, true)
  assert.equal(stopped.checks.find(check => check.id === 'generated.dshProfileResolver').detail, 'created-on-start')
  await assert.rejects(realpath(resolverRoot), { code: 'ENOENT' }, 'diagnosis must not create links')
  await mkdir(path.dirname(layout.processState), { recursive: true })
  await writeFile(layout.processState, JSON.stringify({ pid: process.pid }))
  const running = await diagnosePortable(layout)
  assert.equal(running.ok, false)
  assert.equal(running.checks.find(check => check.id === 'generated.dshProfileResolver').status, 'error')
})

test('doctor detects a missing transitive DSH package before the profile fails to boot', async (t) => {
  const layout = await fixture(t)
  assert.equal((await diagnosePortable(layout)).ok, true)
  await writeFile(path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    dependencies: { '@deepseek-ai/missing-runtime-package': '1.0.0' },
  }))

  const broken = await diagnosePortable(layout)
  assert.equal(broken.ok, false)
  assert.equal(broken.needsFullPackage, true)
  assert.equal(broken.checks.some(check => check.id === 'runtime.dshDependencyClosure'
    && check.status === 'error'
    && check.detail.includes('@deepseek-ai/missing-runtime-package')), true)

  // A prior successful assessment must not hide a changed dependency graph,
  // and repairing it must perform a fresh assessment rather than reuse failure.
  const restored = path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'missing-runtime-package')
  await mkdir(restored, { recursive: true })
  await writeFile(path.join(restored, 'package.json'), '{"name":"@deepseek-ai/missing-runtime-package"}')
  const repaired = await repairPortable(layout)
  assert.equal(repaired.ok, true)
  assert.equal(repaired.checks.find(check => check.id === 'runtime.dshDependencyClosure').detail, '2 packages verified')
  assert.equal(await readFile(path.join(layout.dshHome, 'sessions', 'keep', 'session.jsonl'), 'utf8'), 'private conversation')
})

test('doctor reports a missing active profile bundle without claiming generated repair fixed it', async t => {
  const layout = await fixture(t)
  const web = path.join(layout.dshHome, 'profiles', 'web')
  await mkdir(web, { recursive: true })
  await writeFile(path.join(web, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-experimental-agent-team-web-profile'] } },
  }))
  const diagnosis = await diagnosePortable(layout)
  assert.equal(diagnosis.ok, false)
  assert.equal(diagnosis.needsFullPackage, false)
  assert.equal(diagnosis.checks.find(check => check.id === 'profile.activeBundles').detail.includes('dsh-experimental-agent-team-web-profile'), true)
  const repair = await repairPortable(layout)
  assert.equal(repair.ok, false)
  assert.equal(repair.checks.find(check => check.id === 'profile.activeBundles').status, 'error')
  assert.equal(await readFile(path.join(layout.dshHome, 'sessions', 'keep', 'session.jsonl'), 'utf8'), 'private conversation')
})

test('doctor detects and repair rebuilds a missing managed profile resolver without replacing the package', async (t) => {
  const layout = await fixture(t)
  const packageName = '@deepseek-ai/dsh-client-ui-jobs'
  const packaged = path.join(layout.appDir, 'node_modules', ...packageName.split('/'))
  const resolver = path.join(layout.dshHome, 'profiles', 'node_modules', ...packageName.split('/'))
  await mkdir(packaged, { recursive: true })
  await writeFile(path.join(packaged, 'package.json'), JSON.stringify({ name: packageName }))
  await writeFile(path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    dependencies: { [packageName]: '1.0.0' },
  }))

  const broken = await diagnosePortable(layout)
  assert.equal(broken.ok, false)
  assert.equal(broken.needsFullPackage, false)
  assert.equal(broken.checks.some(check => check.id === 'generated.dshProfileResolver'
    && check.status === 'error'
    && check.repairable === true
    && check.detail.includes(packageName)), true)
  await assert.rejects(realpath(resolver), { code: 'ENOENT' }, 'doctor must remain read-only')

  const repaired = await repairPortable(layout, { running: false })
  assert.equal(repaired.ok, true)
  assert.ok(repaired.actions.includes('rebuild-managed-profile-resolver'))
  assert.equal(await realpath(resolver), await realpath(packaged))
  assert.equal(repaired.checks.some(check => check.id === 'generated.dshProfileResolver'
    && check.status === 'ok'), true)
})

test('repair rebuilds only generated resolver links and preserves durable user data', async (t) => {
  const layout = await fixture(t)
  const staleFallback = path.join(layout.dshHome, 'profiles', 'node_modules', '@deepseek-ai', 'stale')
  await mkdir(staleFallback, { recursive: true })
  await writeFile(path.join(staleFallback, 'package.json'), '{}')
  const packaged = path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'required')
  await mkdir(packaged, { recursive: true })
  await writeFile(path.join(packaged, 'package.json'), '{"name":"@deepseek-ai/required"}')
  await writeFile(path.join(layout.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    dependencies: { '@deepseek-ai/required': '1.0.0' },
  }))

  const result = await repairPortable(layout, { running: false })
  assert.equal(result.ok, true)
  assert.ok(result.actions.includes('rebuild-managed-profile-resolver'))
  assert.equal(await readFile(path.join(layout.workspace, 'keep.txt'), 'utf8'), 'workspace')
  assert.equal(await readFile(path.join(layout.dshHome, 'sessions', 'keep', 'session.jsonl'), 'utf8'), 'private conversation')
})

test('repair never mutates generated runtime state while DSH is running', async (t) => {
  const layout = await fixture(t)
  const result = await repairPortable(layout, { running: true })
  assert.equal(result.ok, false)
  assert.equal(result.deferred, true)
  assert.equal(result.reason, 'portable-running')
  assert.match(result.message, /system tray/)
  assert.deepEqual(result.actions, [])
})

test('support report is bounded, useful, and removes credentials and conversation content', async (t) => {
  const layout = await fixture(t)
  await mkdir(layout.logsDir, { recursive: true })
  await writeFile(path.join(layout.logsDir, 'launcher.log'), `${'x'.repeat(200000)}\nBearer secret-token\napi_key=sk-private\ncontrolToken=portable-control-secret\n{"workspaceAuthToken":"workspace-auth-secret"}\ndsh web: http://127.0.0.1:3080/?token=workspace-secret\nnormal line`)
  await writeFile(path.join(layout.logsDir, 'launcher.log.previous'), 'previous startup phase')
  await writeFile(path.join(layout.logsDir, 'startup-latest.jsonl'), '{"startupId":"latest","phase":"complete","token":"startup-secret"}\n')
  await writeFile(path.join(layout.logsDir, 'startup-previous.jsonl'), '{"startupId":"previous","phase":"host-wait-begin"}\n')
  await writeFile(path.join(layout.logsDir, 'data-import-latest.jsonl'), '{"operation":"data-import","phase":"rollback-complete","password":"import-secret"}\n')
  const output = path.join(layout.root, 'support.json')
  const result = await exportPortableSupportReport(layout, output)
  assert.equal(result.output, output)
  assert.ok(result.bytes < 512 * 1024)
  const source = await readFile(output, 'utf8')
  assert.match(source, /normal line/)
  assert.match(source, /previous startup phase/)
  assert.match(source, /launcher\.log\.previous/)
  assert.match(source, /startup-latest\.jsonl/)
  assert.match(source, /startup-previous\.jsonl/)
  assert.match(source, /host-wait-begin/)
  assert.match(source, /data-import-latest\.jsonl/)
  assert.match(source, /rollback-complete/)
  assert.match(source, /runtimeProcesses/)
  assert.doesNotMatch(source, /secret-token|sk-private|portable-control-secret|workspace-auth-secret|workspace-secret|startup-secret|import-secret|private conversation/)
  assert.match(source, /\[REDACTED\]/)
})

test('support report bounds all fourteen log tails while retaining health markers', async (t) => {
  const layout = await fixture(t)
  await mkdir(layout.logsDir, { recursive: true })
  const logNames = [
    'startup-latest.jsonl',
    'startup-previous.jsonl',
    'launcher.log',
    'launcher.log.previous',
    'dsh.stdout.log',
    'dsh.stderr.log',
    'portable-errors.jsonl',
    'portable-errors.jsonl.previous',
    'data-import-latest.jsonl',
    'data-import-previous.jsonl',
    'runtime-health.jsonl',
    'runtime-health.jsonl.previous',
    'desktop-health.jsonl',
    'desktop-health.jsonl.previous',
  ]
  const escapedLine = JSON.stringify({ quote: '"', slash: '\\', newline: '\n', unicode: '界' }) + '\n'
  for (const name of logNames) {
    const marker = `support-marker-${name}`
    await writeFile(path.join(layout.logsDir, name), `${escapedLine.repeat(4096)}token=secret\n${marker}\n`)
  }
  const output = path.join(layout.root, 'support-health.json')

  const result = await exportPortableSupportReport(layout, output)
  assert.ok(result.bytes < 512 * 1024)
  const source = await readFile(output, 'utf8')
  const report = JSON.parse(source)
  for (const name of logNames.slice(-4)) {
    assert.ok(report.files.logNames.includes(name))
    assert.ok(Object.hasOwn(report.logs, name))
    assert.ok(report.logs[name].includes(`support-marker-${name}`))
  }
  assert.doesNotMatch(source, /token=secret|secret/)
  assert.equal(Object.values(report.logs).some(value => value.includes('[earlier log omitted]\n')), true)
})

test('support report exports bounded, redacted startup history with explicit truncation metadata', async (t) => {
  const layout = await fixture(t)
  const ids = Array.from({ length: 31 }, (_, index) => index.toString(16).padStart(32, '0'))
  const largeLine = `${'h'.repeat(15 * 1024)} token=history-secret`
  for (const startupId of ids) {
    assert.equal(appendHistoryLog(layout.logsDir, startupId, 'startup.jsonl', `startup-phase ${startupId} ${largeLine}`), true)
    assert.equal(appendHistoryLog(layout.logsDir, startupId, 'startup.jsonl', `startup-tail ${startupId} ${largeLine}`), true)
    assert.equal(appendHistoryLog(layout.logsDir, startupId, 'runtime-health.jsonl', `health-tail ${startupId} ${largeLine}`), true)
    assert.equal(appendHistoryLog(layout.logsDir, startupId, 'desktop-health.jsonl', `desktop-tail ${startupId} ${largeLine}`), true)
  }
  const output = path.join(layout.root, 'support-history.json')
  const result = await exportPortableSupportReport(layout, output)
  const source = await readFile(output, 'utf8')
  const report = JSON.parse(source)
  const history = report.startupHistory
  assert.ok(Array.isArray(history.runs))
  assert.ok(history.runs.length <= 30)
  assert.equal(history.truncated, true)
  assert.ok(history.truncation.omittedRuns + history.truncation.omittedLogs > 0)
  assert.ok(history.truncation.fileTails > 0)
  assert.ok(Buffer.byteLength(JSON.stringify(history), 'utf8') <= 100 * 1024)
  assert.ok(result.bytes < 512 * 1024)
  assert.equal(history.runs.length, 30)
  assert.notEqual(history.runs[0].logs['startup.jsonl'], '')
  assert.notEqual(history.runs.at(-1).logs['startup.jsonl'], '')
  assert.ok(history.runs.every(run => run.summary
    && typeof run.summary.readinessObserved === 'boolean'
    && typeof run.summary.failureObserved === 'boolean'
    && run.summary.incompleteEvidence === true))
  assert.ok(history.runs.every(run => Array.isArray(run.truncatedLogs)))
  assert.ok(history.runs.every(run => Object.hasOwn(run.logs, 'startup.jsonl.previous')
    && Object.hasOwn(run.logs, 'runtime-health.jsonl')
    && Object.hasOwn(run.logs, 'runtime-health.jsonl.previous')
    && Object.hasOwn(run.logs, 'desktop-health.jsonl')
    && Object.hasOwn(run.logs, 'desktop-health.jsonl.previous')))
  assert.ok(history.runs.every((run, index) => index === 0 || run.lastActivityAt >= history.runs[index - 1].lastActivityAt))
  assert.equal(history.runs[0].startupId, ids[1])
  assert.equal(history.runs.at(-1).startupId, ids.at(-1))
  assert.doesNotMatch(source, /history-secret/)
})

test('Windows support diagnostics summarize terminal-storm process counts without command lines', () => {
  const counts = summarizeWindowsTasklist([
    '"OpenConsole.exe","100","Console","1","10,000 K"',
    '"openconsole.exe","101","Console","1","10,000 K"',
    '"WindowsTerminal.exe","102","Console","1","20,000 K"',
    '"unrelated.exe","103","Console","1","1,000 K"',
  ].join('\r\n'))
  assert.equal(counts['OpenConsole.exe'], 2)
  assert.equal(counts['WindowsTerminal.exe'], 1)
  assert.equal(counts['DeepSeek-Herness.exe'], 0)
  assert.equal(Object.hasOwn(counts, 'unrelated.exe'), false)
})
