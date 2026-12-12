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
    window: { setStatusBarMessage: message => messages.push(message) },
    env: {
      clipboard: {
        async writeText(value) {
          if (clipboardError) throw clipboardError;
          copies.push(value);
        },
      },
    },
  };
  const modulePath = require.resolve("../src/services/workspaceBridge");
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
  return { bridge: Object.create(WorkspaceBridge.prototype), dir, filePaths, commands, copies, messages };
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

test("Antigravity native delivery remains available when its independent clipboard fallback fails", async t => {
  const fixture = createFixture(t, {
    availableCommands: ["antigravity.addFileToChat"],
    clipboardError: new Error("clipboard unavailable"),
  });
  const result = await fixture.bridge.attachFilesToSideChat({ filePaths: fixture.filePaths, targetHarness: "antigravity" });
  assert.equal(result.ok, true);
  assert.equal(result.count, 3);
  assert.equal(result.via, "antigravity.addFileToChat");
  assert.equal(result.copiedCount, 0);
  assert.deepEqual(fixture.commands.map(item => item.command), ["antigravity.addFileToChat", "antigravity.panel.focus"]);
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
  const { deliverSideChatDrop } = require("../src/services/sideChatAttachments");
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
