/**
 * 项目级统一共享记忆与跨模型协同上下文引擎（Project-First Shared Memory & Multi-Agent Synergy Hub）
 *
 * 设计动机（Why）：
 * Antigravity 读 `AGENTS.md` + `brain/<id>`、Codex 读 `AGENTS.md` + `~/.codex/memories`、
 * Claude Code 读 `CLAUDE.md` + `~/.claude/projects/<slug>/memory` —— 三家记忆原本彼此隔离。
 * 本模块以「Project（项目）」为最高组织单元，把项目规则、三家历史记忆、并行会话进展与交接记录
 * 实时汇聚到 `~/.multi-harness-hub/project-memory/<slug>/SHARED_MEMORY.md`（零污染 Git 工作区），
 * 并在任意模型新建 Continue / Handoff / Branch / Analyze 会话时自动双向同步与注入完整上下文。
 *
 * Project-level shared memory & cross-agent context builder uniting Antigravity, Codex, and Claude Code.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  HOME,
  atomicWriteTextSync,
  withFileLockSync,
  DEEP_READ_SESSION_TITLE,
  normalizePath,
  projectNameFromPath,
  cleanTitle,
  isOpenableFolder,
  isStandaloneScratchDir,
  isTooBroadDir,
  isPaperDocumentPath,
} = require("./types");
const { recordPathRemap, applyPathRemaps } = require("./fileTreeSync");
const {
  readDirectoryIdentity, readDataVolumeId, matchesProjectDirectory, readProjectAliases, resolveProjectAliasStorePath,
  readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology, remapCustomProjectOnDisk,
} = require("./projectFolderStore");
const { readFileHeadTailUtf8 } = require("./cache");
const { buildLiveSessionOrchestration, discoverMemoryNodes } = require("./sessionMonitor");
const { collectGitDiff, findGitRoot, resolveMainGitRepoRoot } = require("./git");
const {
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  listStudioArtifacts,
  getProjectTaskBoard,
} = require("./studioArtifacts");

const AUTO_SYNC_START = "<!-- HUB:AUTO-SYNC:START -->";
const AUTO_SYNC_END = "<!-- HUB:AUTO-SYNC:END -->";

const HARNESS_LABELS = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
};

const INTENT_META = {
  continue: {
    label: "Continue Work",
    shortPrefix: "Continue",
    allowWrite: true,
    directive:
      "Continue the implementation or writing seamlessly from the current project & target state below. Reuse completed work from peer agents, follow the shared project rules, and execute the next concrete steps directly.",
  },
  handoff: {
    label: "Cross-Agent Handoff",
    shortPrefix: "Handoff",
    allowWrite: true,
    directive:
      "Take over this task handoff in the shared project workspace. Review upstream agent progress, verify touched files against shared rules, and complete the handoff objective.",
  },
  branch: {
    label: "Parallel Branch Exploration",
    shortPrefix: "Branch",
    allowWrite: true,
    directive:
      "Work in this parallel branch/session while staying aligned with the shared project memory. Explore, implement, or refactor cleanly without breaking peer agent interfaces.",
  },
  analyze: {
    label: "Deep Analysis & Cross-Review",
    shortPrefix: "Analyze",
    allowWrite: false,
    directive:
      "Perform a high-signal architectural, code, or document analysis based on the shared project context: 1) Core findings, risks, or gaps; 2) Concrete trade-offs and alignment with project rules; 3) Actionable next-step plan.",
  },
  deepRead: {
    label: "Paper Deep Read",
    shortPrefix: "Deep Read",
    allowWrite: false,
    directive:
      "Provide a high-signal, no-fluff deep read of this paper or technical article covering: 1) Core technical breakthrough, mathematical mechanism, or key empirical claims; 2) Evolution and limitations compared with prior approaches; 3) Actionable takeaways for reproduction, engineering implementation, or follow-up research given the shared project memory.",
  },
};

// 为任意项目生成确定性的共享记忆存储路径（统一复用 `resolveProjectBucketDir`，兼容已删 Worktree 的 `RailPlacement` 溯源）
// Compute deterministic shared memory file & ledger paths under ~/.multi-harness-hub/project-memory
function resolveProjectMemoryPaths(projectPath, projectName = "", baseHome = HOME) {
  const { canonicalRoot, dir, memoryFile, ledgerFile } = resolveProjectBucketDir(
    projectPath,
    projectName,
    baseHome
  );
  return { canonicalRoot, dir, memoryFile, ledgerFile };
}

// 安全读取文本文件头部指定字符数（自动跳过含 NUL 字节的二进制文件）
function _readTextSlice(filePath, maxChars = 4200) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  const slice = readFileHeadTailUtf8(filePath, Math.min(maxChars * 3, 24 * 1024), 0);
  if (!slice?.head) return "";
  if (slice.head.includes("\0")) return "";
  const text = slice.head.trim();
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… [truncated]` : text;
}

// 去除 HTML 注释并把多行空白压缩为紧凑的单行摘要片段
function _compactSnippet(text, maxChars = 320) {
  const clean = String(text || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

// 读取项目的跨模型协同交接台账 / Read recent cross-agent coordination events for this project
function readProjectCoordinationLedger(projectPath, projectName = "", baseHome = HOME) {
  const { ledgerFile } = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
  if (!fs.existsSync(ledgerFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 追加一条跨模型协同事件（Continue / Handoff / Branch / Analyze）到项目共享台账
// Record a new cross-agent collaboration event in the project's shared ledger
function recordProjectCoordinationEvent(
  projectPath,
  event = {},
  { projectName = "", baseHome = HOME } = {}
) {
  const { dir, ledgerFile } = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
  fs.mkdirSync(dir, { recursive: true });
  const prev = readProjectCoordinationLedger(projectPath, projectName, baseHome);
  const entry = {
    id: `ev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    intent: String(event.intent || "continue"),
    targetKind: String(event.targetKind || "project"),
    targetLabel: cleanTitle(event.targetLabel || projectName || "Workspace", "Workspace", 80),
    fromHarness: String(event.fromHarness || ""),
    toHarness: String(event.toHarness || ""),
    branch: String(event.branch || ""),
    note: _compactSnippet(event.note || "", 200),
  };
  const next = [entry, ...prev].slice(0, 20);
  fs.writeFileSync(ledgerFile, JSON.stringify(next, null, 2) + "\n", "utf8");
  return entry;
}

// 从已有的 `SHARED_MEMORY.md` 中提取用户手写置顶的架构决策段落，自动刷新时原样保留绝不覆盖
function _extractPinnedSection(existingMd) {
  if (!existingMd || typeof existingMd !== "string") return "";
  const idx = existingMd.indexOf(AUTO_SYNC_START);
  const headerPart = idx !== -1 ? existingMd.slice(0, idx) : existingMd;
  const match = headerPart.match(/## Pinned Project Context & Architecture Notes\s*([\s\S]*)$/i);
  if (!match) return "";
  return match[1].trim();
}

// 复用 `discoverMemoryNodes` 采集该项目在三端的规则与历史记忆摘要，消除重复目录扫描
// Harvest project rules (`AGENTS.md` / `CLAUDE.md`) and reuse `discoverMemoryNodes` for vendor memories
function _collectProjectMemorySources({ projectPath, projectSessions = [], baseHome = HOME } = {}) {
  const root = resolveCanonicalProjectRoot(projectPath, baseHome) || normalizePath(projectPath);
  const rules = [];
  let domainGlossary = "";
  if (root && fs.existsSync(root)) {
    for (const fileName of ["AGENTS.md", "CLAUDE.md"]) {
      const fp = path.join(root, fileName);
      const txt = _readTextSlice(fp, 1800);
      if (txt) rules.push({ source: fileName, path: fp, content: txt });
    }
    // 借鉴 Tutti `CONTEXT.md` 约定：自动扫描项目领域术语词典与模块命名边界，防止多模型各自造词
    // Auto-harvest `CONTEXT.md` (or `docs/CONTEXT.md`) for shared domain glossary & naming conventions
    for (const relCtx of ["CONTEXT.md", path.join("docs", "CONTEXT.md")]) {
      const cfp = path.join(root, relCtx);
      const ctxt = _readTextSlice(cfp, 1800);
      if (ctxt) {
        domainGlossary = ctxt;
        break;
      }
    }
  }
  const sharedGlobalRules = path.join(baseHome, ".multi-harness-hub", "AGENTS.md");
  if (rules.length === 0 && fs.existsSync(sharedGlobalRules)) {
    const txt = _readTextSlice(sharedGlobalRules, 1200);
    if (txt) rules.push({ source: "Global AGENTS.md", path: sharedGlobalRules, content: txt });
  }

  const claudeDirs = new Set();
  if (root) claudeDirs.add(path.join(baseHome, ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"), "memory"));
  for (const s of projectSessions) {
    if (s?.harness === "claude" && s.filePath) claudeDirs.add(path.join(path.dirname(s.filePath), "memory"));
  }

  const memories = discoverMemoryNodes(root, projectSessions, baseHome)
    .filter((m) => m.scope === "memory" || m.scope === "artifact-mem")
    .map((m) => ({ label: `${m.sub} · ${m.title}`, path: m.filePath, snippet: m.snippet }));

  // 补充扫描预期的 Claude 项目记忆目录（即使当前尚未加载对应会话）
  for (const mDir of claudeDirs) {
    if (!fs.existsSync(mDir)) continue;
    try {
      const memFile = path.join(mDir, "MEMORY.md");
      if (fs.existsSync(memFile) && !memories.some((x) => x.path === memFile)) {
        const snippet = _compactSnippet(_readTextSlice(memFile, 900), 340);
        if (snippet) memories.unshift({ label: "Claude Memory · MEMORY.md", path: memFile, snippet });
      }
    } catch {}
  }

  return { root, rules, domainGlossary, memories, claudeDirs: Array.from(claudeDirs) };
}

// 同步刷新项目的统一 `SHARED_MEMORY.md`，并在已存在的 Claude 项目记忆目录中无损镜像一份共享摘要
// Synthesize & persist `SHARED_MEMORY.md` for a project (preserving user pinned notes & keeping Git clean)
function syncProjectSharedMemory({
  projectPath = "",
  projectName = "",
  projectSessions = [],
  baseHome = HOME,
  dryRun = false,
} = {}) {
  const { withFileLockSync, atomicWriteTextSync } = require("./types");
  const paths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
  if (!dryRun) {
    fs.mkdirSync(paths.dir, { recursive: true });
  }

  const displayProjName =
    projectName || projectNameFromPath(paths.canonicalRoot) || "Workspace Project";
  const existingMd = fs.existsSync(paths.memoryFile)
    ? fs.readFileSync(paths.memoryFile, "utf8")
    : "";
  const pinnedBody =
    _extractPinnedSection(existingMd) ||
    "<!-- Add permanent cross-agent architecture decisions, constraints, or conventions below. Multi-Harness Hub preserves this section across auto-syncs. -->";

  const { rules, domainGlossary, memories, claudeDirs } = _collectProjectMemorySources({
    projectPath: paths.canonicalRoot || projectPath,
    projectSessions,
    baseHome,
  });

  // 汇总当前项目下三家 Agent 的最新会话进展与改动文件
  // Summarize peer sessions across Antigravity, Codex, and Claude Code in this project
  const peerLines = [];
  for (const s of projectSessions.slice(0, 8)) {
    const mon = buildLiveSessionOrchestration({
      session: s,
      workspacePath: paths.canonicalRoot || projectPath,
      baseHome,
    });
    const hLabel = HARNESS_LABELS[s.harness] || s.harness;
    const stateTag =
      s.activityState === "running"
        ? "RUNNING"
        : s.activityState === "needs_you"
          ? "WAITING INPUT"
          : "RECENT";
    const branchTag = s.gitBranch && s.isWorktree ? ` · ⎇ ${s.gitBranch}` : "";
    const edited = (mon?.touchedFiles || [])
      .filter((f) => f.mode === "edited")
      .map((f) => `\`${f.name}\``)
      .slice(0, 5);
    const phaseDone = (mon?.checklist || []).filter((c) => c.status === "done").length;
    const phaseTotal = (mon?.checklist || []).length;
    const phaseTag = phaseTotal > 0 ? ` · ${phaseDone}/${phaseTotal} phases` : "";
    const summary = _compactSnippet(mon?.focusGoal || "", 140);
    peerLines.push(
      `- **[${hLabel}]** "${s.title}" (${stateTag}${branchTag}${phaseTag})` +
        (summary ? ` — ${summary}` : "") +
        (edited.length > 0 ? ` | Edited: ${edited.join(", ")}` : "")
    );
  }

  const ledger = readProjectCoordinationLedger(paths.canonicalRoot || projectPath, displayProjName, baseHome);
  const ledgerLines = ledger.slice(0, 8).map((ev) => {
    const iso = new Date(ev.ts).toISOString().replace("T", " ").slice(0, 16);
    const fromLbl = ev.fromHarness ? `${HARNESS_LABELS[ev.fromHarness] || ev.fromHarness} → ` : "";
    const toLbl = HARNESS_LABELS[ev.toHarness] || ev.toHarness || "Agent";
    const br = ev.branch ? ` (⎇ \`${ev.branch}\`)` : "";
    return `- \`${iso}\` · **${ev.intent.toUpperCase()}** (${fromLbl}${toLbl}) on \`${ev.targetLabel}\`${br}${ev.note ? `: ${ev.note}` : ""}`;
  });

  const mdLines = [
    `# Project Shared Memory · ${displayProjName}`,
    paths.canonicalRoot ? `> Workspace Root: \`${paths.canonicalRoot}\`` : `> Scope: ${displayProjName}`,
    `> Shared across **Antigravity · Codex · Claude Code** (auto-synced by Multi-Harness Hub)`,
    "",
    "## Pinned Project Context & Architecture Notes",
    pinnedBody,
    "",
    AUTO_SYNC_START,
    "## Consolidated Project Rules (`AGENTS.md` / `CLAUDE.md`)",
  ];

  if (rules.length === 0) {
    mdLines.push("- No project-local `AGENTS.md` or `CLAUDE.md` detected yet.");
  } else {
    for (const r of rules) {
      mdLines.push(`### From \`${r.source}\``, r.content, "");
    }
  }

  if (domainGlossary) {
    mdLines.push("## Domain Glossary & Naming Rules (`CONTEXT.md`)", domainGlossary, "");
  }

  const taskBoard = getProjectTaskBoard({
    projectPath: paths.canonicalRoot || projectPath,
    projectName: displayProjName,
    baseHome,
  });
  if (taskBoard.goal || (taskBoard.tasks && taskBoard.tasks.length > 0)) {
    mdLines.push("## Multi-Agent Goal & Task DAG");
    if (taskBoard.goal) mdLines.push(`> **Active Goal**: ${taskBoard.goal}`);
    for (const t of (taskBoard.tasks || []).slice(0, 16)) {
      const deps = t.dependsOn && t.dependsOn.length ? ` (after: ${t.dependsOn.join(", ")})` : "";
      mdLines.push(
        `- \`[${String(t.status || "proposed").toUpperCase()}]\` **${t.title}** (\`${t.id}\` → ${
          HARNESS_LABELS[t.assignee] || t.assignee
        }${deps})${t.resultSummary ? ` — ${t.resultSummary}` : ""}`
      );
    }
    mdLines.push("");
  }

  const studioItems = listStudioArtifacts({
    projectPath: paths.canonicalRoot || projectPath,
    projectName: displayProjName,
    baseHome,
  });
  if (studioItems.length > 0) {
    mdLines.push("## Shared Studio Deliverables (Slides · Canvas · Docs — `@` Referenceable)");
    for (const art of studioItems.slice(0, 12)) {
      mdLines.push(
        `- **[${art.kind.toUpperCase()}]** ${art.title} — \`${art.mentionUri}\` (Export: \`${art.exportPath}\`)`
      );
    }
    mdLines.push("");
  }

  mdLines.push("## Active & Recent Multi-Agent Sessions in This Project");
  if (peerLines.length === 0) {
    mdLines.push("- No prior agent sessions recorded in this project yet.");
  } else {
    mdLines.push(...peerLines);
  }

  if (memories.length > 0) {
    mdLines.push("", "## Cross-Harness Memory & Spec Highlights");
    for (const m of memories.slice(0, 6)) {
      mdLines.push(`- **${m.label}** (\`${m.path}\`): ${m.snippet}`);
    }
  }

  if (ledgerLines.length > 0) {
    mdLines.push("", "## Cross-Agent Coordination & Handoff Ledger", ...ledgerLines);
  }

  mdLines.push(AUTO_SYNC_END, "");
  let finalMd = mdLines.join("\n");
  if (!dryRun) {
    withFileLockSync(paths.memoryFile, () => {
      if (fs.existsSync(paths.memoryFile)) {
        try {
          const latestOnDisk = fs.readFileSync(paths.memoryFile, "utf8");
          const latestPinned = _extractPinnedSection(latestOnDisk);
          if (latestPinned && latestPinned !== pinnedBody) {
            finalMd = finalMd.replace(pinnedBody, () => latestPinned);
          }
        } catch {}
      }
      atomicWriteTextSync(paths.memoryFile, finalMd);
    });

    // 若该项目的 Claude memory 目录已存在，则无损同步一份 `hub-shared-project-memory.md`（不覆盖用户自己的 MEMORY.md）
    // Mirror into existing Claude project memory dir so Claude Code sees peer Antigravity/Codex context natively
    for (const cDir of claudeDirs) {
      if (fs.existsSync(cDir)) {
        try {
          atomicWriteTextSync(path.join(cDir, "hub-shared-project-memory.md"), finalMd);
        } catch {}
      }
    }
  }

  return {
    memoryFile: paths.memoryFile,
    canonicalRoot: paths.canonicalRoot,
    pinnedNotes: pinnedBody.replace(/<!--[\s\S]*?-->/g, "").trim(),
    rules,
    memories,
    peerLines,
    ledger,
  };
}

// 为任意目标（Project / Session / 代码文件 / Markdown 文档）和任意意图（Continue / Handoff / Branch / Analyze）生成高信噪比协同 Prompt
// Build a rich, structured collaborative prompt carrying Shared Project Memory + exact Target Context
async function buildCollaborativeActionPayload({
  intent = "continue", // "continue" | "handoff" | "branch" | "analyze"
  targetKind = "project", // "project" | "session" | "file"
  projectPath = "",
  projectName = "",
  projectSessions = [],
  sourceSession = null,
  targetFilePath = "",
  targetHarness = "antigravity",
  branchName = "",
  worktreePath = "",
  userNote = "",
  skipProjectMemoryWrite = false,
  baseHome = HOME,
} = {}) {
  const meta = INTENT_META[intent] || INTENT_META.continue;
  const effectiveProjectPath =
    normalizePath(projectPath) ||
    normalizePath(sourceSession?.projectPath || "") ||
    (targetFilePath ? findGitRoot(targetFilePath) || normalizePath(path.dirname(targetFilePath)) : "");
  const displayProj =
    projectName ||
    sourceSession?.projectName ||
    projectNameFromPath(effectiveProjectPath) ||
    "Project";

  const targetLabel =
    targetKind === "file" && targetFilePath
      ? path.basename(targetFilePath)
      : targetKind === "session" && sourceSession
        ? sourceSession.title || "Session"
        : displayProj;

  const isPaperRead =
    intent === "deepRead" ||
    (intent === "analyze" && targetKind === "file" && isPaperDocumentPath(targetFilePath));
  const effectiveMeta = isPaperRead ? INTENT_META.deepRead : meta;
  const sessionTitle = isPaperRead
    ? DEEP_READ_SESSION_TITLE
    : cleanTitle(`${effectiveMeta.shortPrefix} · ${targetLabel}`, effectiveMeta.label, 68);

  const shouldPersistMemory = Boolean(
    !skipProjectMemoryWrite &&
      !isPaperRead &&
      effectiveProjectPath &&
      (!isStandaloneScratchDir(effectiveProjectPath, baseHome) ||
       ((targetKind === "project" || sourceSession?.belongsToRealProject) &&
        !isStandaloneScratchDir(effectiveProjectPath, baseHome, { explicitProject: true }))) &&
      !isTooBroadDir(effectiveProjectPath, baseHome)
  );

  // 仅当目标属于真实 Project 时才把跨模型协同记录写进项目台账并刷新磁盘 SHARED_MEMORY.md；独立普通对话与持久精读绝不污染无关项目记忆
  if (shouldPersistMemory) {
    recordProjectCoordinationEvent(
      effectiveProjectPath,
      {
        intent: isPaperRead ? "deepRead" : intent,
        targetKind,
        targetLabel,
        fromHarness: sourceSession?.harness || "",
        toHarness: targetHarness,
        branch: branchName,
        note: userNote || effectiveMeta.label,
      },
      { projectName: displayProj, baseHome }
    );
  }

  const synced = shouldPersistMemory
    ? syncProjectSharedMemory({
        projectPath: effectiveProjectPath,
        projectName: displayProj,
        projectSessions,
        baseHome,
      })
    : { memoryFile: "", pinnedNotes: "", rules: [], peerLines: [], memories: [] };
  const sections = [
    `# [${effectiveMeta.label}] ${shouldPersistMemory ? `Project: ${displayProj}` : targetLabel}`,
    shouldPersistMemory && effectiveProjectPath
      ? `- **Project Root**: \`${worktreePath || effectiveProjectPath}\``
      : "",
    branchName ? `- **Active Branch / Worktree**: \`${branchName}\`${worktreePath ? ` (isolated worktree synced from \`${effectiveProjectPath}\`)` : ""}` : "",
    synced.memoryFile
      ? `- **Shared Project Memory File**: \`${synced.memoryFile}\` (shared across Antigravity, Codex, and Claude Code)`
      : "",
  ].filter(Boolean);

  // 1. 注入用户置顶项目笔记与跨工具规则摘要（让 Claude 自动获得 AGENTS.md，让 Codex/AGY 自动获得 CLAUDE.md）
  // 1. Inject pinned project notes & unified rules so rules are never lost across vendors
  if (synced.pinnedNotes) {
    sections.push("", "## Pinned Project Shared Memory", synced.pinnedNotes.slice(0, 1400));
  }
  if (synced.rules.length > 0) {
    sections.push(
      "",
      "## Project Rules & Conventions (Synced Across All Agents)",
      ...synced.rules.map((r) => `### ${r.source}\n${r.content.slice(0, 1200)}`)
    );
  }

  // 2. 注入同项目下其他智能体会话与跨端记忆摘要，实现真正的多智能体协同感知
  // 2. Inject peer agent activity & cross-harness memory highlights in this project
  if (synced.peerLines.length > 0) {
    sections.push(
      "",
      "## Peer Agent Sessions in This Project (Shared Awareness)",
      ...synced.peerLines.slice(0, 5)
    );
  }
  if (synced.memories.length > 0) {
    sections.push(
      "",
      "## Cross-Harness Memory Highlights",
      ...synced.memories.slice(0, 4).map((m) => `- **${m.label}**: ${m.snippet}`)
    );
  }

  // 3. 按具体触发对象（Session / 代码文件 / Markdown 文件 / Project）精准提取上下文
  // 3. Extract target-specific deep context (`session` vs `file` vs `project`)
  if (targetKind === "session" && sourceSession) {
    const mon = buildLiveSessionOrchestration({
      session: sourceSession,
      workspacePath: effectiveProjectPath,
      baseHome,
    });
    const srcVendor = HARNESS_LABELS[sourceSession.harness] || sourceSession.harness;
    const prompts = (mon?.timeline || []).filter((t) => t.kind === "user_prompt").map((t) => t.text);
    const replies = (mon?.timeline || []).filter((t) => t.kind === "agent_reply").map((t) => t.text);
    const editedFiles = (mon?.touchedFiles || []).filter((f) => f.mode === "edited");
    const readFiles = (mon?.touchedFiles || []).filter((f) => f.mode !== "edited");

    sections.push(
      "",
      `## Source Session Context (${srcVendor} · "${sourceSession.title}")`
    );
    if (prompts.length > 0) {
      sections.push(`- **Original User Goal**: ${prompts[prompts.length - 1]}`);
    }
    if (mon?.focusGoal) {
      sections.push(`- **Latest Focus**: ${mon.focusGoal}`);
    }
    if (Array.isArray(mon?.checklist) && mon.checklist.length > 0) {
      sections.push(
        "- **Task Checklist Progress**:",
        ...mon.checklist.map(
          (c) => `  - [${c.status === "done" ? "x" : c.status === "in_progress" ? "/" : " "}] ${c.title}`
        )
      );
    }
    if (Array.isArray(mon?.subagents) && mon.subagents.length > 0) {
      sections.push(
        "- **Spawned Subagent Reports**:",
        ...mon.subagents
          .slice(0, 4)
          .map((sb) => `  - **${sb.name}** (${sb.role}): ${_compactSnippet(sb.report || sb.prompt, 200)}`)
      );
    }
    if (replies.length > 0) {
      sections.push(`- **Latest Agent Summary**:\n> ${replies[replies.length - 1]}`);
    }
    if (editedFiles.length > 0) {
      sections.push(`- **Modified Files**: ${editedFiles.map((f) => `\`${f.path}\``).join(", ")}`);
    } else if (readFiles.length > 0) {
      sections.push(`- **Inspected Files**: ${readFiles.slice(0, 6).map((f) => `\`${f.path}\``).join(", ")}`);
    }

    const repoRoot = sourceSession.gitRepoRoot || findGitRoot(effectiveProjectPath);
    if (repoRoot && editedFiles.length > 0) {
      const diffRes = await collectGitDiff({
        repoRoot,
        filePaths: editedFiles.map((f) => f.path).slice(0, 6),
        maxChars: 3600,
      });
      if (diffRes.ok && !diffRes.fallbackLatestCommit) {
        sections.push("", "### Uncommitted Git Diff from Source Session", diffRes.diffText);
      }
    }
  } else if (targetKind === "file" && targetFilePath) {
    const normFp = normalizePath(targetFilePath);
    const ext = path.extname(normFp).replace(/^\./, "").toLowerCase();
    const isMarkdown = ext === "md" || ext === "mdx";
    const fileExcerpt = _readTextSlice(normFp, isMarkdown ? 6000 : 4500);

    // 追踪项目内最近触碰过该文件的会话来源 / Identify peer sessions that touched this file
    const touchingSessions = projectSessions.filter((s) =>
      (s.files || []).some((f) => normalizePath(f.path) === normFp)
    );

    sections.push(
      "",
      `## Target ${isMarkdown ? "Markdown Document / Spec" : "Source File"}: \`${normFp}\``
    );
    if (touchingSessions.length > 0) {
      sections.push(
        `- **Recent Agent Provenance**: Touched by ${touchingSessions
          .slice(0, 3)
          .map((s) => `${HARNESS_LABELS[s.harness] || s.harness} ("${s.title}")`)
          .join(", ")}`
      );
    }
    if (fileExcerpt) {
      sections.push("", `### File Content (\`${path.basename(normFp)}\`)`, `\`\`\`${ext || "text"}`, fileExcerpt, "```");
    } else if (ext === "pdf" || isPaperRead) {
      // PDF 等二进制论文无法直接当 UTF-8 截断嵌入文本，显式指示 Agent 调用原生文件/PDF 读取工具直接精读原件
      // For binary PDF papers, explicitly instruct the agent to inspect the exact file path via its native PDF/file reader
      sections.push(
        "",
        `### Paper File Attachment`,
        `- Please read the full paper directly from local path: \`${normFp}\``
      );
    }

    const repoRoot = findGitRoot(normFp);
    if (repoRoot) {
      const diffRes = await collectGitDiff({
        repoRoot,
        filePaths: [normFp],
        maxChars: 3000,
      });
      if (diffRes.ok && !diffRes.fallbackLatestCommit) {
        sections.push("", "### Uncommitted Git Diff on Target File", diffRes.diffText);
      }
    }
  } else {
    const repoRoot = findGitRoot(effectiveProjectPath);
    if (repoRoot) {
      const diffRes = await collectGitDiff({ repoRoot, maxChars: 3200 });
      if (diffRes.ok && diffRes.filesSummary?.length > 0) {
        sections.push(
          "",
          `## Active Repository Changes (${diffRes.branch})`,
          `- Changed files: ${diffRes.filesSummary.join(", ")}`
        );
      }
    }
  }

  // 4. 附加协同动作说明与用户补充要求
  sections.push("", "## Collaboration Directive", effectiveMeta.directive);
  if (userNote && userNote.trim()) {
    sections.push("", `**User Instruction**: ${userNote.trim()}`);
  }

  return {
    prompt: sections.join("\n"),
    sessionTitle,
    isPaperRead,
    allowWorkspaceWrite: effectiveMeta.allowWrite,
    memoryFile: synced.memoryFile,
    effectiveProjectPath: worktreePath || effectiveProjectPath,
  };
}

// 为单个项目生成全部关联的别名索引键（覆盖规范根目录路径、统一项目 ID 与各厂商底层 rawId）
function buildProjectAliasKeys(
  { projectId = "", projectPath = "", backingProjects = [] } = {},
  baseHome = HOME
) {
  const isCaseInsensitive = process.platform === "darwin" || process.platform === "win32";
  const keys = new Set();
  const normalized = normalizePath(projectPath);
  const key = isCaseInsensitive ? normalized.toLowerCase() : normalized;
  const mainRoot = projectId === `proj:path:${key}` ? normalized
    : resolveCanonicalProjectRoot(projectPath, baseHome) || normalized;
  // 像 ~/Documents、~/Desktop 这种系统级大目录不是单一代码仓，不能用路径别名把不同模型的项目名绑死在一起
  if (mainRoot && !isTooBroadDir(mainRoot, baseHome)) {
    keys.add(`path:${isCaseInsensitive ? mainRoot.toLowerCase() : mainRoot}`);
  }
  if (projectId) {
    keys.add(`id:${projectId}`);
  }
  if (Array.isArray(backingProjects)) {
    for (const bp of backingProjects) {
      if (bp?.harness && bp?.rawId) keys.add(`raw:${bp.harness}:${bp.rawId}`);
    }
  }
  return Array.from(keys);
}

// 写入项目自定义显示名别名，使同一项目在三家模型下保持统一命名
function writeProjectAlias({
  projectId = "",
  projectPath = "",
  backingProjects = [],
  newName = "",
  baseHome = HOME,
} = {}) {
  const clean = String(newName || "").replace(/\s+/g, " ").trim();
  if (!clean) return false;
  const keys = buildProjectAliasKeys({ projectId, projectPath, backingProjects }, baseHome);
  if (keys.length === 0) return false;
  const fp = resolveProjectAliasStorePath(baseHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  return withFileLockSync(fp, () => {
    const prev = readProjectAliases(baseHome);
    for (const k of keys) prev[k] = { name: clean, updatedAt: Date.now() };
    atomicWriteTextSync(fp, JSON.stringify(prev, null, 2) + "\n");
    return true;
  });
}

// 删除指定项目在全局别名表中的所有自定义名称记录
function deleteProjectAlias({
  projectId = "",
  projectPath = "",
  backingProjects = [],
  baseHome = HOME,
} = {}) {
  const fp = resolveProjectAliasStorePath(baseHome);
  if (!fs.existsSync(fp)) return false;
  const keys = buildProjectAliasKeys({ projectId, projectPath, backingProjects }, baseHome);
  if (keys.length === 0) return false;
  return withFileLockSync(fp, () => {
    const prev = readProjectAliases(baseHome);
    if (!keys.some(k => k in prev)) return false;
    for (const k of keys) delete prev[k];
    atomicWriteTextSync(fp, JSON.stringify(prev, null, 2) + "\n");
    return true;
  });
}

// 项目改名后级联更新共享记忆 `SHARED_MEMORY.md` 与 Claude 侧镜像摘要（保留用户手写 Pinned 段落与历史台账）
// Cascade project rename into `SHARED_MEMORY.md` and Claude's mirrored shared memory file without losing pinned notes
function cascadeProjectRenameToMemory({
  projectPath = "",
  oldName = "",
  newName = "",
  projectSessions = [],
  baseHome = HOME,
} = {}) {
  const clean = String(newName || "").replace(/\s+/g, " ").trim();
  if (!clean) return;
  const oldPaths = oldName ? resolveProjectMemoryPaths(projectPath, oldName, baseHome) : null;
  const newPaths = resolveProjectMemoryPaths(projectPath, clean, baseHome);

  if (
    oldPaths &&
    oldPaths.dir !== newPaths.dir &&
    fs.existsSync(oldPaths.dir) &&
    !fs.existsSync(newPaths.dir)
  ) {
    try {
      fs.renameSync(oldPaths.dir, newPaths.dir);
    } catch {}
  }

  const root = newPaths.canonicalRoot;
  const expectedClaudeMirrored = root
    ? path.join(
        baseHome,
        ".claude",
        "projects",
        root.replace(/[^a-zA-Z0-9]/g, "-"),
        "memory",
        "hub-shared-project-memory.md"
      )
    : "";

  if (
    fs.existsSync(newPaths.memoryFile) ||
    (expectedClaudeMirrored && fs.existsSync(expectedClaudeMirrored))
  ) {
    syncProjectSharedMemory({
      projectPath: root || projectPath,
      projectName: clean,
      projectSessions,
      baseHome,
    });
  }
}

/* ---- 全局项目拓扑台账（支持任意文件夹独立成项、跨项目抽离/迁移对话、隐藏空壳项目） ---- */
/* ---- Global Project Topology Ledger (custom independent projects, session re-homing & empty-bucket hiding) ---- */

// 检查上下文是否是独立对话目录，同时尊重用户登记在 Codex 工作目录下的真实项目。
function isStandaloneProjectContext(folder, baseHome = HOME) {
  if (!isStandaloneScratchDir(folder, baseHome)) return false;
  if (isStandaloneScratchDir(folder, baseHome, { explicitProject: true })) return true;
  const root = resolveCanonicalProjectRoot(folder, baseHome) || normalizePath(folder);
  const key = process.platform === "darwin" || process.platform === "win32" ? root.toLowerCase() : root;
  const record = readProjectTopology(baseHome).customProjects[key];
  return !record || !isOpenableFolder(record.path) ||
    Boolean(record.diskIdentity && !matchesProjectDirectory(record, record.path));
}

// 把已启用模型明确建过的本地项目登记到全局；重新扫描不会撤销用户隐藏或覆盖手动编辑。
function rememberModelProjects(projects, baseHome = HOME) {
  const snapshot = readProjectTopology(baseHome);
  const candidates = new Map();
  const renamed = new Map();
  const knownProjects = Object.values(snapshot.customProjects);
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  for (const project of projects) {
    if (project.isVirtual || !project.path || !project.rawId || String(project.rawId).startsWith("ws:")) continue;
    const folder = applyPathRemaps(project.path, baseHome);
    const folderKey = insensitive ? folder.toLowerCase() : folder;
    const previous = snapshot.customProjects[folderKey];
    const source = project.harness + ":" + project.rawId;
    if (previous) {
      const nativeName = project.name === projectNameFromPath(project.path)
        ? projectNameFromPath(folder) : project.name;
      if (nativeName && previous.name !== nativeName && previous.modelSource === source &&
          matchesProjectDirectory(previous, folder)) {
        renamed.set(folderKey, { previous, nativeName });
      }
      continue;
    }
    if (!isOpenableFolder(folder) || isTooBroadDir(folder, baseHome) ||
        isStandaloneScratchDir(folder, baseHome, { explicitProject: project.harness !== "claude" })) continue;
    const gitRoot = findGitRoot(folder);
    const mainRoot = gitRoot && resolveMainGitRepoRoot(gitRoot, baseHome);
    const root = mainRoot && mainRoot !== gitRoot ? mainRoot : folder;
    const key = insensitive ? root.toLowerCase() : root;
    if (snapshot.customProjects[key] || snapshot.hiddenProjects.includes(`proj:path:${key}`) ||
        snapshot.hiddenProjects.includes(key) || candidates.has(key)) continue;
    const diskIdentity = readDirectoryIdentity(root);
    if (!diskIdentity || knownProjects.some(r => matchesProjectDirectory(r, root, diskIdentity))) continue;
    const diskVolumeId = readDataVolumeId(diskIdentity);
    candidates.set(key, {
      path: root, name: project.name || projectNameFromPath(root), diskIdentity, modelSource: source,
      ...(diskVolumeId ? { diskVolumeId } : {}),
      createdAt: Date.now(), updatedAt: Number(project.updatedAt) || 0,
    });
    knownProjects.push(candidates.get(key));
  }
  if (!candidates.size && !renamed.size) return;
  _mutateProjectTopology(baseHome, (latest) => {
    let changed = false;
    for (const [key, { previous, nativeName }] of renamed) {
      const current = latest.customProjects[key];
      if (current?.modelSource !== previous.modelSource || current?.name !== previous.name ||
          current?.diskIdentity !== previous.diskIdentity || !matchesProjectDirectory(current, current.path)) continue;
      current.name = nativeName;
      changed = true;
    }
    const currentProjects = Object.values(latest.customProjects);
    for (const [key, record] of candidates) {
      if (latest.customProjects[key] || latest.hiddenProjects.includes(key) ||
          latest.hiddenProjects.includes(`proj:path:${key}`) || !matchesProjectDirectory(record, record.path) ||
          currentProjects.some(r => matchesProjectDirectory(r, record.path, record.diskIdentity))) continue;
      latest.customProjects[key] = record;
      changed = true;
    }
    return changed;
  });
}

// 将本机任意文件夹注册为顶层独立 Project（无需切换 VS Code 当前打开窗口，同时可选写入统一项目显示名）
// Register any local folder on the machine as a top-level independent Project without reloading VS Code's workspace
function registerCustomProject({ projectPath, name = "", baseHome = HOME } = {}) {
  let norm = normalizePath(projectPath);
  if (!path.isAbsolute(norm) || !isOpenableFolder(norm)) {
    return { ok: false, error: `Directory does not exist: ${projectPath || ""}` };
  }
  if (isStandaloneScratchDir(norm, baseHome, { explicitProject: true }) || isTooBroadDir(norm, baseHome)) {
    return { ok: false, error: `Cannot register standalone scratch or broad system directory as a Project: ${norm}` };
  }
  const diskIdentity = readDirectoryIdentity(norm);
  const catalog = readProjectTopology(baseHome);
  const known = diskIdentity && Object.values(catalog.customProjects).find((entry) => matchesProjectDirectory(entry, norm, diskIdentity));
  if (known && known.path !== norm) {
    if (readDirectoryIdentity(known.path) === diskIdentity) norm = known.path;
    else if (!recordPathRemap(known.path, norm, baseHome, diskIdentity, known.diskIdentity)) {
      return { ok: false, error: `Could not confirm project move: ${norm}` };
    }
  }
  const typedName = String(name || "").replace(/\s+/g, " ").trim();
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const key = isCI ? norm.toLowerCase() : norm;
  const now = Date.now();
  let cleanName;
  const registered = _mutateProjectTopology(baseHome, (topo) => {
    const previous = topo.customProjects[key];
    if (readDirectoryIdentity(norm) !== diskIdentity ||
        (previous?.diskIdentity && !matchesProjectDirectory(previous, norm, diskIdentity))) return false;
    const diskVolumeId = readDataVolumeId(diskIdentity);
    cleanName = typedName || previous?.name || projectNameFromPath(norm);
    topo.customProjects[key] = {
      ...previous, path: norm, diskIdentity: diskIdentity || previous?.diskIdentity || "",
      ...(diskVolumeId ? { diskVolumeId } : {}),
      name: cleanName, createdAt: previous?.createdAt || now, updatedAt: now,
    };
    topo.hiddenProjects = (topo.hiddenProjects || []).filter(
      (h) => h !== `proj:path:${key}` && h !== key
    );
    return true;
  });
  if (!registered) return { ok: false, error: `A different project previously used this path. Add its moved folder first: ${norm}` };

  if (typedName && cleanName !== projectNameFromPath(norm)) {
    writeProjectAlias({
      projectId: `proj:path:${key}`,
      projectPath: norm,
      newName: cleanName,
      baseHome,
    });
  }
  return { ok: true, projectId: `proj:path:${key}`, projectPath: norm, name: cleanName };
}

// 以持久磁盘身份在已知项目父目录中查找移动后的目录，窗口关闭期间的移动亦可恢复。
function syncProjectFoldersOnDisk(baseHome = HOME, nativeProjects = []) {
  let topo = readProjectTopology(baseHome);
  const records = Object.values(topo.customProjects);
  const parents = new Set(records.map(r => path.dirname(r.path)));
  for (const p of nativeProjects) if (!p.isVirtual && p.path && path.isAbsolute(p.path)) parents.add(path.dirname(p.path));
  let index;
  const identities = new Map();
  // 每轮同步只读取一次同一路径的磁盘身份。
  const identify = folder => {
    if (!identities.has(folder)) identities.set(folder, readDirectoryIdentity(folder));
    return identities.get(folder);
  };
  const upgrades = new Map();
  const moves = [];
  for (const rec of records.sort((a, b) => a.path.length - b.path.length)) {
    let origin = rec.path;
    for (const [from, to] of moves) {
      if (origin.startsWith(from + path.sep)) origin = to + origin.slice(from.length);
    }
    const identity = identify(origin);
    const matches = matchesProjectDirectory(rec, origin, identity);
    const volumeId = readDataVolumeId(identity);
    const needsUpgrade = identity !== rec.diskIdentity || (volumeId && !rec.diskVolumeId);
    if (identity && (!rec.diskIdentity || (matches && needsUpgrade))) {
      upgrades.set(origin, { previous: rec.diskIdentity, previousVolume: rec.diskVolumeId, identity, volumeId });
    }
    if (!rec.diskIdentity) continue;
    if (matches) {
      // Native realpath also exposes casing-only renames on case-insensitive volumes.
      let actual;
      try { actual = fs.realpathSync.native(origin); } catch { continue; }
      const originalName = path.basename(origin);
      const actualName = path.basename(actual);
      if (actualName !== originalName && actualName.toLowerCase() === originalName.toLowerCase()) {
        const destination = path.join(path.dirname(origin), actualName);
        if (readDirectoryIdentity(destination) === identity &&
            recordPathRemap(origin, destination, baseHome, identity, rec.diskIdentity)) moves.push([origin, destination]);
      }
      continue;
    }
    const mapped = applyPathRemaps(origin, baseHome);
    if (mapped !== origin && matchesProjectDirectory(rec, mapped, identify(mapped))) {
      if (recordPathRemap(origin, mapped, baseHome, identify(mapped), rec.diskIdentity)) moves.push([origin, mapped]);
      continue;
    }
    if (!index) {
      index = new Map();
      for (const parent of parents) {
        let entries;
        try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(parent, entry.name);
          const id = identify(candidate);
          if (!id) continue;
          const key = id.slice(id.indexOf(":") + 1);
          if (!index.has(key)) index.set(key, new Set());
          index.get(key).add(candidate);
        }
      }
    }
    const key = rec.diskIdentity.slice(rec.diskIdentity.indexOf(":") + 1);
    const candidates = [...(index.get(key) || [])].filter(p => matchesProjectDirectory(rec, p, identify(p)));
    if (candidates.length !== 1) continue;
    const [dest] = candidates;
    const destinationIdentity = readDirectoryIdentity(dest);
    if (!matchesProjectDirectory(rec, dest, destinationIdentity)) continue;
    if (origin !== dest && recordPathRemap(origin, dest, baseHome, destinationIdentity, rec.diskIdentity)) moves.push([origin, dest]);
  }
  if (upgrades.size) _mutateProjectTopology(baseHome, latest => {
    let dirty = false;
    for (const rec of Object.values(latest.customProjects)) {
      const prev = upgrades.get(rec.path);
      if (prev && rec.diskIdentity === prev.previous && rec.diskVolumeId === prev.previousVolume &&
          readDirectoryIdentity(rec.path) === prev.identity && readDataVolumeId(prev.identity) === prev.volumeId) {
        rec.diskIdentity = prev.identity;
        if (prev.volumeId) rec.diskVolumeId = prev.volumeId;
        dirty = true;
      }
    }
    return dirty;
  });
  if (moves.length || upgrades.size) topo = readProjectTopology(baseHome);
  const unavailable = [];
  const unavailableKeys = new Set();
  for (const [key, rec] of Object.entries(topo.customProjects)) {
    if (rec.diskIdentity && !matchesProjectDirectory(rec, rec.path, identify(rec.path))) {
      unavailable.push(rec.path);
      unavailableKeys.add(key);
      delete topo.customProjects[key];
    }
  }
  if (unavailable.length) {
    const insensitive = process.platform === "darwin" || process.platform === "win32";
    for (const ov of Object.values(topo.sessionOverrides)) {
      let root = normalizePath(ov.projectPath || "");
      if (insensitive) root = root.toLowerCase();
      // 最近的独立项目决定归属；其上层项目离线不会影响仍在的子项目。
      while (root && !topo.customProjects[root]) {
        if (unavailableKeys.has(root)) {
          ov.standalone = true;
          break;
        }
        const parent = path.dirname(root);
        if (parent === root) break;
        root = parent;
      }
    }
  }
  return { ...topo, unavailableProjectPaths: unavailable };
}

// 归档隐藏项目（写入 hiddenProjects 并移除自定义置顶注册，支持空壳项目或选择「仅归档隐藏」时持久化生效）
// Persist hidden project markers in `project-topology.json` when user selects "Archive Chats & Hide Project"
function hideProjectInTopology({ projectId = "", projectPath = "", baseHome = HOME } = {}) {
  const norm = normalizePath(projectPath);
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const key = norm ? (isCI ? norm.toLowerCase() : norm) : "";

  return Boolean(
    _mutateProjectTopology(baseHome, (topo) => {
      const hidden = new Set(topo.hiddenProjects || []);
      let changed = false;
      if (projectId && !hidden.has(projectId)) {
        hidden.add(projectId);
        changed = true;
      }
      if (norm) {
        for (const token of [`proj:path:${key}`, key]) {
          if (!hidden.has(token)) {
            hidden.add(token);
            changed = true;
          }
        }
        if (topo.customProjects[key]) {
          delete topo.customProjects[key];
          changed = true;
        }
      }
      if (changed) topo.hiddenProjects = Array.from(hidden);
      return changed;
    })
  );
}

// 将任意会话（Antigravity / Codex / Claude）抽离到独立新项目、迁移到另一项目，或移出为独立无项目会话（projectPath = ""）
// Re-home any session to an independent Project, move it between Projects, or detach to standalone Conversations (`projectPath = ""`)
function assignSessionToProject({
  harness,
  sessionId,
  projectPath = "",
  projectName = "",
  baseHome = HOME,
} = {}) {
  const hid = String(harness || "").trim();
  const sid = String(sessionId || "").trim();
  if (!hid || !sid) return { ok: false, error: "Missing harness or sessionId" };

  let normPath = projectPath ? normalizePath(projectPath) : "";
  if (normPath && !isOpenableFolder(normPath)) {
    return { ok: false, error: `Target project directory does not exist: ${normPath}` };
  }

  if (normPath && isStandaloneScratchDir(normPath, baseHome, { explicitProject: true })) {
    return { ok: false, error: "Select a project folder outside the reserved conversation directory" };
  }

  const sKey = `${hid}:${sid}`;
  const cleanName =
    String(projectName || "").replace(/\s+/g, " ").trim() ||
    (normPath ? projectNameFromPath(normPath) : "");

  if (normPath) {
    const mainRoot = resolveMainGitRepoRoot(normPath, baseHome);
    const isLinkedWorktree =
      Boolean(mainRoot && mainRoot !== normPath && findGitRoot(normPath) === normPath);
    if (!isLinkedWorktree && !isTooBroadDir(normPath, baseHome)) {
      const defaultFolderName = projectNameFromPath(normPath);
      const explicitAlias = cleanName && cleanName !== defaultFolderName ? cleanName : "";
      const registered = registerCustomProject({ projectPath: normPath, name: explicitAlias, baseHome });
      if (!registered.ok) return registered;
      normPath = registered.projectPath;
    }
  }
  _mutateProjectTopology(baseHome, (topo) => {
    topo.sessionOverrides[sKey] = {
      projectPath: normPath,
      projectName: cleanName,
      standalone: !normPath,
      updatedAt: Date.now(),
    };
    return true;
  });

  return {
    ok: true,
    sessionKey: sKey,
    projectPath: normPath,
    projectName: cleanName,
  };
}

// 取消注册用户手动添加的独立项目，并同步清理绑定到该目录的会话覆盖记录
function unregisterCustomProject(projectPath, baseHome = HOME) {
  const norm = normalizePath(projectPath);
  if (!norm) return false;
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const key = isCI ? norm.toLowerCase() : norm;
  return Boolean(
    _mutateProjectTopology(baseHome, (topo) => {
      let changed = false;
      if (topo.customProjects[key]) {
        delete topo.customProjects[key];
        changed = true;
      }
      for (const [sKey, ov] of Object.entries(topo.sessionOverrides)) {
        const ovNorm = normalizePath(ov?.projectPath || "");
        const ovKey = isCI ? ovNorm.toLowerCase() : ovNorm;
        if (ovKey && ovKey === key) {
          delete topo.sessionOverrides[sKey];
          changed = true;
        }
      }
      return changed;
    })
  );
}

module.exports = {
  INTENT_META,
  resolveProjectMemoryPaths,
  readProjectCoordinationLedger,
  recordProjectCoordinationEvent,
  syncProjectSharedMemory,
  buildCollaborativeActionPayload,
  resolveProjectAliasStorePath,
  buildProjectAliasKeys,
  readProjectAliases,
  writeProjectAlias,
  deleteProjectAlias,
  cascadeProjectRenameToMemory,
  resolveProjectTopologyStorePath,
  readProjectTopology,
  registerCustomProject,
  rememberModelProjects,
  isStandaloneProjectContext,
  unregisterCustomProject,
  remapCustomProjectOnDisk,
  readDirectoryIdentity,
  syncProjectFoldersOnDisk,
  hideProjectInTopology,
  assignSessionToProject,
};
