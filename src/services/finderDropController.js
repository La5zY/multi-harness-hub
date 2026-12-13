// 管理 Finder 拖放检测的启动、停止和侧聊接收范围
"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { terminateOwnedChild } = require("../core/cliProcesses");

// 系统只提供预热信号。任何文件都只能由实际收到 drop 的接收面板提交。
function observeMacFileDrags(onEvent, onExit) {
  const child = spawn("/usr/bin/osascript", [
    "-l", "JavaScript", path.join(__dirname, "../core/macFileDragSignal.jxa.js"),
  ], { stdio: ["ignore", "pipe", "ignore"], cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => terminateOwnedChild(child), 5000);
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    lines.close();
    onExit();
  };
  lines.on("line", event => {
    if (closed) return;
    if (event === "ready") clearTimeout(timeout);
    if (event === "ready" || event === "files" || event === "images" || event === "end") onEvent(event);
  });
  child.once("error", finish);
  child.once("close", finish);
  return { dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    lines.close();
    terminateOwnedChild(child);
  } };
}

// 每个本地窗口共享一个观察器，侧聊关闭、禁用功能或扩展卸载时释放。无需让 Finder 失去焦点。
class FinderDropController {
  constructor({ observe = observeMacFileDrags, unavailable = () => {} } = {}) {
    this.observe = observe;
    this.unavailable = unavailable;
    this.views = new Map();
    this.mode = "off";
    this.generation = 0;
    this.retries = 0;
  }

  // 独立控制 Finder 功能，可只为 Codex 开启，或全部交还原生输入框。
  configure(mode) {
    this.mode = mode === "all" || mode === "codex" ? mode : "off";
    this.sync();
  }

  setVisible(harness, surface, visible) {
    if (visible) this.views.set(harness, surface);
    else if (this.views.get(harness) === surface) this.views.delete(harness);
    this.sync();
  }

  targets() {
    if (this.mode === "all") return [...this.views.values()];
    return this.mode === "codex" && this.views.has("codex") ? [this.views.get("codex")] : [];
  }

  sync() {
    if (!this.targets().length) {
      ++this.generation;
      clearTimeout(this.retry);
      this.retry = null;
      this.observer?.dispose();
      this.observer = null;
      this.retries = 0;
      return;
    }
    if (this.observer || this.retry || this.retries > 2) return;
    const generation = ++this.generation;
    this.observer = this.observe(event => {
      if (generation !== this.generation || event === "ready") return;
      for (const view of this.targets()) {
        // Codex 的文件引用命令不会生成图片卡片。纯图片直接由原生输入框接收真实 File。
        const nativeImages = event === "images" && view === this.views.get("codex");
        view.previewFileDrag(event === "files" || (event === "images" && !nativeImages), nativeImages);
      }
    }, () => {
      if (generation !== this.generation) return;
      ++this.generation;
      this.observer = null;
      if (++this.retries > 2) {
        this.unavailable();
        return;
      }
      this.retry = setTimeout(() => { this.retry = null; this.sync(); }, 1000 * this.retries);
    });
  }

  dispose() {
    this.views.clear();
    this.configure("off");
  }
}

module.exports = { FinderDropController, observeMacFileDrags };
