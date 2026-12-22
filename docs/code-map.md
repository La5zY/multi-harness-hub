# Multi-Harness Hub 代码关系与架构地图（v2.7 Rust Core + 双宿主架构）

早期历史审计归档见 [2.1.1 复核记录](archive/review-2.1.1.md) 与 [2.2.0 复核记录](archive/review-2.2.0.md)。

## 先看文件放在哪里（零同名重复 · Rust 核心 + VS Code / Orca 双端分离）

`v2.7+` 采用 **共享原生 Rust 核心引擎（`rust/` + `native/`）+ 极薄双宿主胶水层（VS Code `src/` 与 Orca `orca/`）** 架构。所有非 Cargo 标准模块在全仓保持 100% 唯一文件名，Orca 打包产物输出至仓外 `~/.multi-harness-hub/orca-plugin-bundle` 并导出到独立仓库 `La5zY/orca-multi-harness-hub`，绝不在主仓堆放构建副本。

| 位置 | 职责与核心入口 |
| --- | --- |
| `rust/crates/mhh-engine` | 零 GC 原生核心引擎：`mmap` 头尾扫描、零子进程 `libsqlite3` + Protobuf 解码、Myers/CJK 语义 Diff、ZIP/OOXML 文档对比、事务级跨库对齐（`ontology.rs`）与 `flock` 原子队列 |
| `rust/crates/mhh-daemon` | 单机共享常驻守护进程 `mhh-core`（Unix Domain Socket `~/.multi-harness-hub/run/mhh-core.sock`，常驻内存 `~1.8 MB`，供 VS Code、Orca 与 42 工具 MCP 零双倍内存共享） |
| `rust/crates/mhh-napi` & `native/` | Node-API 进程内同步热路径加速器（预编译 macOS Universal Binary `arm64 + x86_64`，自动 JS 兜底） |
| `src/`（`core` / `providers` / `services` / `ui` / `mcp` / `daemon`） | VS Code 扩展主进程、`rustBridge.js` 桥接层、三厂商适配器、42 工具独立 MCP 服务与 Live Room 服务 |
| `media/` & `themes/` | VS Code Webview 前端脚本（`agentSessionsWebview.js`、`mergedMemoryWebview.js`、`nexusDashboard.js` 等）与 Liquid Glass 深浅色主题 |
| `orca/`（`host` / `prism` / `panel`） | Orca 原生插件宿主源码（`workerCore.js`、`embeddedPrismHost.js`、`orcaSessionHistory.js`）与三栏共生渲染层（`orcaPrismClient.js`），零构建副本残留 |
| `scripts/` | Rust Universal 构建（`build-rust.js`）、离线 VSIX 打包（`package-vsix.js`）、仓外 Orca 插件构建（`build-orca-plugin.js`）与独立 Orca 仓库导出（`export-orca-standalone-repo.js`） |
| `test/` | `hub.test.js` 总入口 + 42 个隔离回归套件（含 `test/orca/orcaPlugin.test.js` 全栈与空间几何契约）+ 8 个 UI 套件 |

### 测试目录索引

| 目录 | 主要验证内容 | 对应入口 |
| --- | --- | --- |
| [attachments](../test/attachments/) | Finder 和编辑器拖放、多选、预览与确认、同名文件、读取失败、取消与目标变化 | `sideChatAttachments.js`、`attachmentPreviews.js`、`finderDropController.js`、`workspaceBridge.js` |
| [projects](../test/projects/) | 项目归属、重启恢复、目录嵌套、删除重试与记忆隔离 | `projectFolderStore.js`、`projectMemory.js`、`fileTreeSync.js` |
| [sessions](../test/sessions/) | 呼吸灯、手动高亮、跨窗口状态和侧聊设置 | `sessionFocus.js`、`windowSessionStores.js`、`sideChatSetup.js` |
| [history](../test/history/) | 合并、跨项目文件移动、原生记录读取、记忆融合、人工编辑与拆分 | `sessionGroupController.js`、`sessionFileMoves.js`、`mergedMemoryFusion.js` |
| [handoff](../test/handoff/) | 会话接力、窗口选择、派发、撤销和进程回收 | `handoffRouting.js`、`codexHandoff.js`、`sideChatTransport.js` |
| [platform](../test/platform/) | 命令与发布检查、文件读取、渲染安全、资源释放 | `extension.js`、`communicationFiles.js`、`markupText.js` 和各服务 |
| [orca](../test/orca/) | Orca 插件清单契约、单文件 ESM Worker 激活、独立 42 工具 MCP 握手、Rust Core UDS/N-API 协同与三栏空间几何契约 | `build-orca-plugin.js`、`orca/host/*`、`orca/prism/*`、`orca/panel/*` |
| [ui](../test/ui/) | Chromium、VS Code、安装及升级验证 | [发布工作流](../.github/workflows/publish-marketplace.yml) 按平台调用。`fixtures/` 提供附件接收器和 macOS 拖动程序 |

本地执行 `npm test` 可跑主回归与所有普通套件；执行 `cargo test --manifest-path rust/Cargo.toml` 可跑 Rust 核心引擎单测。只查一个功能时可运行 `node --test "test/history/*.test.js"`。界面用例需要独立的图形环境，启动参数与测试边界见[历史复核记录](archive/review-2.2.0.md)。各文件首行注释也可在 Hub 文件树中查看。

## 从打开文件夹到合并会话

1. **工作区**是当前窗口打开的目录集合。预览文件、添加工作区根目录或授予信任都不会登记项目。只有工作目录信息的普通会话先进入 Conversations。已有原生项目和手动归属继续生效。
2. **项目**引用磁盘目录。用 `Show or Add as Project…` 选择文件时，优先定位包含它的最深层已登记项目。独立文件需确认登记仓库或所在目录。直接选择子目录可单独建项。项目显示名和磁盘目录名可以不同。
3. **项目目录**由 `project.path` 确定，点击直接展开磁盘树。会话共用这一棵树。目录提示里的 `project.outputs` 汇总有记录的产出和来源，目录内容独立按磁盘读取。项目会话的 `outputFolders` 只收录本会话及合并成员明确关联的外部目录或文件所在目录。历史编辑、目录迁移和自动枚举都不产生关联。独立会话还可显示产出目录。单击目录名打开文件管理器，点 `+N` 可选其他目录。宿主按 `sessionKey` 核对目录归属和磁盘身份。
4. **合并**时，将 A 拖到 B 的会话行，后续聊天在 B 中继续。拖到项目标题会改变归属。两条路径共用 `reviewSessionFileMoves` 核对文件。保留原生聊天和项目记忆，按磁盘实体去重。
5. **移动文件**需要可信本地窗口、已登记的目标目录和可核实的来源目录。清单会列出编辑过的文件，包含修改过的旧文件。先勾选，再确认，未选择的产出留在原地。同名冲突另取新名。会话忙碌、当前窗口有未保存更改或其他会话也在使用的已知路径会保留。解散分组不会反向移动文件。

`sessionGroups.js` 在文件锁内核对分组成员及编辑版本。`fileTreeSync.js` 保存路径映射，`sessionGroupProjection.js` 按实际路径生成目录入口。取消预览或确认会终止操作。执行时发现文件已变更会中止，写入失败会尝试回滚，无法安全回滚的文件保留并报告位置。

打开记忆时，`mergedMemoryFusion.js` 读取组内公开对话并提取带出处的要点。`mergedMemory.js` 应用用户编辑与冲突选择，`mergedMemoryPanel.js` 负责校验操作、复制与刷新。`media/mergedMemoryWebview.js` 仅渲染宿主提供的条目。原始文件路径、数据写入目标和会话归属由扩展宿主确定。

额度切换、任务所有权与跨模型同步的后续方案见[跨模型接力与同步设计草案](process-lifecycle.md#后续跨模型接力与同步设计草案)。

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
    Focus --> Dropzone["Side Chat 拖放与焦点同步层"]
    History["View Merged History"] --> Reader["只读读取各原生会话历史"]
```

侧栏、Nexus 和搜索共用会话导航。点击分组时，控制器先确定实际打开的目标，再记录选中行并派发请求。若分组目标已归档而点击的来源仍存在，继续该来源。原生导航成功后才更新相应宿主的焦点。请求失败时，用户点过的行仍然可以高亮。分组改变 Hub 里的展示，不改原生会话 ID。

| 问题 | 谁负责 | 主要调用方 |
| --- | --- | --- |
| 用户点了哪一行 | `src/services/agentSessionsSidebar.js` 的手动选择状态。Webview 立即反馈，随后接收宿主的选择快照 | Agent Sessions、Nexus、搜索 |
| 哪些会话仍在运行 | `src/providers/` 读取各宿主的活动信号，侧栏按会话显示；`src/core/sessionGroupProjection.js` 汇总已合并条目 | 侧栏的呼吸灯、Nexus 的活动展示 |
| 项目改名后 Codex 从哪里继续 | `fileTreeSync.js` 保存首次移动时间，`projectFolderStore.js` 核验目录身份，`codexSessionFolders.js` 通过原生恢复接口同步主会话和本机索引 | 左侧会话恢复、终端、跨模型交接。由 `test/sessions/codexSessionFolders.test.js` 验证 |
| 哪条会话正在右栏打开 | 各 provider 读取本窗口的原生状态，`src/core/sessionFocus.js` 处理检测时间、Home 和切换中的请求 | 侧聊焦点联动、焦点相关的聊天命令 |
| 哪些消息能进入公开历史 | `src/core/nativePublicHistory.js` 统一筛选三家公开记录和附件。`sessionMonitor.js` 取活动摘要 | Nexus、合并历史阅读器、合并记忆 |
| 已读时间和精读专用会话 ID 放在哪里 | `src/core/windowSessionStores.js` 按 VS Code 配置文件使用带锁的独立 JSON 文件；`createPersistentSessionCoordinator` 串行安排同一宿主的专用任务 | 未读提示、精读、代码审查 |

用户选中、原生焦点、运行中和已读时间可以同时指向不同会话。修改其中一种状态时，先核对触发它的是用户点击、原生回执还是后台采样。尤其要检查较慢请求的回执是否晚于下一次点击。

## 项目、原生记录和写入

| 数据 | 负责模块 | 需要守住的行为 |
| --- | --- | --- |
| 三家原生项目、会话、归档状态 | `src/providers/*Provider.js`、`harnessProviderRegistry.js` | 原生 ID 必须同时带宿主。删除项目按原生成员确认并复核。屏幕上一个分组行可能代表多条记录。 |
| Explorer 与编辑器文件的归属 | `src/services/workspaceProjects.js` 判断工作区信任、真实路径和最深层项目。`projectMemory.js` 在显式登记时核对目录身份 | 打开或关闭工作区保留现有登记。查找已有项目不重写目录、别名和父子关系。 |
| 产出路径与来源 | 各适配器提取写入记录，`fileTreeSync.js` 解析移动和关联，`sessionGroupProjection.js` 汇总仍存在的产出 | 项目树展开时订阅目录，收起后释放最后一个订阅。会话快捷入口由宿主核对目录身份后调用系统文件管理器。移动文件另经 `sessionFileMoves.js` 预览、确认与复核。 |
| 项目目录身份、手动归属、别名 | `src/core/projectFolderStore.js` 保存登记，`projectMemory.js` 协调目录移动和断点恢复 | 目录恢复依据磁盘身份。注册表把已登记的父目录映射到 parentProjectId，侧栏和 MCP 共用该关系。会话按 projectId 归属，打开目录不改写关联。 |
| Finder、工作区和文件选择器 | `src/core/macFileDragSignal.jxa.js`、`src/services/finderDropController.js`、`sideChatDropzoneProvider.js`、`media/fileDragAndDrop.js`、`src/core/attachmentFiles.js`、`src/services/workspaceBridge.js` | Finder 拖入 Codex 的纯 PNG、JPEG、WebP 批次交给原生输入框。其余由 Hub 接管的拖放和选取共用路径验证、内容比对、暂存和原生命令。 |
| 附件预览 | `src/services/sideChatAttachments.js`、`src/services/attachmentPreviews.js`、`src/services/mergedHistoryImages.js` | 按住 Alt 或 Option 拖到 Hub 接收区可先预览，确认时复核原会话和每个路径的文件身份。普通投递后在状态栏回看。图片与合并历史共用格式和像素限制，文档支持通过系统应用打开。 |
| 历史文件路径 | `src/core/fileTreeSync.js`、`src/services/gitFileRenames.js` | 用户手动关联和原生编辑分开追踪。同名路径复用后，历史编辑仍跟随已移动的产出。当前可信工作区的 Git 精确改名只在本窗口解析，原生日志与全局路径台账保持原样。失效的手动引用可从会话菜单 `Manage Links` 选择 `Locate…` 重新指定，或用 `Unlink` 解除。 |
| Git worktree 归属 | `src/core/gitWorkspace.js` | 已消失的 worktree 可以反查主仓库。写操作重新读取持久化登记。 |
| 项目交接和置顶笔记 | `src/core/projectMemory.js` | 追加交接在锁内读改写，保留最近 20 条。同步共享记忆时在提交锁内读取置顶段，用户刚清空的内容也要保留。 |
| 文档、幻灯片、画布 | `src/core/studioArtifacts.js` | MCP 创建时显式传入已登记且有效的项目目录，默认按标题在该目录导出 Markdown 或 HTML。同名时另取新名，指定的 `outputPath` 优先。仅凭进程当前目录或文件推断的路径不自动导出到项目。 |
| 锁、JSON 读取、原子替换 | `src/core/fileStore.js` | 展示可以采用空视图。写入既有登记遇到解析或结构错误时应报告错误、保留原件；新建文件才从初始值开始。 |

侧栏和 Nexus 读取同一份项目快照。项目 ID 确定会话归属，父项目 ID 确定嵌套位置。目录路径用于磁盘读写和共享监听，同一路径的展开状态按项目 ID 分开记录。项目改名只修改显示名，移动磁盘目录会更新路径关联。

文件有两个独立属性。`kind` 区分日志中的编辑或读取、仅关联的文件、扫描发现的磁盘文件。`linked` 表示用户是否主动关联了文件或所在文件夹。关联本身不会触发编辑冲突，后续真实读写仍可进入会话记录。

合并历史的成员关系由 `src/core/sessionGroups.js` 独立保存，`sessionGroupController.js` 管理合并、解散和阅读器的生命周期。项目归属、原生归档和历史分组各自有独立的写入入口。

## 宿主如何找到入口

- VS Code 从 `package.json` 加载 `src/extension.js`。它注册命令、视图、编辑器、监听器和释放逻辑。侧栏、Nexus 与侧聊投递层的 HTML 模板位于 `src/ui/`。合并记忆由 `mergedMemoryPanel.js` 创建。对应的浏览器脚本位于 `media/`。界面消息需要同时检查发送端和服务端分支。
- `harnessHub.mergeCodexSessions` 是兼容旧调用方的已注册命令。`harnessHub.sessionsView.focus` 由 VS Code 为视图生成。`openCustomDocument` 和 `resolveCustomEditor` 是宿主调用的编辑器回调。判断这类入口时，还要查看清单和注册接口。
- `src/mcp/hubMcpServer.js` 是独立的 stdio 进程。它将工具请求交给项目、Studio、原生 provider 或 Live Room。`src/daemon/liveRoomDaemon.js` 在另一进程处理房间通信。`src/core/sideChatTransport.js` 把定向聊天请求交给对应窗口。
- `scripts/package-vsix.js` 供离线构建及本地部署使用；Marketplace 工作流使用 `@vscode/vsce` 打包和发布。卸载钩子由 `package.json` 指向 `src/uninstall.js`。这几个入口都可能没有来自扩展主进程的普通函数调用。

## 修改后怎样验证

运行 `node test/hub.test.js` 做全量回归。窗口状态重点看 `test/sessions/windowSessionStores.test.js` 和 `test/sessions/sessionFocus.test.js`；项目移动、损坏登记和交接记录看 `test/projects/projectFolderSync.test.js`、`test/projects/projectNesting.test.js`、`test/projects/projectDeletionAndRecovery.test.js`；跨进程制品编辑看 `test/projects/studioOwnership.test.js`。发布 CI 另用真实 VS Code 测试打开会话与显式查看合并历史。

`extension.js` 把 `context.globalStorageUri.fsPath` 传给 `windowSessionStores.js`。已读、精读和审查各有自己的 JSON 文件。第一次写入从旧 Memento 取出该功能的键，每次修改都在文件锁中重读、合并、原子替换。两个窗口同时标记已读时按会话取较晚时间，保留最近 400 项。清理专用会话时对照原 ID，避免清除另一个窗口刚登记的新会话。没有本地存储目录时才退回 Memento；该后备路径没有跨进程文件锁。读取失败可回看旧值，写入遇到损坏文件则报错并保留原件。

## 其余源码按调用链定位

下表的文件名均位于仓库内。功能的逐项操作、证据和仍待上机的项目见[功能验证](feature-verification.md)。并发任务的资源所有者、锁粒度与退出行为见[进程与并发](process-lifecycle.md)。

| 从哪里开始 | 下游模块及负责的数据 |
| --- | --- |
| `src/extension.js` | 组合各个服务，注册视图和命令。服务目录中的 `workspaceBridge.js` 连接 VS Code 工作区、原生侧栏、终端和配置；`hudAndSearch.js` 处理命令面板与搜索。需要复用同一专用聊天的精读/代码审查用 `dedicatedChatSessions.js` 与上述 profile 存储配合。 |
| Agent Sessions | `agentSessionsSidebarTemplate.js` 生成容器，`media/agentSessionsWebview.js` 和 `agentSessionsSidebar.css` 负责浏览器中的树、菜单、拖放和选中反馈。消息由 `src/services/agentSessionsSidebar.js` 处理。它从注册表获取已归一化的数据，根据当前工作区和全局项目归属生成快照。 |
| Nexus | `nexusDashboardTemplate.js`、`media/nexusDashboard.js` 及同名 CSS 显示项目、看板和简报。`nexusDashboardPanel.js` 处理命令并发送快照。`newsFeed.js` 拉取、筛选与缓存新闻；`tokenTelemetry.js` 统计用量；`sessionMonitor.js` 整理会话活动摘要。 |
| 侧聊拖放与焦点感知 | 三个宿主各有视图注册。`sideChatDropzoneProvider.js` 监听当前宿主显隐及原生焦点变化，`sideDropzoneTemplate.js`、`media/sideDropzone.js` 与同名 CSS 平时保持 0 透明度待命，拖入文件时展开投递层并按松手顺序转发附件。 |
| 原生数据源 | `baseProvider.js` 定义公共操作；`antigravityProvider.js`、`codexProvider.js`、`claudeProvider.js` 实现本机各宿主的数据读取和导航。`harnessProviderRegistry.js` 建立实例、传递数据根目录并按宿主分派。`sessionRecords.js` 统一记录和时间格式；`sqlite.js` 封装原生数据库访问。 |
| 原生历史与 Hub 分组 | `nativePublicHistory.js` 核对来源路径，解析三家公开记录和附件，排除内部消息。`sessionGroups.js` 存成员，`sessionGroupProjection.js` 汇总展示，`sessionGroupController.js` 响应显式合并及查看历史。`mergedSessionHistory.js` 提供只读分页，`mergedHistoryImages.js` 处理内嵌图片，`htmlEscaping.js` 转义展示文本。`sessionTrash.js` 处理回收记录。 |
| 项目及物料 | `workspacePaths.js` 规范路径、辨别独立工作区并连接系统回收站。`sessionFiles.js` 从会话引用生成文件条目；`fileTreeSync.js` 处理文件树、重定位、移动及拖入。`projectFolderStore.js` 登记目录身份，`projectMemory.js` 协调跨窗口项目归属、物料和共享记忆。`fileStore.js` 提供文件锁和原子写；`fileChangeCache.js` 提供文件状态令牌、增量 JSONL 读取和事件合并。 |
| 自动多模型工作流与智能编队 | `collaborationCharter.js` 按任务类型匹配理想编队阵型、持久化项目角色契约与跨项目预设，并跟踪各绑定会话的职责变更版本。`workflowActions.js` 核对本地工作区、人工授权与角色召唤投递。`projectWorkflow.js` 控制沙箱执行顺序和检查点，`workflowCli.js` 处理三个厂商的命令参数和终态回执。每次写入由 `taskBoard.js` 在锁内对比整张看板的版本。待验收的结果只在本机流程内可见。 |
| 派任务与交接 | `taskBoard.js` 保存任务图，验证依赖并在锁内认领派发资格。`nexusDashboardPanel.js` 锁外调用原生提供方，再用票据提交结果。`handoffRouting.js` 选择已有任务/会话并预留交接，`sideChatTransport.js` 识别负责该工作区的窗口，`codexHandoff.js` 连接 Codex app-server。`windowSessionStores.js` 暂存当前窗口重载后待执行的独立工作区动作。 |
| 项目审查与外部命令 | `gitWorkspace.js` 读取项目和路径范围内的 Git 状态及变更；`cliProcesses.js` 封装进程执行和存活检查，`windowsCliLaunch.js` 处理 Windows 启动参数。CLI 回执、进程退出、用户取消和模型完成是不同事件；派发结果未知时保留待核实状态。 |
| MCP、房间与预览 | `mcpSync.js` 协调宿主 MCP/规则配置，`hubMcpServer.js` 提供 stdio 工具。`liveRoomDaemon.js` 管理房间参与者、协作事件及共享预览。`htmlBrowserEditor.js` 借助 `htmlPreviewServer.js` 在本机预览 HTML；房间共享使用守护进程的预览端口。 |
| 安装、主题与发布 | `Install-Workbench.command`、`install.sh`、`install.ps1` 为各平台入口；`scripts/deploy.js` 协调本地部署。`glassImports.js` 整理样式引用，`themes/` 提供宿主 CSS、明暗主题和预设。`scripts/package-vsix.js` 供本地打包，`.github/workflows/publish-marketplace.yml` 负责发布验证和商店投递。`src/uninstall.js` 是卸载钩子。 |

## 静态审查能确认什么

从清单中的命令、视图、编辑器和卸载钩子，Webview 消息的发送与接收，以及 MCP 的工具目录查起，再追到具体读取、写入和外部调用。仓库保留了旧命令别名；模板加载的浏览器脚本、系统执行的 JXA、原生提供方覆写的方法，以及商店/脚本启动的程序都可能没有普通 JavaScript 调用点。判断是否能删除代码时，需核对这些入口及其兼容调用。

`test/platform/featureContracts.test.js` 对照清单、路由和功能文档，并在隔离数据上调用 MCP 工具。源码检查可以发现不存在的目标、发送方和处理方错位；真实编辑器布局、原生辅助功能权限、不同版本聊天窗口的消息可见性和线上商店回执，需要各自环境的行为证据。运行结果与模拟边界按功能登记；不能由文件可达或一个通过的测试推定所有分支已经执行。

本次对 2.1.0 候选版的 64 个生产、界面和打包 JavaScript 文件逐文件解析，共 42,234 行、2,640 个函数和 234 条本地静态加载边；未发现静态循环依赖。4 份 CSS 的语法树可解析。连同测试在内的 94 个 JavaScript 文件通过语法检查。未使用变量规则留下三个已核实的命中：JXA 的系统入口 `run`，以及在返回对象前显式剔除的新闻评分和房间邀请码字段。

## GitHub CodeQL 基线逐项分流

以下编号取自 `main@25b0eaa3225a5e5a060b9502a57d8c259733c26e` 的 73 条开放告警。编号标识同一次基线中的具体位置，旧文件名按当时提交。表中“已测”仅指相应本地行为；新 SHA 的 GitHub CodeQL 扫描可在仓库 Security → Code scanning 对照。下表保留未覆盖的竞态及其后果，不能以告警数量代替发布验收。

### 文件竞争（`js/file-system-race`，25 处）

| 编号 | 真实调用及文件 | 影响与验证边界 |
| --- | --- | --- |
| 22、23 | `scripts/deploy.js` 卸载/安装合并用户 settings，生产写入 | 两个部署进程共用文件锁。写入前核对配置原文；目标原先不存在时独占发布。测试在临时配置中让编辑器先创建或先保存，确认部署拒写且保留原文。未参与锁的 IDE 仍可能在最终校验与替换的极短间隔保存，主流平台没有统一的文件内容比较交换接口。 |
| 24、25、26 | 原 `cache.js`：文件头、尾与追加的 JSONL，生产只读 | 轮换日志后新旧尺寸和内容可能不同，使一轮统计漏项或过期；无用户数据写入。需分别覆盖截断、重命名替换和持续追加。 |
| 27、29 | 原 `git.js`：解释工作区的 `.git` 文件，生产只读 | worktree 移动可使一次仓库根目录判定过时。该判定供后续功能使用；需要验证搬移后重新定位。 |
| 28 | `htmlPreviewServer.js`：向浏览器提供用户打开的 HTML，生产读取并对外响应 | 授权范围和实际打开文件的身份都要验证；更换路径后的读取不能依赖第一次 realpath 结果。该项需路径变化时的独立 HTTP 行为测试。 |
| 30、32 | 原 `git.js`：读取变更文件及未跟踪文件做差异预览，生产只读 | 文件被替换后大小、文本性和范围判断可能失效；即使没有磁盘写入，也应限制发送给评审的内容、大小及所属项目。 |
| 31 | `fileTreeSync.js`：用户在项目中新建文件或目录，生产写入 | 新建文件用独占创建，文件夹使用非递归创建最后一层。两个真实进程新建同名文件，只允许一方成功，内容以该创建者为准；父路径可由外部进程更名的情形需单独验证。 |
| 33 | `mcpSync.js`：从现有规则初始化共享 AGENTS.md，生产写入 | 先完整写入同目录临时文件，再以排他方式发布名字；已有文件不会被种子覆盖。测试在发布前落盘普通用户规则并核对其内容。底层文件系统不支持硬链接时会报错。 |
| 34、35 | 原 `types.js` 的文件锁与 `liveRoomDaemon.js` 的启动租约，生产删除租约/取得所有权 | 需要核实持有者、过期恢复与另一进程刚完成接管的顺序。独立进程的陈旧锁恢复和冷启动用例位于 `processLifecycle.test.js`。 |
| 36、38 | `extension.js` 检查 Electron 主程序内容与 Vibrancy 标记，生产只读 | 编辑器升级会替换主程序，读取结果可陈旧。实际补丁是另一个写入口，不能由这两处读取成功推定补丁安全。 |
| 37 | `extension.js` 用 `r+` 打开后关闭检查权限，生产权限探测 | 探测本身不改内容；以后执行补丁时仍需处理文件或权限已变的情况。 |
| 39 | `antigravityProvider.js`：桌面端不可用时修改原生 pbtxt 的名称、置顶、归档，生产写入 | Hub 进程在锁内重读、合并，写前核对原文。两个进程同时改名称和置顶后两字段都存在；外部在提交前保存时已测拒写。原生应用不承诺参与 Hub 锁，最终校验至替换仍有平台边界。 |
| 40、41、42、43 | `codexProvider.js`：读取原生扩展宿主日志及 Codex 日志（整文件或尾段），生产只读 | 日志轮换时可能读到过时焦点；其结果能影响界面导航，仍应核对窗口和会话身份，保留真实宿主轮换场景。 |
| 44、45、46 | `projectDeletionAndRecovery.test.js`、`sessionGroups.test.js`、`hub.test.js` 在临时目录写坏档案、修复登记或模拟人手编辑 | 这些是测试夹具的刻意写入，仅能说明对应临时数据处理路径；不能由此判定生产路径已经关闭。 |

### 哈希标识、文本过滤及质量告警

| 规则及编号 | 输入、用途与判断 |
| --- | --- |
| `js/weak-cryptographic-algorithm`，2 条，13、14 | HTML 预览用加盐摘要生成内部挂载标识，还需单独验证文件访问边界。项目目录用路径摘要后 8 位十六进制和可读名称定位长期记忆/任务/物料；短摘要碰撞以及大小写敏感卷上路径被折叠，可能让多个项目共用一个桶。改动需保留原桶、核对 canonicalRoot 并验证旧版迁移，不能统一替换摘要导致原资料不可见。 |
| `js/bad-tag-filter`，2 条，15、16；`js/incomplete-multi-character-sanitization`，4 条，18–21 | 15/16 为新闻摘要/精读正文抽取；19 为 RSS 链接文字提取。18 为本地物料首段，20 为置顶笔记抽取，21 为会话活动摘要。这些正则输出仍是外部或用户文本。显示时应使用 textContent 或上下文转义，打开链接需另验协议；写入 Markdown/模型上下文也可能保留意外文本。各目的端应分别验证，畸形标记、超长输入和外部源未来格式仍是边界。 |
| `js/incomplete-sanitization`，1 条，17 | 原 `process.js` 的 Windows shell 参数转义属于命令边界，和前述文字摘要分开。验证应覆盖实际 Windows 命令启动，不能用纯文本显示测试代替。 |
| `js/trivial-conditional`，2 条，63、64 | Git 向上查找循环条件、Codex 原生线程恢复时对已有 ID 再判定，均为生产分支。删冗余条件应保持查找深度和线程身份验证。 |
| `js/comparison-between-incompatible-types`，1 条，65 | 测试内复制的 Antigravity 扩展命令对象与可选属性判定；应核对覆盖到的 mock 分支，不能推及真实宿主参数。 |
| `js/unused-local-variable`，7 条，66–72 | 66 是 macOS 系统执行 JXA 的 `run` 回调。67–69 为 Git 和两个 provider 的导入；70–72 为测试解构或局部变量，删除时须保留写入重载信号的副作用。 |
| `js/useless-assignment-to-local`，1 条，73 | 侧栏 Git 差异审查给结果设置初值，后续各执行路径覆盖该值；审查预填/复制/已提交反馈是否准确是单独的行为检查。 |
| 网络与本地文件交界，55–59 | 55 是定向交接用回环窗口服务；58 是其临时登记测试客户端。56/57 是 Live Room 的 HTTP 客户端：已绑定的远程房间需支持用户显式共享，守护进程管理凭据要求回环地址。59 是磁盘原子写工具，经 HTTP 引入的数据须在具体工具入口核对项目归属与写入授权。 |

其余基线组为 Webview HTML/导航/消息来源（4–12、47、60–62）、Windows 命令执行（2、3、53、54）、临时文件（52），以及 Live Room 服务端错误与字典写入（1、48–51）。Live Room 专项测试通过普通名称验证持久化后各字典仍安全、服务端磁盘错误只返回固定提示。各组是否仍触发须以对应提交的远端扫描为准。

### 旧项目存储的归属核验与恢复

项目记忆、任务和 Studio 制品的内部记录位于本机的 `~/.multi-harness-hub/project-memory/`。新目录使用实际路径拼写和完整 SHA-256。旧短哈希目录的记忆头或制品元数据能一致指向同一项目时，Hub 继续使用原目录。仓库登记、项目名和短哈希相同本身都不足以判定归属。

出现 **Previous Hub files may belong to…** 提示时，可点 **Reveal Previous Folder** 查看旧目录。当前项目新生成的 `SHARED_MEMORY.md` 也会列出待核验位置。只有 `ledger.json` 或 `tasks.json` 的早期目录可能没有任何根路径。请先备份提示里列出的两个目录，再对照原始会话、任务 ID、制品的 `projectPath` 和原项目记录。确认归属后，关闭使用该项目的编辑器和 MCP 服务，把核实的资料复制到提示中的当前目录，保留旧副本。若目标已存在同名文件，记忆保留双方置顶段，台账和任务按 ID 对照合并，制品同时核对 JSON 元数据与导出的文档；一个旧桶含多个项目时按记录分别恢复。

### PR #5 的复扫结论

GitHub 对 PR 提交 `1a70829` 的合并快照 `24e8fbd` 完成扫描。SARIF 记录 11 条，上一轮为 13 条。下列编号对应仓库告警，端到端证据与本地补丁的时间分别注明。[扫描运行](https://github.com/La5zY/multi-harness-hub/actions/runs/48590279768)

| 告警 | 复核结果 |
| --- | --- |
| #82 | Live Room 在新建和重载时恢复无原型字典，只写自身数据属性。该版本已在修改任何房间状态前校验整批制品 ID；后续补丁为创建/加入房间的显式成员 ID 使用相同的字符串校验。省略成员 ID 时沿用自动生成。普通回环测试确认错误批次和成员 ID 返回 400，内存、持久化文件均不变。 |
| #76、#56、#57 | #76 的网络数据用于登记房间，文件名固定；损坏登记在锁内拒写。#56 的服务地址来自使用者加入的项目房间，管理凭据限本机回环。#57 的共享操作确实会发送该项目的制品、共享记忆及任务；接收者为所选房间成员。 |
| #79 | 完整 SHA-256 为新项目选桶，短 SHA-1 只用于查找历史目录。归属标记或旧记忆、制品中一致的根路径可确认旧桶；缺证或冲突资料保留在原地。短摘要单独不足以授权读取另一项目。 |
| #3、#54、#77、#78、#83、#84 | 两条生产记录指向轮次导航启动系统助手；四条来自 Linux 测试夹具的两次 shell 调用。Linux 命令模板固定，助手路径和按键经位置参数传入，测试验证含标点路径及焦点变化。助手可执行文件仍依赖本机安装环境的可信性；此次 Linux 夹具不能替代其他平台的原生 UI 验收。 |

### 协作数据越过文件和网络边界时

`main@c804577` 的 CodeQL 分析 2366972524 标记了以下数据流。本表记录功能需要发送或落盘的内容，以及拒绝条件。后续提交是否仍触发规则，以新提交上的扫描为准。

| 编号 | 允许的来源、目的地和拒绝条件 |
| --- | --- |
| #55、#58 | Side Chat 从当前用户私有窗口目录读取不超过 16 KiB 的普通租约文件。校验所有者、权限、链接数、读取时的文件身份、正整数 PID、TCP 端口和 256 位密钥，再向固定的 127.0.0.1 地址发送加密请求。接收窗口重新核对项目，响应必须通过认证并匹配请求编号。#58 的负向测试使用服务实际监听的端口发送未认证请求，断言返回 400；另校验真实磁盘租约权限及跨进程注册发现。 |
| #56、#76 | Live Room 将参与者显式加入的 HTTP(S) 地址用于该项目的房间请求。守护进程管理凭据仅能发往本机回环；房间凭据需与邀请及登记匹配。绑定回复只写入本地固定的活动房间登记。读写时核对文件所有者与物理身份；损坏或多重链接的登记拒写，用户拥有的旧宽权限文件可在锁中通过已核对的描述符收紧。最终请求 JSON 上限为 6 × 1024² 个 UTF-16 单元（含转义和字段名），响应上限为 8 MiB。LAN 上的明文 HTTP 邀请仍依赖对网络和参与者的信任。 |
| #57 | 显式共享制品会一并发送该项目的共享记忆和任务。传输前核对项目桶内实际打开的文件及体积；目录外链接、重复硬链接或不一致的制品记录会中止此次共享。独立保存的外部文件不会随工作区引用自动发送。 |
| #82 | 房间成员、制品及端口在内存使用 Map；重启将旧 JSON 对象恢复为 Map，只在持久化或返回房间对象时转换回原协议格式。输入 ID 经过非空字符串及长度校验。加入房间不能借用已有主持人 ID 改写其成员记录。HTTP 测试逐项检测状态不变、正常成员重连与共享行为。 |

这些验证没有停用规则，也未把测试文件从分析中排除。私有文件的 UID 和模式位检查限 POSIX；Windows 的本地访问控制由用户目录 ACL 提供，跨平台均检查文件身份、链接数与传输范围。
