// 生成合并行和来源链接，分别计算组与项目的活动状态
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { hasProjectPrefix } = require("./projectFolderStore");
const { sessionFileOwners, finalizeSessionFileTree } = require("./fileTreeSync");

const keyOf = s => s.harness + ":" + s.id;

// 仅合并本轮已解析的关联，不再扫描磁盘目录。原生 files 仍供 Git 审查、解除关联和项目记忆使用。
function projectGroupFiles(target, sources, owners, identities) {
  const owner = owners.get(keyOf(target));
  const base = target.fileTree || {
    path: owner?.path || target.filesRootPath || "", isProjectRoot: Boolean(owner?.path),
    isDir: true, dirs: [], files: target.files || [],
  };
  const entries = new Map();
  const folders = new Map();
  const targetLinks = (target.files || []).filter(f => f?.isDir && f.path);

  // 按本次磁盘身份去重，保留目标拼写，不把区分大小写卷上的两个不同文件折叠为一个。
  function diskKey(file) {
    if (typeof file?.path !== "string" || !path.isAbsolute(file.path)) return "";
    if (!identities.has(file.path)) {
      let id = "";
      try {
        const stat = fs.statSync(file.path, { bigint: true });
        if (file.isDir ? stat.isDirectory() : stat.isFile()) {
          id = stat.ino ? stat.dev + ":" + stat.ino : fs.realpathSync.native(file.path);
        }
      } catch { /* 刷新期间已删除或暂时离线。 */ }
      identities.set(file.path, id);
    }
    return identities.get(file.path);
  }

  // 以目标的原始路径和编辑状态为准。独立目录里顺带显示的邻居不代表会话曾经使用它。
  function addTargetFile(node, file) {
    if (file.isDir || (file.kind === "disk" && !file.linked)) return;
    const id = diskKey(file);
    if (!id || entries.has(id)) return;
    const copy = { ...file, name: path.basename(file.path) };
    entries.set(id, copy);
    node.files.push(copy);
  }

  // 只保留实际使用的分支和显式挂载的空目录，避免同一来源目录又以空壳出现在目标下。
  function copyTree(original) {
    const node = { ...original, files: [], dirs: [] };
    for (const file of original.files || []) addTargetFile(node, file);
    node.dirs = (original.dirs || []).map(copyTree).filter(Boolean);
    if (original !== base && !node.files.length && !node.dirs.length &&
        !targetLinks.some(link => node.path && hasProjectPrefix(node.path, link.path))) return null;
    if (node.path) folders.set(node.path, node);
    return node;
  }
  const root = copyTree(base);
  // 独立工作目录的镜像可能省略目录外的已知文件。
  if (target.fileTree && !root.isProjectRoot) {
    for (const file of target.files || []) addTargetFile(root, file);
  }
  const branches = new Map();

  // 同项目沿原目录汇入。其他项目只挂虚拟入口，即使它在目标目录下也不能移动到目标项目。
  function parentFor(file, source, project, links) {
    const dir = file.isDir ? file.path : path.dirname(file.path);
    const inside = project?.path && hasProjectPrefix(dir, project.path);
    // 迁移成功后来源仍属于旧对话，但文件已经位于目标的真实目录中。
    const shared = owner && root.isProjectRoot && hasProjectPrefix(dir, owner.path) && (!inside || owner === project);
    let parent = root;
    if (!shared) {
      const key = project?.id || keyOf(source);
      if (!branches.has(key)) {
        const branch = {
          name: path.basename(project?.path || source.filesRootPath || dir) || source.title, path: "",
          isDir: true, relKey: "inherited:" + key, isExternalGroup: true, inherited: true, dirs: [], files: [],
        };
        branches.set(key, branch);
        root.dirs.push(branch);
      }
      parent = branches.get(key);
    }
    // 外部目录以用户挂载的最外层文件夹为界，独立会话沿用自己的工作目录。
    const link = !inside && links.find(folder => hasProjectPrefix(dir, folder.path));
    const workspace = source.fileTree?.path || source.filesRootPath;
    const baseDir = shared ? owner.path : inside ? project.path : link ? path.dirname(link.path) :
      workspace && hasProjectPrefix(dir, workspace) ? workspace : path.dirname(dir);
    const relative = dir.slice(baseDir.length).split(path.sep).filter(Boolean);
    let current = baseDir;
    for (const name of relative) {
      current = path.join(current, name);
      let child = parent.dirs.find(d => d.path === current);
      if (!child) {
        child = { name, path: current, isDir: true, inherited: true, dirs: [], files: [] };
        parent.dirs.push(child);
      }
      parent = child;
    }
    return parent;
  }

  for (const source of sources) {
    const project = owners.get(keyOf(source));
    const sessionKey = keyOf(source);
    const links = (source.files || []).filter(f => f?.isDir && diskKey(f)).sort((a, b) => a.path.length - b.path.length);
    const parents = new Map();
    if (source.fileTree?.truncated) root.truncated = true;
    for (const file of source.files || []) {
      const id = diskKey(file);
      if (!id) continue;
      const dir = file.isDir ? file.path : path.dirname(file.path);
      let visible = entries.get(id) || (file.isDir && folders.get(dir));
      if (!visible) {
        if (!parents.has(dir)) parents.set(dir, parentFor(file, source, project, links));
        const parent = parents.get(dir);
        if (file.isDir) visible = parent;
        else {
          visible = { ...file, name: path.basename(file.path), inherited: true };
          parent.files.push(visible);
        }
        entries.set(id, visible);
      }
      const references = visible.inheritedFrom ||= [];
      if (!references.some(ref => ref.sessionKey === sessionKey)) {
        references.push({ sessionKey, title: source.title || "", projectName: project?.name || "",
          projectPath: project?.path || "", kind: file.kind || "" });
      }
      // 跨项目目录在树中可分开显示，实际磁盘上却可能嵌套，须同步保护目标的上层目录。
      for (let current = dir; current !== path.dirname(current); current = path.dirname(current)) {
        if (folders.has(current)) { folders.get(current).containsInherited = true; break; }
      }
    }
  }

  return finalizeSessionFileTree(root);
}

// 只有目标可见时才收起来源，离线、归档或超出列表上限的目标不会吞掉其余会话。
function projectSessionGroups(data, groups, selectedKey = "") {
  if (!groups.length) return { data, activeSessionKey: selectedKey };
  const owners = sessionFileOwners(data.projects);
  const identities = new Map();
  const byKey = new Map(data.sessions.map(s => [keyOf(s), s]));
  const hidden = new Map();
  const replacements = new Map();
  for (const group of groups) {
    const target = byKey.get(group.targetKey);
    if (!target) continue;
    const states = new Set([target.activityState]);
    const sources = [];
    for (const key of group.sourceKeys) {
      const source = byKey.get(key);
      if (source) {
        sources.push(source);
        hidden.set(key, group.targetKey);
        states.add(source.activityState);
      }
    }
    const activityState = ["running", "needs_you", "unread"].find(s => states.has(s)) || target.activityState;
    const merged = { ...target, activityState, mergedSourceKeys: group.sourceKeys };
    if (sources.some(s => s.files?.length)) merged.fileTree = projectGroupFiles(target, sources, owners, identities);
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

module.exports = { projectSessionGroups };
