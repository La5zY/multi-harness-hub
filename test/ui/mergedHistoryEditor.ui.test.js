// 在编辑器内验证原生对话、合并历史和记忆分别打开
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { assertStandaloneCodeHost } = require("./fixtures/standaloneCodeHost");

// Runs inside the isolated extension host. Capture the native URI at the OS
// boundary so neither a real Codex extension nor a protocol handler is needed.
async function runInExtensionHost(context) {
  const vscode = require("vscode");
  const fs = require("node:fs");
  const path = require("node:path");
  const { HUB_FIXTURE_HOME: home, HUB_FIXTURE_SIGNAL: signal, HUB_FIXTURE_EVENTS: events } = process.env;
  if (require("node:os").homedir() !== home) throw Error("Unexpected user profile");
  const hub = vscode.extensions.getExtension("open-harness.multi-harness-hub");
  const { CodexProvider } = require(path.join(hub.extensionPath, "src/providers/codexProvider"));
  const log = event => fs.appendFileSync(events, JSON.stringify(event) + "\n");
  const launch = CodexProvider.prototype.launchInExtension;
  CodexProvider.prototype.detectCapabilities = () => ({ hasExtension: true, hasCli: false, hasDesktopApp: false });
  CodexProvider.prototype.launchInExtension = function (_host, options) {
    const capture = uri => {
      log({ type: "native", scheme: uri.scheme, authority: uri.authority, path: uri.path, query: uri.query });
      return true;
    };
    return launch.call(this, {
      Uri: vscode.Uri, window: vscode.window,
      extensions: { getExtension: id => id === "openai.chatgpt" ? { isActive: true } : undefined },
      env: {
        uriScheme: "vscode",
        asExternalUri: async uri => {
          log({ type: "route", path: uri.path });
          return uri.with({ query: "windowId=42" });
        },
        openExternal: capture,
      },
      commands: { executeCommand: async (id, arg) => id === "vscode.open" && capture(arg) },
    }, options);
  };
  const changes = vscode.window.tabGroups.onDidChangeTabs(event => {
    for (const tab of event.opened) {
      if (tab.input instanceof vscode.TabInputWebview) log({ type: "tab", viewType: tab.input.viewType });
    }
  });
  context.subscriptions.push(changes);
  await hub.activate();
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = hub.packageJSON.contributes.commands.filter(entry => !registered.has(entry.command));
  if (missing.length) throw Error("Missing public commands after activation: " + missing.map(entry => entry.command).join(", "));
  for (const key of Object.keys(hub.packageJSON.contributes.configuration.properties)) {
    if (vscode.workspace.getConfiguration().inspect(key) === undefined) throw Error("Missing registered setting: " + key);
  }
  // 只在首次启动时展开侧栏，重载后由工作台自行恢复原布局。
  if (!fs.statSync(events).size) await vscode.commands.executeCommand("harnessHub.sessionsView.focus");
  const receive = async () => {
    if (!fs.existsSync(signal)) return;
    const action = fs.readFileSync(signal, "utf8");
    fs.unlinkSync(signal);
    if (action === "reload") {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    } else if (action === "refresh") {
      await vscode.commands.executeCommand("harnessHub.refreshSessions");
      log({ type: "refreshed" });
    }
  };
  fs.watchFile(signal, { interval: 150 }, receive);
  context.subscriptions.push({ dispose: () => fs.unwatchFile(signal, receive) });
  log({ type: "ready" });
}

async function findFrame(context, predicate, host) {
  for (let i = 0; i < 160 && host.exitCode === null; i++) {
    for (const page of context.pages()) for (const frame of page.frames()) {
      if (await predicate(frame).catch(() => false)) return frame;
    }
    await delay(200);
  }
  throw Error("Expected VS Code webview did not render");
}

// 在专用用户目录内使用真实扩展打开两份合成原生记录，再读取编辑器实际渲染的网页。
async function run() {
  assertStandaloneCodeHost();
  const { chromium } = require("playwright-core");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-editor-"));
  const home = path.join(temp, "home");
  const profile = path.join(temp, "profile");
  const workspace = path.join(temp, "workspace");
  const nativeDir = path.join(home, ".codex", "sessions");
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(profile, "User"), { recursive: true });
  fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({
    "workbench.startupEditor": "none", "harnessHub.enabledHarnesses": ["codex"], "harnessHub.launchMode": "extension", "harnessHub.autoFollowSystemTheme": false, "harnessHub.autoMountStandaloneWorkspace": false,
  }));
  const db = new DatabaseSync(path.join(nativeDir, "..", "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, name TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER,
    title TEXT, first_user_message TEXT, preview TEXT, model TEXT, project_id TEXT,
    is_pinned INTEGER DEFAULT 0, tokens_used INTEGER DEFAULT 0, recency_at_ms INTEGER DEFAULT 1000,
    updated_at_ms INTEGER, updated_at INTEGER, source TEXT DEFAULT 'vscode'
  )`);
  const ids = ["test-primary", "test-source"];
  try {
    for (const [i, id] of ids.entries()) {
      const file = path.join(nativeDir, "rollout-" + id + ".jsonl");
      const timestamp = new Date(1000 + i).toISOString();
      fs.writeFileSync(file, [
        { type: "session_meta", payload: { id } },
        { timestamp, type: "event_msg", payload: { type: "user_message", message: "Rendered message " + i } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      db.prepare("INSERT INTO threads (id,name,cwd,rollout_path,archived) VALUES (?,?,?,?,0)").run(id, "Native title " + i, workspace, file);
    }
  } finally { db.close(); }
  // --extensionTestsPath 会在重载时退出。独立探针扩展随真实窗口重启，保留工作区存储。
  const probe = path.join(temp, "probe");
  fs.mkdirSync(probe);
  fs.writeFileSync(path.join(probe, "package.json"), JSON.stringify({
    publisher: "fixture", name: "history-probe", version: "1.0.0", engines: { vscode: "^1.96.0" },
    activationEvents: ["*"], main: "./open.cjs",
  }));
  fs.writeFileSync(path.join(probe, "open.cjs"), "exports.activate = " + runInExtensionHost.toString());
  const events = path.join(temp, "events.jsonl");
  fs.writeFileSync(events, "");
  const readEvents = () => fs.readFileSync(events, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const signal = path.join(temp, "signal");
  // 仅把原生对话数据隔离到扩展宿主；macOS 桌面进程不使用虚构的登录用户目录。
  const extensionEnv = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"), HUB_FIXTURE_HOME: home, HUB_FIXTURE_SIGNAL: signal, HUB_FIXTURE_EVENTS: events };
  const env = process.platform === "darwin"
    ? { ...process.env }
    : { ...process.env, ...extensionEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const host = spawn(process.env.VSCODE_EXECUTABLE, [
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "--remote-debugging-port=0", "--disable-gpu",
    "--skip-welcome", "--disable-workspace-trust", "--disable-extensions", "--locale=en",
    "--use-inmemory-secretstorage", "--extensionEnvironment=" + JSON.stringify(extensionEnv),
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--user-data-dir=" + profile, "--extensions-dir=" + path.join(temp, "extensions"),
    "--extensionDevelopmentPath=" + path.resolve(__dirname, "../.."), "--extensionDevelopmentPath=" + probe, workspace,
  ], { env, stdio: ["ignore", "pipe", "pipe"] });
  // 宿主或渲染进程无法响应时，给独立实例设置总时限。
  const watchdog = setTimeout(() => host.kill("SIGKILL"), 90000);
  watchdog.unref();
  let log = "", cdp;
  for (const stream of [host.stdout, host.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-8000); });
  try {
    const waitForEvent = async (type, count = 1) => {
      const total = () => readEvents().filter(event => event.type === type).length;
      for (let i = 0; i < 180 && total() < count && host.exitCode === null; i++) await delay(100);
      assert.equal(total(), count, "Unexpected " + type + " events. " + JSON.stringify(readEvents()));
    };
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i=0; i<250 && !fs.existsSync(portFile) && host.exitCode === null; i++) await delay(100);
    if (!fs.existsSync(portFile)) throw Error("VS Code failed to start. " + log);
    cdp = await chromium.connectOverCDP("http://127.0.0.1:" + fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]);
    const context = cdp.contexts()[0];
    const target = '[data-session-key="codex:test-primary"]';
    await context.pages()[0]?.bringToFront();
    await waitForEvent("ready");
    const sidebar = await findFrame(context, frame => frame.locator(target).isVisible(), host);
    // 可见行来自真实扩展宿主；其他来源发来的普通空列表不得替换该状态。
    assert.ok(await sidebar.evaluate(() => window.origin && window.origin !== "null"));
    await sidebar.evaluate(() => window.dispatchEvent(new MessageEvent("message", {
      origin: "https://other.invalid", source: window, data: { type: "state", sessions: [], projects: [] },
    })));
    assert.equal(await sidebar.locator(target).count(), 1);
    // Chromium 专项使用鼠标拖放。这里让真实 VS Code 宿主消费相同的 Webview 事件并验证落盘结果。
    await sidebar.evaluate(selector => {
      const source = document.querySelector('[data-session-key="codex:test-source"]');
      const destination = document.querySelector(selector);
      const dataTransfer = new DataTransfer();
      const fire = (element, type) => element.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
      fire(source, "dragstart");
      fire(destination, "dragover");
      fire(destination, "drop");
      fire(source, "dragend");
    }, target);
    await sidebar.locator(target + " .session-memory").waitFor({ timeout: 10000 });
    assert.equal(await sidebar.locator('[data-session-key="codex:test-source"]').count(), 0);
    await sidebar.locator(target + " .session-title").click();
    const expected = [
      { type: "route", path: "/local/test-primary" },
      { type: "native", scheme: "vscode", authority: "openai.chatgpt", path: "/local/test-primary", query: "windowId=42" },
    ];
    const routes = () => readEvents().filter(e => e.type === "route" || e.type === "native");
    const readers = () => readEvents().filter(e => e.type === "tab" && /mergedSessionHistory|mergedMemory/.test(e.viewType));
    await waitForEvent("native");
    assert.deepEqual(routes(), expected, "Clicking the grouped row should open only the native target.");
    assert.deepEqual(readers(), []);
    await sidebar.locator(target).click({ button: "right" });
    await sidebar.getByText("View Merged History", { exact: true }).click();
    const reader = await findFrame(context, frame => frame.locator("#items article pre").first().isVisible(), host);
    assert.deepEqual(await reader.locator("#items article pre").allTextContents(), ["Rendered message 0", "Rendered message 1"]);
    assert.equal(await reader.getByRole("button", { name: /Continue.*Native title 0/ }).count(), 1);
    await sidebar.locator(target + " .session-memory").click();
    const memory = await findFrame(context, frame => frame.locator("article .text").first().isVisible(), host);
    assert.deepEqual((await memory.locator("article .text").allTextContents()).sort(), ["Rendered message 0", "Rendered message 1"]);
    await memory.getByText("+ Add memory", { exact: true }).click();
    await memory.locator("textarea").fill("Manual group decision");
    await memory.getByText("Save", { exact: true }).click();
    await memory.getByText("Manual group decision", { exact: true }).waitFor({ timeout: 5000 });
    const persisted = fs.readFileSync(path.join(home, ".multi-harness-hub", "session-groups.json"), "utf8");
    assert.match(persisted, /Manual group decision/);
    assert.doesNotMatch(persisted, /Rendered message/);
    assert.deepEqual(routes(), expected, "A history action triggered another native open.");
    const openedByUser = readers();
    assert.equal(openedByUser.length, 2);
    // 重载后只观察高亮和原生调用，不能通过点击行或手工写入选择来替代恢复。
    fs.writeFileSync(signal, "reload");
    await waitForEvent("ready", 2);
    await findFrame(context, frame => frame.locator(target + ".active").isVisible(), host);
    await waitForEvent("native", 2);
    assert.deepEqual(routes(), [...expected, ...expected], "Expected one automatic native open for the highlighted row.");
    fs.writeFileSync(signal, "refresh");
    await waitForEvent("refreshed");
    await delay(500);
    assert.deepEqual(routes(), [...expected, ...expected], "Refreshing the sidebar triggered another native open.");
    assert.deepEqual(readers(), openedByUser, "Restoring a session opened an extra history or memory reader.");
    console.log("Native click and reload restore the same conversation once each. History and memory open independently.");
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (host.exitCode === null && host.signalCode === null) {
      const exited = new Promise(resolve => { host.once("exit", resolve); });
      host.kill();
      const fallback = setTimeout(() => host.kill("SIGKILL"), 3000);
      fallback.unref();
      await exited;
      clearTimeout(fallback);
    }
    clearTimeout(watchdog);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
