// This file runs in macOS's system JavaScript for Automation interpreter.
// Tests exercise the same selection and verification logic with a synthetic accessibility tree.
function normalizeText(value) { return String(value || "").replace(/\s+/g, " ").trim(); }

function navigate(request, ax) {
  let dispatched = false, sessionVerified = false;
  const result = (ok, reason, keyboardSafe) => ({ ok, reason, dispatched, keyboardSafe, sessionVerified });
  if (ax.trusted && !ax.trusted()) return result(false, "accessibility_permission", false);
  // Electron can acknowledge the focus command before the guest frame has focus.
  let area = ax.focusedArea(request);
  for (let attempt = 0; !area && attempt < 4 && ax.wait; attempt++) {
    ax.wait();
    area = ax.focusedArea(request);
  }
  if (!area) return result(false, "ax_focus_unavailable", false);
  const stillFocused = () => ax.same(area, ax.focusedArea(request));
  const fail = reason => result(false, reason, (!request.requireSessionMatch || sessionVerified) && stillFocused());
  function matches(text, expected) {
    if (text === expected) return true;
    return expected.length >= 210 && expected.endsWith("…") && text.startsWith(expected.slice(0,-1).trimEnd());
  }
  const expected = normalizeText(request.prompt);
  const evidence = [...new Set((request.sessionEvidence || []).map(normalizeText).filter(s => s.length >= 12))];
  const reference = (request.referenceTurns || []).filter(t => Number.isInteger(t.index) && t.index >= 0 &&
    t.index < request.totalTurns && typeof t.prompt === "string").map(t => ({ index:t.index, prompt:normalizeText(t.prompt) }));
  function snapshot() {
    const indices = [], indexedBubbles = [], queue = [area], candidates = [], markers = new Map(), matchedEvidence = new Set();
    for (let i = 0; i < queue.length; i++) {
      if (queue.length > 5000) return null;
      const el = queue[i], role = ax.role(el);
      if (role === "AXWebArea" && i > 0) continue;
      if (ax.isBubble(el)) {
        const text = normalizeText(ax.promptText(el));
        if (matches(text, expected)) candidates.push(el);
        const known = reference.filter(turn => matches(text, turn.prompt));
        if (known.length === 1) {
          indices.push(known[0].index);
          indexedBubbles.push({ index:known[0].index, el });
        }
        // A single bubble must never count twice, even if it matches two nested prefixes.
        const owned = evidence.filter(value => matches(text, value));
        if (owned.length === 1) matchedEvidence.add(owned[0]);
      } else if (role === "AXButton") {
        const n = ax.markerPosition(el);
        if (n) markers.set(n, markers.has(n) ? null : el);
      }
      queue.push(...ax.children(el));
    }
    return { candidates, markers, matchedEvidence, indices, indexedBubbles };
  }
  let before = snapshot();
  if (!before) return fail("ax_ambiguous_target");
  // The last key can finish before Codex's 350 ms smooth-scroll correction.
  // Probe without acting and allow the target to be mounted asynchronously.
  if (request.probeOnly && request.promptIsUnique && expected) {
    const deadline = Date.now() + 800;
    for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt++) {
      if (before.candidates.length === 1 && ax.visible(before.candidates[0], area)) break;
      ax.wait();
      if (!stillFocused()) return result(false, "ax_focus_changed", false);
      before = snapshot();
      if (!before) return fail("ax_ambiguous_target");
    }
  }
  sessionVerified = (!!request.sessionId && ax.routeSession?.(area) === request.sessionId) || before.matchedEvidence.size >= 2;
  if (request.probeOnly) return { ...result(false, "ax_probe", stillFocused() && (!request.requireSessionMatch || sessionVerified)),
    targetVisible: Boolean(request.promptIsUnique && expected && before.candidates.length === 1 &&
      stillFocused() && (!request.requireSessionMatch || sessionVerified) && ax.visible(before.candidates[0], area)),
    matchedEvidenceCount:before.matchedEvidence.size, renderedReferenceCount:before.indices.length, nativeMarkerCount:before.markers.size };
  if (request.requireSessionMatch && !sessionVerified) return result(false, "ax_session_unverified", false);
  const n = request.totalTurns;
  if (!expected || !Number.isInteger(request.turnIndex) || request.turnIndex < 0 ||
      !Number.isInteger(n) || request.turnIndex >= n) return fail("ax_ambiguous_target");
  // 重复提问只能按经过完整校验的原生目录编号定位，不能用当前已挂载的同文气泡确认。
  const completeDirectory = before.markers.size === n && [...before.markers.values()].every(Boolean) &&
    [...before.markers.keys()].every(i => Number.isInteger(i) && i >= 1 && i <= n);
  if (request.promptIsUnique ? before.candidates.length > 1 : !completeDirectory) return fail("ax_ambiguous_target");
  let target = request.promptIsUnique && before.candidates[0], action = "AXScrollToVisible";
  if (target && ax.visible(target, area) && stillFocused()) return result(true, "ax_verified", true);
  if (!target) {
    if (completeDirectory) {
      target = before.markers.get(request.turnIndex + 1);
      action = "AXPress";
    } else {
      const deadline = Date.now() + 12000;
      const seenPages = new Set();
      let waiting = 0;
      while (!target) {
        if (!stillFocused()) return result(false, "ax_focus_changed", false);
        if (Date.now() >= deadline || seenPages.size >= 128) return fail("ax_page_limit");
        const ids = before.indices;
        if (!ax.pageEdge || (!ids.length && !dispatched)) return fail("ax_target_unavailable");
        const low = Math.min(...ids), high = Math.max(...ids);
        const direction = request.turnIndex < low ? -1 : request.turnIndex > high ? 1 : 0;
        // Pages can keep their old rows or be empty while the next batch renders.
        // Wait for a new observation without sending the same action a second time.
        const furthest = before.indexedBubbles.find(item => item.index === (direction > 0 ? high : low));
        const edge = !ids.length || !direction ? null : furthest && !ax.visible(furthest.el, area)
          ? { el:furthest.el, position:"prompt-" + furthest.index } : ax.pageEdge(area, direction);
        const signature = edge && low + ":" + high + ":" + edge.position;
        if (!edge || seenPages.has(signature)) {
          if (!dispatched || ++waiting >= 8) {
            if (!ids.length || !direction) return fail("ax_target_unavailable");
            return fail(edge ? "ax_page_stalled" : "ax_page_boundary");
          }
        } else {
          if (request.requireSessionMatch && !(ax.routeSession?.(area) === request.sessionId && request.sessionId) &&
              before.matchedEvidence.size < 2) return result(false, "ax_session_unverified", false);
          if (!stillFocused()) return result(false, "ax_focus_changed", false);
          if (!ax.perform(edge.el, "AXScrollToVisible")) return fail("ax_action_unavailable");
          dispatched = true;
          seenPages.add(signature);
          waiting = 0;
        }
        ax.wait();
        if (!stillFocused()) return result(false, "ax_focus_changed", false);
        before = snapshot();
        if (!before || before.candidates.length > 1) return fail("ax_ambiguous_target");
        target = before.candidates[0];
      }
      if (ax.visible(target, area) && stillFocused()) return result(true, "ax_verified", true);
    }
  }
  if (!stillFocused()) return result(false, "ax_focus_changed", false);
  if (request.requireSessionMatch && !(ax.routeSession?.(area) === request.sessionId && request.sessionId) &&
      before.matchedEvidence.size < 2) return result(false, "ax_session_unverified", false);
  if (!ax.perform(target, action)) return fail("ax_action_unavailable");
  dispatched = true;
  if (!request.promptIsUnique) return result(false, "ax_unverified_viewport", false);
  for (let attempt = 0; attempt < 9; attempt++) {
    if (!stillFocused()) return result(false, "ax_focus_changed", false);
    const after = snapshot();
    if (after?.candidates.length === 1 && ax.visible(after.candidates[0], area)) return result(true, "ax_verified", true);
    if (attempt < 8) ax.wait();
  }
  return fail("ax_unverified_viewport");
}

function macAccessibility() {
  ObjC.import("AppKit");
  ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
  ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
  ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id*"]]);
  ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
  ObjC.bindFunction("AXValueGetValue", ["bool", ["id", "int", "void *"]]);
  function attr(el, name) {
    if (!el) return null;
    const value = Ref();
    return $.AXUIElementCopyAttributeValue(el, $(name), value) === 0 ? value[0] : null;
  }
  const string = (el, name) => { const value = attr(el, name); return value ? String(ObjC.unwrap(value)) : ""; };
  function list(el, name) {
    const values = attr(el, name), items = [];
    if (values) for (let i = 0; i < values.count; i++) items.push(values.objectAtIndex(i));
    return items;
  }
  const classes = el => list(el, "AXDOMClassList").map(v => ObjC.unwrap(v));
  const role = el => string(el, "AXRole");
  const children = el => list(el, "AXChildren");
  function pageUrl(el) {
    const url = attr(el,"AXURL");
    return url ? String(ObjC.unwrap(url.absoluteString)) : "";
  }
  const routeSession = el => pageUrl(el).match(/\/local\/([\w-]+)(?:[/?#]|$)/)?.[1] || "";
  function focusedArea(request) {
    if (!$.AXIsProcessTrusted()) return null;
    const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!app || !["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.google.antigravity", "com.todesktop.230313mzl4w4u92"].includes(ObjC.unwrap(app.bundleIdentifier))) return null;
    if (request.editorPid && app.processIdentifier !== request.editorPid) return null;
    let el = attr($.AXUIElementCreateApplication(app.processIdentifier), "AXFocusedUIElement");
    let innerFrame = null;
    for (let i = 0; el && i < 64; i++, el = attr(el, "AXParent")) {
      if (role(el) !== "AXWebArea") continue;
      const address = pageUrl(el);
      // The official editor serves its renderer from the installed openai.chatgpt extension resources.
      let decoded;
      try { decoded = decodeURIComponent(address); } catch { return null; }
      // VS Code can expose the focused transcript as fake.html inside a host index.html.
      // Require the immediately enclosing webview to own the same origin and editor frame ID.
      const frame = /^(vscode-webview:\/\/[^/?#]+)\/(fake|index)\.html\?([^#]+)$/i.exec(address);
      const id = frame && /(?:^|&)id=([\w-]+)(?:&|$)/.exec(frame[3])?.[1];
      if (innerFrame) {
        if (!frame || frame[2] !== "index" || frame[1] !== innerFrame.origin || id !== innerFrame.id ||
            !/(?:^|&)extensionId=openai\.chatgpt(?:&|$)/i.test(frame[3])) return null;
        return innerFrame.el;
      }
      if (frame && frame[2] === "fake" && id) {
        innerFrame = { el, origin:frame[1], id };
        continue;
      }
      const vendorResource = /^https:\/\/[^/]*\.vscode-cdn\.net\//i.test(address) &&
        /\/openai\.chatgpt-[^/]+\/webview(?:\/|$)/i.test(decoded);
      const vendorFrame = /^vscode-webview:\/\//i.test(address) &&
        /(?:[?&=\/])openai\.chatgpt(?:[-/.?&#]|$)/i.test(decoded);
      if (!vendorResource && !vendorFrame) return null;
      const route = address.match(/\/local\/([\w-]+)(?:[/?#]|$)/);
      if (route && route[1] !== request.sessionId) return null;
      return el;
    }
    return null;
  }
  function promptText(el) {
    const queue = children(el).reverse(), text = [];
    while (queue.length) {
      if (queue.length + text.length > 1000) return "";
      const current = queue.pop(), r = role(current);
      if (r === "AXStaticText") text.push(string(current, "AXValue"));
      else if (!["AXButton", "AXImage", "AXTextArea", "AXWebArea"].includes(r)) queue.push(...children(current).reverse());
    }
    return text.join(" ");
  }
  // Codex localizes the navigation landmark and its bookmark labels together.
  const markerLabels = [
    ["User messages", /^Jump to user message (\d+)(?:, bookmarked turn)?$/i],
    ["用户消息", /^跳转到用户消息\s*(\d+)(?:，已收藏此轮对话)?$/],
    ["用戶訊息", /^跳至用戶訊息\s*(\d+)$/],
    ["用戶訊息", /^跳至已加入書籤的第\s*(\d+)\s*則用戶訊息$/],
    ["使用者訊息", /^跳至使用者訊息\s*(\d+)(?:，已加入書籤的對話輪次)?$/],
  ];
  function markerPosition(el) {
    let position = 0, heading;
    for (const name of ["AXTitle", "AXDescription"]) {
      const label = string(el, name);
      for (const [title, pattern] of markerLabels) {
        const match = pattern.exec(label);
        if (match) { position = Number(match[1]); heading = title; break; }
      }
      if (position) break;
    }
    if (!position) return 0;
    for (let i = 0, parent = attr(el,"AXParent"); parent && i < 12; i++, parent = attr(parent,"AXParent")) {
      if (role(parent) === "AXWebArea") break;
      if (string(parent,"AXSubrole") === "AXLandmarkNavigation" &&
          ["AXTitle","AXDescription"].some(name => string(parent, name) === heading)) return position;
    }
    return 0;
  }
  function pair(el, key, type, encoding, field) {
    const value = attr(el, key), buf = $.NSMutableData.dataWithLength(16);
    if (!value || !$.AXValueGetValue(value, type, buf.mutableBytes)) return null;
    return $.NSValue.valueWithBytesObjCType(buf.bytes, encoding)[field];
  }
  function rect(el) {
    const p = pair(el,"AXPosition",1,"{CGPoint=dd}","pointValue");
    const s = pair(el,"AXSize",2,"{CGSize=dd}","sizeValue");
    return p && s && s.width > 0 && s.height > 0 ?
      { x:p.x, y:p.y, right:p.x+s.width, bottom:p.y+s.height } : null;
  }
  function visible(el, area) {
    const bubble = rect(el), outer = rect(area);
    if (!bubble || !outer) return false;
    for (let i = 0, parent = attr(el,"AXParent"); parent && i < 32; i++, parent = attr(parent,"AXParent")) {
      if (role(parent) === "AXWebArea") break;
      if (!classes(parent).includes("thread-scroll-container")) continue;
      const viewport = rect(parent);
      if (!viewport) return false;
      const top = Math.max(viewport.y, outer.y), bottom = Math.min(viewport.bottom, outer.bottom);
      // The beginning of the question must be readable. A long prompt may exceed the viewport.
      const leadingHeight = Math.min(40, bubble.bottom - bubble.y, bottom - top);
      return leadingHeight > 0 && bubble.y >= top - 1 && bubble.y + leadingHeight <= bottom + 1 &&
        Math.min(bubble.right, viewport.right, outer.right) > Math.max(bubble.x, viewport.x, outer.x);
    }
    return false;
  }
  // Chromium does not export a settable scrollbar for this div. Bring an already-mounted
  // transcript text row beyond the viewport into view to load the adjacent virtual rows.
  function pageEdge(area, direction) {
    const queue = [area], panes = [];
    for (let i = 0; i < queue.length && queue.length < 5000; i++) {
      const el = queue[i];
      if (el !== area && role(el) === "AXWebArea") continue;
      if (classes(el).includes("thread-scroll-container")) panes.push(el);
      else queue.push(...children(el));
    }
    if (panes.length !== 1) return null;
    const pane = panes[0], viewport = rect(pane);
    if (!viewport) return null;
    const rows = children(pane).reverse();
    let edge = null, clipped = null, sawVisible = false, visited = 0;
    while (rows.length && visited++ < 5000) {
      const el = rows.pop(), r = role(el);
      if (r === "AXWebArea" || r === "AXTextArea" || r === "AXButton") continue;
      if (r !== "AXStaticText") { rows.push(...children(el).reverse()); continue; }
      const box = rect(el);
      if (!box) {
        // Chromium sometimes reports zero-size bounds for clipped text that is already mounted.
        if ((direction < 0 && !sawVisible && !clipped) || (direction > 0 && sawVisible)) {
          clipped = { el, position:"text-" + string(el, "ChromeAXNodeId") };
        }
        continue;
      }
      if (box.x >= viewport.right || box.right <= viewport.x) continue;
      if (box.y < viewport.bottom && box.bottom > viewport.y) {
        sawVisible = true;
        if (direction > 0) clipped = null;
      }
      const outside = direction > 0 ? box.y - viewport.bottom : viewport.y - box.bottom;
      if (outside > 0 && (!edge || outside > edge.distance)) {
        edge = { el, distance:outside, position:Math.round(direction > 0 ? box.y : box.bottom) };
      }
    }
    return edge || (sawVisible ? clipped : null);
  }
  return { trusted: () => $.AXIsProcessTrusted(), focusedArea, routeSession, pageEdge, role, children, promptText, markerPosition, visible,
    same: (a,b) => !!a && !!b && !!a.isEqual(b),
    isBubble: el => { if (role(el) !== "AXGroup") return false; const names = classes(el); return names.includes("bg-user-message") && names.includes("text-user-message"); },
    perform: (el, action) => $.AXUIElementPerformAction(el, $(action)) === 0,
    wait: () => $.NSThread.sleepForTimeInterval(0.08),
  };
}

function run() {
  ObjC.import("Foundation");
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding)));
  return JSON.stringify(navigate(request, macAccessibility()));
}

if (typeof module !== "undefined") module.exports = { navigate, macAccessibility, run };
