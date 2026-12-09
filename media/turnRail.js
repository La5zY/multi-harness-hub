/**
 * 右侧 Side Chat 左边界移入自动悬浮对话轮次目录辅助条前端交互脚本：
 * - 平时保持 12px 隐形左边界感应带（`mode: "sensor"`），不遮挡任何 Side Chat 内容与编辑器分割线；
 * - 鼠标移至 Side Chat 左边界时自动悬浮弹出磨砂胶囊目录条（`mode: "rail"`，`• | • | ... ⦿`）；
 * - 悬停或按住上下滑动圆点时向右展开轮次预览卡（`mode: "preview"`），鼠标移开即刻自动收回隐藏。
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const ICONS = {
    antigravity: `<svg viewBox="0 0 113 113" fill="currentColor" aria-hidden="true"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/></svg>`,
    codex: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`,
    claude: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`,
  };

  const railStage = document.getElementById("railStage");
  const railNav = document.getElementById("turnRailNav");
  const railPopover = document.getElementById("turnRailPopover");

  let currentOutline = null;
  let activeTurnIdx = -1;
  let activeSessionKey = "";
  let previewAnchorEl = null;
  let hidePopoverTimer = null;
  let collapseRailTimer = null;
  let isScrubbing = false;
  let scrubPointerDown = null; // { pointerId, startY }
  let hostMode = "sensor"; // "sensor" | "rail" | "preview"
  let lastPointerX = 0;

  function setHostUiMode(nextMode) {
    if (hostMode === nextMode) return;
    hostMode = nextMode;
    vscode.postMessage({ type: "setRailUiState", mode: nextMode });
  }

  function clearPreviewMarkers() {
    previewAnchorEl = null;
    if (railNav) {
      for (const nd of railNav.querySelectorAll(".tdr-node.is-preview")) {
        nd.classList.remove("is-preview");
      }
    }
  }

  function revealRail() {
    if (!currentOutline || !Array.isArray(currentOutline.turns) || currentOutline.turns.length === 0) {
      return;
    }
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    document.body.classList.add("is-revealed");
    if (hostMode === "sensor") {
      setHostUiMode("rail");
    }
  }

  function collapseAllNow() {
    if (hidePopoverTimer) {
      clearTimeout(hidePopoverTimer);
      hidePopoverTimer = null;
    }
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    clearPreviewMarkers();
    if (railPopover) railPopover.hidden = true;
    document.body.classList.remove("is-revealed");
    setHostUiMode("sensor");
  }

  function scheduleCollapseAll(delay = 135) {
    if (collapseRailTimer) clearTimeout(collapseRailTimer);
    collapseRailTimer = setTimeout(() => {
      collapseRailTimer = null;
      if (isScrubbing) return;
      collapseAllNow();
    }, delay);
  }

  function repositionPopover() {
    if (!railPopover || railPopover.hidden || !previewAnchorEl || !previewAnchorEl.isConnected) {
      return;
    }
    const rect = previewAnchorEl.getBoundingClientRect();
    const popH = Math.max(railPopover.offsetHeight || 82, 66);
    const maxTop = Math.max(4, window.innerHeight - popH - 4);
    const top = Math.max(4, Math.min(rect.top + rect.height / 2 - popH / 2, maxTop));
    railPopover.style.top = `${Math.round(top)}px`;
  }

  function hidePopoverSoon(delay = 95) {
    if (hidePopoverTimer) clearTimeout(hidePopoverTimer);
    hidePopoverTimer = setTimeout(() => {
      hidePopoverTimer = null;
      if (isScrubbing) return;
      const stillOverPop = Boolean(
        railPopover && !railPopover.hidden && railPopover.matches?.(":hover")
      );
      if (stillOverPop) return;
      clearPreviewMarkers();
      if (railPopover) railPopover.hidden = true;
      const stillOverRail = Boolean(railNav?.matches?.(":hover"));
      const stillOverGutter = Boolean(railStage?.matches?.(":hover")) && lastPointerX <= 20;
      if (!stillOverRail && !stillOverGutter) {
        document.body.classList.remove("is-revealed");
        setHostUiMode("sensor");
      } else {
        setHostUiMode("rail");
      }
    }, delay);
  }

  function formatRelShort(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "now";
    const m = Math.floor(diffSec / 60);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h";
    return Math.floor(h / 24) + "d";
  }

  function showPopover(outline, turn, anchorEl) {
    if (!railPopover || !outline || !turn || !anchorEl) return;
    if (hidePopoverTimer) {
      clearTimeout(hidePopoverTimer);
      hidePopoverTimer = null;
    }
    if (collapseRailTimer) {
      clearTimeout(collapseRailTimer);
      collapseRailTimer = null;
    }
    document.body.classList.add("is-revealed");
    setHostUiMode("preview");

    clearPreviewMarkers();
    anchorEl.classList.add("is-preview");
    previewAnchorEl = anchorEl;

    railPopover.innerHTML = "";
    const hdr = document.createElement("div");
    hdr.className = "tdp-hdr";
    const meta = document.createElement("span");
    meta.className = "tdp-meta";
    const hKey = ICONS[outline.harness] ? outline.harness : "codex";
    const rel = turn.timestamp ? formatRelShort(turn.timestamp) : "";
    const ic = document.createElement("span");
    ic.className = "tdp-ic " + hKey;
    ic.innerHTML = ICONS[hKey] || "";
    const lbl = document.createElement("span");
    lbl.textContent = `#${turn.turnNumber} / ${outline.totalTurns}${rel ? " · " + rel : ""}`;
    meta.append(ic, lbl);
    hdr.appendChild(meta);

    const acts = document.createElement("span");
    acts.className = "tdp-actions";
    const peekBtn = document.createElement("button");
    peekBtn.type = "button";
    peekBtn.className = "tdp-btn";
    peekBtn.textContent = "Peek ↗";
    peekBtn.title = "Open full turn prompt & response in Reader Mode";
    peekBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      dispatchJump(outline, turn, true);
    });
    acts.appendChild(peekBtn);
    hdr.appendChild(acts);
    railPopover.appendChild(hdr);

    const pEl = document.createElement("div");
    pEl.className = "tdp-prompt";
    pEl.textContent = turn.prompt || "(No prompt text)";
    railPopover.appendChild(pEl);

    if (turn.response) {
      const rEl = document.createElement("div");
      rEl.className = "tdp-resp";
      rEl.textContent = turn.response;
      railPopover.appendChild(rEl);
    }

    if (Array.isArray(turn.files) && turn.files.length > 0) {
      const fWrap = document.createElement("div");
      fWrap.className = "tdp-files";
      for (const fp of turn.files.slice(0, 3)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "tdp-file-chip";
        chip.textContent = String(fp).split(/[\\/]/).pop() || fp;
        chip.title = fp;
        chip.addEventListener("click", (ev) => {
          ev.stopPropagation();
          vscode.postMessage({ type: "openFile", filePath: fp });
        });
        fWrap.appendChild(chip);
      }
      railPopover.appendChild(fWrap);
    }

    railPopover.hidden = false;
    requestAnimationFrame(repositionPopover);
  }

  function dispatchJump(outline, turn, peekSnapshot) {
    activeTurnIdx = turn.index;
    if (railNav) {
      for (const nd of railNav.querySelectorAll(".tdr-node")) {
        nd.classList.toggle("is-active", Number(nd.dataset.turnIdx) === turn.index);
      }
    }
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
      response: turn.response || "",
      files: turn.files || [],
      peekSnapshot: Boolean(peekSnapshot),
    });
  }

  function renderOutline(outline) {
    currentOutline = outline || null;
    const turns = Array.isArray(outline?.turns) ? outline.turns : [];
    if (!railNav || !outline || !outline.sessionId || turns.length === 0) {
      if (railNav) railNav.hidden = true;
      collapseAllNow();
      return;
    }

    const sKey = `${outline.harness}:${outline.sessionId}`;
    const lastTurn = turns[turns.length - 1];
    const switchedSession = sKey !== activeSessionKey;
    if (switchedSession || activeTurnIdx < 0) {
      activeSessionKey = sKey;
      activeTurnIdx = lastTurn.index;
    } else if (!turns.some((t) => t.index === activeTurnIdx)) {
      activeTurnIdx = lastTurn.index;
    }

    const prevScroll = railNav.scrollTop;
    railNav.innerHTML = "";
    railNav.hidden = false;

    turns.forEach((turn, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tdr-node" + (turn.index === activeTurnIdx ? " is-active" : "");
      btn.dataset.turnIdx = String(turn.index);
      btn.setAttribute("aria-label", `Turn #${turn.turnNumber}: ${turn.prompt || ""}`);

      const dot = document.createElement("span");
      dot.className = "tdr-dot";
      btn.appendChild(dot);

      btn.addEventListener("pointerenter", () => {
        revealRail();
        if (!isScrubbing) showPopover(outline, turn, btn);
      });
      btn.addEventListener("focus", () => showPopover(outline, turn, btn));
      btn.addEventListener("blur", () => hidePopoverSoon(130));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        dispatchJump(outline, turn, Boolean(ev.altKey));
      });

      railNav.appendChild(btn);
      if (i < turns.length - 1) {
        const tick = document.createElement("span");
        tick.className = "tdr-tick";
        tick.setAttribute("aria-hidden", "true");
        railNav.appendChild(tick);
      }
    });

    if (switchedSession) {
      requestAnimationFrame(() => {
        railNav.scrollTop = railNav.scrollHeight;
      });
    } else {
      railNav.scrollTop = prevScroll;
    }
  }

  if (railStage) {
    railStage.addEventListener("pointerenter", (ev) => {
      lastPointerX = ev.clientX;
      revealRail();
    });
    railStage.addEventListener("pointerleave", (ev) => {
      lastPointerX = ev.clientX;
      if (!isScrubbing) {
        scheduleCollapseAll(85);
      }
    });
    railStage.addEventListener("pointerdown", (ev) => {
      if (ev.target === railStage) {
        collapseAllNow();
      }
    });
  }

  if (railPopover) {
    railPopover.addEventListener("pointerenter", (ev) => {
      lastPointerX = ev.clientX;
      if (hidePopoverTimer) {
        clearTimeout(hidePopoverTimer);
        hidePopoverTimer = null;
      }
      if (collapseRailTimer) {
        clearTimeout(collapseRailTimer);
        collapseRailTimer = null;
      }
      document.body.classList.add("is-revealed");
      setHostUiMode("preview");
    });
    railPopover.addEventListener("pointerleave", (ev) => {
      lastPointerX = ev.clientX;
      if (!isScrubbing) hidePopoverSoon(95);
    });
  }

  if (railNav) {
    railNav.addEventListener("pointerenter", (ev) => {
      lastPointerX = ev.clientX;
      revealRail();
    });
    railNav.addEventListener("pointerleave", (ev) => {
      lastPointerX = ev.clientX;
      if (!isScrubbing) hidePopoverSoon(95);
    });
    railNav.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      scrubPointerDown = { pointerId: ev.pointerId, startY: ev.clientY };
      isScrubbing = false;
      revealRail();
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
      const turns = Array.isArray(currentOutline.turns) ? currentOutline.turns : [];
      const nodes = Array.from(railNav.querySelectorAll(".tdr-node"));
      if (!nodes.length || !turns.length) return;
      let closest = nodes[0];
      let best = Infinity;
      for (const nd of nodes) {
        const r = nd.getBoundingClientRect();
        const d = Math.abs(r.top + r.height / 2 - ev.clientY);
        if (d < best) {
          best = d;
          closest = nd;
        }
      }
      const idx = Number(closest.dataset.turnIdx);
      const turn = turns.find((x) => x.index === idx);
      if (turn) {
        activeTurnIdx = turn.index;
        for (const nd of nodes) {
          nd.classList.toggle("is-active", nd === closest);
        }
        showPopover(currentOutline, turn, closest);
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
        const turns = Array.isArray(currentOutline.turns) ? currentOutline.turns : [];
        const turn = turns.find((x) => x.index === activeTurnIdx);
        if (turn) dispatchJump(currentOutline, turn, Boolean(ev.altKey));
      }
    };
    railNav.addEventListener("pointerup", finishScrub);
    railNav.addEventListener("pointercancel", () => {
      scrubPointerDown = null;
      isScrubbing = false;
    });
  }

  window.addEventListener("pointermove", (ev) => {
    lastPointerX = ev.clientX;
    if (isScrubbing) return;
    if (hostMode === "preview") {
      const overRail = ev.clientX <= 22 || Boolean(ev.target?.closest?.(".turn-dir-rail"));
      const overPop = Boolean(ev.target?.closest?.(".turn-dir-popover"));
      if (!overRail && !overPop && !hidePopoverTimer) {
        hidePopoverSoon(90);
      }
    }
  });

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
    requestAnimationFrame(repositionPopover);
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
