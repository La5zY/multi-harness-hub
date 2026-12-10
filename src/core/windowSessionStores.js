"use strict";

// 按宿主读取当前配置文件的会话 ID，其他窗口的更新由 VS Code 异步传入。
function makeSessionStore(globalState, storageKey) {
  const key = harness => storageKey + "." + harness;
  const get = harness => globalState.get(key(harness), globalState.get(storageKey, {})?.[harness] || "");
  const set = (harness, sessionId) => globalState.update(key(harness), String(sessionId || "").trim());
  return {
    get, set,
    clearIfMatch(harness, expected) {
      if (get(harness) === expected) return set(harness, "");
    },
  };
}

// 按会话保存已读时间，并在首次使用时接续旧版本的整表记录。
function makeSeenSessionStore(globalState) {
  const legacyKey = "harnessHub.seenSessions";
  const prefix = legacyKey + ".";
  const initialized = "harnessHub.seenSessionsInitialized";
  const read = key => Number(globalState.get(prefix + key, 0)) || 0;
  const get = key => Math.max(read(key), Number(globalState.get(legacyKey, {})?.[key]) || 0);

  // 迁移旧表后，只写变动的时间戳并淘汰超出上限的旧记录。
  async function update(additions, seed = false) {
    const legacy = globalState.get(legacyKey);
    const entries = new Map();
    for (const key of globalState.keys()) {
      if (key.startsWith(prefix)) entries.set(key.slice(prefix.length), read(key.slice(prefix.length)));
    }
    for (const [key, value] of [...Object.entries(legacy || {}), ...additions]) {
      const time = Number(value);
      if (key && Number.isFinite(time) && time > (entries.get(key) || 0)) entries.set(key, time);
    }
    const newest = [...entries].sort(([a, ta], [b, tb]) => tb - ta || (a < b ? -1 : a > b ? 1 : 0));
    const writes = [];
    for (let i = 0; i < newest.length; i++) {
      const [key, time] = newest[i];
      if (i < 400) {
        if (read(key) !== time) writes.push(globalState.update(prefix + key, time));
      } else if (globalState.get(prefix + key) !== undefined) {
        writes.push(globalState.update(prefix + key, undefined));
      }
    }
    await Promise.all(writes);
    // 新值全部写入后才能移除旧表，否则失败后要用原件重试。
    if (legacy !== undefined) await globalState.update(legacyKey, undefined);
    if (seed) await globalState.update(initialized, seed);
  }

  // 把原生会话转换为宿主与 ID 组成的键，并取最新的已读时间。
  function sessionsToEntries(sessions) {
    const now = Date.now();
    return (sessions || []).filter(s => s?.harness && s.id)
      .map(s => [s.harness + ":" + s.id, Math.max(now, Number(s.updatedAt) || 0)]);
  }

  return {
    get,
    seedIfUninitialized(sessions) {
      const baseline = globalState.get(initialized, false);
      if (baseline !== true) {
        const rows = (sessions || []).filter(s => s?.harness && s.id);
        if (rows.length) {
          // After an empty first snapshot, seed only activity that predates that snapshot.
          const existing = typeof baseline === "number"
            ? rows.filter(s => Number(s.updatedAt) > 0 && Number(s.updatedAt) <= baseline)
            : rows;
          return update(sessionsToEntries(existing), true).catch(() => {});
        }
        if (!baseline) return globalState.update(initialized, Date.now()).catch(() => {});
      }
      if (globalState.get(legacyKey) !== undefined) return update([]).catch(() => {});
    },
    markSeen: (key, time = Date.now()) => update([[key, time]]),
    markManySeen: sessions => update(sessionsToEntries(sessions)),
  };
}

module.exports = { makeSessionStore, makeSeenSessionStore };
