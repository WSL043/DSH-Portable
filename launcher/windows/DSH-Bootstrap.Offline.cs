using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using DshPortable;
using Microsoft.Win32.SafeHandles;

namespace DshPortableBootstrap
{
    internal sealed partial class BootstrapInstaller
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

        // The staging child downloads the current core package (about 140 MB), verifies its signature
        // and repacks the capsule. A flat four-minute budget aborts that on slow links before the
        // transactional replace; give it the same half hour the downloader itself allows.
        private const int CorePreparationTimeoutMs = 1800000;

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
                    if (Directory.Exists(targetApp)) TryDeleteDirectory(targetApp);
                    CopyDirectoryRecursive(sourceApp, targetApp);
                }
            }
            else if (Directory.Exists(sourceApp))
            {
                TryDeleteFile(targetCapsuleManifest);
                TryDeleteFile(targetCapsuleArchive);
                if (Directory.Exists(targetApp)) TryDeleteDirectory(targetApp);
                CopyDirectoryRecursive(sourceApp, targetApp);
            }
            else
            {
                throw new InvalidOperationException(BootstrapText.L(
                    "当前安装的 DSH 内核文件不完整，无法在离线更新中保留。",
                    "The currently installed DSH core files are incomplete and cannot be preserved during an offline update."));
            }

            string sourceInstalledCores = Path.Combine(destination, "runtime", "installed-cores.json");
            if (File.Exists(sourceInstalledCores))
            {
                string targetInstalledCores = Path.Combine(extracted, "runtime", "installed-cores.json");
                EnsureDirectory(Path.GetDirectoryName(targetInstalledCores));
                File.Copy(sourceInstalledCores, targetInstalledCores, true);
            }
            string sourceCoresDir = Path.Combine(destination, "runtime", "cores");
            if (Directory.Exists(sourceCoresDir))
            {
                string targetCoresDir = Path.Combine(extracted, "runtime", "cores");
                if (Directory.Exists(targetCoresDir)) TryDeleteDirectory(targetCoresDir);
                CopyDirectoryRecursive(sourceCoresDir, targetCoresDir);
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

            string sourceComponentsPath = Path.Combine(destination, "licenses", "COMPONENTS.json");
            string stagedComponentsPath = Path.Combine(extracted, "licenses", "COMPONENTS.json");
            Dictionary<string, object> sourceComponents = PortableSettingsStore.ReadObject(sourceComponentsPath);
            Dictionary<string, object> stagedComponents = PortableSettingsStore.ReadObject(stagedComponentsPath);

            stagedComponents["dshVersion"] = current.DshVersion;
            if (!String.IsNullOrEmpty(current.DshCommit)) stagedComponents["dshCommit"] = current.DshCommit;
            if (!String.IsNullOrEmpty(current.DshChannel)) stagedComponents["dshChannel"] = current.DshChannel;
            if (!String.IsNullOrEmpty(current.RuntimeLayout)) stagedComponents["runtimeLayout"] = current.RuntimeLayout;

            foreach (string key in new[] { "dshPackage", "dshPackageSetSha256", "pluginMarketPackage", "pluginMarketVersion" })
            {
                object value;
                if (sourceComponents.TryGetValue(key, out value))
                    stagedComponents[key] = value;
                else if (String.Equals(key, "dshPackageSetSha256", StringComparison.Ordinal))
                    stagedComponents[key] = null;
            }
            PortableSettingsStore.WriteObjectAtomic(stagedComponentsPath, stagedComponents);
        }

        private static void CopyDirectoryRecursive(string sourceDir, string targetDir)
        {
            EnsureDirectory(targetDir);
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

        private void StageCurrentCore(string extracted, string state, string version, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            EnsureDirectory(state);
            string baseStateRoot = ResolveProductStateRoot();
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
            start.EnvironmentVariables["DSH_PORTABLE_BASE_STATE_ROOT"] = baseStateRoot;
            string customMirror = UpdateMirrors.ReadCustomMirrorFromSettings(baseStateRoot);
            if (!String.IsNullOrEmpty(customMirror)
                && (!start.EnvironmentVariables.ContainsKey("DSH_PORTABLE_UPDATE_MIRRORS")
                    || String.IsNullOrWhiteSpace(start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"])))
            {
                start.EnvironmentVariables["DSH_PORTABLE_UPDATE_MIRRORS"] = customMirror;
            }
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

    internal static class BootstrapFolderPicker
    {
        private static readonly Guid ClsidFileOpenDialog = new Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7");
        private static readonly Guid IidShellItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        private const uint FosPickFolders = 0x00000020;
        private const uint FosForceFileSystem = 0x00000040;
        private const uint FosPathMustExist = 0x00000800;
        private const uint SigdnFileSysPath = 0x80058000;
        private const int HrCancelled = unchecked((int)0x800704C7);

        [ComImport]
        [Guid("42f85136-db7e-439c-85f1-e4075d135fc8")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface INativeFileDialog
        {
            [PreserveSig] int ShowDialogWindow(IntPtr ownerHandle);
            void SetFilterSpecs(uint count, IntPtr specs);
            void SetActiveFilterIndex(uint index);
            void GetActiveFilterIndex(out uint index);
            void RegisterEvents(IntPtr events, out uint token);
            void UnregisterEvents(uint token);
            void ApplyOptions(uint flags);
            void ReadOptions(out uint flags);
            void ApplyDefaultFolder(INativeShellItem item);
            void ApplyFolder(INativeShellItem item);
            void ReadFolder(out INativeShellItem item);
            void ReadSelection(out INativeShellItem item);
            void ApplyName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void ReadName([MarshalAs(UnmanagedType.LPWStr)] out string name);
            void ApplyTitle([MarshalAs(UnmanagedType.LPWStr)] string caption);
            void ApplyConfirmText([MarshalAs(UnmanagedType.LPWStr)] string label);
            void ApplyNameCaption([MarshalAs(UnmanagedType.LPWStr)] string label);
            void ReadResult(out INativeShellItem item);
            void AppendPlace(INativeShellItem item, int placement);
            void ApplyDefaultExt([MarshalAs(UnmanagedType.LPWStr)] string ext);
            void Dismiss(int hr);
            void ApplyClientId(ref Guid id);
            void ResetClientData();
            void ApplyFilter(IntPtr filter);
        }

        [ComImport]
        [Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface INativeShellItem
        {
            void OpenHandler(IntPtr ctx, ref Guid handlerId, ref Guid targetIid, out IntPtr obj);
            void ReadParent(out INativeShellItem parent);
            [PreserveSig] int ReadDisplayName(uint kind, out IntPtr textPtr);
            void ReadAttributes(uint mask, out uint flags);
            void CompareItem(INativeShellItem other, uint hint, out int order);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
        private static extern int SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string path,
            IntPtr bindCtx,
            ref Guid iid,
            out INativeShellItem item);

        internal static bool TryCreateAndConfigureModernDialog(string title, string initialDirectory, out object rawDialog)
        {
            rawDialog = null;
            Type dialogType = Type.GetTypeFromCLSID(ClsidFileOpenDialog);
            if (dialogType == null) return false;
            object instance;
            try { instance = Activator.CreateInstance(dialogType); }
            catch (COMException) { return false; }
            INativeFileDialog dialog = instance as INativeFileDialog;
            if (dialog == null)
            {
                if (instance != null && Marshal.IsComObject(instance)) Marshal.ReleaseComObject(instance);
                return false;
            }
            INativeShellItem folderItem = null;
            try
            {
                uint opts;
                dialog.ReadOptions(out opts);
                dialog.ApplyOptions(opts | FosPickFolders | FosForceFileSystem | FosPathMustExist);
                if (!String.IsNullOrWhiteSpace(title)) dialog.ApplyTitle(title);
                if (!String.IsNullOrWhiteSpace(initialDirectory) && Directory.Exists(initialDirectory))
                {
                    Guid shellIid = IidShellItem;
                    if (SHCreateItemFromParsingName(initialDirectory, IntPtr.Zero, ref shellIid, out folderItem) == 0 && folderItem != null)
                    {
                        dialog.ApplyFolder(folderItem);
                    }
                }
                rawDialog = dialog;
                return true;
            }
            catch
            {
                if (Marshal.IsComObject(dialog)) Marshal.ReleaseComObject(dialog);
                return false;
            }
            finally
            {
                if (folderItem != null && Marshal.IsComObject(folderItem)) Marshal.ReleaseComObject(folderItem);
            }
        }

        internal static void ReleaseDialog(object rawDialog)
        {
            if (rawDialog != null && Marshal.IsComObject(rawDialog)) Marshal.ReleaseComObject(rawDialog);
        }

        internal static bool TryPickFolder(string title, string initialDirectory, out string selectedPath)
        {
            selectedPath = null;
            object rawDialog;
            if (TryCreateAndConfigureModernDialog(title, initialDirectory, out rawDialog))
            {
                INativeFileDialog dialog = (INativeFileDialog)rawDialog;
                INativeShellItem resultItem = null;
                try
                {
                    int hr = dialog.ShowDialogWindow(IntPtr.Zero);
                    if (hr == HrCancelled) return false;
                    if (hr == 0)
                    {
                        dialog.ReadResult(out resultItem);
                        if (resultItem != null)
                        {
                            IntPtr pathPtr = IntPtr.Zero;
                            try
                            {
                                if (resultItem.ReadDisplayName(SigdnFileSysPath, out pathPtr) == 0 && pathPtr != IntPtr.Zero)
                                {
                                    selectedPath = Marshal.PtrToStringUni(pathPtr);
                                    if (!String.IsNullOrWhiteSpace(selectedPath)) return true;
                                }
                            }
                            finally
                            {
                                if (pathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(pathPtr);
                            }
                        }
                    }
                }
                catch
                {
                    // Fall through to legacy FolderBrowserDialog only when modern COM dialog fails unexpectedly.
                }
                finally
                {
                    if (resultItem != null && Marshal.IsComObject(resultItem)) Marshal.ReleaseComObject(resultItem);
                    ReleaseDialog(rawDialog);
                }
            }

            using (System.Windows.Forms.FolderBrowserDialog fallback = new System.Windows.Forms.FolderBrowserDialog())
            {
                fallback.Description = title;
                fallback.ShowNewFolderButton = true;
                if (!String.IsNullOrWhiteSpace(initialDirectory) && Directory.Exists(initialDirectory))
                    fallback.SelectedPath = initialDirectory;
                if (fallback.ShowDialog() != System.Windows.Forms.DialogResult.OK) return false;
                selectedPath = fallback.SelectedPath;
                return !String.IsNullOrWhiteSpace(selectedPath);
            }
        }
    }
}
