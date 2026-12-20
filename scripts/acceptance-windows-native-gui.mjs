import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dismissOfficialOnboardingExpression } from './lib/official-onboarding.mjs'
import { createReadStream, existsSync } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createRuntimeCapsule } from './create-runtime-capsule.mjs'
import { ensureRuntimeCapsule } from '../launcher/runtime-capsule.mjs'
import { cleanRetainedStorage } from '../launcher/storage-maintenance.mjs'
import { normalizeCustomUpdateMirror } from '../launcher/update-mirrors.mjs'

const execFileAsync = promisify(execFile)
const projectRoot = path.resolve(import.meta.dirname, '..')

const DEFAULT_CACHE_DIR = 'D:\\DSH-DevAcceptance-Cache'
const DEFAULT_TEMP_DIR = 'D:\\DSH-DevAcceptance-Temp'
const REQUIRED_PROXY_ENV = {
  HTTPS_PROXY: 'http://127.0.0.1:7897',
  HTTP_PROXY: 'http://127.0.0.1:7897',
  NO_PROXY: '127.0.0.1,localhost',
  NODE_USE_ENV_PROXY: '1',
}

export function formatStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

export function assertDDrivePath(targetPath, label = 'acceptance path') {
  const resolved = path.win32.resolve(String(targetPath || ''))
  if (!/^[Dd]:\\/u.test(resolved)) {
    throw new Error(`${label} must reside strictly on D:\\ (got ${resolved})`)
  }
  const lower = resolved.toLowerCase()
  if (lower.includes('\\appdata\\') || lower.endsWith('\\appdata')) {
    throw new Error(`${label} must never point into AppData (got ${resolved})`)
  }
  return resolved
}

export function buildAcceptancePaths({
  stamp = formatStamp(),
  sandboxRoot = `D:\\DSH-DevAcceptance-${stamp}`,
  cacheDir = DEFAULT_CACHE_DIR,
  tempDir,
} = {}) {
  const resolvedSandbox = assertDDrivePath(sandboxRoot, 'sandboxRoot')
  const resolvedCache = assertDDrivePath(cacheDir, 'cacheDir')
  const resolvedTemp = assertDDrivePath(tempDir ?? path.win32.join(resolvedSandbox, 'tmp'), 'tempDir')
  return {
    stamp,
    sandboxRoot: resolvedSandbox,
    cacheDir: resolvedCache,
    tempDir: resolvedTemp,
    buildOutputDir: path.win32.join(resolvedSandbox, 'build'),
    primaryRoot: path.win32.join(resolvedSandbox, 'primary-portable'),
    legacyRoot: path.win32.join(resolvedSandbox, 'legacy-portable'),
    mockLocalAppData: path.win32.join(resolvedSandbox, 'mock-localappdata'),
    offlineUpgradeRoot: path.win32.join(resolvedSandbox, 'offline-upgrade'),
    reportFile: path.win32.join(resolvedSandbox, 'acceptance-report.json'),
  }
}

export function buildHiddenLaunchEnv(root, debugPort, {
  baseEnv = process.env,
  tempDir = DEFAULT_TEMP_DIR,
  skipUpdateCheck = true,
  extraEnv = {},
} = {}) {
  const resolvedRoot = assertDDrivePath(root, 'portable root')
  const resolvedTemp = assertDDrivePath(tempDir, 'tempDir')
  if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
    throw new Error(`Invalid WebView2 debug port: ${debugPort}`)
  }
  return {
    ...baseEnv,
    TEMP: resolvedTemp,
    TMP: resolvedTemp,
    DSH_PORTABLE_ROOT: resolvedRoot,
    DSH_PORTABLE_STATE_ROOT: resolvedRoot,
    DSH_PORTABLE_BASE_STATE_ROOT: resolvedRoot,
    DSH_PORTABLE_ENVIRONMENT: 'default',
    DSH_PORTABLE_TEST_HIDDEN: '1',
    DSH_PORTABLE_TEST_AUTOMATION: '1',
    DSH_PORTABLE_TEST_WEBVIEW2_ARGUMENTS: `--remote-debugging-port=${debugPort}`,
    ...(skipUpdateCheck ? { DSH_PORTABLE_SKIP_UPDATE_CHECK: '1' } : {}),
    ...extraEnv,
  }
}

export function parseHiddenWindowInspection(rawJson) {
  const parsed = JSON.parse(String(rawJson || '[]').trim() || '[]')
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  assert.ok(rows.length >= 1, 'expected at least one native launcher window from inspect-hidden-native-window.ps1')
  for (const row of rows) {
    assert.equal(row.noActivate, true, `native window must have WS_EX_NOACTIVATE: ${JSON.stringify(row)}`)
    assert.equal(row.foreground, false, `native window must not steal foreground focus: ${JSON.stringify(row)}`)
    assert.ok(Number(row.left) <= -30000 && Number(row.top) <= -30000,
      `native window must be positioned offscreen (-32000, -32000): ${JSON.stringify(row)}`)
  }
  return rows
}

export async function snapshotDirectoryTree(directory) {
  const root = path.resolve(directory)
  const files = new Map()
  if (!existsSync(root)) return { root, exists: false, files }

  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const rel = path.relative(root, full).replaceAll('\\', '/')
      const info = await lstat(full)
      if (info.isDirectory() && !info.isSymbolicLink()) {
        await walk(full)
      } else {
        files.set(rel, {
          size: info.size,
          mtimeMs: Math.trunc(info.mtimeMs),
          isSymbolicLink: info.isSymbolicLink(),
        })
      }
    }
  }

  await walk(root)
  return { root, exists: true, files }
}

export function diffDirectorySnapshots(before, after) {
  const added = []
  const removed = []
  const modified = []
  for (const [rel, afterMeta] of after.files) {
    const beforeMeta = before.files.get(rel)
    if (!beforeMeta) {
      added.push(rel)
    } else if (beforeMeta.size !== afterMeta.size || beforeMeta.mtimeMs !== afterMeta.mtimeMs) {
      modified.push({ path: rel, before: beforeMeta, after: afterMeta })
    }
  }
  for (const rel of before.files.keys()) {
    if (!after.files.has(rel)) removed.push(rel)
  }
  return {
    clean: added.length === 0 && removed.length === 0 && modified.length === 0,
    added,
    removed,
    modified,
  }
}

export function parseRecycleBinInfoFile(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 28) {
    throw new Error('Invalid Recycle Bin $I metadata buffer')
  }
  const version = Number(buffer.readBigInt64LE(0))
  const fileSize = Number(buffer.readBigInt64LE(8))
  const deletedFileTime = buffer.readBigInt64LE(16)
  let originalPath = ''
  if (version === 2) {
    const charCount = buffer.readUInt32LE(24)
    const byteLength = charCount * 2
    if (28 + byteLength > buffer.length) {
      throw new Error('Truncated v2 Recycle Bin $I path')
    }
    originalPath = buffer.subarray(28, 28 + byteLength).toString('utf16le').replace(/\0+$/u, '')
  } else if (version === 1) {
    const raw = buffer.subarray(24, Math.min(buffer.length, 544)).toString('utf16le')
    const nul = raw.indexOf('\0')
    originalPath = nul >= 0 ? raw.slice(0, nul) : raw
  } else {
    throw new Error(`Unsupported Recycle Bin $I version: ${version}`)
  }
  return { version, fileSize, deletedFileTime: deletedFileTime.toString(), originalPath }
}

export function validateStartupTelemetryEvents(events) {
  assert.ok(Array.isArray(events) && events.length > 0, 'startup trace events must be non-empty')
  const beginIndex = events.findIndex(event => event.phase === 'official-dsh-import-begin')
  const completeIndex = events.findIndex(event => event.phase === 'official-dsh-import-complete')
  assert.ok(beginIndex >= 0, 'startup trace must record official-dsh-import-begin')
  assert.ok(completeIndex > beginIndex, 'startup trace must record official-dsh-import-complete after begin')

  const subphases = events.filter(event => event.phase === 'official-dsh-subphase')
  const names = subphases.map(item => item.subphase)
  for (const required of ['cordis-import', 'profile-resolve', 'server-listen']) {
    assert.ok(names.includes(required), `missing official-dsh-subphase "${required}" (saw: ${names.join(', ')})`)
  }
  assert.equal(names[0], 'cordis-import', 'cordis-import must be the first subphase')
  assert.ok(names.indexOf('profile-resolve') > names.indexOf('cordis-import'), 'profile-resolve must follow cordis-import')
  assert.ok(names.indexOf('server-listen') > names.indexOf('profile-resolve'), 'server-listen must follow profile-resolve')

  let previousEnd = 0
  for (const item of subphases) {
    assert.ok(Number.isFinite(item.offsetMs) && item.offsetMs >= 0, `invalid offsetMs on ${item.subphase}`)
    assert.ok(Number.isFinite(item.endOffsetMs) && item.endOffsetMs >= item.offsetMs, `invalid endOffsetMs on ${item.subphase}`)
    assert.ok(Number.isFinite(item.durationMs) && item.durationMs >= 0, `invalid durationMs on ${item.subphase}`)
    assert.ok(item.offsetMs >= previousEnd || item.subphase === 'plugins-load',
      `non-monotonic subphase offset on ${item.subphase}: ${item.offsetMs} < ${previousEnd}`)
    previousEnd = Math.max(previousEnd, item.offsetMs)
  }

  const complete = events[completeIndex]
  assert.ok(Number.isFinite(complete.durationMs) && complete.durationMs >= 0, 'official-dsh-import-complete missing durationMs')
  assert.ok(Number.isFinite(complete.cordisImportMs) && complete.cordisImportMs >= 0, 'missing cordisImportMs')
  assert.ok(Number.isFinite(complete.profileResolveMs) && complete.profileResolveMs >= 0, 'missing profileResolveMs')
  assert.ok(Number.isFinite(complete.serverListenMs) && complete.serverListenMs >= 0, 'missing serverListenMs')
  assert.ok(Number.isFinite(complete.esmResolveCalls) && complete.esmResolveCalls >= 0, 'missing esmResolveCalls')
  assert.ok(Number.isFinite(complete.esmResolveCacheHits) && complete.esmResolveCacheHits >= 0, 'missing esmResolveCacheHits')
  assert.ok(Number.isFinite(complete.esmLoadCalls) && complete.esmLoadCalls >= 0, 'missing esmLoadCalls')
  assert.ok(typeof complete.sourceCacheStatus === 'string' && complete.sourceCacheStatus.length > 0, 'missing sourceCacheStatus')

  return {
    subphases: names,
    durationMs: complete.durationMs,
    cordisImportMs: complete.cordisImportMs,
    profileResolveMs: complete.profileResolveMs,
    pluginsLoadMs: complete.pluginsLoadMs ?? null,
    serverListenMs: complete.serverListenMs,
    sourceCacheStatus: complete.sourceCacheStatus,
    esmResolveCalls: complete.esmResolveCalls,
    esmResolveCacheHits: complete.esmResolveCacheHits,
    esmLoadCalls: complete.esmLoadCalls,
  }
}

export function patchBridgeSourcesToLegacy({ clientSource, indexSource }) {
  let nextClient = String(clientSource)
  nextClient = nextClient
    .replace(/,\s*'data-dsh-portable-field':\s*portableField/gu, '')
    .replace(/\s*\.\.\.\(portableField\s*\?\s*\{\s*'data-dsh-portable-field':\s*portableField\s*\}\s*:\s*\{\}\),?/gu, '')
    .replace(/\s*'data-dsh-portable-field':\s*key,?/gu, '')
    .replace(/\s*'data-dsh-portable-field':\s*'customUpdateMirror',?/gu, '')
  nextClient = nextClient.replace(
    /\s*booleanRow\('keepCacheInPortableFolder',\s*t\('keepCacheInPortableFolder'\),\s*t\('keepCacheInPortableFolderHint'\)(?:,[\s\S]*?:\s*null)?\),/u,
    '',
  )
  const mirrorItemPattern = /,\s*h\('div',\s*\{\s*style:\s*styles\.item\s*\},\s*h\('div',\s*\{\s*style:\s*styles\.text\s*\},\s*h\('div',\s*\{\s*style:\s*styles\.label\s*\},\s*t\('customUpdateMirror'\)\)[\s\S]*?t\('saveMirror'\)\)\)\)/u
  if (!mirrorItemPattern.test(nextClient)) {
    throw new Error('Could not strip customUpdateMirror control from desktop-bridge client.js')
  }
  nextClient = nextClient.replace(mirrorItemPattern, '')
  assert.doesNotMatch(nextClient, /data-dsh-portable-field/, 'legacy bridge client.js must omit data-dsh-portable-field')
  assert.doesNotMatch(nextClient, /booleanRow\('keepCacheInPortableFolder'/, 'legacy bridge client.js must omit keepCacheInPortableFolder row')
  assert.doesNotMatch(nextClient, /t\('customUpdateMirror'\)/, 'legacy bridge client.js must omit customUpdateMirror row')

  let nextIndex = String(indexSource)
  nextIndex = nextIndex
    .replace(/\r?\n\s*let customUpdateMirror = ''\r?\n\s*try \{ customUpdateMirror = normalizeCustomUpdateMirror\(source\.customUpdateMirror\) \} catch \{\}/gu, '')
    .replace(/\r?\n\s*keepCacheInPortableFolder:\s*source\.keepCacheInPortableFolder === true,/gu, '')
    .replace(/\r?\n\s*customUpdateMirror,/gu, '')
    .replace(/\r?\n\s*if \(settings\.customUpdateMirror && !childEnv\.DSH_PORTABLE_UPDATE_MIRRORS\) \{\r?\n\s*childEnv\.DSH_PORTABLE_UPDATE_MIRRORS = settings\.customUpdateMirror\r?\n\s*\}/gu, '')
    .replace(/\r?\n\s*if \(settings\.customUpdateMirror\) childEnv\.DSH_PORTABLE_UPDATE_MIRRORS = settings\.customUpdateMirror\r?\n\s*else delete childEnv\.DSH_PORTABLE_UPDATE_MIRRORS/gu, '')
    .replace(/const initialMirror = readSettings\(settingsFile\)\.customUpdateMirror/gu, "const initialMirror = ''")
    .replace(/\r?\n\s*if \(typeof body\.keepCacheInPortableFolder === 'boolean'\) current\.keepCacheInPortableFolder = body\.keepCacheInPortableFolder/gu, '')
    .replace(/\r?\n\s*if \(Object\.hasOwn\(body, 'customUpdateMirror'\)\) current\.customUpdateMirror = normalizeCustomUpdateMirror\(body\.customUpdateMirror\)/gu, '')
    .replace(/\r?\n\s*if \(Object\.hasOwn\(body, 'customUpdateMirror'\)\) \{\r?\n\s*current\.customUpdateMirror = normalizeCustomUpdateMirror\(body\.customUpdateMirror\)\r?\n\s*mirrorUpdatedInSession = true\r?\n\s*\}/gu, '')
  assert.doesNotMatch(nextIndex, /keepCacheInPortableFolder/, 'legacy bridge index.js must omit keepCacheInPortableFolder')
  assert.doesNotMatch(nextIndex, /customUpdateMirror/, 'legacy bridge index.js must omit customUpdateMirror')

  return { clientSource: nextClient, indexSource: nextIndex }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function reserveLoopbackPort() {
  const server = createNetServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
  if (!port) throw new Error('Could not reserve a loopback port')
  return port
}

async function waitForPage(port, excludedId = '', timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) {
        const targets = await response.json()
        const page = targets.find(target => target.id !== excludedId
          && target.type === 'page'
          && /^http:\/\/127\.0\.0\.1:\d+/u.test(target.url || ''))
        if (page?.webSocketDebuggerUrl) return page
      }
    } catch { /* WebView2 is still initializing. */ }
    await delay(150)
  }
  throw new Error(`Timed out waiting for WebView2 CDP page on port ${port}`)
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url)
    this.nextId = 1
    this.pending = new Map()
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true })
      this.socket.addEventListener('error', reject, { once: true })
    })
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (!message.id) return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`))
      else pending.resolve(message.result)
    })
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout calling ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try { this.socket.close() } catch {}
  }
}

async function evaluate(client, expression) {
  const response = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text)
  }
  return response.result?.value
}

async function waitForValue(client, expression, predicate, label, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  let latest
  while (Date.now() < deadline) {
    latest = await evaluate(client, expression)
    if (predicate(latest)) return latest
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}; latest=${JSON.stringify(latest)}`)
}

async function waitForFileValue(reader, predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let latest
  while (Date.now() < deadline) {
    try {
      latest = await reader()
      if (predicate(latest)) return latest
    } catch { /* File may not exist yet. */ }
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}; latest=${JSON.stringify(latest)}`)
}

async function ensureDesktopBridgeHelper(sandboxRoot) {
  const helperExe = path.join(sandboxRoot, 'hidden-desktop-bridge.exe')
  if (existsSync(helperExe)) return helperExe
  await mkdir(sandboxRoot, { recursive: true })
  const helperCs = path.join(sandboxRoot, 'hidden-desktop-bridge.cs')
  await writeFile(helperCs, `
using System;
using System.Collections;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

internal static class HiddenDesktopBridge {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left, Top, Right, Bottom;
  }

  private delegate bool EnumDesktopWindowsProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    string lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll")]
  private static extern int GetCurrentThreadId();

  [DllImport("user32.dll")]
  private static extern IntPtr GetThreadDesktop(int dwThreadId);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr OpenDesktopW(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumDesktopWindowsProc lpfn, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool CloseDesktop(IntPtr hDesktop);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
  private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  private static string CurrentDesktopName() {
    StringBuilder sb = new StringBuilder(256);
    int needed;
    GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, sb, sb.Capacity, out needed);
    return sb.ToString();
  }

  private static int SpawnOnDefaultDesktop(string exePath, string cwd) {
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = "WinSta0\\\\Default";
    si.dwFlags = 1; // STARTF_USESHOWWINDOW
    si.wShowWindow = 0; // SW_HIDE
    PROCESS_INFORMATION pi;
    string cmd = "\\"" + exePath + "\\"";
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    if (!CreateProcessW(exePath, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, cwd, ref si, out pi)) {
      Console.Error.WriteLine("CreateProcessW failed: " + Marshal.GetLastWin32Error());
      return 1;
    }
    Console.WriteLine(pi.dwProcessId);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
  }

  private static int InspectDefaultDesktopWindows(int hostPid) {
    IntPtr hDesk = OpenDesktopW("Default", 0, false, 0x0001 | 0x0040); // DESKTOP_READOBJECTS | DESKTOP_ENUMERATE
    if (hDesk == IntPtr.Zero) {
      Console.WriteLine("[]");
      return 0;
    }
    try {
      StringBuilder json = new StringBuilder("[");
      bool first = true;
      IntPtr fg = GetForegroundWindow();
      EnumDesktopWindows(hDesk, delegate(IntPtr hwnd, IntPtr lParam) {
        uint owner = 0;
        GetWindowThreadProcessId(hwnd, out owner);
        if (owner == (uint)hostPid) {
          RECT r;
          if (GetWindowRect(hwnd, out r) && (r.Right - r.Left) >= 800) {
            bool noActivate = (GetWindowLong(hwnd, -20) & 0x08000000) != 0;
            bool foreground = (fg == hwnd);
            if (!first) json.Append(",");
            first = false;
            json.Append("{\\"noActivate\\":").Append(noActivate ? "true" : "false")
              .Append(",\\"foreground\\":").Append(foreground ? "true" : "false")
              .Append(",\\"left\\":").Append(r.Left)
              .Append(",\\"top\\":").Append(r.Top)
              .Append("}");
          }
        }
        return true;
      }, IntPtr.Zero);
      json.Append("]");
      Console.WriteLine(json.ToString());
      return 0;
    } finally {
      CloseDesktop(hDesk);
    }
  }

  private static int Main(string[] args) {
    if (args.Length >= 1 && args[0] == "--desktop") {
      Console.WriteLine(CurrentDesktopName());
      return 0;
    }
    if (args.Length >= 3 && args[0] == "--spawn") {
      return SpawnOnDefaultDesktop(args[1], args[2]);
    }
    if (args.Length >= 2 && args[0] == "--inspect") {
      return InspectDefaultDesktopWindows(Int32.Parse(args[1]));
    }
    return 2;
  }
}
`, 'utf8')
  const cscExe = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  await execFileAsync(cscExe, [
    '/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/reference:System.dll',
    `/out:${helperExe}`,
    helperCs,
  ], { windowsHide: true, timeout: 30000 })
  return helperExe
}

async function inspectHiddenWindow(hostPid, sandboxRoot = '') {
  const script = path.join(projectRoot, 'scripts', 'inspect-hidden-native-window.ps1')
  const deadline = Date.now() + 30000
  let lastRaw = ''
  const helperExe = sandboxRoot ? await ensureDesktopBridgeHelper(sandboxRoot) : ''
  while (Date.now() < deadline) {
    // Run the canonical PowerShell inspector on the current desktop, and also check Default desktop when running inside an isolated agent desktop.
    const { stdout: psOut } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-HostPid', String(hostPid),
    ], { windowsHide: true, timeout: 10000 })
    let candidate = psOut.trim()
    if ((!candidate || candidate === '[]') && helperExe) {
      const { stdout: deskOut } = await execFileAsync(helperExe, ['--inspect', String(hostPid)], {
        windowsHide: true,
        timeout: 10000,
      })
      candidate = deskOut.trim()
    }
    lastRaw = candidate
    try {
      const rows = JSON.parse(lastRaw || '[]')
      if (Array.isArray(rows) ? rows.length > 0 : Boolean(rows)) {
        return parseHiddenWindowInspection(lastRaw)
      }
    } catch { /* Retry while native handle is initializing. */ }
    await delay(200)
  }
  return parseHiddenWindowInspection(lastRaw)
}

async function stopPortableSandbox(root, env) {
  const portableNode = path.join(root, 'runtime', 'node', 'node.exe')
  const runtimeEntry = path.join(root, 'launcher', 'runtime-entry.mjs')
  const executable = path.join(root, 'DeepSeek-Herness.exe')
  if (existsSync(portableNode) && existsSync(runtimeEntry)) {
    await execFileAsync(portableNode, [runtimeEntry, 'portable-cli.mjs', 'stop', '--no-browser', '--json'], {
      cwd: root,
      env,
      windowsHide: true,
      timeout: 120000,
    }).catch(() => {})
  }
  const killScript = `
$targetRoot = [System.IO.Path]::GetFullPath($env:DSH_ACCEPTANCE_KILL_ROOT).TrimEnd('\\') + '\\'
Get-CimInstance Win32_Process | Where-Object {
  ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($targetRoot, [System.StringComparison]::OrdinalIgnoreCase)) -or
  ($_.CommandLine -and $_.CommandLine.IndexOf($targetRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
`
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', killScript], {
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, DSH_ACCEPTANCE_KILL_ROOT: root },
  }).catch(() => {})
  if (existsSync(executable)) {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "$targetRoot = [System.IO.Path]::GetFullPath($env:DSH_ACCEPTANCE_KILL_ROOT).TrimEnd('\\') + '\\'; @(Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($targetRoot, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($targetRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) }).Count",
      ], { windowsHide: true, timeout: 10000, env: { ...process.env, DSH_ACCEPTANCE_KILL_ROOT: root } })
      if (Number(stdout.trim()) === 0) break
      await delay(200)
    }
  }
}

async function launchHiddenNativeSession(root, { sandboxRoot = '', tempDir = DEFAULT_TEMP_DIR, skipUpdateCheck = true, extraEnv = {} } = {}) {
  const executable = path.join(root, 'DeepSeek-Herness.exe')
  const debugPort = await reserveLoopbackPort()
  const env = buildHiddenLaunchEnv(root, debugPort, { tempDir, skipUpdateCheck, extraEnv })
  let hostPid = 0
  let child = null
  const effectiveSandbox = sandboxRoot || path.dirname(root)
  const helperExe = await ensureDesktopBridgeHelper(effectiveSandbox)
  const { stdout: currentDesktop } = await execFileAsync(helperExe, ['--desktop'], { windowsHide: true, timeout: 10000 })
  if (currentDesktop.trim().toLowerCase() === 'default') {
    child = spawn(executable, [], {
      cwd: root,
      env,
      stdio: 'ignore',
      windowsHide: true,
    })
    hostPid = child.pid
  } else {
    // WebView2 CreateCoreWebView2ControllerAsync fails with 0x80070578 when the host process runs on a non-Default
    // agent desktop (e.g. exebox-*). Spawn offscreen on WinSta0\Default with WS_EX_NOACTIVATE + DSH_PORTABLE_TEST_HIDDEN=1.
    const { stdout: spawnedPid } = await execFileAsync(helperExe, ['--spawn', executable, root], {
      cwd: root,
      env,
      windowsHide: true,
      timeout: 15000,
    })
    hostPid = Number(spawnedPid.trim())
    assert.ok(Number.isInteger(hostPid) && hostPid > 0, `Invalid spawned DeepSeek-Herness PID: ${spawnedPid}`)
  }
  const page = await waitForPage(debugPort, '', 180000)
  const client = new CdpClient(page.webSocketDebuggerUrl)
  await client.open()
  await client.send('Runtime.enable')
  await waitForNativeWorkspace(client)
  const windowChecks = await inspectHiddenWindow(hostPid, effectiveSandbox)
  return { child, client, debugPort, env, page, windowChecks }
}

async function waitForNativeWorkspace(client) {
  await waitForValue(
    client,
    `Boolean(window.__DSH_PORTABLE_HOST__ && window.__DSH_PORTABLE_SETTINGS__ && document.body && document.querySelector('#root'))`,
    Boolean,
    'bridge and settings readiness',
    90000,
  )
  // Dismiss keyless first-run onboarding prompts (Preview Notice -> Get started) if they mount.
  // On cold keyless start, Preview Notice can mount 3-4s after #root; wait long enough to catch it,
  // and exit immediately once the terminal Get started step has been dismissed.
  const deadline = Date.now() + 15000
  let quietTicks = 0
  let sawOnboarding = false
  while (Date.now() < deadline) {
    const onboarding = await evaluate(client, dismissOfficialOnboardingExpression)
    if (onboarding?.clicked) {
      sawOnboarding = true
      quietTicks = 0
      if (onboarding.terminal) break
    } else {
      quietTicks += 1
      if (quietTicks >= (sawOnboarding ? 15 : 50)) break
    }
    await delay(100)
  }
}

async function openSettingsSection(client, sectionId) {
  const navLabels = sectionId === 'portable-updates'
    ? ['Updates', '更新']
    : ['Desktop & data', '桌面与数据', '画面とデータ']
  const deadline = Date.now() + 25000
  let lastDiagnostic = null
  while (Date.now() < deadline) {
    const onboarding = await evaluate(client, dismissOfficialOnboardingExpression)
    if (onboarding?.clicked) {
      await delay(150)
      continue
    }
    const dialogPresent = await evaluate(client, `Boolean(document.querySelector('[data-shortcut-modal="settings"][role="dialog"]'))`)
    if (!dialogPresent) {
      await evaluate(client, `(() => {
        const target = ${JSON.stringify(sectionId)};
        if (window.__DSH_PORTABLE_SETTINGS__?.open) {
          window.__DSH_PORTABLE_SETTINGS__.open(target);
          return true;
        }
        window.dispatchEvent(new CustomEvent('dsh-portable/open-settings', { detail: { section: target } }));
        return true;
      })()`)
      await delay(150)
      continue
    }
    const clicked = await evaluate(client, `(() => {
      const labels = ${JSON.stringify(navLabels)};
      const dialog = document.querySelector('[data-shortcut-modal="settings"][role="dialog"]');
      if (!dialog) return { ok: false, reason: 'no-dialog' };
      const buttons = [...dialog.querySelectorAll('nav button, button')];
      const btn = buttons.find(item => labels.includes((item.textContent || '').trim()) && item.getBoundingClientRect().width > 0);
      if (!btn) {
        return {
          ok: false,
          reason: 'no-nav-button',
          buttons: buttons.map(item => (item.textContent || '').trim()).filter(Boolean).slice(0, 20),
        };
      }
      btn.click();
      return { ok: true };
    })()`)
    if (clicked?.ok) return
    lastDiagnostic = clicked
    await delay(150)
  }
  throw new Error(`Timed out waiting for settings nav (${sectionId}); latest=${JSON.stringify(lastDiagnostic)}`)
}

async function waitForPortableSettingsLoaded(client, selector) {
  await waitForValue(
    client,
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    Boolean,
    `selector ${selector}`,
    30000,
  )
}

async function readSettingsJson(root) {
  return JSON.parse(await readFile(path.join(root, 'data', 'launcher-settings.json'), 'utf8'))
}

async function startMockMirrorServer() {
  const sampleJson = await readFile(path.join(projectRoot, 'tests', 'fixtures', 'update-signature', 'sample.json'))
  const sampleSig = await readFile(path.join(projectRoot, 'tests', 'fixtures', 'update-signature', 'sample.json.sig'))
  const requests = []
  let mode = 'serve-signed-sample'

  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, at: Date.now() })
    if (mode === 'return-502') {
      response.writeHead(502, { 'content-type': 'text/plain' })
      response.end('bad gateway')
      return
    }
    if (request.url.endsWith('.sig')) {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': sampleSig.length })
      response.end(sampleSig)
      return
    }
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': sampleJson.length })
    response.end(sampleJson)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    setMode(next) { mode = next },
    clearRequests() { requests.length = 0 },
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function startBlockedProxyServer() {
  const connects = []
  const server = http.createServer((request, response) => {
    connects.push({ method: request.method, url: request.url, at: Date.now() })
    response.writeHead(502, { 'content-type': 'text/plain' })
    response.end('blocked-in-acceptance')
  })
  server.on('connect', (request, socket) => {
    connects.push({ method: 'CONNECT', url: request.url, at: Date.now() })
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    socket.destroy()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    connects,
    clear() { connects.length = 0 },
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function buildWindowsPackage({ outputDir, cacheDir, tempDir }) {
  await mkdir(outputDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await mkdir(tempDir, { recursive: true })
  const buildScript = path.join(projectRoot, 'scripts', 'build-windows.ps1')
  const { stdout, stderr } = await execFileAsync('pwsh', [
    '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', buildScript,
    '-OutputDir', outputDir,
    '-CacheDir', cacheDir,
  ], {
    cwd: projectRoot,
    windowsHide: true,
    timeout: 900000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...REQUIRED_PROXY_ENV,
      TEMP: tempDir,
      TMP: tempDir,
    },
  })
  const zipPath = path.join(outputDir, 'DSH-Portable-windows-x64-offline.zip')
  const bootstrapPath = path.join(outputDir, 'DSH-Portable-windows-x64.exe')
  assert.ok(existsSync(zipPath), `Expected built offline zip: ${zipPath}\n${stdout}\n${stderr}`)
  assert.ok(existsSync(bootstrapPath), `Expected built bootstrap exe: ${bootstrapPath}`)
  return { zipPath, bootstrapPath }
}

async function extractPortableZip(zipPath, targetDir) {
  const extractParent = path.join(path.dirname(targetDir), `.extract-${path.basename(targetDir)}`)
  await mkdir(extractParent)
  await execFileAsync('tar.exe', ['-x', '-f', zipPath, '-C', extractParent], {
    windowsHide: true,
    timeout: 180000,
  })
  const unpacked = path.join(extractParent, 'DSH-Portable')
  assert.ok(existsSync(path.join(unpacked, 'DeepSeek-Herness.exe')), 'extracted zip must contain DSH-Portable/DeepSeek-Herness.exe')
  await rename(unpacked, targetDir)
  await rmdir(extractParent)
}

async function findUserRecycleBinDir() {
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  ], { windowsHide: true, timeout: 10000 })
  const sid = stdout.trim()
  assert.ok(sid && /^S-1-/u.test(sid), `Invalid Windows SID: ${sid}`)
  return { sid, recycleDir: `D:\\$Recycle.Bin\\${sid}` }
}

async function inspectDDriveRecycleBinCapacity(recycleDir) {
  const script = `
$rb = $env:DSH_RECYCLE_DIR
$used = 0L
if (Test-Path -LiteralPath $rb) {
  $used = (Get-ChildItem -LiteralPath $rb -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $used) { $used = 0L }
}
$vol = (Get-CimInstance Win32_Volume -Filter "DriveLetter='D:'" -ErrorAction SilentlyContinue | Select-Object -First 1).DeviceID
$maxMb = 0L
if ($vol -and ($vol -match '(\\{[0-9a-fA-F-]+\\})')) {
  $guid = $Matches[1]
  $key = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\$guid"
  if (Test-Path -LiteralPath $key) {
    $prop = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    if ($null -ne $prop.MaxCapacity) { $maxMb = [int64]$prop.MaxCapacity }
  }
}
[PSCustomObject]@{
  usedBytes = [int64]$used
  maxCapacityBytes = [int64]($maxMb * 1024L * 1024L)
} | ConvertTo-Json -Compress
`
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, DSH_RECYCLE_DIR: recycleDir },
  })
  return JSON.parse(stdout.trim() || '{"usedBytes":0,"maxCapacityBytes":0}')
}

async function measureDirectoryBytes(dirPath) {
  const script = `
$p = $env:DSH_MEASURE_PATH
$sz = 0L
if (Test-Path -LiteralPath $p) {
  $sz = (Get-ChildItem -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer } | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $sz) { $sz = 0L }
}
[int64]$sz
`
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, DSH_MEASURE_PATH: dirPath },
  })
  return Number.parseInt(stdout.trim() || '0', 10) || 0
}

async function sendDirectoriesToRecycleBin(directories) {
  const existing = directories.filter(dir => existsSync(dir)).map(dir => assertDDrivePath(dir, 'recycle target'))
  if (existing.length === 0) return { recycled: [] }
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshWinShellDelete {
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem { }

  [ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOperation {
    void Advise(); void Unadvise();
    void SetOperationFlags(uint flags);
    void SetProgressMessage(); void SetProgressDialog(); void SetProperties(); void SetOwnerWindow();
    void ApplyPropertiesToItem(); void ApplyPropertiesToItems(); void RenameItem(); void RenameItems();
    void MoveItem(); void MoveItems(); void CopyItem(); void CopyItems();
    void DeleteItem(IShellItem item, IntPtr sink);
    void DeleteItems(); void NewItem(); void PerformOperations();
    void GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

  public static void SendToRecycleBin(string path) {
    var clsid = new Guid("3AD05575-8857-4850-9277-11B85BDB8E09");
    var op = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
    IShellItem item = null;
    try {
      var iid = typeof(IShellItem).GUID;
      SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
      // FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOF_NOERRORUI | FOF_SILENT.
      // Do not use FOF_NOCONFIRMATION: it can confirm permanent deletion.
      op.SetOperationFlags(0x00180404);
      op.DeleteItem(item, IntPtr.Zero);
      op.PerformOperations();
      bool aborted;
      op.GetAnyOperationsAborted(out aborted);
      if (aborted) throw new InvalidOperationException("Windows did not recycle " + path);
    } finally {
      if (item != null) Marshal.ReleaseComObject(item);
      Marshal.ReleaseComObject(op);
    }
  }
}
"@
$targets = $env:DSH_RECYCLE_TARGETS -split '\\|' | Where-Object { $_ }
foreach ($dir in $targets) {
  if (Test-Path -LiteralPath $dir) {
    [DshWinShellDelete]::SendToRecycleBin($dir) | Out-Null
  }
}
`
  await execFileAsync('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 120000,
    env: { ...process.env, DSH_RECYCLE_TARGETS: existing.join('|') },
  })
  return { recycled: existing }
}

async function verifyRecycleBinEntries(recycleDir, expectedPaths) {
  const entries = await readdir(recycleDir)
  const infoFiles = entries.filter(name => name.startsWith('$I'))
  const matched = []
  for (const expectedPath of expectedPaths) {
    const normalizedExpected = path.win32.resolve(expectedPath).toLowerCase()
    assert.equal(existsSync(expectedPath), false, `Recycled path must no longer exist on disk: ${expectedPath}`)
    let hit = null
    for (const infoName of infoFiles) {
      const infoPath = path.join(recycleDir, infoName)
      const dataName = `$R${infoName.slice(2)}`
      const dataPath = path.join(recycleDir, dataName)
      if (!existsSync(dataPath)) continue
      try {
        const parsed = parseRecycleBinInfoFile(await readFile(infoPath))
        if (parsed.originalPath.toLowerCase() === normalizedExpected) {
          hit = { expectedPath, infoFile: infoName, payloadFile: dataName, parsed }
        }
      } catch { /* Skip unrelated malformed entries. */ }
    }
    assert.ok(hit, `Missing $I/$R Recycle Bin pair in ${recycleDir} for ${expectedPath}`)
    matched.push(hit)
  }
  return matched
}

function parseArgs(argv) {
  const parsed = {
    packageDir: '',
    sandboxRoot: '',
    reportOut: '',
    skipRecycle: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--package-dir') parsed.packageDir = argv[++i] || ''
    else if (arg === '--sandbox-root') parsed.sandboxRoot = argv[++i] || ''
    else if (arg === '--report-out') parsed.reportOut = argv[++i] || ''
    else if (arg === '--skip-recycle') parsed.skipRecycle = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  return parsed
}

export async function runAcceptance(options = {}) {
  if (process.platform !== 'win32') {
    throw new Error('scripts/acceptance-windows-native-gui.mjs is Windows-only')
  }
  const paths = buildAcceptancePaths({
    sandboxRoot: options.sandboxRoot || undefined,
  })
  const resolvedParent = await realpath(path.dirname(paths.sandboxRoot))
  assert.equal(resolvedParent.toLowerCase(), path.dirname(paths.sandboxRoot).toLowerCase(), 'sandbox parent must not redirect through a link')
  const reportOut = options.reportOut ? path.resolve(options.reportOut) : null
  if (reportOut) {
    const relative = path.relative(paths.sandboxRoot, reportOut)
    assert.ok(relative.startsWith('..' + path.sep) || path.isAbsolute(relative), 'save the report outside the disposable sandbox')
  }
  const realLocalAppData = process.env.LOCALAPPDATA
  assert.ok(realLocalAppData && path.isAbsolute(realLocalAppData), 'LOCALAPPDATA is required')
  const realDshLocalAppData = path.join(realLocalAppData, 'DSH-Portable')
  const preFlightC = await snapshotDirectoryTree(realDshLocalAppData)

  const report = {
    startedAt: new Date().toISOString(),
    paths,
    preFlightLocalAppDataCount: preFlightC.files.size,
    input: { kind: options.packageDir ? 'supplied-directory' : 'local-build' },
    cases: {},
  }

  let mirrorServer = null
  let blockedProxy = null
  let activeSession = null
  let activeRoot = null

  // Claim a new directory, never reuse or recycle a caller's existing directory.
  await mkdir(paths.sandboxRoot)
  try {
    await mkdir(paths.tempDir, { recursive: true })
    await mkdir(paths.cacheDir, { recursive: true })

    let zipPath = ''
    if (options.packageDir) {
      const suppliedDir = assertDDrivePath(options.packageDir, 'packageDir')
      const candidateZip = path.join(suppliedDir, 'DSH-Portable-windows-x64-offline.zip')
      if (existsSync(candidateZip)) {
        zipPath = candidateZip
        report.input.kind = 'supplied-zip'
      } else if (existsSync(path.join(suppliedDir, 'DeepSeek-Herness.exe'))) {
        await cp(suppliedDir, paths.primaryRoot, { recursive: true, force: true })
      } else {
        throw new Error(`--package-dir contains neither DSH-Portable-windows-x64-offline.zip nor DeepSeek-Herness.exe: ${suppliedDir}`)
      }
    } else {
      const built = await buildWindowsPackage({
        outputDir: paths.buildOutputDir,
        cacheDir: paths.cacheDir,
        tempDir: paths.tempDir,
      })
      zipPath = built.zipPath
    }

    if (zipPath) {
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(zipPath)) hash.update(chunk)
      report.input.archiveSha256 = hash.digest('hex')
      await extractPortableZip(zipPath, paths.primaryRoot)
    }

    mirrorServer = await startMockMirrorServer()
    blockedProxy = await startBlockedProxyServer()

    // =========================================================================
    // GUI-01: #285 + #284 Real DOM Settings Persistence
    // =========================================================================
    activeRoot = paths.primaryRoot
    // Before keepCacheInPortableFolder is toggled ON in GUI-01, keep pre-setting WebView2/runtime caches in D:\ sandbox.
    activeSession = await launchHiddenNativeSession(paths.primaryRoot, {
      sandboxRoot: paths.sandboxRoot,
      tempDir: paths.tempDir,
      extraEnv: {
        DSH_PORTABLE_DATA_ROOT: path.join(paths.sandboxRoot, 'pre-setting-cache'),
      },
    })

    await openSettingsSection(activeSession.client, 'portable')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-field="keepCacheInPortableFolder"]')
    const doubleRenderPrimary = await evaluate(activeSession.client, `({
      normalCount: document.querySelectorAll('[data-dsh-portable-field="keepCacheInPortableFolder"]').length,
      legacyCount: document.querySelectorAll('[data-dsh-portable-legacy-field="keepCacheInPortableFolder"]').length,
    })`)
    assert.equal(doubleRenderPrimary.normalCount, 1, 'normal core must render keepCacheInPortableFolder once')
    assert.equal(doubleRenderPrimary.legacyCount, 0, 'normal core must not double-render legacy overlay')

    // Click keepCacheInPortableFolder selector and choose On via real DOM clicks + observe round-trip.
    const keepCacheSave = await evaluate(activeSession.client, `(async () => {
      const trigger = document.querySelector('[data-dsh-portable-field="keepCacheInPortableFolder"]');
      if (!trigger) throw new Error('missing keepCacheInPortableFolder selector');
      const originalFetch = window.fetch;
      let settingsStatus = 0;
      window.fetch = async (...args) => {
        const res = await originalFetch(...args);
        if (String(args[0]).includes('/dsh-portable/settings') && (args[1]?.method || 'GET').toUpperCase() === 'POST') {
          settingsStatus = res.status;
        }
        return res;
      };
      const enableDeadline = Date.now() + 8000;
      while (trigger.disabled && Date.now() < enableDeadline) await new Promise(r => setTimeout(r, 50));
      trigger.click();
      const optionLabels = ['On', '开启', 'オン'];
      let target = null;
      const menuDeadline = Date.now() + 3000;
      while (!target && Date.now() < menuDeadline) {
        const candidates = [...document.querySelectorAll('[role="menuitem"],[role="menuitemradio"],[role="option"],[role="menu"] button')];
        target = candidates.find(item => optionLabels.includes((item.textContent || '').trim()));
        if (!target) await new Promise(r => setTimeout(r, 50));
      }
      if (!target) {
        const seen = [...document.querySelectorAll('[role="menu"] *')].map(el => el.getAttribute?.('role') + ':' + (el.textContent || '').trim()).filter(Boolean).slice(0, 15);
        throw new Error('missing On menu item for keepCacheInPortableFolder; disabled=' + trigger.disabled + ' expanded=' + trigger.getAttribute('aria-expanded') + ' seen=' + JSON.stringify(seen));
      }
      target.click();
      const deadline = Date.now() + 8000;
      while (settingsStatus === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      window.fetch = originalFetch;
      return { settingsStatus, triggerText: (trigger.textContent || '').trim() };
    })()`)
    assert.equal(keepCacheSave.settingsStatus, 200, 'POST /dsh-portable/settings must return 200 for keepCacheInPortableFolder')

    // Preserve the cold-start trace before the settings button actually restarts the host.
    const firstTraceLines = (await readFile(path.join(paths.primaryRoot, 'data', 'logs', 'startup-latest.jsonl'), 'utf8'))
      .trim().split(/\r?\n/u).map(line => JSON.parse(line))
    const gui06FirstTelemetry = validateStartupTelemetryEvents(firstTraceLines)

    // A fresh harness launch must not stand in for the modern settings button.
    const restartSelector = '[data-dsh-portable-action="restart-for-cache"]'
    await waitForPortableSettingsLoaded(activeSession.client, restartSelector)
    const readPrimaryPid = async () => Number(await readFile(path.join(paths.primaryRoot, 'data/runtime/desktop-host.pid'), 'utf8'))
    const originalPid = await readPrimaryPid()
    assert.ok(originalPid > 0, 'modern settings restart requires a running native host')
    await evaluate(activeSession.client, `(() => {
      const button = document.querySelector(${JSON.stringify(restartSelector)});
      if (!button?.getClientRects().length || button.disabled) throw Error('modern Restart now is not clickable');
      setTimeout(() => button.click(), 0);
    })()`)
    activeSession.client.close()
    const relaunchedPage = await waitForPage(activeSession.debugPort, activeSession.page.id, 45000)
    const relaunchedClient = new CdpClient(relaunchedPage.webSocketDebuggerUrl)
    activeSession.client = relaunchedClient
    await relaunchedClient.open()
    await relaunchedClient.send('Runtime.enable')
    await waitForNativeWorkspace(relaunchedClient)
    const restartedPid = await waitForFileValue(readPrimaryPid, pid => pid > 0 && pid !== originalPid,
      'a new native process after clicking modern Restart now')
    assert.throws(() => process.kill(originalPid, 0), { code: 'ESRCH' })
    const restartWindowChecks = await inspectHiddenWindow(restartedPid, paths.sandboxRoot)

    assert.equal((await readSettingsJson(paths.primaryRoot)).keepCacheInPortableFolder, true)

    await openSettingsSection(activeSession.client, 'portable-updates')
    await waitForPortableSettingsLoaded(activeSession.client, 'input[data-dsh-portable-field="customUpdateMirror"]')
    const doubleRenderUpdates = await evaluate(activeSession.client, `({
      normalCount: document.querySelectorAll('input[data-dsh-portable-field="customUpdateMirror"]').length,
      legacyCount: document.querySelectorAll('[data-dsh-portable-legacy-field="customUpdateMirror"]').length,
    })`)
    assert.equal(doubleRenderUpdates.normalCount, 1)
    assert.equal(doubleRenderUpdates.legacyCount, 0)

    const mirrorSave = await evaluate(activeSession.client, `(async () => {
      const input = document.querySelector('input[data-dsh-portable-field="customUpdateMirror"]');
      if (!input) throw new Error('missing customUpdateMirror input');
      const saveLabels = ['Save', '保存'];
      const row = input.closest('div');
      const saveButton = [...(row?.querySelectorAll('button') || [])].find(b => saveLabels.includes((b.textContent || '').trim()));
      if (!saveButton) throw new Error('missing saveMirror button');
      const originalFetch = window.fetch;
      let settingsStatus = 0;
      window.fetch = async (...args) => {
        const res = await originalFetch(...args);
        if (String(args[0]).includes('/dsh-portable/settings') && (args[1]?.method || 'GET').toUpperCase() === 'POST') {
          settingsStatus = res.status;
        }
        return res;
      };
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(mirrorServer.origin)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 60));
      saveButton.click();
      const deadline = Date.now() + 8000;
      while (settingsStatus === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      window.fetch = originalFetch;
      return { settingsStatus, value: input.value };
    })()`)
    assert.equal(mirrorSave.settingsStatus, 200, 'POST /dsh-portable/settings must return 200 for customUpdateMirror')

    const settingsAfterGui01 = await waitForFileValue(
      () => readSettingsJson(paths.primaryRoot),
      data => data?.keepCacheInPortableFolder === true
        && data?.customUpdateMirror === `${mirrorServer.origin}/`
        && data?.closeBehavior === 'tray',
      'launcher-settings.json after GUI-01',
    )
    report.cases.GUI01 = {
      passed: true,
      windowChecks: activeSession.windowChecks,
      settings: settingsAfterGui01,
    }

    // =========================================================================
    // GUI-02: #285 Restart Persistence & Native Host Mutation Safety
    // =========================================================================
    // Simulate a native 7-field SaveLauncherSettings mutation (e.g. tray closeBehavior -> exit)
    // via dsh-portable/preferences omitting keepCacheInPortableFolder & customUpdateMirror.
    await evaluate(activeSession.client, `(() => {
      const bridge = window.__DSH_PORTABLE_NATIVE__ || window.chrome?.webview;
      bridge.postMessage({
        type: 'dsh-portable/preferences',
        schemaVersion: 1,
        closeBehavior: 'exit',
        updateCheckEnabled: false,
        productUpdateCheckEnabled: false,
        engineUpdateCheckEnabled: false,
        taskNotificationsEnabled: true,
      });
      return true;
    })()`)
    await waitForFileValue(
      () => readSettingsJson(paths.primaryRoot),
      data => data?.closeBehavior === 'exit'
        && data?.keepCacheInPortableFolder === true
        && data?.customUpdateMirror === `${mirrorServer.origin}/`,
      'launcher-settings.json preserving fields after native 7-field mutation',
    )

    activeSession.client.close()
    await stopPortableSandbox(paths.primaryRoot, activeSession.env)
    activeSession = null

    // Restart DeepSeek-Herness.exe in a fresh hidden WebView2 CDP session (without DSH_PORTABLE_DATA_ROOT so launcher-settings.json drives portable cache).
    activeSession = await launchHiddenNativeSession(paths.primaryRoot, { sandboxRoot: paths.sandboxRoot, tempDir: paths.tempDir })
    await openSettingsSection(activeSession.client, 'portable')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-field="keepCacheInPortableFolder"]')
    const gui02PortableUi = await evaluate(activeSession.client, `(() => {
      const toggle = document.querySelector('[data-dsh-portable-field="keepCacheInPortableFolder"]');
      return { toggleText: (toggle?.textContent || '').trim() };
    })()`)
    assert.ok(['On', '开启', 'オン'].includes(gui02PortableUi.toggleText), `keepCacheInPortableFolder must render ON after restart, got "${gui02PortableUi.toggleText}"`)

    await openSettingsSection(activeSession.client, 'portable-updates')
    await waitForPortableSettingsLoaded(activeSession.client, 'input[data-dsh-portable-field="customUpdateMirror"]')
    const gui02MirrorUi = await evaluate(activeSession.client, `document.querySelector('input[data-dsh-portable-field="customUpdateMirror"]')?.value || ''`)
    assert.equal(gui02MirrorUi, `${mirrorServer.origin}/`, 'customUpdateMirror input must persist across restart')

    // =========================================================================
    // GUI-06: #274 Startup Phase Instrumentation (live restarted run too)
    // =========================================================================
    const secondTraceLines = (await readFile(path.join(paths.primaryRoot, 'data', 'logs', 'startup-latest.jsonl'), 'utf8'))
      .trim().split(/\r?\n/u).map(line => JSON.parse(line))
    const gui06SecondTelemetry = validateStartupTelemetryEvents(secondTraceLines)
    report.cases.GUI06 = {
      passed: true,
      coldTelemetry: gui06FirstTelemetry,
      warmRestartTelemetry: gui06SecondTelemetry,
    }

    report.cases.GUI02 = {
      passed: true,
      modernRestart: { originalPid, restartedPid, windowChecks: restartWindowChecks },
      restartedToggleText: gui02PortableUi.toggleText,
      restartedMirrorValue: gui02MirrorUi,
      settings: await readSettingsJson(paths.primaryRoot),
    }

    // =========================================================================
    // GUI-03: #285 Zero C:\ AppData Leakage + Isolated Scoped GC
    // =========================================================================
    const instanceId = (await readFile(path.join(paths.primaryRoot, 'data', 'portable-instance.id'), 'ascii')).trim().toLowerCase()
    assert.match(instanceId, /^[0-9a-f]{32}$/u)
    const locationKey = createHash('sha256')
      .update(path.win32.resolve(paths.primaryRoot).toUpperCase(), 'utf8')
      .digest().subarray(0, 16).toString('hex')
    const expectedWebViewDir = path.join(paths.primaryRoot, 'data', 'cache', 'webview2', instanceId, locationKey, 'EBWebView')
    const expectedRuntimeCacheDir = path.join(paths.primaryRoot, 'data', 'cache', 'runtime-cache')
    const preparedRuntimeDir = path.join(paths.primaryRoot, 'runtime', 'prepared')
    const { runtimeCacheParent } = await import('../launcher/runtime-capsule.mjs')
    assert.ok(existsSync(expectedWebViewDir), `WebView2 userData must reside under portable cache: ${expectedWebViewDir}`)
    assert.equal(
      runtimeCacheParent({}, paths.primaryRoot, paths.primaryRoot),
      expectedRuntimeCacheDir,
      'runtimeCacheParent must resolve to <baseStateRoot>/data/cache/runtime-cache when keepCacheInPortableFolder=true',
    )
    assert.ok(
      existsSync(expectedRuntimeCacheDir) || existsSync(preparedRuntimeDir),
      `Runtime must use portable cache (${expectedRuntimeCacheDir}) or bundled prepared dir (${preparedRuntimeDir})`,
    )
    const cacheEntries = await readdir(path.join(paths.primaryRoot, 'data', 'cache'))
    assert.ok(
      cacheEntries.some(name => name.startsWith('startup-modules-') && name.endsWith('.pack')),
      `Startup source-cache pack must reside under portable data/cache: ${cacheEntries.join(', ')}`,
    )

    // Stop primary sandbox before checking C:\ snapshot & running scoped GC.
    activeSession.client.close()
    await stopPortableSandbox(paths.primaryRoot, activeSession.env)
    activeSession = null
    activeRoot = null

    const postLaunchC = await snapshotDirectoryTree(realDshLocalAppData)
    const cDiff = diffDirectorySnapshots(preFlightC, postLaunchC)
    assert.equal(cDiff.clean, true, `Real %LOCALAPPDATA%\\DSH-Portable must have zero changes: ${JSON.stringify(cDiff)}`)

    // Verify webview-cache.mjs and DSH-Bootstrap ResolvePortableWebViewDataRoot honor portable cache without LOCALAPPDATA.
    const { webViewCacheEnvironment } = await import('../launcher/webview-cache.mjs')
    const portableWvEnv = webViewCacheEnvironment({}, paths.primaryRoot, paths.primaryRoot)
    assert.equal(
      portableWvEnv.DSH_PORTABLE_RUNTIME_CACHE,
      path.join(paths.primaryRoot, 'data', 'cache', 'webview2-cache', 'managed-v1'),
      'webview-cache must resolve under <baseStateRoot>/data/cache/webview2-cache even without LOCALAPPDATA',
    )
    const bootstrapWebViewProbeCs = path.join(paths.sandboxRoot, 'BootstrapWebViewProbe.cs')
    const bootstrapWebViewProbeExe = path.join(paths.sandboxRoot, 'BootstrapWebViewProbe.exe')
    await writeFile(bootstrapWebViewProbeCs, `
using System;
using System.Reflection;
using DshPortableBootstrap;
internal static class BootstrapWebViewProbe {
  [STAThread]
  private static int Main(string[] args) {
    BootstrapInstaller installer = new BootstrapInstaller(new BootstrapOptions { Destination = args[0] }, null, null);
    MethodInfo method = typeof(BootstrapInstaller).GetMethod("ResolvePortableWebViewDataRoot", BindingFlags.Instance | BindingFlags.NonPublic);
    Console.WriteLine((string)method.Invoke(installer, null));
    return 0;
  }
}
`, 'utf8')
    const cscForWv = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
    await execFileAsync(cscForWv, [
      '/nologo', '/target:exe', '/platform:x64', '/optimize+',
      '/main:BootstrapWebViewProbe',
      '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll', '/reference:System.Net.Http.dll',
      '/reference:System.Runtime.Serialization.dll', '/reference:System.IO.Compression.dll',
      `/out:${bootstrapWebViewProbeExe}`,
      path.join(projectRoot, 'launcher', 'windows', 'PortableSettingsStore.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.Mirrors.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.Offline.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.WebView.cs'),
      bootstrapWebViewProbeCs,
    ], { windowsHide: true, timeout: 60000 })
    const { stdout: bootstrapWvOut } = await execFileAsync(bootstrapWebViewProbeExe, [paths.primaryRoot], {
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, LOCALAPPDATA: paths.mockLocalAppData, DSH_PORTABLE_DATA_ROOT: '' },
    })
    const bootstrapWvRoot = bootstrapWvOut.trim()
    assert.ok(
      bootstrapWvRoot.toLowerCase().startsWith(path.join(paths.primaryRoot, 'data', 'cache', 'webview2').toLowerCase()),
      `Bootstrap WebView2 userData must resolve under <portableRoot>\\data\\cache\\webview2: ${bootstrapWvRoot}`,
    )

    // Scoped GC against disposable mock-localappdata on D:\
    const retiredThisDir = path.join(paths.mockLocalAppData, 'DSH-Portable', 'webview2', instanceId, locationKey, 'EBWebView')
    const otherInstanceId = 'ffffffffffffffffffffffffffffffff'
    const otherLocationKey = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    const decoyDailyDir = path.join(paths.mockLocalAppData, 'DSH-Portable', 'webview2', otherInstanceId, otherLocationKey, 'EBWebView')
    await mkdir(retiredThisDir, { recursive: true })
    await mkdir(decoyDailyDir, { recursive: true })
    await writeFile(path.join(retiredThisDir, 'dummy.bin'), 'retired-webview-data')
    await writeFile(path.join(decoyDailyDir, 'daily-keep.bin'), 'daily-dsh-keep')

    const gcResult = await cleanRetainedStorage({
      root: paths.primaryRoot,
      stateRoot: paths.primaryRoot,
      baseStateRoot: paths.primaryRoot,
    }, {
      env: {
        ...process.env,
        LOCALAPPDATA: paths.mockLocalAppData,
        DSH_PORTABLE_BASE_STATE_ROOT: paths.primaryRoot,
        DSH_PORTABLE_DATA_ROOT: '',
        DSH_PORTABLE_RUNTIME_CACHE: '',
        DSH_PORTABLE_WEBVIEW_CACHE: '',
      },
      cleanLogs: async () => ({ removed: 0, deferred: 0, limited: false, failures: [] }),
    })
    assert.equal(gcResult.webviews >= 1, true, `Scoped GC must remove retired webview2 dir: ${JSON.stringify(gcResult)}`)
    assert.equal(existsSync(path.join(paths.mockLocalAppData, 'DSH-Portable', 'webview2', instanceId, locationKey)), false,
      'Retired webview2 directory for this installation must be removed')
    assert.equal(await readFile(path.join(decoyDailyDir, 'daily-keep.bin'), 'utf8'), 'daily-dsh-keep',
      'Other DSH installation webview2 directory must remain untouched')

    report.cases.GUI03 = {
      passed: true,
      expectedWebViewDir,
      cDriveDiff: cDiff,
      gcResult,
    }

    // =========================================================================
    // GUI-04: #285 Legacy Core 0.2.2-rc.5 Overlay
    // =========================================================================
    await cp(paths.primaryRoot, paths.legacyRoot, {
      recursive: true,
      force: true,
      filter: src => !src.startsWith(path.join(paths.primaryRoot, 'data') + path.sep)
        && src !== path.join(paths.primaryRoot, 'data'),
    })
    await mkdir(path.join(paths.legacyRoot, 'data'), { recursive: true })
    await mkdir(path.join(paths.legacyRoot, 'workspace'), { recursive: true })

    // Materialize current app into temp dir, strip new desktop-bridge controls & settings handling, repack capsule.
    const legacyExtractCache = path.join(paths.sandboxRoot, 'legacy-extract-cache')
    const materialized = await ensureRuntimeCapsule(paths.legacyRoot, {
      env: { DSH_PORTABLE_RUNTIME_CACHE: legacyExtractCache },
    })
    const legacyBridgeDir = path.join(materialized.runtimeRoot, 'app', 'node_modules', '@wsl043', 'dsh-portable-desktop-bridge', 'lib')
    const patchedLegacy = patchBridgeSourcesToLegacy({
      clientSource: await readFile(path.join(legacyBridgeDir, 'client.js'), 'utf8'),
      indexSource: await readFile(path.join(legacyBridgeDir, 'index.js'), 'utf8'),
    })
    await writeFile(path.join(legacyBridgeDir, 'client.js'), patchedLegacy.clientSource, 'utf8')
    await writeFile(path.join(legacyBridgeDir, 'index.js'), patchedLegacy.indexSource, 'utf8')
    await createRuntimeCapsule(
      path.join(materialized.runtimeRoot, 'app'),
      path.join(paths.legacyRoot, 'runtime', 'DSH-App.dshpack'),
      path.join(paths.legacyRoot, 'runtime-capsule.json'),
      { platform: 'win32', arch: 'x64', level: 1 },
    )
    await rm(legacyExtractCache, { recursive: true, force: true })
    await rm(path.join(paths.legacyRoot, 'runtime', 'prepared'), { recursive: true, force: true })

    activeRoot = paths.legacyRoot
    activeSession = await launchHiddenNativeSession(paths.legacyRoot, {
      sandboxRoot: paths.sandboxRoot,
      tempDir: paths.tempDir,
      extraEnv: {
        DSH_PORTABLE_DATA_ROOT: path.join(paths.sandboxRoot, 'legacy-pre-setting-cache'),
      },
    })

    await openSettingsSection(activeSession.client, 'portable')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-legacy-field="keepCacheInPortableFolder"]')
    const legacyFieldPresence = await evaluate(activeSession.client, `({
      modernCount: document.querySelectorAll('[data-dsh-portable-field="keepCacheInPortableFolder"]').length,
      legacyToggleChecked: document.querySelector('[data-dsh-portable-legacy-field="keepCacheInPortableFolder"] button[role="switch"]')?.getAttribute('aria-checked'),
    })`)
    assert.equal(legacyFieldPresence.modernCount, 0)
    assert.equal(legacyFieldPresence.legacyToggleChecked, 'false')

    await openSettingsSection(activeSession.client, 'portable-updates')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-legacy-field="customUpdateMirror"]')
    await evaluate(activeSession.client, `(() => {
      const row = document.querySelector('[data-dsh-portable-legacy-field="customUpdateMirror"]');
      const input = row?.querySelector('input[type="url"]');
      const button = row?.querySelector('button');
      if (!input || !button) throw new Error('missing legacy overlay customUpdateMirror controls');
      input.value = ${JSON.stringify(mirrorServer.origin)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      button.click();
      return input.value;
    })()`)

    await openSettingsSection(activeSession.client, 'portable')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-legacy-field="keepCacheInPortableFolder"]')
    await evaluate(activeSession.client, `(() => {
      const btn = document.querySelector('[data-dsh-portable-legacy-field="keepCacheInPortableFolder"] button[role="switch"]');
      if (!btn) throw new Error('missing legacy overlay keepCacheInPortableFolder switch');
      btn.click();
      return btn.getAttribute('aria-checked');
    })()`)

    const legacySaved = await waitForFileValue(
      () => readSettingsJson(paths.legacyRoot),
      data => data?.keepCacheInPortableFolder === true
        && data?.customUpdateMirror === `${mirrorServer.origin}/`,
      'legacy sandbox launcher-settings.json',
    )

    const legacyPidFile = path.join(paths.legacyRoot, 'data', 'runtime', 'desktop-host.pid')
    const firstPid = Number((await readFile(legacyPidFile, 'utf8')).trim())
    assert.ok(Number.isInteger(firstPid) && firstPid > 0, 'legacy host PID must be recorded')
    const { debugPort, page: firstPage } = activeSession
    await evaluate(activeSession.client, `(() => {
      const row = document.querySelector('[data-dsh-portable-legacy-field="keepCacheInPortableFolder"]');
      const restart = row?.querySelector('button:not([role="switch"])');
      if (!restart || !restart.getClientRects().length) throw new Error('legacy Restart now is not visible');
      setTimeout(() => restart.click(), 0);
      return true;
    })()`)
    activeSession.client.close()
    const nextPage = await waitForPage(debugPort, firstPage.id, 45000)
    const restartedClient = new CdpClient(nextPage.webSocketDebuggerUrl)
    activeSession.client = restartedClient
    await restartedClient.open()
    await restartedClient.send('Runtime.enable')
    await waitForNativeWorkspace(restartedClient)
    const nextPid = await waitForFileValue(
      async () => Number((await readFile(legacyPidFile, 'utf8')).trim()),
      pid => Number.isInteger(pid) && pid > 0 && pid !== firstPid,
      'a new native process after clicking Restart now',
    )
    assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' })
    const restartLog = await readFile(path.join(paths.legacyRoot, 'data', 'logs', 'launcher.log'), 'utf8')
    assert.match(restartLog, /\[restart-host\] request-accepted id=host-restart-/)
    assert.match(restartLog, new RegExp('relaunch-scheduled afterPid=' + firstPid + '\\b'))
    await openSettingsSection(activeSession.client, 'portable')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-legacy-field="keepCacheInPortableFolder"]')
    const legacyAfterRestartToggle = await evaluate(activeSession.client,
      `document.querySelector('[data-dsh-portable-legacy-field="keepCacheInPortableFolder"] button[role="switch"]')?.getAttribute('aria-checked')`)
    assert.equal(legacyAfterRestartToggle, 'true', 'legacy overlay toggle must persist checked across restart')

    await openSettingsSection(activeSession.client, 'portable-updates')
    await waitForPortableSettingsLoaded(activeSession.client, '[data-dsh-portable-legacy-field="customUpdateMirror"]')
    const legacyAfterRestartMirror = await evaluate(activeSession.client,
      `document.querySelector('[data-dsh-portable-legacy-field="customUpdateMirror"] input[type="url"]')?.value || ''`)
    assert.equal(legacyAfterRestartMirror, `${mirrorServer.origin}/`, 'legacy overlay mirror must persist across restart')

    activeSession.client.close()
    await stopPortableSandbox(paths.legacyRoot, activeSession.env)
    activeSession = null
    activeRoot = null

    report.cases.GUI04 = {
      passed: true,
      coverage: 'synthetic-legacy-bridge',
      restart: { triggeredBy: 'settings-button', firstPid, nextPid },
      saved: legacySaved,
      restartedToggleChecked: legacyAfterRestartToggle,
      restartedMirrorValue: legacyAfterRestartMirror,
    }

    // =========================================================================
    // GUI-05: #284 Custom Mirror Priority + Loopback Validation + Offline Core Preservation
    // =========================================================================
    assert.throws(() => normalizeCustomUpdateMirror('http://insecure.example/'), /HTTPS/)
    assert.equal(normalizeCustomUpdateMirror(mirrorServer.origin), `${mirrorServer.origin}/`)

    // Also confirm live bridge /dsh-portable/settings rejects http://insecure.example with 400
    // AND real WebView2 UI check-update hits custom mirror first.
    activeRoot = paths.primaryRoot
    activeSession = await launchHiddenNativeSession(paths.primaryRoot, {
      sandboxRoot: paths.sandboxRoot,
      tempDir: paths.tempDir,
      extraEnv: {
        HTTPS_PROXY: blockedProxy.url,
        HTTP_PROXY: blockedProxy.url,
        NO_PROXY: '127.0.0.1,localhost',
        NODE_USE_ENV_PROXY: '1',
      },
    })
    const insecureRejectStatus = await evaluate(activeSession.client, `fetch('/dsh-portable/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customUpdateMirror: 'http://insecure.example/' }),
    }).then(r => r.status)`)
    assert.equal(insecureRejectStatus, 400, 'live settings endpoint must reject http://insecure.example/')

    mirrorServer.clearRequests()
    blockedProxy.clear()
    mirrorServer.setMode('serve-signed-sample')
    await openSettingsSection(activeSession.client, 'portable-updates')
    await waitForPortableSettingsLoaded(activeSession.client, 'input[data-dsh-portable-field="customUpdateMirror"]')
    await evaluate(activeSession.client, `(() => {
      const dialog = document.querySelector('[data-shortcut-modal="settings"][role="dialog"]');
      const btn = [...(dialog?.querySelectorAll('button') || [])].find(item => ['Check for updates', '检查更新', '更新を確認'].includes((item.textContent || '').trim()));
      if (!btn) throw new Error('missing Check for updates button in Updates settings');
      btn.click();
      return true;
    })()`)
    const uiMirrorDeadline = Date.now() + 20000
    while (mirrorServer.requests.length < 2 && Date.now() < uiMirrorDeadline) {
      await delay(100)
    }
    assert.ok(mirrorServer.requests.length >= 2, `Live WebView2 check-update button must query custom mirror first (saw ${mirrorServer.requests.length})`)

    activeSession.client.close()
    await stopPortableSandbox(paths.primaryRoot, activeSession.env)
    activeSession = null
    activeRoot = null

    // Run real portable-cli.mjs check-update against loopback custom mirror + blocked HTTPS proxy for defaults/origin.
    mirrorServer.clearRequests()
    blockedProxy.clear()
    mirrorServer.setMode('serve-signed-sample')
    const portableNode = path.join(paths.primaryRoot, 'runtime', 'node', 'node.exe')
    const runtimeEntry = path.join(paths.primaryRoot, 'launcher', 'runtime-entry.mjs')
    const checkPriorityOut = await execFileAsync(portableNode, [
      runtimeEntry, 'portable-cli.mjs', 'check-update', '--scope', 'product', '--force', '--json',
    ], {
      cwd: paths.primaryRoot,
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        DSH_PORTABLE_ROOT: paths.primaryRoot,
        DSH_PORTABLE_STATE_ROOT: paths.primaryRoot,
        DSH_PORTABLE_BASE_STATE_ROOT: paths.primaryRoot,
        HTTPS_PROXY: blockedProxy.url,
        HTTP_PROXY: blockedProxy.url,
        NO_PROXY: '127.0.0.1,localhost',
        NODE_USE_ENV_PROXY: '1',
      },
    })
    assert.ok(mirrorServer.requests.length >= 2, `Custom loopback mirror must receive manifest + .sig requests first (got ${mirrorServer.requests.length})`)
    assert.equal(blockedProxy.connects.length, 0, 'Origin/default mirrors must not be contacted before a succeeding custom mirror')

    // Verify fallback on HTTP 502: custom mirror tried FIRST, then fallback hits DEFAULT_UPDATE_MIRRORS / origin.
    mirrorServer.clearRequests()
    blockedProxy.clear()
    mirrorServer.setMode('return-502')
    const fallbackOut = await execFileAsync(portableNode, [
      runtimeEntry, 'portable-cli.mjs', 'check-update', '--scope', 'product', '--force', '--json',
    ], {
      cwd: paths.primaryRoot,
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        DSH_PORTABLE_ROOT: paths.primaryRoot,
        DSH_PORTABLE_STATE_ROOT: paths.primaryRoot,
        DSH_PORTABLE_BASE_STATE_ROOT: paths.primaryRoot,
        HTTPS_PROXY: blockedProxy.url,
        HTTP_PROXY: blockedProxy.url,
        NO_PROXY: '127.0.0.1,localhost',
        NODE_USE_ENV_PROXY: '1',
      },
    })
    assert.ok(mirrorServer.requests.length >= 1, 'Custom mirror must be tried first even when it returns 502')
    assert.ok(blockedProxy.connects.length >= 1, 'Fallback routes must be attempted after custom mirror returns 502')
    const fallbackFirst = mirrorServer.requests[0].at <= blockedProxy.connects[0].at
    assert.equal(fallbackFirst, true, 'Custom mirror attempt must strictly precede fallback/origin attempt')

    // Offline core preservation verification against real built package + installed-cores.json.
    await mkdir(paths.offlineUpgradeRoot, { recursive: true })
    const offlineOldRoot = path.join(paths.offlineUpgradeRoot, 'old-install')
    const offlineNewStaged = path.join(paths.offlineUpgradeRoot, 'new-staged')
    const copyWithoutCache = src => !src.startsWith(path.join(paths.primaryRoot, 'data', 'cache'))
      && !src.startsWith(path.join(paths.primaryRoot, 'data', 'dsh-home', 'profiles', 'node_modules'))
      && !src.startsWith(path.join(paths.primaryRoot, 'runtime', 'prepared'))
    await cp(paths.primaryRoot, offlineOldRoot, { recursive: true, force: true, filter: copyWithoutCache })
    await cp(paths.primaryRoot, offlineNewStaged, { recursive: true, force: true, filter: copyWithoutCache })

    const oldComponentsPath = path.join(offlineOldRoot, 'licenses', 'COMPONENTS.json')
    const oldComponents = JSON.parse(await readFile(oldComponentsPath, 'utf8'))
    oldComponents.portableVersion = '0.9.16'
    oldComponents.dshVersion = '0.2.2-rc.5'
    oldComponents.dshPackageSetSha256 = 'deadbeefcafebabe'.repeat(4)
    await writeFile(oldComponentsPath, `${JSON.stringify(oldComponents, null, 2)}\n`, 'utf8')
    await mkdir(path.join(offlineOldRoot, 'runtime', 'cores', '0.2.2-rc.5'), { recursive: true })
    await writeFile(path.join(offlineOldRoot, 'runtime', 'cores', '0.2.2-rc.5', 'core-marker.txt'), 'preserved-offline-core')
    await writeFile(
      path.join(offlineOldRoot, 'runtime', 'installed-cores.json'),
      JSON.stringify({ schemaVersion: 1, active: '0.2.2-rc.5', cores: ['0.2.2-rc.5'] }, null, 2),
      'utf8',
    )

    const newComponentsPath = path.join(offlineNewStaged, 'licenses', 'COMPONENTS.json')
    const newComponents = JSON.parse(await readFile(newComponentsPath, 'utf8'))
    newComponents.dshVersion = '0.2.99-test'
    newComponents.dshPackageSetSha256 = '0'.repeat(64)
    await writeFile(newComponentsPath, `${JSON.stringify(newComponents, null, 2)}\n`, 'utf8')

    // Execute real C# BootstrapInstaller.PreserveInstalledCoreOffline compiled against repo DSH-Bootstrap*.cs sources.
    const preserveProbeCs = path.join(paths.offlineUpgradeRoot, 'OfflinePreserveProbe.cs')
    const preserveProbeExe = path.join(paths.offlineUpgradeRoot, 'OfflinePreserveProbe.exe')
    await writeFile(preserveProbeCs, `
using System;
using System.Reflection;
using DshPortableBootstrap;
internal static class OfflinePreserveProbe {
  [STAThread]
  private static int Main(string[] args) {
    MethodInfo readComp = typeof(BootstrapInstaller).GetMethod("ReadInstalledComponents", BindingFlags.Static | BindingFlags.NonPublic);
    object current = readComp.Invoke(null, new object[] { args[0] });
    MethodInfo preserve = typeof(BootstrapInstaller).GetMethod("PreserveInstalledCoreOffline", BindingFlags.Static | BindingFlags.NonPublic);
    preserve.Invoke(null, new object[] { args[0], args[1], current });
    return 0;
  }
}
`, 'utf8')
    const cscExe = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
    await execFileAsync(cscExe, [
      '/nologo', '/target:exe', '/platform:x64', '/optimize+',
      '/main:OfflinePreserveProbe',
      '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll', '/reference:System.Net.Http.dll',
      '/reference:System.Runtime.Serialization.dll', '/reference:System.IO.Compression.dll',
      `/out:${preserveProbeExe}`,
      path.join(projectRoot, 'launcher', 'windows', 'PortableSettingsStore.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.Mirrors.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.Offline.cs'),
      path.join(projectRoot, 'launcher', 'windows', 'DSH-Bootstrap.WebView.cs'),
      preserveProbeCs,
    ], { windowsHide: true, timeout: 60000 })
    await execFileAsync(preserveProbeExe, [offlineOldRoot, offlineNewStaged], { windowsHide: true, timeout: 30000 })

    const preservedComponents = JSON.parse(await readFile(newComponentsPath, 'utf8'))
    assert.equal(preservedComponents.dshVersion, '0.2.2-rc.5')
    assert.equal(preservedComponents.dshPackageSetSha256, oldComponents.dshPackageSetSha256)
    const preservedInstalledCores = JSON.parse(await readFile(path.join(offlineNewStaged, 'runtime', 'installed-cores.json'), 'utf8'))
    assert.equal(preservedInstalledCores.active, '0.2.2-rc.5')
    assert.equal(await readFile(path.join(offlineNewStaged, 'runtime', 'cores', '0.2.2-rc.5', 'core-marker.txt'), 'utf8'), 'preserved-offline-core')

    // Boot offline-preserved staged install with --no-browser offline, verify health, and stop cleanly.
    const offlineEnv = {
      ...process.env,
      DSH_PORTABLE_ROOT: offlineNewStaged,
      DSH_PORTABLE_STATE_ROOT: offlineNewStaged,
      DSH_PORTABLE_BASE_STATE_ROOT: offlineNewStaged,
      DSH_PORTABLE_DATA_ROOT: path.join(offlineNewStaged, 'data', 'cache'),
      DSH_PORTABLE_SKIP_UPDATE_CHECK: '1',
      DSH_PORTABLE_SKIP_CORE_RECONCILE: '1',
      HTTPS_PROXY: blockedProxy.url,
      HTTP_PROXY: blockedProxy.url,
    }
    const offlineNode = path.join(offlineNewStaged, 'runtime', 'node', 'node.exe')
    const offlineEntry = path.join(offlineNewStaged, 'launcher', 'runtime-entry.mjs')
    try {
      const offlineStart = await execFileAsync(
        offlineNode,
        [offlineEntry, 'portable-cli.mjs', 'start', '--no-browser', '--json'],
        { cwd: offlineNewStaged, windowsHide: true, timeout: 90000, env: offlineEnv },
      )
      const startedBody = JSON.parse(offlineStart.stdout.trim().split(/\r?\n/u).at(-1))
      assert.equal(startedBody.status, 'started', `offline preserved install must start: ${offlineStart.stdout}`)

      const offlineDoctor = await execFileAsync(
        offlineNode,
        [offlineEntry, 'portable-cli.mjs', 'doctor', '--json'],
        { cwd: offlineNewStaged, windowsHide: true, timeout: 60000, env: offlineEnv },
      )
      const doctorBody = JSON.parse(offlineDoctor.stdout.trim().split(/\r?\n/u).at(-1))
      assert.equal(doctorBody.ok, true, `offline preserved install doctor must pass: ${offlineDoctor.stdout}`)
    } finally {
      await execFileAsync(
        offlineNode,
        [offlineEntry, 'portable-cli.mjs', 'stop', '--no-browser', '--json'],
        { cwd: offlineNewStaged, windowsHide: true, timeout: 60000, env: offlineEnv },
      ).catch(() => {})
    }

    report.cases.GUI05 = {
      passed: true,
      coverage: 'mirror-routing-and-synthetic-core-preservation',
      insecureMirrorStatus: insecureRejectStatus,
      customMirrorRequestsFirst: mirrorServer.requests.length,
      fallbackAttempted: blockedProxy.connects.length,
      checkUpdateOut: checkPriorityOut.stdout.trim(),
      fallbackOut: fallbackOut.stdout.trim(),
      offlinePreservedDshVersion: preservedComponents.dshVersion,
      offlinePreservedSha: preservedComponents.dshPackageSetSha256,
    }
  } catch (error) {
    report.failure = { message: error.message }
    report.completedAt = new Date().toISOString()
    await writeFile(paths.reportFile, JSON.stringify(report, null, 2) + '\n')
    throw error
  } finally {
    activeSession?.client?.close()
    if (activeRoot && activeSession?.env) {
      await stopPortableSandbox(activeRoot, activeSession.env)
    }
    await stopPortableSandbox(paths.sandboxRoot, process.env).catch(() => {})
    await mirrorServer?.close().catch(() => {})
    await blockedProxy?.close().catch(() => {})
  }

  // =========================================================================
  // GUI-07: $I/$R Recycle Bin Cleanup
  // =========================================================================
  if (!options.skipRecycle) {
    // Windows Shell SendToRecycleBin skips creating $I/$R pairs when a directory tree contains
    // generated NTFS junctions under data/dsh-home/profiles/node_modules. Unlink those regenerable
    // junctions before moving the sandbox directories to Recycle Bin.
    for (const rootWithJunctions of [
      paths.primaryRoot,
      paths.legacyRoot,
      path.join(paths.offlineUpgradeRoot, 'old-install'),
      path.join(paths.offlineUpgradeRoot, 'new-staged'),
    ]) {
      const junctionsDir = path.join(rootWithJunctions, 'data', 'dsh-home', 'profiles', 'node_modules')
      const entry = await lstat(junctionsDir).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (entry?.isSymbolicLink()) await rm(junctionsDir)
    }
    const { sid, recycleDir } = await findUserRecycleBinDir()
    const resolvedRoot = await realpath(paths.sandboxRoot)
    assert.equal(resolvedRoot.toLowerCase(), paths.sandboxRoot.toLowerCase(), 'sandbox must not redirect through a link')
    const bytes = await measureDirectoryBytes(resolvedRoot)
    const { usedBytes, maxCapacityBytes } = await inspectDDriveRecycleBinCapacity(recycleDir)
    // A large directory can disappear without a recoverable Shell receipt.
    // Preserve it for explicit cleanup rather than attempting a bulk move.
    const bulkLimitBytes = 1024 * 1024 * 1024
    if (bytes <= bulkLimitBytes && maxCapacityBytes > 0 && usedBytes + bytes <= maxCapacityBytes) {
      try {
        await sendDirectoriesToRecycleBin([resolvedRoot])
        const verified = await verifyRecycleBinEntries(recycleDir, [resolvedRoot])
        report.cases.GUI07 = {
          passed: true,
          sid,
          recycleDir,
          recycledCount: verified.length,
          recycled: verified.map(item => ({
            originalPath: item.parsed.originalPath,
            infoFile: item.infoFile,
            payloadFile: item.payloadFile,
          })),
          capacityBlocked: [],
        }
      } catch (error) {
        report.cases.GUI07 = { passed: false, path: resolvedRoot, bytes, error: error.message }
      }
    } else {
      report.cases.GUI07 = {
        passed: false,
        capacityBlocked: [{ path: resolvedRoot, bytes, usedBytes, maxCapacityBytes, bulkLimitBytes }],
      }
    }
  } else {
    report.cases.GUI07 = { passed: false, skipped: true }
  }

  report.completedAt = new Date().toISOString()
  if (reportOut) {
    await mkdir(path.dirname(reportOut), { recursive: true })
    await writeFile(reportOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  return report
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const report = await runAcceptance(options)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
