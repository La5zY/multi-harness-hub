/**
 * 右侧 Side Chat 左边界微缩对话轮次追踪轨交互脚本（Codex 极简裸点 × Apple macOS Dock 磁吸波浪缩放 × 无框悬浮文字摘要）：
 * - 鼠标悬停节点时，在放大焦点圆点右侧以一条 9px 细导引线浮现无框单行文字摘要（零背景卡片框、零 Peek 按钮、零点击拦截）；
 * - 智能精简采样（最多 22 枚微缩锚点），静止总高始终控制在 ~50..106px 短簇，点击或按住滑动松手直接原地跳转对应对话轮次。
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
  const RAIL_INTERACT_MAX_X = 22;

  let currentOutline = null;
  let activeTurnIdx = -1;
  let activeSessionKey = "";
  let focalTurnIdx = -1;
  let captionTurnIdx = -1;
  let collapseRailTimer = null;
  let isScrubbing = false;
  let scrubPointerDown = null; // { pointerId, startY }
  let hostMode = "sensor"; // "sensor" | "rail" | "preview"

  let nodeRecords = []; // [{ btn, dot, tickAfter, turn, summary }]
  let targetPointerY = 0;
  let smoothPointerY = 0;
  let targetWave = 0;
  let smoothWave = 0;
  let dockRafId = null;
  let pointerInitialized = false;

  function setHostUiMode(nextMode) {
    if (hostMode === nextMode) return;
    hostMode = nextMode;
    vscode.postMessage({ type: "setRailUiState", mode: nextMode });
  }

  // 提取干净精炼的单行无框摘要（剔除 Markdown 符号、代码块、路径噪音）
  function summarizeTurnPrompt(raw) {
    let s = String(raw || "")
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

  // 超长会话（如 100+ 轮）智能收敛为最多 22 枚紧凑微缩点：前 7 枚均匀覆盖早期关键阶段，后 15 枚 1:1 对应最近连续轮次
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

  function computeRestMetrics(nodeCount) {
    const n = Math.max(1, nodeCount);
    const baseNodeH = n <= 8 ? 6.0 : n <= 14 ? 5.2 : 4.5;
    const baseTickH = n <= 10 ? 1.4 : 0.35;
    const baseDot = n <= 10 ? 2.6 : 2.35;
    const baseActive = n <= 10 ? 6.4 : 5.8;
    return { baseNodeH, baseTickH, baseDot, baseActive };
  }

  function hideCaption() {
    captionTurnIdx = -1;
    if (hoverCaption) {
      hoverCaption.classList.remove("is-visible");
      hoverCaption.hidden = true;
    }
  }

  function syncCaptionToRecord(rec) {
    if (!hoverCaption || !rec || !document.body.classList.contains("is-revealed")) {
      hideCaption();
      if (document.body.classList.contains("is-revealed")) {
        setHostUiMode("rail");
      }
      return;
    }
    setHostUiMode("preview");
    if (captionTurnIdx !== rec.turn.index) {
      captionTurnIdx = rec.turn.index;
      if (hoverIdxEl) {
        hoverIdxEl.textContent = `#${rec.turn.turnNumber}`;
      }
      if (hoverTextEl) {
        hoverTextEl.textContent = rec.summary;
      }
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

  function setFocalTurn(turnIdx) {
    if (focalTurnIdx === turnIdx) return;
    focalTurnIdx = turnIdx;
    for (const rec of nodeRecords) {
      rec.btn.classList.toggle("is-focal", rec.turn.index === turnIdx);
    }
  }

  // 无振荡 Apple Dock 光标锚定波浪求解器 + 无框悬浮摘要实时跟随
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
    let bestWeight = 0.34;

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
    if (revealed && bestRec && targetWave > 0.25) {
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

  function scheduleDockFrame() {
    if (dockRafId !== null) return;
    dockRafId = requestAnimationFrame(applyDockWaveFrame);
  }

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
    const clusterTop = Math.max(8, (stageH - restTotalH) * 0.5);
    const clusterBottom = clusterTop + restTotalH;
    const distOutside =
      clientY < clusterTop
        ? clusterTop - clientY
        : clientY > clusterBottom
          ? clientY - clusterBottom
          : 0;

    targetWave = distOutside > 22 ? 0 : Math.max(0, 1 - distOutside / 24);
    scheduleDockFrame();
  }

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

  function collapseAllNow() {
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    setFocalTurn(-1);
    hideCaption();
    targetWave = 0;
    pointerInitialized = false;
    document.body.classList.remove("is-revealed");
    setHostUiMode("sensor");
    scheduleDockFrame();
  }

  function scheduleCollapseAll(delay = 65) {
    if (collapseRailTimer) clearTimeout(collapseRailTimer);
    collapseRailTimer = setTimeout(() => {
      collapseRailTimer = null;
      if (isScrubbing) return;
      collapseAllNow();
    }, delay);
  }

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

  function dispatchJump(outline, turn) {
    if (!outline || !turn) return;
    activeTurnIdx = turn.index;
    for (const rec of nodeRecords) {
      rec.btn.classList.toggle("is-active", rec.turn.index === turn.index);
    }
    scheduleDockFrame();
    vscode.postMessage({
      type: "jumpToSessionTurn",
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
    const switchedSession = sKey !== activeSessionKey;
    if (switchedSession || activeTurnIdx < 0 || !allTurns.some((t) => t.index === activeTurnIdx)) {
      activeSessionKey = sKey;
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
      // 摘要文字纯展示不交互：鼠标一旦移出左侧 22px 圆点列进入聊天正文区，立即收回隐形，绝不阻挡聊天框点击与选词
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
      if (!currentOutline || ev.clientX > RAIL_INTERACT_MAX_X || ev.target?.closest?.(".tdr-node")) {
        return;
      }
      const hit = findClosestRecord(ev.clientY, 18);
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
    const finishScrub = (ev) => {
      const wasScrubbing = isScrubbing;
      const capId = scrubPointerDown ? scrubPointerDown.pointerId : ev.pointerId;
      scrubPointerDown = null;
      isScrubbing = false;
      if (!wasScrubbing) return;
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

  // 拖拽文件/图片跨过 Side Chat 左边界松手在感应带上时，无缝转发挂载至当前 Side Chat 附件栏（零死区）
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
    collapseAllNow();
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "turnOutlineState") {
      renderOutline(msg.outline || null);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
