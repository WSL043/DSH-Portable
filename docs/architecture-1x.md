# DSH-Portable `1.x` Architecture Design & Evolution Plan

> **Status**: Architecture Baseline & Evolution Specification (2026-12-06)  
> **Scope**: `WSL043/DSH-Portable` — Transition from `0.x` Native-Shell + Patched-Node-Runtime (`v0.9.17`, Contract 4) to `1.x` Byte-Preserving Official Electron Portable Supervisor  
> **Related Docs**: [Pure Portable Architecture](pure-portable-architecture.md) · [Pure Portable Operations](pure-portable-operations.md) · [Long-Term Architecture](portable-long-term-architecture.md) · [1.0.0 Delivery Plan](release-1.0.0-plan.md) · [Official Desktop Readiness](official-desktop-readiness.md) · [Maintenance Roadmap](maintenance-roadmap.md)

---

## 1. Hard Invariant & Design Principles

### 1.1 The Byte-Boundary Hard Invariant (`AGENTS.md`)

> **`1.x 保持官方桌面包原字节边界` — Official upstream Electron executable and `resources/app.asar` MUST remain byte-for-byte untouched.**

Derived directly from `AGENTS.md`, `docs/pure-portable-architecture.md`, and the reference prototype in [`experiments/official-payload/`](../experiments/official-payload/README.md):

1. **Zero Binary or ASAR Mutation**: Official `DeepSeek Harness.exe` (Windows), `DeepSeek Harness.app` binary/frameworks (macOS), Electron runtime binaries, and `resources/app.asar` are verified against upstream SHA-512/SHA-256 and publisher Authenticode/codesign signatures **before** and **after** extraction (`experiments/official-payload/Payload.psm1`: `Assert-Installer`, `Expand-OfficialPayload`, `Get-AsarVersion`, `Assert-ReceiptedPayload`).
2. **Only External Launch Context & `resources/app-update.yml` Redirection Permitted**:
   - Process isolation is achieved externally via CLI arguments (`--user-data-dir`) and environment variables (`DSH_HOME`, `DSH_AGENTS_HOME`, `NARB_NATIVE_CACHE_DIR`), as demonstrated in `experiments/official-payload/Launcher.cs:StartOfficialProcess()`.
   - The **sole** permitted file difference inside `app/<version>/` is `resources/app-update.yml` rewritten by `Rewrite-AppUpdateYml()` (`Payload.psm1:353-374`) to point `provider: generic` at Portable's qualified update channel (`updaterCacheDirName` isolated, `publisherName` stripped so `electron-updater` delegates verification to Portable's external update engine).
3. **Zero `0.x` Patch & Bridge Surface in `1.x`**:
   - **Zero `scripts/patch-*.mjs`**: All 11 `0.x` upstream source/bundle patch scripts (`patch-account-login.mjs`, `patch-client-module-startup.mjs`, `patch-historical-descriptor.mjs`, `patch-loopback-connection.mjs`, `patch-native-boot-handoff.mjs`, `patch-native-settings-command.mjs`, `patch-permission-localization.mjs`, `patch-portable-hero-context.mjs`, `patch-session-export-ui.mjs`, `patch-theme-bootstrap.mjs`, `patch-windows-subprocess-hide.mjs`) are retired.
   - **Zero `app/vendor/*` forks**: `app/vendor/dsh-portable-plugin-market/` is retired; plugin installation, enable/disable, uninstall, and Discover/market UX stay inside upstream Desktop.
   - **Zero `desktop-bridge` injection inside official payloads**: `@wsl043/dsh-portable-desktop-bridge` (`desktop-bridge/lib/client.js`, `desktop-bridge/lib/index.js`) is never injected into `app.asar` or Cordis config (`desktop-bridge/cordis.patch.yml`, `cordis.desktop-only.patch.yml`).

### 1.2 Core Engineering Principles

- **Single Writer per Environment**: Each portable root or named environment owns one activation lock (`activation.lock`) and one update lock (`update.lock`); official self-updates and Portable maintenance never race.
- **No Unbounded Trust Without Receipts**: Every installed payload directory `app/<version>/` carries a cryptographic full-tree ownership receipt (`launcher/receipts/<version>.json`, `payloadTreeSha256` from `Get-PortablePayloadTreeHash`). Unknown, user-modified, or reparse-point-redirected trees (`Assert-PlainPath`) are never overwritten or deleted.
- **Fail Closed, Recover Deterministically**: Interrupted installs, updates, repairs, or rollbacks persist bounded `transition` state in `update-status.json` and resume/recover safely on next launch without corrupting `data/`.
- **Thin Supervisor, Upstream Product**: Portable owns lifecycle, portability, mirrors, environment isolation, offline install/repair/rollback, and upgrade qualification; DeepSeek owns chat, agents, MCP, plugins, and renderer UI.

---

## 2. Grounded `0.x` Audit & Structural Ceilings

Auditing `WSL043/DSH-Portable` at `v0.9.17` (`main` baseline `2cf90d10597f54938ab63a80575ecea6e69a9967`) and recent user issues (`#285`, `#284`, `#274`, `#281`, `#278`, `#273`, `#271`) shows that `0.x` pain points stem from **structural coupling** rather than isolated bugs. Even after targeted `0.x` fixes under Contract 4 (`config/shell-contract.json`), `0.x` hits five hard architectural ceilings:

### 2.1 Settings & UI Coupling (`#285` Sub-items 1a & 2)
- **Root Cause in `0.x`**: Portable settings live in `launcher-settings.json`, yet UI controls were split between native tray/window menus (`launcher/windows/LauncherWindow.Data.cs`, 875 lines) and injected web UI inside `desktop-bridge/lib/client.js` (2828 lines) + `desktop-bridge/lib/index.js` (458 lines).
  - In `v0.9.17`, `LauncherWindow.Data.cs:SaveLauncherSettings()` hand-serialized only 7 legacy fields, overwriting bridge-saved keys (`keepCacheInPortableFolder`, `customUpdateMirror`, `preferredCore`, `coreRestore`) whenever `dsh-portable/preferences` fired.
  - Worse, because `@wsl043/dsh-portable-desktop-bridge` is bundled *inside* each immutable `DSH-App.dshpack` core capsule (`scripts/stage-local-integrations.mjs`), switching back to or upgrading an older capsule like `0.2.2-rc.5` (built `2026-11-22`) replaces `app/node_modules/@wsl043/dsh-portable-desktop-bridge` and makes Portable UI switches disappear ("UI/capsule skew") unless the shell injects a Contract-4-safe WebView2 DOM overlay.
- **Why `1.x` Eliminates the Class**: Moving Portable preferences (`keepCacheInPortableFolder`—always on for portable data in `1.x`—custom mirrors, update channel, close behavior, environment selection) out of the app DOM and into the native **Supervisor GUI/Tray + Settings Store** ends DOM/bridge skew forever.

### 2.2 Split Browser Cache & `C:\` Leakage (`#285` Sub-item 1b)
- **Root Cause in `0.x`**: `0.x` embeds WebView2/WKWebView/WebKitGTK in a custom native host *and* runs a separate Node backend (`portable-host.mjs`). Ensuring zero `%LOCALAPPDATA%\DSH-Portable` leakage required keeping five layers in lockstep:
  1. `LauncherWindow.WebView.cs` (`ResolvePortableDataRoot()`, `IsPortableFolderCacheEnabled()`, `RunBundledWebViewRuntimeAsync()`),
  2. `launcher/webview-cache.mjs` & `launcher/webview-runtime.mjs` (fixed runtime cache `webview2-cache/managed-v1`),
  3. `launcher/portable-core.mjs` (`portableFolderCacheEnabled`), `launcher/runtime-capsule.mjs` (`resolveControlRuntimeRoot()`), `launcher/host-maintenance.mjs`,
  4. `launcher/windows/DSH-Bootstrap.cs` (2560 lines, `ResolvePortableWebViewDataRoot()`),
  5. `launcher/storage-maintenance.mjs` (scoped GC of `<instanceId>/<locationKey>` under `%LOCALAPPDATA%\DSH-Portable\webview2`).
  Missing a single env var (`DSH_PORTABLE_BASE_STATE_ROOT` or `DSH_PORTABLE_DATA_ROOT`) in any spawn path silently leaked ~700 MB onto `C:\`.
- **Why `1.x` Eliminates the Class**: Electron exposes a single authoritative browser/process boundary (`--user-data-dir=<envDataRoot>/electron` + `NARB_NATIVE_CACHE_DIR=<envDataRoot>/cache/native-addons`), passed once by the Supervisor at process spawn (`Launcher.cs:StartOfficialProcess`). There is no separate WebView2 fixed-runtime cache or Bootstrap WebView2 cache to split.

### 2.3 Monolith Duplication & Mirror Propagation (`#284` & Monolith Footprint)
- **Root Cause in `0.x`**: Path layout, URL validation, and mirror logic were duplicated across five large files:
  - `launcher/windows/DSH-Bootstrap.cs` (2560 lines)
  - `desktop-bridge/lib/client.js` (2828 lines)
  - `launcher/update-core.mjs` (1443 lines)
  - `launcher/portable-core.mjs` (1408 lines)
  - `launcher/portable-cli.mjs` (1152 lines)
  As `#284` proved, `customUpdateMirror` failed because `InvokePortableCli()` omitted `DSH_PORTABLE_UPDATE_MIRRORS`, `launcher/update-mirrors.mjs` dropped `DEFAULT_UPDATE_MIRRORS` when custom mirrors were set, `update-core.mjs:withMirrorRoutes()` defaulted `preferMirrors: false` for every caller, and `DSH-Bootstrap.cs` used a regex fallback instead of canonical settings parsing.
- **Why `1.x` Eliminates the Class**: One **Settings & Mirror Engine** feeds one native download/update path without Node/C#/DOM multi-hop translation.

### 2.4 Coupled `nodeVersion` & ~20s Node ESM Cold Startup (`#284` Sub-item 3 & `#274`)
- **Root Cause in `0.x`**:
  - `0.x` ships a standalone Node runtime (`upstream.lock.json`: `node.version = "24.22.3"`) coupled via `requiredNodeVersion` to `DSH-App.dshpack` core capsules (`runtime-capsule.mjs`, `update-core.mjs`). Updating Node independently risks core incompatibility, while keeping an older Node delays security patches.
  - Every cold launch executes a Node ESM bootstrap (`launcher/portable-host.mjs` -> `official-dsh-import`, `launcher/startup-source-cache.mjs`) across loose `node_modules` and `dsh-home/profiles/<profile>/node_modules`, causing ~34 s cold startup (~20 s inside `official-dsh-import` per `#274`).
- **Why `1.x` Eliminates the Class**: Official Electron bundles its own V8/Node runtime and pre-packaged `resources/app.asar` inside each qualified `app/<version>/` payload. Runtime version coupling disappears, and cold startup uses Electron's native binary + ASAR archive instead of a multi-step Node ESM capsule loader.

### 2.5 Plugin Market Coupling & 3-Platform Custom Wrapper Burden (`#285` Sub-item 3 & `launcher/{windows,macos,linux}`)
- **Root Cause in `0.x`**:
  - `0.x` mediates plugin discovery via `@wsl043/dsh-portable-plugin-market` / `@deepseek-ai/dsh-plugin-market` inside `portable-host.mjs` without Electron's network stack and with Cordis patch files (`desktop-bridge/cordis.patch.yml`, `cordis.desktop-only.patch.yml`). When `awesome-index.json` grew to `11,489,447` bytes (~11.49 MB, 13,431 plugins), upstream `@deepseek-ai/dsh-plugin-market@0.2.2-rc.5`'s hardcoded `fetchTimeoutMs: 15000` (`redirect: 'error'`) timed out for users (`#285`).
  - Maintaining feature-equivalent custom WebView/tray hosts across Windows (`launcher/windows/*.cs` across 20+ files), macOS (`launcher/macos/DeepSeek-Herness.swift`, 1042 lines), and Linux (`launcher/linux/src/main.rs`, 1432 lines) plus 11 `scripts/patch-*.mjs` scripts and `config/shell-contract.json` (Contract 4) multiplies regression risk on every upstream DSH change.
- **Why `1.x` Eliminates the Class**: Upstream Electron owns the renderer, tray/window behavior, and plugin marketplace directly; Portable's per-OS native Supervisor shrinks to a small, stable process/update/isolation host (~600–900 lines per OS, modeled on `experiments/official-payload/Launcher.cs`).

---

## 3. `0.x` vs `1.x` Architectural Comparison Matrix

| Dimension | `0.x` Architecture (`v0.9.17`, Contract 4) | `1.x` Target Architecture (`experiments/official-payload/` Evolution) |
|---|---|---|
| **Runtime Execution** | Standalone Node 24 (`upstream.lock.json`: `24.22.3`) running `portable-host.mjs` + native WebView host (`WebView2` / `WKWebView` / `Tauri+WebKitGTK`) | Untouched official Electron Desktop (`DeepSeek Harness.exe` / `.app` / Linux binary) + `resources/app.asar` with bundled V8/Node |
| **Upstream Mutation Surface** | 11 `scripts/patch-*.mjs` scripts + `app/vendor/dsh-portable-plugin-market` + `desktop-bridge/cordis*.patch.yml` + `config/shell-contract.json` Contract 4 | **Zero code/ASAR patches**; only external flags/env + `resources/app-update.yml` redirection (`provider: generic` -> Portable channel) |
| **Portable Settings & Mirrors** | Split across `LauncherWindow.Data.cs`, `DSH-Bootstrap.cs`, `desktop-bridge/lib/{client.js,index.js}`, `update-mirrors.mjs`, `launcher-settings.json` (`schemaVersion: 2` on disk; `dsh-portable/preferences` WebMessage `schemaVersion: 1`) | Native **Supervisor** Settings/Tray UI + single **Settings & Mirror Engine** reading/writing `<baseStateRoot>/data/launcher-settings.json` (`schemaVersion: 2`, retiring `dsh-portable/preferences` WebMessage) |
| **Cache & `userData` Isolation** | Multi-point: WebView2 `EBWebView` + `webview2-cache/managed-v1` + Bootstrap WebView2 + `DSH_HOME` + `runtime-cache`; prone to `%LOCALAPPDATA%` leaks if env vars omitted | Single-point at process launch: `--user-data-dir=<envDataRoot>/electron`, `DSH_HOME`, `DSH_AGENTS_HOME`, `NARB_NATIVE_CACHE_DIR` |
| **Update & Rollback Engine** | Dual path: Node `update-core.mjs` (`DSH-App.dshpack` core capsules + `DSH-FullUpdater.exe`) and `DSH-Bootstrap.cs` | Unified **PayloadStore + Supervisor** atomic stage-and-swap (`apply-update.ps1` / cross-platform equivalent), SHA-512 + publisher signature + full-tree receipt + 20 s health gate + single-hop rollback |
| **Offline & Repair Preservation** | `PreserveInstalledCoreOffline` in `update-core.mjs` & `DSH-Bootstrap.cs`; capsule `cores/` directory | Native offline `--installer-file` + `--index-file` (`accepted-index.json`), `--repair` (fixed `.repair-backup` slot), `--rollback`, `--recover` (`Shift` / `--maintenance`) |
| **Runtime / Node Coupling** | `upstream.lock.json` `nodeVersion` coupled to core capsule `requiredNodeVersion` | **Decoupled**: Electron & Node runtime travel together inside each qualified upstream payload |
| **Plugin & Market Ownership** | `0.x` bundles `@wsl043/dsh-portable-plugin-market` + `desktop-bridge` plugin hooks + profile seeding | **100% Upstream**: Zero pre-bundled plugins/market in Portable; official Desktop Plugin Manager owns install/enable/update/uninstall |
| **Cold Startup Profile** | ~20 s inside Node ESM `official-dsh-import` + loose profile `node_modules` resolution (`#274`) | Native Electron binary + pre-bundled ASAR (no `official-dsh-import` ESM capsule phase) |
| **Cross-Platform Wrapper Size** | Heavy WebView/tray/bridge hosts (`LauncherWindow.*.cs`, `DeepSeek-Herness.swift` 1042 L, `main.rs` 1432 L) | Thin native Supervisors (`Launcher.cs` 683 L baseline) with no WebView hosting or DOM bridge code |

---

## 4. Target `1.x` Module Boundaries

```text
+-------------------------------------------------------------------------+
|                       Upstream Qualification & Release Gate              |
|  feed.mjs -> resolve-candidate.mjs -> ASAR/MCP/Signature/E2E Gate        |
|  Publishes: channels/official-desktop/<platform>-v2.json + launcher-copy |
+-----------------------------------+-------------------------------------+
                                    | HTTPS (or verified custom mirror)
                                    v
+-------------------------------------------------------------------------+
|                        Supervisor (OS Native Host)                       |
|  Windows: C# (.NET Framework/Native) | macOS: Swift .app | Linux: Rust   |
|  - Single-instance mutex & dsh:// protocol snapshot/handoff/restore      |
|  - Shift / --maintenance UI + Tray/Native Settings dialog                |
|  - Spawns official Electron with --user-data-dir, DSH_HOME, DSH_AGENTS_* |
|  - 20s startup health window + single-hop rollback + process tree cleanup|
+------+----------------------------+----------------------------+--------+
       |                            |                            |
       v                            v                            v
+------------------+   +-------------------------+   +--------------------+
|   PayloadStore   |   | Settings & Mirror Engine|   | Environment &      |
|                  |   |                         |   | Storage Manager    |
| app/<version>/   |   | <baseStateRoot>/data/   |   |                    |
|  (untouched EXE  |   |  launcher-settings.json |   | default: data/     |
|   & app.asar;    |   |  (schemaVersion: 2)     |   | named:             |
|   only app-      |   | - customUpdateMirror    |   |  environments/<id>/|
|   update.yml     |   | - proxy passthrough     |   |  data/{electron,   |
|   redirected)    |   | - updateChannel         |   |   dsh-home,agents, |
| receipts/<v>.json|   | - closeBehavior         |   |   cache}           |
| current.json     |   | - activeEnvironment     |   | Scoped receipt GC  |
+------------------+   +-------------------------+   +--------------------+
```

### 4.1 `PayloadStore`
- **Responsibility**: Acquire, verify, extract, receipt, and protect immutable official Electron payloads without modifying executable or `app.asar` bytes.
- **Concrete Grounding**: Evolves from `experiments/official-payload/Payload.psm1` (471 lines).
- **Invariants & Interfaces**:
  - **Path Safety (`Assert-PlainPath`)**: Rejects reparse points, Windows junctions, POSIX symlinks, and path escapes across every ancestor and extracted entry (`Assert-Archive`, `Assert-ArchiveEntryPath`, `Assert-PlainTree`).
  - **Candidate & Signature Verification**: Every candidate must match bounded semver, HTTPS origin (`download.deepseek.com` or explicit test/verified mirror policy), exact byte size, SHA-512, and OS vendor signature (`Hangzhou DeepSeek Artificial Intelligence Co., Ltd.` Authenticode on Windows; Apple Developer ID / notarization on macOS; vendor checksum/signature on Linux).
  - **Zero ASAR Mutation Proof**: `Expand-OfficialPayload` independently hashes `resources/app.asar` directly from the archive (`verify/resources/app.asar`) and compares it against the extracted tree (`appAsarSha256`), confirming zero byte drift.
  - **Single Allowed Rewrite (`Rewrite-AppUpdateYml`)**: Rewrites only `resources/app-update.yml` to `provider: generic`, `url: <channelFeedUrl>/`, `updaterCacheDirName`, and strips `publisherName` (validating required keys and rejecting malformed YAML).
  - **Full-Tree Ownership Receipt**: Emits `launcher/receipts/<version>.json` containing `{ version, installerSha512, installerSize, appAsarSha256, officialExeSha256, appUpdateYmlOriginalSha256, appUpdateYmlPortableSha256, allowedModifiedFiles: ["resources/app-update.yml"], payloadTreeSha256 }`.

### 4.2 `Supervisor`
- **Responsibility**: Thin per-OS native entrypoint owning process lifetime, single-instance locking, `dsh://` URL protocol handoff, bootstrap/maintenance UI, and startup health rollback.
- **Concrete Grounding**: Evolves from `experiments/official-payload/Launcher.cs` (683 lines).
- **Invariants & Interfaces**:
  - **Single-Instance & Lock Hierarchy**:
    - Per-root OS mutex (`Local\DSHPortable-<sha256(root)>` on Windows; `flock` on macOS/Linux) prevents concurrent `Supervisor` startups.
    - Shared `data/launcher/activation.lock` held during supervised runtime; exclusive `activation.lock` + `update.lock` required by the update/repair/rollback engine before swapping `app/current.json`.
  - **Process Supervision & Tree Cleanup**:
    - Detects external official instances or legacy fixed-port (`19387`) conflicts (`FindOfficialConflict`) without killing user-owned non-portable processes.
    - Launches official Electron with `ELECTRON_RUN_AS_NODE` removed, `--user-data-dir=<envDataRoot>/electron`, `DSH_HOME=<envDataRoot>/dsh-home`, `DSH_AGENTS_HOME=<envDataRoot>/agents`, and `NARB_NATIVE_CACHE_DIR=<envDataRoot>/cache/native-addons`.
    - Tracks child processes (Windows Job Object / `Win32_Process` scoped to `app/<version>/`; process group / PID lease on POSIX) and waits through official self-restarts (`relaunchGrace`).
  - **`dsh://` Protocol Ownership**:
    - Snapshots prior protocol registration (`CaptureProtocol()`), binds `dsh://` to `<SupervisorExe> --open "%1"` while resident, re-asserts ownership against official Electron's startup self-registration (`EnsureProtocolOwned()`), forwards incoming `dsh://` links into the active portable environment, and restores the exact prior registry/system state on exit (`RestoreProtocol()`).
  - **Startup Health Window & Rollback**:
    - When `app/current.json` has `pendingHealth: true`, monitors the official process for 20 seconds (`Launcher.cs:220-245`).
    - Non-zero exit within 20 s triggers automatic single-hop rollback to `previous` (after `EnsureApplication` / `Assert-ReceiptedPayload` verification), clears `previous`, records `rejected: { version, at }` (24-hour retry cooldown), preserves the failed tree for diagnosis/receipted GC, and relaunches `previous`.
  - **Official Updater Handoff (`--updated`)**:
    - Official `electron-updater` downloads Portable's launcher copy into `<LocalAppData>/<cacheDirName>/pending/deepseek-harness-<version>-<platform>.exe` and invokes it with `--updated /S --force-run`.
    - `ApplyUpdatedCopy()` validates `portable-root.txt` inside the expected cache dir and delegates to the root-owned update engine (`apply-update.ps1` / native engine) before relaunching the Supervisor.

### 4.3 `Settings & Mirror Engine`
- **Responsibility**: Provide a single canonical configuration and mirror/proxy resolver shared by Supervisor GUI/Tray, CLI maintenance commands, and update/bootstrap downloads—eliminating `0.x`'s 5-way duplication.
- **Canonical File**: Always `<baseStateRoot>/data/launcher-settings.json` (`schemaVersion: 2`), never inside `<envStateRoot>/data/` or injected into the app's `DSH_HOME`.
- **Schema (`schemaVersion: 2`)**:
  ```json
  {
    "schemaVersion": 2,
    "closeBehavior": "minimize-to-tray",
    "updateChannel": "stable",
    "updateCheckEnabled": true,
    "activeEnvironment": "default",
    "customUpdateMirror": "https://mirror.example.com/dsh-portable/",
    "proxy": {
      "mode": "system",
      "url": ""
    }
  }
  ```
  - **Atomic Read-Merge-Write**: Every settings writer reads the existing JSON object, preserves unknown/future keys, validates updated fields, and commits via temp-file + `Flush(true)` + atomic replace (`File.Replace` / `rename`).
  - **Native Settings & Tray UI**: Exposed from the Supervisor tray menu and Shift/`--maintenance` dialog (plus `--settings` CLI flag), completely decoupling Portable settings from upstream Electron UI.
- **Mirror Resolution & URL Policy**:
  - **Validation Rule**: Allows `https://` (port 443 or valid HTTPS port) and explicit loopback `http://` (`127.0.0.1`, `localhost`, `[::1]`) for local/CI mirror servers; strictly rejects non-loopback `http://`, embedded `userinfo`, whitespace, and fragments.
  - **Priority Order**: Custom mirror(s) from `DSH_PORTABLE_UPDATE_MIRRORS` or `launcher-settings.json:customUpdateMirror` are **prepended ahead of** default Portable channel URLs (`channels/official-desktop/`), with `preferMirrors: true` active by default when configured and automatic fallback to default/origin channels on transient 408/429/5xx/network failures.
  - **Installer Authenticity Under Mirrors**: Mirrors may serve the `accepted-index.json` or cached official installer bytes, **but `PayloadStore` still requires exact byte size, SHA-512, and official vendor Authenticode/codesign signature**. A compromised mirror cannot inject tampered binaries.
  - **Proxy Passthrough**: Honors OS proxy settings and standard `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` environment variables uniformly across Supervisor update requests and spawned Electron child processes.

### 4.4 `Environment & Storage Manager`
- **Responsibility**: Isolate multiple environments sharing one immutable `PayloadStore`, enforce recovery/repair boundaries, and perform strictly scoped garbage collection.
- **Directory Layout**:
  ```text
  <baseStateRoot>/
    DeepSeek Harness Portable.exe          # Supervisor (Windows) / .app (macOS) / launcher (Linux)
    app/
      current.json                         # Active version, previous, pendingHealth, rejected
      <version>/                           # Immutable official Electron payload (PayloadStore)
    launcher/
      follow.json                          # Channel indexUrl, feedUrl, cacheDirName
      accepted-index.json                  # Offline snapshot of qualified official versions
      bootstrap.json                       # Present in lite/bootstrap packages
      receipts/<version>.json              # Full-tree SHA-256 ownership receipts
    data/                                  # Default environment ("default")
      launcher-settings.json               # Canonical shared settings (schemaVersion: 2)
      launcher/                            # update-status.json, activation.lock, update.lock, logs, downloads
      dsh-home/                            # DSH_HOME
      agents/                              # DSH_AGENTS_HOME
      electron/                            # Chromium --user-data-dir
      cache/native-addons/                 # NARB_NATIVE_CACHE_DIR
    environments/<envId>/                  # Optional named isolated environments
      data/{dsh-home,agents,electron,cache/native-addons}
  ```
- **Rollback & Repair State Machine (`current.json` + `update-status.json`)**:
  - `transition` tracks `operation` (`install` | `update` | `repair` | `rollback`) and `phase` (`extracting` | `prepared`), ensuring interrupted operations resume once via `Complete-Transition` (`apply-update.ps1:152-239`).
  - `coreRestore` / `previous`: Exactly `current` and `previous` version directories are protected; manual `--rollback` and 20 s health rollback verify `Assert-ReceiptedPayload` on `previous` before switching.
  - Fixed `.repair-backup` slot: Same-version `--repair` moves the existing directory into `<version>.repair-backup` (at most one slot per portable root to prevent unbounded backup accumulation).
- **Scoped Safe GC (`Remove-OwnedOlderPayloads`)**:
  - Enumerates `app/*` excluding `current` and `previous`.
  - Deletes a candidate older directory **only if**: (1) `launcher/receipts/<version>.json` exists and passes `Assert-PlainPath`, (2) `Get-PortablePayloadTreeHash` matches `receipt.payloadTreeSha256` byte-for-byte across all files and directories, (3) exclusive-read lock probe (`FileShare.None`) passes across all files so partial deletion cannot occur, and (4) zero running processes reference that path.
  - Unknown directories, modified payload trees, or busy processes are preserved (`deferred` / `preserved`), never force-wiped.
  - Legacy `0.x` `%LOCALAPPDATA%\DSH-Portable` cleanup (during `0.x -> 1.x` migration only) remains strictly scoped to verified instance IDs with zero running processes.

### 4.5 `Upstream Qualification & Release Gate`
- **Responsibility**: Qualify every new upstream official Desktop release *before* listing it in `channels/official-desktop/<platform>-v2.json`—replacing `0.x` patch maintenance with automated black-box qualification.
- **Concrete Grounding**: Evolves from `experiments/official-payload/feed.mjs`, `resolve-candidate.mjs`, `contract/report.mjs`, and `e2e/run-pure-e2e.ps1`.
- **Gate Stages**:
  1. **Discovery & Identity Lock (`feed.mjs`, `resolve-candidate.mjs`)**: Polls official feeds (`https://download.deepseek.com/dsh-desk/feeds/...`), validates strict YAML subset (`parseDesktopFeed`), size, SHA-512, and publisher signature; rejects unexpected same-version repacks.
  2. **Static ASAR & Dependency Security Gate**: Inspects `resources/app.asar` manifests read-only (never mutating bytes) to verify:
     - `package.json` version matches feed,
     - `electron-updater` contract (`app-update.yml` schema, `NsisUpdater` / `MacUpdater` / `AppImageUpdater` invocation shape),
     - Security dependency floor checks (e.g., blocking known vulnerable transitive SDKs such as MCP `GHSA-6prh-2h8m-c8cw` `<2.3.0` as documented in `docs/one-x-maintenance-2026-10-23.md` and `docs/one-x-mcp-followup-2026-10-23.md`).
  3. **Dynamic Contract Sentinel (`contract/report.mjs` `REQUIRED_IDS`)**:
     - Verifies `feed-http-accepted`, `installer-downloaded`, `blockmap-404-tolerated`, `update-dialog-shown`, `install-invoked-installer` (`--updated /S --force-run` or OS equivalent), `app-exited-after-install`.
  4. **Storage, Auth & Boundary E2E (`e2e/run-pure-e2e.ps1`)**:
     - Verifies `--user-data-dir`, `DSH_HOME`, `DSH_AGENTS_HOME`, and `NARB_NATIVE_CACHE_DIR` capture all managed state under `<envDataRoot>` with zero writes to global `~/.dsh`, `~/.agents`, or default Electron `AppData` profiles (`directoryOutsideWrites` gate).
     - Exercises cold launch, onboarding/auth readiness, session draft persistence across directory relocation, plugin install/enable/disable inside official Plugin Manager, `dsh://` protocol handoff & clean registry restoration on exit, offline repair, 20 s crash rollback, and zero residual processes.
  5. **`0.x` vs `1.x` Runtime Decoupling Note**: Unlike `0.x`, where `upstream.lock.json` (`node.version`) had to be manually coordinated with `requiredNodeVersion` in `DSH-Portable-Updates` core capsules (`#284`), `1.x` qualifies the **complete official Electron + bundled Node/ASAR artifact** atomically—eliminating split runtime/capsule version skew.

---

## 5. Cross-Platform Parity Plan (`experiments/official-payload/` Gap Closure)

Currently, `experiments/official-payload/` targets **Windows x64 only** (`Payload.psm1`, `Launcher.cs`, `apply-update.ps1`, `package-pure.ps1`, `channels/official-desktop/windows-x64-v2.json`). Reaching `1.x` GA parity across Windows, macOS, and Linux requires closing the following OS-specific gaps while keeping the identical 5-module boundary:

| Capability | Windows (`win-x64` / `win-arm64`) — *Current Reference* | macOS (`darwin-arm64` / `darwin-x64`) — *Gap Closure* | Linux (`linux-x64` / `linux-arm64`) — *Gap Closure* |
|---|---|---|---|
| **Official Upstream Payload Source** | NSIS `.exe` (`deepseek-harness-<v>-win-x64.exe`), extracted via `7z.exe` (`$PLUGINSDIR/app-64.7z`) | Official `.zip` / `.dmg` (`nightly-mac.yml`, already probed in `docs/one-x-maintenance-2026-10-23.md`), mounted/extracted without Finder side effects | Official AppImage / `.tar.gz` once DeepSeek publishes Linux Desktop feed (until then, `0.x` Linux `main.rs` remains supported per `docs/official-desktop-readiness.md`) |
| **Signature & Integrity Gate** | Size + SHA-512 + `Get-AuthenticodeSignature` (`Hangzhou DeepSeek Artificial Intelligence Co., Ltd.`) | Size + SHA-512 + `codesign --verify --deep --strict` + `spctl --assess` (Apple Team ID match) | Size + SHA-512 + detached signature / release manifest digest |
| **Self-Update Suppression / Redirect** | Rewrite `resources/app-update.yml` (generic feed URL, strip `publisherName`, custom `updaterCacheDirName`) | Rewrite `Contents/Resources/app-update.yml` inside `app/<v>/DeepSeek Harness.app/` (or verify `electron-updater` `MacUpdater` feed override without breaking outer code signature seal—requires qualification probe!) | Rewrite `resources/app-update.yml` in extracted AppDir/tarball; disable AppImage internal `APPIMAGE` self-overwrite |
| **Thin `Supervisor` Binary** | `Launcher.cs` (WinForms/C#, ~700–1000 L with Settings UI) + shared `apply-update` engine | Swift `.app` wrapper (evolving from `launcher/macos/` without `WKWebView`), launching inner `app/<v>/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness` | Rust/C CLI+tray wrapper (evolving from `launcher/linux/src/main.rs` without Tauri WebView) |
| **Single-Instance & Process Cleanup** | Named `Mutex` + `activation.lock` + Windows Job Object (`PortableProcessJob.cs` pattern) | `flock` on `activation.lock` + `NSRunningApplication` / process group (`pgid`) tracking | `flock` on `activation.lock` + `PR_SET_PDEATHSIG` / `pidfd` / `pgid` cleanup |
| **`dsh://` Protocol Handling** | Temporary `HKCU\Software\Classes\dsh` snapshot & 1 s ownership check + restore on exit | `Info.plist` `CFBundleURLTypes` + `NSAppleEventManager` `kAEGetURL` forwarding via Supervisor; audit `LSRegisterURL` restoration | Ephemeral XDG `.desktop` handler or D-Bus activation forwarder to active Supervisor socket |
| **Credential / `safeStorage` Boundary** | Electron `safeStorage` uses Windows DPAPI (machine+user bound); cross-machine requires re-auth (`docs/portable-long-term-architecture.md`) | Electron `safeStorage` uses macOS Keychain (user bound); isolate `--user-data-dir` and document cross-machine re-auth | Electron `safeStorage` uses Secret Service / KWallet / basic_text fallback; document keyring boundary |

> **Critical macOS Qualification Note**: On macOS, modifying `Contents/Resources/app-update.yml` inside a signed `.app` bundle invalidates the sealed bundle signature checked by Gatekeeper/Squirrel.Mac unless `app-update.yml` is excluded or external `--update-config` / env override is supported upstream. Closing this macOS gap explicitly requires an isolated `macOS` qualification probe (without weakening Gatekeeper checks) or an upstream env/config hook for `app-update.yml` path override before promoting macOS `1.x` out of experimental status.

---

## 6. Migration & Evolution Roadmap (`0.x -> 1.x`)

### 6.1 Track A: `0.x` Incremental Polish Track (Preserving Contract 4)

While `1.x` closes cross-platform and upstream qualification gates, `0.x` remains the active production track (including Linux and users on older `0.2.x` capsules) and stabilizes along these rules:
1. **Strict Contract 4 Preservation**: `config/shell-contract.json` remains at `"contract": 4`; all shell/core fixes keep `node scripts/shell-contract.mjs check` passing with zero breaking changes to `SHELL_CLI_FILES` anchors or `layoutForRoot` 5-arg signature.
2. **Convergence Preparatory Refactors**:
   - Unify `launcher-settings.json` access via a single native store (`PortableSettingsStore.cs` on Windows, parity in Swift/Rust) using atomic read-merge-write (`#285`).
   - Unify mirror priority (`customUpdateMirror` prepended + loopback HTTP support + `preferMirrors: true`) across `update-mirrors.mjs`, `update-core.mjs`, `DSH-Bootstrap`, and `desktop-bridge` (`#284`).
   - Eliminate all `C:\` WebView2 / runtime cache leaks when `keepCacheInPortableFolder=true`, with instance-scoped GC (`#285`).
   - Add granular startup telemetry in `portable-host.mjs` / `startup-source-cache.mjs` (`#274`).
   - Keep legacy core capsules (`0.2.2-rc.5`) working via shell-side WebView2 overlay without modifying `app/` files (`#285`).

### 6.2 Track B: Non-Destructive `0.x -> 1.x` Data Migration

Building directly on `experiments/official-payload/import-native-data.mjs` (141 lines) and `launcher/data-transfer.mjs` (463 lines), `1.x` upgrades existing `0.x` installations non-destructively (either in-place with an explicit backup or into a fresh `1.x` root):

1. **Pre-Flight Safety & Snapshot**:
   - Require all `0.x` and `1.x` processes to be exited (verify via mutex/lock and process scan).
   - Reject symlinked/junctioned source or target paths (`plainPath`).
   - Create an immutable pre-migration rollback snapshot/archive (`.dshdata` or timestamped `<baseStateRoot>/migration-backup-<stamp>/`) so aborted or failed migrations leave the original `0.x` installation 100% bootable.
2. **Artifact-by-Artifact Mapping**:
   - **DSH Core State (`data/dsh-home/`)**: Migrated verbatim (`settings.yaml`, `.agent-presets/`, `sessions/`, `storages/`), including support for encrypted `.dshdata` archives via bounded `--password-file` (`import-native-data.mjs:readPassword()`).
   - **Multi-Environment State (`environments/<id>/data/`)**: Each `0.x` named environment maps cleanly to a `1.x` `<baseStateRoot>/environments/<id>/data/` directory.
   - **Launcher Settings (`launcher-settings.json`, `schemaVersion: 2` in both `0.x` and `1.x`)**:
     - All `0.x` native/bridge writers (`PortableSettingsStore.cs`, `DeepSeek-Herness.swift`, `main.rs`, `desktop-bridge/lib/index.js`) already persist `launcher-settings.json` with `schemaVersion: 2` (only the `0.x` `dsh-portable/preferences` WebMessage protocol used `schemaVersion: 1`).
     - Carry forward `closeBehavior`, `updateChannel`, `updateCheckEnabled`, and `customUpdateMirror` into `1.x` `launcher-settings.json` (`schemaVersion: 2`), adding `activeEnvironment` and `proxy` defaults cleanly.
     - Drop `0.x`-only fields (`preferredCore`, `coreRestore`, `engineUpdateCheckEnabled`, `keepCacheInPortableFolder`—always portable in `1.x`) cleanly into an archived `legacy-0x-settings.json` note.
   - **Workspaces**: Preserve `<baseStateRoot>/workspace/` and record external workspace references; validate `portableWorkspace` metadata before relocating session storage (`import-native-data.mjs:93-95`).
   - **Plugins & Marketplace (`dsh-home/profiles/*/`)**:
     - Export the user's installed plugin package identifiers & custom plugin settings separately from `0.x` profile `node_modules` (which are incompatible between `0.x` Node capsule layouts and `1.x` Electron bundles, per `docs/portable-long-term-architecture.md`).
     - Re-install/reconcile user-requested official plugins on first `1.x` boot via official `dsh` / Plugin Manager, excluding retired `0.x` Portable-only packages (`@wsl043/dsh-portable-plugin-market`, `@wsl043/dsh-portable-desktop-bridge`).
   - **Credentials & Browser State (`safeStorage` / WebView2)**:
     - WebView2 `EBWebView` state is not directly binary-compatible with Electron's Chromium `data/electron/` profile, and DPAPI/Keychain cookies may not decrypt across machines (`docs/portable-long-term-architecture.md`).
     - Default migration excludes raw WebView2 cookies/caches and surfaces a clear post-migration notice prompting re-authentication if needed; zero plaintext credential dumping is ever performed.
3. **Post-Migration GC Boundary**:
   - Never auto-delete the `0.x` `runtime/`, `cores/`, or `%LOCALAPPDATA%\DSH-Portable\webview2\<instanceId>` directories until the user completes at least one healthy `1.x` boot (`pendingHealth: false`) and explicitly triggers cleanup (or runs scoped legacy cleanup).

### 6.3 Staged `1.x` Delivery Milestones

| Milestone | Target Scope & Deliverables | Exit Gate |
|---|---|---|
| **`1.0.0-alpha`** *(Supervisor + Multi-Env Core)* | - Evolve `experiments/official-payload/Launcher.cs` + `Payload.psm1` + `apply-update.ps1` into modular `PayloadStore`, `Supervisor`, `Settings & Mirror Engine` (`schemaVersion: 2`), and `Environment & Storage Manager`.<br>- Support `default` + named `environments/<id>/data/` sharing immutable `app/<version>/`.<br>- Native Tray/Settings dialog for channel, close behavior, `customUpdateMirror`, and proxy passthrough. | - Full Windows x64 real-machine GUI E2E (`run-pure-e2e.ps1` + CDP UI verification): clean install, multi-env isolation, loopback custom mirror priority, offline repair/rollback, 20 s crash rollback, zero `%LOCALAPPDATA%` cache leaks outside `updaterCacheDirName`, `$I`/`$R` Recycle Bin hygiene. |
| **`1.0.0-rc`** *(Cross-Platform + Migration + Security Gate)* | - Close macOS `.app` Supervisor & `app-update.yml`/signature qualification gap; integrate Linux Supervisor once upstream Linux Desktop feed exists (or document explicit `0.x` Linux bridge).<br>- Ship `0.x -> 1.x` non-destructive migration command + GUI wizard (`dsh-home`, multi-env, `launcher-settings.json` `0.x -> 1.x` `schemaVersion: 2` field mapping, plugin manifest handoff, rollback snapshot).<br>- Upstream Qualification Gate passes all ASAR/MCP security checks (no known critical CVEs such as `GHSA-6prh-2h8m-c8cw` unmitigated). | - Cross-platform CI build + macOS/Windows real-machine qualification + `0.x` (`v0.9.x`) -> `1.0.0-rc` real-user-fixture upgrade & rollback rehearsal passing with zero data loss. |
| **`1.0.0` GA** *(Default Portable Track)* | - Promote `1.x` to default `stable` channel for supported platforms.<br>- Retire `scripts/patch-*.mjs`, `app/vendor/*`, `desktop-bridge` injection, and `0.x` core capsule coupling on `1.x` release branches.<br>- Publish bilingual user migration guide and `0.x` EOL/maintenance schedule. | - Multi-version auto-follow (`vA -> vB -> vC`) verified on public channel, full security scan (CodeQL + Dependabot = 0), and final release-candidate real-machine acceptance signed off. |
