/**
 * 中央主看板前端脚本：
 * 1) Nexus 任务看板（默认）：
 *    - 顶部按需展示待用户确认提醒、右侧活跃 Side Chat 联动条与多智能体并行文件提示
 *    - 上方展示当前正在工作的 AI 卡片（进度圆环、上下文占用、生成速度与核心步骤）
 *    - 中部展示当前项目的常用文档、网页与主力代码文件，点击即开
 *    - 下方展示当前项目的 Git 改动与近 7 天三家模型用量占比
 * 2) Briefing 每日简报：聚合展示主流 AI 实验室与技术博客文章，支持一键发送到右侧 AI 深度精读
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  function syncAdaptiveDashboardSkin() {
    try {
      if (document.body?.classList.contains("orca-host-body")) return;
      const cs = getComputedStyle(document.documentElement);
      const rawBg = String(
        cs.getPropertyValue("--vscode-editor-background") || cs.getPropertyValue("--vscode-sideBar-background") || ""
      )
        .trim()
        .toLowerCase();
      const isLiquidGlass =
        !rawBg ||
        ["#15181e", "#181b21", "#14171d", "#14171e", "#f2f5fc", "#f6f8fd", "#f5f8fe", "#f4f7fd"].includes(rawBg);
      const nextSkin = isLiquidGlass ? "liquid-glass" : "adaptive";
      if (document.body && document.body.dataset.hubSkin !== nextSkin) {
        document.body.dataset.hubSkin = nextSkin;
      }
    } catch {}
  }
  syncAdaptiveDashboardSkin();
  if (typeof MutationObserver === "function" && document.documentElement) {
    new MutationObserver(syncAdaptiveDashboardSkin).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
  }

  // [ZH] 动态界面语言适配：默认保持英文（兼容 VS Code 与既有英文回归测试），当宿主为中文（如 Orca `<html lang="zh">`）时实时切换全中文界面
  // [EN] Dynamic UI localization: defaults to English in VS Code/tests; switches seamlessly to Chinese when host `<html lang="zh">`
  function isZhUi() {
    const attr = String(
      document.documentElement?.dataset?.mhhLang || document.documentElement?.lang || ""
    )
      .trim()
      .toLowerCase();
    return attr.startsWith("zh");
  }

  function uiText(enText, zhText) {
    return isZhUi() ? zhText : enText;
  }

  let welcomeOemUidSeq = 0;

  // 生成中央看板使用的 Google Antigravity 原厂四色光谱渐变图标（独立渐变 ID，深浅主题永不变色）
  function buildWelcomeAntigravityOemSvg() {
    const uid = ++welcomeOemUidSeq;
    const pathD =
      "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
    return (
      `<svg class="oem-brand-svg oem-agy" viewBox="0 0 113 113" fill="none" aria-hidden="true">` +
      `<defs>` +
      `<linearGradient id="wAgyBase_${uid}" x1="56" y1="18" x2="56" y2="96" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F6A828"/>` +
      `<stop offset="36%" stop-color="#4AA3F8"/>` +
      `<stop offset="100%" stop-color="#2B88FF"/>` +
      `</linearGradient>` +
      `<radialGradient id="wAgyRed_${uid}" cx="70" cy="24" r="38" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F3533E" stop-opacity="0.96"/>` +
      `<stop offset="55%" stop-color="#C875A8" stop-opacity="0.48"/>` +
      `<stop offset="100%" stop-color="#3C9CF9" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<radialGradient id="wAgyGrn_${uid}" cx="36" cy="36" r="34" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#46BA77" stop-opacity="0.92"/>` +
      `<stop offset="60%" stop-color="#45AEBE" stop-opacity="0.45"/>` +
      `<stop offset="100%" stop-color="#3A9CFB" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>` +
      `<path d="${pathD}" fill="url(#wAgyBase_${uid})"/>` +
      `<path d="${pathD}" fill="url(#wAgyRed_${uid})"/>` +
      `<path d="${pathD}" fill="url(#wAgyGrn_${uid})"/>` +
      `</svg>`
    );
  }

  const ICONS = {
    // 每次读取动态分配独立渐变 ID 的 Google Antigravity 原厂四色标
    get antigravity() {
      return buildWelcomeAntigravityOemSvg();
    },
    codex: `<svg class="oem-brand-svg oem-codex" viewBox="0 0 24 24" fill="#10A37F" aria-hidden="true"><path fill="#10A37F" d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`,
    claude: `<svg class="oem-brand-svg oem-claude" viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`,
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
  let scrollByMode = { nexus: 0, briefing: 0 };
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
      if (saved.scrollByMode && typeof saved.scrollByMode === "object") {
        scrollByMode.nexus = Math.max(0, Number(saved.scrollByMode.nexus) || 0);
        scrollByMode.briefing = Math.max(0, Number(saved.scrollByMode.briefing) || 0);
      } else if (pendingRestoredScrollY > 0) {
        scrollByMode[state.mode] = pendingRestoredScrollY;
      }
    }
  } catch {}

  // 获取指定模式的真实滚动容器位置（Nexus 模式为 `.mission-canvas`，Briefing 模式为 `window`）
  function getScrollTopForMode(mode = state.mode) {
    const canvas = document.querySelector(".mission-canvas");
    if (mode === "nexus" && canvas) return canvas.scrollTop || 0;
    return window.scrollY || 0;
  }

  // 获取当前活跃模式的真实滚动容器位置
  function getActiveWelcomeScrollTop() {
    return getScrollTopForMode(state.mode);
  }

  // 将已保存的阅读位置精准恢复到对应模式的滚动容器
  function applyScrollTopForMode(mode, y) {
    const targetY = Math.max(0, Number(y) || 0);
    const canvas = document.querySelector(".mission-canvas");
    if (mode === "nexus" && canvas) {
      canvas.scrollTop = targetY;
      window.scrollTo(0, 0);
    } else {
      window.scrollTo(0, targetY);
    }
  }

  // 持久化保存中央看板当前所处的模式（Nexus / Briefing）、分类标签与各模式独立的阅读滚动位置
  function saveWelcomeUiState() {
    try {
      if (typeof vscode.setState !== "function") return;
      const currentY = getActiveWelcomeScrollTop();
      scrollByMode[state.mode] = currentY;
      vscode.setState({
        mode: state.mode,
        activeCategory: state.activeCategory,
        scrollY: currentY,
        scrollByMode: {
          nexus: Math.max(0, Number(scrollByMode.nexus) || 0),
          briefing: Math.max(0, Number(scrollByMode.briefing) || 0),
        },
      });
    } catch {}
  }

  const nexusView = document.getElementById("nexusView");
  const briefingView = document.getElementById("briefingView");
  const modeNexusBtn = document.getElementById("modeNexusBtn");
  const modeBriefingBtn = document.getElementById("modeBriefingBtn");
  const missionPickerWrap = document.getElementById("missionPickerWrap");
  const missionTriggerLabel = document.getElementById("missionTriggerLabel");
  const openMemory = document.getElementById("openFocusedMemoryBtn");
  const openTerminal = document.getElementById("openFocusedTerminalBtn");
  const overviewBtn = document.getElementById("nexusOverviewBtn");
  const overviewPopover = document.getElementById("nexusOverviewPopover");
  openTerminal.innerHTML = ICONS.terminal;
  const overviewSectionsOpen = { workflow: false, files: true, skills: true };

  const COLLAB_COLORS = {
    antigravity: "#3b82f6",
    codex: "#10a37f",
    claude: "#9b6bff",
  };
  let pendingDeferredRender = false;
  let queuedBoardDuringDrag = null;
  let renderedProjectScope = {
    projectId: "",
    projectPath: "",
    projectName: "",
    version: "",
    charterRevision: 0,
  };
  // 记录工作流看板内单个步骤的原地临时编辑状态（跨项目独立缓存，输入法组合与连续打字期间不丢焦点）
  const wfEditUi = {
    projectKey: "",
    openKey: "",
    assignee: "",
    title: "",
    depMode: "keep",
    targetSessionId: "",
    targetSessionTitle: "",
    expectedTaskVersion: "",
    editSeq: 0,
    isComposing: false,
    error: "",
    pendingActions: new Map(),
    actionSeq: 0,
  };
  const wfEditDraftsByProject = new Map();

  // 保存当前项目的单步临时编辑草稿快照，切项目再切回时原样保留未提交修改
  function snapshotWfEditDraft() {
    return {
      openKey: wfEditUi.openKey,
      assignee: wfEditUi.assignee,
      title: wfEditUi.title,
      depMode: wfEditUi.depMode,
      targetSessionId: wfEditUi.targetSessionId,
      targetSessionTitle: wfEditUi.targetSessionTitle,
      expectedTaskVersion: wfEditUi.expectedTaskVersion,
      editSeq: wfEditUi.editSeq,
      error: wfEditUi.error,
    };
  }

  // 恢复或清空目标项目的单步临时编辑草稿（跨项目在途 pendingActions 保持按动作编号隔离）
  function applyWfEditDraft(saved) {
    if (saved && saved.openKey) {
      wfEditUi.openKey = saved.openKey;
      wfEditUi.assignee = saved.assignee || "";
      wfEditUi.title = saved.title || "";
      wfEditUi.depMode = saved.depMode || "keep";
      wfEditUi.targetSessionId = saved.targetSessionId || "";
      wfEditUi.targetSessionTitle = saved.targetSessionTitle || "";
      wfEditUi.expectedTaskVersion = saved.expectedTaskVersion || "";
      wfEditUi.editSeq = Number(saved.editSeq) || 0;
      wfEditUi.error = saved.error || "";
    } else {
      wfEditUi.openKey = "";
      wfEditUi.assignee = "";
      wfEditUi.title = "";
      wfEditUi.depMode = "keep";
      wfEditUi.targetSessionId = "";
      wfEditUi.targetSessionTitle = "";
      wfEditUi.expectedTaskVersion = "";
      wfEditUi.editSeq = 0;
      wfEditUi.error = "";
    }
    wfEditUi.isComposing = false;
  }

  const needsActionStrip = document.getElementById("needsActionStrip");
  const sideChatRibbon = document.getElementById("sideChatRibbon");
  const studioDagStrip = document.getElementById("studioDagStrip");
  const parallelFlowBand = document.getElementById("parallelFlowBand");
  const liveStageSection = document.getElementById("liveStageSection");
  const resumeSection = document.getElementById("resumeSection");
  const gitRadarPanel = document.getElementById("gitRadarPanel");
  const computePulsePanel = document.getElementById("computePulsePanel");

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
    "[data-tip], .scr-title, .scr-proj, .scr-diff-chip, .sc-title, .sc-chk-txt, .sc-file-chip, .rc-title, .rc-summary, .rr-name, .sch-branch, .sc-meta-items > span, .pf-agent-title, .pf-file-chip, .mission-trigger-label";

  const flowHoverTip = document.createElement("div");
  flowHoverTip.className = "flow-hover-tip";
  document.body.appendChild(flowHoverTip);
  let flowTipTimer = null;

  const scrDiffPopover = document.createElement("div");
  scrDiffPopover.className = "scr-diff-popover";
  scrDiffPopover.hidden = true;
  document.body.appendChild(scrDiffPopover);
  let scrDiffHideTimer = null;

  // 隐藏中央看板截断文字的悬浮完整提示框
  function hideFlowHoverTip() {
    if (flowTipTimer) {
      clearTimeout(flowTipTimer);
      flowTipTimer = null;
    }
    flowHoverTip.classList.remove("visible");
  }

  // 取消顶部修改文件 `±N files` 悬浮列表的延迟收起定时器
  function cancelHideScrDiffPopover() {
    if (scrDiffHideTimer) {
      clearTimeout(scrDiffHideTimer);
      scrDiffHideTimer = null;
    }
  }

  // 鼠标移出后延迟收起顶部修改文件 Diff 悬浮列表
  function scheduleHideScrDiffPopover(delayMs = 140) {
    cancelHideScrDiffPopover();
    scrDiffHideTimer = setTimeout(() => {
      scrDiffPopover.hidden = true;
    }, delayMs);
  }

  // 在顶部联动条锚点下方展开右侧活跃会话已修改的文件列表，点击任一文件直接打开 Git Diff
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

  // 统一收口并清理拖拽状态；一旦拖拽结束、被取消、失焦或鼠标松开，立即补绘被暂存的最新项目看板快照
  function clearActiveNexusDrag(ev = null, allowRetryOffer = false) {
    if (!activeNexusDrag) return;
    const snap = activeNexusDrag;
    activeNexusDrag = null;
    vscode.postMessage({ type: "internalFileDragState", active: false });
    if (allowRetryOffer && ev && mayNeedDropRetry(ev, snap)) {
      vscode.postMessage({
        type: "attachToSideChat",
        dragId: snap.dragId,
        offerRetry: true,
        filePaths: [snap.filePath],
      });
    }
    if (queuedBoardDuringDrag) {
      state.board = queuedBoardDuringDrag;
      queuedBoardDuringDrag = null;
      pendingDeferredRender = true;
    }
    if (pendingDeferredRender && state.mode === "nexus" && state.board) {
      pendingDeferredRender = false;
      renderBentoDeck();
    }
  }

  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape" && activeNexusDrag) {
        activeNexusDrag.cancelledByEsc = true;
        clearActiveNexusDrag(null, false);
      }
    },
    true
  );
  document.addEventListener("dragend", (ev) => clearActiveNexusDrag(ev, false), true);
  document.addEventListener("drop", () => clearActiveNexusDrag(null, false), true);
  window.addEventListener("blur", () => clearActiveNexusDrag(null, false));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearActiveNexusDrag(null, false);
  });
  window.addEventListener("pointerdown", () => clearActiveNexusDrag(null, false), true);
  window.addEventListener("mousedown", () => clearActiveNexusDrag(null, false), true);
  window.addEventListener("mouseup", () => clearActiveNexusDrag(null, false), true);
  window.addEventListener(
    "dragstart",
    (ev) => {
      if (ev.defaultPrevented && activeNexusDrag) clearActiveNexusDrag(null, false);
    },
    false
  );
  window.addEventListener(
    "mousemove",
    (ev) => {
      if (activeNexusDrag && ev.buttons === 0) clearActiveNexusDrag(null, false);
    },
    true
  );

  const { newDragId, mayNeedDropRetry, toFileUri, buildVscodeEditorDragData } = window.hubFileDragAndDrop;
  window.hubFileDragAndDrop.prepareSideChatOnTransit(active => vscode.postMessage({ type: "previewFileDrag", active }));

  // 为中央看板上的文件胶囊绑定原生拖拽能力，若 dragstart 被外部拦截取消则微任务级自动恢复看板同步
  function bindFileDragSource(el, filePath) {
    if (!el || !filePath) return;
    el.draggable = true;
    el.addEventListener("dragstart", (ev) => {
      if (ev.defaultPrevented) return;
      const dragId = newDragId();
      activeNexusDrag = {
        dragId,
        filePath,
        startScreenX: ev.screenX || 0,
        lastScreenX: ev.screenX || 0,
        lastScreenY: ev.screenY || 0,
        cancelledByEsc: false,
      };
      queueMicrotask(() => {
        if (ev.defaultPrevented && activeNexusDrag && activeNexusDrag.dragId === dragId) {
          clearActiveNexusDrag(null, false);
        }
      });
      vscode.postMessage({ type: "internalFileDragState", active: true });
      if (!ev.dataTransfer) return;
      const uri = toFileUri(filePath);
      const uriList = `${uri}\r\n`;
      ev.dataTransfer.effectAllowed = "copyLink";
      ev.dataTransfer.setData("application/x-harness-hub-entry", JSON.stringify({ path: filePath, dragId }));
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
      }
    });
    el.addEventListener("dragend", (ev) => {
      clearActiveNexusDrag(ev, true);
    });
  }

  // 将显示值作为文本插入；图标标记仅来自本文件静态表。
  function appendElement(parent, tag, className, text = "") {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = String(text ?? "");
    parent.appendChild(element);
    return element;
  }

  function appendHarnessIcon(parent, harness) {
    const token = safeHarnessToken(harness);
    const icon = appendElement(parent, "span", "orch-ic " + token);
    icon.innerHTML = ICONS[token];
    return icon;
  }

  // 安全转义 HTML 特殊字符，防止动态会话标题或新闻内容引发 XSS 注入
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
  // 校验并归一化模型标识名，非法值安全回退为 `antigravity`
  function safeHarnessToken(h) {
    const clean = String(h || "").trim().toLowerCase();
    return SAFE_HARNESS_SET.has(clean) ? clean : "antigravity";
  }
  // 校验并归一化任务清单步骤状态枚举值（`done` / `in_progress` / `pending`）
  function safeChecklistStatus(st) {
    const clean = String(st || "").trim().toLowerCase();
    return SAFE_CHECKLIST_STATUS.has(clean) ? clean : "pending";
  }

  // 将时间戳格式化为紧凑相对时间（`now` / `12m` / `4h` / `3d`）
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

  // 将毫秒耗时格式化为易读的秒表字符串（如 `18s`、`2m 15s`）
  function formatDurationSec(ms) {
    const sec = Math.max(1, Math.round(Math.max(0, ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 && m < 10 ? `${m}m ${s}s` : `${m}m`;
  }

  // 在中央面板的「Nexus 任务看板」与「Briefing 每日 AI 简报」双模式之间切换，各自保留独立的阅读滚动位置与分类
  function setMode(nextMode) {
    const targetMode = nextMode === "briefing" ? "briefing" : "nexus";
    if (targetMode !== state.mode) {
      scrollByMode[state.mode] = getActiveWelcomeScrollTop();
    }
    const isBriefing = targetMode === "briefing";
    state.mode = targetMode;
    document.body.dataset.mode = state.mode;

    nexusView.hidden = isBriefing;
    briefingView.hidden = !isBriefing;
    if (missionPickerWrap) missionPickerWrap.hidden = isBriefing;

    modeNexusBtn.classList.toggle("active", !isBriefing);
    modeBriefingBtn.classList.toggle("active", isBriefing);
    modeNexusBtn.setAttribute("aria-selected", String(!isBriefing));
    modeBriefingBtn.setAttribute("aria-selected", String(isBriefing));

    if (isBriefing) renderBriefing();
    else renderBentoDeck();

    const restoreY = Math.max(0, Number(scrollByMode[targetMode]) || 0);
    applyScrollTopForMode(targetMode, restoreY);
    if (restoreY > 0 && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        if (state.mode === targetMode && getScrollTopForMode(targetMode) !== restoreY) {
          applyScrollTopForMode(targetMode, restoreY);
          saveWelcomeUiState();
        }
      });
    }
    saveWelcomeUiState();
  }

  // 从中央看板活跃卡片上一键发起跨模型接力或继续推进任务（自动附带项目共享记忆与最近触碰文件）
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
      projectId: sourceCard.projectId || "",
      projectName: sourceCard.projectName || "",
      projectPath: sourceCard.projectPath || sourceCard.gitRepoRoot || "",
      filePaths: files,
    });
  }

  /* ======== MODE 1 (PRIMARY): VISUAL MISSION CONTROL CANVAS ======== */

  // 将大额 Token 数值压缩为简短的 `k` / `M` 单位标签
  function formatCompactTokens(n) {
    const val = Number(n) || 0;
    if (val <= 0) return "";
    if (val >= 1000000) return `${(val / 1000000).toFixed(1)}M`;
    if (val >= 10000) return `${Math.round(val / 1000)}k`;
    if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
    return `${Math.round(val)}`;
  }

  // 判断文件是否为支持直接以阅读器/内置浏览器打开的文档（Markdown / HTML / PDF）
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

  // 独立会话只展示自身。项目卡片由宿主统一筛选，前端不按文件路径二次推测归属。
  function getStageCards(board) {
    const side = board?.sideChat;
    if (!board?.isProjectPinned && side?.belongsToRealProject === false) {
      return [{
        ...side,
        isSideChat: true,
        harnessName: HARNESS_NAMES[side.harness] || side.harness,
        latestSummary: side.focusGoal || "",
        touchedFiles: side.editedFiles?.length ? side.editedFiles : side.allFiles || [],
      }];
    }
    return (board?.focusedProjectCards || []).slice(0, 3).map(card => ({
      ...card,
      harnessName: HARNESS_NAMES[card.harness] || card.harnessName || card.harness,
    }));
  }

  // 项目只从左侧选择。名称用于展示，操作统一读取当前画面已渲染的项目快照，杜绝拖动暂存期间张冠李戴。
  function renderProjectBreadcrumb(board) {
    const name = board.focusedProject?.name || "Workspace";
    const folder = board.effectiveProjectPath || "";
    const effectiveCharterRev = Number.isInteger(board.collaborationCharter?.revision)
      ? board.collaborationCharter.revision
      : Number.isInteger(board.charterRevision)
        ? board.charterRevision
        : 0;
    renderedProjectScope = {
      projectId: board.focusedProject?.id || "",
      projectPath: folder,
      projectName: board.effectiveProjectName || "",
      version: board.taskBoard?.version || "",
      charterRevision: effectiveCharterRev,
    };
    const nextProjectKey = `${renderedProjectScope.projectId}|${renderedProjectScope.projectPath}|${renderedProjectScope.projectName}`;
    if (wfEditUi.projectKey !== nextProjectKey) {
      if (wfEditUi.projectKey) {
        wfEditDraftsByProject.set(wfEditUi.projectKey, snapshotWfEditDraft());
      }
      wfEditUi.projectKey = nextProjectKey;
      applyWfEditDraft(wfEditDraftsByProject.get(nextProjectKey) || null);
    }
    missionTriggerLabel.textContent = name;
    missionTriggerLabel.dataset.tip = folder ? `${name} · ${folder}` : name;
    openMemory.disabled = false;
    openMemory.dataset.tip = `Open SHARED_MEMORY.md for ${name}`;
    openTerminal.hidden = !folder;
    openTerminal.dataset.tip = folder ? `Open Terminal in ${name} · ${folder}` : "";
  }

  // 返回与当前页面已渲染内容严格一致的项目范围快照
  function currentProject() {
    return {
      projectId: renderedProjectScope.projectId,
      projectPath: renderedProjectScope.projectPath,
      projectName: renderedProjectScope.projectName,
    };
  }
  openMemory.addEventListener("click", () => {
    if (state.board) vscode.postMessage({ type: "openProjectMemory", ...currentProject() });
  });
  openTerminal.addEventListener("click", () => {
    if (renderedProjectScope.projectPath) vscode.postMessage({ type: "openProjectTerminal", ...currentProject() });
  });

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
      `Selected conversation · ${HARNESS_NAMES[sc.harness] || sc.harness} · ${sc.title}`,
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
    appendElement(mainBtn, "span", "scr-pulse");
    appendElement(mainBtn, "span", "scr-kicker", "SELECTED CONVERSATION");
    appendHarnessIcon(mainBtn, scHarness);
    appendElement(mainBtn, "span", "scr-title", sc.title);
    if (cleanScProj) appendElement(mainBtn, "span", "scr-proj", cleanScProj);
    if (sc.totalPhases > 0) appendElement(mainBtn, "span", "scr-phase-pill", `${sc.donePhases}/${sc.totalPhases}`);
    if (sc.subagents?.length) appendElement(mainBtn, "span", "scr-swarm-pill", `${sc.subagents.length} subs`);
    mainBtn.addEventListener("click", () => {
      const project = sc.belongsToRealProject === false ? null : sc;
      vscode.postMessage({
        type: "focusDashboardProject",
        projectId: project?.projectId || "",
        projectPath: project?.projectPath || "",
      });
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
      `<span class="pf-kicker">${
        pf?.hasConflict
          ? uiText("Shared overlap", "\u5171\u4eab\u6587\u4ef6\u4ea4\u53e0")
          : uiText("Parallel", "\u5e76\u884c")
      }</span>`;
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
      appendHarnessIcon(pill, ag.harness);
      appendElement(pill, "span", "pf-agent-title", ag.title);
      if (ag.runningSubagents > 0) appendElement(pill, "span", "pf-sub-tag", `${ag.runningSubagents}w`);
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

  // [ZH] 构建复刻截图 3 的动态步骤状态矢量图标（完成=圆环对勾、进行中=2×2 四点呼吸矩阵动效、待执行=空心细圆环）
  // [EN] Build animated vector checklist step icon (done = circle-check, in_progress = animated 2x2 4-dot matrix, pending = hollow ring)
  function buildAnimatedChecklistGlyphHtml(stClass) {
    if (stClass === "done") {
      return (
        `<svg class="chk-svg-ring is-done" viewBox="0 0 16 16" aria-hidden="true">` +
        `<circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.58"/>` +
        `<path d="M5.1 8.2l1.95 1.95 3.85-4.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg>`
      );
    }
    if (stClass === "in_progress" || stClass === "live") {
      return (
        `<svg class="chk-svg-ring is-in-progress" viewBox="0 0 16 16" aria-hidden="true">` +
        `<circle class="c-dot d1" cx="5.1" cy="5.1" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d2" cx="10.9" cy="5.1" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d3" cx="10.9" cy="10.9" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d4" cx="5.1" cy="10.9" r="1.65" fill="currentColor"/>` +
        `</svg>`
      );
    }
    return (
      `<svg class="chk-svg-ring is-pending" viewBox="0 0 16 16" aria-hidden="true">` +
      `<circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.48"/>` +
      `</svg>`
    );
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
      `<span class="mc-sec-title">${uiText("Active", "\u6d3b\u8dc3\u4f1a\u8bdd")}</span>` +
      `<span class="mc-sec-count">${
        liveRunningTotal > 0
          ? `${liveRunningTotal} ${uiText("live", "\u8fd0\u884c\u4e2d")}`
          : `${stageCards.length}`
      }</span>` +
      `</div>`;
    liveStageSection.appendChild(secHdr);

    if (stageCards.length === 0) {
      const calm = document.createElement("div");
      calm.className = "stage-calm-card";
      calm.textContent = uiText("No active tasks right now.", "\u5f53\u524d\u6682\u65e0\u8fd0\u884c\u4e2d\u7684\u4efb\u52a1\u3002");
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

      const isOrcaHost = document.body.classList.contains("orca-host-body");
      if (!card.isSideChat || isOrcaHost) {
        cardEl.tabIndex = 0;
        cardEl.setAttribute("role", "button");
        // 点击活跃任务主卡片时打开并聚焦该对话（Orca 模式下直达中栏实时工作流对话舞台）
        const openThisStageCard = (ev) => {
          if (ev && ev.target instanceof Element && ev.target.closest("button")) return;
          vscode.postMessage({
            type: "openSession",
            harness: cardHarness,
            sessionId: card.sessionId,
            projectPath: card.projectPath || "",
          });
        };
        cardEl.addEventListener("click", openThisStageCard);
        cardEl.addEventListener("keydown", (e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openThisStageCard(e);
          }
        });
      }

      // 1) Quiet Identity & Hover-Only Micro-Actions
      const topBar = document.createElement("div");
      topBar.className = "sc-top";

      const statusText = isNeedsYou
        ? uiText("Needs input", "\u7b49\u5f85\u786e\u8ba4")
        : isRunning
          ? uiText("Working", "\u6267\u884c\u4e2d")
          : card.isSideChat
            ? uiText("Focused", "\u5f53\u524d\u805a\u7126")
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
            ? `<span class="sc-focus-badge">${uiText("Focused", "\u5f53\u524d\u805a\u7126")}</span>`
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
        primaryAct.textContent = uiText("Collaborate", "\u534f\u540c");
        primaryAct.dataset.tip = "Branch, review, or coordinate with peer models";
        primaryAct.dataset.tipAlways = "1";
        primaryAct.addEventListener("click", (e) => {
          e.stopPropagation();
          triggerRelayHandoff(card, "", "");
        });
      } else {
        primaryAct.innerHTML = `<span>${uiText("Open", "\u6253\u5f00")}</span>${ICONS.external}`;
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
          ? `<span class="sc-meta-items">${metaParts.join("")}</span>`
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
          const stateClass = sbRun ? "live" : "done";
          const gSpan = appendElement(wRow, "span", "sc-glyph " + stateClass);
          gSpan.innerHTML = buildAnimatedChecklistGlyphHtml(stateClass);
          const worker = appendElement(wRow, "span", "sc-w-name", sb.name);
          worker.dataset.tip = sb.report || sb.prompt || sb.name || "";
          const bar = appendElement(wRow, "span", "sc-w-bar");
          appendElement(bar, "span", "sc-w-fill " + stateClass).style.width = `${pct}%`;
          const duration = appendElement(wRow, "span", "sc-w-dur",
            formatDurationSec(sbRun ? Date.now() - sb.startedAt : sb.workedMs));
          if (sbRun) duration.dataset.liveSince = String(sb.startedAt);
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
          cRow.innerHTML =
            `<span class="sc-glyph ${stClass}">${buildAnimatedChecklistGlyphHtml(stClass)}</span>` +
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
      `<span class="mc-sec-title">${uiText("Continue", "\u63a5\u7eed\u4ea7\u51fa")}</span>` +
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

  // 渲染当前项目的指令契约（AGENTS.md / CLAUDE.md）、本地 Skills、角色门禁与不可变并购溯源回执
  let continuityGovPanel = null;
  function ensureContinuityGovPanel() {
    if (continuityGovPanel) return continuityGovPanel;
    if (!gitRadarPanel || !gitRadarPanel.parentElement) return null;
    continuityGovPanel = document.createElement("section");
    continuityGovPanel.id = "continuityGovernancePanel";
    continuityGovPanel.className = "changes-panel";
    continuityGovPanel.hidden = true;
    gitRadarPanel.parentElement.insertBefore(continuityGovPanel, gitRadarPanel);
    return continuityGovPanel;
  }

  function renderContinuityGovernanceSection(board) {
    const panel = ensureContinuityGovPanel();
    if (!panel) return;
    panel.replaceChildren();
    const gov = board?.continuityGovernance;
    if (!gov || !gov.projectPath) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;

    const hdr = appendElement(panel, "div", "changes-header");
    appendElement(hdr, "span", "mc-sec-title", uiText("Alignment & Continuity", "\u5bf9\u9f50\u4e0e\u63a5\u7eed"));
    const badgeParts = [];
    if (gov.instructions?.length) badgeParts.push(isZhUi() ? `${gov.instructions.length} \u9879\u89c4\u5219` : `${gov.instructions.length} rule${gov.instructions.length > 1 ? "s" : ""}`);
    if (gov.skills?.length) badgeParts.push(isZhUi() ? `${gov.skills.length} \u9879\u6280\u80fd` : `${gov.skills.length} skill${gov.skills.length > 1 ? "s" : ""}`);
    if (gov.hasProtectedGate) badgeParts.push(uiText("Gate", "\u95e8\u7981"));
    if (badgeParts.length) appendElement(hdr, "span", "sch-branch", badgeParts.join(" \u00b7 "));

    const totals = appendElement(hdr, "div", "changes-totals");
    const mergeBtn = appendElement(
      totals,
      "button",
      "ssc-act-btn ghost",
      uiText("\u21c4 Merge & Align", "\u21c4 \u5408\u5e76\u4e0e\u5bf9\u9f50")
    );
    mergeBtn.type = "button";
    mergeBtn.dataset.tip = "Run 7-dimension Department Merger & Continuity preview across sessions or projects";
    mergeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      vscode.postMessage({
        type: "openMergerCenter",
        projectPath: gov.projectPath,
        projectName: gov.projectName || "",
      });
    });

    appendElement(panel, "div", "swiss-rule");
    const body = appendElement(panel, "div", "changes-body");
    const box = appendElement(body, "div", "radar-clean-state");

    const statusLine =
      gov.skillConflicts?.length > 0
        ? `Skill conflict detected (${gov.skillConflicts.map((c) => c.slug).join(", ")}) \u2014 review SKILL.md definitions.`
        : gov.instructionNote || "Workspace memory, permissions, and session lineage are synchronized.";
    appendElement(box, "div", "rcs-quiet", statusLine);

    const instructions = Array.isArray(gov.instructions) ? gov.instructions : [];
    const skills = Array.isArray(gov.skills) ? gov.skills : [];
    if (instructions.length > 0 || skills.length > 0) {
      const strip = appendElement(box, "div", "rcs-recent-list");
      appendElement(strip, "span", "rcs-recent-lbl", uiText("Assets", "\u6cbb\u7406\u8d44\u4ea7"));
      for (const inst of instructions) {
        const chip = appendElement(strip, "button", "sc-file-chip", inst.label);
        chip.type = "button";
        chip.dataset.tip = `${inst.relPath} (sha256:${inst.hash || "live"})`;
        chip.addEventListener("click", () => vscode.postMessage({ type: "openFile", filePath: inst.path }));
      }
      for (const sk of skills.slice(0, 6)) {
        const chip = appendElement(strip, "button", "sc-file-chip", `skill:${sk.slug}`);
        chip.type = "button";
        chip.dataset.tip = sk.relPath;
        chip.addEventListener("click", () => vscode.postMessage({ type: "openFile", filePath: sk.path }));
      }
    }

    const receipts = Array.isArray(gov.provenanceReceipts) ? gov.provenanceReceipts : [];
    if (receipts.length > 0) {
      const recStrip = appendElement(box, "div", "rcs-recent-list");
      appendElement(recStrip, "span", "rcs-recent-lbl", uiText("Provenance", "\u5408\u5e76\u6eaf\u6e90"));
      for (const r of receipts.slice(0, 3)) {
        const tag = appendElement(
          recStrip,
          "span",
          "sc-file-chip",
          `${r.sourceLabel || "Source"} \u2192 ${r.targetLabel || "Target"}`
        );
        tag.dataset.tip = `[${r.id}] ${r.mode} (${r.strategy || "aligned"}) \u00b7 ${r.iso || ""}`;
      }
    }
  }

  // 渲染当前项目的文件变更（覆盖代码、文档、PPT、表格、PDF、文案与图像；非 Git 目录也能展示近期本地编辑）
  let gitRadarExpanded = false;
  let gitRadarCategory = "all";
  let lastGitRadarBoard = null;

  function renderGitRadarPanel(board) {
    if (!gitRadarPanel) return;
    lastGitRadarBoard = board;
    gitRadarPanel.innerHTML = "";

    const radar = board?.gitRadar || {};
    const hasLocalFiles = Array.isArray(radar.localFiles) && radar.localFiles.length > 0;
    const hasResumeCards = Array.isArray(board?.resumeCards) && board.resumeCards.length > 0;
    if (radar.hasGit === false && !hasLocalFiles && hasResumeCards) {
      gitRadarPanel.hidden = true;
      return;
    }
    gitRadarPanel.hidden = false;
    const proj = board?.focusedProject || {};
    const isGit = radar.hasGit !== false;
    const files = isGit
      ? (Array.isArray(radar.files) ? radar.files : [])
      : (hasLocalFiles ? radar.localFiles : []);
    const worktrees = Array.isArray(radar.worktrees) ? radar.worktrees : [];
    const totalAdd = Number(radar.totalAdded) || 0;
    const totalDel = Number(radar.totalDeleted) || 0;
    const dirtyCount = isGit ? (Number(radar.dirtyCount) || 0) : files.length;

    const hdr = appendElement(gitRadarPanel, "div", "changes-header");
    appendElement(
      hdr,
      "span",
      "mc-sec-title",
      isGit ? uiText("Changes", "\u6587\u4ef6\u53d8\u66f4") : uiText("Recent Edits", "\u8fd1\u671f\u7f16\u8f91")
    );
    if (radar.branch) appendElement(hdr, "span", "sch-branch", "⎇ " + radar.branch);
    else if (!isGit && hasLocalFiles) appendElement(hdr, "span", "sch-branch", uiText("Local Folder", "\u672c\u5730\u76ee\u5f55"));
    if (isGit || hasLocalFiles) {
      const totals = appendElement(hdr, "div", "changes-totals");
      if (totalAdd > 0) appendElement(totals, "span", "vp-delta-add", "+" + totalAdd);
      if (totalDel > 0) appendElement(totals, "span", "vp-delta-del", "-" + totalDel);
      appendElement(totals, "span", "sch-muted", dirtyCount || uiText("Clean", "\u5e72\u51c0"));
    }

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
    body.className = "changes-body";

    if (worktrees.length > 1) {
      const wtBar = document.createElement("div");
      wtBar.className = "radar-wt-strip";
      for (const wt of worktrees.slice(0, 3)) {
        const tag = document.createElement("span");
        tag.className = "radar-wt-pill";
        tag.textContent = `⎇ ${wt.branch || "detached"}`;
        tag.dataset.tip = [wt.branch, wt.path].filter(Boolean).join(" · ");
        tag.dataset.tipAlways = "1";
        wtBar.appendChild(tag);
      }
      body.appendChild(wtBar);
    }

    // 多文件类别筛选条（仅当同时包含文档/PPT/代码等 2 种以上类别时展示）
    const catCounts = { all: files.length, doc: 0, deck: 0, code: 0, media: 0 };
    for (const f of files) {
      const c = f.category || "code";
      if (catCounts[c] !== undefined) catCounts[c]++;
    }
    const activeCats = ["doc", "deck", "code", "media"].filter((k) => catCounts[k] > 0);
    if (gitRadarCategory !== "all" && !catCounts[gitRadarCategory]) {
      gitRadarCategory = "all";
    }
    if (activeCats.length > 1) {
      const catBar = document.createElement("div");
      catBar.className = "radar-cat-bar";
      const catLabels = {
        all: uiText("All", "\u5168\u90e8"),
        doc: uiText("Docs", "\u6587\u6863\u00b7\u6587\u6848"),
        deck: uiText("Decks", "PPT\u00b7\u8868\u683c"),
        code: uiText("Code", "\u4ee3\u7801"),
        media: uiText("Media", "\u56fe\u50cf"),
      };
      for (const k of ["all", ...activeCats]) {
        const btn = appendElement(
          catBar,
          "button",
          `radar-cat-btn${gitRadarCategory === k ? " is-active" : ""}`,
          `${catLabels[k]} ${catCounts[k]}`
        );
        btn.type = "button";
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          gitRadarCategory = k;
          renderGitRadarPanel(lastGitRadarBoard);
        });
      }
      body.appendChild(catBar);
    }

    const filteredFiles = gitRadarCategory === "all"
      ? files
      : files.filter((f) => (f.category || "code") === gitRadarCategory);

    if (dirtyCount > 0 && filteredFiles.length > 0) {
      const maxFileDelta = Math.max(1, ...filteredFiles.map((f) => (f.added || 0) + (f.deleted || 0)));
      const list = document.createElement("div");
      list.className = "radar-rows";
      const showLimit = gitRadarExpanded ? filteredFiles.length : 7;

      for (const f of filteredFiles.slice(0, showLimit)) {
        const fAdd = f.added || 0;
        const fDel = f.deleted || 0;
        const addW = Math.round((fAdd / maxFileDelta) * 100);
        const delW = Math.round((fDel / maxFileDelta) * 100);

        const row = document.createElement("div");
        row.className = "radar-row";
        const tipText = [f.relPath || f.name, f.summary ? `— ${f.summary}` : ""]
          .filter(Boolean)
          .join(" ");

        const code = String(f.code || (isGit ? "M" : "E"));
        appendElement(row, "span", "rr-code code-" + code.replace(/[^A-Z]/gi, "U"), code);
        if (f.formatBadge) {
          appendElement(row, "span", `rr-fmt cat-${f.category || "code"}`, f.formatBadge);
        }
        const mainBtn = appendElement(row, "button", "rr-main");
        mainBtn.dataset.tip = tipText;
        mainBtn.dataset.tipAlways = "1";
        appendElement(mainBtn, "span", "rr-name", f.name);
        if (f.relDir) appendElement(mainBtn, "span", "rr-dir", f.relDir);
        const meter = appendElement(row, "div", "rr-meter");
        meter.setAttribute("aria-hidden", "true");
        const nums = appendElement(meter, "span", "rr-nums");
        if (fAdd > 0) appendElement(nums, "em", "add", "+" + fAdd);
        if (fDel > 0) appendElement(nums, "em", "del", "-" + fDel);
        if (fAdd > 0 || fDel > 0) {
          const track = appendElement(meter, "span", "rr-bar-track");
          appendElement(track, "span", "rr-bar-add").style.width = `${Math.max(fAdd > 0 ? 10 : 0, addW)}%`;
          appendElement(track, "span", "rr-bar-del").style.width = `${Math.max(fDel > 0 ? 10 : 0, delW)}%`;
        }
        const actions = appendElement(row, "div", "rr-acts");
        actions.innerHTML =
          `<button class="rr-btn" data-act="diff" data-tip="${uiText("View Changes", "\u67e5\u770b\u6539\u4e86\u54ea\u513f")}" data-tip-always="1">Diff</button>` +
          `<button class="rr-btn" data-act="open" data-tip="${uiText("Open File", "\u6253\u5f00\u539f\u6587\u4ef6")}" data-tip-always="1">\u2197</button>` +
          '<button class="rr-btn ai" data-act="review" data-tip="AI Diff Review" data-tip-always="1">' + ICONS.sparkle + "</button>";
        bindFileDragSource(mainBtn, f.path);
        mainBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "openFileDiff",
            filePath: f.path,
            gitStatus: code,
            repoRoot: f.repoRoot || radar.repoRoot || proj.path || "",
          });
        });
        row.querySelector('[data-act="diff"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "openFileDiff",
            filePath: f.path,
            gitStatus: code,
            repoRoot: f.repoRoot || radar.repoRoot || proj.path || "",
          });
        });
        row.querySelector('[data-act="open"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: "openFile", filePath: f.path });
        });
        row.querySelector('[data-act="review"]').addEventListener("click", (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: "reviewFileDiff",
            filePath: f.path,
            gitStatus: code,
          });
        });
        list.appendChild(row);
      }

      body.appendChild(list);
      const hiddenRemain = filteredFiles.length - showLimit;
      const totalMore = isGit && gitRadarCategory === "all" && !gitRadarExpanded
        ? Math.max(hiddenRemain, dirtyCount - showLimit)
        : hiddenRemain;
      if (totalMore > 0 || (gitRadarExpanded && filteredFiles.length > 7)) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "radar-more-btn";
        more.textContent = gitRadarExpanded
          ? uiText("Show less", "\u6536\u8d77\u5217\u8868")
          : `+${totalMore} more`;
        more.addEventListener("click", (e) => {
          e.stopPropagation();
          gitRadarExpanded = !gitRadarExpanded;
          renderGitRadarPanel(lastGitRadarBoard);
        });
        body.appendChild(more);
      }
    } else {
      const cleanBox = document.createElement("div");
      cleanBox.className = "radar-clean-state";
      const empty = radar.hasGit !== false
        ? uiText("No uncommitted changes.", "\u6682\u65e0\u672a\u63d0\u4ea4\u7684\u6587\u4ef6\u53d8\u66f4\u3002")
        : proj.path
          ? uiText("Git changes are unavailable for this folder.", "\u8be5\u76ee\u5f55\u6682\u65e0 Git \u53d8\u66f4\u4fe1\u606f\u3002")
          : proj.id
            ? uiText("This project has no folder.", "\u8be5\u9879\u76ee\u672a\u5173\u8054\u672c\u5730\u76ee\u5f55\u3002")
            : uiText("Select a project in Agent Sessions.", "\u8bf7\u5728\u5de6\u4fa7\u9009\u62e9\u4e00\u4e2a\u9879\u76ee\u3002");
      appendElement(cleanBox, "div", "rcs-quiet", empty);

      const recentClean = Array.isArray(radar.recentCleanFiles) ? radar.recentCleanFiles : [];
      if (recentClean.length > 0) {
        const strip = document.createElement("div");
        strip.className = "rcs-recent-list";
        const lbl = document.createElement("span");
        lbl.className = "rcs-recent-lbl";
        lbl.textContent = uiText("Recent", "\u6700\u8fd1\u8bbf\u95ee");
        strip.appendChild(lbl);
        for (const rf of recentClean) {
          const rb = document.createElement("button");
          rb.className = "sc-file-chip";
          rb.textContent = rf.formatBadge ? `[${rf.formatBadge}] ${rf.name}` : rf.name;
          rb.dataset.tip = rf.path;
          bindFileDragSource(rb, rf.path);
          rb.addEventListener("click", () =>
            vscode.postMessage({
              type: "openFileDiff",
              filePath: rf.path,
              gitStatus: "",
              repoRoot: radar.repoRoot || proj.path || "",
            })
          );
          strip.appendChild(rb);
        }
        cleanBox.appendChild(strip);
      }
      body.appendChild(cleanBox);
    }

    gitRadarPanel.appendChild(body);
  }

  // 底部显示三家模型在所有项目中的总用量。
  function renderComputePulse(pulse = {}) {
    computePulsePanel.replaceChildren();
    const shares = pulse.shares || {};
    const top = appendElement(computePulsePanel, "div", "cf-top");
    const stats = appendElement(top, "span", "cf-stats");
    for (const [label, value, suffix] of [
      ["7d ", pulse.weekLabel, ""], ["Today ", pulse.todayLabel, ""],
      ["", pulse.peakTokPerSec, " tok/s"], ["", pulse.avgCacheHitPct, "% cache"],
    ]) {
      if (value == null || value === "") continue;
      const metric = appendElement(stats, "span", "", label);
      if (label) appendElement(metric, "strong", "", value);
      else metric.textContent = String(value) + suffix;
    }
    const legend = appendElement(top, "span", "cf-legend");
    const bar = appendElement(computePulsePanel, "div", "cf-bar");
    bar.setAttribute("aria-hidden", "true");
    for (const [harness, abbrev, name] of [
      ["antigravity", "agy", "AGY"], ["codex", "cdx", "Codex"], ["claude", "cld", "Claude"],
    ]) {
      const value = Number(shares[harness]);
      const share = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
      const item = appendElement(legend, "span", "");
      appendElement(item, "i", "dot " + abbrev);
      item.append(`${name} ${share}%`);
      appendElement(bar, "span", "cf-seg " + abbrev).style.width = `${share}%`;
    }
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
    needsActionStrip.innerHTML = `<span class="nas-badge">${uiText("NEEDS YOUR ACTION", "\u5f85\u60a8\u786e\u8ba4")} (${items.length})</span>`;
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

  // 按前置依赖层级优先、同层级内按可执行优先级与声明顺序稳定排列，兼顾真实流水线从左到右展示与并行待办置顶
  function sortTasksTopologically(tasks, priorityFn = null) {
    const list = Array.isArray(tasks) ? tasks : [];
    const indexById = new Map(list.map((t, idx) => [t.id, idx]));
    const byId = new Map(list.map((t) => [t.id, t]));
    const memo = new Map();
    const visiting = new Set();
    const depthOf = (id) => {
      if (memo.has(id)) return memo.get(id);
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const item = byId.get(id);
      let d = 0;
      for (const dep of item?.dependsOn || []) {
        if (byId.has(dep)) d = Math.max(d, depthOf(dep) + 1);
      }
      visiting.delete(id);
      memo.set(id, d);
      return d;
    };
    return [...list].sort((a, b) => {
      const diff = depthOf(a.id) - depthOf(b.id);
      if (diff !== 0) return diff;
      if (typeof priorityFn === "function") {
        const pDiff = priorityFn(a) - priorityFn(b);
        if (pDiff !== 0) return pDiff;
      }
      return (indexById.get(a.id) || 0) - (indexById.get(b.id) || 0);
    });
  }

  // 计算每个工作流节点的拓扑阶段深度，用于将顺序步骤用箭头串联、将并行步骤同列叠放
  function computeTaskStageDepths(tasks) {
    const byId = new Map((tasks || []).map((t) => [t.id, t]));
    const memo = new Map();
    const visiting = new Set();
    const depthOf = (id) => {
      if (memo.has(id)) return memo.get(id);
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const item = byId.get(id);
      let d = 0;
      for (const dep of item?.dependsOn || []) {
        if (byId.has(dep)) d = Math.max(d, depthOf(dep) + 1);
      }
      visiting.delete(id);
      memo.set(id, d);
      return d;
    };
    for (const t of tasks || []) depthOf(t.id);
    return memo;
  }

  // 计算指定任务的所有下游节点集合，保证原地调整依赖顺序时下拉框天然无环
  function collectTaskDescendants(tasks, rootId) {
    const childrenByParent = new Map();
    for (const t of tasks || []) {
      for (const dep of t.dependsOn || []) {
        if (!childrenByParent.has(dep)) childrenByParent.set(dep, []);
        childrenByParent.get(dep).push(t.id);
      }
    }
    const out = new Set();
    const stack = [...(childrenByParent.get(rootId) || [])];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || out.has(cur)) continue;
      out.add(cur);
      for (const child of childrenByParent.get(cur) || []) {
        if (!out.has(child)) stack.push(child);
      }
    }
    return out;
  }

  // 单一矩形工作流看板：仅在实际存在任务/工作流/制品时展示，直观呈现「谁在干嘛、谁先谁后、从谁到谁」，并支持节点内原地临时改派模型或编辑任务
  let expandedBoard = "";
  let lastSquadLiveSig = "";
  let lastSquadScopeKey = "";
  let lastSquadCycleKey = "";
  const expandedTaskDetails = new Set();
  const expandedDetailScrollTop = new Map();

  // 提取多行文本首行摘要，仅用于缺少宿主投影的旧快照保守兼容
  function firstNonEmptyLine(text) {
    return (
      String(text || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || ""
    );
  }

  // 读取宿主权威投影的 primaryBlocker（显式 null 直接尊重）；仅在旧快照完全缺失该字段时做保守兼容，绝不拿过期意见冒充当前返工或放行
  function resolveSquadPrimaryBlocker(board) {
    const tb = board?.taskBoard;
    if (!tb || typeof tb !== "object") return null;
    if (Object.prototype.hasOwnProperty.call(tb, "primaryBlocker")) {
      return tb.primaryBlocker && typeof tb.primaryBlocker === "object" ? tb.primaryBlocker : null;
    }
    const tasks = Array.isArray(tb.tasks) ? tb.tasks : [];
    const run = tb.workflow && !["completed", "stopped"].includes(tb.workflow.phase) ? tb.workflow : null;
    const unconfirmed = tasks.find((t) => t.dispatch && t.dispatch.canResolve !== false);
    if (unconfirmed) {
      return {
        kind: "unconfirmed",
        kicker: "UNCONFIRMED",
        taskId: unconfirmed.id,
        summary: firstNonEmptyLine(unconfirmed.dispatch?.error) || "Unconfirmed delivery — check target chat before retrying",
        permission: unconfirmed.permission || "",
      };
    }
    const curTask = run?.taskId ? tasks.find((t) => t.id === run.taskId) || null : null;
    if (run && ["paused", "failed"].includes(run.phase)) {
      return {
        kind: run.phase,
        kicker: run.phase === "paused" ? "PAUSED" : "BLOCKED",
        taskId: run.taskId || "",
        summary: firstNonEmptyLine(run.error) || (run.phase === "paused" ? "Workflow paused" : "Workflow interrupted"),
        permission: curTask?.permission || "",
      };
    }
    if (run?.phase === "approval") {
      return {
        kind: "approval",
        kicker: curTask?.permission === "workspace-write" ? "WRITE GATE" : "APPROVAL",
        taskId: run.taskId || "",
        summary:
          curTask?.permission === "workspace-write"
            ? "Awaiting write permission approval before executing"
            : "Awaiting checkpoint approval before continuing",
        permission: curTask?.permission || "",
        requiresApproval: true,
      };
    }
    return null;
  }

  // 判断绑定会话标题是否与任务标题实质重复，避免在单张任务卡上连续两行铺陈相同文字
  function isDuplicateSessionTitle(taskTitle, sessionTitle) {
    const a = String(taskTitle || "").trim().toLowerCase().replace(/\s+/g, " ");
    const b = String(sessionTitle || "").trim().toLowerCase().replace(/\s+/g, " ");
    return Boolean(a && b && a === b);
  }

  // 按自定义 focusId 在工作流卡片区域内安全定位可聚焦元素，不依赖 CSS.escape
  function findSquadFocusTarget(root, focusId) {
    if (!root || !focusId) return null;
    for (const el of root.querySelectorAll("[data-focus-id]")) {
      if (el.dataset.focusId === focusId) return el;
    }
    return null;
  }

  // 为指定节点打开原地临时编辑器（支持一键切换 Claude / Codex / Antigravity、修改任务描述与调整先后顺序）
  function openInlineTaskEditor(task, board) {
    const sessions = Array.isArray(board?.projectSessions) ? board.projectSessions : [];
    const charter = board?.collaborationCharter || null;
    if (!task) {
      const tasks = sortTasksTopologically(Array.isArray(board?.taskBoard?.tasks) ? board.taskBoard.tasks : []);
      const lastTask = tasks[tasks.length - 1] || null;
      const enabled = Array.isArray(board?.enabledHarnesses) && board.enabledHarnesses.length
        ? board.enabledHarnesses
        : ["antigravity", "claude", "codex"];
      const preferredNext =
        enabled.find((h) => h !== lastTask?.assignee) || enabled[0] || "claude";
      const cand = sessions.find((s) => s.harness === preferredNext);
      wfEditUi.openKey = "__new__";
      wfEditUi.assignee = preferredNext;
      wfEditUi.title = "";
      wfEditUi.depMode = lastTask ? lastTask.id : "root";
      wfEditUi.targetSessionId = cand?.id || "";
      wfEditUi.targetSessionTitle = cand?.title || "";
      wfEditUi.expectedTaskVersion = "";
      wfEditUi.error = "";
      lastSquadLiveSig = "";
      return;
    }
    const matchedRole =
      charter?.roles?.find((r) => (task.role && r.id === task.role) || (!task.role && r.harness === task.assignee)) || null;
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    wfEditUi.openKey = task.id;
    wfEditUi.assignee = safeHarnessToken(task.assignee);
    wfEditUi.title = task.title || "";
    wfEditUi.depMode = deps.length === 0 ? "root" : deps.length === 1 ? deps[0] : "keep";
    wfEditUi.targetSessionId = task.targetSessionId || matchedRole?.sessionId || "";
    wfEditUi.targetSessionTitle = task.targetSessionTitle || matchedRole?.sessionTitle || "";
    wfEditUi.expectedTaskVersion = task.cardVersion || "";
    wfEditUi.error = "";
    lastSquadLiveSig = "";
  }

  // 关闭节点内的临时编辑器并清理错误提示
  function closeInlineTaskEditor() {
    wfEditUi.openKey = "";
    wfEditUi.error = "";
    wfEditUi.isComposing = false;
    lastSquadLiveSig = "";
  }

  // 在工作流节点内部渲染轻量原地编辑器（模型胶囊切换 + 任务说明输入框 + 先后顺序/目标对话选择）
  function renderNodeInlineEditor(hostEl, task, { board, scope, topoAll, stepNumberById, doneSet, active }) {
    const enabled = Array.isArray(board?.enabledHarnesses) && board.enabledHarnesses.length
      ? board.enabledHarnesses
      : ["antigravity", "codex", "claude"];
    const sessions = Array.isArray(board?.projectSessions) ? board.projectSessions : [];
    const isAdd = !task;

    const editor = appendElement(hostEl, "div", "wf-inline-editor");
    editor.dataset.editKey = isAdd ? "__new__" : task.id;
    editor.dataset.scopeKey = JSON.stringify(scope);
    editor.addEventListener("click", (e) => e.stopPropagation());

    if (wfEditUi.error) {
      appendElement(editor, "div", "wf-edit-error", wfEditUi.error);
    }

    // 1) 一键切换执行助手（Antigravity / Claude / Codex）
    const agentRow = appendElement(editor, "div", "wf-edit-agents");
    for (const h of ["antigravity", "claude", "codex"]) {
      if (!enabled.includes(h) && h !== wfEditUi.assignee) continue;
      const isSelected = wfEditUi.assignee === h;
      const pill = appendElement(
        agentRow,
        "button",
        `wf-agent-option harness-${h}` + (isSelected ? " active" : "")
      );
      pill.type = "button";
      pill.dataset.harness = h;
      appendHarnessIcon(pill, h);
      appendElement(pill, "span", "", HARNESS_NAMES[h] || h);
      pill.addEventListener("click", () => {
        if (wfEditUi.assignee === h) return;
        wfEditUi.editSeq++;
        wfEditUi.assignee = h;
        const cand = sessions.find((s) => s.harness === h);
        wfEditUi.targetSessionId = cand?.id || "";
        wfEditUi.targetSessionTitle = cand?.title || "";
        wfEditUi.error = "";
        lastSquadLiveSig = "";
        renderStudioDagStrip(state.board || board, { force: true });
        findSquadFocusTarget(studioDagStrip, `wf-input:${isAdd ? "__new__" : task.id}`)?.focus({ preventScroll: true });
      });
    }

    // 2) 原地编辑该步骤要做什么
    const titleInput = appendElement(editor, "input", "wf-edit-input");
    titleInput.type = "text";
    titleInput.value = wfEditUi.title;
    titleInput.placeholder = isAdd
      ? isZhUi()
        ? `\u8ba9 ${HARNESS_SHORT[wfEditUi.assignee] || wfEditUi.assignee} \u63a5\u4e0b\u6765\u505a\u4ec0\u4e48\uff1f`
        : `What should ${HARNESS_SHORT[wfEditUi.assignee] || wfEditUi.assignee} do next?`
      : uiText("Edit what this step does\u2026", "\u7f16\u8f91\u8be5\u6b65\u9aa4\u7684\u4efb\u52a1\u5185\u5bb9\u2026");
    titleInput.dataset.focusId = `wf-input:${isAdd ? "__new__" : task.id}`;
    let localComposing = false;
    titleInput.addEventListener("compositionstart", () => {
      localComposing = true;
      wfEditUi.isComposing = true;
    });
    titleInput.addEventListener("compositionend", () => {
      localComposing = false;
      wfEditUi.isComposing = false;
    });
    titleInput.addEventListener("input", () => {
      wfEditUi.editSeq++;
      wfEditUi.title = titleInput.value;
    });

    // 3) 先后顺序（在谁之后执行）与可选会话绑定
    const selectsRow = appendElement(editor, "div", "wf-edit-selects");
    let depSelect = null;
    const forbiddenIds = task ? collectTaskDescendants(topoAll, task.id) : new Set();
    if (task) forbiddenIds.add(task.id);
    const eligiblePreds = topoAll.filter((cand) => !forbiddenIds.has(cand.id));
    if (eligiblePreds.length > 0 || (task?.dependsOn?.length || 0) > 0) {
      depSelect = appendElement(selectsRow, "select", "wf-edit-select wf-dep-select");
      depSelect.setAttribute("aria-label", "Step execution order");
      if (task && Array.isArray(task.dependsOn) && task.dependsOn.length > 1) {
        const curList = task.dependsOn.map((id) => `#${stepNumberById.get(id) || id}`).join(", ");
        const keepOpt = appendElement(depSelect, "option", "", `After ${curList}`);
        keepOpt.value = "keep";
        if (wfEditUi.depMode === "keep") keepOpt.selected = true;
      }
      const rootOpt = appendElement(
        depSelect,
        "option",
        "",
        uiText("First step (no prerequisite)", "\u9996\u6b65\uff08\u65e0\u524d\u7f6e\u4f9d\u8d56\uff09")
      );
      rootOpt.value = "root";
      if (wfEditUi.depMode === "root") rootOpt.selected = true;
      for (const pred of eligiblePreds) {
        const num = stepNumberById.get(pred.id) || 1;
        const pShort = HARNESS_SHORT[safeHarnessToken(pred.assignee)] || pred.assignee;
        const shortT = pred.title.length > 26 ? pred.title.slice(0, 25) + "\u2026" : pred.title;
        const opt = appendElement(
          depSelect,
          "option",
          "",
          isZhUi() ? `\u5728 #${num} (${pShort}) \u4e4b\u540e \u00b7 ${shortT}` : `After #${num} (${pShort}) \u00b7 ${shortT}`
        );
        opt.value = pred.id;
        if (wfEditUi.depMode === pred.id) opt.selected = true;
      }
      depSelect.addEventListener("change", () => {
        wfEditUi.editSeq++;
        wfEditUi.depMode = depSelect.value;
        lastSquadLiveSig = "";
        renderStudioDagStrip(state.board || board, { force: true });
      });
    }

    const matchingSessions = sessions.filter((s) => s.harness === wfEditUi.assignee);
    if (matchingSessions.length > 0 || wfEditUi.targetSessionId) {
      const sessSelect = appendElement(selectsRow, "select", "wf-edit-select wf-sess-select");
      sessSelect.setAttribute("aria-label", "Target conversation");
      const autoOpt = appendElement(
        sessSelect,
        "option",
        "",
        uiText("Auto / New chat", "\u81ea\u52a8 / \u65b0\u5efa\u4f1a\u8bdd")
      );
      autoOpt.value = "";
      if (!wfEditUi.targetSessionId) autoOpt.selected = true;
      if (wfEditUi.targetSessionId && !matchingSessions.some((s) => s.id === wfEditUi.targetSessionId)) {
        const boundOpt = appendElement(
          sessSelect,
          "option",
          "",
          wfEditUi.targetSessionTitle || wfEditUi.targetSessionId.slice(0, 10)
        );
        boundOpt.value = wfEditUi.targetSessionId;
        boundOpt.selected = true;
      }
      for (const s of matchingSessions) {
        const opt = appendElement(sessSelect, "option", "", s.title || s.id);
        opt.value = s.id;
        if (s.id === wfEditUi.targetSessionId) opt.selected = true;
      }
      sessSelect.addEventListener("change", () => {
        wfEditUi.editSeq++;
        wfEditUi.targetSessionId = sessSelect.value;
        const hit = matchingSessions.find((s) => s.id === sessSelect.value);
        wfEditUi.targetSessionTitle = hit ? hit.title || "" : "";
      });
    }

    const resolveEditedDeps = () => {
      if (wfEditUi.depMode === "root") return [];
      if (wfEditUi.depMode === "keep" && task) return Array.isArray(task.dependsOn) ? [...task.dependsOn] : [];
      return wfEditUi.depMode ? [wfEditUi.depMode] : [];
    };

    const submitEdit = (dispatchNow = false) => {
      const cleanT = String(wfEditUi.title || "").trim();
      if (!cleanT) {
        titleInput.focus();
        return;
      }
      wfEditUi.error = "";
      const clientActionId = `wfe-${++wfEditUi.actionSeq}`;
      wfEditUi.pendingActions.set(clientActionId, {
        projectKey: wfEditUi.projectKey,
        openKey: wfEditUi.openKey,
        editSeq: wfEditUi.editSeq,
      });
      vscode.postMessage({
        type: "editWorkflowTaskInline",
        ...scope,
        clientActionId,
        mode: isAdd ? "add" : "edit",
        taskId: isAdd ? "" : task.id,
        expectedTaskVersion: isAdd ? "" : wfEditUi.expectedTaskVersion || task.cardVersion || "",
        assignee: wfEditUi.assignee,
        title: cleanT,
        dependsOn: resolveEditedDeps(),
        targetSessionId: wfEditUi.targetSessionId || "",
        targetSessionTitle: wfEditUi.targetSessionTitle || "",
        ...(dispatchNow ? { dispatchNow: true } : {}),
      });
    };

    titleInput.addEventListener("keydown", (ev) => {
      if (ev.isComposing || localComposing || wfEditUi.isComposing || ev.keyCode === 229 || ev.key === "Process") {
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submitEdit(false);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        const returnFocusId = isAdd ? "hdr:addStep" : `step:${task.id}:agent`;
        closeInlineTaskEditor();
        renderStudioDagStrip(state.board || board, { force: true });
        findSquadFocusTarget(studioDagStrip, returnFocusId)?.focus({ preventScroll: true });
      }
    });

    const editedDeps = resolveEditedDeps();
    const canSendImmediately =
      Boolean(scope.projectPath) &&
      !active &&
      !task?.checkpointRequired &&
      editedDeps.every((depId) => doneSet.has(depId));

    const actBar = appendElement(editor, "div", "wf-edit-actions");
    const saveBtn = appendElement(
      actBar,
      "button",
      "ssc-act-btn primary wf-save-btn",
      isAdd ? uiText("Add step", "\u6dfb\u52a0\u6b65\u9aa4") : uiText("Save", "\u4fdd\u5b58")
    );
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => submitEdit(false));

    if (canSendImmediately) {
      const sendBtn = appendElement(
        actBar,
        "button",
        "ssc-act-btn wf-save-send-btn",
        `${
          isAdd ? uiText("Add & Send", "\u6dfb\u52a0\u5e76\u6d3e\u53d1") : uiText("Save & Send", "\u4fdd\u5b58\u5e76\u6d3e\u53d1")
        } \u2192 ${HARNESS_SHORT[wfEditUi.assignee] || wfEditUi.assignee}`
      );
      sendBtn.type = "button";
      sendBtn.addEventListener("click", () => submitEdit(true));
    }

    const cancelBtn = appendElement(actBar, "button", "ssc-act-btn ghost wf-cancel-btn", uiText("Cancel", "\u53d6\u6d88"));
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      const returnFocusId = isAdd ? "hdr:addStep" : `step:${task.id}:agent`;
      closeInlineTaskEditor();
      renderStudioDagStrip(state.board || board);
      findSquadFocusTarget(studioDagStrip, returnFocusId)?.focus({ preventScroll: true });
    });
  }

  function renderStudioDagStrip(board, { force = false } = {}) {
    if (!studioDagStrip) return;
    const projPath = board?.effectiveProjectPath || "";
    const deliverables = (Array.isArray(board?.studioDeliverables) ? board.studioDeliverables : []).filter(
      (a) => Boolean(a?.openPath)
    );
    const room = board?.liveRoom && board.liveRoom.url ? board.liveRoom : null;
    const tasks = Array.isArray(board?.taskBoard?.tasks) ? board.taskBoard.tasks : [];
    const run = board?.taskBoard?.workflow;
    const active = Boolean(run && !["completed", "stopped"].includes(run.phase));
    const charter = board?.collaborationCharter || null;

    // 没有任何进行中的任务、协作房间或已导出制品时完全隐藏，零前置工程配置干扰
    if (!active && !room && deliverables.length === 0 && tasks.length === 0) {
      studioDagStrip.hidden = true;
      studioDagStrip.replaceChildren();
      lastSquadLiveSig = "";
      return;
    }
    studioDagStrip.hidden = false;

    const scope = {
      projectId: board.focusedProject?.id || "",
      projectPath: projPath,
      projectName: board.effectiveProjectName || "",
    };
    const key = JSON.stringify(scope);
    const cycleId = String(
      board?.taskBoard?.cycleId ||
        board?.taskBoard?.reviewLoop?.cycleId ||
        (tasks[0]?.id ? `cycle-${tasks[0].id}` : "c0")
    );
    const scopeCyclePrefix = `${key}|${cycleId}|`;
    const validDetailKeys = new Set(
      tasks.map((t) => {
        const detailIdentity =
          String(t.cardDisplay?.detailIdentity || "").trim() ||
          `${t.cycleId || cycleId}|${t.cardVersion || ""}|${t.title || ""}|${t.assignee || ""}|${t.artifactId || ""}`;
        return `${scopeCyclePrefix}${t.id}|${detailIdentity}`;
      })
    );
    const scopeChanged = Boolean(lastSquadScopeKey && lastSquadScopeKey !== key);
    if (scopeChanged || (lastSquadCycleKey && lastSquadCycleKey !== scopeCyclePrefix)) {
      for (const detailKey of [...expandedTaskDetails]) {
        if (!detailKey.startsWith(scopeCyclePrefix)) {
          expandedTaskDetails.delete(detailKey);
          expandedDetailScrollTop.delete(detailKey);
        }
      }
    }
    for (const detailKey of [...expandedTaskDetails]) {
      if (!validDetailKeys.has(detailKey)) {
        expandedTaskDetails.delete(detailKey);
        expandedDetailScrollTop.delete(detailKey);
      }
    }
    for (const scrollKey of [...expandedDetailScrollTop.keys()]) {
      if (!validDetailKeys.has(scrollKey)) expandedDetailScrollTop.delete(scrollKey);
    }
    if (wfEditUi.openKey && wfEditUi.openKey !== "__new__" && !tasks.some((t) => t.id === wfEditUi.openKey)) {
      closeInlineTaskEditor();
    }
    lastSquadScopeKey = key;
    lastSquadCycleKey = scopeCyclePrefix;

    // 用户正在当前项目同一节点内输入或处于中文输入法组合选词期间，跳过后台轮询刷新以避免打断输入焦点；切换项目或显式交互则立即重绘
    const activeEditEl = studioDagStrip.querySelector(".wf-inline-editor");
    if (
      !force &&
      !scopeChanged &&
      wfEditUi.openKey &&
      activeEditEl &&
      activeEditEl.dataset.scopeKey === key &&
      activeEditEl.dataset.editKey === wfEditUi.openKey &&
      (wfEditUi.isComposing || (document.activeElement && activeEditEl.contains(document.activeElement)))
    ) {
      return;
    }

    const expanded = expandedBoard === key;
    const scopedExpandedDetails = [...expandedTaskDetails].filter((k) => k.startsWith(scopeCyclePrefix)).sort();

    let liveDeck = studioDagStrip.querySelector(".squad-live-deck");
    if (!liveDeck) {
      studioDagStrip.replaceChildren();
      liveDeck = appendElement(studioDagStrip, "div", "squad-live-deck");
      lastSquadLiveSig = "";
    }

    const squadLiveSig = JSON.stringify({
      lang: isZhUi() ? "zh" : "en",
      key,
      expanded,
      scopedExpandedDetails,
      editOpenKey: wfEditUi.openKey,
      editAssignee: wfEditUi.assignee,
      editDepMode: wfEditUi.depMode,
      editError: wfEditUi.error,
      taskBoard: board.taskBoard || null,
      charterRev: charter?.revision || 0,
      enabledHarnesses: board.enabledHarnesses || null,
      projectSessions: (board.projectSessions || []).map((s) => `${s.harness}:${s.id}:${s.title}`),
      deliverables,
      room,
    });
    if (squadLiveSig === lastSquadLiveSig && liveDeck.childNodes.length > 0) {
      return;
    }
    lastSquadLiveSig = squadLiveSig;

    const prevFocusEl = liveDeck.contains(document.activeElement) ? document.activeElement : null;
    const prevFocusId = prevFocusEl?.dataset?.focusId || "";
    for (const openPanel of liveDeck.querySelectorAll(".ssc-detail-panel[data-detail-key]")) {
      const dk = openPanel.dataset.detailKey;
      if (dk && validDetailKeys.has(dk)) {
        expandedDetailScrollTop.set(dk, openPanel.scrollTop || 0);
      }
    }
    liveDeck.replaceChildren();

    const topoOrderAll = sortTasksTopologically(tasks);
    const orderedFlowHarnesses = [];
    for (const t of topoOrderAll) {
      const h = safeHarnessToken(t.assignee);
      if (orderedFlowHarnesses.at(-1) !== h) orderedFlowHarnesses.push(h);
    }
    const distinctHarnesses = [...new Set(orderedFlowHarnesses)];
    if (distinctHarnesses.length > 0) {
      const c1 = COLLAB_COLORS[distinctHarnesses[0]] || "#3b82f6";
      const c2 = COLLAB_COLORS[distinctHarnesses[1] || distinctHarnesses[0]] || c1;
      studioDagStrip.style.setProperty("--squad-c1", c1);
      studioDagStrip.style.setProperty("--squad-c2", c2);
    }

    // 单个统一的毛玻璃矩形工作流框：把标题、流向链、目标/阻塞提示与带箭头的节点流全部收纳在同一个矩形框内
    const deckCard = appendElement(liveDeck, "div", "squad-bento-card wf-board-box");

    const secHdr = appendElement(deckCard, "div", "mc-sec-hdr squad-sec-hdr wf-box-hdr");
    const secLeft = appendElement(secHdr, "div", "mc-sec-left squad-sec-left");
    appendElement(secLeft, "span", "mc-sec-title", uiText("Workflow", "\u5de5\u4f5c\u6d41"));

    if (orderedFlowHarnesses.length > 0) {
      const chainBadge = appendElement(secLeft, "span", "squad-chain-badge");
      for (const h of distinctHarnesses.slice(0, 3)) {
        appendElement(chainBadge, "i", `collab-dot ${h}`);
      }
      const flowText = orderedFlowHarnesses.map((h) => HARNESS_SHORT[h] || h).join(" \u2192 ");
      appendElement(chainBadge, "span", "squad-chain-text", flowText);
    }

    const doneTasksCount = tasks.filter((t) => t.status === "done" && !t.dispatch).length;
    const phaseDisplay = active
      ? {
          approval: uiText("Approval", "\u5f85\u5ba1\u6279"),
          review: uiText("In Review", "\u5ba1\u6838\u4e2d"),
          running: uiText("Running", "\u8fd0\u884c\u4e2d"),
          paused: uiText("Paused", "\u5df2\u6682\u505c"),
          failed: uiText("Blocked", "\u5df2\u963b\u585e"),
          stopping: uiText("Stopping", "\u505c\u6b62\u4e2d"),
        }[run.phase] || run.phase
      : "";
    if (active || tasks.length > 0) {
      const countLabel = active
        ? phaseDisplay
        : `${doneTasksCount}/${tasks.length} ${uiText("done", "\u5df2\u5b8c\u6210")}`;
      appendElement(secLeft, "span", "mc-sec-count squad-phase-pill", countLabel);
    }

    const liveLoop = board?.taskBoard?.reviewLoop;
    if (liveLoop?.enabled) {
      const rNum = Number(liveLoop.round) || Number(run?.loopRound) || 1;
      const rMax = Number(liveLoop.maxRounds) || Number(run?.maxReviewRounds) || 3;
      const loopPhaseLabel =
        String(board?.taskBoard?.loopBadge || "").trim() ||
        (liveLoop.phase === "stopped"
          ? `Stopped R${rNum}/${rMax}`
          : liveLoop.phase === "circuit_broken"
            ? `Circuit Broken R${rNum}/${rMax}`
            : liveLoop.phase === "awaiting_release_gate"
              ? `Release Gate R${rNum}/${rMax}`
              : liveLoop.phase === "released"
                ? `Released R${rNum}/${rMax}`
                : `R${rNum}/${rMax}`);
      const roundEl = appendElement(secLeft, "span", "mc-sec-count squad-round-pill", loopPhaseLabel);
      roundEl.title = `Review loop round ${rNum} of ${rMax}`;
    }

    const hdrRight = appendElement(secHdr, "div", "sds-group squad-hdr-actions");
    const addHdrAction = (label, actionName, onClick, extraClass = "", focusKey = "") => {
      const btn = appendElement(
        hdrRight,
        "button",
        "sds-chip workflow-state" + (extraClass ? " " + extraClass : ""),
        label
      );
      btn.type = "button";
      btn.dataset.focusId = focusKey || (actionName ? `hdr:${actionName}` : `hdr:${label}`);
      btn.onclick =
        onClick ||
        (() =>
          vscode.postMessage({
            ...scope,
            type: "workflowAction",
            action: actionName,
            version: board.taskBoard?.version || "",
          }));
      return btn;
    };

    if (projPath && board.taskBoard) {
      if (!active && tasks.length > 0) {
        const addStepBtn = addHdrAction(
          uiText("+ Step", "+ \u6b65\u9aa4"),
          "",
          () => {
            if (wfEditUi.openKey === "__new__") {
              closeInlineTaskEditor();
              renderStudioDagStrip(state.board || board, { force: true });
            } else {
              openInlineTaskEditor(null, state.board || board);
              renderStudioDagStrip(state.board || board, { force: true });
              findSquadFocusTarget(studioDagStrip, "wf-input:__new__")?.focus({ preventScroll: true });
            }
          },
          wfEditUi.openKey === "__new__" ? "is-open" : "",
          "hdr:addStep"
        );
        addStepBtn.title = uiText(
          "Temporarily insert or append a step into this workflow",
          "\u5728\u5f53\u524d\u5de5\u4f5c\u6d41\u4e2d\u4e34\u65f6\u63d2\u5165\u6216\u8ffd\u52a0\u6b65\u9aa4"
        );
      }
      if (!active) {
        if (tasks.some((t) => t.status !== "done")) {
          addHdrAction(uiText("Run plan", "\u6267\u884c\u6d41\u7a0b"), "start");
          if (expanded || tasks.length <= 4) addHdrAction(uiText("Discard pending", "\u6e05\u7a7a\u5f85\u529e"), "discard");
        }
      } else {
        if (run.phase === "approval") addHdrAction(uiText("Review step", "\u5ba1\u6838\u6b65\u9aa4"), "approve", null, "live");
        if (run.phase === "review") {
          addHdrAction(uiText("Accept result", "\u901a\u8fc7\u9a8c\u6536"), "accept", null, "live");
          addHdrAction(uiText("Request changes", "\u6253\u56de\u4fee\u6539"), "revise");
        }
        if (run.phase === "running") addHdrAction(uiText("Pause", "\u6682\u505c"), "pause");
        if (["paused", "failed"].includes(run.phase)) {
          addHdrAction(uiText("Review & retry", "\u6838\u5bf9\u5e76\u91cd\u8bd5"), "retry", null, "role-sync-alert");
          if (tasks.some((t) => t.id === run.taskId && t.permission === "review")) {
            addHdrAction(uiText("Change assistant", "\u5207\u6362\u6a21\u578b"), "transfer");
          }
        }
        addHdrAction(uiText("Stop", "\u505c\u6b62"), "stop");
      }
    }

    if (tasks.length > 4) {
      const toggle = addHdrAction(
        expanded
          ? uiText("Show fewer", "\u6536\u8d77")
          : uiText("All tasks \u00b7 " + tasks.length, "\u5168\u90e8\u6b65\u9aa4 \u00b7 " + tasks.length),
        "",
        () => {
          expandedBoard = expanded ? "" : key;
          renderStudioDagStrip(state.board || board);
          findSquadFocusTarget(studioDagStrip.querySelector(".squad-live-deck"), "hdr:expand")?.focus();
        },
        "",
        "hdr:expand"
      );
      toggle.setAttribute("aria-expanded", String(expanded));
    }

    const goalText = String(board.taskBoard?.goal || "").trim();
    const primaryBlocker = resolveSquadPrimaryBlocker(board);
    if (goalText || primaryBlocker) {
      const missionBar = appendElement(deckCard, "div", "squad-mission-bar");
      if (goalText) {
        appendElement(missionBar, "span", "smb-kicker", uiText("GOAL", "\u76ee\u6807"));
        const goalEl = appendElement(missionBar, "span", "smb-text", goalText);
        goalEl.title = "Click to expand or collapse full workflow goal";
        goalEl.addEventListener("click", () => {
          goalEl.classList.toggle("is-expanded");
        });
      }
      if (primaryBlocker && primaryBlocker.summary) {
        const blockerRow = appendElement(
          missionBar,
          "div",
          `smb-blocker kind-${String(primaryBlocker.kind || "blocked").replace(/[^a-z0-9_-]/gi, "")}`
        );
        const blockerTask = primaryBlocker.taskId ? tasks.find((t) => t.id === primaryBlocker.taskId) || null : null;
        const rawBlockerKicker =
          String(primaryBlocker.kicker || "").trim() ||
          {
            rework_approval: "REWORK",
            rework: "REWORK",
            approval: primaryBlocker.permission === "workspace-write" ? "WRITE GATE" : "APPROVAL",
            unconfirmed: "UNCONFIRMED",
            release_gate: "RELEASE GATE",
            step_review: "STEP REVIEW",
            reapproval: "RE-VERIFY",
            re_review: "RE-REVIEW",
            awaiting_review: "AWAITING REVIEW",
            stopped: "STOPPED",
            running: "RUNNING",
            quota: "QUOTA",
            paused: "PAUSED",
            circuit_broken: "CIRCUIT BROKEN",
            failed: "BLOCKED",
          }[primaryBlocker.kind] ||
          "BLOCKED";
        const zhBlockerMap = {
          REWORK: "\u6253\u56de\u8fd4\u5de5",
          "WRITE GATE": "\u5199\u5165\u5ba1\u6279",
          APPROVAL: "\u5f85\u5ba1\u6279",
          UNCONFIRMED: "\u5f85\u786e\u8ba4\u6295\u9012",
          "RELEASE GATE": "\u5f85\u6700\u7ec8\u653e\u884c",
          "STEP REVIEW": "\u6b65\u9aa4\u9a8c\u6536",
          "RE-VERIFY": "\u91cd\u65b0\u6838\u9a8c",
          "RE-REVIEW": "\u91cd\u65b0\u590d\u5ba1",
          "AWAITING REVIEW": "\u7b49\u5f85\u590d\u5ba1",
          STOPPED: "\u5df2\u505c\u6b62",
          RUNNING: "\u8fd0\u884c\u4e2d",
          QUOTA: "\u989d\u5ea6\u63a5\u529b",
          PAUSED: "\u5df2\u6682\u505c",
          "CIRCUIT BROKEN": "\u8fbe\u8f6e\u6b21\u4e0a\u9650",
          BLOCKED: "\u5df2\u963b\u585e",
        };
        const blockerKicker = isZhUi() ? zhBlockerMap[rawBlockerKicker] || rawBlockerKicker : rawBlockerKicker;
        appendElement(blockerRow, "span", "smb-blocker-kicker", blockerKicker);
        appendElement(blockerRow, "span", "smb-blocker-text", primaryBlocker.summary);
        if (primaryBlocker.artifactId) {
          appendElement(blockerRow, "span", "smb-blocker-artifact", `Artifact \u00b7 ${primaryBlocker.artifactId}`);
        }
        const ownerBadge =
          String(primaryBlocker.ownerLabel || "").trim() ||
          (blockerTask
            ? blockerTask.permission === "workspace-write" && blockerTask.status !== "done"
              ? `${HARNESS_SHORT[safeHarnessToken(blockerTask.assignee)] || blockerTask.assignee} \u00b7 CLI Write Gate`
              : `${HARNESS_SHORT[safeHarnessToken(blockerTask.assignee)] || blockerTask.assignee}`
            : "");
        if (ownerBadge) {
          appendElement(blockerRow, "span", "smb-blocker-owner", ownerBadge);
        }
      }
    }

    if (tasks.length > 0) {
      const done = new Set(tasks.filter((t) => t.status === "done" && !t.dispatch).map((t) => t.id));
      const blocked = (t) => t.dependsOn?.some((id) => !done.has(id));
      const priority = (t) =>
        t.id === run?.taskId || t.dispatch || t.status === "review_gate"
          ? 0
          : done.has(t.id)
            ? 3
            : blocked(t)
              ? 2
              : 1;
      const stepNumberById = new Map(topoOrderAll.map((t, idx) => [t.id, idx + 1]));
      const taskById = new Map(topoOrderAll.map((t) => [t.id, t]));
      const downstreamById = new Map(topoOrderAll.map((t) => [t.id, []]));
      for (const t of topoOrderAll) {
        for (const depId of t.dependsOn || []) {
          if (downstreamById.has(depId)) downstreamById.get(depId).push(t);
        }
      }
      const stageDepths = computeTaskStageDepths(topoOrderAll);
      const topoAll = sortTasksTopologically(tasks, priority);
      let visible = topoAll;
      if (!expanded && topoAll.length > 4) {
        const pickedIds = new Set(
          [...topoAll]
            .sort((a, b) => priority(a) - priority(b))
            .slice(0, 4)
            .map((t) => t.id)
        );
        visible = topoAll.filter((t) => pickedIds.has(t.id));
      }

      // 按拓扑阶段分组并用流向箭头串联（Stage 1 ──▶ Stage 2 ──▶ Stage 3；同阶段并行任务上下叠放）
      const stagesMap = new Map();
      for (const t of visible) {
        const d = stageDepths.get(t.id) || 0;
        if (!stagesMap.has(d)) stagesMap.set(d, []);
        stagesMap.get(d).push(t);
      }
      const orderedStages = [...stagesMap.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
      const hasParallelBranching = orderedStages.some((st) => st.length > 1);
      const hasRunningFlow = Boolean(active || tasks.some((x) => x.status === "in_progress" || x.status === "review_gate"));

      const flowTrack = appendElement(
        deckCard,
        "div",
        "wf-flow-track" + (hasRunningFlow ? " is-flowing" : "")
      );

      orderedStages.forEach((stageTasks, stageIdx) => {
        if (stageIdx > 0) {
          const arrowWrap = appendElement(
            flowTrack,
            "div",
            "wf-flow-connector" + (hasRunningFlow ? " is-live-arrow" : "")
          );
          arrowWrap.setAttribute("aria-hidden", "true");
          arrowWrap.innerHTML =
            '<svg viewBox="0 0 24 14" fill="none"><path d="M1 7h19M15.5 2.5L20.5 7l-5 4.5" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        }
        const stageCol = appendElement(
          flowTrack,
          "div",
          "wf-stage-col" + (stageTasks.length > 1 ? " is-parallel" : "")
        );
        if (stageTasks.length > 1) {
          appendElement(stageCol, "div", "wf-parallel-tag", `${uiText("Parallel", "\u5e76\u884c")} \u00b7 ${stageTasks.length}`);
        }

        for (const t of stageTasks) {
          const isEditingThis = wfEditUi.openKey === t.id;
          const displayHarness = isEditingThis ? safeHarnessToken(wfEditUi.assignee) : safeHarnessToken(t.assignee);
          const tHarness = safeHarnessToken(t.assignee);
          const stLower = String(t.status || "proposed").toLowerCase();
          const isCurrentRunStep = Boolean(active && run?.taskId === t.id);
          const isLivePendingDispatch =
            Boolean(t.dispatch) &&
            (t.dispatch.canResolve === false ||
              (t.dispatch.canResolve === undefined && t.dispatch.phase === "pending"));
          const canEditNode =
            Boolean(projPath) &&
            !isLivePendingDispatch &&
            !t.dispatch &&
            !(active && isCurrentRunStep && ["running", "stopping"].includes(run?.phase));
          const matchedCharterRole =
            charter?.roles?.find((r) => (t.role && r.id === t.role) || (!t.role && r.harness === t.assignee)) || null;
          const boundSid = t.targetSessionId || matchedCharterRole?.sessionId || "";
          const boundTitle = t.targetSessionTitle || matchedCharterRole?.sessionTitle || "";

          const pill = appendElement(
            stageCol,
            "article",
            `dag-task-pill squad-step-card wf-node-card harness-${displayHarness} st-${stLower}` +
              (isCurrentRunStep ? " is-active-step" : "") +
              (isEditingThis ? " is-editing" : "")
          );
          pill.dataset.taskId = t.id;

          const topRow = appendElement(pill, "div", "ssc-top");
          const idLeft = appendElement(topRow, "div", "ssc-id-left");
          appendElement(idLeft, "span", "ssc-step-num", String(stepNumberById.get(t.id) || 1));

          if (canEditNode) {
            const agentTrigger = appendElement(
              idLeft,
              "button",
              `wf-agent-trigger harness-${displayHarness}` + (isEditingThis ? " is-open" : "")
            );
            agentTrigger.type = "button";
            agentTrigger.dataset.focusId = `step:${t.id}:agent`;
            agentTrigger.title = "Click to reassign this step (e.g. switch to Claude, Codex, or Antigravity) or edit its task";
            agentTrigger.setAttribute("aria-expanded", String(isEditingThis));
            const well = appendElement(agentTrigger, "span", `sc-vendor-well ${displayHarness}`);
            appendHarnessIcon(well, displayHarness);
            appendElement(agentTrigger, "span", "ssc-harness-lbl", HARNESS_SHORT[displayHarness] || displayHarness);
            appendElement(agentTrigger, "span", "wf-agent-caret", "\u25be");
            agentTrigger.addEventListener("click", (e) => {
              e.stopPropagation();
              if (wfEditUi.openKey === t.id) {
                closeInlineTaskEditor();
                renderStudioDagStrip(state.board || board, { force: true });
                findSquadFocusTarget(studioDagStrip, `step:${t.id}:agent`)?.focus({ preventScroll: true });
              } else {
                openInlineTaskEditor(t, state.board || board);
                renderStudioDagStrip(state.board || board, { force: true });
                findSquadFocusTarget(studioDagStrip, `wf-input:${t.id}`)?.focus({ preventScroll: true });
              }
            });
          } else {
            const well = appendElement(idLeft, "span", `sc-vendor-well ${tHarness}`);
            appendHarnessIcon(well, tHarness);
            appendElement(idLeft, "span", "ssc-harness-lbl", HARNESS_SHORT[tHarness] || tHarness);
          }

          const statusDisplay =
            stLower === "done"
              ? uiText("DONE", "\u5df2\u5b8c\u6210")
              : stLower === "in_progress" || isCurrentRunStep
                ? uiText("RUNNING", "\u8fd0\u884c\u4e2d")
                : stLower === "review_gate"
                  ? uiText("IN REVIEW", "\u5ba1\u6838\u4e2d")
                  : blocked(t)
                    ? uiText("WAITING", "\u7b49\u5f85\u524d\u7f6e")
                    : stLower === "approved"
                      ? uiText("APPROVED", "\u5df2\u6279\u51c6")
                      : uiText("READY", "\u5c31\u7eea");
          const stSpan = appendElement(topRow, "button", `dag-st st-${stLower}`, statusDisplay);
          stSpan.type = "button";
          stSpan.dataset.focusId = `step:${t.id}:status`;
          stSpan.disabled = Boolean(active || blocked(t));
          stSpan.setAttribute("aria-label", t.title + " \u00b7 " + t.status);
          stSpan.title = blocked(t) ? "Waiting on prerequisite step(s)" : "Click to cycle step status";

          const titleEl = appendElement(pill, "div", "ssc-title", t.title);
          titleEl.dataset.tip = t.title;

          // [ZH] 仅在并行分叉图或需人工门禁时显示依赖胶囊（纯线性 `1 → 2` 链由卡片间的视觉箭头直观表达，隐藏重复文字噪音）
          // [EN] Show dependency provenance chip only on parallel/branching DAGs; pure linear `1 → 2` chains rely on the visual connector arrow
          const metaRow = appendElement(pill, "div", "ssc-meta-row");
          const upTasks = (t.dependsOn || []).map((id) => taskById.get(id)).filter(Boolean);
          const downTasks = downstreamById.get(t.id) || [];
          const flowParts = [];
          if (upTasks.length > 0) {
            const fromStr = upTasks
              .map((u) => `#${stepNumberById.get(u.id) || u.id} ${HARNESS_SHORT[safeHarnessToken(u.assignee)] || u.assignee}`)
              .join(", ");
            flowParts.push(`From ${fromStr}`);
          }
          if (downTasks.length > 0) {
            const toStr = downTasks
              .map((d) => `#${stepNumberById.get(d.id) || d.id} ${HARNESS_SHORT[safeHarnessToken(d.assignee)] || d.assignee}`)
              .join(", ");
            flowParts.push(`\u2192 ${toStr}`);
          }
          if (flowParts.length > 0 && hasParallelBranching) {
            appendElement(metaRow, "span", "ssc-dep-tag wf-flow-rel", flowParts.join("  "));
          }
          if (t.checkpointRequired && stLower === "proposed") {
            appendElement(
              metaRow,
              "span",
              "ssc-dep-tag gate",
              t.permission === "workspace-write" ? "CLI Write Gate" : "Checkpoint"
            );
          }
          let deferredSessBtn = null;
          if (boundSid) {
            const sameAsTaskTitle = isDuplicateSessionTitle(t.title, boundTitle);
            const sessionBtnLabel = sameAsTaskTitle
              ? `\u2197 ${HARNESS_SHORT[tHarness] || tHarness} chat`
              : `\u2197 ${boundTitle || boundSid.slice(0, 10)}`;
            const sessBtn = document.createElement("button");
            sessBtn.className = "ssc-session-btn";
            sessBtn.textContent = sessionBtnLabel;
            sessBtn.type = "button";
            sessBtn.dataset.focusId = `step:${t.id}:session`;
            sessBtn.setAttribute(
              "aria-label",
              `Open bound ${HARNESS_NAMES[tHarness] || tHarness} conversation: ${boundTitle || boundSid}`
            );
            sessBtn.dataset.tip = `Open bound ${HARNESS_NAMES[tHarness] || tHarness} conversation: ${boundTitle || boundSid}`;
            sessBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              vscode.postMessage({
                type: "openSession",
                harness: tHarness,
                sessionId: boundSid,
                projectPath: projPath,
              });
            });
            deferredSessBtn = sessBtn;
          }
          if (!metaRow.childNodes.length) metaRow.remove();

          if (isEditingThis) {
            renderNodeInlineEditor(pill, t, {
              board,
              scope,
              topoAll: topoOrderAll,
              stepNumberById,
              doneSet: done,
              active,
            });
          }

          const hasHostCardDisplay = Boolean(t.cardDisplay && typeof t.cardDisplay === "object");
          const isReworkCard = Boolean(t.cardDisplay?.isReworkTarget);
          const inlineSummary = hasHostCardDisplay
            ? String(t.cardDisplay.inlineSummary || "")
            : firstNonEmptyLine(t.dispatch?.error || (t.status === "done" ? t.resultSummary : "") || "");
          const detailSections = hasHostCardDisplay && Array.isArray(t.cardDisplay.details)
            ? t.cardDisplay.details
            : [];
          if (inlineSummary) {
            const sumEl = appendElement(pill, "div", "ssc-summary" + (isReworkCard ? " is-rework" : ""), inlineSummary);
            if (detailSections.length === 0) {
              sumEl.dataset.tip = inlineSummary;
            }
          }
          const detailIdentity =
            String(t.cardDisplay?.detailIdentity || "").trim() ||
            `${t.cycleId || cycleId}|${t.cardVersion || ""}|${t.title || ""}|${t.assignee || ""}|${t.artifactId || ""}`;
          const detailKey = `${scopeCyclePrefix}${t.id}|${detailIdentity}`;
          const detailExpanded = detailSections.length > 0 && expandedTaskDetails.has(detailKey);
          const safePanelId = `ssc-detail-${String(t.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`;

          let deferredDetailBtn = null;
          let deferredDetailPanel = null;
          if (detailSections.length > 0) {
            const rawBaseToggle = String(t.cardDisplay?.toggleLabel || (isReworkCard ? "View feedback" : "Details"));
            const baseToggleLabel =
              rawBaseToggle === "View feedback"
                ? uiText("View feedback", "\u67e5\u770b\u610f\u89c1")
                : rawBaseToggle === "Details"
                  ? uiText("Details", "\u8be6\u60c5")
                  : rawBaseToggle;
            const detailBtnLabel = detailExpanded
              ? rawBaseToggle === "View feedback"
                ? uiText("Hide feedback", "\u6536\u8d77\u610f\u89c1")
                : uiText("Hide details", "\u6536\u8d77")
              : baseToggleLabel;
            const detailBtn = document.createElement("button");
            detailBtn.className = "ssc-detail-toggle" + (isReworkCard ? " is-rework" : "") + (detailExpanded ? " is-open" : "");
            detailBtn.textContent = detailBtnLabel;
            detailBtn.type = "button";
            detailBtn.dataset.focusId = `detail:${t.id}`;
            detailBtn.dataset.detailKey = detailKey;
            detailBtn.setAttribute("aria-expanded", String(detailExpanded));
            detailBtn.setAttribute("aria-controls", safePanelId);
            detailBtn.setAttribute("aria-label", `${detailBtnLabel} for ${t.title}`);
            const collapseAndReturnFocus = () => {
              if (!expandedTaskDetails.has(detailKey)) return;
              expandedTaskDetails.delete(detailKey);
              expandedDetailScrollTop.delete(detailKey);
              renderStudioDagStrip(state.board || board);
              findSquadFocusTarget(studioDagStrip.querySelector(".squad-live-deck"), `detail:${t.id}`)?.focus({
                preventScroll: true,
              });
            };
            detailBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              if (expandedTaskDetails.has(detailKey)) {
                expandedTaskDetails.delete(detailKey);
                expandedDetailScrollTop.delete(detailKey);
              } else {
                expandedTaskDetails.add(detailKey);
              }
              renderStudioDagStrip(state.board || board);
              findSquadFocusTarget(studioDagStrip.querySelector(".squad-live-deck"), `detail:${t.id}`)?.focus({
                preventScroll: true,
              });
            });
            detailBtn.addEventListener("keydown", (e) => {
              if (e.key === "Escape" && expandedTaskDetails.has(detailKey)) {
                e.preventDefault();
                e.stopPropagation();
                collapseAndReturnFocus();
              }
            });
            deferredDetailBtn = detailBtn;

            if (detailExpanded) {
              const detailPanel = document.createElement("div");
              detailPanel.className = "ssc-detail-panel";
              detailPanel.id = safePanelId;
              detailPanel.setAttribute("role", "region");
              detailPanel.setAttribute("aria-label", `Details for ${t.title}`);
              detailPanel.tabIndex = 0;
              detailPanel.dataset.focusId = `detail-panel:${t.id}`;
              detailPanel.dataset.detailKey = detailKey;
              for (const sec of detailSections) {
                const secWrap = appendElement(detailPanel, "div", "ssc-detail-section");
                appendElement(secWrap, "div", "ssc-detail-kicker", sec.label);
                appendElement(secWrap, "div", "ssc-detail-body", sec.text);
                if (sec.truncated) {
                  const truncRow = appendElement(secWrap, "div", "ssc-detail-trunc");
                  appendElement(truncRow, "span", "", `Truncated at card preview limit (${sec.totalChars} chars). `);
                  const fullLogBtn = appendElement(truncRow, "button", "wf-full-log-link", "Open full text \u2197");
                  fullLogBtn.type = "button";
                  fullLogBtn.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    vscode.postMessage({
                      ...scope,
                      type: "workflowAction",
                      action: "details",
                      version: board.taskBoard?.version || "",
                    });
                  });
                }
              }
              detailPanel.addEventListener(
                "scroll",
                () => {
                  expandedDetailScrollTop.set(detailKey, detailPanel.scrollTop || 0);
                },
                { passive: true }
              );
              detailPanel.addEventListener("keydown", (e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  collapseAndReturnFocus();
                }
              });
              pill.addEventListener("keydown", (e) => {
                if (e.key === "Escape" && expandedTaskDetails.has(detailKey)) {
                  e.preventDefault();
                  e.stopPropagation();
                  collapseAndReturnFocus();
                }
              });
              deferredDetailPanel = detailPanel;
            }
          }

          // [ZH] 统一单行紧凑底栏：左端为关联对话直跳胶囊，右端并排收纳操作按钮、Details 与 Edit，消除三层纵向堆叠
          // [EN] Single-row compact card footer: bound session chip on the left, primary actions + Details + Edit inline on the right
          const actRow = appendElement(pill, "div", "ssc-actions");
          if (deferredSessBtn) {
            actRow.appendChild(deferredSessBtn);
          }
          const actSpacer = appendElement(actRow, "span", "ssc-actions-spacer");
          const goSpan = document.createElement("button");
          goSpan.type = "button";
          goSpan.className = "dag-go";
          goSpan.dataset.focusId = `step:${t.id}:go`;
          goSpan.textContent = t.dispatch
            ? isLivePendingDispatch
              ? uiText("Sending\u2026", "\u53d1\u9001\u4e2d\u2026")
              : {
                  pending: uiText("Check delivery", "\u6838\u5bf9\u6295\u9012"),
                  unknown: uiText("Check delivery", "\u6838\u5bf9\u6295\u9012"),
                  prefill: uiText("Press Enter", "\u8bf7\u6309\u56de\u8f66"),
                  "clipboard-fallback": uiText("Paste & send", "\u7c98\u8d34\u5e76\u53d1\u9001"),
                  terminal: uiText("Check terminal", "\u6838\u5bf9\u7ec8\u7aef"),
                }[t.dispatch.phase] || uiText("Check delivery", "\u6838\u5bf9\u6295\u9012")
            : `${uiText("Send", "\u6d3e\u53d1")} \u2192 ${HARNESS_SHORT[tHarness] || tHarness}`;
          if (t.dispatch) {
            goSpan.disabled = isLivePendingDispatch;
            goSpan.title = isLivePendingDispatch
              ? "Side Chat delivery is currently in flight."
              : "Check the native chat, then click to confirm delivery or retry.";
          }
          goSpan.addEventListener("click", (e) => {
            e.stopPropagation();
            if (isLivePendingDispatch) return;
            vscode.postMessage({
              type: "dispatchDagTask",
              ...scope,
              taskId: t.id,
              expectedTaskVersion: t.cardVersion,
            });
          });

          stSpan.addEventListener("click", (e) => {
            e.stopPropagation();
            if (t.dispatch) {
              if (projPath && !isLivePendingDispatch) goSpan.click();
              return;
            }
            vscode.postMessage({
              type: "cycleDagTaskStatus",
              ...scope,
              taskId: t.id,
              currentStatus: t.status,
              expectedTaskVersion: t.cardVersion,
            });
          });

          if (!isEditingThis && projPath && !active && !blocked(t)) {
            if (t.dispatch) {
              actRow.appendChild(goSpan);
              if (!isLivePendingDispatch) {
                const sentConfirmBtn = appendElement(actRow, "button", "ssc-act-btn", uiText("Mark sent", "\u786e\u8ba4\u5df2\u53d1"));
                sentConfirmBtn.type = "button";
                sentConfirmBtn.dataset.focusId = `step:${t.id}:sent`;
                sentConfirmBtn.addEventListener("click", (e) => {
                  e.stopPropagation();
                  vscode.postMessage({
                    type: "resolveTaskDispatch",
                    ...scope,
                    taskId: t.id,
                    expectedTaskVersion: t.cardVersion,
                    outcome: "sent",
                  });
                });
                const retryAllowBtn = appendElement(actRow, "button", "ssc-act-btn", uiText("Allow retry", "\u5141\u8bb8\u91cd\u8bd5"));
                retryAllowBtn.type = "button";
                retryAllowBtn.dataset.focusId = `step:${t.id}:retry`;
                retryAllowBtn.addEventListener("click", (e) => {
                  e.stopPropagation();
                  vscode.postMessage({
                    type: "resolveTaskDispatch",
                    ...scope,
                    taskId: t.id,
                    expectedTaskVersion: t.cardVersion,
                    outcome: "not_sent",
                  });
                });
              }
            } else {
              if (t.checkpointRequired && stLower === "proposed") {
                const approveBtn = appendElement(actRow, "button", "ssc-act-btn primary", uiText("Approve", "\u6279\u51c6"));
                approveBtn.type = "button";
                approveBtn.dataset.focusId = `step:${t.id}:approve`;
                approveBtn.addEventListener("click", (e) => {
                  e.stopPropagation();
                  vscode.postMessage({
                    type: "setDagTaskStatus",
                    ...scope,
                    taskId: t.id,
                    currentStatus: t.status,
                    nextStatus: "approved",
                    expectedTaskVersion: t.cardVersion,
                  });
                });
              }
              if (
                t.permission !== "workspace-write" &&
                (stLower === "approved" || (stLower === "proposed" && !t.checkpointRequired))
              ) {
                actRow.appendChild(goSpan);
              }
              if (stLower === "in_progress" || stLower === "review_gate") {
                const doneBtn = appendElement(actRow, "button", "ssc-act-btn", uiText("Mark done", "\u6807\u8bb0\u5b8c\u6210"));
                doneBtn.type = "button";
                doneBtn.dataset.focusId = `step:${t.id}:done`;
                doneBtn.addEventListener("click", (e) => {
                  e.stopPropagation();
                  vscode.postMessage({
                    type: "setDagTaskStatus",
                    ...scope,
                    taskId: t.id,
                    currentStatus: t.status,
                    nextStatus: "done",
                    expectedTaskVersion: t.cardVersion,
                  });
                });
              }
            }
          }

          if (deferredDetailBtn) {
            actRow.appendChild(deferredDetailBtn);
          }

          if (!isEditingThis && canEditNode) {
            const editBtn = appendElement(actRow, "button", "ssc-act-btn ghost wf-edit-btn", uiText("Edit", "\u7f16\u8f91"));
            editBtn.type = "button";
            editBtn.dataset.focusId = `step:${t.id}:edit`;
            editBtn.title = "Temporarily reassign assistant or edit this step";
            editBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              openInlineTaskEditor(t, state.board || board);
              renderStudioDagStrip(state.board || board, { force: true });
              findSquadFocusTarget(studioDagStrip, `wf-input:${t.id}`)?.focus({ preventScroll: true });
            });
          }

          if (actRow.childNodes.length <= 1 && actSpacer.parentElement === actRow) {
            actRow.remove();
          }
          if (deferredDetailPanel) {
            pill.appendChild(deferredDetailPanel);
          }
        }
      });

      if (wfEditUi.openKey === "__new__" && projPath) {
        if (orderedStages.length > 0) {
          const arrowWrap = appendElement(flowTrack, "div", "wf-flow-connector");
          arrowWrap.setAttribute("aria-hidden", "true");
          arrowWrap.innerHTML =
            '<svg viewBox="0 0 24 14" fill="none"><path d="M1 7h19M15.5 2.5L20.5 7l-5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        }
        const addCol = appendElement(flowTrack, "div", "wf-stage-col");
        const addCard = appendElement(
          addCol,
          "article",
          `squad-step-card wf-node-card is-editing harness-${safeHarnessToken(wfEditUi.assignee || "claude")}`
        );
        const topRow = appendElement(addCard, "div", "ssc-top");
        const idLeft = appendElement(topRow, "div", "ssc-id-left");
        appendElement(idLeft, "span", "ssc-step-num", "+");
        appendElement(idLeft, "span", "ssc-harness-lbl", uiText("NEW STEP", "\u65b0\u589e\u6b65\u9aa4"));
        renderNodeInlineEditor(addCard, null, {
          board,
          scope,
          topoAll: topoOrderAll,
          stepNumberById,
          doneSet: done,
          active,
        });
      }
    }

    if (room || deliverables.length > 0) {
      const delivBar = appendElement(deckCard, "div", "squad-deliverables-bar");
      if (room && room.url) {
        const roomBtn = appendElement(delivBar, "button", "sds-chip live", `Live Room \u00b7 ${room.roomId}`);
        roomBtn.type = "button";
        roomBtn.title = `Open active Live Room (${room.url})`;
        roomBtn.addEventListener("click", () => vscode.postMessage({ type: "openExternal", url: room.url }));
      }
      for (const art of deliverables) {
        const badge = art.kind === "deck" ? "Slides" : art.kind === "canvas" ? "Prototype" : "Spec";
        const shortTitle = `${String(art.title || "").slice(0, 24)}${String(art.title || "").length > 24 ? "\u2026" : ""}`;
        const chip = appendElement(delivBar, "button", "sds-chip", `${badge} \u00b7 ${shortTitle}`);
        chip.type = "button";
        chip.title = `Open ${art.title} directly in Browser / Reader Mode`;
        chip.addEventListener("click", () => vscode.postMessage({ type: "openFile", filePath: art.openPath }));
      }
    }

    for (const openPanel of liveDeck.querySelectorAll(".ssc-detail-panel[data-detail-key]")) {
      const savedScroll = expandedDetailScrollTop.get(openPanel.dataset.detailKey);
      if (savedScroll > 0) openPanel.scrollTop = savedScroll;
    }

    if (prevFocusId) {
      const restored = findSquadFocusTarget(liveDeck, prevFocusId);
      if (restored && !restored.disabled) {
        restored.focus({ preventScroll: true });
      }
    }

    for (const openPanel of liveDeck.querySelectorAll(".ssc-detail-panel[data-detail-key]")) {
      const savedScroll = expandedDetailScrollTop.get(openPanel.dataset.detailKey);
      if (savedScroll > 0 && openPanel.scrollTop !== savedScroll) openPanel.scrollTop = savedScroll;
    }
  }

  // 串联渲染中央 Nexus 任务看板的全部区块（面包屑、待确认条、联动条、DAG、并行流、舞台卡、速回卡、Git 改动与模型用量）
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
    renderContinuityGovernanceSection(board);
    renderGitRadarPanel(board);
    renderComputePulse(board.computePulse);
    if (overviewPopover && !overviewPopover.hidden) {
      renderNexusOverviewPopover(board);
    }
  }

  function closeNexusOverviewPopover(returnFocus = false) {
    if (!overviewPopover || overviewPopover.hidden) return;
    overviewPopover.hidden = true;
    overviewBtn?.setAttribute("aria-expanded", "false");
    if (returnFocus) overviewBtn?.focus({ preventScroll: true });
  }

  function renderNexusOverviewPopover(board) {
    if (!overviewPopover) return;
    overviewPopover.replaceChildren();
    const b = board || state.board || {};
    const projPath = b.effectiveProjectPath || "";
    const projName = b.effectiveProjectName || b.focusedProject?.name || "Workspace";
    const projId = b.focusedProject?.id || "";
    const git = b.gitRadar || {};
    const files = Array.isArray(git.files) ? git.files : [];
    let totalAdd = 0;
    let totalDel = 0;
    for (const f of files) {
      totalAdd += Number(f.added) || 0;
      totalDel += Number(f.deleted) || 0;
    }
    const tasks = Array.isArray(b.taskBoard?.tasks) ? b.taskBoard.tasks : [];
    const doneTasks = tasks.filter((t) => t.status === "done" || t.status === "approved").length;

    const hdr = document.createElement("div");
    hdr.className = "nx-ov-hdr";
    const hdrLbl = document.createElement("span");
    hdrLbl.textContent = uiText("Overview", "\u6982\u89c8");
    const hdrProj = document.createElement("span");
    hdrProj.textContent = projName;
    hdr.append(hdrLbl, hdrProj);
    overviewPopover.appendChild(hdr);

    const addAction = (iconHtml, labelText, rightNode, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nx-ov-item";
      const left = document.createElement("span");
      left.className = "nx-ov-item-left";
      left.innerHTML = iconHtml;
      const lbl = document.createElement("span");
      lbl.textContent = labelText;
      left.appendChild(lbl);
      btn.appendChild(left);
      if (rightNode) btn.appendChild(rightNode);
      btn.addEventListener("click", () => {
        closeNexusOverviewPopover(false);
        onClick();
      });
      overviewPopover.appendChild(btn);
    };

    const diffStat = document.createElement("span");
    if (totalAdd > 0 || totalDel > 0) {
      diffStat.innerHTML = `<span class="nx-ov-stat-add">+${totalAdd}</span> <span class="nx-ov-stat-del">-${totalDel}</span>`;
    }
    addAction(
      `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><rect x="2.5" y="2" width="11" height="12" rx="2"/><path d="M6 6h4M8 4v4M6 11h4"/></svg>`,
      uiText("Review", "\u53d8\u66f4\u5ba1\u9605"),
      diffStat,
      () => {
        if (files[0]?.path) {
          vscode.postMessage({
            type: "openFileDiff",
            filePath: files[0].path,
            repoRoot: git.repoRoot || projPath,
            gitStatus: files[0].status || "M",
          });
        } else {
          document.getElementById("gitRadarPanel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
    );
    addAction(ICONS.doc, uiText("Files", "\u9879\u76ee\u6587\u4ef6"), null, () => {
      vscode.postMessage({ type: "revealExplorer" });
    });
    addAction(ICONS.terminal, uiText("Terminal", "\u7ec8\u7aef"), null, () => {
      if (projPath) {
        vscode.postMessage({
          type: "openProjectTerminal",
          projectId: projId,
          projectPath: projPath,
          projectName: projName,
        });
      }
    });
    addAction(ICONS.browser, uiText("Papers with Code", "\u8bba\u6587\u5bfc\u8bfb \u00b7 Papers with Code"), null, () => {
      vscode.postMessage({ type: "openPapersWithCode", query: "" });
    });

    if (tasks.length > 0) {
      const sep1 = document.createElement("div");
      sep1.className = "nx-ov-sep";
      overviewPopover.appendChild(sep1);
      const wfHdr = document.createElement("button");
      wfHdr.type = "button";
      wfHdr.className = "nx-ov-sec-hdr";
      wfHdr.innerHTML = `<span>${uiText("Workflow & Tasks", "\u5de5\u4f5c\u6d41\u4e0e\u4efb\u52a1")}</span><span>${doneTasks}/${tasks.length} ${overviewSectionsOpen.workflow ? "\u2304" : "\u203a"}</span>`;
      wfHdr.addEventListener("click", (ev) => {
        ev.stopPropagation();
        overviewSectionsOpen.workflow = !overviewSectionsOpen.workflow;
        renderNexusOverviewPopover(b);
      });
      overviewPopover.appendChild(wfHdr);
      if (overviewSectionsOpen.workflow) {
        const list = document.createElement("div");
        list.className = "nx-ov-sublist";
        for (const t of tasks.slice(0, 6)) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "nx-ov-subrow";
          const mark = document.createElement("span");
          mark.textContent = t.status === "done" || t.status === "approved" ? "\u2713" : t.status === "in_progress" ? "\u25cf" : "\u25cb";
          const nm = document.createElement("span");
          nm.className = "nx-ov-subname";
          nm.textContent = t.title || t.id;
          row.append(mark, nm);
          row.addEventListener("click", () => {
            closeNexusOverviewPopover(false);
            document.getElementById("studioDagStrip")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          });
          list.appendChild(row);
        }
        overviewPopover.appendChild(list);
      }
    }

    if (files.length > 0) {
      const sep2 = document.createElement("div");
      sep2.className = "nx-ov-sep";
      overviewPopover.appendChild(sep2);
      const mfHdr = document.createElement("button");
      mfHdr.type = "button";
      mfHdr.className = "nx-ov-sec-hdr";
      mfHdr.innerHTML = `<span>${uiText("Modified Files", "\u53d8\u66f4\u6587\u4ef6")}</span><span>${files.length} ${overviewSectionsOpen.files ? "\u2304" : "\u203a"}</span>`;
      mfHdr.addEventListener("click", (ev) => {
        ev.stopPropagation();
        overviewSectionsOpen.files = !overviewSectionsOpen.files;
        renderNexusOverviewPopover(b);
      });
      overviewPopover.appendChild(mfHdr);
      if (overviewSectionsOpen.files) {
        const list = document.createElement("div");
        list.className = "nx-ov-sublist";
        for (const f of files.slice(0, 5)) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "nx-ov-subrow";
          const base = (f.path || "").split(/[\\/]/).pop() || f.name || "file";
          const ext = (base.includes(".") ? base.split(".").pop() : "FILE").slice(0, 4);
          const tag = document.createElement("span");
          tag.className = "nx-ov-ext-tag";
          tag.textContent = ext;
          const nm = document.createElement("span");
          nm.className = "nx-ov-subname";
          nm.textContent = base;
          const dir = document.createElement("span");
          dir.className = "nx-ov-subdir";
          dir.textContent = f.relDir && f.relDir !== "." ? f.relDir : "";
          row.append(tag, nm, dir);
          row.addEventListener("click", () => {
            closeNexusOverviewPopover(false);
            vscode.postMessage({
              type: "openFileDiff",
              filePath: f.path,
              repoRoot: git.repoRoot || projPath,
              gitStatus: f.status || "M",
            });
          });
          list.appendChild(row);
        }
        overviewPopover.appendChild(list);
      }
    }

    const gov = b.continuityGovernance || {};
    const skillsAndDocs = [...(gov.instructionFiles || []), ...(gov.skills || [])];
    const sep3 = document.createElement("div");
    sep3.className = "nx-ov-sep";
    overviewPopover.appendChild(sep3);
    const skHdr = document.createElement("button");
    skHdr.type = "button";
    skHdr.className = "nx-ov-sec-hdr";
    skHdr.innerHTML = `<span>${uiText("Skills & Memory", "\u6280\u80fd\u4e0e\u5171\u4eab\u8bb0\u5fc6")}</span><span>${skillsAndDocs.length || 1} ${overviewSectionsOpen.skills ? "\u2304" : "\u203a"}</span>`;
    skHdr.addEventListener("click", (ev) => {
      ev.stopPropagation();
      overviewSectionsOpen.skills = !overviewSectionsOpen.skills;
      renderNexusOverviewPopover(b);
    });
    overviewPopover.appendChild(skHdr);
    if (overviewSectionsOpen.skills) {
      const list = document.createElement("div");
      list.className = "nx-ov-sublist";
      const memRow = document.createElement("button");
      memRow.type = "button";
      memRow.className = "nx-ov-subrow";
      memRow.innerHTML = `<span class="nx-ov-ext-tag">MD</span><span class="nx-ov-subname">SHARED_MEMORY.md</span>`;
      memRow.addEventListener("click", () => {
        closeNexusOverviewPopover(false);
        vscode.postMessage({
          type: "openProjectMemory",
          projectId: projId,
          projectPath: projPath,
          projectName: projName,
        });
      });
      list.appendChild(memRow);
      for (const item of skillsAndDocs.slice(0, 4)) {
        if (!item?.path) continue;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "nx-ov-subrow";
        const tag = document.createElement("span");
        tag.className = "nx-ov-ext-tag";
        tag.textContent = "SK";
        const nm = document.createElement("span");
        nm.className = "nx-ov-subname";
        nm.textContent = item.name || item.path.split(/[\\/]/).pop();
        row.append(tag, nm);
        row.addEventListener("click", () => {
          closeNexusOverviewPopover(false);
          vscode.postMessage({ type: "openFile", filePath: item.path });
        });
        list.appendChild(row);
      }
      overviewPopover.appendChild(list);
    }
  }

  overviewBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!overviewPopover) return;
    if (overviewPopover.hidden) {
      renderNexusOverviewPopover(state.board);
      overviewPopover.hidden = false;
      overviewBtn.setAttribute("aria-expanded", "true");
    } else {
      closeNexusOverviewPopover(false);
    }
  });
  document.addEventListener("click", (ev) => {
    if (overviewPopover && !overviewPopover.hidden && !overviewPopover.contains(ev.target) && ev.target !== overviewBtn) {
      closeNexusOverviewPopover(false);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && overviewPopover && !overviewPopover.hidden) {
      ev.preventDefault();
      ev.stopPropagation();
      closeNexusOverviewPopover(true);
    }
  });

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

  // 更新简报文章卡片上「Deep Read」按钮的状态文字与图标
  function setAiBtnLabel(btnEl, text) {
    if (!btnEl) return;
    btnEl.innerHTML = ICONS.sparkle + "<span></span>";
    btnEl.querySelector("span").textContent = text;
  }

  // 渲染简报刊头顶部的当日英文日期刊号行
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

  // 将文章发布时间格式化为友好的时间标签（`15m ago` / `Yesterday` / `Dec 9`）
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

  // 从信源名称提取两个首字母缩写（用于无配图文章的精致排版占位铭牌）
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

  // 为没有封面图或图片加载失败的文章生成带信源缩写的极简杂志风占位图板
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

  // 将文章配图挂载到容器内（支持懒加载；在无外网权限的宿主沙盒帧内自动经受信任工作线程安全代理为栅格 data URL）
  function mountImage(container, item, eager = false) {
    container.innerHTML = "";
    const mountSeq = (container.__mhhImgSeq = (container.__mhhImgSeq || 0) + 1);
    let source;
    try { source = new URL(item.image); } catch { /* 缺图或相对链接使用本地占位图。 */ }
    if (source?.protocol !== "https:" || source.username || source.password) {
      container.appendChild(createFallbackPlate(item));
      return;
    }
    if (typeof window.__MHH_RESOLVE_EXTERNAL_IMAGE__ === "function") {
      container.appendChild(createFallbackPlate(item));
      Promise.resolve(window.__MHH_RESOLVE_EXTERNAL_IMAGE__(source.href))
        .then((dataUrl) => {
          if (container.__mhhImgSeq !== mountSeq) return;
          if (typeof dataUrl !== "string" || !/^data:image\/(jpeg|png|webp|gif|avif);base64,/i.test(dataUrl)) return;
          const img = document.createElement("img");
          img.src = dataUrl;
          img.alt = item.title;
          img.addEventListener("error", () => {
            if (container.__mhhImgSeq !== mountSeq) return;
            container.innerHTML = "";
            container.appendChild(createFallbackPlate(item));
          });
          container.innerHTML = "";
          container.appendChild(img);
        })
        .catch(() => {});
      return;
    }
    const img = document.createElement("img");
    img.src = source.href;
    img.alt = item.title;
    img.loading = eager ? "eager" : "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      container.innerHTML = "";
      container.appendChild(createFallbackPlate(item));
    });
    container.appendChild(img);
  }

  // 请求扩展宿主在系统默认浏览器中打开外部原文链接
  function openExternal(url) {
    if (!url) return;
    vscode.postMessage({ type: "openExternal", url });
  }

  // 将选中的文章或论文一键发往当前右侧活跃模型的固定「AI 情报精读」持久会话进行深度解读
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

  // 构建文章底部的元信息与操作栏（作者、发布时间、热度趋势标签、arXiv 直达与 AI 精读按钮）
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

  // 构建简报顶部的头版头条双栏大图报道卡片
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

  // 构建简报二屏的精选重点推荐图文卡片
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

  // 构建简报分栏信息流中的紧凑单条文章/论文条目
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

  // 构建简报各个专题分栏（如 Labs / Research / Voices）的标题分隔头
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

  // 根据当前选中的栏目或趋势标签，完整排版渲染每日全球 AI 情报简报视图
  function renderBriefing() {
    renderEditionDate();

    for (const tab of sectionNav.querySelectorAll(".nav-tab")) {
      tab.classList.toggle("active", tab.dataset.cat === state.activeCategory);
    }

    const ed = state.edition;
    if (!ed || !Array.isArray(ed.items) || ed.items.length === 0) {
      freshnessText.textContent = state.loading ? "Syncing sources…" : "No stories available";
      colophonMeta.textContent = "";
      editorialBody.innerHTML = state.loading
        ? '<div class="loading-state"><div class="loading-title">Fetching the selected feeds…</div></div>'
        : '<div class="loading-state"><div class="loading-title">Unable to reach global AI feeds</div><div class="loading-sub">Check your network connection and click Refresh to retry</div></div>';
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

    const prevY = window.scrollY > 0 ? window.scrollY : Math.max(0, Number(scrollByMode.briefing) || 0);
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
    if (tab.dataset.cat !== state.activeCategory) {
      scrollByMode.briefing = 0;
    }
    state.activeCategory = tab.dataset.cat;
    renderBriefing();
    window.scrollTo({ top: 0, behavior: "smooth" });
    saveWelcomeUiState();
  });

  // 监听窗口与 Nexus 画布内部滚动事件，同步记录当前模式位置并节流持久化（隐藏帧或 Briefing 尚未渲染文章时不误覆写已保存的阅读位置）
  const scheduleSaveWelcomeScroll = () => {
    if (document.documentElement && document.documentElement.clientHeight <= 0) return;
    if (state.mode === "briefing" && (!Array.isArray(state.edition?.items) || state.edition.items.length === 0)) {
      return;
    }
    scrollByMode[state.mode] = getActiveWelcomeScrollTop();
    if (welcomeScrollTimer) clearTimeout(welcomeScrollTimer);
    welcomeScrollTimer = setTimeout(() => {
      welcomeScrollTimer = null;
      saveWelcomeUiState();
    }, 150);
  };
  window.addEventListener("scroll", scheduleSaveWelcomeScroll);
  const missionCanvasEl = document.querySelector(".mission-canvas");
  if (missionCanvasEl) {
    missionCanvasEl.addEventListener("scroll", scheduleSaveWelcomeScroll, { passive: true });
  }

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

  // 处理宿主下发的看板、工作流编辑回执、模式切换与资讯简报消息（VS Code 同源 postMessage 与 Orca 沙盒桥接共用）
  function handleHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "nexusState" && msg.board) {
      if (state.mode === "nexus" && activeNexusDrag) {
        queuedBoardDuringDrag = msg.board;
        pendingDeferredRender = true;
        return;
      }
      queuedBoardDuringDrag = null;
      pendingDeferredRender = false;
      state.board = msg.board;
      if (state.mode === "nexus") {
        renderBentoDeck();
        if (pendingRestoredScrollY > 0) {
          const canvas = document.querySelector(".mission-canvas");
          if (canvas) canvas.scrollTop = pendingRestoredScrollY;
          else window.scrollTo(0, pendingRestoredScrollY);
          pendingRestoredScrollY = 0;
        }
      }
    } else if (msg.type === "workflowEditResult") {
      // 按动作编号与项目键核对单步编辑回执：若提交后用户又继续打字，绝不关闭或清空新草稿
      const actionId = String(msg.clientActionId || "");
      const tracked = actionId ? wfEditUi.pendingActions.get(actionId) : null;
      if (actionId) wfEditUi.pendingActions.delete(actionId);
      if (actionId && !tracked) return;
      const isCurrent = tracked ? tracked.projectKey === wfEditUi.projectKey : true;
      const target = isCurrent ? wfEditUi : wfEditDraftsByProject.get(tracked.projectKey);
      if (!target) return;
      const editedSinceSubmit =
        (tracked && tracked.editSeq !== undefined && target.editSeq !== tracked.editSeq) ||
        (isCurrent && wfEditUi.isComposing);
      if (msg.ok) {
        if (editedSinceSubmit) {
          if (msg.cardVersion && target.openKey === (tracked?.openKey || msg.taskId)) {
            target.expectedTaskVersion = msg.cardVersion;
          }
          target.error = "";
        } else {
          target.openKey = "";
          target.error = "";
        }
      } else {
        target.error = String(msg.error || "Unable to update workflow step.");
      }
      if (isCurrent && state.mode === "nexus" && state.board) {
        lastSquadLiveSig = "";
        renderStudioDagStrip(state.board, { force: true });
      }
    } else if (msg.type === "switchMode" && msg.mode) {
      setMode(msg.mode === "briefing" ? "briefing" : "nexus");
    } else if (msg.type === "briefingState") {
      state.edition = msg.edition || null;
      state.loading = Boolean(msg.loading);
      refreshBtn.classList.toggle("spinning", state.loading);
      if (state.mode === "briefing") {
        renderBriefing();
        const hasRenderedItems = Array.isArray(state.edition?.items) && state.edition.items.length > 0;
        const restoreY = pendingRestoredScrollY > 0 ? pendingRestoredScrollY : scrollByMode.briefing;
        if (restoreY > 0 && hasRenderedItems) {
          window.scrollTo(0, restoreY);
          scrollByMode.briefing = restoreY;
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
          const resultLabel = msg.ok ? `Sent · ${msg.harnessName || "AI"}` : "Failed";
          setAiBtnLabel(b, msg.copied ? "Prompt copied" : resultLabel);
          setTimeout(() => {
            if (b.isConnected && !state.pendingReads.has(b.dataset.itemId)) {
              setAiBtnLabel(b, "Deep Read");
            }
          }, 3000);
        }
      }
    }
  }

  window.addEventListener("message", (event) => {
    // VS Code 包装页通过同源 postMessage 转发；API 引导会重写 window.parent，不能用它比对宿主。
    if (event.origin !== window.origin || event.origin === "null" || !event.origin || !event.source) return;
    handleHostMessage(event.data);
  });

  if (typeof vscode.onHostMessage === "function") {
    vscode.onHostMessage(handleHostMessage);
  }

  window.__MHH_SET_UI_LANG__ = function (nextLang) {
    const norm = String(nextLang || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    if (document.documentElement.dataset.mhhLang !== norm) {
      document.documentElement.dataset.mhhLang = norm;
    }
    lastSquadLiveSig = "";
    if (state.mode === "nexus" && state.board) {
      renderBentoDeck();
    }
  };

  if (state.mode === "briefing") {
    setMode("briefing");
  }
  renderEditionDate();
  vscode.postMessage({ type: "ready" });
})();
