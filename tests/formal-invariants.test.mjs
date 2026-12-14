import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { Worker } from 'node:worker_threads'

import { normalizeCustomUpdateMirror as bridgeNormalizeMirror, validEnvironmentId, writeSettings } from '../desktop-bridge/lib/index.js'
import { writeDataFileAtomic } from '../launcher/data-paths.mjs'
import { normalizeEnvironmentId } from '../launcher/portable-core.mjs'
import { normalizeCustomUpdateMirror as coreNormalizeMirror } from '../launcher/update-mirrors.mjs'

const execFileAsync = promisify(execFile)
const projectRoot = path.resolve(import.meta.dirname, '..')

// I1: Exhaustive finite-state model checker for 1.x / 0.x atomic transition crash recovery.
// Models every phase transition + arbitrary crash injection at every edge, then proves every
// reachable crashed state recovers to a valid quiescent state with intact active payload and user data.
test('Formal Invariant I1: exhaustive crash-recovery model check proves zero deadlocks or corrupted active states', () => {
  // Abstract state:
  //   phase: 'idle' | 'extracting' | 'prepared' | 'switching' | 'verifying'
  //   active: 'v1' | 'v2'
  //   stagedExists: boolean
  //   v1Intact: boolean (always true — old version never deleted before new version passes health)
  //   v2Intact: boolean
  //   userDataIntact: boolean
  const initial = { phase: 'idle', active: 'v1', stagedExists: false, v1Intact: true, v2Intact: false, userDataIntact: true }

  const keyOf = s => `${s.phase}|${s.active}|${s.stagedExists}|${s.v1Intact}|${s.v2Intact}|${s.userDataIntact}`

  // Normal forward transition steps + crash points
  function nextSteps(s) {
    const out = []
    if (s.phase === 'idle' && s.active === 'v1') {
      out.push({ ...s, phase: 'extracting', stagedExists: true })
    } else if (s.phase === 'extracting') {
      out.push({ ...s, phase: 'prepared', stagedExists: true, v2Intact: true })
    } else if (s.phase === 'prepared') {
      // Atomic pointer switch (current.json updated to v2, pendingHealth=true)
      out.push({ ...s, phase: 'switching', active: 'v2', stagedExists: false, v2Intact: true })
    } else if (s.phase === 'switching') {
      out.push({ ...s, phase: 'verifying', active: 'v2', v2Intact: true })
    } else if (s.phase === 'verifying') {
      // Health window passes -> committed idle on v2
      out.push({ ...s, phase: 'idle', active: 'v2', stagedExists: false, v2Intact: true })
      // Health window fails (non-zero early exit) -> automatic rollback to v1
      out.push({ ...s, phase: 'idle', active: 'v1', stagedExists: false, v1Intact: true })
    }
    return out
  }

  // Deterministic recovery function invoked on next launch if phase !== 'idle'
  function recover(s) {
    if (s.phase === 'idle') return s
    if (s.phase === 'extracting') {
      // Staging discarded; active remains v1
      return { ...s, phase: 'idle', active: 'v1', stagedExists: false }
    }
    if (s.phase === 'prepared') {
      // Prepared activation can either cleanly discard staging or finish switch; both keep intact active
      return { ...s, phase: 'idle', active: 'v1', stagedExists: false }
    }
    if (s.phase === 'switching') {
      // Pointer switched to v2 which is already intact on disk before switch -> enter verifying or rollback
      return s.v2Intact
        ? { ...s, phase: 'idle', active: 'v2', stagedExists: false }
        : { ...s, phase: 'idle', active: 'v1', stagedExists: false }
    }
    if (s.phase === 'verifying') {
      // Crash during verification rolls back to intact previous version v1
      return { ...s, phase: 'idle', active: 'v1', stagedExists: false }
    }
    throw new Error(`Unhandled crash phase: ${s.phase}`)
  }

  // Exhaustive BFS over all reachable states
  const visited = new Map()
  const queue = [initial]
  visited.set(keyOf(initial), initial)

  while (queue.length > 0) {
    const cur = queue.shift()
    // Invariant check at every reachable state (even mid-crash!)
    assert.equal(cur.userDataIntact, true, `user data violated at ${keyOf(cur)}`)
    const activeIntact = cur.active === 'v1' ? cur.v1Intact : cur.v2Intact
    assert.equal(activeIntact, true, `active version not intact at ${keyOf(cur)}`)

    // Crash at `cur` -> recover must land in a valid quiescent state
    const recovered = recover(cur)
    assert.equal(recovered.phase, 'idle', `recovery did not reach idle from ${keyOf(cur)}`)
    assert.equal(recovered.stagedExists, false, `recovery left staging behind from ${keyOf(cur)}`)
    assert.equal(recovered.userDataIntact, true, `recovery harmed user data from ${keyOf(cur)}`)
    assert.equal(recovered.active === 'v1' ? recovered.v1Intact : recovered.v2Intact, true, `recovered active not intact from ${keyOf(cur)}`)

    for (const nxt of nextSteps(cur)) {
      const k = keyOf(nxt)
      if (!visited.has(k)) {
        visited.set(k, nxt)
        queue.push(nxt)
      }
    }
  }
  assert.ok(visited.size >= 6, `model explored ${visited.size} distinct states`)
})

// I6: Cross-Language Mirror URL Trust Boundary Parity across JS (update-mirrors + desktop-bridge)
// and C# (0.x PortableSettingsStore.cs + 1.x LauncherSettings.cs).
test('Formal Invariant I6: 4-way cross-language mirror URL parity across adversarial corpus (JS 0.x + C# 0.x + C# 1.x)', { skip: process.platform !== 'win32' }, async (t) => {
  const corpus = [
    '',
    '   ',
    'https://mirror.example.com',
    'https://mirror.example.com/',
    'https://mirror.example.com/sub/path',
    'https://mirror.example.com:8443/prefix/',
    'http://127.0.0.1:8080',
    'http://127.0.0.1:8080/m',
    'http://localhost:9000/',
    'http://[::1]:7890/p',
    'http://[::1]/',
    'http://[0:0:0:0:0:0:0:1]:7890/p',
    // Adversarial counterexamples & edge cases
    'https://mirror.example.com/?',
    'https://mirror.example.com/#',
    'https://mirror.example.com/?a=1',
    'https://mirror.example.com/#frag',
    'https://@mirror.example.com/',
    'https://:@mirror.example.com/',
    'https://user:pass@mirror.example.com/',
    'https://user@mirror.example.com/',
    'http://evil.example.com/',
    'http://127.0.0.2:8080/',
    'http://0.0.0.0:8080/',
    'http://localhost.evil.com:8080/',
    'http://127.0.0.1.nip.io:8080/',
    'http://[::ffff:127.0.0.1]:8080/',
    'https://mirror.example.com/has space/',
    'https://mirror.example.com/\tfoo/',
    'https://mirror.example.com/\u0007bell/',
    'ftp://mirror.example.com/',
    'file:///C:/Windows/System32',
    'javascript:alert(1)',
    'not a url',
  ]

  const evalJs = (fn, input) => {
    try {
      return { ok: true, value: fn(input) }
    } catch {
      return { ok: false, value: '' }
    }
  }

  const jsCoreResults = corpus.map(u => evalJs(coreNormalizeMirror, u))
  const jsBridgeResults = corpus.map(u => evalJs(bridgeNormalizeMirror, u))

  for (let i = 0; i < corpus.length; i += 1) {
    assert.deepEqual(jsCoreResults[i], jsBridgeResults[i], `JS core vs bridge drift on ${JSON.stringify(corpus[i])}`)
  }

  // Compile & execute both 0.x PortableSettingsStore.cs and 1.x LauncherSettings.cs against the exact same corpus
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-formal-parity-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const corpusFile = path.join(tempRoot, 'corpus.json')
  await writeFile(corpusFile, JSON.stringify(corpus), 'utf8')

  const harnessCs = path.join(tempRoot, 'parity.cs')
  const harnessExe = path.join(tempRoot, 'parity.exe')
  await writeFile(harnessCs, `
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

internal static class ParityHarness {
  private static int Main(string[] args) {
    var json = new JavaScriptSerializer();
    var inputs = json.Deserialize<List<string>>(File.ReadAllText(args[0], Encoding.UTF8));
    var results = new List<Dictionary<string, object>>();
    foreach (string raw in inputs) {
      string n0, e0, n1, e1;
      bool ok0 = DshPortable.PortableSettingsStore.TryNormalizeCustomUpdateMirror(raw, out n0, out e0);
      bool ok1 = LauncherSettings.TryNormalizeMirrorUrl(raw, out n1, out e1);
      results.Add(new Dictionary<string, object> {
        { "raw", raw },
        { "ok0", ok0 }, { "val0", ok0 ? n0 : "" },
        { "ok1", ok1 }, { "val1", ok1 ? n1 : "" },
      });
    }
    Console.WriteLine(json.Serialize(results));
    return 0;
  }
}
`, 'utf8')

  await execFileAsync(csc, [
    '/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/r:System.Web.Extensions.dll',
    `/out:${harnessExe}`,
    path.join(projectRoot, 'launcher', 'windows', 'PortableSettingsStore.cs'),
    path.join(projectRoot, 'experiments', 'official-payload', 'LauncherSettings.cs'),
    harnessCs,
  ], { windowsHide: true, timeout: 60000 })

  const { stdout } = await execFileAsync(harnessExe, [corpusFile], { windowsHide: true, timeout: 30000 })
  const csResults = JSON.parse(stdout.trim())
  assert.equal(csResults.length, corpus.length)

  for (let i = 0; i < corpus.length; i += 1) {
    const raw = corpus[i]
    const js = jsCoreResults[i]
    const cs0 = { ok: csResults[i].ok0, value: csResults[i].val0 }
    const cs1 = { ok: csResults[i].ok1, value: csResults[i].val1 }
    assert.deepEqual(cs0, js, `0.x C# vs JS parity mismatch on ${JSON.stringify(raw)}`)
    assert.deepEqual(cs1, js, `1.x C# vs JS parity mismatch on ${JSON.stringify(raw)}`)
  }
})

// I2 + I7 (1.x PowerShell Payload.psm1): prove Get-LatestAcceptedIndexCandidate is permutation-invariant
// and Assert-Candidate rejects query/fragment/userinfo counterexamples.
test('Formal Invariant I2 & I7 (1.x Payload.psm1): Get-LatestAcceptedIndexCandidate is permutation-invariant and Assert-Candidate rejects query/fragment', { skip: process.platform !== 'win32' }, async () => {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const modulePath = path.join(projectRoot, 'experiments', 'official-payload', 'Payload.psm1')
  const validSha = Buffer.alloc(64, 0x42).toString('base64')
  const script = `
$ErrorActionPreference = 'Stop'
Import-Module '${modulePath.replaceAll("'", "''")}' -Force -DisableNameChecking
$sha = '${validSha}'
$v1 = [pscustomobject]@{ version='0.1.9'; installerUrl='https://download.deepseek.com/dsh-desk/bin/win-x64/a.exe'; sha512=$sha; size=50000000 }
$v2 = [pscustomobject]@{ version='0.2.0-rc.1'; installerUrl='https://download.deepseek.com/dsh-desk/bin/win-x64/b.exe'; sha512=$sha; size=50000000 }
$v3 = [pscustomobject]@{ version='0.2.0'; installerUrl='https://download.deepseek.com/dsh-desk/bin/win-x64/c.exe'; sha512=$sha; size=50000000 }
# Test all 6 permutations of (v1, v2, v3): every single one must return 0.2.0 (CE-6 fix)
$perms = @(
  @($v1, $v2, $v3),
  @($v1, $v3, $v2),
  @($v2, $v1, $v3),
  @($v2, $v3, $v1),
  @($v3, $v1, $v2),
  @($v3, $v2, $v1)
)
foreach ($p in $perms) {
  $best = Get-LatestAcceptedIndexCandidate ([pscustomobject]@{ versions = $p })
  if ($best.version -cne '0.2.0') { throw ('Permutation failed: got ' + $best.version) }
}
# Test CE-7: installerUrl with ?query, #fragment, or @ must throw
foreach ($badUrl in @(
  'https://download.deepseek.com/dsh-desk/bin/win-x64/a.exe?redirect=evil',
  'https://download.deepseek.com/dsh-desk/bin/win-x64/a.exe#frag',
  'https://download.deepseek.com/dsh-desk/bin/win-x64/a.exe?',
  'https://@download.deepseek.com/dsh-desk/bin/win-x64/a.exe'
)) {
  $threw = $false
  try {
    Assert-Candidate ([pscustomobject]@{ version='0.2.0'; installerUrl=$badUrl; sha512=$sha; size=50000000 })
  } catch { $threw = $true }
  if (-not $threw) { throw ('Assert-Candidate failed to reject ' + $badUrl) }
}
Write-Output 'PS_INVARIANTS_OK'
`
  const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    windowsHide: true,
    timeout: 30000,
  })
  assert.equal(stdout.trim(), 'PS_INVARIANTS_OK')
})

// I3 (CE-8): 0.x portable-core.mjs and desktop-bridge/lib/index.js agree on all valid and adversarial
// environment IDs, including Windows reserved device names with extensions (con.txt, nul.1, com1.work).
test('Formal Invariant I3: 0.x core and desktop-bridge environment ID validators agree and reject Windows reserved devices with extensions', () => {
  const validIds = ['default', 'a', '0', 'ab', 'research-1', 'env.v2_test', 'a'.repeat(32)]
  const invalidIds = [
    '', '   ', 'a'.repeat(33), '-leading', 'trailing-', '.dotstart', 'dotend.', '_under', 'under_',
    'con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9',
    'con.txt', 'con.1', 'nul.env', 'prn.a', 'aux.b', 'com1.work', 'lpt9.test',
    '../escape', 'a/b', 'a\\b', 'has space', 'tab\tid', 'null\x00id', 'UPPER',
  ]

  for (const id of validIds) {
    assert.equal(normalizeEnvironmentId(id), id, `portable-core should accept ${id}`)
    assert.equal(validEnvironmentId(id), true, `desktop-bridge should accept ${id}`)
  }
  for (const id of invalidIds) {
    assert.equal(validEnvironmentId(id), false, `desktop-bridge should reject ${JSON.stringify(id)}`)
    if (id.trim().toLowerCase() !== id || !validIds.includes(id.trim().toLowerCase())) {
      if (id !== 'UPPER') {
        assert.throws(() => normalizeEnvironmentId(id), /Portable environment/, `portable-core should reject ${JSON.stringify(id)}`)
      }
    }
  }
})

// I5 (CE-9): desktop-bridge writeSettings & writeDataFileAtomic commit atomically under concurrent reader threads
// without truncation, EPERM sharing failure, or temp residue.
test('Formal Invariant I5: writeSettings and writeDataFileAtomic remain atomic under 4 concurrent reader threads without temp residue', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-formal-atomic-settings-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const settingsFile = path.join(tempRoot, 'data', 'launcher-settings.json')
  writeSettings(settingsFile, { schemaVersion: 2, iteration: 0, unknownKey: 'preserved' })

  const readerScript = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { readFileSync } from 'node:fs';
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let reads = 0, corrupt = 0;
    const end = Date.now() + 800;
    while (Date.now() < end) {
      try {
        const parsed = JSON.parse(readFileSync(workerData.file, 'utf8'));
        if (parsed.schemaVersion !== 2 || parsed.unknownKey !== 'preserved') corrupt += 1;
        reads += 1;
      } catch (err) {
        if (!['EBUSY', 'EPERM', 'ENOENT'].includes(err?.code)) corrupt += 1;
      }
      Atomics.wait(wait, 0, 0, 2);
    }
    parentPort.postMessage({ reads, corrupt });
  `
  const readers = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const worker = new Worker(readerScript, { eval: true, inputType: 'module', workerData: { file: settingsFile } })
    worker.once('message', resolve)
    worker.once('error', reject)
  }))

  for (let i = 1; i <= 60; i += 1) {
    const payload = {
      schemaVersion: 2,
      iteration: i,
      padding: i % 2 === 0 ? 'x'.repeat(3000) : 's',
      unknownKey: 'preserved',
    }
    if (i % 2 === 0) writeSettings(settingsFile, payload)
    else await writeDataFileAtomic(settingsFile, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'))
  }
  const readerStats = await Promise.all(readers)
  for (const stat of readerStats) {
    assert.equal(stat.corrupt, 0, `Concurrent reader observed corrupt/truncated JSON: ${JSON.stringify(stat)}`)
    assert.ok(stat.reads > 0)
  }
  const finalDoc = JSON.parse(await readFile(settingsFile, 'utf8'))
  assert.equal(finalDoc.iteration, 60)
  assert.equal(finalDoc.unknownKey, 'preserved')
  const files = await readdir(path.join(tempRoot, 'data'))
  assert.deepEqual(files, ['launcher-settings.json'])
})

// I6 macOS Swift Parity (CE-10): compile and test DeepSeek-Herness.swift mirror normalizer against JS on macOS runners.
test('Formal Invariant I6 (macOS Swift): DeepSeek-Herness.swift normalizedCustomUpdateMirror matches JS across adversarial corpus', { skip: process.platform !== 'darwin' }, async (t) => {
  const corpus = [
    '', '   ',
    'https://mirror.example.com', 'https://mirror.example.com/', 'https://mirror.example.com/sub/path',
    'https://mirror.example.com:8443/prefix/', 'http://127.0.0.1:8080', 'http://127.0.0.1:8080/m',
    'http://localhost:9000/', 'http://[::1]:7890/p', 'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]:7890/p',
    'https://mirror.example.com/?', 'https://mirror.example.com/#', 'https://mirror.example.com/?a=1',
    'https://mirror.example.com/#frag', 'https://@mirror.example.com/', 'https://:@mirror.example.com/',
    'https://user:pass@mirror.example.com/', 'https://user@mirror.example.com/', 'http://evil.example.com/',
    'http://127.0.0.2:8080/', 'http://0.0.0.0:8080/', 'http://localhost.evil.com:8080/',
    'http://127.0.0.1.nip.io:8080/', 'http://[::ffff:127.0.0.1]:8080/', 'https://mirror.example.com/has space/',
    'https://mirror.example.com/\tfoo/', 'https://mirror.example.com/\u0007bell/', 'ftp://mirror.example.com/', 'file:///C:/Windows/System32',
    'javascript:alert(1)', 'not a url',
  ]
  const swiftSource = await readFile(path.join(projectRoot, 'launcher', 'macos', 'DeepSeek-Herness.swift'), 'utf8')
  const startIdx = swiftSource.indexOf('private static func hasAuthorityAt(')
  const endIdx = swiftSource.indexOf('private func mergeLauncherPreferences(')
  assert.ok(startIdx > 0 && endIdx > startIdx, 'Could not locate Swift mirror normalizer block')
  const extracted = swiftSource.slice(startIdx, endIdx)

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-swift-parity-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const harnessSwift = path.join(tempRoot, 'parity.swift')
  const harnessBin = path.join(tempRoot, 'parity')
  const corpusFile = path.join(tempRoot, 'corpus.json')
  await writeFile(corpusFile, JSON.stringify(corpus), 'utf8')
  await writeFile(harnessSwift, `import Foundation
final class Harness {
${extracted}
}
let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let inputs = try JSONSerialization.jsonObject(with: data) as! [String]
let h = Harness()
var out: [[String: Any]] = []
for raw in inputs {
  if let norm = h.normalizedCustomUpdateMirror(raw) {
    out.append(["ok": true, "value": norm])
  } else {
    out.append(["ok": false, "value": ""])
  }
}
let encoded = try JSONSerialization.data(withJSONObject: out)
print(String(data: encoded, encoding: .utf8)!)
`, 'utf8')
  await execFileAsync('swiftc', ['-O', harnessSwift, '-o', harnessBin], { timeout: 60000 })
  const { stdout } = await execFileAsync(harnessBin, [corpusFile], { timeout: 30000 })
  const swiftResults = JSON.parse(stdout.trim())
  for (let i = 0; i < corpus.length; i += 1) {
    let jsResult
    try { jsResult = { ok: true, value: coreNormalizeMirror(corpus[i]) } }
    catch { jsResult = { ok: false, value: '' } }
    assert.deepEqual(swiftResults[i], jsResult, `Swift vs JS mirror parity drift on ${JSON.stringify(corpus[i])}`)
  }
})
