// 在编辑器中验证资源管理器布局、主题和图标
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { assertStandaloneCodeHost } = require("./fixtures/standaloneCodeHost");

// 读取隔离版原生 Explorer 的分栏 DOM，避免手写结构长期滞后于宿主升级。
async function captureExplorer(chromium) {
  assertStandaloneCodeHost();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-render-"));
  const workspace = path.join(dir, "Conversations");
  const profile = path.join(dir, "profile");
  const extension = path.join(dir, "fixture");
  fs.mkdirSync(workspace);
  fs.mkdirSync(extension);
  const { views, menus, icons, commands } = require("../../package.json").contributes;
  fs.writeFileSync(path.join(extension, "package.json"), JSON.stringify({
    name: "explorer-fixture", publisher: "fixture", version: "1.0.0", engines: { vscode: "^1.90.0" },
    main: "./extension.js", activationEvents: ["onStartupFinished"],
    contributes: {
      views: { explorer: views.explorer }, icons,
      menus: { "view/title": menus["view/title"] },
      commands: commands.filter((command) => command.command === "harnessHub.refreshSessions"),
    },
  }));
  fs.writeFileSync(path.join(extension, "extension.js"), [
    "// 模拟独立工作区上下文，工具栏和图标交由真实宿主渲染。",
    'exports.activate = () => require("vscode").commands.executeCommand("setContext", "harnessHub.isStandaloneWorkspace", true);',
  ].join("\n"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const linuxNoSandbox = process.platform === "linux" ? ["--no-sandbox"] : [];
  const host = spawn(process.env.VSCODE_EXECUTABLE, [
    ...linuxNoSandbox,
    "--use-inmemory-secretstorage", "--disable-extensions",
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--remote-debugging-port=0", "--locale=en", "--disable-workspace-trust",
    "--disable-gpu", "--skip-welcome", "--user-data-dir=" + profile,
    "--extensions-dir=" + path.join(dir, "extensions"), "--extensionDevelopmentPath=" + extension, workspace,
  ], { env, stdio: "ignore" });
  let cdp;
  try {
    const portPath = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 300 && !fs.existsSync(portPath) && host.exitCode === null; i++) await delay(100);
    const port = fs.readFileSync(portPath, "utf8").split(/\r?\n/)[0];
    cdp = await chromium.connectOverCDP("http://127.0.0.1:" + port);
    const ctx = cdp.contexts()[0];
    const page = ctx.pages()[0] || await ctx.waitForEvent("page", { timeout: 30000 });
    const header = page.locator(".part.sidebar .pane-header").filter({ hasText: "Agent Sessions" });
    await header.locator(".codicon-hub-standalone-refresh").waitFor({ state: "attached" });
    // 取最近的分栏容器，包含宿主当前实际使用的所有中间层和同级视图。
    return await header.evaluate((el) => el.closest(".monaco-split-view2").outerHTML);
  } finally {
    if (cdp) await cdp.close();
    if (host.exitCode === null && host.signalCode === null) {
      const exited = new Promise((resolve) => { host.once("exit", resolve); });
      host.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 在 Chromium 中验证宿主面板布局及不同交互状态下图标的最终绘制属性。
async function run() {
  const { chromium } = require("playwright-core");
  const explorer = await captureExplorer(chromium);
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_EXECUTABLE || undefined,
    args: process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox"] : [],
  });
  try {
    const page = await browser.newPage();
    await page.setContent('<div class="monaco-workbench"><div class="part sidebar" data-active-composite="workbench.view.explorer">' + explorer + "</div></div>");
    await page.addStyleTag({ path: path.join(__dirname, "../../themes/glass.css") });
    const folders = page.locator(".pane-header").filter({ hasText: /^Conversations$/ });
    const sessions = page.locator(".pane-header").filter({ hasText: /^Agent Sessions$/ });
    // 读取整个分栏的布局，保证隐藏后不会留下空白行。
    const rowDisplay = (el) => getComputedStyle(el.closest(".split-view-view")).display;
    const marker = sessions.locator(".action-label");
    // 重载时原生目录比扩展工具栏先出现。固定动画时间，不依赖机器启动速度。
    await marker.evaluate((el) => el.classList.remove("codicon-hub-standalone-refresh"));
    const pending = await folders.evaluate(el => {
      const pane = el.closest(".pane");
      const animation = pane.getAnimations().find(a => a.animationName === "hub-explorer-startup");
      animation.pause();
      animation.currentTime = 200;
      const visible = () => getComputedStyle(el).visibility === "visible";
      const states = [visible()];
      const item = document.createElement("div");
      item.className = "explorer-item";
      item.setAttribute("aria-label", "/home/user/.multi-harness-hub/Conversations/example.txt");
      pane.appendChild(item);
      states.push(visible());
      item.setAttribute("aria-label", "/home/user/projects/Conversations/example.txt");
      states.push(visible());
      item.remove();
      animation.finish();
      states.push(visible());
      return states;
    });
    assert.deepEqual(pending, [false, false, true, true], "Wait for Hub, release real folders and recover without Hub");
    assert.notEqual(await folders.evaluate(rowDisplay), "none", "Same-name project must stay visible");
    // 恢复从宿主采集的完整上下文标记。
    await marker.evaluate((el) => el.classList.add("codicon-hub-standalone-refresh"));
    for (const expanded of [false, true]) {
      // 覆盖图标仍称 Folders 的宿主以及真实折叠和展开样式。
      await folders.evaluate((el, open) => {
        el.classList.toggle("expanded", open);
        el.querySelector(".icon").setAttribute("aria-label", "Folders");
      }, expanded);
      assert.equal(await folders.evaluate(rowDisplay), "none");
      assert.notEqual(await sessions.evaluate(rowDisplay), "none");
      assert.notEqual(await page.locator(".pane-header").filter({ hasText: /^Outline$/ }).evaluate(rowDisplay), "none");
    }
    // 先单独验证本地化标题，再移除新版宿主的目录类，确保旧版回退仍能独立工作。
    await folders.evaluate(el => {
      el.setAttribute("aria-label", "Explorer");
      el.querySelector(".title").removeAttribute("aria-label");
    });
    assert.equal(await folders.evaluate(rowDisplay), "none");
    await folders.evaluate(el => {
      el.closest(".pane").classList.remove("preserve-workspace-name-case");
      el.querySelector(".title").setAttribute("aria-label", "Explorer Section: Conversations");
    });
    await folders.evaluate((el) => el.removeAttribute("aria-label"));
    assert.equal(await folders.evaluate(rowDisplay), "none");
    // 旧版图标提供唯一可匹配名称。
    await folders.evaluate((el) => {
      el.querySelector(".title").removeAttribute("aria-label");
      el.querySelector(".icon").setAttribute("aria-label", "Conversations");
    });
    assert.equal(await folders.evaluate(rowDisplay), "none");

    const source = fs.readFileSync(path.join(__dirname, "../../media/agentSessionsWebview.js"), "utf8");
    const icon = source.match(/codex: `(<svg class="oem-brand-svg oem-codex".*?<\/svg>)`/)[1];
    await page.setContent('<div class="project-header is-collab-project"><span class="proj-harnesses"><span class="proj-h-ic codex">' +
      icon + '</span></span></div><div class="session-item active"><span class="sess-icon codex">' + icon + '</span></div>');
    await page.addStyleTag({ path: path.join(__dirname, "../../media/agentSessionsSidebar.css") });
    for (const selector of [".project-header", ".session-item"]) {
      const row = page.locator(selector);
      for (const state of ["rest", "hover", "drag"]) {
        if (state === "hover") await row.hover();
        // 在真实拖拽类及动画中点检查祖先节点的合成透明度。
        if (state === "drag") await row.evaluate((el) => el.classList.add("dragging-row"));
        // 对照真实 SVG 路径颜色，并检查整个渲染链的透明度和可见性。
        const result = await row.locator("svg path").evaluate((el) => {
          for (const animation of document.getAnimations()) {
            animation.pause();
            animation.currentTime = Number(animation.effect.getTiming().duration) / 2 || 0;
          }
          let opacity = 1;
          for (let node = el; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
          return [opacity, getComputedStyle(el).fill, el.checkVisibility({ visibilityProperty: true })];
        });
        assert.deepEqual(result, [1, "rgb(16, 163, 127)", true], selector + " " + state);
      }
    }
  } finally {
    await browser.close();
  }
}

// 仅显式请求真实宿主采集时启动编辑器，避免测试发现或导入时弹出窗口。
if (require.main === module && process.argv.includes("--capture-explorer")) {
  run().then(() => console.log("Rendered Explorer and OEM icon regressions passed.")).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else if (require.main === module) {
  console.log("Skipped live Explorer capture (requires --capture-explorer).");
}
