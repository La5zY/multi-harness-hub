// Explorer、编辑器和侧栏共用一套本机项目边界。只登记目录，不移动文件或改变会话工作目录。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath } = require("../core/workspacePaths");
const { findGitRoot, verifiedWorktreeMain } = require("../core/gitWorkspace");
const { eligibleDirectory, physicalPath, hasProjectPrefix, matchesProjectDirectory, readDirectoryIdentity, readProjectTopology } = require("../core/projectFolderStore");
const { registerCustomProject } = require("../core/projectMemory");

function isTrustedLocalWorkspace(vscode) {
  return vscode.workspace.isTrusted && !vscode.env?.remoteName;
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
  if (!isTrustedLocalWorkspace(vscode) || uri?.scheme !== "file") {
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
    if (!isTrustedLocalWorkspace(vscode) || !identity || identity !== readDirectoryIdentity(folder) ||
        resolveResourceProject(uri.fsPath, home)?.folder !== folder) {
      return { ok: false, error: "The project changed. Select the file again." };
    }
  }
  return registerCustomProject({ projectPath: folder, baseHome: home });
}

// 返回已通过目录节点与卷身份核验的显式登记项目物理根目录列表（排除链接替换、同址重建与隐藏项目）
function listVerifiedRegisteredProjectRoots(home = HOME) {
  const { customProjects = {}, hiddenProjects = [] } = readProjectTopology(home);
  const hiddenSet = new Set((hiddenProjects || []).map((h) => String(h || "")));
  const roots = [];
  for (const [key, record] of Object.entries(customProjects)) {
    if (!record?.path || !record.diskIdentity) continue;
    if (hiddenSet.has(key) || hiddenSet.has("proj:path:" + key)) continue;
    try {
      const lstat = fs.lstatSync(record.path);
      if (!lstat.isDirectory() || lstat.isSymbolicLink()) continue;
      if (!matchesProjectDirectory(record, record.path)) continue;
      const regReal = physicalPath(record.path, home);
      if (!eligibleDirectory(regReal, home)) continue;
      if (!matchesProjectDirectory(record, regReal)) continue;
      roots.push(fs.realpathSync(record.path));
    } catch {
      continue;
    }
  }
  return roots;
}

// 核验目标目录是否属于已通过磁盘节点与卷身份校验的登记项目根或其真实子目录
function isVerifiedRegisteredProjectPath(folder, home = HOME) {
  if (!folder) return false;
  let targetReal;
  try {
    targetReal = fs.realpathSync(folder);
    if (!fs.statSync(targetReal).isDirectory() || !eligibleDirectory(targetReal, home)) return false;
  } catch {
    return false;
  }
  return listVerifiedRegisteredProjectRoots(home).some(
    (regReal) => targetReal === regReal || hasProjectPrefix(targetReal, regReal)
  );
}

module.exports = {
  isTrustedLocalWorkspace,
  resolveResourceProject,
  useResourceProject,
  listVerifiedRegisteredProjectRoots,
  isVerifiedRegisteredProjectPath,
};
