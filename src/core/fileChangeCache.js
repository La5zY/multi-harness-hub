/**
 * 文件变更缓存、大文件首尾读取与增量 JSONL 扫描工具。
 * 避免每次刷新都全量重读大体积会话日志，降低 CPU 与磁盘开销。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { HOME, normalizePath } = require("./workspacePaths");
const rustBridge = require("./rustBridge");
const _origOpenSync = fs.openSync;
const _origReadSync = fs.readSync;
const _origFstatSync = fs.fstatSync;
const _hasUnmockedNativeFs = () =>
  fs.openSync === _origOpenSync &&
  fs.readSync === _origReadSync &&
  fs.fstatSync === _origFstatSync;

// 按 (key, signature) 缓存解析结果，带上限防止长驻进程内存缓慢膨胀
// Bounded memoization cache keyed by stat signatures to cap memory in long-lived extension hosts
class StatCache {
  // 初始化带容量上限的按文件状态签名 LRU 缓存池
  constructor(maxEntries = 192) {
    this._max = maxEntries;
    this._map = new Map();
  }

  // 当缓存键存在且文件状态签名未变时命中返回，并刷新最近访问顺序
  get(key, sig) {
    const hit = this._map.get(key);
    if (!hit || hit.sig !== sig) return undefined;
    this._map.delete(key);
    this._map.set(key, hit);
    return hit.value;
  }

  // 写入新的签名与计算结果，超出最大容量时自动淘汰最久未访问条目
  set(key, sig, value) {
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, { sig, value });
    if (this._map.size > this._max) {
      const oldestKey = this._map.keys().next().value;
      this._map.delete(oldestKey);
    }
    return value;
  }

  // 按键精确失效单条缓存记录，确保跨进程锁内重读磁盘最新状态
  delete(key) {
    return this._map.delete(key);
  }

  // 清空全部内存缓存条目
  clear() {
    this._map.clear();
  }
}

// Windows 可在相同时间戳内改写等长文件。复用现有目录 watcher 的事件序号，
// 对日志中未覆盖取样的旧行也能失效。未知文件名或记录上限触发整代更新。
const changedWindowsFiles = new Map();
let windowsGeneration = 0;
let windowsFallback = 0;
function noteNativeFileChange(filePath = "") {
  if (process.platform !== "win32") return;
  if (filePath && !/(?:\.jsonl|\.sqlite|\.db|\.vscdb|-wal)$/i.test(filePath)) return;
  windowsGeneration++;
  if (!filePath || changedWindowsFiles.size >= 1024) {
    windowsFallback = windowsGeneration;
    changedWindowsFiles.clear();
  }
  if (filePath) changedWindowsFiles.set(path.resolve(filePath), windowsGeneration);
}
function fileGeneration(filePath) {
  return changedWindowsFiles.get(path.resolve(filePath)) || windowsFallback;
}

// 在现有描述符上每次最多读 768 字节；短文件全部核对，长文件取头、中、尾。
function windowsContentSample(fd, size) {
  const hash = createHash("sha256");
  const length = Math.min(size, 256);
  const sample = Buffer.allocUnsafe(Math.min(size, 768));
  const positions = size <= 768 ? [0] : [0, Math.floor((size - length) / 2), size - length];
  for (const position of positions) {
    const bytes = size <= 768 ? size : length;
    let offset = 0;
    while (offset < bytes) {
      const n = fs.readSync(fd, sample, offset, bytes - offset, position + offset);
      if (!n) throw new Error("File changed during content sampling");
      offset += n;
    }
    hash.update(sample.subarray(0, bytes));
  }
  return hash.digest("hex");
}

// 大批目录枚举仍只查元数据；正在显示的原生轮次可要求核验 Windows 内容。
function statToken(targetPath, verifyNativeContent = false) {
  if (!targetPath) return "0";
  let fd;
  try {
    const windows = process.platform === "win32";
    const verify = windows && verifyNativeContent === true;
    if (verify) fd = fs.openSync(targetPath, "r");
    const st = verify ? fs.fstatSync(fd, { bigint: true }) : fs.statSync(targetPath, { bigint: true });
    const metadata = `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
    if (!windows) return metadata;
    const revision = fileGeneration(targetPath);
    return verify && st.isFile() ? `${metadata}:${revision}:${windowsContentSample(fd, Number(st.size))}` : `${metadata}:${revision}`;
  } catch {
    return "0";
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// 扫描目录内匹配后缀文件的 stat 摘要（用于快速判断是否需要重新读库/解析）
// Build a compact mtime+size signature for matching files in a directory
function statDirFilesToken(dirPath, filterFn = null) {
  if (!dirPath || !fs.existsSync(dirPath)) return "0";
  const parts = [statToken(dirPath)];
  try {
    const names = fs.readdirSync(dirPath);
    for (const name of names) {
      if (filterFn && !filterFn(name)) continue;
      parts.push(`${name}=${statToken(path.join(dirPath, name))}`);
    }
  } catch {}
  return parts.join(",");
}

const IGNORED_DIR_ENTRIES = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".cache",
  ".Trash",
  ".Spotlight-V100",
  ".fseventsd",
  ".obsidian",
]);

const ALLOWED_DOT_ENTRIES = new Set([
  ".github",
  ".vscode",
  ".gitignore",
  ".env.example",
  ".editorconfig",
]);

const HOME_IGNORED_DIRS = new Set([
  "Library",
  "Applications",
  "Movies",
  "Music",
  "Pictures",
  "Public",
]);

// 按需读取单层目录，目录在前、文件在后，安全处理软链接与大目录截断
// Read a single directory level on demand, directories first, safely handling symlinks
function listDirectoryEntries(dirPath, limit = 160) {
  const norm = normalizePath(dirPath);
  if (!norm) {
    return { ok: false, dirPath: "", entries: [], truncated: false, error: "Invalid path" };
  }
  let stat;
  try {
    stat = fs.statSync(norm);
  } catch {
    return { ok: false, dirPath: norm, entries: [], truncated: false, error: "Directory not found" };
  }
  if (!stat.isDirectory()) {
    return { ok: false, dirPath: norm, entries: [], truncated: false, error: "Not a directory" };
  }

  let rawEntries;
  try {
    rawEntries = fs.readdirSync(norm, { withFileTypes: true });
  } catch {
    return { ok: false, dirPath: norm, entries: [], truncated: false, error: "Permission denied" };
  }

  const isHomeDir = norm === normalizePath(HOME);
  const dirs = [];
  const files = [];

  for (const ent of rawEntries) {
    const name = ent.name;
    if (!name || IGNORED_DIR_ENTRIES.has(name)) continue;
    if (name.startsWith(".") && !ALLOWED_DOT_ENTRIES.has(name)) continue;
    if (isHomeDir && HOME_IGNORED_DIRS.has(name)) continue;

    const fullPath = path.join(norm, name);
    let isDir = ent.isDirectory();
    let isFile = ent.isFile();
    if (ent.isSymbolicLink()) {
      try {
        const target = fs.statSync(fullPath);
        isDir = target.isDirectory();
        isFile = target.isFile();
      } catch {
        continue;
      }
    }
    if (!isDir && !isFile) continue;

    if (isDir) {
      dirs.push({ name, path: fullPath, isDir: true, ext: "" });
    } else {
      const ext = path.extname(name).replace(/^\./, "").toLowerCase();
      files.push({ name, path: fullPath, isDir: false, ext });
    }
  }

  // 按自然数字与字母不区分大小写顺序比较两个目录或文件名称
  const cmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  dirs.sort(cmp);
  files.sort(cmp);

  const combined = [...dirs, ...files];
  const safeLimit = Math.max(10, Math.min(400, Number(limit) || 160));
  return {
    ok: true,
    dirPath: norm,
    entries: combined.slice(0, safeLimit),
    truncated: combined.length > safeLimit,
    error: "",
  };
}

// 打开后用同一个描述符判断文件类型及代际。非阻塞打开可避免误遇管道时挂住宿主。
function withRegularFile(filePath, read, flags = 0) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | flags);
    const st = fs.fstatSync(fd);
    return st.isFile() ? read(fd, st) : null;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// 日志轮换时路径和修改时间可能完全不变，用打开的文件身份区分缓存。
function fileRevision(st) {
  return [st.dev, st.ino, st.birthtimeMs, st.ctimeMs, st.mtimeMs, st.size].join(":");
}

// 按指定范围读取；文件同时截短时仅返回仍可读取的字节。
function readUtf8Range(fd, offset, length) {
  const buffer = Buffer.alloc(length);
  let used = 0;
  while (used < length) {
    const count = fs.readSync(fd, buffer, used, length - used, offset + used);
    if (!count) break;
    used += count;
  }
  return buffer.subarray(0, used).toString("utf8");
}

// 只读取实际打开的文件末尾，大小和偏移均从同一代文件取得（生产环境优先走 Rust 零拷贝 `mmap` 热路径）。
function readFileTailUtf8(filePath, maxBytes = 32 * 1024) {
  if (filePath && _hasUnmockedNativeFs()) {
    const fast = rustBridge.readTailUtf8(filePath, maxBytes);
    if (typeof fast === "string") return fast;
  }
  return withRegularFile(filePath, (fd, st) => {
    const len = Math.min(st.size, maxBytes);
    return readUtf8Range(fd, st.size - len, len);
  }) || "";
}

// 小文件完整读取，大文件分开读取首尾；阈值可独立于首尾截取的大小（生产环境优先走 Rust 零拷贝 `mmap` 热路径）。
function readFileHeadTailUtf8(filePath, headBytes = 36 * 1024, tailBytes = 64 * 1024,
  wholeFileLimit = headBytes + Math.max(0, tailBytes)) {
  if (filePath && _hasUnmockedNativeFs()) {
    const fast = rustBridge.readHeadTailUtf8(filePath, headBytes, tailBytes, wholeFileLimit);
    if (fast !== undefined) return fast;
  }
  return withRegularFile(filePath, (fd, st) => {
    if (!st.size) return null;
    const whole = st.size <= wholeFileLimit;
    const headLen = whole ? st.size : Math.min(headBytes, st.size);
    const tailLen = whole ? 0 : Math.min(tailBytes, st.size - headLen);
    return { head: readUtf8Range(fd, 0, headLen), tail: readUtf8Range(fd, st.size - tailLen, tailLen),
      size: st.size, mtimeMs: st.mtimeMs || 0, revision: fileRevision(st) };
  });
}

// 增量按行扫描 JSONL 日志：每次只读上次位置之后新追加的字节；未写完的半截末尾行留到下次再读
class IncrementalJsonlIndex {
  // 初始化增量 JSONL 字节偏移索引器
  constructor(maxEntries = 96) {
    this._max = maxEntries;
    this._entries = new Map();
  }

  // 增量索引只在文件和解析上下文都相同时复用，例如同一会话 ID 或相对路径的基准目录。
  scan(filePath, createState, onLine, context = "") {
    if (!filePath) return createState();
    let fd;
    let nextEntry;
    try {
      // 在同一个描述符上判断缓存命中和读取追加内容，轮转后的文件不会与旧记录拼接。
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.size <= 0) {
        this._entries.delete(filePath);
        return createState();
      }
      const size = Number(st.size);
      const windows = process.platform === "win32";
      const revision = windows ? fileGeneration(filePath) : 0;
      const sample = windows ? windowsContentSample(fd, size) : "";
      const cached = this._entries.get(filePath);
      const entry = cached?.context === context ? cached : undefined;
      if (entry && entry.size === st.size && entry.ino === st.ino && entry.dev === st.dev &&
          entry.birthtimeNs === st.birthtimeNs && entry.mtimeNs === st.mtimeNs && entry.ctimeNs === st.ctimeNs &&
          entry.revision === revision && entry.sample === sample) {
        this._entries.delete(filePath);
        this._entries.set(filePath, entry);
        return entry.state;
      }
      let append = entry && st.ino === entry.ino && st.dev === entry.dev &&
        st.birthtimeNs === entry.birthtimeNs && st.size > entry.size && st.mtimeNs >= entry.mtimeNs;
      if (append && windows) append = windowsContentSample(fd, Number(entry.size)) === entry.sample;
      if (append && entry.boundary.length) {
        const previous = Buffer.alloc(entry.boundary.length);
        append = fs.readSync(fd, previous, 0, previous.length, Number(entry.size) - previous.length) === previous.length &&
          previous.equals(entry.boundary);
      }
      if (append && entry.unterminated) {
        const delimiter = Buffer.alloc(1);
        fs.readSync(fd, delimiter, 0, 1, entry.byteOffset);
        append = delimiter[0] === 10 || delimiter[0] === 13;
      }
      const state = append ? entry.state : createState();
      let offset = append ? entry.byteOffset : 0;
      let consumedThrough = offset;
      let unterminated = false;
      // 单次只分配一个 64 KiB 读取块；跨块记录在完整换行后统一解码，保留 UTF-8 字符。
      const buf = Buffer.alloc(Math.min(64 * 1024, size) || 1);
      let fragments = [];
      while (offset < size) {
        const read = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
        if (!read) break;
        const chunk = buf.subarray(0, read);
        let start = 0;
        let end;
        while ((end = chunk.indexOf(10, start)) !== -1) {
          const last = chunk.subarray(start, end);
          const line = (fragments.length ? Buffer.concat([...fragments, last]) : last).toString("utf8").replace(/\r$/, "");
          // 轮次索引只记字节范围。点击时再读取对应原文，避免常驻保留长回复和附件。
          if (line) onLine(line, state, consumedThrough, offset + end - consumedThrough);
          fragments = [];
          start = end + 1;
          consumedThrough = offset + start;
        }
        if (start < read) fragments.push(Buffer.from(chunk.subarray(start)));
        offset += read;
      }
      // 大型原生记录也可能没有末尾换行。尚未闭合的长对象留到下一次追加，不反复解析。
      if (fragments.length && (size - consumedThrough <= 512 * 1024 ||
          fragments.at(-1).toString("utf8").trimEnd().endsWith("}"))) {
        const last = Buffer.concat(fragments).toString("utf8").trim();
        let valid = false;
        try { JSON.parse(last); valid = true; } catch {}
        if (valid) {
          onLine(last, state, consumedThrough, offset - consumedThrough);
          consumedThrough = offset;
          unterminated = true;
        }
      }
      const boundary = Buffer.alloc(Math.min(size, 64));
      if (boundary.length) fs.readSync(fd, boundary, 0, boundary.length, size - boundary.length);
      nextEntry = { state, context, byteOffset: consumedThrough, boundary, unterminated,
        size: st.size, ino: st.ino, dev: st.dev, birthtimeNs: st.birthtimeNs, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs,
        revision, sample };
    } catch {
      this._entries.delete(filePath);
      return createState();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    this._entries.delete(filePath);
    this._entries.set(filePath, nextEntry);
    if (this._entries.size > this._max) {
      const oldest = this._entries.keys().next().value;
      if (oldest !== undefined) this._entries.delete(oldest);
    }
    return nextEntry.state;
  }

  // 清空所有文件的增量扫描偏移记录
  clear() {
    this._entries.clear();
  }
}

// 带最长等待上限的防抖触发器：连续高频事件会合并成一次执行，但最多等待 maxWaitMs 就会强制执行一次，避免界面长时间不更新
function createBoundedCoalescer(fn, { debounceMs = 60, maxWaitMs = 180 } = {}) {
  let timer = null;
  let firstPendingAt = 0;
  let lastArg;

  // 立即清空合并窗口内累积的变更源并触发一次防抖回调
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    firstPendingAt = 0;
    const arg = lastArg;
    lastArg = undefined;
    fn(arg);
  };

  return {
    // 触发一次防抖调度（超过最长等待时间会立即执行，绝不无限饿死）
    trigger(arg) {
      lastArg = arg;
      const now = Date.now();
      if (!firstPendingAt) firstPendingAt = now;
      if (timer) clearTimeout(timer);
      const remainingMax = firstPendingAt + maxWaitMs - now;
      const wait = Math.max(0, Math.min(debounceMs, remainingMax));
      timer = setTimeout(flush, wait);
      if (typeof timer.unref === "function") timer.unref();
    },
    // 取消尚未触发的待执行定时器
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      firstPendingAt = 0;
    },
    // 销毁防抖器并清理内部定时器
    dispose() {
      this.cancel();
    },
  };
}

module.exports = {
  StatCache,
  IncrementalJsonlIndex,
  createBoundedCoalescer,
  statToken,
  noteNativeFileChange,
  statDirFilesToken,
  readFileTailUtf8,
  withRegularFile,
  fileRevision,
  readUtf8Range,
  readFileHeadTailUtf8,
  listDirectoryEntries,
};
