// 在编辑器内验证拖放层与原生输入框的事件交接
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { assertStandaloneCodeHost } = require("./fixtures/standaloneCodeHost");

const root = path.join(__dirname, "../..");

// 原生监听器保留 Codex 的事件接管规则；所有文件与状态都来自隔离测试目录。
function nativeHtml() {
  return `<!doctype html><html><head><style>
    html,body{height:100%;margin:0;background:#17212b;color:#fff;font:16px sans-serif}
    #native-target{box-sizing:border-box;height:100%;padding:24px;border:3px solid #4ab}
    #composer{margin-top:24px;padding:16px;border:1px solid #aaa;min-height:60px}
  </style></head><body><div id="native-target">Synthetic native attachment target
  <div id="composer" contenteditable="true">Fixture composer</div></div><script>
  const api=acquireVsCodeApi();
  window.fixtureEvents=[];window.fixtureNative=true;window.fixtureLocked=false;
  const target=document.getElementById('native-target');
  function isFiles(dt){return !!dt&&(Array.from(dt.items||[]).some(x=>x.kind==='file')||Array.from(dt.types||[]).includes('Files'));}
  function record(e){window.fixtureEvents.push({type:e.type,trusted:e.isTrusted,types:Array.from(e.dataTransfer?.types||[]),files:Array.from(e.dataTransfer?.files||[]).map(f=>({name:f.name,size:f.size})),locked:window.fixtureLocked});}
  for(const type of ['dragenter','dragover','dragleave','drop']){
    target.addEventListener(type,e=>{
      record(e);
      if(!window.fixtureNative||!isFiles(e.dataTransfer))return;
      if(type==='dragenter'||type==='dragover'){e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect=window.fixtureLocked?'none':'copy';}
      if(type==='drop'){e.preventDefault();e.stopPropagation();if(!window.fixtureLocked)api.postMessage({type:'nativeDrop',files:Array.from(e.dataTransfer.files).map(f=>({name:f.name,size:f.size}))});}
    },true);
  }
  </script></body></html>`;
}

// 启动无登录、无用户扩展、无真实工作区数据的原生 VS Code 宿主。
async function launchFixture(chromium, { finder = false } = {}) {
  assertStandaloneCodeHost();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-attachment-workbench-"));
  const profile = path.join(dir, "profile");
  const extension = path.join(dir, "fixture");
  const workspace = path.join(dir, "workspace");
  for (const p of [extension, workspace, path.join(extension, "media")]) fs.mkdirSync(p, { recursive: true });
  for (const name of ["fileDragAndDrop.js", "sideDropzone.js", "sideDropzone.css", "agentSessionsSidebar.js", "agentSessionsSidebar.css"]) fs.copyFileSync(path.join(root, "media", name), path.join(extension, "media", name));
  fs.copyFileSync(path.join(root, "src/ui/sideDropzoneTemplate.js"), path.join(extension, "sideDropzoneTemplate.js"));
  fs.copyFileSync(path.join(root, "src/ui/agentSessionsSidebarTemplate.js"), path.join(extension, "agentSessionsSidebarTemplate.js"));
  if (finder) {
    fs.cpSync(path.join(root, "src"), path.join(extension, "src"), { recursive: true });
    fs.copyFileSync(path.join(root, "test/ui/fixtures/finderAttachmentHost.js"), path.join(extension, "finderAttachmentHost.js"));
  }
  fs.writeFileSync(path.join(extension, "package.json"), JSON.stringify({
    name: "attachment-workbench-fixture", publisher: "fixture", version: "1.0.0",
    engines: { vscode: "^1.90.0" }, main: "./extension.js", activationEvents: ["onStartupFinished"],
    contributes: {
      commands: [
        { command: "attachmentFixture.history", title: "Session History", icon: "$(history)" },
        { command: "attachmentFixture.closeHistory", title: "Hide Session History", icon: "$(history)" },
        { command: "attachmentFixture.newChat", title: "New Session", icon: "$(add)" },
      ],
      menus: { "view/title": [
        { command: "attachmentFixture.history", when: "view == attachmentFixture.native && !attachmentFixture.historyOpen", group: "navigation@1" },
        { command: "attachmentFixture.closeHistory", when: "view == attachmentFixture.native && attachmentFixture.historyOpen", group: "navigation@1" },
        { command: "attachmentFixture.newChat", when: "view == attachmentFixture.native", group: "navigation@2" },
      ] },
      viewsContainers: { secondarySidebar: [{ id: "codexSecondaryViewContainer", title: "Attachment Fixture", icon: "fixture.svg" }] },
      views: { explorer: [{ type: "webview", id: "attachmentFixture.sidebar", name: "Attachment sources" }], codexSecondaryViewContainer: [
        { type: "webview", id: "attachmentFixture.native", name: "Codex fixture", visibility: "visible" },
        { type: "webview", id: "attachmentFixture.rail", name: "Side Chat Dropzone Idle", visibility: "visible" },
      ] },
    },
  }));
  fs.writeFileSync(path.join(extension, "fixture.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="white" d="M2 2h20v20H2z"/></svg>');
  fs.writeFileSync(path.join(extension, "extension.js"), `
    const vscode=require('vscode');const fs=require('node:fs');const path=require('node:path');
    const {buildSideDropzoneHtml}=require('./sideDropzoneTemplate');
    const events=[], messagesFile=${JSON.stringify(path.join(dir, "messages.json"))};
    const save=m=>{events.push(m);fs.writeFileSync(messagesFile+'.tmp',JSON.stringify(events));fs.renameSync(messagesFile+'.tmp',messagesFile);};
    const {buildAgentSessionsSidebarHtml}=require('./agentSessionsSidebarTemplate');
    let rail;
    exports.activate=async context=>{
      // 模拟历史面板在别处被打开。用户仍须能关闭它。
      context.subscriptions.push(
        vscode.commands.registerCommand('attachmentFixture.newChat',()=>{
          save({type:'newChat'});
          return vscode.commands.executeCommand('setContext','attachmentFixture.historyOpen',true);
        }),
        vscode.commands.registerCommand('attachmentFixture.closeHistory',()=>
          vscode.commands.executeCommand('setContext','attachmentFixture.historyOpen',false))
      );
      context.subscriptions.push(vscode.window.registerWebviewViewProvider('attachmentFixture.sidebar',{resolveWebviewView(view){
        view.webview.options={enableScripts:true,localResourceRoots:[vscode.Uri.joinPath(context.extensionUri,'media')]};
        view.webview.html=buildAgentSessionsSidebarHtml(view.webview,context.extensionUri,[{id:'codex',name:'Codex'}]);
        view.webview.onDidReceiveMessage(m=>{
          save(m);
          if(m.type==='ready'){
            const project={id:'sample',name:'Import here',path:${JSON.stringify(workspace)},canOpenFolder:true,harness:'codex',harnesses:['codex'],sessions:[]};
            view.webview.postMessage({type:'state',activeHarness:'codex',projects:[project],sessions:[],standaloneSessions:[]});
          }
          if(m.type==='previewFileDrag' && rail) rail.webview.postMessage({...m,revision:0});
          if(m.type==='internalFileDragState' && rail) {
            rail.title=m.active?'Side Chat Dropzone Active':'Side Chat Dropzone Idle';
            rail.webview.postMessage({type:'externalDragState',active:m.active});
          }
        });
      }}));
      context.subscriptions.push(vscode.window.registerWebviewViewProvider('attachmentFixture.native',{resolveWebviewView(view){
        view.webview.options={enableScripts:true};view.webview.html=${JSON.stringify(nativeHtml())};
        view.webview.onDidReceiveMessage(save);
      }}));
      if (${finder}) require('./finderAttachmentHost')(context, save);
      else context.subscriptions.push(vscode.window.registerWebviewViewProvider('attachmentFixture.rail',{resolveWebviewView(view){
        view.webview.options={enableScripts:true,localResourceRoots:[vscode.Uri.joinPath(context.extensionUri,'media')]};
        rail=view;view.webview.html=buildSideDropzoneHtml(view.webview,context.extensionUri,'codex');
        view.webview.onDidReceiveMessage(m=>{save(m);if(m.type==='setDropzoneState')view.title=m.mode==='dropzone'?'Side Chat Dropzone Active':'Side Chat Dropzone Idle';});
      }}));
      await vscode.commands.executeCommand('attachmentFixture.sidebar.focus');
      await vscode.commands.executeCommand('attachmentFixture.native.focus');
    };`);
  const file = path.join(dir, "attachment-fixture.txt");
  fs.writeFileSync(file, "Synthetic attachment content. No user data.\n");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = process.env.VSCODE_EXECUTABLE || (process.platform === "darwin" ? "/Applications/Visual Studio Code.app/Contents/MacOS/Code" : "code");
  const host = spawn(executable, [
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "--use-inmemory-secretstorage", "--use-mock-keychain", "--disable-extensions", "--remote-debugging-port=0",
    "--locale=en", "--disable-workspace-trust", "--disable-gpu", "--skip-welcome",
    "--user-data-dir=" + profile, "--extensions-dir=" + path.join(dir, "extensions"),
    "--extensionDevelopmentPath=" + extension, workspace,
  ], { env, stdio: "ignore" });
  let browser;
  async function close() {
    if (browser) await browser.close();
    if (host.exitCode === null && host.signalCode === null) {
      const exited = new Promise(resolve => { host.once("exit", resolve); });
      host.kill();
      await Promise.race([exited, delay(3000)]);
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    }
    if (!process.env.HUB_KEEP_UI_FIXTURE) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  try {
    const activePort = path.join(profile, "DevToolsActivePort");
    for (let n = 0; n < 300 && !fs.existsSync(activePort) && host.exitCode === null; n++) await delay(100);
    assert.ok(fs.existsSync(activePort), "isolated VS Code exposes its own CDP endpoint");
    const port = fs.readFileSync(activePort, "utf8").split(/\r?\n/)[0];
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.waitForEvent("page");
    let native;
    for (let n = 0; n < 300 && !native; n++) {
      for (const frame of page.frames()) if (await frame.locator("#native-target").count().catch(() => 0)) native = frame;
      if (!native) await delay(100);
    }
    assert.ok(native, "fixture native webview was resolved by the official pre wrapper");
    await page.evaluate(() => {
      window.fixtureHostDrags = [];
      window.addEventListener("drag", event => {
        window.fixtureHostDrags.push({ type: event.type, trusted: event.isTrusted, targetTag: event.target?.tagName, pointerEvents: event.target?.style?.pointerEvents });
      }, true);
    });
    return { dir, file, pid: host.pid, page, native, browser, context, close };
  } catch (error) { await close(); throw error; }
}

// 从顶层浏览器命中测试派发受信任文件拖放，实际跨过宿主和 portaled iframe。
async function nativeDrop(fixture, name, { receiver = fixture.native, selector = "#composer", dragData } = {}) {
  const { page, native, file, context } = fixture;
  await native.evaluate(() => { window.fixtureEvents = []; });
  await page.evaluate(() => { window.fixtureHostDrags = []; });
  const box = await receiver.locator(selector).boundingBox();
  assert.ok(box && box.width > 10 && box.height > 10, "native target has visible bounds");
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const cdp = await context.newCDPSession(page);
  const data = dragData || { items: [], files: [file], dragOperationsMask: 1 };
  try {
    await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...point, data });
    await delay(150);
    await cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...point, data });
    await delay(100);
    const framesDuring = await page.locator("iframe.webview").evaluateAll(frames => frames.map(f => ({
      pointerEvents: f.style.pointerEvents, computedPointerEvents: getComputedStyle(f).pointerEvents, width: f.getBoundingClientRect().width,
      height: f.getBoundingClientRect().height,
    })));
    await cdp.send("Input.dispatchDragEvent", { type: "drop", ...point, data });
    await delay(250);
    const events = await native.evaluate(() => window.fixtureEvents);
    const result = { name, events, framesDuring, forwardedHostDrags: await page.evaluate(() => window.fixtureHostDrags) };
    console.log(JSON.stringify(result));
    return result;
  } finally { await cdp.send("Input.cancelDragging").catch(() => {}); await cdp.detach(); }
}

// 先建立安装版宿主基线，再显式加载仓库主题；安装版可能另带开机注入的样式。
async function run() {
  const { chromium } = require("playwright-core");
  const fixture = await launchFixture(chromium);
  try {
    let sidebar;
    for (const frame of fixture.page.frames()) if (await frame.locator("#filterChips").count().catch(() => 0)) sidebar = frame;
    assert.ok(sidebar, "the Hub sidebar is visible in the Explorer");
    await sidebar.locator(".project-header").first().waitFor();
    const sidebarDrop = await nativeDrop(fixture, "official-wrapper-sidebar-directory", {
      receiver: sidebar, selector: ".project-header",
    });
    assert.equal(sidebarDrop.framesDuring.filter(f => f.pointerEvents === "none").length, 0,
      "a file entering a Hub import target must not disable the webviews in the VS Code workbench");
    const imported = JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8"))
      .filter(m => m.type === "uploadDroppedEntries" || m.type === "dropFsEntries");
    assert.equal(imported.length, 1, "the file is imported into the targeted project exactly once");
    if (imported[0].entries) {
      assert.deepEqual(Buffer.from(imported[0].entries[0].base64, "base64"), fs.readFileSync(fixture.file));
    } else {
      assert.deepEqual(imported[0].sourcePaths, [fixture.file]);
    }
    const baseline = await nativeDrop(fixture, "installed-host-direct-native");
    assert.ok(baseline.events.some(e => e.type === "drop" && e.trusted && e.files[0]?.name === "attachment-fixture.txt"), "native listener receives trusted drop through official wrapper");
    const css = await fixture.page.addStyleTag({ path: path.join(root, "themes/glass.css") });
    await delay(300);
    const toolbar = fixture.page.locator(".part.auxiliarybar .pane-header .actions");
    const history = toolbar.locator(".action-label.codicon-history");
    const newChat = toolbar.locator(".action-label.codicon-add");
    assert.equal(await history.count(), 1, "the fixture actually contributed its history button");
    assert.equal(await history.isVisible(), false, "the duplicate Session History action is hidden");
    await newChat.click({ timeout: 5000 });
    await toolbar.locator('[aria-label="Hide Session History"]').click({ timeout: 5000 });
    await toolbar.locator('[aria-label="Session History"]').waitFor({ state: "attached", timeout: 5000 });
    assert.equal(await history.isVisible(), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8"))
      .filter(m => m.type === "newChat").length, 1);
    const themed = await nativeDrop(fixture, "official-wrapper-with-hub-css");
    assert.ok(themed.events.some(e => e.type === "drop" && e.trusted), "Hub CSS preserves the native center attachment target");
    let rail;
    for (const frame of fixture.page.frames()) if (await frame.locator("#sideDropOverlay").count().catch(() => 0)) rail = frame;
    assert.ok(rail, "real dropzone script is mounted in its own official webview");
    await nativeDrop(fixture, "official-wrapper-rail-drop", { receiver: rail, selector: "body" });
    const railMessages = JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8")).filter(m => m.type === "attachDroppedFiles");
    console.log(JSON.stringify({ name: "rail-receipts", count: railMessages.length, entryNames: railMessages.flatMap(m => m.entries?.map(e => e.relPath) || []) }));
    assert.equal(railMessages.length, 1, "rail drop emits exactly one host attachment request");
    const [drop] = railMessages;
    assert.deepEqual(drop.failures || [], []);
    assert.equal((drop.filePaths?.length || 0) + (drop.entries?.length || 0), 1);
    if (drop.entries?.length) {
      assert.equal(drop.entries[0].relPath, path.basename(fixture.file));
      assert.deepEqual(Buffer.from(drop.entries[0].base64, "base64"), fs.readFileSync(fixture.file));
    } else {
      assert.deepEqual(drop.filePaths, [fixture.file]);
    }
    // Replay the source webview's real MIME payload through the workbench while the receiver covers the composer.
    const source = sidebar.locator(".project-header").first();
    const items = await source.evaluate(el => {
      const dataTransfer = new DataTransfer();
      el.dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true, cancelable: true }));
      return Array.from(dataTransfer.types, mimeType => ({ mimeType, data: dataTransfer.getData(mimeType) }));
    });
    await rail.locator("body.is-dropzone").waitFor();
    await rail.waitForFunction(() => innerWidth > 100);
    await fixture.page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
    await nativeDrop(fixture, "official-wrapper-hub-source-to-composer", {
      dragData: { items, dragOperationsMask: 1 },
    });
    await source.evaluate(el => {
      const dataTransfer = new DataTransfer();
      dataTransfer.dropEffect = "copy";
      el.dispatchEvent(new DragEvent("dragend", { dataTransfer, bubbles: true }));
    });
    const receipts = JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8"));
    assert.equal(receipts.filter(m => m.type === "attachToSideChat").length, 0);
    const railReceipts = receipts.filter(m => m.type === "attachDroppedFiles");
    assert.equal(railReceipts.length, 2, "one external file drop and one Hub source drop");
    assert.deepEqual(railReceipts.at(-1).filePaths, [path.join(fixture.dir, "workspace")]);
    assert.match(railReceipts.at(-1).dragId, /^[a-f0-9]{32}$/);
    assert.equal(railReceipts.at(-1).dragId, JSON.parse(items.find(i => i.mimeType === "application/x-harness-hub-entry").data).dragId);
    const nativeMessages = () => JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8")).filter(m => m.type === "nativeDrop");
    // 从左侧外部文件拖拽直接跨到输入框中心，全程跳过窄感应带。
    const panel = await sidebar.locator("body").boundingBox();
    const start = { x: panel.x + panel.width * 0.82, y: panel.y + 12 };
    const composer = await fixture.native.locator("#composer").boundingBox();
    const end = { x: composer.x + composer.width / 2, y: composer.y + composer.height / 2 };
    const cdp = await fixture.context.newCDPSession(fixture.page);
    const data = { files: [fixture.file], items: [], dragOperationsMask: 1 };
    const accepted = nativeMessages().length;
    try {
      await rail.waitForFunction(() => innerWidth < 60 && !document.body.classList.contains("is-dropzone"));
      await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...start, data });
      await rail.waitForFunction(() => innerWidth > 100 && document.body.classList.contains("is-dropzone"), null, { timeout: 2500 });
      // 内层已排版时，宿主的合成帧可能仍是窄边。等待实际绘制并模拟进入另一个 iframe。
      await fixture.page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
      await cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...start, data });
      await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...end, data });
      await delay(100);
      await cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...end, data });
      await delay(100);
      await cdp.send("Input.dispatchDragEvent", { type: "drop", ...end, data });
      await delay(250);
      const all = JSON.parse(fs.readFileSync(path.join(fixture.dir, "messages.json"), "utf8"));
      const drops = all.filter(m => m.type === "attachDroppedFiles");
      assert.equal(drops.length, 3, "transit from the sidebar reaches the composer through the Hub exactly once");
      const last = drops.at(-1);
      if (last.entries?.length) assert.deepEqual(Buffer.from(last.entries[0].base64, "base64"), fs.readFileSync(fixture.file));
      else assert.deepEqual(last.filePaths, [fixture.file]);
      assert.equal(nativeMessages().length, accepted, "the composer did not receive a duplicate");
    } finally { await cdp.send("Input.cancelDragging").catch(() => {}); await cdp.detach(); }
    await fixture.native.evaluate(() => { window.fixtureLocked = true; });
    const locked = await nativeDrop(fixture, "official-wrapper-native-submit-lock");
    assert.ok(locked.events.some(e => e.type === "dragenter" && e.trusted && e.locked), "native lock receives dragenter before refusing the file");
    assert.ok(!locked.events.some(e => e.type === "drop"), "dropEffect none prevents the browser from delivering drop");
    assert.equal(nativeMessages().length, accepted, "the simulated native submit lock blocks acceptance");
    await fixture.native.evaluate(() => { window.fixtureLocked = false; });
    await css.evaluate(node => node.remove());
    await fixture.native.evaluate(() => { window.fixtureNative = false; });
    const fallback = await nativeDrop(fixture, "official-wrapper-native-does-not-handle");
    assert.ok(fallback.framesDuring.some(f => f.pointerEvents === "none"), "official pre wrapper requests drag suppression when native did not handle file dragenter");
    console.log("Attachment workbench protocol regression passed; physical Finder drag is not covered");
  } finally { await fixture.close(); }
}

if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { launchFixture };
