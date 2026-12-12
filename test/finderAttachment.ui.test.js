"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { launchFixture } = require("./attachmentWorkbench.ui.test");
const execute = promisify(execFile);

// 拖动源从输入框右侧进入，路线不经过 Hub 侧栏、Nexus 或左缘传感器。
async function dragToComposer(f, files, fast, cancel = false) {
  await f.page.bringToFront();
  const box = await f.native.locator("#composer").boundingBox();
  const origin = await f.page.evaluate(() => ({ x: screenX, y: screenY + outerHeight - innerHeight }));
  const x = Math.round(origin.x + box.x + box.width / 2);
  const y = Math.round(origin.y + box.y + box.height / 2);
  await execute("./macosFileDrag", [String(f.pid), String(x), String(y), "100", ...files], {
    cwd: f.dir, env: { ...process.env, HUB_TEST_FAST_DRAG: fast ? "1" : "0", HUB_TEST_CANCEL_DRAG: cancel ? "1" : "0" }, timeout: 8000,
  });
}

async function run() {
  if (process.platform !== "darwin") return;
  const f = await launchFixture(require("playwright-core").chromium, { finder: true });
  try {
    await execute("/usr/bin/clang", ["-fobjc-arc", "-framework", "Cocoa", path.join(__dirname, "fixtures/macosFileDrag.m"),
      "-o", "macosFileDrag"], { cwd: f.dir });
    await f.page.addStyleTag({ path: path.join(__dirname, "../themes/glass.css") });
    const messages = () => JSON.parse(fs.readFileSync(path.join(f.dir, "messages.json"), "utf8"));
    for (let n = 0; n < 80 && !messages().some(m => m.event === "ready"); n++) await delay(100);
    assert.ok(messages().some(m => m.event === "ready"), "file drag helper must be ready");
    let rail;
    for (const frame of f.page.frames()) if (await frame.locator("#railStage").count().catch(() => 0)) rail = frame;
    assert.ok(rail);
    // 只记录隔离窗体的命中和事件类型，区分启动失败、系统拒收和命令分发失败。
    for (const frame of [rail, f.native, f.page]) await frame.evaluate(() => {
      window.dragTrace = [];
      for (const type of ["dragenter", "dragleave", "dragover", "drop"]) {
        window.addEventListener(type, event => {
          if (window.dragTrace.at(-1)?.type !== type) window.dragTrace.push({
            type, width: innerWidth, x: event.clientX, y: event.clientY, types: Array.from(event.dataTransfer.types),
          });
        }, true);
      }
    });
    const collapsed = () => rail.waitForFunction(() => innerWidth < 60 && !document.body.classList.contains("is-dropzone"), undefined, { timeout: 4000 });
    await collapsed();
    // 进入接收区后返回拖动源并松手。不得留下一条投递命令或遮挡下一次操作。
    await dragToComposer(f, [f.file], false, true);
    assert.ok(messages().some(m => m.event === "files"));
    await collapsed();
    assert.equal(messages().filter(m => m.type === "received" || m.type === "nativeDrop").length, 0);
    console.log("cancelled drag left the composer clear");
    let count = 0;
    for (const fast of [false, true]) {
      const files = ["附件 1.pdf", "汇报.pptx", "notes.docx", "table.xlsx", "photo.png"].map((name, index) => {
        const file = path.join(f.dir, (fast ? "fast " : "regular ") + name);
        fs.writeFileSync(file, Buffer.from([index, 0, 123, 252, 128, Number(fast)]));
        return file;
      });
      await collapsed();
      const previous = messages().length;
      for (const frame of [rail, f.native, f.page]) await frame.evaluate(() => { window.dragTrace = []; });
      let sourceError;
      try { await dragToComposer(f, files, fast); } catch (error) { sourceError = error; }
      count += files.length;
      for (let n = 0; n < 30 && messages().filter(m => m.type === "received").length < count; n++) await delay(100);
      const events = messages().slice(previous);
      console.log(fast ? "fast" : "regular", events.map(m => m.event || m.type));
      if (sourceError || events.filter(m => m.type === "received").length !== files.length) {
        for (const [name, frame] of [["rail", rail], ["native", f.native], ["editor", f.page]]) {
          console.error(name, JSON.stringify(await frame.evaluate(() => window.dragTrace)));
        }
        if (sourceError) throw sourceError;
      }
      assert.equal(events.filter(m => m.type === "nativeDrop").length, 0);
      const delivered = events.filter(m => m.type === "received").map(m => m.file);
      assert.equal(delivered.length, files.length);
      for (const source of files) {
        const received = delivered.find(f => path.basename(f) === path.basename(source));
        assert.ok(received, "file name must survive native drag");
        assert.deepEqual(fs.readFileSync(received), fs.readFileSync(source));
      }
      await collapsed();
      await f.native.locator("#composer").click({ timeout: 2000 });
      assert.equal(await f.native.locator("#composer").evaluate(el => document.activeElement === el), true);
    }
  } finally { await f.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
