"use strict";

// 只有目标可见时才收起来源，离线、归档或超出列表上限的目标不会吞掉其余会话。
function projectSessionGroups(data, groups, selectedKey = "") {
  if (!groups.length) return { data, activeSessionKey: selectedKey };
  const keyOf = s => s.harness + ":" + s.id;
  const byKey = new Map(data.sessions.map(s => [keyOf(s), s]));
  const hidden = new Map();
  const replacements = new Map();
  for (const group of groups) {
    const target = byKey.get(group.targetKey);
    if (!target) continue;
    const states = new Set([target.activityState]);
    for (const key of group.sourceKeys) {
      const source = byKey.get(key);
      if (source) {
        hidden.set(key, group.targetKey);
        states.add(source.activityState);
      }
    }
    const activityState = ["running", "needs_you", "unread"].find(s => states.has(s)) || target.activityState;
    replacements.set(group.targetKey, { ...target, activityState, mergedSourceKeys: group.sourceKeys });
  }
  const activeSessionKey = hidden.get(selectedKey) || selectedKey;
  if (!replacements.size) return { data, activeSessionKey };

  // 主会话保留自己的项目和物料目录，单独的历史分组不改动任何原生归属。
  const rows = list => list.filter(s => !hidden.has(keyOf(s))).map(s => replacements.get(keyOf(s)) || s);
  const sessions = rows(data.sessions);
  const counts = Object.fromEntries(Object.keys(data.counts || {}).map(k => [k, 0]));
  for (const s of sessions) counts[s.harness] = (counts[s.harness] || 0) + 1;
  counts.all = sessions.length;
  return { activeSessionKey, data: {
    ...data, counts, sessions,
    standaloneSessions: rows(data.standaloneSessions || []),
    projects: (data.projects || []).map(p => ({ ...p, sessions: rows(p.sessions || []) })),
  } };
}

module.exports = { projectSessionGroups };
