# Multi-Harness Hub

[English](./README.en.md) | 简体中文

把 **Google Antigravity**、**OpenAI Codex** 和 **Anthropic Claude Code** 收拢到同一个 VS Code 工作台里：左侧统一管理三家的项目、历史对话与每次对话改动过的代码文件，中间专心看代码和编辑，右侧（或集成终端 CLI）随时无缝切换三家模型。

---

## 为什么做这个组件

同时用多家 AI 编程工具时，常见三个痛点：
1. **记录分散**：项目和对话散落在三个不同侧边栏、桌面 App 和命令行里，找昨天改过的文件要来回翻。
2. **割裂的交互形态**：有人喜欢 VS Code 右侧 Side Chat，老程序员习惯直接用 `agy` / `codex` / `claude` CLI，很多人则是两边混用。
3. **门槛偏高**：新手想把三家工具配成一套顺手的“对话 + 看代码”工作台，要折腾一堆扩展、设置和主题。

Multi-Harness Hub 零第三方 npm 依赖，只做一件事：**做一层干净、实时双向同步的聚合与调度层**。

---

## 核心能力

- **以 Project 为最高层级的全局跨工作空间视图 + 共享记忆协同（`Explorer → Agent Sessions`）**
  - **全局 Project 跨工作空间互通，独立对话按模型清爽隔离**：**`PROJECTS`** 始终全局可见——无论顶部筛选切在 `All`、`Antigravity`、`Codex` 还是 `Claude` 工作空间，均可随时访问所有模型创建过的全部 Project 以及项目内的跨模型历史对话、任务与文件；而未绑定项目的纯聊天（**`CONVERSATIONS`**）则严格按当前模型工作空间清爽过滤。
  - **任意对象一键发起跨模型协同**：在任意 **Project**、任意 **Session**、任意 **代码文件** 或 **Markdown 文档**（含侧边栏、中栏 Bento 及 VS Code 原生资源管理器/编辑器右键）均可自由选择**任意模型与 Agent** 发起 **`Continue Work`（接着推进）**、**`Handoff`（跨模型交接）**、**`Branch`（自动派生隔离 Worktree 并行探索）** 或 **`Analyze`（深度分析审查）**。
  - **项目级全量共享记忆中枢（`SHARED_MEMORY.md`）**：自动汇合项目内 `AGENTS.md`、`CLAUDE.md`、Claude 项目 `MEMORY.md`、Antigravity Brain 规格文档、三家并行会话实时进展与交接台账（零污染 Git `status`，并支持置顶永久架构笔记），让不同厂商的 Agent 在同一项目内真正共享全部记忆协同工作。
- **一键派生隔离 Git Worktree + 零重装依赖软链**
  - 右键任意项目或点击顶部 `Tools → New Isolated Worktree`，一键基于当前仓库创建独立分支与隔离 Worktree（`~/.multi-harness-hub/worktrees/<repo>/<branch>`），自动软链主仓未追踪的 `node_modules`、`.venv`、`.env`（并兼容项目根目录 `orca.yaml` 的 `shared:` 列表），零依赖重装直接拉起对应 AI 并行开工。
- **内置 39-Tool `harness-hub` MCP 服务端 + MCP Servers 与全局规则三家无损同步**
  - 自动挂载内置零依赖 **`harness-hub` MCP Server（39 个完整 Tool Calls）**：三家模型均可在对话中自动调用无痕跨模型 `/side` 评审（`hub_ask_peer_agent`）、读写 `SHARED_MEMORY.md` 与多模型 Task DAG、生成 PPT 幻灯片 / 架构画布 UI 原型（`.html` 浏览器模式）与 PRD 文档（`.md` 阅读模式），以及操控局域网实时协同房间（Live Room）。
  - 自动扫描合并 Antigravity（`~/.gemini/config/mcp_config.json`）、Codex（`~/.codex/config.toml`）与 Claude Code（`~/.claude.json`）的可移植 MCP 服务（自动排除客户端私有内置进程，修改前轮转 `.hub-bak` 备份并保持 `0600` 权限）；支持新增一次即同步三家。
  - 统一全局指令源 `~/.multi-harness-hub/AGENTS.md`：编辑并按 `⌘S` 保存即自动同步至 `~/.gemini/config/AGENTS.md`、`~/.codex/AGENTS.md` 与 `~/.claude/CLAUDE.md`。
- **代码 / Diff 行级框选批注直发活跃 AI（`⌥⌘K` / `Ctrl+Alt+K`）**
  - 在中间代码编辑器或跨工作区 Git Diff 对比视图中选中任意代码行，按 `⌥⌘K`（或右键 `Annotate Selection & Send to Active AI`）输入修改意见，自动携带精确文件路径、`L<start>-L<end>` 行号、代码片段及当前未提交 Diff 上下文直发右侧活跃 Side Chat（若左侧正打开对应开发会话则直接续聊返工）。
- **右侧 Side Chat 左边界移入自动悬浮对话轮次追踪条（Apple Dock 动效 `• | • | ... ⦿` & `⌥⌘T` / `Ctrl+Alt+T`）**
  - 仅在右侧 **Antigravity**、**Codex** 或 **Claude Code** 打开具体对话时激活（开始页/新建空白页严格隐藏零干扰）；鼠标移至 Side Chat 左侧边界时自动浮现极简裸点追踪条（`• | • | ... ⦿`），自带 **Apple macOS Dock 余弦波浪放大动效** 与 **无边框单行悬浮提问摘要**，点击或按住上下滑动即可在三家 Side Chat 对话框内原地跳转到目标轮次。
- **纯本地 Token 消耗统计 + 孤儿记录一键清理**
  - 100% 纯本地解析 SQLite 与 JSONL 日志统计每条会话及今日 / 7日 / 总计 Token 用量（零外部配额接口探测），并支持一键扫描清理本地目录已删除的残留孤儿项目与会话记录。
- **对话专属代码文件树（语义命名 + Git & GitLens 深度联动）**
  - 自动解析每条对话实际创建/编辑/查看过的本地文件（带 mtime 缓存，过滤日志与临时噪音），直接挂在对应对话正下方，并按对话真实涉及的仓库、子模块或工作流自动命名（单文件一步直达中间编辑区，不打断右侧对话）。
  - 实时叠加原生 Git 状态徽标（`M` / `A` / `U` / `D` / `R`），点击徽标即可在中栏跨工作区一步打开 Before/After Diff 对比；右键任意文件/对话/项目支持**一键跨模型 AI 代码审查（Git Diff）**（每家模型独立维护固定 **`AI 代码审查`** 会话）、**并行 Agent Worktree 一键切换**，并自动为已安装 GitLens 的用户渐进增强文件历史与 Worktrees / Graph 入口。
- **图形化多智能体作战指挥舱 + 全球 AI 每日情报双模主界面（`Nexus × Briefing`）**
  - **双向焦点实时联动**：在右侧 `Side Chat` 切换、重命名、归档或删除任意对话，左侧 `Explorer → Agent Sessions`（与原生 `Folders` / `Outline` / `Timeline` 折叠栏完美共存）与右侧 `Side Chat` 双向实时同步；中间无代码标签时自动呈现 **`Nexus`** 图形化工作台（左上角一键切换 **`Briefing`**）。
  - **清爽四层视觉层级（`Nexus`）**：单行 38px 极简顶栏（只读当前聚焦项目面包屑，复杂协同统一由内置 `harness-hub` MCP 工具自动调度）；多智能体并行时自动浮现 `Parallel Agents ──▶ Hot Files` 拓扑胶囊；主舞台严格按聚焦项目隔离展示活跃任务 SVG 微环进度、Context 水位与步骤里程碑；中部 **`Continue`** 卡片一键速回当前项目的 `.html`（浏览器模式）、`.md`（阅读模式）与核心源码；下部并排呈现严格按项目隔离的 **`Changes` Git 增删比例雷达** 与 **`Projects` 快捷坞 + 7 日三家算力光谱**。
  - **全球 AI 每日情报**：采用 The Economist × Substack 杂志排版与极简栏目导航（`Top · Labs · Research · Agents · Voices`），聚合 15 个高信噪比前沿实验室、每日论文与专栏，内置 **`Deep Read`** 一键直发右侧活跃模型专属 **`AI 情报精读`** 会话。
- **可编辑且双向实时同步（独立运行零依赖桌面端）**
  - 支持对话行内重命名（双击 / `✏️` / `F2`）、置顶、归档、删除，以及项目重命名与安全删除（仅移记录，绝不删本地代码目录）。
  - 全部通过各家官方接口/原生格式无损同步（即便完全退出 `Antigravity.app` 桌面端，在 VS Code 内独立使用右侧 Side Chat 与管理会话的体验也 100% 一致）。
- **全面兼容扩展 / 纯 CLI / 桌面端 / 第三方混用环境**
  - 自动探测本机已装扩展与全局 CLI（兼容 Homebrew、`npm -g`、`pnpm`、`bun`、`volta`、`nvm`、`~/.local/bin`），即使只安装了其中 1–2 家工具也能开箱即用；默认 `auto` 模式优先走右侧 Side Chat，无扩展自动回退集成终端 CLI。
- **原生注册 `Liquid Glass Light` / `Liquid Glass Dark` 苹果液态毛玻璃主题**
  - 直接在 VS Code `Preferences: Color Theme`（`⌘K ⌘T`）中一键切换 **`Liquid Glass Light`**（珍珠浅色磨砂）与 **`Liquid Glass Dark`**（黑曜石烟熏深色毛玻璃），内置 [themes/glass.css](./themes/glass.css) 与 [themes/settings.glass.json](./themes/settings.glass.json)，悬浮菜单零透字、文字高对比锐利清晰。

---

## 一键部署与跨机器一致性（零 Node.js 前置要求 + 自动权限预检）

无论目标电脑是否安装过 Node.js（脚本会自动借用 VS Code / Cursor 内置运行时），均可一行命令、双击脚本，或直接从 VS Code 官方 Marketplace 安装获得 **100% 一致的双毛玻璃主题、随系统日出日落切换、内置 39-Tool MCP 与三家模型工作台效果**：

### 部署前权限与系统预检说明（脚本已全部自动处理）
- **macOS 下载隔离属性（Gatekeeper Quarantine）**：双击 `Install-Workbench.command` 或运行 `./install.sh` 时会自动清理 `com.apple.quarantine` 并赋权，无需手动敲 `xattr`。
- **macOS 液态毛玻璃权限（`App Management`）**：启用原生窗口毛玻璃（Vibrancy）需写入 `/Applications/Visual Studio Code.app/Contents/Resources/app/out/main.js`。部署脚本会前置触发系统授权弹窗；若终端/VS Code 尚未开启该权限，会自动打开 **系统设置 → 隐私与安全性 → App 管理（App Management）** 引导一键开启（只读 DMG / `AppTranslocation` 目录启动也会提前识别提醒移入 `/Applications`）。
- **macOS Codex 轮次一键跳转辅助功能权限（`Accessibility`）**：在 VS Code 右侧 Codex Side Chat 中点击悬浮圆点原地步进轮次（投递原生 `⌥↑` / `⌥↓`）需要为 **Visual Studio Code** 开启 **系统设置 → 隐私与安全性 → 辅助功能（Accessibility）**；`./install.sh --doctor`、环境体检向导与首次点击跳转时均会自动检测并一键深链引导开启。
- **VS Code 首次毛玻璃校验提示**：首次注入毛玻璃后若右下角出现一次 *"Your Code installation appears to be corrupt"* 提示，点击提示框右上角齿轮 → **Don't Show Again（不再显示）** 即可（部署已自动开启 `vscode_vibrancy.fixChecksums: true`）。
- **Windows PowerShell 执行策略**：若系统限制脚本执行，使用 `powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes` 即可一键完成（无需管理员权限，除非 VS Code 安装在受保护的 `C:\Program Files`）。
- **应用商店直接安装用户（Marketplace 零脚本开箱即用）**：首次启动插件会自动同步内置 `harness-hub` MCP、思维链展示、阅读模式与日出日落主题，并弹出 **Enable Frosted Glass** 一键自动安装配置毛玻璃引擎（也可随时运行命令 `Harness Hub: Enable Liquid Glass`）。

### 方式一：macOS 桌面用户双击一键完整部署（推荐）
1. 下载项目或压缩包并解压。
2. 双击 **`Install-Workbench.command`**（默认启用 `--yes --with-glass --sync-mcp` 全套毛玻璃与三家 MCP 同步）。

### 方式二：macOS / Linux CLI 一键部署
```bash
./install.sh                    # 交互式引导安装（默认含毛玻璃主题与 MCP 同步）
./install.sh --yes              # 一键全自动完整部署（默认含毛玻璃 + 日出日落自动切换 + MCP 同步）
./install.sh --yes --no-glass   # 仅部署核心功能与主题配色，不修改 VS Code main.js 毛玻璃运行时
./install.sh --cli              # 纯 CLI 开发者一键部署（终端优先模式）
./install.sh --doctor           # 只读环境与系统写权限体检（查看扩展 / CLI / MCP / App Management 权限状态）
```

### 方式三：跨平台 npm / Node CLI（macOS / Linux / Windows 通用）
```bash
npm run deploy        # 一键静默完整部署（默认含毛玻璃与 MCP 同步）
npm run deploy:cli    # 纯 CLI 终端模式部署
npm run doctor        # 环境与系统权限体检
```

### 方式四：Windows (PowerShell)
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes
.\install.ps1 -Yes -NoGlass   # 跳过 Acrylic 毛玻璃注入
.\install.ps1 -Cli            # 纯 CLI 模式
```

### 方式五：直接安装预打包 VSIX 或发布至 VS Code 官方应用商店
```bash
code --install-extension dist/multi-harness-hub-2.0.0.vsix --force
npm run package:marketplace   # 使用官方 @vscode/vsce 校验并打包标准 Marketplace VSIX
npm run publish:marketplace   # 使用 VSCE_PAT 发布至 VS Code 官方 Marketplace
```

[发布与维护指南](https://github.com/La5zY/multi-harness-hub/blob/main/.github/RELEASING.md)

卸载随时一键还原：`./install.sh --uninstall`（Windows：`.\install.ps1 -Uninstall`）。

---

## 常用快捷键与命令

| 操作 | 触发方式 |
| :--- | :--- |
| **中央悬浮全局跨维搜索（Omni-Search）** | **`⌥⌘P`**（Windows/Linux: `Ctrl+Alt+P`）或点击侧边栏顶部搜索条（可一键跳转任意对话、会话改动文件、工作区代码文件、项目或命令） |
| **Side Chat 左边界自动悬浮轮次追踪条与速跳** | 鼠标移至右侧三家模型 Side Chat **左侧边界**自动浮现 **Apple Dock 放大动效 `• \| • \| ... ⦿` 追踪节点**（无边框单行提问摘要、拖拽滑动寻址、三家原地点击直跳）或按 **`⌥⌘T`**（`Ctrl+Alt+T`） |
| 快速切换旗舰模型 / Harness | `⇧⌘H`（Windows/Linux: `Ctrl+Shift+H`）或点击底部遥测栏模型胶囊 |
| 打开中央图形化工作台（`Nexus × Briefing`） | `⌥⌘H`（Windows/Linux: `Ctrl+Alt+H`）或无代码标签时自动呈现 |
| 框选代码 / Diff 行添加批注发给当前 AI | `⌥⌘K`（Windows/Linux: `Ctrl+Alt+K`）或编辑器右键菜单 |
| 一键新建隔离 Git Worktree 并拉起 AI | 项目右键 `New Isolated Worktree...` 或顶部 `Tools` 菜单 |
| 同步三家 MCP Servers 与全局 `AGENTS.md` | 顶部 `Tools → Sync MCP & Global Rules` |
| 清理已删目录残留的孤儿项目/会话记录 | 顶部 `Tools → Clean Orphaned Records` |
| 打开环境体检与本地 Token 统计向导 | `⇧⌘P` → `Harness Hub: Setup & Environment Check` |
| 重命名对话 | 双击标题 / 悬停编辑图标 / 选中按 `F2` / 右键菜单 |
| 在集成终端 CLI 中继续某条对话 | 右键对话 → `Resume in Terminal CLI` |
| 在中间主界面看代码或 Git Diff | 展开对话下方目录/文件入口，点击文件名或右侧 `M`/`A`/`U` 徽标 |

---

## 架构设计（便于二次开发与扩展第四家 Harness）

```mermaid
flowchart LR
  UI["Agent Sessions\nmedia/webview.js + css"] <-->|"postMessage"| Med["SessionsViewProvider\n(Mediator)"]
  Brief["Nexus Deck & AI Briefing\nmedia/welcome.js + css"] <-->|"postMessage"| WP["WelcomePanelController"]
  WP --> Mon["sessionMonitor\n(Cross-Vendor Bento & Subagent Traces)"]
  WP --> News["NewsBriefingService\n(RSS / Atom / HF Papers + SWR)"]
  Med & WP --> Reg["ProviderRegistry\n(Facade + Composite)"]
  Med & WP --> Bridge["WorkspaceBridge\n(Editor / Diff / Worktree / SideChat)"]
  Reg --> AGY["AntigravityProvider\n(SQLite + pbtxt + ConversationService + agy)"]
  Reg --> CX["CodexProvider\n(state_5.sqlite + app-server RPC + codex)"]
  Reg --> CL["ClaudeProvider\n(JSONL head/tail + custom-title + claude)"]
  AGY & CX & CL --> Core["src/core\n(StatCache · IncrementalJsonlIndex · Git · MCP)"]
```

- **Adapter + Strategy（`src/providers/baseProvider.js`）**：每家厂商的读取、文件提取、原生写操作、扩展/CLI/桌面端启动策略全部收敛在单个文件内；接入新厂商（如 Gemini CLI / OpenCode / Aider）只需继承 `BaseProvider` 并在 `registry.js` 注册一行。
- **分片指纹缓存（`StatCache` + Provider Snapshot）**：每个 provider 独立维护轻量 `mtime+size` 指纹与 LRU 解析缓存，某一家变动时另外两家零 I/O、零 SQLite 开销。
- **零抖动交互**：固定行高 + 绝对定位渐隐浮层按钮 + 悬停期间延后后台重绘 + 内容签名去重，彻底消除悬停闪烁。

---

## 开发、测试与重新打包

本项目**零第三方依赖**，仅需 Node.js（推荐 Node 22+ / VS Code 内置 Node 24）：

```bash
npm test      # 运行单元测试（核心工具、缓存、三家 Provider、前端脚本语法校验）
npm run build # 重新生成 dist/multi-harness-hub-2.0.0.vsix
```

## License

[MIT](./LICENSE)
