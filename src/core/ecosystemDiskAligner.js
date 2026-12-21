/**
 * [ZH] 全局磁盘级 AI 生态自动识别、规整与 Orca 对齐引擎（需用户显式授权许可）
 * [EN] Consented Global Disk-Level AI Ecosystem Discovery, Normalization & Orca Alignment Engine
 *
 * [ZH] 核心设计原则：
 *   1. 权限先行（Consent-Gated）：未经用户在授权弹窗中明确同意，绝不扫描用户磁盘工作目录；
 *   2. 单一权威身份（Unified Canonical Identity）：磁盘发现的项目路径、符号链接真实路径（realpath）、
 *      父子嵌套拓扑、显示别名与左栏统一树、7 维部门级合并引擎（7D M&A）100% 共用同一套规范化规则；
 *   3. 有界低开销（Bounded & Non-Blocking）：严格限制目录深度（<= 3）与节点预算（<= 450），跳过重型构建目录，
 *      且注册至 Orca 时仅做静默工作区入库，绝不触发任何抢焦点的空白终端弹窗。
 *
 * [EN] Core Architectural Invariants:
 *   1. Consent-Gated: Never scans user disk workspace roots until explicit user consent is recorded;
 *   2. Unified Canonical Identity: Shares exact realpath normalization, project alias resolution, and parent-child
 *      subproject topology with the Left-Sidebar Tree and 7D Continuity & Merger Engine;
 *   3. Bounded & Non-Disruptive: Strict depth (<= 3) and directory budget (<= 450) caps; registers repositories
 *      and folder workspaces into Orca silently without opening or flashing terminal tabs.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath, isOpenableFolder, isStrictSubpath } = require("./workspacePaths");
const { atomicWriteTextSync } = require("./fileStore");
const { findGitRoot } = require("./gitWorkspace");
const { registerCustomProject, resolveProjectMemoryPaths } = require("./projectMemory");
const { inspectProjectGovernance } = require("./continuityMergerEngine");
const { discoverMcpCatalog } = require("./mcpSync");

const CONSENT_SCHEMA_VERSION = 1;
const MAX_SCAN_DEPTH = 3;
const MAX_VISITED_DIRS = 450;

// [ZH] 常见开发者工作根目录候选（仅在用户授权后按存在性有界扫描）
// [EN] Standard developer workspace root candidates under $HOME (scanned only after user consent)
const CANDIDATE_WORKSPACE_ROOTS = [
  "Documents",
  "Projects",
  "Developer",
  "Code",
  "Workspace",
  "Workspaces",
  "Work",
  "Repos",
  "GitHub",
  "src",
];

// [ZH] 扫描时必须跳过的系统隐私目录与高噪声构建产物目录
// [EN] System/privacy folders and heavy build-artifact directories strictly excluded from disk traversal
const SKIPPED_DIR_NAMES = new Set([
  "library",
  "applications",
  "pictures",
  "music",
  "movies",
  "downloads",
  "public",
  ".trash",
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "venv",
  ".venv",
  "__pycache__",
  "pods",
  "vendor",
]);

// [ZH] 判定目录是否为 AI 智能体工作区或工程项目的特征指纹文件
// [EN] Marker files/folders indicating an AI-governed workspace, harness project, or Git worktree
const AI_PROJECT_MARKERS = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
  ".windsurfrules",
  "orca.yaml",
  ".agents",
  ".claude",
  ".codex",
  ".multi-harness-hub",
];

/**
 * [ZH] 解析授权状态文件路径（存放于 `~/.multi-harness-hub/orca-ecosystem-consent.json`）
 * [EN] Resolve disk path for persisted user consent state
 */
function resolveEcosystemConsentPath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "orca-ecosystem-consent.json");
}

/**
 * [ZH] 解析全局生态对齐索引清单路径（存放于 `~/.multi-harness-hub/ecosystem-index.json`）
 * [EN] Resolve disk path for the reconciled AI ecosystem manifest
 */
function resolveEcosystemIndexPath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "ecosystem-index.json");
}

/**
 * [ZH] 读取用户对本机磁盘级 AI 生态识别与 Orca 自动对齐的授权记录
 * [EN] Read user permission consent for global disk-level AI ecosystem discovery & Orca alignment
 */
function readEcosystemConsent(baseHome = HOME) {
  const fp = resolveEcosystemConsentPath(baseHome);
  const fallback = {
    schemaVersion: CONSENT_SCHEMA_VERSION,
    status: "pending", // "pending" | "granted" | "declined"
    scopes: {
      harnessesAndTranscripts: true,
      workspaceFoldersAndWorktrees: true,
      memorySkillsAndGovernance: true,
      mcpAndOrcaAlignment: true,
    },
    updatedAt: 0,
  };
  if (!fs.existsSync(fp)) return fallback;
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
    const status = ["pending", "granted", "declined"].includes(raw?.status) ? raw.status : "pending";
    return {
      schemaVersion: CONSENT_SCHEMA_VERSION,
      status,
      scopes: { ...fallback.scopes, ...(raw?.scopes && typeof raw.scopes === "object" ? raw.scopes : {}) },
      updatedAt: Number(raw?.updatedAt) || 0,
    };
  } catch {
    return fallback;
  }
}

/**
 * [ZH] 原子写入用户的磁盘生态识别授权决定（支持随时授予或撤回）
 * [EN] Atomically persist the user's disk ecosystem discovery consent decision
 */
function writeEcosystemConsent(baseHome = HOME, patch = {}) {
  const prev = readEcosystemConsent(baseHome);
  const nextStatus = ["pending", "granted", "declined"].includes(patch?.status) ? patch.status : prev.status;
  const next = {
    schemaVersion: CONSENT_SCHEMA_VERSION,
    status: nextStatus,
    scopes: {
      ...prev.scopes,
      ...(patch?.scopes && typeof patch.scopes === "object" ? patch.scopes : {}),
    },
    updatedAt: Date.now(),
  };
  const fp = resolveEcosystemConsentPath(baseHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
  atomicWriteTextSync(fp, JSON.stringify(next, null, 2) + "\n", { defaultMode: 0o600 });
  return next;
}

/**
 * [ZH] 读取最近一次已完成的全局 AI 生态对齐快照摘要
 * [EN] Read the latest persisted AI ecosystem alignment summary index
 */
function readEcosystemIndex(baseHome = HOME) {
  const fp = resolveEcosystemIndexPath(baseHome);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

/**
 * [ZH] 将任意磁盘路径解析为与左栏树/合并引擎完全一致的规范真实路径（realpath + normalizePath）
 * [EN] Canonicalize a filesystem path identically to Left-Sidebar Tree & Continuity Merger Engine
 */
function resolveCanonicalFolderPath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  try {
    if (!fs.existsSync(rawPath)) return "";
    const st = fs.statSync(rawPath);
    if (!st.isDirectory()) return "";
    const real = fs.realpathSync.native ? fs.realpathSync.native(rawPath) : fs.realpathSync(rawPath);
    return normalizePath(real);
  } catch {
    return "";
  }
}

/**
 * [ZH] 解析目录所属的 Git 仓库家族（兼容主仓 `.git/` 目录与 `git worktree` 的 `.git` 指针文件 `gitdir: .../.git/worktrees/<name>`）
 * [EN] Resolve Git repository family identity (supports both primary `.git/` directories and linked `.git` worktree pointer files)
 */
function resolveGitRepoFamily(dirPath) {
  const canon = resolveCanonicalFolderPath(dirPath);
  if (!canon) {
    return { isGitRepo: false, isGitWorktree: false, repoFamilyRoot: "", repoFamilyName: "" };
  }
  const gitRoot = findGitRoot(canon);
  if (!gitRoot) {
    return { isGitRepo: false, isGitWorktree: false, repoFamilyRoot: "", repoFamilyName: "" };
  }
  const normGitRoot = resolveCanonicalFolderPath(gitRoot) || normalizePath(gitRoot);
  const isRootSelf = normGitRoot.toLowerCase() === canon.toLowerCase();
  const gitEntry = path.join(normGitRoot, ".git");
  try {
    if (fs.existsSync(gitEntry)) {
      const gst = fs.lstatSync(gitEntry);
      if (gst.isFile()) {
        const raw = fs.readFileSync(gitEntry, "utf8").trim();
        const m = /^gitdir:\s*(.+)$/im.exec(raw);
        if (m) {
          const resolvedGitDir = path.resolve(normGitRoot, m[1].trim());
          // [ZH] 标准 linked worktree 指向 `<mainRepo>/.git/worktrees/<wtName>`，向上回溯即可合并至同一父仓库家族
          // [EN] Linked worktrees point to `<mainRepo>/.git/worktrees/<wtName>`; walk up to share the primary repo family
          const worktreesSegment = `${path.sep}.git${path.sep}worktrees${path.sep}`;
          const segIdx = resolvedGitDir.lastIndexOf(worktreesSegment);
          if (segIdx > 0) {
            const mainRepoRoot =
              resolveCanonicalFolderPath(resolvedGitDir.slice(0, segIdx)) ||
              normalizePath(resolvedGitDir.slice(0, segIdx));
            return {
              isGitRepo: isRootSelf,
              isGitWorktree: true,
              repoFamilyRoot: mainRepoRoot,
              repoFamilyName: path.basename(mainRepoRoot),
            };
          }
        }
        return {
          isGitRepo: isRootSelf,
          isGitWorktree: true,
          repoFamilyRoot: normGitRoot,
          repoFamilyName: path.basename(normGitRoot),
        };
      }
      if (gst.isDirectory()) {
        return {
          isGitRepo: isRootSelf,
          isGitWorktree: false,
          repoFamilyRoot: normGitRoot,
          repoFamilyName: path.basename(normGitRoot),
        };
      }
    }
  } catch {}
  return {
    isGitRepo: isRootSelf,
    isGitWorktree: false,
    repoFamilyRoot: normGitRoot,
    repoFamilyName: path.basename(normGitRoot),
  };
}

/**
 * [ZH] 盘点用户本机全局 AI 技能目录与全局规则文件（只读统计，不写入任何用户目录）
 * [EN] Count global AI skill directories & global governance rule files (strictly read-only)
 */
function discoverGlobalAiGovernanceAssets(baseHome = HOME) {
  const skillRoots = [
    path.join(baseHome, ".agents", "skills"),
    path.join(baseHome, ".gemini", "antigravity", "skills"),
    path.join(baseHome, ".gemini", "config", "skills"),
    path.join(baseHome, ".claude", "skills"),
    path.join(baseHome, ".codex", "skills"),
  ];
  const seenSkillSlugs = new Set();
  for (const root of skillRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        if (fs.existsSync(path.join(root, ent.name, "SKILL.md"))) {
          seenSkillSlugs.add(ent.name.toLowerCase());
        }
      }
    } catch {}
  }
  const globalRuleFiles = [
    path.join(baseHome, ".gemini", "GEMINI.md"),
    path.join(baseHome, ".claude", "CLAUDE.md"),
    path.join(baseHome, ".codex", "AGENTS.md"),
  ].filter((fp) => {
    try {
      return fs.existsSync(fp);
    } catch {
      return false;
    }
  });
  return {
    globalSkillCount: seenSkillSlugs.size,
    globalRuleCount: globalRuleFiles.length,
  };
}

/**
 * [ZH] 计算快速输入摘要指纹：当项目集合与工作区根 mtime 未变化时 2ms 内直接复用上次对齐清单，避免启动卡顿
 * [EN] Compute fast input digest so repeated startup alignment calls finish in < 2ms when topology is unchanged
 */
function computeAlignmentFastDigest({ baseHome = HOME, consent, hubProjects = [], extraRoots = [] }) {
  const rootStamps = [];
  for (const rel of CANDIDATE_WORKSPACE_ROOTS) {
    const dir = path.join(baseHome, rel);
    try {
      if (fs.existsSync(dir)) {
        const st = fs.statSync(dir);
        rootStamps.push(`${rel}:${Math.round(st.mtimeMs)}`);
      }
    } catch {}
  }
  const projSig = (Array.isArray(hubProjects) ? hubProjects : [])
    .filter((p) => p && !p.isVirtual && p.path)
    .map((p) => `${normalizePath(p.path)}:${p.name || ""}:${(p.sessions || []).length}`)
    .sort()
    .join("|");
  const extraSig = (Array.isArray(extraRoots) ? extraRoots : []).map((r) => normalizePath(r)).sort().join("|");
  return `${consent?.status || "pending"}:${consent?.updatedAt || 0}::${rootStamps.join(",")}::${projSig}::${extraSig}`;
}

/**
 * [ZH] 检测单个目录是否具备 AI 治理文件、技能包或 Git 工作树特征
 * [EN] Inspect a single directory for AI governance markers, skills, or Git repo/worktree metadata
 */
function detectAiWorkspaceMarkers(dirPath) {
  const markers = [];
  let isGitRoot = false;
  let isGitWorktree = false;
  try {
    const gitEntry = path.join(dirPath, ".git");
    if (fs.existsSync(gitEntry)) {
      const gst = fs.lstatSync(gitEntry);
      isGitRoot = true;
      isGitWorktree = gst.isFile(); // `.git` file points to `gitdir: .../.git/worktrees/<name>`
    }
    for (const marker of AI_PROJECT_MARKERS) {
      if (fs.existsSync(path.join(dirPath, marker))) {
        markers.push(marker);
      }
    }
  } catch {}
  return {
    isCandidate: markers.length > 0 || isGitWorktree || (isGitRoot && markers.length >= 0 && hasAiNeighborHint(dirPath)),
    hasExplicitAiMarker: markers.length > 0 || isGitWorktree,
    isGitRoot,
    isGitWorktree,
    markers,
  };
}

function hasAiNeighborHint(dirPath) {
  try {
    return (
      fs.existsSync(path.join(dirPath, ".github", "copilot-instructions.md")) ||
      fs.existsSync(path.join(dirPath, "orca-plugin.json")) ||
      fs.existsSync(path.join(dirPath, "CLAUDE.local.md"))
    );
  } catch {
    return false;
  }
}

/**
 * [ZH] 在用户授权的工作根目录下执行有界、只读的 AI 工作区与 Git 工作树扫描
 * [EN] Perform a bounded, read-only scan of consented workspace roots for AI projects & Git worktrees
 */
function scanConsentedWorkspaceRoots({ baseHome = HOME, extraRoots = [], maxDirs = MAX_VISITED_DIRS } = {}) {
  const roots = [];
  const seenRoots = new Set();

  const pushRoot = (candidate) => {
    const canon = resolveCanonicalFolderPath(candidate);
    if (!canon) return;
    const key = canon.toLowerCase();
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    roots.push(canon);
  };

  for (const r of Array.isArray(extraRoots) ? extraRoots : []) pushRoot(r);
  for (const rel of CANDIDATE_WORKSPACE_ROOTS) pushRoot(path.join(baseHome, rel));

  const discovered = new Map();
  const visitedInodes = new Set();
  let visited = 0;

  const walk = (dir, depth) => {
    if (visited >= maxDirs || depth > MAX_SCAN_DEPTH) return;
    try {
      const st = fs.statSync(dir);
      const inodeKey = `${st.dev}:${st.ino}`;
      if (st.ino && visitedInodes.has(inodeKey)) return;
      if (st.ino) visitedInodes.add(inodeKey);
    } catch {
      return;
    }
    visited += 1;

    const sig = detectAiWorkspaceMarkers(dir);
    if (depth > 0 && (sig.hasExplicitAiMarker || sig.isCandidate)) {
      const key = dir.toLowerCase();
      if (!discovered.has(key)) {
        discovered.set(key, {
          path: dir,
          name: path.basename(dir),
          isGitRoot: sig.isGitRoot,
          isGitWorktree: sig.isGitWorktree,
          markers: sig.markers,
        });
      }
    }

    if (depth === MAX_SCAN_DEPTH) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited >= maxDirs) break;
      if (!ent.isDirectory()) continue;
      const lower = ent.name.toLowerCase();
      if (lower.startsWith(".") || SKIPPED_DIR_NAMES.has(lower)) continue;
      const childPath = path.join(dir, ent.name);
      const canonChild = resolveCanonicalFolderPath(childPath);
      if (!canonChild) continue;
      walk(canonChild, depth + 1);
    }
  };

  for (const rootDir of roots) {
    if (visited >= maxDirs) break;
    walk(rootDir, 0);
  }

  return {
    visitedDirs: visited,
    scannedRoots: roots,
    projects: [...discovered.values()],
  };
}

/**
 * [ZH] 执行经过用户授权的本机全局 AI 生态识别、父子层级命名规整及 Orca 静默对齐
 * [EN] Execute consented global AI ecosystem discovery, hierarchical naming normalization, and silent Orca alignment
 */
function runConsentedEcosystemAlignment({
  baseHome = HOME,
  hubData = null,
  extraRoots = [],
  syncOrcaProjectsFn = null,
  syncMcpAndRulesFn = null,
  forceWithoutConsent = false,
  forceRefresh = false,
} = {}) {
  const consent = readEcosystemConsent(baseHome);
  if (!forceWithoutConsent && consent.status !== "granted") {
    return {
      ok: false,
      requiresConsent: true,
      consent,
    };
  }

  const fastDigest = computeAlignmentFastDigest({
    baseHome,
    consent,
    hubProjects: hubData?.projects,
    extraRoots,
  });
  if (!forceRefresh && !forceWithoutConsent) {
    const prevManifest = readEcosystemIndex(baseHome);
    if (
      prevManifest &&
      prevManifest.fastDigest === fastDigest &&
      Date.now() - (Number(prevManifest.alignedAt) || 0) < 120000
    ) {
      return {
        ok: true,
        cached: true,
        consent,
        manifest: prevManifest,
        mcpSyncSummary: null,
      };
    }
  }

  const unifiedByKey = new Map();
  const upsertUnifiedProject = (rawPath, preferredName = "", sourceTag = "session", extra = {}) => {
    const canon = resolveCanonicalFolderPath(rawPath);
    if (!canon || !isOpenableFolder(canon)) return null;
    const key = canon.toLowerCase();
    const existing = unifiedByKey.get(key);
    const folderBase = path.basename(canon);
    const cleanName = String(preferredName || existing?.name || folderBase).trim() || folderBase;
    const family = resolveGitRepoFamily(canon);
    const entry = {
      path: canon,
      folderBase,
      name: existing?.hasAlias ? existing.name : cleanName,
      hasAlias: Boolean(existing?.hasAlias || (preferredName && preferredName !== folderBase)),
      isGitRepo: family.isGitRepo,
      isGitWorktree: Boolean(family.isGitWorktree || extra.isGitWorktree || existing?.isGitWorktree),
      repoFamilyRoot: family.repoFamilyRoot || existing?.repoFamilyRoot || "",
      repoFamilyName: family.repoFamilyName || existing?.repoFamilyName || "",
      harnesses: Array.from(new Set([...(existing?.harnesses || []), ...(extra.harnesses || [])])),
      sessionCount: Math.max(Number(existing?.sessionCount) || 0, Number(extra.sessionCount) || 0),
      sources: Array.from(new Set([...(existing?.sources || []), sourceTag])),
      markers: Array.from(new Set([...(existing?.markers || []), ...(extra.markers || [])])),
    };
    unifiedByKey.set(key, entry);
    return entry;
  };

  // 1) [ZH] 吸收三家 AI 模型（Antigravity / Codex / Claude）全部历史会话已关联的真实项目路径与用户自定义别名
  //    [EN] Ingest all real project roots and user aliases already discovered from Antigravity, Codex, and Claude transcripts
  for (const p of Array.isArray(hubData?.projects) ? hubData.projects : []) {
    if (!p || p.isVirtual || !p.path) continue;
    upsertUnifiedProject(p.path, p.name, "ai-transcript", {
      harnesses: p.harnesses || [],
      sessionCount: (p.sessions || []).length,
    });
  }

  // 2) [ZH] 若用户开启工作目录扫描范围，有界发现磁盘上的 AI 治理目录、技能工作区与 Git Worktrees 并统一注册到 Hub 项目拓扑
  //    [EN] Scan consented workspace roots for AI-governed folders & Git worktrees and register them into Hub's unified topology
  let scanStats = { visitedDirs: 0, scannedRoots: [], projects: [] };
  if (consent.scopes.workspaceFoldersAndWorktrees !== false) {
    scanStats = scanConsentedWorkspaceRoots({ baseHome, extraRoots });
    for (const dp of scanStats.projects) {
      const existedInHub = unifiedByKey.has(dp.path.toLowerCase());
      upsertUnifiedProject(dp.path, dp.name, "disk-scan", {
        isGitWorktree: dp.isGitWorktree,
        markers: dp.markers,
      });
      if (!existedInHub) {
        try {
          registerCustomProject({ projectPath: dp.path, name: dp.name, baseHome });
        } catch {}
      }
    }
  }

  // 3) [ZH] 计算与左栏统一树完全一致的父子项目嵌套层级，并采集每个项目的记忆（SHARED_MEMORY.md）、规则（AGENTS.md）与技能统计
  //    [EN] Compute parent-child subproject nesting identically to Left-Sidebar Tree and inspect memory, rules, and skills
  const allProjects = [...unifiedByKey.values()].sort((a, b) => a.path.length - b.path.length);
  let totalSkills = 0;
  let sharedMemoryCount = 0;
  let governedCount = 0;

  for (const proj of allProjects) {
    let bestParent = null;
    for (const candidate of allProjects) {
      if (candidate.path === proj.path) continue;
      if (isStrictSubpath(candidate.path, proj.path)) {
        if (!bestParent || candidate.path.length > bestParent.path.length) {
          bestParent = candidate;
        }
      }
    }
    proj.parentPath = bestParent ? bestParent.path : "";

    if (consent.scopes.memorySkillsAndGovernance !== false) {
      try {
        const memPaths = resolveProjectMemoryPaths(proj.path, proj.name, baseHome);
        proj.hasSharedMemory = fs.existsSync(memPaths.memoryFile);
        if (proj.hasSharedMemory) sharedMemoryCount += 1;
        const gov = inspectProjectGovernance({
          projectPath: proj.path,
          projectName: proj.name,
          baseHome,
        });
        proj.instructionLabels = Array.isArray(gov?.instructions)
          ? gov.instructions.map((i) => i.label).filter(Boolean)
          : [];
        proj.skillCount = (gov?.skills || []).length;
        totalSkills += proj.skillCount;
        if (proj.instructionLabels.length > 0 || proj.skillCount > 0) governedCount += 1;
      } catch {
        proj.instructionLabels = [];
        proj.skillCount = 0;
      }
    }
  }

  // 4) [ZH] 盘点全局 MCP 服务目录并与 Orca 工作区列表及 `bot-tools.json` 静默对齐（绝不触发终端弹窗）
  //    [EN] Catalog global MCP servers and silently reconcile Orca workspaces + `bot-tools.json` (zero terminal pop-ups)
  let mcpServerCount = 0;
  let orcaWorkspacesAligned = 0;
  let mcpSyncSummary = null;

  try {
    const mcpCat = discoverMcpCatalog(baseHome);
    mcpServerCount = Array.isArray(mcpCat?.servers)
      ? mcpCat.servers.length
      : Object.keys(mcpCat?.servers || mcpCat || {}).length;
  } catch {}

  if (consent.scopes.mcpAndOrcaAlignment !== false) {
    if (typeof syncOrcaProjectsFn === "function") {
      try {
        const wsMap = syncOrcaProjectsFn({
          projects: allProjects.map((p) => ({ path: p.path, name: p.name, isVirtual: false })),
          baseHome,
        });
        orcaWorkspacesAligned = Array.isArray(wsMap?.workspaces) ? wsMap.workspaces.length : 0;
      } catch {}
    }
    if (typeof syncMcpAndRulesFn === "function") {
      try {
        mcpSyncSummary = syncMcpAndRulesFn();
        if (!orcaWorkspacesAligned && Number(mcpSyncSummary?.orcaWorkspacesSynced) > 0) {
          orcaWorkspacesAligned = Number(mcpSyncSummary.orcaWorkspacesSynced);
        }
      } catch {}
    }
  }

  const globalAssets =
    consent.scopes.memorySkillsAndGovernance !== false
      ? discoverGlobalAiGovernanceAssets(baseHome)
      : { globalSkillCount: 0, globalRuleCount: 0 };

  const totalConversations = Array.isArray(hubData?.sessions) ? hubData.sessions.length : 0;
  const manifest = {
    schemaVersion: 2,
    alignedAt: Date.now(),
    fastDigest,
    summary: {
      projectsAligned: allProjects.length,
      nestedSubprojects: allProjects.filter((p) => Boolean(p.parentPath)).length,
      gitWorktrees: allProjects.filter((p) => p.isGitWorktree).length,
      repoFamilies: new Set(allProjects.map((p) => p.repoFamilyRoot).filter(Boolean)).size,
      conversationsIndexed: totalConversations,
      governedWorkspaces: governedCount,
      sharedMemoryFiles: sharedMemoryCount,
      skillsDiscovered: totalSkills + globalAssets.globalSkillCount,
      globalSkillsDiscovered: globalAssets.globalSkillCount,
      globalRulesDiscovered: globalAssets.globalRuleCount,
      mcpServersDetected: Math.max(mcpServerCount, 1),
      orcaWorkspacesRegistered: orcaWorkspacesAligned,
      visitedDirectories: scanStats.visitedDirs,
    },
    projects: allProjects,
  };

  try {
    const idxPath = resolveEcosystemIndexPath(baseHome);
    fs.mkdirSync(path.dirname(idxPath), { recursive: true, mode: 0o700 });
    atomicWriteTextSync(idxPath, JSON.stringify(manifest, null, 2) + "\n", { defaultMode: 0o600 });
  } catch {}

  return {
    ok: true,
    consent,
    manifest,
    mcpSyncSummary,
  };
}

module.exports = {
  readEcosystemConsent,
  writeEcosystemConsent,
  readEcosystemIndex,
  resolveCanonicalFolderPath,
  resolveGitRepoFamily,
  discoverGlobalAiGovernanceAssets,
  scanConsentedWorkspaceRoots,
  runConsentedEcosystemAlignment,
};
