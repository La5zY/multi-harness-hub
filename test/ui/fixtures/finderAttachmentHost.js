// 用隔离的扩展宿主记录附件投递结果
"use strict";
// 仅在临时扩展宿主中启用。使用生产接收层与投递命令，最后一跳由隔离的命令接收器记录。
const vscode = require("vscode");
const path = require("node:path");

module.exports = function registerFinderFixture(context, save) {
  process.env.HOME = path.dirname(__dirname);
  const { FinderDropController, observeMacFileDrags } = require("./src/services/finderDropController");
  const { SideChatDropzoneProvider } = require("./src/services/sideChatDropzoneProvider");
  const { WorkspaceBridge } = require("./src/services/workspaceBridge");
  const { resolveConfigPaths } = require("./src/core/mcpSync");
  if (resolveConfigPaths().hubStateDir !== path.join(process.env.HOME, ".multi-harness-hub")) throw Error("Fixture home mismatch");
  const controller = new FinderDropController({
    observe(notify, exit) {
      return observeMacFileDrags(event => {
        save({ type: "signal", event });
        notify(event);
      }, exit);
    },
    unavailable: () => save({ type: "unavailable" }),
  });
  const bridge = new WorkspaceBridge();
  const provider = new SideChatDropzoneProvider({
    harnessId: "codex", extensionUri: context.extensionUri, finderDrops: controller, bridge,
    registry: {
      loadAll: () => ({ sessions: [] }),
      detectFocusedSession: () => ({ sessionId: "fixture-composer", isHomeScreen: false }),
    },
  });
  context.subscriptions.push(controller, bridge, provider,
    vscode.commands.registerCommand("harnessHub.previewAttachments", () => bridge.attachmentPreviews.openLatest()),
    vscode.commands.registerCommand("chatgpt.addFileToThread", uri => save({ type: "received", file: uri.fsPath })),
    vscode.window.registerWebviewViewProvider("attachmentFixture.rail", provider)
  );
  controller.configure("codex");
};
