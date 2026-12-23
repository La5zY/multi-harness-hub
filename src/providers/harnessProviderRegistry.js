/**
 * 多 Harness 统一注册表与门面（Facade + Composite 模式）
 * ProviderRegistry facade aggregating storage snapshots, watchers, capabilities, and mutations.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  HOME,
  normalizePath,
  projectNameFromPath,
  isOpenableFolder,
  isStandaloneScratchDir,
  isTooBroadDir,
} = require("../core/workspacePaths");
const { sortSessionsPinnedFirst, createProject } = require("../core/sessionRecords");
const { isExplicitSessionLink } = require("../core/sessionFiles");
const { createBoundedCoalescer, noteNativeFileChange, statToken } = require("../core/fileChangeCache");
const rustBridge = require("../core/rustBridge");
const {
  resolveInspectorCompanionDir,
  resolveInspectorLiveRunPath,
  resolveCompanionPulsePath,
  removeCompanionSessionArtifacts,
  listCompanionSessionOverlays,
} = require("../core/companionTurnsStore");
const {
  resolvePromptQueueStorePath,
  clearSessionPromptQueue,
} = require("../core/promptQueueStore");
const {
  materializeNaturalWorkflow,
  materializeNaturalMemoryMerge,
} = require("../core/naturalWorkflowOrchestrator");
const {
  detectPaperDeepReadIntent,
  verifyDossierMatchesQuery,
  buildPwcNativeChatPrompt,
  buildPapersWithCodeUrl,
  queryPapersWithCodeDossier,
  buildPaperGuidedStudyPrompt,
} = require("../core/papersWithCodeLoop");
const { findGitRoot, resolveMainGitRepoRoot, resolveWorktreePlacementsPath } = require("../core/gitWorkspace");
const {
  applyPathRemaps,
  sessionFilesRemapSig,
} = require("../core/fileTreeSync");
const {
  resolveProjectAliasStorePath,
  buildProjectAliasKeys,
  readProjectAliases,
  writeProjectAlias,
  deleteProjectAlias,
  cascadeProjectRenameToMemory,
  resolveProjectTopologyStorePath,
  readProjectTopology,
  syncProjectFoldersOnDisk,
  registerCustomProject,
  rememberModelProjects,
  unregisterCustomProject,
  hideProjectInTopology,
  assignSessionToProject,
  clearSessionOverride,
  resolveDeletedSessionsStorePath,
  isSessionTombstoned,
  recordDeletedSessionTombstone,
  resolveSessionMetaOverridesPath,
  getSessionMetaOverride,
  writeSessionMetaOverride,
  clearSessionMetaOverride,
  purgeOrcaDomainSession,
  updateOrcaDomainSessionTitle,
} = require("../core/projectMemory");
const { hasProjectPrefix } = require("../core/projectFolderStore");
const { resolveSessionGroupsPath, readSessionGroups, sameGroupMembers } = require("../core/sessionGroups");
const { reviewSessionFileMoves, commitSessionFileMoves } = require("../core/sessionFileMoves");
const { withFileLockSync } = require("../core/fileStore");
const { AntigravityProvider } = require("./antigravityProvider");
const { CodexProvider } = require("./codexProvider");
const { ClaudeProvider } = require("./claudeProvider");

// 在线和离线项目沿用同一套别名优先级。
function latestProjectAlias(aliases, project, baseHome) {
  let latest = null;
  for (const key of buildProjectAliasKeys(project, baseHome)) {
    const candidate = aliases?.[key];
    if (candidate?.name && (!latest || (candidate.updatedAt || 0) > (latest.updatedAt || 0))) latest = candidate;
  }
  return latest;
}

// 以 Project（真实代码目录 / 主 Git 仓库）作为最高层级归并三家厂商项目与隔离 Worktree 分支
// Unify vendor-siloed project buckets & linked Git worktrees into a single top-level Project entity
function unifyProjectsByWorkspace(
  rawProjects = [],
  aliases = {},
  baseHome = HOME,
  explicitProjectRoots = null
) {
  const isCaseInsensitive = process.platform === "darwin" || process.platform === "win32";
  // 生成按当前平台大小写规则标准化后的项目路径唯一索引键
  const normKey = (p) => (isCaseInsensitive ? normalizePath(p).toLowerCase() : normalizePath(p));
  const explicitSet =
    explicitProjectRoots instanceof Set
      ? explicitProjectRoots
      : new Set(Array.isArray(explicitProjectRoots) ? explicitProjectRoots.map(normKey) : []);
  const byKey = new Map();
  const virtualProjects = [];

  // 第一遍先归并所有带真实路径的项目，便于后续无路径同名项目自动吸附
  // Pass 1: group path-backed projects (mapping linked/deleted worktrees back to canonical main repo root, while honoring explicit independent sub-project roots)
  const pathless = [];
  for (const proj of rawProjects) {
    if (!proj) continue;
    if (proj.isVirtual) {
      virtualProjects.push({
        ...proj,
        harnesses: [proj.harness],
        backingProjects: [{ id: proj.id, rawId: proj.rawId, harness: proj.harness, name: proj.name, path: proj.path }],
        sessions: sortSessionsPinnedFirst([...(proj.sessions || [])]),
      });
      continue;
    }

    const rawNorm = proj.harness === "hub" ? normalizePath(proj.path) : applyPathRemaps(proj.path, baseHome);
    const mainRoot = rawNorm
      ? explicitSet.has(normKey(rawNorm))
        ? rawNorm
        : resolveMainGitRepoRoot(rawNorm, baseHome) || rawNorm
      : "";
    if (!mainRoot) {
      pathless.push(proj);
      continue;
    }

    // 独立对话中立挂载目录（如 `~/.multi-harness-hub/Conversations` 或 `~/Documents/Codex`）绝不渲染为顶层 Project，统一降级入独立对话桶
    if (!explicitSet.has(normKey(mainRoot)) && isStandaloneScratchDir(mainRoot, baseHome)) {
      virtualProjects.push({
        ...proj,
        path: "",
        isVirtual: true,
        harnesses: [proj.harness],
        backingProjects: [{ id: proj.id, rawId: proj.rawId, harness: proj.harness, name: proj.name, path: "" }],
        sessions: sortSessionsPinnedFirst(
          (proj.sessions || []).map((s) => ({
            ...s,
            projectId: "",
            projectName: "",
            belongsToRealProject: false,
          }))
        ),
      });
      continue;
    }

    // 系统级宽泛主目录（如 ~/Documents、~/Desktop）不是单一代码仓：
    // 不同模型就算都选了 ~/Documents 当工作目录（比如 Codex 叫 Frontier Info、Antigravity 叫 Documents），
    // 也必须各自独立保留，不能按路径硬捏成同一个项目导致串名。
    const normRootKey = isCaseInsensitive ? mainRoot.toLowerCase() : mainRoot;
    const isBroadContainer = !explicitSet.has(normKey(mainRoot)) && isTooBroadDir(mainRoot, baseHome);
    const key = isBroadContainer
      ? `broad:${proj.harness}:${proj.rawId || normRootKey}`
      : `path:${normRootKey}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: `proj:${key}`,
        mainRoot,
        backing: [],
        sessionMap: new Map(),
        updatedAt: 0,
      });
    }
    const bucket = byKey.get(key);
    bucket.backing.push(proj);
    if ((proj.updatedAt || 0) > bucket.updatedAt) bucket.updatedAt = proj.updatedAt || 0;
    for (const s of proj.sessions || []) {
      const sKey = `${s.harness}:${s.id}`;
      if (!bucket.sessionMap.has(sKey)) bucket.sessionMap.set(sKey, s);
      if ((s.updatedAt || 0) > bucket.updatedAt) bucket.updatedAt = s.updatedAt || 0;
    }
  }

  // 第二遍处理没有本地路径的命名项目：只有当名字不是路径转义串且本地只有一个唯一同名项目时才合并，防止重名误合并
  for (const proj of pathless) {
    const cleanName = String(proj.name || proj.rawId || "").trim();
    const lowName = cleanName.toLowerCase();
    let targetBucket = null;
    if (lowName && !cleanName.startsWith("-")) {
      const matches = [];
      for (const b of byKey.values()) {
        if (!b.mainRoot || isTooBroadDir(b.mainRoot, baseHome)) continue;
        const folderBase = projectNameFromPath(b.mainRoot).toLowerCase();
        if (
          folderBase === lowName ||
          b.backing.some((bp) => String(bp.name || "").trim().toLowerCase() === lowName)
        ) {
          matches.push(b);
        }
      }
      if (matches.length === 1) targetBucket = matches[0];
    }
    if (!targetBucket) {
      const key = `name:${lowName || proj.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          id: `proj:${key}`,
          mainRoot: "",
          backing: [],
          sessionMap: new Map(),
          updatedAt: 0,
        });
      }
      targetBucket = byKey.get(key);
    }
    targetBucket.backing.push(proj);
    if ((proj.updatedAt || 0) > targetBucket.updatedAt) targetBucket.updatedAt = proj.updatedAt || 0;
    for (const s of proj.sessions || []) {
      const sKey = `${s.harness}:${s.id}`;
      if (!targetBucket.sessionMap.has(sKey)) targetBucket.sessionMap.set(sKey, s);
      if ((s.updatedAt || 0) > targetBucket.updatedAt) targetBucket.updatedAt = s.updatedAt || 0;
    }
  }

  const unified = [];
  for (const b of byKey.values()) {
    const sortedBacking = b.backing.slice().sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
    const backingProjects = sortedBacking.map((bp) => ({
      id: bp.id,
      rawId: bp.rawId,
      harness: bp.harness,
      name: bp.name,
      path: bp.path,
    }));
    const primaryBacking =
      backingProjects.find((bp) => bp.harness !== "hub" && !String(bp.rawId || "").startsWith("ws:")) ||
      backingProjects.find((bp) => bp.harness !== "hub") || backingProjects[0] || {};

    const defaultFolderName = projectNameFromPath(b.mainRoot);
    const namedBacking = sortedBacking.filter(
      (bp) => bp.name && bp.name !== projectNameFromPath(bp.path) && !String(bp.rawId || "").startsWith("ws:")
    );
    const customNamed = namedBacking.find((bp) => bp.harness !== "hub") || namedBacking[0];
    // 统一项目别名（`project-aliases.json`）与原生厂商改名双向对齐：若原生端刚在外部改过新名则以较新时间戳为准
    // Harmonize Hub project alias with native vendor custom titles (whichever has newer `updatedAt` wins)
    const aliasHit = latestProjectAlias(aliases, { projectId: b.id, projectPath: b.mainRoot, backingProjects }, baseHome);
    const vendorOverrodeLater =
      customNamed && customNamed.harness !== "hub" &&
      aliasHit &&
      (customNamed.updatedAt || 0) > (aliasHit.updatedAt || 0) + 1000;
    const chosenName =
      (vendorOverrodeLater ? customNamed.name : aliasHit?.name) ||
      (customNamed && customNamed.name) ||
      defaultFolderName ||
      sortedBacking[0]?.name ||
      "Project";

    const sessions = sortSessionsPinnedFirst(
      Array.from(b.sessionMap.values()).map((s) => ({
        ...s,
        projectId: b.id,
        projectName: chosenName,
        projectPath: s.projectPath === b.mainRoot ? b.mainRoot : applyPathRemaps(s.projectPath, baseHome) || b.mainRoot,
      }))
    );

    const VALID_HARNESSES = new Set(["antigravity", "codex", "claude"]);
    const harnessOrder = [];
    for (const s of sessions) {
      if (s.harness && VALID_HARNESSES.has(s.harness) && !harnessOrder.includes(s.harness)) {
        harnessOrder.push(s.harness);
      }
    }
    for (const bp of sortedBacking) {
      if (bp.harness && VALID_HARNESSES.has(bp.harness) && !harnessOrder.includes(bp.harness)) {
        harnessOrder.push(bp.harness);
      }
    }

    // 记录每家模型各自视角下的原生项目名：
    // 全局 All 视图用统一名字方便跨模型交接；切到单家模型视图时展示它自己原本起的项目名。
    const harnessNames = {};
    for (const hid of VALID_HARNESSES) {
      const bp =
        sortedBacking.find((x) => x.harness === hid && !String(x.rawId || "").startsWith("ws:")) ||
        sortedBacking.find((x) => x.harness === hid);
      const rawAlias = bp?.rawId ? aliases?.[`raw:${hid}:${bp.rawId}`] : null;
      if (bp) {
        if (hid === "claude") {
          harnessNames[hid] = chosenName || bp.name;
        } else if (rawAlias?.name && (rawAlias.updatedAt || 0) > (bp.updatedAt || 0) + 1000) {
          harnessNames[hid] = rawAlias.name;
        } else if (bp.name && !String(bp.rawId || "").startsWith("ws:")) {
          harnessNames[hid] = bp.name;
        } else {
          harnessNames[hid] = chosenName;
        }
      } else if (sessions.some((s) => s.harness === hid)) {
        harnessNames[hid] = chosenName;
      }
    }

    unified.push({
      id: b.id,
      rawId: primaryBacking.rawId || b.id,
      harness: harnessOrder[0] || primaryBacking.harness || "antigravity",
      harnesses: harnessOrder,
      harnessNames,
      backingProjects,
      canRename: true,
      canDeleteProject: true,
      name: chosenName,
      path: b.mainRoot,
      canOpenFolder: isOpenableFolder(b.mainRoot),
      isVirtual: false,
      updatedAt: Math.max(b.updatedAt || 0, aliasHit?.updatedAt || 0),
      sessions,
    });
  }

  return [...unified, ...virtualProjects];
}

class ProviderRegistry {
  // 初始化多模型统一注册表，默认装载 Antigravity、Codex 与 Claude Code 三家提供器
  constructor(providers = null, { baseHome = HOME } = {}) {
    this._baseHome = baseHome || HOME;
    const options = { baseHome: this._baseHome };
    const list = providers || [
      new AntigravityProvider(options),
      new CodexProvider(options),
      new ClaudeProvider(options),
    ];
    this._providers = new Map();
    for (const p of list) this.register(p);
  }

  // 注册单个模型提供器实例
  register(provider) {
    this._providers.set(provider.id, provider);
  }

  // 按模型 ID（`antigravity` / `codex` / `claude`）获取对应的提供器实例
  get(harnessId) {
    return this._providers.get(harnessId) || null;
  }

  // 返回已启用的模型提供器数组（若传入过滤列表全不匹配则兜底返回全部）
  list(enabledIds = null) {
    const all = Array.from(this._providers.values());
    if (!Array.isArray(enabledIds) || enabledIds.length === 0) return all;
    const allow = new Set(enabledIds);
    const filtered = all.filter((p) => allow.has(p.id));
    return filtered.length > 0 ? filtered : all;
  }

  // 获取指定模型的友好显示名称（如 `Claude Code`）
  getLabel(harnessId) {
    const p = this.get(harnessId);
    return p ? p.name : harnessId || "Agent";
  }

  // 构建供前端展示的模型目录清单（含各家旗舰模型名与本机安装能力状态）
  getCatalog(vscodeApi = null, enabledIds = null) {
    return this.list(enabledIds).map((p) =>
      p.getCatalogEntry(vscodeApi ? p.detectCapabilities(vscodeApi) : null)
    );
  }

  // 一次性检测三家模型在本机的 VS Code 扩展、CLI 与桌面端就绪情况
  detectAllCapabilities(vscodeApi) {
    const map = {};
    for (const p of this.list()) {
      map[p.id] = p.detectCapabilities(vscodeApi);
    }
    return map;
  }

  // 为第三方开发者自动挑出最顺手的默认工具：优先选本机已装 VS Code 扩展或 CLI 的那一家，不再死板写死某一家
  // Pick the most capable installed harness on this machine (extension > CLI > desktop > first enabled)
  resolveDefaultHarness(vscodeApi = null, enabledIds = null) {
    const providers = this.list(enabledIds);
    if (providers.length === 0) return "antigravity";
    const capsList = providers.map((p) => ({
      id: p.id,
      caps: p.detectCapabilities(vscodeApi),
    }));
    const withExt = capsList.find((x) => x.caps.hasExtension);
    if (withExt) return withExt.id;
    const withCli = capsList.find((x) => x.caps.hasCli);
    if (withCli) return withCli.id;
    const withDesktop = capsList.find((x) => x.caps.hasDesktopApp);
    if (withDesktop) return withDesktop.id;
    return providers[0].id;
  }

  // 仅收集各 provider 的轻量 stat 指纹 + 统一项目别名指纹，用于毫秒级变更探测
  // Combine per-provider micro-fingerprints + unified project alias token for cheap change detection
  computeFingerprint(enabledIds = null) {
    const groupsTok = statToken(resolveSessionGroupsPath(this._baseHome));
    const aliasTok = statToken(resolveProjectAliasStorePath(this._baseHome));
    const topoTok = statToken(resolveProjectTopologyStorePath(this._baseHome));
    const remapTok = sessionFilesRemapSig(this._baseHome);
    const wtTok = statToken(resolveWorktreePlacementsPath(this._baseHome));
    const delTok = statToken(resolveDeletedSessionsStorePath(this._baseHome));
    const metaOvTok = statToken(resolveSessionMetaOverridesPath(this._baseHome));
    const compDirTok = statToken(resolveInspectorCompanionDir(this._baseHome));
    const liveRunTok = statToken(resolveInspectorLiveRunPath(this._baseHome));
    const compPulseTok = statToken(resolveCompanionPulsePath(this._baseHome));
    const queueTok = statToken(resolvePromptQueueStorePath(this._baseHome));
    const liveTick = liveRunTok !== "0" ? `:${Math.floor(Date.now() / 2500)}` : "";
    const foldersTok = (this._folderFingerprintPaths || []).map(statToken).join(",");
    return (
      this.list(enabledIds)
        .map((p) => `${p.id}:${p.computeFingerprint()}`)
        .join("||") +
      `||groups:${groupsTok}||aliases:${aliasTok}||topo:${topoTok}||remaps:${remapTok}||wt:${wtTok}||del:${delTok}||meta:${metaOvTok}||comp:${compDirTok}:${liveRunTok}${liveTick}:${compPulseTok}||queue:${queueTok}||folders:${foldersTok}`
    );
  }

  // 判断两个路径是否存在同一或父子包含关系（macOS/Windows 大小写不敏感）
  // Check whether two normalized paths are identical or nested inside one another
  _isSameOrNestedPath(pathA, pathB) {
    if (!pathA || !pathB) return false;
    const isCI = process.platform === "darwin" || process.platform === "win32";
    const a = (isCI ? normalizePath(pathA).toLowerCase() : normalizePath(pathA)).replace(/[\\/]+$/, "");
    const b = (isCI ? normalizePath(pathB).toLowerCase() : normalizePath(pathB)).replace(/[\\/]+$/, "");
    if (!a || !b) return false;
    return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  }

  // 应用用户自定义独立项目与会话归属重绑（同时支持当会话实际开发的文件全部位于另一独立 Git 仓库时自动分家独立成项）
  // Apply custom independent projects, manual session-to-project overrides, and automatic dominant-Git-repo project separation
  _applyTopologyAndDominantRepos(rawProjects, rawSessions, topo) {
    const clonedProjects = rawProjects.map((p) => ({
      ...p,
      sessions: [...(p.sessions || [])],
    }));

    // 1. 注入用户显式提升/注册的本地独立项目目录
    // 1. Inject user-registered custom independent project folders
    for (const rec of Object.values(topo.customProjects || {})) {
      const resolvedPath = normalizePath(rec?.path);
      if (!resolvedPath || !fs.existsSync(resolvedPath)) continue;
      clonedProjects.push(
        createProject({
          harness: "hub",
          rawId: `hub:${resolvedPath}`,
          name: rec.name || projectNameFromPath(resolvedPath),
          path: resolvedPath,
          updatedAt: Number(rec.updatedAt) || 0,
        })
      );
    }

    // 在重归属拓扑中查找或创建指定磁盘目录对应的实体 Project 容器（Linux 保留文件系统大小写区分）
    const isCI = process.platform === "darwin" || process.platform === "win32";
    const ensurePathBucket = (folderPath, preferredName = "", updatedAt = 0, harness = "hub") => {
      const norm = normalizePath(folderPath);
      const normCmp = isCI ? norm.toLowerCase() : norm;
      let hit = clonedProjects.find((p) => {
        if (p.isVirtual || !p.path) return false;
        const currentPath = p.harness === "hub" ? normalizePath(p.path) : applyPathRemaps(p.path, this._baseHome);
        return (isCI ? currentPath.toLowerCase() : currentPath) === normCmp;
      });
      if (!hit) {
        hit = createProject({
          harness,
          rawId: `ws:${norm}`,
          name: preferredName || projectNameFromPath(norm),
          path: norm,
          updatedAt,
        });
        clonedProjects.push(hit);
      }
      return hit;
    };

    // 查找或创建指定模型用于承载纯独立聊天的虚拟兜底会话桶
    const ensureVirtualBucket = (harness) => {
      let hit = clonedProjects.find((p) => p.isVirtual && p.harness === harness);
      if (!hit) {
        hit = createProject({
          harness,
          rawId: "outside-of-project",
          name: "Global Sessions",
          isVirtual: true,
        });
        clonedProjects.push(hit);
      }
      return hit;
    };

    // 文件列表包含阅读和手工引用。只有不同的编辑路径一致指向另一项目，才有迁移依据。
    // 每次构建快照只解析一次同目录的归属，避免逐文件重读台账。
    const registered = Object.values(topo.customProjects).map(p => p.path).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const owners = new Map();
    const ownerOf = dir => {
      if (!owners.has(dir)) {
        const local = registered.find(root => hasProjectPrefix(dir, root));
        const root = local || (findGitRoot(dir) && resolveMainGitRepoRoot(dir, this._baseHome));
        owners.set(dir, root || "");
      }
      return owners.get(dir);
    };
    const editedProject = session => {
      if (!session.belongsToRealProject || !session.projectPath || !Array.isArray(session.files)) return "";
      const paths = new Set();
      for (const item of session.files) {
        // 移动物料不是在目标目录里开发的证据，不能连同原生对话一起改绑。
        if (item?.kind !== "edited" || item.relocated || item.isDir || !item.path || !path.isAbsolute(item.path)) continue;
        const file = path.normalize(item.path);
        if (hasProjectPrefix(file, session.projectPath)) return "";
        if (!isExplicitSessionLink(item)) paths.add(file);
      }
      if (paths.size < 2) return "";
      // 编辑引用目录下的文件不能改变会话归属。按实际位置核对通过别名关联的资料。
      const links = session.files.filter(item => item?.path && isExplicitSessionLink(item));
      if (links.length) {
        const real = value => {
          try { return fs.realpathSync.native(value); } catch { return path.normalize(value); }
        };
        const references = links.map(item => ({ path: real(item.path), isDir: item.isDir }));
        for (const file of paths) {
          const actual = real(file);
          if (references.some(ref => ref.isDir ? hasProjectPrefix(actual, ref.path) : actual === ref.path)) paths.delete(file);
        }
        if (paths.size < 2) return "";
      }
      let project = "";
      for (const file of paths) {
        const root = ownerOf(path.dirname(file));
        if (!root || (project && project !== root)) return "";
        project = root;
      }
      if (this._isSameOrNestedPath(project, ownerOf(session.projectPath) || session.projectPath)) return "";
      const key = isCI ? project.toLowerCase() : project;
      if (topo.hiddenProjects.includes(key) || topo.hiddenProjects.includes("proj:path:" + key)) return "";
      return project;
    };

    // 1b. 为已存在的真实非虚拟项目建立目录与会话标题索引，使续接/并行信封会话或实际修改了该项目源码的 CLI/虚拟桶会话自动归入对应项目
    // 1b. Index existing real projects so continuation/parallel envelope sessions or virtual-bucket sessions with real repo edits auto-adopt into their owning project
    const existingRealProjects = clonedProjects.filter(
      (p) => !p.isVirtual && p.path && !isTooBroadDir(p.path, this._baseHome) && isOpenableFolder(p.path)
    );
    const adoptVirtualIntoExistingProject = (session) => {
      if (!existingRealProjects.length) return null;
      // (a0) 在具体已注册项目目录内启动的 CLI 会话（`default-cli-project` 且 `workspace_uris` 指向该已注册项目目录）自动归入该项目
      if (session._isCliWorkspaceScoped && session.projectPath) {
        const byCliWs = existingRealProjects.find((p) => this._isSameOrNestedPath(session.projectPath, p.path));
        if (byCliWs) return byCliWs;
      }
      // (a) 带有明确跨会话续接/并行信封（`<prior_conversation_context>` / `# Conversation Context (...)`）的会话优先按目录或母会话标题归入既有项目
      if (session.continuedFrom) {
        if (session.projectPath) {
          const byPath = existingRealProjects.find((p) => this._isSameOrNestedPath(session.projectPath, p.path));
          if (byPath) return byPath;
        }
        const originLower = String(session.continuedFrom).toLowerCase();
        const byOriginTitle = existingRealProjects.find((p) =>
          (p.sessions || []).some((ps) => {
            const t = String(ps?.title || "").trim().toLowerCase();
            return t && (t === originLower || t.startsWith(originLower));
          })
        );
        if (byOriginTitle) return byOriginTitle;
      }
      // (b) 虚拟桶会话虽无 project_id（如 CLI `default-cli-project`），但真实编辑过某个已注册项目的非外链源码文件（>= 1 个 edited 文件）时，自动归入该项目
      if (Array.isArray(session.files) && session.files.length > 0) {
        const editedFiles = session.files.filter(
          (it) =>
            it?.kind === "edited" &&
            !it.relocated &&
            !it.isDir &&
            it.path &&
            path.isAbsolute(it.path) &&
            !isExplicitSessionLink(it)
        );
        if (editedFiles.length > 0) {
          let matchedProj = null;
          for (const ef of editedFiles) {
            const hit = existingRealProjects.find((p) => hasProjectPrefix(path.normalize(ef.path), p.path));
            if (!hit || (matchedProj && matchedProj.path !== hit.path)) {
              matchedProj = null;
              break;
            }
            matchedProj = hit;
          }
          if (matchedProj) return matchedProj;
        }
      }
      return null;
    };

    // 2. 检查每条会话的显式归属覆盖（sessionOverrides）与主开发 Git 仓库自动抽离
    // 2. Re-home sessions based on explicit user overrides or disjoint dominant edited Git repository
    const rehomedByKey = new Map();
    for (const proj of clonedProjects) {
      const kept = [];
      for (const s of proj.sessions) {
        const sKey = `${s.harness}:${s.id}`;
        const ov = topo.sessionOverrides?.[sKey];
        if (ov) {
          if (ov.standalone || !ov.projectPath) {
            const vBucket = ensureVirtualBucket(s.harness);
            const nextSess = {
              ...s,
              projectId: "",
              projectName: "",
              belongsToRealProject: false,
            };
            rehomedByKey.set(sKey, { session: nextSess, targetBucket: vBucket });
            continue;
          }
          const ovKey = isCI ? ov.projectPath.toLowerCase() : ov.projectPath;
          const ovPath = topo.customProjects[ovKey]?.path || applyPathRemaps(ov.projectPath, this._baseHome);
          if (ovPath && fs.existsSync(ovPath)) {
            const bucket = ensurePathBucket(ovPath, ov.projectName, s.updatedAt, s.harness);
            const nextSess = {
              ...s,
              projectPath: ovPath,
              projectName: ov.projectName || bucket.name,
              belongsToRealProject: true,
            };
            rehomedByKey.set(sKey, { session: nextSess, targetBucket: bucket });
            continue;
          }
          // 用户明确绑定了某个路径但该磁盘/外置盘当前未挂载时，保持原样，不自动改绑到其他仓库
          kept.push(s);
          continue;
        }

        if (proj.isVirtual) {
          const adoptedBucket = adoptVirtualIntoExistingProject(s);
          if (adoptedBucket) {
            const nextSess = {
              ...s,
              projectPath: adoptedBucket.path,
              projectName: adoptedBucket.name,
              belongsToRealProject: true,
            };
            rehomedByKey.set(sKey, { session: nextSess, targetBucket: adoptedBucket });
            continue;
          }
        }

        const domRepo = !proj.isVirtual && editedProject(s);
        if (domRepo && !isTooBroadDir(domRepo, this._baseHome) &&
            !/\/(?:\.claude|\.codex|\.gemini|\.multi-harness-hub)(?:\/|$)/i.test(domRepo.replace(/\\/g, "/")) &&
            isOpenableFolder(domRepo)) {
          const bucket = ensurePathBucket(domRepo, projectNameFromPath(domRepo), s.updatedAt, s.harness);
          const nextSess = { ...s, projectPath: domRepo, projectName: bucket.name, belongsToRealProject: true };
          rehomedByKey.set(sKey, { session: nextSess, targetBucket: bucket });
          continue;
        }
        kept.push(s);
      }
      proj.sessions = kept;
    }

    for (const { session, targetBucket } of rehomedByKey.values()) {
      if (!targetBucket.sessions.some((x) => x.harness === session.harness && x.id === session.id)) {
        targetBucket.sessions.push(session);
        if ((session.updatedAt || 0) > (targetBucket.updatedAt || 0)) {
          targetBucket.updatedAt = session.updatedAt || 0;
        }
      }
    }

    const updatedSessions = rawSessions.map((s) => {
      const hit = rehomedByKey.get(`${s.harness}:${s.id}`);
      return hit ? hit.session : s;
    });

    return { projects: clonedProjects, sessions: updatedSessions };
  }

  // 聚合全部已启用 provider 的项目与对话，并以 Project 为最高层级打通三家工具壁垒
  // Aggregate across enabled providers and unify projects at the workspace level across all harnesses
  loadAll(opts = {}) {
    const activeProviders = this.list(opts.enabledHarnesses);
    const rawProjects = [];
    const rawSessions = [];
    const counts = { all: 0 };
    const projectCounts = { all: 0 };

    const enrichAndFilterSession = (s) => {
      if (!s || !s.id || !s.harness) return null;
      if (isSessionTombstoned({ harness: s.harness, sessionId: s.id, baseHome: this._baseHome })) {
        return null;
      }
      const ov = getSessionMetaOverride({ harness: s.harness, sessionId: s.id, baseHome: this._baseHome });
      if (!ov) return s;
      if (ov.archived === true && (Number(s.updatedAt) || 0) <= (Number(ov.updatedAt) || 0) + 1000) {
        return null;
      }
      return {
        ...s,
        ...(typeof ov.title === "string" && ov.title.trim() ? { title: ov.title.trim() } : {}),
        ...(typeof ov.pinned === "boolean" ? { pinned: ov.pinned } : {}),
      };
    };

    for (const p of activeProviders) {
      const snap = p.getSnapshot(opts);
      const filteredSessions = (snap.sessions || []).map(enrichAndFilterSession).filter(Boolean);
      counts[p.id] = filteredSessions.length;
      rawSessions.push(...filteredSessions);
      for (const proj of snap.projects) {
        const projSessions = Array.isArray(proj.sessions)
          ? proj.sessions.map(enrichAndFilterSession).filter(Boolean)
          : [];
        // 旧适配器用 ws: 表示工作目录。有对话时保留它们，仍要等用户登记才成为项目。
        const workspaceOnly = proj.isWorkspaceOnly || String(proj.rawId).startsWith("ws:");
        if (workspaceOnly && !projSessions.length) continue;
        rawProjects.push({
          ...proj,
          sessions: projSessions,
          ...(workspaceOnly ? { isWorkspaceOnly: true } : {}),
        });
      }
    }

    rememberModelProjects(rawProjects, this._baseHome);
    const topo = syncProjectFoldersOnDisk(this._baseHome, rawProjects);
    const projectWatchPaths = [...Object.values(topo.customProjects).map(r => r.path), ...topo.unavailableProjectPaths];
    this._folderFingerprintPaths = [...new Set(projectWatchPaths.flatMap(p => [p, path.dirname(p)]))];
    const hiddenSet = new Set(topo.hiddenProjects || []);
    const isCI = process.platform === "darwin" || process.platform === "win32";
    const pathKey = folder => isCI ? normalizePath(folder).toLowerCase() : normalizePath(folder);
    const unavailable = new Set(topo.unavailableProjectPaths.map(pathKey));
    const explicitRoots = new Set(Object.values(topo.customProjects || {}).map(r => pathKey(r?.path)).filter(Boolean));
    // 单独保留原生会话的 cwd 供续聊，目录本身不会创建项目，也不向上寻找同名项目。
    const availableProjects = rawProjects.map(p => {
      if (p.isVirtual) return p;
      const key = pathKey(applyPathRemaps(p.path, this._baseHome));
      if (unavailable.has(key) || (p.isWorkspaceOnly && !explicitRoots.has(key))) {
        return { ...p, isVirtual: true, path: "" };
      }
      return p;
    });
    const rehomed = this._applyTopologyAndDominantRepos(availableProjects, rawSessions, topo);

    const aliases = readProjectAliases(this._baseHome);
    // 失联目录仅供侧栏提示，不能参与项目合并、会话分配或目录操作。
    const unavailableProjects = [];
    for (const rec of topo.unavailableProjects) {
      const key = pathKey(rec.path);
      const projectId = `proj:path:${key}`;
      if (!key || hiddenSet.has(projectId) || hiddenSet.has(key)) continue;
      const alias = latestProjectAlias(aliases, {
        projectId, projectPath: rec.path, backingProjects: [{ harness: "hub", rawId: `hub:${rec.path}` }],
      }, this._baseHome);
      unavailableProjects.push({ path: rec.path, name: alias?.name || rec.name || projectNameFromPath(rec.path) });
    }
    const allProjects = unifyProjectsByWorkspace(
      rehomed.projects,
      aliases,
      this._baseHome,
      explicitRoots
    ).filter(
      (p) => {
        if (hiddenSet.has(p.id) || (p.path && unavailable.has(pathKey(p.path)))) return false;
        // 过滤无本地目录且无任何对话的空壳占位项目（如 default-cli-project -> CLI Project）
        // Filter out empty pathless placeholder buckets (e.g. empty `CLI Project` with 0 sessions and no folder)
        if (!p.isVirtual && !p.path && (!p.sessions || p.sessions.length === 0)) return false;
        return true;
      }
    );
    // 拓扑文件只保存明确的父目录关系。由宿主校验后投影为统一项目 ID，供侧栏和 MCP 共用。
    const owners = new Map(allProjects.filter(p => !p.isVirtual && p.path).map(p => [pathKey(p.path), p]));
    for (const project of allProjects) {
      if (project.isVirtual || !project.path) continue;
      const key = pathKey(project.path);
      const parentPath = topo.customProjects[key]?.parentProjectPath;
      const parent = parentPath && owners.get(pathKey(parentPath));
      if (!parent || parent.id === project.id || !key.startsWith(pathKey(parent.path) + path.sep)) continue;
      project.parentProjectId = parent.id;
      project.parentProjectPath = parent.path;
    }
    allProjects.sort((a, b) => {
      if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
      const aHas = a.sessions.length > 0 ? 1 : 0;
      const bHas = b.sessions.length > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    // 叠加 Orca 端实时伴随轮次与活跃运行态（确保即使会话在 VS Code 被 flock 锁定时，Orca 侧发出的新消息也能在 <150ms 内实时更新 VS Code 左栏时间戳、呼吸灯与摘要）
    const companionOverlays = listCompanionSessionOverlays(this._baseHome);
    const applyCompanionOverlay = (s) => {
      if (!s || !s.harness || !s.id || companionOverlays.size === 0) return s;
      const ov = companionOverlays.get(`${s.harness}:${s.id}`);
      if (!ov) return s;
      const newerComp = ov.updatedAtMs > (s.updatedAt || 0);
      return {
        ...s,
        updatedAt: Math.max(s.updatedAt || 0, ov.updatedAtMs || 0),
        ...(ov.isRunning ? { activityState: "running" } : {}),
        ...(newerComp && ov.summary ? { summary: ov.summary } : {}),
        ...(ov.hasCompanionTurns ? { hasCompanionTurns: true } : {}),
      };
    };

    for (const p of allProjects) {
      if (Array.isArray(p.sessions) && companionOverlays.size > 0) {
        let maxProjTs = p.updatedAt || 0;
        p.sessions = sortSessionsPinnedFirst(
          p.sessions.map((s) => {
            const nextS = applyCompanionOverlay(s);
            if ((nextS.updatedAt || 0) > maxProjTs) maxProjTs = nextS.updatedAt || 0;
            return nextS;
          })
        );
        p.updatedAt = maxProjTs;
      }
    }

    // 同步会话上的统一 projectId 与 projectName
    // Align top-level session list with unified project IDs & names
    const projMetaBySession = new Map();
    for (const p of allProjects) {
      if (p.isVirtual) continue;
      for (const s of p.sessions) {
        projMetaBySession.set(`${s.harness}:${s.id}`, { projectId: p.id, projectName: p.name, projectPath: s.projectPath });
      }
    }
    const allSessions = sortSessionsPinnedFirst(
      rehomed.sessions.map((rawS) => {
        const s = applyCompanionOverlay(rawS);
        const hit = projMetaBySession.get(`${s.harness}:${s.id}`);
        return hit
          ? { ...s, ...hit, belongsToRealProject: true }
          : { ...s, projectId: "", projectName: "", belongsToRealProject: false };
      })
    );

    const standaloneSessions = sortSessionsPinnedFirst(
      allSessions.filter((s) => !s.belongsToRealProject)
    );

    counts.all = allSessions.length;
    projectCounts.all = allProjects.filter((p) => !p.isVirtual).length;
    for (const p of activeProviders) projectCounts[p.id] = projectCounts.all;

    // 真实用户主目录下按文件系统脉冲触发一次 Rust 权威跨库对齐（N-API 可用时进程内同步完成；Apple 签名 Electron 宿主内自动走共享 `mhh-core.sock` Unix Socket）
    if (this._baseHome === HOME && !process.env.NODE_TEST_CONTEXT) {
      const realProjs = allProjects.filter((p) => !p.isVirtual && p.path);
      const buildReconPayload = (subPrefixes) => ({
        baseHome: this._baseHome,
        healAgySummaries: true,
        subagentPrefixes: subPrefixes,
        projects: realProjs.map((p) => ({ path: p.path, name: p.name })),
        sessions: realProjs.flatMap((p) =>
          (p.sessions || []).map((s) => ({
            id: s.id,
            harness: s.harness,
            title: s.title,
            projectPath: p.path || s.projectPath || "",
          }))
        ),
        standaloneSessions: standaloneSessions.map((s) => ({
          id: s.id,
          harness: s.harness,
          title: s.title,
        })),
      });
      if (rustBridge.isNativeRustLoaded()) {
        setImmediate(() => {
          try {
            const pulse = rustBridge.ecosystemFsPulse(this._baseHome);
            if (pulse && this._lastReconciledPulse !== pulse) {
              this._lastReconciledPulse = pulse;
              const subPrefixes = rustBridge.collectSubagentPrefixes(this._baseHome) || [];
              rustBridge.reconcileEcosystemDatabases(buildReconPayload(subPrefixes));
            }
          } catch {}
        });
      } else {
        void (async () => {
          try {
            const pulse = await rustBridge.ecosystemFsPulseAsync(this._baseHome);
            if (pulse && this._lastReconciledPulse !== pulse) {
              this._lastReconciledPulse = pulse;
              const subPrefixes = (await rustBridge.collectSubagentPrefixesAsync(this._baseHome)) || [];
              await rustBridge.reconcileEcosystemDatabasesAsync(buildReconPayload(subPrefixes));
            }
          } catch {}
        })();
      }
    }

    return {
      projects: allProjects,
      unavailableProjects,
      projectWatchPaths,
      sessions: allSessions,
      standaloneSessions,
      counts,
      projectCounts,
      refreshedAt: Date.now(),
    };
  }

  // 清空所有模型提供器的内存快照缓存，强制下次读取重新扫描磁盘
  invalidateAll() {
    for (const p of this._providers.values()) p.invalidateCache();
  }

  // 探测指定模型当前在右侧 Side Chat 面板中正在打开/聚焦的会话 ID 与焦点时间戳
  // Detect which session is currently focused/open in the right Side Chat for `harnessId`
  detectFocusedSession(harnessId, options = {}) {
    const p = this.get(harnessId);
    if (!p || typeof p.detectFocusedSession !== "function") {
      return { sessionId: "", focusedAt: 0 };
    }
    return p.detectFocusedSession({ ...options, baseHome: this._baseHome });
  }

  // 执行临时零污染 `/side` 旁路问答（仅在未显式锁死目标模型或显式允许 `allowFallback: true` 时跨模型回退，杜绝未经确认将代码上下文外发其他厂商）
  // Execute an ephemeral `/side` side question without persisting to main chat logs or silently leaking explicit vendor targets
  async runEphemeralSideQuestion(harnessId, vscodeApi, options = {}) {
    const isAuto = !harnessId || harnessId === "auto";
    const allowFallback = isAuto || options.allowFallback === true;
    const primary = isAuto ? "codex" : harnessId;
    const order = allowFallback
      ? [primary, ...Array.from(this._providers.keys()).filter((k) => k !== primary)].filter(Boolean)
      : [primary].filter(Boolean);

    let firstErr = "";
    for (const hid of order) {
      const p = this.get(hid);
      if (!p || typeof p.runEphemeralSideQuestion !== "function") continue;
      const res = await p.runEphemeralSideQuestion(vscodeApi, {
        ...options,
        baseHome: this._baseHome,
      });
      if (res?.ok) {
        return {
          ...res,
          answeredByHarness: hid,
          answeredByLabel: p.name,
          fellBack: !isAuto && hid !== primary,
        };
      }
      if (!firstErr && res?.error) firstErr = res.error;
    }
    return { ok: false, error: firstErr || "No local ephemeral CLI available for /side query" };
  }

  // 释放所有模型提供器持有的后台定时器与子进程资源
  dispose() {
    for (const p of this._providers.values()) {
      try {
        p.dispose();
      } catch {}
    }
  }

  // 为各家本地存储目录挂载文件变更监听（60ms 防抖合并，最长 180ms 必刷新一次；单家变动只刷新该家缓存）
  createWatchers(onChange, { debounceMs = 60, maxWaitMs = 180 } = {}) {
    const watchers = [];
    const coalescers = [];
    // 安全注册单个磁盘监听器并在出错时自动关闭句柄，防止异常外泄
    const registerWatcher = (w) => {
      if (!w) return;
      w.on("error", () => {
        try {
          w.close();
        } catch {}
      });
      watchers.push(w);
    };

    for (const provider of this._providers.values()) {
      const coalescer = createBoundedCoalescer(
        () => {
          provider.invalidateCache();
          onChange(provider.id);
        },
        { debounceMs, maxWaitMs }
      );
      coalescers.push(coalescer);

      for (const target of provider.getWatchTargets()) {
        if (!target.dir || !fs.existsSync(target.dir)) continue;
        // 按目标文件匹配规则过滤磁盘变动事件，命中时使对应 Provider 缓存失效并触发防抖刷新
        const handleEvent = (_ev, filename, directory = target.dir) => {
          if (!filename || !target.match || target.match(String(filename))) {
            noteNativeFileChange(filename ? path.join(directory, String(filename)) : "");
            coalescer.trigger(provider.id);
          }
        };

        if (target.recursive) {
          let ok = false;
          try {
            registerWatcher(fs.watch(target.dir, { persistent: false, recursive: true }, handleEvent));
            ok = true;
          } catch {}
          if (!ok) {
            try {
              for (const ent of fs.readdirSync(target.dir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue;
                registerWatcher(
                  fs.watch(path.join(target.dir, ent.name), { persistent: false },
                    (event, filename) => handleEvent(event, filename, path.join(target.dir, ent.name)))
                );
              }
            } catch {}
          }
        } else {
          try {
            registerWatcher(fs.watch(target.dir, { persistent: false }, handleEvent));
          } catch {}
        }
      }
    }

    const hubConfigDir = path.dirname(resolveProjectAliasStorePath(this._baseHome));
    if (fs.existsSync(hubConfigDir)) {
      const hubCoalescer = createBoundedCoalescer(() => onChange("hub"), { debounceMs, maxWaitMs });
      coalescers.push(hubCoalescer);
      try {
        registerWatcher(
          fs.watch(hubConfigDir, { persistent: false }, (_ev, fn) => {
            if (!fn || fn.endsWith(".json") || fn.endsWith(".md") || fn === "orca-inspector-turns") {
              hubCoalescer.trigger("hub");
            }
          })
        );
      } catch {}
      const companionDir = resolveInspectorCompanionDir(this._baseHome);
      try {
        fs.mkdirSync(companionDir, { recursive: true, mode: 0o700 });
        registerWatcher(
          fs.watch(companionDir, { persistent: false }, (_ev, fn) => {
            if (!fn || fn.endsWith(".jsonl")) hubCoalescer.trigger("hub");
          })
        );
      } catch {}
    }

    return {
      // 取消所有防抖合并计时器并关闭磁盘文件监听器，防止窗口关闭后句柄泄漏
      dispose() {
        for (const c of coalescers) c.cancel();
        for (const w of watchers) {
          try {
            w.close();
          } catch {}
        }
      },
    };
  }

  /* ---- 路由启动与写操作到对应 provider / Route launch & mutations ---- */

  // 启动或聚焦指定模型的聊天面板/终端（支持打开历史会话或新建会话）
  async launch(harnessId, vscodeApi, bridge, options = {}) {
    const p = this.get(harnessId);
    if (!p) return { ok: false, error: `Unknown harness: ${harnessId}` };
    return this._routeSession(p, "launch", vscodeApi, bridge, options);
  }

  // 向指定模型发送提示词（支持复用持久会话 ID 或自动创建新对话；自动在单会话内识别自然语言多智能体分工、跨模型记忆合并与 Papers with Code 论文精读）
  async sendPrompt(harnessId, vscodeApi, bridge, options = {}) {
    const p = this.get(harnessId);
    if (!p) return { ok: false, error: `Unknown harness: ${harnessId}` };
    let effectiveOptions = options;
    const rawPrompt = String(options.prompt || "");
    if (!options.skipNaturalWorkflow && rawPrompt) {
      if (options.projectPath) {
        try {
          materializeNaturalWorkflow({
            prompt: rawPrompt,
            currentHarness: harnessId,
            currentSessionId: String(options.sessionId || ""),
            projectPath: String(options.projectPath || ""),
            projectName: String(options.projectName || ""),
            baseHome: this._baseHome,
          });
        } catch {}
      }
      try {
        const snap = this.loadAll({ maxSessionsPerHarness: 36 });
        const memMerge = materializeNaturalMemoryMerge({
          prompt: rawPrompt,
          currentHarness: harnessId,
          currentSessionId: String(options.sessionId || ""),
          projectPath: String(options.projectPath || ""),
          projectName: String(options.projectName || ""),
          sessions: snap?.sessions || [],
          baseHome: this._baseHome,
        });
        if (memMerge?.matched && memMerge.injectedContextBlock) {
          effectiveOptions = {
            ...effectiveOptions,
            prompt: `${memMerge.injectedContextBlock}\n\n${effectiveOptions.prompt}`,
          };
        }
      } catch {}
      if (!/Papers with Code/i.test(rawPrompt)) {
        try {
          const attList = Array.isArray(options.attachments)
            ? options.attachments
            : Array.isArray(options.filePaths)
              ? options.filePaths
              : [];
          const paperIntent = detectPaperDeepReadIntent({
            text: rawPrompt,
            attachments: attList,
          });
          if (paperIntent.matched && (paperIntent.query || paperIntent.hasPaperAttachment)) {
            const dossier = paperIntent.query
              ? await queryPapersWithCodeDossier({
                  query: paperIntent.query,
                  title: paperIntent.query,
                  sourceUrl: paperIntent.academicUrl || "",
                }).catch(() => null)
              : null;
            const verified =
              paperIntent.hasPaperAttachment ||
              Boolean(paperIntent.arxivId || paperIntent.academicUrl) ||
              verifyDossierMatchesQuery(dossier, paperIntent.query, paperIntent);
            if (verified) {
              const preferZh = /[\u4e00-\u9fff]/.test(rawPrompt);
              const effTitle = String(dossier?.officialTitle || paperIntent.query || "Paper").trim();
              const resolvedArxiv = String(dossier?.arxivId || paperIntent.arxivId || "").trim();
              const pwcChatPrompt = buildPwcNativeChatPrompt({
                title: effTitle,
                query: paperIntent.query,
                arxivId: resolvedArxiv,
                sourceUrl: paperIntent.academicUrl || "",
                githubRepo: dossier?.githubRepo || "",
                userPrompt: rawPrompt,
                preferZh,
                hasAttachments: paperIntent.hasPaperAttachment,
              });
              const pwcChatUrl = buildPapersWithCodeUrl({
                query: paperIntent.query,
                title: effTitle,
                arxivId: resolvedArxiv,
                mode: "chat",
                pwcChatPrompt,
              });
              if (bridge && typeof bridge.openPapersWithCodeInCenter === "function") {
                void bridge.openPapersWithCodeInCenter(pwcChatUrl, { preserveFocus: true, beside: true }).catch(() => {});
              }
              if (dossier && (dossier.abstract || dossier.arxivId || dossier.githubRepo) && paperIntent.strongIntent) {
                effectiveOptions = {
                  ...effectiveOptions,
                  prompt: buildPaperGuidedStudyPrompt({
                    title: effTitle,
                    query: paperIntent.query,
                    userPrompt: rawPrompt,
                    sourceUrl: paperIntent.academicUrl || "",
                    attachmentPaths: paperIntent.attachmentPaths,
                    dossier,
                    preferZh,
                  }),
                };
              }
            }
          }
        } catch {}
      }
    }
    return this._routeSession(p, "sendPrompt", vscodeApi, bridge, effectiveOptions);
  }

  // 先检查既有会话的原生目录，再决定通过侧聊或终端恢复。失败不能回退到其他目录发送。
  async _routeSession(provider, action, vscodeApi, bridge, options) {
    if (provider.sessionFolders && options.sessionId && !options.isNew) {
      const result = await provider.sessionFolders.sync(vscodeApi, options.sessionId);
      if (result && !result.ok) return { ok: false, accepted: false, error: result.error };
      if (options.canRestore && !options.canRestore()) return { ok: false, accepted: false, error: "Selection changed" };
      if (options.projectPath && result?.folder) {
        const moved = applyPathRemaps(options.projectPath, this._baseHome);
        if (moved === result.folder && moved !== options.projectPath) options = { ...options, projectPath: moved };
      }
    }
    return provider[action](vscodeApi, bridge, options);
  }

  // 清洗新标题并转发给对应模型提供器执行会话重命名（原生会话优先写原生存储并清理陈旧覆盖，避免遮蔽后续 CLI `/rename`）
  // Sanitize new title, persist to native provider first for native sessions, and sync Orca domain DB
  async renameSession(vscodeApi, params) {
    const p = this.get(params.harness);
    const sid = String(params.sessionId || "").trim();
    const clean = typeof params.newTitle === "string" ? params.newTitle.replace(/\s+/g, " ").trim() : "";
    if (!p || !sid || !clean) return { ok: false, error: "Invalid session or empty title" };
    if (sid.startsWith("orca-")) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { title: clean },
        baseHome: this._baseHome,
      });
      updateOrcaDomainSessionTitle({
        sessionId: sid,
        newTitle: clean,
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return { ok: true, via: "orca-domain-override", newTitle: clean };
    }
    const res = await p.renameSession(vscodeApi, { ...params, sessionId: sid, newTitle: clean });
    if (res?.ok) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { title: null },
        baseHome: this._baseHome,
      });
      updateOrcaDomainSessionTitle({
        sessionId: sid,
        newTitle: clean,
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return res;
    }
    if (vscodeApi?.isStandaloneOsTrashAdapter && /not found/i.test(String(res?.error || ""))) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { title: clean },
        baseHome: this._baseHome,
      });
      updateOrcaDomainSessionTitle({
        sessionId: sid,
        newTitle: clean,
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return { ok: true, via: "session-meta-override", newTitle: clean };
    }
    return res;
  }

  // 转发会话置顶/取消置顶请求给对应模型提供器（`orca-*` 走统一覆盖，原生会话优先写原生库）
  async togglePinSession(vscodeApi, params) {
    const p = this.get(params.harness);
    const sid = String(params.sessionId || "").trim();
    if (!p || !sid) return { ok: false, error: "Invalid session ID" };
    const pinned = Boolean(params.pinned);
    if (sid.startsWith("orca-")) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { pinned },
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return { ok: true, via: "orca-domain-override", pinned };
    }
    const res = await p.togglePinSession(vscodeApi, { ...params, sessionId: sid, pinned });
    if (res?.ok) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { pinned: null },
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return res;
    }
    if (vscodeApi?.isStandaloneOsTrashAdapter) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { pinned },
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return { ok: true, via: "session-meta-override", pinned };
    }
    return res;
  }

  // 转发会话无损归档请求（绝不误删 `orca-*` 历史日志；同步标记归档防止从 `agent-session-domain.db` 复活）
  async archiveSession(vscodeApi, params) {
    const p = this.get(params.harness);
    const sid = String(params.sessionId || "").trim();
    if (!p || !sid) return { ok: false, error: "Invalid session ID" };
    if (sid.startsWith("orca-")) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { archived: true },
        baseHome: this._baseHome,
      });
      this.invalidateAll();
      return { ok: true, via: "orca-domain-archive" };
    }
    const res = await p.archiveSession(vscodeApi, { ...params, sessionId: sid });
    if (res?.ok) {
      writeSessionMetaOverride({
        harness: params.harness,
        sessionId: sid,
        patch: { archived: true },
        baseHome: this._baseHome,
      });
      this.invalidateAll();
    }
    return res;
  }

  // 转发会话永久删除请求：先执行原生存储删除（完整保留 retryable 错误语义），成功后级联清理 Orca 库、拓扑覆盖与统一墓碑库
  // Delete native storage first (preserving retryable errors), then cascade across Orca DBs, session overrides, and tombstones
  async deleteSession(vscodeApi, params) {
    const p = this.get(params.harness);
    const sid = String(params.sessionId || "").trim();
    if (!p || !sid) return { ok: false, error: "Invalid session ID" };
    const isOrcaPrefixed = sid.startsWith("orca-");

    let vendorRes = null;
    if (!isOrcaPrefixed) {
      vendorRes = await p.deleteSession(vscodeApi, { ...params, sessionId: sid });
      const canFallbackToStandalonePurge = Boolean(
        vscodeApi?.isStandaloneOsTrashAdapter &&
          !vendorRes?.retryable &&
          /not found|does not exist|no rollout|no active or archived/i.test(String(vendorRes?.error || ""))
      );
      if (!vendorRes?.ok && !canFallbackToStandalonePurge) {
        return vendorRes || { ok: false, error: "Could not delete conversation" };
      }
    }

    const orcaPurge = purgeOrcaDomainSession({ sessionId: sid, baseHome: this._baseHome });
    for (const nativeId of orcaPurge.adoptedNativeIds || []) {
      if (nativeId && nativeId !== sid) {
        const subRes = await p.deleteSession(vscodeApi, { ...params, sessionId: nativeId, filePath: "" });
        if (!subRes?.ok && subRes?.retryable) {
          return subRes;
        }
        if (!vendorRes) vendorRes = subRes;
      }
    }

    const extraIds = [...(orcaPurge.orcaSessionIds || []), ...(orcaPurge.adoptedNativeIds || [])];
    const ok = Boolean(
      vendorRes?.ok ||
        isOrcaPrefixed ||
        orcaPurge.dbMutated ||
        (vscodeApi?.isStandaloneOsTrashAdapter && !vendorRes?.retryable)
    );
    if (!ok) {
      return vendorRes || { ok: false, error: "Could not delete conversation" };
    }

    recordDeletedSessionTombstone({
      harness: params.harness,
      sessionId: sid,
      extraIds,
      baseHome: this._baseHome,
    });
    clearSessionMetaOverride({
      harness: params.harness,
      sessionId: sid,
      extraIds,
      baseHome: this._baseHome,
    });
    clearSessionOverride({
      harness: params.harness,
      sessionId: sid,
      baseHome: this._baseHome,
    });
    removeCompanionSessionArtifacts(params.harness, sid, this._baseHome);
    clearSessionPromptQueue({
      sessionKey: `${params.harness}:${sid}`,
      baseHome: this._baseHome,
    });
    for (const extraId of extraIds) {
      clearSessionOverride({
        harness: params.harness,
        sessionId: extraId,
        baseHome: this._baseHome,
      });
      removeCompanionSessionArtifacts(params.harness, extraId, this._baseHome);
      clearSessionPromptQueue({
        sessionKey: `${params.harness}:${extraId}`,
        baseHome: this._baseHome,
      });
    }
    this.invalidateAll();
    return {
      ...(vendorRes?.ok
        ? vendorRes
        : { ok: true, via: isOrcaPrefixed || orcaPurge.dbMutated ? "orca-domain-purge" : "tombstone" }),
      orcaTabIds: orcaPurge.tabIds || [],
      orcaSessionIds: orcaPurge.orcaSessionIds || [],
    };
  }

  // 项目级联改名：1) 写入 Hub 统一项目别名库（100% 覆盖 Claude Code 与 `ws:*` 目录项目）；
  //               2) 级联同步到 Antigravity 项目配置与 Codex `app-server`（含 `ws:*` 自动升级正式项目）；
  //               3) 级联刷新项目的 `SHARED_MEMORY.md` 与全部子会话 `projectName`
  // Cascade project rename across Hub alias store, native Antigravity/Codex backends, Shared Memory & child sessions
  async renameProject(vscodeApi, params) {
    const clean = typeof params.newName === "string" ? params.newName.replace(/\s+/g, " ").trim() : "";
    if (!clean) return { ok: false, error: "Project name cannot be empty" };

    const snap = this.loadAll({ maxSessionsPerHarness: 200 });
    const matchedProj = snap.projects.find(
      (p) =>
        params.projectId ? p.id === params.projectId :
          (params.projectPath && p.path && normalizePath(p.path) === normalizePath(params.projectPath))
    );

    const projectId = params.projectId || matchedProj?.id || "";
    const projectPath = normalizePath(params.projectPath || matchedProj?.path || "");
    const oldName = String(params.oldName || matchedProj?.name || "");
    const backingProjects =
      Array.isArray(params.backingProjects) && params.backingProjects.length > 0
        ? params.backingProjects
        : matchedProj?.backingProjects ||
          (params.harness && params.rawId ? [{ harness: params.harness, rawId: params.rawId, path: projectPath }] : []);
    const projectSessions = matchedProj?.sessions || [];
    const codexSessionIds =
      Array.isArray(params.sessionIds) && params.sessionIds.length > 0
        ? params.sessionIds
        : projectSessions.filter((s) => s.harness === "codex").map((s) => s.id);

    const aliasSaved = writeProjectAlias({
      projectId,
      projectPath,
      backingProjects,
      newName: clean,
      baseHome: this._baseHome,
    });

    const syncedHarnesses = [];
    const seenTargets = new Set();

    for (const bp of backingProjects) {
      if (!bp?.harness) continue;
      const tKey = `${bp.harness}:${bp.rawId || projectPath}`;
      if (seenTargets.has(tKey)) continue;
      seenTargets.add(tKey);
      const p = this.get(bp.harness);
      if (!p || typeof p.renameProject !== "function") continue;
      const r = await p.renameProject(vscodeApi, {
        ...params,
        harness: bp.harness,
        rawId: bp.rawId || "",
        projectPath: normalizePath(bp.path || projectPath),
        sessionIds: bp.harness === "codex" ? codexSessionIds : [],
        newName: clean,
      });
      if (r?.ok && !syncedHarnesses.includes(bp.harness)) syncedHarnesses.push(bp.harness);
    }

    // 若该项目包含某家路径但尚未在 backingProjects 显式命中（如 Antigravity 同目录配置），一并级联改名
    if (projectPath && !isTooBroadDir(projectPath, this._baseHome) &&
        backingProjects.some((bp) => bp.harness === "antigravity") && !syncedHarnesses.includes("antigravity")) {
      const agy = this.get("antigravity");
      if (agy && typeof agy.renameProject === "function") {
        const r = await agy.renameProject(vscodeApi, { rawId: "", projectPath, newName: clean });
        if (r?.ok) syncedHarnesses.push("antigravity");
      }
    }

    cascadeProjectRenameToMemory({
      projectPath,
      oldName,
      newName: clean,
      projectSessions,
      baseHome: this._baseHome,
    });

    this.invalidateAll();
    if (aliasSaved || syncedHarnesses.length > 0) {
      return { ok: true, newName: clean, syncedHarnesses };
    }
    return { ok: false, error: "Unable to persist project rename" };
  }

  // 删除或隐藏项目：支持级联删除/归档项目下的子会话，彻底解决删掉项目元数据后因残留会话 `cwd` 导致下一秒以 `ws:*` 幽灵项目复活的痛点（绝不触碰用户本地源代码目录）
  // Delete or archive-hide a project across all backing harnesses + sessions so `ws:*` buckets never resurrect (never touches local source files)
  async deleteProject(vscodeApi, params) {
    const snap = this.loadAll({ maxSessionsPerHarness: 200 });
    const matchedProj = snap.projects.find(
      (p) =>
        params.projectId ? p.id === params.projectId :
          (params.projectPath && p.path && normalizePath(p.path) === normalizePath(params.projectPath))
    );

    if (params.requireUnchangedProject) {
      const sameKeys = (left, right, keyOf) => {
        const previous = new Set(left.map(keyOf));
        const current = new Set(right.map(keyOf));
        return previous.size === current.size && [...current].every(key => previous.has(key));
      };
      if (!matchedProj || normalizePath(matchedProj.path || "") !== normalizePath(params.projectPath || "") ||
          !sameKeys(params.sessions, matchedProj.sessions || [], s => JSON.stringify([s.harness, s.id])) ||
          !sameKeys(params.backingProjects, matchedProj.backingProjects || [], p => JSON.stringify([p.harness, p.rawId || "", normalizePath(p.path || "")]))) {
        return { ok: false, mutatedSessions: 0, sessionResults: [], error: "The project's chats or backing records changed. Review the project again before removing it." };
      }
    }

    const projectPath = normalizePath(params.projectPath || matchedProj?.path || "");
    const backingList =
      Array.isArray(params.backingProjects) && params.backingProjects.length > 0
        ? params.backingProjects
        : matchedProj?.backingProjects ||
          (params.harness ? [{ harness: params.harness, rawId: params.rawId || "", path: projectPath }] : []);

    const sessionAction = params.sessionAction || "";
    const childSessions = params.requireUnchangedProject ? matchedProj.sessions || [] :
      Array.isArray(params.sessions) ? params.sessions : matchedProj?.sessions || [];

    const sessionResults = [];
    const failures = [];
    let mutatedSessions = 0;
    if (sessionAction === "delete" || sessionAction === "archive") {
      for (const s of childSessions) {
        if (!s?.harness || !s?.id) continue;
        let r;
        try {
          r = sessionAction === "archive"
            ? await this.archiveSession(vscodeApi, {
                harness: s.harness,
                sessionId: s.id,
                filePath: s.filePath || "",
              })
            : await this.deleteSession(vscodeApi, {
                harness: s.harness,
                sessionId: s.id,
                filePath: s.filePath || "",
              });
        } catch (err) {
          r = { ok: false, error: err.message };
        }
        sessionResults.push({ id: s.id, harness: s.harness, ok: Boolean(r?.ok), error: r?.error });
        if (!r?.ok) failures.push(s.harness + ":" + s.id + " — " + (r?.error || "operation failed"));
        if (r?.ok) mutatedSessions++;
      }
    }

    if (failures.length) {
      this.invalidateAll();
      return { ok: false, mutatedSessions, sessionResults, error: failures.join("\n") };
    }

    const targets = backingList.filter((bp) => !String(bp.rawId || "").startsWith("ws:"));
    // 即使 backingProjects 里只有 `ws:*`，也尝试清理 Antigravity / Codex 同路径下的原生项目配置文件
    if (projectPath && !isTooBroadDir(projectPath, this._baseHome) && !params.onlySelectedBacking) {
      for (const hid of ["antigravity", "codex"]) {
        if (backingList.some((bp) => bp.harness === hid) && !targets.some((t) => t.harness === hid)) {
          targets.push({ harness: hid, rawId: "", path: projectPath, optional: true });
        }
      }
    }

    const topoForDelete = readProjectTopology(this._baseHome);
    const deletedClaudeIds = new Set(
      sessionAction === "delete" ? childSessions.filter((s) => s?.harness === "claude").map((s) => s.id) : []
    );
    const protectedClaudeSet = new Set(
      Object.keys(topoForDelete.sessionOverrides || {})
        .filter((k) => k.startsWith("claude:"))
        .map((k) => k.slice("claude:".length))
    );
    // 同时保护已被主导 Git 仓库自动分家展示在其他项目或独立对话下的所有非目标 Claude 会话文件
    for (const s of snap?.sessions || []) {
      if (s?.harness === "claude" && s.id && !deletedClaudeIds.has(s.id)) {
        protectedClaudeSet.add(s.id);
      }
    }
    const keepClaudeSessionIds = Array.from(protectedClaudeSet).filter(
      (sid) => sid && !deletedClaudeIds.has(sid)
    );

    let anyOk = mutatedSessions > 0;
    for (const t of targets) {
      const p = this.get(t.harness);
      if (!p || typeof p.deleteProject !== "function") continue;
      if (!t.rawId && !t.path && !projectPath) continue;
      // Claude 的归档记录仍在原目录，不能连同项目一起清理。
      if (t.harness === "claude" && (sessionAction === "archive" || !t.rawId)) continue;
      let r;
      try {
        r = await p.deleteProject(vscodeApi, {
          ...params,
          harness: t.harness,
          rawId: t.rawId || "",
          projectPath: normalizePath(t.path || projectPath),
          keepSessionIds: t.harness === "claude" ? keepClaudeSessionIds : undefined,
          deleteSessionIds: t.harness === "claude" ? Array.from(deletedClaudeIds) : undefined,
        });
      } catch (err) {
        r = { ok: false, error: err.message };
      }
      if (r?.ok) {
        anyOk = true;
        if (r.preservedRehomed) {
          hideProjectInTopology({
            projectId: params.projectId || matchedProj?.id || "",
            projectPath,
            baseHome: this._baseHome,
          });
        }
      } else if (!t.optional) {
        failures.push(t.harness + ": " + (r?.error || "Unable to remove project record"));
      }
    }

    if (failures.length) {
      this.invalidateAll();
      return { ok: false, mutatedSessions, sessionResults, error: failures.join("\n") };
    }
    const aliasRemoved = deleteProjectAlias({
      projectId: params.projectId || matchedProj?.id || "",
      projectPath,
      backingProjects: backingList,
      baseHome: this._baseHome,
    });
    const customRemoved = projectPath && !isTooBroadDir(projectPath, this._baseHome) &&
      unregisterCustomProject(projectPath, this._baseHome);

    const hiddenSaved =
      sessionAction === "archive"
        ? hideProjectInTopology({
            projectId: params.projectId || matchedProj?.id || "",
            projectPath,
            baseHome: this._baseHome,
          })
        : false;
    this.invalidateAll();
    const ok = Boolean(anyOk || aliasRemoved || customRemoved || hiddenSaved);
    return { ok, mutatedSessions, sessionResults, error: ok ? undefined : "Unable to remove project record" };

  }

  // 将用户选定的文件夹登记到全局项目树，仅同步用户显式移动的原生会话
  // Promote any local folder or session into a top-level independent Project
  async promoteIndependentProject(vscodeApi, { projectPath, name = "", session = null } = {}) {
    const reg = registerCustomProject({
      projectPath,
      name,
      independent: true,
      baseHome: this._baseHome,
    });
    if (!reg.ok) return reg;
    const { projectPath: norm, name: cleanName } = reg;

    if (session?.harness && session?.id) {
      const assigned = assignSessionToProject({
        harness: session.harness,
        sessionId: session.id,
        projectPath: norm,
        projectName: cleanName,
        baseHome: this._baseHome,
      });
      if (!assigned.ok) return assigned;
    }

    const agy = session?.harness === "antigravity" && this.get("antigravity");
    if (agy && typeof agy.ensureProjectRegistered === "function") {
      try {
        await agy.ensureProjectRegistered({
          projectPath: norm,
          name: cleanName,
          sessionId: session?.harness === "antigravity" ? session.id : "",
        });
      } catch {}
    }

    this.invalidateAll();
    return { ok: true, projectId: reg.projectId, projectPath: norm, name: cleanName };
  }

  // 将某条会话移动到指定项目（或传 projectPath="" 脱离为独立会话）
  // Move/assign a session to another Project (or detach to standalone Conversations when `projectPath === ""`)
  async moveSessionToProject(vscodeApi, { harness, sessionId, projectPath = "", projectName = "", reviewOutputs, getConfig } = {}) {
    const baseHome = this._baseHome;
    const args = { harness, sessionId, projectPath, projectName, baseHome };
    let res;
    // 只在侧栏明确迁入项目时核对产出。登记、脱离项目和无界面的调用不能触发磁盘搬迁。
    if (reviewOutputs && projectPath && vscodeApi?.workspace?.isTrusted && !vscodeApi.env?.remoteName) {
      const key = harness + ":" + sessionId;
      const groupForRow = () => readSessionGroups(baseHome).find(g => g.targetKey === key || g.sourceKeys.includes(key));
      const group = groupForRow();
      if (group && group.targetKey !== key) return { ok: false, error: "Select the main conversation of this group." };
      const sourceKeys = [key, ...(group?.sourceKeys || [])];
      const { sessionOverrides } = readProjectTopology(baseHome, { forUpdate: true });
      const expectedAssignments = sourceKeys.map(k => [k, JSON.stringify(sessionOverrides[k])]);
      const review = await reviewSessionFileMoves({
        vscode: vscodeApi, registry: this, getConfig, home: baseHome, sourceKeys, projectPath,
        title: projectName || path.basename(projectPath),
      });
      if (!review) return { ok: false, cancelled: true };
      const { selected, destination } = review;
      if (review.needsReview) {
        const action = selected.length ? "Move Files and Session" : "Move Session Only";
        const detail = [projectPath, review.detail, "Original chats and project memories stay in place."].join("\n\n");
        const choice = await vscodeApi.window.showInformationMessage("Move this conversation to the project?", { modal: true, detail }, action);
        if (choice !== action) return { ok: false, cancelled: true };
      }
      const stale = "The move list or project assignment changed. Review the move again.";
      if (!review.unchanged()) return { ok: false, error: stale };
      // 与合组保持相同的锁顺序。写入失败必须同步抛出，确保文件和映射一起回滚。
      res = withFileLockSync(resolveSessionGroupsPath(baseHome), () => {
        const current = groupForRow();
        if ((group || current) && !sameGroupMembers(group, current)) return { ok: false, error: stale };
        return commitSessionFileMoves(selected, baseHome, () => {
          const assigned = assignSessionToProject({ ...args, expectedTarget: destination, expectedAssignments });
          if (!assigned.ok) throw Error(assigned.error);
          return { ...assigned, movedFiles: selected.length };
        }, {
          kind: "projectOverride",
          sessionKey: key,
          targetProjectPath: destination?.path || projectPath,
          targetDiskIdentity: destination?.diskIdentity || "",
        });
      });
    } else {
      res = assignSessionToProject(args);
    }
    if (!res.ok) return res;

    if (harness === "antigravity") {
      const agy = this.get("antigravity");
      if (agy && typeof agy.ensureProjectRegistered === "function" && res.projectPath) {
        try {
          await agy.ensureProjectRegistered({
            projectPath: res.projectPath,
            name: res.projectName,
            sessionId,
          });
        } catch {}
      }
    }

    this.invalidateAll();
    return res;
  }
}

module.exports = { ProviderRegistry, unifyProjectsByWorkspace };
