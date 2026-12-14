# DSH-Portable 用户指南

> 截图拍摄于旧版本时以当前界面为准。

## 目录

- [组件边界与发布节奏](#组件边界与发布节奏)
- [Windows 桌面操作与快捷键](#windows-桌面操作)
- [更新与修复](#更新与修复)
- [便携数据与迁移](#便携数据)
- [DSH 终端与插件管理命令](#dsh-终端与插件管理)
- [插件发现与安装](#插件)
- [DSH-Recovery.exe](#dsh-recoveryexe)
- [Linux AppImage 与完整目录](#linux)
- [macOS 首次打开](#macos)
- [离线部署](#离线部署)
<p align="center">
  <img src="../assets/DSH-Portable.svg" width="82" alt="DeepSeek Harness">
</p>

<h1 align="center">DSH-Portable</h1>

<p align="center">
  <strong>把 Agent 和工作环境一起带走。</strong><br>
  解压启动，免配 Node.js。会话、设置、插件与默认工作区集中保存；换电脑不用从头配置。
</p>

<p align="center">
  <a href="https://wsl043.github.io/DSH-Portable/"><strong>官网</strong></a>
  · <a href="https://github.com/WSL043/DSH-Portable/releases/latest"><strong>下载</strong></a>
  · <a href="#三步启动">开始使用</a>
  · <a href="move-between-computers.md">迁移</a>
  · <a href="#插件">插件</a>
  · <a href="#获取帮助">帮助</a>
  · <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/WSL043/DSH-Portable"><img src="https://img.shields.io/github/stars/WSL043/DSH-Portable?style=flat-square&amp;label=Stars&amp;color=171717&amp;logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/WSL043/DSH-Portable/releases/latest"><img src="https://img.shields.io/github/v/release/WSL043/DSH-Portable?display_name=tag&label=%E7%89%88%E6%9C%AC&style=flat-square&color=171717" alt="最新版本"></a>
  <a href="https://github.com/WSL043/DSH-Portable/releases"><img src="https://img.shields.io/github/downloads/WSL043/DSH-Portable/total?style=flat-square&label=%E4%B8%8B%E8%BD%BD&color=171717" alt="GitHub 下载量"></a>
  <a href="https://github.com/WSL043/DSH-Portable/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/WSL043/DSH-Portable/ci.yml?branch=main&style=flat-square&label=%E6%9E%84%E5%BB%BA&color=171717" alt="跨平台构建状态"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/WSL043/DSH-Portable?style=flat-square&label=%E8%AE%B8%E5%8F%AF&color=171717" alt="Apache-2.0 许可证"></a>
</p>

<p align="center">
  <a href="https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64.exe"><strong>下载 Windows 便携版（推荐）</strong></a>
</p>

<p align="center">
  <img src="../assets/portable-hero-zh.png" width="1040" alt="DSH-Portable：以真实 DSH 暗色主界面为参考的便携工作环境主视觉">
</p>

> [!NOTE]
> DSH-Portable 是独立社区发行版，不是 DeepSeek 官方桌面应用。它内置经过适配和成品测试的官方 DeepSeek Harness 预览版本。

<p align="center"><sub>主视觉基于真实 DSH 界面制作；AI 辅助合成，非实机截图。</sub></p>

## 不只是一个桌面窗口

| 免配环境 | 界面装插件 | 环境可移动 | 更新留数据 |
| --- | --- | --- | --- |
| 运行环境随包提供 | 内置 [dsh-market](https://github.com/dsh-market/dsh-market)，搜索后点击安装 | 完全退出后复制目录，同系统同架构继续 | Portable 与内核分别更新，保留会话、设置和插件 |

[查看官网与界面](https://wsl043.github.io/DSH-Portable/) · [直接下载](#下载)

**装好能用，搬走能用，升级出问题也有恢复入口。** Portable 专注环境交付、独立内核更新、迁移和修复；Agent 能力由官方 DSH 提供。内置市场融入 [dsh-market](https://github.com/dsh-market/dsh-market)，无需自己输入安装命令。

[反馈问题](https://github.com/WSL043/DSH-Portable/issues/new/choose) · [提出建议](https://github.com/WSL043/DSH-Portable/discussions/new) · 如果它帮你省下了配置时间，欢迎在[仓库首页点 Star](https://github.com/WSL043/DSH-Portable)。

默认附带图片查看器和会话管理插件，可按需卸载。官方补齐的能力逐步交回官方，Portable 重点维护便携、更新与恢复。

<details>
<summary>查看历史实机界面（界面以当前版本为准）</summary>

![DSH-Portable 0.6.4 工作台实测截图](../assets/dsh-workspace-0.6.4.png)

![0.6.5-rc.1 更新设置实机截图](../assets/portable-updates.png)

Portable 与内核分别选择；可用版本以应用内兼容检查为准。当前入口为设置 → 更新。

</details>

## 为什么是 Portable

想用 DeepSeek Harness，但不想先配置运行环境、记住启动命令，或每次换电脑都重新整理插件和会话？Portable 把这些日常操作放进一个可移动的桌面工作环境：下载启动器或解压完整包，连接自己的模型服务，就可以开始使用。

| 你想做什么 | 在 Portable 中怎么做 |
| --- | --- |
| **直接开始工作** | 自带 Node.js 和插件工具，通过桌面入口启动，无需先安装开发环境。 |
| **点几下装插件** | 通过官方 DSH 插件页面发现、安装和管理插件。 |
| **把环境带走** | 完全退出后，复制文件夹到相同操作系统和 CPU 架构的电脑；外部项目需另外搬迁。 |
| **长期保留自己的配置** | 产品更新保留会话、设置、插件和工作区；官方内核与 Portable 分开提供更新。 |
| **像桌面应用一样使用** | 独立窗口、托盘、快捷键、全屏、任务通知和窗口位置恢复。 |
| **出了问题能排查** | 从设置导出脱敏支持报告，或检查并修复可再生的程序组件。 |

如果你已经习惯自行部署官方 DSH、管理运行环境并在终端启动，也可以继续使用上游。Portable 的价值是把安装、桌面操作、移动和维护集中起来；模型能力仍来自你连接的服务。标准 ZIP 可免去首次下载程序组件，但在线模型和新插件下载仍需网络。

离线部署需提前准备本地模型服务与模型权重。Windows 标准 ZIP 需要系统 WebView2；[完整离线 ZIP](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64-complete-offline.zip) 内含 WebView2。验收范围见[离线部署说明](offline-deployment-acceptance.md)。

| 一个文件夹 | 换位置继续 | 更新不动数据 |
| --- | --- | --- |
| 会话、设置、插件和默认工作区放在一起。 | 退出后复制到另一块硬盘、U 盘或相同平台的电脑，重新打开即可。 | 更新替换可再生的程序组件，保留你的会话、凭据、插件和工作区。 |

运行环境和插件工具随产品放在自己的目录内，目标电脑无需预装 Node.js 或 pnpm，系统 `PATH` 也不会被修改。Portable 仍提供独立窗口、系统托盘、最近会话、任务通知、窗口位置恢复和更新流程。

Windows 开启“任务通知”后，后台任务完成或需要回答、批准时会显示系统通知。完成通知可回复原任务；审批通知提供“拒绝”和“允许一次”，简单单选问题可直接回答，复杂问题会打开对应任务。通知展开由 Windows 控制；任务栏图标统计尚未查看的完成任务，打开或回复后清除。

| 从哪里开始 | Portable 为你处理什么 |
| --- | --- |
| **联网使用** | 下载轻量启动器，把它放到希望保存的位置后运行；它会在旁边自动准备并校验完整工作目录。 |
| **离线使用** | 完整 ZIP 自带官方 DSH、运行环境和 WebView2。 |
| **同平台换电脑或 U 盘** | 复制文件夹即可；启动时修正由 Portable 管理的旧路径。 |
| **只迁移个人数据** | 导出同一份迁移内容，可选择普通包或密码加密的私密包。 |
| **长期更新** | DSH-Portable 与官方 DSH 内核分开更新，均保留 `data` 和 `workspace`。 |
| **出现异常** | 内置只读检查、保留数据的精准修复和脱敏支持报告。 |

标准 ZIP 包含 DSH 和 Node；完整离线 ZIP 另外携带 WebView2，供系统缺少运行时时使用。具体体积见下载表及对应 Release 附件。官方 DSH 运行环境以一个经过校验的紧凑包随附，首次在本机准备，之后复用；会话、设置、插件和工作区仍在 Portable 文件夹中。这样保留完整插件运行时，也减少复制和更新要处理的小文件。

### 组件边界与发布节奏

DSH-Portable 的桌面壳、便携目录、更新、修复和迁移流程由本项目维护；官方 DSH 是随包锁定并单独验证的上游内核。两者使用独立版本和发布节奏，Portable 功能版本不等于官方内核版本，任一方的新版本都应以对应 Release 说明为准。

聊天工作台、模型配置和通用设置沿用官方 DSH。Portable 的改动聚焦窗口与托盘、运行环境、更新、迁移和恢复；上游页面仅在 Portable 集成确有兼容问题时做必要适配。

插件安装、更新与发现由官方 DSH 负责。社区插件和索引按需手动添加，Portable 不再默认安装或启用；保留现有安装与用户的索引选择。Portable 只补充诊断、数据恢复和支持窗口内旧内核必要的兼容。目录收录不是认可或安全审计，插件兼容性独立于 Portable 内核验证。



**可选内核** · 当前目录见 [README 的可选内核说明](../README.md)。设置 → 更新只列出已通过对应平台资格验证、且满足当前外壳能力与兼容性要求的版本；请以实际设置列表为准。

## 三步启动

1. 下载 [**Windows 便携启动器**](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64.exe)。
2. 把启动器放到希望保存的位置并双击运行，它会在旁边准备一个完整的 `DSH-Portable` 文件夹。
3. 在界面中连接模型。以后直接运行文件夹里的 `DeepSeek-Herness.exe`。

右上角关闭按钮默认把应用收进系统托盘，运行中的任务会继续。完全退出时，Windows 使用 **文件 → 退出** 或 `Ctrl+Q`，托盘的 **退出** 是备用路径；macOS 使用应用菜单的 **退出 DSH-Portable** 或 `Cmd+Q`，Linux 使用 **退出**。

## 下载

[1.0 候选版](https://github.com/WSL043/DSH-Portable/releases/tag/v1.0.0-rc.1) 在独立的便携文件夹中运行官方 Windows x64 桌面版。下方提供 0.x 稳定版下载。

### Windows

| 适合你，如果… | 下载 |
| --- | --- |
| 可以联网，希望自动下载并准备工作文件夹 | [**在线便携启动器**](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64.exe)（推荐） |
| 普通电脑，想下载后直接解压使用 | [**标准 ZIP**](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64-offline.zip) |
| 目标电脑缺少窗口显示组件，且无法联网补装；或不确定目标电脑是否具备组件 | [**完整离线 ZIP**](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64-complete-offline.zip)（额外带齐窗口显示组件） |

**不知道怎么选？能联网就用在线启动器；想自己解压就用标准 ZIP。** 电脑已有窗口显示组件时，标准 ZIP 也可完全断网使用，无需下载完整离线大包。

窗口显示组件叫 WebView2，[Windows 11 预装，大多数 Windows 10 电脑也已有](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/end-user-faq)。标准 ZIP 使用电脑已有的组件；完整离线 ZIP 额外自带一份。

三种入口均不包含模型服务和模型权重。离线使用需提前准备本地模型；标准 ZIP 和完整离线 ZIP 均内含程序运行环境。



### macOS

| 电脑 | 便携 ZIP |
| --- | --- |
| Apple Silicon（arm64） | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-macos-arm64.zip) |
| Intel Mac | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-macos-x64.zip) |

macOS 包采用临时签名，尚未经过 Apple 公证。首次打开若被阻止，请按住 Control 点按应用，再选择 **打开**。

### Linux

| 电脑 | AppImage（推荐） | 完整便携目录 |
| --- | --- | --- |
| Intel / AMD（x64） | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DeepSeek-Herness-linux-x64.AppImage) | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-linux-x64.tar.gz) |
| ARM64 | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DeepSeek-Herness-linux-arm64.AppImage) | [下载](https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-linux-arm64.tar.gz) |

```bash
chmod +x DeepSeek-Herness-linux-x64.AppImage
./DeepSeek-Herness-linux-x64.AppImage
```

AppImage 的会话、设置、插件和工作区保存在旁边的 `DSH-Portable-data` 文件夹；移动或备份时把两者一起复制。

完整便携目录中的 `DeepSeek-Herness` 是可直接运行的 Linux ELF；部分文件管理器会显示通用可执行文件图标。需要桌面图标和应用菜单集成时，请使用上面的 AppImage。

系统依赖：窗口使用系统的 WebKitGTK 4.1，托盘使用 AppIndicator；在线安装 DSH-Portable 或内核更新时需要系统的 `unzip` 命令。多数桌面发行版已自带；精简系统或 WSL 可按需安装，例如 Ubuntu/Debian：`sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1 unzip`。设置了 `http_proxy` 等代理变量时，本机工作台地址（`127.0.0.1`、`localhost`）会自动绕过代理。

## 离线部署

离线部署准备、模型要求与验收边界见[离线部署说明](offline-deployment-acceptance.md)。Windows 完整离线 ZIP 包含 WebView2。使用离线模型服务时需预先准备模型权重。

## 移动与备份

完整步骤、数据包迁移和无需第二台电脑的验证方法见[跨电脑迁移指南](move-between-computers.md)。

1. 完全退出应用，等窗口和托盘图标消失。Windows 可使用 **文件 → 退出**、`Ctrl+Q` 或托盘的 **退出**。
2. 在相同平台的新位置复制整个 `DSH-Portable` 文件夹。
3. 在新位置运行 `DeepSeek-Herness.exe`（Windows）或对应平台入口。

启动器会修正它管理的旧路径；你主动打开的外部项目仍保留原位置。两台电脑同步同一目录前，请先在两边完全退出，避免同时写入会话文件。

完整目录复制只适用于相同操作系统和 CPU 架构；更换操作系统或架构时，请下载对应目标包，再用数据归档迁移会话、设置和插件配置。原生插件依赖需在目标平台重建，外部 workspace 需自行搬迁或重新连接；跨操作系统恢复尚未通过成品验收。

## 插件

在官方 DSH 的 **插件 → 已安装 / 发现** 页面管理插件。新版本不再默认安装社区插件。普通升级会保留现有 Profile、已安装插件及启停状态。

1. 如果没有「发现」，在左侧打开 **插件**，找到 **实验性插件**，打开 **自定义插件索引** 的开关。
2. 打开 **发现 → 添加索引源**。如果已经添加过索引，从左侧的索引源下拉菜单打开 **管理索引源**。
3. 粘贴 [README 中的社区索引地址](../README.zh-CN.md#社区索引源) 并点击 **添加**。

<details>
<summary>查看操作截图</summary>

![实验性插件中的「自定义插件索引」开关](evidence/issue-271-enable-discover-zh.png)

![「发现」中的索引源对话框](evidence/issue-271-add-index-zh.png)

</details>

在 **插件 → 添加插件** 中输入维护者发布的包名或地址。若从 GitHub 源码安装时遇到 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，请改用维护者发布的 npm 包名或 Release 提供的 `.tgz` 地址。

### DSH 终端与插件管理命令

Windows 可双击 `dsh.exe`，或从托盘的 **更多 → DSH 终端** 打开；macOS 可从应用菜单打开 **DSH 终端**；Linux 可从托盘打开 **DSH 终端**。在这个专用终端里，按插件文档提供的标准 DSH 命令可以原样粘贴：

```powershell
dsh plugin --profile web add <插件>
dsh plugin --profile web list --depth 0
dsh plugin --profile web update <插件包名>
dsh plugin --profile web remove <插件包名>
dsh --profile web --dump-config
```

便携版的 DSH 终端只在当前窗口临时识别 `dsh`，不会修改系统 `PATH`。移动整个 Portable 文件夹后，新开的 DSH 终端会自动使用新位置，不需要修复环境变量。


能安全热加载的插件会立即生效，纯界面插件只需刷新；已经载入宿主代码的插件更新会标记为待重启。只安装你信任的插件。

## Windows 桌面操作

![Windows native navigation](../assets/windows-navigation-dark.png)

原生导航栏支持亮暗主题、侧栏折叠和前进后退。


启动期间只显示原生 Logo、加载动画和阶段说明，工作台准备完成后一次性交接；加载页与菜单遵循已保存的亮暗主题。左上角的“文件 / 视图 / 帮助”菜单提供常用桌面操作。

| 操作 | 快捷键 |
| --- | --- |
| 折叠侧栏 / 后退 / 前进 | `Ctrl+B` / `Alt+←` / `Alt+→` |
| 新会话 / 设置 | `Ctrl+N` / `Ctrl+,` |
| 只重新加载界面，后台任务继续 | `Ctrl+R` 或 `F5` |
| 放大 / 缩小 / 实际大小 | `Ctrl++` / `Ctrl+-` / `Ctrl+0` |
| 切换全屏 / 退出全屏 | `F11` / `Esc` |
| 关闭窗口 / 退出程序 | `Ctrl+W` / `Ctrl+Q` |
| 打开文件 / 视图 / 帮助菜单 | `Alt+F` / `Alt+V` / `Alt+H` |

退出全屏会恢复原来的窗口位置与最大化状态。普通窗口中的 `Esc` 继续用于页面弹窗；需要完全退出时，优先使用文件菜单中的 **退出**，托盘退出命令是备用路径。帮助菜单可检查产品和内核更新、打开日志目录及反馈问题。

## 更新与修复

> 下图拍摄于 0.6.5-rc.1。当前版本请从「设置 → 更新」进入。

![独立更新设置页](../assets/portable-updates.png)

- DSH-Portable 会先打开本地工作台；只有对应的“启动时检查更新”已开启时，才会在后台检查更新。产品更新与官方 DeepSeek Harness 内核更新各自独立，两个启动检查默认关闭；**设置 → 更新** 是主要更新入口：可分别检查 DSH-Portable 和官方 DeepSeek Harness 内核，检查后在页面内经桌面宿主确认即可安装更新；两者的检查和安装操作独立，统一使用稳定资格通道。
- 更新统一使用 **stable 稳定资格通道**；**candidate** 仅保留为旧客户端的兼容镜像，旧候选偏好也归一到稳定通道。目录中的 Alpha、Beta 或 RC 必须通过相应的成品资格验证，不能仅凭阶段名称判断可用性。各阶段含义见[发布阶段规则](release-policy.md)。
- Windows 启动检查只在后台查询；发现更新后，在托盘菜单相应项目旁显示“有更新”，不会恢复窗口或弹出更新确认卡片。主动检查后才显示确认界面。托盘菜单保留 Portable 与内核两种手动检查。
- 检查更新、查看可用版本及保存提醒选择不需要准备内核运行缓存；运行包损坏时仍可查询更新。实际启动、安装和兼容性检查继续验证运行组件。
- 更新提示会明确写出正在更新 DSH-Portable 还是 DeepSeek Harness，并显示对应的当前版本和目标版本。
- 一般更新只下载变化的 DSH 应用组件，并显示真实下载百分比；会话、设置、凭据和工作区全部保留。
- Windows 运行环境兼容性变化时，Portable 会直接下载经过验证的完整版本并原地更新，保留当前选用的内核及用户数据。无法保留当前内核时会停止更新。
- 可以选择稍后或**跳过此版本**；安装前会确认没有任务运行。替换内核前会先用新内核检查现有 Profile 和插件能否组合启动；不兼容时保持当前版本不变。更新后只有工作台真正就绪才会提交新版本，启动失败或超时会自动恢复更新前的程序，同时保留会话、设置、插件和工作区。
- 「设置 → 更新」可分别选择 Portable 与官方内核版本。Portable 历史目录从 0.6.5-rc.1 开始保留经过成品验收的版本；更早版本不自动加入，已知问题版本会从可选目录排除。

内核列表只提供通过成品验证且与当前外壳兼容的版本。带有 `requiredShellContract` 的内核按接口号匹配，仍会检查 Node 版本、运行时布局与更新器要求；没有接口号的旧包仍须匹配确切 Portable 版本和外壳指纹。详见[外壳接口版本](shell-contract.md)。

Windows 离线更新时，在联网电脑上打开 **设置 → 更新** 并点击 **获取文件**。把生成的子文件夹整个复制到目标电脑，保留其中的 JSON、签名和 ZIP。在对应的 Portable 或内核区域点击 **从文件更新**，选择该 JSON。原生 **帮助** 菜单也可打开文件选择窗口。手动下载及文件名详见[离线更新指南](offline-updates.md#文件从哪里下载)。

- **设置 → 桌面与数据 → 检查与修复** 提供检查、修复和脱敏支持报告。启动轨迹和桌面／后台健康采样按启动批次保存在 `data/logs/history/`，默认保留 14 天内最近 30 次，总量上限 32 MiB；单类日志按 128 KiB 轮转。支持报告包含多次启动的脱敏历史，导出达到大小限制时会明确标记截断，本地历史仍可供进一步排查。反馈启动慢或启动失败时请优先附上该报告，不要直接发送可能含登录令牌的原始日志。修复保留用户数据，只重建可再生组件。

官方 DSH 版本每小时从官方 npm 发现。候选版本须记录不可变的包完整性与可核验的官方源码来源，并在对应目标平台完成成品资格验证后才会提供；目标包括 Windows x64、macOS arm64、macOS x64、Linux x64 和 Linux arm64。资格窗口按最新 5 个候选版本、至少 2 个非 Alpha 版本维护，目录优先处理最新缺失版本。失败版本不会替换已接受的目录。兼容的官方版本可独立进入内核通道，无需发布新的 DSH-Portable 版本；官方发布不会直接替换正在使用的工作环境，两条发布线的版本号和时间可以不同。

发布说明的写法和证据要求见 [Release 写作规范](release-writing.md)。

## 文件夹里有什么

根目录的 `README.txt` 是统一入口；中英文使用说明和迁移命令收在 `docs/`，许可及组件版本收在 `licenses/`。日常只需打开 `DeepSeek-Herness.exe`，或使用 `dsh.exe` 进入终端。`app/`、`launcher/`、`runtime/` 和 `default-plugins/` 是程序组件，请保持在原位置。

## 便携数据

正常更新会原地保留 `data` 和 `workspace`。需要迁入新的 Portable 环境时，可打开 **设置 → 桌面与数据 → 迁移与备份 → 导出数据**，选择普通包或加密包。两者内容相同，都包含会话、设置、插件配置和 API 凭据；只有后者需要密码才能读取。未加密包只应保存在信任的设备上，它仍是带完整性校验的压缩容器而不是文本文件。运行时、缓存、日志和工作区文件不会被塞进迁移包。导入会尝试恢复插件依赖并验证 Profile；若插件因离线或兼容性问题无法恢复，会先回滚这次尝试，再导入会话、设置等可用数据，插件及其专用凭据留在原数据包中。其他导入错误仍会回滚，不会报告为成功。

也可以选择「仅会话与设置」，不携带插件安装配置和凭据文件，适合从存在插件故障的环境迁出个人数据。迁移包仍可能包含私人对话，请妥善保管。完整目录搬家时先退出 Portable；只复制会话文件可能遗漏分组、关联存储和路径信息，优先使用迁移包。

插件 ZIP/TGZ 是安装来源，不是卸载开关。请在 **插件 → 已安装** 中卸载，或使用 `dsh plugin --profile web remove <包名>`；直接删除安装包不会清除依赖与启用配置，并可能使本地来源无法重装。

成品 `docs/` 目录的 `DATA-MIGRATION.zh-CN.txt` 提供中文检查和恢复命令；`DATA-MIGRATION.en.txt` 提供独立英文说明。恢复默认只补入缺失数据；明确选择覆盖时，先在 `data/backups/` 生成回滚副本。

| 路径 | 内容 |
| --- | --- |
| `data/dsh-home/` | 设置、模型凭据、会话和插件 |
| `workspace/` | 默认工作区 |
| `data/logs/` | 本地服务与启动日志 |

Windows 压缩运行时保存在 `runtime/DSH-App.dshpack`，首次启动会在 `%LOCALAPPDATA%/DSH-Portable/runtime-cache/` 展开可重建缓存；根目录 `app/` 只保留包信息。WebView2 的浏览器数据位于 `%LOCALAPPDATA%/DSH-Portable/webview2/`，不随目录或迁移包搬走，网页登录可能需要重新完成。这与 `data/dsh-home/` 中可迁移的模型 API 配置不同。


## 安全

DSH 具备本地代码执行能力，请只使用可信模型、插件和项目。本地服务只绑定 `127.0.0.1`，便携外壳默认关闭 DSH 遥测。`data` 可能包含 API 凭据和私人会话；请妥善保管，Windows 移动盘优先使用 NTFS。

查看完整的[隐私说明](PRIVACY.md)、[安全策略](SECURITY.md)和[代码签名策略](CODE_SIGNING.md)。当前 Windows Release 没有数字签名；曾申请 SignPath Foundation 的开源签名，未获通过，本项目免费无偿维护，暂不购买证书。若被 Windows 安全中心误报，见下文处理方法。



### Windows 安全中心删除了程序或拦截启动

Windows 文件目前没有数字签名，Microsoft Defender 有时会对刚发布的未签名程序做机器学习判断（例如 `Trojan:Win32/Bearfoos.A!ml`），在你解压或首次启动后删除 `DeepSeek-Herness.exe`。这是误报，但仅凭提示无法分辨，请先核对：

1. 只从 [GitHub Releases](https://github.com/WSL043/DSH-Portable/releases) 下载，并把 `checksums.txt` 中的 SHA-256 与本地文件比对（`Get-FileHash .\文件.zip -Algorithm SHA256`）。
2. 确认可信后，打开 Windows 安全中心 → 病毒和威胁防护 → 保护历史记录，选中该项，选择“操作”→“还原”（或“允许在设备上”），再重新解压并启动。
3. 请在 [Issue](https://github.com/WSL043/DSH-Portable/issues/new?template=bug-report.yml) 中告知具体的威胁名称和 Portable 版本，我们会把文件提交给微软重新分析。

### 双击后长时间转圈，程序才出现

浏览器下载的文件会带“来自其他计算机”的安全标记。用资源管理器双击这类未签名程序时，Windows SmartScreen / Microsoft Defender 会先联网核对信誉，网络慢时可能转圈几十秒，程序进程要等核对结束才会出现；在命令行里启动不经过这一步，所以不会卡。这不是 Portable 内部卡顿（见 [#284](https://github.com/WSL043/DSH-Portable/issues/284)）。

先按上文核对 SHA-256，确认可信后任选一种方式去掉标记：

1. 右键文件 → **属性** → 常规页底部勾选 **解除锁定** → 确定。ZIP 请在**解压前**对 ZIP 本身解除锁定，解压出的文件就不会再带标记。
2. 或在 PowerShell 中运行 `Unblock-File -LiteralPath .\DSH-Portable-windows-x64.exe`；ZIP 用 `Unblock-File -LiteralPath .\DSH-Portable-windows-x64-offline.zip` 后再解压。

在线启动器准备的 `DSH-Portable` 文件夹由启动器直接下载，不带这个标记；日常请直接运行文件夹中的 `DeepSeek-Herness.exe`。

## 获取帮助

- [提交 Bug 报告](https://github.com/WSL043/DSH-Portable/issues/new?template=bug-report.yml)
- [提出功能建议](https://github.com/WSL043/DSH-Portable/issues/new?template=feature-request.yml)
- [参与讨论](https://github.com/WSL043/DSH-Portable/discussions)

官方 DSH 的网络兼容限制仍需按内核版本核对：Clash/Mihomo 的 Fake-IP DNS 可能使 `web_fetch` 返回 `WEB_BLOCKED_URL`。相关进展见[上游说明](https://github.com/deepseek-ai/deepseek-harness/discussions/5202)。

请勿在 Issue 中粘贴 API Key、登录凭据或私人会话。

## 开源与贡献

DSH-Portable 使用标准 [Apache-2.0 许可证](LICENSE)。你可以使用、修改和再分发，但需要保留许可证、版权与变更声明。源码和每个平台的成品还会携带 [NOTICE.md](NOTICE.md)，明确标出本项目的规范来源与第三方组件边界。

修复和改进欢迎直接提交 Pull Request。开始前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，避免重复实现官方 DSH 已有的能力。

<details>
<summary><strong>从源码构建</strong></summary>

```powershell
./scripts/build-windows.ps1
```

```bash
bash scripts/build-macos.sh arm64   # 或 x64
bash scripts/build-linux.sh x64     # 或 arm64
```

依赖、发布内容和成品测试均由仓库固定。普通用户无需手动比较校验值；需要时可从 Release 下载 `checksums.txt`。新构建还会生成绑定源码提交和验收工作流的 GitHub/Sigstore 证明，高级用户可运行 `gh attestation verify <下载文件> -R WSL043/DSH-Portable` 验证来源。

</details>

如果 DSH-Portable 对你有帮助，欢迎在仓库右上角点击 **Star** 收藏项目。[打开 GitHub 仓库](https://github.com/WSL043/DSH-Portable)，也可以把它分享给需要免配环境、界面装插件或迁移工作环境的朋友。

DeepSeek Harness、DeepSeek 名称与标志归 DeepSeek 所有。DSH-Portable 由 WSL043 独立维护，未获 DeepSeek 背书。

## DSH-Recovery.exe

Windows 主界面无法打开时，可运行根目录 `DSH-Recovery.exe`（0.6.5-rc.2 起提供）：独立检查运行文件、诊断、修复可重建组件、检查启动项及导出支持报告。新版恢复程序可按编号暂时停用单个第三方插件或当前版本无法解析的官方启动项，并保留插件包、设置、会话和工作区；解决故障后可恢复。暂时停用缺失的官方启动项只用于救援，要使用对应功能仍需安装该依赖或换用包含它的完整包。它不依赖 WebView2；深层诊断仍需要包内 Node 与启动脚本完整。修复前从托盘完全退出 Portable 并保留备份。
