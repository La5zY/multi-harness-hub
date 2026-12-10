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
  let transientHintTimer = null;
  let collapseRailTimer = null;
  let postJumpBlurCollapseTimer = null;
  let isScrubbing = false;
  let scrubPointerDown = null; // { pointerId, startY }
  let lastJumpDispatchedAt = 0;
  let jumpSeq = 0;
  let hostMode = "sensor"; // "sensor" | "rail" | "preview"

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
    const renderedSummary = transientHintText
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
    if (revealed && bestRec && targetWave > 0.22) {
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
    setHostUiMode("sensor");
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

  // 点击或滑动松手时，把空心靶环切到目标节点并通知扩展在右侧对话框原地滚动跳转
  function dispatchJump(outline, turn) {
    if (!outline || !turn) return;
    lastJumpDispatchedAt = Date.now();
    activeTurnIdx = turn.index;
    for (const rec of nodeRecords) {
      rec.btn.classList.toggle("is-active", rec.turn.index === turn.index);
    }
    scheduleDockFrame();
    const reqId = ++jumpSeq;
    vscode.postMessage({
      type: "jumpToSessionTurn",
      jumpReqId: reqId,
      harness: outline.harness,
      sessionId: outline.sessionId,
      sessionTitle: outline.sessionTitle || "",
      projectPath: outline.projectPath || "",
      turnIndex: turn.index,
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

  // 接收后端发来的最新会话轮次列表并重建微缩点阵（新发送对话使总轮数增加时自动将靶环推进到最新一轮）
  function renderOutline(outline) {
    currentOutline = outline || null;
    const allTurns = Array.isArray(outline?.turns) ? outline.turns : [];
    if (!railNav || !outline || !outline.sessionId || allTurns.length === 0) {
      nodeRecords = [];
      if (railNav) railNav.hidden = true;
      collapseAllNow();
      return;
    }

    const sKey = `${outline.harness}:${outline.sessionId}`;
    const lastTurn = allTurns[allTurns.length - 1];
    const totalCount = Number(outline.totalTurns) || allTurns.length;
    const switchedOrGrew = sKey !== activeSessionKey || totalCount !== activeSessionTotalTurns;
    if (switchedOrGrew || activeTurnIdx < 0 || !allTurns.some((t) => t.index === activeTurnIdx)) {
      activeSessionKey = sKey;
      activeSessionTotalTurns = totalCount;
      activeTurnIdx = lastTurn.index;
    }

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
        if (Date.now() - lastJumpDispatchedAt < 260) return;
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
      if (ev.clientX <= RAIL_INTERACT_MAX_X) {
        revealRail(ev.clientY);
        updateWaveFromPointer(ev.clientY);
      }
    });
    railStage.addEventListener("pointermove", (ev) => {
      if (isScrubbing) return;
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
      if (ev.clientX > RAIL_INTERACT_MAX_X) {
        collapseAllNow();
      }
    });
    railStage.addEventListener("click", (ev) => {
      if (
        !currentOutline ||
        Date.now() - lastJumpDispatchedAt < 260 ||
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
      if (ev.button !== 0) return;
      scrubPointerDown = { pointerId: ev.pointerId, startY: ev.clientY };
      isScrubbing = false;
      revealRail(ev.clientY);
      updateWaveFromPointer(ev.clientY);
    });
    railNav.addEventListener("pointermove", (ev) => {
      if (!scrubPointerDown || !currentOutline) return;
      if (!isScrubbing) {
        if (Math.abs(ev.clientY - scrubPointerDown.startY) <= 4) return;
        isScrubbing = true;
        try {
          railNav.setPointerCapture(scrubPointerDown.pointerId);
        } catch {}
      }
      targetPointerY = ev.clientY;
      targetWave = 1;
      scheduleDockFrame();

      const closestRec = findClosestRecord(ev.clientY, Infinity);
      if (closestRec) {
        activeTurnIdx = closestRec.turn.index;
        for (const rec of nodeRecords) {
          rec.btn.classList.toggle("is-active", rec === closestRec);
        }
        syncCaptionToRecord(closestRec);
      }
    });
    // 结束鼠标拖拽滑动选轮次状态，并在松手时触发跳转到最后悬停的目标轮次
    const finishScrub = (ev) => {
      const hadDown = Boolean(scrubPointerDown);
      const wasScrubbing = isScrubbing;
      const capId = scrubPointerDown ? scrubPointerDown.pointerId : ev.pointerId;
      scrubPointerDown = null;
      isScrubbing = false;
      if (!wasScrubbing) {
        if (hadDown && ev.button === 0 && currentOutline && ev.clientX <= RAIL_INTERACT_MAX_X) {
          const tapped = resolveTappedRecord(ev);
          if (tapped) dispatchJump(currentOutline, tapped.turn);
        }
        return;
      }
      try {
        railNav.releasePointerCapture(capId);
      } catch {}
      if (currentOutline) {
        const hit = nodeRecords.find((r) => r.turn.index === activeTurnIdx);
        if (hit) dispatchJump(currentOutline, hit.turn);
      }
      if (ev.clientX > RAIL_INTERACT_MAX_X) {
        collapseAllNow();
      }
    };
    railNav.addEventListener("pointerup", finishScrub);
    railNav.addEventListener("pointercancel", () => {
      scrubPointerDown = null;
      isScrubbing = false;
    });
  }

  // 拖拽文件或图片跨过左边缘松手在感应带上时，直接转发挂载到当前右侧聊天附件栏
  window.addEventListener("dragover", (ev) => {
    ev.preventDefault();
  });
  window.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    const dt = ev.dataTransfer;
    if (!dt) return;
    const uriList =
      dt.getData("application/vnd.code.uri-list") ||
      dt.getData("text/uri-list") ||
      "";
    const uris = uriList
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith("#"));
    const entries = [];
    if (uris.length === 0 && dt.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files).slice(0, 12)) {
        if (file.size > 25 * 1024 * 1024) continue;
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = "";
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        const fname = file.name || "attachment";
        entries.push({ relPath: fname, name: fname, base64: btoa(bin) });
      }
    }
    if (uris.length > 0 || entries.length > 0) {
      vscode.postMessage({ type: "attachDroppedFiles", uris, entries });
    }
  });

  window.addEventListener("resize", () => {
    scheduleDockFrame();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      scrubPointerDown = null;
      isScrubbing = false;
      collapseAllNow();
    }
  });

  window.addEventListener("blur", () => {
    scrubPointerDown = null;
    isScrubbing = false;
    if (Date.now() - lastJumpDispatchedAt < 500 && document.body.classList.contains("is-revealed")) {
      if (postJumpBlurCollapseTimer) clearTimeout(postJumpBlurCollapseTimer);
      postJumpBlurCollapseTimer = setTimeout(() => {
        postJumpBlurCollapseTimer = null;
        if (!document.hasFocus() && !isScrubbing) {
          collapseAllNow();
        }
      }, 1800);
      return;
    }
    collapseAllNow();
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "turnOutlineState") {
      renderOutline(msg.outline || null);
    } else if (msg.type === "turnJumpUnsupported") {
      if (
        !currentOutline ||
        (msg.sessionId && msg.sessionId !== currentOutline.sessionId) ||
        (msg.jumpReqId && msg.jumpReqId !== jumpSeq)
      ) {
        return;
      }
      const turns = Array.isArray(currentOutline?.turns) ? currentOutline.turns : [];
      const total = Math.max(1, Number(msg.totalTurns) || activeSessionTotalTurns || 1);
      activeTurnIdx = turns.length > 0 ? turns[turns.length - 1].index : total - 1;
      for (const rec of nodeRecords) {
        rec.btn.classList.toggle("is-active", rec.turn.index === activeTurnIdx);
      }
      if (msg.reason === "accessibility_permission" || msg.shortcutHint) {
        if (transientHintTimer) clearTimeout(transientHintTimer);
        transientHintText =
          msg.reason === "accessibility_permission"
            ? "Allow Accessibility in Settings"
            : `${msg.shortcutHint} in chat`;
        transientHintTimer = setTimeout(() => {
          transientHintTimer = null;
          transientHintText = "";
          scheduleDockFrame();
        }, 2400);
      }
      scheduleDockFrame();
    }
  });

  vscode.postMessage({ type: "ready" });
})();
