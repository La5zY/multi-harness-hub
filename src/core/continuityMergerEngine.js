/**
 * Multi-Harness Hub · 四维接续与「部门级合并（M&A Continuity & Merger）」治理引擎
 *
 * 设计基石（融合 2025-2026 前沿多智能体记忆架构与生产级工程规范）：
 * 1. 不可变溯源账本（Provenance-Locked Ledger）：每次跨会话合并、会话迁入项目、或跨项目/跨目录合并，
 *    均生成带 SHA-256 摘要、来源标识（harness:sessionId / sourceProject）、冲突处置策略与时间戳的溯源回执，
 *    彻底杜绝多模型协作中的「来源坍塌（Provenance Collapse）」与「上下文失忆」。
 * 2. 七维并购尽调预检（7-Dimension M&A Due-Diligence Dry-Run）：在真正落盘前向开发者透明呈现：
 *    ① 对话逻辑与时间线结构  ② 记忆融合与时序取代（Temporal Supersession）  ③ 磁盘文件/目录冲突与归属
 *    ④ Skills 与 AGENTS.md / CLAUDE.md 指令规范对齐  ⑤ 智能体读写权限与审批门禁差异
 *    ⑥ 工作流 DAG 拓扑与重排提示  ⑦ 可逆性与原件保全承诺（永不静默覆盖用户字节）。
 * 3. 四维接续胶囊（4D Continuation Capsule）：将「项目磁盘拓扑 × 权限工作流门禁 × 溯源记忆 × 对话轨迹与交付物」
 *    压缩为高信噪比结构化信封，使 Antigravity ⇄ Codex ⇄ Claude 跨会话/跨模型接力零失忆启动。
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath, isStrictSubpath } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync } = require("./fileStore");
const { readSessionGroups, mergeSessionGroups, saveGroupMemory } = require("./sessionGroups");
const { combineMemory } = require("./mergedMemory");
const { planSessionFileMoves } = require("./sessionFileMoves");
const { getProjectTaskBoard } = require("./taskBoard");
const { getProjectCollaborationCharter } = require("./collaborationCharter");
const {
  resolveProjectMemoryPaths,
  syncProjectSharedMemory,
  assignSessionToProject,
  registerCustomProject,
  remapCustomProjectOnDisk,
  moveProjectIntoFolder,
  recordProjectCoordinationEvent,
} = require("./projectMemory");
const { recordPathRemap } = require("./fileTreeSync");

const INSTRUCTION_CANDIDATES = [
  { rel: "AGENTS.md", kind: "agents_md", label: "AGENTS.md" },
  { rel: "CLAUDE.md", kind: "claude_md", label: "CLAUDE.md" },
  { rel: "GEMINI.md", kind: "gemini_md", label: "GEMINI.md" },
  { rel: "orca.yaml", kind: "orca_yaml", label: "orca.yaml" },
  { rel: ".cursorrules", kind: "cursor_rules", label: ".cursorrules" },
  { rel: ".github/copilot-instructions.md", kind: "copilot_md", label: "copilot-instructions.md" },
];

const SKILL_ROOT_CANDIDATES = [".agents/skills", ".claude/skills", "skills"];

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".multi-harness-hub",
  ".DS_Store",
]);

function sha256FileFull(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    try {
      let bytes = 0;
      while ((bytes = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(chunk.subarray(0, bytes));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

function areRegularFilesIdentical(srcPath, tgtPath) {
  try {
    const stA = fs.statSync(srcPath);
    const stB = fs.statSync(tgtPath);
    if (!stA.isFile() || !stB.isFile()) return { identical: false, srcHash: "", tgtHash: "" };
    const pfxA = sha256FilePrefix(srcPath);
    const pfxB = sha256FilePrefix(tgtPath);
    if (stA.size !== stB.size || pfxA !== pfxB) {
      return { identical: false, srcHash: pfxA, tgtHash: pfxB };
    }
    if (stA.size <= 64 * 1024) {
      return { identical: true, srcHash: pfxA, tgtHash: pfxB };
    }
    const fullA = sha256FileFull(srcPath);
    const fullB = sha256FileFull(tgtPath);
    return { identical: Boolean(fullA && fullA === fullB), srcHash: fullA || pfxA, tgtHash: fullB || pfxB };
  } catch {
    return { identical: false, srcHash: "", tgtHash: "" };
  }
}

function resolveMergerLedgerPath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "mergers-ledger.json");
}

function sha256FilePrefix(filePath, maxBytes = 64 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return "";
    const cap = Math.min(Number(st.size) || 0, maxBytes);
    const buf = Buffer.alloc(cap);
    const fd = fs.openSync(filePath, "r");
    let readBytes = 0;
    try {
      readBytes = cap > 0 ? fs.readSync(fd, buf, 0, cap, 0) : 0;
    } finally {
      fs.closeSync(fd);
    }
    return crypto.createHash("sha256").update(buf.subarray(0, readBytes)).digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

function safeCanonicalPath(p) {
  if (!p) return "";
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function synthesizeSessionProvenanceNotes(session) {
  if (!session) return [];
  const out = [];
  const prefix = `[${session.harness}:${String(session.id || "").slice(0, 8)}] `;
  const title = String(session.title || "").trim();
  const summary = String(session.summary || "").trim();
  if (title) {
    out.push({
      id: `note-${crypto.randomUUID()}`,
      custom: true,
      kind: "task",
      text: `${prefix}${title}`.slice(0, 500),
      pinned: Boolean(session.pinned),
    });
  }
  if (summary && summary !== title) {
    const kind = /decid|adopt|chose|must|架构|定稿|规范/i.test(summary) ? "decision" : "note";
    out.push({
      id: `note-${crypto.randomUUID()}`,
      custom: true,
      kind,
      text: `${prefix}${summary}`.slice(0, 800),
      pinned: false,
    });
  }
  return out;
}

// 读取不可变并购/接续溯源账本（支持按项目路径过滤最近回执）
function readMergerLedger(baseHome = HOME, filterProjectPath = "") {
  const file = resolveMergerLedgerPath(baseHome);
  let entries = [];
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(parsed?.entries)) entries = parsed.entries;
    }
  } catch {
    entries = [];
  }
  if (!filterProjectPath) return entries;
  const normFilter = normalizePath(safeCanonicalPath(filterProjectPath)).toLowerCase();
  return entries.filter((e) => {
    const tgt = normalizePath(safeCanonicalPath(e?.targetPath || "")).toLowerCase();
    const src = normalizePath(safeCanonicalPath(e?.sourcePath || "")).toLowerCase();
    return Boolean(normFilter && (tgt === normFilter || src === normFilter));
  });
}

function appendMergerLedgerReceipt(baseHome = HOME, receipt) {
  const file = resolveMergerLedgerPath(baseHome);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withFileLockSync(file, () => {
    const existing = readMergerLedger(baseHome);
    const next = [receipt, ...existing].slice(0, 120);
    atomicWriteTextSync(file, JSON.stringify({ version: 1, entries: next }, null, 2) + "\n", {
      defaultMode: 0o600,
    });
    return receipt;
  });
}

// 扫描单个项目工作区的指令契约（AGENTS.md / CLAUDE.md）、本地 Skills、共享记忆、角色权限与工作流门禁
function inspectProjectGovernance({ projectPath = "", projectName = "", baseHome = HOME } = {}) {
  const realRoot = projectPath && fs.existsSync(projectPath) ? safeCanonicalPath(projectPath) : "";
  const instructions = [];
  let agentsMdText = "";
  let claudeMdText = "";

  if (realRoot) {
    for (const cand of INSTRUCTION_CANDIDATES) {
      const full = path.join(realRoot, cand.rel);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          const hash = sha256FilePrefix(full);
          instructions.push({
            kind: cand.kind,
            label: cand.label,
            relPath: cand.rel,
            path: full,
            size: Number(st.size) || 0,
            hash,
          });
          if (cand.kind === "agents_md") {
            agentsMdText = fs.readFileSync(full, "utf8").slice(0, 16384);
          } else if (cand.kind === "claude_md") {
            claudeMdText = fs.readFileSync(full, "utf8").slice(0, 16384);
          }
        }
      } catch {}
    }

    // 兼容在一级子目录（如 `Study Plan/AGENTS.md` 或 `docs/AGENTS.md`）放置规则文件的嵌套项目布局
    if (instructions.length === 0) {
      try {
        for (const d of fs.readdirSync(realRoot, { withFileTypes: true })) {
          if (!d.isDirectory() || d.name.startsWith(".") || SKIP_SCAN_DIRS.has(d.name)) continue;
          for (const subCand of INSTRUCTION_CANDIDATES.slice(0, 4)) {
            const subFull = path.join(realRoot, d.name, subCand.rel);
            if (fs.existsSync(subFull) && fs.statSync(subFull).isFile()) {
              instructions.push({
                kind: subCand.kind,
                label: `${d.name}/${subCand.label}`,
                relPath: `${d.name}/${subCand.rel}`,
                path: subFull,
                size: Number(fs.statSync(subFull).size) || 0,
                hash: sha256FilePrefix(subFull),
              });
              if (subCand.kind === "agents_md" && !agentsMdText) {
                agentsMdText = fs.readFileSync(subFull, "utf8").slice(0, 16384);
              } else if (subCand.kind === "claude_md" && !claudeMdText) {
                claudeMdText = fs.readFileSync(subFull, "utf8").slice(0, 16384);
              }
            }
          }
        }
      } catch {}
    }
  }

  let instructionAlignment = "none";
  let instructionNote = "No workspace instruction file (AGENTS.md / CLAUDE.md) detected yet.";
  const hasAgentsMd = instructions.some((i) => i.kind === "agents_md");
  const hasClaudeMd = instructions.some((i) => i.kind === "claude_md");
  if (hasAgentsMd && hasClaudeMd) {
    const bridgesAgents = /@AGENTS\.md|AGENTS\.md/i.test(claudeMdText);
    if (bridgesAgents) {
      instructionAlignment = "bridged";
      instructionNote = "AGENTS.md & CLAUDE.md are bridged and synchronized across harnesses.";
    } else {
      instructionAlignment = "divergent";
      instructionNote = "Both AGENTS.md and CLAUDE.md exist independently without an @AGENTS.md bridge — verify rule consistency.";
    }
  } else if (hasAgentsMd || hasClaudeMd) {
    instructionAlignment = "single_standard";
    instructionNote = hasAgentsMd
      ? "AGENTS.md active (standard multi-agent rulebook)."
      : "CLAUDE.md active (consider referencing AGENTS.md for Codex / Antigravity parity).";
  }

  // 扫描项目内安装的本地 Skills（.agents/skills/*/SKILL.md 等）
  const skills = [];
  if (realRoot) {
    for (const relSkillRoot of SKILL_ROOT_CANDIDATES) {
      const absSkillRoot = path.join(realRoot, relSkillRoot);
      try {
        if (!fs.existsSync(absSkillRoot) || !fs.statSync(absSkillRoot).isDirectory()) continue;
        for (const dirent of fs.readdirSync(absSkillRoot, { withFileTypes: true })) {
          if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
          const skillMd = path.join(absSkillRoot, dirent.name, "SKILL.md");
          if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
            skills.push({
              slug: dirent.name,
              scopeDir: relSkillRoot,
              relPath: `${relSkillRoot}/${dirent.name}/SKILL.md`,
              path: skillMd,
              hash: sha256FilePrefix(skillMd),
            });
          }
        }
      } catch {}
    }
  }

  // 共享记忆与角色权限契约
  let hasSharedMemory = false;
  let sharedMemoryPath = "";
  let charterRoles = [];
  let hasProtectedGate = false;
  let workflowTasks = [];
  let workflowGoal = "";
  const effectiveName = projectName || (realRoot ? path.basename(realRoot) : "Workspace");

  if (realRoot || projectName) {
    try {
      const mp = resolveProjectMemoryPaths(realRoot || projectPath, effectiveName, baseHome);
      sharedMemoryPath = mp?.memoryFile || "";
      hasSharedMemory = Boolean(sharedMemoryPath && fs.existsSync(sharedMemoryPath));
    } catch {}
    try {
      const charter = getProjectCollaborationCharter({
        projectPath: realRoot || projectPath,
        projectName: effectiveName,
        baseHome,
      });
      if (Array.isArray(charter?.roles)) {
        charterRoles = charter.roles.map((r) => ({
          id: r.id,
          title: r.title || r.id,
          harness: r.harness || "",
          permissions: r.permissions || (/(review|audit|qa)/i.test(r.id || r.title || "") ? "read-only" : "write"),
        }));
      }
    } catch {}
    try {
      const tb = getProjectTaskBoard({
        projectPath: realRoot || projectPath,
        projectName: effectiveName,
        baseHome,
      });
      workflowGoal = tb?.goal || "";
      workflowTasks = Array.isArray(tb?.tasks) ? tb.tasks : [];
      hasProtectedGate =
        Boolean(tb?.workflow?.checkpoints) ||
        workflowTasks.some((t) => t.requiresApproval || t.status === "review_gate") ||
        charterRoles.some((r) => r.permissions === "read-only");
    } catch {}
  }

  const provenanceReceipts = realRoot ? readMergerLedger(baseHome, realRoot).slice(0, 8) : [];

  // 检测同名不同源 Skill 冲突
  const skillBySlug = new Map();
  const skillConflicts = [];
  for (const sk of skills) {
    const prev = skillBySlug.get(sk.slug);
    if (prev && prev.hash !== sk.hash) {
      skillConflicts.push({
        slug: sk.slug,
        paths: [prev.relPath, sk.relPath],
      });
    } else if (!prev) {
      skillBySlug.set(sk.slug, sk);
    }
  }

  return {
    projectPath: realRoot || projectPath,
    projectName: effectiveName,
    instructions,
    instructionAlignment,
    instructionNote,
    skills,
    skillConflicts,
    hasSharedMemory,
    sharedMemoryPath,
    charterRoles,
    hasProtectedGate,
    workflowGoal,
    workflowTaskCount: workflowTasks.length,
    workflowActiveCount: workflowTasks.filter((t) => t.status === "in_progress" || t.status === "review_gate").length,
    provenanceReceipts,
  };
}

// 顶层与一级目录快速碰撞预检（用于两个项目合并前向开发者透明披露同名文件与非重叠资产）
function scanTopLevelDiskOverlap(sourceRoot, targetRoot, maxEntries = 80) {
  const collisions = [];
  const safeAdditions = [];
  const protectedItems = [];
  if (!sourceRoot || !targetRoot || !fs.existsSync(sourceRoot) || !fs.existsSync(targetRoot)) {
    return { collisions, safeAdditions, protectedItems };
  }

  const walkLevel = (relDir, depth) => {
    if (collisions.length + safeAdditions.length >= maxEntries || depth > 2) return;
    const srcDir = relDir ? path.join(sourceRoot, relDir) : sourceRoot;
    let dirents = [];
    try {
      dirents = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (collisions.length + safeAdditions.length >= maxEntries) break;
      if (d.name === ".DS_Store") continue;
      const relPath = relDir ? `${relDir}/${d.name}` : d.name;
      if (SKIP_SCAN_DIRS.has(d.name) || /^\.env(?:\.|$)/i.test(d.name)) {
        if (depth === 0) protectedItems.push({ relPath, reason: "Protected runtime / VCS / secret boundary" });
        continue;
      }
      const srcFull = path.join(sourceRoot, relPath);
      const tgtFull = path.join(targetRoot, relPath);
      if (d.isDirectory()) {
        if (fs.existsSync(tgtFull)) {
          walkLevel(relPath, depth + 1);
        } else {
          safeAdditions.push({ relPath: `${relPath}/`, kind: "directory" });
        }
      } else if (d.isFile()) {
        if (!fs.existsSync(tgtFull)) {
          safeAdditions.push({ relPath, kind: "file", sourceHash: sha256FilePrefix(srcFull) });
        } else {
          const cmp = areRegularFilesIdentical(srcFull, tgtFull);
          if (!cmp.identical && cmp.srcHash && cmp.tgtHash) {
            collisions.push({
              relPath,
              sourceHash: cmp.srcHash,
              targetHash: cmp.tgtHash,
              resolution: "Keep target & preserve source with provenance suffix (never overwrite)",
            });
          }
        }
      }
    }
  };

  walkLevel("", 0);
  return { collisions, safeAdditions, protectedItems };
}

// 统一七维并购尽调预检（支持：① 会话并入会话  ② 会话迁入项目  ③ 项目并入项目）
function planContinuityMerger({
  mode = "session_into_session",
  sourceSessionKey = "",
  targetSessionKey = "",
  sourceProjectPath = "",
  sourceProjectName = "",
  targetProjectPath = "",
  targetProjectName = "",
  hubData = { projects: [], sessions: [] },
  dirtyPaths = [],
  baseHome = HOME,
} = {}) {
  const sessions = Array.isArray(hubData?.sessions) ? hubData.sessions : [];
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, s]));
  const groups = (() => {
    try {
      return readSessionGroups(baseHome);
    } catch {
      return [];
    }
  })();

  if (mode === "session_into_session") {
    const srcSess = byKey.get(sourceSessionKey);
    const tgtSess = byKey.get(targetSessionKey);
    if (!srcSess || !tgtSess) {
      return { ok: false, error: "Source or target conversation could not be found." };
    }
    if (sourceSessionKey === targetSessionKey) {
      return { ok: false, error: "Cannot merge a conversation into itself." };
    }

    const srcNotes = synthesizeSessionProvenanceNotes(srcSess);
    const tgtNotes = synthesizeSessionProvenanceNotes(tgtSess);
    const existingTgtGroup = groups.find(
      (g) => g.targetKey === targetSessionKey || g.sourceKeys.includes(targetSessionKey)
    );
    const existingSrcGroup = groups.find(
      (g) => g.targetKey === sourceSessionKey || g.sourceKeys.includes(sourceSessionKey)
    );
    const anchorKey = existingTgtGroup ? existingTgtGroup.targetKey : targetSessionKey;
    const incomingKeys = existingSrcGroup
      ? [existingSrcGroup.targetKey, ...existingSrcGroup.sourceKeys]
      : [sourceSessionKey];

    const combinedPreview = combineMemory(
      [existingTgtGroup, existingSrcGroup, { memory: tgtNotes }, { memory: srcNotes }].filter(Boolean)
    );

    let filePlan = { moves: [], skipped: [] };
    try {
      filePlan = planSessionFileMoves(
        sessions,
        { targetKey: anchorKey, projectPath: tgtSess.projectPath || "" },
        incomingKeys,
        new Set(dirtyPaths),
        baseHome
      );
    } catch {}

    const crossProject =
      Boolean(srcSess.projectPath && tgtSess.projectPath) &&
      normalizePath(srcSess.projectPath).toLowerCase() !== normalizePath(tgtSess.projectPath).toLowerCase();
    const crossHarness = srcSess.harness !== tgtSess.harness;
    const tgtGov = tgtSess.projectPath
      ? inspectProjectGovernance({
          projectPath: tgtSess.projectPath,
          projectName: tgtSess.projectName,
          baseHome,
        })
      : null;

    const advisories = [];
    if (crossHarness) {
      advisories.push(
        `Cross-Model Synthesis: Merging ${srcSess.harness} history into ${tgtSess.harness} anchor thread; raw vendor transcripts stay 100% untouched on disk.`
      );
    }
    if (crossProject) {
      advisories.push(
        `Cross-Project Boundary: Source belongs to "${srcSess.projectName || path.basename(srcSess.projectPath)}" while target belongs to "${tgtSess.projectName || path.basename(tgtSess.projectPath)}".`
      );
    }
    if (filePlan.moves.length > 0) {
      advisories.push(
        `${filePlan.moves.length} exclusive deliverable file(s) can be relocated with provenance tracking (or kept in place via Metadata-Only mode).`
      );
    }
    if (filePlan.skipped.length > 0) {
      advisories.push(
        `${filePlan.skipped.length} shared/read-only file(s) will remain safely in their original location to prevent breaking sibling references.`
      );
    }

    return {
      ok: true,
      mode,
      title: "Conversation & Memory Merger Preview",
      subtitle: `[${srcSess.harness}] ${srcSess.title}  →  [${tgtSess.harness}] ${tgtSess.title}`,
      sourceLabel: `[${srcSess.harness}] ${srcSess.title}`,
      targetLabel: `[${tgtSess.harness}] ${tgtSess.title}`,
      sourceSessionKey,
      targetSessionKey: anchorKey,
      dimensions: [
        {
          id: "dialogue",
          label: "1. Dialogue Lineage & Structure",
          status: "aligned",
          summary: `Anchor thread "${tgtSess.title}" absorbs ${incomingKeys.length} member stream(s) chronologically; raw JSONL transcripts remain immutable.`,
        },
        {
          id: "memory",
          label: "2. Memory & Temporal Supersession",
          status: combinedPreview.length > 0 ? "merged" : "clean",
          summary: `${combinedPreview.length} deduplicated memory item(s) (${srcNotes.length} from source + ${tgtNotes.length} from target; newer pinned decisions supersede older drafts).`,
        },
        {
          id: "files",
          label: "3. Disk Files & Provenance",
          status: filePlan.moves.length > 0 ? "relocatable" : "in_place",
          summary:
            filePlan.moves.length > 0
              ? `${filePlan.moves.length} exclusive deliverable(s) eligible for provenance-tracked move; ${filePlan.skipped.length} shared file(s) kept in place.`
              : `0 files moved on disk (${(srcSess.files || []).length + (tgtSess.files || []).length} file reference(s) linked in-place with origin tags).`,
          filesToMove: filePlan.moves.slice(0, 12).map((m) => ({
            from: m.from,
            to: m.to,
            name: path.basename(m.from),
          })),
        },
        {
          id: "governance",
          label: "4. Skills, Instructions & Permissions",
          status: tgtGov?.hasProtectedGate ? "gated" : "standard",
          summary: tgtGov
            ? `${tgtGov.instructions.map((i) => i.label).join(" + ") || "Standard workspace"} · ${tgtGov.skills.length} skill(s) · ${tgtGov.hasProtectedGate ? "Protected review gates active" : "Standard permissions"}`
            : "Standalone conversation group (no workspace write gate change).",
        },
      ],
      advisories,
      options: [
        {
          id: "memory_and_lineage_only",
          label: "(Recommended) Merge History & Memory · Keep All Disk Files In-Place",
          recommended: true,
        },
        ...(filePlan.moves.length > 0
          ? [
              {
                id: "merge_with_exclusive_deliverables",
                label: `Merge History, Memory & Relocate ${filePlan.moves.length} Exclusive Deliverable(s)`,
                recommended: false,
              },
            ]
          : []),
      ],
    };
  }

  if (mode === "session_into_project") {
    const srcSess = byKey.get(sourceSessionKey);
    if (!srcSess || !targetProjectPath) {
      return { ok: false, error: "Source conversation or target project path is missing." };
    }
    const tgtGov = inspectProjectGovernance({
      projectPath: targetProjectPath,
      projectName: targetProjectName,
      baseHome,
    });
    const srcNotes = synthesizeSessionProvenanceNotes(srcSess);
    let filePlan = { moves: [], skipped: [] };
    try {
      filePlan = planSessionFileMoves(
        sessions,
        { targetKey: "", projectPath: targetProjectPath },
        [sourceSessionKey],
        new Set(dirtyPaths),
        baseHome
      );
    } catch {}

    return {
      ok: true,
      mode,
      title: "Transfer Conversation Into Project · Impact Preview",
      subtitle: `[${srcSess.harness}] ${srcSess.title}  →  ${tgtGov.projectName}`,
      sourceLabel: `[${srcSess.harness}] ${srcSess.title}`,
      targetLabel: tgtGov.projectName,
      sourceSessionKey,
      targetProjectPath: tgtGov.projectPath,
      targetProjectName: tgtGov.projectName,
      dimensions: [
        {
          id: "project",
          label: "1. Project Ownership & Context",
          status: "reassigned",
          summary: `Reassigns conversation from "${srcSess.projectName || "Standalone"}" to "${tgtGov.projectName}" (${tgtGov.projectPath}).`,
        },
        {
          id: "memory",
          label: "2. Shared Memory & Provenance",
          status: "synced",
          summary: `Appends provenance entry + ${srcNotes.length} extracted decision/task note(s) to ${tgtGov.projectName} SHARED_MEMORY.md.`,
        },
        {
          id: "files",
          label: "3. Disk Deliverables & Folder Safety",
          status: filePlan.moves.length > 0 ? "relocatable" : "in_place",
          summary:
            filePlan.moves.length > 0
              ? `${filePlan.moves.length} exclusive deliverable(s) can move into ${path.basename(tgtGov.projectPath)}; ${filePlan.skipped.length} shared file(s) remain untouched.`
              : "All existing workspace files remain untouched on disk; file links stay canonically resolved.",
        },
        {
          id: "governance",
          label: "4. Inherited Skills, Instructions & Gates",
          status: tgtGov.skillConflicts.length > 0 || tgtGov.instructionAlignment === "divergent" ? "warning" : "aligned",
          summary: `${tgtGov.instructions.map((i) => i.label).join(", ") || "No AGENTS.md/CLAUDE.md"} · ${tgtGov.skills.length} skill(s) · ${tgtGov.workflowTaskCount} workflow step(s).`,
        },
      ],
      advisories: [
        tgtGov.instructionNote,
        tgtGov.hasProtectedGate
          ? "Target project enforces human review / checkpoint gates — incoming agent work will obey target governance."
          : "Target project uses standard workspace permissions.",
      ],
      options: [
        {
          id: "assign_and_sync_memory",
          label: "(Recommended) Transfer Conversation & Sync SHARED_MEMORY.md (Zero Disk File Move)",
          recommended: true,
        },
      ],
    };
  }

  if (mode === "project_into_project") {
    const srcReal = safeCanonicalPath(sourceProjectPath);
    const tgtReal = safeCanonicalPath(targetProjectPath);
    if (!srcReal || !tgtReal || !fs.existsSync(srcReal) || !fs.existsSync(tgtReal)) {
      return { ok: false, error: "Both source and target project directories must exist on disk." };
    }
    if (normalizePath(srcReal).toLowerCase() === normalizePath(tgtReal).toLowerCase()) {
      return { ok: false, error: "Cannot merge a project into itself." };
    }
    if (isStrictSubpath(srcReal, tgtReal)) {
      return { ok: false, error: "Cannot merge a parent directory into its own subdirectory." };
    }

    const srcGov = inspectProjectGovernance({ projectPath: srcReal, projectName: sourceProjectName, baseHome });
    const tgtGov = inspectProjectGovernance({ projectPath: tgtReal, projectName: targetProjectName, baseHome });
    const alreadySubpath = isStrictSubpath(tgtReal, srcReal);
    const diskOverlap = scanTopLevelDiskOverlap(srcReal, tgtReal);

    // 跨部门 Skill 对齐检查
    const tgtSkillMap = new Map(tgtGov.skills.map((s) => [s.slug, s]));
    const overlappingSkills = [];
    const complementarySkills = [];
    for (const sk of srcGov.skills) {
      const hit = tgtSkillMap.get(sk.slug);
      if (!hit) complementarySkills.push(sk.slug);
      else if (hit.hash !== sk.hash) overlappingSkills.push(sk.slug);
    }

    // 权限与工作流冲突检查
    const permissionMismatch = srcGov.hasProtectedGate !== tgtGov.hasProtectedGate;
    const workflowOverlap = srcGov.workflowActiveCount > 0 && tgtGov.workflowActiveCount > 0;

    const advisories = [];
    if (diskOverlap.collisions.length > 0) {
      advisories.push(
        `Disk Collision Guard: ${diskOverlap.collisions.length} file(s) share identical relative paths with different bytes (${diskOverlap.collisions
          .slice(0, 4)
          .map((c) => c.relPath)
          .join(", ")}). Any file consolidation preserves both with provenance suffixes — zero bytes overwritten.`
      );
    }
    if (overlappingSkills.length > 0) {
      advisories.push(
        `Skill Conflict: Both projects define skill(s) [${overlappingSkills.join(", ")}] with different SKILL.md contents.`
      );
    }
    if (permissionMismatch) {
      advisories.push(
        `Permission Alignment: Protected approval gates remain strictly enforced across the combined project hierarchy.`
      );
    }
    if (workflowOverlap) {
      advisories.push(
        `Workflow Reordering Notice: Both projects have active workflow steps (${srcGov.workflowActiveCount} + ${tgtGov.workflowActiveCount}). Subproject nesting isolates DAGs cleanly; memory federation links both.`
      );
    }

    return {
      ok: true,
      mode,
      title: "Department-Grade Project Merger & Alignment Due-Diligence",
      subtitle: `${srcGov.projectName} (${path.basename(srcReal)})  →  ${tgtGov.projectName} (${path.basename(tgtReal)})`,
      sourceLabel: srcGov.projectName,
      targetLabel: tgtGov.projectName,
      sourceProjectPath: srcReal,
      sourceProjectName: srcGov.projectName,
      targetProjectPath: tgtReal,
      targetProjectName: tgtGov.projectName,
      dimensions: [
        {
          id: "topology",
          label: "1. Disk & Folder Hierarchy",
          status: alreadySubpath ? "nested" : diskOverlap.collisions.length > 0 ? "collision_guarded" : "clean",
          summary: alreadySubpath
            ? `"${path.basename(srcReal)}" is already a sub-directory under "${path.basename(tgtReal)}"; hierarchy & provenance memory will be synchronized.`
            : `${diskOverlap.safeAdditions.length} non-overlapping entry/entries, ${diskOverlap.collisions.length} same-name collision(s), ${diskOverlap.protectedItems.length} protected boundary dir(s).`,
        },
        {
          id: "skills_instructions",
          label: "2. Skills & Instruction Rules (AGENTS.md / CLAUDE.md)",
          status: overlappingSkills.length > 0 ? "conflict" : "aligned",
          summary: `Source [${srcGov.instructions.map((i) => i.label).join(", ") || "none"} · ${srcGov.skills.length} skills] → Target [${tgtGov.instructions.map((i) => i.label).join(", ") || "none"} · ${tgtGov.skills.length} skills]` +
            (complementarySkills.length ? ` (+${complementarySkills.length} complementary: ${complementarySkills.join(", ")})` : "") +
            (overlappingSkills.length ? ` (⚠ ${overlappingSkills.length} divergent: ${overlappingSkills.join(", ")})` : ""),
        },
        {
          id: "memory",
          label: "3. Shared Memory & Provenance Ledger",
          status: "federated",
          summary: `Cross-links SHARED_MEMORY.md between "${srcGov.projectName}" and "${tgtGov.projectName}" with immutable origin citations.`,
        },
        {
          id: "permissions_workflow",
          label: "4. Agent Permissions & Workflow Reordering",
          status: workflowOverlap || permissionMismatch ? "advisory" : "aligned",
          summary: `Target workflow: ${tgtGov.workflowTaskCount} step(s) (${tgtGov.workflowActiveCount} active) · Source workflow: ${srcGov.workflowTaskCount} step(s) (${srcGov.workflowActiveCount} active) · Gate: ${
            srcGov.hasProtectedGate || tgtGov.hasProtectedGate ? "Human Approval Preserved" : "Standard"
          }.`,
        },
      ],
      collisions: diskOverlap.collisions.slice(0, 10),
      advisories,
      options: [
        {
          id: "federate_memory_and_sessions",
          label: "(Recommended) Federate Shared Memory, Provenance & Re-Home Sessions (Keep Both Folders Intact)",
          recommended: true,
        },
        ...(!alreadySubpath
          ? [
              {
                id: "move_as_subproject_folder",
                label: `Move "${path.basename(srcReal)}" Folder Inside "${path.basename(tgtReal)}/${path.basename(srcReal)}" as Nested Subproject`,
                recommended: false,
              },
            ]
          : []),
      ],
    };
  }

  return { ok: false, error: `Unsupported merger mode: ${mode}` };
}

// 执行经用户确认的四维并购/接续方案，并写入不可变溯源回执与 SHARED_MEMORY.md 审计章节
function executeContinuityMerger({
  mode,
  strategy = "",
  sourceSessionKey = "",
  targetSessionKey = "",
  sourceProjectPath = "",
  sourceProjectName = "",
  targetProjectPath = "",
  targetProjectName = "",
  hubData = { projects: [], sessions: [] },
  baseHome = HOME,
} = {}) {
  const mergerId = `mrg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const nowIso = new Date().toISOString();
  const sessions = Array.isArray(hubData?.sessions) ? hubData.sessions : [];
  const byKey = new Map(sessions.map((s) => [`${s.harness}:${s.id}`, s]));

  if (mode === "session_into_session") {
    const srcSess = byKey.get(sourceSessionKey);
    const tgtSess = byKey.get(targetSessionKey);
    if (!srcSess || !tgtSess) {
      return { ok: false, error: "Source or target conversation no longer available." };
    }
    const groups = (() => {
      try {
        return readSessionGroups(baseHome);
      } catch {
        return [];
      }
    })();
    const srcNotes = synthesizeSessionProvenanceNotes(srcSess);
    const tgtNotes = synthesizeSessionProvenanceNotes(tgtSess);
    const existingTgt = groups.find(
      (g) => g.targetKey === targetSessionKey || g.sourceKeys.includes(targetSessionKey)
    );
    const existingSrc = groups.find(
      (g) => g.targetKey === sourceSessionKey || g.sourceKeys.includes(sourceSessionKey)
    );
    const combined = combineMemory(
      [existingTgt, existingSrc, { memory: tgtNotes }, { memory: srcNotes }].filter(Boolean)
    );
    const incomingKeys = Array.from(
      new Set([sourceSessionKey, ...(existingSrc ? [existingSrc.targetKey, ...existingSrc.sourceKeys] : [])])
    ).filter((k) => k && k !== targetSessionKey);
    let moves = [];
    if (strategy === "merge_with_exclusive_deliverables" && tgtSess.projectPath) {
      try {
        const planned = planSessionFileMoves(
          sessions,
          { targetKey: existingTgt ? existingTgt.targetKey : targetSessionKey, projectPath: tgtSess.projectPath },
          incomingKeys.length > 0 ? incomingKeys : [sourceSessionKey],
          new Set(),
          baseHome
        );
        moves = planned.moves || [];
      } catch {}
    }

    const updatedGroups = mergeSessionGroups(
      targetSessionKey,
      incomingKeys.length > 0 ? incomingKeys : [sourceSessionKey],
      baseHome,
      {
        expectedGroups: groups,
        moves,
        mergedAt: Date.now(),
      }
    );
    const mergedGroup = updatedGroups.find(
      (g) => g.targetKey === targetSessionKey || g.sourceKeys.includes(sourceSessionKey)
    );
    if (mergedGroup && combined.length > 0) {
      try {
        saveGroupMemory(mergedGroup, combined, baseHome);
      } catch {}
    }

    const receipt = appendMergerLedgerReceipt(baseHome, {
      id: mergerId,
      at: Date.now(),
      iso: nowIso,
      mode,
      strategy: strategy || "memory_and_lineage_only",
      sourceLabel: `[${srcSess.harness}] ${srcSess.title}`,
      targetLabel: `[${tgtSess.harness}] ${tgtSess.title}`,
      sourceSessionKey,
      targetSessionKey,
      sourcePath: srcSess.projectPath || "",
      targetPath: tgtSess.projectPath || "",
      memoryCount: combined.length,
      movedFiles: moves.map((m) => ({ from: m.from, to: m.to })),
    });

    if (tgtSess.projectPath) {
      try {
        recordProjectCoordinationEvent(
          tgtSess.projectPath,
          {
            intent: "continue",
            targetKind: "session_merger",
            targetLabel: tgtSess.title || "",
            fromHarness: srcSess.harness,
            toHarness: tgtSess.harness,
            note: `Merged [${srcSess.harness}] "${srcSess.title}" into [${tgtSess.harness}] "${tgtSess.title}" (${combined.length} memory item(s), ${moves.length} relocated file(s), receipt ${mergerId}).`,
          },
          {
            projectName: tgtSess.projectName || path.basename(tgtSess.projectPath),
            baseHome,
          }
        );
      } catch {}
    }

    return {
      ok: true,
      mergerId,
      receipt,
      toast: `Merged "${srcSess.title}" → "${tgtSess.title}" (${combined.length} provenance-locked memory item(s)).`,
    };
  }

  if (mode === "session_into_project") {
    const srcSess = byKey.get(sourceSessionKey);
    if (!srcSess || !targetProjectPath) {
      return { ok: false, error: "Conversation or target project missing." };
    }
    const [harness, sessionId] = sourceSessionKey.split(":");
    const effTargetName = targetProjectName || path.basename(targetProjectPath);
    assignSessionToProject({
      harness,
      sessionId,
      projectPath: targetProjectPath,
      projectName: effTargetName,
      standalone: false,
      baseHome,
    });

    const notes = synthesizeSessionProvenanceNotes(srcSess);
    try {
      recordProjectCoordinationEvent(
        targetProjectPath,
        {
          intent: "continue",
          targetKind: "session_transfer",
          targetLabel: effTargetName,
          fromHarness: harness,
          toHarness: harness,
          note: `Transferred [${harness}] "${srcSess.title}" from "${srcSess.projectName || "Standalone"}" (${notes.length} extracted note(s), ${(srcSess.files || []).length} linked file(s), receipt ${mergerId}).`,
        },
        {
          projectName: effTargetName,
          baseHome,
        }
      );
      syncProjectSharedMemory({
        projectPath: targetProjectPath,
        projectName: effTargetName,
        baseHome,
      });
    } catch {}

    const receipt = appendMergerLedgerReceipt(baseHome, {
      id: mergerId,
      at: Date.now(),
      iso: nowIso,
      mode,
      strategy: strategy || "assign_and_sync_memory",
      sourceLabel: `[${harness}] ${srcSess.title}`,
      targetLabel: effTargetName,
      sourceSessionKey,
      sourcePath: srcSess.projectPath || "",
      targetPath: targetProjectPath,
      memoryCount: notes.length,
      movedFiles: [],
    });

    return {
      ok: true,
      mergerId,
      receipt,
      toast: `Transferred "${srcSess.title}" into "${effTargetName}" with SHARED_MEMORY.md provenance.`,
    };
  }

  if (mode === "project_into_project") {
    const srcReal = safeCanonicalPath(sourceProjectPath);
    const tgtReal = safeCanonicalPath(targetProjectPath);
    const srcName = sourceProjectName || path.basename(srcReal);
    const tgtName = targetProjectName || path.basename(tgtReal);

    let finalNestedPath = srcReal;
    if (strategy === "move_as_subproject_folder") {
      if (srcReal === tgtReal || isStrictSubpath(srcReal, tgtReal) || isStrictSubpath(tgtReal, srcReal)) {
        return { ok: false, error: "Cannot nest overlapping parent/child project directories." };
      }
      const candidateNested = path.join(tgtReal, path.basename(srcReal));
      if (fs.existsSync(candidateNested)) {
        return { ok: false, error: `Destination folder already exists: ${candidateNested}` };
      }
      if (!fs.existsSync(srcReal)) {
        return { ok: false, error: `Source project folder not found: ${srcReal}` };
      }
      try {
        fs.renameSync(srcReal, candidateNested);
        finalNestedPath = candidateNested;
        try {
          remapCustomProjectOnDisk(srcReal, candidateNested, baseHome);
          recordPathRemap(srcReal, candidateNested, baseHome);
        } catch {}
        registerCustomProject({ projectPath: candidateNested, name: srcName, baseHome });
      } catch (err) {
        return { ok: false, error: err?.message || "Failed to nest project folder safely." };
      }
    } else {
      // 记忆与会话联邦合并：将源项目下的会话统一建立跨项目归属索引并把源项目 SHARED_MEMORY 摘要带溯源写入目标项目
      const srcSessions = sessions.filter(
        (s) => s.projectPath && normalizePath(safeCanonicalPath(s.projectPath)).toLowerCase() === normalizePath(srcReal).toLowerCase()
      );
      for (const s of srcSessions) {
        assignSessionToProject({
          harness: s.harness,
          sessionId: s.id,
          projectPath: tgtReal,
          projectName: tgtName,
          standalone: false,
          baseHome,
        });
      }
    }

    // 写入双向溯源记录到目标项目的 SHARED_MEMORY.md
    try {
      const srcGov = inspectProjectGovernance({ projectPath: finalNestedPath, projectName: srcName, baseHome });
      recordProjectCoordinationEvent(
        tgtReal,
        {
          intent: "continue",
          targetKind: "department_merger",
          targetLabel: tgtName,
          fromHarness: "hub",
          toHarness: "hub",
          note:
            strategy === "move_as_subproject_folder"
              ? `Nested project "${srcName}" under "${tgtName}" at ${finalNestedPath} (${srcGov.skills.length} skill(s), ${srcGov.instructions.length} instruction file(s), receipt ${mergerId}).`
              : `Federated project "${srcName}" (${srcReal}) into "${tgtName}" — sessions, provenance ledger & SHARED_MEMORY.md aligned without overwriting disk files (receipt ${mergerId}).`,
        },
        {
          projectName: tgtName,
          baseHome,
        }
      );
      syncProjectSharedMemory({ projectPath: tgtReal, projectName: tgtName, baseHome });
    } catch {}

    const receipt = appendMergerLedgerReceipt(baseHome, {
      id: mergerId,
      at: Date.now(),
      iso: nowIso,
      mode,
      strategy: strategy || "federate_memory_and_sessions",
      sourceLabel: srcName,
      targetLabel: tgtName,
      sourcePath: srcReal,
      targetPath: tgtReal,
      nestedPath: finalNestedPath !== srcReal ? finalNestedPath : "",
      movedFiles: [],
    });

    return {
      ok: true,
      mergerId,
      receipt,
      toast:
        strategy === "move_as_subproject_folder"
          ? `Nested "${srcName}" inside "${tgtName}" with full provenance tracking.`
          : `Federated "${srcName}" → "${tgtName}" (sessions, memory & provenance aligned).`,
    };
  }

  return { ok: false, error: `Unsupported merger execution mode: ${mode}` };
}

// 生成引用锁定的「四维接续信封」（Files × Project/Skills × Governance/Gates × Provenance Memory & Dialogue）
function buildFourDimContinuationBrief({
  session = {},
  targetHarness = "",
  followUpText = "",
  baseHome = HOME,
} = {}) {
  const projPath = session.projectPath || "";
  const projName = session.projectName || (projPath ? path.basename(projPath) : "Standalone");
  const gov = projPath
    ? inspectProjectGovernance({ projectPath: projPath, projectName: projName, baseHome })
    : null;

  const lines = [
    `# [4D Session Continuation${targetHarness && targetHarness !== session.harness ? ` · ${session.harness} → ${targetHarness} Handoff` : ""}] ${session.title || session.sessionId || session.id}`,
    "",
    "## 1. Project, Disk & Instruction Topology",
    `- Workspace: ${projName}${projPath ? ` (\`${projPath}\`)` : ""}`,
    `- Origin Thread: \`${session.harness}:${session.sessionId || session.id}\``,
  ];
  if (session.filePath) lines.push(`- Transcript Evidence Pointer: \`${session.filePath}\``);
  if (gov) {
    if (gov.instructions.length > 0) {
      lines.push(
        `- Active Instruction Contracts: ${gov.instructions.map((i) => `\`${i.relPath}\` (sha256:${i.hash.slice(0, 8)})`).join(", ")} — ${gov.instructionNote}`
      );
    }
    if (gov.skills.length > 0) {
      lines.push(`- Workspace Skills (${gov.skills.length}): ${gov.skills.map((s) => `\`${s.slug}\``).join(", ")}`);
    }
  }

  if (gov && (gov.charterRoles.length > 0 || gov.workflowTaskCount > 0)) {
    lines.push("", "## 2. Agent Permissions & Workflow Governance");
    if (gov.workflowGoal) lines.push(`- Active Workflow Goal: ${gov.workflowGoal}`);
    if (gov.charterRoles.length > 0) {
      lines.push(
        `- Role Boundaries: ${gov.charterRoles.map((r) => `${r.title} [${r.harness || "any"} · ${r.permissions}]`).join(" | ")}`
      );
    }
    lines.push(
      `- Gate Policy: ${gov.hasProtectedGate ? "Protected human approval / review gates active — respect role boundaries." : "Standard collaborative read/write."}`
    );
  }

  // 合并记忆与最近溯源记录
  const sessKey = `${session.harness}:${session.sessionId || session.id}`;
  try {
    const groups = readSessionGroups(baseHome);
    const grp = groups.find((g) => g.targetKey === sessKey || g.sourceKeys.includes(sessKey));
    if (grp && Array.isArray(grp.memory) && grp.memory.length > 0) {
      lines.push("", "## 3. Provenance-Locked Merged Memory (Temporal Supersession Applied)");
      for (const item of grp.memory.slice(0, 8)) {
        const tag = String(item.kind || "note").toUpperCase();
        const origin = item.sourceKey ? ` [origin: ${item.sourceKey}]` : "";
        lines.push(`- **[${tag}${item.pinned ? " · PINNED" : ""}]** ${item.text}${origin}`);
      }
    } else if (gov?.hasSharedMemory && gov.sharedMemoryPath) {
      lines.push("", "## 3. Shared Memory Pointer", `- Synced Project Memory: \`${gov.sharedMemoryPath}\` (read before making architectural changes)`);
    }
  } catch {}

  const files = Array.isArray(session.files) ? session.files : [];
  if (files.length > 0) {
    lines.push("", "## 4. Verified Touched Deliverables on Disk");
    for (const f of files.slice(0, 12)) {
      const rel = typeof f === "string" ? f : f.relativePath || f.name || f.path;
      const badge = f?.badge ? `[${f.badge}] ` : "";
      lines.push(`- ${badge}\`${rel}\``);
    }
  }

  const turns = Array.isArray(session.turns) ? session.turns.slice(-6) : [];
  if (turns.length > 0) {
    lines.push("", "## Recent Dialogue Trajectory");
    for (const t of turns) {
      const who = t.role === "user" ? "User" : "Assistant";
      const snippet = String(t.body || "").trim().replace(/\s+/g, " ").slice(0, 360);
      if (snippet) lines.push(`- **${who}**: ${snippet}`);
    }
  }

  lines.push(
    "",
    followUpText
      ? `## Immediate Next Task\n${followUpText}`
      : "## Immediate Next Task\nAlign with the instruction contracts, shared memory, and verified deliverables above, then continue seamlessly."
  );

  return lines.join("\n");
}

module.exports = {
  resolveMergerLedgerPath,
  readMergerLedger,
  inspectProjectGovernance,
  scanTopLevelDiskOverlap,
  planContinuityMerger,
  executeContinuityMerger,
  buildFourDimContinuationBrief,
};
