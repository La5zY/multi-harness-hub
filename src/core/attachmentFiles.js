// 核对拖入文件的路径与内容，暂存没有可用路径的附件
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { decodeDroppedFile } = require("./fileTreeSync");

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

// 每次投递使用独立的暂存目录。同名文件按拖动根节点分别保存。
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
  if (entry.isDir) {
    await fs.promises.mkdir(dest, { recursive: true, mode: 0o700 });
  } else {
    const bytes = decodeDroppedFile(entry.base64);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const handle = await fs.promises.open(dest, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
    } catch (error) {
      // A sibling in this folder may still be delivered. Remove the incomplete file.
      await fs.promises.unlink(dest).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  }
  return path.join(root, segments[0]);
}

// 清理过期的暂存批次，保留其他文件和目录。
async function createAttachmentBatch(stateDir) {
  const stageRoot = path.join(stateDir, "staged-attachments");
  await fs.promises.mkdir(stageRoot, { recursive: true, mode: 0o700 });
  const batchDir = await fs.promises.mkdtemp(path.join(stageRoot, Date.now() + "-"));
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const name of await fs.promises.readdir(stageRoot).catch(() => [])) {
    if (/^\d{13}-[a-z0-9]+$/i.test(name) && Number(name.split("-")[0]) < cutoff) {
      await fs.promises.rm(path.join(stageRoot, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  return batchDir;
}

// 同一位置出现新文件或内容发生变化时，旧预览不能再代表它。
function attachmentStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

// 文件选择器、工作区拖拽和 Finder 拖拽共用同一套路径校验、暂存、去重与逐项错误报告。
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

  // 真实文件可读且内容相符才复用其位置。旧 URI 失效或指向另一份同名文件时，使用实际拖入的内容。
  const copies = new Map();
  for (const copy of Array.isArray(pathCopies) ? pathCopies : []) {
    if (typeof copy?.path === "string") copies.set(copy.path, copy);
  }
  const toStage = Array.isArray(uploadedEntries) ? [...uploadedEntries] : [];
  for (const raw of Array.isArray(filePaths) ? filePaths : []) {
    const filePath = typeof raw === "string" ? raw : "";
    const copy = copies.get(raw);
    try {
      const bytes = copy ? decodeDroppedFile(copy.base64) : null;
      const stat = await readableAttachmentStat(filePath, bytes);
      if (stat) recordPath(filePath, stat);
      else toStage.push(copy);
    } catch (error) {
      if (copy) toStage.push(copy);
      else failures.push({ path: String(raw || ""), error: error.message });
    }
  }

  if (toStage.length) {
    let batchDir;
    try {
      batchDir = await createAttachmentBatch(stateDir);
    } catch (error) {
      for (const entry of toStage) failures.push({ path: entry?.relPath || "", error: error.message });
      return { resolvedPaths, failures, files };
    }
    const staged = new Set();
    for (const entry of toStage) {
      try {
        staged.add(await stageAttachmentEntry(batchDir, entry));
      } catch (error) {
        failures.push({ path: entry?.relPath || "", error: error.message });
      }
    }
    // 写完整个目录再读取目录时间戳，避免同一批的后续写入使预览失效。
    for (const path of staged) {
      try { recordPath(path, await fs.promises.stat(path)); }
      catch (error) { failures.push({ path, error: error.message }); }
    }
  }
  return { resolvedPaths, failures, files };
}

module.exports = { prepareAttachmentFiles, attachmentStamp, attachmentMention };
