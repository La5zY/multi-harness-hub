# Multi-Harness Hub 功能与交叉验证

[2.2.0 会话拖拽与合并记忆复核](review-2.2.0.md)收录了操作示例、界面截图、复现问题和本机验证边界。此前的跨平台复核见 [2.1.1 记录](review-2.1.1.md)。

本清单按用户操作记录验收结果。同一条会话可以在另一个项目里运行，同时保持未读，用户则选中了别的行。验收时分别检查每种状态的最终值。测试使用临时项目、合成会话、回环服务和隔离浏览器。验收日期为 2026-12-10 至 2026-12-13（上海）。

**如何读结果**　“实测”代表观察到表内注明的文件、数据库、HTTP、界面或状态结果。“模拟通过”代表真实 Hub 逻辑接入模拟的 VS Code 或原生提供方。“入口通过”代表清单、消息路由或代码契约成立。后两种结果都不能证明另一台已登录机器上的原生操作成功。表格中的工具或命令名可用于搜索源码及测试。

## 联动检查

| 联动路径 | 关键断言 | 可重复验证 |
| --- | --- | --- |
| 任务看板与多模型工作流 | 第五项仍可派发，可展开整张图。待验收结果不进入共享记忆。暂停、并发点击、换助手与迟到回执不能解锁未完成的下游 | `projectWorkflow.test.js`、`webviewRenderingSafety.test.js` |
| 幻灯片创建、追加和重排 | 重复 ID、旧数据歧义和未知页不能覆盖 JSON 或两份 HTML | `studioOwnership.test.js` |
| 侧栏、搜索、Git 审查 | 外部引用不会选中另一个仓库。子项目按真实目录限界，独立工作树保留实际分支 | `workspaceProjects.test.js` 使用多个临时仓库 |
| 连续合并、重建同名文件、解除关联 | 第二次合并继续预览已移动的产出，排除共享、被替换和未保存的文件。同一会话可关联旧位置的新文件，原编辑仍指向已迁移的文件 | `mergedMemory.test.js`、`projectFolderSync.test.js` |
| 代码改名、历史引用与恢复 | 实测磁盘移动、多个 Git 改名、切换分支和同内容歧义。模拟用户重绑时打开了旧路径、在另一窗口拆组或选中远程资源，保留原记录。浏览器验证失效引用菜单可见 | `projectFolderSync.test.js`、`projectDeletionAndRecovery.test.js`、`projectSidebar.ui.test.js` |
| 轮次、监控、呼吸灯 | 不同会话不共用增量读取进度。后台任务通知不点亮主对话，子目录下的同名文件按实际工作目录解析 | `liveTurnOutline.test.js`、`codexActivity.test.js`、`nativePublicHistory.test.js` 使用临时日志和数据库 |
| 拖放、原生上传、剪贴板 | 原生已处理的路径不会重复写剪贴板，混合投递失败不能显示全部成功 | `attachmentBridge.test.js` 用模拟提供方，`finderAttachment.ui.test.js` 在 macOS 虚拟显示器上验证拖放 |
| 受限窗口、远程窗口、本机助手 | 拦截跨窗口接力、本机规则同步和工作树创建。保留已有偏好，检查安装索引中的 MCP 脚本路径 | `handoffFlow.test.js`、`featureContracts.test.js` 使用模拟窗口和临时配置。已被旧版本覆盖的偏好不会自动恢复 |
| 会话刷新、Nexus 简报、预览编辑器 | 会话刷新不强制拉新闻，旧请求不能覆盖新订阅，关闭后释放预览资源 | `installedExtension.ui.test.js`、`webviewRenderingSafety.test.js`、`processLifecycle.test.js` |

## 工作区、项目与跨项目合并

下表列出当前版本的验收用例与边界。旧版本记录保留当时的测试范围。

| 操作 | 应观察到的结果 | 验证范围 |
| --- | --- | --- |
| 打开多根工作区、增加目录或预览文件 | 项目登记保持原样。选择 `Show or Add as Project…` 可单独登记子目录，随后选择目录内的文件定位到该项目 | `test/ui/installedExtension.ui.test.js` 在隔离 VS Code 中核对登记文件和项目 ID |
| 在未登记的目录开始普通对话 | 首条会话出现在 Conversations。登记父目录不会吸收该对话。登记实际子目录后，重启仍能找到对应项目 | `test/projects/workspaceProjects.test.js` 使用临时 Claude 记录。另检查 MCP 列表与项目筛选 |
| 展开项目主目录 | 点击和回车都在 Hub 内展开或收起项目唯一的磁盘树。新增文件随目录事件刷新，普通阅读、关联外部输入和合并会话都不能改变树的范围 | Chromium 核对三种助手、目录嵌套、刷新与拖放。临时 Git 仓库同时展开四层目录，一次刷新只查询一次 Git 状态 |
| 区分历史编辑与显式引用 | 合并来源改过的其他项目配置文件不会生成入口。手动关联相同目录后可正常打开。编辑关联文件或其目录下的多个文件不会触发跨项目自动迁移 | `sessionGroups.test.js` 验证目录迁移、合并及显式关联。`workspaceProjects.test.js` 验证关联目录、别名和文件。`projectDeletionAndRecovery.test.js` 拒绝其他会话或已解除关联的请求 |
| 打开会话引用的外部目录 | 会话右下角显示目录名，点击打开系统文件管理器。多个目录折叠到 `+N`，项目下不增加目录行 | Chromium 使用 13 个会话、单会话 10 个目录和多种宽度验证布局与点击。宿主测试核对目录身份，拒绝失效路径和文件替换。在隔离的 macOS VS Code 中实测安装包，核对 Finder 打开的目录名，覆盖中文、空格和 `#?%` |
| 识别和合并产出 | 按磁盘身份去重，保留来源和 Studio 导出路径。忽略读取、手动关联、已删除文件和明确失败的写入 | `sessionGroups.test.js`、`nativePublicHistory.test.js`、`sessionFocus.test.js` 和项目测试。无明确路径的脚本产出可能缺失，旧日志缺少回执时依据可见写入记录与文件存在性 |
| 把独立会话或合并组拖到项目标题 | 在可信本地窗口中核对可移动的路径，确认后同时更新归属和所选文件。未勾选的文件保留原路径 | `mergedMemory.test.js` 覆盖取消、并发改归属、只读依赖和写入失败回滚。共享检查受启用的助手、原生日志和每个助手最多 200 个会话的限制 |
| 将会话拖到另一项目的目标会话上 | 预览原路径和新路径，确认后只移动选中文件。同名文件分别保留。取消任一步保持原件、路径映射和分组不变 | `test/history/mergedMemory.test.js` 用模拟选择器和真实临时文件检查结果 |
| 在确认期间保存文件、替换目标或让分组写入失败 | 放弃过期移动或回滚本批写入，保留他人的编辑。共享、忙碌和越过子项目边界的文件不进入清单 | 同一套件注入并发操作和写入失败。跨卷分支模拟 `EXDEV`，未覆盖物理磁盘断连或停电 |
| 通过 MCP 在指定项目创建文档、画布或幻灯片 | 明确指定有效的已登记目录时默认按标题导出，保留同名原件。指定 `outputPath` 时按指定路径导出。仅有默认工作目录时不自动写入该目录 | `test/projects/studioOwnership.test.js` 逐项核对 Markdown、HTML、路径和原件内容 |
| 读取公开历史、轮次和活动 | Codex 纯附件提问在实时事件、镜像和 WAL 中合计一次。Antigravity 系统记录及内部工具路径不进入轮次和监控 | `test/history/nativePublicHistory.test.js`、`test/navigation/liveTurnOutline.test.js` 使用合成记录，另查 Claude 与 Codex 嵌套内部内容 |

## 2.2.1 项目层级和附件预览

- 临时 Codex SQLite 库在两次独立进程读取前后内容一致。父子项目、会话归属和单文件筛选均保持一致。取消移除离线项目或确认时目录已恢复，登记保持原样。
- 同名父子项目移动会话后，Nexus 按新的项目 ID 刷新相对文件路径。两个项目共用目录时，显式空会话列表保持为空。单纯关联资料不算作编辑。
- Chromium 检查项目、子项目、文件夹图标及筛选切换。Nexus 窄屏检查长分支与增删统计的边界，项目选择由左树负责。
- macOS 隔离窗口模拟 Finder 拖入四张 PNG，接收端逐件检查文件内容并解码。混合批次检查五件齐全，取消拖放后确认没有收到文件，另在浏览器模拟取消 120 毫秒后重拖图片。登录后的原生缩略图取决于 Codex 输入框及模型的图片能力。

## 侧聊历史、焦点与输入

Claude Code 新版工具栏的历史入口由 Liquid Glass 样式隐藏。保留新建和关闭历史，后台任务完成后不切换侧聊。Codex 和 Antigravity 内嵌历史菜单仍由各自插件管理。原生菜单、拖放接收和跳转耗时的具体测试边界见[2.1.1 复核](review-2.1.1.md#右侧工具栏拖放与轮次跳转)。

## Codex 真实会话与长历史验收

在 macOS 的现有 Codex 会话中，Hub 生成了 37 个轮次。逐条从原生 SQLite 复核，37 个轮次 ID、37 个消息 ID 和 37 条正文摘要全部对应。只读辅助功能探测返回 `ax_focus_unavailable`，因此本次没有在用户的原生窗口执行滚动。Chromium 用例实际点击圆点并滚动不等高正文，验证了目标可见、输入框草稿及选区保留。两项结果应分别判断。

在 Apple M5、Node 24.14.1 上，将 10,000 行合成日志分成 2,500 个轮次，独立运行 7 次。首次解析的中位数为 9.79 毫秒，读取 1,072,014 字节；未变刷新为 0.05 毫秒，读取 0 字节；追加一轮后为 0.39 毫秒，读取 559 字节，目录准确增至 2,501 轮。首次解析时应用缓存为空，操作系统页缓存未清空。

Claude 和 Antigravity 的原生命令仅返回派发回执。切换线程、返回首页或窗口失焦时，回归确认最多发出当时正在执行的一条命令。5,001 轮的超限请求返回定位上限，未发出任何步进。

Windows 托管测试曾复现同长度、同时间戳的轮次更改仍显示旧内容。Windows 现会即时核验短记录；长日志每次最多抽样 768 字节，未抽中位置的等长改写由原生文件监听通知失效。真实 Windows 验收以当前提交的 CI 为准。

## 复核入口

| 代号 | 可执行用例与证据 |
| --- | --- |
| 总 | `node test/hub.test.js`。主用例区分纯断言、文件/SQLite/Git 集成、真实 stdio、HTTP/SSE，以及源码字符串契约；不要把总用例数视为端到端场景数。 |
| 契 | `node --test test/platform/featureContracts.test.js`。检查所有公开命令和菜单/快捷键、三个 Webview 的消息和接收方完全对应；另外通过真实 JSON-RPC 处理器逐个调用 42 个工具，检查返回值、临时文件、编队契约、看板和房间状态。正常协作者授权与模拟场景分别标注。 |
| 导 | `test/sessions/sessionFocus.test.js`、`test/sessions/codexActivity.test.js`、`test/sessions/windowSessionStores.test.js` 检查窗口隔离、并发活动、点击优先级、读标记和焦点。`test/ui/mergedHistoryEditor.ui.test.js` 重载隔离的 VS Code，检查左侧高亮及发给原生侧聊的目标 ID。 |
| 项 | `test/projects/workspaceProjects.test.js`、`test/projects/globalProjects.test.js`、`test/projects/projectNesting.test.js`、`test/projects/projectFolderSync.test.js`、`test/projects/projectDeletionAndRecovery.test.js`。使用临时原生记录、磁盘项目、损坏元数据与并发进程。 |
| 并 | `test/history/mergedMemory.test.js`、`test/history/sessionGroups.test.js`、`test/history/sessionGroupController.test.js`、`test/history/mergedSessionHistory.test.js`、`test/history/nativePublicHistory.test.js`。检查编辑分组、原生记录和公共历史、附件边界。 |
| 轮 | `test/navigation/turnRailHost.test.js`、`test/navigation/codexRailJump.test.js`、`test/navigation/codexAccessibilityNavigation.test.js`、`node test/ui/turnRailInteraction.ui.test.js`。覆盖路由、原生接口适配、真实浏览器点击与拖动。 |
| 接 | `test/handoff/handoffRouting.test.js`、`test/handoff/handoffFlow.test.js`、`test/handoff/codexHandoff.test.js`、`test/handoff/sideChatTransport.test.js`。包含真实窗口间本地传输及模拟原生提交。 |
| 屏 | `node test/ui/projectSidebar.ui.test.js` 用 Chromium 检查项目树；发布工作流另以隔离 VS Code 运行 `test/ui/workbenchAppearance.ui.test.js --capture-explorer`、`test/ui/mergedHistoryEditor.ui.test.js`，覆盖真实 Explorer 布局和显式打开历史。 |
| 物 | `test/projects/studioOwnership.test.js` 与契。检查同一制品并发编辑、按项目写入、文档/幻灯片/画布读回、HTML/Markdown 文件。 |

当前仓库在面向 `main` 的 PR 上运行 CodeQL。本分支将托管审查更新到 Astra 6.3，合入默认分支后对后续 PR 生效。托管密钥尚未配置时，模型作业显示跳过，本地审查注明具体提交和范围。设置与重试说明见[仓库 PR 审查维护指南](../.github/PR-REVIEW.md)。

## 命令面板的 27 项公开操作

以下 ID 前缀均为 `harnessHub.`。契逐项验证每个 ID 都有注册；表中另列操作本身的测试层级。

| 命令 | 操作与主要交叉关系 | 已验证到哪一层 |
| --- | --- | --- |
| `omniSearch` | 综合搜索会话、项目、文件及命令；会话结果复用侧栏原生导航 | 导，模拟通过，同一分组的搜索、Nexus、侧栏打开同一线程 |
| `openTurnDirectory` | 按侧聊真实线程列出提问，在 QuickPick 确认时重新检查焦点 | 总、轮，模拟通过；原生跨平台差异见下文 |
| `openWelcome` | 打开/聚焦 Nexus 指挥台与简报 | 契，入口通过；总检查面板状态构建 |
| `orchestrateAgents` | 打开同一 Nexus 面板并切至多模型任务看板 | 契，入口通过；任务数据与派单分别验收 |
| `quickSwitch` | 选定模型后按安装能力及 launchMode 打开宿主 | 总，路由与 CLI 构造通过；真实桌面客户端未遍历 |
| `setupWorkbench` | 环境检查、维护与孤儿记录操作入口 | 契，入口通过；清理的数据层见项 |
| `switchAntigravity` | 直接切到 Antigravity | 总，模拟提供方路由通过 |
| `switchCodex` | 直接切到 Codex | 导，当前窗口 URI 路由与拒绝回执通过 |
| `switchClaude` | 直接切到 Claude Code | 总，模拟提供方路由通过 |
| `mergeSessionHistories` | 指定保留入口和原生来源，跨项目时可预览并确认移动文件 | 并，模拟选择器，检查磁盘、映射与分组 |
| `viewMergedMemory` | 查看新增会话数、实际移动数、来源答复、置顶项和目标 Git 快照。支持复制交接摘录、筛选记忆、追溯引用、处理冲突和编辑 | `test/history/mergedMemory.test.js`、`test/history/mergedMemoryFusion.test.js`、`test/ui/mergedMemory.ui.test.js`、`test/ui/projectSidebar.ui.test.js` 覆盖旧组、三端公开记录、分组修改和 Chromium 交互 |
| `viewMergedMemory` 内的 OpenAI Skydive · Manual | 预览沿用可见进度，可主动加入受信任目标项目的置顶段。确认后仅复制编辑框内容，最多 12,000 个 UTF-16 码元。手动回传按本组笔记保存，含来源标记共 4,000 个码元，不自动置顶 | `test/history/mergedMemory.test.js` 检查项目隔离、来源变化、过期请求与回传边界。`test/ui/mergedMemory.ui.test.js` 使用 Chromium 和模拟剪贴板检查审阅、取消、复制与回传。未连接 Skydive 或验证外部接收 |
| `viewMergedHistory` | 显式打开只读历史，支持分页、刷新和嵌入图预览 | 并、屏，分页、图片授权和阅读器路由通过 |
| `dissolveHistoryGroup` | 解除 Hub 分组，保留原生会话和文件当前位置 | 并，实测持久化 |
| `refreshSessions` | 重新采集原生项目与会话；保留手动选择 | 总、导，模拟通过 |
| `reviewGitDiff` | 收集当前仓库差异，交给当前模型做代码审查 | 总，Git 差异实测；提供方提交用模拟回执 |
| `sendSelectionToAi` | 以所选代码及文件上下文向当前模型提问 | 总，选择反馈路由模拟通过；生成回复未实测 |
| `collaborateOnResource` | 对文件或项目执行协作、继续、交接、分支或分析 | 接、项，交接存储与路由通过；各图形宿主最后一步未逐项实测 |
| `openProjectMemory` | 汇总项目规则、术语、会话、任务和制品并打开 Markdown | 契、项，真实持久化与读回；默认编辑器打开为入口检查 |
| `newIsolatedWorktree` | 为宿主任务创建独立分支、工作树和共享依赖链接 | 总，真实临时 Git 仓库通过 |
| `syncMcpAndRules` | 在三家配置之间合并 MCP/RULES 并注册 Hub | 临时 JSON、TOML 与规则文件实测，覆盖无效结构、跨行示例、数组表、重复注册、单个配置拒写和卸载 |
| `cleanOrphanedRecords` | 预览并复核孤儿项目/会话；保留仍有归属的工作树 | 项，实测文件、删除失败及恢复 |
| `askSideQuestion` | 临时旁路问答；显式宿主失败不自动切换模型 | 契验证递归拒绝，总验证路由；命令面板入口使用模拟宿主，另以实际 Codex 独立旁路请求确认收到非空答复 |
| `attachFilesToSideChat` | 导入一个/多个文件或目录并按宿主能力传递 | 总，原生命令、混合附件计数、降级都用模拟宿主验证 |
| `previewAttachments` | Explorer 多选预览，或按住 Alt / Option 拖入 Hub 接收区，确认后附加。正常投递后点击状态栏回看，也可从命令面板打开 | 本机按需读取一项，确认时复核会话和文件身份。原生输入框独立接收的图片由原生预览 |
| `useAsProject` | 选择目录可独立建项。文件优先定位最深层已登记项目，无匹配时确认登记仓库或所在目录 | 项检查边界、取消、嵌套和重启。安装包用例检查宿主命令 |
| `enableLiquidGlass` | 部署透明主题、CSS 与原生面板装饰，涉及系统权限 | 总、屏，配置与最终绘制分开验证；本轮未改系统权限 |
| `reloadWorkbench` | 调用 VS Code 的重载窗口命令 | 契，入口通过；未中断正在工作的 IDE |

兼容命令 `harnessHub.mergeCodexSessions` 仍接收旧调用，走同一个合并控制器。VS Code 自行产生 `harnessHub.sessionsView.focus`。菜单中的 Agent Sessions 刷新、文件附件、资源协作和编辑区选择反馈均引用上述命令；快捷键共 7 条，命令/绑定一致性由契检查。

## 界面操作：点击之后谁负责

契约测试逐个比对各面板接收的消息集合。信息展示与宿主写入分别验证。

| 界面 | 消息或操作 | 实际检查 |
| --- | --- | --- |
| Agent Sessions 启动/导航 | `ready`；`openWelcome`；`openOmniSearch`；`openSetup`；`syncMcp` | 契验证各自消息；屏检查初次树渲染；维护、搜索、同步按上表单测 |
| 模型与会话 | `switchHarness`；`newSession`；`openSession`；`openInTerminal` | 导检查切换、快速点击和三端分流；总检查三端 CLI 参数；真实终端内运行未遍历 |
| 左树项目导航 | `selectProjectRow`；`openProjectFolder`；`dropOpenProject`；`openTerminalAt` | 项、屏检查全局项目及文件夹；模拟打开窗口与终端 |
| 目录展开与查找 | `listFiles`；`collapseDir`、`openOutputFolder`、`revealInFinder` | 实测目录排序、Git 状态和 macOS Finder 打开目录。Windows 与 Linux 的系统文件管理器未实测 |
| 目录内容修改 | `renameProjectFolder`；`renameFsEntry`；`createFsEntry`；`deleteFsEntry` | 项、总检查真实磁盘和映射，删除失败保持原件 |
| 移动/导入物料 | `dropFsEntries`；`uploadDroppedEntries`；`pickAndAddFsEntries`；`detachSessionFile` | 选择文件或将文件拖到会话行仅建立关联。文件拖到目录时按操作移动或复制。会话间拖拽另见合并用例 |
| 项目归属 | `addLocalFolderProject`；`promoteToProject`；`moveProjectIntoFolder`；`moveSessionToProject` | 项、屏，实测嵌套、移动后重开、重建登记、独立会话和原生归属 |
| 会话管理 | `renameSession`；`togglePinSession`；`archiveSession`；`deleteSession`；`markAllRead` | 导、项、总，临时原生记录/已读状态。失败后重试不移除恢复中的写入 |
| 项目管理 | `renameProject`、`deleteProject`、`forgetOfflineProject` | 项，三个宿主记录、同名项目、操作途中成员更换与实际目录保留 |
| 原生/分组 | `mergeSessionHistories`；`viewMergedMemory`；`viewMergedHistory`；`dissolveHistoryGroup` | 并、屏，显式阅读与普通点击互斥 |
| 资源 | `openFile`；`openInExternalBrowser`；`openFileDiff`；`openFileHistory`；`openWorktree`；`reviewGitDiff` | 总验证文件类型、临时 Git 差异与工作树；默认浏览器/外部编辑器启动为入口检查 |
| 协作 | `collaborate`；`openProjectMemory`、`beginSideChatDrop`、`attachToSideChat`；`internalFileDragState`、`previewFileDrag` | 接、契、项、总，IPC、共享文件、松手时记录目标，投递前逐件复核会话及回执 |
| Nexus 项目 | `ready`；`focusDashboardProject`；`openProjectTerminal`；`openSession`；`openOmniSearch`；`openProjectMemory`；`openSetup` | 导、总验证项目过滤、跨入口导航与状态；真实终端单列未验 |
| Nexus 文件与协作 | `openFile`；`reviewFileDiff`；`openFileDiff`；`collaborate`；`internalFileDragState`、`previewFileDrag`；`attachToSideChat` | 契检查消息；总与接验证共用的 Git、附件、协作后端 |
| Nexus 任务 | `cycleDagTaskStatus`；`setDagTaskStatus`；`dispatchDagTask`；`resolveTaskDispatch` | 契，盘上认领与依赖实测。模拟 Nexus 接收已受理、预填、仅复制、终端已投递、未知和明确未发送六种回执；核对或解锁均不自动重发 |
| Nexus 自动工作流与主界面编队工作台 | `workflowAction`；`summonSquadInline`；`saveCharterInline`；`clearCharterInline`；`savePresetInline`；`deletePresetInline` | 主画布原生内置 `Squad` 编队与流水线 Bento 区块（闲置时自动隐藏，顶栏 `Squad` 一键展开），支持主界面内联输入任务召唤编队、编辑项目专属角色与绑定会话、按需收藏/删除模板、拓扑排序步骤卡及同步 `SHARED_MEMORY.md` 通知职责变更。`projectWorkflow.test.js` 覆盖三端真实路由、授权、目录节点校验、原子提交回滚、人工检查点与并发窗口 |
| Nexus 简报 | `refreshBriefing`；`openExternal`；`askAiRead`；`openFeedSettings` | 总用固定 RSS、Atom 和论文输入测解析、去重、摘要；导模拟延迟精读回执；在线第三方源可用性未逐源检查 |
| 轮次栏 | `ready`、`setRailUiState`、`attachDroppedFiles`、`jumpToSessionTurn`、`turnRange` | 滚轮、方向键及轮次号按需读取连续范围。圆点可定位公开提问和答复，原生视口单独核验。拖放不触发跳转，过期回执不移动选中环。 |

**其他可见功能**　Agent Sessions 支持项目和会话折叠、运行呼吸灯、用户手动高亮、未读与置顶、Git 变更提示及文件摘要。Nexus 跟随左树选择，显示并行活动、待处理事项、恢复卡片、Git 雷达、按模型拆分的用量、简报、共享制品与房间入口。总、导、项验证快照及过滤；屏验证部分 DOM 状态。单机统计不等于厂商账单，所有卡片也未在每个主题和分辨率逐像素验证。

## 工作台设置、四个侧栏视图与编辑器

以下设置统一以 `harnessHub.` 为前缀。默认值来自扩展清单，具体启用还受宿主安装状态、系统能力和当前位置影响。

| 配置名 | 默认 | 功能及证据 |
| --- | --- | --- |
| `showWelcomeOnStartup` | true | 启动时显示 Nexus；注册与控制流核对，未在每个平台轮流重启 |
| `customFeeds` | [] | 增补情报源；总验证固定输入的 RSS/Atom 解析及筛选 |
| `launchMode` | auto | auto / extension / terminal / desktop；总验证能力判断与 CLI 构造 |
| `enabledHarnesses` | 三个宿主 | 设置可见宿主；总验证原生聚合；切换不改变原生数据 |
| `hideAutomatedReviews` | true | 过滤自动审查线程；总以临时 Codex 记录验证 |
| `maxSessionsPerHarness` | 50 | 限制每一宿主加载的近期会话数；总验证采集，范围 5–200 |
| `worktreeSharedPaths` | node_modules、.venv、venv | 明确的空数组关闭共享。敏感文件须主动添加，`@orca` 表示信任仓库的共享列表。使用临时 Git 仓库验证 |
| `autoPromptReload` | true | 同版本重建、跨进程同步时提示选择重载；总验证构建标记与重载信号 |
| `autoReaderMode` | true | Markdown、HTML、PDF、代码按类型选择阅读器；总测试分类与预览服务，PDF 最终依赖本机预览器 |
| `takeOverPrimarySidebar` | true | 控制平台主侧栏快捷键和会话视图；契核对 when 与宿主命令，屏测 Explorer 布局 |
| `autoMountStandaloneWorkspace` | true | 独立会话在目标窗口准备好后恢复；导验证原窗口与挂载顺序 |
| `autoFollowSystemTheme` | true | 根据系统外观使用透明亮/暗主题；总验证主题与配置，未经历完整日出日落周期 |
| `finderFileDrops` | all | macOS 文件拖放可独立于轮次目录开启。可见侧聊共用一个观察器，文件仅由收到放置事件的面板读取。纯 PNG、JPEG、WebP 拖入 Codex 由原生输入框接收，混合批次由 Hub 处理。可选 codex 或 off。 |
| `sideChatTurnRail` | true | 三端原生侧聊才挂载对应轮次栏；总、轮验证首页隐藏和设置门槛，用户当前会话不变 |

四个视图分别是 Explorer 的 `harnessHub.sessionsView`，以及三个侧聊容器中的 `harnessHub.sideTurnRail.antigravity`、`.codex`、`.claude`。侧聊视图还依赖该宿主已安装、Vibrancy 已启用。自定义编辑器 `harnessHub.htmlBrowserPreview` 用回环 HTTP 服务预览 HTML/HTM；总用真实 HTTP 请求测试文件、相对资源和路径边界。亮、暗主题均在清单注册，图标资产已在发布打包门禁中检查。

## MCP 的 42 个工具

契的用例执行 `tools/call`，并比较已调用名称集合与实际注册表。下面给出各工具的主断言；总另外在真实子进程中跑 stdio 握手与部分调用。无有效外部模型账户、原生会话或跨机网络的项目单列验证边界。

| 工具 | 可观察结果 |
| --- | --- |
| `hub_list_projects` | 契检查首条 Claude 对话未建项目，手动登记后项目 ID 与目录匹配 |
| `hub_ask_peer_agent` | 实测临时评审中的递归被拒；模型实际响应依赖用户的 CLI 和登录 |
| `hub_handoff_to_codex` | 实测临时评审内禁止持久交接；接另验当前窗口、指定历史、派发去重与不确定回执 |
| `hub_handoff_to_session` | 使用模拟接收端验证 Antigravity、Codex、Claude Code 三端双向持久侧聊回传与 `targetRoleId` 角色自动寻址，拦截自我回环及临时评审内投递，同步写入项目协同台账 |
| `hub_list_sessions` | 契检查未登记的普通会话只在无项目筛选时可见，登记后按项目和 Claude 筛选可找到原会话 |
| `hub_read_peer_session` | 实测读取合成 Claude 会话 ID；不存在的会话返回错误。并、导、总验证公共历史/活动组件 |
| `hub_resolve_mention` | 实测新建文档的 mention URI 能还原原制品 ID |
| `hub_read_project_memory` | 实测读回本项目的共享 Markdown、术语及置顶段 |
| `hub_write_project_memory` | 实测真实写入并读回置顶笔记；项另验跨进程交接记录 |
| `hub_read_git_diff` | 实测临时 Git 仓库写入文件后返回变更 |
| `hub_manage_files` | 实测创建文件并核对内容，总、项另验列目录、更名、复制、移动、回收、提升独立项目、会话归属 |
| `hub_task_list` | 实测返回本项目的目标、任务、状态与依赖 |
| `hub_task_propose_dag` | 实测前向引用、原子整批持久化、相同显式任务 ID 重试、重复 ID 拒绝 |
| `hub_task_upsert` | 实测新增依赖任务，环/不存在的依赖被拒，原文件保持一致 |
| `hub_task_update_status` | 实测标记完成与读回，迟到的派单回执不能覆盖完成状态 |
| `hub_task_delete` | 实测删除节点后其他任务的相应依赖边一起删除 |
| `hub_squad_orchestrate` | 实测按任务目标智能推荐阵型、持久化角色契约与会话绑定、跨项目保存/删除可复用预设、同步写入 `SHARED_MEMORY.md` 角色表、生成职责变更召唤简报，并支持 `advance_loop` 推进 Builder ⇄ Reviewer 自动返工闭环（含最大轮次硬熔断与最终人工放行门禁，临时评审内禁止侧聊投递） |
| `hub_studio_list` | 实测同一项目创建三种制品，再次列表计数为 3 |
| `hub_studio_delete` | 实测删除目标文档后列表减少、按 ID 再读返回错误 |
| `hub_deck_create` | 实测创建带演示页的幻灯片，返回制品 ID |
| `hub_deck_get` | 实测读取排序后的页及修订标题 |
| `hub_deck_add_slide` | 实测新增第二页，后续排序可找到新 ID |
| `hub_deck_update_slide` | 实测按页 ID 修改，读取时标题为新值 |
| `hub_deck_reorder_slides` | 实测调序后顺序为第二页、第一页 |
| `hub_deck_delete_slide` | 实测删除指定页；保留下来的页可导出 |
| `hub_deck_export_html` | 实测将 HTML 写入工作目录并核对修订标题 |
| `hub_canvas_create` | 实测包含初始节点的画布可持久化 |
| `hub_canvas_get` | 实测读回新增与删除后的实际节点列表 |
| `hub_canvas_upsert_node` | 实测加入节点；总另验节点和边一次提交 |
| `hub_canvas_delete_node` | 实测删除指定节点，保留第二节点 |
| `hub_canvas_render_prototype` | 实测原型的 HTML 可读回 |
| `hub_doc_create` | 实测结构化初始文档；总另验相对输出路径生成 Markdown |
| `hub_doc_get` | 实测读取修改后的章节顺序与标题 |
| `hub_doc_patch_section` | 实测按章节 ID 修改，其他章节未覆盖 |
| `hub_doc_append_section` | 实测追加新章后仍能找到原章 |
| `hub_room_status` | 实测真实回环 daemon、当前项目房间与状态；总另验状态回复隐藏房间凭据 |
| `hub_room_create_or_join` | 实测回环服务器创建及绑定；总另验第二个本机客户端加入/SSE，不代表双物理设备联网 |
| `hub_room_list_peers` | 实测经所绑定项目的房间 API 返回伙伴列表 |
| `hub_room_share_artifact` | 默认只分享制品。更改已分享的制品须带版本。同步任务与记忆需显式传入 `syncProjectState` 和 `hub_room_status` 返回的 `roomState.room.stateRevision` 作为 `expectedRevision`。验证派单后旧版本被拒、缺失本地文件时保留原值、跨项目制品被拒 |
| `hub_room_post_event` | 实测向隔离房间写事件，成功响应 |
| `hub_room_assign_task` | 实测在房间中分配任务；本机 DAG 派发是单独入口 |
| `hub_room_expose_port` | 实测创建回环端口预览地址；总另验 GET、静态资源、只读限制 |

## 原生信号、安装及维护入口

| 操作 | 输入、输出与测试结论 |
| --- | --- |
| Antigravity 会话和项目发现 | 总以临时状态库、原生转录格式、多个数据目录测试识别及去重；归档/改名/删除见项 |
| Codex 会话和项目发现 | 总、导、并：临时 SQLite、索引、日志和 rollout。只显示可见会话并保留同一窗口内多条活动信号；空首页不能选择旧线程 |
| Claude Code 会话和项目发现 | 总、导、并：临时工作区状态和 JSONL，过滤服务记录及重复使用量；展示独立会话归属与可公开历史 |
| 三端发送、终端与桌面回退 | 总、接验证模拟 provider、CLI 参数、回执和会话采用。是否实际运行外部二进制、系统权限以及厂商登录分别依赖安装机器 |
| 三端上下文与共享记忆 | 总、项、契使用临时 HOME 验证规则、交接、术语及制品关系；同名项目必须以目录身份隔离 |
| Codex 原生轮次定位 | 轮验直达可见消息、虚拟长历史、手动滚动、取消、确认/仅派送的区别；真实用户账号的每次滚动位置无法用模拟断言替代 |
| Claude、Antigravity 原生轮次定位 | 命令适配器测试覆盖短路径及长距离手动取消。Claude 的 60、61 和 25,000 轮会话选倒数第二轮均只派发两个命令。第三方命令不提供滚动到达回执。 |
| 任意轮次原文定位 | 三家各 10,001 轮合成日志，核对重名、同前缀、跨块正文、文件换代与撤回。Chromium 联接真实索引和界面，验证第 1、3,747、10,001 轮、前后翻轮及新答复刷新。原生不可确认时在侧聊内显示提问与最新公开答复，可用 Try in chat 继续原生导航。 |
| 从源码本机部署 | `install.sh`、`install.ps1`、`Install-Workbench.command`、npm deploy/doctor。总验证只读模式、预检逻辑与部署脚本契约。开发者这次未在三套干净系统执行全部安装、权限变更和卸载 |
| 主题/安装更新与卸载 | 总检查外观文件、主题注册、更新信号及卸载钩子；屏验证 Explorer 共存与绘制。系统级权限弹窗、每个 VS Code 派生发行版属于环境验收 |
| 离线 VSIX / 官方发布 | npm build 离线打包；正式工作流用 vsce 检查版本标签、测试、打包和上传产物，发布 Marketplace 与 Open VSX。公开可下载性须另查对应商店。发布标签与本次本地测试是独立证据 |

## 交叉场景与边界

| 同时发生的事 | 应保持的结果 | 证据 |
| --- | --- | --- |
| 点击空闲线程，两个其他线程继续输出 | 只有点击行高亮，每个运行线程各自显示指示灯；没有活跃子会话的项目不会借灯 | 导，独立状态断言通过 |
| 点击 A、B、C 后 A 最晚回执 | 打开 C，旧回执不能复位焦点或点亮 B | 导，重叠请求模拟通过 |
| 首页或另一个宿主活动，同时打开轮次栏 | 首页为空；当前右栏线程核验使用对应宿主，不随左树筛选变化 | 导、轮 |
| 拖动附件经过侧栏，再点击放大中的轮次圆点 | 拖附件不跳轮次；按下后动画变化不改目标，旧回执不移动圆环 | 轮、屏及总的附件状态用例 |
| 项目跨工作区显示，同时独立会话按标签筛选 | 项目内容始终可见，独立对话保持各自过滤，空文件夹可恢复 | 项、屏 |
| 项目嵌套、目录移动，同时重开窗口 | 子层级和原生会话归属保留；重开后按真实目录身份恢复 | 项 |
| 删除确认后成员变化，或文件刚被写回 | 停止过时的删除请求，只清成功项，不误删刚恢复的数据 | 项 |
| 分组合并、归档其中一条、点击继续 | 只读阅读器显式打开；可用目标继续原生会话；解散不清空历史 | 并、导、屏 |
| 同一制品并发编辑，另一个项目提供相同或外部 ID | 锁内更新，按项目限定写操作；明确的全局查询保留跨项目查找能力 | 物 |
| 同一项目追加交接、置顶笔记、刷新共享记忆 | 变更在项目文件锁内合并，损坏原件保留 | 项、契及进程生命周期测试 |
| DAG 批次追加、重试、删除先决任务 | 不形成重复 ID、悬空边及环；非法更新保留原文件 | 契 |
| 两窗口同时派发同一节点 | 先检查依赖，再在盘上预留；新窗口不能重复认领 | 契 |
| 外部派单回执迟到、失败或缺失 | 明确未发可重试；不明投递保留可检查状态；核对后人工重置，旧 token 不会更新重试任务 | 契 |
| 不同项目同时开协作房间 | 依据面板的项目路径读取房间绑定，切项目不会沿用默认房间；回环客户端与端口代理共享同一独立 daemon | 契、总；不包含真实跨设备网络 |
| 宿主更新、窗口重载和后台精读 | 接、导检查会话采用顺序、当前窗口及延迟回执；VS Code 自己的 Memento 快照并发边界见代码关系文档 |

**剩余实际环境验证**　真实厂商账号生成文本、三种原生客户端在所有 OS 版本上的前台控制、局域网跨设备连通、系统级权限提示、全新 Windows/macOS 安装卸载和商店审核，均不能由本轮隔离回归直接证明。可复核发布渠道的上一次标签流水线，并用专用测试账号及干净系统做额外验收。涉及原生窗口的 UI 回归与可重复运行的项目/文件数据测试分列记录。
