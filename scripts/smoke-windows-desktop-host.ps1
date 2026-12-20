[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Root
)

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath($Root)
$StartExe = Join-Path $Root 'DeepSeek-Herness.exe'
$PortableNode = Join-Path $Root 'runtime\node\node.exe'
$RuntimeEntry = Join-Path $Root 'launcher\runtime-entry.mjs'
$PortableCli = Join-Path $Root 'launcher\portable-cli.mjs'
$BrowserState = Join-Path $Root 'data\runtime\browser.json'
$ProcessState = Join-Path $Root 'data\runtime\process.json'
$RuntimeCapsule = Join-Path $Root 'runtime-capsule.json'
$WorkspaceMarker = Join-Path $Root 'workspace\desktop-host-smoke.txt'
$HomeMarker = Join-Path $Root 'data\dsh-home\desktop-host-smoke.txt'
$LauncherSettings = Join-Path $Root 'data\launcher-settings.json'
$LauncherLog = Join-Path $Root 'data\logs\launcher.log'
$LauncherLogOffset = if (Test-Path -LiteralPath $LauncherLog) { (Get-Item -LiteralPath $LauncherLog).Length } else { 0L }

foreach ($File in @(
    $StartExe,
    $PortableNode,
    $RuntimeEntry,
    $PortableCli,
    (Join-Path $Root 'Microsoft.Web.WebView2.Core.dll'),
    (Join-Path $Root 'Microsoft.Web.WebView2.WinForms.dll'),
    (Join-Path $Root 'WebView2Loader.dll')
)) {
    if (-not (Test-Path -LiteralPath $File)) { throw "Portable file is missing: $File" }
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WindowAppIdentity {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hwnd, int command);

    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam);

    [DllImport("shell32.dll", PreserveSig = true)]
    private static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IntPtr propertyStore);

    [DllImport("ole32.dll", EntryPoint = "PropVariantClear")]
    private static extern int PropVariantClear(IntPtr value);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetValueDelegate(IntPtr self, IntPtr key, IntPtr value);

    public static string GetAppUserModelId(IntPtr hwnd) {
        Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
        IntPtr store;
        int result = SHGetPropertyStoreForWindow(hwnd, ref iid, out store);
        if (result != 0) Marshal.ThrowExceptionForHR(result);
        IntPtr key = Marshal.AllocCoTaskMem(20);
        IntPtr value = Marshal.AllocCoTaskMem(24);
        byte[] formatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3").ToByteArray();
        Marshal.Copy(formatId, 0, key, 16);
        Marshal.WriteInt32(key, 16, 5);
        for (int index = 0; index < 24; index++) Marshal.WriteByte(value, index, 0);
        try {
            IntPtr vtable = Marshal.ReadIntPtr(store);
            IntPtr method = Marshal.ReadIntPtr(vtable, 5 * IntPtr.Size);
            GetValueDelegate getValue = (GetValueDelegate)Marshal.GetDelegateForFunctionPointer(method, typeof(GetValueDelegate));
            result = getValue(store, key, value);
            if (result != 0) Marshal.ThrowExceptionForHR(result);
            IntPtr text = Marshal.ReadIntPtr(value, 8);
            return text == IntPtr.Zero ? "" : Marshal.PtrToStringUni(text);
        } finally {
            PropVariantClear(value);
            Marshal.FreeCoTaskMem(value);
            Marshal.FreeCoTaskMem(key);
            Marshal.Release(store);
        }
    }
}
'@

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $WorkspaceMarker), (Split-Path -Parent $HomeMarker) | Out-Null
[System.IO.File]::WriteAllText($LauncherSettings, '{"schemaVersion":1,"closeBehavior":"tray"}', [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText($WorkspaceMarker, 'workspace survives native host shutdown', [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText($HomeMarker, 'home survives native host shutdown', [System.Text.UTF8Encoding]::new($false))
$WorkspaceDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath $WorkspaceMarker).Hash
$HomeDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath $HomeMarker).Hash
$Process = $null
$StopProcess = $null
$RestoreProcess = $null
$ExplicitExitClock = $null
$CloseToExitClock = $null

function Get-LauncherLogSinceStart {
    if (-not (Test-Path -LiteralPath $LauncherLog)) { return '' }

    $Stream = [System.IO.File]::Open($LauncherLog, 'Open', 'Read', 'ReadWrite')
    try {
        if ($Stream.Length -le $LauncherLogOffset) { return '' }
        [void]$Stream.Seek($LauncherLogOffset, [System.IO.SeekOrigin]::Begin)
        $Reader = [System.IO.StreamReader]::new($Stream, [System.Text.Encoding]::UTF8, $true, 1024, $true)
        try { return $Reader.ReadToEnd() } finally { $Reader.Dispose() }
    } finally {
        $Stream.Dispose()
    }
}

function Get-NativeExitFailureDetails {
    # Preserve bounded evidence in the CI failure before finally cleans up
    # the test processes. A timeout alone cannot identify which stage failed.
    try {
        $ExitLog = Get-LauncherLogSinceStart
        if ($ExitLog.Length -gt 12000) { $ExitLog = $ExitLog.Substring($ExitLog.Length - 12000) }
    } catch { $ExitLog = "Launcher log unavailable: $($_.Exception.Message)" }
    $RecordedHost = '(missing)'
    $HostPidFile = Join-Path $Root 'data\runtime\desktop-host.pid'
    try {
        if (Test-Path -LiteralPath $HostPidFile) { $RecordedHost = ([IO.File]::ReadAllText($HostPidFile)).Trim() }
    } catch { $RecordedHost = '(unreadable)' }
    return "nativeHostPid=$($Process.Id); stopHelperPid=$($StopProcess.Id); recordedHostPid=$RecordedHost`n$ExitLog"
}

function Get-ProductStatus {
    param(
        [int]$TimeoutSeconds = 15,
        [switch]$WaitForRunning
    )

    $Deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        # The native host deliberately keeps launcher.lock until its graceful
        # shutdown has completely committed. Treat that short overlap as a
        # transient state instead of turning it into a false lifecycle failure.
        $PreviousErrorActionPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $Lines = @(& $PortableNode $RuntimeEntry 'portable-cli.mjs' status --json 2>&1 | ForEach-Object { [string]$_ })
            $ExitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $PreviousErrorActionPreference
        }
        $Raw = ($Lines -join [Environment]::NewLine).Trim()
        if ($ExitCode -eq 0) {
            $ParsedStatus = ($Raw | ConvertFrom-Json).status
            if ($WaitForRunning -and $ParsedStatus -eq 'starting' -and [DateTime]::UtcNow -lt $Deadline) {
                Start-Sleep -Milliseconds 250
                continue
            }
            return [pscustomobject]@{
                ExitCode = 0
                Raw = $Raw
                Status = $ParsedStatus
            }
        }
        if ($Raw -notmatch 'Another portable launcher is already starting or stopping DSH|"code":"LAUNCH_IN_PROGRESS"' -or [DateTime]::UtcNow -ge $Deadline) {
            return [pscustomobject]@{ ExitCode = $ExitCode; Raw = $Raw; Status = '' }
        }
        Start-Sleep -Milliseconds 100
    } while ($true)
}

try {
    $ColdStartClock = [System.Diagnostics.Stopwatch]::StartNew()
    $StartInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $StartInfo.FileName = $StartExe
    $StartInfo.WorkingDirectory = $Root
    $StartInfo.UseShellExecute = $false
    $StartInfo.EnvironmentVariables['DSH_PORTABLE_SKIP_UPDATE_CHECK'] = '1'
    $StartInfo.EnvironmentVariables['DSH_PORTABLE_STARTUP_HOLD_MS'] = '1200'
    $StartInfo.EnvironmentVariables['DSH_PORTABLE_TEST_AUTOMATION'] = '1'
    $StartInfo.EnvironmentVariables['DSH_PORTABLE_TEST_WEBVIEW2_CRASH_AFTER_READY'] = '1'
    $Process = [System.Diagnostics.Process]::Start($StartInfo)

    $StartupDeadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 50
        $Process.Refresh()
        if ($Process.HasExited) { throw "DeepSeek-Herness.exe exited during the native loading view: $($Process.ExitCode)" }
    } while ($Process.MainWindowHandle -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $StartupDeadline)
    if ($Process.MainWindowHandle -eq [IntPtr]::Zero) { throw 'The native loading window did not appear.' }
    $StartupRect = [WindowAppIdentity+Rect]::new()
    if (-not [WindowAppIdentity]::GetWindowRect($Process.MainWindowHandle, [ref]$StartupRect)) { throw 'Could not measure the native desktop window.' }
    $StartupWidth = $StartupRect.Right - $StartupRect.Left
    $StartupHeight = $StartupRect.Bottom - $StartupRect.Top
    if ($StartupWidth -lt 900 -or $StartupHeight -lt 620) {
        throw "The desktop must keep one stable native frame while DSH loads: ${StartupWidth}x${StartupHeight}"
    }

    $Deadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
        Start-Sleep -Milliseconds 250
        $Process.Refresh()
        if ($Process.HasExited) { throw "DeepSeek-Herness.exe exited before its desktop window appeared: $($Process.ExitCode)" }
        $DesktopRect = [WindowAppIdentity+Rect]::new()
        $DesktopWidth = 0
        if ($Process.MainWindowHandle -ne [IntPtr]::Zero -and [WindowAppIdentity]::GetWindowRect($Process.MainWindowHandle, [ref]$DesktopRect)) {
            $DesktopWidth = $DesktopRect.Right - $DesktopRect.Left
        }
        $LaunchLock = Join-Path $Root 'data\runtime\launcher.lock'
        $EmbeddedRenderers = @(
            Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -match '(?i)--embedded-browser-webview=1' -and $_.CommandLine -match '(?i)--webview-exe-name=DeepSeek-Herness\.exe' }
        )
        $FirstPaintReady = (Get-LauncherLogSinceStart) -match 'dsh-first-paint-ready'
    } while (($Process.MainWindowHandle -eq [IntPtr]::Zero -or $DesktopWidth -lt 900 -or $EmbeddedRenderers.Count -eq 0 -or -not $FirstPaintReady -or (Test-Path -LiteralPath $LaunchLock) -or ((Test-Path -LiteralPath $RuntimeCapsule) -and -not (Test-Path -LiteralPath $ProcessState))) -and [DateTime]::UtcNow -lt $Deadline)

    $Status = Get-ProductStatus -WaitForRunning

    if ($Process.MainWindowHandle -eq [IntPtr]::Zero) { throw 'DeepSeek-Herness.exe did not create a native top-level window.' }
    if ($Status.Status -ne 'running') {
        $ErrorLog = Join-Path $Root 'data\logs\portable-errors.jsonl'
        $StartupErrors = if (Test-Path -LiteralPath $ErrorLog) { (Get-Content -LiteralPath $ErrorLog -Tail 3) -join "`n" } else { 'No structured startup error was recorded.' }
        throw "DeepSeek Harness did not become ready behind the desktop host at $Root.`n$($Status.Raw)`n$StartupErrors"
    }
    # The caption is not drawn, but the title names the taskbar button; an empty one leaves it without a label.
    if ($Process.MainWindowTitle -ne 'DeepSeek Harness') { throw "The taskbar button needs the product title, got: '$($Process.MainWindowTitle)'" }

    # Maximizing must stop at the work area: an outer frame that spills past it covers the taskbar. The window is
    # hidden and parked off screen here, so ask the window what it would maximize to instead of maximizing it.
    Add-Type -AssemblyName System.Windows.Forms
    $Info = [int[]]::new(10)
    $InfoHandle = [System.Runtime.InteropServices.GCHandle]::Alloc($Info, 'Pinned')
    try { [void][WindowAppIdentity]::SendMessage($Process.MainWindowHandle, 0x0024, [IntPtr]::Zero, $InfoHandle.AddrOfPinnedObject()) }
    finally { $InfoHandle.Free() }
    $Screen = [System.Windows.Forms.Screen]::FromHandle($Process.MainWindowHandle)
    $WorkArea = $Screen.WorkingArea
    $Monitor = $Screen.Bounds
    # MINMAXINFO: [2],[3] = ptMaxSize, [4],[5] = ptMaxPosition (position is relative to the monitor).
    if ($Info[2] -ne $WorkArea.Width -or $Info[3] -ne $WorkArea.Height -or $Info[4] -ne $WorkArea.Left - $Monitor.Left -or $Info[5] -ne $WorkArea.Top - $Monitor.Top) {
        throw "Maximizing would not stop at the work area (size $($Info[2])x$($Info[3]) position $($Info[4]),$($Info[5]); work area $($WorkArea.Left),$($WorkArea.Top) $($WorkArea.Width)x$($WorkArea.Height))"
    }

    $AppId = [WindowAppIdentity]::GetAppUserModelId($Process.MainWindowHandle)
    if ($AppId -ne 'io.github.wsl043.dsh-portable') { throw "Unexpected AppUserModelID: $AppId" }
    if (Test-Path -LiteralPath $BrowserState) { throw 'Native desktop startup created legacy browser.json ownership state.' }

    $AppModeBrowsers = @(
        Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe' OR Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match '(?i)--app=' -or $_.CommandLine -match [regex]::Escape((Join-Path $Root 'data\browser')) }
    )
    if ($AppModeBrowsers.Count -ne 0) {
        throw "Native desktop startup launched an Edge/Chrome app-mode window: $($AppModeBrowsers.ProcessId -join ', ')"
    }
    if ($EmbeddedRenderers.Count -eq 0) { throw 'The native window did not initialize its embedded WebView2 renderer.' }
    $ColdStartClock.Stop()

    $BackendPidBeforeRecovery = (Get-Content -Raw -LiteralPath $ProcessState | ConvertFrom-Json).pid
    $RecoveryDeadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 100
        $Process.Refresh()
        if ($Process.HasExited) { throw "Desktop host exited during renderer recovery: $($Process.ExitCode)" }
        $RecoveryLog = Get-LauncherLogSinceStart
    } while ($RecoveryLog -notmatch 'webview-recovery\] complete mode=reload reason=renderer-process-exited' -and [DateTime]::UtcNow -lt $RecoveryDeadline)
    if ($RecoveryLog -notmatch 'webview-recovery\] complete mode=reload reason=renderer-process-exited') {
        throw "The native desktop did not recover its crashed WebView2 renderer:`n$RecoveryLog"
    }
    $BackendPidAfterRecovery = (Get-Content -Raw -LiteralPath $ProcessState | ConvertFrom-Json).pid
    if ($BackendPidAfterRecovery -ne $BackendPidBeforeRecovery) {
        throw "WebView2 renderer recovery restarted the DSH backend ($BackendPidBeforeRecovery -> $BackendPidAfterRecovery)."
    }
    if ((Get-ProductStatus).Status -ne 'running') { throw 'WebView2 renderer recovery stopped the DSH backend.' }
    $StartInfo.EnvironmentVariables.Remove('DSH_PORTABLE_TEST_WEBVIEW2_CRASH_AFTER_READY')

    # Resize through Win32 without desktop input. Closing to the tray must save
    # these bounds so a later native-host process can restore them.
    $PersistedWidth = 960
    $PersistedHeight = 680
    if (-not [WindowAppIdentity]::SetWindowPos(
        $Process.MainWindowHandle,
        [IntPtr]::Zero,
        $DesktopRect.Left,
        $DesktopRect.Top,
        $PersistedWidth,
        $PersistedHeight,
        0x0014
    )) { throw 'Could not set deterministic desktop bounds for the persistence check.' }
    $BoundsDeadline = [DateTime]::UtcNow.AddSeconds(5)
    $StableBounds = 0
    do {
        Start-Sleep -Milliseconds 100
        $Process.Refresh()
        $Observed = New-Object WindowAppIdentity+RECT
        if ($Process.MainWindowHandle -ne [IntPtr]::Zero -and [WindowAppIdentity]::GetWindowRect($Process.MainWindowHandle, [ref]$Observed) `
            -and ($Observed.Right - $Observed.Left) -eq $PersistedWidth `
            -and ($Observed.Bottom - $Observed.Top) -eq $PersistedHeight) {
            $StableBounds += 1
        } else {
            $StableBounds = 0
        }
    } while ($StableBounds -lt 3 -and [DateTime]::UtcNow -lt $BoundsDeadline)
    if ($StableBounds -lt 3) { throw 'The native window did not retain the requested persistence-test bounds.' }

    # Default close behavior is minimized to tray: closing the window must keep
    # the native host and running task alive until the user explicitly exits.
    $DesktopHandle = $Process.MainWindowHandle
    if (-not $Process.CloseMainWindow()) { throw 'CloseMainWindow could not request the default tray close.' }
    $TrayCloseDeadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 100
        $Process.Refresh()
    } while (-not $Process.HasExited -and [WindowAppIdentity]::IsWindowVisible($DesktopHandle) -and [DateTime]::UtcNow -lt $TrayCloseDeadline)
    if ($Process.HasExited) { throw 'Default window close exited instead of minimizing to tray.' }
    if ([WindowAppIdentity]::IsWindowVisible($DesktopHandle)) { throw 'Default window close left the desktop window visible.' }
    $WindowStateFile = Join-Path $Root 'data\window-state.json'
    if (-not (Test-Path -LiteralPath $WindowStateFile)) { throw 'Closing to the tray did not persist native window state.' }
    $SavedWindowState = Get-Content -Raw -LiteralPath $WindowStateFile | ConvertFrom-Json
    if ($SavedWindowState.width -ne $PersistedWidth -or $SavedWindowState.height -ne $PersistedHeight) {
        throw "Persisted native bounds were $($SavedWindowState.width)x$($SavedWindowState.height), expected ${PersistedWidth}x${PersistedHeight}."
    }
    $StillRunning = Get-ProductStatus
    if ($StillRunning.Status -ne 'running') { throw 'Minimizing to tray stopped the DSH backend.' }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $WorkspaceMarker).Hash -ne $WorkspaceDigest) { throw 'Workspace data changed during native host shutdown.' }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $HomeMarker).Hash -ne $HomeDigest) { throw 'DSH_HOME data changed during native host shutdown.' }

    # Starting the same executable again restores the existing tray instance;
    # it must not create a second long-running desktop host.
    $RestoreProcess = [System.Diagnostics.Process]::Start($StartInfo)
    if (-not $RestoreProcess.WaitForExit(15000)) { throw 'Second launch did not hand off to the existing tray instance.' }
    if ($RestoreProcess.ExitCode -ne 0) { throw "Second launch failed to restore the tray instance: $($RestoreProcess.ExitCode)" }
    $RestoreDeadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 100
        $Process.Refresh()
        $RestoredHandle = $Process.MainWindowHandle
    } while (($RestoredHandle -eq [IntPtr]::Zero -or -not [WindowAppIdentity]::IsWindowVisible($RestoredHandle)) -and [DateTime]::UtcNow -lt $RestoreDeadline)
    if ($RestoredHandle -eq [IntPtr]::Zero -or -not [WindowAppIdentity]::IsWindowVisible($RestoredHandle)) { throw 'Second launch did not restore the existing desktop window.' }
    $OwnedHosts = @(
        Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek-Herness.exe'" -ErrorAction SilentlyContinue |
            Where-Object { [System.IO.Path]::GetFullPath($_.ExecutablePath) -eq $StartExe }
    )
    if ($OwnedHosts.Count -ne 1) { throw "Second launch left $($OwnedHosts.Count) owned desktop hosts running." }
    if (-not $Process.CloseMainWindow()) { throw 'Restored window could not return to the tray.' }
    $TrayCloseDeadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 100
        $Process.Refresh()
    } while (-not $Process.HasExited -and [WindowAppIdentity]::IsWindowVisible($RestoredHandle) -and [DateTime]::UtcNow -lt $TrayCloseDeadline)
    if ($Process.HasExited) { throw 'Restored window close exited instead of minimizing to tray.' }
    if ([WindowAppIdentity]::IsWindowVisible($RestoredHandle)) { throw 'Restored window remained visible after closing to tray.' }

    # The same executable owns explicit exit; there is no redundant Stop EXE.
    $StopStartInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $StopStartInfo.FileName = $StartExe
    $StopStartInfo.Arguments = 'stop --no-browser --json'
    $StopStartInfo.WorkingDirectory = $Root
    $StopStartInfo.UseShellExecute = $false
    $ExplicitExitClock = [System.Diagnostics.Stopwatch]::StartNew()
    $StopProcess = [System.Diagnostics.Process]::Start($StopStartInfo)
    if (-not $StopProcess.WaitForExit(60000)) {
        throw "Explicit exit command did not finish within 60 seconds.`n$(Get-NativeExitFailureDetails)"
    }
    if ($StopProcess.ExitCode -ne 0) {
        throw "Explicit exit command failed with exit code $($StopProcess.ExitCode).`n$(Get-NativeExitFailureDetails)"
    }
    if (-not $Process.WaitForExit(45000)) {
        throw "Explicit exit left the native desktop host running; stop helper exited with code $($StopProcess.ExitCode).`n$(Get-NativeExitFailureDetails)"
    }
    $StoppedByLauncher = (Get-ProductStatus).Status
    if ($StoppedByLauncher -ne 'stopped') { throw 'Explicit exit left the DSH backend running.' }
    $ExplicitExitClock.Stop()

    # The persisted setting can opt into close-to-exit without changing system settings.
    [System.IO.File]::WriteAllText($LauncherSettings, '{"schemaVersion":1,"closeBehavior":"exit"}', [System.Text.UTF8Encoding]::new($false))
    $ExitStartedAt = [DateTime]::UtcNow
    $ExitDeadline = $ExitStartedAt.AddSeconds(90)
    $Process = [System.Diagnostics.Process]::Start($StartInfo)
    $ExitTraceFile = Join-Path $Root 'data\logs\startup-latest.jsonl'
    $ExitNativeReady = $false
    do {
        Start-Sleep -Milliseconds 250
        $Process.Refresh()
        if ($Process.HasExited) { throw "Close-to-exit host ended before becoming ready: $($Process.ExitCode)" }
        $RemainingSeconds = [Math]::Max(1, [Math]::Min(15, [Math]::Floor(($ExitDeadline - [DateTime]::UtcNow).TotalSeconds)))
        $ExitReady = (Get-ProductStatus -TimeoutSeconds $RemainingSeconds).Status
        # A backend and loading HWND do not prove this generation revealed its WebView.
        $ExitTrace = @()
        if (Test-Path -LiteralPath $ExitTraceFile) {
            $ExitTrace = @(Get-Content -LiteralPath $ExitTraceFile | ForEach-Object {
                try { $_ | ConvertFrom-Json -ErrorAction Stop } catch { } # An appended last line may still be incomplete.
            } | Where-Object { $_.pid -eq $Process.Id -and [DateTime]$_.timestamp -ge $ExitStartedAt })
        }
        $ExitNativeReveal = $ExitTrace | Where-Object { $_.component -eq 'native-host' -and $_.phase -eq 'interactive-ready' } | Select-Object -Last 1
        $ExitNativeReady = $null -ne $ExitNativeReveal -and @($ExitTrace | Where-Object {
            $_.phase -eq 'surface-ready-message' -and $_.startupId -eq $ExitNativeReveal.startupId
        }).Count -gt 0
        $ExitRect = [WindowAppIdentity+Rect]::new()
        $ExitWidth = 0
        if ($Process.MainWindowHandle -ne [IntPtr]::Zero -and [WindowAppIdentity]::GetWindowRect($Process.MainWindowHandle, [ref]$ExitRect)) {
            $ExitWidth = $ExitRect.Right - $ExitRect.Left
        }
    } while (($Process.MainWindowHandle -eq [IntPtr]::Zero -or $ExitWidth -lt 900 -or $ExitReady -ne 'running' -or -not $ExitNativeReady) -and [DateTime]::UtcNow -lt $ExitDeadline)
    if ([DateTime]::UtcNow -ge $ExitDeadline -or $Process.MainWindowHandle -eq [IntPtr]::Zero -or $ExitWidth -lt 900 -or $ExitReady -ne 'running' -or -not $ExitNativeReady) {
        throw "Close-to-exit host PID $($Process.Id) did not reach its native first paint and surface-ready within 90 seconds (status=$ExitReady; nativeReady=$ExitNativeReady)."
    }
    $RestoredStateRect = [WindowAppIdentity+Rect]::new()
    if (-not [WindowAppIdentity]::GetWindowRect($Process.MainWindowHandle, [ref]$RestoredStateRect)) {
        throw 'Could not read the restored native window bounds.'
    }
    $RestoredStateWidth = $RestoredStateRect.Right - $RestoredStateRect.Left
    $RestoredStateHeight = $RestoredStateRect.Bottom - $RestoredStateRect.Top
    if ([Math]::Abs($RestoredStateWidth - $PersistedWidth) -gt 4 -or [Math]::Abs($RestoredStateHeight - $PersistedHeight) -gt 4) {
        throw "Native window bounds were not restored after restart: ${RestoredStateWidth}x${RestoredStateHeight}."
    }
    $CloseToExitClock = [System.Diagnostics.Stopwatch]::StartNew()
    if (-not $Process.CloseMainWindow()) { throw 'Close-to-exit could not request a native close.' }
    if (-not $Process.WaitForExit(45000)) { throw 'Close-to-exit setting left the host running.' }
    if ((Get-ProductStatus).Status -ne 'stopped') { throw 'Close-to-exit setting left the backend running.' }
    $CloseToExitClock.Stop()

    if (Test-Path -LiteralPath $LauncherLog) {
        $Stream = [System.IO.FileStream]::new($LauncherLog, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
        try {
            [void]$Stream.Seek([Math]::Min($LauncherLogOffset, $Stream.Length), [System.IO.SeekOrigin]::Begin)
            $Reader = [System.IO.StreamReader]::new($Stream, [System.Text.Encoding]::UTF8, $true, 4096, $true)
            try { $LifecycleLog = $Reader.ReadToEnd() } finally { $Reader.Dispose() }
        } finally { $Stream.Dispose() }
        if ($LifecycleLog -match 'watchdog-fired|taskkill exit=|verified-owned-browser-force-requested|job-close-requested|kill-requested pid=') {
            throw "Native desktop shutdown used forced WebView2 termination:`n$LifecycleLog"
        }
        if ($LifecycleLog -notmatch 'controller-close-requested' -or $LifecycleLog -notmatch 'browser-process-exited|process-tree-empty-without-event') {
            throw "Native desktop shutdown did not prove WebView2 resource release:`n$LifecycleLog"
        }
    } else {
        throw 'Native desktop shutdown did not write launcher lifecycle evidence.'
    }

    [pscustomobject]@{
        Root = $Root
        AppUserModelID = $AppId
        MainWindowHandle = $Process.MainWindowHandle
        EmbeddedWebView2Processes = $EmbeddedRenderers.Count
        ColdStartSeconds = [Math]::Round($ColdStartClock.Elapsed.TotalSeconds, 3)
        ExplicitExitSeconds = [Math]::Round($ExplicitExitClock.Elapsed.TotalSeconds, 3)
        CloseToExitSeconds = [Math]::Round($CloseToExitClock.Elapsed.TotalSeconds, 3)
        Status = 'passed'
    }
} catch {
    $LifecycleFailure = $_
    try {
        # Capture before stop removes process state. Use the existing redacted
        # exporter; never upload credentials or the entire user profile.
        $FailureReport = Join-Path $Root 'data\native-lifecycle-support.json'
        & $PortableNode $RuntimeEntry 'portable-cli.mjs' support-report --output $FailureReport --json *> $null
        if ($LASTEXITCODE -ne 0) { Write-Warning 'Native lifecycle support export failed.' }
    } catch {
        Write-Warning 'Native lifecycle support export could not complete.'
    }
    throw $LifecycleFailure
} finally {
    $PreviousErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'SilentlyContinue'
        & $PortableNode $RuntimeEntry 'portable-cli.mjs' stop --no-browser --json *> $null
        if ($Process -and -not $Process.HasExited) { & taskkill.exe /PID $Process.Id /T /F *> $null }
        if ($StopProcess -and -not $StopProcess.HasExited) { & taskkill.exe /PID $StopProcess.Id /T /F *> $null }
        if ($RestoreProcess -and -not $RestoreProcess.HasExited) { & taskkill.exe /PID $RestoreProcess.Id /T /F *> $null }
    } finally {
        $ErrorActionPreference = $PreviousErrorActionPreference
    }
}
