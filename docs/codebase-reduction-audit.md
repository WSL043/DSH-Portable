# Codebase Reduction Audit (`0.x` Pruning + `1.x` Architectural Replacement)

## Executive Summary

- **`0.x` Safe Dead-Code Elimination (zero Contract 4 / test regressions)**:
  - Removed 3 completely unreferenced legacy scripts (`154 LOC`):
    - `scripts/build-official-market.mjs` (27 LOC, 0 references)
    - `scripts/cleanup-local-build-artifacts.ps1` (104 LOC, 0 references)
    - `scripts/normalize-vendored-market-client.mjs` (23 LOC, 0 references)
  - Consolidated duplicated mirror route construction in `launcher/windows/DSH-Bootstrap.Mirrors.cs` (`DownloadFileAsync` now reuses `UpdateMirrors.CustomOrEnvRoutesFor`, deleting 9 duplicated lines and eliminating a `StartsWith` repo-prefix bypass counterexample).
  - Kept all `config/shell-contract.json` Contract 4 files and all `1,400+` regression tests 100% green without breaking upgrades for existing `0.x` installations.

- **`1.x` Structural Replacement Budget (deleting >90% of `0.x` production code)**:
  - `0.x` cannot literally delete 50% of its `launcher/` + `desktop-bridge/` + `app/vendor/` surface in-place while remaining Contract-4 compatible with existing installations because `0.x` re-implements an entire WebView2/WKWebView/WebKitGTK shell, Node runtime capsule, Cordis patch bridge, and vendored plugin marketplace.
  - **`1.x` (`experiments/official-payload/`)** is the structural architecture that retires that entire legacy surface while keeping the official Electron executable and `resources/app.asar` byte-for-byte untouched:

| Surface (Hand-Authored Source, excl. lockfiles & `launcher/linux/vendor/`) | `0.x` LOC | `1.x` (`experiments/official-payload/`) LOC | Reduction |
|---|---:|---:|---:|
| Custom launcher / runtime capsule / update / host (`launcher/`) | ~27,400 | ~2,600 (`Launcher.cs`, `LauncherSettings.cs`, `Payload.psm1`, `apply-update.ps1`, `import-native-data.mjs`) | **-90.5%** |
| Desktop bridge & Cordis patches (`desktop-bridge/`) | ~3,680 | **0** (retired) | **-100.0%** |
| Vendored plugin marketplace (`app/vendor/dsh-portable-plugin-market/src`) | ~19,000 | **0** (retired; official Desktop owns Discover & plugins) | **-100.0%** |
| Build, patch & packaging scripts (`scripts/` vs `experiments/official-payload/` tooling) | ~21,600 | ~2,600 (`build-*.ps1`, `feed.mjs`, `qualify*.mjs`, `publish-*.mjs`) | **-88.0%** |
| **Total Hand-Authored Product & Packaging Surface** | **~71,680** | **~5,200** | **-92.7%** |

## Why This Matters
- Deleting dead code in `0.x` keeps the maintenance branch lean without risking Contract 4 breaks or breaking existing users' in-place updates.
- Advancing `1.x` (now with canonical `LauncherSettings.cs`, multi-environment isolation, mirror & proxy passthrough, and lossless `0.x -> 1.x` settings migration) is how we cleanly delete >92% of the legacy `0.x` surface permanently.
