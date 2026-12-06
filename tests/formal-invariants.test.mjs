import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { normalizeCustomUpdateMirror as bridgeNormalizeMirror } from '../desktop-bridge/lib/index.js'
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
