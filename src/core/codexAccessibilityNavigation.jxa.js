// 由 macOS 系统 JXA 运行。定位算法只依赖下方适配器，回归测试可用隔离的辅助功能树替换它。
function normalizeText(value) { return String(value || "").replace(/\s+/g, " ").trim(); }

function navigate(request, ax) {
  let dispatched = false, sessionVerified = false;
  const result = (ok, reason, keyboardSafe) => ({ ok, reason, dispatched, keyboardSafe, sessionVerified });
  if (ax.trusted && !ax.trusted()) return result(false, "accessibility_permission", false);
  // 聚焦命令可能早于 Webview 生效。先立即检查，只有焦点尚未就绪时才等待。
  let area = ax.focusedArea(request);
  for (let attempt = 0; !area && attempt < 4 && ax.wait; attempt++) {
    ax.wait();
    area = ax.focusedArea(request);
  }
  if (!area) return result(false, "ax_focus_unavailable", false);
  const stillFocused = () => ax.same(area, ax.focusedArea(request));
  // 明确的路由优先于文本证据。没有路由时，重新挂载的页面必须独立证明会话归属。
  function verifySession(view) {
    const route = ax.routeSession?.(area);
    sessionVerified = route ? route === request.sessionId : view.matchedEvidence.size >= 2;
    return sessionVerified || (!route && !request.requireSessionMatch);
  }
  const wrongSession = () => result(false, "ax_session_unverified", false);
  const lostFocus = () => result(false, "ax_focus_changed", false);
  const fail = reason => result(false, reason, (!request.requireSessionMatch || sessionVerified) && stillFocused());
  function matches(text, expected) {
    if (text === expected) return true;
    return expected.length >= 210 && expected.endsWith("…") && text.startsWith(expected.slice(0,-1).trimEnd());
  }
  const expected = normalizeText(request.prompt);
  const evidence = [...new Set((request.sessionEvidence || []).map(normalizeText).filter(s => s.length >= 12))];
  const reference = (request.referenceTurns || []).filter(t => Number.isInteger(t.index) && t.index >= 0 &&
    t.index < request.totalTurns && typeof t.prompt === "string").map(t => ({ index:t.index, prompt:normalizeText(t.prompt) }));
  // 辅助功能属性每次读取都可能跨进程。每次扫描只读取一次角色，目录编号仅在需要按编号定位时解析。
  function snapshot(allowDirectory = false) {
    const indices = [], indexedBubbles = [], queue = [area], candidates = [], matchedEvidence = new Set();
    const buttons = [], markers = new Map();
    for (let i = 0; i < queue.length; i++) {
      if (queue.length > 5000) return null;
      const el = queue[i], role = ax.role(el);
      if (role === "AXWebArea" && i > 0) continue;
      if (role === "AXStaticText" || role === "AXImage" || role === "AXTextArea") continue;
      if (role === "AXButton") {
        if (allowDirectory) buttons.push(el);
        continue;
      }
      if (role === "AXGroup" && ax.isBubble(el)) {
        const text = normalizeText(ax.promptText(el));
        if (matches(text, expected)) candidates.push(el);
        const known = reference.filter(turn => matches(text, turn.prompt));
        if (known.length === 1) {
          indices.push(known[0].index);
          indexedBubbles.push({ index:known[0].index, el });
        }
        // 同一气泡即使匹配多个截断前缀，也不能当作两条会话证据。
        const owned = evidence.filter(value => matches(text, value));
        if (owned.length === 1) matchedEvidence.add(owned[0]);
        continue;
      }
      queue.push(...ax.children(el));
    }
    if (request.probeOnly || !request.promptIsUnique || !candidates.length) {
      for (const button of buttons) {
        const n = ax.markerPosition(button);
        if (n) markers.set(n, markers.has(n) ? null : button);
      }
    }
    return { candidates, markers, matchedEvidence, indices, indexedBubbles };
  }
  let before = snapshot(true);
  if (!before) return fail("ax_ambiguous_target");
  // 最后一次按键返回时，原生平滑滚动可能尚未结束。此处只复查视口，不补发动作。
  if (request.probeOnly && request.promptIsUnique && expected) {
    const deadline = Date.now() + 800;
    for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt++) {
      if (before.candidates.length === 1 && ax.visible(before.candidates[0], area)) break;
      ax.wait();
      if (!stillFocused()) return lostFocus();
      before = snapshot(true);
      if (!before) return fail("ax_ambiguous_target");
    }
  }
  const matched = verifySession(before);
  if (request.probeOnly) {
    const visible = request.promptIsUnique && expected && before.candidates.length === 1 && ax.visible(before.candidates[0], area);
    const safe = matched && stillFocused();
    return { ...result(false, "ax_probe", safe), targetVisible: Boolean(safe && visible),
      matchedEvidenceCount:before.matchedEvidence.size, renderedReferenceCount:before.indices.length, nativeMarkerCount:before.markers.size };
  }
  if (!matched) return wrongSession();
  if (!stillFocused()) return lostFocus();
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
      // 圆点单击只走原生直达。不可见的虚拟页交给原文索引，按用户要求再翻页。
      if (request.instant) return fail("ax_target_unavailable");
      const deadline = Date.now() + 12000;
      const seenPages = new Set();
      let waiting = 0;
      while (!target) {
        if (!stillFocused()) return lostFocus();
        if (Date.now() >= deadline || seenPages.size >= 128) return fail("ax_page_limit");
        const ids = before.indices;
        if (!ax.pageEdge || (!ids.length && !dispatched)) return fail("ax_target_unavailable");
        const low = Math.min(...ids), high = Math.max(...ids);
        const direction = request.turnIndex < low ? -1 : request.turnIndex > high ? 1 : 0;
        // 虚拟列表换页时可能保留旧节点或短暂清空。每个边界只滚动一次，等待新一页实际出现。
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
          if (!stillFocused()) return lostFocus();
          if (!ax.perform(edge.el, "AXScrollToVisible")) return fail("ax_action_unavailable");
          dispatched = true;
          seenPages.add(signature);
          waiting = 0;
        }
        // 第一帧就绪即可继续翻页，渲染较慢时恢复常规轮询间隔。
        ax.wait(waiting ? 80 : 16);
        if (!stillFocused()) return lostFocus();
        before = snapshot();
        if (!before || before.candidates.length > 1) return fail("ax_ambiguous_target");
        // 空白过渡帧没有可操作的节点。等下一帧后再查归属，不能沿用旧页的证据。
        target = before.candidates[0];
        if ((target || before.indices.length) && !verifySession(before)) return wrongSession();
      }
      if (ax.visible(target, area) && stillFocused()) return result(true, "ax_verified", true);
    }
  }
  if (!stillFocused()) return lostFocus();
  if (!verifySession(before)) return wrongSession();
  if (!ax.perform(target, action)) return fail("ax_action_unavailable");
  dispatched = true;
  if (!request.promptIsUnique) return result(false, "ax_unverified_viewport", false);
  for (let attempt = 0; attempt < 9; attempt++) {
    if (!stillFocused()) return lostFocus();
    // 平滑滚动时只复查原节点。若已被回收或需要从页面核实会话身份，重新扫描。
    const attached = action === "AXScrollToVisible" && !request.requireSessionMatch &&
      ax.isAttachedBubble?.(target, area) && matches(normalizeText(ax.promptText(target)), expected);
    const view = attached ? before : snapshot();
    const bubble = view?.candidates.length === 1 && view.candidates[0];
    const visible = bubble && ax.visible(bubble, area);
    if (!stillFocused()) return lostFocus();
    if (visible) {
      if (!verifySession(view)) return wrongSession();
      return result(true, "ax_verified", true);
    }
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
        /[?&=/]openai\.chatgpt(?:[-/.?&#]|$)/i.test(decoded);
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
  // 原生导航区的标题和书签文案需同时匹配，避免把回复中的普通按钮当成目录。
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
      // 至少显示问题开头，允许长问题超出视口。
      const leadingHeight = Math.min(40, bubble.bottom - bubble.y, bottom - top);
      return leadingHeight > 0 && bubble.y >= top - 1 && bubble.y + leadingHeight <= bottom + 1 &&
        Math.min(bubble.right, viewport.right, outer.right) > Math.max(bubble.x, viewport.x, outer.x);
    }
    return false;
  }
  // Chromium 没有暴露可直接赋值的滚动条，使用已挂载的边缘文字加载下一批虚拟行。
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
        // 已挂载但被裁切的文字可能没有有效的尺寸。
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
  const same = (a,b) => !!a && !!b && !!a.isEqual(b);
  function isBubble(el) {
    const names = classes(el);
    return names.includes("bg-user-message") && names.includes("text-user-message");
  }
  // 元素可能被回收、挪到另一页面或被复用。不能只凭旧坐标宣布成功。
  function isAttachedBubble(el, area) {
    if (role(el) !== "AXGroup" || !isBubble(el)) return false;
    let parent = el;
    for (let i = 0; parent && i < 64; i++) {
      parent = attr(parent, "AXParent");
      if (role(parent) === "AXWebArea") return same(parent, area);
    }
    return false;
  }
  return { trusted: () => $.AXIsProcessTrusted(), focusedArea, routeSession, pageEdge, role, children, promptText, markerPosition, visible,
    same, isBubble, isAttachedBubble,
    perform: (el, action) => $.AXUIElementPerformAction(el, $(action)) === 0,
    wait: (ms = 80) => $.NSThread.sleepForTimeInterval(ms / 1000),
  };
}

function run() {
  ObjC.import("Foundation");
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding)));
  return JSON.stringify(navigate(request, macAccessibility()));
}

if (typeof module !== "undefined") module.exports = { navigate, macAccessibility, run };
