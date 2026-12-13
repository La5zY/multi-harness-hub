// 验证进程退出、并发读写与侧栏重挂时的资源释放
"use strict";
const { setTimeout: delay } = require("node:timers/promises");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { LoopbackHtmlServer } = require("../../src/core/htmlPreviewServer");
const { registerSideChatWindow, dispatchToSideChatWindow } = require("../../src/core/sideChatTransport");
const { terminateOwnedChild } = require("../../src/core/cliProcesses");
const { resolveProjectMemoryPaths } = require("../../src/core/projectMemory");
const exec = promisify(execFile);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-process-life-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test("parallel preview opens share one server, and dispose during startup cannot resurrect it", async t => {
  const dir = fixture(t);
  const p = path.join(dir, "file.html");
  fs.writeFileSync(p, "preview");
  const first = new LoopbackHtmlServer();
  const opens = [first.buildPreviewUrl(p, [dir]), first.ensureStarted()];
  first.dispose();
  for (const r of await Promise.allSettled(opens)) assert.equal(r.status, "rejected");
  assert.equal(first.port, 0);
  await assert.rejects(first.ensureStarted(), /disposed/);
  const second = new LoopbackHtmlServer();
  t.after(() => second.dispose());
  const [a, b] = await Promise.all([second.buildPreviewUrl(p, [dir]), second.buildPreviewUrl(p, [dir])]);
  assert.equal(a.url, b.url);
  const response = await fetch(a.url);
  assert.equal(response.status, 200);
  await response.text();
  second.dispose();
  await assert.rejects(new Promise((resolve, reject) => { http.get(a.url, { agent: false }, resolve).once("error", reject); }));
});

test("preview saves and disk notifications share one refresh and early dismissal leaves no watcher", async t => {
  const dir = fixture(t), html = path.join(dir, "index.html");
  const load = require("node:module")._load;
  let HtmlBrowserEditorProvider, save, changed, watchers = 0;
  const workspace = { onDidSaveTextDocument(fn) { save = fn; return { dispose() {} }; } };
  try {
    require("node:module")._load = function(name, ...args) {
      return name === "vscode" ? { workspace } : load.call(this, name, ...args);
    };
    ({ HtmlBrowserEditorProvider } = require("../../src/services/htmlBrowserEditor"));
  } finally { require("node:module")._load = load; }
  const provider = new HtmlBrowserEditorProvider();
  t.after(() => provider.dispose());
  provider._server.buildPreviewUrl = async () => ({ url: "http://example.invalid/", rootDir: dir, port: 0 });
  t.mock.method(fs, "watch", (_, fn) => {
    watchers++;
    changed = fn;
    return { on() {}, close() { watchers--; } };
  });
  const doc = { uri: { fsPath: html } };
  let reloads = 0;
  function panel() {
    return { onDidDispose(fn) { this.close = fn; }, webview: {
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: async msg => { if (msg.type === "reloadIframe") reloads++; },
    } };
  }
  const early = panel();
  const ready = provider.resolveCustomEditor(doc, early);
  early.close?.();
  await ready;
  assert.equal(watchers, 0);
  const live = panel();
  await provider.resolveCustomEditor(doc, live);
  save(doc);
  changed("change", "index.html");
  await delay(300);
  assert.equal(reloads, 1);
  changed("change", "index.html");
  live.close();
  assert.equal(watchers, 0);
});

test("one-shot CLI calls ignore repeated handshakes and unrelated requests with the same id", async () => {
  const { callStdioJsonRpc } = require("../../src/core/cliProcesses");
  const cli = `
    let calls = 0, timer;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const m = JSON.parse(line);
      if (m.method === "initialize") {
        console.log(JSON.stringify({id:1,method:"unrelated"}));
        console.log(JSON.stringify({id:1,result:{}}));
        console.log(JSON.stringify({id:1,result:{}}));
      }
      if (m.method === "rename") {
        calls++;
        timer ||= setTimeout(() => console.log(JSON.stringify({id:2,result:{calls}})), 50);
      }
    });
  `;
  const reply = await callStdioJsonRpc({ bin: process.execPath, args: ["-e", cli], method: "rename" });
  assert.deepEqual(reply, { ok: true, data: { calls: 1 } });
});

test("disposing the addressed window aborts pending handoff and never retries it on another window", async t => {
  const dir = fixture(t);
  let started, cancelled, count = 0;
  const accepted = new Promise(resolve => { started = resolve; });
  const aborted = new Promise(resolve => { cancelled = resolve; });
  const owner = registerSideChatWindow({ baseHome: dir, getProjects: () => [dir], isFocused: () => true,
    onDispatch({signal}) {
      count++;
      started();
      return new Promise(resolve => {
        signal.addEventListener("abort", () => {
          cancelled();
          resolve({ ok: false });
        }, { once: true });
      });
    },
  });
  t.after(() => owner.dispose());
  await owner.ready;
  const pending = dispatchToSideChatWindow({ baseHome: dir, projectPath: dir, prompt:"fixture" });
  await accepted;
  owner.dispose();
  await aborted;
  assert.deepEqual(await pending, {ok:false, uncertain:true, error:"Delivery unconfirmed; request was not retried"});
  assert.equal(count, 1);
});

test("owned command shutdown reaps a child ignoring TERM while leaving its sibling running", { timeout: 8000 }, async t => {
  const source = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);console.log("ready")';
  const spawnChild = () => spawn(process.execPath, ["-e", source], {stdio:["ignore","pipe","ignore"]});
  const child = spawnChild(), sibling = spawnChild();
  t.after(() => { child.kill("SIGKILL"); sibling.kill("SIGKILL"); });
  await Promise.all([once(child.stdout,"data"), once(sibling.stdout,"data")]);
  const ended = once(child, "close");
  terminateOwnedChild(child);
  terminateOwnedChild(child);
  await ended;
  assert.equal(sibling.exitCode, null);
  assert.equal(sibling.signalCode, null);
});

test("independent MCP memory appends racing a refresh preserve every note exactly once", async t => {
  const baseHome = fixture(t);
  const project = path.join(baseHome,"project");
  fs.mkdirSync(project);
  const run = note => exec(process.execPath, ["-e",
    'require(process.argv[1]).syncProjectSharedMemory({projectPath:process.argv[2],projectName:"project",baseHome:process.argv[3],appendPinnedNote:process.argv[4]})',
    require.resolve("../../src/core/projectMemory"),project,baseHome,note]);
  await Promise.all(["note-alpha","note-bravo","note-charlie","note-delta",""].map(run));
  const saved = fs.readFileSync(resolveProjectMemoryPaths(project,"project",baseHome).memoryFile,"utf8");
  for (const word of ["alpha","bravo","charlie","delta"]) assert.equal(saved.split("- note-"+word).length,2);
});

test("four independent daemon clients cold-start one healthy loopback process and share both ports", {timeout: 12000}, async t => {
  const baseHome = fixture(t);
  const mod = require.resolve("../../src/daemon/liveRoomDaemon");
  const source = 'require(process.argv[1]).ensureLocalDaemonRunning({baseHome:process.argv[2],host:"127.0.0.1"}).then(r => console.log(JSON.stringify({ok:r.ok,pid:r.info?.pid,api:r.info?.port,preview:r.info?.previewPort,reused:r.reused})))';
  const pids = new Set();
  t.after(() => { for (const pid of pids) { try { process.kill(pid,"SIGTERM"); } catch {} } });
  const results = await Promise.all(Array.from({length:4},async () => {
    const {stdout} = await exec(process.execPath,["-e",source,mod,baseHome]);
    const r = JSON.parse(stdout);
    if (r.ok) pids.add(r.pid);
    return r;
  }));
  assert.ok(results.every(r=>r.ok));
  assert.equal(pids.size,1);
  assert.equal(results.filter(r=>!r.reused).length,1);
  for (const r of results) assert.deepEqual([r.api,r.preview],[results[0].api,results[0].preview]);
});

test("scoped Git review includes untracked descendants, literal path names and binary-only changes, without locking the index", async t => {
  const dir = fixture(t);
  const { collectGitDiff, getRepoGitSnapshot } = require("../../src/core/gitWorkspace");
  await exec("git", ["-C",dir,"init","-q"]);
  fs.writeFileSync(path.join(dir,".gitignore"),"ignored.txt\n");
  fs.mkdirSync(path.join(dir,"new-dir"));
  for (const f of ["[sample].js","other.js","ignored.txt"]) fs.writeFileSync(path.join(dir,"new-dir",f),f);
  fs.writeFileSync(path.join(dir,"new-dir","asset.bin"),Buffer.from([0,1,2,3]));
  const gitIndex = path.join(dir,".git","index");
  await exec("git",["-C",dir,"add",".gitignore"]);
  const lock = path.join(dir,".git","index.lock");
  fs.writeFileSync(lock,"another process owns this lock");
  const indexBefore = fs.readFileSync(gitIndex);
  assert.ok(getRepoGitSnapshot(dir));
  const sub = await collectGitDiff({repoRoot:path.join(dir,"new-dir")});
  assert.equal(sub.ok,true);
  assert.equal(sub.fallbackLatestCommit,false);
  assert.equal(sub.changedCount,3);
  assert.doesNotMatch(sub.diffText,/ignored\.txt/);
  const one = await collectGitDiff({repoRoot:dir,filePaths:["new-dir/[sample].js"]});
  assert.equal(one.changedCount,1);
  assert.match(one.diffText,/\[sample\]\.js/);
  assert.doesNotMatch(one.diffText,/other\.js/);
  const binary = await collectGitDiff({repoRoot:dir,filePaths:["new-dir/asset.bin"]});
  assert.equal(binary.ok,true);
  assert.equal(binary.changedCount,1);
  assert.match(binary.diffText,/without a text preview/);
  assert.deepEqual(fs.readFileSync(gitIndex),indexBefore);
  assert.equal(fs.readFileSync(lock,"utf8"),"another process owns this lock");
});

test("peer review failure never returns command transcripts, partial final files or prompt text", {skip:process.platform === "win32"}, async t => {
  const dir = fixture(t);
  const { CodexProvider } = require("../../src/providers/codexProvider");
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const { peerReviewFailure } = require("../../src/core/cliProcesses");
  const code = path.join(dir,"fake-peer");
  const secret = "private-synthetic-review-marker";
  const codex = new CodexProvider(), claude = new ClaudeProvider();
  t.after(() => { codex.dispose(); claude.dispose(); });
  for (const provider of [codex,claude]) provider.resolveCliBinary = () => code;
  const script = src => fs.writeFileSync(code,"#!/usr/bin/env node\n"+src,{mode:0o755});
  const ask = provider => provider.runEphemeralSideQuestion(null,{prompt:secret,cwd:dir});
  script('const fs=require("node:fs"), a=process.argv; if(a.includes("-o")) fs.writeFileSync(a[a.indexOf("-o")+1],"partial"); process.stdin.resume();process.stderr.write("'+secret+'".repeat(10000));process.exitCode=1;');
  for (const p of [codex,claude]) {
    const r = await ask(p);
    assert.equal(r.ok,false);
    assert.ok(r.error.length < 150);
    assert.ok(!r.error.includes(secret));
  }
  script('process.stdin.resume(); process.stdout.write("running review: '+secret+'");');
  assert.equal((await ask(codex)).ok,false);
  assert.equal((await ask(claude)).ok,false);
  script('const fs=require("node:fs"),a=process.argv,s=fs.readFileSync(0,"utf8");if(!s.includes("'+secret+'")||a.join(" ").includes("'+secret+'")) process.exit(2);if(a.includes("-o")) fs.writeFileSync(a[a.indexOf("-o")+1],"final Codex"); else console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"final Claude"}));');
  assert.deepEqual(await ask(codex),{ok:true,answer:"final Codex"});
  assert.deepEqual(await ask(claude),{ok:true,answer:"final Claude"});
  const timeout = peerReviewFailure("Codex",{killed:true,stderr:secret.repeat(1000)},110);
  assert.match(timeout.error,/110s/);
  assert.ok(!timeout.error.includes(secret));
});

test("two same-title terminals launched in the same clock tick retain independent lifetimes", async t => {
  const Module = require("node:module");
  const created = [], disposed = [];
  let onClose;
  const load = Module._load;
  Module._load = function(name, ...rest) {
    if (name === "vscode") return {
      window:{
        onDidCloseTerminal(fn) { onClose = fn; return { dispose(){} }; },
        createTerminal() {
          const terminal = {show(){},sendText(){},dispose(){disposed.push(terminal);}};
          created.push(terminal); return terminal;
        },
      },
      workspace:{registerTextDocumentContentProvider(){return {dispose(){}};}},
    };
    return load.call(this,name,...rest);
  };
  let WorkspaceBridge;
  try { ({WorkspaceBridge} = require("../../src/services/workspaceBridge")); } finally { Module._load = load; }
  const cwd = fixture(t), bridge = new WorkspaceBridge(), now = Date.now;
  try {
    Date.now = () => 1700000000000;
    await Promise.all(Array.from({length:3},() => bridge.runInHarnessTerminal({harnessId:"codex",title:"same",command:[process.execPath],cwd})));
  } finally { Date.now = now; }
  onClose(created[1]); bridge.dispose();
  assert.deepEqual(disposed,[created[0],created[2]]);
});

test("late sidebar callbacks cannot detach a replacement view or restart hidden polling", t => {
  const Module = require("node:module");
  const load = Module._load;
  let AgentSessionsSidebarProvider;
  try {
    Module._load = function (name, ...args) {
      if (name === "vscode") return { Uri: { joinPath: path.join } };
      if (name === "./workspaceBridge") return { readHubConfig: () => ({}) };
      return load.call(this, name, ...args);
    };
    ({ AgentSessionsSidebarProvider } = require("../../src/services/agentSessionsSidebar"));
  } finally { Module._load = load; }
  const sidebar = new AgentSessionsSidebarProvider("extension", {
    getCatalog: () => [], resolveDefaultHarness: () => "codex",
  });
  t.after(() => sidebar.dispose());
  let pushes = 0;
  sidebar.pushState = () => { pushes++; };
  sidebar.checkFingerprintAndRefresh = () => {};
  function mount(visible) {
    const view = { visible, disposed: 0 };
    const listen = name => fn => {
      view[name] = fn; // 释放监听后保留引用，模拟事件已进入队列的情况。
      return { dispose() { view.disposed++; } };
    };
    view.webview = { asWebviewUri: uri => uri, onDidReceiveMessage: listen("message") };
    view.onDidChangeVisibility = listen("visibility");
    view.onDidDispose = listen("close");
    sidebar.resolveWebviewView(view);
    return view;
  }

  const first = mount(true);
  first.message({ type: "ready" });
  assert.ok(sidebar._pollTimer);
  const second = mount(false);
  assert.equal(first.disposed, 3);
  assert.equal(sidebar._pollTimer, null);
  second.message({ type: "ready" });
  first.message({ type: "ready" });
  first.visibility();
  assert.equal(pushes, 2);
  assert.equal(sidebar._pollTimer, null);
  second.visible = true;
  second.visibility();
  const currentTimer = sidebar._pollTimer;
  assert.ok(currentTimer);
  first.visible = false;
  first.visibility();
  first.close();
  assert.equal(second.disposed, 0);
  assert.equal(sidebar._pollTimer, currentTimer);
  second.close();
  sidebar.dispose();
  assert.equal(second.disposed, 3);
  assert.equal(sidebar._pollTimer, null);
});

test("a paused stale-lock reaper cannot unlink a newly acquired live lock", {timeout:10000}, async t => {
  const dir = fixture(t), file = path.join(dir,"resource"), lock = file+".mhh.lock";
  const dead = spawn(process.execPath,["-e",""],{stdio:"ignore"});
  await once(dead,"close");
  fs.writeFileSync(lock,dead.pid+":old");
  // B 先读旧所有者，然后阻塞在读取返回之前；A 有足够时间回收并持有全新的锁。
  const source = `
    const fs = require("node:fs"), p = require("node:path"), {withFileLockSync} = require(process.argv[1]);
    const file = process.argv[2], dir = p.dirname(file), role = process.argv[3];
    const mark = n => fs.writeFileSync(p.join(dir,n),"");
    const wait = n => { const end = Date.now()+5000; while (!fs.existsSync(p.join(dir,n))) {
      if(Date.now()>end) throw Error("timed out waiting for "+n);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4);
    }};
    const read = fs.readFileSync;
    let reads = 0;
    if(role==="B") fs.readFileSync = function(name,...args) {
      const v=read.call(fs,name,...args);
      if(name===file+".mhh.lock") {
        reads++;
        if(reads===1) {mark("read-old");wait("A-inside");}
        if(reads===2) mark("observed-new");
      }
      return v;
    };
    if(role==="A") wait("read-old");
    withFileLockSync(file, () => {
      if(role==="A") {mark("A-inside");wait("release-A");}
      else {mark("B-inside"); if(!fs.existsSync(p.join(dir,"release-A"))) throw Error("overlapping writers"); }
    }, { timeoutMs:6000 });
  `;
  const invoke = role => exec(process.execPath,["-e",source,require.resolve("../../src/core/fileStore"),file,role]);
  const done = Promise.allSettled([invoke("A"),invoke("B")]);
  const end = Date.now()+4000;
  try {
    while (!fs.existsSync(path.join(dir,"observed-new")) && !fs.existsSync(path.join(dir,"B-inside")) && Date.now()<end) {
      await delay(8);
    }
    assert.equal(fs.existsSync(path.join(dir,"observed-new")),true);
    assert.equal(fs.existsSync(path.join(dir,"B-inside")),false);
  } finally {
    fs.writeFileSync(path.join(dir,"release-A"),"");
    const results=await done;
    assert.deepEqual(results.map(r=>r.status),["fulfilled","fulfilled"]);
  }
  assert.equal(fs.existsSync(lock),false);
});

test("an unidentifiable lock stays intact; a crashed recovery owner with a known PID can be reclaimed", async t => {
  const dir=fixture(t), file=path.join(dir,"resource"), lock=file+".mhh.lock";
  const {withFileLockSync}=require("../../src/core/fileStore");
  fs.writeFileSync(lock,"");
  fs.utimesSync(lock,new Date(0),new Date(0));
  assert.throws(()=>withFileLockSync(file,()=>assert.fail(),{timeoutMs:110}),/Timed out/);
  assert.equal(fs.readFileSync(lock,"utf8"),"");
  const dead=spawn(process.execPath,["-e",""],{stdio:"ignore"});
  await once(dead,"close");
  fs.writeFileSync(lock,dead.pid+":old");
  const recovery=lock+".recovery";
  fs.mkdirSync(recovery);
  fs.writeFileSync(path.join(recovery,dead.pid+"-"+require("node:crypto").randomUUID()),"");
  assert.equal(withFileLockSync(file,()=>42),42);
  assert.equal(fs.existsSync(lock),false);
  assert.equal(fs.existsSync(recovery),false);
});

test("Live Room dictionaries survive restart, public errors are bounded, and admin calls stay local", async t => {
  const { startLiveRoomServer, httpJsonRequest, getDaemonStatus } = require("../../src/daemon/liveRoomDaemon");
  const baseHome = fixture(t);
  const options = {host: "127.0.0.1", baseHome};
  let daemon = await startLiveRoomServer(options);
  try {
    const route = suffix => daemon.info.localApiUrl + suffix;
    const room = await httpJsonRequest("POST", route("/api/rooms/create"), {roomId: "release", peerId: "alice"});
    assert.equal(room.ok, true);
    const auth = {"X-Room-Token": room.inviteToken};
    const checkRoom = () => {
      const data = daemon.rooms.get("release");
      for (const name of ["peers", "artifacts", "exposedPorts"]) assert.ok(data[name] instanceof Map);
      assert.equal(data.peers.get("alice").peerId, "alice");
      assert.equal(data.artifacts.get("notes").title, "Release notes");
    };
    const update = await httpJsonRequest("POST", route("/api/rooms/release/sync"), {artifact: {id: "notes", title: "Release notes"}}, auth);
    assert.equal(update.ok, true);
    checkRoom();
    await daemon.close();
    daemon = await startLiveRoomServer(options);
    checkRoom();
    const stateReply = await httpJsonRequest("GET", route("/api/rooms/release/state"), null, auth);
    assert.equal(stateReply.room.peers.alice.role, "host");
    assert.equal(stateReply.room.artifacts.notes.title, "Release notes");
    assert.ok(stateReply.artifacts.some(artifact => artifact.id === "notes"));
    assert.equal(stateReply.room.inviteToken, undefined);
    const savedStore = path.join(baseHome, ".multi-harness-hub", "live-rooms.json");
    const savedBytes = fs.readFileSync(savedStore);
    const savedState = JSON.stringify(daemon.rooms.get("release"), (_, value) => value instanceof Map ? Object.fromEntries(value) : value);
    for (const action of ["create","join"]) {
      for (const peerId of [7,null," ","p".repeat(257)]) {
        const result = await httpJsonRequest("POST", route("/api/rooms/" + action), {
          roomId:"release", inviteToken:room.inviteToken, peerId, name:"Should remain unchanged",
        });
        assert.equal(result.status,400);
        assert.equal(JSON.stringify(daemon.rooms.get("release"), (_, value) => value instanceof Map ? Object.fromEntries(value) : value),savedState);
        assert.deepEqual(fs.readFileSync(savedStore),savedBytes);
      }
    }
    const hostCollision = await httpJsonRequest("POST", route("/api/rooms/join"), {
      roomId:"release", inviteToken:room.inviteToken, peerId:"alice",
    });
    assert.equal(hostCollision.status,409);
    assert.equal(daemon.rooms.get("release").peers.get("alice").role,"host");
    assert.deepEqual(fs.readFileSync(savedStore),savedBytes);
    for (const invalidPart of [
      {artifacts: [{id:"notes", title:"Changed"}, {id:7}]},
      {artifact: {id:"  "}}, {artifacts: [{id:"n".repeat(257)}]}, {artifacts: {}},
    ]) {
      const rejection = await httpJsonRequest("POST", route("/api/rooms/release/sync"), {
        sharedMemoryMd:"new memory", goal:"new goal", tasks:[{title:"new task"}],
        sharedSessions:["new"], message:"new event", ...invalidPart,
      }, auth);
      assert.equal(rejection.status,400);
      assert.equal(JSON.stringify(daemon.rooms.get("release"), (_, value) => value instanceof Map ? Object.fromEntries(value) : value),savedState);
      assert.deepEqual(fs.readFileSync(savedStore),savedBytes);
    }
    const validBatch = await httpJsonRequest("POST", route("/api/rooms/release/sync"), {
      expectedRevision:stateReply.room.stateRevision,
      artifacts:[{id:"notes",title:"Revised"}, {id:"Release 说明-2",title:"Second"}],
    }, auth);
    assert.equal(validBatch.ok,true);
    assert.notEqual(validBatch.stateRevision,stateReply.room.stateRevision);
    for (const patch of [{},{expectedRevision:stateReply.room.stateRevision,tasks:[],goal:"old"}]) {
      const stale = await httpJsonRequest("POST", route("/api/rooms/release/sync"), {
        ...patch, artifact:{id:"notes",title:"Release notes"},
      }, auth);
      assert.equal(stale.status,409);
    }
    const revised = daemon.rooms.get("release").artifacts;
    assert.equal(revised.get("notes").title,"Revised");
    assert.equal(revised.get("Release 说明-2").title,"Second");
    const defaultHost = await httpJsonRequest("POST", route("/api/rooms/create"), {roomId:"second"});
    assert.equal(defaultHost.ok,true);
    assert.ok(Object.keys(defaultHost.room.peers).some(id => id.startsWith("peer-")));
    for (const addition of [{}, {peerId:"协作者 2"}]) {
      const joined = await httpJsonRequest("POST", route("/api/rooms/join"), {
        roomId:"release",inviteToken:room.inviteToken,...addition,
      });
      assert.equal(joined.ok,true);
      if (addition.peerId) assert.equal(joined.peerId,addition.peerId);
      else assert.match(joined.peerId,/^peer-[a-f0-9]+$/);
    }
    const member = daemon.rooms.get("release").peers.get("协作者 2");
    const again = await httpJsonRequest("POST", route("/api/rooms/join"), {
      roomId:"release", inviteToken:room.inviteToken, peerId:"协作者 2", peerName:"Updated name",
    });
    assert.equal(again.room.peers["协作者 2"].joinedAt,member.joinedAt);
    assert.equal(again.room.peers["协作者 2"].peerName,"Updated name");
    assert.equal(JSON.parse(fs.readFileSync(savedStore,"utf8")).rooms.release.artifacts.notes.title, "Revised");
    const daemonInfoFile = path.join(baseHome, ".multi-harness-hub", "daemon.json");
    const info = JSON.parse(fs.readFileSync(daemonInfoFile, "utf8"));
    fs.writeFileSync(daemonInfoFile, JSON.stringify({...info, localApiUrl: "http://example.test"}));
    assert.equal((await getDaemonStatus(baseHome)).info.localApiUrl, daemon.info.localApiUrl);
    const invalid = await fetch(route("/api/rooms/create"), {method: "POST", body: "incomplete fixture"});
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {ok: false, error: "Expected a JSON object."});
    // 中文正文 UTF-8 编码超过 6 MiB，但仍在旧协议的 JSON 长度上限以内。
    const limit = require("../../src/daemon/liveRoomDaemon").MAX_ROOM_REQUEST_UNITS;
    const note = "文".repeat(Math.floor(limit / 3) + 16);
    const syncUrl = route("/api/rooms/release/sync");
    const expectedRevision = daemon.rooms.get("release").stateRevision;
    assert.equal((await httpJsonRequest("POST",syncUrl,{sharedMemoryMd:note,expectedRevision},auth)).ok,true);
    for (const snapshot of [{}, {expectedRevision}]) {
      const stale = await httpJsonRequest("POST",syncUrl,{...snapshot,sharedMemoryMd:"",tasks:[],artifact:{id:"stale"}},auth);
      assert.equal(stale.status,409);
      assert.equal(daemon.rooms.get("release").artifacts.has("stale"),false);
    }
    assert.equal(daemon.rooms.get("release").sharedMemoryMd,note);
    const tooLong = await httpJsonRequest("POST",syncUrl,{sharedMemoryMd:"a".repeat(limit)},auth);
    assert.equal(tooLong.ok,false);
    assert.match(tooLong.error,/size limit/);
    assert.equal(daemon.rooms.get("release").sharedMemoryMd,note);
    const large = http.createServer((_request, response) => response.end("a".repeat(8 * 1024 * 1024 + 1)));
    await new Promise(resolve => { large.listen(0, "127.0.0.1", resolve); });
    try {
      const result = await httpJsonRequest("GET", "http://127.0.0.1:" + large.address().port);
      assert.deepEqual(result, {ok:false, error:"Room service response exceeds the size limit"});
    } finally { await new Promise(resolve => { large.close(resolve); }); }
    const creds = await httpJsonRequest("GET", "https://example.test", null, {"X-Daemon-Token": "fixture"});
    assert.deepEqual(creds, {ok: false, error: "Daemon administration requires a loopback address"});
    const roomsStoreFile = path.join(baseHome, ".multi-harness-hub", "live-rooms.json");
    fs.unlinkSync(roomsStoreFile);
    fs.mkdirSync(roomsStoreFile);
    const currentRoom = daemon.rooms.get("release");
    const savedRevision = currentRoom.stateRevision;
    const unavailable = await httpJsonRequest("POST", route("/api/rooms/release/sync"), {
      message:"ordinary update", expectedRevision:savedRevision, sharedMemoryMd:"", artifact:{id:"failed-write"},
    }, auth);
    assert.equal(unavailable.status, 500);
    assert.equal(unavailable.error, "Room request could not be completed.");
    assert.equal(currentRoom.stateRevision,savedRevision);
    assert.equal(currentRoom.artifacts.has("failed-write"),false);
    assert.equal(currentRoom.sharedMemoryMd,note);
    const unsaved = await httpJsonRequest("POST", route("/api/rooms/release/tasks/assign"), {title:"unsaved"},auth);
    assert.equal(unsaved.status,500);
    assert.equal(currentRoom.stateRevision,savedRevision);
    assert.ok(!currentRoom.tasks.some(task => task.title === "unsaved"));
  } finally { await daemon.close(); }
});

test("preview detects an editor's concurrent atomic save and reads the new revision on refresh", async t => {
  const dir = fixture(t);
  const file = path.join(dir, "page.html");
  const replacement = path.join(dir, "saved.html");
  fs.writeFileSync(file, "<p>initial revision</p>");
  fs.writeFileSync(replacement, "<p>updated revision</p>");
  const server = new LoopbackHtmlServer();
  t.after(() => server.dispose());
  const { url } = await server.buildPreviewUrl(file, [dir]);
  const originalOpen = fs.openSync;
  let saveAttempted = false;
  let saveDeferred = false;
  const patch = t.mock.method(fs, "openSync", function(target, flags, ...rest) {
    const descriptor = originalOpen.call(this, target, flags, ...rest);
    if (!saveAttempted && typeof flags === "number" && target === fs.realpathSync(file)) {
      saveAttempted = true;
      try {
        fs.renameSync(replacement, file);
      } catch (error) {
        if (process.platform !== "win32" || !["EACCES", "EPERM", "EBUSY"].includes(error.code)) {
          fs.closeSync(descriptor);
          throw error;
        }
        // Windows 编辑器须等当前预览描述符关闭后才能替换文件。
        saveDeferred = true;
      }
    }
    return descriptor;
  });
  const interrupted = await fetch(url);
  const firstBody = await interrupted.text();
  assert.equal(saveAttempted, true);
  patch.mock.restore();
  if (saveDeferred) {
    assert.equal(interrupted.status, 200);
    assert.match(firstBody, /initial revision/);
    assert.doesNotMatch(firstBody, /updated revision/);
    fs.renameSync(replacement, file);
  } else {
    assert.equal(interrupted.status, 403);
    assert.doesNotMatch(firstBody, /initial revision|updated revision/);
  }
  const current = await fetch(url);
  assert.equal(current.status, 200);
  assert.match(await current.text(), /updated revision/);
});

test("Windows deployment keeps a punctuated VSIX path separate from both bundled and custom editor commands", t => {
  const { runIdeCli } = require("../../scripts/deploy");
  const dir = path.join(fixture(t), "Editor's R&D (local)");
  const bin = path.join(dir, "bin"), app = path.join(dir, "resources", "app", "out");
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(app, { recursive: true });
  const wrapper = path.join(bin, "code.cmd"), exe = path.join(dir, "Code.exe"), entry = path.join(app, "cli.js");
  for (const file of [wrapper, exe, entry]) fs.writeFileSync(file, "");
  const args = ["--install-extension", path.join(dir, "Design 50% & review.vsix"), "--force"];
  const bundled = runIdeCli(wrapper, args, "win32", (...parts) => parts);
  assert.equal(bundled[0], fs.realpathSync(exe));
  assert.deepEqual(bundled[1], [fs.realpathSync(entry), ...args]);
  assert.equal(bundled[2].env.ELECTRON_RUN_AS_NODE, "1");
  fs.unlinkSync(exe);
  const custom = runIdeCli(wrapper, args, "win32", (...parts) => parts);
  assert.equal(custom[2].windowsVerbatimArguments, true);
  assert.equal(custom[2].env.MHH_BATCH_0, wrapper);
  assert.equal(custom[2].env.MHH_BATCH_2, args[1]);
  assert.ok(!custom[1].join(" ").includes(dir));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin,"observe.cjs"), 'console.log(JSON.stringify(process.argv.slice(2)))');
    fs.writeFileSync(wrapper, '@"%MHH_FIXTURE_NODE%" "%~dp0observe.cjs" %*\r\n');
    const observed = runIdeCli(wrapper, args, "win32", (file, argv, opts) =>
      require("node:child_process").execFileSync(file, argv, { ...opts, env: { ...opts.env, MHH_FIXTURE_NODE:process.execPath } }));
    assert.deepEqual(JSON.parse(observed), args);
  }
});

test("Windows native terminal passes Unicode, punctuation and a trailing backslash as literal CLI arguments", t => {
  const { windowsTerminalLaunch } = require("../../src/core/windowsCliLaunch");
  const dir = fixture(t), script = path.join(dir, "show args.cjs");
  fs.writeFileSync(script, 'console.log(Buffer.from(JSON.stringify(process.argv.slice(2))).toString("base64"))');
  const values = ["Review R&D (设计)", 'caption "review"', "C:\\Work Files\\"];
  const launch = windowsTerminalLaunch(process.execPath, [script, ...values], "codex");
  assert.ok(!launch.command.includes("caption"));
  assert.equal(launch.env.MHH_TERMINAL_FILE, process.execPath);
  if (process.platform === "win32") {
    const [file,...args] = launch.command.split(" ");
    const observed = require("node:child_process").execFileSync(file,args,{encoding:"utf8",env:{...process.env,...launch.env}});
    assert.deepEqual(JSON.parse(Buffer.from(observed.trim(), "base64").toString("utf8")), values);
  }
});

test("simultaneous local creates keep one complete winner; separate annotation edits retain both fields", async t => {
  const baseHome = fixture(t);
  const tree = require.resolve("../../src/core/fileTreeSync");
  const provider = require.resolve("../../src/providers/antigravityProvider");
  const source = `
    const [op, filename, baseHome, arg] = process.argv.slice(1);
    process.send("ready");
    process.once("message", async () => {
      if (op === "create") {
        const result = await require(filename).createFileSystemEntry(null, {parentDir:baseHome,name:"notes.txt",initialContent:arg});
        process.send(result.ok, () => process.disconnect());
      } else {
        const provider = new (require(filename).AntigravityProvider)({baseHome});
        const result = provider._updateAnnotationPbtxt("daily", JSON.parse(arg));
        process.send(result.ok, () => process.disconnect());
      }
    });`;
  async function compete(op, filename, inputs) {
    const children = inputs.map(arg => spawn(process.execPath, ["-e",source,op,filename,baseHome,arg], {stdio:["ignore","ignore","inherit","ipc"]}));
    await Promise.all(children.map(child => once(child, "message")));
    const results = children.map(child => once(child, "message"));
    const exits = children.map(child => once(child, "exit"));
    children.forEach(child => child.send("go"));
    const replies = await Promise.all(results);
    await Promise.all(exits);
    return replies.map(([ok]) => ok);
  }
  const writes = await compete("create", tree, ["alice","bob"]);
  assert.equal(writes.filter(Boolean).length, 1);
  assert.equal(fs.readFileSync(path.join(baseHome,"notes.txt"),"utf8"), ["alice","bob"][writes.indexOf(true)]);
  assert.deepEqual(await compete("annotate",provider,['{"title":"Notes"}','{"pinned":true}']), [true,true]);
  const adapter = new (require(provider).AntigravityProvider)({baseHome});
  const text = fs.readFileSync(path.join(adapter._annotationsDir,"daily.pbtxt"),"utf8");
  assert.match(text,/title:"Notes"/);
  assert.match(text,/pinned:true/);
});

test("a newly saved settings file, rules seed or annotation wins over an outdated write", t => {
  const home = fixture(t);
  const {saveIdeSettings} = require("../../scripts/deploy");
  const {ensureSharedGlobalRulesFile, resolveConfigPaths} = require("../../src/core/mcpSync");
  const {AntigravityProvider} = require("../../src/providers/antigravityProvider");
  const settings = path.join(home,"settings.json");
  fs.writeFileSync(settings,'{"editor.fontSize":18}');
  assert.throws(() => saveIdeSettings(settings, {theme:"glass"}, null), {code:"EEXIST"});
  assert.throws(() => saveIdeSettings(settings, {theme:"glass"}, "{}"), /File changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings,"utf8")), {"editor.fontSize":18});
  const rules = resolveConfigPaths(home).sharedRules;
  const link = fs.linkSync;
  fs.linkSync = function(source, target) {
    if (target === rules) fs.writeFileSync(rules,"Rules saved by editor");
    return link.call(this,source,target);
  };
  try { assert.equal(ensureSharedGlobalRulesFile(home),rules); }
  finally { fs.linkSync = link; }
  assert.equal(fs.readFileSync(rules,"utf8"),"Rules saved by editor");
  const adapter = new AntigravityProvider({baseHome: home});
  assert.equal(adapter._updateAnnotationPbtxt("daily",{title:"before"}).ok,true);
  const note = path.join(adapter._annotationsDir,"daily.pbtxt");
  const canonicalNote = fs.realpathSync(note);
  const realRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function(file, ...args) {
    if ((file === note || file === canonicalNote) && ++reads === 2) fs.writeFileSync(note,'title:"Saved externally"');
    return realRead.call(this,file,...args);
  };
  try { assert.equal(adapter._updateAnnotationPbtxt("daily",{pinned:true}).ok,false); }
  finally { fs.readFileSync = realRead; }
  assert.equal(fs.readFileSync(note,"utf8"),'title:"Saved externally"');
});

test("Linux turn navigation accepts an installed helper under a punctuated path and checks focus before every key", {skip:process.platform === "win32"}, async t => {
  const {runLinuxTurnSteps} = require("../../src/core/codexTurnStepper");
  const dir = path.join(fixture(t), "Design & editor's tools");
  fs.mkdirSync(dir);
  const tool = path.join(dir, "xdotool");
  // 替身仅向自己的临时目录写记录，每发一次按键后模拟焦点换到另一个窗口。
  fs.writeFileSync(tool, `#!/bin/sh
dir=\${0%/*}
if [ "$1" = getactivewindow ]; then cat "$dir/pid"; else echo "$3" >> "$dir/steps.txt"; echo 45 > "$dir/pid"; fi
`, {mode:0o700});
  fs.writeFileSync(path.join(dir, "pid"), "44");
  const result = await runLinuxTurnSteps(tool, ["up", "down"], 44, 50, 3000);
  assert.equal(result.reason, "not_frontmost");
  assert.equal(fs.readFileSync(path.join(dir, "steps.txt"), "utf8"), "Alt+Up\n");
  assert.deepEqual(await runLinuxTurnSteps(tool, ["down"], 45, 50, 3000), {ok:true, stepsExecuted:1});
  const cancelled = await runLinuxTurnSteps(tool, ["up"], 45, 50, 3000, cancel => cancel?.());
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(fs.readFileSync(path.join(dir, "steps.txt"), "utf8"), "Alt+Up\nAlt+Down\n");
});

test("Claude background turns and one-shot review retain argv and stdin through a Windows npm shim", async t => {
  const { ClaudeProvider } = require("../../src/providers/claudeProvider");
  const { execFileAsync } = require("../../src/core/cliProcesses");
  const dir = fixture(t), binDir = path.join(dir,"npm tools (local)");
  const pkg = path.join(binDir,"node_modules","@anthropic-ai","claude-code");
  fs.mkdirSync(pkg, {recursive:true});
  const app = path.join(pkg,"cli.js");
  fs.writeFileSync(app, [
    '#!/usr/bin/env node',
    'let input = ""; process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", chunk => { input += chunk; });',
    'process.stdin.on("end", () => console.log(JSON.stringify({',
    '  session_id: input.trim(), args: process.argv.slice(2), side: process.env.MHH_EPHEMERAL_SIDE',
    '})));',
  ].join("\n"),{mode:0o700});
  fs.writeFileSync(path.join(pkg,"package.json"),JSON.stringify({bin:{claude:"cli.js"}}));
  const wrapper = path.join(binDir,"claude.cmd");
  fs.writeFileSync(wrapper,"@exit /b 9\r\n");
  const entry = process.platform === "win32" ? wrapper : app;
  const provider = new ClaudeProvider();
  t.after(() => provider.dispose());
  const input = 'Review R&D "summary"\n第二段';
  const turn = await provider._runClaudePrintTurn(entry,{prompt:input,cwd:dir,sessionId:"existing"});
  assert.deepEqual(turn,{ok:true,sessionId:input});
  const argv = ["--name", "R&D (draft)"];
  const result = await execFileAsync(entry,argv,5000,{
    input, cwd:dir, env:{...process.env,MHH_EPHEMERAL_SIDE:"1"},
  });
  assert.ok(result.ok);
  assert.deepEqual(JSON.parse(result.stdout),{session_id:input,args:argv,side:"1"});
});

test("file samples follow a log rotation, bound large reads, and keep non-overlapping head and tail", t => {
  const dir = fixture(t), log = path.join(dir, "Codex.log"), next = path.join(dir, "next.log");
  const {readFileHeadTailUtf8, readFileTailUtf8} = require("../../src/core/fileChangeCache");
  fs.writeFileSync(log, "old");
  fs.writeFileSync(next, "1234567890");
  const open = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", function(file, flags, ...args) {
    if (!swapped && file === log) { swapped = true; fs.renameSync(next, log); }
    return open.call(this, file, flags, ...args);
  });
  assert.equal(readFileTailUtf8(log, 4), "7890");
  assert.equal(swapped, true);
  assert.deepEqual([readFileHeadTailUtf8(log, 3, 2).head, readFileHeadTailUtf8(log, 3, 2).tail], ["123", "90"]);
  const whole = readFileHeadTailUtf8(log, 5, 5);
  assert.deepEqual([whole.head, whole.tail], ["1234567890", ""]);
  const provider = new (require("../../src/providers/codexProvider").CodexProvider)();
  const state = id => '2026-12-11T10:00:01Z [info] app_server_restart_recovery_done currentConversationId=' + id + '\n';
  const sameTime = new Date("2026-11-25T00:00:00Z");
  for (const [file,id] of [[log,"thread1"],[next,"thread2"]]) {
    fs.writeFileSync(file, state(id)); fs.utimesSync(file,sameTime,sameTime);
  }
  assert.equal(provider._resolveWindowCodexLogState("",log).sessionId,"thread1");
  fs.renameSync(next,log);
  assert.equal(provider._resolveWindowCodexLogState("",log).sessionId,"thread2");
});

test("scoped review keeps the byte budget across editor saves and excludes a replaced untracked file", async t => {
  const root = fixture(t), folder = path.join(root,"scope"), file = path.join(folder,"notes.txt");
  fs.mkdirSync(folder);
  await exec("git",["-C",root,"init","-q"]);
  fs.writeFileSync(file,"first revision");
  fs.writeFileSync(path.join(root,"outside.txt"),"sibling content");
  fs.writeFileSync(path.join(folder,"large.txt"),"large marker " + "x".repeat(66 * 1024));
  const next = path.join(root,"save.tmp");
  fs.writeFileSync(next,"replacement text");
  const {collectGitDiff} = require("../../src/core/gitWorkspace");
  const open = fs.openSync;
  let swapped = false;
  const patch = t.mock.method(fs,"openSync",function(name,flags,...args) {
    if (!swapped && path.resolve(name) === file && typeof flags === "number") {
      swapped = true;
      fs.renameSync(next,file);
    }
    return open.call(this,name,flags,...args);
  });
  const first = await collectGitDiff({repoRoot:folder});
  assert.equal(swapped,true);
  assert.doesNotMatch(first.diffText,/first revision|replacement text|large marker|sibling content/);
  patch.mock.restore();
  const refreshed = await collectGitDiff({repoRoot:folder});
  assert.match(refreshed.diffText,/replacement text/);
  assert.doesNotMatch(refreshed.diffText,/large marker|sibling content/);
});

// 模拟启动服务，不在开发者的工作窗口旁再启动一份 VS Code。
test("macOS GUI tests require a confirmed idle Code host regardless of the test's parent process", () => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../ui/fixtures/standaloneCodeHost.js"), "utf8");
  for (const [platform, response, allowed] of [
    ["darwin", "false\n", true], ["darwin", "true\n", false], ["darwin", "", false], ["linux", "", true],
  ]) {
    const sandbox = { process: { platform }, module: {}, require(name) {
      assert.equal(name, "node:child_process");
      return { execFileSync(bin, args) {
        assert.equal(platform, "darwin");
        assert.equal(bin, "/usr/bin/osascript");
        assert.match(args.at(-1), /runningApplicationsWithBundleIdentifier/);
        assert.doesNotMatch(args.at(-1), /terminate|quit/);
        return response;
      } };
    } };
    vm.runInNewContext(source, sandbox);
    const check = sandbox.module.exports.assertStandaloneCodeHost;
    if (allowed) assert.doesNotThrow(check);
    else assert.throws(check, /already running/);
  }
});
