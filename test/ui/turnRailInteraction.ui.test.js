// 在浏览器中验证圆点位置、点击反馈和连续跳转
"use strict";
const { setTimeout: delay } = require("node:timers/promises");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const root = path.join(__dirname, "../..");

// 只替换 VS Code 的 URI 适配层，使用实际的 CSP、HTML 模板、CSS 和脚本。
function railHtml() {
  const file = require.resolve("../../src/ui/turnRailTemplate");
  const mod = new Module(file, module);
  mod.filename = file;
  mod.require = id => id === "vscode" ? { Uri: { joinPath: (base, ...parts) => base + "/" + parts.join("/") } } : require(id);
  mod._compile(fs.readFileSync(file, "utf8"), file);
  return mod.exports.buildTurnRailHtml({ asWebviewUri: value => value, cspSource: "'self'" }, "https://hub.test", "codex");
}

// 将实际宿主接到 Chromium 中的轮次栏，仅替换 VS Code 的活动窗口和会话注册表。
async function checkLongTranscript(page, frame, send) {
  const file = require.resolve("../../src/services/sideChatTurnRailProvider");
  const host = new Module(file, module);
  const localRequire = Module.createRequire(file);
  host.filename = file;
  host.require = name => name === "vscode" ? {}
    : name === "./workspaceBridge" ? { readHubConfig: () => ({}), resolveEffectiveWorkspaceStateDb: () => "" }
    : name === "../ui/turnRailTemplate" ? {} : localRequire(name);
  host._compile(fs.readFileSync(file, "utf8"), file);
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hub-rail-reader-"));
  const session = { harness: "claude", id: "long", filePath: path.join(tmp, "long.jsonl") };
  const calls = [];
  let scans = 0;
  const registry = { loadAll: () => { scans++; return { sessions: [session] }; }, detectFocusedSession: () => ({sessionId:session.id}) };
  const bridge = { invalidateTurnCursor() {}, async jumpToSideChatTurn(_, args) {
    calls.push(args);
    return args.instant ? { ok:false, reason:"use_transcript" } : { ok:true, navigatedInPlace:true };
  } };
  const rail = new host.exports.SideChatTurnRailProvider({ harnessId:session.harness, registry, bridge });
  let messages = Promise.resolve();
  rail._view = { visible: true, webview: { postMessage: msg => (messages = messages.then(() => send(msg))) } };
  try {
    fs.writeFileSync(session.filePath, Array.from({ length: 10001 }, (_, i) => [
      { type:"user", uuid:"id-" + i, message:{content:"Repeat <img src=x> " + "题".repeat(500) + i} },
      { type:"assistant", message:{ content:[{ type:"text", text:"答案".repeat(300) + i }] } },
    ].map(item => JSON.stringify(item)).join("\n")).join("\n"));
    await page.exposeFunction("routeToRail", msg => rail._handleMessage(msg));
    await frame.evaluate(() => {
      const add = window.messages.push.bind(window.messages);
      window.messages.push = msg => { add(msg); window.routeToRail(msg); };
    });
    rail.refresh(true);
    await messages;
    const reader = frame.locator("#turnReader");
    const number = frame.locator("#turnNumber");
    const waitFor = async index => {
      await frame.waitForFunction(n => !document.getElementById("turnReader").hidden &&
        document.getElementById("turnNumber").value === String(n + 1) &&
        document.getElementById("turnAnswer").textContent.endsWith("案" + n), index, { timeout: 4000 });
      assert.equal(await frame.locator("#turnAnswer").textContent(), "答案".repeat(300) + index);
      assert.equal(await frame.locator("#turnQuestion img").count(), 0);
      assert.equal(calls.at(-1).turnIndex, index);
      assert.equal(calls.at(-1).instant, true);
    };
    assert.equal(await frame.locator(".tdr-node").count(), 22);
    await frame.locator(".tdr-node").first().press("Enter");
    await waitFor(0);
    assert.ok(await frame.locator("#turnEarlier").isDisabled());
    await number.fill("3747");
    await number.press("Enter");
    await waitFor(3746);
    assert.equal(await frame.locator(".tdr-node").count(), 22);
    assert.equal(await frame.locator(".tdr-node.is-active").count(), 0, "local reading is not native confirmation");
    await frame.locator("#turnLater").click();
    await waitFor(3747);
    await frame.locator("#turnEarlier").click();
    await waitFor(3746);
    await frame.locator("#turnNative").click();
    await frame.waitForFunction(() => document.querySelector(".tdr-node.is-active")?.dataset.turnIdx === "3746");
    assert.equal(calls.at(-1).instant, false);
    assert.equal(await reader.isVisible(), false);
    await frame.locator(".tdr-node.is-active").press("End");
    await frame.waitForFunction(() => document.activeElement?.dataset.turnIdx === "10000");
    await page.keyboard.press("Enter");
    await waitFor(10000);
    assert.equal(scans, 1, "navigating a known foreground session must not re-index other projects");
    assert.ok(await frame.locator("#turnLater").isDisabled());
    const beforeReply = calls.length;
    fs.appendFileSync(session.filePath, "\n" + JSON.stringify({
      type:"assistant", message:{ content:[{type:"text", text:"Streaming reply updated"}] },
    }) + "\n");
    rail.refresh();
    await frame.waitForFunction(() => document.getElementById("turnAnswer").textContent === "Streaming reply updated");
    assert.equal(calls.length, beforeReply, "appending the reply must not re-dispatch a native jump");
    await frame.locator("#turnClose").click();
    await reader.waitFor({ state:"hidden" });
    assert.equal(await frame.locator("#turnQuestion").textContent(), "");
    await frame.waitForFunction(() => document.querySelector(".tdr-node")?.dataset.turnIdx === "0");
  } finally {
    rail.dispose();
    await messages;
    fs.rmSync(tmp, {recursive:true,force:true});
  }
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
    // 同一个插件的编辑器和侧栏拥有相同的扩展 ID。拖放仅应恢复侧栏，调整分隔条时两处都让行。
    const routing = await page.evaluate(() => {
      const host = document.querySelector(".monaco-workbench");
      const overlay = document.createElement("div");
      overlay.className = "webview-overlay-content";
      const guest = document.createElement("iframe");
      guest.className = "webview";
      guest.style.pointerEvents = overlay.style.pointerEvents = "none";
      overlay.append(guest);
      const sash = document.createElement("div");
      host.append(overlay, sash);
      const events = () => [overlay, guest].map(el => getComputedStyle(el).pointerEvents).join("/");
      const results = ["open-harness.multi-harness-hub", "openai.chatgpt", "anthropic.claude-code", "google.google-antigravity"].map(id => {
        sash.className = "monaco-sash";
        guest.src = "about:blank?purpose=webviewPanel&extensionId=" + id;
        const editor = events();
        guest.src = "about:blank?purpose=webviewView&extensionId=" + id;
        const sidebar = events();
        sash.classList.add("active");
        return [editor, sidebar, events()];
      });
      overlay.remove();
      sash.remove();
      return results;
    });
    assert.deepEqual(routing, Array(4).fill(["none/none", "auto/auto", "none/none"]));
    // 自带内嵌顶栏的侧聊（Antigravity / Codex）隐藏外层重复标题栏并自适应铺满至底栏；Claude 与测试桩保留可操作工具栏。
    const headerLayout = await page.evaluate(() => {
      const host = document.querySelector(".monaco-workbench");
      const aux = document.createElement("div");
      aux.className = "part auxiliarybar has-footer";
      aux.style.cssText = "position:relative;width:400px;height:700px;";
      aux.innerHTML = `
        <div class="composite title" style="height:35px;"><h2>Antigravity</h2></div>
        <div class="content" style="width:400px;height:630px;">
          <div class="composite viewlet" style="height:630px;">
            <div class="monaco-pane-view" style="height:630px;">
              <div class="monaco-split-view2" style="width:400px;height:630px;">
                <div class="monaco-scrollable-element" style="height:630px;">
                  <div class="split-view-container" style="width:400px;height:630px;">
                    <div class="split-view-view"><div class="pane">
                      <div id="nativeHdr" class="pane-header"><div class="actions"><span class="action-label codicon-add"></span><span class="action-label codicon-comment"></span></div></div>
                      <div id="nativeBody" class="pane-body"></div>
                    </div></div>
                    <div class="split-view-view"><div class="pane"><div class="pane-header" aria-label="Turn Rail"></div><div class="pane-body"></div></div></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="header-or-footer footer" style="height:35px;"></div>`;
      host.appendChild(aux);
      const out = ["Antigravity Section", "Antigravity 部分", "Codex Section", "Claude Code Section", "Codex fixture Section"].map(label => {
        const hdr = aux.querySelector("#nativeHdr");
        hdr.setAttribute("aria-label", label);
        const titleEl = aux.querySelector(".composite.title");
        const bodyRect = aux.querySelector("#nativeBody").getBoundingClientRect();
        const footerRect = aux.querySelector(".header-or-footer.footer").getBoundingClientRect();
        const auxRect = aux.getBoundingClientRect();
        return {
          label,
          titleDisplay: getComputedStyle(titleEl).display,
          paneHeaderDisplay: getComputedStyle(hdr).display,
          paneHeaderHeight: Math.round(hdr.getBoundingClientRect().height),
          bodyHeight: Math.round(bodyRect.height),
          footerOffset: Math.round(footerRect.top - auxRect.top),
          footerBottom: Math.round(footerRect.bottom - auxRect.top),
        };
      });
      aux.remove();
      return out;
    });
    assert.deepEqual(headerLayout, [
      { label: "Antigravity Section", titleDisplay: "none", paneHeaderDisplay: "none", paneHeaderHeight: 0, bodyHeight: 665, footerOffset: 665, footerBottom: 700 },
      { label: "Antigravity 部分", titleDisplay: "none", paneHeaderDisplay: "none", paneHeaderHeight: 0, bodyHeight: 665, footerOffset: 665, footerBottom: 700 },
      { label: "Codex Section", titleDisplay: "none", paneHeaderDisplay: "none", paneHeaderHeight: 0, bodyHeight: 665, footerOffset: 665, footerBottom: 700 },
      { label: "Claude Code Section", titleDisplay: "none", paneHeaderDisplay: "flex", paneHeaderHeight: 26, bodyHeight: 639, footerOffset: 665, footerBottom: 700 },
      { label: "Codex fixture Section", titleDisplay: "none", paneHeaderDisplay: "flex", paneHeaderHeight: 26, bodyHeight: 639, footerOffset: 665, footerBottom: 700 },
    ]);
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
      body: '<script>parent.frames[0].postMessage({type:"turnOutlineState",outline:null},"https://hub.test");</script>' }));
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
    let dragRevision = 0;
    const preview = active => send({ type: "previewFileDrag", active, revision: dragRevision });
    await preview(true);
    await frame.waitForFunction(() => innerWidth > 350 && document.body.classList.contains("is-dropzone"));
    await frame.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.ok(await frame.evaluate(() => document.body.classList.contains("is-dropzone")));
    await preview(false);
    await frame.waitForFunction(() => innerWidth < 50 && !document.body.classList.contains("is-dropzone"));
    await preview(true);
    await frame.waitForFunction(() => !document.body.classList.contains("is-dropzone"));
    // 混合批次刚进投递区即取消，保护窗尚未到期时收到纯图片。旧预热和新图片都不应撑开轨道。
    const reenter = await frame.evaluate(revision => {
      const drag = (type, types) => {
        const dataTransfer = new DataTransfer();
        for (const mime of types) dataTransfer.items.add(new File(["fixture"], mime.split("/")[1], { type: mime }));
        window.dispatchEvent(new DragEvent(type, { dataTransfer, cancelable: true }));
      };
      const send = data => window.dispatchEvent(new MessageEvent("message", { source: window, origin: window.origin, data }));
      const active = () => document.body.classList.contains("is-dropzone");
      const mixed = ["image/png", "application/pdf"];
      drag("dragenter", mixed);
      drag("dragleave", mixed);
      send({ type: "previewFileDrag", active: false, revision });
      const held = active();
      send({ type: "externalDragState", active: false, revision: revision + 1 });
      send({ type: "previewFileDrag", active: true, revision });
      drag("dragenter", ["image/png", "image/jpeg", "image/webp"]);
      return { held, after: active(), attached: window.messages.some(m => m.type === "attachDroppedFiles") };
    }, dragRevision);
    dragRevision++;
    assert.deepEqual(reenter, { held: true, after: false, attached: false });
    await frame.waitForFunction(() => innerWidth < 50);
    const initial = await center(8);
    await page.mouse.move(initial.x, initial.y);
    await frame.waitForFunction(() => document.body.classList.contains("is-revealed") && !document.getElementById("turnHoverCaption").hidden);
    await frame.evaluate(() => new Promise(resolve => { setTimeout(resolve, 350); }));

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
      await delay(180);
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
    const busyIndices = () => frame.locator('.tdr-node[aria-busy="true"]').evaluateAll(
      buttons => buttons.map(button => Number(button.dataset.turnIdx))
    );
    // 派发回执不代表已到达。新轮次出现后，同一会话的旧回执也不能阻止跟随末轮。
    const dispatched = await request(6);
    await reply(dispatched, "dispatched");
    assert.equal(await activeIndex(), "17");
    const appended = { ...outline, sessionId: "other", totalTurns: 19, turns: [
      ...outline.turns, { index: 18, turnNumber: 19, prompt: "Next question" },
    ] };
    await send({ type: "turnOutlineState", outline: appended });
    assert.equal(await activeIndex(), "18", "a dispatched request must release tail following");
    await reply(dispatched, "confirmed");
    assert.equal(await activeIndex(), "18", "late confirmation cannot override a new turn");
    await send({ type: "turnOutlineState", outline: { ...outline, sessionId: "other" } });
    const first = await request(4);
    assert.deepEqual(await busyIndices(), [4], "give immediate feedback on the requested dot");
    assert.equal(await frame.locator('.tdr-node[aria-busy="true"]').evaluate(btn => getComputedStyle(btn).cursor), "progress");
    await send({ type: "turnOutlineState", outline: { ...outline, sessionId: "other" } });
    assert.deepEqual(await busyIndices(), [4], "refresh preserves the pending target");
    assert.equal(await activeIndex(), "17", "sending must retain the previous ring");
    await reply(first, "dispatched");
    assert.deepEqual(await busyIndices(), []);
    assert.equal(await activeIndex(), "17");
    await frame.waitForFunction(() => document.querySelector("#turnHoverText").textContent.includes("Jump request sent"));
    await reply(first, "confirmed");
    assert.equal(await activeIndex(), "4");
    const failed = await request(8);
    await reply(failed, "failed");
    assert.deepEqual(await busyIndices(), []);
    assert.equal(await activeIndex(), "4");
    await frame.waitForFunction(() => document.querySelector("#turnHoverText").textContent.includes("click to retry"));
    await reply(failed, "confirmed");
    assert.equal(await activeIndex(), "4", "an already failed request is terminal");
    const retry = await request(8);
    const newer = await request(9);
    await reply(retry, "confirmed");
    assert.deepEqual(await busyIndices(), [9], "a stale reply must leave the retry busy");
    await reply(newer, "confirmed", { sessionId: "fixture" });
    await reply(newer, "confirmed", { turnIndex: 8 });
    assert.equal(await activeIndex(), "4", "ignore stale requests and mismatched acknowledgements");
    await reply(newer, "confirmed");
    assert.deepEqual(await busyIndices(), []);
    assert.equal(await activeIndex(), "9");
    const delayed = await request(8);
    await send({ type: "turnOutlineState", outline });
    assert.deepEqual(await busyIndices(), [], "switching sessions clears the indicator");
    await reply(delayed, "confirmed");
    assert.equal(await activeIndex(), "17");
    const finalRetry = await request(8);
    await reply(finalRetry, "confirmed");
    assert.equal(await activeIndex(), "8");
    // 拖入文件时，先前聚焦的按钮不再接收键盘跳转。旧回执可以清理等待状态，但不能关闭附件区。
    const beforeDrag = await request(5);
    const countBeforeDrag = (await jumps()).length;
    await preview(true);
    await frame.locator(".tdr-node").nth(5).press("Enter");
    assert.equal((await jumps()).length, countBeforeDrag);
    await reply(beforeDrag, "dispatched");
    assert.deepEqual(await busyIndices(), []);
    assert.ok(await frame.evaluate(() => document.body.classList.contains("is-dropzone")));
    await preview(false);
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
    // 返回首页后，不留下旧会话的可点击按钮或等待状态。再次进入时也不能接收旧回执。
    const leaving = await request(6);
    await send({ type: "turnOutlineState", outline: null });
    assert.equal(await dots.count(), 0);
    await send({ type: "turnOutlineState", outline });
    await reply(leaving, "confirmed");
    assert.equal(await activeIndex(), "17");
    assert.deepEqual(await busyIndices(), []);
    await checkLongTranscript(page, frame, send);
    console.log("Turn rail gestures, pending indicators, drag isolation, tail updates and 10,001-turn navigation passed");
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
