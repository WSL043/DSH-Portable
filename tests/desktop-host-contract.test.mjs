import { readLauncherSource } from './helpers/launcher-source.mjs'
import { readNativeWorkflow } from './helpers/read-native-workflow.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = (filename) => readFile(new URL(`../${filename}`, import.meta.url), 'utf8')

test('Windows GUI is a native WebView2 host with its own stable taskbar identity', async () => {
  const [host, build, lock] = await Promise.all([
    readLauncherSource(),
    read('scripts/build-windows.ps1'),
    read('upstream.lock.json').then(JSON.parse),
  ])

  assert.match(host, /Microsoft\.Web\.WebView2\.WinForms/)
  assert.match(host, /CoreWebView2Environment\.CreateAsync/)
  assert.match(host, /AppUserModelId\s*=\s*"io\.github\.wsl043\.dsh-portable"/)
  assert.match(host, /RegisterNotificationIdentity\(\)[\s\S]+Software\\Classes\\AppUserModelId/)
  assert.match(host, /SetValue\("DisplayName",\s*"DeepSeek Harness"/)
  assert.match(host, /SetValue\("IconUri",\s*Application\.ExecutablePath/)
  assert.match(host, /DshPortableEphemeral/)
  assert.match(host, /DshPortableOwnerPid/)
  assert.match(host, /Process\.GetProcessById\(ownerPid\)/)
  assert.match(host, /DesktopNotificationManagerCompat\.RegisterAumidAndComServer<DshNotificationActivator>/)
  assert.match(host, /CleanupRegistration\(\)[\s\S]+CleanupFixedIdentity/)
  assert.doesNotMatch(host, /ToastNotificationManagerCompat\.Uninstall\(\)/)
  assert.match(host, /NativeTaskNotification\.CleanupRegistration\(\)/)
  assert.match(host, /DeleteSubKeyTree\(aumidPath,\s*false\)/)
  assert.match(host, /desktopStart\s*=\s*!nonInteractive[\s\S]+if \(desktopStart\)[\s\S]+NativeTaskNotification\.ActionRequested/)
  assert.match(host, /if \(LauncherWindow\.IsStartInvocation\(args\)\)[\s\S]+NativeTaskNotification\.CleanupRegistration\(\)[\s\S]+RegisterNotificationIdentity\(\)/)
  assert.match(host, /SetCurrentProcessExplicitAppUserModelID\(AppUserModelId\)/)
  assert.match(host, /IsNotificationActivationInvocation\(args\)[\s\S]+RunNotificationActivationBroker\(executableRoot\)[\s\S]+return;/)
  assert.ok(
    host.indexOf('IsNotificationActivationInvocation(args)') < host.indexOf('new Mutex(true,'),
    'COM activation must enter its bounded broker before environment single-instance exit routing',
  )
  assert.match(host, /Timer \{ Interval = 15000 \}/)
  assert.match(host, /ConfigureOwner\(root, environmentId,[\s\S]+SetOwnerReady\(true\)/)
  assert.match(host, /start["']\s*,\s*["']--no-browser["']\s*,\s*["']--json/)
  assert.match(host, /startup-latest\.jsonl/)
  assert.match(host, /DSH_PORTABLE_STARTUP_ID/)
  assert.match(host, /DSH_PORTABLE_STARTUP_STARTED_AT/)
  assert.match(host, /AppendStartupTrace\("native-host", "process-start"/)
  assert.match(host, /AppendStartupTrace\("native-host", "portable-cli-begin"/)
  assert.match(host, /AppendStartupTrace\("native-host", "portable-cli-complete"/)
  assert.match(host, /AppendStartupTrace\("native-host", "interactive-ready"/)
  assert.match(host, /AppendStartupTrace\("native-host", "startup-failed"/)
  assert.match(host, /FormBorderStyle\s*=\s*desktopStart\s*\?\s*FormBorderStyle\.Sizable/)
  assert.match(host, /NotifyIcon/)
  assert.match(host, /dsh-portable\/open-update/)
  assert.match(host, /CheckForDesktopUpdateAsync\(true, requestedScope, requestedManifest\)/)
  assert.match(host, /IsTrustedEngineManifestUrl\(requestedManifest\)/)
  assert.match(host, /DSH-Portable-Updates\/releases\/download\/update-channel-core-/)
  assert.match(host, /--update-manifest/)
  assert.match(host, /launcher-settings\.json/)
  assert.match(host, /--diagnostic-root-json[\s\S]+nonInteractive|nonInteractive[\s\S]+--diagnostic-root-json/)
  assert.match(host, /关闭窗口时/)
  assert.match(host, /移至托盘/)
  assert.match(host, /L\("退出", "Exit"\)/)
  assert.match(host, /RegisterEnvironmentRestoreMessage/)
  assert.match(host, /message\.Msg == restoreMessage/)
  assert.match(host, /SignalExistingDesktopHost/)
  assert.match(host, /NavigationCompleted/)
  assert.match(host, /TaskCompletionSource<CoreWebView2NavigationCompletedEventArgs>/)
  assert.match(host, /private void FitWebViewToClient\(\)/)
  assert.match(host, /Dock\s*=\s*DockStyle\.Fill/)
  assert.doesNotMatch(host, /ClientSizeChanged\s*\+=\s*delegate\s*\{\s*FitWebViewToClient\(\);\s*\}/)
  assert.match(host, /BackColor\s*=\s*background/)
  assert.match(host, /webView\.DefaultBackgroundColor\s*=\s*background/)
  assert.ok(
    host.indexOf('RestoreDesktopWindowState();') < host.indexOf('Shown += async delegate'),
    'the desktop must open at its saved final size before startup work begins',
  )
  const desktopReveal = host.slice(host.indexOf('private async Task ShowDesktopAsync'), host.indexOf('private void OnNewWindowRequested'))
  assert.doesNotMatch(desktopReveal, /RestoreDesktopWindowState\(\)/)
  const postNavigation = desktopReveal.slice(0, desktopReveal.indexOf('private void FitWebViewToClient'))
  assert.doesNotMatch(postNavigation, /FormBorderStyle\s*=|ApplyDesktopChrome\(\)|launchPanel\.Visible\s*=|BeginInvoke\(new Action\(FitWebViewToClient\)\)/,
    'completed navigation must not reapply chrome or perform a second loading handoff')
  const navigationFlow = host.slice(host.indexOf('private async Task NavigateWorkspaceAsync'), host.indexOf('private async Task<bool> ProbeWorkspaceDomAsync'))
  assert.match(navigationFlow, /WaitForWorkspaceHandoffAsync\(url, workspaceSurfaceReady\.Task\)/)
  assert.match(navigationFlow, /RevealDesktopSurface\(\)/)
  assert.match(navigationFlow, /Navigate\(url\)/)
  const reveal = navigationFlow.slice(navigationFlow.indexOf('private void RevealDesktopSurface'), navigationFlow.indexOf('private async Task<string> WaitForWorkspaceHandoffAsync'))
  assert.ok(reveal.indexOf('webView.BringToFront();') < reveal.indexOf('launchPanel.Visible = false;'), 'the ready WebView must replace the loading surface before the loading surface is removed')
  assert.match(reveal, /webView\.Update\(\);[\s\S]+DwmFlush\(\);[\s\S]+launchPanel\.Visible\s*=\s*false;[\s\S]+Opacity\s*=\s*1/)
  assert.match(host, /ShowInTaskbar = !nonInteractive && !testHidden/)
  assert.doesNotMatch(host, /else if \(desktopStart\) Opacity = 0/)
  assert.match(reveal, /ShowInTaskbar\s*=\s*true;[\s\S]+Opacity\s*=\s*1/)
  assert.match(host, /launchPanel\.Visible = true/)
  assert.match(host, /launchPanel\.BringToFront\(\)/)
  assert.match(host, /if \(testHidden\) Location = new Point\(-32000, -32000\)/)
  assert.match(navigationFlow, /else launchPanel\.BringToFront\(\);/)
  assert.match(host.slice(0, host.indexOf('ShowDesktopAsync')), /MinimumSize\s*=\s*desktopStart\s*\?\s*new Size\(900,\s*620\)/)
  assert.match(host, /CloseOwnedDesktopHost/)
  assert.match(host, /Path\.GetFullPath\(process\.MainModule\.FileName\)/)
  assert.match(host, /PostMessage\(window, exitMessage/)
  assert.match(host, /process\.WaitForExit\(45000\)/)
  const externalHostClose = host.slice(host.indexOf('private void CloseOwnedDesktopHost()'), host.indexOf('private delegate bool EnumWindowsCallback'))
  assert.doesNotMatch(externalHostClose, /process\.ExitCode/)
  assert.doesNotMatch(host, /--app=/)

  assert.equal(lock.webview2.package, 'Microsoft.Web.WebView2')
  assert.match(lock.webview2.version, /^\d+\.\d+\.\d+\.\d+$/)
  assert.match(lock.webview2.sha256, /^[0-9a-f]{64}$/)
  assert.match(build, /Microsoft\.Web\.WebView2\.Core\.dll/)
  assert.match(build, /Microsoft\.Web\.WebView2\.WinForms\.dll/)
  assert.match(build, /WebView2Loader\.dll/)
  assert.match(build, /WebView2-LICENSE\.txt/)
  assert.doesNotMatch(build, /Copy-Item\s+\$LauncherExe\s+\(Join-Path\s+\$Stage\s+'Stop DeepSeek-Herness\.exe'\)/)
})

test('Windows desktop diagnostics do not depend on a user PATH entry for PowerShell', async () => {
  const source = await readLauncherSource()
  assert.match(source, /SpecialFolder\.Windows[\s\S]+WindowsPowerShell[\s\S]+powershell\.exe/)
  assert.doesNotMatch(source, /FileName = "powershell\.exe"/)
})

test('Windows exit does not complete until the owned WebView2 runtime releases the portable folder', async () => {
  const [host, processJob, build, moveSmoke] = await Promise.all([
    readLauncherSource(),
    read('launcher/windows/PortableProcessJob.cs'),
    read('scripts/build-windows.ps1'),
    read('scripts/smoke-windows-desktop-move.ps1'),
  ])

  assert.match(host, /private CoreWebView2Environment webViewEnvironment;/)
  assert.match(host, /TaskCompletionSource<CoreWebView2BrowserProcessExitedEventArgs>/)
  assert.match(host, /private int ownedWebViewBrowserProcessId;/)
  assert.match(host, /webView\.CoreWebView2\.BrowserProcessId/)
  assert.doesNotMatch(host, /private readonly WebView2 webView;/)
  assert.match(host, /await WaitForWebViewExitAsync\(/)
  assert.match(host, /Owned WebView2 processes still hold the portable folder/)
  const webViewExit = host.slice(host.indexOf('private async Task WaitForWebViewExitAsync'), host.indexOf('private List<string> OwnedWebViewProcessDiagnostics'))
  assert.match(webViewExit, /WebView2 closingWebView\s*=\s*webView;/)
  assert.match(webViewExit, /webView\s*=\s*null;/)
  assert.match(webViewExit, /closingWebView\.CoreWebView2\.ProcessFailed\s*-=\s*OnWebViewProcessFailed/)
  assert.match(webViewExit, /Controls\.Remove\(closingWebView\)/)
  assert.match(webViewExit, /closingWebView\.Dispose\(\)/)
  assert.ok(
    webViewExit.indexOf('Controls.Remove(closingWebView)') < webViewExit.indexOf('closingWebView.Dispose()'),
    'the WinForms control must leave the visual tree before its controller is disposed',
  )
  assert.match(webViewExit, /Stopwatch shutdownClock\s*=\s*Stopwatch\.StartNew\(\)/)
  assert.match(webViewExit, /shutdownClock\.ElapsedMilliseconds < timeoutMs/)
  assert.match(webViewExit, /Task\.WhenAny\(exited, Task\.Delay\(pollDelayMs\)\)/)
  assert.match(webViewExit, /exitEventObserved/)
  assert.match(webViewExit, /remaining\s*=\s*await Task\.Run\(\(\) => OwnedWebViewProcessDiagnostics\(Math\.Min\(5000, timeoutMs\)\)\)/)
  assert.match(webViewExit, /if \(exitEventObserved \|\| remaining\.Count == 0\)/)
  assert.match(webViewExit, /restart Windows/i)
  assert.match(webViewExit, /TryForceReleaseOwnedWebViewProcesses\(remaining\)/)
  assert.match(webViewExit, /catch \(TimeoutException error\)[\s\S]*if \(!PortableProcessJob\.IsActive\) throw;[\s\S]*query-timeout-job-close[\s\S]*ExitOwnedTreeForShutdown\(\)/)
  const forceRelease = host.slice(host.indexOf('private bool TryForceReleaseOwnedWebViewProcesses'), host.indexOf('private void WriteLauncherLog'))
  assert.match(forceRelease, /ownedWebViewBrowserProcessId/)
  assert.match(forceRelease, /Process\.GetCurrentProcess\(\)\.Id/)
  assert.match(forceRelease, /"pid="[\s\S]+" ppid="[\s\S]+" name=msedgewebview2\.exe"/i)
  assert.match(forceRelease, /ParseOwnedWebViewProcessDiagnostics/)
  assert.match(forceRelease, /SelectOwnedWebViewProcessTree/)
  assert.match(forceRelease, /OrderByDescending\([\s\S]*OwnedWebViewProcessDepth/)
  assert.match(forceRelease, /process\.Kill\(\)/)
  const forceConfirmation = webViewExit.slice(webViewExit.indexOf('TryForceReleaseOwnedWebViewProcesses(remaining)'))
  assert.match(forceConfirmation, /InspectWebViewForShutdownAsync\(5000, exited\)/)
  assert.match(forceConfirmation, /if \(exitEventObserved \|\| remaining\.Count == 0\)[\s\S]+CompleteWebViewShutdown/)
  assert.doesNotMatch(forceConfirmation, /if \(remainingMs <= 0\) break;/)
  assert.match(forceRelease, /kill-requested pid=/)
  assert.doesNotMatch(forceRelease, /taskkill\.exe/)
  assert.doesNotMatch(forceRelease, /Process\.GetProcessesByName|Name = 'msedgewebview2\.exe'/)
  assert.match(host, /launcher\.log/)
  assert.match(host, /shutdown-webview/)
  assert.match(host, /begin hostPid=/)
  assert.match(host, /Application\.ExecutablePath/)
  assert.match(processJob, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/)
  assert.match(processJob, /CreateJobObject/)
  assert.match(processJob, /SetInformationJobObject/)
  assert.match(processJob, /AssignProcessToJobObject/)
  assert.doesNotMatch(host, /internal static class PortableProcessJob/)
  assert.match(build, /PortableProcessJob\.cs/)
  assert.match(host, /PortableProcessJob\.Initialize\(\)/)
  assert.ok(
    host.indexOf('PortableProcessJob.Initialize();') < host.indexOf('Application.Run(new LauncherWindow(args,'),
    'the native host must enter its job before WebView2 and DSH child processes are created',
  )
  assert.match(webViewExit, /PortableProcessJob\.ExitOwnedTree/)
  assert.match(webViewExit, /job-close-requested/)
  const jobExit = host.slice(host.indexOf('private void ExitOwnedTreeForShutdown()'), host.indexOf('private bool TryForceReleaseOwnedWebViewProcesses'))
  assert.ok(jobExit.indexOf('ScheduleRequestedRestart();') < jobExit.indexOf('PortableProcessJob.ExitOwnedTree();'), 'a forced job close must schedule the detached restart before killing its host')
  assert.match(host, /日志 \/ Log:/)

  const webViewDataRoot = host.slice(host.indexOf('private string ResolveWebViewDataRoot()'), host.indexOf('private static bool IsTrustedLoopbackUrl'))
  assert.match(webViewDataRoot, /Environment\.SpecialFolder\.LocalApplicationData/)
  assert.match(webViewDataRoot, /ResolvePortableInstanceId\(\)/)
  assert.match(webViewDataRoot, /ResolvePortableLocationKey\(\)/)
  assert.doesNotMatch(webViewDataRoot, /Path\.Combine\(root, "data", "webview2"\)/)
  assert.match(host, /private string ResolvePortableLocationKey\(\)/)
  assert.match(host, /private string ResolveLauncherLogDirectory\(\)/)
  assert.match(host, /Path\.GetFullPath\(stateRoot\)/)
  assert.match(host, /Path\.Combine\(baseDirectory, "data", "logs"\)/)

  const releaseFailure = host.slice(host.indexOf('await WaitForWebViewExitAsync'), host.indexOf('allowClose = true;', host.indexOf('await WaitForWebViewExitAsync')))
  assert.doesNotMatch(releaseFailure, /shutdownRunning\s*=\s*false/)

  const externalExit = host.slice(host.indexOf('if (message.Msg == exitMessage)'), host.indexOf('if (message.Msg == restoreMessage)'))
  assert.match(externalExit, /BeginDesktopShutdown\(/)
  assert.doesNotMatch(externalExit, /Close\(\)/)

  const fullPackageUpdate = host.slice(host.indexOf('private void StartFullPackageUpdate('), host.indexOf('private async Task RestoreDesktopAfterUpdateAttemptAsync'))
  assert.match(fullPackageUpdate, /--manifest/)
  assert.match(fullPackageUpdate, /StartDetachedUpdater/)
  assert.match(fullPackageUpdate, /BeginDesktopShutdown\(\)/)
  assert.match(host, /JsonString\(check\.Item2, "fullPackageManifestUrl"\)/)
  assert.doesNotMatch(fullPackageUpdate, /DefaultManifestUrl|update-channel-stable/)

  assert.doesNotMatch(moveSmoke, /Wait-ForPortableWebViewExit/)
  assert.match(moveSmoke, /function Move-PortableDirectory/)
  assert.match(moveSmoke, /IOException/)
  assert.match(moveSmoke, /UnauthorizedAccessException/)
  assert.match(moveSmoke, /DateTime\]::UtcNow\.AddSeconds\(5\)/)
  assert.match(moveSmoke, /lifecycle failed[\s\S]+Move-PortableDirectory -Source \$Root -Destination \$MovedRoot/)
})

test('Windows workspace selection is owned by the native DSH window instead of a Node child process', async () => {
  const host = await readLauncherSource()
  const bridge = await readFile(new URL('../desktop-bridge/lib/client.js', import.meta.url), 'utf8')
  const smoke = await readFile(new URL('../scripts/smoke-windows-native-workspace-picker.mjs', import.meta.url), 'utf8')

  assert.match(bridge, /dsh-portable\/pick-directory/)
  assert.match(bridge, /dsh-portable\/pick-directory-result/)
  assert.match(host, /FolderBrowserDialog/)
  assert.match(host, /dialog\.SelectedPath = portableWorkspace/)
  assert.match(host, /ShowDialog\(this\)/)
  const picker = host.slice(host.indexOf('private void ShowWorkspaceDirectoryPicker('), host.indexOf('private System.Threading.Timer ArmOwnedDialogCancellationAutomation('))
  assert.match(picker, /bool previousTopMost = TopMost/)
  assert.match(picker, /TopMost = true/)
  assert.match(picker, /finally[\s\S]+TopMost = previousTopMost/)
  assert.match(host, /dsh-portable\/pick-directory-result/)
  assert.match(host, /BeginInvoke/)
  assert.match(host, /ArmOwnedDialogCancellationAutomation/)
  assert.match(host, /ArmOwnedDialogCancellationAutomation\(Handle, ["]workspace-picker["]\)/)
  assert.match(host, /WriteLauncherLog\(category, ["]dialog-detected/)
  assert.match(host, /GetWindowThreadProcessId/)
  assert.match(host, /PostMessage\(window, WmClose/)
  assert.match(smoke, /DSH_PORTABLE_TEST_AUTOMATION/)
  assert.doesNotMatch(smoke, /DSH_PORTABLE_TEST_HIDDEN:\s*'1'/)
  const launcherBlock = smoke.slice(smoke.lastIndexOf('launcher = spawn('), smoke.indexOf('const page = await waitForPage'))
  assert.doesNotMatch(launcherBlock, /windowsHide:\s*true/)
  assert.match(smoke, /postMessage\(\{ type: 'dsh-portable\/pick-directory'/)
  assert.match(smoke, /location\.href/)
  assert.match(smoke, /dialog-detected hwnd=\\d\+ owner=\\d\+ ownerTopMost=true/)
  assert.match(smoke, /dialog-closed result=Cancel/)
  assert.doesNotMatch(smoke, /window-probe\.ps1/)
})

test('Windows desktop uses compact native chrome without sacrificing resize or Snap Layout hit targets', async () => {
  const host = await readLauncherSource()
  assert.match(host, /FormBorderStyle\s*=\s*desktopStart\s*\?\s*FormBorderStyle\.Sizable/)
  assert.match(host, /FormBorderStyle\s*=\s*FormBorderStyle\.Sizable/)
  assert.match(host, /ShowIcon\s*=\s*true/)
  assert.match(host, /Text\s*=\s*"DeepSeek Harness";/, 'the taskbar button needs the product title even though no caption is drawn')
  const chrome = await readFile(new URL('../launcher/windows/LauncherWindow.Chrome.cs', import.meta.url), 'utf8')
  assert.match(chrome, /message\.Msg == 0x0024[\s\S]*?info\[2\] = work\.Width; info\[3\] = work\.Height;[\s\S]*?info\[4\] = work\.Left - monitor\.Left; info\[5\] = work\.Top - monitor\.Top/, 'maximizing stops at the work area instead of covering the taskbar')
  assert.match(host, /DwmwaUseImmersiveDarkMode\s*=\s*20/)
  assert.match(host, /DwmwaCaptionColor\s*=\s*35/)
  assert.match(host, /DwmwaTextColor\s*=\s*36/)
  assert.match(host, /DwmSetWindowAttribute\(Handle, DwmwaCaptionColor/)
  assert.doesNotMatch(host, /desktopTitleBar|CreateTitleBarButton|ResizeHitTest|WmNcHitTest/)
  assert.doesNotMatch(host, /Microsoft\.WindowsAppSDK|Microsoft\.UI\.Windowing/)
})

test('Windows data migration uses an owned Save dialog and never forces a package into the portable folder', async () => {
  const [host, bridge, finishedProductSmoke] = await Promise.all([
    readLauncherSource(),
    read('desktop-bridge/lib/client.js'),
    read('scripts/smoke-windows-data-export.mjs'),
  ])

  assert.match(host, /dsh-portable\/pick-data-export/)
  assert.match(host, /ShowDataPackageSaveDialog/)
  assert.match(host, /SaveFileDialog/)
  assert.match(host, /dialog\.ShowDialog\(this\)/)
  assert.match(host, /DSH_PORTABLE_DATA_EXPORT_DIRECTORY/)
  assert.match(host, /DSH-Portable-private-/)
  assert.match(bridge, /chooseDataExportPath\(kind\)/)
  assert.match(bridge, /primitives\.Modal/)
  assert.match(bridge, /privatePasswordConfirm/)
  assert.doesNotMatch(bridge, /const privateDisclosure/)
  assert.match(host, /dsh-portable\/pick-data-import/)
  assert.match(host, /ShowDataPackageOpenDialog/)
  assert.match(host, /OpenFileDialog/)
  assert.match(host, /BeginDataImport/)
  assert.match(host, /restore-data/)
  assert.match(host, /PortableProcessJob\.StartDetachedUpdater\(Application\.ExecutablePath/)
  assert.match(host, /--dsh-restart-after-pid/)
  assert.match(host, /WaitForRestartHandoff/)
  assert.match(host, /private void RestartAfterDataImport\(\)[\s\S]+StartDetachedUpdater\(Application\.ExecutablePath[\s\S]+Close\(\)/)
  const importFlow = host.slice(host.indexOf('private async void BeginDataImport('), host.indexOf('private void DisposeTrayIcon('))
  assert.match(importFlow, /catch \(Exception error\)[\s\S]+Data import failed[\s\S]+RestartAfterDataImport\(\)/)
  assert.match(finishedProductSmoke, /DSH_PORTABLE_SMOKE_EXECUTABLE/)
  assert.match(finishedProductSmoke, /finished-product smoke left an owned desktop host running/)
})

test('macOS data import restores an operable host after a failed restore', async () => {
  const host = await read('launcher/macos/DeepSeek-Herness.swift')
  const importFlow = host.slice(host.indexOf('private func importData('), host.indexOf('func userContentController('))

  assert.match(importFlow, /var backendWasStopped = false/)
  assert.match(importFlow, /backendWasStopped = true/)
  assert.match(importFlow, /catch[\s\S]+if backendWasStopped[\s\S]+scheduleNativeRelaunch\(\)[\s\S]+NSApp\.terminate/)
  assert.match(importFlow, /setAttributes\(\[\.posixPermissions: 0o600\]/)
})

test('Windows startup reveals only the full-size official DSH boot surface', async () => {
  const host = await readLauncherSource()
  assert.match(host, /FormBorderStyle\s*=\s*desktopStart\s*\?\s*FormBorderStyle\.Sizable/)
  assert.match(host, /ClientSize\s*=\s*desktopStart\s*\?\s*new Size\(1280, 820\)/)
  assert.match(host, /MinimumSize\s*=\s*desktopStart\s*\?\s*new Size\(900, 620\)/)
  assert.match(host, /RestoreDesktopWindowState\(\);[\s\S]+ApplyDesktopChrome\(\)/)
  assert.match(host, /internal sealed class DshActivityRing : Control/)
  assert.match(host, /DrawArc\(/)
  assert.match(host, /SmoothingMode\.AntiAlias/)
  assert.doesNotMatch(host, /DshProgressBar/)
  assert.doesNotMatch(host, /ProgressBarStyle\.Marquee/)
  assert.doesNotMatch(host, /private readonly ProgressBar progress;/)
  assert.match(host, /productIcon\.Visible\s*=\s*true/)
  assert.match(host, /productLabel\.Text\s*=\s*"DeepSeek Harness"/)
  assert.match(host, /activityRing\.Indeterminate\s*=\s*true/)
  assert.match(host, /WaitForWorkspaceHandoffAsync\(url, workspaceSurfaceReady\.Task\)/)
  assert.match(host, /RevealDesktopSurface\(\)/)
  assert.match(host, /dsh-first-paint-ready/)
  const navigationSetup = host.slice(host.indexOf('private async Task NavigateWorkspaceAsync'), host.indexOf('private async Task<bool> ProbeWorkspaceDomAsync'))
  const preNavigate = navigationSetup.slice(0, navigationSetup.indexOf('Navigate(url)'))
  assert.doesNotMatch(preNavigate, /launchPanel\.Visible\s*=\s*true/)
  assert.match(preNavigate, /if \(launchPanel\.Visible\) launchPanel\.BringToFront\(\)/)
  const firstPaintProbe = host.slice(host.indexOf('private async Task<string> WaitForWorkspaceHandoffAsync'), host.indexOf('private async Task<bool> ProbeWorkspaceDomAsync'))
  assert.match(host, /dsh-portable\/surface-ready/)
  assert.match(host, /dsh-portable\/boot-visible/)
  assert.doesNotMatch(host, /RevealDesktopBootSurface|NavigateToString/)
  assert.match(host, /native-loading-ready/)
  assert.match(host, /workspaceSurfaceReady\.TrySetResult\("native-bridge"\)/)
  assert.match(firstPaintProbe, /Task<string> nativeHandoff/)
  assert.match(firstPaintProbe, /nativeHandoff\.IsCompleted/)
  assert.match(firstPaintProbe, /"stable-workspace"/)
  assert.doesNotMatch(firstPaintProbe, /MutationObserver|lastMutation/)
  assert.match(firstPaintProbe, /readyPolls>=3/)
  assert.match(firstPaintProbe, /visibleControls>=2/)
  assert.match(firstPaintProbe, /document\.fonts\.status==='loaded'/)
  assert.match(firstPaintProbe, /attempt\s*<\s*560/)
  assert.doesNotMatch(navigationSetup.slice(0, navigationSetup.indexOf('Navigate(url)')), /Opacity\s*=\s*1/)
})

test('Windows staged-update preflight exits without leaving a hidden failure window', async () => {
  const source = await readLauncherSource()
  const failure = source.match(/private void HandleFailure\(int exitCode, string message\)[\s\S]*?\n        \}/u)?.[0] ?? ''
  assert.match(failure, /DSH_PORTABLE_UPDATE_PREFLIGHT/)
  assert.match(failure, /DisposeTrayIcon\(\)/)
  assert.match(failure, /Close\(\)/)
  assert.doesNotMatch(failure, /ShowFailure\(message\)[\s\S]*DSH_PORTABLE_UPDATE_PREFLIGHT/)
})

test('Windows workspace readiness survives the official Alpha token redirect without logging the token', async () => {
  const host = await readLauncherSource()
  const traySmoke = await readFile(new URL('../scripts/smoke-windows-tray-bridge.mjs', import.meta.url), 'utf8')
  assert.match(host, /private static string WorkspaceOriginPath\(string value\)/)
  assert.match(host, /location\.origin[\s\S]+location\.pathname/)
  assert.match(host, /current===expected/)
  assert.match(host, /navigation-start:" \+ SafeWorkspaceUrl\(url\)/)
  assert.doesNotMatch(host, /navigation-start:" \+ url/)
  assert.match(traySmoke, /function validateWorkspaceUrl\(value\)/)
  assert.match(traySmoke, /parsed\.hostname !== '127\.0\.0\.1'/)
  assert.match(traySmoke, /\^\[A-Za-z0-9_-\]\{32,128\}\$/)
  assert.match(traySmoke, /redactSensitive\(JSON\.stringify\(latest\)\)/)
  assert.doesNotMatch(traySmoke, /assert\.match\(launch\.url/)
})

test('Windows keeps native context menus while owning browser chrome and file downloads', async () => {
  const host = await readLauncherSource()

  assert.match(host, /AreDefaultContextMenusEnabled\s*=\s*true/)
  assert.doesNotMatch(host, /AreDefaultContextMenusEnabled\s*=\s*false/)
  assert.match(host, /AreDevToolsEnabled\s*=\s*false/)
  assert.match(host, /IsStatusBarEnabled\s*=\s*false/)
  assert.match(host, /DownloadStarting\s*\+=\s*OnDownloadStarting/)
  assert.match(host, /CoreWebView2DownloadStartingEventArgs/)
  assert.match(host, /eventArgs\.Handled\s*=\s*true/)
  assert.match(host, /SaveFileDialog/)
  assert.match(host, /eventArgs\.ResultFilePath\s*=\s*dialog\.FileName/)
  assert.doesNotMatch(host, /DownloadProgressWindow/)
  assert.match(host, /DSH_PORTABLE_DOWNLOAD_DIRECTORY/)
  assert.match(host, /DSH_PORTABLE_TEST_HIDDEN/)
  assert.match(host, /DSH_PORTABLE_TEST_WEBVIEW2_ARGUMENTS/)
  assert.match(host, /options\.AdditionalBrowserArguments\s*=\s*testBrowserArguments/)
})

test('Windows tray presents sessions and commands in one compact Codex-style native menu', async () => {
  const host = await readLauncherSource()

  assert.doesNotMatch(host, /class\s+TrayTaskFlyout\s*:\s*Form/)
  assert.doesNotMatch(host, /class\s+TraySessionRow\s*:\s*Control/)
  assert.match(host, /ContextMenuStrip\s*=\s*trayMenu/)
  assert.match(host, /trayIcon\.MouseUp\s*\+=\s*HandleTrayMouseUp/)
  assert.doesNotMatch(host, /ShowTrayTaskFlyout/)
  assert.match(host, /private void HandleTrayMouseUp[\s\S]+eventArgs\.Button\s*==\s*MouseButtons\.Left[\s\S]+RestoreFromTray\(\)/)
  assert.doesNotMatch(host, /trayMenu\.Show\(Cursor\.Position\)/)
  assert.match(host, /CreateSessionMenuItem/)
  assert.match(host, /trayState\.sessions[\s\S]+sessions\.Take\(3\)/)
  assert.match(host, /ShortcutKeyDisplayString[\s\S]+SessionHintForLocale/)
  assert.match(host, /MeasureTrayMenuWidth/)
  assert.doesNotMatch(host, /MinimumSize\s*=\s*new Size\(300,\s*0\)/)
  assert.doesNotMatch(host, /new Size\(298,\s*35\)/)
  assert.match(host, /StringInfo\.ParseCombiningCharacters/)
  assert.match(host, /const\s+int\s+limit\s*=\s*28/)
  assert.match(host, /Equals\("coding"[\s\S]*localize\("编码", "Coding"\)/)
  assert.match(host, /Equals\("plan"[\s\S]*localize\("计划", "Plan"\)/)
  assert.match(host, /Equals\("review"[\s\S]*localize\("复核", "Review"\)/)
  assert.match(host, /String\.IsNullOrEmpty\(preset\)[\s\S]*localize\("已完成", "Completed"\)/)
  assert.match(host, /Equals\("standard"[\s\S]*localize\("标准", "Standard"\)/)
  assert.match(host, /ToolStripMenuItem\s+more\s*=\s*new ToolStripMenuItem\(L\("更多",\s*"More"\)\)/)
  assert.match(host, /more\.DropDownItems\.Add\(checkUpdateItem\)/)
  assert.match(host, /more\.DropDownItems\.Add\(automaticUpdateCheckItem\)/)
  assert.match(host, /more\.DropDownItems\.Add\(closeBehaviorItem\)/)
  assert.match(host, /trayMenu\.Items\.Add\(CreateOpenItem\(\)\)[\s\S]+foreach \(TrayBridgeSession session in sessions\.Take\(3\)\)/)
  assert.match(host, /more\.DropDownItems\.Add\(CreateReportProblemItem\(\)\)/)
  assert.doesNotMatch(host, /more\.DropDownItems\.Add\(CreateOpenItem\(\)\)/)
  assert.doesNotMatch(host, /more\.DropDownItems\.Add\(closeToTrayItem\)/)
  assert.doesNotMatch(host, /more\.DropDownItems\.Add\(closeToExitItem\)/)
  assert.doesNotMatch(host, /more\.DropDownItems\.Add\(updateMenu\)/)
  assert.doesNotMatch(host, /more\.DropDownItems\.Add\(closeBehaviorMenu\)/)
  assert.match(host, /新会话|New session/)
  assert.match(host, /反馈问题|Report a problem/)
  assert.match(host, /L\("退出", "Exit"\)/)
  assert.match(host, /"restart", L\("重启", "Restart"\)/, 'the File menu offers Restart without adding a tray restart row')
  assert.match(host, /RequestDesktopRestart\(\)[\s\S]*?hasRunningSession[\s\S]*?restartAfterShutdown = true;\s*BeginDesktopShutdown\(\);/, 'a menu restart refuses while a task runs and otherwise uses the shared shutdown-then-relaunch path')
})

test('macOS GUI is a native WKWebView app rather than a Chrome app-mode launcher', async () => {
  const [host, build] = await Promise.all([
    read('launcher/macos/DeepSeek-Herness.swift'),
    read('scripts/build-macos.sh'),
  ])

  assert.match(host, /import WebKit/)
  assert.match(host, /WKWebView/)
  assert.match(host, /start", "--no-browser", "--json/)
  assert.match(host, /applicationShouldTerminateAfterLastWindowClosed/)
  assert.match(host, /stop", "--no-browser", "--json/)
  assert.match(host, /WKScriptMessageHandler/)
  assert.match(host, /__DSH_PORTABLE_NATIVE__/)
  assert.match(host, /dsh-portable\/pick-directory/)
  assert.match(host, /dsh-portable\/pick-data-export/)
  assert.match(host, /dsh-portable\/pick-data-import/)
  assert.match(host, /dsh-portable\/restart-host/)
  assert.match(host, /hasRunningSession/)
  assert.doesNotMatch(host, /Google Chrome|Microsoft Edge|--app=/)
  assert.match(build, /swiftc[\s\S]+DeepSeek-Herness\.swift/)
})

test('native desktop hosts diagnose renderer failures and recover without restarting DSH', async () => {
  const [windowsHost, windowsSmoke, macHost] = await Promise.all([
    readLauncherSource(),
    read('scripts/smoke-windows-desktop-host.ps1'),
    read('launcher/macos/DeepSeek-Herness.swift'),
  ])

  const windowsFailure = windowsHost.slice(
    windowsHost.indexOf('private void OnWebViewProcessFailed'),
    windowsHost.indexOf('private async Task NavigateWorkspaceAsync'),
  )
  assert.match(windowsFailure, /CoreWebView2ProcessFailedKind\.RenderProcessExited/)
  assert.match(windowsFailure, /CoreWebView2ProcessFailedKind\.BrowserProcessExited/)
  assert.match(windowsFailure, /CoreWebView2ProcessFailedKind\.RenderProcessUnresponsive/)
  assert.match(windowsFailure, /desktopReady[^\n]+WriteLauncherLog\(["]webview["], ["]process-failed:/)
  assert.match(windowsFailure, /RecoverWebViewAsync/)
  assert.match(windowsFailure, /MessageBoxButtons\.YesNo/)
  assert.match(windowsHost, /webview-recovery["], ["]begin/)
  assert.match(windowsHost, /webview-recovery["], ["]complete/)
  assert.match(windowsHost, /webViewRecoveryRunning/)
  assert.match(windowsHost, /ResetWebViewAfterInitializationFailure\(\)[\s\S]+InitializeWebViewAsync\(\)/)
  assert.match(windowsHost, /CoreWebView2\.Reload\(\)/)
  assert.match(windowsSmoke, /DSH_PORTABLE_TEST_WEBVIEW2_CRASH_AFTER_READY/)
  assert.match(windowsSmoke, /webview-recovery.+complete/)
  assert.match(windowsSmoke, /renderer recovery restarted the DSH backend/i)

  assert.match(macHost, /func webViewWebContentProcessDidTerminate\(_ webView: WKWebView\)/)
  assert.match(macHost, /webContentRecoveryAttempts/)
  assert.match(macHost, /webView\.reload\(\)/)
  assert.match(macHost, /writeLauncherLog\(["]webview-recovery["], ["]complete["]\)/)
})

test('CI release gate verifies native desktop ownership, lifecycle, and application identity', async () => {
  const [workflow, windowsSmoke, detachedUpdaterSmoke, traySmoke, nativeDownloadSmoke, nativeWorkspacePickerSmoke, parallelRootsSmoke, macSmoke] = await Promise.all([
    readNativeWorkflow(),
    read('scripts/smoke-windows-desktop-host.ps1'),
    read('scripts/smoke-windows-detached-updater.ps1'),
    read('scripts/smoke-windows-native-tray.ps1'),
    read('scripts/smoke-windows-native-download.mjs'),
    read('scripts/smoke-windows-native-workspace-picker.mjs'),
    read('scripts/smoke-portable-parallel-roots.mjs'),
    read('scripts/smoke-macos-desktop-host.sh'),
  ])

  assert.match(workflow, /windows-desktop-host:/)
  assert.match(workflow, /smoke-windows-desktop-move\.ps1/)
  assert.match(workflow, /smoke-windows-detached-updater\.ps1/)
  assert.match(workflow, /smoke-windows-native-tray\.ps1/)
  assert.match(workflow, /runner:\s*windows-2022/)
  assert.match(workflow, /runner:\s*windows-2025/)
  assert.match(workflow, /smoke-windows-native-download\.mjs/)
  assert.match(workflow, /smoke-windows-native-workspace-picker\.mjs/)
  for (const gate of [
    'startup transition audit',
    'native restart smoke',
    'tray bridge smoke',
    'native download smoke',
    'native workspace picker smoke',
    'native data migration smoke',
  ]) {
    assert.match(workflow, new RegExp(`if \\(\\$LASTEXITCODE -ne 0\\) \\{ throw "Windows ${gate} failed`))
  }
  assert.match(workflow, /smoke-windows-subprocess-hide\.mjs[^\n]*\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw "Windows subprocess hiding smoke failed/)
  assert.match(workflow, /smoke-portable-parallel-roots\.mjs/)
  assert.match(workflow, /smoke-windows-data-export\.mjs/)
  const dataExportSmoke = await read('scripts/smoke-windows-data-export.mjs')
  assert.match(dataExportSmoke, /item\.disabled \|\| item\.getAttribute\('aria-disabled'\) === 'true'/)
  assert.match(dataExportSmoke, /document\.elementFromPoint/)
  assert.match(dataExportSmoke, /private export completion/)
  assert.match(dataExportSmoke, /waitForValue\(client, clickButton\(\['导入数据包', 'Import data package'\]\), value => value\?\.clicked, 'data import action'\)/)
  assert.match(dataExportSmoke, /fixtureSessionId = 'session-[0-9a-f-]+'/)
  assert.match(dataExportSmoke, /Buffer\.concat\(\[zstdCompressSync\(sessionHeader, zstdOptions\), zstdCompressSync\(sessionEvents, zstdOptions\)\]\)/)
  assert.match(dataExportSmoke, /zstdDecompressSync\(await readFile\(migratedSessionFile\)\)/)
  assert.match(dataExportSmoke, /cp\(path\.join\(root, 'data', 'dsh-home', 'profiles', 'web'\), fixtureProfile/)
  assert.match(dataExportSmoke, /const currentBundles = fixtureManifest\.dsh\?\.profile\?\.bundles/)
  assert.match(dataExportSmoke, /projectKey\(fixtureLayout\.workspace\)/)
  assert.match(dataExportSmoke, /projectKey\(path\.join\(root, 'workspace'\)\)/)
  assert.match(dataExportSmoke, /version: 0/)
  assert.doesNotMatch(dataExportSmoke, /isSeeded: false/, 'v0 physical headers omit seedLength for unseeded sessions; isSeeded is a logical-only field')
  assert.match(dataExportSmoke, /licenses', 'COMPONENTS\.json'/)
  assert.match(dataExportSmoke, /const defaultPlugins = productComponents\.defaultPlugins/)
  assert.match(dataExportSmoke, /defaultPlugins\.map\(plugin => \[plugin\.package, plugin\.version\]\)/)
  assert.doesNotMatch(dataExportSmoke, /1\.2\.2/, 'the migration smoke must not pin the retired chat-manager version')
  assert.match(dataExportSmoke, /migratedPlugins\.every\(plugin => plugin\.version === plugin\.expectedVersion\)/)
  assert.match(dataExportSmoke, /const restartDeadline = Date\.now\(\) \+ 240000/)
  assert.match(
    dataExportSmoke,
    /'restart and import'\)\n\s+const initialClientExceptions = client\.exceptions\n\s+const previousWebSocketDebuggerUrl = page\.webSocketDebuggerUrl\n\s+client\.close\(\)\n\s+const importedMarker/,
    'the native migration smoke must release its DevTools connection before waiting for the restarted WebView2 host',
  )
  assert.match(dataExportSmoke, /waitForPage\(debugPort, null, 120000, previousWebSocketDebuggerUrl\)/)
  assert.match(dataExportSmoke, /imported workspace is available in the restarted DSH workspace list/)
  assert.match(dataExportSmoke, /document\.querySelectorAll\('\[role="treeitem"\]\[aria-expanded\]'\)/)
  assert.match(dataExportSmoke, /07-restored-workspace-list-failure\.png/)
  assert.match(dataExportSmoke, /07-restored-session-list-failure\.png/)
  assert.match(dataExportSmoke, /bodyText: String\(document\.body\?\.innerText \|\| ''\)/)
  assert.match(dataExportSmoke, /const title = 'Portable migration proof'/)
  assert.doesNotMatch(dataExportSmoke, /session_projcache\.json/, 'migration acceptance must not fabricate upstream derived caches')
  assert.match(dataExportSmoke, /item\.click\(\)/)
  assert.doesNotMatch(dataExportSmoke, /bridge\.postMessage\(\{ type: 'dsh-portable\/action', action: 'open-session'/)
  assert.match(dataExportSmoke, /migrated session is readable through the restarted DSH WebView/)
  assert.match(dataExportSmoke, /dsh-market\/installed/)
  assert.doesNotMatch(dataExportSmoke, /sessions', 'migration-smoke'/, 'the migration smoke must use DSH project-key session layout')
  assert.ok(
    dataExportSmoke.indexOf('private export completion') < dataExportSmoke.indexOf("'migration export action'"),
    'the real migration smoke must wait for the encrypted export modal to close before starting another export',
  )
  assert.match(workflow, /\$DownloadRoot = Join-Path \$env:RUNNER_TEMP 'dsh-native-download-host'/)
  assert.match(workflow, /smoke-windows-native-download\.mjs \(Join-Path \$DownloadRoot 'DSH-Portable'\)/)
  assert.match(workflow, /\$MigrationRoot = Join-Path \$env:RUNNER_TEMP 'dsh-native-migration-host'/)
  assert.match(workflow, /\$MigrationNode = Join-Path \$MigrationProduct 'runtime\\node\\node\.exe'/)
  assert.match(workflow, /& \$MigrationNode scripts\/smoke-windows-data-export\.mjs \$MigrationProduct \$MigrationEvidence/)
  assert.doesNotMatch(traySmoke, /[^\x00-\x7F]/, 'Windows PowerShell 5.1 smoke scripts must remain encoding-safe without a BOM')
  assert.match(traySmoke, /CaptureDirectory/)
  assert.match(traySmoke, /Bitmap\.Save/)
  assert.match(nativeDownloadSmoke, /async function waitForDocumentBody/)
  assert.match(nativeDownloadSmoke, /document\.body\s*&&\s*document\.readyState\s*!==\s*['"]loading['"]/)
  assert.ok(
    nativeDownloadSmoke.indexOf('await waitForDocumentBody') < nativeDownloadSmoke.indexOf('await triggerDownload'),
    'the real native download smoke must wait for the embedded document before injecting a download',
  )
  assert.match(nativeDownloadSmoke, /const target = document\.body/)
  assert.match(nativeDownloadSmoke, /if \(!target \|\| document\.readyState === ['"]loading['"]\) return false/)
  assert.match(nativeDownloadSmoke, /target\.appendChild\(anchor\)/)
  assert.match(nativeWorkspacePickerSmoke, /dsh-portable\/pick-directory/)
  assert.match(nativeWorkspacePickerSmoke, /DSH application origin/)
  assert.match(nativeWorkspacePickerSmoke, /dialog-detected hwnd=/)
  assert.match(nativeWorkspacePickerSmoke, /dialog-closed result=Cancel/)
  assert.match(nativeWorkspacePickerSmoke, /dsh-portable\/pick-data-export/)
  assert.match(nativeWorkspacePickerSmoke, /dsh-portable\/pick-data-import/)
  assert.match(nativeWorkspacePickerSmoke, /data-export-dialog/)
  assert.match(nativeWorkspacePickerSmoke, /data-import-dialog/)
  assert.match(nativeWorkspacePickerSmoke, /nativeDialog:\s*true/)
  assert.match(nativeWorkspacePickerSmoke, /closeBehavior[\s\S]+exit/)
  assert.match(nativeWorkspacePickerSmoke, /CloseMainWindow\(\)/)
  assert.match(nativeWorkspacePickerSmoke, /WaitForExit\(45000\)/)
  assert.match(nativeWorkspacePickerSmoke, /desktop host did not exit cleanly/i)
  assert.match(nativeWorkspacePickerSmoke, /taskkill\.exe/)
  assert.ok(
    nativeWorkspacePickerSmoke.indexOf('CloseMainWindow()') < nativeWorkspacePickerSmoke.indexOf('taskkill.exe'),
    'forced cleanup must remain a fallback after a graceful native-window close',
  )
  assert.doesNotMatch(nativeWorkspacePickerSmoke, /className\.ToString\(\) == "#32770"/)
  assert.match(parallelRootsSmoke, /Promise\.all\([\s\S]+start[\s\S]+--no-browser/)
  assert.match(parallelRootsSmoke, /notEqual\(first\.port, second\.port/)
  assert.match(parallelRootsSmoke, /firstStopped[\s\S]+secondStillRunning/)
  assert.match(parallelRootsSmoke, /finally[\s\S]+stop/)
  assert.match(detachedUpdaterSmoke, /StartDetachedUpdater/)
  assert.match(detachedUpdaterSmoke, /survived/)
  assert.match(detachedUpdaterSmoke, /-File \"\{0\}\" -Launcher \"\{1\}\" -Writer \"\{2\}\" -Sentinel \"\{3\}\"/)
  assert.match(workflow, /macos-build:/)
  assert.match(workflow, /smoke-macos-desktop-host\.sh/)
  assert.doesNotMatch(workflow, /browser ownership and Stop|windows-browser-lifecycle:|macos-browser-lifecycle:/)

  assert.match(windowsSmoke, /io\.github\.wsl043\.dsh-portable/)
  assert.match(windowsSmoke, /MainWindowHandle/)
  assert.match(windowsSmoke, /msedge\.exe|chrome\.exe/)
  assert.match(windowsSmoke, /browser\.json/)
  assert.match(windowsSmoke, /CloseMainWindow/)
  assert.match(windowsSmoke, /minimiz(?:e|ed).+tray|托盘/is)
  assert.match(windowsSmoke, /launcher-settings\.json/)
  assert.match(windowsSmoke, /window-state\.json/)
  assert.match(windowsSmoke, /SetWindowPos/)
  assert.match(windowsSmoke, /not restored after restart/)
  assert.doesNotMatch(windowsSmoke, /Stop DeepSeek-Herness\.exe/)
  assert.match(windowsSmoke, /function Get-ProductStatus/)
  assert.match(windowsSmoke, /Another portable launcher is already starting or stopping DSH/)
  assert.match(macSmoke, /DSH-Portable\.app/)
  assert.match(macSmoke, /WKWebView|WebKit/)
  assert.match(macSmoke, /CGWindowListCopyWindowInfo/)
  assert.match(macSmoke, /kCGWindowOwnerPID/)
  assert.match(macSmoke, /case "\$\(uname -m\)" in/)
  assert.match(macSmoke, /arm64\|x86_64\)/)
  assert.match(macSmoke, /\/usr\/bin\/open -n -W "\$APP" --args --skip-update-check/)
  assert.doesNotMatch(macSmoke, /"\$START" --skip-update-check/)
  assert.match(macSmoke, /pgrep -f/)
  assert.doesNotMatch(macSmoke, /DSH_PORTABLE_SKIP_UPDATE_CHECK=1 "\$START"/)
  assert.doesNotMatch(macSmoke, /System Events/)
})

test('candidate builders overlay current Portable-owned integrations after importing the official preview runtime', async () => {
  const [windows, macos, linux, staging] = await Promise.all([
    read('scripts/build-windows.ps1'), read('scripts/build-macos.sh'), read('scripts/build-linux.sh'),
    read('scripts/stage-local-integrations.mjs'),
  ])
  for (const source of [windows, macos, linux]) {
    assert.match(source, /stage-local-integrations\.mjs/)
  }
  assert.match(staging, /dsh-portable-desktop-bridge/)
  assert.match(staging, /dsh-portable-plugin-market/)
})

test('Windows startup audit accepts log-backed loader evidence and persists failures', async () => {
  const [audit, workflow] = await Promise.all([
    read('scripts/audit-windows-startup-transition.mjs'),
    readNativeWorkflow(),
  ])
  assert.match(audit, /capture-windows-native-window\.ps1/)
  assert.match(audit, /entry\.phase === 'native-loading-ready'/)
  assert.match(audit, /assert\.ok\(capturedBoot && nativeLoading/)
  assert.doesNotMatch(audit, /dsh-boot-surface-visible/)
  // Timing and stable-surface behavior are exercised by startup-handoff-evidence.test.mjs.
  assert.match(audit, /assessStartupHandoff\(\{ samples, trace: startupTrace, pid: launcher\.pid, deadline: startupDeadline \}\)/)
  assert.match(audit, /startupTimeoutSeconds/)
  assert.match(audit, /url: String\(location\.origin \|\| ''\) \+ String\(location\.pathname \|\| ''\)/)
  assert.doesNotMatch(audit, /url: location\.href/)
  assert.match(workflow, /audit-windows-startup-transition\.mjs[^\r\n]+\$FirstColdStartSeconds/)
  assert.ok(
    audit.indexOf("await writeFile(path.join(output, 'samples.json')") < audit.indexOf("assert.ok(capturedBoot && nativeLoading"),
    'startup samples must be uploaded even when the transition assertion fails',
  )
})

test('Windows startup audit can create a real existing session before checking its environment chip', async () => {
  const audit = await read('scripts/audit-windows-startup-transition.mjs')

  assert.match(audit, /DSH_PORTABLE_AUDIT_EXISTING_SESSION_PROOF/)
  assert.match(audit, /new InputEvent\('input'/)
  assert.match(audit, /existing session user message/)
  assert.match(audit, /05-environment-chip-existing-session\.png/)
})

test('macOS package smokes treat the native app as a long-lived desktop process', async () => {
  const portableSmoke = await read('scripts/smoke-portable.mjs')

  assert.match(portableSmoke, /startNativeHost/)
  assert.match(portableSmoke, /['"]\/usr\/bin\/open['"]/)
  assert.match(portableSmoke, /['"]-n['"], ['"]-W['"], app, ['"]--args['"], ['"]--skip-update-check['"]/)
  assert.match(portableSmoke, /waitForPortableStatus/)
  assert.match(portableSmoke, /LAUNCH_IN_PROGRESS/)
  assert.match(portableSmoke, /requestMacAppQuit/)
})

test('native hosts preserve only safe on-screen window placement in product data', async () => {
  const [windowsHost, macHost] = await Promise.all([
    readLauncherSource(),
    read('launcher/macos/DeepSeek-Herness.swift'),
  ])

  assert.match(windowsHost, /window-state\.json/)
  assert.match(windowsHost, /SaveDesktopWindowState/)
  assert.match(windowsHost, /RestoreDesktopWindowState/)
  assert.match(windowsHost, /RestoreBounds/)
  assert.match(windowsHost, /Screen\.AllScreens/)
  assert.match(windowsHost, /ClampRestoredBounds\(bounds,\s*workAreas,\s*MinimumSize\)/)

  assert.match(macHost, /window-state\.json/)
  assert.match(macHost, /saveWindowFrame/)
  assert.match(macHost, /restoreWindowFrame/)
  assert.match(macHost, /NSScreen\.screens/)
  assert.match(macHost, /visibleFrame\.intersection/)
  assert.match(macHost, /options:\s*\.atomic/)
})

function clampRestoredBounds(saved, workAreas, minimum) {
  let selected = workAreas[0]
  let largestIntersection = 0
  for (const area of workAreas) {
    const overlapWidth = Math.max(0, Math.min(area.x + area.width, saved.x + Math.max(0, saved.width)) - Math.max(area.x, saved.x))
    const overlapHeight = Math.max(0, Math.min(area.y + area.height, saved.y + Math.max(0, saved.height)) - Math.max(area.y, saved.y))
    const intersection = overlapWidth * overlapHeight
    if (intersection > largestIntersection) {
      selected = area
      largestIntersection = intersection
    }
  }
  const width = Math.min(Math.max(Math.max(1, saved.width), Math.max(1, minimum.width)), selected.width)
  const height = Math.min(Math.max(Math.max(1, saved.height), Math.max(1, minimum.height)), selected.height)
  return {
    x: Math.max(selected.x, Math.min(saved.x, selected.x + selected.width - width)),
    y: Math.max(selected.y, Math.min(saved.y, selected.y + selected.height - height)),
    width,
    height,
  }
}

test('Windows restore uses a pure clamp helper and targets the selected monitor before maximizing', async () => {
  const source = await read('launcher/windows/LauncherWindow.Data.cs')
  const helperStart = source.indexOf('private static Rectangle ClampRestoredBounds(')
  const restoreStart = source.indexOf('private void RestoreDesktopWindowState()')
  assert.ok(helperStart >= 0 && restoreStart > helperStart)
  const helper = source.slice(helperStart, restoreStart)
  assert.match(helper, /IList<Rectangle> workAreas, Size minimumSize/)
  assert.doesNotMatch(helper, /Screen\.|WindowState|Bounds\s*=/)
  assert.match(helper, /largestIntersection/)
  assert.match(source.slice(restoreStart), /OrderByDescending\(screen => screen\.Primary\)/)
  const restore = source.slice(restoreStart, source.indexOf('private void SaveDesktopWindowState()', restoreStart))
  assert.ok(restore.indexOf('Bounds = bounds;') < restore.indexOf('WindowState = windowStateBeforeHide;'),
    'the clamped bounds must choose the monitor before a saved maximized state is restored')
})

test('equivalent window-boundary model covers unplugged, smaller, oversized, spanning, and negative-coordinate displays', () => {
  // Boundary cases: secondary display unplugged; resolution becomes smaller;
  // window larger than the screen; saved rectangle spans two screens; and a
  // secondary monitor whose work area uses negative coordinates.
  const cases = [
    {
      name: 'secondary unplugged falls back to primary',
      saved: { x: 4000, y: 80, width: 1280, height: 820 },
      areas: [{ x: 0, y: 0, width: 1920, height: 1040 }],
      expected: { x: 640, y: 80, width: 1280, height: 820 },
    },
    {
      name: 'smaller resolution caps restored dimensions',
      saved: { x: 100, y: 100, width: 1600, height: 900 },
      areas: [{ x: 0, y: 0, width: 1280, height: 720 }],
      expected: { x: 0, y: 0, width: 1280, height: 720 },
    },
    {
      name: 'oversized window shrinks to the whole work area',
      saved: { x: 0, y: 0, width: 2560, height: 1440 },
      areas: [{ x: 0, y: 0, width: 1024, height: 768 }],
      expected: { x: 0, y: 0, width: 1024, height: 768 },
    },
    {
      name: 'cross-display bounds choose the largest intersection',
      saved: { x: 1200, y: 50, width: 2000, height: 900 },
      areas: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1280, height: 1024 }],
      expected: { x: 1920, y: 50, width: 1280, height: 900 },
    },
    {
      name: 'negative-coordinate secondary remains usable',
      saved: { x: -1200, y: 50, width: 1600, height: 900 },
      areas: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: -1280, y: 0, width: 1280, height: 1024 }],
      expected: { x: -1280, y: 50, width: 1280, height: 900 },
    },
  ]
  for (const item of cases) {
    const result = clampRestoredBounds(item.saved, item.areas, { width: 900, height: 620 })
    assert.deepEqual(result, item.expected, item.name)
    const area = item.areas.find(candidate => result.x >= candidate.x && result.y >= candidate.y
      && result.x + result.width <= candidate.x + candidate.width
      && result.y + result.height <= candidate.y + candidate.height)
    assert.ok(area, `${item.name}: restored window and draggable title bar must be fully visible`)
  }
})

test('macOS and Linux offer Restart from their menus, refusing while a task runs', async () => {
  const swift = await readFile(new URL('../launcher/macos/DeepSeek-Herness.swift', import.meta.url), 'utf8')
  assert.match(swift, /restartFromMenu[\s\S]*?hasRunningSession[\s\S]*?restartAfterShutdown = true\s*beginShutdown\(\)/)
  assert.match(swift, /action: #selector\(restartFromMenu\(_:\)\)/)
  const rust = await readFile(new URL('../launcher/linux/src/main.rs', import.meta.url), 'utf8')
  assert.match(rust, /&terminal,\s*&restart,\s*&quit/)
  assert.match(rust, /"restart" => \{[\s\S]*?HAS_RUNNING_SESSION[\s\S]*?restart_linux_host\(app\.clone\(\)\)/)
})


test('Windows Portable updates describe the retained core, with an arrow only in the core update', async () => {
  const source = await read('launcher/windows/LauncherWindow.UpdateUi.cs')
  const description = source.slice(source.indexOf('private static string UpdateDescription('),
    source.indexOf('private async Task<int> ShowUpdateChoiceOverlayAsync'))
  const product = description.slice(description.indexOf('string product'))
  assert.match(product, /L\("保留当前 DSH ", "Keep current DSH "\) \+ engineCurrent/)
  assert.match(product, /完整便携包（安装前核对内核）/)
  assert.doesNotMatch(product, /engineLatest/)
  assert.match(description, /Delivery: lightweight engine update/)
})

test('macOS WebKit shell supports HTML file picker (#299), native downloads, scoped preview iframes, updates, import ack, deferred termination, and state-root overrides', async () => {
  const host = await read('launcher/macos/DeepSeek-Herness.swift')

  // P0-01 (#299): public WKUIDelegate runOpenPanelWith without private selectors
  assert.match(host, /func webView\(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters/)
  assert.match(host, /panel\.treatsFilePackagesAsDirectories = false/)
  assert.match(host, /panel\.canChooseDirectories = parameters\.allowsDirectories/)
  assert.match(host, /panel\.canChooseFiles = !parameters\.allowsDirectories/)
  assert.match(host, /panel\.allowsMultipleSelection = parameters\.allowsMultipleSelection/)
  assert.match(host, /panel\.beginSheetModal\(for: hostWindow, completionHandler: finish\)/)
  assert.doesNotMatch(host, /_allowedFileExtensions|_acceptedFileExtensions|_acceptedMIMETypes/)

  // P0-02 & P0-03: WKDownloadDelegate lifecycle for Blob and HTTP attachment downloads
  assert.match(host, /WKDownloadDelegate/)
  assert.match(host, /navigationAction\.shouldPerformDownload/)
  assert.match(host, /decidePolicyFor navigationResponse: WKNavigationResponse/)
  assert.match(host, /value\(forHTTPHeaderField: "Content-Disposition"\)/)
  assert.match(host, /!navigationResponse\.canShowMIMEType/)
  assert.match(host, /navigationAction: WKNavigationAction, didBecome download: WKDownload/)
  assert.match(host, /navigationResponse: WKNavigationResponse, didBecome download: WKDownload/)
  assert.match(host, /func download\(_ download: WKDownload, decideDestinationUsing response: URLResponse/)
  assert.match(host, /replaceItemAt\(target\.destination, withItemAt: staging\)/)
  assert.match(host, /func download\(_ download: WKDownload, didFailWithError error: Error/)

  // P1-01: Scoped subframe navigation allows preview iframes without weakening main-frame checks
  assert.match(host, /let isMainFrame = navigationAction\.targetFrame\?\.isMainFrame \?\? true/)
  assert.match(host, /target\.absoluteString == "about:srcdoc"/)

  // P0-04 & P0-05/P1-09: openUpdate implemented; tray/notifications honestly advertised as false
  assert.match(host, /openUpdate: true/)
  assert.match(host, /closeToTray: false, taskNotifications: false/)
  assert.match(host, /case "dsh-portable\/open-update":/)
  assert.match(host, /isTrustedProductManifestUrl/)
  assert.match(host, /isTrustedEngineManifestUrl/)
  assert.match(host, /pendingUpdateManifestUrl/)

  // P0-06: Data import replies with ok/error instead of silently dropping rejections
  assert.match(host, /private func postDataImportReply\(/)
  assert.match(host, /postDataImportReply\(requestID: requestID, ok: false/)
  assert.match(host, /postDataImportReply\(requestID: requestID, ok: true\)/)

  // P1-04: AppKit terminateLater contract replies via reply(toApplicationShouldTerminate:)
  assert.match(host, /pendingApplicationTermination = true/)
  assert.match(host, /NSApp\.reply\(toApplicationShouldTerminate: true\)/)
  assert.match(host, /NSApp\.reply\(toApplicationShouldTerminate: false\)/)

  // P1-11: Single effectiveBaseStateRoot source of truth honoring DSH_PORTABLE_STATE_ROOT
  assert.match(host, /private var effectiveBaseStateRoot: URL/)
  assert.match(host, /effectiveBaseStateRoot\.appendingPathComponent\("data"\)/)
})

test('Windows shell defers download SaveFileDialog and guards data import lifecycle cleanly', async () => {
  const host = await readLauncherSource()

  // P1-05: SaveFileDialog runs outside WebView2 callback via GetDeferral + BeginInvoke
  const downloadHandler = host.slice(host.indexOf('private void OnDownloadStarting('), host.indexOf('private void TrackDownloadOperation('))
  assert.match(downloadHandler, /CoreWebView2Deferral deferral = eventArgs\.GetDeferral\(\);/)
  assert.match(downloadHandler, /BeginInvoke\(\(MethodInvoker\)delegate/)
  assert.match(downloadHandler, /finally[\s\S]+deferral\.Complete\(\);/)

  // P0-06, P1-06, P1-07: Data import checks running sessions, replies, and resets operationRunning on stop failure
  const importFlow = host.slice(host.indexOf('private void PostDataImportReply('), host.indexOf('private void RestartAfterDataImport('))
  assert.match(importFlow, /trayState != null && trayState\.hasRunningSession/)
  assert.match(importFlow, /PostDataImportReply\(requestId, false,/)
  assert.match(importFlow, /PostDataImportReply\(requestId, true\)/)
  assert.match(importFlow, /if \(stopped\.Item1 != 0\)[\s\S]+shutdownRunning = false;[\s\S]+operationRunning = false;[\s\S]+HideDesktopOperation\(\);[\s\S]+RefreshDesktopCommands\(\);/)

  // P0-05/P1-09: Windows advertises closeToTray and taskNotifications
  assert.match(host, /closeToTray:true,taskNotifications:true/)
})
