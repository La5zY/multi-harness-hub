// Keep the primary session index until all payloads and companion stores have been processed.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { removePathWithTrash } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync } = require("./fileStore");

const active = new Set();

// 用设备号、inode 和创建时间识别已被替换的文件。
function identity(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

// 判断正在处理删除的进程是否仍存活。
function ownerAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code !== "ESRCH"; }
}

// 计算会话删除回执的存储路径。
function receiptPath(root, sessionId) {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(root, ".hub-pending-deletions", key + ".json");
}

// 判断会话是否仍有未完成的删除回执。
function hasPendingSessionDeletion(root, sessionId) {
  return fs.existsSync(receiptPath(root, sessionId));
}

// 将会话文件移入回收站，记录进度并在完成后更新索引。
async function trashSessionFiles(api, root, sessionId, targets, finalize) {
  const receipt = receiptPath(root, sessionId);
  let state;
  let acquired = false;
  // 原子写入当前删除状态以支持恢复。
  const save = () => atomicWriteTextSync(receipt, JSON.stringify(state), { defaultMode: 0o600 });
  try {
    withFileLockSync(receipt, () => {
      if (fs.existsSync(receipt)) {
        state = JSON.parse(fs.readFileSync(receipt, "utf8"));
        if (state.pid === process.pid ? active.has(receipt) : ownerAlive(state.pid)) {
          throw Error("Deletion is already running in another window");
        }
      } else {
        state = { files: {}, pid: 0 };
        for (const file of new Set(targets)) {
          const original = identity(file);
          if (original) state.files[file] = { original, done: false };
        }
      }
      state.pid = process.pid;
      save();
      active.add(receipt);
      acquired = true;
    });
    const allowed = new Set(targets);
    for (const [file, entry] of Object.entries(state.files)) {
      if (entry.done) continue;
      const current = identity(file);
      // 移入回收站后可能尚未来得及写回执。路径已消失时只补记进度。
      if (current) {
        if (!allowed.has(file)) throw Error("Session ownership changed for " + file);
        if (current !== entry.original) throw Error("Session file was replaced: " + file);
        await removePathWithTrash(api, file);
      }
      entry.done = true;
      save();
    }
    // A native writer may recreate a payload after Trash succeeded, or add a
    // new payload between a failed finalization and a retry. Keep its index.
    for (const file of new Set([...Object.keys(state.files), ...allowed])) {
      if (identity(file)) throw Error("Session files changed during deletion: " + file);
    }
    const result = finalize();
    if (!result.ok) throw Error(result.error);
    fs.unlinkSync(receipt);
    return result;
  } catch (err) {
    if (acquired) {
      state.pid = 0;
      try { save(); } catch (saveErr) { err = Error(err.message + "; " + saveErr.message); }
    }
    const moved = Object.values(state?.files || {}).filter((entry) => entry.done).length;
    return { ok: false, retryable: true, error: `Deletion incomplete (${moved} file(s) processed). Retry to continue. ${err.message}` };
  } finally {
    if (acquired) active.delete(receipt);
  }
}

module.exports = { trashSessionFiles, hasPendingSessionDeletion };
