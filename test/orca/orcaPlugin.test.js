"use strict";

const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");
const { pathToFileURL } = require("node:url");

const { writeOrcaPluginToDisk, verifyOrcaPluginFreshness } = require("../../scripts/build-orca-plugin");
const { registerOrcaBotToolsMcpServer } = require("../../src/core/mcpSync");
const { _writeTaskState, getProjectTaskBoard } = require("../../src/core/taskBoard");

const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, "../..");
const PLUGIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-bundle-suite-"));
writeOrcaPluginToDisk({ outDir: PLUGIN_DIR });
process.on("exit", () => {
  try {
    fs.rmSync(PLUGIN_DIR, { recursive: true, force: true });
  } catch {}
});

test("Orca plugin manifests, bundles, themes, and assets are fresh and structurally valid", () => {
  const freshness = verifyOrcaPluginFreshness({ outDir: PLUGIN_DIR });
  assert.equal(freshness.ok, true, `Stale Orca artifacts: ${freshness.stale.join(", ")}`);
  // VS Code 主仓根目录与源码树保持彻底纯净，绝不残留重复的 `orca-plugin.json` 或 `orca-plugin/` 构建副本
  assert.equal(fs.existsSync(path.join(ROOT, "orca-plugin.json")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "orca-plugin")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "orca-prism")), false);

  const localManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "orca-plugin.json"), "utf8"));

  assert.equal(localManifest.manifestVersion, 2);
  assert.equal(localManifest.pluginApi, 1);
  assert.equal(localManifest.execution, "trusted-worker");
  assert.equal(localManifest.contributes.panels, undefined, "Floating Briefing drawer must NOT register any right-rail panel icon");
  assert.equal(localManifest.contributes.themes, undefined, "Liquid Glass themes must be separated into standalone liquid-glass-theme plugin");
  assert.equal(localManifest.contributes.terminalThemes, undefined);

  const commandMap = new Map(localManifest.contributes.commands.map((c) => [c.id, c]));
  for (const kb of localManifest.contributes.keybindings) {
    assert.ok(commandMap.has(kb.command), `Unknown keybinding command ${kb.command}`);
    assert.equal(kb.when || commandMap.get(kb.command).when, commandMap.get(kb.command).when);
  }
  for (const sb of localManifest.contributes.statusBarItems) {
    if (sb.command) assert.ok(commandMap.has(sb.command), `Unknown status bar command ${sb.command}`);
  }

  for (const [baseDir, mf] of [[PLUGIN_DIR, localManifest]]) {
    assert.equal(fs.existsSync(path.join(baseDir, mf.main)), true, mf.main);
    assert.equal(fs.existsSync(path.join(baseDir, mf.icon)), true, mf.icon);
  }

  // Verify standalone Orca `liquid-glass-theme` plugin package
  const { buildOrcaThemePlugin } = require("../../scripts/build-theme-plugins");
  const tmpThemeOut = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-orca-theme-pkg-"));
  try {
    const themePkgRes = buildOrcaThemePlugin(tmpThemeOut);
    const themeMf = themePkgRes.manifest;
    assert.equal(themeMf.id, "liquid-glass-theme");
    assert.equal(themeMf.contributes.themes.length, 2);
    assert.equal(themeMf.contributes.terminalThemes.length, 2);
    for (const th of themeMf.contributes.themes) {
      const parsed = JSON.parse(fs.readFileSync(path.join(tmpThemeOut, th.path), "utf8"));
      assert.equal(parsed.schemaVersion, 1);
      assert.ok(["dark", "light"].includes(parsed.base));
      assert.ok(parsed.tokens["--background"]);
      assert.ok(Array.isArray(parsed.tokenColors) && parsed.tokenColors.length > 0);
    }
    for (const tt of themeMf.contributes.terminalThemes) {
      const parsed = JSON.parse(fs.readFileSync(path.join(tmpThemeOut, tt.path), "utf8"));
      assert.equal(parsed.schemaVersion, 1);
      assert.ok(["dark", "light"].includes(parsed.mode));
      assert.ok(parsed.terminal.background && parsed.terminal.foreground);
    }
  } finally {
    fs.rmSync(tmpThemeOut, { recursive: true, force: true });
  }
});

test("Bundled orca-plugin/main.mjs activates in ESM, tracks Orca panes, edits workflow steps, and dispatches to terminal.sendText", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-worker-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "demo-project");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "index.js"), "console.log('orca demo');\n", "utf8");

  const bundleUrl = pathToFileURL(path.join(PLUGIN_DIR, "main.mjs")).href;
  const bundleMod = await import(bundleUrl);
  assert.equal(typeof bundleMod.default, "function");
  assert.equal(typeof bundleMod.deactivate, "function");

  t.after(() => {
    bundleMod.deactivate();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  _writeTaskState(
    projDir,
    "Demo Project",
    {
      goal: "Ship Orca integration",
      cycleId: "orca-cycle-1",
      tasks: [
        {
          id: "step-1",
          title: "Implement Orca bridge",
          assignee: "antigravity",
          status: "done",
          dependsOn: [],
          resultSummary: "Implemented workerCore and panels",
        },
        {
          id: "step-2",
          title: "Review Orca bridge",
          assignee: "codex",
          status: "proposed",
          dependsOn: ["step-1"],
        },
        {
          id: "step-3",
          title: "Protected write step",
          assignee: "codex",
          permission: "workspace-write",
          checkpointRequired: true,
          status: "proposed",
          dependsOn: ["step-1"],
        },
      ],
    },
    baseHome
  );

  const panelHandlers = new Map();
  const commands = new Map();
  const events = new Map();
  const sentTerminals = [];
  const openedWorkspaces = [];
  const openedEditors = [];
  const createdTerminals = [];
  const focusedTerminals = [];
  const statusUpdates = [];
  const pushedEvents = [];

  // 递归断言返回给 Orca IPC 的对象严格满足 JsonValue（不含 undefined、函数或 Symbol）
  function assertStrictJsonValue(val, keyPath = "root") {
    assert.notEqual(val, undefined, `Non-JSON undefined at ${keyPath}`);
    assert.notEqual(typeof val, "function", `Non-JSON function at ${keyPath}`);
    assert.notEqual(typeof val, "symbol", `Non-JSON symbol at ${keyPath}`);
    if (typeof val === "number") {
      assert.equal(Number.isFinite(val), true, `Non-finite number at ${keyPath}`);
    } else if (Array.isArray(val)) {
      val.forEach((item, idx) => assertStrictJsonValue(item, `${keyPath}[${idx}]`));
    } else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        assertStrictJsonValue(v, `${keyPath}.${k}`);
      }
    }
  }

  const liveAgents = [
    {
      terminalId: "pane-claude-1",
      title: "Claude Review Pane",
      agent: "claude",
      state: "waiting",
      stateStartedAt: Date.now() - 2000,
    },
    {
      terminalId: "pane-codex-1",
      title: "Codex Build Pane",
      agent: "codex",
      state: "working",
      stateStartedAt: Date.now() - 1000,
    },
  ];

  const fakeRegistry = {
    getCatalog: () => [
      { id: "antigravity", name: "Antigravity", shortName: "AGY", models: [] },
      { id: "codex", name: "Codex", shortName: "Codex", models: [] },
      { id: "claude", name: "Claude Code", shortName: "Claude", models: [] },
    ],
    getLabel: (h) => ({ antigravity: "Antigravity", codex: "Codex", claude: "Claude Code" }[h] || h),
    invalidateAll: () => {},
    loadAll: () => ({
      projects: [
        {
          id: "proj-demo",
          name: "Demo Project",
          path: projDir,
          isVirtual: false,
          harnesses: ["antigravity", "claude", "codex"],
          updatedAt: Date.now(),
          sessions: [
            {
              id: "sess-1",
              harness: "antigravity",
              title: "Build Orca plugin",
              summary: "Core bridge ready",
              projectId: "proj-demo",
              projectName: "Demo Project",
              projectPath: projDir,
              belongsToRealProject: true,
              updatedAt: Date.now(),
              files: [{ name: "index.js", path: path.join(projDir, "index.js") }],
              filesLabel: "index.js",
            },
          ],
        },
      ],
      sessions: [
        {
          id: "sess-1",
          harness: "antigravity",
          title: "Build Orca plugin",
          summary: "Core bridge ready",
          projectId: "proj-demo",
          projectName: "Demo Project",
          projectPath: projDir,
          belongsToRealProject: true,
          updatedAt: Date.now(),
          files: [{ name: "index.js", path: path.join(projDir, "index.js") }],
          filesLabel: "index.js",
        },
      ],
      standaloneSessions: [],
      counts: { all: 1, antigravity: 1, codex: 0, claude: 0 },
    }),
    get: () => ({ resolveCliBinary: () => "" }),
  };

  const manifestForContract = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "orca-plugin.json"), "utf8")
  );
  const declaredCommandIds = new Set(
    (manifestForContract.contributes?.commands || []).map((c) => c.id)
  );
  const declaredEventNames = new Set(
    (manifestForContract.contributes?.events || []).map((e) => e.on)
  );
  const declaredStatusBarIds = new Set(
    (manifestForContract.contributes?.statusBarItems || []).map((s) => s.id)
  );

  const mockOrca = {
    api: { major: 1, minor: 3 },
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === "agents.list") return { agents: liveAgents };
        if (method === "statusBar.update") {
          if (!declaredStatusBarIds.has(params?.id)) {
            throw new Error(`plugin local.multi-harness-hub updated undeclared statusBarItem ${params?.id}`);
          }
          statusUpdates.push(params);
          return { ok: true };
        }
        if (method === "terminal.sendText") {
          sentTerminals.push(params);
          return { accepted: true };
        }
        if (method === "workspace.open") {
          openedWorkspaces.push(params);
          return { opened: true };
        }
        if (method === "editor.open") {
          openedEditors.push(params);
          return { opened: true };
        }
        if (method === "terminal.create") {
          createdTerminals.push(params);
          return { terminalId: `term-created-${createdTerminals.length}` };
        }
        if (method === "terminal.focus") {
          focusedTerminals.push(params);
          return { focused: true };
        }
        return null;
      },
    },
    panels: {
      handle: (name, fn) => panelHandlers.set(name, fn),
      post: (event, payload) => pushedEvents.push({ event, payload }),
    },
    commands: {
      register: (id, fn) => {
        if (!declaredCommandIds.has(id)) {
          throw new Error(`plugin local.multi-harness-hub registered undeclared command ${id}`);
        }
        commands.set(id, fn);
      },
    },
    events: {
      on: (name, fn) => {
        if (!declaredEventNames.has(name)) {
          throw new Error(`plugin local.multi-harness-hub subscribed to undeclared event ${name}`);
        }
        events.set(name, fn);
      },
    },
  };

  fs.mkdirSync(path.join(baseHome, ".multi-harness-hub"), { recursive: true });
  fs.writeFileSync(
    path.join(baseHome, ".multi-harness-hub", "orca-workspaces.json"),
    JSON.stringify({
      workspaces: [{ workspaceId: "repo-demo::" + projDir, repoId: "repo-demo", path: projDir, displayName: "Demo Project" }],
      activePath: projDir,
    }),
    "utf8"
  );

  await bundleMod.workerCore.activate(mockOrca, {
    baseHome,
    allowOrcaCli: false,
    pluginRoot: PLUGIN_DIR,
    registry: fakeRegistry,
    news: {
      getCachedEdition: () => ({ schemaVersion: 3, updatedAt: Date.now(), feedsKey: "[]", items: [] }),
      isFresh: () => true,
      getEdition: async () => ({ items: [] }),
    },
  });

  assert.equal(panelHandlers.has("hub.nexusMessage"), true);
  assert.equal(panelHandlers.has("hub.pollState"), true);
  assert.equal(panelHandlers.has("hub.sessionsRequest"), true);
  assert.equal(commands.has("hub.refresh"), true);
  assert.equal(commands.has("hub.syncMcp"), true);
  assert.equal(commands.has("hub.toggleThemeSkin"), false);
  assert.deepEqual([...commands.keys()].sort(), [...declaredCommandIds].sort());
  assert.equal(statusUpdates.at(-1)?.text, "Hub · 1 live");

  // 1) Nexus 初始化返回包含 3 个工作流步骤与 2 个实时 Orca 终端面板的快照（且满足严格 JsonValue）
  const readyRes = await panelHandlers.get("hub.nexusMessage")({ type: "ready" });
  assertStrictJsonValue(readyRes, "hub.nexusMessage(ready)");
  const nexusMsg = readyRes.messages.find((m) => m.type === "nexusState");
  assert.ok(nexusMsg?.board);
  assert.equal(nexusMsg.board.focusedProject.name, "Demo Project");
  assert.equal(nexusMsg.board.orcaPanes.length, 2);
  assert.equal(nexusMsg.board.taskBoard.tasks.length, 3);

  // 1b) Agent Sessions 侧栏完整 VS Code state 快照 + Orca 三栏联动（workspace.open / editor.open / terminal.create）
  const sidebarReady = await panelHandlers.get("hub.sidebarMessage")({ type: "ready" });
  assertStrictJsonValue(sidebarReady, "hub.sidebarMessage(ready)");
  const sbState = sidebarReady.messages.find((m) => m.type === "state");
  assert.ok(sbState);
  assert.equal(sbState.projects[0].name, "Demo Project");

  await panelHandlers.get("hub.sidebarMessage")({
    type: "selectProjectRow",
    projectId: "proj-demo",
    projectPath: projDir,
  });
  assert.equal(openedWorkspaces.at(-1)?.workspaceId, "repo-demo::" + projDir);

  await panelHandlers.get("hub.sidebarMessage")({
    type: "openFile",
    filePath: path.join(projDir, "index.js"),
    repoRoot: projDir,
  });
  assert.equal(openedEditors.at(-1)?.path, "index.js");

  await panelHandlers.get("hub.nexusMessage")({
    type: "openProjectTerminal",
    projectPath: projDir,
    projectName: "Demo Project",
  });
  assert.equal(createdTerminals.length, 1);
  assert.equal(focusedTerminals.at(-1)?.terminalId, "term-created-1");

  // 2) 在工作流看板内把 step-2 临时改派给 Claude 并勾选立即派发 -> 自动落盘并投递到空闲的 pane-claude-1 终端！
  const step2Ver = nexusMsg.board.taskBoard.tasks.find((x) => x.id === "step-2").cardVersion;
  const editAndSendRes = await panelHandlers.get("hub.nexusMessage")({
    type: "editWorkflowTaskInline",
    projectId: "proj-demo",
    projectPath: projDir,
    projectName: "Demo Project",
    clientActionId: "orca-act-1",
    mode: "edit",
    taskId: "step-2",
    expectedTaskVersion: step2Ver,
    assignee: "claude",
    title: "Claude reviews Orca plugin bundle",
    dependsOn: ["step-1"],
    dispatchNow: true,
  });
  const wfEditReceipt = editAndSendRes.messages.find((m) => m.type === "workflowEditResult");
  assert.equal(wfEditReceipt?.ok, true);
  assert.equal(sentTerminals.length, 1);
  assert.equal(sentTerminals[0].terminalId, "pane-claude-1");
  assert.equal(sentTerminals[0].enter, true);
  assert.match(sentTerminals[0].text, /Claude reviews Orca plugin bundle/);

  const updatedDiskBoard = getProjectTaskBoard({
    projectPath: projDir,
    projectName: "Demo Project",
    baseHome,
    includeCardVersion: true,
  });
  const step2Disk = updatedDiskBoard.tasks.find((x) => x.id === "step-2");
  assert.equal(step2Disk.assignee, "claude");
  assert.equal(step2Disk.status, "in_progress");

  // 3) 受保护检查点未确认前必须返回内联确认模态框（绝不自动越权批准），确认后才更新为 approved
  const step3Disk = updatedDiskBoard.tasks.find((x) => x.id === "step-3");
  const unconfirmedGate = await panelHandlers.get("hub.nexusMessage")({
    type: "setDagTaskStatus",
    projectPath: projDir,
    projectName: "Demo Project",
    taskId: "step-3",
    currentStatus: "proposed",
    nextStatus: "approved",
    expectedTaskVersion: step3Disk.cardVersion,
  });
  assert.equal(unconfirmedGate.modal?.kind, "confirmTaskStatus");
  assert.equal(
    getProjectTaskBoard({ projectPath: projDir, projectName: "Demo Project", baseHome }).tasks.find((x) => x.id === "step-3")
      .status,
    "proposed"
  );
  await panelHandlers.get("hub.nexusMessage")(unconfirmedGate.modal.payload);
  assert.equal(
    getProjectTaskBoard({ projectPath: projDir, projectName: "Demo Project", baseHome }).tasks.find((x) => x.id === "step-3")
      .status,
    "approved"
  );

  // 4) Agent Sessions 侧栏面板：读取/保存 SHARED_MEMORY.md、列目录文件、接力历史会话至空闲 Orca 面板
  const sessSnap = await panelHandlers.get("hub.sessionsRequest")({ action: "snapshot" });
  assert.equal(sessSnap.ok, true);
  assert.equal(sessSnap.projects.length, 1);
  assert.equal(sessSnap.orcaPanes.length, 2);

  const memRead = await panelHandlers.get("hub.sessionsRequest")({
    action: "readMemory",
    projectPath: projDir,
    projectName: "Demo Project",
  });
  assert.equal(memRead.ok, true);
  assert.match(memRead.content, /Demo Project/);

  const filesRead = await panelHandlers.get("hub.sessionsRequest")({ action: "listFiles", dirPath: projDir });
  assert.equal(filesRead.ok, true);
  assert.equal(filesRead.entries.some((e) => e.name === "index.js"), true);

  const relayRes = await panelHandlers.get("hub.sessionsRequest")({
    action: "relaySession",
    projectPath: projDir,
    projectName: "Demo Project",
    sourceHarness: "antigravity",
    targetHarness: "claude",
    title: "Build Orca plugin",
    summary: "Continue testing",
  });
  assert.equal(relayRes.ok, true);
  assert.equal(sentTerminals.length, 2);
  assert.equal(sentTerminals[1].terminalId, "pane-claude-1");

  const statusText = await commands.get("hub.status")();
  assert.ok(statusText.length > 0 && statusText.length <= 200);
});

test("Standalone bundled hubMcpServer.cjs serves all 42 MCP tools and heals Orca bot-tools.json", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-mcp-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mcpBundlePath = path.join(PLUGIN_DIR, "mcp", "hubMcpServer.cjs");
  assert.equal(fs.existsSync(mcpBundlePath), true);

  // 1) 验证修复旧版失效路径的 Orca bot-tools.json，且无损保留原 UUID、agentsOff 与第三方 MCP 条目
  const orcaDataDir = path.join(tmpDir, "OrcaData");
  const botToolsDir = path.join(orcaDataDir, "mcp-servers", ".orca");
  fs.mkdirSync(botToolsDir, { recursive: true });
  const botToolsFile = path.join(botToolsDir, "bot-tools.json");
  fs.writeFileSync(
    botToolsFile,
    JSON.stringify(
      {
        servers: [
          {
            id: "keep-existing-uuid",
            agentsOff: ["grok"],
            name: "harness-hub",
            command: "/usr/local/bin/node",
            args: ["/stale/open-harness.multi-harness-hub-2.1.0/src/mcp/hubMcpServer.js"],
          },
          {
            id: "other-server-id",
            name: "context7",
            command: "npx",
            args: ["-y", "@upstash/context7-mcp"],
          },
        ],
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const healRes = registerOrcaBotToolsMcpServer({
    serverScriptPath: mcpBundlePath,
    nodeBin: process.execPath,
    baseHome: tmpDir,
    orcaDataDir,
  });
  assert.equal(healRes.ok, true);
  assert.equal(healRes.updated, true);
  const healedDoc = JSON.parse(fs.readFileSync(botToolsFile, "utf8"));
  assert.equal(healedDoc.servers.length, 2);
  assert.equal(healedDoc.servers[0].id, "keep-existing-uuid");
  assert.deepEqual(healedDoc.servers[0].agentsOff, ["grok"]);
  assert.deepEqual(healedDoc.servers[0].args, [mcpBundlePath]);
  assert.equal(healedDoc.servers[1].name, "context7");

  // 2) 真实子进程启动独立单文件 hubMcpServer.cjs 并核对 42 个工具列表
  const child = spawn(process.execPath, [mcpBundlePath], {
    env: { ...process.env, MHH_HOME: path.join(tmpDir, "mhh") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });

  const responses = await new Promise((resolve, reject) => {
    let buf = "";
    const seen = [];
    const timer = setTimeout(() => reject(new Error("MCP stdio handshake timed out")), 10000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        seen.push(JSON.parse(line));
        if (seen.length >= 2) {
          clearTimeout(timer);
          resolve(seen);
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "orca-test", version: "1.0" } },
      }) + "\n"
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  });

  const tools = responses.find((r) => r.id === 2)?.result?.tools || [];
  assert.equal(tools.length, 42, `Expected 42 MCP tools in standalone Orca bundle, got ${tools.length}`);
});

test(
  "Orca Nexus & Sessions HTML panels render visual Workflow box and relay to Orca panes in Headless Chromium",
  {
    skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the Orca panel browser fixture",
  },
  async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-chromium-"));
    const mimeByExt = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".png": "image/png",
      ".svg": "image/svg+xml",
    };
    let activeEntryHtml = "";
    let sandboxNexusHtml = "";
    let sandboxSessionsHtml = "";

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/panel/test-entry.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(activeEntryHtml);
      }
      if (urlPath === "/panel/test-nexus.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(sandboxNexusHtml);
      }
      if (urlPath === "/panel/test-sessions.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(sandboxSessionsHtml);
      }
      const cleanRel = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, "");
      const diskFile = path.join(PLUGIN_DIR, cleanRel);
      if (diskFile.startsWith(PLUGIN_DIR) && fs.existsSync(diskFile) && fs.statSync(diskFile).isFile()) {
        res.setHeader("Content-Type", mimeByExt[path.extname(diskFile)] || "application/octet-stream");
        return res.end(fs.readFileSync(diskFile));
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${server.address().port}/panel/test-entry.html`;
    const nexusRaw = fs.readFileSync(path.join(PLUGIN_DIR, "panel", "nexus.html"), "utf8");
    const sessionsRaw = fs.readFileSync(path.join(PLUGIN_DIR, "panel", "sessions.html"), "utf8");
    const mockOrcaScript = `<script>
      document.documentElement.classList.add("light");
      window.__orcaCalls = [];
      window.orca = {
        on() {},
        plugin: {
          on() {},
          async request(method, payload) {
            window.__orcaCalls.push({ method, payload });
            if (method === "hub.nexusMessage" && payload.type === "ready") {
              return {
                seq: 1,
                messages: [
                  {
                    type: "nexusState",
                    board: {
                      focusedProject: { id: "p1", name: "Orca App" },
                      effectiveProjectPath: "/tmp/orca-app",
                      effectiveProjectName: "Orca App",
                      enabledHarnesses: ["antigravity", "claude", "codex"],
                      projectSessions: [{ id: "orca:pane-claude", harness: "claude", title: "[Orca Pane] Claude" }],
                      orcaPanes: [{ terminalId: "pane-claude", harness: "claude", harnessName: "Claude Code", title: "Claude", state: "waiting" }],
                      taskBoard: {
                        version: "v1",
                        goal: "Adapt Hub to Orca",
                        tasks: [
                          { id: "s1", title: "Build worker", assignee: "antigravity", status: "done", dependsOn: [], cardVersion: "c1" },
                          { id: "s2", title: "Audit bundle", assignee: "codex", status: "proposed", dependsOn: ["s1"], cardVersion: "c2" }
                        ]
                      }
                    }
                  }
                ]
              };
            }
            if (method === "hub.nexusMessage" && payload.type === "editWorkflowTaskInline") {
              return {
                seq: 2,
                toast: "Sent to Orca pane: Claude",
                messages: [{ type: "workflowEditResult", ok: true, clientActionId: payload.clientActionId, taskId: "s2", cardVersion: "c2-next" }]
              };
            }
            if (method === "hub.sidebarMessage" && payload.type === "ready") {
              return {
                seq: 1,
                messages: [
                  {
                    type: "state",
                    foldProjectPaths: true,
                    initialLoad: true,
                    activeHarness: "antigravity",
                    enabledHarnesses: ["antigravity", "codex", "claude"],
                    counts: { all: 1, antigravity: 1, codex: 0, claude: 0 },
                    activityCounts: { running: 1, needsYou: 0, unread: 0, total: 1 },
                    manualSelection: { sessionKey: "antigravity:s-live-1", projectId: "", projectPath: "" },
                    capabilities: { antigravity: { hasExtension: true, hasCli: true } },
                    projects: [
                      {
                        id: "proj:demo",
                        name: "Code Harness",
                        path: "/tmp/code-harness",
                        isVirtual: false,
                        harnesses: ["antigravity", "codex"],
                        sessions: [
                          {
                            id: "s-live-1",
                            harness: "antigravity",
                            title: "Coding-Multi-Harness Hub",
                            projectId: "proj:demo",
                            projectName: "Code Harness",
                            projectPath: "/tmp/code-harness",
                            belongsToRealProject: true,
                            activityState: "running",
                            updatedAt: Date.now()
                          }
                        ]
                      }
                    ],
                    sessions: [
                      {
                        id: "s-live-1",
                        harness: "antigravity",
                        title: "Coding-Multi-Harness Hub",
                        projectId: "proj:demo",
                        projectName: "Code Harness",
                        projectPath: "/tmp/code-harness",
                        belongsToRealProject: true,
                        activityState: "running",
                        updatedAt: Date.now()
                      }
                    ],
                    standaloneSessions: []
                  }
                ]
              };
            }
            return { changed: false, seq: 2 };
          }
        }
      };
    </script>`;
    const verifyNexusScript = `<script>
      setTimeout(() => {
        const isLightApplied = document.body.classList.contains("vscode-light");
        const box = document.querySelector(".wf-board-box");
        const s2 = document.querySelector('.dag-task-pill[data-task-id="s2"]');
        if (!isLightApplied || !box || !s2) return;
        s2.querySelector(".wf-agent-trigger").click();
        document.querySelector('.wf-inline-editor .wf-agent-option[data-harness="claude"]').click();
        const inp = document.querySelector(".wf-inline-editor .wf-edit-input");
        inp.value = "Claude audits Orca bundle";
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector(".wf-inline-editor .wf-save-send-btn").click();
        setTimeout(() => {
          const hit = window.__orcaCalls.find(c => c.payload?.type === "editWorkflowTaskInline");
          const ok = Boolean(window.origin === "null" && hit && hit.payload.assignee === "claude" && hit.payload.dispatchNow === true);
          window.parent.postMessage(ok ? "orca-nexus-ok" : "orca-nexus-fail", "*");
        }, 60);
      }, 80);
    </script>`;
    const verifySessionsScript = `<script>
      setTimeout(() => {
        const isLightApplied = document.body.classList.contains("vscode-light");
        const hasOemSvg = Boolean(document.querySelector(".oem-brand-svg"));
        const hasPrismCanvas = Boolean(document.querySelector("canvas.pixel-prism-canvas"));
        const hasProjTitle = document.body.textContent.includes("Code Harness");
        const ok = Boolean(window.origin === "null" && isLightApplied && hasOemSvg && hasPrismCanvas && hasProjTitle);
        window.parent.postMessage(ok ? "orca-sessions-ok" : "orca-sessions-fail", "*");
      }, 110);
    </script>`;

    sandboxNexusHtml = nexusRaw
      .replace("</head>", mockOrcaScript + "</head>")
      .replace("</body>", verifyNexusScript + "</body>");
    sandboxSessionsHtml = sessionsRaw
      .replace("</head>", mockOrcaScript + "</head>")
      .replace("</body>", verifySessionsScript + "</body>");

    // 使用真实 sandbox="allow-scripts"（无 allow-same-origin，因此 window.origin === "null"）严格复现 Orca 面板沙盒边界
    activeEntryHtml = `<!DOCTYPE html><html><body>
      <iframe id="f1" sandbox="allow-scripts" src="/panel/test-nexus.html"></iframe>
      <iframe id="f2" sandbox="allow-scripts" src="/panel/test-sessions.html"></iframe>
      <output id="res"></output>
      <script>
        const seen = new Set();
        window.addEventListener("message", (e) => {
          if (typeof e.data === "string" && e.data.startsWith("orca-")) {
            seen.add(e.data);
            document.getElementById("res").textContent = [...seen].sort().join(",");
          }
        });
      </script>
    </body></html>`;

    const { stdout: dom } = await exec(
      process.env.HUB_TEST_CHROMIUM,
      [
        "--headless",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-first-run",
        "--use-mock-keychain",
        "--password-store=basic",
        "--user-data-dir=" + path.join(tmpDir, "profile"),
        "--virtual-time-budget=1600",
        "--dump-dom",
        base,
      ],
      { encoding: "utf8", timeout: 20000 }
    );
    assert.match(dom, /<output id="res">orca-nexus-ok,orca-sessions-ok<\/output>/);
  }
);

test(
  "Orca Prism mounts unified Project -> Conversation -> File hierarchy in [data-sidebar-projects-list] with single 3D Pixel Prism, right-only Nexus, and zero duplicate panels",
  {
    skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the Orca Prism deep host coupling fixture",
  },
  async (t) => {
    const { startOrcaPrismServer, isOrcaMainWorkbenchTarget } = require("../../orca/prism/orcaPrismDaemon");
    const { buildMacLauncherAppBundle } = require("../../orca/prism/installOrcaPrism");

    assert.equal(isOrcaMainWorkbenchTarget({ type: "page", url: "file:///Applications/Orca.app/Contents/Resources/app.asar/out/renderer/index.html" }), true);
    assert.equal(isOrcaMainWorkbenchTarget({ type: "page", url: "devtools://devtools/bundled/inspector.html" }), false);
    assert.equal(isOrcaMainWorkbenchTarget({ type: "iframe", url: "file:///Applications/Orca.app/Contents/Resources/app.asar/out/renderer/index.html" }), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-prism-"));
    const baseHome = path.join(tmpDir, "home");
    const projDir = path.join(tmpDir, "code-harness");
    const childProjDir = path.join(projDir, "sub-lab");
    fs.mkdirSync(childProjDir, { recursive: true });
    const readmePath = path.join(projDir, "README.md");
    const childDocPath = path.join(childProjDir, "notes.md");
    fs.writeFileSync(readmePath, "# Code Harness\n", "utf8");
    fs.writeFileSync(childDocPath, "# Sub Lab\n", "utf8");

    if (process.platform === "darwin") {
      const appBundle = buildMacLauncherAppBundle({
        baseHome,
        customDir: path.join(tmpDir, "launcher"),
      });
      assert.equal(fs.existsSync(path.join(appBundle, "Contents", "MacOS", "launch")), true);
      assert.equal(fs.existsSync(path.join(appBundle, "Contents", "Info.plist")), true);
    }

    _writeTaskState(
      projDir,
      "Code Harness",
      {
        goal: "Couple Hub deeply into Orca 3-column spatial shell",
        cycleId: "prism-cycle-1",
        tasks: [
          { id: "t1", title: "Unified left tree", assignee: "antigravity", status: "done", dependsOn: [] },
          { id: "t2", title: "Right-only Nexus", assignee: "codex", status: "done", dependsOn: ["t1"] },
        ],
      },
      baseHome
    );

    const liveAgyLogDir = path.join(baseHome, ".gemini", "antigravity", "brain", "sess-live-agy", ".system_generated", "logs");
    fs.mkdirSync(liveAgyLogDir, { recursive: true });
    const liveAgyTranscriptPath = path.join(liveAgyLogDir, "transcript.jsonl");
    fs.writeFileSync(
      liveAgyTranscriptPath,
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-21T07:00:00Z",
        content: "<USER_REQUEST>\nInitial workspace sync check\n</USER_REQUEST>",
      }) +
        "\n" +
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-21T07:00:05Z",
          thinking: "Initial historical reasoning step",
          tool_calls: [{ name: "read_file", args: { Path: readmePath } }],
          content: "Initial workspace sync verified.",
        }) +
        "\n",
      "utf8"
    );

    const projSession = {
      id: "sess-live-agy",
      harness: "antigravity",
      title: "Coding-Multi-Harness Hub",
      summary: "Unified 3-column Orca coupling",
      filePath: liveAgyTranscriptPath,
      projectId: "proj-harness",
      projectName: "Code Harness",
      projectPath: projDir,
      belongsToRealProject: true,
      activityState: "running",
      phaseSummary: "1/3 · Coupling Orca",
      updatedAt: Date.now(),
      files: [{ name: "README.md", path: readmePath }],
      filesLabel: "README.md",
    };
    const childSession = {
      id: "sess-child-codex",
      harness: "codex",
      title: "Sub Lab Audit",
      summary: "Nested child project conversation",
      projectId: "proj-sub-lab",
      projectName: "Sub Lab",
      projectPath: childProjDir,
      belongsToRealProject: true,
      updatedAt: Date.now() - 1000,
      files: [{ name: "notes.md", path: childDocPath }],
      filesLabel: "notes.md",
    };
    const standaloneSession = {
      id: "sess-standalone-1",
      harness: "codex",
      title: "Standalone Strategy Chat",
      summary: "Non-project conversation",
      belongsToRealProject: false,
      updatedAt: Date.now() - 2000,
      files: [],
    };

    const fakeRegistry = {
      getCatalog: () => [
        { id: "antigravity", name: "Antigravity", shortName: "AGY", flagshipModel: "Gemini 4 Neon", models: [] },
        { id: "codex", name: "Codex", shortName: "Codex", flagshipModel: "Codex", models: [] },
        { id: "claude", name: "Claude Code", shortName: "Claude", flagshipModel: "Claude Fable 5.2", models: [] },
      ],
      getLabel: (h) => ({ antigravity: "Antigravity", codex: "Codex", claude: "Claude Code" }[h] || h),
      invalidateAll: () => {},
      loadAll: () => ({
        projects: [
          {
            id: "proj-harness",
            name: "Code Harness",
            path: projDir,
            isVirtual: false,
            harnesses: ["antigravity", "codex"],
            updatedAt: Date.now(),
            sessions: [projSession],
          },
          {
            id: "proj-sub-lab",
            name: "Sub Lab",
            path: childProjDir,
            isVirtual: false,
            harnesses: ["codex"],
            updatedAt: Date.now(),
            sessions: [childSession],
          },
        ],
        sessions: [projSession, childSession, standaloneSession],
        // 故意在原始 standaloneSessions 中混入一条已归属项目的会话，校验 /meta 与前端统一树严格去重
        standaloneSessions: [standaloneSession, projSession],
        counts: { all: 3, antigravity: 1, codex: 2, claude: 0 },
      }),
      get: () => ({ resolveCliBinary: () => "" }),
    };

    const { EventEmitter } = require("node:events");
    const prism = await startOrcaPrismServer({
      baseHome,
      userDataDir: path.join(tmpDir, "orca-userdata"),
      allowOrcaCli: false,
      autoAttach: false,
      enableSse: false,
      registry: fakeRegistry,
      spawnInspectorProcess: (_bin, cliArgs) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        process.nextTick(() => {
          proc.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({ type: "thinking_delta", thinking: "Inspecting workspace state in-place" }) +
                "\n" +
                JSON.stringify({ type: "tool_use", name: "read_file", input: { Path: readmePath } }) +
                "\n" +
                JSON.stringify({
                  type: "result",
                  result: `In-place reply delivered cleanly (${cliArgs.includes("fast") || cliArgs.includes("auto") ? "fast-active" : "std"}).`,
                }) +
                "\n"
            )
          );
          proc.emit("close", 0);
        });
        return proc;
      },
      news: {
        getCachedEdition: () => ({ schemaVersion: 3, updatedAt: Date.now(), feedsKey: "[]", items: [] }),
        isFresh: () => true,
        getEdition: async () => ({ items: [] }),
      },
    });

    // 构造模拟真实 Orca 主渲染窗口 DOM（含原生 Bots、项目列表槽位 [data-sidebar-projects-list]、中栏舞台与 Unknown location 子代理噪音行）
    const hostServer = http.createServer((req, res) => {
      if (req.url === "/sim-external-cot") {
        const laterIso = new Date(Date.now() + 2000).toISOString();
        const laterIso2 = new Date(Date.now() + 3000).toISOString();
        fs.appendFileSync(
          liveAgyTranscriptPath,
          JSON.stringify({
            step_index: 3,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            created_at: laterIso,
            content: "<USER_REQUEST>\nExternal IDE live prompt\n</USER_REQUEST>",
          }) +
            "\n" +
            JSON.stringify({
              step_index: 4,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              created_at: laterIso2,
              thinking: "External IDE live reasoning step",
              tool_calls: [{ name: "read_file", args: { Path: readmePath } }],
            }) +
            "\n",
          "utf8"
        );
        projSession.updatedAt = Date.now() + 3000;
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!DOCTYPE html><html class="light"><head><meta charset="UTF-8" /></head><body>
        <div class="app-shell-frame" style="display:flex;width:1280px;height:800px;">
          <div data-app-left-column="" style="width:320px;height:800px;display:flex;flex-direction:row;">
            <nav aria-label="应用导航" class="group/rail" style="width:40px;height:800px;display:flex;flex-direction:column;">
              <div role="toolbar" aria-label="应用工具" style="flex:1;display:flex;flex-direction:column;justify-content:space-between;align-items:center;">
                <div id="top-rail-tools" style="display:flex;flex-direction:column;gap:8px;">
                  <button type="button" data-app-rail-item="workspaces" aria-label="工作区">W</button>
                  <button type="button" data-app-rail-item="activity" aria-label="活动">A</button>
                  <button type="button" data-app-rail-item="tasks" aria-label="任务">T</button>
                </div>
                <div id="bottom-rail-tools" style="display:flex;flex-direction:column;gap:8px;">
                  <button type="button" id="native-reveal-btn" data-app-rail-item="revealCurrent" aria-disabled="true" aria-label="显示当前项. 没有打开任何内容" class="cursor-default hover:bg-transparent [&>svg]:opacity-40 hover:[&>svg]:opacity-40"><svg width="15" height="15"></svg></button>
                  <button type="button" id="native-board-btn" data-app-rail-item="workspaceBoard" aria-pressed="false" aria-label="工作区板"><svg width="15" height="15"></svg></button>
                  <button type="button" id="native-account-btn" data-app-rail-item="account" aria-label="账户">L</button>
                </div>
              </div>
            </nav>
            <div data-sidebar-content-shell="" style="position:relative;flex:1;display:flex;flex-direction:column;overflow:hidden;">
              <div id="native-titlebar-left" style="display:flex;gap:4px;">
                <button type="button" class="sidebar-toggle" aria-label="切换侧边栏">SB</button>
                <button type="button" class="sidebar-toggle sidebar-toggle-compact" aria-label="返回" disabled>←</button>
                <button type="button" class="sidebar-toggle sidebar-toggle-compact" aria-label="前进" disabled>→</button>
              </div>
              <div id="native-bots-list">Bots + New bot</div>
              <div id="native-projects-hdr">项目 <button type="button" data-projects-collapse-toggle="" aria-label="折叠所有项目">Fold</button> +</div>
              <div data-sidebar-projects-list="" style="position:relative;flex:1;overflow-y:auto;">
                <div role="option" aria-current="page" data-worktree-id="repo-1::${projDir}">
                  <div data-worktree-card-surface="true" data-worktree-card-active="primary">Code Harness</div>
                </div>
                <div role="option" aria-selected="true" data-worktree-id="repo-1::${childProjDir}">
                  <div data-worktree-card-surface="true" data-worktree-card-selected="true">Sub Lab</div>
                </div>
              </div>
            </div>
          </div>
          <div data-workspace-shell-content="" style="flex:1;display:flex;flex-direction:column;position:relative;">
            <div data-app-page-column="" style="position:relative;flex:1;">
              <div data-state="open" id="unknown-group">
                <div>Unknown location <span>2</span></div>
                <div class="group/session-row">Agent: Dossier written to /Users/demo/.gemini/antigravity/brain/1d68a0fc/scratch/openai.md · 1 msgs</div>
                <div class="group/session-row">Agent: Survey complete /.gemini/antigravity/brain/1d68a0fc/scratch/a.md and summary sent to parent agent.</div>
              </div>
              <div class="group/session-row" id="real-session-row">Coding-Multi-Harness Hub · 6088 steps</div>
            </div>
          </div>
          <div data-right-sidebar-panel-card="" style="width:320px;height:776px;display:flex;flex-direction:column;">
            <div data-right-sidebar-panel="" style="flex:1;position:relative;"></div>
          </div>
        </div>
        <div data-orca-status-bar="" style="display:flex;align-items:center;justify-content:space-between;width:1280px;height:24px;">
          <div>Quota 23%</div>
          <div>Harness Hub</div>
        </div>
        <output id="prism-out"></output>
        <script>
          window.__TEST_PLUGINS_LIST__ = [{ pluginKey: "local.multi-harness-hub", name: "Multi-Harness Hub", enabled: true, status: "running" }];
          window.__TEST_PLUGINS_LISTENERS__ = [];
          window.__TEST_REPOS_LIST__ = [];
          window.__TEST_REPOS_LISTENERS__ = [];
          window.api = {
            plugins: {
              list: async () => window.__TEST_PLUGINS_LIST__,
              onChanged: (fn) => {
                window.__TEST_PLUGINS_LISTENERS__.push(fn);
                return () => {};
              },
            },
            repos: {
              list: async () => window.__TEST_REPOS_LIST__,
              onChanged: (fn) => {
                window.__TEST_REPOS_LISTENERS__.push(fn);
                return () => {};
              },
            },
          };
        </script>
        <script id="mhh-bootstrap-src">${prism.buildClientBootstrapExpression()}</script>
        <script>
          (async () => {
            const waitUntil = async (fn, maxSteps = 45) => {
              for (let i = 0; i < maxSteps; i++) {
                if (fn()) return true;
                await new Promise((r) => setTimeout(r, 20));
              }
              return Boolean(fn());
            };

            await waitUntil(() => document.querySelectorAll("#mhh-orca-unified-tree .mhh-ut-conv-row").length >= 3);
            const initialTi = document.getElementById("mhh-orca-thread-inspector");
            const initialStageAutoLoaded = await waitUntil(
              () => Boolean(initialTi && !initialTi.hidden && initialTi.textContent.includes("Coding-Multi-Harness Hub")),
              45
            );
            const nativeRevealBtn = document.getElementById("native-reveal-btn");
            const nativeRevealAutoEnabled = Boolean(
              nativeRevealBtn &&
                !nativeRevealBtn.hasAttribute("aria-disabled") &&
                !nativeRevealBtn.className.includes("opacity-40")
            );

            const projectsSlot = document.querySelector("[data-sidebar-projects-list]");
            const unifiedTree = document.getElementById("mhh-orca-unified-tree");
            const noDuplicateCenterDeck = !document.getElementById("mhh-orca-center-deck");
            const noTopbarPill = !document.getElementById("mhh-orca-topbar-pill");
            const noVaultModeToggleChip = !document.getElementById("mhh-orca-vault-mode-chip");
            const vaultDeckMounted = Boolean(
              document.getElementById("mhh-orca-vault-deck")?.parentElement?.hasAttribute("data-right-sidebar-panel") &&
                document.getElementById("mhh-orca-right-terminal-dock")?.parentElement?.hasAttribute("data-workspace-shell-content") &&
                !document.getElementById("mhh-orca-right-terminal-dock")?.textContent.includes("Tab ↗") &&
                !document.querySelector("#mhh-orca-vault-segbar .mhh-nvs-btn")
            );
            const statusBarUntouchedAndFilterRestored = Boolean(
              !document.getElementById("mhh-orca-statusbar-harnesses") &&
                document.querySelector("#mhh-orca-unified-tree .mhh-ut-filterbar") &&
                document.querySelectorAll("#mhh-orca-unified-tree .mhh-ut-filterbar .mhh-nc-chip").length === 4 &&
                document.querySelectorAll("#mhh-orca-unified-tree .mhh-ut-filterbar button").length === 4 &&
                !document.querySelector('#mhh-orca-unified-tree .mhh-ut-filterbar .mhh-nc-chip[data-filter-harness="all"] svg') &&
                document.querySelector("#mhh-orca-unified-tree .mhh-orca-repo-badge") &&
                !document.querySelector(".mhh-orca-folder-dot") &&
                !document.querySelector("#mhh-orca-unified-tree .mhh-ut-wt-home") &&
                !document.querySelector("#mhh-orca-unified-tree .mhh-orca-sess-check svg") &&
                !document.querySelector("#mhh-orca-unified-tree .mhh-ut-pin-icon")
            );
            const hasFusedWorkStrip =
              document.querySelectorAll("#mhh-orca-unified-tree .mhh-session-work-strip").length === 1 &&
              !document.getElementById("mhh-orca-unified-tree")?.textContent.includes("Continue in Composer");
            const unknownGroupHidden = document.getElementById("unknown-group")?.style.display === "none";
            const realRowVisible = document.getElementById("real-session-row")?.style.display !== "none";

            // 1) 初始态：统一树挂载于 [data-sidebar-projects-list]，且全栏严格只有 1 个 3D 像素棱镜 canvas
            const initialSinglePrism =
              document.querySelectorAll("canvas.pixel-prism-canvas").length === 1 &&
              document.querySelectorAll("#mhh-orca-unified-tree .is-prism-active").length === 1;

            // 2) 父子项目嵌套与独立会话严格不重复（Coding-Multi-Harness Hub 在整棵树仅出现 1 次）
            const convRows = [...document.querySelectorAll("#mhh-orca-unified-tree .mhh-ut-conv-row")];
            const hubConvOccurrences = convRows.filter((r) => r.textContent.includes("Coding-Multi-Harness Hub")).length;
            const hasNestedSubLab = Boolean(
              unifiedTree?.textContent.includes("Sub Lab") && unifiedTree?.textContent.includes("Standalone (1)")
            );

            // 3) 点击项目行：依然严格只有 1 个 3D 像素棱镜高亮，且中栏自动展示该项目的主对话（单一底部接续坞，无顶部重复按钮）
            document.querySelector('#mhh-orca-unified-tree .mhh-ut-proj-row[data-project-id="proj-harness"]')?.click();
            const ti = document.getElementById("mhh-orca-thread-inspector");
            await waitUntil(() => Boolean(ti && !ti.hidden && ti.textContent.includes("Coding-Multi-Harness Hub")));
            const liveProjRow = document.querySelector('#mhh-orca-unified-tree .mhh-ut-proj-row[data-project-id="proj-harness"]');
            const subProjSvg = document.querySelector('#mhh-orca-unified-tree .mhh-ut-proj-row[data-project-id="proj-sub-lab"] .mhh-ut-proj-glyph svg');
            const subProjUsesTopologyIcon = Boolean(subProjSvg?.querySelector('rect[width="6"]'));
            const singlePrismAfterProjClick =
              document.querySelectorAll("canvas.pixel-prism-canvas").length === 1 &&
              Boolean(liveProjRow?.classList.contains("is-project-selected")) &&
              !liveProjRow?.querySelector("canvas.pixel-prism-canvas");
            const projectOpenedLeadConv = Boolean(
              ti &&
                !ti.hidden &&
                ti.textContent.includes("Coding-Multi-Harness Hub") &&
                !ti.querySelector(".mhh-ti-files-bar") &&
                !ti.querySelector(".mhh-ti-frame-rail") &&
                !ti.querySelector(".mhh-ti-header .mhh-ti-ctx-chip") &&
                ti.querySelector(".mhh-ti-stream")?.lastElementChild?.classList.contains("mhh-ti-live-hud") &&
                ti.querySelector(".mhh-ti-card") &&
                ti.querySelector(".mhh-ti-textarea") &&
                ti.querySelector(".mhh-ti-attach-plus") &&
                ti.querySelector(".mhh-composer-model-pill") &&
                ti.querySelector(".mhh-ti-tools-left .mhh-ti-quiet-btn[data-open-session-explorer]") &&
                ti.querySelector(".mhh-ti-tools-left .mhh-ti-quiet-btn[data-open-session-memory]") &&
                ti.querySelector(".mhh-ti-tools-left .mhh-ti-quiet-btn[data-toggle-center-terminal]") &&
                ti.querySelector('.mhh-voice-cluster [data-voice-action="dictate"]') &&
                ti.querySelector('.mhh-voice-cluster [data-voice-action="duplex"]') &&
                document.querySelector(".mhh-ut-wt-card.is-active-wt-card[data-harness]") &&
                ti.querySelectorAll(".mhh-ti-card-bar .mhh-ti-tool-btn").length === 1
            );

            // 3a) 校验统一圆角模型 + 思考强度 + 每家厂商独立 Fast Mode 极速开关 + 跨厂商同会话接续看板 + 会话文件夹真实磁盘名
            const quietExplorerLbl =
              ti.querySelector(".mhh-ti-tools-left .mhh-ti-quiet-btn[data-open-session-explorer]")?.textContent?.trim() || "";
            const semanticDiskFolderNameOk = quietExplorerLbl === "${path.basename(projDir)}";
            const systemCliDefaultHomeOk = Boolean(
              document.getElementById("mhh-orca-right-terminal-dock")?.textContent.includes("· ~")
            );
            const modelPill = ti.querySelector(".mhh-composer-model-pill");
            modelPill?.click();
            const mep = document.getElementById("mhh-orca-model-effort-popover");
            const roundedModelEffortPopoverWorks = await (async () => {
              if (!mep || mep.hidden) return false;
              const initialLeft = parseFloat(mep.style.left || "0");
              const initialTop = parseFloat(mep.style.top || "0");
              // Simulate background inspector DOM replacement while popover is open (exact Screenshot 1 detached-anchor repro without outside click)
              document.documentElement.setAttribute("lang", document.documentElement.lang === "zh-CN" ? "zh" : "zh-CN");
              await new Promise((r) => setTimeout(r, 40));

              const vBtns = [...mep.querySelectorAll(".mhh-mep-vendor-btn")];
              const railEl = mep.querySelector(".mhh-mep-effort-rail");
              const firstSegBtn = mep.querySelector(".mhh-mep-effort-btn");
              const railStyle = railEl ? window.getComputedStyle(railEl) : null;
              const segStyle = firstSegBtn ? window.getComputedStyle(firstSegBtn) : null;
              const thickerGlowingRailOk = Boolean(
                railEl &&
                  firstSegBtn &&
                  railStyle &&
                  segStyle &&
                  railStyle.borderTopWidth === "0px" &&
                  railStyle.backgroundColor === "rgba(0, 0, 0, 0)" &&
                  parseFloat(segStyle.height || "0") >= 7 &&
                  !mep.querySelector(".mhh-mep-effort-node") &&
                  !mep.querySelector(".mhh-mep-effort-spark")
              );

              // Switch to Claude after anchor replacement -> popover must NOT jump to top-left (10, 8)
              mep.querySelector('.mhh-mep-vendor-btn[data-vendor="claude"]')?.click();
              const claudeLeft = parseFloat(mep.style.left || "0");
              const claudeTop = parseFloat(mep.style.top || "0");
              const stayedAnchoredOnVendorSwitch =
                claudeLeft > 40 &&
                claudeTop > 40 &&
                Math.abs(claudeLeft - initialLeft) < 40;

              // Switch back to Antigravity -> Gemini Carbon must render ONLY 3 effort dots (zero disabled 4th dot) AND allow Fast + High simultaneously!
              mep.querySelector('.mhh-mep-vendor-btn[data-vendor="antigravity"]')?.click();
              mep.querySelector('.mhh-mep-model-row[data-model-id="gemini-carbon"]')?.click();
              const carbonEffortBtns = [...mep.querySelectorAll(".mhh-mep-effort-btn")];
              const carbonShowsExactThreeDots =
                carbonEffortBtns.length === 3 &&
                !mep.querySelector('.mhh-mep-effort-btn[data-effort="xhigh"]');
              mep.querySelector('.mhh-mep-effort-btn[data-effort="high"]')?.click();
              mep.querySelector('[data-fast-toggle="antigravity"]')?.click();
              const liveCarbonPill = ti.querySelector(".mhh-composer-model-pill");
              const carbonFastAndHighSimultaneous = Boolean(
                mep.querySelector('[data-fast-toggle="antigravity"].is-active') &&
                  mep.querySelector('.mhh-mep-effort-btn[data-effort="high"].is-active') &&
                  liveCarbonPill?.querySelectorAll(".mhh-cmp-dot").length === 3 &&
                  liveCarbonPill?.querySelectorAll(".mhh-cmp-dot.is-lit").length === 3 &&
                  liveCarbonPill?.querySelector(".mhh-cmp-fast-bolt")
              );

              // Switching to Orchestrator renders 2 dots; switching to Codex (GPT-6.3 Astra) renders 4 dots
              mep.querySelector('.mhh-mep-model-row[data-model-id="orchestrator-carbon"]')?.click();
              const orchShowsTwoDots = mep.querySelectorAll(".mhh-mep-effort-btn").length === 2;

              const codexBtn = mep.querySelector('.mhh-mep-vendor-btn[data-vendor="codex"]');
              codexBtn?.click();
              const codexShowsFourDots = mep.querySelectorAll(".mhh-mep-effort-btn").length === 4;
              const fastBtn = mep.querySelector('[data-fast-toggle="codex"]');
              fastBtn?.click();
              const livePill = ti.querySelector(".mhh-composer-model-pill");
              const fastToggledOn =
                Boolean(mep.querySelector('[data-fast-toggle="codex"].is-active')) &&
                Boolean(mep.querySelector(".mhh-mep-model-tag")) &&
                Boolean(mep.querySelector(".mhh-mep-effort-lbl")) &&
                Boolean(livePill?.querySelector(".mhh-cmp-fast-bolt"));
              const switchedToCodex =
                Boolean(mep.textContent.includes("GPT-6.3 Astra")) &&
                Boolean(mep.querySelector(".mhh-mep-continue-btn.is-cross-vendor")) &&
                Boolean(livePill?.querySelector(".mhh-cmp-handoff-tag"));
              // Close popover cleanly via the live re-bound pill
              livePill?.click();
              return (
                vBtns.length === 3 &&
                thickerGlowingRailOk &&
                stayedAnchoredOnVendorSwitch &&
                carbonShowsExactThreeDots &&
                carbonFastAndHighSimultaneous &&
                orchShowsTwoDots &&
                codexShowsFourDots &&
                fastToggledOn &&
                switchedToCodex &&
                semanticDiskFolderNameOk &&
                systemCliDefaultHomeOk &&
                mep.hidden
              );
            })();

            // 3b) 校验中央工作区任意位置模糊拖入文件夹与文件均可挂载，且原地按 Enter 发送绝不跳转回空白页，直接在会话流内流式渲染用户与助手气泡
            const streamArea = ti.querySelector(".mhh-ti-stream") || ti;
            const dropDt = new DataTransfer();
            dropDt.setData(
              "text/uri-list",
              ["file://${childProjDir}", "file://${readmePath}"].join("\\r\\n")
            );
            streamArea.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dropDt }));
            streamArea.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dropDt }));
            await waitUntil(() => ti.querySelectorAll(".mhh-ti-att-chip").length === 2);
            const dropAttachedFolderAndFile =
              ti.querySelectorAll(".mhh-ti-att-chip").length === 2 &&
              Boolean(ti.querySelector(".mhh-ti-att-chip.is-dir"));

            const composerTa = ti.querySelector(".mhh-ti-textarea");
            if (composerTa) {
              composerTa.value = "Verify in-place reply without jumping away";
              composerTa.dispatchEvent(new Event("input", { bubbles: true }));
              composerTa.dispatchEvent(
                new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
              );
            }
            await waitUntil(() =>
              Boolean(
                !ti.hidden &&
                  ti.textContent.includes("Verify in-place reply without jumping away") &&
                  ti.textContent.includes("In-place reply delivered cleanly")
              )
            );
            const inPlaceSendStayedInConversation =
              !ti.hidden &&
              Boolean(ti.querySelector(".mhh-ti-turn.is-user")) &&
              Boolean(ti.querySelector(".mhh-ti-turn.is-assistant .mhh-ti-cot")) &&
              !ti.querySelector(".mhh-ti-send-btn")?.classList.contains("is-streaming-stop") &&
              dropAttachedFolderAndFile;

            // 3b) 跨端实时同步与无重复气泡：当外部 VS Code / CLI 写入新消息与实时思维链时，当前打开的对话舞台自动增量对账并展开尾随思维链，且伴随消息绝不重复
            await fetch("/sim-external-cot");
            await window.__MHH_ORCA_PRISM_API__.refreshTopbarMeta(true);
            await waitUntil(() =>
              Boolean(
                ti.textContent.includes("External IDE live prompt") &&
                  ti.textContent.includes("External IDE live reasoning step")
              )
            );
            const inPlaceReplyCount = (ti.textContent.match(/In-place reply delivered cleanly/g) || []).length;
            const latestTurnEl = [...ti.querySelectorAll(".mhh-ti-stream > .mhh-ti-turn")].at(-1);
            const externalLiveCotSynced = Boolean(
              inPlaceReplyCount === 1 &&
                latestTurnEl &&
                latestTurnEl.querySelector(".mhh-ti-cot.is-live.is-expanded") &&
                !latestTurnEl.querySelector(".mhh-ti-cot-body")?.hidden
            );

            // 4) 点击左栏会话行文件夹图标直达右侧统一「资源管理器」可折叠抽屉 (#mhh-orca-explorer-session-drawer)，且高亮行上的文件夹按钮为紧凑 10.5px 纯白发光图标、无背景框/无阴影、无冗余三个点按钮、z-index=3 无遮挡命中与防拖拽劫持
            const fileToggle = document.querySelector('#mhh-orca-unified-tree [data-toggle-session-files="antigravity:sess-live-agy"]');
            const activePrismFileBtnVisibleAndClickable = (() => {
              if (!fileToggle) return false;
              fileToggle.scrollIntoView({ block: "center" });
              const ftCs = window.getComputedStyle(fileToggle);
              const svgEl = fileToggle.querySelector("svg");
              const svgCs = svgEl ? window.getComputedStyle(svgEl) : null;
              const ftRect = fileToggle.getBoundingClientRect();
              const hitEl =
                ftRect.width > 0 && ftRect.height > 0
                  ? document.elementFromPoint(ftRect.left + ftRect.width / 2, ftRect.top + ftRect.height / 2)
                  : null;
              const dragEv = new DragEvent("dragstart", { bubbles: true, cancelable: true });
              fileToggle.dispatchEvent(dragEv);
              return Boolean(
                ftCs.display === "flex" &&
                  ftCs.zIndex === "3" &&
                  ftCs.backgroundColor === "rgba(0, 0, 0, 0)" &&
                  ftCs.boxShadow === "none" &&
                  !fileToggle.parentElement?.querySelector(".mhh-ut-more-btn:not(.mhh-ut-files-toggle)") &&
                  svgCs &&
                  svgCs.color === "rgb(255, 255, 255)" &&
                  svgCs.filter.includes("drop-shadow") &&
                  svgEl.getBoundingClientRect().width > 0 &&
                  svgEl.getBoundingClientRect().width <= 11 &&
                  hitEl &&
                  fileToggle.contains(hitEl) &&
                  dragEv.defaultPrevented
              );
            })();
            fileToggle?.click();
            await waitUntil(() => {
              const dr = document.getElementById("mhh-orca-explorer-session-drawer");
              return Boolean(dr && !dr.hidden && dr.querySelector("[data-session-file-path]"));
            });
            const explorerDrawer = document.getElementById("mhh-orca-explorer-session-drawer");
            explorerDrawer?.querySelector("[data-session-file-path]")?.click();
            await waitUntil(() => Boolean(ti.querySelector(".mhh-ti-split-pane") && !ti.querySelector(".mhh-ti-split-pane").hidden));
            const splitPaneEl = ti.querySelector(".mhh-ti-split-pane");
            const inSessionSplitViewerWorks = Boolean(
              activePrismFileBtnVisibleAndClickable &&
                !ti.hidden &&
                splitPaneEl &&
                !splitPaneEl.hidden &&
                splitPaneEl.textContent.includes("README.md")
            );
            const liveSessionFileRow = explorerDrawer?.querySelector("[data-session-file-path]");
            const singlePrismAfterFileClick =
              Boolean(liveSessionFileRow) &&
              document.querySelectorAll("canvas.pixel-prism-canvas").length === 1 &&
              liveSessionFileRow.classList.contains("is-prism-active");
            const hasCleanProjectExplorerRow =
              document.querySelectorAll("#mhh-orca-unified-tree [data-project-explorer-path]").length >= 2 &&
              !document.querySelector("#mhh-orca-unified-tree [data-dir-path]") &&
              !document.querySelector("#mhh-orca-unified-tree [data-session-file-path]");

            // 4b) 校验右栏退役冗余 Hub 方框堆叠后直达「简报 · Papers with Code」（带工作区板快捷入口与 ⌘K 全局搜索触发器）、关闭右栏时右上角展开按钮显隐，以及浅色 0ms 同步
            await window.__MHH_ORCA_PRISM_API__?.syncOrcaRightSidebar("nexus");
            const segBar = document.getElementById("mhh-orca-vault-segbar");
            const fusedWf = document.getElementById("mhh-orca-fused-workflow");
            const rightSbToggleBtn = ti.querySelector(".mhh-ti-right-sb-btn");
            const hiddenWhenRightOpen = Boolean(rightSbToggleBtn && rightSbToggleBtn.hidden);
            await window.__MHH_ORCA_PRISM_API__?.syncOrcaRightSidebar("nexus", { toggle: true });
            const visibleWhenRightClosed = Boolean(rightSbToggleBtn && !rightSbToggleBtn.hidden);
            await window.__MHH_ORCA_PRISM_API__?.syncOrcaRightSidebar("nexus");
            const unifiedAgentSegBarWorks = Boolean(
              segBar &&
                !segBar.hidden &&
                !segBar.textContent.includes("✦") &&
                segBar.querySelectorAll(".mhh-vsb-tab").length === 1 &&
                segBar.textContent.includes("Papers with Code") &&
                segBar.querySelector("[data-open-omni-spotlight]") &&
                fusedWf &&
                fusedWf.hidden &&
                !document.querySelector("#mhh-orca-unified-tree .mhh-eco-consent-bar") &&
                hiddenWhenRightOpen &&
                visibleWhenRightClosed &&
                inSessionSplitViewerWorks
            );

            // 4b-2) 校验：1) worker status === "stopped" / "idle" 绝不误触发卸载（关闭 VS Code 后 Orca 依然独立常驻）；2) 原生更改项目图标 (repos.onChanged) 0ms 实时刷新左栏图标
            window.__TEST_PLUGINS_LIST__ = [{ pluginKey: "local.multi-harness-hub", name: "Multi-Harness Hub", enabled: true, status: "stopped" }];
            for (const fn of window.__TEST_PLUGINS_LISTENERS__) fn();
            await new Promise((r) => setTimeout(r, 35));
            const survivedWorkerStoppedTransition = Boolean(
              document.getElementById("mhh-orca-unified-tree") &&
                document.getElementById("mhh-orca-prism-style")
            );
            window.__TEST_REPOS_LIST__ = [
              {
                id: "repo-custom-icon-1",
                path: "${projDir}",
                displayName: "Code Harness",
                badgeColor: "#5ca3f6",
                repoIcon: { type: "lucide", name: "Sparkles" },
              },
              {
                id: "repo-custom-icon-2",
                path: "${childProjDir}",
                displayName: "Sub Lab",
                badgeColor: "#7c5cff",
                repoIcon: { type: "lucide", name: "Database" },
              },
            ];
            for (const fn of window.__TEST_REPOS_LISTENERS__) fn();
            await waitUntil(() =>
              Boolean(
                document.querySelector(
                  '#mhh-orca-unified-tree .mhh-orca-repo-badge[data-repo-icon-name="Sparkles"] svg'
                ) &&
                  document.querySelector(
                    '#mhh-orca-unified-tree .mhh-orca-repo-badge[data-repo-icon-name="Database"] svg'
                  )
              )
            );
            const promotedSubLabCard = document.querySelector(
              '#mhh-orca-unified-tree .mhh-ut-proj-row[data-project-id="proj-sub-lab"]'
            )?.closest(".mhh-ut-wt-card");
            const liveCustomRepoIconSynced = Boolean(
              survivedWorkerStoppedTransition &&
                document.querySelector(
                  '#mhh-orca-unified-tree .mhh-orca-repo-badge[data-repo-icon-name="Sparkles"][data-repo-badge-color="#5ca3f6"] svg'
                ) &&
                document.querySelector(
                  '#mhh-orca-unified-tree .mhh-orca-repo-badge[data-repo-icon-name="Database"][data-repo-badge-color="#7c5cff"] svg'
                ) &&
                promotedSubLabCard &&
                !promotedSubLabCard.classList.contains("is-nested-project") &&
                !document.querySelector("#mhh-orca-unified-tree .mhh-ut-repo-hdr")
            );
            document.documentElement.classList.remove("light", "dark");
            document.documentElement.style.setProperty("--background", "#f5f8fe");
            await waitUntil(() => document.documentElement.dataset.mhhTheme === "light");
            const manualLightCssVarSynced = document.documentElement.dataset.mhhTheme === "light";

            // 4c) 校验左中两栏 1:1 VS Code Obsidian Prism 光影层无遮挡直通，且会话内实时进度流完整显示全部 N 个步骤（0/4 显示 4 行而非截断为 1 行）
            const leftColStyle = getComputedStyle(document.querySelector("[data-app-left-column]"));
            const shellStyle = getComputedStyle(document.querySelector("[data-sidebar-content-shell]"));
            const tiStyle = getComputedStyle(ti);
            const tiHdrStyle = getComputedStyle(ti.querySelector(".mhh-ti-header"));
            const opticalMistParityOk =
              leftColStyle.backgroundImage.includes("radial-gradient") &&
              tiStyle.backgroundImage.includes("radial-gradient") &&
              shellStyle.backgroundColor === "rgba(0, 0, 0, 0)" &&
              shellStyle.boxShadow === "none" &&
              tiHdrStyle.backgroundImage.includes("linear-gradient");

            const liveHudEl = ti.querySelector(".mhh-ti-live-hud");
            window.__MHH_ORCA_PRISM_API__?.populateLiveExecutionHud(liveHudEl, {
              activityState: "running",
              modelLabel: "Carbon High",
              gitBranch: "main",
              ctxPct: 42,
              tokPerSec: 867,
              checklist: [
                { title: "Step 1", status: "in_progress" },
                { title: "Step 2", status: "pending" },
                { title: "Step 3", status: "pending" },
                { title: "Step 4", status: "pending" },
              ],
            });
            const renderedLiveSteps = [...liveHudEl.querySelectorAll(".mhh-ti-live-step")];
            const fullChecklistStepsRendered =
              !liveHudEl.hidden &&
              liveHudEl.textContent.includes("0/4") &&
              renderedLiveSteps.length === 4 &&
              renderedLiveSteps[0].classList.contains("is-running") &&
              renderedLiveSteps[1].classList.contains("is-pending") &&
              renderedLiveSteps[2].classList.contains("is-pending") &&
              renderedLiveSteps[3].classList.contains("is-pending");

            // 全部 N/N (5/5) 步骤完成后，即使会话 activityState 仍在 running 新鲜窗口内，也必须自动隐藏 HUD 不残留 5/5
            window.__MHH_ORCA_PRISM_API__?.populateLiveExecutionHud(liveHudEl, {
              activityState: "running",
              modelLabel: "Carbon High",
              gitBranch: "main",
              ctxPct: 45,
              tokPerSec: 910,
              checklist: [
                { title: "Step 1", status: "done" },
                { title: "Step 2", status: "done" },
                { title: "Step 3", status: "done" },
                { title: "Step 4", status: "done" },
                { title: "Step 5", status: "done" },
              ],
            });
            const completedChecklistAutoHidden = Boolean(liveHudEl.hidden);

            // 5) 触发 ⌥⌘P 全局速切与 ⌥⌘B 原生透视切换，原生 Bots 完整保留
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, metaKey: true, bubbles: true }));
            const modalRoot = document.getElementById("mhh-orca-top-modal-root");
            await waitUntil(() => Boolean(modalRoot && !modalRoot.hidden && modalRoot.textContent.includes("Code Harness")));
            const topModalOpen = Boolean(modalRoot && !modalRoot.hidden && modalRoot.textContent.includes("Code Harness"));

            const passthroughOn = window.__MHH_ORCA_PRISM_API__?.toggleSidebarPeek() === true;
            const nativeUntouched = Boolean(document.getElementById("native-bots-list"));
            const passthroughOff = window.__MHH_ORCA_PRISM_API__?.toggleSidebarPeek() === false;

            const unifiedTreeMounted = Boolean(unifiedTree && unifiedTree.parentElement === projectsSlot);

            // 5b) 全表面联动回归：
            // (i) 点击「切换侧边栏」「活动」「账户」绝不误关当前对话；
            // (ii) 切换到「任务」卸载原生左下按钮时，1:1 常驻代理按钮（revealCurrent + workspaceBoard）绝不消失，且中栏自动退让、切回「工作区」后自动恢复对话与分屏；
            // (iii) 开关「工作区板」自动退让并在关闭工作区板后恢复对话。
            document.querySelector(".sidebar-toggle")?.click();
            document.querySelector('[data-app-rail-item="activity"]')?.click();
            document.getElementById("native-account-btn")?.click();
            const benignLeftControlsKeepStageOpen = Boolean(!ti.hidden);

            const bottomRailGroup = document.getElementById("bottom-rail-tools");
            const savedReveal = document.getElementById("native-reveal-btn");
            const savedBoard = document.getElementById("native-board-btn");
            const shellContainer = document.querySelector("[data-sidebar-content-shell]");
            // Simulate Orca switching to "tasks": unmounts [data-sidebar-projects-list], nativeReveal & nativeBoard
            document.querySelector('[data-app-rail-item="tasks"]')?.click();
            savedReveal?.remove();
            savedBoard?.remove();
            projectsSlot.remove();
            const detachedDuringActivity = await waitUntil(
              () =>
                !document.getElementById("mhh-orca-unified-tree") &&
                Boolean(bottomRailGroup?.querySelector('[data-mhh-rail-proxy="revealCurrent"]')) &&
                Boolean(bottomRailGroup?.querySelector('[data-mhh-rail-proxy="workspaceBoard"]')) &&
                ti.hidden,
              40
            );
            // Switch back to "workspaces": native buttons & projectsSlot remount, proxies clean up, and conversation + split file auto-restore!
            if (bottomRailGroup && savedReveal && savedBoard) {
              bottomRailGroup.insertBefore(savedBoard, document.getElementById("native-account-btn"));
              bottomRailGroup.insertBefore(savedReveal, savedBoard);
            }
            shellContainer.appendChild(projectsSlot);
            document.querySelector('[data-app-rail-item="workspaces"]')?.click();
            const remountedOnWorkspaces = await waitUntil(
              () =>
                document.getElementById("mhh-orca-unified-tree")?.parentElement === projectsSlot &&
                !bottomRailGroup?.querySelector("[data-mhh-rail-proxy]") &&
                !ti.hidden &&
                Boolean(ti.querySelector(".mhh-ti-split-pane") && !ti.querySelector(".mhh-ti-split-pane").hidden),
              45
            );

            // Toggle Workspace Board open -> inspector yields; toggle Workspace Board closed -> inspector restores!
            savedBoard?.setAttribute("aria-pressed", "true");
            const yieldedDuringBoard = await waitUntil(() => Boolean(ti.hidden), 35);
            savedBoard?.setAttribute("aria-pressed", "false");
            const restoredAfterBoard = await waitUntil(() => Boolean(!ti.hidden), 45);

            const activityRailSwitchYieldsCleanly = Boolean(
              initialStageAutoLoaded &&
                nativeRevealAutoEnabled &&
                benignLeftControlsKeepStageOpen &&
                detachedDuringActivity &&
                remountedOnWorkspaces &&
                yieldedDuringBoard &&
                restoredAfterBoard
            );

            // 5c) 模拟窗口重载（选定另一条独立会话后卸载并重新加载客户端脚本）：重载后必须自动加载上次选中的独立会话，绝不出现左栏高亮、中栏空白初始页！
            const standaloneConvRow = [...document.querySelectorAll("#mhh-orca-unified-tree .mhh-ut-conv-row")].find((r) =>
              r.textContent.includes("Standalone") || r.dataset.sessionKey?.includes("standalone")
            );
            const targetReloadSessKey = standaloneConvRow?.dataset?.sessionKey || "";
            standaloneConvRow?.click();
            await waitUntil(
              () =>
                Boolean(
                  targetReloadSessKey &&
                    !ti.hidden &&
                    document.querySelector("#mhh-orca-unified-tree .mhh-ut-conv-row.is-prism-active")?.dataset?.sessionKey ===
                      targetReloadSessKey
                ),
              40
            );
            window.__MHH_ORCA_PRISM_TEARDOWN__?.();
            const zeroRestartTeardownOk = Boolean(
              !document.getElementById("mhh-orca-prism-style") &&
                !document.getElementById("mhh-orca-unified-tree") &&
                !document.getElementById("mhh-orca-thread-inspector") &&
                !document.getElementById("mhh-orca-fused-workflow") &&
                !document.querySelector("[data-mhh-rail-proxy]") &&
                document.getElementById("unknown-group")?.style.display === ""
            );

            // Re-run bootstrap to simulate full window reload with persisted localStorage selection
            const reloadScript = document.createElement("script");
            reloadScript.textContent = document.getElementById("mhh-bootstrap-src")?.textContent || "";
            document.body.appendChild(reloadScript);
            reloadScript.remove();
            const reloadAutoRestoredExactSession = await waitUntil(() => {
              const rTi = document.getElementById("mhh-orca-thread-inspector");
              const rActive = document.querySelector("#mhh-orca-unified-tree .mhh-ut-conv-row.is-prism-active");
              return Boolean(
                rTi &&
                  !rTi.hidden &&
                  rActive &&
                  rActive.dataset.sessionKey === targetReloadSessKey
              );
            }, 50);
            window.__MHH_ORCA_PRISM_TEARDOWN__?.();

            const flags = {
              unifiedTreeMounted,
              noDuplicateCenterDeck,
              noTopbarPill,
              noVaultModeToggleChip,
              vaultDeckMounted,
              statusBarUntouchedAndFilterRestored,
              roundedModelEffortPopoverWorks,
              unifiedAgentSegBarWorks,
              liveCustomRepoIconSynced,
              manualLightCssVarSynced,
              opticalMistParityOk,
              fullChecklistStepsRendered,
              completedChecklistAutoHidden,
              initialStageAutoLoaded,
              nativeRevealAutoEnabled,
              benignLeftControlsKeepStageOpen,
              detachedDuringActivity,
              remountedOnWorkspaces,
              yieldedDuringBoard,
              restoredAfterBoard,
              activityRailSwitchYieldsCleanly,
              reloadAutoRestoredExactSession,
              zeroRestartTeardownOk,
              hasFusedWorkStrip,
              hasCleanProjectExplorerRow,
              unknownGroupHidden,
              realRowVisible,
              initialSinglePrism,
              hubConvSingle: hubConvOccurrences === 1,
              hasNestedSubLab,
              subProjUsesTopologyIcon,
              singlePrismAfterProjClick,
              projectOpenedLeadConv,
              dropAttachedFolderAndFile,
              inPlaceSendStayedInConversation,
              externalLiveCotSynced,
              singlePrismAfterFileClick,
              topModalOpen,
              passthroughOn,
              nativeUntouched,
              passthroughOff
            };
            const ok = Object.values(flags).every(Boolean);
            document.getElementById("prism-out").textContent = ok
              ? "orca-prism-coupled-ok"
              : "orca-prism-fail:" + JSON.stringify(flags);
          })();
        </script>
      </body></html>`);
    });
    await new Promise((resolve) => hostServer.listen(0, "127.0.0.1", resolve));

    t.after(async () => {
      hostServer.close();
      await prism.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const url = `http://127.0.0.1:${hostServer.address().port}/`;
    const { stdout: dom } = await exec(
      process.env.HUB_TEST_CHROMIUM,
      [
        "--headless",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-first-run",
        "--use-mock-keychain",
        "--password-store=basic",
        "--user-data-dir=" + path.join(tmpDir, "profile"),
        "--virtual-time-budget=12000",
        "--dump-dom",
        url,
      ],
      { encoding: "utf8", timeout: 25000, maxBuffer: 16 * 1024 * 1024 }
    );
    assert.match(dom, /<output id="prism-out">orca-prism-coupled-ok<\/output>/);
  }
);

test("orcaSessionHistory extracts clean User vs Assistant turns, filters GENERIC tool noise, and disambiguates files", () => {
  const {
    buildOrcaConversationOpenPayload,
    isVsCodeAntigravityIdeTranscript,
    mergeNativeAndCompanionTurns,
  } = require("../../orca/host/orcaSessionHistory");
  const { resolveOrcaUserDataDir, readOrcaDevToolsPortInfo } = require("../../orca/host/embeddedPrismHost");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-hist-"));
  try {
    // 1) 跨平台小写 orca 用户数据目录自动发现
    const lowerOrcaDir =
      process.platform === "darwin"
        ? path.join(tmpHome, "Library", "Application Support", "orca")
        : process.platform === "win32"
          ? path.join(tmpHome, "AppData", "Roaming", "orca")
          : path.join(tmpHome, ".config", "orca");
    fs.mkdirSync(lowerOrcaDir, { recursive: true });
    fs.writeFileSync(path.join(lowerOrcaDir, "DevToolsActivePort"), "64184\n/devtools/browser/test-uuid\n", "utf8");
    assert.equal(resolveOrcaUserDataDir(tmpHome, {}), lowerOrcaDir);
    const portInfo = readOrcaDevToolsPortInfo("", tmpHome);
    assert.equal(portInfo?.port, 64184);
    assert.equal(portInfo?.wsPath, "/devtools/browser/test-uuid");

    // 2) 构造真实 Antigravity IDE brain transcript.jsonl（含 USER_INPUT、工具调用、GENERIC stdout、SYSTEM_MESSAGE 与最终回复）
    const brainLogDir = path.join(tmpHome, ".gemini", "antigravity", "brain", "conv-123", ".system_generated", "logs");
    fs.mkdirSync(brainLogDir, { recursive: true });
    const transcriptPath = path.join(brainLogDir, "transcript.jsonl");
    const projRoot = path.join(tmpHome, "project");
    fs.mkdirSync(path.join(projRoot, "src"), { recursive: true });
    fs.mkdirSync(path.join(projRoot, "test"), { recursive: true });
    const fileA = path.join(projRoot, "src", "index.js");
    const fileB = path.join(projRoot, "test", "index.js");
    const fileReadme = path.join(projRoot, "README.md");
    fs.writeFileSync(fileA, "module.exports = 1;\n", "utf8");
    fs.writeFileSync(fileB, "module.exports = 2;\n", "utf8");
    fs.writeFileSync(fileReadme, "# Demo\n", "utf8");

    const rows = [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nConnect historical chats and files in Orca.\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        thinking: "Inspecting workspace structure before linking historical transcripts.",
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls -la" } }],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        exit_code: 0,
        content: "Created At: 2026-12-20T10:00:00Z\ntotal 8\nRAW_TOOL_STDOUT_SHOULD_BE_FILTERED",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "Internal system prompt reminder",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        truncated_fields: ["content", "thinking"],
        thinking: "Verifying clickable file badges\n<truncated 64 bytes>\ndone.",
        content: "Connected both historical conversations\n<truncated 128 bytes>\ntail.",
      },
      {
        step_index: 6,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nNow check live trailing Chain-of-Thought.\n</USER_REQUEST>",
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        thinking: "Streaming live reasoning at the bottom frontier right above composer.",
        tool_calls: [{ name: "read_file", args: { Path: fileReadme } }],
      },
    ];
    fs.writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const fullTranscriptPath = path.join(brainLogDir, "transcript_full.jsonl");
    fs.writeFileSync(
      fullTranscriptPath,
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        thinking: "Verifying clickable file badges and cross-model parity across all tabs.",
        content:
          "Connected both historical conversations with `64/64` parity and clickable [README.md](file://" +
          fileReadme +
          ") tabs.",
      }) + "\n",
      "utf8"
    );

    const session = {
      id: "conv-123",
      harness: "antigravity",
      title: "Cache-To-Cache Direct Semantic Communication",
      meta: "Antigravity · 159 steps",
      filePath: transcriptPath,
      projectPath: projRoot,
      projectName: "AI_Decade_Mastery_Lab",
      files: [fileReadme, fileA, fileB, path.join(projRoot, "src"), path.join(projRoot, "nonexistent.js")],
    };

    assert.equal(isVsCodeAntigravityIdeTranscript(session, transcriptPath, tmpHome), true);
    const payload = buildOrcaConversationOpenPayload(session, {
      projectPath: projRoot,
      workspaceId: "folder:ai-lab",
      baseHome: tmpHome,
    });
    assert.equal(payload.kind, "openConversationInOrca");
    assert.equal(payload.canDirectOrcaChatResume, false);
    assert.equal(payload.turns.length, 4);
    assert.equal(payload.turns[0].role, "user");
    assert.equal(payload.turns[0].body, "Connect historical chats and files in Orca.");
    assert.equal(payload.turns[1].role, "assistant");
    assert.ok(!payload.turns[1].body.includes("<truncated"));
    assert.match(payload.turns[1].body, /`64\/64` parity/);
    assert.equal(payload.turns[1].thoughts.length, 2);
    assert.match(payload.turns[1].thoughts[1], /cross-model parity across all tabs/);
    assert.equal(payload.turns[1].tools[0].name, "run_command");
    assert.equal(payload.turns[2].role, "user");
    assert.equal(payload.turns[2].body, "Now check live trailing Chain-of-Thought.");
    assert.equal(payload.turns[3].role, "assistant");
    assert.equal(payload.turns[3].isThinkingOnly, true);
    assert.equal(payload.turns[3].body, "");
    assert.match(payload.turns[3].thoughts[0], /bottom frontier right above composer/);
    assert.equal(payload.turns[3].tools[0].detail, "README.md");
    assert.equal(payload.turns[3].tools[0].filePath, fileReadme);
    assert.ok(!payload.turns.some((t) => t.body.includes("RAW_TOOL_STDOUT_SHOULD_BE_FILTERED")));
    assert.deepEqual(
      payload.files.map((f) => f.name),
      ["README.md", "src/index.js", "test/index.js"]
    );
    assert.deepEqual(
      payload.files.map((f) => f.badge),
      ["MD", "JS", "JS"]
    );

    // 2) 时间戳因果归并：旧的 Orca 伴随消息绝不能钉死在今日更新的原生消息与实时思维链之后，新的伴随消息则保持在最底部
    const interleaved = mergeNativeAndCompanionTurns(
      [
        { role: "user", body: "Morning prompt", timestamp: "2026-12-21T07:40:00Z" },
        {
          role: "assistant",
          body: "Morning answer",
          thoughts: ["Checked files"],
          timestamp: "2026-12-21T07:41:00Z",
        },
        { role: "user", body: "Why out of sync?", timestamp: "2026-12-21T07:58:00Z" },
        {
          role: "assistant",
          body: "",
          thoughts: ["Live frontier reasoning"],
          isThinkingOnly: true,
          timestamp: "2026-12-21T07:58:05Z",
        },
      ],
      [
        { role: "user", body: "Yesterday companion 1", timestamp: "2026-12-20T22:24:30Z" },
        { role: "assistant", body: "Yesterday companion reply", timestamp: "2026-12-20T22:25:13Z" },
        { role: "user", body: "New companion follow-up", timestamp: "2026-12-21T08:05:00Z" },
      ],
      80
    );
    assert.deepEqual(
      interleaved.map((t) => t.body || (t.isThinkingOnly ? "[LIVE_COT]" : "")),
      [
        "Yesterday companion 1",
        "Yesterday companion reply",
        "Morning prompt",
        "Morning answer",
        "Why out of sync?",
        "[LIVE_COT]",
        "New companion follow-up",
      ]
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("continuityMergerEngine audits 7-dimension Department Mergers, skill/AGENTS.md alignment, provenance receipts, and 4D continuation briefs", () => {
  const {
    inspectProjectGovernance,
    planContinuityMerger,
    executeContinuityMerger,
    readMergerLedger,
    buildFourDimContinuationBrief,
  } = require("../../src/core/continuityMergerEngine");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-mna-"));
  try {
    const deptA = path.join(tmpHome, "dept-alpha");
    const deptB = path.join(tmpHome, "dept-beta");
    fs.mkdirSync(path.join(deptA, ".agents", "skills", "deploy-check"), { recursive: true });
    fs.mkdirSync(path.join(deptB, ".agents", "skills", "deploy-check"), { recursive: true });
    fs.mkdirSync(path.join(deptB, ".agents", "skills", "perf-trace"), { recursive: true });

    fs.writeFileSync(path.join(deptA, "AGENTS.md"), "# Alpha Rules\nRun npm test.\n", "utf8");
    fs.writeFileSync(path.join(deptA, "README.md"), "# Alpha Dept\n", "utf8");
    fs.writeFileSync(path.join(deptA, ".agents", "skills", "deploy-check", "SKILL.md"), "Alpha deploy skill v1\n", "utf8");

    fs.writeFileSync(path.join(deptB, "AGENTS.md"), "# Beta Rules\nUse strict gates.\n", "utf8");
    fs.writeFileSync(path.join(deptB, "CLAUDE.md"), "Import @AGENTS.md for shared conventions.\n", "utf8");
    fs.writeFileSync(path.join(deptB, "README.md"), "# Beta Dept\n", "utf8");
    fs.writeFileSync(path.join(deptB, ".agents", "skills", "deploy-check", "SKILL.md"), "Beta deploy skill v2\n", "utf8");
    fs.writeFileSync(path.join(deptB, ".agents", "skills", "perf-trace", "SKILL.md"), "Perf trace skill\n", "utf8");

    // 1) Governance inspection detects @AGENTS.md bridge and installed skills
    const govB = inspectProjectGovernance({ projectPath: deptB, projectName: "Dept Beta", baseHome: tmpHome });
    assert.equal(govB.instructionAlignment, "bridged");
    assert.equal(govB.skills.length, 2);

    // 2) Project-into-Project Department Merger dry-run flags disk collisions & skill divergence without touching disk
    const sessions = [
      {
        id: "sess-a1",
        harness: "antigravity",
        title: "Alpha Architecture Design",
        summary: "Decided on immutable provenance ledger.",
        projectPath: deptA,
        projectName: "Dept Alpha",
        belongsToRealProject: true,
        files: [{ name: "README.md", path: path.join(deptA, "README.md"), relativePath: "README.md", badge: "MD" }],
      },
      {
        id: "sess-b1",
        harness: "codex",
        title: "Beta Release Audit",
        summary: "Verified zero-duplication right sidebar.",
        projectPath: deptB,
        projectName: "Dept Beta",
        belongsToRealProject: true,
        files: [{ name: "AGENTS.md", path: path.join(deptB, "AGENTS.md"), relativePath: "AGENTS.md", badge: "MD" }],
      },
    ];

    const projPlan = planContinuityMerger({
      mode: "project_into_project",
      sourceProjectPath: deptA,
      sourceProjectName: "Dept Alpha",
      targetProjectPath: deptB,
      targetProjectName: "Dept Beta",
      hubData: { projects: [], sessions },
      baseHome: tmpHome,
    });
    assert.equal(projPlan.ok, true);
    assert.ok(projPlan.collisions.some((c) => c.relPath === "README.md"));
    assert.ok(projPlan.advisories.some((a) => a.includes("deploy-check")));
    assert.equal(fs.readFileSync(path.join(deptB, "README.md"), "utf8"), "# Beta Dept\n");

    // 3) Session-into-Session cross-model merger writes immutable provenance receipt & merged memory
    const sessExec = executeContinuityMerger({
      mode: "session_into_session",
      strategy: "memory_and_lineage_only",
      sourceSessionKey: "antigravity:sess-a1",
      targetSessionKey: "codex:sess-b1",
      hubData: { projects: [], sessions },
      baseHome: tmpHome,
    });
    assert.equal(sessExec.ok, true);
    const ledger = readMergerLedger(tmpHome, deptB);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].sourceSessionKey, "antigravity:sess-a1");
    assert.equal(ledger[0].targetSessionKey, "codex:sess-b1");

    // 4) 4D Continuation Brief carries instruction SHA-256 pointers, skills, provenance memory, and deliverables
    const brief = buildFourDimContinuationBrief({
      session: sessions[1],
      targetHarness: "claude",
      followUpText: "Proceed with final verification.",
      baseHome: tmpHome,
    });
    assert.match(brief, /AGENTS\.md/);
    assert.match(brief, /deploy-check/);
    assert.match(brief, /Proceed with final verification/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("importDroppedPathsIntoProject copies dropped files and directories without overwriting existing user bytes", async () => {
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-drop-import-"));
  try {
    const baseHome = path.join(tmpDir, "home");
    const targetProj = path.join(tmpDir, "target-proj");
    const externalDir = path.join(tmpDir, "ext-assets");
    fs.mkdirSync(targetProj, { recursive: true });
    fs.mkdirSync(path.join(externalDir, "diagrams"), { recursive: true });

    fs.writeFileSync(path.join(targetProj, "README.md"), "# Original Target Readme\n", "utf8");
    const droppedReadme = path.join(tmpDir, "README.md");
    fs.writeFileSync(droppedReadme, "# Dropped External Readme\n", "utf8");
    fs.writeFileSync(path.join(externalDir, "diagrams", "arch.svg"), "<svg/>\n", "utf8");

    const controller = createOrcaHubController({
      orca: { host: { call: async () => ({ ok: true }) }, events: { emit: () => {} } },
      baseHome,
      allowOrcaCli: false,
      registry: {
        getCatalog: () => [],
        getLabel: (h) => h,
        invalidateAll: () => {},
        loadAll: () => ({ projects: [], sessions: [], standaloneSessions: [], counts: {} }),
        get: () => ({ resolveCliBinary: () => "" }),
      },
      news: {
        getCachedEdition: () => ({ items: [] }),
        isFresh: () => true,
        getEdition: async () => ({ items: [] }),
      },
    });

    try {
      const res = await controller.handleSidebarMessage({
        type: "importDroppedPathsIntoProject",
        targetDir: targetProj,
        sourcePaths: [droppedReadme, externalDir, tmpDir],
      });

      assert.match(String(res.toast || ""), /Imported 2 item\(s\)/);
      assert.equal(fs.readFileSync(path.join(targetProj, "README.md"), "utf8"), "# Original Target Readme\n");
      assert.equal(fs.readFileSync(path.join(targetProj, "README-imported.md"), "utf8"), "# Dropped External Readme\n");
      assert.equal(fs.readFileSync(path.join(targetProj, "ext-assets", "diagrams", "arch.svg"), "utf8"), "<svg/>\n");
    } finally {
      controller.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ecosystemDiskAligner enforces explicit user consent before disk discovery and unifies canonical project hierarchy", () => {
  const {
    readEcosystemConsent,
    writeEcosystemConsent,
    readEcosystemIndex,
    runConsentedEcosystemAlignment,
  } = require("../../src/core/ecosystemDiskAligner");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-eco-align-"));
  try {
    const parentWs = path.join(tmpHome, "Projects", "parent-suite");
    const childWs = path.join(parentWs, "nested-agent-lab");
    fs.mkdirSync(path.join(childWs, ".agents", "skills", "audit"), { recursive: true });
    fs.writeFileSync(path.join(parentWs, "AGENTS.md"), "# Parent Rules\n", "utf8");
    fs.writeFileSync(path.join(childWs, "CLAUDE.md"), "See @AGENTS.md\n", "utf8");
    fs.writeFileSync(path.join(childWs, ".agents", "skills", "audit", "SKILL.md"), "# Audit\n", "utf8");
    fs.writeFileSync(path.join(childWs, ".git"), "gitdir: /tmp/fake-worktree\n", "utf8");

    // 1) 未授权前必须严格拦截，不扫描用户磁盘目录
    assert.equal(readEcosystemConsent(tmpHome).status, "pending");
    const blocked = runConsentedEcosystemAlignment({ baseHome: tmpHome });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.requiresConsent, true);
    assert.equal(readEcosystemIndex(tmpHome), null);

    // 2) 用户显式授权后，有界发现父子嵌套工作区、Git Worktree、治理文件与技能并对齐到 Orca
    writeEcosystemConsent(tmpHome, { status: "granted" });
    let syncedToOrca = [];
    const aligned = runConsentedEcosystemAlignment({
      baseHome: tmpHome,
      syncOrcaProjectsFn: ({ projects }) => {
        syncedToOrca = projects;
        return { workspaces: projects.map((p, i) => ({ workspaceId: `ws-${i}`, path: p.path })) };
      },
    });
    assert.equal(aligned.ok, true);
    assert.equal(aligned.manifest.summary.projectsAligned, 2);
    assert.equal(aligned.manifest.summary.nestedSubprojects, 1);
    assert.equal(aligned.manifest.summary.gitWorktrees, 1);
    assert.equal(aligned.manifest.summary.skillsDiscovered, 1);
    assert.equal(syncedToOrca.length, 2);
    const childEntry = aligned.manifest.projects.find((p) => p.folderBase === "nested-agent-lab");
    const parentEntry = aligned.manifest.projects.find((p) => p.folderBase === "parent-suite");
    assert.ok(childEntry && parentEntry);
    assert.equal(childEntry.parentPath, parentEntry.path);

    // 3) Linked Git worktree (.git file pointing to mainRepo/.git/worktrees/<wt>) groups under the main repo family
    const { resolveGitRepoFamily } = require("../../src/core/ecosystemDiskAligner");
    const mainRepo = path.join(tmpHome, "Repos", "multi-harness-hub");
    const wtDir = path.join(tmpHome, "Worktrees", "feat-per-workspace-env");
    fs.mkdirSync(path.join(mainRepo, ".git", "worktrees", "feat-wt"), { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "worktrees", "feat-wt")}\n`,
      "utf8"
    );
    const mainFam = resolveGitRepoFamily(mainRepo);
    const wtFam = resolveGitRepoFamily(wtDir);
    assert.equal(mainFam.isGitRepo, true);
    assert.equal(mainFam.isGitWorktree, false);
    assert.equal(wtFam.isGitWorktree, true);
    assert.equal(wtFam.repoFamilyRoot, mainFam.repoFamilyRoot);
    assert.equal(wtFam.repoFamilyName, "multi-harness-hub");

    // 4) Unified model & thinking-effort catalog defaults Codex to GPT-6.3 Astra (xhigh) and builds cross-vendor continuation directives
    const {
      resolveVendorModelEntry,
      normalizeThinkingEffort,
      buildModelEffortContinuationDirective,
    } = require("../../src/core/modelEffortCatalog");
    assert.equal(resolveVendorModelEntry("codex").id, "gpt-6.3-astra");
    assert.equal(normalizeThinkingEffort("", "codex"), "xhigh");
    const dir = buildModelEffortContinuationDirective({
      sourceVendor: "antigravity",
      targetVendor: "codex",
      modelId: "gpt-6.3-astra",
      thinkingEffort: "xhigh",
    });
    assert.equal(dir.crossVendor, true);
    assert.match(dir.directiveLine, /GPT-6\.3 Astra/);
    assert.match(dir.directiveLine, /In-Session Continuation from Antigravity/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("universalDocumentDiff extracts structured diffs across PPTX, SQLite, ZIP/VSIX archives, CSV, JSON, and WAV audio without binary garbage", () => {
  const {
    extractDocumentSectionsFromBuffer,
    buildUniversalFileDiff,
  } = require("../../src/core/universalDocumentDiff");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-univ-diff-"));
  try {
    // 1) Minimal uncompressed ZIP / PPTX slide parser + generic VSIX/ZIP manifest parser
    const buildStoredZip = (entries) => {
      const locals = [];
      const centrals = [];
      let offset = 0;
      for (const [nameStr, contentStr] of entries) {
        const nameBuf = Buffer.from(nameStr, "utf8");
        const dataBuf = Buffer.isBuffer(contentStr) ? contentStr : Buffer.from(contentStr, "utf8");
        const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 8); // store method 0
        local.writeUInt32LE(0x12345678, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);
        dataBuf.copy(local, 30 + nameBuf.length);
        locals.push(local);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 10);
        central.writeUInt32LE(0x12345678, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centrals.push(central);
        offset += local.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, eocd]);
    };

    const pptxBuf = buildStoredZip([
      ["ppt/slides/slide1.xml", "<p:sld><a:p><a:t>Q4 Product Architecture</a:t></a:p><a:p><a:t>Zero-Restart Theme Switch</a:t></a:p></p:sld>"],
      ["ppt/notesSlides/notesSlide1.xml", "<p:notes><a:p><a:t>Emphasize sub-15ms split view latency</a:t></a:p></p:notes>"],
    ]);
    const pptxSecs = extractDocumentSectionsFromBuffer(pptxBuf, "/deck/roadmap.pptx");
    assert.equal(pptxSecs.length, 1);
    assert.match(pptxSecs[0].title, /Slide 1 · Q4 Product Architecture/);
    assert.ok(pptxSecs[0].lines.some((l) => l.includes("Zero-Restart Theme Switch")));
    assert.ok(pptxSecs[0].lines.some((l) => l.includes("Emphasize sub-15ms")));

    const vsixBuf = buildStoredZip([
      ["package.json", JSON.stringify({ name: "multi-harness-hub", version: "2.5.1" })],
      ["extension/main.js", "module.exports = {};"],
    ]);
    const zipSecs = extractDocumentSectionsFromBuffer(vsixBuf, "/pkg/bundle.vsix");
    assert.ok(zipSecs.length >= 2);
    assert.ok(zipSecs[0].lines.some((l) => l.includes("extension/main.js")));

    // 2) SQLite database table, row count, and sample row extraction
    const { DatabaseSync } = require("node:sqlite");
    const dbPath = path.join(tmpDir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE metrics (id TEXT PRIMARY KEY, value INTEGER); INSERT INTO metrics VALUES ('latency_ms', 12);");
    db.close();
    const dbDiff = buildUniversalFileDiff({ filePath: dbPath });
    assert.equal(dbDiff.ok, true);
    assert.ok(dbDiff.sections.some((s) => s.title.includes("metrics (1 rows)")));

    // 3) WAV PCM binary audio header metadata (zero NUL/replacement garbage)
    const wavBuf = Buffer.alloc(64);
    wavBuf.write("RIFF", 0, "ascii");
    wavBuf.writeUInt32LE(56, 4);
    wavBuf.write("WAVEfmt ", 8, "ascii");
    wavBuf.writeUInt32LE(16, 16);
    wavBuf.writeUInt16LE(1, 20);
    wavBuf.writeUInt16LE(2, 22); // 2 channels
    wavBuf.writeUInt32LE(48000, 24); // 48000 Hz
    wavBuf.writeUInt32LE(192000, 28);
    wavBuf.writeUInt16LE(4, 32);
    wavBuf.writeUInt16LE(16, 34); // 16-bit
    const wavPath = path.join(tmpDir, "sample.wav");
    fs.writeFileSync(wavPath, wavBuf);
    const wavDiff = buildUniversalFileDiff({ filePath: wavPath });
    assert.equal(wavDiff.ok, true);
    assert.match(wavDiff.rawDiffText, /WAV PCM Audio/);
    assert.match(wavDiff.rawDiffText, /48000 Hz · 2 ch · 16-bit/);

    // 4) CSV header-aligned row extraction & minified JSON auto-prettification
    const csvSecs = extractDocumentSectionsFromBuffer(Buffer.from("Model,Score\nAstra 6.3,99\n", "utf8"), "/data/bench.csv");
    assert.ok(csvSecs[0].lines.some((l) => l.includes("Model: Astra 6.3 | Score: 99")));
    const jsonSecs = extractDocumentSectionsFromBuffer(Buffer.from('{"alpha":1,"beta":2}', "utf8"), "/cfg/app.json");
    assert.ok(jsonSecs[0].lines.length >= 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Orca global session/file deletion moves items to isolated System Trash, resumes 0-processed receipts, and auto-hides 5/5 completed steps", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { startEmbeddedOrcaPrism } = require("../../orca/host/embeddedPrismHost");
  const { trashSessionFiles, hasPendingSessionDeletion } = require("../../src/core/sessionTrash");
  const { mergeSessionGroups, readSessionGroups } = require("../../src/core/sessionGroups");
  const { assignSessionToProject, readProjectTopology } = require("../../src/core/projectMemory");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-del-autohide-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(projDir, { recursive: true });
  const throwawayFile = path.join(projDir, "obsolete.txt");
  fs.writeFileSync(throwawayFile, "delete me safely to trash\n", "utf8");

  // 1) Antigravity session + pre-existing 0-processed pending deletion receipt (exact Screenshot 2 & 3 repro)
  const agyId = "3d1b83b9-f725-41b2-947e-0072da50e754";
  const agyRoot = path.join(baseHome, ".gemini", "antigravity");
  const agyCliRoot = path.join(baseHome, ".gemini", "antigravity-cli");
  fs.mkdirSync(path.join(agyRoot), { recursive: true });
  fs.mkdirSync(path.join(agyCliRoot, "brain", agyId, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(agyCliRoot, "conversations"), { recursive: true });
  const agyTranscript = path.join(agyCliRoot, "brain", agyId, ".system_generated", "logs", "transcript.jsonl");
  const agyConvDb = path.join(agyCliRoot, "conversations", `${agyId}.db`);
  fs.writeFileSync(
    agyTranscript,
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: new Date().toISOString(),
      content: "<USER_REQUEST>\nResume CLI Conversation From Transcript\n</USER_REQUEST>",
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(agyConvDb, "sqlite-placeholder", "utf8");
  const agySumDb = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
  agySumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      project_id TEXT,
      step_count INTEGER,
      status TEXT,
      not_fully_idle INTEGER,
      nesting_depth INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0
    );
  `);
  agySumDb
    .prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, project_id, step_count, status, not_fully_idle) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      agyId,
      "Resume CLI Conversation From Transcript",
      "Resume CLI",
      new Date().toISOString(),
      "[]",
      "outside-of-project",
      4,
      "IDLE",
      0
    );
  agySumDb.close();

  // Simulate the exact prior failed click (`removePathWithTrash(null, ...)` -> 0 file(s) processed receipt)
  const failedAttempt = await trashSessionFiles(null, agyRoot, agyId, [path.join(agyCliRoot, "brain", agyId), agyConvDb], () => ({
    ok: true,
  }));
  assert.equal(failedAttempt.ok, false);
  assert.match(failedAttempt.error, /0 file\(s\) processed.*System Trash is unavailable/);
  assert.equal(hasPendingSessionDeletion(agyRoot, agyId), true);

  // 2) Active Antigravity session with 5/5 completed steps while SQLite still reports not_fully_idle=1
  const agyRunningId = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const agyRunLogDir = path.join(agyRoot, "brain", agyRunningId, ".system_generated", "logs");
  fs.mkdirSync(agyRunLogDir, { recursive: true });
  const agyRunLog = path.join(agyRunLogDir, "transcript.jsonl");
  const writeChecklistLog = (statuses) => {
    const steps = statuses.map((st, idx) => ({ title: `Step ${idx + 1}`, status: st }));
    const lines = [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date().toISOString(),
        content: "<USER_REQUEST>\nBuild universal diff\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date().toISOString(),
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(steps) } }],
      },
    ];
    fs.writeFileSync(agyRunLog, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  };
  writeChecklistLog(["done", "done", "in_progress", "pending", "pending"]);
  const agySumDb2 = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
  agySumDb2
    .prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, project_id, step_count, status, not_fully_idle) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      agyRunningId,
      "Active 5-Step Session",
      "Build universal diff",
      new Date().toISOString(),
      JSON.stringify([`file://${projDir}`]),
      "",
      8,
      "RUNNING",
      1
    );
  agySumDb2.close();

  // 3) Codex session fixture
  const codexId = "019b1234-5678-7abc-8def-112233445566";
  const codexRoot = path.join(baseHome, ".codex");
  const codexSessDir = path.join(codexRoot, "sessions", "2026", "12", "20");
  fs.mkdirSync(codexSessDir, { recursive: true });
  const codexRollout = path.join(codexSessDir, `rollout-2026-12-20T12-00-00-${codexId}.jsonl`);
  fs.writeFileSync(codexRollout, JSON.stringify({ type: "session_meta", payload: { id: codexId, cwd: projDir } }) + "\n", "utf8");
  const codexDb = new DatabaseSync(path.join(codexRoot, "state_5.sqlite"));
  codexDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      source TEXT,
      model_provider TEXT,
      cwd TEXT,
      title TEXT,
      sandbox_policy TEXT,
      approval_mode TEXT,
      tokens_used INTEGER DEFAULT 0,
      has_user_event INTEGER DEFAULT 1,
      archived INTEGER DEFAULT 0
    );
  `);
  codexDb
    .prepare("INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title) VALUES (?, ?, ?, ?, ?, ?)")
    .run(codexId, codexRollout, 1797790000, 1797795000, projDir, "Codex Cleanup Target");
  codexDb.close();

  // 4) Claude session fixture
  const claudeId = "cccccccc-4444-4555-8666-dddddddddddd";
  const claudeProjDir = path.join(baseHome, ".claude", "projects", "-workspace");
  fs.mkdirSync(claudeProjDir, { recursive: true });
  const claudeFile = path.join(claudeProjDir, `${claudeId}.jsonl`);
  fs.writeFileSync(
    claudeFile,
    JSON.stringify({ type: "user", sessionId: claudeId, cwd: projDir, timestamp: new Date().toISOString(), message: { role: "user", content: "Claude cleanup target" } }) + "\n",
    "utf8"
  );

  // Attach group + manual project override to verify full reference cleanup on delete
  mergeSessionGroups(`antigravity:${agyId}`, [`claude:${claudeId}`], baseHome);
  assignSessionToProject({ harness: "antigravity", sessionId: agyId, projectPath: projDir, baseHome });
  assignSessionToProject({ harness: "antigravity", sessionId: agyRunningId, projectPath: projDir, baseHome });

  assert.notEqual(baseHome, os.homedir());
  const mockOrca = {
    invoke: async (method) => {
      if (method === "workspace.list") return { workspaces: [{ workspaceId: "ws-1", path: projDir, label: "workspace" }] };
      if (method === "terminal.list") return { terminals: [] };
      return {};
    },
    events: { on: () => () => {} },
  };
  const controller = createOrcaHubController(mockOrca, {
    baseHome,
    allowOrcaCli: false,
  });
  const prism = await startEmbeddedOrcaPrism({
    controller,
    pluginDir: PLUGIN_DIR,
    baseHome,
    autoAttach: false,
    autoPromptBareOrca: false,
    writePidRecord: false,
  });

  t.after(async () => {
    await prism.close();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const fetchMeta = async () => {
    const res = await fetch(`${prism.gatewayOrigin}/meta?token=${encodeURIComponent(prism.token)}`);
    assert.equal(res.status, 200);
    return res.json();
  };

  // Check in-progress 2/5 step strip is visible
  const metaBefore = await fetchMeta();
  const allBefore = [
    ...metaBefore.projects.flatMap((p) => p.sessions || []),
    ...(metaBefore.standaloneSessions || []),
  ];
  const runningBefore = allBefore.find((s) => s.id === agyRunningId);
  assert.ok(runningBefore, "Active 5-step session should appear in /meta");
  assert.equal(runningBefore.allStepsCompleted, false);
  assert.match(runningBefore.phaseSummary, /^2\/5 · Step 3$/);

  // Transition all 5 steps to done -> phaseSummary must clear and allStepsCompleted must be true
  writeChecklistLog(["done", "done", "done", "done", "done"]);
  controller.invalidateAllCaches();
  const metaAfterDone = await fetchMeta();
  const runningAfterDone = [
    ...metaAfterDone.projects.flatMap((p) => p.sessions || []),
    ...(metaAfterDone.standaloneSessions || []),
  ].find((s) => s.id === agyRunningId);
  assert.ok(runningAfterDone);
  assert.equal(runningAfterDone.allStepsCompleted, true);
  assert.equal(runningAfterDone.phaseSummary, "");

  // Confirm deleteSession modal localization + confirmDeleteSession across all 3 harnesses
  const promptModal = await controller.handleSidebarMessage({
    type: "deleteSession",
    harness: "antigravity",
    sessionId: agyId,
    title: "Resume CLI Conversation From Transcript",
    lang: "zh",
  });
  assert.equal(promptModal.modal?.kind, "confirmWorkflowAction");
  assert.match(promptModal.modal?.title || "", /删除对话记录/);

  const delAgy = await controller.handleSidebarMessage(promptModal.modal.payload);
  assert.equal(delAgy.domAction?.kind, "sessionDeletedInOrca");
  assert.equal(hasPendingSessionDeletion(agyRoot, agyId), false);
  assert.equal(fs.existsSync(agyConvDb), false);
  assert.equal(readSessionGroups(baseHome).length, 0, "Deleted session must be ungrouped");
  assert.equal(
    Boolean(readProjectTopology(baseHome).sessionOverrides[`antigravity:${agyId}`]),
    false,
    "Deleted session manual project override must be cleared"
  );

  const delCodex = await controller.handleSidebarMessage({
    type: "confirmDeleteSession",
    harness: "codex",
    sessionId: codexId,
    title: "Codex Cleanup Target",
    filePath: codexRollout,
    lang: "zh",
  });
  assert.equal(delCodex.domAction?.kind, "sessionDeletedInOrca");
  assert.equal(fs.existsSync(codexRollout), false);

  const delClaude = await controller.handleSidebarMessage({
    type: "confirmDeleteSession",
    harness: "claude",
    sessionId: claudeId,
    title: "Claude Cleanup Target",
    filePath: claudeFile,
    lang: "zh",
  });
  assert.equal(delClaude.domAction?.kind, "sessionDeletedInOrca");
  assert.equal(fs.existsSync(claudeFile), false);

  // Verify deleteFsEntry moves workspace file into isolated <baseHome>/.Trash
  await controller.handleSidebarMessage({
    type: "deleteFsEntry",
    targetPath: throwawayFile,
    confirmed: true,
    lang: "zh",
  });
  assert.equal(fs.existsSync(throwawayFile), false);
  const isolatedTrashEntries = fs.readdirSync(path.join(baseHome, ".Trash"));
  assert.ok(isolatedTrashEntries.length >= 4, "Deleted conversations and files must reside in isolated Trash");
});

test("3-vendor Thinking Effort & Fast Mode apply real CLI flags, Orca string-valued launchChoices, and native disk configs", async (t) => {
  const { createOrcaHubController, buildCliResumeCommand } = require("../../orca/host/workerCore");
  const { resolveVendorRuntimeExecutionSpec } = require("../../src/core/modelEffortCatalog");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-effort-fast-"));
  const baseHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(baseHome, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(baseHome, ".codex"), { recursive: true });

  // Seed realistic ~/.claude/settings.json (with hooks) and ~/.codex/config.toml (with custom model & plugin tables)
  const claudeSettingsFile = path.join(baseHome, ".claude", "settings.json");
  fs.writeFileSync(
    claudeSettingsFile,
    JSON.stringify(
      {
        alwaysThinkingEnabled: true,
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep-hook" }] }] },
      },
      null,
      2
    ),
    "utf8"
  );
  const codexTomlFile = path.join(baseHome, ".codex", "config.toml");
  fs.writeFileSync(
    codexTomlFile,
    [
      'approval_policy = "on-request"',
      'service_tier = "priority"',
      'model = "gpt-6-luna"',
      'model_reasoning_effort = "medium"',
      "",
      '[plugins."browser@openai-bundled"]',
      "enabled = true",
      "",
    ].join("\n"),
    "utf8"
  );

  const controller = createOrcaHubController(
    {
      invoke: async () => ({}),
      events: { on: () => () => {} },
    },
    { baseHome, allowOrcaCli: false }
  );

  t.after(() => {
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) Antigravity: Gemini Carbon clamps unsupported xhigh -> high (`gemini-4-carbon-high`), while Neon supports `gemini-4-neon-xhigh`
  const carbonClamped = resolveVendorRuntimeExecutionSpec({
    vendor: "antigravity",
    modelId: "gemini-carbon",
    thinkingEffort: "xhigh",
    fastMode: false,
  });
  assert.equal(carbonClamped.thinkingEffort, "high");
  assert.equal(carbonClamped.cliModelId, "gemini-4-carbon-high");
  assert.deepEqual(carbonClamped.orcaLaunchChoice, {
    model: "gemini-4-carbon-high",
    options: { effort: "high" },
  });

  const neonXhigh = resolveVendorRuntimeExecutionSpec({
    vendor: "antigravity",
    modelId: "gemini-neon",
    thinkingEffort: "xhigh",
    fastMode: false,
  });
  assert.equal(neonXhigh.cliModelId, "gemini-4-neon-xhigh");
  assert.equal(neonXhigh.thinkingEffort, "xhigh");

  // Enabling Fast Mode on Antigravity Gemini Carbon keeps High effort active simultaneously (`--model gemini-4-carbon-high --effort high --mode auto`)
  const agyFastRes = await controller.handleSidebarMessage({
    type: "applyVendorRuntimeConfig",
    vendor: "antigravity",
    modelId: "gemini-carbon",
    thinkingEffort: "high",
    fastMode: true,
    changedField: "fastMode",
  });
  const agyFastApplied = agyFastRes.messages.find((m) => m.type === "runtimeModelEffortApplied");
  assert.equal(agyFastApplied.spec.fastMode, true);
  assert.equal(agyFastApplied.spec.thinkingEffort, "high");
  assert.equal(agyFastApplied.spec.cliModelId, "gemini-4-carbon-high");
  assert.deepEqual(agyFastApplied.spec.orcaLaunchChoice, {
    model: "gemini-4-carbon-high",
    options: { effort: "high", fastMode: "true" },
  });
  assert.equal(
    buildCliResumeCommand({ harness: "antigravity", sessionId: "conv-1", baseHome }),
    "agy --app_data_dir=antigravity --resume conv-1 --model gemini-4-carbon-high --effort high --mode auto"
  );

  // Switching effort between medium and high while Fast Mode is ON preserves Fast Mode independently
  const agyEffortRes = await controller.handleSidebarMessage({
    type: "applyVendorRuntimeConfig",
    vendor: "antigravity",
    modelId: "gemini-carbon",
    thinkingEffort: "medium",
    fastMode: true,
    changedField: "effort",
  });
  const agyEffortApplied = agyEffortRes.messages.find((m) => m.type === "runtimeModelEffortApplied");
  assert.equal(agyEffortApplied.spec.fastMode, true);
  assert.equal(agyEffortApplied.spec.thinkingEffort, "medium");
  assert.equal(agyEffortApplied.spec.cliModelId, "gemini-4-carbon-medium");

  // 2) Claude: Opus 4.6 writes real `effortLevel` & `fastMode` into ~/.claude/settings.json while preserving hooks, and emits strict string `fastMode: "true"` for Orca
  const claudeRes = await controller.handleSidebarMessage({
    type: "applyVendorRuntimeConfig",
    vendor: "claude",
    modelId: "claude-opus-4-6",
    thinkingEffort: "xhigh",
    fastMode: true,
    changedField: "fastMode",
  });
  const claudeApplied = claudeRes.messages.find((m) => m.type === "runtimeModelEffortApplied");
  assert.equal(claudeApplied.spec.orcaLaunchChoice.options.effort, "xhigh");
  assert.equal(claudeApplied.spec.orcaLaunchChoice.options.fastMode, "true");
  const savedClaudeJson = JSON.parse(fs.readFileSync(claudeSettingsFile, "utf8"));
  assert.equal(savedClaudeJson.effortLevel, "xhigh");
  assert.equal(savedClaudeJson.fastMode, true);
  assert.equal(savedClaudeJson.hooks.SessionStart[0].hooks[0].command, "echo keep-hook");
  assert.equal(
    buildCliResumeCommand({ harness: "claude", sessionId: "cld-1", baseHome }),
    `claude --resume cld-1 --model claude-opus-4-6 --effort xhigh --settings '{"fastMode":true}'`
  );

  // 3) Codex: Changing effort + fastMode updates ~/.codex/config.toml without clobbering custom `model = "gpt-6-luna"`; changing model updates `model`
  await controller.handleSidebarMessage({
    type: "applyVendorRuntimeConfig",
    vendor: "codex",
    modelId: "gpt-6.3-astra",
    thinkingEffort: "xhigh",
    fastMode: true,
    changedField: "fastMode",
  });
  const tomlAfterEffort = fs.readFileSync(codexTomlFile, "utf8");
  assert.match(tomlAfterEffort, /model_reasoning_effort = "xhigh"/);
  assert.match(tomlAfterEffort, /service_tier = "fast"/);
  assert.match(tomlAfterEffort, /model = "gpt-6-luna"/, "Must preserve custom user model when only effort/fastMode changed");
  assert.match(tomlAfterEffort, /\[plugins\."browser@openai-bundled"\]/);
  assert.equal(
    buildCliResumeCommand({ harness: "codex", sessionId: "cdx-1", baseHome }),
    `codex resume cdx-1 -m gpt-6.3-astra -c model_reasoning_effort="xhigh" -c service_tier="fast"`
  );

  await controller.handleSidebarMessage({
    type: "applyVendorRuntimeConfig",
    vendor: "codex",
    modelId: "gpt-6.3-astra",
    thinkingEffort: "high",
    fastMode: false,
    changedField: "model",
  });
  const tomlAfterModel = fs.readFileSync(codexTomlFile, "utf8");
  assert.match(tomlAfterModel, /model = "gpt-6\.3-astra"/);
  assert.match(tomlAfterModel, /model_reasoning_effort = "high"/);
  assert.match(tomlAfterModel, /service_tier = "priority"/);
});

test("In-place sendInspectorTurn streams NDJSON thoughts, tools & reply via orca.inspectorStream and persists companion turns across re-opens", async (t) => {
  const { EventEmitter } = require("node:events");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { buildOrcaConversationOpenPayload } = require("../../orca/host/orcaSessionHistory");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-inplace-stream-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const spawnedCalls = [];
  const broadcasts = [];
  const controller = createOrcaHubController(
    {
      api: { major: 1, minor: 10 },
      log: () => {},
      panels: { handle() {}, post() {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => true, call: async () => null },
    },
    {
      baseHome,
      allowOrcaCli: false,
      enableEmbeddedPrism: false,
      spawnInspectorProcess: (bin, args) => {
        spawnedCalls.push({ bin, args });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {
          proc.killed = true;
          proc.emit("close", null);
        };
        setTimeout(() => {
          proc.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({ event: "init", conversation_id: "ephem-agy-uuid-1", init: { model: "gemini-4-carbon-high" } }) +
                "\n" +
                JSON.stringify({
                  event: "step_update",
                  step_update: { step_index: 1, state: "ACTIVE", step_type: "thinking", thinking: "Checking Carbon Fast + High flags" },
                }) +
                "\n" +
                JSON.stringify({
                  event: "step_update",
                  step_update: {
                    step_index: 2,
                    state: "DONE",
                    step_type: "tool",
                    tool_name: "read_file",
                    tool_info: {
                      name: "read_file",
                      parameters: { Path: path.join(projDir, "app.js"), StartLine: 1, EndLine: 50 },
                    },
                  },
                }) +
                "\n" +
                JSON.stringify({
                  event: "step_update",
                  step_update: { step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "Carbon Fast + High " },
                }) +
                "\n" +
                JSON.stringify({
                  event: "result",
                  result: {
                    conversation_id: "ephem-agy-uuid-1",
                    status: "SUCCESS",
                    response: "Carbon Fast + High in-place reply complete.",
                  },
                }) +
                "\n"
            )
          );
          proc.emit("close", 0);
        }, 15);
        return proc;
      },
    }
  );
  const unsub = controller.subscribeBroadcast((event, payload) => {
    broadcasts.push({ event, payload });
  });

  t.after(() => {
    unsub();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const startRes = await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-carbon-fast-high-1",
    sourceHarness: "antigravity",
    sessionId: "conv-carbon-1",
    targetHarness: "antigravity",
    projectPath: projDir,
    projectName: "proj",
    title: "Carbon Session",
    prompt: "Run in-place check",
    displayPrompt: "Run in-place check",
    modelId: "gemini-carbon",
    thinkingEffort: "high",
    fastMode: true,
  });
  const startedMsg = startRes.messages.find((m) => m.type === "inspectorTurnStarted");
  assert.equal(startedMsg.ok, true);
  assert.equal(startedMsg.spec.cliModelId, "gemini-4-carbon-high");
  assert.equal(startedMsg.spec.thinkingEffort, "high");
  assert.equal(startedMsg.spec.fastMode, true);

  await new Promise((r) => setTimeout(r, 70));

  assert.equal(spawnedCalls.length, 1);
  assert.ok(spawnedCalls[0].args.includes("--dangerously-skip-permissions"), "agy headless chat must pass --dangerously-skip-permissions so read_file/workspace tools never auto-deny");
  assert.ok(spawnedCalls[0].args.includes("gemini-4-carbon-high"));
  assert.ok(spawnedCalls[0].args.includes("high"));
  assert.ok(spawnedCalls[0].args.includes("auto"), "Fast mode must pass --mode auto alongside --effort high");

  // Cross-vendor turns must pass --no-session-persistence on Claude & --ephemeral on Codex & omit --effort on Orchestrator
  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-cross-claude-1",
    sourceHarness: "antigravity",
    sessionId: "conv-carbon-1",
    targetHarness: "claude",
    projectPath: projDir,
    prompt: "Cross-vendor Claude turn",
    modelId: "claude-opus-4-6",
    thinkingEffort: "high",
  });
  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-cross-codex-1",
    sourceHarness: "antigravity",
    sessionId: "conv-carbon-1",
    targetHarness: "codex",
    projectPath: projDir,
    prompt: "Cross-vendor Codex turn",
    modelId: "gpt-6.3-astra",
    thinkingEffort: "xhigh",
  });
  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-orch-1",
    sourceHarness: "antigravity",
    sessionId: "conv-carbon-1",
    targetHarness: "antigravity",
    projectPath: projDir,
    prompt: "Orchestrator turn",
    modelId: "orchestrator-carbon",
    thinkingEffort: "high",
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(spawnedCalls[1].args.includes("--no-session-persistence"));
  assert.ok(spawnedCalls[1].args.includes("bypassPermissions"));
  assert.ok(spawnedCalls[1].args.includes("--dangerously-skip-permissions"));
  assert.ok(spawnedCalls[2].args.includes("--ephemeral"));
  assert.ok(spawnedCalls[2].args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(spawnedCalls[2].args.includes("--skip-git-repo-check"));
  assert.ok(!spawnedCalls[2].args.includes("--full-auto"), "Codex args must remain compatible with both exec and exec resume");
  assert.ok(spawnedCalls[3].args.includes("gemini-pro-orchestrator"));
  assert.ok(!spawnedCalls[3].args.includes("--effort"), "Orchestrator must omit --effort flag");

  const streamPkts = broadcasts
    .filter((b) => b.event === "orca.inspectorStream" && b.payload?.requestId === "req-carbon-fast-high-1")
    .map((b) => b.payload);
  assert.ok(streamPkts.some((p) => p.phase === "started"));
  const donePkt = streamPkts.find((p) => p.phase === "done");
  assert.ok(donePkt, "Expected done packet over orca.inspectorStream");
  assert.equal(donePkt.body, "Carbon Fast + High in-place reply complete.");
  assert.deepEqual(donePkt.thoughts, ["Checking Carbon Fast + High flags"]);
  assert.equal(donePkt.tools[0].name, "read_file");
  assert.equal(donePkt.tools[0].detail, "app.js");
  assert.equal(donePkt.tools[0].filePath, path.join(projDir, "app.js"));

  const reopened = buildOrcaConversationOpenPayload(
    {
      id: "conv-carbon-1",
      harness: "antigravity",
      title: "Carbon Session",
      projectPath: projDir,
      projectName: "proj",
    },
    { projectPath: projDir, baseHome }
  );
  assert.ok(reopened.turns.length >= 2);
  assert.equal(reopened.turns[0].role, "user");
  assert.equal(reopened.turns[0].body, "Run in-place check");
  assert.equal(reopened.turns[1].role, "assistant");
  assert.equal(reopened.turns[1].body, "Carbon Fast + High in-place reply complete.");
});

test("Full-stack code review regressions: dynamic Codex models_cache entitlement healing, model_not_found retry, zero orphaned turns, single-session memory & project topology signatures, and Claude multi-tool filtering", async (t) => {
  const { EventEmitter } = require("node:events");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const {
    extractRecentConversationTurns,
    readInspectorCompanionTurns,
  } = require("../../orca/host/orcaSessionHistory");
  const {
    getDynamicVendorModelCatalog,
    readRuntimeModelEffortState,
  } = require("../../src/core/modelEffortCatalog");
  const { readProjectAliases, readProjectTopology } = require("../../src/core/projectMemory");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-fullstack-review-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "alpha-proj");
  const promotedDir = path.join(tmpDir, "promoted-sub");
  fs.mkdirSync(path.join(baseHome, ".codex"), { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(promotedDir, { recursive: true });

  // 1) Dynamic ~/.codex/models_cache.json entitlement discovery & automatic healing of stale unsupported config.toml model (`gpt-5.4` -> `gpt-6-luna`)
  fs.writeFileSync(
    path.join(baseHome, ".codex", "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-6-luna",
          display_name: "GPT-6-Luna",
          visibility: "list",
          priority: 2,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
          service_tiers: [],
        },
        {
          slug: "gpt-5.6-luna",
          display_name: "GPT-5.6-Luna",
          visibility: "list",
          priority: 4,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
          service_tiers: [],
        },
      ],
    }),
    "utf8"
  );
  const codexToml = path.join(baseHome, ".codex", "config.toml");
  fs.writeFileSync(
    codexToml,
    ['service_tier = "priority"', 'model = "gpt-5.4"', 'model_reasoning_effort = "xhigh"', ""].join("\n"),
    "utf8"
  );

  const dynCat = getDynamicVendorModelCatalog(baseHome);
  assert.deepEqual(
    dynCat.codex.models.map((m) => m.id),
    ["gpt-6-luna", "gpt-5.6-luna"]
  );
  assert.equal(dynCat.codex.models[0].supportsDedicatedFast, false);

  const healedState = readRuntimeModelEffortState(baseHome);
  assert.equal(healedState.modelByVendor.codex, "gpt-6-luna");
  const healedTomlText = fs.readFileSync(codexToml, "utf8");
  assert.match(healedTomlText, /model = "gpt-6-luna"/);
  assert.doesNotMatch(healedTomlText, /service_tier/);

  // 2) Claude multi-tool turn filtering: parallel tool_use / tool_result blocks must NOT leak raw tool JSON into chat bubbles
  const claudeLog = path.join(tmpDir, "claude-multi.jsonl");
  fs.writeFileSync(
    claudeLog,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Check two files" }] } }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Reading both files in parallel" },
            { type: "tool_use", name: "Read", input: { file_path: "/tmp/a.js" } },
            { type: "tool_use", name: "Read", input: { file_path: "/tmp/b.js" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "SECRET_TOOL_RESULT_ALPHA" },
            { type: "tool_result", tool_use_id: "t2", content: "SECRET_TOOL_RESULT_BETA" },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Both files look clean." }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  const claudeExtracted = extractRecentConversationTurns({ id: "cld-multi", harness: "claude" }, claudeLog, 20);
  assert.equal(claudeExtracted.turns.length, 2);
  assert.equal(claudeExtracted.turns[0].body, "Check two files");
  assert.equal(claudeExtracted.turns[1].body, "Both files look clean.");
  assert.equal(claudeExtracted.turns[1].tools.length, 2);
  assert.ok(!JSON.stringify(claudeExtracted.turns).includes("SECRET_TOOL_RESULT_ALPHA"));

  // 3) Codex model_not_found automatic retry without `-m`, zero orphaned user turns on permanent error, and single-session memory + project topology call signatures
  const codexInvocations = [];
  const broadcasts = [];
  const fakeSession = {
    id: "01a25b4e-7f06-7b81-8a49-365acd2a5b42",
    harness: "codex",
    title: "GPT Session",
    projectId: "proj-alpha",
    projectName: "Alpha",
    projectPath: projDir,
    belongsToRealProject: true,
    updatedAt: Date.now(),
    files: [],
  };
  const fakeProject = {
    id: "proj-alpha",
    name: "Alpha",
    path: projDir,
    harnesses: ["codex"],
    sessions: [fakeSession],
  };

  const controller = createOrcaHubController(
    {
      api: { major: 1, minor: 10 },
      log: () => {},
      panels: { handle() {}, post() {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => true, call: async () => null },
    },
    {
      baseHome,
      allowOrcaCli: false,
      enableEmbeddedPrism: false,
      registry: {
        loadAll: () => ({
          projects: [fakeProject],
          standaloneSessions: [],
          sessions: [fakeSession],
          counts: { all: 1, antigravity: 0, codex: 1, claude: 0 },
          projectCounts: { all: 1 },
          activityCounts: { running: 0, needsYou: 0 },
        }),
        invalidateAll() {},
        get: () => ({ resolveCliBinary: () => "" }),
      },
      spawnInspectorProcess: (bin, args) => {
        codexInvocations.push({ bin, args });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setTimeout(() => {
          if (args.includes("hard-auth-fail")) {
            proc.stdout.emit(
              "data",
              Buffer.from(
                JSON.stringify({ type: "error", message: "Not logged in · authentication_failed" }) +
                  "\n" +
                  JSON.stringify({ type: "turn.failed", error: { message: "Not logged in · authentication_failed" } }) +
                  "\n"
              )
            );
            proc.emit("close", 1);
            return;
          }
          if (args.includes("-m")) {
            proc.stdout.emit(
              "data",
              Buffer.from(
                JSON.stringify({
                  type: "error",
                  message: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.",
                }) +
                  "\n" +
                  JSON.stringify({
                    type: "turn.failed",
                    error: {
                      message: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.",
                    },
                  }) +
                  "\n"
              )
            );
            proc.emit("close", 1);
            return;
          }
          proc.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                type: "item.completed",
                item: { type: "reasoning", summary_text: [{ text: "Recovered cleanly without rejected -m flag" }] },
              }) +
                "\n" +
                JSON.stringify({
                  type: "item.completed",
                  item: { type: "agent_message", content: [{ type: "output_text", text: "GPT replied cleanly!" }] },
                }) +
                "\n"
            )
          );
          proc.emit("close", 0);
        }, 10);
        return proc;
      },
    }
  );
  const unsub = controller.subscribeBroadcast((event, payload) => broadcasts.push({ event, payload }));
  t.after(() => {
    unsub();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 3a) Permanent failure leaves ZERO orphaned user turns in companion jsonl
  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-fail-no-orphan",
    sourceHarness: "codex",
    sessionId: fakeSession.id,
    targetHarness: "codex",
    projectPath: projDir,
    prompt: "hard-auth-fail",
    displayPrompt: "hard-auth-fail",
  });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(readInspectorCompanionTurns("codex", fakeSession.id, baseHome).length, 0);
  assert.ok(
    broadcasts.some(
      (b) => b.event === "orca.inspectorStream" && b.payload?.requestId === "req-fail-no-orphan" && b.payload?.phase === "error"
    )
  );

  // 3b) Model rejection retries automatically without `-m` and delivers reply + CoT
  codexInvocations.length = 0;
  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-codex-recover",
    sourceHarness: "codex",
    sessionId: fakeSession.id,
    targetHarness: "codex",
    projectPath: projDir,
    prompt: "- list items starting with dash",
    displayPrompt: "- list items starting with dash",
  });
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(codexInvocations.length, 2, "Must retry once omitting -m when model is rejected");
  assert.ok(codexInvocations[0].args.includes("-m"));
  assert.ok(!codexInvocations[1].args.includes("-m"));
  const codexDone = broadcasts.find(
    (b) => b.event === "orca.inspectorStream" && b.payload?.requestId === "req-codex-recover" && b.payload?.phase === "done"
  );
  assert.ok(codexDone);
  assert.equal(codexDone.payload.body, "GPT replied cleanly!");
  assert.deepEqual(codexDone.payload.thoughts, ["Recovered cleanly without rejected -m flag"]);

  // 3c) Single-session memory note + pin/hide (without throwing HTTP 500) & project rename/promote/hide signatures
  const noteRes = await controller.handleSidebarMessage({
    type: "addGroupMemoryNote",
    targetKey: `codex:${fakeSession.id}`,
    text: "Always prefer live models_cache.json entitlements",
    projectPath: projDir,
    projectName: "Alpha",
  });
  assert.equal(noteRes.modal?.kind, "mergedMemory");
  const addedItem = noteRes.modal.items.find((it) => it.text.includes("models_cache.json"));
  assert.ok(addedItem);

  const amendRes = await controller.handleSidebarMessage({
    type: "amendGroupMemoryItem",
    targetKey: `codex:${fakeSession.id}`,
    itemId: addedItem.id,
    op: "pin",
  });
  assert.equal(amendRes.modal?.kind, "mergedMemory");

  await controller.handleSidebarMessage({
    type: "renameProject",
    projectId: "proj-alpha",
    projectPath: projDir,
    newName: "Alpha Prime",
  });
  assert.ok(JSON.stringify(readProjectAliases(baseHome)).includes("Alpha Prime"));

  await controller.handleSidebarMessage({
    type: "promoteToProject",
    folderPath: promotedDir,
  });
  assert.ok(JSON.stringify(readProjectTopology(baseHome).customProjects).includes("promoted-sub"));

  await controller.handleSidebarMessage({
    type: "deleteProject",
    projectId: "proj-alpha",
    projectPath: projDir,
  });
  assert.ok(JSON.stringify(readProjectTopology(baseHome)).includes("alpha-proj"));

  // 4) Out-of-coalition detached Orca Relauncher.app generation, locale detection & autoRelaunch persistence
  const {
    detectPreferredUiChinese,
    ensureDetachedOrcaRelauncherApp,
    triggerDetachedOrcaRelaunch,
  } = require("../../orca/host/embeddedPrismHost");
  const prismDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  fs.mkdirSync(prismDir, { recursive: true });
  fs.writeFileSync(path.join(prismDir, "host-ui-state.json"), JSON.stringify({ lang: "zh", at: Date.now() }), "utf8");
  assert.equal(detectPreferredUiChinese(baseHome), true);
  fs.writeFileSync(path.join(prismDir, "host-ui-state.json"), JSON.stringify({ lang: "en", at: Date.now() }), "utf8");
  assert.equal(detectPreferredUiChinese(baseHome), false);

  const relaunchApp = ensureDetachedOrcaRelauncherApp(baseHome);
  const plistTxt = fs.readFileSync(path.join(relaunchApp, "Contents", "Info.plist"), "utf8");
  const relaunchShTxt = fs.readFileSync(path.join(relaunchApp, "Contents", "MacOS", "relaunch"), "utf8");
  assert.ok(plistTxt.includes("<key>LSBackgroundOnly</key>"), "Relauncher must be LSBackgroundOnly so zero Dock icon appears");
  assert.ok(relaunchShTxt.includes("DevToolsActivePort"), "Relauncher must purge stale DevToolsActivePort before open");
  assert.ok(relaunchShTxt.includes("--remote-debugging-port=0"), "Relauncher must pass --remote-debugging-port=0");

  const dryRel = await triggerDetachedOrcaRelaunch({
    baseHome,
    barePid: 42424,
    appPath: "/Applications/Orca.app",
    executeOpen: false,
  });
  assert.equal(dryRel.ok, true);
  const savedPromptState = JSON.parse(fs.readFileSync(path.join(prismDir, "relaunch-prompt.json"), "utf8"));
  assert.equal(savedPromptState.autoRelaunch, true);
  assert.equal(savedPromptState.lastRelaunchedPid, 42424);

  // 5) Linear O(N) Markdown table separator parser (zero catastrophic regex backtracking on long ASCII box/pipe lines)
  const clientSrc = fs.readFileSync(path.join(ROOT, "orca", "prism", "orcaPrismClient.js"), "utf8");
  assert.equal(
    clientSrc.includes("(?::?-{3,}:?\\s*\\|)+"),
    false,
    "orcaPrismClient.js must never use nested-quantifier table separator regexes that cause ReDoS freezes"
  );
});

test("v2.5.4 full-stack audit: Antigravity 2.0 SQLite .db CoT, multiline TOML safety, non-destructive boot, RPC parity & ReDoS/security boundaries", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const {
    buildOrcaConversationOpenPayload,
    extractTurnsFromAntigravitySqliteDb,
  } = require("../../orca/host/orcaSessionHistory");
  const { applyVendorRuntimeConfig } = require("../../src/core/modelEffortCatalog");
  const { isProtectedCredentialOrHarnessPath } = require("../../src/core/studioArtifacts");
  const { redactHistoryText } = require("../../src/core/nativePublicHistory");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-v254-audit-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "proj-audit");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "index.js"), "module.exports = 42;\n", "utf8");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Helper to encode protobuf varints & length-delimited fields for synthetic Antigravity 2.0 .db fixtures
  const pbVarint = (n) => {
    let v = BigInt(n);
    const out = [];
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const pbBytes = (fieldNo, buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
    return Buffer.concat([pbVarint((BigInt(fieldNo) << 3n) | 2n), pbVarint(b.length), b]);
  };
  const pbInt = (fieldNo, val) => Buffer.concat([pbVarint((BigInt(fieldNo) << 3n) | 0n), pbVarint(val)]);

  // 1) Antigravity 2.0 SQLite conversations/<uuid>.db decoding + <SYSTEM_MESSAGE> rejection + relative tool filePath resolution
  const agyConvDir = path.join(baseHome, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(agyConvDir, { recursive: true });
  const convId = "9c391641-a9aa-4f32-aff3-410e95823588";
  const dbFile = path.join(agyConvDir, `${convId}.db`);
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, step_payload BLOB);");
  const insertStep = db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)");

  const meta1 = pbBytes(5, pbBytes(1, pbInt(1, 1766000100)));
  const sysUserPayload = Buffer.concat([
    meta1,
    pbBytes(19, pbBytes(2, "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>")),
  ]);
  const realUserPayload = Buffer.concat([
    pbBytes(5, pbBytes(1, pbInt(1, 1766000110))),
    pbBytes(19, pbBytes(2, "<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>\nAudit index.js in SQLite trajectory\n</USER_REQUEST>")),
  ]);
  const toolCallMsg = Buffer.concat([
    pbBytes(1, "call-1"),
    pbBytes(2, "read_file"),
    pbBytes(3, JSON.stringify({ path: "index.js" })),
  ]);
  const plannerPayload = Buffer.concat([
    pbBytes(5, pbBytes(1, pbInt(1, 1766000120))),
    pbBytes(
      20,
      Buffer.concat([
        pbBytes(3, "Inspecting index.js from Antigravity 2.0 SQLite steps table"),
        pbBytes(7, toolCallMsg),
        pbBytes(8, "SQLite trajectory decoded with full Chain-of-Thought!"),
      ])
    ),
  ]);
  insertStep.run(0, "14", sysUserPayload);
  insertStep.run(1, "14", realUserPayload);
  insertStep.run(2, "15", plannerPayload);
  db.close();

  const dbExtracted = extractTurnsFromAntigravitySqliteDb(dbFile, 20, projDir);
  assert.equal(dbExtracted.turns.length, 2, "Must skip synthetic <SYSTEM_MESSAGE> turn and extract real user + assistant turns");
  assert.equal(dbExtracted.turns[0].role, "user");
  assert.equal(dbExtracted.turns[0].body, "Audit index.js in SQLite trajectory");
  assert.equal(dbExtracted.turns[1].role, "assistant");
  assert.deepEqual(dbExtracted.turns[1].thoughts, ["Inspecting index.js from Antigravity 2.0 SQLite steps table"]);
  assert.equal(dbExtracted.turns[1].tools[0].filePath, path.join(projDir, "index.js"));
  assert.equal(dbExtracted.turns[1].body, "SQLite trajectory decoded with full Chain-of-Thought!");

  const openPayload = buildOrcaConversationOpenPayload(
    { id: convId, harness: "antigravity", title: "AGY 2.0 SQLite Session", projectPath: projDir },
    { projectPath: projDir, baseHome }
  );
  assert.equal(openPayload.filePath, dbFile);
  assert.equal(openPayload.turns.length, 2);

  // 2) Multiline ~/.codex/config.toml array with `[...]` inside strings must NOT be truncated or corrupted
  const codexDir = path.join(baseHome, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexToml = path.join(codexDir, "config.toml");
  fs.writeFileSync(
    codexToml,
    [
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "high"',
      "notify = [",
      '  "terminal-notifier",',
      '  "[Codex] Build Finished"',
      "]",
      "",
      '[mcp_servers."demo"]',
      'command = "node"',
      "",
    ].join("\n"),
    "utf8"
  );
  applyVendorRuntimeConfig({
    vendor: "codex",
    modelId: "gpt-6.3-astra",
    thinkingEffort: "xhigh",
    fastMode: true,
    changedField: "effort",
    baseHome,
  });
  const savedToml = fs.readFileSync(codexToml, "utf8");
  assert.match(savedToml, /model_reasoning_effort = "xhigh"/);
  assert.match(savedToml, /"\[Codex\] Build Finished"/, "Multiline notify array with bracketed string must stay intact");
  assert.match(savedToml, /\[mcp_servers\."demo"\]/);

  // Non-dedicated Claude Sonnet fastMode clamps effort to "low", and raising effort turns fastMode off
  const sonnetFast = applyVendorRuntimeConfig({
    vendor: "claude",
    modelId: "claude-sonnet-4-6",
    thinkingEffort: "high",
    fastMode: true,
    changedField: "fastMode",
    baseHome,
  });
  assert.equal(sonnetFast.spec.thinkingEffort, "low");
  assert.equal(sonnetFast.spec.fastMode, true);
  const sonnetHigh = applyVendorRuntimeConfig({
    vendor: "claude",
    modelId: "claude-sonnet-4-6",
    thinkingEffort: "high",
    fastMode: true,
    changedField: "effort",
    baseHome,
  });
  assert.equal(sonnetHigh.spec.thinkingEffort, "high");
  assert.equal(sonnetHigh.spec.fastMode, false);

  // 3) Non-destructive boot sync preserves custom CLAUDE.md user rules unless explicitUserAction: true
  const claudeDir = path.join(baseHome, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const customClaudeMd = path.join(claudeDir, "CLAUDE.md");
  fs.writeFileSync(customClaudeMd, "# My Custom Private Claude Rules\nKeep intact on boot!\n", "utf8");

  const controller = createOrcaHubController(
    {
      api: { major: 1, minor: 10 },
      log: () => {},
      panels: { handle() {}, post() {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => true, call: async () => ({ accepted: true, terminalId: "t-1" }) },
    },
    {
      baseHome,
      allowOrcaCli: false,
      enableEmbeddedPrism: false,
      pluginRoot: PLUGIN_DIR,
    }
  );
  t.after(() => controller.dispose());

  controller.syncAllMcpAndRules({ explicitUserAction: false });
  assert.match(
    fs.readFileSync(customClaudeMd, "utf8"),
    /My Custom Private Claude Rules/,
    "Boot sync must NOT clobber user's custom ~/.claude/CLAUDE.md"
  );

  // 4) RPC parity: askAiRead flat fields, collaborate targetHarness, openSession silentTail focus preservation & workflow identity
  const readRes = await controller.handleNexusMessage({
    type: "askAiRead",
    itemId: "story-42",
    title: "Linear Attention Paper",
    sourceName: "arXiv",
    summary: "Fast O(N) attention",
  });
  assert.equal(readRes.messages.find((m) => m.type === "aiReadStarted")?.itemId, "story-42");
  assert.equal(readRes.messages.find((m) => m.type === "aiReadResult")?.itemId, "story-42");

  const collabRes = await controller.handleNexusMessage({
    type: "collaborate",
    targetHarness: "codex",
    intent: "review",
    projectPath: projDir,
    projectName: "AuditProj",
  });
  assert.equal(collabRes.modal?.targetHarness, "codex");

  controller.state.focusedProjectPath = projDir;
  controller.state.manualSelection = { sessionKey: "codex:pinned-focus", projectId: "p-focus", projectPath: projDir };
  const otherDir = path.join(tmpDir, "other-proj");
  fs.mkdirSync(otherDir, { recursive: true });
  await controller.handleSidebarMessage({
    type: "openSession",
    harness: "antigravity",
    sessionId: convId,
    projectPath: otherDir,
    silentTail: true,
  });
  assert.equal(controller.state.focusedProjectPath, projDir, "silentTail poll must not hijack focusedProjectPath");
  assert.equal(controller.state.manualSelection.sessionKey, "codex:pinned-focus");

  const wfStartModal = await controller.handleNexusMessage({
    type: "workflowAction",
    action: "start",
    projectPath: projDir,
    projectName: "AuditProj",
  });
  assert.equal(wfStartModal.modal?.kind, "startWorkflow");
  assert.ok(wfStartModal.modal?.identity, "startWorkflow modal must carry directory identity token");

  // 5) Symlink escape protection & linear O(N) regex performance checks
  const sshDir = path.join(baseHome, ".ssh");
  fs.mkdirSync(sshDir, { recursive: true });
  const symlinkToSsh = path.join(projDir, "linked-ssh");
  fs.symlinkSync(sshDir, symlinkToSsh);
  assert.equal(
    isProtectedCredentialOrHarnessPath(path.join(symlinkToSsh, "authorized_keys"), baseHome),
    true,
    "Must detect symlink escape into ~/.ssh"
  );

  const t0 = performance.now();
  redactHistoryText("http://" + "a".repeat(25000));
  const inlineTokenRe =
    /<agent-embed\s+[^>]{0,1024}?\bsrc=["']file:\/\/([^"']+)["'][^>]{0,512}?>\s*(?:<\/agent-embed>)?|`([^`\n]+)`|\[([^\[\]\n]+)\]\(((?:file|https?):\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'`\]])/gi;
  assert.equal(inlineTokenRe.exec("[a](" + "[".repeat(25000)), null);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 80, `Expected linear O(N) redaction & inline Markdown scan (<80ms), took ${elapsedMs.toFixed(1)}ms`);

  const freshClientSrc = fs.readFileSync(path.join(ROOT, "orca", "prism", "orcaPrismClient.js"), "utf8");
  const dragFnBlock = freshClientSrc.slice(
    freshClientSrc.indexOf("function isFilesystemDragEvent"),
    freshClientSrc.indexOf("async function normalizeAttachmentPaths")
  );
  assert.equal(
    dragFnBlock.includes('"text/plain"'),
    false,
    "isFilesystemDragEvent must not treat plain text selection drags as filesystem drops"
  );
});

test("Publication-grade LaTeX math, multi-language syntax highlighting, Mermaid/SVG diagrams, clipboard paste/copy endpoints, and VS Code node isolation", async (t) => {
  const vm = require("node:vm");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { startEmbeddedOrcaPrism } = require("../../orca/host/embeddedPrismHost");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-ux-polish-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const controller = createOrcaHubController(
    {
      api: { major: 1, minor: 10 },
      log: () => {},
      panels: { handle: () => ({ dispose() {} }), post: () => {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => true, call: async () => ({ workspaces: [], agents: [] }) },
    },
    {
      baseHome,
      allowOrcaCli: false,
      enableEmbeddedPrism: false,
      pluginRoot: PLUGIN_DIR,
      news: {
        getCachedEdition: () => ({ items: [] }),
        isFresh: () => true,
        getEdition: async () => ({ items: [] }),
      },
    }
  );

  const prism = await startEmbeddedOrcaPrism({
    controller,
    pluginDir: PLUGIN_DIR,
    baseHome,
    enableSse: false,
    autoAttach: false,
    autoPromptBareOrca: false,
    writePidRecord: false,
  });

  t.after(async () => {
    await prism.close();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) Cmd+V Clipboard Paste endpoint persists base64 PNG cleanly into isolated `<baseHome>/.multi-harness-hub/attachments/`
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const pasteResp = await fetch(`${prism.gatewayOrigin}/clipboard-attachment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mhh-Token": prism.token,
    },
    body: JSON.stringify({
      dataUrl: `data:image/png;base64,${tinyPngBase64}`,
      fileName: "codex-screenshot.png",
      mimeType: "image/png",
    }),
  });
  assert.equal(pasteResp.status, 200);
  const pasted = await pasteResp.json();
  assert.equal(pasted.ok, true);
  assert.equal(pasted.ext, "png");
  assert.equal(fs.existsSync(pasted.path), true);
  assert.ok(pasted.path.startsWith(fs.realpathSync(path.join(baseHome, ".multi-harness-hub", "attachments"))));

  // 2) Copy attachment endpoint validates path & handles text/path copy cleanly
  const samplePy = path.join(projDir, "rope_pe.py");
  fs.writeFileSync(
    samplePy,
    [
      '"""Positional Encoding intuition',
      'PE(pos, 2i) = sin(pos / 10000^(2i / d_model))',
      '"""',
      "def __init__(self, d_model: int, max_seq_len: int = 4096):",
      "    super().__init__()",
      "    # Even dims store sin and odd dims store cos",
      '    assert d_model % 2 == 0, "d_model must be even"',
      "    position = torch.arange(max_seq_len, dtype=torch.float32)",
      "",
    ].join("\n"),
    "utf8"
  );
  const copyResp = await fetch(`${prism.gatewayOrigin}/copy-attachment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mhh-Token": prism.token,
    },
    body: JSON.stringify({ path: samplePy, mode: "path", dryRun: true }),
  });
  assert.equal(copyResp.status, 200);
  const copyJson = await copyResp.json();
  assert.equal(copyJson.ok, true);
  assert.equal(copyJson.copiedKind, "path");
  assert.equal(typeof copyJson.realPath, "string");

  // 3) Evaluate pure renderer helpers directly from `orca-prism/orcaPrismClient.js` to verify Screenshot 1 & Screenshot 2 fixes + O(N) bounds
  const clientSrc = fs.readFileSync(path.join(ROOT, "orca", "prism", "orcaPrismClient.js"), "utf8");
  const extractFn = (startSig, endSig) => {
    const s = clientSrc.indexOf(startSig);
    const e = clientSrc.indexOf(endSig, s);
    assert.ok(s > 0 && e > s, `Failed to locate ${startSig}`);
    return clientSrc.slice(s, e);
  };
  const helperCode = [
    "const cfg = {}; const document = { head: { appendChild(){} }, getElementById(){ return null; }, querySelectorAll(){ return []; } };",
    "function createBoundedLru(max = 32) { const m = new Map(); return { get(k){ return m.get(k); }, set(k,v){ m.set(k,v); } }; }",
    "function detectColorScheme() { return 'dark'; }",
    extractFn("const syntaxHighlightLru =", "function resolveMarkdownImageUrl("),
    extractFn("function splitTextWithInlineMath(", "function appendPlainTextOrInlineMath("),
    "module.exports = { renderTexToMathMlHtml, tokenizeCodeBlockByLines, renderMermaidSourceToSvgMarkup, splitTextWithInlineMath };",
  ].join("\n");
  const sandbox = { module: { exports: {} }, exports: {}, Set, Map, Array, Object, Math, Number, String, RegExp, Promise };
  vm.runInNewContext(helperCode, sandbox);
  const {
    renderTexToMathMlHtml,
    tokenizeCodeBlockByLines,
    renderMermaidSourceToSvgMarkup,
    splitTextWithInlineMath,
  } = sandbox.module.exports;

  // Screenshot 1 exact formulas
  const inlineSegs = splitTextWithInlineMath(
    "点积 $Q_m \\cdot K_n = \\|Q\\| \\|K\\| \\cos(\\text{两根指针之间的夹角})$，价格 $100 与 $200 不变，夹角差 $(1005 - 1002)\\theta = 3\\theta$！"
  );
  const mathSegs = inlineSegs.filter((s) => s.kind === "math");
  assert.equal(mathSegs.length, 2, "Must extract both inline LaTeX formulas while ignoring $100 / $200 currency");
  const ml1 = renderTexToMathMlHtml(mathSegs[0].value, false);
  assert.match(ml1, /<math[^>]*>.*两根指针之间的夹角.*<\/math>/);
  assert.match(ml1, /<msub>/);

  const mlInvFreq = renderTexToMathMlHtml(
    "\\text{inv\\_freq}_i = \\frac{1}{\\text{rope\\_theta}^{\\,2i / d_{\\text{head}}}}",
    true
  );
  assert.match(mlInvFreq, /display="block"/);
  assert.match(mlInvFreq, /<mfrac>/);
  assert.match(mlInvFreq, /inv_freq/);
  assert.match(mlInvFreq, /rope_theta/);

  // Screenshot 2 multi-line Python docstring + keywords + comments + types + functions + strings + numbers
  const pyTokens = tokenizeCodeBlockByLines(fs.readFileSync(samplePy, "utf8"), "python");
  assert.equal(pyTokens[0][0].c, "mhh-syn-doc", "Opening triple-quote line must highlight as docstring");
  assert.equal(pyTokens[1][0].c, "mhh-syn-doc", "Middle line inside multi-line Python docstring must stay highlighted");
  assert.equal(pyTokens[2][0].c, "mhh-syn-doc", "Closing triple-quote line must highlight as docstring");
  const defLineClasses = new Set(pyTokens[3].map((tk) => tk.c).filter(Boolean));
  assert.ok(defLineClasses.has("mhh-syn-kw"), "def must highlight as keyword");
  assert.ok(defLineClasses.has("mhh-syn-fn"), "__init__ must highlight as function");
  assert.ok(defLineClasses.has("mhh-syn-self"), "self must highlight as self receiver");
  assert.ok(defLineClasses.has("mhh-syn-type"), "int must highlight as type");
  assert.ok(defLineClasses.has("mhh-syn-num"), "4096 must highlight as number");
  assert.equal(pyTokens[5].some((tk) => tk.c === "mhh-syn-cmt"), true, "# comment must highlight");
  assert.equal(pyTokens[6].some((tk) => tk.c === "mhh-syn-str"), true, "string literal must highlight");

  // Mermaid flowchart & sequence diagram SVG rendering ("图就是图")
  const flowSvg = renderMermaidSourceToSvgMarkup("flowchart LR\n  Q[Query Token] -->|RoPE Rotate| Attn(Attention Dot)");
  assert.match(flowSvg, /^<svg[^>]+>[\s\S]*<\/svg>$/);
  assert.ok(flowSvg.includes("Query Token") && flowSvg.includes("RoPE Rotate") && flowSvg.includes("Attention Dot"));
  const seqSvg = renderMermaidSourceToSvgMarkup("sequenceDiagram\n  participant U as User\n  participant C as Codex\n  U->>C: Review patch");
  assert.match(seqSvg, /^<svg[^>]+>[\s\S]*User[\s\S]*Codex[\s\S]*Review patch[\s\S]*<\/svg>$/);

  // O(N) linear time guarantee on pathological 25,000 unclosed `$a ` tokens (O(N^2) backtracking takes >4,000ms)
  splitTextWithInlineMath("warmup $x + y$");
  const pathological = "$a ".repeat(25000);
  let mathElapsed = Infinity;
  let pathSegs = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tMath0 = performance.now();
    pathSegs = splitTextWithInlineMath(pathological);
    mathElapsed = Math.min(mathElapsed, performance.now() - tMath0);
  }
  assert.equal(pathSegs.length, 1);
  assert.ok(mathElapsed < 250, `Expected linear O(N) inline math scan (<250ms), took ${mathElapsed.toFixed(1)}ms`);

  // Enlarged Codex composer & in-page lightbox structural verification
  assert.match(clientSrc, /min-height:\s*68px/, "Composer textarea must have enlarged comfortable min-height");
  assert.match(clientSrc, /max-height:\s*240px/, "Composer textarea must have generous auto-grow max-height");
  assert.match(clientSrc, /inPageAttachmentLightbox/, "Attachment clicks must open in-page lightbox without spawning external windows");
});

test("v2.6.0 Ontology, Durable Prompt Queue, Parallel Sibling Orchestrator, Worktree Hygiene & CJK/Right-Rail Subtraction", async () => {
  const { parseWorktreeListPorcelain } = require("../../src/core/gitWorkspace");
  const { parseContextEnvelopeMeta, cleanTitle } = require("../../src/core/sessionRecords");
  const { cleanConversationUserTurn } = require("../../orca/host/orcaSessionHistory");
  const {
    enqueueSessionPrompt,
    listSessionPromptQueue,
    coalesceQueuedPrompts,
    claimNextQueuedPrompt,
    completeQueuedPrompt,
    removeQueuedPrompt,
    reconcileInFlightPromptQueues,
  } = require("../../src/core/promptQueueStore");

  // 1) Transient internal `.orca-preparing` worktrees are filtered out while real worktrees survive
  const rawPorcelain = [
    "worktree /repo/multi-harness-hub\nHEAD 750f2250\nbranch refs/heads/main",
    "worktree /Users/demo/Documents/Orca/.orca-preparing/2770-7af45c28\nHEAD aaf5ef4b\ndetached\nlocked",
    "worktree /repo/multi-harness-hub-feat\nHEAD dd4eaf81\nbranch refs/heads/feat/per-workspace-env",
  ].join("\n\n");
  const parsedWts = parseWorktreeListPorcelain(rawPorcelain, "/repo/multi-harness-hub");
  assert.deepEqual(
    parsedWts.map((w) => w.branch),
    ["main", "feat/per-workspace-env"],
    "Transient .orca-preparing detached worktree must never leak into project trees"
  );

  // 2) `# Conversation Context (...)` & `# Parallel Demand Context (...)` envelopes extract clean human prompts & user bubbles
  const rawCtxPrompt = [
    "# Conversation Context (Organize)",
    "Assistant: Previous summary...",
    "",
    "## Current User Message",
    "再次整理一下静水流深文件夹，要求层级少、命名直观清晰。",
  ].join("\n");
  const envMeta = parseContextEnvelopeMeta(rawCtxPrompt);
  assert.equal(envMeta.isContextEnvelope, true);
  assert.equal(envMeta.continuedFrom, "Organize");
  assert.equal(cleanTitle(rawCtxPrompt, "Fallback"), "再次整理一下静水流深文件夹，要求层级少、命名直观清晰。");
  const cleanBubble = cleanConversationUserTurn(rawCtxPrompt);
  assert.ok(!cleanBubble.includes("Assistant: Previous summary"), "Synthetic context history must not leak into user bubble");
  assert.ok(cleanBubble.includes("Continued from **Organize**"));
  assert.ok(cleanBubble.includes("再次整理一下静水流深文件夹"));

  // 3) Durable Disk-Backed Prompt Queue: write-ahead enqueue, coalesce, claim, failure retention, crash recovery & withdraw
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-pq-v260-"));
  try {
    const sessKey = "antigravity:sess-parallel-1";
    const e1 = enqueueSessionPrompt({
      sessionKey: sessKey,
      harness: "antigravity",
      sessionId: "sess-parallel-1",
      projectPath: "/repo/multi-harness-hub",
      projectName: "Code Harness",
      prompt: "First follow-up: optimize memory footprint",
      attachments: [{ path: "/repo/multi-harness-hub/README.md", name: "README.md" }],
      baseHome: tmpHome,
    });
    const e2 = enqueueSessionPrompt({
      sessionKey: sessKey,
      harness: "antigravity",
      sessionId: "sess-parallel-1",
      projectPath: "/repo/multi-harness-hub",
      projectName: "Code Harness",
      prompt: "Second follow-up: verify Kanban jump-back",
      attachments: [{ path: "/repo/multi-harness-hub/package.json", name: "package.json" }],
      baseHome: tmpHome,
    });
    const e3 = enqueueSessionPrompt({
      sessionKey: sessKey,
      harness: "antigravity",
      sessionId: "sess-parallel-1",
      prompt: "Third follow-up: withdraw back to composer",
      baseHome: tmpHome,
    });
    assert.equal(e1.ok && e2.ok && e3.ok, true);
    assert.equal(listSessionPromptQueue(sessKey, { baseHome: tmpHome }).length, 3);

    // Withdraw #3 back to draft losslessly
    const wd = removeQueuedPrompt({ sessionKey: sessKey, itemId: e3.item.id, baseHome: tmpHome });
    assert.equal(wd.ok, true);
    assert.equal(wd.removed.prompt, "Third follow-up: withdraw back to composer");
    assert.equal(listSessionPromptQueue(sessKey, { baseHome: tmpHome }).length, 2);

    // Coalesce #1 + #2 into a single structured multi-demand prompt preserving all attachments
    const coal = coalesceQueuedPrompts({ sessionKey: sessKey, baseHome: tmpHome });
    assert.equal(coal.ok, true);
    assert.equal(coal.queue.length, 1);
    assert.equal(coal.item.mergedCount, 2);
    assert.equal(coal.item.attachments.length, 2);
    assert.match(coal.item.prompt, /1\. First follow-up: optimize memory footprint/);
    assert.match(coal.item.prompt, /2\. Second follow-up: verify Kanban jump-back/);

    // Claim -> simulate window reload/crash -> reconcile recovers `dispatching` back to `queued` with 0% loss
    const claimed = claimNextQueuedPrompt({ sessionKey: sessKey, requestId: "req-crash-1", baseHome: tmpHome });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.item.status, "dispatching");
    const recov = reconcileInFlightPromptQueues({ activeRequestIds: new Set(), baseHome: tmpHome });
    assert.equal(recov.recovered, 1);
    assert.equal(listSessionPromptQueue(sessKey, { baseHome: tmpHome })[0].status, "queued");

    // Failed completion retains prompt with error status instead of dropping user input; successful completion drains cleanly
    const claimed2 = claimNextQueuedPrompt({ sessionKey: sessKey, requestId: "req-fail-2", baseHome: tmpHome });
    completeQueuedPrompt({ sessionKey: sessKey, requestId: "req-fail-2", ok: false, error: "Transient CLI error", baseHome: tmpHome });
    assert.equal(listSessionPromptQueue(sessKey, { baseHome: tmpHome })[0].status, "failed");
    completeQueuedPrompt({ sessionKey: sessKey, itemId: claimed2.item.id, ok: true, baseHome: tmpHome });
    assert.equal(listSessionPromptQueue(sessKey, { baseHome: tmpHome }).length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 4) Client & Batch B verification: Overview popover, calm CoT Markdown, VSync 120fps Prism, non-disruptive typing, Zero Unknown location & Papers with Code closed loop
  const {
    detectPaperDeepReadIntent,
    buildPapersWithCodeUrl,
    buildPaperGuidedStudyPrompt,
    writePaperDeepReadSignal,
    readPaperDeepReadSignal,
  } = require("../../src/core/papersWithCodeLoop");
  const { resolveHubMentionUri } = require("../../src/core/studioArtifacts");

  const pwcIntent = detectPaperDeepReadIntent({
    text: "带我学习一下这篇论文 Cache-To-Cache",
    attachments: [{ path: "/tmp/2510.03215v2.pdf", name: "2510.03215v2.pdf" }],
  });
  assert.equal(pwcIntent.matched, true);
  assert.equal(pwcIntent.strongIntent, true);
  assert.equal(pwcIntent.arxivId, "2510.03215");
  const pwcUrl = buildPapersWithCodeUrl({ query: pwcIntent.query, arxivId: pwcIntent.arxivId, mode: "paper" });
  assert.equal(pwcUrl, "https://paperswithcode.co/papers/2510.03215");
  const pwcChatUrl = buildPapersWithCodeUrl({
    query: pwcIntent.query,
    arxivId: pwcIntent.arxivId,
    mode: "chat",
    prompt: "带我精读 @2510.03215",
  });
  assert.match(pwcChatUrl, /^https:\/\/paperswithcode\.co\/chat\?q=/);
  const pwcPdfUrl = buildPapersWithCodeUrl({ arxivId: pwcIntent.arxivId, mode: "pdf" });
  assert.equal(pwcPdfUrl, "https://paperswithcode.co/pdf/2510.03215");
  const pwcPrompt = buildPaperGuidedStudyPrompt({
    title: "Cache-To-Cache",
    query: pwcIntent.query,
    userPrompt: "带我学习一下这篇论文",
    attachmentPaths: ["/tmp/2510.03215v2.pdf"],
    papersWithCodeUrl: pwcUrl,
  });
  assert.match(pwcPrompt, /https:\/\/paperswithcode\.co\/papers\/2510\.03215/);
  assert.match(pwcPrompt, /@\/tmp\/2510\.03215v2\.pdf/);

  const tmpPwcHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-pwc-sig-"));
  try {
    const resolvedPaper = await resolveHubMentionUri("@paper:2510.03215", { baseHome: tmpPwcHome });
    assert.equal(resolvedPaper.ok, true);
    assert.equal(resolvedPaper.kind, "paper");
    assert.equal(resolvedPaper.papersWithCodeUrl, "https://paperswithcode.co/papers/2510.03215");
    assert.match(resolvedPaper.pwcChatUrl, /^https:\/\/paperswithcode\.co\/chat\?q=.*2510\.03215/);
    assert.equal(resolvedPaper.pwcPdfUrl, "https://paperswithcode.co/pdf/2510.03215");
    const sig = readPaperDeepReadSignal(tmpPwcHome);
    assert.equal(sig?.papersWithCodeUrl, resolvedPaper.papersWithCodeUrl);
    assert.equal(sig?.pwcChatUrl, resolvedPaper.pwcChatUrl);
    writePaperDeepReadSignal(tmpPwcHome, { query: "Attention Is All You Need" });
    assert.match(readPaperDeepReadSignal(tmpPwcHome)?.papersWithCodeUrl || "", /https:\/\/paperswithcode\.co\/papers\?q=Attention/);
  } finally {
    fs.rmSync(tmpPwcHome, { recursive: true, force: true });
  }

  const clientCode = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  assert.match(clientCode, /\[data-right-sidebar-panel\]\s+\.truncate[\s\S]*?line-height:\s*1\.48\s*!important/);
  assert.match(clientCode, /delete rightPanel\.dataset\.mhhHideNativeVault/);
  assert.match(clientCode, /#mhh-orca-briefing-edge-cue/);
  assert.match(clientCode, /#mhh-orca-vault-deck\.is-open/);
  assert.match(clientCode, /function deliverDeepReadPromptToMainStage\(/);
  assert.match(clientCode, /bindNativeVaultRowInterception/);
  assert.match(clientCode, /__mhhBoundBoardJumpCapture/);
  assert.match(clientCode, /mhh-ti-demand-orchestrator/);
  assert.match(clientCode, /forkParallelSessionFromPrompt/);
  assert.match(clientCode, /returnToOrcaWorkspacesSurface\(\{\s*closeBoardIfOpen:\s*true\s*\}\)/);
  assert.match(clientCode, /mhh-orca-turn-diff-hover-card/);
  assert.doesNotMatch(clientCode, /mhh-orca-overview-popover/);
  assert.match(clientCode, /restoreTextareaFocusNonDisruptive/);
  assert.match(clientCode, /activeInspectorPatchSameSessionFn/);
  assert.match(clientCode, /PRISM_ALPHA_LEVELS\s*=\s*28/);
  assert.match(clientCode, /launchPapersWithCodeClosedLoop/);
  assert.match(clientCode, /resolveProjectLabelForVisibleRows/);
});

test("v2.7.0 multi-vendor synced attachments gallery, Center-Workspace Overview anchoring, and Rust Core (N-API + shared mhh-core Unix Socket daemon)", async (t) => {
  const { buildOrcaConversationOpenPayload } = require("../../orca/host/orcaSessionHistory");
  const rustBridge = require("../../src/core/rustBridge");
  const { diffLineArrays } = require("../../src/core/universalDocumentDiff");

  // 1) Multi-vendor attachment sync across Antigravity (record.media + <ADDITIONAL_METADATA>), Codex (payload.images + input_image), and Claude (image blocks)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v270-rust-att-"));
  const spawnedPids = new Set();
  t.after(() => {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const img1 = path.join(tmpHome, "shot-1.png");
  const img2 = path.join(tmpHome, "shot-2.jpg");
  const img3 = path.join(tmpHome, "shot-3.webp");
  fs.writeFileSync(img1, "PNG_FAKE_1");
  fs.writeFileSync(img2, "JPG_FAKE_2");
  fs.writeFileSync(img3, "WEBP_FAKE_3");

  // 1a) Antigravity transcript.jsonl with record.media + <ADDITIONAL_METADATA>
  const agyDir = path.join(tmpHome, ".gemini", "antigravity", "brain", "fe53cfb3-1111-2222-3333-444455556666", ".system_generated", "logs");
  fs.mkdirSync(agyDir, { recursive: true });
  const agyTranscript = path.join(agyDir, "transcript.jsonl");
  fs.writeFileSync(
    agyTranscript,
    [
      JSON.stringify({
        type: "USER_INPUT",
        timestamp: "2026-12-22T01:00:00.000Z",
        content: `<USER_REQUEST>\nSync attachments into Orca bubbles\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 file:\n- ${img2}\n</ADDITIONAL_METADATA>`,
        media: [{ mime_type: "image/png", uri: img1 }],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-22T01:00:05.000Z",
        thought: "Inspecting multi-vendor attachments",
        content: "Attachments synced cleanly.",
      }),
    ].join("\n") + "\n"
  );

  const agyPayload = buildOrcaConversationOpenPayload(
    {
      id: "fe53cfb3-1111-2222-3333-444455556666",
      harness: "antigravity",
      title: "Attachment Sync Test",
      filePath: agyTranscript,
      projectPath: tmpHome,
    },
    { baseHome: tmpHome }
  );
  assert.equal(agyPayload.turns.length, 2);
  assert.equal(agyPayload.turns[0].role, "user");
  assert.equal(Array.isArray(agyPayload.turns[0].attachments), true);
  assert.equal(agyPayload.turns[0].attachments.length, 2);
  assert.equal(agyPayload.turns[0].attachments[0].path, img1);
  assert.equal(agyPayload.turns[0].attachments[0].isImage, true);
  assert.equal(agyPayload.turns[0].attachments[1].path, img2);

  // 1b) Codex rollout-*.jsonl with payload.images and input_image blocks
  const codexLog = path.join(tmpHome, "rollout-2026-12-22T01-00-00-codexatt.jsonl");
  fs.writeFileSync(
    codexLog,
    [
      JSON.stringify({
        timestamp: "2026-12-22T01:01:00.000Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Review screenshot gallery",
          images: [img1],
          local_images: [img3],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T01:01:03.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "Gallery verified." },
      }),
    ].join("\n") + "\n"
  );
  const codexPayload = buildOrcaConversationOpenPayload(
    {
      id: "codexatt",
      harness: "codex",
      title: "Codex Gallery",
      filePath: codexLog,
      projectPath: tmpHome,
    },
    { baseHome: tmpHome }
  );
  assert.equal(codexPayload.turns[0].attachments.length, 2);
  assert.equal(codexPayload.turns[0].attachments[0].path, img1);
  assert.equal(codexPayload.turns[0].attachments[1].path, img3);

  // 1c) Claude projects/*.jsonl with image source blocks
  const claudeLog = path.join(tmpHome, "claude-att.jsonl");
  fs.writeFileSync(
    claudeLog,
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-22T01:02:00.000Z",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "path", path: img2, media_type: "image/jpeg" } },
            { type: "text", text: "Check Claude image sync" },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-22T01:02:04.000Z",
        message: { id: "msg_c1", role: "assistant", content: [{ type: "text", text: "Synced." }] },
      }),
    ].join("\n") + "\n"
  );
  const claudePayload = buildOrcaConversationOpenPayload(
    {
      id: "claude-att",
      harness: "claude",
      title: "Claude Gallery",
      filePath: claudeLog,
      projectPath: tmpHome,
    },
    { baseHome: tmpHome }
  );
  assert.equal(claudePayload.turns[0].attachments.length, 1);
  assert.equal(claudePayload.turns[0].attachments[0].path, img2);

  // 2) Screenshot 2 & Screenshot 3 UI structure contracts in orcaPrismClient.js
  const clientCode = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  // Screenshot 2: 68x68px rounded-12px square thumbnail tile mounted BEFORE bubble (`insertAfterAnchor(strip, ...)` before `insertAfterAnchor(bubble, strip || ...)`)
  assert.match(clientCode, /\.mhh-turn-att-card\.is-image-tile\s*\{[\s\S]*?width:\s*68px[\s\S]*?height:\s*68px[\s\S]*?border-radius:\s*12px/);
  const stripMountIdx = clientCode.indexOf("insertAfterAnchor(strip, cot || roleLbl);");
  const bubbleMountIdx = clientCode.indexOf(
    "insertAfterAnchor(bubble, strip || cot || roleLbl);",
    stripMountIdx > 0 ? stripMountIdx - 20 : 0
  );
  assert.ok(
    stripMountIdx > 0 && bubbleMountIdx > stripMountIdx,
    "Attachment thumbnail strip must render directly ABOVE the user message bubble"
  );
  // Screenshot 3 -> v2.8.2 Just-in-Time Floating Turn Diff Hover Card mounted strictly inside threadInspector (Center Workspace) with position: absolute
  assert.match(clientCode, /#mhh-orca-turn-diff-hover-card\s*\{[\s\S]*?position:\s*absolute;/);
  assert.match(clientCode, /threadInspector\.appendChild\(turnDiffHoverCardEl\)/);

  // 3) Phase 2 (Rust Universal Binary N-API) + Phase 1 (Shared Single-Instance mhh-core Unix Socket Daemon)
  if (process.platform === "darwin") {
    assert.equal(rustBridge.isNativeRustLoaded(), true, "Universal Binary mhh_napi.node must load in-process");
    const info = rustBridge.getNativeEngineInfo();
    assert.equal(info?.ok, true);
    assert.equal(info?.backend, "rust-napi");

    // Verify native Myers/LCS + CJK inline-token diff matches JS fallback 1:1
    const oldLines = ["架构：Node 单线程扫描", "常驻内存：120MB", "双端共享：否"];
    const newLines = ["架构：Rust 零拷贝核心引擎", "常驻内存：1.7MB", "双端共享：否"];
    const nativeDiff = diffLineArrays(oldLines, newLines, 1, 1);
    process.env.MHH_DISABLE_RUST = "1";
    let jsDiff;
    try {
      jsDiff = diffLineArrays(oldLines, newLines, 1, 1);
    } finally {
      delete process.env.MHH_DISABLE_RUST;
    }
    assert.deepEqual(nativeDiff, jsDiff, "Rust native Myers/CJK diff must be 100% structurally identical to JS fallback");

    // Verify subagent prefix scan via Rust engine
    const subLogDir = path.join(
      tmpHome,
      ".gemini",
      "antigravity",
      "brain",
      "a1b2c3d4-9999-8888-7777-666655554444",
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(subLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(subLogDir, "transcript.jsonl"),
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "[Message] timestamp=2026-12-22T00:00:00Z sender=fe53cfb3-a772-439e-9366-3953d2a29ed0\nSubagent task",
      }) + "\n"
    );
    const prefixes = rustBridge.collectSubagentPrefixes(tmpHome);
    assert.ok(prefixes.includes("a1b2c3d4"));

    // Verify Phase 1 shared Unix Domain Socket daemon: concurrent VS Code + Orca launches share ONE single <15MB Rust process!
    const sockPath = path.join(tmpHome, "mhh-shared.sock");
    const [vscodeBoot, orcaBoot] = await Promise.all([
      rustBridge.ensureRustCoreDaemon({ baseHome: tmpHome, socketPath: sockPath, allowInTest: true }),
      rustBridge.ensureRustCoreDaemon({ baseHome: tmpHome, socketPath: sockPath, allowInTest: true }),
    ]);
    assert.equal(vscodeBoot.ok, true);
    assert.equal(orcaBoot.ok, true);
    if (vscodeBoot.stats?.pid) spawnedPids.add(vscodeBoot.stats.pid);
    if (orcaBoot.stats?.pid) spawnedPids.add(orcaBoot.stats.pid);
    assert.equal(
      vscodeBoot.stats.pid,
      orcaBoot.stats.pid,
      "VS Code and Orca must share the exact same single mhh-core Rust daemon PID"
    );
    assert.ok(
      vscodeBoot.stats.rssBytes > 0 && vscodeBoot.stats.rssBytes < 15 * 1024 * 1024,
      `Expected mhh-core RSS < 15MB, got ${(vscodeBoot.stats.rssBytes / (1024 * 1024)).toFixed(2)}MB`
    );

    const [rpcSubs, rpcTail, rpcTrim] = await Promise.all([
      rustBridge.queryRustDaemon("collect_subagents", { baseHome: tmpHome }, { socketPath: sockPath }),
      rustBridge.queryRustDaemon("read_tail", { path: agyTranscript, maxBytes: 42 }, { socketPath: sockPath }),
      rustBridge.queryRustDaemon("trim_caches", {}, { socketPath: sockPath }),
    ]);
    assert.ok(Array.isArray(rpcSubs) && rpcSubs.includes("a1b2c3d4"));
    assert.match(rpcTail, /Attachments synced cleanly/);
    assert.equal(rpcTrim.ok, true);

    // 4) Verify Rust ontology reconciler heals Orca ai-vault (removes Unknown location subagents, remaps moved folders, fixes # Conversation Context titles) and ingests Orca agent-session-domain.db
    const { DatabaseSync } = require("node:sqlite");
    const orcaAppDir = path.join(tmpHome, "Library", "Application Support", "Orca");
    const vaultDir = path.join(orcaAppDir, "ai-vault");
    fs.mkdirSync(vaultDir, { recursive: true });
    const canonicalProjDir = path.join(tmpHome, "Projects", "静水流深");
    fs.mkdirSync(canonicalProjDir, { recursive: true });

    const domainDb = new DatabaseSync(path.join(orcaAppDir, "agent-session-domain.db"));
    domainDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
      CREATE TABLE journal_ended_turn_counts (session_id TEXT, epoch TEXT, count INTEGER);
      CREATE TABLE journal_items (session_id TEXT, ordinal INTEGER, hidden INTEGER, subagent_row INTEGER, message_role TEXT, prompt TEXT, assistant_prose TEXT);
    `);
    domainDb
      .prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)")
      .run(
        "f4343e89-6a1e-4e6b-95cc-39bb609c1c27",
        "",
        JSON.stringify({
          provider: "antigravity",
          conversationName: "AI Model Task Delegation Strategy",
          location: { workspaceId: `03c6be30::${canonicalProjDir}::workspace:8a86` },
          updatedAt: 1797875451818,
          lastTurn: { state: "done", prompt: "Design multi-agent delegation", reply: "Delegation strategy ready." },
        })
      );
    domainDb.prepare("INSERT INTO journal_ended_turn_counts VALUES (?, ?, ?)").run("f4343e89-6a1e-4e6b-95cc-39bb609c1c27", "e1", 1);
    domainDb.close();

    const ingested = rustBridge.readOrcaDomainSessions(tmpHome);
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].title, "AI Model Task Delegation Strategy");
    assert.equal(ingested[0].projectPath, canonicalProjDir);
    const ingestedTurns = rustBridge.readOrcaDomainSessionTurns(tmpHome, "orca-f4343e89-6a1e-4e6b-95cc-39bb609c1c27");
    assert.equal(ingestedTurns.length, 2);
    assert.equal(ingestedTurns[0].body, "Design multi-agent delegation");

    const searchDb = new DatabaseSync(path.join(vaultDir, "session-search.sqlite"));
    searchDb.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('index_generation', '1');
      CREATE TABLE sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, session_id TEXT NOT NULL, file_path TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT, cwd_key TEXT, updated_at TEXT, message_count INTEGER NOT NULL DEFAULT 0, resume_command TEXT NOT NULL);
    `);
    const insVault = searchDb.prepare("INSERT INTO sessions (agent, session_id, file_path, title, cwd, cwd_key, updated_at, message_count, resume_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    // Subagent spam row under Unknown location (cwd = null)
    insVault.run("antigravity", "a1b2c3d4-9999-8888", "/tmp/sub.jsonl", "Antigravity a1b2c3d4", null, null, "2026-12-22", 1, "agy");
    // Polluted continuation title + stale moved Desktop/静水流深 cwd
    insVault.run("antigravity", "48398d21-eeee-ffff", "/tmp/main.jsonl", "# Conversation Context (Organize)", "/nonexistent/Desktop/静水流深", "/nonexistent/Desktop/静水流深", "2026-12-22", 12, "agy");
    searchDb.close();

    const recon = rustBridge.reconcileEcosystemDatabases({
      baseHome: tmpHome,
      healAgySummaries: false,
      subagentPrefixes: ["a1b2c3d4"],
      projects: [{ path: canonicalProjDir, name: "静水流深" }],
      sessions: [{ id: "48398d21-eeee-ffff", harness: "antigravity", title: "Organize Master Proposal", projectPath: canonicalProjDir }],
    });
    assert.equal(recon.ok, true);
    assert.equal(recon.vaultDeleted, 1);
    assert.ok(recon.vaultUpdated >= 1);

    const verifyVault = new DatabaseSync(path.join(vaultDir, "session-search.sqlite"), { readOnly: true });
    const remaining = verifyVault.prepare("SELECT session_id, title, cwd FROM sessions").all();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].title, "Organize Master Proposal");
    assert.equal(remaining[0].cwd, canonicalProjDir);
    verifyVault.close();
  }

  // 5) Verify zero hidden passthrough layer, Line-1-first continuation envelope, and Workspace Board capture jump
  const { parseContextEnvelopeMeta } = require("../../src/core/sessionRecords");
  const envParsed = parseContextEnvelopeMeta(
    '修复工作区板点击跳回\n\n<prior_conversation_context origin="Coding-Multi-Harness Hub">\nUser: hi\n</prior_conversation_context>'
  );
  assert.equal(envParsed.isContextEnvelope, true);
  assert.equal(envParsed.prompt, "修复工作区板点击跳回");
  assert.equal(envParsed.continuedFrom, "Coding-Multi-Harness Hub");
  assert.doesNotMatch(clientCode, /mhh-wb-workflow-pill\s*\{/);
  assert.match(clientCode, /mhh-ti-concurrent-bar/);
});

test("v2.7.1 3-column spatial alignment, SVG bounds, line-clamp containment, orcaRepoId hierarchy, and fixed-slot Workspace Board safety", () => {
  const clientCode = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  const hostCode = fs.readFileSync(path.join(__dirname, "../../orca/host/embeddedPrismHost.js"), "utf8");

  // 1) Intrinsic 14x14 SVG dimensions + .mhh-ut-fold-icons CSS bounds + translucent fit-content frosted-glass fold capsule
  assert.match(clientCode, /<svg class="mhh-oem-svg" width="14" height="14"/);
  assert.match(clientCode, /\.mhh-ut-fold-icons\s+svg\s*\{[^}]*width:\s*12px\s*!important/);
  assert.match(clientCode, /\.mhh-ut-fold-pill\s*\{[^}]*display:\s*inline-flex[^}]*width:\s*fit-content/);
  assert.doesNotMatch(clientCode, /html\.light\s+\.mhh-ut-fold-pill\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.72\)/);

  // 2) Active 3D Pixel Prism pill containment inside .mhh-ut-wt-card & built-in Orca purple Sparkles fallback
  assert.match(clientCode, /\.mhh-ut-children\s*\{[\s\S]*?max-width:\s*calc\(100%\s*-\s*11px\)/);
  assert.match(clientCode, /low\s*===\s*"orca"[\s\S]*?LUCIDE_FALLBACK_PATHS\.sparkles/);

  // 3) Right-Sidebar line-clamp-1 / line-clamp-2 must enforce overflow: hidden without any overflow: visible override on font-medium
  assert.match(clientCode, /\[data-right-sidebar-panel\]\s+\.line-clamp-1\s*\{[\s\S]*?overflow:\s*hidden\s*!important[\s\S]*?max-height:\s*21px\s*!important/);
  assert.doesNotMatch(clientCode, /\[data-right-sidebar-panel\]\s+\[class\*="font-medium"\]\s*\{[\s\S]*?overflow:\s*visible\s*!important/);

  // 4) Virtualized ai-vault detects all non-row group headers (not only .sticky) and Workspace Board preserves fixed virtual slot height
  assert.match(clientCode, /!item\.classList\.contains\("ai-vault-session-row"\)/);
  assert.match(clientCode, /data-workspace-board-worktree-id/);
  assert.doesNotMatch(clientCode, /card\.appendChild\(box\);\s*\}\s*\}/);

  // 5) Canonical orcaWorkspaceId & orcaRepoId boundaries in embeddedPrismHost prevent worktree mis-nesting
  assert.match(hostCode, /orcaWsById\.get\(String\(ds\.orcaWorkspaceId\)\)/);
  assert.match(hostCode, /child\.orcaRepoId\s*&&\s*cand\.orcaRepoId\s*&&\s*child\.orcaRepoId\s*!==\s*cand\.orcaRepoId/);

  // 6) Universal Session Files deduplication & multi-level disambiguation (zero duplicate display names)
  const { disambiguateSessionFileEntries, isNoiseFilePath } = require("../../src/core/sessionFiles");
  assert.equal(isNoiseFilePath("/repo/rust/target/release/mhh-core", true), true);
  assert.equal(isNoiseFilePath("/repo/orca-plugin/panel/orcaPrismClient.js", true), true);
  const disambiguated = disambiguateSessionFileEntries(
    [
      { name: "lib.rs", path: "/repo/rust/crates/mhh-engine/src/lib.rs", kind: "edited" },
      { name: "lib.rs", path: "/repo/rust/crates/mhh-napi/src/lib.rs", kind: "edited" },
      { name: "Cargo.toml", path: "/repo/rust/Cargo.toml", kind: "edited" },
      { name: "Cargo.toml", path: "/repo/rust/crates/mhh-engine/Cargo.toml", kind: "edited" },
      { name: "Cargo.toml", path: "/repo/rust/crates/mhh-daemon/Cargo.toml", kind: "edited" },
      { name: "README.md", path: "/repo/README.md", kind: "edited" },
      { name: "README.md", path: "/external-orca-export/README.md", kind: "edited" },
    ],
    "/repo"
  );
  assert.equal(disambiguated.filter((e) => e.path.endsWith("README.md")).length, 1);
  const uniqueDisplayNames = new Set(disambiguated.map((e) => e.name));
  assert.equal(uniqueDisplayNames.size, disambiguated.length);
  assert.equal(uniqueDisplayNames.has("mhh-engine/lib.rs"), true);
  assert.equal(uniqueDisplayNames.has("mhh-napi/lib.rs"), true);

  // 7) Repository hygiene: zero duplicate JS/CSS/JSON/MD/PNG/SVG/Binary filenames across non-Cargo directories
  const seenNonCargoBasenames = new Map();
  for (const dir of ["src", "media", "scripts", "themes", "orca", "native", "docs"]) {
    for (const ent of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (!ent.isFile() || ent.name === ".DS_Store") continue;
      const rel = path.relative(ROOT, path.join(ent.parentPath, ent.name));
      assert.equal(
        seenNonCargoBasenames.has(ent.name),
        false,
        `Duplicate filename "${ent.name}" at ${rel} and ${seenNonCargoBasenames.get(ent.name)}`
      );
      seenNonCargoBasenames.set(ent.name, rel);
    }
  }
});

test("v2.8.0 Rust Local Intelligence Omni-Search, Stem-Cell Evolution Engine, Standalone/Container attribution, 3D Memory Prism, Neural Duplex Voice ABI, and Full-State Breathing Light", async (t) => {
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { startEmbeddedOrcaPrism } = require("../../orca/host/embeddedPrismHost");
  const { isTooBroadDir } = require("../../src/core/workspacePaths");
  const rustBridge = require("../../src/core/rustBridge");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-v280-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(baseHome, "Documents", "Orca", "Projects", "demo-app");
  fs.mkdirSync(path.join(projDir, "src"), { recursive: true });

  // 1) Broad container paths (`~/Documents/Orca`, `~/Documents/Orca/Projects`, `~/Developer`) must never become project buckets
  assert.equal(isTooBroadDir(path.join(baseHome, "Documents", "Orca"), baseHome), true);
  assert.equal(isTooBroadDir(path.join(baseHome, "Documents", "Orca", "Projects"), baseHome), true);
  assert.equal(isTooBroadDir(projDir, baseHome), false);

  // Seed project memory + source code + conversation transcript for Rust Omni-Search & Stem-Cell Evolution
  fs.writeFileSync(
    path.join(projDir, "SHARED_MEMORY.md"),
    "# Shared Memory\n\n- Decision: Use Rust regenerative stem-cell kernels for sub-millisecond indexing.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(projDir, "package.json"),
    JSON.stringify({ name: "demo-app", engines: { vscode: "^1.96.0" } }, null, 2),
    "utf8"
  );
  const hotJsFile = path.join(projDir, "src", "heavyIndexer.js");
  fs.writeFileSync(
    hotJsFile,
    [
      '"use strict";',
      "const fs = require('node:fs');",
      "export function computeQuantumPrismRank(records) {",
      "  const raw = fs.readFileSync('/tmp/data.jsonl', 'utf8');",
      "  return JSON.parse(raw).length + records.length;",
      "}",
    ].join("\n"),
    "utf8"
  );

  // Seed a standalone Codex chat in `state_5.sqlite` whose ambient cwd was `projDir` (like `润色PPT与文档表述`) with 0 repo edits,
  // AND even simulate Orca `agent-session-domain.db` recording a view under `projDir` -> must still stay Standalone!
  const { DatabaseSync } = require("node:sqlite");
  const codexSessDir = path.join(baseHome, ".codex", "sessions", "2026", "12", "22");
  fs.mkdirSync(codexSessDir, { recursive: true });
  const standaloneCodexId = "01a25df1-1111-4222-8333-444455556666";
  const codexRollout = path.join(codexSessDir, `rollout-2026-12-22T10-00-00-${standaloneCodexId}.jsonl`);
  fs.writeFileSync(
    codexRollout,
    [
      JSON.stringify({
        timestamp: "2026-12-22T10:00:00Z",
        type: "session_meta",
        payload: { id: standaloneCodexId, cwd: projDir },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T10:00:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "润色PPT与文档表述，优化高管汇报语气" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T10:00:05Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "已为您整理三版精炼高管汇报措辞方案。" }],
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  const codexDb = new DatabaseSync(path.join(baseHome, ".codex", "state_5.sqlite"));
  codexDb.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER);
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      name TEXT,
      title TEXT,
      first_user_message TEXT,
      preview TEXT,
      cwd TEXT,
      model TEXT,
      project_id TEXT,
      is_pinned INTEGER DEFAULT 0,
      rollout_path TEXT,
      tokens_used INTEGER DEFAULT 0,
      recency_at_ms INTEGER,
      updated_at_ms INTEGER,
      created_at INTEGER,
      updated_at INTEGER,
      source TEXT,
      archived INTEGER DEFAULT 0
    );
  `);
  codexDb
    .prepare("INSERT INTO threads (id, rollout_path, created_at, updated_at, updated_at_ms, recency_at_ms, source, cwd, title, model, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)")
    .run(standaloneCodexId, codexRollout, 1797924000, 1797924005, 1797924005000, 1797924005000, "cli", projDir, "润色PPT与文档表述", "gpt-6.3-astra");
  codexDb.close();

  const orcaAppDir = path.join(baseHome, "Library", "Application Support", "orca");
  fs.mkdirSync(orcaAppDir, { recursive: true });
  const domainDb = new DatabaseSync(path.join(orcaAppDir, "agent-session-domain.db"));
  domainDb.exec(`
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
    CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE journal_ended_turn_counts (session_id TEXT, epoch TEXT, count INTEGER);
  `);
  domainDb
    .prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)")
    .run(
      "orca-tab-sess-1",
      standaloneCodexId,
      JSON.stringify({
        provider: "codex",
        conversationName: "润色PPT与文档表述",
        location: { workspaceId: `repo-1::${projDir}` },
        updatedAt: 1797924005000,
      })
    );
  domainDb.close();

  const mockOrca = {
    invoke: async (method) => {
      if (method === "workspace.list") {
        return { workspaces: [{ workspaceId: "ws-demo", path: projDir, label: "demo-app" }] };
      }
      if (method === "terminal.list") return { terminals: [] };
      return {};
    },
    events: { on: () => () => {} },
  };
  const controller = createOrcaHubController(mockOrca, { baseHome, allowOrcaCli: false });
  const prism = await startEmbeddedOrcaPrism({
    controller,
    pluginDir: PLUGIN_DIR,
    baseHome,
    autoAttach: false,
    autoPromptBareOrca: false,
    writePidRecord: false,
  });

  t.after(async () => {
    await prism.close();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Verify standalone Codex chat is classified in standaloneSessions, NOT adopted into demo-app
  const metaRes = await fetch(`${prism.gatewayOrigin}/meta?token=${encodeURIComponent(prism.token)}`);
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  const inStandalone = (meta.standaloneSessions || []).some((s) => s.id === standaloneCodexId);
  const inProj = (meta.projects || []).some((p) => (p.sessions || []).some((s) => s.id === standaloneCodexId));
  assert.equal(inStandalone, true, "Ambient-cwd standalone Codex session must appear in standaloneSessions");
  assert.equal(inProj, false, "Ambient-cwd standalone Codex session must never be adopted into project");

  // 2) Verify POST /omni-search (Rust Hybrid Omni-Search across Memory, Code Symbols/Lines & Deep Conversation Turns)
  const omniCodeRes = await fetch(`${prism.gatewayOrigin}/omni-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({
      query: "computeQuantumPrismRank",
      domain: "all",
      projects: [{ id: "p1", name: "demo-app", path: projDir }],
      sessions: [
        {
          id: standaloneCodexId,
          harness: "codex",
          title: "润色PPT与文档表述",
          filePath: codexRollout,
        },
      ],
    }),
  });
  assert.equal(omniCodeRes.status, 200);
  const omniCodeJson = await omniCodeRes.json();
  assert.equal(omniCodeJson.ok, true);
  assert.ok(omniCodeJson.hits.length >= 1);
  assert.equal(omniCodeJson.hits[0].domain, "code");
  assert.equal(omniCodeJson.hits[0].lineNumber, 3);
  assert.ok(Array.isArray(omniCodeJson.hits[0].previewLines) && omniCodeJson.hits[0].previewLines.length >= 3);

  const omniMemRes = await fetch(`${prism.gatewayOrigin}/omni-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({
      query: "regenerative stem-cell",
      domain: "memory",
      projects: [{ id: "p1", name: "demo-app", path: projDir }],
      sessions: [],
    }),
  });
  const omniMemJson = await omniMemRes.json();
  assert.equal(omniMemJson.ok, true);
  assert.ok(omniMemJson.hits.some((h) => h.domain === "memory" && h.filePath.endsWith("SHARED_MEMORY.md")));

  const omniTurnRes = await fetch(`${prism.gatewayOrigin}/omni-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({
      query: "高管汇报措辞",
      domain: "session",
      projects: [],
      sessions: [
        {
          id: standaloneCodexId,
          harness: "codex",
          title: "润色PPT与文档表述",
          filePath: codexRollout,
        },
      ],
    }),
  });
  const omniTurnJson = await omniTurnRes.json();
  assert.equal(omniTurnJson.ok, true);
  assert.ok(omniTurnJson.hits.some((h) => h.domain === "session" && h.sessionId === standaloneCodexId));

  // 3) Verify POST /save-local-file atomic jump-to-edit persistence & /Applications boundary protection
  const saveRes = await fetch(`${prism.gatewayOrigin}/save-local-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({ path: hotJsFile, content: '"use strict";\n// edited via omni-search\n' }),
  });
  assert.equal(saveRes.status, 200);
  assert.match(fs.readFileSync(hotJsFile, "utf8"), /edited via omni-search/);

  const forbiddenSave = await fetch(`${prism.gatewayOrigin}/save-local-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({ path: "/Applications/Orca.app/Contents/Info.plist", content: "nope" }),
  });
  assert.equal(forbiddenSave.status, 403);

  // 4) Verify POST /evolution-audit (Rust Stem-Cell Polyglot Architecture Vitality Engine)
  const evoRes = await fetch(`${prism.gatewayOrigin}/evolution-audit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mhh-Token": prism.token },
    body: JSON.stringify({ projectPath: projDir }),
  });
  assert.equal(evoRes.status, 200);
  const evoJson = await evoRes.json();
  assert.equal(evoJson.ok, true);
  assert.equal(typeof evoJson.vitalityScore, "number");
  assert.equal(Array.isArray(evoJson.stranglerPlan) && evoJson.stranglerPlan.length, 4);
  assert.equal(Array.isArray(evoJson.sevenTierCascade) && evoJson.sevenTierCascade.length, 7);
  assert.equal(rustBridge.isNativeRustLoaded(), true);

  // 5) Verify Frontend DOM/ABI invariants in orcaPrismClient.js
  const clientCode = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  assert.match(clientCode, /data-contextual-tour-target="sidebar-navigation"\]\s*\{\s*display:\s*none\s*!important/);
  assert.match(clientCode, /function onWindowPointerMoveForBriefing\(/);
  assert.match(clientCode, /function build3dRotatingMemoryPrismSvg\(/);
  assert.match(clientCode, /window\.api\.speech\.startDictation\(readyModelId,\s*null,\s*sid\)/);
  assert.match(clientCode, /window\.api\.speech\.feedAudio\(f32Copy,\s*voiceRuntime\.orcaSampleRate,\s*curSid\)/);
  assert.match(clientCode, /if\s*\(proj\.activityState\s*===\s*"running"\s*\|\|\s*hasStreamingChild\)/);
  assert.doesNotMatch(clientCode, /if\s*\(isCollapsed\s*&&\s*proj\.activityState\s*===\s*"running"\)/);
});

test("v2.8.1 real POSIX flock direct resume, live mid-stream text CoT + plan checklist, cross-IDE companion sync, and Dual-Column CoT/Changes + Copy/Scroll invariants", async (t) => {
  const { EventEmitter } = require("node:events");
  const { spawn: nodeSpawn } = require("node:child_process");
  const rustBridge = require("../../src/core/rustBridge");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { ProviderRegistry } = require("../../src/providers/harnessProviderRegistry");
  const { buildLiveSessionOrchestration } = require("../../src/core/sessionMonitor");
  const { readInspectorLiveRuns } = require("../../src/core/companionTurnsStore");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-orca-v281-"));
  const baseHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "workspace-sync");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "app.js"), "const x = 1;\nconst y = 2;\n", "utf8");

  const agySid = "11111111-2222-4333-8444-555555555555";
  const presenceDir = path.join(baseHome, ".gemini", "antigravity", "presence");
  const tLogDir = path.join(baseHome, ".gemini", "antigravity", "brain", agySid, ".system_generated", "logs");
  fs.mkdirSync(presenceDir, { recursive: true });
  fs.mkdirSync(tLogDir, { recursive: true });

  const tLogPath = path.join(tLogDir, "transcript.jsonl");
  fs.writeFileSync(
    tLogPath,
    JSON.stringify({
      type: "USER_INPUT",
      step_index: 0,
      content: `Initial workspace check in ${projDir}/app.js`,
      created_at: new Date(Date.now() - 60000).toISOString(),
    }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "Initial historical thought.",
        content: "Workspace looks ready.",
        created_at: new Date(Date.now() - 55000).toISOString(),
      }) +
      "\n",
    "utf8"
  );

  // 1) Create a stale 0-byte `.lock` file (just like Antigravity leaves on disk after closing a window)
  const staleLockFile = path.join(presenceDir, `${agySid}.lock`);
  fs.writeFileSync(staleLockFile, "", "utf8");
  assert.equal(
    rustBridge.isFileFlockHeld(staleLockFile, { baseHome }),
    false,
    "0-byte unlocked presence lock file must NOT report flock held"
  );

  // Hold an active POSIX flock via Python fcntl in a helper process and confirm `isFileFlockHeld === true`
  const holder = nodeSpawn(
    "python3",
    [
      "-c",
      `import fcntl, sys, time\nf = open(sys.argv[1], "r+")\nfcntl.flock(f.fileno(), fcntl.LOCK_EX)\nsys.stdout.write("LOCKED\\n")\nsys.stdout.flush()\ntime.sleep(10)\n`,
      staleLockFile,
    ],
    { stdio: ["ignore", "pipe", "ignore"] }
  );
  await new Promise((resolve) => {
    holder.stdout.on("data", (d) => {
      if (String(d).includes("LOCKED")) resolve();
    });
  });
  assert.equal(
    rustBridge.isFileFlockHeld(staleLockFile, { baseHome }),
    true,
    "Actively flock-held presence file MUST report flock held"
  );
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.on("close", resolve));
  assert.equal(
    rustBridge.isFileFlockHeld(staleLockFile, { baseHome }),
    false,
    "Once holder exits, POSIX flock probe must immediately return false even though .lock file still exists"
  );

  // 2) Verify unlocked stale `.lock` triggers real `--resume <agySid>` + `--print-timeout 0` AND streams live text thoughts + checklist mid-turn BEFORE process exit
  const capturedSpawns = [];
  const streamPackets = [];
  let pendingProc = null;

  const fakeSession = {
    id: agySid,
    harness: "antigravity",
    title: "Cross-IDE Sync Test",
    projectId: "proj-sync",
    projectName: "workspace-sync",
    projectPath: projDir,
    filePath: tLogPath,
    belongsToRealProject: true,
    updatedAt: Date.now() - 55000,
    files: [{ path: path.join(projDir, "app.js"), kind: "edited" }],
  };

  const controller = createOrcaHubController(
    {
      api: { major: 1, minor: 10 },
      log: () => {},
      panels: { handle() {}, post() {} },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => true, call: async () => null },
    },
    {
      baseHome,
      allowOrcaCli: false,
      enableEmbeddedPrism: false,
      registry: {
        loadAll: () => ({
          projects: [
            {
              id: "proj-sync",
              name: "workspace-sync",
              path: projDir,
              harnesses: ["antigravity"],
              sessions: [fakeSession],
            },
          ],
          standaloneSessions: [],
          sessions: [fakeSession],
          counts: { all: 1, antigravity: 1, codex: 0, claude: 0 },
          projectCounts: { all: 1 },
          activityCounts: { running: 0, needsYou: 0 },
        }),
        invalidateAll() {},
        get: () => ({ resolveCliBinary: () => "" }),
      },
      spawnInspectorProcess: (bin, args) => {
        capturedSpawns.push({ bin, args });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        pendingProc = proc;
        return proc;
      },
    }
  );
  const unsub = controller.subscribeBroadcast((ev, payload) => {
    if (ev === "orca.inspectorStream") streamPackets.push(payload);
  });

  t.after(() => {
    unsub();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await controller.handleSidebarMessage({
    type: "sendInspectorTurn",
    requestId: "req-v281-live",
    sourceHarness: "antigravity",
    sessionId: agySid,
    targetHarness: "antigravity",
    projectPath: projDir,
    filePath: tLogPath,
    prompt: "Stream thoughts and edit app.js",
    displayPrompt: "Stream thoughts and edit app.js",
  });

  assert.equal(capturedSpawns.length, 1);
  assert.ok(
    capturedSpawns[0].args.includes("--resume") && capturedSpawns[0].args.includes(agySid),
    "Stale 0-byte presence lock must NOT block native --resume"
  );
  const ptIdx = capturedSpawns[0].args.indexOf("--print-timeout");
  assert.ok(ptIdx >= 0 && capturedSpawns[0].args[ptIdx + 1] === "0", "agy must receive --print-timeout 0");

  // While process is still running (ZERO close event, ZERO stdout thoughts), write live thoughts + edit_file + update_steps to transcript.jsonl
  const nowIso = new Date().toISOString();
  fs.appendFileSync(
    tLogPath,
    [
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 2,
        content: "Stream thoughts and edit app.js",
        created_at: nowIso,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        thinking: "First live reasoning paragraph streamed while model is still thinking.",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: [
                { title: "Inspect sync flow", status: "done" },
                { title: "Patch app.js live", status: "in_progress" },
              ],
            },
          },
          {
            name: "edit_file",
            args: {
              Path: path.join(projDir, "app.js"),
              Target: "const y = 2;",
              Replacement: "const y = 42;\nconst z = 99;",
            },
          },
        ],
        created_at: nowIso,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        thinking: "Second live reasoning paragraph verifying edit delta.",
        created_at: nowIso,
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Wait ~850ms for the 650ms live trajectory harvester to fire while process is still open
  await new Promise((r) => setTimeout(r, 900));

  const midStreamDeltas = streamPackets.filter((p) => p.requestId === "req-v281-live" && p.phase === "delta");
  assert.ok(midStreamDeltas.length >= 1, "Must emit live mid-stream CoT delta BEFORE child process exits");
  const latestMid = midStreamDeltas[midStreamDeltas.length - 1];
  assert.equal(latestMid.thoughts.length, 2, "Both live prose thoughts must stream before process close");
  assert.match(latestMid.thoughts[0], /First live reasoning paragraph/);
  assert.match(latestMid.thoughts[1], /Second live reasoning paragraph/);
  assert.equal(latestMid.checklist.length, 2, "Live update_steps plan checklist must stream mid-turn");
  const editTool = latestMid.tools.find((tl) => tl.name === "edit_file");
  assert.ok(editTool && editTool.isEdit === true && editTool.added === 2 && editTool.deleted === 1);

  // 3) Verify cross-IDE live-run & ProviderRegistry / SessionMonitor sync while turn is still in flight
  const liveRunsNow = readInspectorLiveRuns(baseHome);
  assert.ok(liveRunsNow[`antigravity:${agySid}`], "Active Orca turn must publish live run state for VS Code");
  const vsRegistry = new ProviderRegistry(undefined, { baseHome });
  const vsSnapRunning = vsRegistry.loadAll();
  const syncedAgyRunning = vsSnapRunning.sessions.find((s) => s.id === agySid);
  assert.ok(syncedAgyRunning);
  assert.equal(syncedAgyRunning.activityState, "running", "VS Code ProviderRegistry must immediately see Orca turn as running");
  const liveOrch = buildLiveSessionOrchestration({
    session: syncedAgyRunning,
    allSessions: vsSnapRunning.sessions,
    workspacePath: projDir,
    baseHome,
  });
  assert.equal(liveOrch.checklist.length, 2, "VS Code SessionMonitor must receive live Orca checklist");

  // Complete the turn cleanly
  pendingProc.stdout.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        event: "result",
        result: { conversation_id: agySid, status: "SUCCESS", response: "Completed live dual-column update." },
      }) + "\n"
    )
  );
  pendingProc.emit("close", 0);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(
    readInspectorLiveRuns(baseHome)[`antigravity:${agySid}`],
    undefined,
    "Live run record must clear cleanly on turn completion"
  );

  // 4) Verify workerCore & orcaPrismClient v2.8.1 source invariants
  const workerSrc = fs.readFileSync(path.join(__dirname, "../../orca/host/workerCore.js"), "utf8");
  assert.doesNotMatch(workerSrc, /timed out after 180s without output/);
  assert.match(workerSrc, /"--print-timeout",\s*"0"/);
  assert.match(workerSrc, /isFileFlockHeld\(lockFile/);

  const clientSrc = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  assert.match(clientSrc, /function syncTurnDomElement\(/);
  assert.match(clientSrc, /mhh-ti-cot-dual/);
  assert.match(clientSrc, /\.mhh-ti-cot\.is-expanded\s+\.mhh-ti-cot-diff-pill\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(clientSrc, /const historicalChecklist = !isLiveFrontier \? turnChecklist : \[\];/);
  assert.match(clientSrc, /const runningSubagents = subagents\.filter\(\(x\)\s*=>\s*x\s*&&\s*x\.status\s*===\s*"running"\);/);
  assert.match(clientSrc, /quietRuntimeBtn\.dataset\.composerAction\s*=\s*"runtime-target"/);
  assert.match(clientSrc, /worktreeTopBtn\.dataset\.composerAction\s*=\s*"worktree-picker"/);
  assert.match(clientSrc, /cardTopStrip\.append\(worktreeTopBtn,\s*quietRuntimeBtn\)/);
  assert.match(clientSrc, /quietPermBtn\.dataset\.composerAction\s*=\s*"permission-mode"/);
  assert.match(clientSrc, /toolsLeft\.append\([\s\S]*?quietPermBtn,[\s\S]*?quietFilesBtn,[\s\S]*?quietMemBtn,[\s\S]*?quietTermBtn[\s\S]*?\);/);
  assert.match(clientSrc, /function bindResilientLocalImage\(/);
  assert.match(clientSrc, /window\.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__\s*=\s*function/);
  assert.match(clientSrc, /mhh-tess-vortex/);
  assert.match(clientSrc, /mhh-tess-flow-line/);
  assert.match(clientSrc, /mhh-tess-s10/);
  assert.match(clientSrc, /mhh-tess-m6/);
  assert.match(clientSrc, /<span>Mem\.<\/span>/);
  assert.match(clientSrc, /quietTermBtn\.className = `mhh-ti-quiet-btn is-icon-only/);
  assert.doesNotMatch(clientSrc, /mhh-ti-changes-bar|mhh-orca-overview-popover/);
  assert.match(clientSrc, /mhh-ti-turn-actions/);
  assert.match(clientSrc, /copyBtn\.dataset\.turnAction\s*=\s*"copy"/);
  assert.match(clientSrc, /"prewarmInspectorTurn"/);
  assert.match(clientSrc, /type:\s*"releaseWarmInspectorTurn"/);
  assert.match(workerSrc, /function normalizeInspectorPermissionMode\(/);
});

test("v2.8.4 single morphing action button, top worktree+runtime strip, orphan stream recovery, toast deduplication, Projects + hover-reveal, and full-stack Orca session CRUD", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { execFileSync } = require("node:child_process");
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const { startEmbeddedOrcaPrism } = require("../../orca/host/embeddedPrismHost");
  const rustBridge = require("../../src/core/rustBridge");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-v284-"));
  const baseHome = path.join(tmpDir, "home");
  const projA = path.join(baseHome, "Documents", "Orca", "Projects", "alpha-repo");
  const projB = path.join(baseHome, "Documents", "Orca", "Projects", "beta-repo");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  // Initialize real git repo in projA to test createComposerWorktree end-to-end
  execFileSync("git", ["init", "-b", "main"], { cwd: projA, stdio: "ignore" });
  fs.writeFileSync(path.join(projA, "README.md"), "# Alpha\n", "utf8");
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "."], { cwd: projA, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { cwd: projA, stdio: "ignore" });

  const orcaAppDir = path.join(baseHome, "Library", "Application Support", "orca");
  const vaultDir = path.join(orcaAppDir, "ai-vault");
  fs.mkdirSync(vaultDir, { recursive: true });

  const domainDbPath = path.join(orcaAppDir, "agent-session-domain.db");
  const domainDb = new DatabaseSync(domainDbPath);
  domainDb.exec(`
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
    CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE journal_ended_turn_counts (session_id TEXT, epoch TEXT, count INTEGER);
    CREATE TABLE journal_items (session_id TEXT, ordinal INTEGER, hidden INTEGER, subagent_row INTEGER, message_role TEXT, prompt TEXT, assistant_prose TEXT);
  `);

  // 1) Stale 2-day-old empty 0-turn blank tab shells ("Codex Chat" / "Antigravity Chat") must be filtered automatically
  const staleBlankUuid = "75a3e44b-1edf-42f3-bd47-b03baf99f56b";
  domainDb
    .prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)")
    .run(
      staleBlankUuid,
      "",
      JSON.stringify({
        provider: "antigravity",
        conversationName: "",
        location: { workspaceId: `repo-a::${projA}` },
        updatedAt: Date.now() - 2 * 86400 * 1000,
      })
    );
  domainDb
    .prepare("INSERT INTO agent_session_tabs VALUES (?, ?, ?)")
    .run(`structured-agent-session-${staleBlankUuid}`, staleBlankUuid, 1);

  // 2) Real Orca-only Codex conversation (`orca-599dfa2f-...`) with turns — must support Rename, Pin, Move, and permanent Delete!
  const realOrcaCodexUuid = "599dfa2f-0662-4420-a574-0f60f31c954c";
  domainDb
    .prepare("INSERT INTO agent_session_records VALUES (?, ?, ?)")
    .run(
      realOrcaCodexUuid,
      "",
      JSON.stringify({
        provider: "codex",
        conversationName: "Codex Chat",
        location: { workspaceId: `repo-a::${projA}` },
        updatedAt: Date.now() - 3600 * 1000,
        lastTurn: { state: "running", prompt: "Audit Orca CRUD coupling", reply: "Audited." },
      })
    );
  domainDb
    .prepare("INSERT INTO agent_session_tabs VALUES (?, ?, ?)")
    .run(`structured-agent-session-${realOrcaCodexUuid}`, realOrcaCodexUuid, 2);
  domainDb.prepare("INSERT INTO journal_ended_turn_counts VALUES (?, ?, ?)").run(realOrcaCodexUuid, "e1", 1);
  domainDb.close();

  const searchDb = new DatabaseSync(path.join(vaultDir, "session-search.sqlite"));
  searchDb.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, session_id TEXT NOT NULL, file_path TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT, cwd_key TEXT, updated_at TEXT, message_count INTEGER NOT NULL DEFAULT 0, resume_command TEXT NOT NULL);
  `);
  searchDb
    .prepare("INSERT INTO sessions (agent, session_id, file_path, title, cwd, cwd_key, updated_at, message_count, resume_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("codex", realOrcaCodexUuid, `#orca-journal:${realOrcaCodexUuid}`, "Codex Chat", projA, projA, "2026-12-22", 2, "codex");
  searchDb.close();

  const domainList0 = rustBridge.readOrcaDomainSessions(baseHome);
  assert.equal(domainList0.some((s) => s.orcaSessionId === staleBlankUuid), false, "Stale 0-turn blank tab shells must not clutter tree");
  const codexHit0 = domainList0.find((s) => s.orcaSessionId === realOrcaCodexUuid);
  assert.ok(codexHit0, "Messaged Orca domain session must be ingested");
  assert.equal(codexHit0.activityState, "idle", "1-hour-old lastTurn.state=running must not falsely stay running forever");

  const mockOrca = {
    invoke: async (method) => {
      if (method === "workspace.list") {
        return {
          workspaces: [
            { workspaceId: `repo-a::${projA}`, repoId: "repo-a", path: projA, label: "alpha-repo" },
            { workspaceId: `repo-b::${projB}`, repoId: "repo-b", path: projB, label: "beta-repo" },
          ],
        };
      }
      if (method === "terminal.list") return { terminals: [] };
      return {};
    },
    events: { on: () => () => {} },
  };
  const controller = createOrcaHubController(mockOrca, { baseHome, allowOrcaCli: false });
  const prism = await startEmbeddedOrcaPrism({
    controller,
    pluginDir: PLUGIN_DIR,
    baseHome,
    autoAttach: false,
    autoPromptBareOrca: false,
    writePidRecord: false,
  });

  t.after(async () => {
    await prism.close();
    controller.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const orcaSid = `orca-${realOrcaCodexUuid}`;

  // CRUD Step A: Rename `orca-*` session
  const renRes = await controller.handleSidebarMessage({
    type: "renameSession",
    harness: "codex",
    sessionId: orcaSid,
    newTitle: "Refactored CRUD Pipeline",
  });
  assert.equal(renRes.domAction?.kind, "sessionRenamedInOrca");
  assert.equal(renRes.domAction?.newTitle, "Refactored CRUD Pipeline");

  // CRUD Step B: Pin `orca-*` session
  await controller.handleSidebarMessage({
    type: "togglePinSession",
    harness: "codex",
    sessionId: orcaSid,
    pinned: true,
  });

  // CRUD Step C: Move `orca-*` session to projB
  await controller.handleSidebarMessage({
    type: "moveSessionToProject",
    harness: "codex",
    sessionId: orcaSid,
    targetProjectPath: projB,
    targetProjectName: "beta-repo",
  });

  const metaAfterMove = await (
    await fetch(`${prism.gatewayOrigin}/meta?token=${encodeURIComponent(prism.token)}`)
  ).json();
  const betaProj = (metaAfterMove.projects || []).find((p) => p.path === projB);
  assert.ok(betaProj, "Target project beta-repo must exist in /meta");
  const movedSess = (betaProj.sessions || []).find((s) => s.id === orcaSid);
  assert.ok(movedSess, "Moved orca-* session must appear under beta-repo");
  assert.equal(movedSess.title, "Refactored CRUD Pipeline");
  assert.equal(movedSess.pinned, true);

  // CRUD Step D: Delete `orca-*` session permanently — must purge agent-session-domain.db, ai-vault, and tombstone so it NEVER resurrects
  const delRes = await controller.handleSidebarMessage({
    type: "confirmDeleteSession",
    harness: "codex",
    sessionId: orcaSid,
    title: "Refactored CRUD Pipeline",
  });
  assert.equal(delRes.domAction?.kind, "sessionDeletedInOrca");
  assert.ok(delRes.domAction?.orcaTabIds?.includes(`structured-agent-session-${realOrcaCodexUuid}`));

  const metaAfterDel = await (
    await fetch(`${prism.gatewayOrigin}/meta?token=${encodeURIComponent(prism.token)}`)
  ).json();
  const allRemainingIds = [
    ...(metaAfterDel.projects || []).flatMap((p) => (p.sessions || []).map((s) => s.id)),
    ...(metaAfterDel.standaloneSessions || []).map((s) => s.id),
  ];
  assert.equal(allRemainingIds.includes(orcaSid), false, "Deleted orca-* session must never resurrect in /meta");

  // Running-session follow-up check: enqueueSessionPrompt reports actuallyBusy=false when no backend run is alive
  const enqRes = await controller.handleSidebarMessage({
    type: "enqueueSessionPrompt",
    sessionKey: "antigravity:test-sess-1",
    harness: "antigravity",
    sessionId: "test-sess-1",
    projectPath: projA,
    prompt: "Follow-up prompt",
  });
  const enqMsg = (enqRes.messages || []).find((m) => m.type === "promptQueueUpdated");
  assert.equal(enqMsg?.actuallyBusy, false);

  // Composer Git Worktree creation check
  const wtRes = await controller.handleSidebarMessage({
    type: "createComposerWorktree",
    repoRoot: projA,
    branchName: "feat/composer-wt",
    harness: "codex",
    sessionKey: "codex:test-wt",
  });
  assert.equal(wtRes.domAction?.kind, "composerWorktreeCreated");
  assert.ok(fs.existsSync(wtRes.domAction.worktreePath), "Created Git worktree directory must exist on disk");

  // Client source contract checks for Screenshots 1, 3, 4, 5, 6
  const clientSrc = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  assert.match(clientSrc, /\[data-sidebar-section-header="projects"\]\s+button\[aria-label="New workspace"\]/);
  assert.match(clientSrc, /\.mhh-ti-stop-btn\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(clientSrc, /sendBtn\.dataset\.actionMode\s*=\s*"stop"/);
  assert.match(clientSrc, /sendBtn\.dataset\.actionMode\s*=\s*"queue"/);
  assert.match(clientSrc, /streamRecord\.settleOrphaned\(\)/);
  assert.match(clientSrc, /BACKGROUND_SILENT_RPC_TYPES/);
});

test("v2.8.6 global code review: image-only user turns, Rust depth>7 sibling search, queue/companion cleanup, and MCP relative traversal guard", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v286-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const { buildOrcaConversationOpenPayload } = require("../../orca/host/orcaSessionHistory");
  const {
    enqueueSessionPrompt,
    listSessionPromptQueue,
    clearSessionPromptQueue,
  } = require("../../src/core/promptQueueStore");
  const {
    appendInspectorCompanionTurn,
    setInspectorLiveRunState,
    readInspectorCompanionTurns,
    readInspectorLiveRuns,
    removeCompanionSessionArtifacts,
  } = require("../../src/core/companionTurnsStore");
  const rustBridge = require("../../src/core/rustBridge");

  // 1) Pure image-only user turns (0 text body) across consecutive screenshots must never be dropped or collapsed
  const shotA = path.join(tmpHome, "shot-a.png");
  const shotB = path.join(tmpHome, "shot-b.png");
  fs.writeFileSync(shotA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  fs.writeFileSync(shotB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1, 1]));
  const agyLog = path.join(tmpHome, "transcript.jsonl");
  fs.writeFileSync(
    agyLog,
    [
      JSON.stringify({
        type: "USER_INPUT",
        timestamp: "2026-12-23T00:01:00.000Z",
        content: "",
        media: [{ mime_type: "image/png", uri: shotA }],
      }),
      JSON.stringify({
        type: "USER_INPUT",
        timestamp: "2026-12-23T00:01:04.000Z",
        content: "",
        media: [{ mime_type: "image/png", uri: shotB }],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-23T00:01:10.000Z",
        content: "Inspected both screenshots.",
      }),
    ].join("\n") + "\n"
  );
  const openRes = buildOrcaConversationOpenPayload(
    { id: "img-only-1", harness: "antigravity", title: "Image Only", filePath: agyLog, projectPath: tmpHome },
    { baseHome: tmpHome }
  );
  assert.equal(openRes.turns.length, 3, "Both image-only user turns and assistant reply must be preserved");
  assert.equal(openRes.turns[0].attachments?.[0]?.path, shotA);
  assert.equal(openRes.turns[1].attachments?.[0]?.path, shotB);

  // 2) Rust omniSearch must continue scanning sibling folders even when one subfolder exceeds depth 7
  const projRoot = path.join(tmpHome, "repo");
  const deepDir = path.join(projRoot, "a", "b", "c", "d", "e", "f", "g", "h", "i");
  const siblingDir = path.join(projRoot, "z-sibling");
  fs.mkdirSync(deepDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(deepDir, "deep.js"), "export const DEEP_LEAF = 1;\n");
  fs.writeFileSync(path.join(siblingDir, "vitalTarget.js"), "export function uniqueStemCellMarkerSymbol() { return 42; }\n");

  const searchRes = rustBridge.omniSearch({
    query: "uniqueStemCellMarkerSymbol",
    domain: "files",
    baseHome: tmpHome,
    projects: [{ name: "repo", path: projRoot }],
    sessions: [],
  });
  assert.equal(searchRes?.ok, true);
  assert.ok(
    (searchRes?.hits || []).some((h) => String(h.filePath || "").endsWith("vitalTarget.js")),
    "Rust omniSearch must find sibling files after traversing past a depth>7 branch"
  );

  // 3) Prompt queue string baseHome overload + cascade cleanup of companion turns & live runs
  enqueueSessionPrompt({
    sessionKey: "codex:clean-me",
    harness: "codex",
    sessionId: "clean-me",
    prompt: "Queued task",
    baseHome: tmpHome,
  });
  assert.equal(listSessionPromptQueue("codex:clean-me", tmpHome).length, 1);
  clearSessionPromptQueue({ sessionKey: "codex:clean-me", baseHome: tmpHome });
  assert.equal(listSessionPromptQueue("codex:clean-me", { baseHome: tmpHome }).length, 0);

  appendInspectorCompanionTurn("codex", "clean-me", { role: "user", body: "hi" }, tmpHome);
  setInspectorLiveRunState("codex", "clean-me", { focus: "Working" }, tmpHome);
  assert.equal(readInspectorCompanionTurns("codex", "clean-me", tmpHome).length, 1);
  assert.ok(readInspectorLiveRuns(tmpHome)["codex:clean-me"]);
  removeCompanionSessionArtifacts("codex", "clean-me", tmpHome);
  assert.equal(readInspectorCompanionTurns("codex", "clean-me", tmpHome).length, 0);
  assert.equal(Boolean(readInspectorLiveRuns(tmpHome)["codex:clean-me"]), false);

  // 4) Natural-language multi-agent workflow orchestration from chat ("谁干什么、谁干什么、发起一个新对话")
  const {
    parseNaturalWorkflowIntent,
    materializeNaturalWorkflow,
  } = require("../../src/core/naturalWorkflowOrchestrator");
  const wfProjDir = path.join(tmpHome, "wf-project");
  fs.mkdirSync(wfProjDir, { recursive: true });
  const nlPrompt =
    "请把这套搜索与简报重构落地：你先负责实现 Rust 增量索引核心，然后让 Codex 审查边界与性能测试，最后发起一个 Claude 新对话撰写架构说明文档。";
  const parsedIntent = parseNaturalWorkflowIntent(nlPrompt, { currentHarness: "antigravity" });
  assert.ok(parsedIntent, "Natural-language multi-agent workflow assignment must be recognized");
  assert.equal(parsedIntent.steps.length, 3);
  assert.equal(parsedIntent.steps[0].assignee, "antigravity");
  assert.equal(parsedIntent.steps[1].assignee, "codex");
  assert.equal(parsedIntent.steps[2].assignee, "claude");
  assert.equal(parsedIntent.steps[2].spawnNewSession, true);

  const matWf = materializeNaturalWorkflow({
    prompt: nlPrompt,
    currentHarness: "antigravity",
    currentSessionId: "agy-session-1",
    projectPath: wfProjDir,
    projectName: "wf-project",
    baseHome: tmpHome,
  });
  assert.equal(matWf?.matched, true);
  assert.equal(matWf.tasks.length, 3);
  assert.equal(matWf.tasks[0].status, "in_progress");
  assert.equal(matWf.tasks[0].targetSessionId, "agy-session-1");
  assert.equal(matWf.immediateSpawns.length, 1, "Parallel/new-session step must emit immediate background spawn");
  assert.equal(matWf.immediateSpawns[0].targetHarness, "claude");
  assert.ok(matWf.sharedMemoryPath && fs.existsSync(matWf.sharedMemoryPath));

  // 5) Smart Dual-Route Deep Read (`Papers with Code` Paper Dossier vs Article/Substack In-Session Summary) + Substack Seeds + NL Cross-Vendor Memory Merge
  const {
    isAcademicPaperItem,
    queryPapersWithCodeDossier,
    buildPaperGuidedStudyPrompt,
    buildArticleGuidedSummaryPrompt,
  } = require("../../src/core/papersWithCodeLoop");
  const {
    normalizeSubstackFeedSpec,
    addSubstackSeed,
    removeSubstackSeed,
    readSubstackSeeds,
  } = require("../../src/core/newsFeed");
  const {
    parseNaturalMemoryMergeIntent,
    materializeNaturalMemoryMerge,
  } = require("../../src/core/naturalWorkflowOrchestrator");

  assert.equal(
    isAcademicPaperItem({ url: "https://arxiv.org/abs/2501.12948", title: "DeepSeek-R1" }),
    true
  );
  assert.equal(
    isAcademicPaperItem({
      url: "https://deepmind.google/blog/bringing-real-time-security-oversight-to-ai-agents/",
      title: "Bringing real-time security oversight to AI agents",
      category: "labs",
      sourceName: "Google DeepMind",
    }),
    false
  );
  assert.equal(
    isAcademicPaperItem({
      url: "https://www.interconnects.ai/p/rlhf-progress",
      title: "RLHF Progress",
      category: "substack",
    }),
    false
  );

  const mockDossier = await queryPapersWithCodeDossier({
    title: "DeepSeek-R1",
    arxivUrl: "https://arxiv.org/abs/2501.12948",
    fetchTextFn: async (u) => {
      assert.doesNotMatch(u, /paperswithcode\.com/, "Must strictly target live paperswithcode.co/api/v1 and never dead paperswithcode.com");
      if (u.includes("paperswithcode.co/api/v1/papers/2501.12948?include_resources=true")) {
        return JSON.stringify({
          id: "deepseek-r1-incentivizing-reasoning",
          arxiv_id: "2501.12948",
          title: "DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via RL",
          abstract: "We introduce DeepSeek-R1Zero and DeepSeek-R1 trained via large-scale reinforcement learning.",
          authors: ["DeepSeek-AI"],
          url_pdf: "https://arxiv.org/pdf/2501.12948.pdf",
          repositories: [{ is_official: true, url: "https://github.com/deepseek-ai/DeepSeek-R1", stars: 68000 }],
        });
      }
      if (u.includes("paperswithcode.co/api/v1/papers/search?")) {
        return JSON.stringify({
          items: [
            {
              id: "related-grpo",
              arxiv_id: "2402.03300",
              title: "DeepSeekMath: Pushing the Limits of Mathematical Reasoning",
              url_abs: "https://arxiv.org/abs/2402.03300",
            },
          ],
        });
      }
      if (u.includes("paperswithcode.co/api/v1/research/papers/2501.12948/read")) {
        return "# DeepSeek-R1\n## 2. Group Relative Policy Optimization (GRPO)\nGRPO eliminates the critic model.";
      }
      if (u.includes("raw.githubusercontent.com")) {
        return "# DeepSeek-R1 Official Repository\nGRPO training & evaluation pipeline.";
      }
      return "";
    },
  });
  assert.equal(mockDossier.arxivId, "2501.12948");
  assert.equal(mockDossier.githubRepo, "https://github.com/deepseek-ai/DeepSeek-R1");
  assert.ok(mockDossier.relatedPapers.length >= 1);
  assert.match(mockDossier.repoReadmeExcerpt, /GRPO training/);
  assert.match(mockDossier.paperMarkdownExcerpt, /Group Relative Policy Optimization/);

  const pwcGuidedZh = buildPaperGuidedStudyPrompt({
    title: mockDossier.officialTitle,
    userPrompt: "带我精读这篇论文",
    dossier: mockDossier,
    preferZh: true,
  });
  assert.match(pwcGuidedZh, /deepseek-ai\/DeepSeek-R1/);
  assert.match(pwcGuidedZh, /DeepSeekMath/);
  assert.match(pwcGuidedZh, /若我用中文提问请用中文回答，若我用英文提问请切换为英文回答/);
  assert.doesNotMatch(pwcGuidedZh, /github\.com\/orgs\/paperswithcode\/repositories/);

  const articleSummaryPrompt = buildArticleGuidedSummaryPrompt({
    title: "Bringing real-time security oversight to AI agents",
    sourceName: "Google DeepMind",
    sourceUrl: "https://deepmind.google/blog/security-oversight",
    summary: "An early assessment of built-in security oversight.",
    preferZh: true,
  });
  assert.match(articleSummaryPrompt, /文章精读与核心脉络解读/);
  assert.doesNotMatch(articleSummaryPrompt, /Papers with Code/);

  // Substack seed normalization & persistence
  const normSub = normalizeSubstackFeedSpec("@nathanlambert");
  assert.equal(normSub?.url, "https://nathanlambert.substack.com/feed");
  const addSubRes = addSubstackSeed("https://www.interconnects.ai", tmpHome);
  assert.equal(addSubRes.ok, true);
  assert.equal(readSubstackSeeds(tmpHome).length, 1);
  removeSubstackSeed("https://www.interconnects.ai/feed", tmpHome);
  assert.equal(readSubstackSeeds(tmpHome).length, 0);

  // Natural-language Cross-Vendor Memory Merge in single session
  const parsedMem = parseNaturalMemoryMergeIntent("把刚才 Codex 和 Claude 对话的记忆合并同步到当前会话", {
    currentHarness: "antigravity",
  });
  assert.equal(parsedMem?.matched, true);
  assert.deepEqual(parsedMem?.targetHarnesses, ["codex", "claude"]);
  const mergedMem = materializeNaturalMemoryMerge({
    prompt: "把刚才 Codex 和 Claude 对话的记忆合并同步到当前会话",
    currentHarness: "antigravity",
    currentSessionId: "11111111-2222-4333-8444-555555555555",
    projectPath: projRoot,
    projectName: "repo",
    sessions: [
      {
        id: "22222222-3333-4444-8555-666666666666",
        harness: "codex",
        title: "Codex Rust Audit",
        summary: "Verified zero-copy mmap boundaries.",
        projectPath: projRoot,
        updatedAt: Date.now() - 1000,
      },
      {
        id: "33333333-4444-4555-8666-777777777777",
        harness: "claude",
        title: "Claude UI Architecture",
        summary: "Designed right-edge hover Briefing drawer.",
        projectPath: projRoot,
        updatedAt: Date.now() - 500,
      },
    ],
    baseHome: tmpHome,
  });
  assert.equal(mergedMem.matched, true);
  assert.equal(mergedMem.mergedCount, 2);
  assert.match(mergedMem.injectedContextBlock, /<cross_vendor_merged_memory>/);
  assert.match(mergedMem.injectedContextBlock, /Codex Rust Audit/);
  assert.match(mergedMem.injectedContextBlock, /Claude UI Architecture/);

  // 6) Real-time Rust IncrementalFileIndex update on file edit + screen-centered draggable Omni-Search modal
  const liveFile = path.join(siblingDir, "vitalTarget.js");
  fs.writeFileSync(liveFile, "export function newlyMintedOmniLiveToken() { return 99; }\n");
  const searchAfterEdit = rustBridge.omniSearch({
    query: "newlyMintedOmniLiveToken",
    domain: "files",
    baseHome: tmpHome,
    projects: [{ name: "repo", path: projRoot }],
    sessions: [],
  });
  assert.equal(searchAfterEdit?.ok, true);
  assert.ok(
    (searchAfterEdit?.hits || []).some((h) => String(h.filePath || "").endsWith("vitalTarget.js")),
    "IncrementalFileIndex must immediately re-index modified files on disk without stale cache misses"
  );
  const staleCheck = rustBridge.omniSearch({
    query: "uniqueStemCellMarkerSymbol",
    domain: "files",
    baseHome: tmpHome,
    projects: [{ name: "repo", path: projRoot }],
    sessions: [],
  });
  assert.equal(
    (staleCheck?.hits || []).some((h) => String(h.filePath || "").endsWith("vitalTarget.js")),
    false,
    "Replaced symbol must be evicted immediately from IncrementalFileIndex"
  );

  const prismClientSrc = fs.readFileSync(path.join(__dirname, "../../orca/prism/orcaPrismClient.js"), "utf8");
  assert.match(prismClientSrc, /#mhh-orca-omni-backdrop\s*\{[\s\S]*?align-items:\s*center;/);
  assert.match(prismClientSrc, /className\s*=\s*"mhh-omni-grip"/);
  assert.match(prismClientSrc, /mhh-orca-wb-flow-popover/);

  // 7) v2.8.7 Theme decoupling, Pure Right-Sidebar Briefing, Native In-Card Workspace Board Workflow Projection, and De-Boxing contracts
  assert.match(prismClientSrc, /function resolveHostThemeProfile\(/);
  assert.match(prismClientSrc, /html\[data-mhh-prism-optics="1"\]\[data-mhh-theme="dark"\]\s+\[data-app-left-column\]/);
  assert.doesNotMatch(
    prismClientSrc,
    /html\.dark\s+\[data-app-left-column\]\s*\{/,
    "Outer Orca columns must NEVER override non-Prism dark themes via html.dark"
  );
  assert.match(prismClientSrc, /--mhh-surface-bg:\s*var\(--editor-surface,\s*var\(--background/);
  assert.match(prismClientSrc, /window\.api\?\.settings\?\.onChanged/);
  assert.match(prismClientSrc, /projectedBoardPaneKeys/);
  assert.match(prismClientSrc, /st\.setAgentStatus\(/);
  assert.doesNotMatch(prismClientSrc, /function renderUnifiedVaultSegBar\(/);
  assert.doesNotMatch(prismClientSrc, /function renderWorkspaceBoardWorkflowRibbon\(/);

  const nexusHtmlSrc = fs.readFileSync(path.join(__dirname, "../../orca/panel/nexus.html"), "utf8");
  assert.match(nexusHtmlSrc, /data-orca-briefing-only="1"/);
  assert.doesNotMatch(nexusHtmlSrc, /id="nexusView"/);

  const bridgeJsSrc = fs.readFileSync(path.join(__dirname, "../../orca/panel/orcaNexusBridge.js"), "utf8");
  assert.match(bridgeJsSrc, /PRISM_OPTIC_BG_HEXES/);

  const dashJsSrc = fs.readFileSync(path.join(__dirname, "../../media/nexusDashboard.js"), "utf8");
  assert.doesNotMatch(dashJsSrc, /renderBentoDeck/);

  // Verify workerCore syncHostUiContext preserves skinMode and hostTokens
  const { createOrcaHubController } = require("../../orca/host/workerCore");
  const mockCtrl = createOrcaHubController(
    { invoke: async () => ({}), events: { on: () => () => {} } },
    { baseHome: tmpHome, allowOrcaCli: false }
  );
  try {
    const syncRes = await mockCtrl.handleNexusMessage({
      type: "syncHostUiContext",
      colorScheme: "dark",
      skinMode: "adaptive",
      hostTokens: { bg: "#282c34", sidebar: "#21252b", fg: "#abb2bf", border: "#3e4452" },
      hostFonts: { sans: '"Kaiti TC", sans-serif', mono: '"JetBrains Mono", monospace', smoothing: "antialiased" },
      lang: "zh",
      tab: "nexus",
      unifiedEmbed: true,
    });
    assert.equal(syncRes.hostUiContext?.skinMode, "adaptive");
    assert.equal(syncRes.hostUiContext?.hostTokens?.bg, "#282c34");
    assert.equal(syncRes.hostUiContext?.hostFonts?.sans, '"Kaiti TC", sans-serif');
    assert.equal(syncRes.hostUiContext?.tab, "briefing", "Unified right-sidebar embed must clamp tab to briefing");
  } finally {
    mockCtrl.dispose();
  }

  // 8) v2.8.9 Contracts: retire redundant Orca vault, remove "You" user turn label, rock-solid seam-crossing Briefing hold + collapse button, full Orca font sync, and clean empty-query Omni-Search
  assert.match(prismClientSrc, /\[data-activity-item-id="vault"\]/);
  assert.match(prismClientSrc, /curTab === "vault"/);
  assert.doesNotMatch(prismClientSrc, /\?\s*"You"/, 'User turns must never render a redundant "You" label');
  assert.doesNotMatch(
    prismClientSrc,
    /vaultDeck\.addEventListener\("pointerleave"/,
    "OOPIF vaultDeck must never auto-close on synthetic pointerleave"
  );
  assert.doesNotMatch(prismClientSrc, /query:\s*q\s*\|\|\s*"SHARED_MEMORY"/);
  assert.match(prismClientSrc, /mhh:briefingPointerActive/);
  assert.match(prismClientSrc, /mhh:collapseFloatingBriefing/);
  assert.match(prismClientSrc, /function resolveHostFontProfile\(/);
  assert.match(prismClientSrc, /--mhh-font-sans/);
  assert.match(prismClientSrc, /--mhh-font-terminal/);
  assert.match(nexusHtmlSrc, /id="collapseBriefingBtn"/);
  assert.match(bridgeJsSrc, /mhh:collapseFloatingBriefing/);
  assert.match(bridgeJsSrc, /mhh:briefingPointerActive/);
  assert.match(bridgeJsSrc, /--mhh-host-font-sans/);

  // 9) v2.8.11 Contracts: white-grey organic perforated torn shards (zero rainbow neon) + 100% theme-decoupled non-blue user bubbles & session controls
  assert.match(prismClientSrc, /--mhh-user-bubble-bg:\s*var\(--accent,/);
  assert.doesNotMatch(
    prismClientSrc,
    /\.mhh-ti-turn\.is-user\s+\.mhh-ti-bubble\s*\{[^}]*rgba\((?:69,\s*104,\s*230|58,\s*86,\s*168)/,
    "User message bubbles must inherit active theme tokens and never force hardcoded blue gradients"
  );
  assert.doesNotMatch(
    prismClientSrc,
    /\.mhh-ti-send-btn\s*\{[^}]*#3b66e4/,
    "Composer send button must adapt to active theme primary/accent tokens instead of hardcoded royal blue"
  );
  const vsSidebarJs = fs.readFileSync(path.join(__dirname, "../../media/agentSessionsWebview.js"), "utf8");
  assert.match(vsSidebarJs, /hubTessFlow_/);
  assert.match(vsSidebarJs, /hub-tess-s10/);
  assert.match(vsSidebarJs, /--hub-tess-a0/);
  assert.match(prismClientSrc, /--mhh-tess-a0:\s*#ffffff/);
  assert.match(prismClientSrc, /--mhh-tess-a2:\s*#09090b/);

  // 10) v2.8.11 Pillar 1/2/3 Contracts: zero-lag progressive history + hover prefetch, pinned gateway stream isolation,
  //     concurrent active sessions bar + inline queued turn cards, and 3-tier fuzzy Omni-Search highlighting + strict score DESC ranking
  assert.match(prismClientSrc, /prefetchOnly:\s*true/);
  assert.match(prismClientSrc, /INITIAL_SYNC_TURN_WINDOW\s*=\s*18/);
  assert.match(prismClientSrc, /pinnedOrigin:\s*pinnedGatewayOrigin/);
  assert.doesNotMatch(
    prismClientSrc,
    /window\.setTimeout\(triggerSessionWarmPipePrewarm/,
    "Opening or focusing a conversation must never auto-spawn background warm CLI processes"
  );
  assert.match(prismClientSrc, /id\s*=\s*"mhh-ti-concurrent-bar"/);
  assert.match(prismClientSrc, /id\s*=\s*"mhh-ti-inline-queue"/);
  assert.match(prismClientSrc, /mhh-ti-queued-card/);
  assert.match(prismClientSrc, /function isClientOneEditTypoAscii\(/);
  assert.match(prismClientSrc, /mhh-omni-item-snip/);
  assert.match(prismClientSrc, /new AbortController\(\)/);
  const vsSearchJs = fs.readFileSync(path.join(__dirname, "../../src/services/hudAndSearch.js"), "utf8");
  assert.match(vsSearchJs, /qp\.sortByLabel\s*=\s*false/);
  assert.match(vsSearchJs, /Ranked by Relevance/);

  // 11) v2.8.12 Pillar 1/2/3 Contracts:
  //     - Far-right window edge Briefing trigger (`triggerX = winW`, `ev.clientX >= geom.triggerX - 9`) + constant-velocity calm slide (`480ms linear`)
  //     - Native `https://paperswithcode.co` Right-Sidebar workbench (`#mhh-orca-pwc-stage` + `<webview id="mhh-orca-pwc-webview" partition="persist:mhh-paperswithcode">`)
  //       with programmatic `.chat-composer` file upload + textarea fill + auto-send & 1-click return to Briefing or native Right-Sidebar tabs
  //     - Zero false-positive paper prompt hijacking on engineering/UI feedback + real `paperswithcode.co/api/v1` dossier verification
  //     - Orca `computer-use` (`ORCA_CLI_COMMAND`) spawn inheritance + macOS `NSIRD_screencaptureui_` screenshot drop staging + `/local-file?kind=base64`
  const {
    detectPaperDeepReadIntent: detectPwcV2812,
    verifyDossierMatchesQuery,
    buildPwcNativeChatPrompt,
    buildPapersWithCodeUrl: buildPwcUrlV2812,
  } = require("../../src/core/papersWithCodeLoop");

  // User's exact multi-point UI/engineering bug report mentioning "带读论文" and "paper with code" MUST NEVER false-trigger!
  const bugReportFalsePosCheck = detectPwcV2812({
    text: "几个点：1.右侧的brief，还是主屏幕最右侧弹出吧（影响我看资源管理器），然后弹出和折叠的速度设置成匀速稍微有点太快了；2.paper with code的集成完全不到位，不能用的状态，立刻深度检查，如果是在看论文对吧，不论用户是在session里面聊天中提到了带读论文，还是发送的prompt里面有附件是论文还是brief里面的链接是论文都应该自动拉起paper with code 填好prompt发送给他",
    attachments: [],
  });
  assert.equal(
    bugReportFalsePosCheck.matched,
    false,
    "UI/engineering bug feedback mentioning 'paper with code' or '带读论文' must never be hijacked into a paper study prompt"
  );

  // Entry Point A: Mentioning a named paper / arXiv ID / academic URL in session chat MUST trigger
  const namedPaperIntent = detectPwcV2812({
    text: "带我精读《Attention Is All You Need》的核心注意力公式",
    attachments: [],
  });
  assert.equal(namedPaperIntent.matched, true);
  assert.equal(namedPaperIntent.query, "Attention Is All You Need");

  const arxivChatIntent = detectPwcV2812({
    text: "帮我读一下 https://arxiv.org/abs/1706.03762",
    attachments: [],
  });
  assert.equal(arxivChatIntent.matched, true);
  assert.equal(arxivChatIntent.arxivId, "1706.03762");

  // Entry Point B: Attaching a `.pdf` / `.tex` / `.bib` paper in any session prompt MUST trigger
  const pdfAttachIntent = detectPwcV2812({
    text: "讲讲这篇的核心架构",
    attachments: [{ path: "/tmp/DeepSeek_V3_Technical_Report.pdf", name: "DeepSeek_V3_Technical_Report.pdf" }],
  });
  assert.equal(pdfAttachIntent.matched, true);
  assert.equal(pdfAttachIntent.hasPaperAttachment, true);

  // Dossier relevance guard must reject random unrelated fallback search hits
  assert.equal(
    verifyDossierMatchesQuery(
      { officialTitle: "Unrelated Quantum Chemistry Benchmark", arxivId: "" },
      { query: "Attention Is All You Need", hasPaperAttachment: false }
    ),
    false
  );
  assert.equal(
    verifyDossierMatchesQuery(
      { officialTitle: "Attention Is All You Need", arxivId: "1706.03762" },
      { query: "Attention Is All You Need" }
    ),
    true
  );

  const nativePwcPromptZh = buildPwcNativeChatPrompt({
    title: "Attention Is All You Need",
    arxivId: "1706.03762",
    userPrompt: "重点推导 Scaled Dot-Product Attention 的方差缩放",
    preferZh: true,
  });
  assert.match(nativePwcPromptZh, /@1706\.03762/);
  assert.match(nativePwcPromptZh, /重点推导 Scaled Dot-Product Attention/);
  assert.doesNotMatch(
    buildPwcUrlV2812({ query: "Attention Is All You Need", mode: "chat", prompt: nativePwcPromptZh }),
    /\/search\?q_meta=/,
    "Deprecated 404 /search?q_meta= route must never be emitted anywhere"
  );

  // Far-right edge trigger + 480ms linear constant-velocity transition + Right-Sidebar native PwC workbench contracts
  assert.match(prismClientSrc, /transition:\s*transform\s+480ms\s+linear/);
  assert.match(prismClientSrc, /const triggerX\s*=\s*winW;/);
  assert.match(prismClientSrc, /const atFarRightWindowEdge\s*=\s*ev\.clientX\s*>=\s*geom\.triggerX\s*-\s*9;/);
  assert.doesNotMatch(prismClientSrc, /clip-path\s+320ms/);
  assert.match(prismClientSrc, /id\s*=\s*"mhh-orca-pwc-stage"/);
  assert.match(prismClientSrc, /id\s*=\s*"mhh-orca-pwc-webview"/);
  assert.match(prismClientSrc, /partition",\s*"persist:mhh-paperswithcode"/);
  assert.match(prismClientSrc, /function openPapersWithCodeSidebarWorkbench\(/);
  assert.match(prismClientSrc, /function drivePendingPromptIntoPwcWebview\(/);
  assert.match(prismClientSrc, /data-activity-item-id/);
  assert.match(prismClientSrc, /NSIRD_screencaptureui_/);
  assert.match(nexusHtmlSrc, /id="openPwcNativeBtn"/);
  const nexusDashSrc = fs.readFileSync(path.join(__dirname, "../../media/nexusDashboard.js"), "utf8");
  assert.match(nexusDashSrc, /function isClientAcademicPaperItem\(/);
  assert.match(nexusDashSrc, /function handleStoryPrimaryClick\(/);

  // Orca computer-use ORCA_CLI_COMMAND inheritance + `/local-file?kind=base64` PDF serving contract
  const workerCoreSrc = fs.readFileSync(path.join(__dirname, "../../orca/host/workerCore.js"), "utf8");
  assert.match(workerCoreSrc, /env\.ORCA_CLI_COMMAND/);
  const embeddedHostSrc = fs.readFileSync(path.join(__dirname, "../../orca/host/embeddedPrismHost.js"), "utf8");
  assert.match(embeddedHostSrc, /kind\s*===\s*"base64"/);

  // 12) v2.8.13 Zero-Gutter Floating Auto-Hiding Overlay Scrollbars (0px scrollbar track seam across Orca & VS Code)
  const bridgeCssSrc = fs.readFileSync(path.join(__dirname, "../../orca/panel/orcaNexusBridge.css"), "utf8");
  const nexusDashCssSrc = fs.readFileSync(path.join(__dirname, "../../media/nexusDashboard.css"), "utf8");
  const vsSidebarCssSrc = fs.readFileSync(path.join(__dirname, "../../media/agentSessionsSidebar.css"), "utf8");
  for (const [name, cssText] of [
    ["orcaPrismClient.js", prismClientSrc],
    ["orcaNexusBridge.css", bridgeCssSrc],
    ["nexusDashboard.css", nexusDashCssSrc],
    ["agentSessionsSidebar.css", vsSidebarCssSrc],
  ]) {
    assert.doesNotMatch(
      cssText,
      /scrollbar-width:\s*thin/,
      `${name} must never use scrollbar-width: thin which forces a visible track gutter seam`
    );
    assert.doesNotMatch(
      cssText,
      /::-webkit-scrollbar\s*\{[^}]*width:\s*[1-9]/,
      `${name} must never set non-zero ::-webkit-scrollbar width which carves a permanent layout gutter`
    );
    assert.match(cssText, /scrollbar-width:\s*none\s*!important/);
  }
  assert.match(prismClientSrc, /id\s*=\s*"mhh-orca-floating-scroll-pill"/);
  assert.match(prismClientSrc, /\.mhh-vault-slide-track\s*\{[\s\S]*?border-right:\s*0;/);
  assert.match(nexusDashSrc, /hub-floating-scroll-pill/);
  assert.match(vsSidebarJs, /hub-floating-scroll-pill/);

  // 13) v2.8.14 Zero-Interruption Detached Turn Supervisor: survives controller dispose / Orca restart / UI refresh & re-attaches by sessionKey
  assert.match(prismClientSrc, /function mountReattachedDetachedStream\(/);
  assert.match(prismClientSrc, /function startInspectorStreamFallbackPoller\(/);
  if (process.platform !== "win32") {
    const { readInspectorLiveRuns, readInspectorCompanionTurns } = require("../../src/core/companionTurnsStore");
    const surviveHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-survive-restart-"));
    const fakeBinDir = path.join(surviveHome, "fake-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodexPath = path.join(fakeBinDir, "codex");
    fs.writeFileSync(
      fakeCodexPath,
      `#!/usr/bin/env node
"use strict";
const promptArg = process.argv[process.argv.length - 1] || "";
const isLongAbortTest = promptArg.includes("LONG_ABORT_PROBE");
console.log(JSON.stringify({ type: "thread.started", thread_id: "019c0000-1111-7222-8333-444455556666" }));
setTimeout(() => {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Analyzing across Orca restart boundary..." } }));
}, 40);
setTimeout(() => {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cargo check" } }));
}, 110);
if (isLongAbortTest) {
  setTimeout(() => process.exit(0), 15000);
} else {
  setTimeout(() => {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "SURVIVED_ORCA_RESTART_AND_HARNESS_REFRESH" } }));
    process.exit(0);
  }, 460);
}
`,
      { mode: 0o755 }
    );

    try {
      const codexSessDir = path.join(surviveHome, ".codex", "sessions", "2026", "12", "23");
      fs.mkdirSync(codexSessDir, { recursive: true });
      const sessUuid = "019c0000-1111-7222-8333-444455556666";
      fs.writeFileSync(
        path.join(codexSessDir, `rollout-2026-12-23T12-00-00-${sessUuid}.jsonl`),
        JSON.stringify({
          timestamp: "2026-12-23T04:00:00.000Z",
          type: "session_meta",
          payload: { id: sessUuid, cwd: surviveHome },
        }) +
          "\n" +
          JSON.stringify({
            timestamp: "2026-12-23T04:00:01.000Z",
            type: "response_item",
            payload: { role: "user", content: [{ type: "input_text", text: "Initial seed turn" }] },
          }) +
          "\n"
      );

      const mockHost = {
        commands: { register() {} },
        events: { on() {} },
        statusBar: { update() {} },
      };
      const ctrlOpts = {
        baseHome: surviveHome,
        allowOrcaCli: false,
        cliBinaryOverrides: { codex: fakeCodexPath },
      };
      const ctrl1 = createOrcaHubController(mockHost, ctrlOpts);
      const startRes = await ctrl1.handleSidebarMessage({
        type: "sendInspectorTurn",
        requestId: "req-survive-restart-1",
        sourceHarness: "codex",
        sessionId: sessUuid,
        targetHarness: "codex",
        projectPath: surviveHome,
        prompt: "Verify zero-drop survival across Orca restart",
        displayPrompt: "Verify zero-drop survival across Orca restart",
      });
      const startedMsg = startRes.messages.find((m) => m.type === "inspectorTurnStarted");
      assert.equal(startedMsg?.ok, true);

      // Wait until the detached supervisor has streamed initial reasoning
      let midPoll = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 40));
        const p = await ctrl1.handleSidebarMessage({
          type: "pollInspectorTurn",
          requestId: "req-survive-restart-1",
        });
        midPoll = p.messages.find((m) => m.type === "inspectorTurnStatus");
        if (midPoll?.running && (midPoll?.snapshot?.thoughts?.length || 0) >= 1) break;
      }
      assert.equal(midPoll?.running, true, "Detached turn must be actively running mid-stream");

      // Simulate Orca quitting / plugin worker tearing down RIGHT IN THE MIDDLE of the active conversation!
      ctrl1.dispose();

      const liveAfterDispose = readInspectorLiveRuns(surviveHome);
      assert.ok(
        liveAfterDispose[`codex:${sessUuid}`],
        "Disposing Orca controller must NOT kill the detached turn or erase its live-run state"
      );

      // Boot a brand-new controller (simulating Orca reopening or plugin reloading while the turn is still in flight)
      const ctrl2 = createOrcaHubController(mockHost, ctrlOpts);
      const streamedOnCtrl2 = [];
      ctrl2.subscribeBroadcast((ev, payload) => {
        if (ev === "orca.inspectorStream") streamedOnCtrl2.push(payload);
      });

      assert.ok(
        ctrl2.getActiveInspectorSessionKeys().includes(`codex:${sessUuid}`),
        "Newly booted controller must immediately recognize the running detached conversation"
      );

      // Simulate UI refresh (`⌘R`) polling by `sessionKey` alone (without knowing `requestId`) & opening session
      const reattachPoll = await ctrl2.handleSidebarMessage({
        type: "pollInspectorTurn",
        sessionKey: `codex:${sessUuid}`,
      });
      const reattachStatus = reattachPoll.messages.find((m) => m.type === "inspectorTurnStatus");
      assert.equal(reattachStatus?.requestId, "req-survive-restart-1");
      assert.ok(reattachStatus?.snapshot, "UI refresh must recover the live snapshot by sessionKey alone");

      const openDuringRun = await ctrl2.handleSidebarMessage({
        type: "openSession",
        harness: "codex",
        sessionId: sessUuid,
        projectPath: surviveHome,
      });
      if (reattachStatus.running) {
        assert.equal(openDuringRun.domAction?.inFlightTurn?.requestId, "req-survive-restart-1");
      }

      // Wait for the detached turn to complete cleanly under Controller #2
      let finalStatus = null;
      for (let i = 0; i < 35; i += 1) {
        await new Promise((r) => setTimeout(r, 45));
        const p = await ctrl2.handleSidebarMessage({
          type: "pollInspectorTurn",
          sessionKey: `codex:${sessUuid}`,
        });
        finalStatus = p.messages.find((m) => m.type === "inspectorTurnStatus");
        if (finalStatus && !finalStatus.running && finalStatus.snapshot?.phase === "done") break;
      }
      assert.equal(finalStatus?.running, false);
      assert.equal(finalStatus?.snapshot?.phase, "done");
      assert.equal(finalStatus?.snapshot?.body, "SURVIVED_ORCA_RESTART_AND_HARNESS_REFRESH");
      assert.ok(
        streamedOnCtrl2.some((pkt) => pkt.phase === "done" && pkt.body === "SURVIVED_ORCA_RESTART_AND_HARNESS_REFRESH"),
        "Re-adopted controller must broadcast completion SSE to the reconnected UI"
      );

      const persistedCompanions = readInspectorCompanionTurns("codex", sessUuid, surviveHome);
      assert.ok(
        persistedCompanions.some((t) => t.role === "assistant" && t.body === "SURVIVED_ORCA_RESTART_AND_HARNESS_REFRESH"),
        "Detached turn supervisor must persist completed assistant turn on disk across host restarts"
      );

      // Verify explicit user Stop (`abortInspectorTurn`) still terminates a running detached turn immediately
      await ctrl2.handleSidebarMessage({
        type: "sendInspectorTurn",
        requestId: "req-explicit-abort-1",
        sourceHarness: "codex",
        sessionId: sessUuid,
        targetHarness: "codex",
        projectPath: surviveHome,
        prompt: "LONG_ABORT_PROBE",
        displayPrompt: "LONG_ABORT_PROBE",
      });
      await new Promise((r) => setTimeout(r, 120));
      await ctrl2.handleSidebarMessage({
        type: "abortInspectorTurn",
        sessionKey: `codex:${sessUuid}`,
      });
      let afterAbort = null;
      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 45));
        const p = await ctrl2.handleSidebarMessage({
          type: "pollInspectorTurn",
          requestId: "req-explicit-abort-1",
        });
        afterAbort = p.messages.find((m) => m.type === "inspectorTurnStatus");
        if (afterAbort && !afterAbort.running) break;
      }
      assert.equal(afterAbort?.running, false, "Explicit user Stop must terminate detached turn cleanly");
      ctrl2.dispose();

      // v2.8.15: Verify resident `mhh-core` Rust UDS daemon thread supervision (`0` extra V8 worker processes,
      // `< 18 MB` resident RSS, `deferredUpgradeUntilIdle` active-turn upgrade immunity, and shared-daemon abort safety)
      if (process.platform === "darwin") {
        const rustBridge = require("../../src/core/rustBridge");
        const {
          spawnDetachedTurnSupervisor,
          readLiveTurnState,
          abortDetachedTurn,
        } = require("../../orca/host/detachedTurnSupervisor");
        const testSock = path.join(surviveHome, "mhh-test.sock");
        const boot = await rustBridge.ensureRustCoreDaemon({
          baseHome: surviveHome,
          socketPath: testSock,
          allowInTest: true,
        });
        assert.equal(boot.ok, true, "mhh-core Rust daemon must boot cleanly");
        assert.ok(boot.pid > 1);
        assert.ok(
          (Number(boot.stats?.rssMB) || 0) < 20,
          `mhh-core RSS must remain ultra-low (<20MB), got ${boot.stats?.rssMB}MB`
        );
        try {
          const startedDaemonTurn = spawnDetachedTurnSupervisor({
            baseHome: surviveHome,
            socketPath: testSock,
            allowDaemonInTest: true,
            jobSpec: {
              mode: "inspectorTurn",
              requestId: "req-rust-daemon-live-1",
              sessionKey: `codex:${sessUuid}`,
              sourceHarness: "codex",
              sessionId: sessUuid,
              targetHarness: "codex",
              projectPath: surviveHome,
              cwd: surviveHome,
              cliBin: fakeCodexPath,
              spec: { modelLabel: "GPT-6.3 Astra", thinkingEffort: "high", fastMode: false },
              userBody: "LONG_ABORT_PROBE",
              attempts: {
                primary: {
                  allowDirectResume: false,
                  baselineNativeTurns: 0,
                  isFallbackAttempt: false,
                  omitModelFlag: false,
                  cliArgs: ["exec", "--json", "LONG_ABORT_PROBE"],
                },
              },
            },
          });
          assert.equal(startedDaemonTurn.ok, true);
          assert.equal(startedDaemonTurn.supervisorEngine, "rust-daemon");
          assert.equal(
            startedDaemonTurn.supervisorPid,
            boot.pid,
            "Turn must run on a lightweight thread inside resident mhh-core (zero extra supervisor processes)"
          );

          await new Promise((r) => setTimeout(r, 90));
          // Attempting a forced daemon restart while activeTurns > 0 must defer without killing mhh-core!
          const upgradeDuringTurn = await rustBridge.ensureRustCoreDaemon({
            baseHome: surviveHome,
            socketPath: testSock,
            allowInTest: true,
            forceRestart: true,
          });
          assert.equal(upgradeDuringTurn.ok, true);
          assert.equal(upgradeDuringTurn.deferredUpgradeUntilIdle, true);
          assert.equal(upgradeDuringTurn.pid, boot.pid);

          // Aborting the turn must stop ONLY the turn's CLI child while keeping shared mhh-core alive!
          abortDetachedTurn({
            requestId: "req-rust-daemon-live-1",
            baseHome: surviveHome,
            socketPath: testSock,
          });
          let daemonTurnAfterAbort = null;
          for (let k = 0; k < 25; k += 1) {
            await new Promise((r) => setTimeout(r, 40));
            daemonTurnAfterAbort = readLiveTurnState("req-rust-daemon-live-1", surviveHome);
            if (daemonTurnAfterAbort && !daemonTurnAfterAbort.running) break;
          }
          assert.equal(daemonTurnAfterAbort?.running, false);
          const pingAfterAbort = await rustBridge.queryRustDaemon(
            "stats",
            {},
            { baseHome: surviveHome, socketPath: testSock, timeoutMs: 500 }
          );
          assert.equal(pingAfterAbort?.pid, boot.pid, "Shared mhh-core daemon must remain alive after turn abort");
        } finally {
          try {
            process.kill(boot.pid, "SIGTERM");
          } catch {}
        }
      }
    } finally {
      fs.rmSync(surviveHome, { recursive: true, force: true });
    }
  }
});

test("v2.8.16 systemic anti-flicker audit: zero-unmount syncTurnDomElement, GPU-isolated breathing keyframes, phase-locked dots, hover-safe sidebar/HUD/composer gating, and single-flight standalone worker bundle", async () => {
  const vm = require("node:vm");
  const clientPath = path.join(__dirname, "../../orca/prism/orcaPrismClient.js");
  const vsCssPath = path.join(__dirname, "../../media/agentSessionsSidebar.css");
  const builderPath = path.join(__dirname, "../../scripts/build-orca-plugin.js");
  const clientSrc = fs.readFileSync(clientPath, "utf8");
  const vsCssSrc = fs.readFileSync(vsCssPath, "utf8");

  // 1) GPU compositor layer isolation & zero per-frame box-shadow repaint across both Orca & VS Code
  const orcaKeyframeMatch = clientSrc.match(/@keyframes\s+mhhHubBreathe\s*\{[\s\S]*?\n\s{4}\}/);
  assert.ok(orcaKeyframeMatch, "@keyframes mhhHubBreathe must exist in orcaPrismClient.js");
  assert.doesNotMatch(
    orcaKeyframeMatch[0],
    /box-shadow\s*:/,
    "@keyframes mhhHubBreathe must NOT animate box-shadow per frame (causes 60fps main-thread repaints & Retina subpixel-AA bleed)"
  );
  assert.match(orcaKeyframeMatch[0], /translate3d\(0,\s*0,\s*0\)\s*scale\(/);

  const vsKeyframeMatch = vsCssSrc.match(/@keyframes\s+hub-breathe\s*\{[\s\S]*?\n\}/);
  assert.ok(vsKeyframeMatch, "@keyframes hub-breathe must exist in agentSessionsSidebar.css");
  assert.doesNotMatch(
    vsKeyframeMatch[0],
    /box-shadow\s*:/,
    "@keyframes hub-breathe must NOT animate box-shadow per frame in VS Code"
  );
  assert.match(vsKeyframeMatch[0], /translate3d\(0,\s*0,\s*0\)\s*scale\(/);
  assert.match(vsCssSrc, /:is\(\.status-dot,\s*\.proj-dirty-dot\)\.running\s*\{[\s\S]*?will-change:\s*transform,\s*opacity;/);

  // 2) Native Orca green-dot selector strictly requires :empty:not(button):not(a) & `.mhh-ti-turn-actions` has zero transform stacking context
  assert.match(clientSrc, /\[data-worktree-card-status-slot\]\s+\.rounded-full:empty:not\(button\):not\(a\)/);
  assert.doesNotMatch(clientSrc, /\[data-worktree-card-status-slot\]\s+\.rounded-full\s*,/);
  const turnActionsCssMatch = clientSrc.match(/\.mhh-ti-turn-actions\s*\{[^}]*\}/);
  assert.ok(turnActionsCssMatch);
  assert.doesNotMatch(
    turnActionsCssMatch[0],
    /transform\s*:/,
    ".mhh-ti-turn-actions must use pure opacity transition without transform stacking context so Copy glyphs keep native LCD subpixel AA"
  );

  // 3) Unified wall-clock phase-synced dot factory (`createSyncedBreathDot`) — zero ad-hoc `.className = "mhh-breath-dot"` sites
  const rawDotClassSites = clientSrc.match(/\.className\s*=\s*"mhh-breath-dot"/g) || [];
  assert.equal(
    rawDotClassSites.length,
    1,
    "Every breathing dot in orcaPrismClient.js must route through createSyncedBreathDot for unified 2100ms wall-clock phase"
  );
  assert.doesNotMatch(clientSrc, /function replaceTurnElementPreservingScroll\(/);

  // 4) Execute `syncTurnDomElement` & `populateLiveExecutionHud` against a lightweight DOM harness to prove ZERO DOM node replacement for `.mhh-ti-turn`, `.mhh-breath-dot`, `.mhh-ti-cot-diff-pill`, and `.mhh-ti-turn-actions` (`Copy`) across streaming thoughts, tool edits, and growing reply tokens
  const makeMiniDom = () => {
    class MiniNode {
      constructor(tag) {
        this.tagName = String(tag || "DIV").toUpperCase();
        this.nodeName = this.tagName;
        this.nodeType = tag === "#fragment" ? 11 : tag === "#text" ? 3 : 1;
        this.children = [];
        this.parentNode = null;
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this._className = "";
        this._innerHTML = "";
        this._textContent = "";
        this.hidden = false;
        this.scrollTop = 0;
        this.scrollHeight = 200;
        this.clientHeight = 120;
        const self = this;
        this.classList = {
          _set() {
            return new Set(String(self._className || "").split(/\s+/).filter(Boolean));
          },
          add(...cls) {
            const s = this._set();
            for (const c of cls) if (c) s.add(c);
            self._className = [...s].join(" ");
          },
          remove(...cls) {
            const s = this._set();
            for (const c of cls) s.delete(c);
            self._className = [...s].join(" ");
          },
          toggle(c, force) {
            const s = this._set();
            const on = typeof force === "boolean" ? force : !s.has(c);
            if (on) s.add(c);
            else s.delete(c);
            self._className = [...s].join(" ");
            return on;
          },
          contains(c) {
            return this._set().has(c);
          },
        };
      }
      get className() {
        return this._className;
      }
      set className(v) {
        this._className = String(v || "");
      }
      get parentElement() {
        return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
      }
      get isConnected() {
        let p = this.parentNode;
        while (p) {
          if (p.isRootStream) return true;
          p = p.parentNode;
        }
        return Boolean(this.isRootStream);
      }
      get childElementCount() {
        return this.children.filter((c) => c.nodeType === 1).length;
      }
      get firstElementChild() {
        return this.children.find((c) => c.nodeType === 1) || null;
      }
      get nextElementSibling() {
        if (!this.parentNode) return null;
        const sibs = this.parentNode.children;
        const idx = sibs.indexOf(this);
        for (let i = idx + 1; i < sibs.length; i += 1) {
          if (sibs[i].nodeType === 1) return sibs[i];
        }
        return null;
      }
      get textContent() {
        if (this.nodeType === 3) return this._textContent;
        if (this.children.length === 0) return this._textContent;
        return this.children.map((c) => c.textContent).join("");
      }
      set textContent(v) {
        this.children = [];
        this._innerHTML = "";
        this._textContent = String(v ?? "");
      }
      get innerHTML() {
        return this._innerHTML;
      }
      set innerHTML(v) {
        this.children = [];
        this._textContent = "";
        this._innerHTML = String(v ?? "");
        const spanMatch = /<span>([^<]*)<\/span>/.exec(this._innerHTML);
        if (spanMatch) this._textContent = spanMatch[1];
      }
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      }
      getAttribute(k) {
        return this.attributes.has(k) ? this.attributes.get(k) : null;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      click() {
        for (const fn of this.listeners.get("click") || []) {
          fn({ stopPropagation() {}, preventDefault() {} });
        }
      }
      _detachFromParent() {
        if (this.parentNode) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        }
      }
      appendChild(node) {
        if (!node) return node;
        if (node.nodeType === 11) {
          for (const ch of [...node.children]) this.appendChild(ch);
          return node;
        }
        node._detachFromParent();
        node.parentNode = this;
        this.children.push(node);
        return node;
      }
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") {
            const t = new MiniNode("#text");
            t._textContent = n;
            this.appendChild(t);
          } else if (n) {
            this.appendChild(n);
          }
        }
      }
      prepend(node) {
        node._detachFromParent();
        node.parentNode = this;
        this.children.unshift(node);
      }
      after(node) {
        if (!this.parentNode) return;
        node._detachFromParent();
        const idx = this.parentNode.children.indexOf(this);
        node.parentNode = this.parentNode;
        this.parentNode.children.splice(idx + 1, 0, node);
      }
      insertBefore(node, ref) {
        if (!ref) return this.appendChild(node);
        node._detachFromParent();
        const idx = this.children.indexOf(ref);
        node.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        return node;
      }
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this._innerHTML = "";
        this._textContent = "";
        this.append(...nodes);
      }
      remove() {
        this._detachFromParent();
      }
      insertAdjacentHTML(_pos, html) {
        const sp = new MiniNode("span");
        sp.innerHTML = html;
        this.appendChild(sp);
      }
      matchesSimple(sel) {
        const clean = sel.trim();
        if (clean === '[data-cot-lead-slot="1"]') return this.dataset.cotLeadSlot === "1";
        if (clean === '[data-turn-action="copy"]') return this.dataset.turnAction === "copy";
        if (clean.startsWith(".")) {
          const classes = clean.split(".").filter(Boolean);
          return classes.every((c) => this.classList.contains(c));
        }
        return false;
      }
      querySelector(sel) {
        const trimmed = sel.trim();
        if (trimmed.startsWith(":scope > ")) {
          const sub = trimmed.slice(":scope > ".length).trim();
          for (const ch of this.children) {
            if (ch.nodeType === 1 && ch.matchesSimple(sub)) return ch;
          }
          return null;
        }
        const visit = (root) => {
          for (const ch of root.children) {
            if (ch.nodeType !== 1) continue;
            if (ch.matchesSimple(trimmed)) return ch;
            const hit = visit(ch);
            if (hit) return hit;
          }
          return null;
        };
        return visit(this);
      }
    }
    return {
      MiniNode,
      document: {
        createElement: (tag) => new MiniNode(tag),
        createDocumentFragment: () => new MiniNode("#fragment"),
      },
    };
  };

  const syncStart = clientSrc.indexOf("function populateLiveExecutionHud(");
  const syncEnd = clientSrc.indexOf("const activeInspectorStreamsBySessionKey = new Map();");
  assert.ok(syncStart > 0 && syncEnd > syncStart);
  const extractedReconcilerBlock = clientSrc.slice(syncStart, syncEnd);

  const { MiniNode, document: miniDoc } = makeMiniDom();
  let copiedClipboardPayload = "";
  const sandbox = {
    document: miniDoc,
    window: { setTimeout: () => 1, clearTimeout: () => {} },
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copiedClipboardPayload = txt;
        },
      },
    },
    HTMLTextAreaElement: class {},
    Event: class {},
    hubFocusedGitRadar: { files: [] },
    hubFocusedProjectPath: "/repo",
    activeOpenSplitFileFn: null,
    activeInspectedConversation: null,
    draftTextBySessionKey: new Map(),
    threadInspector: new MiniNode("div"),
    turnDiffHoverCardEl: new MiniNode("div"),
    turnDiffHoverHideTimer: 0,
    activeTurnDiffAnchorEl: null,
    L: (_zh, en) => en,
    isOrcaZh: () => false,
    normalizePosix: (p) => String(p || "").replace(/\\/g, "/"),
    createSyncedBreathDot: (sz = 0, title = "") => {
      const d = miniDoc.createElement("span");
      d.className = "mhh-breath-dot";
      if (sz > 0) {
        d.style.width = `${sz}px`;
        d.style.height = `${sz}px`;
      }
      d.style.animationDelay = "-420ms";
      if (title) d.title = title;
      return d;
    },
    buildClientChecklistGlyphSvg: (st) => `<svg data-st="${st}"></svg>`,
    buildOemBrandSvg: (h) => `<svg data-h="${h}"></svg>`,
    formatHarnessDisplayName: (h) => String(h || "Antigravity"),
    buildQuietCotSparkSvg: () => "<svg data-spark='1'></svg>",
    buildFileTypeBadgeNode: () => miniDoc.createElement("span"),
    buildFolderSvg: () => "<svg></svg>",
    inferClientFileTypeMeta: () => ({ isImage: false }),
    bindResilientLocalImage: () => {},
    copyAttachmentItemToClipboard: async () => {},
    previewAttachedItemInPlace: async () => {},
    openSmartFileOrArtifactInOrca: async () => {},
    buildFormattedTurnFragment: (txt) => {
      const frag = miniDoc.createDocumentFragment();
      const p = miniDoc.createElement("p");
      p.textContent = String(txt || "");
      frag.appendChild(p);
      return frag;
    },
  };
  const exported = vm.runInNewContext(
    `${extractedReconcilerBlock}\n;({ populateLiveExecutionHud, createTurnDomElement, syncTurnDomElement });`,
    sandbox
  );

  const streamEl = new MiniNode("div");
  streamEl.isRootStream = true;
  const hudEl = new MiniNode("div");
  streamEl.appendChild(hudEl);

  // Frame 1: Live assistant turn with initial reasoning + initial intermediate reply + Copy action bar
  const act = { harness: "antigravity", projectPath: "/repo", files: [] };
  const liveTurn = {
    role: "assistant",
    harness: "antigravity",
    modelLabel: "Gemini Carbon",
    thoughts: ["Telemetry audit step 1."],
    tools: [{ name: "edit_file", filePath: "/repo/app.js", isEdit: true, added: 4, deleted: 1 }],
    checklist: [{ status: "in_progress", title: "Patch reconciler" }],
    body: "Initial streaming paragraph.",
    isThinkingOnly: false,
    timestamp: "2026-12-23T08:00:00.000Z",
  };
  const turnEl = exported.createTurnDomElement(liveTurn, act, "", {
    isLatestTurn: true,
    isLiveRunning: true,
    forceExpanded: true,
    turnIndex: 1,
  });
  streamEl.insertBefore(turnEl, hudEl);

  const initialBreathDot = turnEl.querySelector(".mhh-breath-dot");
  const initialDiffPill = turnEl.querySelector(".mhh-ti-cot-diff-pill");
  const initialActionsBar = turnEl.querySelector(":scope > .mhh-ti-turn-actions");
  const initialCopyBtn = turnEl.querySelector('[data-turn-action="copy"]');
  assert.ok(initialBreathDot, "Live turn must mount .mhh-breath-dot");
  assert.ok(initialDiffPill, "Live turn with edited files must mount .mhh-ti-cot-diff-pill");
  assert.ok(initialActionsBar && initialCopyBtn, "Live turn with prose body must mount .mhh-ti-turn-actions Copy button");

  // Frame 2 & Frame 3: Stream more thoughts, another tool edit, and updated body tokens (simulating 650ms poll + 1000ms tail)
  liveTurn.thoughts.push("Evaluating GPU compositor subpixel AA isolation.");
  liveTurn.tools.push({ name: "edit_file", filePath: "/repo/app.js", isEdit: true, added: 8, deleted: 2 });
  liveTurn.body = "Initial streaming paragraph.\nUpdated final streaming sentence.";
  const afterFrame2 = exported.syncTurnDomElement(turnEl, liveTurn, act, "", {
    isLatestTurn: true,
    isLiveRunning: true,
    forceExpanded: true,
    turnIndex: 1,
    streamEl,
  });
  const afterFrame3Unchanged = exported.syncTurnDomElement(turnEl, liveTurn, act, "", {
    isLatestTurn: true,
    isLiveRunning: true,
    forceExpanded: true,
    turnIndex: 1,
    streamEl,
  });

  assert.equal(afterFrame2, turnEl, "Turn root DOM element must NEVER be replaced during streaming");
  assert.equal(afterFrame3Unchanged, turnEl);
  assert.equal(
    turnEl.querySelector(".mhh-breath-dot"),
    initialBreathDot,
    ".mhh-breath-dot DOM node must remain 100% mounted without phase reset across streaming ticks"
  );
  assert.equal(
    turnEl.querySelector(".mhh-ti-cot-diff-pill"),
    initialDiffPill,
    ".mhh-ti-cot-diff-pill DOM node must remain mounted in place while line counts update"
  );
  assert.equal(
    turnEl.querySelector(":scope > .mhh-ti-turn-actions"),
    initialActionsBar,
    ".mhh-ti-turn-actions bar must NEVER unmount or re-trigger hover opacity transition while streaming"
  );
  assert.equal(
    turnEl.querySelector('[data-turn-action="copy"]'),
    initialCopyBtn,
    "Copy button DOM reference must remain strictly identical across all streaming ticks"
  );

  // Clicking the persistent Copy button must copy the LATEST streamed body text, not stale Frame-1 closure text!
  initialCopyBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copiedClipboardPayload, "Initial streaming paragraph.\nUpdated final streaming sentence.");

  // Live Execution HUD must also preserve its `.mhh-breath-dot` node across live telemetry updates
  exported.populateLiveExecutionHud(hudEl, {
    activityState: "running",
    modelLabel: "Gemini Carbon",
    checklist: [
      { status: "done", title: "Step 1" },
      { status: "in_progress", title: "Step 2" },
    ],
  });
  const hudDot1 = hudEl.querySelector(".mhh-breath-dot");
  assert.ok(hudDot1);
  exported.populateLiveExecutionHud(hudEl, {
    activityState: "running",
    modelLabel: "Gemini Carbon",
    checklist: [
      { status: "done", title: "Step 1" },
      { status: "done", title: "Step 2" },
      { status: "in_progress", title: "Step 3" },
    ],
  });
  assert.equal(
    hudEl.querySelector(".mhh-breath-dot"),
    hudDot1,
    "populateLiveExecutionHud must update checklist steps in place without recreating its breathing dot"
  );

  // 5) Standalone Turn Worker CJS Bundle must invoke runDetachedTurnWorkerFromJobFile AT MOST ONCE (no duplicate footer call)
  const { buildStandaloneTurnWorkerCjsBundle } = require(builderPath);
  if (typeof buildStandaloneTurnWorkerCjsBundle === "function") {
    const workerBundle = buildStandaloneTurnWorkerCjsBundle();
    const invokeMatches = workerBundle.match(/runDetachedTurnWorkerFromJobFile\(/g) || [];
    // Inside bundled source: 1 function definition + 1 `if (require.main === module ...)` entry + 1 `module.exports` key (0 outer duplicate calls)
    assert.equal(
      workerBundle.includes("__turnWorker.runDetachedTurnWorkerFromJobFile("),
      false,
      "Standalone detachedTurnWorker.cjs bundle must never double-invoke runDetachedTurnWorkerFromJobFile in outer footer"
    );
    assert.ok(invokeMatches.length <= 2);
  } else {
    const builderSrc = fs.readFileSync(builderPath, "utf8");
    assert.doesNotMatch(builderSrc, /__turnWorker\.runDetachedTurnWorkerFromJobFile\(/);
  }
});
