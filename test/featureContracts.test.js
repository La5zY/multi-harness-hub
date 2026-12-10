"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const manifest = require("../package.json");
const collect = (s, regex) => new Set(Array.from(s.matchAll(regex), m => m[1]));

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
    ["media/turnRail.js", "src/services/sideChatTurnRailProvider.js"],
  ];
  for (const [client, host] of pairs) {
    const messages = collect(read(client), /(?:\btype:\s*|post\()["']([a-zA-Z]+)["']/g);
    const routes = collect(read(host), /case "([a-zA-Z]+)":/g);
    assert.deepEqual([...messages].sort(), [...routes].sort(), client);
    for (const name of messages) assert.ok(inventory.includes("`" + name + "`"), "Undocumented UI action: " + name);
  }
});

test("真实 MCP 路由在临时项目中分项验证 40 个工具的输出、隔离和失败语义", async () => {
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
    const { MCP_TOOLS, handleMcpJsonRpcRequest } = require("../src/mcp/hubMcpServer");
    const { startLiveRoomServer } = require("../src/daemon/liveRoomDaemon");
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
    const projects = await call("hub_list_projects");
    assert.ok(projects.projects.some(p => fs.realpathSync(p.path) === fs.realpathSync(projectPath)));
    const sessions = (await call("hub_list_sessions",{harness:"claude"})).sessions;
    assert.deepEqual(sessions.map(s => s.id), ["fixture-session"]);
    assert.equal((await call("hub_read_peer_session",{harness:"claude",sessionId:"fixture-session"})).session.id, "fixture-session");
    assert.match((await call("hub_read_peer_session", {sessionId:"absent"}, false)).error, /not found/i);
    assert.match((await call("hub_ask_peer_agent", {question:"fixture"}, false)).error, /nested/i);
    assert.match((await call("hub_handoff_to_codex", {prompt:"fixture"}, false)).error, /unavailable/i);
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
    assert.equal((await call("hub_room_status")).activeRoom.roomId,room.roomId);
    assert.ok(Array.isArray((await call("hub_room_list_peers")).peers));
    await call("hub_room_share_artifact",{...docId,message:"release"});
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
    assert.deepEqual([...called].sort(), MCP_TOOLS.map(tool=>tool.name).sort());
    const inventory = read("docs/feature-verification.md");
    for (const name of called) assert.ok(inventory.includes("`" + name + "`"), "Undocumented MCP tool: " + name);
  } finally {
    if (daemon) await daemon.close();
    if (previewServer) await new Promise(resolve => previewServer.close(resolve));
    if (oldHome === undefined) delete process.env.MHH_HOME; else process.env.MHH_HOME=oldHome;
    if (oldSide === undefined) delete process.env.MHH_EPHEMERAL_SIDE; else process.env.MHH_EPHEMERAL_SIDE=oldSide;
    fs.rmSync(baseHome,{recursive:true,force:true});
  }
});

test("任务图可重试、前向引用可用，重复 ID、环和破损看板不会改写有效文件", () => {
  const { proposeGoalTaskDag, upsertProjectTask, updateProjectTaskStatus, resolveProjectBucketDir } = require("../src/core/studioArtifacts");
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

test("派单先检查依赖，两个窗口只能认领一次；不确定回执保留到人工核对", () => {
  const api = require("../src/core/studioArtifacts");
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(),"mhh-task-delivery-"));
  const scope = {baseHome, projectPath:baseHome};
  const target = {...scope,taskId:"build"};
  try {
    api.proposeGoalTaskDag({...scope,tasks:[{id:"prep",title:"prep"},{id:"build",title:"build",dependsOn:["prep"]}]});
    assert.equal(api.claimProjectTaskDispatch(target).ok,false);
    api.updateProjectTaskStatus({...scope,taskId:"prep",status:"done"});
    const first = api.claimProjectTaskDispatch(target);
    assert.equal(first.ok,true);
    assert.equal(api.claimProjectTaskDispatch(target).ok,false);
    assert.equal(api.updateProjectTaskStatus({...target,status:"proposed"}).ok,false);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"unknown"}),true);
    assert.equal(api.claimProjectTaskDispatch(target).ok,false);
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].dispatch.phase,"unknown");
    api.updateProjectTaskStatus({...target,status:"approved"});
    const second = api.claimProjectTaskDispatch(target);
    assert.equal(second.ok,true);
    assert.equal(api.finishProjectTaskDispatch({...target,token:first.token,outcome:"sent"}),false);
    api.finishProjectTaskDispatch({...target,token:second.token,outcome:"not_sent"});
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].status,"approved");
    const third = api.claimProjectTaskDispatch(target);
    api.updateProjectTaskStatus({...target,status:"done"});
    api.finishProjectTaskDispatch({...target,token:third.token,outcome:"unknown"});
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].status,"done");
    assert.equal(api.getProjectTaskBoard(scope).tasks[1].dispatch,undefined);
  } finally {fs.rmSync(baseHome,{recursive:true,force:true});}
});

test("两个独立扩展进程同时认领同一节点，只产生一次派发资格；崩溃后不自动重发", async () => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const api = require("../src/core/studioArtifacts");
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
      const child=spawn(process.execPath,["-e",script,require.resolve("../src/core/studioArtifacts")],
        {stdio:["ignore","ignore","ignore","ipc"]});
      workers.push({child,ready:once(child,"message"),exited:once(child,"exit")});
    }
    await Promise.all(workers.map(w=>w.ready));
    const results=workers.map(w=>once(w.child,"message"));
    for (const {child} of workers) child.send(scope);
    const messages=(await Promise.all(results)).map(([r])=>r);
    assert.deepEqual(messages.map(r=>r.ok).sort(),[false,true]);
    await Promise.all(workers.map(w=>w.exited));
    assert.equal(api.claimProjectTaskDispatch(scope).ok,false);
    assert.equal(api.updateProjectTaskStatus({...scope,status:"approved"}).ok,true);
    assert.equal(api.claimProjectTaskDispatch(scope).ok,true);
  } finally {
    for (const {child} of workers) if (child.exitCode === null) child.kill();
    fs.rmSync(baseHome,{recursive:true,force:true});
  }
});
