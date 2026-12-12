// 会话合并只迁移用户在清单上确认的产出。项目目录、聊天记录和只读参考资料留在原处。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { withFileLockSync, matchesRegularFile } = require("./fileStore");
const { HOME, isTooBroadDir, isStrictSubpath } = require("./workspacePaths");
const { readProjectTopology, resolveProjectTopologyStorePath, matchesProjectDirectory } = require("./projectFolderStore");
const { withFileRemaps, allocateUniqueDestPath, readPathRemapStore, applyPathRemaps } = require("./fileTreeSync");

const inspect = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sessionKey = session => session.harness + ":" + session.id;
const pathKey = file => process.platform === "linux" ? file : file.toLowerCase();
const busy = session => session.activityState === "running" || session.activityState === "needs_you";
// 同一文件经不同工作区别名引用时也属于共享或正在编辑。
function physicalKey(file) {
  try { return pathKey(fs.realpathSync.native(file)); } catch { return pathKey(file); }
}

// 目录别名、嵌套子项目和符号链接不能改变用户看到的源、目标边界。
function checkPath(file, project, records) {
  const relative = path.relative(project.path, file);
  if (!isStrictSubpath(project.path, file) ||
      /(?:^|[\\/])(?:\.git|\.multi-harness-hub|\.codex|\.claude|\.gemini|\.ssh|\.gnupg|\.aws|node_modules|\.env(?:\..*)?)(?:[\\/]|$)/i.test(relative)) return false;
  let dir = path.dirname(file);
  while (dir !== project.path) {
    if (records.has(pathKey(dir)) || inspect(dir)?.isSymbolicLink()) return false;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return true;
}

function projectsAt(home) {
  const catalog = readProjectTopology(home, { forUpdate: true });
  return new Map(Object.values(catalog.customProjects).map(entry => [pathKey(entry.path), entry]));
}

function currentProject(records, folder, home) {
  const entry = folder && records.get(pathKey(folder));
  return entry?.diskIdentity && !isTooBroadDir(folder, home) && !inspect(folder)?.isSymbolicLink() &&
    matchesProjectDirectory(entry, folder) ? entry : null;
}

// 只信任刷新后的原生编辑记录，关联、查看或列在同一目录里的文件不算产出。
function planSessionFileMoves(sessions, targetKey, sourceKeys, dirtyPaths, home = HOME) {
  const byKey = new Map(sessions.map(s => [sessionKey(s), s]));
  const target = byKey.get(targetKey);
  const moves = [], skipped = [];
  if (!target?.belongsToRealProject || !target.projectPath) return { moves, skipped };
  const records = projectsAt(home);
  const destination = currentProject(records, target.projectPath, home);
  if (!destination) return { moves, skipped };
  const seen = new Set();
  const reserved = new Set(Object.keys(readPathRemapStore(home).remaps).map(pathKey));
  const otherEdits = new Set([...dirtyPaths].filter(Boolean).map(physicalKey));
  for (const s of sessions) {
    if (s.filePath) otherEdits.add(physicalKey(s.filePath));
    if (busy(s) || !sourceKeys.includes(sessionKey(s))) {
      for (const file of s.files || []) if (file.kind === "edited" && file.path) otherEdits.add(physicalKey(file.path));
    }
  }
  const unavailable = file => reserved.has(pathKey(file)) || otherEdits.has(pathKey(file));
  for (const key of sourceKeys) {
    const session = byKey.get(key);
    if (!session?.belongsToRealProject || session.projectPath === destination.path) continue;
    const origin = currentProject(records, session.projectPath, home);
    for (const file of session.files || []) {
      const from = file.path;
      if (!from || file.isDir || file.kind !== "edited" || seen.has(from)) continue;
      seen.add(from);
      if (!origin || origin.diskIdentity === destination.diskIdentity || otherEdits.has(physicalKey(from)) ||
          busy(session) ||
          !checkPath(from, origin, records)) {
        skipped.push(from);
        continue;
      }
      const relative = path.relative(origin.path, from);
      const candidate = path.join(destination.path, relative);
      try {
        const stat = inspect(from);
        if (!stat?.isFile() || stat.nlink !== 1n || !checkPath(candidate, destination, records)) {
          skipped.push(from);
          continue;
        }
        const to = allocateUniqueDestPath(path.dirname(candidate), path.basename(candidate), false, unavailable);
        if (inspect(to) || unavailable(to) || applyPathRemaps(to, home) !== to || !checkPath(to, destination, records)) {
          skipped.push(from);
          continue;
        }
        reserved.add(pathKey(to));
        moves.push({ key, from, to, stat, origin, destination });
      } catch { skipped.push(from); }
    }
  }
  return { moves, skipped };
}

// 优先建立同一文件的第二个目录项。跨卷时使用独占复制，任何已存在的目标都不能被替换。
function stageFile(from, to, original) {
  try { fs.linkSync(from, to); return original; }
  catch (error) {
    if (error.code !== "EXDEV") throw error;
    // 先在目标卷的独占目录中取得副本身份，随后再公开最终文件名。
    const dir = fs.mkdtempSync(path.join(path.dirname(to), ".hub-move-"));
    const temp = path.join(dir, "output");
    try {
      fs.copyFileSync(from, temp, fs.constants.COPYFILE_EXCL);
      const copy = inspect(temp);
      if (!copy?.isFile() || copy.size !== original.size) throw Error("Incomplete file copy: " + to);
      fs.linkSync(temp, to);
      return copy;
    } finally {
      if (inspect(temp)) fs.unlinkSync(temp);
      fs.rmdirSync(dir);
    }
  }
}

function checkSource(move, staged, file = move.from) {
  const current = inspect(file);
  const expected = move.stat;
  if (!current?.isFile() || current.dev !== expected.dev || current.ino !== expected.ino ||
      current.mtimeNs !== expected.mtimeNs || current.size !== expected.size ||
      (!staged && current.ctimeNs !== expected.ctimeNs)) {
    throw Error("File changed since preview. Review the move again: " + move.from);
  }
}

// 先把来源移入同目录的私有暂存区，核实实际移走的对象。不能按预览时的名字直接删除原件。
function holdSource(item) {
  const { move } = item;
  checkSource(move, true);
  const dir = fs.mkdtempSync(path.join(path.dirname(move.from), ".hub-move-"));
  const backup = path.join(dir, path.basename(move.from));
  try { fs.renameSync(move.from, backup); }
  catch (error) { fs.rmdirSync(dir); throw error; }
  item.backup = backup;
  checkSource(move, true, backup);
}

function checkDestination({ move, copy }) {
  if (!matchesRegularFile(move.to, copy) || inspect(move.to).mtimeNs !== copy.mtimeNs) {
    throw Error("Destination changed: " + move.to);
  }
}

// 原位置已被重用时保留暂存件。回滚也不能覆盖编辑器刚保存的新文件。
function restoreFile({ move, backup, copy }, kept) {
  if (backup) {
    try {
      fs.linkSync(backup, move.from);
      fs.unlinkSync(backup);
      fs.rmdirSync(path.dirname(backup));
    } catch { kept.push(backup); }
  }
  try {
    if (!matchesRegularFile(move.from, move.stat) || !matchesRegularFile(move.to, copy) ||
        (copy.dev !== move.stat.dev && inspect(move.to).mtimeNs !== copy.mtimeNs)) throw Error();
    fs.unlinkSync(move.to);
  } catch { kept.push(move.to); }
}

// 所有文件与分组提交后才清理原件。若提交期间又有写入，保留仍可能含有独立修改的副本。
function releaseSource(item) {
  try {
    checkDestination(item);
    checkSource(item.move, true, item.backup);
    fs.unlinkSync(item.backup);
    fs.rmdirSync(path.dirname(item.backup));
  } catch { console.warn("Hub retained a move backup at", item.backup); }
}

// 目标、来源、映射、分组依次提交。失败时只回收本次创建且身份仍一致的目录项。
function commitSessionFileMoves(moves, home, saveGroup) {
  if (!moves.length) return saveGroup();
  return withFileRemaps(moves, home, saveRemaps =>
    withFileLockSync(resolveProjectTopologyStorePath(home), () => {
      const records = projectsAt(home);
      const created = [], staged = [];
      try {
        for (const move of moves) {
          const { from, to, origin, destination } = move;
          if ([origin, destination].some(p => currentProject(records, p.path, home)?.diskIdentity !== p.diskIdentity) ||
              !checkPath(from, origin, records) || !checkPath(to, destination, records) ||
              applyPathRemaps(to, home) !== to || inspect(to)) {
            throw Error("Project or destination changed. Review the move again: " + to);
          }
          checkSource(move, false);
          const missing = [];
          for (let dir = path.dirname(to); !inspect(dir); dir = path.dirname(dir)) missing.push(dir);
          for (const dir of missing.reverse()) {
            fs.mkdirSync(dir);
            created.push(dir);
          }
          const copy = stageFile(from, to, move.stat);
          staged.push({ move, copy });
          if (!copy?.isFile() || !matchesRegularFile(to, copy) || inspect(to).size !== move.stat.size) {
            throw Error("Could not verify " + to);
          }
        }
        for (const item of staged) holdSource(item);
        for (const item of staged) checkDestination(item);
        saveRemaps();
        for (const item of staged) {
          checkDestination(item);
          checkSource(item.move, true, item.backup);
          if (inspect(item.move.from)) throw Error("Source path reused: " + item.move.from);
        }
        const result = saveGroup();
        for (const item of staged) releaseSource(item);
        return result;
      } catch (error) {
        const kept = [];
        for (const item of staged.reverse()) restoreFile(item, kept);
        for (const dir of created.reverse()) {
          try { fs.rmdirSync(dir); } catch { /* 已有其他写入时保留目录。 */ }
        }
        if (kept.length) throw Error(error.message + "\nReview the preserved files:\n" + kept.join("\n"));
        throw error;
      }
    }));
}

module.exports = { planSessionFileMoves, commitSessionFileMoves };
