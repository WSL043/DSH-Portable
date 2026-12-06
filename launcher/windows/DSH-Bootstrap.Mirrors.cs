using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using DshPortable;

namespace DshPortableBootstrap
{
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

        internal static bool IsMirrorableReleaseAsset(string url)
        {
            return !String.IsNullOrEmpty(url) && ReleaseAsset.IsMatch(url);
        }

        internal static string[] Prefixes(string customMirror = "")
        {
            return PortableSettingsStore.ResolveMirrorPrefixes(
                Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS"),
                customMirror,
                DefaultPrefixes);
        }

        internal static string ReadCustomMirrorFromSettings(string stateRoot)
        {
            return PortableSettingsStore.ReadCustomUpdateMirror(stateRoot);
        }

        internal static List<string> CustomOrEnvRoutesFor(string url, string customMirror = "")
        {
            List<string> routes = new List<string>();
            if (!IsMirrorableReleaseAsset(url)) return routes;
            foreach (string prefix in PortableSettingsStore.ResolveCustomOrEnvMirrorPrefixes(
                Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS"),
                customMirror))
            {
                routes.Add(prefix + url);
            }
            return routes;
        }

        internal static List<string> RoutesFor(string url, string customMirror = "")
        {
            List<string> routes = new List<string>();
            if (!IsMirrorableReleaseAsset(url)) return routes;
            foreach (string prefix in Prefixes(customMirror)) routes.Add(prefix + url);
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

    internal sealed partial class BootstrapInstaller
    {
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

        private static Task<PortableManifest> DownloadManifestAsync(
            string url,
            CancellationToken cancellationToken,
            TimeSpan? timeout = null)
        {
            return DownloadManifestAsync(url, String.Empty, cancellationToken, timeout);
        }

        private static async Task<PortableManifest> DownloadManifestAsync(
            string url,
            string baseStateRoot,
            CancellationToken cancellationToken,
            TimeSpan? timeout = null)
        {
            string customMirror = UpdateMirrors.ReadCustomMirrorFromSettings(baseStateRoot);
            List<string> prioritizedRoutes = UpdateMirrors.CustomOrEnvRoutesFor(url, customMirror);
            foreach (string route in prioritizedRoutes)
            {
                try
                {
                    TimeSpan mirrorTimeout = timeout ?? TimeSpan.FromSeconds(10);
                    byte[] bytes = await FetchMetadataBytesAsync(route, cancellationToken, mirrorTimeout).ConfigureAwait(false);
                    byte[] signature = await FetchMetadataBytesAsync(route + ".sig", cancellationToken, mirrorTimeout).ConfigureAwait(false);
                    if (UpdateMirrors.VerifySignature(bytes, Encoding.UTF8.GetString(signature)))
                        return ParseManifest(bytes);
                }
                catch (Exception)
                {
                    if (cancellationToken.IsCancellationRequested) throw;
                }
            }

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
            foreach (string route in UpdateMirrors.RoutesFor(url, customMirror))
            {
                if (prioritizedRoutes.Contains(route)) continue;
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

        // Custom or env-configured mirror first when active, otherwise GitHub first then fallback mirrors.
        // Whatever route delivers the archive, its SHA-256 from the verified manifest decides.
        private async Task DownloadFileAsync(string url, string destination, long expectedBytes, CancellationToken cancellationToken)
        {
            List<string> routes = new List<string>();
            string customMirror = UpdateMirrors.ReadCustomMirrorFromSettings(ResolveProductStateRoot());
            if (!String.IsNullOrEmpty(url) && url.StartsWith("https://github.com/WSL043/DSH-Portable", StringComparison.Ordinal))
            {
                foreach (string prefix in PortableSettingsStore.ResolveCustomOrEnvMirrorPrefixes(
                    Environment.GetEnvironmentVariable("DSH_PORTABLE_UPDATE_MIRRORS"),
                    customMirror))
                {
                    string route = prefix + url;
                    if (!routes.Contains(route)) routes.Add(route);
                }
            }
            if (!routes.Contains(url)) routes.Add(url);
            foreach (string fallback in UpdateMirrors.RoutesFor(url, customMirror))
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
            if (allowHttp && uri.Scheme == Uri.UriSchemeHttp && PortableSettingsStore.IsLoopbackHost(uri)) return;
            throw new InvalidDataException(BootstrapText.L(label + " URL 必须使用 HTTPS。", label + " URL must use HTTPS."));
        }
    }
}
