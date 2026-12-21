# Multi-Harness Hub · 多智能体协同中枢（简体中文指南）

**围绕同一个工程项目，在 VS Code 与 Orca 中无缝统御 Antigravity、OpenAI Codex 与 Claude Code。**

[**安装到 VS Code**](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [**Open VSX**](https://open-vsx.org/extension/open-harness/multi-harness-hub) · [**Orca 独立插件仓库 (`La5zY/orca-multi-harness-hub`)**](https://github.com/La5zY/orca-multi-harness-hub) · [**下载 VSIX**](https://github.com/La5zY/multi-harness-hub/releases/latest) · [**English (`README.md`)**](../README.md)

![Multi-Harness Hub 双端空间工作台封面](assets/orca-cover.png)

---

## 一、为什么需要 Multi-Harness Hub？（解决了哪些核心痛点）

在真实生产工程中，单一模型很难通吃所有环节：开发者常常在 **Antigravity** 中推进全栈实现、用 **OpenAI Codex** 做深水区 Bug 排查与代码复审、再让 **Claude Code** 打磨架构重构与技术文档。但三家智能体的会话库、记忆文件、模型参数与工作区彼此割裂，带来了六大高频痛点：

| 开发者真实痛点 | Multi-Harness Hub 的工程级解决路径 |
| :--- | :--- |
| **1. 换模型即“失忆”，反复复制粘贴上下文**<br/>前序对话确认过的架构边界、已改文件和踩坑结论，切到另一家模型时全部丢失。 | **三层统一记忆中枢 + 惰性 `@` 引用句柄**<br/>自动提炼会话关键决策写入 `SHARED_MEMORY.md`，保存即双向同步 `AGENTS.md ⇄ CLAUDE.md`；任何模型可通过内置 **42 工具 `harness-hub` MCP** 按需拉取 `@diff`、`@file`、`@session`，无需往首条提示词硬塞数千行日志。 |
| **2. 三家历史分散、内部子代理刷屏**<br/>对话散落在 `brain`、`~/.codex/sessions`、`~/.claude/projects` 三套异构存储中，且被大量后台子代理淹没。 | **项目 → Git 工作树 → 对话三级共生拓扑**<br/>热缓存 `<15ms` 聚合三家真实会话，按磁盘真实项目与工作树归档，以 **3D 像素棱镜（3D Pixel Prism）** 标记当前焦点、晶白呼吸灯精准绑定运行中回合，自动过滤子代理噪音。 |
| **3. 多智能体串并联靠人工盯屏传话**<br/>“谁先写、谁后审、审查不通过怎么打回返工”缺乏直观状态与防重发保护。 | **零配置自然语言分工 + 可视化 Workflow 看板**<br/>在当前对话框直接用自然语言安排分工，后台自动通过 `hub_task_propose_dag` 与 `hub_handoff_to_session` 生成单矩形 **Workflow** 流向看板（`01 AGY → 02 Codex → 03 Claude`），支持随时点击节点临时改派、`1–8` 轮熔断返工与人工终审放行门禁。 |
| **4. GPT / Codex 账号模型失配无回复、档位开关流于表面**<br/>硬编码模型名在 ChatGPT 登录账号下直接报错，前端思考强度按钮往往未真正作用于底层进程。 | **本机授权模型动态发现 + 三厂 CLI 1:1 实绑**<br/>自动读取 `~/.codex/models_cache.json` 与 `config.toml` 获取当前账号真实授权模型（如 `GPT-6-Luna` / `GPT-5.6-Luna` / `GPT-6.3 Astra`）并自动修复失效配置；思考强度（`低 / 中 / 高 / 超高`）与极速模式 100% 映射为各厂真实 CLI 参数。 |
| **5. 合并项目怕丢字节、非代码文档看不懂改动**<br/>跨目录移动或工作树合并极易误删新文件；PPT、Word、Excel、PDF 改动在 Git 中无法直观对比。 | **七维连续性并购引擎（7D M&A）+ 全格式语义 Diff**<br/>并购前预演路径冲突、规则与 Skills 差异并签发 SHA-256 溯源回执（零覆盖保护用户字节）；内置纯 Node **全格式语义对比引擎**，原生支持 `.pptx`、`.docx`、`.xlsx`、`.pdf`、图片及中英文文案的字词级结构化对比。 |
| **6. VS Code 与 Orca 双端内存翻倍、跨库会话错位或路径失效**<br/>双开 IDE 导致 V8 重复扫描吃内存，关闭 VS Code 后扩展目录 MCP 断联，跨库衍生 `Unknown location` 与 `# Conversation Context` 孤儿条目。 | **单机共享 ~1.7MB Rust `mhh-core` 引擎 + 跨库本体实时对账**<br/>VS Code、Orca 与 42 工具独立 MCP 通过 Unix Domain Socket 共享唯一 Universal Binary **Rust 核心守护引擎**（零拷贝 `mmap`、SQLite/Protobuf 解码、Myers/CJK 语义 Diff、WAL 队列），自动对账 `agent-session-domain.db`、`ai-vault` 与 `conversation_summaries.db`，并支持会话内**并行需求运筹泳道**与**气泡顶部附件缩略图画廊**。 |

---

## 二、双端核心界面与工作流实览

### 1. VS Code 工作台：统一会话树、侧聊接力与 Nexus 协同看板
![深色主题下的 Atlas 示例项目、三家助手、共享目录与 Nexus 工作台](assets/workbench-overview.png)

- **Explorer → Agent Sessions**：在一个项目下同时展开三家模型的对话与共享磁盘目录树。重载窗口自动恢复上次高亮会话；跨盘或目录搬家时自动核验磁盘 inode 身份后安全重映射，身份失配时保全原件并明确提示。
- **拖拽合并历史与可追溯共享记忆**：把来源会话拖到目标会话上即可合并上下文，两条原生聊天记录均完好保留。点击 **Memory / Progress** 查看三家各自贡献的决策、文件变更并置顶核心约束（同时支持 **OpenAI Skydive** 手动审阅交接草稿与结果归档）。

![浅色主题下的合并记忆，包括两条会话的来源和可追溯的决定与任务](assets/session-memory.png)

### 2. Orca 空间工作台（`La5zY/orca-multi-harness-hub`）：原生三栏深度耦合
![Orca 深色模式三栏共生工作台](assets/orca-workbench-dark.png)

- **零侵入光学融合（不改 `/Applications/Orca.app` 任何一字节）**：
  - **左栏**：1:1 继承 Orca 原生项目图标与右键菜单（保留置顶、未读、静音、改图标、项目设置，共生增强 AI 生态对齐与七维并购），左下角定位当前项 `⌖` 与工作区板 `|||` 跨栏常驻；选中会话行仅以精致无框纯白微光文件夹图标一键联动右栏**可折叠会话文件抽屉**。
  - **中栏**：无气泡框沉浸式输出，历史回合默认折叠**思考过程**、尾随活跃回合亚秒级流式展开实时思维链（CoT）与可点击文件徽标；支持同会话原地换厂续聊、会话内分屏阅读/全格式 Diff、全域模糊拖入文件/目录预览、底部可调高系统级/项目级 CLI 终端（`Ctrl+\``）以及**全双工语音对话**（实时频谱、停顿自动发送、自然语音播报与随时打断）。
  - **右栏（`协同 | 简报` 合一中枢）**：将可视化 **Workflow DAG**、**Git 文件变更雷达**与 Orca 原生**智能体会话历史**无缝集成在同一面板，切往 **简报（Briefing）** 阅读全球 AI 动态与论文时自动记忆分类与滚动位置。禁用插件时 **0ms 免重启**一步恢复原生界面。

---

## 三、核心能力详解

### 1. 内置 42 工具零依赖 `harness-hub` MCP 服务
一次启动自动注册至 Antigravity、Codex、Claude Code 与 Orca，所有智能体均可随时调用：
- **无痕跨模型第二意见（`/side`）**：`hub_ask_peer_agent` 携带 `@diff` 或 `@file:/abs/path` 向另一家模型发起只读交叉审查，不污染会话历史。
- **双向侧聊派单与编排**：`hub_handoff_to_session`、`hub_handoff_to_codex`、`hub_squad_orchestrate`（含未确认投递人工核验锁，严防重复发件）。
- **多智能体任务 DAG 与共享记忆**：`hub_task_propose_dag`、`hub_task_list`、`hub_task_update_status`、`hub_task_upsert`、`hub_task_delete`、`hub_read_project_memory`、`hub_write_project_memory`。
- **Studio 原生交付物引擎**：`hub_deck_*`（HTML5 演示文稿 PPT）、`hub_canvas_*`（架构图与交互式 UI 原型）、`hub_doc_*`（PRD 与技术规格文档），落盘即自动在浏览器模式或 Markdown 阅读模式打开。
- **局域网免部署实时协同房间**：`hub_room_create_or_join`、`hub_room_expose_port`（带独立只读令牌的本地开发端口隧道）、`hub_room_share_artifact`。

### 2. 三种工作流执行与安全护栏模式

| 执行模式 | 行为与安全边界 |
| :--- | :--- |
| **Review every step** | 每一步启动前及结果流转下游前均由你审阅确认，可随时点 **Request changes** 退回返工。 |
| **Run the plan** | 按 DAG 依赖自动推进已就绪节点；仅直接上游验收结论进入下游提示词，遇写入检查点自动暂停待批。 |
| **Run with quota handoff** | 在自动推进基础上，只读步骤若遇明确配额耗尽（Quota）事件，自动在已授权伙伴助手间无损接力一次。 |

### 3. 授权式本机 AI 生态自动识别与规整
在获得用户显式授权后，`ecosystemDiskAligner` 可对本机工作区目录执行有界扫描，自动识别并规整散落的 Git Worktrees、`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `orca.yaml` 治理规则、Skills 技能包与 MCP 服务，与左栏项目层级和命名保持 100% 统一。

---

## 四、快速安装与常用快捷键

### 安装到 VS Code（`1.96+`）
- 市场安装：[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) 或 [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub)
- 命令行安装：`code --install-extension open-harness.multi-harness-hub`

### 安装到 Orca（`1.4.248+`）
- 在 **Orca → 设置 → 插件 → 从 Git 安装** 输入：`https://github.com/La5zY/orca-multi-harness-hub`
- 或命令行执行：`orca plugin install https://github.com/La5zY/orca-multi-harness-hub`

### 常用快捷键

| 功能操作 | macOS | Windows / Linux |
| :--- | :--- | :--- |
| 打开 / 切换 Nexus 协同工作流与 AI 简报 | `⌥⌘H` | `Ctrl+Alt+H` |
| 全局搜索项目、跨厂对话与关联文件 | `⌥⌘P` | `Ctrl+Alt+P` |
| 给侧聊挂载文件或文件夹附件（按住 `⌥` 可先预览） | `⌥⌘A` | `Ctrl+Alt+A` |
| 将编辑器选中代码发送给当前助手探讨 | `⌥⌘K` | `Ctrl+Alt+K` |
| 快速切换主力模型 / 智能体厂商 | `⇧⌘H` | `Ctrl+Shift+H` |
| 聚焦左侧 Agent Sessions 会话树 | `⇧⌘E` | `Ctrl+Shift+E` |
| 0ms 透视切换统一项目树 / 原生 Orca Bots（Orca 端） | `⌥⌘B` | `Ctrl+Alt+B` |

---

## 五、本地数据主权与工程验证

- **纯本地优先架构**：所有会话解析、语义对比、记忆归并与 MCP 通信均在你的本机完成；跨模型调用直接复用你本机已登录的各厂官方 CLI（`agy` / `codex` / `claude`），零遥测上报、零第三方中转服务器。
- **回归测试与打包**：运行 `npm test` 执行全套 64 组主套件与 491 项隔离子进程回归测试；运行 `npm run check:orca` 校验 Orca 插件产物一致性；运行 `npm run build` 构建本地 VSIX。

[English README](../README.md) · [Orca 独立插件仓库](https://github.com/La5zY/orca-multi-harness-hub) · [版本记录](../CHANGELOG.md) · [功能验收](feature-verification.md) · [代码地图](code-map.md) · [进程生命周期](process-lifecycle.md) · [发布指南](../.github/RELEASING.md) · [问题反馈](https://github.com/La5zY/multi-harness-hub/issues)
