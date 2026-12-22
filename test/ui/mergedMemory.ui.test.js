// 在浏览器中验证合并记忆的搜索、编辑、筛选与复制
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { showMergedMemory } = require("../../src/services/mergedMemoryPanel");
const { mergeSessionGroups, readSessionGroups, saveGroupMemory } = require("../../src/core/sessionGroups");
const { syncProjectSharedMemory } = require("../../src/core/projectMemory");

const suspicious = '<img src="https://external.test/x" onerror="throw Error(42)">';
const task = "Check project ownership";

// 真实分组与真实历史解析，全部写在临时目录。工作区、剪贴板和厂商账号不参与。
function fixture(home) {
  const write = (harness, id, title, projectPath, records) => {
    const filePath = records ? path.join(home, id + ".jsonl") : "";
    if (records) fs.writeFileSync(filePath, records.map(r => JSON.stringify(r)).join("\n") + "\n");
    return { key: harness + ":" + id, id, title, harness, projectPath, filePath };
  };
  const sources = [
    write("codex", "a", "Build", "/work/Hub", [
      { type: "session_meta", payload: { id: "a" } },
      { type: "event_msg", payload: { type: "user_message", message: "Task: " + task + "\nDecision: Mode: A\n" + suspicious } },
    ]),
    write("claude", "b", "Research", "/work/Papers", [
      { type: "user", message: { role: "user", content: "任务：" + task + "\nDecision: Mode: B" } },
    ]),
    write("antigravity", "c", "Design", ""),
  ];
  Object.assign(sources[0], { gitRepoRoot: "/work/Hub", gitBranch: "feature/menu", gitRepoDirtyCount: 2 });
  const [group] = mergeSessionGroups("codex:a", ["claude:b", "antigravity:c"], home, { mergedAt: Date.now() });
  return { group, sources };
}

// 只替换 VS Code API。由生产面板模板、脚本和服务完整处理每一次点击及其回执。
async function verify(browser, home) {
  const { group, sources } = fixture(home);
  const page = await browser.newPage({ viewport: { width: 1030, height: 800 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  const events = [];
  const reviewed = [];
  let receive, dispose, clipboard, snapshot, rejectCopy;
  let queue = Promise.resolve();
  const send = msg => page.evaluate(payload => new Promise(resolve => {
    frames[0].addEventListener("message", () => resolve(), { once: true });
    frames[0].postMessage(payload, window.origin);
  }), msg);
  const webview = {
    asWebviewUri: file => "https://hub.test/" + path.basename(file),
    cspSource: "https://hub.test",
    onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
    postMessage(msg) { snapshot = msg; queue = queue.then(() => send(msg)); return queue; },
  };
  const vscode = {
    Uri: { joinPath: path.join, file: file => file }, ViewColumn: { Active: 1 },
    env: { clipboard: { async writeText(text) {
      if (rejectCopy) throw Error("Clipboard unavailable.");
      clipboard = text;
    } } },
    window: {
      createWebviewPanel: () => ({ webview, onDidDispose(fn) { dispose = fn; } }),
      showWarningMessage: async () => "Delete",
      setStatusBarMessage() {},
    },
  };
  showMergedMemory(vscode, {
    onReviewed: (key, at) => reviewed.push([key, at]),
    baseHome: home, group, resolveSources: () => sources,
    onHistory: () => events.push("history"), onRemove: (_, key) => events.push(key),
  });
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const { pathname, origin } = new URL(route.request().url());
    if (origin !== "https://hub.test") {
      errors.push("Unexpected network request to " + origin);
      return route.abort();
    }
    if (pathname === "/") return route.fulfill({ contentType: "text/html",
      body: '<body style="margin:0"><iframe style="width:100%; height:100vh; border:0" src="/panel"></iframe>' });
    if (pathname === "/panel") return route.fulfill({ contentType: "text/html", body: webview.html });
    if (pathname === "/mergedMemoryWebview.js" || pathname === "/mergedMemory.css") {
      const filename = pathname === "/mergedMemoryWebview.js" ? "mergedMemoryWebview.js" : "mergedMemory.css";
      return route.fulfill({ path: path.join(__dirname, "../..", "media", filename) });
    }
    return route.abort();
  });
  await page.exposeFunction("emitToHost", async msg => { await receive(msg); await queue; });
  await page.addInitScript(() => {
    window.acquireVsCodeApi = () => ({ postMessage: msg => { window.ack = window.emitToHost(msg); } });
  });
  await page.goto("https://hub.test/");
  const panel = page.frames().find(frame => frame.url().endsWith("/panel"));
  const button = (name, parent = panel) => parent.getByRole("button", { name, exact: true });
  const row = text => panel.locator("article").filter({ hasText: text });
  const tab = prefix => panel.locator(".tabs button").filter({ hasText: prefix });
  const wait = () => panel.evaluate(() => window.ack);
  async function click(name, parent) {
    await button(name, parent).click();
    await wait();
  }

  await wait();
  const progress = panel.locator(".progress");
  assert.deepEqual(reviewed, [[group.targetKey, group.lastMerge.at]]);
  assert.match(await progress.innerText(), /\+2 chats · 0 files moved/);
  assert.match(await progress.innerText(), /feature\/menu · 2 uncommitted/);
  assert.equal(await button("Copy progress").count(), 0);
  assert.match(await progress.innerText(), /OpenAI Skydive · Manual/);
  // 没有可复制的进度也能带回结果。打开或取消都不应读写剪贴板或保存草稿。
  const result = panel.getByLabel("Skydive result");
  await click("Paste result…");
  assert.equal(await result.inputValue(), "");
  await result.fill("Unsubmitted result");
  await click("Cancel");
  assert.equal(clipboard, undefined);
  assert.deepEqual(readSessionGroups(home), [group]);
  await click("Review handoff…");
  assert.equal(await panel.getByLabel("Handoff text").inputValue(), "");
  assert.equal(await button("Add target project pins").count(), 0);
  await click("Cancel");
  assert.equal(await panel.locator("article").count(), 4);
  assert.equal(await panel.getByText("Antigravity · Unavailable").count(), 1);
  assert.equal(await button("Remove Build from group").count(), 0);
  // 跨来源状态和空引用不能替换当前画面。
  await panel.evaluate(msg => window.dispatchEvent(new MessageEvent("message", {
    data: msg, origin: "https://foreign.test", source: window,
  })), { ...snapshot, revision: "foreign", items: [] });
  await send({ ...snapshot, revision: "malformed", items: [{ ...snapshot.items[0], refs: [null] }] });
  assert.equal(await panel.locator("article").count(), 4);
  const search = panel.getByRole("searchbox");
  await search.fill("任务：");
  assert.equal(await panel.locator("article").count(), 1);
  await panel.locator(".quotes summary").click();
  await panel.locator("blockquote").first().waitFor();
  assert.equal(await panel.locator("blockquote").count(), 2);
  await search.fill("");
  assert.equal(await row(suspicious).count(), 1);
  assert.equal(await panel.locator("img").count(), 0);
  await click("Papers");
  assert.equal(await row(task).count(), 1);
  assert.equal(await row(suspicious).count(), 0);
  assert.equal(await row("Mode: A").count(), 1, "keep counterpart visible when filtering conflicts");
  await click("Papers ×");
  const virtual = snapshot.sources.map((source, i) => ({
    ...source, projectPath: "", projectName: "Group " + i, projectKey: "project:" + i,
  }));
  await send({ ...snapshot, sources: virtual, revision: "virtual" });
  await button("Group 1").click();
  assert.equal(await row(suspicious).count(), 0);
  assert.equal(await row(task).count(), 1);
  await button("Group 1 ×").click();
  await send(snapshot);
  await tab("Conflicts").click();
  await click("Choose", row("Mode: A"));
  assert.equal(await row("Mode: B").isVisible(), false);
  await click("Copy group context");
  assert.match(clipboard, /Mode: A/);
  assert.doesNotMatch(clipboard, /Mode: B/);
  await click("Undo choice");
  await tab("All").click();
  await click("Pin", row(task));
  await tab("Pinned").click();
  await click("Hide");
  await click("Copy group context");
  assert.doesNotMatch(clipboard, /Check project ownership/);
  await tab("Hidden").click();
  await click("Restore");
  await tab("All").click();

  const input = panel.getByLabel("Memory text");
  await click("Edit", row(task));
  await input.fill("Reviewed");
  await click("Save");
  assert.equal(await input.isVisible(), false);
  await click("Refresh");
  assert.equal(await row("Reviewed").count(), 1);
  await click("Revert edit");
  assert.equal(await row(task).count(), 1);
  await click("+ Add memory");
  await input.fill("New requirement");
  await panel.getByLabel("Category").selectOption("requirement");
  await input.press("Control+Enter");
  await wait();
  assert.equal(await row("New requirement").count(), 1);
  await click("Delete…");
  assert.equal(await row("New requirement").count(), 0);

  // 另一窗口修改了记忆时，不丢草稿，不覆盖外部写入。
  await click("+ Add memory");
  await input.fill("Unfinished");
  await send({ type: "reopen" });
  assert.equal(await input.inputValue(), "Unfinished");
  saveGroupMemory(readSessionGroups(home)[0], [], home);
  await click("Save");
  assert.equal(await input.inputValue(), "Unfinished");
  assert.equal(await panel.getByRole("alert").isVisible(), true);
  await send({ ...snapshot, revision: "stale" });
  assert.equal(await button("Save").isDisabled(), true);
  await click("Cancel");
  await send(snapshot);
  await click("Refresh");
  fs.appendFileSync(sources[1].filePath, JSON.stringify({
    type: "assistant", timestamp: new Date().toISOString(), message: {role: "assistant", content: "The menu is ready.\n" + suspicious},
  }) + "\n");
  const projectPath = path.join(fs.realpathSync(home), "Hub");
  fs.mkdirSync(projectPath);
  sources[0].projectPath = projectPath;
  vscode.workspace = { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: projectPath } }] };
  syncProjectSharedMemory({ baseHome: home, projectPath, appendPinnedNote: "Opt-in project pin" });
  await send({ type: "reopen" });
  await progress.getByText(/The menu is ready/).waitFor();
  assert.equal(await progress.locator("img").count(), 0);
  await click("Copy progress");
  assert.match(clipboard, /Research[\s\S]*The menu is ready/);
  assert.doesNotMatch(clipboard, /feature\/menu|\/work\/Hub/);

  // 预览和取消不复制。只有明确确认时才复制用户审阅后的完整文本。
  const original = clipboard;
  const before = readSessionGroups(home);
  const handoff = panel.getByLabel("Handoff text");
  await click("Review handoff…");
  const preview = await handoff.inputValue();
  assert.ok(preview.includes(original));
  assert.doesNotMatch(preview, /feature\/menu|\/work\/Hub|Mode: A|Opt-in project pin/);
  assert.ok(!preview.includes(projectPath));
  assert.equal(clipboard, original);
  await click("Add target project pins");
  assert.ok((await handoff.inputValue()).endsWith("- Opt-in project pin"));
  assert.equal(await button("Add target project pins").isDisabled(), true);
  await handoff.fill("Discard this edit");
  await click("Cancel");
  assert.equal(clipboard, original);
  assert.deepEqual(readSessionGroups(home), before);
  await click("Review handoff…");
  assert.equal(await handoff.inputValue(), preview);
  await click("Add target project pins");
  const edited = "Check only this change.\n菜单状态待核实。";
  await handoff.fill(edited);
  await send({ type: "reopen" });
  rejectCopy = true;
  await click("Copy to clipboard");
  assert.equal(clipboard, original);
  assert.equal(await handoff.inputValue(), edited);
  assert.match(await panel.getByRole("alert").textContent(), /Clipboard unavailable/);
  rejectCopy = false;
  await click("Copy to clipboard");
  assert.equal(await panel.getByRole("dialog").count(), 0);
  assert.equal(clipboard, edited);
  assert.deepEqual(readSessionGroups(home), before);

  await click("Paste result…");
  assert.equal(await result.inputValue(), "");
  const tooLong = "x".repeat(4001);
  await result.fill(tooLong);
  await click("Save group note");
  assert.equal(await result.inputValue(), tooLong);
  assert.equal(await panel.getByRole("alert").isVisible(), true);
  assert.deepEqual(readSessionGroups(home), before);
  const returned = "Check still pending\n" + suspicious;
  await result.fill(returned);
  await click("Save group note");
  await click("Refresh");
  const notes = readSessionGroups(home)[0].memory.filter(item => item.custom);
  assert.equal(notes.length, 1);
  assert.ok(!notes[0].pinned && notes[0].kind === "note");
  assert.ok(notes[0].text.startsWith("OpenAI Skydive · manual · unverified"));
  assert.ok(notes[0].text.endsWith(returned));
  assert.equal(await row("Check still pending").count(), 1);
  assert.equal(await panel.locator("img").count(), 0);
  assert.equal(clipboard, edited);
  await click("History");
  await click("Remove Research from group");
  await click("Dissolve group…");
  assert.deepEqual(events, ["history", "claude:b", "codex:a"]);
  await send({ ...snapshot, revision: "notices", warnings: ["First warning.", "Another warning."] });
  assert.equal(await panel.getByText("Source notices · 2").isVisible(), true);
  await send({ ...snapshot, revision: "empty", items: [], warnings: ["One source unavailable."] });
  assert.equal(await panel.getByRole("status").textContent(), "One source unavailable.");
  assert.equal(await panel.locator(".empty").count(), 1);
  await page.setViewportSize({ width: 314, height: 680 });
  const title = "Long title / 长文本 " + "x".repeat(120);
  await send({ ...snapshot, sources: [{ ...snapshot.sources[0], title }, ...snapshot.sources.slice(1)] });
  assert.equal(await panel.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  dispose();
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined,
    args: process.platform === "linux" ? ["--no-sandbox"] : [] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-memory-ui-"));
  try {
    await verify(browser, home);
    console.log("Merged memory UI passed");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
