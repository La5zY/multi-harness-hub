// Explorer、编辑器和侧栏共用一套本机项目边界。只登记目录，不移动文件或改变会话工作目录。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath, isStandaloneScratchDir, isTooBroadDir } = require("../core/workspacePaths");
const { findGitRoot, verifiedWorktreeMain } = require("../core/gitWorkspace");
const { hasProjectPrefix, matchesProjectDirectory, readDirectoryIdentity, readProjectTopology } = require("../core/projectFolderStore");
const { registerCustomProject, rememberWorkspaceProjects } = require("../core/projectMemory");

function localWorkspace(vscode) {
  return vscode.workspace.isTrusted && !vscode.env?.remoteName;
}

// 路径别名不能绕过主目录、内部数据和独立会话目录的限制。
function eligibleDirectory(folder, home) {
  return path.isAbsolute(folder) && !isTooBroadDir(folder, home) &&
    !isStandaloneScratchDir(folder, home, { explicitProject: true }) &&
    !/(?:^|[\\/])(?:\.git|\.multi-harness-hub|\.codex|\.claude|\.gemini|\.vscode(?:-insiders)?|node_modules)(?:[\\/]|$)/i.test(folder);
}

// macOS 的 /var 和 /private/var 可能表示同一主目录，保留台账使用的主目录拼写。
function physicalPath(resource, home) {
  const real = fs.realpathSync(resource);
  const base = fs.realpathSync(home);
  return hasProjectPrefix(real, base) ? path.join(home, path.relative(base, real)) : real;
}

function localDirectory(folder, home) {
  if (!folder || !eligibleDirectory(folder, home)) return "";
  try {
    const real = physicalPath(folder, home);
    if (!eligibleDirectory(real, home) || !fs.statSync(real).isDirectory()) return "";
    const main = verifiedWorktreeMain(real);
    if (!main) return real;
    const linked = physicalPath(main, home);
    return eligibleDirectory(linked, home) ? linked : "";
  } catch { return ""; }
}

// 只响应宿主工作区根变化与信任授权。打开编辑器、切换标签和关闭文件夹都不重写项目关系。
function syncWorkspaceProjects(vscode, home = HOME) {
  if (!localWorkspace(vscode)) return false;
  const folders = new Set();
  for (const { uri } of vscode.workspace.workspaceFolders || []) {
    if (uri.scheme !== "file") continue;
    const folder = localDirectory(uri.fsPath, home);
    if (folder) folders.add(folder);
  }
  return rememberWorkspaceProjects([...folders], home);
}

// 文件先匹配最深的项目。用户点选目录时则允许在已登记的父目录内单独建项。
function resolveResourceProject(resource, home = HOME) {
  if (!resource || !path.isAbsolute(resource)) return null;
  let file, real;
  try {
    const stat = fs.statSync(resource);
    file = stat.isFile();
    if (!file && !stat.isDirectory()) return null;
    real = physicalPath(resource, home);
  } catch { return null; }
  const directory = file ? path.dirname(real) : real;
  const original = file ? path.dirname(resource) : normalizePath(resource);
  let best = null;
  for (const record of Object.values(readProjectTopology(home).customProjects)) {
    if (!record?.path) continue;
    const direct = hasProjectPrefix(directory, record.path);
    if (!direct && !hasProjectPrefix(original, record.path)) continue;
    let root;
    try { root = physicalPath(record.path, home); } catch { continue; }
    if (file ? !hasProjectPrefix(directory, root) : directory !== root) continue;
    if (!best || root.length > best.depth) best = { record, depth: root.length };
  }
  if (best) {
    const { record } = best;
    if (record.diskIdentity && !matchesProjectDirectory(record, record.path)) return null;
    return { folder: record.path, file };
  }
  const folder = localDirectory((file && findGitRoot(directory)) || directory, home);
  return folder ? { folder, file } : null;
}

// 单文件仅在用户明确选择后登记所在仓库或目录。确认后重新核验，避免对话框期间目录被替换。
async function useResourceProject(vscode, uri, home = HOME) {
  if (!localWorkspace(vscode) || uri?.scheme !== "file") {
    return { ok: false, error: "Select a local file or folder in a trusted window." };
  }
  const target = resolveResourceProject(uri.fsPath, home);
  if (!target) return { ok: false, error: "Cannot register this path. Choose a specific project folder outside system and session storage." };
  const { folder, file } = target;
  const key = process.platform === "darwin" || process.platform === "win32" ? folder.toLowerCase() : folder;
  const projectId = "proj:path:" + key;
  const { customProjects, hiddenProjects } = readProjectTopology(home);
  const current = customProjects[key];
  if (current && !hiddenProjects.includes(key) && !hiddenProjects.includes(projectId) &&
      matchesProjectDirectory(current, folder)) {
    return { ok: true, projectPath: folder, projectId, name: current.name };
  }
  if (file) {
    const identity = readDirectoryIdentity(folder);
    const choice = await vscode.window.showInformationMessage("Add this folder to Projects?", {
      modal: true, detail: folder,
    }, "Add Project");
    if (choice !== "Add Project") return { ok: false, cancelled: true };
    if (!localWorkspace(vscode) || !identity || identity !== readDirectoryIdentity(folder) ||
        resolveResourceProject(uri.fsPath, home)?.folder !== folder) {
      return { ok: false, error: "The project changed. Select the file again." };
    }
  }
  return registerCustomProject({ projectPath: folder, baseHome: home });
}

module.exports = { syncWorkspaceProjects, resolveResourceProject, useResourceProject };
