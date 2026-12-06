using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using Microsoft.Win32;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Toolkit.Uwp.Notifications;
using Windows.UI.Notifications;
namespace DshPortable
{
    internal sealed partial class LauncherWindow : Form
    {
        private void HandleFailure(int exitCode, string message)
        {
            AppendStartupTrace("native-host", "startup-failed", new Dictionary<string, object> { { "exitCode", exitCode } });
            startupTraceActive = false;
            operationRunning = false;
            if (String.Equals(
                Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_PREFLIGHT"),
                "1",
                StringComparison.Ordinal))
            {
                WriteNonInteractiveDiagnostic(message);
                Environment.ExitCode = exitCode != 0 ? exitCode : 1;
                allowClose = true;
                DisposeTrayIcon();
                Close();
                return;
            }
            if (nonInteractive)
            {
                WriteNonInteractiveDiagnostic(message);
                Environment.ExitCode = exitCode != 0 ? exitCode : 1;
                allowClose = true;
                Close();
                return;
            }
            ShowFailure(message);
        }

        private static void WriteNonInteractiveDiagnostic(string message)
        {
            string filename = Environment.GetEnvironmentVariable("DSH_PORTABLE_LAUNCHER_DIAGNOSTIC");
            if (string.IsNullOrEmpty(filename)) return;
            try { File.WriteAllText(filename, message ?? string.Empty, Encoding.UTF8); }
            catch { }
        }

        private Tuple<int, string> InvokePortableCli(string[] actionArgs)
        {
            return InvokePortableCli(actionArgs, null);
        }

        private Tuple<int, string> InvokePortableCli(string[] actionArgs, Action<string> progressCallback)
        {
            return InvokePortableCli(actionArgs, progressCallback, CancellationToken.None);
        }

        private Tuple<int, string> InvokePortableCli(string[] actionArgs, Action<string> progressCallback, CancellationToken cancellationToken)
        {
            bool prepareFiles = actionArgs.Length > 0 && actionArgs[0] == "prepare-update-files";
            if (prepareFiles) cancellationToken.ThrowIfCancellationRequested();
            string node = Path.Combine(root, "runtime", "node", "node.exe");
            string runtimeEntry = Path.Combine(root, "launcher", "runtime-entry.mjs");
            string cli = Path.Combine(root, "launcher", "portable-cli.mjs");
            if (!File.Exists(node) || !File.Exists(runtimeEntry) || !File.Exists(cli))
                throw new InvalidOperationException(L(
                    "DSH-Portable 文件夹不完整。请完整解压后再启动。",
                    "This DSH-Portable folder is incomplete. Extract the entire package before starting it."));

            StringBuilder arguments = new StringBuilder(QuoteArgument(runtimeEntry));
            arguments.Append(" ").Append(QuoteArgument(Path.GetFileName(cli)));
            foreach (string item in actionArgs) arguments.Append(" ").Append(QuoteArgument(item));
            if (!String.Equals(environmentId, "default", StringComparison.Ordinal)
                && !actionArgs.Any(item => String.Equals(item, "--environment", StringComparison.OrdinalIgnoreCase)))
                arguments.Append(" --environment ").Append(QuoteArgument(environmentId));
            ProcessStartInfo start = new ProcessStartInfo
            {
                FileName = node,
                Arguments = arguments.ToString(),
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = prepareFiles,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            string baseStateRoot = PortableSettingsStore.ResolveBaseStateRoot(stateRoot, environmentId);
            start.EnvironmentVariables["DSH_PORTABLE_STATE_ROOT"] = baseStateRoot;
            start.EnvironmentVariables["DSH_PORTABLE_BASE_STATE_ROOT"] = baseStateRoot;
            if (PortableSettingsStore.IsPortableFolderCacheEnabled(root, baseStateRoot)
                && (!start.EnvironmentVariables.ContainsKey("DSH_PORTABLE_DATA_ROOT")
                    || String.IsNullOrWhiteSpace(start.EnvironmentVariables["DSH_PORTABLE_DATA_ROOT"])))
            {
                start.EnvironmentVariables["DSH_PORTABLE_DATA_ROOT"] = Path.Combine(baseStateRoot, "data", "cache");
            }
            string command = actionArgs.Length > 0 ? actionArgs[0] : String.Empty;
            if (!String.Equals(command, "start", StringComparison.Ordinal))
            {
                string customMirror = PortableSettingsStore.ReadCustomUpdateMirror(baseStateRoot);
                if (!String.IsNullOrEmpty(customMirror)
                    && (!start.EnvironmentVariables.ContainsKey("DSH_PORTABLE_UPDATE_MIRRORS")
                        || String.IsNullOrWhiteSpace(start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"])))
                {
                    start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"] = customMirror;
                }
            }
            // Only the preparation process gets this default. runtime-entry
            // clears it before starting the core or plugin helpers.
            if (actionArgs.Length > 0 && actionArgs[0] == "start"
                && !start.EnvironmentVariables.ContainsKey("UV_THREADPOOL_SIZE"))
            {
                start.EnvironmentVariables["UV_THREADPOOL_SIZE"] = "16";
                start.EnvironmentVariables["DSH_PORTABLE_PREPARATION_POOL"] = "16";
            }
            if (startupTraceActive)
            {
                start.EnvironmentVariables["DSH_PORTABLE_STARTUP_ID"] = startupId;
                start.EnvironmentVariables["DSH_PORTABLE_STARTUP_STARTED_AT"] = startupStartedAt.ToString(CultureInfo.InvariantCulture);
            }

            using (Process process = Process.Start(start))
            using (CancellationTokenRegistration cancellation = prepareFiles
                ? cancellationToken.Register(delegate {
                    // Only this held download child accepts graceful cancellation.
                    try
                    {
                        byte[] request = Encoding.ASCII.GetBytes("cancel\n");
                        process.StandardInput.BaseStream.Write(request, 0, request.Length);
                        process.StandardInput.BaseStream.Flush();
                    }
                    catch (IOException) { }
                    catch (InvalidOperationException) { }
                })
                : default(CancellationTokenRegistration))
            {
                Task<string> stderr = process.StandardError.ReadToEndAsync();
                List<string> stdout = new List<string>();
                string line;
                while ((line = process.StandardOutput.ReadLine()) != null)
                {
                    string progressType = JsonString(line, "type");
                    if (progressCallback != null && (progressType == "update-progress" || progressType == "startup-progress")) progressCallback(line);
                    else if (!String.IsNullOrWhiteSpace(line)) stdout.Add(line);
                }
                process.WaitForExit();
                stderr.Wait();
                string rawMessage = (stderr.Result + Environment.NewLine + String.Join(Environment.NewLine, stdout)).Trim();
                string message = process.ExitCode == 0 ? rawMessage : RedactSensitiveText(rawMessage);
                return Tuple.Create(process.ExitCode, message);
            }
        }

        private void ShowFailure(string message)
        {
            string headline = IsStopCommand(launcherArgs)
                ? L("DeepSeek Harness 停止失败。", "DeepSeek Harness could not stop.")
                : L("DeepSeek Harness 启动失败。", "DeepSeek Harness could not start.");
            bool sharedFilesBusy = desktopStart && (message ?? String.Empty).Split('\n').Any(line =>
                JsonString(line, "type") == "portable-error" && JsonString(line, "code") == "SHARED_COMPONENTS_BUSY");
            string details = sharedFilesBusy
                ? L("另一个 Portable 环境正在使用共享文件。请等待该操作完成，然后关闭此窗口并重新启动 Portable。",
                    "Another Portable environment is using shared files. Wait for it to finish, then close this window and reopen Portable.")
                : message ?? string.Empty;
            PresentFailureSurface(headline, details, hideWebView: true, bringToFront: false);
        }

        private void ShowShutdownFailure(string message)
        {
            string launcherLog = Path.Combine(ResolveLauncherLogDirectory(), "launcher.log");
            string details = (message ?? string.Empty) + "\r\n\r\n" + L("日志 / Log: ", "Log: ") + launcherLog;
            PresentFailureSurface(
                L("DeepSeek Harness 停止失败。", "DeepSeek Harness could not stop."),
                details,
                hideWebView: false,
                bringToFront: true);
        }

        private void PresentFailureSurface(string headline, string details, bool hideWebView, bool bringToFront)
        {
            operationRunning = false;
            if (hideWebView && !hiddenForAutomation)
            {
                ShowInTaskbar = true;
                Opacity = 1;
            }
            launchPanel.Visible = true;
            if (hideWebView) webView.Visible = false;
            if (bringToFront) launchPanel.BringToFront();
            activityRing.Visible = false;

            int dpi = DeviceDpi > 0 ? DeviceDpi : 96;
            if (!desktopStart) ClientSize = new Size(DesktopTitleStrip.ScalePixels(640, dpi), DesktopTitleStrip.ScalePixels(360, dpi));
            int contentWidth = DesktopTitleStrip.ScalePixels(584, dpi);
            int contentHeight = DesktopTitleStrip.ScalePixels(304, dpi);
            launchContent.Size = new Size(contentWidth, contentHeight);
            CenterLaunchContent();
            MinimumSize = desktopStart ? new Size(900, 620) : Size.Empty;
            FormBorderStyle = desktopStart ? FormBorderStyle.Sizable : FormBorderStyle.FixedDialog;
            MaximizeBox = desktopStart;
            MinimizeBox = desktopStart;

            RestoreFailureIdentity();

            int padX = DesktopTitleStrip.ScalePixels(24, dpi);
            int textX = productLabel.Left;
            int textWidth = productLabel.Width;
            int statusY = productLabel.Bottom + DesktopTitleStrip.ScalePixels(4, dpi);
            int statusHeight = Math.Max(
                DesktopTitleStrip.ScalePixels(28, dpi),
                DesktopTitleStrip.MeasureText(statusLabel, headline, statusLabel.Font).Height + DesktopTitleStrip.ScalePixels(4, dpi));
            statusLabel.AutoEllipsis = false;
            statusLabel.Location = new Point(textX, statusY);
            statusLabel.Size = new Size(textWidth, statusHeight);
            statusLabel.Text = headline;
            statusLabel.ForeColor = Color.FromArgb(178, 38, 38);

            int buttonHeight = DesktopTitleStrip.ScalePixels(32, dpi);
            int buttonY = contentHeight - padX - buttonHeight;
            int detailsTop = Math.Max(productIcon.Bottom, statusLabel.Bottom) + DesktopTitleStrip.ScalePixels(14, dpi);
            int detailsHeight = Math.Max(DesktopTitleStrip.ScalePixels(96, dpi), buttonY - detailsTop - DesktopTitleStrip.ScalePixels(12, dpi));
            detailsBox.Location = new Point(padX, detailsTop);
            detailsBox.Size = new Size(contentWidth - padX * 2, detailsHeight);
            detailsBox.Text = details;
            detailsBox.Visible = true;

            int copyWidth = Math.Max(
                DesktopTitleStrip.ScalePixels(128, dpi),
                DesktopTitleStrip.MeasureText(copyButton, copyButton.Text, copyButton.Font).Width + DesktopTitleStrip.ScalePixels(24, dpi));
            int closeWidth = Math.Max(
                DesktopTitleStrip.ScalePixels(92, dpi),
                DesktopTitleStrip.MeasureText(closeButton, closeButton.Text, closeButton.Font).Width + DesktopTitleStrip.ScalePixels(24, dpi));
            copyButton.Location = new Point(padX, buttonY);
            copyButton.Size = new Size(copyWidth, buttonHeight);
            copyButton.Visible = true;
            closeButton.Location = new Point(contentWidth - padX - closeWidth, buttonY);
            closeButton.Size = new Size(closeWidth, buttonHeight);
            closeButton.Visible = true;
            AcceptButton = closeButton;
            ActiveControl = closeButton;
        }

        private void RestoreFailureIdentity()
        {
            desktopLoadingActive = false;
            int dpi = DeviceDpi > 0 ? DeviceDpi : 96;
            int iconSize = DesktopTitleStrip.ScalePixels(40, dpi);
            int padX = DesktopTitleStrip.ScalePixels(24, dpi);
            int padY = DesktopTitleStrip.ScalePixels(20, dpi);
            int textX = padX + iconSize + DesktopTitleStrip.ScalePixels(16, dpi);
            int textWidth = Math.Max(DesktopTitleStrip.ScalePixels(360, dpi), launchContent.Width - textX - padX);
            productIcon.Visible = true;
            productIcon.Location = new Point(padX, padY);
            productIcon.Size = new Size(iconSize, iconSize);
            productLabel.Text = "DeepSeek Harness";
            productLabel.TextAlign = ContentAlignment.MiddleLeft;
            if (failureTitleFont == null) failureTitleFont = new Font("Segoe UI Semibold", 14F, FontStyle.Bold, GraphicsUnit.Point);
            if (failureStatusFont == null) failureStatusFont = new Font("Segoe UI", 10F, FontStyle.Regular, GraphicsUnit.Point);
            productLabel.Font = failureTitleFont;
            int titleHeight = Math.Max(
                DesktopTitleStrip.ScalePixels(30, dpi),
                DesktopTitleStrip.MeasureText(productLabel, productLabel.Text, productLabel.Font).Height + DesktopTitleStrip.ScalePixels(4, dpi));
            productLabel.Location = new Point(textX, DesktopTitleStrip.ScalePixels(18, dpi));
            productLabel.Size = new Size(textWidth, titleHeight);
            statusLabel.TextAlign = ContentAlignment.MiddleLeft;
            statusLabel.Font = failureStatusFont;
        }
    }
}
