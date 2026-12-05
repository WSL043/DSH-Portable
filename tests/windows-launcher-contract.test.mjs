import { launcherSourceFiles } from './helpers/launcher-source.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const projectRoot = path.resolve(import.meta.dirname, '..')
const sources = [
  ...launcherSourceFiles.map(filename => path.join(projectRoot, 'launcher', 'windows', filename)),
  path.join(projectRoot, 'launcher', 'windows', 'PortableProcessJob.cs'),
]
const utf8FailureFixture = path.join(projectRoot, 'tests', 'fixtures', 'launcher-error-utf8.mjs')

function cscPath() {
  // This compile-only contract supports the Windows CI system layout, not an ENV-selected executable.
  const windows = process.env.WINDIR
  if (windows && path.win32.normalize(windows).replace(/\\+$/, '').toLowerCase() !== 'c:\\windows') {
    throw new Error('Windows launcher contracts require C:/Windows; custom WINDIR compiler locations are unsupported')
  }
  return 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
}

test('the contract compiler uses the fixed system path and rejects custom WINDIR layouts', t => {
  const original = process.env.WINDIR
  t.after(() => { if (original === undefined) delete process.env.WINDIR; else process.env.WINDIR = original })
  for (const windows of ['C:/Windows', 'c:/WINDOWS/']) {
    process.env.WINDIR = windows
    assert.equal(cscPath(), 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  }
  for (const windows of ['D:/Windows', 'C:/Users/runner/fake-Windows', '//server/Windows']) {
    process.env.WINDIR = windows
    assert.throws(cscPath, /custom WINDIR compiler locations are unsupported/)
  }
})

async function prepareWebView2(root) {
  const lock = JSON.parse(await readFile(path.join(projectRoot, 'upstream.lock.json'), 'utf8'))
  const archive = path.join(root, `Microsoft.Web.WebView2.${lock.webview2.version}.nupkg`)
  const sdk = path.join(root, 'webview2-sdk')
  const response = await fetch(lock.webview2.url)
  assert.equal(response.ok, true, `WebView2 SDK download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), lock.webview2.sha256)
  await writeFile(archive, bytes)
  await mkdir(sdk)
  await execFileAsync('tar.exe', ['-x', '-f', archive, '-C', sdk])
  const core = path.join(sdk, 'lib', 'net462', 'Microsoft.Web.WebView2.Core.dll')
  const winforms = path.join(sdk, 'lib', 'net462', 'Microsoft.Web.WebView2.WinForms.dll')
  const loader = path.join(sdk, 'runtimes', 'win-x64', 'native', 'WebView2Loader.dll')
  await copyFile(core, path.join(root, path.basename(core)))
  await copyFile(winforms, path.join(root, path.basename(winforms)))
  await copyFile(loader, path.join(root, path.basename(loader)))
  return { core, winforms }
}

async function downloadAndExtract(root, name, url, expectedSha256) {
  const archive = path.join(root, name)
  const extracted = path.join(root, `${name}-extracted`)
  const response = await fetch(url)
  assert.equal(response.ok, true, `${name} download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedSha256)
  await writeFile(archive, bytes)
  await mkdir(extracted)
  await execFileAsync('tar.exe', ['-x', '-f', archive, '-C', extracted])
  return extracted
}

async function prepareNotificationRuntime(root) {
  const lock = JSON.parse(await readFile(path.join(projectRoot, 'upstream.lock.json'), 'utf8'))
  const toolkit = await downloadAndExtract(root, 'windows-notifications.nupkg', lock.windowsNotifications.url, lock.windowsNotifications.sha256)
  const valueTuple = await downloadAndExtract(root, 'system-valuetuple.nupkg', lock.windowsNotifications.valueTupleUrl, lock.windowsNotifications.valueTupleSha256)
  const notification = path.join(toolkit, 'lib', 'net461', 'Microsoft.Toolkit.Uwp.Notifications.dll')
  const tuple = path.join(valueTuple, 'lib', 'net461', 'System.ValueTuple.dll')
  await copyFile(notification, path.join(root, path.basename(notification)))
  await copyFile(tuple, path.join(root, path.basename(tuple)))
  return { notification, tuple }
}

async function notificationCompileReferences() {
  const windows = process.env.WINDIR || 'C:\\Windows'
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const referencesRoot = path.join(programFilesX86, 'Windows Kits', '10', 'References')
  const contractFiles = (await readdir(referencesRoot, { recursive: true }))
    .filter(filename => filename.endsWith('Windows.Foundation.UniversalApiContract.winmd'))
    .sort()
  assert.ok(contractFiles.length > 0, 'Windows.Foundation.UniversalApiContract.winmd is unavailable')
  return [
    path.join(programFilesX86, 'Windows Kits', '10', 'UnionMetadata', 'Facade', 'Windows.winmd'),
    path.join(referencesRoot, contractFiles.at(-1)),
    path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'System.Runtime.WindowsRuntime.dll'),
  ]
}

async function compileLauncher(output, webview2, notifications) {
  const winrt = await notificationCompileReferences()
  await execFileAsync(cscPath(), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    '/reference:System.dll', '/reference:System.Core.dll',
    '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll',
    ...winrt.map(filename => `/reference:${filename}`),
    `/reference:${webview2.core}`, `/reference:${webview2.winforms}`,
    `/reference:${notifications.notification}`, `/reference:${notifications.tuple}`,
    `/resource:${path.join(projectRoot, 'assets/DSH-Portable-light.ico')},DSH.Portable.Icon.Light`,
    `/resource:${path.join(projectRoot, 'assets/DSH-Portable-dark.ico')},DSH.Portable.Icon.Dark`,
    `/out:${output}`,
    ...sources,
  ])
}

test('Windows launcher preserves UTF-8 diagnostics from the DSH subprocess', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-launcher-utf8-'))
  try {
    const executable = path.join(root, 'DeepSeek-Herness.exe')
    const diagnostic = path.join(root, 'launcher-diagnostic.txt')
    await mkdir(path.join(root, 'runtime', 'node'), { recursive: true })
    await mkdir(path.join(root, 'launcher'), { recursive: true })
    await copyFile(process.execPath, path.join(root, 'runtime', 'node', 'node.exe'))
    await copyFile(utf8FailureFixture, path.join(root, 'launcher', 'portable-cli.mjs'))
    await copyFile(new URL('../launcher/runtime-entry.mjs', import.meta.url), path.join(root, 'launcher', 'runtime-entry.mjs'))
    await copyFile(new URL('../launcher/runtime-capsule.mjs', import.meta.url), path.join(root, 'launcher', 'runtime-capsule.mjs'))
    await copyFile(new URL('../launcher/portable-core.mjs', import.meta.url), path.join(root, 'launcher', 'portable-core.mjs'))
    await copyFile(new URL('../launcher/market-patch.mjs', import.meta.url), path.join(root, 'launcher', 'market-patch.mjs'))
    await copyFile(new URL('../launcher/data-paths.mjs', import.meta.url), path.join(root, 'launcher', 'data-paths.mjs'))
    await copyFile(new URL('../launcher/startup-trace.mjs', import.meta.url), path.join(root, 'launcher', 'startup-trace.mjs'))
    await copyFile(new URL('../launcher/log-history.mjs', import.meta.url), path.join(root, 'launcher', 'log-history.mjs'))
    await copyFile(new URL('../launcher/launcher-log.mjs', import.meta.url), path.join(root, 'launcher', 'launcher-log.mjs'))
    const webview2 = await prepareWebView2(root)
    const notifications = await prepareNotificationRuntime(root)
    await compileLauncher(executable, webview2, notifications)

    await assert.rejects(execFileAsync(executable, ['--json'], {
      windowsHide: true,
      env: { ...process.env, DSH_PORTABLE_LAUNCHER_DIAGNOSTIC: diagnostic },
    }), (error) => error.code === 17)

    const text = (await readFile(diagnostic, 'utf8')).replace(/^\uFEFF/, '')
    assert.equal(text, '启动失败：找不到运行模块 “测试”')

    const controls = path.join(root, 'window-controls-fixture.exe')
    await execFileAsync(cscPath(), [
      '/nologo', '/target:exe', '/platform:x64',
      '/reference:System.dll', '/reference:System.Core.dll',
      '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
      `/out:${controls}`,
      path.join(projectRoot, 'tests', 'fixtures', 'launcher-window-controls.cs'),
    ])
    const acceptance = await execFileAsync(controls, [executable, root], { windowsHide: true })
    assert.match(acceptance.stdout, /window-controls-composite-ok/)
  } finally {
    // Windows can retain the just-exited node image briefly (job teardown or
    // scanner). Retry fixture cleanup only; never rerun the tested operation.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the native updater explains core qualification and the core restore instead of staying silent', async () => {
  const { readFile } = await import('node:fs/promises')
  const update = await readFile(new URL('../launcher/windows/LauncherWindow.Update.cs', import.meta.url), 'utf8')
  const ui = await readFile(new URL('../launcher/windows/LauncherWindow.UpdateUi.cs', import.meta.url), 'utf8')
  const cli = await readFile(new URL('../launcher/portable-cli.mjs', import.meta.url), 'utf8')
  assert.match(update, /updateStatus == "core-awaiting-qualification"/)
  assert.match(update, /updateStatus == "product-core-mismatch"/)
  assert.match(ui, /完整便携包（安装前核对内核）/)
  assert.match(ui, /phase == "core-restoring"/)
  assert.match(cli, /phase: 'core-restoring'/)
})

test('the loading surface says why a long step takes long, and stops once the workspace opens or fails', async () => {
  const ui = await readFile(path.join(projectRoot, 'launcher', 'windows', 'LauncherWindow.UpdateUi.cs'), 'utf8')
  const host = await readFile(path.join(projectRoot, 'launcher', 'windows', 'LauncherWindow.Host.cs'), 'utf8')
  assert.match(ui, /NoteStartupStage\(phase\);\r?\n\s+if \(phase == "runtime-preparing"\)/)
  assert.match(ui, /seconds >= 3\) SetStartupPatience\(L\("首次启动需展开一次，之后会快很多。"/)
  assert.match(ui, /else if \(seconds >= 8\)/)
  assert.match(ui, /!launchPanel\.Visible/)
  // Both a successful and a failed preparation end the hint before anything else is shown.
  assert.match(host, /NoteStartupStage\("workspace-ready"\);\r?\n\s+AppendStartupTrace\("native-host", "portable-cli-complete"/)
})

test('the startup theme smoke attaches its colour probe before any slow step', async () => {
  const smoke = await readFile(path.join(projectRoot, 'scripts', 'smoke-windows-startup-theme.mjs'), 'utf8')
  const probe = smoke.indexOf("Page.addScriptToEvaluateOnNewDocument")
  const capture = smoke.indexOf("const captureError = await nativeCapture")
  assert.ok(probe > 0 && capture > 0, 'both steps exist')
  // A faster start makes the workspace navigate sooner; a probe registered after the multi-second window capture misses the page.
  assert.ok(probe < capture, 'the probe is registered before the native-window capture')
  assert.equal(smoke.split('Page.addScriptToEvaluateOnNewDocument').length - 1, 1)
})


test('native startup history survives a locked latest log and concurrent writers preserve complete events', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-trace-'))
  t.after(() => rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const host = await readFile(path.join(projectRoot, 'launcher/windows/LauncherWindow.Host.cs'), 'utf8')
  const start = host.indexOf('        private void AppendHistoryLog(')
  const end = host.indexOf('        private async Task<List<string>> InspectWebViewForShutdownAsync(', start)
  assert.ok(start > 0 && end > start, 'the real native trace methods must be compiled')
  const webview = await readFile(path.join(projectRoot, 'launcher/windows/LauncherWindow.WebView.cs'), 'utf8')
  const checkedStart = webview.indexOf('        private string ResolveLauncherLogDirectory()')
  const checkedEnd = webview.indexOf('        private string ResolvePortableInstanceId()', checkedStart)
  assert.ok(checkedStart > 0 && checkedEnd > checkedStart, 'the real selected-root log checks must be compiled')
  const checkedLogMethod = webview.slice(checkedStart, checkedEnd).replace('ResolveLauncherLogDirectory()', 'ResolveCheckedLogDirectory()')
  const cs = path.join(fixture, 'TraceProbe.cs'), exe = path.join(fixture, 'TraceProbe.exe')
  await writeFile(cs, [
    'using System; using System.Collections.Generic; using System.Diagnostics; using System.Globalization;',
    'using System.IO; using System.Text; using System.Text.RegularExpressions; using System.Threading;',
    'using System.Web.Script.Serialization;',
    'class TraceProbe {',
    '  string directory, startupId, stateRoot; long startupStartedAt; bool startupTraceActive = true;',
    '  JavaScriptSerializer json = new JavaScriptSerializer();',
    '  string ResolveLauncherLogDirectory() { return directory; }',
    host.slice(start, end),
    checkedLogMethod,
    '  static int Main(string[] args) {',
    '    var probe = new TraceProbe { directory = args[0], startupId = args[1], startupStartedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };',
    '    if (args[2] == "selected-root") {',
    '      try {',
    '        probe.stateRoot = args[0];',
    '        probe.directory = probe.ResolveCheckedLogDirectory();',
    '        Directory.CreateDirectory(probe.directory);',
    '        probe.AppendStartupTrace("native-host", "selected-root", null);',
    '        return 0;',
    '      } catch (IOException error) {',
    '        Console.Error.WriteLine(error.Message);',
    '        return 2;',
    '      }',
    '    }',
    '    if (args[2] == "reparse") {',
    '      AppendStartupTraceLine(probe.directory, Path.Combine(probe.directory, "startup-latest.jsonl"), "must-not-append");',
    '      return 0;',
    '    }',
    '    Directory.CreateDirectory(probe.directory);',
    '    if (args[2] == "outside") {',
    '      AppendStartupTraceLine(probe.directory, Path.GetFullPath(Path.Combine(probe.directory, "..", "outside.jsonl")), "must-not-append");',
    '      return 0;',
    '    }',
    '    if (args[2] == "locked") {',
    '      using (var held = new FileStream(Path.Combine(probe.directory, "startup-latest.jsonl"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) {',
    '        probe.AppendStartupTrace("native-host", "native-loading-ready", new Dictionary<string, object> { { "paintedFrames", 1 } });',
    '      }',
    '      return 0;',
    '    }',
    '    if (args[2] == "node-latest-locked" || args[2] == "node-history-contended") {',
    '      string filename = Path.Combine(probe.directory, "startup-latest.jsonl");',
    '      if (args[2] == "node-history-contended") { filename = Path.Combine(probe.directory, "history", probe.startupId, "startup.jsonl"); Directory.CreateDirectory(Path.GetDirectoryName(filename)); }',
    '      using (var held = new FileStream(filename, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) {',
    '        var startInfo = new ProcessStartInfo(args[3], "--input-type=module") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true };',
    '        using (var child = Process.Start(startInfo)) {',
    '          child.StandardInput.Write(File.ReadAllText(args[4])); child.StandardInput.Close();',
    '          if (args[2] == "node-history-contended") {',
    '            var wait = Stopwatch.StartNew(); while (!File.Exists(Path.Combine(probe.directory, "node.ready"))) { if (wait.ElapsedMilliseconds > 5000) throw new TimeoutException("node trace barrier"); Thread.Sleep(1); }',
    '            Thread.Sleep(30); held.Dispose();',
    '          }',
    '          if (!child.WaitForExit(5000)) { child.Kill(); throw new TimeoutException("node trace writer"); } return child.ExitCode;',
    '        }',
    '      }',
    '    }',
    '    if (args[2] == "history-contended") {',
    '      string directory = probe.directory;',
    '      probe.directory = Path.Combine(directory, "warmup");',
    '      probe.AppendStartupTrace("native-host", "history-warmup", null);',
    '      probe.directory = directory;',
    '      string history = Path.Combine(directory, "history", probe.startupId);',
    '      Directory.CreateDirectory(history);',
    '      string filename = Path.Combine(history, "startup.jsonl");',
    '      File.WriteAllText(filename, String.Empty);',
    '      using (var held = new FileStream(filename, FileMode.Open, FileAccess.ReadWrite, FileShare.None))',
    '      using (var releasing = new ManualResetEvent(false))',
    '      using (var released = new ManualResetEvent(false)) {',
    '        ThreadPool.QueueUserWorkItem(delegate(object unused) {',
    '          releasing.Set();',
    '          try { Thread.Sleep(30); held.Dispose(); } finally { released.Set(); }',
    '        });',
    '        if (!releasing.WaitOne(5000)) throw new TimeoutException("history lock releaser did not start");',
    '        probe.AppendStartupTrace("native-host", "history-contended", null);',
    '        if (!released.WaitOne(5000)) throw new TimeoutException("history lock was not released");',
    '      }',
    '      return 0;',
    '    }',
    '    File.WriteAllText(Path.Combine(probe.directory, args[2] + ".ready"), "ready");',
    '    var barrier = Stopwatch.StartNew();',
    '    while (Directory.GetFiles(probe.directory, "*.ready").Length < 2) {',
    '      if (barrier.ElapsedMilliseconds > 5000) throw new TimeoutException("trace writer barrier");',
    '      Thread.Sleep(1);',
    '    }',
    '    for (int i = 0; i < 32; i++) probe.AppendStartupTrace("native-host", args[2] + "-" + i, null);',
    '    return 0;',
    '  }',
    '}', '',
  ].join('\n'))
  await execFileAsync(cscPath(), ['/nologo', '/target:exe', '/reference:System.dll',
    '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll', '/out:' + exe, cs],
  { windowsHide: true, timeout: 30000 })
  const id = 'a'.repeat(32)
  const locked = path.join(fixture, 'locked')
  await execFileAsync(exe, [locked, id, 'locked'], { windowsHide: true, timeout: 15000 })
  const events = text => text.trim().split(/\r?\n/).map(JSON.parse)
  const lockedEvents = events(await readFile(path.join(locked, 'history', id, 'startup.jsonl'), 'utf8'))
  assert.equal(lockedEvents.length, 1)
  assert.equal(lockedEvents[0].phase, 'native-loading-ready')
  assert.equal(lockedEvents[0].paintedFrames, 1)
  assert.equal(await readFile(path.join(locked, 'startup-latest.jsonl'), 'utf8'), '')
  const historyContended = path.join(fixture, 'history-contended')
  await execFileAsync(exe, [historyContended, id, 'history-contended'], { windowsHide: true, timeout: 15000 })
  for (const relative of ['startup-latest.jsonl', path.join('history', id, 'startup.jsonl')]) {
    const written = events(await readFile(path.join(historyContended, relative), 'utf8'))
    assert.equal(written.length, 1, relative + ' must preserve the event after a transient exclusive history lock')
    assert.equal(written[0].phase, 'history-contended')
    assert.equal(written[0].startupId, id)
    assert.equal(written[0].component, 'native-host')
  }
  for (const mode of ['node-latest-locked', 'node-history-contended']) {
    const directory = path.join(fixture, mode)
    const script = path.join(fixture, mode + '.mjs')
    await writeFile(script, [
      "import { writeFileSync } from 'node:fs'",
      'import { appendStartupTrace } from ' + JSON.stringify(pathToFileURL(path.join(projectRoot, 'launcher/startup-trace.mjs')).href),
      'writeFileSync(' + JSON.stringify(path.join(directory, 'node.ready')) + ', "ready")',
      'const trace = ' + JSON.stringify({ filename: path.join(directory, 'startup-latest.jsonl'), startupId: id, startedAt: Date.now() }),
      'if (!appendStartupTrace(trace, "runtime-entry", "runtime-capsule-ready", { reused: true, elapsedMsRuntime: 8 })) throw Error("Node startup event was lost")',
    ].join('\n'))
    await execFileAsync(exe, [directory, id, mode, process.execPath, script], { windowsHide: true, timeout: 15000 })
    const written = events(await readFile(path.join(directory, 'history', id, 'startup.jsonl'), 'utf8'))
    assert.equal(written.length, 1, mode + ' preserves the real Node event')
    assert.equal(written[0].phase, 'runtime-capsule-ready')
    assert.equal(written[0].reused, true)
  }
  const outside = path.join(fixture, 'outside.jsonl')
  const sentinel = Buffer.from('external sentinel\r\n')
  await writeFile(outside, sentinel)
  await execFileAsync(exe, [path.join(fixture, 'contained'), id, 'outside'], { windowsHide: true, timeout: 15000 })
  assert.deepEqual(await readFile(outside), sentinel, 'the real append helper must reject a lexical escape')
  const externalDirectory = path.join(fixture, 'reparse-outside')
  await mkdir(externalDirectory)
  const externalLatest = path.join(externalDirectory, 'startup-latest.jsonl')
  await writeFile(externalLatest, sentinel)
  const externalEntries = (await readdir(externalDirectory)).sort()
  const reparse = path.join(fixture, 'reparse')
  await symlink(externalDirectory, reparse, 'junction')
  await execFileAsync(exe, [reparse, id, 'reparse'], { windowsHide: true, timeout: 15000 })
  assert.deepEqual(await readFile(externalLatest), sentinel, 'a junction log root must never alter its external target')
  assert.deepEqual((await readdir(externalDirectory)).sort(), externalEntries, 'a rejected junction log root must not create external entries')
  const selectedRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-外置 state root-'))
  const redirectedRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-重定向 state root-'))
  for (const root of [selectedRoot, redirectedRoot]) {
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  }
  await execFileAsync(exe, [selectedRoot, id, 'selected-root'], { windowsHide: true, timeout: 15000 })
  const selectedLogs = path.join(selectedRoot, 'data', 'logs')
  for (const relative of ['startup-latest.jsonl', path.join('history', id, 'startup.jsonl')]) {
    const written = events(await readFile(path.join(selectedLogs, relative), 'utf8'))
    assert.equal(written.length, 1, relative + ' must be written below the explicitly selected external root')
    assert.equal(written[0].phase, 'selected-root')
    assert.equal(written[0].startupId, id)
    assert.equal(written[0].component, 'native-host')
  }
  await mkdir(path.join(redirectedRoot, 'data'))
  await symlink(externalDirectory, path.join(redirectedRoot, 'data', 'logs'), 'junction')
  await assert.rejects(execFileAsync(exe, [redirectedRoot, id, 'selected-root'], { windowsHide: true, timeout: 15000 }), error => {
    assert.equal(error.code, 2, 'the real selected-root method must explicitly reject the redirected log directory')
    assert.match(error.stderr, /Launcher log directory must not contain a reparse point/)
    return true
  })
  assert.deepEqual(await readFile(externalLatest), sentinel, 'a redirected selected-root log directory must preserve external bytes')
  assert.deepEqual((await readdir(externalDirectory)).sort(), externalEntries, 'a redirected selected-root log directory must preserve external entries')
  const concurrent = path.join(fixture, 'concurrent')
  await Promise.all(['one', 'two'].map(worker => execFileAsync(exe, [concurrent, id, worker], { windowsHide: true, timeout: 15000 })))
  for (const relative of ['startup-latest.jsonl', path.join('history', id, 'startup.jsonl')]) {
    const written = events(await readFile(path.join(concurrent, relative), 'utf8'))
    assert.equal(written.length, 64, relative + ' must preserve every event')
    assert.ok(written.every(entry => entry.startupId === id && entry.component === 'native-host'))
    const phases = new Set(written.map(entry => entry.phase))
    assert.equal(phases.size, 64, relative + ' must not contain overwritten or duplicate events')
    for (const worker of ['one', 'two']) for (let index = 0; index < 32; index++) assert.ok(phases.has(worker + '-' + index))
  }
})

test('the portable WebView profile can follow DSH_PORTABLE_DATA_ROOT', async () => {
  const source = await readFile(path.join(projectRoot, 'launcher/windows/LauncherWindow.WebView.cs'), 'utf8')
  assert.match(source, /Environment\.GetEnvironmentVariable\("DSH_PORTABLE_DATA_ROOT"\)/)
  assert.match(source, /Path\.Combine\(\s*ResolvePortableDataRoot\(\),\s*"webview2",\s*ResolvePortableInstanceId\(\),\s*ResolvePortableLocationKey\(\)\)/)
  assert.match(source, /if \(!Path\.IsPathRooted\(configured\)\)/)
  assert.doesNotMatch(source, /LocalApplicationData\),\s*"DSH-Portable",\s*"webview2"/)
})

test('the desktop loading surface scales with DPI and measures text height to avoid clipping at 200% scaling', async () => {
  const [traySource, chromeSource, portableSource] = await Promise.all([
    readFile(path.join(projectRoot, 'launcher/windows/LauncherWindow.Tray.cs'), 'utf8'),
    readFile(path.join(projectRoot, 'launcher/windows/LauncherWindow.Chrome.cs'), 'utf8'),
    readFile(path.join(projectRoot, 'launcher/windows/DSH-Portable.cs'), 'utf8'),
  ])
  assert.match(traySource, /ApplyDesktopLoadingLayout\(DeviceDpi\)/)
  assert.match(traySource, /DesktopTitleStrip\.ScalePixels\(360, effectiveDpi\)/)
  assert.match(traySource, /DesktopTitleStrip\.MeasureText\(productLabel,/)
  assert.match(traySource, /DesktopTitleStrip\.MeasureText\(\s*statusLabel,/)
  assert.doesNotMatch(traySource, /"DeepSeek-Herness"/)
  assert.match(chromeSource, /if \(desktopLoadingActive && launchPanel\.Visible\)\s*ApplyDesktopLoadingLayout\(newDpi\);/)
  assert.match(portableSource, /if \(desktopLoadingActive && launchPanel\.Visible\)\s*ApplyDesktopLoadingLayout\(DeviceDpi\);/)
})
