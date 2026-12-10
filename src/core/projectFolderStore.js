/**
 * 项目目录的磁盘身份、拓扑、别名与记忆目录存储；供文件操作和项目服务共用。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { HOME, normalizePath, projectNameFromPath, atomicWriteTextSync, withFileLockSync } = require("./types");

const mountedVolumeIds = new Map();
// 通过文件节点与创建时间区分路径复用；macOS 外置卷用卷 UUID 跨重新挂载识别。
function readDirectoryIdentity(folder) {
  try {
    const stat = fs.statSync(folder, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return "";
    let device = String(stat.dev);
    const volume = process.platform === "darwin" && folder.match(/^\/Volumes\/[^/]+/u)?.[0];
    if (volume) {
      const mount = fs.statSync(volume, { bigint: true });
      const key = [volume, device, mount.ino, mount.birthtimeNs].join(":");
      if (!mountedVolumeIds.has(key)) {
        let uuid;
        try {
          const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", volume], {
            encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
          });
          uuid = plist.match(/<key>VolumeUUID<\/key>\s*<string>([0-9a-f-]+)<\/string>/iu)?.[1];
        } catch {}
        mountedVolumeIds.set(key, uuid || device);
      }
      device = mountedVolumeIds.get(key);
    }
    return [device, stat.ino, stat.birthtimeNs].join(":");
  } catch { return ""; }
}

// Keep the legacy dev:ino:birth string readable by older windows. On macOS the
// Data volume's device number can change on reboot, while its UUID persists.
const dataMount = "/System/Volumes/Data";
let dataVolume;
let retryVolumeAt = 0;
// 确认设备属于 macOS 内置数据卷并读取稳定卷标识，查询失败时稍后重试。
function readDataVolumeId(identity) {
  if (process.platform !== "darwin" || !/^\d+:/.test(identity)) return "";
  try {
    const device = identity.split(":", 1)[0];
    const mount = fs.statSync(dataMount, { bigint: true });
    if (String(mount.dev) !== device) return "";
    const key = [device, mount.ino, mount.birthtimeNs].join(":");
    if (dataVolume?.key === key) return dataVolume.uuid;
    if (Date.now() < retryVolumeAt) return "";
    const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", dataMount], {
      encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
    });
    const uuid = plist.match(/<key>VolumeUUID<\/key>\s*<string>([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})<\/string>/iu)?.[1];
    if (!uuid || !/<key>Internal<\/key>\s*<true\s*\/>/u.test(plist)) {
      retryVolumeAt = Date.now() + 30000;
      return "";
    }
    dataVolume = { key, uuid: uuid.toLowerCase() };
    return dataVolume.uuid;
  } catch {
    retryVolumeAt = Date.now() + 30000;
    return "";
  }
}

// 比较登记的目录和当前目录，仅在卷、文件节点及创建时间符合条件时接受设备号变化。
function matchesProjectDirectory(record, folder, identity = readDirectoryIdentity(folder)) {
  if (!identity || !record.diskIdentity) return false;
  if (record.diskIdentity === identity) {
    return !record.diskVolumeId || readDataVolumeId(identity) === record.diskVolumeId;
  }
  // Legacy records have no proof of their original volume. Only upgrade them
  // at their recorded path. Once enrolled, the UUID also verifies offline moves.
  if (!record.diskVolumeId && record.path !== folder) return false;
  const previous = /^\d+:([1-9]\d*:[1-9]\d*)$/u.exec(record.diskIdentity);
  if (!previous || !/^\d+:/u.test(identity) || identity.slice(identity.indexOf(":") + 1) !== previous[1]) return false;
  const uuid = readDataVolumeId(identity);
  return Boolean(uuid) && (!record.diskVolumeId || record.diskVolumeId === uuid);
}

// 用已经确认的原始根路径计算存储位置，使目录改名后仍能找到旧记忆。
function projectBucketForRoot(canonicalRoot, projectName, baseHome) {
  const rawKey = canonicalRoot || `virtual:${String(projectName || "workspace").trim().toLowerCase()}`;
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const hashInput = isCI ? rawKey.toLowerCase() : rawKey;
  const hash = crypto.createHash("sha1").update(hashInput).digest("hex").slice(0, 8);
  const readableSlug =
    (projectNameFromPath(canonicalRoot) || projectName || "project")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "project";
  const dir = path.join(baseHome || HOME, ".multi-harness-hub", "project-memory", `${readableSlug}-${hash}`);
  return {
    canonicalRoot,
    dir,
    memoryFile: path.join(dir, "SHARED_MEMORY.md"),
    ledgerFile: path.join(dir, "ledger.json"),
    studioDir: path.join(dir, "studio"),
    tasksFile: path.join(dir, "tasks.json"),
  };
}

// 统一项目别名存储路径（让任意厂商包括 Claude Code 与临时目录桶 `ws:*` 的项目都能自由重命名并跨端级联生效）
function resolveProjectAliasStorePath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "project-aliases.json");
}

// 读取全局项目自定义显示名别名表 `project-aliases.json`
function readProjectAliases(baseHome = HOME) {
  const fp = resolveProjectAliasStorePath(baseHome);
  if (!fs.existsSync(fp)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// 返回全局项目拓扑台账 `project-topology.json` 的存储路径
function resolveProjectTopologyStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "project-topology.json");
}

// 读取用户注册的独立项目、手动会话归属覆盖与已隐藏项目拓扑配置
function readProjectTopology(baseHome = HOME, { forUpdate = false } = {}) {
  const fp = resolveProjectTopologyStorePath(baseHome);
  try {
    const data = JSON.parse(fs.readFileSync(fp, "utf8"));
    const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!isMap(data) || (data.version !== undefined && data.version !== 1) ||
        (data.customProjects !== undefined && !isMap(data.customProjects)) ||
        (data.sessionOverrides !== undefined && !isMap(data.sessionOverrides)) ||
        (data.hiddenProjects !== undefined && !Array.isArray(data.hiddenProjects))) {
      throw Error("Unsupported project topology format");
    }
    return {
      customProjects: data.customProjects || {},
      sessionOverrides: data.sessionOverrides || {},
      hiddenProjects: data.hiddenProjects || [],
    };
  } catch (error) {
    if (forUpdate && (error.code !== "ENOENT" || fs.lstatSync(fp, { throwIfNoEntry: false }))) {
      throw new Error("Cannot update project topology at " + fp + ": " + error.message, { cause: error });
    }
    return { customProjects: {}, sessionOverrides: {}, hiddenProjects: [] };
  }
}

// 将最新项目拓扑台账持久化写入磁盘（供 `_mutateProjectTopology` 在文件锁内或兼容直写时调用）
function _writeProjectTopologyUnlocked(fp, topo) {
  const payload = {
    version: 1,
    customProjects: topo.customProjects || {},
    sessionOverrides: topo.sessionOverrides || {},
    hiddenProjects: Array.from(new Set(topo.hiddenProjects || [])),
  };
  atomicWriteTextSync(fp, JSON.stringify(payload, null, 2) + "\n");
}

// 在跨进程文件互斥锁保护下完成项目拓扑台账的完整「读取 → 变更 → 原子落盘」周期，杜绝多窗口并发互覆
function _mutateProjectTopology(baseHome = HOME, mutatorFn) {
  const fp = resolveProjectTopologyStorePath(baseHome);
  return withFileLockSync(fp, () => {
    const topo = readProjectTopology(baseHome, { forUpdate: true });
    const shouldWrite = mutatorFn(topo);
    if (shouldWrite !== false) {
      _writeProjectTopologyUnlocked(fp, topo);
    }
    return shouldWrite;
  });
}

// 当项目文件夹在磁盘上改名时，把自定义项目记录和用户手动归属过的所有会话路径一并平滑迁移到新目录，绝不清空原有的会话绑定
function remapCustomProjectOnDisk(oldPath, newPath, baseHome = HOME, destinationIdentity = "", beforeWrite, sourceIdentity = destinationIdentity) {
  const fromNorm = normalizePath(oldPath);
  const toNorm = normalizePath(newPath);
  if (!fromNorm || !toNorm || fromNorm === toNorm) return false;

  const isCI = process.platform === "darwin" || process.platform === "win32";
  const fromKey = isCI ? fromNorm.toLowerCase() : fromNorm;
  // 将旧根及其后代映射到新根，保持子目录实际大小写。
  const remap = value => {
    if (!value) return value;
    const key = isCI ? value.toLowerCase() : value;
    return key === fromKey || key.startsWith(fromKey + path.sep)
      ? toNorm + value.slice(fromNorm.length) : value;
  };
  // 路径索引遵循平台大小写规则。
  const pathKey = value => isCI ? value.toLowerCase() : value;

  const bucketMoves = new Map([[fromNorm, toNorm]]);
  let superseded = false;
  const changed = _mutateProjectTopology(baseHome, topo => {
    const current = topo.customProjects[fromKey];
    if (current?.diskIdentity && (
      (sourceIdentity && current.diskIdentity !== sourceIdentity) ||
      (current.diskIdentity === readDirectoryIdentity(fromNorm) && current.diskIdentity !== readDirectoryIdentity(toNorm))
    )) {
      superseded = true;
      return false;
    }
    for (const [key, prev] of Object.entries(topo.customProjects)) {
      const dest = remap(prev.path);
      if (!dest || dest === prev.path) continue;
      const destKey = pathKey(dest);
      const occupied = topo.customProjects[destKey];
      if (destKey !== key && occupied && (!occupied.diskIdentity || occupied.diskIdentity !== prev.diskIdentity)) {
        superseded = true;
        return false;
      }
      bucketMoves.set(prev.path, dest);
    }
    const sameDirectory = sourceIdentity && (sourceIdentity === destinationIdentity ||
      (current && matchesProjectDirectory(current, toNorm, destinationIdentity)));
    if (destinationIdentity && readDirectoryIdentity(toNorm) !== destinationIdentity) {
      superseded = true;
      return false;
    }
    if (beforeWrite) beforeWrite();
    let dirty = false;
    for (const [key, prev] of Object.entries(topo.customProjects)) {
      const dest = bucketMoves.get(prev.path);
      if (!dest || dest === prev.path) continue;
      const destKey = pathKey(dest);
      const observed = readDirectoryIdentity(dest);
      // A moved parent can contain a replacement for a previously registered child.
      // Retain that child's original identity until it can be located independently.
      const keepOriginal = sameDirectory && prev.diskIdentity && !matchesProjectDirectory(prev, dest, observed);
      const nextIdentity = keepOriginal ? prev.diskIdentity : observed || prev.diskIdentity;
      delete topo.customProjects[key];
      const moved = {
        ...prev, path: dest, diskIdentity: nextIdentity,
        name: prev.name === projectNameFromPath(prev.path) ? projectNameFromPath(dest) : prev.name,
        updatedAt: Date.now(),
      };
      if (moved.parentProjectPath) {
        const parent = remap(moved.parentProjectPath);
        if (pathKey(dest).startsWith(pathKey(parent) + path.sep)) moved.parentProjectPath = parent;
        else delete moved.parentProjectPath;
      }
      if (!keepOriginal && observed) {
        const volumeId = readDataVolumeId(observed);
        if (volumeId) moved.diskVolumeId = volumeId;
        else if (!sameDirectory) delete moved.diskVolumeId;
      }
      topo.customProjects[destKey] = moved;
      dirty = true;
    }
    for (const ov of Object.values(topo.sessionOverrides)) {
      const dest = remap(ov.projectPath);
      if (dest === ov.projectPath) continue;
      if (ov.projectName === projectNameFromPath(ov.projectPath)) ov.projectName = projectNameFromPath(dest);
      ov.projectPath = dest;
      ov.updatedAt = Date.now();
      dirty = true;
    }
    topo.hiddenProjects = topo.hiddenProjects.map(h => {
      const prefix = h.startsWith("proj:path:") ? "proj:path:" : "";
      const next = prefix + pathKey(remap(h.slice(prefix.length)));
      if (next === h || remap(h.slice(prefix.length)) === h.slice(prefix.length)) return h;
      dirty = true;
      return next;
    });
    return dirty;
  });
  if (superseded) return null;
  for (const [original, destination] of bucketMoves) {
    const oldDir = projectBucketForRoot(original, "", baseHome).dir;
    const newDir = projectBucketForRoot(destination, "", baseHome).dir;
    if (oldDir === newDir || !fs.existsSync(oldDir) || fs.existsSync(newDir)) continue;
    try { fs.renameSync(oldDir, newDir); } catch (error) {
      if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
    }
  }
  const file = resolveProjectAliasStorePath(baseHome);
  if (fs.existsSync(file)) withFileLockSync(file, () => {
    const aliases = readProjectAliases(baseHome);
    let dirty = false;
    for (const [key, entry] of Object.entries(aliases)) {
      const prefix = ["path:", "id:proj:path:", "raw:hub:hub:", "raw:hub:ws:"].find(p => key.startsWith(p));
      if (!prefix) continue;
      const original = key.slice(prefix.length);
      const dest = remap(original);
      if (dest === original) continue;
      const destKey = prefix + (prefix.startsWith("raw:") ? dest : pathKey(dest));
      if (destKey === key) continue;
      if (!aliases[destKey] || entry.updatedAt >= aliases[destKey].updatedAt) aliases[destKey] = entry;
      delete aliases[key];
      dirty = true;
    }
    if (dirty) atomicWriteTextSync(file, JSON.stringify(aliases, null, 2) + "\n");
  });
  return Boolean(changed);
}

module.exports = {
  readDirectoryIdentity, readDataVolumeId, matchesProjectDirectory, projectBucketForRoot, readProjectAliases, resolveProjectAliasStorePath,
  readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology, remapCustomProjectOnDisk,
};
