/**
 * 全局通用数据结构、路径标准化与文件过滤工具。
 * 提供统一的项目/会话对象构造、时间与模型名格式化、噪音文件排除以及安全废纸篓删除。
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { StringDecoder } = require("node:string_decoder");

const HOME = os.homedir();

// 统一转成无尾斜杠的本地路径（兼容 file:// URI、Windows 盘符根、POSIX `/` 根以及文件名合法尾随空格）
// Normalize file:// URIs and filesystem paths while preserving roots (`/`, `C:\`) and real trailing-space filenames
function normalizePath(raw) {
  if (!raw || typeof raw !== "string") return "";
  if (!raw.startsWith("file://") && raw.trim() !== raw) {
    try {
      if (fs.existsSync(raw)) {
        const parsedRaw = path.parse(raw);
        if (parsedRaw.root && raw === parsedRaw.root) return raw;
        return raw.replace(/[\\/]+$/, "");
      }
    } catch {}
  }
  let s = raw.trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    try {
      s = fileURLToPath(s);
    } catch {
      try {
        let pathname = decodeURIComponent(new URL(s).pathname);
        if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(pathname)) {
          pathname = pathname.slice(1);
        }
        s = pathname;
      } catch {
        s = s.replace(/^file:\/\//, "");
      }
    }
  }
  const stripped = s.replace(/[\\/]+$/, "");
  if (!stripped && /^[\\/]+$/.test(s)) {
    return process.platform === "win32" ? path.sep : "/";
  }
  if (process.platform === "win32" && /^[a-zA-Z]:$/.test(stripped) && /^[a-zA-Z]:[\\/]+$/.test(s)) {
    return `${stripped}\\`;
  }
  return stripped;
}

// 校验会话或构件 ID 是否为安全的单段标识符（严禁 `.`、`..`、路径分隔符与空字节，防止拼路径越界误删父目录）
function isSafeSessionId(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s === "." || s === ".." || s.includes("/") || s.includes("\\") || s.includes("\0")) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,180}$/.test(s) && !s.includes("..");
}

// 严格校验目标路径是否为指定根目录的真实后代子路径（排除根目录自身、`..` 逃逸及跨盘符路径）
function isStrictSubpath(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const r = path.resolve(String(rootDir));
  const t = path.resolve(String(targetPath));
  const rel = path.relative(isCI ? r.toLowerCase() : r, isCI ? t.toLowerCase() : t);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel));
}

const _inProcessHeldLocks = new Set();

// 在跨进程互斥锁文件保护下同步执行临界区函数（支持同进程可重入，自动回收已退出进程或超时的陈旧锁，超时未获锁时拒绝无锁覆写）
function withFileLockSync(targetPath, fn, { timeoutMs = 2500, staleMs = 15000 } = {}) {
  const resolved = path.resolve(String(targetPath));
  const lockPath = `${resolved}.mhh.lock`;
  if (_inProcessHeldLocks.has(lockPath)) {
    return fn();
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const deadline = Date.now() + Math.max(100, timeoutMs);
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = fs.statSync(lockPath);
          const raw = fs.readFileSync(lockPath, "utf8").trim();
          const holderPid = Number(raw.split(":")[0]) || 0;
          const isStale =
            Date.now() - (st.mtimeMs || 0) > staleMs ||
            (holderPid > 1 && holderPid !== process.pid && !isPidAlive(holderPid));
          if (isStale) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {}
        const waitUntil = Date.now() + 12;
        while (Date.now() < waitUntil) {
          /* spin 12ms */
        }
        continue;
      }
      break;
    }
  }

  if (!acquired) {
    throw new Error(`Timed out acquiring file lock: ${lockPath}`);
  }

  _inProcessHeldLocks.add(lockPath);
  try {
    return fn();
  } finally {
    _inProcessHeldLocks.delete(lockPath);
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

// 原子替换写入文本文件（若目标本身是软链接则自动穿透到真实目标文件写入，绝不破坏用户 dotfiles 软链）
function atomicWriteTextSync(filePath, content, { defaultMode = 0o644 } = {}) {
  let realTarget = path.resolve(String(filePath));
  try {
    if (fs.existsSync(realTarget) && fs.lstatSync(realTarget).isSymbolicLink()) {
      realTarget = fs.realpathSync(realTarget);
    }
  } catch {}
  const dir = path.dirname(realTarget);
  fs.mkdirSync(dir, { recursive: true });
  let mode = defaultMode;
  try {
    if (fs.existsSync(realTarget)) {
      const st = fs.statSync(realTarget);
      if (st.mode) mode = st.mode & 0o777;
    }
  } catch {}
  const tmpPath = path.join(
    dir,
    `.${path.basename(realTarget)}.mhh-tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`
  );
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    if (process.platform !== "win32") fs.chmodSync(tmpPath, mode);
  } catch {}
  fs.renameSync(tmpPath, realTarget);
}

// 跨进程加锁执行 JSON 账本的「读取 -> 合并修改 -> 原子替换落盘」完整事务，杜绝多窗口并发覆盖
function atomicMutateJsonSync(filePath, fallbackValue, mutatorFn) {
  return withFileLockSync(filePath, () => {
    let current = fallbackValue;
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, "utf8").trim();
        if (raw) current = JSON.parse(raw);
      } catch {}
    }
    const next = mutatorFn(current);
    if (next !== undefined) {
      atomicWriteTextSync(filePath, JSON.stringify(next, null, 2) + "\n");
    }
    return next !== undefined ? next : current;
  });
}

// 从文件夹绝对路径提取简洁的项目名称（取末尾目录名）
function projectNameFromPath(p) {
  const norm = normalizePath(p);
  if (!norm) return "";
  return path.basename(norm) || norm;
}

// 兼容秒级/毫秒级时间戳与 ISO 字符串，统一输出毫秒整数
// Parse epoch seconds, epoch milliseconds, or ISO date strings into epoch ms
function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  const str = String(raw).trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
  }
  const ts = Date.parse(str);
  return Number.isFinite(ts) ? ts : 0;
}

// 清洗会话标题：自动剥离旧版系统提示词外壳，压缩多余空白并按最大长度截断
function cleanTitle(raw, fallback, maxLen = 90) {
  if (typeof raw !== "string") return fallback;
  let text = raw.trim();
  if (/^You are working in a Tutti Project\b/i.test(text)) {
    const parts = text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(
        (p) =>
          p &&
          !/^You are working in a Tutti Project\b/i.test(p) &&
          !/^(?:Project context|Workspace root|Shared instructions)\s*:/i.test(p)
      );
    text = parts.length > 0 ? parts[parts.length - 1] : "";
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return fallback;
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

// 根据单步生成 Token 数与前后两条事件的时间差估算吞吐速率（tok/s），过滤异常极值
function computeStepTokensPerSec(outTokens, prevMs, curMs) {
  const out = Number(outTokens) || 0;
  if (out < 15 || !prevMs || !curMs) return null;
  const dtSec = (curMs - prevMs) / 1000;
  if (dtSec < 0.25 || dtSec > 180) return null;
  const rate = out / dtSec;
  return rate > 1 && rate < 2500 ? rate : null;
}

// 剥离路径字符串外层包裹的引号并统一规范化斜杠与末尾分隔符
function unwrapQuotedPath(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  return normalizePath(s);
}

// 判断给定路径在本地磁盘上是否存在且为普通文件
function isExistingFile(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// 判断目录是否适合直接作为本地工作区打开（排除云端影子目录）
// Check whether a folder is a real local workspace rather than a shadow cache
function isOpenableFolder(p) {
  const norm = normalizePath(p);
  if (!norm) return false;
  if (norm.includes("/.codex/.chatgpt-projects/") || norm.includes("\\.codex\\.chatgpt-projects\\")) {
    return false;
  }
  try {
    return fs.statSync(norm).isDirectory();
  } catch {
    return false;
  }
}

// 过滤掉运行日志、临时缓存、内置 skill 文档等噪音文件，保留真正的用户代码与产物
// Exclude runtime logs, temp scratch, and built-in docs so only user code/artifacts surface
function isNoiseFilePath(filePath, isWrite = false) {
  if (!filePath) return true;
  const p = filePath.replace(/\\/g, "/");
  if (!p.startsWith("/") && !/^[a-zA-Z]:\//.test(p)) return true;

  if (
    p.includes("/.system_generated/") ||
    p.includes("/.user_uploaded/") ||
    p.includes("/.gemini/antigravity/builtin/") ||
    p.includes("/.gemini/antigravity/scratch/") ||
    p.includes("/.codex/memories/") ||
    p.includes("/.Trash/") ||
    p.startsWith("/tmp/") ||
    p.startsWith("/private/tmp/") ||
    p.startsWith("/var/") ||
    p.startsWith("/private/var/")
  ) {
    return true;
  }
  if (/\/\.gemini\/antigravity\/brain\/[^/]+\/scratch\//.test(p)) return true;
  if (/\/\.claude\/projects\/[^/]+\/memory\//.test(p)) return true;

  const base = path.basename(p);
  if (
    !base ||
    base.startsWith(".") ||
    base.includes(".resolved") ||
    base.endsWith(".metadata.json") ||
    base.endsWith(".log") ||
    base.endsWith(".vsix") ||
    base.endsWith(".sqlite") ||
    base.endsWith(".sqlite-wal") ||
    base.endsWith(".sqlite-shm") ||
    base.endsWith(".db") ||
    base.endsWith(".lock")
  ) {
    return true;
  }

  // 只读浏览时额外屏蔽第三方插件源码和应用包内部文件
  // When collecting read-only references, skip third-party extension bundles and app internals
  if (!isWrite) {
    if (
      p.includes("/.vscode/extensions/") ||
      p.includes("/.gemini/config/plugins/") ||
      p.startsWith("/Applications/") ||
      p.includes("/Library/Application Support/Code/logs/")
    ) {
      return true;
    }
  }
  return false;
}

const SIGNIFICANT_SUBDIRS = new Set([
  "src",
  "scripts",
  "media",
  "test",
  "tests",
  "docs",
  "User",
  "labs",
  "vault",
  "core",
  "providers",
  "services",
  "themes",
]);

const BROAD_HOME_DIRS = new Set([
  "desktop",
  "documents",
  "downloads",
  "projects",
  "work",
  "workspace",
  "workspaces",
  "code",
  "dev",
  "repos",
  "repositories",
  "library",
  "library/application support",
  "applications",
  "appdata",
  "appdata/local",
  "appdata/roaming",
  ".vscode",
  ".gemini",
  ".codex",
  ".claude",
  ".multi-harness-hub",
]);

const WORKFLOW_NOISE_TOKENS = new Set([
  "wf",
  "workflow",
  "workflows",
  "script",
  "scripts",
  "design",
  "review",
  "check",
  "verify",
  "fix",
  "test",
  "tests",
  "implement",
  "understand",
  "restore",
  "close",
  "gaps",
  "round2",
  "round3",
  "v1",
  "v2",
  "v3",
  "real",
  "pure",
  "branch",
  "final",
  "draft",
  "temp",
  "tmp",
  "new",
  "update",
  "edit",
  "build",
  "run",
  "code",
  "all",
]);

// 判断文件是否属于 Harness 内部会话产物目录（如 Claude workflows 或 Antigravity brain）
// Classify whether a file lives inside an internal harness artifact directory
function isInternalSessionArtifact(filePath) {
  if (!filePath) return "";
  const p = filePath.replace(/\\/g, "/");
  if (/\/\.claude\/projects\/[^/]+\/[^/]+\/workflows\//.test(p)) return "workflow";
  if (/\/\.gemini\/antigravity\/brain\/[^/]+\//.test(p)) return "artifact";
  return "";
}

// 返回独立普通对话专用中立工作区目录（`~/.multi-harness-hub/Conversations`），避免未打开文件夹时各家扩展强制要求先选项目
function resolveStandaloneWorkspaceDir(baseHome = HOME) {
  return normalizePath(path.join(baseHome || HOME, ".multi-harness-hub", "Conversations"));
}

// 确保独立普通对话专用中立工作区目录在磁盘上已创建并返回其规范化路径
function ensureStandaloneWorkspaceDir(baseHome = HOME) {
  const dir = resolveStandaloneWorkspaceDir(baseHome);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

// 判断给定目录是否属于独立普通对话中立挂载目录或临时草稿目录（此类目录下的会话一律归入 CONVERSATIONS，绝不生成假 Project）
function isStandaloneScratchDir(dirPath, baseHome = HOME) {
  const norm = normalizePath(dirPath);
  if (!norm || norm === "/" || /^[a-zA-Z]:$/.test(norm)) return true;

  const isCI = process.platform === "darwin" || process.platform === "win32";
  const posix = norm.replace(/\\/g, "/");
  const lhs = posix.toLowerCase();
  const tmpLow = normalizePath(os.tmpdir()).replace(/\\/g, "/").toLowerCase();
  if (
    lhs === "/tmp" ||
    lhs === "/private/tmp" ||
    lhs === "/var/tmp" ||
    (tmpLow && lhs === tmpLow) ||
    /\/\.multi-harness-hub\/(?:conversations|staged-attachments)(?:\/|$)/.test(lhs)
  ) {
    return true;
  }

  const homePosix = normalizePath(baseHome || HOME).replace(/\\/g, "/");
  const cmpHome = isCI ? homePosix.toLowerCase() : homePosix;
  const cmpLhs = isCI ? lhs : posix;
  if (cmpHome && cmpLhs === cmpHome) return true;

  const homeLow = homePosix.toLowerCase();
  if (homeLow && lhs.startsWith(homeLow + "/")) {
    const rel = lhs.slice(homeLow.length + 1);
    if (
      rel === ".multi-harness-hub/conversations" ||
      rel.startsWith(".multi-harness-hub/conversations/") ||
      rel === ".multi-harness-hub/staged-attachments" ||
      rel.startsWith(".multi-harness-hub/staged-attachments/") ||
      rel === "documents/codex" ||
      rel.startsWith("documents/codex/") ||
      rel === "documents/conversations" ||
      rel.startsWith("documents/conversations/")
    ) {
      return true;
    }
  }
  return false;
}

// 过滤掉过于宽泛的系统根目录或个人主目录容器，避免不相关项目误合并到 Desktop/Documents 或整盘扫描
// Exclude overly broad OS/home containers so unrelated files do not collapse to ~/Desktop
function isTooBroadDir(dirPath, baseHome = HOME) {
  const norm = normalizePath(dirPath);
  if (!norm || norm === "/" || /^[a-zA-Z]:$/.test(norm)) return true;

  const isCI = process.platform === "darwin" || process.platform === "win32";
  const posix = norm.replace(/\\/g, "/");
  const lhs = isCI ? posix.toLowerCase() : posix;
  const tmpPosix = normalizePath(os.tmpdir()).replace(/\\/g, "/");
  const cmpTmp = isCI ? tmpPosix.toLowerCase() : tmpPosix;
  if (
    lhs === "/tmp" ||
    lhs === "/var" ||
    lhs === "/var/tmp" ||
    (cmpTmp && lhs === cmpTmp)
  ) {
    return true;
  }

  const segs = posix.split("/").filter(Boolean);
  if (segs.length <= 1) return true;
  if (segs.length === 2 && (segs[0] === "Users" || segs[0] === "home" || segs[0] === "private")) {
    return true;
  }
  if (
    segs.length === 3 &&
    (segs[0] === "Users" || segs[0] === "home") &&
    BROAD_HOME_DIRS.has(segs[2].toLowerCase())
  ) {
    return true;
  }

  const homePosix = normalizePath(baseHome || HOME).replace(/\\/g, "/");
  const rhs = isCI ? homePosix.toLowerCase() : homePosix;

  if (lhs === rhs) return true;
  if (rhs && lhs.startsWith(rhs + "/")) {
    const rel = lhs.slice(rhs.length + 1).toLowerCase();
    if (BROAD_HOME_DIRS.has(rel)) return true;
  }
  return false;
}

// 在一组真实文件路径中定位最具代表性的深层公共根目录
// Locate the deepest directory covering the dominant majority of real session files
function findDominantDirectory(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return "";
  if (paths.length === 1) {
    const d = normalizePath(path.dirname(paths[0]));
    return d && !isTooBroadDir(d) ? d : "";
  }

  const counts = new Map();
  for (const fullPath of paths) {
    let cur = normalizePath(path.dirname(fullPath));
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (!isTooBroadDir(cur)) {
        counts.set(cur, (counts.get(cur) || 0) + 1);
      }
      const parent = normalizePath(path.dirname(cur));
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  if (counts.size === 0) return "";

  let maxCount = 0;
  for (const c of counts.values()) {
    if (c > maxCount) maxCount = c;
  }
  const minMajority = Math.max(2, Math.ceil(paths.length * 0.5));
  if (maxCount < minMajority) return "";

  // 允许少量外部配置文件存在时仍下钻到真正的主项目目录（如 27/28 -> multi-harness-hub）
  // Allow descending past a couple of stray sibling files into the true target folder
  const descendThreshold = Math.max(minMajority, Math.ceil(maxCount * 0.78));
  let bestDir = "";
  let bestDepth = -1;
  let bestCount = -1;

  for (const [dir, count] of counts.entries()) {
    if (count < descendThreshold) continue;
    const depth = dir.replace(/\\/g, "/").split("/").filter(Boolean).length;
    if (
      depth > bestDepth ||
      (depth === bestDepth && count > bestCount) ||
      (depth === bestDepth && count === bestCount && dir.length < bestDir.length)
    ) {
      bestDir = dir;
      bestDepth = depth;
      bestCount = count;
    }
  }
  return bestDir;
}

// 当主目录与父级项目相同时，提炼本次对话实际涉及的子模块路径（如 vault · labs/day01_transformer）
// When dominant root equals parent projectPath, summarize touched subdirs to avoid repeating project name
function summarizeSubdirsUnderBase(paths, baseDir) {
  const normBase = normalizePath(baseDir);
  if (!normBase) return "";

  const buckets = new Map();
  let subdirFileTotal = 0;

  for (const fullPath of paths) {
    const dir = normalizePath(path.dirname(fullPath));
    if (dir !== normBase && !dir.startsWith(normBase + path.sep)) continue;
    const rel = path.relative(normBase, dir).replace(/\\/g, "/");
    if (!rel || rel === "." || rel.startsWith("..")) continue;
    const top = rel.split("/")[0];
    if (!buckets.has(top)) buckets.set(top, []);
    buckets.get(top).push(rel.split("/"));
    subdirFileTotal++;
  }

  if (buckets.size === 0 || buckets.size > 3 || subdirFileTotal < Math.ceil(paths.length * 0.5)) {
    return "";
  }

  const summaries = [];
  for (const [top, segLists] of buckets.entries()) {
    let common = segLists[0].slice();
    for (let i = 1; i < segLists.length; i++) {
      const next = segLists[i];
      let j = 0;
      while (j < common.length && j < next.length && common[j] === next[j]) j++;
      common = common.slice(0, j);
    }
    summaries.push({
      label: common.length > 0 ? common.join("/") : top,
      count: segLists.length,
    });
  }

  summaries.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const allJoined = summaries.map((s) => s.label).join(" · ");
  if (summaries.length <= 2 || allJoined.length <= 32) {
    return allJoined;
  }
  return `${summaries[0].label} · ${summaries[1].label}…`;
}

// 从内部工作流/产物文件名提炼核心主题词（去掉随机 hash 与通用动词）
// Extract dominant topic label from internal workflow script / artifact filenames
function summarizeInternalFiles(files, isAllWorkflows) {
  // 剥离内部工作流或临时产物文件名中的随机哈希后缀，提炼可读短词干
  const cleanStem = (name) => {
    const base = path.basename(name, path.extname(name));
    return base
      .replace(/-wf_[0-9a-f-]+$/i, "")
      .replace(/_[0-9a-f]{6,}$/i, "")
      .trim();
  };

  const stems = files.map((f) => cleanStem(f.name)).filter(Boolean);
  const tokenDocs = new Map();
  const tokenStarts = new Map();

  for (const stem of stems) {
    const rawTokens = stem
      .toLowerCase()
      .split(/[-_\s.]+/)
      .filter((t) => t.length >= 2 && !WORKFLOW_NOISE_TOKENS.has(t) && !/^\d+$/.test(t));
    const unique = new Set(rawTokens);
    for (const tok of unique) {
      tokenDocs.set(tok, (tokenDocs.get(tok) || 0) + 1);
    }
    if (rawTokens[0]) {
      tokenStarts.set(rawTokens[0], (tokenStarts.get(rawTokens[0]) || 0) + 1);
    }
  }

  let bestTok = "";
  let bestCount = 0;
  let bestStarts = 0;
  for (const [tok, cnt] of tokenDocs.entries()) {
    const starts = tokenStarts.get(tok) || 0;
    if (
      cnt > bestCount ||
      (cnt === bestCount && starts > bestStarts) ||
      (cnt === bestCount && starts === bestStarts && tok.length > bestTok.length)
    ) {
      bestTok = tok;
      bestCount = cnt;
      bestStarts = starts;
    }
  }

  const threshold = Math.max(2, Math.ceil(files.length * 0.5));
  if (bestTok && bestCount >= threshold) {
    return isAllWorkflows ? `${bestTok} · workflows` : `${bestTok} · artifacts`;
  }

  const displayItems = isAllWorkflows ? stems : files.map((f) => f.name);
  const uniqueNames = Array.from(new Set(displayItems)).filter(Boolean);
  if (uniqueNames.length === 0) return files[0]?.name || "";
  if (uniqueNames.length <= 2) return uniqueNames.join(" · ");
  return `${uniqueNames[0]} · ${uniqueNames[1]}…`;
}

// 为对话下的文件入口生成贴合原对话内容的真实指代名称（不再统一显示“代码与文件”）
// Derive a concrete label describing what this session's files actually refer to
function deriveSessionFilesLabel(files, projectPath = "") {
  if (!Array.isArray(files) || files.length === 0) {
    return { label: "", rootPath: "" };
  }
  if (files.length === 1) {
    return {
      label: files[0].name,
      rootPath: normalizePath(path.dirname(files[0].path)),
    };
  }

  const realFiles = [];
  let workflowCount = 0;
  for (const f of files) {
    const kind = isInternalSessionArtifact(f.path);
    if (!kind) realFiles.push(f);
    else if (kind === "workflow") workflowCount++;
  }

  const normProj = normalizePath(projectPath);

  if (realFiles.length > 0) {
    const realPaths = realFiles.map((f) => f.path);
    const dominantRoot = findDominantDirectory(realPaths);

    if (dominantRoot) {
      if (normProj && dominantRoot === normProj) {
        const subSummary = summarizeSubdirsUnderBase(realPaths, dominantRoot);
        if (subSummary) return { label: subSummary, rootPath: dominantRoot };
        if (realFiles.length <= 2) {
          return { label: realFiles.map((f) => f.name).join(" · "), rootPath: dominantRoot };
        }
        return { label: path.basename(dominantRoot), rootPath: dominantRoot };
      }

      if (normProj && dominantRoot.startsWith(normProj + path.sep)) {
        const rel = path.relative(normProj, dominantRoot).replace(/\\/g, "/");
        if (rel) return { label: rel, rootPath: dominantRoot };
      }

      return { label: path.basename(dominantRoot) || dominantRoot, rootPath: dominantRoot };
    }

    if (realFiles.length <= 2) {
      return { label: realFiles.map((f) => f.name).join(" · "), rootPath: "" };
    }

    // 零散跨目录文件：按所在目录聚合取前 2 个真实目录名 / Scattered files: top 2 folder names
    const dirCounts = new Map();
    for (const f of realFiles) {
      const dir = normalizePath(path.dirname(f.path));
      const base = path.basename(dir) || f.name;
      dirCounts.set(base, (dirCounts.get(base) || 0) + 1);
    }
    const ranked = Array.from(dirCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (ranked.length === 1) {
      return { label: ranked[0][0], rootPath: normalizePath(path.dirname(realFiles[0].path)) };
    }
    const head = `${ranked[0][0]} · ${ranked[1][0]}`;
    return { label: ranked.length > 2 ? `${head}…` : head, rootPath: "" };
  }

  return {
    label: summarizeInternalFiles(files, workflowCount === files.length),
    rootPath: normalizePath(path.dirname(files[0].path)),
  };
}

// 计算文件相对于会话主导工程目录的分组显示标签（如 `src/services` 或 `Artifacts`）
function computeFileGroup(fullPath, basePath) {
  const dir = path.dirname(fullPath);
  if (basePath && (dir === basePath || dir.startsWith(basePath + path.sep))) {
    return path.relative(basePath, dir).replace(/\\/g, "/") || "";
  }
  if (/\/\.gemini\/antigravity\/brain\/[^/]+$/.test(dir.replace(/\\/g, "/"))) {
    return "Artifacts";
  }
  const segs = dir.split(/[\\/]/).filter(Boolean);
  if (segs.length >= 2) {
    const tail = segs.slice(-2);
    return SIGNIFICANT_SUBDIRS.has(tail[1]) ? tail.join("/") : tail[1];
  }
  return segs[0] || "";
}

// 优先展示本对话创建/修改过的文件；若只有阅读记录则退回展示读取过的文件
// Prefer files created or modified by the session; fall back to read files for Q&A walkthroughs
function buildSessionFileEntries(editedSet, readSet, projectPath, limit = 60) {
  const source = editedSet.size > 0 ? editedSet : readSet;
  const kind = editedSet.size > 0 ? "edited" : "read";
  const allPaths = Array.from(source);
  const realPaths = allPaths.filter((p) => !isInternalSessionArtifact(p));
  const groupBase = findDominantDirectory(realPaths) || normalizePath(projectPath);

  const entries = [];
  for (const fullPath of allPaths) {
    const name = path.basename(fullPath);
    const ext = path.extname(name).replace(/^\./, "").toLowerCase();
    entries.push({
      name,
      path: fullPath,
      ext,
      kind,
      group: computeFileGroup(fullPath, groupBase),
    });
  }
  entries.sort((a, b) => {
    const g = a.group.localeCompare(b.group, undefined, { numeric: true, sensitivity: "base" });
    return g !== 0 ? g : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return entries.slice(0, limit);
}

// 构造标准化项目对象 / Canonical Project entity factory
function createProject({
  harness,
  rawId,
  name,
  path: folderPath = "",
  isVirtual = false,
  updatedAt = 0,
}) {
  const norm = normalizePath(folderPath);
  return {
    id: `${harness}:${rawId}`,
    rawId,
    harness,
    name: name || projectNameFromPath(norm) || rawId,
    path: norm,
    canOpenFolder: isOpenableFolder(norm),
    isVirtual: Boolean(isVirtual),
    updatedAt: Number(updatedAt) || 0,
    sessions: [],
  };
}

// 将本地 Token 数格式化为紧凑易读标签（如 12.4k / 539k / 1.3M）
// Format raw token count into a compact human-readable badge
function formatTokenCount(raw) {
  const n = Math.floor(Number(raw) || 0);
  if (n <= 0) return "";
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1000000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
}

// 将底层模型 slug 规范化为可读型号名（如 gemini-4-carbon-high -> Gemini 4 Carbon High）
// Format raw model slug into a clean human-readable model label
function prettifyModelLabel(raw, fallback = "") {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  if (/^gpt-/i.test(s)) {
    const rest = s.slice(4).replace(/-/g, " ");
    return "GPT-" + rest.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  if (/^claude-/i.test(s)) {
    return s
      .replace(/-(\d+)-(\d+)(?=-|$)/g, "-$1.$2")
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
  }
  if (/^gemini-/i.test(s)) {
    return s
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
  }
  return s;
}

// 标准化单条会话的纯本地实时遥测指标（Wk % · tok/s · Cache % · Context %）
// Normalize per-session local telemetry metrics (weekly quota, throughput, KV-cache hit, context %)
function normalizeTelemetry(raw = null) {
  if (!raw || typeof raw !== "object") return null;
  const cacheHitPct =
    typeof raw.cacheHitPct === "number" && Number.isFinite(raw.cacheHitPct) && raw.cacheHitPct >= 0
      ? Math.round(Math.min(100, raw.cacheHitPct) * 10) / 10
      : null;
  const contextUsedPct =
    typeof raw.contextUsedPct === "number" && Number.isFinite(raw.contextUsedPct) && raw.contextUsedPct > 0
      ? Math.min(100, Math.max(1, Math.round(raw.contextUsedPct)))
      : null;
  const tokensPerSec =
    typeof raw.tokensPerSec === "number" &&
    Number.isFinite(raw.tokensPerSec) &&
    raw.tokensPerSec > 0 &&
    raw.tokensPerSec < 2500
      ? Math.round(raw.tokensPerSec * 10) / 10
      : null;
  const weeklyRemainingPct =
    typeof raw.weeklyRemainingPct === "number" && Number.isFinite(raw.weeklyRemainingPct)
      ? Math.max(0, Math.min(100, Math.round(raw.weeklyRemainingPct)))
      : null;
  const modelLabel = prettifyModelLabel(raw.modelLabel || raw.model || "");

  if (
    cacheHitPct === null &&
    contextUsedPct === null &&
    tokensPerSec === null &&
    weeklyRemainingPct === null &&
    !modelLabel
  ) {
    return null;
  }
  return {
    modelLabel,
    cacheHitPct,
    contextUsedPct,
    tokensPerSec,
    weeklyRemainingPct,
  };
}

// 构造标准化会话对象 / Canonical Session entity factory
function createSession({
  id,
  harness,
  title,
  project,
  folderPath = "",
  updatedAt = 0,
  meta = "",
  tokensUsed = 0,
  telemetry = null,
  activityState = "",
  pinned = false,
  starred = false,
  canPin = false,
  canArchive = false,
  filePath = "",
  files = [],
}) {
  const proj = project || {};
  const safeFiles = Array.isArray(files) ? files : [];
  const effectiveProjectPath = proj.path || normalizePath(folderPath);
  const { label: filesLabel, rootPath: filesRootPath } = deriveSessionFilesLabel(
    safeFiles,
    effectiveProjectPath
  );
  const cleanTokens = Math.max(0, Math.floor(Number(tokensUsed) || 0));
  return {
    id,
    harness,
    title,
    projectId: proj.id || "",
    projectPath: effectiveProjectPath,
    projectName: proj.name || "",
    belongsToRealProject: Boolean(proj.id && !proj.isVirtual),
    pinned: Boolean(pinned),
    starred: Boolean(starred),
    canPin: Boolean(canPin),
    canArchive: Boolean(canArchive),
    filePath: normalizePath(filePath),
    files: safeFiles,
    filesLabel,
    filesRootPath,
    updatedAt: Number(updatedAt) || 0,
    meta: meta || "",
    tokensUsed: cleanTokens,
    tokensLabel: formatTokenCount(cleanTokens),
    telemetry: normalizeTelemetry(telemetry),
    activityState: String(activityState || ""),
  };
}

// 对会话列表排序：已置顶会话排在最前，其余按最后更新时间倒序排列
function sortSessionsPinnedFirst(list) {
  return list.sort((a, b) => {
    const ap = a.pinned ? 1 : 0;
    const bp = b.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

// 从 VS Code 右侧边栏 activepanelid 解析当前正在展示的 AI Harness ID
// Map VS Code auxiliary-bar panel ID to our canonical harness identifier
function parseAuxiliaryPanelHarness(panelId) {
  const s = String(panelId || "").toLowerCase();
  if (!s) return "";
  if (s.includes("antigravity")) return "antigravity";
  if (s.includes("codex") || s.includes("chatgpt")) return "codex";
  if (s.includes("claude")) return "claude";
  return "";
}

// 每家 AI Harness 专属的“持续精读”与“交叉代码审查”固定对话标题
// Canonical persistent conversation titles used per harness for AI Briefing deep-reads and Git Diff code reviews
const DEEP_READ_SESSION_TITLE = "AI Briefing Deep Read";
const CODE_REVIEW_SESSION_TITLE = "AI Code Review";
const LEGACY_DEEP_READ_SESSION_TITLE = "AI \u60c5\u62a5\u7cbe\u8bfb";
const LEGACY_CODE_REVIEW_SESSION_TITLE = "AI \u4ee3\u7801\u5ba1\u67e5";

// 解析某家 Harness 当前仍存活的“固定精读会话 ID”：
// 1. 优先复用已持久化的会话 ID（只要仍在活跃列表中）；
// 2. 其次按固定标题（含英文标准名与历史遗留标题）精准认领最新一条；
// 3. 若为论文/情报精读场景且尚无标准命名会话，自动收编尚未完成改名或旧版遗留的精读/读论文会话，彻底杜绝重复新开对话框
// Resolve an existing active deep-read thread ID: validate persisted ID first, then exact title, then legacy/unrenamed paper-read threads
function resolveDeepReadSessionId(sessions, savedId = "", title = DEEP_READ_SESSION_TITLE) {
  const list = Array.isArray(sessions) ? sessions : [];
  const cleanSaved = typeof savedId === "string" ? savedId.trim() : "";
  if (cleanSaved && list.some((s) => s && s.id === cleanSaved)) {
    return cleanSaved;
  }
  const targetTitle = typeof title === "string" ? title.trim() : "";
  if (!targetTitle) return "";
  const acceptedTitles = new Set([targetTitle]);
  if (targetTitle === DEEP_READ_SESSION_TITLE) acceptedTitles.add(LEGACY_DEEP_READ_SESSION_TITLE);
  if (targetTitle === CODE_REVIEW_SESSION_TITLE) acceptedTitles.add(LEGACY_CODE_REVIEW_SESSION_TITLE);

  let best = null;
  for (const s of list) {
    if (!s || !s.id) continue;
    if (acceptedTitles.has(String(s.title || "").trim())) {
      if (!best || (s.updatedAt || 0) > (best.updatedAt || 0)) best = s;
    }
  }
  if (best) return best.id;

  if (targetTitle === DEEP_READ_SESSION_TITLE || targetTitle === LEGACY_DEEP_READ_SESSION_TITLE) {
    for (const s of list) {
      if (!s || !s.id) continue;
      const t = String(s.title || "").trim();
      const isLegacyPaperRead =
        /^(?:\u7cbe\u8bfb|Deep\s*Read)[：:]/i.test(t) ||
        /^Provide a high-signal, no-fluff deep read/i.test(t) ||
        /^\u8bf7\u7528\u4e2d\u6587\u7cbe\u8bfb\u8fd9\u7bc7\u6700\u65b0\u7684\s*AI\s*\u6587\u7ae0\/\u8bba\u6587/.test(t) ||
        /^\u8bf7\u7528\u4e2d\u6587\u7cbe\u8bfb\u8fd9\u7bc7\u8bba\u6587/.test(t) ||
        t === "\u5e26\u6211\u8bfb\u61c2\u8fd9\u7bc7\u8bba\u6587";
      if (isLegacyPaperRead && (!best || (s.updatedAt || 0) > (best.updatedAt || 0))) {
        best = s;
      }
    }
  }
  return best ? best.id : "";
}

// 统一管理每家模型专属长驻对话（如「AI 情报精读」「AI 代码审查」）的串行队列与会话 ID 复用：
// 1. 维护同步内存缓存 `memIds`，确保快速连续点击时零延迟读到上一轮刚创建的会话 ID；
// 2. 若已保存的 `savedId` 暂时未出现在快照前 N 条（如深度思考摘要尚未刷盘），通过 `provider.hasSessionOnDisk(savedId)` 二次确认存活，绝不误丢弃有效 ID 另开新框
// Shared per-harness sequential task queue and persistent session ID resolver with synchronous memory cache & disk liveness fallback
function createPersistentSessionCoordinator(store, targetTitle = DEEP_READ_SESSION_TITLE) {
  const queues = new Map();
  const memIds = new Map();
  // 读取指定模型当前缓存或已持久化的固定会话 ID
  const getSaved = (harnessId) => {
    if (memIds.has(harnessId)) return memIds.get(harnessId);
    const persisted =
      store && typeof store.get === "function" ? String(store.get(harnessId) || "").trim() : "";
    if (persisted) memIds.set(harnessId, persisted);
    return persisted;
  };
  // 同步更新内存缓存与持久化存储中的固定会话 ID
  const saveSessionId = (harnessId, sessionId) => {
    const clean = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!clean) return;
    memIds.set(harnessId, clean);
    if (store && typeof store.set === "function") {
      Promise.resolve(store.set(harnessId, clean)).catch(() => {});
    }
  };
  // 当某个固定会话被删除或归档时，按匹配 ID 清空对应模型的缓存记录
  const clearIfMatch = (harnessId, sessionId) => {
    const clean = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!clean) return;
    const current = getSaved(harnessId);
    if (current && current === clean) {
      memIds.delete(harnessId);
      if (store && typeof store.set === "function") {
        Promise.resolve(store.set(harnessId, "")).catch(() => {});
      }
    }
  };
  return {
    // 检查指定模型当前是否已有正在排队执行的持久会话任务
    isBusy: (harnessId) => queues.has(harnessId),
    // 将任务排入指定模型的串行队列，避免多篇精读或多次审查并发抢占同一对话框
    enqueue(harnessId, taskFn) {
      const prev = queues.get(harnessId) || Promise.resolve();
      const run = prev.catch(() => {}).then(taskFn);
      queues.set(harnessId, run);
      run.finally(() => {
        if (queues.get(harnessId) === run) queues.delete(harnessId);
      });
      return run;
    },
    saveSessionId,
    clearIfMatch,
    // 解析并验证指定模型当前仍存活的持久会话 ID（含磁盘存活二次兜底）
    resolveSessionId(registry, harnessId) {
      const provider = registry.get(harnessId);
      const savedId = getSaved(harnessId);
      if (!provider) return savedId;
      provider.invalidateCache();
      const snap = provider.getSnapshot({ maxSessionsPerHarness: 200, hideAutomatedReviews: true });
      let resolved = resolveDeepReadSessionId(snap.sessions, savedId, targetTitle);
      if (
        savedId &&
        resolved !== savedId &&
        typeof provider.hasSessionOnDisk === "function" &&
        provider.hasSessionOnDisk(savedId)
      ) {
        resolved = savedId;
      }
      if (resolved) {
        saveSessionId(harnessId, resolved);
      } else if (savedId) {
        memIds.delete(harnessId);
      }
      return resolved;
    },
  };
}

// 识别本地文件是否为学术论文 / 文献手稿（PDF / LaTeX / BibTeX / ArXiv 编号文档等），以便将其精读与分析统一定向至固定精读会话
// Detect whether a local file is an academic paper or literature document so paper analyses reuse the single Deep-Read session
const REPO_DOC_NAMES = new Set([
  "readme.md",
  "agents.md",
  "claude.md",
  "gemini.md",
  "shared_memory.md",
  "changelog.md",
  "contributing.md",
  "license.md",
  "skill.md",
]);

// 判断文件路径是否为学术论文或文献文档（PDF / TeX / Bib / ArXiv 编号文稿），以便自动路由至精读会话
function isPaperDocumentPath(filePath = "") {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  const base = path.basename(norm);
  const lowerBase = base.toLowerCase();
  if (REPO_DOC_NAMES.has(lowerBase)) return false;
  const ext = path.extname(lowerBase);
  if (ext === ".pdf" || ext === ".tex" || ext === ".bib" || ext === ".epub" || ext === ".djvu") {
    return true;
  }
  if (ext === ".md" || ext === ".mdx" || ext === ".txt" || ext === ".html") {
    if (/\b\d{4}\.\d{4,5}(?:v\d+)?\b/i.test(norm)) return true;
    if (/\u8bba\u6587|\u6587\u732e|\u7cbe\u8bfb/.test(norm)) return true;
    if (/(?:^|[/\\._\s-])(?:paper|papers|arxiv|preprint|literature|manuscript)(?:$|[/\\._\s-])/i.test(norm)) {
      return true;
    }
  }
  return false;
}

// 纯本地汇总今日 / 7日 / 全部活跃会话的 Token 消耗（不访问任何外部云端配额接口）
// Summarize local session token usage across Today, 7d, and All loaded sessions
function summarizeTokenTelemetry(sessions = [], nowMs = Date.now()) {
  const dayStart = new Date(nowMs);
  dayStart.setHours(0, 0, 0, 0);
  const todayCutoff = dayStart.getTime();
  const weekCutoff = nowMs - 7 * 24 * 3600 * 1000;

  let todayTokens = 0;
  let weekTokens = 0;
  let totalTokens = 0;
  const byHarness = { antigravity: 0, codex: 0, claude: 0 };
  const weekByHarness = { antigravity: 0, codex: 0, claude: 0 };

  for (const s of Array.isArray(sessions) ? sessions : []) {
    const tok = Math.max(0, Math.floor(Number(s?.tokensUsed) || 0));
    if (!tok) continue;
    totalTokens += tok;
    if (s.harness && s.harness in byHarness) byHarness[s.harness] += tok;
    const ts = Number(s.updatedAt) || 0;
    if (ts >= todayCutoff) todayTokens += tok;
    if (ts >= weekCutoff) {
      weekTokens += tok;
      if (s.harness && s.harness in weekByHarness) weekByHarness[s.harness] += tok;
    }
  }

  return {
    todayTokens,
    todayLabel: formatTokenCount(todayTokens) || "0",
    weekTokens,
    weekLabel: formatTokenCount(weekTokens) || "0",
    totalTokens,
    totalLabel: formatTokenCount(totalTokens) || "0",
    byHarness,
    weekByHarness,
  };
}

// 通用 HTML 转义工具（供 Studio 导出、守护进程看板与 Webview 模板共用，消除多处重复定义）
// Shared HTML entity escaper across Studio exports, Live Room dashboard, and UI templates
function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 判断给定操作系统 PID 是否仍在运行（使用信号 0 零副作用探测）
// Zero-side-effect OS process liveness probe via signal 0
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

// 将可选的 ID 集合（Set 或 Array）归一化为 Set 或 null，供三端焦点探测共用
// Normalize optional allow-list (`Set | Array | null`) into `Set | null`
function toIdAllowSet(validIds) {
  if (validIds instanceof Set) return validIds;
  if (Array.isArray(validIds)) return new Set(validIds);
  return null;
}

// 安全删除本地文件或文件夹：优先移入操作系统废纸篓，跨磁盘分区或无桌面环境时自动回退
async function removePathWithTrash(vscodeApi, targetPath) {
  const norm = normalizePath(targetPath);
  if (!norm) return false;
  let existsOnDisk = false;
  try {
    fs.lstatSync(norm);
    existsOnDisk = true;
  } catch {
    return false;
  }
  if (!existsOnDisk) return false;
  const homeNorm = normalizePath(HOME);
  if (norm === "/" || /^[A-Za-z]:[\\/]?$/.test(norm) || norm === homeNorm) {
    throw new Error("Refusing to delete system root or user home directory");
  }
  if (vscodeApi?.workspace?.fs?.delete && vscodeApi?.Uri?.file) {
    try {
      await vscodeApi.workspace.fs.delete(vscodeApi.Uri.file(norm), {
        recursive: true,
        useTrash: true,
      });
      return true;
    } catch {}
  }
  const tmpNorm = normalizePath(os.tmpdir());
  const isEphemeralTmp =
    norm.startsWith(tmpNorm + path.sep) ||
    norm.startsWith("/tmp/") ||
    norm.startsWith("/private/tmp/");
  if (!isEphemeralTmp) {
    const osTrashDir =
      process.platform === "darwin"
        ? path.join(HOME, ".Trash")
        : process.platform === "linux"
          ? path.join(process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share"), "Trash", "files")
          : "";
    if (osTrashDir && (process.platform !== "darwin" || fs.existsSync(osTrashDir))) {
      try {
        fs.mkdirSync(osTrashDir, { recursive: true });
        const base = path.basename(norm);
        let dest = path.join(osTrashDir, base);
        if (fs.existsSync(dest)) {
          const ext = path.extname(base);
          const stem = ext ? base.slice(0, -ext.length) : base;
          dest = path.join(osTrashDir, `${stem}-${Date.now()}${ext}`);
        }
        try {
          fs.renameSync(norm, dest);
        } catch (moveErr) {
          if (moveErr && moveErr.code === "EXDEV") {
            fs.cpSync(norm, dest, { recursive: true });
            fs.rmSync(norm, { recursive: true, force: true });
          } else {
            throw moveErr;
          }
        }
        return true;
      } catch {}
    }
  }
  fs.rmSync(norm, { recursive: true, force: true });
  return true;
}

module.exports = {
  HOME,
  DEEP_READ_SESSION_TITLE,
  CODE_REVIEW_SESSION_TITLE,
  normalizePath,
  projectNameFromPath,
  parseTimestampMs,
  cleanTitle,
  computeStepTokensPerSec,
  formatTokenCount,
  prettifyModelLabel,
  normalizeTelemetry,
  unwrapQuotedPath,
  isExistingFile,
  isOpenableFolder,
  resolveStandaloneWorkspaceDir,
  ensureStandaloneWorkspaceDir,
  isStandaloneScratchDir,
  isTooBroadDir,
  isNoiseFilePath,
  deriveSessionFilesLabel,
  buildSessionFileEntries,
  createProject,
  createSession,
  sortSessionsPinnedFirst,
  parseAuxiliaryPanelHarness,
  resolveDeepReadSessionId,
  createPersistentSessionCoordinator,
  isPaperDocumentPath,
  summarizeTokenTelemetry,
  escapeHtml,
  isPidAlive,
  toIdAllowSet,
  removePathWithTrash,
  isSafeSessionId,
  isStrictSubpath,
  withFileLockSync,
  atomicWriteTextSync,
  atomicMutateJsonSync,
  StringDecoder,
};
