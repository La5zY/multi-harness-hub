/**
 * 零外部依赖的本地 SQLite 数据库读写工具。
 * 优先使用 Node 内置的 `node:sqlite`，在旧版运行时下自动回退到系统 `sqlite3` 命令行。
 */
"use strict";

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { findBinary } = require("./cliProcesses");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

let cachedSqliteBin = null;

// 查找并缓存系统 `sqlite3` 命令行路径（作为内置 `node:sqlite` 锁忙时的只读后备）
function resolveSqliteCli() {
  if (cachedSqliteBin !== null) return cachedSqliteBin;
  cachedSqliteBin = findBinary(
    "sqlite3",
    process.platform === "win32"
      ? []
      : ["/usr/bin/sqlite3", "/opt/homebrew/bin/sqlite3", "/usr/local/bin/sqlite3"]
  );
  return cachedSqliteBin;
}

// 只读查询 SQLite 数据行（默认加 1.5 秒锁等待，热点路径可传入短超时并跳过 CLI 回退；若瞬时锁冲突导致查询失败，在返回空数组上标记 `_hadTransientError` 防止上层误缓存空结果）
function querySqliteRows(dbPath, sql, params = [], options = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const busyTimeoutMs = Math.max(0, Math.floor(Number(options?.busyTimeoutMs ?? 1500) || 0));
  const skipCliFallbackOnBusy = Boolean(options?.skipCliFallbackOnBusy);
  let hadTransientError = false;

  if (DatabaseSync) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      return db.prepare(sql).all(...params);
    } catch (err) {
      if (/no such table|no such column|syntax error/i.test(String(err?.message || ""))) {
        const empty = [];
        empty._hadSchemaError = true;
        return empty;
      }
      hadTransientError = true;
      if (skipCliFallbackOnBusy) {
        const empty = [];
        empty._hadTransientError = true;
        return empty;
      }
      // 内置驱动因锁竞争等瞬时原因失败时回退到 sqlite3 命令行
    } finally {
      try {
        if (db) db.close();
      } catch {}
    }
  }

  // 旧宿主通过 SQLite CLI 的参数表绑定文本，十六进制编码避免命令解析或引号歧义。
  if (params.some(value => typeof value !== "string")) {
    const empty = [];
    if (hadTransientError) empty._hadTransientError = true;
    return empty;
  }
  const cli = resolveSqliteCli();
  if (!cli) {
    const empty = [];
    if (hadTransientError) empty._hadTransientError = true;
    return empty;
  }

  try {
    const bindings = params.map((value, index) => {
      const hex = Buffer.from(value, "utf8").toString("hex");
      return `.parameter set ?${index + 1} "CAST(X'${hex}' AS TEXT)"`;
    });
    const out = execFileSync(
      cli,
      ["-batch", "-bail", "-cmd", `.timeout ${busyTimeoutMs}`, "-readonly", "-json", dbPath],
      {
        encoding: "utf8",
        timeout: Math.max(250, busyTimeoutMs + 1500),
        maxBuffer: 4 * 1024 * 1024,
        input: [...bindings, sql + ";"].join("\n"),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      }
    );
    const trimmed = (out || "").trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const empty = [];
    empty._hadTransientError = true;
    return empty;
  }
}

// 在 WAL 模式下执行并发安全的事务写操作（设置 5s busy_timeout 避开后台 daemon 短暂锁表，绝不卡死）
// Execute a WAL-safe transactional write on SQLite (`busy_timeout = 5000`) when vendor CLI/RPC locks rollout files
function mutateSqlite(dbPath, fn, options = {}) {
  if (!dbPath || !fs.existsSync(dbPath) || typeof fn !== "function") {
    return { ok: false, error: "SQLite database not found" };
  }
  if (!DatabaseSync) {
    return { ok: false, error: "Built-in node:sqlite is unavailable in this runtime" };
  }

  const fkPragma = options?.foreignKeys === false ? "OFF" : "ON";
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ${fkPragma};`);
    db.exec("BEGIN IMMEDIATE;");
    const result = fn(db);
    db.exec("COMMIT;");
    return { ok: true, result };
  } catch (err) {
    try {
      if (db) db.exec("ROLLBACK;");
    } catch {}
    return { ok: false, error: err?.message || String(err) };
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
}

// 环境检查和实际查询共用同一套驱动发现逻辑。命令行后备只支持读取。
function sqliteSupport() {
  return DatabaseSync ? "native" : resolveSqliteCli() ? "read-only" : "unavailable";
}

module.exports = {
  sqliteSupport,
  querySqliteRows,
  mutateSqlite,
};
