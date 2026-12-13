// 在 macOS 虚拟显示器验证普通、快速和取消拖动
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { launchFixture } = require("./attachmentWorkbench.ui.test");
const execute = promisify(execFile);
const virtualDisplay = process.argv.includes("--virtual-display");

// 无物理输入设备的虚拟机将系统拖放板与 Chromium 投递分开驱动。宿主必须自行识别文件并改变命中范围。
async function dropOnVirtualDisplay(f, box, files, fast, cancel) {
  if (cancel) return;
  await delay(fast ? 100 : 550);
  const cdp = await f.context.newCDPSession(f.page);
  const target = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const data = { items: [], files, dragOperationsMask: 1 };
  try {
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await cdp.send("Input.dispatchDragEvent", { type, ...target, data });
      if (type !== "drop") await delay(fast ? 25 : 100);
    }
  } finally {
    await cdp.send("Input.cancelDragging").catch(() => {});
    await cdp.detach();
  }
}

// 拖动源从输入框右侧进入，路线不经过 Hub 侧栏、Nexus 或左缘传感器。
async function dragToComposer(f, files, fast, cancel = false) {
  await f.page.bringToFront();
  const box = await f.native.locator("#composer").boundingBox();
  const origin = await f.page.evaluate(() => ({ x: screenX, y: screenY + outerHeight - innerHeight }));
  const x = Math.round(origin.x + box.x + box.width / 2);
  const y = Math.round(origin.y + box.y + box.height / 2);
  await execute("./macosFileDrag", [String(f.pid), String(x), String(y), "100", ...files], {
    cwd: f.dir, timeout: 8000,
    env: {
      ...process.env, HUB_TEST_FAST_DRAG: fast ? "1" : "0",
      HUB_TEST_CANCEL_DRAG: cancel ? "1" : "0", HUB_TEST_VIRTUAL_DISPLAY: virtualDisplay ? "1" : "0",
    },
  });
  if (virtualDisplay) await dropOnVirtualDisplay(f, box, files, fast, cancel);
}

// 用四张内容不同的真实 PNG 验证同一批文件只到达原生输入区，且逐张可以解码。
async function checkNativeImageDrop(f, messages, fast) {
  const originals = await f.native.evaluate(() => {
    window.fixtureImages = [];
    const canvas = document.createElement("canvas");
    canvas.width = 13;
    canvas.height = 9;
    const context = canvas.getContext("2d");
    return ["red", "green", "blue", "yellow"].map(color => {
      context.fillStyle = color;
      context.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png").split(",")[1];
    });
  });
  const files = originals.map((base64, i) => {
    const file = path.join(f.dir, "截图 " + (i + 1) + ".png");
    fs.writeFileSync(file, Buffer.from(base64, "base64"));
    return file;
  });
  const start = messages().length;
  await dragToComposer(f, files, fast);
  await f.native.waitForFunction(() => window.fixtureImages.length === 4, undefined, { timeout: 4000 });
  const received = await f.native.evaluate(() => Promise.all(window.fixtureImages.map(async file => {
    const bitmap = await createImageBitmap(file);
    const size = [bitmap.width, bitmap.height];
    bitmap.close();
    return { name: file.name, type: file.type, size, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
  })));
  for (const [index, image] of received.entries()) {
    assert.equal(image.name, path.basename(files[index]));
    assert.equal(image.type, "image/png");
    assert.deepEqual(image.size, [13, 9]);
    assert.deepEqual(Buffer.from(image.bytes), fs.readFileSync(files[index]));
  }
  for (let n = 0; n < 30 && !messages().slice(start).some(m => m.type === "nativeDrop"); n++) await delay(100);
  const events = messages().slice(start);
  console.log(fast ? "fast images" : "regular images", events.map(m => m.event || m.type));
  assert.ok(events.some(m => m.event === "images"), "AppKit classified the entire image batch");
  assert.equal(events.filter(m => m.type === "nativeDrop").length, 1);
  assert.ok(!events.some(m => m.type === "received" || m.event === "files"), "no duplicate file reference");
}

// 通过实际 Webview 验证预览和确认的边界。输入框由隔离命令接收器替代，无须登录。
async function checkPreview(f, rail, messages) {
  const deliveries = () => messages().filter(m => m.type === "received").length;
  const count = deliveries();
  await rail.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 13;
    canvas.height = 9;
    const png = await new Promise(ok => canvas.toBlob(ok));
    const dt = new DataTransfer();
    dt.items.add(new File(["<b>safe text</b>"], "outline.txt", { type: "text/plain" }));
    dt.items.add(new File([png], "figure.png", { type: "image/png" }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, altKey: true, bubbles: true, cancelable: true }));
  });
  async function panel() {
    for (let n = 0; n < 50; n++) {
      for (const frame of f.page.frames()) {
        if (await frame.locator('select[aria-label="Preview file"]').count().catch(() => 0)) return frame;
      }
      await delay(100);
    }
    assert.fail("Attachment preview missing");
  }
  const preview = await panel();
  await preview.waitForFunction(() => document.querySelector("#text").textContent === "<b>safe text</b>", undefined, { timeout: 5000 });
  assert.equal(await preview.locator("#text b").count(), 0);
  await preview.locator("#files").selectOption("1");
  await preview.waitForFunction(() => document.querySelector("#image").naturalWidth === 13, undefined, { timeout: 5000 });
  assert.equal(deliveries(), count);
  await preview.locator("#confirm").click();
  for (let n = 0; n < 30 && deliveries() < count + 2; n++) await delay(100);
  assert.equal(deliveries(), count + 2);
  await f.page.locator(".statusbar-item").filter({ hasText: /Preview \d+/ }).first().click({ timeout: 5000 });
  const recent = await panel();
  assert.equal(await recent.locator("#confirm").count(), 0);
  assert.ok(await recent.locator("#files option").count() >= 2);
  assert.equal(deliveries(), count + 2);
  console.log("Attachment preview verified before dispatch and reopened from the status bar");
}

async function run() {
  if (process.platform !== "darwin") return;
  const f = await launchFixture(require("playwright-core").chromium, { finder: true });
  try {
    await execute("/usr/bin/clang", ["-fobjc-arc", "-framework", "Cocoa", path.join(__dirname, "fixtures/macosFileDrag.m"),
      "-o", "macosFileDrag"], { cwd: f.dir });
    await f.page.addStyleTag({ path: path.join(__dirname, "../../themes/glass.css") });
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
    console.log(virtualDisplay ? "Virtual display, AppKit drag board and Chromium hit testing" : "AppKit cross-process drag");
    // 取消后不得留下投递命令或遮挡下一次操作。虚拟显示器只预热，不在目标放置。
    await dragToComposer(f, [f.file], false, true);
    if (virtualDisplay) {
      await rail.waitForFunction(() => innerWidth > 100 && document.body.classList.contains("is-dropzone"), undefined, { timeout: 4000 });
    }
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
      assert.ok(events.some(m => m.event === "files"), "every batch requires a fresh AppKit file signal");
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
    await f.native.evaluate(() => {
      window.addEventListener("drop", event => {
        if (event.isTrusted) window.fixtureImages.push(...event.dataTransfer.files);
      }, true);
    });
    for (const fast of [false, true]) {
      await checkNativeImageDrop(f, messages, fast);
      await collapsed();
    }
    await checkPreview(f, rail, messages);
  } finally { await f.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
