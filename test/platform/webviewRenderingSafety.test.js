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
let NexusDashboardController, projectTaskBoardForNexus, buildNexusDashboardHtml, buildAgentSessionsSidebarHtml, buildSideDropzoneHtml;
try {
  Module._load = function(name, ...args) { return name === "vscode" ? vscode : loader.call(this, name, ...args); };
  ({ NexusDashboardController, projectTaskBoardForNexus } = require("../../src/services/nexusDashboardPanel"));
  ({ buildNexusDashboardHtml } = require("../../src/ui/nexusDashboardTemplate"));
  ({ buildAgentSessionsSidebarHtml } = require("../../src/ui/agentSessionsSidebarTemplate"));
  ({ buildSideDropzoneHtml } = require("../../src/ui/sideDropzoneTemplate"));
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
  dashboard.show(false);
  dashboard.show(false);
  const [old] = panels;
  assert.deepEqual(old.sent, []);
  await old.receive({ type: "ready" });
  assert.equal(old.sent.filter(m => m.type === "briefingState").length, 1);
  old.dispose();
  enabled = true;
  await dashboard.onTabsChanged();
  assert.equal(panels.length, 1, "manual dismissal is respected");
  dashboard.show(false);
  const fresh = panels[1];
  await old.receive({ type: "ready" });
  old.dispose();
  assert.deepEqual(fresh.sent, []);
  await fresh.receive({ type: "ready" });
  assert.equal(fresh.sent.filter(m => m.type === "briefingState").length, 1);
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
      if (at("#nexusView") || at("#modeNexusBtn")) return;
      window.dispatchEvent(new MessageEvent("message", { origin: "https://other.invalid", source: window, data: { type: "briefingState", edition: { items: [{ id: "bad", title: "forged", sourceName: "Bad" }] } } }));
      send({ type: "briefingState", edition: { items: [{ id: "one", title: label, sourceName: "Example", rubric: "Research", image: "about:blank" }] } });
      if (at(".lead-headline")?.textContent !== label || !at(".img-fallback") || at(".lead-spread img")) return;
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
      name: "side dropzone", html: buildSideDropzoneHtml(webview, base, "codex"),
      initial: { type: "externalDragState", active: true, revision: 1 },
      update: { type: "externalDragState", active: false, revision: 2 },
      initialSelector: "#sideDropOverlay:not([hidden])", updatedSelector: "#sideDropOverlay[hidden]",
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
        if (/^\/media\/(?:agentSessionsSidebar|nexusDashboard|sideDropzone|fileDragAndDrop)\.(?:css|js)$/.test(url.pathname)) {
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

test("Nexus visual Workflow box renders stage topology, supports temporary in-place step reassignment/editing, preserves drafts across projects (R2), and blocks IME Enter submit (R13)", {
  skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the browser fixture",
}, async (t) => {
  const { editWorkflowTaskFromNexus, getProjectTaskBoard, _writeTaskState } = require("../../src/core/taskBoard");
  let content = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/") return res.end(content);
    if (/^\/media\/(?:nexusDashboard|fileDragAndDrop)\.(js|css)$/.test(req.url)) {
      res.setHeader("Content-Type", req.url.endsWith("js") ? "text/javascript" : "text/css");
      return res.end(fs.readFileSync(path.join(__dirname, "../..", req.url)));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nexus-wf-box-"));
  const baseHome = path.join(dir, "isolated-home");
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 后端单测：临时将已完成/写权限步骤改派给 Claude 时自动降级为 review、失效下游并重置待签字闭环，且拒绝依赖环
  const repoDir = path.join(dir, "repo-backend");
  fs.mkdirSync(repoDir, { recursive: true });
  _writeTaskState(
    repoDir,
    "Repo Backend",
    {
      goal: "Implement auth and verify",
      cycleId: "cycle-wf-1",
      tasks: [
        {
          id: "step-build",
          title: "Implement auth service",
          assignee: "codex",
          role: "builder",
          permission: "workspace-write",
          checkpointRequired: true,
          status: "done",
          dependsOn: [],
          resultSummary: "Old codex patch",
        },
        {
          id: "step-review",
          title: "Review auth service",
          assignee: "codex",
          role: "reviewer",
          permission: "review",
          status: "review_gate",
          dependsOn: ["step-build"],
          resultSummary: "Approved v1",
        },
      ],
      reviewLoop: {
        enabled: true,
        cycleId: "cycle-wf-1",
        builderTaskId: "step-build",
        reviewerTaskId: "step-review",
        round: 1,
        maxRounds: 3,
        phase: "awaiting_release_gate",
        lastVerdict: "approved",
      },
    },
    baseHome
  );
  const seededBoard = getProjectTaskBoard({
    projectPath: repoDir,
    projectName: "Repo Backend",
    baseHome,
    includeCardVersion: true,
  });
  const seedBuildVersion = seededBoard.tasks.find((x) => x.id === "step-build").cardVersion;
  const reassigned = editWorkflowTaskFromNexus({
    projectPath: repoDir,
    projectName: "Repo Backend",
    baseHome,
    mode: "edit",
    taskId: "step-build",
    expectedTaskVersion: seedBuildVersion,
    assignee: "claude",
    title: "Claude writes auth service",
    dependsOn: [],
  });
  assert.equal(reassigned.ok, true);
  assert.equal(reassigned.task.assignee, "claude");
  assert.equal(reassigned.task.permission, "review", "switching Codex workspace-write step to Claude must auto-convert permission to review");
  assert.equal(reassigned.task.status, "proposed", "edited completed step must reset to proposed");
  const afterEditBoard = getProjectTaskBoard({
    projectPath: repoDir,
    projectName: "Repo Backend",
    baseHome,
    includeCardVersion: true,
  });
  const downstreamReview = afterEditBoard.tasks.find((x) => x.id === "step-review");
  assert.equal(downstreamReview.status, "proposed", "downstream step must be invalidated when upstream step is edited");
  assert.notEqual(afterEditBoard.reviewLoop.phase, "awaiting_release_gate", "release gate must reset when upstream step changes");

  const cycleAttempt = editWorkflowTaskFromNexus({
    projectPath: repoDir,
    projectName: "Repo Backend",
    baseHome,
    mode: "edit",
    taskId: "step-build",
    assignee: "claude",
    title: "Claude writes auth service",
    dependsOn: ["step-review"],
  });
  assert.equal(cycleAttempt.ok, false);
  assert.equal(cycleAttempt.code, "TASK_CYCLE");

  const addedStep = editWorkflowTaskFromNexus({
    projectPath: repoDir,
    projectName: "Repo Backend",
    baseHome,
    mode: "add",
    assignee: "claude",
    title: "Claude security audit",
    dependsOn: ["step-review"],
  });
  assert.equal(addedStep.ok, true);
  assert.equal(addedStep.created, true);
  assert.deepEqual(addedStep.task.dependsOn, ["step-review"]);
});

// 验证 B3 U1 宿主投影：保留真实返工意见与首个阻断状态，同时绝不向前端泄漏隐藏提示词或未审批草稿
test("projectTaskBoardForNexus projects real rework feedback and primary blockers without leaking prompts", async t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hub-b3-u1-proj-"));
  const projPath = path.join(tmpRoot, "atlas-app");
  fs.mkdirSync(projPath, { recursive: true });
  const { _writeTaskState, getProjectTaskBoard } = require("../../src/core/taskBoard");
  const { resolveProjectBucketDir } = require("../../src/core/gitWorkspace");
  const bucketDir = resolveProjectBucketDir(projPath, "Atlas").dir;
  t.after(() => {
    fs.rmSync(bucketDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const baseBoard = {
    projectPath: projPath,
    projectName: "Atlas",
    goal: "Repair Atlas workflow",
    tasks: [
      {
        id: "t-build",
        title: "Fix Atlas checkout",
        role: "builder",
        assignee: "codex",
        status: "proposed",
        permission: "workspace-write",
        checkpointRequired: true,
        prompt: "SECRET_PROMPT_DO_NOT_LEAK",
        resultSummary: "UNAPPROVED_DRAFT_DO_NOT_LEAK",
        targetSessionId: "s-codex-1",
        targetSessionTitle: "Fix Atlas checkout",
      },
      {
        id: "t-review",
        title: "Audit Atlas checkout",
        role: "reviewer",
        assignee: "antigravity",
        status: "proposed",
        permission: "review",
        dependsOn: ["t-build"],
        checkpointRequired: false,
        prompt: "SECRET_REVIEW_PROMPT",
        resultSummary: "Reviewed checkout edge cases.\nFound 1 regression in retry path.",
      },
    ],
  };

  const pushScenario = (mutatedBoard, workflowRun) => {
    _writeTaskState(projPath, "Atlas", {
      ...mutatedBoard,
      ...(workflowRun ? { workflow: workflowRun } : { workflow: null }),
    });
    const raw = getProjectTaskBoard({ projectPath: projPath, projectName: "Atlas", includeCardVersion: true });
    return { taskBoard: projectTaskBoardForNexus(raw) };
  };

  // 1) Rework + write approval gate
  const reworkBoard = pushScenario(
    {
      ...baseBoard,
      reviewLoop: {
        enabled: true,
        round: 2,
        maxRounds: 3,
        builderRoleId: "builder",
        reviewerRoleId: "reviewer",
        builderTaskId: "t-build",
        reviewerTaskId: "t-review",
        phase: "rework_pending",
        releaseGate: "pending",
        lastVerdict: "request_changes",
        lastReviewFeedback: "未通过 1 项，等 Codex 修订\n请补充超时回退断言",
      },
    },
    {
      phase: "approval",
      taskId: "t-build",
      engine: "sidechat",
      loopRound: 2,
      maxReviewRounds: 3,
      feedback: "未通过 1 项，等 Codex 修订\n请补充超时回退断言",
    }
  );
  assert.ok(reworkBoard?.taskBoard);
  assert.equal(reworkBoard.taskBoard.workflow.feedback, "未通过 1 项，等 Codex 修订\n请补充超时回退断言");
  assert.equal(reworkBoard.taskBoard.reviewLoop.lastReviewFeedback, "未通过 1 项，等 Codex 修订\n请补充超时回退断言");
  assert.equal(reworkBoard.taskBoard.primaryBlocker.kind, "rework_approval");
  assert.equal(reworkBoard.taskBoard.primaryBlocker.summary, "未通过 1 项，等 Codex 修订");
  assert.equal(reworkBoard.taskBoard.primaryBlocker.permission, "workspace-write");
  const serialized = JSON.stringify(reworkBoard);
  assert.equal(serialized.includes("SECRET_PROMPT_DO_NOT_LEAK"), false, "hidden task prompt must never leak");
  assert.equal(serialized.includes("SECRET_REVIEW_PROMPT"), false, "reviewer prompt must never leak");
  assert.equal(serialized.includes("UNAPPROVED_DRAFT_DO_NOT_LEAK"), false, "unapproved checkpoint resultSummary must not leak");
  const reviewCard = reworkBoard.taskBoard.tasks.find((item) => item.id === "t-review");
  assert.match(reviewCard.resultSummary, /Reviewed checkout edge cases/);

  // 2) Structured quota failure vs quota-429 filename (must NOT misclassify filename as quota)
  const quotaBoard = pushScenario(baseBoard, {
    phase: "failed",
    taskId: "t-build",
    engine: "codex",
    error: "Provider quota exhausted",
    fallback: true,
  });
  assert.equal(quotaBoard.taskBoard.primaryBlocker.kind, "quota");
  assert.equal(quotaBoard.taskBoard.workflow.quotaFallbackEnabled, true);
  assert.equal(quotaBoard.taskBoard.workflow.quotaHandoffOccurred, undefined);

  const fileErrorBoard = pushScenario(baseBoard, {
    phase: "failed",
    taskId: "t-build",
    engine: "codex",
    error: "Failed to parse /tmp/quota-429.md",
    fallback: true,
  });
  assert.equal(fileErrorBoard.taskBoard.primaryBlocker.kind, "failed");
  assert.equal(fileErrorBoard.taskBoard.primaryBlocker.kicker, "BLOCKED");

  // 3) Unconfirmed delivery blocker vs in-flight live pending
  const unconfirmedBoard = pushScenario(
    {
      ...baseBoard,
      tasks: baseBoard.tasks.map((item) =>
        item.id === "t-build"
          ? { ...item, dispatch: { phase: "unknown", error: "No confirmation from Codex Side Chat", startedAt: 1000 } }
          : item
      ),
    },
    null
  );
  assert.equal(unconfirmedBoard.taskBoard.primaryBlocker.kind, "unconfirmed");
  assert.match(unconfirmedBoard.taskBoard.primaryBlocker.summary, /No confirmation/);

  // 4) Release gate blocker (MCP approved verdict -> Reviewer owner, zero rework, zero duplicate summary)
  const gateBoard = pushScenario(
    {
      ...baseBoard,
      tasks: baseBoard.tasks.map((item) =>
        item.id === "t-build"
          ? { ...item, status: "done" }
          : { ...item, status: "review_gate", checkpointRequired: true, artifactId: "atlas-spec.md", resultSummary: "All checks passed." }
      ),
      reviewLoop: {
        enabled: true,
        cycleId: "cycle-t-build",
        round: 2,
        maxRounds: 3,
        builderRoleId: "builder",
        reviewerRoleId: "reviewer",
        builderTaskId: "t-build",
        reviewerTaskId: "t-review",
        phase: "awaiting_release_gate",
        releaseGate: "human",
        lastVerdict: "approved",
        lastReviewFeedback: "All checks passed.",
      },
    },
    null
  );
  assert.equal(gateBoard.taskBoard.cycleId, "cycle-t-build");
  assert.equal(gateBoard.taskBoard.primaryBlocker.kind, "release_gate");
  assert.equal(gateBoard.taskBoard.primaryBlocker.kicker, "RELEASE GATE");
  assert.equal(gateBoard.taskBoard.primaryBlocker.taskId, "t-review");
  assert.equal(gateBoard.taskBoard.primaryBlocker.ownerLabel, "AGY");
  assert.equal(gateBoard.taskBoard.primaryBlocker.artifactId, "atlas-spec.md");
  const gateBuilder = gateBoard.taskBoard.tasks.find((item) => item.id === "t-build");
  const gateReviewer = gateBoard.taskBoard.tasks.find((item) => item.id === "t-review");
  assert.equal(gateBuilder.cardDisplay.isReworkTarget, false);
  assert.equal(gateReviewer.cardDisplay.inlineSummary, undefined, "hero verdict must not duplicate verbatim on reviewer card");

  // 5) Real controller Stop / Restart / Request changes on unaccepted CLI Reviewer output -> strictly isolated
  const stoppedBoard = pushScenario(
    {
      ...baseBoard,
      tasks: baseBoard.tasks.map((item) =>
        item.id === "t-build" ? { ...item, status: "done" } : { ...item, status: "proposed", checkpointRequired: true, resultSummary: "" }
      ),
      reviewLoop: {
        enabled: true,
        cycleId: "cycle-stop",
        round: 1,
        maxRounds: 3,
        builderRoleId: "builder",
        reviewerRoleId: "reviewer",
        builderTaskId: "t-build",
        reviewerTaskId: "t-review",
        phase: "awaiting_release_gate",
        releaseGate: "human",
        lastReviewFeedback: "Verified PENDING_REVIEW_MARKER",
      },
    },
    { phase: "stopped", taskId: "t-review", engine: "antigravity", loopRound: 1, maxReviewRounds: 3, log: [] }
  );
  assert.equal(stoppedBoard.taskBoard.primaryBlocker.kind, "stopped");
  assert.equal(stoppedBoard.taskBoard.loopBadge, "Stopped R1/3");
  assert.equal(JSON.stringify(stoppedBoard).includes("PENDING_REVIEW_MARKER"), false);

  const restartedBoard = pushScenario(
    {
      ...baseBoard,
      tasks: baseBoard.tasks.map((item) =>
        item.id === "t-build" ? { ...item, status: "done" } : { ...item, status: "proposed", checkpointRequired: true, resultSummary: "" }
      ),
      reviewLoop: {
        enabled: true,
        cycleId: "cycle-stop",
        round: 1,
        maxRounds: 3,
        builderRoleId: "builder",
        reviewerRoleId: "reviewer",
        builderTaskId: "t-build",
        reviewerTaskId: "t-review",
        phase: "awaiting_reviewer",
        releaseGate: "human",
        lastReviewFeedback: "Verified PENDING_REVIEW_MARKER",
      },
    },
    { phase: "approval", taskId: "t-review", engine: "antigravity", loopRound: 1, maxReviewRounds: 3, log: [] }
  );
  assert.equal(restartedBoard.taskBoard.primaryBlocker.kind, "approval");
  assert.equal(JSON.stringify(restartedBoard).includes("PENDING_REVIEW_MARKER"), false);

  const revisedBoard = pushScenario(
    {
      ...baseBoard,
      tasks: baseBoard.tasks.map((item) =>
        item.id === "t-build" ? { ...item, status: "done" } : { ...item, status: "proposed", checkpointRequired: true, resultSummary: "" }
      ),
      reviewLoop: {
        enabled: true,
        cycleId: "cycle-stop",
        round: 1,
        maxRounds: 3,
        builderRoleId: "builder",
        reviewerRoleId: "reviewer",
        builderTaskId: "t-build",
        reviewerTaskId: "t-review",
        phase: "awaiting_reviewer",
        releaseGate: "human",
        lastReviewFeedback: "Verified PENDING_REVIEW_MARKER",
      },
    },
    {
      phase: "approval",
      taskId: "t-review",
      engine: "antigravity",
      feedback: "Please re-check with dataset B.",
      loopRound: 1,
      maxReviewRounds: 3,
      log: [],
    }
  );
  assert.equal(revisedBoard.taskBoard.primaryBlocker.kind, "approval");
  assert.equal(revisedBoard.taskBoard.workflow.feedback, "Please re-check with dataset B.");
  assert.equal(JSON.stringify(revisedBoard).includes("PENDING_REVIEW_MARKER"), false);

  // 6) Idle clean board -> primaryBlocker is null
  const idleBoard = pushScenario(baseBoard, null);
  assert.equal(idleBoard.taskBoard.primaryBlocker, null);
});

// 验证 B3-2 单一权威宿主投影：覆盖 10+ 真实状态区分、未验收私有草稿严格隔离、长反馈完整保留与超长边界、以及周期稳定身份键
test("projectTaskBoardForNexus distinguishes all loop/CLI states, isolates unaccepted drafts, and preserves long feedback", () => {
  const mkTasks = (bStatus, rStatus, extras = {}) => [
    {
      id: "builder-1",
      title: "Patch checkout",
      role: "builder",
      assignee: "codex",
      status: bStatus,
      permission: "workspace-write",
      checkpointRequired: true,
      cycleId: extras.cycleId || "cycle-alpha",
      ...(extras.builder || {}),
    },
    {
      id: "reviewer-1",
      title: "Audit checkout",
      role: "reviewer",
      assignee: "claude",
      status: rStatus,
      permission: "review",
      dependsOn: ["builder-1"],
      checkpointRequired: true,
      cycleId: extras.cycleId || "cycle-alpha",
      ...(extras.reviewer || {}),
    },
  ];
  const mkLoop = (overrides = {}) => ({
    enabled: true,
    cycleId: "cycle-alpha",
    round: 1,
    maxRounds: 3,
    builderRoleId: "builder",
    reviewerRoleId: "reviewer",
    builderTaskId: "builder-1",
    reviewerTaskId: "reviewer-1",
    phase: "awaiting_reviewer",
    releaseGate: "human",
    ...overrides,
  });

  // 1) MCP first-submit -> awaiting_review (Reviewer owner, not rework)
  const firstSubmit = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "proposed"),
    reviewLoop: mkLoop({ round: 1, phase: "awaiting_reviewer" }),
  });
  assert.equal(firstSubmit.primaryBlocker.kind, "awaiting_review");
  assert.equal(firstSubmit.primaryBlocker.kicker, "AWAITING REVIEW");
  assert.equal(firstSubmit.primaryBlocker.taskId, "reviewer-1");
  assert.equal(firstSubmit.primaryBlocker.ownerLabel, "Claude");

  // 2) MCP resubmitted after Round 1 request_changes -> re_review (must NOT show stale Round 1 REWORK!)
  const resubmitted = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "proposed"),
    reviewLoop: mkLoop({
      round: 2,
      phase: "awaiting_reviewer",
      lastReviewFeedback: "REQUEST CHANGES: restore configuration",
      history: [{ round: 1, actor: "reviewer", verdict: "request_changes", summary: "REQUEST CHANGES: restore configuration" }],
    }),
  });
  assert.equal(resubmitted.primaryBlocker.kind, "re_review");
  assert.equal(resubmitted.primaryBlocker.kicker, "RE-REVIEW");
  assert.equal(resubmitted.primaryBlocker.taskId, "reviewer-1");
  assert.equal(resubmitted.primaryBlocker.ownerLabel, "Claude");
  assert.equal(resubmitted.primaryBlocker.summary.includes("REQUEST CHANGES"), false);
  assert.equal(resubmitted.tasks[0].cardDisplay.isReworkTarget, false);

  // 3) MCP release-gate -> RELEASE GATE on Reviewer (not REWORK, not Builder write gate, verdict not duplicated)
  const mcpGate = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "review_gate", {
      reviewer: { resultSummary: "Verified commit 8f41c2a across 142 cases.", artifactId: "atlas-spec.md" },
    }),
    reviewLoop: mkLoop({
      round: 2,
      phase: "awaiting_release_gate",
      lastReviewFeedback: "Verified commit 8f41c2a across 142 cases.",
      history: [{ round: 2, actor: "reviewer", verdict: "approved", summary: "Verified commit 8f41c2a across 142 cases." }],
    }),
  });
  assert.equal(mcpGate.primaryBlocker.kind, "release_gate");
  assert.equal(mcpGate.primaryBlocker.kicker, "RELEASE GATE");
  assert.equal(mcpGate.primaryBlocker.taskId, "reviewer-1");
  assert.equal(mcpGate.primaryBlocker.ownerLabel, "Claude");
  assert.equal(mcpGate.primaryBlocker.artifactId, "atlas-spec.md");
  assert.equal(mcpGate.tasks[0].cardDisplay.isReworkTarget, false);
  assert.equal(mcpGate.tasks[1].cardDisplay.inlineSummary, undefined);

  // 4) MCP released -> primaryBlocker is null
  const released = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "done"),
    reviewLoop: mkLoop({ round: 2, phase: "released", lastReviewFeedback: "Verified commit 8f41c2a across 142 cases." }),
  });
  assert.equal(released.primaryBlocker, null);

  // 5) CLI builder intermediate review_gate -> STEP REVIEW (NOT RELEASE GATE) and private draft hidden
  const cliBuilderReview = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("review_gate", "proposed", { builder: { resultSummary: "PRIVATE_BUILDER_DRAFT" } }),
    reviewLoop: mkLoop({ round: 1, phase: "awaiting_builder" }),
    workflow: { phase: "review", taskId: "builder-1", engine: "codex", pendingResult: "PRIVATE_BUILDER_PENDING", fallback: true },
  });
  assert.equal(cliBuilderReview.primaryBlocker.kind, "step_review");
  assert.equal(cliBuilderReview.primaryBlocker.kicker, "STEP REVIEW");
  assert.equal(cliBuilderReview.primaryBlocker.ownerLabel, "Codex · CLI Write Gate");
  assert.equal(JSON.stringify(cliBuilderReview).includes("PRIVATE_BUILDER_DRAFT"), false);
  assert.equal(JSON.stringify(cliBuilderReview).includes("PRIVATE_BUILDER_PENDING"), false);

  // 6) CLI reviewer unaccepted review_gate -> RELEASE GATE, PENDING_REVIEW_MARKER strictly redacted everywhere
  const cliReviewerGate = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "review_gate"),
    reviewLoop: mkLoop({
      round: 1,
      phase: "awaiting_release_gate",
      lastReviewFeedback: "Verified all tests PENDING_REVIEW_MARKER",
    }),
    workflow: {
      phase: "review",
      taskId: "reviewer-1",
      engine: "claude",
      pendingResult: "Verified all tests PENDING_REVIEW_MARKER",
      fallback: true,
    },
  });
  assert.equal(cliReviewerGate.primaryBlocker.kind, "release_gate");
  assert.equal(cliReviewerGate.primaryBlocker.kicker, "RELEASE GATE");
  assert.equal(cliReviewerGate.primaryBlocker.ownerLabel, "Claude");
  assert.equal(JSON.stringify(cliReviewerGate).includes("PENDING_REVIEW_MARKER"), false, "unaccepted CLI review must never leak");

  // 7) Protected checkpointRequired task reporting review_gate outside MCP approved release gate -> draft redacted
  const protectedDraft = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("review_gate", "proposed", { builder: { resultSummary: "UNAPPROVED_CHECKPOINT_DRAFT" } }),
  });
  assert.equal(protectedDraft.primaryBlocker.kind, "step_review");
  assert.equal(JSON.stringify(protectedDraft).includes("UNAPPROVED_CHECKPOINT_DRAFT"), false);

  // 8) Structured quota handoff occurred vs fallback merely enabled
  const switchedQuota = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "in_progress"),
    workflow: {
      phase: "running",
      taskId: "reviewer-1",
      engine: "antigravity",
      fallback: true,
      log: [{ at: 1, action: "quota exhausted", taskId: "reviewer-1", engine: "claude", detail: "" }],
    },
  });
  assert.equal(switchedQuota.primaryBlocker.kind, "running");
  assert.equal(switchedQuota.workflow.quotaHandoffOccurred, true);
  assert.equal(switchedQuota.primaryBlocker.quotaHandoffOccurred, true);

  // 9) Long feedback: 2,485 chars preserved verbatim including final line; >12,000 chars preserves head + tail + truncated flag
  const tailMarker = "FINAL_BLOCKER_LINE_2485: fix retry backoff";
  const longFeedback2485 = "Line 1: rework summary\n" + "x".repeat(2485 - 23 - tailMarker.length) + tailMarker;
  assert.equal(longFeedback2485.length, 2485);
  const longProj = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed"),
    reviewLoop: mkLoop({ round: 2, phase: "awaiting_builder", lastVerdict: "request_changes", lastReviewFeedback: longFeedback2485 }),
    workflow: { phase: "approval", taskId: "builder-1", engine: "codex", feedback: longFeedback2485 },
  });
  const fbSection = longProj.tasks[0].cardDisplay.details.find((d) => d.label === "Feedback");
  assert.equal(fbSection.text, longFeedback2485);
  assert.equal(fbSection.text.endsWith(tailMarker), true);
  assert.equal(Boolean(fbSection.truncated), false);

  const hugeTail = "HUGE_END_MARKER_15000";
  const hugeFeedback = "Start line\n" + "y".repeat(15000) + "\n" + hugeTail;
  const hugeProj = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed"),
    reviewLoop: mkLoop({ round: 2, phase: "awaiting_builder", lastVerdict: "request_changes", lastReviewFeedback: hugeFeedback }),
    workflow: { phase: "approval", taskId: "builder-1", engine: "codex", feedback: hugeFeedback },
  });
  const hugeSection = hugeProj.tasks[0].cardDisplay.details.find((d) => d.label === "Feedback");
  assert.equal(hugeSection.truncated, true);
  assert.equal(hugeSection.text.includes(hugeTail), true, "oversized feedback must preserve ending blocker");
  assert.match(hugeSection.text, /Open full text/);

  // 10) Stable detailIdentity across sibling updates in same cycle, distinct across cycle change or replacement
  const sameCycleUpdated = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed", { reviewer: { title: "Audit checkout v2" } }),
    reviewLoop: mkLoop({ cycleId: "cycle-alpha", round: 2, phase: "awaiting_builder", lastVerdict: "request_changes", lastReviewFeedback: longFeedback2485 }),
    workflow: { phase: "approval", taskId: "builder-1", engine: "codex", feedback: longFeedback2485 },
  });
  assert.equal(sameCycleUpdated.cycleId, longProj.cycleId);
  assert.equal(sameCycleUpdated.tasks[0].cardDisplay.detailIdentity, longProj.tasks[0].cardDisplay.detailIdentity);

  const nextCycle = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed", { cycleId: "cycle-beta" }),
    reviewLoop: mkLoop({ cycleId: "cycle-beta", round: 1, phase: "awaiting_builder" }),
  });
  assert.notEqual(nextCycle.cycleId, longProj.cycleId);
  assert.notEqual(nextCycle.tasks[0].cardDisplay.detailIdentity, longProj.tasks[0].cardDisplay.detailIdentity);

  // 11) B3-3: CLI Reviewer stopped / restarted / revised must NEVER leak unaccepted PENDING_REVIEW_MARKER or show RELEASE GATE
  const stoppedAtReview = projectTaskBoardForNexus({
    goal: "Release QC",
    tasks: mkTasks("done", "proposed"),
    reviewLoop: mkLoop({ round: 1, phase: "awaiting_release_gate", lastReviewFeedback: "Verified all tests PENDING_REVIEW_MARKER" }),
    workflow: {
      phase: "stopped",
      taskId: "reviewer-1",
      engine: "claude",
      loopRound: 1,
      maxReviewRounds: 3,
      fallback: true,
      log: [
        { at: 1, action: "result received", taskId: "reviewer-1", engine: "claude", detail: "" },
        { at: 2, action: "stopped", taskId: "reviewer-1", engine: "claude", detail: "" },
      ],
    },
  });
  assert.equal(stoppedAtReview.primaryBlocker.kind, "stopped");
  assert.equal(stoppedAtReview.primaryBlocker.kicker, "STOPPED");
  assert.equal(stoppedAtReview.loopBadge, "Stopped R1/3");
  assert.equal(stoppedAtReview.reviewLoop.phase, "stopped");
  assert.equal(JSON.stringify(stoppedAtReview).includes("PENDING_REVIEW_MARKER"), false, "stopped review must never leak unaccepted output");

  const restartAfterStop = projectTaskBoardForNexus({
    goal: "Release QC",
    tasks: mkTasks("done", "proposed"),
    reviewLoop: mkLoop({ round: 1, phase: "awaiting_reviewer", lastReviewFeedback: "Verified all tests PENDING_REVIEW_MARKER" }),
    workflow: { phase: "approval", taskId: "reviewer-1", engine: "claude", loopRound: 1, maxReviewRounds: 3, fallback: true },
  });
  assert.equal(restartAfterStop.primaryBlocker.kind, "approval");
  assert.equal(JSON.stringify(restartAfterStop).includes("PENDING_REVIEW_MARKER"), false, "restart after stop must never leak stale output");

  const requestRevision = projectTaskBoardForNexus({
    goal: "Release QC",
    tasks: mkTasks("done", "proposed"),
    reviewLoop: mkLoop({ round: 1, phase: "awaiting_reviewer", lastReviewFeedback: "Verified all tests PENDING_REVIEW_MARKER" }),
    workflow: {
      phase: "approval",
      taskId: "reviewer-1",
      engine: "claude",
      feedback: "Please re-check with dataset B.",
      loopRound: 1,
      maxReviewRounds: 3,
      fallback: true,
    },
  });
  assert.equal(requestRevision.primaryBlocker.kind, "approval");
  assert.equal(requestRevision.workflow.feedback, "Please re-check with dataset B.");
  assert.equal(JSON.stringify(requestRevision).includes("PENDING_REVIEW_MARKER"), false, "request revision must not leak unaccepted output");

  // 12) B3-3: Revoked Round 2 approval after artifact change -> RE-VERIFY (never REWORK or stale approved text)
  const revokedApproval = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed", {
      builder: { reapprovalRequired: true, artifactId: "doc-v2", revokedArtifactId: "doc-v1", revokedSummary: "Patched v1" },
      reviewer: { reapprovalRequired: true, revokedSummary: "Verified v1" },
    }),
    reviewLoop: mkLoop({
      round: 2,
      phase: "awaiting_builder",
      lastVerdict: "approved",
      lastReviewFeedback: "Verified v1",
      history: [{ round: 2, actor: "reviewer", verdict: "approved", summary: "Verified v1" }],
    }),
  });
  assert.equal(revokedApproval.primaryBlocker.kind, "reapproval");
  assert.equal(revokedApproval.primaryBlocker.kicker, "RE-VERIFY");
  assert.equal(revokedApproval.tasks[0].cardDisplay.isReworkTarget, false);
  assert.equal(JSON.stringify(revokedApproval).includes("Verified v1"), false, "revoked approval must not masquerade as rework");

  // 13) B3-3: Current failure vs historical quota handoff + restored paused quota control
  const pausedQuota = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed"),
    workflow: { phase: "paused", taskId: "builder-1", engine: "codex", error: "Provider quota exhausted", fallback: true },
  });
  assert.equal(pausedQuota.primaryBlocker.kind, "quota");
  assert.equal(pausedQuota.workflow.quotaFallbackEnabled, true);
  assert.equal(pausedQuota.workflow.quotaHandoffOccurred, undefined);

  const secondEngineNonQuotaFail = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed"),
    workflow: {
      phase: "failed",
      taskId: "builder-1",
      engine: "claude",
      error: "CLI failed. Check sign-in, permissions and CLI version.",
      fallback: true,
      log: [
        { at: 1, action: "started", taskId: "builder-1", engine: "codex", detail: "review" },
        { at: 2, action: "quota exhausted", taskId: "builder-1", engine: "codex", detail: "" },
        { at: 3, action: "started", taskId: "builder-1", engine: "claude", detail: "review" },
        { at: 4, action: "failed", taskId: "builder-1", engine: "claude", detail: "CLI failed. Check sign-in, permissions and CLI version." },
      ],
    },
  });
  assert.equal(secondEngineNonQuotaFail.primaryBlocker.kind, "failed", "second engine non-quota failure must NOT be mislabeled QUOTA");
  assert.equal(secondEngineNonQuotaFail.primaryBlocker.kicker, "BLOCKED");
  assert.equal(secondEngineNonQuotaFail.primaryBlocker.ownerLabel, "Claude · CLI Write Gate");
  assert.equal(secondEngineNonQuotaFail.workflow.quotaHandoffOccurred, true);

  // 14) B3-3: Pure MCP >12,000-char authorized feedback preserves middle unique marker in View plan (report) while redacting stopped CLI draft
  const { report } = require("../../src/services/workflowActions");
  const midMarker = "MID_UNIQUE_BLOCKER_7500";
  const endMarker = "END_UNIQUE_BLOCKER_15000";
  const mcpHugeFeedback = "Header\n" + "a".repeat(7400) + `\n${midMarker}\n` + "b".repeat(7400) + `\n${endMarker}`;
  const mcpHugeRawBoard = {
    goal: "Ship checkout",
    tasks: mkTasks("proposed", "proposed"),
    reviewLoop: mkLoop({
      round: 2,
      phase: "awaiting_builder",
      lastReviewFeedback: mcpHugeFeedback,
      history: [{ round: 1, actor: "reviewer", verdict: "request_changes", summary: mcpHugeFeedback.slice(0, 320) }],
    }),
  };
  const mcpHugeProj = projectTaskBoardForNexus(mcpHugeRawBoard);
  const mcpHugeDetail = mcpHugeProj.tasks[0].cardDisplay.details.find((d) => d.label === "Feedback");
  assert.equal(mcpHugeDetail.truncated, true);
  assert.equal(mcpHugeDetail.text.includes(endMarker), true);
  const viewPlanText = report({ projectPath: "/tmp/proj" }, mcpHugeRawBoard, null);
  assert.equal(viewPlanText.includes(midMarker), true, "View plan must expose full authorized MCP feedback including middle marker");
  assert.equal(viewPlanText.includes(endMarker), true);

  const stoppedReportText = report(
    { projectPath: "/tmp/proj" },
    {
      goal: "Release QC",
      tasks: mkTasks("done", "proposed"),
      reviewLoop: mkLoop({ round: 1, phase: "awaiting_release_gate", lastReviewFeedback: "Verified all tests PENDING_REVIEW_MARKER" }),
      workflow: { phase: "stopped", taskId: "reviewer-1", engine: "claude", log: [] },
    },
    null
  );
  assert.equal(stoppedReportText.includes("PENDING_REVIEW_MARKER"), false, "View plan must NOT leak stopped unaccepted CLI output");

  // 15) B3-3: Same-ID, same-cycle, same-name artifact content change (cardVersion changed) must invalidate detailIdentity
  const artV1 = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "review_gate", {
      reviewer: { artifactId: "spec.md", cardVersion: "cv-digest-v1", resultSummary: "Verified v1" },
    }),
    reviewLoop: mkLoop({ round: 2, phase: "awaiting_release_gate", lastVerdict: "approved", lastReviewFeedback: "Verified v1" }),
  });
  const artV2 = projectTaskBoardForNexus({
    goal: "Ship checkout",
    tasks: mkTasks("done", "review_gate", {
      reviewer: { artifactId: "spec.md", cardVersion: "cv-digest-v2", resultSummary: "Verified v1" },
    }),
    reviewLoop: mkLoop({ round: 2, phase: "awaiting_release_gate", lastVerdict: "approved", lastReviewFeedback: "Verified v1" }),
  });
  assert.notEqual(
    artV1.tasks[1].cardDisplay.detailIdentity,
    artV2.tasks[1].cardDisplay.detailIdentity,
    "in-place artifact content replacement (same name/id/cycle) must change detailIdentity"
  );
});

// 验证 B3 U4 Advanced Settings：单一入口内清晰划分诊断、配置与维护分组，不自动修改任何厂商扩展
test("WorkspaceBridge.showSetupWizard separates Configuration and Maintenance groups under Advanced Settings", async t => {
  let capturedItems = null;
  let capturedOptions = null;
  const mockVscode = {
    QuickPickItemKind: { Separator: -1 },
    ConfigurationTarget: { Global: 1 },
    Uri: { parse: (u) => u },
    env: { openExternal: async () => true },
    extensions: { getExtension: () => null },
    commands: { executeCommand: async () => {} },
    workspace: {
      getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }),
    },
    window: {
      showQuickPick: async (items, options) => {
        capturedItems = items;
        capturedOptions = options;
        return undefined;
      },
      setStatusBarMessage: () => {},
    },
  };
  const prevLoad = Module._load;
  let WorkspaceBridge;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? mockVscode : prevLoad.call(this, name, ...args);
    };
    const wbPath = require.resolve("../../src/services/workspaceBridge");
    delete require.cache[wbPath];
    ({ WorkspaceBridge } = require(wbPath));
  } finally {
    Module._load = prevLoad;
  }

  const bridge = Object.create(WorkspaceBridge.prototype);
  bridge.hasGitLens = () => false;
  bridge.sideChatSetup = { glassActive: false, inspectEnvironment: () => [] };
  const fakeRegistry = {
    list: () => [{ id: "codex", name: "Codex", extensionId: "openai.chatgpt" }],
    detectAllCapabilities: () => ({ codex: { hasExtension: true, hasCli: true, hasDesktopApp: false } }),
  };

  await bridge.showSetupWizard(fakeRegistry, { sessions: [] });
  assert.equal(capturedOptions.title, "Multi-Harness Hub · Advanced Settings");
  const seps = capturedItems
    .map((item, idx) => ({ idx, label: item.label, kind: item.kind }))
    .filter((item) => item.kind === mockVscode.QuickPickItemKind.Separator);
  assert.deepEqual(
    seps.map((s) => s.label),
    ["Environment & Diagnostics", "Configuration", "Maintenance"]
  );
  const configIdx = seps[1].idx;
  const maintIdx = seps[2].idx;
  const actionIndex = (action) => capturedItems.findIndex((item) => item.action === action);
  for (const cfgAction of ["mcpSync", "launchMode", "openSettings"]) {
    const idx = actionIndex(cfgAction);
    assert.ok(idx > configIdx && idx < maintIdx, `${cfgAction} must live inside Configuration group`);
  }
  assert.equal(actionIndex("enableGlass"), -1, "Liquid Glass theme is packaged independently and removed from Hub settings");
  for (const maintAction of ["refreshAll", "cleanOrphans"]) {
    const idx = actionIndex(maintAction);
    assert.ok(idx > maintIdx, `${maintAction} must live inside Maintenance group`);
  }
});
