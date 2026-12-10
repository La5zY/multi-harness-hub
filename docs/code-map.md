# Multi-Harness Hub 代码关系

## 点一条会话，谁做什么

```mermaid
flowchart LR
    Sidebar["Agent Sessions"] --> Open["SessionsViewProvider.openNativeSession / openSession"]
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
| 用户点了哪一行 | `src/services/sessionsViewProvider.js` 的手动选择状态。Webview 立即反馈，随后接收宿主的选择快照 | Agent Sessions、Nexus、搜索 |
| 哪些会话仍在运行 | `src/providers/` 读取各宿主的活动信号，侧栏按会话显示；`src/core/sessionGroupProjection.js` 汇总已合并条目 | 侧栏的呼吸灯、Nexus 的活动展示 |
| 哪条会话正在右栏打开 | 各 provider 读取本窗口的原生状态，`src/core/sessionFocus.js` 处理检测时间、Home 和切换中的请求 | 轮次栏、焦点相关的聊天命令 |
| 哪些消息能进入轮次或历史 | `src/core/nativePublicHistory.js` 及 Claude、Antigravity 的格式适配；`turnOutline.js` 取轮次，`sessionMonitor.js` 取活动摘要 | 原生轮次栏、Nexus、合并历史阅读器 |
| 已读时间和精读专用会话 ID 放在哪里 | `src/core/windowSessionStores.js` 读写 VS Code 配置文件范围内的 Memento；`createPersistentSessionCoordinator` 串行安排同一宿主的专用任务 | 未读提示、精读、代码审查 |

用户选中、原生焦点、运行中和已读时间可以同时指向不同会话。修改其中一种状态时，先核对触发它的是用户点击、原生回执还是后台采样。尤其要检查较慢请求的回执是否晚于下一次点击。

## 项目、原生记录和写入

| 数据 | 负责模块 | 需要守住的行为 |
| --- | --- | --- |
| 三家原生项目、会话、归档状态 | `src/providers/*Provider.js`、`registry.js` | 原生 ID 必须同时带宿主。删除项目按原生成员确认并复核。屏幕上一个分组行可能代表多条记录。 |
| 项目目录身份、手动归属、别名 | `src/core/projectFolderStore.js` 保存登记，`projectMemory.js` 协调目录移动和断点恢复 | 目录恢复依据磁盘身份；项目嵌套保留子项目和历史归属。 |
| 历史文件路径、附件、Git worktree 归属 | `src/core/fileTreeSync.js`、`git.js` | 文件更名更新路径映射，已消失的 worktree 可以反查主仓库。写操作重新读取持久化登记。 |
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

VS Code 的 Memento 会把一个扩展的状态快照异步写回。窗口接收到对方更新后，Hub 按宿主或会话键读取最新值。两个扩展宿主在互相收到更新前同时写回，仍可能由后写入的快照覆盖前者。需要原子性的项目和制品记录使用磁盘事务。此差异在跨窗口测试和排查未读状态时都要考虑。[VS Code Memento 实现](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/api/common/extHostMemento.ts)

## 此次审查的边界

基线是 `v2.0.20` 的 54 个生产与打包 JavaScript 文件，共 41,455 行。逐文件解析语法树，从宿主、Webview、MCP、守护进程和打包脚本入口追踪静态加载。所有本地模块都有可达入口，未发现静态 CommonJS 依赖环。对状态写入、跨进程读改写、同名命令和无调用候选，进一步核对了生产调用和回归测试。清单的 24 个公开命令都有注册，另有一个旧命令别名。

四份 CSS 通过语法树和层叠顺序审查。涉及本次清理的元素，使用无头 Chromium 在四种主题、三种宿主配色和显隐两种状态下比对计算样式。宿主动态插入的选择器需结合真实界面判断。静态可达只说明模块可以加载，不能证明每个条件分支都实际运行过。
