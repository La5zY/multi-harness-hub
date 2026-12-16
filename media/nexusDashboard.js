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
  const openWorkflow = document.getElementById("openWorkflowBtn");
  const openMemory = document.getElementById("openFocusedMemoryBtn");
  const openTerminal = document.getElementById("openFocusedTerminalBtn");
  openTerminal.innerHTML = ICONS.terminal;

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
  const squadUi = {
    projectKey: "",
    workbenchOpen: false,
    drawer: "",
    summonGoal: "",
    summonPresetSelection: "",
    summonLockedPresetId: "",
    summonLockedPresetName: "",
    summonLockedPresetDigest: "",
    summonLockedRoles: null,
    summonBaseRevision: null,
    summonBaseBoardVersion: "",
    draftRoles: null,
    draftPresetSource: "",
    draftPresetId: "",
    draftPresetName: "",
    draftPresetDigest: "",
    draftProtocolNote: "",
    draftBaseRevision: null,
    draftEditSeq: 0,
    isComposingInput: false,
    pendingDeferredDrawer: null,
    reviewLoopEnabled: null,
    reviewLoopMaxRounds: 3,
    actionError: "",
    pendingActions: new Map(),
    actionSeq: 0,
    templateSaveOpen: false,
    templateSaveName: "",
    templateEditSeq: 0,
    drawerSig: "",
  };
  const squadDraftsByProject = new Map();

  // 导出当前项目的编队草稿状态快照，用于在多项目来回切换时完整保留未保存草稿与原始契约基线
  function snapshotSquadProjectDraft() {
    return {
      workbenchOpen: squadUi.workbenchOpen,
      drawer: squadUi.drawer,
      summonGoal: squadUi.summonGoal,
      summonPresetSelection: squadUi.summonPresetSelection,
      summonLockedPresetId: squadUi.summonLockedPresetId,
      summonLockedPresetName: squadUi.summonLockedPresetName,
      summonLockedPresetDigest: squadUi.summonLockedPresetDigest,
      summonLockedRoles: Array.isArray(squadUi.summonLockedRoles)
        ? squadUi.summonLockedRoles.map((r) => ({ ...r, dependsOn: [...(r.dependsOn || [])] }))
        : null,
      summonBaseRevision: squadUi.summonBaseRevision,
      summonBaseBoardVersion: squadUi.summonBaseBoardVersion,
      draftRoles: Array.isArray(squadUi.draftRoles)
        ? squadUi.draftRoles.map((r) => ({ ...r, dependsOn: [...(r.dependsOn || [])] }))
        : null,
      draftPresetSource: squadUi.draftPresetSource,
      draftPresetId: squadUi.draftPresetId,
      draftPresetName: squadUi.draftPresetName,
      draftPresetDigest: squadUi.draftPresetDigest,
      draftProtocolNote: squadUi.draftProtocolNote,
      draftBaseRevision: squadUi.draftBaseRevision,
      draftEditSeq: squadUi.draftEditSeq,
      reviewLoopEnabled: squadUi.reviewLoopEnabled,
      reviewLoopMaxRounds: squadUi.reviewLoopMaxRounds,
      actionError: squadUi.actionError,
      templateSaveOpen: squadUi.templateSaveOpen,
      templateSaveName: squadUi.templateSaveName,
      templateEditSeq: squadUi.templateEditSeq,
    };
  }

  // 恢复或重置指定项目键的编队草稿状态（不清空跨项目在途 pendingActions 映射，确保晚到回执按 projectKey + clientActionId 精确过滤）
  function applySquadProjectDraft(saved) {
    if (saved) {
      squadUi.workbenchOpen = Boolean(saved.workbenchOpen);
      squadUi.drawer = saved.drawer || "";
      squadUi.summonGoal = saved.summonGoal || "";
      squadUi.summonPresetSelection = saved.summonPresetSelection || "";
      squadUi.summonLockedPresetId = saved.summonLockedPresetId || "";
      squadUi.summonLockedPresetName = saved.summonLockedPresetName || "";
      squadUi.summonLockedPresetDigest = saved.summonLockedPresetDigest || "";
      squadUi.summonLockedRoles = Array.isArray(saved.summonLockedRoles)
        ? saved.summonLockedRoles.map((r) => ({ ...r, dependsOn: [...(r.dependsOn || [])] }))
        : null;
      squadUi.summonBaseRevision = saved.summonBaseRevision;
      squadUi.summonBaseBoardVersion = saved.summonBaseBoardVersion || "";
      squadUi.draftRoles = Array.isArray(saved.draftRoles)
        ? saved.draftRoles.map((r) => ({ ...r, dependsOn: [...(r.dependsOn || [])] }))
        : null;
      squadUi.draftPresetSource = saved.draftPresetSource || "";
      squadUi.draftPresetId = saved.draftPresetId || "";
      squadUi.draftPresetName = saved.draftPresetName || "";
      squadUi.draftPresetDigest = saved.draftPresetDigest || "";
      squadUi.draftProtocolNote = saved.draftProtocolNote || "";
      squadUi.draftBaseRevision = saved.draftBaseRevision;
      squadUi.draftEditSeq = Number(saved.draftEditSeq) || 0;
      squadUi.reviewLoopEnabled = saved.reviewLoopEnabled;
      squadUi.reviewLoopMaxRounds = Number(saved.reviewLoopMaxRounds) || 3;
      squadUi.actionError = saved.actionError || "";
      squadUi.templateSaveOpen = Boolean(saved.templateSaveOpen);
      squadUi.templateSaveName = saved.templateSaveName || "";
      squadUi.templateEditSeq = Number(saved.templateEditSeq) || 0;
    } else {
      squadUi.workbenchOpen = false;
      squadUi.drawer = "";
      squadUi.summonGoal = "";
      squadUi.summonPresetSelection = "";
      squadUi.summonLockedPresetId = "";
      squadUi.summonLockedPresetName = "";
      squadUi.summonLockedPresetDigest = "";
      squadUi.summonLockedRoles = null;
      squadUi.summonBaseRevision = null;
      squadUi.summonBaseBoardVersion = "";
      squadUi.draftRoles = null;
      squadUi.draftPresetSource = "";
      squadUi.draftPresetId = "";
      squadUi.draftPresetName = "";
      squadUi.draftPresetDigest = "";
      squadUi.draftProtocolNote = "";
      squadUi.draftBaseRevision = null;
      squadUi.draftEditSeq = 0;
      squadUi.reviewLoopEnabled = null;
      squadUi.reviewLoopMaxRounds = 3;
      squadUi.actionError = "";
      squadUi.templateSaveOpen = false;
      squadUi.templateSaveName = "";
      squadUi.templateEditSeq = 0;
    }
    squadUi.isComposingInput = false;
    squadUi.pendingDeferredDrawer = null;
    squadUi.drawerSig = "";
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

  // 组装顶栏多模型待命编队与协同工作流胶囊按钮的视觉状态与悬停角色说明
  function renderTopbarSquadButton(board, folder, name) {
    if (!openWorkflow) return;
    openWorkflow.hidden = !folder;
    if (!folder) {
      openWorkflow.textContent = "";
      openWorkflow.dataset.tip = "";
      openWorkflow.classList.remove("has-squad");
      return;
    }
    const charter = board.collaborationCharter || null;
    const recommended = board.recommendedSquad || null;
    const squad = charter || recommended;
    const tasks = Array.isArray(board.taskBoard?.tasks) ? board.taskBoard.tasks : [];
    const run = board.taskBoard?.workflow || null;
    const activeRun = Boolean(run && !["completed", "stopped"].includes(run.phase));
    const pendingTasks = tasks.filter((t) => t.status !== "done");
    const doneCount = tasks.length - pendingTasks.length;

    openWorkflow.innerHTML = "";
    openWorkflow.setAttribute("aria-expanded", String(Boolean(squadUi.workbenchOpen)));
    const harnesses = Array.isArray(squad?.harnesses) && squad.harnesses.length
      ? squad.harnesses.map(safeHarnessToken)
      : [];

    if (harnesses.length > 0) {
      openWorkflow.classList.add("has-squad");
      const c1 = COLLAB_COLORS[harnesses[0]] || "#3b82f6";
      const c2 = COLLAB_COLORS[harnesses[1] || harnesses[0]] || c1;
      openWorkflow.style.setProperty("--collab-c1", c1);
      openWorkflow.style.setProperty("--collab-c2", c2);
      const dotsWrap = appendElement(openWorkflow, "span", "collab-dots");
      dotsWrap.setAttribute("aria-hidden", "true");
      for (const h of harnesses.slice(0, 3)) {
        appendElement(dotsWrap, "span", `collab-dot ${h}`);
      }
    } else {
      openWorkflow.classList.remove("has-squad");
    }

    let labelText = "Squad";
    if (activeRun) {
      labelText = `Squad \u00b7 ${run.phase}`;
    } else if (tasks.length > 0 && pendingTasks.length > 0) {
      labelText = `Squad \u00b7 ${doneCount}/${tasks.length}`;
    }
    appendElement(openWorkflow, "span", "collab-label", labelText);

    if (activeRun || (charter && charter.pendingCount > 0)) {
      const pip = appendElement(
        openWorkflow,
        "span",
        activeRun && run.phase === "running" ? "collab-sync-pip running" : "collab-sync-pip"
      );
      pip.setAttribute("aria-hidden", "true");
    }

    const roleLines = (squad?.roles || []).map((r) => {
      const hName = HARNESS_NAMES[r.harness] || r.harness;
      const bound = r.sessionTitle ? ` [${r.sessionTitle}]` : r.sessionId ? ` [${r.sessionId.slice(0, 8)}]` : "";
      const syncHint = charter && r.sessionId && r.notified === false ? " (role sync pending)" : "";
      return `${r.title}: ${hName}${bound}${syncHint}`;
    });
    const headerLine = charter
      ? `Active Squad (${charter.presetName}) in ${name}`
      : recommended
        ? `On-Call Squad Standing By (${recommended.presetName}) for ${name}`
        : `Multi-Agent Squad & Workflow for ${name}`;
    const statusLine = activeRun
      ? `Workflow ${run.phase}`
      : charter?.pendingCount
        ? `${charter.pendingCount} bound session(s) awaiting role change notification`
        : "Click to open Squad workbench in main view";
    openWorkflow.dataset.tip = [headerLine, ...roleLines, statusLine].filter(Boolean).join(" \u00b7 ");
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
    if (squadUi.projectKey !== nextProjectKey) {
      if (squadUi.projectKey) {
        squadDraftsByProject.set(squadUi.projectKey, snapshotSquadProjectDraft());
      }
      squadUi.projectKey = nextProjectKey;
      applySquadProjectDraft(squadDraftsByProject.get(nextProjectKey) || null);
    }
    missionTriggerLabel.textContent = name;
    missionTriggerLabel.dataset.tip = folder ? `${name} · ${folder}` : name;
    renderTopbarSquadButton(board, folder, name);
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
  if (openWorkflow) {
    openWorkflow.addEventListener("click", () => {
      if (!renderedProjectScope.projectPath || !state.board) return;
      squadUi.workbenchOpen = !squadUi.workbenchOpen;
      if (squadUi.workbenchOpen && !squadUi.drawer) {
        const hasTasks = Array.isArray(state.board.taskBoard?.tasks) && state.board.taskBoard.tasks.length > 0;
        squadUi.drawer = hasTasks ? "roles" : "summon";
      } else if (!squadUi.workbenchOpen) {
        squadUi.drawer = "";
      }
      squadUi.drawerSig = "";
      renderTopbarSquadButton(
        state.board,
        renderedProjectScope.projectPath,
        state.board.focusedProject?.name || "Workspace"
      );
      renderStudioDagStrip(state.board);
      if (!studioDagStrip.hidden) {
        studioDagStrip.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      }
    });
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
        // 点击活跃任务主卡片时在右侧 Side Chat 打开并聚焦该对话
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
          if (e.target !== e.currentTarget) return;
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
          appendElement(wRow, "span", "sc-glyph " + stateClass, sbRun ? "●" : "✓");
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

  // 渲染当前项目的 Git 未提交改动：分割线直接反映增删行数比例，悬停文件行可一键查看 Diff 或让 AI 审查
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

    const hdr = appendElement(gitRadarPanel, "div", "changes-header");
    appendElement(hdr, "span", "mc-sec-title", "Changes");
    if (radar.branch) appendElement(hdr, "span", "sch-branch", "⎇ " + radar.branch);
    if (radar.hasGit !== false) {
      const totals = appendElement(hdr, "div", "changes-totals");
      if (totalAdd > 0) appendElement(totals, "span", "vp-delta-add", "+" + totalAdd);
      if (totalDel > 0) appendElement(totals, "span", "vp-delta-del", "-" + totalDel);
      appendElement(totals, "span", "sch-muted", dirtyCount || "Clean");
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

        const code = String(f.code || "M");
        appendElement(row, "span", "rr-code code-" + code.replace(/[^A-Z]/gi, "U"), code);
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
        const track = appendElement(meter, "span", "rr-bar-track");
        appendElement(track, "span", "rr-bar-add").style.width = `${Math.max(fAdd > 0 ? 10 : 0, addW)}%`;
        appendElement(track, "span", "rr-bar-del").style.width = `${Math.max(fDel > 0 ? 10 : 0, delW)}%`;
        const actions = appendElement(row, "div", "rr-acts");
        actions.innerHTML = '<button class="rr-btn" data-act="diff" data-tip="Git Diff" data-tip-always="1">Diff</button>' +
          '<button class="rr-btn ai" data-act="review" data-tip="AI Diff Review" data-tip-always="1">' + ICONS.sparkle + '</button>';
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
      const empty = radar.hasGit !== false ? "No uncommitted changes."
        : proj.path ? "Git changes are unavailable for this folder."
        : proj.id ? "This project has no folder." : "Select a project in Agent Sessions.";
      appendElement(cleanBox, "div", "rcs-quiet", empty);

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

  // 在前端根据输入的任务目标关键词实时匹配推荐阵型 ID（与后端 classifyTaskFormation 规则一致）
  function matchFormationInView(goal, presets) {
    const text = String(goal || "").trim().toLowerCase();
    const builtins = (presets || []).filter((p) => p.builtin);
    if (!builtins.length) return "feature-build-ship";
    if (!text) return builtins[0].id;
    let bestId = builtins[0].id;
    let bestScore = 0;
    for (const f of builtins) {
      let score = 0;
      for (const kw of f.keywords || []) {
        if (text.includes(String(kw).toLowerCase())) score += kw.length >= 4 ? 2 : 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = f.id;
      }
    }
    return bestId;
  }

  // 根据模板角色列表、已启用模型与当前项目会话列表，在前端生成默认绑定的可编辑角色副本（与后端 workspace-write 规则一致）
  function seedRolesFromTemplateInView(templateRoles, enabledHarnesses, projectSessions) {
    const valid = ["antigravity", "codex", "claude"];
    const pool = valid.filter((h) => (enabledHarnesses || valid).includes(h));
    const activePool = pool.length ? pool : valid;
    const usedHarnesses = new Set();
    const usedSessions = new Set();
    const byHarness = new Map(valid.map((h) => [h, []]));
    for (const s of projectSessions || []) {
      if (byHarness.has(s.harness)) byHarness.get(s.harness).push(s);
    }
    return (templateRoles || []).map((tmpl, idx) => {
      const requiresWrite = tmpl.permission === "workspace-write";
      let chosenHarness = "";
      if (requiresWrite) {
        chosenHarness = "codex";
      } else {
        const prefs = [
          ...(tmpl.harness ? [tmpl.harness] : []),
          ...(Array.isArray(tmpl.preferredHarnesses) ? tmpl.preferredHarnesses : []),
          ...activePool,
        ].filter((h) => activePool.includes(h));
        chosenHarness = prefs.find((h) => !usedHarnesses.has(h)) || prefs[0] || activePool[idx % activePool.length];
      }
      usedHarnesses.add(chosenHarness);
      const candidates = byHarness.get(chosenHarness) || [];
      const preservedMatch = tmpl.sessionId && tmpl.harness === chosenHarness
        ? candidates.find((c) => c.id === tmpl.sessionId)
        : null;
      const preserveOffPage = Boolean(!preservedMatch && tmpl.sessionId && tmpl.harness === chosenHarness);
      const picked =
        preservedMatch ||
        (preserveOffPage
          ? null
          : candidates.find((c) => !usedSessions.has(`${chosenHarness}:${c.id}`)) ||
            candidates[0] ||
            null);
      if (picked) usedSessions.add(`${chosenHarness}:${picked.id}`);
      else if (preserveOffPage) usedSessions.add(`${chosenHarness}:${tmpl.sessionId}`);
      const id = String(tmpl.id || `role-${idx + 1}`).trim().toLowerCase() || `role-${idx + 1}`;
      return {
        id,
        title: tmpl.title || `Role ${idx + 1}`,
        harness: chosenHarness,
        sessionId: picked ? picked.id : (preserveOffPage ? tmpl.sessionId : ""),
        sessionTitle: picked ? picked.title || "" : (preserveOffPage ? tmpl.sessionTitle || "" : ""),
        permission: requiresWrite ? "workspace-write" : "review",
        checkpointRequired: Boolean(tmpl.checkpointRequired || requiresWrite),
        dependsOn: Array.isArray(tmpl.dependsOn) ? [...tmpl.dependsOn] : idx > 0 ? [String(templateRoles[idx - 1]?.id || `role-${idx}`)] : [],
        responsibilities: tmpl.responsibilities || "",
        boundaries: tmpl.boundaries || "",
      };
    });
  }

  // 解析当前看板携带的单调递增契约版本号（兼容已清空墓碑版本）
  function resolveBoardCharterRevision(board) {
    if (board?.collaborationCharter && Number.isInteger(board.collaborationCharter.revision)) {
      return board.collaborationCharter.revision;
    }
    if (Number.isInteger(board?.charterRevision)) return board.charterRevision;
    return 0;
  }

  // 初始化或重置角色编辑草稿为当前项目已配置契约或推荐待命编队，并锁定起草时的契约基线版本号
  function ensureDraftRolesSeeded(board) {
    if (Array.isArray(squadUi.draftRoles) && squadUi.draftRoles.length > 0) return;
    const charter = board?.collaborationCharter || null;
    const recommended = board?.recommendedSquad || null;
    const source = charter || recommended;
    const enabled = Array.isArray(board?.enabledHarnesses)
      ? board.enabledHarnesses
      : ["antigravity", "codex", "claude"];
    const sessions = Array.isArray(board?.projectSessions) ? board.projectSessions : [];
    squadUi.draftBaseRevision = resolveBoardCharterRevision(board);
    squadUi.actionError = "";
    if (source && Array.isArray(source.roles) && source.roles.length) {
      squadUi.draftPresetSource = charter ? "active" : "recommended";
      squadUi.draftPresetId = source.presetId || "custom";
      squadUi.draftPresetName = source.presetName || "Project Squad";
      squadUi.draftPresetDigest = "";
      squadUi.draftProtocolNote = charter?.protocolNote || "";
      squadUi.draftRoles = source.roles.map((r, idx) => ({
        id: r.id || `role-${idx + 1}`,
        title: r.title || `Role ${idx + 1}`,
        harness: safeHarnessToken(r.harness),
        sessionId: r.sessionId || "",
        sessionTitle: r.sessionTitle || "",
        permission: r.permission === "workspace-write" && r.harness === "codex" ? "workspace-write" : "review",
        checkpointRequired: Boolean(r.checkpointRequired || r.permission === "workspace-write"),
        dependsOn: Array.isArray(r.dependsOn) ? [...r.dependsOn] : [],
        responsibilities: r.responsibilities || "",
        boundaries: r.boundaries || "",
      }));
    } else {
      const presets = Array.isArray(board?.squadPresets) ? board.squadPresets : [];
      const first = presets[0] || {
        id: "feature-build-ship",
        name: "Build -> Review, QA & Release",
        roles: [
          { id: "builder", title: "Lead Architect & Builder", preferredHarnesses: ["antigravity", "claude", "codex"] },
          { id: "reviewer", title: "Reviewer, QA & Release Gatekeeper", preferredHarnesses: ["codex", "claude", "antigravity"], dependsOn: ["builder"] },
        ],
      };
      squadUi.draftPresetSource = presets[0] ? "preset" : "custom";
      squadUi.draftPresetId = first.id;
      squadUi.draftPresetName = first.name;
      squadUi.draftPresetDigest = first.presetDigest || "";
      squadUi.draftProtocolNote = "";
      squadUi.draftRoles = seedRolesFromTemplateInView(first.roles, enabled, sessions);
    }
  }

  // 在主界面内联渲染任务召唤工作台或项目专属编队/会话绑定配置面板（原地局部更新冲突条与模板栏，输入法组合或连续输入期间永不卸载活跃输入框）
  function renderSquadInlineDrawer(drawerHost, board, scope, opts = {}) {
    if (!squadUi.drawer || !scope.projectPath) {
      drawerHost.hidden = true;
      drawerHost.replaceChildren();
      drawerHost._drawerController = null;
      squadUi.drawerSig = "";
      squadUi.pendingDeferredDrawer = null;
      return;
    }
    drawerHost.hidden = false;

    const charterInit = board?.collaborationCharter || null;
    const liveCharterRevInit = resolveBoardCharterRevision(board);
    if (squadUi.reviewLoopEnabled === null) {
      squadUi.reviewLoopEnabled = Boolean(charterInit?.reviewLoop?.enabled);
      squadUi.reviewLoopMaxRounds = Math.max(1, Math.min(8, Number(charterInit?.reviewLoop?.maxRounds) || 3));
    }
    if (squadUi.drawer === "summon") {
      if (squadUi.summonBaseRevision === null) {
        squadUi.summonBaseRevision = liveCharterRevInit;
        squadUi.summonBaseBoardVersion = board.taskBoard?.version || "";
      }
      if (!squadUi.summonPresetSelection) {
        squadUi.summonPresetSelection = charterInit ? "active" : "auto";
      }
    } else {
      ensureDraftRolesSeeded(board);
    }

    const existingCtl = drawerHost._drawerController;
    const canPatchInPlace = Boolean(
      !opts.forceRebuild &&
        existingCtl &&
        existingCtl.mode === squadUi.drawer &&
        existingCtl.projectKey === squadUi.projectKey
    );

    if (
      canPatchInPlace &&
      squadUi.isComposingInput &&
      document.activeElement &&
      drawerHost.contains(document.activeElement)
    ) {
      squadUi.pendingDeferredDrawer = { drawerHost, board, scope };
      return;
    }

    if (canPatchInPlace) {
      existingCtl.patch(board, scope);
      return;
    }

    const presetsInit = Array.isArray(board?.squadPresets) ? board.squadPresets : [];
    const sessionsInit = Array.isArray(board?.projectSessions) ? board.projectSessions : [];
    const enabledInit = Array.isArray(board?.enabledHarnesses)
      ? board.enabledHarnesses
      : ["antigravity", "codex", "claude"];
    const sig = JSON.stringify([
      squadUi.drawer,
      squadUi.projectKey,
      presetsInit.map((p) => `${p.id}:${p.presetDigest || ""}`),
      sessionsInit.map((s) => `${s.harness}:${s.id}:${s.title}`),
      enabledInit,
      liveCharterRevInit,
      squadUi.draftBaseRevision,
      squadUi.summonBaseRevision,
      squadUi.reviewLoopEnabled,
      squadUi.reviewLoopMaxRounds,
      squadUi.actionError,
      squadUi.templateSaveOpen,
    ]);
    squadUi.drawerSig = sig;
    drawerHost.replaceChildren();
    if (!drawerHost._compositionBound) {
      drawerHost._compositionBound = true;
      drawerHost.addEventListener("compositionstart", () => {
        squadUi.isComposingInput = true;
      });
      drawerHost.addEventListener("compositionend", () => {
        squadUi.isComposingInput = false;
        const deferred = squadUi.pendingDeferredDrawer;
        squadUi.pendingDeferredDrawer = null;
        if (deferred && deferred.drawerHost === drawerHost && drawerHost.isConnected) {
          queueMicrotask(() => {
            if (squadUi.isComposingInput || !drawerHost.isConnected) return;
            const curCtl = drawerHost._drawerController;
            if (curCtl && curCtl.mode === squadUi.drawer && curCtl.projectKey === squadUi.projectKey) {
              curCtl.patch(state.board || deferred.board, currentProject());
            }
          });
        }
      });
    }

    let latestBoard = board;
    let latestScope = scope;
    const getCtx = () => {
      const b = latestBoard;
      return {
        board: b,
        scope: latestScope,
        presets: Array.isArray(b?.squadPresets) ? b.squadPresets : [],
        sessions: Array.isArray(b?.projectSessions) ? b.projectSessions : [],
        enabled: Array.isArray(b?.enabledHarnesses) ? b.enabledHarnesses : ["antigravity", "codex", "claude"],
        charter: b?.collaborationCharter || null,
        recommended: b?.recommendedSquad || null,
        liveCharterRev: resolveBoardCharterRevision(b),
      };
    };

    if (squadUi.drawer === "summon") {
      const box = appendElement(drawerHost, "div", "squad-drawer summon-drawer");
      const topHdr = appendElement(box, "div", "sqd-hdr");
      const hdrLeft = appendElement(topHdr, "div", "sqd-hdr-left");
      appendElement(hdrLeft, "span", "sqd-kicker", "SUMMON ON-CALL SQUAD");
      appendElement(
        hdrLeft,
        "span",
        "sqd-sub",
        "Match an ideal team to this task, sync SHARED_MEMORY.md & notify bound sessions"
      );
      const closeBtn = appendElement(topHdr, "button", "sqd-close-btn", "Close");
      closeBtn.type = "button";
      closeBtn.addEventListener("click", () => {
        squadUi.drawer = "";
        squadUi.summonBaseRevision = null;
        squadUi.summonBaseBoardVersion = "";
        squadUi.actionError = "";
        squadUi.drawerSig = "";
        renderStudioDagStrip(latestBoard);
      });

      const conflictSlot = appendElement(box, "div", "sqd-conflict-slot");
      const goalInput = appendElement(box, "input", "sqd-goal-input");
      goalInput.type = "text";
      goalInput.placeholder = "Describe the task to initiate (e.g. Implement feature, audit race conditions, fix UI bug)…";
      goalInput.value = squadUi.summonGoal;
      let isComposingGoal = false;
      goalInput.addEventListener("compositionstart", () => {
        isComposingGoal = true;
        squadUi.isComposingInput = true;
      });
      goalInput.addEventListener("compositionend", () => {
        isComposingGoal = false;
        squadUi.isComposingInput = false;
      });

      const formRow = appendElement(box, "div", "sqd-formation-bar");
      const previewRow = appendElement(box, "div", "sqd-preview-chain");

      const resolveSelectedSummonSquad = () => {
        const { presets, sessions, enabled, charter, recommended } = getCtx();
        if (squadUi.summonPresetSelection === "active" && charter) {
          return {
            useActiveCharter: true,
            presetSource: "active",
            presetId: charter.presetId,
            presetName: charter.presetName,
            roles: charter.roles,
          };
        }
        const isAuto = squadUi.summonPresetSelection === "auto" || !squadUi.summonPresetSelection;
        const chosenPresetId = isAuto
          ? matchFormationInView(squadUi.summonGoal, presets)
          : squadUi.summonPresetSelection;
        const found = presets.find((p) => p.id === chosenPresetId) || null;
        if (!found) {
          if (!isAuto) {
            return {
              useActiveCharter: false,
              presetSource: "preset",
              missingPresetId: chosenPresetId,
              presetId: chosenPresetId,
              presetName: squadUi.summonLockedPresetId === chosenPresetId && squadUi.summonLockedPresetName
                ? squadUi.summonLockedPresetName
                : chosenPresetId,
              presetDigest: squadUi.summonLockedPresetId === chosenPresetId ? squadUi.summonLockedPresetDigest || "" : "",
              roles: squadUi.summonLockedPresetId === chosenPresetId && Array.isArray(squadUi.summonLockedRoles)
                ? squadUi.summonLockedRoles
                : [],
            };
          }
          const fallback = presets[0];
          if (!fallback) {
            return {
              useActiveCharter: false,
              presetSource: "preset",
              presetId: recommended?.presetId || "feature-build-ship",
              presetName: recommended?.presetName || "Build -> Review, QA & Release",
              roles: recommended?.roles || [],
            };
          }
          return {
            useActiveCharter: false,
            presetSource: "preset",
            presetId: fallback.id,
            presetName: fallback.name,
            presetDigest: fallback.presetDigest || "",
            roles: seedRolesFromTemplateInView(fallback.roles, enabled, sessions),
          };
        }
        if (
          !isAuto &&
          squadUi.summonLockedPresetId === found.id &&
          squadUi.summonLockedPresetDigest &&
          found.presetDigest &&
          found.presetDigest !== squadUi.summonLockedPresetDigest
        ) {
          return {
            useActiveCharter: false,
            presetSource: "preset",
            changedPresetId: found.id,
            presetId: found.id,
            presetName: found.name,
            presetDigest: squadUi.summonLockedPresetDigest,
            roles: Array.isArray(squadUi.summonLockedRoles)
              ? squadUi.summonLockedRoles
              : seedRolesFromTemplateInView(found.roles, enabled, sessions),
          };
        }
        const seededRoles = seedRolesFromTemplateInView(found.roles, enabled, sessions);
        if (!isAuto && squadUi.summonLockedPresetId !== found.id) {
          squadUi.summonLockedPresetId = found.id;
          squadUi.summonLockedPresetName = found.name;
          squadUi.summonLockedPresetDigest = found.presetDigest || "";
          squadUi.summonLockedRoles = seededRoles;
        }
        return {
          useActiveCharter: false,
          presetSource: "preset",
          presetId: found.id,
          presetName: found.name,
          presetDigest: (!isAuto && squadUi.summonLockedPresetId === found.id && squadUi.summonLockedPresetDigest)
            ? squadUi.summonLockedPresetDigest
            : (found.presetDigest || ""),
          roles: seededRoles,
        };
      };

      const patchSummonConflictSlot = () => {
        const { presets, sessions, enabled, liveCharterRev } = getCtx();
        conflictSlot.replaceChildren();
        const summonStale = squadUi.summonBaseRevision !== null && liveCharterRev > squadUi.summonBaseRevision;
        if (summonStale || squadUi.actionError) {
          const notice = appendElement(conflictSlot, "div", "sqd-conflict-bar");
          appendElement(
            notice,
            "span",
            "sqd-conflict-text",
            squadUi.actionError ||
              `Squad charter updated remotely (rev ${squadUi.summonBaseRevision} -> rev ${liveCharterRev}). Reload latest roles before summoning.`
          );
          const reloadBtn = appendElement(notice, "button", "sqd-btn ghost", "Reload Latest");
          reloadBtn.type = "button";
          reloadBtn.addEventListener("click", () => {
            const cur = getCtx();
            squadUi.summonBaseRevision = cur.liveCharterRev;
            squadUi.summonBaseBoardVersion = cur.board.taskBoard?.version || "";
            if (squadUi.summonPresetSelection && !["active", "auto"].includes(squadUi.summonPresetSelection)) {
              const refreshedPreset = cur.presets.find((p) => p.id === squadUi.summonPresetSelection);
              if (refreshedPreset) {
                squadUi.summonLockedPresetId = refreshedPreset.id;
                squadUi.summonLockedPresetName = refreshedPreset.name;
                squadUi.summonLockedPresetDigest = refreshedPreset.presetDigest || "";
                squadUi.summonLockedRoles = seedRolesFromTemplateInView(refreshedPreset.roles, cur.enabled, cur.sessions);
              }
            }
            squadUi.actionError = "";
            patchSummonConflictSlot();
            refreshSummonPreview();
          });
        }
      };

      const refreshSummonPreview = () => {
        const { presets, sessions, enabled, charter, liveCharterRev } = getCtx();
        formRow.replaceChildren();
        const choices = [];
        if (charter) {
          choices.push({ id: "active", label: `Project Squad \u00b7 ${String(charter.chainLabel || "").replace(/\s*->\s*/g, " \u2192 ")}` });
        }
        const autoMatchedId = matchFormationInView(squadUi.summonGoal, presets);
        const autoMatchedPreset = presets.find((p) => p.id === autoMatchedId);
        choices.push({
          id: "auto",
          label: `Auto-Match${autoMatchedPreset ? " \u00b7 " + autoMatchedPreset.name : ""}`,
        });
        for (const p of presets) {
          choices.push({ id: p.id, label: p.builtin ? p.name : `\u2605 ${p.name}` });
        }
        for (const c of choices) {
          const pill = appendElement(
            formRow,
            "button",
            "sqd-preset-pill" + (squadUi.summonPresetSelection === c.id ? " active" : ""),
            c.label
          );
          pill.type = "button";
          pill.addEventListener("click", () => {
            const cur = getCtx();
            squadUi.draftEditSeq++;
            squadUi.summonPresetSelection = c.id;
            const pickedPreset = !["active", "auto"].includes(c.id) ? cur.presets.find((p) => p.id === c.id) : null;
            if (pickedPreset) {
              squadUi.summonLockedPresetId = pickedPreset.id;
              squadUi.summonLockedPresetName = pickedPreset.name;
              squadUi.summonLockedPresetDigest = pickedPreset.presetDigest || "";
              squadUi.summonLockedRoles = seedRolesFromTemplateInView(pickedPreset.roles, cur.enabled, cur.sessions);
            } else {
              squadUi.summonLockedPresetId = "";
              squadUi.summonLockedPresetName = "";
              squadUi.summonLockedPresetDigest = "";
              squadUi.summonLockedRoles = null;
            }
            squadUi.actionError = "";
            patchSummonConflictSlot();
            refreshSummonPreview();
          });
        }

        previewRow.replaceChildren();
        const resolved = resolveSelectedSummonSquad();
        if (resolved.missingPresetId) {
          appendElement(
            previewRow,
            "span",
            "sqd-conflict-text",
            `Selected template "${resolved.missingPresetId}" was deleted. Choose another formation before summoning.`
          );
        } else if (resolved.changedPresetId) {
          appendElement(
            previewRow,
            "span",
            "sqd-conflict-text",
            `Selected template "${resolved.presetName}" changed or was recreated. Re-select the template or Reload Latest before summoning.`
          );
        }
        const disabledWriteRoles = (resolved.roles || []).filter(
          (r) => r.permission === "workspace-write" && !enabled.includes("codex")
        );
        if (disabledWriteRoles.length > 0) {
          appendElement(
            previewRow,
            "span",
            "sqd-conflict-text",
            `Codex is disabled; enable Codex or switch "${disabledWriteRoles.map((r) => r.title).join(", ")}" from workspace-write to review before queueing.`
          );
        }
        for (let i = 0; i < resolved.roles.length; i++) {
          const r = resolved.roles[i];
          if (i > 0) appendElement(previewRow, "span", "sqd-chain-sep", "\u2192");
          const badge = appendElement(previewRow, "span", `sqd-role-chip harness-${safeHarnessToken(r.harness)}`);
          appendHarnessIcon(badge, r.harness);
          appendElement(badge, "strong", "", r.title);
          appendElement(
            badge,
            "span",
            "sqd-role-sess",
            r.sessionTitle ? `\u00b7 ${r.sessionTitle}` : "\u00b7 auto-adopt"
          );
        }
        const editLink = appendElement(previewRow, "button", "sqd-inline-link", "Customize roles & chats");
        editLink.type = "button";
        editLink.addEventListener("click", () => {
          const curCtx = getCtx();
          const cur = resolveSelectedSummonSquad();
          squadUi.draftPresetSource = cur.presetSource || "custom";
          squadUi.draftPresetId = cur.presetId;
          squadUi.draftPresetName = cur.presetName;
          squadUi.draftPresetDigest = cur.presetDigest || "";
          squadUi.draftProtocolNote = curCtx.charter?.protocolNote || "";
          squadUi.draftBaseRevision = squadUi.summonBaseRevision !== null ? squadUi.summonBaseRevision : curCtx.liveCharterRev;
          squadUi.draftRoles = cur.roles.map((r) => ({ ...r, dependsOn: [...(r.dependsOn || [])] }));
          squadUi.drawer = "roles";
          squadUi.drawerSig = "";
          renderStudioDagStrip(curCtx.board);
        });
      };

      goalInput.addEventListener("input", () => {
        squadUi.draftEditSeq++;
        squadUi.summonGoal = goalInput.value;
        if (squadUi.summonPresetSelection === "auto") {
          refreshSummonPreview();
        }
      });
      patchSummonConflictSlot();
      refreshSummonPreview();

      const loopRow = appendElement(box, "div", "sqd-proto-row sqd-loop-row");
      const loopLabel = appendElement(loopRow, "label", "sqd-loop-toggle");
      const loopCheck = appendElement(loopLabel, "input", "");
      loopCheck.type = "checkbox";
      loopCheck.checked = Boolean(squadUi.reviewLoopEnabled);
      appendElement(loopLabel, "span", "", "Auto Review-Fix Closed Loop (Builder <-> Reviewer)");
      const loopSelect = appendElement(loopRow, "select", "sqd-re-select sqd-loop-rounds");
      const currentLoopRounds = Math.max(1, Math.min(8, Number(squadUi.reviewLoopMaxRounds) || 3));
      squadUi.reviewLoopMaxRounds = currentLoopRounds;
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const opt = appendElement(loopSelect, "option", "", `Max ${n} rounds · Final Gate`);
        opt.value = String(n);
        if (currentLoopRounds === n) opt.selected = true;
      }
      loopSelect.disabled = !loopCheck.checked;
      loopCheck.addEventListener("change", () => {
        squadUi.draftEditSeq++;
        squadUi.reviewLoopEnabled = loopCheck.checked;
        loopSelect.disabled = !loopCheck.checked;
      });
      loopSelect.addEventListener("change", () => {
        squadUi.draftEditSeq++;
        squadUi.reviewLoopMaxRounds = Number(loopSelect.value) || 3;
      });

      const actBar = appendElement(box, "div", "sqd-footer-acts");
      const submitSummon = (launchMode) => {
        const { board: curBoard, scope: curScope, enabled: curEnabled, liveCharterRev: curRev } = getCtx();
        const cleanGoal = String(squadUi.summonGoal || "").trim();
        if (!cleanGoal) {
          goalInput.focus();
          return;
        }
        const resolved = resolveSelectedSummonSquad();
        if (resolved.missingPresetId) {
          squadUi.actionError = `Selected template "${resolved.missingPresetId}" was deleted. Choose another formation first.`;
          patchSummonConflictSlot();
          refreshSummonPreview();
          return;
        }
        if (resolved.changedPresetId) {
          squadUi.actionError = `Selected template "${resolved.presetName}" changed in another window. Re-select the template or click Reload Latest first.`;
          patchSummonConflictSlot();
          refreshSummonPreview();
          return;
        }
        const blockedWrite = (resolved.roles || []).find(
          (r) => r.permission === "workspace-write" && !curEnabled.includes("codex")
        );
        if (blockedWrite) {
          squadUi.actionError = `Role "${blockedWrite.title}" requires Codex workspace-write permission, but Codex is disabled.`;
          patchSummonConflictSlot();
          refreshSummonPreview();
          return;
        }
        squadUi.actionError = "";
        const clientActionId = `sq-${++squadUi.actionSeq}`;
        const submittedRev = squadUi.summonBaseRevision !== null ? squadUi.summonBaseRevision : curRev;
        const submittedBoardVer = squadUi.summonBaseBoardVersion || curBoard.taskBoard?.version || "";
        squadUi.pendingActions.set(clientActionId, {
          action: "summonSquadInline",
          projectKey: squadUi.projectKey,
          editSeq: squadUi.draftEditSeq,
          baseRevision: submittedRev,
          baseBoardVersion: submittedBoardVer,
        });
        vscode.postMessage({
          type: "summonSquadInline",
          ...curScope,
          clientActionId,
          version: submittedBoardVer,
          expectedRevision: submittedRev,
          goal: cleanGoal,
          useActiveCharter: resolved.useActiveCharter,
          presetSource: resolved.presetSource || "preset",
          presetId: resolved.presetId,
          presetName: resolved.presetName,
          expectedPresetDigest: resolved.presetDigest || "",
          roles: resolved.roles,
          ...(squadUi.reviewLoopEnabled !== null
            ? {
                reviewLoop: squadUi.reviewLoopEnabled
                  ? { enabled: true, maxRounds: Math.max(1, Math.min(8, Number(loopSelect.value || squadUi.reviewLoopMaxRounds) || 3)) }
                  : null,
              }
            : {}),
          launchMode,
        });
      };

      goalInput.addEventListener("keydown", (ev) => {
        if (ev.isComposing || isComposingGoal || squadUi.isComposingInput || ev.keyCode === 229 || ev.key === "Process") {
          return;
        }
        if (ev.key === "Enter" && !ev.shiftKey) {
          ev.preventDefault();
          submitSummon("summon_and_start");
        }
      });

      const primaryBtn = appendElement(actBar, "button", "sqd-btn primary", "Summon & Send Step 1");
      primaryBtn.type = "button";
      primaryBtn.addEventListener("click", () => submitSummon("summon_and_start"));

      const notifyOnlyBtn = appendElement(actBar, "button", "sqd-btn", "Summon & Notify Roles");
      notifyOnlyBtn.type = "button";
      notifyOnlyBtn.addEventListener("click", () => submitSummon("notify_only"));

      const boardOnlyBtn = appendElement(actBar, "button", "sqd-btn ghost", "Queue Board Only");
      boardOnlyBtn.type = "button";
      boardOnlyBtn.addEventListener("click", () => submitSummon("board_only"));

      drawerHost._drawerController = {
        mode: "summon",
        projectKey: squadUi.projectKey,
        patch(nextBoard, nextScope) {
          latestBoard = nextBoard;
          latestScope = nextScope;
          if (document.activeElement !== goalInput && goalInput.value !== squadUi.summonGoal) {
            goalInput.value = squadUi.summonGoal;
          }
          patchSummonConflictSlot();
          refreshSummonPreview();
        },
      };
      return;
    }

    const box = appendElement(drawerHost, "div", "squad-drawer roles-drawer");
    // 任意表单输入或下拉变更都递增草稿编辑代次，防止同项目迟到回执关闭或覆盖提交后的新编辑
    box.addEventListener("input", () => {
      squadUi.draftEditSeq++;
    });
    box.addEventListener("change", () => {
      squadUi.draftEditSeq++;
    });
    const topHdr = appendElement(box, "div", "sqd-hdr");
    const hdrLeft = appendElement(topHdr, "div", "sqd-hdr-left");
    appendElement(hdrLeft, "span", "sqd-kicker", "PROJECT SQUAD & CONVERSATION BINDINGS");
    appendElement(
      hdrLeft,
      "span",
      "sqd-sub",
      `Scoped strictly to ${board.focusedProject?.name || "this project"} — other projects stay independent`
    );
    const closeBtn = appendElement(topHdr, "button", "sqd-close-btn", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => {
      squadUi.drawer = "";
      squadUi.actionError = "";
      squadUi.drawerSig = "";
      renderStudioDagStrip(latestBoard);
    });

    const conflictSlot = appendElement(box, "div", "sqd-conflict-slot");
    const presetBar = appendElement(box, "div", "sqd-formation-bar");
    const rolesList = appendElement(box, "div", "sqd-roles-list");

    const rebuildRolesEditor = () => {
      const { sessions, enabled } = getCtx();
      rolesList.replaceChildren();
      const draftRoles = squadUi.draftRoles || [];
      draftRoles.forEach((role, idx) => {
        const row = appendElement(rolesList, "div", `sqd-role-editor harness-${safeHarnessToken(role.harness)}`);
        const rTop = appendElement(row, "div", "sqd-re-top");
        appendElement(rTop, "span", "sqd-step-idx", String(idx + 1));
        appendHarnessIcon(rTop, role.harness);

        const titleInput = appendElement(rTop, "input", "sqd-re-input sqd-re-title");
        titleInput.type = "text";
        titleInput.value = role.title;
        titleInput.placeholder = "Role title";
        titleInput.addEventListener("input", () => {
          role.title = titleInput.value;
        });

        const modelSelect = appendElement(rTop, "select", "sqd-re-select sqd-re-model");
        for (const h of ["antigravity", "codex", "claude"]) {
          if (!enabled.includes(h) && h !== role.harness) continue;
          const opt = appendElement(modelSelect, "option", "", HARNESS_NAMES[h] || h);
          opt.value = h;
          if (h === role.harness) opt.selected = true;
        }
        modelSelect.addEventListener("change", () => {
          const curSessions = getCtx().sessions;
          role.harness = modelSelect.value;
          if (role.harness !== "codex" && role.permission === "workspace-write") {
            role.permission = "review";
          }
          const matching = curSessions.filter((s) => s.harness === role.harness);
          role.sessionId = matching[0]?.id || "";
          role.sessionTitle = matching[0]?.title || "";
          rebuildRolesEditor();
        });

        const sessSelect = appendElement(rTop, "select", "sqd-re-select sqd-re-session");
        const candidates = sessions.filter((s) => s.harness === role.harness);
        if (role.sessionId && !candidates.some((c) => c.id === role.sessionId)) {
          const boundOpt = appendElement(
            sessSelect,
            "option",
            "",
            `Bound: ${role.sessionTitle || role.sessionId.slice(0, 10)}`
          );
          boundOpt.value = role.sessionId;
          boundOpt.selected = true;
        }
        for (const c of candidates) {
          const opt = appendElement(sessSelect, "option", "", c.title || c.id);
          opt.value = c.id;
          if (c.id === role.sessionId) opt.selected = true;
        }
        const unboundOpt = appendElement(sessSelect, "option", "", "Unbound (auto-adopt thread)");
        unboundOpt.value = "";
        if (!role.sessionId) unboundOpt.selected = true;
        sessSelect.addEventListener("change", () => {
          role.sessionId = sessSelect.value;
          const hit = candidates.find((c) => c.id === role.sessionId);
          role.sessionTitle = hit ? hit.title || "" : "";
        });

        const gateSelect = appendElement(rTop, "select", "sqd-re-select sqd-re-gate");
        const gateModes = [
          { value: "review", label: "Side Chat / Review" },
          { value: "checkpoint", label: "Checkpoint Gate" },
          ...(role.harness === "codex" ? [{ value: "write", label: "Codex CLI Write" }] : []),
        ];
        const currentGateVal =
          role.permission === "workspace-write" ? "write" : role.checkpointRequired ? "checkpoint" : "review";
        for (const gm of gateModes) {
          const opt = appendElement(gateSelect, "option", "", gm.label);
          opt.value = gm.value;
          if (gm.value === currentGateVal) opt.selected = true;
        }
        gateSelect.addEventListener("change", () => {
          if (gateSelect.value === "write" && role.harness === "codex") {
            role.permission = "workspace-write";
            role.checkpointRequired = true;
          } else if (gateSelect.value === "checkpoint") {
            role.permission = "review";
            role.checkpointRequired = true;
          } else {
            role.permission = "review";
            role.checkpointRequired = false;
          }
        });

        if (idx > 0) {
          const prevRole = draftRoles[idx - 1];
          const isSeq = Array.isArray(role.dependsOn) && role.dependsOn.includes(prevRole.id);
          const depBtn = appendElement(
            rTop,
            "button",
            "sqd-dep-toggle" + (isSeq ? " active" : ""),
            isSeq ? `After #${idx}` : "Parallel"
          );
          depBtn.type = "button";
          depBtn.title = "Toggle sequential dependency on previous step vs parallel root";
          depBtn.addEventListener("click", () => {
            squadUi.draftEditSeq++;
            role.dependsOn = isSeq ? [] : [prevRole.id];
            rebuildRolesEditor();
          });
        }

        if (draftRoles.length > 1) {
          const rmBtn = appendElement(rTop, "button", "sqd-rm-role", "\u00d7");
          rmBtn.type = "button";
          rmBtn.title = "Remove role";
          rmBtn.addEventListener("click", () => {
            squadUi.draftEditSeq++;
            const removedId = role.id;
            squadUi.draftRoles = draftRoles
              .filter((_, i) => i !== idx)
              .map((r) => ({ ...r, dependsOn: (r.dependsOn || []).filter((d) => d !== removedId) }));
            rebuildRolesEditor();
          });
        }

        const rSub = appendElement(row, "div", "sqd-re-sub");
        const respInput = appendElement(rSub, "input", "sqd-re-input");
        respInput.type = "text";
        respInput.value = role.responsibilities || "";
        respInput.placeholder = "Responsibilities / mandate…";
        respInput.addEventListener("input", () => {
          role.responsibilities = respInput.value;
        });

        const boundInput = appendElement(rSub, "input", "sqd-re-input");
        boundInput.type = "text";
        boundInput.value = role.boundaries || "";
        boundInput.placeholder = "Boundaries (e.g. do not push before QA sign-off)…";
        boundInput.addEventListener("input", () => {
          role.boundaries = boundInput.value;
        });
      });
    };

    const patchRolesConflictSlot = () => {
      const { presets, liveCharterRev } = getCtx();
      conflictSlot.replaceChildren();
      const liveDraftPreset =
        squadUi.draftPresetSource === "preset" && squadUi.draftPresetId
          ? presets.find((p) => p.id === squadUi.draftPresetId) || null
          : null;
      const missingDraftPreset =
        squadUi.draftPresetSource === "preset" &&
        Boolean(squadUi.draftPresetId) &&
        !liveDraftPreset;
      const changedDraftPreset =
        Boolean(liveDraftPreset) &&
        Boolean(squadUi.draftPresetDigest) &&
        Boolean(liveDraftPreset.presetDigest) &&
        liveDraftPreset.presetDigest !== squadUi.draftPresetDigest;
      const draftStale = squadUi.draftBaseRevision !== null && liveCharterRev > squadUi.draftBaseRevision;
      if (draftStale || missingDraftPreset || changedDraftPreset || squadUi.actionError) {
        const notice = appendElement(conflictSlot, "div", "sqd-conflict-bar");
        appendElement(
          notice,
          "span",
          "sqd-conflict-text",
          squadUi.actionError ||
            (missingDraftPreset
              ? `Selected template "${squadUi.draftPresetName || squadUi.draftPresetId}" was deleted. Choose another template or reload latest roles.`
              : changedDraftPreset
                ? `Selected template "${squadUi.draftPresetName || squadUi.draftPresetId}" changed or was recreated. Re-select the template or reload latest roles.`
                : `Squad charter changed in another window (rev ${squadUi.draftBaseRevision} -> rev ${liveCharterRev}). Local draft preserved.`)
        );
        const reloadBtn = appendElement(notice, "button", "sqd-btn ghost", "Reload Latest");
        reloadBtn.type = "button";
        reloadBtn.addEventListener("click", () => {
          squadUi.draftRoles = null;
          squadUi.draftPresetSource = "";
          squadUi.draftPresetDigest = "";
          squadUi.draftBaseRevision = null;
          squadUi.actionError = "";
          squadUi.drawerSig = "";
          renderSquadInlineDrawer(drawerHost, latestBoard, latestScope, { forceRebuild: true });
        });
      }
    };

    const patchRolesPresetBar = () => {
      const { presets } = getCtx();
      presetBar.replaceChildren();
      for (const p of presets) {
        const wrap = appendElement(presetBar, "span", "sqd-preset-wrap");
        const pill = appendElement(
          wrap,
          "button",
          "sqd-preset-pill" + (squadUi.draftPresetId === p.id ? " active" : ""),
          p.builtin ? p.name : `\u2605 ${p.name}`
        );
        pill.type = "button";
        pill.title = p.summary || p.name;
        pill.addEventListener("click", () => {
          const cur = getCtx();
          squadUi.draftEditSeq++;
          squadUi.draftPresetSource = "preset";
          squadUi.draftPresetId = p.id;
          squadUi.draftPresetName = p.name;
          squadUi.draftPresetDigest = p.presetDigest || "";
          squadUi.draftRoles = seedRolesFromTemplateInView(p.roles, cur.enabled, cur.sessions);
          squadUi.actionError = "";
          patchRolesConflictSlot();
          patchRolesPresetBar();
          rebuildRolesEditor();
        });
        if (!p.builtin) {
          const delBtn = appendElement(wrap, "button", "sqd-preset-del", "\u00d7");
          delBtn.type = "button";
          delBtn.title = `Delete saved template "${p.name}"`;
          delBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const clientActionId = `sq-${++squadUi.actionSeq}`;
            squadUi.pendingActions.set(clientActionId, {
              action: "deletePresetInline",
              projectKey: squadUi.projectKey,
              editSeq: squadUi.draftEditSeq,
              templateEditSeq: squadUi.templateEditSeq,
            });
            vscode.postMessage({
              type: "deletePresetInline",
              ...latestScope,
              clientActionId,
              presetId: p.id,
              expectedPresetDigest: p.presetDigest || "",
            });
          });
        }
      }
    };

    patchRolesConflictSlot();
    patchRolesPresetBar();
    rebuildRolesEditor();

    const midRow = appendElement(box, "div", "sqd-proto-row");
    const addRoleBtn = appendElement(midRow, "button", "sqd-btn ghost", "+ Add Role");
    addRoleBtn.type = "button";
    addRoleBtn.addEventListener("click", () => {
      const { enabled, sessions } = getCtx();
      const list = squadUi.draftRoles || [];
      if (list.length >= 8) return;
      squadUi.draftEditSeq++;
      const nextIdx = list.length + 1;
      const h = enabled[list.length % enabled.length] || "codex";
      const cand = sessions.find((s) => s.harness === h);
      list.push({
        id: `role-${nextIdx}-${Date.now().toString(36).slice(-3)}`,
        title: `Role ${nextIdx}`,
        harness: h,
        sessionId: cand?.id || "",
        sessionTitle: cand?.title || "",
        permission: "review",
        checkpointRequired: false,
        dependsOn: list.length > 0 ? [list[list.length - 1].id] : [],
        responsibilities: "",
        boundaries: "",
      });
      rebuildRolesEditor();
    });

    const protoInput = appendElement(midRow, "input", "sqd-re-input sqd-proto-input");
    protoInput.type = "text";
    protoInput.value = squadUi.draftProtocolNote;
    protoInput.placeholder = "Project collaboration protocol note (auto-synced into this project's SHARED_MEMORY.md)…";
    protoInput.addEventListener("input", () => {
      squadUi.draftProtocolNote = protoInput.value;
    });

    const rolesLoopLabel = appendElement(midRow, "label", "sqd-loop-toggle");
    const rolesLoopCheck = appendElement(rolesLoopLabel, "input", "");
    rolesLoopCheck.type = "checkbox";
    rolesLoopCheck.checked = Boolean(squadUi.reviewLoopEnabled);
    appendElement(rolesLoopLabel, "span", "", "Auto-Loop");
    const rolesLoopSelect = appendElement(midRow, "select", "sqd-re-select sqd-loop-rounds");
    const rolesMaxRounds = Math.max(1, Math.min(8, Number(squadUi.reviewLoopMaxRounds) || 3));
    squadUi.reviewLoopMaxRounds = rolesMaxRounds;
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const opt = appendElement(rolesLoopSelect, "option", "", `${n}x max`);
      opt.value = String(n);
      if (rolesMaxRounds === n) opt.selected = true;
    }
    rolesLoopSelect.disabled = !rolesLoopCheck.checked;
    rolesLoopCheck.addEventListener("change", () => {
      squadUi.draftEditSeq++;
      squadUi.reviewLoopEnabled = rolesLoopCheck.checked;
      rolesLoopSelect.disabled = !rolesLoopCheck.checked;
    });
    rolesLoopSelect.addEventListener("change", () => {
      squadUi.draftEditSeq++;
      squadUi.reviewLoopMaxRounds = Math.max(1, Math.min(8, Number(rolesLoopSelect.value) || 3));
    });

    const actBar = appendElement(box, "div", "sqd-footer-acts");
    const sendSaveCharter = (notifyChanged) => {
      const { enabled: curEnabled, liveCharterRev: curRev, scope: curScope } = getCtx();
      const blockedWrite = (squadUi.draftRoles || []).find(
        (r) => r.permission === "workspace-write" && !curEnabled.includes("codex")
      );
      if (blockedWrite) {
        squadUi.actionError = `Role "${blockedWrite.title}" requires Codex workspace-write permission, but Codex is disabled.`;
        patchRolesConflictSlot();
        return;
      }
      squadUi.actionError = "";
      const clientActionId = `sq-${++squadUi.actionSeq}`;
      const submittedRev = squadUi.draftBaseRevision !== null ? squadUi.draftBaseRevision : curRev;
      squadUi.pendingActions.set(clientActionId, {
        action: "saveCharterInline",
        projectKey: squadUi.projectKey,
        editSeq: squadUi.draftEditSeq,
        baseRevision: submittedRev,
        baseBoardVersion: "",
      });
      vscode.postMessage({
        type: "saveCharterInline",
        ...curScope,
        clientActionId,
        expectedRevision: submittedRev,
        presetSource: squadUi.draftPresetSource || "custom",
        presetId: squadUi.draftPresetId || "custom",
        presetName: squadUi.draftPresetName || "Project Squad",
        expectedPresetDigest: squadUi.draftPresetSource === "preset" ? squadUi.draftPresetDigest || "" : "",
        protocolNote: squadUi.draftProtocolNote,
        roles: squadUi.draftRoles || [],
        ...(squadUi.reviewLoopEnabled !== null
          ? {
              reviewLoop: squadUi.reviewLoopEnabled
                ? { enabled: true, maxRounds: Math.max(1, Math.min(8, Number(rolesLoopSelect.value || squadUi.reviewLoopMaxRounds) || 3)) }
                : null,
            }
          : {}),
        notifyChanged,
      });
    };

    const saveNotifyBtn = appendElement(actBar, "button", "sqd-btn primary", "Save & Notify Changed Sessions");
    saveNotifyBtn.type = "button";
    saveNotifyBtn.addEventListener("click", () => sendSaveCharter(true));

    const saveOnlyBtn = appendElement(actBar, "button", "sqd-btn", "Save to This Project");
    saveOnlyBtn.type = "button";
    saveOnlyBtn.addEventListener("click", () => sendSaveCharter(false));

    const tplSlot = appendElement(actBar, "span", "sqd-tpl-slot");
    tplSlot.style.display = "inline-flex";
    tplSlot.style.alignItems = "center";
    tplSlot.style.gap = "6px";
    const patchTemplateSlot = (force = false) => {
      const wantOpen = Boolean(squadUi.templateSaveOpen);
      if (!force && tplSlot.dataset.open === String(wantOpen)) {
        const existingInput = tplSlot.querySelector(".sqd-tpl-name");
        if (existingInput && document.activeElement !== existingInput && existingInput.value !== squadUi.templateSaveName) {
          existingInput.value = squadUi.templateSaveName;
        }
        return;
      }
      tplSlot.dataset.open = String(wantOpen);
      tplSlot.replaceChildren();
      if (!wantOpen) {
        const tplToggle = appendElement(tplSlot, "button", "sqd-btn ghost", "Save as Template…");
        tplToggle.type = "button";
        tplToggle.title = "Optional: save role formation without session IDs to reuse in other projects";
        tplToggle.addEventListener("click", () => {
          squadUi.templateEditSeq++;
          squadUi.templateSaveOpen = true;
          squadUi.templateSaveName = squadUi.draftPresetName || "";
          patchTemplateSlot(true);
        });
      } else {
        const tplInput = appendElement(tplSlot, "input", "sqd-re-input sqd-tpl-name");
        tplInput.type = "text";
        tplInput.placeholder = "Template name…";
        tplInput.value = squadUi.templateSaveName;
        let isComposingTpl = false;
        tplInput.addEventListener("compositionstart", () => {
          isComposingTpl = true;
          squadUi.isComposingInput = true;
        });
        tplInput.addEventListener("compositionend", () => {
          isComposingTpl = false;
          squadUi.isComposingInput = false;
        });
        tplInput.addEventListener("input", () => {
          squadUi.templateEditSeq++;
          squadUi.templateSaveName = tplInput.value;
        });
        const submitTemplateSave = () => {
          if (!String(squadUi.templateSaveName || "").trim()) {
            tplInput.focus();
            return;
          }
          const clientActionId = `sq-${++squadUi.actionSeq}`;
          squadUi.pendingActions.set(clientActionId, {
            action: "savePresetInline",
            projectKey: squadUi.projectKey,
            editSeq: squadUi.draftEditSeq,
            templateEditSeq: squadUi.templateEditSeq,
          });
          vscode.postMessage({
            type: "savePresetInline",
            ...latestScope,
            clientActionId,
            name: squadUi.templateSaveName.trim(),
            summary: squadUi.draftProtocolNote,
            roles: squadUi.draftRoles || [],
          });
          squadUi.templateSaveOpen = false;
          patchTemplateSlot(true);
        };
        tplInput.addEventListener("keydown", (ev) => {
          if (ev.isComposing || isComposingTpl || squadUi.isComposingInput || ev.keyCode === 229 || ev.key === "Process") {
            return;
          }
          if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            submitTemplateSave();
          }
        });
        const tplConfirm = appendElement(tplSlot, "button", "sqd-btn", "Confirm Template");
        tplConfirm.type = "button";
        tplConfirm.addEventListener("click", submitTemplateSave);
      }
    };
    patchTemplateSlot(true);

    const resetSlot = appendElement(actBar, "span", "sqd-reset-slot");
    const patchResetSlot = () => {
      const { charter: curCharter, liveCharterRev: curRev, scope: curScope } = getCtx();
      resetSlot.replaceChildren();
      if (curCharter) {
        const resetBtn = appendElement(resetSlot, "button", "sqd-btn danger-ghost", "Reset Project Squad");
        resetBtn.type = "button";
        resetBtn.addEventListener("click", () => {
          squadUi.actionError = "";
          const clientActionId = `sq-${++squadUi.actionSeq}`;
          const submittedRev = squadUi.draftBaseRevision !== null ? squadUi.draftBaseRevision : curRev;
          squadUi.pendingActions.set(clientActionId, {
            action: "clearCharterInline",
            projectKey: squadUi.projectKey,
            editSeq: squadUi.draftEditSeq,
            baseRevision: submittedRev,
            baseBoardVersion: "",
          });
          vscode.postMessage({
            type: "clearCharterInline",
            ...curScope,
            clientActionId,
            expectedRevision: submittedRev,
          });
        });
      }
    };
    patchResetSlot();

    drawerHost._drawerController = {
      mode: "roles",
      projectKey: squadUi.projectKey,
      patch(nextBoard, nextScope) {
        latestBoard = nextBoard;
        latestScope = nextScope;
        patchRolesConflictSlot();
        patchRolesPresetBar();
        patchTemplateSlot(false);
        patchResetSlot();
      },
    };
  }

  // 主画布第一层核心编队与任务流水线区块：把编队分工、会话绑定、任务召唤、首屏阻断与可访问详情原生融合进 Nexus 主界面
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

  // 按自定义 focusId 在编队卡片区域内安全定位可聚焦元素，不依赖 CSS.escape
  function findSquadFocusTarget(root, focusId) {
    if (!root || !focusId) return null;
    for (const el of root.querySelectorAll("[data-focus-id]")) {
      if (el.dataset.focusId === focusId) return el;
    }
    return null;
  }

  function renderStudioDagStrip(board) {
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
    const recommended = board?.recommendedSquad || null;
    const pendingRoleSync = Boolean(projPath && charter && charter.pendingCount > 0);
    const showInlineWorkbench = Boolean(projPath && (squadUi.workbenchOpen || squadUi.drawer));

    if (!active && !room && deliverables.length === 0 && tasks.length === 0 && !pendingRoleSync && !showInlineWorkbench) {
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
    if ((lastSquadScopeKey && lastSquadScopeKey !== key) || (lastSquadCycleKey && lastSquadCycleKey !== scopeCyclePrefix)) {
      // 切换项目或切换执行周期时清理旧周期的卡内展开态与滚动位置，绝不沿用历史反馈
      for (const detailKey of [...expandedTaskDetails]) {
        if (!detailKey.startsWith(scopeCyclePrefix)) {
          expandedTaskDetails.delete(detailKey);
          expandedDetailScrollTop.delete(detailKey);
        }
      }
    }
    // 对象被替换、换件或版本变化后立即失效旧展开态与旧内层滚动位置，避免新对象继承旧位置
    for (const detailKey of [...expandedTaskDetails]) {
      if (!validDetailKeys.has(detailKey)) {
        expandedTaskDetails.delete(detailKey);
        expandedDetailScrollTop.delete(detailKey);
      }
    }
    for (const scrollKey of [...expandedDetailScrollTop.keys()]) {
      if (!validDetailKeys.has(scrollKey)) expandedDetailScrollTop.delete(scrollKey);
    }
    lastSquadScopeKey = key;
    lastSquadCycleKey = scopeCyclePrefix;

    const expanded = expandedBoard === key;
    const scopedExpandedDetails = [...expandedTaskDetails].filter((k) => k.startsWith(scopeCyclePrefix)).sort();

    let liveDeck = studioDagStrip.querySelector(".squad-live-deck");
    let drawerHost = studioDagStrip.querySelector(".squad-drawer-host");
    if (!liveDeck || !drawerHost) {
      studioDagStrip.replaceChildren();
      liveDeck = appendElement(studioDagStrip, "div", "squad-live-deck");
      drawerHost = appendElement(studioDagStrip, "div", "squad-drawer-host");
      lastSquadLiveSig = "";
    }

    // 仅当编队、任务、阻断或展开态真实变化时才重建任务栏，防止后台用量/新闻刷新夺走 Review step 等按钮焦点
    const squadLiveSig = JSON.stringify({
      key,
      expanded,
      scopedExpandedDetails,
      drawer: squadUi.drawer,
      workbenchOpen: squadUi.workbenchOpen,
      taskBoard: board.taskBoard || null,
      charter,
      recommended,
      deliverables,
      room,
    });
    if (squadLiveSig === lastSquadLiveSig && liveDeck.childNodes.length > 0) {
      renderSquadInlineDrawer(drawerHost, board, scope);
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

    const activeSquad = charter || recommended;
    const squadHarnesses = Array.isArray(activeSquad?.harnesses) && activeSquad.harnesses.length
      ? activeSquad.harnesses.map(safeHarnessToken)
      : [...new Set(tasks.map((t) => safeHarnessToken(t.assignee)))];

    if (squadHarnesses.length > 0) {
      const c1 = COLLAB_COLORS[squadHarnesses[0]] || "#3b82f6";
      const c2 = COLLAB_COLORS[squadHarnesses[1] || squadHarnesses[0]] || c1;
      studioDagStrip.style.setProperty("--squad-c1", c1);
      studioDagStrip.style.setProperty("--squad-c2", c2);
    }

    // 1) 主界面分区标题栏（窄屏 320/480 允许自然换行，轮次与上限徽标永不截断）
    const secHdr = appendElement(liveDeck, "div", "mc-sec-hdr squad-sec-hdr");
    const secLeft = appendElement(secHdr, "div", "mc-sec-left squad-sec-left");
    appendElement(secLeft, "span", "mc-sec-title", "Squad");

    if (activeSquad?.chainLabel) {
      const chainBadge = appendElement(secLeft, "span", "squad-chain-badge");
      for (const h of squadHarnesses.slice(0, 3)) {
        appendElement(chainBadge, "i", `collab-dot ${h}`);
      }
      appendElement(chainBadge, "span", "squad-chain-text", String(activeSquad.chainLabel).replace(/\s*->\s*/g, " \u2192 "));
    }
    const doneTasksCount = tasks.filter((t) => t.status === "done" && !t.dispatch).length;
    const phaseDisplay = active
      ? {
          approval: "Approval",
          review: "Review",
          running: "Running",
          paused: "Paused",
          failed: "Failed",
          stopping: "Stopping",
        }[run.phase] || run.phase
      : "";
    const countLabel = active
      ? `Workflow \u00b7 ${phaseDisplay}`
      : tasks.length > 0
        ? `${doneTasksCount}/${tasks.length} done`
        : charter
          ? `rev ${charter.revision}`
          : "On-Call";
    appendElement(secLeft, "span", "mc-sec-count squad-phase-pill", countLabel);
    const liveLoop = board?.taskBoard?.reviewLoop;
    const charterLoop = charter?.reviewLoop;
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
    } else if (charterLoop?.enabled) {
      appendElement(secLeft, "span", "mc-sec-count squad-round-pill", `Max ${charterLoop.maxRounds}x`);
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

    if (projPath) {
      if (!active) {
        const summonToggle = addHdrAction(
          "+ Summon",
          "",
          () => {
            squadUi.workbenchOpen = true;
            if (squadUi.drawer === "summon") {
              squadUi.drawer = "";
            } else {
              squadUi.summonBaseRevision = null;
              squadUi.summonBaseBoardVersion = "";
              squadUi.actionError = "";
              squadUi.drawer = "summon";
            }
            squadUi.drawerSig = "";
            renderStudioDagStrip(state.board || board);
          },
          squadUi.drawer === "summon" ? "is-open" : "",
          "hdr:summon"
        );
        summonToggle.title = "Initiate a new task with an ideal or project-configured squad";
      }

      const rolesToggle = addHdrAction(
        "Roles",
        "",
        () => {
          squadUi.workbenchOpen = true;
          if (squadUi.drawer === "roles") {
            squadUi.drawer = "";
          } else {
            if (!Array.isArray(squadUi.draftRoles) || squadUi.draftRoles.length === 0) {
              squadUi.draftBaseRevision = null;
            }
            squadUi.actionError = "";
            squadUi.drawer = "roles";
          }
          squadUi.drawerSig = "";
          renderStudioDagStrip(state.board || board);
        },
        squadUi.drawer === "roles" ? "is-open" : "",
        "hdr:roles"
      );
      rolesToggle.title = "Configure project squad roles, model assignments and bound conversations";

      if (pendingRoleSync) {
        const syncBtn = addHdrAction(
          `Notify roles (${charter.pendingCount})`,
          "notifyRoles",
          null,
          "role-sync-alert",
          "hdr:notifyRoles"
        );
        syncBtn.title = "Sync SHARED_MEMORY.md and notify bound conversations of their updated role";
      }
    }

    if (projPath && board.taskBoard) {
      if (!active) {
        if (tasks.some((t) => t.status !== "done")) {
          addHdrAction("Run plan", "start");
          if (expanded || tasks.length <= 4) addHdrAction("Discard pending", "discard");
        }
      } else {
        if (run.phase === "approval") addHdrAction("Review step", "approve", null, "live");
        if (run.phase === "review") {
          addHdrAction("Accept result", "accept", null, "live");
          addHdrAction("Request changes", "revise");
        }
        if (run.phase === "running") addHdrAction("Pause", "pause");
        if (["paused", "failed"].includes(run.phase)) {
          addHdrAction("Review & retry", "retry", null, "role-sync-alert");
          if (tasks.some((t) => t.id === run.taskId && t.permission === "review")) {
            addHdrAction("Change assistant", "transfer");
          }
        }
        addHdrAction("Stop", "stop");
      }
      if (tasks.length > 0) {
        const logBtn = addHdrAction("View plan", "details");
        logBtn.title = run?.error || "Open full read-only squad charter, task details and workflow log";
      }
    }

    if (tasks.length > 4) {
      const toggle = addHdrAction(
        expanded ? "Show fewer" : "All tasks · " + tasks.length,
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

    // 2) 主界面毛玻璃编队与流水线主卡片容器
    const deckCard = appendElement(liveDeck, "div", "squad-bento-card");

    const goalText = String(board.taskBoard?.goal || "").trim();
    const protocolText = String(charter?.protocolNote || activeSquad?.summary || "").trim();
    const primaryBlocker = resolveSquadPrimaryBlocker(board);
    if (goalText || protocolText || primaryBlocker) {
      const missionBar = appendElement(deckCard, "div", "squad-mission-bar");
      if (goalText) {
        appendElement(missionBar, "span", "smb-kicker", "GOAL");
        appendElement(missionBar, "span", "smb-text", goalText);
      } else if (protocolText) {
        appendElement(missionBar, "span", "smb-kicker", charter ? "PROTOCOL" : "FORMATION");
        appendElement(missionBar, "span", "smb-text", protocolText);
      }
      if (primaryBlocker && primaryBlocker.summary) {
        const blockerRow = appendElement(
          missionBar,
          "div",
          `smb-blocker kind-${String(primaryBlocker.kind || "blocked").replace(/[^a-z0-9_-]/gi, "")}`
        );
        const blockerTask = primaryBlocker.taskId ? tasks.find((t) => t.id === primaryBlocker.taskId) || null : null;
        const blockerKicker =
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
      const topoNumberOrder = sortTasksTopologically(tasks);
      const stepNumberById = new Map(topoNumberOrder.map((t, idx) => [t.id, idx + 1]));
      const titleById = new Map(topoNumberOrder.map((t) => [t.id, t.title]));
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

      const gridCols = Math.min(3, Math.max(1, visible.length));
      const grid = appendElement(deckCard, "div", `squad-pipeline-grid cols-${gridCols}`);

      for (const t of visible) {
        const tHarness = safeHarnessToken(t.assignee);
        const stLower = String(t.status || "proposed").toLowerCase();
        const isCurrentRunStep = Boolean(active && run?.taskId === t.id);
        const matchedCharterRole =
          charter?.roles?.find((r) => (t.role && r.id === t.role) || (!t.role && r.harness === t.assignee)) || null;
        const boundSid = t.targetSessionId || matchedCharterRole?.sessionId || "";
        const boundTitle = t.targetSessionTitle || matchedCharterRole?.sessionTitle || "";

        const pill = appendElement(
          grid,
          "article",
          `dag-task-pill squad-step-card harness-${tHarness} st-${stLower}` + (isCurrentRunStep ? " is-active-step" : "")
        );
        pill.dataset.taskId = t.id;

        const topRow = appendElement(pill, "div", "ssc-top");
        const idLeft = appendElement(topRow, "div", "ssc-id-left");
        appendElement(idLeft, "span", "ssc-step-num", String(stepNumberById.get(t.id) || 1));
        const well = appendElement(idLeft, "span", `sc-vendor-well ${tHarness}`);
        appendHarnessIcon(well, tHarness);
        appendElement(idLeft, "span", "ssc-harness-lbl", HARNESS_SHORT[tHarness] || tHarness);

        const stSpan = appendElement(topRow, "button", `dag-st st-${stLower}`, stLower.replace(/_/g, " ").toUpperCase());
        stSpan.type = "button";
        stSpan.dataset.focusId = `step:${t.id}:status`;
        stSpan.disabled = Boolean(active || blocked(t));
        stSpan.setAttribute("aria-label", t.title + " · " + t.status);
        stSpan.title = blocked(t)
          ? "Waiting on prerequisite step(s)"
          : "Click to cycle step status";

        const titleEl = appendElement(pill, "div", "ssc-title", t.title);
        titleEl.dataset.tip = t.title;

        const metaRow = appendElement(pill, "div", "ssc-meta-row");
        if (boundSid) {
          const sameAsTaskTitle = isDuplicateSessionTitle(t.title, boundTitle);
          const sessionBtnLabel = sameAsTaskTitle
            ? `\u2197 Open ${HARNESS_SHORT[tHarness] || tHarness} chat`
            : `\u2197 ${boundTitle || boundSid.slice(0, 10)}`;
          const sessBtn = appendElement(metaRow, "button", "ssc-session-btn", sessionBtnLabel);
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
        } else if (projPath) {
          const bindBtn = appendElement(metaRow, "button", "ssc-session-btn unbound", "Bind conversation…");
          bindBtn.type = "button";
          bindBtn.dataset.focusId = `step:${t.id}:bind`;
          bindBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            squadUi.workbenchOpen = true;
            squadUi.draftRoles = null;
            squadUi.draftBaseRevision = null;
            squadUi.actionError = "";
            squadUi.drawer = "roles";
            squadUi.drawerSig = "";
            renderStudioDagStrip(state.board || board);
          });
        }
        if (blocked(t) && Array.isArray(t.dependsOn) && t.dependsOn.length) {
          const depLabels = t.dependsOn.map((id) => `#${stepNumberById.get(id) || id} ${titleById.get(id) || ""}`.trim());
          appendElement(metaRow, "span", "ssc-dep-tag", `After ${depLabels.join(", ")}`);
        } else if (t.checkpointRequired && stLower === "proposed") {
          appendElement(metaRow, "span", "ssc-dep-tag gate", t.permission === "workspace-write" ? "CLI Write Gate" : "Checkpoint");
        }

        // 卡内摘要与详情完全服从宿主权威投影 cardDisplay；旧快照缺失该字段时仅做保守兼容，不推断返工或放行
        const hasHostCardDisplay = Boolean(t.cardDisplay && typeof t.cardDisplay === "object");
        const isReworkCard = Boolean(t.cardDisplay?.isReworkTarget);
        const inlineSummary = hasHostCardDisplay
          ? String(t.cardDisplay.inlineSummary || "")
          : firstNonEmptyLine(t.dispatch?.error || (t.status === "done" ? t.resultSummary : "") || "");
        if (inlineSummary) {
          const sumEl = appendElement(pill, "div", "ssc-summary" + (isReworkCard ? " is-rework" : ""), inlineSummary);
          sumEl.dataset.tip = inlineSummary;
        }

        const detailSections = hasHostCardDisplay && Array.isArray(t.cardDisplay.details)
          ? t.cardDisplay.details
          : [];
        const detailIdentity =
          String(t.cardDisplay?.detailIdentity || "").trim() ||
          `${t.cycleId || cycleId}|${t.cardVersion || ""}|${t.title || ""}|${t.assignee || ""}|${t.artifactId || ""}`;
        const detailKey = `${scopeCyclePrefix}${t.id}|${detailIdentity}`;
        const detailExpanded = detailSections.length > 0 && expandedTaskDetails.has(detailKey);
        const safePanelId = `ssc-detail-${String(t.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`;

        // 只读详情展开控件与投递/状态变更按钮分离，避免发送中状态被误判为暴露可执行动作
        if (detailSections.length > 0) {
          const detailWrap = appendElement(pill, "div", "ssc-detail-wrap");
          const baseToggleLabel = String(t.cardDisplay?.toggleLabel || (isReworkCard ? "View feedback" : "Details"));
          const detailBtnLabel = detailExpanded
            ? baseToggleLabel === "View feedback"
              ? "Hide feedback"
              : "Hide details"
            : baseToggleLabel;
          const detailBtn = appendElement(
            detailWrap,
            "button",
            "ssc-detail-toggle" + (isReworkCard ? " is-rework" : "") + (detailExpanded ? " is-open" : ""),
            detailBtnLabel
          );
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
          if (detailExpanded) {
            const detailPanel = appendElement(detailWrap, "div", "ssc-detail-panel");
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
                appendElement(
                  secWrap,
                  "div",
                  "ssc-detail-trunc",
                  `Truncated at card preview limit (${sec.totalChars} chars total). Use "View plan" for full text.`
                );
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
          }
        }

        const actRow = appendElement(pill, "div", "ssc-actions");
        const isLivePendingDispatch =
          Boolean(t.dispatch) &&
          (t.dispatch.canResolve === false ||
            (t.dispatch.canResolve === undefined && t.dispatch.phase === "pending"));
        const goSpan = document.createElement("button");
        goSpan.type = "button";
        goSpan.className = "dag-go";
        goSpan.dataset.focusId = `step:${t.id}:go`;
        goSpan.textContent = t.dispatch
          ? isLivePendingDispatch
            ? "Sending\u2026"
            : {
                pending: "Check delivery",
                unknown: "Check delivery",
                prefill: "Press Enter",
                "clipboard-fallback": "Paste & send",
                terminal: "Check terminal",
              }[t.dispatch.phase] || "Check delivery"
          : `Send \u2192 ${HARNESS_SHORT[tHarness] || tHarness}`;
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

        if (projPath && !active && !blocked(t)) {
          if (t.dispatch) {
            actRow.appendChild(goSpan);
            if (!isLivePendingDispatch) {
              const sentConfirmBtn = appendElement(actRow, "button", "ssc-act-btn", "Mark sent");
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
              const retryAllowBtn = appendElement(actRow, "button", "ssc-act-btn", "Allow retry");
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
              const approveBtn = appendElement(actRow, "button", "ssc-act-btn primary", "Approve");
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
              const doneBtn = appendElement(actRow, "button", "ssc-act-btn", "Mark done");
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

        if (!actRow.childNodes.length) {
          actRow.remove();
        }
      }
    } else if (activeSquad && Array.isArray(activeSquad.roles) && activeSquad.roles.length > 0) {
      const rosterCols = Math.min(3, Math.max(1, activeSquad.roles.length));
      const rosterGrid = appendElement(deckCard, "div", `squad-pipeline-grid cols-${rosterCols}`);
      activeSquad.roles.forEach((r, idx) => {
        const rHarness = safeHarnessToken(r.harness);
        const card = appendElement(rosterGrid, "article", `squad-step-card is-standing-by harness-${rHarness}`);
        const topRow = appendElement(card, "div", "ssc-top");
        const idLeft = appendElement(topRow, "div", "ssc-id-left");
        appendElement(idLeft, "span", "ssc-step-num", String(idx + 1));
        const well = appendElement(idLeft, "span", `sc-vendor-well ${rHarness}`);
        appendHarnessIcon(well, rHarness);
        appendElement(idLeft, "span", "ssc-harness-lbl", HARNESS_SHORT[rHarness] || rHarness);
        appendElement(
          topRow,
          "span",
          "ssc-ready-tag" + (charter && r.sessionId && r.notified === false ? " pending" : ""),
          charter && r.sessionId && r.notified === false ? "ROLE UPDATED" : "STANDING BY"
        );
        appendElement(card, "div", "ssc-title", r.title);
        if (r.sessionId) {
          const metaRow = appendElement(card, "div", "ssc-meta-row");
          const sessBtn = appendElement(
            metaRow,
            "button",
            "ssc-session-btn",
            `\u2197 ${r.sessionTitle || r.sessionId.slice(0, 10)}`
          );
          sessBtn.type = "button";
          sessBtn.addEventListener("click", () =>
            vscode.postMessage({
              type: "openSession",
              harness: rHarness,
              sessionId: r.sessionId,
              projectPath: projPath,
            })
          );
        }
        if (r.responsibilities) {
          appendElement(card, "div", "ssc-summary", r.responsibilities);
        }
      });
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

    renderSquadInlineDrawer(drawerHost, board, scope);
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
    renderGitRadarPanel(board);
    renderComputePulse(board.computePulse);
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

  // 将文章配图挂载到容器内（支持懒加载，加载报错时自动降级为排版占位图板）
  function mountImage(container, item, eager = false) {
    container.innerHTML = "";
    let source;
    try { source = new URL(item.image); } catch { /* 缺图或相对链接使用本地占位图。 */ }
    if (source?.protocol !== "https:" || source.username || source.password) {
      container.appendChild(createFallbackPlate(item));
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

  // 监听窗口与 Nexus 画布内部滚动事件，同步记录当前模式位置并节流持久化
  const scheduleSaveWelcomeScroll = () => {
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

  window.addEventListener("message", (event) => {
    // VS Code 包装页通过同源 postMessage 转发；API 引导会重写 window.parent，不能用它比对宿主。
    if (event.origin !== window.origin || event.origin === "null" || !event.origin || !event.source) return;
    const msg = event.data;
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
    } else if (msg.type === "squadActionResult") {
      // 严格校验回执归属的项目键、操作类型与动作编号；若属于已切走的后台项目草稿，则按动作编号推进该后台项目基线而不影响当前活跃项目
      const hasProjectScope =
        msg.projectId !== undefined || msg.projectPath !== undefined || msg.projectName !== undefined;
      const resultKey = hasProjectScope
        ? `${msg.projectId || ""}|${msg.projectPath || ""}|${msg.projectName || ""}`
        : "";
      const actionId = String(msg.clientActionId || "");
      const tracked = actionId ? squadUi.pendingActions.get(actionId) : null;
      if (actionId && !tracked) {
        return;
      }
      if (hasProjectScope && tracked && tracked.projectKey !== resultKey) {
        squadUi.pendingActions.delete(actionId);
        return;
      }
      const isCurrentProject = tracked
        ? tracked.projectKey === squadUi.projectKey
        : !hasProjectScope || resultKey === squadUi.projectKey;
      if (!isCurrentProject && !tracked) {
        return;
      }
      if (actionId) {
        squadUi.pendingActions.delete(actionId);
      }
      const targetState = isCurrentProject ? squadUi : squadDraftsByProject.get(tracked.projectKey);
      if (!targetState) {
        return;
      }
      if (msg.action === "savePresetInline" || msg.action === "deletePresetInline") {
        if (msg.ok) {
          if (msg.action === "savePresetInline") {
            const tplEditedSinceSubmit =
              tracked &&
              tracked.templateEditSeq !== undefined &&
              targetState.templateEditSeq !== tracked.templateEditSeq;
            if (!tplEditedSinceSubmit) {
              targetState.templateSaveOpen = false;
              targetState.templateSaveName = "";
            }
          }
          targetState.actionError = "";
        } else {
          targetState.actionError = String(msg.error || "Template action could not be completed.");
        }
        if (isCurrentProject) {
          squadUi.drawerSig = "";
          if (state.mode === "nexus" && state.board) {
            renderStudioDagStrip(state.board);
          }
        }
        return;
      }
      const submittedEditSeq = tracked ? tracked.editSeq : null;
      const submittedBaseRev = tracked ? tracked.baseRevision : null;
      const submittedBaseBoardVer = tracked ? tracked.baseBoardVersion : "";
      if (msg.ok) {
        // 仅使用本次提交回执明确返回的 charterRevision 推进对应项目窗口基线版本；若另一窗口已继续推进更高版本，保留较低基线以触发冲突提示
        const editedAfterSubmit =
          (submittedEditSeq !== null && targetState.draftEditSeq !== submittedEditSeq) ||
          (isCurrentProject && Boolean(squadUi.isComposingInput));
        if (editedAfterSubmit) {
          if (Number.isInteger(msg.charterRevision)) {
            if (targetState.draftBaseRevision === null || targetState.draftBaseRevision === submittedBaseRev) {
              targetState.draftBaseRevision = msg.charterRevision;
            }
            if (targetState.summonBaseRevision === null || targetState.summonBaseRevision === submittedBaseRev) {
              targetState.summonBaseRevision = msg.charterRevision;
            }
          }
          const nextBoardVer = typeof msg.boardVersion === "string" ? msg.boardVersion : "";
          if (
            nextBoardVer &&
            (!targetState.summonBaseBoardVersion || targetState.summonBaseBoardVersion === submittedBaseBoardVer)
          ) {
            targetState.summonBaseBoardVersion = nextBoardVer;
          }
        } else if (msg.action === "summonSquadInline") {
          targetState.summonGoal = "";
          targetState.summonBaseRevision = null;
          targetState.summonBaseBoardVersion = "";
          targetState.draftRoles = null;
          targetState.draftPresetSource = "";
          targetState.draftPresetDigest = "";
          targetState.draftBaseRevision = null;
          targetState.drawer = "";
          targetState.workbenchOpen = false;
        } else if (msg.action === "saveCharterInline") {
          // 仅保存项目编队角色时保留尚未召集的已输入任务目标，并将下次召集默认切到刚保存的项目现役编队
          targetState.summonPresetSelection = "active";
          targetState.summonBaseRevision = null;
          targetState.summonBaseBoardVersion = "";
          targetState.draftRoles = null;
          targetState.draftPresetSource = "";
          targetState.draftPresetDigest = "";
          targetState.draftBaseRevision = null;
          targetState.drawer = "";
          targetState.workbenchOpen = false;
        } else if (msg.action === "clearCharterInline") {
          if (targetState.summonPresetSelection === "active") {
            targetState.summonPresetSelection = "";
          }
          targetState.summonBaseRevision = null;
          targetState.summonBaseBoardVersion = "";
          targetState.draftRoles = null;
          targetState.draftPresetSource = "";
          targetState.draftPresetDigest = "";
          targetState.draftBaseRevision = null;
          targetState.drawer = "";
          targetState.workbenchOpen = false;
        }
        targetState.actionError = "";
        if (isCurrentProject) {
          squadUi.drawerSig = "";
        }
      } else {
        targetState.actionError = String(msg.error || "Squad action could not be completed. Review the latest state.");
        if (isCurrentProject) {
          squadUi.drawerSig = "";
        }
      }
      if (isCurrentProject && state.mode === "nexus" && state.board) {
        renderStudioDagStrip(state.board);
      }
    } else if (msg.type === "switchMode" && msg.mode) {
      setMode(msg.mode === "briefing" ? "briefing" : "nexus");
    } else if (msg.type === "briefingState") {
      state.edition = msg.edition || null;
      state.loading = Boolean(msg.loading);
      refreshBtn.classList.toggle("spinning", state.loading);
      if (state.mode === "briefing") {
        renderBriefing();
        const restoreY = pendingRestoredScrollY > 0 ? pendingRestoredScrollY : scrollByMode.briefing;
        if (restoreY > 0) {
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
  });

  if (state.mode === "briefing") {
    setMode("briefing");
  }
  renderEditionDate();
  vscode.postMessage({ type: "ready" });
})();
