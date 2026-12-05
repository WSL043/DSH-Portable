using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Net;
using System.Net.Http;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

[assembly: System.Reflection.AssemblyTitle("DSH-Portable")]
[assembly: System.Reflection.AssemblyDescription("Lightweight downloader for DSH-Portable")]
[assembly: System.Reflection.AssemblyCompany("WSL043")]
[assembly: System.Reflection.AssemblyProduct("DSH-Portable")]
[assembly: System.Reflection.AssemblyCopyright("Copyright © WSL043 2026")]
[assembly: System.Reflection.AssemblyVersion("0.9.17.65534")]
[assembly: System.Reflection.AssemblyFileVersion("0.9.17.65534")]

namespace DshPortableBootstrap
{
    internal sealed class BootstrapActivityRing : Control
    {
        private readonly System.Windows.Forms.Timer animationTimer;
        private bool indeterminate = true;
        private int value;
        private int rotation;

        internal BootstrapActivityRing()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
            TrackColor = Color.FromArgb(226, 228, 232);
            IndicatorColor = Color.FromArgb(27, 28, 30);
            animationTimer = new System.Windows.Forms.Timer { Interval = 16, Enabled = true };
            animationTimer.Tick += delegate { rotation = (rotation + 7) % 360; Invalidate(); };
        }

        internal Color TrackColor { get; set; }
        internal Color IndicatorColor { get; set; }

        internal bool Indeterminate
        {
            get { return indeterminate; }
            set { indeterminate = value; animationTimer.Enabled = value && Visible; Invalidate(); }
        }

        internal int Value
        {
            get { return value; }
            set { this.value = Math.Max(0, Math.Min(100, value)); Invalidate(); }
        }

        protected override void OnPaint(PaintEventArgs eventArgs)
        {
            base.OnPaint(eventArgs);
            eventArgs.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            float stroke = 2F;
            float diameter = Math.Max(2F, Math.Min(Width, Height) - stroke - 1F);
            RectangleF bounds = new RectangleF((Width - diameter) / 2F, (Height - diameter) / 2F, diameter, diameter);
            using (Pen track = new Pen(TrackColor, stroke)) eventArgs.Graphics.DrawEllipse(track, bounds);
            float sweep = indeterminate ? 72F : value >= 100 ? 359.9F : Math.Max(0F, 360F * value / 100F);
            if (sweep > 0F)
            {
                using (Pen indicator = new Pen(IndicatorColor, stroke))
                {
                    indicator.StartCap = LineCap.Round;
                    indicator.EndCap = LineCap.Round;
                    eventArgs.Graphics.DrawArc(indicator, bounds, indeterminate ? rotation - 90F : -90F, sweep);
                }
            }
        }

        protected override void OnVisibleChanged(EventArgs eventArgs)
        {
            base.OnVisibleChanged(eventArgs);
            animationTimer.Enabled = Visible && indeterminate;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) animationTimer.Dispose();
            base.Dispose(disposing);
        }
    }

    // Public GitHub proxies used only when github.com cannot be reached. Metadata from a mirror must carry a valid
    // ECDSA P-256 release signature, and archives are checked against the SHA-256 in that signed metadata, so a mirror
    // can fail but cannot change what is installed. Keep in step with launcher/update-mirrors.mjs and update-signature.mjs.
    internal static class UpdateMirrors
    {
        private static readonly string[] DefaultPrefixes = new string[]
        {
            "https://gh-proxy.com/", "https://ghfast.top/", "https://ghproxy.net/", "https://gh.llkk.cc/"
        };
        private static readonly Regex ReleaseAsset = new Regex(
            @"^https://github\.com/WSL043/DSH-Portable(?:-Updates)?/releases/download/[^/?#]+/[^/?#]+$",
            RegexOptions.CultureInvariant);
        private const string PublicKeyX = "0d2eb3e1976e1a6dfb122f6a8a5c78297533bcf89f877ecc5ac75c47214ce7aa";
        private const string PublicKeyY = "1ea010ffa67b7d5784bba7dfc47b3618fe73a5e7e7ce952aadb9afaaa4fac7de";

        internal static string[] Prefixes()
        {
            string configured = (Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS") ?? String.Empty).Trim();
            if (Regex.IsMatch(configured, "^(off|none|0|false)$", RegexOptions.IgnoreCase)) return new string[0];
            if (configured.Length == 0) return DefaultPrefixes;
            System.Collections.Generic.List<string> list = new System.Collections.Generic.List<string>();
            foreach (string item in configured.Split(','))
            {
                string value = item.Trim();
                if (!value.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) continue;
                list.Add(value.EndsWith("/") ? value : value + "/");
            }
            return list.ToArray();
        }

        internal static string ReadCustomMirrorFromSettings(string stateRoot)
        {
            if (String.IsNullOrWhiteSpace(stateRoot)) return String.Empty;
            try
            {
                string settingsPath = Path.Combine(stateRoot, "data", "launcher-settings.json");
                if (!File.Exists(settingsPath)) return String.Empty;
                string content = File.ReadAllText(settingsPath, Encoding.UTF8);
                Match match = Regex.Match(content, "\"customUpdateMirror\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.CultureInvariant);
                if (!match.Success) return String.Empty;
                string candidate = match.Groups[1].Value.Trim();
                Uri parsed;
                if (!Uri.TryCreate(candidate, UriKind.Absolute, out parsed)) return String.Empty;
                if (parsed.Scheme != Uri.UriSchemeHttps || !String.IsNullOrEmpty(parsed.UserInfo)
                    || !String.IsNullOrEmpty(parsed.Query) || !String.IsNullOrEmpty(parsed.Fragment)) return String.Empty;
                string normalized = parsed.AbsoluteUri;
                return normalized.EndsWith("/") ? normalized : normalized + "/";
            }
            catch
            {
                return String.Empty;
            }
        }

        internal static System.Collections.Generic.List<string> RoutesFor(string url)
        {
            System.Collections.Generic.List<string> routes = new System.Collections.Generic.List<string>();
            if (String.IsNullOrEmpty(url) || !ReleaseAsset.IsMatch(url)) return routes;
            foreach (string prefix in Prefixes()) routes.Add(prefix + url);
            return routes;
        }

        private static byte[] FromHex(string hex)
        {
            byte[] bytes = new byte[hex.Length / 2];
            for (int index = 0; index < bytes.Length; index++) bytes[index] = Convert.ToByte(hex.Substring(index * 2, 2), 16);
            return bytes;
        }

        internal static bool VerifySignature(byte[] data, string signatureBase64)
        {
            try
            {
                byte[] signature = Convert.FromBase64String((signatureBase64 ?? String.Empty).Trim());
                if (signature.Length != 64) return false;
                // BCRYPT_ECCKEY_BLOB for an ECDSA P-256 public key: magic "ECS1", key length 32, then X and Y.
                byte[] blob = new byte[8 + 64];
                blob[0] = 0x45; blob[1] = 0x43; blob[2] = 0x53; blob[3] = 0x31; blob[4] = 32;
                Array.Copy(FromHex(PublicKeyX), 0, blob, 8, 32);
                Array.Copy(FromHex(PublicKeyY), 0, blob, 40, 32);
                using (CngKey key = CngKey.Import(blob, CngKeyBlobFormat.EccPublicBlob))
                using (ECDsaCng verifier = new ECDsaCng(key))
                {
                    verifier.HashAlgorithm = CngAlgorithm.Sha256;
                    return verifier.VerifyData(data, signature);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }
    }

    internal static class BootstrapText
    {
        private static string UiLanguage = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
        private static readonly Dictionary<string, Dictionary<string, string>> Locales = LoadLocales();

        private static Dictionary<string, Dictionary<string, string>> LoadLocales()
        {
            using (Stream stream = typeof(BootstrapText).Assembly.GetManifestResourceStream("DSH.Portable.Locales"))
            {
                if (stream == null) return new Dictionary<string, Dictionary<string, string>>();
                return (Dictionary<string, Dictionary<string, string>>)new DataContractJsonSerializer(
                    typeof(Dictionary<string, Dictionary<string, string>>),
                    new DataContractJsonSerializerSettings { UseSimpleDictionaryFormat = true }).ReadObject(stream);
            }
        }

        internal static void SetLanguage(string language)
        {
            if (String.IsNullOrEmpty(language) || language.Length > 35)
                throw new ArgumentException("Unsupported updater language.");
            string[] parts = language.Split('-');
            string normalized = parts[0].ToLowerInvariant();
            if (Array.IndexOf(new[] { "en", "zh", "ja", "es", "fr", "de", "ru", "pt" }, normalized) < 0)
                throw new ArgumentException("Unsupported updater language.");
            foreach (string part in parts)
            {
                if (part.Length == 0 || part.Length > 8) throw new ArgumentException("Unsupported updater language.");
                foreach (char c in part)
                    if (!(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9'))
                        throw new ArgumentException("Unsupported updater language.");
            }
            UiLanguage = normalized;
        }

        internal static string L(string chinese, string english)
        {
            Dictionary<string, string> dictionary;
            string value;
            if (Locales.TryGetValue(UiLanguage, out dictionary) && dictionary.TryGetValue(english, out value)) return value;
            return String.Equals(UiLanguage, "zh", StringComparison.OrdinalIgnoreCase) ? chinese : english;
        }
    }

    [DataContract]
    internal sealed class PortableManifest
    {
        [DataMember(Name = "schemaVersion")]
        public int SchemaVersion { get; set; }

        [DataMember(Name = "version")]
        public string Version { get; set; }

        [DataMember(Name = "dshVersion")]
        public string DshVersion { get; set; }

        [DataMember(Name = "shellContract")]
        public int ShellContract { get; set; }

        [DataMember(Name = "nodeVersion")]
        public string NodeVersion { get; set; }

        [DataMember(Name = "payloads")]
        public PortablePayloads Payloads { get; set; }
    }

    [DataContract]
    internal sealed class PortablePayloads
    {
        [DataMember(Name = "windowsX64")]
        public PortablePayload WindowsX64 { get; set; }
    }

    [DataContract]
    internal sealed class PortablePayload
    {
        [DataMember(Name = "filename")]
        public string Filename { get; set; }

        [DataMember(Name = "url")]
        public string Url { get; set; }

        [DataMember(Name = "sha256")]
        public string Sha256 { get; set; }

        [DataMember(Name = "bytes")]
        public long Bytes { get; set; }
    }

    [DataContract]
    internal sealed class InstalledComponents
    {
        [DataMember(Name = "portableVersion")]
        public string PortableVersion { get; set; }

        [DataMember(Name = "dshVersion")]
        public string DshVersion { get; set; }

        [DataMember(Name = "dshCommit")]
        public string DshCommit { get; set; }

        [DataMember(Name = "dshChannel")]
        public string DshChannel { get; set; }

        [DataMember(Name = "runtimeLayout")]
        public string RuntimeLayout { get; set; }

        [DataMember(Name = "nodeVersion")]
        public string NodeVersion { get; set; }

        [DataMember(Name = "shellContract")]
        public int ShellContract { get; set; }
    }

    [DataContract]
    internal sealed class BootstrapResult
    {
        [DataMember(Name = "status")]
        public string Status { get; set; }

        [DataMember(Name = "version", EmitDefaultValue = false)]
        public string Version { get; set; }

        [DataMember(Name = "destination")]
        public string Destination { get; set; }

        [DataMember(Name = "message", EmitDefaultValue = false)]
        public string Message { get; set; }
    }

    [DataContract]
    internal sealed class InstalledModeDefinition
    {
        [DataMember(Name = "schemaVersion")]
        public int SchemaVersion { get; set; }

        [DataMember(Name = "stateRoot")]
        public string StateRoot { get; set; }
    }

    [DataContract]
    internal sealed class UpdateOutcome
    {
        [DataMember(Name = "schemaVersion")]
        public int SchemaVersion { get; set; }

        [DataMember(Name = "status")]
        public string Status { get; set; }

        [DataMember(Name = "targetVersion", EmitDefaultValue = false)]
        public string TargetVersion { get; set; }

        [DataMember(Name = "restoredVersion", EmitDefaultValue = false)]
        public string RestoredVersion { get; set; }

        [DataMember(Name = "recordedAt")]
        public string RecordedAt { get; set; }

        [DataMember(Name = "message", EmitDefaultValue = false)]
        public string Message { get; set; }
    }

    [DataContract]
    internal sealed class SavedPortableProcess
    {
        [DataMember(Name = "pid")] public int Pid { get; set; }
    }

    [DataContract]
    internal sealed class FullUpdateTransaction
    {
        [DataMember(Name = "schemaVersion")] public int SchemaVersion { get; set; }
        [DataMember(Name = "operationId")] public string OperationId { get; set; }
        [DataMember(Name = "destination")] public string Destination { get; set; }
        [DataMember(Name = "phase")] public string Phase { get; set; }
        [DataMember(Name = "targetVersion")] public string TargetVersion { get; set; }
        [DataMember(Name = "previousVersion")] public string PreviousVersion { get; set; }
        [DataMember(Name = "offline")] public bool Offline { get; set; }
        [DataMember(Name = "oldEntries")] public string[] OldEntries { get; set; }
        [DataMember(Name = "newEntries")] public string[] NewEntries { get; set; }
    }

    internal sealed class BootstrapOptions
    {
        internal const string DefaultManifestUrl = "https://github.com/WSL043/DSH-Portable/releases/download/update-channel-stable/portable-manifest.json";
        internal const string OfflineDownloadUrl = "https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64-offline.zip";

        internal string ManifestUrl = DefaultManifestUrl;
        internal string OfflineManifest;
        internal string Destination;
        internal string ResultFile;
        internal bool AllowHttp;
        internal bool NoLaunch;
        internal bool UpgradeExisting;
        internal Rectangle? HandoffBounds;
        internal bool DarkTheme;
        internal bool DestinationExplicit;
        internal bool ShowHelp;

        internal static string HelpText()
        {
            string executable = Path.GetFileName(Application.ExecutablePath);
            return BootstrapText.L(
                "DSH-Portable 下载器和更新器\r\n\r\n"
                + "用法：\r\n  " + executable + " [选项]\r\n\r\n"
                + "选项：\r\n"
                + "  --destination <路径>  选择 DSH-Portable 保存位置\r\n"
                + "  --no-launch           准备完成后不启动 DSH-Portable\r\n"
                + "  --manifest-file <路径> 从本地签名清单和同目录 ZIP 离线安装\r\n"
                + "  --help, -h, /?        显示此帮助\r\n\r\n"
                + "不带选项启动时，可以在窗口中选择保存位置。",
                "DSH-Portable downloader and updater\r\n\r\n"
                + "Usage:\r\n  " + executable + " [options]\r\n\r\n"
                + "Options:\r\n"
                + "  --destination <path>  Choose where to keep DSH-Portable\r\n"
                + "  --no-launch           Do not start DSH-Portable when ready\r\n"
                + "  --manifest-file <path> Install using a local signed manifest and adjacent ZIP\r\n"
                + "  --help, -h, /?        Show this help\r\n\r\n"
                + "With no options, choose the destination in the window.");
        }

        internal static BootstrapOptions Parse(string[] args)
        {
            BootstrapOptions options = new BootstrapOptions();
            bool remoteManifestExplicit = false;
            string executableDirectory = Path.GetDirectoryName(Application.ExecutablePath);
            options.Destination = Path.Combine(executableDirectory, "DSH-Portable");

            for (int index = 0; index < args.Length; index += 1)
            {
                string argument = args[index];
                if (argument == "--help" || argument == "-h" || argument == "/?") options.ShowHelp = true;
                else if (argument == "--allow-http") options.AllowHttp = true;
                else if (argument == "--no-launch") options.NoLaunch = true;
                else if (argument == "--upgrade-existing") options.UpgradeExisting = true;
                else if (argument == "--language") BootstrapText.SetLanguage(RequireValue(args, ref index, argument));
                else if (argument == "--window-bounds")
                {
                    string[] parts = RequireValue(args, ref index, argument).Split(',');
                    int x, y, width, height;
                    if (parts.Length != 4 || !Int32.TryParse(parts[0], out x) || !Int32.TryParse(parts[1], out y)
                        || !Int32.TryParse(parts[2], out width) || !Int32.TryParse(parts[3], out height)
                        || width < 640 || height < 420 || width > 8192 || height > 8192)
                        throw new ArgumentException("--window-bounds requires x,y,width,height.");
                    options.HandoffBounds = new Rectangle(x, y, width, height);
                }
                else if (argument == "--theme")
                {
                    string theme = RequireValue(args, ref index, argument);
                    if (theme != "dark" && theme != "light") throw new ArgumentException("--theme requires dark or light.");
                    options.DarkTheme = theme == "dark";
                }
                else if (argument == "--manifest") { options.ManifestUrl = RequireValue(args, ref index, argument); remoteManifestExplicit = true; }
                else if (argument == "--manifest-file") options.OfflineManifest = Path.GetFullPath(RequireValue(args, ref index, argument));
                else if (argument == "--destination")
                {
                    options.Destination = RequireValue(args, ref index, argument);
                    options.DestinationExplicit = true;
                }
                else if (argument == "--result") options.ResultFile = RequireValue(args, ref index, argument);
                else throw new ArgumentException(BootstrapText.L(
                    "未知选项：" + argument + "。请使用 --help 查看帮助。",
                    "Unknown option: " + argument + ". Use --help for usage."));
            }

            options.Destination = Path.GetFullPath(options.Destination);
            if (options.OfflineManifest != null && remoteManifestExplicit)
                throw new ArgumentException("Choose either --manifest or --manifest-file.");
            return options;
        }

        private static string RequireValue(string[] args, ref int index, string option)
        {
            if (index + 1 >= args.Length || String.IsNullOrWhiteSpace(args[index + 1]))
                throw new ArgumentException(option + " requires a value.");
            index += 1;
            return args[index];
        }
    }

    internal sealed class BootstrapInstaller
    {
        private const uint GenericWrite = 0x40000000;
        private const uint FileShareRead = 0x00000001;
        private const uint CreateAlways = 2;
        private const uint FileAttributeNormal = 0x00000080;
        private const uint FileAttributeDirectory = 0x00000010;
        private const uint FileAttributeReadOnly = 0x00000001;
        private const uint FileAttributeReparsePoint = 0x00000400;
        private const uint InvalidFileAttributes = 0xffffffff;
        private const int ErrorFileNotFound = 2;
        private const int ErrorPathNotFound = 3;
        private const int ErrorNoMoreFiles = 18;
        private const int ErrorAlreadyExists = 183;
        private static readonly IntPtr InvalidFindHandle = new IntPtr(-1);

        private sealed class SemanticVersion
        {
            internal long Major;
            internal long Minor;
            internal long Patch;
            internal string[] Prerelease;
        }

        private readonly BootstrapOptions options;
        private readonly Action<string> reportStatus;
        private readonly Action<long, long> reportProgress;
        private bool recoveringOfflineUpdate;

        internal BootstrapInstaller(BootstrapOptions options, Action<string> reportStatus, Action<long, long> reportProgress)
        {
            this.options = options;
            this.reportStatus = reportStatus ?? delegate { };
            this.reportProgress = reportProgress ?? delegate { };
        }

        internal async Task<BootstrapResult> ExecuteAsync(CancellationToken cancellationToken)
        {
            options.Destination = NormalizeDestination(options.Destination);
            if (File.Exists(UpdateJournalPath))
            {
                using (FileStream updateLock = AcquireUpdateLock()) return RecoverPendingUpdate();
            }
            return await ExecuteNewAsync(cancellationToken).ConfigureAwait(false);
        }

        private async Task<BootstrapResult> ExecuteNewAsync(CancellationToken cancellationToken)
        {
            bool existingComplete = IsCompletePortable(options.Destination);
            bool offline = !String.IsNullOrEmpty(options.OfflineManifest);
            bool upgradeExisting = options.UpgradeExisting || (offline && existingComplete);
            string installedVersion = existingComplete ? ReadInstalledPortableVersion(options.Destination) : null;
            PortableManifest manifest = null;
            PortablePayload payload = null;

            if (existingComplete && !upgradeExisting)
            {
                if (String.IsNullOrWhiteSpace(installedVersion))
                {
                    reportStatus(BootstrapText.L("现有 DSH-Portable 缺少版本信息，正在直接启动…", "Version information is unavailable. Starting DSH-Portable…"));
                    LaunchIfRequested();
                    return Result("ready", null, "Installed version metadata is unavailable; automatic update was skipped.");
                }

                try
                {
                    ValidateRemoteUri(options.ManifestUrl, options.AllowHttp, "manifest");
                    ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                    reportStatus(BootstrapText.L("正在检查 DSH-Portable 更新…", "Checking for DSH-Portable updates…"));
                    manifest = await DownloadManifestAsync(
                        options.ManifestUrl,
                        cancellationToken,
                        TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                    payload = ValidateManifest(manifest);
                    ValidateRemoteUri(payload.Url, options.AllowHttp, "payload");
                    int compared = ComparePortableVersions(installedVersion, manifest.Version);
                    if (compared >= 0)
                    {
                        reportStatus(BootstrapText.L("DSH-Portable 已是最新版，正在启动…", "DSH-Portable is up to date. Starting…"));
                        LaunchIfRequested();
                        return Result("ready", installedVersion, null);
                    }
                    upgradeExisting = true;
                    reportStatus(BootstrapText.L("发现新版本 " + manifest.Version + "，正在准备安全升级…", "Version " + manifest.Version + " is available. Preparing a safe update…"));
                }
                catch (Exception error)
                {
                    if (error is OperationCanceledException && cancellationToken.IsCancellationRequested) throw;
                    reportStatus(BootstrapText.L("暂时无法检查更新，正在启动现有版本…", "Could not check for updates. Starting the installed version…"));
                    LaunchIfRequested();
                    return Result("ready", installedVersion, FriendlyMessage(error));
                }
            }

            if (Directory.Exists(options.Destination) && !upgradeExisting)
                throw new InvalidOperationException(BootstrapText.L("目标目录已经存在但内容不完整。为避免覆盖数据，请删除该空目录或把下载器移到其他位置后重试。", "The destination folder exists but is incomplete. To protect your data, remove the empty folder or move the downloader elsewhere and try again."));

            if (!offline) ValidateRemoteUri(options.ManifestUrl, options.AllowHttp, "manifest");
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;

            string destinationParent = Path.GetDirectoryName(options.Destination);
            if (String.IsNullOrEmpty(destinationParent)) throw new InvalidOperationException(BootstrapText.L("目标目录无效。", "The destination folder is invalid."));
            Directory.CreateDirectory(destinationParent);

            using (FileStream updateLock = AcquireUpdateLock())
            {
            if (File.Exists(UpdateJournalPath)) return RecoverPendingUpdate();
            if (existingComplete ? !IsCompletePortable(options.Destination)
                || !String.Equals(installedVersion, ReadInstalledPortableVersion(options.Destination), StringComparison.Ordinal)
                : Directory.Exists(options.Destination))
                throw new IOException(BootstrapText.L("安装目录在检查期间发生变化，请重新运行更新器。", "The installation changed while it was being checked. Run the updater again."));
            string operationId = Guid.NewGuid().ToString("N");
            string temporaryArchive = Path.Combine(Path.GetTempPath(), "dsh-portable-" + operationId + ".zip");
            string stagingRoot = Path.Combine(destinationParent, ".dsh-portable-install-" + operationId);

            try
            {
                if (manifest == null || payload == null)
                {
                    reportStatus(BootstrapText.L("正在获取 DSH-Portable 版本信息…", "Getting DSH-Portable version information…"));
                    manifest = offline ? ReadOfflineManifest(options.OfflineManifest)
                        : await DownloadManifestAsync(options.ManifestUrl, cancellationToken).ConfigureAwait(false);
                    payload = ValidateManifest(manifest);
                    ValidateRemoteUri(payload.Url, !offline && options.AllowHttp, "payload");
                }

                if (upgradeExisting && offline && !String.IsNullOrEmpty(manifest.DshVersion))
                {
                    InstalledComponents installedForCheck = ReadInstalledComponents(options.Destination);
                    if (!CanPreserveInstalledCoreOffline(installedForCheck, manifest.ShellContract, manifest.NodeVersion))
                        RequireSameCore(options.Destination, manifest.DshVersion);
                }

                if (offline)
                {
                    reportStatus(BootstrapText.L("正在读取本地更新包…", "Reading the local update package…"));
                    await CopyOfflineArchiveAsync(payload, temporaryArchive, cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    reportStatus(BootstrapText.L("正在下载运行环境，完成后可离线使用…", "Downloading the runtime for offline use…"));
                    await DownloadFileAsync(payload.Url, temporaryArchive, payload.Bytes, cancellationToken).ConfigureAwait(false);
                }

                reportStatus(BootstrapText.L("正在验证下载内容…", "Verifying the download…"));
                string actualHash = ComputeSha256(temporaryArchive);
                if (!String.Equals(actualHash, payload.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException(BootstrapText.L("下载内容校验失败；没有修改目标目录。请重新运行下载器。", "The download failed verification. The destination was not changed. Run the downloader again."));

                reportStatus(BootstrapText.L("正在准备可移动文件夹…", "Preparing the movable folder…"));
                EnsureDirectory(stagingRoot);
                ExtractZipArchive(temporaryArchive, stagingRoot);
                string extracted = Path.Combine(stagingRoot, "DSH-Portable");
                if (!IsCompletePortable(extracted))
                    throw new InvalidDataException(BootstrapText.L("下载包缺少启动器或运行环境；没有修改目标目录。", "The package is missing the launcher or runtime. The destination was not changed."));
                if (upgradeExisting)
                {
                    if (!IsCompletePortable(options.Destination))
                        throw new InvalidOperationException(BootstrapText.L("现有 DSH-Portable 目录不完整；没有修改任何文件。", "The existing DSH-Portable folder is incomplete. No files were changed."));
                    InstalledComponents currentComponents = ReadInstalledComponents(options.Destination);
                    InstalledComponents stagedComponents = ReadInstalledComponents(extracted);
                    if (currentComponents != null && stagedComponents != null
                        && !String.IsNullOrWhiteSpace(currentComponents.DshVersion)
                        && !String.Equals(currentComponents.DshVersion, stagedComponents.DshVersion, StringComparison.Ordinal))
                    {
                        if (!offline)
                        {
                            reportStatus(BootstrapText.L("正在为新版便携包验证当前 DSH 内核…", "Verifying the current DSH core for the new Portable package…"));
                            StageCurrentCore(extracted, Path.Combine(stagingRoot, "core-preparation"), currentComponents.DshVersion, cancellationToken);
                            stagedComponents = ReadInstalledComponents(extracted);
                        }
                        else if (CanPreserveInstalledCoreOffline(currentComponents, stagedComponents.ShellContract, stagedComponents.NodeVersion))
                        {
                            reportStatus(BootstrapText.L("正在保留当前已安装的 DSH 内核…", "Preserving the currently installed DSH core…"));
                            PreserveInstalledCoreOffline(options.Destination, extracted, currentComponents);
                            stagedComponents = ReadInstalledComponents(extracted);
                        }
                    }
                    RequireSameCore(options.Destination, stagedComponents == null ? null : stagedComponents.DshVersion);
                    ValidatePreservedStateRoot();
                    PreserveBundledWebViewRuntime(extracted);
                    reportStatus(BootstrapText.L("正在停止当前版本…", "Stopping the current version…"));
                    StopRunningPortable();
                    RequireSameCore(options.Destination, stagedComponents == null ? null : stagedComponents.DshVersion);
                    reportStatus(BootstrapText.L("正在刷新 DSH profile 模块映射…", "Refreshing the DSH profile module mapping…"));
                    ResetManagedProfileModuleFallback();
                    if (!options.NoLaunch)
                    {
                        reportStatus(BootstrapText.L("正在检查现有数据与新版本的兼容性…", "Checking existing data against the new version…"));
                        try
                        {
                            VerifyStagedPortableCompatibility(extracted, manifest.Version);
                        }
                        catch (Exception compatibilityError)
                        {
                            WriteUpdateOutcome("blocked", manifest.Version, installedVersion, BootstrapText.L(
                                "新版本未通过现有数据兼容性检查，当前版本保持不变。",
                                "The new version did not pass the existing-data compatibility check. The current version was left unchanged."));
                            LaunchIfRequested();
                            throw new InvalidOperationException(BootstrapText.L(
                                "新版本未通过兼容性检查；当前程序文件没有被替换。",
                                "The new version did not pass the compatibility check. Current program files were not replaced."), compatibilityError);
                        }
                    }
                    reportStatus(BootstrapText.L("正在安装新版本并保留个人数据…", "Installing the new version and preserving your data…"));
                    string backupRoot = Path.Combine(destinationParent, ".dsh-portable-backup-" + operationId);
                    FullUpdateTransaction transaction = ReplacePortableTransactionally(extracted, backupRoot, manifest.Version, installedVersion);
                    if (options.NoLaunch)
                    {
                        transaction.Phase = "pending-validation";
                        SaveUpdateTransaction(transaction);
                        WriteUpdateOutcome("pending-validation", manifest.Version, null, PendingValidationMessage());
                        reportStatus(PendingValidationMessage());
                        return Result("pending-validation", manifest.Version, PendingValidationMessage());
                    }
                    try
                    {
                        reportStatus(BootstrapText.L("正在验证新版本工作台…", "Verifying the updated workspace…"));
                        VerifyUpdatedPortableStartup(backupRoot, manifest.Version);
                    }
                    catch (Exception startupError)
                    {
                        reportStatus(BootstrapText.L("新版本启动失败，正在恢复上一版本…", "The updated version could not start. Restoring the previous version…"));
                        RestorePortableTransactionally(transaction);
                        WriteUpdateOutcome("rolled-back", manifest.Version, installedVersion, RolledBackMessage());
                        LaunchIfRequested();
                        throw new InvalidOperationException(RolledBackMessage(), startupError);
                    }
                    CommitUpdateTransaction(transaction);
                    WriteUpdateOutcome("updated", manifest.Version, null, null);
                }
                else
                {
                    if (Directory.Exists(options.Destination))
                        throw new IOException(BootstrapText.L("目标目录在安装过程中被创建；为避免覆盖数据，操作已停止。", "The destination folder was created during installation. The operation stopped to protect its contents."));
                    Directory.Move(extracted, options.Destination);
                }
                reportProgress(payload.Bytes, payload.Bytes);
                reportStatus(upgradeExisting
                    ? BootstrapText.L("DSH-Portable 已更新完成。", "DSH-Portable has been updated.")
                    : BootstrapText.L("DSH-Portable 已准备完成。", "DSH-Portable is ready."));
                if (!upgradeExisting) LaunchIfRequested();
                return Result(upgradeExisting ? "updated" : "installed", manifest.Version, null);
            }
            finally
            {
                TryDeleteFile(temporaryArchive);
                TryDeleteDirectory(stagingRoot);
            }
            }
        }

        private BootstrapResult Result(string status, string version, string message)
        {
            return new BootstrapResult
            {
                Status = status,
                Version = version,
                Destination = options.Destination,
                Message = message,
            };
        }

        internal BootstrapResult Failure(Exception error)
        {
            return Result("failed", null, FriendlyMessage(error));
        }

        internal static bool IsCompletePortable(string root)
        {
            return File.Exists(Path.Combine(root, "DeepSeek-Herness.exe"))
                && File.Exists(Path.Combine(root, "runtime", "node", "node.exe"))
                && File.Exists(Path.Combine(root, "app", "package.json"));
        }

        private static string ReadInstalledPortableVersion(string root)
        {
            InstalledComponents components = ReadInstalledComponents(root);
            return components == null || String.IsNullOrWhiteSpace(components.PortableVersion)
                ? null
                : components.PortableVersion.Trim();
        }

        private static InstalledComponents ReadInstalledComponents(string root)
        {
            string filename = Path.Combine(root, "licenses", "COMPONENTS.json");
            if (!File.Exists(filename)) return null;
            try
            {
                using (FileStream stream = File.OpenRead(filename))
                {
                    DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(InstalledComponents));
                    return (InstalledComponents)serializer.ReadObject(stream);
                }
            }
            catch { return null; }
        }

        private static bool CanPreserveInstalledCoreOffline(InstalledComponents current, int targetShellContract, string targetNodeVersion)
        {
            return current != null
                && !String.IsNullOrWhiteSpace(current.DshVersion)
                && current.ShellContract > 0
                && current.ShellContract == targetShellContract
                && !String.IsNullOrWhiteSpace(current.NodeVersion)
                && String.Equals(current.NodeVersion, targetNodeVersion, StringComparison.Ordinal);
        }

        private static void PreserveInstalledCoreOffline(string destination, string extracted, InstalledComponents current)
        {
            string sourceCapsuleManifest = Path.Combine(destination, "runtime-capsule.json");
            string sourceCapsuleArchive = Path.Combine(destination, "runtime", "DSH-App.dshpack");
            string targetCapsuleManifest = Path.Combine(extracted, "runtime-capsule.json");
            string targetCapsuleArchive = Path.Combine(extracted, "runtime", "DSH-App.dshpack");
            string sourceApp = Path.Combine(destination, "app");
            string targetApp = Path.Combine(extracted, "app");

            if (File.Exists(sourceCapsuleManifest) && File.Exists(sourceCapsuleArchive))
            {
                EnsureDirectory(Path.GetDirectoryName(targetCapsuleArchive));
                File.Copy(sourceCapsuleManifest, targetCapsuleManifest, true);
                File.Copy(sourceCapsuleArchive, targetCapsuleArchive, true);
                if (Directory.Exists(sourceApp))
                {
                    if (Directory.Exists(targetApp)) Directory.Delete(targetApp, true);
                    CopyDirectoryRecursive(sourceApp, targetApp);
                }
            }
            else if (Directory.Exists(sourceApp))
            {
                TryDeleteFile(targetCapsuleManifest);
                TryDeleteFile(targetCapsuleArchive);
                if (Directory.Exists(targetApp)) Directory.Delete(targetApp, true);
                CopyDirectoryRecursive(sourceApp, targetApp);
            }
            else
            {
                throw new InvalidOperationException(BootstrapText.L(
                    "当前安装的 DSH 内核文件不完整，无法在离线更新中保留。",
                    "The currently installed DSH core files are incomplete and cannot be preserved during an offline update."));
            }

            string[] coreLicenses = { "DeepSeek-Harness-LICENSE.txt", "DeepSeek-Harness-THIRD_PARTY_NOTICES.md", "dsh-market-LICENSE.txt", "pnpm-LICENSE.txt" };
            foreach (string name in coreLicenses)
            {
                string sourceLicense = Path.Combine(destination, "licenses", name);
                if (File.Exists(sourceLicense))
                {
                    string targetLicense = Path.Combine(extracted, "licenses", name);
                    EnsureDirectory(Path.GetDirectoryName(targetLicense));
                    File.Copy(sourceLicense, targetLicense, true);
                }
            }

            string stagedComponentsPath = Path.Combine(extracted, "licenses", "COMPONENTS.json");
            string json = File.ReadAllText(stagedComponentsPath, Encoding.UTF8);
            json = ReplaceJsonStringProperty(json, "dshVersion", current.DshVersion);
            if (!String.IsNullOrEmpty(current.DshCommit)) json = ReplaceJsonStringProperty(json, "dshCommit", current.DshCommit);
            if (!String.IsNullOrEmpty(current.DshChannel)) json = ReplaceJsonStringProperty(json, "dshChannel", current.DshChannel);
            if (!String.IsNullOrEmpty(current.RuntimeLayout)) json = ReplaceJsonStringProperty(json, "runtimeLayout", current.RuntimeLayout);
            File.WriteAllText(stagedComponentsPath, json, new UTF8Encoding(false));
        }

        private static string ReplaceJsonStringProperty(string json, string propertyName, string value)
        {
            string escaped = "\"" + (value ?? String.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
            string pattern = "(\"" + Regex.Escape(propertyName) + "\"\\s*:\\s*)(?:\"[^\"\\\\]*(?:\\\\.[^\"\\\\]*)*\"|null)";
            return Regex.Replace(json, pattern, "$1" + escaped.Replace("$", "$$"), RegexOptions.CultureInvariant);
        }

        private static void CopyDirectoryRecursive(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
                File.Copy(file, Path.Combine(targetDir, Path.GetFileName(file)), true);
            foreach (string subDir in Directory.GetDirectories(sourceDir))
                CopyDirectoryRecursive(subDir, Path.Combine(targetDir, Path.GetFileName(subDir)));
        }

        private static void RequireSameCore(string destination, string bundledCore)
        {
            InstalledComponents installed = ReadInstalledComponents(destination);
            if (installed != null && !String.IsNullOrWhiteSpace(installed.DshVersion)
                && String.Equals(installed.DshVersion, bundledCore, StringComparison.Ordinal)) return;
            throw new InvalidOperationException(BootstrapText.L(
                "此便携更新包无法保留当前 DSH 内核，更新已停止。请在内核更新中单独切换版本。",
                "This Portable package cannot keep the current DSH core. The update was stopped. To switch cores, use Core Updates."));
        }

        // The staging child downloads the current core package (about 140 MB), verifies its signature
        // and repacks the capsule. A flat four-minute budget aborts that on slow links before the
        // transactional replace; give it the same half hour the downloader itself allows.
        private const int CorePreparationTimeoutMs = 1800000;

        private static void StageCurrentCore(string extracted, string state, string version, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            EnsureDirectory(state);
            ProcessStartInfo start = new ProcessStartInfo
            {
                FileName = Path.Combine(extracted, "runtime", "node", "node.exe"),
                WorkingDirectory = extracted,
                Arguments = "--input-type=module -",
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardInput = true,
                RedirectStandardError = true,
            };
            start.EnvironmentVariables["DSH_PORTABLE_STAGE_STATE"] = state;
            start.EnvironmentVariables["DSH_PORTABLE_STAGE_CORE"] = version;
            start.EnvironmentVariables["DSH_PORTABLE_RUNTIME_CACHE"] = Path.Combine(state, "cache");
            using (Stream resource = typeof(BootstrapInstaller).Assembly.GetManifestResourceStream("DSH.Portable.StageCore"))
            {
                if (resource == null) throw new InvalidOperationException("The Portable updater is missing its core preparation resource.");
                using (StreamReader script = new StreamReader(resource))
                using (Process process = Process.Start(start))
                using (cancellationToken.Register(delegate { try { process.Kill(); } catch (InvalidOperationException) { } }))
                {
                    Task<string> error = process.StandardError.ReadToEndAsync();
                    process.StandardInput.Write(script.ReadToEnd());
                    process.StandardInput.Close();
                    if (!process.WaitForExit(CorePreparationTimeoutMs))
                    {
                        try { process.Kill(); } catch (InvalidOperationException) { }
                        throw new TimeoutException(BootstrapText.L("当前内核准备超时，未安装更新。", "Current core preparation timed out. The update was not installed."));
                    }
                    cancellationToken.ThrowIfCancellationRequested();
                    if (process.ExitCode != 0)
                        throw new InvalidOperationException(BootstrapText.L(
                            "未能为新版便携包准备当前 DSH 内核，未安装更新。",
                            "Could not prepare the current DSH core for the new Portable package. The update was not installed."),
                            new InvalidOperationException(error.GetAwaiter().GetResult()));
                }
            }
        }

        private static SemanticVersion ParsePortableVersion(string value)
        {
            Match match = Regex.Match(
                value ?? String.Empty,
                @"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$");
            long major;
            long minor;
            long patch;
            if (!match.Success
                || !Int64.TryParse(match.Groups[1].Value, out major)
                || !Int64.TryParse(match.Groups[2].Value, out minor)
                || !Int64.TryParse(match.Groups[3].Value, out patch))
                throw new InvalidDataException((value ?? String.Empty) + " is not a valid semantic version.");

            string[] prerelease = null;
            string rawPrerelease = match.Groups[4].Success ? match.Groups[4].Value : null;
            if (!String.IsNullOrEmpty(rawPrerelease))
            {
                Match portablePreview = Regex.Match(rawPrerelease, @"^rc\.([0-9]+)-portable\.([0-9]+)$");
                prerelease = portablePreview.Success
                    ? new[] { "rc", portablePreview.Groups[1].Value, "portable", portablePreview.Groups[2].Value }
                    : rawPrerelease.Split('.');
            }
            return new SemanticVersion { Major = major, Minor = minor, Patch = patch, Prerelease = prerelease };
        }

        private static int CompareNumericIdentifier(string left, string right)
        {
            string normalizedLeft = left.TrimStart('0');
            string normalizedRight = right.TrimStart('0');
            if (normalizedLeft.Length == 0) normalizedLeft = "0";
            if (normalizedRight.Length == 0) normalizedRight = "0";
            if (normalizedLeft.Length != normalizedRight.Length) return normalizedLeft.Length < normalizedRight.Length ? -1 : 1;
            int compared = String.CompareOrdinal(normalizedLeft, normalizedRight);
            return compared == 0 ? 0 : compared < 0 ? -1 : 1;
        }

        private static int ComparePrereleaseIdentifier(string left, string right)
        {
            bool leftNumeric = Regex.IsMatch(left, "^[0-9]+$");
            bool rightNumeric = Regex.IsMatch(right, "^[0-9]+$");
            if (leftNumeric && rightNumeric) return CompareNumericIdentifier(left, right);
            if (leftNumeric != rightNumeric) return leftNumeric ? -1 : 1;
            int compared = String.CompareOrdinal(left, right);
            return compared == 0 ? 0 : compared < 0 ? -1 : 1;
        }

        private static int ComparePortableVersions(string leftValue, string rightValue)
        {
            SemanticVersion left = ParsePortableVersion(leftValue);
            SemanticVersion right = ParsePortableVersion(rightValue);
            long[] leftCore = { left.Major, left.Minor, left.Patch };
            long[] rightCore = { right.Major, right.Minor, right.Patch };
            for (int index = 0; index < 3; index += 1)
            {
                if (leftCore[index] != rightCore[index]) return leftCore[index] < rightCore[index] ? -1 : 1;
            }
            if (left.Prerelease == null || right.Prerelease == null)
            {
                if (left.Prerelease == null && right.Prerelease == null) return 0;
                return left.Prerelease == null ? 1 : -1;
            }
            int length = Math.Max(left.Prerelease.Length, right.Prerelease.Length);
            for (int index = 0; index < length; index += 1)
            {
                if (index >= left.Prerelease.Length) return -1;
                if (index >= right.Prerelease.Length) return 1;
                int compared = ComparePrereleaseIdentifier(left.Prerelease[index], right.Prerelease[index]);
                if (compared != 0) return compared;
            }
            return 0;
        }

        private void LaunchIfRequested()
        {
            if (options.NoLaunch) return;
            ProcessStartInfo start = new ProcessStartInfo
            {
                FileName = Path.Combine(options.Destination, "DeepSeek-Herness.exe"),
                WorkingDirectory = options.Destination,
                UseShellExecute = false,
            };
            ApplyOfflineStartupOptions(start);
            Process.Start(start);
        }

        private void ApplyOfflineStartupOptions(ProcessStartInfo start)
        {
            if (String.IsNullOrEmpty(options.OfflineManifest) && !recoveringOfflineUpdate) return;
            // Keep this update's health/recovery launches offline, without changing saved preferences.
            start.EnvironmentVariables["DSH_PORTABLE_SKIP_UPDATE_CHECK"] = "1";
            start.EnvironmentVariables["DSH_PORTABLE_SKIP_CORE_RECONCILE"] = "1";
        }

        private void StopRunningPortable()
        {
            string stateFile = Path.Combine(ResolveProductStateRoot(), "data", "runtime", "process.json");
            string launcher = Path.Combine(options.Destination, "DeepSeek-Herness.exe");
            bool shouldStop = File.Exists(stateFile) || HasRunningLauncher(launcher);
            if (!shouldStop) return;
            using (Process process = Process.Start(new ProcessStartInfo
            {
                FileName = launcher,
                Arguments = "stop --no-browser --json",
                WorkingDirectory = options.Destination,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            }))
            {
                // The native stop command itself allows up to 45 seconds for the
                // desktop host and owned WebView2 processes to close. Keep the
                // updater's outer wait longer than that graceful-shutdown budget.
                if (process == null || !process.WaitForExit(75000) || process.ExitCode != 0)
                    throw new InvalidOperationException(BootstrapText.L("当前 DSH 服务未能安全停止；没有替换程序文件。", "The running DSH service could not be stopped safely. No program files were replaced."));
            }
            DateTime deadline = DateTime.UtcNow.AddSeconds(15);
            while (HasRunningLauncher(launcher) && DateTime.UtcNow < deadline) Thread.Sleep(100);
            if (HasRunningLauncher(launcher))
                throw new InvalidOperationException(BootstrapText.L("DSH-Portable 仍在运行；请关闭窗口后重试更新。", "DSH-Portable is still running. Close its window and try the update again."));
            WaitForPortableWebViewRelease();
        }

        private void WriteUpdateOutcome(string status, string targetVersion, string restoredVersion, string message)
        {
            try
            {
                string runtime = Path.Combine(ResolveProductStateRoot(), "data", "runtime");
                Directory.CreateDirectory(runtime);
                string destination = Path.Combine(runtime, "last-update-result.json");
                string temporary = destination + "." + Process.GetCurrentProcess().Id + ".tmp";
                UpdateOutcome outcome = new UpdateOutcome
                {
                    SchemaVersion = 1,
                    Status = status,
                    TargetVersion = targetVersion,
                    RestoredVersion = restoredVersion,
                    RecordedAt = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
                    Message = message,
                };
                using (FileStream stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.Read))
                {
                    DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(UpdateOutcome));
                    serializer.WriteObject(stream, outcome);
                }
                if (File.Exists(destination)) File.Replace(temporary, destination, null);
                else File.Move(temporary, destination);
            }
            catch { }
        }

        private void VerifyUpdatedPortableStartup(string backupRoot, string targetVersion)
        {
            string runtime = Path.Combine(ResolveProductStateRoot(), "data", "runtime");
            Directory.CreateDirectory(runtime);
            string token = Guid.NewGuid().ToString("N");
            string marker = Path.Combine(runtime, "full-update-health-" + token + ".ready");
            Process process = null;
            try
            {
                ProcessStartInfo start = new ProcessStartInfo
                {
                    FileName = Path.Combine(options.Destination, "DeepSeek-Herness.exe"),
                    WorkingDirectory = options.Destination,
                    UseShellExecute = false,
                };
                start.EnvironmentVariables["DSH_PORTABLE_UPDATE_HEALTH_FILE"] = marker;
                start.EnvironmentVariables["DSH_PORTABLE_UPDATE_HEALTH_TOKEN"] = token;
                start.EnvironmentVariables["DSH_PORTABLE_UPDATE_TARGET_VERSION"] = targetVersion ?? String.Empty;
                start.EnvironmentVariables["DSH_PORTABLE_SKIP_CORE_RECONCILE"] = "1";
                ApplyOfflineStartupOptions(start);
                process = Process.Start(start);
                if (process == null) throw new InvalidOperationException(BootstrapText.L("无法启动更新后的程序。", "The updated application could not be started."));

                DateTime deadline = DateTime.UtcNow.AddSeconds(90);
                while (DateTime.UtcNow < deadline)
                {
                    if (File.Exists(marker))
                    {
                        string actual = File.ReadAllText(marker, Encoding.UTF8).Trim();
                        if (!String.Equals(actual, token, StringComparison.Ordinal))
                            throw new InvalidDataException(BootstrapText.L("更新启动验证结果无效。", "The update startup verification result is invalid."));
                        return;
                    }
                    if (process.HasExited)
                        throw new InvalidOperationException(BootstrapText.L("更新后的程序在工作台就绪前退出。", "The updated application exited before its workspace became ready."));
                    Thread.Sleep(200);
                }
                throw new TimeoutException(BootstrapText.L("更新后的工作台未能在 90 秒内就绪。", "The updated workspace did not become ready within 90 seconds."));
            }
            finally
            {
                TryDeleteFile(marker);
                if (process != null) process.Dispose();
            }
        }

        private void VerifyStagedPortableCompatibility(string extracted, string targetVersion)
        {
            string baseStateRoot = ResolveProductStateRoot();
            foreach (string environmentId in PreflightEnvironmentIds(baseStateRoot))
            {
                string environmentStateRoot = String.Equals(environmentId, "default", StringComparison.Ordinal)
                    ? baseStateRoot
                    : Path.Combine(baseStateRoot, "environments", environmentId);
                string runtime = Path.Combine(environmentStateRoot, "data", "runtime");
                Directory.CreateDirectory(runtime);
                string token = Guid.NewGuid().ToString("N");
                string marker = Path.Combine(runtime, "staged-update-health-" + token + ".ready");
                Process process = null;
                try
                {
                    ProcessStartInfo start = new ProcessStartInfo
                    {
                        FileName = Path.Combine(extracted, "DeepSeek-Herness.exe"),
                        WorkingDirectory = extracted,
                        UseShellExecute = false,
                    };
                    if (!String.Equals(environmentId, "default", StringComparison.Ordinal))
                        start.Arguments = "--environment " + QuoteProcessArgument(environmentId);
                    start.EnvironmentVariables["DSH_PORTABLE_STATE_ROOT"] = baseStateRoot;
                    start.EnvironmentVariables["DSH_PORTABLE_UPDATE_HEALTH_FILE"] = marker;
                    start.EnvironmentVariables["DSH_PORTABLE_UPDATE_HEALTH_TOKEN"] = token;
                    start.EnvironmentVariables["DSH_PORTABLE_UPDATE_TARGET_VERSION"] = targetVersion ?? String.Empty;
                    start.EnvironmentVariables["DSH_PORTABLE_UPDATE_PREFLIGHT"] = "1";
                    start.EnvironmentVariables["DSH_PORTABLE_TEST_HIDDEN"] = "1";
                    start.EnvironmentVariables["DSH_PORTABLE_SKIP_CORE_RECONCILE"] = "1";
                    ApplyOfflineStartupOptions(start);
                    process = Process.Start(start);
                    if (process == null) throw new InvalidOperationException(BootstrapText.L("无法启动新版本兼容性检查。", "The new-version compatibility check could not be started."));

                    DateTime deadline = DateTime.UtcNow.AddSeconds(90);
                    bool ready = false;
                    while (DateTime.UtcNow < deadline)
                    {
                        if (File.Exists(marker))
                        {
                            string actual = File.ReadAllText(marker, Encoding.UTF8).Trim();
                            if (!String.Equals(actual, token, StringComparison.Ordinal))
                                throw new InvalidDataException(BootstrapText.L("兼容性检查结果无效。", "The compatibility check result is invalid."));
                            ready = true;
                            break;
                        }
                        if (process.HasExited)
                            throw new InvalidOperationException(BootstrapText.L("新版本在兼容性检查完成前退出。", "The new version exited before its compatibility check completed."));
                        Thread.Sleep(200);
                    }
                    if (!ready) throw new TimeoutException(BootstrapText.L("新版本兼容性检查未能在 90 秒内完成。", "The new-version compatibility check did not finish within 90 seconds."));
                    if (!process.WaitForExit(30000))
                        throw new TimeoutException(BootstrapText.L("兼容性检查完成后，新版本未能安全退出。", "The new version did not exit safely after its compatibility check."));
                    if (process.ExitCode != 0)
                        throw new InvalidOperationException(BootstrapText.L("新版本兼容性检查退出异常。", "The new-version compatibility check exited with an error."));
                }
                finally
                {
                    TryDeleteFile(marker);
                    if (process != null)
                    {
                        try
                        {
                            if (!process.HasExited)
                            {
                                process.Kill();
                                process.WaitForExit(10000);
                            }
                        }
                        catch { }
                        process.Dispose();
                    }
                }
            }
        }

        private System.Collections.Generic.List<string> PreflightEnvironmentIds(string baseStateRoot)
        {
            System.Collections.Generic.List<string> result = new System.Collections.Generic.List<string> { "default" };
            string environmentsRoot = Path.Combine(baseStateRoot, "environments");
            if (!Directory.Exists(environmentsRoot)) return result;
            foreach (string directory in Directory.GetDirectories(environmentsRoot))
            {
                string id = Path.GetFileName(directory).ToLowerInvariant();
                if (!Regex.IsMatch(id, "^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$", RegexOptions.CultureInvariant)
                    || Regex.IsMatch(id, "^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) continue;
                if (!Directory.Exists(Path.Combine(directory, "data", "dsh-home", "profiles"))) continue;
                result.Add(id);
            }
            return result;
        }

        private void ValidatePreservedStateRoot()
        {
            string destination = Path.GetFullPath(options.Destination).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string stateRoot = ResolveProductStateRoot().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string prefix = destination + Path.DirectorySeparatorChar;
            if (!stateRoot.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return;
            string first = stateRoot.Substring(prefix.Length).Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)[0];
            string[] preservedDirectories = new[] { "data", "workspace", "environments" };
            if (!Array.Exists(preservedDirectories, value => String.Equals(value, first, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException(BootstrapText.L(
                    "自定义数据根目录位于程序文件中；请先将其移到程序目录之外，再进行整包升级。没有修改现有安装。",
                    "The custom state root is inside program files. Move it outside the application folder before a full upgrade. The existing installation was not changed."));
        }

        private string ResolveProductStateRoot()
        {
            string configuredRoot = Environment.GetEnvironmentVariable("DSH_PORTABLE_STATE_ROOT");
            if (!String.IsNullOrWhiteSpace(configuredRoot)) return Path.GetFullPath(configuredRoot);
            string definition = Path.Combine(options.Destination, "installed-mode.json");
            if (!File.Exists(definition)) return options.Destination;
            InstalledModeDefinition installed;
            using (FileStream stream = new FileStream(definition, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                installed = (InstalledModeDefinition)new DataContractJsonSerializer(typeof(InstalledModeDefinition)).ReadObject(stream);
            if (installed == null || installed.SchemaVersion != 1 || String.IsNullOrWhiteSpace(installed.StateRoot))
                throw new InvalidDataException(BootstrapText.L("安装模式配置无效。", "The installed-mode configuration is invalid."));
            string expanded = Regex.Replace(installed.StateRoot, "%([^%]+)%", delegate(Match match)
            {
                string value = Environment.GetEnvironmentVariable(match.Groups[1].Value);
                return String.IsNullOrEmpty(value) ? match.Value : value;
            });
            if (Regex.IsMatch(expanded, "%[^%]+%"))
                throw new InvalidDataException(BootstrapText.L("安装模式配置引用了不可用的环境变量。", "The installed-mode configuration references an unavailable environment variable."));
            return Path.GetFullPath(expanded);
        }

        private static string QuoteProcessArgument(string value)
        {
            return "\"" + (value ?? String.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        private static readonly string[] PreservedEntries = { "data", "workspace", "environments", "installed-mode.json" };

        private static bool IsPreservedEntry(string name)
        {
            return Array.Exists(PreservedEntries, value => String.Equals(value, name, StringComparison.OrdinalIgnoreCase));
        }

        private static string NormalizeDestination(string destination)
        {
            string full = Path.GetFullPath(destination).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string volume = Path.GetPathRoot(Path.GetFullPath(destination)).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (String.Equals(full, volume, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Choose an application folder, not a drive root.");
            return full;
        }

        private static string JournalPathFor(string destination)
        {
            string full = NormalizeDestination(destination);
            string parent = Path.GetDirectoryName(full);
            if (String.IsNullOrEmpty(parent)) throw new InvalidOperationException("The destination folder is invalid.");
            using (SHA256 hash = SHA256.Create())
                return Path.Combine(parent, ".dsh-portable-update-" + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(full.ToUpperInvariant()))).Replace("-", "").ToLowerInvariant() + ".json");
        }

        private string UpdateJournalPath { get { return JournalPathFor(options.Destination); } }

        internal static bool HasPendingUpdate(string destination) { return File.Exists(JournalPathFor(destination)); }

        private FileStream AcquireUpdateLock()
        {
            EnsureUnlinkedPath(options.Destination);
            EnsureUnlinkedPath(UpdateJournalPath);
            EnsureUnlinkedPath(UpdateJournalPath + ".lock");
            try
            {
                return new FileStream(UpdateJournalPath + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite,
                    FileShare.None, 1, FileOptions.DeleteOnClose);
            }
            catch (IOException error)
            {
                throw new IOException(BootstrapText.L("另一个更新器可能仍在处理此目录，请稍后重试。", "Another updater may still be working on this folder. Try again shortly."), error);
            }
        }

        private static void EnsureUnlinkedPath(string filename)
        {
            for (string current = Path.GetFullPath(filename); !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
                if ((File.Exists(current) || Directory.Exists(current)) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("The full-update path must not contain filesystem links: " + current);
        }

        private string BackupRoot(FullUpdateTransaction transaction)
        {
            return Path.Combine(Path.GetDirectoryName(options.Destination), ".dsh-portable-backup-" + transaction.OperationId);
        }

        private void SaveUpdateTransaction(FullUpdateTransaction transaction)
        {
            string temporary = UpdateJournalPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (FileStream stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    new DataContractJsonSerializer(typeof(FullUpdateTransaction)).WriteObject(stream, transaction);
                    if (stream.Length > 1024 * 1024) throw new InvalidDataException("The full-update recovery record is too large.");
                    stream.Flush(true);
                }
                if (File.Exists(UpdateJournalPath)) File.Replace(temporary, UpdateJournalPath, null);
                else File.Move(temporary, UpdateJournalPath);
            }
            finally { TryDeleteFile(temporary); }
        }

        private FullUpdateTransaction ReadUpdateTransaction()
        {
            FullUpdateTransaction transaction;
            using (FileStream stream = File.OpenRead(UpdateJournalPath))
            {
                if (stream.Length > 1024 * 1024) throw new InvalidDataException("The full-update recovery record is too large.");
                transaction = (FullUpdateTransaction)new DataContractJsonSerializer(typeof(FullUpdateTransaction)).ReadObject(stream);
            }
            string[] phases = { "moving-old", "installing", "testing", "pending-validation", "removing-new", "restoring-old", "committed" };
            if (transaction == null || transaction.SchemaVersion != 1
                || !Regex.IsMatch(transaction.OperationId ?? "", "^[a-f0-9]{32}$", RegexOptions.CultureInvariant)
                || !String.Equals(transaction.Destination, Path.GetFullPath(options.Destination), StringComparison.OrdinalIgnoreCase)
                || !Array.Exists(phases, phase => phase == transaction.Phase))
                throw new InvalidDataException("The full-update recovery record is invalid. No program files were changed.");
            ValidateTransactionEntries(transaction.OldEntries);
            ValidateTransactionEntries(transaction.NewEntries);
            EnsureUnlinkedPath(BackupRoot(transaction));
            return transaction;
        }

        private static void ValidateTransactionEntries(string[] entries)
        {
            if (entries == null || entries.Length > 4096) throw new InvalidDataException("Invalid full-update file list.");
            System.Collections.Generic.HashSet<string> names = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string name in entries)
                if (String.IsNullOrEmpty(name) || name == "." || name == ".." || name.Length > 255
                    || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name.TrimEnd(' ', '.') != name
                    || IsPreservedEntry(name) || !names.Add(name)
                    || Regex.IsMatch(name, "^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                    throw new InvalidDataException("Invalid full-update file name.");
            foreach (string required in new[] { "DeepSeek-Herness.exe", "runtime", "app" })
                if (!names.Contains(required)) throw new InvalidDataException("The full-update file list is incomplete.");
        }

        private static string PendingValidationMessage()
        {
            return BootstrapText.L("程序文件已更新；尚未验证启动，上一版本已保留。下次运行更新器完成验证。", "Program files were updated. Startup has not been verified; the previous version is retained. Run the updater again to finish validation.");
        }

        private static string RolledBackMessage()
        {
            return BootstrapText.L("上次更新未完成启动验证，已恢复上一版本。", "The last update did not complete startup verification. The previous version was restored.");
        }

        private BootstrapResult RecoverPendingUpdate()
        {
            FullUpdateTransaction transaction = ReadUpdateTransaction();
            recoveringOfflineUpdate = transaction.Offline;
            ValidatePreservedStateRoot();
            string backupRoot = BackupRoot(transaction);
            if (transaction.Phase == "committed")
            {
                CommitUpdateTransaction(transaction);
                LaunchIfRequested();
                return Result("updated", transaction.TargetVersion, null);
            }
            if ((transaction.Phase == "testing" || transaction.Phase == "pending-validation") && IsCompletePortable(options.Destination))
            {
                if (options.NoLaunch)
                {
                    reportStatus(PendingValidationMessage());
                    return Result("pending-validation", transaction.TargetVersion, PendingValidationMessage());
                }
                try
                {
                    StopRunningPortable();
                    VerifyStagedPortableCompatibility(options.Destination, transaction.TargetVersion);
                    VerifyUpdatedPortableStartup(backupRoot, transaction.TargetVersion);
                }
                catch (Exception error)
                {
                    RestorePortableTransactionally(transaction);
                    WriteUpdateOutcome("rolled-back", transaction.TargetVersion, transaction.PreviousVersion, RolledBackMessage());
                    LaunchIfRequested();
                    throw new InvalidOperationException(RolledBackMessage(), error);
                }
                CommitUpdateTransaction(transaction);
                WriteUpdateOutcome("updated", transaction.TargetVersion, null, null);
                return Result("updated", transaction.TargetVersion, null);
            }
            reportStatus(BootstrapText.L("正在恢复未完成的更新…", "Recovering an interrupted update…"));
            RestorePortableTransactionally(transaction);
            WriteUpdateOutcome("rolled-back", transaction.TargetVersion, transaction.PreviousVersion, RolledBackMessage());
            LaunchIfRequested();
            return Result("rolled-back", transaction.PreviousVersion, RolledBackMessage());
        }

        private void CommitUpdateTransaction(FullUpdateTransaction transaction)
        {
            transaction.Phase = "committed";
            SaveUpdateTransaction(transaction);
            TryDeleteDirectory(BackupRoot(transaction));
            TryDeleteDirectory(Path.Combine(Path.GetDirectoryName(options.Destination), ".dsh-portable-install-" + transaction.OperationId));
            if (!Directory.Exists(BackupRoot(transaction))) File.Delete(UpdateJournalPath);
        }

        private void StopForRecovery()
        {
            if (IsCompletePortable(options.Destination)) { StopRunningPortable(); return; }
            if (HasRunningLauncher(Path.Combine(options.Destination, "DeepSeek-Herness.exe")))
                throw new IOException("Close the running DSH-Portable window before recovering this update.");
            // A half-moved program cannot run its stop command. Ignore only demonstrably stale records.
            string stateRoot = ResolveProductStateRoot();
            foreach (string environmentId in PreflightEnvironmentIds(stateRoot))
            {
                string environmentRoot = environmentId == "default" ? stateRoot : Path.Combine(stateRoot, "environments", environmentId);
                string filename = Path.Combine(environmentRoot, "data", "runtime", "process.json");
                if (!File.Exists(filename)) continue;
                SavedPortableProcess recorded;
                using (FileStream stream = File.OpenRead(filename))
                    recorded = (SavedPortableProcess)new DataContractJsonSerializer(typeof(SavedPortableProcess)).ReadObject(stream);
                if (recorded == null || recorded.Pid <= 0) throw new InvalidDataException("Cannot verify the saved DSH process before recovery.");
                try
                {
                    using (Process process = Process.GetProcessById(recorded.Pid))
                        if (!process.HasExited) throw new IOException("A recorded DSH process is still running. Close it before recovering this update.");
                }
                catch (ArgumentException) { }
            }
        }

        private void RestorePortableTransactionally(FullUpdateTransaction transaction)
        {
            StopForRecovery();
            string backupRoot = BackupRoot(transaction);
            bool removingNew = transaction.Phase != "moving-old" && transaction.Phase != "restoring-old";
            // Confirm rollback is possible before removing even one usable new program file.
            foreach (string name in transaction.OldEntries)
            {
                string backup = Path.Combine(backupRoot, name);
                string target = Path.Combine(options.Destination, name);
                EnsureUnlinkedPath(backup);
                EnsureUnlinkedPath(target);
                bool hasBackup = Directory.Exists(backup) || File.Exists(backup);
                bool hasTarget = Directory.Exists(target) || File.Exists(target);
                if (removingNew ? !hasBackup : hasBackup == hasTarget)
                    throw new IOException("The previous program is incomplete or conflicting; current files were left unchanged: " + name);
            }
            if (transaction.Phase == "moving-old") transaction.Phase = "restoring-old";
            else if (transaction.Phase != "restoring-old") transaction.Phase = "removing-new";
            SaveUpdateTransaction(transaction);
            if (transaction.Phase == "removing-new")
            {
                foreach (string name in transaction.NewEntries)
                {
                    string target = Path.Combine(options.Destination, name);
                    EnsureUnlinkedPath(target);
                    DeleteEntry(target);
                    if (Directory.Exists(target) || File.Exists(target)) throw new IOException("A failed updated program file could not be removed: " + target);
                }
                transaction.Phase = "restoring-old";
                SaveUpdateTransaction(transaction);
            }
            foreach (string name in transaction.OldEntries)
            {
                string backup = Path.Combine(backupRoot, name);
                string target = Path.Combine(options.Destination, name);
                EnsureUnlinkedPath(backup);
                EnsureUnlinkedPath(target);
                if (Directory.Exists(backup) || File.Exists(backup))
                {
                    if (Directory.Exists(target) || File.Exists(target)) throw new IOException("Conflicting files prevent safe full-update recovery: " + target);
                    MoveEntry(backup, target);
                }
                else if (!Directory.Exists(target) && !File.Exists(target)) throw new IOException("A previous program file is missing: " + target);
            }
            if (!IsCompletePortable(options.Destination)) throw new InvalidDataException("Required files are missing after restoring the previous version.");
            TryDeleteDirectory(backupRoot);
            TryDeleteDirectory(Path.Combine(Path.GetDirectoryName(options.Destination), ".dsh-portable-install-" + transaction.OperationId));
            File.Delete(UpdateJournalPath);
        }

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
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "DSH-Portable", "webview2", identity, locationKey);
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

        private FullUpdateTransaction ReplacePortableTransactionally(string extracted, string backupRoot, string targetVersion, string previousVersion)
        {
            FullUpdateTransaction transaction = new FullUpdateTransaction
            {
                SchemaVersion = 1,
                OperationId = Path.GetFileName(backupRoot).Substring(".dsh-portable-backup-".Length),
                Destination = Path.GetFullPath(options.Destination),
                TargetVersion = targetVersion,
                PreviousVersion = previousVersion,
                Offline = !String.IsNullOrEmpty(options.OfflineManifest),
                Phase = "moving-old",
                OldEntries = Array.ConvertAll(Array.FindAll(Directory.GetFileSystemEntries(options.Destination), item => !IsPreservedEntry(Path.GetFileName(item))), Path.GetFileName),
                NewEntries = Array.ConvertAll(Array.FindAll(Directory.GetFileSystemEntries(extracted), item => !IsPreservedEntry(Path.GetFileName(item))), Path.GetFileName),
            };
            ValidateTransactionEntries(transaction.OldEntries);
            ValidateTransactionEntries(transaction.NewEntries);
            foreach (string name in transaction.OldEntries) EnsureUnlinkedPath(Path.Combine(options.Destination, name));
            foreach (string name in transaction.NewEntries) EnsureUnlinkedPath(Path.Combine(extracted, name));
            SaveUpdateTransaction(transaction);
            Directory.CreateDirectory(backupRoot);
            try
            {
                foreach (string name in transaction.OldEntries)
                    MoveEntry(Path.Combine(options.Destination, name), Path.Combine(backupRoot, name));
                // Write the phase before the first new file can appear at the destination.
                transaction.Phase = "installing";
                SaveUpdateTransaction(transaction);
                foreach (string item in Directory.GetFileSystemEntries(extracted))
                {
                    string name = Path.GetFileName(item);
                    string target = Path.Combine(options.Destination, name);
                    if (IsPreservedEntry(name) && (Directory.Exists(target) || File.Exists(target))) continue;
                    MoveEntry(item, target);
                }
                if (!IsCompletePortable(options.Destination)) throw new InvalidDataException("Required files are missing after the update.");
                transaction.Phase = "testing";
                SaveUpdateTransaction(transaction);
                return transaction;
            }
            catch
            {
                RestorePortableTransactionally(transaction);
                throw;
            }
        }

        private static void MoveEntry(string source, string destination)
        {
            if (Directory.Exists(source)) Directory.Move(source, destination);
            else File.Move(source, destination);
        }

        private static void DeleteEntry(string value)
        {
            if (Directory.Exists(value)) TryDeleteDirectory(value);
            else TryDeleteFile(value);
        }

        // GitHub answered with a client error (for example 404): that is the answer, mirrors are not consulted.
        private sealed class DefinitiveHttpException : HttpRequestException
        {
            internal DefinitiveHttpException(int status) : base("HTTP " + status) { }
        }

        private static async Task<byte[]> FetchMetadataBytesAsync(string url, CancellationToken cancellationToken, TimeSpan? timeout)
        {
            using (HttpClient client = CreateClient(timeout))
            using (HttpResponseMessage response = await client.GetAsync(url, HttpCompletionOption.ResponseContentRead, cancellationToken).ConfigureAwait(false))
            {
                int status = (int)response.StatusCode;
                if (status >= 400 && status < 500) throw new DefinitiveHttpException(status);
                response.EnsureSuccessStatusCode();
                byte[] bytes = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                if (bytes.Length == 0 || bytes.Length > 1024 * 1024)
                    throw new InvalidDataException(BootstrapText.L("版本信息大小无效。", "The version information has an invalid size."));
                return bytes;
            }
        }

        private static PortableManifest ParseManifest(byte[] bytes)
        {
            using (MemoryStream stream = new MemoryStream(bytes))
            {
                DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(PortableManifest));
                return (PortableManifest)serializer.ReadObject(stream);
            }
        }

        private static void AssertOfflinePlainFile(string filename)
        {
            string current = Path.GetFullPath(filename);
            bool leaf = true;
            while (!String.IsNullOrEmpty(current))
            {
                FileAttributes attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0 || (leaf && (attributes & FileAttributes.Directory) != 0))
                    throw new InvalidDataException("Offline update files cannot use redirected paths.");
                leaf = false;
                current = Path.GetDirectoryName(current);
            }
        }

        private static byte[] ReadOfflineBytes(string filename, int limit)
        {
            AssertOfflinePlainFile(filename);
            using (FileStream stream = new FileStream(filename, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (stream.Length < 1 || stream.Length > limit) throw new InvalidDataException("Offline update metadata has an invalid size.");
                byte[] bytes = new byte[(int)stream.Length];
                int offset = 0;
                while (offset < bytes.Length)
                {
                    int count = stream.Read(bytes, offset, bytes.Length - offset);
                    if (count == 0) throw new EndOfStreamException("Offline metadata is incomplete.");
                    offset += count;
                }
                return bytes;
            }
        }

        private static PortableManifest ReadOfflineManifest(string filename)
        {
            byte[] bytes = ReadOfflineBytes(filename, 1024 * 1024);
            string signature = Encoding.ASCII.GetString(ReadOfflineBytes(filename + ".sig", 256));
            if (!UpdateMirrors.VerifySignature(bytes, signature))
                throw new InvalidDataException(BootstrapText.L("离线清单签名无效；没有修改目标目录。", "The offline manifest signature is invalid. The destination was not changed."));
            return ParseManifest(bytes);
        }

        private async Task CopyOfflineArchiveAsync(PortablePayload payload, string destination, CancellationToken cancellationToken)
        {
            string name = payload.Filename;
            if (!String.Equals(name, Path.GetFileName(name), StringComparison.Ordinal)
                || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name != name.Trim()
                || !name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The offline archive filename is invalid.");
            string source = Path.Combine(Path.GetDirectoryName(options.OfflineManifest), name);
            AssertOfflinePlainFile(source);
            using (FileStream input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (FileStream output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                if (input.Length != payload.Bytes) throw new InvalidDataException("The offline archive size does not match its signed manifest.");
                byte[] buffer = new byte[128 * 1024];
                long total = 0;
                int count;
                while ((count = await input.ReadAsync(buffer, 0, buffer.Length, cancellationToken).ConfigureAwait(false)) != 0)
                {
                    total += count;
                    if (total > payload.Bytes) throw new InvalidDataException("The offline archive exceeded its signed size.");
                    await output.WriteAsync(buffer, 0, count, cancellationToken).ConfigureAwait(false);
                    reportProgress(total, payload.Bytes);
                }
                if (total != payload.Bytes) throw new InvalidDataException("The offline archive is incomplete.");
            }
        }

        private static async Task<PortableManifest> DownloadManifestAsync(
            string url,
            CancellationToken cancellationToken,
            TimeSpan? timeout = null)
        {
            Exception unreachable;
            try
            {
                return ParseManifest(await FetchMetadataBytesAsync(url, cancellationToken, timeout).ConfigureAwait(false));
            }
            catch (DefinitiveHttpException)
            {
                throw;
            }
            catch (Exception error)
            {
                if (cancellationToken.IsCancellationRequested) throw;
                unreachable = error;
            }
            // GitHub could not be reached. A mirror is untrusted, so its manifest is only used with a valid release signature.
            foreach (string route in UpdateMirrors.RoutesFor(url))
            {
                try
                {
                    TimeSpan mirrorTimeout = TimeSpan.FromSeconds(10);
                    byte[] bytes = await FetchMetadataBytesAsync(route, cancellationToken, mirrorTimeout).ConfigureAwait(false);
                    byte[] signature = await FetchMetadataBytesAsync(route + ".sig", cancellationToken, mirrorTimeout).ConfigureAwait(false);
                    if (UpdateMirrors.VerifySignature(bytes, Encoding.UTF8.GetString(signature))) return ParseManifest(bytes);
                }
                catch (Exception)
                {
                    if (cancellationToken.IsCancellationRequested) throw;
                }
            }
            throw unreachable;
        }

        // Custom mirror first when explicitly configured by the user, otherwise GitHub first then fallback mirrors.
        // Whatever route delivers the archive, its SHA-256 from the verified manifest decides.
        private async Task DownloadFileAsync(string url, string destination, long expectedBytes, CancellationToken cancellationToken)
        {
            System.Collections.Generic.List<string> routes = new System.Collections.Generic.List<string>();
            string customMirror = UpdateMirrors.ReadCustomMirrorFromSettings(options.Destination);
            if (!String.IsNullOrEmpty(customMirror) && !String.IsNullOrEmpty(url)
                && url.StartsWith("https://github.com/WSL043/DSH-Portable", StringComparison.Ordinal))
            {
                routes.Add(customMirror + url);
            }
            routes.Add(url);
            foreach (string fallback in UpdateMirrors.RoutesFor(url))
            {
                if (!routes.Contains(fallback)) routes.Add(fallback);
            }
            for (int index = 0; index < routes.Count; index++)
            {
                try
                {
                    TryDeleteFile(destination);
                    await DownloadFileFromRouteAsync(routes[index], destination, expectedBytes, routes.Count > 1 ? (TimeSpan?)TimeSpan.FromSeconds(20) : null, cancellationToken).ConfigureAwait(false);
                    return;
                }
                catch (Exception)
                {
                    TryDeleteFile(destination);
                    if (cancellationToken.IsCancellationRequested || index == routes.Count - 1) throw;
                }
            }
        }

        private async Task DownloadFileFromRouteAsync(string url, string destination, long expectedBytes, TimeSpan? headerTimeout, CancellationToken cancellationToken)
        {
            using (HttpClient client = CreateClient())
            using (CancellationTokenSource headerSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
            using (HttpResponseMessage response = await GetHeadersAsync(client, url, headerTimeout, headerSource, cancellationToken).ConfigureAwait(false))
            {
                response.EnsureSuccessStatusCode();
                long? contentLength = response.Content.Headers.ContentLength;
                if (contentLength.HasValue && expectedBytes > 0 && contentLength.Value != expectedBytes)
                    throw new InvalidDataException(BootstrapText.L("下载文件大小与发布信息不一致。", "The downloaded file size does not match the release information."));
                if (contentLength.HasValue && contentLength.Value > 1024L * 1024L * 1024L)
                    throw new InvalidDataException(BootstrapText.L("下载文件异常过大，操作已停止。", "The download is unexpectedly large. The operation was stopped."));

                using (Stream input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (FileStream output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1024 * 128, true))
                {
                    byte[] buffer = new byte[1024 * 128];
                    long total = 0;
                    while (true)
                    {
                        int read = await input.ReadAsync(buffer, 0, buffer.Length, cancellationToken).ConfigureAwait(false);
                        if (read == 0) break;
                        await output.WriteAsync(buffer, 0, read, cancellationToken).ConfigureAwait(false);
                        total += read;
                        reportProgress(total, expectedBytes > 0 ? expectedBytes : (contentLength ?? 0));
                    }
                    await output.FlushAsync(cancellationToken).ConfigureAwait(false);
                    if (expectedBytes > 0 && total != expectedBytes)
                        throw new EndOfStreamException(BootstrapText.L("下载未完成；没有修改目标目录。", "The download did not finish. The destination was not changed."));
                }
            }
        }

        private static async Task<HttpResponseMessage> GetHeadersAsync(HttpClient client, string url, TimeSpan? headerTimeout, CancellationTokenSource source, CancellationToken cancellationToken)
        {
            // With fallback routes, a route that sends no response headers is abandoned quickly instead of after minutes.
            if (headerTimeout.HasValue) source.CancelAfter(headerTimeout.Value);
            HttpResponseMessage response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, source.Token).ConfigureAwait(false);
            source.CancelAfter(Timeout.InfiniteTimeSpan);
            return response;
        }

        private static HttpClient CreateClient(TimeSpan? timeout = null)
        {
            HttpClientHandler handler = new HttpClientHandler { AllowAutoRedirect = true };
            HttpClient client = new HttpClient(handler) { Timeout = timeout ?? TimeSpan.FromMinutes(30) };
            client.DefaultRequestHeaders.UserAgent.ParseAdd("DSH-Portable-Bootstrap/1.0");
            return client;
        }

        private static PortablePayload ValidateManifest(PortableManifest manifest)
        {
            if (manifest == null || (manifest.SchemaVersion != 1 && manifest.SchemaVersion != 2) || manifest.Payloads == null || manifest.Payloads.WindowsX64 == null)
                throw new InvalidDataException(BootstrapText.L("发布信息不兼容，请下载最新版启动器。", "The release information is incompatible. Download the latest bootstrap."));
            PortablePayload payload = manifest.Payloads.WindowsX64;
            if (String.IsNullOrWhiteSpace(manifest.Version)
                || String.IsNullOrWhiteSpace(payload.Filename)
                || String.IsNullOrWhiteSpace(payload.Url)
                || payload.Bytes <= 0
                || !Regex.IsMatch(payload.Sha256 ?? String.Empty, "^[0-9a-fA-F]{64}$"))
                throw new InvalidDataException(BootstrapText.L("发布信息缺少必要字段。", "The release information is missing required fields."));
            return payload;
        }

        private static void ValidateRemoteUri(string value, bool allowHttp, string label)
        {
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri)) throw new InvalidDataException(BootstrapText.L(label + " URL 无效。", label + " URL is invalid."));
            if (uri.Scheme == Uri.UriSchemeHttps) return;
            if (allowHttp && uri.Scheme == Uri.UriSchemeHttp && (uri.IsLoopback || uri.Host == "127.0.0.1")) return;
            throw new InvalidDataException(BootstrapText.L(label + " URL 必须使用 HTTPS。", label + " URL must use HTTPS."));
        }

        private static string ComputeSha256(string filename)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream stream = File.OpenRead(filename))
            {
                byte[] digest = sha.ComputeHash(stream);
                StringBuilder text = new StringBuilder(digest.Length * 2);
                foreach (byte value in digest) text.Append(value.ToString("x2"));
                return text.ToString();
            }
        }

        private static void ExtractZipArchive(string archive, string destination)
        {
            using (FileStream archiveStream = File.OpenRead(archive))
            using (ZipArchive zip = new ZipArchive(archiveStream, ZipArchiveMode.Read, false))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string relativePath = SafeEntryPath(entry.FullName);
                    if (String.IsNullOrEmpty(relativePath)) continue;
                    string target = destination.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                        + Path.DirectorySeparatorChar + relativePath;

                    if (entry.FullName.EndsWith("/", StringComparison.Ordinal)
                        || entry.FullName.EndsWith("\\", StringComparison.Ordinal))
                    {
                        EnsureDirectory(target);
                        continue;
                    }

                    string parent = ParentDirectory(target);
                    if (!String.IsNullOrEmpty(parent)) EnsureDirectory(parent);
                    using (Stream input = entry.Open())
                    using (FileStream output = CreateOutputFile(target))
                    {
                        input.CopyTo(output);
                    }
                }
            }
        }

        private static string SafeEntryPath(string value)
        {
            string normalized = (value ?? String.Empty).Replace('\\', '/');
            if (normalized.StartsWith("/", StringComparison.Ordinal) || normalized.IndexOf('\0') >= 0)
                throw new InvalidDataException(BootstrapText.L("下载包包含不安全的路径；没有修改目标目录。", "The package contains an unsafe path. The destination was not changed."));

            string safe = String.Empty;
            foreach (string segment in normalized.Split('/'))
            {
                if (segment.Length == 0 || segment == ".") continue;
                if (segment == ".." || segment.IndexOf(':') >= 0)
                    throw new InvalidDataException(BootstrapText.L("下载包包含不安全的路径；没有修改目标目录。", "The package contains an unsafe path. The destination was not changed."));
                safe = safe.Length == 0 ? segment : safe + Path.DirectorySeparatorChar + segment;
            }
            return safe;
        }

        private static void EnsureDirectory(string value)
        {
            string fullPath = IsAbsolutePath(value) ? value : Path.GetFullPath(value);
            string extendedPath = ToExtendedPath(fullPath);
            uint attributes = GetFileAttributesW(extendedPath);
            if (attributes != InvalidFileAttributes)
            {
                if ((attributes & FileAttributeDirectory) != 0) return;
                throw new IOException(BootstrapText.L("目标路径中存在同名文件：", "A file already exists at the destination path: ") + fullPath);
            }

            string parent = ParentDirectory(fullPath);
            if (!String.IsNullOrEmpty(parent) && !String.Equals(parent, fullPath, StringComparison.OrdinalIgnoreCase))
                EnsureDirectory(parent);

            if (CreateDirectoryW(extendedPath, IntPtr.Zero)) return;
            int error = Marshal.GetLastWin32Error();
            if (error == ErrorAlreadyExists && (GetFileAttributesW(extendedPath) & FileAttributeDirectory) != 0) return;
            throw new IOException(BootstrapText.L("无法创建目录：", "Could not create the folder: ") + fullPath, new Win32Exception(error));
        }

        private static FileStream CreateOutputFile(string value)
        {
            string fullPath = IsAbsolutePath(value) ? value : Path.GetFullPath(value);
            SafeFileHandle handle = CreateFileW(
                ToExtendedPath(fullPath),
                GenericWrite,
                FileShareRead,
                IntPtr.Zero,
                CreateAlways,
                FileAttributeNormal,
                IntPtr.Zero);
            if (handle.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new IOException(BootstrapText.L("无法写入下载包中的文件：", "Could not write a file from the package: ") + fullPath, new Win32Exception(error));
            }
            return new FileStream(handle, FileAccess.Write, 1024 * 128, false);
        }

        private static string ParentDirectory(string value)
        {
            if (String.IsNullOrEmpty(value)) return null;
            string trimmed = value.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            int rootLength = RootLength(value);
            if (rootLength > 0 && trimmed.Length <= rootLength) return null;

            int slash = Math.Max(trimmed.LastIndexOf(Path.DirectorySeparatorChar), trimmed.LastIndexOf(Path.AltDirectorySeparatorChar));
            if (slash < 0) return null;
            if (rootLength > 0 && slash < rootLength) return value.Substring(0, rootLength);
            return trimmed.Substring(0, slash);
        }

        private static bool IsAbsolutePath(string value)
        {
            if (String.IsNullOrEmpty(value)) return false;
            if (value.StartsWith("\\\\", StringComparison.Ordinal)) return true;
            return value.Length >= 3 && Char.IsLetter(value[0]) && value[1] == ':'
                && (value[2] == Path.DirectorySeparatorChar || value[2] == Path.AltDirectorySeparatorChar);
        }

        private static int RootLength(string value)
        {
            if (String.IsNullOrEmpty(value)) return 0;
            if (value.Length >= 3 && Char.IsLetter(value[0]) && value[1] == ':'
                && (value[2] == Path.DirectorySeparatorChar || value[2] == Path.AltDirectorySeparatorChar))
                return 3;
            if (!value.StartsWith("\\\\", StringComparison.Ordinal)) return 0;

            int serverEnd = value.IndexOfAny(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, 2);
            if (serverEnd < 0) return value.Length;
            int shareEnd = value.IndexOfAny(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, serverEnd + 1);
            return shareEnd < 0 ? value.Length : shareEnd + 1;
        }

        private static string ToExtendedPath(string value)
        {
            string fullPath = IsAbsolutePath(value) ? value : Path.GetFullPath(value);
            if (fullPath.StartsWith("\\\\?\\", StringComparison.Ordinal)) return fullPath;
            if (fullPath.StartsWith("\\\\", StringComparison.Ordinal)) return "\\\\?\\UNC\\" + fullPath.Substring(2);
            return "\\\\?\\" + fullPath;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateDirectoryW")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CreateDirectoryW(string path, IntPtr securityAttributes);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "GetFileAttributesW")]
        private static extern uint GetFileAttributesW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
        private static extern SafeFileHandle CreateFileW(
            string filename,
            uint desiredAccess,
            uint shareMode,
            IntPtr securityAttributes,
            uint creationDisposition,
            uint flagsAndAttributes,
            IntPtr templateFile);

        private static string FriendlyMessage(Exception error)
        {
            if (error is OperationCanceledException) return BootstrapText.L("下载已取消；没有修改目标目录。", "The download was cancelled. The destination was not changed.");
            if (error is HttpRequestException || error is WebException)
                return BootstrapText.L("无法下载运行环境。请检查网络后重试，或使用离线完整包。", "Could not download the runtime. Check your connection and try again, or use the full offline package.");
            return error.Message;
        }

        private static void TryDeleteFile(string filename)
        {
            try { if (File.Exists(filename)) File.Delete(filename); } catch { }
        }

        private static void TryDeleteDirectory(string directory)
        {
            try
            {
                if (Directory.Exists(directory))
                {
                    Directory.Delete(directory, true);
                    return;
                }
            }
            catch { }

            try { DeleteDirectoryTreeExtended(ToExtendedPath(directory)); } catch { }
        }

        private static void DeleteDirectoryTreeExtended(string extendedDirectory)
        {
            string directory = extendedDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            uint directoryAttributes = GetFileAttributesW(directory);
            if (directoryAttributes == InvalidFileAttributes)
            {
                int missingError = Marshal.GetLastWin32Error();
                if (missingError == ErrorFileNotFound || missingError == ErrorPathNotFound) return;
                throw new Win32Exception(missingError);
            }

            Win32FindData data;
            IntPtr findHandle = FindFirstFileW(directory + "\\*", out data);
            if (findHandle != InvalidFindHandle)
            {
                try
                {
                    while (true)
                    {
                        string name = data.FileName;
                        if (!String.Equals(name, ".", StringComparison.Ordinal)
                            && !String.Equals(name, "..", StringComparison.Ordinal))
                        {
                            string child = directory + "\\" + name;
                            bool isDirectory = (data.FileAttributes & FileAttributeDirectory) != 0;
                            bool isReparsePoint = (data.FileAttributes & FileAttributeReparsePoint) != 0;
                            if (isDirectory && !isReparsePoint)
                            {
                                DeleteDirectoryTreeExtended(child);
                            }
                            else if (isDirectory)
                            {
                                if (!RemoveDirectoryW(child)) throw new Win32Exception(Marshal.GetLastWin32Error());
                            }
                            else
                            {
                                if ((data.FileAttributes & FileAttributeReadOnly) != 0)
                                    SetFileAttributesW(child, FileAttributeNormal);
                                if (!DeleteFileW(child)) throw new Win32Exception(Marshal.GetLastWin32Error());
                            }
                        }

                        if (FindNextFileW(findHandle, out data)) continue;
                        int nextError = Marshal.GetLastWin32Error();
                        if (nextError != ErrorNoMoreFiles) throw new Win32Exception(nextError);
                        break;
                    }
                }
                finally
                {
                    FindClose(findHandle);
                }
            }
            else
            {
                int findError = Marshal.GetLastWin32Error();
                if (findError != ErrorFileNotFound) throw new Win32Exception(findError);
            }

            if (!RemoveDirectoryW(directory))
            {
                int removeError = Marshal.GetLastWin32Error();
                if (removeError != ErrorFileNotFound && removeError != ErrorPathNotFound)
                    throw new Win32Exception(removeError);
            }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Win32FindData
        {
            internal uint FileAttributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
            internal System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
            internal System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
            internal uint FileSizeHigh;
            internal uint FileSizeLow;
            internal uint Reserved0;
            internal uint Reserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            internal string FileName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
            internal string AlternateFileName;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "FindFirstFileW")]
        private static extern IntPtr FindFirstFileW(string filename, out Win32FindData data);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "FindNextFileW")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool FindNextFileW(IntPtr findHandle, out Win32FindData data);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool FindClose(IntPtr findHandle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "DeleteFileW")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool DeleteFileW(string filename);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "RemoveDirectoryW")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool RemoveDirectoryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SetFileAttributesW")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetFileAttributesW(string filename, uint attributes);
    }

    internal sealed class BootstrapWindow : Form
    {
        private readonly BootstrapOptions options;
        private readonly Label titleLabel;
        private readonly Label statusLabel;
        private readonly Label locationLabel;
        private readonly BootstrapActivityRing activityRing;
        private readonly Label progressPercentLabel;
        private readonly Button actionButton;
        private readonly LinkLabel offlineLink;
        private readonly CancellationTokenSource cancellation = new CancellationTokenSource();
        private bool running = true;
        private bool failed;

        private int ScalePx(int pixels)
        {
            int dpi = DeviceDpi > 0 ? DeviceDpi : 96;
            return (int)Math.Round(pixels * (dpi / 96D), MidpointRounding.AwayFromZero);
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == 0x02E0 && options != null && options.UpgradeExisting) LayoutUpgrade();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) cancellation.Dispose();
            base.Dispose(disposing);
        }

        internal BootstrapWindow(BootstrapOptions options)
        {
            this.options = options;
            Text = "DSH-Portable";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            ClientSize = new Size(520, 220);
            BackColor = Color.FromArgb(250, 250, 250);
            Font = new Font("Segoe UI", 9.5F, FontStyle.Regular, GraphicsUnit.Point);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            titleLabel = new Label
            {
                Text = BootstrapText.L("准备 DSH-Portable", "Preparing DSH-Portable"),
                Font = new Font("Segoe UI Semibold", 14F, FontStyle.Bold, GraphicsUnit.Point),
                Location = new Point(28, 22),
                Size = new Size(464, 30),
            };
            statusLabel = new Label
            {
                Text = BootstrapText.L("正在检查本地运行环境…", "Checking the local runtime…"),
                Location = new Point(28, 65),
                Size = new Size(464, 24),
                AutoEllipsis = true,
            };
            locationLabel = new Label
            {
                Text = BootstrapText.L("保存到：", "Save to: ") + options.Destination,
                ForeColor = Color.FromArgb(95, 95, 95),
                Location = new Point(28, 91),
                Size = new Size(276, 23),
                AutoEllipsis = true,
            };
            activityRing = new BootstrapActivityRing
            {
                Location = new Point(250, 117),
                Size = new Size(20, 20),
                Indeterminate = true,
            };
            progressPercentLabel = new Label
            {
                Location = new Point(28, 141),
                Size = new Size(464, 23),
                ForeColor = Color.FromArgb(95, 95, 95),
                TextAlign = ContentAlignment.MiddleCenter,
                Visible = false,
            };
            actionButton = new Button
            {
                Text = BootstrapText.L("取消", "Cancel"),
                Location = new Point(400, 176),
                Size = new Size(92, 32),
            };
            actionButton.Click += delegate
            {
                if (running)
                {
                    actionButton.Enabled = false;
                    statusLabel.Text = BootstrapText.L("正在取消…", "Cancelling…");
                    cancellation.Cancel();
                }
                else Close();
            };
            offlineLink = new LinkLabel
            {
                Text = BootstrapText.L("网络有问题？下载离线完整包", "Network issue? Download the full offline package"),
                Location = new Point(28, 183),
                Size = new Size(280, 24),
                Visible = false,
            };
            offlineLink.LinkClicked += delegate
            {
                Process.Start(new ProcessStartInfo { FileName = BootstrapOptions.OfflineDownloadUrl, UseShellExecute = true });
            };

            Controls.Add(titleLabel);
            Controls.Add(statusLabel);
            Controls.Add(locationLabel);
            Controls.Add(progressPercentLabel);
            Controls.Add(activityRing);
            Controls.Add(actionButton);
            Controls.Add(offlineLink);
            if (options.UpgradeExisting)
            {
                FormBorderStyle = FormBorderStyle.Sizable;
                MaximizeBox = true;
                MinimumSize = new Size(900, 620);
                ClientSize = new Size(1024, 720);
                titleLabel.Text = BootstrapText.L("正在更新 DSH-Portable", "Updating DSH-Portable");
                locationLabel.Visible = false;
                bool dark = options.DarkTheme;
                BackColor = dark ? Color.FromArgb(24, 24, 26) : Color.FromArgb(248, 248, 248);
                ForeColor = dark ? Color.FromArgb(235, 235, 235) : Color.FromArgb(35, 35, 35);
                titleLabel.ForeColor = ForeColor;
                statusLabel.ForeColor = dark ? Color.FromArgb(178, 178, 184) : Color.FromArgb(92, 95, 101);
                progressPercentLabel.ForeColor = statusLabel.ForeColor;
                activityRing.TrackColor = dark ? Color.FromArgb(77, 77, 81) : Color.FromArgb(226, 228, 232);
                activityRing.IndicatorColor = ForeColor;
                actionButton.FlatStyle = FlatStyle.Flat;
                actionButton.FlatAppearance.BorderColor = dark ? Color.FromArgb(77, 77, 81) : Color.FromArgb(202, 204, 208);
                actionButton.BackColor = dark ? Color.FromArgb(48, 48, 51) : Color.White;
                actionButton.ForeColor = ForeColor;
                Resize += delegate { LayoutUpgrade(); };
                Rectangle? handoff = options.HandoffBounds;
                if (handoff.HasValue)
                {
                    Rectangle area = Screen.FromRectangle(handoff.Value).WorkingArea;
                    Rectangle bounds = handoff.Value;
                    bounds.Width = Math.Min(bounds.Width, area.Width);
                    bounds.Height = Math.Min(bounds.Height, area.Height);
                    bounds.X = Math.Max(area.Left, Math.Min(bounds.X, area.Right - bounds.Width));
                    bounds.Y = Math.Max(area.Top, Math.Min(bounds.Y, area.Bottom - bounds.Height));
                    StartPosition = FormStartPosition.Manual;
                    Bounds = bounds;
                }
                LayoutUpgrade();
            }
            Shown += async delegate
            {
                if (options.UpgradeExisting) LayoutUpgrade();
                await RunAsync();
            };
            FormClosing += OnFormClosing;
        }

        private void LayoutUpgrade()
        {
            int center = ClientSize.Width / 2;
            int margin = ScalePx(32);
            int maxWidth = Math.Max(ScalePx(320), ClientSize.Width - margin * 2);
            int titleWidth = Math.Min(ScalePx(520), maxWidth);
            int statusWidth = Math.Min(ScalePx(560), maxWidth);
            int titleHeight = Math.Max(
                ScalePx(32),
                TextRenderer.MeasureText(titleLabel.Text ?? String.Empty, titleLabel.Font, new Size(titleWidth, int.MaxValue), TextFormatFlags.WordBreak).Height + ScalePx(6));
            int statusMinHeight = failed ? ScalePx(108) : ScalePx(48);
            int statusHeight = Math.Max(
                statusMinHeight,
                TextRenderer.MeasureText(statusLabel.Text ?? String.Empty, statusLabel.Font, new Size(statusWidth, int.MaxValue), TextFormatFlags.WordBreak).Height + ScalePx(8));
            int ringSize = ScalePx(20);
            int percentHeight = Math.Max(
                ScalePx(24),
                TextRenderer.MeasureText("100%  ·  100.0 MB / 100.0 MB", progressPercentLabel.Font).Height + ScalePx(4));
            int buttonWidth = Math.Max(
                ScalePx(96),
                TextRenderer.MeasureText(actionButton.Text ?? String.Empty, actionButton.Font).Width + ScalePx(28));
            int buttonHeight = Math.Max(ScalePx(34), TextRenderer.MeasureText(actionButton.Text ?? String.Empty, actionButton.Font).Height + ScalePx(14));
            int linkWidth = Math.Min(
                Math.Max(ScalePx(310), TextRenderer.MeasureText(offlineLink.Text ?? String.Empty, offlineLink.Font).Width + ScalePx(24)),
                maxWidth);
            int linkHeight = Math.Max(ScalePx(24), TextRenderer.MeasureText(offlineLink.Text ?? String.Empty, offlineLink.Font).Height + ScalePx(6));

            int gapSm = ScalePx(12);
            int gapMd = ScalePx(18);
            int totalHeight = titleHeight + gapSm + statusHeight + gapMd
                + (failed ? 0 : ringSize + gapSm + percentHeight + gapMd)
                + buttonHeight + (offlineLink.Visible ? gapSm + linkHeight : 0);
            int y = Math.Max(ScalePx(48), (ClientSize.Height - totalHeight) / 2);

            titleLabel.Location = new Point(center - titleWidth / 2, y);
            titleLabel.Size = new Size(titleWidth, titleHeight);
            titleLabel.TextAlign = ContentAlignment.MiddleCenter;
            y += titleHeight + gapSm;

            statusLabel.Location = new Point(center - statusWidth / 2, y);
            statusLabel.Size = new Size(statusWidth, statusHeight);
            statusLabel.TextAlign = ContentAlignment.MiddleCenter;
            y += statusHeight + gapMd;

            if (!failed)
            {
                activityRing.Location = new Point(center - ringSize / 2, y);
                activityRing.Size = new Size(ringSize, ringSize);
                y += ringSize + gapSm;

                progressPercentLabel.Location = new Point(center - statusWidth / 2, y);
                progressPercentLabel.Size = new Size(statusWidth, percentHeight);
                y += percentHeight + gapMd;
            }

            actionButton.Location = new Point(center - buttonWidth / 2, y);
            actionButton.Size = new Size(buttonWidth, buttonHeight);
            y += buttonHeight + gapSm;

            offlineLink.Location = new Point(center - linkWidth / 2, y);
            offlineLink.Size = new Size(linkWidth, linkHeight);
            offlineLink.TextAlign = ContentAlignment.MiddleCenter;
        }

        private async Task RunAsync()
        {
            BootstrapInstaller installer = new BootstrapInstaller(options, SetStatus, SetProgress);
            try
            {
                BootstrapResult result = await installer.ExecuteAsync(cancellation.Token);
                WriteResult(options.ResultFile, result);
                running = false;
                Close();
            }
            catch (Exception error)
            {
                BootstrapResult result = installer.Failure(error);
                WriteResult(options.ResultFile, result);
                running = false;
                failed = true;
                activityRing.Visible = false;
                progressPercentLabel.Visible = false;
                titleLabel.Text = options.UpgradeExisting
                    ? BootstrapText.L("DSH-Portable 更新失败", "DSH-Portable update failed")
                    : BootstrapText.L("未能准备 DSH-Portable", "Could not prepare DSH-Portable");
                statusLabel.Text = result.Message;
                statusLabel.ForeColor = options.UpgradeExisting && options.DarkTheme
                    ? Color.FromArgb(255, 110, 110) : Color.FromArgb(176, 38, 38);
                offlineLink.Visible = true;
                actionButton.Enabled = true;
                actionButton.Text = BootstrapText.L("关闭", "Close");
                if (options.UpgradeExisting) LayoutUpgrade();
                else statusLabel.Size = new Size(ScalePx(464), ScalePx(48));
                ActiveControl = actionButton;
            }
        }

        private void SetStatus(string text)
        {
            if (InvokeRequired) { BeginInvoke(new Action<string>(SetStatus), text); return; }
            statusLabel.Text = text;
        }

        private void SetProgress(long current, long total)
        {
            if (InvokeRequired) { BeginInvoke(new Action<long, long>(SetProgress), current, total); return; }
            if (total <= 0) return;
            int value = (int)Math.Max(0, Math.Min(100, current * 100L / total));
            activityRing.Indeterminate = false;
            activityRing.Value = value;
            progressPercentLabel.Text = value + "%" + "  ·  " + FormatBytes(current) + " / " + FormatBytes(total);
            progressPercentLabel.Visible = true;
        }

        private static string FormatBytes(long bytes)
        {
            if (bytes < 1024) return Math.Max(0, bytes) + " B";
            if (bytes < 1024L * 1024L) return (bytes / 1024D).ToString("0.0") + " KB";
            return (bytes / 1024D / 1024D).ToString("0.0") + " MB";
        }

        private void OnFormClosing(object sender, FormClosingEventArgs eventArgs)
        {
            if (!running) return;
            cancellation.Cancel();
            eventArgs.Cancel = true;
        }

        internal static void WriteResult(string filename, BootstrapResult result)
        {
            if (String.IsNullOrWhiteSpace(filename)) return;
            string full = Path.GetFullPath(filename);
            Directory.CreateDirectory(Path.GetDirectoryName(full));
            using (FileStream stream = new FileStream(full, FileMode.Create, FileAccess.Write, FileShare.Read))
            {
                DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(BootstrapResult));
                serializer.WriteObject(stream, result);
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            BootstrapOptions options = null;
            try
            {
                options = BootstrapOptions.Parse(args);
                if (options.ShowHelp)
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    MessageBox.Show(
                        BootstrapOptions.HelpText(),
                        BootstrapText.L("DSH-Portable 帮助", "DSH-Portable Help"),
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return 0;
                }
                if (!String.IsNullOrWhiteSpace(options.ResultFile))
                {
                    BootstrapInstaller installer = new BootstrapInstaller(options, null, null);
                    try
                    {
                        BootstrapResult result = installer.ExecuteAsync(CancellationToken.None).GetAwaiter().GetResult();
                        BootstrapWindow.WriteResult(options.ResultFile, result);
                        return 0;
                    }
                    catch (Exception error)
                    {
                        BootstrapWindow.WriteResult(options.ResultFile, installer.Failure(error));
                        return 1;
                    }
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                if (!options.DestinationExplicit && !BootstrapInstaller.IsCompletePortable(options.Destination) && !BootstrapInstaller.HasPendingUpdate(options.Destination))
                {
                    using (FolderBrowserDialog dialog = new FolderBrowserDialog())
                    {
                        dialog.Description = BootstrapText.L("选择 DSH-Portable 的保存位置", "Choose where to save DSH-Portable");
                        dialog.ShowNewFolderButton = true;
                        dialog.SelectedPath = Path.GetDirectoryName(Application.ExecutablePath);
                        if (dialog.ShowDialog() != DialogResult.OK) return 0;
                        options.Destination = Path.GetFullPath(Path.Combine(dialog.SelectedPath, "DSH-Portable"));
                        options.DestinationExplicit = true;
                    }
                }
                Application.Run(new BootstrapWindow(options));
                return 0;
            }
            catch (Exception error)
            {
                if (options != null) BootstrapWindow.WriteResult(options.ResultFile, new BootstrapResult
                {
                    Status = "failed",
                    Destination = options.Destination,
                    Message = error.Message,
                });
                else MessageBox.Show(error.Message, "DSH-Portable", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }
        }
    }
}
