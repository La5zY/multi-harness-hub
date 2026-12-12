// 验证合并历史的分页顺序、来源及附件边界
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { showMergedSessionHistory, readMergedPage } = require("../../src/services/mergedSessionHistory");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return (id, rows) => {
    const filePath = path.join(root, id + ".jsonl");
    fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\r\n") + "\n");
    return { id, filePath, end: fs.statSync(filePath).size };
  };
}
function row(second, type, payload) {
  return { timestamp: new Date(second * 1000).toISOString(), type, payload };
}
function message(second, role, text) {
  return row(second, "response_item", { type: "message", role, content: [{ type: "input_text", text }] });
}
test("pages retain public text, tools and attachment references with original source order", async (t) => {
  const write = fixture(t);
  const long = "🧩<img onerror=alert(1)>".repeat(1700);
  const sources = [
    write("a", [
      message(1,"system","hidden0"),message(1,"developer","hidden1"),
      row(1,"response_item",{type:"reasoning",content:"hidden2"}),
      row(1,"event_msg",{type:"agent_reasoning",text:"hidden3"}),
      message(2,"user","Hello"),row(2,"event_msg",{type:"user_message",message:"Hello",local_images:["x.png"]}),
      row(3,"response_item",{type:"function_call",name:"cmd",call_id:"123",arguments:'{"password":"hidden4","ok":true}'}),
      row(4,"response_item",{type:"function_call_output",call_id:"123",output:"Authorization: Bearer hidden5"}),
      message(6,"assistant",long),row(6,"event_msg",{type:"agent_message",message:long})
    ]),
    write("b", [message(5,"user","Second source")]),
  ];
  let cursors, entries=[];
  for (let pageIndex = 0; ; pageIndex++) {
    assert.ok(pageIndex < 20, "pagination must terminate");
    const page = await readMergedPage(sources,cursors,1);
    entries.push(...page.items);
    if (!page.hasNext) break;
    cursors = page.after;
  }
  assert.deepEqual(entries.slice(0,5).map((e)=>[e.source,e.label]), [
    ["a","User"],["a","Native attachments"],["a","Tool call · cmd · 123"],["a","Tool result · 123"],["b","User"]
  ]);
  assert.equal(entries[1].body,"x.png");
  assert.equal(entries.slice(5).map((e)=>e.body).join(""),long);
  assert.doesNotMatch(JSON.stringify(entries), /hidden\d/);
});
test("Codex text blocks and string fragments share a mirror without losing attached files", async t => {
  const write = fixture(t);
  const source = write("mixed", [
    row(0, "response_item", { type: "message", role: "user", content: ["<environment_context>internal"] }),
    row(1, "response_item", { type: "message", role: "user",
      content: ["Line one", { type: "input_file", filename: "report.pdf" }, { type: "text", text: "Line two" }] }),
    row(1, "event_msg", { type: "user_message", message: "Line one\nLine two", attachments: ["report.pdf", "second.pdf"] }),
  ]);
  const { items } = await readMergedPage([source]);
  assert.deepEqual(items.map(item => item.body), ["Line one\n[Native attachment] report.pdf\nLine two", "second.pdf"]);
});
test("webview verifies native owner, ignores forged continuation and static HTML contains no transcript", async (t) => {
  const write = fixture(t);
  const rows = Array.from({length:43},(_,i)=>message(i,"user","<script>ROW"+i+"</script>"));
  const source = write("ok",[row(0,"session_meta",{id:"ok"}),...rows]);
  const wrong = write("wrong",[row(0,"session_meta",{id:"other"}),message(1,"user","private-other-session")]);
  const received=[],calls=[];
  let handle, options;
  const panel={ onDidDispose(){},webview:{onDidReceiveMessage(fn){handle=fn;},postMessage:async(data)=>received.push(data)} };
  const vscode={ViewColumn:{Active:1},window:{createWebviewPanel(_id,_title,_col,opts){options=opts;return panel;}}};
  showMergedSessionHistory(vscode,{title:"Title<script>",sources:[source,wrong],targetId:"ok",onContinue:async(id)=>calls.push(id)});
  await handle({action:"ready"});
  assert.deepEqual(options.localResourceRoots,[]);
  assert.doesNotMatch(panel.webview.html,/Title<script>|ROW0|private-other-session|\.innerHTML/);
  assert.match(panel.webview.html,/default-src 'none'/);
  assert.equal(received[1].hasNext,true);
  const first=received[1].items;
  await handle({action:"next"});assert.equal(received.at(-1).hasNext,false);
  assert.match(JSON.stringify(received.at(-1)), /ROW42/);
  assert.doesNotMatch(JSON.stringify(received),/private-other-session/);
  assert.match(JSON.stringify(first),/unavailable/);
  await handle({action:"prev"});assert.deepEqual(received.at(-1).items,first);
  await handle({action:"continue",id:"wrong"});await handle({action:"continue",id:"ok"});
  assert.deepEqual(calls,["ok"]);
});
test("embedded images load by verified page token, refresh includes newly appended records", async (t) => {
  const write = fixture(t);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9VDPtmIAAAAASUVORK5CYII=";
  const image = row(1,"response_item",{type:"message",role:"user",content:[
    {type:"input_image",phase:"analysis",image_url:"data:image/png;base64,AAAA"},
    {type:"input_text",text:"picture"}, {type:"input_image",image_url:"data:image/png;base64,"+png},
    {type:"input_image",image_url:"https://example.invalid/not-requested"},
    {type:"input_image",image_url:"data:image/png;base64,"+Buffer.from("<svg/>").toString("base64")}
  ]});
  const source=write("img",[row(0,"session_meta",{id:"img"}),image]);
  const sent=[]; let handle;
  const panel={ onDidDispose(){},webview:{onDidReceiveMessage(fn){handle=fn;},postMessage:async(data)=>sent.push(data)} };
  showMergedSessionHistory({ViewColumn:{Active:1},window:{createWebviewPanel:()=>panel}},{title:"Pictures",sources:[source]});
  await handle({action:"ready"});
  const tokens=sent.at(-1).items[0].images;
  assert.equal(tokens.length,2);
  assert.doesNotMatch(JSON.stringify(sent),new RegExp(png));
  assert.match(panel.webview.html,/img-src data:/);
  await handle({action:"image",token:"/etc/passwd"});
  assert.equal(sent.length,2);
  await handle({action:"image",token:tokens[0]});
  assert.equal(sent.at(-1).url,"data:image/png;base64,"+png);
  await handle({action:"image",token:tokens[1]});
  assert.match(sent.at(-1).error,/Preview unavailable/);
  fs.appendFileSync(source.filePath,JSON.stringify(message(2,"assistant","New reply after opening"))+"\n");
  await handle({action:"refresh"});
  assert.match(JSON.stringify(sent.at(-1)),/New reply after opening/);
  const count=sent.length;
  await handle({action:"image",token:tokens[0]});
  assert.equal(sent.length,count);
});
test("oversized or non-raster image payloads never reach webview preview", () => {
  const { inspectImage }=require("../../src/services/mergedHistoryImages");
  assert.match(inspectImage("A".repeat(12*1024*1024)).error,/8 MiB/);
  assert.match(inspectImage("data:image/svg+xml;base64,PHN2Zy8+").error,/Preview unavailable/);
  const png=Buffer.from("89504e470d0a1a0a0000000d494844520001000000010000","hex");
  assert.match(inspectImage(png.toString("base64")).error,/megapixel/);
});
test("image-only messages keep public attachments after internal blocks are removed", async t => {
  const image = { type: "output_image", image_url: "data:image/png;base64,AAAA" };
  const source = fixture(t)("images", [
    row(1, "event_msg", { type: "user_message", images: [image.image_url] }),
    row(2, "response_item", { type: "message", role: "assistant", content: [{ ...image, phase: "summary" }, image] }),
  ]);
  const { items } = await readMergedPage([source]);
  assert.deepEqual(items.map(i => [i.label, i.media.count]), [["User", 1], ["Assistant", 1]]);
  assert.doesNotMatch(JSON.stringify(items), /AAAA/);
});
test("readable source preflight excludes corrupt, foreign and hidden-only records", async (t) => {
  const {isReadablePublicHistory}=require("../../src/services/mergedSessionHistory");
  const write=fixture(t);
  const meta=id=>row(0,"session_meta",{id});
  assert.equal(await isReadablePublicHistory(write("bad",[meta("other"),message(1,"user","wrong owner")])),false);
  assert.equal(await isReadablePublicHistory(write("hidden",[meta("hidden"),message(1,"developer","hidden")])),false);
  assert.equal(await isReadablePublicHistory(write("ok",[meta("ok"),message(1,"assistant","ok")])),true);
});
test("native thread attachments appear only for their owner and expose reference metadata", async (t) => {
  let DatabaseSync;
  try { ({DatabaseSync}=require("node:sqlite")); } catch { t.skip("requires node:sqlite"); return; }
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"hub-history-db-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sessions=path.join(root,"sessions");
  fs.mkdirSync(sessions);
  const filePath=path.join(sessions,"owner.jsonl");
  fs.writeFileSync(filePath,JSON.stringify(row(0,"session_meta",{id:"owner"}))+"\n");
  const db = new DatabaseSync(path.join(root,"state_5.sqlite"));
  try {
    db.exec("CREATE TABLE thread_attachments (id TEXT, thread_id TEXT, attachment_type TEXT, created_at INTEGER, payload TEXT)");
    const put=db.prepare("INSERT INTO thread_attachments VALUES (?,?,?,?,?)");
    put.run("ref1","owner","file",1,JSON.stringify({filename:"draw.pdf",secret:"private-payload"}));
    put.run("ref2","foreign","file",2,JSON.stringify({filename:"foreign-file.pdf"}));
  } finally { db.close(); }
  const sent=[]; let handle;
  const panel={onDidDispose(){},webview:{onDidReceiveMessage(fn){handle=fn;},postMessage:async(data)=>sent.push(data)}};
  showMergedSessionHistory({ViewColumn:{Active:1},window:{createWebviewPanel:()=>panel}},{sources:[{id:"owner",filePath}]});
  await handle({action:"ready"});
  assert.deepEqual(sent.at(-1).items.map(x=>[x.source,x.label,x.body]),[["owner","Native attachment · file","draw.pdf"]]);
  assert.doesNotMatch(JSON.stringify(sent),/private-payload|foreign-file/);
});

test("refresh during pagination takes one fresh snapshot and is cancelled on disposal", async t => {
  const write = fixture(t);
  for (const close of [false, true]) {
    const id = close ? "closed" : "open";
    const source = write(id, [row(0, "session_meta", { id }),
      ...Array.from({ length: 43 }, (_, i) => message(i + 1, "user", "Row " + i))]);
    const extra = write(id + "-extra", [row(0, "session_meta", { id: id + "-extra" })]);
    const pages = [];
    let receive, dispose, release;
    const gate = new Promise(resolve => { release = resolve; });
    const panel = {
      onDidDispose(fn) { dispose = fn; },
      webview: {
        onDidReceiveMessage(fn) { receive = fn; },
        async postMessage(data) {
          if (data.type === "page") pages.push(data);
          if (data.page === 2) await gate;
        },
      },
    };
    const host = { ViewColumn: { Active: 1 }, window: { createWebviewPanel: () => panel } };
    showMergedSessionHistory(host, { sources: [source, extra] });
    await receive({ action: "ready" });
    const openingNext = receive({ action: "next" });
    await receive({ action: "refresh" });
    await receive({ action: "refresh" });
    fs.appendFileSync(extra.filePath, JSON.stringify(message(0, "assistant", "Added after snapshot")) + "\n");
    if (close) dispose();
    release();
    await openingNext;
    assert.deepEqual(pages.map(p => p.page), close ? [1] : [1, 2, 1]);
    if (!close) assert.match(JSON.stringify(pages.at(-1).items), /Added after snapshot/);
  }
});
