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

const { withoutMarkupComments } = require("./markupText");
const fs = require("node:fs");
const childProcess = require("node:child_process");
const path = require("node:path");
const {
  HOME,
  normalizePath,
  projectNameFromPath,
  isOpenableFolder,
  isStandaloneScratchDir,
  isTooBroadDir,
} = require("./workspacePaths");
const { DEEP_READ_SESSION_TITLE } = require("./dedicatedChatSessions");
const { cleanTitle } = require("./sessionRecords");
const { isPaperDocumentPath } = require("./sessionFiles");
const { atomicWriteTextSync, withFileLockSync, readJsonStore, atomicMutateJsonSync } = require("./fileStore");
const { recordPathRemap, applyPathRemaps, readPathRemapStore, resolvePathRemapStorePath } = require("./fileTreeSync");
const {
  readDirectoryIdentity, readDataVolumeId, matchesProjectDirectory, locateMovedDataDirectory, readProjectAliases, mutateProjectAliases, resolveProjectAliasStorePath,
  readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology, remapCustomProjectOnDisk,
  projectBucketLocation,
} = require("./projectFolderStore");
const { readFileHeadTailUtf8, statToken } = require("./fileChangeCache");
const { querySqliteRows, mutateSqlite } = require("./sqlite");
const { buildLiveSessionOrchestration, discoverMemoryNodes } = require("./sessionMonitor");
const { collectGitDiff, findGitRoot, resolveMainGitRepoRoot } = require("./gitWorkspace");
const {
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  listStudioArtifacts,
} = require("./studioArtifacts");
const {
  readConsistentSquadSnapshot,
  formatCharterMarkdownSection,
} = require("./collaborationCharter");

const AUTO_SYNC_START = "<!-- HUB:AUTO-SYNC:START -->";
const AUTO_SYNC_END = "<!-- HUB:AUTO-SYNC:END -->";
const RULES_HEADING = "## Consolidated Project Rules (`AGENTS.md` / `CLAUDE.md`)";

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
  const { canonicalRoot, dir, memoryFile, ledgerFile, recoveryDir } = resolveProjectBucketDir(
    projectPath,
    projectName,
    baseHome
  );
  return { canonicalRoot, dir, memoryFile, ledgerFile, ...(recoveryDir ? { recoveryDir } : {}) };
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
  const clean = withoutMarkupComments(String(text || ""))
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

// 读取项目的跨模型协同交接台账 / Read recent cross-agent coordination events for this project
function readProjectCoordinationLedger(projectPath, projectName = "", baseHome = HOME) {
  const { ledgerFile } = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
  return readJsonStore(ledgerFile, []);
}

// 追加一条跨模型协同事件（Continue / Handoff / Branch / Analyze）到项目共享台账
// Record a new cross-agent collaboration event in the project's shared ledger
function recordProjectCoordinationEvent(
  projectPath,
  event = {},
  { projectName = "", baseHome = HOME } = {}
) {
  const { ledgerFile } = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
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
  atomicMutateJsonSync(ledgerFile, [], previous => [entry, ...previous].slice(0, 20));
  return entry;
}

// 从已有的 `SHARED_MEMORY.md` 中提取用户手写置顶的架构决策段落，自动刷新时原样保留绝不覆盖
function _extractPinnedSection(existingMd) {
  if (!existingMd || typeof existingMd !== "string") return null;
  const heading = /## Pinned Project Context & Architecture Notes/i.exec(existingMd);
  if (!heading) return null;
  return pinnedMarkdown(existingMd.slice(heading.index + heading[0].length));
}

// 手动交接只取已保存的置顶段。预览不执行项目同步，也不采集其他助手的记忆和规则。
function readProjectPinsForPreview(projectPath, baseHome = HOME) {
  const canonicalRoot = resolveCanonicalProjectRoot(projectPath, baseHome);
  if (!canonicalRoot || canonicalRoot !== normalizePath(projectPath)) {
    throw Error("Target project changed. Reopen the project before adding pins.");
  }
  const { dir } = projectBucketLocation(canonicalRoot, "", baseHome);
  const memoryFile = path.join(dir, "SHARED_MEMORY.md");
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(memoryFile, { throwIfNoEntry: false })?.isFile()) {
    throw Error("No current shared memory file found. For older projects, paste selected notes manually.");
  }
  const head = readFileHeadTailUtf8(memoryFile, 64 * 1024, 0)?.head?.replace(/\r\n/g, "\n") || "";
  if (head.split("\n", 2)[1] !== "> Workspace Root: `" + canonicalRoot + "`") {
    throw Error("Shared memory does not identify this target project. Review SHARED_MEMORY.md manually.");
  }
  if (!head.includes("\n" + AUTO_SYNC_START + "\n" + RULES_HEADING)) {
    throw Error("Cannot identify the pinned section. Review SHARED_MEMORY.md manually.");
  }
  return pinnedMarkdown(_extractPinnedSection(head) || "", true);
}

// 保存时保留手写原文，注入时只隐藏完整注释。两种读取方式都跳过 Markdown 代码示例中的标记。
function pinnedMarkdown(text, hideComments = false) {
  const tokens = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|^<!-- HUB:AUTO-SYNC:START -->$|`+|<!--|--!?>/gm;
  let fence = "", inline = "", comment = -1, start = 0;
  let generated = -1;
  const parts = [];
  for (const match of text.matchAll(tokens)) {
    const [token, delimiter, rest] = match;
    if (!hideComments && token === AUTO_SYNC_START) {
      if (!fence) return text.slice(0, match.index).trim();
      // 未闭合的手写围栏也不能使每次同步都重新追加自动段落。
      const nextLine = text.indexOf("\n", match.index) + 1;
      if (nextLine && text.startsWith(RULES_HEADING, nextLine)) generated = match.index;
      continue;
    }
    if (fence) {
      if (delimiter?.startsWith(fence) && !rest.trim()) fence = "";
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      inline = "";
      continue;
    }
    if (!hideComments) continue;
    if (comment >= 0) {
      if (token === "-->" || token === "--!>") {
        parts.push(text.slice(start, comment), " ");
        start = match.index + token.length;
        comment = -1;
      }
    } else if (inline) {
      if (token === inline) inline = "";
    } else if (token === "<!--") {
      comment = match.index;
    } else if (token.startsWith("`")) {
      inline = token;
    }
  }
  if (generated >= 0) return text.slice(0, generated).trim();
  return (parts.join("") + text.slice(start)).trim();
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
  appendPinnedNote = "",
  projectPath = "",
  projectName = "",
  projectSessions = [],
  baseHome = HOME,
  dryRun = false,
} = {}) {
  const paths = resolveProjectMemoryPaths(projectPath, projectName, baseHome);
  if (!dryRun) {
    fs.mkdirSync(paths.dir, { recursive: true });
  }

  const displayProjName =
    projectName || projectNameFromPath(paths.canonicalRoot) || "Workspace Project";
  // 仅文件确实不存在时才初始化。已有标题下的空段落表示用户明确清空了笔记。
  const readPinned = () => {
    let existingMd = "";
    try {
      existingMd = fs.readFileSync(paths.memoryFile, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT" || fs.lstatSync(paths.memoryFile, { throwIfNoEntry: false })) throw error;
    }
    return _extractPinnedSection(existingMd) ??
      "<!-- Add permanent cross-agent architecture decisions, constraints, or conventions below. Multi-Harness Hub preserves this section across auto-syncs. -->";
  };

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

  // 展示名可与真实的具名项目相同。台账、看板和制品沿用查找记忆文件时的原始标识。
  const ledger = readProjectCoordinationLedger(paths.canonicalRoot || projectPath, projectName, baseHome);
  const ledgerLines = ledger.slice(0, 8).map((ev) => {
    const iso = new Date(ev.ts).toISOString().replace("T", " ").slice(0, 16);
    const fromLbl = ev.fromHarness ? `${HARNESS_LABELS[ev.fromHarness] || ev.fromHarness} → ` : "";
    const toLbl = HARNESS_LABELS[ev.toHarness] || ev.toHarness || "Agent";
    const br = ev.branch ? ` (⎇ \`${ev.branch}\`)` : "";
    return `- \`${iso}\` · **${ev.intent.toUpperCase()}** (${fromLbl}${toLbl}) on \`${ev.targetLabel}\`${br}${ev.note ? `: ${ev.note}` : ""}`;
  });

  const header = [
    `# Project Shared Memory · ${displayProjName}`,
    paths.canonicalRoot ? `> Workspace Root: \`${paths.canonicalRoot}\`` : `> Scope: ${displayProjName}`,
    `> Shared across **Antigravity · Codex · Claude Code** (auto-synced by Multi-Harness Hub)`,
    ...(paths.recoveryDir ? [`> Previous project files awaiting ownership review: \`${paths.recoveryDir}\`.`] : []),
    "",
    "## Pinned Project Context & Architecture Notes",
  ];
  const buildAutoSyncLines = () => {
    const mdLines = [AUTO_SYNC_START, RULES_HEADING];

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

    // 通过单锁配对快照一次性读取角色契约与任务看板，确保共享记忆绝不混入不同提交轮次的数据
    const { charter: activeCharter, board: taskBoard } = readConsistentSquadSnapshot({
      projectPath: paths.canonicalRoot || projectPath,
      projectName,
      baseHome,
    });
    if (activeCharter) {
      mdLines.push(...formatCharterMarkdownSection(activeCharter), "");
    }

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
      projectName,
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
    return mdLines;
  };

  // 在同一临界区获取一致的角色+看板快照、读取最新置顶笔记并更新主文件与镜像，避免跨进程竞态混入不同轮次数据。
  const pinnedBody = dryRun
    ? (() => {
        buildAutoSyncLines();
        return readPinned();
      })()
    : withFileLockSync(paths.memoryFile, () => {
        const existing = readPinned();
        const note = String(appendPinnedNote || "").trim();
        const pinned = note ? [existing.trimEnd(), "- " + note].filter(Boolean).join("\n") : existing;
        const mdLines = buildAutoSyncLines();
        const finalMd = [...header, pinned, "", ...mdLines].join("\n");
        atomicWriteTextSync(paths.memoryFile, finalMd);
        for (const cDir of claudeDirs) {
          if (fs.existsSync(cDir)) {
            try {
              atomicWriteTextSync(path.join(cDir, "hub-shared-project-memory.md"), finalMd);
            } catch { /* 可选镜像不可用时，主文件已保存。 */ }
          }
        }
        return pinned;
      });

  return {
    memoryFile: paths.memoryFile,
    ...(paths.recoveryDir ? { recoveryDir: paths.recoveryDir } : {}),
    canonicalRoot: paths.canonicalRoot,
    pinnedNotes: pinnedMarkdown(pinnedBody, true),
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

    // 与侧栏一致，子项目接力只带上本目录或对应工作树内的差异。
    const repoRoot = sourceSession.worktreeProjectPath || effectiveProjectPath || sourceSession.gitRepoRoot;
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
  } else if (effectiveProjectPath) {
    const diffRes = await collectGitDiff({ repoRoot: effectiveProjectPath, maxChars: 3200 });
    if (diffRes.ok && diffRes.filesSummary?.length > 0) {
      sections.push(
        "",
        `## Active Repository Changes (${diffRes.branch})`,
        `- Changed files: ${diffRes.filesSummary.join(", ")}`
      );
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
      // Claude 的日志目录会把斜杠和连字符编码成同一字符，不能跨路径共用别名。
      if (bp?.harness === "claude" && mainRoot) continue;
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
  return mutateProjectAliases(baseHome, prev => {
    for (const k of keys) prev[k] = { name: clean, updatedAt: Date.now() };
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
  return mutateProjectAliases(baseHome, prev => {
    if (!keys.some(k => k in prev)) return false;
    for (const k of keys) delete prev[k];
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
  if (!projects.length) return false;
  const snapshot = readProjectTopology(baseHome);
  const candidates = new Map();
  const renamed = new Map();
  const knownProjects = Object.values(snapshot.customProjects);
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  for (const project of projects) {
    if (project.isVirtual || project.isWorkspaceOnly || !project.path ||
        !project.rawId || String(project.rawId).startsWith("ws:")) continue;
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
      path: root, name: project.name || projectNameFromPath(root), diskIdentity,
      modelSource: source,
      ...(diskVolumeId ? { diskVolumeId } : {}),
      createdAt: Date.now(), updatedAt: Number(project.updatedAt) || 0,
    });
    knownProjects.push(candidates.get(key));
  }
  if (!candidates.size && !renamed.size) return false;
  return _mutateProjectTopology(baseHome, (latest) => {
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
function registerCustomProject({ projectPath, name = "", independent = false, baseHome = HOME } = {}) {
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
    if (independent) delete topo.customProjects[key].parentProjectPath;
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

// 用同一套平台路径比较判断磁盘边界，兼容 Windows 大小写与不同盘符。
function containsFolder(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function pendingProjectMoveFile(baseHome) {
  return path.join(path.dirname(resolveProjectTopologyStorePath(baseHome)), "pending-project-move.json");
}

// 路径映射与拓扑始终按相同顺序加锁，避免多窗口之间交叉等待。
function withProjectMoveLocks(baseHome, callback) {
  return withFileLockSync(resolvePathRemapStorePath(baseHome), () =>
    withFileLockSync(resolveProjectTopologyStorePath(baseHome), callback));
}

// 仅拖入项目的显式操作建立父子关系，磁盘上原已嵌套的独立项目保持原归属。
function setProjectMoveParent(folder, parent, baseHome) {
  return _mutateProjectTopology(baseHome, topo => {
    const key = process.platform === "darwin" || process.platform === "win32" ? folder.toLowerCase() : folder;
    const record = topo.customProjects[key];
    if (!record || !matchesProjectDirectory(record, folder)) throw Error("Moved project identity has changed");
    if (record.parentProjectPath === parent) return false;
    record.parentProjectPath = parent;
    record.updatedAt = Date.now();
    return true;
  });
}

// 重启后按原目录身份恢复台账；源仍在原位时，说明移动尚未生效。
function recoverPendingProjectMove(baseHome) {
  const file = pendingProjectMoveFile(baseHome);
  if (!fs.existsSync(file)) return true;
  const { source, root, parent, dest } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (![source, root, parent].every(record => record?.diskIdentity && path.isAbsolute(record.path)) ||
      !path.isAbsolute(dest) || path.dirname(dest) !== parent.path || !containsFolder(root.path, dest)) return false;
  if (!matchesProjectDirectory(source, source.path)) {
    const observed = readDirectoryIdentity(dest);
    if (!matchesProjectDirectory(root, root.path) || !matchesProjectDirectory(parent, parent.path) ||
        fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory() !== true ||
        !matchesProjectDirectory(source, dest, observed) ||
        !recordPathRemap(source.path, dest, baseHome, observed, source.diskIdentity)) return false;
    setProjectMoveParent(dest, root.path, baseHome);
  }
  fs.unlinkSync(file);
  return true;
}

// 与项目拓扑使用相同的卷 UUID、inode 与创建时间，以便设备号在重启后变化时继续恢复。
function projectMoveIdentity(folder) {
  const diskIdentity = readDirectoryIdentity(folder);
  if (!diskIdentity) throw Error("Could not confirm project folder identity");
  return { path: folder, diskIdentity, diskVolumeId: readDataVolumeId(diskIdentity) };
}

function isProtectedProjectFolder(folder, baseHome) {
  const home = fs.realpathSync(baseHome);
  const hub = path.dirname(resolveProjectTopologyStorePath(baseHome));
  const hubDir = fs.existsSync(hub) ? fs.realpathSync(hub) : path.join(home, ".multi-harness-hub");
  if (folder.split(path.sep).includes(".git")) return true;
  if (isTooBroadDir(folder, home) || containsFolder(folder, home) || containsFolder(hubDir, folder)) return true;
  const systemDirs = process.platform === "win32"
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    : ["/etc", "/private/etc", "/bin", "/sbin", "/usr", "/System", "/Library", "/proc", "/sys", "/dev"];
  return systemDirs.some(dir => dir && containsFolder(dir, folder));
}

// 同设备的 Linux bind mount 仍可能触发 mv 回退为复制后删除。核对实际挂载点并拒绝跨挂载移动。
function checkProjectMoveMounts(src, dir) {
  if (process.platform !== "linux") return;
  const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line =>
    line.split(" ")[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
  const mountFor = folder => mounts.reduce((best, mount) =>
    mount.length > best.length && containsFolder(mount, folder) ? mount : best, "");
  if (!mountFor(src) || mountFor(src) !== mountFor(dir) || mounts.some(mount => containsFolder(src, mount))) {
    throw Error("Cannot move a mounted directory or move a project across mount points");
  }
}

// 逐层检查所有真实子目录，不跟随符号链接，也不扫描 Git 对象库。遍历失败时保留整个项目原位。
async function checkMovableProjectTree(src, device) {
  const pending = [src];
  while (pending.length) {
    const folder = pending.pop();
    const stat = await fs.promises.lstat(folder);
    if (!stat.isDirectory() || stat.dev !== device) throw Error("Project contains a changed or mounted directory: " + folder);
    for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
      const child = path.join(folder, entry.name);
      if (entry.name.toLowerCase() === ".git") {
        if (!entry.isDirectory() || ["worktrees", "modules"].some(name => {
          const marker = path.join(child, name);
          const type = fs.lstatSync(marker, { throwIfNoEntry: false });
          return type && (!type.isDirectory() || fs.readdirSync(marker).length);
        })) throw Error("This project uses a Git worktree, submodule, or external Git directory at " + folder + ". Move it with Git.");
      } else if (entry.isDirectory()) pending.push(child);
    }
  }
}

// 拖动项目时先登记移动意图，再移动真实目录；注册边界与会话归属跟随原身份迁移。
async function moveProjectIntoFolder({ projectPath, targetProjectRoot, targetDir = targetProjectRoot,
  projectName = "", targetProjectName = "", baseHome = HOME } = {}) {
  const inputs = [projectPath, targetProjectRoot, targetDir].map(normalizePath);
  if (!inputs.every(value => path.isAbsolute(value))) return { ok: false, error: "Select local project folders" };
  const [src, root, dir] = inputs.map(value => path.resolve(value));
  const dest = path.join(dir, path.basename(src));
  const success = unchanged => ({ ok: true, oldPath: src, newPath: dest, unchanged });
  let moved = false;
  try {
    // 在加锁前完成可能较慢的整棵树检查，随后在锁内确认仍是已检查的目录。
    let inspected;
    const initial = fs.lstatSync(src, { throwIfNoEntry: false });
    if (initial && src !== dest) {
      const realSrc = fs.realpathSync(src);
      const realDir = fs.realpathSync(dir);
      if (!initial.isDirectory() || isProtectedProjectFolder(realSrc, baseHome) || containsFolder(realSrc, realDir) ||
          isProtectedProjectFolder(realDir, baseHome)) throw Error("Cannot move this project folder into the selected destination");
      inspected = readDirectoryIdentity(src);
      checkProjectMoveMounts(realSrc, realDir);
      await checkMovableProjectTree(realSrc, initial.dev);
    }
    return withProjectMoveLocks(baseHome, () => {
      if (!recoverPendingProjectMove(baseHome)) throw Error("The previous project move needs its original folder or volume restored");
      const realRoot = fs.realpathSync(root);
      const realDir = fs.realpathSync(dir);
      if (!containsFolder(root, dir) || !containsFolder(realRoot, realDir) || !fs.statSync(dir).isDirectory() ||
          src === root || isTooBroadDir(src, baseHome) || isTooBroadDir(root, baseHome) ||
          isProtectedProjectFolder(realRoot, baseHome) || isProtectedProjectFolder(realDir, baseHome)) {
        throw Error("Select a folder within a different project");
      }
      const records = Object.values(readProjectTopology(baseHome).customProjects);
      const recordFor = folder => records.find(record => path.relative(record.path, folder) === "");
      const source = recordFor(src);
      const target = recordFor(root);
      if (target?.diskIdentity && !matchesProjectDirectory(target, root)) throw Error("Target project folder has changed");
      const sourceStat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!sourceStat) {
        const previous = recordFor(dest);
        if (previous && matchesProjectDirectory(previous, dest) && applyPathRemaps(src, baseHome) === dest) return success(true);
        throw Error("Source project folder no longer exists");
      }
      const realSrc = fs.realpathSync(src);
      if (!sourceStat.isDirectory() || isProtectedProjectFolder(realSrc, baseHome) || containsFolder(realSrc, realDir) ||
          realSrc === realRoot) throw Error("Cannot move this project folder into the selected destination");
      if (source?.diskIdentity && !matchesProjectDirectory(source, src)) throw Error("Source project folder has changed");
      if (src !== dest && (fs.lstatSync(dest, { throwIfNoEntry: false }) || records.some(record => containsFolder(dest, record.path)))) {
        throw Error("A folder or project already exists at the destination");
      }
      if (sourceStat.dev !== fs.statSync(dir).dev) throw Error("Project moves require folders on the same volume");
      if (src !== dest && (!inspected || inspected !== readDirectoryIdentity(src))) throw Error("Source project folder changed during inspection");
      for (const [folder, name, record] of [[root, targetProjectName, target], [src, projectName, source]]) {
        if (record?.diskIdentity) continue;
        const enrolled = registerCustomProject({ projectPath: folder, name, baseHome });
        if (!enrolled.ok || enrolled.projectPath !== folder) throw Error(enrolled.error || "Project folder identity has changed");
      }
      if (src === dest) return success(!setProjectMoveParent(src, root, baseHome));
      const intent = { source: projectMoveIdentity(src), root: projectMoveIdentity(root), parent: projectMoveIdentity(dir), dest };
      const identity = intent.source.diskIdentity;
      const file = pendingProjectMoveFile(baseHome);
      atomicWriteTextSync(file, JSON.stringify(intent));
      // POSIX 使用原生不覆盖移动，避免先创建占位目录时崩溃留下同名空目录。
      try {
        if (!matchesProjectDirectory(intent.parent, realDir) || !matchesProjectDirectory(intent.source, realSrc)) {
          throw Error("Project folder changed before move");
        }
        checkProjectMoveMounts(realSrc, realDir);
        // 通过工作目录绑定目标 inode；目标路径被移走时，不能将其旧名称误用作文件名。
        if (process.platform === "win32") fs.renameSync(realSrc, path.join(realDir, path.basename(src)));
        else childProcess.execFileSync("/bin/mv", ["-n", realSrc, "./"], { cwd: realDir, stdio: "pipe" });
      } catch (error) {
        if (readDirectoryIdentity(src) === identity) fs.unlinkSync(file);
        throw error;
      }
      moved = readDirectoryIdentity(dest) === identity;
      if (!moved) {
        if (readDirectoryIdentity(src) === identity) fs.unlinkSync(file);
        throw Error("Project move did not complete; check the destination for an existing folder");
      }
      if (!recoverPendingProjectMove(baseHome)) throw Error("Project identity changed while updating its records");
      return success(false);
    });
  } catch (error) {
    const detail = moved ? `Folder moved to ${dest}. Refresh to synchronize project records. ` : "";
    return { ok: false, error: detail + error.message };
  }
}

// 自动恢复和移除前的复核共用同一份目录身份索引，只有出现失联项目才扫描已知父目录。
function projectFolderLookup(records, nativeProjects = []) {
  const parents = new Set(records.map(r => path.dirname(r.path)));
  for (const p of nativeProjects) if (!p.isVirtual && p.path && path.isAbsolute(p.path)) parents.add(path.dirname(p.path));
  let index;
  const identities = new Map();
  // 每轮同步只读取一次同一路径的磁盘身份。
  const identify = folder => {
    if (!identities.has(folder)) identities.set(folder, readDirectoryIdentity(folder));
    return identities.get(folder);
  };
  // 先按文件编号与创建时间筛选，再核验卷身份。
  const findMatches = rec => {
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
    return [...(index.get(key) || [])].filter(p => matchesProjectDirectory(rec, p, identify(p)));
  };
  return { identify, findMatches };
}

// 以持久磁盘身份在已知项目父目录中查找移动后的目录，窗口关闭期间的移动亦可恢复。
function syncProjectFoldersOnDisk(baseHome = HOME, nativeProjects = []) {
  if (fs.existsSync(pendingProjectMoveFile(baseHome))) {
    // 移动台账繁忙、离线或暂时不可读时，保留意图并继续刷新其他项目。
    try { withProjectMoveLocks(baseHome, () => recoverPendingProjectMove(baseHome)); } catch {}
  }
  let topo = readProjectTopology(baseHome);
  const records = Object.values(topo.customProjects);
  const { identify, findMatches } = projectFolderLookup(records, nativeProjects);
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
    const candidates = findMatches(rec);
    if (!identity && candidates.length === 0) {
      const moved = locateMovedDataDirectory({ ...rec, path: origin }, baseHome);
      if (moved && !isTooBroadDir(moved, baseHome) && !isStandaloneScratchDir(moved, baseHome, { explicitProject: true })) {
        candidates.push(moved);
      }
    }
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
  const unavailableProjects = [];
  const unavailableKeys = new Set();
  for (const [key, rec] of Object.entries(topo.customProjects)) {
    if (rec.diskIdentity && !matchesProjectDirectory(rec, rec.path, identify(rec.path))) {
      unavailableProjects.push({ path: rec.path, name: rec.name });
      unavailableKeys.add(key);
      delete topo.customProjects[key];
    }
  }
  if (unavailableProjects.length) {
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
  return { ...topo, unavailableProjects, unavailableProjectPaths: unavailableProjects.map(p => p.path) };
}

// 只移除仍失联且没有依赖的那一条登记。和移动操作共用写锁，旧窗口不能删掉刚找回的项目。
function forgetUnavailableProject({ projectPath, diskIdentity, baseHome = HOME } = {}) {
  const folder = normalizePath(projectPath);
  if (!path.isAbsolute(folder) || typeof diskIdentity !== "string" || !diskIdentity) {
    return { ok: false, error: "Refresh the project list to confirm this folder's identity." };
  }
  const fold = process.platform === "darwin" || process.platform === "win32";
  const key = fold ? folder.toLowerCase() : folder;
  // 只匹配完整路径和后代，保留相似前缀的其他项目。
  const inside = value => Boolean(value) && containsFolder(key, fold ? value.toLowerCase() : value);
  try {
    withProjectMoveLocks(baseHome, () => _mutateProjectTopology(baseHome, topo => {
      const record = topo.customProjects[key];
      if (record?.path !== folder || record.diskIdentity !== diskIdentity) {
        throw Error("The project registration changed. Refresh the project list.");
      }
      if (fs.lstatSync(pendingProjectMoveFile(baseHome), { throwIfNoEntry: false })) {
        throw Error("A project move is pending. Refresh the project list first.");
      }
      // 旧窗口写入的会话归属还可能使用搬家前的路径；映射损坏时一律保留登记。
      readPathRemapStore(baseHome, { forUpdate: true });
      const records = Object.values(topo.customProjects);
      if (records.some(p => p !== record && (inside(p.path) || inside(p.parentProjectPath))) ||
          Object.values(topo.sessionOverrides).some(s => inside(s.projectPath) || inside(applyPathRemaps(s.projectPath, baseHome)))) {
        throw Error("This project still has linked projects or conversations. Relink the folder first.");
      }
      // 同名替换、符号链接或目录改名时保留原登记，交回刷新流程处理。
      const mapped = applyPathRemaps(folder, baseHome);
      if ((mapped !== folder && matchesProjectDirectory(record, mapped)) ||
          projectFolderLookup(records).findMatches(record).length ||
          locateMovedDataDirectory(record, baseHome) ||
          fs.lstatSync(folder, { throwIfNoEntry: false })) {
        throw Error("The folder was found or replaced. Refresh the project list.");
      }
      delete topo.customProjects[key];
      return true;
    }));
    return { ok: true, projectPath: folder };
  } catch (error) {
    return { ok: false, error: error.message };
  }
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
  onlyIfUnassigned = false,
  expectedTarget = null,
  expectedAssignments,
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

  if (normPath && !onlyIfUnassigned && !expectedTarget) {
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
  let preserved;
  _mutateProjectTopology(baseHome, (topo) => {
    // 即使用户没有勾选文件，也要在同一把锁内保护确认期间其他窗口做出的归属调整。
    if (expectedAssignments?.some(([key, previous]) => JSON.stringify(topo.sessionOverrides[key]) !== previous)) {
      throw Error("The project assignment changed. Review the move again.");
    }
    // 移动清单已核实登记目录，只提交一次归属。目标被替换时抛错，让外层撤销文件和路径映射。
    if (expectedTarget) {
      const key = process.platform === "linux" ? normPath : normPath.toLowerCase();
      const current = topo.customProjects[key];
      if (current?.diskIdentity !== expectedTarget.diskIdentity || current.path !== expectedTarget.path ||
          !matchesProjectDirectory(current, normPath)) throw Error("Destination project changed. Review the move again.");
    }
    // 自动接力和新对话检测可能晚于手动移动；在同一把锁内保留最新的明确归属。
    if (onlyIfUnassigned && topo.sessionOverrides[sKey]) {
      preserved = topo.sessionOverrides[sKey];
      return false;
    }
    topo.sessionOverrides[sKey] = {
      projectPath: normPath,
      projectName: cleanName,
      standalone: !normPath,
      updatedAt: Date.now(),
    };
    return true;
  });
  if (preserved) {
    return {
      ok: true, sessionKey: sKey, projectPath: preserved.projectPath,
      projectName: preserved.projectName, unchanged: true,
    };
  }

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
      // 删除父项目登记后，直接子项目恢复独立显示，避免未来同名目录继承旧关系。
      for (const project of Object.values(topo.customProjects)) {
        const parent = normalizePath(project.parentProjectPath);
        if (parent && (isCI ? parent.toLowerCase() : parent) === key) {
          delete project.parentProjectPath;
          changed = true;
        }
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

// 清理已被永久删除或归档的会话在项目拓扑中的手工归属覆盖记录
// Clear manual project-assignment override when a session is permanently deleted
function clearSessionOverride({ harness, sessionId, baseHome = HOME } = {}) {
  const hid = String(harness || "").trim();
  const sid = String(sessionId || "").trim();
  if (!hid || !sid) return false;
  const rawSid = sid.replace(/^orca-/, "");
  return Boolean(
    _mutateProjectTopology(baseHome, (topo) => {
      let changed = false;
      for (const cand of [sid, rawSid, `orca-${rawSid}`]) {
        const k = `${hid}:${cand}`;
        if (topo.sessionOverrides && Object.prototype.hasOwnProperty.call(topo.sessionOverrides, k)) {
          delete topo.sessionOverrides[k];
          changed = true;
        }
      }
      return changed;
    })
  );
}

// ============================================================================
// [ZH] 跨厂商 + Orca 统一会话墓碑与元数据覆盖库（彻底解决 `orca-*` 与双端索引会话增删改查不同步/复活）
// [EN] Unified Cross-Harness + Orca Session Tombstone & Metadata Override Store
// ============================================================================

const _deletedTombstoneCache = new Map();
const _sessionMetaOverrideCache = new Map();

function resolveDeletedSessionsStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "deleted-sessions.json");
}

function resolveSessionMetaOverridesPath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "session-meta-overrides.json");
}

function resolveOrcaAppDataDirsForCrud(baseHome = HOME, env = process.env) {
  const effectiveHome = baseHome || HOME;
  const isRealUserHome = normalizePath(effectiveHome) === normalizePath(HOME);
  const dirs = [];
  if (isRealUserHome && env?.ORCA_PRISM_USER_DATA_DIR) dirs.push(env.ORCA_PRISM_USER_DATA_DIR);
  if (process.platform === "darwin") {
    const appSup = path.join(effectiveHome, "Library", "Application Support");
    dirs.push(path.join(appSup, "orca"), path.join(appSup, "Orca"));
  } else if (process.platform === "win32") {
    const roam = (isRealUserHome && env?.APPDATA) || path.join(effectiveHome, "AppData", "Roaming");
    dirs.push(path.join(roam, "orca"), path.join(roam, "Orca"));
  } else {
    const xdg = (isRealUserHome && env?.XDG_CONFIG_HOME) || path.join(effectiveHome, ".config");
    dirs.push(path.join(xdg, "orca"), path.join(xdg, "Orca"));
  }
  return [...new Set(dirs.filter((d) => d && fs.existsSync(d)))];
}

// 读取已永久删除的统一会话墓碑集合（严格按精确完整 ID 与 `harness:id` 匹配，杜绝 Codex UUIDv7 前 8 位时间戳碰撞）
// Read unified deleted-session tombstones using exact IDs & `harness:id` keys (zero 8-char UUIDv7 window collisions)
function readDeletedSessionTombstones(baseHome = HOME) {
  const unifiedFp = resolveDeletedSessionsStorePath(baseHome);
  const agyFp = path.join(baseHome || HOME, ".multi-harness-hub", "deleted-antigravity-sessions.json");
  const sig = `${statToken(unifiedFp)}|${statToken(agyFp)}`;
  const cacheKey = normalizePath(baseHome || HOME);
  const cached = _deletedTombstoneCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.value;

  const ids = new Set();
  const keys = new Set();

  const ingestId = (raw, harness = "") => {
    const clean = String(raw || "").trim();
    if (!clean) return;
    const bare = clean.replace(/^orca-/, "");
    for (const v of [clean, bare, bare ? `orca-${bare}` : ""]) {
      if (!v) continue;
      ids.add(v);
      ids.add(v.toLowerCase());
      if (harness) {
        keys.add(`${harness}:${v}`);
        keys.add(`${harness}:${v.toLowerCase()}`);
      }
    }
  };

  for (const fp of [unifiedFp, agyFp]) {
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      const rawIds = Array.isArray(parsed?.ids) ? parsed.ids : Array.isArray(parsed) ? parsed : [];
      for (const item of rawIds) ingestId(item);
      if (Array.isArray(parsed?.keys)) {
        for (const k of parsed.keys) {
          const str = String(k || "").trim();
          if (!str) continue;
          keys.add(str);
          keys.add(str.toLowerCase());
          const sep = str.indexOf(":");
          if (sep > 0) ingestId(str.slice(sep + 1), str.slice(0, sep));
        }
      }
    } catch {}
  }

  const value = { ids, keys };
  _deletedTombstoneCache.set(cacheKey, { sig, value });
  return value;
}

function isSessionTombstoned({ harness = "", sessionId = "", orcaSessionId = "", baseHome = HOME } = {}) {
  const tomb = readDeletedSessionTombstones(baseHome);
  const hid = String(harness || "").trim();
  for (const cand of [sessionId, orcaSessionId]) {
    const clean = String(cand || "").trim();
    if (!clean) continue;
    const bare = clean.replace(/^orca-/, "");
    const lowClean = clean.toLowerCase();
    const lowBare = bare.toLowerCase();
    if (tomb.ids.has(clean) || tomb.ids.has(lowClean) || tomb.ids.has(bare) || tomb.ids.has(lowBare)) {
      return true;
    }
    if (
      hid &&
      (tomb.keys.has(`${hid}:${clean}`) ||
        tomb.keys.has(`${hid}:${lowClean}`) ||
        tomb.keys.has(`${hid}:${bare}`) ||
        tomb.keys.has(`${hid}:${lowBare}`))
    ) {
      return true;
    }
  }
  return false;
}

// 原子持久化已删除会话墓碑（同时覆盖原生 ID 与 `orca-<uuid>`，上限保留 800 条）
// Atomically persist deleted session tombstones across vendors and Orca domain IDs
function recordDeletedSessionTombstone({ harness = "", sessionId = "", extraIds = [], baseHome = HOME } = {}) {
  const hid = String(harness || "").trim();
  const candidates = [sessionId, ...(Array.isArray(extraIds) ? extraIds : [])]
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  if (candidates.length === 0) return false;

  const fp = resolveDeletedSessionsStorePath(baseHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  withFileLockSync(fp, () => {
    let prevIds = [];
    let prevKeys = [];
    if (fs.existsSync(fp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (Array.isArray(parsed?.ids)) prevIds = parsed.ids;
        if (Array.isArray(parsed?.keys)) prevKeys = parsed.keys;
      } catch {}
    }
    const nextIds = [];
    const seenIds = new Set();
    const pushId = (idStr) => {
      const c = String(idStr || "").trim();
      if (!c || seenIds.has(c)) return;
      seenIds.add(c);
      nextIds.push(c);
    };
    for (const old of prevIds) pushId(old);
    for (const raw of candidates) {
      const bare = raw.replace(/^orca-/, "");
      pushId(bare);
      pushId(raw);
    }

    const nextKeys = [];
    const seenKeys = new Set();
    const pushKey = (kStr) => {
      const c = String(kStr || "").trim();
      if (!c || seenKeys.has(c)) return;
      seenKeys.add(c);
      nextKeys.push(c);
    };
    for (const oldK of prevKeys) pushKey(oldK);
    if (hid) {
      for (const raw of candidates) {
        const bare = raw.replace(/^orca-/, "");
        pushKey(`${hid}:${bare}`);
        pushKey(`${hid}:orca-${bare}`);
      }
    }

    atomicWriteTextSync(
      fp,
      JSON.stringify(
        {
          updatedAt: Date.now(),
          ids: nextIds.slice(-800),
          keys: nextKeys.slice(-800),
        },
        null,
        2
      ) + "\n"
    );
  });
  _deletedTombstoneCache.delete(normalizePath(baseHome || HOME));
  return true;
}

// 读取统一会话标题与置顶元数据覆盖表（支持 `orca-*` 会话与离线跨端会话无损改名和置顶）
// Read unified session title & pin metadata overrides
function readSessionMetaOverrides(baseHome = HOME) {
  const fp = resolveSessionMetaOverridesPath(baseHome);
  const sig = statToken(fp);
  const cacheKey = normalizePath(baseHome || HOME);
  if (sig === "0") return {};
  const cached = _sessionMetaOverrideCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.value;
  let entries = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (parsed?.entries && typeof parsed.entries === "object") entries = parsed.entries;
  } catch {}
  _sessionMetaOverrideCache.set(cacheKey, { sig, value: entries });
  return entries;
}

function getSessionMetaOverride({ harness = "", sessionId = "", orcaSessionId = "", baseHome = HOME } = {}) {
  const entries = readSessionMetaOverrides(baseHome);
  const hid = String(harness || "").trim();
  for (const raw of [sessionId, orcaSessionId]) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const bare = clean.replace(/^orca-/, "");
    for (const cand of [clean, bare, `orca-${bare}`]) {
      const hit = (hid && entries[`${hid}:${cand}`]) || entries[cand];
      if (hit && typeof hit === "object") return hit;
    }
  }
  return null;
}

function writeSessionMetaOverride({ harness = "", sessionId = "", patch = {}, baseHome = HOME } = {}) {
  const hid = String(harness || "").trim();
  const sid = String(sessionId || "").trim();
  if (!hid || !sid || !patch || typeof patch !== "object") return false;
  const bare = sid.replace(/^orca-/, "");
  const fp = resolveSessionMetaOverridesPath(baseHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  withFileLockSync(fp, () => {
    let entries = {};
    if (fs.existsSync(fp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (parsed?.entries && typeof parsed.entries === "object") entries = { ...parsed.entries };
      } catch {}
    }
    const canonicalKey = `${hid}:${sid}`;
    const prev = entries[canonicalKey] || entries[`${hid}:${bare}`] || entries[`${hid}:orca-${bare}`] || {};
    const next = {
      ...prev,
      ...(typeof patch.title === "string" && patch.title.trim() ? { title: patch.title.trim() } : {}),
      ...(typeof patch.pinned === "boolean" ? { pinned: patch.pinned } : {}),
      ...(typeof patch.archived === "boolean" ? { archived: patch.archived } : {}),
      updatedAt: Date.now(),
    };
    if (patch.title === null) delete next.title;
    if (patch.pinned === null) delete next.pinned;
    if (patch.archived === null) delete next.archived;
    if (Object.keys(next).filter((k) => k !== "updatedAt").length === 0) {
      delete entries[`${hid}:${bare}`];
      delete entries[`${hid}:orca-${bare}`];
    } else {
      entries[`${hid}:${bare}`] = next;
      entries[`${hid}:orca-${bare}`] = next;
    }
    atomicWriteTextSync(fp, JSON.stringify({ updatedAt: Date.now(), entries }, null, 2) + "\n");
  });
  _sessionMetaOverrideCache.delete(normalizePath(baseHome || HOME));
  return true;
}

function clearSessionMetaOverride({ harness = "", sessionId = "", extraIds = [], baseHome = HOME } = {}) {
  const hid = String(harness || "").trim();
  const fp = resolveSessionMetaOverridesPath(baseHome);
  if (!fs.existsSync(fp)) return false;
  let mutated = false;
  withFileLockSync(fp, () => {
    let entries = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed?.entries && typeof parsed.entries === "object") entries = { ...parsed.entries };
    } catch {}
    for (const raw of [sessionId, ...(Array.isArray(extraIds) ? extraIds : [])]) {
      const clean = String(raw || "").trim();
      if (!clean) continue;
      const bare = clean.replace(/^orca-/, "");
      for (const k of [`${hid}:${clean}`, `${hid}:${bare}`, `${hid}:orca-${bare}`, clean, bare]) {
        if (Object.prototype.hasOwnProperty.call(entries, k)) {
          delete entries[k];
          mutated = true;
        }
      }
    }
    if (mutated) {
      atomicWriteTextSync(fp, JSON.stringify({ updatedAt: Date.now(), entries }, null, 2) + "\n");
    }
  });
  if (mutated) _sessionMetaOverrideCache.delete(normalizePath(baseHome || HOME));
  return mutated;
}

// 从 Orca `agent-session-domain.db` 与 `ai-vault/session-search.sqlite` 中彻底清理目标会话及其关联 Tab / Journal / FTS5 索引
// Purge target session (by native ID or `orca-<uuid>`) across Orca's `agent-session-domain.db` and `ai-vault/session-search.sqlite`
function purgeOrcaDomainSession({ sessionId = "", baseHome = HOME } = {}) {
  const clean = String(sessionId || "").trim();
  const bare = clean.replace(/^orca-/, "");
  if (!bare) return { ok: false, orcaSessionIds: [], adoptedNativeIds: [], tabIds: [] };

  const orcaSessionIds = new Set();
  const adoptedNativeIds = new Set();
  const tabIds = new Set([`structured-agent-session-${bare}`]);
  if (clean.startsWith("orca-")) orcaSessionIds.add(bare);

  let dbMutated = false;
  for (const appDir of resolveOrcaAppDataDirsForCrud(baseHome)) {
    const domainDbPath = path.join(appDir, "agent-session-domain.db");
    if (fs.existsSync(domainDbPath)) {
      const matchedRows = querySqliteRows(
        domainDbPath,
        "SELECT r.session_id, COALESCE(r.adopted_native_id, '') AS adopted_native_id, COALESCE(t.tab_id, '') AS tab_id FROM agent_session_records r LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id WHERE r.session_id = ? OR r.adopted_native_id = ?",
        [bare, bare]
      );
      for (const row of matchedRows) {
        if (row?.session_id) {
          orcaSessionIds.add(String(row.session_id));
          tabIds.add(`structured-agent-session-${row.session_id}`);
        }
        if (row?.adopted_native_id) adoptedNativeIds.add(String(row.adopted_native_id));
        if (row?.tab_id) tabIds.add(String(row.tab_id));
      }

      const targetSids = [...new Set([bare, ...orcaSessionIds])].filter(Boolean);
      if (targetSids.length > 0) {
        const mutRes = mutateSqlite(
          domainDbPath,
          (db) => {
            const tables = db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
              .all();
            let deletedRows = 0;
            for (const tRow of tables) {
              const tName = String(tRow?.name || "");
              if (!/^[A-Za-z0-9_]+$/.test(tName) || tName === "agent_session_records") continue;
              const cols = db.prepare(`PRAGMA table_info("${tName}")`).all();
              const colNames = new Set(cols.map((c) => String(c?.name || "")));
              if (colNames.has("session_id")) {
                const delStmt = db.prepare(`DELETE FROM "${tName}" WHERE session_id = ?`);
                for (const sid of targetSids) {
                  const r = delStmt.run(sid);
                  deletedRows += Number(r?.changes || 0);
                }
              } else if (colNames.has("chat_id")) {
                const delChat = db.prepare(`DELETE FROM "${tName}" WHERE chat_id = ?`);
                for (const sid of targetSids) {
                  const r = delChat.run(sid);
                  deletedRows += Number(r?.changes || 0);
                }
              }
            }
            if (tables.some((t) => t?.name === "agent_session_records")) {
              const delRec = db.prepare("DELETE FROM agent_session_records WHERE session_id = ? OR adopted_native_id = ?");
              for (const sid of targetSids) {
                const r = delRec.run(sid, sid);
                deletedRows += Number(r?.changes || 0);
              }
            }
            return deletedRows;
          },
          { foreignKeys: false }
        );
        if (mutRes.ok && Number(mutRes.result) > 0) dbMutated = true;
      }
    }

    const vaultDbPath = path.join(appDir, "ai-vault", "session-search.sqlite");
    if (fs.existsSync(vaultDbPath)) {
      const lookupIds = [...new Set([clean, bare, ...orcaSessionIds, ...adoptedNativeIds])].filter(Boolean);
      mutateSqlite(
        vaultDbPath,
        (db) => {
          const masterRows = db
            .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger')")
            .all();
          const tables = new Set(masterRows.filter((r) => r.type !== "trigger").map((r) => String(r?.name || "")));
          const triggers = new Set(masterRows.filter((r) => r.type === "trigger").map((r) => String(r?.name || "")));
          if (!tables.has("sessions")) return 0;
          const fileCols = tables.has("files")
            ? new Set(db.prepare('PRAGMA table_info("files")').all().map((c) => String(c?.name || "")))
            : new Set();
          let removed = 0;
          for (const lid of lookupIds) {
            const rows = db
              .prepare("SELECT id, file_path FROM sessions WHERE session_id = ? OR file_path LIKE ?")
              .all(lid, `%#orca-journal:${lid}%`);
            for (const sRow of rows) {
              if (!triggers.has("session_titles_delete") && tables.has("session_titles_fts")) {
                db.prepare("DELETE FROM session_titles_fts WHERE rowid = ?").run(sRow.id);
              }
              if (tables.has("messages") && tables.has("messages_fts") && !triggers.has("messages_ad")) {
                db.prepare("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row_id = ?)").run(
                  sRow.id
                );
              }
              if (tables.has("messages")) {
                db.prepare("DELETE FROM messages WHERE session_row_id = ?").run(sRow.id);
              }
              if (tables.has("files")) {
                if (fileCols.has("session_row_id")) {
                  db.prepare("DELETE FROM files WHERE session_row_id = ? OR path = ?").run(sRow.id, sRow.file_path || "");
                } else if (sRow.file_path) {
                  db.prepare("DELETE FROM files WHERE path = ?").run(sRow.file_path);
                }
              }
              db.prepare("DELETE FROM sessions WHERE id = ?").run(sRow.id);
              removed += 1;
            }
          }
          if (removed > 0 && tables.has("meta")) {
            db.prepare(
              "INSERT INTO meta(key, value) VALUES ('index_generation', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)"
            ).run();
          }
          return removed;
        },
        { foreignKeys: false }
      );
    }

    const parseCacheDbPath = path.join(appDir, "ai-vault", "session-parse-cache.v10.sqlite");
    if (fs.existsSync(parseCacheDbPath)) {
      const lookupIds = [...new Set([clean, bare, ...orcaSessionIds, ...adoptedNativeIds])].filter(Boolean);
      mutateSqlite(
        parseCacheDbPath,
        (db) => {
          const tables = new Set(
            db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r?.name || ""))
          );
          let purgedRows = 0;
          for (const lid of lookupIds) {
            if (tables.has("rows")) {
              const r = db
                .prepare("DELETE FROM rows WHERE path LIKE ? OR path LIKE ?")
                .run(`%/${lid}%`, `%#orca-journal:${lid}%`);
              purgedRows += Number(r?.changes || 0);
            }
            if (tables.has("scopes")) {
              db.prepare("DELETE FROM scopes WHERE session_id = ?").run(lid);
            }
          }
          return purgedRows;
        },
        { foreignKeys: false }
      );
    }
  }

  return {
    ok: true,
    dbMutated,
    orcaSessionIds: [...orcaSessionIds],
    adoptedNativeIds: [...adoptedNativeIds],
    tabIds: [...tabIds],
  };
}

// 同步更新 Orca `agent-session-domain.db` 与 `ai-vault/session-search.sqlite` 中的会话标题
// Synchronize renamed conversation title into Orca's domain SQLite & AI Vault FTS index
function updateOrcaDomainSessionTitle({ sessionId = "", newTitle = "", baseHome = HOME } = {}) {
  const clean = String(sessionId || "").trim();
  const bare = clean.replace(/^orca-/, "");
  const title = String(newTitle || "").trim();
  if (!bare || !title) return false;
  let updated = false;

  for (const appDir of resolveOrcaAppDataDirsForCrud(baseHome)) {
    const linkedIds = new Set([clean, bare]);
    const domainDbPath = path.join(appDir, "agent-session-domain.db");
    if (fs.existsSync(domainDbPath)) {
      const res = mutateSqlite(domainDbPath, (db) => {
        const rows = db
          .prepare(
            "SELECT session_id, COALESCE(adopted_native_id, '') AS adopted_native_id, record_json FROM agent_session_records WHERE session_id = ? OR adopted_native_id = ?"
          )
          .all(bare, bare);
        let cnt = 0;
        const upd = db.prepare("UPDATE agent_session_records SET record_json = ? WHERE session_id = ?");
        for (const r of rows) {
          if (r?.session_id) linkedIds.add(String(r.session_id));
          if (r?.adopted_native_id) linkedIds.add(String(r.adopted_native_id));
          try {
            const parsed = JSON.parse(r.record_json);
            parsed.conversationName = title;
            parsed.updatedAt = Math.max(Number(parsed.updatedAt) || 0, Date.now());
            if (parsed.providerConversationTitle && typeof parsed.providerConversationTitle === "object") {
              parsed.providerConversationTitle.title = title;
            }
            upd.run(JSON.stringify(parsed), r.session_id);
            cnt += 1;
          } catch {}
        }
        return cnt;
      });
      if (res.ok && Number(res.result) > 0) updated = true;
    }

    const vaultDbPath = path.join(appDir, "ai-vault", "session-search.sqlite");
    if (fs.existsSync(vaultDbPath)) {
      mutateSqlite(vaultDbPath, (db) => {
        const masterRows = db
          .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger')")
          .all();
        const tables = new Set(masterRows.filter((r) => r.type !== "trigger").map((r) => String(r?.name || "")));
        const triggers = new Set(masterRows.filter((r) => r.type === "trigger").map((r) => String(r?.name || "")));
        if (!tables.has("sessions")) return 0;
        let touched = 0;
        for (const lid of linkedIds) {
          if (!lid) continue;
          const rows = db
            .prepare("SELECT id FROM sessions WHERE session_id = ? OR file_path LIKE ?")
            .all(lid, `%#orca-journal:${lid}%`);
          for (const sRow of rows) {
            db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, sRow.id);
            if (tables.has("session_titles_fts") && !triggers.has("session_titles_update")) {
              db.prepare("DELETE FROM session_titles_fts WHERE rowid = ?").run(sRow.id);
              db.prepare("INSERT INTO session_titles_fts(rowid, title) VALUES (?, ?)").run(sRow.id, title);
            }
            touched += 1;
          }
        }
        if (touched > 0 && tables.has("meta")) {
          db.prepare(
            "INSERT INTO meta(key, value) VALUES ('index_generation', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)"
          ).run();
        }
        return touched;
      });
    }

    const parseCacheDbPath = path.join(appDir, "ai-vault", "session-parse-cache.v10.sqlite");
    if (fs.existsSync(parseCacheDbPath)) {
      mutateSqlite(parseCacheDbPath, (db) => {
        const tables = new Set(
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r?.name || ""))
        );
        if (!tables.has("rows")) return 0;
        let patched = 0;
        for (const lid of linkedIds) {
          if (!lid) continue;
          const rows = db
            .prepare("SELECT path, session FROM rows WHERE (path LIKE ? OR path LIKE ?) AND session != 'null'")
            .all(`%/${lid}%`, `%#orca-journal:${lid}%`);
          for (const r of rows) {
            try {
              const sessObj = JSON.parse(r.session);
              if (sessObj && typeof sessObj === "object" && sessObj.title !== title) {
                sessObj.title = title;
                db.prepare("UPDATE rows SET session = ? WHERE path = ?").run(JSON.stringify(sessObj), r.path);
                patched += 1;
              }
            } catch {}
          }
        }
        return patched;
      });
    }
  }
  return updated;
}

module.exports = {
  INTENT_META,
  resolveProjectMemoryPaths,
  readProjectPinsForPreview,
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
  moveProjectIntoFolder,
  isStandaloneProjectContext,
  unregisterCustomProject,
  forgetUnavailableProject,
  remapCustomProjectOnDisk,
  syncProjectFoldersOnDisk,
  hideProjectInTopology,
  assignSessionToProject,
  clearSessionOverride,
  resolveDeletedSessionsStorePath,
  readDeletedSessionTombstones,
  isSessionTombstoned,
  recordDeletedSessionTombstone,
  resolveSessionMetaOverridesPath,
  readSessionMetaOverrides,
  getSessionMetaOverride,
  writeSessionMetaOverride,
  clearSessionMetaOverride,
  purgeOrcaDomainSession,
  updateOrcaDomainSessionTitle,
};
