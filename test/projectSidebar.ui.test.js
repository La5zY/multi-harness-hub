"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");

const origin = "http://sidebar.test";
const root = path.resolve(__dirname, "..");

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
    ({ buildAgentSessionsSidebarHtml } = require("../src/ui/agentSessionsSidebarTemplate"));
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
  assert.equal(await row.locator("button, a, [draggable=true], [data-project-id]").count(), 0);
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
  const row = page.locator(".session-item").filter({ hasText: session.title });
  const header = (id) => page.locator(`[data-project-id="${id}"] > .project-header`);
  // 用浏览器的动画时间线检查呼吸灯确实在播放。
  const breathing = (el) => el.getAnimations({ subtree: true }).some(a =>
    a.animationName === "hub-breathe" && a.playState === "running");
  await push("running", true);
  await row.waitFor();
  assert.equal(await row.evaluate(breathing), true);
  assert.equal(await header("working").evaluate(breathing), true);
  assert.equal(await header("empty").evaluate(breathing), false);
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
  await push("needs_you");
  assert.equal(await row.evaluate(breathing), false);
  assert.equal(await row.getByTitle("Needs input").isVisible(), true);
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
    previousSequence = seq;
  }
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
  await row.click({ button: "right" });
  const menu = page.locator(".ctx-menu");
  await menu.getByText("Merge Histories…", { exact: true }).waitFor();
  await menu.getByText("View Merged History", { exact: true }).click();
  const historyRequest = await page.evaluate(() => window.sent.at(-1));
  assert.deepEqual(historyRequest, { type: "viewMergedHistory", harness: "claude", sessionId: "group-target" });
  await row.click({ button: "right" });
  await menu.getByText("Dissolve History Group", { exact: true }).click();
  assert.equal(await page.evaluate(() => window.sent.at(-1).type), "dissolveHistoryGroup");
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
      ({ AgentSessionsSidebarProvider } = require("../src/services/agentSessionsSidebar"));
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
      assert.deepEqual(received.failures, []);
      assert.deepEqual(received.entries.map(e => [e.relPath, e.base64]),
        names.map((name, i) => [name, Buffer.from([i, 255, 0, 17]).toString("base64")]));
    }
  } finally {
    await session.detach();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
      let saved;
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
    await waitForMessage({ type: "listFiles", dirPath: dir });
    const group = page.locator(".project-group:not(.collapsed)");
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
    await checkMergedHistoryMenu(page, send);
    await checkProjectDrop(page, send);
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
