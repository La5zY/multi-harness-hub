"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isPidAlive } = require("./process");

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

// 在跨进程锁内写入；只有确认为失效的持有者或未完成初始化的旧锁才可回收。
function withFileLockSync(targetPath, fn, { timeoutMs = 2500, staleMs = 15000 } = {}) {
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
          const st = fs.statSync(lockPath);
          const holder = Number(fs.readFileSync(lockPath, "utf8").split(":")[0]);
          if (holder > 1 ? holder !== process.pid && !isPidAlive(holder) : Date.now() - st.mtimeMs > staleMs) {
            fs.unlinkSync(lockPath);
          }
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
function atomicWriteTextSync(filePath, content, { defaultMode = 0o644, preserveExistingMode = true } = {}) {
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
    fs.renameSync(tmpPath, realTarget);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch (cleanup) {
      if (cleanup.code !== "ENOENT") throw new AggregateError([error, cleanup], "Failed to write and remove temporary file " + tmpPath);
    }
    throw error;
  }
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

module.exports = { withFileLockSync, atomicWriteTextSync, atomicMutateJsonSync, readJsonStore, isJsonObject };
