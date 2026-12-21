import AppKit
import Foundation
import WebKit

private func normalizedLanguage(_ value: String) -> String {
    let language = value.lowercased().split(separator: "-").first.map(String.init) ?? "en"
    return ["en", "zh", "ja", "es", "fr", "de", "ru", "pt"].contains(language) ? language : "en"
}

private var uiLanguage = normalizedLanguage(Locale.preferredLanguages.first ?? "en")
private let nativeLocales: [String: [String: String]] = {
    guard let url = Bundle.main.url(forResource: "portable-native-locales", withExtension: "json"),
          let data = try? Data(contentsOf: url),
          let value = try? JSONSerialization.jsonObject(with: data) as? [String: [String: String]] else { return [:] }
    return value
}()

private func L(_ chinese: String, _ english: String) -> String {
    nativeLocales[uiLanguage]?[english] ?? (uiLanguage == "zh" ? chinese : english)
}

private enum HostError: LocalizedError {
    case incomplete
    case commandFailed(String)
    case invalidURL

    var errorDescription: String? {
        switch self {
        case .incomplete:
            return L("DeepSeek Harness 运行文件不完整。请重新下载并完整解压。",
                     "DeepSeek Harness files are incomplete. Download and extract the package again.")
        case .commandFailed(let details):
            return details
        case .invalidURL:
            return L("DeepSeek Harness 返回了无效的本地地址。",
                     "DeepSeek Harness returned an invalid local address.")
        }
    }
}

private struct WindowFrameState: Codable {
    let schemaVersion: Int
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

private struct ActiveDownloadTarget {
    let destination: URL
    let staging: URL?
}

private final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusLabel: NSTextField!
    private var spinner: NSProgressIndicator!
    private var applicationURL: URL?
    private var allowingClose = false
    private var shuttingDown = false
    private var pendingApplicationTermination = false
    private var backendStarted = false
    private var hasRunningSession = false
    private var restartAfterShutdown = false
    private var manualUpdateRunning = false
    private var automaticUpdateMenuItem: NSMenuItem!
    private var productUpdateMenuItem: NSMenuItem!
    private var engineUpdateMenuItem: NSMenuItem!
    private var webContentRecoveryAttempts = 0
    private var webContentRecoveryPending = false
    private var webContentRecoveryFailureShown = false
    private var activeDownloads: [ObjectIdentifier: ActiveDownloadTarget] = [:]

    private var installedMode: Bool {
        Bundle.main.bundleIdentifier == "io.github.wsl043.dsh-portable.installed"
    }

    private var runtimeRoot: URL {
        if installedMode { return Bundle.main.resourceURL! }
        return Bundle.main.bundleURL.deletingLastPathComponent()
    }

    private var nodeURL: URL {
        runtimeRoot.appendingPathComponent("runtime/node/bin/node")
    }

    private var cliURL: URL {
        runtimeRoot.appendingPathComponent("launcher/portable-cli.mjs")
    }

    private var effectiveBaseStateRoot: URL {
        if let configured = ProcessInfo.processInfo.environment["DSH_PORTABLE_STATE_ROOT"], !configured.isEmpty {
            return URL(fileURLWithPath: configured)
        }
        if installedMode {
            return FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/DeepSeek-Herness")
        }
        return runtimeRoot
    }

    private var productDataRoot: URL {
        effectiveBaseStateRoot.appendingPathComponent("data")
    }

    private var windowStateURL: URL {
        productDataRoot.appendingPathComponent("window-state.json")
    }

    private var launcherSettingsURL: URL {
        productDataRoot.appendingPathComponent("launcher-settings.json")
    }

    private var launcherLogURL: URL {
        productDataRoot.appendingPathComponent("logs/launcher.log")
    }

    private func writeLauncherLog(_ category: String, _ message: String) {
        let sanitized = message.replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " | ")
        let line = "\(ISO8601DateFormatter().string(from: Date())) [\(category)] \(sanitized)\n"
        guard let data = line.data(using: .utf8) else { return }
        do {
            let logs = launcherLogURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
            if let size = try? launcherLogURL.resourceValues(forKeys: [.fileSizeKey]).fileSize,
               size > 2 * 1024 * 1024 {
                let previous = logs.appendingPathComponent("launcher.log.previous")
                try? FileManager.default.removeItem(at: previous)
                try FileManager.default.moveItem(at: launcherLogURL, to: previous)
            }
            if !FileManager.default.fileExists(atPath: launcherLogURL.path) {
                FileManager.default.createFile(atPath: launcherLogURL.path, contents: nil)
            }
            let handle = try FileHandle(forWritingTo: launcherLogURL)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: data)
        } catch {
            if let diagnostic = ("DSH-Portable launcher log failed: \(error.localizedDescription)\n").data(using: .utf8) {
                FileHandle.standardError.write(diagnostic)
            }
        }
    }

    private let nativeBridgeScript = """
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
      Object.defineProperty(window, '__DSH_PORTABLE_NATIVE__', {
        configurable: false,
        value: Object.freeze({
          protocolVersion: 1,
          capabilities: Object.freeze({
            pickDirectory: true, saveDataPackage: true, openDataPackage: true,
            importData: true, restartHost: true, openUpdate: true, preferences: true, sessionProjection: true,
            clearWebCache: false, closeToTray: false, taskNotifications: false
          }),
          postMessage(message) { window.webkit.messageHandlers.dshPortable.postMessage(message); },
          addEventListener(name, listener) { if (name === 'message') listeners.add(listener); },
          removeEventListener(name, listener) { if (name === 'message') listeners.delete(listener); },
          __emit(message) { for (const listener of [...listeners]) listener({ data: message }); }
        })
      });
    })();
    """

    private let settingsLock = NSLock()

    private func readLauncherSettingsUnlocked() -> [String: Any] {
        guard let data = try? Data(contentsOf: launcherSettingsURL),
              let settings = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return settings
    }

    private func readLauncherSettings() -> [String: Any] {
        settingsLock.lock()
        defer { settingsLock.unlock() }
        return readLauncherSettingsUnlocked()
    }

    private func mutateLauncherSettings(_ mutate: (inout [String: Any]) -> Void) {
        settingsLock.lock()
        defer { settingsLock.unlock() }
        var settings = readLauncherSettingsUnlocked()
        settings["schemaVersion"] = 2
        mutate(&settings)
        guard let data = try? JSONSerialization.data(withJSONObject: settings, options: [.sortedKeys]) else { return }
        try? FileManager.default.createDirectory(at: productDataRoot, withIntermediateDirectories: true)
        try? data.write(to: launcherSettingsURL, options: .atomic)
    }

    private var updateCheckEnabled: Bool {
        get {
            let settings = readLauncherSettings()
            return settings["productUpdateCheckEnabled"] as? Bool
                ?? settings["updateCheckEnabled"] as? Bool ?? false
        }
        set {
            mutateLauncherSettings { settings in
                settings["updateCheckEnabled"] = newValue
                settings["productUpdateCheckEnabled"] = newValue
            }
        }
    }

    private var installUpdateAtNextLaunch: Bool {
        get {
            return readLauncherSettings()["installUpdateAtNextLaunch"] as? Bool ?? false
        }
        set {
            mutateLauncherSettings { settings in
                settings["installUpdateAtNextLaunch"] = newValue
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        configureApplicationMenu()
        createWindow()
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.launchDesktop()
        }
    }

    private func configureApplicationMenu() {
        let main = NSMenu()
        let applicationItem = NSMenuItem()
        let applicationMenu = NSMenu()
        applicationItem.submenu = applicationMenu
        main.addItem(applicationItem)

        let about = NSMenuItem(title: L("关于 DSH-Portable", "About DSH-Portable"),
                               action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        about.target = NSApp
        applicationMenu.addItem(about)
        applicationMenu.addItem(.separator())

        productUpdateMenuItem = NSMenuItem(title: L("检查 DSH-Portable 更新…", "Check DSH-Portable Updates…"),
                                           action: #selector(checkForUpdatesFromMenu(_:)), keyEquivalent: "")
        productUpdateMenuItem.target = self
        productUpdateMenuItem.representedObject = "product"
        applicationMenu.addItem(productUpdateMenuItem)
        engineUpdateMenuItem = NSMenuItem(title: L("检查 DeepSeek Harness 更新…", "Check DeepSeek Harness Updates…"),
                                          action: #selector(checkForUpdatesFromMenu(_:)), keyEquivalent: "")
        engineUpdateMenuItem.target = self
        engineUpdateMenuItem.representedObject = "engine"
        applicationMenu.addItem(engineUpdateMenuItem)
        automaticUpdateMenuItem = NSMenuItem(title: L("启动时检查更新", "Check for updates at startup"),
                                             action: #selector(toggleAutomaticUpdateChecks(_:)), keyEquivalent: "")
        automaticUpdateMenuItem.target = self
        refreshAutomaticUpdateMenuItem()
        applicationMenu.addItem(automaticUpdateMenuItem)

        let terminal = NSMenuItem(title: L("DSH 终端…", "DSH Terminal…"),
                                  action: #selector(openDshTerminal(_:)), keyEquivalent: "")
        terminal.target = self
        applicationMenu.addItem(terminal)

        let report = NSMenuItem(title: L("反馈问题", "Report a Problem"),
                                action: #selector(reportProblem(_:)), keyEquivalent: "")
        report.target = self
        applicationMenu.addItem(report)
        applicationMenu.addItem(.separator())
        let restart = NSMenuItem(title: L("重启", "Restart"),
                                 action: #selector(restartFromMenu(_:)), keyEquivalent: "")
        restart.target = self
        applicationMenu.addItem(restart)
        let quit = NSMenuItem(title: L("退出 DSH-Portable", "Quit DSH-Portable"),
                             action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        quit.target = NSApp
        applicationMenu.addItem(quit)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: L("编辑", "Edit"))
        editItem.submenu = editMenu
        main.addItem(editItem)
        editMenu.addItem(withTitle: L("撤销", "Undo"), action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: L("重做", "Redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: L("剪切", "Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: L("复制", "Copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: L("粘贴", "Paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: L("全选", "Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        NSApp.mainMenu = main
    }

    @objc private func toggleAutomaticUpdateChecks(_ sender: NSMenuItem) {
        let enabled = !(updateCheckEnabled && engineUpdateCheckEnabled)
        updateCheckEnabled = enabled
        engineUpdateCheckEnabled = enabled
        refreshAutomaticUpdateMenuItem()
    }

    private func refreshAutomaticUpdateMenuItem() {
        automaticUpdateMenuItem.state = updateCheckEnabled && engineUpdateCheckEnabled ? .on
            : (!updateCheckEnabled && !engineUpdateCheckEnabled ? .off : .mixed)
    }

    @objc private func reportProblem(_ sender: NSMenuItem) {
        NSWorkspace.shared.open(URL(string: "https://github.com/WSL043/DSH-Portable/issues/new?template=bug-report.yml")!)
    }

    private var engineUpdateCheckEnabled: Bool {
        get {
            let settings = readLauncherSettings()
            return settings["engineUpdateCheckEnabled"] as? Bool
                ?? settings["updateCheckEnabled"] as? Bool ?? false
        }
        set {
            mutateLauncherSettings { settings in
                settings["engineUpdateCheckEnabled"] = newValue
            }
        }
    }

    private var pendingUpdateScope: String {
        get {
            return readLauncherSettings()["pendingUpdateScope"] as? String == "engine" ? "engine" : "product"
        }
        set {
            mutateLauncherSettings { settings in
                settings["pendingUpdateScope"] = newValue == "engine" ? "engine" : "product"
            }
        }
    }

    private var pendingUpdateManifestUrl: String {
        get {
            return readLauncherSettings()["pendingUpdateManifestUrl"] as? String ?? ""
        }
        set {
            mutateLauncherSettings { settings in
                if newValue.isEmpty {
                    settings.removeValue(forKey: "pendingUpdateManifestUrl")
                } else {
                    settings["pendingUpdateManifestUrl"] = newValue
                }
            }
        }
    }

    private func isTrustedProductManifestUrl(_ value: String) -> Bool {
        guard let url = URL(string: value),
              url.scheme == "https",
              url.host?.lowercased() == "github.com",
              url.query == nil,
              url.fragment == nil else { return false }
        return url.path.range(
            of: "^/WSL043/DSH-Portable/releases/download/update-channel-(stable|candidate)/portable-update-macos-(arm64|x64)-\\d+\\.\\d+\\.\\d+(?:-(?:alpha|beta|rc)\\.\\d+)?\\.json$",
            options: .regularExpression
        ) != nil
    }

    private func isTrustedEngineManifestUrl(_ value: String) -> Bool {
        guard let url = URL(string: value),
              url.scheme == "https",
              url.host?.lowercased() == "github.com",
              url.query == nil,
              url.fragment == nil else { return false }
        return url.path.hasPrefix("/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-")
            && url.path.contains("/dsh-core-update-")
            && url.path.hasSuffix(".json")
    }

    // The same restart the plugin market asks for, started from the menu. A running task is never interrupted.
    @objc private func restartFromMenu(_ sender: NSMenuItem) {
        guard !shuttingDown else { return }
        if hasRunningSession {
            let alert = NSAlert()
            alert.messageText = L("任务仍在运行", "A task is still running")
            alert.informativeText = L("任务仍在运行；完成后再重启即可，当前任务不会被中断。",
                                      "A task is still running. Restart after it finishes; the current task was not interrupted.")
            alert.runModal()
            return
        }
        restartAfterShutdown = true
        beginShutdown()
    }

    @objc private func openDshTerminal(_ sender: NSMenuItem) {
        let helper = runtimeRoot.appendingPathComponent("launcher/dsh-terminal.command")
        guard FileManager.default.isExecutableFile(atPath: helper.path),
              NSWorkspace.shared.open(helper) else {
            let alert = NSAlert()
            alert.messageText = L("无法打开 DSH 终端", "Could not open DSH Terminal")
            alert.informativeText = L("便携终端文件缺失或无法运行，请重新下载并完整解压。",
                                      "The Portable terminal is missing or cannot run. Download and extract the package again.")
            alert.runModal()
            return
        }
    }

    @objc private func checkForUpdatesFromMenu(_ sender: NSMenuItem) {
        let scope = sender.representedObject as? String == "engine" ? "engine" : "product"
        startManualUpdateCheck(scope: scope, manifestUrl: "", sender: sender)
    }

    private func startManualUpdateCheck(scope: String, manifestUrl: String, sender: NSMenuItem?) {
        guard !manualUpdateRunning else { return }
        manualUpdateRunning = true
        productUpdateMenuItem?.isEnabled = false
        engineUpdateMenuItem?.isEnabled = false
        let originalTitle = sender?.title
        sender?.title = L("正在检查…", "Checking…")
        var args = ["check-update", "--scope", scope, "--json", "--force"]
        if !manifestUrl.isEmpty {
            args += ["--update-manifest", manifestUrl]
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self, weak sender] in
            guard let self = self else { return }
            let result = try? self.runCLI(args)
            DispatchQueue.main.async {
                self.presentManualUpdateResult(result, scope: scope, manifestUrl: manifestUrl)
                self.manualUpdateRunning = false
                self.productUpdateMenuItem?.isEnabled = true
                self.engineUpdateMenuItem?.isEnabled = true
                if let originalTitle = originalTitle { sender?.title = originalTitle }
            }
        }
    }

    private func presentManualUpdateResult(_ update: [String: Any]?, scope: String, manifestUrl: String = "") {
        let alert = NSAlert()
        let engineScope = scope == "engine"
        let target = engineScope ? "DeepSeek Harness" : "DSH-Portable"
        let status = update?["status"] as? String ?? "unavailable"
        if status == "current" {
            alert.messageText = target + L(" 已是最新版", " is up to date")
            alert.informativeText = updateDescription(update, fullPackage: false, scope: scope)
            alert.runModal()
            return
        }
        if status == "core-incompatible" {
            alert.messageText = L("需要先更新 DSH-Portable", "Update DSH-Portable first")
            alert.informativeText = L("这个内核需要更新版本的 DSH-Portable 才能使用。请先更新 DSH-Portable，再选择这个内核；也可以先在更新设置里选用适合当前版本的内核。",
                                      "This core needs a newer DSH-Portable. Update DSH-Portable first, then choose this core; or pick a core that fits this version in update settings.")
            alert.runModal()
            return
        }
        if status == "product-core-mismatch" {
            alert.messageText = L("便携更新已停止", "Portable update blocked")
            alert.informativeText = L("此更新包无法保留当前 DSH 内核。请在内核更新中单独切换版本。",
                                      "This package cannot keep your current DSH core. To switch cores, use Core Updates.")
            alert.runModal()
            return
        }
        if status == "full-package-required" || (status == "available" && installedMode) {
            alert.messageText = L("DSH-Portable 需要完整更新", "DSH-Portable needs a complete update")
            alert.informativeText = updateDescription(update, fullPackage: true)
            alert.addButton(withTitle: L("打开下载页", "Open Download Page"))
            alert.addButton(withTitle: L("稍后", "Later"))
            alert.addButton(withTitle: L("跳过此版本", "Skip This Version"))
            let choice = alert.runModal()
            if choice == .alertFirstButtonReturn {
                if let value = update?["releaseUrl"] as? String,
                   let target = URL(string: value),
                   target.scheme == "https",
                   target.host == "github.com",
                   target.path.hasPrefix("/WSL043/DSH-Portable/releases/tag/v") {
                    NSWorkspace.shared.open(target)
                }
            } else if choice == .alertThirdButtonReturn {
                DispatchQueue.global().async { [weak self] in _ = try? self?.runCLI(["ignore-update", "--scope", scope, "--json"]) }
            } else {
                DispatchQueue.global().async { [weak self] in _ = try? self?.runCLI(["defer-update", "--scope", scope, "--json"]) }
            }
            return
        }
        if status == "available" {
            alert.messageText = target + L(" 有可用更新", " update is available")
            alert.informativeText = updateDescription(update, fullPackage: false, scope: scope) + "\n\n" +
                L("为避免中断正在运行的任务，可选择在下次启动前安装。当前任务不会被停止。",
                  "To avoid interrupting running work, install before the next launch. The current task will not be stopped.")
            alert.addButton(withTitle: L("下次启动时更新", "Update at Next Launch"))
            alert.addButton(withTitle: L("稍后", "Later"))
            alert.addButton(withTitle: L("跳过此版本", "Skip This Version"))
            let choice = alert.runModal()
            if choice == .alertFirstButtonReturn {
                pendingUpdateScope = scope
                pendingUpdateManifestUrl = manifestUrl
                installUpdateAtNextLaunch = true
            } else if choice == .alertThirdButtonReturn {
                DispatchQueue.global().async { [weak self] in _ = try? self?.runCLI(["ignore-update", "--scope", scope, "--json"]) }
            } else {
                DispatchQueue.global().async { [weak self] in _ = try? self?.runCLI(["defer-update", "--scope", scope, "--json"]) }
            }
            return
        }
        alert.messageText = L("现在无法检查更新", "Could not check for updates")
        alert.informativeText = L("请稍后再试。", "Try again later.")
        alert.runModal()
    }

    private func updateDescription(_ update: [String: Any]?, fullPackage: Bool, scope: String = "product") -> String {
        let productCurrent = update?["productCurrent"] as? String ?? update?["current"] as? String ?? ""
        let productLatest = update?["productLatest"] as? String ?? update?["latest"] as? String ?? productCurrent
        let engineCurrent = update?["engineCurrent"] as? String ?? ""
        let engineLatest = update?["engineLatest"] as? String ?? engineCurrent
        if scope == "engine" {
            return "DeepSeek Harness \(engineCurrent)  →  \(engineLatest)\n" +
                L("交付方式：轻量内核更新", "Delivery: lightweight engine update")
        }
        let product = "DSH-Portable \(productCurrent)  →  \(productLatest)"
        let engine = L("保留当前 DSH \(engineCurrent)", "Keep current DSH \(engineCurrent)")
        let delivery = fullPackage
            ? L("交付方式：完整更新", "Delivery: complete package")
            : L("交付方式：轻量更新（仅下载已变更的 DSH 应用组件）",
                "Delivery: component update (only the changed DSH application component)")
        return [product, engine, delivery].joined(separator: "\n")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if allowingClose { return .terminateNow }
        pendingApplicationTermination = true
        saveWindowFrame()
        beginShutdown()
        return .terminateLater
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowingClose { return true }
        saveWindowFrame()
        beginShutdown()
        return false
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        saveWindowFrame()
    }

    func windowDidMove(_ notification: Notification) {
        saveWindowFrame()
    }

    private func createWindow() {
        let frame = NSRect(x: 0, y: 0, width: 520, height: 180)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DeepSeek-Herness"
        window.minSize = NSSize(width: 900, height: 620)
        window.center()
        window.delegate = self

        let content = NSView(frame: frame)
        content.autoresizingMask = [.width, .height]
        window.contentView = content

        statusLabel = NSTextField(labelWithString: L("正在启动 DeepSeek Harness…", "Starting DeepSeek Harness…"))
        statusLabel.font = NSFont.systemFont(ofSize: 15, weight: .medium)
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(statusLabel)

        spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.startAnimation(nil)
        content.addSubview(spinner)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController.add(self, name: "dshPortable")
        configuration.userContentController.addUserScript(WKUserScript(
            source: nativeBridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isHidden = true
        content.addSubview(webView)

        NSLayoutConstraint.activate([
            spinner.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 28),
            spinner.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            statusLabel.leadingAnchor.constraint(equalTo: spinner.trailingAnchor, constant: 12),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: content.trailingAnchor, constant: -28),
            statusLabel.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webView.topAnchor.constraint(equalTo: content.topAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
        window.makeKeyAndOrderFront(nil)
    }

    private func launchDesktop() {
        do {
            guard FileManager.default.isExecutableFile(atPath: nodeURL.path),
                  FileManager.default.fileExists(atPath: cliURL.path) else {
                throw HostError.incomplete
            }
            applyPendingUpdateBeforeStartup()
            let result = try runCLI(["start", "--no-browser", "--json"])
            backendStarted = true
            guard let value = result["url"] as? String,
                  let url = URL(string: value),
                  url.scheme == "http",
                  (url.host == "127.0.0.1" || url.host == "localhost"),
                  (3080...3180).contains(url.port ?? 0) else {
                throw HostError.invalidURL
            }
            applicationURL = url
            DispatchQueue.main.sync { [weak self] in self?.showWebView(url) }
            checkForUpdateAfterStartup()
        } catch {
            if let diagnostic = ("DSH-Portable startup failed: \(error.localizedDescription)\n").data(using: .utf8) {
                FileHandle.standardError.write(diagnostic)
            }
            if backendStarted {
                _ = try? runCLI(["stop", "--no-browser", "--json"])
                backendStarted = false
            }
            DispatchQueue.main.async { [weak self] in self?.showFailure(error) }
        }
    }

    private func applyPendingUpdateBeforeStartup() {
        guard installUpdateAtNextLaunch else { return }
        do {
            let manifest = pendingUpdateManifestUrl
            let manifestArgs = (!manifest.isEmpty
                && (pendingUpdateScope == "engine" ? isTrustedEngineManifestUrl(manifest) : isTrustedProductManifestUrl(manifest)))
                ? ["--update-manifest", manifest] : []
            _ = try runCLI(["update", "--scope", pendingUpdateScope, "--no-browser", "--json", "--progress-json"] + manifestArgs, progressHandler: { [weak self] progress in
                self?.presentUpdateProgress(progress)
            })
            pendingUpdateManifestUrl = ""
            installUpdateAtNextLaunch = false
        } catch {
            DispatchQueue.main.async { [weak self] in self?.showFailureAlert(error) }
        }
    }

    private func checkForUpdateAfterStartup() {
        if ProcessInfo.processInfo.environment["DSH_PORTABLE_SKIP_UPDATE_CHECK"] == "1"
            || CommandLine.arguments.contains("--skip-update-check") { return }
        if updateCheckEnabled { checkForUpdateAfterStartup(scope: "product") }
        if engineUpdateCheckEnabled { checkForUpdateAfterStartup(scope: "engine") }
    }

    private func checkForUpdateAfterStartup(scope: String) {
        guard let update = try? runCLI(["check-update", "--scope", scope, "--json"]),
              let status = update["status"] as? String,
              status == "available" || status == "full-package-required" else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if status == "available" && !self.installedMode {
                self.presentManualUpdateResult(update, scope: scope)
            } else {
                var complete = update
                complete["status"] = "full-package-required"
                self.presentManualUpdateResult(complete, scope: scope)
            }
        }
    }

    private func presentUpdateProgress(_ progress: [String: Any]) {
        let phase = progress["phase"] as? String ?? ""
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if phase == "downloading" {
                let percent = progress["percent"] as? Int ?? 0
                let received = progress["receivedBytes"] as? Int ?? 0
                let total = progress["totalBytes"] as? Int ?? 0
                self.statusLabel.stringValue = L("正在下载 DSH-Portable 更新…", "Downloading the DSH-Portable update…")
                    + " \(percent)%  ·  \(self.formatBytes(received)) / \(self.formatBytes(total))"
            } else if phase == "verifying" {
                self.statusLabel.stringValue = L("正在验证 DSH-Portable 更新…", "Verifying the DSH-Portable update…")
            } else if phase == "stopping-current" {
                self.statusLabel.stringValue = L("下载已完成，正在暂停工作台以安全更新…", "Download complete. Pausing the workspace for a safe update…")
            } else if phase == "preflighting" {
                self.statusLabel.stringValue = L("正在检查现有插件与新内核是否兼容…", "Checking existing plugins against the new core…")
            } else if phase == "installing" {
                self.statusLabel.stringValue = L("正在安装 DSH-Portable 更新…", "Installing the DSH-Portable update…")
            } else if phase == "complete" {
                self.statusLabel.stringValue = L("DSH-Portable 更新完成，正在重新打开…", "DSH-Portable updated. Reopening…")
            }
        }
    }

    private func formatBytes(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(max(0, bytes)) B" }
        if bytes < 1024 * 1024 { return String(format: "%.1f KB", Double(bytes) / 1024) }
        return String(format: "%.1f MB", Double(bytes) / 1024 / 1024)
    }

    private func showWebView(_ url: URL) {
        statusLabel.isHidden = true
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        webView.isHidden = false
        if !restoreWindowFrame() {
            window.setContentSize(NSSize(width: 1280, height: 820))
            window.center()
        }
        webView.load(URLRequest(url: url))
    }

    private func restoreWindowFrame() -> Bool {
        guard let data = try? Data(contentsOf: windowStateURL),
              let state = try? JSONDecoder().decode(WindowFrameState.self, from: data),
              state.schemaVersion == 1 else { return false }
        let frame = NSRect(x: state.x, y: state.y, width: state.width, height: state.height)
        guard frame.width >= 900, frame.height >= 620 else { return false }
        let isVisible = NSScreen.screens.contains { screen in
            let intersection = screen.visibleFrame.intersection(frame)
            return intersection.width >= 120 && intersection.height >= 80
        }
        guard isVisible else { return false }
        window.setFrame(frame, display: false)
        return true
    }

    private func saveWindowFrame() {
        guard webView != nil, !webView.isHidden else { return }
        let frame = window.frame
        guard frame.width >= 900, frame.height >= 620 else { return }
        let state = WindowFrameState(
            schemaVersion: 1,
            x: frame.origin.x,
            y: frame.origin.y,
            width: frame.width,
            height: frame.height
        )
        guard let data = try? JSONEncoder().encode(state) else { return }
        try? FileManager.default.createDirectory(at: productDataRoot, withIntermediateDirectories: true)
        try? data.write(to: windowStateURL, options: .atomic)
    }

    private func beginShutdown() {
        guard !shuttingDown else { return }
        saveWindowFrame()
        shuttingDown = true
        window.title = L("DeepSeek-Herness · 正在关闭", "DeepSeek-Herness · Closing")
        webView.isHidden = true
        statusLabel.stringValue = L("正在安全停止 DeepSeek Harness…", "Stopping DeepSeek Harness safely…")
        statusLabel.isHidden = false
        spinner.isHidden = false
        spinner.startAnimation(nil)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                _ = try self.runCLI(["stop", "--no-browser", "--json"])
                self.backendStarted = false
                DispatchQueue.main.async {
                    if self.restartAfterShutdown { self.scheduleNativeRelaunch() }
                    self.allowingClose = true
                    if self.pendingApplicationTermination {
                        self.pendingApplicationTermination = false
                        NSApp.reply(toApplicationShouldTerminate: true)
                    } else {
                        NSApp.terminate(nil)
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    self.shuttingDown = false
                    self.restartAfterShutdown = false
                    self.window.title = "DeepSeek-Herness"
                    self.webView.isHidden = false
                    self.statusLabel.isHidden = true
                    self.spinner.stopAnimation(nil)
                    self.spinner.isHidden = true
                    if self.pendingApplicationTermination {
                        self.pendingApplicationTermination = false
                        NSApp.reply(toApplicationShouldTerminate: false)
                    }
                    self.showFailureAlert(error)
                }
            }
        }
    }

    private func trustedBridgeMessage(_ message: WKScriptMessage) -> Bool {
        guard message.frameInfo.isMainFrame,
              let target = message.frameInfo.request.url,
              let applicationURL = applicationURL else { return false }
        return target.scheme == applicationURL.scheme
            && target.host == applicationURL.host
            && target.port == applicationURL.port
    }

    private func validRequestID(_ value: Any?, prefix: String) -> String? {
        guard let requestID = value as? String,
              requestID.range(of: "^\(NSRegularExpression.escapedPattern(for: prefix))[A-Za-z0-9-]{1,96}$",
                              options: .regularExpression) != nil else { return nil }
        return requestID
    }

    private func postBridgeMessage(_ value: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__DSH_PORTABLE_NATIVE__?.__emit(\(json));")
    }

    private static func hasAuthorityAt(_ raw: String) -> Bool {
        guard let range = raw.range(of: "://") else { return false }
        let scheme = raw[..<range.lowerBound]
        guard let first = scheme.unicodeScalars.first,
              CharacterSet.letters.contains(first) && first.isASCII else { return false }
        for scalar in scheme.unicodeScalars.dropFirst() {
            let ok = scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || scalar == "+" || scalar == "." || scalar == "-")
            if !ok { return false }
        }
        let rest = raw[range.upperBound...]
        let authority = rest.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).first ?? Substring()
        return authority.contains("@")
    }

    private static func isIPv6LoopbackLiteral(_ raw: String) -> Bool {
        if !raw.contains(":") || raw.contains(".") { return false }
        let halves = raw.components(separatedBy: "::")
        if halves.count > 2 { return false }
        let left = halves[0].isEmpty ? [] : halves[0].split(separator: ":", omittingEmptySubsequences: false)
        let right = halves.count == 2 ? (halves[1].isEmpty ? [] : halves[1].split(separator: ":", omittingEmptySubsequences: false)) : []
        if halves.count == 1 && left.count != 8 { return false }
        if halves.count == 2 && (left.count + right.count) >= 8 { return false }
        var groups: [UInt16] = []
        for token in left {
            guard (1...4).contains(token.count), let v = UInt16(token, radix: 16) else { return false }
            groups.append(v)
        }
        if halves.count == 2 {
            groups.append(contentsOf: Array(repeating: 0, count: 8 - left.count - right.count))
            for token in right {
                guard (1...4).contains(token.count), let v = UInt16(token, radix: 16) else { return false }
                groups.append(v)
            }
        }
        return groups == [0, 0, 0, 0, 0, 0, 0, 1]
    }

    private static func mergeLoopbackNoProxy(_ current: String) -> String {
        var entries = current
            .split(separator: ",", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        for host in ["127.0.0.1", "localhost", "::1"] {
            if !entries.contains(where: { $0.caseInsensitiveCompare(host) == .orderedSame }) {
                entries.append(host)
            }
        }
        return entries.joined(separator: ",")
    }

    fileprivate func normalizedCustomUpdateMirror(_ value: Any?) -> String? {
        if value is NSNull { return "" }
        guard let raw = value as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        if trimmed.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) {
            return nil
        }
        if trimmed.contains("?") || trimmed.contains("#") || Self.hasAuthorityAt(trimmed) { return nil }
        guard let components = URLComponents(string: trimmed),
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              let scheme = components.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let rawHost = components.host?.lowercased(),
              !rawHost.isEmpty else { return nil }
        let unbracketed = (rawHost.hasPrefix("[") && rawHost.hasSuffix("]"))
            ? String(rawHost.dropFirst().dropLast())
            : rawHost
        let ipv6Loopback = Self.isIPv6LoopbackLiteral(unbracketed)
        let isLoopback = unbracketed == "127.0.0.1" || unbracketed == "localhost" || ipv6Loopback
        guard scheme == "https" || (scheme == "http" && isLoopback) else { return nil }
        let canonicalHost: String
        if ipv6Loopback {
            canonicalHost = "[::1]"
        } else if unbracketed.contains(":") {
            canonicalHost = "[\(unbracketed)]"
        } else {
            canonicalHost = unbracketed
        }
        let defaultPort = scheme == "https" ? 443 : 80
        let portPart: String
        if let port = components.port, port != defaultPort {
            guard (1...65535).contains(port) else { return nil }
            portPart = ":\(port)"
        } else {
            portPart = ""
        }
        let encodedPath = components.percentEncodedPath
        let pathPart = encodedPath.isEmpty ? "/" : (encodedPath.hasSuffix("/") ? encodedPath : encodedPath + "/")
        return "\(scheme)://\(canonicalHost)\(portPart)\(pathPart)"
    }

    private func mergeLauncherPreferences(_ message: [String: Any]) {
        mutateLauncherSettings { settings in
            for key in ["productUpdateCheckEnabled", "engineUpdateCheckEnabled", "taskNotificationsEnabled", "keepCacheInPortableFolder"] {
                if let flag = message[key] as? Bool { settings[key] = flag }
            }
            if message["productUpdateCheckEnabled"] as? Bool == nil,
               let legacyFlag = message["updateCheckEnabled"] as? Bool {
                settings["productUpdateCheckEnabled"] = legacyFlag
            }
            if let closeBehavior = message["closeBehavior"] as? String,
               (closeBehavior == "tray" || closeBehavior == "exit") {
                settings["closeBehavior"] = closeBehavior
            }
            if let mirrorValue = message["customUpdateMirror"],
               let normalizedMirror = normalizedCustomUpdateMirror(mirrorValue) {
                settings["customUpdateMirror"] = normalizedMirror
            }
            settings["updateChannel"] = "stable"
            if let product = settings["productUpdateCheckEnabled"] as? Bool { settings["updateCheckEnabled"] = product }
        }
        refreshAutomaticUpdateMenuItem()
    }

    private func showDirectoryPicker(requestID: String) {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        let panel = NSOpenPanel()
        panel.title = L("选择工作区文件夹", "Select a workspace folder")
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        let portableWorkspace = runtimeRoot.appendingPathComponent("workspace")
        if FileManager.default.fileExists(atPath: portableWorkspace.path) { panel.directoryURL = portableWorkspace }
        let response = panel.runModal()
        var result: [String: Any] = ["type": "dsh-portable/pick-directory-result", "schemaVersion": 1, "requestId": requestID]
        if response == .OK, let selected = panel.url { result["path"] = selected.standardizedFileURL.path }
        else { result["cancelled"] = true }
        postBridgeMessage(result)
    }

    private func showDataExportPicker(requestID: String, kind: String) {
        let panel = NSSavePanel()
        let support = kind == "support"
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let prefix = support ? "DSH-Portable-support-" : (kind == "private" ? "DSH-Portable-private-" : "DSH-Portable-data-")
        panel.title = support ? L("选择支持报告保存位置", "Choose where to save the support report")
            : L("选择数据包保存位置", "Choose where to save the data package")
        panel.nameFieldStringValue = prefix + stamp + (support ? ".json" : ".dshdata")
        panel.allowedFileTypes = [support ? "json" : "dshdata"]
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        let response = panel.runModal()
        var result: [String: Any] = ["type": "dsh-portable/pick-data-export-result", "schemaVersion": 1, "requestId": requestID]
        if response == .OK, let selected = panel.url { result["path"] = selected.standardizedFileURL.path }
        else { result["cancelled"] = true }
        postBridgeMessage(result)
    }

    private func showDataImportPicker(requestID: String) {
        let panel = NSOpenPanel()
        panel.title = L("选择要导入的数据包", "Choose a data package to import")
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.allowedFileTypes = ["dshdata"]
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        let response = panel.runModal()
        var result: [String: Any] = ["type": "dsh-portable/pick-data-import-result", "schemaVersion": 1, "requestId": requestID]
        if response == .OK, let selected = panel.url { result["path"] = selected.standardizedFileURL.path }
        else { result["cancelled"] = true }
        postBridgeMessage(result)
    }

    private func scheduleNativeRelaunch() {
        let helper = Process()
        helper.executableURL = URL(fileURLWithPath: "/bin/sh")
        helper.arguments = [
            "-c",
            "while kill -0 \"$1\" 2>/dev/null; do sleep 0.1; done; exec /usr/bin/open -n \"$2\"",
            "dsh-portable-restart",
            String(ProcessInfo.processInfo.processIdentifier),
            Bundle.main.bundleURL.path,
        ]
        helper.standardInput = FileHandle.nullDevice
        helper.standardOutput = FileHandle.nullDevice
        helper.standardError = FileHandle.nullDevice
        try? helper.run()
    }

    private func requestNativeRestart(requestID: String) {
        var result: [String: Any] = [
            "type": "dsh-portable/restart-host-result", "schemaVersion": 1, "requestId": requestID,
        ]
        if shuttingDown {
            result["ok"] = false
            result["error"] = L("正在关闭，请稍候。", "The app is already closing.")
        } else if hasRunningSession {
            result["ok"] = false
            result["error"] = L("任务仍在运行；完成后再重启即可，当前任务不会被中断。",
                                "A task is still running. Restart after it finishes; the current task was not interrupted.")
        } else {
            result["ok"] = true
            restartAfterShutdown = true
        }
        postBridgeMessage(result)
        if restartAfterShutdown { beginShutdown() }
    }

    private func postDataImportReply(requestID: String?, ok: Bool, error: String? = nil) {
        guard let requestID = requestID, !requestID.isEmpty else { return }
        var result: [String: Any] = [
            "type": "dsh-portable/import-data",
            "schemaVersion": 1,
            "requestId": requestID,
            "ok": ok,
        ]
        if let error = error, !error.isEmpty { result["error"] = error }
        postBridgeMessage(result)
    }

    private func importData(_ message: [String: Any]) {
        let requestID = validRequestID(message["requestId"], prefix: "data-import-run-")
        if shuttingDown {
            postDataImportReply(requestID: requestID, ok: false, error: L("正在关闭，请稍候。", "The app is already closing."))
            return
        }
        if hasRunningSession {
            postDataImportReply(requestID: requestID, ok: false, error: L("任务仍在运行；请等待完成后再导入数据。", "A task is still running. Wait for it to finish before importing data."))
            return
        }
        guard let input = message["input"] as? String,
              FileManager.default.fileExists(atPath: input),
              let conflict = message["conflict"] as? String,
              ["keep", "replace"].contains(conflict) else {
            postDataImportReply(requestID: requestID, ok: false, error: L("所选数据包不存在或无效。", "The selected data package is missing or invalid."))
            return
        }
        let password = message["password"] as? String ?? ""
        guard password.isEmpty || password.count >= 8 else {
            postDataImportReply(requestID: requestID, ok: false, error: L("所选数据包不存在或无效。", "The selected data package is missing or invalid."))
            return
        }
        shuttingDown = true
        postDataImportReply(requestID: requestID, ok: true)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            var passwordURL: URL?
            var backendWasStopped = false
            do {
                _ = try self.runCLI(["stop", "--no-browser", "--json"])
                backendWasStopped = true
                self.backendStarted = false
                var arguments = ["restore-data", "--input", input, "--conflict", conflict, "--json"]
                if !password.isEmpty {
                    let runtime = self.productDataRoot.appendingPathComponent("runtime")
                    try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: true)
                    let target = runtime.appendingPathComponent("import-password-\(UUID().uuidString).txt")
                    try password.data(using: .utf8)!.write(to: target, options: [.atomic])
                    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
                    passwordURL = target
                    arguments += ["--password-file", target.path]
                }
                _ = try self.runCLI(arguments)
                if let passwordURL = passwordURL { try? FileManager.default.removeItem(at: passwordURL) }
                DispatchQueue.main.async {
                    self.scheduleNativeRelaunch()
                    self.allowingClose = true
                    if self.pendingApplicationTermination {
                        self.pendingApplicationTermination = false
                        NSApp.reply(toApplicationShouldTerminate: true)
                    } else {
                        NSApp.terminate(nil)
                    }
                }
            } catch {
                if let passwordURL = passwordURL { try? FileManager.default.removeItem(at: passwordURL) }
                DispatchQueue.main.async {
                    self.showFailureAlert(error)
                    if backendWasStopped {
                        self.scheduleNativeRelaunch()
                        self.allowingClose = true
                        if self.pendingApplicationTermination {
                            self.pendingApplicationTermination = false
                            NSApp.reply(toApplicationShouldTerminate: true)
                        } else {
                            NSApp.terminate(nil)
                        }
                    } else {
                        self.shuttingDown = false
                    }
                }
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "dshPortable", trustedBridgeMessage(message),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String,
              (body["schemaVersion"] as? Int) == 1 else { return }
        switch type {
        case "dsh-portable/preferences": mergeLauncherPreferences(body)
        case "dsh-portable/state":
            hasRunningSession = body["hasRunningSession"] as? Bool ?? false
            let nextLanguage = normalizedLanguage(body["locale"] as? String ?? "en")
            if nextLanguage != uiLanguage {
                uiLanguage = nextLanguage
                configureApplicationMenu()
            }
        case "dsh-portable/pick-directory":
            if let requestID = validRequestID(body["requestId"], prefix: "workspace-") { showDirectoryPicker(requestID: requestID) }
        case "dsh-portable/pick-data-export":
            if let requestID = validRequestID(body["requestId"], prefix: "data-export-"),
               let kind = body["kind"] as? String, ["standard", "private", "support"].contains(kind) {
                showDataExportPicker(requestID: requestID, kind: kind)
            }
        case "dsh-portable/pick-data-import":
            if let requestID = validRequestID(body["requestId"], prefix: "data-import-") { showDataImportPicker(requestID: requestID) }
        case "dsh-portable/open-update":
            if let scope = body["scope"] as? String,
               (scope == "product" || scope == "engine"),
               body["offline"] as? Bool != true,
               body["downloadFiles"] as? Bool != true {
                let manifest = body["manifestUrl"] as? String ?? ""
                if manifest.isEmpty
                    || (scope == "engine" ? isTrustedEngineManifestUrl(manifest) : isTrustedProductManifestUrl(manifest)) {
                    startManualUpdateCheck(scope: scope, manifestUrl: manifest, sender: nil)
                }
            }
        case "dsh-portable/import-data": importData(body)
        case "dsh-portable/restart-host":
            if let requestID = validRequestID(body["requestId"], prefix: "host-restart-") { requestNativeRestart(requestID: requestID) }
        default: break
        }
    }

    private func runCLI(_ arguments: [String], progressHandler: (([String: Any]) -> Void)? = nil) throws -> [String: Any] {
        let process = Process()
        process.executableURL = nodeURL
        process.arguments = [cliURL.path] + arguments
        process.currentDirectoryURL = runtimeRoot
        var environment = ProcessInfo.processInfo.environment
        let baseStateRoot = effectiveBaseStateRoot.path
        if installedMode && (environment["DSH_PORTABLE_STATE_ROOT"] ?? "").isEmpty {
            environment["DSH_PORTABLE_STATE_ROOT"] = baseStateRoot
        }
        if (environment["DSH_PORTABLE_BASE_STATE_ROOT"] ?? "").isEmpty {
            environment["DSH_PORTABLE_BASE_STATE_ROOT"] = baseStateRoot
        }
        let settingsURL = URL(fileURLWithPath: baseStateRoot).appendingPathComponent("data/launcher-settings.json")
        let settings = (try? Data(contentsOf: settingsURL))
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        if arguments.first != "start",
           (environment["DSH_PORTABLE_UPDATE_MIRRORS"] ?? "").isEmpty,
           let mirror = normalizedCustomUpdateMirror(settings?["customUpdateMirror"]),
           !mirror.isEmpty {
            environment["DSH_PORTABLE_UPDATE_MIRRORS"] = mirror
        }
        let portableCacheFlag = runtimeRoot.appendingPathComponent("portable-cache.flag").path
        let keepCache = FileManager.default.fileExists(atPath: portableCacheFlag)
            || (settings?["keepCacheInPortableFolder"] as? Bool == true)
        if (environment["DSH_PORTABLE_DATA_ROOT"] ?? "").isEmpty, keepCache {
            environment["DSH_PORTABLE_DATA_ROOT"] = URL(fileURLWithPath: baseStateRoot)
                .appendingPathComponent("data/cache").path
        }
        for key in ["no_proxy", "NO_PROXY"] {
            environment[key] = Self.mergeLoopbackNoProxy(environment[key] ?? "")
        }
        process.environment = environment
        let output = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        try process.run()
        // Drain stderr concurrently so a >64 KiB diagnostic stream cannot fill the kernel pipe buffer
        // while the caller is still reading stdout to EOF.
        var stderrData = Data()
        let stderrGroup = DispatchGroup()
        stderrGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            stderrData = errors.fileHandleForReading.readDataToEndOfFile()
            stderrGroup.leave()
        }
        var pending = Data()
        var resultLines: [String] = []
        while true {
            let chunk = output.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            pending.append(chunk)
            while let newline = pending.firstIndex(of: 0x0A) {
                let lineData = pending.subdata(in: pending.startIndex..<newline)
                pending.removeSubrange(pending.startIndex...newline)
                collectCLILine(lineData, progressHandler: progressHandler, resultLines: &resultLines)
            }
        }
        if !pending.isEmpty { collectCLILine(pending, progressHandler: progressHandler, resultLines: &resultLines) }
        stderrGroup.wait()
        process.waitUntilExit()
        let stdout = resultLines.joined(separator: "\n")
        let stderr = String(data: stderrData, encoding: .utf8) ?? ""
        guard process.terminationStatus == 0 else {
            throw HostError.commandFailed((stderr + "\n" + stdout).trimmingCharacters(in: .whitespacesAndNewlines))
        }
        guard let data = stdout.data(using: .utf8),
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HostError.commandFailed(L("DeepSeek Harness 返回了无法识别的结果。",
                                            "DeepSeek Harness returned an unrecognized result."))
        }
        return json
    }

    private func collectCLILine(_ data: Data, progressHandler: (([String: Any]) -> Void)?, resultLines: inout [String]) {
        guard !data.isEmpty, let line = String(data: data, encoding: .utf8), !line.isEmpty else { return }
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           object["type"] as? String == "update-progress" {
            progressHandler?(object)
        } else {
            resultLines.append(line)
        }
    }

    private func showFailure(_ error: Error) {
        showFailureAlert(error)
        allowingClose = true
        window.close()
    }

    private func showFailureAlert(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.messageText = L("DeepSeek Harness 无法启动", "DeepSeek Harness could not start")
        alert.runModal()
    }

    private func isTrustedApplicationURL(_ url: URL) -> Bool {
        guard let applicationURL = applicationURL else { return false }
        return url.scheme == applicationURL.scheme
            && url.host == applicationURL.host
            && url.port == applicationURL.port
    }

    private func isTrustedDownloadURL(_ url: URL) -> Bool {
        if isTrustedApplicationURL(url) { return true }
        return url.scheme == "blob" || url.scheme == "data"
    }

    private static func sanitizedDownloadFilename(_ suggested: String, fallback: String) -> String {
        let last = suggested
            .replacingOccurrences(of: "\\", with: "/")
            .split(separator: "/")
            .last
            .map(String.init) ?? ""
        let filtered = String(last.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = filtered.drop(while: { $0 == "." }).trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped.isEmpty ? fallback : stripped
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard !shuttingDown, !allowingClose else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.title = parameters.allowsDirectories
            ? L("选择文件夹", "Select folder")
            : L("选择文件", "Select files")
        panel.canCreateDirectories = false
        panel.resolvesAliases = true
        panel.treatsFilePackagesAsDirectories = false
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        let finish: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, !panel.urls.isEmpty else {
                completionHandler(nil)
                return
            }
            completionHandler(panel.urls)
        }
        if let hostWindow = webView.window ?? window {
            panel.beginSheetModal(for: hostWindow, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = navigationAction.request.url else { decisionHandler(.cancel); return }
        if navigationAction.shouldPerformDownload {
            decisionHandler(isTrustedDownloadURL(target) ? .download : .cancel)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if !isMainFrame {
            if isTrustedApplicationURL(target)
                || target.absoluteString == "about:blank"
                || target.absoluteString == "about:srcdoc"
                || target.scheme == "blob" {
                decisionHandler(.allow)
                return
            }
            if navigationAction.navigationType == .linkActivated && (target.scheme == "http" || target.scheme == "https") {
                NSWorkspace.shared.open(target)
            }
            decisionHandler(.cancel)
            return
        }
        if isTrustedApplicationURL(target) {
            decisionHandler(.allow)
            return
        }
        if target.scheme == "http" || target.scheme == "https" { NSWorkspace.shared.open(target) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let target = navigationResponse.response.url else { decisionHandler(.allow); return }
        let httpResponse = navigationResponse.response as? HTTPURLResponse
        let disposition = httpResponse?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        let isAttachment = disposition.contains("attachment")
        if navigationResponse.isForMainFrame && (isAttachment || !navigationResponse.canShowMIMEType) {
            decisionHandler(isTrustedDownloadURL(target) ? .download : .cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard !shuttingDown, !allowingClose else {
            completionHandler(nil)
            return
        }
        let panel = NSSavePanel()
        panel.title = L("保存下载文件", "Save download")
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = Self.sanitizedDownloadFilename(suggestedFilename, fallback: L("下载文件", "download"))
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        let key = ObjectIdentifier(download)
        let finish: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            guard let self = self, response == .OK, let selected = panel.url else {
                completionHandler(nil)
                return
            }
            let destination = selected.standardizedFileURL
            // WKDownload requires a destination URL that does not already exist on disk.
            if FileManager.default.fileExists(atPath: destination.path) {
                let staging = destination.deletingLastPathComponent()
                    .appendingPathComponent(".\(destination.lastPathComponent).dsh-download-\(UUID().uuidString).tmp")
                self.activeDownloads[key] = ActiveDownloadTarget(destination: destination, staging: staging)
                completionHandler(staging)
            } else {
                self.activeDownloads[key] = ActiveDownloadTarget(destination: destination, staging: nil)
                completionHandler(destination)
            }
        }
        if let hostWindow = webView.window ?? window {
            panel.beginSheetModal(for: hostWindow, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let target = activeDownloads.removeValue(forKey: ObjectIdentifier(download)),
              let staging = target.staging else { return }
        do {
            _ = try FileManager.default.replaceItemAt(target.destination, withItemAt: staging)
        } catch {
            writeLauncherLog("download", "replace-failed error=\(error.localizedDescription)")
            try? FileManager.default.removeItem(at: staging)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let target = activeDownloads.removeValue(forKey: ObjectIdentifier(download)),
           let staging = target.staging {
            try? FileManager.default.removeItem(at: staging)
        }
        writeLauncherLog("download", "failed error=\(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        writeLauncherLog("webview", "web-content-process-terminated")
        guard backendStarted, !shuttingDown, !allowingClose else {
            writeLauncherLog("webview-recovery", "ignored-during-shutdown")
            return
        }
        guard !webContentRecoveryPending, webContentRecoveryAttempts < 1 else {
            writeLauncherLog("webview-recovery", "failed reason=repeated-content-process-termination")
            if !webContentRecoveryFailureShown {
                webContentRecoveryFailureShown = true
                let alert = NSAlert()
                alert.messageText = L("工作台界面无法恢复", "The workspace interface could not recover")
                alert.informativeText = L(
                    "DeepSeek Harness 后端仍保持运行。请导出支持报告后重新打开应用。",
                    "The DeepSeek Harness backend remains running. Export a support report, then reopen the app.")
                alert.runModal()
            }
            return
        }

        webContentRecoveryPending = true
        webContentRecoveryAttempts += 1
        writeLauncherLog("webview-recovery", "begin mode=reload reason=content-process-terminated")
        webView.reload()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webContentRecoveryPending else { return }
        webContentRecoveryPending = false
        webContentRecoveryAttempts = 0
        webContentRecoveryFailureShown = false
        writeLauncherLog("webview-recovery", "complete")
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let target = navigationAction.request.url,
           target.scheme == "http" || target.scheme == "https" { NSWorkspace.shared.open(target) }
        return nil
    }
}

let application = NSApplication.shared
private let delegate = AppDelegate()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
