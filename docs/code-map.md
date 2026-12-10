# Multi-Harness Hub 代码关系

## 点一条会话，谁做什么

```mermaid
flowchart LR
    Sidebar["Agent Sessions"] --> Open["AgentSessionsSidebarProvider.openNativeSession / openSession"]
    Nexus["Nexus 会话入口"] --> Open
    Search["Omni Search"] --> Open
    Open --> Group["解析会话 ID 和可用分组目标"]
    Group --> Row["记录用户选中的行"]
    Row --> Launch["按点击顺序调度原生导航"]
    Launch --> Registry["ProviderRegistry.launch"]
    Registry --> Native["Codex / Claude / Antigravity"]
    Native --> Focus["当前窗口的原生焦点"]
    Focus --> Rail["Side Chat 轮次栏"]
    History["View Merged History"] --> Reader["只读读取各原生会话历史"]
```

侧栏、Nexus 和搜索共用会话导航。点击分组时，控制器先确定实际打开的目标，再记录选中行并派发请求。若分组目标已归档而点击的来源仍存在，继续该来源。原生导航成功后才更新相应宿主的焦点。请求失败时，用户点过的行仍然可以高亮。分组改变 Hub 里的展示，不改原生会话 ID。

| 问题 | 谁负责 | 主要调用方 |
| --- | --- | --- |
| 用户点了哪一行 | `src/services/agentSessionsSidebar.js` 的手动选择状态。Webview 立即反馈，随后接收宿主的选择快照 | Agent Sessions、Nexus、搜索 |
| 哪些会话仍在运行 | `src/providers/` 读取各宿主的活动信号，侧栏按会话显示；`src/core/sessionGroupProjection.js` 汇总已合并条目 | 侧栏的呼吸灯、Nexus 的活动展示 |
| 哪条会话正在右栏打开 | 各 provider 读取本窗口的原生状态，`src/core/sessionFocus.js` 处理检测时间、Home 和切换中的请求 | 轮次栏、焦点相关的聊天命令 |
| 哪些消息能进入轮次或历史 | `src/core/nativePublicHistory.js` 及 Claude、Antigravity 的格式适配；`turnOutline.js` 取轮次，`sessionMonitor.js` 取活动摘要 | 原生轮次栏、Nexus、合并历史阅读器 |
| 已读时间和精读专用会话 ID 放在哪里 | `src/core/windowSessionStores.js` 按 VS Code 配置文件使用带锁的独立 JSON 文件；`createPersistentSessionCoordinator` 串行安排同一宿主的专用任务 | 未读提示、精读、代码审查 |

用户选中、原生焦点、运行中和已读时间可以同时指向不同会话。修改其中一种状态时，先核对触发它的是用户点击、原生回执还是后台采样。尤其要检查较慢请求的回执是否晚于下一次点击。

## 项目、原生记录和写入

| 数据 | 负责模块 | 需要守住的行为 |
| --- | --- | --- |
| 三家原生项目、会话、归档状态 | `src/providers/*Provider.js`、`harnessProviderRegistry.js` | 原生 ID 必须同时带宿主。删除项目按原生成员确认并复核。屏幕上一个分组行可能代表多条记录。 |
| 项目目录身份、手动归属、别名 | `src/core/projectFolderStore.js` 保存登记，`projectMemory.js` 协调目录移动和断点恢复 | 目录恢复依据磁盘身份；项目嵌套保留子项目和历史归属。 |
| 历史文件路径、附件、Git worktree 归属 | `src/core/fileTreeSync.js`、`gitWorkspace.js` | 文件更名更新路径映射，已消失的 worktree 可以反查主仓库。写操作重新读取持久化登记。 |
| 项目交接和置顶笔记 | `src/core/projectMemory.js` | 追加交接在锁内读改写，保留最近 20 条。同步共享记忆时在提交锁内读取置顶段，用户刚清空的内容也要保留。 |
| 文档、幻灯片、画布 | `src/core/studioArtifacts.js` | 指定项目的修改须匹配该项目。按制品 ID 全局查找是单独的入口。同一制品的读取、编辑和导出使用同一把锁。 |
| 锁、JSON 读取、原子替换 | `src/core/fileStore.js` | 展示可以采用空视图。写入既有登记遇到解析或结构错误时应报告错误、保留原件；新建文件才从初始值开始。 |

合并历史的成员关系由 `src/core/sessionGroups.js` 独立保存，`sessionGroupController.js` 管理合并、解散和阅读器的生命周期。项目归属、原生归档和历史分组各自有独立的写入入口。

## 宿主如何找到入口

- VS Code 从 `package.json` 加载 `src/extension.js`。它注册命令、视图、编辑器、监听器和释放逻辑。三个 Webview 的 HTML 位于 `src/ui/`，对应脚本位于 `media/`。界面消息需要同时检查发送端和服务端分支。
- `harnessHub.mergeCodexSessions` 是兼容旧调用方的已注册命令。`harnessHub.sessionsView.focus` 由 VS Code 为视图生成。`openCustomDocument` 和 `resolveCustomEditor` 是宿主调用的编辑器回调。判断这类入口时，还要查看清单和注册接口。
- `src/mcp/hubMcpServer.js` 是独立的 stdio 进程。它将工具请求交给项目、Studio、原生 provider 或 Live Room。`src/daemon/liveRoomDaemon.js` 在另一进程处理房间通信。`src/core/sideChatTransport.js` 把定向聊天请求交给对应窗口。
- `scripts/package-vsix.js` 供离线构建及本地部署使用；Marketplace 工作流使用 `@vscode/vsce` 打包和发布。卸载钩子由 `package.json` 指向 `src/uninstall.js`。这几个入口都可能没有来自扩展主进程的普通函数调用。

## 修改后怎样验证

运行 `node test/hub.test.js` 做全量回归。窗口状态重点看 `test/windowSessionStores.test.js` 和 `test/sessionFocus.test.js`；项目移动、损坏登记和交接记录看 `test/projectFolderSync.test.js`、`test/projectNesting.test.js`、`test/auditData.test.js`；跨进程制品编辑看 `test/studioOwnership.test.js`。发布 CI 另用真实 VS Code 测试打开会话与显式查看合并历史。

`extension.js` 把 `context.globalStorageUri.fsPath` 传给 `windowSessionStores.js`。已读、精读和审查各有自己的 JSON 文件。第一次写入从旧 Memento 取出该功能的键，每次修改都在文件锁中重读、合并、原子替换。两个窗口同时标记已读时按会话取较晚时间，保留最近 400 项。清理专用会话时对照原 ID，避免清除另一个窗口刚登记的新会话。没有本地存储目录时才退回 Memento；该后备路径没有跨进程文件锁。读取失败可回看旧值，写入遇到损坏文件则报错并保留原件。

## 其余源码按调用链定位

下表的文件名均位于仓库内。功能的逐项操作、证据和仍待上机的项目见[功能验证](feature-verification.md)。并发任务的资源所有者、锁粒度与退出行为见[进程与并发](process-lifecycle.md)。

| 从哪里开始 | 下游模块及负责的数据 |
| --- | --- |
| `src/extension.js` | 组合各个服务，注册视图和命令。服务目录中的 `workspaceBridge.js` 连接 VS Code 工作区、原生侧栏、终端和配置；`hudAndSearch.js` 处理命令面板、搜索及轮次选择。需要复用同一专用聊天的精读/代码审查用 `dedicatedChatSessions.js` 与上述 profile 存储配合。 |
| Agent Sessions | `agentSessionsSidebarTemplate.js` 生成容器，`media/agentSessionsSidebar.js` 和同名 CSS 负责浏览器中的树、菜单、拖放和选中反馈。消息由 `src/services/agentSessionsSidebar.js` 处理。它从注册表获取已归一化的数据，根据当前工作区和全局项目归属生成快照。 |
| Nexus | `nexusDashboardTemplate.js`、`media/nexusDashboard.js` 及同名 CSS 显示项目、看板和简报。`nexusDashboardPanel.js` 处理命令并发送快照。`newsFeed.js` 拉取、筛选与缓存新闻；`tokenTelemetry.js` 统计用量；`sessionMonitor.js` 整理会话活动摘要。 |
| 侧聊天轮次 | 三个宿主各有视图注册。`sideChatTurnRailProvider.js` 根据当前宿主及焦点拉取目录，`turnRailTemplate.js`、`media/turnRail.js` 与同名 CSS 渲染和反馈点击。`turnOutline.js` 从公开对话记录构造轮次。Codex 定位经过 `codexTurnStepper.js`；macOS 的 `codexAccessibilityNavigation.js` 与 `codexAccessibilityNavigation.jxa.js` 负责读回原生界面。更换会话后，旧目录和迟到的跳转请求都需再次核对目标。 |
| 原生数据源 | `baseProvider.js` 定义公共操作；`antigravityProvider.js`、`codexProvider.js`、`claudeProvider.js` 实现本机各宿主的数据读取和导航。`harnessProviderRegistry.js` 建立实例、传递数据根目录并按宿主分派。`sessionRecords.js` 统一记录和时间格式；`sqlite.js` 封装原生数据库访问。 |
| 原生历史与 Hub 分组 | `historyEligibility.js` 按来源路径初筛，`nativePublicHistory.js` 及 `antigravityPublicHistory.js`、`claudePublicHistory.js` 处理相应格式。`sessionGroups.js` 存成员，`sessionGroupProjection.js` 汇总展示，`sessionGroupController.js` 响应显式合并及查看历史。`mergedSessionHistory.js` 提供只读分页，`mergedHistoryImages.js` 处理内嵌图片，`htmlEscaping.js` 转义展示文本。`sessionTrash.js` 处理回收记录。 |
| 项目及物料 | `workspacePaths.js` 规范路径、辨别独立工作区并连接系统回收站。`sessionFiles.js` 从会话引用生成文件条目；`fileTreeSync.js` 处理文件树、重定位、移动及拖入。`projectFolderStore.js` 登记目录身份，`projectMemory.js` 协调跨窗口项目归属、物料和共享记忆。`fileStore.js` 提供文件锁和原子写；`fileChangeCache.js` 提供文件状态令牌、增量 JSONL 读取和事件合并。 |
| 派任务与交接 | `studioArtifacts.js` 保存制品与任务图，验证依赖并在锁内认领派发资格。`nexusDashboardPanel.js` 锁外调用原生提供方，再用票据提交结果。`handoffRouting.js` 选择已有任务/会话并预留交接，`sideChatTransport.js` 识别负责该工作区的窗口，`codexHandoff.js` 连接 Codex app-server。`postMountAction.js` 暂存当前窗口重载后待执行的独立工作区动作。 |
| 项目审查与外部命令 | `gitWorkspace.js` 读取项目和路径范围内的 Git 状态及变更；`cliProcesses.js` 封装进程执行和存活检查。CLI 回执、进程退出、用户取消和模型完成是不同事件；派发结果未知时保留待核实状态。 |
| MCP、房间与预览 | `mcpSync.js` 协调宿主 MCP/规则配置，`hubMcpServer.js` 提供 stdio 工具。`liveRoomDaemon.js` 管理房间参与者、协作事件及共享预览。`htmlBrowserEditor.js` 借助 `htmlPreviewServer.js` 在本机预览 HTML；房间共享使用守护进程的预览端口。 |
| 安装、主题与发布 | `Install-Workbench.command`、`install.sh`、`install.ps1` 为各平台入口；`scripts/deploy.js` 协调本地部署。`glassImports.js` 整理样式引用，`themes/` 提供宿主 CSS、明暗主题和预设。`scripts/package-vsix.js` 供本地打包，`.github/workflows/publish-marketplace.yml` 负责发布验证和商店投递。`src/uninstall.js` 是卸载钩子。 |

## 静态审查能确认什么

从清单中的命令、视图、编辑器和卸载钩子，Webview 消息的发送与接收，以及 MCP 的工具目录查起，再追到具体读取、写入和外部调用。仓库保留了旧命令别名；模板加载的浏览器脚本、系统执行的 JXA、原生提供方覆写的方法，以及商店/脚本启动的程序都可能没有普通 JavaScript 调用点。判断是否能删除代码时，需核对这些入口及其兼容调用。

`test/featureContracts.test.js` 对照清单、路由和功能文档，并在隔离数据上调用 MCP 工具。源码检查可以发现不存在的目标、发送方和处理方错位；真实编辑器布局、原生辅助功能权限、不同版本聊天窗口的消息可见性和线上商店回执，需要各自环境的行为证据。运行结果与模拟边界按功能登记；不能由文件可达或一个通过的测试推定所有分支已经执行。

本次对 2.1.0 候选版的 63 个生产、界面和打包 JavaScript 文件逐文件解析，共 41,755 行、2,596 个函数和 228 条本地静态加载边；未发现静态循环依赖。4 份 CSS 的语法树可解析。连同测试在内的 90 个 JavaScript 文件通过语法检查。未使用变量规则留下三个已核实的命中：JXA 的系统入口 `run`，以及在返回对象前显式剔除的新闻评分和房间邀请码字段。
