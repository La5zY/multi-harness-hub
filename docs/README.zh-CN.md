# Multi-Harness Hub

**在 VS Code 里，让 Codex、Claude Code 和 Antigravity 围绕同一个项目接力。**

在左侧找到上一轮对话，展开项目目录查看文件，换助手时带走已经确认的决定和待办。

[安装到 VS Code](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub) · [下载 VSIX](https://github.com/La5zY/multi-harness-hub/releases/latest) · [English](../README.md)

![深色主题下的 Atlas 示例项目、三家助手、共享目录与 Nexus 工作台](assets/workbench-overview.png)

两张截图都来自使用示例会话的 VS Code。以搜索应用 Atlas 为例，Codex 改排序，Claude Code 测空结果，Antigravity 写使用指南。

## 第一次使用

1. 使用桌面版 VS Code 1.96 或更高版本。安装 Hub 和你想用的助手插件，登录相应账号。只装一家也能用。
2. 打开可信的本地目录，在命令面板执行 **Harness Hub: Setup & Environment Check**。
3. 展开 **Explorer → Agent Sessions**，点对话即可回到原生聊天。重载窗口后，右侧会自动打开左侧高亮的对话。后台窗口等切回时再恢复。呼吸灯标记正在工作的会话。
4. 在 Explorer 右击文件夹，选择 **Harness Hub: Show or Add as Project…**。把会话拖到项目名上即可归入项目。

终端安装可用 `code --install-extension open-harness.multi-harness-hub`。离线安装请从扩展面板的更多菜单选择 **Install from VSIX…**。

## 看懂左侧的文件夹

- **项目**是你给工作取的名字。把 Atlas 改名不会重命名磁盘目录。打开工作区或预览文件也不会自动建项目。
- **项目目录**用磁盘原名 `atlas-search` 展示。点击就能在 Hub 展开，三个会话共用这一棵目录树。助手写到该目录的文件会在这里出现。
- **项目搬家**后，Hub 在受信任的本地工作区核对目录身份，同步 Codex 主会话的原生工作目录和本机索引。正在写入的会话会等待，关闭原会话后从左侧重新打开即可复核。原目录被其他项目占用时暂停迁移。历史聊天内容、子任务和归档会话保留原样。
- **外部资料**用会话菜单里的 **Link Files / Folders to Session…** 关联。点右下角的 **Samples ↗** 在 Finder 或系统文件管理器中打开。仅仅读过另一个项目的配置文件不会生成快捷入口。独立对话也可以从这里定位有记录的输出目录。

## 换助手继续工作

把来源会话拖到想继续的会话上。点击合并后的标题会回到目标聊天。选 **View Merged History** 查两边的历史。

合并后点通知中的 **View progress** 或会话行的 **Progress**，可以查看本次新增会话数、实际移动文件数、近期答复摘录和置顶记忆。以后从 **Memory** 重新打开。旧组没有记录的移动数会标为未知。请对照面板中的目标 Git 状态核实助手的说法。合并会话不会自动提交代码或合并分支。点 **Copy progress** 可复制简短的交接内容，由你决定是否发送。

![浅色主题下的合并记忆，包括两条会话的来源和可追溯的决定与任务](assets/session-memory.png)

例如，Claude 提醒先排除隐藏商品再排序。把这条决定置顶，点击 **Copy group context**，就能带到下一段对话。

点会话的 **…**，选 **Continue Work** 继续工作、**Hand Off Session** 交接任务，或在 Git 仓库选 **Isolated Worktree** 用单独目录工作。助手列表会在原位打开，按 **←** 或 **Esc** 可返回。续聊时优先列原助手，交接时优先列其他助手。模型沿用各助手自己的设置。选好后可在顶部确认框补充指令，按 **Enter** 执行，按 **Esc** 取消。

两条原生记录都会保留。组内笔记和项目记忆分开保存。跨项目操作时先预览可移动的产出和目标路径，确认后再移动勾选项。未选文件留在原处。解散分组不会撤销已完成的磁盘移动。各助手仍使用自己的账号、配额和权限。

### 手动交接给 OpenAI Skydive

1. 打开合并会话的 **Progress** 或 **Memory**，在 **Latest progress → OpenAI Skydive · Manual** 点 **Review handoff…**。草稿沿用 **Copy progress** 的可见答复摘录和组内置顶笔记。先改写任务目标，再删掉敏感信息和其他项目无关的内容。
2. 如需项目约束，可点 **Add target project pins** 加入目标项目 `SHARED_MEMORY.md` 中已保存的置顶笔记。仅当目标根目录在受信任的本地工作区打开时才提供此选项。审阅全文后点 **Copy to clipboard**，自行粘贴到 [Mac 上的 Skydive](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac) 并发送。
3. 回到同一组，点 **Paste result…**，粘贴结果或写下摘要，核对后点 **Save group note**。结果标为手动录入、未经核验。需要在以后交接时引用，可自行置顶。

Hub 不自动派单、不发现 Skydive 会话、不读取剪贴板或 Skydive 私有存储。结果只存入本组记忆，不写入原生聊天或项目共享记忆。草稿仅在对话框中保留。复制前如果来源已变化，请先保留需要的修改，再刷新并重新审阅。对于旧格式记忆目录或无法核实项目归属的文件，可手动粘贴选段。

## 智能编队、角色协同与多模型工作流

在可信的本地工作区打开项目根目录。按 **⌥⌘H** 打开 Nexus，顶栏右侧常驻待命编队胶囊（如 **Squad · Agy → Codex**，空闲时不额外占用单独一行）。点击编队胶囊并输入任务目标，Hub 会自动匹配最契合的分工阵型（如「主程实现 → 审查测试与发版」「根因排查 → 修复 → 回归门禁」等）并绑定当前项目的持久会话，也可保存为跨项目复用预设。当某个已绑定会话的职责发生变化时，Hub 会同步 `SHARED_MEMORY.md`，你可以通知对应会话。各助手也可通过 `hub_squad_orchestrate` 与 `hub_task_propose_dag` 发起编队或提交依赖计划，并在 **Run plan** 中由你授权沙箱执行。

启用**自动返工与复审**后，审查者可以把问题交回开发者。上限可设为 1 到 8 轮，默认 3 轮。达到上限仍未通过时，流程停止。通过后由你最终放行，Hub 不会在这个流程中自动提交代码或发布版本。

| 选择 | 会发生什么 |
| --- | --- |
| Review every step | 开始每一步前都问你，结果验收后才交给下游。可点 Request changes 要求返工 |
| Run the plan | 自动依次运行就绪任务。只有直接依赖的结果进入下一步提示词。遇到检查点暂停 |
| Run with quota handoff | 在上一个模式基础上，普通只读任务遇到服务明确返回额度耗尽时，可转给本轮已授权的另一家助手一次 |

三家助手需要安装并登录相应 CLI。运行会消耗账号额度，助手能读取项目并把上下文传给对应服务。默认只读。当前仅 Codex 可申请工作区写入，须单独授权和验收，可能修改磁盘并运行命令。建议先提交或备份当前改动。手动点击任务箭头会另行确认，随后遵循原生聊天权限。

点 **Workflow** 可核对结果和决策。**Pause** 中止当前执行，核对后可重试。只读任务暂停或失败时可用 **Change assistant** 选择接手方并重新授权。**Stop** 停止后续任务，保留已写入的文件。遇到异常退出，先核对磁盘，不能确定是否完成的任务不会在启动时自动重发。

## 常用操作

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 搜索项目、会话和文件 | ⌥⌘P | Ctrl+Alt+P |
| 跳回之前的提问 | ⌥⌘T | Ctrl+Alt+T |
| 给侧聊添加文件或文件夹 | ⌥⌘A | Ctrl+Alt+A |
| 发送选中的代码 | ⌥⌘K | Ctrl+Alt+K |
| 查看 Nexus 任务进展、改动和 AI 简报 | ⌥⌘H | Ctrl+Alt+H |

**找对话**　鼠标移到侧聊左边缘，滚轮逐轮浏览，按住 Shift 翻页，也可用方向键、Home、End 或输入轮次编号。无法快速核实原生定位时，Hub 先显示对应的本地公开提问和回答。点 **Try in chat** 可继续尝试原生定位。Codex 在 macOS 可能需要辅助功能权限，Linux 可能需要 `xdotool`。

**看附件**　macOS 启用 Liquid Glass 后可从 Finder 拖入侧聊。拖到 Hub 接收区时按住 Option 或 Alt 可先看后附加。Explorer 可多选。也可用 **Harness Hub: Preview Attachments…** 或状态栏回看最近一批。支持图片、文本、目录、常见文档缩略或节选，部分音视频可用 VS Code 播放。未识别的二进制只显示基本信息。附件在原生输入框中的呈现方式由助手决定，路径引用可能需要手动粘贴。

**找改名后的文件**　原会话仍保留原文。Hub 根据已确认的移动和可信工作区根目录中的精确 Git 改名恢复链接。无法确认时，在会话的 **Manage Links** 里用 **Locate…** 重新绑定或 **Unlink** 解除引用。工作树共享路径的写入会影响主仓库，可把 `harnessHub.worktreeSharedPaths` 设成 `[]` 关闭共享。

## 本机设置与数据流向

Hub 读取本机会话记录和 Git 状态。在可信本地窗口启动时，可能登记内置 `harness-hub` MCP 服务、加入工具说明、补充缺失的助手偏好。请在 **Harness Hub: Sync MCP Servers & Global Rules** 查看同步选项。在可信本地窗口保存共享规则文件会同步到各助手。

接力与审查会把选定上下文发给相应助手。Live Room 可以把资料分享给所加入的房间。AI 简报需要访问外部订阅源。可选的 **Liquid Glass** 会修改本机 VS Code 安装文件，请按提示授权并重启。

[版本记录](../CHANGELOG.md) · [功能验收](feature-verification.md) · [代码关系](code-map.md) · [进程管理](process-lifecycle.md) · [发布维护](../.github/RELEASING.md) · [反馈问题](https://github.com/La5zY/multi-harness-hub/issues)
