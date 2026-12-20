# 0.x Upstream Patch & Retirement Ledger

> Baseline audited: `DSH-Portable v0.9.24` (`Contract 4`) against official `@deepseek-ai/dsh@0.3.0-rc.4` and bundled `0.2.1-rc.5`.
> In `1.x`, **all 11 scripts are retired** (zero binary or `app.asar` mutation).

## 1. Current Status of All 11 `scripts/patch-*.mjs`

| Script | Status on `0.3.0-rc.4` | Status on `0.2.1-rc.5` | Upstream Candidate? | Notes |
|---|---|---|---|---|
| `patch-session-export-ui.mjs` | **Retired (verifier only)** | Retired (verifier only) | Already upstream | Official client owns export UI; WebView2 handles generic save dialog. |
| `patch-windows-subprocess-hide.mjs` | **Retired (verifier only)** | Retired (verifier only) | Already upstream | Upstream adopted `windowsHide` and `@deepseek-ai/dsh-win32-process`. |
| `patch-permission-localization.mjs` | **Retired (verifier only)** | Retired (verifier only) | Already upstream | Upstream localizes permission presets inline / via `conversation.input.permission`. |
| `patch-theme-bootstrap.mjs` | **Auto-skipped (no-op)** | Active (legacy boot) | Already upstream (`0.2.2+`) | Auto-skips whenever upstream defines `bootstrapPreference()`. |
| `patch-historical-descriptor.mjs` | **Auto-skipped (no-op)** | Auto-skipped (no-op) | Already upstream | Allowlisted strictly to legacy `0.1.7-alpha.1` / `0.2.2-alpha.2` SHA-256 digests. |
| `patch-client-module-startup.mjs` | Active (6 lines) | Active | **Yes — PR candidate** | Replaces `for (const char of value)` in `newlineCount` with `indexOf("\n")` scan. Pure perf win for all DSH users. |
| `patch-loopback-connection.mjs` | Active (1 line) | Active | **Yes — PR candidate** | Skips `watchBrowserNetwork` on loopback (`127.0.0.1`/`localhost`) handles while preserving upstream policy for remote hosts. |
| `patch-account-login.mjs` | Active (1 line) | Active | **Yes — PR candidate** | Calls `window.open(attempt.authorizeUrl, "_blank")` once per `waiting-browser` attempt when not inside official Electron Desktop. |
| `patch-native-boot-handoff.mjs` | Active (0.x WebView2 only) | Active | No (0.x shell glue) | WebView2 `chrome.webview` first-paint handoff; retired in `1.x`. |
| `patch-portable-hero-context.mjs` | Active (0.x UI slot) | Active | Optional slot API | Adds `conversation.hero.portableContext` root slot; retired in `1.x`. |
| `patch-native-settings-command.mjs` | Active (`settings.open` seam only; plugin manager overlay & nav icon patch **auto-skipped**) | Active (full) | Partial (`settings.open` + slot dedup) | On `0.2.3-alpha.4`–`0.3.0-rc.4+`, `hasOfficialPluginManagement()` and `hasOfficialSectionIconSlot()` both return `true`; Portable registers nav icons via official `settings.section.icon` slot and leaves `SettingsRoot` and plugin manager files unmodified. |

## 2. Recommended Upstream Contributions to `@deepseek-ai/dsh`

1. **`@deepseek-ai/dsh-client-modules`: `newlineCount` fast scan** (`patch-client-module-startup.mjs`) — avoids per-character iterator allocation on large client bundles during startup.
2. **`@deepseek-ai/dsh-client-connection`: skip browser online/offline reconnect churn for loopback hosts** (`patch-loopback-connection.mjs`) — prevents local `dsh web` sessions from dropping when Wi-Fi/VPN changes.
3. **`@deepseek-ai/dsh-client-ui-settings-account`: open `authorizeUrl` automatically in `dsh web` / non-Electron hosts** (`patch-account-login.mjs`) — avoids forcing users to manually copy the sign-in URL.
4. **`@deepseek-ai/dsh-client-ui-settings`: deduplicate shadowed `settings.section` slot IDs** — aligns navigation rendering with priority-based slot rendering.
