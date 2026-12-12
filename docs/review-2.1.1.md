# Multi-Harness Hub 2.1.1 候选版复核

2026-12-12 · 基线 `main@c804577` / `v2.1.0` · [PR #9](https://github.com/La5zY/multi-harness-hub/pull/9)

## 需要优先核对的用户数据

| 优先级 | 独立复现的现象 | 处理方式和验证入口 |
| --- | --- | --- |
| 高 | 工作区 A 上选中无目录项目 B，点击任务状态会修改 A 的任务。MCP 还会把同名有目录项目、大小写不同的项目写入 B 的记忆 | 看板、任务和记忆沿用所选项目身份。拒绝首帧前、用户已切走和项目不匹配的任务操作。无目录项目允许管理自己的任务，派发须有可用目录。见 `nexusProjectIsolation.test.js`、`projectMemoryIsolation.test.js` |
| 高 | 匿名项目和显式命名的 workspace 认领同一旧目录。使用展示名 Workspace Project 反查时还会混入具名项目任务 | 旧目录先核验所有者。台账、任务、制品统一按原始路径或名称读取。对归属不明的旧目录保留原状。见 `projectBucketOwnership.test.js`、`projectMemoryIsolation.test.js` |
| 高 | 同名文档在一次导入后只剩后一份，缺失内容会落成空文件。混合拖放会跳过没有磁盘路径的项 | 三个界面共用 `media/fileDragAndDrop.js`。浏览器同步捕获句柄，按顶层来源分组。磁盘排他创建并逐项报告失败。见 `dropImport.test.js`、`attachmentDropPayload.test.js`、`projectSidebar.ui.test.js` |
| 高 | Git 雷达拒绝新文件样本后，生成摘要时又按路径读取 | 同一份已核验的样本用于行数与摘要，拒绝时两者都放弃。见 `fileSnapshotRegression.test.js` |
| 高 | Live Room 探测到进程身份冲突时启动第二个进程。跨窗口派发恰逢前台窗口续租时会改投后台窗口 | 身份冲突时停止启动。只在派发前重读一次变化的登记，仍有冲突就停止。见 `featureContracts.test.js`、`sideChatTransport.test.js`、`processLifecycle.test.js` |
| 高 | Codex 的上一轮终态能提前结束本轮等待。命令已发出后断连可能再次向终端发送 | 同时核对线程和轮次。忽略可重试通知。已派发或回执不确定时禁止自动补发。见 `codexDispatchLifecycle.test.js`、`codexHandoff.test.js` |
| 中 | 后台任务或迟到的精读回复将用户切回旧线程。键盘步进结束后失焦没有中止视口复查 | 后台任务不导航。前台刷新前核对新的导航和原生焦点。分开处理单批按键和整次跳转取消。见 `codexDispatchLifecycle.test.js`、`codexRailJump.test.js` |
| 中 | 合并会话目标超出列表时，点击可见来源后高亮消失。原生焦点可能跨窗口复用。三家各加载 200 条时始终有 200 条无法标为已读 | 高亮按点击行投影，续聊按目标线程，活动灯按运行状态。手动选择使用工作区内的窗口槽位，原生焦点仅在本次启动的窗口中复用。已读保留上限从 400 增至 1200。见 `sessionFocus.test.js`、`windowSessionStores.test.js` |
| 中 | 置顶 Markdown 中的注释示例会截断后文。Windows 并发打开共享记忆时可能短暂拒绝原子替换 | 区分手写正文、代码围栏和自动段落。遇到临时占用时只重试最终改名，需要核对原文的操作每次重查。见 `projectMemoryIsolation.test.js`、`fileSnapshotRegression.test.js`、`processLifecycle.test.js` |

## 对照 2.1.0 的扫描记录

GitHub 主分支分析 2366972524 共 43 项，25 条高危、14 条中危、4 条质量提示。PR #5 的 11 项为 #3、#54、#56、#57、#76、#77、#78、#79、#82、#83、#84，均在下表内。风险等级来自扫描器。表中的测试验证具体行为，分支全量扫描结果另见 [Actions](https://github.com/La5zY/multi-harness-hub/actions/workflows/codeql-review.yml)。

| 告警 | 处理和复测重点 |
| --- | --- |
| #89、#90 | Git 差异与行数。拒绝替换、目录重定向和超出大小限制的样本，覆盖扫描到打开及打开到读完的变化 |
| #40、#41、#42、#43 | 对同一描述符取日志大小及内容。验证宿主 PID 换代、同长度替换、轮换和历史尾部截断 |
| #85、#86、#87、#88 | 会话首尾与 worktree 指针。处理短读，拒绝过期的仓库归属 |
| #36、#37、#38、#45、#46、#91 | 玻璃主题探测及并发编辑用例。检查实际打开的文件，临时夹具验证编辑冲突和失败恢复 |
| #60、#93、#94、#92 | 轮次、Nexus 和会话树拒绝异源消息。项目改名限制在已知字段。使用 VS Code 的 Webview 包装页验证正常消息仍能抵达 |
| #15、#16、#18、#19、#20、#21 | 新闻、RSS、文件和会话摘要按文本处理标签。完整置顶 Markdown 单独识别代码示例。显示时继续按输出位置转义 |
| #3、#54、#77、#78、#83、#84 | 助手使用独立参数或标准输入，覆盖空格及标点。实际导航仍依赖用户本机的原生助手和权限 |
| #79、#82 | 新目录使用完整 SHA-256。旧目录查验归属。房间记录按成员和制品 ID 校验，整批通过才提交 |
| #55、#58、#56、#57、#76 | 校验私有窗口登记、回环目标、请求回执、房间邀请与凭据。限制共享数据的范围与大小，登记写入固定路径。显式分享仍会发送项目记忆与任务 |
| #64、#65、#95、#96 | 清理冗余判断、类型比较、恒真条件，保留系统实际调用的 macOS 入口 |

## 检查范围与边界

- 对 `daa159b` 的 110 个跟踪 JavaScript 文件做语法树解析。69 个非测试文件合计 42,621 行，2,677 个函数节点，246 条文件间静态相对 JavaScript 依赖，未发现未解析的本地模块、静态依赖环或重复的对象字面量键。两个看似未用的变量用于在返回结果里剔除内部评分及邀请令牌，予以保留。动态加载、宿主命令和用户真实操作不能仅凭语法树判定可用。
- [功能清单](feature-verification.md)覆盖 24 个公开命令、面板、设置及 40 个 MCP 工具。历史记录按各自日期读取。[代码关系](code-map.md)和[进程与并发](process-lifecycle.md)列出入口、状态归属和释放条件。
- 本机启用浏览器和 VS Code 包装页后，`npm test` 的 68 组主回归和 284 项子测试通过，未跳过用例。提供 `HUB_TEST_CHROMIUM`、`CHROME_EXECUTABLE`、`HUB_TEST_WEBVIEW_PRE` 和 Playwright Core 后可运行全部浏览器条件测试。另有六个 `*.ui.test.js` 需按[工作流](../.github/workflows/publish-marketplace.yml)单独执行。
- macOS 文件夹从已登记的父目录移到未知位置时，按内置数据卷标识、文件编号和创建时间核对身份。在全新进程中核对项目别名、父子项目会话与共享记忆。无法确认的项目显示 Offline，原始归属保留在本机。
- 真实 Chromium 中测试了放大后圆点的坐标、按下后切换会话、拖动取消、旧回执与重复点击。中文目录和短轮次滚动使用合成数据测试。键盘回退从首轮正向计数，长会话可能耗时。
- 已在 Chromium 投递 PDF、PPTX、DOCX、XLSX、PNG 测试文件并逐份核对字节。macOS 的 `finderAttachment.ui.test.js` 用单独的 AppKit 程序从输入框右侧直接拖入隔离 VS Code。测试绕过左侧边缘，走生产接收面板、暂存函数和命令分发，以模拟输入框和同名命令记录接收的文件及字节。在有桌面的 Mac 上运行 `node test/finderAttachment.ui.test.js`。GitHub 的 Intel Mac 虚拟显示器在指针仍位于拖动源时就取消了 AppKit 合成事件，工作流明确使用 `--virtual-display`。此模式由 AppKit 写入专用拖放板，再由 Chromium 在输入框中央投递文件，检查系统信号、实际命中、命令次数和字节。它不覆盖系统跨进程鼠标轨迹。文件样本只验证传输，不测试文档解析。未操作用户的 Finder 或已登录 Codex 输入框。原生命令接收请求不保证附件已显示。macOS 原生辅助功能也需实机权限。日志轮换可能造成识别问题，但无法据现有证据还原旧截图当时的故障。
- 每次标签或手动发布均对该提交运行 CodeQL。空报告、关键规则缺失、任务失败及任何扫描结果都会阻止两个商店任务。扫描规则保持 `security-and-quality`。本 PR 的绿色检查只说明该提交通过相应检查，公开商店和主分支在正式合入、发版前仍保持原版本。
