/**
 * 右侧 Side Chat 左边界微缩对话轮次追踪轨前端脚本：
 * - 鼠标移近时呈现 Apple macOS Dock 式的余弦波浪放大动效，并在放大圆点旁用一条 9px 细线引出无框单行文字摘要；
 * - 远离鼠标的节点微缩至 2.4px 紧凑聚拢，超长对话智能收敛为最多 22 枚节点，彻底告别通顶死板长条；
 * - 点击圆点（或按住上下滑动松手）直接通知扩展在右侧对话框原地滚动跳转到对应轮次。
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const railStage = document.getElementById("railStage");
  const railNav = document.getElementById("turnRailNav");
  const hoverCaption = document.getElementById("turnHoverCaption");
  const hoverIdxEl = document.getElementById("turnHoverIdx");
  const hoverTextEl = document.getElementById("turnHoverText");
  const dropOverlay = document.getElementById("turnDropOverlay");
  const reader = document.getElementById("turnReader");
  const numberInput = document.getElementById("turnNumber");
  let reading = null;

  const MAX_VISIBLE_NODES = 22;
  const WAVE_RADIUS_PX = 52;
  const PEAK_NODE_H = 14.2;
  const PEAK_TICK_H = 6.4;
  const PEAK_DOT_PX = 7.6;
  const PEAK_ACTIVE_PX = 10.4;
  const PEAK_SHIFT_X = 2.4;
  const RAIL_INTERACT_MAX_X = 26;

  let currentOutline = null;
  let activeTurnIdx = -1;
  let confirmedTurn = null;
  let activeSessionKey = "";
  let activeSessionTotalTurns = 0;
  let focalTurnIdx = -1;
  let captionTurnIdx = -1;
  let transientHintText = "";
  let transientHintTurnIdx = -1;
  let transientHintTimer = null;
  let collapseRailTimer = null;
  let postJumpBlurCollapseTimer = null;
  let isScrubbing = false;
  let scrubPointerDown = null;
  let navHandledPress = false;
  let lastJumpDispatchedAt = 0;
  let jumpSeq = 0;
  let latestJump = null;
  let hostMode = "sensor"; // "sensor" | "rail" | "preview" | "dropzone"
  let dropzoneActive = false;
  let dropzoneEnteredAt = 0;
  let dragRevision = 0;
  let nextDropId = 0;
  let hostExternalDragActive = false;
  let previewingFileDrag = false;
  let dropWatchdogTimer = null;

  let nodeRecords = []; // [{ btn, dot, tickAfter, turn, summary }]
  let targetPointerY = 0;
  let smoothPointerY = 0;
  let targetWave = 0;
  let smoothWave = 0;
  let dockRafId = null;
  let pointerInitialized = false;

  // 通知宿主切换悬浮层宽度档位（隐形窄感应带 / 仅显圆点列 / 展开无框文字摘要宽度）
  function setHostUiMode(nextMode, dropReceived = false) {
    if (reading && !reader.hidden && nextMode !== "dropzone") nextMode = "preview";
    if (hostMode === nextMode && !dropReceived) return;
    hostMode = nextMode;
    const message = { type: "setRailUiState", mode: nextMode };
    if (nextMode === "dropzone" || dropReceived) message.dragRevision = dragRevision;
    if (dropReceived) {
      message.dropReceived = true;
      message.dropId = dropReceived;
    }
    vscode.postMessage(message);
  }

  // 把用户原始提问清洗成干净易读的一句话无框摘要（去掉代码块、Markdown 符号与序号前缀）
  function summarizeTurnPrompt(raw) {
    const s = String(raw || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[[^\]]*]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
      .replace(/^[\s>#*\-+]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    const label = s || String(raw || "").replace(/\s+/g, " ").trim() || "Conversation turn";
    return label.length > 34 ? label.slice(0, 34).trimEnd() + "…" : label;
  }

  // 根据节点数量计算静止未放大时的基础间距与微缩圆点直径，确保整条轨道始终保持短巧精致
  function computeRestMetrics(nodeCount) {
    const n = Math.max(1, nodeCount);
    return {
      baseNodeH: n <= 8 ? 6.0 : n <= 14 ? 5.2 : 4.5,
      baseTickH: n <= 10 ? 1.4 : 0.35,
      baseDot: n <= 10 ? 2.6 : 2.35,
      baseActive: n <= 10 ? 6.4 : 5.8,
    };
  }

  // 立即隐藏右侧无框文字摘要
  function hideCaption() {
    captionTurnIdx = -1;
    if (hoverCaption) {
      hoverCaption.classList.remove("is-visible");
      hoverCaption.hidden = true;
    }
  }

  // 将无框文字摘要精准对齐到当前放大的焦点圆点右侧，并实时更新轮次号与摘要文本
  function syncCaptionToRecord(rec) {
    if (reading && !reader.hidden && reading.turn.index === rec?.turn.index) return hideCaption();
    if (!hoverCaption || !rec || !document.body.classList.contains("is-revealed")) {
      hideCaption();
      if (document.body.classList.contains("is-revealed")) {
        setHostUiMode("rail");
      }
      return;
    }
    setHostUiMode("preview");
    const renderedSummary = transientHintText && transientHintTurnIdx === rec.turn.index
      ? `${rec.summary} · ${transientHintText}`
      : rec.summary;
    if (captionTurnIdx !== rec.turn.index || (hoverTextEl && hoverTextEl.textContent !== renderedSummary)) {
      captionTurnIdx = rec.turn.index;
      if (hoverIdxEl) hoverIdxEl.textContent = `#${rec.turn.turnNumber}`;
      if (hoverTextEl) hoverTextEl.textContent = renderedSummary;
    }
    if (hoverCaption.hidden) {
      hoverCaption.hidden = false;
      requestAnimationFrame(() => {
        if (!hoverCaption.hidden) hoverCaption.classList.add("is-visible");
      });
    } else {
      hoverCaption.classList.add("is-visible");
    }
    const r = rec.btn.getBoundingClientRect();
    const capH = hoverCaption.offsetHeight || 18;
    const maxTop = Math.max(4, window.innerHeight - capH - 4);
    const top = Math.max(4, Math.min(r.top + r.height * 0.5 - capH * 0.5, maxTop));
    hoverCaption.style.top = `${top.toFixed(1)}px`;
  }

  // 高亮当前离鼠标最近的那枚焦点圆点
  function setFocalTurn(turnIdx) {
    if (focalTurnIdx === turnIdx) return;
    focalTurnIdx = turnIdx;
    for (const rec of nodeRecords) {
      rec.btn.classList.toggle("is-focal", rec.turn.index === turnIdx);
    }
  }

  // 每帧计算并渲染 Apple Dock 余弦波浪放大效果（以静止坐标求解权重，同时反向补偿垂直偏移使鼠标下的圆点绝不滑脱抖动）
  function applyDockWaveFrame() {
    dockRafId = null;
    if (!railNav || nodeRecords.length === 0) return;

    smoothPointerY += (targetPointerY - smoothPointerY) * 0.36;
    smoothWave += (targetWave - smoothWave) * 0.25;
    if (Math.abs(targetPointerY - smoothPointerY) < 0.08) smoothPointerY = targetPointerY;
    if (Math.abs(targetWave - smoothWave) < 0.004) smoothWave = targetWave;

    const n = nodeRecords.length;
    const stageH = (railStage && railStage.clientHeight) || window.innerHeight || 520;
    const { baseNodeH, baseTickH, baseDot, baseActive } = computeRestMetrics(n);

    const padY = 4;
    const restTotalH = padY * 2 + n * baseNodeH + Math.max(0, n - 1) * baseTickH;
    const restTop = Math.max(8, (stageH - restTotalH) * 0.5);

    const weights = new Array(n);
    const restCenters = new Array(n);
    const nodeHeights = new Array(n);
    const tickHeights = new Array(Math.max(0, n - 1));

    for (let i = 0; i < n; i++) {
      const cy = restTop + padY + i * (baseNodeH + baseTickH) + baseNodeH * 0.5;
      restCenters[i] = cy;
      const dist = Math.abs(cy - smoothPointerY);
      if (smoothWave > 0.002 && dist < WAVE_RADIUS_PX) {
        const c = 0.5 * (1 + Math.cos((Math.PI * dist) / WAVE_RADIUS_PX));
        weights[i] = smoothWave * Math.pow(c, 1.45);
      } else {
        weights[i] = 0;
      }
      nodeHeights[i] = baseNodeH + (PEAK_NODE_H - baseNodeH) * weights[i];
    }

    let expTotalH = padY * 2;
    for (let i = 0; i < n; i++) {
      expTotalH += nodeHeights[i];
      if (i < n - 1) {
        const tw = 0.5 * (weights[i] + weights[i + 1]);
        const th = baseTickH + (PEAK_TICK_H - baseTickH) * Math.pow(tw, 1.15);
        tickHeights[i] = th;
        expTotalH += th;
      }
    }

    const expTop = Math.max(8, (stageH - expTotalH) * 0.5);
    let driftNum = 0;
    let driftDen = 0;
    let accY = expTop + padY;

    for (let i = 0; i < n; i++) {
      const expCenter = accY + nodeHeights[i] * 0.5;
      const w = weights[i];
      if (w > 0.01) {
        const w2 = w * w;
        driftNum += w2 * (expCenter - restCenters[i]);
        driftDen += w2;
      }
      accY += nodeHeights[i] + (i < n - 1 ? tickHeights[i] : 0);
    }

    let offsetY = 0;
    if (expTotalH <= stageH - 16 && driftDen > 1e-4) {
      const rawOffset = -(driftNum / driftDen);
      offsetY = Math.max(8 - expTop, Math.min(stageH - 8 - (expTop + expTotalH), rawOffset));
    }
    const revealed = document.body.classList.contains("is-revealed");
    const slideX = revealed ? (1 - Math.min(1, 0.72 + smoothWave * 0.5)) * -3 : -3;
    railNav.style.transform = `translate3d(${slideX.toFixed(2)}px, ${offsetY.toFixed(2)}px, 0)`;

    for (let i = 0; i < n; i++) {
      const rec = nodeRecords[i];
      const w = weights[i];

      let edgeScale = 1;
      if (n >= 12 && w < 0.5) {
        const edgeDist = Math.min(i, n - 1 - i);
        if (edgeDist === 0) edgeScale = 0.78 + 0.22 * (w * 2);
        else if (edgeDist === 1) edgeScale = 0.9 + 0.1 * (w * 2);
      }

      const isAct = rec.turn.index === activeTurnIdx;
      const rawDotPx = isAct
        ? baseActive + (PEAK_ACTIVE_PX - baseActive) * w
        : (baseDot + (PEAK_DOT_PX - baseDot) * w) * edgeScale;
      const shiftX = PEAK_SHIFT_X * w;
      const dotOpacity = isAct
        ? 0.88 + 0.12 * w
        : (0.34 + 0.66 * w) * edgeScale;

      rec.btn.style.height = `${nodeHeights[i].toFixed(2)}px`;
      rec.btn.style.transform = `translate3d(${shiftX.toFixed(2)}px, 0, 0)`;
      rec.dot.style.width = `${rawDotPx.toFixed(2)}px`;
      rec.dot.style.height = `${rawDotPx.toFixed(2)}px`;
      rec.dot.style.opacity = dotOpacity.toFixed(3);
      if (isAct) {
        rec.dot.style.setProperty("--ring-inset", `${(rawDotPx * 0.305).toFixed(2)}px`);
      }

      if (rec.tickAfter && i < n - 1) {
        const tw = 0.5 * (weights[i] + weights[i + 1]);
        const tickShiftX = PEAK_SHIFT_X * tw;
        rec.tickAfter.style.height = `${tickHeights[i].toFixed(2)}px`;
        rec.tickAfter.style.opacity = (tw < 0.06 ? 0 : Math.min(0.42, tw * 0.44)).toFixed(3);
        rec.tickAfter.style.transform = `translate3d(${tickShiftX.toFixed(2)}px, 0, 0)`;
      }
    }

    // 波峰按静止坐标计算，圆点经过缩放和平移后，预览和点击必须共用实际的屏幕坐标。
    const pressed = scrubPointerDown && !isScrubbing && nodeRecords.find(rec => sameTurn(rec.turn, scrubPointerDown.turn));
    const bestRec = pressed || (revealed && targetWave > 0.22 && findClosestRecord(targetPointerY, isScrubbing ? Infinity : 20));
    setFocalTurn(bestRec ? bestRec.turn.index : -1);
    const hintRecord = transientHintText && nodeRecords.find(rec => rec.turn.index === transientHintTurnIdx);
    if (revealed && hintRecord && !scrubPointerDown) {
      syncCaptionToRecord(hintRecord);
    } else if (revealed && bestRec && targetWave > 0.22) {
      syncCaptionToRecord(bestRec);
    } else {
      hideCaption();
      if (revealed) setHostUiMode("rail");
    }

    if (
      Math.abs(targetPointerY - smoothPointerY) >= 0.08 ||
      Math.abs(targetWave - smoothWave) >= 0.004
    ) {
      scheduleDockFrame();
    }
  }

  // 请求下一帧波浪动画（动画收敛到位后自动停止循环，保持静止时 0% CPU 消耗）
  function scheduleDockFrame() {
    if (dockRafId !== null) return;
    dockRafId = requestAnimationFrame(applyDockWaveFrame);
  }

  // 根据鼠标当前垂直位置更新 Dock 波浪焦点与波峰强度（兼容放大后首尾节点向外延展的实际边界，确保首尾圆点同样完整放大）
  function updateWaveFromPointer(clientY) {
    if (!currentOutline || nodeRecords.length === 0) return;
    if (!pointerInitialized || smoothWave < 0.03) {
      pointerInitialized = true;
      smoothPointerY = clientY;
    }
    targetPointerY = clientY;

    const stageH = (railStage && railStage.clientHeight) || window.innerHeight || 520;
    const n = nodeRecords.length;
    const { baseNodeH, baseTickH } = computeRestMetrics(n);
    const restTotalH = 8 + n * baseNodeH + Math.max(0, n - 1) * baseTickH;
    const firstRect = nodeRecords[0].btn.getBoundingClientRect();
    const lastRect = nodeRecords[n - 1].btn.getBoundingClientRect();
    const clusterTop = Math.min(
      Math.max(8, (stageH - restTotalH) * 0.5) - 24,
      firstRect.height > 0 ? firstRect.top - 6 : Infinity
    );
    const clusterBottom = Math.max(
      Math.max(8, (stageH - restTotalH) * 0.5) + restTotalH + 24,
      lastRect.height > 0 ? lastRect.bottom + 6 : 0
    );
    const distOutside =
      clientY < clusterTop
        ? clusterTop - clientY
        : clientY > clusterBottom
          ? clientY - clusterBottom
          : 0;

    targetWave = distOutside > 26 ? 0 : Math.max(0, 1 - distOutside / 28);
    scheduleDockFrame();
  }

  // 当鼠标进入左侧边缘感应区时淡入显示微缩点阵
  function revealRail(initialY) {
    if (!currentOutline || nodeRecords.length === 0) return;
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    document.body.classList.add("is-revealed");
    if (typeof initialY === "number" && Number.isFinite(initialY)) {
      if (!pointerInitialized || smoothWave < 0.03) {
        pointerInitialized = true;
        smoothPointerY = initialY;
      }
      targetPointerY = initialY;
    }
    if (hostMode === "sensor") {
      setHostUiMode("rail");
    }
    scheduleDockFrame();
  }

  // 立即收拢波浪、隐藏无框摘要并将整个悬浮层缩回隐形感应带
  function collapseAllNow() {
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    if (postJumpBlurCollapseTimer) {
      clearTimeout(postJumpBlurCollapseTimer);
      postJumpBlurCollapseTimer = null;
    }
    setFocalTurn(-1);
    hideCaption();
    targetWave = 0;
    pointerInitialized = false;
    document.body.classList.remove("is-revealed");
    if (!dropzoneActive) {
      setHostUiMode("sensor");
    }
    scheduleDockFrame();
  }

  // 鼠标离开左边缘后延迟几十毫秒平滑收回，防止手部微颤导致闪烁
  function scheduleCollapseAll(delay = 65) {
    if (collapseRailTimer) clearTimeout(collapseRailTimer);
    collapseRailTimer = setTimeout(() => {
      collapseRailTimer = null;
      if (isScrubbing) return;
      collapseAllNow();
    }, delay);
  }

  // 查找屏幕垂直坐标离鼠标最近的那枚轮次节点
  function findClosestRecord(clientY, maxDist = 20) {
    let closest = null;
    let best = Infinity;
    for (const rec of nodeRecords) {
      const r = rec.btn.getBoundingClientRect();
      const d = Math.abs(r.top + r.height * 0.5 - clientY);
      if (d < best) {
        best = d;
        closest = rec;
      }
    }
    return closest && best <= maxDist ? closest : null;
  }

  // 临时提示固定在对应请求的节点旁；新请求和切换会话时清除旧提示。
  function setJumpHint(turnIndex = -1, text = "") {
    clearTimeout(transientHintTimer);
    transientHintTurnIdx = turnIndex;
    transientHintText = text;
    if (text) {
      transientHintTimer = setTimeout(() => setJumpHint(), 2400);
    }
    scheduleDockFrame();
  }

  // 等待中的圆点和已确认的位置分开标记，刷新时也只保留当前请求。
  function syncJumpIndicators() {
    const waitingIndex = latestJump && !latestJump.dispatched ? latestJump.index : -1;
    for (const { btn, turn } of nodeRecords) {
      btn.classList.toggle("is-active", turn.index === activeTurnIdx);
      if (turn.index === waitingIndex) btn.setAttribute("aria-busy", "true");
      else btn.removeAttribute("aria-busy");
    }
  }

  // 发出请求时只标记目标，收到确认回执后才移动空心环。
  function dispatchJump(outline, turn, nativeOnly = false) {
    if (dropzoneActive || !outline || !turn) return;
    closeReader();
    lastJumpDispatchedAt = Date.now();
    const reqId = ++jumpSeq;
    latestJump = { reqId, sessionKey: activeSessionKey, index: turn.index, turn, dispatched: false };
    syncJumpIndicators();
    setJumpHint();
    vscode.postMessage({
      type: "jumpToSessionTurn",
      jumpReqId: reqId,
      harness: outline.harness,
      sessionId: outline.sessionId,
      sessionTitle: outline.sessionTitle || "",
      projectPath: outline.projectPath || "",
      turnIndex: turn.index,
      turnId: turn.turnId,
      timestamp: turn.timestamp,
      messageId: turn.messageId,
      promptKey: turn.promptKey,
      nativeOnly,
      turnNumber: turn.turnNumber,
      totalTurns: outline.totalTurns,
      prompt: turn.prompt || "",
    });
  }

  // 只读定位与原生到达分开。过期回执、隐藏或切换面板都不能重新显示上一条原文。
  function closeReader() {
    if (!reading) return;
    clearTimeout(reading.timer);
    reading = null;
    reader.hidden = true;
    document.getElementById("turnQuestion").textContent = "";
    document.getElementById("turnAnswer").textContent = "";
    if (!dropzoneActive) collapseAllNow();
  }

  function prepareReader(content) {
    if (!reader || dropzoneActive || !latestJump || !content) return;
    const source = { turn: latestJump.turn, content };
    const show = () => {
      if (dropzoneActive || reading !== source || !reader.hidden) return;
      const { turn, content } = source;
      numberInput.max = String(activeSessionTotalTurns);
      numberInput.value = String(turn.turnNumber);
      document.getElementById("turnTotal").textContent = "/ " + activeSessionTotalTurns;
      document.getElementById("turnEarlier").disabled = turn.index === 0;
      document.getElementById("turnLater").disabled = turn.turnNumber === activeSessionTotalTurns;
      document.getElementById("turnQuestion").textContent = content.question;
      document.getElementById("turnAnswer").textContent = content.answer || "No public reply recorded yet.";
      reader.hidden = false;
      reader.querySelector(".turn-text").scrollTop = 0;
      hideCaption();
      setHostUiMode("preview");
    };
    // 一个短暂缓冲避免原生定位立即成功时出现闪烁。
    source.show = show;
    source.timer = setTimeout(show, 100);
    reading = source;
  }

  // 连续区间最多 22 个节点，未在当前摘要中出现的轮次也能用滚轮或键盘直接选中。
  function requestRange(center, jump = false, focus = false) {
    if (!currentOutline || dropzoneActive || scrubPointerDown ||
        (center != null && (!Number.isSafeInteger(center) || center < 0 || center >= activeSessionTotalTurns))) return;
    vscode.postMessage({ type: "turnRange", sessionId: currentOutline.sessionId, harness: currentOutline.harness,
      center, jump, focus, totalTurns: activeSessionTotalTurns });
  }

  document.getElementById("turnEarlier")?.addEventListener("click", () => requestRange(reading?.turn.index - 1, true));
  document.getElementById("turnLater")?.addEventListener("click", () => requestRange(reading?.turn.index + 1, true));
  document.getElementById("turnClose")?.addEventListener("click", () => {
    closeReader();
    requestRange(null);
  });
  document.getElementById("turnNative")?.addEventListener("click", () => dispatchJump(currentOutline, reading?.turn, true));
  for (const type of ["pointerdown", "focusin", "wheel"]) {
    reader?.addEventListener(type, () => { if (reading) reading.engaged = true; }, { passive: true });
  }
  numberInput?.addEventListener("keydown", ev => {
    if (ev.key === "Enter") requestRange(numberInput.valueAsNumber - 1, true);
  });

  // 优先采用实际按中的按钮，间隙按当前显示的节点位置判定。
  function resolveTappedRecord(ev) {
    const directBtn = ev?.target?.closest?.(".tdr-node");
    if (directBtn) {
      const directHit = nodeRecords.find((r) => r.btn === directBtn);
      if (directHit) return directHit;
    }
    return findClosestRecord(ev.clientY, 20);
  }

  // 来源记录被替换或重新排序后，旧手势和异步回执不能套用到相同序号的新提问。
  function sameTurn(a, b) {
    return a && b && a.index === b.index && a.turnId === b.turnId && a.promptKey === b.promptKey &&
      a.prompt === b.prompt && a.timestamp === b.timestamp && a.messageId === b.messageId;
  }

  // 接收后端发来的最新会话轮次列表并重建微缩点阵（新发送对话使总轮数增加时自动将靶环推进到最新一轮）
  function renderOutline(outline) {
    const previousActive = confirmedTurn || currentOutline?.turns.find(t => t.index === activeTurnIdx);
    currentOutline = outline || null;
    const allTurns = Array.isArray(outline?.turns) ? outline.turns : [];
    if (reading) {
      const current = allTurns.find(t => sameTurn(t, reading.turn));
      if (!current || `${outline.harness}:${outline.sessionId}` !== activeSessionKey) closeReader();
      else {
        numberInput.max = String(outline.totalTurns);
        document.getElementById("turnTotal").textContent = "/ " + outline.totalTurns;
        document.getElementById("turnLater").disabled = current.turnNumber === outline.totalTurns;
        if (current.answerKey !== reading.turn.answerKey) {
          reading.turn = current;
          vscode.postMessage({ type: "turnRange", sessionId: outline.sessionId, harness: outline.harness,
            refreshTurn: current, totalTurns: outline.totalTurns });
        }
      }
    }
    if (!railNav || !outline || !outline.sessionId || allTurns.length === 0) {
      latestJump = null;
      scrubPointerDown = null;
      isScrubbing = false;
      activeSessionKey = "";
      confirmedTurn = null;
      activeTurnIdx = -1;
      activeSessionTotalTurns = 0;
      setJumpHint();
      nodeRecords = [];
      if (railNav) {
        railNav.hidden = true;
        railNav.replaceChildren();
      }
      collapseAllNow();
      return;
    }

    const sKey = `${outline.harness}:${outline.sessionId}`;
    if (sKey !== activeSessionKey || (scrubPointerDown && !allTurns.some(t => sameTurn(t, scrubPointerDown.turn)))) {
      scrubPointerDown = null;
      isScrubbing = false;
    }
    // 宿主在总轮数改变或目标被替换时终止旧请求。派发后没有第二次回执也要继续跟随末轮。
    const totalCount = Number(outline.totalTurns) || allTurns.length;
    if (sKey !== activeSessionKey || totalCount !== activeSessionTotalTurns ||
        (latestJump && !allTurns.some(t => sameTurn(t, latestJump.turn)))) {
      latestJump = null;
      setJumpHint();
    }
    const followTail = totalCount > activeSessionTotalTurns && activeTurnIdx === activeSessionTotalTurns - 1;
    const replacement = previousActive && allTurns.find(t => t.index === activeTurnIdx);
    if (sKey !== activeSessionKey || followTail || activeTurnIdx >= totalCount || (replacement && !sameTurn(replacement, previousActive))) {
      confirmedTurn = null;
      activeTurnIdx = totalCount - 1;
    }
    activeSessionKey = sKey;
    activeSessionTotalTurns = totalCount;

    railNav.replaceChildren();
    railNav.hidden = false;
    focalTurnIdx = -1;
    nodeRecords = [];

    allTurns.forEach((turn, i) => {
      const summary = summarizeTurnPrompt(turn.prompt);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tdr-node";
      btn.dataset.turnIdx = String(turn.index);
      btn.setAttribute("aria-label", `Turn #${turn.turnNumber}: ${summary}`);

      const dot = document.createElement("span");
      dot.className = "tdr-dot";
      btn.appendChild(dot);

      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (dropzoneActive || (ev.detail > 0 && navHandledPress)) return;
        if (ev.detail === 0) {
          const rect = btn.getBoundingClientRect();
          revealRail(rect.top + rect.height / 2);
        }
        dispatchJump(outline, turn);
      });

      railNav.appendChild(btn);
      let tickAfter = null;
      if (i < allTurns.length - 1) {
        tickAfter = document.createElement("span");
        tickAfter.className = "tdr-tick";
        tickAfter.setAttribute("aria-hidden", "true");
        railNav.appendChild(tickAfter);
      }
      nodeRecords.push({ btn, dot, tickAfter, turn, summary });
    });

    syncJumpIndicators();
    applyDockWaveFrame();
  }

  if (railStage) {
    railStage.addEventListener("pointerenter", (ev) => {
      if (dropzoneActive || !currentOutline || nodeRecords.length === 0) return;
      if (ev.clientX <= RAIL_INTERACT_MAX_X) {
        revealRail(ev.clientY);
        updateWaveFromPointer(ev.clientY);
      }
    });
    railStage.addEventListener("pointermove", (ev) => {
      if (dropzoneActive) {
        if (ev.buttons === 0) {
          exitDropzoneMode();
        }
        return;
      }
      if (isScrubbing || !currentOutline || nodeRecords.length === 0) return;
      if (transientHintText && ev.clientY !== targetPointerY) setJumpHint();
      if (ev.clientX > RAIL_INTERACT_MAX_X) {
        if (document.body.classList.contains("is-revealed")) {
          collapseAllNow();
        }
        return;
      }
      if (!document.body.classList.contains("is-revealed")) {
        revealRail(ev.clientY);
      }
      updateWaveFromPointer(ev.clientY);
    });
    railStage.addEventListener("pointerleave", () => {
      if (!isScrubbing) {
        scheduleCollapseAll(60);
      }
    });
    railStage.addEventListener("pointerdown", (ev) => {
      if (!ev.isPrimary) return;
      navHandledPress = false;
      if (ev.clientX > RAIL_INTERACT_MAX_X) collapseAllNow();
    }, true);
    railStage.addEventListener("click", (ev) => {
      if (
        !currentOutline ||
        (ev.detail > 0 && navHandledPress) ||
        ev.clientX > RAIL_INTERACT_MAX_X ||
        ev.target?.closest?.(".tdr-node")
      ) {
        return;
      }
      const hit = resolveTappedRecord(ev);
      if (hit) {
        dispatchJump(currentOutline, hit.turn);
      }
    });
  }

  if (railNav) {
    railNav.addEventListener("wheel", ev => {
      const delta = ev.deltaY || (ev.shiftKey && ev.deltaX);
      if (dropzoneActive || !delta || activeSessionTotalTurns <= MAX_VISIBLE_NODES || scrubPointerDown) return;
      const nearest = findClosestRecord(ev.clientY, Infinity);
      if (!nearest) return;
      ev.preventDefault();
      const step = Math.sign(delta) * (ev.shiftKey ? MAX_VISIBLE_NODES : 1);
      const anchor = nearest.turn.index - nodeRecords.indexOf(nearest) + 11;
      requestRange(Math.max(0, Math.min(activeSessionTotalTurns - 1, anchor + step)));
    }, { passive: false });
    railNav.addEventListener("keydown", ev => {
      const index = Number(ev.target?.dataset?.turnIdx);
      if (!Number.isSafeInteger(index)) return;
      const target = new Map([["ArrowUp", index - 1], ["ArrowDown", index + 1],
        ["Home", 0], ["End", activeSessionTotalTurns - 1],
        ["PageUp", index - MAX_VISIBLE_NODES], ["PageDown", index + MAX_VISIBLE_NODES]]).get(ev.key);
      if (target == null) return;
      ev.preventDefault();
      requestRange(Math.max(0, Math.min(activeSessionTotalTurns - 1, target)), false, true);
    });
    railNav.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || !ev.isPrimary || !currentOutline) return;
      navHandledPress = true;
      // 指针捕获会把松手目标改为导航容器。先记录实际按下的节点，避免动画位移改变单击目标。
      scrubPointerDown = {
        pointerId: ev.pointerId, startY: ev.clientY, sessionKey: activeSessionKey,
        turn: resolveTappedRecord(ev)?.turn,
      };
      isScrubbing = false;
      try {
        railNav.setPointerCapture(ev.pointerId);
      } catch {}
      revealRail(ev.clientY);
      updateWaveFromPointer(ev.clientY);
    });
    railNav.addEventListener("pointermove", (ev) => {
      if (!scrubPointerDown || scrubPointerDown.pointerId !== ev.pointerId ||
          scrubPointerDown.sessionKey !== activeSessionKey || !currentOutline) return;
      if (typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
        scrubPointerDown = null;
        isScrubbing = false;
        return;
      }
      if (!isScrubbing) {
        if (Math.abs(ev.clientY - scrubPointerDown.startY) <= 4) return;
        isScrubbing = true;
      }
      targetPointerY = ev.clientY;
      targetWave = 1;
      scheduleDockFrame();

      const closestRec = findClosestRecord(ev.clientY, Infinity);
      if (closestRec) syncCaptionToRecord(closestRec);
    });
    // 结束鼠标拖拽滑动选轮次状态，并在松手时触发跳转到最后悬停的目标轮次
    const finishScrub = (ev) => {
      const press = scrubPointerDown;
      if (!press || press.pointerId !== ev.pointerId) return;
      const wasScrubbing = isScrubbing;
      scrubPointerDown = null;
      isScrubbing = false;
      if (!currentOutline || press.sessionKey !== activeSessionKey || ev.button !== 0) return;
      if (!wasScrubbing) {
        const tapped = nodeRecords.find(rec => sameTurn(rec.turn, press.turn));
        if (tapped && ev.clientX <= RAIL_INTERACT_MAX_X) dispatchJump(currentOutline, tapped.turn);
        return;
      }
      const hit = findClosestRecord(ev.clientY, Infinity);
      if (hit) dispatchJump(currentOutline, hit.turn);
      if (ev.clientX > RAIL_INTERACT_MAX_X) {
        collapseAllNow();
      }
    };
    railNav.addEventListener("pointerup", finishScrub);
    // 另一触点取消时保留主指针正在进行的手势。
    const cancelScrub = (ev) => {
      if (scrubPointerDown?.pointerId !== ev.pointerId) return;
      scrubPointerDown = null;
      isScrubbing = false;
    };
    railNav.addEventListener("pointercancel", cancelScrub);
    railNav.addEventListener("lostpointercapture", cancelScrub);
  }

  const { hasFileDragTypes, captureDrop, readDroppedPayload } = window.hubFileDragAndDrop;

  // 刷新拖拽保活看门狗：若拖拽在窗口外取消导致未收到 dragleave，超时后自动收起投递层绝不遮挡点击
  function refreshDropWatchdog(timeoutMs = 1200) {
    if (dropWatchdogTimer) clearTimeout(dropWatchdogTimer);
    dropWatchdogTimer = setTimeout(() => {
      dropWatchdogTimer = null;
      if (!hostExternalDragActive) {
        exitDropzoneMode();
      }
    }, timeoutMs);
  }

  // 展开右侧 Side Chat 全宽毛玻璃附件投递层（屏蔽 Electron 沙箱下 Codex Webview 吞掉非图片拖拽的问题）
  function enterDropzoneMode({ fromHost = false } = {}) {
    if (!dropzoneActive) {
      scrubPointerDown = null;
      isScrubbing = false;
      dropzoneEnteredAt = Date.now();
    }
    dropzoneActive = true;
    closeReader();
    hideCaption();
    document.body.classList.remove("is-revealed");
    document.body.classList.add("is-dropzone");
    if (dropOverlay) dropOverlay.hidden = false;
    setHostUiMode("dropzone");
    if (!fromHost) {
      refreshDropWatchdog(1400);
    }
  }

  // 立即退出附件投递层并恢复透明隐形感应带状态
  function exitDropzoneMode(dropReceived = false) {
    if (dropWatchdogTimer) {
      clearTimeout(dropWatchdogTimer);
      dropWatchdogTimer = null;
    }
    hostExternalDragActive = false;
    previewingFileDrag = false;
    if (!dropzoneActive && hostMode !== "dropzone" && !dropReceived) return;
    dropzoneActive = false;
    document.body.classList.remove("is-dropzone");
    if (dropOverlay) dropOverlay.hidden = true;
    setHostUiMode("sensor", dropReceived);
  }

  // 经过窄边的外部纯图片继续交给 Codex。已展开的投递区保留到松手，避免中途切换接收窗口丢件。
  function handleFileDrag(ev) {
    const dt = ev.dataTransfer;
    if (!hasFileDragTypes(dt)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    dt.dropEffect = "copy";
    if (!dropzoneActive && !hostExternalDragActive && document.body.dataset.harness === "codex" &&
        dt.items?.length && Array.from(dt.items).every(item =>
          item.kind === "file" && /^image\/(png|jpeg|webp)$/i.test(item.type))) return;
    previewingFileDrag = false;
    if (ev.type === "dragenter" || !dropzoneActive) enterDropzoneMode();
    else refreshDropWatchdog();
  }
  window.addEventListener("dragenter", handleFileDrag, true);
  window.addEventListener("dragover", handleFileDrag, true);
  window.addEventListener("dragleave", (ev) => {
    if (ev.relatedTarget === null && !hostExternalDragActive) {
      // 从 10px/18px 窄感应带异步 IPC 扩宽到 100% 期间（约 15~50ms），鼠标向右快速划入 Side Chat 会短暂飞出尚未扩宽的 iframe；
      // 保留 360ms 扩宽保护窗并交由看门狗兜底收起，防止刚拖进右侧对话框投递层就被提前关掉
      if (Date.now() - dropzoneEnteredAt < 360 || (window.innerWidth || 0) < 80) {
        refreshDropWatchdog(520);
        return;
      }
      exitDropzoneMode();
    }
  });
  window.addEventListener("drop", async (ev) => {
    const dt = ev.dataTransfer;
    if (!hasFileDragTypes(dt)) return;
    const revision = dragRevision;
    const captured = captureDrop(dt);
    if (!captured.filePaths.length && !captured.unread.length && !captured.rejected.size) {
      if (!Array.from(dt.types || []).some(type => String(type).toLowerCase() === "files")) {
        exitDropzoneMode();
        return;
      }
      captured.unread.push({});
    }
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const dropId = ++nextDropId;
    exitDropzoneMode(dropId);
    const previewOnly = Boolean(ev.altKey);
    // 宿主已在 exitDropzoneMode(dropId) 的松手登记中按 (bridge, harness) 占位保序；网页并行读取并立即回传载荷，异常时回报失败以释放占位
    try {
      const payload = await readDroppedPayload(captured);
      vscode.postMessage({
        type: "attachDroppedFiles",
        dropId,
        dragId: captured.internal?.dragId,
        dragRevision: revision,
        ...(previewOnly ? { previewOnly: true } : {}),
        ...payload,
      });
    } catch (err) {
      vscode.postMessage({
        type: "attachDroppedFiles",
        dropId,
        dragRevision: revision,
        filePaths: [],
        entries: [],
        failures: [{ path: "", error: String(err?.message || err || "Failed to read dropped files") }],
      });
    }
  }, true);

  window.addEventListener("resize", () => {
    scheduleDockFrame();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    latestJump = null;
    closeReader();
    syncJumpIndicators();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (!dropzoneActive && (reading || currentOutline?.start != null)) {
        closeReader();
        requestRange(null);
      }
      scrubPointerDown = null;
      isScrubbing = false;
      exitDropzoneMode();
      collapseAllNow();
    }
  });

  window.addEventListener("blur", () => {
    scrubPointerDown = null;
    isScrubbing = false;
    // Finder 拖入时 Webview 可能处于失焦状态。拖放由 drop、离开、取消或超时结束。
    if (dropzoneActive) return;
    if (Date.now() - lastJumpDispatchedAt < 500 && document.body.classList.contains("is-revealed")) {
      if (!transientHintText) {
        hideCaption();
        setHostUiMode("rail");
      }
      if (postJumpBlurCollapseTimer) clearTimeout(postJumpBlurCollapseTimer);
      postJumpBlurCollapseTimer = setTimeout(() => {
        postJumpBlurCollapseTimer = null;
        if (!document.hasFocus() && !isScrubbing) {
          collapseAllNow();
        }
      }, transientHintText ? 1500 : 650);
      return;
    }
    collapseAllNow();
  });

  window.addEventListener("message", (event) => {
    // VS Code 包装页通过同源 postMessage 转发；API 引导会重写 window.parent，不能用它比对宿主。
    if (event.origin !== window.origin || event.origin === "null" || !event.origin || !event.source) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "turnOutlineState") {
      renderOutline(msg.outline || null);
      if (!dropzoneActive && Number.isSafeInteger(msg.jumpIndex)) {
        const target = currentOutline?.turns.find(t => t.index === msg.jumpIndex);
        if (target) dispatchJump(currentOutline, target);
      } else if (Number.isSafeInteger(msg.focusIndex)) {
        nodeRecords.find(rec => rec.turn.index === msg.focusIndex)?.btn.focus({ preventScroll: true });
      }
    } else if (msg.type === "previewFileDrag") {
      if (msg.revision !== dragRevision || hostExternalDragActive || (dropzoneActive && !previewingFileDrag)) return;
      if (msg.active) {
        previewingFileDrag = true;
        enterDropzoneMode();
      } else if (previewingFileDrag) exitDropzoneMode();
    } else if (msg.type === "externalDragState") {
      if (Number.isSafeInteger(msg.revision)) {
        if (msg.revision < dragRevision) return;
        dragRevision = msg.revision;
      }
      previewingFileDrag = false;
      hostExternalDragActive = Boolean(msg.active);
      if (hostExternalDragActive) {
        enterDropzoneMode({ fromHost: true });
      } else {
        exitDropzoneMode();
      }
    } else if (msg.type === "turnTextUpdate") {
      if (!reading || dropzoneActive || msg.sessionId !== currentOutline?.sessionId ||
          !sameTurn(reading.turn, msg.turn) || reading.turn.answerKey !== msg.turn.answerKey) return;
      if (!msg.content) return closeReader();
      reading.content = msg.content;
      if (!reader.hidden) document.getElementById("turnAnswer").textContent = msg.content.answer || "No public reply recorded yet.";
    } else if (msg.type === "turnJumpResult") {
      if (!latestJump || latestJump.sessionKey !== activeSessionKey || msg.sessionId !== currentOutline?.sessionId ||
          msg.jumpReqId !== latestJump.reqId || msg.turnIndex !== latestJump.index) return;

      if (msg.status === "transcript") {
        prepareReader(msg.content);
      } else if (msg.status === "local") {
        if (reading) {
          clearTimeout(reading.timer);
          reading.show();
        }
        latestJump = null;
      } else if (msg.status === "confirmed") {
        if (!reading?.engaged) closeReader();
        confirmedTurn = latestJump.turn;
        activeTurnIdx = latestJump.index;
        latestJump = null;
        setJumpHint();
        if (!nodeRecords.some(rec => rec.turn.index === activeTurnIdx)) return renderOutline(currentOutline);
      } else if (msg.status === "dispatched") {
        // 派发结束等待，保留请求身份以接收同一轮次的后续确认。
        latestJump.dispatched = true;
        if (!reading) setJumpHint(latestJump.index, "Jump request sent");
      } else if (msg.status === "failed") {
        if (["outline_changed", "session_changed", "cancelled", "session_unconfirmed", "ax_session_unverified"].includes(msg.reason)) closeReader();
        let hint = "Jump failed · click to retry";
        if (msg.reason === "accessibility_permission") hint = "Allow Accessibility in Settings";
        else if (msg.reason === "session_unconfirmed") hint = "Select this conversation in Codex and retry";
        else if (msg.reason === "outline_changed") hint = "Turns changed · select a dot again";
        else if (msg.reason === "ax_page_limit" || msg.reason === "ax_page_boundary") hint = "Turn not reached · click to continue";
        else if (msg.reason === "missing_tool") hint = "Install xdotool on X11 or use Alt+↑/↓ in chat";
        else if (msg.shortcutHint) hint = `Try ${msg.shortcutHint} in chat`;
        if (!reading) setJumpHint(latestJump.index, hint);
        latestJump = null;
      }
      syncJumpIndicators();
    }
  });

  vscode.postMessage({ type: "ready" });
})();
