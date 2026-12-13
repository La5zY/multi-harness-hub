// 只读索引当前可信工作区内的 Git 精确改名。多个会话共用一次查询，检出其他分支即失效。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, isStrictSubpath, isTooBroadDir } = require("../core/workspacePaths");
const { hasProjectPrefix, readProjectTopology } = require("../core/projectFolderStore");
const { execFileAsync } = require("../core/cliProcesses");
const { findGitRoot, resolveGitBinary } = require("../core/gitWorkspace");
const { setGitFileRenames } = require("../core/fileTreeSync");
const { isTrustedLocalWorkspace } = require("./workspaceProjects");

// 逐条读取 NUL 分隔的原始变更，允许路径包含空格、换行和非英文字符。拒绝删除重建、
// 复制、同批次同内容的多个候选和多分支冲突。合并提交不参与推断，保留其各父分支的改名记录。
function exactRenames(raw) {
  const fields = raw.split("\0");
  const edges = new Map(),
    created = new Set(),
    conflicts = new Set(),
    blobs = new Map();
  for (let i = 0; i < fields.length; ) {
    const row = fields[i++];
    if (!row) {
      blobs.clear();
      continue;
    }
    const [mode, newMode, before, after, status] = row.trim().split(" ");
    const file = fields[i++];
    if (!file || !status) return new Map();
    const renamed = status === "R100";
    const target = renamed ? fields[i++] : file;
    if (!target) return new Map();
    if (status === "A" || renamed) {
      if (created.has(target)) conflicts.add(target);
      created.add(target);
    }
    if (status === "D" || status === "T") conflicts.add(file);
    const blob = status === "D" ? before : after;
    if (blobs.has(blob)) {
      conflicts.add(blobs.get(blob));
      conflicts.add(file);
    }
    blobs.set(blob, file);
    if (!renamed) continue;
    if (before !== after || !/^:100(644|755)$/.test(mode) || !/^100(644|755)$/.test(newMode) || edges.has(file)) {
      conflicts.add(file);
    }
    edges.set(file, target);
  }
  const result = new Map();
  for (const from of edges.keys()) {
    if (result.has(from) || conflicts.has(from)) continue;
    let to = from;
    const seen = new Set();
    while (edges.has(to) && !conflicts.has(to) && !seen.has(to)) {
      if (result.has(to)) {
        to = result.get(to);
        break;
      }
      seen.add(to);
      to = edges.get(to);
    }
    const invalid = conflicts.has(to) || seen.has(to);
    for (const file of seen) {
      if (invalid) conflicts.add(file);
      else result.set(file, to);
    }
  }
  return result;
}

// 只有 HEAD 仍跟踪目标、不再跟踪来源且两端属于同一项目时才建立索引。绝不按文件名相似度猜测。
async function loadRenames(root, projects, signal) {
  const git = resolveGitBinary();
  if (!git) return new Map();
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[name];
  const run = (args) => execFileAsync(git, ["-C", root, ...args], 3500, { signal, env });
  const log = await run([
    "log",
    "--no-merges",
    "--no-show-signature",
    "-n",
    "4096",
    "--format=%x00",
    "--raw",
    "--no-abbrev",
    "-z",
    "--find-renames=100%",
    "--no-rename-empty",
    "--diff-filter=RADT",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
  ]);
  if (!log.ok || signal.aborted) return new Map();
  const candidates = exactRenames(log.stdout);
  if (!candidates.size) return new Map();
  const tree = await run(["ls-tree", "--name-only", "-rz", "HEAD"]);
  if (!tree.ok || signal.aborted) return new Map();
  const tracked = new Set(tree.stdout.split("\0"));
  const real = fs.realpathSync.native(root);
  const result = new Map();
  const owner = (file) => projects.find((p) => hasProjectPrefix(file, p));
  const safe = (name) =>
    !name.includes("\uFFFD") && !name.split(/[\\/]/).some((p) => !p || p === ".." || p.startsWith(".") || p === "node_modules");
  for (const [from, to] of candidates) {
    if (tracked.has(from) || !tracked.has(to) || !safe(from) || !safe(to)) continue;
    const oldPath = path.join(root, from),
      newPath = path.join(root, to);
    if (!isStrictSubpath(root, oldPath) || !isStrictSubpath(root, newPath) || owner(oldPath) !== owner(newPath)) continue;
    if (findGitRoot(newPath) === root) result.set(oldPath, { to: newPath, real: path.join(real, to) });
  }
  return result;
}

// 切换分支、工作区和关闭窗口时撤销旧索引。串行查询，取消过期结果，不为每条会话启动 Git。
function trackGitFileRenames(vscode, changed, home = HOME) {
  const subscriptions = [];
  let controller,
    disposed = false,
    timer,
    running = Promise.resolve();
  const publish = (index) => {
    if (setGitFileRenames(home, index)) changed();
  };
  async function scan(signal) {
    if (signal.aborted || !isTrustedLocalWorkspace(vscode)) return;
    const projects = Object.values(readProjectTopology(home).customProjects)
      .map((p) => p.path)
      .sort((a, b) => b.length - a.length);
    const result = new Map();
    for (const folder of vscode.workspace.workspaceFolders || []) {
      const root = folder.uri?.fsPath;
      if (
        folder.uri?.scheme !== "file" ||
        !root ||
        isTooBroadDir(root, home) ||
        !fs.existsSync(path.join(root, ".git")) ||
        findGitRoot(root) !== root
      )
        continue;
      const files = await loadRenames(root, projects, signal);
      if (signal.aborted || !isTrustedLocalWorkspace(vscode)) return;
      for (const [from, to] of files) result.set(from, to);
    }
    publish(result);
  }
  function refresh() {
    if (disposed) return;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    publish(new Map());
    running = running.then(() => scan(signal)).catch(() => {}); // 缺少 Git 或仓库离线时保留原生历史。
    return running;
  }
  function schedule() {
    controller?.abort();
    clearTimeout(timer);
    timer = setTimeout(refresh, 180);
  }
  const watcher = vscode.workspace.createFileSystemWatcher?.("**/.git/{HEAD,refs/heads/**,packed-refs}");
  if (watcher)
    subscriptions.push(watcher, watcher.onDidCreate(schedule), watcher.onDidChange(schedule), watcher.onDidDelete(schedule));
  subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(refresh));
  return {
    ready: refresh(),
    refresh,
    dispose() {
      disposed = true;
      controller?.abort();
      clearTimeout(timer);
      for (const entry of subscriptions) entry.dispose();
      setGitFileRenames(home);
    },
  };
}

module.exports = { trackGitFileRenames };
