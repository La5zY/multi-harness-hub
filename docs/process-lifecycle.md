# 进程与并发行为

下表按资源的拥有者组织。一个窗口可以同时显示多个正在运行的会话。会话是否运行、左侧用户选中了哪一行、右侧正在看哪条消息，分别有自己的状态和回归用例。

| 功能 | 谁启动、能否共享 | 并发约束与退出 | 验证入口 |
| --- | --- | --- | --- |
| 侧栏、Nexus、状态栏与轮次目录 | VS Code 扩展宿主进程内的视图、轮询和文件监听。渲染点阵不会为每个点创建进程 | 窗口持有自己的状态；轮次点击按面板与请求编号处理。一个模型的新跳转取消该模型旧跳转。后台活动不会改变左侧选中行 | `sessionFocus.test.js`、`codexActivity.test.js`、`turnRailHost.test.js`、`turnRailInteraction.ui.test.js` |
| 原生 Codex 消息定位 | macOS 辅助功能由按需启动的系统 JXA 读取或操作当前原生聊天；键盘路径按批次运行，Linux 和 Windows 使用各自的系统工具 | 线程未知需要额外的视口身份证据。键盘投递与确认消息进入视口分开处理。切换线程、窗口或编辑器可以取消 | `codexRailJump.test.js`、`codexAccessibilityNavigation.test.js` |
| MCP 工具目录、项目读取、Studio、任务 DAG | 每个 MCP 客户端拥有一个 stdio 服务进程。同个服务复用注册表，工具调用不逐次启动另一个 MCP 服务 | 可并发接收请求；需要一致性的项目记录在各自的文件锁内更新。stdin 关闭时释放适配器资源 | `hub.test.js` 的 MCP 帧与工具用例、`studioOwnership.test.js` |
| 跨窗口定向交接 | 一个 VS Code 窗口注册一个回环 HTTP 服务和一份短租约。MCP 先探测再选择目标窗口 | 开启同一项目多个窗口时使用继承管道及前台信息消歧。每次投递前再查工作区；关窗断开在途连接并取消。已发出的未知结果只回报一次 | `sideChatTransport.test.js`、`handoffFlow.test.js`、`processLifecycle.test.js` |
| Claude 和 Antigravity 连续跳转 | 在本窗口按顺序调用原生命令；逐步比较 SQLite 主库与 WAL 的变更标记，只有变化才重读会话 | 每次发送前和最终返回后复核焦点。换会话、回首页或失焦就停止；超出定位上限保留原位置。两家的回执只确认命令已派发，不能确认目标可见 | `turnRailHost.test.js`、`codexRailJump.test.js` |
| 持久 Codex 交接 | 目标扩展宿主启动官方 `codex app-server`，通过同一子进程完成初始化、创建或恢复线程、提交轮次 | 同一项目和目标模型的提交阶段互斥，收到受理回执后释放预留；实际生成可与其他任务并行。未确认的提交不重发，已受理的生成等待对应完成通知 | `codexHandoff.test.js`、`handoffRouting.test.js` |
| 临时 Codex / Claude 评审 | 每次用户请求启动一个只读 CLI，独立于持久对话。提示通过 stdin 输入 | 同时评审彼此独立；递归旁路请求被拦截。Codex 读取专用临时目录的最终答复，Claude 解析成功结果对象；超时、仅有进度或命令失败返回有界状态。默认期限分别为 110 秒和 75 秒 | `processLifecycle.test.js`、`hub.test.js` 的 `/side` 用例 |
| Claude 精读与适配器 CLI | Claude 按请求启动一次打印模式。Codex/Antigravity 的命令由相应适配器追踪，收到 EOF 后无需继续等待输入 | 子进程结束时移出集合。适配器退出终止自己拥有的子进程；对忽略 TERM 的进程设置 1.2 秒退出宽限。Claude 精读持续排空 stderr，防止管道填满 | `processLifecycle.test.js`、`hub.test.js` 的精读及 stdin EOF 用例 |
| Shell 与长期 CLI 终端 | 用户打开的通用 Shell 由编辑器拥有；Hub 为每次启动的 Harness CLI 保留对应终端实例 | 同模型、同名、同一毫秒启动的终端也能分别回收。一个终端关闭仅移除自己的句柄，其他终端继续 | `processLifecycle.test.js` 的同名终端用例 |
| Windows CLI 与 Linux 原生轮次工具 | 标准 Windows IDE 入口按原生参数启动。自定义批处理走固定模板，不能无损传递的多行参数会显示提示。Linux 步进将工具路径和按键序列作为独立参数传入 | CLI 结束后原来的交互终端仍可用。回归使用带空格和标点的路径，并覆盖进程关闭与工作目录释放 | `windowsCliLaunch.js`、`processLifecycle.test.js`、`codexHandoff.test.js` |
| Git 状态与代码审查 | 面板按仓库复用短期状态缓存。显式审查按选定目录读取一次完整的 Git 状态，再按实际索引和工作区改动决定是否需要 diff | 后台 status 禁用可选索引锁。仅有新增文件时无需运行 staged、unstaged diff 或额外的目录枚举进程。文件名中的方括号等按字面匹配 | `processLifecycle.test.js` 的真实临时 Git 仓库；`hub.test.js` 的 staged、工作树及最近提交用例 |
| HTML 浏览器 | 一个编辑器提供器共享一个按需建立的回环 HTTP 服务，多个文件共享端口，各自有挂载范围 | 并发打开只启动一次；在 listen 回调前关闭也会退出。已绑定的服务在销毁时断开连接。响应中途关闭会清理文件流 | `processLifecycle.test.js`、`hub.test.js` 的 HTTP 预览用例 |
| Live Room | 首次创建本地房间时，MCP 客户端按需启动用户级 detached Node 守护进程。房间 API 和预览分别占用端口，运行在同一个进程 | 同一用户目录以启动租约协调；取得租约后再次探活。等待者可接管已退出持有者的租约。关闭某一个 VS Code 或 MCP 客户端后，共享服务可继续为其他参与者工作 | `processLifecycle.test.js` 的四进程冷启动；`hub.test.js` 的房间、事件与预览用例 |
| 共享记忆、任务记录、物料文件 | 扩展与 MCP 直接读写同一持久目录，文件更新不要求另起服务 | 追加钉选与定时同步在同一个源文件锁内重读最新值，随后更新源文件与可用镜像。项目嵌套、改名和搬移由项目拓扑与路径映射锁协调 | `processLifecycle.test.js`、`projectFolderSync.test.js`、`projectNesting.test.js` |
| SQLite、安装与打包 | 日常读取优先使用宿主的 SQLite；兼容环境可调用系统 sqlite3。打包、安装、打开系统设置由显式用户动作或发布 CI 启动 | 不把部署与系统权限操作放入日常面板刷新。打包和安装结果分别验证；SQLite 忙与历史缺失的处理依具体读入口 | `hub.test.js`、`handoffRouting.test.js`、发布工作流 |

## 本轮实跑的冲突组合

运行 `node --test test/processLifecycle.test.js`。独立 Node 进程、Git、HTTP 和文件操作均使用临时目录。终端生命周期用受控的 VS Code 终端接口测试。

| 同时发生的操作 | 判定条件 |
| --- | --- |
| 打开两个 HTML 视图，并在另一实例的监听回调前销毁 | 相同服务的 URL 端口一致；销毁实例无法重启；已关闭端口拒绝新连接 |
| 已投递的 Side Chat 请求与关窗 | 窗口处理器收到 abort；发起方回报交付未知；调用次数为一 |
| 两个子进程运行，其中一个忽略 TERM | 停止目标进程后能收到 close；兄弟进程仍运行 |
| 四个 MCP 写入者追加不同的笔记，同时一个读取者执行同步 | 四条笔记各保留一次 |
| 四个独立客户端同时首次启动 Live Room | 只有一个进程报告启动；四个结果的 PID、API 端口和独立预览端口相同 |
| 工作区索引已被另一操作占用，同时审查未跟踪目录、单文件和二进制文件 | 既有索引与锁文件字节不变；报告只包含选定范围；有改动但不能预览时仍列出文件 |
| 评审 CLI 输出大量进度、写入部分结果后失败、最终成功 | 失败结果不含合成提示或命令转录；成功仅返回最终答案。依赖可执行脚本的这项用例在 Windows 跳过 |
| 同一毫秒启动三个同名 CLI 终端，中间一个先由编辑器关闭 | 销毁桥接器时只回收余下两个实例 |
| 两个进程读到同一把陈旧锁，其中一个暂停，另一个取得新锁 | 暂停者恢复时重读完整持有者记录，直到前任释放才可进入写入 |
| 持有者空白或回收进程崩溃 | 空白锁等待并超时，保留现场。能从唯一标记核实 PID 已退出的回收锁可自动接管 |

进程回收用例验证宿主直接创建并持有的子进程。供应商自行启动的孙进程、桌面应用登录状态、远端生成是否仍在运行，需要在相应供应商或平台上另行观察。CLI 测试使用隔离替身，无需调用计费模型；它覆盖传输和退出语义，不能证明所有供应商版本的服务可用性。
