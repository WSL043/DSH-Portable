import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { migrateZeroXLauncherSettings } from '../experiments/official-payload/import-native-data.mjs'

const execFileAsync = promisify(execFile)
const projectRoot = path.resolve(import.meta.dirname, '..')
const payloadRoot = path.join(projectRoot, 'experiments', 'official-payload')

test('1.x migration maps 0.x launcher-settings.json to canonical schemaVersion 2 and archives 0.x-only keys', async t => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-1x-settings-migrate-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const targetData = path.join(tempRoot, 'data')

  const result = await migrateZeroXLauncherSettings({
    schemaVersion: 2,
    closeBehavior: 'tray',
    updateChannel: 'candidate',
    productUpdateCheckEnabled: true,
    engineUpdateCheckEnabled: true,
    keepCacheInPortableFolder: true,
    customUpdateMirror: 'https://mirror.example.com/',
    preferredCore: '0.2.3-alpha.3',
    coreRestore: { version: '0.2.3-alpha.3', status: 'ok' },
  }, targetData)

  assert.deepEqual(result.migrated, {
    schemaVersion: 2,
    closeBehavior: 'minimize-to-tray',
    updateChannel: 'stable',
    updateCheckEnabled: true,
    activeEnvironment: 'default',
    customUpdateMirror: 'https://mirror.example.com/',
    proxy: { mode: 'system', url: '' },
  })
  const saved = JSON.parse(await readFile(result.targetFile, 'utf8'))
  assert.deepEqual(saved, result.migrated)
  assert.ok(result.legacyFile)
  const archived = JSON.parse(await readFile(result.legacyFile, 'utf8'))
  assert.equal(archived.legacy0x.preferredCore, '0.2.3-alpha.3')
  assert.equal(archived.legacy0x.keepCacheInPortableFolder, true)
})

test('1.x Launcher.cs + LauncherSettings.cs compile cleanly and enforce mirror, proxy, and multi-env invariants', { skip: process.platform !== 'win32' }, async t => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-1x-launcher-probe-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  // 1. Verify official build-launcher.ps1 compiles cleanly with 1.0.0-alpha.6 metadata.
  const builtExe = path.join(tempRoot, 'DeepSeek Harness Portable.exe')
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await execFileAsync(powershell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(payloadRoot, 'build-launcher.ps1'),
    '-Output', builtExe,
    '-PortableVersion', '1.0.0-alpha.6',
  ], { windowsHide: true, timeout: 60000 })

  // 2. Compile and run a direct behavioral probe against LauncherSettings.cs.
  const probeCs = path.join(tempRoot, 'probe.cs')
  const probeExe = path.join(tempRoot, 'probe.exe')
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  await writeFile(probeCs, `
using System;
using System.Collections.Generic;
using System.IO;

internal static class Probe {
  private static void Assert(bool condition, string message) {
    if (!condition) throw new Exception("ASSERT FAILED: " + message);
  }
  private static int Main(string[] args) {
    string root = args[0];
    string norm, err;
    Assert(LauncherSettings.TryNormalizeMirrorUrl("https://mirror.example.com/dsh", out norm, out err) && norm == "https://mirror.example.com/dsh/", "https mirror");
    Assert(LauncherSettings.TryNormalizeMirrorUrl("http://127.0.0.1:8080", out norm, out err) && norm == "http://127.0.0.1:8080/", "loopback http");
    Assert(LauncherSettings.TryNormalizeMirrorUrl("http://[::1]:9090/m", out norm, out err) && norm == "http://[::1]:9090/m/", "ipv6 loopback");
    Assert(!LauncherSettings.TryNormalizeMirrorUrl("http://127.0.0.2:8080/", out norm, out err), "reject 127.0.0.2");
    Assert(!LauncherSettings.TryNormalizeMirrorUrl("http://evil.example/", out norm, out err), "reject remote http");
    Assert(!LauncherSettings.TryNormalizeMirrorUrl("https://user:pass@mirror.example/", out norm, out err), "reject userinfo");

    Assert(LauncherSettings.IsValidEnvironmentId("default"), "default env");
    Assert(LauncherSettings.IsValidEnvironmentId("research-1"), "named env");
    Assert(!LauncherSettings.IsValidEnvironmentId("con"), "reject reserved device");
    Assert(!LauncherSettings.IsValidEnvironmentId("../escape"), "reject traversal");
    string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
    Assert(LauncherSettings.ResolveEnvDataRoot(root, "default") == Path.Combine(fullRoot, "data"), "default data root");
    Assert(LauncherSettings.ResolveEnvDataRoot(root, "research-1") == Path.Combine(fullRoot, "environments", "research-1", "data"), "named data root");

    // Atomic read-merge-write preserves unknown keys
    LauncherSettings.Update(root, s => {
      s["customUpdateMirror"] = "https://mirror.example.com/";
      s["activeEnvironment"] = "research-1";
      s["futureFlag"] = "keep-me";
    });
    var updated = LauncherSettings.Update(root, s => { s["closeBehavior"] = "exit"; });
    Assert((string)updated["futureFlag"] == "keep-me", "preserve unknown key");
    var loaded = LauncherSettings.Load(root);
    Assert(loaded.CustomUpdateMirror == "https://mirror.example.com/", "loaded mirror");
    Assert(loaded.ActiveEnvironment == "research-1", "loaded env");
    Assert(loaded.CloseBehavior == "exit", "loaded closeBehavior");
    Console.WriteLine("PROBE_OK");
    return 0;
  }
}
`, 'utf8')
  await execFileAsync(csc, [
    '/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/r:System.Web.Extensions.dll',
    `/out:${probeExe}`,
    path.join(payloadRoot, 'LauncherSettings.cs'),
    probeCs,
  ], { windowsHide: true, timeout: 60000 })
  const out = await execFileAsync(probeExe, [tempRoot], { windowsHide: true, timeout: 30000 })
  assert.equal(out.stdout.trim(), 'PROBE_OK')
})
