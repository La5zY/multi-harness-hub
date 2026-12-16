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
const { createHash } = require("node:crypto");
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
const { withFileLockSync, isFileLockHeldInProcess, matchesRegularFile, atomicWriteTextSync, readJsonStore, isJsonObject } = require("./fileStore");
const { StatCache, statToken, readFileHeadTailUtf8 } = require("./fileChangeCache");

const summaryCache = new StatCache(1024);
const inodeMemory = new Map();
const relocationScanCache = new Map();
const relocationMismatches = new Map();
const activeMoveTxIds = new Set();
const RELOCATION_SCAN_TTL_MS = 1200;
let diskRevision = 0;
const gitRenames = new Map();

// Git 检出的分支会变。只在本窗口为历史文件建立可撤销的别名，不写全局移动台账或原生聊天。
function setGitFileRenames(baseHome = HOME, renames = new Map()) {
  const previous = gitRenames.get(baseHome);
  if ((previous?.size || 0) === renames.size &&
      [...renames].every(([from, target]) => previous?.get(from)?.to === target.to &&
        previous?.get(from)?.real === target.real)) return false;
  if (renames.size) gitRenames.set(baseHome, renames);
  else gitRenames.delete(baseHome);
  invalidateRelocationScanCache();
  return true;
}

// 所有入口都按「已确认移动 → 可验证的 Git 改名」解析。分支回退、原路径复用和链接替换优先保留原状。
function historicalPath(file, key, baseHome) {
  const mapped = applyPathRemaps(file, baseHome, key);
  const target = gitRenames.get(baseHome)?.get(mapped);
  if (!target) return mapped;
  try {
    if (fs.lstatSync(mapped, { throwIfNoEntry: false })) return mapped;
    // Git 恢复的文件随后又在 Explorer 中移动，仍应指向用户确认的位置。
    const moved = applyPathRemaps(target.to, baseHome, key);
    if (moved !== target.to && !fs.existsSync(target.to)) return moved;
    const real = fs.realpathSync.native(target.to);
    if (real !== target.real || !fs.lstatSync(real).isFile()) return mapped;
    return target.to;
  } catch { return mapped; }
}

// 只在同一卷内按设备、节点和创建时间辨认实体。硬链接或符号链接没有唯一可推断的位置。
function fileIdentity(stat, staged = false) {
  return stat?.ino && stat.birthtimeNs > 0n && !stat.isSymbolicLink() &&
    (stat.isDirectory() || (stat.isFile() && (staged || stat.nlink === 1n)))
    ? [stat.dev, stat.ino, stat.birthtimeNs].join(":") : "";
}

function identityAt(file) {
  try { return fileIdentity(fs.lstatSync(file, { bigint: true })); } catch { return ""; }
}

// 各账户独立缓存最近见过的磁盘身份。只有路径丢失时才计算搜索目录。
function _rememberInode(baseHome, file, identity) {
  if (!identity) return;
  const key = baseHome + "\0" + file;
  if (inodeMemory.has(key)) inodeMemory.delete(key);
  inodeMemory.set(key, identity);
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

// 返回跨项目会话文件移动事务日志 `~/.multi-harness-hub/session-move-tx.pending.json` 的存储路径
function resolvePendingSessionMoveTxPath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "session-move-tx.pending.json");
}

// 将 `BigInt` 磁盘 stat 元数据序列化为可安全落盘的 JSON 对象
function serializeMoveStat(stat) {
  if (!stat) return null;
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ...(stat.ctimeNs !== undefined ? { ctimeNs: String(stat.ctimeNs) } : {}),
  };
}

// 从事务日志 JSON 反序列化 `BigInt` 磁盘 stat 元数据供精确身份比对
function parseMoveStat(raw) {
  if (!raw || typeof raw !== "object") return null;
  try {
    return {
      dev: BigInt(raw.dev),
      ino: BigInt(raw.ino),
      size: BigInt(raw.size),
      mtimeNs: BigInt(raw.mtimeNs),
      ...(raw.ctimeNs !== undefined ? { ctimeNs: BigInt(raw.ctimeNs) } : {}),
    };
  } catch {
    return null;
  }
}

// 标记当前进程内正在执行的移动事务，防止同进程重入读取时提前回滚在途事务
function markActiveMoveTx(txId) {
  if (txId) activeMoveTxIds.add(String(txId));
}

// 解除当前进程内正在执行的移动事务标记
function unmarkActiveMoveTx(txId) {
  if (txId) activeMoveTxIds.delete(String(txId));
}

// 读取已记录的身份失配提示（供调用方/界面向用户展示重新定位提示，不扫描磁盘也不篡改原映射）
function getRelocationMismatches(baseHome = HOME) {
  const prefix = `${baseHome || HOME}\0`;
  const out = [];
  for (const [k, info] of relocationMismatches.entries()) {
    if (k.startsWith(prefix)) out.push({ ...info });
  }
  return out;
}

// 严格比对普通文件的设备、节点、字节大小与修改时间（可选校验 ctime），防止误删被外部句柄追加写入的备份或副本
function matchesUnchangedRegularFile(filePath, expectedStat, { requireCtime = false } = {}) {
  if (!filePath || !expectedStat) return false;
  const current = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!current?.isFile()) return false;
  if (current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) return false;
  if (current.size !== expectedStat.size || current.mtimeNs !== expectedStat.mtimeNs) return false;
  if (requireCtime && expectedStat.ctimeNs !== undefined && current.ctimeNs !== expectedStat.ctimeNs) return false;
  return true;
}

// 三态核验跨项目移动事务的目标提交文件是否已在崩溃前原子落盘：
// 返回 "committed"（确认已提交）、"uncommitted"（确认未提交）或 "unknown"（瞬时读错/损坏，暂无法判定，须保留现场等待重入恢复）
function getMoveTxCommitStatus(tx, baseHome = HOME) {
  if (!tx || typeof tx !== "object") return "uncommitted";
  if (tx.phase === "committed") return "committed";
  // 只有 remaps_saved 落盘后才会调用 saveGroup()；staging/holding 阶段不可能已提交正式记录
  if (tx.phase === "staging" || tx.phase === "holding") return "uncommitted";
  const target = tx.commitTarget;
  if (!target || typeof target !== "object") return "uncommitted";
  if (target.kind === "sessionGroups") {
    const file = target.file || path.join(baseHome || HOME, ".multi-harness-hub", "session-groups.json");
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      return error?.code === "ENOENT" ? "uncommitted" : "unknown";
    }
    if (target.expectedHash && createHash("sha256").update(raw).digest("hex") === target.expectedHash) {
      return "committed";
    }
    try {
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.groups) || !target.targetKey || !Array.isArray(target.sourceKeys)) return "unknown";
      const matched = data.groups.some(
        (group) =>
          group &&
          group.targetKey === target.targetKey &&
          Array.isArray(group.sourceKeys) &&
          target.sourceKeys.every((k) => group.sourceKeys.includes(k)) &&
          (!target.mergedAt || (Number.isSafeInteger(group.lastMerge?.at) && group.lastMerge.at >= target.mergedAt))
      );
      return matched ? "committed" : "uncommitted";
    } catch {
      return "unknown";
    }
  }
  if (target.kind === "projectOverride") {
    const file = target.file || path.join(baseHome || HOME, ".multi-harness-hub", "project-topology.json");
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      return error?.code === "ENOENT" ? "uncommitted" : "unknown";
    }
    try {
      const data = JSON.parse(raw);
      if (!isJsonObject(data)) return "unknown";
      const override = data?.sessionOverrides?.[target.sessionKey];
      if (!override || normalizePath(override.projectPath) !== normalizePath(target.targetProjectPath)) {
        return "uncommitted";
      }
      const matched = !tx.startedAt || !Number.isFinite(override.updatedAt) || override.updatedAt >= tx.startedAt;
      return matched ? "committed" : "uncommitted";
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

// 仅按事务标识与单键增量撤销本事务写入的路径映射（同时兼容旧版 v1 previousRemaps 链式级联增量还原），
// 绝不以旧整表快照覆盖并发窗口写入的无关改名记录；无法判明历史链时标记 ambiguous 保留日志与原件
function _applyRemapUndoDelta(baseHome, tx) {
  const { remaps } = readPathRemapStore(baseHome, { forUpdate: true });
  const next = { ...remaps };
  let changed = false;
  if (isJsonObject(tx?.remapUndo)) {
    for (const [key, delta] of Object.entries(tx.remapUndo)) {
      if (!delta || typeof delta !== "object") continue;
      const cur = next[key];
      if (delta.written === null) {
        if (cur === undefined && isJsonObject(delta.prev)) {
          next[key] = delta.prev;
          changed = true;
        }
      } else if (isJsonObject(delta.written) && cur) {
        const ownedByTx =
          (tx.id && cur.txId && cur.txId === tx.id) ||
          (cur.to === delta.written.to &&
            cur.updatedAt === delta.written.updatedAt &&
            cur.sessionKey === delta.written.sessionKey);
        if (ownedByTx) {
          if (isJsonObject(delta.prev)) next[key] = delta.prev;
          else delete next[key];
          changed = true;
        }
      }
    }
  } else if (Array.isArray(tx?.items)) {
    const prevMap = isJsonObject(tx?.previousRemaps) ? tx.previousRemaps : null;
    const sep = path.sep;
    for (const item of tx.items) {
      if (!item?.from || !item?.to) continue;
      const from = normalizePath(item.from);
      const to = normalizePath(item.to);
      if (!prevMap) {
        // 既无 v2 remapUndo 又无 v1 previousRemaps 时，若存在指向本次目标的链式映射，无法安全推断其先前目标，保留现场
        const hasChained = Object.entries(next).some(([k, rec]) => {
          if (k === from) return false;
          const target = normalizePath(rec?.to || "");
          return target === to || target.startsWith(to + sep);
        });
        if (hasChained) return { changed: false, ambiguous: true };
      }
      const cur = next[from];
      if (cur && normalizePath(cur.to) === to && (!item.key || cur.sessionKey === item.key)) {
        if (prevMap && isJsonObject(prevMap[from])) next[from] = prevMap[from];
        else delete next[from];
        changed = true;
      }
      if (prevMap) {
        // 仅还原被本次移动折叠级联的旧链（如 A->B 经 B->C 折叠为 A->C），保留其他窗口新增的无关改名
        for (const [origKey, prevRec] of Object.entries(prevMap)) {
          if (origKey === from || !isJsonObject(prevRec) || typeof prevRec.to !== "string") continue;
          const prevTarget = normalizePath(prevRec.to);
          let expectedCascaded = "";
          if (prevTarget === from) {
            expectedCascaded = to;
          } else if (prevTarget.startsWith(from + sep)) {
            expectedCascaded = normalizePath(to + prevTarget.slice(from.length));
          }
          if (!expectedCascaded) continue;
          const curChain = next[origKey];
          if (
            curChain &&
            normalizePath(curChain.to) === expectedCascaded &&
            (!prevRec.updatedAt ||
              !curChain.firstMovedAt ||
              curChain.firstMovedAt === prevRec.updatedAt ||
              curChain.firstMovedAt === prevRec.firstMovedAt)
          ) {
            next[origKey] = prevRec;
            changed = true;
          }
        }
        // 还原被本次反向环路删除的旧条目
        if (isJsonObject(prevMap[to]) && normalizePath(prevMap[to].to) === from && next[to] === undefined) {
          next[to] = prevMap[to];
          changed = true;
        }
      }
    }
  }
  if (changed) _writePathRemapStore(next, baseHome);
  return { changed, ambiguous: false };
}

// 确认已提交事务所需的路径映射均已落盘（若崩在写入与恢复间被缺漏则按增量补齐）
function _ensureCommittedRemapDelta(baseHome, tx) {
  if (!isJsonObject(tx?.remapUndo)) return false;
  const { remaps } = readPathRemapStore(baseHome, { forUpdate: true });
  const next = { ...remaps };
  let changed = false;
  for (const [key, delta] of Object.entries(tx.remapUndo)) {
    if (!delta || typeof delta !== "object") continue;
    if (isJsonObject(delta.written) && !next[key]) {
      next[key] = delta.written;
      changed = true;
    }
  }
  if (changed) _writePathRemapStore(next, baseHome);
  return changed;
}

const VALID_MOVE_TX_PHASES = new Set(["staging", "holding", "remaps_saved", "committed"]);

// 校验迁移事务日志必需结构，拒绝把 null、{} 或缺字段残缺对象当成可安全回滚或不存在的日志
function _isValidMoveTxRecord(tx) {
  if (!isJsonObject(tx)) return false;
  if (typeof tx.phase !== "string" || !VALID_MOVE_TX_PHASES.has(tx.phase)) return false;
  if (!Array.isArray(tx.items)) return false;
  return true;
}

// 恢复上次跨项目移动因进程异常退出遗留在 `.hub-move-*` 或事务日志中的未决移动：
// 仅以实际读取 ENOENT 作为无日志依据；任何读错、JSON 损坏、空对象或未知结构均保留现场（deferred: true）等待重试；
// 三态核验目标提交文件：已提交则前滚并仅清理字节/时间未变的备份；暂时无法判断则保留日志、映射与文件等待可重入重试；
// 确认未提交则按事务增量撤销本事务映射并按原路径与副本身份安全回滚，遇到路径复用或外部修改时同时保留两方
function recoverPendingSessionFileMoves(baseHome = HOME) {
  const txPath = resolvePendingSessionMoveTxPath(baseHome);
  const remapPath = resolvePathRemapStorePath(baseHome);
  if (!isFileLockHeldInProcess(remapPath)) {
    let probeRaw;
    try {
      probeRaw = fs.readFileSync(txPath, "utf8");
    } catch (probeErr) {
      if (probeErr?.code === "ENOENT") return { recovered: false, kept: [] };
      return withFileLockSync(remapPath, () => recoverPendingSessionFileMoves(baseHome));
    }
    if (probeRaw !== undefined) {
      return withFileLockSync(remapPath, () => recoverPendingSessionFileMoves(baseHome));
    }
  }
  let rawTxText;
  try {
    rawTxText = fs.readFileSync(txPath, "utf8");
  } catch (readErr) {
    if (readErr?.code === "ENOENT") return { recovered: false, kept: [] };
    return { recovered: false, deferred: true, kept: [], error: "Unreadable pending session move journal" };
  }
  let tx;
  try {
    tx = JSON.parse(rawTxText);
  } catch {
    return { recovered: false, deferred: true, kept: [], error: "Corrupted pending session move journal" };
  }
  if (!_isValidMoveTxRecord(tx)) {
    return { recovered: false, deferred: true, kept: [], error: "Invalid pending session move journal structure" };
  }
  if (tx.id && activeMoveTxIds.has(String(tx.id))) {
    return { recovered: false, kept: [] };
  }
  const kept = [];
  const items = Array.isArray(tx.items) ? tx.items : [];
  const commitStatus = getMoveTxCommitStatus(tx, baseHome);
  if (commitStatus === "unknown") {
    console.warn("Hub deferred session move recovery because commit proof could not be verified:", txPath);
    return { recovered: false, deferred: true, phase: tx.phase || "unknown", kept };
  }
  if (commitStatus === "committed") {
    _ensureCommittedRemapDelta(baseHome, tx);
    for (const item of items) {
      if (!item?.backup) continue;
      const origStat = parseMoveStat(item.stat);
      const copyStat = parseMoveStat(item.copyStat);
      try {
        if (
          origStat &&
          copyStat &&
          matchesUnchangedRegularFile(item.to, copyStat) &&
          matchesUnchangedRegularFile(item.backup, origStat)
        ) {
          fs.unlinkSync(item.backup);
          try {
            fs.rmdirSync(path.dirname(item.backup));
          } catch {}
        } else if (fs.lstatSync(item.backup, { throwIfNoEntry: false })) {
          kept.push(item.backup);
          console.warn("Hub retained a modified move backup at", item.backup);
        }
      } catch {
        if (fs.lstatSync(item.backup, { throwIfNoEntry: false })) {
          kept.push(item.backup);
          console.warn("Hub retained a move backup at", item.backup);
        }
      }
    }
    fs.rmSync(txPath, { force: true });
    invalidateRelocationScanCache();
    return { recovered: true, phase: "committed", kept };
  }

  // 确认未完成分组/拓扑提交的事务统一按事务增量撤销本事务映射，再安全回滚文件，绝不覆盖无关并发改名或独立修改
  const undoResult = _applyRemapUndoDelta(baseHome, tx);
  if (undoResult.ambiguous) {
    console.warn("Hub deferred legacy session move rollback to preserve ambiguous path remap chain:", txPath);
    return { recovered: false, deferred: true, phase: tx.phase || "unknown", kept };
  }
  for (const item of [...items].reverse()) {
    const origStat = parseMoveStat(item?.stat);
    const copyStat = parseMoveStat(item?.copyStat);
    if (item?.backup && fs.lstatSync(item.backup, { throwIfNoEntry: false })) {
      if (origStat && matchesRegularFile(item.backup, origStat)) {
        try {
          fs.linkSync(item.backup, item.from);
          fs.unlinkSync(item.backup);
          try {
            fs.rmdirSync(path.dirname(item.backup));
          } catch {}
        } catch {
          kept.push(item.backup);
        }
      } else {
        kept.push(item.backup);
      }
    }
    if (item?.to && fs.lstatSync(item.to, { throwIfNoEntry: false })) {
      try {
        const sameInode = Boolean(origStat && copyStat && copyStat.dev === origStat.dev && copyStat.ino === origStat.ino);
        const destSafeToUnlink = sameInode
          ? matchesRegularFile(item.to, copyStat)
          : matchesUnchangedRegularFile(item.to, copyStat);
        if (!origStat || !copyStat || !matchesRegularFile(item.from, origStat) || !destSafeToUnlink) {
          throw new Error("preserve-destination");
        }
        fs.unlinkSync(item.to);
      } catch {
        kept.push(item.to);
      }
    }
  }
  for (const dir of [...(Array.isArray(tx.createdDirs) ? tx.createdDirs : [])].reverse()) {
    try {
      fs.rmdirSync(dir);
    } catch {}
  }
  fs.rmSync(txPath, { force: true });
  invalidateRelocationScanCache();
  return { recovered: true, phase: tx.phase || "unknown", kept };
}

// 带文件签名缓存读取全局路径改名/移动重映射表（发现遗留崩溃移动日志时自动执行统一事务恢复）
function readPathRemapStore(baseHome = HOME, { forUpdate = false } = {}) {
  const fp = resolvePathRemapStorePath(baseHome);
  if (!isFileLockHeldInProcess(fp)) {
    try {
      recoverPendingSessionFileMoves(baseHome);
    } catch {}
  }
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
function addRemap(next, from, to, ownership) {
  const now = Date.now();
  const sep = path.sep;

  // 连续改名时保留第一次离开原路径的时间，不能把后来复用旧路径的新会话也带走；同步级联目标项目根目录
  const redirect = (rec, dest) => {
    const prevRoot = normalizePath(rec?.projectRoot || "");
    let nextRoot = prevRoot;
    if (prevRoot === from) nextRoot = to;
    else if (prevRoot && prevRoot.startsWith(from + sep)) nextRoot = normalizePath(to + prevRoot.slice(from.length));
    return {
      ...rec,
      to: dest,
      ...(nextRoot ? { projectRoot: nextRoot } : {}),
      firstMovedAt: rec.firstMovedAt || rec.updatedAt,
      updatedAt: now,
    };
  };

  // 1. 更新已有目标落在 oldPath（或其子路径）下的历史映射，保证多次重命名仍然一步到位
  // Fold transitive chains where an earlier target was equal to or nested inside `from`
  for (const [origKey, rec] of Object.entries(next)) {
    const prevTarget = normalizePath(rec?.to || "");
    if (!prevTarget) continue;
    if (prevTarget === from) {
      if (origKey === to) delete next[origKey];
      else next[origKey] = { ...redirect(rec, to),
        ...(rec.sessionKey && rec.sessionKey === ownership?.sessionKey ? ownership : {}) };
    } else if (prevTarget.startsWith(from + sep)) {
      const cascaded = normalizePath(to + prevTarget.slice(from.length));
      if (origKey === cascaded) delete next[origKey];
      else next[origKey] = redirect(rec, cascaded);
    }
  }

  // 2. 若本次把新路径改回曾用旧名，清理反向环路；再写入本次映射
  // Remove reverse self-loops if renamed back, then write the direct mapping
  if (next[to]?.to === from) {
    delete next[to];
  }
  next[from] = { to, updatedAt: now, ...ownership };
}

// 在持有 path-remaps 锁的前提下核验不存在未决或暂缓恢复的跨项目移动日志；若旧日志仍未恢复则阻断新移动以保护唯一恢复现场
function ensureNoPendingSessionFileMoveTx(baseHome = HOME) {
  const fp = resolvePathRemapStorePath(baseHome);
  if (!isFileLockHeldInProcess(fp)) {
    return withFileLockSync(fp, () => ensureNoPendingSessionFileMoveTx(baseHome));
  }
  const txPath = resolvePendingSessionMoveTxPath(baseHome);
  const recovery = recoverPendingSessionFileMoves(baseHome);
  let stillPresent = false;
  try {
    fs.readFileSync(txPath, "utf8");
    stillPresent = true;
  } catch (err) {
    if (err?.code !== "ENOENT") stillPresent = true;
  }
  if (recovery?.deferred || stillPresent) {
    throw Object.assign(
      new Error(
        `Cannot start a new session file move while an earlier recovery journal is still pending at ${txPath}. Retry after the journal becomes readable.`
      ),
      { code: "PENDING_MOVE_RECOVERY_DEFERRED", journalPath: txPath }
    );
  }
}

// 同一批路径只落盘一次。支持先计算事务单键增量再落盘，失败时按增量撤销本事务条目，不覆盖其他窗口改名。
function withFileRemaps(moves, baseHome, commit, txId = "") {
  const fp = resolvePathRemapStorePath(baseHome);
  return withFileLockSync(fp, () => {
    ensureNoPendingSessionFileMoveTx(baseHome);
    const { remaps } = readPathRemapStore(baseHome, { forUpdate: true });
    let saved = false;
    let committed = false;
    let preparedNext = null;
    let preparedUndo = null;
    const markCommitted = () => {
      committed = true;
    };
    const computePlan = () => {
      if (preparedNext && preparedUndo) return { next: preparedNext, undo: preparedUndo };
      const next = { ...remaps };
      for (const { from, to, key, destination } of moves) {
        // 落盘时目标已就位，跨卷复制也按目标卷文件身份记录，同时登记目标项目根路径、磁盘身份与事务 ID 供后续防冒用与增量回滚。
        addRemap(next, from, to, {
          sessionKey: key,
          projectIdentity: destination?.diskIdentity,
          ...(destination?.path ? { projectRoot: normalizePath(destination.path) } : {}),
          fileIdentity: fileIdentity(fs.lstatSync(to, { bigint: true }), true),
          ...(txId ? { txId } : {}),
        });
      }
      const undo = {};
      const keys = new Set([...Object.keys(remaps), ...Object.keys(next)]);
      for (const key of keys) {
        const prev = remaps[key] ?? null;
        const written = next[key] ?? null;
        if (JSON.stringify(prev) !== JSON.stringify(written)) {
          if (written && txId && !written.txId) next[key] = { ...written, txId };
          undo[key] = { prev, written: next[key] ?? null };
        }
      }
      preparedNext = next;
      preparedUndo = undo;
      return { next, undo };
    };
    const prepareRemaps = () => computePlan().undo;
    const saveRemaps = () => {
      const { next } = computePlan();
      _writePathRemapStore(next, baseHome);
      saved = true;
    };
    try {
      return commit(saveRemaps, prepareRemaps, markCommitted);
    } catch (error) {
      if (saved && preparedUndo && !committed) _applyRemapUndoDelta(baseHome, { id: txId, remapUndo: preparedUndo });
      throw error;
    } finally {
      invalidateRelocationScanCache();
    }
  });
}

// 记录文件或文件夹重命名/移动映射，自动合并传递链（A->B 且 B->C => A->C）及子目录前缀级联
// Persist a file or folder rename/move rule, folding transitive chains and directory-prefix cascades
// 记录路径变更及目录身份，供后续刷新识别迁移。
function recordPathRemap(oldPath, newPath, baseHome = HOME, expectedIdentity = "", sourceIdentity = expectedIdentity, observedNode = "") {
  const from = normalizePath(oldPath);
  const to = normalizePath(newPath);
  if (!from || !to || from === to) return false;

  const fp = resolvePathRemapStorePath(baseHome);
  return withFileLockSync(fp, () => {
    if (fs.existsSync(resolvePendingSessionMoveTxPath(baseHome))) {
      recoverPendingSessionFileMoves(baseHome);
    }
    if (expectedIdentity && readDirectoryIdentity(to) !== expectedIdentity) return false;
    const store = readPathRemapStore(baseHome, { forUpdate: true });
    // Finder 扫描与取得锁之间，源路径可能已被复用、目标也可能被替换。按节点重新核验文件和目录。
    if (observedNode && (fs.lstatSync(from, { throwIfNoEntry: false }) || identityAt(to) !== observedNode)) return false;
    const next = { ...store.remaps };
    const old = next[from];
    // 已移动的产出仍归原会话。原位置新建了另一个文件再改名，不能覆盖旧的移动凭据。
    if (old?.sessionKey && old.to === to) return true;
    if (old && isExistingFile(old.to) && isExistingFile(to)) {
      next[from] = { ...old, replacement: to };
    } else {
      addRemap(next, from, to);
    }

    // 在拓扑锁内确认源和目标归属后才发布跨窗口映射，避免迟到事件影响同名新项目。
    const persist = () => _writePathRemapStore(next, baseHome);
    if (fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()) {
      if (remapCustomProjectOnDisk(from, to, baseHome, expectedIdentity, persist, sourceIdentity) === null) return false;
    } else {
      persist();
    }
    _rememberInode(baseHome, to, identityAt(to));
    invalidateRelocationScanCache();
    return true;
  });
}

// 解析路径改名映射并返回命中记录及归属关系，供 `applyPathRemaps` 与 `resolveTrackedFilePath` 共享同一解析链路
function resolvePathRemapInfo(rawPath, baseHome = HOME, sessionKey = "") {
  let cur = normalizePath(rawPath);
  if (!cur) return { path: "", matchedRecord: null, differentOwner: false };
  const { remaps } = readPathRemapStore(baseHome);
  let applied;
  let matchedRecord = null;
  let matchedDifferentOwner = false;
  for (;;) {
    let prefix = cur;
    while (!remaps[prefix]?.to) {
      const parent = path.dirname(prefix);
      if (parent === prefix) return { path: cur, matchedRecord, differentOwner: matchedDifferentOwner };
      prefix = parent;
    }
    if (applied?.has(prefix)) break;
    (applied ??= new Set()).add(prefix);
    const record = remaps[prefix];
    // 祖先目录先移动、文件后移动时，也要对第二跳做会话归属核验。
    const differentOwner = Boolean(sessionKey && record.sessionKey && record.sessionKey !== sessionKey);
    if (differentOwner && isExistingFile(cur)) break;
    matchedRecord = record;
    matchedDifferentOwner = differentOwner;
    const dest = (differentOwner && record.replacement) || record.to;
    cur = normalizePath(dest + cur.slice(prefix.length));
  }
  return { path: cur, matchedRecord, differentOwner: matchedDifferentOwner };
}

// 按精确路径或最长父目录前缀解析改名映射。每条规则只能用一次，避免循环及无限目录展开。
function applyPathRemaps(rawPath, baseHome = HOME, sessionKey = "") {
  return resolvePathRemapInfo(rawPath, baseHome, sessionKey).path;
}

// 核验跨项目移动映射目标所在目录的磁盘身份是否仍匹配落盘时的 `projectIdentity`，
// 防止目标目录迁出发现范围后原址新建同名目录/同名异内容文件冒用历史归属
function _matchesMappedProjectIdentity(mappedPath, record, baseHome = HOME) {
  const expectedId = String(record?.projectIdentity || "").trim();
  if (!expectedId) return true;
  const recordedRoot = normalizePath(record?.projectRoot || "");
  if (recordedRoot && (mappedPath === recordedRoot || isStrictSubpath(recordedRoot, mappedPath))) {
    return readDirectoryIdentity(recordedRoot) === expectedId;
  }
  // 兼容不含 projectRoot 的旧版映射记录：沿祖先目录逐层向上核验至宽泛根目录边界，支持深层子目录且绝不扫描用户磁盘
  let dir = normalizePath(path.dirname(mappedPath));
  while (dir && !isTooBroadDir(dir, baseHome)) {
    if (readDirectoryIdentity(dir) === expectedId) return true;
    const parent = normalizePath(path.dirname(dir));
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return false;
}

// 清空基于目录 Inode 的短期搬迁扫描缓存
function invalidateRelocationScanCache() {
  relocationScanCache.clear();
  // JSONL 没变也要重新解析路径。会话内容仍可复用原生增量索引。
  diskRevision++;
}

// 确定用于 Inode 搬迁扫描的最优起始根目录（优先项目根目录，否则向上回退最多 4 层存活父目录）
function _resolveSearchRoot(rawPath, projectPath = "") {
  const projNorm = normalizePath(projectPath);
  if (projNorm && isStrictSubpath(projNorm, rawPath) && !isTooBroadDir(projNorm) && fs.existsSync(projNorm)) return projNorm;
  let cur = normalizePath(path.dirname(rawPath));
  let steps = 0;
  while (cur && steps < 4) {
    if (fs.existsSync(cur)) return isTooBroadDir(cur) ? "" : cur;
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
        const identity = identityAt(full);
        visited++;
        if (identity) byInode.set(identity, normalizePath(full));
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

// 解析会话引用的历史文件路径：先查改名映射表并核验跨项目目录身份，若在 Finder 或终端里被直接移动则通过文件 Inode 找回新位置
function resolveTrackedFilePath(rawPath, { sessionKey, projectPath = "", baseHome = HOME, binding } = {}) {
  const orig = normalizePath(rawPath);
  if (!orig) return "";

  const remapCheck = binding && binding.literal
    ? { path: "", matchedRecord: null, differentOwner: false }
    : resolvePathRemapInfo(binding ? binding.path : orig, baseHome, sessionKey);
  const mismatchKey = `${baseHome || HOME}\0${sessionKey || ""}\0${orig}`;
  if (remapCheck.matchedRecord?.projectIdentity && !remapCheck.differentOwner) {
    if (!_matchesMappedProjectIdentity(remapCheck.path, remapCheck.matchedRecord, baseHome)) {
      // 目标目录身份失配：保留原映射记录并登记提示，绝不把原址同名替身当成原件，也不猜测或扫描用户磁盘
      relocationMismatches.set(mismatchKey, {
        originalPath: orig,
        mappedPath: remapCheck.path,
        sessionKey: sessionKey || "",
        expectedProjectIdentity: remapCheck.matchedRecord.projectIdentity,
        expectedProjectRoot: remapCheck.matchedRecord.projectRoot || "",
        actualProjectIdentity: remapCheck.matchedRecord.projectRoot
          ? readDirectoryIdentity(remapCheck.matchedRecord.projectRoot)
          : "",
        reason: "project_identity_mismatch",
        hint: "Mapped target folder identity changed; relocate the original project directory instead of using the replacement path.",
        detectedAt: Date.now(),
      });
      return "";
    }
    relocationMismatches.delete(mismatchKey);
  } else {
    relocationMismatches.delete(mismatchKey);
  }

  const mapped = binding ? boundPath(binding, sessionKey, baseHome) : historicalPath(orig, sessionKey, baseHome);
  let stat;
  try {
    stat = fs.lstatSync(mapped, { bigint: true, throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const target = fs.statSync(mapped);
      return target.isFile() || (binding && target.isDirectory()) ? mapped : "";
    }
  } catch { return ""; }
  if (stat?.isFile() || (binding && stat?.isDirectory())) {
    _rememberInode(baseHome, mapped, fileIdentity(stat));
    return mapped;
  }

  // 若旧路径刚在外部（例如 Finder 中改名或拖进子目录）发生变更，利用记录过的 (dev, ino) 瞬时找回新位置
  // Relocate via cached (dev, ino) when user renames or drags a file into a new subfolder in Finder
  const identity = inodeMemory.get(baseHome + "\0" + mapped) || binding?.identity;
  if (identity) {
    const searchRoot = _resolveSearchRoot(mapped, projectPath);
    if (searchRoot) {
      const byInode = _scanRootInodes(searchRoot);
      const relocated = byInode.get(identity);
      if (relocated) {
        const folder = readDirectoryIdentity(relocated);
        if (recordPathRemap(mapped, relocated, baseHome, folder, folder, identity)) return relocated;
      }
    }
  }

  return "";
}

/* ---- 会话内手动附加/拖入与拖出脱离的文件及目录台账 / Per-session attached & detached files/folders ledger ---- */

// 历史编辑按原始路径追踪，用户选择则绑定当时的磁盘位置。兼容只有字符串的旧台账。
function bindPath(file, baseHome) {
  return { path: file, identity: identityAt(file), literal: applyPathRemaps(file, baseHome) !== file };
}

function boundPath(binding, key, baseHome) {
  if (typeof binding === "string") return historicalPath(binding, key, baseHome);
  if (!binding?.path) return "";
  if (!binding.literal) return historicalPath(binding.path, key, baseHome);
  const record = readPathRemapStore(baseHome).remaps[binding.path];
  const next = applyPathRemaps(record?.replacement || record?.to, baseHome, key);
  if (next && binding.identity && identityAt(next) === binding.identity) return next;
  return binding.path;
}

// 2.3.0 的读写器只接受字符串数组。保留原路径列，把磁盘指纹作为独立的可选索引写入同一原子文件。
// 旧窗口删除或替换路径后，只有仍能逐项核对的指纹才会恢复。
function encodeSessionLinks(map) {
  const bindings = [];
  for (const hidden of [false, true]) {
    const list = hidden ? map.__hidden || {} : map;
    for (const [key, paths] of Object.entries(list)) {
      if (!Array.isArray(paths)) continue;
      list[key] = paths.map(ref => {
        if (typeof ref === "string") return ref;
        bindings.push(JSON.stringify([key, hidden, ref]));
        return ref.path;
      });
    }
  }
  if (bindings.length) map.__bindings = bindings;
  return JSON.stringify(map, null, 2) + "\n";
}

// 同一轮各会话共享只读快照，写入仍在锁内重新校验完整台账。
const sessionLinkCache = new StatCache(8);
function readSessionExtraFilesMap(baseHome = HOME, { forUpdate = false } = {}) {
  const fp = resolveSessionExtraFilesStorePath(baseHome);
  const sig = forUpdate ? "" : statToken(fp);
  if (sig === "0") return {};
  const cached = sig && sessionLinkCache.get(fp, sig);
  if (cached) return cached;
  const paths = value => Array.isArray(value) && value.every(item => typeof item === "string");
  const map = readJsonStore(fp, {}, {
    forUpdate,
    validate: data => isJsonObject(data) && Object.entries(data).every(([key, value]) =>
      key === "__hidden" ? isJsonObject(value) && Object.values(value).every(paths) : paths(value)),
  });
  const bindings = map.__bindings || [];
  delete map.__bindings;
  for (const raw of bindings) {
    try {
      const [key, hidden, ref] = JSON.parse(raw);
      if (!isJsonObject(ref) || typeof ref.path !== "string" || typeof ref.identity !== "string" ||
          typeof ref.literal !== "boolean" || typeof hidden !== "boolean") throw Error("Invalid link identity");
      const list = (hidden ? map.__hidden : map)?.[key];
      const index = Array.isArray(list) ? list.indexOf(ref.path) : -1;
      if (index >= 0) list[index] = ref;
    } catch (error) {
      if (forUpdate) throw Error("Cannot update session link identities", { cause: error });
    }
  }
  return forUpdate ? map : sessionLinkCache.set(fp, sig, map);
}

// 在跨进程文件锁保护下完成会话附加/脱离文件映射总表的完整「读取 → 变更 → 原子落盘」，杜绝多窗口并发覆盖
function _mutateSessionExtraFilesMap(baseHome = HOME, mutatorFn) {
  const fp = resolveSessionExtraFilesStorePath(baseHome);
  return withFileLockSync(fp, () => {
    const map = readSessionExtraFilesMap(baseHome, { forUpdate: true });
    const res = mutatorFn(map);
    if (res === false) return false;
    atomicWriteTextSync(fp, encodeSessionLinks(map));
    return res;
  });
}

// 保存用户选中的原路径。目录持续关联后续子项，不把导入时的一批文件当成完整目录。
function recordSessionExtraFiles(sessionKey, targetPaths, baseHome = HOME, missing) {
  const key = String(sessionKey || "").trim();
  const paths = targetPaths.map(p => normalizePath(p)).filter(Boolean);
  if (!key || (!paths.length && !missing)) return false;

  return _mutateSessionExtraFilesMap(baseHome, (map) => {
    const prev = Array.isArray(map[key]) ? [...map[key]] : [];
    if (missing) {
      // 选择期间已找回文件、另一窗口已解绑或新文件已离线，均不可替换原记录。
      const index = prev.findIndex(ref => JSON.stringify(ref) === missing.token);
      if (index < 0 || boundPath(prev[index], key, baseHome) !== missing.path || fs.existsSync(missing.path)) return false;
      if (paths.length) {
        const file = paths[0];
        if (!path.isAbsolute(file)) return false;
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile() && !(stat?.isDirectory() && !isBroadUserDirectory(file, baseHome))) return false;
      }
      prev.splice(index, 1);
    }
    const hiddenMap =
      map.__hidden && typeof map.__hidden === "object" && !Array.isArray(map.__hidden)
        ? { ...map.__hidden }
        : {};
    const prevHidden = Array.isArray(hiddenMap[key]) ? hiddenMap[key] : [];

    const byPath = new Map(prev.map(ref => {
      const current = boundPath(ref, key, baseHome);
      const reused = current !== (ref.path || ref) && paths.includes(ref.path || ref);
      return [current, reused ? bindPath(current, baseHome) : ref];
    }));
    for (const file of paths) byPath.set(file, bindPath(file, baseHome));
    map[key] = [...byPath.values()];

    if (prevHidden.length > 0) {
      // 重新关联某个子项不能解除整个上级目录的排除。
      hiddenMap[key] = prevHidden.filter(h => !paths.some(p => hasProjectPrefix(boundPath(h, key, baseHome), p)));
      map.__hidden = hiddenMap;
    }
    return true;
  });
}

// 失效引用可由用户重新指定或解除。只向侧栏发送存在标志，不把旧路径或台账令牌暴露给网页。
function missingSessionLinks(baseHome = HOME) {
  const missing = new Map();
  for (const [key, refs] of Object.entries(readSessionExtraFilesMap(baseHome))) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const file = boundPath(ref, key, baseHome);
      if (!file || fs.existsSync(file)) continue;
      if (!missing.has(key)) missing.set(key, []);
      missing.get(key).push({ path: file, token: JSON.stringify(ref) });
    }
  }
  return missing;
}

// 将文件或文件夹从指定会话列表中拖出脱离（不删除磁盘原文件，同时记录排除规则使历史 JSONL 引用也可干净移出）
// Detach a file or folder from a session's file tree without deleting it on disk (works for both manually added and log-derived paths).
function detachSessionFile(sessionKey, targetPath, baseHome = HOME, { linkOnly = false } = {}) {
  const key = String(sessionKey || "").trim();
  const norm = normalizePath(targetPath);
  if (!key || !norm) return { ok: false, error: "Missing sessionKey or targetPath" };

  return _mutateSessionExtraFilesMap(baseHome, (map) => {
    const prev = Array.isArray(map[key]) ? map[key] : [];
    // 解除手动关联只移除选中项，子项的独立关联和原生日志里的编辑记录仍然有效。
    if (linkOnly) {
      map[key] = prev.filter(p => boundPath(p, key, baseHome) !== norm);
      return { ok: map[key].length !== prev.length, sessionKey: key, detachedPath: norm };
    }
    map[key] = prev.filter(p => !hasProjectPrefix(boundPath(p, key, baseHome), norm));

    const hiddenMap =
      map.__hidden && typeof map.__hidden === "object" && !Array.isArray(map.__hidden)
        ? { ...map.__hidden }
        : {};
    const prevHidden = Array.isArray(hiddenMap[key]) ? [...hiddenMap[key]] : [];
    if (!prevHidden.some(p => boundPath(p, key, baseHome) === norm)) prevHidden.push(bindPath(norm, baseHome));
    hiddenMap[key] = prevHidden;
    map.__hidden = hiddenMap;
    return { ok: true, sessionKey: key, detachedPath: norm };
  });
}

// 获取指定会话手动附加的所有文件与目录当前在磁盘上的真实有效路径列表
function getSessionExtraFiles(sessionKey, { projectPath = "", baseHome = HOME } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return [];
  const map = readSessionExtraFilesMap(baseHome);
  const rawList = Array.isArray(map[key]) ? map[key] : [];
  const resolved = new Set();
  for (const binding of rawList) {
    const file = typeof binding === "string" ? binding : binding?.path;
    const hit = resolveTrackedFilePath(file, { sessionKey: key, projectPath, baseHome, binding });
    if (hit) resolved.add(hit);
  }
  return [...resolved];
}

// 获取指定会话已被用户手动移除脱离（但保留在磁盘上）的路径排除集合
function _getSessionDetachedSet(sessionKey, baseHome = HOME) {
  const key = String(sessionKey || "").trim();
  if (!key) return [];
  const map = readSessionExtraFilesMap(baseHome);
  const raw = Array.isArray(map.__hidden?.[key]) ? map.__hidden[key] : [];
  return raw.map(p => boundPath(p, key, baseHome)).filter(Boolean);
}

// 供三大适配器共用的重映射缓存签名与会话文件列表收口函数，消除三处重复遍历模板
// Shared remap signature & tracked session-file finalizer across Antigravity, Codex, and Claude providers
function sessionFilesRemapSig(baseHome = HOME) {
  return `${statToken(resolvePathRemapStorePath(baseHome))}|${statToken(
    resolveSessionExtraFilesStorePath(baseHome)
  )}|${diskRevision}`;
}

// 读取记录即使没有展示，也可能被其他会话依赖。只随原生快照持有，不发送到 Webview。
const sessionReads = new WeakMap();
function recordedReads(files) {
  return sessionReads.get(files) || [];
}

// 合并原生记录、显式关联和排除项，保留各自的用途。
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
  if (readSet.size) sessionReads.set(entries, readSet);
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

/* ---- 仅索引用户显式关联的资料夹，供 Git 审查和检索使用 ---- */

// 判断某目录是否为过于宽泛的系统/用户顶层目录（复用 `isTooBroadDir` 单一事实源），避免整盘扫描
function isBroadUserDirectory(dirPath, baseHome = HOME) {
  return isTooBroadDir(dirPath, baseHome);
}

// 限制遍历深度和条目数。未关联的工作目录不触发遍历。
function scanLinkedDirectories(roots, excluded, maxItems = 220, maxDepth = 5) {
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
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        count++;
        files.push(full);
      }
    }
  };

  for (const dir of roots) walk(dir, 0);
  return { files, truncated };
}

// 新增文件沿用目录的关联。显式引用、原生编辑和解除关联的路径优先于自动枚举。
function linkedDirectoryFiles(entries) {
  const folders = entries.filter(f => f.isDir && f.path);
  if (!folders.length) return { files: [], truncated: false };
  const known = new Set(entries.map(f => normalizePath(f.path)));
  const excluded = new Set(folders.flatMap(f => f.excludedPaths || []));
  const candidates = folders.map(f => normalizePath(f.path)).filter(Boolean);
  const roots = [];
  for (const dir of candidates.sort((a,b) => a.length - b.length)) {
    if (isBroadUserDirectory(dir)) continue;
    const covered = roots.some(parent => hasProjectPrefix(dir, parent) &&
      ![...excluded].some(skip => hasProjectPrefix(skip, parent) && hasProjectPrefix(dir, skip)));
    if (!covered) roots.push(dir);
  }
  const disk = scanLinkedDirectories(roots, excluded);
  const files = [];
  for (const full of disk.files) {
    if (known.has(full)) continue;
    known.add(full);
    const name = path.basename(full);
    files.push({ name, path: full, ext: path.extname(name).slice(1).toLowerCase(), kind: "disk", linked: true });
  }
  return { files, truncated: disk.truncated };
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
  fileIdentity,
  setGitFileRenames,
  resolvePathRemapStorePath,
  resolvePendingSessionMoveTxPath,
  serializeMoveStat,
  parseMoveStat,
  matchesUnchangedRegularFile,
  markActiveMoveTx,
  unmarkActiveMoveTx,
  recoverPendingSessionFileMoves,
  ensureNoPendingSessionFileMoveTx,
  getRelocationMismatches,
  readPathRemapStore,
  recordPathRemap,
  withFileRemaps,
  applyPathRemaps,
  resolveTrackedFilePath,
  invalidateRelocationScanCache,
  detachSessionFile,
  getSessionExtraFiles,
  missingSessionLinks,
  recordSessionExtraFiles,
  sessionFilesRemapSig,
  finalizeSessionFiles,
  recordedReads,
  extractEntrySummary,
  decorateEntriesWithSummaries,
  isBroadUserDirectory,
  linkedDirectoryFiles,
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
