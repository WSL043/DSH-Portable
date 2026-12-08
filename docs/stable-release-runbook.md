# 稳定版（0.x）发布与新内核验收流程

官方出新内核后，按下面顺序走一遍；大部分步骤由定时任务自动完成，人只需要补缺口并发布。

## 1. 新内核出现时先查三件事

1. **补丁锚点**：`scripts/intake-upstream-core.mjs` 的接口与补丁检查会用真实官方包验证 `scripts/patch-native-settings-command.mjs` 的锚点。失败说明官方改了页面代码（例如 0.2.1-alpha.2 把卡片标签数组改成逐行排版），修补丁并补测试，用官方新旧两版真实文件各验证一次。
2. **旧会话兼容性**：自动内核资格使用真实旧格式 writer、官方续接、重开及中断恢复探针。已知的官方 descriptor-v2 限制单独记录为 `upstream-limitation`，不修改官方内核；出现其他失败时停止资格流程。锁定内核仍通过 `config/historical-descriptor-versions.json` 记录已验证的旧格式兼容范围。正式自动发现与资格由 `upstream-watch.yml` 和更新仓库的 `sync-core.yml` 负责。
3. **插件入口**：日常管理交由官方 DSH。确认新内核能打开「已安装 / 发现」，并能保留原有插件配置。当前版本没有默认安装社区插件。

## 2. 准备并发布 Portable

同步版本号并准备双语更新说明。

```bash
node scripts/set-product-version.mjs x.y.z           # 同步所有版本号
# 编写 release-notes/vx.y.z.json（中英文及致谢），本地 npm test 通过后推送 main
```

### 最终实机验收记录（公开 Release 前必需）

先冻结本批验收清单，覆盖用户要求及相关 issue/PR 的每个实际操作，再逐项记录结果。菜单显示、普通下载、系统另存为和取消是不同路径；必须完成各自操作，核对保存内容及取消无写入。failed、pending、blocked、skipped 都不能按通过汇总；验收工具失败先归因并保留原记录，补齐最终成品的证据后才可发布。

正式 publisher 的 `final_acceptance` 输入接收小型 JSON，由现有资格记录脚本核对确切 tag、完整提交、CI run ID 和真实发布成品（压缩包或安装器）SHA-256；缺少记录、空清单、任何未通过项、错成品或缺证据摘要均在创建公开 Release 前失败。通过的声明随现有 qualification attestation 保存，不另建报告服务。`prepare_only=true` 只准备签名元数据，故不要求实机记录，也不能据此宣称实机通过。

记录格式如下；占位值必须替换为本次真实值，每项实际操作单独列出，文件保存在工作区外的验收证据目录：

```json
{
  "schemaVersion": 1,
  "tag": "vX.Y.Z",
  "commit": "<完整 main 提交>",
  "runId": 0,
  "checks": [{
    "name": "图片另存为：原生对话框保存并核对内容",
    "status": "passed",
    "artifact": "DSH-Portable-windows-x64-offline.zip",
    "sha256": "<该压缩包的 64 位 SHA-256>",
    "evidenceSha256": "<该项实机报告的 64 位 SHA-256>"
  }]
}
```

该声明不能自动证明人工没漏测：主代理必须对照冻结清单核对每项及原始报告，不能用 CI 结果生成一份“全部通过”声明；JSON 内不放私有路径、日志或凭据。最多 64 项、32 KiB，只覆盖本批实际操作，未受影响的同摘要证据复用。

正式流程及 `--resume` 均通过 `FINAL_ACCEPTANCE_FILE` 指定同一记录。新门禁不改写历史 tag、Release 或资产；缺少该输入的历史 publisher 会在自动派发前明确拒绝，不能盲目重试、伪造记录或重写 tag。

最终 main CI 成功后、公开 Release 前，先用同一个发布工作流准备生产签名清单，供最终成品实机验收：

```bash
release_tag="v$(node -p "require('./package.json').version")"
gh workflow run publish.yml --ref main -f run_id=<最终mainCI运行ID> -f tag="$release_tag" -f prepare_only=true -f publish_feed=false
```

`prepare_only` 默认 false；设为 true 时仍校验确切 main CI、提交、版本、历史会话门禁及成品摘要，并使用原生产签名器与产品公钥验证。它只上传 Actions artifact `prepared-release-metadata-v<当前版本>`（小型 JSON、签名、checksums、资格记录和说明），不创建 tag、Release 或更新源，也不生成正式发布 attestation。将其中原始清单与 `.sig` 同匹配的 CI ZIP 配套，在隔离目录完成真实旧版 → 最终新版更新、健康及回滚验收；不得改清单、重签或覆盖产品源码。保存最终 CI/成品/清单摘要；后续正式发布仍使用同一源码和 CI，回读原始清单与成品摘要一致。目录历史可能随之后的新记录变化，ECDSA 签名也可随机不同，不将索引或签名文件的逐字相同当作成品身份。

上述最终验收通过后再执行下面的正式流程；`prepare_only` 不代替成品验收，也不改变先公开下载、验内核、最后翻更新源的顺序。正式发布的两份 attestation 保持必需。

```bash
FINAL_ACCEPTANCE_FILE=/path/to/final-acceptance.json scripts/ship-stable.sh x.y.z
```

`ship-stable.sh` 的顺序是**先验内核、后让用户看到新版**：

1. 等 main 上对应提交的构建通过。失败先查原因，不能靠反复重跑掩盖产品失败。仅在确认 GitHub 终态延迟或 npm 新包元数据先于压缩包可用等外部故障、保留原日志并取得恢复证据后，允许一次不改输入的定向复验；npm 下载恢复还须核对完整性摘要。再次失败继续诊断，不扩大重跑或放宽断言。
2. 触发“Publish tested release”，但 `publish_feed=false`：版本专属 Release 和下载包已发布。应用内更新源和 GitHub Latest 仍指向上一版，避免默认下载的启动器读取到旧版清单。
3. 检查**最新五个内核、至少两个 RC 或正式版**的窗口。脚本回读五个平台的签名目录；每个平台均已有同一 `requiredShellContract` 和 Node 版本的内核时可沿用验收。只绑定版本的内核需有本次完整发布提交的成功记录，且已出现在对应目录。其余触发更新仓库的“Sync verified DSH core”并等待自动队列。窗口内曾被 `blocked` 且从未在任何外壳验收成功的内核记为 `excused`。其他 `failed`/`blocked` 会退出，目录缺项仍为 `pending`。
4. 全部通过后再用 `publish_feed=true` 发布稳定更新源与兼容镜像，最后将新 Release 标记为 GitHub Latest。
5. 发布成功后，`Sync README core support` 从 GitHub Latest 及五个平台的更新目录同步中英文 README 的可选内核表。更新入口或操作有变化时，随实现同步修改 README 和用户指南。0.x 的内核组件包含桌面桥接页面；修改更新页后，用现有 `rebuild_version` 流程刷新受影响的已验收内核，并在切换内核后核对新版提示仍然显示。

Windows 首次从 0.9.10 或更早版本升级且需要保留已选内核时，应使用新发行页的 Windows 便携启动器。验收此路径时，让新版启动器更新隔离的旧版文件夹，核对外壳版本、同版本内核、实际启动和会话保留。旧版内置更新器仍按其原有流程运行。

内核验收失败时：修原因（多半是更新仓库的验收脚本或补丁锚点），再运行 `scripts/ship-stable.sh x.y.z --resume`。常规维护不得用 `--skip-gate` 绕过内核窗口；它会立即发布并翻更新源，不属于本流程。

更新仓库已有其他内核随后发布时，不要 rerun 旧运行来恢复发布：旧 resolve/selection/qualification-state 快照可能覆盖新记录，使目录或资格状态回退。保留原失败与当前目录。下面的 fresh dispatch 重新读取当前发布与资格状态，重建当前已接受的内核；该版本可能高于已发布 Portable 的 `upstream.lock.json`，以新运行的 selection 为准。未发布 main 不能冒充已发布外壳基线；未指定 `rebuild_version` 时，也不能把该命令当作精确版本的恢复命令：

```bash
gh workflow run sync-core.yml --repo WSL043/DSH-Portable-Updates --ref main -f remaining=0 -f accepted_only=false -f rebuild=true
```

回读新运行的 selection、资格状态及五平台目录，确认选中的内核和其他已发布项均正确；该命令不自动证明旧失败已解除。

若要重建已验收的另一个精确版本，现有 `sync-core.yml` 支持与 `rebuild=true` 配套的 `rebuild_version`。只填已有资格记录的版本，先核对发布外壳与该内核的契约，再 fresh dispatch；不要 rerun 旧快照，也不要用它把未验收版本冒充成已验收。

```bash
qualified_core='0.2.1-rc.2' # 示例：先确认该版本已有资格记录
gh workflow run sync-core.yml --repo WSL043/DSH-Portable-Updates --ref main -f remaining=0 -f accepted_only=false -f rebuild=true -f rebuild_version="$qualified_core"
```

背景：Portable 的整包更新会整体替换程序；用户在目标外壳还没有兼容内核时升级，可能丢掉自己选的内核（issue #163）。现在内核以 `requiredShellContract` 匹配外壳，接口号相同可沿用已验收内核，不必每发一次外壳就重验；没有接口号的旧版本仍按确切版本与指纹匹配，详见 [shell contract](shell-contract.md)。GitHub 的触发接口偶尔连续返回 HTTP 500，脚本每分钟重试一次。

## 3. 注意

- issue 的完成顺序是修复/明确边界 → 对应最终成品逐项验收 → 在授权范围内回复实际版本、覆盖范围和限制 → 回读回复成功 → 关闭。只合入 main 时明确尚未发布；部分解决或仍有验收缺口时保持开放。关闭不是回复，已派发不是已发布，公开下载不是客户端已生效。
- 发版后的下载、签名、内核目录和更新源回读完成，才报告线上交付完成；临时副本按精确清单回收，保留必要小型证据。完整工作约定见根目录 [AGENTS.md](../AGENTS.md)。

- 验收脚本放在更新仓库（`scripts/verify-default-plugin-ui.mjs`）。界面新增弹窗、改按钮位置的改动，要在同一次发版前同步改它；否则内核验收会失败。
- 内核包包含 Portable 的页面桥接资源。跨内核验收还要确认通用窗口入口、插件管理和离线更新入口不会恢复旧实现；必要时在同一最终外壳源码上重新准备受影响内核，接口号相同不代替这项检查。
- 同接口的最早公开外壳仍可能固定较旧的默认插件。发布时按固定源码锚点与锁定摘要读取这些插件的真实包清单；目标内核也兼容该基线时才保留 `requiredShellContract`。明确的 peer 不匹配改用现有确切 Portable 版本与指纹绑定；元数据缺失、摘要或版本范围错误直接阻止发布，不按兼容处理。基线不能随当前 feed 前移。
- 内核**正式发布**绑定已发布的稳定外壳。发布前可用更新仓库的 `prepare-core.yml`，传入已通过完整 CI 的确切 main `source_sha` 和窗口内 `prepare_version`，先做五平台隔离验收；此模式只保留工件，不发布内核、更新目录或正式资格状态。外壳发布后，`publish-prepared-core.yml` 用 `prepared_run_id` 重新核对已发布基线与原工件身份，再复用已验收 ZIP 晋升；不能把准备成功写成公开目录已可用。 晋升须串行：确认一个运行完全结束，再派发下一版；该并发组只保留一个待运行项，提前派发多个会替换排队项。取消运行也可能写入失败/冷却资格记录，须回读实际状态，并以之后的成功新运行修复，不能假定取消没有外写。
- 旧的公开 preview 内核渠道已退役。`automation/official-preview` 的隔离 Native 候选验收仍保留，且不同于公开更新源；不要通过开通道、放宽版本或沿用 stable 成果来消除候选的预期未发布状态。

## 4. 本机验收复用与恢复

发布前用报告中的旧版、配置和操作入口复现仍相关的 Issue。桌面桥随内核交付：若修复触及设置、更新或重启，至少分别用默认内核和实际发布的可选内核验证新版与兼容界面，不能用模拟旧桥接或手动重启代替。以缓存为例，实际点击设置中的重启按钮，核对旧进程退出、新进程启动、设置持久化及写入目录；有运行任务时单独验证拒绝且任务不中断。目录位置、文件内容和清理状态分别记录，空目录不等于缓存仍在占空间。

同版本、同摘要的隔离包复用原解压目录和已打开的 owned Native；本机短 UI 检查可从已验证私有 worker 的正常 Node 进程导入 `scripts/lib/local-native-acceptance.mjs`。该模块复用的 Node helpers 需要真实 `process` 等运行时全局；不要直接在 `process` 不可用的受限 REPL 中 import。REPL 仅派发正常 worker 并读取 checkpoint，不能因此重建另一套 FFI/进程控制。该入口只附着已有 page，不创建/切换桌面，不启动、结束进程或解压包，也不发送系统键鼠输入。

先用实际 OS 探针确认私有 worker 与目标 Native 在同一个命名 `DSH-*` desktop、输入桌面仍为 `Default`，worker 使用 `CREATE_NO_WINDOW|CREATE_UNICODE_ENVIRONMENT`。`identity` 固定 canonical `root`、Native `pid`、真实 `startedAt`、`hostSha256`、已核原始包的 `artifactSha256`、`desktop`、`inputDesktop`、owned page 的无查询参数 `origin` 和 `user`；每次 `verifyOwner()` 返回这组实时字段，另带 `workerDesktop`、`hostDesktop` 和数值 `creationFlags`（`0x08000400`）。探针还须核对实际进程路径及 CDP 连接属于该 Native 的进程树。包摘要复用已核原始 ZIP/签名验收记录，每步核对 fixture 引用和宿主身份，不重新读取整个 ZIP；旧 proof JSON 和 checkpoint 都不能代替实时授权，日常便携包不得作为 fixture。

```js
const session = await openLocalNativeAcceptance({
  page, identity: ownedIdentity, verifyOwner: probeOwnedProcessAndDesktop,
})
// 先通过既有设置入口打开 Settings；初次 Continue 后也可能异步出现此 onboarding。
await session.step('keyless-onboarding', () => session.dismissKeylessOnboarding(), {
  recheck: async () => !(await session.dialogs()).some(dialog => ['Get started', '开始使用'].includes(dialog.label)),
})
await session.step('settings-english', () => session.setLanguage('en'), {
  recheck: () => session.languageIs('en'),
})
```

普通 UI 动作默认 3 秒，单次工具窗口至少 20 秒；不要让 Playwright 默认 30 秒等待撞上更短的 REPL 超时。下载、安装、更新等长事务继续交给已有私有 worker，按原明确事务时限等待和读取进度，不把短 UI 时限套到网络或更新事务。设置按钮先按实际当前语言定位，支持 `English`、`中文` 等已知标签，不假定 fixture 初始为英文。

每步先后重查所有权，并通过既有原子写入保存 `acceptance/local-native-<pid>.json`；只记录身份、阶段和有限的弹窗标签，不保存环境或凭据。工具重连后复用原 fixture/page，从 checkpoint 的下一未完成阶段继续；重新调用已通过阶段必须提供只读 `recheck`。`running`/`failed` 阶段先确认旧动作已结束并检查实际结果，再显式 `{ retry: true }`；换 PID 启动身份、宿主字节、包或目录后不得沿用旧验收。

控件被遮罩拦住时先看 `session.dialogs()`：按钮必须同时检查 `aria-label` 与文本。此次旧 fixture 在 Continue 后异步弹出 `role=dialog, aria-label=Get started`，其空文本 `aria-label=Close` 按钮曾被文本枚举遗漏；显式可选的 `dismissKeylessOnboarding()` 只关闭精确白名单中的英文 `Get started`/`Close` 或实机核实的中文 `开始使用`/`关闭` 对话框/按钮组合，不填写 Key、不 force 点击、不移除 DOM、不关闭其他弹窗。无该对话框时短等后返回，不改变页面。用真实 locator 的遮罩/可操作性失败保留问题证据。

完成后按项目约定将 owned 临时目录移回收站，只保留必要 JSON/日志；上述入口的单元测试不代替最终成品实机验收。
