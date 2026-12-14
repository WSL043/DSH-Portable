// Pure portable Windows entry: launch, supervise, own dsh://, and apply updates.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
[assembly: System.Reflection.AssemblyTitle("DeepSeek Harness Portable")]
[assembly: System.Reflection.AssemblyProduct("DSH-Portable official-payload")]

internal static class PortableLauncher {
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Regex VersionPattern = new Regex(@"^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?$", RegexOptions.CultureInvariant);
    private static readonly Regex UpdatedName = new Regex(@"^deepseek-harness-(\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?)-win-x64\.exe$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private const string ProtocolRoot = @"Software\Classes\dsh";
    private const string ProtocolKey = ProtocolRoot + @"\shell\open\command";
    private static RegistrySnapshot ProtocolBefore;
    private static string Root, AppRoot, BaseDataRoot, DataRoot, LauncherData, ActiveEnvironment = "default";
    private static LauncherSettings.Snapshot ActiveSettings = new LauncherSettings.Snapshot();

    // Chinese UI on Chinese Windows, English elsewhere; diagnostics stay in English.
    private static readonly bool Chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
    private static string T(string zh, string en) { return Chinese ? zh : en; }

    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();

    [STAThread]
    private static int Main(string[] args) {
        // Without this, Windows bitmap-stretches the dialogs on scaled displays and the text turns blurry.
        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try {
            string updateVersion;
            if (TryUpdatedVersion(Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName), args, out updateVersion))
                return ApplyUpdatedCopy(updateVersion);
            return Run(args);
        } catch (Exception error) {
            try { Log("fatal: " + SafeMessage(error.Message)); } catch { }
            MessageBox.Show(error.Message + "\r\n\r\n" + T("便携启动失败。", "Portable could not start."), "DeepSeek Harness Portable", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static int ApplyUpdatedCopy(string version) {
        // This mode intentionally writes only through the root-owned update engine.
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string selfPath = Process.GetCurrentProcess().MainModule.FileName;
        string pending = Path.GetDirectoryName(selfPath);
        if (!String.Equals(Path.GetFileName(pending), "pending", StringComparison.OrdinalIgnoreCase)) throw new IOException("Updated launcher is not under the updater pending directory.");
        string cache = Directory.GetParent(pending).FullName;
        if (!cache.StartsWith(Path.GetFullPath(local).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new IOException("Updated launcher cache is outside LocalAppData.");
        string pointer = Path.Combine(cache, "portable-root.txt");
        if (!File.Exists(pointer)) throw new IOException("Portable root pointer is missing; update was not applied.");
        string root = Path.GetFullPath(File.ReadAllText(pointer, Encoding.UTF8).Trim());
        if (root.Length <= 3 || !File.Exists(Path.Combine(root, "launcher", "apply-update.ps1"))) throw new IOException("Portable update root is invalid.");
        string engine = Path.Combine(root, "launcher", "apply-update.ps1");
        string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        var ps = new ProcessStartInfo(powershell) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
        // A parent PowerShell 7 shell leaks its module path, which breaks core cmdlets in Windows PowerShell 5.1.
        ps.EnvironmentVariables.Remove("PSModulePath");
        ApplyNetworkEnvironment(ps, LauncherSettings.Load(root));
        ps.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + Quote(engine) + " -Root " + Quote(root) + " -Version " + Quote(version) + " -SelfPath " + Quote(selfPath);
        int code = 1;
        try { using (Process child = Process.Start(ps)) { child.WaitForExit(); code = child.ExitCode; } }
        finally {
            string launcher = Path.Combine(root, "DeepSeek Harness Portable.exe");
            if (File.Exists(launcher)) Process.Start(new ProcessStartInfo(launcher) { UseShellExecute = false, WorkingDirectory = root });
        }
        return code == 0 ? 0 : 1;
    }

    private static bool TryUpdatedVersion(string filename, string[] args, out string version) {
        version = null;
        Match match = UpdatedName.Match(filename ?? "");
        if (!match.Success || !args.Contains("--updated", StringComparer.OrdinalIgnoreCase)) return false;
        version = match.Groups[1].Value;
        if (!VersionPattern.IsMatch(version)) throw new IOException("Updated launcher filename has an invalid version.");
        return true;
    }

    private static int Run(string[] args) {
        Root = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar);
        if (Root.Length <= 3) throw new IOException("Extract into a folder, not a drive root. / 请解压到独立文件夹。");
        CheckPath(Root);
        AppRoot = Path.Combine(Root, "app"); BaseDataRoot = Path.Combine(Root, "data"); LauncherData = Path.Combine(BaseDataRoot, "launcher");
        string link = null, probe = null, maintenance = null, installerFile = null, indexFile = null, requestedEnv = null; int restartPid = 0;
        for (int i = 0; i < args.Length; i++) {
            string arg = args[i]; int value;
            if (arg.StartsWith("--probe-port=") && probe == null && Int32.TryParse(arg.Substring(13), out value) && value >= 1024 && value <= 65535) probe = value.ToString();
            else if (arg.StartsWith("--restart-after=") && restartPid == 0 && Int32.TryParse(arg.Substring(16), out value) && value > 0) restartPid = value;
            else if (arg == "--environment" && requestedEnv == null && i + 1 < args.Length) requestedEnv = args[++i];
            else if (arg.StartsWith("--environment=") && requestedEnv == null) requestedEnv = arg.Substring(14);
            // The protocol handler registered by this launcher passes the link as the token after --open.
            else if (arg == "--open") {
                if (link != null || i + 1 >= args.Length || !IsValidLink(args[i + 1])) throw new IOException("Invalid dsh:// link.");
                link = args[++i];
            }
            else if (arg.StartsWith("dsh://", StringComparison.OrdinalIgnoreCase) && link == null && IsValidLink(arg)) link = arg;
            else if (arg == "--maintenance" && maintenance == null) maintenance = "choose";
            else if (arg == "--settings" && maintenance == null) maintenance = "settings";
            else if (arg == "--repair" && maintenance == null) maintenance = "repair";
            else if (arg == "--rollback" && maintenance == null) maintenance = "rollback";
            else if (arg == "--recover" && maintenance == null) maintenance = "recover";
            else if (arg == "--installer-file" && installerFile == null && i + 1 < args.Length) installerFile = args[++i];
            else if (arg == "--index-file" && indexFile == null && i + 1 < args.Length) indexFile = args[++i];
            else throw new IOException("Unsupported portable launch argument. / 不支持此启动参数。");
        }

        if (installerFile != null && maintenance == null) maintenance = "update";
        if (args.Length == 0 && (Control.ModifierKeys & Keys.Shift) != 0) maintenance = "choose";
        if (maintenance != null && (link != null || probe != null || restartPid != 0)) throw new IOException(T("维护不能与会话跳转同时执行。", "Maintenance cannot be combined with a session handoff."));
        if (indexFile != null && installerFile == null) throw new IOException("An index file requires an installer file.");
        ActiveSettings = LauncherSettings.Load(Root);
        ActiveEnvironment = LauncherSettings.NormalizeEnvironmentId(requestedEnv ?? ActiveSettings.ActiveEnvironment);
        DataRoot = LauncherSettings.ResolveEnvDataRoot(Root, ActiveEnvironment);
        CheckDataDirectories(); Directory.CreateDirectory(LauncherData);
        bool created;
        using (var mutex = new Mutex(true, MutexName(Root), out created)) {
            if (!created) {
                if (maintenance != null) throw new IOException(T("请先退出当前便携窗口，再执行维护。", "Exit this Portable window before maintenance."));
                if (link != null) {
                    if (HasPendingTransition()) throw new IOException(T("正在维护，请稍后打开会话。", "Maintenance is in progress. Open the session afterwards."));
                    using (FileStream handoff = OpenActivationLock()) StartOfficial(link, probe); return 0;
                }
                return 0;
            }
            try {
                Dictionary<string, object> pending = ReadPendingTransition();
                if (pending != null) {
                    if (!RunMaintenance("recover", null, null)) return 1;
                    if (maintenance == "recover") return 0;
                    // Extracting recovery only removes owned staging. Preserve explicit local
                    // inputs for the retry; a prepared activation has already consumed its operation.
                    if (GetString(pending, "phase") != "extracting") {
                        maintenance = null; installerFile = null; indexFile = null;
                    }
                }
                if (maintenance == "settings") {
                    ShowSettingsDialog();
                    return 0;
                }
                while (maintenance == "choose") {
                    string chosen = ChooseMaintenanceOperation(out installerFile, out indexFile);
                    if (chosen == null) return 0;
                    if (chosen == "settings") {
                        ShowSettingsDialog();
                        ActiveSettings = LauncherSettings.Load(Root);
                        ActiveEnvironment = LauncherSettings.NormalizeEnvironmentId(requestedEnv ?? ActiveSettings.ActiveEnvironment);
                        DataRoot = LauncherSettings.ResolveEnvDataRoot(Root, ActiveEnvironment);
                        CheckDataDirectories();
                        continue;
                    }
                    maintenance = chosen;
                }
                if (maintenance != null) {
                    if (!RunMaintenance(maintenance, installerFile, indexFile)) return 1;
                    if (maintenance == "recover") return 0;
                }
                if (NeedsBootstrap() && !RunBootstrapInstall()) return 1;
                // Bootstrap itself needs the update engine's exclusive activation lock. Only
                // hold this shared lease after it completes, through the full supervised run.
                using (FileStream activation = OpenActivationLock()) {
                    return Supervise(link, probe, restartPid);
                }
            }
            finally { mutex.ReleaseMutex(); }
        }
    }

    private static FileStream OpenActivationLock() {
        string path = Path.Combine(LauncherData, "activation.lock");
        CheckPath(path);
        return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.ReadWrite);
    }

    private static bool NeedsBootstrap() {
        string marker = Path.Combine(Root, "launcher", "bootstrap.json");
        if (!File.Exists(marker)) return false;
        Dictionary<string, object> bootstrap = ReadJson(marker);
        if (GetString(bootstrap, "mode") != "bootstrap") throw new IOException("Portable bootstrap marker is invalid.");
        string current = Path.Combine(AppRoot, "current.json");
        if (!File.Exists(current)) return true;
        Dictionary<string, object> state = ReadJson(current);
        string version = GetString(state, "version");
        if (!VersionPattern.IsMatch(version)) throw new IOException("Invalid app/current.json version.");
        return !Directory.Exists(Path.Combine(AppRoot, version));
    }

    private static bool RunBootstrapInstall() {
        string selfPath = Process.GetCurrentProcess().MainModule.FileName;
        string cancelPath = Path.Combine(LauncherData, "bootstrap-cancel.request");
        using (var form = new BootstrapInstallForm(Root, selfPath, cancelPath)) {
            Application.Run(form);
            return form.Installed;
        }
    }

    private static int Supervise(string initialLink, string probe, int restartPid) {
        if (restartPid > 0) WaitForRestartProcess(restartPid);
        Dictionary<string, object> state = ReadJson(Path.Combine(AppRoot, "current.json"));
        string version = GetString(state, "version"), previous = GetString(state, "previous");
        bool pendingHealth = GetBool(state, "pendingHealth");
        if (!VersionPattern.IsMatch(version)) throw new IOException("Invalid app/current.json version.");
        string executable = AppExecutable(version);
        // Where the launcher's own time goes before the official app starts, so a slow machine can be diagnosed from
        // data/launcher/launcher.log (one "startup-trace" line per start).
        var phases = System.Diagnostics.Stopwatch.StartNew();
        EnsureApplication(executable);
        long ensureMs = phases.ElapsedMilliseconds;
        CheckExternalOfficialOrPort(executable);
        long conflictMs = phases.ElapsedMilliseconds - ensureMs;
        // Only one official desktop can run at a time (fixed port), so the root whose launcher passed these checks
        // is the only possible requester of an update. Writing the pointer earlier let a second Portable copy that
        // failed to start redirect another root's update to itself.
        WritePortableRootPointer(ReadCacheName());

        ProtocolBefore = CaptureProtocol();
        bool protocolChanged = false;
        try {
            protocolChanged = true; RegisterProtocol();
            long protocolMs = phases.ElapsedMilliseconds - ensureMs - conflictMs;
            Log("starting version=" + version);
            Process app = StartOfficialProcess(executable, initialLink, probe);
            try {
                double sinceLauncherStart = (DateTime.Now - Process.GetCurrentProcess().StartTime).TotalMilliseconds;
                Log("startup-trace ensureMs=" + ensureMs + " conflictCheckMs=" + conflictMs + " protocolMs=" + protocolMs
                    + " launcherToOfficialMs=" + (long)sinceLauncherStart + " version=" + version);
            } catch { }
            if (pendingHealth) {
                if (app.WaitForExit(20000)) {
                    int exitCode = app.ExitCode;
                    if (ShouldRollback(true, exitCode) && !String.IsNullOrEmpty(previous) && VersionPattern.IsMatch(previous) && previous != version) {
                        string rollbackExecutable = AppExecutable(previous);
                        try { EnsureApplication(rollbackExecutable); }
                        catch (IOException error) { throw new IOException(T("无法回退：旧版本不完整。当前版本信息与程序目录已保留。", "Cannot roll back: the previous version is incomplete. Current state and application files have been preserved."), error); }
                        state["version"] = previous; state["previous"] = ""; state["pendingHealth"] = false; state["switchedAt"] = DateTime.UtcNow.ToString("o");
                        // The failed version must never become the rollback target, and the update engine must not retry it right away.
                        state["rejected"] = new Dictionary<string, object> { { "version", version }, { "at", DateTime.UtcNow.ToString("o") } };
                        WriteJsonAtomic(Path.Combine(AppRoot, "current.json"), state);
                        // Preserve the failed tree: only the update engine may remove an older
                        // payload after matching its complete ownership receipt.
                        WriteJsonAtomic(Path.Combine(LauncherData, "update-status.json"), new Dictionary<string, object> { { "status", "rolled-back" }, { "version", version }, { "error", "New version exited before the 20-second health window." } });
                        Log("health rollback version=" + version + " exit=" + exitCode + " failed-program-preserved=true");
                        version = previous; executable = rollbackExecutable;
                        app = StartOfficialProcess(executable, null, probe);
                    } else {
                        Log("health process exited early with code=" + exitCode + "; no previous version available");
                    }
                } else {
                    state["pendingHealth"] = false;
                    WriteJsonAtomic(Path.Combine(AppRoot, "current.json"), state);
                    Log("health window passed version=" + version);
                }
            }
            while (!app.WaitForExit(1000)) {
                EnsureProtocolOwned();
            }
            // The official app may relaunch itself (settings restart, protocol hand-off); keep supervising while any of its processes remain.
            DateTime relaunchGrace = DateTime.UtcNow.AddSeconds(10);
            while (HasOwnedProcesses(AppRoot, false) || DateTime.UtcNow < relaunchGrace) {
                EnsureProtocolOwned();
                Thread.Sleep(1000);
                if (HasOwnedProcesses(AppRoot, false)) relaunchGrace = DateTime.UtcNow.AddSeconds(3);
            }
            Log("desktop exited version=" + version + " code=" + app.ExitCode);
            return app.ExitCode;
        } finally {
            if (protocolChanged) RestoreProtocol(ProtocolBefore);
        }
    }

    private static bool ShouldRollback(bool pendingHealth, int exitCode) { return pendingHealth && exitCode != 0; }

    private static void WaitForRestartProcess(int pid) {
        try {
            using (Process previous = Process.GetProcessById(pid)) {
                try {
                    if (!previous.HasExited) {
                        string path = previous.MainModule.FileName;
                        if (path == null || !path.StartsWith(AppRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new IOException("Restart process is not owned by this Portable.");
                        if (!previous.WaitForExit(120000)) throw new IOException("The previous desktop has not exited.");
                    }
                } catch (System.ComponentModel.Win32Exception) { if (!previous.HasExited) throw; }
            }
        } catch (ArgumentException) { }
        DateTime deadline = DateTime.UtcNow.AddSeconds(30);
        while (HasOwnedProcesses(AppRoot) && DateTime.UtcNow < deadline) Thread.Sleep(100);
        if (HasOwnedProcesses(AppRoot)) throw new IOException("Desktop runtimes have not exited.");
    }

    private static void CheckExternalOfficialOrPort(string executable) {
        // A previous run's processes can still be exiting (Windows reports an unreadable path meanwhile), for example when the
        // user quits and relaunches at once, so give a genuine leftover a short time to disappear before refusing.
        DateTime deadline = DateTime.UtcNow.AddSeconds(20);
        string conflict;
        while ((conflict = FindOfficialConflict()) != null) {
            if (DateTime.UtcNow >= deadline) throw new IOException(conflict);
            Thread.Sleep(500);
        }
    }

    private static bool HasPendingTransition() { return ReadPendingTransition() != null; }

    private static Dictionary<string, object> ReadPendingTransition() {
        string file = Path.Combine(LauncherData, "update-status.json");
        if (!File.Exists(file)) return null;
        CheckPath(file);
        if (new FileInfo(file).Length > 1048576) throw new IOException("Maintenance status exceeds 1 MiB; preserve it for review.");
        object transition;
        if (!ReadJson(file).TryGetValue("transition", out transition) || transition == null) return null;
        var record = transition as Dictionary<string, object>;
        if (record == null) throw new IOException("Maintenance record is invalid; preserve it for review.");
        return record;
    }

    private static bool RunMaintenance(string operation, string installer, string index) {
        using (var form = new BootstrapInstallForm(Root, Process.GetCurrentProcess().MainModule.FileName,
                Path.Combine(LauncherData, "maintenance-cancel.request"), operation, installer, index)) {
            Application.Run(form); return form.Installed;
        }
    }

    private static string ChooseMaintenanceOperation(out string installer, out string index) {
        installer = null; index = null; string selected = null;
        using (var form = new Form { Text=T("便携版维护", "Portable maintenance"), Font=SystemFonts.MessageBoxFont,
                ClientSize=new Size(578,144), FormBorderStyle=FormBorderStyle.FixedDialog,
                StartPosition=FormStartPosition.CenterScreen, MaximizeBox=false, MinimizeBox=false }) {
            form.Controls.Add(new Label { Location=new Point(16,16), Size=new Size(546,44),
                Text=T("更新和修复只处理程序。回退程序不会回退数据或工作区。", "Update and repair affect program files. Rollback does not restore data or workspaces.") });
            string[] labels={T("从文件更新", "Update from file"),T("修复", "Repair"),T("回退", "Roll back"),T("便携设置", "Settings")};
            string[] operations={"update","repair","rollback","settings"};
            for(int i=0;i<labels.Length;i++){string choice=operations[i];var button=new Button { Text=labels[i],Location=new Point(16+i*138,80),Size=new Size(128,32) };button.Click+=delegate {selected=choice;form.Close();};form.Controls.Add(button);}
            Application.Run(form);
        }
        if(selected == null || selected == "rollback" || selected == "settings") return selected;
        using(var file=new OpenFileDialog { Title=T("选择官方安装包（索引快照可放在同目录）", "Choose the official installer (index snapshot may be beside it)"),Filter="Windows installer (*.exe)|*.exe",CheckFileExists=true }) {
            if(file.ShowDialog()!=DialogResult.OK)return null;installer=file.FileName;
        }
        string companion=Path.Combine(Path.GetDirectoryName(installer),"accepted-index.json");
        index=File.Exists(companion) ? companion : Path.Combine(Root,"launcher","accepted-index.json");
        if(!File.Exists(index)) using(var file=new OpenFileDialog { Title=T("选择离线索引快照", "Choose the offline index snapshot"),Filter="JSON (*.json)|*.json",CheckFileExists=true }) {
            if(file.ShowDialog()!=DialogResult.OK)return null;index=file.FileName;
        }
        return selected;
    }

    private static void ShowSettingsDialog() {
        using (var form = new PortableSettingsForm(Root)) {
            Application.Run(form);
        }
    }

    private static void SyncElectronUpdateChannel(string envDataRoot, string channel, bool overwriteExisting) {
        string normalized = String.Equals(channel, "nightly", StringComparison.OrdinalIgnoreCase) ? "nightly" : "stable";
        string electronDir = Path.Combine(envDataRoot, "electron");
        string desktopDir = Path.Combine(electronDir, "desktop");
        string settingsPath = Path.Combine(desktopDir, "settings.json");
        CheckDirectoryPaths(electronDir, desktopDir);
        CheckPath(settingsPath);
        if (!overwriteExisting && File.Exists(settingsPath)) return;
        Dictionary<string, object> doc = null;
        if (File.Exists(settingsPath)) {
            try { doc = ReadJson(settingsPath); } catch { doc = null; }
        }
        if (doc == null) doc = new Dictionary<string, object>(StringComparer.Ordinal);
        doc["version"] = "1";
        Dictionary<string, object> updates = null;
        object existingUpdates;
        if (doc.TryGetValue("updates", out existingUpdates)) updates = existingUpdates as Dictionary<string, object>;
        if (updates == null) updates = new Dictionary<string, object>(StringComparer.Ordinal);
        updates["channel"] = normalized;
        if (normalized == "nightly") updates["channelUnlocked"] = true;
        doc["updates"] = updates;
        Directory.CreateDirectory(desktopDir);
        WriteJsonAtomic(settingsPath, doc);
    }

    internal sealed class PortableSettingsForm : Form {
        private readonly string _root;
        private readonly TextBox _environmentBox, _mirrorBox, _proxyUrlBox;
        private readonly ComboBox _channelBox, _proxyModeBox;
        private readonly Label _errorLabel;
        public bool Saved { get; private set; }

        public PortableSettingsForm(string root) {
            _root = root;
            LauncherSettings.Snapshot current = LauncherSettings.Load(root);
            Text = "DeepSeek Harness Portable - " + T("便携设置", "Portable settings");
            SuspendLayout();
            Font = SystemFonts.MessageBoxFont;
            AutoScaleDimensions = new SizeF(96F, 96F); AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(500, 290); FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen; MaximizeBox = false; MinimizeBox = false;

            var envLabel = new Label { Location = new Point(18, 18), Size = new Size(164, 22), Text = T("活动环境 (Environment)", "Active environment") };
            _environmentBox = new TextBox { Location = new Point(190, 15), Size = new Size(292, 24), Text = current.ActiveEnvironment };

            var chLabel = new Label { Location = new Point(18, 54), Size = new Size(164, 22), Text = T("更新通道 (Channel)", "Update channel") };
            _channelBox = new ComboBox { Location = new Point(190, 51), Size = new Size(292, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            _channelBox.Items.AddRange(new object[] { "stable", "nightly" });
            _channelBox.SelectedItem = current.UpdateChannel == "nightly" ? "nightly" : "stable";

            var mirLabel = new Label { Location = new Point(18, 90), Size = new Size(164, 22), Text = T("自定义更新镜像 (HTTPS)", "Custom mirror (HTTPS)") };
            _mirrorBox = new TextBox { Location = new Point(190, 87), Size = new Size(292, 24), Text = current.CustomUpdateMirror };

            var pmLabel = new Label { Location = new Point(18, 126), Size = new Size(164, 22), Text = T("网络代理模式", "Proxy mode") };
            _proxyModeBox = new ComboBox { Location = new Point(190, 123), Size = new Size(292, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            _proxyModeBox.Items.AddRange(new object[] { "system", "custom", "direct" });
            _proxyModeBox.SelectedItem = (current.ProxyMode == "custom" || current.ProxyMode == "direct") ? current.ProxyMode : "system";

            var puLabel = new Label { Location = new Point(18, 162), Size = new Size(164, 22), Text = T("自定义代理地址", "Custom proxy URL") };
            _proxyUrlBox = new TextBox { Location = new Point(190, 159), Size = new Size(292, 24), Text = current.ProxyUrl, Enabled = String.Equals((string)_proxyModeBox.SelectedItem, "custom", StringComparison.Ordinal) };
            _proxyModeBox.SelectedIndexChanged += delegate {
                _proxyUrlBox.Enabled = String.Equals((string)_proxyModeBox.SelectedItem, "custom", StringComparison.Ordinal);
            };

            _errorLabel = new Label { Location = new Point(18, 194), Size = new Size(464, 42), ForeColor = Color.Firebrick, Text = "" };
            var saveBtn = new Button { Location = new Point(302, 246), Size = new Size(86, 28), Text = T("保存", "Save") };
            var cancelBtn = new Button { Location = new Point(396, 246), Size = new Size(86, 28), Text = T("取消", "Cancel") };
            saveBtn.Click += delegate {
                string err;
                if (TrySave(out err)) { Close(); }
                else { _errorLabel.Text = err; }
            };
            cancelBtn.Click += delegate { Close(); };
            AcceptButton = saveBtn; CancelButton = cancelBtn;
            Controls.AddRange(new Control[] { envLabel, _environmentBox, chLabel, _channelBox, mirLabel, _mirrorBox, pmLabel, _proxyModeBox, puLabel, _proxyUrlBox, _errorLabel, saveBtn, cancelBtn });
            ResumeLayout(false);
        }

        internal void SetInputsForTest(string envId, string channel, string mirror, string proxyMode, string proxyUrl) {
            _environmentBox.Text = envId ?? "";
            _channelBox.SelectedItem = channel == "nightly" ? "nightly" : "stable";
            _mirrorBox.Text = mirror ?? "";
            _proxyModeBox.SelectedItem = (proxyMode == "custom" || proxyMode == "direct") ? proxyMode : "system";
            _proxyUrlBox.Text = proxyUrl ?? "";
        }

        internal bool TrySave(out string validationError) {
            validationError = null;
            string normEnv;
            try { normEnv = LauncherSettings.NormalizeEnvironmentId(_environmentBox.Text); }
            catch {
                validationError = T("环境标识无效（仅限小写字母、数字、点、横线或下划线，且不可使用系统保留设备名）。", "Invalid environment ID (use lowercase letters, digits, ., _, -; reserved device names are forbidden).");
                return false;
            }
            string channel = String.Equals(_channelBox.SelectedItem as string, "nightly", StringComparison.Ordinal) ? "nightly" : "stable";
            string normMirror, mirrorErr;
            if (!LauncherSettings.TryNormalizeMirrorUrl(_mirrorBox.Text, out normMirror, out mirrorErr)) {
                validationError = mirrorErr;
                return false;
            }
            string proxyMode = (_proxyModeBox.SelectedItem as string) ?? "system";
            if (proxyMode != "system" && proxyMode != "custom" && proxyMode != "direct") proxyMode = "system";
            string normProxy = "";
            if (proxyMode == "custom") {
                if (!LauncherSettings.TryNormalizeProxyUrl(_proxyUrlBox.Text, out normProxy) || String.IsNullOrEmpty(normProxy)) {
                    validationError = T("自定义代理必须是有效的 http:// 或 https:// 地址，且不可含空格、查询或片段。", "Custom proxy must be a valid http:// or https:// URL without spaces, query, or fragment.");
                    return false;
                }
            } else if (!String.IsNullOrWhiteSpace(_proxyUrlBox.Text)) {
                LauncherSettings.TryNormalizeProxyUrl(_proxyUrlBox.Text, out normProxy);
            }
            string targetEnvDataRoot = LauncherSettings.ResolveEnvDataRoot(_root, normEnv);
            CheckDirectoryPaths(Path.Combine(_root, "data"), targetEnvDataRoot);
            LauncherSettings.Update(_root, delegate(Dictionary<string, object> s) {
                s["activeEnvironment"] = normEnv;
                s["updateChannel"] = channel;
                s["customUpdateMirror"] = normMirror;
                s["proxy"] = new Dictionary<string, object> { { "mode", proxyMode }, { "url", normProxy } };
            });
            SyncElectronUpdateChannel(targetEnvDataRoot, channel, true);
            Saved = true;
            return true;
        }
    }

    private sealed class BootstrapInstallForm : Form {
        private readonly string _root, _selfPath, _cancelPath, _statusPath, _operation, _installerFile, _indexFile;
        private readonly Label _stage, _detail;
        private readonly ProgressBar _progress;
        private readonly Button _retry, _cancel;
        private readonly System.Windows.Forms.Timer _timer;
        private Process _engine;
        private bool _allowClose, _cancelRequested;
        public bool Installed { get; private set; }

        public BootstrapInstallForm(string root, string selfPath, string cancelPath) : this(root, selfPath, cancelPath, "install", null, null) { }
        public BootstrapInstallForm(string root, string selfPath, string cancelPath, string operation, string installerFile, string indexFile) {
            _root = root; _selfPath = selfPath; _cancelPath = cancelPath; _operation = operation; _installerFile = installerFile; _indexFile = indexFile;
            _statusPath = Path.Combine(root, "data", "launcher", "update-status.json");
            Text = "DeepSeek Harness Portable - " + (_operation == "install" ? T("首次安装", "First-time setup") : T("维护", "Maintenance"));
            // Lay out at 96 DPI in the system UI font, then let WinForms scale to the display.
            SuspendLayout();
            Font = SystemFonts.MessageBoxFont;
            AutoScaleDimensions = new SizeF(96F, 96F); AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(470, 154); FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen; MaximizeBox = false; MinimizeBox = false;
            _stage = new Label { AutoSize = false, Location = new Point(18, 16), Size = new Size(434, 24), Text = InitialStage() };
            _detail = new Label { AutoSize = false, Location = new Point(18, 43), Size = new Size(434, 38), Text = InitialDetail() };
            _progress = new ProgressBar { Location = new Point(18, 88), Size = new Size(434, 18), Minimum = 0, Maximum = 100, Style = ProgressBarStyle.Continuous };
            _retry = new Button { Location = new Point(282, 116), Size = new Size(80, 26), Text = T("重试", "Retry"), Visible = false, Enabled = false };
            _cancel = new Button { Location = new Point(372, 116), Size = new Size(80, 26), Text = T("取消", "Cancel") };
            _stage.Font = new Font(Font, FontStyle.Bold);
            Controls.AddRange(new Control[] { _stage, _detail, _progress, _retry, _cancel });
            ResumeLayout(false);
            _retry.Click += delegate { StartAttempt(); };
            _cancel.Click += delegate { RequestCancel(); };
            _timer = new System.Windows.Forms.Timer { Interval = 350 };
            _timer.Tick += delegate { PollEngine(); };
            Load += delegate { StartAttempt(); _timer.Start(); };
            FormClosing += OnFormClosing;
        }

        private string InitialStage() {
            if (_operation == "rollback") return T("正在核验保留版本...", "Checking the retained version...");
            if (_operation == "recover") return T("正在恢复未完成的操作...", "Recovering the interrupted operation...");
            if (_operation == "repair") return T("正在准备修复...", "Preparing repair...");
            return _installerFile == null ? T("正在准备首次安装...", "Preparing first-time setup...") : T("正在核验本地安装包...", "Checking the local installer...");
        }

        private string InitialDetail() {
            if (_operation == "rollback" || _operation == "recover") return T("只处理程序，不还原数据或工作区。", "Program files only. Data and workspaces are not restored.");
            if (_installerFile != null) return T("使用本地安装包和已验收索引，不在线下载安装包。", "Using the local installer and accepted index without downloading a payload.");
            return T("从官方 CDN 下载并验证官方桌面端。", "Downloading and verifying the desktop app from the official CDN.");
        }

        private void StartAttempt() {
            if (_engine != null) { _engine.Dispose(); _engine = null; }
            try {
                if (File.Exists(_cancelPath)) File.Delete(_cancelPath);
                _cancelRequested = false; _retry.Visible = false; _retry.Enabled = false;
                _cancel.Visible = true; _cancel.Enabled = true; _cancel.Text = T("取消", "Cancel");
                _stage.Text = InitialStage();
                _detail.Text = InitialDetail();
                _progress.Value = 0;
                string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
                string engine = Path.Combine(_root, "launcher", "apply-update.ps1");
                var start = new ProcessStartInfo(powershell) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = _root };
                start.EnvironmentVariables.Remove("PSModulePath");
                ApplyNetworkEnvironment(start, LauncherSettings.Load(_root));
                start.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + Quote(engine) + " -Root " + Quote(_root) + " -SelfPath " + Quote(_selfPath) + " -CancelFile " + Quote(_cancelPath)
                    + " -MaintenanceCallerPid " + Process.GetCurrentProcess().Id.ToString()
                    + (_operation == "install" || (_operation == "update" && !File.Exists(Path.Combine(_root, "app", "current.json"))) ? " -Install" : _operation == "repair" ? " -Repair" : _operation == "rollback" ? " -Rollback" : _operation == "recover" ? " -Recover" : "")
                    + (_installerFile == null ? "" : " -InstallerFile " + Quote(_installerFile))
                    + (_indexFile == null ? "" : " -IndexFile " + Quote(_indexFile));
                _engine = Process.Start(start);
                if (_engine == null) throw new IOException("Could not start the Windows PowerShell update engine.");
            } catch (Exception error) { ShowFailure(error.Message); }
        }

        private void RequestCancel() {
            if (_engine == null || _engine.HasExited) { _allowClose = true; Close(); return; }
            _cancelRequested = true; _cancel.Enabled = false; _cancel.Text = T("正在取消...", "Cancelling...");
            _stage.Text = T("正在安全取消...", "Cancelling safely...");
            try { File.WriteAllText(_cancelPath, "cancel\n", Encoding.UTF8); }
            catch (Exception error) { _detail.Text = T("无法写入取消请求：", "Could not request cancellation: ") + SafeMessage(error.Message); }
        }

        private void PollEngine() {
            Dictionary<string, object> status = null;
            try { if (File.Exists(_statusPath)) status = ReadJson(_statusPath); } catch { }
            if (status != null) {
                string phase = GetString(status, "phase");
                long downloaded = GetLong(status, "downloadedBytes"), total = GetLong(status, "totalBytes");
                int percent = (int)Math.Max(0, Math.Min(100, GetLong(status, "progress")));
                _stage.Text = StageText(phase);
                long retry = GetLong(status, "retry");
                if (retry > 0 && phase == "downloading") _stage.Text = T("网络不稳定，正在自动重试（第 ", "The connection is unstable; retrying automatically (attempt ") + retry.ToString() + T(" 次）...", ")...");
                if (total > 0) _detail.Text = FormatBytes(downloaded) + " / " + FormatBytes(total) + "  (" + percent.ToString() + "%)";
                else if (!String.IsNullOrEmpty(GetString(status, "error"))) _detail.Text = GetString(status, "error");
                _progress.Value = percent;
            }
            if (_engine == null || !_engine.HasExited) return;
            int code = _engine.ExitCode;
            string state = status == null ? "" : GetString(status, "status");
            if (_cancelRequested || state == "cancelled") {
                _timer.Stop(); _allowClose = true; Close(); return;
            }
            object transition;
            bool pending = status != null && status.TryGetValue("transition", out transition) && transition != null;
            if (code == 0 && !pending && (state == "applied" || state == "recovered")
                    && (IsInstalled() || (_operation == "recover" && state == "recovered"))) {
                Installed = true; _allowClose = true; _timer.Stop(); Close(); return;
            }
            string errorText = status == null ? "Update engine exited with code " + code + "." : GetString(status, "error");
            ShowFailure(errorText);
        }

        private bool IsInstalled() {
            try {
                Dictionary<string, object> state = ReadJson(Path.Combine(_root, "app", "current.json"));
                string version = GetString(state, "version");
                if (!VersionPattern.IsMatch(version)) return false;
                string executable = Path.Combine(_root, "app", version, "DeepSeek Harness.exe");
                return File.Exists(executable) && File.Exists(Path.Combine(Path.GetDirectoryName(executable), "resources", "app.asar"));
            } catch { return false; }
        }

        private void ShowFailure(string detail) {
            _stage.Text = _operation == "install" ? T("首次安装失败", "First-time setup failed") : T("维护未完成", "Maintenance did not complete");
            _detail.Text = FriendlyFailure(detail);
            _progress.Value = 0; _cancel.Visible = false;
            // Retry takes Cancel's place so the only action sits at the right edge.
            _retry.Location = _cancel.Location;
            _retry.Visible = true; _retry.Enabled = true;
        }

        private static string StageText(string phase) {
            if (phase == "downloading") return T("下载中...", "Downloading...");
            if (phase == "verifying") return T("校验中...", "Verifying...");
            if (phase == "extracting") return T("解包中...", "Extracting...");
            if (phase == "switching" || phase == "waiting-for-exit") return T("切换中...", "Switching...");
            if (phase == "reading-index") return T("正在读取已验收版本索引...", "Reading the accepted version index...");
            if (phase == "recovering" || phase == "recovered") return T("恢复中...", "Recovering...");
            return T("正在准备首次安装...", "Preparing first-time setup...");
        }

        private static string FormatBytes(long value) { return (Math.Max(0, value) / (1024.0 * 1024.0)).ToString("0.0") + " MiB"; }
        private static long GetLong(Dictionary<string, object> value, string key) { object raw; long result; return value != null && value.TryGetValue(key, out raw) && Int64.TryParse(Convert.ToString(raw), out result) ? result : 0; }
        private static string FriendlyFailure(string detail) {
            string lower = (detail ?? "").ToLowerInvariant();
            string kind = lower.Contains("digest") || lower.Contains("signature") || lower.Contains("hash") || lower.Contains("size mismatch") || lower.Contains("invalid") || lower.Contains("untrusted") || lower.Contains("archive") || lower.Contains("bound") || lower.Contains("校验") ? T("校验失败。", "Verification failed.") :
                lower.Contains("disk") || lower.Contains("space") || lower.Contains("0x70") || lower.Contains("not enough") ? T("磁盘空间不足。", "Not enough disk space.") :
                lower.Contains("timeout") || lower.Contains("network") || lower.Contains("remote name") || lower.Contains("connection") || lower.Contains("download") ? T("网络连接失败。", "Network connection failed.") : T("安装过程失败。", "Setup failed.");
            return kind + "\r\n" + (String.IsNullOrWhiteSpace(detail) ? T("请检查网络和磁盘空间后重试。", "Check the network and free disk space, then retry.") : SafeMessage(detail));
        }

        private void OnFormClosing(object sender, FormClosingEventArgs args) {
            if (_allowClose || _engine == null || _engine.HasExited) { _timer.Stop(); return; }
            args.Cancel = true; RequestCancel();
        }
    }

    private static string FindOfficialConflict() {
        if (IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(p => p.Port == 19387))
            return "Port 19387 is already occupied. Close the other application before starting Portable. / 端口 19387 已被占用，请先关闭其他应用。";
        using (var query = new ManagementObjectSearcher("SELECT Name, ExecutablePath FROM Win32_Process WHERE Name='DeepSeek Harness.exe'"))
        using (var rows = query.Get()) foreach (ManagementObject row in rows) using (row) {
            string path = row["ExecutablePath"] as string;
            if (String.IsNullOrEmpty(path) || !path.StartsWith(AppRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                return "Another official DeepSeek Harness is running. Close it before starting Portable. / 检测到另一份官方桌面端正在运行，请先退出。";
        }
        return null;
    }

    private static string ReadCacheName() {
        Dictionary<string, object> follow = ReadJson(Path.Combine(Root, "launcher", "follow.json"));
        string value = GetString(follow, "cacheDirName");
        if (String.IsNullOrEmpty(value) || !Regex.IsMatch(value, @"^[A-Za-z0-9._@-]{1,100}$") || value == "." || value == "..") throw new IOException("Invalid launcher/follow.json cacheDirName.");
        return value;
    }

    private static void WritePortableRootPointer(string cacheName) {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (String.IsNullOrWhiteSpace(local)) throw new IOException("LocalAppData is unavailable.");
        local = Path.GetFullPath(local).TrimEnd(Path.DirectorySeparatorChar);
        if (local.Length <= 3 || String.IsNullOrEmpty(cacheName) || cacheName != Path.GetFileName(cacheName) ||
            !Regex.IsMatch(cacheName, @"\A[A-Za-z0-9._@-]{1,100}\z") || cacheName == "." || cacheName == "..") throw new IOException("Invalid updater cache path.");
        string directory = Path.GetFullPath(Path.Combine(local, cacheName));
        if (!directory.StartsWith(local + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new IOException("Updater cache escaped LocalAppData.");
        string pointer = Path.GetFullPath(Path.Combine(directory, "portable-root.txt"));
        if (!pointer.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new IOException("Updater pointer escaped its cache.");
        CheckPath(Root); CheckDirectoryPaths(directory); CheckPath(pointer);
        Directory.CreateDirectory(directory);
        WriteTextAtomic(pointer, Root + Environment.NewLine);
    }

    private static string AppExecutable(string version) { return Path.Combine(AppRoot, version, "DeepSeek Harness.exe"); }
    private static void EnsureApplication(string exe) {
        CheckPath(exe);
        if (!File.Exists(exe) || !File.Exists(Path.Combine(Path.GetDirectoryName(exe), "resources", "app.asar"))) throw new IOException("Selected official application is incomplete.");
    }

    private static void ApplyNetworkEnvironment(ProcessStartInfo start, LauncherSettings.Snapshot settings) {
        if (start == null || settings == null) return;
        if (!String.IsNullOrEmpty(settings.CustomUpdateMirror) && String.IsNullOrEmpty(start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"]))
            start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"] = settings.CustomUpdateMirror;
        if (String.Equals(settings.ProxyMode, "custom", StringComparison.Ordinal) && !String.IsNullOrEmpty(settings.ProxyUrl)) {
            start.EnvironmentVariables["HTTPS_PROXY"] = settings.ProxyUrl;
            start.EnvironmentVariables["HTTP_PROXY"] = settings.ProxyUrl;
            if (String.IsNullOrEmpty(start.EnvironmentVariables["NO_PROXY"])) start.EnvironmentVariables["NO_PROXY"] = "127.0.0.1,localhost";
            start.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1";
        } else if (String.Equals(settings.ProxyMode, "direct", StringComparison.Ordinal)) {
            start.EnvironmentVariables.Remove("HTTPS_PROXY");
            start.EnvironmentVariables.Remove("HTTP_PROXY");
        }
    }

    private static Process StartOfficialProcess(string exe, string link, string probe) {
        // Check every destination before creating the first one. Protocol handoff and
        // second-instance launches use this entry too, so they cannot bypass the boundary.
        CheckPath(exe); CheckDataDirectories();
        var start = new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Root };
        start.Arguments = "--user-data-dir=" + Quote(Path.Combine(DataRoot, "electron"));
        if (!String.IsNullOrEmpty(probe)) start.Arguments += " --remote-debugging-port=" + probe;
        if (link != null) start.Arguments += " " + Quote(link);
        start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        start.EnvironmentVariables["DSH_HOME"] = Path.Combine(DataRoot, "dsh-home");
        string agentsHome = Path.Combine(DataRoot, "agents");
        start.EnvironmentVariables["DSH_AGENTS_HOME"] = agentsHome;
        string nativeAddonCache = Path.Combine(DataRoot, "cache", "native-addons");
        start.EnvironmentVariables["NARB_NATIVE_CACHE_DIR"] = nativeAddonCache;
        start.EnvironmentVariables["DSH_PORTABLE_ENVIRONMENT"] = ActiveEnvironment;
        ApplyNetworkEnvironment(start, ActiveSettings);
        Directory.CreateDirectory(Path.Combine(DataRoot, "electron")); Directory.CreateDirectory(Path.Combine(DataRoot, "dsh-home")); Directory.CreateDirectory(agentsHome); Directory.CreateDirectory(nativeAddonCache);
        if (String.Equals(ActiveSettings.UpdateChannel, "nightly", StringComparison.Ordinal))
            SyncElectronUpdateChannel(DataRoot, "nightly", false);
        return Process.Start(start);
    }
    private static void StartOfficial(string link, string probe) {
        Dictionary<string, object> state = ReadJson(Path.Combine(AppRoot, "current.json"));
        string version = GetString(state, "version"); if (!VersionPattern.IsMatch(version)) throw new IOException("Invalid current version.");
        EnsureApplication(AppExecutable(version)); StartOfficialProcess(AppExecutable(version), link, probe);
    }

    private sealed class RegistryValueSnapshot { public bool Existed; public object Value; public RegistryValueKind Kind; }
    private sealed class RegistrySnapshot {
        public bool KeyExisted, RootKeyExisted, ShellKeyExisted, OpenKeyExisted;
        public bool ValueExisted; public object Value; public RegistryValueKind ValueKind;
        public RegistryValueSnapshot RootDefault, UrlProtocol;
    }
    private static RegistryValueSnapshot CaptureRegistryValue(RegistryKey key, string name) {
        var result = new RegistryValueSnapshot(); result.Existed = key != null && key.GetValueNames().Contains(name, StringComparer.OrdinalIgnoreCase);
        if (result.Existed) { result.Value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames); result.Kind = key.GetValueKind(name); }
        return result;
    }
    private static bool RegistryKeyExists(string path) { using (RegistryKey key = Registry.CurrentUser.OpenSubKey(path, false)) return key != null; }
    private static void RestoreRegistryValue(RegistryKey key, string name, RegistryValueSnapshot value) {
        if (value.Existed) key.SetValue(name, value.Value, value.Kind); else key.DeleteValue(name, false);
    }
    private static RegistrySnapshot CaptureProtocol() {
        var result = new RegistrySnapshot();
        using (RegistryKey root = Registry.CurrentUser.OpenSubKey(ProtocolRoot, false)) {
            result.RootKeyExisted = root != null; result.RootDefault = CaptureRegistryValue(root, ""); result.UrlProtocol = CaptureRegistryValue(root, "URL Protocol");
        }
        result.ShellKeyExisted = RegistryKeyExists(ProtocolRoot + @"\shell"); result.OpenKeyExisted = RegistryKeyExists(ProtocolRoot + @"\shell\open");
        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(ProtocolKey, false)) {
            result.KeyExisted = key != null;
            if (key != null) { result.ValueExisted = key.GetValueNames().Contains(""); if (result.ValueExisted) { result.Value = key.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames); result.ValueKind = key.GetValueKind(""); } }
        }
        return result;
    }
    // The official app re-registers dsh:// to its own exe on every start, so ownership is re-checked every second
    // (one registry read) instead of on a slow timer; a link clicked in between would bypass the launcher.
    private static void EnsureProtocolOwned() {
        try {
            string expected = "\"" + Process.GetCurrentProcess().MainModule.FileName + "\" --open \"%1\"";
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(ProtocolKey, false)) {
                if (key != null && String.Equals(key.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string, expected, StringComparison.Ordinal)) return;
            }
            RegisterProtocol();
        } catch (Exception error) { Log("protocol ownership check failed: " + SafeMessage(error.Message)); }
    }
    private static void RegisterProtocol() {
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(ProtocolKey)) key.SetValue("", "\"" + Process.GetCurrentProcess().MainModule.FileName + "\" --open \"%1\"", RegistryValueKind.String);
    }
    private static void RestoreProtocol(RegistrySnapshot snapshot) {
        if (snapshot == null) return;
        if (snapshot.KeyExisted) {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(ProtocolKey)) {
                if (snapshot.ValueExisted) key.SetValue("", snapshot.Value, snapshot.ValueKind); else key.DeleteValue("", false);
            }
        } else {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(ProtocolKey, true)) if (key != null) key.DeleteValue("", false);
            PruneEmptyKey(ProtocolKey);
        }
        // Electron also writes these two root values. Preserve unknown values
        // and subkeys, and only prune ancestors that did not exist before launch.
        using (RegistryKey root = Registry.CurrentUser.CreateSubKey(ProtocolRoot)) {
            RestoreRegistryValue(root, "", snapshot.RootDefault); RestoreRegistryValue(root, "URL Protocol", snapshot.UrlProtocol);
        }
        if (!snapshot.OpenKeyExisted) PruneEmptyKey(ProtocolRoot + @"\shell\open");
        if (!snapshot.ShellKeyExisted) PruneEmptyKey(ProtocolRoot + @"\shell");
        if (!snapshot.RootKeyExisted) PruneEmptyKey(ProtocolRoot);
    }
    private static void PruneEmptyKey(string path) { using (RegistryKey key = Registry.CurrentUser.OpenSubKey(path, true)) if (key != null && key.SubKeyCount == 0 && key.ValueCount == 0) Registry.CurrentUser.DeleteSubKey(path, false); }

    private static bool IsValidLink(string value) { return value != null && value.Length <= 8192 && value.StartsWith("dsh://", StringComparison.OrdinalIgnoreCase) && value.IndexOfAny(new[] { '"', '\r', '\n', '\0' }) < 0 && !value.Any(Char.IsControl); }
    private static string MutexName(string root) { using (var sha = SHA256.Create()) return "Local\\DSHPortable-" + BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToLowerInvariant()))).Replace("-", ""); }
    private static Dictionary<string, object> ReadJson(string file) { CheckPath(file); return Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file, Encoding.UTF8)); }
    private static string GetString(Dictionary<string, object> value, string key) { object item; return value.TryGetValue(key, out item) ? item as string : null; }
    private static bool GetBool(Dictionary<string, object> value, string key) { object item; return value.TryGetValue(key, out item) && item is bool && (bool)item; }
    private static void WriteJsonAtomic(string file, object value) { WriteTextAtomic(file, Json.Serialize(value)); }
    private static void WriteTextAtomic(string file, string value) {
        CheckPath(file); string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { byte[] bytes = new UTF8Encoding(false).GetBytes(value); stream.Write(bytes, 0, bytes.Length); stream.Flush(true); }
            if (File.Exists(file)) File.Replace(temp, file, null); else File.Move(temp, file);
        } finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    private static readonly HashSet<string> VerifiedAncestors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private static void CheckPath(string path) {
        string full = Path.GetFullPath(path);
        bool leaf = true;
        for (string current = full; !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current)) {
            if (!leaf && VerifiedAncestors.Contains(current)) break;
            try {
                FileAttributes attrs = File.GetAttributes(current);
                if ((attrs & FileAttributes.ReparsePoint) != 0) throw new IOException("Redirected portable path is not supported: " + current);
                if (!leaf && (attrs & FileAttributes.Directory) != 0 && VerifiedAncestors.Count < 256) VerifiedAncestors.Add(current);
            } catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
            leaf = false;
        }
    }
    private static void CheckDirectoryPaths(params string[] paths) {
        foreach (string path in paths) {
            CheckPath(path);
            for (string current = Path.GetFullPath(path); !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
                if (File.Exists(current)) throw new IOException("Portable directory path is occupied by a file: " + current);
        }
    }
    private static void CheckDataDirectories() {
        CheckDirectoryPaths(BaseDataRoot ?? DataRoot, LauncherData, DataRoot, Path.Combine(DataRoot, "electron"),
            Path.Combine(DataRoot, "dsh-home"), Path.Combine(DataRoot, "agents"), Path.Combine(DataRoot, "cache", "native-addons"));
    }
    private static bool HasOwnedProcesses(string appRoot, bool onError = true) {
        string prefix = Path.GetFullPath(appRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        try {
            using (var query = new ManagementObjectSearcher("SELECT Name, ExecutablePath FROM Win32_Process"))
            using (var rows = query.Get()) foreach (ManagementObject row in rows) using (row) {
                string path = row["ExecutablePath"] as string;
                if (!String.IsNullOrEmpty(path) && path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
                if (path == null && String.Equals(row["Name"] as string, "DeepSeek Harness.exe", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        } catch { return onError; }
    }
    private static string Quote(string value) {
        var output = new StringBuilder(); output.Append('"'); int slashes = 0;
        foreach (char character in value) {
            if (character == '\\') { slashes++; continue; }
            if (character == '"') { output.Append('\\', slashes * 2 + 1); output.Append('"'); slashes = 0; continue; }
            output.Append('\\', slashes); slashes = 0; output.Append(character);
        }
        output.Append('\\', slashes * 2); output.Append('"'); return output.ToString();
    }
    private static string SafeMessage(string message) { return (message ?? "error").Replace("\r", " ").Replace("\n", " ").Replace(Environment.UserName, "<user>"); }
    private static void Log(string message) {
        if (String.IsNullOrEmpty(LauncherData)) return;
        Directory.CreateDirectory(LauncherData); string file = Path.Combine(LauncherData, "launcher.log"); CheckPath(file);
        if (File.Exists(file) && new FileInfo(file).Length >= 262144) {
            string second = file + ".2", first = file + ".1";
            if (File.Exists(second)) File.Delete(second); if (File.Exists(first)) File.Move(first, second); File.Move(file, first);
        }
        string line = DateTime.UtcNow.ToString("o") + " " + SafeMessage(message);
        if (line.Length > 4096) line = line.Substring(0, 4096);
        File.AppendAllText(file, line + Environment.NewLine, new UTF8Encoding(false));
    }
}
