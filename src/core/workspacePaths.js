// 统一工作区路径、独立会话目录和安全路径判断
"use strict";

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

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

// 从文件夹绝对路径提取简洁的项目名称（取末尾目录名）
function projectNameFromPath(p) {
  const norm = normalizePath(p);
  if (!norm) return "";
  return path.basename(norm) || norm;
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
  "developer",
  "repos",
  "repositories",
  "github",
  "orca",
  "documents/orca",
  "documents/orca/projects",
  "documents/orca/workspaces",
  "documents/projects",
  "documents/workspace",
  "documents/workspaces",
  "documents/code",
  "documents/github",
  "documents/repos",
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
function isStandaloneScratchDir(dirPath, baseHome = HOME, { explicitProject = false } = {}) {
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
      (!explicitProject && rel.startsWith("documents/codex/")) ||
      rel === "documents/conversations" ||
      (!explicitProject && rel.startsWith("documents/conversations/"))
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

// Only the host Trash operation may remove the item. Surface failures to the caller.
async function removePathWithTrash(vscodeApi, targetPath) {
  const norm = normalizePath(targetPath);
  if (!norm) return false;
  try {
    fs.lstatSync(norm);
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
  const homeNorm = normalizePath(HOME);
  if (norm === "/" || /^[A-Za-z]:[\\/]?$/.test(norm) || norm === homeNorm) {
    throw new Error("Refusing to delete system root or user home directory");
  }
  if (vscodeApi?.workspace?.fs?.delete && vscodeApi?.Uri?.file) {
    await vscodeApi.workspace.fs.delete(vscodeApi.Uri.file(norm), {
      recursive: true,
      useTrash: true,
    });
    return true;
  }
  throw new Error("System Trash is unavailable. The item was kept on disk.");
}

module.exports = {
  HOME,
  normalizePath,
  projectNameFromPath,
  unwrapQuotedPath,
  isExistingFile,
  isOpenableFolder,
  resolveStandaloneWorkspaceDir,
  ensureStandaloneWorkspaceDir,
  isStandaloneScratchDir,
  isTooBroadDir,
  removePathWithTrash,
  isSafeSessionId,
  isStrictSubpath,
};
