#!/usr/bin/env node
/**
 * [ZH] 导出完全独立的 Orca 插件 GitHub 仓库（与 VS Code 扩展仓库彻底解耦，100% 符合 Orca 官方插件市场 `manifestVersion: 2` 规范）
 * [EN] Export a 100% standalone Orca plugin repository (cleanly separated from the VS Code extension repo for official Orca Marketplace listing)
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { writeOrcaPluginToDisk, PLUGIN_DIR } = require("./build-orca-plugin");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUT_DIR = path.resolve(ROOT, "..", "..", "orca", "orca-multi-harness-hub");

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === ".DS_Store") continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (ent.isFile()) {
      if (ent.name === "hub-icon.svg") continue;
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(
        dstPath,
        ent.name.endsWith(".cjs") || ent.name.endsWith(".bin") ? 0o755 : 0o644
      );
    }
  }
}

function buildStandaloneBilingualReadme(version, repoSlug) {
  const rawBase = `https://raw.githubusercontent.com/${repoSlug}/main`;
  return `# Multi-Harness Hub for Orca · 多智能体协同中枢

**Unify Antigravity, OpenAI Codex, and Claude Code into One Symbiotic Spatial Workbench inside Orca.**
**在 Orca 原生三栏工作台内，将 Antigravity、OpenAI Codex 与 Claude Code 无缝融合为同一套丝滑协同系统。**

[**English**](#why-multi-harness-hub--pain-points-solved) · [**简体中文说明**](#为什么需要-multi-harness-hub解决了哪些核心痛点) · [**Full Chinese Guide (中文专版)**](https://github.com/${repoSlug}/blob/main/docs/README.zh-CN.md) · [**VS Code Companion Extension**](https://github.com/La5zY/multi-harness-hub) · \`v${version}\`

![Multi-Harness Hub Cover — One Project, Three Flagship Harnesses](${rawBase}/assets/cover.png)

---

## Why Multi-Harness Hub? · Pain Points Solved

Modern AI-native engineers rarely rely on a single model: you might architect with **Antigravity**, run deep security/code audits with **OpenAI Codex**, and polish specifications or complex refactors with **Claude Code**. Without a unified harness, switching models fractures your context, scatters your files, and forces repetitive copy-pasting.

| Developer Pain Point | How Multi-Harness Hub Solves It in Orca |
| :--- | :--- |
| **1. Siloed Conversations & Context Amnesia**<br/>Switching from Antigravity to Codex or Claude loses prior architectural decisions, touched files, and constraints. | **In-Session Cross-Vendor Relay & 3-Layer Shared Memory**<br/>Switch vendor/model right inside the active conversation composer (\`Antigravity ⇄ Codex ⇄ Claude\`). Decisions auto-sync into \`SHARED_MEMORY.md\`, \`AGENTS.md\`, and \`CLAUDE.md\`. |
| **2. Cluttered Flat Session Lists & Subagent Noise**<br/>Dozens of \`Unknown location\` internal subagent runs bury real project conversations. | **Symbiotic Repo-Family Hierarchy & Noise Filtering**<br/>Organizes conversations under real **Project → Git Worktree → Conversation** trees with 1:1 native Orca project icons, vendor filter chips, and automatic subagent noise hiding. |
| **3. Blind Multi-Agent Handoffs & Duplicate Work**<br/>No clear view of who owns what step, in what order, or whether a reviewer rejected a change. | **Zero-Config Visual Workflow DAG (\`Agent Hub\`)**<br/>Assign tasks in plain natural language; the 42-tool \`harness-hub\` MCP materializes a live \`01 → 02 → 03\` DAG in the Right Sidebar with 1-click reassignment and closed-loop \`Builder ⇄ Reviewer\` gates. |
| **4. Broken CLI Flags & Account Model Mismatches**<br/>Hardcoded GPT/Codex model slugs fail on ChatGPT-authenticated accounts, and UI effort sliders rarely change real CLI flags. | **Dynamic Entitlement Discovery & Real CLI Binding**<br/>Auto-discovers live entitled models from \`~/.codex/models_cache.json\` & \`config.toml\`, binds Claude-style segmented Thinking Effort (\`low\`..\`xhigh\`) & Fast Mode 1:1 to real CLI flags, and self-heals invalid model configs. |
| **5. Missing Chain-of-Thought & Diff Blindness on Non-Code Files**<br/>Historical turns lose reasoning traces, and standard Git views cannot diff \`.pptx\`, \`.docx\`, \`.xlsx\`, or \`.pdf\` deliverables. | **Real-Time CoT Frontier & Universal Semantic Diff**<br/>Streams live auto-expanding Chain-of-Thought (\`.mhh-ti-cot\`) above the composer, opens touched files in an in-session split reader, and diffs Office decks, docs, sheets, PDFs, images, and CJK prose alongside code. |
| **6. Heavy Overlay Plugins & JS Memory Bloat**<br/>Overlays break native menus, eat 120MB+ V8 heap per IDE, or require restarting to disable. | **Shared ~1.7MB Rust Core Engine & 0ms Zero-Restart Teardown**<br/>Native Universal Binary Rust daemon (\`mhh-core\`) + Node-API \`mmap\`/Protobuf/Myers-Diff accelerator shared over Unix Socket by VS Code & Orca, **0 bytes modified** in \`/Applications/Orca.app\`, and 0ms teardown when disabled. |

---

## See It in Action · 核心界面实览

### 1. Liquid Glass Dark · Symbiotic 3-Column Workbench, Live Chain-of-Thought & Visual Workflow DAG
![Liquid Glass Dark 3-Column Orca Workbench](${rawBase}/assets/orca-workbench-dark.png)

- **Left Sidebar (Symbiotic Project Tree)**: Repo-family grouping, **3D Pixel Prism** active wave capsule, pure luminous white folder toggle, crystal-white \`2.1s\` breathing indicators for running turns, and persistent bottom-left **Reveal Current (\`⌖\`)** & **Workspace Board (\`|||\`)** tools across all rail views.
- **Center Conversation Stage**: Borderless assistant output with collapsible historical **Thought Process** & auto-expanded live reasoning frontier, whole-window fuzzy drag-and-drop file/folder attachment with preview, unified rounded **Model + Segmented Effort + Fast Mode** bar, bottom system/project CLI terminal toggle, and **Universal Duplex Voice** (\`STT + natural spoken reply + instant barge-in\`).
- **Right Sidebar (\`协同 | 简报\` Agent Hub)**: Fuses the **Visual Workflow DAG**, **Git File Changes Radar**, and Orca's native **Indexed Session History** into one cohesive surface — plus a **Global AI Tech & Paper Briefing** tab that preserves reading scroll position.

### 2. Liquid Glass Light · In-Session Split File Viewer & Collapsible Session Files Explorer
![Liquid Glass Light Split Reader & Session Files Explorer](${rawBase}/assets/orca-workbench-light.png)

- Click the glowing folder icon on any conversation (or any inline file badge inside chat) to reveal a **100% collapsible per-folder Session Files drawer** inside Orca's Right Explorer and open Markdown, code, or **Universal Semantic Diff** directly in a side-by-side split pane without leaving your conversation.

---

## 为什么需要 Multi-Harness Hub？（解决了哪些核心痛点）

在实际工程研发中，开发者往往需要**跨厂商组合使用最强模型**：用 **Antigravity** 做全栈架构实现、让 **OpenAI Codex** 做严苛代码审查与边界测试、交由 **Claude Code** 打磨复杂重构与技术文档。传统方式下，三家工具各自为政，带来六大痛点——**Multi-Harness Hub** 在不改动 Orca 原厂包任何一字节的前提下，将三者深度耦合为一套原生级系统：

1. **解决「跨模型切换即失忆」痛点 → 同会话原地换模续接 + 三层统一记忆中枢**
   - 无需另开新窗口或手工复制大段上下文：直接在当前对话底部模型胶囊切换 \`Antigravity / Codex / Claude\` 原地接力回复；关键架构决策与约束通过自然语言一键钉入 \`SHARED_MEMORY.md\`，并实时同步 \`AGENTS.md\` 与 \`CLAUDE.md\`。
2. **解决「左侧历史会话杂乱无章、子代理刷屏」痛点 → 原生项目/工作树多级拓扑 + 七维丝滑并购（7D M&A）**
   - 严格服从 Orca 原生架构，按 **项目（1:1 同步原生图标）→ Git 工作树 → 对话** 清晰归档，自动过滤 \`Unknown location\` 内部子代理噪音；支持**拖拽合并**跨模型会话或子项目，自动完成文件溯源、技能（Skills）、规则与记忆的七维对齐，冲突零覆盖、全程可审计。
3. **解决「多智能体分工不透明、反复人工传话」痛点 → 零配置自然语言派单 + 右栏可视化工作流看板**
   - 在聊天中直接说“你负责实现 X，让 Codex 审查 Y”，内置 **42 工具独立 \`harness-hub\` MCP 服务** 自动在后台生成有序 DAG 并呈现在右栏 **协同（Workflow）** 看板中；支持随时点击节点改派模型、一键投递至 Orca 终端窗格，以及 \`1–8\` 轮熔断保护的 \`Builder ⇄ Reviewer\` 闭环返工与人工终审门禁。
4. **解决「GPT/Codex 账号模型不匹配无法回复、思考档位沦为前端摆设」痛点 → 本机授权模型动态发现 + 底层 CLI 1:1 实绑**
   - 自动读取 \`~/.codex/models_cache.json\` 与 \`config.toml\` 识别当前账号真实可用模型（如 \`GPT-6-Luna\` / \`GPT-5.6-Luna\` / \`GPT-6.3 Astra\`），自动修复失效模型配置；无外壳发光粗条思考强度（\`Low / Med / High / XHigh\`）与 \`Fast Mode\` 100% 映射为三家 CLI 真实运行参数。
5. **解决「聊天记录与思维链跨端不同步、非代码文档无法看改动」痛点 → 亚秒级 SSE 实时思维链 + 全格式语义对比**
   - 无论在 VS Code、终端还是 Orca 内发消息，单调因果时间戳归并与亚秒级 SSE 全量签名对账确保**实时思维链（CoT）**与最新回复零重复、零漏帧同步；内置纯 Node **全格式语义 Diff 引擎**，不仅能看代码差异，还能对 \`.pptx\`、\`.docx\`、\`.xlsx\`、\`.pdf\`、Markdown 与中英文文案做字词级结构化前后对比。
6. **解决「插件像贴图硬盖界面、关闭后需重启、关掉 VS Code 就失效」痛点 → 100% 独立守护 + 0ms 免重启无损开关**
   - 所有 42 个 MCP 工具与守护运行时均独立常驻 \`~/.multi-harness-hub/\`，**完全不依赖 VS Code 是否打开**；同时与 VS Code 版共享同一记忆与拓扑大脑，双端同开零冲突；在 Orca 插件面板禁用本扩展时，**0ms 一步到位恢复 100% 原生 Orca 界面，无需重启**。

---

## 7 Flagship Capabilities · 七大核心能力一览

1. **Symbiotic Left-Sidebar Tree & 3D Pixel Prism (\`左栏共生项目树与 3D 像素棱镜\`)**
   - Repo-family worktree nesting, vendor filter bar (\`All / AGY / Codex / Claude\`), symbiotic native Orca context menus (preserving Pin, Unread, Mute, Icon Picker, Project Settings + adding AI Ecosystem Alignment & 7D Merger), and window-reload auto-restoration of your active conversation and split reader.
2. **In-Place Multi-Vendor Conversation Stage (\`中栏原地跨厂对话舞台\`)**
   - Live auto-expanding Chain-of-Thought (\`.mhh-ti-cot\`), clickable file badges opening an in-session split viewer, whole-stage fuzzy file/folder drag-and-drop with non-destructive staging, and adaptive bottom Live Execution HUD (auto-hiding once \`N/N\` steps complete).
3. **Dynamic 3-Vendor Model, Thinking-Effort & Fast-Mode Engine (\`三厂商真实模型与思考强度引擎\`)**
   - Live \`models_cache.json\` entitlement discovery for Codex, per-model effort tier clamping (e.g. 3 dots vs 4 segments), independent Fast Mode toggle, and atomic sync to \`~/.codex/config.toml\`, \`~/.claude/settings.json\`, and Orca \`agentLaunchChoices\`.
4. **Single-Surface Right \`Agent Hub\` & Bottom CLI Terminal (\`右栏合一协同中枢与底部系统级终端\`)**
   - Combines **Visual Workflow DAG**, **Git File Changes Radar**, **Indexed Session History**, and **AI Tech Briefing** (with persistent scroll memory), while placing a resizable system/project \`zsh\` CLI terminal cleanly below the center composer (\`Ctrl+\`\`).
5. **7-Dimension Continuity Merger & Consented Disk AI Ecosystem Alignment (\`七维连续性并购与本机 AI 生态自动对齐\`)**
   - Explicit-consent disk discovery aligns existing Git worktrees, \`AGENTS.md\` / \`CLAUDE.md\` / \`GEMINI.md\` / \`orca.yaml\` governance, skills, and MCP servers across your machine into Orca with SHA-256 provenance receipts (\`mergers-ledger.json\`).
6. **42-Tool Zero-Dependency \`harness-hub\` MCP Server (\`42 工具零依赖独立 MCP 服务\`)**
   - Big \`@\` lazy context handles (\`@diff\`, \`@file\`, \`@session\`, \`@deck\`, \`@canvas\`, \`@doc\`), zero-pollution \`/side\` peer review (\`hub_ask_peer_agent\`), Task DAG & Squad orchestration, HTML5 Slides/Canvas/PRD Studio generators, and token-isolated LAN Live Room preview.
7. **Obsidian Prism Liquid Glass Dark & Light Themes + Duplex Voice (\`黑曜棱镜深浅双主题与全双工语音\`)**
   - Architectural micro-grid + twilight slate-mist (Dark) / glacier clear-sky (Light) UI & terminal themes with instant 0ms light/dark switching, paired with hands-free duplex voice dictation, waveform visualization, and spoken prose replies.

---

## Keyboard Shortcuts & Commands · 快捷键与命令

| Shortcut | Command Palette Action | Description / 功能说明 |
| :--- | :--- | :--- |
| \`⌥⌘H\` (\`Ctrl+Alt+H\`) | \`Multi-Harness Hub: Toggle Right-Sidebar Nexus & Workflow\` | Open or toggle the Right-Sidebar Workflow & Briefing Hub · 开关右栏协同与简报看板 |
| \`⌥⌘P\` (\`Ctrl+Alt+P\`) | \`Multi-Harness Hub: Quick Switch Projects & Conversations\` | Fuzzy-search projects, conversations & files · 全局速切项目、对话与文件 |
| \`⌥⌘B\` (\`Ctrl+Alt+B\`) | \`Multi-Harness Hub: Toggle Left Sidebar Hub / Orca Bots\` | 0ms peek toggle between unified Hub tree & native Orca Bots · 一键透视原生左栏 |
| \`Ctrl+\`\` | *(Composer \`>_ 终端\` button)* | Toggle bottom system/project CLI terminal · 展开/收起底部系统级 CLI 终端 |
| — | \`Multi-Harness Hub: Sync 42-Tool MCP Server & Global Rules\` | Register standalone 42-tool MCP & global rules across all 3 harnesses · 同步 42 工具 MCP |
| — | \`Multi-Harness Hub: Sync Active Project SHARED_MEMORY.md\` | Materialize & open active project's \`SHARED_MEMORY.md\` · 同步当前项目共享记忆 |
| — | \`Multi-Harness Hub: Refresh Projects & Workflow\` | Force-refresh cross-vendor sessions, Git radar & Orca panes · 刷新全局会话与面板 |

---

## Installation in Orca · 安装指南

### Option 1 — Orca Marketplace / Install from Git (推荐)
Open **Orca → Settings → Plugins → Install from Git** and paste:
\`\`\`text
https://github.com/${repoSlug}
\`\`\`

### Option 2 — Orca CLI
\`\`\`sh
orca plugin install https://github.com/${repoSlug}
\`\`\`
*(Approve the printed capability fingerprint when prompted by Orca's \`trusted-worker\` security gate.)*

### How Lossless Deep Coupling Works (\`零侵入光学耦合机制\`)
- **Zero App Modification**: Multi-Harness Hub **never modifies \`/Applications/Orca.app\`**, preserving Apple code-signing and automatic Orca updates 100% intact.
- **Full 3-Column Symbiosis**: The right-sidebar panel, Liquid Glass themes, commands, keybindings, and 42-tool MCP server work immediately upon enabling. When Orca runs with \`--remote-debugging-port=0\` (prompted once gently by the plugin or via \`Orca Prism.app\`), the embedded host attaches the Left-Sidebar 3D Pixel Prism tree and Center Conversation Stage automatically — and **tears down in 0ms without a restart** whenever you disable the plugin.
- **VS Code ⇄ Orca Live Coexistence**: Shares \`~/.multi-harness-hub/\` atomically with the [VS Code extension](https://github.com/La5zY/multi-harness-hub) with zero MCP config ping-pong and live cross-IDE task/memory/session sync.

---

## Privacy & \`trusted-worker\` Capability Transparency · 权限与隐私透明说明

Multi-Harness Hub runs **100% locally on your machine** with zero telemetry and zero third-party cloud relays. Each requested Orca capability serves a clear local purpose:

| Capability | Exact Local Purpose / 权限用途说明 |
| :--- | :--- |
| \`workspace:read\` | Read local project/worktree paths, branches, and open terminals to build the unified repo-family hierarchy. |
| \`workspace:write\` | Open workspaces, sync project display renames, focus terminals, and open session-touched files in Orca's editor. |
| \`agent:read\` | Track live Orca agent pane states (\`working\` / \`waiting\`) so breathing indicators and Workflow DAG nodes update in real time. |
| \`terminal:send\` | Dispatch user-confirmed Workflow tasks or handoff prompts directly to your chosen local/SSH Orca terminal pane. |
| \`notifications:show\` | Surface non-intrusive status notifications labeled with Multi-Harness Hub. |

---

## License

[MIT](./LICENSE) · Crafted for the **Orca** & **VS Code** multi-agent engineering ecosystem.
`;
}

function buildStandaloneChineseGuide(version, repoSlug) {
  return `# Multi-Harness Hub for Orca（简体中文完整指南 · v${version}）

[**← 返回中英双语主页 (README.md)**](../README.md) · [**VS Code 姊妹扩展仓库**](https://github.com/La5zY/multi-harness-hub)

![Multi-Harness Hub 封面](../assets/cover.png)

## 一、产品定位：在 Orca 原生骨架上“自然生长”的三厂协同中枢

**Multi-Harness Hub for Orca** 是专为多模型重度开发者打造的原生级空间工作台插件（\`manifestVersion: 2\` · \`trusted-worker\`）。它遵循**“尊重 Orca 原生三栏骨架与功能、注入 Obsidian Prism 光学审美与跨厂协同大脑”**的设计哲学：

- **绝不破坏原厂签名**：对 \`/Applications/Orca.app\` 保持 **0 字节改动**；
- **绝不绑架单一 IDE**：内置独立单文件 Node 运行时与 **42 工具 \`harness-hub\` MCP 服务**，即使完全关闭或卸载 VS Code 也能在 Orca 内 100% 独立满血运行；与 VS Code 同开时通过 \`~/.multi-harness-hub/\` 毫秒级共享项目拓扑、任务看板与记忆；
- **0ms 免重启热插拔**：在 Orca 插件管理中关闭本插件时，瞬间恢复 100% 原生 Orca 界面，与切换主题一样丝滑。

---

## 二、直观对比：解决了开发者的哪些真实痛点？

| 真实研发痛点 | Multi-Harness Hub 的工程级解法 |
| :--- | :--- |
| **跨厂对话割裂、上下文断层**：Antigravity 写了一半想换 Codex 查 Bug 或让 Claude 改架构，只能手动复制粘贴。 | **同会话原地跨厂接续 + \`SHARED_MEMORY.md\` 自动同步**：在当前聊天框左下角一键切厂商/模型原地续聊，决策自动沉淀为三端共享记忆。 |
| **GPT / Codex 账号模型报错无回复**：写死未授权模型名导致 ChatGPT 登录态报错 \`model is not supported\`，改配置甚至把原生聊天也搞挂。 | **动态识别 \`~/.codex/models_cache.json\` 授权模型**：自动匹配账号真实可用模型（如 \`GPT-6-Luna\` 等），自动修复异常 \`config.toml\`，遇到模型拒绝时自动降级无损重试。 |
| **聊天记录与实时思维链不同步**：外部窗口新发了消息，或旧测试消息时间戳错乱钉死在底部，看不到实时思考步骤。 | **单调因果时间戳归并 + 亚秒级 SSE 签名对账**：原生日志与原地消息严格按因果时间穿插，底部实时流式展开最新 **思考过程（CoT）** 与可点击工具徽标。 |
| **左侧会话堆砌、内部子代理刷屏**：几十条 \`Unknown location\` 后台子代理把真正重要的项目对话淹没。 | **项目 → 工作树 → 对话三级共生树**：1:1 同步 Orca 原生项目图标，自动折叠子代理噪音，选中行仅以紧凑纯白微光文件夹图标直达右栏可折叠会话文件抽屉。 |
| **非代码产物无法对比前后变化**：改了 PPT、Word、Excel、PDF 或方案文档，普通 Git Diff 只能显示二进制无法阅读。 | **纯 Node 全格式语义 Diff 引擎**：支持 \`.pptx\`、\`.docx\`、\`.xlsx\`、\`.pdf\`、\`.ipynb\`、图片与中英文文案的结构化分区与字词级高亮对比。 |

---

## 三、深浅双主题工作台实拍

### 深色模式（Liquid Glass Dark · 暮色石板微网格 + 3D 像素棱镜 + 右栏可视化工作流）
![深色模式三栏工作台](../assets/orca-workbench-dark.png)

### 浅色模式（Liquid Glass Light · 冰川晴空柔雾 + 会话内分屏阅读 + 右栏可折叠对话文件抽屉）
![浅色模式分屏阅读与文件抽屉](../assets/orca-workbench-light.png)

---

## 四、一键安装与快捷键

\`\`\`sh
orca plugin install https://github.com/${repoSlug}
\`\`\`
或在 **Orca → 设置 → 插件 → 从 Git 安装** 中填入 \`https://github.com/${repoSlug}\`。

- \`⌥⌘H\`：展开/收起右栏 **协同 | 简报** 看板
- \`⌥⌘P\`：全局模糊搜索项目、跨厂对话与文件
- \`⌥⌘B\`：0ms 透视切换统一项目树与原生 Orca Bots / 工作树列表
- \`Ctrl+\`\`：展开/收起中栏底部系统级/项目级 CLI 终端
`;
}

function exportStandaloneOrcaRepo({
  outDir = process.env.ORCA_STANDALONE_REPO_DIR || DEFAULT_OUT_DIR,
  repoSlug = "La5zY/orca-multi-harness-hub",
} = {}) {
  const resolvedOut = path.resolve(outDir);
  if (
    resolvedOut === ROOT ||
    resolvedOut === PLUGIN_DIR ||
    resolvedOut.startsWith(PLUGIN_DIR + path.sep) ||
    ROOT.startsWith(resolvedOut + path.sep)
  ) {
    throw new Error(`Refusing to export standalone Orca repository into overlapping workspace path: ${resolvedOut}`);
  }
  writeOrcaPluginToDisk();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  fs.mkdirSync(resolvedOut, { recursive: true });
  outDir = resolvedOut;

  // Clean managed directories while preserving `.git`
  for (const rel of [
    "assets",
    "docs",
    "mcp",
    "media",
    "native",
    "panel",
    "src",
    "terminal",
    "themes",
    "main.mjs",
    "orca-plugin.json",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    ".gitignore",
  ]) {
    fs.rmSync(path.join(outDir, rel), { recursive: true, force: true });
  }

  for (const dirName of ["assets", "mcp", "media", "native", "panel", "terminal", "themes"]) {
    const srcDir = path.join(PLUGIN_DIR, dirName);
    if (fs.existsSync(srcDir)) {
      copyDirRecursive(srcDir, path.join(outDir, dirName));
    }
  }
  fs.copyFileSync(path.join(PLUGIN_DIR, "main.mjs"), path.join(outDir, "main.mjs"));
  fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(outDir, "LICENSE"));
  if (fs.existsSync(path.join(ROOT, "CHANGELOG.md"))) {
    fs.copyFileSync(path.join(ROOT, "CHANGELOG.md"), path.join(outDir, "CHANGELOG.md"));
  }

  const baseManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "orca-plugin.json"), "utf8"));
  delete baseManifest.publisher;
  const standaloneManifest = {
    ...baseManifest,
    repository: `https://github.com/${repoSlug}`,
    homepage: `https://github.com/${repoSlug}`,
  };
  fs.writeFileSync(path.join(outDir, "orca-plugin.json"), JSON.stringify(standaloneManifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "README.md"), buildStandaloneBilingualReadme(pkg.version, repoSlug), "utf8");
  fs.mkdirSync(path.join(outDir, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "docs", "README.zh-CN.md"),
    buildStandaloneChineseGuide(pkg.version, repoSlug),
    "utf8"
  );
  fs.writeFileSync(path.join(outDir, ".gitignore"), ".DS_Store\nnode_modules/\n", "utf8");

  return { outDir, version: pkg.version, manifest: standaloneManifest };
}

if (require.main === module) {
  const positionalArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const res = exportStandaloneOrcaRepo({
    ...(positionalArg ? { outDir: path.resolve(positionalArg) } : {}),
  });
  console.log(`[OK] Exported standalone Orca plugin repository v${res.version} -> ${res.outDir}`);
}

module.exports = { exportStandaloneOrcaRepo };
