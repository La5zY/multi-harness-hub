/**
 * 文件变更缓存、大文件首尾读取与增量 JSONL 扫描工具。
 * 避免每次刷新都全量重读大体积会话日志，降低 CPU 与磁盘开销。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath } = require("./workspacePaths");

// 按 (key, signature) 缓存解析结果，带上限防止长驻进程内存缓慢膨胀
// Bounded memoization cache keyed by stat signatures to cap memory in long-lived extension hosts
class StatCache {
  // 初始化带容量上限的按文件状态签名 LRU 缓存池
  constructor(maxEntries = 512) {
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

// 用文件的 ctime + mtime + size 生成变更指纹，连同字节数不变的原地替换也能识别到
function statToken(targetPath) {
  if (!targetPath) return "0";
  try {
    // 同一毫秒内可能原子替换两个等长文件；节点号和纳秒时间可以识别这类更新。
    const st = fs.statSync(targetPath, { bigint: true });
    return `${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
  } catch {
    return "0";
  }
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

// 只读文件末尾指定字节（跳过动辄几十 MB 的历史对话全文，毫秒级拿到最新状态与遥测）
// Read only the trailing `maxBytes` of a file so large JSONL logs never block the extension host
function readFileTailUtf8(filePath, maxBytes = 32 * 1024) {
  if (!filePath) return "";
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return "";
    fd = fs.openSync(filePath, "r");
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const readBytes = fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    return buf.subarray(0, readBytes).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// 同时读取大文件的开头和结尾（小于阈值时一次读完，避免首尾窗口重叠导致重复统计）
// Read both head and tail slices of a file (single read when small so windows never overlap)
function readFileHeadTailUtf8(filePath, headBytes = 36 * 1024, tailBytes = 64 * 1024) {
  if (!filePath) return null;
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    fd = fs.openSync(filePath, "r");
    let head = "";
    let tail = "";
    if (st.size <= headBytes + Math.max(0, tailBytes)) {
      const buf = Buffer.alloc(st.size);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, st.size, 0)).toString("utf8");
    } else {
      if (headBytes > 0) {
        const headBuf = Buffer.alloc(headBytes);
        head = headBuf.subarray(0, fs.readSync(fd, headBuf, 0, headBytes, 0)).toString("utf8");
      }
      if (tailBytes > 0) {
        const tailBuf = Buffer.alloc(tailBytes);
        tail = tailBuf.subarray(0, fs.readSync(fd, tailBuf, 0, tailBytes, st.size - tailBytes)).toString("utf8");
      }
    }
    return { head, tail, size: st.size, mtimeMs: st.mtimeMs || 0 };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// 增量按行扫描 JSONL 日志：每次只读上次位置之后新追加的字节；未写完的半截末尾行留到下次再读
class IncrementalJsonlIndex {
  // 初始化增量 JSONL 字节偏移索引器
  constructor(maxEntries = 256) {
    this._max = maxEntries;
    this._entries = new Map();
  }

  // 对指定 JSONL 文件执行增量扫描：只读取上次已消费换行符之后新追加的完整行
  scan(filePath, createState, onLine) {
    if (!filePath) return createState();
    let st;
    try {
      st = fs.statSync(filePath, { bigint: true });
    } catch {
      this._entries.delete(filePath);
      return createState();
    }
    if (!st.isFile() || st.size <= 0) {
      this._entries.delete(filePath);
      return createState();
    }

    const entry = this._entries.get(filePath);
    const unchanged = entry && entry.size === st.size && entry.ino === st.ino &&
      entry.dev === st.dev && entry.mtimeNs === st.mtimeNs && entry.ctimeNs === st.ctimeNs;
    if (unchanged) {
      this._entries.delete(filePath);
      this._entries.set(filePath, entry);
      return entry.state;
    }

    let fd;
    let nextEntry;
    try {
      fd = fs.openSync(filePath, "r");
      // 以真正打开的文件为准，避免 stat 后被另一进程原子替换时拼接两个不同文件。
      st = fs.fstatSync(fd, { bigint: true });
      const size = Number(st.size);
      let append = entry && st.ino === entry.ino && st.dev === entry.dev &&
        st.size > entry.size && st.mtimeNs >= entry.mtimeNs;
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
          if (line) onLine(line, state);
          fragments = [];
          start = end + 1;
          consumedThrough = offset + start;
        }
        if (start < read) fragments.push(Buffer.from(chunk.subarray(start)));
        offset += read;
      }
      // 导入的 JSONL 可能没有末尾换行；只接纳已完整闭合的小记录，半行保留至下次追加。
      if (fragments.length && size - consumedThrough <= 512 * 1024) {
        const last = Buffer.concat(fragments).toString("utf8").trim();
        let valid = false;
        try { JSON.parse(last); valid = true; } catch {}
        if (valid) {
          onLine(last, state);
          consumedThrough = offset;
          unterminated = true;
        }
      }
      const boundary = Buffer.alloc(Math.min(size, 64));
      if (boundary.length) fs.readSync(fd, boundary, 0, boundary.length, size - boundary.length);
      nextEntry = { state, byteOffset: consumedThrough, boundary, unterminated,
        size: st.size, ino: st.ino, dev: st.dev, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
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
  statDirFilesToken,
  readFileTailUtf8,
  readFileHeadTailUtf8,
  listDirectoryEntries,
};
