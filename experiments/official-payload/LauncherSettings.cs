// Canonical 1.x Settings & Mirror Engine + Multi-Environment path resolver.
// Shared across Supervisor launch, maintenance dialogs, and update engine handoff.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class LauncherSettings {
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly object Sync = new object();
    private static readonly Regex EnvIdPattern = new Regex(@"^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$", RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex ReservedDevicePattern = new Regex(@"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex WhitespaceOrControlPattern = new Regex(@"[\s\x00-\x1f\x7f]", RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex AuthorityAtPattern = new Regex(@"^[a-z][a-z0-9+.-]*://[^/]*@", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static string _cachedFile;
    private static long _cachedTicks = -1;
    private static long _cachedLength = -1;
    private static Snapshot _cachedSnapshot;

    internal sealed class Snapshot {
        public string ActiveEnvironment = "default";
        public string CustomUpdateMirror = "";
        public string UpdateChannel = "stable";
        public bool UpdateCheckEnabled = true;
        public string CloseBehavior = "minimize-to-tray";
        public string ProxyMode = "system";
        public string ProxyUrl = "";
    }

    internal static string SettingsFilePath(string root) {
        return Path.Combine(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar), "data", "launcher-settings.json");
    }

    internal static bool IsValidEnvironmentId(string value) {
        if (String.IsNullOrEmpty(value)) return false;
        if (String.Equals(value, "default", StringComparison.Ordinal)) return true;
        return EnvIdPattern.IsMatch(value) && !ReservedDevicePattern.IsMatch(value);
    }

    internal static string NormalizeEnvironmentId(string value) {
        string trimmed = (value ?? String.Empty).Trim().ToLowerInvariant();
        if (trimmed.Length == 0 || String.Equals(trimmed, "default", StringComparison.Ordinal)) return "default";
        if (!IsValidEnvironmentId(trimmed)) throw new IOException("Invalid portable environment identifier: " + value);
        return trimmed;
    }

    internal static string ResolveEnvDataRoot(string root, string environmentId) {
        string baseRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        string normalized = NormalizeEnvironmentId(environmentId);
        return String.Equals(normalized, "default", StringComparison.Ordinal)
            ? Path.Combine(baseRoot, "data")
            : Path.Combine(baseRoot, "environments", normalized, "data");
    }

    internal static bool IsLoopbackHost(Uri uri) {
        if (uri == null || !uri.IsAbsoluteUri) return false;
        string host = uri.Host ?? String.Empty;
        if (String.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            || String.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
            || String.Equals(host, "::1", StringComparison.OrdinalIgnoreCase)
            || String.Equals(host, "[::1]", StringComparison.OrdinalIgnoreCase))
            return true;
        if (uri.HostNameType == UriHostNameType.IPv6) {
            IPAddress addr;
            if (IPAddress.TryParse(uri.DnsSafeHost, out addr) && IPAddress.IPv6Loopback.Equals(addr))
                return true;
        }
        return false;
    }

    internal static bool TryNormalizeMirrorUrl(string value, out string normalized, out string error) {
        string trimmed = (value ?? String.Empty).Trim();
        if (trimmed.Length == 0) {
            normalized = String.Empty;
            error = null;
            return true;
        }
        if (WhitespaceOrControlPattern.IsMatch(trimmed)) {
            normalized = String.Empty;
            error = "Custom update mirror must not contain whitespace or control characters.";
            return false;
        }
        if (trimmed.IndexOf('?') >= 0 || trimmed.IndexOf('#') >= 0 || AuthorityAtPattern.IsMatch(trimmed)) {
            normalized = String.Empty;
            error = "Custom update mirror must be an HTTPS or loopback HTTP URL without credentials, query, or fragment.";
            return false;
        }
        Uri parsed;
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out parsed) || !parsed.IsAbsoluteUri) {
            normalized = String.Empty;
            error = "Custom update mirror must be a valid HTTPS or loopback HTTP URL.";
            return false;
        }
        bool allowedScheme = parsed.Scheme == Uri.UriSchemeHttps
            || (parsed.Scheme == Uri.UriSchemeHttp && IsLoopbackHost(parsed));
        if (!allowedScheme || String.IsNullOrEmpty(parsed.Host)
            || !String.IsNullOrEmpty(parsed.UserInfo)
            || !String.IsNullOrEmpty(parsed.Query)
            || !String.IsNullOrEmpty(parsed.Fragment)) {
            normalized = String.Empty;
            error = "Custom update mirror must be an HTTPS or loopback HTTP URL without credentials, query, or fragment.";
            return false;
        }
        string host = parsed.Host;
        if (parsed.HostNameType == UriHostNameType.IPv6) {
            IPAddress addr;
            if (IPAddress.TryParse(parsed.DnsSafeHost, out addr))
                host = "[" + addr.ToString() + "]";
        }
        string port = parsed.IsDefaultPort ? String.Empty : ":" + parsed.Port.ToString(CultureInfo.InvariantCulture);
        string pathPart = String.IsNullOrEmpty(parsed.AbsolutePath) ? "/" : parsed.AbsolutePath;
        if (!pathPart.EndsWith("/", StringComparison.Ordinal)) pathPart += "/";
        normalized = parsed.Scheme + "://" + host + port + pathPart;
        error = null;
        return true;
    }

    internal static bool TryNormalizeProxyUrl(string value, out string normalized) {
        string trimmed = (value ?? String.Empty).Trim();
        if (trimmed.Length == 0) { normalized = String.Empty; return true; }
        if (WhitespaceOrControlPattern.IsMatch(trimmed)) { normalized = String.Empty; return false; }
        Uri parsed;
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out parsed)
            || (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps)
            || String.IsNullOrEmpty(parsed.Host)
            || !String.IsNullOrEmpty(parsed.Query)
            || !String.IsNullOrEmpty(parsed.Fragment)) {
            normalized = String.Empty;
            return false;
        }
        normalized = parsed.AbsoluteUri.TrimEnd('/');
        return true;
    }

    private static Mutex OpenSettingsMutex(string fullPath) {
        using (var sha = SHA256.Create()) {
            string hex = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes((fullPath ?? String.Empty).ToLowerInvariant()))).Replace("-", "").ToLowerInvariant();
            return new Mutex(false, "Local\\DSHPortable1x-Settings-" + hex);
        }
    }

    private static string ReadTextShared(string filename) {
        for (int attempt = 0; attempt < 5; attempt++) {
            try {
                using (var stream = new FileStream(filename, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream, Encoding.UTF8)) {
                    return reader.ReadToEnd();
                }
            } catch (IOException) {
                if (attempt == 4) throw;
                Thread.Sleep(15);
            }
        }
        return String.Empty;
    }

    internal static Dictionary<string, object> ReadRaw(string root) {
        string file = SettingsFilePath(root);
        if (!File.Exists(file)) return new Dictionary<string, object>(StringComparer.Ordinal);
        try {
            var parsed = Json.Deserialize<Dictionary<string, object>>(ReadTextShared(file));
            return parsed != null ? new Dictionary<string, object>(parsed, StringComparer.Ordinal) : new Dictionary<string, object>(StringComparer.Ordinal);
        } catch {
            return new Dictionary<string, object>(StringComparer.Ordinal);
        }
    }

    private static Snapshot CloneSnapshot(Snapshot src) {
        return new Snapshot {
            ActiveEnvironment = src.ActiveEnvironment,
            CustomUpdateMirror = src.CustomUpdateMirror,
            UpdateChannel = src.UpdateChannel,
            UpdateCheckEnabled = src.UpdateCheckEnabled,
            CloseBehavior = src.CloseBehavior,
            ProxyMode = src.ProxyMode,
            ProxyUrl = src.ProxyUrl,
        };
    }

    internal static Snapshot Load(string root) {
        string file = SettingsFilePath(root);
        try {
            if (File.Exists(file)) {
                var info = new FileInfo(file);
                long ticks = info.LastWriteTimeUtc.Ticks;
                long len = info.Length;
                lock (Sync) {
                    if (_cachedSnapshot != null
                        && String.Equals(_cachedFile, file, StringComparison.OrdinalIgnoreCase)
                        && _cachedTicks == ticks && _cachedLength == len) {
                        return CloneSnapshot(_cachedSnapshot);
                    }
                }
                Snapshot fresh = ParseSnapshot(ReadRaw(root));
                lock (Sync) {
                    _cachedFile = file;
                    _cachedTicks = ticks;
                    _cachedLength = len;
                    _cachedSnapshot = fresh;
                }
                return CloneSnapshot(fresh);
            }
        } catch { }
        return ParseSnapshot(ReadRaw(root));
    }

    private static Snapshot ParseSnapshot(Dictionary<string, object> raw) {
        var snap = new Snapshot();
        object val;
        if (raw.TryGetValue("activeEnvironment", out val) && val is string && IsValidEnvironmentId(((string)val).Trim().ToLowerInvariant()))
            snap.ActiveEnvironment = NormalizeEnvironmentId((string)val);
        if (raw.TryGetValue("customUpdateMirror", out val) && val is string) {
            string norm, err;
            if (TryNormalizeMirrorUrl((string)val, out norm, out err)) snap.CustomUpdateMirror = norm;
        }
        if (raw.TryGetValue("updateChannel", out val) && val is string) {
            string ch = ((string)val).Trim().ToLowerInvariant();
            if (ch == "stable" || ch == "nightly") snap.UpdateChannel = ch;
        }
        if (raw.TryGetValue("updateCheckEnabled", out val) && val is bool)
            snap.UpdateCheckEnabled = (bool)val;
        if (raw.TryGetValue("closeBehavior", out val) && val is string) {
            string cb = ((string)val).Trim().ToLowerInvariant();
            if (cb == "exit" || cb == "minimize-to-tray" || cb == "tray")
                snap.CloseBehavior = cb == "tray" ? "minimize-to-tray" : cb;
        }
        if (raw.TryGetValue("proxy", out val)) {
            var proxyObj = val as Dictionary<string, object>;
            if (proxyObj != null) {
                object modeVal, urlVal;
                if (proxyObj.TryGetValue("mode", out modeVal) && modeVal is string) {
                    string m = ((string)modeVal).Trim().ToLowerInvariant();
                    if (m == "system" || m == "custom" || m == "direct") snap.ProxyMode = m;
                }
                if (proxyObj.TryGetValue("url", out urlVal) && urlVal is string) {
                    string normProxy;
                    if (TryNormalizeProxyUrl((string)urlVal, out normProxy)) snap.ProxyUrl = normProxy;
                }
            }
        }
        return snap;
    }

    internal static Dictionary<string, object> Update(string root, Action<Dictionary<string, object>> mutator) {
        string file = SettingsFilePath(root);
        string dir = Path.GetDirectoryName(file);
        lock (Sync) {
            using (Mutex mutex = OpenSettingsMutex(file)) {
                bool acquired = false;
                try {
                    try { acquired = mutex.WaitOne(TimeSpan.FromSeconds(15)); }
                    catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired) throw new TimeoutException("Timed out waiting to update 1.x launcher settings.");
                    Dictionary<string, object> settings = ReadRaw(root);
                    settings["schemaVersion"] = 2;
                    if (mutator != null) mutator(settings);
                    if (!String.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    string temp = file + "." + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture) + "." + Guid.NewGuid().ToString("N") + ".tmp";
                    try {
                        byte[] bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(settings) + Environment.NewLine);
                        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                            stream.Write(bytes, 0, bytes.Length);
                            stream.Flush(true);
                        }
                        for (int attempt = 0; attempt < 10; attempt++) {
                            try {
                                if (File.Exists(file)) File.Replace(temp, file, null);
                                else File.Move(temp, file);
                                break;
                            } catch (IOException) {
                                if (attempt == 9) throw;
                                Thread.Sleep(20);
                            } catch (UnauthorizedAccessException) {
                                if (attempt == 9) throw;
                                Thread.Sleep(20);
                            }
                        }
                    } finally {
                        try { if (File.Exists(temp)) File.Delete(temp); } catch { }
                    }
                    _cachedSnapshot = null;
                    return settings;
                } finally {
                    if (acquired) {
                        try { mutex.ReleaseMutex(); } catch (ApplicationException) { }
                    }
                }
            }
        }
    }
}
