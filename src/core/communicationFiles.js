"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 向窗口或房间传输前，核对实际打开的普通文件仍在选定存储目录且由当前用户拥有。
function readCommunicationFile(root, file, { maxBytes, privateMode = false, restorePrivateMode = false } = {}) {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("File is outside the communication storage directory");
  }
  const expected = path.join(fs.realpathSync.native(root), relative);
  const before = fs.lstatSync(file);
  if (!before.isFile() || fs.realpathSync.native(file) !== expected) throw new Error("Expected a regular communication file in its storage directory");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const check = () => {
      const stat = fs.fstatSync(fd), current = fs.lstatSync(file);
      if (!current.isFile() || !stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev ||
          current.ino !== stat.ino || current.dev !== stat.dev || fs.realpathSync.native(file) !== expected ||
          (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("Communication file owner or identity changed");
      }
      if (privateMode && process.getuid && (stat.mode & 0o077)) {
        if (!restorePrivateMode) throw new Error("Communication file permissions are not private");
        fs.fchmodSync(fd, stat.mode & 0o600);
      }
      if (stat.size > maxBytes) throw new Error("Communication file exceeds the transfer limit");
      return stat;
    };
    const stat = check();
    const bytes = Buffer.alloc(stat.size);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) break;
      used += n;
    }
    const final = check();
    if (used !== stat.size || final.size !== stat.size || final.mtimeMs !== stat.mtimeMs) throw new Error("Communication file changed during read");
    return {text:bytes.toString("utf8"), mtimeMs:stat.mtimeMs};
  } finally { fs.closeSync(fd); }
}

module.exports = { readCommunicationFile };
