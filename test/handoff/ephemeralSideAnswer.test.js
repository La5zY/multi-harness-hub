// 验证临时回答的只读展示和资源释放
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("ephemeral answers use separate read-only documents and release their text on close", async () => {
  const providers = new Map(), documents = [], previews = [];
  const disposable = { dispose() {} };
  let close;
  const vscode = {
    ProgressLocation: { Notification: 15 },
    Uri: { from: ({ scheme, path }) => ({ scheme, path, toString: () => scheme + ":" + path }) },
    workspace: {
      workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidCloseTextDocument(fn) { close = fn; return disposable; },
      registerTextDocumentContentProvider(scheme, provider) { providers.set(scheme, provider); return disposable; },
      async openTextDocument(uri) {
        const doc = { uri, getText: () => providers.get(uri.scheme).provideTextDocumentContent(uri) };
        documents.push(doc);
        return doc;
      },
    },
    window: { onDidCloseTerminal: () => disposable, withProgress: async (_options, task) => task() },
    commands: { async executeCommand(command, uri) { previews.push([command, uri]); } },
  };
  const original = Module._load;
  let WorkspaceBridge;
  try {
    Module._load = function(name, ...rest) { return name === "vscode" ? vscode : original.call(this, name, ...rest); };
    ({ WorkspaceBridge } = require("../../src/services/workspaceBridge"));
  } finally { Module._load = original; }
  const bridge = new WorkspaceBridge();
  const registry = { runEphemeralSideQuestion: async (_h, _vs, { prompt }) => ({ok: true, answer: "Reply to " + prompt}) };
  try {
    for (const initialQuestion of ["first", "second"]) await bridge.askQuickSideQuestion(registry, {initialQuestion});
    assert.equal(documents.length, 2);
    assert.notEqual(documents[0].uri.toString(), documents[1].uri.toString());
    assert.match(documents[0].getText(), /Reply to first/);
    assert.match(documents[1].getText(), /Reply to second/);
    assert.deepEqual(previews.map(([command, uri]) => [command, uri.scheme]), [
      ["markdown.showPreview", "harness-hub-side-answer"], ["markdown.showPreview", "harness-hub-side-answer"],
    ]);
    close(documents[0]);
    assert.equal(documents[0].getText(), "");
    assert.match(documents[1].getText(), /Reply to second/);
  } finally { bridge.dispose(); }
  assert.equal(documents[1].getText(), "");
});
