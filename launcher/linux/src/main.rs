use rfd::{AsyncFileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    env, fs,
    fs::OpenOptions,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        OnceLock,
    },
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse},
    Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

const PRODUCT_NAME: &str = "DeepSeek-Herness";
const PORTABLE_DATA_NAME: &str = "DSH-Portable-data";
const AUTH_RECOVERY_SCRIPT: &str = include_str!("../auth-recovery.js");
const AUTH_RECOVERY_TEST_ENV: &str = "DSH_PORTABLE_TEST_AUTH_RECOVERY";
const AUTH_RECOVERY_TEST_MARKER: &str = "DSH_AUTH_RECOVERY_TEST_PASSED";
const READY_PROBE_TEST_ENV: &str = "DSH_PORTABLE_TEST_READY_PROBE";
const READY_PROBE_TEST_MARKER: &str = "DSH_WORKSPACE_READY_PROBE_PASSED";
const LOOPBACK_PROXY_BYPASS: [&str; 3] = ["127.0.0.1", "localhost", "::1"];
static LAYOUT: OnceLock<ProductLayout> = OnceLock::new();
static QUITTING: AtomicBool = AtomicBool::new(false);
static UPDATE_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);
static HAS_RUNNING_SESSION: AtomicBool = AtomicBool::new(false);
static UI_LOCALE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
static SETTINGS_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static SETTINGS_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);
static NATIVE_LOCALES: OnceLock<Value> = OnceLock::new();

const NATIVE_BRIDGE_SCRIPT: &str = r#"
(() => {
  if (!Object.prototype.hasOwnProperty.call(window, '_deepseek_ai_dsh_client_ui_primitives')) {
    let captured = null;
    const fallback = Object.freeze({ IconDownloadOutlineRegular: () => null, IconDownloadOutline16: () => null });
    const wrap = loader => {
      if (!loader || typeof loader.load !== 'function' || loader.__dshPortableWrapped) return loader;
      const orig = loader.load;
      loader.load = function(desc) {
        if (desc && desc.id === '@deepseek-ai/dsh-client-ui-primitives' && typeof desc.factory === 'function') {
          const origFactory = desc.factory;
          desc = Object.assign({}, desc, { factory() { const out = origFactory.apply(this, arguments); if (out && typeof out === 'object') captured = out; return out; } });
        }
        return orig.call(this, desc);
      };
      loader.__dshPortableWrapped = true;
      return loader;
    };
    if (window.__ModuleLoader__) { wrap(window.__ModuleLoader__); } else {
      let cur;
      try { Object.defineProperty(window, '__ModuleLoader__', { configurable: true, get() { return cur; }, set(v) { cur = wrap(v); } }); } catch (_) {}
    }
    try { Object.defineProperty(window, '_deepseek_ai_dsh_client_ui_primitives', { configurable: true, get() { return captured || fallback; } }); } catch (_) {}
  }
  if (window.__DSH_PORTABLE_NATIVE__) return;
  const listeners = new Set();
  const native = {
    protocolVersion: 1,
    capabilities: Object.freeze({
      pickDirectory: true, saveDataPackage: true, openDataPackage: true,
      importData: true, restartHost: true, openUpdate: true, preferences: true, sessionProjection: true,
      clearWebCache: false, closeToTray: true, taskNotifications: false
    }),
    postMessage(message) {
      const invoke = window.__TAURI__?.core?.invoke;
      if (!invoke) return;
      invoke('portable_host_message', { message }).then(result => {
        if (result != null) native.__emit(result);
      }).catch(error => console.warn('[dsh-portable] native host request failed:', error));
    },
    addEventListener(name, listener) { if (name === 'message') listeners.add(listener); },
    removeEventListener(name, listener) { if (name === 'message') listeners.delete(listener); },
    __emit(message) { for (const listener of [...listeners]) listener({ data: message }); }
  };
  Object.defineProperty(window, '__DSH_PORTABLE_NATIVE__', { configurable: false, value: Object.freeze(native) });
})();
"#;

fn build_initialization_script() -> String {
    let test_flag = if auth_recovery_test_enabled() {
        "globalThis.__DSH_PORTABLE_TEST_AUTH_RECOVERY__ = true;"
    } else {
        ""
    };
    let probe_flag = if ready_probe_test_enabled() {
        "globalThis.__DSH_PORTABLE_TEST_READY_PROBE__ = true;"
    } else {
        ""
    };
    format!("{NATIVE_BRIDGE_SCRIPT}\n{test_flag}\n{probe_flag}\n{AUTH_RECOVERY_SCRIPT}")
}

/// WebKitGTK resolves proxies from the environment (libproxy) and does not treat the loopback
/// workspace as local: with `http_proxy` set and a `no_proxy` such as `127.*` (WSL/Clash style), the
/// first navigation to `http://127.0.0.1:<port>` is sent to the proxy and never loads (#286).
fn merge_loopback_no_proxy(current: &str) -> String {
    let mut entries: Vec<String> = current
        .split(',')
        .map(|entry| entry.trim().to_owned())
        .filter(|entry| !entry.is_empty())
        .collect();
    for host in LOOPBACK_PROXY_BYPASS {
        if !entries.iter().any(|entry| entry.eq_ignore_ascii_case(host)) {
            entries.push(host.to_owned());
        }
    }
    entries.join(",")
}

fn ensure_loopback_proxy_bypass() {
    for key in ["no_proxy", "NO_PROXY"] {
        let current = env::var(key).unwrap_or_default();
        let merged = merge_loopback_no_proxy(&current);
        if merged != current {
            env::set_var(key, merged);
        }
    }
}

#[derive(Clone, Debug, Serialize)]
struct ProductLayout {
    root: PathBuf,
    state_root: PathBuf,
    mode: &'static str,
}

#[derive(Debug, Deserialize)]
struct Components {
    #[serde(rename = "portableVersion")]
    portable_version: String,
    platform: String,
}

#[derive(Debug)]
struct ShellSettings {
    product_update_check_enabled: bool,
    engine_update_check_enabled: bool,
    install_update_at_next_start: bool,
    pending_update_scope: String,
    pending_update_manifest_url: String,
    close_behavior: String,
    extra: BTreeMap<String, Value>,
}

fn default_update_scope() -> String {
    "product".to_owned()
}

fn default_close_behavior() -> String {
    "tray".to_owned()
}

impl Default for ShellSettings {
    fn default() -> Self {
        Self {
            product_update_check_enabled: false,
            engine_update_check_enabled: false,
            install_update_at_next_start: false,
            pending_update_scope: default_update_scope(),
            pending_update_manifest_url: String::new(),
            close_behavior: default_close_behavior(),
            extra: BTreeMap::new(),
        }
    }
}

fn executable_dir() -> io::Result<PathBuf> {
    env::current_exe()?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "launcher directory is unavailable"))
}

fn has_product_payload(root: &Path) -> bool {
    root.join("app/node_modules/@deepseek-ai/dsh/lib/bin.js")
        .is_file()
        && root.join("launcher/portable-cli.mjs").is_file()
        && root.join("runtime/node/bin/node").is_file()
        && root.join("licenses/COMPONENTS.json").is_file()
}

fn find_payload(root: &Path, depth: usize) -> Option<PathBuf> {
    if has_product_payload(root) {
        return Some(root.to_path_buf());
    }
    if depth == 0 {
        return None;
    }
    for entry in fs::read_dir(root).ok()?.flatten() {
        if entry.file_type().ok()?.is_dir() {
            if let Some(found) = find_payload(&entry.path(), depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

fn appimage_seed(resource_hint: Option<&Path>) -> io::Result<PathBuf> {
    if let Some(resource) = resource_hint {
        if let Some(found) = find_payload(&resource.join("payload"), 2) {
            return Ok(found);
        }
    }
    if let Some(appdir) = env::var_os("APPDIR") {
        if let Some(found) = find_payload(Path::new(&appdir), 6) {
            return Ok(found);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "the bundled DSH product payload is missing",
    ))
}

fn installed_state_root() -> io::Result<PathBuf> {
    if let Some(value) = env::var_os("XDG_DATA_HOME") {
        return Ok(PathBuf::from(value).join(PRODUCT_NAME));
    }
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "HOME is unavailable"))?;
    Ok(home.join(".local/share").join(PRODUCT_NAME))
}

fn read_components(root: &Path) -> io::Result<Components> {
    let source = fs::read_to_string(root.join("licenses/COMPONENTS.json"))?;
    serde_json::from_str(&source).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

#[cfg(unix)]
fn copy_symlink(source: &Path, target: &Path) -> io::Result<()> {
    let link = fs::read_link(source)?;
    std::os::unix::fs::symlink(link, target)
}

#[cfg(not(unix))]
fn copy_symlink(_source: &Path, _target: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Linux product symlinks cannot be materialized on this host",
    ))
}

fn copy_tree(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            copy_symlink(&source_path, &target_path)?;
        } else if file_type.is_dir() {
            copy_tree(&source_path, &target_path)?;
        } else {
            fs::copy(&source_path, &target_path)?;
            fs::set_permissions(&target_path, fs::metadata(&source_path)?.permissions())?;
        }
    }
    Ok(())
}

fn cli_paths(root: &Path) -> (PathBuf, PathBuf) {
    (
        root.join("runtime/node/bin/node"),
        root.join("launcher/portable-cli.mjs"),
    )
}

fn has_authority_at(raw: &str) -> bool {
    let Some((scheme, rest)) = raw.split_once("://") else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic()
        || !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '.' | '-'))
    {
        return false;
    }
    rest.split('/')
        .next()
        .is_some_and(|authority| authority.contains('@'))
}

fn normalize_custom_update_mirror(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    if trimmed.contains('?') || trimmed.contains('#') || has_authority_at(trimmed) {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback) {
        return None;
    }
    let mut normalized = parsed.to_string();
    if !normalized.ends_with('/') {
        normalized.push('/');
    }
    Some(normalized)
}

fn run_portable_cli(layout: &ProductLayout, args: &[&str]) -> io::Result<Output> {
    let (node, cli) = cli_paths(&layout.root);
    let mut command = Command::new(node);
    command
        .arg(cli)
        .args(args)
        .env("DSH_PORTABLE", "1")
        .env("DSH_PORTABLE_STATE_ROOT", &layout.state_root)
        .stdin(Stdio::null());
    if env::var_os("DSH_PORTABLE_BASE_STATE_ROOT").is_none_or(|value| value.is_empty()) {
        command.env("DSH_PORTABLE_BASE_STATE_ROOT", &layout.state_root);
    }
    let settings = fs::read_to_string(settings_file(layout))
        .ok()
        .and_then(|source| serde_json::from_str::<Value>(&source).ok());
    if args.first().copied() != Some("start")
        && env::var_os("DSH_PORTABLE_UPDATE_MIRRORS").is_none_or(|value| value.is_empty())
    {
        if let Some(mirror) = settings
            .as_ref()
            .and_then(|value| value.get("customUpdateMirror"))
            .and_then(Value::as_str)
            .and_then(normalize_custom_update_mirror)
            .filter(|value| !value.is_empty())
        {
            command.env("DSH_PORTABLE_UPDATE_MIRRORS", mirror);
        }
    }
    let keep_cache = layout.root.join("portable-cache.flag").is_file()
        || settings
            .as_ref()
            .and_then(|value| value.get("keepCacheInPortableFolder"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
    if keep_cache && env::var_os("DSH_PORTABLE_DATA_ROOT").is_none_or(|value| value.is_empty()) {
        command.env(
            "DSH_PORTABLE_DATA_ROOT",
            layout.state_root.join("data/cache"),
        );
    }
    command.output()
}

fn current_product_running(root: &Path, state_root: &Path) -> bool {
    let layout = ProductLayout {
        root: root.to_path_buf(),
        state_root: state_root.to_path_buf(),
        mode: "seeded",
    };
    let Ok(output) = run_portable_cli(&layout, &["status", "--json"]) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    serde_json::from_slice::<Value>(&output.stdout)
        .ok()
        .and_then(|value| {
            value
                .get("status")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .is_some_and(|status| status == "running" || status == "starting")
}

fn seed_product(seed: &Path, product: &Path, state_root: &Path) -> io::Result<()> {
    let incoming = read_components(seed)?;
    let current = read_components(product).ok();
    let incoming_version = Version::parse(&incoming.portable_version)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let current_is_usable = current.as_ref().is_some_and(|value| {
        value.platform == incoming.platform
            && Version::parse(&value.portable_version)
                .map(|version| version >= incoming_version)
                .unwrap_or(false)
    });
    if current_is_usable || current_product_running(product, state_root) {
        return Ok(());
    }

    fs::create_dir_all(state_root)?;
    let staging = state_root.join(format!(".product-seed-{}", std::process::id()));
    let backup = state_root.join(format!(".product-previous-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&backup);
    copy_tree(seed, &staging)?;
    if product.exists() {
        fs::rename(product, &backup)?;
    }
    match fs::rename(&staging, product) {
        Ok(()) => {
            let _ = fs::remove_dir_all(backup);
            Ok(())
        }
        Err(error) => {
            if backup.exists() {
                let _ = fs::rename(&backup, product);
            }
            let _ = fs::remove_dir_all(staging);
            Err(error)
        }
    }
}

fn resolve_layout(resource_hint: Option<&Path>) -> io::Result<ProductLayout> {
    let executable = executable_dir()?;
    if has_product_payload(&executable) {
        return Ok(ProductLayout {
            root: executable.clone(),
            state_root: executable,
            mode: "portable-folder",
        });
    }

    let seed = appimage_seed(resource_hint)?;
    let (state_root, mode) = if let Some(appimage) = env::var_os("APPIMAGE") {
        let parent = PathBuf::from(appimage)
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "AppImage directory is unavailable")
            })?;
        (parent.join(PORTABLE_DATA_NAME), "appimage")
    } else {
        (installed_state_root()?, "installed")
    };
    let product = state_root.join("product");
    seed_product(&seed, &product, &state_root)?;
    Ok(ProductLayout {
        root: product,
        state_root,
        mode,
    })
}

fn settings_file(layout: &ProductLayout) -> PathBuf {
    layout.state_root.join("data/launcher-settings.json")
}

fn read_shell_settings(layout: &ProductLayout) -> ShellSettings {
    let current = fs::read_to_string(settings_file(layout)).ok();
    let legacy = fs::read_to_string(layout.state_root.join("data/runtime/linux-shell.json")).ok();
    let Some(object) = current
        .or(legacy)
        .and_then(|source| serde_json::from_str::<Value>(&source).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
    else {
        return ShellSettings::default();
    };
    let legacy_check = object
        .get("updateCheckEnabled")
        .and_then(Value::as_bool)
        .or_else(|| object.get("checkUpdatesAtStartup").and_then(Value::as_bool))
        .unwrap_or(false);
    let product_update_check_enabled = object
        .get("productUpdateCheckEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(legacy_check);
    let engine_update_check_enabled = object
        .get("engineUpdateCheckEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(product_update_check_enabled);
    let install_update_at_next_start = object
        .get("installUpdateAtNextStart")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let pending_update_scope =
        if object.get("pendingUpdateScope").and_then(Value::as_str) == Some("engine") {
            "engine".to_owned()
        } else {
            "product".to_owned()
        };
    let pending_update_manifest_url = object
        .get("pendingUpdateManifestUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let close_behavior = if object.get("closeBehavior").and_then(Value::as_str) == Some("exit") {
        "exit".to_owned()
    } else {
        "tray".to_owned()
    };
    let mut extra = BTreeMap::new();
    for (key, value) in object {
        if !matches!(
            key.as_str(),
            "productUpdateCheckEnabled"
                | "engineUpdateCheckEnabled"
                | "installUpdateAtNextStart"
                | "pendingUpdateScope"
                | "pendingUpdateManifestUrl"
                | "closeBehavior"
        ) {
            extra.insert(key, value);
        }
    }
    ShellSettings {
        product_update_check_enabled,
        engine_update_check_enabled,
        install_update_at_next_start,
        pending_update_scope,
        pending_update_manifest_url,
        close_behavior,
        extra,
    }
}

fn write_settings_bytes_atomic(filename: &Path, payload: &[u8]) -> io::Result<()> {
    if let Some(parent) = filename.parent() {
        fs::create_dir_all(parent)?;
    }
    let seq = SETTINGS_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temporary = filename.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    let write_result = (|| -> io::Result<()> {
        file.write_all(payload)?;
        file.sync_all()
    })();
    drop(file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    if let Err(error) = fs::rename(&temporary, filename) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

fn write_shell_settings(layout: &ProductLayout, settings: &ShellSettings) -> io::Result<()> {
    let _guard = SETTINGS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let filename = settings_file(layout);
    let mut map = fs::read_to_string(&filename)
        .ok()
        .and_then(|source| serde_json::from_str::<Value>(&source).ok())
        .and_then(|value| match value {
            Value::Object(existing) => Some(existing),
            _ => None,
        })
        .unwrap_or_default();
    for (key, value) in &settings.extra {
        map.entry(key.clone()).or_insert_with(|| value.clone());
    }
    map.insert("schemaVersion".to_owned(), Value::from(2));
    map.insert(
        "productUpdateCheckEnabled".to_owned(),
        Value::Bool(settings.product_update_check_enabled),
    );
    map.insert(
        "updateCheckEnabled".to_owned(),
        Value::Bool(settings.product_update_check_enabled),
    );
    map.insert(
        "engineUpdateCheckEnabled".to_owned(),
        Value::Bool(settings.engine_update_check_enabled),
    );
    map.insert(
        "installUpdateAtNextStart".to_owned(),
        Value::Bool(settings.install_update_at_next_start),
    );
    map.insert(
        "pendingUpdateScope".to_owned(),
        Value::String(if settings.pending_update_scope == "engine" {
            "engine".to_owned()
        } else {
            "product".to_owned()
        }),
    );
    if settings.pending_update_manifest_url.is_empty() {
        map.remove("pendingUpdateManifestUrl");
    } else {
        map.insert(
            "pendingUpdateManifestUrl".to_owned(),
            Value::String(settings.pending_update_manifest_url.clone()),
        );
    }
    map.entry("closeBehavior".to_owned()).or_insert_with(|| {
        Value::String(if settings.close_behavior == "exit" {
            "exit".to_owned()
        } else {
            "tray".to_owned()
        })
    });
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(map))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    bytes.push(b'\n');
    write_settings_bytes_atomic(&filename, &bytes)
}

fn preferred_locale(layout: &ProductLayout) -> String {
    if let Ok(locale) = UI_LOCALE.lock() {
        if let Some(value) = locale.as_ref() {
            return value.clone();
        }
    }
    let settings = layout.state_root.join("data/dsh-home/settings.yaml");
    if let Ok(source) = fs::read_to_string(settings) {
        let mut in_locale = false;
        for line in source.lines() {
            let trimmed = line.trim();
            if !line.starts_with(' ') && trimmed.ends_with(':') {
                in_locale = trimmed == "locale:";
                continue;
            }
            if in_locale && trimmed.starts_with("preference:") {
                return trimmed
                    .split_once(':')
                    .map(|(_, value)| normalize_locale(value.trim().trim_matches(['\'', '"'])))
                    .unwrap_or_else(|| "en".to_owned());
            }
        }
    }
    normalize_locale(&env::var("LANG").unwrap_or_default())
}

fn normalize_locale(value: &str) -> String {
    let value = value
        .split(['-', '_', '.'])
        .next()
        .unwrap_or("en")
        .to_ascii_lowercase();
    match value.as_str() {
        "en" | "zh" | "ja" | "es" | "fr" | "de" | "ru" | "pt" => value,
        _ => "en".to_owned(),
    }
}

fn text(layout: &ProductLayout, chinese: &str, english: &str) -> String {
    let language = preferred_locale(layout);
    let dictionaries = NATIVE_LOCALES.get_or_init(|| {
        serde_json::from_str(include_str!("../../../desktop-bridge/locales.json"))
            .expect("checked desktop dictionaries")
    });
    if let Some(value) = dictionaries
        .get(&language)
        .and_then(|entry| entry.get("native"))
        .and_then(|copy| copy.get(english))
        .and_then(Value::as_str)
    {
        return value.to_owned();
    }
    if language == "zh" {
        chinese.to_owned()
    } else {
        english.to_owned()
    }
}

fn output_json(output: &Output) -> Result<Value, String> {
    if !output.status.success() {
        let details = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if details.is_empty() {
            format!("DSH command exited with {}", output.status)
        } else {
            details
        });
    }
    serde_json::from_slice(&output.stdout).map_err(|error| format!("invalid DSH response: {error}"))
}

fn dialog(title: &str, description: &str, level: MessageLevel) {
    MessageDialog::new()
        .set_title(title)
        .set_description(description)
        .set_level(level)
        .set_buttons(MessageButtons::Ok)
        .show();
}

fn is_trusted_product_manifest_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path();
    let Some(rest) = path
        .strip_prefix("/WSL043/DSH-Portable/releases/download/update-channel-stable/")
        .or_else(|| {
            path.strip_prefix("/WSL043/DSH-Portable/releases/download/update-channel-candidate/")
        })
    else {
        return false;
    };
    let Some(version_part) = rest
        .strip_prefix("portable-update-linux-x64-")
        .or_else(|| rest.strip_prefix("portable-update-linux-arm64-"))
        .and_then(|value| value.strip_suffix(".json"))
    else {
        return false;
    };
    Version::parse(version_part).is_ok()
}

fn is_trusted_engine_manifest_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed
            .path()
            .starts_with("/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-")
        && parsed.path().contains("/dsh-core-update-")
        && parsed.path().ends_with(".json")
}

fn check_updates(
    _app: tauri::AppHandle,
    interactive: bool,
    scope: &'static str,
    manifest_url: Option<String>,
) {
    if UPDATE_PROMPT_OPEN.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        let layout = LAYOUT.get().expect("layout is initialized").clone();
        let mut args: Vec<&str> = if interactive {
            vec!["check-update", "--scope", scope, "--json", "--force"]
        } else {
            vec!["check-update", "--scope", scope, "--json"]
        };
        if let Some(ref url) = manifest_url {
            if !url.is_empty() {
                args.push("--update-manifest");
                args.push(url.as_str());
            }
        }
        let result = run_portable_cli(&layout, &args)
            .map_err(|error| error.to_string())
            .and_then(|output| output_json(&output));
        match result {
            Ok(value) if value.get("status").and_then(Value::as_str) == Some("available") => {
                let latest = value.get("latest").and_then(Value::as_str).unwrap_or("new");
                let target = if scope == "engine" {
                    "DeepSeek Harness"
                } else {
                    "DSH-Portable"
                };
                let choice = MessageDialog::new()
                    .set_title(format!("{target} {}", text(&layout, "更新", "update")))
                    .set_description(text(
                        &layout,
                        &format!("发现新版本 {latest}。更新只替换应用组件，会保留会话、设置、插件与工作区。"),
                        &format!("Version {latest} is available. The update keeps sessions, settings, plugins, and the workspace."),
                    ))
                    .set_level(MessageLevel::Info)
                    .set_buttons(MessageButtons::YesNoCancel)
                    .show();
                if choice == MessageDialogResult::Yes {
                    let mut settings = read_shell_settings(&layout);
                    settings.install_update_at_next_start = true;
                    settings.pending_update_scope = scope.to_owned();
                    settings.pending_update_manifest_url = manifest_url.unwrap_or_default();
                    match write_shell_settings(&layout, &settings) {
                        Ok(()) => dialog(
                            PRODUCT_NAME,
                            &text(
                                &layout,
                                "已安排在下次启动前更新。当前任务不会被中断。",
                                "The update will install before the next launch. The current task will not be interrupted.",
                            ),
                            MessageLevel::Info,
                        ),
                        Err(error) => dialog(PRODUCT_NAME, &error.to_string(), MessageLevel::Error),
                    }
                } else if choice == MessageDialogResult::Cancel {
                    let _ =
                        run_portable_cli(&layout, &["ignore-update", "--scope", scope, "--json"]);
                } else {
                    let _ =
                        run_portable_cli(&layout, &["defer-update", "--scope", scope, "--json"]);
                }
            }
            Ok(value)
                if interactive
                    && value.get("status").and_then(Value::as_str) == Some("current") =>
            {
                dialog(
                    PRODUCT_NAME,
                    &text(&layout, "已经是最新版本。", "You are up to date."),
                    MessageLevel::Info,
                );
            }
            Ok(value)
                if interactive
                    && value.get("status").and_then(Value::as_str) == Some("core-incompatible") =>
            {
                dialog(
                    PRODUCT_NAME,
                    &text(
                        &layout,
                        "这个内核需要更新版本的 DSH-Portable 才能使用。请先更新 DSH-Portable，再选择这个内核；也可以先在更新设置里选用适合当前版本的内核。",
                        "This core needs a newer DSH-Portable. Update DSH-Portable first, then choose this core; or pick a core that fits this version in update settings.",
                    ),
                    MessageLevel::Info,
                );
            }
            Ok(value)
                if interactive
                    && value.get("status").and_then(Value::as_str)
                        == Some("product-core-mismatch") =>
            {
                dialog(
                    PRODUCT_NAME,
                    &text(
                        &layout,
                        "此便携更新包无法保留当前 DSH 内核，更新已停止。",
                        "This Portable package cannot keep your current DSH core. The update was blocked.",
                    ),
                    MessageLevel::Info,
                );
            }
            Ok(value)
                if value.get("status").and_then(Value::as_str) == Some("full-package-required") =>
            {
                let latest = value.get("latest").and_then(Value::as_str).unwrap_or("new");
                let choice = MessageDialog::new()
                    .set_title(text(&layout, "DSH-Portable 更新", "DSH-Portable update"))
                    .set_description(text(
                        &layout,
                        &format!("版本 {latest} 需要完整升级。当前版本可以继续使用。"),
                        &format!("Version {latest} requires a complete upgrade. You can keep using this version."),
                    ))
                    .set_level(MessageLevel::Info)
                    .set_buttons(MessageButtons::YesNoCancel)
                    .show();
                if choice == MessageDialogResult::Cancel {
                    let _ =
                        run_portable_cli(&layout, &["ignore-update", "--scope", scope, "--json"]);
                } else if choice == MessageDialogResult::No {
                    let _ =
                        run_portable_cli(&layout, &["defer-update", "--scope", scope, "--json"]);
                } else {
                    let release_url = value
                        .get("releaseUrl")
                        .and_then(Value::as_str)
                        .filter(|url| {
                            url.starts_with("https://github.com/WSL043/DSH-Portable/releases/tag/v")
                        })
                        .unwrap_or("https://github.com/WSL043/DSH-Portable/releases");
                    dialog(PRODUCT_NAME, release_url, MessageLevel::Info);
                }
            }
            Ok(_) => {}
            Err(error) if interactive => dialog(PRODUCT_NAME, &error, MessageLevel::Error),
            Err(_) => {}
        }
        UPDATE_PROMPT_OPEN.store(false, Ordering::SeqCst);
    });
}

fn stop_and_exit(app: tauri::AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        if let Some(layout) = LAYOUT.get() {
            let _ = run_portable_cli(layout, &["stop", "--json"]);
        }
        app.exit(0);
    });
}

fn trusted_application_window(window: &tauri::WebviewWindow) -> bool {
    window
        .url()
        .ok()
        .is_some_and(|url| trusted_loopback_url(&url))
}

fn trusted_loopback_url(url: &Url) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        && url.port().is_some_and(|port| (3080..=3180).contains(&port))
}

fn http_loopback_url(url: &Url) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        && url.port().is_some()
}

fn is_trusted_loopback_blob_url(url: &Url) -> bool {
    url.scheme() == "blob"
        && Url::parse(url.path())
            .ok()
            .is_some_and(|inner| trusted_loopback_url(&inner))
}

fn is_internal_webview_url(url: &Url) -> bool {
    url.as_str() == "about:blank"
        || url.as_str() == "about:srcdoc"
        || url.scheme() == "tauri"
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"))
        || trusted_loopback_url(url)
        || is_trusted_loopback_blob_url(url)
}

fn open_external_url(url: &Url) {
    let is_loopback_host = matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
    );
    if !matches!(url.scheme(), "http" | "https") || is_loopback_host {
        return;
    }
    let href = url.as_str().to_owned();
    thread::spawn(move || {
        let opened = Command::new("gio")
            .args(["open", "--", &href])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .is_ok();
        if !opened {
            let _ = Command::new("xdg-open")
                .arg(&href)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    });
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port() == right.port()
}

fn validated_reconnect_url(window: &tauri::WebviewWindow, value: &Value) -> Result<Url, ()> {
    let raw = value.get("url").and_then(Value::as_str).ok_or(())?;
    let target = Url::parse(raw).map_err(|_| ())?;
    if !http_loopback_url(&target) || target.query().is_none() {
        return Err(());
    }
    let current = window.url().map_err(|_| ())?;
    if !trusted_loopback_url(&current) || !same_origin(&current, &target) {
        return Err(());
    }
    Ok(target)
}

fn auth_recovery_test_enabled() -> bool {
    env::var(AUTH_RECOVERY_TEST_ENV).ok().as_deref() == Some("1")
}

fn ready_probe_test_enabled() -> bool {
    env::var(READY_PROBE_TEST_ENV).ok().as_deref() == Some("1")
}

fn auth_recovery_test_url(mut url: Url) -> Url {
    if auth_recovery_test_enabled() {
        url.set_path("/");
        url.set_query(Some("token=dsh-portable-test-invalid"));
    }
    url
}

fn show_auth_recovery_error(window: &tauri::WebviewWindow, layout: &ProductLayout) {
    let message = serde_json::to_string(&text(
        layout,
        "工作台重新连接失败，请重试。",
        "Workspace reconnect failed. Please try again.",
    ))
    .unwrap_or_else(|_| "\"Workspace reconnect failed. Please try again.\"".to_owned());
    let _ = window.eval(format!(
        "globalThis.__DSH_PORTABLE_AUTH_RECOVERY__?.showError?.({message});"
    ));
}

fn request_id(message: &Value, prefix: &str) -> Option<String> {
    let value = message.get("requestId")?.as_str()?;
    let suffix = value.strip_prefix(prefix)?;
    if suffix.is_empty()
        || suffix.len() > 96
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return None;
    }
    Some(value.to_owned())
}

fn bridge_result(kind: &str, request_id: String) -> serde_json::Map<String, Value> {
    serde_json::Map::from_iter([
        ("type".to_owned(), Value::String(kind.to_owned())),
        ("schemaVersion".to_owned(), Value::from(1)),
        ("requestId".to_owned(), Value::String(request_id)),
    ])
}

fn save_launcher_preferences(layout: &ProductLayout, message: &Value) -> Result<(), String> {
    let _guard = SETTINGS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let filename = settings_file(layout);
    let mut value = fs::read_to_string(&filename)
        .ok()
        .and_then(|source| serde_json::from_str::<Value>(&source).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Default::default()));
    let object = value
        .as_object_mut()
        .expect("settings object was initialized");
    object.insert("schemaVersion".to_owned(), Value::from(2));
    for key in [
        "productUpdateCheckEnabled",
        "engineUpdateCheckEnabled",
        "taskNotificationsEnabled",
    ] {
        if let Some(flag) = message.get(key).and_then(Value::as_bool) {
            object.insert(key.to_owned(), Value::Bool(flag));
        }
    }
    if message
        .get("productUpdateCheckEnabled")
        .and_then(Value::as_bool)
        .is_none()
    {
        if let Some(legacy_flag) = message.get("updateCheckEnabled").and_then(Value::as_bool) {
            object.insert(
                "productUpdateCheckEnabled".to_owned(),
                Value::Bool(legacy_flag),
            );
        }
    }
    if let Some(close_behavior) = message
        .get("closeBehavior")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "tray" | "exit"))
    {
        object.insert(
            "closeBehavior".to_owned(),
            Value::String(close_behavior.to_owned()),
        );
    }
    if let Some(keep_cache) = message
        .get("keepCacheInPortableFolder")
        .and_then(Value::as_bool)
    {
        object.insert(
            "keepCacheInPortableFolder".to_owned(),
            Value::Bool(keep_cache),
        );
    }
    if let Some(mirror_field) = message.get("customUpdateMirror") {
        if mirror_field.is_null() {
            object.insert(
                "customUpdateMirror".to_owned(),
                Value::String(String::new()),
            );
        } else if let Some(raw_mirror) = mirror_field.as_str() {
            if let Some(normalized) = normalize_custom_update_mirror(raw_mirror) {
                object.insert("customUpdateMirror".to_owned(), Value::String(normalized));
            }
        }
    }
    object.insert("updateChannel".to_owned(), Value::from("stable"));
    if let Some(field) = object.get("productUpdateCheckEnabled").cloned() {
        object.insert("updateCheckEnabled".to_owned(), field);
    }
    let payload = format!(
        "{}\n",
        serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?
    );
    write_settings_bytes_atomic(&filename, payload.as_bytes()).map_err(|error| error.to_string())
}

fn exact_relaunch_executable() -> Result<PathBuf, String> {
    if let Some(appimage) = env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(appimage));
    }
    env::current_exe().map_err(|error| error.to_string())
}

fn schedule_linux_relaunch() -> Result<(), String> {
    let executable = exact_relaunch_executable()?;
    Command::new("/bin/sh")
        .args([
            "-c",
            "while kill -0 \"$1\" 2>/dev/null; do sleep 0.1; done; exec \"$2\" --skip-update-check",
            "dsh-portable-restart",
        ])
        .arg(std::process::id().to_string())
        .arg(executable)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn restart_linux_host(app: tauri::AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        if let Some(layout) = LAYOUT.get() {
            let stopped = run_portable_cli(layout, &["stop", "--json"])
                .ok()
                .is_some_and(|output| output.status.success());
            if stopped && schedule_linux_relaunch().is_ok() {
                app.exit(0);
                return;
            }
        }
        QUITTING.store(false, Ordering::SeqCst);
        dialog(
            PRODUCT_NAME,
            &text(
                LAYOUT.get().expect("layout is initialized"),
                "无法安全重启 DSH-Portable。当前程序仍保持打开。",
                "DSH-Portable could not restart safely. The current app remains open.",
            ),
            MessageLevel::Error,
        );
    });
}

fn import_data_and_restart(app: tauri::AppHandle, message: &Value) -> Result<(), String> {
    if HAS_RUNNING_SESSION.load(Ordering::SeqCst) {
        return Err("A task is still running. The data package was not imported.".to_owned());
    }
    let input = PathBuf::from(
        message
            .get("input")
            .and_then(Value::as_str)
            .ok_or("input is missing")?,
    );
    if !input.is_absolute() || !input.is_file() {
        return Err("the data package does not exist".to_owned());
    }
    let conflict = message
        .get("conflict")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if !matches!(conflict.as_str(), "keep" | "replace") {
        return Err("invalid import conflict policy".to_owned());
    }
    let password = message
        .get("password")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if !password.is_empty() && password.len() < 8 {
        return Err("password must contain at least 8 characters".to_owned());
    }
    if QUITTING.swap(true, Ordering::SeqCst) {
        return Err("the app is already closing".to_owned());
    }
    thread::spawn(move || {
        let layout = LAYOUT.get().expect("layout is initialized");
        let mut password_file = None;
        let mut backend_was_stopped = false;
        let outcome = (|| -> Result<(), String> {
            let stopped =
                run_portable_cli(layout, &["stop", "--json"]).map_err(|error| error.to_string())?;
            if !stopped.status.success() {
                return Err(String::from_utf8_lossy(&stopped.stderr).into_owned());
            }
            backend_was_stopped = true;
            let input_string = input.to_string_lossy().into_owned();
            let mut owned = vec![
                "restore-data".to_owned(),
                "--input".to_owned(),
                input_string,
                "--conflict".to_owned(),
                conflict,
                "--json".to_owned(),
            ];
            if !password.is_empty() {
                let runtime = layout.state_root.join("data/runtime");
                fs::create_dir_all(&runtime).map_err(|error| error.to_string())?;
                let target = runtime.join(format!(
                    "import-password-{}-{}.txt",
                    std::process::id(),
                    thread_id()
                ));
                let mut password_stream = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&target)
                    .map_err(|error| error.to_string())?;
                password_stream
                    .write_all(password.as_bytes())
                    .map_err(|error| error.to_string())?;
                drop(password_stream);
                password_file = Some(target.clone());
                owned.extend([
                    "--password-file".to_owned(),
                    target.to_string_lossy().into_owned(),
                ]);
            }
            let borrowed: Vec<&str> = owned.iter().map(String::as_str).collect();
            let imported =
                run_portable_cli(layout, &borrowed).map_err(|error| error.to_string())?;
            if !imported.status.success() {
                return Err(String::from_utf8_lossy(&imported.stderr).into_owned());
            }
            schedule_linux_relaunch()
        })();
        if let Some(filename) = password_file {
            let _ = fs::remove_file(filename);
        }
        match outcome {
            Ok(()) => app.exit(0),
            Err(error) => {
                dialog(PRODUCT_NAME, &error, MessageLevel::Error);
                if backend_was_stopped && schedule_linux_relaunch().is_ok() {
                    app.exit(0);
                } else {
                    QUITTING.store(false, Ordering::SeqCst);
                }
            }
        }
    });
    Ok(())
}

fn thread_id() -> String {
    format!("{:?}", thread::current().id())
        .replace('(', "")
        .replace(')', "")
}

#[tauri::command]
async fn portable_host_message(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    message: Value,
) -> Result<Option<Value>, String> {
    if !trusted_application_window(&window)
        || message.get("schemaVersion").and_then(Value::as_u64) != Some(1)
    {
        return Err("untrusted Portable host request".to_owned());
    }
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    let layout = LAYOUT.get().ok_or("Portable layout is unavailable")?;
    match kind {
        "dsh-portable/preferences" => {
            save_launcher_preferences(layout, &message)?;
            Ok(None)
        }
        "dsh-portable/state" => {
            let next = normalize_locale(
                message
                    .get("locale")
                    .and_then(Value::as_str)
                    .unwrap_or("en"),
            );
            let changed = if let Ok(mut current) = UI_LOCALE.lock() {
                if current.as_ref() == Some(&next) {
                    false
                } else {
                    *current = Some(next);
                    true
                }
            } else {
                false
            };
            if changed {
                setup_tray(window.app_handle(), layout).map_err(|error| error.to_string())?;
            }
            HAS_RUNNING_SESSION.store(
                message
                    .get("hasRunningSession")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                Ordering::SeqCst,
            );
            Ok(None)
        }
        "dsh-portable/reconnect-workspace" => {
            let reconnect_window = window.clone();
            let reconnect_layout = layout.clone();
            thread::spawn(move || {
                let result =
                    run_portable_cli(&reconnect_layout, &["start", "--no-browser", "--json"])
                        .map_err(|_| ())
                        .and_then(|output| output_json(&output).map_err(|_| ()))
                        .and_then(|value| validated_reconnect_url(&reconnect_window, &value));
                match result {
                    Ok(url) => {
                        if reconnect_window.navigate(url).is_err() {
                            show_auth_recovery_error(&reconnect_window, &reconnect_layout);
                        }
                    }
                    Err(()) => {
                        show_auth_recovery_error(&reconnect_window, &reconnect_layout);
                    }
                }
            });
            Ok(None)
        }
        "dsh-portable/auth-recovery-ready" => {
            if auth_recovery_test_enabled() {
                let mut stdout = io::stdout().lock();
                let _ = writeln!(stdout, "{AUTH_RECOVERY_TEST_MARKER}");
                let _ = stdout.flush();
            } else if ready_probe_test_enabled() {
                let mut stdout = io::stdout().lock();
                let _ = writeln!(stdout, "{READY_PROBE_TEST_MARKER}");
                let _ = stdout.flush();
            }
            Ok(None)
        }
        "dsh-portable/pick-directory" => {
            let id = request_id(&message, "workspace-").ok_or("invalid request id")?;
            let mut result = bridge_result("dsh-portable/pick-directory-result", id);
            match AsyncFileDialog::new()
                .set_directory(layout.state_root.join("workspace"))
                .pick_folder()
                .await
            {
                Some(handle) => {
                    result.insert(
                        "path".to_owned(),
                        Value::String(handle.path().to_string_lossy().into_owned()),
                    );
                }
                None => {
                    result.insert("cancelled".to_owned(), Value::Bool(true));
                }
            }
            Ok(Some(Value::Object(result)))
        }
        "dsh-portable/pick-data-export" => {
            let id = request_id(&message, "data-export-").ok_or("invalid request id")?;
            let export_kind = message.get("kind").and_then(Value::as_str).unwrap_or("");
            if !matches!(export_kind, "standard" | "private" | "support") {
                return Err("invalid export kind".to_owned());
            }
            let support = export_kind == "support";
            let prefix = if support {
                "DSH-Portable-support"
            } else if export_kind == "private" {
                "DSH-Portable-private"
            } else {
                "DSH-Portable-data"
            };
            let extension = if support { "json" } else { "dshdata" };
            let mut result = bridge_result("dsh-portable/pick-data-export-result", id);
            match AsyncFileDialog::new()
                .add_filter(
                    if support {
                        "JSON support report"
                    } else {
                        "DSH-Portable data package"
                    },
                    &[extension],
                )
                .set_file_name(format!("{prefix}.{extension}"))
                .save_file()
                .await
            {
                Some(handle) => {
                    result.insert(
                        "path".to_owned(),
                        Value::String(handle.path().to_string_lossy().into_owned()),
                    );
                }
                None => {
                    result.insert("cancelled".to_owned(), Value::Bool(true));
                }
            }
            Ok(Some(Value::Object(result)))
        }
        "dsh-portable/pick-data-import" => {
            let id = request_id(&message, "data-import-").ok_or("invalid request id")?;
            let mut result = bridge_result("dsh-portable/pick-data-import-result", id);
            match AsyncFileDialog::new()
                .add_filter("DSH-Portable data package", &["dshdata"])
                .pick_file()
                .await
            {
                Some(handle) => {
                    result.insert(
                        "path".to_owned(),
                        Value::String(handle.path().to_string_lossy().into_owned()),
                    );
                }
                None => {
                    result.insert("cancelled".to_owned(), Value::Bool(true));
                }
            }
            Ok(Some(Value::Object(result)))
        }
        "dsh-portable/open-update" => {
            let scope = match message.get("scope").and_then(Value::as_str) {
                Some("product") => "product",
                Some("engine") => "engine",
                _ => return Err("invalid update scope".to_owned()),
            };
            if message.get("offline").and_then(Value::as_bool) == Some(true)
                || message.get("downloadFiles").and_then(Value::as_bool) == Some(true)
            {
                return Err("unsupported update mode".to_owned());
            }
            let manifest_url = message
                .get("manifestUrl")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            if let Some(ref url) = manifest_url {
                let trusted = if scope == "engine" {
                    is_trusted_engine_manifest_url(url)
                } else {
                    is_trusted_product_manifest_url(url)
                };
                if !trusted {
                    return Err("untrusted update manifest URL".to_owned());
                }
            }
            check_updates(app, true, scope, manifest_url);
            Ok(None)
        }
        "dsh-portable/import-data" => {
            let id = request_id(&message, "data-import-run-");
            match import_data_and_restart(app, &message) {
                Ok(()) => {
                    if let Some(request_id) = id {
                        let mut result = bridge_result("dsh-portable/import-data", request_id);
                        result.insert("ok".to_owned(), Value::Bool(true));
                        Ok(Some(Value::Object(result)))
                    } else {
                        Ok(None)
                    }
                }
                Err(error) => {
                    if let Some(request_id) = id {
                        let mut result = bridge_result("dsh-portable/import-data", request_id);
                        result.insert("ok".to_owned(), Value::Bool(false));
                        result.insert("error".to_owned(), Value::String(error));
                        Ok(Some(Value::Object(result)))
                    } else {
                        Err(error)
                    }
                }
            }
        }
        "dsh-portable/restart-host" => {
            let id = request_id(&message, "host-restart-").ok_or("invalid request id")?;
            let mut result = bridge_result("dsh-portable/restart-host-result", id);
            if QUITTING.load(Ordering::SeqCst) {
                result.insert("ok".to_owned(), Value::Bool(false));
                result.insert(
                    "error".to_owned(),
                    Value::String("The app is already closing.".to_owned()),
                );
            } else if HAS_RUNNING_SESSION.load(Ordering::SeqCst) {
                result.insert("ok".to_owned(), Value::Bool(false));
                result.insert("error".to_owned(), Value::String("A task is still running. Restart after it finishes; the current task was not interrupted.".to_owned()));
            } else {
                result.insert("ok".to_owned(), Value::Bool(true));
                let app = app.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(150));
                    restart_linux_host(app);
                });
            }
            Ok(Some(Value::Object(result)))
        }
        _ => Err("unsupported Portable host request".to_owned()),
    }
}

fn open_dsh_terminal(layout: &ProductLayout) -> Result<(), String> {
    let helper = layout.root.join("launcher/dsh-terminal");
    if !helper.is_file() {
        return Err(text(
            layout,
            "便携终端文件缺失，请重新下载并完整解压。",
            "The Portable terminal is missing. Download and extract the package again.",
        ));
    }

    let candidates: [(&str, &[&str]); 8] = [
        ("xdg-terminal-exec", &["--"]),
        ("x-terminal-emulator", &["-e"]),
        ("gnome-terminal", &["--"]),
        ("kgx", &["--"]),
        ("konsole", &["-e"]),
        ("xterm", &["-e"]),
        ("kitty", &[]),
        ("alacritty", &["-e"]),
    ];
    let mut last_error = None;
    for (program, prefix) in candidates {
        let mut command = Command::new(program);
        command
            .args(prefix)
            .arg(&helper)
            .current_dir(&layout.root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        match command.spawn() {
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => last_error = Some(format!("{program}: {error}")),
        }
    }
    Err(last_error.unwrap_or_else(|| {
        text(
            layout,
            "未找到可用的终端程序。仍可在便携目录运行 ./dsh。",
            "No supported terminal application was found. You can still run ./dsh from the Portable folder.",
        )
    }))
}

fn setup_tray(app: &tauri::AppHandle, layout: &ProductLayout) -> tauri::Result<()> {
    let open = MenuItem::with_id(
        app,
        "open",
        text(layout, "打开 DeepSeek-Herness", "Open DeepSeek-Herness"),
        true,
        None::<&str>,
    )?;
    let update = MenuItem::with_id(
        app,
        "check-product-update",
        text(
            layout,
            "检查 DSH-Portable 更新",
            "Check DSH-Portable Updates",
        ),
        true,
        None::<&str>,
    )?;
    let engine_update = MenuItem::with_id(
        app,
        "check-engine-update",
        text(
            layout,
            "检查 DeepSeek Harness 更新",
            "Check DeepSeek Harness Updates",
        ),
        true,
        None::<&str>,
    )?;
    let startup = CheckMenuItem::with_id(
        app,
        "startup-update",
        text(layout, "启动时检查更新", "Check for updates at startup"),
        true,
        {
            let settings = read_shell_settings(layout);
            settings.product_update_check_enabled && settings.engine_update_check_enabled
        },
        None::<&str>,
    )?;
    let terminal = MenuItem::with_id(
        app,
        "dsh-terminal",
        text(layout, "DSH 终端", "DSH Terminal"),
        true,
        None::<&str>,
    )?;
    let restart = MenuItem::with_id(
        app,
        "restart",
        text(layout, "重启", "Restart"),
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        text(layout, "退出", "Quit"),
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &update,
            &engine_update,
            &startup,
            &terminal,
            &restart,
            &quit,
        ],
    )?;
    if let Some(tray) = app.tray_by_id("portable") {
        tray.set_menu(Some(menu))?;
        return Ok(());
    }
    TrayIconBuilder::with_id("portable")
        .icon(
            app.default_window_icon()
                .expect("bundle icon is configured")
                .clone(),
        )
        .tooltip(PRODUCT_NAME)
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "check-product-update" => check_updates(app.clone(), true, "product", None),
            "check-engine-update" => check_updates(app.clone(), true, "engine", None),
            "startup-update" => {
                if let Some(layout) = LAYOUT.get() {
                    let mut settings = read_shell_settings(layout);
                    let checked = !(settings.product_update_check_enabled && settings.engine_update_check_enabled);
                    settings.product_update_check_enabled = checked;
                    settings.engine_update_check_enabled = checked;
                    let _ = write_shell_settings(layout, &settings);
                }
            }
            "dsh-terminal" => {
                if let Some(layout) = LAYOUT.get() {
                    if let Err(error) = open_dsh_terminal(layout) {
                        dialog(PRODUCT_NAME, &error, MessageLevel::Error);
                    }
                }
            }
            "restart" => {
                // The same restart the plugin market asks for. A running task is never interrupted.
                if HAS_RUNNING_SESSION.load(Ordering::SeqCst) {
                    if let Some(layout) = LAYOUT.get() {
                        dialog(
                            PRODUCT_NAME,
                            &text(
                                layout,
                                "任务仍在运行；完成后再重启即可，当前任务不会被中断。",
                                "A task is still running. Restart after it finishes; the current task was not interrupted.",
                            ),
                            MessageLevel::Info,
                        );
                    }
                } else {
                    restart_linux_host(app.clone());
                }
            }
            "quit" => stop_and_exit(app.clone()),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                ..
            } = event
            {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)?;
    Ok(())
}

fn apply_pending_update(layout: &ProductLayout) -> Result<(), String> {
    let mut settings = read_shell_settings(layout);
    if !settings.install_update_at_next_start {
        return Ok(());
    }
    let manifest_trusted = !settings.pending_update_manifest_url.is_empty()
        && if settings.pending_update_scope == "engine" {
            is_trusted_engine_manifest_url(&settings.pending_update_manifest_url)
        } else {
            is_trusted_product_manifest_url(&settings.pending_update_manifest_url)
        };
    let output = if manifest_trusted {
        run_portable_cli(
            layout,
            &[
                "update",
                "--scope",
                settings.pending_update_scope.as_str(),
                "--json",
                "--no-browser",
                "--update-manifest",
                settings.pending_update_manifest_url.as_str(),
            ],
        )
    } else {
        run_portable_cli(
            layout,
            &[
                "update",
                "--scope",
                settings.pending_update_scope.as_str(),
                "--json",
                "--no-browser",
            ],
        )
    };
    output
        .map_err(|error| error.to_string())
        .and_then(|output| output_json(&output))?;
    settings.install_update_at_next_start = false;
    settings.pending_update_manifest_url.clear();
    write_shell_settings(layout, &settings).map_err(|error| error.to_string())?;
    Ok(())
}

fn start_dsh(app: tauri::AppHandle) {
    thread::spawn(move || {
        let layout = LAYOUT.get().expect("layout is initialized").clone();
        if let Err(error) = apply_pending_update(&layout) {
            dialog(
                PRODUCT_NAME,
                &format!("{}\n\n{error}", text(&layout, "更新未能安装，已继续启动当前版本。", "The update could not be installed. The current version will start instead.")),
                MessageLevel::Error,
            );
        }
        let result = run_portable_cli(&layout, &["start", "--no-browser", "--json"])
            .map_err(|error| error.to_string())
            .and_then(|output| output_json(&output));
        match result {
            Ok(value) => {
                if let Some(url) = value.get("url").and_then(Value::as_str) {
                    if let (Some(window), Ok(url)) =
                        (app.get_webview_window("main"), Url::parse(url))
                    {
                        let _ = window.navigate(auth_recovery_test_url(url));
                    }
                }
                let update_settings = read_shell_settings(&layout);
                if env::var_os("DSH_PORTABLE_SKIP_UPDATE_CHECK").is_none()
                    && (update_settings.product_update_check_enabled
                        || update_settings.engine_update_check_enabled)
                {
                    thread::sleep(Duration::from_secs(2));
                    if update_settings.product_update_check_enabled {
                        check_updates(app.clone(), false, "product", None);
                    }
                    if update_settings.engine_update_check_enabled {
                        let engine_app = app.clone();
                        thread::spawn(move || {
                            for _ in 0..300 {
                                if !UPDATE_PROMPT_OPEN.load(Ordering::SeqCst) {
                                    check_updates(engine_app, false, "engine", None);
                                    return;
                                }
                                thread::sleep(Duration::from_millis(100));
                            }
                        });
                    }
                }
            }
            Err(error) => {
                if let Some(window) = app.get_webview_window("main") {
                    let heading = serde_json::to_string(&text(
                        &layout,
                        "DeepSeek Harness 无法启动",
                        "DeepSeek Harness could not start",
                    ))
                    .unwrap_or_else(|_| "\"DeepSeek Harness could not start\"".into());
                    let encoded = serde_json::to_string(&error)
                        .unwrap_or_else(|_| "\"DSH failed to start\"".into());
                    let _ = window.eval(format!(
                        "document.querySelector('.bar').style.display='none';document.getElementById('status').textContent={heading};const e=document.getElementById('error');e.style.display='block';e.textContent={encoded};"
                    ));
                }
            }
        }
    });
}

fn run_dsh_passthrough(layout: &ProductLayout, args: &[String]) -> i32 {
    let node = layout.root.join("runtime/node/bin/node");
    let cli = layout.root.join("launcher/dsh-cli.mjs");
    match Command::new(node)
        .arg(cli)
        .args(args)
        .env("DSH_PORTABLE", "1")
        .env("DSH_PORTABLE_STATE_ROOT", &layout.state_root)
        .status()
    {
        Ok(status) => status.code().unwrap_or(1),
        Err(error) => {
            eprintln!("DSH command failed: {error}");
            1
        }
    }
}

fn main() {
    // Must run before any thread (Tauri, WebKit network process, portable CLI children) starts.
    ensure_loopback_proxy_bypass();
    let args: Vec<String> = env::args().skip(1).collect();
    let direct_mode = args
        .first()
        .is_some_and(|arg| arg == "dsh" || arg == "--diagnostic-root-json");
    let bundled_payload = executable_dir()
        .ok()
        .as_deref()
        .is_some_and(has_product_payload)
        || env::var_os("APPDIR").is_some();
    if direct_mode && bundled_payload {
        let layout = resolve_layout(None).expect("portable layout could not be resolved");
        if args.first().is_some_and(|arg| arg == "dsh") {
            std::process::exit(run_dsh_passthrough(&layout, &args[1..]));
        }
        if args
            .first()
            .is_some_and(|arg| arg == "--diagnostic-root-json")
        {
            println!("{}", serde_json::to_string(&layout).unwrap());
            return;
        }
    }

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![portable_host_message])
        .setup(move |app| {
            let resource_dir = app.path().resource_dir()?;
            let layout = resolve_layout(Some(&resource_dir))?;
            if args.first().is_some_and(|arg| arg == "dsh") {
                std::process::exit(run_dsh_passthrough(&layout, &args[1..]));
            }
            if args
                .first()
                .is_some_and(|arg| arg == "--diagnostic-root-json")
            {
                println!("{}", serde_json::to_string(&layout).unwrap());
                app.handle().exit(0);
                return Ok(());
            }
            let initialization_script = build_initialization_script();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .initialization_script(initialization_script)
                .disable_drag_drop_handler()
                .on_navigation(|url| {
                    if is_internal_webview_url(url) {
                        return true;
                    }
                    open_external_url(url);
                    false
                })
                .on_new_window(|url, _features| {
                    if !is_internal_webview_url(&url) {
                        open_external_url(&url);
                    }
                    NewWindowResponse::Deny
                })
                .on_download(|_webview, event| match event {
                    DownloadEvent::Requested { url, destination } => {
                        let allowed = trusted_loopback_url(&url)
                            || is_trusted_loopback_blob_url(&url)
                            || url.scheme() == "data";
                        if !allowed {
                            return false;
                        }
                        if !destination.is_absolute() {
                            let fallback_dir = env::var_os("XDG_DOWNLOAD_DIR")
                                .map(PathBuf::from)
                                .or_else(|| {
                                    env::var_os("HOME")
                                        .map(|home| PathBuf::from(home).join("Downloads"))
                                })
                                .unwrap_or_else(env::temp_dir);
                            let _ = fs::create_dir_all(&fallback_dir);
                            let file_name = destination
                                .file_name()
                                .filter(|name| !name.is_empty())
                                .map(PathBuf::from)
                                .unwrap_or_else(|| PathBuf::from("download"));
                            *destination = fallback_dir.join(file_name);
                        } else if let Some(parent) = destination.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        true
                    }
                    DownloadEvent::Finished { .. } => true,
                    _ => true,
                })
                .title(PRODUCT_NAME)
                .inner_size(1280.0, 820.0)
                .min_inner_size(900.0, 620.0)
                .center()
                .build()?;
            LAYOUT.set(layout.clone()).map_err(|_| {
                io::Error::new(io::ErrorKind::AlreadyExists, "layout already initialized")
            })?;
            setup_tray(&app.handle(), &layout)?;
            start_dsh(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !QUITTING.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let exit_on_close = LAYOUT
                        .get()
                        .is_some_and(|layout| read_shell_settings(layout).close_behavior == "exit");
                    if exit_on_close {
                        stop_and_exit(window.app_handle().clone());
                    } else {
                        let _ = window.hide();
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("DeepSeek-Herness could not initialize")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. })
                && !QUITTING.load(Ordering::SeqCst)
            {
                stop_and_exit(app.clone());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_url_trust_boundary_matches_cross_language_corpus() {
        let accepted = [
            ("", ""),
            ("   ", ""),
            ("https://mirror.example.com", "https://mirror.example.com/"),
            ("https://mirror.example.com/", "https://mirror.example.com/"),
            (
                "https://mirror.example.com/sub/path",
                "https://mirror.example.com/sub/path/",
            ),
            (
                "https://mirror.example.com:8443/prefix/",
                "https://mirror.example.com:8443/prefix/",
            ),
            ("http://127.0.0.1:8080", "http://127.0.0.1:8080/"),
            ("http://127.0.0.1:8080/m", "http://127.0.0.1:8080/m/"),
            ("http://localhost:9000/", "http://localhost:9000/"),
            ("http://[::1]:7890/p", "http://[::1]:7890/p/"),
            ("http://[::1]/", "http://[::1]/"),
            ("http://[0:0:0:0:0:0:0:1]:7890/p", "http://[::1]:7890/p/"),
        ];
        for (input, expected) in accepted {
            assert_eq!(
                normalize_custom_update_mirror(input).as_deref(),
                Some(expected),
                "expected {input:?} to normalize to {expected:?}"
            );
        }

        let rejected = [
            "https://mirror.example.com/?",
            "https://mirror.example.com/#",
            "https://mirror.example.com/?a=1",
            "https://mirror.example.com/#frag",
            "https://@mirror.example.com/",
            "https://:@mirror.example.com/",
            "https://user:pass@mirror.example.com/",
            "https://user@mirror.example.com/",
            "http://evil.example.com/",
            "http://127.0.0.2:8080/",
            "http://0.0.0.0:8080/",
            "http://localhost.evil.com:8080/",
            "http://127.0.0.1.nip.io:8080/",
            "http://[::ffff:127.0.0.1]:8080/",
            "https://mirror.example.com/has space/",
            "https://mirror.example.com/\tfoo/",
            "https://mirror.example.com/\u{0007}bell/",
            "ftp://mirror.example.com/",
            "file:///C:/Windows/System32",
            "javascript:alert(1)",
            "not a url",
        ];
        for input in rejected {
            assert_eq!(
                normalize_custom_update_mirror(input),
                None,
                "expected {input:?} to be rejected"
            );
        }
    }

    #[test]
    fn loopback_no_proxy_merge_is_idempotent_and_case_insensitive() {
        assert_eq!(merge_loopback_no_proxy(""), "127.0.0.1,localhost,::1");
        assert_eq!(
            merge_loopback_no_proxy("127.*, LOCALHOST "),
            "127.*,LOCALHOST,127.0.0.1,::1"
        );
        let once = merge_loopback_no_proxy("*.local,127.*");
        assert_eq!(merge_loopback_no_proxy(&once), once);
    }

    #[test]
    fn atomic_settings_writers_preserve_unknown_keys_and_leave_no_temp_files() {
        let dir = env::temp_dir().join(format!("dsh-linux-settings-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).unwrap();
        let layout = ProductLayout {
            root: dir.clone(),
            state_root: dir.clone(),
            mode: "portable-folder",
        };
        fs::write(
            settings_file(&layout),
            "{\"futureKey\":\"preserve-me\",\"productUpdateCheckEnabled\":true}\n",
        )
        .unwrap();

        let msg = serde_json::json!({
            "closeBehavior": "exit",
            "customUpdateMirror": "https://mirror.example.com/dsh",
            "keepCacheInPortableFolder": true
        });
        save_launcher_preferences(&layout, &msg).unwrap();

        let malformed = serde_json::json!({
            "productUpdateCheckEnabled": "not-a-bool",
            "closeBehavior": "invalid-mode",
            "customUpdateMirror": "http://evil.example.com/"
        });
        save_launcher_preferences(&layout, &malformed).unwrap();

        let mut shell = read_shell_settings(&layout);
        assert!(shell.product_update_check_enabled);
        shell.install_update_at_next_start = true;
        write_shell_settings(&layout, &shell).unwrap();

        let saved: Value =
            serde_json::from_str(&fs::read_to_string(settings_file(&layout)).unwrap()).unwrap();
        assert_eq!(saved["schemaVersion"], 2);
        assert_eq!(saved["futureKey"], "preserve-me");
        assert_eq!(saved["closeBehavior"], "exit");
        assert_eq!(
            saved["customUpdateMirror"],
            "https://mirror.example.com/dsh/"
        );
        assert_eq!(saved["keepCacheInPortableFolder"], true);
        assert_eq!(saved["installUpdateAtNextStart"], true);

        let entries: Vec<_> = fs::read_dir(dir.join("data"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["launcher-settings.json"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn internal_webview_urls_allow_loopback_blobs_and_srcdoc_without_allowing_external_blobs() {
        assert!(is_internal_webview_url(&Url::parse("about:blank").unwrap()));
        assert!(is_internal_webview_url(
            &Url::parse("about:srcdoc").unwrap()
        ));
        assert!(is_internal_webview_url(
            &Url::parse("http://127.0.0.1:3080/").unwrap()
        ));
        assert!(is_internal_webview_url(
            &Url::parse("blob:http://127.0.0.1:3080/550e8400-e29b-41d4-a716-446655440000").unwrap()
        ));
        assert!(is_internal_webview_url(
            &Url::parse("blob:http://localhost:3180/preview-id").unwrap()
        ));
        assert!(!is_internal_webview_url(
            &Url::parse("blob:https://evil.example/550e8400").unwrap()
        ));
        assert!(!is_internal_webview_url(
            &Url::parse("blob:http://127.0.0.1:9999/outside-range").unwrap()
        ));
        assert!(!is_internal_webview_url(
            &Url::parse("https://example.com/").unwrap()
        ));
    }

    #[test]
    fn manifest_url_validation_accepts_only_trusted_github_release_paths() {
        assert!(is_trusted_product_manifest_url(
            "https://github.com/WSL043/DSH-Portable/releases/download/update-channel-stable/portable-update-linux-x64-0.9.25.json"
        ));
        assert!(is_trusted_product_manifest_url(
            "https://github.com/WSL043/DSH-Portable/releases/download/update-channel-stable/portable-update-linux-arm64-0.9.26-rc.1.json"
        ));
        assert!(!is_trusted_product_manifest_url(
            "https://github.com/WSL043/DSH-Portable/releases/download/update-channel-stable/portable-update-linux-x64-0.9.25.json?foo=1"
        ));
        assert!(!is_trusted_product_manifest_url(
            "https://evil.example/WSL043/DSH-Portable/releases/download/update-channel-stable/portable-update-linux-x64-0.9.25.json"
        ));
        assert!(is_trusted_engine_manifest_url(
            "https://github.com/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-v0.3.0-rc.4/dsh-core-update-linux-x64.json"
        ));
        assert!(!is_trusted_engine_manifest_url(
            "https://github.com/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-v0.3.0-rc.4/dsh-core-update-linux-x64.json#frag"
        ));
    }
}
