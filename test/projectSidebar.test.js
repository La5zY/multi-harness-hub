"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const { ProviderRegistry } = require("../src/providers/registry");

const origin = "http://sidebar.test";
const root = path.resolve(__dirname, "..");

// 用模拟的宿主 URI 适配器渲染生产侧栏模板。
function sidebarHtml() {
  const load = Module._load;
  let buildWebviewHtml;
  try {
    // 仅替换模板所需的 VS Code 模块，其余依赖使用原始加载器。
    Module._load = function (name, ...args) {
      if (name === "vscode") return { Uri: { joinPath: path.posix.join } };
      return load.call(this, name, ...args);
    };
    ({ buildWebviewHtml } = require("../src/ui/webviewTemplate"));
  } finally {
    Module._load = load;
  }
  // 将扩展资源路径转换为浏览器测试源的地址。
  const webview = { cspSource: origin, asWebviewUri: (file) => origin + file };
  return buildWebviewHtml(webview, "/", new ProviderRegistry().getCatalog());
}

// 在无头浏览器中验证空库添加项目、文件展开和模型筛选。
async function run() {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_EXECUTABLE || undefined,
    headless: true,
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    // 收集页面异常，防止渲染失败被后续断言遗漏。
    page.on("pageerror", (error) => errors.push(error.message));
    const html = sidebarHtml();
    // 从仓库提供真实的模板、样式与脚本。
    await page.route(origin + "/**", (route) => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (file === "/media/webview.js" || file === "/media/webview.css") {
        return route.fulfill({ path: path.join(root, file) });
      }
      return route.abort();
    });
    // 在页面脚本运行前注入宿主消息接口。
    await page.addInitScript(() => {
      let saved;
      window.sent = [];
      // 模拟扩展宿主提供的持久化与消息 API。
      window.acquireVsCodeApi = () => ({
        // 读取当前侧栏保存的状态。
        getState: () => saved,
        // 保存侧栏最新的界面状态。
        setState: (state) => { saved = state; },
        // 记录侧栏发回宿主的消息。
        postMessage: (message) => window.sent.push(message),
      });
    });
    await page.goto(origin);
    // 向侧栏发送模拟的宿主消息。
    const send = (message) => page.evaluate((data) => window.dispatchEvent(new MessageEvent("message", { data })), message);
    // 等待侧栏发回匹配指定字段的消息。
    const waitForMessage = (message) => page.waitForFunction((expected) => window.sent.some((actual) =>
      // 按字段逐项核对消息内容。
      Object.entries(expected).every(([key, value]) => actual[key] === value)), message);
    await waitForMessage({ type: "ready" });

    await send({ type: "state", initialLoad: true, projects: [], sessions: [], standaloneSessions: [] });
    await page.locator(".section-header", { hasText: "Projects" }).getByRole("button").click();
    await waitForMessage({ type: "addLocalFolderProject" });

    const name = "中文项目";
    const dir = "/workspace/" + name;
    const project = { id: "custom:zh", name, path: dir, canOpenFolder: true, harness: "hub", harnesses: [], sessions: [] };
    await send({ type: "state", projects: [project], sessions: [], standaloneSessions: [] });
    await send({ type: "projectAdded", projectId: project.id });
    await waitForMessage({ type: "listFiles", dirPath: dir });
    const group = page.locator(".project-group:not(.collapsed)");
    await group.locator(".proj-name", { hasText: name }).waitFor();
    assert.equal(await group.locator(".proj-h-ic").count(), 0);
    await send({ type: "dirEntries", dirPath: dir, entries: [{ name: "说明.md", path: dir + "/说明.md", isDir: false }] });
    await group.locator(".tree-label", { hasText: "说明.md" }).waitFor();

    const participant = { id: "task", title: "项目中的任务", harness: "codex", belongsToRealProject: true };
    const harnesses = ["codex", "claude", "antigravity"];
    // 为每个模型构造一条独立聊天。
    const standalone = harnesses.map((harness) => ({ id: "outside-" + harness, title: "独立聊天 " + harness, harness }));
    await page.mouse.move(0, 0);
    await send({
      type: "state",
      projects: [{ ...project, harnesses: ["codex"], sessions: [participant] }],
      sessions: [participant, ...standalone], standaloneSessions: standalone,
    });
    for (const harness of ["all", ...harnesses]) {
      await page.locator(`button[data-filter="${harness}"]`).click();
      if (harness !== "all") await waitForMessage({ type: "switchHarness", harness });
      assert.deepEqual(await group.locator(".proj-name").allTextContents(), [name]);
      assert.equal(await group.locator(".proj-h-ic").count(), 1);
      assert.equal(await group.locator(".proj-h-ic.codex svg").isVisible(), true);
      assert.deepEqual(await group.locator(".session-title").allTextContents(), [participant.title]);
      const outside = page.locator(".section").filter({ has: page.locator(".section-header", { hasText: "Conversations" }) });
      assert.deepEqual(await outside.locator(".session-title").allTextContents(),
        // 按当前筛选条件计算应显示的独立聊天标题。
        standalone.filter((s) => harness === "all" || harness === s.harness).map((s) => s.title));
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  // 报告测试结果并为失败设置退出码。
  run().then(() => console.log("Headless Chromium project sidebar test passed.")).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
