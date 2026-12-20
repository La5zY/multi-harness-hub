// 核对命令、菜单、界面消息、MCP 工具与发布检查
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "../..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const manifest = require("../../package.json");
const { verifyCodeQLReport } = require("../../scripts/verify-codeql-report");
const collect = (s, regex) => new Set(Array.from(s.matchAll(regex), m => m[1]));

// 注册、手动同步和卸载共用三家的实际配置格式。整个过程只读写临时用户目录。
test("MCP updates isolate invalid documents, preserve user settings and skip unchanged files", t => {
  const { registerBuiltinHubMcpServer, unregisterBuiltinHubMcpServer, resolveConfigPaths,
    syncMcpServers, parseCodexMcpToml } = require("../../src/core/mcpSync");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-config-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const config = resolveConfigPaths(baseHome);
  const opts = { baseHome, serverScriptPath: path.join(root, "src/mcp/hubMcpServer.js"), nodeBin: process.execPath };
  const servers = [{ name: "docs", url: "https://example.org/tools" }];
  fs.mkdirSync(path.dirname(config.antigravityMcp), { recursive: true });
  fs.writeFileSync(config.antigravityMcp, '["keep"]');
  fs.writeFileSync(config.claudeJson, '{"mcpServers":["keep"]}');
  const registered = registerBuiltinHubMcpServer(opts);
  assert.deepEqual(registered.registered, ["codex"]);
  const partial = syncMcpServers({ baseHome, servers });
  assert.deepEqual(partial.syncedHarnesses, ["codex"]);
  assert.equal(partial.errors.length, 2);
  assert.equal(fs.readFileSync(config.antigravityMcp, "utf8"), '["keep"]');
  assert.equal(fs.readFileSync(config.claudeJson, "utf8"), '{"mcpServers":["keep"]}');
  assert.equal(parseCodexMcpToml(fs.readFileSync(config.codexToml, "utf8")).get("docs").url, servers[0].url);

  fs.writeFileSync(config.antigravityMcp, "{}");
  fs.writeFileSync(config.claudeJson, JSON.stringify({ theme: "dark", mcpServers: {
    "harness-hub": { command: "previous", args: ["old.js"], disabled: true, env: { LOCAL: "keep" } },
  }}));
  const apply = () => {
    assert.equal(registerBuiltinHubMcpServer(opts).registered.length, 3);
    assert.equal(syncMcpServers({ baseHome, servers }).syncedHarnesses.length, 3);
  };
  apply();
  const files = [config.claudeJson, config.antigravityMcp, config.codexToml];
  const stamps = () => files.map(f => fs.statSync(f, { bigint: true }).ino);
  const before = stamps();
  apply();
  assert.deepEqual(stamps(), before);
  const claude = JSON.parse(fs.readFileSync(config.claudeJson, "utf8"));
  assert.equal(claude.theme, "dark");
  assert.equal(claude.mcpServers["harness-hub"].disabled, true);
  assert.equal(claude.mcpServers["harness-hub"].env.LOCAL, "keep");
  assert.equal(claude.mcpServers.docs.type, "http");
  assert.equal(unregisterBuiltinHubMcpServer(opts).removed.length, 3);
  assert.equal(unregisterBuiltinHubMcpServer(opts).removed.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(config.claudeJson, "utf8")).mcpServers.docs.url, servers[0].url);
});

test("an older extension window cannot undo the installed MCP registration after an upgrade or rollback", t => {
  const { registerBuiltinHubMcpServer, resolveConfigPaths, parseCodexMcpToml } = require("../../src/core/mcpSync");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-mcp-upgrade-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const extensions = path.join(baseHome, "extensions");
  const id = "open-harness.multi-harness-hub";
  const script = version => path.join(extensions, id + "-" + version, "src", "mcp", "hubMcpServer.js");
  const register = version => registerBuiltinHubMcpServer({ baseHome, nodeBin: process.execPath, serverScriptPath: script(version) });
  const config = resolveConfigPaths(baseHome);
  for (const version of ["2.0.0", "3.0.0"]) {
    fs.mkdirSync(path.dirname(script(version)), { recursive: true });
    fs.writeFileSync(script(version), "");
  }
  for (const active of ["3.0.0", "2.0.0"]) {
    fs.writeFileSync(path.join(extensions, "extensions.json"), JSON.stringify([
      { identifier: { id }, version: active, relativeLocation: id + "-" + active },
    ]));
    assert.equal(register(active).registered.length, 3);
    assert.deepEqual(register(active === "3.0.0" ? "2.0.0" : "3.0.0").registered, []);
    for (const file of [config.claudeJson, config.antigravityMcp, config.codexToml]) {
      const raw = fs.readFileSync(file, "utf8");
      const entry = file === config.codexToml ? parseCodexMcpToml(raw).get("harness-hub") : JSON.parse(raw).mcpServers["harness-hub"];
      assert.deepEqual(entry.args, [script(active)]);
    }
  }
});

test("native step defaults preserve explicit choices, TOML quotes and repeated startup", t => {
  const { ensureNativeThinkingEnabled } = require("../../src/core/mcpSync");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-step-defaults-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agy = path.join(home, ".gemini/config/config.json");
  const claude = path.join(home, ".claude/settings.json");
  const codex = path.join(home, ".codex/config.toml");
  for (const file of [agy, claude, codex]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(agy, '{"userSettings":{"verboseAgentChat":false}}');
  const settings = '{"alwaysThinkingEnabled":false,"showThinkingSummaries":false}';
  fs.writeFileSync(claude, settings);
  const toml = '"model_reasoning_summary" = "none"\n[features]\nconcurrent_reasoning_summaries = false\n[desktop]\nconversationDetailMode = "STEPS_PROSE"\n';
  fs.writeFileSync(codex, toml);
  assert.deepEqual(ensureNativeThinkingEnabled(home).updated, ["antigravity"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(agy, "utf8")).userSettings, {
    verboseAgentChat: false, verboseConversationSteps: true, contextUsageIndicatorEnabled: true,
  });
  assert.equal(fs.readFileSync(claude, "utf8"), settings);
  assert.equal(fs.readFileSync(codex, "utf8"), toml);
  fs.writeFileSync(codex, "[desktop]\r\n");
  assert.deepEqual(ensureNativeThinkingEnabled(home).updated, ["codex"]);
  assert.equal(fs.readFileSync(codex, "utf8"), 'model_reasoning_summary = "detailed"\r\n[desktop]\r\nconversationDetailMode = "STEPS_EXECUTION"\r\n');
  assert.deepEqual(ensureNativeThinkingEnabled(home).updated, []);
});

test("Codex preserves TOML examples and array tables and refuses ambiguous environment merges", t => {
  const { registerBuiltinHubMcpServer, resolveConfigPaths, parseCodexMcpToml,
    ensureNativeThinkingEnabled } = require("../../src/core/mcpSync");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-toml-"));
  t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
  const file = resolveConfigPaths(baseHome).codexToml;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const apply = () => registerBuiltinHubMcpServer({ baseHome, nodeBin: path.join(baseHome, "Code"),
    serverScriptPath: path.join(root, "src/mcp/hubMcpServer.js") });
  const example = 'developer_instructions = """\n[mcp_servers.harness-hub]\n[features]\nexample = "only"\n"""\nmodel = "keep"\n';
  const server = '[ mcp_servers . "harness-hub" ]\ncommand = "node"\nargs = [\n "old.js", # old\n]\n';
  const other = '[[agents]]\nname = "another"\nargs = ["other.js"]\n';
  const env = '[mcp_servers.harness-hub.env]\nLOCAL = "keep"\n';
  const original = example + server + env + other;
  assert.equal(parseCodexMcpToml(example).size, 0);
  assert.deepEqual(parseCodexMcpToml(original).get("harness-hub").args, ["old.js"]);
  fs.writeFileSync(file, original);
  assert.deepEqual(apply().errors, []);
  ensureNativeThinkingEnabled(baseHome);
  const result = fs.readFileSync(file, "utf8");
  assert.ok(result.includes(example) && result.includes(other));
  assert.ok(!result.includes("old.js"));
  assert.deepEqual(parseCodexMcpToml(result).get("harness-hub").env, { LOCAL: "keep", ELECTRON_RUN_AS_NODE: "1" });
  for (const line of ['env = { LOCAL = "keep" }', 'env.LOCAL = "keep"', 'description = """unfinished']) {
    const ambiguous = server + line + "\n";
    fs.writeFileSync(file, ambiguous);
    assert.match(apply().errors.join(" "), /codex config\.toml/);
    assert.equal(fs.readFileSync(file, "utf8"), ambiguous);
  }
});

test("release review requires security and quality rules plus an explicit empty result set", () => {
  const rules = ["js/file-system-race", "js/missing-origin-check", "js/remote-property-injection",
    "js/unused-local-variable", "js/trivial-conditional"].map(id => ({ id }));
  const tool = { driver: { name: "CodeQL", rules: [] }, extensions: [{ rules }] };
  const clean = { tool, results: [] };
  const check = (...runs) => verifyCodeQLReport({ version: "2.1.0", runs });
  assert.equal(check(clean), rules.length);
  assert.equal(check({ tool: { driver: { name: "CodeQL", rules } }, results: [] }), rules.length);
  assert.throws(() => check(), /invalid/);
  assert.throws(() => check({ tool }), /Incomplete/);
  assert.throws(() => check({ ...clean, invocations: [{ executionSuccessful: false }] }), /Incomplete/);
  assert.throws(() => check(clean, { tool, results: [{ level: "note" }] }), /1 finding/);
  assert.throws(() => check({ tool: { driver: tool.driver }, results: [] }), /Missing expected/);
  assert.throws(() => check({ tool, results: Array(43).fill({}) }), /43 finding/);
  const finding = { ruleId: "js/unused-local-variable", message: { text: "raw message" },
    locations: [{ physicalLocation: { artifactLocation: { uri: "src/example.js" }, region: { startLine: 8 } } }] };
  assert.throws(() => check({ tool, results: [finding, finding] }), {
    message: 'CodeQL reported 2 finding(s)\n["js/unused-local-variable","src/example.js",8]',
  });
});

test("公开命令、菜单、快捷键与三个 Webview 的消息都有实际接收入口", () => {
  const manifestCommands = new Set(manifest.contributes.commands.map(c => c.command));
  assert.equal(manifestCommands.size, manifest.contributes.commands.length);
  const registrations = collect(read("src/extension.js"), /registerCommand\(\s*"([^"]+)"/g);
  const inventory = read("docs/feature-verification.md");
  for (const id of manifestCommands) {
    assert.ok(registrations.has(id), id);
    assert.ok(inventory.includes("`" + id.slice("harnessHub.".length) + "`"), "Missing command in feature inventory: " + id);
  }
  for (const setting of Object.keys(manifest.contributes.configuration.properties)) {
    assert.ok(inventory.includes("`" + setting.slice("harnessHub.".length) + "`"), "Missing setting: " + setting);
  }
  const focus = Object.values(manifest.contributes.views).flat().map(v => v.id + ".focus");
  for (const { command } of [...Object.values(manifest.contributes.menus).flat(), ...manifest.contributes.keybindings]) {
    assert.ok(manifestCommands.has(command) || focus.includes(command), command);
  }
  const pairs = [
    ["media/agentSessionsSidebar.js", "src/services/agentSessionsSidebar.js"],
    ["media/nexusDashboard.js", "src/services/nexusDashboardPanel.js"],
    ["media/sideDropzone.js", "src/services/sideChatDropzoneProvider.js"],
  ];
  for (const [client, host] of pairs) {
    const messages = collect(read(client), /(?:\btype:\s*|post\()["']([a-zA-Z]+)["']/g);
    const routes = collect(read(host), /case "([a-zA-Z]+)":/g);
    assert.deepEqual([...messages].sort(), [...routes].sort(), client);
    for (const name of messages) assert.ok(inventory.includes("`" + name + "`"), "Undocumented UI action: " + name);
  }
  const deploySrc = read("scripts/deploy.js");
  assert.match(deploySrc, /\bpackageVsix\s*\(/, "scripts/deploy.js must explicitly invoke packageVsix() so fresh code is packaged before install");
});

// 只在临时目录写入时间戳。模拟 Vibrancy 1.7.1 的序列化方式，其他导入可位于 Hub 样式两侧。
test("Liquid Glass verifies the complete bundled CSS on install and same-marker upgrades", async t => {
  const { wrapGlassStyle, containsGlassStyle, ensureGlassBundle } = require("../../src/core/glassImports");
  const { recordVibrancySideDropzoneStamp, readVibrancySideDropzoneStamp, evaluateVibrancySideDropzoneLiveState } =
    require("../../src/core/mcpSync");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-glass-upgrade-"));
  t.after(() => fs.rmSync(baseHome, { recursive:true, force:true }));
  const css = read("themes/glass.css");
  const theme = "Custom theme (use imports)";
  const bundle = (style, chosen = theme) => "/* VSCODE-VIBRANCY-START */ global.vscode_vibrancy_plugin = " +
    JSON.stringify({ config:{ theme:chosen }, imports:{ css:"<style>A</style>" + wrapGlassStyle(style) + "<style>B</style>" } });
  let main = "original", updates = 0;
  const old = bundle(css + "/* previous release */");
  assert.equal(containsGlassStyle(old, css), false);
  const apply = (next, force = false) => ensureGlassBundle({
    css, theme, force, readMain: () => main,
    update: async () => { updates++; main = next; },
    recordChange: () => recordVibrancySideDropzoneStamp({ baseHome, patchedDuringPid:101, nowMs:10000 + updates }),
  });
  assert.equal(await apply(main), false);
  assert.equal(readVibrancySideDropzoneStamp(baseHome), null, "cancelled install records no stamp");
  assert.equal(await apply(bundle(css)), true);
  const installed = readVibrancySideDropzoneStamp(baseHome);
  assert.equal(installed.patchedAtMs, 10002);
  assert.equal(await apply("must never replace a current bundle"), true);
  assert.equal(updates, 2, "a reload of a verified bundle does not run another update");
  main = old;
  assert.equal(await apply(main), false, "a cancelled update cannot inherit the old marker");
  assert.equal(await apply(bundle(css, "Default Dark")), false, "the wrong theme is not a confirmed update");
  assert.deepEqual(readVibrancySideDropzoneStamp(baseHome), installed);
  assert.equal(await apply(bundle(css)), true);
  const stamp = readVibrancySideDropzoneStamp(baseHome);
  assert.ok(stamp.patchedAtMs > installed.patchedAtMs);
  assert.equal(await apply(main, true), true);
  assert.deepEqual(readVibrancySideDropzoneStamp(baseHome), stamp, "manual refresh of unchanged CSS keeps its stamp");
  const state = { mainJsText:main, stamp, electronPid:101, electronBootMs:10000 };
  assert.equal(evaluateVibrancySideDropzoneLiveState(state).needsElectronRestart, true,
    "a patch during Electron's first second still requires a process restart");
  assert.equal(evaluateVibrancySideDropzoneLiveState({ ...state, electronPid:102, electronBootMs:11000 }).liveInMemory, true);
});

test("真实 MCP 路由在临时项目中分项验证 42 个工具的输出、隔离和失败语义", async (t) => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-feature-matrix-"));
  const projectPath = path.join(baseHome, "repo");
  const oldHome = process.env.MHH_HOME, oldSide = process.env.MHH_EPHEMERAL_SIDE;
  let daemon;
  let previewServer;
  try {
    fs.mkdirSync(projectPath);
    execFileSync("git", ["init","-q",projectPath]);
    execFileSync("git", ["-C",projectPath,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-q","--allow-empty","-m","fixture"]);
    const cliHistory = path.join(baseHome, ".claude", "projects", "-fixture-project");
    fs.mkdirSync(cliHistory, {recursive:true});
    fs.writeFileSync(path.join(cliHistory,"fixture-session.jsonl"), JSON.stringify({
      type:"user", sessionId:"fixture-session", cwd:projectPath, message:{content:"Check the synthetic fixture"}
    }) + "\n");
    process.env.MHH_HOME = baseHome;
    process.env.MHH_EPHEMERAL_SIDE = "1";
    const { MCP_TOOLS, handleMcpJsonRpcRequest } = require("../../src/mcp/hubMcpServer");
    const { startLiveRoomServer } = require("../../src/daemon/liveRoomDaemon");
    const called = new Set();
    async function call(name, args = {}, ok = true) {
      const reply = await handleMcpJsonRpcRequest({ jsonrpc:"2.0", id:1, method:"tools/call",
        params:{ name, arguments:{ projectPath, ...args } } });
      assert.ok(!reply.error, JSON.stringify(reply.error));
      const result = JSON.parse(reply.result.content[0].text);
      assert.equal(result.ok, ok, name + " " + JSON.stringify(result.error));
      called.add(name);
      return result;
    }
    // 首次使用工作目录只产生对话。MCP 的按项目查询不能把普通对话认作项目成员。
    assert.deepEqual((await call("hub_list_projects")).projects, []);
    const first = await call("hub_list_sessions", { harness: "claude", projectPath: "" });
    assert.deepEqual(first.sessions.map(s => [s.id, s.projectId, s.belongsToRealProject]),
      [["fixture-session", "", false]]);
    assert.deepEqual((await call("hub_list_sessions", { harness: "claude" })).sessions, []);
    const { registerCustomProject } = require("../../src/core/projectMemory");
    const registered = registerCustomProject({ projectPath, baseHome });
    assert.ok(registered.ok);
    const projects = await call("hub_list_projects");
    const owner = projects.projects.find(p => fs.realpathSync(p.path) === fs.realpathSync(projectPath));
    assert.equal(owner.id, registered.projectId);
    assert.equal(owner.parentProjectId, "");
    const sessions = (await call("hub_list_sessions",{harness:"claude"})).sessions;
    assert.deepEqual(sessions.map(s => s.id), ["fixture-session"]);
    assert.equal(sessions[0].projectId, owner.id);
    assert.equal((await call("hub_read_peer_session",{harness:"claude",sessionId:"fixture-session"})).session.id, "fixture-session");
    assert.match((await call("hub_read_peer_session", {sessionId:"absent"}, false)).error, /not found/i);
    assert.match((await call("hub_ask_peer_agent", {question:"fixture"}, false)).error, /nested/i);
    assert.match((await call("hub_handoff_to_codex", {prompt:"fixture"}, false)).error, /unavailable/i);
    assert.match((await call("hub_handoff_to_session", {targetHarness:"antigravity",prompt:"fixture"}, false)).error, /unavailable/i);
    await call("hub_manage_files", {operation:"create_file",dirPath:projectPath,newName:"sample.txt",content:"fixture"});
    assert.equal(fs.readFileSync(path.join(projectPath,"sample.txt"),"utf8"), "fixture");
    assert.ok((await call("hub_read_git_diff")).changedCount > 0);
    await call("hub_write_project_memory", {appendPinnedNote:"unique fixture note"});
    assert.match((await call("hub_read_project_memory")).markdown, /unique fixture note/);
    await call("hub_task_propose_dag",{goal:"ship",tasks:[{id:"seed",title:"seed"}]});
    await call("hub_task_upsert",{id:"verify",title:"verify",dependsOn:["seed"]});
    await call("hub_task_update_status",{taskId:"seed",status:"done"});
    assert.equal((await call("hub_task_list")).tasks.find(t => t.id==="seed").status,"done");
    await call("hub_task_delete",{taskId:"seed"});
    assert.deepEqual((await call("hub_task_list")).tasks[0].dependsOn,[]);
    const rec = await call("hub_squad_orchestrate", { operation: "recommend", goal: "Fix deadlock bug in turn rail" });
    assert.equal(rec.squad.presetId, "bug-hunt-verify");
    await call("hub_squad_orchestrate", { operation: "summon", dispatchToSideChat: true, goal: "ship" }, false);
    const summoned = await call("hub_squad_orchestrate", {
      operation: "summon",
      goal: "ship",
      roles: [
        { id: "builder", title: "Lead Architect & Builder", harness: "antigravity", sessionId: "agy-1", sessionTitle: "Agy Core" },
        { id: "reviewer", title: "Reviewer & Release Gatekeeper", harness: "codex", sessionId: "cdx-1", sessionTitle: "Codex Review", dependsOn: ["builder"] },
      ],
    });
    assert.equal(summoned.charter.chainLabel, "Agy -> Codex");
    assert.equal(summoned.roleBriefings.length, 2);
    assert.match((await call("hub_read_project_memory")).markdown, /Active Squad & Collaboration Charter/);
    const savedPreset = await call("hub_squad_orchestrate", { operation: "save_preset", presetName: "Agy Build + Codex Gate" });
    assert.equal(savedPreset.preset.roles[0].sessionId, undefined);
    assert.ok((await call("hub_squad_orchestrate", { operation: "list_presets" })).presets.some((p) => p.id === savedPreset.preset.id));
    await call("hub_squad_orchestrate", { operation: "delete_preset", presetId: savedPreset.preset.id });
    await call("hub_squad_orchestrate", { operation: "clear" });
    assert.equal((await call("hub_squad_orchestrate", { operation: "get" })).charter, null);
    const deck = (await call("hub_deck_create",{title:"Test deck",slides:[{id:"one",title:"One"}]})).deck;
    const deckId = {artifactId:deck.id};
    await call("hub_deck_add_slide",{...deckId,slide:{id:"two",title:"Two"}});
    await call("hub_deck_update_slide",{...deckId,slideId:"one",patch:{title:"Revised"}});
    await call("hub_deck_reorder_slides",{...deckId,orderedSlideIds:["two","one"]});
    assert.deepEqual((await call("hub_deck_get",deckId)).deck.slides.map(s=>s.title),["Two","Revised"]);
    await call("hub_deck_delete_slide",{...deckId,slideId:"two"});
    const exportFile = path.join(projectPath,"deck.html");
    await call("hub_deck_export_html",{...deckId,outputPath:exportFile});
    assert.match(fs.readFileSync(exportFile,"utf8"), /Revised/);
    const canvas = (await call("hub_canvas_create",{title:"Test canvas",nodes:[{id:"one",title:"One"}]})).canvas;
    const canvasId = {artifactId:canvas.id};
    await call("hub_canvas_upsert_node",{...canvasId,node:{id:"two",title:"Two"}});
    await call("hub_canvas_delete_node",{...canvasId,nodeId:"one"});
    assert.deepEqual((await call("hub_canvas_get",canvasId)).canvas.nodes.map(n=>n.id),["two"]);
    assert.match((await call("hub_canvas_render_prototype",{...canvasId,prototypeHtml:"<main>Trial</main>"})).canvas.prototypeHtml,/Trial/);
    const doc = (await call("hub_doc_create",{title:"Test doc",sections:[{id:"a",heading:"One"}]})).doc;
    const docId = {artifactId:doc.id};
    await call("hub_doc_patch_section",{...docId,sectionId:"a",heading:"Changed",content:"Body"});
    await call("hub_doc_append_section",{...docId,heading:"Further",content:"More"});
    assert.deepEqual((await call("hub_doc_get",docId)).doc.sections.map(s=>s.heading),["Changed","Further"]);
    assert.equal((await call("hub_resolve_mention",{handle:doc.mentionUri})).artifact.id,doc.id);
    assert.equal((await call("hub_studio_list")).artifacts.length,3);
    daemon = await startLiveRoomServer({host:"127.0.0.1",port:0,baseHome});
    const room = await call("hub_room_create_or_join",{mode:"host",roomName:"Fixture",peerName:"Tester"});
    const hosted = await call("hub_room_status");
    assert.equal(hosted.activeRoom.roomId,room.roomId);
    assert.ok(Array.isArray((await call("hub_room_list_peers")).peers));
    const shared = await call("hub_room_share_artifact",{...docId,message:"release"});
    const live = daemon.rooms.get(room.roomId);
    assert.deepEqual(live.tasks, []);
    assert.equal(live.sharedMemoryMd,"");
    assert.notEqual(shared.stateRevision,hosted.roomState.room.stateRevision);
    const sync = {syncProjectState:true, expectedRevision:shared.stateRevision};
    await call("hub_room_share_artifact",{...docId,...sync},false);
    await call("hub_room_share_artifact",sync);
    assert.equal(live.goal,"ship");
    assert.match(live.sharedMemoryMd,/unique fixture note/);
    const beforeAssignment = live.stateRevision;
    // 断言真实回环请求体，防止服务端忽略多余字段后掩盖客户端误传本机数据。
    const task = { taskId: "assignment", title: "keep", description: "review",
      assignee: "claude", assignedPeer: "Tester", status: "approved", artifactId: doc.id, author: "Lead" };
    const writes = t.mock.method(require("node:http").ClientRequest.prototype, "write");
    try {
      await call("hub_room_assign_task", { title: "invalid", description: { path: projectPath } }, false);
      assert.equal(live.stateRevision, beforeAssignment);
      await call("hub_room_assign_task", { ...task, expectedBoardVersion: "local-only", extra: { path: projectPath } });
      const chunks = writes.mock.calls.filter(c => c.this.path.endsWith("/tasks/assign"))
        .map(c => Buffer.from(c.arguments[0]));
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), task);
    } finally {
      writes.mock.restore();
    }
    assert.notEqual(live.stateRevision,beforeAssignment);
    await call("hub_room_share_artifact",{...sync,expectedRevision:beforeAssignment},false);
    const bucket = require("../../src/core/studioArtifacts").resolveProjectBucketDir(projectPath, "", baseHome);
    const snapshot = () => [live.tasks,live.goal,live.sharedMemoryMd,live.stateRevision];
    const assigned = JSON.stringify(snapshot());
    const boardBytes = fs.readFileSync(bucket.tasksFile);
    const memoryBytes = fs.readFileSync(bucket.memoryFile);
    fs.unlinkSync(bucket.tasksFile);
    fs.unlinkSync(bucket.memoryFile);
    try {
      await call("hub_room_share_artifact",docId);
      await call("hub_room_share_artifact",{...sync,expectedRevision:live.stateRevision});
      assert.equal(JSON.stringify(snapshot()),assigned);
      const saved = JSON.parse(fs.readFileSync(path.join(baseHome,".multi-harness-hub","live-rooms.json"))).rooms[room.roomId];
      assert.equal(JSON.stringify([saved.tasks,saved.goal,saved.sharedMemoryMd,saved.stateRevision]),assigned);
    } finally {
      fs.writeFileSync(bucket.tasksFile,boardBytes);
      fs.writeFileSync(bucket.memoryFile,memoryBytes);
    }
    const legacyPath = path.join(bucket.studioDir, "release-notes.json");
    fs.writeFileSync(legacyPath, JSON.stringify({id:"release notes", kind:"doc", title:"Older document", updatedAt:1}));
    await call("hub_room_share_artifact",{artifactId:"release notes"});
    assert.equal(daemon.rooms.get(room.roomId).artifacts.get("release notes").title,"Older document");
    fs.writeFileSync(legacyPath, JSON.stringify({id:"release notes", projectPath:baseHome, title:"Other project"}));
    const previousRoom = JSON.stringify(daemon.rooms.get(room.roomId), (_, value) => value instanceof Map ? Object.fromEntries(value) : value);
    await call("hub_room_share_artifact",{artifactId:"release notes"},false);
    await call("hub_room_share_artifact",{},false);
    assert.equal(JSON.stringify(daemon.rooms.get(room.roomId), (_, value) => value instanceof Map ? Object.fromEntries(value) : value),previousRoom);
    fs.unlinkSync(legacyPath);
    const beforeShare = JSON.stringify(daemon.rooms.get(room.roomId), (_, value) => value instanceof Map ? Object.fromEntries(value) : value);
    const originalMemory = fs.readFileSync(bucket.memoryFile);
    fs.unlinkSync(bucket.memoryFile);
    const anotherNote = path.join(baseHome,"ordinary-note.md");
    fs.writeFileSync(anotherNote,"another note");
    fs.linkSync(anotherNote,bucket.memoryFile);
    try {
      await call("hub_room_share_artifact",{...sync,expectedRevision:live.stateRevision},false);
      assert.equal(JSON.stringify(daemon.rooms.get(room.roomId), (_, value) => value instanceof Map ? Object.fromEntries(value) : value),beforeShare);
    } finally {
      fs.unlinkSync(bucket.memoryFile);
      fs.writeFileSync(bucket.memoryFile,originalMemory);
    }
    await call("hub_room_post_event",{message:"fixture event"});
    await call("hub_room_assign_task",{title:"ship",assignedPeer:"Tester"});
    previewServer = require("node:http").createServer((_request, response) => response.end("fixture preview"));
    await new Promise((resolve, reject) => {
      previewServer.once("error", reject);
      previewServer.listen(0, "127.0.0.1", resolve);
    });
    const exposed = await call("hub_room_expose_port", {port: previewServer.address().port, label: "Fixture"});
    const preview = await fetch(exposed.localPreviewUrl);
    assert.equal(preview.status, 200);
    assert.equal(await preview.text(), "fixture preview");
    await call("hub_studio_delete",docId);
    assert.equal((await call("hub_studio_list")).artifacts.length,2);
    await call("hub_doc_get",docId,false);
    const { readActiveRoomConfig, writeActiveRoomConfig } = require("../../src/daemon/liveRoomDaemon");
    const stateDir = path.join(baseHome, ".multi-harness-hub");
    const activeFile = path.join(stateDir, "active-room.json");
    await call("hub_room_create_or_join", {mode:"join", inviteUrl:room.localUrl});
    const savedRoom = fs.readFileSync(activeFile, "utf8");
    assert.equal(readActiveRoomConfig(baseHome, projectPath).mode, "member");
    let status = 200;
    let reply = {ok:true, peerId:"alice", room:{roomId:"other", inviteToken:"fixture"}};
    const remote = require("node:http").createServer((request, response) => {
      response.writeHead(request.url === "/api/health" ? 200 : status, {"content-type":"application/json"});
      response.end(JSON.stringify(request.url === "/api/health" ? {ok:true} : reply));
    });
    await new Promise(resolve => { remote.listen(0, "127.0.0.1", resolve); });
    try {
      const origin = "http://127.0.0.1:" + remote.address().port;
      const inviteUrl = origin + "/room/release?token=fixture";
      for (const [code, receipt] of [[200, reply], [200, {ok:"true"}], [503, {ok:true, status:200}]]) {
        status = code;
        reply = receipt;
        await call("hub_room_create_or_join", {mode:"join", inviteUrl}, false);
        assert.equal(fs.readFileSync(activeFile,"utf8"), savedRoom);
      }
      const infoFile = path.join(stateDir, "daemon.json");
      const info = fs.readFileSync(infoFile,"utf8");
      try {
        fs.writeFileSync(infoFile, JSON.stringify({...JSON.parse(info), port:remote.address().port}));
        status = 200;
        reply = {ok:true, roomId:"release", inviteToken:"fixture", room:{roomId:"release",inviteToken:"fixture"},
          localUrl:inviteUrl, lanUrl:"https://example.test/room/release?token=fixture"};
        const mismatched = await call("hub_room_create_or_join", {mode:"host"}, false);
        assert.match(mismatched.error, /Cannot confirm the running/);
        assert.equal(JSON.parse(fs.readFileSync(infoFile,"utf8")).port, remote.address().port);
        assert.equal(fs.readFileSync(activeFile,"utf8"), savedRoom);
        // 单独覆盖通过身份检查后，建房回执给出了错误房间或外部地址的情况。
        const { createHostedRoom } = require("../../src/daemon/liveRoomDaemon");
        const rejected = await createHostedRoom({localApiUrl:origin, port:remote.address().port, token:"fixture"},
          {projectPath, roomName:"Local", peerName:"Tester"}, baseHome);
        assert.equal(rejected.ok, false);
        assert.match(rejected.error, /did not confirm/);
        assert.equal(fs.readFileSync(activeFile,"utf8"), savedRoom);
      } finally { fs.writeFileSync(infoFile,info); }
    } finally { await new Promise(resolve => { remote.close(resolve); }); }
    const linkedRegistry = path.join(baseHome, "saved-room-registry.json");
    fs.linkSync(activeFile, linkedRegistry);
    try {
      assert.equal(readActiveRoomConfig(baseHome, projectPath), null);
      assert.throws(() => writeActiveRoomConfig({roomId:"notes"}, baseHome, projectPath), /Cannot update/);
      assert.equal(fs.readFileSync(linkedRegistry, "utf8"), savedRoom);
    } finally { fs.unlinkSync(linkedRegistry); }
    for (const damaged of ["incomplete", JSON.stringify({byProject:[]}), JSON.stringify({byProject:{[projectPath]:{roomId:7}}})]) {
      fs.writeFileSync(activeFile, damaged);
      assert.equal(readActiveRoomConfig(baseHome, projectPath),null);
      assert.throws(() => writeActiveRoomConfig({roomId:"valid"},baseHome,projectPath), /Cannot update/);
      assert.equal(fs.readFileSync(activeFile,"utf8"), damaged);
    }
    assert.deepEqual([...called].sort(), MCP_TOOLS.map(tool=>tool.name).sort());
    const inventory = read("docs/feature-verification.md");
    for (const name of called) assert.ok(inventory.includes("`" + name + "`"), "Undocumented MCP tool: " + name);
  } finally {
    if (daemon) await daemon.close();
    if (previewServer) await new Promise(resolve => { previewServer.close(resolve); });
    if (oldHome === undefined) delete process.env.MHH_HOME; else process.env.MHH_HOME=oldHome;
    if (oldSide === undefined) delete process.env.MHH_EPHEMERAL_SIDE; else process.env.MHH_EPHEMERAL_SIDE=oldSide;
    fs.rmSync(baseHome,{recursive:true,force:true});
  }
});

test("任务图可重试、前向引用可用，重复 ID、环和破损看板不会改写有效文件", () => {
  const { proposeGoalTaskDag, upsertProjectTask, updateProjectTaskStatus, resolveProjectBucketDir } = require("../../src/core/studioArtifacts");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(),"mhh-task-graph-"));
  const scope = {baseHome, projectPath:baseHome};
  try {
    const tasks=[{id:"a",title:"a",dependsOn:["b"]},{id:"b",title:"b"}];
    proposeGoalTaskDag({...scope,goal:"ship",tasks});
    updateProjectTaskStatus({...scope,taskId:"b",status:"done"});
    const retry=proposeGoalTaskDag({...scope,goal:"ship",tasks});
    assert.deepEqual(retry.tasks.map(t=>[t.id,t.status]),[["a","proposed"],["b","done"]]);
    const {tasksFile}=resolveProjectBucketDir(baseHome,"",baseHome);
    const original=fs.readFileSync(tasksFile,"utf8");
    for(const dependsOn of [["a"],["missing"]]) assert.throws(()=>upsertProjectTask({...scope,task:{id:"b",dependsOn}}),/dependency|cycle/i);
    assert.throws(()=>proposeGoalTaskDag({...scope,tasks:[tasks[1],tasks[1]]}),/duplicate/i);
    assert.equal(fs.readFileSync(tasksFile,"utf8"),original);
    fs.writeFileSync(tasksFile,"{partial");
    assert.throws(()=>proposeGoalTaskDag({...scope,tasks}),/cannot update/i);
    assert.equal(fs.readFileSync(tasksFile,"utf8"),"{partial");
  } finally { fs.rmSync(baseHome,{recursive:true,force:true}); }
});

// 使用与 Nexus 同一份投递快照，避免测试绕过业务版本检查。
function taskCard(scope) {
  const { getProjectTaskBoard } = require("../../src/core/studioArtifacts");
  const board = getProjectTaskBoard({ ...scope, includeCardVersion: true });
  const target = board.tasks.find(task => task.id === scope.taskId);
  return { ...scope, expectedTaskVersion: target.cardVersion };
}

test("派单先检查依赖，两个窗口只能认领一次；不确定回执保留到人工核对", () => {
  const api = require("../../src/core/studioArtifacts");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(),"mhh-task-delivery-"));
  const scope = {baseHome, projectPath:baseHome};
  const target = {...scope,taskId:"build"};
  try {
    api.proposeGoalTaskDag({...scope,tasks:[{id:"prep",title:"prep"},{id:"build",title:"build",dependsOn:["prep"]}]});
    assert.equal(api.claimProjectTaskDispatch(taskCard(target)).ok,false);
    api.updateProjectTaskStatus({...scope,taskId:"prep",status:"done"});
    const first = api.claimProjectTaskDispatch(taskCard(target));
    assert.equal(first.ok,true);
    assert.equal(api.claimProjectTaskDispatch(taskCard(target)).ok,false);
    assert.equal(api.updateProjectTaskStatus({...target,status:"proposed"}).ok,false);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"unknown"}),true);
    assert.equal(api.claimProjectTaskDispatch(taskCard(target)).ok,false);
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].dispatch.phase,"unknown");
    for (const status of ["approved", "proposed", "APPROVED", "invalid"]) {
      assert.equal(api.updateProjectTaskStatus({...target,status}).ok,false);
    }
    assert.equal(api.updateProjectTaskStatus({...target,assignee:"claude"}).ok,false);
    assert.equal(api.updateProjectTaskStatus({...target,resultSummary:"waiting"}).task.dispatch.token,first.token);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"invalid"}),false);
    assert.equal(api.claimProjectTaskDispatch(taskCard(target)).ok,false);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"not_sent"}),true);
    assert.equal(api.updateProjectTaskStatus({...target,status:"approved"}).ok,true);
    const second = api.claimProjectTaskDispatch(taskCard(target));
    assert.equal(second.ok,true);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"sent"}),false);
    api.finishProjectTaskDispatch({...target,token:second.token,outcome:"not_sent"});
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].status,"approved");
    const third = api.claimProjectTaskDispatch(taskCard(target));
    api.updateProjectTaskStatus({...target,status:"done"});
    api.finishProjectTaskDispatch({...target,token:third.token,outcome:"unknown"});
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].status,"done");
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].dispatch,undefined);
  } finally {fs.rmSync(baseHome,{recursive:true,force:true});}
});

test("两个独立扩展进程同时认领同一节点，只产生一次派发资格；崩溃后不自动重发", async () => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const api = require("../../src/core/studioArtifacts");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-dual-task-"));
  const scope = { baseHome, projectPath:baseHome, taskId:"one" };
  const workers = [];
  try {
    api.proposeGoalTaskDag({...scope, tasks:[{id:"one",title:"one"}]});
    const script = `
      const { claimProjectTaskDispatch } = require(process.argv[1]);
      process.on("message", scope => {
        try { process.send(claimProjectTaskDispatch(scope), () => process.disconnect()); }
        catch (e) { process.send({ error:e.message }, () => process.disconnect()); }
      });
      process.send("ready");`;
    for (let n=0;n<2;n++) {
      const child=spawn(process.execPath,["-e",script,require.resolve("../../src/core/studioArtifacts")],
        {stdio:["ignore","ignore","ignore","ipc"]});
      workers.push({child,ready:once(child,"message"),exited:once(child,"exit")});
    }
    await Promise.all(workers.map(w=>w.ready));
    const results=workers.map(w=>once(w.child,"message"));
    const card = taskCard(scope);
    for (const {child} of workers) child.send(card);
    const messages=(await Promise.all(results)).map(([r])=>r);
    assert.deepEqual(messages.map(r=>r.ok).sort(),[false,true]);
    await Promise.all(workers.map(w=>w.exited));
    const pending = api.claimProjectTaskDispatch(taskCard(scope));
    assert.equal(pending.ok,false);
    assert.equal(api.updateProjectTaskStatus({...scope,status:"approved"}).ok,false);
    assert.equal(api.finishProjectTaskDispatch({...scope,token:pending.unresolved.token,outcome:"not_sent"}),true);
    assert.equal(api.claimProjectTaskDispatch(taskCard(scope)).ok,true);
  } finally {
    for (const {child} of workers) if (child.exitCode === null) child.kill();
    fs.rmSync(baseHome,{recursive:true,force:true});
  }
});

test("Nexus distinguishes native acceptance, a draft, clipboard and terminal delivery before permitting retry", async t => {
  const Module = require("node:module");
  const store = require("../../src/core/studioArtifacts");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-dag-receipts-"));
  t.after(() => fs.rmSync(baseHome, {recursive: true, force: true}));
  const scope = {baseHome, projectPath: path.join(baseHome, "project")};
  fs.mkdirSync(scope.projectPath);
  const file = require.resolve("../../src/services/nexusDashboardPanel");
  const loader = Module._load;
  let choice;
  const registered = Object.fromEntries(["claimProjectTaskDispatch", "finishProjectTaskDispatch", "updateProjectTaskStatus"].map(name =>
    [name, args => store[name]({...args, baseHome})]));
  let NexusDashboardController;
  try {
    Module._load = function(request, parent, ...args) {
      if (parent?.filename === file) {
        if (request === "vscode") return {
          workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:"file",fsPath:scope.projectPath}}]},
          window:{showWarningMessage: async (_message,_options,button)=> button==="Send to native chat" ? button : choice}};
        if (request === "../ui/nexusDashboardTemplate") return {};
        if (request === "./workspaceBridge") return {
          readHubConfig: () => ({launchMode: "auto",enabledHarnesses:["codex","claude"]}), resolveActiveProjectWorkspaceFolder: () => scope.projectPath,
        };
        if (request === "../core/projectMemory") return {syncProjectSharedMemory: () => ({memoryFile: "fixture"})};
        if (request === "../core/studioArtifacts") return {...store, ...registered};
      }
      return loader.call(this, request, parent, ...args);
    };
    ({NexusDashboardController} = require(file));
  } finally {Module._load = loader; delete require.cache[file];}
  for (const [id, response, expected] of [
    ["draft", {ok: true, via: "prefill"}, "prefill"],
    ["copy", {ok: true, via: "clipboard-fallback"}, "clipboard-fallback"],
    ["terminal", {ok: true, via: "terminal"}, "terminal"],
    ["command", {ok: true, via: "extension"}, "unknown"],
    ["failed", {ok: false, dispatched: false}, null],
    ["received", {ok: true, accepted: true, via: "extension"}, "sent"],
  ]) {
    store.proposeGoalTaskDag({...scope, tasks: [{id, title: id}]});
    let calls = 0;
    const controller = Object.create(NexusDashboardController.prototype);
    controller.pushNexusState = () => {};
    controller._taskScope = {
      projectPath: scope.projectPath, projectName: "project", selection: {}, workspacePath: scope.projectPath,
    };
    controller._registry = {
      loadAll: () => ({sessions: []}),
      sendPrompt: async (_h, _vs, _b, options) => { assert.equal(options.taskDispatch, true); calls++; return response; },
    };
    const task = () => store.getProjectTaskBoard(scope).tasks.find(row => row.id === id);
    const click = () => controller._handleMessage({type: "dispatchDagTask", projectPath: scope.projectPath,
      ...taskCard({...scope, taskId: id})});
    choice = undefined;
    if (id === "draft") {
      // 两次都没有待核对的预留。旧卡片不得派发相同 ID 下的新任务，或在目标变更后直接投递。
      const scopeWithTask = { ...scope, taskId: id };
      const oldCard = taskCard(scopeWithTask);
      store.proposeGoalTaskDag({...scope, replaceExisting: true, tasks: [{id, title: "B", assignee: "claude"}]});
      await controller._handleMessage({...oldCard, type: "dispatchDagTask"});
      await controller._handleMessage({...oldCard, type: "cycleDagTaskStatus", currentStatus: "proposed"});
      const newCard = taskCard(scopeWithTask);
      store.proposeGoalTaskDag({...scope, goal: "new goal", tasks: []});
      await controller._handleMessage({...newCard, type: "dispatchDagTask"});
      await controller._handleMessage({...scopeWithTask, type: "dispatchDagTask"});
      assert.equal(calls, 0);
      assert.equal(task().status, "proposed");
      assert.equal(task().dispatch, undefined);
      assert.equal(task().cardVersion, undefined);
    }
    const before = taskCard({...scope, taskId: id});
    await click();
    assert.equal(task().status, expected === "sent" ? "in_progress" : "proposed");
    if (expected && expected !== "sent") {
      assert.equal(task().dispatch.phase, expected);
      // 第二个窗口派单前就拿到了 proposed 快照。点击旧状态不能解除第一窗口的预留。
      const originalToken = task().dispatch.token;
      const checking = taskCard({...scope, taskId: id});
      const secondWindow = Object.assign(Object.create(NexusDashboardController.prototype), controller);
      await secondWindow._handleMessage({type: "cycleDagTaskStatus", projectPath: scope.projectPath,
        ...before, currentStatus: "proposed"});
      assert.equal(task().status, "proposed");
      assert.equal(task().dispatch.token, originalToken);
      const stale = {type: "dispatchDagTask", projectPath: scope.projectPath, taskId: id};
      await secondWindow._handleMessage({...stale, ...before});
      await click();
      assert.equal(calls, 1);
      choice = id === "copy" ? "Allow retry" : "Mark as sent";
      await click();
      assert.equal(calls, 1);
      assert.equal(task().dispatch, undefined);
      assert.equal(task().status, id === "copy" ? "proposed" : "in_progress");
      await secondWindow._handleMessage({...stale, ...checking});
      assert.equal(calls, 1, "stale delivery confirmation cannot submit the task again");
    } else assert.equal(task().dispatch, undefined);
  }
});

test("a DAG provider never tries a second delivery channel after an uncertain native submission", async () => {
  const { BaseProvider } = require("../../src/providers/baseProvider");
  let terminals = 0;
  const provider = Object.create(BaseProvider.prototype);
  provider.detectCapabilities = () => ({hasExtension: true, hasCli: true, cliPath: "fixture"});
  provider.buildTerminalCommand = () => "fixture";
  provider.sendPromptInExtension = async () => ({ok: false, error: "Receipt missing"});
  const bridge = {runInHarnessTerminal: async () => { terminals++; return true; }};
  const opts = {prompt: "fixture", taskDispatch: true};
  const uncertain = await provider.sendPrompt({}, bridge, opts);
  assert.equal(uncertain.ok, false);
  assert.equal(terminals, 0);
  provider.sendPromptInExtension = async () => ({ok: false, dispatched: false});
  assert.equal((await provider.sendPrompt({}, bridge, opts)).via, "terminal");
  assert.equal(terminals, 1);
  provider.sendPromptInExtension = async () => ({ok: true, accepted: true, via: "extension"});
  assert.equal((await provider.sendPrompt({}, bridge, opts)).accepted, true);
  assert.equal(terminals, 1);
});
