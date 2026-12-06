using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using DshPortable;

namespace DshPortableBootstrap
{
    internal sealed partial class BootstrapInstaller
    {
        private void WaitForPortableWebViewRelease()
        {
            string dataRoot = ResolvePortableWebViewDataRoot();
            if (String.IsNullOrEmpty(dataRoot)) return;
            string script =
                "$root=$env:DSH_PORTABLE_WEBVIEW_ROOT; " +
                "@(Get-CimInstance Win32_Process -Filter \"Name = 'msedgewebview2.exe'\" -ErrorAction Stop | " +
                "Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($root,[System.StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count";
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
            DateTime deadline = DateTime.UtcNow.AddSeconds(8);
            do
            {
                try
                {
                    ProcessStartInfo start = new ProcessStartInfo
                    {
                        FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
                        Arguments = "-NoProfile -NonInteractive -EncodedCommand " + encoded,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                    };
                    start.EnvironmentVariables["DSH_PORTABLE_WEBVIEW_ROOT"] = dataRoot;
                    using (Process process = Process.Start(start))
                    {
                        Task<string> output = process.StandardOutput.ReadToEndAsync();
                        Task<string> error = process.StandardError.ReadToEndAsync();
                        if (!process.WaitForExit(5000))
                        {
                            try { process.Kill(); } catch { }
                            return;
                        }
                        Task.WaitAll(output, error);
                        int count;
                        if (process.ExitCode != 0 || !Int32.TryParse(output.Result.Trim(), out count)) return;
                        if (count == 0) return;
                    }
                }
                catch { return; }
                Thread.Sleep(250);
            }
            while (DateTime.UtcNow < deadline);
        }

        private string ResolvePortableDataRootForWebView()
        {
            string configured = Environment.GetEnvironmentVariable("DSH_PORTABLE_DATA_ROOT");
            if (!String.IsNullOrWhiteSpace(configured))
            {
                if (!Path.IsPathRooted(configured))
                    throw new InvalidOperationException("DSH_PORTABLE_DATA_ROOT must be an absolute path.");
                return Path.GetFullPath(configured).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            }
            string baseStateRoot = ResolveProductStateRoot();
            if (PortableSettingsStore.IsPortableFolderCacheEnabled(options.Destination, baseStateRoot))
                return Path.Combine(baseStateRoot, "data", "cache");
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DSH-Portable");
        }

        private string ResolvePortableWebViewDataRoot()
        {
            if (File.Exists(Path.Combine(options.Destination, "installed-mode.json")))
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DeepSeek-Herness", "data", "webview2");
            string identityPath = Path.Combine(options.Destination, "data", "portable-instance.id");
            if (!File.Exists(identityPath)) return null;
            string identity;
            try { identity = File.ReadAllText(identityPath, Encoding.ASCII).Trim().ToLowerInvariant(); }
            catch { return null; }
            if (!Regex.IsMatch(identity, "^[0-9a-f]{32}$", RegexOptions.CultureInvariant)) return null;
            string fullRoot = Path.GetFullPath(options.Destination).ToUpperInvariant();
            string locationKey;
            using (SHA256 hash = SHA256.Create())
            {
                byte[] digest = hash.ComputeHash(Encoding.UTF8.GetBytes(fullRoot));
                locationKey = BitConverter.ToString(digest, 0, 16).Replace("-", "").ToLowerInvariant();
            }
            return Path.Combine(
                ResolvePortableDataRootForWebView(),
                "webview2", identity, locationKey);
        }

        private static bool HasRunningLauncher(string launcher)
        {
            string expected = Path.GetFullPath(launcher);
            foreach (Process process in Process.GetProcessesByName("DeepSeek-Herness"))
            {
                try
                {
                    if (String.Equals(Path.GetFullPath(process.MainModule.FileName), expected, StringComparison.OrdinalIgnoreCase)) return true;
                }
                catch { }
                finally { process.Dispose(); }
            }
            return false;
        }

        private void ResetManagedProfileModuleFallback()
        {
            string fallback = Path.Combine(ResolveProductStateRoot(), "data", "dsh-home", "profiles", "node_modules");
            if (!Directory.Exists(fallback) && !File.Exists(fallback)) return;
            if (Directory.Exists(fallback)) TryDeleteDirectory(fallback);
            else TryDeleteFile(fallback);
            if (Directory.Exists(fallback) || File.Exists(fallback))
                throw new IOException(BootstrapText.L("无法刷新 DSH profile 的可再生模块映射；没有替换程序文件。", "The regenerable DSH profile module mapping could not be refreshed. No program files were replaced."));
        }

        private void PreserveBundledWebViewRuntime(string extracted)
        {
            string source = Path.Combine(options.Destination, "runtime", "webview2");
            string target = Path.Combine(extracted, "runtime", "webview2");
            // A standard update must not silently remove the offline browser.
            // A newly bundled runtime takes precedence; copies stay in staging
            // so rollback retains the original complete installation.
            if (!Directory.Exists(source) || Directory.Exists(target)) return;
            CopyBundledRuntimeDirectory(source, target);
        }

        private static void CopyBundledRuntimeDirectory(string source, string target)
        {
            if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Bundled browser runtime must not contain directory links.");
            Directory.CreateDirectory(target);
            foreach (string file in Directory.GetFiles(source))
            {
                if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("Bundled browser runtime must not contain file links.");
                File.Copy(file, Path.Combine(target, Path.GetFileName(file)), false);
            }
            foreach (string directory in Directory.GetDirectories(source))
                CopyBundledRuntimeDirectory(directory, Path.Combine(target, Path.GetFileName(directory)));
        }
    }
}
