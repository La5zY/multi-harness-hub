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

const { verifyOrcaPluginFreshness, PLUGIN_DIR } = require("../../scripts/build-orca-plugin");
const { registerOrcaBotToolsMcpServer } = require("../../src/core/mcpSync");
const { _writeTaskState, getProjectTaskBoard } = require("../../src/core/taskBoard");

const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, "../..");

test("Orca plugin manifests, bundles, themes, and assets are fresh and structurally valid", () => {
  const freshness = verifyOrcaPluginFreshness();
  assert.equal(freshness.ok, true, `Stale Orca artifacts: ${freshness.stale.join(", ")}`);

  const localManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "orca-plugin.json"), "utf8"));
  const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "orca-plugin.json"), "utf8"));

  assert.equal(localManifest.manifestVersion, 2);
  assert.equal(localManifest.pluginApi, 1);
  assert.equal(localManifest.execution, "trusted-worker");
  assert.equal(rootManifest.manifestVersion, 2);
  assert.equal(rootManifest.id, localManifest.id);
  assert.equal(rootManifest.version, localManifest.version);

  const commandMap = new Map(localManifest.contributes.commands.map((c) => [c.id, c]));
  for (const kb of localManifest.contributes.keybindings) {
    assert.ok(commandMap.has(kb.command), `Unknown keybinding command ${kb.command}`);
    assert.equal(kb.when || commandMap.get(kb.command).when, commandMap.get(kb.command).when);
  }
  for (const sb of localManifest.contributes.statusBarItems) {
    if (sb.command) assert.ok(commandMap.has(sb.command), `Unknown status bar command ${sb.command}`);
  }

  // 校验子目录清单与根目录清单指向的所有真实文件均存在且格式合法
  for (const [baseDir, mf] of [
    [PLUGIN_DIR, localManifest],
    [ROOT, rootManifest],
  ]) {
    assert.equal(fs.existsSync(path.join(baseDir, mf.main)), true, mf.main);
    assert.equal(fs.existsSync(path.join(baseDir, mf.icon)), true, mf.icon);
    for (const p of mf.contributes.panels) {
      assert.equal(fs.existsSync(path.join(baseDir, p.entry)), true, p.entry);
    }
    for (const th of mf.contributes.themes) {
      const parsed = JSON.parse(fs.readFileSync(path.join(baseDir, th.path), "utf8"));
      assert.ok(["dark", "light"].includes(parsed.base));
      assert.ok(parsed.tokens["--background"]);
      assert.ok(Array.isArray(parsed.tokenColors) && parsed.tokenColors.length > 0);
    }
    for (const tt of mf.contributes.terminalThemes) {
      const parsed = JSON.parse(fs.readFileSync(path.join(baseDir, tt.path), "utf8"));
      assert.equal(parsed.schemaVersion, 1);
      assert.ok(["dark", "light"].includes(parsed.mode));
      assert.ok(parsed.terminal.background && parsed.terminal.foreground);
    }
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

  const mockOrca = {
    api: { major: 1, minor: 3 },
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === "agents.list") return { agents: liveAgents };
        if (method === "statusBar.update") {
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
      register: (id, fn) => commands.set(id, fn),
    },
    events: {
      on: (name, fn) => events.set(name, fn),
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
  "Orca Prism deeply couples Agent Sessions into [data-sidebar-content-shell], Nexus into Center Stage, Full-Window Modals, and hides internal subagent clutter",
  {
    skip: !process.env.HUB_TEST_CHROMIUM && "Set HUB_TEST_CHROMIUM to run the Orca Prism deep host coupling fixture",
  },
  async (t) => {
    const { startOrcaPrismServer, isOrcaMainWorkbenchTarget } = require("../../orca-prism/orcaPrismDaemon");
    const { buildMacLauncherAppBundle } = require("../../orca-prism/installOrcaPrism");

    assert.equal(isOrcaMainWorkbenchTarget({ type: "page", url: "file:///Applications/Orca.app/Contents/Resources/app.asar/out/renderer/index.html" }), true);
    assert.equal(isOrcaMainWorkbenchTarget({ type: "page", url: "devtools://devtools/bundled/inspector.html" }), false);
    assert.equal(isOrcaMainWorkbenchTarget({ type: "iframe", url: "file:///Applications/Orca.app/Contents/Resources/app.asar/out/renderer/index.html" }), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orca-prism-"));
    const baseHome = path.join(tmpDir, "home");
    const projDir = path.join(tmpDir, "code-harness");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "README.md"), "# Code Harness\n", "utf8");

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
        goal: "Couple Hub deeply into Orca host shell",
        cycleId: "prism-cycle-1",
        tasks: [
          { id: "t1", title: "Left sidebar mount", assignee: "antigravity", status: "done", dependsOn: [] },
          { id: "t2", title: "Center Nexus stage", assignee: "codex", status: "done", dependsOn: ["t1"] },
        ],
      },
      baseHome
    );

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
            sessions: [
              {
                id: "sess-live-agy",
                harness: "antigravity",
                title: "Coding-Multi-Harness Hub",
                summary: "Deep Orca host coupling",
                projectId: "proj-harness",
                projectName: "Code Harness",
                projectPath: projDir,
                belongsToRealProject: true,
                updatedAt: Date.now(),
                files: [{ name: "README.md", path: path.join(projDir, "README.md") }],
                filesLabel: "README.md",
              },
            ],
          },
        ],
        sessions: [
          {
            id: "sess-live-agy",
            harness: "antigravity",
            title: "Coding-Multi-Harness Hub",
            summary: "Deep Orca host coupling",
            projectId: "proj-harness",
            projectName: "Code Harness",
            projectPath: projDir,
            belongsToRealProject: true,
            updatedAt: Date.now(),
            files: [{ name: "README.md", path: path.join(projDir, "README.md") }],
            filesLabel: "README.md",
          },
        ],
        standaloneSessions: [],
        counts: { all: 1, antigravity: 1, codex: 0, claude: 0 },
      }),
      get: () => ({ resolveCliBinary: () => "" }),
    };

    const prism = await startOrcaPrismServer({
      baseHome,
      userDataDir: path.join(tmpDir, "orca-userdata"),
      allowOrcaCli: false,
      autoAttach: false,
      enableSse: false,
      registry: fakeRegistry,
      news: {
        getCachedEdition: () => ({ schemaVersion: 3, updatedAt: Date.now(), feedsKey: "[]", items: [] }),
        isFresh: () => true,
        getEdition: async () => ({ items: [] }),
      },
    });

    // 构造模拟真实 Orca 主渲染窗口 DOM（含 [data-sidebar-content-shell]、[data-app-page-column] 与 Unknown location 子代理噪音行）
    const hostServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!DOCTYPE html><html class="light"><head><meta charset="UTF-8" /></head><body>
        <div class="app-shell-frame" style="display:flex;width:1280px;height:800px;">
          <div data-app-left-column="" style="width:280px;height:800px;display:flex;flex-direction:column;">
            <div data-sidebar-content-shell="" style="position:relative;flex:1;display:flex;flex-direction:column;overflow:hidden;">
              <div data-sidebar-content-viewport="" style="flex:1;overflow-y:auto;">
                <div id="native-bots-list">Bots + New bot</div>
                <div data-repo-header-id="repo-1"><div data-repo-header-drag-handle=""><div class="truncate">Code Harness</div></div></div>
                <div role="option" aria-current="page" data-worktree-id="repo-1::${projDir}">
                  <div data-worktree-card-surface="true" data-worktree-card-active="primary" style="width:260px;height:52px;border-radius:8px;overflow:hidden;">
                    <span data-worktree-title-inline-rename="">Code Harness</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div data-workspace-shell-content="" style="flex:1;display:flex;flex-direction:column;position:relative;">
            <div data-window-controls-inset="" style="position:absolute;top:0;right:12px;width:72px;height:36px;"></div>
            <div data-app-page-column="" style="position:relative;flex:1;">
              <div data-state="open" id="unknown-group">
                <div>Unknown location 2</div>
                <div class="group/session-row">Agent: Dossier written to /Users/demo/.gemini/antigravity/brain/1d68a0fc/scratch/openai.md · 1 msgs</div>
                <div class="group/session-row">Agent: Survey complete /.gemini/antigravity/brain/1d68a0fc/scratch/a.md and summary sent to parent agent.</div>
              </div>
              <div class="group/session-row" id="real-session-row">Coding-Multi-Harness Hub · 6088 steps</div>
            </div>
          </div>
        </div>
        <output id="prism-out"></output>
        <script>${prism.buildClientBootstrapExpression()}</script>
        <script>
          setTimeout(async () => {
            const shell = document.querySelector("[data-sidebar-content-shell]");
            const noCoveringIframe = !document.getElementById("mhh-orca-left-dock") && !document.getElementById("mhh-orca-left-mode-btn");
            const activeWtCard = document.querySelector('[data-worktree-card-surface="true"]');
            const prismCanvas = activeWtCard?.querySelector("canvas.pixel-prism-canvas");
            const nativeConvs = document.getElementById("mhh-orca-native-convs");
            const pill = document.getElementById("mhh-orca-topbar-pill");
            const pillBadge = pill?.querySelector(".mhh-pill-badge");
            const unknownGroupHidden = document.getElementById("unknown-group")?.style.display === "none";
            const realRowVisible = document.getElementById("real-session-row")?.style.display !== "none";

            // 1) 打开中栏 Nexus 看板并校验挂载在 [data-app-page-column] 内
            document.getElementById("mhh-orca-pill-nexus")?.click();
            const deck = document.getElementById("mhh-orca-center-deck");
            const deckVisibleAfterClick = Boolean(deck && !deck.hidden && deck.parentElement?.hasAttribute("data-app-page-column"));

            // 2) 触发 ⌥⌘P 全局速切，校验宽幅模态框在顶层主窗口打开
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, metaKey: true, bubbles: true }));
            await new Promise((r) => setTimeout(r, 260));
            const modalRoot = document.getElementById("mhh-orca-top-modal-root");
            const topModalOpen = Boolean(modalRoot && !modalRoot.hidden && modalRoot.textContent.includes("Code Harness"));

            // 3) 测试原生历史会话折叠切换且不移除原生 Bots 节点
            const collapsed = window.__MHH_ORCA_PRISM_API__?.toggleSidebarPeek();
            const nativeUntouched = Boolean(document.getElementById("native-bots-list"));
            const restored = window.__MHH_ORCA_PRISM_API__?.toggleSidebarPeek() === false;

            const ok = Boolean(
              noCoveringIframe &&
              activeWtCard?.classList.contains("mhh-has-prism-wave") &&
              prismCanvas &&
              prismCanvas.width > 0 &&
              nativeConvs &&
              nativeConvs.parentElement === shell &&
              pill &&
              pillBadge?.textContent === "2/2" &&
              unknownGroupHidden &&
              realRowVisible &&
              deckVisibleAfterClick &&
              topModalOpen &&
              collapsed === true &&
              nativeUntouched &&
              restored
            );
            document.getElementById("prism-out").textContent = ok ? "orca-prism-coupled-ok" : "orca-prism-fail";
          }, 650);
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
        "--virtual-time-budget=2200",
        "--dump-dom",
        url,
      ],
      { encoding: "utf8", timeout: 25000 }
    );
    assert.match(dom, /<output id="prism-out">orca-prism-coupled-ok<\/output>/);
  }
);

test("orcaSessionHistory extracts clean User vs Assistant turns, filters GENERIC tool noise, and disambiguates files", () => {
  const {
    buildOrcaConversationOpenPayload,
    isVsCodeAntigravityIdeTranscript,
  } = require("../../orca-plugin/src/orcaSessionHistory");
  const { resolveOrcaUserDataDir, readOrcaDevToolsPortInfo } = require("../../orca-plugin/src/embeddedPrismHost");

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
        content: "Connected both historical conversations and clickable [README.md](file://" + fileReadme + ") tabs.",
      },
    ];
    fs.writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const session = {
      id: "conv-123",
      harness: "antigravity",
      title: "Cache-To-Cache Direct Semantic Communication",
      meta: "Antigravity · 159 steps",
      filePath: transcriptPath,
      projectPath: projRoot,
      projectName: "AI_Decade_Mastery_Lab",
      files: [fileReadme, fileA, fileB, path.join(projRoot, "nonexistent.js")],
    };

    assert.equal(isVsCodeAntigravityIdeTranscript(session, transcriptPath, tmpHome), true);
    const payload = buildOrcaConversationOpenPayload(session, {
      projectPath: projRoot,
      workspaceId: "folder:ai-lab",
      baseHome: tmpHome,
    });
    assert.equal(payload.kind, "openConversationInOrca");
    assert.equal(payload.canDirectOrcaChatResume, false);
    assert.equal(payload.turns.length, 2);
    assert.equal(payload.turns[0].role, "user");
    assert.equal(payload.turns[0].body, "Connect historical chats and files in Orca.");
    assert.equal(payload.turns[1].role, "assistant");
    assert.ok(!payload.turns.some((t) => t.body.includes("RAW_TOOL_STDOUT_SHOULD_BE_FILTERED")));
    assert.deepEqual(
      payload.files.map((f) => f.name),
      ["README.md", "src/index.js", "test/index.js"]
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
