# Multi-Harness Hub · 多智能体协同中枢

**One Project. Three Flagship AI Harnesses — Across VS Code and Orca.**
**围绕同一个工程项目，在 VS Code 与 Orca 中无缝统御 Antigravity、OpenAI Codex 与 Claude Code。**

[**English**](#why-multi-harness-hub--what-pain-points-does-it-solve-解决了什么核心痛点) · [**简体中文核心说明**](#简体中文核心说明解决了什么痛点与七大能力) · [**简体中文完整版 (`docs/README.zh-CN.md`)**](https://github.com/La5zY/multi-harness-hub/blob/main/docs/README.zh-CN.md) · [**Install in VS Code**](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [**Open VSX**](https://open-vsx.org/extension/open-harness/multi-harness-hub) · [**Orca Standalone Plugin (`La5zY/orca-multi-harness-hub`)**](https://github.com/La5zY/orca-multi-harness-hub) · [**Download VSIX**](https://github.com/La5zY/multi-harness-hub/releases/latest)

![Multi-Harness Hub Dual-IDE Spatial Workbench Banner](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/orca-cover.png)

---

## Why Multi-Harness Hub? · What Pain Points Does It Solve? (解决了什么核心痛点)

Developers routinely combine **Antigravity** (fast full-stack architecture & UI), **OpenAI Codex** (rigorous code/security auditing & deep verification), and **Claude Code** (complex refactoring & specification authoring). Without a unifying harness, working across multiple agents breaks down into tedious manual glue work:

| Real Engineering Pain Point · 真实研发痛点 | Multi-Harness Hub Solution · 工程级解法 |
| :--- | :--- |
| **1. Context Amnesia Between Vendors**<br/>Switching from Antigravity to Codex or Claude loses prior decisions, touched files, and constraints — forcing huge copy-pasted prompts. | **3-Layer Unified Memory & Lazy `@` Handles**<br/>Auto-distills decisions into `SHARED_MEMORY.md`, syncs `AGENTS.md ⇄ CLAUDE.md`, and lets any agent pull exact peer diffs/files on demand via `@diff`, `@file`, `@session` over the built-in **42-tool `harness-hub` MCP server**. |
| **2. Scattered Histories & Subagent Clutter**<br/>Conversations live in three incompatible databases (`state.vscdb` / `brain`, `~/.codex/sessions`, `~/.claude/projects`), cluttered by internal subagent runs. | **Unified Project → Worktree → Session Hierarchy**<br/>Indexes all 3 native stores in `<15ms` warm cache, groups threads under real Git projects/worktrees with **3D Pixel Prism** active highlights, and hides internal subagent noise. |
| **3. Manual Relay & Blind Task Order**<br/>Coordinating a `Builder → Tester → Reviewer` pipeline requires manually watching tabs, copying outputs, and tracking rework loops. | **Zero-Config Natural-Language Workflow DAG**<br/>Assign multi-agent tasks naturally in chat (*"Implement X and have Codex review Y"*); Hub builds a visual **Workflow** board in the background with 1-click live reassignment and `1–8` round circuit-breaker `Builder ⇄ Reviewer` gates. |
| **4. Account Model Mismatch & Fake UI Toggles**<br/>Hardcoded GPT/Codex model slugs fail on ChatGPT-authenticated accounts, and UI effort sliders often fail to update real CLI/config flags. | **Dynamic Entitlement Discovery & 1:1 Runtime Binding**<br/>Discovers live entitled models from `~/.codex/models_cache.json` & `config.toml`, clamps Thinking Effort (`low`..`xhigh`) & Fast Mode to each model's true capabilities, and syncs real CLI flags atomically. |
| **5. Risky Mergers & Non-Code Diff Blindness**<br/>Merging folders or agent worktrees risks overwriting files, and standard Git diffs cannot inspect `.pptx`, `.docx`, `.xlsx`, or `.pdf` deliverables. | **7D Continuity Merger Engine & Universal Semantic Diff**<br/>Audits file provenance, governance rules, and skills with SHA-256 receipts (`mergers-ledger.json`, zero-clobber), and diffs Office decks, Word docs, sheets, PDFs, images, and CJK prose alongside code. |
| **6. VS Code ⇄ Orca Lock-In, Memory Bloat & Config Conflicts**<br/>Closing VS Code breaks extension-coupled MCP paths, heavy JS scanners bloat RAM across two IDEs, and split stores spawn `Unknown location` / `# Conversation Context` clutter. | **Shared ~1.7 MB Rust `mhh-core` Engine & Canonical Ontology Sync**<br/>Both VS Code & Orca share one Universal-Binary Rust daemon (`~/.multi-harness-hub/run/mhh-core.sock` + `mhh_napi.node` zero-copy `mmap` / SQLite-Protobuf / Myers Diff) and canonical cross-store ontology reconciler (`agent-session-domain.db` + `ai-vault` + `conversation_summaries.db`), plus in-session **Parallel Demand Lanes** & synced **Attachment Galleries**. |

---

## Visual Tour · 双端工作台全貌

### 1. VS Code Edition — Unified Agent Sessions, Side Chat Relay & Nexus Dashboard
![VS Code showing the Atlas project, three assistant conversations, the shared disk folder and Nexus activity](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/workbench-overview.png)

- **Explorer → Agent Sessions**: Browse every Antigravity, Codex, and Claude Code conversation organized under its live disk folder. Crystal breathing dots track genuinely running turns; reloading the window restores your highlighted conversation automatically.
- **Drag-to-Merge & Provenance-Locked Memory**: Drag one conversation onto another to combine their context without altering either native transcript. Pin architectural constraints and copy verified progress briefs (including manual **OpenAI Skydive** review handoffs).

![Merged memory for the ranking change with decisions and tasks attributed to Codex and Claude](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/session-memory.png)

### 2. Orca Edition (`La5zY/orca-multi-harness-hub`) — Symbiotic 3-Column Spatial Workbench
![Orca Liquid Glass Dark 3-Column Workbench](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/orca-workbench-dark.png)

- **Symbiotic Native Integration (`0 bytes` modified in `Orca.app`)**: Grows naturally inside Orca's Left Sidebar, Center Conversation Stage (real-time auto-expanding Chain-of-Thought, in-session cross-vendor continuation, split-pane reader, bottom CLI terminal, and **Universal Duplex Voice**), and single-surface Right `Agent Hub` (`Workflow | Briefing` + Git File Changes + Collapsible Session Files Explorer), with **0ms zero-restart teardown** when disabled.

---

## Core Architecture & Flagship Capabilities · 核心功能矩阵

### 1. Zero-Config Natural-Language Multi-Agent Workflow Board (`后台自动分工与可视化看板`)
- Speak naturally in any chat; agents automatically invoke `hub_task_propose_dag`, `hub_squad_orchestrate`, and `hub_handoff_to_session` in the background.
- Nexus renders a clean rectangular **Workflow** DAG showing **who is doing what, who goes first and next, and directional handoffs** (`01 AGY → 02 Codex → 03 Claude`).
- **In-Place Live Editing**: Click any step's vendor pill, **Edit**, or **+ Step** to reassign work on the fly.
- **Safety Gates**: `1–8` round `Builder ⇄ Reviewer` closed-loop rework (default `3`), verified read-only quota handoff, optimistic-lock `cardVersion`/`boardVersion`, uncertain-delivery hold gate (preventing duplicate sends), and mandatory human approval before any final release.

### 2. 42-Tool Zero-Dependency `harness-hub` MCP Server (`42 工具独立 MCP 服务`)
Automatically registered across Antigravity, Codex, Claude Code, and Orca (`~/.multi-harness-hub/bin/hubMcpServer.cjs`):
- **Cross-Model Second Opinion (`/side`)**: `hub_ask_peer_agent` queries another vendor read-only with `@diff` or `@file:/abs/path` without polluting session history.
- **Universal Bi-Directional Handoff & Squad Orchestration**: `hub_handoff_to_session`, `hub_handoff_to_codex`, `hub_squad_orchestrate`.
- **Multi-Agent Task DAG & Shared Memory**: `hub_task_propose_dag`, `hub_task_list`, `hub_task_update_status`, `hub_task_upsert`, `hub_task_delete`, `hub_read_project_memory`, `hub_write_project_memory`.
- **Peer Session, Git & Semantic File Inspection**: `hub_list_projects`, `hub_list_sessions`, `hub_read_peer_session`, `hub_read_git_diff`, `hub_manage_files`, `hub_resolve_mention` (`mention://hub-ref/...`).
- **Collaborative Studio Deliverables**: `hub_deck_*` (HTML5 Slides/PPT), `hub_canvas_*` (Architecture & UI Prototypes), `hub_doc_*` (Structured PRDs/Specs) — auto-opening `.html` in Browser Mode and `.md` in Reading Mode.
- **Zero-Deploy LAN Live Collaboration Room**: `hub_room_create_or_join`, `hub_room_expose_port` (read-only token-isolated localhost tunnel), `hub_room_share_artifact`, `hub_room_assign_task`.

### 3. 7-Dimension Continuity Mergers, Disk Identity & Universal Semantic Diff (`七维并购与全格式语义对比`)
- **7D M&A Continuity Governance (`continuityMergerEngine.js`)**: Aligns conversations, disk folders, Git worktrees, `SHARED_MEMORY.md`, `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `orca.yaml`, skills, and permissions with dry-run collision checks and SHA-256 receipts.
- **Crash-Safe Folder Move Tracking**: Verifies disk inode identity before remapping moved projects; recovers interrupted staging transactions cleanly without guessing paths or overwriting user bytes.
- **Universal Semantic Diff (`universalDocumentDiff.js`)**: Pure-Node structural & CJK word-level diffing across `.pptx`, `.docx`, `.xlsx`, `.odp`, `.odt`, `.ods`, `.epub`, `.pdf`, `.ipynb`, `.csv`, `.json`, Markdown, HTML, images, and source code.
- **Consented Global Disk Ecosystem Alignment (`ecosystemDiskAligner.js`)**: Discovers and normalizes local AI workspaces, worktrees, skills, and MCP configs only after explicit user consent.

### 4. Dynamic 3-Vendor Model, Thinking-Effort & Liquid Glass Themes (`三厂模型档位引擎与黑曜棱镜主题`)
- Maps **Antigravity** (`Gemini Carbon / Neon / Hydrogen / Helium / Orchestrator`), **OpenAI Codex** (live `~/.codex/models_cache.json` discovery + `GPT-6.3 Astra / GPT-6-Luna / GPT-5.4`), and **Claude Code** (`Claude Opus 4.6 / Sonnet 4.6 / Haiku 4.5`) 1:1 to real CLI flags and native config files.
- Includes **Obsidian Prism Liquid Glass Dark & Light** themes with optional sunrise/sunset auto-switching and ordered multi-batch drag-and-drop attachment previews.

---

## 简体中文核心说明：解决了什么痛点与七大能力

在真实生产研发中，开发者越来越习惯**组合使用多家旗舰 AI 智能体**：用 **Antigravity** 快速搭建全栈与界面、用 **OpenAI Codex** 做严苛代码审查与边界测试、让 **Claude Code** 打磨复杂重构与技术方案。但三家工具各自孤立，导致频繁复制粘贴、上下文断层与配置冲突。**Multi-Harness Hub** 在 **VS Code** 与 **Orca** 双端同时打通以下六大痛点：

| 开发者真实研发痛点 | Multi-Harness Hub 的工程级解法 |
| :--- | :--- |
| **1. 换模型即“失忆”，反复手粘大段上下文** | **三层统一记忆中枢 + 惰性 `@` 引用句柄**：自动提炼关键决策沉淀至 `SHARED_MEMORY.md`，实时双向同步 `AGENTS.md ⇄ CLAUDE.md`；任意模型通过内置 **42 工具独立 `harness-hub` MCP** 按需拉取 `@diff`、`@file`、`@session`。 |
| **2. 三家历史散落异构库、后台子代理刷屏** | **项目 → Git 工作树 → 对话三级共生树**：热缓存 `<15ms` 聚合三家本地存储，以 **3D 像素棱镜** 高亮当前会话、晶白呼吸灯绑定活跃回合，自动隐藏内部子代理噪音，支持拖拽合并对话历史。 |
| **3. 多智能体串并联靠人工盯屏传话** | **零配置自然语言派单 + 可视化 Workflow 看板**：在聊天框直接说“你实现 X，让 Codex 审查 Y”，后台自动生成 `01 → 02 → 03` 流向矩形看板，支持点击节点临时改派模型、`1–8` 轮熔断返工与人工终审门禁。 |
| **4. GPT / Codex 账号模型失配无回复、档位沦为摆设** | **本机授权模型动态发现 + 三厂 CLI 1:1 实绑**：自动解析 `~/.codex/models_cache.json` 与 `config.toml` 匹配账号真实可用模型并自愈失效配置；思考强度（`低/中/高/超高`）与极速模式 100% 映射为真实 CLI 参数。 |
| **5. 合并项目怕误删覆盖、非代码文档看不出改动** | **七维连续性并购（7D M&A）+ 全格式语义 Diff**：并购前预演冲突并签发 SHA-256 溯源回执（零覆盖保护用户字节）；纯 Node 引擎原生对比 `.pptx`、`.docx`、`.xlsx`、`.pdf`、图片及中英文文案差异。 |
| **6. VS Code 与 Orca 双端切换断联或配置互踩** | **VS Code ⇄ Orca 双端无损共生**：统一收敛至常驻 `~/.multi-harness-hub/bin/hubMcpServer.cjs`，关掉任意一端另一端照常满血独立运行；Orca 端支持同会话原地换厂续聊、亚秒级实时思维链（CoT）、分屏阅读、全双工语音与 **0ms 免重启**无损开关。 |

> 完整中文图文手册与进阶模式详解请参阅 [**`docs/README.zh-CN.md`**](https://github.com/La5zY/multi-harness-hub/blob/main/docs/README.zh-CN.md)，Orca 独立插件仓库请参阅 [**`La5zY/orca-multi-harness-hub`**](https://github.com/La5zY/orca-multi-harness-hub)。

---

## Quick Start · 快速上手

### In VS Code (`v1.96+`)
1. Install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub), [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub), or run:
   ```sh
   code --install-extension open-harness.multi-harness-hub
   ```
2. Open any trusted local folder (or launch without a folder — Hub automatically prepares a standalone `Conversations` scratch workspace) and run **Harness Hub: Setup & Environment Check**.

### In Orca (`v1.4.248+`)
1. Install directly from Git in **Orca → Settings → Plugins → Install from Git** (`https://github.com/La5zY/orca-multi-harness-hub`) or via CLI:
   ```sh
   orca plugin install https://github.com/La5zY/orca-multi-harness-hub
   ```
2. Or deploy locally from this repository with `npm run deploy:orca`.

---

## Everyday Keyboard Shortcuts · 常用快捷键

| Action / 操作 | macOS | Windows / Linux |
| :--- | :--- | :--- |
| Open / Toggle Nexus Workflow & Briefing (`打开协同工作流与简报看板`) | `⌥⌘H` | `Ctrl+Alt+H` |
| Quick Switch Projects, Chats & Files (`全局搜索项目、会话与文件`) | `⌥⌘P` | `Ctrl+Alt+P` |
| Attach Files or Folders to Side Chat (`挂载文件或目录附件`) | `⌥⌘A` | `Ctrl+Alt+A` |
| Send Selected Code to Active Agent (`发送选中代码段探讨`) | `⌥⌘K` | `Ctrl+Alt+K` |
| Switch Flagship Model / Harness (`快速切换主力模型与助手`) | `⇧⌘H` | `Ctrl+Shift+H` |
| Focus Agent Sessions Sidebar (`聚焦左侧智能体会话树`) | `⇧⌘E` | `Ctrl+Shift+E` |
| Peek Native Orca Bots / Unified Hub Tree *(Orca)* (`透视切换原生左栏`) | `⌥⌘B` | `Ctrl+Alt+B` |

---

## Local-First Privacy & Build Verification · 本地隐私与构建校验

- **100% Local-First**: Hub reads local session stores and Git state on your machine. Handoffs and reviews invoke your own signed-in local CLIs (`agy`, `codex`, `claude`) under your account permissions. No telemetry or middleman cloud servers exist.
- **Verify & Package**:
  ```sh
  npm test                # 64 core suites + 491 isolated process regression tests
  npm run check:orca      # Verify Orca ESM worker & 42-tool MCP bundle freshness
  npm run build           # Package clean VS Code VSIX
  ```

[简体中文文档](https://github.com/La5zY/multi-harness-hub/blob/main/docs/README.zh-CN.md) · [Orca Standalone Plugin Repo](https://github.com/La5zY/orca-multi-harness-hub) · [Changelog](https://github.com/La5zY/multi-harness-hub/blob/main/CHANGELOG.md) · [Feature Verification](https://github.com/La5zY/multi-harness-hub/blob/main/docs/feature-verification.md) · [Code Map](https://github.com/La5zY/multi-harness-hub/blob/main/docs/code-map.md) · [Process Lifecycle](https://github.com/La5zY/multi-harness-hub/blob/main/docs/process-lifecycle.md) · [Release Guide](https://github.com/La5zY/multi-harness-hub/blob/main/.github/RELEASING.md) · [Report an Issue](https://github.com/La5zY/multi-harness-hub/issues) · [MIT License](https://github.com/La5zY/multi-harness-hub/blob/main/LICENSE)
