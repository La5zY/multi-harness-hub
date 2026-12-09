/**
 * 中央主看板前端脚本：
 * 1) Nexus 任务看板（默认）：
 *    - 顶部按需展示待用户确认提醒、右侧活跃 Side Chat 联动条与多智能体并行文件提示
 *    - 上方展示当前正在工作的 AI 卡片（进度圆环、上下文占用、生成速度与核心步骤）
 *    - 中部展示当前项目的常用文档、网页与主力代码文件，点击即开
 *    - 下方左栏展示当前项目未提交的 Git 改动，右栏展示本机项目切换列表与近 7 天三家模型用量占比
 * 2) Briefing 每日简报：聚合展示主流 AI 实验室与技术博客文章，支持一键发送到右侧 AI 深度精读
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const ICONS = {
    antigravity: `<svg viewBox="0 0 113 113" fill="currentColor" aria-hidden="true"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/></svg>`,
    codex: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`,
    claude: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`,
    memory: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="3.8" rx="5" ry="1.9"/><path d="M3 3.8v4.1c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V3.8"/><path d="M3 7.9v4.1c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V7.9"/></svg>`,
    doc: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.5L13 5.5V14H4z"/><path d="M9.5 2v3.5H13"/><path d="M6 8.5h4.5M6 11h3.2"/></svg>`,
    browser: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M2 5.8h12"/><circle cx="4.3" cy="4.1" r="0.6" fill="currentColor"/><circle cx="6.3" cy="4.1" r="0.6" fill="currentColor"/></svg>`,
    code: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.8L2.2 8l3.3 3.2"/><path d="M10.5 4.8L13.8 8l-3.3 3.2"/><path d="M9 3.2L7 12.8"/></svg>`,
    terminal: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5L6.8 8 3 11.5"/><path d="M8.2 11.5H13"/></svg>`,
    relay: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5h10l-2.3-2.3"/><path d="M13.5 10.5h-10l2.3 2.3"/></svg>`,
    flowArrow: `<svg viewBox="0 0 22 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6h17"/><path d="M15 2.5L19 6l-4 3.5"/></svg>`,
    sparkle: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l1.35 3.65L13 7l-3.65 1.35L8 12l-1.35-3.65L3 7l3.65-1.35z"/><path d="M12.6 10.8l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55z"/></svg>`,
    external: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h6.5V10"/><path d="M12.5 3.5L5.5 10.5"/></svg>`,
  };

  const HARNESS_NAMES = {
    antigravity: "Antigravity",
    codex: "Codex",
    claude: "Claude Code",
  };

  const HARNESS_SHORT = {
    antigravity: "AGY",
    codex: "Codex",
    claude: "Claude",
  };

  const state = {
    mode: "nexus", // "nexus" | "briefing"
    board: null,
    edition: null,
    activeCategory: "all",
    loading: false,
    pendingReads: new Map(),
  };

  let pendingRestoredScrollY = 0;
  let welcomeScrollTimer = null;
  try {
    const saved = typeof vscode.getState === "function" ? vscode.getState() : null;
    if (saved && typeof saved === "object") {
      if (saved.mode === "briefing" || saved.mode === "nexus") {
        state.mode = saved.mode;
      }
      if (typeof saved.activeCategory === "string" && saved.activeCategory) {
        state.activeCategory = saved.activeCategory;
      }
      pendingRestoredScrollY = Number(saved.scrollY) || 0;
    }
  } catch {}

  function saveWelcomeUiState() {
    try {
      if (typeof vscode.setState !== "function") return;
      vscode.setState({
        mode: state.mode,
        activeCategory: state.activeCategory,
        scrollY: window.scrollY || 0,
      });
    } catch {}
  }

  const nexusView = document.getElementById("nexusView");
  const briefingView = document.getElementById("briefingView");
  const modeNexusBtn = document.getElementById("modeNexusBtn");
  const modeBriefingBtn = document.getElementById("modeBriefingBtn");
  const missionPickerWrap = document.getElementById("missionPickerWrap");
  const missionTriggerLabel = document.getElementById("missionTriggerLabel");

  const needsActionStrip = document.getElementById("needsActionStrip");
  const sideChatRibbon = document.getElementById("sideChatRibbon");
  const studioDagStrip = document.getElementById("studioDagStrip");
  const parallelFlowBand = document.getElementById("parallelFlowBand");
  const liveStageSection = document.getElementById("liveStageSection");
  const resumeSection = document.getElementById("resumeSection");
  const gitRadarPanel = document.getElementById("gitRadarPanel");
  const projectDockPanel = document.getElementById("projectDockPanel");
  const sideChatTurnRail = document.getElementById("sideChatTurnRail");
  const sideChatTurnPopover = document.getElementById("sideChatTurnPopover");
  let activeTurnRailIndex = -1;
  let activeTurnRailSessionKey = "";
  let turnPopoverHideTimer = null;
  let isScrubbingTurnRail = false;

  const editionLine = document.getElementById("editionLine");
  const freshnessText = document.getElementById("freshnessText");
  const refreshBtn = document.getElementById("refreshBtn");
  const sectionNav = document.getElementById("sectionNav");
  const editorialBody = document.getElementById("editorialBody");
  const colophonMeta = document.getElementById("colophonMeta");

  // 紧凑单行截断或响应式折叠时，悬浮 110ms 弹出完整标题、项目与上下文摘要；
  // 顶部修改文件胶囊窄屏自动聚合为 `±N files`，悬浮展开可点击 Diff 浮层
  // Instant crisp hover tooltip for truncated/co-scaled labels + interactive hover popover for modified files
  const HOVER_TIP_SELECTOR =
    "[data-tip], .scr-title, .scr-proj, .scr-diff-chip, .sc-title, .sc-chk-txt, .sc-file-chip, .rc-title, .rc-summary, .rr-name, .dr-name, .pf-agent-title, .pf-file-chip, .mission-trigger-label";

  const flowHoverTip = document.createElement("div");
  flowHoverTip.className = "flow-hover-tip";
  document.body.appendChild(flowHoverTip);
  let flowTipTimer = null;

  const scrDiffPopover = document.createElement("div");
  scrDiffPopover.className = "scr-diff-popover";
  scrDiffPopover.hidden = true;
  document.body.appendChild(scrDiffPopover);
  let scrDiffHideTimer = null;

  function hideFlowHoverTip() {
    if (flowTipTimer) {
      clearTimeout(flowTipTimer);
      flowTipTimer = null;
    }
    flowHoverTip.classList.remove("visible");
  }

  function cancelHideScrDiffPopover() {
    if (scrDiffHideTimer) {
      clearTimeout(scrDiffHideTimer);
      scrDiffHideTimer = null;
    }
  }

  function scheduleHideScrDiffPopover(delayMs = 140) {
    cancelHideScrDiffPopover();
    scrDiffHideTimer = setTimeout(() => {
      scrDiffPopover.hidden = true;
    }, delayMs);
  }

  function openScrDiffPopover(anchorEl, files, ownerCard) {
    if (!anchorEl || !Array.isArray(files) || files.length === 0) return;
    cancelHideScrDiffPopover();
    hideFlowHoverTip();
    scrDiffPopover.innerHTML = `<div class="sdp-hdr">MODIFIED IN SIDE CHAT (${files.length})</div>`;
    for (const f of files) {
      const btn = document.createElement("button");
      btn.className = "sdp-item";
      btn.innerHTML =
        `<span class="sdp-badge">${esc(f.gitStatus || "M")}</span>` +
        `<span class="sdp-name">${esc(f.name)}</span>` +
        `<span class="sdp-act">Diff ±</span>`;
      btn.title = f.path || f.name;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        scrDiffPopover.hidden = true;
        vscode.postMessage({
          type: "openFileDiff",
          filePath: f.path,
          gitStatus: f.gitStatus || "M",
          repoRoot: f.gitRepoRoot || ownerCard?.gitRepoRoot || ownerCard?.projectPath || "",
        });
      });
      scrDiffPopover.appendChild(btn);
    }
    scrDiffPopover.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const popW = Math.min(280, Math.max(190, scrDiffPopover.offsetWidth || 220));
    const popH = scrDiffPopover.offsetHeight || 160;
    const left = Math.max(8, Math.min(rect.right - popW, window.innerWidth - popW - 10));
    const top =
      rect.bottom + 5 + popH > window.innerHeight
        ? Math.max(8, rect.top - popH - 5)
        : rect.bottom + 5;
    scrDiffPopover.style.left = `${Math.round(left)}px`;
    scrDiffPopover.style.top = `${Math.round(top)}px`;
  }

  scrDiffPopover.addEventListener("mouseenter", cancelHideScrDiffPopover);
  scrDiffPopover.addEventListener("mouseleave", () => scheduleHideScrDiffPopover(120));

  document.addEventListener("mouseover", (e) => {
    let target = e.target?.closest?.(HOVER_TIP_SELECTOR);
    if (!target || !scrDiffPopover.hidden) {
      hideFlowHoverTip();
      return;
    }
    let customTip = target.dataset?.tip || "";
    let alwaysTip = target.dataset?.tipAlways === "1";
    let isTruncated =
      alwaysTip ||
      (Boolean(customTip) && window.innerWidth < 860) ||
      target.scrollWidth > target.clientWidth + 1 ||
      target.scrollHeight > target.clientHeight + 1;
    // 子标题未发生截断时，回退检查外层卡片是否挂了完整路径提示（data-tip）
    if (!isTruncated && !customTip) {
      const parentTipEl = target.parentElement?.closest?.("[data-tip]");
      if (parentTipEl && parentTipEl.dataset?.tip) {
        target = parentTipEl;
        customTip = parentTipEl.dataset.tip;
        alwaysTip = parentTipEl.dataset.tipAlways === "1";
        isTruncated = alwaysTip || window.innerWidth < 860;
      }
    }
    if (!isTruncated) {
      hideFlowHoverTip();
      return;
    }
    const fullText = (customTip || target.textContent || "").trim();
    if (!fullText) return;
    if (flowTipTimer) clearTimeout(flowTipTimer);
    flowTipTimer = setTimeout(() => {
      const rect = target.getBoundingClientRect();
      flowHoverTip.style.left = "8px";
      flowHoverTip.textContent = fullText;
      flowHoverTip.classList.add("visible");
      const tipW = Math.min(340, flowHoverTip.offsetWidth || 180);
      const tipH = flowHoverTip.offsetHeight || 28;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - tipW - 10));
      const top = rect.bottom + 5 + tipH > window.innerHeight ? Math.max(8, rect.top - tipH - 5) : rect.bottom + 5;
      flowHoverTip.style.left = `${Math.round(left)}px`;
      flowHoverTip.style.top = `${Math.round(top)}px`;
    }, 110);
  });
  document.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget || !e.relatedTarget.closest?.(HOVER_TIP_SELECTOR)) {
      hideFlowHoverTip();
    }
  });
  document.addEventListener("mousedown", () => {
    hideFlowHoverTip();
  }, true);

  let activeNexusDrag = null;
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape" && activeNexusDrag) {
        activeNexusDrag.cancelledByEsc = true;
      }
    },
    true
  );

  function toFileUri(absPath) {
    if (!absPath) return "";
    const norm = String(absPath).replace(/\\/g, "/");
    return encodeURI(norm.startsWith("/") ? `file://${norm}` : `file:///${norm}`);
  }

  function buildVscodeEditorDragData(absPath) {
    const norm = String(absPath || "").replace(/\\/g, "/");
    const uri = toFileUri(absPath);
    return JSON.stringify([
      {
        resource: {
          $mid: 1,
          fsPath: absPath,
          external: uri,
          path: norm.startsWith("/") ? norm : "/" + norm,
          scheme: "file",
        },
        isExternal: true,
      },
    ]);
  }

  function bindFileDragSource(el, filePath) {
    if (!el || !filePath) return;
    el.draggable = true;
    el.addEventListener("dragstart", (ev) => {
      activeNexusDrag = {
        filePath,
        startScreenX: ev.screenX || 0,
        lastScreenX: ev.screenX || 0,
        lastScreenY: ev.screenY || 0,
        lastClientX: ev.clientX || 0,
        cancelledByEsc: false,
      };
      if (!ev.dataTransfer) return;
      const uri = toFileUri(filePath);
      const uriList = `${uri}\r\n`;
      ev.dataTransfer.effectAllowed = "copyLink";
      ev.dataTransfer.setData("text/uri-list", uriList);
      ev.dataTransfer.setData("application/vnd.code.uri-list", uriList);
      ev.dataTransfer.setData("ResourceURLs", JSON.stringify([uri]));
      ev.dataTransfer.setData("CodeFiles", JSON.stringify([filePath]));
      ev.dataTransfer.setData("CodeEditors", buildVscodeEditorDragData(filePath));
      ev.dataTransfer.setData("text/plain", filePath);
    });
    el.addEventListener("drag", (ev) => {
      if (activeNexusDrag && (ev.screenX !== 0 || ev.screenY !== 0)) {
        activeNexusDrag.lastScreenX = ev.screenX;
        activeNexusDrag.lastScreenY = ev.screenY;
        activeNexusDrag.lastClientX = ev.clientX;
      }
    });
    el.addEventListener("dragend", (ev) => {
      const snap = activeNexusDrag;
      activeNexusDrag = null;
      if (!snap || !snap.filePath || snap.cancelledByEsc) return;
      const dropEffect = ev.dataTransfer ? ev.dataTransfer.dropEffect : "none";
      if (dropEffect && dropEffect !== "none") return;
      if (
        typeof ev.screenX === "number" &&
        ev.screenX !== 0 &&
        Math.abs(ev.screenX - snap.startScreenX) < 48 &&
        Math.abs(snap.lastScreenX - snap.startScreenX) > 100
      ) {
        return;
      }
      const endScreenX = typeof ev.screenX === "number" && ev.screenX !== 0 ? ev.screenX : snap.lastScreenX;
      const endScreenY = typeof ev.screenY === "number" && ev.screenY !== 0 ? ev.screenY : snap.lastScreenY;
      const winLeft = typeof window.screenX === "number" ? window.screenX : window.screenLeft || 0;
      const winTop = typeof window.screenY === "number" ? window.screenY : window.screenTop || 0;
      const winW = window.outerWidth || 0;
      const winH = window.outerHeight || 0;
      const relX = endScreenX - winLeft;
      const relY = endScreenY - winTop;
      const beyondRightEdge = snap.lastClientX > (window.innerWidth || 0) + 12;
      if (
        (beyondRightEdge || (winW > 0 && relX >= winW * 0.58)) &&
        (winW <= 0 || (relX <= winW + 24 && relY >= -12 && relY <= winH + 24))
      ) {
        vscode.postMessage({ type: "attachToSideChat", filePaths: [snap.filePath] });
      }
    });
  }

  function esc(raw) {
    return String(raw || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const SAFE_HARNESS_SET = new Set(["antigravity", "codex", "claude"]);
  const SAFE_CHECKLIST_STATUS = new Set(["done", "in_progress", "pending"]);
  function safeHarnessToken(h) {
    const clean = String(h || "").trim().toLowerCase();
    return SAFE_HARNESS_SET.has(clean) ? clean : "antigravity";
  }
  function safeChecklistStatus(st) {
    const clean = String(st || "").trim().toLowerCase();
    return SAFE_CHECKLIST_STATUS.has(clean) ? clean : "pending";
  }

  function formatRelShort(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "now";
    const m = Math.floor(diffSec / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    return `${Math.floor(h / 24)}d`;
  }

  function formatDurationSec(ms) {
    const sec = Math.max(1, Math.round(Math.max(0, ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 && m < 10 ? `${m}m ${s}s` : `${m}m`;
  }

  function setMode(nextMode) {
    const isBriefing = nextMode === "briefing";
    state.mode = isBriefing ? "briefing" : "nexus";
    document.body.dataset.mode = state.mode;
    window.scrollTo(0, 0);

    nexusView.hidden = isBriefing;
    briefingView.hidden = !isBriefing;
    if (missionPickerWrap) missionPickerWrap.hidden = isBriefing;

    modeNexusBtn.classList.toggle("active", !isBriefing);
    modeBriefingBtn.classList.toggle("active", isBriefing);
    modeNexusBtn.setAttribute("aria-selected", String(!isBriefing));
    modeBriefingBtn.setAttribute("aria-selected", String(isBriefing));

    if (isBriefing) renderBriefing();
    else renderBentoDeck();
    saveWelcomeUiState();
  }

  function triggerRelayHandoff(sourceCard, targetHarness = "", intent = "handoff") {
    if (!sourceCard) return;
    const files = (sourceCard.touchedFiles || sourceCard.allFiles || [])
      .map((f) => f.path)
      .filter(Boolean)
      .slice(0, 6);
    vscode.postMessage({
      type: "collaborate",
      intent,
      targetKind: "session",
      sessionId: sourceCard.sessionId || "",
      sourceHarness: sourceCard.harness || "",
      targetHarness,
      projectName: sourceCard.projectName || "",
      projectPath: sourceCard.gitRepoRoot || sourceCard.projectPath || "",
      filePaths: files,
    });
  }

  /* ======== MODE 1 (PRIMARY): VISUAL MISSION CONTROL CANVAS ======== */

  function formatCompactTokens(n) {
    const val = Number(n) || 0;
    if (val <= 0) return "";
    if (val >= 1000000) return `${(val / 1000000).toFixed(1)}M`;
    if (val >= 10000) return `${Math.round(val / 1000)}k`;
    if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
    return `${Math.round(val)}`;
  }

  function isDirectReaderDocument(filePath) {
    return /\.(?:md|markdown|mdx|html|htm|pdf)$/i.test(String(filePath || ""));
  }

  // 生成 15x15 圆环进度小图标（如 2/4）；没有步骤清单时显示运行中或待确认圆点
  function buildMicroRingHtml(done, total, activityState) {
    const isRunning = activityState === "running";
    const isNeedsYou = activityState === "needs_you";

    if (total <= 0) {
      if (isNeedsYou) return `<span class="sc-inline-dot amber" aria-hidden="true"></span>`;
      if (isRunning) return `<span class="sc-inline-dot live" aria-hidden="true"></span>`;
      return "";
    }

    const r = 5.6;
    const circ = +(2 * Math.PI * r).toFixed(2);
    const pct = Math.max(10, Math.min(100, Math.round((done / total) * 100)));
    const offset = +(((100 - pct) / 100) * circ).toFixed(2);
    const tone = isNeedsYou ? "amber" : isRunning ? "live" : done >= total ? "done" : "idle";

    return (
      `<span class="sc-micro-ring ${tone}" aria-hidden="true">` +
      `<svg viewBox="0 0 15 15">` +
      `<circle class="mr-track" cx="7.5" cy="7.5" r="${r}"/>` +
      `<circle class="mr-fill" cx="7.5" cy="7.5" r="${r}" stroke-dasharray="${circ}" stroke-dashoffset="${offset}"/>` +
      `</svg>` +
      `<span>${done}/${total}</span>` +
      `</span>`
    );
  }

  function isSameProjPath(pathA, pathB) {
    const clean = (v) => String(v || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const a = clean(pathA);
    const b = clean(pathB);
    if (!a || !b) return false;
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
  }

  // 精选上屏舞台卡：
  // 平时单任务专注时仅展示当前聚焦项目的 1 张主活跃卡（绝不把其他项目已完结的历史会话塞进来挤占整屏）；
  // 一旦存在真正并发运行 / 等待确认的多智能体，自动并排展开至 2~3 张实时卡片。
  // Curate Stage Cards: 1 focused hero card during calm single-task work; auto-expands to 2-3 cards only when peer agents are genuinely live (`running` / `needs_you`) or when filtering by vendor.
  function getStageCards(board) {
    const sideCard = board?.sideChat
      ? {
          ...board.sideChat,
          isSideChat: true,
          harnessName: HARNESS_NAMES[board.sideChat.harness] || board.sideChat.harness,
          latestSummary: board.sideChat.focusGoal || "",
          touchedFiles:
            board.sideChat.editedFiles && board.sideChat.editedFiles.length > 0
              ? board.sideChat.editedFiles
              : board.sideChat.allFiles || [],
        }
      : null;

    // 若右侧正在查看独立对话（CONVERSATIONS）且用户未手动点选右下角某项目，则仅安静展示该独立对话本身
    if (!board?.isProjectPinned && sideCard && sideCard.belongsToRealProject === false) {
      return [sideCard];
    }

    // 聚焦具体项目时，严格使用后端按该项目真实归属算出的卡片列表（绝不混入独立散装对话或其他正在运行的无关项目）
    if (Array.isArray(board?.focusedProjectCards)) {
      return board.focusedProjectCards.slice(0, 3).map((c) => ({
        ...c,
        harnessName: HARNESS_NAMES[c.harness] || c.harnessName || c.harness,
      }));
    }

    const rawLive = Array.isArray(board?.liveCards) ? board.liveCards : [];
    const fallbackAll = Array.isArray(board?.cards) ? board.cards : [];
    const focusedProjPath = board?.focusedProject?.path || "";
    const matchesFocusedProj = (c) =>
      c &&
      c.belongsToRealProject !== false &&
      (!focusedProjPath || isSameProjPath(c.projectPath || c.gitRepoRoot || "", focusedProjPath));

    const list = [];
    if (sideCard && matchesFocusedProj(sideCard)) {
      list.push(sideCard);
    } else if (focusedProjPath) {
      const projLead = rawLive.find(matchesFocusedProj) || fallbackAll.find(matchesFocusedProj);
      if (projLead) list.push({ ...projLead, isFocusedProjLead: true });
    } else if (sideCard) {
      list.push(sideCard);
    }

    for (const c of rawLive) {
      if (list.length >= 3) break;
      if (c.activityState !== "running" && c.activityState !== "needs_you") continue;
      if (!matchesFocusedProj(c)) continue;
      if (list.some((x) => x.harness === c.harness && x.sessionId === c.sessionId)) continue;
      list.push(c);
    }

    return list.slice(0, 3);
  }

  // 顶栏只读当前聚焦项目标题（自动跟随当前选中会话或右下角 Projects 列表焦点）
  function renderProjectBreadcrumb(board) {
    const projName = board?.focusedProject?.name || "Workspace";
    if (missionTriggerLabel) {
      missionTriggerLabel.textContent = projName;
      missionTriggerLabel.dataset.tip = board?.focusedProject?.path
        ? `${projName} · ${board.focusedProject.path}`
        : projName;
    }
  }

  // 仅当聚焦项目切换到其他项目且右侧 Side Chat 仍在不同项目活跃时才浮现单行锚定条；当主卡片本身就是 Side Chat 时自动隐藏，彻底消除上下重复
  // Hide Side Chat Ribbon whenever Side Chat is already rendered as the primary Active Stage Card (zero vertical duplication)
  function renderSideChatRibbon(board) {
    sideChatRibbon.innerHTML = "";
    scrDiffPopover.hidden = true;
    const sc = board?.sideChat;
    const stageCards = getStageCards(board);
    if (!sc || stageCards.some((c) => c.isSideChat)) {
      sideChatRibbon.hidden = true;
      return;
    }
    sideChatRibbon.hidden = false;

    const left = document.createElement("div");
    left.className = "scr-left";

    const fullSummaryTip = [
      `Side Chat (${HARNESS_NAMES[sc.harness] || sc.harness}): ${sc.title}`,
      sc.projectName ? `Project: ${sc.projectName}` : "",
      sc.totalPhases > 0 ? `Progress: ${sc.donePhases}/${sc.totalPhases} phases` : "",
      sc.subagents?.length > 0 ? `${sc.subagents.length} subagents` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const mainBtn = document.createElement("button");
    mainBtn.className = "scr-main-btn";
    mainBtn.dataset.tip = fullSummaryTip;
    mainBtn.dataset.tipAlways = "1";
    const scHarness = safeHarnessToken(sc.harness);
    const isVirtualProjName = /^(?:Global|Codex|Claude)\s+Sessions$/i.test(String(sc.projectName || ""));
    const cleanScProj = !isVirtualProjName ? sc.projectName : "";
    mainBtn.innerHTML =
      `<span class="scr-pulse"></span>` +
      `<span class="scr-kicker">SIDE CHAT</span>` +
      `<span class="orch-ic ${scHarness}">${ICONS[scHarness] || ICONS.sparkle}</span>` +
      `<span class="scr-title">${esc(sc.title)}</span>` +
      (cleanScProj ? `<span class="scr-proj">${esc(cleanScProj)}</span>` : "") +
      (sc.totalPhases > 0
        ? `<span class="scr-phase-pill">${sc.donePhases}/${sc.totalPhases}</span>`
        : "") +
      (sc.subagents?.length > 0
        ? `<span class="scr-swarm-pill">${sc.subagents.length} subs</span>`
        : "");
    mainBtn.addEventListener("click", () => {
      if (sc.belongsToRealProject !== false && sc.projectPath) {
        vscode.postMessage({
          type: "focusDashboardProject",
          projectPath: sc.projectPath,
        });
      } else {
        vscode.postMessage({
          type: "focusDashboardProject",
          projectPath: "",
        });
      }
    });
    left.appendChild(mainBtn);

    const right = document.createElement("div");
    right.className = "scr-right";

    const editedFiles = sc.editedFiles || [];
    if (editedFiles.length > 0) {
      // 宽屏展示最多 2 个紧凑截断胶囊（超出显示 +K 悬浮展开）；中窄屏自动折叠为单个 `±N files` 悬浮菜单
      // Wide screens show up to 2 compact file chips (+K overflow); medium/narrow screens co-scale into 1 hoverable `±N files` pill
      const inlineGroup = document.createElement("span");
      inlineGroup.className = "scr-diff-inline";
      for (const f of editedFiles.slice(0, 2)) {
        const fb = document.createElement("button");
        fb.className = "scr-diff-chip";
        fb.dataset.tip = `Open Git Diff: ${f.path || f.name}`;
        fb.dataset.tipAlways = "1";
        fb.innerHTML = `<span class="scr-diff-name">${esc(f.name)}</span><span class="scr-diff-pm">±</span>`;
        bindFileDragSource(fb, f.path);
        fb.addEventListener("click", () =>
          vscode.postMessage({
            type: "openFileDiff",
            filePath: f.path,
            gitStatus: f.gitStatus || "M",
            repoRoot: f.gitRepoRoot || sc.gitRepoRoot || sc.projectPath || "",
          })
        );
        inlineGroup.appendChild(fb);
      }
      if (editedFiles.length > 2) {
        const moreBtn = document.createElement("button");
        moreBtn.className = "scr-diff-chip scr-diff-more";
        moreBtn.textContent = `+${editedFiles.length - 2} ±`;
        moreBtn.addEventListener("mouseenter", () => openScrDiffPopover(moreBtn, editedFiles, sc));
        moreBtn.addEventListener("mouseleave", () => scheduleHideScrDiffPopover(140));
        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openScrDiffPopover(moreBtn, editedFiles, sc);
        });
        inlineGroup.appendChild(moreBtn);
      }
      right.appendChild(inlineGroup);

      const summaryBtn = document.createElement("button");
      summaryBtn.className = "scr-diff-chip scr-diff-summary";
      summaryBtn.textContent = `±${editedFiles.length} ${editedFiles.length === 1 ? "file" : "files"}`;
      summaryBtn.addEventListener("mouseenter", () => openScrDiffPopover(summaryBtn, editedFiles, sc));
      summaryBtn.addEventListener("mouseleave", () => scheduleHideScrDiffPopover(140));
      summaryBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (editedFiles.length === 1) {
          vscode.postMessage({
            type: "openFileDiff",
            filePath: editedFiles[0].path,
            gitStatus: editedFiles[0].gitStatus || "M",
            repoRoot: editedFiles[0].gitRepoRoot || sc.gitRepoRoot || sc.projectPath || "",
          });
        } else {
          openScrDiffPopover(summaryBtn, editedFiles, sc);
        }
      });
      right.appendChild(summaryBtn);
    }

    const otherVendors = ["antigravity", "codex", "claude"].filter((h) => h !== scHarness);
    for (const th of otherVendors) {
      const rb = document.createElement("button");
      rb.className = "scr-relay-chip";
      rb.dataset.tip = `Relay Right Side Chat context & files to ${HARNESS_NAMES[th]}`;
      rb.dataset.tipAlways = "1";
      rb.innerHTML = `${ICONS.relay}<span class="orch-ic ${th}">${ICONS[th]}</span><span class="scr-relay-lbl">${HARNESS_SHORT[th]}</span>`;
      rb.addEventListener("click", () => triggerRelayHandoff(sc, th));
      right.appendChild(rb);
    }

    sideChatRibbon.appendChild(left);
    sideChatRibbon.appendChild(right);
  }

  // 并行流向指示条：仅在多智能体并发或共享热点文件时以单行极细拓扑浮现，平时单任务彻底隐藏
  // Minimalist single-line parallel flow topology (`Agents ──▶ Files`), hidden during single-task focus
  function renderParallelFlowBand(board) {
    if (!parallelFlowBand) return;
    const isStandaloneView =
      !board?.isProjectPinned && board?.sideChat && board.sideChat.belongsToRealProject === false;
    const pf = isStandaloneView
      ? null
      : board?.focusedParallelFlow || board?.parallelFlow;
    const agents = Array.isArray(pf?.agents) ? pf.agents : [];
    const hotFiles = Array.isArray(pf?.hotFiles) ? pf.hotFiles : [];
    const shouldShow = agents.length > 0 && Boolean(pf?.active);

    if (!shouldShow) {
      parallelFlowBand.hidden = true;
      parallelFlowBand.innerHTML = "";
      return;
    }

    parallelFlowBand.hidden = false;
    parallelFlowBand.classList.toggle("has-conflict", Boolean(pf?.hasConflict));
    parallelFlowBand.innerHTML = "";

    const hdr = document.createElement("div");
    hdr.className = "pf-kicker-wrap";
    hdr.innerHTML =
      `<span class="pf-live-dot"></span>` +
      `<span class="pf-kicker">${pf?.hasConflict ? "Shared overlap" : "Parallel"}</span>`;
    parallelFlowBand.appendChild(hdr);

    const track = document.createElement("div");
    track.className = "pf-track";

    const agentCol = document.createElement("div");
    agentCol.className = "pf-agents";
    for (const ag of agents) {
      const pill = document.createElement("button");
      const isLive = ag.activityState === "running" || ag.activityState === "needs_you";
      pill.className = "pf-agent-pill" + (isLive ? " is-live" : "");
      pill.dataset.tip = `${HARNESS_NAMES[ag.harness] || ag.harness}: ${ag.title} (${ag.branch})`;
      pill.dataset.tipAlways = "1";
      const agHarness = safeHarnessToken(ag.harness);
      pill.innerHTML =
        `<span class="orch-ic ${agHarness}">${ICONS[agHarness] || ICONS.sparkle}</span>` +
        `<span class="pf-agent-title">${esc(ag.title)}</span>` +
        (ag.runningSubagents > 0
          ? `<span class="pf-sub-tag">${ag.runningSubagents}w</span>`
          : "");
      pill.addEventListener("click", () => {
        if (!ag.sessionId) return;
        vscode.postMessage({
          type: "openSession",
          harness: ag.harness,
          sessionId: ag.sessionId,
          projectPath: board?.focusedProject?.path || "",
        });
      });
      agentCol.appendChild(pill);
    }
    track.appendChild(agentCol);

    if (hotFiles.length > 0) {
      const arrow = document.createElement("span");
      arrow.className = "pf-arrow";
      arrow.innerHTML = ICONS.flowArrow;
      track.appendChild(arrow);

      const fileCol = document.createElement("div");
      fileCol.className = "pf-files";
      for (const hf of hotFiles) {
        const fb = document.createElement("button");
        fb.className = "pf-file-chip" + (hf.conflict ? " conflict" : "");
        fb.dataset.tip = hf.conflict
          ? `Shared touch across agents: ${hf.path}`
          : `Active file: ${hf.path}`;
        fb.dataset.tipAlways = "1";
        fb.innerHTML =
          (hf.conflict ? `<span class="pf-conflict-dot"></span>` : "") +
          `<span class="pf-file-name">${esc(hf.name)}</span>`;
        bindFileDragSource(fb, hf.path);
        fb.addEventListener("click", () => {
          if (isDirectReaderDocument(hf.path)) {
            vscode.postMessage({ type: "openFile", filePath: hf.path });
          } else {
            vscode.postMessage({
              type: "openFileDiff",
              filePath: hf.path,
              gitStatus: hf.gitStatus || "M",
              repoRoot: hf.gitRepoRoot || board?.focusedProject?.path || "",
            });
          }
        });
        fileCol.appendChild(fb);
      }
      track.appendChild(fileCol);
    }

    parallelFlowBand.appendChild(track);
  }

  // 渲染上方活跃任务卡片：平时单任务时只展示当前项目的 1 张主卡片，多个 AI 同时运行时自动并排展开最多 3 张
  function renderLiveStageSection(board) {
    if (!liveStageSection) return;
    liveStageSection.innerHTML = "";

    const stageCards = getStageCards(board);
    const liveRunningTotal = stageCards.filter(
      (c) => c.activityState === "running" || c.activityState === "needs_you"
    ).length;

    const secHdr = document.createElement("div");
    secHdr.className = "mc-sec-hdr";
    secHdr.innerHTML =
      `<div class="mc-sec-left">` +
      `<span class="mc-sec-title">Active</span>` +
      `<span class="mc-sec-count">${
        liveRunningTotal > 0 ? `${liveRunningTotal} live` : `${stageCards.length}`
      }</span>` +
      `</div>`;
    liveStageSection.appendChild(secHdr);

    if (stageCards.length === 0) {
      const calm = document.createElement("div");
      calm.className = "stage-calm-card";
      calm.textContent = "No active tasks right now.";
      liveStageSection.appendChild(calm);
      return;
    }

    const grid = document.createElement("div");
    grid.className = `stage-cards-grid cols-${Math.min(3, stageCards.length)}`;

    for (const card of stageCards) {
      const isRunning = card.activityState === "running";
      const isNeedsYou = card.activityState === "needs_you";
      const subs = Array.isArray(card.subagents) ? card.subagents : [];
      const checklist = Array.isArray(card.checklist) ? card.checklist : [];
      const files = Array.isArray(card.touchedFiles) ? card.touchedFiles : [];

      const ringDone =
        subs.length > 0
          ? subs.filter((s) => s.status !== "running").length
          : checklist.filter((x) => x.status === "done").length;
      const ringTotal = subs.length > 0 ? subs.length : checklist.length;

      const cardHarness = safeHarnessToken(card.harness);
      const cardEl = document.createElement("article");
      cardEl.className =
        `stage-card harness-${cardHarness}` +
        (isRunning ? " is-running" : "") +
        (isNeedsYou ? " is-needs-you" : "") +
        (card.isSideChat ? " is-primary-stage" : " is-clickable-stage");

      if (!card.isSideChat) {
        cardEl.tabIndex = 0;
        cardEl.setAttribute("role", "button");
        const openThisStageCard = () => {
          vscode.postMessage({
            type: "openSession",
            harness: cardHarness,
            sessionId: card.sessionId,
            projectPath: card.projectPath || "",
          });
        };
        cardEl.addEventListener("click", openThisStageCard);
        cardEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openThisStageCard();
          }
        });
      }

      // 1) Quiet Identity & Hover-Only Micro-Actions
      const topBar = document.createElement("div");
      topBar.className = "sc-top";

      const statusText = isNeedsYou
        ? "Needs input"
        : isRunning
          ? "Working"
          : card.isSideChat
            ? "Focused"
            : formatRelShort(card.updatedAt);

      const isVirtualCardProj = /^(?:Global|Codex|Claude)\s+Sessions$/i.test(String(card.projectName || ""));
      const cardProjLabel =
        (card.belongsToRealProject !== false && !isVirtualCardProj && card.projectName) ||
        HARNESS_NAMES[cardHarness] ||
        card.harnessName;
      const topLeft = document.createElement("div");
      topLeft.className = "sc-top-left";
      topLeft.innerHTML =
        `<span class="sc-vendor-well ${cardHarness}"><span class="orch-ic ${cardHarness}">${ICONS[cardHarness] || ICONS.sparkle}</span></span>` +
        `<span class="sc-proj-tag">${esc(cardProjLabel)}</span>` +
        (isRunning || isNeedsYou
          ? `<span class="sc-live-state ${isNeedsYou ? "amber" : "live"}"><i class="dot"></i>${esc(statusText)}</span>`
          : card.isSideChat
            ? `<span class="sc-focus-badge">Focused</span>`
            : statusText
              ? `<span class="sc-quiet-state">${esc(statusText)}</span>`
              : "");
      topBar.appendChild(topLeft);

      const topActs = document.createElement("div");
      topActs.className = "sc-top-acts";

      if (card.isSideChat) {
        const peers = ["antigravity", "codex", "claude"].filter((h) => h !== card.harness);
        for (const th of peers) {
          const pBtn = document.createElement("button");
          pBtn.className = "sc-ghost-act sc-peer-relay";
          pBtn.dataset.tip = `Relay context & files to ${HARNESS_NAMES[th]}`;
          pBtn.dataset.tipAlways = "1";
          pBtn.innerHTML = `${ICONS.relay}<span class="orch-ic ${th}">${ICONS[th]}</span>`;
          pBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            triggerRelayHandoff(card, th, "handoff");
          });
          topActs.appendChild(pBtn);
        }
      } else {
        const relayBtn = document.createElement("button");
        relayBtn.className = "sc-ghost-act";
        relayBtn.dataset.tip = `Hand off "${card.title}" to peer agent`;
        relayBtn.dataset.tipAlways = "1";
        relayBtn.innerHTML = ICONS.relay;
        relayBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const targetH =
            board?.sideChat && board.sideChat.harness !== card.harness
              ? board.sideChat.harness
              : "";
          triggerRelayHandoff(card, targetH, "handoff");
        });
        topActs.appendChild(relayBtn);
      }

      const primaryAct = document.createElement("button");
      primaryAct.className = "sc-ghost-act";
      if (card.isSideChat) {
        primaryAct.textContent = "Collaborate";
        primaryAct.dataset.tip = "Branch, review, or coordinate with peer models";
        primaryAct.dataset.tipAlways = "1";
        primaryAct.addEventListener("click", (e) => {
          e.stopPropagation();
          triggerRelayHandoff(card, "", "");
        });
      } else {
        primaryAct.innerHTML = `<span>Open</span>${ICONS.external}`;
        primaryAct.dataset.tip = `Open in ${HARNESS_NAMES[card.harness] || card.harness}`;
        primaryAct.dataset.tipAlways = "1";
        primaryAct.addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "openSession",
            harness: card.harness,
            sessionId: card.sessionId,
            projectPath: card.projectPath || "",
          });
        });
      }
      topActs.appendChild(primaryAct);
      topBar.appendChild(topActs);
      cardEl.appendChild(topBar);

      // 2) Editorial Title + Tonal Micro-Telemetry
      const tel = card.telemetry || {};
      const rawModel = tel.modelLabel || card.model || HARNESS_SHORT[card.harness] || "";
      const shortModel = String(rawModel).replace(/^(?:Gemini\s+4\s+|Claude\s+)/i, "").trim();
      const ctxPct =
        typeof tel.contextUsedPct === "number" && tel.contextUsedPct > 0
          ? Math.min(100, Math.round(tel.contextUsedPct))
          : null;
      const tps =
        typeof tel.tokensPerSec === "number" && tel.tokensPerSec > 0
          ? Math.round(tel.tokensPerSec)
          : null;
      const tokBadge = formatCompactTokens(card.tokensUsed);

      const metaParts = [];
      if (shortModel) metaParts.push(`<span>${esc(shortModel)}</span>`);
      if (card.gitBranch) metaParts.push(`<span class="sc-meta-branch">⎇ ${esc(card.gitBranch)}</span>`);
      if (ctxPct !== null) metaParts.push(`<span>${ctxPct}% ctx</span>`);
      else if (tokBadge) metaParts.push(`<span>${esc(tokBadge)} tok</span>`);
      if (tps !== null) metaParts.push(`<span class="sc-meta-speed">${tps} tok/s</span>`);

      const barPct =
        ctxPct !== null
          ? ctxPct
          : ringTotal > 0
            ? Math.max(8, Math.round((ringDone / ringTotal) * 100))
            : null;
      const barTone =
        ctxPct !== null
          ? ctxPct >= 85
            ? "high"
            : ctxPct >= 68
              ? "mid"
              : "accent"
          : ringDone >= ringTotal && ringTotal > 0
            ? "done"
            : "accent";

      const headBlock = document.createElement("div");
      headBlock.className = "sc-head";
      headBlock.innerHTML =
        `<h3 class="sc-title">${esc(card.title)}</h3>` +
        `<div class="sc-meta-line">` +
        buildMicroRingHtml(ringDone, ringTotal, card.activityState) +
        (metaParts.length > 0
          ? `<span class="sc-meta-items">${metaParts.join(`<i class="sep">·</i>`)}</span>`
          : "") +
        `</div>` +
        (barPct !== null
          ? `<div class="sc-hairline-meter" data-tip="${
              ctxPct !== null ? `Context usage: ${ctxPct}%` : `Progress: ${ringDone}/${ringTotal}`
            }" data-tip-always="1">` +
            `<span class="sc-hm-fill ${barTone}" style="width:${barPct}%"></span>` +
            `</div>`
          : "");
      cardEl.appendChild(headBlock);

      // 3) Restrained 3-Line Progress / Worker Body (Zero Bubble Chrome)
      const bodyEl = document.createElement("div");
      bodyEl.className = "sc-visual-body";

      if (subs.length > 0) {
        const maxMs = Math.max(1000, ...subs.map((s) => s.workedMs || 1000));
        for (const sb of subs.slice(0, 3)) {
          const sbRun = sb.status === "running";
          const pct = Math.max(14, Math.min(100, Math.round(((sb.workedMs || 1000) / maxMs) * 100)));
          const wRow = document.createElement("div");
          wRow.className = "sc-worker-row" + (sbRun ? " is-live" : "");
          wRow.innerHTML =
            `<span class="sc-glyph ${sbRun ? "live" : "done"}">${sbRun ? "●" : "✓"}</span>` +
            `<span class="sc-w-name" data-tip="${esc(sb.report || sb.prompt || sb.name)}">${esc(sb.name)}</span>` +
            `<span class="sc-w-bar"><span class="sc-w-fill ${sbRun ? "live" : ""}" style="width:${pct}%"></span></span>` +
            `<span class="sc-w-dur" ${sbRun ? `data-live-since="${sb.startedAt}"` : ""}>${
              sbRun ? formatDurationSec(Date.now() - sb.startedAt) : formatDurationSec(sb.workedMs)
            }</span>`;
          bodyEl.appendChild(wRow);
        }
      } else if (checklist.length > 0) {
        const inProgIdx = checklist.findIndex((x) => x.status === "in_progress");
        const startIdx =
          checklist.length <= 3
            ? 0
            : inProgIdx >= 0
              ? Math.max(0, Math.min(inProgIdx - 1, checklist.length - 3))
              : Math.max(0, checklist.length - 3);
        for (const item of checklist.slice(startIdx, startIdx + 3)) {
          const stClass = safeChecklistStatus(item.status);
          const cRow = document.createElement("div");
          cRow.className = `sc-chk-row st-${stClass}`;
          const glyph = stClass === "done" ? "✓" : stClass === "in_progress" ? "●" : "·";
          cRow.innerHTML =
            `<span class="sc-glyph ${stClass}">${glyph}</span>` +
            `<span class="sc-chk-txt">${esc(item.title)}</span>`;
          bodyEl.appendChild(cRow);
        }
      } else {
        const sumText =
          card.latestSummary ||
          card.focusGoal ||
          (files.length > 0
            ? files.map((f) => f.name).slice(0, 3).join(" · ")
            : "Ready in workspace.");
        const sumEl = document.createElement("div");
        sumEl.className = "sc-summary-txt";
        sumEl.textContent = sumText;
        bodyEl.appendChild(sumEl);
      }
      cardEl.appendChild(bodyEl);

      // 4) Borderless Inline File Trail
      if (files.length > 0) {
        const footer = document.createElement("div");
        footer.className = "sc-footer";
        for (const f of files.slice(0, 3)) {
          if (!f?.path) continue;
          const chip = document.createElement("button");
          const isEdit = f.mode === "edited" || Boolean(f.gitStatus);
          chip.className = "sc-file-chip" + (isEdit ? " edited" : "");
          chip.dataset.tip = f.path;
          chip.textContent = f.name;
          bindFileDragSource(chip, f.path);
          chip.addEventListener("click", (e) => {
            e.stopPropagation();
            if (isEdit && !isDirectReaderDocument(f.path)) {
              vscode.postMessage({
                type: "openFileDiff",
                filePath: f.path,
                gitStatus: f.gitStatus || "M",
                repoRoot: f.gitRepoRoot || card.gitRepoRoot || card.projectPath || "",
              });
            } else {
              vscode.postMessage({ type: "openFile", filePath: f.path });
            }
          });
          footer.appendChild(chip);
        }
        cardEl.appendChild(footer);
      }

      grid.appendChild(cardEl);
    }

    liveStageSection.appendChild(grid);
  }

  // 渲染中部常用文件区：展示当前项目最近读写的网页、文档和代码，点击直接打开对应阅读或编辑模式
  function renderResumeSection(board) {
    if (!resumeSection) return;
    resumeSection.innerHTML = "";

    const cards = Array.isArray(board?.resumeCards) ? board.resumeCards : [];
    const projName = board?.focusedProject?.name || "Workspace";

    if (cards.length === 0) {
      resumeSection.hidden = true;
      return;
    }
    resumeSection.hidden = false;

    const hdr = document.createElement("div");
    hdr.className = "mc-sec-hdr";
    hdr.innerHTML =
      `<div class="mc-sec-left">` +
      `<span class="mc-sec-title">Continue</span>` +
      `<span class="mc-sec-sub">${esc(projName)}</span>` +
      `</div>`;
    resumeSection.appendChild(hdr);

    const grid = document.createElement("div");
    grid.className = "resume-cards-grid";

    for (const item of cards) {
      const mode = item.openMode || "code";
      const iconHtml =
        mode === "html" ? ICONS.browser : mode === "code" ? ICONS.code : ICONS.doc;
      const shortKind =
        mode === "html" ? "Browser" : mode === "markdown" ? "Reader" : mode === "pdf" ? "PDF" : "Code";

      const btn = document.createElement("button");
      btn.className = `resume-card mode-${mode}`;
      btn.dataset.tip = item.path;
      btn.innerHTML =
        `<div class="rc-row-top">` +
        `<span class="rc-ic">${iconHtml}</span>` +
        `<span class="rc-title">${esc(item.name)}</span>` +
        `<span class="rc-kind">${shortKind}</span>` +
        `</div>` +
        `<div class="rc-summary">${esc(item.summary || item.relPath || item.name)}</div>`;

      bindFileDragSource(btn, item.path);
      btn.addEventListener("click", () => {
        vscode.postMessage({ type: "openFile", filePath: item.path });
      });
      grid.appendChild(btn);
    }

    resumeSection.appendChild(grid);
  }

  // 渲染左下角当前项目的 Git 未提交改动：分割线直接反映增删行数比例，悬停文件行可一键查看 Diff 或让 AI 审查
  function renderGitRadarPanel(board) {
    if (!gitRadarPanel) return;
    gitRadarPanel.innerHTML = "";

    const radar = board?.gitRadar || {};
    const proj = board?.focusedProject || {};
    const files = Array.isArray(radar.files) ? radar.files : [];
    const worktrees = Array.isArray(radar.worktrees) ? radar.worktrees : [];
    const totalAdd = Number(radar.totalAdded) || 0;
    const totalDel = Number(radar.totalDeleted) || 0;
    const dirtyCount = Number(radar.dirtyCount) || 0;

    const hdr = document.createElement("div");
    hdr.className = "swiss-col-hdr";
    hdr.innerHTML =
      `<div class="sch-left">` +
      `<span class="mc-sec-title">Changes</span>` +
      `<span class="mc-sec-sub">${esc(proj.name || "Project")}</span>` +
      (radar.branch ? `<span class="sch-branch">⎇ ${esc(radar.branch)}</span>` : "") +
      `</div>` +
      `<div class="sch-right">` +
      (dirtyCount > 0
        ? (totalAdd > 0 ? `<span class="vp-delta-add">+${totalAdd}</span>` : "") +
          (totalDel > 0 ? `<span class="vp-delta-del">-${totalDel}</span>` : "") +
          `<span class="sch-muted">${dirtyCount}</span>`
        : `<span class="sch-muted">Clean</span>`) +
      `</div>`;
    gitRadarPanel.appendChild(hdr);

    // Hairline rule itself carries the proportional green/red delta ratio when dirty
    const rule = document.createElement("div");
    rule.className = "swiss-rule";
    if (dirtyCount > 0 && totalAdd + totalDel > 0) {
      const addPct = Math.round((totalAdd / (totalAdd + totalDel)) * 100);
      rule.classList.add("is-delta");
      rule.innerHTML =
        `<span class="sr-add" style="width:${addPct}%"></span>` +
        `<span class="sr-del" style="width:${100 - addPct}%"></span>`;
    }
    gitRadarPanel.appendChild(rule);

    const body = document.createElement("div");
    body.className = "swiss-col-body";

    if (worktrees.length > 1) {
      const wtBar = document.createElement("div");
      wtBar.className = "radar-wt-strip";
      for (const wt of worktrees.slice(0, 3)) {
        const tag = document.createElement("span");
        tag.className = "radar-wt-pill";
        tag.textContent = `⎇ ${wt.branch || "detached"}`;
        tag.dataset.tip = wt.path;
        tag.dataset.tipAlways = "1";
        wtBar.appendChild(tag);
      }
      body.appendChild(wtBar);
    }

    if (dirtyCount > 0 && files.length > 0) {
      const maxFileDelta = Math.max(1, ...files.map((f) => (f.added || 0) + (f.deleted || 0)));
      const list = document.createElement("div");
      list.className = "radar-rows";

      for (const f of files.slice(0, 7)) {
        const fAdd = f.added || 0;
        const fDel = f.deleted || 0;
        const addW = Math.round((fAdd / maxFileDelta) * 100);
        const delW = Math.round((fDel / maxFileDelta) * 100);

        const row = document.createElement("div");
        row.className = "radar-row";
        const tipText = [f.relPath || f.name, f.summary ? `— ${f.summary}` : ""]
          .filter(Boolean)
          .join(" ");

        row.innerHTML =
          `<span class="rr-code code-${esc(String(f.code || "M").replace(/\?/g, "U"))}">${esc(f.code || "M")}</span>` +
          `<button class="rr-main" data-tip="${esc(tipText)}" data-tip-always="1">` +
          `<span class="rr-name">${esc(f.name)}</span>` +
          (f.relDir ? `<span class="rr-dir">${esc(f.relDir)}</span>` : "") +
          `</button>` +
          `<div class="rr-meter" aria-hidden="true">` +
          `<span class="rr-nums">` +
          (fAdd > 0 ? `<em class="add">+${fAdd}</em>` : "") +
          (fDel > 0 ? `<em class="del">-${fDel}</em>` : "") +
          `</span>` +
          `<span class="rr-bar-track">` +
          `<span class="rr-bar-add" style="width:${Math.max(fAdd > 0 ? 10 : 0, addW)}%"></span>` +
          `<span class="rr-bar-del" style="width:${Math.max(fDel > 0 ? 10 : 0, delW)}%"></span>` +
          `</span>` +
          `</div>` +
          `<div class="rr-acts">` +
          `<button class="rr-btn" data-act="diff" data-tip="Git Diff" data-tip-always="1">Diff</button>` +
          `<button class="rr-btn ai" data-act="review" data-tip="AI Diff Review" data-tip-always="1">${ICONS.sparkle}</button>` +
          `</div>`;

        const mainBtn = row.querySelector(".rr-main");
        bindFileDragSource(mainBtn, f.path);
        mainBtn.addEventListener("click", () => {
          if (isDirectReaderDocument(f.path)) {
            vscode.postMessage({ type: "openFile", filePath: f.path });
          } else {
            vscode.postMessage({
              type: "openFileDiff",
              filePath: f.path,
              gitStatus: f.code || "M",
              repoRoot: f.repoRoot || radar.repoRoot || proj.path || "",
            });
          }
        });
        row.querySelector('[data-act="diff"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "openFileDiff",
            filePath: f.path,
            gitStatus: f.code || "M",
            repoRoot: f.repoRoot || radar.repoRoot || proj.path || "",
          });
        });
        row.querySelector('[data-act="review"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "reviewFileDiff",
            filePath: f.path,
          });
        });
        list.appendChild(row);
      }

      body.appendChild(list);
      if (dirtyCount > 7) {
        const more = document.createElement("div");
        more.className = "radar-more-note";
        more.textContent = `+${dirtyCount - 7} more`;
        body.appendChild(more);
      }
    } else {
      const cleanBox = document.createElement("div");
      cleanBox.className = "radar-clean-state";
      cleanBox.innerHTML = `<div class="rcs-quiet">No uncommitted changes.</div>`;

      const recentClean = Array.isArray(radar.recentCleanFiles) ? radar.recentCleanFiles : [];
      if (recentClean.length > 0) {
        const strip = document.createElement("div");
        strip.className = "rcs-recent-list";
        const lbl = document.createElement("span");
        lbl.className = "rcs-recent-lbl";
        lbl.textContent = "Recent";
        strip.appendChild(lbl);
        for (const rf of recentClean) {
          const rb = document.createElement("button");
          rb.className = "sc-file-chip";
          rb.textContent = rf.name;
          rb.dataset.tip = rf.path;
          bindFileDragSource(rb, rf.path);
          rb.addEventListener("click", () =>
            vscode.postMessage({ type: "openFile", filePath: rf.path })
          );
          strip.appendChild(rb);
        }
        cleanBox.appendChild(strip);
      }
      body.appendChild(cleanBox);
    }

    gitRadarPanel.appendChild(body);
  }

  // 渲染右下角本机项目切换列表与底部近 7 天三家 AI 用量占比条
  function renderProjectDockPanel(board) {
    if (!projectDockPanel) return;
    projectDockPanel.innerHTML = "";

    const dock = Array.isArray(board?.projectDock) ? board.projectDock : [];
    const totalProjects = Number(board?.totalProjectCount) || dock.length;
    const pulse = board?.computePulse || {};
    const focusedProj = board?.focusedProject || {};

    const hdr = document.createElement("div");
    hdr.className = "swiss-col-hdr";
    hdr.innerHTML =
      `<div class="sch-left">` +
      `<span class="mc-sec-title">Projects</span>` +
      `<span class="mc-sec-sub">${totalProjects || ""}</span>` +
      `</div>` +
      `<button class="sch-link-btn" id="openFocusedMemoryBtn" data-tip="Open SHARED_MEMORY.md for ${esc(focusedProj.name || "Project")}" data-tip-always="1">` +
      `<span>Memory ↗</span>` +
      `</button>`;
    projectDockPanel.appendChild(hdr);

    const rule = document.createElement("div");
    rule.className = "swiss-rule";
    projectDockPanel.appendChild(rule);

    const openMemBtn = hdr.querySelector("#openFocusedMemoryBtn");
    if (openMemBtn) {
      openMemBtn.addEventListener("click", () =>
        vscode.postMessage({
          type: "openProjectMemory",
          projectPath: focusedProj.path || board?.effectiveProjectPath || "",
          projectName: focusedProj.name || "",
        })
      );
    }

    const body = document.createElement("div");
    body.className = "swiss-col-body dock-body";

    if (dock.length > 0) {
      const list = document.createElement("div");
      list.className = "dock-list";

      for (const p of dock.slice(0, 6)) {
        const row = document.createElement("div");
        row.className =
          "dock-row" +
          (p.isFocused ? " is-focused" : "") +
          (p.runningCount > 0 ? " has-running" : "");
        row.tabIndex = 0;
        row.setAttribute("role", "button");
        row.dataset.tip = p.path;

        const vendorIcons = (p.harnesses || [])
          .slice(0, 3)
          .map((h) => {
            const sh = safeHarnessToken(h);
            return `<span class="orch-ic ${sh}">${ICONS[sh] || ""}</span>`;
          })
          .join("");

        row.innerHTML =
          `<span class="dr-ind"></span>` +
          `<span class="dr-name">${esc(p.name)}</span>` +
          (p.dirtyCount > 0 ? `<span class="dr-dirty">${p.dirtyCount} Δ</span>` : "") +
          (p.branch ? `<span class="dr-branch">${esc(p.branch)}</span>` : "") +
          `<span class="dr-vendors">${vendorIcons}</span>` +
          `<span class="dr-acts">` +
          `<button class="dr-act-btn" data-act="term" data-tip="Open Terminal in ${esc(p.name)}" data-tip-always="1">${ICONS.terminal}</button>` +
          `<button class="dr-act-btn" data-act="mem" data-tip="Open ${esc(p.name)} SHARED_MEMORY.md" data-tip-always="1">${ICONS.memory}</button>` +
          `</span>`;

        const focusThisProject = () => {
          vscode.postMessage({
            type: "focusDashboardProject",
            projectPath: p.path,
          });
        };
        row.addEventListener("click", focusThisProject);
        row.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            focusThisProject();
          }
        });
        row.querySelector('[data-act="term"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "openProjectTerminal",
            projectPath: p.path,
            projectName: p.name,
          });
        });
        row.querySelector('[data-act="mem"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "openProjectMemory",
            projectPath: p.path,
            projectName: p.name,
          });
        });

        list.appendChild(row);
      }

      body.appendChild(list);
      if (totalProjects > 6) {
        const moreProj = document.createElement("div");
        moreProj.className = "radar-more-note";
        moreProj.textContent = `+${totalProjects - 6} more`;
        body.appendChild(moreProj);
      }
    }

    // Minimalist 3px 7-Day Compute Footer (Zero Inner Box)
    const shares = pulse.shares || { antigravity: 34, codex: 33, claude: 33 };
    const meter = document.createElement("div");
    meter.className = "compute-footer";

    const statTokens = [];
    if (pulse.weekLabel) statTokens.push(`7d <strong>${esc(pulse.weekLabel)}</strong>`);
    if (pulse.todayLabel) statTokens.push(`Today <strong>${esc(pulse.todayLabel)}</strong>`);
    if (pulse.peakTokPerSec) statTokens.push(`${pulse.peakTokPerSec} tok/s`);
    if (pulse.avgCacheHitPct) statTokens.push(`${pulse.avgCacheHitPct}% cache`);

    meter.innerHTML =
      `<div class="cf-top">` +
      `<span class="cf-stats">${statTokens.join(`<i class="sep">·</i>`)}</span>` +
      `<span class="cf-legend">` +
      `<span><i class="dot agy"></i>AGY ${shares.antigravity || 0}%</span>` +
      `<span><i class="dot cdx"></i>Codex ${shares.codex || 0}%</span>` +
      `<span><i class="dot cld"></i>Claude ${shares.claude || 0}%</span>` +
      `</span>` +
      `</div>` +
      `<div class="cf-bar" aria-hidden="true">` +
      `<span class="cf-seg agy" style="width:${Math.max(0, shares.antigravity || 0)}%"></span>` +
      `<span class="cf-seg cdx" style="width:${Math.max(0, shares.codex || 0)}%"></span>` +
      `<span class="cf-seg cld" style="width:${Math.max(0, shares.claude || 0)}%"></span>` +
      `</div>`;
    body.appendChild(meter);

    projectDockPanel.appendChild(body);
  }

  // 待审批收件箱横幅：一旦三家模型中任意会话处于等待确认/提问状态，顶栏高亮展示并支持一键跳入对应 Side Chat
  // Approval Inbox Banner surfacing `needs_you` sessions across Antigravity, Codex, and Claude Code
  function renderNeedsActionStrip(board) {
    if (!needsActionStrip) return;
    const items = Array.isArray(board?.needsActionSessions) ? board.needsActionSessions : [];
    if (items.length === 0) {
      needsActionStrip.hidden = true;
      needsActionStrip.innerHTML = "";
      return;
    }
    needsActionStrip.hidden = false;
    needsActionStrip.innerHTML = `<span class="nas-badge">NEEDS YOUR ACTION (${items.length})</span>`;
    for (const item of items) {
      const btn = document.createElement("button");
      btn.className = "nas-pill";
      btn.dataset.tip = `Open in ${item.harnessName} Side Chat to approve or answer`;
      btn.dataset.tipAlways = "1";
      const itemHarness = safeHarnessToken(item.harness);
      btn.innerHTML =
        `<span class="orch-ic ${itemHarness}">${ICONS[itemHarness] || ""}</span>` +
        `<span>${esc(item.title)}</span>` +
        `<span style="opacity:0.65;">↗</span>`;
      btn.addEventListener("click", () =>
        vscode.postMessage({
          type: "openSession",
          harness: item.harness,
          sessionId: item.id,
          projectPath: item.projectPath || "",
        })
      );
      needsActionStrip.appendChild(btn);
    }
  }

  // 多模型 Task DAG 与实时产物条：无活跃 DAG 任务、无 Live Room 且无产物时自动隐藏，彻底告别空横条占位
  // Auto-hiding DAG & active MCP deliverable strip (only materializes when tasks, room, or deliverables exist)
  function renderStudioDagStrip(board) {
    if (!studioDagStrip) return;
    studioDagStrip.innerHTML = "";
    const projPath = board?.effectiveProjectPath || "";
    const deliverables = (Array.isArray(board?.studioDeliverables) ? board.studioDeliverables : []).filter(
      (a) => Boolean(a?.openPath)
    );
    const room = board?.liveRoom && board.liveRoom.url ? board.liveRoom : null;
    const tasks = Array.isArray(board?.taskBoard?.tasks) ? board.taskBoard.tasks : [];

    if (!room && deliverables.length === 0 && tasks.length === 0) {
      studioDagStrip.hidden = true;
      return;
    }
    studioDagStrip.hidden = false;

    const left = document.createElement("div");
    left.className = "sds-group";

    if (room && room.url) {
      const roomBtn = document.createElement("button");
      roomBtn.className = "sds-chip live";
      roomBtn.textContent = `Live Room · ${room.roomId}`;
      roomBtn.title = `Open active Live Room (${room.url})`;
      roomBtn.addEventListener("click", () =>
        vscode.postMessage({ type: "openExternal", url: room.url })
      );
      left.appendChild(roomBtn);
    }

    for (const art of deliverables) {
      const chip = document.createElement("button");
      chip.className = "sds-chip";
      const badge =
        art.kind === "deck" ? "Slides" : art.kind === "canvas" ? "Prototype" : "Spec";
      const shortTitle = `${String(art.title || "").slice(0, 20)}${String(art.title || "").length > 20 ? "…" : ""}`;
      chip.textContent = `${badge} · ${shortTitle}`;
      chip.title = `Open ${art.title} directly in Browser / Reader Mode`;
      chip.addEventListener("click", () =>
        vscode.postMessage({ type: "openFile", filePath: art.openPath })
      );
      left.appendChild(chip);
    }

    const right = document.createElement("div");
    right.className = "sds-group";

    for (const t of tasks.slice(0, 4)) {
      const pill = document.createElement("div");
      pill.className = "dag-task-pill";
      pill.title = `${t.title} (${t.status}) — click status to cycle, click Dispatch to launch in ${HARNESS_NAMES[t.assignee] || t.assignee}`;

      const stSpan = document.createElement("span");
      stSpan.className = "dag-st";
      stSpan.textContent = String(t.status || "proposed").toUpperCase();
      stSpan.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({
          type: "cycleDagTaskStatus",
          projectPath: projPath,
          taskId: t.id,
          currentStatus: t.status,
        });
      });

      const titleSpan = document.createElement("span");
      titleSpan.textContent = `${t.title.slice(0, 22)}${t.title.length > 22 ? "…" : ""}`;

      const goSpan = document.createElement("span");
      goSpan.className = "dag-go";
      goSpan.textContent = `→ ${HARNESS_SHORT[t.assignee] || t.assignee}`;
      goSpan.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({
          type: "dispatchDagTask",
          projectPath: projPath,
          taskId: t.id,
        });
      });

      pill.appendChild(stSpan);
      pill.appendChild(titleSpan);
      pill.appendChild(goSpan);
      right.appendChild(pill);
    }

    studioDagStrip.appendChild(left);
    if (right.childNodes.length > 0) {
      studioDagStrip.appendChild(right);
    }
  }

  function renderBentoDeck() {
    const board = state.board;
    if (!board) return;
    renderProjectBreadcrumb(board);
    renderNeedsActionStrip(board);
    renderSideChatRibbon(board);
    renderStudioDagStrip(board);
    renderParallelFlowBand(board);
    renderLiveStageSection(board);
    renderResumeSection(board);
    renderGitRadarPanel(board);
    renderProjectDockPanel(board);
    renderSideChatTurnRail(board.sideChatTurns || null);
  }

  // 渲染右侧边缘对话轮次目录辅助条（`• | • | ... ⦿`）：支持悬浮预览、上下滑动拖拽寻址与点击直跳右侧 Side Chat
  // Render right-edge Side Chat conversation turn directory rail (`• | • | ... ⦿`) with hover preview, pointer scrubbing & 1-click jump
  function hideTurnRailPopoverSoon(delay = 160) {
    if (turnPopoverHideTimer) clearTimeout(turnPopoverHideTimer);
    turnPopoverHideTimer = setTimeout(() => {
      turnPopoverHideTimer = null;
      if (sideChatTurnPopover) sideChatTurnPopover.hidden = true;
      if (sideChatTurnRail) {
        for (const el of sideChatTurnRail.querySelectorAll(".tdr-node.is-preview")) {
          el.classList.remove("is-preview");
        }
      }
    }, delay);
  }

  function showTurnRailPopover(outline, turn, anchorEl) {
    if (!sideChatTurnPopover || !outline || !turn || !anchorEl) return;
    if (turnPopoverHideTimer) {
      clearTimeout(turnPopoverHideTimer);
      turnPopoverHideTimer = null;
    }
    for (const el of sideChatTurnRail.querySelectorAll(".tdr-node.is-preview")) {
      el.classList.remove("is-preview");
    }
    anchorEl.classList.add("is-preview");

    const hKey = safeHarnessToken(outline.harness);
    const relTime = turn.timestamp ? formatRelShort(turn.timestamp) : "";
    sideChatTurnPopover.innerHTML = "";

    const hdr = document.createElement("div");
    hdr.className = "tdp-hdr";
    const meta = document.createElement("span");
    meta.className = "tdp-meta";
    meta.innerHTML =
      `<span class="tdp-ic ${hKey}">${ICONS[hKey] || ""}</span>` +
      `<span>#${turn.turnNumber} / ${outline.totalTurns}${relTime ? ` · ${esc(relTime)}` : ""}</span>`;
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
      activeTurnRailIndex = turn.index;
      renderSideChatTurnRail(outline);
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
        peekSnapshot: true,
      });
    });
    acts.appendChild(peekBtn);
    hdr.appendChild(acts);
    sideChatTurnPopover.appendChild(hdr);

    const pEl = document.createElement("div");
    pEl.className = "tdp-prompt";
    pEl.textContent = turn.prompt || "(No prompt text)";
    sideChatTurnPopover.appendChild(pEl);

    if (turn.response) {
      const rEl = document.createElement("div");
      rEl.className = "tdp-resp";
      rEl.textContent = turn.response;
      sideChatTurnPopover.appendChild(rEl);
    }

    if (Array.isArray(turn.files) && turn.files.length > 0) {
      const fWrap = document.createElement("div");
      fWrap.className = "tdp-files";
      for (const fp of turn.files.slice(0, 3)) {
        const name = String(fp).split(/[\\/]/).pop() || fp;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "sc-file-chip";
        chip.textContent = name;
        chip.title = fp;
        chip.addEventListener("click", (ev) => {
          ev.stopPropagation();
          vscode.postMessage({ type: "openFile", filePath: fp });
        });
        fWrap.appendChild(chip);
      }
      sideChatTurnPopover.appendChild(fWrap);
    }

    sideChatTurnPopover.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const popH = Math.max(sideChatTurnPopover.offsetHeight || 86, 68);
    const top = Math.max(8, Math.min(rect.top + rect.height / 2 - popH / 2, window.innerHeight - popH - 10));
    sideChatTurnPopover.style.top = `${Math.round(top)}px`;
  }

  if (sideChatTurnPopover) {
    sideChatTurnPopover.addEventListener("mouseenter", () => {
      if (turnPopoverHideTimer) {
        clearTimeout(turnPopoverHideTimer);
        turnPopoverHideTimer = null;
      }
    });
    sideChatTurnPopover.addEventListener("mouseleave", () => hideTurnRailPopoverSoon(130));
  }

  function renderSideChatTurnRail(outline) {
    if (!sideChatTurnRail) return;
    const turns = Array.isArray(outline?.turns) ? outline.turns : [];
    if (!outline || !outline.sessionId || turns.length === 0) {
      sideChatTurnRail.hidden = true;
      document.body.classList.remove("has-turn-rail");
      if (sideChatTurnPopover) sideChatTurnPopover.hidden = true;
      return;
    }

    const sKey = `${outline.harness}:${outline.sessionId}`;
    const lastTurn = turns[turns.length - 1];
    if (sKey !== activeTurnRailSessionKey || activeTurnRailIndex < 0) {
      activeTurnRailSessionKey = sKey;
      activeTurnRailIndex = lastTurn.index;
    } else if (!turns.some((t) => t.index === activeTurnRailIndex)) {
      activeTurnRailIndex = lastTurn.index;
    }

    sideChatTurnRail.innerHTML = "";
    sideChatTurnRail.hidden = false;
    document.body.classList.add("has-turn-rail");

    const dispatchJump = (turn, peekSnapshot = false) => {
      activeTurnRailIndex = turn.index;
      for (const n of sideChatTurnRail.querySelectorAll(".tdr-node")) {
        n.classList.toggle("is-active", Number(n.dataset.turnIdx) === turn.index);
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
        peekSnapshot,
      });
    };

    turns.forEach((turn, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tdr-node" + (turn.index === activeTurnRailIndex ? " is-active" : "");
      btn.dataset.turnIdx = String(turn.index);
      btn.setAttribute("aria-label", `Turn #${turn.turnNumber}: ${turn.prompt || ""}`);
      const dot = document.createElement("span");
      dot.className = "tdr-dot";
      btn.appendChild(dot);

      btn.addEventListener("pointerenter", () => {
        if (!isScrubbingTurnRail) showTurnRailPopover(outline, turn, btn);
      });
      btn.addEventListener("focus", () => showTurnRailPopover(outline, turn, btn));
      btn.addEventListener("blur", () => hideTurnRailPopoverSoon(120));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        dispatchJump(turn, Boolean(ev.altKey));
      });

      sideChatTurnRail.appendChild(btn);
      if (i < turns.length - 1) {
        const tick = document.createElement("span");
        tick.className = "tdr-tick";
        tick.setAttribute("aria-hidden", "true");
        sideChatTurnRail.appendChild(tick);
      }
    });

    sideChatTurnRail.onpointerleave = () => {
      if (!isScrubbingTurnRail) hideTurnRailPopoverSoon(150);
    };
    sideChatTurnRail.onpointerdown = (ev) => {
      if (ev.button !== 0) return;
      isScrubbingTurnRail = true;
      try {
        sideChatTurnRail.setPointerCapture(ev.pointerId);
      } catch {}
    };
    sideChatTurnRail.onpointermove = (ev) => {
      if (!isScrubbingTurnRail) return;
      const nodes = Array.from(sideChatTurnRail.querySelectorAll(".tdr-node"));
      if (!nodes.length) return;
      let closest = nodes[0];
      let bestDist = Infinity;
      for (const nd of nodes) {
        const r = nd.getBoundingClientRect();
        const d = Math.abs(r.top + r.height / 2 - ev.clientY);
        if (d < bestDist) {
          bestDist = d;
          closest = nd;
        }
      }
      const idx = Number(closest.dataset.turnIdx);
      const t = turns.find((x) => x.index === idx);
      if (t) {
        activeTurnRailIndex = t.index;
        for (const nd of nodes) {
          nd.classList.toggle("is-active", nd === closest);
        }
        showTurnRailPopover(outline, t, closest);
      }
    };
    const endScrub = (ev) => {
      if (!isScrubbingTurnRail) return;
      isScrubbingTurnRail = false;
      try {
        sideChatTurnRail.releasePointerCapture(ev.pointerId);
      } catch {}
      const t = turns.find((x) => x.index === activeTurnRailIndex);
      if (t) dispatchJump(t, Boolean(ev.altKey));
    };
    sideChatTurnRail.onpointerup = endScrub;
    sideChatTurnRail.onpointercancel = () => {
      isScrubbingTurnRail = false;
    };
  }

  // 仅在面板可见且处于 Nexus 模式时刷新活跃子代理秒表，隐藏标签页期间零 CPU 开销
  // Refresh live subagent elapsed timers once per second only when Nexus tab is visible
  setInterval(() => {
    if (state.mode !== "nexus" || document.hidden) return;
    const now = Date.now();
    for (const el of nexusView.querySelectorAll("[data-live-since]")) {
      const since = Number(el.dataset.liveSince || 0);
      if (since > 0) el.textContent = formatDurationSec(now - since);
    }
  }, 1000);

  /* ======== MODE 2: ECONOMIST × SUBSTACK BRIEFING RENDERER ======== */

  function setAiBtnLabel(btnEl, text) {
    if (!btnEl) return;
    btnEl.innerHTML = ICONS.sparkle + "<span></span>";
    btnEl.querySelector("span").textContent = text;
  }

  function renderEditionDate() {
    const now = new Date();
    const formatted = now.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    editionLine.textContent = `GLOBAL AI BRIEFING · ${formatted.toUpperCase()}`;
  }

  function formatDateLabel(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 3600) {
      const m = Math.max(1, Math.floor(diffSec / 60));
      return m < 5 ? "now" : `${m}m ago`;
    }
    const h = Math.floor(diffSec / 3600);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    if (d === 1) return "Yesterday";
    if (d < 7) return `${d}d ago`;
    const dt = new Date(ts);
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  function sourceMonogram(name) {
    const words = String(name || "AI")
      .replace(/[^A-Za-z0-9\s]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (words.length === 0) return "AI";
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
  }

  function createFallbackPlate(item) {
    const box = document.createElement("div");
    box.className = "img-fallback";
    const mono = document.createElement("div");
    mono.className = "img-fallback-mono";
    mono.textContent = sourceMonogram(item.sourceName);
    const sub = document.createElement("div");
    sub.className = "img-fallback-sub";
    sub.textContent = item.rubric || item.sourceName;
    box.appendChild(mono);
    box.appendChild(sub);
    return box;
  }

  function mountImage(container, item, eager = false) {
    container.innerHTML = "";
    if (!item.image) {
      container.appendChild(createFallbackPlate(item));
      return;
    }
    const img = document.createElement("img");
    img.src = item.image;
    img.alt = item.title;
    img.loading = eager ? "eager" : "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      container.innerHTML = "";
      container.appendChild(createFallbackPlate(item));
    });
    container.appendChild(img);
  }

  function openExternal(url) {
    if (!url) return;
    vscode.postMessage({ type: "openExternal", url });
  }

  function askAiToRead(item, btnEl) {
    if (state.pendingReads.has(item.id)) return;
    state.pendingReads.set(item.id, "Sending…");
    if (btnEl) {
      btnEl.dataset.pending = "1";
      setAiBtnLabel(btnEl, "Sending…");
    }
    vscode.postMessage({
      type: "askAiRead",
      itemId: item.id,
      title: item.title,
      url: item.url,
      sourceName: item.sourceName,
      summary: item.summary || "",
    });
  }

  function buildMetaRow(item, showArxiv = false) {
    const meta = document.createElement("div");
    meta.className = "story-meta";

    if (item.upvotes > 0) {
      const up = document.createElement("span");
      up.className = "upvote-tag";
      up.textContent = `▲ ${item.upvotes}`;
      meta.appendChild(up);
    }

    const byline = document.createElement("span");
    const byParts = [];
    if (item.author && !item.sourceName.toLowerCase().includes(item.author.toLowerCase())) {
      byParts.push(item.author);
    }
    if (item.publishedAt) byParts.push(formatDateLabel(item.publishedAt));
    byline.textContent = byParts.join(" · ");
    if (byline.textContent) meta.appendChild(byline);

    if (Array.isArray(item.trends) && item.trends[0]) {
      const tag = document.createElement("span");
      tag.className = "meta-tag";
      tag.textContent = `#${item.trends[0].label}`;
      meta.appendChild(tag);
    }

    const actions = document.createElement("span");
    actions.className = "story-actions";

    if (showArxiv && item.arxivUrl) {
      const arx = document.createElement("button");
      arx.className = "inline-link";
      arx.textContent = "arXiv ↗";
      arx.addEventListener("click", (e) => {
        e.stopPropagation();
        openExternal(item.arxivUrl);
      });
      actions.appendChild(arx);
    }

    const aiBtn = document.createElement("button");
    aiBtn.className = "inline-link ai-read";
    aiBtn.dataset.itemId = item.id;
    aiBtn.title = "Send to active right Side Chat (persistent Deep Read thread)";
    const pendingLabel = state.pendingReads.get(item.id);
    if (pendingLabel) {
      aiBtn.dataset.pending = "1";
      setAiBtnLabel(aiBtn, pendingLabel);
    } else {
      setAiBtnLabel(aiBtn, "Deep Read");
    }
    aiBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      askAiToRead(item, aiBtn);
    });
    actions.appendChild(aiBtn);

    meta.appendChild(actions);
    return meta;
  }

  function createLeadSpread(item) {
    const art = document.createElement("article");
    art.className = "lead-spread";
    art.addEventListener("click", () => openExternal(item.url));

    const media = document.createElement("div");
    media.className = "lead-media";
    mountImage(media, item, true);

    const copy = document.createElement("div");
    copy.className = "lead-copy";

    const rubric = document.createElement("div");
    rubric.className = "rubric";
    rubric.textContent = `${item.rubric} · ${item.sourceName}`;

    const h2 = document.createElement("h2");
    h2.className = "lead-headline";
    h2.textContent = item.title;

    copy.appendChild(rubric);
    copy.appendChild(h2);

    if (item.summary) {
      const deck = document.createElement("p");
      deck.className = "lead-deck";
      deck.textContent = item.summary;
      copy.appendChild(deck);
    }

    copy.appendChild(buildMetaRow(item, Boolean(item.arxivUrl)));
    art.appendChild(media);
    art.appendChild(copy);
    return art;
  }

  function createFeaturedStory(item) {
    const art = document.createElement("article");
    art.className = "feat-story";
    art.addEventListener("click", () => openExternal(item.url));

    const media = document.createElement("div");
    media.className = "feat-media";
    mountImage(media, item, false);

    const rubric = document.createElement("div");
    rubric.className = "rubric";
    rubric.textContent = `${item.rubric} · ${item.sourceName}`;

    const h3 = document.createElement("h3");
    h3.className = "feat-headline";
    h3.textContent = item.title;

    art.appendChild(media);
    art.appendChild(rubric);
    art.appendChild(h3);

    if (item.summary) {
      const deck = document.createElement("p");
      deck.className = "feat-deck";
      deck.textContent = item.summary;
      art.appendChild(deck);
    }

    art.appendChild(buildMetaRow(item, Boolean(item.arxivUrl)));
    return art;
  }

  function createStreamItem(item) {
    const art = document.createElement("article");
    art.className = "stream-item";
    art.addEventListener("click", () => openExternal(item.url));

    const copy = document.createElement("div");
    copy.className = "stream-copy";

    const byline = document.createElement("div");
    byline.className = "stream-byline";

    const rubric = document.createElement("span");
    rubric.className = "rubric";
    rubric.textContent = item.rubric;

    const src = document.createElement("span");
    src.className = "stream-source";
    src.textContent = item.sourceName;

    byline.appendChild(rubric);
    byline.appendChild(src);

    const h3 = document.createElement("h3");
    h3.className = "stream-headline";
    h3.textContent = item.title;

    copy.appendChild(byline);
    copy.appendChild(h3);

    if (item.summary) {
      const deck = document.createElement("p");
      deck.className = "stream-deck";
      deck.textContent = item.summary;
      copy.appendChild(deck);
    }

    copy.appendChild(buildMetaRow(item, Boolean(item.arxivUrl)));

    const thumb = document.createElement("div");
    thumb.className = "stream-thumb";
    mountImage(thumb, item, false);

    art.appendChild(copy);
    art.appendChild(thumb);
    return art;
  }

  function createDeskHeader(title, sub) {
    const head = document.createElement("div");
    head.className = "desk-header";
    const h2 = document.createElement("h2");
    h2.className = "desk-title";
    h2.textContent = title;
    const s = document.createElement("span");
    s.className = "desk-sub";
    s.textContent = sub;
    head.appendChild(h2);
    head.appendChild(s);
    return head;
  }

  function renderBriefing() {
    renderEditionDate();

    for (const tab of sectionNav.querySelectorAll(".nav-tab")) {
      tab.classList.toggle("active", tab.dataset.cat === state.activeCategory);
    }

    const ed = state.edition;
    if (!ed || !Array.isArray(ed.items) || ed.items.length === 0) {
      if (!state.loading) {
        editorialBody.innerHTML = `<div class="loading-state"><div class="loading-title">Unable to reach global AI feeds</div><div class="loading-sub">Check your network connection and click Refresh to retry</div></div>`;
      }
      return;
    }

    freshnessText.textContent = state.loading
      ? "Syncing latest edition…"
      : `Updated ${formatDateLabel(ed.updatedAt)} · ${ed.sourceCount}/${ed.totalSources} sources`;
    colophonMeta.textContent = `${ed.sourceCount} curated AI sources · ${ed.items.length} stories · refreshes every 30m`;

    let items = ed.items.slice();
    if (state.activeCategory.startsWith("trend:")) {
      const trendId = state.activeCategory.slice(6);
      items = items.filter(
        (it) => Array.isArray(it.trends) && it.trends.some((t) => t.id === trendId)
      );
    } else if (state.activeCategory !== "all") {
      items = items.filter((it) => it.category === state.activeCategory);
    }

    const frag = document.createDocumentFragment();
    if (items.length === 0) {
      const emp = document.createElement("div");
      emp.className = "loading-state";
      emp.innerHTML = `<div class="loading-title">No matching stories</div><div class="loading-sub">Switch section to browse other dispatches</div>`;
      frag.appendChild(emp);
      editorialBody.innerHTML = "";
      editorialBody.appendChild(frag);
      return;
    }

    if (state.activeCategory === "all") {
      const used = new Set();
      const lead = items[0];
      used.add(lead.id);
      frag.appendChild(createLeadSpread(lead));

      const featuredCandidates = items.filter((it) => !used.has(it.id) && it.sourceId !== "hf-papers");
      const featured = featuredCandidates.slice(0, 4);
      if (featured.length > 0) {
        const grid = document.createElement("section");
        grid.className = "featured-grid";
        for (const it of featured) {
          used.add(it.id);
          grid.appendChild(createFeaturedStory(it));
        }
        frag.appendChild(grid);
      }

      const papers = items.filter((it) => !used.has(it.id) && it.category === "research").slice(0, 7);
      if (papers.length > 0) {
        frag.appendChild(createDeskHeader("Research", `${papers.length} PAPERS`));
        const list = document.createElement("section");
        list.className = "stream-list";
        for (const it of papers) {
          used.add(it.id);
          list.appendChild(createStreamItem(it));
        }
        frag.appendChild(list);
      }

      const rest = items.filter((it) => !used.has(it.id));
      if (rest.length > 0) {
        frag.appendChild(createDeskHeader("Dispatches", `${rest.length} STORIES`));
        const list = document.createElement("section");
        list.className = "stream-list";
        for (const it of rest) {
          list.appendChild(createStreamItem(it));
        }
        frag.appendChild(list);
      }
    } else {
      frag.appendChild(createLeadSpread(items[0]));
      if (items.length > 1) {
        frag.appendChild(createDeskHeader("More Stories", `${items.length - 1} STORIES`));
        const list = document.createElement("section");
        list.className = "stream-list";
        for (const it of items.slice(1)) {
          list.appendChild(createStreamItem(it));
        }
        frag.appendChild(list);
      }
    }

    const prevY = window.scrollY;
    editorialBody.innerHTML = "";
    editorialBody.appendChild(frag);
    if (prevY > 0) window.scrollTo(0, prevY);
  }

  /* ======== EVENT LISTENERS & MESSAGE BUS ======== */

  modeNexusBtn.addEventListener("click", () => setMode("nexus"));
  modeBriefingBtn.addEventListener("click", () => setMode("briefing"));

  sectionNav.addEventListener("click", (e) => {
    const tab = e.target.closest(".nav-tab");
    if (!tab || !tab.dataset.cat) return;
    state.activeCategory = tab.dataset.cat;
    renderBriefing();
    window.scrollTo({ top: 0, behavior: "smooth" });
    saveWelcomeUiState();
  });

  window.addEventListener("scroll", () => {
    if (welcomeScrollTimer) clearTimeout(welcomeScrollTimer);
    welcomeScrollTimer = setTimeout(() => {
      welcomeScrollTimer = null;
      saveWelcomeUiState();
    }, 150);
  });

  refreshBtn.addEventListener("click", () => {
    state.loading = true;
    refreshBtn.classList.add("spinning");
    freshnessText.textContent = "Fetching global feeds…";
    vscode.postMessage({ type: "refreshBriefing" });
  });

  document.getElementById("customFeedsBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "openFeedSettings" });
  });
  document.getElementById("setupBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "openSetup" });
  });

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K" || e.key === "p" || e.key === "P")) {
      e.preventDefault();
      vscode.postMessage({ type: "openOmniSearch" });
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "nexusState" && msg.board) {
      state.board = msg.board;
      renderSideChatTurnRail(msg.board.sideChatTurns || null);
      if (state.mode === "nexus") {
        renderBentoDeck();
        if (pendingRestoredScrollY > 0) {
          window.scrollTo(0, pendingRestoredScrollY);
          pendingRestoredScrollY = 0;
        }
      }
    } else if (msg.type === "switchMode" && msg.mode) {
      setMode(msg.mode === "briefing" ? "briefing" : "nexus");
    } else if (msg.type === "briefingState") {
      state.edition = msg.edition || state.edition;
      state.loading = Boolean(msg.loading);
      refreshBtn.classList.toggle("spinning", state.loading);
      if (state.mode === "briefing") {
        renderBriefing();
        if (pendingRestoredScrollY > 0) {
          window.scrollTo(0, pendingRestoredScrollY);
          pendingRestoredScrollY = 0;
        }
      }
    } else if (msg.type === "aiReadStarted") {
      const label = msg.queued
        ? `Queued (${msg.harnessName || "AI"})…`
        : `${msg.harnessName || "AI"} Reading…`;
      if (msg.itemId) state.pendingReads.set(String(msg.itemId), label);
      for (const b of document.querySelectorAll(".inline-link.ai-read")) {
        if (b.dataset.itemId === msg.itemId) {
          b.dataset.pending = "1";
          setAiBtnLabel(b, label);
        }
      }
    } else if (msg.type === "aiReadResult") {
      if (msg.itemId) state.pendingReads.delete(String(msg.itemId));
      for (const b of document.querySelectorAll(".inline-link.ai-read")) {
        const isMatch = msg.itemId ? b.dataset.itemId === msg.itemId : b.dataset.pending === "1";
        if (isMatch) {
          delete b.dataset.pending;
          setAiBtnLabel(b, msg.ok ? `Sent · ${msg.harnessName || "AI"}` : "Failed");
          setTimeout(() => {
            if (b.isConnected && !state.pendingReads.has(b.dataset.itemId)) {
              setAiBtnLabel(b, "Deep Read");
            }
          }, 3000);
        }
      }
    }
  });

  if (state.mode === "briefing") {
    setMode("briefing");
  }
  renderEditionDate();
  vscode.postMessage({ type: "ready" });
})();
