// 验证全局项目归属、跨窗口恢复和子任务过滤
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
const { CodexProvider } = require("../../src/providers/codexProvider");
const { assignSessionToProject, moveProjectIntoFolder, isStandaloneProjectContext, readProjectTopology, hideProjectInTopology } = require("../../src/core/projectMemory");

// 在临时主目录模拟中文产物文件夹，不依赖本机账号和模型配置。
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-projects-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const folder = path.join(home, "Documents", "Codex", "2026-12-10", "outputs", "立讯");
  fs.mkdirSync(folder, { recursive: true });
  return { home, folder };
}

// 加载真实侧栏控制器，用模拟的原生选目录对话框接入临时项目注册表。
function sidebar(registry, vscode, messages) {
  const load = Module._load;
  let AgentSessionsSidebarProvider;
  try {
    // 为宿主依赖提供当前用例的选择器。
    Module._load = function (id, ...args) {
      return id === "vscode" ? vscode : load.call(this, id, ...args);
    };
    ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  } finally { Module._load = load; }
  const view = Object.create(AgentSessionsSidebarProvider.prototype);
  view._registry = registry;
  // 将磁盘更新后的真实注册表状态传给视图。
  view.onExternalFsMutated = () => messages.push({ type: "state", ...registry.loadAll() });
  // 捕获前端用于定位新增项目的消息。
  view._view = { webview: { postMessage: (m) => messages.push(m) } };
  return view;
}

// 检查空库首项、混合选择失败反馈、二次登记、跨窗口和未参与的模型。
test("folder picker registers nested output globally and reports partial failure", async (t) => {
  const { home, folder } = fixture(t);
  const registry = new ProviderRegistry([], { baseHome: home });
  const messages = [];
  const errors = [];
  const vscode = { workspace: {
    isTrusted: true,
    // 返回侧栏默认配置。
    getConfiguration: () => ({
      // 使用调用方声明的默认值。
      get: (_, fallback) => fallback,
    }),
  }, window: {
    // 模拟用户同时选中真实项目和保留目录。
    showOpenDialog: async (options) => {
      assert.equal(options.canSelectFiles, false);
      assert.equal(options.canSelectMany, true);
      return [folder, path.join(home, "Documents", "Codex")].map((fsPath) => ({ scheme: "file", fsPath }));
    },
    // 记录每批选择中被拒绝的目录。
    showErrorMessage: (message) => errors.push(message),
    // 用例仅核对可持续观察的状态。
    setStatusBarMessage() {},
  } };
  const controller = sidebar(registry, vscode, messages);
  assert.equal(isStandaloneProjectContext(folder, home), true);
  await controller._handleMessage({ type: "addLocalFolderProject" });
  const project = messages[0].projects[0];
  assert.deepEqual([project.name, project.path, project.harnesses, project.sessions], ["立讯", folder, [], []]);
  assert.deepEqual(messages[1], { type: "projectAdded", projectId: project.id });
  assert.match(errors[0], /Cannot register/);
  assert.equal(isStandaloneProjectContext(folder, home), false);
  assert.equal(isStandaloneProjectContext(path.dirname(folder), home), true);
  assert.equal(isStandaloneProjectContext(path.join(home, ".multi-harness-hub", "Conversations"), home), true);

  const otherWindow = new ProviderRegistry([], { baseHome: home });
  await otherWindow.renameProject(null, { projectId: project.id, projectPath: folder, newName: "客户交付" });
  await registry.promoteIndependentProject(null, { projectPath: folder });
  assert.deepEqual(otherWindow.loadAll().projects.map((p) => p.name), ["客户交付"]);
  assert.equal(fs.existsSync(path.join(home, ".gemini")), false);
});

// 两个用例共用原生项目、项目根和线程表结构，读取均通过正式 Codex 提供器。
function seedCodexState(provider, seed) {
  fs.mkdirSync(path.dirname(provider._stateDb), { recursive: true });
  const db = new DatabaseSync(provider._stateDb);
  try {
    db.exec(`CREATE TABLE projects (id TEXT, name TEXT, metadata TEXT, position INT, updated_at_ms INT);
      CREATE TABLE project_roots(project_id TEXT, path TEXT, position INT);
      CREATE TABLE threads(id TEXT, name TEXT, title TEXT, first_user_message TEXT, preview TEXT, cwd TEXT,
      model TEXT, project_id TEXT, is_pinned INT, rollout_path TEXT, tokens_used INT, recency_at_ms INT,
      updated_at_ms INT, updated_at INT, archived INT, source TEXT);`);
    seed(db);
  } finally { db.close(); }
}

// 读取 Codex 的真实项目与分配表格式，保留未分配的聊天以及禁用模型后的全局项目。
test("native project and manual add share one catalog without claiming independent chats", async (t) => {
  const { home, folder } = fixture(t);
  const provider = new CodexProvider({ baseHome: home });
  fs.mkdirSync(path.dirname(provider._legacyDb), { recursive: true });
  // 旧日志在主库出现前可用，主库接管后不得把已删除的会话带回来。
  const legacy = new DatabaseSync(provider._legacyDb);
  try {
    legacy.exec("CREATE TABLE thread_timeline_ledger(thread_id, sequence, payload_json)");
    legacy.prepare("INSERT INTO thread_timeline_ledger VALUES ('obsolete', 1, ?)").run(JSON.stringify({ role: "user", text: "旧会话" }));
  } finally { legacy.close(); }
  assert.deepEqual(provider.readStorage({}).sessions.map(s => s.id), ["obsolete"]);
  seedCodexState(provider, db => {
    db.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").run("p", "模型项目");
    db.prepare("INSERT INTO project_roots VALUES (?, ?, 0)").run("p", folder);
    const insert = db.prepare("INSERT INTO threads (id,title,cwd,project_id,archived) VALUES (?,?,?,?,0)");
    insert.run("assigned", "工作", folder, "p");
    insert.run("outside", "独立", folder, null);
    // 内部线程排在最前，过滤必须在 LIMIT 前发生，无论 JSON 字段的顺序和空白如何。
    const child = db.prepare("INSERT INTO threads (id,cwd,source,recency_at_ms,archived) VALUES (?,?,?,999,0)");
    for (const [i, source] of ["subagent", '{"subagent":{}}', ' { "subagent": "review" }', '{"v":1,"subagent":null}'].entries()) {
      child.run("child-" + i, folder, source);
    }
  });
  const expected = ["assigned", "outside"];
  assert.deepEqual(provider.readStorage({ limit: 2 }).sessions.map(s => s.id).sort(), expected);
  assert.deepEqual(provider.listHandoffThreads(folder).map(s => s.id).sort(), expected);
  assert.equal(provider.findHandoffThread("child-1"), null);
  assert.equal(provider.findHistoryThread("child-3"), null);
  const registry = new ProviderRegistry([provider], { baseHome: home });
  const data = registry.loadAll();
  const real = data.projects.filter((p) => !p.isVirtual);
  assert.deepEqual(real.map((p) => [p.path, p.name, p.harnesses]), [[folder, "模型项目", ["codex"]]]);
  assert.deepEqual(real[0].sessions.map((s) => s.id), ["assigned"]);
  assert.deepEqual(data.standaloneSessions.map((s) => s.id), ["outside"]);
  const manual = await registry.promoteIndependentProject(null, { projectPath: folder });
  assert.equal(manual.projectId, real[0].id);
  const noProviders = new ProviderRegistry([], { baseHome: home });
  assert.deepEqual(noProviders.loadAll().projects.map((p) => p.name), ["模型项目"]);
  const native = new DatabaseSync(provider._stateDb);
  try { native.prepare("UPDATE projects SET name = ?").run("模型中改名"); }
  finally { native.close(); }
  registry.invalidateAll();
  assert.deepEqual(registry.loadAll().projects.filter((p) => !p.isVirtual).map((p) => p.name), ["模型中改名"]);
  assert.deepEqual(noProviders.loadAll().projects.map((p) => p.name), ["模型中改名"]);
  const moved = path.join(path.dirname(folder), "移动后");
  fs.renameSync(folder, moved);
  const refreshed = registry.loadAll();
  const movedProject = refreshed.projects.find((p) => !p.isVirtual);
  assert.equal(movedProject.path, moved);
  assert.equal(movedProject.sessions[0].projectPath, moved);
  assert.equal(refreshed.sessions.find((s) => s.id === "assigned").projectPath, moved);
  hideProjectInTopology({ projectId: movedProject.id, projectPath: moved, baseHome: home });
  assert.equal(registry.loadAll().projects.filter((p) => !p.isVirtual).length, 0);
  assert.deepEqual(readProjectTopology(home).customProjects, {});
});

// 模拟两个同名原生项目。拖入子项目后原生库仍保存旧路径，Hub 在重启后按目录身份恢复层级和文件关联。
test("Codex SQLite threads keep their nested project and single-file filters after restart without native writes", async t => {
  const baseHome = fs.realpathSync(fixture(t).home);
  const parent = path.join(baseHome, "Research");
  const source = path.join(baseHome, "Lab");
  const nested = path.join(parent, "Lab");
  const file = path.join("notes", "plan.md");
  fs.mkdirSync(parent);
  fs.mkdirSync(path.join(source, "notes"), { recursive: true });
  fs.writeFileSync(path.join(source, file), "linked");
  fs.writeFileSync(path.join(source, "notes", "other.md"), "unrelated");

  const provider = new CodexProvider({ baseHome });
  seedCodexState(provider, db => {
    const project = db.prepare("INSERT INTO projects (id, name) VALUES (?, ?)");
    const root = db.prepare("INSERT INTO project_roots VALUES (?, ?, 0)");
    const thread = db.prepare("INSERT INTO threads (id,title,cwd,project_id,archived) VALUES (?,?,?,?,0)");
    for (const [id, folder] of [["parent", parent], ["child", source]]) {
      project.run(id, "研究");
      root.run(id, folder);
      thread.run(id, id, folder, id);
    }
    thread.run("reassigned", "移动", parent, "parent");
    thread.run("outside", "独立", source, null);
  });
  const nativeBytes = fs.readFileSync(provider._stateDb);
  const registry = new ProviderRegistry([provider], { baseHome });
  assert.equal(registry.loadAll().projectCounts.all, 2);
  assert.ok(assignSessionToProject({ baseHome, harness: "codex", sessionId: "reassigned", projectPath: source }).ok);
  const { transferFileSystemEntries } = require("../../src/core/fileTreeSync");
  for (const id of ["child", "reassigned", "outside"]) {
    const linked = await transferFileSystemEntries(null, { baseHome, mode: "linkSessionOnly",
      targetSessionKey: "codex:" + id, sourcePaths: [path.join(source, file)] });
    assert.ok(linked.ok, linked.error);
  }
  const moved = await moveProjectIntoFolder({ baseHome, projectPath: source, targetProjectRoot: parent });
  assert.ok(moved.ok, moved.error);
  const topology = readProjectTopology(baseHome);
  assert.equal(Object.values(topology.customProjects).find(p => p.path === nested).parentProjectPath, parent);
  assert.equal(topology.sessionOverrides["codex:reassigned"].projectPath, nested);

  const { enrichHubDataWithGit } = require("../../src/core/gitWorkspace");
  const current = registry.loadAll();
  // 新进程独立读取原生库和 Hub 登记并生成文件树，避免误用本窗口缓存。
  const restarted = require("node:child_process").execFileSync(process.execPath, ["-e", `
    const { ProviderRegistry } = require(process.argv[1]);
    const { enrichHubDataWithGit } = require(process.argv[2]);
    const registry = new ProviderRegistry(null, { baseHome: process.argv[3] });
    const raw = registry.loadAll({ enabledHarnesses: ["codex"] });
    process.stdout.write(JSON.stringify([raw, enrichHubDataWithGit(raw)]));
  `, require.resolve("../../src/providers/harnessProviderRegistry"), require.resolve("../../src/core/gitWorkspace"), baseHome], {
    encoding: "utf8", env: { ...process.env, HOME: baseHome, USERPROFILE: baseHome },
  });
  for (const [raw, data] of [[current, enrichHubDataWithGit(current)], JSON.parse(restarted)]) {
    const owner = raw.projects.find(p => p.path === parent);
    const child = raw.projects.find(p => p.path === nested);
    assert.equal(raw.projectCounts.all, 2);
    assert.equal(child.parentProjectId, owner.id);
    assert.equal(child.parentProjectPath, owner.path);
    assert.deepEqual(owner.sessions.map(s => [s.id, s.projectId]), [["parent", owner.id]]);
    assert.deepEqual(child.sessions.map(s => s.id).sort(), ["child", "reassigned"]);
    for (const row of child.sessions) {
      const session = data.sessions.find(s => s.id === row.id);
      assert.deepEqual([row.projectId, session.projectId, session.projectPath], [child.id, child.id, nested]);
      assert.equal(raw.sessions.find(s => s.id === row.id).projectId, child.id);
      assert.deepEqual(session.files.map(f => f.path), [path.join(nested, file)]);
      assert.ok(session.files.every(f => f.linked));
    }
    const view = require("../../src/core/sessionGroupProjection").sidebarFileView(data);
    assert.ok(view.projects.find(p => p.id === child.id).sessions.every(s => !s.outputFolders.length));
    assert.deepEqual(view.standaloneSessions.map(s => [s.id, s.projectId, s.outputFolders]), [["outside", "", [{ path: fs.realpathSync.native(path.dirname(path.join(nested, file))), outputs: [] }]]]);
    assert.deepEqual(data.standaloneSessions[0].files.map(f => f.path), [path.join(nested, file)]);
  }
  assert.deepEqual(fs.readFileSync(provider._stateDb), nativeBytes);
});

// 模拟在监听范围外移动目录后再次选择，确保引用和自定义显示名一起迁移。
test("choosing a moved folder reconnects the same project outside observed parents", async (t) => {
  const { home, folder } = fixture(t);
  const registry = new ProviderRegistry([], { baseHome: home });
  await registry.promoteIndependentProject(null, { projectPath: folder, name: "交付", session: { harness: "codex", id: "work" } });
  // 目标在模拟用户目录以外，所有平台均须手动确认。用户目录内的自动重连另有测试。
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "hub-external-parent-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const dest = path.join(outside, "destination");
  fs.renameSync(folder, dest);
  assert.equal(registry.loadAll().projects.length, 0);
  const selected = await registry.promoteIndependentProject(null, { projectPath: dest });
  assert.equal(selected.ok, true);
  assert.deepEqual(registry.loadAll().projects.map((p) => [p.path, p.name]), [[dest, "交付"]]);
  assert.equal(readProjectTopology(home).sessionOverrides["codex:work"].projectPath, dest);
});

// 同名目录占用旧路径时只提示原项目，不能让替换目录接收会话或继承项目别名。
test("offline projects keep aliases without exposing replacement folders, sessions or hidden rows", async t => {
  const { home, folder } = fixture(t);
  const registry = new ProviderRegistry([], { baseHome: home });
  await registry.promoteIndependentProject(null, { projectPath: folder, name: "Original" });
  const { id } = registry.loadAll().projects[0];
  await registry.renameProject(null, { projectId: id, projectPath: folder, newName: "客户交付" });
  const parked = path.join(home, ".Trash", "original");
  fs.mkdirSync(path.dirname(parked));
  fs.renameSync(folder, parked);
  fs.mkdirSync(folder);
  const session = { id: "s", harness: "codex", belongsToRealProject: true, projectPath: folder };
  const native = { harness: "codex", rawId: "native", name: "Replacement", path: folder, sessions: [session] };
  const provider = { id: "codex", getSnapshot: () => ({ projects: [native], sessions: [session] }) };
  const reopened = new ProviderRegistry([provider], { baseHome: home });
  const snapshot = reopened.loadAll();
  assert.deepEqual(snapshot.unavailableProjects, [{ name: "客户交付", path: folder }]);
  assert.equal(snapshot.projectCounts.all, 0);
  assert.ok(snapshot.projects.every(p => p.isVirtual && !p.path));
  assert.deepEqual(snapshot.standaloneSessions.map(s => [s.id, s.projectId]), [["s", ""]]);
  assert.deepEqual(registry.loadAll().projects, []);
  hideProjectInTopology({ baseHome: home, projectId: id });
  assert.deepEqual(reopened.loadAll().unavailableProjects, []);
});

// 验证共享宽泛目录的两个原生项目仍按原生身份分别编辑。
test("editing a native project in a shared home container targets its exact ID", async (t) => {
  const { home } = fixture(t);
  const folder = path.join(home, "Documents");
  const recorded = [];
  // 记录各模型的改名调用，以检查不会切换到同目录下的其他原生项目。
  const providers = ["antigravity", "codex"].map((harness) => ({
    id: harness,
    // 返回各自显式创建的同路径原生项目。
    getSnapshot: () => ({ projects: [{ id: harness, rawId: harness, harness, name: harness, path: folder, sessions: [] }], sessions: [] }),
    // 记录真实被选择的底层模型。
    renameProject: async () => { recorded.push(harness); return { ok: true }; },
    // 测试数据每次从内存重建。
    invalidateCache() {},
  }));
  const registry = new ProviderRegistry(providers, { baseHome: home });
  const rows = registry.loadAll().projects;
  assert.equal(rows.length, 2);
  const selected = rows.find((p) => p.harness === "codex");
  const result = await registry.renameProject(null, { projectId: selected.id, projectPath: folder, newName: "新名称" });
  assert.equal(result.ok, true);
  assert.deepEqual(recorded, ["codex"]);
  assert.deepEqual(registry.loadAll().projects.filter((p) => p.harness === "antigravity").map((p) => p.name), ["antigravity"]);
});

// 复现跨窗口延迟回调，只有新会话的首次绑定可以自动写入。
test("delayed handoff and standalone adoption preserve the latest manual project assignment", t => {
  const { home, folder } = fixture(t);
  for (const harness of ["codex", "claude", "antigravity"]) {
    const bind = args => assignSessionToProject({ harness, sessionId: "test", baseHome: home, ...args });
    assert.equal(bind({ projectPath: folder, onlyIfUnassigned: true }).projectPath, folder);
    assert.equal(bind({ onlyIfUnassigned: true }).unchanged, true);
    assert.equal(bind({}).projectPath, "");
    const retry = bind({ projectPath: folder, projectName: "stale", onlyIfUnassigned: true });
    assert.equal(retry.unchanged, true);
    assert.equal(retry.projectPath, "");
    bind({ projectPath: folder, projectName: "Manual" });
    assert.equal(bind({ onlyIfUnassigned: true }).projectName, "Manual");
    assert.equal(readProjectTopology(home).sessionOverrides[harness + ":test"].projectPath, folder);
  }
});
