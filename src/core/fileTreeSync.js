/**
 * 实时文件系统双向同步、路径重映射（含 Inode 跨目录追踪）与文件语义摘要提取引擎
 * Real-time filesystem read/write sync, transitive path-remap + inode relocation tracker,
 * hierarchical session file tree builder, and instant human-readable file/folder purpose extractor.
 *
 * 设计动机（Why）：
 * 1. 各家 AI 的历史对话 JSONL 日志是不可变的（记录的是当时的旧文件路径）。如果用户在侧边栏、VS Code 资源管理器
 *    或 macOS Finder 中对文件/子文件夹改名、移动嵌套层级，若不做「前缀传递重映射 + Inode (dev:ino) 跨目录寻址」，
 *    旧路径一旦 `existsSync === false` 就会从会话文件树里凭空消失，更无法实时刷新从属目录层级。
 * 2. 面对 `Day01_Ablation_Log.md`、`P01_2017_Transformer.md`、`__init__.py`、`evo_llm/utils` 等中英文混杂命名，
 *    只展示干巴巴的文件名让人每次都要猜文件用途。本模块仅读取文件开头 640 字节（按 `statToken` 缓存，零重复 I/O），
 *    自动提取首行标题 / 模块 Docstring / 常见配置角色说明，让每个文件夹与文件一眼看懂。
 */
"use strict";

const { withoutMarkupComments } = require("./markupText");
const fs = require("node:fs");
const path = require("node:path");
const { hasProjectPrefix, readDirectoryIdentity, remapCustomProjectOnDisk } = require("./projectFolderStore");
const { execFile } = require("node:child_process");
const {
  HOME,
  normalizePath,
  isExistingFile,
  isTooBroadDir,
  removePathWithTrash,
  isStrictSubpath,
} = require("./workspacePaths");
const { buildSessionFileEntries } = require("./sessionFiles");
const { withFileLockSync, atomicWriteTextSync, readJsonStore, isJsonObject } = require("./fileStore");
const { StatCache, statToken, readFileHeadTailUtf8 } = require("./fileChangeCache");

const summaryCache = new StatCache(1024);
const inodeMemory = new Map();
const relocationScanCache = new Map();
const RELOCATION_SCAN_TTL_MS = 1200;

// 在有界 LRU 内存中记住文件路径对应的 `(dev, ino)` 节点指纹，便于外部改名或移动后跨目录寻回
function _rememberInode(key, entry) {
  if (!key || !entry) return;
  if (inodeMemory.has(key)) inodeMemory.delete(key);
  inodeMemory.set(key, entry);
  if (inodeMemory.size > 2048) {
    const oldest = inodeMemory.keys().next().value;
    if (oldest !== undefined) inodeMemory.delete(oldest);
  }
}

const SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".cache",
  ".Trash",
  "dist",
  "build",
]);

// 常见配置文件与标准目录的直观英文用途兜底字典（当文件自身没有顶部注释或标题时直接给出清晰说明）
// Self-explanatory purpose dictionary for common config files and standard engineering directories
const WELL_KNOWN_FILE_SUMMARIES = new Map([
  ["__init__.py", "Python package initializer"],
  ["pyproject.toml", "Python project & dependency config"],
  ["uv.lock", "Locked Python dependency versions"],
  ["requirements.txt", "Python package requirements"],
  ["setup.py", "Python packaging & setup script"],
  ["package.json", "Node project & scripts manifest"],
  ["package-lock.json", "Locked NPM dependency versions"],
  ["pnpm-lock.yaml", "Locked PNPM dependency versions"],
  ["yarn.lock", "Locked Yarn dependency versions"],
  ["tsconfig.json", "TypeScript compiler configuration"],
  ["jsconfig.json", "JavaScript language service config"],
  [".gitignore", "Git ignored file patterns"],
  [".editorconfig", "Cross-editor formatting rules"],
  [".env.example", "Environment variable template"],
  ["dockerfile", "Docker container image definition"],
  ["docker-compose.yml", "Docker multi-container orchestration"],
  ["makefile", "Make build automation rules"],
  ["license", "Open-source software license"],
  ["agents.md", "AI agent workspace instructions"],
  ["claude.md", "Claude project instructions & memory"],
  ["context.md", "Project domain & context conventions"],
  ["shared_memory.md", "Cross-model unified shared memory"],
  ["extensions.json", "Recommended VS Code extensions"],
  ["settings.json", "Editor & workspace configuration"],
  ["launch.json", "VS Code debugger launch config"],
  ["tasks.json", "VS Code automated tasks config"],
]);

const WELL_KNOWN_DIR_SUMMARIES = new Map([
  [".vscode", "VS Code workspace settings"],
  [".github", "GitHub workflows & templates"],
  ["src", "Core source code directory"],
  ["core", "Core engine modules"],
  ["providers", "Multi-harness provider adapters"],
  ["services", "Workbench coordination & UI services"],
  ["ui", "Webview HTML template builders"],
  ["media", "Frontend scripts, icons & stylesheets"],
  ["mcp", "Built-in MCP protocol server"],
  ["daemon", "Local live collaboration daemon"],
  ["scripts", "Build, packaging & deploy scripts"],
  ["test", "Automated unit test suite"],
  ["tests", "Automated test suites"],
  ["docs", "Architecture & user documentation"],
  ["themes", "Color themes & Liquid Glass styles"],
  ["labs", "Experiments & lab notebooks"],
  ["utils", "Shared utility functions"],
  ["data", "Datasets & sample loaders"],
  ["configs", "Runtime configuration presets"],
  ["templates", "Document & code templates"],
  ["concepts", "Core concepts & derivations"],
  ["artifacts", "Generated session artifacts & reports"],
]);

// 返回路径重映射账本 `~/.multi-harness-hub/path-remaps.json` 的存储路径
function resolvePathRemapStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "path-remaps.json");
}

// 返回会话手动附加/脱离文件台账 `~/.multi-harness-hub/session-extra-files.json` 的存储路径
function resolveSessionExtraFilesStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "session-extra-files.json");
}

let cachedRemapStore = { filePath: "", sig: "", data: { remaps: {} } };

// 带文件签名缓存读取全局路径改名/移动重映射表
function readPathRemapStore(baseHome = HOME, { forUpdate = false } = {}) {
  const fp = resolvePathRemapStorePath(baseHome);
  const sig = statToken(fp);
  if (!forUpdate && sig === "0") return { remaps: {} };
  if (!forUpdate && cachedRemapStore.filePath === fp && cachedRemapStore.sig === sig) {
    return cachedRemapStore.data;
  }
  const { remaps } = readJsonStore(fp, { remaps: {} }, {
    forUpdate,
    validate: value => isJsonObject(value) && (value.version === undefined || value.version === 1) &&
      isJsonObject(value.remaps) && Object.values(value.remaps).every(entry => typeof entry?.to === "string" && entry.to),
  });
  const data = { remaps };
  cachedRemapStore = { filePath: fp, sig, data };
  return data;
}

// 将裁剪排序后的最新路径重映射规则跨进程原子落盘写回 `path-remaps.json`
function _writePathRemapStore(remaps, baseHome = HOME) {
  const fp = resolvePathRemapStorePath(baseHome);
  const entries = Object.entries(remaps || {})
    .filter(([from, rec]) => from && rec?.to && from !== rec.to)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, 1200);
  const cleanObj = Object.fromEntries(entries);
  const payload = JSON.stringify({ version: 1, remaps: cleanObj }, null, 2) + "\n";
  atomicWriteTextSync(fp, payload);
  cachedRemapStore = { filePath: fp, sig: statToken(fp), data: { remaps: cleanObj } };
}

// 单个改名和整批产出迁移共用相同的路径链折叠规则。
function addRemap(next, from, to) {
  const now = Date.now();
  const sep = path.sep;

  // 1. 更新已有目标落在 oldPath（或其子路径）下的历史映射，保证多次重命名仍然一步到位
  // Fold transitive chains where an earlier target was equal to or nested inside `from`
  for (const [origKey, rec] of Object.entries(next)) {
    const prevTarget = normalizePath(rec?.to || "");
    if (!prevTarget) continue;
    if (prevTarget === from) {
      if (origKey === to) delete next[origKey];
      else next[origKey] = { ...rec, to, updatedAt: now };
    } else if (prevTarget.startsWith(from + sep)) {
      const cascaded = normalizePath(to + prevTarget.slice(from.length));
      if (origKey === cascaded) delete next[origKey];
      else next[origKey] = { ...rec, to: cascaded, updatedAt: now };
    }
  }

  // 2. 若本次把新路径改回曾用旧名，清理反向环路；再写入本次映射
  // Remove reverse self-loops if renamed back, then write the direct mapping
  if (next[to]?.to === from) {
    delete next[to];
  }
  next[from] = { to, updatedAt: now };
}

// 同一批路径只落盘一次。分组保存失败时恢复原映射，其他窗口不能在中间改写台账。
function withFileRemaps(moves, baseHome, commit) {
  const fp = resolvePathRemapStorePath(baseHome);
  return withFileLockSync(fp, () => {
    const { remaps } = readPathRemapStore(baseHome, { forUpdate: true });
    const next = { ...remaps };
    for (const { from, to, key } of moves) {
      addRemap(next, from, to);
      next[from].sessionKey = key;
    }
    let saved = false;
    try {
      return commit(() => {
        _writePathRemapStore(next, baseHome);
        saved = true;
      });
    } catch (error) {
      if (saved) _writePathRemapStore(remaps, baseHome);
      throw error;
    } finally {
      invalidateRelocationScanCache();
    }
  });
}

// 记录文件或文件夹重命名/移动映射，自动合并传递链（A->B 且 B->C => A->C）及子目录前缀级联
// Persist a file or folder rename/move rule, folding transitive chains and directory-prefix cascades
// 记录路径变更及目录身份，供后续刷新识别迁移。
function recordPathRemap(oldPath, newPath, baseHome = HOME, expectedIdentity = "", sourceIdentity = expectedIdentity) {
  const from = normalizePath(oldPath);
  const to = normalizePath(newPath);
  if (!from || !to || from === to) return false;

  const fp = resolvePathRemapStorePath(baseHome);
  return withFileLockSync(fp, () => {
    if (expectedIdentity && readDirectoryIdentity(to) !== expectedIdentity) return false;
    const store = readPathRemapStore(baseHome, { forUpdate: true });
    const next = { ...store.remaps };
    addRemap(next, from, to);

    // 3. 同步更新内存中的 Inode 索引锚点
    // Refresh in-memory inode tracking entries under the renamed prefix
    try {
      const st = fs.statSync(to);
      const existing = inodeMemory.get(from);
      const info = {
        dev: st.dev,
        ino: st.ino,
        searchRoot: existing?.searchRoot || path.dirname(to),
      };
      _rememberInode(from, info);
      _rememberInode(to, info);
    } catch {}

    // 在拓扑锁内确认源和目标归属后才发布跨窗口映射，避免迟到事件影响同名新项目。
    const persist = () => _writePathRemapStore(next, baseHome);
    if (fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()) {
      if (remapCustomProjectOnDisk(from, to, baseHome, expectedIdentity, persist, sourceIdentity) === null) return false;
    } else {
      persist();
    }
    invalidateRelocationScanCache();
    return true;
  });
}

// 按精确路径或最长父目录前缀解析改名映射（最多串联 4 跳，防止手工修改映射文件时遗漏多跳路径）
function applyPathRemaps(rawPath, baseHome = HOME) {
  let cur = normalizePath(rawPath);
  if (!cur) return "";
  const { remaps } = readPathRemapStore(baseHome);
  const keys = Object.keys(remaps);
  if (keys.length === 0) return cur;

  const sep = path.sep;
  for (let hop = 0; hop < 4; hop++) {
    if (remaps[cur]?.to) {
      const next = normalizePath(remaps[cur].to);
      if (!next || next === cur) break;
      cur = next;
      continue;
    }
    let bestPrefix = "";
    let bestTarget = "";
    for (const k of keys) {
      if (cur.startsWith(k + sep) && k.length > bestPrefix.length) {
        bestPrefix = k;
        bestTarget = remaps[k]?.to || "";
      }
    }
    if (bestPrefix && bestTarget) {
      const next = normalizePath(bestTarget + cur.slice(bestPrefix.length));
      if (!next || next === cur) break;
      cur = next;
    } else {
      break;
    }
  }
  return cur;
}

// 清空基于目录 Inode 的短期搬迁扫描缓存
function invalidateRelocationScanCache() {
  relocationScanCache.clear();
}

// 确定用于 Inode 搬迁扫描的最优起始根目录（优先项目根目录，否则向上回退最多 4 层存活父目录）
function _resolveSearchRoot(rawPath, projectPath = "") {
  const projNorm = normalizePath(projectPath);
  if (projNorm && fs.existsSync(projNorm)) return projNorm;
  let cur = normalizePath(path.dirname(rawPath));
  let steps = 0;
  while (cur && steps < 4) {
    if (fs.existsSync(cur)) return cur;
    const parent = normalizePath(path.dirname(cur));
    if (!parent || parent === cur) break;
    cur = parent;
    steps++;
  }
  return "";
}

// 在限定根目录内做轻量有界扫描（深度<=5、文件数<=1800），构建 `dev:ino -> 当前路径` 索引，
// 用于捕获用户在 macOS Finder 或终端里直接改名、拖拽移动文件到新子文件夹的操作
// Bounded inode directory scanner so external Finder / `mv` renames & subfolder moves auto-relocate seamlessly
function _scanRootInodes(searchRoot) {
  const root = normalizePath(searchRoot);
  if (!root || !fs.existsSync(root)) return new Map();
  const now = Date.now();
  const cached = relocationScanCache.get(root);
  if (cached && now - cached.scannedAt < RELOCATION_SCAN_TTL_MS) {
    return cached.byInode;
  }

  const byInode = new Map();
  let visited = 0;
  // 在限定深度与节点数上限内递归扫描目录，按 `(dev, ino)` 寻回被移动或改名的文件
  const walk = (dir, depth) => {
    if (depth > 5 || visited > 1800) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited > 1800) break;
      const name = ent.name;
      if (!name || SCAN_SKIP_DIRS.has(name)) continue;
      if (name.startsWith(".") && name !== ".vscode" && name !== ".github") continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        visited++;
        if (st.ino && st.dev) {
          byInode.set(`${st.dev}:${st.ino}`, normalizePath(full));
        }
        if (ent.isDirectory() && !ent.isSymbolicLink()) {
          walk(full, depth + 1);
        }
      } catch {}
    }
  };

  walk(root, 0);
  if (relocationScanCache.has(root)) relocationScanCache.delete(root);
  relocationScanCache.set(root, { scannedAt: now, byInode });
  if (relocationScanCache.size > 64) {
    const oldest = relocationScanCache.keys().next().value;
    if (oldest !== undefined) relocationScanCache.delete(oldest);
  }
  return byInode;
}

// 解析会话引用的历史文件路径：先查改名映射表，若在 Finder 或终端里被直接移动则通过文件 Inode 找回新位置
function resolveTrackedFilePath(rawPath, { sessionKey, projectPath = "", baseHome = HOME } = {}) {
  const orig = normalizePath(rawPath);
  if (!orig) return "";

  const mapped = applyPathRemaps(orig, baseHome);
  // 迁移后其他会话可能再次在旧路径创建同名文件，只有原会话继续沿历史映射查找。
  if (sessionKey && mapped !== orig && isExistingFile(orig)) {
    const owner = readPathRemapStore(baseHome).remaps[orig]?.sessionKey;
    if (owner && owner !== sessionKey) return orig;
  }
  if (isExistingFile(mapped)) {
    try {
      const st = fs.statSync(mapped);
      const searchRoot = _resolveSearchRoot(mapped, projectPath);
      const info = { dev: st.dev, ino: st.ino, searchRoot };
      _rememberInode(orig, info);
      if (mapped !== orig) {
        _rememberInode(mapped, info);
      }
    } catch {}
    return mapped;
  }

  // 若旧路径刚在外部（例如 Finder 中改名或拖进子目录）发生变更，利用记录过的 (dev, ino) 瞬时找回新位置
  // Relocate via cached (dev, ino) when user renames or drags a file into a new subfolder in Finder
  const known = inodeMemory.get(mapped) || inodeMemory.get(orig);
  if (known && known.dev && known.ino) {
    const searchRoot = _resolveSearchRoot(mapped, projectPath) || known.searchRoot;
    if (searchRoot) {
      const byInode = _scanRootInodes(searchRoot);
      const relocated = byInode.get(`${known.dev}:${known.ino}`);
      if (relocated && isExistingFile(relocated)) {
        recordPathRemap(orig, relocated, baseHome);
        return relocated;
      }
    }
  }

  return "";
}

/* ---- 会话内手动附加/拖入与拖出脱离的文件及目录台账 / Per-session attached & detached files/folders ledger ---- */

// 读取会话手动附加或拖出脱离的文件映射总表
function readSessionExtraFilesMap(baseHome = HOME, { forUpdate = false } = {}) {
  const fp = resolveSessionExtraFilesStorePath(baseHome);
  const paths = value => Array.isArray(value) && value.every(item => typeof item === "string");
  return readJsonStore(fp, {}, {
    forUpdate,
    validate: data => isJsonObject(data) && (!forUpdate || Object.entries(data).every(([key, value]) =>
      key === "__hidden" ? isJsonObject(value) && Object.values(value).every(paths) : paths(value))),
  });
}

// 在跨进程文件锁保护下完成会话附加/脱离文件映射总表的完整「读取 → 变更 → 原子落盘」，杜绝多窗口并发覆盖
function _mutateSessionExtraFilesMap(baseHome = HOME, mutatorFn) {
  const fp = resolveSessionExtraFilesStorePath(baseHome);
  return withFileLockSync(fp, () => {
    const map = readSessionExtraFilesMap(baseHome, { forUpdate: true });
    const res = mutatorFn(map);
    atomicWriteTextSync(fp, JSON.stringify(map, null, 2) + "\n");
    return res;
  });
}

// 保存用户选中的原路径。目录持续关联后续子项，不把导入时的一批文件当成完整目录。
function recordSessionExtraFiles(sessionKey, targetPaths, baseHome = HOME) {
  const key = String(sessionKey || "").trim();
  const paths = targetPaths.map(p => normalizePath(p)).filter(Boolean);
  if (!key || !paths.length) return;

  _mutateSessionExtraFilesMap(baseHome, (map) => {
    const prev = Array.isArray(map[key]) ? [...map[key]] : [];
    const hiddenMap =
      map.__hidden && typeof map.__hidden === "object" && !Array.isArray(map.__hidden)
        ? { ...map.__hidden }
        : {};
    const prevHidden = Array.isArray(hiddenMap[key]) ? hiddenMap[key] : [];

    map[key] = [...new Set([...prev, ...paths])];

    if (prevHidden.length > 0) {
      // 重新关联某个子项不能解除整个上级目录的排除。
      hiddenMap[key] = prevHidden.filter(h => !paths.some(p => hasProjectPrefix(applyPathRemaps(h, baseHome), p)));
      map.__hidden = hiddenMap;
    }
  });
}

// 将文件或文件夹从指定会话列表中拖出脱离（不删除磁盘原文件，同时记录排除规则使历史 JSONL 引用也可干净移出）
// Detach a file or folder from a session's file tree without deleting it on disk (works for both manually added and log-derived paths).
function detachSessionFile(sessionKey, targetPath, baseHome = HOME) {
  const key = String(sessionKey || "").trim();
  const norm = normalizePath(targetPath);
  if (!key || !norm) return { ok: false, error: "Missing sessionKey or targetPath" };

  const sep = path.sep;
  _mutateSessionExtraFilesMap(baseHome, (map) => {
    const prev = Array.isArray(map[key]) ? map[key] : [];
    map[key] = prev.filter((p) => {
      const resolved = applyPathRemaps(p, baseHome);
      return (
        p !== norm &&
        !p.startsWith(norm + sep) &&
        resolved !== norm &&
        !resolved.startsWith(norm + sep)
      );
    });

    const hiddenMap =
      map.__hidden && typeof map.__hidden === "object" && !Array.isArray(map.__hidden)
        ? { ...map.__hidden }
        : {};
    const prevHidden = Array.isArray(hiddenMap[key]) ? [...hiddenMap[key]] : [];
    if (!prevHidden.includes(norm)) prevHidden.push(norm);
    hiddenMap[key] = prevHidden;
    map.__hidden = hiddenMap;
  });
  return { ok: true, sessionKey: key, detachedPath: norm };
}

// 获取指定会话手动附加的所有文件与目录当前在磁盘上的真实有效路径列表
function getSessionExtraFiles(sessionKey, { projectPath = "", baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return [];
  const map = readSessionExtraFilesMap(baseHome);
  const rawList = Array.isArray(map[key]) ? map[key] : [];
  const resolved = [];
  for (const p of rawList) {
    const hitFile = resolveTrackedFilePath(p, { sessionKey, projectPath, baseHome });
    if (hitFile) {
      resolved.push(hitFile);
      continue;
    }
    const mappedDir = applyPathRemaps(p, baseHome);
    try {
      if (mappedDir && fs.existsSync(mappedDir) && fs.statSync(mappedDir).isDirectory()) {
        resolved.push(mappedDir);
      }
    } catch {}
  }
  return resolved;
}

// 获取指定会话已被用户手动移除脱离（但保留在磁盘上）的路径排除集合
function _getSessionDetachedSet(sessionKey, baseHome = HOME) {
  const key = String(sessionKey || "").trim();
  if (!key) return [];
  const map = readSessionExtraFilesMap(baseHome);
  const raw = Array.isArray(map.__hidden?.[key]) ? map.__hidden[key] : [];
  return raw.map((p) => applyPathRemaps(p, baseHome)).filter(Boolean);
}

// 供三大适配器共用的重映射缓存签名与会话文件列表收口函数，消除三处重复遍历模板
// Shared remap signature & tracked session-file finalizer across Antigravity, Codex, and Claude providers
function sessionFilesRemapSig(baseHome = HOME) {
  return `${statToken(resolvePathRemapStorePath(baseHome))}|${statToken(
    resolveSessionExtraFilesStorePath(baseHome)
  )}`;
}

// 合并会话日志中的编辑/读取文件、手动拖入文件与脱离排除列表，生成最终展示在侧栏的会话文件清单
function finalizeSessionFiles({
  sessionKey,
  rawEdited = [],
  rawRead = [],
  fixedEdited = [],
  projectPath = "",
  baseHome = HOME,
} = {}) {
  const edited = new Set(fixedEdited);
  const readSet = new Set();
  const relocated = new Set();
  for (const p of rawEdited) {
    const hit = resolveTrackedFilePath(p, { sessionKey, projectPath, baseHome });
    if (hit) edited.add(hit);
    if (hit && hit !== normalizePath(p)) relocated.add(hit);
  }
  for (const p of rawRead) {
    const hit = resolveTrackedFilePath(p, { sessionKey, projectPath, baseHome });
    if (hit) readSet.add(hit);
  }

  const extraDirs = [];
  const linked = new Set();
  if (sessionKey) {
    for (const extra of getSessionExtraFiles(sessionKey, { projectPath, baseHome })) {
      try {
        if (fs.existsSync(extra) && fs.statSync(extra).isDirectory()) {
          extraDirs.push(extra);
          continue;
        }
      } catch {}
      linked.add(extra);
    }
  }

  const detached = sessionKey ? _getSessionDetachedSet(sessionKey, baseHome) : [];
  const sep = path.sep;
  // 判断文件路径是否已被移出当前会话关联的主目录树
  const isDetached = p => !linked.has(p) && detached.some(d => hasProjectPrefix(p, d));

  if (detached.length > 0) {
    for (const p of Array.from(edited)) if (isDetached(p)) edited.delete(p);
    for (const p of Array.from(readSet)) if (isDetached(p)) readSet.delete(p);
  }

  const entries = buildSessionFileEntries(edited, readSet, projectPath, 60, linked);
  for (const file of entries) if (relocated.has(file.path)) file.relocated = true;
  for (const dirPath of extraDirs) {
    const base = normalizePath(projectPath);
    const relGroup =
      base && dirPath.startsWith(base + sep)
        ? path.relative(base, dirPath).replace(/\\/g, "/")
        : path.basename(dirPath);
    entries.push({
      name: path.basename(dirPath),
      path: dirPath,
      ext: "",
      isDir: true,
      linked: true,
      excludedPaths: detached.filter(d => d.startsWith(dirPath + sep)),
      kind: "linked",
      group: relGroup,
    });
  }
  return entries;
}

/* ---- 640 字节极速语义摘要提取器（让每个文件与文件夹一眼看懂） / Fast 640-byte semantic purpose extractor ---- */

// 清洗并截断提取出的单行文件用途摘要（去除装饰符号、版权样板与重复文件名，控制在 34 字以内）
function _cleanSummaryLine(raw, fileBaseName = "") {
  let s = withoutMarkupComments(String(raw || ""))
    .replace(/^#+\s*/, "")
    .replace(/^\*\s+/, "")
    .replace(/^\/\/+\s*/, "")
    .replace(/`+/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    // 去掉标题前装饰性 Emoji，保留清爽中英文核心语义
    // Strip leading decorative emojis to keep sidebar tags clean and high-signal
    .replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\s·—\-:：]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!s) return "";
  // 过滤无实质语义的样板行 / Skip non-descriptive boilerplate lines
  if (
    /^(?:use strict|set -[euo]|coding[:=]|-\*-|eslint|prettier|@ts-|copyright|spdx-license)/i.test(s)
  ) {
    return "";
  }
  // 若摘要仅仅重复了文件名本身，则不冗余展示 / Avoid repeating the exact filename
  const stem = fileBaseName.replace(/\.[^.]+$/, "").toLowerCase();
  if (s.toLowerCase() === fileBaseName.toLowerCase() || s.toLowerCase() === stem) {
    return "";
  }
  // 截断冗余的副标题后缀，保持侧边栏单行清爽精炼（最多 34 字符）
  // Keep concise (<= 34 chars) so sidebar rows stay crisp at a single glance
  s = s.replace(/\s*[（(][^）)]{14,}[）)]\s*$/, "").trim();
  if (s.length > 34) {
    s = `${s.slice(0, 33).trim()}…`;
  }
  return s;
}

// 安全读取文本文件开头的一小段 UTF-8 片段（遇到含 NUL 字节的二进制文件直接跳过）
function _readHeadUtf8(filePath, maxBytes = 680) {
  const slice = readFileHeadTailUtf8(filePath, maxBytes, 0);
  if (!slice || !slice.head || slice.head.includes("\0")) return "";
  return slice.head;
}

// 从文件头部内容（Markdown 标题、代码顶部注释或 package.json description）提取一句话用途摘要
function _extractSummaryFromFileContent(filePath, baseName, ext, snapshot) {
  const head = snapshot === undefined ? _readHeadUtf8(filePath, 720) : snapshot.slice(0, 720);
  if (!head) return "";

  if (baseName.toLowerCase() === "package.json") {
    try {
      const full = JSON.parse(snapshot ?? fs.readFileSync(filePath, "utf8"));
      if (typeof full?.description === "string" && full.description.trim()) {
        return _cleanSummaryLine(full.description, baseName);
      }
    } catch {}
  }

  const lines = withoutMarkupComments(head)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);

  // 1. Markdown：优先取首个一级/二级标题，其次取首段说明文字
  // Markdown: prefer first `#` heading, else first descriptive bullet/sentence
  if (ext === "md" || ext === "mdx") {
    for (const raw of lines) {
      const t = raw.trim();
      if (!t || t === "---") continue;
      if (t.startsWith("#")) {
        const cleaned = _cleanSummaryLine(t, baseName);
        if (cleaned) return cleaned;
      }
    }
    for (const raw of lines.slice(0, 8)) {
      const t = raw.trim();
      if (!t || t.startsWith("---") || t.startsWith(">") || t.startsWith("|")) continue;
      const cleaned = _cleanSummaryLine(t, baseName);
      if (cleaned) return cleaned;
    }
    return "";
  }

  // 2. Python：支持顶部 `"""..."""` / `'''...'''` 模块 docstring 或顶部 `#` 注释
  // Python: extract module docstring (`"""..."""`) or top `#` comment
  if (ext === "py") {
    let inDoc = "";
    for (const raw of lines.slice(0, 14)) {
      const t = raw.trim();
      if (!t || t.startsWith("#!")) continue;
      if (!inDoc && (t.startsWith('"""') || t.startsWith("'''"))) {
        const delim = t.slice(0, 3);
        const rest = t.slice(3).replace(new RegExp(`${delim}\\s*$`), "").trim();
        if (rest) {
          const cleaned = _cleanSummaryLine(rest, baseName);
          if (cleaned) return cleaned;
        }
        if (!t.slice(3).includes(delim)) inDoc = delim;
        continue;
      }
      if (inDoc) {
        if (t.includes(inDoc)) {
          const before = t.split(inDoc)[0].trim();
          const cleaned = _cleanSummaryLine(before, baseName);
          if (cleaned) return cleaned;
          break;
        }
        const cleaned = _cleanSummaryLine(t, baseName);
        if (cleaned) return cleaned;
        continue;
      }
      if (t.startsWith("#")) {
        const cleaned = _cleanSummaryLine(t.replace(/^#+\s*/, ""), baseName);
        if (cleaned) return cleaned;
        continue;
      }
      break;
    }
    return "";
  }

  // 3. Shell / TOML / YAML：取顶部首行 `#` 业务说明注释
  // Shell / YAML / TOML: extract top `#` descriptive comment
  if (["sh", "bash", "zsh", "command", "yml", "yaml", "toml"].includes(ext)) {
    for (const raw of lines.slice(0, 10)) {
      const t = raw.trim();
      if (!t || t.startsWith("#!")) continue;
      if (t.startsWith("#")) {
        const cleaned = _cleanSummaryLine(t.replace(/^#+\s*/, ""), baseName);
        if (cleaned) return cleaned;
        continue;
      }
      break;
    }
    return "";
  }

  // 4. JS / TS / CSS / C / Go / Rust / Lean：支持顶部 `/** ... */` 块注释或 `//` / `--` 单行注释
  // JS / TS / CSS / Systems languages: extract top JSDoc block or line comment
  if (
    ["js", "cjs", "mjs", "ts", "tsx", "jsx", "css", "scss", "go", "rs", "c", "cpp", "h", "hpp", "java", "lean"].includes(
      ext
    )
  ) {
    let inBlock = false;
    for (const raw of lines.slice(0, 14)) {
      const t = raw.trim();
      if (!t || t.startsWith("#!")) continue;
      if (!inBlock && (t.startsWith("/*") || t.startsWith("/-"))) {
        inBlock = true;
        const inline = t
          .replace(/^\/\*+\s*/, "")
          .replace(/^\/-\s*/, "")
          .replace(/\*+\/\s*$/, "")
          .replace(/-\/\s*$/, "")
          .trim();
        if (inline) {
          const cleaned = _cleanSummaryLine(inline, baseName);
          if (cleaned) return cleaned;
        }
        if (t.endsWith("*/") || t.endsWith("-/")) inBlock = false;
        continue;
      }
      if (inBlock) {
        if (t.endsWith("*/") || t.endsWith("-/")) {
          const before = t.replace(/\*+\/\s*$/, "").replace(/-\/\s*$/, "").replace(/^\*\s*/, "").trim();
          const cleaned = _cleanSummaryLine(before, baseName);
          if (cleaned) return cleaned;
          break;
        }
        const cleaned = _cleanSummaryLine(t.replace(/^\*\s*/, ""), baseName);
        if (cleaned) return cleaned;
        continue;
      }
      if (t.startsWith("//") || (ext === "lean" && t.startsWith("--"))) {
        const cleaned = _cleanSummaryLine(t.replace(/^(?:\/\/+|--+)\s*/, ""), baseName);
        if (cleaned) return cleaned;
        continue;
      }
      break;
    }
    return "";
  }

  // 5. HTML：提取 <title> 标签内容
  // HTML: extract `<title>` text
  if (ext === "html" || ext === "htm") {
    const m = head.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (m && m[1]) return _cleanSummaryLine(m[1], baseName);
  }

  return "";
}

// 为任意文件或文件夹生成一眼即懂的用途摘要（结果按 statToken 缓存，毫秒级零负担）
// Extract a concise human-readable purpose summary for any file or directory (memoized by statToken)
function extractEntrySummary(targetPath, isDir = false, snapshot) {
  const norm = normalizePath(targetPath);
  if (!norm) return "";
  const baseName = path.basename(norm);
  const lowBase = baseName.toLowerCase();

  if (isDir) {
    const readmePath = path.join(norm, "README.md");
    const initPyPath = path.join(norm, "__init__.py");
    const indexJsPath = path.join(norm, "index.js");
    const sig = `${statToken(norm)}|${statToken(readmePath)}|${statToken(initPyPath)}|${statToken(indexJsPath)}`;
    const hit = summaryCache.get(`dir:${norm}`, sig);
    if (hit !== undefined) return hit;

    let sum = "";
    if (fs.existsSync(initPyPath)) {
      sum = _extractSummaryFromFileContent(initPyPath, baseName, "py");
    }
    if (!sum && fs.existsSync(readmePath)) {
      sum = _extractSummaryFromFileContent(readmePath, baseName, "md");
    }
    if (!sum && fs.existsSync(indexJsPath)) {
      sum = _extractSummaryFromFileContent(indexJsPath, baseName, "js");
    }
    if (!sum && WELL_KNOWN_DIR_SUMMARIES.has(lowBase)) {
      sum = WELL_KNOWN_DIR_SUMMARIES.get(lowBase) || "";
    }
    return summaryCache.set(`dir:${norm}`, sig, sum);
  }

  const ext = path.extname(baseName).replace(/^\./, "").toLowerCase();
  if (typeof snapshot === "string") {
    return _extractSummaryFromFileContent(norm, baseName, ext, snapshot) || WELL_KNOWN_FILE_SUMMARIES.get(lowBase) || "";
  }
  const sig = statToken(norm);
  if (sig === "0") return WELL_KNOWN_FILE_SUMMARIES.get(lowBase) || "";
  const hit = summaryCache.get(`file:${norm}`, sig);
  if (hit !== undefined) return hit;

  let sum = _extractSummaryFromFileContent(norm, baseName, ext);
  if (!sum && WELL_KNOWN_FILE_SUMMARIES.has(lowBase)) {
    sum = WELL_KNOWN_FILE_SUMMARIES.get(lowBase) || "";
  }
  return summaryCache.set(`file:${norm}`, sig, sum);
}

// 为目录列表项批量补齐 `summary` 字段
// Decorate directory entries from `listDirectoryEntries` with human-readable `summary` strings
function decorateEntriesWithSummaries(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return entries;
  return entries.map((e) => ({
    ...e,
    summary: e.summary !== undefined ? e.summary : extractEntrySummary(e.path, Boolean(e.isDir)),
  }));
}

/* ---- 会话代码与材料的真实磁盘 1:1 同构嵌套目录树构建器 / 1:1 Disk-Isomorphic folder -> subfolder -> file tree builder ---- */

// 判断某目录是否为过于宽泛的系统/用户顶层目录（复用 `isTooBroadDir` 单一事实源），避免整盘扫描
function isBroadUserDirectory(dirPath, baseHome = HOME) {
  return isTooBroadDir(dirPath, baseHome);
}

// 扫描具体工程根目录下的真实子目录与文件（限制深度<=5、数量<=220），让侧栏文件树与本地磁盘目录保持一致
function _scanConcreteDiskTree(roots, excluded, maxItems = 220, maxDepth = 5) {
  const dirs = [];
  const files = [];
  let count = 0;
  let truncated = false;

  // 按最大深度与条目上限递归采集工程目录下的真实磁盘子目录与文件
  const walk = (curDir, depth) => {
    if (depth > maxDepth || count >= maxItems) { truncated = true; return; }
    let ents;
    try {
      ents = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (count >= maxItems) { truncated = true; break; }
      const name = ent.name;
      if (!name || name === ".DS_Store" || SCAN_SKIP_DIRS.has(name)) continue;
      if (name.endsWith(".pyc") || name.endsWith(".egg-info")) continue;
      if (name.startsWith(".") && name !== ".vscode" && name !== ".github") continue;

      const full = normalizePath(path.join(curDir, name));
      if (excluded.has(full)) continue;
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        count++;
        dirs.push(full);
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        count++;
        files.push(full);
      }
    }
  };

  for (const dir of roots) walk(dir, 0);
  return { dirs, files, truncated };
}

// 文件归属以当前可打开的真实项目为准，独立会话的启动路径不代表用户登记了该项目。
function sessionFileOwners(projects) {
  const owners = new Map();
  for (const project of projects || []) {
    if (project.isVirtual || !project.canOpenFolder || !project.path) continue;
    for (const session of project.sessions || []) owners.set(session.harness + ":" + session.id, project);
  }
  return owners;
}

// 项目内的会话共用项目根，按相对路径筛选。项目外的独立目录保留自己的层级。
function buildSessionFileHierarchy(files = [], filesRootPath = "", projectRoot = "", enrichLinkedFile) {
  const list = Array.isArray(files) ? files : [];
  const sessionRoot = applyPathRemaps(filesRootPath) || normalizePath(filesRootPath);
  const project = normalizePath(projectRoot);
  const inProject = Boolean(project && (hasProjectPrefix(sessionRoot, project) ||
    list.some(file => file?.path && hasProjectPrefix(file.path, project))));
  const rootNorm = inProject ? project : sessionRoot;

  // 创建统一结构的目录树节点对象（保存子目录映射、文件列表与相对路径键）
  const makeNode = (name, dirPath, relKey) => ({
    name,
    path: dirPath,
    relKey,
    isDir: true,
    isExternalGroup: !dirPath,
    defaultCollapsed: name.startsWith(".") && name !== ".",
    summary: dirPath
      ? extractEntrySummary(dirPath, true)
      : WELL_KNOWN_DIR_SUMMARIES.get(name.toLowerCase()) || "",
    fileCount: 0,
    dirtyCount: 0,
    dirMap: new Map(),
    dirs: [],
    files: [],
  });

  const root = makeNode(rootNorm ? path.basename(rootNorm) : "", rootNorm, "");
  root.isProjectRoot = inProject;

  // 先建立会话已有文件的元数据索引（保留 Git M/A/U 状态与 edited/read 标记）
  // Index session file metadata (Git status, repoRoot, edited/read kind) by normalized disk path
  const byPath = new Map();
  for (const rawFile of list) {
    const fullPath = normalizePath(rawFile?.path);
    if (!fullPath) continue;
    if (!rawFile.isDir && !fs.existsSync(fullPath)) continue;
    byPath.set(fullPath, rawFile);
  }

  // 仅从显式挂载的目录向下扫描。独立工作目录仍保留原有的磁盘镜像。
  const folders = [...byPath.values()].filter(f => f.isDir && fs.existsSync(f.path));
  const excluded = new Set(folders.flatMap(f => f.excludedPaths || []));
  const mirror = !project && !list.some(f => f?.linked) && rootNorm && byPath.size &&
    !isBroadUserDirectory(rootNorm) && fs.existsSync(rootNorm);
  const candidates = folders.map(f => normalizePath(f.path));
  if (mirror) candidates.push(rootNorm);
  const roots = [];
  for (const dir of candidates.sort((a,b) => a.length - b.length)) {
    if (isBroadUserDirectory(dir)) continue;
    const covered = roots.some(parent => hasProjectPrefix(dir, parent) &&
      ![...excluded].some(skip => hasProjectPrefix(skip, parent) && hasProjectPrefix(dir, skip)));
    if (!covered) roots.push(dir);
  }
  const disk = _scanConcreteDiskTree(roots, excluded);
  root.truncated = disk.truncated;
  for (const full of disk.files) {
    if (!byPath.has(full)) {
      const name = path.basename(full);
      const file = { name, path: full, ext: path.extname(name).slice(1).toLowerCase(), kind: "disk" };
      // 目录关联包含其子文件。独立目录中仅为浏览而显示的同级文件不纳入会话审查。
      const folder = folders.find(entry => hasProjectPrefix(full, entry.path));
      if (folder?.linked) file.linked = true;
      byPath.set(full, folder && enrichLinkedFile ? enrichLinkedFile(file) : file);
    }
  }

  // 沿相对路径逐级补齐从项目根到目标文件夹之间的目录树父节点链
  const ensureDirChainUnderRoot = (absDirPath, base = root) => {
    const rel = path.relative(base.path, absDirPath);
    if (!rel || rel === "." || rel.startsWith("..")) return base;
    const segs = rel.split(/[\\/]/).filter(Boolean);
    let cur = base;
    let curDiskPath = base.path;
    let relAcc = "";
    for (const seg of segs) {
      relAcc = relAcc ? `${relAcc}/${seg}` : seg;
      curDiskPath = normalizePath(path.join(curDiskPath, seg));
      if (!cur.dirMap.has(curDiskPath)) {
        cur.dirMap.set(curDiskPath, makeNode(seg, curDiskPath, relAcc));
      }
      cur = cur.dirMap.get(curDiskPath);
    }
    return cur;
  };

  // 外部目录只展开明确关联的那一支，不能借共同上级引入其他项目。
  const external = folders.filter(f => !rootNorm || !hasProjectPrefix(f.path, rootNorm))
    .sort((a,b) => a.path.length - b.path.length);
  const directoryNode = full => {
    if (rootNorm && hasProjectPrefix(full, rootNorm)) return ensureDirChainUnderRoot(full);
    const folder = external.find(f => hasProjectPrefix(full, f.path));
    if (!folder) return null;
    const name = path.basename(folder.path);
    if (!root.dirMap.has(folder.path)) root.dirMap.set(folder.path, makeNode(name, folder.path, name));
    return ensureDirChainUnderRoot(full, root.dirMap.get(folder.path));
  };
  for (const folder of folders) directoryNode(folder.path);
  for (const full of disk.dirs) directoryNode(full);
  for (const [fullPath, rawFile] of byPath.entries()) {
    if (rawFile.isDir) continue;
    const enrichedFile = {
      ...rawFile,
      name: path.basename(fullPath) || rawFile.name,
      path: fullPath,
      summary:
        rawFile.summary !== undefined ? rawFile.summary : extractEntrySummary(fullPath, false),
    };

    const parent = directoryNode(path.dirname(fullPath));
    if (parent) {
      parent.files.push(enrichedFile);
      continue;
    }
    if (mirror && !rawFile.linked) continue;
    if (inProject) {
      if (!root.dirMap.has("external")) root.dirMap.set("external", makeNode("Linked files", "", "external"));
      root.dirMap.get("external").files.push(enrichedFile);
      continue;
    }
    const fileDir = normalizePath(path.dirname(fullPath));
    if (/\/\.gemini\/antigravity\/brain\/[^/]+$/.test(fileDir.replace(/\\/g, "/"))) {
      const artKey = "grp:Artifacts";
      if (!root.dirMap.has(artKey)) {
        root.dirMap.set(artKey, makeNode("Artifacts", fileDir, "Artifacts"));
      }
      root.dirMap.get(artKey).files.push(enrichedFile);
    } else {
      const dirLabel = path.basename(fileDir) || fileDir;
      const extKey = fileDir || `grp:${dirLabel}`;
      if (!root.dirMap.has(extKey)) {
        root.dirMap.set(extKey, makeNode(dirLabel, fileDir, dirLabel));
      }
      root.dirMap.get(extKey).files.push(enrichedFile);
    }
  }

  return finalizeSessionFileTree(root);
}

// 多轮刷新共用自然排序器，避免在文件比较内反复创建语言环境对象。
const treeOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compareTreeEntries = (a, b) => treeOrder.compare(a.name, b.name);

// 原生与合并视图共用排序和统计。来源资料可浏览，其 Git 改动不计入当前会话。
function finalizeSessionFileTree(node) {
  if (node.dirMap) {
    node.dirs = Array.from(node.dirMap.values());
    delete node.dirMap;
  }
  node.dirs.sort(compareTreeEntries);
  node.files.sort(compareTreeEntries);
  node.fileCount = node.files.length;
  node.inheritedCount = 0;
  node.dirtyCount = 0;
  if (node.inherited || node.inheritedFrom) node.containsInherited = true;
  for (const file of node.files) {
    if (file.inheritedFrom) node.containsInherited = true;
    if (file.inherited) node.inheritedCount++;
    else if (file.gitStatus) node.dirtyCount++;
  }
  for (const child of node.dirs) {
    finalizeSessionFileTree(child);
    node.fileCount += child.fileCount;
    node.inheritedCount += child.inheritedCount;
    node.dirtyCount += child.dirtyCount;
    if (child.containsInherited) node.containsInherited = true;
  }
  return node;
}

/* ---- 跨平台磁盘读写操作（重命名 / 新建文件或文件夹 / 移入废纸篓 / 在 Finder 中显示） ---- */

// 获取跨平台系统文件管理器菜单文案（macOS 显示 "Reveal in Finder"，Windows/Linux 显示 "Reveal in File Explorer"）
// Cross-platform OS file manager reveal label
function getRevealInOsLabel(platform = process.platform) {
  if (platform === "darwin") return "Reveal in Finder";
  if (platform === "win32") return "Reveal in File Explorer";
  return "Reveal in File Manager";
}

// 在 macOS Finder / Windows Explorer 中高亮定位指定文件或文件夹
// Reveal and highlight a file or folder in macOS Finder / OS file manager
async function revealInFinder(vscodeApi, targetPath) {
  const norm = normalizePath(targetPath);
  if (!norm || !fs.existsSync(norm)) {
    return { ok: false, error: `Path does not exist on disk: ${targetPath || ""}` };
  }

  if (vscodeApi?.commands?.executeCommand && vscodeApi?.Uri?.file) {
    try {
      await vscodeApi.commands.executeCommand("revealFileInOS", vscodeApi.Uri.file(norm));
      return { ok: true, path: norm, via: "vscode" };
    } catch {}
  }

  if (process.platform === "darwin") {
    return new Promise((resolve) => {
      execFile("/usr/bin/open", ["-R", norm], (err) => {
        resolve(err ? { ok: false, error: err.message } : { ok: true, path: norm, via: "open-R" });
      });
    });
  }
  return { ok: false, error: "Unable to reveal path in OS file manager" };
}

// 真实重命名（或相对路径移动嵌套）磁盘上的文件或文件夹，并立即写入重映射台账同步所有会话视图
// Rename (or relatively re-nest) a file or directory on disk and immediately update path-remap ledger
async function renameFileSystemEntry(vscodeApi, { oldPath, newName, baseHome = HOME } = {}) {
  const src = normalizePath(oldPath);
  if (!src || !fs.existsSync(src)) {
    return { ok: false, error: "Target file or folder no longer exists on disk" };
  }

  const trimmed = String(newName || "").trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return { ok: false, error: "New name cannot be empty" };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, error: "Invalid character in file name" };
  }

  // 支持直接改名（如 `bar.py`）以及带相对子目录的移动改名（如 `subfolder/bar.py` 或 `../bar.py`）以调整从属嵌套关系
  // Support both in-place rename (`bar.py`) and relative subfolder re-nesting (`sub/bar.py` or `../bar.py`)
  const parentDir = path.dirname(src);
  const dest = path.isAbsolute(trimmed)
    ? normalizePath(trimmed)
    : normalizePath(path.resolve(parentDir, trimmed));

  if (!dest || dest === src) {
    return { ok: true, oldPath: src, newPath: src, unchanged: true };
  }
  // 禁止把父目录移动进它自己的子目录导致死循环 / Prevent moving a folder into its own descendant
  if (dest.startsWith(src + path.sep)) {
    return { ok: false, error: "Cannot move a folder inside itself" };
  }

  // 通过真实文件系统节点 `(dev, ino)` 精确判定是否为同一文件的纯大小写改名（兼容区分大小写的 APFS / Linux 卷，杜绝误覆盖同名异大小写文件）
  let isSameInodeCaseRename = false;
  if (src.toLowerCase() === dest.toLowerCase() && fs.existsSync(dest)) {
    try {
      const stSrc = fs.lstatSync(src);
      const stDst = fs.lstatSync(dest);
      isSameInodeCaseRename =
        stSrc.ino > 0 && stSrc.ino === stDst.ino && stSrc.dev === stDst.dev;
    } catch {}
  }

  if (!isSameInodeCaseRename && fs.existsSync(dest)) {
    return { ok: false, error: `"${path.basename(dest)}" already exists at target location` };
  }

  const sourceIdentity = readDirectoryIdentity(src);
  const destParent = path.dirname(dest);
  fs.mkdirSync(destParent, { recursive: true });

  try {
    if (vscodeApi?.workspace?.fs?.rename && vscodeApi?.Uri?.file && !isSameInodeCaseRename) {
      await vscodeApi.workspace.fs.rename(vscodeApi.Uri.file(src), vscodeApi.Uri.file(dest), {
        overwrite: false,
      });
    } else {
      fs.renameSync(src, dest);
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  recordPathRemap(src, dest, baseHome, sourceIdentity ? readDirectoryIdentity(dest) : "", sourceIdentity);
  return {
    ok: true,
    oldPath: src,
    newPath: dest,
    newName: path.basename(dest),
  };
}

// 在指定文件夹内实时新建文件或子文件夹（若关联某条会话则同步挂入该会话文件树）
// Create a new file or subfolder inside `parentDir` on disk
async function createFileSystemEntry(
  vscodeApi,
  { parentDir, name, isDir = false, sessionKey = "", initialContent = "", baseHome = HOME } = {}
) {
  const dir = normalizePath(parentDir);
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, error: "Parent directory does not exist on disk" };
  }
  const clean = String(name || "").trim();
  if (
    !clean ||
    clean === "." ||
    clean === ".." ||
    path.isAbsolute(clean) ||
    clean.split(/[\\/]+/).some((seg) => seg === "..")
  ) {
    return { ok: false, error: "Invalid entry name" };
  }
  const target = normalizePath(path.resolve(dir, clean));
  if (!isStrictSubpath(dir, target)) {
    return { ok: false, error: "Entry path cannot escape parent directory" };
  }
  // 解析已存在祖先目录的真实物理路径，阻止通过项目内指向外部目录的软链接逃逸写入其他工作空间
  try {
    const realRoot = fs.realpathSync(dir);
    let probe = path.dirname(target);
    while (probe && probe !== path.dirname(probe) && !fs.existsSync(probe)) {
      probe = path.dirname(probe);
    }
    if (probe && fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      if (realProbe !== realRoot && !isStrictSubpath(realRoot, realProbe)) {
        return { ok: false, error: "Refusing to create entry through an external directory symlink" };
      }
    }
  } catch (e) {
    return { ok: false, error: e?.message || "Failed to verify target directory boundary" };
  }


  try {
    if (isDir) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.mkdirSync(target);
      if (sessionKey) {
        recordSessionExtraFiles(sessionKey, [target], baseHome);
      }
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const buf = Buffer.from(String(initialContent || ""), "utf8");
      // 本入口只处理本地绝对路径；独占创建避免另一个窗口同名新建时被覆盖。
      fs.writeFileSync(target, buf, { flag: "wx" });
      if (sessionKey) {
        recordSessionExtraFiles(sessionKey, [target], baseHome);
      }
    }
    invalidateRelocationScanCache();
    return { ok: true, path: target, isDir: Boolean(isDir) };
  } catch (err) {
    if (err.code === "EEXIST") return { ok: false, error: `"${path.basename(target)}" already exists` };
    return { ok: false, error: err?.message || String(err) };
  }
}

// 安全删除文件或文件夹（默认优先移入系统废纸篓 Trash，零误删风险）
// Safely delete a file or folder (moves to OS Trash when supported)
async function deleteFileSystemEntry(vscodeApi, { targetPath } = {}) {
  const norm = normalizePath(targetPath);
  if (!norm || !fs.existsSync(norm)) {
    return { ok: false, error: "Target path no longer exists on disk" };
  }
  if (isBroadUserDirectory(norm)) {
    return { ok: false, error: "Refusing to delete broad system or user root directory" };
  }
  try {
    await removePathWithTrash(vscodeApi, norm);
    invalidateRelocationScanCache();
    return { ok: true, path: norm };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// 在目标目录下分配不冲突的新路径（若同名文件/文件夹已存在，自动追加 ` (1)`、` (2)` 后缀防误覆盖）
function allocateUniqueDestPath(targetDir, baseName, isDir = false, reserved = null) {
  const available = file => !reserved?.(file) && !fs.lstatSync(file, { throwIfNoEntry: false });
  let candidate = path.join(targetDir, baseName);
  if (available(candidate)) return normalizePath(candidate);

  const ext = isDir ? "" : path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 1; i <= 99; i++) {
    candidate = path.join(targetDir, `${stem} (${i})${ext}`);
    if (available(candidate)) return normalizePath(candidate);
  }
  return normalizePath(path.join(targetDir, `${stem}-${Date.now()}${ext}`));
}

// 批量拖拽处理引擎（统一覆盖「外部文件/文件夹拖入添加」「内部子目录移入/拖出到上级或根目录」「Alt 按住复制」「挂载到会话」）：
// - mode = "linkSessionOnly": 不移动磁盘文件，直接将已有文件/文件夹关联挂载进目标会话树；
// - mode = "move": 磁盘移动文件或整个目录（同级移动 / 拖出子目录到父目录），并自动写入 recordPathRemap 保持历史对话引用不丢；
// - mode = "copy": 递归复制外部文件或整个目录进目标文件夹（重名自动加 ` (1)` 后缀绝不误覆盖）；
// - mode = "auto": 侧边栏内部拖拽默认 move，从项目外部（如桌面/Finder）拖入默认安全 copy 导入。
// Unified batch drag-and-drop engine handling external file/folder import, internal subfolder move-in / drag-out, Alt-copy, and session attach.
async function transferFileSystemEntries(
  vscodeApi,
  {
    sourcePaths = [],
    targetDir = "",
    targetProjectRoot = "",
    targetSessionKey = "",
    mode = "auto", // "auto" | "move" | "copy" | "linkSessionOnly"
    sourceOrigin = "external", // "internal" | "external"
    baseHome = HOME,
  } = {}
) {
  const cleanSources = Array.from(
    new Set((sourcePaths || []).map((p) => normalizePath(p)).filter(Boolean))
  );
  if (cleanSources.length === 0) {
    return { ok: false, results: [], error: "No valid source files or folders found in drop" };
  }

  const destDir = normalizePath(targetDir);
  const projRoot = normalizePath(targetProjectRoot) || destDir;
  const sep = path.sep;

  // 纯挂载到会话（如将项目内已有文件或独立会话外部材料拖到会话卡片上）
  // Pure session attachment without moving files on disk
  if (mode === "linkSessionOnly" || (!destDir && targetSessionKey)) {
    if (!targetSessionKey) return { ok: false, results: [], error: "Choose a session to link files" };
    const reasons = [];
    const available = cleanSources.filter(src => {
      try {
        const st = fs.statSync(src);
        if (st.isFile() || (st.isDirectory() && !isBroadUserDirectory(src, baseHome))) return true;
        reasons.push(`Choose a specific subfolder or file inside "${src}"`);
      } catch {
        reasons.push(`Cannot access "${src}"`);
      }
      return false;
    });
    recordSessionExtraFiles(targetSessionKey, available, baseHome);
    const results = available.map(src => ({ oldPath: src, newPath: src, action: "attached" }));
    invalidateRelocationScanCache();
    return { ok: results.length > 0, results, error: reasons.join("\n") };
  }

  if (!destDir || !fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) {
    return { ok: false, results: [], error: "Target drop folder does not exist on disk" };
  }

  const results = [];
  const errors = [];

  for (const src of cleanSources) {
    if (!fs.existsSync(src)) {
      errors.push(`Missing source: ${path.basename(src)}`);
      continue;
    }
    const st = fs.statSync(src);
    const isDir = st.isDirectory();
    const baseName = path.basename(src);

    if (isDir && (destDir === src || destDir.startsWith(src + sep))) {
      errors.push(`Cannot move or copy folder "${baseName}" inside itself`);
      continue;
    }

    // Finder 和文件选择器不表达移动意图。仅在侧栏内部明确拖到目录时默认移动。
    const effectiveMode = mode === "auto" ? (sourceOrigin === "internal" ? "move" : "copy") : mode;

    const sameParent = normalizePath(path.dirname(src)) === destDir;
    if (sameParent && effectiveMode === "move") {
      if (targetSessionKey) {
        recordSessionExtraFiles(targetSessionKey, [src], baseHome);
      }
      results.push({ oldPath: src, newPath: src, isDir, action: "attached" });
      continue;
    }

    if (effectiveMode === "copy") {
      const dest = allocateUniqueDestPath(destDir, baseName, isDir);
      try {
        fs.cpSync(src, dest, { recursive: true });
        if (targetSessionKey) {
          recordSessionExtraFiles(targetSessionKey, [dest], baseHome);
        }
        results.push({ oldPath: src, newPath: dest, isDir, action: "copied" });
      } catch (err) {
        errors.push(`${baseName}: ${err?.message || String(err)}`);
      }
      continue;
    }

    // effectiveMode === "move"（含将深层子目录文件/文件夹向上拖出到父目录或项目根目录；严禁把项目根目录本身移出项目边界）
    // Move on disk (including dragging nested files/folders out to a parent/root directory) and cascade path remaps
    if (projRoot && src === projRoot && !isStrictSubpath(projRoot, destDir)) {
      errors.push(`Refusing to move project root "${baseName}" outside its own boundary`);
      continue;
    }
    const dest = normalizePath(path.join(destDir, baseName));
    if (fs.existsSync(dest)) {
      errors.push(`"${baseName}" already exists in "${path.basename(destDir)}"`);
      continue;
    }

    const sourceIdentity = isDir ? readDirectoryIdentity(src) : "";
    try {
      if (vscodeApi?.workspace?.fs?.rename && vscodeApi?.Uri?.file) {
        await vscodeApi.workspace.fs.rename(vscodeApi.Uri.file(src), vscodeApi.Uri.file(dest), {
          overwrite: false,
        });
      } else {
        try {
          fs.renameSync(src, dest);
        } catch (moveErr) {
          if (moveErr && moveErr.code === "EXDEV") {
            fs.cpSync(src, dest, { recursive: true });
            fs.rmSync(src, { recursive: true, force: true });
          } else {
            throw moveErr;
          }
        }
      }
      recordPathRemap(src, dest, baseHome, sourceIdentity ? readDirectoryIdentity(dest) : "", sourceIdentity);
      if (targetSessionKey) {
        recordSessionExtraFiles(targetSessionKey, [dest], baseHome);
      }
      results.push({ oldPath: src, newPath: dest, isDir, action: "moved" });
    } catch (err) {
      errors.push(`${baseName}: ${err?.message || String(err)}`);
    }
  }

  invalidateRelocationScanCache();
  return {
    ok: results.length > 0,
    results,
    error: errors.join("; "),
  };
}

// 排他创建顶层文件或目录，其他批次正在写入的同名项目自动避让。
function createDroppedRoot(parent, name, bytes) {
  const extension = bytes === null ? "" : path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let suffix = 0; ; suffix++) {
    const candidate = path.join(parent, suffix ? `${stem} (${suffix})${extension}` : name);
    try {
      if (bytes === null) fs.mkdirSync(candidate);
      else writeNewDroppedFile(candidate, bytes);
      return candidate;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

// 只删除本次创建但未完整写入的文件。
function writeNewDroppedFile(dest, bytes) {
  const fd = fs.openSync(dest, "wx");
  try {
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    fs.unlinkSync(dest);
    throw error;
  }
}

// 导入和聊天暂存使用相同的内容校验，空文件和缺失数据需要分开处理。
function decodeDroppedFile(base64) {
  if (typeof base64 !== "string" || base64.length % 4 !== 0 || /[^a-zA-Z0-9+/=]/.test(base64) ||
      (base64.includes("=") && !/^={1,2}$/.test(base64.slice(base64.indexOf("="))))) {
    throw new Error("Missing or invalid Base64 file contents");
  }
  return Buffer.from(base64, "base64");
}

function writeUploadedDropEntries({
  targetDir,
  entries = [],
  targetSessionKey = "",
  baseHome = HOME,
} = {}) {
  const destRoot = normalizePath(targetDir);
  try {
    if (!destRoot || !fs.statSync(destRoot).isDirectory()) throw new Error("Expected a directory");
  } catch (error) {
    return { ok: false, written: [], failures: [], error: "Target drop directory does not exist: " + error.message };
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, written: [], failures: [], error: "No dropped entries received" };
  }

  const roots = new Map();
  const written = [];
  const failures = [];
  for (const item of entries) {
    const relPath = typeof item?.relPath === "string" ? item.relPath : "";
    try {
      const segments = relPath.replace(/\\/g, "/").split("/").filter(segment => segment && segment !== ".");
      if (!segments.length || segments.includes("..") || segments.some(segment => path.parse(segment).root)) {
        throw new Error("Invalid dropped path");
      }
      const [name, ...children] = segments;
      const isDir = Boolean(item.isDir);
      const bytes = isDir ? null : decodeDroppedFile(item.base64);
      let dest;
      if (!isDir && !children.length) {
        dest = createDroppedRoot(destRoot, name, bytes);
      } else {
        // The old webview provided only the relative path. Its folder children share the top name.
        const rootKey = Number.isSafeInteger(item.rootIndex) && item.rootIndex >= 0 ? item.rootIndex : name;
        if (!roots.has(rootKey)) roots.set(rootKey, createDroppedRoot(destRoot, name, null));
        dest = roots.get(rootKey);
        for (const child of (isDir ? children : children.slice(0, -1))) {
          dest = path.join(dest, child);
          try {
            fs.mkdirSync(dest);
          } catch (error) {
            if (error.code !== "EEXIST" || !fs.lstatSync(dest).isDirectory()) throw error;
          }
        }
        if (!isDir) {
          dest = path.join(dest, children.at(-1));
          writeNewDroppedFile(dest, bytes);
        }
      }
      written.push({ path: dest, isDir });
      if (targetSessionKey) recordSessionExtraFiles(targetSessionKey, [dest], baseHome);
    } catch (error) {
      failures.push({ path: relPath, error: error.message });
    }
  }

  invalidateRelocationScanCache();
  return {
    ok: written.length > 0,
    written,
    failures,
    error: failures.map(failure => [failure.path, failure.error].filter(Boolean).join(": ")).join("; "),
  };
}

module.exports = {
  resolvePathRemapStorePath,
  readPathRemapStore,
  recordPathRemap,
  withFileRemaps,
  applyPathRemaps,
  resolveTrackedFilePath,
  invalidateRelocationScanCache,
  detachSessionFile,
  sessionFilesRemapSig,
  finalizeSessionFiles,
  extractEntrySummary,
  decorateEntriesWithSummaries,
  isBroadUserDirectory,
  sessionFileOwners,
  buildSessionFileHierarchy,
  finalizeSessionFileTree,
  getRevealInOsLabel,
  revealInFinder,
  renameFileSystemEntry,
  createFileSystemEntry,
  deleteFileSystemEntry,
  allocateUniqueDestPath,
  transferFileSystemEntries,
  writeUploadedDropEntries,
  decodeDroppedFile,
};
