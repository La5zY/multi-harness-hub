// 验证侧聊附件命令、备用投递和失败反馈
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// 用真实临时文件和可控的 VS Code 命令模拟原生接收、异常与剪贴板故障，不打开编辑器或读取用户配置。
function createFixture(t, { execute, clipboardError, availableCommands = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-attachment-feedback-"));
  const filePaths = ["diagram.png", "report.pdf", "notes.docx"].map(name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `fixture: ${name}`);
    return file;
  });
  const commands = [];
  const copies = [];
  const messages = [];
  const vscode = {
    Uri: { file: fsPath => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` }) },
    commands: {
      async executeCommand(command, ...args) {
        commands.push({ command, args });
        return execute?.(command, ...args);
      },
      async getCommands() { return availableCommands; },
    },
    window: {
      onDidCloseTerminal: () => ({ dispose() {} }),
      setStatusBarMessage: message => messages.push(message),
      showWarningMessage: message => messages.push(message),
      showErrorMessage: message => messages.push(message),
    },
    workspace: {
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
    },
    env: {
      clipboard: {
        async writeText(value) {
          if (clipboardError) throw clipboardError;
          copies.push(value);
        },
      },
    },
  };
  const modulePath = require.resolve("../../src/services/workspaceBridge");
  const previousModule = require.cache[modulePath];
  const originalLoad = Module._load;
  let WorkspaceBridge;
  try {
    delete require.cache[modulePath];
    Module._load = function (request, parent, isMain) {
      if (request === "vscode") return vscode;
      const loaded = originalLoad.call(this, request, parent, isMain);
      return request === "../core/mcpSync" ? { ...loaded, resolveConfigPaths: () => ({ hubStateDir: dir }) } : loaded;
    };
    ({ WorkspaceBridge } = require(modulePath));
  } finally {
    Module._load = originalLoad;
    if (previousModule) require.cache[modulePath] = previousModule;
    else delete require.cache[modulePath];
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = new WorkspaceBridge();
  t.after(() => bridge.dispose());
  return { bridge, dir, filePaths, commands, copies, messages, vscode };
}

test("Codex command completion reports dispatch without inventing an attachment acknowledgement", async t => {
  const fixture = createFixture(t);
  const paths = fixture.filePaths.slice(0, 2);
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: paths });
  assert.equal(result.ok, true);
  assert.equal(result.status, "dispatched");
  assert.equal(result.count, 2);
  assert.equal(result.dispatchedCount, 2);
  assert.equal(result.confirmedCount, 0);
  assert.equal(result.attachedCount, 0);
  assert.equal(result.copiedCount, 0);
  assert.equal(result.via, "chatgpt.addFileToThread");
  assert.deepEqual(result.paths, paths);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(fixture.commands.map(item => [item.command, item.args[0].scheme, item.args[0].fsPath]),
    paths.map(file => ["chatgpt.addFileToThread", "file", file]));
  assert.deepEqual(fixture.copies, []);
  assert.match(fixture.messages[0], /check the chat input/);
  assert.doesNotMatch(fixture.messages[0], /attached|uploaded/i);
});

test("An undocumented truthy Codex return is still not a native delivery acknowledgement", async t => {
  const fixture = createFixture(t, { execute: async () => true });
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths });
  assert.equal(result.status, "dispatched");
  assert.equal(result.confirmedCount, 0);
  assert.equal(result.attachedCount, 0);
});

test("a negative receipt or a changed path between requests cannot be reported as a successful dispatch", async t => {
  const f = createFixture(t, { execute() {
    fs.writeFileSync(f.filePaths[1], "replacement content");
    return false;
  } });
  const result = await f.bridge.attachFilesToSideChat({ filePaths: f.filePaths.slice(0, 2) });
  assert.equal(result.status, "failed");
  assert.match(result.failures[0].error, /rejected/);
  assert.match(result.failures[1].error, /changed/);
  assert.equal(f.commands.length, 1);
  for (const targetHarness of ["claude", "antigravity"]) {
    const refusal = createFixture(t, { availableCommands: ["antigravity.addFileToChat"], execute: () => ({ ok: false }) });
    const declined = await refusal.bridge.attachFilesToSideChat({ targetHarness, filePaths: refusal.filePaths });
    assert.equal(declined.status, "failed");
    assert.equal(refusal.copies.length, 0);
  }
});

test("Codex rejection preserves every file error and never silently replaces upload with clipboard", async t => {
  const fixture = createFixture(t, {
    execute: async (_command, uri) => { throw new Error(`webview rejected ${path.basename(uri.fsPath)}`); },
  });
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "codex" });
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.count, 0);
  assert.equal(result.confirmedCount, 0);
  assert.equal(result.via, "chatgpt.addFileToThread");
  assert.deepEqual(result.failures, fixture.filePaths.map(file => ({
    path: file, error: `webview rejected ${path.basename(file)}`,
  })));
  assert.equal(fixture.commands.length, 3);
  assert.deepEqual(fixture.copies, []);
  assert.match(result.error, /webview rejected report\.pdf/);
  assert.match(result.error, /retry the failed files/);
  assert.match(fixture.messages[0], /Could not send/);
});

test("Partial Codex dispatch continues remaining files while preserving failures and compatible paths", async t => {
  const fixture = createFixture(t, {
    execute: async (_command, uri) => {
      if (uri.fsPath.endsWith("report.pdf")) throw "Codex is not ready";
    },
  });
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "codex" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "partial");
  assert.equal(result.count, 2);
  assert.equal(result.dispatchedCount, 2);
  assert.equal(result.confirmedCount, 0);
  assert.deepEqual(result.paths, fixture.filePaths);
  assert.deepEqual(result.failures, [{ path: fixture.filePaths[1], error: "Codex is not ready" }]);
  assert.equal(fixture.commands.length, 3);
  assert.match(result.error, /Codex is not ready/);
  assert.match(fixture.messages[0], /1 failed/);
  assert.deepEqual(fixture.copies, []);
});

test("Missing or empty attachment selection has no command or clipboard side effect", async t => {
  const fixture = createFixture(t);
  for (const filePaths of [[], [path.join(fixture.dir, "missing.pdf")]]) {
    const result = await fixture.bridge.attachFilesToSideChat({ filePaths, targetHarness: "codex" });
    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(result.count, 0);
    assert.equal(result.confirmedCount, 0);
    assert.match(result.error, /existing local file/);
  }
  assert.deepEqual(fixture.commands, []);
  assert.deepEqual(fixture.copies, []);
});

test("Claude still receives its native URI collection without a Codex command or clipboard fallback", async t => {
  const fixture = createFixture(t);
  fixture.filePaths[1] = path.join(fixture.dir, "report #2.pdf");
  fs.writeFileSync(fixture.filePaths[1], "second report");
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "claude" });
  assert.equal(result.ok, true);
  assert.equal(result.count, 3);
  assert.equal(result.via, "claude-vscode.addToChat");
  assert.equal(fixture.commands.length, 1);
  assert.equal(fixture.commands[0].command, "claude-vscode.addToChat");
  assert.equal(fixture.commands[0].args[0].fsPath, fixture.filePaths[0]);
  assert.deepEqual(fixture.commands[0].args[1].map(uri => uri.fsPath), fixture.filePaths);
  assert.deepEqual(fixture.copies, []);
});

test("Antigravity clipboard-only fallback is explicitly copied and retains its existing focus behavior", async t => {
  const fixture = createFixture(t);
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "antigravity" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "copied");
  assert.equal(result.via, "clipboard");
  assert.equal(result.attachedCount, 0);
  assert.equal(result.copiedCount, 3);
  assert.deepEqual(fixture.copies, [fixture.filePaths.map(file => `@${file}`).join(" ")]);
  assert.deepEqual(fixture.commands.map(item => item.command), ["antigravity.panel.focus"]);
});

test("Antigravity native delivery leaves the existing clipboard untouched", async t => {
  const fixture = createFixture(t, {
    availableCommands: ["antigravity.addFileToChat"],
  });
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "antigravity" });
  assert.equal(result.ok, true);
  assert.equal(result.count, 3);
  assert.equal(result.attachedCount, 3);
  assert.equal(result.via, "antigravity.addFileToChat");
  assert.equal(result.copiedCount, 0);
  assert.deepEqual(fixture.copies, []);
  assert.deepEqual(fixture.commands.map(item => item.command), ["antigravity.addFileToChat", "antigravity.panel.focus"]);
});

test("Antigravity reports each undelivered folder when clipboard fallback fails", async t => {
  const f = createFixture(t, {
    availableCommands: ["antigravity.addFileToChat"],
    clipboardError: new Error("clipboard unavailable"),
  });
  const folders = ["one", "two"].map(name => path.join(f.dir, name));
  for (const folder of folders) fs.mkdirSync(folder);
  const result = await f.bridge.attachFilesToSideChat({ filePaths: [folders[0], f.filePaths[1], folders[1]], targetHarness: "antigravity" });
  assert.equal(result.status, "partial");
  assert.equal(result.dispatchedCount, 1);
  assert.deepEqual(result.failures, folders.map(path => ({ path, error: "clipboard unavailable" })));
});

test("clipboard mentions preserve Windows separators and quote each spaced path independently", () => {
  const { attachmentMention } = require("../../src/core/attachmentFiles");
  const file = String.raw`C:\Users\Project Files\需求 1.pdf`;
  const folder = String.raw`D:\Projects\my docs`;
  assert.equal([file, folder, "/tmp/test"].map(attachmentMention).join(" "), `@"${file}" @"${folder}" @/tmp/test`);
  assert.equal(attachmentMention('/tmp/a "draft"\nfile'), '@' + JSON.stringify('/tmp/a "draft"\nfile'));
});

test("Antigravity sends only files natively and quotes folder references containing spaces", async t => {
  const f = createFixture(t, { availableCommands: ["antigravity.addFileToChat"] });
  const folder = path.join(f.dir, "my docs");
  fs.mkdirSync(folder);
  const file = f.filePaths[1];
  const result = await f.bridge.attachFilesToSideChat({ filePaths: [file, folder], targetHarness: "antigravity" });
  assert.deepEqual([result.ok, result.count, result.attachedCount, result.copiedCount], [true, 1, 1, 1]);
  assert.equal(result.via, "antigravity.addFileToChat+clipboard");
  assert.deepEqual(f.commands[0].args[1].map(uri => uri.fsPath), [file]);
  assert.deepEqual(f.copies, [`@"${folder}"`]);
  assert.match(f.messages[0], /Sent 1 file reference.*Copied 1 @path\(s\)/);
});

test("Antigravity retries focus on command failure and reports whether copying succeeded", async t => {
  for (const clipboardError of [null, Error("clipboard unavailable")]) {
    const f = createFixture(t, {
      clipboardError, availableCommands: ["antigravity.addFileToChat"],
      execute() { throw Error("Command unavailable"); },
    });
    const file = path.join(f.dir, "my doc.md");
    fs.writeFileSync(file, "# Doc");
    const folder = path.join(f.dir, "docs");
    fs.mkdirSync(folder);
    const result = await f.bridge.attachFilesToSideChat({ filePaths: [file, folder], targetHarness: "antigravity" });
    assert.deepEqual([result.ok, result.attachedCount, result.copiedCount], [!clipboardError, 0, clipboardError ? 0 : 2]);
    assert.deepEqual(f.commands.map(c => c.command),
      ["antigravity.addFileToChat", "antigravity.panel.focus", "antigravity.agentSidePanelView.focus"]);
    if (!clipboardError) assert.ok(f.copies[0].startsWith(`@"${file}"`));
  }
});

test("Finder bytes with parent segments stay inside staging before Codex dispatch", async t => {
  const f = createFixture(t);
  const bytes = Buffer.from("%PDF-1.7 test");
  const result = await f.bridge.attachFilesToSideChat({
    uploadedEntries: [{ relPath: "../../spec notes.pdf", base64: bytes.toString("base64") }],
    targetHarness: "codex",
  });
  assert.deepEqual([result.ok, result.count, f.commands.length], [true, 1, 1]);
  assert.equal(f.commands[0].command, "chatgpt.addFileToThread");
  const staged = f.commands[0].args[0].fsPath;
  assert.ok(staged.startsWith(path.join(f.dir, "staged-attachments") + path.sep));
  assert.equal(path.basename(staged), "spec notes.pdf");
  assert.deepEqual(fs.readFileSync(staged), bytes);
});

test("keeps distinct same-name files and reports missing paths and staging failures", async t => {
  const f = createFixture(t);
  const missing = path.join(f.dir, "missing.xlsx");
  const result = await f.bridge.attachFilesToSideChat({
    filePaths: [missing], uploadedEntries: [
      { rootIndex: 0, relPath: "notes.pdf", base64: "YQ==" },
      { rootIndex: 1, relPath: "notes.pdf", base64: "Yg==" },
      { rootIndex: 2, relPath: "incomplete.docx" },
    ],
  });
  assert.equal(result.status, "partial");
  assert.equal(result.dispatchedCount, 2);
  assert.deepEqual(result.paths.map(p => fs.readFileSync(p, "utf8")), ["a", "b"]);
  assert.deepEqual(result.failures.map(failure => failure.path), [missing, "incomplete.docx"]);
});

test("a staging directory error reports every affected document", async t => {
  const f = createFixture(t);
  fs.writeFileSync(path.join(f.dir, "staged-attachments"), "fixture");
  const result = await f.bridge.attachFilesToSideChat({
    uploadedEntries: ["report.pdf", "deck.pptx"].map(relPath => ({ relPath, base64: "YQ==" })),
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.failures.map(failure => failure.path), ["report.pdf", "deck.pptx"]);
  assert.equal(f.commands.length, 0);
});

test("the receiver verifies file URI bytes, keeps matching paths and stages the actual drop otherwise", async t => {
  const { deliverSideChatDrop } = require("../../src/services/sideChatAttachments");
  const f = createFixture(t);
  const files = [f.filePaths[1], f.filePaths[2], path.join(f.dir, "unmounted.pptx")];
  const input = [fs.readFileSync(files[0]), Buffer.from("new bytes"), Buffer.from("browser-only")];
  const pathCopies = files.map((file, i) => ({
    path: file, relPath: path.basename(file), base64: input[i].toString("base64"), rootIndex: i,
  }));
  const notice = message => assert.fail(message);
  await deliverSideChatDrop({ window: { showErrorMessage: notice, showWarningMessage: notice } }, f.bridge, null, "codex",
    { filePaths: files, pathCopies });
  const sent = f.commands.map(c => c.args[0].fsPath);
  assert.deepEqual(sent.map(p => fs.readFileSync(p)), input);
  assert.equal(sent[0], files[0]);
  assert.notEqual(sent[1], files[1]);
  assert.equal(fs.readFileSync(files[1], "utf8"), "fixture: notes.docx");
});

test("a stat-able unreadable file cannot masquerade as a sent reference and usable browser bytes provide recovery", async t => {
  const f = createFixture(t);
  const blocked = f.filePaths[1];
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    if (file === blocked) throw Object.assign(Error("fixture permission denied"), { code: "EACCES" });
    return open(file, ...args);
  });
  const denied = await f.bridge.attachFilesToSideChat({ filePaths: [blocked] });
  assert.equal(denied.status, "failed");
  assert.match(denied.failures[0].error, /permission denied/);
  assert.equal(f.commands.length, 0);
  const recovered = await f.bridge.attachFilesToSideChat({ filePaths: [blocked],
    pathCopies: [{ path: blocked, relPath: "report.pdf", rootIndex: 0, base64: "YQ==" }] });
  assert.equal(recovered.status, "dispatched");
  assert.equal(f.commands.length, 1);
  assert.equal(fs.readFileSync(recovered.paths[0], "utf8"), "a");
});

test("a backslash in a Finder file name is a literal POSIX character", { skip: process.platform === "win32" }, async t => {
  const f = createFixture(t);
  const name = "Slides\\Design.pptx";
  const result = await f.bridge.attachFilesToSideChat({ uploadedEntries: [{ rootIndex: 0, relPath: name, base64: "Yg==" }] });
  assert.equal(path.basename(result.paths[0]), name);
  assert.equal(fs.readFileSync(result.paths[0], "utf8"), "b");
});

test("same-name files that diverge after 64 KiB retain their dropped bytes, including empty files", async t => {
  const f = createFixture(t);
  const paths = [f.filePaths[1], f.filePaths[2]];
  const contents = [Buffer.alloc(65537, 65), Buffer.alloc(0)];
  fs.writeFileSync(paths[0], contents[0]);
  contents[0][65536] = 66;
  fs.writeFileSync(paths[1], contents[1]);
  const result = await f.bridge.attachFilesToSideChat({ filePaths: paths, pathCopies: paths.map((file, index) => ({
    path: file, rootIndex: index, relPath: path.basename(file), base64: contents[index].toString("base64"),
  })) });
  assert.equal(result.dispatchedCount, 2);
  assert.ok(result.paths.includes(paths[1]));
  assert.ok(!result.paths.includes(paths[0]));
  assert.deepEqual(fs.readFileSync(result.paths.find(p => p !== paths[1])), contents[0]);
});

test("a chat switch during staging or between Codex commands stops remaining requests", async t => {
  let current = false;
  const f = createFixture(t, { execute() { current = false; } });
  const send = () => f.bridge.attachFilesToSideChat({ filePaths: f.filePaths, isCurrentTarget: () => current });
  const refused = await send();
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /chat changed/);
  assert.equal(f.commands.length, 0);
  current = true;
  const result = await send();
  assert.equal(result.status, "partial");
  assert.equal(result.dispatchedCount, 1);
  assert.deepEqual(result.failures.map(item => item.path), f.filePaths.slice(1));
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.copies, []);
});

// 从实际宿主入口贯穿到原生命令，防止调用方绕过桥接层已有的逐文件校验。
test("picker, Explorer, sidebar drops and Nexus retry pin the live native chat before waiting", async t => {
  let active = "codex", focus = { sessionId: "A" };
  let onCommand = () => {};
  const f = createFixture(t, { execute: () => onCommand(), availableCommands: ["antigravity.addFileToChat"] });
  const load = Module._load;
  let AgentSessionsSidebarProvider, NexusDashboardController;
  try {
    Module._load = function (name, ...args) {
      if (name === "vscode") return f.vscode;
      return load.call(this, name, ...args);
    };
    ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
    ({ NexusDashboardController } = require("../../src/services/nexusDashboardPanel"));
  } finally { Module._load = load; }
  const registry = { resolveDefaultHarness: () => active, getLabel: h => h, detectFocusedSession: () => focus };
  const sidebar = new AgentSessionsSidebarProvider("", registry, f.bridge, () => active);
  sidebar._resolveEffectiveStorageDbPath = () => "";
  const nexus = new NexusDashboardController("", registry, f.bridge, () => active, null, null, () => sidebar);
  const files = f.filePaths.map(f.vscode.Uri.file);
  f.vscode.window.showOpenDialog = async () => { focus = { sessionId: "B" }; return files; };
  assert.equal((await sidebar.pickAndAttachFilesToSideChat()).status, "failed");
  f.vscode.window.showOpenDialog = async () => { active = "claude"; return files; };
  assert.equal((await sidebar.pickAndAttachFilesToSideChat()).status, "failed");
  f.vscode.window.showOpenDialog = async () => undefined;
  assert.equal((await sidebar.pickAndAttachFilesToSideChat()).cancelled, true);
  active = "codex";
  const resource = sidebar.pickAndAttachFilesToSideChat({ resourceUri: files[0] });
  focus = { sessionId: "C" };
  assert.equal((await resource).status, "failed");

  const retry = { type: "attachToSideChat", filePaths: f.filePaths, dragId: "f".repeat(32), offerRetry: true };
  f.vscode.window.showInformationMessage = async (_, action) => { focus = { sessionId: "D" }; return action; };
  await sidebar._handleMessage(retry);
  assert.equal(f.commands.length, 0);
  assert.equal(f.messages.filter(msg => msg.includes("chat changed")).length, 4);

  // 点击下一条后，宿主导航请求已发出，插件焦点日志可能仍显示上一条。
  const beforeLaunch = sidebar.pickAndAttachFilesToSideChat({ resourceUri: files[0] });
  sidebar._launchReqSeq = 1;
  assert.equal((await beforeLaunch).status, "failed");
  assert.equal(f.commands.length, 0);

  f.vscode.window.showOpenDialog = async () => files;
  onCommand = () => { focus = { sessionId: "E" }; };
  const partial = await sidebar.pickAndAttachFilesToSideChat();
  assert.equal(partial.status, "partial");
  assert.equal(partial.dispatchedCount, 1);
  assert.equal(f.commands.length, 1);
  onCommand = () => {};
  const begin = dropId => sidebar._handleMessage({ type: "beginSideChatDrop", dropId, targetHarness: "claude", explicitHarness: true });
  const end = dropId => sidebar._handleMessage({ type: "attachToSideChat", dropId, targetHarness: "claude", filePaths: f.filePaths });
  await begin("one");
  focus = { isHomeScreen: true, focusedAt: 17 };
  await begin("two");
  await end("two");
  await end("one");
  await end("two");
  assert.deepEqual(f.commands.map(c => c.command), ["chatgpt.addFileToThread", "claude-vscode.addToChat"]);
  active = "antigravity";
  assert.equal((await sidebar.pickAndAttachFilesToSideChat({ resourceUri: files[0] })).status, "dispatched");
  assert.equal(f.commands[2].command, "antigravity.addFileToChat");

  active = "codex";
  f.commands.length = 0;
  const multi = await sidebar.pickAndAttachFilesToSideChat({ resourceUri: files[2], selectedUris: files });
  assert.equal(multi.dispatchedCount, 3);
  assert.deepEqual(f.commands.map(c => c.args[0].fsPath), f.filePaths);
  f.commands.length = 0;
  const remote = { scheme: "vscode-remote", authority: "ssh-remote+host", fsPath: f.filePaths[0] };
  const nonlocal = { scheme: "file", authority: "server", fsPath: f.filePaths[1] };
  const refused = await sidebar.pickAndAttachFilesToSideChat({ resourceUri: remote });
  assert.equal(refused.status, "failed");
  assert.equal(f.commands.length, 0);
  f.vscode.window.showOpenDialog = async () => [remote, files[2], nonlocal];
  const mixed = await sidebar.pickAndAttachFilesToSideChat();
  assert.deepEqual([mixed.status, mixed.dispatchedCount, mixed.failures.length], ["partial", 1, 2]);
  assert.deepEqual(f.commands.map(c => c.args[0].fsPath), [f.filePaths[2]]);
});

test("a switch during the native command does not copy stale paths or steal focus", async t => {
  for (const targetHarness of ["claude", "antigravity"]) {
    let current = true;
    const f = createFixture(t, {
      availableCommands: ["antigravity.addFileToChat"],
      execute() { current = false; if (targetHarness === "claude") throw new Error("command unavailable"); },
    });
    const result = await f.bridge.attachFilesToSideChat({ targetHarness, filePaths: f.filePaths, isCurrentTarget: () => current });
    assert.equal(result.status, targetHarness === "claude" ? "failed" : "dispatched");
    assert.equal(f.commands.length, 1);
    assert.deepEqual(f.copies, []);
  }
});

// 读取本地预览不应发消息。覆盖同名文件、重复确认、跨会话和切换后的回看。
test("preview binds the selected bytes and target, confirms once and never trusts a path supplied by the page", async t => {
  const { deliverSideChatDrop } = require("../../src/services/sideChatAttachments");
  const f = createFixture(t);
  const panelEvents = [];
  const item = { show() {}, hide() {}, dispose() {} };
  let onMessage;
  f.vscode.StatusBarAlignment = { Right: 2 };
  f.vscode.ViewColumn = { Active: -1 };
  f.vscode.window.createStatusBarItem = () => item;
  f.vscode.window.createWebviewPanel = (_type, _label, show, options) => {
    assert.equal(show.preserveFocus, true);
    assert.deepEqual(options.localResourceRoots, []);
    let dispose;
    return { onDidDispose(fn) { dispose = fn; }, dispose() { dispose(); },
      webview: { onDidReceiveMessage(fn) { onMessage = fn; }, postMessage(m) { panelEvents.push(m); } } };
  };
  let active = true;
  const fp = path.join(f.dir, "review.txt");
  fs.writeFileSync(fp, "first");
  const preview = () => deliverSideChatDrop(f.vscode, f.bridge, null, "codex",
    { previewOnly: true, filePaths: [fp] }, () => active);
  const confirm = () => onMessage({ action: "confirm", index: 0, path: f.filePaths[0] });
  assert.equal((await preview()).status, "preview");
  await onMessage({ action: "preview", index: -1 });
  assert.equal(panelEvents.length, 0);
  await onMessage({ action: "preview", index: 0, path: f.filePaths[0] });
  assert.equal(panelEvents[0].text, "first");
  assert.equal(f.commands.length, 0);
  fs.renameSync(fp, fp + ".old");
  fs.writeFileSync(fp, "again");
  await onMessage({ action: "preview", index: 0 });
  assert.match(panelEvents[1].text, /File changed/);
  await confirm();
  assert.match(f.messages.at(-1), /files changed after preview/);
  await preview();
  active = false;
  await confirm();
  assert.match(f.messages.at(-1), /chat changed/);
  assert.equal(f.commands.length, 0);
  active = true;
  await preview();
  await Promise.all([confirm(), confirm()]);
  assert.deepEqual(f.commands.map(c => c.args[0].fsPath), [fp]);
  assert.equal(item.command, "harnessHub.previewAttachments");
  f.bridge.attachmentPreviews.openLatest();
  await confirm();
  active = false;
  f.bridge.attachmentPreviews.openLatest();
  assert.match(f.messages.at(-1), /chat changed/);
  assert.equal(f.bridge.attachmentPreviews.openLatest(), false);
  assert.equal(f.commands.length, 1);
});

test("preview reads bounded text, binary headers, images and directories without opening an application", async t => {
  const { readAttachmentPreview } = require("../../src/services/attachmentPreviews");
  const { prepareAttachmentFiles } = require("../../src/core/attachmentFiles");
  const f = createFixture(t);
  const text = path.join(f.dir, "large.txt"), bytes = path.join(f.dir, "bytes.bin");
  fs.writeFileSync(text, "word".repeat(10000));
  fs.writeFileSync(bytes, Buffer.alloc(8192));
  fs.writeFileSync(f.filePaths[0], Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRocAAAAASUVORK5CYII=", "base64"));
  const { files } = await prepareAttachmentFiles({ filePaths: [text, bytes, f.filePaths[0], f.dir] });
  const read = name => readAttachmentPreview(files.get(name), new AbortController().signal);
  assert.match((await read(text)).text, /first 32 KiB/);
  assert.ok((await read(bytes)).text.length < 280);
  assert.ok((await read(f.filePaths[0])).url.startsWith("data:image/png;base64,"));
  assert.match((await read(f.dir)).text, /bytes.bin/);
  assert.equal(f.commands.length, 0);
});

test("media playback requires a click and uses the installed VS Code editor for each format", async t => {
  const f = createFixture(t);
  const { prepareAttachmentFiles } = require("../../src/core/attachmentFiles");
  const types = ["voice.wav", "talk.webm", "report.pdf", "track.flac", "notes.txt"];
  const filePaths = types.map(name => path.join(f.dir, name));
  filePaths.forEach(fp => fs.writeFileSync(fp, "stub"));
  const { files } = await prepareAttachmentFiles({filePaths});
  let act;
  const opened = [];
  f.vscode.ViewColumn = { Active: -1 };
  f.vscode.env.openExternal = uri => { opened.push(uri.fsPath); return true; };
  f.vscode.extensions = { getExtension: id => id === "vscode.pdf-preview" };
  f.vscode.window.createWebviewPanel = () => ({
    onDidDispose() {}, dispose() {}, webview: { onDidReceiveMessage(fn) { act = fn; }, postMessage() {} },
  });
  f.bridge.attachmentPreviews.open({ files, label:"Synthetic" });
  await act({action:"preview",index:0});
  assert.equal(f.commands.length, 0);
  assert.equal(opened.length, 0);
  for (let index=0; index<5; index++) await act({action:"editor",index});
  assert.deepEqual(f.commands.map(c => [c.command, c.args[1]]), [
    ["vscode.openWith","vscode.audioPreview"], ["vscode.openWith","vscode.videoPreview"],
    ["vscode.openWith","vscode.pdfPreview"],
  ]);
  await act({action:"open",index:3});
  await act({action:"open",index:4});
  assert.deepEqual(opened, [filePaths[3]]);
});

// 仅生成内存 ZIP，混合普通存储与 deflate，适用于没有 Office 或 Quick Look 的 CI 主机。
test("Office excerpts load only bounded document parts, ignore unreferenced strings and reject invalid archives", async () => {
  const zlib = require("node:zlib");
  const { officeExcerpt } = require("../../src/services/attachmentPreviews");
  const signal = new AbortController().signal;
  function archive(parts) {
    const records = [], directory = [];
    let offset=0;
    for (const [filename, value, method=8] of parts) {
      const name = Buffer.from(filename), xml = Buffer.from(value);
      const raw = method ? zlib.deflateRawSync(xml) : xml;
      const local = Buffer.alloc(30), central = Buffer.alloc(46);
      local.writeUInt32LE(0x04034b50);
      local.writeUInt16LE(method,8);
      local.writeUInt32LE(zlib.crc32?.(xml) || 0,14);
      local.writeUInt32LE(raw.length,18);
      local.writeUInt32LE(xml.length,22);
      local.writeUInt16LE(name.length,26);
      central.writeUInt32LE(0x02014b50);
      local.copy(central,6,4);
      central.writeUInt32LE(offset,42);
      records.push(local,name,raw);
      directory.push(central,name);
      offset+=local.length+name.length+raw.length;
    }
    const end=Buffer.alloc(22), list=Buffer.concat(directory);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(parts.length,8);
    end.writeUInt16LE(parts.length,10);
    end.writeUInt32LE(list.length,12);
    end.writeUInt32LE(offset,16);
    return Buffer.concat([...records,list,end]);
  }
  const word = ["word/document.xml","<w:t>附件 &amp; names</w:t>"];
  const slide = n => ["ppt/slides/slide"+n+".xml","<a:t>Slide "+n+"</a:t>",0];
  assert.equal(await officeExcerpt(archive([word]),".docx",signal),"附件 & names");
  assert.equal(await officeExcerpt(archive([slide(4),slide(2),slide(1)]),".pptx",signal),"Slide 1\nSlide 2");
  const book = archive([["xl/sharedStrings.xml","<si><t>secret</t></si><si><t>visible</t></si>"],
    ["xl/worksheets/sheet1.xml",'<c t="s"><v>1</v></c><c><v>19</v></c>']]);
  assert.equal(await officeExcerpt(book,".xlsx",signal),"visible\n19");
  for (const bytes of [archive([word,word]), archive([word]).subarray(0,-3),
    archive([["word/document.xml","A".repeat(1024*1024+1)]])]) {
    assert.equal(await officeExcerpt(bytes,".docx",signal),"");
  }
});

test("B2 C3/C4: mixed direct+staged ordering, multi-batch drop queue, cancel staging cleanup, and whitespace-only preview", async t => {
  const { prepareAttachmentFiles, cleanupStagedAttachmentBatch } = require("../../src/core/attachmentFiles");
  const { readAttachmentPreview, AttachmentPreviews } = require("../../src/services/attachmentPreviews");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b2-attach-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) Mixed staged (stale disk bytes) + direct path + uploadedEntry preserves exact original input order
  const fileA = path.join(tmp, "first-modified.txt");
  const fileB = path.join(tmp, "second-direct.txt");
  fs.writeFileSync(fileA, "disk-replaced-A", "utf8");
  fs.writeFileSync(fileB, "direct-B", "utf8");
  const prep = await prepareAttachmentFiles({
    filePaths: [fileA, fileB],
    pathCopies: [{ path: fileA, relPath: "first-modified.txt", base64: Buffer.from("browser-bytes-A").toString("base64") }],
    uploadedEntries: [{ relPath: "third-uploaded.txt", base64: Buffer.from("uploaded-C").toString("base64") }],
    stateDir: tmp,
  });
  assert.equal(prep.resolvedPaths.length, 3);
  assert.equal(path.basename(prep.resolvedPaths[0]), "first-modified.txt");
  assert.equal(fs.readFileSync(prep.resolvedPaths[0], "utf8"), "browser-bytes-A");
  assert.equal(prep.resolvedPaths[1], fileB);
  assert.equal(path.basename(prep.resolvedPaths[2]), "third-uploaded.txt");
  assert.ok(prep.stagedBatchDir);

  // 2) cleanupStagedAttachmentBatch removes ONLY untouched files in this batch, keeping sent files & source originals intact
  const keepOne = new Set([prep.resolvedPaths[0]]);
  await cleanupStagedAttachmentBatch(prep.stagedBatchDir, keepOne);
  assert.equal(fs.existsSync(prep.resolvedPaths[0]), true, "sent staged file must stay intact");
  assert.equal(fs.existsSync(prep.resolvedPaths[2]), false, "untouched staged file must be removed");
  assert.equal(fs.existsSync(fileA), true, "external source original must stay intact");
  await cleanupStagedAttachmentBatch(prep.stagedBatchDir);
  assert.equal(fs.existsSync(prep.stagedBatchDir), false, "full cancel removes entire newly staged batch dir");

  // 3) Preview panel closed without confirm triggers onCancel cleanup; whitespace-only file shows clear blank indicator
  const blankFile = path.join(tmp, "blank.txt");
  const emptyFile = path.join(tmp, "empty.txt");
  fs.writeFileSync(blankFile, "  \t\r\n  ", "utf8");
  fs.writeFileSync(emptyFile, "", "utf8");
  const blankStat = fs.statSync(blankFile);
  const emptyStat = fs.statSync(emptyFile);
  const blankPreview = await readAttachmentPreview(
    { path: blankFile, size: blankStat.size, folder: false, stamp: [blankStat.dev, blankStat.ino, blankStat.size, blankStat.mtimeMs, blankStat.ctimeMs].join(":") },
    new AbortController().signal
  );
  assert.match(blankPreview.text, /Blank file \(whitespace only/i);
  assert.ok(blankPreview.text.includes("  \t\r\n  "));
  const emptyPreview = await readAttachmentPreview(
    { path: emptyFile, size: emptyStat.size, folder: false, stamp: [emptyStat.dev, emptyStat.ino, emptyStat.size, emptyStat.mtimeMs, emptyStat.ctimeMs].join(":") },
    new AbortController().signal
  );
  assert.equal(emptyPreview.text, "Empty file");

  let disposeCb;
  let cancelCalled = false;
  const mockVscode = {
    ViewColumn: { Active: 1 },
    window: {
      createWebviewPanel: () => ({
        webview: { html: "", onDidReceiveMessage: () => {}, postMessage: async () => true },
        onDidDispose: (fn) => { disposeCb = fn; },
        dispose: () => {},
      }),
    },
  };
  const previews = new AttachmentPreviews(mockVscode);
  previews.open({
    files: new Map([[blankFile, { path: blankFile, size: blankStat.size, folder: false }]]),
    label: "Codex",
    failures: [],
    confirm: async () => {},
    onCancel: () => { cancelCalled = true; },
  });
  disposeCb();
  assert.equal(cancelCalled, true, "closing preview panel without confirming must invoke onCancel");

  // 4) SideChatDropzoneProvider serializes overlapping deliveries strictly in arrival order (first slow batch finishes before second fast batch)
  const Module = require("node:module");
  const origLoad = Module._load;
  const deliveredOrder = [];
  const stubVscode = {
    Uri: { joinPath: (...p) => p.join("/"), file: (f) => ({ scheme: "file", fsPath: f }) },
    window: { showErrorMessage: () => {}, showWarningMessage: () => {}, setStatusBarMessage: () => {} },
    commands: { executeCommand: async () => true },
  };
  const dropzonePath = require.resolve("../../src/services/sideChatDropzoneProvider");
  delete require.cache[dropzonePath];
  let SideChatDropzoneProvider;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? stubVscode : origLoad.call(this, name, ...args);
    };
    ({ SideChatDropzoneProvider } = require(dropzonePath));
  } finally {
    Module._load = origLoad;
    t.after(() => { delete require.cache[dropzonePath]; });
  }
  const provider = new SideChatDropzoneProvider({
    harnessId: "codex",
    extensionUri: "/ext",
    registry: { get: () => null },
    bridge: {
      attachFilesToSideChat: async ({ uploadedEntries }) => {
        const txt = Buffer.from(uploadedEntries[0].base64, "base64").toString("utf8");
        if (txt === "batch-1-first") await new Promise((r) => setTimeout(r, 40));
        deliveredOrder.push(txt);
        return { ok: true, status: "dispatched", count: 1, dispatchedCount: 1, failures: [] };
      },
      attachmentPreviews: { record: () => {}, open: () => {} },
    },
  });
  provider._view = { visible: true, title: "", webview: { postMessage: async () => true } };
  provider._captureAttachmentTarget = () => () => true;
  await provider._handleMessage({ type: "setDropzoneState", mode: "idle", dropReceived: true, dropId: 1 });
  await provider._handleMessage({ type: "setDropzoneState", mode: "idle", dropReceived: true, dropId: 2 });
  const p1 = provider._handleMessage({
    type: "attachDroppedFiles",
    dropId: 1,
    entries: [{ relPath: "report.csv", base64: Buffer.from("batch-1-first").toString("base64") }],
  });
  const p2 = provider._handleMessage({
    type: "attachDroppedFiles",
    dropId: 2,
    entries: [{ relPath: "report.csv", base64: Buffer.from("batch-2-second").toString("base64") }],
  });
  await Promise.all([p1, p2]);
  assert.deepEqual(deliveredOrder, ["batch-1-first", "batch-2-second"], "overlapping batches must deliver strictly in drop order");
});

test("B2-2 C3/C4: preview cancel preserves user sibling files and cross-batch reused staged files across all 3 harnesses, and preview-confirm serializes with subsequent direct drops", async t => {
  const { prepareAttachmentFiles, cleanupStagedAttachmentBatch, markStagedAttachmentReferenced } = require("../../src/core/attachmentFiles");
  const { deliverSideChatDrop, getSerialQueueFor } = require("../../src/services/sideChatAttachments");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b22-attach-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) User saves a sibling file inside the revealed staged folder -> closing preview removes ONLY Hub's unmodified staged file and preserves sibling!
  const prepSib = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "first.txt", base64: Buffer.from("source-first").toString("base64") }],
    stateDir: tmp,
  });
  const stagedFirst = prepSib.resolvedPaths[0];
  const userCopy = path.join(path.dirname(stagedFirst), "user-copy.txt");
  fs.writeFileSync(userCopy, "user-saved-sibling", "utf8");
  await cleanupStagedAttachmentBatch(prepSib.stagedBatchDir);
  assert.equal(fs.existsSync(stagedFirst), false, "unreferenced unmodified staged file should be cleaned up");
  assert.equal(fs.readFileSync(userCopy, "utf8"), "user-saved-sibling", "user sibling file must NEVER be deleted");

  // 2) Cross-batch staged file reused by Codex / Claude / Antigravity survives original preview cancellation
  for (const harness of ["codex", "claude", "antigravity"]) {
    const prepReused = await prepareAttachmentFiles({
      uploadedEntries: [{ rootIndex: 0, relPath: "first.txt", base64: Buffer.from(`source-${harness}`).toString("base64") }],
      stateDir: tmp,
    });
    const reusedPath = prepReused.resolvedPaths[0];
    // Simulate Batch 2 dispatching reusedPath via touchPath -> markStagedAttachmentReferenced
    markStagedAttachmentReferenced(reusedPath);
    await cleanupStagedAttachmentBatch(prepReused.stagedBatchDir);
    assert.equal(fs.existsSync(reusedPath), true, `${harness}: staged file referenced by another batch must survive preview cancel`);
    assert.equal(fs.readFileSync(reusedPath, "utf8"), `source-${harness}`);
  }

  // 3) Preview-confirm with slow reread (60ms) + direct drop 15ms later stay strictly in [first, second] order,
  //    while an open unconfirmed preview does NOT block a direct drop!
  for (const harness of ["codex", "claude", "antigravity"]) {
    const delivered = [];
    const openedBatches = [];
    const file1 = path.join(tmp, `${harness}-first.txt`);
    const file2 = path.join(tmp, `${harness}-second.txt`);
    const fileWhileOpen = path.join(tmp, `${harness}-while-open.txt`);
    fs.writeFileSync(file1, "first-body", "utf8");
    fs.writeFileSync(file2, "second-body", "utf8");
    fs.writeFileSync(fileWhileOpen, "while-open-body", "utf8");

    const mockVscode = {
      Uri: { file: (f) => ({ scheme: "file", fsPath: f }) },
      window: { showErrorMessage: () => {}, showWarningMessage: () => {}, setStatusBarMessage: () => {} },
    };
    const bridge = {
      attachmentPreviews: {
        open: (batch) => openedBatches.push(batch),
        record: () => {},
      },
      attachFilesToSideChat: async ({ filePaths, previewOnly, onPrepared }) => {
        const files = new Map(filePaths.map((p) => [p, { path: p, size: 10, folder: false, stamp: "s" }]));
        onPrepared?.(files, harness, "");
        if (previewOnly) return { ok: true, status: "preview", paths: filePaths, failures: [], dispatchedCount: 0 };
        if (filePaths[0] === file1) await new Promise((r) => setTimeout(r, 60));
        delivered.push(path.basename(filePaths[0]));
        return { ok: true, status: "dispatched", count: 1, dispatchedCount: 1, failures: [] };
      },
    };
    const enqueue = getSerialQueueFor(bridge, harness);
    // Open preview for file1
    await enqueue(() =>
      deliverSideChatDrop(mockVscode, bridge, {}, harness, { filePaths: [file1], previewOnly: true }, () => true, undefined, enqueue)
    );
    assert.equal(openedBatches.length, 1);
    // While preview is merely open (not yet confirmed), direct drop delivers immediately without blocking!
    await enqueue(() =>
      deliverSideChatDrop(mockVscode, bridge, {}, harness, { filePaths: [fileWhileOpen] }, () => true, undefined, enqueue)
    );
    assert.deepEqual(delivered, [path.basename(fileWhileOpen)]);

    // Now click Confirm on preview (slow 60ms) and 15ms later directly drop file2 -> file1 MUST deliver before file2!
    const confirmPromise = openedBatches[0].confirm();
    await new Promise((r) => setTimeout(r, 15));
    const directPromise = enqueue(() =>
      deliverSideChatDrop(mockVscode, bridge, {}, harness, { filePaths: [file2] }, () => true, undefined, enqueue)
    );
    await Promise.all([confirmPromise, directPromise]);
    assert.deepEqual(delivered, [
      path.basename(fileWhileOpen),
      path.basename(file1),
      path.basename(file2),
    ]);
  }
});

test("B2-3 C3: cross-process preview/sent references survive owner preview cancel and Day-8 expiry preserves edited, sibling, and legacy directories", async t => {
  const { execFileSync, spawn } = require("node:child_process");
  const { prepareAttachmentFiles, cleanupStagedAttachmentBatch } = require("../../src/core/attachmentFiles");
  const attachModulePath = require.resolve("../../src/core/attachmentFiles");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-b23-attach-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) Day-8 expiry in a separate process preserves user-edited staged file, user sibling notes, and unknown legacy dirs,
  //    while cleaning an abandoned unmodified unreferenced Day-8 batch!
  const prepEdited = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "first.txt", base64: Buffer.from("initial-v1").toString("base64") }],
    stateDir: tmp,
  });
  const editedFile = prepEdited.resolvedPaths[0];
  const siblingNotes = path.join(path.dirname(editedFile), "user-notes.txt");
  fs.writeFileSync(editedFile, "user-edited-bytes-v2", "utf8");
  fs.writeFileSync(siblingNotes, "user-saved-notes", "utf8");

  const prepAbandoned = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "abandoned.txt", base64: Buffer.from("abandoned").toString("base64") }],
    stateDir: tmp,
  });
  const abandonedFile = prepAbandoned.resolvedPaths[0];

  // Legacy unknown directory (no ledger entry) from an older Hub version
  const legacyDir = path.join(tmp, "staged-attachments", `${Date.now() - 10 * 24 * 60 * 60 * 1000}-legacy1`);
  fs.mkdirSync(path.join(legacyDir, "0"), { recursive: true });
  const legacyFile = path.join(legacyDir, "0", "old-user-file.txt");
  fs.writeFileSync(legacyFile, "keep-legacy", "utf8");

  // Run Day-8 new batch creation in a brand-new Node process with Date.now shifted +8 days
  const shiftMs = 8 * 24 * 60 * 60 * 1000;
  execFileSync(
    process.execPath,
    [
      "-e",
      `const [modulePath, stateDir, offset] = process.argv.slice(1);
       const orig = Date.now; Date.now = () => orig() + Number(offset);
       const { prepareAttachmentFiles } = require(modulePath);
       prepareAttachmentFiles({
         uploadedEntries: [{ rootIndex: 0, relPath: "day8.txt", base64: Buffer.from("d8").toString("base64") }],
         stateDir,
       }).then(() => process.exit(0));`,
      attachModulePath, tmp, String(shiftMs),
    ],
    { stdio: "pipe" }
  );
  assert.equal(fs.readFileSync(editedFile, "utf8"), "user-edited-bytes-v2", "Day-8 expiry in another process must preserve edited staged file");
  assert.equal(fs.readFileSync(siblingNotes, "utf8"), "user-saved-notes", "Day-8 expiry in another process must preserve user sibling file");
  assert.equal(fs.readFileSync(legacyFile, "utf8"), "keep-legacy", "Day-8 expiry must never recursively delete unknown legacy dirs");
  assert.equal(fs.existsSync(abandonedFile), false, "Day-8 expiry should still clean verified unmodified unreferenced staged file");

  // 2) Cross-process live preview pin: Process 2 keeps preview open -> Process 1 closes owner preview -> file survives!
  const prepLive = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "shared.txt", base64: Buffer.from("shared-live").toString("base64") }],
    stateDir: tmp,
  });
  const sharedLive = prepLive.resolvedPaths[0];
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const { pinStagedAttachmentPaths } = require(process.argv[1]);
       pinStagedAttachmentPaths([process.argv[2]], "other-window-preview");
       console.log("PINNED");
       setInterval(() => {}, 1000);`,
      attachModulePath, sharedLive,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", (d) => (String(d).includes("PINNED") ? resolve() : reject(new Error(String(d)))));
    child.once("error", reject);
  });
  await cleanupStagedAttachmentBatch(prepLive.stagedBatchDir);
  assert.equal(fs.readFileSync(sharedLive, "utf8"), "shared-live", "file pinned by another live process preview must survive owner preview cancel");
  child.kill("SIGKILL");

  // 3) Cross-process permanent ref (sent / receipt-lost / pending receipt): Process 2 marks referenced and exits -> Process 1 closes preview -> file survives!
  const prepSent = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "sent-other-proc.txt", base64: Buffer.from("sent-proc-2").toString("base64") }],
    stateDir: tmp,
  });
  const sentPath = prepSent.resolvedPaths[0];
  execFileSync(
    process.execPath,
    [
      "-e",
      `const { markStagedAttachmentReferenced } = require(process.argv[1]);
       markStagedAttachmentReferenced(process.argv[2]);`,
      attachModulePath, sentPath,
    ],
    { stdio: "pipe" }
  );
  await cleanupStagedAttachmentBatch(prepSent.stagedBatchDir);
  assert.equal(fs.readFileSync(sentPath, "utf8"), "sent-proc-2", "file referenced by another process must survive owner preview cancel after Process 2 exits");

  // 4) MH-CONVERGE-01: workspace folder named staged-attachments never creates foreign ledger; nested staged-attachments folder is tracked & explicit reject expires cleanly
  const userProj = path.join(tmp, "user-project");
  const fakeStageDir = path.join(userProj, "staged-attachments", "1797391279554-QZYrWK", "0");
  fs.mkdirSync(fakeStageDir, { recursive: true });
  const userFile = path.join(fakeStageDir, "notes.txt");
  fs.writeFileSync(userFile, "user-owned", "utf8");
  const { markStagedAttachmentReferenced, unmarkStagedAttachmentReferenced } = require(attachModulePath);
  assert.equal(markStagedAttachmentReferenced(userFile, { stateDir: tmp, deliveryToken: "tok-user" }).staged, false);
  assert.equal(fs.existsSync(path.join(userProj, "staged-attachments-ledger.json")), false);

  const nestedPrep = await prepareAttachmentFiles({
    uploadedEntries: [{ rootIndex: 0, relPath: "staged-attachments/inner.txt", base64: Buffer.from("inner").toString("base64") }],
    stateDir: tmp,
  });
  const nestedRoot = nestedPrep.resolvedPaths[0];
  assert.equal(markStagedAttachmentReferenced(nestedRoot, { stateDir: tmp, deliveryToken: "tok-1" }).persisted, true);
  assert.equal(unmarkStagedAttachmentReferenced(nestedRoot, { stateDir: tmp, deliveryToken: "tok-1" }), true);
});

test("MH-CONVERGE-02 & 03: single-owner drop-time queue orders same-page & cross-entry drops, preserves fulfilled second drop across first timeout, and isolates vendors", async () => {
  const { createPendingDropTracker, createSerialQueue, getSerialQueueFor } = require("../../src/services/sideChatAttachments");

  // 1. 同页与跨入口混合（首件慢读 + 同页次件快读 + Explorer）统一按松手占位顺序严格 FIFO，绝不因同源跳过
  const q = createSerialQueue();
  const order = [];
  const firstSlot = q.reserve({ isTargetValid: () => true });
  const secondSlot = q.reserve({ isTargetValid: () => true });
  const explorerDone = q(async () => {
    order.push("explorer");
    return "explorer";
  });
  const secondDone = secondSlot.fulfill(async () => {
    order.push("second");
    return "second";
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, [], "later payloads (including same-page) must wait for earlier reserved slot");
  const firstDone = firstSlot.fulfill(async () => {
    order.push("first");
    return "first";
  });
  assert.deepEqual(await Promise.all([firstDone, secondDone, explorerDone]), ["first", "second", "explorer"]);
  assert.deepEqual(order, ["first", "second", "explorer"]);

  // 2. 视图替换/取消立即释放阻塞，迟到载荷返回 cancelled 且不投递
  const qCancel = createSerialQueue();
  const cOrder = [];
  const s1 = qCancel.reserve({ isTargetValid: () => true });
  const s2 = qCancel.reserve({ isTargetValid: () => true });
  const p2 = s2.fulfill(async () => {
    cOrder.push("second");
    return "second";
  });
  assert.equal(s1.cancel(), true);
  assert.equal(await p2, "second");
  const late = await s1.fulfill(async () => {
    cOrder.push("late-first");
    return "late-first";
  });
  assert.equal(late.cancelled, true);
  assert.deepEqual(cOrder, ["second"]);

  // 3. 原生会话切换使前批目标失效时，不阻塞新会话上的后续投递
  const qFocus = createSerialQueue();
  const fOrder = [];
  let onA = true;
  const f1 = qFocus.reserve({ isTargetValid: () => onA });
  onA = false;
  const f2 = qFocus.reserve({ isTargetValid: () => true });
  await f2.fulfill(async () => {
    fOrder.push("session-B");
  });
  assert.deepEqual(fOrder, ["session-B"]);
  f1.cancel();

  // 4. 首件无载荷超时（held / lost）：已先收到载荷的次件即使等待超过 timeoutMs 也绝不随首件丢弃，且迟到首件被 tracker 拦截
  const qTimeout = createSerialQueue();
  const tracker = createPendingDropTracker();
  let timedOutWarnings = 0;
  tracker.register("d1", {
    queue: qTimeout,
    value: "A",
    timeoutMs: 35,
    onTimeout: () => {
      timedOutWarnings++;
    },
  });
  tracker.register("d2", {
    queue: qTimeout,
    value: "A",
    timeoutMs: 35,
    onTimeout: () => {
      timedOutWarnings += 100;
    },
  });
  const c2 = tracker.consume("d2");
  assert.equal(c2.status, "ok");
  const tOrder = [];
  const d2Done = c2.slot.fulfill(async () => {
    tOrder.push("second-survived-timeout");
  });
  await d2Done;
  assert.equal(timedOutWarnings, 1, "only the missing first drop may time out; already-fulfilled second drop must not expire");
  assert.deepEqual(tOrder, ["second-survived-timeout"]);
  assert.equal(tracker.consume("d1").status, "expired", "late first frame after timeout must be marked expired");

  // 5. 不同厂商队列严格独立，互不阻塞
  const bridge = {};
  const codexQ = getSerialQueueFor(bridge, "codex");
  const claudeQ = getSerialQueueFor(bridge, "claude");
  assert.notEqual(codexQ, claudeQ);
  const codexHold = codexQ.reserve();
  const claudeResult = await claudeQ(async () => "claude-fast");
  assert.equal(claudeResult, "claude-fast");
  codexHold.cancel();
});

test("MH-CONVERGE-03: AgentSessionsSidebarProvider orders same-page slow first drop and delivers second with retry warning when first expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = createFixture(t);
  const load = Module._load;
  let AgentSessionsSidebarProvider;
  try {
    Module._load = function (name, ...args) {
      if (name === "vscode") return f.vscode;
      return load.call(this, name, ...args);
    };
    delete require.cache[require.resolve("../../src/services/agentSessionsSidebar")];
    ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  } finally {
    Module._load = load;
  }
  const registry = {
    resolveDefaultHarness: () => "codex",
    getLabel: (h) => h,
    detectFocusedSession: () => ({ sessionId: "A", focusedAt: 10 }),
  };
  const sidebar = new AgentSessionsSidebarProvider("", registry, f.bridge, () => "codex");
  sidebar._resolveEffectiveStorageDbPath = () => "";
  t.after(() => sidebar._detachView());

  // 1. 左栏同页：drop-1 先松手慢到达，drop-2 后松手先到达 -> 严格按 [file0, file1] 顺序投递
  await sidebar._handleMessage({ type: "beginSideChatDrop", targetHarness: "codex", dropId: "drop-1", explicitHarness: true });
  await sidebar._handleMessage({ type: "beginSideChatDrop", targetHarness: "codex", dropId: "drop-2", explicitHarness: true });
  const p2 = sidebar._handleMessage({ type: "attachToSideChat", targetHarness: "codex", dropId: "drop-2", filePaths: [f.filePaths[1]] });
  await Promise.resolve();
  assert.equal(f.commands.length, 0);
  await Promise.all([
    sidebar._handleMessage({ type: "attachToSideChat", targetHarness: "codex", dropId: "drop-1", filePaths: [f.filePaths[0]] }),
    p2,
  ]);
  assert.deepEqual(f.commands.map((c) => c.args[0].fsPath), [f.filePaths[0], f.filePaths[1]]);

  // 2. 左栏同页：drop-lost 无载荷超时，已先送达宿主的 drop-ok 绝不随首件过期丢弃，过期告警且迟到首件不补发
  f.commands.length = 0;
  f.messages.length = 0;
  await sidebar._handleMessage({ type: "beginSideChatDrop", targetHarness: "codex", dropId: "drop-lost", explicitHarness: true });
  await sidebar._handleMessage({ type: "beginSideChatDrop", targetHarness: "codex", dropId: "drop-ok", explicitHarness: true });
  const pOk = sidebar._handleMessage({ type: "attachToSideChat", targetHarness: "codex", dropId: "drop-ok", filePaths: [f.filePaths[2]] });
  t.mock.timers.tick(15000);
  await pOk;
  assert.deepEqual(f.commands.map((c) => c.args[0].fsPath), [f.filePaths[2]]);
  assert.ok(f.messages.some((m) => m.includes("timed out")));
  await sidebar._handleMessage({ type: "attachToSideChat", targetHarness: "codex", dropId: "drop-lost", filePaths: [f.filePaths[0]] });
  assert.deepEqual(f.commands.map((c) => c.args[0].fsPath), [f.filePaths[2]]);
});
