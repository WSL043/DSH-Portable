import { bootstrapSourceFiles, readBootstrapSource } from './helpers/bootstrap-source.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

const execFileAsync = promisify(execFile)
const projectRoot = path.resolve(import.meta.dirname, '..')
const source = path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.cs')
const bootstrapSources = bootstrapSourceFiles.map(filename => path.join(projectRoot, 'launcher', 'windows', filename))

async function removeTestRoot(root) {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

test('bootstrap failure help opens the offline package that is actually published', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /OfflineDownloadUrl\s*=\s*"[^"]+DSH-Portable-windows-x64-offline\.zip"/)
  assert.doesNotMatch(bootstrap, /OfflineDownloadUrl\s*=\s*"[^"]+DSH-Portable-windows-x64-offline\.exe"/)
})

test('bootstrap UI accepts the official language handoff with Windows display language fallback', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /CultureInfo\.CurrentUICulture\.TwoLetterISOLanguageName/)
  assert.match(bootstrap, /argument == "--language"[\s\S]*BootstrapText\.SetLanguage/)
  assert.match(bootstrap, /GetManifestResourceStream\("DSH\.Portable\.Locales"\)/)
  const host = await readFile(new URL('../launcher/windows/LauncherWindow.Update.cs', import.meta.url), 'utf8')
  assert.match(host, /"--language", uiLanguage/)
  assert.match(bootstrap, /internal static string L\(string chinese, string english\)/)
  assert.match(bootstrap, /BootstrapText\.L\("准备 DSH-Portable", "Preparing DSH-Portable"\)/)
  assert.match(bootstrap, /BootstrapText\.L\("取消", "Cancel"\)/)
  assert.match(bootstrap, /BootstrapText\.L\("关闭", "Close"\)/)
  assert.match(bootstrap, /BootstrapText\.L\("网络有问题？下载离线完整包", "Network issue\? Download the full offline package"\)/)
})

test('bootstrap help is a successful bounded action instead of an unknown-option failure', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /argument == "--help" \|\| argument == "-h" \|\| argument == "\/\?"/)
  assert.match(bootstrap, /options\.ShowHelp = true/)
  const helpBranch = bootstrap.match(/if \(options\.ShowHelp\)[\s\S]*?return 0;/u)?.[0] ?? ''
  assert.match(helpBranch, /BootstrapOptions\.HelpText\(\)/)
  assert.match(helpBranch, /MessageBoxIcon\.Information/)
  assert.doesNotMatch(helpBranch, /BootstrapInstaller|ExecuteAsync|Application\.Run/)
  assert.match(bootstrap, /Use --help for usage/)
})

test('interactive first launch lets the user choose the portable parent folder', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /internal bool DestinationExplicit;/)
  assert.match(bootstrap, /options\.DestinationExplicit = true;/)
  assert.match(bootstrap, /BootstrapFolderPicker\.TryPickFolder/)
  assert.match(bootstrap, /FolderBrowserDialog/)
  assert.match(bootstrap, /BootstrapText\.L\("选择 DSH-Portable 的保存位置", "Choose where to save DSH-Portable"\)/)
  assert.match(bootstrap, /BootstrapInstaller\.ResolveSelectedDestination\(pickedFolder\)/)
  assert.match(bootstrap, /if \(!options\.DestinationExplicit && !BootstrapInstaller\.IsCompletePortable\(options\.Destination\) && !BootstrapInstaller\.HasPendingUpdate\(options\.Destination\)\)/)
})

test('bootstrap relaunch preserves the updater environment for bounded handoff recovery', async () => {
  const bootstrap = await readBootstrapSource()
  const launch = bootstrap.match(/private void LaunchIfRequested\(\)[\s\S]*?\n        \}/u)?.[0] ?? ''
  assert.match(launch, /FileName = Path\.Combine\(options\.Destination, "DeepSeek-Herness\.exe"\)/)
  assert.match(launch, /UseShellExecute = false/)
})

test('full updater lets the native stop command finish its complete graceful shutdown budget', async () => {
  const bootstrap = await readBootstrapSource()
  const stop = bootstrap.match(/private void StopRunningPortable\(\)[\s\S]*?\n        \}/u)?.[0] ?? ''
  assert.match(stop, /WaitForExit\(75000\)/)
  assert.doesNotMatch(stop, /WaitForExit\(30000\)/)
})

test('full-package cleanup does not depend on a user PATH entry for PowerShell', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /SpecialFolder\.Windows[\s\S]+WindowsPowerShell[\s\S]+powershell\.exe/)
  assert.doesNotMatch(bootstrap, /FileName = "powershell\.exe"/)
})

function cscPath(systemRoot = process.env.SystemRoot) {
  const selected = String(systemRoot ?? '').replaceAll('\\', '/').toLowerCase()
  for (const drive of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${drive}:/Windows`
    if (selected === root.toLowerCase()) return `${root}/Microsoft.NET/Framework64/v4.0.30319/csc.exe`
  }
  throw new Error('Windows acceptance tests require a drive-root Windows installation')
}

test('the fixture compiler cannot be replaced through a user-provided Windows directory', () => {
  assert.equal(cscPath('c:\\Windows'), 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  for (const selected of ['C:/Temp', 'C:/Windows/../Temp', 'C:/Windows/csc.exe --unsafe', '\\\\server\\Windows'])
    assert.throws(() => cscPath(selected), /drive-root Windows installation/)
})

async function compileBootstrap(output, inputSource = bootstrapSources, extra = []) {
  const sources = Array.isArray(inputSource)
    ? inputSource
    : bootstrapSources.map(filename => (filename === source ? inputSource : filename))
  await execFileAsync(cscPath(), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    '/reference:System.dll', '/reference:System.Core.dll',
    '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
    '/reference:System.Net.Http.dll', '/reference:System.Runtime.Serialization.dll',
    '/reference:System.IO.Compression.dll',
    `/out:${output}`,
    ...extra, ...sources,
  ])
}

test('the bootstrap resolves an installed directory selected in the folder picker without nesting it', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-picker-'))
  try {
    const sourceFile = path.join(root, 'destination-probe.cs')
    const executable = path.join(root, 'destination-probe.exe')
    await writeFile(sourceFile, `
using System;
using System.IO;
namespace DshPortableBootstrap {
  internal static class DestinationProbe {
    private static void Main(string[] args) {
      string parent = Path.GetFullPath(args[0]);
      string portable = Path.Combine(parent, "Renamed Portable");
      Directory.CreateDirectory(Path.Combine(portable, "runtime", "node"));
      Directory.CreateDirectory(Path.Combine(portable, "app"));
      File.WriteAllText(Path.Combine(portable, "DeepSeek-Herness.exe"), "");
      File.WriteAllText(Path.Combine(portable, "runtime", "node", "node.exe"), "");
      File.WriteAllText(Path.Combine(portable, "app", "package.json"), "{}");
      if (BootstrapInstaller.ResolveSelectedDestination(portable) != portable)
        throw new Exception("An existing installation must be used in place.");
      string capsulePortable = Path.Combine(parent, "Capsule Portable");
      Directory.CreateDirectory(Path.Combine(capsulePortable, "runtime", "node"));
      File.WriteAllText(Path.Combine(capsulePortable, "DeepSeek-Herness.exe"), "");
      File.WriteAllText(Path.Combine(capsulePortable, "runtime", "node", "node.exe"), "");
      File.WriteAllText(Path.Combine(capsulePortable, "runtime-capsule.json"), "{}");
      File.WriteAllText(Path.Combine(capsulePortable, "runtime", "DSH-App.dshpack"), "x");
      if (!BootstrapInstaller.IsCompletePortable(capsulePortable))
        throw new Exception("A capsule-layout portable directory must be recognized as complete.");
      if (BootstrapInstaller.ResolveSelectedDestination(capsulePortable) != capsulePortable)
        throw new Exception("A capsule-layout installation must be used in place.");
      string namedEmpty = Path.Combine(parent, "empty-root", "DSH-Portable");
      Directory.CreateDirectory(namedEmpty);
      if (BootstrapInstaller.ResolveSelectedDestination(namedEmpty) != namedEmpty)
        throw new Exception("A folder already named DSH-Portable must not nest another DSH-Portable.");
      if (BootstrapInstaller.ResolveSelectedDestination(parent) != Path.Combine(parent, "DSH-Portable"))
        throw new Exception("A parent still receives the default child folder.");
      string drive = Path.GetPathRoot(parent);
      if (BootstrapInstaller.ResolveSelectedDestination(drive) != Path.Combine(drive, "DSH-Portable"))
        throw new Exception("A drive root may be the parent of a new installation.");
    }
  }
}
`)
    await compileBootstrap(executable, [...bootstrapSources, sourceFile], ['/main:DshPortableBootstrap.DestinationProbe'])
    await execFileAsync(executable, [root], { windowsHide: true, timeout: 10000 })
  } finally {
    await removeTestRoot(root)
  }
})

test('modern COM folder picker initializes quickly on Desktop and standalone bootstrap window is sizable and DPI-safe', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-ui-dpi-'))
  try {
    const sourceFile = path.join(root, 'ui-picker-probe.cs')
    const executable = path.join(root, 'ui-picker-probe.exe')
    await writeFile(sourceFile, `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Windows.Forms;
namespace DshPortableBootstrap {
  internal static class UiPickerProbe {
    [STAThread]
    private static void Main(string[] args) {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);

      // 1. Verify modern COM IFileDialog initializes promptly on Desktop without SHBrowseForFolder hang.
      Stopwatch sw = Stopwatch.StartNew();
      object rawDialog;
      bool created = BootstrapFolderPicker.TryCreateAndConfigureModernDialog(
        "Choose where to save DSH-Portable",
        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
        out rawDialog);
      sw.Stop();
      BootstrapFolderPicker.ReleaseDialog(rawDialog);
      if (!created) throw new Exception("Modern COM IFileDialog failed to initialize.");
      if (sw.ElapsedMilliseconds > 3000) throw new Exception("Modern COM IFileDialog initialization took too long: " + sw.ElapsedMilliseconds + "ms");

      // 2. Verify standalone BootstrapWindow is Sizable, Maximizable, and lays out long error text without clipping or overlap.
      BootstrapOptions opts = new BootstrapOptions { Destination = args[0] + "\\\\DSH-Portable", UpgradeExisting = false };
      using (BootstrapWindow win = new BootstrapWindow(opts)) {
        if (win.FormBorderStyle != FormBorderStyle.Sizable)
          throw new Exception("Standalone bootstrap window must be Sizable, got " + win.FormBorderStyle);
        if (!win.MaximizeBox)
          throw new Exception("Standalone bootstrap window must allow maximizing.");
        IntPtr _ = win.Handle;
        BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
        Label title = (Label)typeof(BootstrapWindow).GetField("titleLabel", flags).GetValue(win);
        Label status = (Label)typeof(BootstrapWindow).GetField("statusLabel", flags).GetValue(win);
        Label location = (Label)typeof(BootstrapWindow).GetField("locationLabel", flags).GetValue(win);
        Button button = (Button)typeof(BootstrapWindow).GetField("actionButton", flags).GetValue(win);
        LinkLabel link = (LinkLabel)typeof(BootstrapWindow).GetField("offlineLink", flags).GetValue(win);
        typeof(BootstrapWindow).GetField("failed", flags).SetValue(win, true);
        status.Text = "目标目录已经存在但内容不完整。为避免覆盖数据，请删除该空目录或把下载器移到其他位置后重试，或直接选择已有的 DSH-Portable 便携目录进行原地更新。";
        link.Visible = true;
        win.LayoutStandalone();

        int measuredStatus = TextRenderer.MeasureText(status.Text, status.Font, new Size(status.Width, int.MaxValue), TextFormatFlags.WordBreak).Height;
        if (status.Height < measuredStatus)
          throw new Exception("Status text clipped: label height " + status.Height + " < measured " + measuredStatus);
        if (title.Bottom > status.Top)
          throw new Exception("Title overlaps status: " + title.Bottom + " > " + status.Top);
        if (status.Bottom > location.Top)
          throw new Exception("Status overlaps location: " + status.Bottom + " > " + location.Top);
        if (location.Bottom > button.Top || location.Bottom > link.Top)
          throw new Exception("Location overlaps footer controls.");
        if (button.Right > win.ClientSize.Width || button.Bottom > win.ClientSize.Height)
          throw new Exception("Action button clipped outside ClientSize.");
        if (link.Right > button.Left)
          throw new Exception("Offline link overlaps action button.");

        // Resize wider and confirm right-aligned button tracks the new width.
        int oldBtnRight = button.Right;
        win.ClientSize = new Size(win.ClientSize.Width + 180, win.ClientSize.Height + 80);
        win.LayoutStandalone();
        if (button.Right <= oldBtnRight + 100)
          throw new Exception("Resizing window did not reflow action button.");
      }
    }
  }
}
`)
    await compileBootstrap(executable, [...bootstrapSources, sourceFile], ['/main:DshPortableBootstrap.UiPickerProbe'])
    await execFileAsync(executable, [root], { windowsHide: true, timeout: 15000 })
  } finally {
    await removeTestRoot(root)
  }
})

test('bootstrap update ring stays legible in both light and dark themes', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-ring-theme-'))
  try {
    const probe = path.join(root, 'theme-probe.cs')
    const executable = path.join(root, 'theme-probe.exe')
    await writeFile(probe, `
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
namespace DshPortableBootstrap {
  internal static class BootstrapThemeProbe {
    [STAThread] private static void Main() {
      Application.EnableVisualStyles();
      Check(false);
      Check(true);
    }
    private static void Check(bool dark) {
      using (BootstrapWindow window = new BootstrapWindow(new BootstrapOptions {
        Destination = Path.GetTempPath(), UpgradeExisting = true, DarkTheme = dark
      })) {
        BootstrapActivityRing ring = null;
        foreach (Control control in window.Controls)
          if (control is BootstrapActivityRing) ring = (BootstrapActivityRing)control;
        if (ring == null) throw new Exception("Update ring is missing.");
        ring.Indeterminate = false;
        ring.Value = 46;
        using (Bitmap bitmap = new Bitmap(20, 20)) {
          ring.DrawToBitmap(bitmap, new Rectangle(0, 0, 20, 20));
          Color foreground = bitmap.GetPixel(10, 2);
          Color track = bitmap.GetPixel(2, 10);
          int difference = Brightness(foreground) - Brightness(track);
          if (dark ? difference < 200 : difference > -200)
            throw new Exception("Update ring contrast is inverted for " + (dark ? "dark" : "light") + " theme: " + difference);
        }
      }
    }
    private static int Brightness(Color color) { return color.R + color.G + color.B; }
  }
}
`)
    await execFileAsync(cscPath(), [
      '/nologo', '/target:exe', '/platform:x64', '/optimize+',
      '/main:DshPortableBootstrap.BootstrapThemeProbe',
      '/reference:System.dll', '/reference:System.Core.dll',
      '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
      '/reference:System.Net.Http.dll', '/reference:System.Runtime.Serialization.dll',
      '/reference:System.IO.Compression.dll',
      `/out:${executable}`, ...bootstrapSources, probe,
    ])
    await execFileAsync(executable)
  } finally {
    await removeTestRoot(root)
  }
})

async function compileHealthFixture(output, mode = 'ready') {
  const nativeMethods = []
  for (const [filename, signature] of [
    ['LauncherWindow.Navigation.cs', 'private bool WriteUpdateHealthMarker()'],
    ['LauncherWindow.Data.cs', 'private string ResolveProductDataRoot()'],
    ['LauncherWindow.Host.cs', 'internal static string ResolveStateRoot(string executableRoot, string selectedEnvironmentId)'],
    ['LauncherWindow.Host.cs', 'internal static string ResolveEnvironmentId(string[] args)'],
  ]) {
    const native = await readFile(path.join(projectRoot, 'launcher', 'windows', filename), 'utf8')
    const start = native.indexOf('        ' + signature)
    const end = native.indexOf('\n        }', start)
    assert.ok(start >= 0 && end > start, 'the fixture must execute the current Native path admission methods')
    nativeMethods.push(native.slice(start, end + '\n        }'.length))
  }
  const sourceFile = output + '.cs'
  await writeFile(sourceFile, [
    'using System;', 'using System.IO;', 'using System.Text;', 'using System.Text.RegularExpressions;',
    'internal sealed class FixtureLauncher {',
    '  private string stateRoot;',
    '  private void WriteLauncherLog(string scope, string message) { }',
    ...nativeMethods,
    '  [STAThread] private static int Main(string[] args) {',
    '    var launcher = new FixtureLauncher();',
    '    launcher.stateRoot = ResolveStateRoot(AppDomain.CurrentDomain.BaseDirectory, ResolveEnvironmentId(args));',
    '    if (args.Length > 0 && args[0] == "stop") {',
    '      string runtime = Path.Combine(launcher.ResolveProductDataRoot(), "runtime");',
    '      Directory.CreateDirectory(runtime);',
    '      File.WriteAllText(Path.Combine(runtime, "fixture-stopped"), "stopped");',
    '      File.Delete(Path.Combine(runtime, "process.json"));',
    '      return 0;',
    '    }',
    '    bool preflight = String.Equals(Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_PREFLIGHT"), "1", StringComparison.Ordinal);',
    '    bool ready = ' + JSON.stringify(mode) + ' == "ready" || (' + JSON.stringify(mode) + ' == "preflight-only" && preflight);',
    '    if (ready && !String.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_HEALTH_FILE")))',
    '      return launcher.WriteUpdateHealthMarker() ? 0 : 21;',
    '    return 0;',
    '  }', '}',
  ].join('\n'))
  await execFileAsync(cscPath(), ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/reference:System.Core.dll', '/out:' + output, sourceFile])
}

test('a full-package update preflights the staged desktop against preserved state before replacing program files', async () => {
  const bootstrap = await readBootstrapSource()
  const updateFlow = bootstrap.match(/if \(upgradeExisting\)[\s\S]*?else\s*\{\s*if \(Directory\.Exists\(options\.Destination\)\)/u)?.[0] ?? ''
  assert.match(updateFlow, /VerifyStagedPortableCompatibility\(extracted, manifest\.Version\)/)
  assert.ok(
    updateFlow.indexOf('VerifyStagedPortableCompatibility(extracted, manifest.Version)')
      < updateFlow.indexOf('ReplacePortableTransactionally(extracted, backupRoot, manifest.Version, installedVersion)'),
    'the staged product must pass compatibility preflight before program replacement begins',
  )
  assert.match(bootstrap, /DSH_PORTABLE_UPDATE_PREFLIGHT/)
  assert.match(bootstrap, /DSH_PORTABLE_STATE_ROOT/)
})

async function execBootstrap(executable, args, resultFile) {
  try {
    return await execFileAsync(executable, args)
  } catch (error) {
    const result = await readFile(resultFile, 'utf8').catch(() => '')
    if (result) error.message += `\nBootstrap result: ${result}`
    throw error
  }
}

async function makeFixture(root, { omitRuntime = false } = {}) {
  const packageRoot = path.join(root, 'payload', 'DSH-Portable')
  const longRelative = path.join(
    'app',
    'node_modules',
    `package-${'a'.repeat(72)}`,
    'dist',
    `feature-${'b'.repeat(72)}`,
    'runtime.json',
  )
  await mkdir(path.join(packageRoot, 'runtime', 'node'), { recursive: true })
  await mkdir(path.join(packageRoot, 'app'), { recursive: true })
  await mkdir(path.join(packageRoot, 'data'), { recursive: true })
  await mkdir(path.join(packageRoot, 'workspace'), { recursive: true })
  await writeFile(path.join(packageRoot, 'DeepSeek-Herness.exe'), 'fixture launcher')
  if (!omitRuntime) await writeFile(path.join(packageRoot, 'runtime', 'node', 'node.exe'), 'fixture node')
  await writeFile(path.join(packageRoot, 'app', 'package.json'), '{"name":"fixture"}\n')
  await mkdir(path.join(packageRoot, 'licenses'), { recursive: true })
  await writeFile(path.join(packageRoot, 'licenses', 'COMPONENTS.json'), '{"dshVersion":"0.2.1-rc.5"}\n')
  await mkdir(path.dirname(path.join(packageRoot, longRelative)), { recursive: true })
  await writeFile(path.join(packageRoot, longRelative), '{"longPath":true}\n')
  await writeFile(path.join(packageRoot, 'data', 'README.txt'), 'portable data')
  const archive = path.join(root, 'payload.zip')
  await execFileAsync('tar.exe', ['-a', '-c', '-f', archive, '-C', path.join(root, 'payload'), 'DSH-Portable'])
  const bytes = await readFile(archive)
  return {
    archive,
    bytes,
    longRelative,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

async function withFixtureServer(fixture, callback) {
  let archiveRequests = 0
  let manifest = null
  const server = createServer((request, response) => {
    if (request.url === '/payload.zip') {
      archiveRequests += 1
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': fixture.bytes.length })
      response.end(fixture.bytes)
      return
    }
    if (request.url === '/portable-manifest.json') {
      const body = Buffer.from(JSON.stringify(manifest), 'utf8')
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
      response.end(body)
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  manifest = {
    schemaVersion: 2,
    version: 'test-portable',
    payloads: {
      windowsX64: {
        filename: 'payload.zip',
        url: `${origin}/payload.zip`,
        sha256: fixture.sha256,
        bytes: fixture.bytes.length,
      },
    },
  }
  try {
    return await callback({
      archiveRequests: () => archiveRequests,
      manifest,
      manifestUrl: `${origin}/portable-manifest.json`,
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('the recommended Windows bootstrap stays genuinely small', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-size-'))
  try {
    const executable = path.join(root, 'DSH-Portable-windows-x64.exe')
    await compileBootstrap(executable)
    assert.ok((await stat(executable)).size < 1024 * 1024, 'bootstrap must remain below 1 MiB')
  } finally {
    await removeTestRoot(root)
  }
})

test('bootstrap installs atomically, verifies the payload, and reuses it offline', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-flow-'))
  try {
    const executable = path.join(root, 'bootstrap.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, 'chosen 父目录', 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)

    await withFixtureServer(fixture, async ({ archiveRequests, manifestUrl }) => {
      await execBootstrap(executable, [
        '--manifest', manifestUrl,
        '--destination', destination,
        '--allow-http',
        '--no-launch',
        '--result', resultFile,
      ], resultFile)
      assert.equal(archiveRequests(), 1)
      const result = JSON.parse(await readFile(resultFile, 'utf8'))
      assert.equal(result.status, 'installed')
      assert.equal(result.version, 'test-portable')
      assert.equal(await readFile(path.join(destination, 'data', 'README.txt'), 'utf8'), 'portable data')
      assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"fixture"}\n')
      assert.equal(await readFile(path.join(destination, fixture.longRelative), 'utf8'), '{"longPath":true}\n')
      assert.deepEqual(
        (await readdir(path.dirname(destination))).filter((name) => name.startsWith('.dsh-portable-install-')),
        [],
        'successful installation must not leave its staging directory behind',
      )

      await rm(fixture.archive, { force: true })
      await execBootstrap(executable, [
        '--manifest', 'http://127.0.0.1:1/unreachable.json',
        '--destination', destination,
        '--allow-http',
        '--no-launch',
        '--result', resultFile,
      ], resultFile)
      const reused = JSON.parse(await readFile(resultFile, 'utf8'))
      assert.equal(reused.status, 'ready')
      assert.equal(archiveRequests(), 1, 'an installed portable folder must not need the network')
    })
  } finally {
    await removeTestRoot(root)
  }
})

test('bootstrap upgrades an existing portable folder in place without replacing user data', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-upgrade-'))
  try {
    const executable = path.join(root, 'full-updater.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, '移动目录', 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)
    await compileHealthFixture(path.join(root, 'payload', 'DSH-Portable', 'DeepSeek-Herness.exe'), 'ready')
    await execFileAsync('tar.exe', ['-a', '-c', '-f', fixture.archive, '-C', path.join(root, 'payload'), 'DSH-Portable'])
    fixture.bytes = await readFile(fixture.archive)
    fixture.sha256 = createHash('sha256').update(fixture.bytes).digest('hex')
    await mkdir(path.join(destination, 'runtime', 'node'), { recursive: true })
    await mkdir(path.join(destination, 'app'), { recursive: true })
    await mkdir(path.join(destination, 'data'), { recursive: true })
    await mkdir(path.join(destination, 'workspace'), { recursive: true })
    await mkdir(path.join(destination, 'licenses'), { recursive: true })
    await writeFile(path.join(destination, 'DeepSeek-Herness.exe'), 'old launcher')
    await writeFile(path.join(destination, 'runtime', 'node', 'node.exe'), 'old node')
    await writeFile(path.join(destination, 'app', 'package.json'), '{"name":"old"}\n')
    await writeFile(path.join(destination, 'licenses', 'COMPONENTS.json'), '{"portableVersion":"0.4.0","dshVersion":"0.2.1-rc.5"}\n')
    await writeFile(path.join(destination, 'data', 'session.json'), '{"keep":true}\n')
    await writeFile(path.join(destination, 'workspace', 'project.txt'), 'keep workspace\n')
    await mkdir(path.join(destination, 'runtime', 'webview2', 'runtime'), { recursive: true })
    await writeFile(path.join(destination, 'runtime', 'webview2', 'runtime', 'browser.dshpack'), 'offline browser payload')

    await withFixtureServer(fixture, async ({ manifestUrl }) => {
      await execBootstrap(executable, [
        '--upgrade-existing',
        '--window-bounds', '40,60,1024,720',
        '--theme', 'dark',
        '--manifest', manifestUrl,
        '--destination', destination,
        '--allow-http',
        '--no-launch',
        '--result', resultFile,
      ], resultFile)
    })

    const result = JSON.parse(await readFile(resultFile, 'utf8'))
    assert.equal(result.status, 'pending-validation')
    assert.equal(result.version, 'test-portable')
    assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"fixture"}\n')
    assert.equal(await readFile(path.join(destination, 'data', 'session.json'), 'utf8'), '{"keep":true}\n')
    assert.equal(await readFile(path.join(destination, 'workspace', 'project.txt'), 'utf8'), 'keep workspace\n')
    assert.equal(await readFile(path.join(destination, 'runtime', 'webview2', 'runtime', 'browser.dshpack'), 'utf8'), 'offline browser payload')
    const pendingFiles = (await readdir(path.dirname(destination))).filter(name => name.startsWith('.dsh-portable-'))
    assert.equal(pendingFiles.filter(name => name.startsWith('.dsh-portable-backup-')).length, 1)
    assert.equal(pendingFiles.filter(name => name.endsWith('.json')).length, 1)
    // Resume with an unreachable manifest: validation must use the already verified local package.
    await execBootstrap(executable, [
      '--manifest', 'http://127.0.0.1:1/unreachable.json', '--allow-http',
      '--destination', destination, '--result', resultFile,
    ], resultFile)
    assert.equal(JSON.parse(await readFile(resultFile, 'utf8')).status, 'updated')
    assert.deepEqual((await readdir(path.dirname(destination))).filter(name => name.startsWith('.dsh-portable-')), [])
  } finally {
    await removeTestRoot(root)
  }
})

test('a full-package update restores the prior program when the updated desktop never becomes ready', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-health-rollback-'))
  try {
    const executable = path.join(root, 'full-updater.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, 'portable', 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)
    await compileHealthFixture(path.join(root, 'payload', 'DSH-Portable', 'DeepSeek-Herness.exe'), 'preflight-only')
    await execFileAsync('tar.exe', ['-a', '-c', '-f', fixture.archive, '-C', path.join(root, 'payload'), 'DSH-Portable'])
    fixture.bytes = await readFile(fixture.archive)
    fixture.sha256 = createHash('sha256').update(fixture.bytes).digest('hex')

    await mkdir(path.join(destination, 'runtime', 'node'), { recursive: true })
    await mkdir(path.join(destination, 'app'), { recursive: true })
    await mkdir(path.join(destination, 'data'), { recursive: true })
    await mkdir(path.join(destination, 'workspace'), { recursive: true })
    await mkdir(path.join(destination, 'licenses'), { recursive: true })
    await compileHealthFixture(path.join(destination, 'DeepSeek-Herness.exe'), 'ready')
    await writeFile(path.join(destination, 'runtime', 'node', 'node.exe'), 'old node')
    await writeFile(path.join(destination, 'app', 'package.json'), '{"name":"old"}\n')
    await writeFile(path.join(destination, 'licenses', 'COMPONENTS.json'), '{"portableVersion":"0.4.0","dshVersion":"0.2.1-rc.5"}\n')
    await writeFile(path.join(destination, 'data', 'session.json'), '{"keep":true}\n')

    const environmentFiles = [
      ['data/dsh-home/settings.yaml', 'locale: zh-CN\n'],
      ['data/dsh-home/profiles/web/package.json', '{"private":true,"dependencies":{"example-plugin":"1.0.0"}}\n'],
      ['workspace/project.txt', 'keep named environment workspace\n'],
    ]
    for (const [name, contents] of environmentFiles) {
      const filename = path.join(destination, 'environments', 'research', name)
      await mkdir(path.dirname(filename), { recursive: true })
      await writeFile(filename, contents)
    }

    await withFixtureServer(fixture, async ({ manifestUrl }) => {
      await assert.rejects(execBootstrap(executable, [
        '--upgrade-existing', '--manifest', manifestUrl, '--destination', destination,
        '--allow-http', '--result', resultFile,
      ], resultFile))
    })

    const result = JSON.parse(await readFile(resultFile, 'utf8'))
    assert.equal(result.status, 'failed')
    assert.match(result.message, /previous version was restored/i)
    const updateOutcome = JSON.parse(await readFile(path.join(destination, 'data', 'runtime', 'last-update-result.json'), 'utf8'))
    assert.equal(updateOutcome.status, 'rolled-back')
    assert.equal(updateOutcome.restoredVersion, '0.4.0')
    assert.equal(updateOutcome.targetVersion, 'test-portable')
    assert.match(updateOutcome.message, /previous version was restored/i)
    assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"old"}\n')
    assert.equal(await readFile(path.join(destination, 'data', 'session.json'), 'utf8'), '{"keep":true}\n')
    for (const [name, contents] of environmentFiles) {
      assert.equal(await readFile(path.join(destination, 'environments', 'research', name), 'utf8'), contents)
    }
    assert.deepEqual((await readdir(path.dirname(destination))).filter(name => name.startsWith('.dsh-portable-backup-')), [])
  } finally {
    await removeTestRoot(root)
  }
})

test('a failed staged compatibility preflight leaves the installed program untouched', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-preflight-reject-'))
  try {
    const executable = path.join(root, 'full-updater.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, 'portable', 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)
    await compileHealthFixture(path.join(root, 'payload', 'DSH-Portable', 'DeepSeek-Herness.exe'), 'fail')
    await execFileAsync('tar.exe', ['-a', '-c', '-f', fixture.archive, '-C', path.join(root, 'payload'), 'DSH-Portable'])
    fixture.bytes = await readFile(fixture.archive)
    fixture.sha256 = createHash('sha256').update(fixture.bytes).digest('hex')

    await mkdir(path.join(destination, 'runtime', 'node'), { recursive: true })
    await mkdir(path.join(destination, 'app'), { recursive: true })
    await mkdir(path.join(destination, 'data'), { recursive: true })
    await mkdir(path.join(destination, 'workspace'), { recursive: true })
    await mkdir(path.join(destination, 'licenses'), { recursive: true })
    await compileHealthFixture(path.join(destination, 'DeepSeek-Herness.exe'), 'ready')
    await writeFile(path.join(destination, 'runtime', 'node', 'node.exe'), 'old node')
    await writeFile(path.join(destination, 'app', 'package.json'), '{"name":"old"}\n')
    await writeFile(path.join(destination, 'licenses', 'COMPONENTS.json'), '{"portableVersion":"0.5.2","dshVersion":"0.2.1-rc.5"}\n')
    await writeFile(path.join(destination, 'data', 'session.json'), '{"keep":true}\n')

    await withFixtureServer(fixture, async ({ manifestUrl }) => {
      const customStateRoot = path.join(destination, 'custom-state')
      const customMarker = path.join(customStateRoot, 'data', 'session.json')
      await mkdir(path.dirname(customMarker), { recursive: true })
      await writeFile(customMarker, '{"custom":true}\n')
      await assert.rejects(execFileAsync(executable, [
        '--upgrade-existing', '--manifest', manifestUrl, '--destination', destination,
        '--allow-http', '--result', resultFile,
      ], { windowsHide: true, env: { ...process.env, DSH_PORTABLE_STATE_ROOT: customStateRoot } }))
      const customRefusal = JSON.parse(await readFile(resultFile, 'utf8'))
      assert.equal(customRefusal.status, 'failed')
      assert.match(customRefusal.message, /custom state root|自定义数据根目录/i)
      assert.equal(await readFile(customMarker, 'utf8'), '{"custom":true}\n')
      assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"old"}\n')
      await assert.rejects(execBootstrap(executable, [
        '--upgrade-existing', '--manifest', manifestUrl, '--destination', destination,
        '--allow-http', '--result', resultFile,
      ], resultFile))
    })

    const result = JSON.parse(await readFile(resultFile, 'utf8'))
    assert.equal(result.status, 'failed')
    assert.match(result.message, /compatibility check/i)
    const updateOutcome = JSON.parse(await readFile(path.join(destination, 'data', 'runtime', 'last-update-result.json'), 'utf8'))
    assert.equal(updateOutcome.status, 'blocked')
    assert.equal(updateOutcome.restoredVersion, '0.5.2')
    assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"old"}\n')
    assert.equal(await readFile(path.join(destination, 'data', 'session.json'), 'utf8'), '{"keep":true}\n')
    assert.deepEqual((await readdir(path.dirname(destination))).filter(name => name.startsWith('.dsh-portable-backup-')), [])
  } finally {
    await removeTestRoot(root)
  }
})

test('a full-package update commits only after the updated desktop reports ready', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-health-commit-'))
  try {
    const executable = path.join(root, 'full-updater.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, 'portable', 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)
    await compileHealthFixture(path.join(root, 'payload', 'DSH-Portable', 'DeepSeek-Herness.exe'), 'ready')
    await execFileAsync('tar.exe', ['-a', '-c', '-f', fixture.archive, '-C', path.join(root, 'payload'), 'DSH-Portable'])
    fixture.bytes = await readFile(fixture.archive)
    fixture.sha256 = createHash('sha256').update(fixture.bytes).digest('hex')

    await mkdir(path.join(destination, 'runtime', 'node'), { recursive: true })
    await mkdir(path.join(destination, 'app'), { recursive: true })
    await mkdir(path.join(destination, 'data'), { recursive: true })
    await mkdir(path.join(destination, 'workspace'), { recursive: true })
    await compileHealthFixture(path.join(destination, 'DeepSeek-Herness.exe'), 'ready')
    await writeFile(path.join(destination, 'runtime', 'node', 'node.exe'), 'old node')
    await writeFile(path.join(destination, 'app', 'package.json'), '{"name":"old"}\n')
    await mkdir(path.join(destination, 'licenses'), { recursive: true })
    await writeFile(path.join(destination, 'licenses', 'COMPONENTS.json'), '{"portableVersion":"0.5.2","dshVersion":"0.2.1-rc.5"}\n')
    await writeFile(path.join(destination, 'data', 'session.json'), '{"keep":true}\n')

    const environmentFiles = [
      ['data/dsh-home/settings.yaml', 'locale: zh-CN\n'],
      ['data/dsh-home/profiles/web/package.json', '{"private":true,"dependencies":{"example-plugin":"1.0.0"}}\n'],
      ['workspace/project.txt', 'keep named environment workspace\n'],
    ]
    for (const [name, contents] of environmentFiles) {
      const filename = path.join(destination, 'environments', 'research', name)
      await mkdir(path.dirname(filename), { recursive: true })
      await writeFile(filename, contents)
    }

    await withFixtureServer(fixture, async ({ manifestUrl }) => {
      await execBootstrap(executable, [
        '--upgrade-existing', '--manifest', manifestUrl, '--destination', destination,
        '--allow-http', '--result', resultFile,
      ], resultFile)
    })

    const result = JSON.parse(await readFile(resultFile, 'utf8'))
    assert.equal(result.status, 'updated')
    const updateOutcome = JSON.parse(await readFile(path.join(destination, 'data', 'runtime', 'last-update-result.json'), 'utf8'))
    assert.equal(updateOutcome.status, 'updated')
    assert.equal(updateOutcome.targetVersion, 'test-portable')
    assert.equal(await readFile(path.join(destination, 'app', 'package.json'), 'utf8'), '{"name":"fixture"}\n')
    assert.equal(await readFile(path.join(destination, 'data', 'session.json'), 'utf8'), '{"keep":true}\n')
    for (const [name, contents] of environmentFiles) {
      assert.equal(await readFile(path.join(destination, 'environments', 'research', name), 'utf8'), contents)
    }
    assert.deepEqual((await readdir(path.dirname(destination))).filter(name => name.startsWith('.dsh-portable-backup-')), [])
  } finally {
    await removeTestRoot(root)
  }
})

test('bootstrap never commits a payload whose digest is wrong', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-digest-'))
  try {
    const executable = path.join(root, 'bootstrap.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, 'DSH-Portable')
    const fixture = await makeFixture(root)
    await compileBootstrap(executable)

    await withFixtureServer(fixture, async ({ manifest, manifestUrl }) => {
      manifest.payloads.windowsX64.sha256 = '0'.repeat(64)
      await assert.rejects(execFileAsync(executable, [
        '--manifest', manifestUrl,
        '--destination', destination,
        '--allow-http',
        '--no-launch',
        '--result', resultFile,
      ]))
      const failed = JSON.parse(await readFile(resultFile, 'utf8'))
      assert.equal(failed.status, 'failed')
      await assert.rejects(stat(destination))
    })
  } finally {
    await removeTestRoot(root)
  }
})

test('bootstrap removes a rejected long-path payload without leaving staging data', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-reject-'))
  try {
    const executable = path.join(root, 'bootstrap.exe')
    const resultFile = path.join(root, 'result.json')
    const destination = path.join(root, `parent-${'c'.repeat(150)}`, '中文 parent', 'DSH-Portable')
    const fixture = await makeFixture(root, { omitRuntime: true })
    await compileBootstrap(executable)

    await withFixtureServer(fixture, async ({ manifestUrl }) => {
      await assert.rejects(execBootstrap(executable, [
        '--manifest', manifestUrl,
        '--destination', destination,
        '--allow-http',
        '--no-launch',
        '--result', resultFile,
      ], resultFile))
      const failed = JSON.parse(await readFile(resultFile, 'utf8'))
      assert.equal(failed.status, 'failed')
      await assert.rejects(stat(destination))
      assert.deepEqual(
        (await readdir(path.dirname(destination))).filter((name) => name.startsWith('.dsh-portable-install-')),
        [],
        'rejected payloads must not leave long-path staging data behind',
      )
    })
  } finally {
    await removeTestRoot(root)
  }
})


test('full-update recovery survives process loss and refuses unsafe rollback records', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-crash-'))
  try {
    const executable = path.join(root, 'crash-probe.exe')
    const testSource = path.join(root, 'crash-probe.cs')
    // Crash injection exists only in this disposable compiled copy, never in the shipped updater.
    let injected = (await readFile(source, 'utf8'))
      .replace('private static void MoveEntry(string source, string destination)', 'private static int testMoves;\n        private static void MoveEntry(string source, string destination)')
      .replace('else File.Move(source, destination);', 'else File.Move(source, destination);\n            int limit; if (Int32.TryParse(Environment.GetEnvironmentVariable("DSH_TEST_CRASH_MOVE"), out limit) && ++testMoves == limit) Environment.Exit(73);')
    injected += `
namespace DshPortableBootstrap {
  internal static class BootstrapCrashProbe {
    [STAThread] private static int Main(string[] args) {
      BootstrapOptions options = new BootstrapOptions { Destination = args[1], NoLaunch = true };
      BootstrapInstaller installer = new BootstrapInstaller(options, null, null);
      try {
        if (args[0] == "replace") {
          typeof(BootstrapInstaller).GetMethod("ReplacePortableTransactionally", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)
            .Invoke(installer, new object[] { args[2], args[3], "new", "old" });
        } else {
          BootstrapResult result = installer.ExecuteAsync(CancellationToken.None).GetAwaiter().GetResult();
          File.WriteAllText(args[2], result.Status);
        }
        return 0;
      } catch (Exception error) { File.WriteAllText(args[2] + ".error", error.ToString()); return 1; }
    }
  }
}
`
    await writeFile(testSource, injected)
    await compileBootstrap(executable, testSource, ['/main:DshPortableBootstrap.BootstrapCrashProbe'])
    const run = async (args, crashMove = '') => execFileAsync(executable, args, {
      windowsHide: true, timeout: 30000, env: { ...process.env, DSH_TEST_CRASH_MOVE: crashMove },
    })
    const setup = async name => {
      const parent = path.join(root, name)
      const destination = path.join(parent, 'DSH-Portable')
      const extracted = path.join(parent, 'staged')
      const backup = path.join(parent, '.dsh-portable-backup-0123456789abcdef0123456789abcdef')
      for (const [directory, label] of [[destination, 'old'], [extracted, 'new']]) {
        await mkdir(path.join(directory, 'runtime/node'), { recursive: true })
        await mkdir(path.join(directory, 'app'), { recursive: true })
        await writeFile(path.join(directory, 'DeepSeek-Herness.exe'), label)
        await writeFile(path.join(directory, 'runtime/node/node.exe'), label)
        await writeFile(path.join(directory, 'app/package.json'), label)
      }
      const preserved = ['data/session.json', 'workspace/project.txt', 'environments/research/data/session.json', 'installed-mode.json']
      for (const filename of preserved) {
        await mkdir(path.dirname(path.join(destination, filename)), { recursive: true })
        await writeFile(path.join(destination, filename), filename === 'installed-mode.json'
          ? JSON.stringify({ schemaVersion: 1, stateRoot: destination }) : 'keep')
      }
      return { parent, destination, extracted, backup, preserved, result: path.join(parent, 'result.txt') }
    }
    const assertPreserved = async fixture => {
      for (const filename of fixture.preserved)
        assert.equal(await readFile(path.join(fixture.destination, filename), 'utf8'), filename === 'installed-mode.json'
          ? JSON.stringify({ schemaVersion: 1, stateRoot: fixture.destination }) : 'keep')
    }
    for (const [name, crashMove, repeatCrash] of [['moving-old', '1', false], ['installing', '4', false], ['restoring-twice', '4', true]]) {
      const fixture = await setup(name)
      await assert.rejects(run(['replace', fixture.destination, fixture.extracted, fixture.backup], crashMove), error => error.code === 73)
      // An obsolete backend record must not make a half-moved installation impossible to recover.
      await mkdir(path.join(fixture.destination, 'data/runtime'), { recursive: true })
      if (name === 'moving-old') {
        await writeFile(path.join(fixture.destination, 'data/runtime/process.json'), JSON.stringify({ pid: process.pid }))
        const before = await readdir(fixture.destination)
        await assert.rejects(run(['recover', fixture.destination, fixture.result]), error => error.code === 1)
        assert.deepEqual(await readdir(fixture.destination), before, 'live PID must block recovery without changing program files')
      }
      await writeFile(path.join(fixture.destination, 'data/runtime/process.json'), '{"pid":2147483647}')
      if (repeatCrash)
        await assert.rejects(run(['recover', fixture.destination, fixture.result], '1'), error => error.code === 73)
      await run(['recover', fixture.destination, fixture.result])
      assert.equal(await readFile(fixture.result, 'utf8'), 'rolled-back', name)
      assert.equal(await readFile(path.join(fixture.destination, 'app/package.json'), 'utf8'), 'old', name)
      assert.equal(await readFile(path.join(fixture.destination, 'DeepSeek-Herness.exe'), 'utf8'), 'old', name)
      await assertPreserved(fixture)
      assert.deepEqual((await readdir(fixture.parent)).filter(entry => entry.startsWith('.dsh-portable-')), [], name)
    }
    const unsafe = await setup('missing-backup')
    await assert.rejects(run(['replace', unsafe.destination, unsafe.extracted, unsafe.backup], '4'), error => error.code === 73)
    await rename(path.join(unsafe.backup, 'app'), path.join(unsafe.parent, 'withheld-old-app'))
    const currentNames = await readdir(unsafe.destination)
    await assert.rejects(run(['recover', unsafe.destination, unsafe.result]), error => error.code === 1)
    assert.deepEqual(await readdir(unsafe.destination), currentNames, 'missing backup must not delete the remaining new program')
    await assertPreserved(unsafe)
    const journalName = (await readdir(unsafe.parent)).find(entry => entry.startsWith('.dsh-portable-update-') && entry.endsWith('.json'))
    const journalPath = path.join(unsafe.parent, journalName)
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.oldEntries.push('data')
    await writeFile(journalPath, JSON.stringify(journal))
    await assert.rejects(run(['recover', unsafe.destination, unsafe.result]), error => error.code === 1)
    await assertPreserved(unsafe)
  } finally {
    await removeTestRoot(root)
  }
})


test('full updater uses the external state root for Native health, stop and outcome paths', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-external-state-'))
  try {
    const destination = path.join(root, 'DSH-Portable')
    const stateRoot = path.join(root, 'external-state')
    const executable = path.join(root, 'state-probe.exe')
    const probe = path.join(root, 'state-probe.cs')
    const resultFile = path.join(root, 'result.txt')
    await mkdir(destination, { recursive: true })
    await mkdir(path.join(stateRoot, 'data', 'runtime'), { recursive: true })
    await compileHealthFixture(path.join(destination, 'DeepSeek-Herness.exe'))
    await writeFile(probe, [
      'using System;', 'using System.IO;', 'using System.Reflection;',
      'namespace DshPortableBootstrap { internal static class ExternalStateProbe {',
      '  [STAThread] private static int Main(string[] args) {',
      '    try {',
      '      var installer = new BootstrapInstaller(new BootstrapOptions { Destination = args[0] }, null, null);',
      '      string method = args[2] == "health" ? "VerifyUpdatedPortableStartup" : args[2] == "stop" ? "StopRunningPortable" : args[2] == "fallback" ? "ResetManagedProfileModuleFallback" : "WriteUpdateOutcome";',
      '      object[] values = args[2] == "health" ? new object[] { null, "test-portable" } : args[2] == "outcome" ? new object[] { "updated", "test-portable", null, null } : new object[0];',
      '      typeof(BootstrapInstaller).GetMethod(method, BindingFlags.Instance | BindingFlags.NonPublic).Invoke(installer, values);',
      '      File.WriteAllText(args[1], "ok"); return 0;',
      '    } catch (Exception error) { File.WriteAllText(args[1], error.ToString()); return 1; }',
      '  }', '} }',
    ].join('\n'))
    await compileBootstrap(executable, source, [probe, '/main:DshPortableBootstrap.ExternalStateProbe'])
    const run = async mode => {
      await execFileAsync(executable, [destination, resultFile, mode], {
        windowsHide: true, timeout: 15000,
        env: { ...process.env, DSH_PORTABLE_STATE_ROOT: stateRoot, DSH_PORTABLE_ENVIRONMENT: 'default' },
      })
      assert.equal(await readFile(resultFile, 'utf8'), 'ok')
    }
    await run('health')
    await run('outcome')
    assert.equal(JSON.parse(await readFile(path.join(stateRoot, 'data/runtime/last-update-result.json'), 'utf8')).status, 'updated')
    await writeFile(path.join(stateRoot, 'data/runtime/process.json'), '{}')
    await run('stop')
    assert.equal(await readFile(path.join(stateRoot, 'data/runtime/fixture-stopped'), 'utf8'), 'stopped')
    const fallback = path.join(stateRoot, 'data/dsh-home/profiles/node_modules')
    await mkdir(fallback, { recursive: true })
    await writeFile(path.join(fallback, 'generated'), 'regenerable')
    await run('fallback')
    await assert.rejects(stat(fallback), { code: 'ENOENT' })
    await assert.rejects(stat(path.join(destination, 'data')), { code: 'ENOENT' })
  } finally {
    await removeTestRoot(root)
  }
})

test('core staging follows the system proxy and allows a slow core download to finish', async () => {
  const bootstrap = await readBootstrapSource()
  assert.match(bootstrap, /private const int CorePreparationTimeoutMs = 1800000;/)
  assert.match(bootstrap, /if \(!process\.WaitForExit\(CorePreparationTimeoutMs\)\)/)
  assert.doesNotMatch(bootstrap, /WaitForExit\(240000\)/)
  assert.match(bootstrap, /DSH_PORTABLE_UPDATE_MIRRORS/)
  assert.match(bootstrap, /DSH_PORTABLE_BASE_STATE_ROOT/)
  const stage = await readFile(new URL('../launcher/windows/stage-portable-core.mjs', import.meta.url), 'utf8')
  assert.match(stage, /import \{ installSystemProxy \} from '\.\/launcher\/system-proxy\.mjs'/)
  assert.match(stage, /try \{ installSystemProxy\(\) \} catch/)
  assert.match(stage, /DSH_PORTABLE_BASE_STATE_ROOT/)
  assert.match(stage, /DSH_PORTABLE_UPDATE_MIRRORS/)
  assert.ok(
    stage.indexOf('installSystemProxy()') < stage.indexOf('listEngineVersions({ layout })'),
    'the proxy must be installed before the first catalog fetch',
  )
})

test('bootstrap honors custom mirrors (including loopback HTTP), portable WebView cache root, and offline core metadata preservation', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bootstrap-m1-'))
  const payloadBytes = Buffer.from('PK\x03\x04mirror-payload-check')
  const requestedPaths = []
  const mirrorServer = createServer((request, response) => {
    requestedPaths.push(request.url)
    response.writeHead(200, { 'content-type': 'application/zip', 'content-length': payloadBytes.length })
    response.end(payloadBytes)
  })
  try {
    await new Promise(resolve => mirrorServer.listen(0, '127.0.0.1', resolve))
    const mirrorUrl = `http://127.0.0.1:${mirrorServer.address().port}`
    const executable = path.join(root, 'm1-probe.exe')
    const probe = path.join(root, 'm1-probe.cs')
    await writeFile(probe, `
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using DshPortable;

namespace DshPortableBootstrap {
  internal static class M1Probe {
    [STAThread] private static int Main(string[] args) {
      string root = args[0];
      string mirrorUrl = args[1];
      string state = Path.Combine(root, "state");
      Directory.CreateDirectory(Path.Combine(state, "data"));

      // 1. Validate customUpdateMirror: accept https and loopback http, reject non-loopback http.
      PortableSettingsStore.UpdateLauncherSettings(state, s => {
        s["customUpdateMirror"] = "http://insecure.example/proxy";
      });
      if (!String.IsNullOrEmpty(UpdateMirrors.ReadCustomMirrorFromSettings(state)))
        throw new Exception("Non-loopback HTTP mirror must be rejected.");

      PortableSettingsStore.UpdateLauncherSettings(state, s => {
        s["customUpdateMirror"] = mirrorUrl;
        s["keepCacheInPortableFolder"] = true;
      });
      if (UpdateMirrors.ReadCustomMirrorFromSettings(state) != mirrorUrl + "/")
        throw new Exception("Loopback HTTP mirror was not normalized: " + UpdateMirrors.ReadCustomMirrorFromSettings(state));

      string[] prefixes = UpdateMirrors.Prefixes(mirrorUrl);
      if (prefixes.Length < 2 || prefixes[0] != mirrorUrl + "/")
        throw new Exception("Custom mirror must precede default fallback mirrors.");

      string priorEnvMirrors = Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS");
      try {
        Environment.SetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS", mirrorUrl);
        string[] envPrefixes = UpdateMirrors.Prefixes("");
        if (envPrefixes.Length < 2 || envPrefixes[0] != mirrorUrl + "/")
          throw new Exception("DSH_PORTABLE_UPDATE_MIRRORS must prepend custom mirror while retaining defaults.");
        List<string> envPrioritized = UpdateMirrors.CustomOrEnvRoutesFor(
          "https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip",
          "");
        if (envPrioritized.Count != 1 || !envPrioritized[0].StartsWith(mirrorUrl + "/", StringComparison.Ordinal))
          throw new Exception("DSH_PORTABLE_UPDATE_MIRRORS must be prioritized before origin.");

        Environment.SetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS", "off");
        if (UpdateMirrors.Prefixes(mirrorUrl).Length != 0 || UpdateMirrors.CustomOrEnvRoutesFor(
          "https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip",
          mirrorUrl).Count != 0)
          throw new Exception("DSH_PORTABLE_UPDATE_MIRRORS=off must disable all mirror routes including customUpdateMirror.");
      } finally {
        Environment.SetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS", priorEnvMirrors);
      }

      // 2. Verify ResolvePortableWebViewDataRoot honors keepCacheInPortableFolder without LOCALAPPDATA.
      string dest = Path.Combine(root, "portable");
      Directory.CreateDirectory(Path.Combine(dest, "data"));
      File.WriteAllText(Path.Combine(dest, "data", "portable-instance.id"), "0123456789abcdef0123456789abcdef");
      PortableSettingsStore.UpdateLauncherSettings(dest, s => {
        s["keepCacheInPortableFolder"] = true;
        s["customUpdateMirror"] = mirrorUrl;
      });
      BootstrapInstaller installer = new BootstrapInstaller(new BootstrapOptions { Destination = dest }, null, null);
      MethodInfo resolveWebView = typeof(BootstrapInstaller).GetMethod("ResolvePortableWebViewDataRoot", BindingFlags.Instance | BindingFlags.NonPublic);
      string webViewRoot = (string)resolveWebView.Invoke(installer, null);
      string expectedPrefix = Path.Combine(dest, "data", "cache", "webview2") + Path.DirectorySeparatorChar;
      if (!webViewRoot.StartsWith(expectedPrefix, StringComparison.OrdinalIgnoreCase))
        throw new Exception("WebView root did not use portable data cache: " + webViewRoot);

      // 2b. Verify DownloadFileAsync routes GitHub release assets through the configured loopback custom mirror FIRST.
      string downloaded = Path.Combine(root, "downloaded.zip");
      MethodInfo downloadFile = typeof(BootstrapInstaller).GetMethod("DownloadFileAsync", BindingFlags.Instance | BindingFlags.NonPublic);
      ((Task)downloadFile.Invoke(installer, new object[] {
        "https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip",
        downloaded,
        (long)${payloadBytes.length},
        CancellationToken.None
      })).GetAwaiter().GetResult();
      if (!File.Exists(downloaded))
        throw new Exception("DownloadFileAsync did not write payload from custom mirror.");

      // 2c. Verify DownloadFileAsync also routes through DSH_PORTABLE_UPDATE_MIRRORS FIRST when settings omit customUpdateMirror.
      string envDest = Path.Combine(root, "portable-env-mirror");
      Directory.CreateDirectory(Path.Combine(envDest, "data"));
      string envDownloaded = Path.Combine(root, "downloaded-env.zip");
      BootstrapInstaller envInstaller = new BootstrapInstaller(new BootstrapOptions { Destination = envDest }, null, null);
      Environment.SetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS", mirrorUrl);
      try {
        ((Task)downloadFile.Invoke(envInstaller, new object[] {
          "https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip",
          envDownloaded,
          (long)${payloadBytes.length},
          CancellationToken.None
        })).GetAwaiter().GetResult();
      } finally {
        Environment.SetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS", priorEnvMirrors);
      }
      if (!File.Exists(envDownloaded))
        throw new Exception("DownloadFileAsync did not write payload from DSH_PORTABLE_UPDATE_MIRRORS.");

      // 3. Verify PreserveInstalledCoreOffline preserves dshPackageSetSha256 and runtime/cores + installed-cores.json.
      string oldInstall = Path.Combine(root, "old-install");
      string staged = Path.Combine(root, "staged-install");
      Directory.CreateDirectory(Path.Combine(oldInstall, "app"));
      Directory.CreateDirectory(Path.Combine(oldInstall, "licenses"));
      Directory.CreateDirectory(Path.Combine(oldInstall, "runtime", "cores", "0.2.2-rc.5"));
      Directory.CreateDirectory(Path.Combine(staged, "app"));
      Directory.CreateDirectory(Path.Combine(staged, "licenses"));
      File.WriteAllText(Path.Combine(oldInstall, "app", "package.json"), "{\\"name\\":\\"old-core\\"}\\n");
      File.WriteAllText(Path.Combine(oldInstall, "runtime", "installed-cores.json"), "{\\"active\\":\\"0.2.2-rc.5\\"}\\n");
      File.WriteAllText(Path.Combine(oldInstall, "runtime", "cores", "0.2.2-rc.5", "marker.txt"), "keep-core");
      File.WriteAllText(Path.Combine(oldInstall, "licenses", "COMPONENTS.json"),
        "{\\"portableVersion\\":\\"0.9.16\\",\\"dshVersion\\":\\"0.2.2-rc.5\\",\\"dshCommit\\":\\"abc\\",\\"dshChannel\\":\\"stable\\",\\"dshPackageSetSha256\\":\\"deadbeef\\",\\"runtimeLayout\\":\\"expanded-v1\\",\\"nodeVersion\\":\\"24.22.3\\",\\"shellContract\\":4}\\n");
      File.WriteAllText(Path.Combine(staged, "licenses", "COMPONENTS.json"),
        "{\\"portableVersion\\":\\"0.9.18\\",\\"dshVersion\\":\\"0.2.3\\",\\"dshCommit\\":\\"def\\",\\"dshChannel\\":\\"stable\\",\\"dshPackageSetSha256\\":\\"stale\\",\\"runtimeLayout\\":\\"capsule-v1\\",\\"nodeVersion\\":\\"24.22.3\\",\\"shellContract\\":4}\\n");
      MethodInfo readComp = typeof(BootstrapInstaller).GetMethod("ReadInstalledComponents", BindingFlags.Static | BindingFlags.NonPublic);
      object currentComp = readComp.Invoke(null, new object[] { oldInstall });
      MethodInfo preserve = typeof(BootstrapInstaller).GetMethod("PreserveInstalledCoreOffline", BindingFlags.Static | BindingFlags.NonPublic);
      preserve.Invoke(null, new object[] { oldInstall, staged, currentComp });
      Dictionary<string, object> merged = PortableSettingsStore.ReadObject(Path.Combine(staged, "licenses", "COMPONENTS.json"));
      if ((string)merged["portableVersion"] != "0.9.18"
          || (string)merged["dshVersion"] != "0.2.2-rc.5"
          || (string)merged["dshPackageSetSha256"] != "deadbeef"
          || (string)merged["runtimeLayout"] != "expanded-v1")
        throw new Exception("Offline core metadata preservation failed.");
      if (!File.Exists(Path.Combine(staged, "runtime", "installed-cores.json"))
          || !File.Exists(Path.Combine(staged, "runtime", "cores", "0.2.2-rc.5", "marker.txt")))
        throw new Exception("Offline core runtime files were not preserved.");
      return 0;
    }
  }
}
`)
    await execFileAsync(cscPath(), [
      '/nologo', '/target:exe', '/platform:x64', '/optimize+',
      '/main:DshPortableBootstrap.M1Probe',
      '/reference:System.dll', '/reference:System.Core.dll',
      '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
      '/reference:System.Net.Http.dll', '/reference:System.Runtime.Serialization.dll',
      '/reference:System.IO.Compression.dll',
      `/out:${executable}`, ...bootstrapSources, probe,
    ])
    await execFileAsync(executable, [root, mirrorUrl], { windowsHide: true })
    assert.deepEqual(requestedPaths, [
      '/https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip',
      '/https://github.com/WSL043/DSH-Portable/releases/download/v0.9.17/DSH-Portable-windows-x64-offline.zip',
    ])
    assert.deepEqual(await readFile(path.join(root, 'downloaded.zip')), payloadBytes)
    assert.deepEqual(await readFile(path.join(root, 'downloaded-env.zip')), payloadBytes)
  } finally {
    mirrorServer.closeAllConnections()
    await new Promise(resolve => mirrorServer.close(resolve))
    await removeTestRoot(root)
  }
})
