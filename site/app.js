const releaseBase =
  "https://github.com/WSL043/DSH-Portable/releases/latest/download/";
const copy = {
  en: {
    guidesTitle: "Start with your question.",
    guideStart: "How do I start with the portable edition?",
    guideStartText: "Choose a download, connect a model service, and manage plugins as needed. Guide in Chinese.",
    guideOfficial: "How do I make the official desktop app a portable folder?",
    guideOfficialText: "The 1.0 preview runs the official app itself; sessions, settings, plugins, and sign-in stay in the folder. Guide in Chinese.",
    handoffNow: "This computer",
    handoffNowText: "Exit fully; your work stays where it was",
    handoffCarry: "USB drive or external disk",
    handoffCarryText: "Copy the whole folder, keeping its structure",
    handoffThere: "Another computer",
    handoffThereText: "Sessions, settings, and plugins arrive together; keep working",
    guideMove: "What happens to my sessions when I move?",
    guideMoveText: "Same-platform migration and backup: what to take with you. Guide in Chinese.",
    starProject: "GitHub ↗",
    starInvite: "Find it useful? Use the Star button at the top right of the GitHub repository, or share it with someone who needs a portable DSH workspace.",
    starAction: "View on GitHub ↗",
    nativeTitle: "Three native desktop shells. Consistent details.",
    nativeText:
      "Windows, macOS, and Linux native shells support native file and folder pickers, download handling, sidebar and navigation shortcuts, light or dark themes, and 8 UI languages.",
    skip: "Skip to content",
    navPortable: "Portable",
    navChoice: "Which to choose",
    navDownload: "Download",
    heroTitle: "DeepSeek Harness<br>in a portable folder.",
    heroLede:
      "One folder for your sessions, settings, plugins, and workspace.<br>Move it on the same platform; update Portable and core separately.",
    downloadFor: "Download for Windows",
    otherPlatforms: "Other platforms",
    heroNote: 'For most users, we recommend <a class="text-link" href="https://www.deepseek.com/harness/">the official DeepSeek Harness Desktop ↗</a>.',
    stageCaption: "Sessions, settings, plugins, and workspace in one folder.",
    portableTitle: "One folder.<br>Pick up where you left off.",
    portableIntro:
      "Sessions, settings, plugins, and the default workspace stay together. Fully exit, then copy the folder to a USB drive or another computer with the same OS and architecture.",
    migrationGuide: "Read the migration guide ↗",
    factNodeValue: "One folder",
    factLauncher:
      "Sessions, settings, plugins, and the default workspace stay together in the portable directory, with isolated runtime and browser caches.",
    factFiles:
      "After fully exiting, copy the whole folder to a USB drive or a computer with the same OS and architecture, or export plain/encrypted migration archives.",
    downloadsKicker: "Get DSH-Portable",
    downloadsTitle: "Choose your platform",
    downloadsIntro:
      "Downloads below are 0.x stable (currently v0.9.26), hosted on GitHub Releases. See Portable editions above for the 1.x Windows x64 release candidate.",
    recommended: "Recommended",
    windowsPortable: "Windows portable",
    windowsPortableText:
      "For first use with internet access. Run the launcher to create a portable folder beside it.",
    downloadNow: "Download",
    offlineEdition: "Standard ZIP",
    offlineText: "With WebView2 installed: extract the entire ZIP and run DeepSeek-Herness.exe",
    completeOfflineArchive: "Complete offline ZIP",
    completeOfflineText: "For offline PCs without WebView2. This ZIP includes it.",
    completeArchive: "All files",
    archiveText: "Release notes and other builds",
    portableZip: "Portable ZIP",
    portableZipText: "Extract and run. Data stays in the same directory.",
    macosNote:
      'macOS builds are ad-hoc signed and not Apple notarized. If blocked on first launch, Control-click the app and choose Open. <a href="https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.en.md#macos">First-launch guide ↗</a>',
    linuxAppText:
      "Grant execute permission and run. Data stays in the adjacent DSH-Portable-data directory.",
    completeFolder: "Complete portable directory",
    linuxNote:
      'Requires system WebKitGTK 4.1 and AppIndicator. When moving an AppImage, copy the adjacent <code>DSH-Portable-data</code> folder with it. <a href="https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.en.md#linux">Linux guide ↗</a>',
    offlineUpdateGuide: "Offline update guide ↗",
    portableUpdateAssets: "Portable update files",
    portableUpdateAssetsText: "Get the original manifest, signature, and ZIP named by the manifest",
    coreUpdateAssets: "Core update files",
    coreUpdateAssetsText: "Choose JSON, .sig, and ZIP for the same platform and version",
    offlineUpdateNote: "Update files are for an existing installation. The complete offline ZIP above includes WebView2 for first-time deployment. See the offline update guide for download steps.",
    downloadTrust:
      'Windows files are not digitally signed and may trigger SmartScreen or a Windows Security false positive; download only from GitHub Releases, compare the checksums, and see the <a href="https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.en.md#windows-security-removed-the-program-or-blocked-it">user guide</a> if a file is removed. User data stays in <code>data/</code> and the default workspace in <code>workspace/</code>. <a href="https://github.com/WSL043/DSH-Portable/blob/main/CODE_SIGNING.md">Read the code-signing policy</a>.',
    allDownloads: "View Release",
    checksums: "Checksums",
    marketText:
      "Portable ships without preinstalled community plugins. Install and manage them in DSH’s Plugins page; all plugin state stays inside your portable folder.",
    pluginIndexLabel: "DISCOVER / COMMUNITY INDEX",
    pluginIndexTitle: "Add the community index on demand",
    pluginIndexText:
      "Open Plugins → Experimental plugins in DSH to enable Custom plugin indexes, then add the community index URL in Discover to browse and update plugins.",
    copyUrl: "Copy URL",
    pluginTerminalLabel: "ISOLATED CLI",
    pluginTerminalTitle: "Dedicated DSH Terminal, no PATH edits",
    pluginTerminalText:
      "Run <code>dsh.exe</code> on Windows, or open DSH Terminal from the menu or tray on macOS and Linux, to run standard <code>dsh plugin</code> commands; moving the folder updates paths automatically.",
    pluginGuideLink: "Read the plugin & CLI guide ↗",
    statusStableLabel: "Current stable",
    statusContractLabel: "Shell contract",
    statusCoresLabel: "5-platform verified core window",
    statusCoresValue: "0.4.0-rc.1 · 0.4.0-alpha.3/2/1 · 0.3.0-rc.5",
    statusOneXLabel: "1.x official Desktop RC",
    statusOneXValue: "v1.0.0-rc.1 (Windows x64)",
    repairTitle: "Isolated caches. Traceable migration and recovery.",
    repairText:
      "Runtime and WebView caches stay isolated per portable folder. Plain or encrypted data migration, startup records, sanitized support reports, and repair tools protect your personal data.",
    faqTitle: "Common questions",
    faqOfficialQ: "Is this an official DeepSeek desktop app?",
    faqOfficialA:
      'No. DSH-Portable is an independent community project, not an official DeepSeek app, and is not endorsed by DeepSeek. The official desktop app is installer-based; <a href="https://www.deepseek.com/harness/">see the official desktop app</a>.',
    faqNodeQ: "Do I need to install Node.js separately to use a portable package?",
    faqNodeA:
      "No separate Node.js installation is needed to use a packaged stable 0.x build. That is a runtime fact, not the main difference from the official installer.",
    faqDataQ: "Will copying the folder lose my sessions?",
    faqDataA:
      "Fully exit, then copy the whole folder to a USB drive or a computer with the same OS and architecture. Sessions, settings, plugins, and the default workspace move together. You can also export plain or encrypted migration archives from Settings.",
    faqLineQ: "Stable 0.x or the 1.0 preview?",
    faqLineA:
      'If you need a portable edition, start with stable 0.x for Windows, macOS, or Linux. The 1.0 preview (currently v1.0.0-rc.1) runs the unmodified official desktop app on Windows x64 with Shift-launch offline maintenance and rollback, while keeping the official default workspace in Documents. Both can sit side by side. <a href="../guides/official-desktop-portable.html">About the 1.0 preview</a> (in Chinese).',
    faqDefenderQ: "What if Windows Security removed the program?",
    faqDefenderA:
      'Release files are not digitally signed yet and are occasionally misjudged. Download only from GitHub Releases and compare the checksums; the <a href="https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.en.md#windows-security-removed-the-program-or-blocked-it">user guide</a> covers restoring the file and reporting the false positive.',
    faqUpdateQ: "Will an update overwrite my data?",
    faqUpdateA:
      "Portable and the official core update separately under Shell Contract 4, with up to five verified core versions across five platforms (currently 0.3.0-rc.5 through 0.4.0-rc.1), custom mirrors, and offline file updates. Updates keep user data and the workspace in place, with data-preserving rollback and recovery tools.",
    footerCommunity: "Independent community distribution",
    sourceCode: "Source code",
    support: "Support",
    community: "Discussions",
    privacy: "Privacy",
    codeSigning: "Code signing",
    footerLegal:
      "DeepSeek Harness, the DeepSeek name, and its marks belong to DeepSeek. DSH-Portable is independently maintained by WSL043 and is not endorsed by DeepSeek.",
    navPlugins: "Plugins",
    stageBoundary: "Independent community project · Same-platform moves",
    sceneHint: "Actual interface captures · Hover to change the viewing angle",
    followSystem: "Use system appearance",
    folderRuntime: "Bundled runtime & isolated cache",
    folderData: "Sessions, settings, plugins & logs",
    folderWorkspace: "Your default workspace",
    folderFoot: "Your work stays where you choose.",
    factFilesTitle: "Move and resume",
    factBoundaryTitle: "Updates keep your data",
    factBoundary:
      "Portable and the official core update separately under Shell Contract 4, with custom update mirrors and offline file updates; user data and workspace remain in place.",
    factRecoveryTitle: "Recovery when needed",
    factRecovery:
      "Automatic health rollback, checks, targeted repair, sanitized support reports, and DSH-Recovery.exe help resolve issues while preserving personal data.",
    choiceTitle: "Official desktop or portable?",
    choiceIntro:
      "We recommend the official desktop app for most users. Choose DSH-Portable if you want to carry the app and data together in one folder.",
    choiceOfficialLabel: "OFFICIAL DESKTOP",
    choiceOfficialTitle: "DeepSeek official desktop app",
    choiceOfficialInstall: "Installers for Windows x64 and Apple silicon Macs.",
    choiceOfficialUpdates: "Follows the official release schedule.",
    choiceOfficialFit: "A good fit if you want an installed app on one computer.",
    officialDesktopLink: "Download the official desktop app ↗",
    choicePortableLabel: "DSH-PORTABLE",
    choicePortableTitle: "The portable edition of DeepSeek Harness",
    choicePortableInstall:
      "Stable 0.x supports Windows, macOS, and Linux (5 platform builds), without installation or PATH changes.",
    choicePortableUpdates:
      "Portable and core update separately, with custom mirrors, offline file updates, and core-version choice.",
    choicePortableMove:
      "After fully exiting, copy the folder to a USB drive or a computer on the same platform.",
    choicePortableFit:
      "A good fit if you want to carry it between devices or control update timing.",
    portableDownloadsLink: "View stable downloads ↗",
    projectBoundary:
      "DSH-Portable is an independent community project. Hands-on maintenance and Portable releases may become less frequent. The focus will be on portability, compatibility, and important fixes.",
    linesTitle: "Portable editions",
    linesIntro:
      "If you need a portable edition, start with stable 0.x.",
    stableLineLabel: "CURRENT STABLE · v0.9.26",
    stableLineTitle: "Stable 0.x (Native)",
    stableLineText:
      '<ul class="line-points"><li>Stable 0.x supports Windows x64, macOS (arm64 / x64), and Linux (x64 / arm64).</li><li>Under Shell Contract 4, Portable and the official DSH core update separately across five platforms, currently verified from 0.3.0-rc.5 through 0.4.0-rc.1 (up to five versions).</li><li>No install and no system PATH changes; copy the folder or export a migration archive to take it with you.</li></ul><p><a href="#downloads">See downloads</a></p>',
    developmentLineLabel: "RELEASE CANDIDATE · v1.0.0-rc.1",
    developmentLineTitle: "1.0 line: runs the official desktop app itself",
    developmentLineText:
      '<ul class="line-points"><li>Runs unmodified signed official Desktop binaries (Authenticode and SHA-512 verified); sessions, settings, plugins, and sign-in stay in the folder while the official default workspace remains in Documents.</li><li>When the official app ships a new version, "Install and Restart" follows it with automatic rollback on startup failure; hold Shift at launch for offline update, repair, and rollback.</li><li>Windows x64 release candidate (full and lite ZIPs). Extract it into a separate folder.</li></ul><p><a href="https://github.com/WSL043/DSH-Portable/releases/tag/v1.0.0-rc.1">Download the release candidate</a> · <a href="../guides/official-desktop-portable.html">About the 1.0 preview</a></p>',
    pluginsTitle: "Plugin tools,<br>kept in your folder.",
    desktopTitle: "Controlled updates. Your data stays put.",
    desktopIntro:
      "Native shells on three platforms, independent Shell Contract 4 core updates, and data-preserving migration, rollback, and recovery tools.",
    shortcutSidebar: "Sidebar",
    shortcutFullscreen: "Full screen",
    updateTitle: "Portable and core update separately.",
    updateText:
      "Compatible official cores enter the 5-platform stable channel independently (up to five verified versions); custom update mirrors and Windows offline Get files / Update from file are built in.",
  },
};

const zhCopy = new Map(
  [...document.querySelectorAll("[data-i18n]")].map((element) => [
    element.dataset.i18n,
    element.innerHTML,
  ]),
);
const languageSwitch = document.querySelector("[data-language-switch]");
const motionControl = document.querySelector("[data-motion-control]");
const productShot = document.querySelector("[data-product-shot]");
const productShotLight = document.querySelector("[data-product-shot-light]");
const migrationGuide = document.querySelector("[data-migration-guide]");
const pluginGuide = document.querySelector("[data-plugin-guide]");
const systemMotionPreference = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
);

function readSavedMotion() {
  try {
    return localStorage.getItem("dsh-portable-motion");
  } catch {
    return null;
  }
}

function saveMotion(preference) {
  try {
    localStorage.setItem("dsh-portable-motion", preference);
  } catch {
    /* Storage is an enhancement, not a requirement. */
  }
}

function motionEnabled() {
  return document.documentElement.dataset.motion === "full";
}

function updateMotionControlCopy() {
  const english = document.documentElement.lang.startsWith("en");
  const enabled = motionEnabled();
  motionControl.textContent = english
    ? `Motion ${enabled ? "on" : "off"}`
    : `动效${enabled ? "开" : "关"}`;
  motionControl.setAttribute(
    "aria-label",
    english
      ? `${enabled ? "Disable" : "Enable"} page motion`
      : `${enabled ? "关闭" : "开启"}页面动效`,
  );
  motionControl.setAttribute("aria-pressed", String(enabled));
}

function applyMotion(preference = "auto", persist = false) {
  const resolvedMotion =
    preference === "full" ||
    (preference === "auto" && !systemMotionPreference.matches)
      ? "full"
      : "reduced";
  document.documentElement.dataset.motion = resolvedMotion;
  if (persist) saveMotion(resolvedMotion);
  updateMotionControlCopy();
}

applyMotion(readSavedMotion() || "auto");
motionControl.addEventListener("click", () =>
  applyMotion(motionEnabled() ? "reduced" : "full", true),
);
systemMotionPreference.addEventListener("change", () => {
  if (!readSavedMotion()) applyMotion("auto");
});

function primaryLabel(language, currentPlatform) {
  const labels =
    language === "en"
      ? {
          windows: "Download for Windows",
          macos: "Download for macOS",
          linux: "Download for Linux",
        }
      : {
          windows: "下载 Windows 便携版",
          macos: "下载 macOS 版",
          linux: "下载 Linux 版",
        };
  return labels[currentPlatform];
}

function setLanguage(language) {
  const lang = language === "en" ? "en" : "zh";
  document.querySelectorAll("[data-i18n]").forEach((element) => {
    const key = element.dataset.i18n;
    element.innerHTML =
      lang === "en"
        ? (copy.en[key] ?? element.innerHTML)
        : (zhCopy.get(key) ?? element.innerHTML);
  });
  applyLanguageChrome(lang);
}

const copyResetCleanups = [];
function applyLanguageChrome(lang) {
  pageLanguage = lang;
  for (const cancel of copyResetCleanups) cancel();
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  document.querySelector("[data-i18n='downloadFor']").textContent =
    primaryLabel(lang, platform);
  languageSwitch.textContent = lang === "en" ? "中" : "EN";
  languageSwitch.setAttribute(
    "aria-label",
    lang === "en" ? "切换到中文" : "Switch to English",
  );
  languageSwitch.href = lang === "en" ? "../" : "en/";
  languageSwitch.hreflang = lang === "en" ? "zh-CN" : "en";
  languageSwitch.lang = lang === "en" ? "zh-CN" : "en";
  updateMotionControlCopy();
  const assetBase = lang === "en" ? "../assets/" : "assets/";
  productShot.src = `${assetBase}${lang === "en" ? "dsh-interface-en.png" : "dsh-interface-zh.png"}`;
  productShot.alt =
    lang === "en"
      ? "DeepSeek Harness workspace in DSH-Portable"
      : "DSH-Portable 中的 DeepSeek Harness 桌面工作台";
  if (productShotLight) {
    productShotLight.src = `${assetBase}${lang === "en" ? "dsh-workspace-0.6.4.png" : "dsh-interface-zh-light.png"}`;
  }
  migrationGuide.href =
    lang === "en"
      ? "https://github.com/WSL043/DSH-Portable/blob/main/docs/move-between-computers.en.md"
      : "https://github.com/WSL043/DSH-Portable/blob/main/docs/move-between-computers.md";
  if (pluginGuide) {
    pluginGuide.href =
      lang === "en"
        ? "https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.en.md#plugins"
        : "https://github.com/WSL043/DSH-Portable/blob/main/docs/user-guide.zh-CN.md#插件";
  }
  const labels =
    lang === "en"
      ? {
          "[data-brand-home]": ["aria-label", "DSH-Portable home"],
          "[data-primary-nav]": ["aria-label", "Primary"],
          "[data-handoff-list]": ["aria-label", "Move the folder"],
          "[data-status-strip]": ["aria-label", "Current release and channel status"],
          "[data-platform-tablist]": ["aria-label", "Operating system"],
          "[data-mac-arch-group]": ["aria-label", "Mac architecture"],
          "[data-linux-arch-group]": ["aria-label", "Linux architecture"],
          "[data-screenshot]": ["aria-label", "Enlarge desktop navigation screenshot"],
          "[data-desktop-shot-img]": ["alt", "Portable dark desktop navigation bar and menu"],
          ".screenshot-dialog": ["aria-label", "Screenshot preview"],
          "[data-close-screenshot]": ["aria-label", "Close screenshot"],
          ".float-bar": ["aria-label", "Quick"],
        }
      : {
          "[data-brand-home]": ["aria-label", "DSH-Portable 首页"],
          "[data-primary-nav]": ["aria-label", "主导航"],
          "[data-handoff-list]": ["aria-label", "移动便携文件夹"],
          "[data-status-strip]": ["aria-label", "当前版本与通道状态"],
          "[data-platform-tablist]": ["aria-label", "选择操作系统"],
          "[data-mac-arch-group]": ["aria-label", "选择 Mac 架构"],
          "[data-linux-arch-group]": ["aria-label", "选择 Linux 架构"],
          "[data-screenshot]": ["aria-label", "放大查看原生桌面导航栏截图"],
          "[data-desktop-shot-img]": ["alt", "DSH-Portable 暗色原生桌面导航栏与菜单"],
          ".screenshot-dialog": ["aria-label", "截图预览"],
          "[data-close-screenshot]": ["aria-label", "关闭截图预览"],
          ".float-bar": ["aria-label", "快速跳转"],
        };
  for (const [selector, [attr, value]] of Object.entries(labels)) {
    const el = document.querySelector(selector);
    if (el) el.setAttribute(attr, value);
  }
}

const platformTabs = [...document.querySelectorAll("[data-platform-tab]")];
const platformPanels = [...document.querySelectorAll("[data-platform-panel]")];

function selectPlatform(selectedPlatform) {
  platformTabs.forEach((tab) => {
    const selected = tab.dataset.platformTab === selectedPlatform;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  platformPanels.forEach((panel) => {
    panel.hidden = panel.dataset.platformPanel !== selectedPlatform;
  });
}

platformTabs.forEach((tab) =>
  tab.addEventListener("click", () => selectPlatform(tab.dataset.platformTab)),
);
platformTabs.forEach((tab, index) =>
  tab.addEventListener("keydown", (event) => {
    let nextIndex = null;
    if (event.key === "ArrowRight")
      nextIndex = (index + 1) % platformTabs.length;
    if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + platformTabs.length) % platformTabs.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = platformTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    platformTabs[nextIndex].focus();
    selectPlatform(platformTabs[nextIndex].dataset.platformTab);
  }),
);

function bindArchitecture(panelName, fileMap) {
  const panel = document.querySelector(`[data-platform-panel="${panelName}"]`);
  const buttons = [...panel.querySelectorAll("[data-arch]")];
  const setArchitecture = (architecture) => {
    buttons.forEach((button) => {
      button.classList.toggle(
        "is-active",
        button.dataset.arch === architecture,
      );
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.arch === architecture),
      );
    });
    Object.entries(fileMap).forEach(([selector, filenames]) => {
      panel.querySelector(selector).href =
        releaseBase + filenames[architecture];
    });
  };
  buttons.forEach((button) =>
    button.addEventListener("click", () =>
      setArchitecture(button.dataset.arch),
    ),
  );
  return setArchitecture;
}

const setMacArchitecture = bindArchitecture("macos", {
  "[data-mac-download='zip']": {
    arm64: "DSH-Portable-macos-arm64.zip",
    x64: "DSH-Portable-macos-x64.zip",
  },
});
const setLinuxArchitecture = bindArchitecture("linux", {
  "[data-linux-download='appimage']": {
    x64: "DeepSeek-Herness-linux-x64.AppImage",
    arm64: "DeepSeek-Herness-linux-arm64.AppImage",
  },
  "[data-linux-download='archive']": {
    x64: "DSH-Portable-linux-x64.tar.gz",
    arm64: "DSH-Portable-linux-arm64.tar.gz",
  },
});

function detectedPlatform() {
  const value =
    `${navigator.userAgentData?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent}`.toLowerCase();
  if (value.includes("mac")) return "macos";
  if (value.includes("linux") || value.includes("x11")) return "linux";
  return "windows";
}

const platform = detectedPlatform();
const isArm = /arm|aarch64/i.test(
  `${navigator.userAgentData?.platform ?? ""} ${navigator.platform ?? ""}`,
);
selectPlatform(platform);
setMacArchitecture("arm64");
setLinuxArchitecture(isArm ? "arm64" : "x64");

const primaryFiles = {
  windows: "DSH-Portable-windows-x64.exe",
  macos: "DSH-Portable-macos-arm64.zip",
  linux: isArm
    ? "DeepSeek-Herness-linux-arm64.AppImage"
    : "DeepSeek-Herness-linux-x64.AppImage",
};
document.querySelectorAll("[data-primary-download]").forEach((link) => {
  link.href =
    platform === "macos" ? "#downloads" : releaseBase + primaryFiles[platform];
});

const initialLanguage =
  document.querySelector("meta[name='dsh-page-language']")?.content === "en"
    ? "en"
    : "zh";
let pageLanguage = initialLanguage;
setLanguage(initialLanguage);
const themeToggle = document.querySelector(".theme-toggle");
const systemTheme = matchMedia("(prefers-color-scheme: light)");
let themeMode = "system";
try {
  themeMode = localStorage.getItem("dsh-portable-theme") || "system";
} catch {}
if (!["light", "dark", "system"].includes(themeMode)) themeMode = "system";
function applyTheme(save = false) {
  const light =
    themeMode === "light" || (themeMode === "system" && systemTheme.matches);
  document.documentElement.dataset.theme = light ? "light" : "dark";
  document.documentElement.style.colorScheme = light ? "light" : "dark";
  const english = pageLanguage === "en";
  themeToggle.querySelector(".theme-icon").textContent = light ? "☾" : "☼";
  themeToggle.querySelector(".theme-label").textContent = english
    ? light
      ? "Dark"
      : "Light"
    : light
      ? "暗色"
      : "亮色";
  themeToggle.setAttribute(
    "aria-label",
    english
      ? light
        ? "Switch to dark mode"
        : "Switch to light mode"
      : light
        ? "切换到暗色"
        : "切换到亮色",
  );
  document
    .querySelector("#follow-system")
    .setAttribute("aria-pressed", String(themeMode === "system"));
  document.querySelector('meta[name="theme-color"]').content = light
    ? "#f7f7f5"
    : "#101010";
  if (save)
    try {
      localStorage.setItem("dsh-portable-theme", themeMode);
    } catch {}
}
themeToggle.addEventListener("click", () => {
  themeMode =
    document.documentElement.dataset.theme === "light" ? "dark" : "light";
  applyTheme(true);
});
document.querySelector("#follow-system").addEventListener("click", () => {
  themeMode = "system";
  applyTheme(true);
});
systemTheme.addEventListener("change", () => {
  if (themeMode === "system") applyTheme();
});
addEventListener("storage", (event) => {
  if (event.key !== "dsh-portable-theme") return;
  const next = event.newValue || "system";
  themeMode = ["light", "dark", "system"].includes(next) ? next : "system";
  applyTheme();
});
applyTheme();
requestAnimationFrame(() =>
  requestAnimationFrame(() =>
    document.documentElement.classList.add("theme-ready"),
  ),
);

const screenshotDialog = document.querySelector(".screenshot-dialog");
const screenshotDialogImage = screenshotDialog.querySelector("img");
document.querySelectorAll("[data-screenshot]").forEach((button) =>
  button.addEventListener("click", () => {
    const source = button.querySelector("img");
    screenshotDialogImage.src = source.src;
    screenshotDialogImage.alt = source.alt;
    screenshotDialogImage.hidden = false;
    screenshotDialog.showModal();
  }),
);
document
  .querySelector("[data-close-screenshot]")
  .addEventListener("click", () => screenshotDialog.close());
screenshotDialog.addEventListener("close", () => {
  screenshotDialogImage.hidden = true;
  screenshotDialogImage.removeAttribute("src");
  screenshotDialogImage.alt = "";
});
if (!("closedBy" in HTMLDialogElement.prototype)) {
  screenshotDialog.addEventListener("click", (event) => {
    if (event.target !== screenshotDialog) return;
    const r = screenshotDialog.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      screenshotDialog.close();
  });
}

document.querySelectorAll("[data-copy-target]").forEach((button) => {
  let resetTimer = 0;
  let copyEpoch = 0;
  const status = button.closest(".plugin-card")?.querySelector("[data-copy-status]");
  copyResetCleanups.push(() => {
    copyEpoch++;
    clearTimeout(resetTimer);
    resetTimer = 0;
    if (status) status.textContent = "";
  });
  button.addEventListener("click", async () => {
    const target = document.getElementById(button.dataset.copyTarget);
    if (!target) return;
    const epoch = ++copyEpoch;
    const text = target.textContent.trim();
    const english = pageLanguage === "en";
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {}
    if (epoch !== copyEpoch) return;
    if (!copied) {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      try {
        copied = document.execCommand("copy");
      } catch {}
      selection?.removeAllRanges();
    }
    const label = copied
      ? english ? "Copied" : "已复制"
      : english ? "Select to copy" : "请手动复制";
    button.textContent = label;
    if (status) status.textContent = label;
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetTimer = 0;
      if (epoch !== copyEpoch) return;
      button.textContent = pageLanguage === "en" ? copy.en.copyUrl : "复制地址";
      if (status) status.textContent = "";
    }, 2200);
  });
});
// The readable page and real screenshots remain available if WebGL or its module fails.
import("./scene.js").catch(() =>
  document.querySelector("[data-hero]").classList.add("scene-unavailable"),
);
// The mist keeps drifting behind the rest of the page; the page stays fully readable without it.
import("./mist.js").catch(() => {});

// Switch language in place, like the theme: fetch the other route, fade its copy in, keep the scene running.
const html = document.documentElement;
const languagePages = new Map();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function absolutize(scope, base) {
  scope.querySelectorAll("[href], [src]").forEach((element) => {
    for (const name of ["href", "src"]) {
      const value = element.getAttribute(name);
      if (value && !value.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(value))
        element.setAttribute(name, new URL(value, base).href);
    }
  });
}
function languagePage(url) {
  if (!languagePages.has(url))
    languagePages.set(
      url,
      fetch(url)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .then((source) => {
          const next = new DOMParser().parseFromString(source, "text/html");
          absolutize(next, url);
          return next;
        })
        .catch((error) => {
          languagePages.delete(url);
          throw error;
        }),
    );
  return languagePages.get(url);
}
const headFields = [
  ['meta[name="description"]', "content"],
  ['meta[property="og:title"]', "content"],
  ['meta[property="og:description"]', "content"],
  ['meta[property="og:url"]', "content"],
  ['meta[property="og:locale"]', "content"],
  ['meta[property="og:image"]', "content"],
  ['meta[name="twitter:title"]', "content"],
  ['meta[name="twitter:description"]', "content"],
  ['meta[name="twitter:image"]', "content"],
  ['link[rel="canonical"]', "href"],
  ['meta[name="dsh-page-language"]', "content"],
];
async function switchLanguage(url, push) {
  const next = await languagePage(url);
  const lang = next.documentElement.lang.startsWith("en") ? "en" : "zh";
  const animate = motionEnabled();
  const current = [...document.querySelectorAll("[data-i18n]")];
  const incoming = [...next.querySelectorAll("[data-i18n]")];
  try {
    if (animate) {
      // Copy on screen changes in a short wave from the top; everything else changes at once.
      let order = 0;
      current.forEach((element) => {
        const box = element.getBoundingClientRect();
        const onScreen = box.bottom > 0 && box.top < innerHeight && box.width > 0;
        element.style.setProperty("--ld", onScreen ? `${Math.min(order++, 14) * 28}ms` : "0ms");
      });
      html.classList.add("lang-out");
      await wait(260);
    }
    absolutize(document, location.href);
    if (push) history.pushState({ lang }, "", url);
    current.forEach((element, index) => {
      const key = element.dataset.i18n;
      const source =
        incoming[index]?.dataset.i18n === key
          ? incoming[index]
          : next.querySelector(`[data-i18n="${key}"]`);
      if (source) element.innerHTML = source.innerHTML;
    });
    document.title = next.title;
    for (const [selector, name] of headFields) {
      const from = next.querySelector(selector);
      const to = document.querySelector(selector);
      if (from && to) to.setAttribute(name, from.getAttribute(name));
    }
    applyLanguageChrome(lang);
    applyTheme();
    if (animate) {
      html.classList.replace("lang-out", "lang-in");
      await wait(1100);
    }
  } finally {
    html.classList.remove("lang-out", "lang-in");
  }
}
let languageBusy = false;
function goToLanguage(url, push) {
  if (languageBusy) return;
  languageBusy = true;
  switchLanguage(url, push)
    .catch(() => location.assign(url))
    .finally(() => (languageBusy = false));
}
languageSwitch.addEventListener("click", (event) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!("fetch" in window) || !history.pushState || location.protocol === "file:") return;
  event.preventDefault();
  goToLanguage(languageSwitch.href, true);
});
for (const type of ["pointerenter", "focus", "touchstart"])
  languageSwitch.addEventListener(type, () => languagePage(languageSwitch.href).catch(() => {}), { passive: true });
addEventListener("popstate", () => {
  const lang = /\/en\/(index\.html)?$/.test(location.pathname) ? "en" : "zh";
  if (lang !== pageLanguage) goToLanguage(location.href, false);
});

// The hero copy plays its entrance once; later language switches use their own fade.
setTimeout(() => html.classList.add("hero-settled"), 2400);

// Sections surface out of the mist as they scroll into view.
const revealSelector = [
  ".section-heading > div > *",
  ".section-heading > p",
  ".section-description",
  ".folder-visual",
  ".portable-facts > div",
  ".portable-copy > .text-link",
  ".handoff",
  ".choice-card",
  ".project-boundary",
  ".line-heading",
  ".line-card",
  ".plugin-card",
  ".status-strip",
  ".desktop-shot",
  ".desktop-notes article",
  ".guide-link-grid a",
  ".download-shell",
  ".faq-list details",
].join(",");
if ("IntersectionObserver" in window) {
  const revealer = new IntersectionObserver(
    (entries) =>
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-in");
        revealer.unobserve(entry.target);
      }),
    { rootMargin: "0px 0px -8% 0px" },
  );
  document.querySelectorAll(revealSelector).forEach((element) => {
    const siblings = [...element.parentElement.children].filter((child) => child.matches(revealSelector));
    element.style.setProperty("--rd", `${Math.min(siblings.indexOf(element), 6) * 110}ms`);
    element.dataset.reveal = "";
    element.addEventListener("animationend", (event) => {
      if (event.target === element && event.animationName === "surface") element.classList.add("revealed");
    });
    revealer.observe(element);
  });
  html.classList.add("reveal-ready");
}

// A soft light follows the pointer across cards and lights the nearest stretch of their border.
document.querySelectorAll(".folder-visual, .choice-card, .line-card, .plugin-card, .status-strip, .download-shell").forEach((card) => {
  card.classList.add("spot");
  card.addEventListener(
    "pointermove",
    (event) => {
      const box = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${event.clientX - box.left}px`);
      card.style.setProperty("--my", `${event.clientY - box.top}px`);
    },
    { passive: true },
  );
});

// The platform tab underline slides to the selected tab.
const tabList = document.querySelector(".platform-tabs");
const tabInk = document.createElement("i");
tabInk.className = "tab-ink";
tabInk.setAttribute("aria-hidden", "true");
tabList.append(tabInk);
function moveTabInk() {
  const selected = tabList.querySelector('[aria-selected="true"]');
  if (!selected || !selected.offsetWidth) return;
  tabInk.style.width = `${selected.offsetWidth}px`;
  tabInk.style.transform = `translateX(${selected.offsetLeft}px)`;
}
new MutationObserver(moveTabInk).observe(tabList, { attributes: true, subtree: true, attributeFilter: ["aria-selected"] });
new ResizeObserver(moveTabInk).observe(tabList);
moveTabInk();
requestAnimationFrame(() => tabList.classList.add("has-ink"));

const fullMotion = () => html.dataset.motion === "full";
const finePointer = matchMedia("(hover: hover) and (pointer: fine)");

// The hero copy drifts up and dissolves as the page scrolls away from it.
const heroSection = document.querySelector("[data-hero]");
let outFrame = 0;
function heroOut() {
  outFrame = 0;
  const out = fullMotion() ? Math.min(1, Math.max(0, scrollY / heroSection.offsetHeight)) : 0;
  html.style.setProperty("--out", out.toFixed(4));
}
addEventListener("scroll", () => (outFrame ||= requestAnimationFrame(heroOut)), { passive: true });
heroOut();

// Small labels resolve like a signal coming through.
const glyphs = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789/_·";
function decode(element) {
  if (!fullMotion() || element.dataset.decoded) return;
  element.dataset.decoded = "1";
  const final = element.textContent;
  const start = performance.now();
  const duration = 260 + final.length * 22;
  const step = (now) => {
    const progress = Math.min(1, (now - start) / duration);
    let text = "";
    for (let index = 0; index < final.length; index++) {
      const char = final[index];
      if (char === " " || index / final.length < progress) text += char;
      else text += glyphs[(Math.random() * glyphs.length) | 0];
    }
    element.textContent = progress < 1 ? text : final;
    if (progress < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
const decodeSelector = ".eyebrow:not([data-i18n]), .section-kicker:not([data-i18n])";
if ("IntersectionObserver" in window) {
  const decoder = new IntersectionObserver(
    (entries) =>
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        decoder.unobserve(entry.target);
        setTimeout(() => decode(entry.target), 260);
      }),
    { rootMargin: "0px 0px -10% 0px" },
  );
  document.querySelectorAll(decodeSelector).forEach((element) => decoder.observe(element));
}

// Showcase surfaces tilt toward the pointer and catch a glare.
document.querySelectorAll(".folder-visual").forEach((surface) => {
  surface.classList.add("tilt");
  if (surface.matches(".image-button")) {
    const glare = document.createElement("span");
    glare.className = "glare";
    glare.setAttribute("aria-hidden", "true");
    surface.append(glare);
  }
  surface.addEventListener(
    "pointermove",
    (event) => {
      if (!fullMotion() || !finePointer.matches) return;
      const box = surface.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width;
      const y = (event.clientY - box.top) / box.height;
      surface.style.setProperty("--mx", `${x * box.width}px`);
      surface.style.setProperty("--my", `${y * box.height}px`);
      surface.style.setProperty("--rx", `${((0.5 - y) * 5).toFixed(2)}deg`);
      surface.style.setProperty("--ry", `${((x - 0.5) * 7).toFixed(2)}deg`);
      surface.classList.add("is-tilting");
    },
    { passive: true },
  );
  surface.addEventListener("pointerleave", () => {
    surface.classList.remove("is-tilting");
    surface.style.setProperty("--rx", "0deg");
    surface.style.setProperty("--ry", "0deg");
  });
});

// Download buttons stay exactly where they are; a band of light crosses them on hover.
document.querySelectorAll(".download-button, .panel-download, .nav-download").forEach((button) => button.classList.add("sheen"));

// After the hero, a slim bar keeps navigation and the download one click away.
const bar = document.createElement("nav");
bar.className = "float-bar";
bar.setAttribute("aria-label", pageLanguage === "en" ? "Quick" : "快速跳转");
bar.inert = true;
const barLinks = [...document.querySelectorAll(".site-header nav .nav-wide")]
  .map((link) => link.cloneNode(true))
  .concat(document.querySelector(".site-header .nav-download").cloneNode(true));
const barBrand = document.querySelector(".site-header .brand").cloneNode(true);
barBrand.removeAttribute("aria-label");
const barNav = document.createElement("div");
barNav.className = "float-links";
barNav.append(...barLinks);
const barProgress = document.createElement("i");
barProgress.className = "float-progress";
bar.append(barBrand, barNav, barProgress);
document.body.append(bar);
let barFrame = 0;
function updateBar() {
  barFrame = 0;
  const shown = scrollY > heroSection.offsetHeight * 0.82;
  bar.classList.toggle("is-shown", shown);
  bar.inert = !shown;
  const max = document.documentElement.scrollHeight - innerHeight;
  bar.style.setProperty("--progress", max > 0 ? (scrollY / max).toFixed(4) : "0");
}
addEventListener("scroll", () => (barFrame ||= requestAnimationFrame(updateBar)), { passive: true });
addEventListener("resize", updateBar);
updateBar();
if ("IntersectionObserver" in window) {
  const sectionLinks = new Map(
    barLinks.map((link) => [link.getAttribute("href").replace(/^.*#/, ""), link]),
  );
  const currentObserver = new IntersectionObserver(
    (entries) =>
      entries.forEach((entry) => {
        const link = sectionLinks.get(entry.target.id);
        if (link) link.classList.toggle("is-current", entry.isIntersecting);
      }),
    { rootMargin: "-45% 0px -50% 0px" },
  );
  sectionLinks.forEach((_, id) => {
    const section = document.getElementById(id);
    if (section) currentObserver.observe(section);
  });
}
