// 生成合并行和来源链接，分别计算组与项目的活动状态
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { hasProjectPrefix } = require("./projectFolderStore");
const { isExplicitSessionLink, isInternalSessionArtifact } = require("./sessionFiles");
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
    const members = [target];
    for (const key of group.sourceKeys) {
      const source = byKey.get(key);
      if (source) {
        hidden.set(key, group.targetKey);
        members.push(source);
      }
    }
    // 同组只显示一盏灯。保留触发该状态的会话名，避免把来源会话的工作误认为主会话在执行。
    const activityState = ["running", "needs_you", "unread"].find(state =>
      members.some(member => member.activityState === state)) || target.activityState;
    const merged = { ...target, activityState, mergedSourceKeys: group.sourceKeys };
    if (activityState) {
      merged.activitySources = members.filter(member => member.activityState === activityState)
        .map(({ harness, title }) => ({ harness, title }));
    }
    if (group.lastMerge) merged.lastMerge = group.lastMerge;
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

// 项目目录由 project.path 唯一确定，目录内容仍由 listFiles 按需加载。
// 会话只提供跳转到磁盘的快捷入口，不能改变项目树的范围或层级。
function sidebarFileView(data, nativeSessions = data.sessions, studioOutputs = () => []) {
  const native = new Map((nativeSessions || []).map(s => [keyOf(s), s]));
  const paths = new Map();
  // 每次刷新重新核对真实路径，折叠不同拼写和符号链接，剔除已删除的项。
  function inspect(file) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return null;
    if (!paths.has(file)) {
      let info = null;
      try {
        const real = fs.realpathSync.native(file);
        const stat = fs.statSync(real, { bigint: true });
        if (stat.isFile() || stat.isDirectory()) {
          info = { real, dir: stat.isDirectory(), id: stat.ino ? stat.dev + ":" + stat.ino : real };
        }
      } catch { /* 目录离线时保留原生记录。 */ }
      paths.set(file, info);
    }
    return paths.get(file);
  }

  // 同一文件只记一次，保留所有参与编辑的会话名。
  function addOutput(files, info, source) {
    if (!files.has(info.id)) files.set(info.id, { path: info.real, sources: [] });
    const output = files.get(info.id);
    if (!output.sources.includes(source)) output.sources.push(source);
    return output;
  }

  // 只记录显式关联和写入，过滤普通阅读记录及自动枚举的目录子项。
  function collect(row, root, projectFiles) {
    const entries = [];
    let hasLinkedFiles = false;
    for (const key of [keyOf(row), ...(row.mergedSourceKeys || [])]) {
      const session = native.get(key) || (key === keyOf(row) ? row : null);
      for (const f of session?.files || []) {
        const edited = !f.isDir && f.kind === "edited";
        const linked = isExplicitSessionLink(f);
        if (linked) hasLinkedFiles = true;
        if (!linked && !edited) continue;
        const info = inspect(f.path);
        if (!info || info.dir !== Boolean(f.isDir) || isInternalSessionArtifact(info.real) ||
            /(?:^|[\\/])\.multi-harness-hub[\\/](?:project-memory|staged-attachments|cache|backups)(?:[\\/]|$)/.test(info.real)) continue;
        if (root && hasProjectPrefix(info.real, root)) {
          if (edited) addOutput(projectFiles, info, session.title || key);
        } else {
          entries.push({ info, edited, linked, source: session.title || key });
        }
      }
    }
    return { entries, hasLinkedFiles };
  }

  // 合并来源的关联也从主行管理，包括已归入项目目录、没有独立快捷入口的文件。
  function withFolders(row, { entries, hasLinkedFiles }, projectFiles) {
    return { ...row, hasLinkedFiles, outputFolders: sessionFolders(row, entries, projectFiles) };
  }

  function sessionFolders(row, entries, projectFiles) {
    const folders = new Map();
    const files = new Map();
    const standalone = !projectFiles && row.filesRootPath && !isTooBroadDir(row.filesRootPath)
      ? inspect(row.filesRootPath) : null;
    const link = dir => {
      if (!folders.has(dir)) folders.set(dir, { path: dir, outputs: [] });
      return folders.get(dir);
    };

    for (const { info } of entries) if (info.dir) link(info.real);
    // 关联一个目录后，对其中多个子目录的写入仍只需一个入口。
    const linkedDirs = [...folders.keys()].sort((a, b) => b.length - a.length);
    for (const { info, edited, linked, source } of entries) {
      if (info.dir) continue;
      if (edited && projectFiles?.has(info.id)) {
        addOutput(projectFiles, info, source);
        continue;
      }
      const parent = linkedDirs.find(folder => hasProjectPrefix(info.real, folder));
      // 项目内只让用户明确关联的文件或目录生成入口。合并和路径迁移只保留编辑来源。
      // 单个关联文件的父目录仅用于 Finder 定位，不能连带收录同级文件。
      if (projectFiles && !linked && !parent) continue;
      const dir = parent ||
        (edited && standalone?.dir && hasProjectPrefix(info.real, standalone.real)
          ? row.filesRootPath : path.dirname(info.real));
      if (!edited) { link(dir); continue; }
      const seen = files.has(info.id);
      const output = addOutput(files, info, source);
      if (!seen) link(dir).outputs.push(output);
    }
    return [...folders.values()];
  }

  const projects = (data.projects || []).map(project => {
    if (project.isVirtual) return project;
    const root = project.canOpenFolder && project.path ? inspect(project.path)?.real || project.path : "";
    const files = new Map();
    if (root) {
      for (const artifact of studioOutputs(project)) {
        const info = inspect(artifact.workspaceOutputPath);
        if (info && !info.dir && hasProjectPrefix(info.real, root)) addOutput(files, info, artifact.title || "Studio");
      }
    }
    // 先收齐主目录下的实体，再去重跨目录硬链接。会话排序不影响文件归属。
    const rows = project.sessions || [];
    const external = rows.map(s => collect(s, root, files));
    const sessions = rows.map((s, index) => withFolders(s, external[index], files));
    return { ...project, sessions, outputs: [...files.values()] };
  });
  const standaloneSessions = (data.standaloneSessions || []).map(s => withFolders(s, collect(s)));
  return { projects, standaloneSessions };
}

module.exports = { projectSessionGroups, sidebarFileView };
