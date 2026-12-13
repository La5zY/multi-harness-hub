// 项目移动后，让 Codex 的原生工作目录和本机恢复索引跟随同一次移动。
// 没有独立的待办数据库。只要原生记录仍在旧目录，下次启动或打开时就能继续核对。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { readPathRemapStore, applyPathRemaps, resolvePathRemapStorePath } = require("../core/fileTreeSync");
const { statToken } = require("../core/fileChangeCache");
const { eligibleDirectory, physicalPath, matchesProjectDirectory, readProjectTopology, resolveProjectTopologyStorePath } = require("../core/projectFolderStore");
const { normalizePath, isSafeSessionId } = require("../core/workspacePaths");
const { querySqliteRows, mutateSqlite } = require("../core/sqlite");

const conflict = "Cannot verify the moved Codex project. Check the original and destination folders.";
const pending = "Codex has not confirmed the project move. Close the original session and reopen it in Hub.";
const unavailable = "Could not verify Codex session folders. Refresh Projects & Conversations to retry.";

// 只有已登记的项目根目录可以成为会话的新工作目录。文件产出、手动分组和同名目录都不提供迁移依据。
function projectMove(home, from, row) {
  if (!from || !path.isAbsolute(from)) return null;
  const to = applyPathRemaps(from, home);
  if (!to || to === from) return null;
  const { remaps } = readPathRemapStore(home);
  let root = from;
  while (!remaps[root] && root !== path.dirname(root)) root = path.dirname(root);
  const rule = remaps[root];
  if (!rule || rule.sessionKey || rule.replacement) return null;
  // 在旧位置后来创建的新会话不属于被搬走的项目。
  const movedAt = rule.firstMovedAt || rule.updatedAt;
  const createdAt = row.created_at_ms || row.created_at * 1000;
  if (createdAt > movedAt) return null;
  const blocked = { from, to, error: conflict };
  const projects = Object.values(readProjectTopology(home).customProjects);
  const record = projects.find(p => p?.path === to);
  if (!record) return fs.existsSync(from) ? null : blocked;
  if (!(createdAt > 0 && createdAt + (row.created_at_ms ? 0 : 999) < movedAt) ||
      !(record.createdAt <= movedAt) ||
      !eligibleDirectory(from, home) || !eligibleDirectory(to, home) ||
      !matchesProjectDirectory(record, to) || projects.some(p => p?.path === from)) return blocked;
  try {
    // 允许同一目录已有的别名和仅大小写变化的改名。绝不创建链接或覆盖其他项目。
    const occupied = fs.lstatSync(from, { throwIfNoEntry: false });
    if (physicalPath(to, home) !== to || (occupied && physicalPath(from, home) !== to)) return blocked;
  } catch { return blocked; }
  return { from, to, identity: record.diskIdentity };
}

// 本机索引是可重建的副本。只更新同一 ID 的旧值，不改远端主机或并发写入的新目录。
function catalogFolders(provider, id) {
  const rows = querySqliteRows(provider._legacyDb,
    "SELECT thread_id, cwd FROM local_thread_catalog WHERE host_id = 'local'" +
    (id ? " AND thread_id = ?" : ""), id ? [id] : []);
  if (rows._hadTransientError) throw new Error(unavailable);
  return new Map(rows.map(row => [row.thread_id, row.cwd]));
}

function updateCatalog(provider, id, from, to) {
  const result = mutateSqlite(provider._legacyDb, db => {
    const changed = db.prepare("UPDATE local_thread_catalog SET cwd = ? WHERE host_id = 'local' AND thread_id = ? AND cwd = ?")
      .run(to, id, from).changes;
    if (changed && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'local_thread_catalog_metadata'").get()) {
      db.exec("UPDATE local_thread_catalog_metadata SET catalog_revision = catalog_revision + 1");
    }
  });
  if (!result.ok || catalogFolders(provider, id).get(id) !== to) throw new Error(pending);
}

// 本窗口串行调用原生接口。多个窗口由 Codex 自身的写锁和索引的条件更新仲裁。
class CodexSessionFolders {
  constructor(provider) {
    this.provider = provider;
    this.home = provider._baseHome;
    this.queue = Promise.resolve();
    this.requests = new Map();
    this.waiting = new Set();
  }

  // 交接选择也要识别移动中的会话，实际派发仍须通过下面的回读检查。
  destination(row) {
    const from = normalizePath(row.cwd);
    const move = projectMove(this.home, from, row);
    return move?.error ? "" : move?.to || from;
  }

  // 已有锁的会话只在释放后重查。显式刷新可重试暂时离线的卷或索引。
  sync(vscode, sessionId, refresh = false) {
    if (!vscode?.workspace?.isTrusted || vscode.env?.remoteName || this.disposed ||
        (sessionId !== undefined && !isSafeSessionId(sessionId))) return;
    const paths = statToken(resolvePathRemapStorePath(this.home));
    if (paths === "0") return;
    const revision = paths + "|" + statToken(resolveProjectTopologyStorePath(this.home));
    if (!sessionId && !refresh && this.lastScan === revision &&
        ![...this.waiting].some(id => !this.locked(id))) return;
    const key = sessionId || "*";
    const existing = this.requests.get(key);
    if (existing?.revision === revision) return existing.promise;
    if (!sessionId) this.lastScan = revision;
    const promise = this.queue.then(() => this.reconcile(vscode, sessionId))
      .catch(() => ({ ok: false, error: unavailable, moved: [], pending: [] }))
      .finally(() => {
        if (this.requests.get(key)?.promise === promise) this.requests.delete(key);
      });
    this.requests.set(key, { revision, promise });
    this.queue = promise;
    return promise;
  }

  // 仅查询原生锁，不尝试清理或接管。
  locked(id) {
    return fs.existsSync(path.join(this.provider._locksDir, id + ".lock"));
  }

  // 两次核验之间允许用户继续改名、取消信任或在另一个窗口处理同一会话。
  async reconcile(vscode, sessionId) {
    const provider = this.provider;
    const report = { ok: true, moved: [], pending: [] };
    const current = () => !this.disposed && vscode.workspace.isTrusted && !vscode.env?.remoteName;
    if (!sessionId) this.waiting.clear();
    const rows = provider._mainThreadFolders(sessionId);
    if (rows._hadTransientError || !current()) throw new Error(unavailable);
    if (!rows.length) return report;
    const catalog = catalogFolders(provider, sessionId);
    for (const row of rows) {
      const { id } = row;
      if (!isSafeSessionId(id)) continue;
      this.waiting.delete(id);
      const from = normalizePath(row.cwd);
      if (sessionId) report.folder = from;
      const cached = catalog.get(id);
      const move = projectMove(this.home, from, row);
      const indexMove = cached && cached !== from ? projectMove(this.home, cached, row) : move;
      if (!move && !indexMove) continue;
      const target = move || indexMove;
      const unchanged = cwd => {
        const again = projectMove(this.home, target.from, row);
        return current() && again?.identity === target.identity && again?.to === target.to &&
          provider._mainThreadFolders(id)[0]?.cwd === cwd;
      };
      try {
        if (target.error || (!move && indexMove.to !== from) || (cached && cached !== target.to &&
            (indexMove?.error || indexMove?.to !== target.to))) throw new Error(conflict);
        if (!unchanged(from)) throw new Error(pending);
        if (move) {
          if (this.locked(id)) {
            this.waiting.add(id);
            throw new Error(pending);
          }
          await provider._resumeInFolder(vscode, id, target.to, () => unchanged(from));
        }
        if (!unchanged(target.to)) throw new Error(pending);
        // 原生恢复期间索引也可能被其他窗口刷新。再次比对，不能覆盖后来出现的第三个目录。
        const latest = catalogFolders(provider, id).get(id);
        if (latest !== target.to && (latest || cached)) {
          if (latest !== cached) throw new Error(conflict);
          updateCatalog(provider, id, cached, target.to);
        }
        if (sessionId) report.folder = target.to;
        provider.invalidateCache();
        report.moved.push(id);
      } catch (error) {
        report.ok = false;
        report.pending.push(id);
        report.error = [conflict, unavailable].includes(error.message) ? error.message : pending;
      }
    }
    return report;
  }
}

module.exports = { CodexSessionFolders };
