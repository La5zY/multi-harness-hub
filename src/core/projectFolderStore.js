/**
 * 项目目录的磁盘身份、拓扑、别名与记忆目录存储；供文件操作和项目服务共用。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { execFileSync } = require("node:child_process");
const { HOME, normalizePath, projectNameFromPath, isStandaloneScratchDir, isTooBroadDir } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync, readJsonStore, isJsonObject } = require("./fileStore");

// 路径别名不能绕过主目录、内部数据和独立会话目录的限制。
function eligibleDirectory(folder, home) {
  return path.isAbsolute(folder) && !isTooBroadDir(folder, home) &&
    !isStandaloneScratchDir(folder, home, { explicitProject: true }) &&
    !/(?:^|[\\/])(?:\.git|\.multi-harness-hub|\.codex|\.claude|\.gemini|\.vscode(?:-insiders)?|node_modules)(?:[\\/]|$)/i.test(folder);
}

// macOS 的 /var 和 /private/var 可能表示同一主目录，保留台账使用的主目录拼写。
function physicalPath(resource, home) {
  const real = fs.realpathSync(resource);
  const base = fs.realpathSync(home);
  return hasProjectPrefix(real, base) ? path.join(home, path.relative(base, real)) : real;
}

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
            encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "ignore"],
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
    let plist = "";
    try {
      plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", dataMount], {
        encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (firstErr) {
      if (firstErr?.code === "ETIMEDOUT" || firstErr?.signal === "SIGTERM") {
        plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", dataMount], {
          encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "ignore"],
        });
      } else {
        throw firstErr;
      }
    }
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

// Finder 把目录移出所有已知父目录时，按内置数据卷的文件编号定位，无需遍历用户目录。
function locateMovedDataDirectory(record, baseHome) {
  if (process.platform !== "darwin" || !record.diskVolumeId) return "";
  const inode = /^\d+:([1-9]\d{0,19}):[1-9]\d*$/u.exec(record.diskIdentity)?.[1];
  if (!inode) return "";
  try {
    if (fs.lstatSync(record.path, { throwIfNoEntry: false })) return "";
    const device = fs.statSync(dataMount, { bigint: true }).dev;
    const reference = "/.vol/" + device + "/" + inode;
    if (!matchesProjectDirectory(record, reference)) return "";
    // macOS 的 /.vol 是虚拟入口，realpath 无法解析它。仅在文件身份已确认后读取物理路径。
    const actual = execFileSync("/bin/pwd", ["-P"], {
      cwd: reference, encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\n$/u, "");
    const root = fs.realpathSync.native(baseHome);
    if (!actual.startsWith(root + path.sep) || /[\r\n]/u.test(actual)) return "";
    const parts = actual.slice(root.length + 1).split(path.sep);
    if (parts[0].toLowerCase() === "library" || parts.some(p => !p || p.startsWith("."))) return "";
    const candidate = path.join(baseHome, ...parts);
    if (fs.realpathSync.native(candidate) !== actual || !matchesProjectDirectory(record, candidate)) return "";
    return candidate;
  } catch { return ""; }
}

// 让文件系统提供实际拼写；离线目录保留最近可达祖先下面的原始大小写。
function projectPathSpelling(folder) {
  let ancestor = path.resolve(folder);
  const missing = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(ancestor), ...missing.reverse()); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return path.resolve(folder);
      missing.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

// 仅当实际文件系统确认两种拼写属于同一路径时，接受大小写不同的父目录匹配。
function hasProjectPrefix(folder, root) {
  if (folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
  const prefix = folder.slice(0, root.length);
  if ((folder.length !== root.length && folder[root.length] !== path.sep) ||
      prefix.toLowerCase() !== root.toLowerCase()) return false;
  return projectPathSpelling(prefix) === projectPathSpelling(root);
}

// 主窗口按需展示一次旧数据位置；独立 CLI 仍可从返回的 recoveryDir 查询。
const bucketEvents = new EventEmitter();
function onLegacyProjectBucket(listener) {
  bucketEvents.on("unclaimed", listener);
  return { dispose: () => bucketEvents.off("unclaimed", listener) };
}

function bucketSlug(name) {
  return name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "project";
}

// 2.0.21 的匿名工作区使用固定目录和展示名。2.1.1 的初版标记把它写成了同名项目 workspace。
const anonymousLegacyDirectory = "project-c0c06434";
const anonymousOwner = "anonymous";

// 旧台账和 DAG 不记录项目路径。仅信任自动生成的记忆头或一致的制品元数据。
function legacyBucketOwner(dir, hintOnly = false) {
  const owners = new Set();
  let hasUnscopedArtifact = false;
  const memory = path.join(dir, "SHARED_MEMORY.md");
  let fd;
  try {
    fd = fs.openSync(memory, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (fd !== undefined) {
    try {
      if (!fs.fstatSync(fd).isFile()) return "";
      const head = Buffer.alloc(16384);
      const bytes = fs.readSync(fd, head, 0, head.length, 0);
      const [title, root] = head.toString("utf8", 0, bytes).split(/\r?\n/);
      if (title.startsWith("# Project Shared Memory · ")) {
        const match = /^> Workspace Root: `(.+)`$/u.exec(root);
        if (match && path.isAbsolute(match[1])) owners.add("path:" + projectPathSpelling(match[1]));
        else if (root?.startsWith("> Scope: ")) {
          const name = root.slice(9);
          const anonymous = name === "Workspace Project" && path.basename(dir) === anonymousLegacyDirectory;
          owners.add(anonymous ? anonymousOwner : "virtual:" + name);
        }
      }
    } finally { fs.closeSync(fd); }
  }
  if (hintOnly && owners.size) return owners.values().next().value;
  const studio = path.join(dir, "studio");
  if (fs.existsSync(studio)) for (const file of fs.readdirSync(studio)) {
    if (!file.endsWith(".json")) continue;
    const record = JSON.parse(fs.readFileSync(path.join(studio, file), "utf8"));
    if (record.projectPath && path.isAbsolute(record.projectPath)) {
      const owner = "path:" + projectPathSpelling(record.projectPath);
      if (hintOnly) return owner; // 一件制品足以定位候选，实际接管时再核验该桶全部制品。
      owners.add(owner);
    }
    else if (record.projectPath) return "";
    else if (hintOnly) return "";
    else hasUnscopedArtifact = true;
  }
  if (owners.size !== 1) return "";
  const [owner] = owners;
  return hasUnscopedArtifact && owner.startsWith("path:") ? "" : owner;
}

// 名称只能找到未声明归属的候选。跨目录别名通过真实路径归属反查，索引从不代替最终核验。
const legacyDirectoryIndexes = new Map();
function legacyDirectoryIndex(base) {
  let stat;
  try { stat = fs.statSync(base, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const stamp = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(":");
  const cached = legacyDirectoryIndexes.get(base);
  if (cached && cached.stamp === stamp && Date.now() < cached.expires) return cached;
  const names = new Map(), owners = new Map();
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const parts = entry.isDirectory() && /^(.+)-[a-f0-9]{8}$/u.exec(entry.name);
    if (!parts) continue;
    const slug = parts[1].toLowerCase(), dir = path.join(base, entry.name);
    if (!names.has(slug)) names.set(slug, []);
    names.get(slug).push(dir);
    try {
      const owner = readLegacyOwner(dir, true);
      if (!owner) continue;
      if (!owners.has(owner)) owners.set(owner, []);
      owners.get(owner).push(dir);
    } catch { /* 不相关目录可能不可读。与当前项目匹配的候选在下方逐一核验。 */ }
  }
  const index = { stamp, names, owners, expires: Date.now() + 1000 };
  if (!cached && legacyDirectoryIndexes.size >= 8) legacyDirectoryIndexes.delete(legacyDirectoryIndexes.keys().next().value);
  legacyDirectoryIndexes.set(base, index);
  return index;
}

// 标记一经写入可在用户编辑共享记忆后继续验证；缺少标记时核对现存资料。
function readLegacyOwner(dir, hintOnly = false) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dir, ".hub-project-owner-v2.json"), "utf8"))?.owner || "";
    return owner === "virtual:workspace" && path.basename(dir) === anonymousLegacyDirectory ? anonymousOwner : owner;
  }
  catch (error) {
    if (error instanceof SyntaxError) return "";
    if (error.code !== "ENOENT") throw error;
  }
  try { return legacyBucketOwner(dir, hintOnly); }
  catch (error) { if (error instanceof SyntaxError) return ""; throw error; }
}

// 只计算当前项目的独立地址。预览不扫描其他项目，也不为旧目录写入归属标记。
function projectBucketLocation(canonicalRoot, projectName, baseHome) {
  const virtualName = String(projectName || "").trim();
  const spelling = canonicalRoot ? projectPathSpelling(canonicalRoot) : "";
  const owner = canonicalRoot ? "path:" + spelling : virtualName ? "virtual:" + virtualName : anonymousOwner;
  const base = path.join(baseHome || HOME, ".multi-harness-hub", "project-memory");
  // 保留已发布版本的完整目录名。匿名项目与具名 workspace 在这里已有不同的目录前缀。
  const digest = crypto.createHash("sha256").update(owner === anonymousOwner ? "virtual:workspace" : owner).digest("hex");
  const slug = bucketSlug(projectNameFromPath(spelling) || projectName || "project");
  return { owner, base, slug, virtualName, dir: path.join(base, slug + "-" + digest) };
}

// 确认旧桶归属后保留其原位置和外部引用；新项目或无法确认的旧数据使用完整独立地址。
function projectBucketForRoot(canonicalRoot, projectName, baseHome) {
  const { owner, base, slug, virtualName, dir: initialDir } = projectBucketLocation(canonicalRoot, projectName, baseHome);
  let dir = initialDir;
  const matching = [];
  const unclaimed = [];
  const oldSlug = bucketSlug(projectNameFromPath(canonicalRoot) || projectName || "project");
  const index = legacyDirectoryIndex(base);
  const sameName = new Set([...(index?.names.get(oldSlug.toLowerCase()) || []), ...(index?.names.get(slug.toLowerCase()) || [])]);
  const candidates = new Set([...sameName, ...(index?.owners.get(owner) || [])]);
  let unreadable;
  for (const legacy of candidates) {
    try {
      const oldOwner = readLegacyOwner(legacy);
      if (oldOwner === owner) matching.push(legacy);
      else if (!oldOwner && sameName.has(legacy) && fs.readdirSync(legacy).length) unclaimed.push(legacy);
    } catch (error) {
      if (error.code !== "ENOENT") {
        unclaimed.push(legacy);
        unreadable = error;
      }
    }
  }
  // 已确认的项目可继续读写。连一个候选都无法验证时保留原始错误，避免瞬时故障分裂数据。
  if (unreadable && !matching.length && !fs.existsSync(dir)) throw unreadable;
  if (matching.length === 1 && !fs.existsSync(dir)) {
    const legacy = matching[0];
    const marker = path.join(legacy, ".hub-project-owner-v2.json");
    let confirmed = true;
    if (!fs.existsSync(marker)) {
      try {
        confirmed = withFileLockSync(marker, () => {
          if (readLegacyOwner(legacy) !== owner) return false;
          if (!fs.existsSync(marker)) atomicWriteTextSync(marker, JSON.stringify({ owner }) + "\n");
          return true;
        });
      } catch (error) {
        if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
        confirmed = readLegacyOwner(legacy) === owner;
      }
    }
    if (confirmed && !fs.existsSync(dir)) dir = legacy;
  }
  const previousDirs = [...matching, ...unclaimed].filter(candidate => candidate !== dir);
  // 同名的历史副本或无归属目录不自动合并。多个候选时打开其共同父目录供核对。
  let recoveryDir = previousDirs.length > 1 ? base : previousDirs[0] || "";
  const movedRecord = path.join(dir, ".hub-previous-bucket.json");
  if (!recoveryDir && fs.existsSync(movedRecord)) {
    const previous = JSON.parse(fs.readFileSync(movedRecord, "utf8")).previous;
    if (typeof previous === "string" && (previous === base || path.dirname(previous) === base) && fs.existsSync(previous)) recoveryDir = previous;
  }
  if (recoveryDir) bucketEvents.emit("unclaimed", { previous: recoveryDir, current: dir, project: canonicalRoot || virtualName || "workspace" });
  return {
    canonicalRoot,
    dir,
    ...(recoveryDir ? { recoveryDir } : {}),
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
function readProjectAliases(baseHome = HOME, options) {
  return readJsonStore(resolveProjectAliasStorePath(baseHome), {}, options);
}

// 重命名、移除和路径迁移通过同一事务更新别名。
function mutateProjectAliases(baseHome, change) {
  const fp = resolveProjectAliasStorePath(baseHome);
  return withFileLockSync(fp, () => {
    const aliases = readProjectAliases(baseHome, { forUpdate: true });
    if (!change(aliases)) return false;
    atomicWriteTextSync(fp, JSON.stringify(aliases, null, 2) + "\n");
    return true;
  });
}

// 返回全局项目拓扑台账 `project-topology.json` 的存储路径
function resolveProjectTopologyStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "project-topology.json");
}

// 读取用户注册的独立项目、手动会话归属覆盖与已隐藏项目拓扑配置
function readProjectTopology(baseHome = HOME, { forUpdate = false } = {}) {
  const data = readJsonStore(resolveProjectTopologyStorePath(baseHome), {}, {
    forUpdate,
    validate: value => isJsonObject(value) && (value.version === undefined || value.version === 1) &&
      (value.customProjects === undefined || isJsonObject(value.customProjects)) &&
      (value.sessionOverrides === undefined || isJsonObject(value.sessionOverrides)) &&
      (value.hiddenProjects === undefined || Array.isArray(value.hiddenProjects)),
  });
  return { customProjects: data.customProjects || {}, sessionOverrides: data.sessionOverrides || {}, hiddenProjects: data.hiddenProjects || [] };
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

// 只更新可核验的旧版记忆标记，保留用户原文与未知字段。
function updateMovedBucketOwner(dir, original, destination) {
  const marker = path.join(dir, ".hub-project-owner-v2.json");
  let fd, expectedText, data;
  try {
    fd = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) return;
    expectedText = fs.readFileSync(fd, "utf8");
    data = JSON.parse(expectedText);
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "ELOOP"].includes(error.code)) return;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (data?.owner === "path:" + projectPathSpelling(original)) {
    data.owner = "path:" + projectPathSpelling(destination);
    atomicWriteTextSync(marker, JSON.stringify(data) + "\n", { expectedText });
  }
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
    return hasProjectPrefix(value, fromNorm)
      ? toNorm + value.slice(fromNorm.length) : value;
  };
  // 路径索引遵循平台大小写规则。
  const pathKey = value => isCI ? value.toLowerCase() : value;
  // 索引键已折叠大小写。旧父目录已消失时无法再借助 realpath 还原其拼写。
  const remapIndex = value => value === fromKey || value.startsWith(fromKey + path.sep)
    ? pathKey(toNorm) + value.slice(fromKey.length) : value;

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
      const next = prefix + remapIndex(h.slice(prefix.length));
      if (next === h) return h;
      dirty = true;
      return next;
    });
    return dirty;
  });
  if (superseded) return null;
  for (const [original, destination] of bucketMoves) {
    const source = projectBucketForRoot(original, "", baseHome);
    const destinationBucket = projectBucketForRoot(destination, "", baseHome);
    const oldDir = source.dir;
    const newDir = destinationBucket.dir;
    if (oldDir === newDir) continue;
    if (!fs.existsSync(newDir) && fs.existsSync(oldDir)) {
      try {
        fs.renameSync(oldDir, newDir);
        updateMovedBucketOwner(newDir, original, destination);
      } catch (error) { if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes(error.code)) throw error; }
    }
    // 目的桶已有数据或存在不明归属的源桶时，两份都保留，并在下次启动继续提示旧资料的位置。
    const previous = fs.existsSync(oldDir) ? oldDir : source.recoveryDir;
    if (previous && previous !== newDir) {
      fs.mkdirSync(newDir, { recursive: true });
      atomicWriteTextSync(path.join(newDir, ".hub-previous-bucket.json"), JSON.stringify({ previous }) + "\n");
    }
  }
  const file = resolveProjectAliasStorePath(baseHome);
  if (fs.existsSync(file)) mutateProjectAliases(baseHome, aliases => {
    let dirty = false;
    for (const [key, entry] of Object.entries(aliases)) {
      const prefix = ["path:", "id:proj:path:", "raw:hub:hub:", "raw:hub:ws:"].find(p => key.startsWith(p));
      if (!prefix) continue;
      const original = key.slice(prefix.length);
      const dest = prefix.startsWith("raw:") ? remap(original) : remapIndex(original);
      const destKey = prefix + dest;
      if (destKey === key) continue;
      if (!aliases[destKey] || entry.updatedAt >= aliases[destKey].updatedAt) aliases[destKey] = entry;
      delete aliases[key];
      dirty = true;
    }
    return dirty;
  });
  return Boolean(changed);
}

module.exports = {
  eligibleDirectory, physicalPath, projectBucketLocation,
  onLegacyProjectBucket, hasProjectPrefix, locateMovedDataDirectory, readDirectoryIdentity, readDataVolumeId, matchesProjectDirectory, projectBucketForRoot, readProjectAliases, mutateProjectAliases, resolveProjectAliasStorePath,
  readProjectTopology, resolveProjectTopologyStorePath, _mutateProjectTopology, remapCustomProjectOnDisk,
};
