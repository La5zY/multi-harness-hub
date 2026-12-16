// 文件锁、原子写入和并发修改检查
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const _inProcessHeldLocks = new Set();
const lockWait = new Int32Array(new SharedArrayBuffer(4));
const lockSharingErrors = new Set(["EPERM", "EACCES", "EBUSY"]);

// Windows may temporarily refuse opens and deletes while another handle is closing.
function releaseFileLock(lockPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.unlinkSync(lockPath);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (!lockSharingErrors.has(error.code) || Date.now() >= deadline) throw error;
      Atomics.wait(lockWait, 0, 0, 12);
    }
  }
}

// 仅删除眼前这代租约的唯一标记。目录换成新持有者后，rmdir 会因非空而失败。
function releaseRecoveryClaim(directory, marker) {
  try { fs.unlinkSync(path.join(directory, marker)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  try { fs.rmdirSync(directory); }
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EBUSY"].includes(error.code)) throw error; }
}

// 旧版本的主锁是普通文件。回收方先竞争一个带唯一所有者标记的非空目录，再重读主锁。
function recoverDeadOwner(lockPath) {
  const readOwner = () => fs.readFileSync(lockPath, "utf8");
  const dead = pid => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  };
  const observed = readOwner();
  const ownerPid = Number(observed.split(":")[0]);
  if (!dead(ownerPid)) return;
  const gate = lockPath + ".recovery";
  const marker = process.pid + "-" + randomUUID();
  const stage = gate + "-" + marker;
  fs.mkdirSync(stage, { mode: 0o700 });
  let acquired = false;
  try {
    fs.writeFileSync(path.join(stage, marker), "", { mode: 0o600, flag: "wx" });
    try {
      // 原子发布时目录已经非空，下一位不能覆盖正在使用的回收资格。
      fs.renameSync(stage, gate);
      acquired = true;
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EACCES", "EPERM", "EBUSY"].includes(error.code)) throw error;
      const entries = fs.readdirSync(gate);
      if (!entries.length) {
        try { fs.rmdirSync(gate); } catch { /* 已由另一位接手。 */ }
      } else if (entries.length === 1 && /^\d+-[0-9a-f-]{36}$/.test(entries[0]) &&
                 dead(Number(entries[0].split("-")[0]))) {
        releaseRecoveryClaim(gate, entries[0]);
      }
      return;
    }
    if (readOwner() === observed && dead(ownerPid)) fs.unlinkSync(lockPath);
  } finally {
    if (acquired) releaseRecoveryClaim(gate, marker);
    else fs.rmSync(stage, { recursive: true, force: true });
  }
}

function isFileLockHeldInProcess(targetPath) {
  if (!targetPath) return false;
  return _inProcessHeldLocks.has(`${path.resolve(String(targetPath))}.mhh.lock`);
}

// 在跨进程锁内写入。仅回收能证明 PID 已退出的主锁；不按修改时间猜测空锁的所有者。
function withFileLockSync(targetPath, fn, { timeoutMs = 2500 } = {}) {
  const resolved = path.resolve(String(targetPath));
  const lockPath = `${resolved}.mhh.lock`;
  if (_inProcessHeldLocks.has(lockPath)) return fn();
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const deadline = Date.now() + Math.max(100, timeoutMs);
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST" && !lockSharingErrors.has(error.code)) throw error;
      if (error.code === "EEXIST") {
        try {
          recoverDeadOwner(lockPath);
        } catch { /* Lock may already be deleted or temporarily unavailable. */ }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock: ${lockPath} (${error.code})`, { cause: error });
      }
      Atomics.wait(lockWait, 0, 0, 12);
    }
  }

  try {
    try {
      fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
    } finally {
      fs.closeSync(fd);
    }
    _inProcessHeldLocks.add(lockPath);
    return fn();
  } finally {
    _inProcessHeldLocks.delete(lockPath);
    releaseFileLock(lockPath, Math.max(100, timeoutMs));
  }
}

// 原子替换写入文本文件（若目标本身是软链接则自动穿透到真实目标文件写入，绝不破坏用户 dotfiles 软链）
function atomicWriteTextSync(filePath, content, { defaultMode = 0o644, preserveExistingMode = true, expectedText, expectedFile } = {}) {
  let realTarget = path.resolve(String(filePath));
  try {
    if (fs.existsSync(realTarget) && fs.lstatSync(realTarget).isSymbolicLink()) {
      realTarget = fs.realpathSync(realTarget);
    }
  } catch {}
  if (typeof expectedText === "string") realTarget = fs.realpathSync(filePath);
  const dir = path.dirname(realTarget);
  fs.mkdirSync(dir, { recursive: true });
  let mode = defaultMode;
  try {
    if (preserveExistingMode && fs.existsSync(realTarget)) {
      const st = fs.statSync(realTarget);
      if (st.mode) mode = st.mode & 0o777;
    }
  } catch {}
  const tmpPath = path.join(
    dir,
    `.${path.basename(realTarget)}.mhh-tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`
  );
  const fd = fs.openSync(tmpPath, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, content, { encoding: "utf8" });
      try {
        if (process.platform !== "win32") fs.fchmodSync(fd, mode);
      } catch {}
    } finally {
      fs.closeSync(fd);
    }
    if (expectedText === null) {
      // 文件已完整写好后才公开名字；并发创建者先到时 link 以 EEXIST 失败，不会覆盖。
      fs.linkSync(tmpPath, path.resolve(filePath));
      fs.unlinkSync(tmpPath);
    } else {
      // Windows 可能在其他进程短暂持有目标文件时拒绝替换。只重试最终改名，每次重新核验原文。
      for (let attempt = 0; ; attempt++) {
        if ((expectedText !== undefined && (fs.realpathSync(filePath) !== realTarget ||
            fs.readFileSync(realTarget, "utf8") !== expectedText)) ||
            (expectedFile && !matchesRegularFile(filePath, expectedFile))) {
          throw new Error(`File changed while preparing the update; retry with its latest contents: ${filePath}`);
        }
        try {
          fs.renameSync(tmpPath, realTarget);
          break;
        } catch (error) {
          const busy = error.code === "EBUSY" || (process.platform === "win32" && lockSharingErrors.has(error.code));
          if (!busy || attempt >= 5) throw error;
          Atomics.wait(lockWait, 0, 0, 5 * 2 ** attempt);
        }
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch (cleanup) {
      if (cleanup.code !== "ENOENT") throw new AggregateError([error, cleanup], "Failed to write and remove temporary file " + tmpPath);
    }
    throw error;
  }
}

// 原文相同也可能已被另一个文件替换。用打开时的卷号、文件编号核对目录项，不跟随符号链接。
function matchesRegularFile(file, expected) {
  const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return current?.isFile() && current.dev === expected.dev && current.ino === expected.ino;
}

// 登记表读失败时，界面可暂用空视图；写入者只有在文件确实不存在时才可从头创建。
function readJsonStore(filePath, fallback, { forUpdate = false, validate = Array.isArray(fallback) ? Array.isArray : isJsonObject } = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!validate(data)) throw Error("Unsupported JSON format");
    return data;
  } catch (error) {
    if (forUpdate && (error.code !== "ENOENT" || fs.lstatSync(filePath, { throwIfNoEntry: false }))) {
      throw new Error("Cannot update " + filePath + ": " + error.message, { cause: error });
    }
    return fallback;
  }
}

// JSON 对象表和列表的结构不同，调用方可在此基础上检查自己的字段。
function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 在同一把锁里读、改、替换，避免不同窗口覆盖彼此刚追加的记录。
function atomicMutateJsonSync(filePath, fallbackValue, mutatorFn) {
  return withFileLockSync(filePath, () => {
    const current = readJsonStore(filePath, fallbackValue, { forUpdate: true });
    const next = mutatorFn(current);
    if (next !== undefined) {
      atomicWriteTextSync(filePath, JSON.stringify(next, null, 2) + "\n");
    }
    return next !== undefined ? next : current;
  });
}

module.exports = {
  withFileLockSync,
  isFileLockHeldInProcess,
  atomicWriteTextSync,
  matchesRegularFile,
  atomicMutateJsonSync,
  readJsonStore,
  isJsonObject,
};
