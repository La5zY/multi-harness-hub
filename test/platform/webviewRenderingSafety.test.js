// 验证界面渲染中的文本转义、消息来源和输入边界
"use strict";
const { setImmediate: yieldToHost } = require("node:timers/promises");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const http = require("node:http");
const { promisify } = require("node:util");
const exec = promisify(require("node:child_process").execFile);

const opened = [];
const vscode = {
  Uri: { joinPath: (root, ...parts) => new URL(parts.join("/"), root).href, parse: url => url },
  env: { openExternal: url => opened.push(url) },
  workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) },
};
const loader = Module._load;
let NexusDashboardController, buildNexusDashboardHtml, buildAgentSessionsSidebarHtml, buildTurnRailHtml;
try {
  Module._load = function(name, ...args) { return name === "vscode" ? vscode : loader.call(this, name, ...args); };
  ({ NexusDashboardController } = require("../../src/services/nexusDashboardPanel"));
  ({ buildNexusDashboardHtml } = require("../../src/ui/nexusDashboardTemplate"));
  ({ buildAgentSessionsSidebarHtml } = require("../../src/ui/agentSessionsSidebarTemplate"));
  ({ buildTurnRailHtml } = require("../../src/ui/turnRailTemplate"));
} finally { Module._load = loader; }

test("Nexus obeys the auto-open setting, waits for ready and ignores stale panel messages and feed results", async t => {
  const panels = [], releases = [];
  let enabled = false;
  vscode.ViewColumn = { One: 1 };
  vscode.window = {
    tabGroups: { all: [] },
    createWebviewPanel() {
      const panel = {
        sent: [], reveal() {}, onDidChangeViewState(fn) { this.viewChanged = fn; },
        onDidDispose(fn) { this.dispose = fn; },
        webview: {
          asWebviewUri: uri => uri, onDidReceiveMessage(fn) { panel.receive = fn; },
          postMessage(message) { panel.sent.push(message); },
        },
      };
      panels.push(panel);
      return panel;
    },
  };
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    get: (name, fallback) => name === "showWelcomeOnStartup" ? enabled : fallback,
  }));
  const dashboard = new NexusDashboardController("https://local.test/");
  dashboard.pushNexusState = () => {};
  dashboard._news = {
    getCachedEdition: () => null, isFresh: () => false,
    getEdition: () => new Promise(resolve => { releases.push(resolve); }),
  };
  t.after(() => { dashboard.dispose(); delete vscode.window; delete vscode.ViewColumn; });
  await dashboard.onTabsChanged();
  assert.equal(panels.length, 0);
  dashboard.show(false, "briefing");
  dashboard.show(false, "nexus");
  const [old] = panels;
  assert.deepEqual(old.sent, []);
  await old.receive({ type: "ready" });
  assert.deepEqual(old.sent.filter(m => m.type === "switchMode"), [{ type: "switchMode", mode: "nexus" }]);
  old.dispose();
  enabled = true;
  await dashboard.onTabsChanged();
  assert.equal(panels.length, 1, "manual dismissal is respected");
  dashboard.show(false, "briefing");
  const fresh = panels[1];
  await old.receive({ type: "ready" });
  old.dispose();
  assert.deepEqual(fresh.sent, []);
  await fresh.receive({ type: "ready" });
  assert.deepEqual(fresh.sent.filter(m => m.type === "switchMode"), [{ type: "switchMode", mode: "briefing" }]);
  dashboard.refresh(true);
  assert.equal(releases.length, 3);
  for (const index of [2, 1, 0]) releases[index]({ index });
  await yieldToHost();
  assert.deepEqual(fresh.sent.filter(m => m.edition).map(m => m.edition.index), [2]);
});

test("briefing coalesces identical refreshes but never reuses another feed's cache or pending fetch", async t => {
  const { NewsBriefingService } = require("../../src/core/newsFeed");
  const news = new NewsBriefingService();
  const first = ["https://first.invalid/feed"], next = ["https://next.invalid/feed"];
  news._memoryEdition = { items: [{ title: "First only" }], feedsKey: JSON.stringify(first) };
  const observed = [];
  // 离线验证切换订阅源和网络失败，避免写入真实缓存或请求网络。
  t.mock.method(require("node:dns").promises, "lookup", async host => { observed.push(host); return []; });
  const load = customFeeds => news.getEdition({ force: true, customFeeds });
  const results = await Promise.all([load(first), load(first), load(next)]);
  assert.equal(observed.filter(host => host === "first.invalid").length, 1);
  assert.equal(observed.filter(host => host === "next.invalid").length, 1);
  assert.equal(results[0], results[1]);
  assert.equal(results[0].items[0].title, "First only");
  assert.deepEqual(results[2].items, []);
  assert.equal(news.getCachedEdition(next), null);
});

test("dashboard host accepts article and local live-room web links and rejects other URL schemes", async () => {
  const controller = Object.create(NexusDashboardController.prototype);
  for (const url of ["https://example.org/a?q=two%20words", "http://localhost:3000/", "about:blank", "/relative", ""]) {
    await controller._handleMessage({ type: "openExternal", url });
  }
  assert.deepEqual(opened, ["https://example.org/a?q=two%20words", "http://localhost:3000/"]);
});

// 真实 Chromium 使用两套生产模板和 CSP；普通标点必须保留在文本节点或指定原生属性中。
test("dashboard and sidebar render literal labels, preserve controls, limit project renames and replace unsupported feed images", {
  skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the browser fixture",
}, async () => {
  let content = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/") return res.end(content);
    if (/^\/media\/(?:nexusDashboard|agentSessionsSidebar|fileDragAndDrop)\.(js|css)$/.test(req.url)) {
      res.setHeader("Content-Type", req.url.endsWith("js") ? "text/javascript" : "text/css");
      return res.end(fs.readFileSync(path.join(__dirname, "../..", req.url)));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const webview = { cspSource: "'self'", asWebviewUri: uri => uri };
  const label = 'Review <notes> & "quotes"';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-webview-render-"));
  const build = async (html, verify) => {
    const nonce = html.match(/<script nonce="([^"]+)"/)[1];
    const start = '<script nonce="' + nonce + '">window.acquireVsCodeApi=()=>({getState(){},setState(){},postMessage(msg){window.lastMessage=msg}})</script>';
    const end = '<script nonce="' + nonce + '">(' + verify.toString() + ')(' + JSON.stringify(label) + ')</script>';
    content = html.replace("</head>", start + "</head>").replace("</body>", end + "</body>");
    const { stdout: dom } = await exec(process.env.HUB_TEST_CHROMIUM, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--use-mock-keychain",
      "--password-store=basic", "--user-data-dir=" + path.join(dir, "profile"), "--dump-dom", base,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
    assert.match(dom, /<output>verified<\/output>/);
  };
  try {
    await build(buildNexusDashboardHtml(webview, base), function (label) {
      const send = data => window.dispatchEvent(new MessageEvent("message", { origin: window.origin, source: window, data }));
      const at = s => document.querySelector(s);
      const branch = "feature/" + "session-merge-memory-".repeat(8);
      send({ type: "nexusState", board: {
        isProjectPinned: true, focusedProjectCards: [{ title: label, harness: "codex", gitBranch: branch, subagents: [
          { name: label, report: label, status: "running", startedAt: 10, workedMs: 2000 }
        ] }], sideChat: { title: label, harness: "claude", projectId: "two", projectPath: "/work", totalPhases: 3, donePhases: 2 },
        parallelFlow: { active: true, agents: [{ title: label, harness: "antigravity", runningSubagents: 2 }] },
        focusedProject: { name: label, path: "/work" }, effectiveProjectPath: "/work", effectiveProjectName: label,
        gitRadar: { branch, dirtyCount: 1, totalAdded: 12345678, totalDeleted: 9876543,
          files: [{ name: label, relPath: label, added: 12345678, deleted: 9876543 }],
          worktrees: [{ branch, path: "/work" }, { branch, path: "/work2" }] },
        computePulse: { todayLabel: label, shares: { codex: 75, claude: 25 } },
      } });
      const labels = [".scr-title", ".pf-agent-title", ".sc-w-name", ".rr-name", "#missionTriggerLabel", ".cf-stats strong"];
      window.dispatchEvent(new MessageEvent("message", { origin: "https://other.invalid", source: window, data: { type: "nexusState", board: {} } }));
      const valid = labels.every(s => at(s)?.textContent === label && at(s)?.children.length === 0) &&
        at(".sc-w-name").dataset.tip === label && at(".rr-main").dataset.tip === label &&
        at("#openFocusedTerminalBtn").dataset.tip.includes(label) && at(".cf-seg.cdx").style.width === "75%";
      at(".scr-main-btn").click();
      if (window.lastMessage.type !== "focusDashboardProject" || window.lastMessage.projectId !== "two" ||
          window.lastMessage.projectPath !== "/work") return;
      // 验证窄面板与常规宽度。键盘聚焦会额外展开 Diff、审查操作。
      at(".rr-main").focus();
      const canvas = at("#missionCanvas");
      for (const width of [280, 340, 525, 750]) {
        canvas.style.width = width + "px";
        const ref = at(".sch-branch").getBoundingClientRect();
        const totals = at(".changes-totals").getBoundingClientRect();
        if (!ref.width || !totals.width || (ref.right > totals.left && ref.top < totals.bottom && totals.top < ref.bottom) ||
            at(".sch-branch").textContent !== "⎇ " + branch || at(".vp-delta-add").textContent !== "+12345678" ||
            at(".vp-delta-del").textContent !== "-9876543" || !at(".rr-acts").offsetWidth ||
            [canvas, at(".stage-card"), at(".radar-panel")].some(el => el.scrollWidth > el.clientWidth + 1)) return;
      }
      canvas.style.width = "";
      at("#openFocusedTerminalBtn").click();
      if (window.lastMessage.type !== "openProjectTerminal" || window.lastMessage.projectPath !== "/work") return;
      const tasks = Array.from({length:8},(_,i) => ({id:"task"+i,title:"Step "+i,assignee:"codex",
        status:i === 4 ? "approved" : "done",cardVersion:"v"+i}));
      send({type:"nexusState",board:{focusedProject:{id:"a",name:"A"},effectiveProjectPath:"/work",
        taskBoard:{tasks,version:"board"}}});
      const strip = at("#studioDagStrip");
      strip.style.width = "250px";
      if (!at(".dag-task-pill").textContent.includes("Step 4") || strip.scrollWidth > strip.clientWidth + 1) return;
      at("button.dag-go").click();
      if (window.lastMessage.taskId !== "task4" || window.lastMessage.expectedTaskVersion !== "v4") return;
      at("#studioDagStrip button[aria-expanded=false]").click();
      if (strip.querySelectorAll(".dag-task-pill").length !== 8) return;
      at("#studioDagStrip button[aria-expanded=true]").click();
      if (strip.querySelectorAll(".dag-task-pill").length !== 4) return;
      [...strip.querySelectorAll("button")].find(b => b.textContent === "Run plan").click();
      if (window.lastMessage.type !== "workflowAction" || window.lastMessage.version !== "board") return;
      send({ type: "nexusState", board: { focusedProject: { id: "b", name: "B" },
        effectiveProjectPath: "", effectiveProjectName: "B", gitRadar: { hasGit: false } } });
      if (!at("#openFocusedTerminalBtn").hidden || at("#missionTriggerLabel").textContent !== "B" ||
          !at(".rcs-quiet").textContent.includes("no folder") || at("#projectDockPanel, .dock-list")) return;
      at("#openFocusedMemoryBtn").click();
      if (window.lastMessage.type !== "openProjectMemory" || window.lastMessage.projectPath !== "" ||
          window.lastMessage.projectName !== "B") return;
      send({ type: "nexusState", board: { focusedProject: { name: "Workspace" },
        effectiveProjectPath: "", effectiveProjectName: "", gitRadar: { hasGit: false } } });
      at("#openFocusedMemoryBtn").click();
      if (window.lastMessage.projectName !== "" || !at(".rcs-quiet").textContent.includes("Select a project")) return;
      send({ type: "switchMode", mode: "briefing" });
      send({ type: "briefingState", edition: { items: [{ id: "one", title: label, sourceName: "Example", image: "about:blank" }] } });
      if (!valid || !at(".img-fallback") || at(".lead-spread img")) return;
      send({ type: "briefingState", edition: null, loading: true });
      if (!at("#editorialBody").textContent.includes(label) && at(".loading-state")) {
        document.body.appendChild(document.createElement("output")).textContent = "verified";
      }
    });
    await build(buildAgentSessionsSidebarHtml(webview, base, [{ id: "codex", name: label }]), function (label) {
      const project = {
        id: "fixture", name: "Old", harness: "codex", sessions: [],
        harnessNames: { codex: "Old", claude: "Legacy", other: "Preserve" },
        backingProjects: [{ harness: "codex", name: "Old" }, { harness: "claude", name: "Legacy" }],
      };
      window.dispatchEvent(new MessageEvent("message", {
        origin: window.origin, source: window, data: { type: "state", projects: [project], counts: { all: label, codex: 2 } },
      }));
      window.dispatchEvent(new MessageEvent("message", { origin: "https://other.invalid", source: window, data: { type: "state", counts: {all: 99} } }));
      const count = document.querySelector("#cnt-all");
      if (count.textContent !== label || count.children.length || document.querySelector("#cnt-codex").textContent !== "2") return;
      // 验证 F2 改名只同步项目已有的受支持模型，并使用原名向宿主发出请求。
      document.querySelector(".project-header").dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
      const input = document.querySelector(".rename-input");
      input.value = label;
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      const names = project.harnessNames;
      const request = window.lastMessage;
      if (names.codex === label && names.claude === label && names.other === "Preserve" && !Object.hasOwn(names, "antigravity") &&
          request.type === "renameProject" && request.newName === label && request.oldName === "Old" &&
          request.backingProjects.map(item => item.name).join(",") === "Old,Legacy") {
        document.body.appendChild(document.createElement("output")).textContent = "verified";
      }
    });
  } finally {
    await new Promise(resolve => { server.close(resolve); });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 指向 VS Code 安装包内 out/vs/workbench/contrib/webview/browser/pre 目录。
// 通过原版包装页的 MessagePort 投递消息，保留它的 CSP、沙箱和 acquireVsCodeApi 引导。
test("VS Code webview wrapper forwards queued and live updates while direct cross-origin messages are ignored", {
  skip: !process.env.HUB_TEST_WEBVIEW_PRE && "Set HUB_TEST_WEBVIEW_PRE and install playwright-core to test the installed wrapper",
}, async t => {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || process.env.HUB_TEST_CHROMIUM });
  t.after(() => browser.close());
  const parentOrigin = "https://workbench.test";
  const salt = "render-fixture";
  const hash = require("node:crypto").createHash("sha256").update(JSON.stringify({ parentOrigin, salt })).digest("hex");
  const origin = "https://" + BigInt("0x" + hash).toString(32).padStart(52, "0") + ".webview.test";
  const params = new URLSearchParams({ parentOrigin, origin: salt, id: "fixture", platform: "electron", disableServiceWorker: "1" });
  const webview = { cspSource: "'self'", asWebviewUri: uri => uri };
  const base = origin + "/";
  const cases = [
    {
      name: "dashboard", html: buildNexusDashboardHtml(webview, base),
      initial: { type: "switchMode", mode: "briefing" }, update: { type: "switchMode", mode: "nexus" },
      initialSelector: 'body[data-mode="briefing"]', updatedSelector: 'body[data-mode="nexus"]',
    },
    {
      name: "sidebar", html: buildAgentSessionsSidebarHtml(webview, base, [{ id: "codex", name: "Codex" }]),
      initial: { type: "state", counts: { all: 4 } }, update: { type: "state", counts: { all: 7 } },
      initialSelector: '#cnt-all:text-is("4")', updatedSelector: '#cnt-all:text-is("7")',
    },
    {
      name: "turn rail", html: buildTurnRailHtml(webview, base, "codex"),
      initial: { type: "turnOutlineState", outline: { harness: "codex", sessionId: "fixture", turns: [
        { index: 0, turnNumber: 1, prompt: "Question" },
      ] } },
      update: { type: "turnOutlineState", outline: null },
      initialSelector: "#turnRailNav:not([hidden])", updatedSelector: "#turnRailNav[hidden]",
    },
  ];
  for (const { name, html, initial, update, initialSelector, updatedSelector } of cases) {
    await t.test(name, async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      page.setDefaultTimeout(5000);
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin === parentOrigin) return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
        if (url.origin !== origin) return route.abort();
        if (["/index.html", "/fake.html"].includes(url.pathname)) {
          return route.fulfill({ path: path.join(process.env.HUB_TEST_WEBVIEW_PRE, url.pathname) });
        }
        if (/^\/media\/(?:agentSessionsSidebar|nexusDashboard|turnRail|fileDragAndDrop)\.(?:css|js)$/.test(url.pathname)) {
          return route.fulfill({ path: path.join(__dirname, "../..", url.pathname) });
        }
        return route.abort();
      });
      await page.goto(parentOrigin);
      await page.evaluate(({ src, html, initial }) => {
        const wrapper = document.createElement("iframe");
        wrapper.src = src;
        window.addEventListener("message", event => {
          if (event.source !== wrapper.contentWindow || event.origin !== new URL(src).origin || event.data.channel !== "webview-ready") return;
          window.port = event.ports[0];
          port.postMessage({ channel: "content", args: { contents: html, options: { allowScripts: true } } });
          port.postMessage({ channel: "message", args: { message: initial } });
        });
        document.body.appendChild(wrapper);
      }, { src: base + "index.html?" + params, html, initial });
      const content = await page.frameLocator("iframe").locator("#active-frame").elementHandle();
      const frame = await content.contentFrame();
      await frame.locator(initialSelector).waitFor({ state: "attached" });
      assert.equal(await frame.evaluate(() => window.parent === window), true);
      // 来源为空的合成事件即使携带同源字符串也不得更新界面。
      await frame.evaluate(data => window.dispatchEvent(new MessageEvent("message", { origin: window.origin, data })), update);
      assert.equal(await frame.locator(initialSelector).count(), 1);
      // 先从外层跨源窗口直发，再经包装页发送完全相同的更新。等浏览器确实投递后再读状态。
      await frame.evaluate(() => window.addEventListener("message", e => { window.receivedOrigin = e.origin; }));
      await page.evaluate(({ update, origin }) => frames[0].frames[0].postMessage(update, origin), { update, origin });
      await frame.waitForFunction(expected => window.receivedOrigin === expected, parentOrigin);
      assert.equal(await frame.locator(initialSelector).count(), 1);
      await page.evaluate(message => port.postMessage({ channel: "message", args: { message } }), update);
      await frame.waitForFunction(expected => window.receivedOrigin === expected, origin);
      assert.equal(await frame.locator(updatedSelector).count(), 1);
    });
  }
});
