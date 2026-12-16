// 管理项目多模型智能编队、角色契约、可复用预设与职责变更召唤简报
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { HOME, normalizePath } = require("./workspacePaths");
const { cleanTitle } = require("./sessionRecords");
const { atomicWriteTextSync, readJsonStore, withFileLockSync } = require("./fileStore");
const { resolveProjectBucketDir } = require("./gitWorkspace");
const {
  isBlockingVerdictSummary,
  applyReviewLoopTransition,
  stampPendingReviewSubject,
  finalizeTaskApproval,
  recordRetiredCycleId,
  cascadeResetTransitiveDependents,
  invalidateDependentsOnUpstreamChange,
  computeBoardContentDigest,
  recoverPendingSquadCommit,
  alignTaskWithCharterRole,
  syncUnboundRoleTasks,
  commitTasksAndCharterWithJournal,
  taskCardVersion,
  getProjectTaskBoard,
  sharedBoard,
  _readTaskState,
  _prepareGoalTaskDagUnlocked,
  _serializeTaskState,
  _writeTaskState,
  claimProjectTaskDispatch,
  classifyTaskDeliveryReceipt,
  settleProjectTaskDelivery,
  finishProjectTaskDispatch,
} = require("./taskBoard");

const VALID_HARNESSES = ["antigravity", "codex", "claude"];
const HARNESS_DISPLAY = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
};
const HARNESS_SHORT = {
  antigravity: "Agy",
  codex: "Codex",
  claude: "Claude",
};

// 内置五类高频研发任务的理想编队阵型，按任务意图自动匹配最优分工与模型亲和度
const BUILTIN_SQUAD_FORMATIONS = [
  {
    id: "feature-build-ship",
    name: "Build -> Review, QA & Release",
    taskType: "feature",
    summary: "Lead Builder owns ideation, code and tests; Gatekeeper independently reviews diffs, runs QA and ships.",
    keywords: [
      "feature", "implement", "build", "design", "ui", "ux", "workflow", "add", "create", "support",
      "功能", "实现", "开发", "设计", "新增", "协同", "优化", "界面",
    ],
    roles: [
      {
        id: "builder",
        title: "Lead Architect & Builder",
        preferredHarnesses: ["antigravity", "claude", "codex"],
        permission: "review",
        dependsOn: [],
        responsibilities:
          "Own ideation, architecture, code implementation and local unit tests; hand off verified diffs to the Reviewer.",
        boundaries:
          "Do not push release tags or publish packages directly before independent Reviewer & QA sign-off.",
      },
      {
        id: "reviewer",
        title: "Reviewer, QA & Release Gatekeeper",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: ["builder"],
        responsibilities:
          "Independently review code diffs for bugs, races and regressions; synthesize and run test suites; report defects back to Builder or push/release once green.",
        boundaries:
          "Do not unilaterally author unrequested feature branches; act strictly as independent review, QA and release gatekeeper.",
      },
    ],
  },
  {
    id: "bug-hunt-verify",
    name: "Diagnose -> Targeted Fix -> Regression Gate",
    taskType: "bugfix",
    summary: "Isolate root cause with evidence first, apply minimal fix, then run independent regression verification.",
    keywords: [
      "bug", "fix", "crash", "race", "deadlock", "leak", "broken", "error", "regression", "stall", "freeze",
      "修复", "排查", "故障", "死锁", "卡顿", "报错", "异常", "复现",
    ],
    roles: [
      {
        id: "investigator",
        title: "Root-Cause Investigator",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: [],
        responsibilities:
          "Reproduce the issue, trace exact file/line root cause and blast radius with concrete evidence.",
        boundaries: "Do not apply speculative edits before root cause is confirmed.",
      },
      {
        id: "builder",
        title: "Patch & Regression Test Author",
        preferredHarnesses: ["antigravity", "claude", "codex"],
        permission: "review",
        dependsOn: ["investigator"],
        responsibilities:
          "Implement the minimal root-cause fix and add deterministic regression tests covering the failure mode.",
        boundaries: "Keep scope strictly bounded to the verified defect and its direct invariants.",
      },
      {
        id: "reviewer",
        title: "Independent QA & Release Verifier",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: ["builder"],
        responsibilities:
          "Verify fix against original reproduction, run full test suites, and approve or push the patch.",
        boundaries: "Reject fixes that mask symptoms or lack regression coverage.",
      },
    ],
  },
  {
    id: "arch-build-review",
    name: "Architecture Spec -> Implementation -> Independent Audit",
    taskType: "architecture",
    summary: "Three-stage triad separating architectural specification, implementation and cross-model verification.",
    keywords: [
      "architecture", "refactor", "decouple", "migration", "protocol", "schema", "dag", "engine", "spec",
      "架构", "重构", "解耦", "迁移", "协议", "方案",
    ],
    roles: [
      {
        id: "architect",
        title: "System Architect",
        preferredHarnesses: ["claude", "antigravity", "codex"],
        permission: "review",
        dependsOn: [],
        responsibilities:
          "Define data invariants, module boundaries, edge-case contracts and migration plan.",
        boundaries: "Produce an actionable design contract before large-scale code edits.",
      },
      {
        id: "builder",
        title: "Core Implementer",
        preferredHarnesses: ["antigravity", "codex", "claude"],
        permission: "review",
        dependsOn: ["architect"],
        responsibilities:
          "Implement the approved architecture cleanly across modules and author comprehensive unit/contract tests.",
        boundaries: "Preserve existing public contracts and layer boundaries.",
      },
      {
        id: "reviewer",
        title: "Independent Code & Security Reviewer",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: ["builder"],
        responsibilities:
          "Audit implementation against the architecture spec, concurrency/security rules and full test matrix; clear for release.",
        boundaries: "Report evidenced findings with exact file/line references.",
      },
    ],
  },
  {
    id: "deep-audit-hardening",
    name: "Cross-Model Audit -> Hardening -> Release Sign-Off",
    taskType: "audit",
    summary: "Deep security/quality audit followed by targeted hardening and final release verification.",
    keywords: [
      "audit", "review", "security", "codeql", "performance", "release", "publish", "marketplace", "check",
      "审查", "审计", "安全", "性能", "发布", "上架", "全局",
    ],
    roles: [
      {
        id: "auditor",
        title: "Lead Quality & Security Auditor",
        preferredHarnesses: ["antigravity", "codex", "claude"],
        permission: "review",
        dependsOn: [],
        responsibilities:
          "Perform code-level audit across security, concurrency, cross-platform paths and performance; prioritize evidenced findings.",
        boundaries: "Exclude stylistic noise; focus on verifiable functional or security defects.",
      },
      {
        id: "builder",
        title: "Hardening Implementer",
        preferredHarnesses: ["antigravity", "claude", "codex"],
        permission: "review",
        dependsOn: ["auditor"],
        responsibilities:
          "Implement fixes and regression tests for prioritized audit findings.",
        boundaries: "Verify each fix independently without regressing existing suites.",
      },
      {
        id: "reviewer",
        title: "Release & CI Gatekeeper",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: ["builder"],
        responsibilities:
          "Re-audit touched files, run full regression/UI gates and manage final release push.",
        boundaries: "Block publication on any failing check or unverified regression.",
      },
    ],
  },
  {
    id: "rapid-pair",
    name: "Primary Lead + On-Call Peer Advisor",
    taskType: "pair",
    summary: "Fast single-lead execution with an independent second-opinion model standing by for review.",
    keywords: ["quick", "small", "polish", "docs", "copy", "tweak", "微调", "文档", "快速"],
    roles: [
      {
        id: "lead",
        title: "Primary Lead",
        preferredHarnesses: ["antigravity", "claude", "codex"],
        permission: "review",
        dependsOn: [],
        responsibilities: "Drive end-to-end execution and consult Peer Advisor on tricky trade-offs.",
        boundaries: "Request peer verification before risky state or release mutations.",
      },
      {
        id: "advisor",
        title: "Peer Second-Opinion & Verifier",
        preferredHarnesses: ["codex", "claude", "antigravity"],
        permission: "review",
        dependsOn: ["lead"],
        responsibilities: "Provide zero-bias architectural second opinions, edge-case checks and final sanity review.",
        boundaries: "Keep feedback concise, evidenced and directly actionable.",
      },
    ],
  },
];

// 解析全局可复用编队预设存储文件路径
function resolvePresetsFile(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "workflow-presets.json");
}

// 解析指定项目的编队角色契约存储文件路径
function resolveCharterFile(projectPath = "", projectName = "", baseHome = HOME) {
  const { dir } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return { bucketDir: dir, charterFile: path.join(dir, "charter.json") };
}

// 校验编队角色列表的标识唯一性、模型合法性、已启用模型写权限要求与无环依赖关系
function validateCharterRoles(roles = [], { enabledHarnesses = null } = {}) {
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new Error("A squad charter requires at least one role.");
  }
  if (roles.length > 8) {
    throw new Error("A squad charter supports at most 8 roles.");
  }
  const enabledSet = Array.isArray(enabledHarnesses)
    ? new Set(enabledHarnesses.map((h) => String(h || "").trim().toLowerCase()).filter(Boolean))
    : null;
  const normalized = [];
  const ids = new Set();
  for (let i = 0; i < roles.length; i++) {
    const raw = roles[i] || {};
    const id = String(raw.id || `role-${i + 1}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `role-${i + 1}`;
    if (ids.has(id)) throw new Error(`Duplicate squad role ID: ${id}`);
    const harness = String(raw.harness || raw.defaultHarness || raw.preferredHarnesses?.[0] || "codex")
      .trim()
      .toLowerCase();
    if (!VALID_HARNESSES.includes(harness)) {
      throw new Error(`Unsupported harness "${raw.harness}" for role "${id}".`);
    }
    const permission = raw.permission === "workspace-write" ? "workspace-write" : "review";
    if (permission === "workspace-write" && harness !== "codex") {
      throw new Error("Headless workspace-write permission requires Codex; use review/session relay for other harnesses.");
    }
    if (permission === "workspace-write" && enabledSet && !enabledSet.has("codex")) {
      const err = new Error(
        `Role "${raw.title || id}" requires Codex workspace-write permission, but Codex is currently disabled. Enable Codex or switch the role permission to review.`
      );
      err.code = "HARNESS_DISABLED";
      throw err;
    }
    ids.add(id);
    normalized.push({
      id,
      title: cleanTitle(raw.title || id, `Role ${i + 1}`, 80),
      harness,
      preferredHarnesses: Array.isArray(raw.preferredHarnesses)
        ? raw.preferredHarnesses.map((h) => String(h || "").trim().toLowerCase()).filter((h) => VALID_HARNESSES.includes(h))
        : [harness],
      sessionId: String(raw.sessionId || "").trim(),
      sessionTitle: cleanTitle(raw.sessionTitle || "", "", 120),
      permission,
      checkpointRequired: Boolean(raw.checkpointRequired || permission === "workspace-write"),
      dependsOn: Array.isArray(raw.dependsOn)
        ? Array.from(new Set(raw.dependsOn.map((d) => String(d || "").trim().toLowerCase()).filter(Boolean)))
        : [],
      responsibilities: String(raw.responsibilities || "").trim().slice(0, 600),
      boundaries: String(raw.boundaries || "").trim().slice(0, 600),
      notifiedRevision: Number.isInteger(raw.notifiedRevision) && raw.notifiedRevision > 0 ? raw.notifiedRevision : 0,
      notifiedAt: Number.isFinite(raw.notifiedAt) && raw.notifiedAt > 0 ? raw.notifiedAt : 0,
      previousRoleTitle: String(raw.previousRoleTitle || "").trim().slice(0, 80),
    });
  }
  const byId = new Map(normalized.map((r) => [r.id, r]));
  for (const r of normalized) {
    for (const dep of r.dependsOn) {
      if (!byId.has(dep) || dep === r.id) {
        throw new Error(`Invalid role dependency "${dep}" on role "${r.id}".`);
      }
    }
  }
  const state = new Map();
  const visit = (id) => {
    state.set(id, 1);
    for (const dep of byId.get(id).dependsOn) {
      if (state.get(dep) === 1) throw new Error(`Cyclic role dependency involving "${dep}".`);
      if (!state.get(dep)) visit(dep);
    }
    state.set(id, 2);
  };
  for (const r of normalized) if (!state.get(r.id)) visit(r.id);
  return normalized;
}

const RESERVED_PRESET_IDS = new Set([
  "custom",
  "active",
  "auto",
  ...BUILTIN_SQUAD_FORMATIONS.map((b) => b.id),
]);

function _deriveCollisionFreePresetId(nameOrSlug = "") {
  const clean = String(nameOrSlug || "").trim();
  const baseSlug = clean
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(clean.toLowerCase()).digest("hex").slice(0, 6);
  return `preset-${baseSlug || "item"}-${hash}`;
}

function _normalizeCustomPresetRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawId = String(raw.id || "").trim();
  const cleanName = cleanTitle(raw.name || rawId || "Custom Preset", "Custom Preset", 80);
  if (!rawId || RESERVED_PRESET_IDS.has(rawId)) {
    return {
      ...raw,
      id: _deriveCollisionFreePresetId(`legacy:${rawId}:${cleanName}`),
      ...(rawId ? { legacyId: rawId } : {}),
      name: cleanName,
    };
  }
  return { ...raw, id: rawId, name: cleanName };
}

// 读取用户保存的自定义可复用编队预设列表（自动隔离历史保留名 ID 避免与 active/auto/custom 模式冲突）
function _readCustomPresets(baseHome = HOME, forWrite = false) {
  const file = resolvePresetsFile(baseHome);
  const data = readJsonStore(
    file,
    { presets: [] },
    {
      forUpdate: forWrite,
      validate: (obj) => obj && typeof obj === "object" && Array.isArray(obj.presets),
    }
  );
  const list = Array.isArray(data?.presets) ? data.presets : [];
  return list.map(_normalizeCustomPresetRecord).filter(Boolean);
}

// 计算编队模板的角色结构与修订版本摘要，用于在覆盖或删后同名重建时拦截旧预览静默入队
function computePresetDigest(preset) {
  if (!preset || typeof preset !== "object") return "";
  const canonicalRoles = (Array.isArray(preset.roles) ? preset.roles : []).map((r) => ({
    id: String(r?.id || ""),
    title: String(r?.title || ""),
    harness: String(r?.harness || ""),
    preferredHarnesses: Array.isArray(r?.preferredHarnesses) ? r.preferredHarnesses.map(String) : [],
    permission: r?.permission === "workspace-write" ? "workspace-write" : "review",
    checkpointRequired: Boolean(r?.checkpointRequired || r?.permission === "workspace-write"),
    dependsOn: Array.isArray(r?.dependsOn) ? r.dependsOn.map(String) : [],
    responsibilities: String(r?.responsibilities || ""),
    boundaries: String(r?.boundaries || ""),
  }));
  return createHash("sha256")
    .update(
      JSON.stringify([
        String(preset.id || ""),
        String(preset.name || ""),
        String(preset.summary || ""),
        String(preset.presetRevision || ""),
        canonicalRoles,
      ])
    )
    .digest("hex")
    .slice(0, 20);
}

// 列出全部内置阵型与用户保存的全局可复用编队预设
function listCollaborationPresets(baseHome = HOME) {
  const custom = _readCustomPresets(baseHome, false).map((p) => ({
    ...p,
    builtin: false,
    presetDigest: computePresetDigest(p),
  }));
  const builtins = BUILTIN_SQUAD_FORMATIONS.map((p) => ({
    ...p,
    builtin: true,
    presetDigest: computePresetDigest(p),
  }));
  return [...builtins, ...custom];
}

// 将一套编队分工保存为全局可复用预设（分离稳定标识与显示名称，防止不同名称 slug 碰撞静默覆盖）
function saveCollaborationPreset({
  id = "",
  name,
  taskType = "custom",
  summary = "",
  roles = [],
  baseHome = HOME,
} = {}) {
  const cleanName = cleanTitle(name || "", "", 80);
  if (!cleanName) throw new Error("Preset name is required.");
  const validatedRoles = validateCharterRoles(roles).map((r) => ({
    id: r.id,
    title: r.title,
    harness: r.harness,
    preferredHarnesses: Array.from(new Set([r.harness, ...(r.preferredHarnesses || [])])),
    permission: r.permission,
    checkpointRequired: r.checkpointRequired,
    dependsOn: r.dependsOn,
    responsibilities: r.responsibilities,
    boundaries: r.boundaries,
  }));
  const explicitId = String(id || "").trim();
  const rawSlug = String(explicitId || cleanName)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const baseCandidateId =
    !rawSlug || RESERVED_PRESET_IDS.has(rawSlug)
      ? `preset-${rawSlug || randomUUID().slice(0, 8)}`
      : rawSlug;
  const file = resolvePresetsFile(baseHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLockSync(file, () => {
    const currentList = _readCustomPresets(baseHome, true);
    let presetId = "";
    if (explicitId && !RESERVED_PRESET_IDS.has(explicitId)) {
      presetId = explicitId;
    } else {
      const sameName = currentList.find(
        (p) => p && String(p.name || "").trim().toLowerCase() === cleanName.toLowerCase()
      );
      if (sameName) {
        presetId = sameName.id;
      } else if (!currentList.some((p) => p && p.id === baseCandidateId)) {
        presetId = baseCandidateId;
      } else {
        presetId = _deriveCollisionFreePresetId(cleanName);
        if (currentList.some((p) => p && p.id === presetId)) {
          presetId = `${presetId}-${randomUUID().slice(0, 6)}`;
        }
      }
    }
    const existing = currentList.filter((p) => p && p.id !== presetId);
    const saved = {
      id: presetId,
      name: cleanName,
      taskType: String(taskType || "custom").trim().slice(0, 32),
      summary: String(summary || "").trim().slice(0, 240),
      roles: validatedRoles,
      presetRevision: randomUUID().slice(0, 12),
      updatedAt: Date.now(),
    };
    existing.push(saved);
    atomicWriteTextSync(file, JSON.stringify({ version: 1, presets: existing }, null, 2) + "\n", { defaultMode: 0o600 });
    return { ...saved, builtin: false, presetDigest: computePresetDigest(saved) };
  });
}

// 删除指定的用户自定义编队预设（内置阵型不可删除；持文件锁校验可选 expectedPresetDigest 防止旧窗口误删同名重建的新模板）
function deleteCollaborationPreset({ presetId, expectedPresetDigest = "", baseHome = HOME } = {}) {
  const target = String(presetId || "").trim();
  if (!target) throw new Error("Preset ID is required.");
  if (BUILTIN_SQUAD_FORMATIONS.some((b) => b.id === target)) {
    throw new Error("Built-in squad formations cannot be deleted.");
  }
  const cleanExpectedDigest = String(expectedPresetDigest || "").trim();
  const file = resolvePresetsFile(baseHome);
  if (!fs.existsSync(file)) return { ok: true, deleted: false };
  return withFileLockSync(file, () => {
    const existing = _readCustomPresets(baseHome, true);
    const matched = existing.find((p) => p && (p.id === target || p.legacyId === target)) || null;
    if (matched && cleanExpectedDigest) {
      const liveDigest = computePresetDigest(matched);
      if (liveDigest && liveDigest !== cleanExpectedDigest) {
        const err = new Error(
          `Squad template "${matched.name || target}" changed or was recreated in another window. Reload the latest templates before deleting.`
        );
        err.code = "PRESET_VERSION_CONFLICT";
        throw err;
      }
    }
    const next = existing.filter((p) => p && p.id !== target && p.legacyId !== target);
    if (next.length !== existing.length) {
      atomicWriteTextSync(file, JSON.stringify({ version: 1, presets: next }, null, 2) + "\n", { defaultMode: 0o600 });
    }
    return { ok: true, deleted: next.length !== existing.length };
  });
}

// 根据任务目标描述自动识别最契合的编队阵型 ID
function classifyTaskFormation(goal = "") {
  const text = String(goal || "").trim().toLowerCase();
  if (!text) return "feature-build-ship";
  let bestId = "feature-build-ship";
  let bestScore = 0;
  for (const formation of BUILTIN_SQUAD_FORMATIONS) {
    let score = 0;
    for (const kw of formation.keywords || []) {
      if (text.includes(kw.toLowerCase())) score += kw.length >= 4 ? 2 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = formation.id;
    }
  }
  return bestId;
}

// 为一组编队角色在已启用模型与当前项目活跃会话中自动匹配最佳模型与待命会话绑定
function assignIdealHarnessesAndSessions({
  templateRoles = [],
  enabledHarnesses = VALID_HARNESSES,
  projectSessions = [],
  existingRoles = [],
  verifySession = null,
} = {}) {
  const hasExplicitEnabledList = Array.isArray(enabledHarnesses);
  const enabled = hasExplicitEnabledList
    ? VALID_HARNESSES.filter((h) => enabledHarnesses.includes(h))
    : [...VALID_HARNESSES];
  const pool = enabled.length > 0 ? enabled : [...VALID_HARNESSES];
  const existingById = new Map((existingRoles || []).map((r) => [r.id, r]));

  // 按时间与置顶优先级排列每个模型在当前项目下的可用会话
  const sessionsByHarness = new Map(VALID_HARNESSES.map((h) => [h, []]));
  const sortedSessions = [...(projectSessions || [])]
    .filter((s) => s && s.id && VALID_HARNESSES.includes(s.harness) && !s.archived)
    .sort((a, b) => {
      if (Boolean(b.isMergedGroup) !== Boolean(a.isMergedGroup)) return b.isMergedGroup ? 1 : -1;
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  for (const s of sortedSessions) {
    sessionsByHarness.get(s.harness).push(s);
  }

  const usedHarnesses = new Set();
  const usedSessionKeys = new Set();
  const assigned = [];

  for (let i = 0; i < templateRoles.length; i++) {
    const tmpl = templateRoles[i];
    const preserved = existingById.get(tmpl.id);
    const requiresWorkspaceWrite = tmpl.permission === "workspace-write";
    let chosenHarness = "";
    let unavailableReason = "";
    if (requiresWorkspaceWrite) {
      // 无头工作区写权限步骤只能绑定 Codex，禁止在推荐或重排时静默改派并降级写权限
      chosenHarness = "codex";
      if (!enabled.includes("codex")) {
        unavailableReason = "Codex is disabled; enable Codex or switch permission to review.";
      }
    } else if (preserved && pool.includes(preserved.harness)) {
      chosenHarness = preserved.harness;
    } else {
      const prefs = [
        ...(tmpl.harness ? [tmpl.harness] : []),
        ...(Array.isArray(tmpl.preferredHarnesses) ? tmpl.preferredHarnesses : []),
        ...pool,
      ].filter((h) => pool.includes(h));
      // 存在多个已启用模型时，优先让相邻或审查角色分配给不同模型以实现真正交叉制衡
      chosenHarness = prefs.find((h) => !usedHarnesses.has(h)) || prefs[0] || pool[i % pool.length];
    }
    usedHarnesses.add(chosenHarness);

    const candidates = sessionsByHarness.get(chosenHarness) || [];
    const sameHarnessPreserved = preserved && preserved.harness === chosenHarness ? preserved : null;
    let boundSession = null;
    let preserveOffPageSession = false;
    if (sameHarnessPreserved?.sessionId) {
      boundSession = candidates.find((s) => s.id === sameHarnessPreserved.sessionId) || null;
      if (!boundSession) {
        const verified =
          typeof verifySession === "function"
            ? Boolean(verifySession(chosenHarness, sameHarnessPreserved.sessionId))
            : true;
        if (verified) {
          preserveOffPageSession = true;
        }
      }
    }
    if (!boundSession && !preserveOffPageSession) {
      boundSession =
        candidates.find((s) => !usedSessionKeys.has(`${chosenHarness}:${s.id}`)) ||
        candidates[0] ||
        null;
    }
    if (boundSession) {
      usedSessionKeys.add(`${chosenHarness}:${boundSession.id}`);
    } else if (preserveOffPageSession && sameHarnessPreserved?.sessionId) {
      usedSessionKeys.add(`${chosenHarness}:${sameHarnessPreserved.sessionId}`);
    }

    assigned.push({
      id: tmpl.id,
      title: tmpl.title,
      harness: chosenHarness,
      preferredHarnesses: tmpl.preferredHarnesses || [chosenHarness],
      sessionId: boundSession
        ? boundSession.id
        : (preserveOffPageSession ? sameHarnessPreserved.sessionId : ""),
      sessionTitle: boundSession
        ? cleanTitle(boundSession.title || "", "", 120)
        : (preserveOffPageSession ? sameHarnessPreserved.sessionTitle || "" : ""),
      permission: requiresWorkspaceWrite ? "workspace-write" : "review",
      checkpointRequired: Boolean(tmpl.checkpointRequired || requiresWorkspaceWrite),
      dependsOn: Array.isArray(tmpl.dependsOn) ? tmpl.dependsOn : [],
      responsibilities: tmpl.responsibilities || "",
      boundaries: tmpl.boundaries || "",
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }
  return assigned;
}

// 为当前项目与任务目标实时计算随时待命的推荐理想编队快照（On-Call Squad）
function recommendProjectSquad({
  goal = "",
  formationId = "",
  enabledHarnesses = VALID_HARNESSES,
  projectSessions = [],
  currentCharter = null,
  verifySession = null,
  baseHome = HOME,
} = {}) {
  const presets = listCollaborationPresets(baseHome);
  const explicitFormationId = String(formationId || "").trim();
  const hasCurrentCustom = Boolean(
    currentCharter &&
    Array.isArray(currentCharter.roles) &&
    currentCharter.roles.length > 0 &&
    !presets.some((p) => p.id === currentCharter.presetId)
  );
  const useCustomCurrent =
    hasCurrentCustom &&
    ((!explicitFormationId && !goal) || explicitFormationId === "custom");
  const chosenId =
    explicitFormationId ||
    (goal ? classifyTaskFormation(goal) : currentCharter?.presetId || "feature-build-ship");
  let preset;
  if (useCustomCurrent) {
    preset = {
      id: currentCharter.presetId || "custom",
      name: currentCharter.presetName || "Custom Squad",
      builtin: false,
      taskType: "custom",
      summary: currentCharter.protocolNote || "",
      roles: currentCharter.roles,
    };
  } else {
    preset = presets.find((p) => p.id === chosenId) || null;
    if (!preset) {
      if (explicitFormationId) {
        const err = new Error(`Squad preset not found: ${explicitFormationId}`);
        err.code = "PRESET_NOT_FOUND";
        throw err;
      }
      preset = presets[0];
    }
  }
  // 无论启用几个模型，完整保留模板定义的全部阶段角色，避免单模型时遗漏实现等核心步骤
  const enabled = VALID_HARNESSES.filter((h) => (enabledHarnesses || []).includes(h));
  const roles = assignIdealHarnessesAndSessions({
    templateRoles: preset.roles,
    enabledHarnesses: enabled.length ? enabled : VALID_HARNESSES,
    projectSessions,
    existingRoles: !goal && (useCustomCurrent || currentCharter?.presetId === preset.id) ? currentCharter.roles : [],
    verifySession,
  });
  const warnings = roles
    .filter((r) => r.unavailableReason)
    .map((r) => `${r.title}: ${r.unavailableReason}`);
  return {
    presetId: preset.id,
    presetName: preset.name,
    taskType: preset.taskType || "feature",
    summary: preset.summary || "",
    roles,
    harnesses: Array.from(new Set(roles.map((r) => r.harness))),
    chainLabel: roles.map((r) => HARNESS_SHORT[r.harness] || r.harness).join(" -> "),
    ...(warnings.length ? { warnings } : {}),
  };
}

// 为已持久化的项目角色契约补充待通知列表、模型链条摘要与轻量展示元数据
function _decorateCharter(charter) {
  if (!charter || !Array.isArray(charter.roles) || !charter.roles.length) return null;
  const revision = Number.isInteger(charter.revision) && charter.revision > 0 ? charter.revision : 1;
  const pendingNotifications = charter.roles
    .filter((r) => r.sessionId && (r.notifiedRevision || 0) < revision)
    .map((r) => ({
      roleId: r.id,
      roleTitle: r.title,
      harness: r.harness,
      sessionId: r.sessionId,
      sessionTitle: r.sessionTitle || "",
      previousRoleTitle: r.previousRoleTitle || "",
    }));
  return {
    ...charter,
    revision,
    harnesses: Array.from(new Set(charter.roles.map((r) => r.harness))),
    chainLabel: charter.roles.map((r) => HARNESS_SHORT[r.harness] || r.harness).join(" -> "),
    pendingNotifications,
  };
}

// 读取指定项目当前契约单调递增版本号（含已清除墓碑的版本，与 tasksFile 锁对齐读取避免读到未提交中间态；未建档空读保持零副作用）
function readProjectCharterRevision({ projectPath = "", projectName = "", baseHome = HOME } = {}) {
  if (!projectPath && !projectName) return 0;
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const readOnce = () => {
    recoverPendingSquadCommit(bucketDir);
    try {
      if (!fs.existsSync(charterFile)) return 0;
      const raw = JSON.parse(fs.readFileSync(charterFile, "utf8"));
      return Number.isInteger(raw?.revision) && raw.revision > 0 ? raw.revision : 0;
    } catch {
      return 0;
    }
  };
  if (fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readOnce);
  }
  if (fs.existsSync(charterFile) || fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readOnce);
  }
  return 0;
}

// 读取指定项目当前生效的编队角色契约（在项目桶目录存在或首次并发创建时通过 tasksFile 锁对齐事务边界，未建档空读保持零副作用）
function getProjectCollaborationCharter({ projectPath = "", projectName = "", baseHome = HOME } = {}) {
  if (!projectPath && !projectName) return null;
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const readOnce = () => {
    recoverPendingSquadCommit(bucketDir);
    try {
      if (!fs.existsSync(charterFile)) return null;
      const raw = JSON.parse(fs.readFileSync(charterFile, "utf8"));
      if (!raw || typeof raw !== "object" || raw.cleared || !Array.isArray(raw.roles) || !raw.roles.length) return null;
      return _decorateCharter({ ...raw, roles: validateCharterRoles(raw.roles) });
    } catch {
      return null;
    }
  };
  if (fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readOnce);
  }
  if (fs.existsSync(charterFile) || fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readOnce);
  }
  return null;
}

// 在同一把跨进程事务锁内一次性读取项目编队契约、单调版本号与任务看板，保证首次并发创建或持续双写时绝对不出现新旧混搭
function readConsistentSquadSnapshot({
  projectPath = "",
  projectName = "",
  includeCardVersion = false,
  baseHome = HOME,
} = {}) {
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const readBoth = () => {
    recoverPendingSquadCommit(bucketDir);
    let charter = null;
    let charterRevision = 0;
    try {
      if (fs.existsSync(charterFile)) {
        const raw = JSON.parse(fs.readFileSync(charterFile, "utf8"));
        if (Number.isInteger(raw?.revision) && raw.revision > 0) {
          charterRevision = raw.revision;
        }
        if (raw && typeof raw === "object" && !raw.cleared && Array.isArray(raw.roles) && raw.roles.length) {
          charter = _decorateCharter({ ...raw, roles: validateCharterRoles(raw.roles) });
          charterRevision = charter.revision || charterRevision;
        }
      }
    } catch {}
    const board = getProjectTaskBoard({ projectPath, projectName, includeCardVersion, baseHome });
    return { charter, charterRevision, board };
  };
  if (fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readBoth);
  }
  if (fs.existsSync(charterFile) || fs.existsSync(tasksFile) || fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readBoth);
  }
  const emptyBoard = getProjectTaskBoard({ projectPath, projectName, includeCardVersion, baseHome });
  if (fs.existsSync(bucketDir)) {
    return withFileLockSync(tasksFile, readBoth);
  }
  return { charter: null, charterRevision: 0, board: emptyBoard };
}

const MIN_REVIEW_LOOP_ROUNDS = 1;
const MAX_REVIEW_LOOP_ROUNDS = 8;
const DEFAULT_REVIEW_LOOP_ROUNDS = 3;

// 规范化并校验 Builder ⇄ Reviewer 自动返工闭环策略（强制拓扑下游校验、熔断轮次上限 1..8 与最终人工放行门禁）
function normalizeReviewLoopPolicy(rawPolicy, roles = []) {
  if (!rawPolicy || typeof rawPolicy !== "object" || !rawPolicy.enabled) return null;
  if (!Array.isArray(roles) || roles.length < 2) {
    throw new Error("Auto review-fix loop requires at least two squad roles (Builder and Reviewer).");
  }
  const byId = new Map(roles.map((r) => [r.id, r]));
  const depsById = new Map(roles.map((r) => [r.id, Array.isArray(r.dependsOn) ? r.dependsOn : []]));
  const reaches = (upperId, lowerId) => {
    if (!upperId || !lowerId || upperId === lowerId) return false;
    const visited = new Set();
    const stack = [...(depsById.get(lowerId) || [])];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === upperId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const parent of depsById.get(cur) || []) {
        if (!visited.has(parent)) stack.push(parent);
      }
    }
    return false;
  };
  const hasDownstream = (roleId) => roles.some((other) => other.id !== roleId && reaches(roleId, other.id));
  const rawBuilder = String(rawPolicy.builderRoleId || "").trim().toLowerCase();
  const rawReviewer = String(rawPolicy.reviewerRoleId || "").trim().toLowerCase();
  if (rawBuilder && !byId.has(rawBuilder)) {
    throw new Error(`Configured Builder role "${rawBuilder}" is missing from the squad.`);
  }
  const builderPattern = /^(?:builder|dev|developer|implementer|fixer|lead)(?:$|[-_])/i;
  const inferredBuilder =
    rawBuilder ||
    roles.find((r) => builderPattern.test(r.id) && hasDownstream(r.id))?.id ||
    roles.find((r) => builderPattern.test(r.id))?.id ||
    roles.find((r) => (!r.dependsOn || r.dependsOn.length === 0) && hasDownstream(r.id))?.id ||
    roles.find((r) => !r.dependsOn || r.dependsOn.length === 0)?.id ||
    roles[0].id;

  const downstreamCandidates = roles.filter((r) => r.id !== inferredBuilder && reaches(inferredBuilder, r.id));
  let inferredReviewer = "";
  if (rawReviewer) {
    if (!byId.has(rawReviewer) || rawReviewer === inferredBuilder) {
      throw new Error("Auto review-fix loop requires distinct Builder and Reviewer roles in the squad.");
    }
    if (!reaches(inferredBuilder, rawReviewer)) {
      throw new Error("Auto review-fix loop requires Reviewer role to depend on Builder deliverables.");
    }
    inferredReviewer = rawReviewer;
  } else {
    if (!downstreamCandidates.length) {
      throw new Error("Auto review-fix loop requires a downstream Reviewer role that depends on Builder deliverables.");
    }
    const terminalCandidates = (pool) =>
      pool.filter((r) => !pool.some((other) => other.id !== r.id && reaches(r.id, other.id)));
    const nonReviewIdPattern =
      /^(?:tester|test|docs|doc|documentation|writer|publisher|publish|release|deployer|deploy|preview|aggregate|aggregator|renderer|render)(?:$|[-_])/i;
    const primaryReviewWordRe =
      /\b(?:review|reviewer|reviewers|reviewing|gate|gatekeeper|gatekeepers|verify|verifier|verifiers|verification|sign-?off|signoff|advisor|advisors|qa|qc|audit|auditor|auditors|auditing)\b/i;
    const secondaryCheckWordRe =
      /\b(?:test|tester|testers|testing|check|checker|checkers|inspect|inspector|inspectors|inspection)\b/i;
    const primaryPool = downstreamCandidates.filter((r) => {
      if (nonReviewIdPattern.test(r.id)) return false;
      const roleText = `${String(r.id || "").replace(/[_-]+/g, " ")} ${String(r.title || "")}`;
      return primaryReviewWordRe.test(roleText);
    });
    const secondaryPool = downstreamCandidates.filter((r) => {
      if (nonReviewIdPattern.test(r.id)) return false;
      const roleText = `${String(r.id || "").replace(/[_-]+/g, " ")} ${String(r.title || "")}`;
      return secondaryCheckWordRe.test(roleText);
    });
    const activePool = primaryPool.length ? primaryPool : secondaryPool;
    const terminals = terminalCandidates(activePool);
    if (terminals.length === 0) {
      if (!rawPolicy || rawPolicy.enabled !== true) return null;
      throw new Error(
        "Auto review-fix loop requires a dedicated downstream Reviewer role (not docs or publisher); specify reviewerRoleId explicitly."
      );
    }
    if (terminals.length > 1) {
      if (!rawPolicy || rawPolicy.enabled !== true) return null;
      throw new Error(
        `Multiple parallel Reviewer candidates found (${terminals.map((r) => r.id).join(", ")}); specify explicit reviewerRoleId.`
      );
    }
    inferredReviewer = terminals[0].id;
  }
  if (!inferredBuilder || !inferredReviewer || inferredBuilder === inferredReviewer) {
    throw new Error("Auto review-fix loop requires distinct Builder and Reviewer roles in the squad.");
  }
  const parsedMax = Number.parseInt(rawPolicy.maxRounds, 10);
  const maxRounds = Number.isFinite(parsedMax)
    ? Math.max(MIN_REVIEW_LOOP_ROUNDS, Math.min(MAX_REVIEW_LOOP_ROUNDS, parsedMax))
    : DEFAULT_REVIEW_LOOP_ROUNDS;
  return {
    enabled: true,
    maxRounds,
    builderRoleId: inferredBuilder,
    reviewerRoleId: inferredReviewer,
    releaseGate: "human",
  };
}

// 在已持有契约文件锁的前提下校验乐观锁版本并构造下一版本契约载荷（不执行落盘）
function _prepareCharterPayloadUnlocked({
  prevRaw = {},
  projectPath = "",
  projectName = "",
  presetId,
  presetName,
  protocolNote,
  roles = [],
  reviewLoop,
  enabledHarnesses = null,
  expectedRevision,
  forceNotifyAll = false,
} = {}) {
  const prev =
    !prevRaw?.cleared && Array.isArray(prevRaw?.roles) && prevRaw.roles.length
      ? { ...prevRaw, roles: validateCharterRoles(prevRaw.roles) }
      : null;
  const prevRev = Number.isInteger(prevRaw?.revision) && prevRaw.revision > 0 ? prevRaw.revision : 0;
  if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== prevRev) {
    const err = new Error("Squad charter changed in another window. Review the latest roles first.");
    err.code = "CHARTER_VERSION_CONFLICT";
    throw err;
  }
  const incoming = validateCharterRoles(roles, { enabledHarnesses });
  const resolvedProtocolNote =
    protocolNote !== undefined
      ? String(protocolNote || "").trim().slice(0, 16000)
      : String(prev?.protocolNote || "").trim().slice(0, 16000);
  const resolvedPresetId = String(presetId !== undefined ? presetId || "custom" : prev?.presetId || "custom").trim();
  const resolvedPresetName = cleanTitle(
    presetName !== undefined ? presetName || "Custom Squad" : prev?.presetName || "Custom Squad",
    "Custom Squad",
    80
  );
  const prevById = new Map((prev?.roles || []).map((r) => [r.id, r]));
  const prevBySession = new Map(
    (prev?.roles || [])
      .filter((r) => r.sessionId)
      .map((r) => [`${r.harness}:${r.sessionId}`, r])
  );

  let resolvedReviewLoop = null;
  if (reviewLoop !== undefined) {
    resolvedReviewLoop = reviewLoop ? normalizeReviewLoopPolicy(reviewLoop, incoming) : null;
  } else if (prev?.reviewLoop?.enabled) {
    try {
      resolvedReviewLoop = normalizeReviewLoopPolicy(prev.reviewLoop, incoming);
    } catch {
      resolvedReviewLoop = null;
    }
  }
  const loopPolicyChanged =
    JSON.stringify(prev?.reviewLoop || null) !== JSON.stringify(resolvedReviewLoop || null);

  const protocolChanged = Boolean(prev && String(prev.protocolNote || "").trim() !== resolvedProtocolNote);
  const presetChanged = Boolean(
    prev &&
      (String(prev.presetId || "").trim() !== resolvedPresetId ||
        String(prev.presetName || "").trim() !== resolvedPresetName)
  );
  let anyRoleChanged =
    !prev ||
    prev.roles.length !== incoming.length ||
    protocolChanged ||
    presetChanged ||
    loopPolicyChanged ||
    prev.roles.some((r, idx) => r.id !== incoming[idx]?.id);
  const nextRevisionCandidate = prevRev + 1;

  const mergedRoles = incoming.map((role) => {
    const sameId = prevById.get(role.id);
    const sameSessionPrev = role.sessionId ? prevBySession.get(`${role.harness}:${role.sessionId}`) : null;
    const sameDeps =
      sameId &&
      sameId.dependsOn.length === role.dependsOn.length &&
      sameId.dependsOn.every((dep, idx) => dep === role.dependsOn[idx]);
    const unchanged =
      !forceNotifyAll &&
      !protocolChanged &&
      Boolean(sameId) &&
      sameId.harness === role.harness &&
      sameId.title === role.title &&
      sameId.sessionId === role.sessionId &&
      sameId.permission === role.permission &&
      Boolean(sameId.checkpointRequired) === Boolean(role.checkpointRequired) &&
      Boolean(sameDeps) &&
      sameId.responsibilities === role.responsibilities &&
      sameId.boundaries === role.boundaries;
    if (!unchanged) anyRoleChanged = true;
    const previousRoleTitle =
      !unchanged && sameSessionPrev && (sameSessionPrev.id !== role.id || sameSessionPrev.title !== role.title)
        ? sameSessionPrev.title
        : (unchanged ? sameId.previousRoleTitle || "" : "");
    return {
      ...role,
      previousRoleTitle,
      notifiedRevision: unchanged ? sameId.notifiedRevision || 0 : 0,
      notifiedAt: unchanged ? sameId.notifiedAt || 0 : 0,
    };
  });

  const revision = anyRoleChanged ? nextRevisionCandidate : Math.max(1, prevRev);
  const finalRoles = mergedRoles.map((r) => ({
    ...r,
    // 仅更换模板元数据（presetId/presetName）时版本号照常递增防并发覆盖，但不对职责未变的已通知会话重复打扰
    notifiedRevision:
      r.notifiedRevision === prevRev && prevRev > 0 && (!anyRoleChanged || (presetChanged && !protocolChanged))
        ? revision
        : r.notifiedRevision,
  }));

  return {
    version: 1,
    revision,
    projectPath: normalizePath(projectPath),
    projectName: String(projectName || "").trim(),
    presetId: resolvedPresetId,
    presetName: resolvedPresetName,
    protocolNote: resolvedProtocolNote,
    ...(resolvedReviewLoop ? { reviewLoop: resolvedReviewLoop } : {}),
    updatedAt: Date.now(),
    roles: finalRoles,
  };
}

// 提取当前活动周期所属任务列表，杜绝追加新周期时静默借用上一已完结周期的同名角色完成态
function _collectCurrentCycleTasks(taskState) {
  const allTasks = Array.isArray(taskState?.tasks) ? taskState.tasks : [];
  if (!allTasks.length) return [];
  const loop = taskState?.reviewLoop || null;
  if (loop && (loop.cycleId || loop.builderTaskId || loop.reviewerTaskId)) {
    const activeCycleId = String(loop.cycleId || "").trim();
    const anchorIds = new Set([loop.builderTaskId, loop.reviewerTaskId].filter(Boolean));
    const suffixMatch = String(loop.builderTaskId || loop.reviewerTaskId || "").match(/-([0-9a-f]{6})$/i);
    const activeSuffix = suffixMatch ? `-${suffixMatch[1].toLowerCase()}` : "";
    const taggedMatches = activeCycleId ? allTasks.filter((t) => t && t.cycleId === activeCycleId) : [];
    if (taggedMatches.length > 0) return taggedMatches;
    const suffixMatches = allTasks.filter((t) => {
      if (!t || !t.id) return false;
      if (anchorIds.has(t.id)) return true;
      if (activeSuffix && String(t.id).toLowerCase().endsWith(activeSuffix)) return true;
      return false;
    });
    if (suffixMatches.length > 0) return suffixMatches;
  }
  const unfinished = allTasks.filter((t) => t && t.status !== "done");
  if (!unfinished.length) return [];
  const latestUnfinished = unfinished[unfinished.length - 1];
  if (latestUnfinished?.cycleId) {
    return allTasks.filter((t) => t && t.cycleId === latestUnfinished.cycleId);
  }
  const suffixMatch = String(latestUnfinished?.id || "").match(/-([0-9a-f]{6})$/i);
  if (suffixMatch) {
    const activeSuffix = `-${suffixMatch[1].toLowerCase()}`;
    return allTasks.filter((t) => t && String(t.id || "").toLowerCase().endsWith(activeSuffix));
  }
  return unfinished;
}

// 判定当前周期的自动返工轮次上限是否已因启动、交付、CLI 工作流运行或完结而冻结（已启动周期上限固定，改配只作用于下一周期）
function _isReviewLoopMaxRoundsFrozen(taskState, loop) {
  if (!loop || typeof loop !== "object") return false;
  if (Array.isArray(loop.history) && loop.history.length > 0) return true;
  if (Number(loop.round || 1) > 1 || Number(loop.deliverySeq || 0) > 0) return true;
  if (loop.phase && loop.phase !== "awaiting_builder") return true;
  if (String(loop.lastBuilderSummary || "").trim() || String(loop.lastReviewFeedback || "").trim()) return true;
  if (taskState?.workflow && typeof taskState.workflow === "object") {
    const wf = taskState.workflow;
    if (wf.phase && wf.phase !== "idle") return true;
    if (Array.isArray(wf.log) && wf.log.length > 0) return true;
  }
  const cycleTasks = _collectCurrentCycleTasks(taskState);
  if (
    cycleTasks.some(
      (t) =>
        t &&
        (t.status !== "proposed" ||
          Boolean(t.dispatch) ||
          Boolean(t.reapprovalRequired) ||
          Boolean(String(t.resultSummary || "").trim()))
    )
  ) {
    return true;
  }
  return false;
}

// 严格校验并持久化项目的编队角色契约（按全局固定锁序 tasksFile -> charterFile，杜绝死锁与读写撕裂）
function saveProjectCollaborationCharter({
  projectPath = "",
  projectName = "",
  presetId,
  presetName,
  protocolNote,
  roles = [],
  reviewLoop,
  enabledHarnesses = null,
  expectedRevision,
  forceNotifyAll = false,
  baseHome = HOME,
} = {}) {
  if (!projectPath && !projectName) throw new Error("Project path or name is required to save a squad charter.");
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(bucketDir, { recursive: true });
  const validateExisting = (data) =>
    Boolean(data && typeof data === "object" && (Object.keys(data).length === 0 || Array.isArray(data.roles)));
  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () => {
      recoverPendingSquadCommit(bucketDir);
      const prevRaw = readJsonStore(charterFile, {}, { forUpdate: true, validate: validateExisting });
      const payload = _prepareCharterPayloadUnlocked({
        prevRaw,
        projectPath,
        projectName,
        presetId,
        presetName,
        protocolNote,
        roles,
        reviewLoop,
        enabledHarnesses,
        expectedRevision,
        forceNotifyAll,
      });
      const projectBucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
      const hasTasksFile = fs.existsSync(tasksFile);
      const taskState = hasTasksFile ? _readTaskState(projectPath, projectName, baseHome, false, projectBucket) : null;
      const roleById = new Map((payload.roles || []).map((r) => [r.id, r]));
      const currentCycleTasks = taskState ? _collectCurrentCycleTasks(taskState) : [];
      const currentCycleTaskIdSet = new Set(currentCycleTasks.map((t) => t.id));
      const latestTaskIdByRole = new Map();
      if (taskState) {
        for (const t of currentCycleTasks) {
          if (t?.role && t.id) latestTaskIdByRole.set(t.role, t.id);
        }
        const hasUnfinishedBoard =
          currentCycleTasks.some((t) => t && t.status !== "done") ||
          Boolean(taskState.reviewLoop?.enabled && taskState.reviewLoop.phase !== "released");
        const rollbackTargetIds = new Set();
        for (const t of currentCycleTasks) {
          const rb = t?.dispatch?.loopRollback;
          if (rb?.builderTaskId) rollbackTargetIds.add(rb.builderTaskId);
          if (rb?.reviewerTaskId) rollbackTargetIds.add(rb.reviewerTaskId);
        }
        if (hasUnfinishedBoard) {
          const missingActiveRoles = new Set();
          for (const t of currentCycleTasks) {
            if (!t?.role) continue;
            if (t.status === "done" && !rollbackTargetIds.has(t.id)) continue;
            const matchedRole = roleById.get(t.role);
            if (!matchedRole) continue;
            for (const depRoleId of matchedRole.dependsOn || []) {
              if (depRoleId && !latestTaskIdByRole.has(depRoleId)) {
                missingActiveRoles.add(depRoleId);
              }
            }
          }
          if (payload.reviewLoop?.enabled) {
            for (const loopRoleId of [payload.reviewLoop.builderRoleId, payload.reviewLoop.reviewerRoleId]) {
              if (loopRoleId && !latestTaskIdByRole.has(loopRoleId)) {
                missingActiveRoles.add(loopRoleId);
              }
            }
          }
          if (missingActiveRoles.size > 0) {
            const err = new Error(
              `Cannot add uninstantiated prerequisite role(s) (${[...missingActiveRoles].join(", ")}) to an active task board; summon a new cycle or finish the active cycle first.`
            );
            err.code = "ACTIVE_CYCLE_ROLE_MISSING";
            throw err;
          }
        }
        for (const t of currentCycleTasks) {
          if (!t?.dispatch || !t.role) continue;
          const matchedRole = roleById.get(t.role);
          const isLoopReviewer = Boolean(
            (payload.reviewLoop?.enabled && matchedRole?.id === payload.reviewLoop.reviewerRoleId) ||
              (taskState.reviewLoop?.enabled && t.id === taskState.reviewLoop.reviewerTaskId)
          );
          if (
            !matchedRole ||
            alignTaskWithCharterRole(t, matchedRole, {
              allTasks: taskState.tasks || [],
              latestTaskIdByRole,
              isLoopReviewer,
            }).actorOrGateChanged
          ) {
            const err = new Error(
              "Resolve pending or uncertain Side Chat deliveries before rebinding or changing permissions on active squad roles."
            );
            err.code = "DISPATCH_IN_FLIGHT";
            throw err;
          }
        }
      }
      const writtenCharterText = JSON.stringify(payload, null, 2) + "\n";
      if (taskState) {
        let boardMutated = false;
        let revokedReviewerGate = false;
        const syncedTasks = (taskState.tasks || []).map((t) => {
          if (!currentCycleTaskIdSet.has(t?.id)) return t;
          const matchedRole = t?.role ? roleById.get(t.role) : null;
          if (!matchedRole || t.dispatch || !["proposed", "approved", "in_progress", "review_gate"].includes(t.status)) return t;
          const isLoopReviewer = Boolean(
            (payload.reviewLoop?.enabled && matchedRole.id === payload.reviewLoop.reviewerRoleId) ||
              (taskState.reviewLoop?.enabled && t.id === taskState.reviewLoop.reviewerTaskId)
          );
          const aligned = alignTaskWithCharterRole(t, matchedRole, {
            allTasks: taskState.tasks || [],
            latestTaskIdByRole,
            isLoopReviewer,
            revokeStatuses: ["approved", "in_progress", "review_gate"],
          });
          if (!aligned.changed) return t;
          boardMutated = true;
          if (
            aligned.revokedApproval &&
            aligned.wasReviewGate &&
            taskState.reviewLoop?.enabled &&
            t.id === taskState.reviewLoop.reviewerTaskId
          ) {
            revokedReviewerGate = true;
          }
          return aligned.task;
        });
        let nextLoop = taskState.reviewLoop;
        if (revokedReviewerGate && nextLoop?.enabled && nextLoop.phase === "awaiting_release_gate") {
          nextLoop = applyReviewLoopTransition(nextLoop, "await_re_review", { now: Date.now() });
          boardMutated = true;
        }
        if (nextLoop && reviewLoop !== undefined) {
          if (!payload.reviewLoop?.enabled) {
            if (nextLoop.enabled !== false) {
              nextLoop = { ...nextLoop, enabled: false, updatedAt: Date.now() };
              boardMutated = true;
            }
          } else {
            const loopFrozenForCycle = _isReviewLoopMaxRoundsFrozen(taskState, nextLoop);
            const targetMaxRounds = loopFrozenForCycle ? nextLoop.maxRounds : payload.reviewLoop.maxRounds;
            if (nextLoop.maxRounds !== targetMaxRounds || nextLoop.enabled !== true) {
              nextLoop = {
                ...nextLoop,
                enabled: true,
                maxRounds: targetMaxRounds,
                updatedAt: Date.now(),
              };
              boardMutated = true;
            }
          }
        }
        if (boardMutated) {
          commitTasksAndCharterWithJournal({
            bucketDir,
            tasksFile,
            charterFile,
            nextTaskState: {
              ...taskState,
              tasks: syncedTasks,
              ...(nextLoop ? { reviewLoop: nextLoop } : {}),
            },
            targetCharterText: writtenCharterText,
          });
          return _decorateCharter(payload);
        }
      }
      atomicWriteTextSync(charterFile, writtenCharterText, { defaultMode: 0o600 });
      return _decorateCharter(payload);
    })
  );
}

// 标记指定编队角色在版本、模型与绑定会话均精确匹配时已确认收到当前职责召唤通知
function markCharterRolesNotified({
  projectPath = "",
  projectName = "",
  revision,
  deliveries = null,
  roleIds = [],
  sessionKeys = [],
  baseHome = HOME,
} = {}) {
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const pendingFile = path.join(bucketDir, "squad-commit.pending.json");
  if (!fs.existsSync(charterFile) && !fs.existsSync(pendingFile)) return null;
  const deliveryList = Array.isArray(deliveries)
    ? deliveries
        .filter((d) => d && d.roleId)
        .map((d) => ({
          roleId: String(d.roleId).trim().toLowerCase(),
          harness: d.harness ? String(d.harness).trim().toLowerCase() : "",
          sessionId: d.sessionId ? String(d.sessionId).trim() : "",
        }))
    : null;
  const roleSet = new Set((roleIds || []).map((id) => String(id || "").trim().toLowerCase()).filter(Boolean));
  const keySet = new Set((sessionKeys || []).map((k) => String(k || "").trim()).filter(Boolean));
  const validateExisting = (data) => Boolean(data && typeof data === "object" && Array.isArray(data.roles));
  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () => {
      recoverPendingSquadCommit(bucketDir);
      const cur = readJsonStore(charterFile, null, { forUpdate: true, validate: validateExisting });
      if (!cur) return null;
      const targetRev = revision !== undefined ? Number(revision) : cur.revision || 1;
      if (targetRev !== (cur.revision || 1)) return _decorateCharter(cur);
      const now = Date.now();
      const projectBucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
      const taskState = fs.existsSync(tasksFile)
        ? _readTaskState(projectPath, projectName, baseHome, false, projectBucket)
        : null;
      const rolesWithActiveDispatch = new Set(
        (taskState?.tasks || []).filter((t) => t?.dispatch && t.role).map((t) => t.role)
      );
      const newlyBoundRoleSessions = new Map();
      const roles = validateCharterRoles(cur.roles).map((r) => {
        let matched = false;
        let autoBindSid = "";
        if (deliveryList) {
          const hit = deliveryList.find((d) => {
            if (d.roleId !== r.id) return false;
            if (d.harness && d.harness !== r.harness) return false;
            if (r.sessionId) return Boolean(d.sessionId && d.sessionId === r.sessionId);
            return true;
          });
          if (hit && !r.sessionId && rolesWithActiveDispatch.has(r.id)) {
            return r;
          }
          matched = Boolean(hit);
          if (hit && !r.sessionId && hit.sessionId) {
            autoBindSid = hit.sessionId;
            newlyBoundRoleSessions.set(r.id, { harness: r.harness, sessionId: autoBindSid });
          }
        } else if (r.sessionId) {
          matched = keySet.size > 0
            ? keySet.has(`${r.harness}:${r.sessionId}`)
            : roleSet.has(r.id);
        } else if (!rolesWithActiveDispatch.has(r.id)) {
          matched = roleSet.has(r.id);
        }
        return matched
          ? {
              ...r,
              ...(autoBindSid ? { sessionId: autoBindSid } : {}),
              notifiedRevision: targetRev,
              notifiedAt: now,
            }
          : r;
      });
      const next = { ...cur, roles };
      const targetCharterText = JSON.stringify(next, null, 2) + "\n";
      if (newlyBoundRoleSessions.size > 0 && taskState) {
        const { tasks: syncedTasks, mutated: boardMutated } = syncUnboundRoleTasks(
          taskState.tasks,
          newlyBoundRoleSessions
        );
        if (boardMutated) {
          commitTasksAndCharterWithJournal({
            bucketDir,
            tasksFile,
            charterFile,
            nextTaskState: { ...taskState, tasks: syncedTasks },
            targetCharterText,
          });
          return _decorateCharter(next);
        }
      }
      atomicWriteTextSync(charterFile, targetCharterText, { defaultMode: 0o600 });
      return _decorateCharter(next);
    })
  );
}

// 清除指定项目的活动编队角色契约（按全局固定锁序写入单调递增墓碑版本号，避免旧窗口持过期版本号在重建后覆盖新契约）
function clearProjectCollaborationCharter({
  projectPath = "",
  projectName = "",
  expectedRevision,
  baseHome = HOME,
} = {}) {
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const validateExisting = (data) =>
    Boolean(data && typeof data === "object" && (Object.keys(data).length === 0 || Array.isArray(data.roles)));
  const checkExpectedRevision = (actualRev) => {
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== actualRev) {
      const err = new Error("Squad charter changed in another window. Review the latest roles first.");
      err.code = "CHARTER_VERSION_CONFLICT";
      throw err;
    }
  };
  if (!fs.existsSync(bucketDir)) {
    checkExpectedRevision(0);
    return { ok: true, cleared: false, revision: 0 };
  }
  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () => {
      recoverPendingSquadCommit(bucketDir);
      const prevRaw = readJsonStore(charterFile, {}, { forUpdate: true, validate: validateExisting });
      const prevRev = Number.isInteger(prevRaw?.revision) && prevRaw.revision > 0 ? prevRaw.revision : 0;
      checkExpectedRevision(prevRev);
      if (prevRaw?.cleared || !Array.isArray(prevRaw?.roles) || !prevRaw.roles.length) {
        return { ok: true, cleared: false, revision: prevRev };
      }
      const nextRev = prevRev + 1;
      const tombstone = {
        version: 1,
        revision: nextRev,
        cleared: true,
        projectPath: normalizePath(projectPath),
        projectName: String(projectName || "").trim(),
        updatedAt: Date.now(),
        roles: [],
      };
      const tombstoneText = JSON.stringify(tombstone, null, 2) + "\n";
      if (fs.existsSync(tasksFile)) {
        const projectBucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
        const taskState = _readTaskState(projectPath, projectName, baseHome, false, projectBucket);
        if (taskState.reviewLoop) {
          const hasPendingLoopTasks = (taskState.tasks || []).some(
            (t) =>
              (t.id === taskState.reviewLoop.builderTaskId || t.id === taskState.reviewLoop.reviewerTaskId) &&
              t.status !== "done"
          );
          const nextState = { ...taskState };
          recordRetiredCycleId(nextState, taskState.reviewLoop.cycleId);
          if (!hasPendingLoopTasks) {
            delete nextState.reviewLoop;
          } else {
            nextState.reviewLoop = { ...taskState.reviewLoop, enabled: false, updatedAt: Date.now() };
          }
          commitTasksAndCharterWithJournal({
            bucketDir,
            tasksFile,
            charterFile,
            nextTaskState: nextState,
            targetCharterText: tombstoneText,
          });
          return { ok: true, cleared: true, revision: nextRev };
        }
      }
      atomicWriteTextSync(charterFile, tombstoneText, { defaultMode: 0o600 });
      return { ok: true, cleared: true, revision: nextRev };
    })
  );
}

// 将项目的编队角色契约按本次任务目标实例化为带依赖顺序、周期目标和会话绑定的 Task DAG 节点数组
function instantiateCharterTasks({ charter, goal = "" } = {}) {
  if (!charter || !Array.isArray(charter.roles) || !charter.roles.length) {
    throw new Error("Configure or select a squad charter before creating tasks.");
  }
  const cleanGoal = String(goal || "").trim();
  if (!cleanGoal) throw new Error("Task goal is required.");
  const cycleTag = createHash("sha256")
    .update(`${cleanGoal}:${Date.now()}:${Math.random()}`)
    .digest("hex")
    .slice(0, 6);
  const idMap = new Map(charter.roles.map((r) => [r.id, `${r.id}-${cycleTag}`]));
  return charter.roles.map((role) => {
    const details = [
      `Goal: ${cleanGoal}`,
      role.responsibilities ? `Mandate: ${role.responsibilities}` : "",
      role.boundaries ? `Boundaries: ${role.boundaries}` : "",
      charter.protocolNote ? `Project Protocol: ${charter.protocolNote}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      id: idMap.get(role.id),
      title: `${role.title}`,
      goal: cleanGoal,
      role: role.id,
      roleTitle: role.title,
      assignee: role.harness,
      targetSessionId: role.sessionId || "",
      targetSessionTitle: role.sessionTitle || "",
      dependsOn: (role.dependsOn || []).map((dep) => idMap.get(dep)).filter(Boolean),
      permission: role.permission === "workspace-write" && role.harness === "codex" ? "workspace-write" : "review",
      checkpointRequired: Boolean(role.checkpointRequired || role.permission === "workspace-write"),
      description: details,
    };
  });
}

// 生成写入 SHARED_MEMORY.md 的结构化多模型编队与职责边界说明段
function formatCharterMarkdownSection(charter) {
  if (!charter || !Array.isArray(charter.roles) || !charter.roles.length) return [];
  const lines = [
    `## Active Squad & Collaboration Charter (${charter.presetName || "Custom Squad"} · rev ${charter.revision || 1})`,
  ];
  if (charter.protocolNote) {
    lines.push(`- **Collaboration Protocol**: ${charter.protocolNote}`);
  }
  if (charter.reviewLoop?.enabled) {
    lines.push(
      `- **Auto Review-Fix Closed Loop**: \`${charter.reviewLoop.builderRoleId}\` ⇄ \`${charter.reviewLoop.reviewerRoleId}\` (max ${charter.reviewLoop.maxRounds} rounds · circuit-breaker protected · final human release gate)`
    );
  }
  for (const r of charter.roles) {
    const hName = HARNESS_DISPLAY[r.harness] || r.harness;
    const bound = r.sessionId
      ? ` · Bound Session: \`${r.sessionTitle ? `${r.sessionTitle} (${r.sessionId})` : r.sessionId}\``
      : "";
    const after = r.dependsOn?.length ? ` · After: \`${r.dependsOn.join(", ")}\`` : "";
    const mandate = r.responsibilities ? ` — ${r.responsibilities}` : "";
    const boundary = r.boundaries ? ` *(Boundary: ${r.boundaries})*` : "";
    lines.push(`- **[${r.title}]** (\`${r.id}\`) → **${hName}**${bound}${after}${mandate}${boundary}`);
  }
  return lines;
}

// 为任意目标模型会话生成职责变更召唤通知或阶段任务交接提示词（手动与自动投递共用同一套版本字段协议）
function buildRoleSummonsPrompt({
  projectName = "",
  projectPath = "",
  charter,
  targetRole,
  memoryFile = "",
  goal = "",
  task = null,
  reviewLoop = null,
  promptBoardVersion = "",
  promptTaskVersion = "",
  upstreamResults = [],
  includeRoleTransition = true,
  extraContext = "",
} = {}) {
  if (!charter || !targetRole) throw new Error("Charter and target role are required to build a summons prompt.");
  const projLabel = projectName || (projectPath ? path.basename(projectPath) : "Workspace Project");
  const rosterLines = charter.roles.map((r) => {
    const marker = r.id === targetRole.id ? " (YOU)" : "";
    const hLabel = HARNESS_DISPLAY[r.harness] || r.harness;
    const sess = r.sessionId ? ` [session: ${r.sessionTitle || r.sessionId}]` : "";
    return `  - ${r.title}${marker}: ${hLabel}${sess}${r.responsibilities ? ` — ${r.responsibilities}` : ""}`;
  });

  const sections = [];
  if (includeRoleTransition) {
    const transitionLine = targetRole.previousRoleTitle
      ? `Your role in project **${projLabel}** has transitioned from **${targetRole.previousRoleTitle}** to **${targetRole.title}** (Charter rev ${charter.revision || 1}).`
      : `You are summoned in project **${projLabel}** under the active collaboration role **${targetRole.title}** (Charter rev ${charter.revision || 1}, formation: *${charter.presetName || "Custom Squad"}*).`;
    sections.push(
      `# [Squad Role Summons & Duty Alignment] Project: ${projLabel}`,
      transitionLine,
      projectPath ? `- **Project Root**: \`${projectPath}\`` : "",
      memoryFile ? `- **Shared Project Memory**: \`${memoryFile}\` (auto-synced across Antigravity, Codex, and Claude Code)` : "",
      targetRole.responsibilities ? `- **Your Mandate**: ${targetRole.responsibilities}` : "",
      targetRole.boundaries ? `- **Your Role Boundaries**: ${targetRole.boundaries}` : "",
      charter.protocolNote ? `- **Team Protocol**: ${charter.protocolNote}` : "",
      `- **Active Squad Roster**:\n${rosterLines.join("\n")}`
    );
  }

  if (task) {
    const resolvedPromptBoardVersion = String(promptBoardVersion || task?.dispatch?.promptBoardVersion || "").trim();
    const resolvedPromptTaskVersion = String(
      promptTaskVersion || task?.dispatch?.promptTaskVersion || task?.cardVersion || ""
    ).trim();
    const upstreamLines = (upstreamResults || [])
      .filter((u) => u && u.resultSummary)
      .map((u) => `  - [${u.roleTitle || u.title || u.id} · ${HARNESS_DISPLAY[u.completedBy || u.assignee] || u.assignee}]: ${u.resultSummary}`);
    const loopCfg = charter.reviewLoop?.enabled ? charter.reviewLoop : null;
    const hasExplicitLoopCallInContext = /\boperation:\s*"advance_loop"/.test(String(extraContext || ""));
    const loopLines = [];
    if (loopCfg && !hasExplicitLoopCallInContext) {
      const activeCycleId =
        reviewLoop?.cycleId || (task?.id && targetRole.id === loopCfg.builderRoleId ? `cycle-${task.id}` : "");
      const activeRound = Number(reviewLoop?.round || 1);
      const revNum = charter.revision || 1;
      const callMeta = [
        `\`operation: "advance_loop"\``,
        `\`fromRole: "${targetRole.id}"\``,
        activeCycleId ? `\`cycleId: "${activeCycleId}"\`` : "",
        `\`round: ${activeRound}\``,
        task?.id ? `\`taskId: "${task.id}"\`` : "",
        `\`expectedRevision: ${revNum}\``,
        resolvedPromptBoardVersion ? `\`expectedBoardVersion: "${resolvedPromptBoardVersion}"\`` : "",
      ]
        .filter(Boolean)
        .join(", ");
      if (targetRole.id === loopCfg.builderRoleId) {
        loopLines.push(
          `- **Auto Review-Fix Closed Loop**: Enabled (\`${loopCfg.builderRoleId}\` ⇄ \`${loopCfg.reviewerRoleId}\`, max ${loopCfg.maxRounds} rounds). Once your implementation and tests pass, trigger automatic review handoff via \`hub_squad_orchestrate\` (${callMeta}, \`summary\`, \`dispatchToSideChat: true\`).`
        );
      } else if (targetRole.id === loopCfg.reviewerRoleId) {
        loopLines.push(
          `- **Auto Review-Fix Closed Loop**: Enabled (\`${loopCfg.builderRoleId}\` ⇄ \`${loopCfg.reviewerRoleId}\`, max ${loopCfg.maxRounds} rounds, final human release gate). When your audit finishes, call \`hub_squad_orchestrate\` (${callMeta}, \`verdict: "request_changes" | "approved"\`, \`summary\`, \`dispatchToSideChat: true\`) to automatically return findings to Builder or advance to the final release gate.`
        );
      }
    }
    const stepStatusMeta = [
      `\`taskId: "${task.id}"\``,
      resolvedPromptTaskVersion ? `\`expectedTaskVersion: "${resolvedPromptTaskVersion}"\`` : "",
    ]
      .filter(Boolean)
      .join(", ");
    sections.push(
      "",
      `## Assigned Workflow Step: \`${task.id}\` — ${task.title}`,
      (goal || charter.goal) ? `- **Overall Objective**: ${goal || charter.goal}` : "",
      task.description ? `- **Step Instructions**:\n${task.description}` : "",
      upstreamLines.length ? `- **Verified Upstream Deliverables**:\n${upstreamLines.join("\n")}` : "",
      ...loopLines,
      extraContext ? `- **Additional Handoff Context**:\n${extraContext}` : "",
      "",
      `Execute strictly within your assigned role mandate and boundaries above. When your step is complete, update the task board via \`hub_task_update_status\` (${stepStatusMeta}, \`status: "done"\`, \`resultSummary\`) or report your structured findings/verdict clearly.`
    );
  } else {
    sections.push(
      extraContext ? `\n## Context & Current Handoff Notes\n${extraContext}` : "",
      "",
      "Acknowledge your updated role and boundaries concisely, align with `SHARED_MEMORY.md` (superseding any older conflicting role assumption in earlier turns), and stand by or proceed strictly within your new mandate."
    );
  }

  return sections.filter((line) => line !== "").join("\n");
}

// 计算上游已完成任务交付摘要的稳定指纹，供人工确认或派发前后检测上游结果是否被并发改写
function computeUpstreamResultsDigest(upstreamResults = []) {
  const canonical = (Array.isArray(upstreamResults) ? upstreamResults : [])
    .filter(Boolean)
    .map((u) => ({
      id: String(u.id || ""),
      status: String(u.status || ""),
      completedBy: String(u.completedBy || u.assignee || ""),
      resultSummary: String(u.resultSummary || ""),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

// 按固定锁顺序（tasksFile -> charterFile）跨进程原子校验并同时提交项目编队契约与任务看板 DAG，避免并发失败回滚覆盖新协议
function commitCharterWithTaskDag({
  projectPath = "",
  projectName = "",
  goal = "",
  presetId,
  presetName,
  protocolNote,
  roles = [],
  reviewLoop,
  enabledHarnesses = null,
  expectedRevision,
  expectedBoardVersion,
  replaceExisting = true,
  forceNotifyAll = false,
  requestId = "",
  baseHome = HOME,
} = {}) {
  const cleanGoal = String(goal || "").trim();
  if (!cleanGoal) {
    throw new Error("Task goal is required to summon a squad.");
  }
  validateCharterRoles(roles, { enabledHarnesses });
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(bucketDir, { recursive: true });
  const validateExistingCharter = (data) =>
    Boolean(data && typeof data === "object" && (Object.keys(data).length === 0 || Array.isArray(data.roles)));

  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () => {
      recoverPendingSquadCommit(bucketDir);
      const prevRaw = readJsonStore(charterFile, {}, { forUpdate: true, validate: validateExistingCharter });

      const charterPayload = _prepareCharterPayloadUnlocked({
        prevRaw,
        projectPath,
        projectName,
        presetId,
        presetName,
        protocolNote,
        roles,
        reviewLoop,
        enabledHarnesses,
        expectedRevision,
        forceNotifyAll,
      });
      const decoratedCharter = _decorateCharter(charterPayload);
      const tasks = instantiateCharterTasks({ charter: decoratedCharter, goal: cleanGoal });
      const bTaskInit = decoratedCharter.reviewLoop?.enabled
        ? tasks.find((t) => t.role === decoratedCharter.reviewLoop.builderRoleId)
        : null;
      const batchCycleId = bTaskInit
        ? `cycle-${bTaskInit.id}`
        : `cycle-${tasks[0]?.id || randomUUID().slice(0, 8)}`;
      for (const item of tasks) {
        item.cycleId = batchCycleId;
      }
      if (decoratedCharter.reviewLoop?.enabled) {
        const reviewerTaskInit = tasks.find((t) => t.role === decoratedCharter.reviewLoop.reviewerRoleId);
        if (reviewerTaskInit) reviewerTaskInit.checkpointRequired = true;
      }

      const existingBoardBeforePrepare = !replaceExisting && !String(requestId || "").trim()
        ? getProjectTaskBoard({ projectPath, projectName, includeCardVersion: false, baseHome })
        : null;

      const preparedBoard = _prepareGoalTaskDagUnlocked({
        projectPath,
        projectName,
        goal: cleanGoal,
        tasks,
        replaceExisting,
        expectedVersion: expectedBoardVersion,
        requestId,
        baseHome,
      });
      if (decoratedCharter.reviewLoop?.enabled) {
        const bTask = tasks.find((t) => t.role === decoratedCharter.reviewLoop.builderRoleId);
        const rTask = tasks.find((t) => t.role === decoratedCharter.reviewLoop.reviewerRoleId);
        if (bTask && rTask) {
          preparedBoard.reviewLoop = {
            enabled: true,
            cycleId: `cycle-${bTask.id}`,
            round: 1,
            maxRounds: decoratedCharter.reviewLoop.maxRounds,
            builderRoleId: decoratedCharter.reviewLoop.builderRoleId,
            reviewerRoleId: decoratedCharter.reviewLoop.reviewerRoleId,
            builderTaskId: bTask.id,
            reviewerTaskId: rTask.id,
            phase: "awaiting_builder",
            releaseGate: "human",
            charterRevision: decoratedCharter.revision,
            revokedDeliverables: [],
            updatedAt: Date.now(),
            history: [],
          };
        }
      } else {
        delete preparedBoard.reviewLoop;
      }

      if (existingBoardBeforePrepare) {
        const roleSet = new Set(decoratedCharter.roles.map((r) => r.id));
        const hasIdenticalActiveCycle = (existingBoardBeforePrepare.tasks || []).some(
          (t) =>
            t &&
            t.status !== "done" &&
            String(t.goal || existingBoardBeforePrepare.goal || "").trim() === cleanGoal &&
            t.role &&
            roleSet.has(t.role)
        );
        if (hasIdenticalActiveCycle) {
          throw new Error(
            "An active task cycle for this exact goal and squad role already exists; pass a distinct requestId or resolve the active tasks first."
          );
        }
      }

      const writtenCharterText = JSON.stringify(charterPayload, null, 2) + "\n";
      const savedBoard = commitTasksAndCharterWithJournal({
        bucketDir,
        tasksFile,
        charterFile,
        nextTaskState: preparedBoard,
        targetCharterText: writtenCharterText,
        charterFirst: true,
      });

      const projectBucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
      const versionedTasks = tasks.map((t) => {
        const persisted = savedBoard.tasks.find((item) => item.id === t.id) || t;
        return { ...persisted, cardVersion: taskCardVersion(savedBoard.goal, persisted, projectBucket) };
      });

      return {
        charter: decoratedCharter,
        tasks: versionedTasks,
        rawBoard: savedBoard,
        board: sharedBoard(savedBoard),
      };
    })
  );
}

// 统一的任务步骤投递闸门：强制校验版本、目标指派模型、前置依赖完成、非无头写入、人工检查点已批准、绑定会话存在与投递预留幂等
async function executeValidatedStepDispatch({
  projectPath = "",
  projectName = "",
  taskId,
  expectedTaskVersion,
  requireTaskVersion = false,
  expectedAssignee = "",
  expectedSessionId,
  expectedUpstreamDigest = "",
  expectedPrompt = "",
  charter = null,
  memoryFile = "",
  extraContext = "",
  baseHome = HOME,
  boardStore = null,
  verifyBoundSession = null,
  sendFn,
} = {}) {
  if (requireTaskVersion && !expectedTaskVersion) {
    return { ok: false, accepted: false, dispatched: false, code: "TASK_VERSION_REQUIRED", error: "Task version is required to verify previewed content." };
  }
  const readBoard = boardStore?.getProjectTaskBoard || getProjectTaskBoard;
  const claimDispatch = boardStore?.claimProjectTaskDispatch || claimProjectTaskDispatch;
  const finishDispatch = boardStore?.finishProjectTaskDispatch || finishProjectTaskDispatch;
  const fullBoard = readBoard({ projectPath, projectName, includeCardVersion: true, baseHome });
  const task = fullBoard.tasks.find((t) => t.id === taskId);
  if (!task) {
    return { ok: false, accepted: false, dispatched: false, error: `Task not found: ${taskId}` };
  }
  if (expectedTaskVersion && task.cardVersion !== expectedTaskVersion) {
    return { ok: false, accepted: false, dispatched: false, code: "TASK_VERSION_CONFLICT", error: "Task card changed. Review the latest task board." };
  }
  if (expectedAssignee && task.assignee !== String(expectedAssignee).trim().toLowerCase()) {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      code: "TASK_ASSIGNEE_CHANGED",
      error: `Task assignee changed from ${expectedAssignee} to ${task.assignee} before dispatch.`,
    };
  }
  if (expectedSessionId !== undefined && String(task.targetSessionId || "") !== String(expectedSessionId || "")) {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      code: "TASK_SESSION_CHANGED",
      error: "Task bound session changed before dispatch.",
    };
  }
  if (task.permission === "workspace-write") {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      error: "Workspace-write steps require human checkpoint approval and sandboxed workflow execution in Nexus.",
    };
  }
  if (task.checkpointRequired && task.status !== "approved") {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      error: "This checkpoint step requires human approval in Nexus before dispatch.",
    };
  }
  const doneSet = new Set(fullBoard.tasks.filter((t) => t.status === "done" && !t.dispatch).map((t) => t.id));
  const unfinishedDeps = (task.dependsOn || []).filter((depId) => !doneSet.has(depId));
  if (unfinishedDeps.length > 0) {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      error: `Task "${task.id}" is blocked by unfinished prerequisite(s): ${unfinishedDeps.join(", ")}`,
    };
  }

  // 仅当契约角色的执行模型与任务当前 assignee 一致时才沿用该角色绑定，避免改派后继承旧模型会话 ID
  const boundRole =
    charter?.roles?.find((r) => task.role && r.id === task.role && r.harness === task.assignee) ||
    charter?.roles?.find((r) => !task.role && r.harness === task.assignee) ||
    null;
  const requiredSessionId = String(task.targetSessionId || boundRole?.sessionId || "").trim();
  if (requiredSessionId && typeof verifyBoundSession === "function") {
    const exists = await Promise.resolve(verifyBoundSession(task.assignee, requiredSessionId));
    if (!exists) {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        error: `Bound conversation ${requiredSessionId} for ${HARNESS_DISPLAY[task.assignee] || task.assignee} could not be verified in this project.`,
      };
    }
  }

  const preDispatchBoardVersion = String(fullBoard.version || "");
  const preDispatchTaskVersion = String(task.cardVersion || "");
  const claim = claimDispatch({
    projectPath,
    projectName,
    taskId: task.id,
    expectedTaskVersion: expectedTaskVersion || task.cardVersion,
    baseHome,
  });
  if (!claim.ok) {
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      unresolved: claim.unresolved || null,
      error: claim.error || "Task cannot be dispatched in its current state.",
    };
  }

  // 直接采用 claim 临界区锁定读取到的最新上游交付结果，杜绝派发前并发改写造成过期摘要注入
  const upstreamResults = Array.isArray(claim.upstreamResults)
    ? claim.upstreamResults
    : (claim.task.dependsOn || [])
        .map((depId) => fullBoard.tasks.find((t) => t.id === depId))
        .filter((t) => t && t.status === "done" && !t.dispatch && t.resultSummary);

  if (expectedUpstreamDigest && computeUpstreamResultsDigest(upstreamResults) !== expectedUpstreamDigest) {
    finishDispatch({
      projectPath,
      projectName,
      taskId: claim.task.id,
      token: claim.token,
      outcome: "not_sent",
      baseHome,
    });
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      code: "UPSTREAM_CHANGED",
      error: "Upstream task deliverables changed before dispatch. Review the latest summary and retry.",
    };
  }

  const promptBoardVersion = String(claim.promptBoardVersion || preDispatchBoardVersion || "");
  const promptTaskVersion = String(claim.promptTaskVersion || preDispatchTaskVersion || "");
  const prompt =
    charter && boundRole
      ? buildRoleSummonsPrompt({
          projectName,
          projectPath,
          charter,
          targetRole: boundRole,
          memoryFile,
          goal: claim.goal,
          task: claim.task,
          reviewLoop: fullBoard.reviewLoop || null,
          promptBoardVersion,
          promptTaskVersion,
          upstreamResults,
          includeRoleTransition: !requiredSessionId || (boundRole.notifiedRevision || 0) < charter.revision,
          extraContext,
        })
      : [
          `Execute Task DAG Node \`${claim.task.id}\` for project **${projectName || path.basename(projectPath)}**:`,
          claim.goal ? `- **Overall Project Goal**: ${claim.goal}` : "",
          `- **Assigned Subtask**: ${claim.task.title}`,
          claim.task.description ? `- **Details**: ${claim.task.description}` : "",
          ...upstreamResults.map(
            (u) => `- **Upstream Completed (${u.title} · ${u.completedBy || u.assignee})**: ${u.resultSummary}`
          ),
          memoryFile ? `- **Shared Project Memory**: \`${memoryFile}\`` : "",
          extraContext ? `- **Additional Context**:\n${extraContext}` : "",
          "",
          `When completed, update task status via \`hub_task_update_status\` (\`taskId: "${claim.task.id}"\`${promptTaskVersion ? `, \`expectedTaskVersion: "${promptTaskVersion}"\`` : ""}, \`status: "done"\`, \`resultSummary\`) or summarize deliverables clearly.`,
        ]
          .filter(Boolean)
          .join("\n");

  if (expectedPrompt && prompt !== expectedPrompt) {
    finishDispatch({
      projectPath,
      projectName,
      taskId: claim.task.id,
      token: claim.token,
      outcome: "not_sent",
      baseHome,
    });
    return {
      ok: false,
      accepted: false,
      dispatched: false,
      code: "PROMPT_CHANGED",
      error: "Step prompt changed during confirmation. Review the latest task content and retry.",
    };
  }

  let outcome = "not_sent";
  let receipt = null;
  let deliveredSid = "";
  let settled = false;
  const settleNow = () => {
    if (settled) return;
    settled = true;
    finishDispatch({
      projectPath,
      projectName,
      taskId: claim.task.id,
      token: claim.token,
      outcome,
      ...(deliveredSid ? { sessionId: deliveredSid } : {}),
      ...(charter?.revision !== undefined ? { charterRevision: charter.revision } : {}),
      baseHome,
    });
    if (outcome === "sent" && boardStore?.finishProjectTaskDispatch && charter && boundRole && deliveredSid) {
      markCharterRolesNotified({
        projectPath,
        projectName,
        revision: charter.revision,
        deliveries: [{ roleId: boundRole.id, harness: claim.task.assignee, sessionId: deliveredSid }],
        baseHome,
      });
    }
  };
  try {
    outcome = "unknown";
    receipt = await sendFn({
      task: claim.task,
      targetRole: boundRole,
      targetSessionId: requiredSessionId,
      prompt,
    });
    const classified = classifyTaskDeliveryReceipt(receipt, requiredSessionId, {
      requireSessionId: Boolean(boundRole || claim.task?.role),
    });
    outcome = classified.outcome;
    deliveredSid = classified.deliveredSid;

    settleNow();

    if (outcome !== "sent") {
      const mismatchMsg = classified.sessionMismatch
        ? `Expected bound conversation ${requiredSessionId} but received ${receipt?.sessionId || "none"}`
        : receipt?.accepted === true && !deliveredSid && !requiredSessionId
          ? "Recipient accepted dispatch without returning a verifiable conversation sessionId."
          : undefined;
      return {
        ...(receipt && typeof receipt === "object" ? receipt : {}),
        ok: false,
        accepted: outcome === "unknown" ? null : false,
        outcome,
        taskId: claim.task.id,
        roleId: boundRole?.id || "",
        targetSessionId: requiredSessionId,
        harness: claim.task.assignee,
        error: mismatchMsg || receipt?.error || `Step delivery not confirmed (${outcome}).`,
      };
    }

    return {
      ...receipt,
      ok: true,
      accepted: true,
      outcome: "sent",
      taskId: claim.task.id,
      roleId: boundRole?.id || "",
      targetSessionId: deliveredSid || requiredSessionId,
      harness: claim.task.assignee,
    };
  } catch (err) {
    return {
      ok: false,
      accepted: outcome === "unknown" ? null : false,
      outcome,
      taskId: claim.task.id,
      roleId: boundRole?.id || "",
      targetSessionId: requiredSessionId,
      harness: claim.task.assignee,
      error: err?.message || String(err),
    };
  } finally {
    settleNow();
  }
}

// 统一计算闭环转向（Builder->Reviewer / Reviewer->Builder）结清后的提示看板版本、内容指纹并原子落盘
function _commitLoopHandoffStateUnlocked({
  projectPath,
  projectName,
  baseHome,
  projectBucket,
  state,
  loop,
  targetTask,
  dispatchToken,
  now,
}) {
  const previewDraft = _serializeTaskState({ ...state, reviewLoop: loop }, { preserveUpdatedAt: now }).next;
  const settledPreview = JSON.parse(JSON.stringify(previewDraft));
  if (dispatchToken) {
    const settledTarget = settledPreview.tasks.find((t) => t.id === targetTask.id);
    if (settledTarget) delete settledTarget.dispatch;
  }
  const promptBoardVersion = taskCardVersion(projectPath, settledPreview, projectBucket);
  if (dispatchToken) {
    targetTask.dispatch.promptBoardVersion = promptBoardVersion;
    targetTask.dispatch.preSendContentDigest = computeBoardContentDigest(settledPreview, projectBucket);
  } else {
    fs.rmSync(path.join(projectBucket.dir, "loop-prompt-version.json"), { force: true });
  }
  const nextBoard = _writeTaskState(
    projectPath,
    projectName,
    { ...state, reviewLoop: loop },
    baseHome,
    { preserveUpdatedAt: now }
  );
  const persistedTarget = nextBoard.tasks.find((t) => t.id === targetTask.id);
  const versionedTarget = {
    ...persistedTarget,
    cardVersion: taskCardVersion(nextBoard.goal, persistedTarget, projectBucket),
  };
  return { promptBoardVersion, nextBoard, versionedTarget };
}

// 在锁内处理 Builder 向 Reviewer 提交交付物的状态推进与投递预留
function _advanceLoopBuilderSubmitUnlocked({
  projectPath,
  projectName,
  baseHome,
  projectBucket,
  state,
  charter,
  policy,
  loop,
  builderRole,
  reviewerRole,
  builderTask,
  reviewerTask,
  latestTaskByRole,
  isApprovedDoneDep,
  cleanSummary,
  artifactId,
  reserveDispatch,
  skipSidSet,
  loopRollback,
  now,
}) {
  const unmetRoleBuilderDeps = (builderRole.dependsOn || []).filter((depRoleId) => {
    const depTask = latestTaskByRole.get(depRoleId);
    return !depTask || !isApprovedDoneDep(depTask.id);
  });
  if ((builderTask.dependsOn || []).some((depId) => !isApprovedDoneDep(depId)) || unmetRoleBuilderDeps.length > 0) {
    return {
      ok: false,
      code: "PREREQUISITES_INCOMPLETE",
      error: "Complete all Builder task prerequisites before submitting deliverables.",
    };
  }
  if (
    (builderTask.permission === "workspace-write" || builderTask.checkpointRequired) &&
    !["approved", "in_progress", "review_gate"].includes(builderTask.status)
  ) {
    return {
      ok: false,
      code: "APPROVAL_REQUIRED",
      error: "Approve this write or checkpoint task in Nexus before executing or submitting deliverables.",
    };
  }
  const unmetIntermediateRoleDeps = (reviewerRole.dependsOn || []).filter((depRoleId) => {
    if (!depRoleId || depRoleId === builderRole.id) return false;
    const depTask = latestTaskByRole.get(depRoleId);
    return !depTask || !isApprovedDoneDep(depTask.id);
  });
  const unmetIntermediateDeps = [
    ...(reviewerTask.dependsOn || []).filter((depId) => depId !== builderTask.id && !isApprovedDoneDep(depId)),
    ...unmetIntermediateRoleDeps,
  ];
  if (unmetIntermediateDeps.length > 0) {
    return {
      ok: false,
      code: "PREREQUISITES_INCOMPLETE",
      error: `Complete intermediate prerequisites (${[...new Set(unmetIntermediateDeps)].join(", ")}) before advancing directly to Reviewer.`,
    };
  }
  if (isBlockingVerdictSummary(cleanSummary)) {
    return {
      ok: false,
      code: "BLOCKING_BUILDER_SUMMARY",
      error: "Cannot submit Builder work to Reviewer while summary indicates unfinished work, test failures, or blockers.",
    };
  }
  if (artifactId !== undefined) builderTask.artifactId = String(artifactId || "");
  builderTask.resultSummary = cleanSummary;
  builderTask.completedBy = builderTask.assignee;
  finalizeTaskApproval(builderTask, { projectPath, projectName, baseHome, bucket: projectBucket, tasks: state.tasks });
  invalidateDependentsOnUpstreamChange(state.tasks, [builderTask.id], projectBucket, now, "upstream_changed");

  reviewerTask.status = "proposed";
  reviewerTask.checkpointRequired = true;
  reviewerTask.assignee = reviewerRole.harness;
  reviewerTask.targetSessionId = reviewerRole.sessionId || "";
  reviewerTask.targetSessionTitle = reviewerRole.sessionTitle || "";
  reviewerTask.resultSummary = "";
  reviewerTask.approvedSubject = "";
  delete reviewerTask.pendingSubject;
  delete reviewerTask.completedBy;
  delete reviewerTask.revocationReason;
  delete reviewerTask.upstreamSubject;
  delete reviewerTask.promptTaskGrant;
  if (loop.round > 1) reviewerTask.reapprovalRequired = true;
  reviewerTask.artifactId = String(builderTask.artifactId || "");
  reviewerTask.updatedAt = now;

  const shouldReserve = Boolean(
    reserveDispatch &&
      reviewerRole.permission !== "workspace-write" &&
      (!reviewerRole.sessionId || !skipSidSet.has(reviewerRole.sessionId))
  );
  const dispatchToken = shouldReserve ? randomUUID() : "";
  if (dispatchToken) {
    reviewerTask.dispatch = {
      token: dispatchToken,
      state: "sending",
      phase: "pending",
      pid: process.pid,
      at: now,
      previousStatus: "proposed",
      harness: reviewerRole.harness,
      sessionId: reviewerRole.sessionId || "",
      boardUpdatedAt: now,
      promptBoardVersion: "",
      loopRollback,
    };
  }

  const nextDeliverySeq = Number(loop.deliverySeq || 0) + 1;
  Object.assign(
    loop,
    applyReviewLoopTransition(loop, "builder_submitted", {
      incrementDeliverySeq: true,
      summary: cleanSummary,
      artifactId: builderTask.artifactId || "",
      now,
      historyEntry: {
        round: loop.round,
        deliverySeq: nextDeliverySeq,
        actor: policy.builderRoleId,
        action: "submitted_for_review",
        summary: cleanSummary,
        ...(builderTask.artifactId ? { artifactId: builderTask.artifactId } : {}),
        at: now,
      },
    })
  );
  delete loop.releasedAt;
  delete loop.circuitBrokenAt;
  delete loop.lastFeedbackUnaccepted;

  const { promptBoardVersion, nextBoard, versionedTarget: versionedReviewer } = _commitLoopHandoffStateUnlocked({
    projectPath,
    projectName,
    baseHome,
    projectBucket,
    state,
    loop,
    targetTask: reviewerTask,
    dispatchToken,
    now,
  });
  const extraContext = [
    `### Automated Review-Fix Loop — Round ${loop.round} of ${loop.maxRounds}`,
    `- **Cycle ID**: \`${loop.cycleId}\` · **Task ID**: \`${versionedReviewer.id}\` · **Board Version**: \`${promptBoardVersion}\``,
    `- **Submitted by Builder (\`${builderRole.title}\`)**: ${cleanSummary}`,
    builderTask.artifactId ? `- **Linked Artifact**: \`${builderTask.artifactId}\`` : "",
    `- **When Audit Completes**: Call \`hub_squad_orchestrate\` with \`operation: "advance_loop"\`, \`fromRole: "${reviewerRole.id}"\`, \`cycleId: "${loop.cycleId}"\`, \`round: ${loop.round}\`, \`taskId: "${versionedReviewer.id}"\`, \`expectedRevision: ${charter.revision}\`, \`expectedBoardVersion: "${promptBoardVersion}"\`, \`verdict: "request_changes" | "approved"\`, \`summary\`, optional \`reportPath\`, and \`dispatchToSideChat: true\`.`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ok: true,
    transition: "builder_to_reviewer",
    cycleId: loop.cycleId,
    round: loop.round,
    maxRounds: loop.maxRounds,
    phase: loop.phase,
    loop,
    charter,
    board: sharedBoard(nextBoard),
    boardVersion: promptBoardVersion,
    nextRole: reviewerRole,
    nextTask: versionedReviewer,
    dispatchToken,
    extraContext,
  };
}

// 在锁内处理 Reviewer 审查结论（通过待人工放行、硬熔断或主动打回返工）与下一轮投递预留
function _advanceLoopReviewerVerdictUnlocked(ctx) {
  const {
    projectPath,
    projectName,
    baseHome,
    projectBucket,
    state,
    charter,
    policy,
    loop,
    reviewerRole,
    builderTask,
    reviewerTask,
    latestTaskByRole,
    isApprovedDoneDep,
    failWithBoard,
    verdict,
    cleanSummary,
    cleanReportPath,
    artifactId,
    expectedBoardVersion,
    expectedTaskVersion,
    now,
  } = ctx;
  const unmetReviewerRoleDeps = (reviewerRole.dependsOn || []).filter((depRoleId) => {
    const depTask = latestTaskByRole.get(depRoleId);
    return !depTask || !isApprovedDoneDep(depTask.id);
  });
  if (
    builderTask.status !== "done" ||
    (reviewerTask.dependsOn || []).some((depId) => !isApprovedDoneDep(depId)) ||
    unmetReviewerRoleDeps.length > 0
  ) {
    return {
      ok: false,
      code: "PREREQUISITES_INCOMPLETE",
      error: "All Reviewer prerequisites (including Builder deliverables) must be completed before recording an audit verdict.",
    };
  }
  const rawVerdict = String(verdict || "").trim().toLowerCase();
  const summaryBlocks = isBlockingVerdictSummary(cleanSummary);
  let resolvedVerdict = "";
  if (rawVerdict === "approved" || rawVerdict === "approve" || rawVerdict === "pass") {
    resolvedVerdict = "approved";
  } else if (
    rawVerdict === "request_changes" ||
    rawVerdict === "changes_requested" ||
    rawVerdict === "reject" ||
    rawVerdict === "rejected" ||
    (!rawVerdict && summaryBlocks)
  ) {
    resolvedVerdict = "request_changes";
  } else {
    return {
      ok: false,
      error: 'Specify explicit verdict="approved" or verdict="request_changes" when advancing Reviewer turn.',
    };
  }
  if (resolvedVerdict === "approved" && summaryBlocks) {
    return {
      ok: false,
      code: "BLOCKING_SUMMARY_CONFLICT",
      error: "Cannot mark review verdict approved while summary contains test failures, blockers, or REQUEST CHANGES.",
    };
  }

  const revokedItems = Array.isArray(loop.revokedDeliverables) ? loop.revokedDeliverables : [];
  if (artifactId !== undefined && String(artifactId || "") !== String(builderTask.artifactId || "")) {
    if (
      loop.round > 1 &&
      revokedItems.some((item) => item?.artifactId && item.artifactId === String(artifactId || ""))
    ) {
      return {
        ok: false,
        code: "STALE_ROUND_VERDICT",
        error: "Review verdict references a superseded prior-round artifact instead of the current round deliverable.",
      };
    }
    return {
      ok: false,
      code: "ARTIFACT_MISMATCH",
      error: "Reviewer artifactId must match the current Builder deliverable under review; attach separate audit files via reportPath.",
    };
  }
  if (Number(loop.deliverySeq || 1) > 1 && !expectedBoardVersion && !expectedTaskVersion) {
    return failWithBoard({
      code: "DELIVERY_VERSION_REQUIRED",
      error:
        "A replacement deliverable was submitted in this cycle; specify expectedBoardVersion or expectedTaskVersion from the latest review summons.",
    });
  }
  if (loop.round > 1) {
    if (
      revokedItems.some(
        (item) =>
          item?.summary &&
          item.summary.length >= 4 &&
          item.summary !== loop.lastBuilderSummary &&
          cleanSummary.includes(item.summary) &&
          (!loop.lastBuilderSummary || !cleanSummary.includes(loop.lastBuilderSummary))
      )
    ) {
      return {
        ok: false,
        code: "STALE_ROUND_VERDICT",
        error: "Review verdict references a superseded prior-round deliverable instead of the current round submission.",
      };
    }
  }

  const stampReviewerGateSnapshot = () => {
    reviewerTask.status = "review_gate";
    reviewerTask.checkpointRequired = true;
    reviewerTask.resultSummary = cleanSummary;
    reviewerTask.approvedSubject = "";
    delete reviewerTask.completedBy;
    delete reviewerTask.revocationReason;
    stampPendingReviewSubject(reviewerTask, null, {
      projectPath,
      projectName,
      baseHome,
      bucket: projectBucket,
      tasks: state.tasks,
    });
    reviewerTask.updatedAt = now;
  };

  reviewerTask.artifactId = String(builderTask.artifactId || reviewerTask.artifactId || "");
  if (resolvedVerdict === "approved") {
    stampReviewerGateSnapshot();

    const approvedLoop = applyReviewLoopTransition(loop, "await_release_gate", {
      summary: cleanSummary,
      reportPath: cleanReportPath,
      now,
      historyEntry: {
        round: loop.round,
        actor: policy.reviewerRoleId,
        verdict: "approved",
        summary: cleanSummary,
        ...(cleanReportPath ? { reportPath: cleanReportPath } : {}),
        at: now,
      },
    });
    fs.rmSync(path.join(projectBucket.dir, "loop-prompt-version.json"), { force: true });

    const nextBoard = _writeTaskState(projectPath, projectName, { ...state, reviewLoop: approvedLoop }, baseHome);
    return {
      ok: true,
      transition: "awaiting_release_gate",
      requiresHumanReleaseSignoff: true,
      cycleId: approvedLoop.cycleId,
      round: approvedLoop.round,
      maxRounds: approvedLoop.maxRounds,
      phase: approvedLoop.phase,
      loop: approvedLoop,
      charter,
      board: sharedBoard(nextBoard),
      boardVersion: taskCardVersion(projectPath, nextBoard, projectBucket),
      nextRole: null,
      nextTask: null,
    };
  }

  if (loop.round >= loop.maxRounds) {
    stampReviewerGateSnapshot();

    const brokenLoop = applyReviewLoopTransition(loop, "circuit_break", {
      summary: cleanSummary,
      reportPath: cleanReportPath,
      now,
      historyEntry: {
        round: loop.round,
        actor: policy.reviewerRoleId,
        verdict: "circuit_broken",
        summary: cleanSummary,
        ...(cleanReportPath ? { reportPath: cleanReportPath } : {}),
        at: now,
      },
    });
    fs.rmSync(path.join(projectBucket.dir, "loop-prompt-version.json"), { force: true });

    const nextBoard = _writeTaskState(projectPath, projectName, { ...state, reviewLoop: brokenLoop }, baseHome);
    return {
      ok: true,
      transition: "circuit_broken",
      circuitBroken: true,
      cycleId: brokenLoop.cycleId,
      round: brokenLoop.round,
      maxRounds: brokenLoop.maxRounds,
      phase: brokenLoop.phase,
      loop: brokenLoop,
      charter,
      board: sharedBoard(nextBoard),
      boardVersion: taskCardVersion(projectPath, nextBoard, projectBucket),
      nextRole: null,
      nextTask: null,
    };
  }

  return _applyReviewerRequestChangesUnlocked(ctx);
}

// 处理 Reviewer 正常打回返工（request_changes）时的轮次递增、下游重置与返工投递预留
function _applyReviewerRequestChangesUnlocked({
  projectPath,
  projectName,
  baseHome,
  projectBucket,
  state,
  charter,
  policy,
  loop,
  builderRole,
  reviewerRole,
  builderTask,
  reviewerTask,
  cleanSummary,
  cleanReportPath,
  reserveDispatch,
  skipSidSet,
  loopRollback,
  now,
}) {
  const reviewedRound = loop.round;
  const nextRound = reviewedRound + 1;
  const prevBuilderSummary = String(builderTask.resultSummary || "").trim();
  const prevBuilderArtifactId = String(builderTask.artifactId || "").trim();
  if (prevBuilderSummary || prevBuilderArtifactId) {
    loop.revokedDeliverables = [
      ...(Array.isArray(loop.revokedDeliverables) ? loop.revokedDeliverables.slice(-15) : []),
      { round: reviewedRound, summary: prevBuilderSummary, artifactId: prevBuilderArtifactId, reason: "request_changes" },
    ];
  }
  const requiresStepApproval = Boolean(builderTask.permission === "workspace-write" || builderRole.checkpointRequired);
  builderTask.status = "proposed";
  builderTask.assignee = builderRole.harness;
  builderTask.targetSessionId = builderRole.sessionId || "";
  builderTask.targetSessionTitle = builderRole.sessionTitle || "";
  builderTask.checkpointRequired = requiresStepApproval;
  builderTask.reapprovalRequired = true;
  builderTask.revocationReason = "request_changes";
  if (prevBuilderSummary) builderTask.revokedSummary = prevBuilderSummary;
  if (prevBuilderArtifactId) builderTask.revokedArtifactId = prevBuilderArtifactId;
  builderTask.resultSummary = "";
  builderTask.approvedSubject = "";
  delete builderTask.pendingSubject;
  delete builderTask.completedBy;
  delete builderTask.upstreamSubject;
  delete builderTask.promptTaskGrant;
  builderTask.updatedAt = now;

  reviewerTask.status = "proposed";
  reviewerTask.checkpointRequired = true;
  reviewerTask.reapprovalRequired = true;
  reviewerTask.revocationReason = "request_changes";
  reviewerTask.resultSummary = "";
  reviewerTask.approvedSubject = "";
  delete reviewerTask.pendingSubject;
  delete reviewerTask.completedBy;
  delete reviewerTask.upstreamSubject;
  delete reviewerTask.promptTaskGrant;
  reviewerTask.updatedAt = now;
  cascadeResetTransitiveDependents(state.tasks, [builderTask.id], now, "request_changes");

  const shouldReserve = Boolean(
    reserveDispatch && !requiresStepApproval && (!builderRole.sessionId || !skipSidSet.has(builderRole.sessionId))
  );
  const dispatchToken = shouldReserve ? randomUUID() : "";
  if (dispatchToken) {
    builderTask.dispatch = {
      token: dispatchToken,
      state: "sending",
      phase: "pending",
      pid: process.pid,
      at: now,
      previousStatus: "proposed",
      harness: builderRole.harness,
      sessionId: builderRole.sessionId || "",
      boardUpdatedAt: now,
      promptBoardVersion: "",
      preSendContentDigest: "",
      loopRollback,
    };
  }

  Object.assign(
    loop,
    applyReviewLoopTransition(loop, "request_changes", {
      nextRound,
      summary: cleanSummary,
      reportPath: cleanReportPath,
      now,
      historyEntry: {
        round: reviewedRound,
        actor: policy.reviewerRoleId,
        verdict: "request_changes",
        summary: cleanSummary,
        ...(cleanReportPath ? { reportPath: cleanReportPath } : {}),
        at: now,
      },
    })
  );
  delete loop.releasedAt;
  delete loop.circuitBrokenAt;
  delete loop.lastFeedbackUnaccepted;

  const { promptBoardVersion, nextBoard, versionedTarget: versionedBuilder } = _commitLoopHandoffStateUnlocked({
    projectPath,
    projectName,
    baseHome,
    projectBucket,
    state,
    loop,
    targetTask: builderTask,
    dispatchToken,
    now,
  });
  const extraContext = [
    `### Automated Review-Fix Rework — Round ${nextRound} of ${loop.maxRounds} (Returned from \`${reviewerRole.title}\`)`,
    `- **Cycle ID**: \`${loop.cycleId}\` · **Task ID**: \`${versionedBuilder.id}\` · **Board Version**: \`${promptBoardVersion}\``,
    `- **Round ${reviewedRound} Verdict**: REQUEST CHANGES`,
    `- **Reviewer Findings**:\n${cleanSummary}`,
    cleanReportPath ? `- **Full Report Path**: \`${cleanReportPath}\`` : "",
    `- **Remaining Auto-Rounds Before Circuit Breaker**: ${loop.maxRounds - nextRound + 1}`,
    `- **When Fixes & Tests Pass**: Call \`hub_squad_orchestrate\` with \`operation: "advance_loop"\`, \`fromRole: "${builderRole.id}"\`, \`cycleId: "${loop.cycleId}"\`, \`round: ${nextRound}\`, \`taskId: "${versionedBuilder.id}"\`, \`expectedRevision: ${charter.revision}\`, \`expectedBoardVersion: "${promptBoardVersion}"\`, \`summary\`, and \`dispatchToSideChat: true\` to automatically dispatch Round ${nextRound} re-review.`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ok: true,
    transition: "reviewer_to_builder",
    cycleId: loop.cycleId,
    round: nextRound,
    maxRounds: loop.maxRounds,
    phase: loop.phase,
    loop,
    charter,
    board: sharedBoard(nextBoard),
    boardVersion: promptBoardVersion,
    nextRole: builderRole,
    nextTask: versionedBuilder,
    requiresStepApproval,
    dispatchToken,
    extraContext,
  };
}

// 在已持有 tasksFile -> charterFile 双锁内校验闭环前置条件并派发到 Builder 或 Reviewer 状态转移函数
function _advanceSquadReviewLoopUnlocked({
  projectPath,
  projectName,
  fromRole,
  verdict,
  cleanSummary,
  cleanReportPath,
  artifactId,
  cycleId,
  round,
  taskId,
  expectedTaskVersion,
  sourceHarness,
  sourceSessionId,
  excludeSessionIds,
  reserveDispatch,
  expectedRevision,
  expectedBoardVersion,
  baseHome,
  projectBucket,
  bucketDir,
  charterFile,
}) {
  recoverPendingSquadCommit(bucketDir);
  const rawCharter = readJsonStore(charterFile, null, {
    forUpdate: true,
    validate: (d) => Boolean(d && typeof d === "object" && Array.isArray(d.roles)),
  });
  if (!rawCharter || rawCharter.cleared || !rawCharter.roles?.length) {
    return { ok: false, error: "No active project squad charter found." };
  }
  const charter = _decorateCharter({ ...rawCharter, roles: validateCharterRoles(rawCharter.roles) });
  if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== charter.revision) {
    return {
      ok: false,
      code: "CHARTER_VERSION_CONFLICT",
      error: "Squad charter changed in another window. Review the latest roles first.",
    };
  }
  const state = _readTaskState(projectPath, projectName, baseHome, true, projectBucket);
  const failWithBoard = (payload) => ({ ok: false, board: sharedBoard(state), ...payload });
  const liveBoardVersion = taskCardVersion(projectPath, state, projectBucket);
  if (expectedBoardVersion && liveBoardVersion !== expectedBoardVersion) {
    const grant = readJsonStore(path.join(projectBucket.dir, "loop-prompt-version.json"), null);
    const matchesAutoBindGrant = Boolean(
      grant &&
        grant.promptBoardVersion === expectedBoardVersion &&
        grant.settledBoardVersion === liveBoardVersion &&
        grant.cycleId === (state.reviewLoop?.cycleId || "") &&
        Number(grant.round) === Number(state.reviewLoop?.round || 0)
    );
    if (!matchesAutoBindGrant) {
      return failWithBoard({
        code: "BOARD_VERSION_CONFLICT",
        error: "Task board changed in another window. Review the latest board first.",
      });
    }
  }

  const existingLoop = state.reviewLoop && typeof state.reviewLoop === "object" ? state.reviewLoop : null;
  if (!charter.reviewLoop?.enabled || existingLoop?.enabled === false) {
    return {
      ok: false,
      code: "REVIEW_LOOP_DISABLED",
      error: "Automated review-fix loop is disabled on this project squad charter.",
    };
  }
  const policy = { ...charter.reviewLoop, maxRounds: existingLoop?.maxRounds || charter.reviewLoop.maxRounds };
  const builderRole = charter.roles.find((r) => r.id === policy.builderRoleId);
  const reviewerRole = charter.roles.find((r) => r.id === policy.reviewerRoleId);
  if (!builderRole || !reviewerRole) {
    return { ok: false, error: "Configured Builder or Reviewer role is missing from the active squad charter." };
  }
  const findLatestRoleTask = (roleId, explicitId = "") => {
    if (explicitId) {
      const exact = state.tasks.find((t) => t.id === explicitId);
      if (exact) return exact;
    }
    for (let i = state.tasks.length - 1; i >= 0; i--) {
      if (state.tasks[i].role === roleId) return state.tasks[i];
    }
    return null;
  };
  const builderTask = findLatestRoleTask(policy.builderRoleId, existingLoop?.builderTaskId || "");
  const reviewerTask = findLatestRoleTask(policy.reviewerRoleId, existingLoop?.reviewerTaskId || "");
  if (!builderTask || !reviewerTask) {
    return { ok: false, error: "Active Builder and Reviewer tasks were not found on the project task board." };
  }
  if (builderTask.dispatch || reviewerTask.dispatch) {
    return {
      ok: false,
      code: "DISPATCH_IN_FLIGHT",
      error: "Resolve pending or uncertain task deliveries before advancing the review-fix loop.",
    };
  }
  const loop = existingLoop
    ? {
        ...existingLoop,
        enabled: true,
        cycleId: existingLoop.cycleId || `cycle-${builderTask.id}`,
        maxRounds: policy.maxRounds,
        builderRoleId: policy.builderRoleId,
        reviewerRoleId: policy.reviewerRoleId,
        builderTaskId: builderTask.id,
        reviewerTaskId: reviewerTask.id,
        releaseGate: "human",
        revokedDeliverables: Array.isArray(existingLoop.revokedDeliverables) ? [...existingLoop.revokedDeliverables] : [],
        history: Array.isArray(existingLoop.history) ? [...existingLoop.history] : [],
      }
    : {
        enabled: true,
        cycleId: `cycle-${builderTask.id}`,
        round: 1,
        maxRounds: policy.maxRounds,
        builderRoleId: policy.builderRoleId,
        reviewerRoleId: policy.reviewerRoleId,
        builderTaskId: builderTask.id,
        reviewerTaskId: reviewerTask.id,
        phase: builderTask.status === "done" ? "awaiting_reviewer" : "awaiting_builder",
        releaseGate: "human",
        revokedDeliverables: [],
        history: [],
      };

  if (loop.phase === "circuit_broken") {
    return {
      ok: false,
      code: "LOOP_CIRCUIT_BROKEN",
      error: `Review-fix loop already reached its ${loop.maxRounds}-round circuit breaker. Review and arbitrate in Nexus before continuing.`,
    };
  }
  if (loop.phase === "released") {
    return {
      ok: false,
      code: "LOOP_ALREADY_RELEASED",
      error: "This review-fix loop has already passed final release sign-off. Summon a new task cycle for new work.",
    };
  }
  if (loop.phase === "awaiting_release_gate") {
    return {
      ok: false,
      code: "AWAITING_RELEASE_GATE",
      error: "Reviewer already approved this round; awaiting final release gate confirmation in Nexus.",
    };
  }

  const normalizedActor = String(fromRole || "").trim().toLowerCase();
  const wantBuilder = normalizedActor
    ? normalizedActor === policy.builderRoleId || normalizedActor === "builder"
    : loop.phase === "awaiting_builder";
  const wantReviewer =
    !wantBuilder &&
    (normalizedActor ? normalizedActor === policy.reviewerRoleId || normalizedActor === "reviewer" : loop.phase === "awaiting_reviewer");
  if (!wantBuilder && !wantReviewer) {
    return {
      ok: false,
      code: "UNKNOWN_LOOP_ROLE",
      error: `Role "${fromRole}" is not part of the active review-fix loop (${policy.builderRoleId} ⇄ ${policy.reviewerRoleId}).`,
    };
  }
  if ((wantBuilder && loop.phase !== "awaiting_builder") || (wantReviewer && loop.phase !== "awaiting_reviewer")) {
    return {
      ok: false,
      code: "INVALID_LOOP_PHASE",
      error: `${wantBuilder ? "Builder cannot submit deliverables" : "Reviewer cannot submit a verdict"} while loop phase is "${loop.phase}".`,
    };
  }

  const actorRole = wantBuilder ? builderRole : reviewerRole;
  const actorTask = wantBuilder ? builderTask : reviewerTask;
  const cleanSourceHarness = String(sourceHarness || "").trim().toLowerCase();
  const cleanSourceSid = String(sourceSessionId || "").trim();
  if (cleanSourceHarness && cleanSourceHarness !== actorRole.harness) {
    return failWithBoard({
      code: "ROLE_HARNESS_MISMATCH",
      error: `Role "${actorRole.id}" is assigned to ${actorRole.harness}, not ${cleanSourceHarness}.`,
    });
  }
  if (cleanSourceSid && actorRole.sessionId && cleanSourceSid !== actorRole.sessionId) {
    return failWithBoard({
      code: "ROLE_SESSION_MISMATCH",
      error: `Role "${actorRole.id}" is bound to session "${actorRole.sessionId}", not "${cleanSourceSid}".`,
    });
  }
  const expectedActorPerm = actorRole.permission === "workspace-write" ? "workspace-write" : "review";
  if (
    actorTask.assignee !== actorRole.harness ||
    actorTask.permission !== expectedActorPerm ||
    (actorRole.sessionId && (actorTask.targetSessionId || "") !== actorRole.sessionId)
  ) {
    return failWithBoard({
      code: "ROLE_TASK_OUT_OF_SYNC",
      error: `Task card "${actorTask.id}" does not match the current "${actorRole.id}" charter binding; re-approve or sync the board first.`,
    });
  }

  const cleanCycleId = String(cycleId || "").trim();
  if (cleanCycleId && cleanCycleId !== loop.cycleId) {
    return { ok: false, code: "STALE_LOOP_CYCLE", error: `Stale loop cycle "${cleanCycleId}" does not match active cycle "${loop.cycleId}".` };
  }
  if (round !== undefined && round !== null && Number(round) !== loop.round) {
    return { ok: false, code: "STALE_LOOP_ROUND", error: `Stale loop round ${round} does not match active round ${loop.round}.` };
  }
  const cleanTaskId = String(taskId || "").trim();
  if (cleanTaskId && cleanTaskId !== actorTask.id) {
    return { ok: false, code: "STALE_TASK_ID", error: `Task "${cleanTaskId}" does not match active ${actorRole.id} task "${actorTask.id}".` };
  }
  if (expectedTaskVersion && taskCardVersion(state.goal, actorTask, projectBucket) !== expectedTaskVersion) {
    return { ok: false, code: "TASK_VERSION_CONFLICT", error: "Active loop task changed in another window. Refresh the task board before submitting." };
  }
  const hasPriorCycles =
    state.tasks.filter((t) => t.role === actorRole.id).length > 1 ||
    (Array.isArray(state.priorCycleIds) && state.priorCycleIds.length > 0);
  if (hasPriorCycles && !cleanCycleId && !cleanTaskId && !expectedTaskVersion && !expectedBoardVersion) {
    return {
      ok: false,
      code: "CYCLE_CONTEXT_REQUIRED",
      error: "Multiple task cycles exist on this project; specify cycleId, taskId, expectedTaskVersion, or expectedBoardVersion.",
    };
  }
  if (
    loop.round > 1 &&
    (cleanCycleId || cleanTaskId || cleanSourceSid) &&
    (round === undefined || round === null) &&
    !expectedBoardVersion &&
    !expectedTaskVersion
  ) {
    return {
      ok: false,
      code: "ROUND_CONTEXT_REQUIRED",
      error: "Round > 1 submissions with task or session correlation require explicit round or expectedBoardVersion.",
    };
  }

  const loopRollback = {
    builderTaskId: builderTask.id,
    prevBuilderTask: JSON.parse(JSON.stringify(builderTask)),
    reviewerTaskId: reviewerTask.id,
    prevReviewerTask: JSON.parse(JSON.stringify(reviewerTask)),
    prevReviewLoop: existingLoop ? JSON.parse(JSON.stringify(existingLoop)) : null,
    submittedBuilderSummary: wantBuilder ? cleanSummary : "",
  };
  const isApprovedDoneDep = (depId) => {
    const dep = state.tasks.find((t) => t.id === depId);
    return Boolean(dep && dep.status === "done" && !dep.dispatch && !isBlockingVerdictSummary(dep.resultSummary));
  };
  const skipSidSet = new Set(
    [cleanSourceSid, ...(Array.isArray(excludeSessionIds) ? excludeSessionIds : [])]
      .map((s) => String(s || "").trim())
      .filter(Boolean)
  );
  const now = Date.now();
  const latestTaskByRole = new Map();
  for (const t of _collectCurrentCycleTasks(state)) {
    if (t?.role && t.id) latestTaskByRole.set(t.role, t);
  }
  const stepCtx = {
    projectPath,
    projectName,
    baseHome,
    projectBucket,
    state,
    charter,
    policy,
    loop,
    builderRole,
    reviewerRole,
    builderTask,
    reviewerTask,
    latestTaskByRole,
    isApprovedDoneDep,
    failWithBoard,
    verdict,
    cleanSummary,
    cleanReportPath,
    artifactId,
    expectedBoardVersion,
    expectedTaskVersion,
    reserveDispatch,
    skipSidSet,
    loopRollback,
    now,
  };
  return wantBuilder ? _advanceLoopBuilderSubmitUnlocked(stepCtx) : _advanceLoopReviewerVerdictUnlocked(stepCtx);
}

// 在跨进程事务锁内推进 Builder ⇄ Reviewer 自动返工闭环（支持自动打回整改、单次投递预留、最大轮次硬熔断与最终人工放行门禁）
function advanceSquadReviewLoop(options = {}) {
  const {
    projectPath = "",
    projectName = "",
    fromRole = "",
    verdict = "",
    summary = "",
    reportPath = "",
    artifactId,
    cycleId = "",
    round,
    taskId = "",
    expectedTaskVersion,
    sourceHarness = "",
    sourceSessionId = "",
    excludeSessionIds = [],
    reserveDispatch = false,
    expectedRevision,
    expectedBoardVersion,
    baseHome = HOME,
  } = options;
  if (!projectPath && !projectName) {
    return { ok: false, error: "projectPath is required to advance the squad review-fix loop." };
  }
  const cleanSummary = String(summary || "").trim();
  if (!cleanSummary) {
    return { ok: false, error: "A non-empty delivery or review summary is required to advance the review-fix loop." };
  }
  const cleanReportPath = String(reportPath || "").trim();
  const projectBucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const { bucketDir, charterFile } = resolveCharterFile(projectPath, projectName, baseHome);
  const { tasksFile } = projectBucket;
  if (!fs.existsSync(charterFile) || !fs.existsSync(tasksFile)) {
    return { ok: false, error: "Configure and summon a project squad before advancing the review-fix loop." };
  }
  return withFileLockSync(tasksFile, () =>
    withFileLockSync(charterFile, () =>
      _advanceSquadReviewLoopUnlocked({
        projectPath,
        projectName,
        fromRole,
        verdict,
        cleanSummary,
        cleanReportPath,
        artifactId,
        cycleId,
        round,
        taskId,
        expectedTaskVersion,
        sourceHarness,
        sourceSessionId,
        excludeSessionIds,
        reserveDispatch,
        expectedRevision,
        expectedBoardVersion,
        baseHome,
        projectBucket,
        bucketDir,
        charterFile,
      })
    )
  );
}

// 复用单一权威任务结清事务释放闭环侧聊投递预留、自动续绑未绑定角色会话，或在未送达/不确定回执时回滚或保留待核对标记
function finalizeSquadReviewLoopDelivery(options = {}) {
  const res = settleProjectTaskDelivery(options);
  if (!res) return null;
  const decoratedCharter =
    res.charter && Array.isArray(res.charter.roles)
      ? _decorateCharter({ ...res.charter, roles: validateCharterRoles(res.charter.roles) })
      : null;
  return {
    board: res.board,
    ...(res.boardVersion ? { boardVersion: res.boardVersion } : {}),
    charter: decoratedCharter,
    ...(res.rolledBack ? { rolledBack: true } : {}),
  };
}

module.exports = {
  VALID_HARNESSES,
  HARNESS_DISPLAY,
  HARNESS_SHORT,
  BUILTIN_SQUAD_FORMATIONS,
  MIN_REVIEW_LOOP_ROUNDS,
  MAX_REVIEW_LOOP_ROUNDS,
  DEFAULT_REVIEW_LOOP_ROUNDS,
  normalizeReviewLoopPolicy,
  resolvePresetsFile,
  resolveCharterFile,
  validateCharterRoles,
  listCollaborationPresets,
  saveCollaborationPreset,
  deleteCollaborationPreset,
  classifyTaskFormation,
  assignIdealHarnessesAndSessions,
  recommendProjectSquad,
  readProjectCharterRevision,
  getProjectCollaborationCharter,
  readConsistentSquadSnapshot,
  saveProjectCollaborationCharter,
  markCharterRolesNotified,
  clearProjectCollaborationCharter,
  instantiateCharterTasks,
  computeUpstreamResultsDigest,
  commitCharterWithTaskDag,
  advanceSquadReviewLoop,
  finalizeSquadReviewLoopDelivery,
  executeValidatedStepDispatch,
  formatCharterMarkdownSection,
  buildRoleSummonsPrompt,
};
