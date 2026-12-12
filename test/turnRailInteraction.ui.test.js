"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const root = path.join(__dirname, "..");

// 只替换 VS Code 的 URI 适配层，使用实际的 CSP、HTML 模板、CSS 和脚本。
function railHtml() {
  const file = require.resolve("../src/ui/turnRailTemplate");
  const mod = new Module(file, module);
  mod.filename = file;
  mod.require = id => id === "vscode" ? { Uri: { joinPath: (base, ...parts) => base + "/" + parts.join("/") } } : require(id);
  mod._compile(fs.readFileSync(file, "utf8"), file);
  return mod.exports.buildTurnRailHtml({ asWebviewUri: value => value, cspSource: "'self'" }, "https://hub.test", "codex");
}

// 在真实 Chromium iframe 中发送受信任鼠标输入，核对按下的 DOM 节点和提交的宿主跳转消息。
async function run() {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined,
    args: process.platform === "linux" ? ["--no-sandbox"] : [] });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 740 } });
    const files = {
      "/rail": ["text/html", railHtml()],
      "/themes/glass.css": ["text/css", fs.readFileSync(path.join(root,"themes/glass.css"),"utf8")],
      "/media/turnRail.css": ["text/css", fs.readFileSync(path.join(root,"media/turnRail.css"),"utf8")],
      "/media/fileDragAndDrop.js": ["application/javascript", fs.readFileSync(path.join(root,"media/fileDragAndDrop.js"),"utf8")],
      "/media/turnRail.js": ["application/javascript", fs.readFileSync(path.join(root,"media/turnRail.js"),"utf8")],
    };
    const hostHtml = `<!doctype html><link rel="stylesheet" href="/themes/glass.css">
      <style>body{margin:0}.monaco-split-view2{width:400px;height:680px}.split-view-container{width:400px;height:680px}iframe{width:100%;height:100%;border:0;display:block}</style>
      <div class="monaco-workbench"><div class="part auxiliarybar"><div class="monaco-split-view2"><div class="split-view-container">
        <div class="split-view-view"><div class="pane"><div class="pane-header" aria-label="Codex Side Chat"></div><div class="pane-body"></div></div></div>
        <div class="split-view-view"><div class="pane"><div id="title" class="pane-header" aria-label="Turn Rail"></div>
        <div class="pane-body"><iframe src="/rail"></iframe></div></div></div></div></div></div></div>`;
    await page.route("**/*", route => {
      const name = new URL(route.request().url()).pathname;
      const resource = name === "/" ? ["text/html", hostHtml] : files[name];
      return resource ? route.fulfill({ contentType: resource[0], body: resource[1] }) : route.abort();
    });
    await page.addInitScript(() => {
      window.messages = [];
      window.downs = [];
      window.acquireVsCodeApi = () => ({ postMessage: msg => {
        window.messages.push(msg);
        if (msg.type === "setRailUiState") parent.document.getElementById("title").setAttribute("aria-label",
          "Turn Rail" + ({ rail: " Active", preview: " Preview", dropzone: " Preview Dropzone" }[msg.mode] || ""));
      } });
      document.addEventListener("pointerdown", e => window.downs.push(e.target.closest(".tdr-node")?.dataset.turnIdx), true);
    });
    await page.goto("https://hub.test/");
    const frame = page.frames().find(f => f.url().endsWith("/rail"));
    const outline = { harness: "codex", sessionId: "fixture", totalTurns: 18,
      turns: Array.from({ length: 18 }, (_, index) => ({ index, turnNumber: index + 1, prompt: "Question " + (index + 1) })) };
    // 用真实父窗口投递与 VS Code 包装页同源的消息，并等接收帧处理完毕。
    const send = data => page.evaluate(payload => new Promise(resolve => {
      const target = document.querySelector("iframe").contentWindow;
      target.addEventListener("message", () => resolve(), { once: true });
      target.postMessage(payload, window.origin);
    }), data);
    await send({ type: "turnOutlineState", outline });
    // 第三方来源用真实浏览器 postMessage 发出正常的清空消息；宿主的同源更新仍然生效。
    await page.route("https://foreign.test/fixture", route => route.fulfill({ contentType: "text/html",
      body: '<script>parent.frames[0].postMessage({type:"turnOutlineState",outline:null},"https://hub.test");<\/script>' }));
    await page.evaluate(() => new Promise(resolve => {
      const railWindow = document.querySelector("iframe").contentWindow;
      railWindow.addEventListener("message", function received(event) {
        if (event.origin !== "https://foreign.test") return;
        railWindow.removeEventListener("message", received);
        resolve();
      });
      const unrelated = document.createElement("iframe");
      unrelated.hidden = true;
      unrelated.src = "https://foreign.test/fixture";
      document.body.appendChild(unrelated);
    }));
    assert.equal(await frame.locator("#turnRailNav").evaluate(el => el.hidden), false, "foreign messages must not hide the active rail");
    const dots = frame.locator(".tdr-dot");
    await dots.first().waitFor({ state: "attached" });
    async function center(index) {
      const { x, y, width, height } = await dots.nth(index).boundingBox();
      return { x: x + width / 2, y: y + height / 2 };
    }
    // 跨过左栏的文件会提前展开接收区。取消时不留下阻挡轮次点击的透明层。
    const preview = active => send({ type: "previewFileDrag", active, revision: 0 });
    await preview(true);
    await frame.waitForFunction(() => innerWidth > 350 && document.body.classList.contains("is-dropzone"));
    await frame.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.ok(await frame.evaluate(() => document.body.classList.contains("is-dropzone")));
    await preview(false);
    await frame.waitForFunction(() => innerWidth < 50 && !document.body.classList.contains("is-dropzone"));
    await preview(true);
    await frame.waitForFunction(() => !document.body.classList.contains("is-dropzone"));
    const initial = await center(8);
    await page.mouse.move(initial.x, initial.y);
    await frame.waitForFunction(() => document.body.classList.contains("is-revealed") && !document.getElementById("turnHoverCaption").hidden);
    await frame.evaluate(() => new Promise(resolve => setTimeout(resolve, 350)));

    // 放大后的首尾节点已偏离静止坐标。用户读到的编号、按下的节点和请求必须一致。
    const railBox = await page.locator("iframe").first().boundingBox();
    for (const delta of [-38, -33, 33, 37]) {
      const y = Math.floor(initial.y) + delta;
      await page.mouse.move(railBox.x + 6, y);
      await page.waitForTimeout(420);
      const preview = await frame.evaluate(clientY => {
        const nodes = Array.from(document.querySelectorAll(".tdr-node"));
        const distance = node => {
          const rect = node.getBoundingClientRect();
          return Math.abs(clientY - rect.top - rect.height / 2);
        };
        return {
          closest: Number(nodes.sort((a,b) => distance(a)-distance(b))[0].dataset.turnIdx),
          label: document.getElementById("turnHoverIdx").textContent,
          focal: document.querySelector(".tdr-node.is-focal")?.dataset.turnIdx,
        };
      }, y - railBox.y);
      assert.equal(preview.label, "#" + (preview.closest + 1), "preview must follow the visible dot");
      assert.equal(Number(preview.focal), preview.closest);
      await page.mouse.down();
      await page.mouse.up();
      const jump = await frame.evaluate(() => window.messages.filter(m => m.type === "jumpToSessionTurn").at(-1));
      assert.equal(jump.turnIndex, preview.closest);
    }

    let checkedDots = 0;
    for (const index of [7, 5, 2, 4, 15, 11, 8, 2, 7, 10]) {
      const before = await frame.evaluate(() => window.messages.filter(m => m.type === "jumpToSessionTurn").length);
      const p = await center(index);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await new Promise(r => setTimeout(r, 180));
      const heldLabel = await frame.locator("#turnHoverIdx").textContent();
      await page.mouse.up();
      const { down, jumps } = await frame.evaluate(() => ({
        down: window.downs.at(-1),
        jumps: window.messages.filter(msg => msg.type === "jumpToSessionTurn"),
      }));
      // 指针移入时动画可能把原坐标变成节点间隙；只有按到节点才应锁定这个轮次。
      if (down !== undefined) {
        assert.equal(heldLabel, "#" + (Number(down) + 1), "the preview stays on the pressed turn during animation");
        assert.equal(jumps.at(-1)?.turnIndex, Number(down), "jump to the dot under pointerdown");
        assert.equal(jumps.length, before + 1, "one jump per dot gesture");
        checkedDots++;
      }

    }
    assert.ok(checkedDots >= 5);
    const jumps = () => frame.evaluate(() => window.messages.filter(m => m.type === "jumpToSessionTurn"));
    const beforeKeyboard = (await jumps()).length;
    const keyboardButton = frame.locator(".tdr-node").nth(3);
    await keyboardButton.focus();
    await keyboardButton.press("Enter");
    await keyboardButton.press("Space");
    assert.deepEqual((await jumps()).slice(beforeKeyboard).map(m => m.turnIndex), [3, 3]);

    // 拖动使用松手处的视觉节点；普通单击使用按下处的节点。
    await frame.evaluate(() => {
      document.addEventListener("pointerup", ev => {
        const nodes = Array.from(document.querySelectorAll(".tdr-node"));
        const distance = node => {
          const r = node.getBoundingClientRect();
          return Math.abs(r.top + r.height / 2 - ev.clientY);
        };
        window.releaseIndex = Number(nodes.sort((a,b) => distance(a)-distance(b))[0].dataset.turnIdx);
      }, { once: true, capture: true });
    });
    const start = await center(5);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    const end = await center(14);
    await page.mouse.move(end.x, end.y, { steps: 5 });
    await page.mouse.up();
    const afterScrub = await jumps();
    assert.equal(afterScrub.length, beforeKeyboard + 3);
    assert.equal(afterScrub.at(-1).turnIndex, await frame.evaluate(() => window.releaseIndex));

    // 手指还未松开就切换会话时，丢弃旧会话的手势。
    const held = await center(9);
    await page.mouse.move(held.x, held.y);
    await page.mouse.down();
    await send({ type: "turnOutlineState", outline: { ...outline, sessionId: "other" } });
    await send({ type: "turnOutlineState", outline });
    await page.mouse.up();
    assert.equal((await jumps()).length, afterScrub.length);
    await send({ type: "turnOutlineState", outline: { ...outline, sessionId: "other" } });
    const activeIndex = () => frame.locator(".tdr-node.is-active").getAttribute("data-turn-idx");
    async function request(index) {
      await frame.locator(".tdr-node").nth(index).press("Enter");
      return (await jumps()).at(-1);
    }
    async function reply(request, status, extra = {}) {
      await send({
        type: "turnJumpResult", sessionId: request.sessionId, jumpReqId: request.jumpReqId,
        turnIndex: request.turnIndex, status, ...extra,
      });
    }
    const first = await request(4);
    assert.equal(await activeIndex(), "17", "sending must retain the previous ring");
    await reply(first, "dispatched");
    assert.equal(await activeIndex(), "17");
    await frame.waitForFunction(() => document.querySelector("#turnHoverText").textContent.includes("Jump request sent"));
    await reply(first, "confirmed");
    assert.equal(await activeIndex(), "4");
    const failed = await request(8);
    await reply(failed, "failed");
    assert.equal(await activeIndex(), "4");
    await frame.waitForFunction(() => document.querySelector("#turnHoverText").textContent.includes("click to retry"));
    await reply(failed, "confirmed");
    assert.equal(await activeIndex(), "4", "an already failed request is terminal");
    const retry = await request(8);
    const newer = await request(9);
    await reply(retry, "confirmed");
    await reply(newer, "confirmed", { sessionId: "fixture" });
    await reply(newer, "confirmed", { turnIndex: 8 });
    assert.equal(await activeIndex(), "4", "ignore stale requests and mismatched acknowledgements");
    await reply(newer, "confirmed");
    assert.equal(await activeIndex(), "9");
    const delayed = await request(8);
    await send({ type: "turnOutlineState", outline });
    await reply(delayed, "confirmed");
    assert.equal(await activeIndex(), "17");
    const finalRetry = await request(8);
    await reply(finalRetry, "confirmed");
    assert.equal(await activeIndex(), "8");
    // Same session, same index and same visible text can belong to a different native message after a refresh.
    const stale = await request(6);
    const beforeReplace = (await jumps()).length;
    const heldTurn = await center(6);
    await page.mouse.move(heldTurn.x, heldTurn.y);
    await page.mouse.down();
    const replacement = outline.turns.map(t => ({ ...t, messageId: "replacement-" + t.index }));
    await send({ type: "turnOutlineState", outline: { ...outline, turns: replacement } });
    await page.mouse.up();
    assert.equal((await jumps()).length, beforeReplace, "a held gesture cannot activate a replaced message");
    const afterReplacement = await activeIndex();
    await reply(stale, "confirmed");
    assert.equal(await activeIndex(), afterReplacement, "the replacement cannot inherit an outstanding confirmation");
    console.log("Turn rail pointer, scrub, keyboard, acknowledgements and retries passed");
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
