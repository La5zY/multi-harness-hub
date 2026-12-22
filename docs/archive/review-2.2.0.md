# Multi-Harness Hub 2.2.0 合并会话与记忆复核

本轮以 `ca8ef18` 为基线，在 macOS 上验证。自动化使用临时目录和合成记录，未合并用户的真实会话。

## 操作与撤销

1. 在 **Agent Sessions** 把 A 拖到 B 的标题行，之后点 B 继续使用 B 的原生对话。跨项目拖放或把整个组并入另一组时，核对弹窗中的目标和来源，再选择 **Merge**。拖到项目标题仍是移动归属。
2. 点 **Memory · N** 打开合并记忆。按项目、会话或关键词筛选，展开引文确认出处。合并组里可以保留笔记、编辑要点、置顶、隐藏及恢复条目。冲突项由用户选择。**History** 单独打开按时间排列的历史。
3. **Refresh** 读取新消息。**Copy group context** 复制整个组整理后的内容，搜索和筛选不限制复制范围。隐藏条目和已被排除的选项不会复制。复制给其他人或模型前，请自行核对敏感信息。
4. 在来源旁移除单个成员，或选择 **Dissolve group** 恢复各会话入口。移除部分成员会让人工编辑留在组内。解散含笔记或改写的组时，先确认并保存本地备份。备份失败则保留分组。

![三个合成会话的记忆面板，含冲突选项、置顶任务和多来源引文](assets/merged-memory.png)

## 复核中的关键问题

| 检查点 | 处理与回归 |
| --- | --- |
| 短侧栏的最后一行被“独立项目”入口挡住 | 复现了松手后误建项目。会话拖动时把入口放到顶部，在短窗口重测最后一行，并核对项目和文件拖放仍走原入口。 |
| 同名会话、相同 ID 和手动项目归属 | 用提供方与原生 ID 共同标识会话。核对 Hub 的项目标识与路径，确认后再次核对原生归属和文件。外部拖放数据不能直接指定组员或日志路径。 |
| 分组让项目呼吸灯串到别处 | 合并行汇总成员的运行状态，项目灯保留各自原生归属。来源项目保留链接，打开记忆不抢占用户选中的会话。 |
| 已打开的记忆过期 | 另一窗口更改分组后关闭旧面板。保存时在文件锁内比对状态，复制前核对来源文件的身份、时间和大小。发现变化后要求刷新。 |
| 同一条信息来自不同项目，或后来出现新的冲突选项 | 去重时保留引用，助手提议不能自行升级成用户决策。选项集合变化后重新判断，旧选择不自动覆盖新选项。 |

## 全仓精简复核

文件与责任分工见[代码关系和测试目录索引](code-map.md)。本次合并了附件投递的模拟宿主、临时 Git 仓库的初始化、重复的脚本检查和发布流水线的二次全量测试。发布仍通过 `vscode:prepublish` 运行 `npm test`，缺失该配置会阻止构建。对照原工作流，macOS 和 Windows 的 36 个定向测试文件均保留。

| 复现问题 | 修复及复测 |
| --- | --- |
| Codex 的最近列表与接力入口过滤条件不同 | 用临时 SQLite 还原普通字符串和多种 JSON 格式的内部线程。限制返回两条时，旧列表显示两个子任务。统一过滤后只显示两条正常会话。旧索引也在同一用例中分别验证回退可用、主库接管后不再复活旧记录。 |
| 隐藏状态重新挂载侧栏后仍有轮询，旧视图回调可能干扰新视图 | 三处释放逻辑合并，每次挂载独立持有监听器。隔离测试覆盖旧事件延迟到达、视图销毁和再次显示。 |
| 单文件会话也会读取整个同级目录 | 对照 `e80086a`，两版在相同测试目录下分别处理 100 条指向单个文件的合成会话。预热后取 7 次中位数，`enrichHubDataWithGit` 从 88.41 ms 降至 0.61 ms，目录读取从 1,200 次降至 0 次。结果只反映这一步。文件夹和多个文件仍构建树。 |

## 12 月 13 日交叉回归

| 操作 | 复核结果 | 回归入口 |
| --- | --- | --- |
| 从项目里选择文件、拖到会话、再关联外部文件 | 保留原路径。选择会话时不会扫描两个项目的共同上级，明确的目录拖放仍支持移动或复制。 | `test/hub.test.js`、`test/ui/projectSidebar.ui.test.js` |
| 项目与目录同名、子项目位于物料目录内、切换会话筛选再折叠刷新 | Files 直接列出实际内容，按路径排除上方已展示的子项目，保留物料层级和其他同名文件夹。 | `test/ui/projectSidebar.ui.test.js` |
| 项目名称与关联目录分别改名 | 项目菜单、双击及 F2 只进入项目名编辑。磁盘改名在 Files 菜单，先核对项目和新旧路径，取消或确认时目录已被替换则停止。 | `test/ui/projectSidebar.ui.test.js`、`test/projects/projectDeletionAndRecovery.test.js` |
| 导入 70 个文件后保存第 71 个，移除子目录后单独加回一个子项 | 新文件可见，未加回的同级文件仍排除。目录内的 Git 修改纳入会话与树的计数。自动预览最多扫描 220 项，超过上限提示打开原目录。 | `test/projects/projectFolderSync.test.js`、`test/hub.test.js` |
| 两位成员交错分享文档、派单与同步 | 单件分享不清空任务或记忆。旧版号无法覆盖新制品或整板，写盘失败不发布新状态。 | `test/platform/featureContracts.test.js`、`test/platform/processLifecycle.test.js` |
| Studio 同名创建、人工改动、元数据提交失败 | 冲突时拒绝覆盖。可捕获的提交失败会先核验版本再撤销本次输出。突然断电或强制终止仍可能需要人工核对文件。 | `test/projects/studioOwnership.test.js` |
| 两个窗口批准或派发同一任务 | 卡片内容、任务目标或派发编号不一致时拒绝旧操作。未知回执保留到明确核对。 | `test/platform/featureContracts.test.js` |
| 选择或拖入多个附件时切换线程 | 识别到变化或无法确认目标时停止后续投递，单独核对原生首页。 | `test/attachments/attachmentBridge.test.js`、`test/attachments/attachmentDragState.test.js` |
| Codex 撤回后新增相同文字的轮次 | 依据原生身份过滤已撤回记录，继续读取新消息。若冷启动时旧记录完全缺失 ID 和时间、同位置同文已经被替换，无法可靠区分。 | `test/navigation/liveTurnOutline.test.js` |
| 合并历史混入其他会话、归档后刷新、编辑冲突项再复制 | 公开记录和图片使用同一过滤规则。刷新按原生 ID 重新找路径。编辑后的独立需求保留在复制结果中。 | `test/history/mergedSessionHistory.test.js`、`test/history/sessionGroupController.test.js`、`test/history/mergedMemoryFusion.test.js` |

旧版保存的文件名单没有标记最初是否来自整目录。升级不猜测或扩大这些关联。需要持续跟踪时，使用 **Link Files / Folders to Session…** 再关联一次目录。

### 发布前再检查

| 交叉操作 | 结果 | 覆盖位置 |
| --- | --- | --- |
| 其他窗口关联文件，原生日志不变，文件监听通知丢失 | 空闲轮询和三家快照都能发现变更。日志暂时缺失时保留手动关联，不同用户目录的同名会话互不影响。 | `test/projects/projectFolderSync.test.js` |
| 目录改名后继续操作旧菜单 | 选中项跟随新路径，已登记的独立项目不能通过普通文件菜单移入废纸篓。 | `test/projects/projectDeletionAndRecovery.test.js`、`test/ui/projectSidebar.ui.test.js` |
| 侧聊隐藏、重挂载，旧的拖放回调迟到 | 旧回调不能投递或释放新视图的监听器。重新显示时需要重新核对目标。 | `test/attachments/attachmentDragState.test.js` |
| 其他窗口改变分组后继续聊天或解散分组 | 重新核对目标和分组版本，旧页面不能跳到另一条会话或归档过期记忆。 | `test/history/mergedMemory.test.js`、`test/history/sessionGroupController.test.js` |
| 三家升级及重注册 MCP 服务 | 无效的 JSON 结构、未闭合的多行内容、无法安全合并的环境变量保留原文件。说明文字内的示例不参与同步，其他配置可独立更新。 | `test/platform/featureContracts.test.js` |
| Studio 提交中断后重试，或临时写入时出现同名同内容的替换件 | 核对备份和当前文件身份。Windows 以卷号和文件编号跟踪本次恢复，继续核对大小和摘要。编辑器换入另一份文件时拒绝覆盖。 | `test/projects/studioOwnership.test.js` |
| 拖动取消后立刻开始下一批，文件类型比系统拖放板版本晚到 | 在新一轮拖动开始时短暂复查文件类型，同一批只触发一次预热。始终由实际收到放置的窗口投递文件。 | `test/attachments/finderDropController.test.js`、`test/ui/finderAttachment.ui.test.js` |

对比整理前的本机候选版，主要精简了 MCP 配置读写、侧栏菜单和附件监听器。两个独立 Webview 各自保留消息来源检查。测试脚本和文档由 `.vscodeignore` 排除，不占安装包空间。

macOS 隔离环境下，`npm test` 的 65 组主测试通过，内含 353 个分项，跳过 0 项。另验证项目侧栏、合并记忆、轮次栏、合并历史编辑器、Explorer 外观、工作台附件协议和虚拟显示器拖放。普通与快速拖动各有 5 个合成文件抵达测试命令接收器，取消时为 0。没有向三家已登录账号上传。

使用 `@vscode/vsce@4.1.1` 打包，90 个条目中的 84 份源码、资源与主题逐字节匹配。全新安装、从正式版 2.1.1 升级和同版本覆盖均使用独立 VS Code 配置。跨平台检查与 CodeQL 结果见 [GitHub Actions](https://github.com/La5zY/multi-harness-hub/actions)，正式包校验值见 [GitHub Release](https://github.com/La5zY/multi-harness-hub/releases/tag/v2.2.0)。

## 首轮复核记录与边界（下列数据早于本次整改）

- `node test/hub.test.js` 通过 65 项主测试和 323 个子测试，子测试未跳过。覆盖分组存储、损坏数据、并发编辑、焦点与运行状态，以及三种原生格式的合成记录。
- `test/ui/projectSidebar.ui.test.js` 用 Chromium 测试拖放。另在真实 VS Code 隔离窗口用鼠标自动化将两条合成 Codex 会话拖成一组，核对只剩一个会话入口并出现 **Memory · 2**。用 `test/ui/mergedHistoryEditor.ui.test.js` 和 `test/ui/mergedMemory.ui.test.js` 验证历史、记忆面板和编辑操作。没有使用三家登录账号做端到端联调。
- 轮次栏、Explorer 外观、附件投递协议与虚拟显示器拖放回归通过。附件接收端使用测试输入框，不能据此判断每个原生插件的实际上传结果。
- 清理重复说明前，本地 CodeQL 安全与质量套件覆盖 125 个 JavaScript 文件和 3 个 Actions 文件，201 条规则零发现。另检查 77 个非测试脚本中的 263 条本地静态依赖，未发现无法解析的引用或循环依赖。动态调用、平台差异与未覆盖的执行路径仍需独立验证。
- `test/ui/installedExtension.ui.test.js` 在独立 VS Code 配置中分别验证全新安装和从 2.1.1 升级。检查自动激活、命令和设置注册、侧栏及用户文件保留。本次未运行 Windows、Linux 托管流水线。
- 去掉重复的英文说明后，本机安装包含 90 个文件，其中 84 个运行代码、媒体及主题文件与工作区逐字节一致。重新打包可能因时间戳变化产生不同的哈希。

## 存储与读取范围

分组关系、管理选项和人工编辑保存在 `~/.multi-harness-hub/session-groups.json`，解散备份位于同目录的 `merged-memory-archive/`。单会话不另建结构化记忆库。分组不改写原生会话、物料目录或项目共享记忆。没有新增常驻服务，也不会自动发送到模型。

打开或刷新时按本地规则提取可读的用户与助手文本。最多处理前 64 个来源，每个最多读取 4 MiB，全组合计最多 32 MiB。长历史抽取首尾片段，最多生成 192 条摘录，每条展示至多 420 个字符。面板提示读取不完整的来源。规则可识别部分明确的配置、开关冲突和常见敏感字段，不能保证发现所有语义矛盾或秘密。需要完整上下文时请查看原生历史。
