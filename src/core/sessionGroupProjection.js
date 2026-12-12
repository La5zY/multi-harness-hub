// 生成合并行和来源链接，分别计算组与项目的活动状态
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
  // 跨项目时，在来源项目保留通向合并记忆的轻量链接。同一目标只显示一次，不参与会话计数或活动计算。
  const projects = (data.projects || []).map(project => {
    const original = project.sessions || [];
    // 组行汇总成员状态，项目灯只统计原生归属，避免跨项目合并后借灯。
    const nativeActivity = original.some(s => s.activityState === "running") ? "running" :
      original.some(s => s.activityState === "needs_you") ? "needs_you" : "";
    const projected = { ...project, sessions: rows(original), nativeActivity };
    if (project.isVirtual || projected.sessions.length === original.length) return projected;
    const links = new Set(original.map(s => hidden.get(keyOf(s))).filter(Boolean));
    for (const session of projected.sessions) links.delete(keyOf(session));
    if (links.size) {
      projected.mergedLinks = [...links].map(key => {
        const { harness, id, title, projectName } = byKey.get(key);
        return { harness, id, title, projectName };
      });
    }
    return projected;
  });
  return { activeSessionKey, data: {
    ...data, counts, sessions, projects,
    standaloneSessions: rows(data.standaloneSessions || []),
  } };
}

module.exports = { projectSessionGroups };
