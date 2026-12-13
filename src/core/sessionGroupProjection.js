// 生成合并行和来源链接，分别计算组与项目的活动状态
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { hasProjectPrefix } = require("./projectFolderStore");
const { isInternalSessionArtifact } = require("./sessionFiles");
const { isTooBroadDir } = require("./workspacePaths");

const keyOf = s => s.harness + ":" + s.id;

// 只有目标可见时才收起来源，离线、归档或超出列表上限的目标不会吞掉其余会话。
function projectSessionGroups(data, groups, selectedKey = "") {
  if (!groups.length) return { data, activeSessionKey: selectedKey };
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
    const merged = { ...target, activityState, mergedSourceKeys: group.sourceKeys };
    replacements.set(group.targetKey, merged);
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

// 侧栏只关心实际产出所在的目录。输入、链接和 Git 状态仍留在原生记录中供搜索与审查使用。
function sidebarFileView(data, nativeSessions = data.sessions, studioOutputs = () => []) {
  const native = new Map((nativeSessions || []).map(s => [keyOf(s), s]));
  const paths = new Map();
  // 单次刷新内复用 stat 和真实路径，下一次刷新重新判断删除、改名和符号链接。
  function inspect(file) {
    if (!file || !path.isAbsolute(file)) return null;
    if (!paths.has(file)) {
      let info = null;
      try {
        const real = fs.realpathSync.native(file);
        const stat = fs.statSync(real, { bigint: true });
        info = { real, regular: stat.isFile(), id: stat.ino ? stat.dev + ":" + stat.ino : real };
      } catch { /* 离线或已删除的产出没有可打开的目录。 */ }
      paths.set(file, info);
    }
    return paths.get(file);
  }

  // 一个项目汇总所有成员。独立会话各自汇总，跨项目合并后仍按真实位置打开尚未迁移的产出。
  function folders(rows, project) {
    const root = project?.canOpenFolder ? project.path : "";
    const primary = root || (!project && rows[0]?.filesRootPath) || "";
    const base = primary && !isTooBroadDir(primary) && inspect(primary)?.real;
    const dirs = new Map();
    const files = new Map();
    if (root) dirs.set(root, { path: root, outputs: [] });

    function add(file, source) {
      const info = inspect(file);
      if (!info?.regular || isInternalSessionArtifact(info.real) ||
          /(?:^|[\\/])\.multi-harness-hub[\\/](?:project-memory|staged-attachments|cache|backups)(?:[\\/]|$)/.test(info.real)) return;
      let output = files.get(info.id);
      if (!output) {
        const dir = base && hasProjectPrefix(info.real, base) ? primary : path.dirname(info.real);
        if (!dirs.has(dir)) dirs.set(dir, { path: dir, outputs: [] });
        output = { path: info.real, sources: [] };
        files.set(info.id, output);
        dirs.get(dir).outputs.push(output);
      }
      if (!output.sources.includes(source)) output.sources.push(source);
    }
    for (const row of rows) {
      for (const key of [keyOf(row), ...(row.mergedSourceKeys || [])]) {
        const session = native.get(key) || (key === keyOf(row) ? row : null);
        for (const f of session?.files || []) {
          if (!f.isDir && f.kind === "edited") add(f.path, session.title || key);
        }
      }
    }
    if (root) {
      for (const artifact of studioOutputs(project)) {
        if (artifact.workspaceOutputPath) add(artifact.workspaceOutputPath, artifact.title || "Studio");
      }
    }
    return [...dirs.values()];
  }

  const projects = (data.projects || []).map(project => {
    const rows = project.sessions || [];
    return { ...project, outputFolders: project.isVirtual ? [] : folders(rows, project) };
  });
  const standaloneSessions = (data.standaloneSessions || []).map(s => ({
    ...s, outputFolders: folders([s]),
  }));
  return { projects, standaloneSessions };
}

module.exports = { projectSessionGroups, sidebarFileView };
