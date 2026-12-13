// 在浏览器中验证项目树、文件拖动与会话合并
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");

const origin = "http://sidebar.test";
const root = path.resolve(__dirname, "../..");

// 用模拟的宿主 URI 适配器渲染生产侧栏模板。
function sidebarHtml() {
  const load = Module._load;
  let buildAgentSessionsSidebarHtml;
  try {
    // 仅替换模板所需的 VS Code 模块，其余依赖使用原始加载器。
    Module._load = function (name, ...args) {
      if (name === "vscode") return { Uri: { joinPath: path.posix.join } };
      return load.call(this, name, ...args);
    };
    ({ buildAgentSessionsSidebarHtml } = require("../../src/ui/agentSessionsSidebarTemplate"));
  } finally {
    Module._load = load;
  }
  // 将扩展资源路径转换为浏览器测试源的地址。
  const webview = { cspSource: origin, asWebviewUri: (file) => origin + file };
  return buildAgentSessionsSidebarHtml(webview, "/", new ProviderRegistry().getCatalog());
}

// 唯一项目失联时仍显示名称和旧路径，但不能打开、删除或接收拖放。
async function checkOfflineProject(page, send) {
  const project = { name: "Saved <project>", path: "/old/projects/folder" };
  const online = { ...project, id: "original", canOpenFolder: true, sessions: [] };
  await send({ type: "state", initialLoad: true, projects: [online], sessions: [] });
  await page.locator(".project-header").click({ button: "right" });
  assert.equal(await page.locator(".ctx-menu.open").count(), 1);
  await send({ type: "state", projects: [], sessions: [], unavailableProjects: [project] });
  assert.equal(await page.locator(".ctx-menu.open").count(), 0);
  const row = page.locator(".unavailable-project");
  assert.equal(await row.locator(".proj-name").textContent(), project.name);
  assert.equal(await row.locator(".proj-count").textContent(), "Offline");
  assert.ok((await row.getAttribute("title")).includes(project.path));
  assert.equal(await page.locator(".project-header, .project-group, .setup-cta").count(), 0);
  assert.equal(await row.locator("button:not(.offline-remove), a, [draggable=true], [data-project-id]").count(), 0);
  assert.equal(await page.getByText("No matching projects", { exact: true }).count(), 0);
  const previous = await page.evaluate(() => window.sent.length);
  await row.click();
  await row.click({ button: "right" });
  await page.keyboard.press("Delete");
  await row.evaluate(el => {
    if (el.draggable || el.tabIndex >= 0) throw Error("Interactive offline project");
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/uri-list", "file:///other/project");
    for (const type of ["dragenter", "dragover", "drop"]) {
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  });
  assert.deepEqual(await page.evaluate(start => window.sent.slice(start), previous), []);
  await send({ type: "state", projects: [online], sessions: [] });
  assert.equal(await row.count(), 0);
  await page.locator(".project-header").press("F2");
  await page.locator(".rename-input").fill("Stale edit");
  await send({ type: "state", projects: [], sessions: [], unavailableProjects: [project] });
  assert.equal(await page.locator(".rename-input").count(), 0);
  assert.equal(await row.count(), 1);
  assert.deepEqual(await page.evaluate(start => window.sent.slice(start), previous), []);
  await row.getByRole("button", { name: "Remove offline project from list…" }).click();
  assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { type: "forgetOfflineProject", projectPath: project.path });
  await page.mouse.move(0, 0);
}

// 在真实 CSS 动画和悬停状态下核对运行灯，避免选中、Git 改动或过期的 DOM 状态冒充工作中。
async function checkActivity(page, send) {
  await page.locator('button[data-filter="all"]').click();
  const session = { id: "s", title: "Face to Normal user app", harness: "codex", belongsToRealProject: true };
  const empty = { id: "empty", name: "Multi Harness Extension", path: "/projects/empty", canOpenFolder: true,
    harness: "antigravity", harnesses: ["antigravity"], sessions: [], git: { branch: "main", dirtyCount: 6 } };
  const working = { id: "working", name: "Code Harness", path: "/projects/code", canOpenFolder: true, harness: "codex",
    git: { branch: "feature", dirtyCount: 0, isWorktree: true } };
  // 将同一条已选会话从运行推进到空闲，并保留其当前选择。
  const push = async (activityState, initialLoad = false) => {
    const row = { ...session, activityState };
    await send({ type: "state", initialLoad, activeSessionKey: "codex:s", manualSelection: { sessionKey: "codex:s" },
      projects: [empty, { ...working, sessions: [row] }], sessions: [row], standaloneSessions: [] });
  };
  const row = page.locator('.session-item[data-session-key="codex:s"]');
  const header = (id) => page.locator(`[data-project-id="${id}"] > .project-header`);
  // 用浏览器的动画时间线检查呼吸灯确实在播放。
  const breathing = (el) => el.getAnimations({ subtree: true }).some(a =>
    a.animationName === "hub-breathe" && a.playState === "running");
  await push("running", true);
  await row.waitFor();
  assert.equal(await row.evaluate(breathing), true);
  assert.equal(await header("working").evaluate(breathing), true);
  assert.equal(await header("empty").evaluate(breathing), false);
  // 同时核对亮、暗两个关键帧，避免有动画名却没有明暗变化。
  const dot = row.locator(".status-dot");
  const pulse = await dot.evaluate(el => {
    const animation = el.getAnimations().find(a => a.animationName === "hub-breathe");
    const { duration, delay } = animation.effect.getTiming();
    animation.pause();
    animation.currentTime = delay + duration;
    const bright = Number(getComputedStyle(el).opacity);
    animation.currentTime = delay + duration * 1.5;
    const dim = Number(getComputedStyle(el).opacity);
    animation.play();
    return bright - dim;
  });
  assert.ok(pulse > 0.45);
  // 改名只冻结输入框和列表顺序，灯仍跟随会话启停。
  for (const owner of [row, header("working"), header("empty")]) {
    await owner.press("F2");
    const input = page.locator(".rename-input");
    await input.fill("draft");
    assert.equal(await row.evaluate(breathing), true);
    assert.equal(await header("working").evaluate(breathing), true);
    await push("");
    assert.equal(await dot.count(), 0);
    assert.equal(await header("working").evaluate(breathing), false);
    await push("running");
    assert.equal(await dot.evaluate(breathing), true);
    assert.equal(await header("working").evaluate(breathing), true);
    assert.equal(await header("empty").evaluate(breathing), false);
    assert.equal(await input.inputValue(), "draft");
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    await input.press("Escape");
  }
  await row.hover();
  await push("");
  assert.equal(await row.evaluate(breathing), false);
  assert.equal(await header("working").evaluate(breathing), false);
  await push("running");
  assert.equal(await row.evaluate(breathing), true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await row.evaluate(breathing), false);
  assert.equal(await row.getByTitle("Running", { exact: true }).isVisible(), true);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"));
  assert.equal(await dot.evaluate(breathing), false);
  assert.equal(await dot.isVisible(), true);
  await page.evaluate(() => document.body.classList.remove("vscode-reduce-motion"));
  assert.equal(await dot.evaluate(breathing), true);
  await push("needs_you");
  assert.equal(await row.evaluate(breathing), false);
  assert.equal(await row.getByTitle("Needs input").isVisible(), true);
  assert.equal(await dot.evaluate(el => getComputedStyle(el).boxShadow), "none");
  assert.equal(await header("working").evaluate(breathing), false);
  await push("unread");
  assert.equal(await row.getByTitle("Unread reply").isVisible(), true);
  assert.equal(await row.evaluate(breathing), false);
  assert.equal(await dot.evaluate(el => getComputedStyle(el).boxShadow), "none");
  assert.equal(await dot.evaluate(el => getComputedStyle(el).borderStyle), "solid");
  await push("running");
  assert.equal(await dot.evaluate(breathing), true);
  await push("");
  assert.equal(await dot.count(), 0);
  // 按真实合并规则投影四条原生会话。来源开始工作时接管灯，结束后恢复未读标记。
  const { projectSessionGroups } = require("../../src/core/sessionGroupProjection");
  const group = { targetKey: "codex:s", sourceKeys: ["codex:b", "antigravity:c", "claude:d"] };
  const merged = async (codex, agy) => {
    const sessions = [session, { harness: "codex", id: "b", title: "Review", activityState: codex },
      { harness: "antigravity", id: "c", title: "Research", activityState: agy },
      { harness: "claude", id: "d", title: "Draft", activityState: "unread" }];
    const { data } = projectSessionGroups({ sessions, projects: [{ ...working, sessions }] }, [group]);
    await send({ type: "state", ...data, manualSelection: { sessionKey: "codex:s" } });
  };
  await page.mouse.move(0, 0);
  await merged("running", "running");
  await row.hover();
  assert.equal(await dot.evaluate(breathing), true);
  assert.match(await dot.getAttribute("title"), /^Running\nCodex · Review\nAntigravity · Research$/);
  await merged("", "running");
  assert.equal(await dot.evaluate(breathing), true);
  assert.match(await dot.getAttribute("title"), /^Running\nAntigravity · Research$/);
  await merged("", "");
  assert.equal(await dot.evaluate(breathing), false);
  assert.match(await dot.getAttribute("title"), /^Unread reply\n.* · Draft$/);
  assert.equal(await header("working").evaluate(breathing), false);
  await page.mouse.move(0, 0);
}

async function checkSessionFocus(page, send) {
  const sessions = ["A", "B", "C"].map(id => ({ harness: "codex", id, title: "Focus " + id,
    activityState: id === "C" ? "" : "running" }));
  const snapshot = { type: "state", activeHarness: "codex", projects: [], sessions, standaloneSessions: sessions,
    activityCounts: { running: 2, needsYou: 0, unread: 0, total: 2 } };
  const selection = page.locator(".session-item.active .session-title");
  const lights = page.locator(".session-item:has(.status-dot.running) .session-title");
  await send({ ...snapshot, manualSelection: { sessionKey: "" }, initialLoad: true });
  assert.equal(await selection.count(), 0);
  let previousSequence = 0;
  for (const id of ["A", "B", "C"]) {
    const row = page.locator(".session-item").filter({ hasText: "Focus " + id });
    await row.click();
    await page.mouse.move(0, 0);
    const seq = await page.evaluate(() => window.sent.filter(m => m.type === "openSession").at(-1).clickSequence);
    const chosen = { ...snapshot, manualSelection: { sessionKey: "codex:" + id }, clickSequence: seq };
    await send(chosen);
    await send({ ...snapshot, activeSessionKey: "codex:B", clickSequence: seq });
    await send({ ...snapshot, manualSelection: { sessionKey: "" }, clickSequence: previousSequence });
    await send({ type: "selectSession", harness: "codex", sessionId: "A", fromSideChat: true, clickSequence: seq });
    await send({ ...chosen, activeSessionKey: "", activeHarness: "claude" });
    assert.deepEqual(await selection.allTextContents(), ["Focus " + id]);
    assert.deepEqual((await lights.allTextContents()).sort(), ["Focus A", "Focus B"]);
    assert.deepEqual(await page.locator(".status-dot.running").evaluateAll(dots =>
      dots.map(el => getComputedStyle(el).animationName)), ["hub-breathe", "hub-breathe"]);
    previousSequence = seq;
  }
}

// 单击项目根只展开本项目的磁盘树。即使另一个项目已经订阅该路径，也不能误开 Finder。
async function browseInHub(page, group, open = true, keyboard = false) {
  const toggle = group.locator(":scope > .project-body > .files-box > .project-files-bar > .project-files-toggle");
  assert.equal(await toggle.getAttribute("aria-expanded"), String(!open));
  const offset = await page.evaluate(() => window.sent.length);
  if (keyboard) await toggle.press("Enter");
  else await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), String(open));
  const actions = await page.evaluate(i => window.sent.slice(i).map(m => m.type), offset);
  assert.ok(actions.every(type => type === (open ? "listFiles" : "collapseDir")), actions.join(", "));
}

// 文件夹快捷方式不触发所在会话的点击操作，也不影响当前项目展开状态。
async function opensFolder(page, button, folderPath, keyboard = false) {
  const sessionKey = await button.evaluate(el => el.closest(".session-item").dataset.sessionKey);
  const offset = await page.evaluate(() => window.sent.length);
  if (keyboard) await button.press("Enter");
  else await button.click();
  assert.deepEqual(await page.evaluate(start => window.sent.slice(start), offset), [{ type: "openOutputFolder", sessionKey, folderPath }]);
}

// 项目会话只显示显式关联，独立会话保留产出入口。使用真实目录及合并投影验证三种助手。
async function checkOutputFolders(page, send) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-sidebar-files-")));
  try {
    const root = path.join(home, "Research Hub");
    const other = path.join(home, "another", "Research Hub");
    const makeFile = (dir, name, kind = "edited") => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      fs.writeFileSync(file, name);
      return { name, path: file, kind };
    };
    const src = path.join(root, "src");
    const edits = ["first.js", "second.js", "third.js", "fourth.js", "fifth.js"]
      .map((name, i) => makeFile(i ? src : root, name));
    const projectSession = { id: "files", harness: "antigravity", title: "Organize", projectPath: root,
      belongsToRealProject: true, files: [...edits, makeFile(other, "unrelated.md", "read")], filesRootPath: root };
    const ref = path.join(home, "文献 #1");
    const archive = path.join(home, "外部成果");
    fs.mkdirSync(ref);
    const shared = { ...projectSession, id: "code", harness: "codex", title: "Second pass",
      files: [edits[1], { ...makeFile(archive, "design.md"), linked: true }, makeFile(archive, "tasks.md")] };
    // 合并前曾编辑过其他项目的设置和系统配置。这些路径不应变成主会话的引用。
    const previous = { ...projectSession, id: "prior", title: "Setup",
      files: [makeFile(path.join(other, "Study Plan", ".vscode"), "settings.json"),
        makeFile(path.join(home, "Library", "LaunchAgents"), "service.plist")] };
    const peer = { ...projectSession, id: "peer", harness: "claude", title: "Review",
      files: [{ ...edits[0], linked: true, kind: "linked" }, makeFile(root, "readme.md", "read"),
        { path: ref, name: path.basename(ref), isDir: true, linked: true, kind: "linked" }] };
    const project = { id: "tree", path: root, name: "Alias", canOpenFolder: true, sessions: [projectSession, shared, peer, previous] };
    const loose = { id: "draft", title: "Standalone notes", harness: "codex", filesRootPath: other,
      files: [makeFile(other, "draft.md"), makeFile(path.join(other, "notes"), "extra.md")] };
    const sessions = [...project.sessions, loose];
    const { projectSessionGroups, sidebarFileView } = require("../../src/core/sessionGroupProjection");
    const native = require("../../src/core/gitWorkspace").enrichHubDataWithGit({
      projects: [project], sessions, standaloneSessions: [loose],
    });
    const { data: snapshot } = projectSessionGroups(native, [
      { targetKey: "codex:code", sourceKeys: ["antigravity:prior"] },
    ]);
    // 文件入口合并后，Git 审查仍需拿到全部编辑路径。
    const organize = snapshot.sessions.find(s => s.id === projectSession.id);
    organize.gitRepoRoot = root;
    for (const file of organize.files) if (file.kind === "edited") file.gitRepoRoot = root;
    const state = { type: "state", ...snapshot, ...sidebarFileView(snapshot, native.sessions), initialLoad: true,
      manualSelection: { sessionKey: "antigravity:files" } };
    await send(state);
    await send({ type: "projectAdded", projectId: project.id });
    const body = page.locator('[data-project-id="tree"]');
    const row = key => page.locator('[data-session-key="' + key + '"]').first();
    const button = body.locator(".project-files-toggle");
    const shortcut = key => row(key).locator(".session-meta .session-output-folder");
    const solo = shortcut("codex:draft");
    const linked = shortcut("claude:peer");
    const edited = shortcut("codex:code");
    const checkSelection = async () => {
      assert.deepEqual(await page.locator(".session-item.active .session-title").allTextContents(), [projectSession.title]);
    };
    const checkCompact = async () => {
      assert.equal(await button.count(), 1);
      assert.equal(await button.getAttribute("aria-expanded"), "false");
      assert.equal(await body.locator(".session-output-folder").count(), 2);
      assert.equal(await shortcut("antigravity:files").count(), 0);
      assert.equal(await linked.locator(".files-caption").textContent(), path.basename(ref));
      assert.equal(await edited.locator(".files-caption").textContent(), path.basename(archive));
      assert.equal(await body.locator(".files-box .session-output-folder, .session-folder-more").count(), 0);
      assert.deepEqual(await body.locator(".files-box .files-caption").allTextContents(), [path.basename(root)]);
      assert.equal(await page.locator(".session-files-toggle, .session-files-box, .tree-row, .session-file-filter").count(), 0);
      assert.doesNotMatch(await body.innerText(), /Filtered ·|All files|Files ·/);
      assert.equal(await page.evaluate(dir => window.sent.some(m => m.type === "listFiles" && m.dirPath === dir), root), false);
    };
    await checkCompact();
    assert.equal(await row("antigravity:prior").count(), 0);
    assert.equal(await row("codex:code").locator(".session-memory").textContent(), "Memory · 2");
    const editedHint = await edited.getAttribute("title");
    assert.match(editedHint, /design\.md/);
    assert.doesNotMatch(editedHint, /tasks\.md|settings\.json|service\.plist/);
    // 取消唯一的文件关联后，即使本会话和合并来源仍有项目外的编辑，也不显示目录或 +N。
    const unlinked = native.sessions.map(s => s.id === shared.id
      ? { ...s, files: s.files.map(file => ({ ...file, linked: false })) } : s);
    await send({ ...state, ...sidebarFileView(snapshot, unlinked), initialLoad: false });
    assert.equal(await row("codex:code").locator(".session-folder-links").count(), 0);
    assert.equal(await linked.count(), 1);
    const missing = sidebarFileView(snapshot, unlinked);
    missing.projects[0].sessions.find(s => s.id === shared.id).hasMissingLinks = true;
    await send({ ...state, ...missing, initialLoad: false });
    await row("codex:code").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Manage Links · Missing File or Folder…" }).click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), {
      type: "detachSessionFile", sessionKey: "codex:code", chooseLinked: true,
    });
    const sourceLinks = unlinked.map(s => s.id === previous.id
      ? { ...s, files: [...s.files, { path: archive, isDir: true, kind: "linked" }] } : s);
    await send({ ...state, ...sidebarFileView(snapshot, sourceLinks), initialLoad: false });
    await row("codex:code").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unlink File or Folder from Session…" }).click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), {
      type: "detachSessionFile", sessionKey: "codex:code", chooseLinked: true,
    });
    await send({ ...state, initialLoad: false });
    await checkCompact();
    assert.equal(await button.locator(".files-caption").textContent(), path.basename(root));
    assert.equal(await button.locator(".tree-icon.dir svg").count(), 1);
    assert.equal(await button.locator(".chevron").count(), 1);
    assert.equal(await button.locator(".folder-shortcut").count(), 0);
    const hint = await button.getAttribute("title");
    for (const text of [root, ...edits.map(f => f.name), projectSession.title, shared.title]) {
      assert.ok(hint.includes(text), "Missing project output detail " + text);
    }
    assert.equal(hint.split("second.js").length, 2, "one shared output appears once");
    assert.doesNotMatch(hint, /readme\.md|design\.md|tasks\.md|文献 #1|unrelated\.md/);
    assert.equal(await solo.count(), 1);
    assert.equal((await solo.innerText()).trim(), path.basename(other));
    const soloHint = await solo.getAttribute("title");
    for (const text of [other, loose.title, "draft.md", "extra.md"]) assert.ok(soloHint.includes(text), text);
    await opensFolder(page, linked, ref);
    await opensFolder(page, edited, archive);
    await opensFolder(page, solo, other);
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width: 220 });
    for (const link of [button, solo, linked, edited]) {
      const bounds = await link.boundingBox();
      assert.ok(bounds.width > 30 && bounds.x + bounds.width <= 220);
    }
    await opensFolder(page, linked, ref, true);
    await opensFolder(page, solo, other, true);
    await page.setViewportSize(viewport);
    await checkCompact();

    await row("antigravity:files").click({ button: "right" });
    assert.equal(await page.getByRole("menuitem", { name: /Show Conversation Files|Close Conversation Files/ }).count(), 0);
    await page.getByRole("menuitem", { name: "Review Git Diff with AI", exact: true }).click();
    const review = await page.evaluate(() => window.sent.filter(msg => msg.type === "reviewGitDiff").at(-1));
    assert.deepEqual(review, { type: "reviewGitDiff", sessionKey: "antigravity:files" });
    await row("claude:peer").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unlink File or Folder from Session…" }).click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), {
      type: "detachSessionFile", sessionKey: "claude:peer", chooseLinked: true,
    });
    await checkCompact();

    // 老版本的会话筛选及自动展开记录不能恢复多余的文件树。
    await page.evaluate(root => sessionStorage.setItem("restore", JSON.stringify({
      expandedProjects: ["tree"], expandedDirs: [[root, ["tree"]]], expandedSessionFiles: ["antigravity:files", "codex:draft"],
    })), root);
    await page.reload();
    await page.evaluate(() => sessionStorage.removeItem("restore"));
    await send(state);
    await checkCompact();
    await checkSelection();
    await opensFolder(page, solo, other);
    await checkCompact();
    await checkSelection();

    // 回车展开后先请求项目根，外部目录继续独立走 Finder。
    await browseInHub(page, body, true, true);
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { type: "listFiles", dirPath: root });
    const dir = { path: src, name: "src", isDir: true };
    await send({ type: "dirEntries", dirPath: root, entries: [dir, edits[0]] });
    const tree = body.locator(".files-box");
    assert.deepEqual(await tree.locator(".tree-label").allTextContents(), ["src", "first.js"]);
    await opensFolder(page, linked, ref);
    await checkSelection();
    assert.deepEqual(await tree.locator(".tree-label").allTextContents(), ["src", "first.js"]);
    // 新产出和已有文件共用目录，无需切换会话或清除筛选。
    const added = makeFile(root, "new.md");
    await send({ type: "dirEntries", dirPath: root, entries: [dir, edits[0], added] });
    assert.deepEqual(await tree.locator(".tree-label").allTextContents(), ["src", "first.js", "new.md"]);
    const dropFile = async locator => {
      await locator.evaluate(el => {
        const dataTransfer = new DataTransfer();
        dataTransfer.setData("text/uri-list", "file:///workspace/new.txt");
        el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
      });
      return page.evaluate(() => window.sent.filter(m => m.type === "dropFsEntries").at(-1));
    };
    const sub = await dropFile(tree.locator(".tree-row", { hasText: "src" }));
    assert.equal(sub.targetSessionKey, "");
    assert.equal(sub.targetDir, src);
    const projectDrop = await dropFile(tree.locator(".project-files-bar"));
    assert.equal(projectDrop.targetSessionKey, "");
    assert.equal(projectDrop.targetDir, root);
    const link = await dropFile(row("antigravity:files"));
    assert.equal(link.targetSessionKey, "antigravity:files");
    assert.equal(link.mode, "linkSessionOnly");
    await browseInHub(page, body, false, true);
    assert.equal(await tree.locator(".tree-row").count(), 0);
    // 折叠期间迟到的旧列表不能在重开时留下可点击的过时文件。
    await send({ type: "dirEntries", dirPath: root, entries: [edits[0]] });
    assert.equal(await tree.locator(".tree-row").count(), 0);
    await browseInHub(page, body);
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { type: "listFiles", dirPath: root });
    assert.equal(await tree.locator(".tree-row").count(), 0);
    await send({ type: "dirEntries", dirPath: root, entries: [added] });
    assert.deepEqual(await tree.locator(".tree-label").allTextContents(), ["new.md"]);
    await browseInHub(page, body, false);
    await checkSelection();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// 根目录只显示一次，显式子项目按完整路径去重，真实同名目录与中间层级必须保留。
async function checkUniqueProjectRoot(page, send) {
  const root = "/work/Archive";
  const parent = { id: "archive", name: "Archive", path: root, canOpenFolder: true, sessions: [] };
  const child = { ...parent, id: "child", name: "Child Alias", path: root + "/child", parentProjectId: parent.id, parentProjectPath: root };
  const nested = { ...child, id: "nested", name: "Nested Alias", path: root + "/materials/nested" };
  const state = { type: "state", projects: [parent, child, nested], sessions: [], standaloneSessions: [] };
  const list = (dirPath, names) => send({ type: "dirEntries", dirPath,
    entries: names.map(name => ({ name, path: dirPath + "/" + name, isDir: true })) });
  await send({ ...state, initialLoad: true });
  await send({ type: "projectAdded", projectId: parent.id });
  const group = page.locator('[data-project-id="archive"]');
  await browseInHub(page, group);
  await list(root, ["child", "Archive", "materials"]);
  const tree = group.locator(":scope > .project-body > .files-box");
  const labels = () => tree.locator(".tree-label").allTextContents();
  assert.deepEqual(await group.locator(".proj-name").allTextContents(), ["Archive", "Child Alias", "Nested Alias"]);
  assert.equal(await group.getAttribute("data-node-kind"), "project");
  const childGroup = group.locator('[data-project-id="child"]');
  assert.equal(await childGroup.getAttribute("data-node-kind"), "subproject");
  assert.equal(await childGroup.getAttribute("data-parent-project-id"), "archive");
  const icon = node => node.locator(":scope > .project-header .proj-badge").innerHTML();
  assert.notEqual(await icon(group), await icon(childGroup));
  assert.equal(await tree.count(), 1);
  assert.equal(await tree.locator(".files-caption").textContent(), "Archive");
  assert.ok((await tree.locator(".project-files-toggle").getAttribute("title")).includes(root));
  assert.deepEqual(await labels(), ["Archive", "materials"]);
  await tree.getByText("materials", { exact: true }).click();
  await page.mouse.move(0, 0);
  await list(root + "/materials", ["nested", "child"]);
  assert.deepEqual(await labels(), ["Archive", "materials", "child"]);
  // 已登记的项目改为独立展示后，目录仍真实存在，但父树中的副入口不能直接删除或移走项目。
  await send({ ...state, initialLoad: true, projects: [parent, { ...child, parentProjectPath: "", parentProjectId: "" }, nested] });
  await list(root, ["child"]);
  await tree.getByText("child", { exact: true }).click({ button: "right" });
  assert.equal(await page.getByRole("menuitem", { name: /Move Folder to Trash|Move Out to|Promote Folder/ }).count(), 0);
  await page.keyboard.press("Escape");
  await send({ ...state, initialLoad: true });
  await list(root, ["CHILD"]);
  assert.deepEqual(await labels(), ["CHILD"]);
  await send({ ...state, initialLoad: true, foldProjectPaths: true });
  await list(root, ["CHILD"]);
  assert.deepEqual(await labels(), []);
  assert.equal(await tree.locator(".tree-hint").textContent(), "Subprojects shown above");
  await send({ ...state, projects: [parent] });
  await list(root, ["child"]);
  assert.deepEqual(await labels(), ["child"]);

  // 文件区不能把整个项目当成普通子目录直接删除或改名。
  await tree.locator(".project-files-toggle").click({ button: "right" });
  assert.equal(await page.getByRole("menuitem", { name: /Move Folder to Trash|^Rename Folder…$/ }).count(), 0);
  await page.getByText("New File in Folder…", { exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.sent.filter(m => m.type === "createFsEntry").at(-1)),
    { type: "createFsEntry", parentDir: root, isDir: false, sessionKey: "" });
  await list(root, []);
  assert.equal(await tree.locator(".tree-hint").textContent(), "Empty folder");

  // 项目名与目录同名时，菜单、F2 和双击都只进入侧栏行内编辑。
  const header = group.locator(":scope > .project-header");
  const editor = header.getByRole("textbox", { name: "Project display name" });
  const renames = () => page.evaluate(() => window.sent.filter(m => m.type.startsWith("rename")));
  const before = await renames();
  await header.press("F2");
  // 输入法使用回车选字，不能因此提前结束项目名编辑。
  await editor.fill("资料");
  await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await editor.count(), 1);
  await editor.fill("Cancel");
  await editor.press("Escape");
  await header.locator(".proj-name").dblclick();
  assert.equal(await editor.inputValue(), parent.name);
  await editor.press("Escape");
  assert.deepEqual(await renames(), before);
  await header.click({ button: "right" });
  assert.equal(await page.getByRole("menuitem", { name: /Browse Folder in Hub|Close Folder Browser/ }).count(), 0);
  assert.deepEqual(await page.getByRole("menuitem", { name: /rename/i }).allTextContents(), ["Rename Project Label (F2)"]);
  await page.getByRole("menuitem", { name: "Rename Project Label (F2)" }).click();
  await editor.fill("Research");
  await editor.press("Enter");
  assert.equal(await header.locator(".proj-name").textContent(), "Research");
  const changed = (await renames()).slice(before.length);
  assert.deepEqual(changed.map(m => [m.type, m.projectPath, m.newName]), [["renameProject", root, "Research"]]);
  await send({ type: "projectAdded", projectId: parent.id });
  assert.equal(await tree.locator(".files-caption").textContent(), "Archive");
  const actions = tree.getByTitle("Folder actions on disk · Archive");
  await actions.click();
  assert.equal(await page.getByRole("menuitem", { name: "Rename Linked Folder on Disk…" }).count(), 1);
  await actions.click();
  assert.equal(await page.getByRole("menuitem").count(), 0);
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: "Rename Linked Folder on Disk…" }).click();
  assert.deepEqual((await renames()).at(-1), { type: "renameProjectFolder", projectId: parent.id, oldPath: root });

  // 其他窗口改名后，目录内容重新载入前不能让用户点到旧路径。
  await list(root, ["cached"]);
  const moved = "/work/Moved";
  await send({ type: "fsEntryRenamed", oldPath: root, newPath: moved });
  await send({ ...state, initialLoad: true, projects: [{ ...parent, path: moved }] });
  assert.equal(await tree.locator(".files-caption").textContent(), "Moved");
  assert.equal(await tree.locator(".tree-row").count(), 0);
  assert.ok(await page.evaluate(p => window.sent.some(m => m.type === "listFiles" && m.dirPath === p), moved));
  await list(moved, ["cached"]);
  assert.ok((await tree.locator(".tree-row").getAttribute("title")).includes(moved + "/cached"));
}

// 同一磁盘路径只订阅一次，项目和子文件夹独立展开。重载或改名后仍能还原各自状态。
async function checkSharedProjectFiles(page, send) {
  const root = "/work/Documents";
  const file = { name: "one.md", path: root + "/one.md", kind: "edited" };
  const session = { harness: "codex", id: "only", title: "One", files: [file] };
  const projects = ["codex", "claude"].map(name => ({
    id: "proj:broad:" + name, name, path: root, canOpenFolder: true, sessions: name === "codex" ? [session] : [],
  }));
  const state = { type: "state", projects, sessions: [session], standaloneSessions: [], initialLoad: true };
  await page.evaluate(ids => sessionStorage.setItem("restore", JSON.stringify({ expandedProjects: ids })), projects.map(p => p.id));
  await page.reload();
  await send(state);
  const groups = page.locator(".project-group");
  const expanded = () => groups.evaluateAll(items => items.map(group => Boolean(group.querySelector(".files-box .tree-hint, .files-box .tree-row"))));
  const count = (type, dirPath = root) => page.evaluate(([type, dir]) =>
    window.sent.filter(m => m.type === type && m.dirPath === dir).length, [type, dirPath]);
  assert.equal(await page.locator(".session-files-toggle").count(), 0);
  await browseInHub(page, groups.first());
  assert.deepEqual(await expanded(), [true, false]);
  await browseInHub(page, groups.last());
  assert.deepEqual(await expanded(), [true, true]);
  assert.equal(await count("listFiles"), 1);
  await browseInHub(page, groups.last(), false);
  await send(state);
  assert.deepEqual(await expanded(), [true, false]);
  assert.equal(await count("collapseDir"), 0);
  await page.evaluate(() => sessionStorage.setItem("restore", JSON.stringify(window.acquireVsCodeApi().getState())));
  await page.reload();
  await page.evaluate(() => sessionStorage.removeItem("restore"));
  await send(state);
  assert.deepEqual(await expanded(), [true, false]);
  assert.equal(await count("listFiles"), 1);
  await browseInHub(page, groups.first(), false);
  assert.equal(await count("collapseDir"), 1);
  await browseInHub(page, groups.first());
  await browseInHub(page, groups.last());
  await send({ type: "dirEntries", dirPath: root, entries: [{ name: "src", path: root + "/src", isDir: true }] });
  await page.locator(".tree-label").first().click();
  await send({ type: "dirEntries", dirPath: root + "/src", entries: [file] });
  assert.deepEqual(await page.locator(".tree-label").allTextContents(), ["src", "one.md", "src"]);
  await browseInHub(page, groups.last(), false);
  const moved = root + "-renamed";
  await send({ type: "fsEntryRenamed", oldPath: root, newPath: moved });
  await send({ ...state, projects: projects.map(p => ({ ...p, path: moved })) });
  assert.deepEqual(await expanded(), [true, false]);
  assert.equal(await count("listFiles", moved), 1);
  assert.equal(await count("listFiles", moved + "/src"), 1);

  // 移除其中一个项目后，另一项目折叠必须能释放最后一份订阅。
  await browseInHub(page, groups.last());
  await send({ ...state, projects: [{ ...projects[0], path: moved }] });
  await browseInHub(page, groups.first(), false);
  assert.equal(await count("collapseDir", moved), 1);

  // 各个项目独立记录展开的目录，重载后失效的项目 ID 不得继续持有订阅。
  const child = { id: "proj:path:" + root + "/src", path: root + "/src", name: "Child", canOpenFolder: true, sessions: [] };
  await page.evaluate(saved => sessionStorage.setItem("restore", JSON.stringify(saved)), {
    expandedProjects: [projects[0].id, child.id], browsedDirs: [[root, projects.map(p => p.id)], [child.path, [child.id]]],
  });
  await page.reload();
  await page.evaluate(() => sessionStorage.removeItem("restore"));
  await send({ ...state, projects: [projects[0], child] });
  assert.deepEqual(await expanded(), [true, true]);
  await send({ type: "dirEntries", dirPath: root, entries: [{ name: "src", path: child.path, isDir: true }] });
  assert.equal(await page.locator(".tree-row.collapsed").count(), 1);
  await browseInHub(page, groups.first(), false);
  assert.equal(await count("collapseDir"), 1);
  await browseInHub(page, groups.last(), false);
  assert.equal(await count("collapseDir", child.path), 1);
}

// 会话或引用再多也只有一个项目根。会话入口按真实路径定位，刷新时替换旧的来源提示。
async function checkOutputFolderChanges(page, send) {
  const root = "/work/current", outside = "/archive/current";
  const group = page.locator('[data-project-id="shared"]');
  const projectButton = group.locator(".project-files-toggle");
  const release = group.locator('[data-session-key="codex:release"]');
  const shortcut = release.locator(".session-output-folder");
  const more = release.locator(".session-folder-more");
  const extras = Array.from({ length: 9 }, (_, index) => ({
    path: "/资料/目录 " + index, outputs: [],
  }));
  // 另一个同名目录需要用完整路径区分，包含 Windows 分隔符的名称也要可识别。
  extras[0].path = "D:\\合作方\\current";
  const peers = Array.from({ length: 12 }, (_, index) => ({
    harness: "claude", id: "peer" + index, title: "Draft " + index, projectPath: root,
    belongsToRealProject: true, outputFolders: [{ path: "/inputs/draft-" + index, outputs: [] }],
  }));
  const push = async (name, { extra = [], initialLoad = false } = {}) => {
    const session = { harness: "codex", id: "release", title: "Release", projectPath: root,
      belongsToRealProject: true, mergedSourceKeys: ["antigravity:editing"],
      outputFolders: name ? [{ path: outside, outputs: [{ path: outside + "/" + name, sources: ["Design"] }] }, ...extra] : [] };
    const sessions = [session, ...peers];
    const project = { id: "shared", name: "App", path: root, canOpenFolder: true, sessions,
      outputs: [{ path: root + "/src/code.js", sources: ["Release", "Design"] }] };
    await send({ type: "state", initialLoad, projects: [project], sessions, standaloneSessions: [],
      manualSelection: { sessionKey: "claude:peer1" } });
  };
  const oneTree = async () => {
    assert.deepEqual(await group.locator(".files-box .files-caption").allTextContents(), ["current"]);
    assert.equal(await group.locator(".tree-row, .tree-hint, .session-files-toggle").count(), 0);
    assert.equal(await group.locator(".session-item").count(), peers.length + 1);
    assert.equal(await projectButton.getAttribute("aria-expanded"), "false");
    assert.deepEqual(await group.locator(".session-item.active .session-title").allTextContents(), ["Draft 1"]);
  };
  await push("notes.md", { initialLoad: true });
  await send({ type: "projectAdded", projectId: "shared" });
  await oneTree();
  assert.equal(await release.locator(".session-memory").textContent(), "Memory · 2");
  assert.equal(await shortcut.locator(".files-caption").textContent(), "current");
  const title = await projectButton.getAttribute("title");
  for (const text of [root, "code.js", "Release", "Design"]) assert.ok(title.includes(text), text);
  assert.ok(!title.includes(outside));
  await opensFolder(page, shortcut, outside);
  const firstPeer = group.locator('[data-session-key="claude:peer0"] .session-output-folder');
  await opensFolder(page, firstPeer, "/inputs/draft-0", true);
  await oneTree();

  // 鼠标停留期间也要处理同数量的文件改名、增加多个外部目录及全部移回项目。
  await shortcut.hover();
  await push("revised.md");
  assert.match(await shortcut.getAttribute("title"), /revised\.md/);
  assert.doesNotMatch(await shortcut.getAttribute("title"), /notes\.md/);
  const viewport = page.viewportSize();
  for (const width of [viewport.width, 240, 220]) {
    await page.setViewportSize({ ...viewport, width });
    await push("revised.md");
    const height = (await release.boundingBox()).height;
    await push("revised.md", { extra: extras });
    assert.equal(await shortcut.count(), 1);
    assert.equal(await more.textContent(), "+" + extras.length);
    assert.equal((await release.boundingBox()).height, height, "extra directories must not add rows");
    for (const link of [shortcut, more]) {
      const rect = await link.boundingBox();
      assert.ok(rect.width > 10 && rect.x >= 0 && rect.x + rect.width <= width);
    }
    const offset = await page.evaluate(() => window.sent.length);
    if (width === 220) await more.press("Enter");
    else await more.click();
    const sameName = width === 240;
    const chosen = sameName ? extras[0] : extras.at(-1);
    assert.equal(await page.getByRole("menuitem").count(), extras.length);
    await page.getByRole("menuitem", { name: sameName ? chosen.path : "目录 8", exact: true }).click();
    assert.deepEqual(await page.evaluate(i => window.sent.slice(i), offset), [
      { type: "openOutputFolder", sessionKey: "codex:release", folderPath: chosen.path },
    ]);
    await opensFolder(page, shortcut, outside);
    await oneTree();
  }
  await page.setViewportSize(viewport);
  // 旧菜单不能继续显示已迁回项目的路径。
  await more.click();
  assert.ok(await page.getByRole("menuitem").count());
  await push();
  assert.equal(await page.getByRole("menuitem").count(), 0);
  assert.equal(await shortcut.count(), 0);
  assert.equal(await more.count(), 0);
  await oneTree();
}

async function checkMergedHistoryMenu(page, send) {
  const grouped = {
    harness: "claude", id: "group-target", title: "Grouped Claude target",
    historyMergeAvailable: true, mergedSourceKeys: ["codex:source"],
  };
  await send({ type: "state", initialLoad: true, projects: [], sessions: [grouped], standaloneSessions: [grouped] });
  const row = page.locator(".session-item").filter({ hasText: grouped.title });
  await row.click();
  const posted = await page.evaluate(() => window.sent.filter(m => m.sessionId === "group-target"));
  assert.deepEqual(posted.map(m => m.type), ["openSession"]);
  assert.equal(posted[0].harness, "claude");
  await send({ type: "state", projects: [], sessions: [grouped], standaloneSessions: [grouped],
    manualSelection: { sessionKey: "claude:group-target" }, clickSequence: posted[0].clickSequence });
  assert.equal(await page.locator(".session-item.active .session-title").textContent(), grouped.title);
  for (const key of ["Enter", "Space"]) {
    await row.focus();
    await row.press(key);
    const request = await page.evaluate(() => window.sent.at(-1));
    assert.equal(request.type, "openSession");
    assert.equal(request.sessionId, grouped.id);
    assert.equal(request.harness, grouped.harness);
  }
  const memory = row.locator(".session-memory");
  assert.equal(await memory.textContent(), "Memory · 2");
  const beforeMemory = await page.evaluate(() => window.sent.length);
  await memory.click();
  await memory.press("Enter");
  await row.click({ button: "right" });
  const menu = page.locator(".ctx-menu");
  await menu.getByText("Merged Memory…", { exact: true }).click();
  const request = { type: "viewMergedMemory", harness: "claude", sessionId: "group-target" };
  assert.deepEqual(await page.evaluate(start => window.sent.slice(start), beforeMemory), [request, request, request]);
  await row.click({ button: "right" });
  await menu.getByText("Merge Histories…", { exact: true }).waitFor();
  await menu.getByText("View Merged History", { exact: true }).click();
  const historyRequest = await page.evaluate(() => window.sent.at(-1));
  assert.deepEqual(historyRequest, { type: "viewMergedHistory", harness: "claude", sessionId: "group-target" });
  await row.click({ button: "right" });
  await menu.getByText("Dissolve History Group", { exact: true }).click();
  assert.equal(await page.evaluate(() => window.sent.at(-1).type), "dissolveHistoryGroup");
  await page.mouse.move(0, 0);
  // 只提示新合并。查看进度不打开原生会话，普通单击仍打开用户所选的续聊目标。
  const showReceipt = async at => {
    const item = { ...grouped, lastMerge: { at, added: 1, moved: 2 } };
    await send({ type: "state", initialLoad: true, sessions: [item], standaloneSessions: [item] });
  };
  await showReceipt(1100);
  assert.equal(await memory.textContent(), "Progress · 2");
  assert.match(await memory.getAttribute("title"), /2 files moved · No Git merge/);
  await memory.click();
  assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), request);
  assert.equal(await memory.textContent(), "Progress · 2");
  const reviewed = at => send({ type: "mergeReviewed", key: "claude:group-target", at });
  await reviewed(1100);
  assert.equal(await memory.textContent(), "Memory · 2");
  await page.mouse.move(0, 0);
  await showReceipt(1100);
  assert.equal(await memory.textContent(), "Memory · 2");
  await showReceipt(2200);
  await reviewed(1100);
  assert.equal(await memory.textContent(), "Progress · 2");
  await row.click();
  assert.equal(await page.evaluate(() => window.sent.at(-1).type), "openSession");
  await page.mouse.move(0, 0);
}

// 在 Chromium 中真实拖放会话，验证合并、迁移与物料投递互斥。两个项目和两个原生 ID 故意重名。
async function checkSessionMergeDrop(page, send) {
  const first = { harness: "codex", id: "same", title: "First", historyMergeAvailable: true, projectPath: "/A" };
  const second = { ...first, id: "second", title: "Second" };
  const unavailable = { ...first, id: "invalid", title: "No history", historyMergeAvailable: false };
  const target = { ...first, harness: "claude", title: "Destination", projectPath: "/B", mergedSourceKeys: ["antigravity:old"] };
  const source = { ...first, harness: "antigravity", id: "research", title: "Research", projectPath: "" };
  const projects = [
    { id: "merge-A", path: "/A", name: "Same name", canOpenFolder: true, sessions: [first, second, unavailable] },
    { id: "merge-B", path: "/B", name: "Same name", canOpenFolder: true, sessions: [target] },
  ];
  const snapshot = { type: "state", initialLoad: true, projects, sessions: [first, second, unavailable, target, source],
    standaloneSessions: [source], manualSelection: { sessionKey: "codex:same" },
    clickSequence: await page.evaluate(() => window.sent.findLast(m => m.clickSequence)?.clickSequence) };
  await send(snapshot);
  const byId = key => page.locator(`.session-item[data-session-key="${key}"]`);
  const start = byId("codex:same");
  const destination = byId("claude:same");
  const header = page.locator('[data-project-id="merge-B"] > .project-header');
  const before = await page.evaluate(() => window.sent.length);
  await start.dragTo(start, { sourcePosition: { x: 30, y: 15 }, targetPosition: { x: 120, y: 20 } });
  await start.dragTo(byId("codex:invalid"));
  await byId("codex:invalid").dragTo(start);
  await start.dragTo(byId("codex:second"));
  // 项目折叠时需在悬停过程中生成可用的会话行，不能刷新列表移除拖拽源。
  assert.equal(await destination.count(), 0);
  const move = async row => {
    const rect = await row.boundingBox();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x - 1, y, { steps: 4 });
    await page.mouse.move(x, y);
  };
  await move(start);
  await page.mouse.down();
  await move(header);
  await destination.waitFor();
  await move(destination);
  await destination.and(page.locator(".merge-drop")).waitFor();
  await page.mouse.up();
  await byId("antigravity:research").dragTo(destination);
  const forged = { isSession: true, harness: "antigravity", sessionId: "research" };
  await destination.evaluate((el, payload) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("application/x-harness-hub-entry", JSON.stringify(payload));
    for (const target of [el, document.querySelector('[data-dock="promote"]')]) {
      target.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
    }
  }, forged);
  const requests = await page.evaluate(index => window.sent.slice(index), before);
  assert.deepEqual(requests, [
    { type: "mergeSessionHistories", harness: "codex", sessionId: "second", sourceKey: "codex:same" },
    { type: "mergeSessionHistories", harness: "claude", sessionId: "same", sourceKey: "codex:same" },
    { type: "mergeSessionHistories", harness: "claude", sessionId: "same", sourceKey: "antigravity:research" },
  ]);
  assert.equal(await page.locator(".merge-drop, .drop-target-active, .dragging-row").count(), 0);
  await start.dragTo(header);
  assert.equal(await page.evaluate(() => window.sent.at(-1).type), "moveSessionToProject");
  // 拖动整个会话组时只向系统提供标题与类型标记，内部提升操作仍能准确找到原生 ID。
  await destination.evaluate(el => {
    el.addEventListener("dragstart", event => {
      window.exportedDrag = Object.fromEntries([...event.dataTransfer.types].map(type => [type, event.dataTransfer.getData(type)]));
    }, { once: true });
  });
  await move(destination);
  await page.mouse.down();
  await move(header);
  const promote = page.locator('[data-dock="promote"]');
  await promote.waitFor();
  await move(promote);
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => window.exportedDrag), {
    "application/x-harness-hub-entry": JSON.stringify({ isSession: true }),
    "text/plain": "Destination",
  });
  assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), {
    type: "promoteToProject", harness: "claude", sessionId: "same", folderPath: "", suggestedName: "Destination",
  });
  await page.mouse.move(0, 0);
  await send({ ...snapshot, projects: [{ ...projects[0], sessions: [], nativeActivity: "running", mergedLinks: [target] },
    { ...projects[1], nativeActivity: "", sessions: [{ ...target, activityState: "running" }] }],
    sessions: [target], standaloneSessions: [], manualSelection: { sessionKey: "claude:same" } });
  const link = page.locator(".project-memory-link");
  await link.click();
  assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { type: "viewMergedMemory", harness: "claude", sessionId: "same" });
  assert.equal(await page.locator('[data-project-id="merge-A"] .proj-count').textContent(), "↗1");
  assert.equal(await page.locator('[data-project-id="merge-A"] .proj-dirty-dot').count(), 1);
  assert.equal(await page.locator('[data-project-id="merge-B"] .proj-dirty-dot').count(), 0);
  await page.mouse.move(0, 0);
  // 两条会话刚好填满短侧栏。底部的独立项目投递区不能把最后一条会话盖住。
  const oldViewport = page.viewportSize();
  await page.setViewportSize({ width: 297, height: 163 });
  const pair = [first, second];
  await send({ type: "state", initialLoad: true, projects: [], sessions: pair, standaloneSessions: pair });
  await page.locator("#listContainer").evaluate(el => { el.scrollTop = el.scrollHeight; });
  const last = byId("codex:second");
  await start.dragTo(last);
  const shortDrop = await page.evaluate(() => window.sent.at(-1));
  assert.deepEqual(shortDrop, { type: "mergeSessionHistories", harness: "codex", sessionId: "second", sourceKey: "codex:same" });
  await page.setViewportSize(oldViewport);
  await page.mouse.move(0, 0);
}

// 将浏览器原生拖拽产生的宿主消息交给真实控制器，在临时目录检查磁盘和刷新后的项目树。
async function checkProjectDrop(page, send) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sidebar-drag-"));
  try {
    const source = path.join(home, "旧项目");
    const target = path.join(home, "新项目");
    const materials = path.join(target, "物料");
    fs.mkdirSync(source);
    fs.mkdirSync(materials, { recursive: true });
    fs.writeFileSync(path.join(source, "交付.txt"), "draft");
    const registry = new ProviderRegistry([], { baseHome: home });
    for (const projectPath of [source, target]) await registry.promoteIndependentProject(null, { projectPath });
    const vscode = { workspace: { isTrusted: true, getConfiguration: () => ({ get: (_, fallback) => fallback }) },
      window: { setStatusBarMessage() {}, showErrorMessage: (msg) => { throw Error(msg); } } };
    const load = Module._load;
    let AgentSessionsSidebarProvider;
    try {
      Module._load = function (id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
      ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
    } finally { Module._load = load; }
    const messages = [];
    const controller = Object.create(AgentSessionsSidebarProvider.prototype);
    Object.assign(controller, { _registry: registry, _clientExpandedDirs: new Set(),
      _view: { webview: { postMessage: msg => messages.push(msg) } },
      onExternalFsMutated: () => messages.push({ type: "state", ...registry.loadAll() }) });
    const snapshot = registry.loadAll();
    const parent = snapshot.projects.find(p => p.path === target);
    await send({ type: "state", initialLoad: true, ...snapshot });
    await send({ type: "projectAdded", projectId: parent.id });
    await browseInHub(page, page.locator(".project-group").filter({ has: page.getByText("新项目", { exact: true }) }));
    await send({ type: "dirEntries", dirPath: target, entries: [{ name: "物料", path: materials, isDir: true }] });
    const oldRow = page.locator(".project-header").filter({ has: page.getByText("旧项目", { exact: true }) });
    const materialRow = page.locator(".tree-label").filter({ hasText: "物料" });
    await oldRow.dragTo(materialRow);
    const posted = await page.waitForFunction(() => window.sent.find(msg => msg.type === "moveProjectIntoFolder"));
    const request = await posted.jsonValue();
    assert.deepEqual([request.projectPath, request.targetProjectRoot, request.targetDir], [source, target, materials]);
    await controller._handleMessage(request);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(path.join(materials, "旧项目", "交付.txt"), "utf8"), "draft");
    await page.mouse.move(0, 0);
    for (const message of messages) await send(message);
    const nested = page.locator(".project-group .project-body > .project-group > .project-header");
    await nested.getByText("旧项目", { exact: true }).waitFor();
    assert.equal(await page.locator(".project-header").count(), 2);
    const fresh = new ProviderRegistry([], { baseHome: home }).loadAll();
    const child = fresh.projects.find(p => p.path === path.join(materials, "旧项目"));
    assert.equal(child.parentProjectPath, target);
    assert.equal(child.parentProjectId, parent.id);
    const session = { id: "nested-session", harness: "codex", title: "子项目的运行会话", activityState: "running", belongsToRealProject: true };
    const peer = { ...session, id: "claude-peer", harness: "claude", title: "Claude peer" };
    const parentRow = page.locator(".project-header").filter({ has: page.getByText("新项目", { exact: true }) });
    await parentRow.click();
    await page.mouse.move(0, 0);
    await send({ type: "state", ...fresh, projects: fresh.projects.map(p => p.id === child.id ? { ...p, sessions: [session, peer] } : p), sessions: [session, peer] });
    const projectClick = await page.evaluate(() => window.sent.filter(m => m.type === "selectProjectRow").at(-1));
    const withChild = { type: "state", ...fresh, projects: fresh.projects.map(p => p.id === child.id ? { ...p, sessions: [session, peer] } : p),
      sessions: [session, peer], clickSequence: projectClick.clickSequence };
    await send({ ...withChild, manualSelection: { sessionKey: "", projectId: parent.id, projectPath: target } });
    assert.equal(await parentRow.evaluate(row => row.classList.contains("active-project")), true);
    const highlighted = page.locator(".project-header.active-project, .session-item.active");
    assert.equal(await highlighted.count(), 1);
    await send({ type: "selectSession", harness: session.harness, sessionId: session.id, forceScroll: true,
      userSelected: true, clickSequence: projectClick.clickSequence });
    await send({ ...withChild, manualSelection: { sessionKey: "codex:" + session.id, projectId: "", projectPath: "" } });
    await nested.getByText("旧项目", { exact: true }).waitFor();
    await page.getByText(session.title, { exact: true }).waitFor();
    assert.equal(await highlighted.count(), 1);
    assert.equal(await highlighted.locator(".session-title").textContent(), session.title);
    assert.equal(await nested.locator(".proj-h-ic").count(), 2);
    assert.equal(await nested.locator(".pixel-prism-canvas").count(), 0);
    assert.equal(await nested.evaluate(el => getComputedStyle(el, "::before").content), "none");
    assert.equal(await parentRow.getByTitle("Active agent session in a subproject").isVisible(), true);
    await nested.hover();
    await nested.getByTitle("Project actions…").press("Enter");
    await page.getByText("Move Project Folder into Another Project…", { exact: true }).click();
    const picked = await page.evaluate(() => window.sent.filter(m => m.type === "moveProjectIntoFolder").at(-1));
    assert.deepEqual(picked, { type: "moveProjectIntoFolder", projectPath: child.path });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Use Chromium's native drag data so the webview must capture bytes before the event expires.
async function checkAttachmentDrop(page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-chip-drop-"));
  const session = await page.context().newCDPSession(page);
  try {
    const names = ["report.pdf", "deck.pptx", "notes.docx", "budget.xlsx", "photo.png"];
    const files = names.map((name, index) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, Buffer.from([index, 255, 0, 17]));
      return file;
    });
    for (const [index, harness] of ["codex", "claude", "antigravity"].entries()) {
      const chip = page.locator(`button[data-filter="${harness}"]`);
      const bounds = await chip.boundingBox();
      const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await session.send("Input.dispatchDragEvent", { type, ...point, data: { items: [], files, dragOperationsMask: 1 } });
      }
      await page.waitForFunction(target => window.sent.some(m => m.type === "attachToSideChat" && m.targetHarness === target), harness);
      const messages = await page.evaluate(() => window.sent.filter(m => m.type === "attachToSideChat"));
      assert.equal(messages.length, index + 1);
      const received = messages.at(-1);
      assert.equal(received.targetHarness, harness);
      const phases = await page.evaluate(id => window.sent.filter(m => m.dropId === id).map(m => m.type), received.dropId);
      assert.deepEqual(phases, ["beginSideChatDrop", "attachToSideChat"]);
      assert.deepEqual(received.failures, []);
      assert.deepEqual(received.entries.map(e => [e.relPath, e.base64]),
        names.map((name, i) => [name, Buffer.from([i, 255, 0, 17]).toString("base64")]));
    }
  } finally {
    await session.detach();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 侧栏内完成动作和助手两次选择，返回、取消及变更设置都不能派发。
async function checkCollaborationMenu(page, send) {
  const session = { harness: "codex", id: "work", title: "Review the release", gitRepoRoot: "/work" };
  const snapshot = { type: "state", initialLoad: true, projects: [], sessions: [session], standaloneSessions: [session] };
  await page.mouse.move(0, 0);
  await send(snapshot);
  await page.locator('[data-filter="codex"]').click();
  const row = page.locator('[data-session-key="codex:work"]');
  const menu = page.locator(".ctx-menu.open");
  const item = name => menu.getByRole("menuitem", { name });
  const start = await page.evaluate(() => window.sent.length);
  const requests = () => page.evaluate(start => window.sent.slice(start).filter(m =>
    ["collaborate", "openSession", "openOmniSearch"].includes(m.type)), start);
  await row.hover();
  const button = row.locator(".session-actions button");
  await button.click();
  const first = await menu.boundingBox();
  await item("Continue Work").click();
  const second = await menu.boundingBox();
  assert.deepEqual([second.x, second.y, second.width], [first.x, first.y, first.width]);
  // 菜单展开时切换主题，颜色应即时更新，不能影响键盘选择。
  for (const [theme, paper, ink] of [
    ["vscode-light", "rgb(249, 251, 255)", "rgb(27, 37, 56)"],
    ["vscode-dark", "rgb(32, 36, 45)", "rgb(236, 239, 245)"],
    ["vscode-high-contrast", "rgb(0, 0, 0)", "rgb(255, 255, 255)"],
    ["vscode-high-contrast-light", "rgb(255, 255, 255)", "rgb(0, 0, 0)"],
  ]) {
    const colors = await menu.evaluate((el, [theme, paper, ink]) => {
      document.body.className = theme;
      document.body.style.setProperty("--vscode-menu-background", paper);
      document.body.style.setProperty("--vscode-menu-foreground", ink);
      const agent = el.querySelector(".ctx-item:not(.ctx-back)");
      return [getComputedStyle(el).backgroundColor, getComputedStyle(agent).color];
    }, [theme, paper, ink]);
    assert.deepEqual(colors, [paper, ink]);
  }
  assert.deepEqual(await menu.locator("small").allTextContents(), [
    "Resume here", "Use summary", "Use summary",
  ]);
  assert.match(await menu.locator(":focus").innerText(), /Codex/);
  await page.keyboard.press("Escape");
  assert.equal(await menu.locator(":focus").textContent(), "Continue Work");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  assert.match(await menu.locator(":focus").innerText(), /Antigravity/);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await menu.locator(":focus").textContent(), "Hand Off Session");
  await page.keyboard.press("Escape");
  assert.ok(await button.evaluate(el => el === document.activeElement));
  assert.deepEqual(await requests(), []);

  await row.click({ button: "right" });
  await item("Hand Off Session").click();
  await item(/Claude Code/).click();
  assert.deepEqual(await requests(), [{ type: "collaborate", intent: "handoff", sourceHarness: "codex",
    targetKind: "session", targetHarness: "claude", sessionId: "work", projectId: "", projectPath: "", projectName: "" }]);
  assert.equal(await menu.count(), 0);
  await row.click({ button: "right" });
  await item("Continue Work").click();
  // 重载时旧选择可能仍指向已关闭的助手，不能把侧栏切到不可见的过滤标签。
  await send({ ...snapshot, enabledHarnesses: ["codex"], manualSelection: { sessionKey: "claude:old" } });
  assert.equal(await menu.count(), 0);
  await page.setViewportSize({ width: 185, height: 310 });
  await row.click({ button: "right" });
  await item("Isolated Worktree").click();
  assert.equal(await menu.locator(".ctx-item:not(.ctx-back)").count(), 1);
  const box = await menu.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 185 && box.y >= 0 && box.y + box.height <= 310);
  assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(await menu.locator(".ctx-back").evaluate(el => getComputedStyle(el, "::after").display), "none");
  await item(/Back/).click();
  await item("Continue Work").click();
  await page.keyboard.press("Enter");
  assert.equal((await requests())[1].targetHarness, "codex");
  assert.equal((await requests())[1].intent, "continue");
  await page.setViewportSize({ width: 400, height: 900 });
  const project = { id: "repo", path: "/repo", name: "Atlas", canOpenFolder: true, git: { branch: "main" }, sessions: [] };
  await page.mouse.move(0, 0);
  await send({ ...snapshot, enabledHarnesses: ["codex", "claude"], projects: [project] });
  await page.locator(".project-header").click({ button: "right" });
  assert.equal(await item("Hand Off Session").count(), 0);
  await item("Isolated Worktree").click();
  await item(/Claude Code/).click();
  assert.deepEqual((await requests())[2], { type: "collaborate", intent: "branch", targetHarness: "claude",
    targetKind: "project", projectId: "repo", projectName: "Atlas", projectPath: "/repo" });
  assert.equal((await requests()).length, 3);
}

// 在无头浏览器中验证添加项目、模型筛选、活动灯和项目拖放。
async function run() {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_EXECUTABLE || undefined,
    headless: true,
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    // 收集页面异常，防止渲染失败被后续断言遗漏。
    page.on("pageerror", (error) => errors.push(error.message));
    const html = sidebarHtml();
    // 从仓库提供真实的模板、样式与脚本。
    await page.route(origin + "/**", (route) => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (file === "/media/fileDragAndDrop.js" || file === "/media/agentSessionsSidebar.js" || file === "/media/agentSessionsSidebar.css") {
        return route.fulfill({ path: path.join(root, file) });
      }
      return route.abort();
    });
    // 在页面脚本运行前注入宿主消息接口。
    await page.addInitScript(() => {
      let saved = JSON.parse(sessionStorage.getItem("restore") || "null");
      window.sent = [];
      // 模拟扩展宿主提供的持久化与消息 API。
      window.acquireVsCodeApi = () => ({
        // 读取当前侧栏保存的状态。
        getState: () => saved,
        // 保存侧栏最新的界面状态。
        setState: (state) => { saved = state; },
        // 记录侧栏发回宿主的消息。
        postMessage: (message) => window.sent.push(message),
      });
    });
    await page.goto(origin);
    // 向侧栏发送模拟的宿主消息。
    const send = (message) => page.evaluate((data) => window.dispatchEvent(new MessageEvent("message", { origin: window.origin, source: window, data })), message);
    // 等待侧栏发回匹配指定字段的消息。
    const waitForMessage = (message) => page.waitForFunction((expected) => window.sent.some((actual) =>
      // 按字段逐项核对消息内容。
      Object.entries(expected).every(([key, value]) => actual[key] === value)), message);
    await waitForMessage({ type: "ready" });
    await checkAttachmentDrop(page);

    await send({ type: "state", projects: [], sessions: [], tokenSummary: { todayLabel: "12K", weekLabel: "76K", totalLabel: "195K" } });
    const toolsButton = page.getByRole("button", { name: "Tools", exact: true });
    await toolsButton.focus();
    await toolsButton.press("Enter");
    const toolsMenu = page.getByRole("menu", { name: "Tools" });
    await toolsMenu.waitFor();
    assert.doesNotMatch(await toolsMenu.innerText(), /tokens?|12K|76K|195K/i);
    const maintenance = toolsMenu.getByRole("menuitem", { name: /Environment & Maintenance/ });
    assert.equal(await maintenance.locator(".popover-harness").textContent(), "Health, orphans & settings");
    await toolsButton.press("Tab");
    assert.equal(await toolsMenu.getByRole("menuitem").first().evaluate(el => el === document.activeElement), true);
    await page.keyboard.press("Escape");
    await toolsMenu.waitFor({ state: "hidden" });

    await send({ type: "state", initialLoad: true, projects: [], sessions: [], standaloneSessions: [] });
    await page.locator(".section-header", { hasText: "Projects" }).getByRole("button").click();
    await waitForMessage({ type: "addLocalFolderProject" });

    const name = "中文项目";
    const dir = "/workspace/" + name;
    const project = { id: "custom:zh", name, path: dir, canOpenFolder: true, harness: "hub", harnesses: [], sessions: [] };
    await send({ type: "state", projects: [project], sessions: [], standaloneSessions: [] });
    await send({ type: "projectAdded", projectId: project.id });
    const group = page.locator(".project-group:not(.collapsed)");
    const folder = group.locator(".project-files-toggle");
    assert.equal(await folder.count(), 1);
    assert.equal(await folder.locator(".files-caption").textContent(), name);
    assert.equal(await page.evaluate(dir => window.sent.some(m => m.type === "listFiles" && m.dirPath === dir), dir), false);
    await browseInHub(page, group);
    await waitForMessage({ type: "listFiles", dirPath: dir });
    await group.locator(".proj-name", { hasText: name }).waitFor();
    assert.equal(await group.locator(".proj-h-ic").count(), 0);
    await send({ type: "dirEntries", dirPath: dir, entries: [{ name: "说明.md", path: dir + "/说明.md", isDir: false }] });
    await group.locator(".tree-label", { hasText: "说明.md" }).waitFor();

    // 一个拖放事件同时提供一个磁盘路径和两份同名内存文件。每份只投递一次。
    await group.locator(".project-header").first().evaluate(el => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/uri-list", "file:///workspace/clip%23%3F.pdf");
      for (const value of ["A", "B"]) dataTransfer.items.add(new File([value], "same.pdf"));
      el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
    });
    await waitForMessage({ type: "dropFsEntries", targetDir: dir });
    const uploads = await page.evaluate(() => window.sent.filter(m => ["uploadDroppedEntries", "dropFsEntries"].includes(m.type)));
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads[0].entries.map(e => [e.rootIndex, e.relPath, e.base64]), [[0, "same.pdf", "QQ=="], [1, "same.pdf", "Qg=="]]);
    assert.deepEqual(uploads[1].sourcePaths, ["/workspace/clip#?.pdf"]);

    const participant = { id: "task", title: "项目中的任务", harness: "codex", belongsToRealProject: true };
    const harnesses = ["codex", "claude", "antigravity"];
    // 为每个模型构造一条独立聊天。
    const standalone = harnesses.map((harness) => ({ id: "outside-" + harness, title: "独立聊天 " + harness, harness }));
    await page.mouse.move(0, 0);
    await send({
      type: "state",
      projects: [{ ...project, harnesses: ["codex"], sessions: [participant] }],
      sessions: [participant, ...standalone], standaloneSessions: standalone,
    });
    for (const harness of ["all", ...harnesses]) {
      await page.locator(`button[data-filter="${harness}"]`).click();
      if (harness !== "all") await waitForMessage({ type: "switchHarness", harness });
      assert.deepEqual(await group.locator(".proj-name").allTextContents(), [name]);
      assert.equal(await group.locator(".proj-h-ic").count(), 1);
      assert.equal(await group.locator(".proj-h-ic.codex svg").isVisible(), true);
      assert.deepEqual(await group.locator(".session-title").allTextContents(), [participant.title]);
      const outside = page.locator(".section").filter({ has: page.locator(".section-header", { hasText: "Conversations" }) });
      assert.deepEqual(await outside.locator(".session-title").allTextContents(),
        // 按当前筛选条件计算应显示的独立聊天标题。
        standalone.filter((s) => harness === "all" || harness === s.harness).map((s) => s.title));
    }
    await checkOfflineProject(page, send);
    await checkActivity(page, send);
    await checkSessionFocus(page, send);
    await checkOutputFolders(page, send);
    await checkMergedHistoryMenu(page, send);
    await checkSessionMergeDrop(page, send);
    await checkProjectDrop(page, send);
    await checkUniqueProjectRoot(page, send);
    await checkSharedProjectFiles(page, send);
    await checkOutputFolderChanges(page, send);
    await checkCollaborationMenu(page, send);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  // 报告测试结果并为失败设置退出码。
  run().then(() => console.log("Headless Chromium project sidebar test passed.")).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
