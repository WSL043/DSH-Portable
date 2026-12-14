# Formal Implicit Invariants, Proofs, and Counterexample Ledger (`0.x` & `1.x`)

This document enumerates the **implicit safety, consistency, and security invariants** governing `DSH-Portable` (`0.x` and `1.x`), presents proof arguments or finite-state model-checking verification (implemented in [`tests/formal-invariants.test.mjs`](../tests/formal-invariants.test.mjs)), and records **14 real counterexamples** uncovered in production code and eliminated across `0.x` and `1.x`.

---

## Real Counterexamples Found & Fixed

| # | Scope | Violated Invariant | Concrete Counterexample | Root Cause & Fix |
|---|---|---|---|---|
| **CE-1** | `0.x` `desktop-bridge/lib/index.js:28` | **I6 (Loopback Origin Parity)** | `Origin: http://[::1]:3000` with `Host: [::1]:3000` rejected with `403 untrusted origin` | WHATWG `new URL('http://[::1]:3000').hostname` returns `'[::1]'`, but `sameOrigin` checked `'::1'`. Fixed to check `['127.0.0.1', 'localhost', '::1', '[::1]']`. |
| **CE-2** | `0.x` `launcher/update-mirrors.mjs:37`, `desktop-bridge/lib/index.js:56`, `PortableSettingsStore.cs:83`, `1.x` `LauncherSettings.cs:79` | **I6 (Cross-Language Mirror URL Parity & No Query/Fragment/Userinfo)** | `https://mirror.example.com/?`, `https://mirror.example.com/#`, `https://@mirror.example.com/`, `https://:@mirror.example.com/` | WHATWG `URL.search` and `URL.hash` are `""` for bare `?`/`#`, so JS accepted them and produced corrupted URLs `https://mirror.example.com/?/` and `https://mirror.example.com/#/` while C# rejected them! Fixed all 4 implementations (JS + `0.x` C# + `1.x` C#) to reject raw `?`, `#`, and authority `@`. |
| **CE-3** | `0.x` `launcher/windows/DSH-Bootstrap.Mirrors.cs:204` | **I6 (Mirror Asset Scoping)** | `https://github.com/WSL043/DSH-Portable-EVIL/releases/download/v1/a.zip` passed `StartsWith("https://github.com/WSL043/DSH-Portable")` in `DownloadFileAsync` | Duplicated prefix check bypassed `UpdateMirrors.IsMirrorableReleaseAsset`. Replaced with `UpdateMirrors.CustomOrEnvRoutesFor(url, customMirror)`. |
| **CE-4** | `0.x` `desktop-bridge/lib/index.js:386` | **I5 (Unified `baseStateRoot` Across Named Environments)** | Under named environment `environments/<id>`, `/dsh-portable/plugin-cache-clean` ignored `baseStateRoot` and fell back to `stateRoot` when `DSH_PORTABLE_BASE_STATE_ROOT` was unset | Passed local resolved `baseStateRoot` (matching `/dsh-portable/storage-clean`). |
| **CE-5** | `0.x` `launcher/update-core.mjs:73` | **I2 (Semver Distinctness / Strict Weak Ordering)** | `comparePortableVersions('1.0.0-9007199254740992', '1.0.0-9007199254740993') === 0` | `Number()` collapsed distinct >53-bit numeric identifiers. Upgraded `compareIdentifier` and core parts to `BigInt` for >15 digits (matching `1.x` `BigInteger`). |
| **CE-6** | `1.x` `experiments/official-payload/Payload.psm1:123` | **I2 (Latest Accepted Candidate Maximality)** | Unsorted accepted index `[ { version: "0.2.0" }, { version: "0.1.9" } ]` returned `"0.1.9"` | `Get-LatestAcceptedIndexCandidate` blindly returned `$Index.versions[-1]`. Fixed to select maximum via `Compare-OfficialVersion`. |
| **CE-7** | `1.x` `experiments/official-payload/feed.mjs:32` & `Payload.psm1:64` | **I7 (Official Installer Identity Strictness)** | `https://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe?redirect=evil#frag` accepted by both `fetchOfficialDesktopCandidate` and `Assert-Candidate` | Neither checked `search`/`hash` (`Query`/`Fragment`) or raw `?`/`#`/`@`. Fixed both to reject query/fragment/authority-`@`. |
| **CE-8** | `0.x` `launcher/portable-core.mjs:14` & `desktop-bridge/lib/index.js:152` | **I3 (Windows Reserved Device Names with Extensions)** | `normalizeEnvironmentId('con.1')` and `validEnvironmentId('nul.env')` accepted in `0.x` | Regex anchored `$` instead of `(?:\.|$)`, allowing Win32 device-alias paths `environments\con.1`. Unified `0.x` and `1.x` on `/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i`. |
| **CE-9** | `0.x` `desktop-bridge/lib/index.js:97` & `launcher/linux/src/main.rs:885` | **I5 (Atomic Settings Persistence)** | Concurrent settings reads/writes collided on `${pid}.tmp` or observed 0-byte truncated `launcher-settings.json` via `copyFileSync` / `fs::write` | Replaced `copyFileSync` and raw `fs::write` with unique exclusive temp files (`wx` / `create_new`, `fsync` / `sync_all`) + atomic `rename`, serialized per-process in Rust via `SETTINGS_WRITE_LOCK`. |
| **CE-10** | `0.x` Linux `launcher/linux/src/main.rs:284` & macOS `launcher/macos/DeepSeek-Herness.swift:762` | **I6 (6-Way Cross-Platform Mirror URL Parity)** | `https://@mirror.example.com/` accepted on Linux & macOS; `https://mirror.example.com/?` normalized to `"https://mirror.example.com/?/"` on macOS | Rust `Url::parse` and Swift `URLComponents` report empty user/query for bare `@`/`?`. Unified all 6 implementations (2× JS, 2× C#, Rust, Swift) and added `cargo test` + `swiftc` CI parity checks. |
| **CE-11** | `0.x` macOS `launcher/macos/DeepSeek-Herness.swift:1009` | **Process Supervision Liveness (No Pipe Deadlock)** | Child CLI emitting >64 KiB on `stderr` deadlocked `runCLI` waiting for `stdout` EOF | Drained `stderr` concurrently on `DispatchQueue.global` via `DispatchGroup` before `waitUntilExit()`, and merged `127.0.0.1,localhost,::1` into `no_proxy`/`NO_PROXY`. |
| **CE-12** | `1.x` `experiments/official-payload/import-native-data.mjs:35` | **I5 & I6 (`0.x -> 1.x` Migration Trust Boundary)** | `migrateZeroXLauncherSettings({ customUpdateMirror: 'http://evil.example/' })` wrote unvalidated HTTP mirror into `1.x` `launcher-settings.json` | Validated/normalized `customUpdateMirror` via `normalizeCustomUpdateMirror`, archived rejected raw mirrors into `legacy-0x-settings.json`, and committed via `writeDataFileAtomic`. |
| **CE-13** | `0.x` Linux `launcher/linux/src/main.rs:148` (`ShellSettings` `serde` alias collision) | **I5 (Settings Preservation Across Native & Bridge Writers)** | Whenever `save_launcher_preferences` or `desktop-bridge` wrote both `"productUpdateCheckEnabled"` and `"updateCheckEnabled"`, `serde_json::from_str::<ShellSettings>` failed with `duplicate field productUpdateCheckEnabled`, falling back to `ShellSettings::default()` and wiping all custom settings (`customUpdateMirror`, `keepCacheInPortableFolder`, `closeBehavior`) on the next `write_shell_settings` | Replaced `serde` `alias + flatten` deserialization with explicit `Value::Object` parsing and atomic read-merge-write in `read_shell_settings` / `write_shell_settings` (caught by the new `cargo test` suite on Linux CI). |
| **CE-14** | `0.x` Linux `save_launcher_preferences`, macOS `DeepSeek-Herness.swift` & `1.x` `LauncherSettings.cs` | **I5 & I6 (Cross-Thread Settings Serialization, Type Validation & Control-Char Parity)** | (a) macOS `installUpdateAtNextLaunch = false` (background thread) raced unlocked with `mergeLauncherPreferences` (main thread) and both Linux/macOS accepted untyped JSON values for boolean/`closeBehavior` preferences; (b) `1.x` `LauncherSettings.cs` opened `launcher-settings.json` without `FileShare.ReadWrite | FileShare.Delete` or `File.Replace` retry; (c) JS & C# mirror normalizers accepted ASCII C0/DEL control bytes (`\x07`) that Rust & Swift rejected | Added `NSLock` + typed validation in Swift and Rust, shared-read + bounded `File.Replace` retry in `1.x` `LauncherSettings.cs`, and unified `/[\s\x00-\x1f\x7f]/` rejection across all 6 implementations. |

---

## Formal Invariants (`I1`–`I8`)

### I1 — Crash-Recovery Atomicity (`0.x` Update Journal & `1.x` Transition State Machine)
- **Statement**: For every reachable crash state $s \in \mathcal{S}_{\text{crash}}$ across phases `extracting -> prepared -> switching -> verifying -> committed`, running recovery (`recover(s)`) terminates in a valid quiescent state $s' \in \mathcal{S}_{\text{valid}}$ where:
  1. Exactly one runnable version $v \in \{v_{\text{old}}, v_{\text{new}}\}$ is active (`current.json` points to an intact payload).
  2. No partial staging or orphaned transition lock blocks subsequent launches.
  3. User data (`data/`, `workspace/`, `environments/`) is never deleted or rolled back.
- **Verification**: Exhaustive BFS over the finite transition graph in `tests/formal-invariants.test.mjs` proves all reachable crash states recover cleanly to $\mathcal{S}_{\text{valid}}$ with zero deadlocks or unrecoverable states.

### I2 — Semver Strict Weak Ordering (`0.x` & `1.x`)
- **Statement**: `comparePortableVersions` (`0.x`) and `Compare-OfficialVersion` (`1.x`) define a strict weak ordering $(\mathcal{V}, \prec)$:
  - Irreflexivity / Reflexivity: $\text{cmp}(a, a) = 0$.
  - Antisymmetry: $\text{cmp}(a, b) = -\text{cmp}(b, a)$.
  - Transitivity: $\text{cmp}(a, b) \le 0 \land \text{cmp}(b, c) \le 0 \implies \text{cmp}(a, c) \le 0$.
  - Prerelease precedence: $x\text{-pre} \prec x$.
  - Arbitrary-precision numeric identifiers: distinct integers $m < n$ always satisfy $\text{cmp}(m, n) = -1$ even for $m, n > 2^{53}-1$.
  - `Get-LatestAcceptedIndexCandidate(L)` returns $v^* \in L$ such that $\forall v \in L, \text{cmp}(v^*, v) \ge 0$ regardless of permutation of $L$.

### I3 — Path Containment, Reparse-Point Safety & Windows Reserved Names
- **Statement**:
  1. Every environment ID `id` accepted by `desktop-bridge/lib/index.js` (`0.x`) and `LauncherSettings.cs` (`1.x`) satisfies `id` contains no path separators, no `..`, no control characters, and is not a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), guaranteeing `path.resolve(baseRoot, 'environments', id)` is strictly contained within `path.resolve(baseRoot, 'environments')`.
  2. `1.x` `Assert-ArchiveEntryPath` rejects rooted paths, drive letters, colons (ADS), `..` traversal, and trailing dots/spaces (Windows silent path truncation).

### I4 — Cache Coherency & Bounded Memory (`0.x` Market Index & Startup Source Cache)
- **Statement**:
  1. `installOfficialPluginMarketDiagnostics` in-memory cache is strictly stat-coherent (`mtimeMs` + `size`) with the backing disk cache file; external deletion or modification immediately invalidates the in-memory entry.
  2. Memory footprint is bounded (`<= 8` market index entries; startup source cache clears 100% of maps on `finish()`).

### I5 — Settings Atomic Read-Merge-Write Preservation (`0.x` & `1.x`)
- **Statement**: For any existing settings document $S$ containing arbitrary unknown keys $K_{\text{ext}}$, updating a subset of keys $K_{\text{upd}}$ disjoint from $K_{\text{ext}}$ yields $S'$ such that $\forall k \in K_{\text{ext}}, S'[k] = S[k]$, and `baseStateRoot` is invariant across all named environments (`environments/<id>` -> `<baseStateRoot>`).

### I6 — Cross-Language Mirror URL Trust Boundary Parity
- **Statement**: Across an exhaustive adversarial corpus $\mathcal{U}$ (valid HTTPS, loopback IPv4/IPv6 HTTP, non-loopback HTTP, shorthand/hex/mapped IPv6, userinfo, empty `@`, bare `?`/`#`, whitespace, control characters, non-HTTP schemes), all six implementations:
  1. `0.x` JS `launcher/update-mirrors.mjs`
  2. `0.x` JS `desktop-bridge/lib/index.js`
  3. `0.x` C# `launcher/windows/PortableSettingsStore.cs`
  4. `1.x` C# `experiments/official-payload/LauncherSettings.cs`
  5. `0.x` Rust `launcher/linux/src/main.rs`
  6. `0.x` Swift `launcher/macos/DeepSeek-Herness.swift`
  produce **identical accept/reject decisions and identical canonical output strings**.

### I7 — `1.x` Byte-Boundary & Official Installer Identity Invariant
- **Statement**: In `1.x`, `DeepSeek Harness.exe` and `resources/app.asar` are never modified (`allowedModifiedFiles = ["resources/app-update.yml"]`), and both `feed.mjs` and `Payload.psm1` reject any installer URL outside `https://download.deepseek.com/dsh-desk/bin/win-x64/` or carrying credentials, queries, or fragments.

### I8 — Startup Source Cache Immutability Boundary (`0.x`)
- **Statement**: `startSourceCache` only indexes entries under `app/node_modules/` originating from the SHA-256-verified capsule or pack; mutable files under `data/dsh-home/profiles/` or outside `app/node_modules/` are never served from memory, and `finish()` unconditionally restores normal disk loading.
