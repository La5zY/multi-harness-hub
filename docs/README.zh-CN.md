# Multi-Harness Hub

**在 VS Code 里，让 Codex、Claude Code 和 Antigravity 围绕同一个项目接力。**

在左侧找到上一轮对话，展开项目目录查看文件，换助手时带走已经确认的决定和待办。

[安装到 VS Code](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub) · [下载 VSIX](https://github.com/La5zY/multi-harness-hub/releases/latest) · [English](../README.md)

![深色主题下的 Atlas 示例项目、三家助手、共享目录与 Nexus 工作台](assets/workbench-overview.png)

两张截图都来自使用示例会话的 VS Code。以搜索应用 Atlas 为例，Codex 改排序，Claude Code 测空结果，Antigravity 写使用指南。

## 第一次使用

1. 使用桌面版 VS Code 1.96 或更高版本。安装 Hub 和你想用的助手插件，登录相应账号。只装一家也能用。
2. 打开可信的本地目录，在命令面板执行 **Harness Hub: Setup & Environment Check**。
3. 展开 **Explorer → Agent Sessions**，点对话即可回到原生聊天。高亮跟随点击，呼吸灯标记正在工作的会话。
4. 在 Explorer 右击文件夹，选择 **Harness Hub: Show or Add as Project…**。把会话拖到项目名上即可归入项目。

终端安装可用 `code --install-extension open-harness.multi-harness-hub`。离线安装请从扩展面板的更多菜单选择 **Install from VSIX…**。

## 看懂左侧的文件夹

- **项目**是你给工作取的名字。把 Atlas 改名不会重命名磁盘目录。打开工作区或预览文件也不会自动建项目。
- **项目目录**用磁盘原名 `atlas-search` 展示。点击就能在 Hub 展开，三个会话共用这一棵目录树。助手写到该目录的文件会在这里出现。
- **外部资料**用会话菜单里的 **Link Files / Folders to Session…** 关联。点右下角的 **Samples ↗** 在 Finder 或系统文件管理器中打开。仅仅读过另一个项目的配置文件不会生成快捷入口。独立对话也可以从这里定位有记录的输出目录。

## 换助手继续工作

把来源会话拖到想继续的会话上。点击合并后的条目会回到目标聊天。选 **View Merged History** 查两边的历史，点 **Memory** 查决定、待办和原文出处。

![浅色主题下的合并记忆，包括两条会话的来源和可追溯的决定与任务](assets/session-memory.png)

例如，Claude 提醒先排除隐藏商品再排序。把这条决定置顶，点击 **Copy group context**，就能带到下一段对话。也可以从会话菜单选择 **Handoff Session & Memory to Agent…**。

两条原生记录都会保留。组内笔记和项目记忆分开保存。跨项目操作时先预览可移动的产出和目标路径，确认后再移动勾选项。未选文件留在原处。解散分组不会撤销已完成的磁盘移动。各助手仍使用自己的账号、配额和权限。

## 常用操作

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 搜索项目、会话和文件 | ⌥⌘P | Ctrl+Alt+P |
| 跳回之前的提问 | ⌥⌘T | Ctrl+Alt+T |
| 给侧聊添加文件或文件夹 | ⌥⌘A | Ctrl+Alt+A |
| 发送选中的代码 | ⌥⌘K | Ctrl+Alt+K |
| 查看 Nexus 任务进展、改动和 AI 简报 | ⌥⌘H | Ctrl+Alt+H |

将鼠标移到侧聊左边缘可显示轮次导航。原生跳转受平台和插件版本影响，Codex 在 macOS 可能需要辅助功能权限，Linux 可能需要 `xdotool`。拖放不可用时可用上表的附件命令。有些助手接收本地路径，或需要你最后粘贴一次。

## 本机设置与数据流向

Hub 读取本机会话记录和 Git 状态。在可信本地窗口启动时，可能登记内置 `harness-hub` MCP 服务、加入工具说明、补充缺失的助手偏好。请在 **Harness Hub: Sync MCP Servers & Global Rules** 查看同步选项。在可信本地窗口保存共享规则文件会同步到各助手。

接力与审查会把选定上下文发给相应助手。Live Room 可以把资料分享给所加入的房间。AI 简报需要访问外部订阅源。可选的 **Liquid Glass** 会修改本机 VS Code 安装文件，请按提示授权并重启。

[版本记录](../CHANGELOG.md) · [功能验收](feature-verification.md) · [代码关系](code-map.md) · [进程管理](process-lifecycle.md) · [发布维护](../.github/RELEASING.md) · [反馈问题](https://github.com/La5zY/multi-harness-hub/issues)
