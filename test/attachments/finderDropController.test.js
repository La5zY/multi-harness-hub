// 验证 Finder 拖放检测只响应新拖动并正确停止
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { createDragSignal } = require("../../src/core/macFileDragSignal.jxa");
const { FinderDropController } = require("../../src/services/finderDropController");

test("retained Mac drag types, repeated sampling and text never arm a drop", () => {
  const events = [];
  const sample = createDragSignal(12, event => events.push(event));
  const unexpected = () => { throw Error("Unexpected metadata query"); };
  sample(12, unexpected, unexpected, 10);
  sample(13, () => false, unexpected, 20);
  sample(14, () => true, () => false, 30);
  sample(14, unexpected, unexpected, 9000);
  assert.deepEqual(events, ["files"]);
});

test("AppKit can publish file types after the drag board revision changes, without another changeCount", () => {
  const events = [];
  const sample = createDragSignal(4, event => events.push(event));
  const unexpected = () => { throw Error("Unexpected metadata query"); };
  // clearContents 已经更新 changeCount，writeObjects 尚未发布多文件的类型。
  sample(5, () => false, unexpected, 0);
  sample(5, () => false, unexpected, 40);
  sample(5, () => true, () => false, 120);
  sample(5, unexpected, unexpected, 160);
  sample(6, () => false, unexpected, 200);
  sample(6, unexpected, unexpected, 1000);
  assert.deepEqual(events, ["files"]);
});

test("a long file drag stays armed, cancellation and replacement by text end it exactly once", () => {
  const events = [];
  const sample = createDragSignal(0, event => events.push(event));
  const tick = (revision, down, now) => sample(revision, () => revision !== 3, () => down, now);
  tick(1, true, 10);
  tick(1, true, 480);
  tick(1, true, 510);
  tick(1, false, 520);
  tick(1, false, 600);
  tick(2, true, 650);
  tick(3, true, 750);
  assert.deepEqual(events, ["files", "files", "end", "files", "end"]);
});

test("the drag board is classified once per file batch and an image drag stays native through repeated pulses", () => {
  const events = [];
  let probes = 0;
  const sample = createDragSignal(0, event => events.push(event), () => ++probes === 1);
  sample(1, () => false, () => true, 10);
  sample(1, () => true, () => true, 50);
  sample(1, () => true, () => true, 650);
  sample(1, () => true, () => false, 700);
  sample(2, () => true, () => false, 710);
  assert.equal(probes, 2);
  assert.deepEqual(events, ["images", "images", "end", "files"]);
});

// 提供可控的本地观察器。测试不进入系统拖放板、工作区或真实聊天。
function fixture(t) {
  const listeners = [], events = [];
  const controller = new FinderDropController({
    observe(notify, exit) {
      const observer = { notify, exit, closed: 0, dispose() { this.closed++; } };
      listeners.push(observer);
      return observer;
    },
    unavailable() { events.push("unavailable"); },
  });
  t.after(() => controller.dispose());
  const panel = name => ({ previewFileDrag(active) { events.push([name, active]); } });
  return { listeners, events, controller, panel };
}

test("one observer per window, only visible enabled targets, no late pulses after hide or dispose", t => {
  const { listeners, events, controller, panel } = fixture(t);
  const codex = panel("codex"), claude = panel("claude");
  controller.configure("codex");
  controller.setVisible("claude", claude, true);
  assert.equal(listeners.length, 0);
  controller.setVisible("codex", codex, true);
  controller.setVisible("codex", codex, true);
  listeners[0].notify("ready");
  listeners[0].notify("files");
  controller.configure("all");
  listeners[0].notify("files");
  controller.setVisible("codex", codex, false);
  listeners[0].notify("end");
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].closed, 0);
  controller.setVisible("claude", claude, false);
  assert.equal(listeners[0].closed, 1);
  controller.setVisible("codex", codex, true);
  listeners[0].notify("files");
  controller.configure("off");
  assert.equal(listeners[1].closed, 1);
  controller.configure("codex");
  controller.dispose();
  listeners[2].notify("files");
  assert.equal(listeners[2].closed, 1);
  assert.deepEqual(events, [["codex", true], ["claude", true], ["codex", true], ["claude", false]]);
});

test("a helper crash retries with a bound and a hidden view cancels recovery", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { listeners, events, controller, panel } = fixture(t);
  controller.configure("codex");
  const view = panel("codex");
  controller.setVisible("codex", view, true);
  listeners[0].exit();
  controller.setVisible("codex", view, false);
  t.mock.timers.tick(3000);
  assert.equal(listeners.length, 1);
  controller.setVisible("codex", view, true);
  for (let n = 1; n <= 3; n++) {
    listeners[n].exit();
    listeners[n].notify("files");
    t.mock.timers.tick(3000);
  }
  controller.setVisible("codex", view, true);
  controller.configure("all");
  assert.equal(listeners.length, 4);
  assert.deepEqual(events, ["unavailable"]);
});

test("only Codex yields image-only Finder drops to its native composer and keeps document batches together", t => {
  const { listeners, events, controller, panel } = fixture(t);
  controller.configure("all");
  const names = ["codex", "claude", "antigravity"];
  for (const name of names) controller.setVisible(name, panel(name), true);
  listeners[0].notify("images");
  assert.deepEqual(events.splice(0), [["codex", false], ["claude", true], ["antigravity", true]]);
  listeners[0].notify("files");
  assert.deepEqual(events.splice(0), names.map(name => [name, true]));
  listeners[0].notify("end");
  assert.deepEqual(events, names.map(name => [name, false]));
});
