"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { LoopbackHtmlServer } = require("../src/core/htmlPreviewServer");
const { registerSideChatWindow, dispatchToSideChatWindow } = require("../src/core/sideChatTransport");
const { terminateOwnedChild } = require("../src/core/cliProcesses");
const { resolveProjectMemoryPaths } = require("../src/core/projectMemory");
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
  await assert.rejects(new Promise((resolve, reject) => http.get(a.url, { agent: false }, resolve).once("error", reject)));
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
      return new Promise(resolve => signal.addEventListener("abort", () => {
        cancelled();
        resolve({ok:false});
      }, {once:true}));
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
    require.resolve("../src/core/projectMemory"),project,baseHome,note]);
  await Promise.all(["note-alpha","note-bravo","note-charlie","note-delta",""].map(run));
  const saved = fs.readFileSync(resolveProjectMemoryPaths(project,"project",baseHome).memoryFile,"utf8");
  for (const word of ["alpha","bravo","charlie","delta"]) assert.equal(saved.split("- note-"+word).length,2);
});

test("four independent daemon clients cold-start one healthy loopback process and share both ports", {timeout: 12000}, async t => {
  const baseHome = fixture(t);
  const mod = require.resolve("../src/daemon/liveRoomDaemon");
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
  const { collectGitDiff, getRepoGitSnapshot } = require("../src/core/gitWorkspace");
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
  const { CodexProvider } = require("../src/providers/codexProvider");
  const { ClaudeProvider } = require("../src/providers/claudeProvider");
  const { peerReviewFailure } = require("../src/core/cliProcesses");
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
  try { ({WorkspaceBridge} = require("../src/services/workspaceBridge")); } finally { Module._load = load; }
  const cwd = fixture(t), bridge = new WorkspaceBridge(), now = Date.now;
  try {
    Date.now = () => 1700000000000;
    await Promise.all(Array.from({length:3},() => bridge.runInHarnessTerminal({harnessId:"codex",title:"same",command:"fixture",cwd})));
  } finally { Date.now = now; }
  onClose(created[1]); bridge.dispose();
  assert.deepEqual(disposed,[created[0],created[2]]);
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
  const invoke = role => exec(process.execPath,["-e",source,require.resolve("../src/core/fileStore"),file,role]);
  const done = Promise.allSettled([invoke("A"),invoke("B")]);
  const end = Date.now()+4000;
  try {
    while (!fs.existsSync(path.join(dir,"observed-new")) && !fs.existsSync(path.join(dir,"B-inside")) && Date.now()<end) {
      await new Promise(r => setTimeout(r,8));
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
  const {withFileLockSync}=require("../src/core/fileStore");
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
