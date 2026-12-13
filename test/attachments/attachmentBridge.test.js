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
  await nexus._handleMessage(retry);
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
