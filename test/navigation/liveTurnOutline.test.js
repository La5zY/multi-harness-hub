// 验证新消息到达时轮次、文稿和文件引用同步更新
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const { IncrementalJsonlIndex } = require("../../src/core/fileChangeCache");
const { extractSessionTurnOutline, matchOutlineTurn, readTurnContent, projectTurnOutline } = require("../../src/core/turnOutline");

function fixture(t, harness) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-live-turns-"));
  const cleanup = [];
  t.after(() => { for (const finish of cleanup) finish(); fs.rmSync(home, { recursive: true, force: true }); });
  const file = path.join(home, "native.jsonl");
  const session = { harness, id: "fixture", filePath: file, title: "A renamed conversation" };
  return { home, file, session, cleanup, append: obj => fs.appendFileSync(file, JSON.stringify(obj) + "\n"),
    read: () => extractSessionTurnOutline(session, { baseHome: home }).turns };
}

// 让测试独立控制 JSONL 和 WAL 的写入顺序，覆盖任一来源先落盘的情况。
function codexFixture(t) {
  const f = fixture(t, "codex");
  fs.mkdirSync(path.join(f.home, ".codex"));
  const db = new DatabaseSync(path.join(f.home, ".codex/thread_history_1.sqlite"));
  f.cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,item_json,created_at_ms,rollout_ordinal)");
  const sql = db.prepare("INSERT INTO thread_items VALUES ('fixture',?,?,?,?,?,?)");
  const user = (id, text, when, itemId) => sql.run(id, itemId, "userMessage", JSON.stringify({text}), when, when);
  return { f, db, sql, user };
}

test("Codex live WAL and rollout converge in order, including steering, mirrored and identical prompts", t => {
  const { f, db, sql, user } = codexFixture(t);
  assert.equal(f.read().length, 0, "renaming a session must never manufacture a turn");
  const ctx = id => f.append({type:"turn_context", payload:{turn_id:id}});
  const emit = (text, id) => {
    f.append({type:"response_item",timestamp:"2026-01-01T00:00:00Z",payload:{type:"message",role:"user",id,content:text}});
    f.append({type:"event_msg",timestamp:"2026-01-01T00:00:00Z",payload:{type:"user_message",message:text}});
  };
  f.append({type:"session_meta",payload:{id:"fixture"}});
  ctx("a"); emit("Build", "i1"); user("a", "Build", 1, "i1");
  assert.deepEqual(f.read().map(x=>x.prompt), ["Build"]);
  ctx("b"); emit("Continue", "i2"); emit("Continue", "i3");
  f.append({type:"event_msg",payload:{type:"agent_message",message:"New public reply"}});
  f.append({type:"response_item",payload:{type:"message",role:"assistant",channel:"analysis",content:"private"}});
  let turns = f.read();
  assert.deepEqual(turns.map(x=>[x.prompt,x.messageId,x.uniquePrompt]), [["Build","i1",true],["Continue","i2",false],["Continue","i3",false]]);
  assert.equal(turns.at(-1).response, "New public reply");
  user("b", "Continue", 2, "i2"); user("b", "Continue", 3, "i3");
  turns = f.read();
  assert.deepEqual(turns.map(x=>x.messageId), ["i1","i2","i3"]);
  assert.equal(turns.at(-1).response, "New public reply");
  sql.run("a","reply-a","agentMessage",JSON.stringify({text:"Late update to first turn"}),4,4);
  assert.equal(f.read()[0].response, "Late update to first turn");
  f.append({type:"event_msg",timestamp:"2026-02-01T00:00:00Z",payload:{type:"agent_message",turn_id:"a",message:"Late public streamed reply"}});
  assert.equal(f.read()[0].response,"Late public streamed reply");
  assert.equal(f.read().at(-1).response,"New public reply");
  f.append({type:"event_msg",payload:{type:"thread_rolled_back",num_turns:1}});
  assert.deepEqual(f.read().map(x=>x.prompt), ["Build"], "rolled-back steering prompts must disappear even before SQLite catches up");
  user("c", "Continue", 5, "i4");
  assert.deepEqual(f.read().map(x=>x.messageId), ["i1","i4"], "a fresh WAL turn with identical text must not resurrect withdrawn steering prompts");
  ctx("c"); emit("Continue", "i4");
  sql.run("c","reply-c","agentMessage",JSON.stringify({text:"New reply in WAL"}),6,6);
  assert.equal(f.read().at(-1).response, "New reply in WAL");
  db.exec("DELETE FROM thread_items WHERE turn_id='b'");
  user("d", "After rollback", 7, "i5");
  assert.deepEqual(f.read().map(x=>x.messageId), ["i1","i4","i5"], "later WAL updates remain live when the index catches up");
  f.append({type:"event_msg",payload:{type:"thread_rolled_back",num_turns:1}});
  assert.deepEqual(f.read().map(x=>x.messageId), ["i1","i5"]);
  fs.writeFileSync(f.file, JSON.stringify({type:"session_meta",payload:{id:"other"}})+"\n");
  ctx("b"); emit("Continue","i3"); ctx("foreign"); emit("Foreign text","ix");
  assert.deepEqual(f.read().map(x=>x.messageId), ["i1","i4","i5"]);
});

test("Codex withdrawal binds a partial rollout identity to the matching WAL item only", t => {
  for (const preObserved of [false, true]) {
    const { f, db, user } = codexFixture(t);
    f.append({type:"session_meta",payload:{id:"fixture"}});
    f.append({type:"turn_context",payload:{turn_id:"T1"}});
    f.append({type:"event_msg",payload:{type:"user_message",message:"Continue"}});
    user(null, "Continue", 1, "m1");
    if (preObserved) assert.deepEqual(f.read().map(x=>x.messageId), ["m1"]);
    f.append({type:"event_msg",payload:{type:"thread_rolled_back",num_turns:1}});
    assert.deepEqual(f.read(), []);
    user(null, "Continue", 2, "m2");
    assert.deepEqual(f.read().map(x=>x.messageId), ["m2"]);
    db.exec("DELETE FROM thread_items WHERE item_id='m1'");
    assert.deepEqual(f.read().map(x=>x.messageId), ["m2"]);
  }
});

test("an identical prompt at a reused ordinal survives a legacy rollback with no native IDs", t => {
  for (const observe of ["before", "after", "cold"]) {
    const { f, db, user } = codexFixture(t);
    const now = Date.parse("2026-01-01T00:00:00Z");
    f.append({type:"session_meta",payload:{id:"fixture"}});
    f.append({type:"event_msg",timestamp:now,payload:{type:"user_message",message:"Continue"}});
    user("T1", "Continue", now, "m1");
    if (observe === "before") assert.deepEqual(f.read().map(x=>x.messageId), ["m1"]);
    f.append({type:"event_msg",timestamp:now+100,payload:{type:"thread_rolled_back",num_turns:1}});
    if (observe === "after") assert.deepEqual(f.read(), []);
    db.exec("DELETE FROM thread_items");
    user("T2", "Continue", observe === "cold" ? now+101 : now, "m2");
    assert.deepEqual(f.read().map(x=>x.messageId), ["m2"], observe);
  }
});

test("the rail isolates session identities on the same log before and after appending", t => {
  for (const harness of ["claude", "antigravity"]) {
    const f = fixture(t, harness);
    const prompt = (id, text) => f.append(harness === "claude"
      ? { type: "user", sessionId: id, message: { role: "user", content: text } }
      : { type: "USER_INPUT", source: "USER", conversation_id: id, content: text });
    const readOther = () => extractSessionTurnOutline({ ...f.session, id: "other" }, { baseHome: f.home }).turns;
    prompt("fixture", "Local");
    prompt("other", "Foreign");
    f.append(harness === "claude"
      ? { type: "assistant", sessionId: "other", message: { role: "assistant", content: [{ type: "text", text: "Reply" }] } }
      : { type: "PLANNER_RESPONSE", source: "MODEL", conversationId: "other", response: "Reply" });
    assert.deepEqual(f.read().map(turn => [turn.prompt, turn.response]), [["Local", ""]]);
    assert.deepEqual(readOther().map(turn => [turn.prompt, turn.response]), [["Foreign", "Reply"]]);
    prompt("fixture", "Next");
    assert.deepEqual(f.read().map(turn => turn.prompt), ["Local", "Next"]);
    assert.deepEqual(readOther().map(turn => turn.prompt), ["Foreign"]);
  }
});

test("Claude notifications and wrongly wrapped assistant records do not shift user turns", t => {
  const f = fixture(t, "claude");
  const user = (content, role = "user") => f.append({ type: "user", message: { role, content } });
  user("First");
  user("<task-notification>internal task</task-notification>");
  user([{ type: "text", text: "<teammate-message>automatic message</teammate-message>" }]);
  user("Not a user turn", "assistant");
  user("<command-name>/check</command-name><command-args>files</command-args>");
  user([{ type: "text", text: "<task-notification>automatic message</task-notification>" }, { type: "text", text: "Next" }]);
  assert.deepEqual(f.read().map(turn => turn.prompt), ["First", "/check files", "Next"]);
});

test("Codex counts attachment-only turns once across live events, mirrored records and WAL", t => {
  const { f, sql } = codexFixture(t);
  const attachments = [{ filename: "report.pdf" }];
  f.append({ type: "event_msg", payload: { type: "user_message", attachments: [{ channel: "analysis" }] } });
  f.append({ type: "event_msg", payload: { type: "user_message", attachments } });
  assert.deepEqual(f.read().map(t => t.prompt), ["[Attachment]"]);
  f.append({ type: "response_item", payload: { type: "message", role: "user", id: "m1",
    content: [{ type: "input_file", filename: "report.pdf" }] } });
  assert.deepEqual(f.read().map(t => t.messageId), ["m1"]);
  sql.run("a", "m1", "userMessage", JSON.stringify({ attachments }), 1, 1);
  assert.deepEqual(f.read().map(t => [t.turnId, t.prompt]), [["a", "[Attachment]"]]);
});

test("Codex transcript refuses foreign messages even without a session header", t => {
  const f = fixture(t, "codex");
  f.append({ type:"event_msg", payload:{ type:"user_message", conversationId:"other", message:"Wrong" } });
  f.append({ type:"event_msg", payload:{ type:"user_message", sessionId:"fixture", message:"Local" } });
  f.append({ type:"event_msg", conversation_id:"other", payload:{ type:"agent_message", message:"Wrong reply" } });
  assert.equal(f.read().length, 1);
  assert.deepEqual(readTurnContent(f.read()[0]), { question:"Local", answer:"" });
});

test("Claude and Antigravity rails follow public replies, attachments, source replacement and file-only changes", t => {
  const a = fixture(t,"antigravity");
  a.append({type:"USER_INPUT",source:"SYSTEM",content:"automated summary"});
  a.append({type:"USER_INPUT",content:"<SYSTEM_MESSAGE>housekeeping</SYSTEM_MESSAGE>"});
  a.append({type:"USER_INPUT",source:"USER",step_index:5,content:"Do this"});
  a.append({type:"PLANNER_RESPONSE",source:"MODEL",content:"First answer"});
  assert.deepEqual(a.read().map(x=>x.response),["First answer"]);
  a.append({type:"GENERIC",tool_name:"write_file",args:{path:"/test/material.md"}});
  assert.deepEqual(a.read()[0].files,["/test/material.md"]);
  const c=fixture(t,"claude");
  c.append({type:"user",uuid:"u1",promptId:"p",message:{content:"First"}});
  c.append({type:"user",uuid:"u2",message:{content:[{type:"image",source:{type:"base64",data:"unread"}}]}});
  c.append({type:"user",uuid:"u3",promptId:"p",message:{content:"Third"}});
  c.append({type:"user",message:{content:[{type:"tool_result",content:"internal"}]}});
  assert.deepEqual(c.read().map(x=>x.prompt),["First","[Attachment]","Third"]);
  const old=c.read()[0];fs.writeFileSync(c.file,JSON.stringify({type:"user",uuid:"replaced",message:{content:"First"}}));
  const next=c.read();
  assert.equal(next.length,1); assert.equal(matchOutlineTurn({turns:next},old),null);
  assert.equal(a.read().length,1);
});

test("incremental scanner preserves split UTF-8, incomplete lines and rotations; bounds read size", t => {
  const f=fixture(t,"claude"), idx=new IncrementalJsonlIndex(2);
  const scan=()=>idx.scan(f.file,()=>[],(line,items)=>items.push(JSON.parse(line).value));
  const value="a".repeat(65524)+"鸿".repeat(60000), record=JSON.stringify({value});
  fs.writeFileSync(f.file,record+'\n{"value":"incomp');
  const originalRead=fs.readSync;let maxRead=0;
  try {
    fs.readSync=function(fd,buf,offset,length,pos) { maxRead=Math.max(maxRead,length);return originalRead.call(this,fd,buf,offset,length,pos); };
    assert.deepEqual(scan(),[value]);
    fs.appendFileSync(f.file,'lete"}\n{"value":"final"}');
    assert.deepEqual(scan(),[value,"incomplete","final"]);
    fs.appendFileSync(f.file,'\r\n{"value":"following"}\n');
    assert.deepEqual(scan(),[value,"incomplete","final","following"]);
  } finally {fs.readSync=originalRead;}
  assert.ok(maxRead<=65536);
  const stamp=new Date();fs.writeFileSync(f.file,'{"value":"old"}\n');fs.utimesSync(f.file,stamp,stamp);
  assert.deepEqual(scan(),["old"]);
  fs.writeFileSync(f.file,'{"value":"new"}\n');fs.utimesSync(f.file,stamp,stamp);
  assert.deepEqual(scan(),["new"]);
  fs.writeFileSync(f.file, '{"value":"longer"}\n{"value":"rewritten"}\n');
  assert.deepEqual(scan(),["longer","rewritten"]);
});

test("host publishes complete fresh public summary and validates the source again before moving", async t => {
  const f=fixture(t,"claude");f.append({type:"user",uuid:"q",message:{content:"Question"}});
  const original=Module._load;let Rail;let enabled=true;
  try {
    Module._load=function(name,...rest) {
      if(name==="vscode")return {workspace:{getConfiguration:()=>({get:(key,def)=>key==="sideChatTurnRail"?enabled:def})}};
      return original.call(this,name,...rest);
    };
    ({SideChatTurnRailProvider:Rail}=require("../../src/services/sideChatTurnRailProvider"));
  } finally {Module._load=original;}
  let native={sessionId:"fixture"};const messages=[],jumps=[];
  const r=new Rail({harnessId:"claude",registry:{loadAll:()=>({sessions:[f.session]}),detectFocusedSession:()=>native},
    bridge:{invalidateTurnCursor(){},jumpToSideChatTurn:async(_reg,turn)=>{jumps.push(turn);return {ok:true,navigatedInPlace:true};}}});
  r._view={visible:true,webview:{postMessage:m=>messages.push(m)}};
  const response=text=>f.append({type:"assistant",message:{content:[{type:"text",text}]}});
  response("z".repeat(125)+"a");r.refresh();const first=messages.at(-1).outline.turns[0];r.refresh();assert.equal(messages.length,1);
  response("z".repeat(125)+"b");r.refresh();assert.ok(messages.at(-1).outline.turns[0].response.endsWith("b"));
  f.append({type:"assistant",message:{content:[{type:"tool_use",name:"Write",input:{file_path:"/test/file"}}]}});r.refresh();
  assert.deepEqual(messages.at(-1).outline.turns[0].files,["/test/file"]);
  const click={type:"jumpToSessionTurn",harness:"claude",sessionId:"fixture",turnIndex:0,turnId:first.turnId,timestamp:first.timestamp,prompt:first.prompt,jumpReqId:5};
  fs.writeFileSync(f.file,JSON.stringify({type:"user",uuid:"new",message:{content:"New question"}})+"\n");
  await r._handleMessage(click);
  assert.equal(jumps.length,0);assert.equal(messages.at(-1).reason,"outline_changed");
  let complete;
  let cancelled=0;
  r._bridge.invalidateTurnCursor=()=>{cancelled++;};
  r._bridge.jumpToSideChatTurn=()=>new Promise(done=>{complete=done;});
  const awaiting=r._handleMessage({...click,turnId:"new",prompt:"New question"});
  f.append({type:"user",uuid:"later",message:{content:"Another turn"}});
  r.refresh();
  assert.equal(cancelled,1,"a relative jump based on the old number of prompts must stop");
  complete({ok:true,navigatedInPlace:true});
  await awaiting;
  assert.equal(messages.at(-1).status,"failed");
  enabled=false;r.refresh();assert.equal(messages.at(-1).outline,null);enabled=true;r.refresh();assert.equal(messages.at(-1).outline.turns.length,2);
  native={isHomeScreen:true};r.refresh();assert.equal(messages.at(-1).outline,null);
});

test("keyboard turn picker rechecks the selected message and uses the live turn count", async t => {
  const f=fixture(t,"claude");
  const user=(id,text)=>f.append({type:"user",uuid:id,message:{content:text}});
  user("one","Repeat"); user("two","Repeat");
  let picker;
  const window={createQuickPick() {
    picker={show(){},dispose(){},onDidAccept(fn){this.accept=fn;},onDidHide(){}};
    return picker;
  },setStatusBarMessage(){}};
  const original=Module._load;
  const pathToPicker=require.resolve("../../src/services/hudAndSearch");
  delete require.cache[pathToPicker];
  let showTurnDirectoryPalette;
  try {
    Module._load=function(name,...rest) {
      if(name==="vscode") return {window,workspace:{getConfiguration:()=>({get:(_key,def)=>def})}};
      return original.call(this,name,...rest);
    };
    ({showTurnDirectoryPalette}=require(pathToPicker));
  } finally { Module._load=original; }
  const jumps=[];
  const open=()=>showTurnDirectoryPalette({
    registry:{getLabel:()=>"Claude",loadAll:()=>({sessions:[f.session]}),detectFocusedSession:()=>({sessionId:f.session.id})},
    resolveActiveHarness:()=>"claude",
    bridge:{jumpToSideChatTurn:async(_reg,turn)=>{jumps.push(turn);}},
  });
  const a=open();picker.selectedItems=[picker.items[0]];
  user("three","New");await picker.accept();await a;
  assert.deepEqual(jumps.map(x=>[x.turnIndex,x.totalTurns]),[[1,3]]);
  const b=open();picker.selectedItems=[picker.items[1]];
  fs.writeFileSync(f.file,"");user("one","Repeat");user("replacement","Repeat");
  await picker.accept();await b;
  assert.equal(jumps.length,1,"identical replacement prompt under a new UUID invalidates the original selection");
});

test("long transcript retains historical markers, selected older prompt and full keyboard directory", t => {
  const f=fixture(t,"claude");
  const lines=Array.from({length:600},(_,i)=>JSON.stringify({type:"user",uuid:"turn-"+i,message:{content:"Prompt "+i}}));
  fs.writeFileSync(f.file,lines.join("\n")+"\n");
  const menu=extractSessionTurnOutline(f.session,{maxTurns:Infinity});
  assert.equal(menu.turns.length,600);
  const markers=extractSessionTurnOutline(f.session,{maxTurns:240,spreadHistory:true});
  assert.deepEqual([markers.turns[0].turnNumber,markers.turns.at(-1).turnNumber],[1,600]);
  const hidden=menu.turns.find(t=>!markers.turns.some(m=>m.index===t.index));
  const kept=extractSessionTurnOutline(f.session,{maxTurns:240,spreadHistory:true,preserveTurn:hidden});
  assert.equal(matchOutlineTurn(kept,hidden),hidden);
});

test("three harnesses locate unsampled, repeated turns by byte range, retain full text and reject rotated offsets", t => {
  const total = 10001;
  const wanted = 3746;
  const question = "重复问题 ".repeat(15000) + "question tail";
  const answer = "回答 ".repeat(18000) + "reply tail";
  for (const harness of ["claude", "codex", "antigravity"]) {
    const f = fixture(t, harness);
    const records = [];
    for (let i = 0; i < total; i++) {
      const prompt = i === wanted || i === wanted - 1 ? question : "Same prompt";
      const reply = i === wanted ? answer : "Other turn";
      if (harness === "codex") {
        records.push({ type:"event_msg", payload:{ type:"user_message", message:prompt, turn_id:"t" + i } },
          { type:"event_msg", payload:{ type:"agent_message", message:reply } });
      } else if (harness === "claude") {
        records.push({ type:"user", uuid:"u" + i, message:{content:prompt} },
          { type:"assistant", message:{content:[{type:"text", text:reply}, {type:"thinking",text:"private"}]} });
      } else {
        records.push({type:"USER_INPUT", step_index:i, content:prompt}, {type:"PLANNER_RESPONSE", response:reply});
      }
    }
    fs.writeFileSync(f.file,records.map(row => JSON.stringify(row)).join("\r\n") + "\r\n");
    const full = extractSessionTurnOutline(f.session, { baseHome:f.home, maxTurns:Infinity });
    assert.equal(full.totalTurns, total);
    const overview = projectTurnOutline(full);
    assert.deepEqual(overview.turns.slice(0,7).map(t => t.index),[0,1664,3328,4993,6657,8321,9985]);
    assert.deepEqual(overview.turns.slice(7), full.turns.slice(-15));
    assert.equal(matchOutlineTurn(overview, full.turns[wanted]), null);
    for (const center of [0, wanted, total - 1]) {
      const page = projectTurnOutline(full, { center });
      assert.equal(page.turns.length, 22);
      assert.ok(!JSON.stringify(page).includes("question tail"));
      const selected = matchOutlineTurn(page,full.turns[center]);
      assert.deepEqual(readTurnContent(selected), center === wanted ? { question, answer } : { question:"Same prompt", answer:"Other turn" });
    }
    assert.equal(readTurnContent({ ...full.turns[wanted] }), null, "a Webview cannot supply its own byte ranges");
    const updated = fs.readFileSync(f.file,"utf8").replaceAll("question tail", "question edit");
    fs.writeFileSync(f.file, updated);
    assert.equal(readTurnContent(full.turns[wanted]), null);
    const latest = extractSessionTurnOutline(f.session, { baseHome:f.home, maxTurns:Infinity });
    assert.equal(matchOutlineTurn(latest, full.turns[wanted]), null, "same 220-character prefix cannot reuse an old selection");
  }
});

test("a final public message larger than 512 KiB is readable even without a trailing newline", t => {
  const f = fixture(t, "claude");
  f.append({type:"user", message:{content:"Long answer"}});
  const answer = "长".repeat(200000) + " tail";
  const line = JSON.stringify({type:"assistant", message:{content:answer}});
  fs.appendFileSync(f.file, line.slice(0,-1));
  assert.equal(readTurnContent(f.read()[0]).answer, "");
  fs.appendFileSync(f.file, line.slice(-1));
  assert.equal(readTurnContent(f.read()[0]).answer, answer);
});

test("Codex transcript uses the exact WAL row and public live reply, including redaction and withdrawal", t => {
  const { f, db, sql, user } = codexFixture(t);
  const prompt = "question ".repeat(180);
  user("t1",prompt,1,"user-1");
  sql.run("t1", "a1", "agentMessage", JSON.stringify({text:"initial reply"}), 2, 2);
  user("t2",prompt,3,"user-2");
  sql.run("t2", "a2", "agentMessage", JSON.stringify({text:"password=private-value"}), 4, 4);
  const rows = f.read();
  assert.deepEqual(readTurnContent(rows[0]), {question:prompt.trim(),answer:"initial reply"});
  assert.deepEqual(readTurnContent(rows[1]), {question:prompt.trim(),answer:"password=[redacted]"});
  f.append({type:"event_msg",payload:{type:"user_message",turn_id:"t2",message:prompt}});
  f.append({type:"event_msg",timestamp:"2026-12-12T00:00:00Z",payload:{type:"agent_message",message:"Newer reply"}});
  f.append({type:"event_msg",payload:{type:"agent_message",message:"hidden",channel:"analysis"}});
  assert.equal(readTurnContent(f.read()[1]).answer,"Newer reply");
  db.exec("DELETE FROM thread_items WHERE item_id='user-2'");
  user("t3","Replacement",3,"user-3");
  assert.equal(readTurnContent(rows[1]),null);
});

// 同一目录兼容无可用文件 ID、粗粒度时间戳的 Windows 卷。用隔离文件冻结 stat 数值，保证每次都能复现。
test("coarse Windows file identity refreshes three native outlines immediately and bounds large-file probes", t => {
  const { noteNativeFileChange } = require("../../src/core/fileChangeCache");
  const fixtures = ["codex", "claude", "antigravity"].map(h => fixture(t, h));
  function line(harness, word) {
    if (harness === "codex") return { type: "event_msg", payload: { type: "user_message", message: word } };
    if (harness === "claude") return { type: "user", uuid: "one", message: { content: word } };
    return { type: "USER_INPUT", source: "USER", step_index: 1, content: word };
  }
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    for (const method of ["statSync", "fstatSync"]) {
      const original = fs[method];
      t.mock.method(fs, method, function (...args) {
        const st = original.apply(this, args);
        if (args[1]?.bigint) {
          st.ino = 0n; st.dev = 0n;
          st.ctimeNs = st.mtimeNs = st.birthtimeNs = 100n;
        }
        return st;
      });
    }
    for (const f of fixtures) {
      const write = word => fs.writeFileSync(f.file, JSON.stringify(line(f.session.harness, word)) + "\n");
      write("first");
      assert.equal(f.read()[0].prompt, "first");
      write("other");
      assert.equal(f.read()[0].prompt, "other");
      f.append(line(f.session.harness, "appended"));
      assert.deepEqual(f.read().map(v => v.prompt), ["other", "appended"]);
    }
    const large = fixtures[1];
    const header = JSON.stringify({ type: "ignored", text: "X".repeat(1000) }) + "\n";
    const padding = JSON.stringify({ type: "ignored", text: "Y".repeat(16000) }) + "\n";
    const writeLarge = word => fs.writeFileSync(large.file, header + JSON.stringify(line("claude", word)) + "\n" + padding);
    writeLarge("first");
    assert.equal(large.read()[0].prompt, "first");
    let readBytes = 0;
    const read = fs.readSync;
    t.mock.method(fs, "readSync", function (...args) {
      const bytes = read.apply(this, args); readBytes += bytes; return bytes;
    });
    assert.equal(large.read()[0].prompt, "first");
    assert.ok(readBytes > 0 && readBytes <= 768, "hot outer-cache content probe has a fixed byte budget");
    writeLarge("other"); // first/middle/tail all identical; the directory change notification must invalidate both layers.
    noteNativeFileChange(large.file);
    assert.equal(large.read()[0].prompt, "other");
    writeLarge("again");
    noteNativeFileChange(); // Windows also permits an event without a filename.
    assert.equal(large.read()[0].prompt, "again");
  } finally { Object.defineProperty(process, "platform", platform); }
});
