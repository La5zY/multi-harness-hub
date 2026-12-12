// 校验本机通信文件的归属、权限和读取范围
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { constants: { MAX_LENGTH } } = require("node:buffer");

// 首选系统规范路径，保留 Windows 短路径、大小写和联接解析；访问失败时保留操作系统错误。
function communicationRealPath(file) {
  if (!fs.realpathSync.native) return fs.realpathSync(file);
  try { return fs.realpathSync.native(file); }
  catch (error) {
    if (error.code !== "ENOSYS" && error.code !== "ENOTSUP") throw error;
    return fs.realpathSync(file);
  }
}

// 先打开再校验。读取和权限恢复只作用于同一个句柄；路径在读取前后都必须仍指向它。
function readCommunicationFile(root, file, { maxBytes, privateMode = false, restorePrivateMode = false } = {}) {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("File is outside the communication storage directory");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid communication file size limit");
  const limit = BigInt(Math.min(maxBytes, MAX_LENGTH));
  const canonicalRoot = communicationRealPath(root);
  const expected = path.join(canonicalRoot, relative);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  const fd = fs.openSync(file, flags);
  try {
    const check = () => {
      const stat = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || !current.isFile() || !stat.ino || stat.nlink !== 1n ||
          current.dev !== stat.dev || current.ino !== stat.ino ||
          communicationRealPath(file) !== expected || communicationRealPath(root) !== canonicalRoot ||
          (process.getuid && stat.uid !== BigInt(process.getuid()))) {
        throw new Error("Communication file owner or identity changed");
      }
      if (stat.size > limit) throw new Error("Communication file exceeds the transfer limit");
      return stat;
    };
    let stat = check();
    if (privateMode && process.getuid && (stat.mode & 0o077n)) {
      if (!restorePrivateMode) throw new Error("Communication file permissions are not private");
      fs.fchmodSync(fd, Number(stat.mode & 0o600n));
      stat = check();
    }
    const bytes = Buffer.alloc(Number(stat.size));
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) break;
      used += n;
    }
    const final = check();
    if (used !== bytes.length || final.size !== stat.size || final.mtimeNs !== stat.mtimeNs ||
        final.ctimeNs !== stat.ctimeNs || (privateMode && process.getuid && (final.mode & 0o077n))) {
      throw Object.assign(new Error("Communication file changed during read"), { code: "MHH_COMMUNICATION_FILE_CHANGED" });
    }
    return {text:bytes.toString("utf8"), mtimeMs:Number(stat.mtimeNs / 1000000n) + Number(stat.mtimeNs % 1000000n) / 1000000};
  } finally { fs.closeSync(fd); }
}

module.exports = { readCommunicationFile };
