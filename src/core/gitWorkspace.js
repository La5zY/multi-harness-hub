/**
 * 零外部依赖原生 Git 状态、Diff 提取与 Worktree 拓扑引擎
 * Zero-dependency native Git status, cross-workspace Diff collector, and Worktree inspector.
 */
"use strict";

const { projectBucketForRoot, matchesProjectDirectory, hasProjectPrefix } = require("./projectFolderStore");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");
const { HOME, normalizePath } = require("./workspacePaths");
const { isExplicitSessionLink } = require("./sessionFiles");
const { withFileLockSync, atomicWriteTextSync, readJsonStore } = require("./fileStore");
const { statToken, withRegularFile, readUtf8Range } = require("./fileChangeCache");
const {
  applyPathRemaps,
  extractEntrySummary,
  decorateEntriesWithSummaries,
  linkedDirectoryFiles,
} = require("./fileTreeSync");
const { classifyChangeFile, summarizeRichFileDelta } = require("./universalDocumentDiff");

const DEFAULT_SHARED_WORKTREE_PATHS = Object.freeze(["node_modules", ".venv", "venv"]);

const REPO_CACHE_TTL_MS = 2500;
const rootLookupCache = new Map();
const repoSnapshotCache = new Map();
const projectRadarCache = new Map();
let cachedGitBin = null;

// 探测真正可执行的 git 二进制（macOS 优先 Homebrew / Xcode，自动跳过失效的 /usr/bin/git xcrun 桩）
// Resolve a verified working git binary (prefers Homebrew/Xcode on macOS, skipping broken xcrun shims)
function resolveGitBinary() {
  if (cachedGitBin !== null) return cachedGitBin;

  const candidates =
    process.platform === "win32"
      ? ["git.exe", "git"]
      : process.platform === "darwin"
        ? [
            "/opt/homebrew/bin/git",
            "/usr/local/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/usr/bin/git",
            "git",
          ]
        : ["/usr/bin/git", "/usr/local/bin/git", "git"];

  for (const bin of candidates) {
    if ((bin.includes("/") || bin.includes("\\")) && !fs.existsSync(bin)) continue;
    try {
      const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 1500 });
      if (/git version/i.test(out || "")) {
        cachedGitBin = bin;
        return bin;
      }
    } catch {}
  }

  cachedGitBin = "";
  return "";
}

// 清空所有 Git 仓库快照、根目录反查与项目变更雷达缓存
function invalidateGitCache() {
  repoSnapshotCache.clear();
  rootLookupCache.clear();
  projectRadarCache.clear();
}

// 按单个保存/变更路径精准失效所属 Git 仓库缓存，避免每次 Cmd+S 全量重跑本机 20+ 个无关项目的 git status
function invalidateGitCacheForPath(targetPath) {
  const norm = normalizePath(targetPath);
  if (!norm) {
    invalidateGitCache();
    return;
  }
  const repoRoot = findGitRoot(norm);
  if (!repoRoot) return;
  repoSnapshotCache.delete(repoRoot);
  for (const key of projectRadarCache.keys()) {
    if (key === repoRoot || key.startsWith(`${repoRoot}|`) || key.startsWith(`${repoRoot}/`) || norm.startsWith(`${key.split("|")[0]}/`)) {
      projectRadarCache.delete(key);
    }
  }
}

/* ---- 持久化 Worktree 归属记录：即使临时分支目录已被清理删除，原会话仍能找回所属主项目而不误报为孤儿记录 ---- */

// 返回隔离 Worktree 与主仓库归属关系台账 `worktree-placements.json` 的存储路径
function resolveWorktreePlacementsPath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "worktree-placements.json");
}

let cachedPlacements = { filePath: "", sig: "", map: {} };

// 带文件签名缓存读取历史 Worktree 到主仓库的映射记录
function readWorktreePlacements(baseHome = HOME) {
  const fp = resolveWorktreePlacementsPath(baseHome);
  const sig = statToken(fp);
  if (sig === "0") return {};
  if (cachedPlacements.filePath === fp && cachedPlacements.sig === sig) {
    return cachedPlacements.map;
  }
  const map = readJsonStore(fp, {});
  cachedPlacements = { filePath: fp, sig, map };
  return map;
}

// 记录某个隔离 Worktree 目录归属于哪个主 Git 仓库，便于后续 Worktree 被清理后仍能找回主项目
function recordWorktreePlacement(worktreePath, mainRepoRoot, meta = {}, baseHome = HOME) {
  const wtNorm = normalizePath(worktreePath);
  const mainNorm = normalizePath(mainRepoRoot);
  if (!wtNorm || !mainNorm || wtNorm === mainNorm) return false;

  // 保护真实用户主目录：当未显式传入隔离 baseHome 时，绝不把单元测试在系统临时目录创建的临时仓库写入真实 ~/.multi-harness-hub
  // Never pollute the user's real `~/.multi-harness-hub` ledger with ephemeral `os.tmpdir()` test fixtures
  const tmpPrefix = normalizePath(os.tmpdir()) + path.sep;
  if (
    (!baseHome || normalizePath(baseHome) === normalizePath(HOME)) &&
    (wtNorm.startsWith(tmpPrefix) || mainNorm.startsWith(tmpPrefix) || wtNorm.startsWith("/tmp/"))
  ) {
    return false;
  }

  const existing = readWorktreePlacements(baseHome);
  const prev = existing[wtNorm];
  if (prev && prev.mainRepoRoot === mainNorm && (!meta.branch || prev.branch === meta.branch)) {
    return true;
  }

  const fp = resolveWorktreePlacementsPath(baseHome);
  withFileLockSync(fp, () => {
    const latestExisting = readJsonStore(fp, {}, { forUpdate: true });
    const latestPrev = latestExisting[wtNorm];
    const next = {
      ...latestExisting,
      [wtNorm]: {
        mainRepoRoot: mainNorm,
        branch: String(meta.branch || latestPrev?.branch || ""),
        harnessId: String(meta.harnessId || latestPrev?.harnessId || ""),
        updatedAt: Date.now(),
      },
    };
    const capped = Object.fromEntries(
      Object.entries(next)
        .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
        .slice(0, 600)
    );
    atomicWriteTextSync(fp, JSON.stringify(capped, null, 2) + "\n");
    cachedPlacements = { filePath: fp, sig: statToken(fp), map: capped };
  });
  return true;
}

// 根据历史台账反查已删除或外部隔离 Worktree 目录对应的主 Git 仓库根目录
function lookupWorktreePlacement(targetPath, baseHome = HOME) {
  const norm = normalizePath(targetPath);
  if (!norm) return "";
  const map = readWorktreePlacements(baseHome);

  let bestLen = 0;
  let bestMain = "";
  for (const [wtKey, rec] of Object.entries(map)) {
    if (!rec?.mainRepoRoot) continue;
    if (hasProjectPrefix(norm, wtKey)) {
      if (wtKey.length > bestLen) {
        bestLen = wtKey.length;
        bestMain = rec.mainRepoRoot;
      }
    }
  }
  return bestMain ? applyPathRemaps(bestMain, baseHome) || normalizePath(bestMain) : "";
}

// 向上查找最近的 Git 仓库根目录（兼容标准 .git 目录与 Agent --worktree 生成的 .git 指针文件）
// Walk upward to find enclosing Git root (supports standard .git dirs and linked worktree .git files)
function findGitRoot(targetPath) {
  const norm = normalizePath(targetPath);
  if (!norm) return "";

  let startDir = norm;
  try {
    const st = fs.statSync(norm);
    if (!st.isDirectory()) startDir = normalizePath(path.dirname(norm));
  } catch {
    startDir = normalizePath(path.dirname(norm));
  }
  if (!startDir) return "";

  if (rootLookupCache.has(startDir)) return rootLookupCache.get(startDir);

  let cur = startDir;
  let found = "";
  for (let depth = 0; depth < 18; depth++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) {
        found = cur;
        break;
      }
    } catch {}
    const parent = normalizePath(path.dirname(cur));
    if (!parent || parent === cur) break;
    cur = parent;
  }

  if (rootLookupCache.size > 128) {
    const oldest = rootLookupCache.keys().next().value;
    rootLookupCache.delete(oldest);
  }
  rootLookupCache.set(startDir, found);
  return found;
}

// worktree 的 .git 文本指针只有一行；普通仓库的 .git 是目录。
function readWorktreePointer(dotGit) {
  const snapshot = readWorkspaceSnapshot(path.dirname(dotGit), dotGit, 64 * 1024);
  return snapshot && { raw: snapshot.text.trim(), token: snapshot.token };
}

// Git for Windows 可在指针中展开短文件名。仅在两个路径都能解析到同一磁盘位置时接受别名。
function sameGitLocation(left, right) {
  if (!left || !right) return false;
  try { return fs.realpathSync.native(left) === fs.realpathSync.native(right); }
  catch { return false; }
}

// 手动选择 Git 工作树时，主仓也必须反向指向该目录。
function verifiedWorktreeMain(root) {
  const dotGit = path.join(root, ".git");
  const target = readWorktreePointer(dotGit)?.raw.match(/^gitdir:\s*(.+)$/i)?.[1];
  if (!target) return "";
  const admin = path.resolve(root, target.trim());
  const worktrees = path.dirname(admin);
  const git = path.dirname(worktrees);
  if (path.basename(worktrees) !== "worktrees" || path.basename(git) !== ".git") return "";
  const main = path.dirname(git);
  const backlink = readWorkspaceSnapshot(main, path.join(admin, "gitdir"), 64 * 1024)?.text.trim();
  if (!backlink) return "";
  return sameGitLocation(path.resolve(admin, backlink), dotGit) ? main : "";
}

// 解析真实主 Git 仓库根目录（若目标处于隔离 Worktree，自动通过 `.git` 指针文件或持久化的 `RailPlacement` 台账溯源回主仓目录）
// Resolve the main Git repository root via live `.git` worktree pointer OR persisted `RailPlacement` ledger after worktree cleanup
function resolveMainGitRepoRoot(targetPath, baseHome = HOME) {
  const remapped = applyPathRemaps(targetPath, baseHome) || normalizePath(targetPath);
  const gitRoot = findGitRoot(remapped);
  if (!gitRoot) {
    return (
      lookupWorktreePlacement(targetPath, baseHome) ||
      (remapped !== normalizePath(targetPath) ? lookupWorktreePlacement(remapped, baseHome) : "")
    );
  }
  const dotGit = path.join(gitRoot, ".git");
  try {
    const pointer = readWorktreePointer(dotGit);
    if (pointer) {
      const { raw } = pointer;
      const m = raw.match(/^gitdir:\s*(.+)$/i);
      if (m && m[1]) {
        const gitDir = normalizePath(path.resolve(gitRoot, m[1].trim()));
        const wtIdx = gitDir.replace(/\\/g, "/").lastIndexOf("/.git/worktrees/");
        if (wtIdx > 0) {
          const mainRoot = normalizePath(gitDir.slice(0, wtIdx));
          try {
            recordWorktreePlacement(gitRoot, mainRoot, {}, baseHome);
          } catch {}
          return mainRoot;
        }
      }
    }
  } catch {}
  return lookupWorktreePlacement(gitRoot, baseHome) || gitRoot;
}

// 解析 `git status --porcelain=v1 -z --branch` 输出（原生 NUL 分隔，完整支持中文与空格路径）
// Parse NUL-delimited porcelain status output safely across Unicode, spaces, and renames
function parsePorcelainStatusZ(raw, repoRoot) {
  const files = new Map();
  let branch = "";
  let ahead = 0;
  let behind = 0;

  if (!raw || typeof raw !== "string") {
    return { branch, ahead, behind, files };
  }

  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;

    if (tok.startsWith("## ")) {
      const header = tok.slice(3).trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]) || 0;
      if (behindMatch) behind = Number(behindMatch[1]) || 0;

      const cleanHead = header.replace(/\s*\[[^\]]+\]\s*$/, "");
      if (cleanHead.startsWith("No commits yet on ")) {
        branch = cleanHead.slice("No commits yet on ".length).trim();
      } else if (cleanHead.startsWith("Initial commit on ")) {
        branch = cleanHead.slice("Initial commit on ".length).trim();
      } else if (cleanHead.startsWith("HEAD (no branch)")) {
        branch = "HEAD (detached)";
      } else {
        branch = cleanHead.split("...")[0].trim();
      }
      continue;
    }

    if (tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    const relPath = tok.slice(3);
    // 重命名/复制在 -z 模式下紧跟原路径 token，消费掉防止误解析
    // Rename/copy entries emit the source path as the next NUL token; skip it
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }
    if (!relPath) continue;

    let code = "M";
    if (x === "?" && y === "?") code = "U";
    else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) code = "C"; // merge conflict
    else if (x === "A" || y === "A") code = "A";
    else if (x === "D" || y === "D") code = "D";
    else if (x === "R" || y === "R") code = "R";

    const absPath = path.join(repoRoot, relPath);
    files.set(absPath, {
      code,
      xy: `${x}${y}`,
      relPath,
      staged: x !== " " && x !== "?",
      unstaged: y !== " " && y !== "?",
    });
  }

  return { branch, ahead, behind, files };
}

// 解析 `git worktree list --porcelain` 输出，识别主仓库与并行 Agent Worktree 分支
// Parse `git worktree list --porcelain` to map main repo and linked Codex/Claude worktrees
function parseWorktreeListPorcelain(raw, currentRepoRoot = "") {
  if (!raw || typeof raw !== "string") return [];
  const normCur = normalizePath(currentRepoRoot);
  const blocks = raw.trim().split(/\r?\n\r?\n/);
  const list = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];
    let wtPath = "";
    let head = "";
    let branch = "";
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = normalizePath(line.slice(9).trim());
      else if (line.startsWith("HEAD ")) head = line.slice(5).trim().slice(0, 8);
      else if (line.startsWith("branch ")) {
        branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      } else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
      else if (line.startsWith("prunable")) prunable = true;
    }

    if (!wtPath || bare) continue;
    const isMain = idx === 0;
    const isCurrent = Boolean(normCur && wtPath === normCur);
    if (!isMain && !isCurrent) {
      if (
        /[\\/](?:\.orca-preparing|\.multi-harness-hub[\\/](?:maintenance|staged-attachments))(?:[\\/]|$)/i.test(
          wtPath
        )
      ) {
        continue;
      }
      if (prunable && !fs.existsSync(wtPath)) continue;
    }
    list.push({
      path: wtPath,
      name: path.basename(wtPath) || wtPath,
      head,
      branch: branch || (detached ? `detached@${head || "HEAD"}` : "HEAD"),
      detached,
      isMain,
      isCurrent,
    });
  }
  return list;
}

// 计算 Git 仓库 `.git/HEAD` 与 `.git/index` 的轻量状态签名（兼容主仓与链接 Worktree）
function _gitMetaSignature(repoRoot) {
  const dotGit = path.join(repoRoot, ".git");
  try {
    const pointer = readWorktreePointer(dotGit);
    if (pointer) {
      const content = pointer.raw;
      const m = content.match(/^gitdir:\s*(.+)$/i);
      const gitDir = m ? path.resolve(repoRoot, m[1].trim()) : "";
      return [
        "wt",
        pointer.token,
        gitDir ? statToken(path.join(gitDir, "HEAD")) : "0",
        gitDir ? statToken(path.join(gitDir, "index")) : "0",
      ].join("|");
    }
    return [
      "main",
      statToken(path.join(dotGit, "HEAD")),
      statToken(path.join(dotGit, "index")),
      statToken(path.join(dotGit, "worktrees")),
    ].join("|");
  } catch {
    return "0";
  }
}

// 判断给定仓库根目录是否为通过 `.git` 文本指针文件挂载的链接 Worktree
function _isLinkedWorktree(repoRoot) {
  try {
    return fs.statSync(path.join(repoRoot, ".git")).isFile();
  } catch {
    return false;
  }
}

// 判断给定仓库是否包含任何关联的并行 Worktree 分支
function _hasAnyWorktrees(repoRoot) {
  if (_isLinkedWorktree(repoRoot)) return true;
  try {
    const wtDir = path.join(repoRoot, ".git", "worktrees");
    if (!fs.existsSync(wtDir)) return false;
    return fs.readdirSync(wtDir).length > 0;
  } catch {
    return false;
  }
}

// 获取单个仓库的实时 Git 状态与 Worktree 快照（带短 TTL 缓存，热路径 0ms）
// Fetch cached Git status + worktree topology for one repository root
function getRepoGitSnapshot(repoRoot, { force = false } = {}) {
  const normRoot = normalizePath(repoRoot);
  if (!normRoot) return null;

  const sig = _gitMetaSignature(normRoot);
  if (sig === "0") return null;

  const now = Date.now();
  const cached = repoSnapshotCache.get(normRoot);
  if (!force && cached && cached.sig === sig && now - cached.fetchedAt < REPO_CACHE_TTL_MS) {
    return cached.value;
  }

  const gitBin = resolveGitBinary();
  if (!gitBin) return cached ? cached.value : null;

  let statusRaw;
  try {
    statusRaw = execFileSync(
      gitBin,
      ["--no-optional-locks", "-C", normRoot, "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal"],
      { encoding: "utf8", timeout: 1500, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch {
    return cached ? cached.value : null;
  }

  const parsed = parsePorcelainStatusZ(statusRaw, normRoot);
  const isWorktree = _isLinkedWorktree(normRoot);

  let worktrees = [];
  if (_hasAnyWorktrees(normRoot)) {
    try {
      const wtRaw = execFileSync(gitBin, ["-C", normRoot, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
        timeout: 1500,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      worktrees = parseWorktreeListPorcelain(wtRaw, normRoot);
    } catch {}
  }

  const mainWt = worktrees.find((w) => w.isMain);
  const snapshot = {
    repoRoot: normRoot,
    repoName: path.basename(normRoot) || normRoot,
    branch: parsed.branch || "",
    ahead: parsed.ahead,
    behind: parsed.behind,
    files: parsed.files,
    dirtyCount: parsed.files.size,
    isWorktree,
    mainRepoRoot: mainWt ? mainWt.path : normRoot,
    worktrees,
  };

  if (repoSnapshotCache.size > 24) {
    const oldest = repoSnapshotCache.keys().next().value;
    repoSnapshotCache.delete(oldest);
  }
  repoSnapshotCache.set(normRoot, { sig, fetchedAt: now, value: snapshot });
  return snapshot;
}

// 徽标、侧栏和搜索面板共用同一范围。项目是仓库子目录时，空清单也不能扩大到整个仓库。
function gitReviewForSession(s) {
  const root = s.gitRepoRoot;
  const project = s.worktreeProjectPath || (s.belongsToRealProject && s.projectPath);
  const repoRoot = root && project && hasProjectPrefix(project, root) ? project : root;
  const local = (s.files || []).filter(f =>
    repoRoot && !f.isDir && f.gitRepoRoot === root && hasProjectPrefix(f.path, repoRoot));
  const dirty = local.filter(f => f.gitStatus);
  return {
    repoRoot, filePaths: (dirty.length ? dirty : local).map(f => f.path),
    label: s.title, sourceHarness: s.harness, dirtyCount: dirty.length,
  };
}

// 批量为聚合后的 projects 与 sessions 注入 Git 分支、脏文件徽标与 Worktree 拓扑（按唯一 repo 去重查询）
// Enrich aggregated projects and sessions with Git branch, file status badges, and worktree metadata
function enrichHubDataWithGit(data, { force = false } = {}) {
  if (!data || typeof data !== "object") return data;

  const snapByRoot = new Map();
  // 按文件或项目所属 Git 仓库根路径读取并复用本次刷新周期内的仓库状态快照
  const resolveSnapForPath = (p) => {
    const root = findGitRoot(p);
    if (!root) return null;
    if (!snapByRoot.has(root)) {
      snapByRoot.set(root, getRepoGitSnapshot(root, { force }));
    }
    return snapByRoot.get(root);
  };

  // 为单条对话挂载其关联文件的实时 Git 增删改状态微标与分支 Worktree 信息
  const enrichSession = (s) => {
    const entries = Array.isArray(s.files) ? s.files : [];
    const project = s.belongsToRealProject && s.projectPath;
    const projectSnap = s.projectPath && resolveSnapForPath(s.projectPath);
    let primarySnap = project ? projectSnap : (s.filesRootPath && resolveSnapForPath(s.filesRootPath)) || projectSnap;
    let worktreeProjectPath;
    // 只允许实际写入、且双向指针验证通过的关联工作树接管项目审查。外部参考资料不参与选仓。
    if (project && projectSnap && s.filesRootPath) {
      const worktree = findGitRoot(s.filesRootPath);
      if (worktree && worktree !== projectSnap.repoRoot && sameGitLocation(verifiedWorktreeMain(worktree), projectSnap.repoRoot)) {
        // 子项目只能切换到工作树中相同的相对目录，不能扩大到同仓的其他项目。
        const scope = path.join(worktree, path.relative(projectSnap.repoRoot, project));
        if (entries.some(f => f.kind === "edited" && !isExplicitSessionLink(f) && hasProjectPrefix(f.path, scope))) {
          primarySnap = resolveSnapForPath(worktree) || projectSnap;
          if (primarySnap.repoRoot === worktree) worktreeProjectPath = scope;
        }
      }
    }

    // 显式文件与用户挂载的目录子项共享同一份仓库快照和计数。
    const enrichFile = f => {
      const snap = resolveSnapForPath(f.path);
      if (!primarySnap && snap && (!project || hasProjectPrefix(f.path, project))) primarySnap = snap;
      const st = snap?.files?.get(normalizePath(f.path));
      return {
        ...f,
        summary: f.summary !== undefined ? f.summary : extractEntrySummary(f.path, Boolean(f.isDir)),
        gitStatus: st ? st.code : "",
        gitRepoRoot: snap ? snap.repoRoot : "",
      };
    };
    const linked = linkedDirectoryFiles(entries);
    const session = {
      ...s,
      files: entries.concat(linked.files).map(enrichFile),
      linkedFilesTruncated: linked.truncated,
      worktreeProjectPath,
      gitRepoRoot: primarySnap ? primarySnap.repoRoot : "",
      gitBranch: primarySnap ? primarySnap.branch : "",
      gitRepoDirtyCount: primarySnap ? primarySnap.dirtyCount : 0,
      isWorktree: Boolean(primarySnap?.isWorktree),
    };
    session.gitDirtyCount = gitReviewForSession(session).dirtyCount;
    return session;
  };

  const enrichedSessionsByKey = new Map();
  const nextSessions = (data.sessions || []).map((s) => {
    const es = enrichSession(s);
    enrichedSessionsByKey.set(`${s.harness}:${s.id}`, es);
    return es;
  });

  const nextStandalone = (data.standaloneSessions || []).map(
    (s) => enrichedSessionsByKey.get(`${s.harness}:${s.id}`) || enrichSession(s)
  );

  const nextProjects = (data.projects || []).map((p) => {
    const snap = p.path ? resolveSnapForPath(p.path) : null;
    const projSessions = (p.sessions || []).map(
      (s) => enrichedSessionsByKey.get(`${s.harness}:${s.id}`) || enrichSession(s)
    );
    const gitInfo = snap
      ? {
          repoRoot: snap.repoRoot,
          branch: snap.branch,
          ahead: snap.ahead,
          behind: snap.behind,
          dirtyCount: snap.dirtyCount,
          isWorktree: snap.isWorktree,
          worktreeCount: snap.worktrees.length,
          worktrees: snap.worktrees,
        }
      : null;
    return {
      ...p,
      git: gitInfo,
      sessions: projSessions,
    };
  });

  return {
    ...data,
    projects: nextProjects,
    sessions: nextSessions,
    standaloneSessions: nextStandalone,
  };
}

// 为按需展开的目录条目叠加 Git 变更状态与首行语义摘要，支持直接在项目文件树一眼看懂用途并查看 M/A/U 与 Diff
// Annotate lazy directory entries with human-readable summaries and Git working-tree badges
function enrichDirEntriesWithGit(dirPath, entries, { force = false } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return entries || [];
  const withSummaries = decorateEntriesWithSummaries(entries);
  const root = findGitRoot(dirPath);
  if (!root) return withSummaries;
  const snap = getRepoGitSnapshot(root, { force });
  if (!snap) return withSummaries;

  return withSummaries.map((e) => {
    if (e.isDir) return { ...e, gitRepoRoot: root };
    const st = snap.files.get(normalizePath(e.path));
    return {
      ...e,
      gitStatus: st ? st.code : "",
      gitRepoRoot: root,
    };
  });
}

// 读取某文件在指定 Git ref（默认 HEAD / HEAD~1）的原始内容，供跨工作区 Diff 预览使用
// Read a file's content at a given Git ref for cross-workspace native Diff rendering
function readGitFileAtRef(repoRoot, relPath, ref = "HEAD") {
  const normRoot = normalizePath(repoRoot);
  const gitBin = resolveGitBinary();
  if (!normRoot || !relPath || !gitBin) return "";
  const safeRef = /^[A-Za-z0-9._~^/-]+$/.test(ref) ? ref : "HEAD";
  const posixRel = String(relPath).replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    return execFileSync(gitBin, ["-C", normRoot, "show", `${safeRef}:${posixRel}`], {
      encoding: "utf8",
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return "";
  }
}

// 在指定 Git 仓库根目录下异步执行只读 git 子命令，失败或超时统一返回空字符串
function _execGitAsync(repoRoot, args, timeoutMs = 4500) {
  const gitBin = resolveGitBinary();
  if (!gitBin) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(
      gitBin,
      ["-C", repoRoot, ...args],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        resolve(err ? "" : stdout || "");
      }
    );
  });
}

// 仅采样当前仓库目录里的普通文件。目录重定向、文件被替换或超出预算时舍弃此次样本。
function readWorkspaceSnapshot(root, file, byteLimit, observed) {
  try {
    const relative = path.relative(root, file);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
    const expected = path.join(fs.realpathSync(root), relative);
    if (fs.realpathSync(file) !== expected) return null;
    return withRegularFile(file, (fd, st) => {
      if (st.size <= 0 || st.size > byteLimit) return null;
      const identity = fs.fstatSync(fd, { bigint: true });
      if (identity.size !== BigInt(st.size)) return null;
      const matches = entry => entry.isFile() && entry.dev === identity.dev && entry.ino === identity.ino &&
        entry.size === identity.size && entry.mtimeNs === identity.mtimeNs && entry.ctimeNs === identity.ctimeNs;
      const sameEntry = () => matches(fs.lstatSync(file, { bigint: true })) && fs.realpathSync(file) === expected;
      if ((observed && !matches(observed)) || !sameEntry()) return null;
      const text = readUtf8Range(fd, 0, st.size);
      if (!sameEntry() || text.includes("\0")) return null;
      return { text, token: [identity.dev, identity.ino, identity.ctimeNs, identity.mtimeNs, identity.size].join(":") };
    }, fs.constants.O_NOFOLLOW || 0);
  } catch { return null; }
}

// 只把独立的 .. 路径段视为越界。Git 统一使用 /，POSIX 文件名中的反斜杠要原样保留。
function gitRelativePath(root, file) {
  const rel = path.relative(root, file);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

// 采集 Git 变更，包括暂存、未暂存和请求范围内的新文件。
async function collectGitDiff({ repoRoot = "", filePaths = [], maxChars = 12000 } = {}) {
  if (!Array.isArray(filePaths) || filePaths.some(file => typeof file !== "string" || !file || file.includes("\0"))) {
    return { ok: false, error: "Invalid Git review paths" };
  }
  const scopeDir = normalizePath(repoRoot) || findGitRoot(filePaths[0]);
  const effectiveRoot = findGitRoot(scopeDir);
  if (!effectiveRoot) {
    return { ok: false, error: "Target is not inside a Git repository" };
  }
  const scope = gitRelativePath(effectiveRoot, scopeDir);
  if (scope === null) return { ok: false, error: "Project lies outside the Git repository" };
  const relTargets = [];
  for (const file of filePaths) {
    const relative = gitRelativePath(scopeDir, path.resolve(scopeDir, file));
    if (relative) relTargets.push(scope ? scope + "/" + relative : relative);
  }
  // 接力请求可能同时列出多个仓库的文件。保留本项目部分，全部越界时不能退回整仓审查。
  if (filePaths.length && !relTargets.length) {
    return { ok: false, error: "Requested filePaths are outside the Git project" };
  }
  if (!filePaths.length && scope) relTargets.push(scope);

  const pathArgs = relTargets.length > 0 ? ["--", ...relTargets] : [];
  // Git 自己解析文字路径范围与忽略规则，包含新目录里的单个文件。全库徽标另用紧凑状态缓存。
  const status = await _execGitAsync(effectiveRoot, ["--no-optional-locks", "--literal-pathspecs",
    "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all", ...pathArgs]);
  if (!status) return { ok: false, error: "Unable to read Git repository status" };
  const snap = parsePorcelainStatusZ(status, effectiveRoot);
  const changed = [...snap.files.values()];
  const diffArgs = ["--no-color", "--unified=3", ...pathArgs];
  const [unstaged, staged] = await Promise.all([
    changed.some(f => f.unstaged) ? _execGitAsync(effectiveRoot, ["--literal-pathspecs", "diff", ...diffArgs]) : "",
    changed.some(f => f.staged) ? _execGitAsync(effectiveRoot, ["--literal-pathspecs", "diff", "--cached", ...diffArgs]) : "",
  ]);

  const untrackedSnippets = [];
  const changedSummaries = [];

  // Git 已列出范围内的非忽略文件；目录形式的嵌套仓库保持独立。
  const appendUntrackedPreview = (absEntry, relEntry) => {
    if (untrackedSnippets.length >= 4) return;
    const baseLower = path.basename(relEntry).toLowerCase();
    if (
      (baseLower === ".env" || (baseLower.startsWith(".env.") && baseLower !== ".env.example")) ||
      baseLower.endsWith(".pem") ||
      baseLower === "id_rsa"
    ) {
      return;
    }
    let lst;
    try {
      lst = fs.lstatSync(absEntry, { bigint: true });
    } catch {
      return;
    }
    if (lst.isSymbolicLink()) {
      try {
        const linkTarget = fs.readlinkSync(absEntry);
        untrackedSnippets.push(`### [Added Symlink] ${relEntry}\n\`\`\`\n-> ${linkTarget}\n\`\`\``);
      } catch {}
      return;
    }
    if (lst.isFile()) {
      const content = readWorkspaceSnapshot(effectiveRoot, absEntry, 64 * 1024, lst);
      if (content !== null) untrackedSnippets.push(`### [Added File] ${relEntry}\n\`\`\`\n${content.text.slice(0, 2600)}\n\`\`\``);
    }

  };

  for (const [absPath, info] of snap.files.entries()) {
    const posixRel = info.relPath;
    changedSummaries.push(`${info.code} ${posixRel}`);
    if (info.code === "U" && untrackedSnippets.length < 4) {
      appendUntrackedPreview(absPath, posixRel);
    }
  }

  const sections = [];
  if (staged.trim()) sections.push(`### Staged Changes (git diff --cached)\n\`\`\`diff\n${staged.trim()}\n\`\`\``);
  if (unstaged.trim()) sections.push(`### Unstaged Working Tree Changes (git diff)\n\`\`\`diff\n${unstaged.trim()}\n\`\`\``);
  if (untrackedSnippets.length > 0) sections.push(untrackedSnippets.join("\n\n"));
  if (!sections.length && changedSummaries.length) {
    sections.push("### Changed paths without a text preview\n" + changedSummaries.slice(0, 25).join("\n"));
  }

  // 若目标文件当前无未提交改动，自动退回采集触及该目标的最近一次 Commit Diff（方便事后复盘审查）
  // Fall back to the most recent commit touching these files when working tree is clean
  let fallbackLatestCommit = false;
  if (sections.length === 0 && changedSummaries.length === 0) {
    const lastCommitDiff = await _execGitAsync(effectiveRoot, [
      "--literal-pathspecs", "log",
      "-n",
      "1",
      "--no-color",
      "--stat",
      "--patch",
      "--unified=3",
      ...pathArgs,
    ]);
    if (lastCommitDiff.trim()) {
      fallbackLatestCommit = true;
      sections.push(`### Latest Commit Changes (git log -n 1 -p)\n\`\`\`diff\n${lastCommitDiff.trim()}\n\`\`\``);
    }
  }

  if (sections.length === 0) {
    return {
      ok: false,
      error: "No Git changes found to review (working tree is clean and no matching commits)",
    };
  }

  let combined = sections.join("\n\n");
  if (combined.length > maxChars) {
    const omitted = combined.length - maxChars;
    combined = `${combined.slice(0, maxChars)}\n\n... [Diff truncated, ~${omitted} chars omitted] ...`;
  }

  return {
    ok: true,
    repoRoot: effectiveRoot,
    repoName: snap.repoName,
    branch: snap.branch || "HEAD",
    isWorktree: snap.isWorktree,
    changedCount: changedSummaries.length,
    filesSummary: changedSummaries.slice(0, 25),
    fallbackLatestCommit,
    diffText: combined,
  };
}

// 规范化任务名为合法简洁的 Git 分支与目录 slug
// Sanitize user task description into a clean, safe Git branch/folder slug
function sanitizeBranchSlug(raw) {
  const rawSegments = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.lock(?=\/|$)/g, "")
    .replace(/\.\.+/g, "-")
    .replace(/[^a-z0-9._/-]+/g, "-")
    .split("/")
    .map((seg) => seg.replace(/^[._-]+|[._-]+$/g, ""))
    .filter(Boolean);
  const joined = rawSegments.join("/").slice(0, 48).replace(/[./_-]+$/g, "").replace(/^[./_-]+/g, "");
  return joined || `task-${Date.now().toString(36).slice(-5)}`;
}

// 兼容读取项目根目录的 orca.yaml / .orca.yaml shared 列表，免重复配置
// Parse optional `shared:` list from orca.yaml / .orca.yaml for zero-config compatibility
function parseOrcaSharedPaths(repoRoot) {
  for (const name of ["orca.yaml", "orca.yml", ".orca.yaml", ".orca.yml"]) {
    const fp = path.join(repoRoot, name);
    if (!fs.existsSync(fp)) continue;
    try {
      const raw = fs.readFileSync(fp, "utf8");
      const lines = raw.split(/\r?\n/);
      const out = [];
      let inShared = false;
      for (const line of lines) {
        if (/^shared\s*:\s*$/.test(line.trim())) {
          inShared = true;
          continue;
        }
        if (inShared) {
          const item = line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/);
          if (item && item[1]) {
            out.push(item[1].trim());
          } else if (/^\S/.test(line)) {
            inShared = false;
          }
        }
      }
      if (out.length > 0) return out;
    } catch {}
  }
  return [];
}

// 空数组明确表示完全隔离。只有用户选择 @orca 时才读取仓库提供的路径。
function linkSharedWorktreeDeps(mainRepoRoot, worktreePath, sharedPaths = DEFAULT_SHARED_WORKTREE_PATHS) {
  if (!Array.isArray(sharedPaths)) return [];
  const candidates = new Set(sharedPaths.flatMap(p => p === "@orca" ? parseOrcaSharedPaths(mainRepoRoot) : [p]));
  const linked = [];
  for (const rel of candidates) {
    if (typeof rel !== "string") continue;
    const parts = rel.trim().replace(/[/\\]+$/, "").split(/[/\\]/);
    if (parts.some(p => !p || p === "." || p === ".." || /^\.git$/i.test(p) || p.includes(":"))) continue;
    const cleanRel = parts.join(path.sep);
    try {
      const src = path.join(fs.realpathSync(mainRepoRoot), cleanRel);
      if (fs.realpathSync(src) !== src) continue;
      const st = fs.lstatSync(src);
      if (!st.isDirectory() && !st.isFile()) continue;
      // 目标路径的任意上级都可能是工作树自带或本轮创建的软链。
      let dst = fs.realpathSync(worktreePath);
      for (const part of parts.slice(0, -1)) {
        dst = path.join(dst, part);
        if (!fs.existsSync(dst)) fs.mkdirSync(dst);
        if (!fs.lstatSync(dst).isDirectory()) throw new Error("Unsafe shared directory");
      }
      dst = path.join(dst, parts.at(-1));
      const linkType = st.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file";
      fs.symlinkSync(src, dst, linkType);
      linked.push(cleanRel);
    } catch {}
  }
  return linked;
}

// 一键派生隔离 Git Worktree + 独立分支 + 自动软链依赖，支持多模型并行零冲突开发
// Create an isolated Git worktree + dedicated branch + shared dependency symlinks for parallel agents
function createIsolatedWorktree({
  repoRoot,
  taskSlug = "",
  harnessId = "agent",
  baseWorktreesDir = "",
  sharedPaths,
  baseHome = HOME,
} = {}) {
  const gitBin = resolveGitBinary();
  if (!gitBin) return { ok: false, error: "Git binary not found on this machine" };

  const startRoot = findGitRoot(repoRoot);
  if (!startRoot) return { ok: false, error: "Target folder is not inside a Git repository" };

  const snap = getRepoGitSnapshot(startRoot, { force: true });
  const mainRoot = snap?.mainRepoRoot || startRoot;
  const repoName = path.basename(mainRoot) || "repo";

  const trimmedTask = String(taskSlug || "").trim();
  const hasExactExistingRef = (cand) => {
    if (!cand || /[\s~^:?*\[\\]|\.\.|\/$|^\/|\.lock$/.test(cand) || cand.startsWith("-")) return "";
    for (const ref of [`refs/heads/${cand}`, `refs/remotes/origin/${cand}`]) {
      try {
        execFileSync(gitBin, ["-C", mainRoot, "show-ref", "--verify", "--quiet", ref], {
          timeout: 1500,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return ref;
      } catch {}
    }
    return "";
  };

  const matchedExistingRef = hasExactExistingRef(trimmedTask);
  const rawSlug = sanitizeBranchSlug(taskSlug);
  const branch = matchedExistingRef
    ? trimmedTask
    : rawSlug.includes("/")
      ? rawSlug
      : `${sanitizeBranchSlug(harnessId)}/${rawSlug}`;
  const dirLeaf = `${repoName}-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`.replace(/-+/g, "-");

  const wtContainer =
    normalizePath(baseWorktreesDir) ||
    path.join(baseHome || HOME, ".multi-harness-hub", "worktrees", repoName);
  let wtPath = path.join(wtContainer, dirLeaf);
  if (fs.existsSync(wtPath)) {
    wtPath = `${wtPath}-${Date.now().toString(36).slice(-4)}`;
  }

  try {
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  // 若同名本地分支或远程 origin 分支已存在则直接检出跟踪，否则基于当前 HEAD 新建分支
  // Check whether target local or remote branch already exists; checkout existing or create with -b
  let localBranchExists = false;
  let remoteBranchExists = false;
  try {
    execFileSync(gitBin, ["-C", mainRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"],
    });
    localBranchExists = true;
  } catch {
    try {
      execFileSync(gitBin, ["-C", mainRoot, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
        timeout: 1500,
        stdio: ["ignore", "pipe", "pipe"],
      });
      remoteBranchExists = true;
    } catch {}
  }

  try {
    const args = localBranchExists
      ? ["-C", mainRoot, "worktree", "add", wtPath, branch]
      : remoteBranchExists
        ? ["-C", mainRoot, "worktree", "add", "--track", "-b", branch, wtPath, `origin/${branch}`]
        : ["-C", mainRoot, "worktree", "add", "-b", branch, wtPath];
    execFileSync(gitBin, args, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return {
      ok: false,
      error: String(err?.stderr || err?.message || err).trim() || "Failed to create Git worktree",
    };
  }

  const linkedDeps = linkSharedWorktreeDeps(mainRoot, wtPath, sharedPaths);
  try {
    recordWorktreePlacement(wtPath, mainRoot, { branch, harnessId }, baseHome);
  } catch {}
  invalidateGitCache();

  return {
    ok: true,
    mainRepoRoot: mainRoot,
    worktreePath: normalizePath(wtPath),
    branch,
    linkedDeps,
  };
}

// 每次单独分配空列表。仓库已找到但状态暂不可读时，保留仓库路径。
function emptyProjectGitRadar(repoRoot = "") {
  return {
    hasGit: false,
    repoRoot,
    branch: "",
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    totalAdded: 0,
    totalDeleted: 0,
    worktrees: [],
    files: [],
  };
}

// 只统计当前项目的 Git 改动，独立子项目单独计算。
function getProjectGitRadar(projectPath, { force = false, excludedChildRoots = [] } = {}) {
  const normProj = normalizePath(projectPath);
  const repoRoot = normProj && fs.existsSync(normProj) ? findGitRoot(normProj) : "";
  if (!repoRoot) return emptyProjectGitRadar();

  const isCI = process.platform === "darwin" || process.platform === "win32";
  // 按当前操作系统大小写规则生成用于前缀比对的规范化路径字符串
  const toCmp = (p) => (isCI ? normalizePath(p).toLowerCase() : normalizePath(p)).replace(/[\\/]+$/, "");
  const cmpProj = toCmp(normProj);
  const exclNorm = (Array.isArray(excludedChildRoots) ? excludedChildRoots : [])
    .map((p) => toCmp(p))
    .filter((p) => p && p !== cmpProj && p.startsWith(cmpProj + path.sep))
    .sort();
  // 判断某路径是否位于已独立拆分为子项目的排除目录内，避免父子项目重复计入改动
  const isExcludedChild = (absPath) => {
    if (exclNorm.length === 0) return false;
    const cmp = toCmp(absPath);
    return exclNorm.some((ex) => cmp === ex || cmp.startsWith(ex + path.sep));
  };

  const cacheKey = exclNorm.length > 0 ? `${normProj}::${exclNorm.join("|")}` : normProj;
  const sig = _gitMetaSignature(repoRoot);
  const now = Date.now();
  const cached = projectRadarCache.get(cacheKey);
  if (!force && cached && cached.sig === sig && now - cached.fetchedAt < REPO_CACHE_TTL_MS) {
    return cached.value;
  }

  const snap = getRepoGitSnapshot(repoRoot, { force });
  if (!snap) return emptyProjectGitRadar(repoRoot);

  // 判断某文件是否严格位于当前聚焦项目目录下且不属于被排除的独立子项目
  const isStrictChildOfProject = (absPath) => {
    const cmp = toCmp(absPath);
    return cmp.startsWith(cmpProj + path.sep) && !isExcludedChild(absPath);
  };

  const dirtyEntries = [];
  // 浅层展开未追踪的新增文件夹，提取其中的具体新增文件供变更雷达展示
  const collectUntrackedDirFiles = (dirPath, depth = 0) => {
    if (depth > 2 || dirtyEntries.length >= 24 || isExcludedChild(dirPath)) return;
    let ents;
    try {
      const expected = path.join(fs.realpathSync(normProj), path.relative(normProj, dirPath));
      if (fs.realpathSync(dirPath) !== expected) return;
      ents = fs.readdirSync(dirPath, { withFileTypes: true });
      if (fs.realpathSync(dirPath) !== expected) return;
    } catch {
      return;
    }
    for (const ent of ents) {
      if (dirtyEntries.length >= 24) break;
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "dist") continue;
      const full = normalizePath(path.join(dirPath, ent.name));
      if (isExcludedChild(full)) continue;
      if (ent.isFile()) {
        try {
          dirtyEntries.push({ absPath: full, code: "U", observed: fs.lstatSync(full, { bigint: true }) });
        } catch { /* 文件已移走，等待下一次刷新。 */ }
      } else if (ent.isDirectory()) {
        collectUntrackedDirFiles(full, depth + 1);
      }
    }
  };

  for (const [absPath, info] of snap.files.entries()) {
    const cmp = toCmp(absPath);
    if (cmp === cmpProj) {
      // 若整个子项目目录自身在父仓库中未追踪（`?? subproject/`），递归展开其内部文件而不把目录本身当成文件行
      if (info.code === "U") collectUntrackedDirFiles(normProj, 0);
      continue;
    }
    if (!isStrictChildOfProject(absPath)) continue;
    let observed;
    try {
      observed = fs.lstatSync(absPath, { bigint: true });
      if (observed.isDirectory()) {
        if (info.code === "U") collectUntrackedDirFiles(absPath, 0);
        continue;
      }
    } catch {
      // Deleted tracked files won't exist on disk; keep them in dirtyEntries so `-deleted` lines still appear
    }
    dirtyEntries.push({ absPath, code: info.code || "M", observed });
  }

  const numstatByPath = new Map();
  const gitBin = resolveGitBinary();
  if (gitBin && dirtyEntries.length > 0) {
    const relScope = path.relative(repoRoot, normProj);
    // 对指定基准提交运行 `git diff --numstat`，累加每个改动文件的新增与删除行数
    const runNumstatAgainst = (baseRef) => {
      const diffArgs = ["-c", "core.quotepath=false", "-C", repoRoot, "diff", "-z", "--numstat", baseRef];
      if (relScope && !relScope.startsWith("..")) {
        diffArgs.push("--", relScope);
      }
      return execFileSync(gitBin, diffArgs, {
        encoding: "utf8",
        timeout: 1200,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    };

    let rawNumstat = "";
    try {
      rawNumstat = runNumstatAgainst("HEAD");
    } catch {
      // Unborn HEAD (brand-new repo before first commit): diff against Git's canonical empty tree SHA
      try {
        rawNumstat = runNumstatAgainst("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
      } catch {}
    }

    if (rawNumstat) {
      const tokens = String(rawNumstat).split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const rec = tokens[i];
        if (!rec) continue;
        const parts = rec.split("\t");
        if (parts.length < 3) continue;
        const add = parts[0] === "-" ? 0 : Math.max(0, parseInt(parts[0], 10) || 0);
        const del = parts[1] === "-" ? 0 : Math.max(0, parseInt(parts[1], 10) || 0);
        let relFile = parts.slice(2).join("\t");
        // In `git diff -z --numstat`, renames have empty path after second tab followed by `oldPath\0newPath\0`
        if (!relFile && i + 2 < tokens.length) {
          relFile = tokens[i + 2] || tokens[i + 1] || "";
          i += 2;
        }
        if (!relFile) continue;
        const abs = normalizePath(path.resolve(repoRoot, relFile));
        numstatByPath.set(abs, { added: add, deleted: del });
      }
    }
  }

  let totalAdded = 0;
  let totalDeleted = 0;
  let richSummaryCount = 0;
  const detailedFiles = [];

  for (const item of dirtyEntries) {
    const fileCls = classifyChangeFile(item.absPath);
    let counts = numstatByPath.get(item.absPath) || { added: 0, deleted: 0 };
    let changedSections = 0;
    // 对新增未追踪文本文件快速统计行数，使其也能呈现真实的绿色新增比例条
    // Count lines for untracked text files (<=128KB) so new files display accurate `+N` bars
    const untracked = item.code === "U";
    const sample = untracked && !fileCls.isRichBinary && !fileCls.isImage && item.observed?.isFile() && detailedFiles.length < 18
      ? readWorkspaceSnapshot(normProj, item.absPath, 128 * 1024, item.observed) : null;
    if (sample && counts.added === 0) {
      const trimmedEof = sample.text.replace(/\r?\n$/, "");
      counts = { added: trimmedEof ? trimmedEof.split(/\r?\n/).length : 0, deleted: 0 };
    }
    // 对二进制富文档（PPTX / DOCX / XLSX / ODF / IPYNB）计算真实段落/幻灯片/单元格增删数
    if (counts.added === 0 && counts.deleted === 0 && (fileCls.isRichBinary || fileCls.ext === "ipynb") && richSummaryCount < 6) {
      const richDelta = summarizeRichFileDelta(item.absPath, repoRoot, item.code);
      if (richDelta) {
        counts = { added: richDelta.added, deleted: richDelta.deleted };
        changedSections = richDelta.changedSections || 0;
        richSummaryCount++;
      }
    }
    totalAdded += counts.added;
    totalDeleted += counts.deleted;

    const relToProj = path.relative(normProj, item.absPath).replace(/\\/g, "/");
    const relDir = path.dirname(relToProj);
    detailedFiles.push({
      path: item.absPath,
      name: path.basename(item.absPath),
      relPath: relToProj,
      relDir: relDir === "." ? "" : relDir,
      code: item.code,
      added: counts.added,
      deleted: counts.deleted,
      category: fileCls.category,
      formatBadge: fileCls.formatBadge,
      subKind: fileCls.subKind,
      unit: fileCls.unit,
      isRichDoc: Boolean(fileCls.isRichBinary || fileCls.isProseText),
      changedSections,
      // 新文件只使用已核验的那份内容，样本被拒绝时也不能按路径重读。
      summary: untracked
        ? (sample ? extractEntrySummary(item.absPath, false, sample.text) : "")
        : extractEntrySummary(item.absPath, false),
      repoRoot,
    });
  }

  detailedFiles.sort((a, b) => b.added + b.deleted - (a.added + a.deleted) || a.name.localeCompare(b.name));

  const radar = {
    hasGit: true,
    repoRoot,
    branch: snap.branch || "HEAD",
    ahead: snap.ahead || 0,
    behind: snap.behind || 0,
    dirtyCount: dirtyEntries.length,
    totalAdded,
    totalDeleted,
    worktrees: (snap.worktrees || []).slice(0, 5),
    files: detailedFiles.slice(0, 60),
  };

  if (projectRadarCache.size > 24) {
    const oldest = projectRadarCache.keys().next().value;
    projectRadarCache.delete(oldest);
  }
  projectRadarCache.set(cacheKey, { sig, fetchedAt: now, value: radar });
  return radar;
}

// 查找本地代码目录已被删除、只剩数据库空记录的失效项目与会话（自动跳过改名目录、Worktree 归属主仓仍存活的会话及运行中会话）
function findOrphanedRecords({ projects = [], sessions = [] } = {}, { baseHome = HOME } = {}) {
  // 判断路径是否属于系统临时目录，避免把临时沙箱会话误判为残留孤儿记录
  const isTempDir = (p) =>
    !p || p === "/tmp" || p === "/private/tmp" || p.startsWith("/tmp/") || p.startsWith("/private/tmp/");

  // 优先应用重命名路径映射表将历史旧路径解析为当前最新磁盘路径
  const resolveRemappedPath = (rawPath) =>
    applyPathRemaps(rawPath, baseHome) || normalizePath(rawPath);

  // 检查已清理的隔离 Worktree 是否仍拥有存活的主仓库，避免误删有效分支对话
  const hasSurvivingPlacementParent = (norm) => {
    const mainRepo = lookupWorktreePlacement(norm, baseHome);
    return Boolean(mainRepo && fs.existsSync(resolveRemappedPath(mainRepo)));
  };

  const orphanedProjects = [];
  const orphanedProjIds = new Set();

  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || p.isVirtual) continue;
    const projSessions = Array.isArray(p.sessions) ? p.sessions : [];
    if (projSessions.some((s) => s?.activityState === "running" || s?.activityState === "needs_you")) {
      continue;
    }
    const unifiedLivePath = p.path ? resolveRemappedPath(p.path) : "";
    if (unifiedLivePath && fs.existsSync(unifiedLivePath)) {
      continue;
    }
    const backingList = Array.isArray(p.backingProjects) && p.backingProjects.length > 0 ? p.backingProjects : [p];
    for (const bp of backingList) {
      if (String(bp.rawId || "").startsWith("ws:")) continue;
      const norm = resolveRemappedPath(bp.path || p.path);
      if (!norm || isTempDir(norm)) continue;
      if (norm.includes("/.codex/.chatgpt-projects/") || norm.includes("\\.codex\\.chatgpt-projects\\")) {
        continue;
      }
      if (!fs.existsSync(norm) && !hasSurvivingPlacementParent(norm)) {
        orphanedProjIds.add(p.id);
        if (bp.id) orphanedProjIds.add(bp.id);
        const bpSessions = projSessions.filter((s) => {
          if (bp.harness && bp.harness !== "hub" && s.harness !== bp.harness) return false;
          const sNorm = resolveRemappedPath(s.projectPath || bp.path || p.path);
          return !sNorm || (!fs.existsSync(sNorm) && !hasSurvivingPlacementParent(sNorm));
        });
        orphanedProjects.push({
          id: bp.id || p.id,
          rawId: bp.rawId,
          harness: bp.harness,
          name: bp.name || p.name,
          path: norm,
          sessionCount: bpSessions.length,
          sessions: bpSessions.map((s) => ({
            id: s.id,
            harness: s.harness,
            filePath: s.filePath || "",
          })),
        });
      }
    }
  }

  const orphanedSessions = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || s.activityState === "running" || s.activityState === "needs_you") continue;
    // 独立对话（`CONVERSATIONS`）不绑定工程生命周期，启动时的临时目录删除后绝不误判为失效记录
    if (s.belongsToRealProject === false) continue;
    if (orphanedProjIds.has(s.projectId)) continue;
    const norm = resolveRemappedPath(s.projectPath);
    if (!norm || isTempDir(norm)) continue;
    if (norm.includes("/.codex/.chatgpt-projects/") || norm.includes("\\.codex\\.chatgpt-projects\\")) {
      continue;
    }
    if (!fs.existsSync(norm) && !hasSurvivingPlacementParent(norm)) {
      orphanedSessions.push({
        id: s.id,
        harness: s.harness,
        title: s.title,
        projectPath: norm,
        filePath: s.filePath || "",
      });
    }
  }

  return { orphanedProjects, orphanedSessions };
}

// 解析项目根路径：先应用重命名路径映射，若用户在 `project-topology.json` 中把某个子目录设为了独立项目则优先保留该子目录
function resolveCanonicalProjectRoot(projectPath = "", baseHome = HOME) {
  const norm = applyPathRemaps(projectPath, baseHome) || normalizePath(projectPath);
  if (!norm) return "";
  const topoPath = path.join(baseHome || HOME, ".multi-harness-hub", "project-topology.json");
  if (fs.existsSync(topoPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(topoPath, "utf8"));
      const customs =
        parsed?.customProjects && typeof parsed.customProjects === "object"
          ? Object.values(parsed.customProjects)
          : [];
      const original = normalizePath(projectPath);
      let bestMatch = "";
      let mappedMatch = "";
      for (const entry of customs) {
        const cp = normalizePath(entry?.path || "");
        if (!cp) continue;
        if (hasProjectPrefix(original, cp) &&
            cp.length > bestMatch.length && entry.diskIdentity && matchesProjectDirectory(entry, cp)) bestMatch = cp;
        if (hasProjectPrefix(norm, cp) && cp.length > mappedMatch.length) mappedMatch = cp;
      }
      // 原父项目仍存在时，已搬出的子项目遵循历史映射；重新登记的旧目录保留自己的身份。
      if (mappedMatch && (!bestMatch || (original !== norm && applyPathRemaps(bestMatch, baseHome) === bestMatch))) {
        bestMatch = mappedMatch;
      }
      if (bestMatch) return bestMatch;
    } catch {}
  }
  return resolveMainGitRepoRoot(norm, baseHome) || norm;
}

// 为指定项目计算确定性的共享记忆、协同台账、Studio 制品与任务看板目录路径
function resolveProjectBucketDir(projectPath = "", projectName = "", baseHome = HOME) {
  return projectBucketForRoot(resolveCanonicalProjectRoot(projectPath, baseHome), projectName, baseHome);
}

module.exports = {
  DEFAULT_SHARED_WORKTREE_PATHS,
  resolveGitBinary,
  verifiedWorktreeMain,
  findGitRoot,
  resolveMainGitRepoRoot,
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  resolveWorktreePlacementsPath,
  parsePorcelainStatusZ,
  parseWorktreeListPorcelain,
  getRepoGitSnapshot,
  getProjectGitRadar,
  gitReviewForSession,
  enrichHubDataWithGit,
  enrichDirEntriesWithGit,
  readGitFileAtRef,
  collectGitDiff,
  sanitizeBranchSlug,
  parseOrcaSharedPaths,
  createIsolatedWorktree,
  invalidateGitCache,
  invalidateGitCacheForPath,
  findOrphanedRecords,
};
