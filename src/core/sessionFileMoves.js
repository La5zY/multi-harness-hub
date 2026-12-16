// 会话归类和合并共用一份可复核的移动清单。项目目录、聊天记录和只读参考资料留在原处。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { withFileLockSync, matchesRegularFile, atomicWriteTextSync } = require("./fileStore");
const { isExplicitSessionLink } = require("./sessionFiles");
const { HOME, isTooBroadDir, isStrictSubpath } = require("./workspacePaths");
const { readProjectTopology, resolveProjectTopologyStorePath, matchesProjectDirectory, readDirectoryIdentity } = require("./projectFolderStore");
const {
  fileIdentity,
  recordedReads,
  withFileRemaps,
  allocateUniqueDestPath,
  readPathRemapStore,
  applyPathRemaps,
  resolvePendingSessionMoveTxPath,
  serializeMoveStat,
  matchesUnchangedRegularFile,
  markActiveMoveTx,
  unmarkActiveMoveTx,
  recoverPendingSessionFileMoves,
} = require("./fileTreeSync");

const inspect = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sessionKey = session => session.harness + ":" + session.id;
const pathKey = file => process.platform === "linux" ? file : file.toLowerCase();
const busy = session => session.activityState === "running" || session.activityState === "needs_you";
const protectedPath = /(?:^|[\\/])(?:\.git|\.multi-harness-hub|\.codex|\.claude|\.gemini|\.ssh|\.gnupg|\.aws|\.config|\.kube|\.vscode|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519)(?:[\\/]|$)|\.(?:pem|key|p12|pfx)$/i;
// 同一文件经不同工作区别名引用时也属于共享或正在编辑。
function physicalKey(file) {
  try { return pathKey(fs.realpathSync.native(file)); } catch { return pathKey(file); }
}

// 目录别名、嵌套子项目和符号链接不能改变用户看到的源、目标边界。
function checkPath(file, project, records) {
  const relative = path.relative(project.path, file);
  if (!isStrictSubpath(project.path, file) || path.normalize(file) !== file || protectedPath.test(relative)) return false;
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
  const { customProjects, sessionOverrides } = readProjectTopology(home, { forUpdate: true });
  const records = new Map(Object.values(customProjects).map(entry => [pathKey(entry.path), entry]));
  return { records, sessionOverrides };
}

// 来源可以是未登记的独立会话目录，不能是宽泛路径、别名或绕过已登记项目边界的子目录。
function currentProject(records, folder, home, allowStandalone = false) {
  if (!folder || !path.isAbsolute(folder) || path.normalize(folder) !== folder ||
      isTooBroadDir(folder, home) || protectedPath.test(folder)) return null;
  const canonical = isStrictSubpath(home, folder) ? path.join(physicalKey(home), path.relative(home, folder)) : folder;
  if (physicalKey(folder) !== pathKey(canonical) || inspect(folder)?.isSymbolicLink()) return null;
  const entry = records.get(pathKey(folder));
  if (entry) return matchesProjectDirectory(entry, folder) ? entry : null;
  if (!allowStandalone || [...records.values()].some(r => isStrictSubpath(r.path, folder))) return null;
  const diskIdentity = readDirectoryIdentity(folder);
  return diskIdentity ? { path: folder, diskIdentity, standalone: true } : null;
}

// 只信任刷新后的原生编辑记录，关联、查看或列在同一目录里的文件不算产出。
function planSessionFileMoves(sessions, { targetKey, projectPath }, sourceKeys, dirtyPaths, home = HOME) {
  const byKey = new Map(sessions.map(s => [sessionKey(s), s]));
  const target = byKey.get(targetKey);
  const moves = [], skipped = [];
  if (targetKey && !target?.belongsToRealProject) return { moves, skipped };
  const { records, sessionOverrides } = projectsAt(home);
  const destination = currentProject(records, target?.projectPath || projectPath, home);
  const seen = new Set();
  const { remaps } = readPathRemapStore(home);
  const reserved = new Set(Object.keys(remaps).map(pathKey));
  // 历史合并不会重写原生项目归属。只有上次移动的所有者和当前登记目录都吻合才可再次预览。
  const previousMoves = new Map();
  for (const record of Object.values(remaps)) {
    if (record.sessionKey && sourceKeys.includes(record.sessionKey)) previousMoves.set(record.to, record);
  }
  const projects = [...records.values()].sort((a, b) => b.path.length - a.path.length);
  function previousOrigin(key, file) {
    const moved = previousMoves.get(file);
    if (moved?.sessionKey !== key) return null;
    const containing = projects.find(p => isStrictSubpath(p.path, file));
    if (!containing || (moved.projectIdentity && containing.diskIdentity !== moved.projectIdentity)) return null;
    return currentProject(records, containing.path, home);
  }
  const otherEdits = new Set([...dirtyPaths].filter(Boolean).map(physicalKey));
  const owners = new Map();
  const linkedFolders = new Set();
  for (const s of sessions) {
    if (s.filePath) otherEdits.add(physicalKey(s.filePath));
    const owner = sessionKey(s);
    const available = !busy(s) && sourceKeys.includes(owner);
    // 合并组内也保留各自的读取依赖。只有同一会话自己读写的文件仍可移动。
    const claim = file => {
      const id = physicalKey(file);
      if (!available || (owners.has(id) && owners.get(id) !== owner)) otherEdits.add(id);
      else owners.set(id, owner);
    };
    for (const file of recordedReads(s.files)) claim(file);
    for (const file of s.files || []) {
      if (!file.path) continue;
      if (isExplicitSessionLink(file)) {
        (file.isDir ? linkedFolders : otherEdits).add(physicalKey(file.path));
      } else if (!file.isDir) claim(file.path);
    }
  }
  const shared = file => {
    const id = physicalKey(file);
    if (otherEdits.has(id)) return true;
    for (const folder of linkedFolders) if (isStrictSubpath(folder, id)) return true;
    return false;
  };
  const unavailable = file => reserved.has(pathKey(file)) || otherEdits.has(pathKey(file));
  for (const key of sourceKeys) {
    const session = byKey.get(key);
    if (!session) continue;
    const root = session.projectPath || session.filesRootPath;
    const primary = currentProject(records, root, home, !session.belongsToRealProject);
    // 以前只改了归属的会话，产出可能仍在原登记目录。仅当原生文件根落在已核验的另一项目时才接受。
    const filesRoot = session.filesRootPath;
    const previous = sessionOverrides[key]?.projectPath && filesRoot && projects
      .find(r => r.path !== root && (r.path === filesRoot || isStrictSubpath(r.path, filesRoot)));
    const alternate = previous && currentProject(records, previous.path, home);
    for (const file of session.files || []) {
      const from = file.path;
      if (!from || file.isDir || file.kind !== "edited" || seen.has(from)) continue;
      seen.add(from);
      if (destination && isStrictSubpath(destination.path, from)) continue;
      const origin = previousOrigin(key, from) || (alternate && isStrictSubpath(alternate.path, from) ? alternate : primary);
      if (!origin || !destination || origin.diskIdentity === destination.diskIdentity || shared(from) ||
          busy(session) || reserved.has(pathKey(from)) || applyPathRemaps(from, home) !== from || !checkPath(from, origin, records)) {
        skipped.push(from);
        continue;
      }
      const relative = path.relative(origin.path, from);
      const candidate = path.join(destination.path, relative);
      try {
        const stat = inspect(from);
        const previousFile = previousMoves.get(from)?.fileIdentity;
        if (!stat?.isFile() || stat.nlink !== 1n || (previousFile && previousFile !== fileIdentity(stat)) ||
            !checkPath(candidate, destination, records)) {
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
  return { moves, skipped, destination };
}

// 两种拖放均只接受宿主查询的文件。清单不默认勾选，确认后再核查共享状态、脏文档和目标名称。
async function reviewSessionFileMoves({ vscode, registry, getConfig, home, title, sourceKeys, targetKey, projectPath }) {
  function plan() {
    if (!vscode.workspace?.isTrusted || vscode.env?.remoteName) return { moves: [], skipped: [] };
    const dirty = new Set((vscode.workspace.textDocuments || []).filter(d => d.isDirty).map(d => d.uri.fsPath));
    const { sessions } = registry.loadAll({ ...getConfig?.(), maxSessionsPerHarness: 200, hideAutomatedReviews: false });
    return planSessionFileMoves(sessions, { targetKey, projectPath }, sourceKeys, dirty, home);
  }
  const { moves, skipped, destination } = plan();
  let selected = [];
  if (moves.length) {
    const choice = await vscode.window.showQuickPick(moves.map(move => ({
      label: path.relative(move.origin.path, move.from),
      description: move.from, detail: "→ " + move.to, move,
    })), {
      title: "Review files to move into " + title,
      placeHolder: "Recorded edits can include existing files. Select only the outputs you want to move.",
      canPickMany: true, matchOnDescription: true, matchOnDetail: true,
    });
    if (!choice) return null;
    selected = moves.filter(move => choice.some(item => item.move === move));
  }
  const detail = [
    selected.length ? "Move " + selected.length + " selected file(s) on disk." : "Files stay in their original locations.",
    ...selected.slice(0, 4).map(m => m.from + "\n→ " + m.to),
    selected.length > 4 ? "… and " + (selected.length - 4) + " more selected file(s)." : "",
    skipped.length ? skipped.length + " shared, busy or unverified edit(s) will stay in place." : "",
  ].filter(Boolean).join("\n\n");
  function unchanged() {
    if (!selected.length) return true;
    registry.invalidateAll();
    const current = plan();
    return selected.every(old => current.moves.some(m => m.from === old.from && m.to === old.to && m.key === old.key &&
      m.origin.diskIdentity === old.origin.diskIdentity && m.destination.diskIdentity === old.destination.diskIdentity));
  }
  return { selected, detail, destination, needsReview: Boolean(moves.length || skipped.length), unchanged };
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
  if (!matchesUnchangedRegularFile(file, move.stat, { requireCtime: !staged })) {
    throw Error("File changed since preview. Review the move again: " + move.from);
  }
}

// 先把来源移入同目录的私有暂存区，核实实际移走的对象；在重命名前先落盘暂存路径，确保任意时刻崩溃都能恢复原件。
function holdSource(item, onBackupPlanned) {
  const { move } = item;
  checkSource(move, true);
  const dir = fs.mkdtempSync(path.join(path.dirname(move.from), ".hub-move-"));
  const backup = path.join(dir, path.basename(move.from));
  if (typeof onBackupPlanned === "function") onBackupPlanned(backup);
  try { fs.renameSync(move.from, backup); }
  catch (error) { fs.rmdirSync(dir); throw error; }
  item.backup = backup;
  checkSource(move, true, backup);
}

function checkDestination({ move, copy }) {
  if (!matchesUnchangedRegularFile(move.to, copy)) {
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

// 目标、来源、映射、分组依次提交，并同步维护跨进程事务日志 `session-move-tx.pending.json`。
// 任何阶段异常退出或失败时均按真实提交状态与事务单键增量安全前滚或回滚，绝不覆盖被复用路径、无关改名或外部修改。
function commitSessionFileMoves(moves, home, saveGroup, commitMeta = null) {
  if (!moves.length) return saveGroup();
  const txId = randomUUID();
  return withFileRemaps(moves, home, (saveRemaps, prepareRemaps, markCommitted) =>
    withFileLockSync(resolveProjectTopologyStorePath(home), () => {
      const { records } = projectsAt(home);
      const created = [], staged = [];
      let groupCommitted = false;
      const txPath = resolvePendingSessionMoveTxPath(home);
      if (fs.lstatSync(txPath, { throwIfNoEntry: false })) {
        throw Object.assign(
          new Error(
            `Cannot overwrite unresolved session file move recovery journal at ${txPath}. Retry recovery first.`
          ),
          { code: "PENDING_MOVE_RECOVERY_DEFERRED", journalPath: txPath }
        );
      }
      const txState = {
        version: 2,
        id: txId,
        pid: process.pid,
        startedAt: Date.now(),
        phase: "staging",
        createdDirs: [],
        remapUndo: null,
        commitTarget: commitMeta || null,
        items: moves.map((m) => ({
          from: m.from,
          to: m.to,
          key: m.key,
          originIdentity: m.origin?.diskIdentity || "",
          destIdentity: m.destination?.diskIdentity || "",
          destRoot: m.destination?.path || "",
          stat: serializeMoveStat(m.stat),
          copyStat: null,
          backup: "",
        })),
      };
      const flushTx = () => {
        txState.createdDirs = [...created];
        atomicWriteTextSync(txPath, JSON.stringify(txState, null, 2) + "\n", { defaultMode: 0o600 });
      };
      markActiveMoveTx(txId);
      try {
        flushTx();
        for (let idx = 0; idx < moves.length; idx++) {
          const move = moves[idx];
          const { from, to, origin, destination } = move;
          if ([origin, destination].some(p => currentProject(records, p.path, home, p.standalone)?.diskIdentity !== p.diskIdentity) ||
              !checkPath(from, origin, records) || !checkPath(to, destination, records) ||
              applyPathRemaps(from, home) !== from || applyPathRemaps(to, home) !== to || inspect(to)) {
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
          staged.push({ move, copy, txIndex: idx });
          txState.items[idx].copyStat = serializeMoveStat(copy);
          flushTx();
          if (!copy?.isFile() || !matchesRegularFile(to, copy) || inspect(to).size !== move.stat.size) {
            throw Error("Could not verify " + to);
          }
        }
        txState.phase = "holding";
        for (const item of staged) {
          holdSource(item, (plannedBackup) => {
            txState.items[item.txIndex].backup = plannedBackup;
            flushTx();
          });
        }
        for (const item of staged) checkDestination(item);
        // 在写入 `path-remaps.json` 之前先记录精确单键撤销增量，确保映射原子替换后立即崩溃也能精准回滚且不误伤并发改名。
        txState.remapUndo = prepareRemaps();
        flushTx();
        saveRemaps();
        txState.phase = "remaps_saved";
        flushTx();
        for (const item of staged) {
          checkDestination(item);
          checkSource(item.move, true, item.backup);
          if (inspect(item.move.from)) throw Error("Source path reused: " + item.move.from);
        }
        const result = saveGroup();
        groupCommitted = true;
        markCommitted();
        txState.phase = "committed";
        flushTx();
        for (const item of staged) releaseSource(item);
        fs.rmSync(txPath, { force: true });
        return result;
      } catch (error) {
        if (groupCommitted) {
          // 正式记录已原子发布：绝不执行提交前回滚，完整保留待恢复事务日志、路径映射与备份供后续前滚
          console.warn("Hub preserved committed session move journal for recovery after post-commit error:", error.message);
          throw error;
        }
        const kept = [];
        for (const item of staged.reverse()) restoreFile(item, kept);
        for (const dir of created.reverse()) {
          try { fs.rmdirSync(dir); } catch { /* 已有其他写入时保留目录。 */ }
        }
        fs.rmSync(txPath, { force: true });
        if (kept.length) throw Error(error.message + "\nReview the preserved files:\n" + kept.join("\n"));
        throw error;
      } finally {
        unmarkActiveMoveTx(txId);
      }
    }), txId);
}

module.exports = { reviewSessionFileMoves, commitSessionFileMoves, recoverPendingSessionFileMoves };
