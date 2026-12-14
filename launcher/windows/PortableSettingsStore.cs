using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace DshPortable
{
    internal static class PortableSettingsStore
    {
        private static readonly object SettingsSync = new object();

        internal static string ResolveBaseStateRoot(string stateRoot, string environmentId)
        {
            if (String.IsNullOrWhiteSpace(stateRoot)) return String.Empty;
            string full = Path.GetFullPath(stateRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (String.IsNullOrEmpty(environmentId) || String.Equals(environmentId, "default", StringComparison.Ordinal))
                return full;
            string leafName = Path.GetFileName(full);
            DirectoryInfo envDirectory = Directory.GetParent(full);
            if (envDirectory == null
                || !String.Equals(leafName, environmentId, StringComparison.OrdinalIgnoreCase)
                || !String.Equals(Path.GetFileName(envDirectory.FullName), "environments", StringComparison.OrdinalIgnoreCase))
            {
                return full;
            }
            DirectoryInfo baseDirectory = Directory.GetParent(envDirectory.FullName);
            return baseDirectory == null
                ? full
                : baseDirectory.FullName.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        }

        internal static string SettingsPath(string baseStateRoot)
        {
            if (String.IsNullOrWhiteSpace(baseStateRoot)) return String.Empty;
            string normalized = Path.GetFullPath(baseStateRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return Path.Combine(normalized, "data", "launcher-settings.json");
        }

        internal static bool IsLoopbackHost(Uri uri)
        {
            if (uri == null || !uri.IsAbsoluteUri) return false;
            string host = uri.Host ?? String.Empty;
            if (String.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || String.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
                || String.Equals(host, "::1", StringComparison.OrdinalIgnoreCase)
                || String.Equals(host, "[::1]", StringComparison.OrdinalIgnoreCase))
                return true;
            if (uri.HostNameType == UriHostNameType.IPv6)
            {
                IPAddress address;
                if (IPAddress.TryParse(uri.DnsSafeHost, out address) && IPAddress.IPv6Loopback.Equals(address))
                    return true;
            }
            return false;
        }

        internal static bool IsAllowedMirrorUri(Uri uri)
        {
            if (uri == null || !uri.IsAbsoluteUri) return false;
            if (!String.IsNullOrEmpty(uri.UserInfo) || !String.IsNullOrEmpty(uri.Query) || !String.IsNullOrEmpty(uri.Fragment))
                return false;
            if (uri.Scheme == Uri.UriSchemeHttps) return !String.IsNullOrEmpty(uri.Host);
            if (uri.Scheme == Uri.UriSchemeHttp) return IsLoopbackHost(uri);
            return false;
        }

        internal static bool TryNormalizeCustomUpdateMirror(string value, out string normalized, out string error)
        {
            string trimmed = (value ?? String.Empty).Trim();
            if (trimmed.Length == 0)
            {
                normalized = String.Empty;
                error = null;
                return true;
            }
            if (Regex.IsMatch(trimmed, "[\\s\\x00-\\x1f\\x7f]", RegexOptions.CultureInvariant))
            {
                normalized = String.Empty;
                error = "Custom update mirror must not contain whitespace or control characters.";
                return false;
            }
            if (trimmed.IndexOf('?') >= 0 || trimmed.IndexOf('#') >= 0
                || Regex.IsMatch(trimmed, "^[a-z][a-z0-9+.-]*://[^/]*@", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            {
                normalized = String.Empty;
                error = "Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.";
                return false;
            }
            Uri parsed;
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out parsed) || !IsAllowedMirrorUri(parsed))
            {
                normalized = String.Empty;
                error = "Custom update mirror must be an HTTPS or loopback HTTP URL without credentials or query parameters.";
                return false;
            }
            string normalizedHost = parsed.Host;
            if (parsed.HostNameType == UriHostNameType.IPv6)
            {
                IPAddress address;
                if (IPAddress.TryParse(parsed.DnsSafeHost, out address))
                    normalizedHost = "[" + address.ToString() + "]";
            }
            string portPart = parsed.IsDefaultPort
                ? String.Empty
                : ":" + parsed.Port.ToString(CultureInfo.InvariantCulture);
            string pathPart = String.IsNullOrEmpty(parsed.AbsolutePath) ? "/" : parsed.AbsolutePath;
            if (!pathPart.EndsWith("/", StringComparison.Ordinal)) pathPart += "/";
            normalized = parsed.Scheme + "://" + normalizedHost + portPart + pathPart;
            error = null;
            return true;
        }

        internal static string NormalizeCustomUpdateMirrorOrEmpty(string value)
        {
            string normalized;
            string ignored;
            return TryNormalizeCustomUpdateMirror(value, out normalized, out ignored) ? normalized : String.Empty;
        }

        internal static string[] ResolveCustomOrEnvMirrorPrefixes(string envMirrors, string customMirror)
        {
            return ResolveMirrorPrefixes(envMirrors, customMirror, null);
        }

        internal static string[] ResolveMirrorPrefixes(string envMirrors, string customMirror, string[] defaultPrefixes)
        {
            string configured = (envMirrors ?? String.Empty).Trim();
            if (Regex.IsMatch(configured, "^(off|none|0|false)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                return new string[0];

            List<string> list = new List<string>();
            string normalizedCustom = NormalizeCustomUpdateMirrorOrEmpty(customMirror);
            if (!String.IsNullOrEmpty(normalizedCustom))
                list.Add(normalizedCustom);

            if (configured.Length > 0)
            {
                foreach (string rawItem in configured.Split(','))
                {
                    string candidate = NormalizeCustomUpdateMirrorOrEmpty(rawItem);
                    if (!String.IsNullOrEmpty(candidate) && !list.Contains(candidate))
                        list.Add(candidate);
                }
            }

            if (defaultPrefixes != null)
            {
                foreach (string prefix in defaultPrefixes)
                {
                    if (!String.IsNullOrEmpty(prefix) && !list.Contains(prefix))
                        list.Add(prefix);
                }
            }
            return list.ToArray();
        }

        internal static Dictionary<string, object> ReadObject(string filename)
        {
            if (String.IsNullOrWhiteSpace(filename) || !File.Exists(filename))
                return new Dictionary<string, object>(StringComparer.Ordinal);
            try
            {
                string text = ReadTextShared(filename);
                object parsed = JsonCodec.Parse(text);
                Dictionary<string, object> dict = parsed as Dictionary<string, object>;
                return dict ?? new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (FileNotFoundException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (DirectoryNotFoundException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (FormatException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (ArgumentException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (InvalidOperationException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
            catch (OverflowException)
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
        }

        internal static Dictionary<string, object> ReadSettings(string baseStateRoot)
        {
            return ReadObject(SettingsPath(baseStateRoot));
        }

        private static Mutex OpenSettingsMutex(string fullPath)
        {
            byte[] bytes = Encoding.UTF8.GetBytes((fullPath ?? String.Empty).ToLowerInvariant());
            byte[] hash;
            using (SHA256 sha = SHA256.Create())
            {
                hash = sha.ComputeHash(bytes);
            }
            StringBuilder name = new StringBuilder("Local\\DSH-Portable-Settings-", 96);
            foreach (byte value in hash) name.Append(value.ToString("x2", CultureInfo.InvariantCulture));
            return new Mutex(false, name.ToString());
        }

        internal static void WriteObjectAtomic(string filename, IDictionary<string, object> value)
        {
            string full = Path.GetFullPath(filename);
            string directory = Path.GetDirectoryName(full);
            if (!String.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            string serialized = JsonCodec.Serialize(value ?? new Dictionary<string, object>(StringComparer.Ordinal)) + Environment.NewLine;
            string stamp = "." + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture)
                + "." + Guid.NewGuid().ToString("N");
            string temporary = full + stamp + ".tmp";
            string backup = full + stamp + ".bak";
            try
            {
                File.WriteAllText(temporary, serialized, new UTF8Encoding(false));
                const int maxAttempts = 10;
                for (int attempt = 0; attempt < maxAttempts; attempt++)
                {
                    try
                    {
                        if (File.Exists(full))
                        {
                            try
                            {
                                File.Replace(temporary, full, backup, true);
                            }
                            catch (PlatformNotSupportedException)
                            {
                                File.Copy(temporary, full, true);
                            }
                        }
                        else
                        {
                            File.Move(temporary, full);
                        }
                        break;
                    }
                    catch (IOException)
                    {
                        if (attempt == maxAttempts - 1) throw;
                        Thread.Sleep(20);
                    }
                    catch (UnauthorizedAccessException)
                    {
                        if (attempt == maxAttempts - 1) throw;
                        Thread.Sleep(20);
                    }
                }
            }
            finally
            {
                try { if (File.Exists(temporary)) File.Delete(temporary); } catch { }
                try { if (File.Exists(backup)) File.Delete(backup); } catch { }
            }
        }

        internal static Dictionary<string, object> UpdateLauncherSettings(string baseStateRoot, Action<Dictionary<string, object>> mutator)
        {
            string filename = SettingsPath(baseStateRoot);
            if (String.IsNullOrEmpty(filename))
                throw new InvalidOperationException("Settings base state root is unavailable.");
            string full = Path.GetFullPath(filename);
            lock (SettingsSync)
            {
                using (Mutex mutex = OpenSettingsMutex(full))
                {
                    bool acquired = false;
                    try
                    {
                        try
                        {
                            acquired = mutex.WaitOne(TimeSpan.FromSeconds(15));
                        }
                        catch (AbandonedMutexException)
                        {
                            acquired = true;
                        }
                        if (!acquired)
                            throw new TimeoutException("Timed out waiting to update launcher settings.");
                        Dictionary<string, object> settings = ReadObject(full);
                        settings["schemaVersion"] = 2L;
                        if (mutator != null) mutator(settings);
                        WriteObjectAtomic(full, settings);
                        return settings;
                    }
                    finally
                    {
                        if (acquired)
                        {
                            try { mutex.ReleaseMutex(); }
                            catch (ApplicationException) { }
                        }
                    }
                }
            }
        }

        internal static bool GetBoolean(IDictionary<string, object> settings, string key, bool fallback)
        {
            object value;
            if (settings != null && settings.TryGetValue(key, out value) && value is bool)
                return (bool)value;
            return fallback;
        }

        internal static string GetString(IDictionary<string, object> settings, string key, string fallback)
        {
            object value;
            if (settings != null && settings.TryGetValue(key, out value) && value is string)
                return (string)value;
            return fallback;
        }

        internal static bool IsPortableFolderCacheEnabled(string root, string baseStateRoot)
        {
            try
            {
                if (!String.IsNullOrWhiteSpace(root) && File.Exists(Path.Combine(root, "portable-cache.flag")))
                    return true;
                Dictionary<string, object> settings = ReadSettings(baseStateRoot);
                return GetBoolean(settings, "keepCacheInPortableFolder", false);
            }
            catch
            {
                return false;
            }
        }

        internal static string ReadCustomUpdateMirror(string baseStateRoot)
        {
            try
            {
                Dictionary<string, object> settings = ReadSettings(baseStateRoot);
                return NormalizeCustomUpdateMirrorOrEmpty(GetString(settings, "customUpdateMirror", String.Empty));
            }
            catch
            {
                return String.Empty;
            }
        }

        internal static Dictionary<string, object> ReadEffectiveSettingsSnapshot(string baseStateRoot)
        {
            Dictionary<string, object> source = ReadSettings(baseStateRoot);
            bool legacyUpdateCheck = GetBoolean(source, "updateCheckEnabled", false);
            bool productUpdateCheckEnabled = source.ContainsKey("productUpdateCheckEnabled") && source["productUpdateCheckEnabled"] is bool
                ? (bool)source["productUpdateCheckEnabled"]
                : legacyUpdateCheck;
            bool engineUpdateCheckEnabled = source.ContainsKey("engineUpdateCheckEnabled") && source["engineUpdateCheckEnabled"] is bool
                ? (bool)source["engineUpdateCheckEnabled"]
                : legacyUpdateCheck;
            string close = String.Equals(GetString(source, "closeBehavior", "tray"), "exit", StringComparison.OrdinalIgnoreCase)
                ? "exit"
                : "tray";
            bool taskNotifications = !(source.ContainsKey("taskNotificationsEnabled") && source["taskNotificationsEnabled"] is bool && !(bool)source["taskNotificationsEnabled"]);
            bool keepCache = GetBoolean(source, "keepCacheInPortableFolder", false);
            string customMirror = NormalizeCustomUpdateMirrorOrEmpty(GetString(source, "customUpdateMirror", String.Empty));

            return new Dictionary<string, object>(StringComparer.Ordinal)
            {
                { "schemaVersion", 2 },
                { "closeBehavior", close },
                { "updateChannel", "stable" },
                { "updateCheckEnabled", productUpdateCheckEnabled },
                { "productUpdateCheckEnabled", productUpdateCheckEnabled },
                { "engineUpdateCheckEnabled", engineUpdateCheckEnabled },
                { "taskNotificationsEnabled", taskNotifications },
                { "keepCacheInPortableFolder", keepCache },
                { "customUpdateMirror", customMirror },
            };
        }

        private static string ReadTextShared(string filename)
        {
            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    using (FileStream stream = new FileStream(filename, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        return reader.ReadToEnd();
                    }
                }
                catch (IOException)
                {
                    if (attempt == 4) throw;
                    Thread.Sleep(15);
                }
            }
            return String.Empty;
        }

        private static class JsonCodec
        {
            internal static object Parse(string input)
            {
                if (input == null) throw new FormatException("Empty JSON.");
                int index = 0;
                SkipWhitespace(input, ref index);
                object value = ParseValue(input, ref index);
                SkipWhitespace(input, ref index);
                if (index != input.Length) throw new FormatException("Unexpected trailing JSON characters.");
                return value;
            }

            private static void SkipWhitespace(string input, ref int index)
            {
                while (index < input.Length && Char.IsWhiteSpace(input[index])) index++;
            }

            private static object ParseValue(string input, ref int index)
            {
                SkipWhitespace(input, ref index);
                if (index >= input.Length) throw new FormatException("Unexpected end of JSON.");
                char ch = input[index];
                if (ch == '{') return ParseObject(input, ref index);
                if (ch == '[') return ParseArray(input, ref index);
                if (ch == '"') return ParseString(input, ref index);
                if (ch == 't') { ExpectLiteral(input, ref index, "true"); return true; }
                if (ch == 'f') { ExpectLiteral(input, ref index, "false"); return false; }
                if (ch == 'n') { ExpectLiteral(input, ref index, "null"); return null; }
                if (ch == '-' || (ch >= '0' && ch <= '9')) return ParseNumber(input, ref index);
                throw new FormatException("Unexpected JSON token.");
            }

            private static Dictionary<string, object> ParseObject(string input, ref int index)
            {
                Dictionary<string, object> result = new Dictionary<string, object>(StringComparer.Ordinal);
                index++; // '{'
                SkipWhitespace(input, ref index);
                if (index < input.Length && input[index] == '}') { index++; return result; }
                while (true)
                {
                    SkipWhitespace(input, ref index);
                    if (index >= input.Length || input[index] != '"') throw new FormatException("Expected JSON property name.");
                    string key = ParseString(input, ref index);
                    SkipWhitespace(input, ref index);
                    if (index >= input.Length || input[index] != ':') throw new FormatException("Expected ':'.");
                    index++;
                    object value = ParseValue(input, ref index);
                    result[key] = value;
                    SkipWhitespace(input, ref index);
                    if (index >= input.Length) throw new FormatException("Unterminated JSON object.");
                    if (input[index] == '}') { index++; return result; }
                    if (input[index] != ',') throw new FormatException("Expected ',' or '}'.");
                    index++;
                }
            }

            private static List<object> ParseArray(string input, ref int index)
            {
                List<object> result = new List<object>();
                index++; // '['
                SkipWhitespace(input, ref index);
                if (index < input.Length && input[index] == ']') { index++; return result; }
                while (true)
                {
                    result.Add(ParseValue(input, ref index));
                    SkipWhitespace(input, ref index);
                    if (index >= input.Length) throw new FormatException("Unterminated JSON array.");
                    if (input[index] == ']') { index++; return result; }
                    if (input[index] != ',') throw new FormatException("Expected ',' or ']'.");
                    index++;
                }
            }

            private static string ParseString(string input, ref int index)
            {
                index++; // '"'
                StringBuilder builder = new StringBuilder();
                while (index < input.Length)
                {
                    char ch = input[index++];
                    if (ch == '"') return builder.ToString();
                    if (ch == '\\')
                    {
                        if (index >= input.Length) throw new FormatException("Unterminated escape.");
                        char esc = input[index++];
                        switch (esc)
                        {
                            case '"': builder.Append('"'); break;
                            case '\\': builder.Append('\\'); break;
                            case '/': builder.Append('/'); break;
                            case 'b': builder.Append('\b'); break;
                            case 'f': builder.Append('\f'); break;
                            case 'n': builder.Append('\n'); break;
                            case 'r': builder.Append('\r'); break;
                            case 't': builder.Append('\t'); break;
                            case 'u':
                                if (index + 4 > input.Length) throw new FormatException("Invalid unicode escape.");
                                int code = Int32.Parse(input.Substring(index, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                                builder.Append((char)code);
                                index += 4;
                                break;
                            default: throw new FormatException("Unsupported JSON escape.");
                        }
                    }
                    else
                    {
                        builder.Append(ch);
                    }
                }
                throw new FormatException("Unterminated JSON string.");
            }

            private static void ExpectLiteral(string input, ref int index, string literal)
            {
                if (index + literal.Length > input.Length || !String.Equals(input.Substring(index, literal.Length), literal, StringComparison.Ordinal))
                    throw new FormatException("Invalid JSON literal.");
                index += literal.Length;
            }

            private static object ParseNumber(string input, ref int index)
            {
                int start = index;
                if (input[index] == '-') index++;
                bool isFloat = false;
                while (index < input.Length)
                {
                    char ch = input[index];
                    if (ch >= '0' && ch <= '9') { index++; continue; }
                    if (ch == '.' || ch == 'e' || ch == 'E' || ch == '+' || ch == '-') { isFloat = true; index++; continue; }
                    break;
                }
                string token = input.Substring(start, index - start);
                if (!isFloat)
                {
                    long integer;
                    if (Int64.TryParse(token, NumberStyles.Integer, CultureInfo.InvariantCulture, out integer)) return integer;
                }
                double number;
                if (!Double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out number))
                    throw new FormatException("Invalid JSON number.");
                return number;
            }

            internal static string Serialize(object value)
            {
                StringBuilder builder = new StringBuilder();
                WriteValue(builder, value, 0);
                return builder.ToString();
            }

            private static void WriteIndent(StringBuilder builder, int depth)
            {
                for (int i = 0; i < depth * 2; i++) builder.Append(' ');
            }

            private static void WriteValue(StringBuilder builder, object value, int depth)
            {
                if (value == null) { builder.Append("null"); return; }
                if (value is bool) { builder.Append(((bool)value) ? "true" : "false"); return; }
                string text = value as string;
                if (text != null) { WriteString(builder, text); return; }
                if (value is int || value is long || value is short || value is byte)
                {
                    builder.Append(Convert.ToInt64(value, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture));
                    return;
                }
                if (value is float || value is double || value is decimal)
                {
                    builder.Append(Convert.ToDouble(value, CultureInfo.InvariantCulture).ToString("R", CultureInfo.InvariantCulture));
                    return;
                }
                IDictionary dict = value as IDictionary;
                if (dict != null)
                {
                    if (dict.Count == 0) { builder.Append("{}"); return; }
                    builder.Append("{\n");
                    bool first = true;
                    foreach (DictionaryEntry entry in dict)
                    {
                        if (!first) builder.Append(",\n");
                        first = false;
                        WriteIndent(builder, depth + 1);
                        WriteString(builder, Convert.ToString(entry.Key, CultureInfo.InvariantCulture) ?? String.Empty);
                        builder.Append(": ");
                        WriteValue(builder, entry.Value, depth + 1);
                    }
                    builder.Append('\n');
                    WriteIndent(builder, depth);
                    builder.Append('}');
                    return;
                }
                IEnumerable list = value as IEnumerable;
                if (list != null)
                {
                    List<object> items = new List<object>();
                    foreach (object item in list) items.Add(item);
                    if (items.Count == 0) { builder.Append("[]"); return; }
                    builder.Append("[\n");
                    for (int i = 0; i < items.Count; i++)
                    {
                        if (i > 0) builder.Append(",\n");
                        WriteIndent(builder, depth + 1);
                        WriteValue(builder, items[i], depth + 1);
                    }
                    builder.Append('\n');
                    WriteIndent(builder, depth);
                    builder.Append(']');
                    return;
                }
                WriteString(builder, Convert.ToString(value, CultureInfo.InvariantCulture) ?? String.Empty);
            }

            private static void WriteString(StringBuilder builder, string value)
            {
                builder.Append('"');
                foreach (char ch in value)
                {
                    switch (ch)
                    {
                        case '"': builder.Append("\\\""); break;
                        case '\\': builder.Append("\\\\"); break;
                        case '\b': builder.Append("\\b"); break;
                        case '\f': builder.Append("\\f"); break;
                        case '\n': builder.Append("\\n"); break;
                        case '\r': builder.Append("\\r"); break;
                        case '\t': builder.Append("\\t"); break;
                        default:
                            if (ch < 0x20)
                                builder.Append("\\u").Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
                            else
                                builder.Append(ch);
                            break;
                    }
                }
                builder.Append('"');
            }
        }
    }
}
