// 核对拖入文件的路径与内容，暂存没有可用路径的附件
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { decodeDroppedFile } = require("./fileTreeSync");
const { withFileLockSync, atomicWriteTextSync, isJsonObject } = require("./fileStore");
const { isPidAlive } = require("./cliProcesses");

// 剪贴板里的 @ 引用是普通文本。空格只需外层引号，保留 Windows 路径的原始分隔符。
function attachmentMention(filePath) {
  if (/["\r\n\t]/.test(filePath)) return "@" + JSON.stringify(filePath);
  return /\s/.test(filePath) ? `@"${filePath}"` : "@" + filePath;
}

// 直接打开文件验证读取权限。若浏览器还给了候选 URI，用同一描述符逐段核对拖入时的字节。
async function readableAttachmentStat(filePath, bytes) {
  if (!path.isAbsolute(filePath) || /^[\\/]{2}/.test(filePath)) throw new Error("Expected an absolute local path.");
  let handle;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    // Windows 普通文件句柄不能打开文件夹，单独核验目录访问权限。
    if (process.platform !== "win32" || bytes || !["EISDIR", "EPERM", "EACCES"].includes(error.code)) throw error;
    const directory = await fs.promises.opendir(filePath).catch(() => null);
    if (!directory) throw error;
    await directory.close();
    return fs.promises.stat(filePath);
  }
  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) return bytes ? null : stat;
    if (!stat.isFile()) throw new Error("Expected a regular file or folder.");
    if (!bytes) return stat;
    if (stat.size !== bytes.length) return false;
    const part = Buffer.alloc(Math.min(65536, bytes.length));
    for (let at = 0; at < bytes.length;) {
      const { bytesRead } = await handle.read(part, 0, Math.min(part.length, bytes.length - at), at);
      if (!bytesRead || !part.subarray(0, bytesRead).equals(bytes.subarray(at, at + bytesRead))) return false;
      at += bytesRead;
    }
    return attachmentStamp(await handle.stat()) === attachmentStamp(stat) ? stat : null;
  } finally {
    await handle.close();
  }
}

const _tokenLedgerPaths = new Map();

// 将路径规范化为跨进程一致的真实绝对路径（即使叶节点尚未创建也能解析祖先符号链接，消除 macOS /var 与 /private/var 偏差）
function _canonicalizePath(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value) return "";
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      tail.push(path.basename(cur));
      if (parent === cur) return resolved;
      cur = parent;
      try {
        const realAncestor = fs.realpathSync.native(cur);
        return path.join(realAncestor, ...tail.reverse());
      } catch {}
    }
  }
}

// 判断目标路径是否与参考路径相同或位于其目录内部
function _isSameOrInside(parentPath, candidatePath) {
  if (!parentPath || !candidatePath) return false;
  if (parentPath === candidatePath) return true;
  const rel = path.relative(parentPath, candidatePath);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

const BATCH_DIR_NAME_RE = /^\d{13}-[a-z0-9]+$/i;

// 解析候选路径所属的暂存根、批次目录与台账位置；限定在真实 Hub 状态根下，且当附件内部文件夹本身也叫 staged-attachments 时继续向上匹配真正的批次根
function _parseStagedBatchCandidate(rawPath, expectedStateDir = "") {
  const canonical = _canonicalizePath(rawPath);
  if (!canonical) return null;
  const expectedCanonicalState = expectedStateDir ? _canonicalizePath(expectedStateDir) : "";
  if (expectedCanonicalState) {
    const stageRoot = path.join(expectedCanonicalState, "staged-attachments");
    if (!_isSameOrInside(stageRoot, canonical) || canonical === stageRoot) return null;
    const rel = path.relative(stageRoot, canonical);
    const batchName = rel.split(path.sep)[0];
    if (!batchName || !BATCH_DIR_NAME_RE.test(batchName)) return null;
    return {
      canonical,
      stateRoot: expectedCanonicalState,
      stageRoot,
      batchDir: path.join(stageRoot, batchName),
      ledgerPath: path.join(expectedCanonicalState, "staged-attachments-ledger.json"),
    };
  }
  let cur = canonical;
  let child = "";
  for (;;) {
    if (path.basename(cur) === "staged-attachments" && child && BATCH_DIR_NAME_RE.test(path.basename(child))) {
      const stateRoot = path.dirname(cur);
      return {
        canonical,
        stateRoot,
        stageRoot: cur,
        batchDir: child,
        ledgerPath: path.join(stateRoot, "staged-attachments-ledger.json"),
      };
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return null;
    child = cur;
    cur = parent;
  }
}

// 返回指定状态目录对应的跨进程暂存所有权与引用台账路径
function _resolveLedgerPathForStateDir(stateDir) {
  const canonicalDir = _canonicalizePath(stateDir);
  return canonicalDir ? path.join(canonicalDir, "staged-attachments-ledger.json") : "";
}

// 读取跨进程暂存台账：仅 ENOENT 返回空结构，读错或损坏时抛错以保全磁盘文件
function _readStagedLedger(ledgerPath) {
  let raw;
  try {
    raw = fs.readFileSync(ledgerPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, batches: {}, refs: {} };
    throw error;
  }
  const data = JSON.parse(raw);
  if (!isJsonObject(data) || !isJsonObject(data.batches) || !isJsonObject(data.refs)) {
    throw new Error("Invalid staged attachment ledger structure");
  }
  return { version: 1, batches: { ...data.batches }, refs: { ...data.refs } };
}

// 在跨进程文件锁保护下原子更新暂存所有权与引用台账
function _mutateStagedLedger(ledgerPath, mutator) {
  if (!ledgerPath) return null;
  return withFileLockSync(ledgerPath, () => {
    const ledger = _readStagedLedger(ledgerPath);
    const result = mutator(ledger);
    if (result !== false) {
      atomicWriteTextSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", { defaultMode: 0o600 });
    }
    return result;
  });
}

// 仅对已在 Hub 台账中登记批次所有权的真实暂存路径执行引用更新；外部同名目录绝不建账，暂存引用落盘失败时显式抛错阻止发送
function markStagedAttachmentReferenced(filePath, options = {}) {
  const stateDir = typeof options === "string" ? options : String(options?.stateDir || "").trim();
  const deliveryToken = typeof options === "object" && options ? String(options.deliveryToken || "").trim() : "";
  const candidate = _parseStagedBatchCandidate(filePath, stateDir);
  if (!candidate) return { staged: false, persisted: false };
  if (!fs.lstatSync(candidate.ledgerPath, { throwIfNoEntry: false })?.isFile()) {
    return { staged: false, persisted: false };
  }
  let ownedByHub = false;
  _mutateStagedLedger(candidate.ledgerPath, (ledger) => {
    if (!isJsonObject(ledger.batches[candidate.batchDir])) {
      return false;
    }
    ownedByHub = true;
    const now = Date.now();
    const prev = isJsonObject(ledger.refs[candidate.canonical]) ? ledger.refs[candidate.canonical] : {};
    const previews = isJsonObject(prev.previews) ? { ...prev.previews } : {};
    const deliveries = isJsonObject(prev.deliveries) ? { ...prev.deliveries } : {};
    if (deliveryToken) {
      deliveries[deliveryToken] = { pid: process.pid, at: now };
    } else {
      deliveries.legacy = { pid: process.pid, at: now };
    }
    ledger.refs[candidate.canonical] = {
      permanent: true,
      previews,
      deliveries,
      updatedAt: now,
    };
    return true;
  });
  return { staged: ownedByHub, persisted: ownedByHub };
}

// 当接收端明确返回拒收（false / ok:false）时，仅撤销本次投递令牌的永久引用，保留其他有效投递或预览引用以便到期正常回收
function unmarkStagedAttachmentReferenced(filePath, options = {}) {
  const stateDir = typeof options === "string" ? options : String(options?.stateDir || "").trim();
  const deliveryToken = typeof options === "object" && options ? String(options.deliveryToken || "").trim() : "";
  if (!deliveryToken) return false;
  const candidate = _parseStagedBatchCandidate(filePath, stateDir);
  if (!candidate || !fs.lstatSync(candidate.ledgerPath, { throwIfNoEntry: false })?.isFile()) return false;
  try {
    return Boolean(
      _mutateStagedLedger(candidate.ledgerPath, (ledger) => {
        const prev = ledger.refs[candidate.canonical];
        if (!isJsonObject(prev)) return false;
        const deliveries = isJsonObject(prev.deliveries) ? { ...prev.deliveries } : {};
        if (!(deliveryToken in deliveries)) return false;
        delete deliveries[deliveryToken];
        const previews = isJsonObject(prev.previews) ? { ...prev.previews } : {};
        const stillPermanent = Object.keys(deliveries).length > 0;
        if (!stillPermanent && Object.keys(previews).length === 0) {
          delete ledger.refs[candidate.canonical];
        } else {
          ledger.refs[candidate.canonical] = {
            permanent: stillPermanent,
            previews,
            ...(stillPermanent ? { deliveries } : {}),
            updatedAt: Date.now(),
          };
        }
        return true;
      })
    );
  } catch {
    return false;
  }
}

// 为打开中的预览或在途读取按令牌跨进程固定真实已登记暂存路径引用，绝不在用户工程同名目录下创建台账
function pinStagedAttachmentPaths(paths, token, stateDir = "") {
  const key = String(token || "").trim();
  if (!key) return;
  const byLedger = new Map();
  for (const raw of Array.isArray(paths) ? paths : paths instanceof Set ? paths : [paths]) {
    const candidate = _parseStagedBatchCandidate(raw, stateDir);
    if (!candidate) continue;
    if (!fs.lstatSync(candidate.ledgerPath, { throwIfNoEntry: false })?.isFile()) continue;
    let entries = byLedger.get(candidate.ledgerPath);
    if (!entries) {
      entries = [];
      byLedger.set(candidate.ledgerPath, entries);
    }
    entries.push(candidate);
  }
  if (!byLedger.size) return;
  let tracked = _tokenLedgerPaths.get(key);
  if (!tracked) {
    tracked = new Set();
    _tokenLedgerPaths.set(key, tracked);
  }
  for (const [ledgerPath, candidates] of byLedger.entries()) {
    try {
      const wrote = _mutateStagedLedger(ledgerPath, (ledger) => {
        const now = Date.now();
        let anyPinned = false;
        for (const item of candidates) {
          if (!isJsonObject(ledger.batches[item.batchDir])) continue;
          const prev = isJsonObject(ledger.refs[item.canonical]) ? ledger.refs[item.canonical] : {};
          const previews = isJsonObject(prev.previews) ? { ...prev.previews } : {};
          const deliveries = isJsonObject(prev.deliveries) ? { ...prev.deliveries } : undefined;
          previews[key] = { pid: process.pid, at: now };
          ledger.refs[item.canonical] = {
            permanent: Boolean(prev.permanent),
            previews,
            ...(deliveries ? { deliveries } : {}),
            updatedAt: now,
          };
          anyPinned = true;
        }
        return anyPinned;
      });
      if (wrote) tracked.add(ledgerPath);
    } catch {}
  }
}

// 释放指定预览/在途令牌的跨进程引用固定
function unpinStagedAttachmentPaths(token) {
  const key = String(token || "").trim();
  if (!key) return;
  const ledgers = _tokenLedgerPaths.get(key);
  _tokenLedgerPaths.delete(key);
  if (!ledgers || !ledgers.size) return;
  for (const ledgerPath of ledgers) {
    try {
      _mutateStagedLedger(ledgerPath, (ledger) => {
        let mutated = false;
        for (const [refPath, info] of Object.entries(ledger.refs)) {
          if (!isJsonObject(info) || !isJsonObject(info.previews) || !(key in info.previews)) continue;
          delete info.previews[key];
          mutated = true;
          if (!info.permanent && Object.keys(info.previews).length === 0) {
            delete ledger.refs[refPath];
          }
        }
        return mutated;
      });
    } catch {}
  }
}

// 在台账锁内检查暂存文件是否仍被任意进程已发送/未确认/剪贴板引用，或仍被存活进程的预览/在途读取固定
function _isRefPinnedInLedger(ledger, canonicalFile) {
  let pruned = false;
  let pinned = false;
  for (const [refPath, info] of Object.entries(ledger.refs || {})) {
    if (!isJsonObject(info)) continue;
    const related = _isSameOrInside(refPath, canonicalFile) || _isSameOrInside(canonicalFile, refPath);
    if (isJsonObject(info.previews)) {
      for (const [tok, meta] of Object.entries(info.previews)) {
        const pid = Number(meta?.pid);
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !isPidAlive(pid)) {
          delete info.previews[tok];
          pruned = true;
        }
      }
      if (!info.permanent && Object.keys(info.previews).length === 0) {
        delete ledger.refs[refPath];
        pruned = true;
        continue;
      }
    }
    if (!related) continue;
    if (info.permanent === true) pinned = true;
    else if (isJsonObject(info.previews) && Object.keys(info.previews).length > 0) pinned = true;
  }
  return { pinned, pruned };
}

// 查询某条暂存路径当前是否仍处于跨进程固定或引用状态
function isStagedAttachmentPinned(filePath, stateDir = "") {
  const candidate = _parseStagedBatchCandidate(filePath, stateDir);
  if (!candidate || !fs.lstatSync(candidate.ledgerPath, { throwIfNoEntry: false })?.isFile()) return false;
  try {
    return withFileLockSync(candidate.ledgerPath, () => {
      const ledger = _readStagedLedger(candidate.ledgerPath);
      if (!isJsonObject(ledger.batches[candidate.batchDir])) return false;
      const { pinned, pruned } = _isRefPinnedInLedger(ledger, candidate.canonical);
      if (pruned) atomicWriteTextSync(candidate.ledgerPath, JSON.stringify(ledger, null, 2) + "\n", { defaultMode: 0o600 });
      return pinned;
    });
  } catch {
    // 无法确认引用状态时保守视为仍被引用，优先保全用户文件
    return true;
  }
}

// 登记本批在 batchDir 下新建的每一层祖先目录（仅用于空目录 rmdir，绝不递归删除）
function _collectCreatedDirs(batchDir, leafDir, existing = []) {
  const set = new Set(Array.isArray(existing) ? existing : []);
  let cur = _canonicalizePath(leafDir);
  while (cur && _isSameOrInside(batchDir, cur)) {
    set.add(cur);
    if (cur === batchDir) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return [...set];
}

// 每次投递使用独立的暂存目录。同名文件按拖动根节点分别保存，并逐文件将归属与创建指纹写入跨进程台账。
async function stageAttachmentEntry(batchDir, entry) {
  const segments = (entry?.relPath || "").split(process.platform === "win32" ? /[\\/]/ : "/")
    .filter(segment => segment && segment !== "." && segment !== "..");
  if (!segments.length) throw new Error("Missing local filename.");
  const root = Number.isSafeInteger(entry.rootIndex) && entry.rootIndex >= 0
    ? path.join(batchDir, String(entry.rootIndex)) : batchDir;
  const dest = path.resolve(root, ...segments);
  const rel = path.relative(root, dest);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error("Invalid local filename.");
  }
  const canonicalBatchDir = _canonicalizePath(batchDir);
  const batchCandidate = _parseStagedBatchCandidate(canonicalBatchDir);
  const ledgerPath = batchCandidate?.ledgerPath || "";
  let createdStat = null;
  if (entry.isDir) {
    await fs.promises.mkdir(dest, { recursive: true, mode: 0o700 });
  } else {
    const bytes = decodeDroppedFile(entry.base64);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const handle = await fs.promises.open(dest, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      createdStat = await handle.stat();
    } catch (error) {
      // A sibling in this folder may still be delivered. Remove the incomplete file.
      await fs.promises.unlink(dest).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  }
  const canonicalDest = _canonicalizePath(dest);
  if (ledgerPath) {
    _mutateStagedLedger(ledgerPath, (ledger) => {
      const rec = isJsonObject(ledger.batches[canonicalBatchDir])
        ? ledger.batches[canonicalBatchDir]
        : { createdAt: Date.now(), files: {}, dirs: [canonicalBatchDir] };
      if (!isJsonObject(rec.files)) rec.files = {};
      rec.dirs = _collectCreatedDirs(
        canonicalBatchDir,
        entry.isDir ? canonicalDest : path.dirname(canonicalDest),
        rec.dirs
      );
      if (!entry.isDir && createdStat) {
        rec.files[canonicalDest] = attachmentStamp(createdStat);
      }
      ledger.batches[canonicalBatchDir] = rec;
      return true;
    });
  }
  return path.join(root, segments[0]);
}

// 创建新的独立暂存批次，并按跨进程台账的可靠归属记录逐文件回收超过 7 天的过期未修改未引用暂存件；
// 绝不对无台账记录的旧版或未知目录执行递归删除，避免误删用户另存或修改过的文件。
async function createAttachmentBatch(stateDir) {
  const stageRoot = path.join(stateDir, "staged-attachments");
  await fs.promises.mkdir(stageRoot, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const batchDir = await fs.promises.mkdtemp(path.join(stageRoot, now + "-"));
  const canonicalBatchDir = _canonicalizePath(batchDir);
  const ledgerPath = _resolveLedgerPathForStateDir(stateDir);
  let expiredBatches = [];
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  try {
    _mutateStagedLedger(ledgerPath, (ledger) => {
      ledger.batches[canonicalBatchDir] = { createdAt: now, files: {}, dirs: [canonicalBatchDir] };
      for (const [bDir, rec] of Object.entries(ledger.batches)) {
        if (bDir === canonicalBatchDir || !isJsonObject(rec)) continue;
        if (Number.isFinite(rec.createdAt) && rec.createdAt < cutoff) {
          expiredBatches.push(bDir);
        }
      }
      return true;
    });
  } catch {
    expiredBatches = [];
  }
  for (const expiredDir of expiredBatches) {
    await cleanupStagedAttachmentBatch(expiredDir).catch(() => {});
  }
  return batchDir;
}

// 同一位置出现新文件或内容发生变化时，旧预览不能再代表它。
function attachmentStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

// 统一跨进程逐文件安全清理：仅在跨进程台账确有归属记录、未被本批或任意其他窗口引用/预览且字节指纹未变时逐个 unlink；
// 绝不递归删除目录，仅对严格为空的新建目录执行 rmdir；台账缺失、损坏或无法确认归属时优先保全文件并可定位
async function cleanupStagedAttachmentBatch(batchDir, keepPaths = new Set(), stateDir = "") {
  const dir = String(batchDir || "").trim();
  if (!dir) return { removed: false, kept: [] };
  const candidate = _parseStagedBatchCandidate(dir, stateDir);
  if (!candidate || candidate.canonical !== candidate.batchDir) {
    return { removed: false, kept: [] };
  }
  const canonicalDir = candidate.batchDir;
  const ledgerPath = candidate.ledgerPath;
  if (!ledgerPath) return { removed: false, kept: [] };

  const keepList = [];
  for (const raw of keepPaths instanceof Set ? keepPaths : Array.isArray(keepPaths) ? keepPaths : []) {
    const c = _canonicalizePath(raw);
    if (c) keepList.push(c);
  }
  const isExplicitlyKept = (fp) => keepList.some((kept) => _isSameOrInside(kept, fp));

  try {
    return withFileLockSync(ledgerPath, () => {
      const ledger = _readStagedLedger(ledgerPath);
      const rec = ledger.batches[canonicalDir];
      if (!isJsonObject(rec) || !isJsonObject(rec.files)) {
        // 无可靠台账归属（如旧版本遗留目录）：绝不删除内部任何文件，仅在严格为空时移除空目录
        let removedEmpty = false;
        try {
          fs.rmdirSync(canonicalDir);
          removedEmpty = true;
        } catch {}
        return { removed: removedEmpty, kept: [] };
      }

      let removedAny = false;
      let ledgerDirty = false;
      const kept = [];
      for (const [fp, createdStamp] of Object.entries({ ...rec.files })) {
        const refCheck = _isRefPinnedInLedger(ledger, fp);
        if (refCheck.pruned) ledgerDirty = true;
        if (isExplicitlyKept(fp) || refCheck.pinned) {
          kept.push(fp);
          continue;
        }
        let stat;
        try {
          stat = fs.lstatSync(fp);
        } catch (error) {
          if (error.code === "ENOENT") {
            delete rec.files[fp];
            ledgerDirty = true;
          } else {
            kept.push(fp);
          }
          continue;
        }
        if (!stat.isFile() || attachmentStamp(stat) !== createdStamp) {
          // 文件已被外部独立修改或替换：优先保全用户字节
          kept.push(fp);
          continue;
        }
        try {
          fs.unlinkSync(fp);
          delete rec.files[fp];
          removedAny = true;
          ledgerDirty = true;
        } catch {
          kept.push(fp);
        }
      }

      const isDirKept = (dirPath) =>
        keepList.some((kept) => _isSameOrInside(kept, dirPath) || _isSameOrInside(dirPath, kept));
      const dirsDeepFirst = [...new Set([...(Array.isArray(rec.dirs) ? rec.dirs : []), canonicalDir])].sort(
        (a, b) => b.length - a.length
      );
      const remainingDirs = [];
      for (const d of dirsDeepFirst) {
        const dirRefCheck = _isRefPinnedInLedger(ledger, d);
        if (dirRefCheck.pruned) ledgerDirty = true;
        if (isDirKept(d) || dirRefCheck.pinned) {
          if (fs.existsSync(d)) {
            remainingDirs.push(d);
            if (!kept.includes(d)) kept.push(d);
          }
          continue;
        }
        try {
          fs.rmdirSync(d);
          removedAny = true;
          ledgerDirty = true;
        } catch {
          if (fs.existsSync(d)) remainingDirs.push(d);
        }
      }
      rec.dirs = remainingDirs;
      if (Object.keys(rec.files).length === 0 && !fs.existsSync(canonicalDir)) {
        delete ledger.batches[canonicalDir];
        ledgerDirty = true;
      }
      if (ledgerDirty) {
        atomicWriteTextSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", { defaultMode: 0o600 });
      }
      return { removed: removedAny, kept };
    });
  } catch (error) {
    console.warn("Hub preserved staged attachment batch because ownership ledger could not be verified:", canonicalDir, error.message);
    return { removed: false, kept: [], preservedOnError: true };
  }
}

// 文件选择器、工作区拖拽和 Finder 拖拽共用同一套路径校验、暂存、去重、原始次序保持与逐项错误报告。
async function prepareAttachmentFiles({ filePaths, uploadedEntries, pathCopies, stateDir }) {
  const resolvedPaths = [];
  const failures = [];
  const files = new Map();
  function recordPath(filePath, stat) {
    if (!files.has(filePath)) {
      files.set(filePath, { path: filePath, size: stat.size, folder: stat.isDirectory(), stamp: attachmentStamp(stat) });
      resolvedPaths.push(filePath);
    }
  }

  // 真实文件可读且内容相符才复用其位置。旧 URI 失效或指向另一份同名文件时，使用实际拖入的内容，同时按原始输入索引保序。
  const copies = new Map();
  for (const copy of Array.isArray(pathCopies) ? pathCopies : []) {
    if (typeof copy?.path === "string") copies.set(copy.path, copy);
  }
  const orderedSlots = [];
  for (const raw of Array.isArray(filePaths) ? filePaths : []) {
    const filePath = typeof raw === "string" ? raw : "";
    const copy = copies.get(raw);
    try {
      const bytes = copy ? decodeDroppedFile(copy.base64) : null;
      const stat = await readableAttachmentStat(filePath, bytes);
      if (stat) orderedSlots.push({ kind: "direct", path: filePath, stat });
      else if (copy) orderedSlots.push({ kind: "stage", entry: copy, stagedPath: "" });
    } catch (error) {
      if (copy) orderedSlots.push({ kind: "stage", entry: copy, stagedPath: "" });
      else failures.push({ path: String(raw || ""), error: error.message });
    }
  }
  for (const entry of Array.isArray(uploadedEntries) ? uploadedEntries : []) {
    orderedSlots.push({ kind: "stage", entry, stagedPath: "" });
  }

  const stageSlots = orderedSlots.filter((slot) => slot.kind === "stage");
  let stagedBatchDir = "";
  const stagedPaths = [];
  if (stageSlots.length) {
    try {
      stagedBatchDir = await createAttachmentBatch(stateDir);
    } catch (error) {
      for (const slot of stageSlots) failures.push({ path: slot.entry?.relPath || "", error: error.message });
      for (const slot of orderedSlots) {
        if (slot.kind === "direct") recordPath(slot.path, slot.stat);
      }
      return { resolvedPaths, failures, files, stagedBatchDir: "", stagedPaths };
    }
    for (const slot of stageSlots) {
      try {
        slot.stagedPath = await stageAttachmentEntry(stagedBatchDir, slot.entry);
        stagedPaths.push(slot.stagedPath);
      } catch (error) {
        failures.push({ path: slot.entry?.relPath || "", error: error.message });
      }
    }
    if (stagedPaths.length === 0) {
      await cleanupStagedAttachmentBatch(stagedBatchDir);
      stagedBatchDir = "";
    }
  }

  // 全部暂存完成后按原始输入索引顺序归位，并重新读取已暂存目录时间戳防止同批后续写入使预览失效。
  const seenStaged = new Set();
  for (const slot of orderedSlots) {
    if (slot.kind === "direct") {
      recordPath(slot.path, slot.stat);
    } else if (slot.stagedPath && !seenStaged.has(slot.stagedPath)) {
      seenStaged.add(slot.stagedPath);
      try {
        recordPath(slot.stagedPath, await fs.promises.stat(slot.stagedPath));
      } catch (error) {
        failures.push({ path: slot.stagedPath, error: error.message });
      }
    }
  }
  return { resolvedPaths, failures, files, stagedBatchDir, stagedPaths };
}

module.exports = {
  prepareAttachmentFiles,
  cleanupStagedAttachmentBatch,
  markStagedAttachmentReferenced,
  unmarkStagedAttachmentReferenced,
  pinStagedAttachmentPaths,
  unpinStagedAttachmentPaths,
  isStagedAttachmentPinned,
  attachmentStamp,
  attachmentMention,
};
