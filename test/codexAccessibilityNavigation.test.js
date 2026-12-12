"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { navigate } = require("../src/core/codexAccessibilityNavigation.jxa");
const req = { turnIndex: 82, totalTurns: 105, prompt: "Target user message", promptIsUnique: true };

function fixture({ mounted = false, visible = false, markerCount = 105, renderTarget = true } = {}) {
  const area = { role: "AXWebArea", children: [] };
  const target = { role: "AXGroup", text: req.prompt, visible };
  const log = [];
  let focused = true;
  for (let i = 1; i <= markerCount; i++) area.children.push({ role: "AXButton", position: i });
  if (mounted) area.children.push(target);
  const ax = {
    focusedArea: () => focused ? area : null,
    same: (a,b) => a === b, role: el => el.role, children: el => el.children || [],
    markerPosition: el => el.position || 0, isBubble: el => el.role === "AXGroup",
    promptText: el => el.text, visible: el => el.visible,
    perform(el, action) {
      log.push({ el, action });
      if (action === "AXPress" && el.position === 83 && renderTarget) area.children.push(target);
      target.visible = true;
      return true;
    }, wait() {},
  };
  return { ax, log, area, target, blur: () => { focused = false; } };
}

test("a native directory press materializes the 83rd of 105 turns and verifies its user prompt", () => {
  const { ax, log } = fixture();
  assert.deepEqual(navigate(req, ax), {ok:true,dispatched:true,reason:"ax_verified",keyboardSafe:true,sessionVerified:false});
  assert.deepEqual(log.map(c => [c.action,c.el.position]), [["AXPress",83]]);
});

test("scrolls only an owned unique bubble and requires a viewport match after dispatch", () => {
  const f = fixture({ mounted:true, markerCount:0 });
  assert.equal(navigate(req, f.ax).ok, true);
  assert.deepEqual(f.log.map(c => c.action), ["AXScrollToVisible"]);
  const stale = fixture({ renderTarget:false });
  assert.deepEqual(navigate(req, stale.ax), {ok:false,dispatched:true,reason:"ax_unverified_viewport",keyboardSafe:true,sessionVerified:false});
});

test("stale focus, missing directory markers, duplicate prompts, foreign nested webviews and short prefixes cannot dispatch", () => {
  const f = fixture({ markerCount: 101 });
  f.area.children.push({ role:"AXWebArea", children:[f.target] });
  assert.equal(navigate(req, f.ax).dispatched, false);
  f.area.children.push(f.target, {...f.target});
  assert.equal(navigate(req, f.ax).dispatched, false);
  assert.equal(navigate({...req,promptIsUnique:false}, f.ax).dispatched, false);
  const g = fixture({ mounted:true, markerCount:0 });
  assert.equal(navigate({...req,prompt:"Target…"},g.ax).dispatched, false);
  g.blur();
  assert.equal(navigate(req,g.ax).keyboardSafe, false);
  assert.equal(g.log.length,0);
});

test("a unique 220-character Hub preview can locate its full AX text", () => {
  const f = fixture({ mounted:true, markerCount:0 });
  const prefix = "a".repeat(219);
  f.target.text = prefix + " continued";
  assert.equal(navigate({...req,prompt:prefix+"…"}, f.ax).ok, true);
});

test("unknown native focus requires a matching route or two distinct target-owned prompt bubbles", () => {
  const f = fixture();
  const first = "First distinctive prompt that occurs only in the requested thread";
  const second = "Second independent prompt that assures the thread identity";
  const request = {...req, requireSessionMatch:true, sessionEvidence:[first,second]};
  f.area.children.push({role:"AXGroup",text:first}, {role:"AXGroup",text:first});
  assert.deepEqual(navigate(request, f.ax), {ok:false,reason:"ax_session_unverified",dispatched:false,keyboardSafe:false,sessionVerified:false});
  assert.equal(f.log.length, 0);
  f.area.children.push({role:"AXGroup",text:second});
  assert.equal(navigate(request, f.ax).sessionVerified, true);
  const exact = fixture();
  exact.ax.routeSession = () => "native-id";
  assert.equal(navigate({...req,requireSessionMatch:true,sessionId:"native-id"},exact.ax).ok, true);
});

test("a virtualized transcript without a native rail loads successive pages and stops if the window changes", () => {
  const refs = Array.from({length:105}, (_,index) => ({index,prompt:"Synthetic user request at index " + index}));
  const request = {...req,prompt:refs[82].prompt,referenceTurns:refs};
  function paginated(changeFocus) {
    const f = fixture({markerCount:0});
    const visited = [];
    function page(start) {
      f.area.children = refs.slice(start,start+10).map(t => ({role:"AXGroup",index:t.index,text:t.prompt,visible:t.index<start+3}));
    }
    page(0);
    f.ax.pageEdge = () => null;
    f.ax.perform = (el, action) => {
      assert.equal(action,"AXScrollToVisible");
      visited.push(el.index);
      page(el.index);
      if (changeFocus) f.blur();
      return true;
    };
    return {res:navigate(request,f.ax),visited};
  }
  const complete = paginated(false);
  assert.equal(complete.res.ok,true);
  assert.ok(complete.visited.length>3);
  assert.equal(complete.visited.at(-1),81);
  const changed = paginated(true);
  assert.equal(changed.res.reason,"ax_focus_changed");
  assert.deepEqual(changed.visited,[9]);
});

test("a stationary page is not repeatedly acted on", () => {
  const f=fixture({markerCount:0});
  f.area.children.push({role:"AXGroup",text:"known prompt",visible:false});
  f.ax.pageEdge=()=>null;
  const res=navigate({...req,referenceTurns:[{index:0,prompt:"known prompt"}]},f.ax);
  assert.equal(res.reason,"ax_page_stalled");
  assert.equal(f.log.length,1);
});

test("paging stops at its time budget and a focus probe never dispatches", () => {
  const f=fixture({markerCount:0});
  f.area.children.push({role:"AXGroup",text:"Known prompt at index 0",visible:false});
  const request = {...req,referenceTurns:[{index:0,prompt:"Known prompt at index 0"}]};
  assert.equal(navigate({...request,probeOnly:true}, f.ax).renderedReferenceCount,1);
  assert.equal(f.log.length,0);
  f.ax.pageEdge=()=>null;
  const clock=Date.now;
  let now=0;
  try {
    Date.now=()=>{ now+=13000; return now; };
    const res=navigate(request,f.ax);
    assert.equal(res.reason,"ax_page_limit");
    assert.equal(f.log.length,0);
  } finally { Date.now=clock; }
});

test("virtual pages allow a delayed render without scrolling the same edge twice", () => {
  const f = fixture({ markerCount: 0 });
  const anchor = { role: "AXGroup", text: "First rendered prompt", visible: false };
  f.area.children.push(anchor);
  f.ax.pageEdge = () => null;
  let polls = 0;
  f.ax.wait = () => {
    if (++polls === 3) f.area.children = [{ ...f.target, visible: true }];
  };
  const result = navigate({ ...req, referenceTurns: [{index:0, prompt:anchor.text}] }, f.ax);
  assert.equal(result.ok, true);
  assert.equal(f.log.length, 1);
});

test("a numbered native directory can reveal a repeated prompt without claiming a text match", () => {
  const f = fixture();
  f.area.children.push({...f.target, visible:true});
  const result = navigate({ ...req, promptIsUnique:false }, f.ax);
  assert.deepEqual(f.log.map(c => [c.action,c.el.position]), [["AXPress",83]]);
  assert.equal(result.ok, false);
  assert.equal(result.dispatched, true);
  assert.equal(result.reason, "ax_unverified_viewport");
});

// 执行与 osascript 相同的 macAccessibility 函数，所有属性只来自构造的树。
function macFixture() {
  const { macAccessibility } = require("../src/core/codexAccessibilityNavigation.jxa");
  const host = {};
  const $ = Object.assign(value => value, {
    AXIsProcessTrusted: () => true,
    NSMutableData: { dataWithLength: () => { const bytes = {}; return { bytes, mutableBytes:bytes }; } },
    NSValue: { valueWithBytesObjCType: bytes => ({ pointValue:bytes, sizeValue:bytes }) },
    AXValueGetValue: (value, type, out) => Object.assign(out, value),
    NSWorkspace: { sharedWorkspace: { frontmostApplication: { bundleIdentifier:"com.microsoft.VSCode", processIdentifier:42 } } },
    AXUIElementCreateApplication: () => host,
    AXUIElementCopyAttributeValue: (el, key, ref) => {
      if (!(key in el)) return 1;
      ref[0] = el[key];
      return 0;
    },
  });
  const ax = require("node:vm").runInNewContext("(" + macAccessibility.toString() + ")()", {
    $, Ref: () => [], ObjC: { import() {}, bindFunction() {}, unwrap: v => v },
  });
  return {ax,host};
}

test("localized Codex markers require the matching navigation landmark", () => {
  const {ax} = macFixture();
  for (const [heading, regular, bookmarked] of [
    ["User messages","Jump to user message 22","Jump to user message 22, bookmarked turn"],
    ["用户消息","跳转到用户消息 22","跳转到用户消息 22，已收藏此轮对话"],
    ["用戶訊息","跳至用戶訊息 22","跳至已加入書籤的第 22 則用戶訊息"],
    ["使用者訊息","跳至使用者訊息 22","跳至使用者訊息 22，已加入書籤的對話輪次"],
  ]) {
    const parent = { AXSubrole:"AXLandmarkNavigation", AXTitle:heading };
    assert.equal(ax.markerPosition({ AXDescription:regular, AXParent:parent }), 22);
    assert.equal(ax.markerPosition({ AXTitle:bookmarked, AXParent:parent }), 22);
    parent.AXTitle = "Other";
    assert.equal(ax.markerPosition({ AXDescription:regular, AXParent:parent }), 0);
  }
});

test("an editor inner frame is owned only by the matching Codex outer webview", () => {
  const {ax,host} = macFixture();
  const outer = { AXRole:"AXWebArea" };
  const inner = { AXRole:"AXWebArea", AXURL:{absoluteString:"vscode-webview://origin/fake.html?id=fixture-42"}, AXParent:outer };
  host.AXFocusedUIElement = { AXParent:inner };
  const request = { editorPid:42, sessionId:"thread" };
  for (const url of [
    "vscode-webview://origin/index.html?id=fixture-42&extensionId=other",
    "vscode-webview://other/index.html?id=fixture-42&extensionId=openai.chatgpt",
    "vscode-webview://origin/index.html?id=fixture-43&extensionId=openai.chatgpt",
  ]) {
    outer.AXURL = { absoluteString:url };
    assert.equal(ax.focusedArea(request), null);
  }
  outer.AXURL = { absoluteString:"vscode-webview://origin/index.html?id=fixture-42&extensionId=openai.chatgpt" };
  assert.equal(ax.focusedArea(request), inner);
});

test("a slow editor focus and smooth scroll may settle after the first accessibility read", () => {
  const f = fixture({ markerCount:0 });
  let waits = 0;
  f.ax.focusedArea = () => waits < 2 ? null : f.area;
  f.ax.wait = () => {
    if (++waits === 7) f.area.children = [{ ...f.target, visible:true }];
  };
  const result = navigate({ ...req, probeOnly:true }, f.ax);
  assert.equal(result.targetVisible, true);
  assert.equal(f.log.length, 0);
});

test("a clipped sliver of the prompt does not confirm the selected turn", () => {
  const {ax} = macFixture();
  const rect = (y, height) => ({ AXPosition: { x:0, y }, AXSize: { width:300, height } });
  const area = { AXRole:"AXWebArea", ...rect(0, 800) };
  const pane = { AXDOMClassList:{count:1,objectAtIndex:()=>"thread-scroll-container"}, ...rect(80, 500), AXParent:area };
  const visible = (y, height) => ax.visible({ AXParent:pane, ...rect(y, height) }, area);
  assert.equal(visible(579, 45), false);
  assert.equal(visible(37, 45), false);
  assert.equal(visible(100, 45), true);
  assert.equal(visible(80, 1200), true);
});
