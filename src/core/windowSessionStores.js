// 按窗口保存待恢复动作、已读状态和精读、审查会话标识
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { atomicWriteTextSync, readJsonStore, withFileLockSync } = require("./fileStore");

// 只迁移本功能拥有的旧键。新窗口每次写入都在磁盘锁内重新读取，避免覆盖其他窗口的更新。
function openProfileStore(memento, namespace, directory) {
  const file = directory && path.join(directory, namespace + ".json");
  const belongs = key => key === namespace || key === namespace + "Initialized" || key.startsWith(namespace + ".");
  const legacy = () => Object.fromEntries(memento.keys().filter(belongs).map(key => [key, memento.get(key)]));
  const read = () => file && fs.lstatSync(file, { throwIfNoEntry: false }) ? readJsonStore(file, {}, { forUpdate: true }) : legacy();

  return {
    snapshot() {
      try { return read(); } catch { return legacy(); }
    },
    async mutate(change) {
      const apply = () => {
        const old = read(), next = { ...old };
        change(next);
        if (file) {
          const json = JSON.stringify(next);
          if (json !== JSON.stringify(old) || !fs.existsSync(file)) {
            atomicWriteTextSync(file, json + "\n", { defaultMode: 0o600 });
          }
          return;
        }
        // 没有本地存储目录的宿主仍使用 Memento；数据成功写回后再清除旧键。
        return Promise.all(Object.keys(next).filter(k => next[k] !== old[k]).map(k => memento.update(k, next[k])))
          .then(() => Promise.all(Object.keys(old).filter(k => !Object.hasOwn(next, k)).map(k => memento.update(k, undefined))));
      };
      return file ? withFileLockSync(file, apply) : apply();
    },
  };
}

// 精读和审查各有自己的文件，按宿主保存原生会话，条件清理也在同一事务内完成。
function makeSessionStore(memento, namespace, directory) {
  const state = openProfileStore(memento, namespace, directory);
  const read = (data, harness) => data[namespace + "." + harness] ?? data[namespace]?.[harness] ?? "";
  return {
    get: harness => read(state.snapshot(), harness),
    set: (harness, id) => state.mutate(data => { data[namespace + "." + harness] = String(id || "").trim(); }),
    clearIfMatch: (harness, expected) => state.mutate(data => {
      if (read(data, harness) === expected) data[namespace + "." + harness] = "";
    }),
  };
}

// 三个提供方各可显示 200 条，再保留一整批供切换窗口和列表滚动使用。
const MAX_SEEN_SESSIONS = 1200;
function makeSeenSessionStore(memento, directory) {
  const namespace = "harnessHub.seenSessions";
  const prefix = namespace + ".", initialized = namespace + "Initialized";
  const state = openProfileStore(memento, namespace, directory);
  const reader = data => key => Math.max(Number(data[prefix + key]) || 0, Number(data[namespace]?.[key]) || 0);

  function merge(data, additions) {
    const times = new Map();
    const add = (key, value) => {
      const time = Number(value);
      if (key && Number.isFinite(time) && time > (times.get(key) || 0)) times.set(key, time);
    };
    for (const [key, value] of Object.entries(data)) if (key.startsWith(prefix)) add(key.slice(prefix.length), value);
    for (const [key, value] of Object.entries(data[namespace] || {})) add(key, value);
    for (const [key, value] of additions) add(key, value);
    const sorted = [...times].sort(([a, ta], [b, tb]) => tb - ta || (a < b ? -1 : a > b ? 1 : 0));
    sorted.forEach(([key, time], i) => {
      if (i < MAX_SEEN_SESSIONS) data[prefix + key] = time;
      else delete data[prefix + key];
    });
    delete data[namespace];
  }
  const entries = rows => {
    const now = Date.now();
    return rows.filter(s => s?.harness && s.id).map(s => [s.harness + ":" + s.id, Math.max(now, Number(s.updatedAt) || 0)]);
  };
  return {
    get: key => reader(state.snapshot())(key),
    readTimes: () => reader(state.snapshot()),
    seedIfUninitialized(sessions) {
      const prior = state.snapshot();
      if (prior[initialized] === true && !prior[namespace]) return;
      const rows = (sessions || []).filter(s => s?.harness && s.id);
      if (typeof prior[initialized] === "number" && !prior[namespace] && !rows.length) return;
      return state.mutate(data => {
        const baseline = data[initialized];
        if (baseline === true) { if (data[namespace]) merge(data, []); return; }
        if (!rows.length) {
          if (!baseline) data[initialized] = Date.now();
          return;
        }
        const existing = typeof baseline === "number" ? rows.filter(s => s.updatedAt > 0 && s.updatedAt <= baseline) : rows;
        merge(data, entries(existing));
        data[initialized] = true;
      }).catch(() => {});
    },
    markSeen: (key, time = Date.now()) => state.mutate(data => merge(data, [[key, time]])),
    markManySeen: rows => state.mutate(data => merge(data, entries(rows || []))),
  };
}

// 只在发起挂载的窗口消费一次，避免重载后把操作交到别的窗口。
function createPostMountActions(globalState, windowIdentity, standalonePath) {
  const key = "harnessHub.pendingPostMountAction." + windowIdentity;
  return {
    async save(action) {
      if (!windowIdentity) return false;
      await globalState.update(key, { ...action, savedAt: Date.now() });
      return true;
    },
    async clear() {
      if (windowIdentity) await globalState.update(key, undefined);
    },
    async consume(folders) {
      if (!windowIdentity || folders?.length !== 1 || folders[0]?.uri?.fsPath !== standalonePath) return null;
      const action = globalState.get(key);
      if (!action) return null;
      await globalState.update(key, undefined);
      return Date.now() - action.savedAt < 30000 && action.harness ? action : null;
    },
  };
}

module.exports = { makeSessionStore, makeSeenSessionStore, createPostMountActions };
