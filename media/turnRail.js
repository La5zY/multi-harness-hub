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
  let pendingJump = null;
  let hostMode = "sensor"; // "sensor" | "rail" | "preview" | "dropzone"
  let dropzoneActive = false;
  let dropzoneEnteredAt = 0;
  let hostExternalDragActive = false;
  let dropWatchdogTimer = null;

  let nodeRecords = []; // [{ btn, dot, tickAfter, turn, summary }]
  let targetPointerY = 0;
  let smoothPointerY = 0;
  let targetWave = 0;
  let smoothWave = 0;
  let dockRafId = null;
  let pointerInitialized = false;

  // 通知宿主切换悬浮层宽度档位（隐形窄感应带 / 仅显圆点列 / 展开无框文字摘要宽度）
  function setHostUiMode(nextMode) {
    if (hostMode === nextMode) return;
    hostMode = nextMode;
    vscode.postMessage({ type: "setRailUiState", mode: nextMode });
  }

  // 把用户原始提问清洗成干净易读的一句话无框摘要（去掉代码块、Markdown 符号与序号前缀）
  function summarizeTurnPrompt(raw) {
    const s = String(raw || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[[^\]]*]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
      .replace(/^[\s>#*\-+0-9.)]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "Conversation turn";
    return s.length > 34 ? s.slice(0, 34).trimEnd() + "…" : s;
  }

  // 将超长对话（如 100+ 轮）压缩为最多 22 枚节点：前 7 枚均匀保留早期里程碑，后 15 枚完整保留最近连续对话
  function sampleCompactTurns(turns, activeIdx) {
    if (!Array.isArray(turns) || turns.length <= MAX_VISIBLE_NODES) {
      return turns || [];
    }
    const recentCount = 15;
    const headBudget = MAX_VISIBLE_NODES - recentCount;
    const earlyPool = turns.slice(0, turns.length - recentCount);
    const tailTurns = turns.slice(turns.length - recentCount);
    const picked = [];
    const seen = new Set();

    for (let k = 0; k < headBudget; k++) {
      const idx =
        headBudget === 1
          ? 0
          : Math.min(
              earlyPool.length - 1,
              Math.round((k * (earlyPool.length - 1)) / (headBudget - 1))
            );
      const t = earlyPool[idx];
      if (t && !seen.has(t.index)) {
        seen.add(t.index);
        picked.push(t);
      }
    }
    for (const t of tailTurns) {
      if (t && !seen.has(t.index)) {
        seen.add(t.index);
        picked.push(t);
      }
    }
    if (activeIdx >= 0 && !seen.has(activeIdx)) {
      const actTurn = turns.find((t) => t.index === activeIdx);
      if (actTurn) {
        picked.push(actTurn);
        picked.sort((a, b) => a.index - b.index);
      }
    }
    return picked;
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

    let bestRec = null;
    let bestWeight = 0.3;

    for (let i = 0; i < n; i++) {
      const rec = nodeRecords[i];
      const w = weights[i];
      if (w > bestWeight) {
        bestWeight = w;
        bestRec = rec;
      }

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

    setFocalTurn(bestRec ? bestRec.turn.index : -1);
    const hintRecord = transientHintText && nodeRecords.find(rec => rec.turn.index === transientHintTurnIdx);
    if (revealed && hintRecord) {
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

  // 仅请求跳转，收到宿主的确认回执后再移动空心环。
  function dispatchJump(outline, turn) {
    if (!outline || !turn) return;
    lastJumpDispatchedAt = Date.now();
    const reqId = ++jumpSeq;
    pendingJump = { reqId, sessionKey: activeSessionKey, index: turn.index, turn };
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
      turnNumber: turn.turnNumber,
      totalTurns: outline.totalTurns,
      prompt: turn.prompt || "",
    });
  }

  // 根据指针松手位置解析最匹配的轮次节点（优先取当前放大中的焦点节点，兼容首次点击跨 iframe 聚焦时节点位移）
  function resolveTappedRecord(ev) {
    const directBtn = ev?.target?.closest?.(".tdr-node");
    if (directBtn) {
      const directHit = nodeRecords.find((r) => r.btn === directBtn);
      if (directHit) return directHit;
    }
    if (focalTurnIdx >= 0) {
      const focalHit = nodeRecords.find((r) => r.turn.index === focalTurnIdx);
      if (focalHit) {
        const rect = focalHit.btn.getBoundingClientRect();
        if (Math.abs(rect.top + rect.height * 0.5 - ev.clientY) <= 18) {
          return focalHit;
        }
      }
    }
    return findClosestRecord(ev.clientY, 20);
  }

  // 来源记录被替换或重新排序后，旧手势和异步回执不能套用到相同序号的新提问。
  function sameTurn(a, b) {
    return a && b && a.index === b.index && a.turnId === b.turnId &&
      a.prompt === b.prompt && a.timestamp === b.timestamp && a.messageId === b.messageId;
  }

  // 接收后端发来的最新会话轮次列表并重建微缩点阵（新发送对话使总轮数增加时自动将靶环推进到最新一轮）
  function renderOutline(outline) {
    const previousTurns = currentOutline?.turns;
    const previousTail = previousTurns?.[previousTurns.length - 1]?.index;
    const previousActive = previousTurns?.find(t => t.index === activeTurnIdx);
    currentOutline = outline || null;
    const allTurns = Array.isArray(outline?.turns) ? outline.turns : [];
    if (!railNav || !outline || !outline.sessionId || allTurns.length === 0) {
      pendingJump = null;
      scrubPointerDown = null;
      activeSessionKey = "";
      activeTurnIdx = -1;
      activeSessionTotalTurns = 0;
      setJumpHint();
      nodeRecords = [];
      if (railNav) railNav.hidden = true;
      collapseAllNow();
      return;
    }

    const sKey = `${outline.harness}:${outline.sessionId}`;
    if (sKey !== activeSessionKey || (pendingJump && !allTurns.some(t => sameTurn(t, pendingJump.turn)))) {
      pendingJump = null;
      setJumpHint();
    }
    const lastTurn = allTurns[allTurns.length - 1];
    const totalCount = Number(outline.totalTurns) || allTurns.length;
    const followTail = totalCount > activeSessionTotalTurns && !pendingJump && activeTurnIdx === previousTail;
    if (sKey !== activeSessionKey || followTail || !allTurns.some(t => sameTurn(t, previousActive))) {
      activeTurnIdx = lastTurn.index;
    }
    activeSessionKey = sKey;
    activeSessionTotalTurns = totalCount;

    const displayTurns = sampleCompactTurns(allTurns, activeTurnIdx);
    railNav.innerHTML = "";
    railNav.hidden = false;
    nodeRecords = [];

    displayTurns.forEach((turn, i) => {
      const summary = summarizeTurnPrompt(turn.prompt);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tdr-node" + (turn.index === activeTurnIdx ? " is-active" : "");
      btn.dataset.turnIdx = String(turn.index);
      btn.setAttribute("aria-label", `Turn #${turn.turnNumber}: ${summary}`);

      const dot = document.createElement("span");
      dot.className = "tdr-dot";
      btn.appendChild(dot);

      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (ev.detail > 0 && navHandledPress) return;
        if (ev.detail === 0) {
          const rect = btn.getBoundingClientRect();
          revealRail(rect.top + rect.height / 2);
        }
        dispatchJump(outline, turn);
      });

      railNav.appendChild(btn);
      let tickAfter = null;
      if (i < displayTurns.length - 1) {
        tickAfter = document.createElement("span");
        tickAfter.className = "tdr-tick";
        tickAfter.setAttribute("aria-hidden", "true");
        railNav.appendChild(tickAfter);
      }
      nodeRecords.push({ btn, dot, tickAfter, turn, summary });
    });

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

  // 检测拖入事件是否携带任何本地文件、文件夹或 VS Code 资源引用（兼容 Finder、微信、桌面与左侧文件树）
  function hasFileDragTypes(dt) {
    if (!dt || !dt.types) return false;
    const types = Array.from(dt.types).map((t) => String(t).toLowerCase());
    return (
      types.includes("files") ||
      types.includes("application/x-harness-hub-entry") ||
      types.includes("application/vnd.code.uri-list") ||
      types.includes("text/uri-list") ||
      types.includes("resourceurls") ||
      types.includes("codefiles") ||
      types.includes("codeeditors")
    );
  }

  // 将 `file://`（含 `file://localhost/...`）URI 或本地路径字符串规范化还原为磁盘绝对路径
  function decodeDroppedFileUri(raw) {
    const t = String(raw || "").trim();
    if (!t || t.startsWith("#")) return "";
    if (/^file:\/\//i.test(t)) {
      let rest = t.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
      try {
        rest = decodeURIComponent(rest);
      } catch {}
      if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
      return rest;
    }
    if (t.startsWith("/") || /^[A-Za-z]:[\\/]/.test(t)) return t;
    return "";
  }

  // 从拖拽 DataTransfer 中提取全部可用的本地文件与文件夹路径
  function extractDroppedFilePaths(dt) {
    const out = [];
    if (!dt) return out;
    // 对解析出的本地路径去重后追加至待挂载列表
    const pushPath = (raw) => {
      const clean = decodeDroppedFileUri(raw);
      if (clean && !out.includes(clean)) out.push(clean);
    };

    try {
      const hubRaw = dt.getData("application/x-harness-hub-entry");
      if (hubRaw) {
        const parsed = JSON.parse(hubRaw);
        if (parsed?.path) pushPath(parsed.path);
      }
    } catch {}

    for (const jsonMime of ["CodeFiles", "ResourceURLs"]) {
      try {
        const raw = dt.getData(jsonMime);
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) arr.forEach(pushPath);
        }
      } catch {}
    }

    for (const listMime of ["application/vnd.code.uri-list", "text/uri-list"]) {
      try {
        const raw = dt.getData(listMime);
        if (raw) {
          raw
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith("#"))
            .forEach(pushPath);
        }
      } catch {}
    }

    try {
      const edRaw = dt.getData("CodeEditors");
      if (edRaw) {
        const arr = JSON.parse(edRaw);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item?.resource?.fsPath) pushPath(item.resource.fsPath);
            else if (item?.resource?.path) pushPath(item.resource.path);
          }
        }
      }
    } catch {}

    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const fp = dt.files[i] && dt.files[i].path;
        if (fp) pushPath(fp);
      }
    }
    return out;
  }

  // 将二进制 ArrayBuffer 编码为 Base64 字符串供后端暂存挂载
  function encodeBufferBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  // 当 Electron 沙箱剥离了外部 Finder / 微信文件的 `File.path` 时，通过 `webkitGetAsEntry` / `File` 读取原始字节流与完整文件名
  async function readDroppedEntriesFallback(dt) {
    const results = [];
    const MAX_BYTES = 120 * 1024 * 1024;
    // 递归读取单个沙箱拖拽文件或子文件夹条目
    const readEntry = (entry, prefix) =>
      new Promise((resolve) => {
        if (!entry) return resolve();
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile) {
          entry.file(
            (file) => {
              if (file.size > MAX_BYTES) return resolve();
              file
                .arrayBuffer()
                .then((buf) => {
                  results.push({ relPath, isDir: false, base64: encodeBufferBase64(buf) });
                  resolve();
                })
                .catch(() => resolve());
            },
            () => resolve()
          );
        } else if (entry.isDirectory) {
          results.push({ relPath, isDir: true, base64: "" });
          const reader = entry.createReader();
          const children = [];
          // 循环拉取目录读取器中的全部子项直到返回空批次
          const pump = () => {
            reader.readEntries(
              (batch) => {
                if (!batch || batch.length === 0) {
                  Promise.all(children.map((c) => readEntry(c, relPath))).then(() => resolve());
                } else {
                  children.push(...batch);
                  pump();
                }
              },
              () => resolve()
            );
          };
          pump();
        } else {
          resolve();
        }
      });

    if (dt?.items && dt.items.length > 0) {
      const roots = [];
      for (let i = 0; i < dt.items.length; i++) {
        const it = dt.items[i];
        if (it.kind === "file" && typeof it.webkitGetAsEntry === "function") {
          const ent = it.webkitGetAsEntry();
          if (ent) roots.push(ent);
        }
      }
      if (roots.length > 0) {
        await Promise.all(roots.map((r) => readEntry(r, "")));
        if (results.length > 0) return results;
      }
    }

    if (dt?.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files).slice(0, 16)) {
        if (file.size > MAX_BYTES) continue;
        try {
          const buf = await file.arrayBuffer();
          const fname = file.name || "attachment";
          results.push({ relPath: fname, name: fname, isDir: false, base64: encodeBufferBase64(buf) });
        } catch {}
      }
    }
    return results;
  }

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
      dropzoneEnteredAt = Date.now();
    }
    dropzoneActive = true;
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
  function exitDropzoneMode() {
    if (dropWatchdogTimer) {
      clearTimeout(dropWatchdogTimer);
      dropWatchdogTimer = null;
    }
    hostExternalDragActive = false;
    if (!dropzoneActive && hostMode !== "dropzone") return;
    dropzoneActive = false;
    document.body.classList.remove("is-dropzone");
    if (dropOverlay) dropOverlay.hidden = true;
    setHostUiMode("sensor");
  }

  // 拖拽任意文件（PPTX / PDF / 图片 / 代码 / 文件夹）进入 Side Chat 时接管并转发给官方扩展命令挂载附件
  window.addEventListener("dragenter", (ev) => {
    if (!hasFileDragTypes(ev.dataTransfer)) return;
    ev.preventDefault();
    enterDropzoneMode();
  });
  window.addEventListener("dragover", (ev) => {
    if (!dropzoneActive && !hasFileDragTypes(ev.dataTransfer)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    if (!dropzoneActive) {
      enterDropzoneMode();
    } else {
      refreshDropWatchdog(1200);
    }
  });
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
    ev.preventDefault();
    const dt = ev.dataTransfer;
    exitDropzoneMode();
    if (!dt) return;
    const filePaths = extractDroppedFilePaths(dt);
    let entries = [];
    if (filePaths.length === 0) {
      entries = await readDroppedEntriesFallback(dt);
    }
    if (filePaths.length > 0 || entries.length > 0) {
      vscode.postMessage({ type: "attachDroppedFiles", filePaths, entries });
    }
  });

  window.addEventListener("resize", () => {
    scheduleDockFrame();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      scrubPointerDown = null;
      isScrubbing = false;
      exitDropzoneMode();
      collapseAllNow();
    }
  });

  window.addEventListener("blur", () => {
    scrubPointerDown = null;
    isScrubbing = false;
    if (!hostExternalDragActive) {
      exitDropzoneMode();
    }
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
    } else if (msg.type === "externalDragState") {
      hostExternalDragActive = Boolean(msg.active);
      if (hostExternalDragActive) {
        enterDropzoneMode({ fromHost: true });
      } else {
        exitDropzoneMode();
      }
    } else if (msg.type === "turnJumpResult") {
      if (!pendingJump || pendingJump.sessionKey !== activeSessionKey || msg.sessionId !== currentOutline?.sessionId ||
          msg.jumpReqId !== pendingJump.reqId || msg.turnIndex !== pendingJump.index) return;

      if (msg.status === "confirmed") {
        activeTurnIdx = pendingJump.index;
        pendingJump = null;
        setJumpHint();
        if (nodeRecords.some(rec => rec.turn.index === activeTurnIdx)) {
          for (const rec of nodeRecords) rec.btn.classList.toggle("is-active", rec.turn.index === activeTurnIdx);
        } else {
          renderOutline(currentOutline);
        }
      } else if (msg.status === "dispatched") {
        // 允许同一请求稍后收到 confirmed；派发成功本身不能证明对话已滚动。
        setJumpHint(pendingJump.index, "Jump request sent");
      } else if (msg.status === "failed") {
        let hint = "Jump failed · click to retry";
        if (msg.reason === "accessibility_permission") hint = "Allow Accessibility in Settings";
        else if (msg.reason === "session_unconfirmed") hint = "Select this conversation in Codex and retry";
        else if (msg.reason === "outline_changed") hint = "Turns changed · select a dot again";
        else if (msg.reason === "ax_page_limit" || msg.reason === "ax_page_boundary") hint = "Turn not reached · click to continue";
        else if (msg.shortcutHint) hint = `Try ${msg.shortcutHint} in chat`;
        setJumpHint(pendingJump.index, hint);
        pendingJump = null;
      }
    }
  });

  vscode.postMessage({ type: "ready" });
})();
