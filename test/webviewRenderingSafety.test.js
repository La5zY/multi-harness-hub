"use strict";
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
let NexusDashboardController, buildNexusDashboardHtml, buildAgentSessionsSidebarHtml;
try {
  Module._load = function(name, ...args) { return name === "vscode" ? vscode : loader.call(this, name, ...args); };
  ({ NexusDashboardController } = require("../src/services/nexusDashboardPanel"));
  ({ buildNexusDashboardHtml } = require("../src/ui/nexusDashboardTemplate"));
  ({ buildAgentSessionsSidebarHtml } = require("../src/ui/agentSessionsSidebarTemplate"));
} finally { Module._load = loader; }

test("dashboard host accepts article and local live-room web links and rejects other URL schemes", async () => {
  const controller = Object.create(NexusDashboardController.prototype);
  for (const url of ["https://example.org/a?q=two%20words", "http://localhost:3000/", "about:blank", "/relative", ""]) {
    await controller._handleMessage({ type: "openExternal", url });
  }
  assert.deepEqual(opened, ["https://example.org/a?q=two%20words", "http://localhost:3000/"]);
});

// 真实 Chromium 使用两套生产模板和 CSP；普通标点必须保留在文本节点或指定原生属性中。
test("dashboard and sidebar render literal labels, preserve controls and replace unsupported feed images", {
  skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the browser fixture",
}, async () => {
  let content = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/") return res.end(content);
    if (/^\/media\/(?:nexusDashboard|agentSessionsSidebar)\.(js|css)$/.test(req.url)) {
      res.setHeader("Content-Type", req.url.endsWith("js") ? "text/javascript" : "text/css");
      return res.end(fs.readFileSync(path.join(__dirname, "..", req.url)));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const webview = { cspSource: "'self'", asWebviewUri: uri => uri };
  const label = 'Review <notes> & "quotes"';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-webview-render-"));
  const build = async (html, verify) => {
    const nonce = html.match(/<script nonce="([^"]+)"/)[1];
    const start = '<script nonce="' + nonce + '">window.acquireVsCodeApi=()=>({getState(){},setState(){},postMessage(){}})</script>';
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
      send({ type: "nexusState", board: {
        isProjectPinned: true, focusedProjectCards: [{ title: label, harness: "codex", subagents: [
          { name: label, report: label, status: "running", startedAt: 10, workedMs: 2000 }
        ] }], sideChat: { title: label, harness: "claude", totalPhases: 3, donePhases: 2 },
        parallelFlow: { active: true, agents: [{ title: label, harness: "antigravity", runningSubagents: 2 }] },
        projectDock: [{ name: label, branch: label, dirtyCount: 3, harnesses: ["codex"] }],
        gitRadar: { dirtyCount: 1, files: [{ name: label, relPath: label, added: 5, deleted: 1 }] },
        computePulse: { todayLabel: label, shares: { codex: 75, claude: 25 } },
      } });
      const labels = [".scr-title", ".pf-agent-title", ".sc-w-name", ".rr-name", ".dr-name", ".cf-stats strong"];
      window.dispatchEvent(new MessageEvent("message", { origin: "https://other.invalid", source: window, data: { type: "nexusState", board: {} } }));
      const valid = labels.every(s => at(s)?.textContent === label && at(s)?.children.length === 0) &&
        at(".sc-w-name").dataset.tip === label && at(".rr-main").dataset.tip === label &&
        at('.dr-act-btn[data-act="term"]').dataset.tip.includes(label) && at(".cf-seg.cdx").style.width === "75%";
      send({ type: "switchMode", mode: "briefing" });
      send({ type: "briefingState", edition: { items: [{ id: "one", title: label, sourceName: "Example", image: "about:blank" }] } });
      if (valid && at(".img-fallback") && !at(".lead-spread img")) document.body.appendChild(document.createElement("output")).textContent = "verified";
    });
    await build(buildAgentSessionsSidebarHtml(webview, base, [{ id: "codex", name: label }]), function (label) {
      window.dispatchEvent(new MessageEvent("message", { origin: window.origin, source: window, data: { type: "state", counts: { all: label, codex: 2 } } }));
      window.dispatchEvent(new MessageEvent("message", { origin: "https://other.invalid", source: window, data: { type: "state", counts: {all: 99} } }));
      const count = document.querySelector("#cnt-all");
      if (count.textContent === label && !count.children.length && document.querySelector("#cnt-codex").textContent === "2") {
        document.body.appendChild(document.createElement("output")).textContent = "verified";
      }
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
