/**
 * Multi-Harness Hub · Orca Prism 主渲染窗口深度耦合层（运行于 Orca Electron 顶层 DOM，无损不碰 React 节点树）
 *
 * 耦合的四大核心表面：
 * 1. 左栏原生耦合 (`[data-sidebar-content-shell]`)：
 *    在 Orca 原生 `Bots / Projects` 位置直接挂载与 VS Code 100% 同源的 `Agent Sessions`
 *    （3D 像素棱镜涌浪、原厂四色矢量图标、精选父子项目树、合并记忆胶囊、实时 Git 文件树），
 *    右下角保留轻量毛玻璃 `⇄` 胶囊按钮（或 `⌥⌘B`），0ms 一键透视原生 Orca `Bots / Worktrees`。
 * 2. 顶栏与中栏舞台耦合 (`[data-app-page-column]` / `[data-workspace-shell-content]`)：
 *    在 Orca 顶栏停靠 `[✦ Nexus · 2/2 | Briefing]` 毛玻璃胶囊（支持 `⌥⌘H`），点击后在宽阔中栏直接铺开
 *    `Nexus & Workflow` 可视化工作流看板与 `Global AI Briefing ("Still waters run deep.")`；
 *    只要用户在左栏点击项目、对话、终端或文件，自动收起中栏看板并露出底层实时智能体终端/代码编辑器。
 * 3. 全窗口居中毛玻璃模态框 (`#mhh-orca-top-modal-root`)：
 *    接管窄宽度左栏委托的 `Merged Memory`、`Omni Search (⌥⌘P)`、`SHARED_MEMORY.md`、工作流派发等浮层，
 *    在整个 Orca 主窗口正中央宽幅（680px）渲染。
 * 4. 光学毛玻璃质感增强与内部子代理噪音净化：
 *    为 Orca 外壳注入克制细腻的 Liquid Glass 光学边线，并在原生主页自动隐藏 `nesting_depth > 0`
 *    内部 `invoke_subagent` 子代理记录（彻底消除 `Unknown location (13)` 杂乱列表，不删本地文件）。
 */
(function () {
  "use strict";

  const cfg = window.__MHH_ORCA_PRISM_CONFIG__;
  if (!cfg || !cfg.gatewayOrigin || !cfg.token) return;

  if (
    window.__MHH_ORCA_PRISM_ACTIVE__ === cfg.token &&
    document.getElementById("mhh-orca-prism-style") &&
    (document.getElementById("mhh-orca-native-convs")?.isConnected ||
      !document.querySelector("[data-sidebar-content-shell]"))
  ) {
    return;
  }

  if (typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function") {
    try {
      window.__MHH_ORCA_PRISM_TEARDOWN__();
    } catch {}
  }

  // 彻底清理可能由旧版本残留的同前缀耦合节点，确保新实例永远唯一且在最前层
  for (const orphan of document.querySelectorAll('[id^="mhh-orca-"]')) {
    try {
      orphan.remove();
    } catch {}
  }

  window.__MHH_ORCA_PRISM_ACTIVE__ = cfg.token;

  const ORIGIN = String(cfg.gatewayOrigin).replace(/\/+$/, "");
  const TOKEN = String(cfg.token);
  const subagentPrefixes = new Set(
    (Array.isArray(cfg.subagentPrefixes) ? cfg.subagentPrefixes : []).map((s) => String(s).toLowerCase())
  );

  let disposed = false;
  let peekNativeSidebar = false;
  let centerDeckOpen = false;
  let activeCenterTab = "nexus";
  let oemUid = 0;

  function detectColorScheme() {
    const cl = document.documentElement?.classList;
    if (cl?.contains("light")) return "light";
    if (cl?.contains("dark")) return "dark";
    return window.matchMedia?.("(prefers-color-scheme: light)")?.matches ? "light" : "dark";
  }

  // 原厂矢量品牌图标（与 VS Code 及面板内联保持 100% 一致）
  function buildOemBrandSvg(harness) {
    if (harness === "codex") {
      return `<svg class="mhh-oem-svg" viewBox="0 0 24 24" fill="#10A37F" aria-hidden="true"><path fill="#10A37F" d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`;
    }
    if (harness === "claude") {
      return `<svg class="mhh-oem-svg" viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`;
    }
    const uid = ++oemUid;
    const d =
      "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
    return (
      `<svg class="mhh-oem-svg" viewBox="0 0 113 113" fill="none" aria-hidden="true">` +
      `<defs>` +
      `<linearGradient id="pAgyB_${uid}" x1="56" y1="18" x2="56" y2="96" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F6A828"/><stop offset="36%" stop-color="#4AA3F8"/><stop offset="100%" stop-color="#2B88FF"/>` +
      `</linearGradient>` +
      `<radialGradient id="pAgyR_${uid}" cx="70" cy="24" r="38" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F3533E" stop-opacity="0.96"/><stop offset="55%" stop-color="#C875A8" stop-opacity="0.48"/><stop offset="100%" stop-color="#3C9CF9" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<radialGradient id="pAgyG_${uid}" cx="36" cy="36" r="34" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#46BA77" stop-opacity="0.92"/><stop offset="60%" stop-color="#45AEBE" stop-opacity="0.45"/><stop offset="100%" stop-color="#3A9CFB" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>` +
      `<path d="${d}" fill="url(#pAgyB_${uid})"/><path d="${d}" fill="url(#pAgyR_${uid})"/><path d="${d}" fill="url(#pAgyG_${uid})"/>` +
      `</svg>`
    );
  }

  // 注入 Liquid Glass 宿主光学样式表
  const styleEl = document.createElement("style");
  styleEl.id = "mhh-orca-prism-style";
  styleEl.textContent = `
    /* 原生 Orca 左栏直融 3D 像素棱镜涌浪与呼吸指示灯（零 iframe 遮挡、零切换按钮，直接附着于原生 Worktree 卡片） */
    #mhh-orca-center-frame {
      width: 100%;
      height: 100%;
      flex: 1 1 auto;
      border: 0;
      display: block;
      background: transparent;
    }
    .mhh-native-prism-fx {
      position: absolute;
      inset: 0;
      z-index: 0;
      border-radius: inherit;
      overflow: hidden;
      pointer-events: none;
    }
    .mhh-native-prism-fx > canvas.pixel-prism-canvas {
      width: 100%;
      height: 100%;
      display: block;
      border-radius: inherit;
      pointer-events: none;
    }
    [data-worktree-card-surface="true"].mhh-has-prism-wave {
      position: relative !important;
      isolation: isolate;
      border-color: rgba(96, 165, 250, 0.42) !important;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.72) !important;
    }
    html.dark [data-worktree-card-surface="true"].mhh-has-prism-wave {
      border-color: rgba(147, 197, 253, 0.42) !important;
      box-shadow: 0 5px 16px rgba(15, 23, 42, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.22) !important;
    }
    [data-worktree-card-surface="true"].mhh-has-prism-wave > :not(.mhh-native-prism-fx) {
      position: relative;
      z-index: 1;
    }
    html.dark [data-worktree-card-surface="true"].mhh-has-prism-wave [data-worktree-title-inline-rename] {
      color: #f8fbff !important;
      font-weight: 600 !important;
      text-shadow: 0 1px 2px rgba(7, 14, 32, 0.52);
    }
    html.light [data-worktree-card-surface="true"].mhh-has-prism-wave [data-worktree-title-inline-rename] {
      color: #0f1c38 !important;
      font-weight: 600 !important;
    }

    /* 原生项目标题行右侧内联呼吸灯、多模型原厂微标与 Git ±N 统计胶囊 */
    .mhh-repo-hub-badges {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-left: auto;
      padding: 1px 6px;
      height: 18px;
      border-radius: 999px;
      background: rgba(69, 104, 230, 0.08);
      border: 1px solid rgba(69, 104, 230, 0.16);
      font: 550 10px/1 "SF Mono", "JetBrains Mono", -apple-system, system-ui, sans-serif;
      color: rgba(30, 48, 86, 0.82);
      flex-shrink: 0;
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    html.dark .mhh-repo-hub-badges {
      background: rgba(136, 166, 240, 0.11);
      border-color: rgba(136, 166, 240, 0.2);
      color: rgba(219, 232, 254, 0.88);
    }
    .mhh-repo-hub-badges:hover {
      background: rgba(69, 104, 230, 0.18);
      border-color: rgba(69, 104, 230, 0.38);
    }
    .mhh-repo-hub-badges .mhh-oem-svg {
      width: 10.5px;
      height: 10.5px;
      display: block;
    }
    .mhh-git-delta {
      color: #3b68e8;
      font-weight: 650;
    }
    html.dark .mhh-git-delta {
      color: #8ab4ff;
    }
    .mhh-breath-dot {
      width: 6.5px;
      height: 6.5px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #3b82f6;
    }
    .mhh-breath-dot.is-running {
      background: #10b981;
      animation: mhhBreathRun 1.85s ease-in-out infinite;
    }
    .mhh-breath-dot.is-needs-you {
      background: #f59e0b;
      animation: mhhBreathWarn 1.6s ease-in-out infinite;
    }
    .mhh-breath-dot.is-unread {
      background: #3b82f6;
      box-shadow: 0 0 6px rgba(59, 130, 246, 0.65);
    }
    @keyframes mhhBreathRun {
      0%, 100% { transform: scale(0.92); box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.62); }
      55% { transform: scale(1.12); box-shadow: 0 0 0 5px rgba(16, 185, 129, 0); }
    }
    @keyframes mhhBreathWarn {
      0%, 100% { transform: scale(0.95); box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.68); }
      55% { transform: scale(1.15); box-shadow: 0 0 0 5px rgba(245, 158, 11, 0); }
    }

    /* 原生左栏底部分段：跨模型历史对话区（与 Orca 原生 Bots / 项目 样式同构，无 iframe） */
    #mhh-orca-native-convs {
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
      max-height: 44%;
      border-top: 1px solid var(--worktree-sidebar-section-divider, rgba(128, 146, 180, 0.16));
      background: var(--worktree-sidebar, transparent);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
      user-select: none;
    }
    #mhh-orca-native-convs.is-collapsed {
      max-height: 32px;
      overflow: hidden;
    }
    .mhh-nc-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 32px;
      padding: 0 8px 0 14px;
      flex-shrink: 0;
      gap: 6px;
    }
    .mhh-nc-title-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--muted-foreground, rgba(140, 155, 182, 0.88));
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .mhh-nc-title-btn:hover {
      color: var(--foreground, inherit);
    }
    .mhh-nc-filters {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .mhh-nc-chip {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      height: 19px;
      padding: 0 6px;
      border-radius: 5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted-foreground, rgba(140, 155, 182, 0.82));
      font-size: 10.5px;
      font-weight: 550;
      cursor: pointer;
    }
    .mhh-nc-chip:hover {
      background: rgba(128, 146, 180, 0.12);
    }
    .mhh-nc-chip.is-active {
      background: rgba(69, 104, 230, 0.14);
      border-color: rgba(69, 104, 230, 0.28);
      color: var(--foreground, inherit);
    }
    .mhh-nc-chip .mhh-oem-svg {
      width: 11px;
      height: 11px;
    }
    .mhh-nc-list {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 2px 6px 8px 8px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .mhh-nc-row {
      position: relative;
      isolation: isolate;
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid transparent;
      cursor: pointer;
      overflow: hidden;
      transition: background 0.13s ease, border-color 0.13s ease;
    }
    .mhh-nc-row:hover {
      background: rgba(128, 146, 180, 0.1);
    }
    .mhh-nc-row.is-active {
      border-color: rgba(96, 165, 250, 0.44);
      box-shadow: 0 4px 12px rgba(37, 99, 235, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.65);
    }
    html.dark .mhh-nc-row.is-active {
      border-color: rgba(147, 197, 253, 0.42);
      box-shadow: 0 4px 14px rgba(10, 18, 36, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.2);
    }
    .mhh-nc-row > :not(.mhh-native-prism-fx) {
      position: relative;
      z-index: 1;
    }
    .mhh-nc-icon {
      width: 14px;
      height: 14px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mhh-nc-icon .mhh-oem-svg {
      width: 13.5px;
      height: 13.5px;
    }
    .mhh-nc-main {
      min-width: 0;
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .mhh-nc-row-title {
      font-size: 12.5px;
      font-weight: 520;
      line-height: 1.25;
      color: var(--foreground, inherit);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    html.dark .mhh-nc-row.is-active .mhh-nc-row-title {
      color: #f8fbff;
      font-weight: 600;
      text-shadow: 0 1px 2px rgba(8, 15, 32, 0.52);
    }
    .mhh-nc-row-sub {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      line-height: 1.2;
      color: var(--muted-foreground, rgba(140, 155, 182, 0.78));
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    html.dark .mhh-nc-row.is-active .mhh-nc-row-sub {
      color: rgba(235, 244, 255, 0.88);
    }
    .mhh-nc-mem-btn {
      height: 17px;
      padding: 0 5px;
      border-radius: 4px;
      border: 1px solid rgba(136, 166, 240, 0.3);
      background: rgba(69, 104, 230, 0.14);
      color: inherit;
      font-size: 9.5px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
    }
    .mhh-nc-mem-btn:hover {
      background: rgba(69, 104, 230, 0.28);
    }

    /* 顶栏 Liquid Glass 指挥舱胶囊（Nexus & Workflow | Global AI Briefing） */
    #mhh-orca-topbar-pill {
      position: fixed;
      top: 6px;
      right: 104px;
      z-index: 88;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      height: 26px;
      padding: 2px 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.78);
      border: 1px solid rgba(69, 104, 230, 0.2);
      box-shadow: 0 4px 14px rgba(27, 38, 59, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.82);
      backdrop-filter: blur(14px) saturate(165%);
      -webkit-backdrop-filter: blur(14px) saturate(165%);
      -webkit-app-region: no-drag;
      app-region: no-drag;
      user-select: none;
    }
    html.dark #mhh-orca-topbar-pill {
      background: rgba(24, 29, 39, 0.82);
      border-color: rgba(136, 166, 240, 0.24);
      box-shadow: 0 5px 16px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.07);
    }
    .mhh-pill-seg {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 20px;
      padding: 0 8px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: rgba(27, 38, 59, 0.82);
      font: 550 11px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
      cursor: pointer;
      transition: background 0.14s ease, color 0.14s ease;
    }
    html.dark .mhh-pill-seg {
      color: rgba(230, 236, 247, 0.86);
    }
    .mhh-pill-seg:hover {
      background: rgba(69, 104, 230, 0.1);
    }
    html.dark .mhh-pill-seg:hover {
      background: rgba(136, 166, 240, 0.14);
    }
    .mhh-pill-seg.is-active {
      background: linear-gradient(135deg, rgba(69, 104, 230, 0.17), rgba(43, 136, 255, 0.12));
      color: #2f54d8;
      font-weight: 620;
    }
    html.dark .mhh-pill-seg.is-active {
      background: linear-gradient(135deg, rgba(136, 166, 240, 0.24), rgba(74, 163, 248, 0.18));
      color: #b7cbff;
    }
    .mhh-pill-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 15px;
      padding: 0 5px;
      border-radius: 999px;
      font-size: 9.5px;
      font-weight: 650;
      background: rgba(69, 104, 230, 0.14);
      color: #3659dc;
    }
    html.dark .mhh-pill-badge {
      background: rgba(136, 166, 240, 0.2);
      color: #a8c1ff;
    }
    .mhh-pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #4568e6;
      box-shadow: 0 0 0 0 rgba(69, 104, 230, 0.55);
      animation: mhhPulseDot 2.1s infinite;
    }
    .mhh-pill-dot.is-live {
      background: #10a37f;
      box-shadow: 0 0 0 0 rgba(16, 163, 127, 0.6);
    }
    @keyframes mhhPulseDot {
      0% { box-shadow: 0 0 0 0 rgba(69, 104, 230, 0.48); }
      70% { box-shadow: 0 0 0 6px rgba(69, 104, 230, 0); }
      100% { box-shadow: 0 0 0 0 rgba(69, 104, 230, 0); }
    }
    .mhh-pill-sep {
      width: 1px;
      height: 12px;
      background: rgba(120, 138, 172, 0.26);
    }

    /* 中栏主舞台深度耦合层（保留顶部 --app-header-height 原生窗口拖拽条，填满整个中栏工作区） */
    #mhh-orca-center-deck {
      position: absolute;
      top: var(--app-header-height, 38px);
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 44;
      display: flex;
      flex-direction: column;
      background: var(--editor-surface, var(--background, #f8faff));
      border-top: 1px solid rgba(120, 142, 185, 0.16);
      overflow: hidden;
    }
    html.dark #mhh-orca-center-deck {
      background: var(--editor-surface, var(--background, #15181e));
      border-top-color: rgba(136, 166, 240, 0.14);
    }
    #mhh-orca-center-deck[hidden] {
      display: none !important;
    }

    /* 中栏历史对话与关联文件原生视图（与 Orca 原生 Chat UI 同构：展示完整历史气泡、关联文件直跳芯片与底部续聊输入框） */
    #mhh-orca-thread-inspector {
      position: absolute;
      top: var(--app-header-height, 38px);
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 43;
      display: flex;
      flex-direction: column;
      background: var(--editor-surface, var(--background, #f9fbff));
      color: var(--foreground, #1b263b);
      border-top: 1px solid rgba(120, 142, 185, 0.16);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
      overflow: hidden;
    }
    html.dark #mhh-orca-thread-inspector {
      background: var(--editor-surface, var(--background, #15181e));
      color: var(--foreground, #e6ebf3);
      border-top-color: rgba(136, 166, 240, 0.14);
    }
    #mhh-orca-thread-inspector[hidden] {
      display: none !important;
    }
    .mhh-ti-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 18px;
      border-bottom: 1px solid rgba(128, 146, 180, 0.16);
      background: rgba(255, 255, 255, 0.55);
      backdrop-filter: blur(12px);
      flex-shrink: 0;
    }
    html.dark .mhh-ti-header {
      background: rgba(22, 26, 34, 0.65);
    }
    .mhh-ti-title-wrap {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }
    .mhh-ti-title {
      font-size: 13.5px;
      font-weight: 650;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-ti-meta {
      font-size: 11px;
      opacity: 0.66;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mhh-ti-hdr-actions {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-shrink: 0;
    }
    .mhh-ti-files-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 18px;
      border-bottom: 1px solid rgba(128, 146, 180, 0.13);
      overflow-x: auto;
      flex-shrink: 0;
    }
    .mhh-ti-files-lbl {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      opacity: 0.58;
      margin-right: 4px;
      flex-shrink: 0;
    }
    .mhh-ti-file-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 23px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid rgba(69, 104, 230, 0.24);
      background: rgba(69, 104, 230, 0.08);
      color: inherit;
      font: 500 11.5px/1 "SF Mono", "JetBrains Mono", Menlo, monospace;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .mhh-ti-file-chip:hover {
      background: rgba(69, 104, 230, 0.18);
      border-color: rgba(69, 104, 230, 0.48);
    }
    .mhh-ti-stream {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 18px 24px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .mhh-ti-turn {
      max-width: 820px;
      width: 100%;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mhh-ti-turn.is-user {
      align-items: flex-end;
    }
    .mhh-ti-role {
      font-size: 10.5px;
      font-weight: 600;
      opacity: 0.56;
      padding: 0 4px;
    }
    .mhh-ti-bubble {
      padding: 11px 15px;
      border-radius: 13px;
      font-size: 13px;
      line-height: 1.58;
      white-space: pre-wrap;
      word-break: break-word;
      border: 1px solid rgba(128, 146, 180, 0.18);
      background: rgba(255, 255, 255, 0.78);
    }
    html.dark .mhh-ti-bubble {
      background: rgba(27, 32, 42, 0.85);
      border-color: rgba(136, 166, 240, 0.16);
    }
    .mhh-ti-turn.is-user .mhh-ti-bubble {
      max-width: 82%;
      background: linear-gradient(135deg, rgba(69, 104, 230, 0.14), rgba(45, 132, 244, 0.1));
      border-color: rgba(69, 104, 230, 0.3);
    }
    html.dark .mhh-ti-turn.is-user .mhh-ti-bubble {
      background: linear-gradient(135deg, rgba(69, 104, 230, 0.26), rgba(45, 132, 244, 0.18));
      border-color: rgba(136, 166, 240, 0.34);
    }
    .mhh-ti-code {
      margin: 8px 0;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.06);
      border: 1px solid rgba(128, 146, 180, 0.2);
      font: 11.5px/1.5 "SF Mono", "JetBrains Mono", Menlo, monospace;
      overflow-x: auto;
      white-space: pre;
    }
    html.dark .mhh-ti-code {
      background: rgba(10, 13, 20, 0.56);
    }
    .mhh-ti-composer {
      padding: 12px 24px 16px;
      border-top: 1px solid rgba(128, 146, 180, 0.15);
      background: rgba(255, 255, 255, 0.62);
      backdrop-filter: blur(12px);
      flex-shrink: 0;
    }
    html.dark .mhh-ti-composer {
      background: rgba(20, 24, 31, 0.78);
    }
    .mhh-ti-composer-box {
      max-width: 820px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .mhh-ti-input {
      flex: 1 1 auto;
      height: 36px;
      padding: 0 13px;
      border-radius: 10px;
      border: 1px solid rgba(128, 146, 180, 0.3);
      background: rgba(255, 255, 255, 0.85);
      color: inherit;
      font-size: 12.5px;
      outline: none;
    }
    html.dark .mhh-ti-input {
      background: rgba(28, 33, 44, 0.9);
    }
    .mhh-ti-input:focus {
      border-color: rgba(69, 104, 230, 0.65);
    }

    /* 全窗口居中毛玻璃模态框与全局轻提示 */
    #mhh-orca-top-modal-root {
      position: fixed;
      inset: 0;
      z-index: 9998;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: rgba(14, 20, 32, 0.42);
      backdrop-filter: blur(12px) saturate(145%);
      -webkit-backdrop-filter: blur(12px) saturate(145%);
    }
    #mhh-orca-top-modal-root[hidden] {
      display: none !important;
    }
    .mhh-top-sheet {
      width: min(680px, 92vw);
      max-height: min(82vh, 720px);
      display: flex;
      flex-direction: column;
      border-radius: 16px;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.94);
      color: #1b263b;
      border: 1px solid rgba(69, 104, 230, 0.24);
      box-shadow: 0 24px 64px rgba(15, 23, 42, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
    }
    html.dark .mhh-top-sheet {
      background: rgba(24, 28, 37, 0.95);
      color: #e6ebf3;
      border-color: rgba(136, 166, 240, 0.26);
      box-shadow: 0 28px 72px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }
    .mhh-top-hdr {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 15px 18px 12px;
      border-bottom: 1px solid rgba(128, 146, 180, 0.18);
    }
    .mhh-top-title {
      margin: 0;
      font-size: 14.5px;
      font-weight: 650;
      line-height: 1.3;
    }
    .mhh-top-sub {
      margin-top: 3px;
      font-size: 11.5px;
      opacity: 0.72;
      word-break: break-all;
    }
    .mhh-top-esc {
      height: 24px;
      padding: 0 8px;
      border-radius: 6px;
      border: 1px solid rgba(128, 146, 180, 0.28);
      background: transparent;
      color: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .mhh-top-body {
      padding: 14px 18px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .mhh-top-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      padding: 11px 18px 14px;
      border-top: 1px solid rgba(128, 146, 180, 0.18);
    }
    .mhh-top-btn {
      height: 30px;
      padding: 0 13px;
      border-radius: 8px;
      border: 1px solid rgba(128, 146, 180, 0.3);
      background: rgba(128, 146, 180, 0.1);
      color: inherit;
      font-size: 12px;
      font-weight: 550;
      cursor: pointer;
    }
    .mhh-top-btn.primary {
      background: linear-gradient(135deg, #4568e6, #2d84f4);
      border-color: rgba(69, 104, 230, 0.8);
      color: #ffffff;
    }
    .mhh-top-btn.ghost {
      background: transparent;
    }
    .mhh-top-input, .mhh-top-select, .mhh-top-textarea {
      border-radius: 8px;
      border: 1px solid rgba(128, 146, 180, 0.32);
      background: rgba(128, 146, 180, 0.08);
      color: inherit;
      font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
      padding: 7px 10px;
      outline: none;
    }
    .mhh-top-textarea {
      min-height: 170px;
      font-family: "SF Mono", "JetBrains Mono", Menlo, monospace;
      font-size: 11.5px;
      resize: vertical;
    }
    .mhh-top-pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 9px;
      background: rgba(128, 146, 180, 0.09);
      border: 1px solid rgba(128, 146, 180, 0.18);
      font: 11.5px/1.5 "SF Mono", "JetBrains Mono", Menlo, monospace;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 300px;
      overflow-y: auto;
    }
    .mhh-top-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 320px;
      overflow-y: auto;
    }
    .mhh-top-row-btn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      width: 100%;
      padding: 8px 11px;
      border-radius: 9px;
      border: 1px solid rgba(128, 146, 180, 0.22);
      background: rgba(128, 146, 180, 0.06);
      color: inherit;
      text-align: left;
      font-size: 12.5px;
      cursor: pointer;
    }
    .mhh-top-row-btn:hover {
      border-color: rgba(69, 104, 230, 0.5);
      background: rgba(69, 104, 230, 0.1);
    }
    .mhh-top-row-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      font-weight: 550;
    }
    .mhh-top-row-meta {
      font-size: 11px;
      opacity: 0.68;
      flex-shrink: 0;
    }
    .mhh-oem-wrap {
      display: inline-flex;
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }
    .mhh-oem-svg {
      width: 100%;
      height: 100%;
    }
    .mhh-mm-members {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .mhh-mm-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      background: rgba(69, 104, 230, 0.1);
      border: 1px solid rgba(69, 104, 230, 0.22);
    }
    .mhh-mm-card {
      padding: 9px 11px;
      border-radius: 9px;
      border: 1px solid rgba(128, 146, 180, 0.2);
      background: rgba(128, 146, 180, 0.06);
    }
    .mhh-mm-card.is-pinned {
      border-color: rgba(69, 104, 230, 0.36);
      background: rgba(69, 104, 230, 0.08);
    }
    .mhh-mm-tag {
      display: inline-block;
      font-size: 9.5px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      background: rgba(69, 104, 230, 0.16);
      margin-right: 6px;
      margin-bottom: 4px;
    }
    #mhh-orca-toast-host {
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 9999;
      display: flex;
      flex-direction: column;
      gap: 7px;
      pointer-events: none;
    }
    .mhh-top-toast {
      padding: 8px 13px;
      border-radius: 10px;
      font: 550 12px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
      background: rgba(25, 32, 48, 0.9);
      color: #f4f7ff;
      border: 1px solid rgba(136, 166, 240, 0.3);
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(12px);
    }
  `;
  document.head.appendChild(styleEl);

  // ---- 实心从右向左渐变 + 60fps 破碎棱镜 3D 像素涌浪渲染引擎（与 VS Code 100% 同源，直接渲染于 Orca 原生侧边栏卡片之上） ----
  const PIXEL_PRISM_PALETTES = {
    light: {
      antigravity: {
        bgStops: [
          [0.0, "rgba(30, 74, 212, 0.78)"],
          [0.28, "rgba(59, 130, 246, 0.70)"],
          [0.56, "rgba(132, 192, 254, 0.68)"],
          [0.80, "rgba(214, 235, 255, 0.82)"],
          [1.0, "rgba(255, 255, 255, 0.96)"],
        ],
        ramp: [
          [37, 99, 235],
          [72, 148, 250],
          [147, 202, 255],
          [224, 240, 255],
          [255, 255, 255],
        ],
        extrude: [
          [17, 40, 128],
          [29, 78, 216],
          [59, 130, 246],
          [116, 174, 246],
        ],
        specular: [255, 255, 255],
      },
      codex: {
        bgStops: [
          [0.0, "rgba(4, 120, 87, 0.78)"],
          [0.28, "rgba(16, 185, 129, 0.70)"],
          [0.56, "rgba(94, 226, 178, 0.68)"],
          [0.80, "rgba(204, 248, 228, 0.82)"],
          [1.0, "rgba(255, 255, 255, 0.96)"],
        ],
        ramp: [
          [5, 150, 105],
          [34, 202, 146],
          [124, 236, 194],
          [214, 251, 234],
          [255, 255, 255],
        ],
        extrude: [
          [4, 78, 56],
          [4, 120, 87],
          [16, 185, 129],
          [74, 204, 160],
        ],
        specular: [255, 255, 255],
      },
      claude: {
        bgStops: [
          [0.0, "rgba(104, 36, 212, 0.78)"],
          [0.28, "rgba(139, 92, 246, 0.70)"],
          [0.56, "rgba(184, 158, 253, 0.68)"],
          [0.80, "rgba(232, 224, 255, 0.82)"],
          [1.0, "rgba(255, 255, 255, 0.96)"],
        ],
        ramp: [
          [124, 58, 237],
          [156, 114, 250],
          [198, 180, 254],
          [238, 232, 255],
          [255, 255, 255],
        ],
        extrude: [
          [66, 20, 142],
          [109, 40, 217],
          [139, 92, 246],
          [174, 148, 244],
        ],
        specular: [255, 255, 255],
      },
      collab: {
        bgStops: [
          [0.0, "rgba(30, 74, 212, 0.76)"],
          [0.34, "rgba(16, 185, 129, 0.68)"],
          [0.64, "rgba(167, 139, 250, 0.66)"],
          [0.84, "rgba(224, 238, 255, 0.84)"],
          [1.0, "rgba(255, 255, 255, 0.96)"],
        ],
        ramp: [
          [37, 99, 235],
          [16, 185, 129],
          [139, 92, 246],
          [224, 240, 255],
          [255, 255, 255],
        ],
        extrude: [
          [20, 52, 152],
          [5, 140, 98],
          [109, 40, 217],
          [124, 178, 244],
        ],
        specular: [255, 255, 255],
      },
    },
    dark: {
      antigravity: {
        bgStops: [
          [0.0, "rgba(23, 58, 168, 0.86)"],
          [0.34, "rgba(37, 99, 235, 0.72)"],
          [0.66, "rgba(76, 148, 246, 0.50)"],
          [0.88, "rgba(147, 197, 253, 0.30)"],
          [1.0, "rgba(224, 242, 254, 0.20)"],
        ],
        ramp: [
          [37, 99, 235],
          [68, 138, 248],
          [122, 184, 253],
          [191, 224, 255],
          [242, 250, 255],
        ],
        extrude: [
          [8, 20, 68],
          [15, 40, 118],
          [26, 68, 172],
          [52, 110, 206],
        ],
        specular: [242, 250, 255],
      },
      codex: {
        bgStops: [
          [0.0, "rgba(4, 102, 74, 0.86)"],
          [0.34, "rgba(5, 150, 105, 0.72)"],
          [0.66, "rgba(38, 198, 142, 0.50)"],
          [0.88, "rgba(134, 236, 192, 0.30)"],
          [1.0, "rgba(220, 252, 236, 0.20)"],
        ],
        ramp: [
          [5, 150, 105],
          [28, 192, 136],
          [92, 226, 178],
          [176, 245, 216],
          [238, 253, 246],
        ],
        extrude: [
          [2, 38, 28],
          [4, 74, 52],
          [6, 116, 82],
          [28, 158, 114],
        ],
        specular: [240, 253, 246],
      },
      claude: {
        bgStops: [
          [0.0, "rgba(82, 28, 172, 0.86)"],
          [0.34, "rgba(124, 58, 237, 0.72)"],
          [0.66, "rgba(158, 118, 248, 0.50)"],
          [0.88, "rgba(206, 190, 254, 0.30)"],
          [1.0, "rgba(243, 238, 255, 0.20)"],
        ],
        ramp: [
          [109, 40, 217],
          [142, 96, 246],
          [180, 152, 252],
          [221, 210, 255],
          [248, 245, 255],
        ],
        extrude: [
          [28, 8, 68],
          [58, 18, 128],
          [88, 38, 184],
          [126, 90, 216],
        ],
        specular: [250, 247, 255],
      },
      collab: {
        bgStops: [
          [0.0, "rgba(29, 78, 216, 0.84)"],
          [0.36, "rgba(5, 150, 105, 0.70)"],
          [0.68, "rgba(124, 58, 237, 0.50)"],
          [0.88, "rgba(176, 216, 254, 0.30)"],
          [1.0, "rgba(240, 248, 255, 0.20)"],
        ],
        ramp: [
          [37, 99, 235],
          [16, 185, 129],
          [142, 96, 246],
          [196, 226, 254],
          [246, 250, 255],
        ],
        extrude: [
          [12, 32, 96],
          [4, 78, 56],
          [64, 22, 138],
          [88, 144, 216],
        ],
        specular: [248, 250, 255],
      },
    },
  };

  const PRISM_ALPHA_LEVELS = 14;
  const PRISM_TONE_STEPS = 12;
  const prismLutCache = new Map();
  const prismBuckets = { tiles: [], extrude: [], spec: [] };
  let pixelPrismRafId = 0;
  let pixelPrismLastDrawAt = 0;

  const PRISM_NOISE_VAL = (() => {
    const arr = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      let h = Math.imul(i + 0x9e3779b9, 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      h = (h ^ (h >>> 16)) >>> 0;
      arr[i] = (h & 0xffff) / 65535;
    }
    return arr;
  })();

  function prismValueNoise2D(x, y) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const x0 = xi & 255;
    const x1 = (xi + 1) & 255;
    const y0 = Math.imul(yi & 255, 57) & 255;
    const y1 = Math.imul((yi + 1) & 255, 57) & 255;
    const v00 = PRISM_NOISE_VAL[(x0 + y0) & 255];
    const v10 = PRISM_NOISE_VAL[(x1 + y0) & 255];
    const v01 = PRISM_NOISE_VAL[(x0 + y1) & 255];
    const v11 = PRISM_NOISE_VAL[(x1 + y1) & 255];
    const a = v00 + (v10 - v00) * u;
    const b = v01 + (v11 - v01) * u;
    return a + (b - a) * v;
  }

  function sampleColorRamp(stops, t) {
    const clamped = Math.min(1, Math.max(0, t));
    const maxIdx = stops.length - 1;
    const pos = clamped * maxIdx;
    const i0 = Math.min(maxIdx, pos | 0);
    const i1 = Math.min(maxIdx, i0 + 1);
    const f = pos - i0;
    const a = stops[i0];
    const b = stops[i1];
    return [
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f),
    ];
  }

  function buildCollabPalette(modeMap, themeKey, isLight) {
    if (typeof themeKey !== "string" || !themeKey.startsWith("collab:")) return null;
    const members = themeKey
      .slice(7)
      .split("+")
      .filter((h) => modeMap[h] && h !== "collab");
    if (members.length < 2) return null;
    const tracks = members.map((h) => modeMap[h]);
    const bgStops = [];
    const mLen = members.length;
    for (let idx = 0; idx < mLen; idx++) {
      const rgb = modeMap[members[idx]].ramp[0];
      const pos = (idx / mLen) * 0.62;
      const alpha = isLight ? 0.74 - idx * 0.05 : 0.8 - idx * 0.12;
      bgStops.push([Number(pos.toFixed(3)), `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(2)})`]);
    }
    const lastLightRgb = modeMap[members[mLen - 1]].ramp[2];
    bgStops.push([
      0.82,
      isLight
        ? `rgba(${lastLightRgb[0]}, ${lastLightRgb[1]}, ${lastLightRgb[2]}, 0.78)`
        : `rgba(${lastLightRgb[0]}, ${lastLightRgb[1]}, ${lastLightRgb[2]}, 0.30)`,
    ]);
    bgStops.push([1.0, isLight ? "rgba(255, 255, 255, 0.96)" : "rgba(240, 248, 255, 0.18)"]);
    return { tracks, bgStops, specular: modeMap.collab.specular };
  }

  function getPrismLut(isLight, themeKey) {
    const key = (isLight ? "L:" : "D:") + themeKey;
    const hit = prismLutCache.get(key);
    if (hit) return hit;
    const modeMap = isLight ? PIXEL_PRISM_PALETTES.light : PIXEL_PRISM_PALETTES.dark;
    const collabPal = buildCollabPalette(modeMap, themeKey, isLight);
    const singlePal = modeMap[themeKey] || modeMap.antigravity;
    const tracks = collabPal ? collabPal.tracks : [singlePal];
    const bgStops = collabPal ? collabPal.bgStops : singlePal.bgStops;
    const T = PRISM_TONE_STEPS;
    const L = PRISM_ALPHA_LEVELS;
    const tLen = tracks.length;
    const aMin = isLight ? 0.1 : 0.08;
    const aSpan = isLight ? 0.86 : 0.82;
    const facetStyles = [];
    const extrudeStyles = [];
    for (let tr = 0; tr < tLen; tr++) {
      const pal = tracks[tr];
      for (let ti = 0; ti < T; ti++) {
        const toneT = ti / (T - 1);
        const rgb = sampleColorRamp(pal.ramp, toneT);
        const exRgb = sampleColorRamp(pal.extrude, toneT * 0.92);
        const exA = isLight ? 0.48 - toneT * 0.14 : 0.64 - toneT * 0.26;
        extrudeStyles.push(`rgba(${exRgb[0]},${exRgb[1]},${exRgb[2]},${exA.toFixed(3)})`);
        const arr = [];
        for (let lv = 0; lv < L; lv++) {
          const frac = Math.pow((lv + 0.65) / L, 0.88);
          const a = Math.min(0.96, aMin + frac * aSpan);
          arr.push(`rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a.toFixed(3)})`);
        }
        facetStyles.push(arr);
      }
    }
    const sp = (collabPal || singlePal).specular;
    const specStyles = [];
    for (let lv = 0; lv < L; lv++) {
      const a = Math.min(0.94, (isLight ? 0.4 : 0.3) + ((lv + 1) / L) * 0.5);
      specStyles.push(`rgba(${sp[0]},${sp[1]},${sp[2]},${a.toFixed(3)})`);
    }
    const lut = { bgStops, facetStyles, extrudeStyles, specStyles, tLen, bucketCount: tLen * T * L };
    prismLutCache.set(key, lut);
    return lut;
  }

  function ensurePrismGeometry(cv) {
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (w < 12 || h < 10) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    const theme = cv.dataset.prismTheme || "antigravity";
    const prev = cv.__prismGeo;
    if (prev && prev.bw === bw && prev.bh === bh && prev.theme === theme) return prev;

    cv.width = bw;
    cv.height = bh;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    const isProject = cv.dataset.prismVariant === "project";
    const pitch = Math.max(3, Math.round((isProject ? 2.5 : 2.8) * dpr));
    const sparkTile = Math.max(2, Math.round(1.45 * dpr));
    const smallTile = Math.max(2, Math.round(1.9 * dpr));
    const midTile = Math.max(3, Math.round((isProject ? 2.15 : 2.4) * dpr));
    const crestTile = Math.min(pitch, Math.max(midTile + 1, Math.round((isProject ? 2.55 : 2.95) * dpr)));
    const minPad = Math.max(2, Math.round(0.75 * dpr));
    const cols = Math.max(0, Math.floor((bw - minPad * 2 - midTile) / pitch) + 1);
    const rows = Math.max(0, Math.floor((bh - minPad * 2 - midTile) / pitch) + 1);
    const originX = cols > 0 ? Math.floor((bw - ((cols - 1) * pitch + midTile)) * 0.5) : minPad;
    const originY = rows > 0 ? Math.floor((bh - ((rows - 1) * pitch + midTile)) * 0.5) : minPad;
    const radius = 7.5;
    const halfW = w * 0.5;
    const halfH = h * 0.5;
    const jitAmp = dpr >= 1.5 ? 1 : 0;

    const tmpX = [];
    const tmpY = [];
    const tmpU = [];
    const tmpV = [];
    const tmpGx = [];
    const tmpGy = [];
    const tmpCellPhase = [];
    const tmpHashMod = [];

    for (let gy = 0; gy < rows; gy++) {
      const basePy = originY + gy * pitch;
      const cy = (basePy + midTile * 0.5) / dpr;
      const qy = Math.abs(cy - halfH) - (halfH - radius);
      const cssGy = basePy / dpr / 2.6;
      const vNorm = (cy - halfH) / Math.max(1, halfH);
      for (let gx = 0; gx < cols; gx++) {
        const basePx = originX + gx * pitch;
        const cx = (basePx + midTile * 0.5) / dpr;
        const qx = Math.abs(cx - halfW) - (halfW - radius);
        const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
        if (-outDist < 0.85) continue;
        const u = Math.min(1, Math.max(0, cx / Math.max(1, w)));
        const cssGx = basePx / dpr / 2.6;
        let hMix = Math.imul((gx + 37) ^ Math.imul(gy + 91, 0x27d4eb2d), 0x85ebca6b);
        hMix = Math.imul(hMix ^ (hMix >>> 13), 0xc2b2ae35);
        hMix = (hMix ^ (hMix >>> 16)) >>> 0;
        const cPhase = ((hMix & 0x3ff) / 1024) * 6.28318;
        const jx = jitAmp ? ((hMix & 7) === 0 ? 1 : (hMix & 7) === 1 ? -1 : 0) : 0;
        const jy = jitAmp ? (((hMix >>> 3) & 7) === 0 ? 1 : ((hMix >>> 3) & 7) === 1 ? -1 : 0) : 0;
        tmpX.push(basePx + jx);
        tmpY.push(basePy + jy);
        tmpU.push(u);
        tmpV.push(vNorm);
        tmpGx.push(cssGx);
        tmpGy.push(cssGy);
        tmpCellPhase.push(cPhase);
        tmpHashMod.push(hMix % 16);
      }
    }

    const geo = {
      ctx,
      bw,
      bh,
      n: tmpX.length,
      sparkTile,
      smallTile,
      midTile,
      crestTile,
      xs: Int16Array.from(tmpX),
      ys: Int16Array.from(tmpY),
      us: Float32Array.from(tmpU),
      vs: Float32Array.from(tmpV),
      gxs: Float32Array.from(tmpGx),
      gys: Float32Array.from(tmpGy),
      cellPhases: Float32Array.from(tmpCellPhase),
      hashMod: Uint8Array.from(tmpHashMod),
      theme,
      isProject,
      liftPx: Math.max(1, Math.round(0.75 * dpr)),
    };
    cv.__prismGeo = geo;
    return geo;
  }

  function resetPrismBucketList(list, count) {
    for (let k = 0; k < count; k++) {
      if (list[k]) list[k].length = 0;
      else list[k] = [];
    }
    return list;
  }

  function fillPrismBucket(ctx, style, coords, mode) {
    if (!coords.length) return;
    ctx.fillStyle = style;
    ctx.beginPath();
    if (mode > 0) {
      for (let k = 0; k < coords.length; k += 4) {
        const x = coords[k], y = coords[k + 1], sw = coords[k + 2], sh = coords[k + 3];
        if (sw < 3 || sh < 3) continue;
        ctx.rect(x, y, sw, 1);
        ctx.rect(x, y + 1, 1, sh - 2);
      }
    } else if (mode < 0) {
      for (let k = 0; k < coords.length; k += 4) {
        const x = coords[k], y = coords[k + 1], sw = coords[k + 2], sh = coords[k + 3];
        ctx.rect(x + 1, y + sh, sw, 1);
        ctx.rect(x + sw, y + 1, 1, sh);
      }
    } else {
      for (let k = 0; k < coords.length; k += 4) {
        ctx.rect(coords[k], coords[k + 1], coords[k + 2], coords[k + 3]);
      }
    }
    ctx.fill();
  }

  function drawPixelPrismFrame(cv, timeSec, isLight) {
    const geo = ensurePrismGeometry(cv);
    if (!geo) return false;
    const ctx = geo.ctx;
    const lut = getPrismLut(isLight, geo.theme);
    const T = PRISM_TONE_STEPS;
    const L = PRISM_ALPHA_LEVELS;
    const tLen = lut.tLen;

    const tiles = resetPrismBucketList(prismBuckets.tiles, lut.bucketCount);
    const extrude = resetPrismBucketList(prismBuckets.extrude, tLen * T);
    const spec = resetPrismBucketList(prismBuckets.spec, L);

    const jetCore = timeSec * 4.2;
    const plumeRoll = timeSec * 2.65;
    const eddyRoll = timeSec * 1.45;
    const sparkFly = timeSec * 5.2;
    const trackShift = timeSec * 1.65;
    const { xs, ys, us, vs, gxs, gys, cellPhases, hashMod, sparkTile, smallTile, midTile, crestTile, liftPx } = geo;

    for (let i = 0; i < geo.n; i++) {
      const u = us[i];
      const vAbs = Math.abs(vs[i]);
      const gx = gxs[i];
      const gy = gys[i];
      const cp = cellPhases[i];
      const hm = hashMod[i];

      const coneSpread = 0.64 + (1 - u) * 0.66;
      const radialFalloff = Math.max(0, (vAbs - coneSpread) * 0.24);
      const warpX = (prismValueNoise2D(gx * 0.25 + eddyRoll, gy * 0.29 + 7.3) - 0.5) * 1.65;
      const warpY = (prismValueNoise2D(gx * 0.23 + eddyRoll * 1.12, gy * 0.27 + 23.9) - 0.5) * 1.45;
      const scale = 0.19 + u * 0.07;
      const billow = prismValueNoise2D(gx * scale + plumeRoll + warpX, gy * 0.24 + warpY + 3.1);
      const jetStream = prismValueNoise2D(gx * 0.42 + jetCore, gy * 0.5 + warpY * 0.45 + 19.7);
      const rawSpark = (Math.sin(gx * 0.48 + sparkFly + cp * 1.6) + 1) * 0.5;
      const sparkEnvRaw = Math.min(1, Math.max(0, (prismValueNoise2D(gx * 0.52 + sparkFly * 0.55, gy * 0.54 + 53.1) - 0.28) / 0.38));
      const sparkEnv = 0.3 + 0.7 * sparkEnvRaw * sparkEnvRaw * (3 - 2 * sparkEnvRaw);
      const sharpSpark = rawSpark * rawSpark * sparkEnv;

      const surge = billow * 0.45 + jetStream * 0.31 + sharpSpark * 0.24 + u * 0.17 - radialFalloff;
      const thresh = 0.25 + (1 - u) * 0.04;
      if (surge < thresh) continue;

      const lift = Math.min(1, (surge - thresh) / (0.9 - thresh));
      const facetJitter = ((hm % 7) - 3) * 0.062;
      const isCrest = lift > 0.56;
      const isMid = !isCrest && lift > 0.26;
      const isSpark = !isCrest && sharpSpark > 0.5 && lift > 0.18;

      let sw, sh;
      if (isSpark) {
        sw = hm % 3 === 0 ? midTile : smallTile;
        sh = sparkTile + (hm & 1);
      } else if (isCrest) {
        sw = crestTile;
        sh = hm % 5 === 0 ? midTile : crestTile;
      } else if (isMid) {
        sw = hm % 3 === 0 ? midTile + 1 : midTile;
        sh = hm % 4 === 1 ? smallTile : midTile;
      } else {
        sw = smallTile;
        sh = hm & 1 ? smallTile : sparkTile;
      }

      const off = isCrest ? -liftPx : 0;
      const x = xs[i] + off;
      const y = ys[i] + off;
      const horizFade = 1 - u;
      const sparkBright = isSpark ? 0.18 : 0;
      const tonePos = Math.min(1, Math.max(0, horizFade * 0.86 + lift * 0.18 + sparkBright + facetJitter));
      const ti = Math.min(T - 1, Math.max(0, Math.round(tonePos * (T - 1))));

      let trackIdx = 0;
      if (tLen > 1) {
        const cNoise = prismValueNoise2D(gx * 0.19 + trackShift + warpX * 0.42, gy * 0.23 + 41.5);
        trackIdx = Math.min(tLen - 1, Math.max(0, Math.floor(cNoise * tLen * 1.45 + (hm % tLen) * 0.35) % tLen));
      }

      const smoothLift = lift * lift * (3 - 2 * lift);
      const leftEase = isLight ? 1.0 : 0.3 + u * 0.7;
      const lv = Math.min(L - 1, Math.max(0, Math.floor((0.12 + smoothLift * 0.88) * leftEase * L)));
      tiles[(trackIdx * T + ti) * L + lv].push(x, y, sw, sh);

      if ((isCrest || (isMid && lift > 0.36)) && sw >= 3 && sh >= 3) {
        extrude[trackIdx * T + ti].push(x, y, sw, sh);
      }
      if ((isCrest || isSpark) && sw >= 3 && sh >= 3) {
        const slv = Math.min(L - 1, Math.max(0, Math.floor(((Math.max(0.56, lift) - 0.56) / 0.44) * leftEase * L)));
        spec[slv].push(x, y, sw, sh);
      }
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, geo.bw, geo.bh);
    const pulse = Math.sin(timeSec * 2.65) * (geo.bw * 0.03);
    const bgGrad = ctx.createLinearGradient(geo.bw + pulse, 0, pulse, 0);
    for (let k = 0; k < lut.bgStops.length; k++) {
      bgGrad.addColorStop(lut.bgStops[k][0], lut.bgStops[k][1]);
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, geo.bw, geo.bh);

    for (let ei = 0; ei < tLen * T; ei++) fillPrismBucket(ctx, lut.extrudeStyles[ei], extrude[ei], -1);
    for (let bi = 0; bi < lut.bucketCount; bi++) fillPrismBucket(ctx, lut.facetStyles[(bi / L) | 0][bi % L], tiles[bi], 0);
    for (let lv = 0; lv < L; lv++) fillPrismBucket(ctx, lut.specStyles[lv], spec[lv], 1);
    cv.__prismPainted = true;
    return true;
  }

  function isPrismMotionReduced() {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  }

  function paintVisiblePrisms(nowMs, onlyUnpainted) {
    const canvases = document.querySelectorAll("canvas.pixel-prism-canvas");
    if (!canvases.length) return { painted: 0, inViewport: 0 };
    const isLight = detectColorScheme() === "light";
    const tSec = isPrismMotionReduced() ? 1.25 : nowMs * 0.001;
    const vh = window.innerHeight || 900;
    let painted = 0;
    let inViewport = 0;
    for (const cv of canvases) {
      const rect = cv.getBoundingClientRect();
      if (rect.width < 1 || rect.bottom < -20 || rect.top > vh + 20) continue;
      inViewport++;
      if (onlyUnpainted && cv.__prismPainted) continue;
      if (drawPixelPrismFrame(cv, tSec, isLight)) painted++;
    }
    return { painted, inViewport };
  }

  function stepPixelPrismLoop(nowMs) {
    pixelPrismRafId = 0;
    if (disposed || document.hidden || isPrismMotionReduced()) return;
    if (!document.querySelector("canvas.pixel-prism-canvas")) return;
    if (nowMs - pixelPrismLastDrawAt >= 15) {
      pixelPrismLastDrawAt = nowMs;
      const res = paintVisiblePrisms(nowMs, false);
      if (res.inViewport === 0) return;
    }
    pixelPrismRafId = window.requestAnimationFrame(stepPixelPrismLoop);
  }

  function ensurePixelPrismLoop() {
    if (disposed || document.hidden) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const res = paintVisiblePrisms(now, true);
    if (pixelPrismRafId || isPrismMotionReduced() || res.inViewport === 0) return;
    pixelPrismRafId = window.requestAnimationFrame(stepPixelPrismLoop);
  }

  function attachPrismWaveToElement(hostEl, themeKey = "antigravity", variant = "session") {
    let fx = hostEl.querySelector(":scope > .mhh-native-prism-fx");
    if (!fx) {
      fx = document.createElement("span");
      fx.className = "mhh-native-prism-fx";
      fx.setAttribute("aria-hidden", "true");
      const cv = document.createElement("canvas");
      cv.className = "pixel-prism-canvas";
      fx.appendChild(cv);
      hostEl.appendChild(fx);
    }
    const cv = fx.firstElementChild;
    if (cv && (cv.dataset.prismTheme !== themeKey || cv.dataset.prismVariant !== variant)) {
      cv.dataset.prismTheme = themeKey;
      cv.dataset.prismVariant = variant;
      cv.__prismGeo = null;
      cv.__prismPainted = false;
    }
  }

  function detachPrismWaveFromElement(hostEl) {
    const fx = hostEl?.querySelector?.(":scope > .mhh-native-prism-fx");
    if (fx) fx.remove();
    hostEl?.classList?.remove("mhh-has-prism-wave");
  }

  // ---- 原生 Orca 左栏直融状态（项目元数据、呼吸灯、3D 像素涌浪与底部原生历史会话列表） ----
  let hubProjectsMeta = [];
  let hubStandaloneSessions = [];
  let selectedNativeConvKey = "";
  let convFilterHarness = "all";
  let convProjectScope = "";
  let convSectionCollapsed = false;

  const nativeConvsSection = document.createElement("section");
  nativeConvsSection.id = "mhh-orca-native-convs";
  nativeConvsSection.setAttribute("aria-label", "Multi-Harness Historical Conversations");

  function matchHubProjectByTextOrPath(rawPath = "", rawLabel = "") {
    const normP = String(rawPath || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const normL = String(rawLabel || "").trim().toLowerCase();
    if (normP) {
      let best = null;
      for (const p of hubProjectsMeta) {
        const cand = String(p.path || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        if (!cand) continue;
        if (normP === cand || normP.startsWith(cand + "/") || cand.startsWith(normP + "/")) {
          if (!best || cand.length > best.path.length) best = p;
        }
      }
      if (best) return best;
    }
    if (normL) {
      return (
        hubProjectsMeta.find(
          (p) =>
            String(p.name || "").toLowerCase() === normL ||
            String(p.folderBase || "").toLowerCase() === normL
        ) || null
      );
    }
    return null;
  }

  // 直接在 Orca 原生左栏的活跃 Worktree 卡片与项目标题行上渲染 3D 像素棱镜涌浪、呼吸灯与 ±N 徽章
  function decorateNativeOrcaSidebar() {
    if (disposed) return;

    // 1) 为所有原生 Worktree 卡片同步 3D 像素棱镜涌浪（选中卡片立即涌动，失焦卡片即时移除）
    const cards = document.querySelectorAll('[data-worktree-card-surface="true"]');
    for (const card of cards) {
      const optEl = card.closest("[data-worktree-id]");
      const wtId = optEl?.getAttribute("data-worktree-id") || "";
      const sepIdx = wtId.indexOf("::");
      const wtPath = sepIdx > 0 ? wtId.slice(sepIdx + 2) : "";
      const titleText = card.querySelector("[data-worktree-title-inline-rename]")?.textContent || "";
      const proj = matchHubProjectByTextOrPath(wtPath, titleText);

      const isActiveCard =
        !selectedNativeConvKey &&
        (card.hasAttribute("data-worktree-card-active") ||
          card.getAttribute("data-worktree-card-selected") === "true" ||
          optEl?.getAttribute("aria-current") === "page" ||
          optEl?.getAttribute("aria-selected") === "true");

      if (isActiveCard) {
        const cardText = String(card.textContent || "");
        let prismTheme = "antigravity";
        if (/\bcodex\b/i.test(cardText)) prismTheme = "codex";
        else if (/\bclaude\b/i.test(cardText)) prismTheme = "claude";
        else if (/\bantigravity\b/i.test(cardText)) prismTheme = "antigravity";
        else if (proj && Array.isArray(proj.harnesses) && proj.harnesses.length >= 2) {
          prismTheme = `collab:${proj.harnesses.join("+")}`;
        } else if (proj?.harnesses?.[0]) {
          prismTheme = proj.harnesses[0];
        }
        card.classList.add("mhh-has-prism-wave");
        attachPrismWaveToElement(card, prismTheme, "session");
      } else if (card.classList.contains("mhh-has-prism-wave")) {
        detachPrismWaveFromElement(card);
      }
    }

    // 2) 为原生项目标题行 ([data-repo-header-id]) 注入呼吸灯、多模型原厂微标与 Git ±N 变更统计
    const repoHeaders = document.querySelectorAll("[data-repo-header-id]");
    for (const hdr of repoHeaders) {
      const dragArea = hdr.querySelector("[data-repo-header-drag-handle]") || hdr;
      const titleRow = dragArea.querySelector(".truncate")?.parentElement || dragArea;
      const labelText = (dragArea.querySelector(".truncate")?.textContent || "").trim();
      const proj = matchHubProjectByTextOrPath("", labelText);

      const existing = hdr.querySelector(".mhh-repo-hub-badges");
      if (!proj) {
        if (existing) existing.remove();
        continue;
      }

      const sig = `${proj.id}|${proj.activityState}|${(proj.harnesses || []).join(",")}|${proj.dirtyCount}|${proj.sessionCount}`;
      if (existing && existing.dataset.sig === sig) continue;
      if (existing) existing.remove();

      const pill = document.createElement("span");
      pill.className = "mhh-repo-hub-badges";
      pill.dataset.sig = sig;
      pill.title = `${proj.name} · ${proj.sessionCount} conversation(s)${proj.dirtyCount ? ` · ±${proj.dirtyCount} uncommitted changes` : ""}\nClick to filter conversations`;

      if (proj.activityState) {
        const dot = document.createElement("span");
        dot.className = `mhh-breath-dot is-${proj.activityState.replace(/_/g, "-")}`;
        pill.appendChild(dot);
      }
      for (const h of (proj.harnesses || []).slice(0, 3)) {
        const ic = document.createElement("span");
        ic.innerHTML = buildOemBrandSvg(h);
        pill.appendChild(ic);
      }
      if (proj.dirtyCount > 0) {
        const delta = document.createElement("span");
        delta.className = "mhh-git-delta";
        delta.textContent = `±${proj.dirtyCount}`;
        pill.appendChild(delta);
      }
      if (proj.sessionCount > 0) {
        const cnt = document.createElement("span");
        cnt.textContent = String(proj.sessionCount);
        pill.appendChild(cnt);
      }
      pill.addEventListener("click", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        convSectionCollapsed = false;
        convProjectScope = convProjectScope === proj.id ? "" : proj.id;
        renderNativeConversationsSection();
      });
      titleRow.appendChild(pill);
    }

    ensurePixelPrismLoop();
  }

  // 在原生左栏下部渲染无 iframe 的跨模型历史会话分段（点选任意历史会话直接激活 3D 像素涌浪并在中栏打开真实对话与文件）
  function renderNativeConversationsSection() {
    if (disposed) return;
    nativeConvsSection.classList.toggle("is-collapsed", convSectionCollapsed);
    nativeConvsSection.replaceChildren();

    const allProjectSessions = [];
    for (const p of hubProjectsMeta) {
      if (convProjectScope && p.id !== convProjectScope) continue;
      for (const s of p.sessions || []) allProjectSessions.push(s);
    }
    const basePool = convProjectScope
      ? allProjectSessions
      : [...allProjectSessions, ...hubStandaloneSessions];

    const seenKeys = new Set();
    const deduped = [];
    for (const s of basePool) {
      const k = `${s.harness}:${s.id}`;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      deduped.push(s);
    }
    deduped.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));

    const filtered = deduped.filter((s) => convFilterHarness === "all" || s.harness === convFilterHarness);

    const hdr = document.createElement("div");
    hdr.className = "mhh-nc-hdr";
    const titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = "mhh-nc-title-btn";
    const activeScopeProj = convProjectScope ? hubProjectsMeta.find((p) => p.id === convProjectScope) : null;
    titleBtn.textContent = `${convSectionCollapsed ? "▸" : "▾"} ${
      activeScopeProj ? `${activeScopeProj.name} (${filtered.length})` : `Conversations (${filtered.length})`
    }`;
    titleBtn.title = activeScopeProj
      ? "Click to clear project filter or collapse"
      : "Toggle Multi-Harness Historical Conversations (⌥⌘B)";
    titleBtn.addEventListener("click", () => {
      if (activeScopeProj) {
        convProjectScope = "";
      } else {
        convSectionCollapsed = !convSectionCollapsed;
      }
      renderNativeConversationsSection();
    });

    const filters = document.createElement("div");
    filters.className = "mhh-nc-filters";
    for (const hid of ["all", "antigravity", "codex", "claude"]) {
      const c = document.createElement("button");
      c.type = "button";
      c.className = `mhh-nc-chip${convFilterHarness === hid ? " is-active" : ""}`;
      if (hid === "all") {
        c.textContent = "All";
      } else {
        c.innerHTML = buildOemBrandSvg(hid);
        c.title = hid === "antigravity" ? "Antigravity" : hid === "codex" ? "Codex" : "Claude";
      }
      c.addEventListener("click", (ev) => {
        ev.stopPropagation();
        convFilterHarness = hid;
        convSectionCollapsed = false;
        renderNativeConversationsSection();
      });
      filters.appendChild(c);
    }
    hdr.append(titleBtn, filters);
    nativeConvsSection.appendChild(hdr);

    if (!convSectionCollapsed) {
      const list = document.createElement("div");
      list.className = "mhh-nc-list";
      for (const s of filtered.slice(0, 24)) {
        const key = `${s.harness}:${s.id}`;
        const isRowActive = selectedNativeConvKey === key;
        const row = document.createElement("div");
        row.className = `mhh-nc-row${isRowActive ? " is-active" : ""}`;
        row.dataset.sessionKey = key;

        const ic = document.createElement("span");
        ic.className = "mhh-nc-icon";
        ic.innerHTML = buildOemBrandSvg(s.harness);

        const main = document.createElement("div");
        main.className = "mhh-nc-main";
        const t = document.createElement("div");
        t.className = "mhh-nc-row-title";
        t.textContent = `${s.pinned ? "📌 " : ""}${s.title}`;
        const sub = document.createElement("div");
        sub.className = "mhh-nc-row-sub";
        sub.textContent = [s.projectName, s.meta, s.gitDirtyCount ? `±${s.gitDirtyCount}` : ""]
          .filter(Boolean)
          .join(" · ");
        main.append(t, sub);
        row.append(ic, main);

        if (s.activityState) {
          const dot = document.createElement("span");
          dot.className = `mhh-breath-dot is-${s.activityState.replace(/_/g, "-")}`;
          row.appendChild(dot);
        }

        if (s.memoryCount > 0) {
          const memBtn = document.createElement("button");
          memBtn.type = "button";
          memBtn.className = "mhh-nc-mem-btn";
          memBtn.textContent = `Memory · ${s.memoryCount}`;
          memBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "viewMergedMemory", harness: s.harness, sessionId: s.id },
              "sidebar"
            );
          });
          row.appendChild(memBtn);
        }

        if (isRowActive) {
          attachPrismWaveToElement(row, s.harness, "session");
        }

        row.addEventListener("click", () => {
          selectedNativeConvKey = key;
          decorateNativeOrcaSidebar();
          renderNativeConversationsSection();
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "openSession",
              harness: s.harness,
              sessionId: s.id,
              projectPath: s.projectPath || "",
            },
            "sidebar"
          );
        });
        list.appendChild(row);
      }
      nativeConvsSection.appendChild(list);
    }

    ensurePixelPrismLoop();
  }

  const centerDeck = document.createElement("div");
  centerDeck.id = "mhh-orca-center-deck";
  centerDeck.hidden = true;
  const centerFrame = document.createElement("iframe");
  centerFrame.id = "mhh-orca-center-frame";
  centerFrame.title = "Multi-Harness Hub · Nexus & AI Briefing";
  centerDeck.appendChild(centerFrame);
  let centerFrameBooted = false;

  const threadInspector = document.createElement("div");
  threadInspector.id = "mhh-orca-thread-inspector";
  threadInspector.hidden = true;
  let activeInspectedConversation = null;

  const topbarPill = document.createElement("div");
  topbarPill.id = "mhh-orca-topbar-pill";
  topbarPill.setAttribute("role", "toolbar");
  topbarPill.setAttribute("aria-label", "Multi-Harness Hub Center Deck");

  const pillNexusBtn = document.createElement("button");
  pillNexusBtn.type = "button";
  pillNexusBtn.id = "mhh-orca-pill-nexus";
  pillNexusBtn.className = "mhh-pill-seg";
  pillNexusBtn.title = "Toggle Nexus & Multi-Agent Workflow Board in Center Stage (⌥⌘H)";
  const pillDot = document.createElement("span");
  pillDot.className = "mhh-pill-dot";
  const pillNexusLabel = document.createElement("span");
  pillNexusLabel.textContent = "Nexus";
  const pillBadge = document.createElement("span");
  pillBadge.className = "mhh-pill-badge";
  pillBadge.hidden = true;
  pillNexusBtn.append(pillDot, pillNexusLabel, pillBadge);

  const pillSep = document.createElement("span");
  pillSep.className = "mhh-pill-sep";

  const pillBriefingBtn = document.createElement("button");
  pillBriefingBtn.type = "button";
  pillBriefingBtn.id = "mhh-orca-pill-briefing";
  pillBriefingBtn.className = "mhh-pill-seg";
  pillBriefingBtn.title = "Open Global AI Briefing ('Still waters run deep.') in Center Stage";
  pillBriefingBtn.textContent = "Briefing";

  const pillCloseBtn = document.createElement("button");
  pillCloseBtn.type = "button";
  pillCloseBtn.id = "mhh-orca-pill-close";
  pillCloseBtn.className = "mhh-pill-seg";
  pillCloseBtn.title = "Return to live Orca Chat / Terminal / Editor (Esc)";
  pillCloseBtn.textContent = "✕";
  pillCloseBtn.hidden = true;

  topbarPill.append(pillNexusBtn, pillSep, pillBriefingBtn, pillCloseBtn);
  document.body.appendChild(topbarPill);

  const topModalRoot = document.createElement("div");
  topModalRoot.id = "mhh-orca-top-modal-root";
  topModalRoot.hidden = true;
  document.body.appendChild(topModalRoot);

  const toastHost = document.createElement("div");
  toastHost.id = "mhh-orca-toast-host";
  document.body.appendChild(toastHost);

  function showTopToast(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const el = document.createElement("div");
    el.className = "mhh-top-toast";
    el.textContent = clean;
    toastHost.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  function ensureCenterFrameLoaded() {
    if (centerFrameBooted) return;
    centerFrameBooted = true;
    centerFrame.src = `${ORIGIN}/surface/nexus?token=${encodeURIComponent(TOKEN)}&theme=${detectColorScheme()}`;
  }

  function setCenterDeckState(open, tab = activeCenterTab) {
    centerDeckOpen = Boolean(open);
    if (tab === "nexus" || tab === "briefing") activeCenterTab = tab;
    if (centerDeckOpen) {
      mountSurfacesIntoOrcaDom();
      ensureCenterFrameLoaded();
      centerDeck.hidden = false;
      const pushTab = () => {
        try {
          centerFrame.contentWindow?.postMessage(
            { type: "mhh:switchNexusTab", token: TOKEN, tab: activeCenterTab },
            "*"
          );
        } catch {}
      };
      pushTab();
      setTimeout(pushTab, 180);
    } else {
      centerDeck.hidden = true;
    }
    pillNexusBtn.classList.toggle("is-active", centerDeckOpen && activeCenterTab === "nexus");
    pillBriefingBtn.classList.toggle("is-active", centerDeckOpen && activeCenterTab === "briefing");
    pillCloseBtn.hidden = !centerDeckOpen;
  }

  pillNexusBtn.addEventListener("click", () => {
    if (centerDeckOpen && activeCenterTab === "nexus") {
      setCenterDeckState(false);
    } else {
      setCenterDeckState(true, "nexus");
    }
  });

  pillBriefingBtn.addEventListener("click", () => {
    if (centerDeckOpen && activeCenterTab === "briefing") {
      setCenterDeckState(false);
    } else {
      setCenterDeckState(true, "briefing");
    }
  });

  pillCloseBtn.addEventListener("click", () => setCenterDeckState(false));

  // 动态计算顶栏胶囊右侧避让间距，绝不遮挡 Orca 右上角侧边栏开关与窗口按钮
  function alignTopbarPillPosition() {
    const rightControls = document.querySelector("[data-window-controls-inset]");
    if (rightControls) {
      const rect = rightControls.getBoundingClientRect();
      if (rect.width > 0) {
        const rightGap = Math.max(96, Math.round(window.innerWidth - rect.left + 12));
        topbarPill.style.right = `${rightGap}px`;
        return;
      }
    }
    topbarPill.style.right = "104px";
  }

  // 将原生历史对话区与中栏舞台挂载到 Orca 原生锚点（绝不遮挡或移除任何原生 Bots / Worktrees 节点）
  function mountSurfacesIntoOrcaDom() {
    if (disposed || window.__MHH_ORCA_PRISM_ACTIVE__ !== TOKEN) return;
    const leftShell = document.querySelector("[data-sidebar-content-shell]");
    if (leftShell && nativeConvsSection.parentElement !== leftShell) {
      leftShell.appendChild(nativeConvsSection);
    }

    const centerStage =
      document.querySelector("[data-app-page-column]") ||
      document.querySelector("[data-workspace-shell-content]");
    if (centerStage) {
      const pos = getComputedStyle(centerStage).position;
      if (pos === "static") centerStage.style.position = "relative";
      if (threadInspector.parentElement !== centerStage) {
        centerStage.appendChild(threadInspector);
      }
      if (centerDeck.parentElement !== centerStage) {
        centerStage.appendChild(centerDeck);
      }
    }
    alignTopbarPillPosition();
    decorateNativeOrcaSidebar();
  }

  // 动态绑定 Orca 渲染器自身的 Zustand Store 与 AI Vault 原生会话恢复引擎（不硬编码构建哈希，跨版本自适应）
  let orcaBridgePromise = null;
  const launchedTabBySessionKey = new Map();

  function resolveOrcaRendererBridge() {
    if (orcaBridgePromise) return orcaBridgePromise;
    orcaBridgePromise = (async () => {
      try {
        const urls = [...document.querySelectorAll("script[type='module'], link[rel='modulepreload']")]
          .map((el) => el.src || el.href || "")
          .filter(Boolean);
        const clientUrl = urls.find((u) => /\/assets\/client-[^/]+\.js(?:\?|$)/.test(u));
        const resumeUrl = urls.find((u) => /\/assets\/ai-vault-session-resume-in-chat-launch-[^/]+\.js(?:\?|$)/.test(u));
        let mainStore = null;
        let resumeInChatLaunch = null;
        let activateWorktree = null;

        if (clientUrl) {
          const clientMod = await import(clientUrl);
          mainStore =
            Object.values(clientMod).find(
              (v) => typeof v === "function" && typeof v.getState === "function" && typeof v.getState()?.openFile === "function"
            ) || null;
        }
        if (resumeUrl) {
          const resumeMod = await import(resumeUrl);
          resumeInChatLaunch =
            Object.values(resumeMod).find(
              (fn) => typeof fn === "function" && fn.length >= 4 && String(fn).includes("structured-native-chat")
            ) || null;
          activateWorktree =
            Object.values(resumeMod).find(
              (fn) => typeof fn === "function" && fn.length === 2 && String(fn).includes("executionHostId")
            ) || null;
        }
        return { mainStore, resumeInChatLaunch, activateWorktree };
      } catch {
        return { mainStore: null, resumeInChatLaunch: null, activateWorktree: null };
      }
    })();
    return orcaBridgePromise;
  }

  function inferEditorLanguage(filePath) {
    const ext = String(filePath || "").split(".").pop()?.toLowerCase() || "";
    const map = {
      md: "markdown",
      mdx: "markdown",
      js: "javascript",
      mjs: "javascript",
      cjs: "javascript",
      jsx: "javascriptreact",
      ts: "typescript",
      tsx: "typescriptreact",
      py: "python",
      json: "json",
      html: "html",
      htm: "html",
      css: "css",
      scss: "scss",
      sh: "shellscript",
      bash: "shellscript",
      zsh: "shellscript",
      yml: "yaml",
      yaml: "yaml",
      rs: "rust",
      go: "go",
      toml: "toml",
      sql: "sql",
    };
    return map[ext] || "plaintext";
  }

  function normalizePosix(p) {
    return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  }

  // 在 Orca Store 中按最长路径前缀匹配真实 worktreeId 与根路径（同时支持 Git Worktree 与 Folder Workspace）
  function resolveOrcaWorkspaceTarget(st, targetPath, fallbackWorkspaceId = "") {
    const cleanTarget = normalizePosix(targetPath).toLowerCase();
    const candidates = [];

    for (const list of Object.values(st?.worktreesByRepo || {})) {
      for (const wt of Array.isArray(list) ? list : []) {
        if (wt?.id && wt?.path) candidates.push({ id: wt.id, path: wt.path });
      }
    }
    const fwRaw = st?.folderWorkspaces;
    const fwList = Array.isArray(fwRaw) ? fwRaw : Object.values(fwRaw || {});
    for (const fw of fwList) {
      const fp = fw?.folderPath || fw?.path || "";
      if (fw?.id && fp) {
        const fid = String(fw.id).startsWith("folder:") ? fw.id : `folder:${fw.id}`;
        candidates.push({ id: fid, path: fp });
      }
    }
    for (const wtKey of Object.keys(st?.unifiedTabsByWorktree || {})) {
      const idx = wtKey.indexOf("::");
      if (idx > 0) candidates.push({ id: wtKey, path: wtKey.slice(idx + 2) });
    }

    if (cleanTarget) {
      let best = null;
      for (const c of candidates) {
        const normC = normalizePosix(c.path).toLowerCase();
        if (cleanTarget === normC || cleanTarget.startsWith(normC + "/")) {
          if (!best || normC.length > normalizePosix(best.path).length) best = c;
        }
      }
      if (best) return best;
    }

    if (fallbackWorkspaceId) {
      const byId = candidates.find((c) => c.id === fallbackWorkspaceId);
      if (byId) return byId;
      const sep = fallbackWorkspaceId.indexOf("::");
      return { id: fallbackWorkspaceId, path: sep > 0 ? fallbackWorkspaceId.slice(sep + 2) : "" };
    }

    if (st?.activeWorktreeId) {
      const active = candidates.find((c) => c.id === st.activeWorktreeId);
      return active || { id: st.activeWorktreeId, path: "" };
    }
    return candidates[0] || { id: "", path: "" };
  }

  function closeThreadInspector() {
    threadInspector.hidden = true;
    activeInspectedConversation = null;
  }

  // 直接在 Orca 原生中栏编辑器中打开任意代码、Markdown 阅读页或 Git Diff
  async function openRealFileInOrca({
    filePath,
    repoRoot = "",
    workspaceId = "",
    isDiff = false,
    openedByHost = false,
  } = {}) {
    if (!filePath) return false;
    setCenterDeckState(false);
    closeThreadInspector();

    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (!st || typeof st.openFile !== "function") {
      if (workspaceId) clickNativeWorktreeCardInDom(workspaceId);
      return Boolean(openedByHost);
    }

    const wsTarget = resolveOrcaWorkspaceTarget(st, filePath || repoRoot, workspaceId);
    if (!wsTarget.id) return Boolean(openedByHost);

    try {
      st.closeSettingsPage?.();
      st.setActiveView?.("terminal");
      if (st.activeWorktreeId !== wsTarget.id) {
        if (typeof bridge.activateWorktree === "function") {
          bridge.activateWorktree(wsTarget.id);
        } else {
          st.setActiveWorktree?.(wsTarget.id);
          clickNativeWorktreeCardInDom(wsTarget.id);
        }
      }
    } catch {}

    if (openedByHost && !isDiff) {
      return true;
    }

    const normFile = normalizePosix(filePath);
    const normRoot = normalizePosix(wsTarget.path || repoRoot);
    const relPath =
      normRoot && normFile.toLowerCase().startsWith(normRoot.toLowerCase() + "/")
        ? normFile.slice(normRoot.length + 1)
        : normFile;
    const language = inferEditorLanguage(filePath);

    try {
      const latest = bridge.mainStore.getState();
      const targetGroupId = latest.activeGroupIdByWorktree?.[wsTarget.id] ?? undefined;
      if (isDiff && typeof latest.openDiff === "function") {
        latest.openDiff(wsTarget.id, filePath, relPath, language, false, { targetGroupId });
        return true;
      }
      await latest.openFile(
        {
          filePath,
          relativePath: relPath,
          worktreeId: wsTarget.id,
          runtimeEnvironmentId: null,
          language,
          mode: "edit",
        },
        {
          preview: false,
          focusEditor: true,
          ...(targetGroupId ? { targetGroupId } : {}),
        }
      );
      return true;
    } catch (err) {
      showTopToast(`Could not open ${filePath.split("/").pop()}: ${err?.message || err}`);
      return false;
    }
  }

  // 将气泡正文渲染为包含代码块、复制按钮与可点击 `file://` 链接的安全 DOM 片段
  function buildFormattedTurnFragment(bodyText, projectPath, workspaceId) {
    const frag = document.createDocumentFragment();
    const parts = String(bodyText || "").split(/(```[\s\S]*?```)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("```") && part.endsWith("```")) {
        const inner = part.slice(3, -3).replace(/^[a-z0-9_+-]*\r?\n/i, "");
        const pre = document.createElement("pre");
        pre.className = "mhh-ti-code";
        pre.textContent = inner;
        frag.appendChild(pre);
      } else {
        const span = document.createElement("div");
        // 将 Markdown `[label](file:///abs/path)` 渲染为一键打开 Orca 原生编辑器的可点击文件芯片
        let lastIdx = 0;
        const linkRe = /\[([^\]]+)\]\(file:\/\/([^)#\s]+)(?:#[^)\s]*)?\)/g;
        let m;
        while ((m = linkRe.exec(part)) !== null) {
          if (m.index > lastIdx) {
            span.appendChild(document.createTextNode(part.slice(lastIdx, m.index)));
          }
          const decodedPath = decodeURIComponent(m[2]);
          const linkBtn = document.createElement("button");
          linkBtn.type = "button";
          linkBtn.className = "mhh-ti-file-chip";
          linkBtn.style.margin = "0 3px";
          linkBtn.textContent = m[1];
          linkBtn.title = decodedPath;
          linkBtn.addEventListener("click", () => {
            void openRealFileInOrca({ filePath: decodedPath, repoRoot: projectPath, workspaceId });
          });
          span.appendChild(linkBtn);
          lastIdx = m.index + m[0].length;
        }
        if (lastIdx < part.length) {
          span.appendChild(document.createTextNode(part.slice(lastIdx)));
        }
        frag.appendChild(span);
      }
    }
    return frag;
  }

  // 在 Orca 原生聊天页发起该历史会话的实时接续（支持 Codex / Claude / Antigravity IDE→CLI）
  async function launchLiveContinuationInOrcaChat(act, followUpText = "") {
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, act.projectPath, act.workspaceId);
    closeThreadInspector();
    setCenterDeckState(false);

    if (bridge.resumeInChatLaunch && wsTarget.id && act.filePath) {
      try {
        st?.closeSettingsPage?.();
        st?.setActiveView?.("terminal");
        const beforeIds = new Set((st?.unifiedTabsByWorktree?.[wsTarget.id] || []).map((t) => t.id));
        await bridge.resumeInChatLaunch(
          {
            agent: act.harness,
            sessionId: act.sessionId,
            filePath: act.filePath,
            cwd: act.projectPath || null,
            codexHome: null,
            executionHostId: "local",
          },
          act.harness,
          wsTarget.id,
          crypto.randomUUID()
        );
        setTimeout(() => {
          const afterTabs = bridge.mainStore?.getState?.()?.unifiedTabsByWorktree?.[wsTarget.id] || [];
          const created = afterTabs.find((t) => !beforeIds.has(t.id) && t.contentType === "agent-session");
          if (created) {
            launchedTabBySessionKey.set(`${act.harness}:${act.sessionId}`, {
              worktreeId: wsTarget.id,
              tabId: created.id,
              groupId: created.groupId,
            });
          }
        }, 700);
        if (followUpText) {
          try {
            await navigator.clipboard?.writeText(followUpText);
            showTopToast("Opened live Orca chat & copied your follow-up to paste (⌘V).");
          } catch {}
        }
        return true;
      } catch {}
    }

    // 兜底：若当前环境不支持结构化 Chat UI，则在 Orca 中栏终端直接拉起对应 CLI 续聊
    await invokeGatewayRpc(
      "hub.sidebarMessage",
      {
        type: "resumeCliInOrcaPane",
        targetHarness: act.harness,
        sessionId: act.sessionId,
        projectPath: act.projectPath || "",
        title: act.title || "",
      },
      "sidebar"
    );
    return true;
  }

  // 在中栏渲染完整历史对话气泡、关联文件直跳栏与底部实时续聊框
  function renderConversationThreadInspector(act, resolvedWorkspaceId = "") {
    mountSurfacesIntoOrcaDom();
    activeInspectedConversation = act;
    threadInspector.replaceChildren();
    threadInspector.hidden = false;

    const hdr = document.createElement("div");
    hdr.className = "mhh-ti-header";
    const titleWrap = document.createElement("div");
    titleWrap.className = "mhh-ti-title-wrap";
    const ic = document.createElement("span");
    ic.className = "mhh-oem-wrap";
    ic.innerHTML = buildOemBrandSvg(act.harness);
    const titleEl = document.createElement("span");
    titleEl.className = "mhh-ti-title";
    titleEl.textContent = act.title || act.sessionId;
    const metaEl = document.createElement("span");
    metaEl.className = "mhh-ti-meta";
    metaEl.textContent = [act.projectName, act.meta].filter(Boolean).join(" · ");
    titleWrap.append(ic, titleEl, metaEl);

    const hdrActions = document.createElement("div");
    hdrActions.className = "mhh-ti-hdr-actions";
    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "mhh-top-btn primary";
    resumeBtn.style.height = "26px";
    resumeBtn.style.fontSize = "11.5px";
    resumeBtn.textContent = "Continue in Live Orca Chat ↗";
    resumeBtn.addEventListener("click", () => {
      void launchLiveContinuationInOrcaChat(act);
    });
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "mhh-top-esc";
    closeBtn.textContent = "✕";
    closeBtn.title = "Return to active Orca tabs (Esc)";
    closeBtn.addEventListener("click", closeThreadInspector);
    hdrActions.append(resumeBtn, closeBtn);
    hdr.append(titleWrap, hdrActions);
    threadInspector.appendChild(hdr);

    const files = Array.isArray(act.files) ? act.files : [];
    if (files.length > 0) {
      const filesBar = document.createElement("div");
      filesBar.className = "mhh-ti-files-bar";
      const lbl = document.createElement("span");
      lbl.className = "mhh-ti-files-lbl";
      lbl.textContent = `Files (${files.length})`;
      filesBar.appendChild(lbl);
      for (const f of files) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "mhh-ti-file-chip";
        chip.textContent = f.name;
        chip.title = `${f.relativePath || f.path}\nClick to open in Orca Editor`;
        chip.addEventListener("click", () => {
          void openRealFileInOrca({
            filePath: f.path,
            repoRoot: act.projectPath,
            workspaceId: resolvedWorkspaceId || act.workspaceId,
          });
        });
        filesBar.appendChild(chip);
      }
      threadInspector.appendChild(filesBar);
    }

    const stream = document.createElement("div");
    stream.className = "mhh-ti-stream";
    const turns = Array.isArray(act.turns) ? act.turns : [];
    if (turns.length === 0) {
      const empty = document.createElement("div");
      empty.className = "mhh-ti-turn";
      const bub = document.createElement("div");
      bub.className = "mhh-ti-bubble";
      bub.textContent =
        act.summary ||
        "Conversation metadata loaded. Click 'Continue in Live Orca Chat ↗' above to open an interactive session in this workspace.";
      empty.appendChild(bub);
      stream.appendChild(empty);
    } else {
      for (const t of turns) {
        const wrap = document.createElement("div");
        wrap.className = `mhh-ti-turn ${t.role === "user" ? "is-user" : "is-assistant"}`;
        const roleLbl = document.createElement("div");
        roleLbl.className = "mhh-ti-role";
        roleLbl.textContent =
          t.role === "user"
            ? "You"
            : act.harness === "codex"
              ? "Codex"
              : act.harness === "claude"
                ? "Claude"
                : "Antigravity";
        const bubble = document.createElement("div");
        bubble.className = "mhh-ti-bubble";
        bubble.appendChild(
          buildFormattedTurnFragment(t.body, act.projectPath, resolvedWorkspaceId || act.workspaceId)
        );
        wrap.append(roleLbl, bubble);
        stream.appendChild(wrap);
      }
    }
    threadInspector.appendChild(stream);

    const composer = document.createElement("div");
    composer.className = "mhh-ti-composer";
    const box = document.createElement("div");
    box.className = "mhh-ti-composer-box";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "mhh-ti-input";
    inp.placeholder = `Continue "${act.title}" in live Orca chat…`;
    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "mhh-top-btn primary";
    sendBtn.style.height = "36px";
    sendBtn.textContent = "Continue ↵";
    const submitFollowUp = () => {
      void launchLiveContinuationInOrcaChat(act, inp.value.trim());
    };
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        submitFollowUp();
      }
    });
    sendBtn.addEventListener("click", submitFollowUp);
    box.append(inp, sendBtn);
    composer.appendChild(box);
    threadInspector.appendChild(composer);

    requestAnimationFrame(() => {
      stream.scrollTop = stream.scrollHeight;
    });
  }

  // 在 Orca 中栏打开左栏选中的真实历史会话（优先切已开原生标签页 / 原生回放气泡，IDE 专属历史无缝呈现全量对话与关联文件）
  async function openRealConversationInOrca(act) {
    if (!act || !act.sessionId) return;
    setCenterDeckState(false);

    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, act.projectPath, act.workspaceId);

    if (st && wsTarget.id) {
      try {
        st.closeSettingsPage?.();
        st.setActiveView?.("terminal");
        if (st.activeWorktreeId !== wsTarget.id) {
          if (typeof bridge.activateWorktree === "function") {
            bridge.activateWorktree(wsTarget.id);
          } else {
            st.setActiveWorktree?.(wsTarget.id);
            clickNativeWorktreeCardInDom(wsTarget.id);
          }
        }
      } catch {}

      // 1) 若该会话在当前 Orca 窗口中已有打开的原生标签页，0ms 直接激活该标签页
      const sessKey = `${act.harness}:${act.sessionId}`;
      const remembered = launchedTabBySessionKey.get(sessKey);
      for (const [wtId, tabs] of Object.entries(st.unifiedTabsByWorktree || {})) {
        for (const tab of Array.isArray(tabs) ? tabs : []) {
          if (
            tab.entityId === act.sessionId ||
            tab.id === `structured-agent-session-${act.sessionId}` ||
            (remembered && tab.id === remembered.tabId && wtId === remembered.worktreeId)
          ) {
            closeThreadInspector();
            if (st.activeWorktreeId !== wtId) bridge.activateWorktree?.(wtId);
            st.focusGroup?.(wtId, tab.groupId);
            st.activateTab?.(tab.id);
            st.setActiveTabType?.("agent-session", wtId);
            return;
          }
        }
      }

      // 2) Codex / Claude / Antigravity CLI 等支持原生历史气泡直开的结构化会话，直接调用 Orca 原生 resumeInChatLaunch
      if (act.canDirectOrcaChatResume && act.filePath && typeof bridge.resumeInChatLaunch === "function") {
        closeThreadInspector();
        await launchLiveContinuationInOrcaChat(act);
        return;
      }
    } else if (act.workspaceId) {
      clickNativeWorktreeCardInDom(act.workspaceId);
    }

    // 3) VS Code Antigravity IDE 历史对话（或无原生 Store 的测试沙盒）：直接在 Orca 中栏完整展示真实多轮对话与关联文件直跳栏
    renderConversationThreadInspector(act, wsTarget.id);
  }

  // 在 Orca 原生主页 / AI Vault 列表中无损隐藏 `nesting_depth > 0` 内部子代理行（消除 Unknown location 杂乱项）
  function filterInternalSubagentRows() {
    const rows = document.querySelectorAll('[class*="group/session-row"]');
    if (!rows.length) return;
    const touchedContainers = new Set();

    for (const row of rows) {
      if (row.dataset.mhhCheckedSubagent === "1") continue;
      const text = String(row.textContent || "").trim();
      if (!text) continue;
      row.dataset.mhhCheckedSubagent = "1";

      let isInternalSubagent = false;
      const m = text.match(/Antigravity\s+([0-9a-f]{8})\b/i);
      if (m && subagentPrefixes.has(m[1].toLowerCase())) {
        isInternalSubagent = true;
      } else if (
        text.includes("/.gemini/antigravity/brain/") &&
        (text.includes("1 msgs") ||
          text.includes("summary sent to parent agent") ||
          text.includes("summary sent to the caller agent"))
      ) {
        isInternalSubagent = true;
      }

      if (isInternalSubagent) {
        row.dataset.mhhSubagentHidden = "1";
        row.style.display = "none";
        if (row.parentElement) touchedContainers.add(row.parentElement);
      }
    }

    // 若某个 Unknown location 折叠分组下的所有行均为内部子代理噪音，则一并隐藏该分组空壳
    for (const parent of touchedContainers) {
      const groupWrap = parent.closest("[data-state]") || parent.parentElement;
      if (!groupWrap) continue;
      const allGroupRows = groupWrap.querySelectorAll('[class*="group/session-row"]');
      if (!allGroupRows.length) continue;
      const anyVisible = Array.from(allGroupRows).some((r) => r.dataset.mhhSubagentHidden !== "1");
      if (!anyVisible && /Unknown location/i.test(groupWrap.textContent || "")) {
        groupWrap.style.display = "none";
      }
    }
  }

  // 在底层隐藏的原生 Orca 左栏中点击匹配的 `[data-worktree-id]` 卡片以驱动 React 路由秒切工作区
  function clickNativeWorktreeCardInDom(workspaceId) {
    if (!workspaceId) return false;
    const allCards = document.querySelectorAll("[data-worktree-id]");
    for (const card of allCards) {
      if (card.getAttribute("data-worktree-id") === workspaceId) {
        const surface = card.querySelector("[data-worktree-card-surface]") || card;
        surface.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        return true;
      }
    }
    return false;
  }

  // 通过回环网关调用后端 RPC 并把增量消息回推给对应内嵌视图
  async function invokeGatewayRpc(name, input, targetSurface = "sidebar") {
    try {
      const resp = await fetch(`${ORIGIN}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Mhh-Token": TOKEN,
        },
        body: JSON.stringify({ name, input: input || {} }),
      });
      if (!resp.ok) throw new Error(`Gateway RPC ${resp.status}`);
      const res = await resp.json();
      if (res && typeof res === "object") {
        if (Array.isArray(res.messages) && res.messages.length > 0 && targetSurface === "nexus") {
          centerFrame.contentWindow?.postMessage(
            { type: "mhh:forwardedMessages", token: TOKEN, messages: res.messages },
            "*"
          );
        }
        if (res.domAction) executeHostDomAction(res.domAction);
        if (res.toast) showTopToast(res.toast);
        if (res.modal) renderTopModal(res.modal, targetSurface, name);
      }
      return res;
    } catch (err) {
      showTopToast(err?.message || "Hub request failed.");
      return null;
    }
  }

  function closeTopModal() {
    topModalRoot.hidden = true;
    topModalRoot.replaceChildren();
  }

  topModalRoot.addEventListener("click", (ev) => {
    if (ev.target === topModalRoot) closeTopModal();
  });

  // 在 Orca 主窗口正中央宽幅渲染来自左栏或快捷键的毛玻璃模态框
  function renderTopModal(spec, surface = "sidebar", defaultChannel = "hub.sidebarMessage") {
    if (!spec) return;
    topModalRoot.replaceChildren();
    topModalRoot.hidden = false;

    const sheet = document.createElement("div");
    sheet.className = "mhh-top-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.addEventListener("click", (e) => e.stopPropagation());

    const hdr = document.createElement("div");
    hdr.className = "mhh-top-hdr";
    const hdrLeft = document.createElement("div");
    const titleEl = document.createElement("h3");
    titleEl.className = "mhh-top-title";
    titleEl.textContent = spec.title || "Multi-Harness Hub";
    hdrLeft.appendChild(titleEl);
    if (spec.subtitle) {
      const subEl = document.createElement("div");
      subEl.className = "mhh-top-sub";
      subEl.textContent = spec.subtitle;
      hdrLeft.appendChild(subEl);
    }
    const escBtn = document.createElement("button");
    escBtn.type = "button";
    escBtn.className = "mhh-top-esc";
    escBtn.textContent = "Esc";
    escBtn.addEventListener("click", closeTopModal);
    hdr.append(hdrLeft, escBtn);

    const body = document.createElement("div");
    body.className = "mhh-top-body";
    const actions = document.createElement("div");
    actions.className = "mhh-top-actions";

    const addBtn = (label, cls, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `mhh-top-btn ${cls || ""}`.trim();
      b.textContent = label;
      b.addEventListener("click", fn);
      actions.appendChild(b);
      return b;
    };

    const copyText = (val) => {
      navigator.clipboard?.writeText(String(val || "")).then(
        () => showTopToast("Copied to clipboard."),
        () => showTopToast("Clipboard unavailable.")
      );
    };

    if (spec.kind === "mergedMemory") {
      if (Array.isArray(spec.members) && spec.members.length > 0) {
        const bar = document.createElement("div");
        bar.className = "mhh-mm-members";
        for (const m of spec.members) {
          const chip = document.createElement("span");
          chip.className = "mhh-mm-chip";
          const ic = document.createElement("span");
          ic.className = "mhh-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(m.harness);
          const lbl = document.createElement("span");
          lbl.textContent = m.title;
          chip.append(ic, lbl);
          bar.appendChild(chip);
        }
        body.appendChild(bar);
      }

      const list = document.createElement("div");
      list.className = "mhh-top-list";
      const items = Array.isArray(spec.items) ? spec.items : [];
      if (!items.length) {
        const empty = document.createElement("div");
        empty.style.opacity = "0.72";
        empty.style.fontSize = "12px";
        empty.textContent = "No pinned or extracted notes yet. Add a decision or requirement below.";
        list.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = `mhh-mm-card${item.pinned ? " is-pinned" : ""}`;
          const tag = document.createElement("span");
          tag.className = "mhh-mm-tag";
          tag.textContent = `${String(item.kind || "note").toUpperCase()}${item.pinned ? " · PINNED" : ""}`;
          const txt = document.createElement("div");
          txt.style.fontSize = "12.5px";
          txt.style.lineHeight = "1.45";
          txt.textContent = item.text;
          card.append(tag, txt);
          list.appendChild(card);
        }
      }
      body.appendChild(list);

      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.gap = "8px";
      const kindSel = document.createElement("select");
      kindSel.className = "mhh-top-select";
      for (const [v, l] of [
        ["decision", "Decision"],
        ["requirement", "Requirement"],
        ["task", "Task"],
        ["fact", "Fact"],
        ["note", "Note"],
      ]) {
        kindSel.add(new Option(l, v));
      }
      const noteIn = document.createElement("input");
      noteIn.type = "text";
      noteIn.className = "mhh-top-input";
      noteIn.style.flex = "1";
      noteIn.placeholder = "Add a pinned decision or group note…";
      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = "mhh-top-btn";
      pinBtn.textContent = "+ Pin Note";
      pinBtn.addEventListener("click", () => {
        const val = noteIn.value.trim();
        if (!val) return noteIn.focus();
        closeTopModal();
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          { type: "addGroupMemoryNote", targetKey: spec.targetKey, kind: kindSel.value, text: val, pinned: true },
          "sidebar"
        );
      });
      row.append(kindSel, noteIn, pinBtn);
      body.appendChild(row);

      addBtn("Close", "ghost", closeTopModal);
      addBtn("Copy Group Context", "primary", () => copyText(spec.contextCopy || ""));
    } else if (spec.kind === "omniSearch") {
      const input = document.createElement("input");
      input.type = "search";
      input.className = "mhh-top-input";
      input.placeholder = "Filter projects & conversations across Antigravity, Codex & Claude…";
      const list = document.createElement("div");
      list.className = "mhh-top-list";
      const entries = Array.isArray(spec.entries) ? spec.entries : [];
      const renderRows = () => {
        const q = input.value.trim().toLowerCase();
        list.replaceChildren();
        const filtered = entries.filter(
          (e) => !q || String(e.title || "").toLowerCase().includes(q) || String(e.meta || "").toLowerCase().includes(q)
        );
        for (const entry of filtered.slice(0, 30)) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "mhh-top-row-btn";
          const left = document.createElement("span");
          left.className = "mhh-top-row-left";
          const ic = document.createElement("span");
          ic.className = "mhh-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(entry.harness);
          const lbl = document.createElement("span");
          lbl.textContent = entry.entryKind === "project" ? `▸ ${entry.title}` : entry.title;
          left.append(ic, lbl);
          const meta = document.createElement("span");
          meta.className = "mhh-top-row-meta";
          meta.textContent = entry.entryKind === "project" ? "Project" : entry.meta || "";
          btn.append(left, meta);
          btn.addEventListener("click", () => {
            closeTopModal();
            setCenterDeckState(false);
            if (entry.entryKind === "project") {
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                { type: "selectProjectRow", projectId: entry.projectId, projectPath: entry.projectPath },
                "sidebar"
              );
            } else {
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                {
                  type: "openSession",
                  harness: entry.harness,
                  sessionId: entry.sessionId,
                  projectPath: entry.projectPath,
                },
                "sidebar"
              );
            }
          });
          list.appendChild(btn);
        }
      };
      input.addEventListener("input", renderRows);
      renderRows();
      body.append(input, list);
      addBtn("Close", "ghost", closeTopModal);
      setTimeout(() => input.focus(), 20);
    } else if (spec.kind === "pickTargetProject" || spec.kind === "pickMergeSource") {
      const list = document.createElement("div");
      list.className = "mhh-top-list";
      const rows = spec.kind === "pickTargetProject" ? spec.projects || [] : spec.candidates || [];
      for (const item of rows) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "mhh-top-row-btn";
        const left = document.createElement("span");
        left.className = "mhh-top-row-left";
        left.textContent = spec.kind === "pickTargetProject" ? item.name : item.label;
        const right = document.createElement("span");
        right.className = "mhh-top-row-meta";
        right.textContent = spec.kind === "pickTargetProject" ? item.path : item.projectName;
        btn.append(left, right);
        btn.addEventListener("click", () => {
          closeTopModal();
          if (spec.kind === "pickTargetProject") {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "moveSessionToProject",
                harness: spec.harness,
                sessionId: spec.sessionId,
                targetProjectPath: item.path,
                targetProjectName: item.name,
              },
              "sidebar"
            );
          } else {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "mergeSessionHistories", sourceKey: item.key, targetKey: spec.targetKey },
              "sidebar"
            );
          }
        });
        list.appendChild(btn);
      }
      body.appendChild(list);
      addBtn("Cancel", "ghost", closeTopModal);
    } else if (spec.kind === "promptInput") {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "mhh-top-input";
      input.placeholder = spec.placeholder || "";
      input.value = spec.initialValue || "";
      const submit = () => {
        const val = input.value.trim();
        if (!val) return input.focus();
        closeTopModal();
        void invokeGatewayRpc(defaultChannel, { ...spec.payload, name: val }, surface);
      };
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) {
          ev.preventDefault();
          submit();
        }
      });
      body.appendChild(input);
      addBtn("Cancel", "ghost", closeTopModal);
      addBtn(spec.confirmLabel || "Create", "primary", submit);
      setTimeout(() => input.focus(), 20);
    } else if (spec.kind === "editMemory") {
      const ta = document.createElement("textarea");
      ta.className = "mhh-top-textarea";
      ta.value = spec.body || "";
      body.appendChild(ta);
      addBtn("Copy Path", "ghost", () => copyText(spec.filePath || ""));
      addBtn("Cancel", "ghost", closeTopModal);
      addBtn("Save SHARED_MEMORY.md", "primary", () => {
        closeTopModal();
        void invokeGatewayRpc(
          "hub.nexusMessage",
          {
            type: "saveProjectMemory",
            projectPath: spec.projectPath,
            projectName: spec.projectName,
            content: ta.value,
          },
          surface
        );
      });
    } else if (spec.kind === "pickOrcaPane" || spec.kind === "sendPromptToPane") {
      const panes = Array.isArray(spec.panes) ? spec.panes : [];
      const ta = document.createElement("textarea");
      ta.className = "mhh-top-textarea";
      ta.value = spec.prompt || "";
      if (panes.length > 0) {
        const list = document.createElement("div");
        list.className = "mhh-top-list";
        for (const p of panes) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "mhh-top-row-btn";
          const left = document.createElement("span");
          left.className = "mhh-top-row-left";
          const ic = document.createElement("span");
          ic.className = "mhh-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(p.harness);
          const lbl = document.createElement("span");
          lbl.textContent = `${p.harnessName || p.harness} · ${p.title}`;
          left.append(ic, lbl);
          const meta = document.createElement("span");
          meta.className = "mhh-top-row-meta";
          meta.textContent = p.state || "ready";
          btn.append(left, meta);
          btn.addEventListener("click", () => {
            closeTopModal();
            setCenterDeckState(false);
            if (spec.kind === "pickOrcaPane") {
              void invokeGatewayRpc(
                "hub.nexusMessage",
                {
                  type: "dispatchDagTask",
                  projectPath: spec.projectPath,
                  projectName: spec.projectName,
                  taskId: spec.taskId,
                  expectedTaskVersion: spec.expectedTaskVersion,
                  terminalId: p.terminalId,
                  confirmedPaneChoice: true,
                },
                "nexus"
              );
            } else {
              void invokeGatewayRpc(
                "hub.nexusMessage",
                {
                  type: "deliverModalPromptToPane",
                  targetHarness: p.harness,
                  terminalId: p.terminalId,
                  prompt: ta.value,
                },
                surface
              );
            }
          });
          list.appendChild(btn);
        }
        body.appendChild(list);
      }
      body.appendChild(ta);
      if (spec.canResumeCli && spec.sessionId) {
        addBtn("Resume CLI in Orca Pane", "primary", () => {
          closeTopModal();
          setCenterDeckState(false);
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "resumeCliInOrcaPane",
              targetHarness: spec.targetHarness,
              sessionId: spec.sessionId,
              projectPath: spec.projectPath || "",
            },
            "sidebar"
          );
        });
      } else if (spec.targetHarness) {
        addBtn("Launch New Orca Pane", "", () => {
          closeTopModal();
          setCenterDeckState(false);
          void invokeGatewayRpc(
            "hub.nexusMessage",
            {
              type: "deliverModalPromptToPane",
              spawnNewPane: true,
              targetHarness: spec.targetHarness,
              projectPath: spec.projectPath || "",
            },
            surface
          );
        });
      }
      addBtn("Copy Prompt", spec.canResumeCli ? "" : "primary", () => copyText(ta.value));
      addBtn("Close", "ghost", closeTopModal);
    } else if (spec.kind === "hubSettings") {
      const summary = spec.syncSummary || {};
      const pre = document.createElement("pre");
      pre.className = "mhh-top-pre";
      pre.textContent = [
        `Orca Prism Deep Host Coupling: ACTIVE (Left Sidebar + Center Stage + Full-Window Modals)`,
        `Live Orca Agent Panes: ${spec.orcaPanesCount || 0}`,
        `Synced Orca Workspaces: ${summary.orcaWorkspacesSynced ?? "ready"}`,
        `Standalone 42-Tool MCP Script: ${summary.scriptPath || "ready"}`,
        `Orca bot-tools.json: ${summary.orcaBotToolsPath || "auto-detected"}`,
        `Synced MCP Harnesses: ${(summary.registered || []).join(", ") || "up to date"}`,
        `Filtered Internal Subagent IDs: ${subagentPrefixes.size}`,
      ].join("\n");
      const feedTa = document.createElement("textarea");
      feedTa.className = "mhh-top-textarea";
      feedTa.style.minHeight = "90px";
      feedTa.placeholder = "Custom RSS/Atom feed URLs (one https:// URL per line)…";
      feedTa.value = (spec.customFeeds || []).join("\n");
      body.append(pre, feedTa);
      addBtn("Close", "ghost", closeTopModal);
      addBtn("Sync Projects, MCP & Feeds", "primary", () => {
        const feeds = feedTa.value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        closeTopModal();
        void invokeGatewayRpc("hub.nexusMessage", { type: "saveOrcaHubSettings", customFeeds: feeds }, surface);
      });
    } else if (spec.kind === "confirmTaskStatus" || spec.kind === "confirmWorkflowAction") {
      if (spec.body) {
        const pre = document.createElement("pre");
        pre.className = "mhh-top-pre";
        pre.textContent = spec.body;
        body.appendChild(pre);
      }
      addBtn("Cancel", "ghost", closeTopModal);
      addBtn(spec.confirmLabel || "Confirm", "primary", () => {
        closeTopModal();
        void invokeGatewayRpc(defaultChannel, spec.payload, surface);
      });
    } else {
      const pre = document.createElement("pre");
      pre.className = "mhh-top-pre";
      pre.textContent = spec.body || "";
      body.appendChild(pre);
      if (spec.filePath) {
        addBtn("Open in Orca Editor", "primary", () => {
          closeTopModal();
          setCenterDeckState(false);
          void invokeGatewayRpc(
            "hub.nexusMessage",
            { type: "openFileInOrcaDirect", filePath: spec.filePath, repoRoot: spec.repoRoot || "" },
            "nexus"
          );
        });
      }
      addBtn("Copy", "", () => copyText(spec.body || ""));
      addBtn("Close", spec.filePath ? "ghost" : "primary", closeTopModal);
    }

    sheet.append(hdr, body, actions);
    topModalRoot.appendChild(sheet);
  }

  // 刷新顶栏胶囊、原生左栏项目徽章/呼吸灯与原生历史会话区
  async function refreshTopbarMeta() {
    try {
      const resp = await fetch(`${ORIGIN}/meta?token=${encodeURIComponent(TOKEN)}`);
      if (!resp.ok) return;
      const meta = await resp.json();
      if (Array.isArray(meta.subagentPrefixes)) {
        for (const p of meta.subagentPrefixes) subagentPrefixes.add(String(p).toLowerCase());
      }
      if (Array.isArray(meta.projects)) hubProjectsMeta = meta.projects;
      if (Array.isArray(meta.standaloneSessions)) hubStandaloneSessions = meta.standaloneSessions;
      pillDot.classList.toggle("is-live", Number(meta.liveCount) > 0);
      if (Number(meta.workflowTotal) > 0) {
        pillBadge.hidden = false;
        pillBadge.textContent = `${meta.workflowDone}/${meta.workflowTotal}`;
      } else {
        pillBadge.hidden = true;
      }
      decorateNativeOrcaSidebar();
      renderNativeConversationsSection();
      filterInternalSubagentRows();
    } catch {}
  }

  let lastActionDedupSig = "";
  let lastActionDedupAt = 0;

  function executeHostDomAction(act) {
    if (!act || typeof act !== "object") return;
    const sig = `${act.kind}:${act.sessionId || ""}:${act.filePath || ""}:${act.workspaceId || ""}`;
    const now = Date.now();
    if (sig === lastActionDedupSig && now - lastActionDedupAt < 180) return;
    lastActionDedupSig = sig;
    lastActionDedupAt = now;

    if (act.kind === "openCenterDeck") {
      setCenterDeckState(true, act.tab || "nexus");
    } else if (act.kind === "openConversationInOrca") {
      void openRealConversationInOrca(act);
    } else if (act.kind === "openFileInOrca") {
      void openRealFileInOrca({
        filePath: act.filePath,
        repoRoot: act.repoRoot || "",
        workspaceId: act.workspaceId || "",
        isDiff: false,
        openedByHost: Boolean(act.openedByHost),
      });
    } else if (act.kind === "openDiffInOrca") {
      void openRealFileInOrca({
        filePath: act.filePath,
        repoRoot: act.repoRoot || "",
        workspaceId: act.workspaceId || "",
        isDiff: true,
      });
    } else if (act.kind === "activateWorkspace") {
      setCenterDeckState(false);
      closeThreadInspector();
      if (act.workspaceId) clickNativeWorktreeCardInDom(act.workspaceId);
    } else if (act.kind === "focusTerminal" || act.kind === "revealLiveStage") {
      setCenterDeckState(false);
      closeThreadInspector();
      if (act.workspaceId) clickNativeWorktreeCardInDom(act.workspaceId);
    }
  }

  let lastUiHotkeyAt = 0;
  function executeUiHotkeyAction(action) {
    const now = Date.now();
    if (now - lastUiHotkeyAt < 180) return;
    lastUiHotkeyAt = now;
    if (action === "toggleCenterDeck") {
      setCenterDeckState(!centerDeckOpen, activeCenterTab);
    } else if (action === "openOmniSearch") {
      void invokeGatewayRpc("hub.sidebarMessage", { type: "openOmniSearch" }, "sidebar");
    } else if (action === "toggleSidebarPeek") {
      convSectionCollapsed = !convSectionCollapsed;
      renderNativeConversationsSection();
    }
  }

  // 监听子 iframe 的上浮消息（全窗口模态框、0ms 直通 DOM 动作、打开中栏看板、外部链接、全局快捷键）
  function onWindowMessage(ev) {
    const d = ev.data;
    if (!d || typeof d !== "object" || d.token !== TOKEN) return;
    if (d.type === "mhh:openTopModal" && d.spec) {
      renderTopModal(d.spec, d.surface || "sidebar", d.channel || "hub.sidebarMessage");
    } else if (d.type === "mhh:domAction" && d.action) {
      executeHostDomAction(d.action);
    } else if (d.type === "mhh:openCenterDeck") {
      setCenterDeckState(true, d.tab || "nexus");
    } else if (d.type === "mhh:toggleCenterDeck") {
      executeUiHotkeyAction("toggleCenterDeck");
    } else if (d.type === "mhh:toggleSidebarPeek") {
      executeUiHotkeyAction("toggleSidebarPeek");
    } else if (d.type === "mhh:openExternal" && typeof d.url === "string" && /^https?:\/\//i.test(d.url)) {
      window.open(d.url, "_blank", "noopener,noreferrer");
    }
  }
  window.addEventListener("message", onWindowMessage);

  // 监听顶层键盘快捷键（⌥⌘H 切换中栏 Nexus 看板，⌥⌘P 全局速切，⌥⌘B 左栏原生透视，Esc 退出浮层/看板/对话检视器）
  function onWindowKeydown(ev) {
    if (ev.key === "Escape") {
      if (!topModalRoot.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeTopModal();
        return;
      }
      if (centerDeckOpen) {
        ev.preventDefault();
        setCenterDeckState(false);
        return;
      }
      if (!threadInspector.hidden) {
        ev.preventDefault();
        closeThreadInspector();
        return;
      }
    }
    if (ev.altKey && (ev.metaKey || ev.ctrlKey)) {
      const code = String(ev.code || "").toLowerCase();
      if (code === "keyh") {
        ev.preventDefault();
        executeUiHotkeyAction("toggleCenterDeck");
      } else if (code === "keyp") {
        ev.preventDefault();
        executeUiHotkeyAction("openOmniSearch");
      } else if (code === "keyb") {
        ev.preventDefault();
        executeUiHotkeyAction("toggleSidebarPeek");
      }
    }
  }
  window.addEventListener("keydown", onWindowKeydown, true);

  // 当用户点击原生 Orca Worktree 卡片或最左栏导航按钮时，自动收起历史检视器并将 3D 像素涌浪归位到活跃原生卡片
  function onWindowClickCapture(ev) {
    const t = ev.target;
    if (!(t instanceof Element)) return;
    if (t.closest("#mhh-orca-topbar-pill, #mhh-orca-center-deck, #mhh-orca-thread-inspector, #mhh-orca-top-modal-root, #mhh-orca-native-convs, .mhh-repo-hub-badges")) {
      return;
    }
    if (t.closest('[data-worktree-card-surface="true"], [data-worktree-id]')) {
      if (selectedNativeConvKey || centerDeckOpen || !threadInspector.hidden) {
        selectedNativeConvKey = "";
        setCenterDeckState(false);
        closeThreadInspector();
        renderNativeConversationsSection();
      }
      setTimeout(decorateNativeOrcaSidebar, 40);
      return;
    }
    if (!centerDeckOpen && threadInspector.hidden) return;
    if (t.closest("[data-app-left-column] button")) {
      setCenterDeckState(false);
      closeThreadInspector();
    }
  }
  window.addEventListener("click", onWindowClickCapture, true);

  // 同步 Orca `<html class="light|dark">` 主题变更到中栏内嵌帧与 3D 像素棱镜调色板
  function broadcastHostTheme() {
    const colorScheme = detectColorScheme();
    try {
      centerFrame.contentWindow?.postMessage({ type: "mhh:hostTheme", token: TOKEN, colorScheme }, "*");
    } catch {}
    for (const cv of document.querySelectorAll("canvas.pixel-prism-canvas")) {
      cv.__prismPainted = false;
    }
    ensurePixelPrismLoop();
  }

  const themeObserver = new MutationObserver(broadcastHostTheme);
  if (document.documentElement) {
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });
  }

  let domRaf = 0;
  const domObserver = new MutationObserver((mutations) => {
    if (domRaf) return;
    const onlyOwnNodes = mutations.every((m) => {
      const el = m.target instanceof Element ? m.target : m.target?.parentElement;
      return Boolean(
        el &&
          el.closest(
            ".mhh-native-prism-fx, .mhh-repo-hub-badges, #mhh-orca-native-convs, #mhh-orca-thread-inspector, #mhh-orca-top-modal-root, #mhh-orca-topbar-pill, #mhh-orca-toast-host"
          )
      );
    });
    if (onlyOwnNodes) return;
    domRaf = window.requestAnimationFrame(() => {
      domRaf = 0;
      mountSurfacesIntoOrcaDom();
      filterInternalSubagentRows();
    });
  });
  domObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-worktree-card-active", "aria-selected", "aria-current"] });
  window.addEventListener("resize", alignTopbarPillPosition);

  // 订阅守护进程 SSE 事件流，响应左栏点击后的中栏舞台自动揭幕与工作区即时激活
  let es = null;
  if (cfg.enableSse !== false) {
    try {
      es = new EventSource(`${ORIGIN}/events?token=${encodeURIComponent(TOKEN)}`);
      es.onmessage = (ev) => {
        try {
          const pkt = JSON.parse(ev.data);
          if (pkt.event === "hub.changed") {
            void refreshTopbarMeta();
          } else if (pkt.event === "orca.domAction" && pkt.payload) {
            executeHostDomAction(pkt.payload);
          } else if (pkt.event === "orca.uiCommand" && pkt.payload?.action) {
            executeUiHotkeyAction(pkt.payload.action);
          }
        } catch {}
      };
    } catch {}
  }

  mountSurfacesIntoOrcaDom();
  filterInternalSubagentRows();
  void refreshTopbarMeta();

  window.__MHH_ORCA_PRISM_API__ = {
    setCenterDeckState,
    toggleSidebarPeek() {
      convSectionCollapsed = !convSectionCollapsed;
      renderNativeConversationsSection();
      return convSectionCollapsed;
    },
    refreshTopbarMeta,
    decorateNativeOrcaSidebar,
    filterInternalSubagentRows,
  };

  window.__MHH_ORCA_PRISM_TEARDOWN__ = function () {
    disposed = true;
    if (domRaf) {
      window.cancelAnimationFrame(domRaf);
      domRaf = 0;
    }
    if (pixelPrismRafId) {
      window.cancelAnimationFrame(pixelPrismRafId);
      pixelPrismRafId = 0;
    }
    try {
      es?.close();
    } catch {}
    themeObserver.disconnect();
    domObserver.disconnect();
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("keydown", onWindowKeydown, true);
    window.removeEventListener("click", onWindowClickCapture, true);
    window.removeEventListener("resize", alignTopbarPillPosition);
    for (const card of document.querySelectorAll('[data-worktree-card-surface="true"].mhh-has-prism-wave')) {
      detachPrismWaveFromElement(card);
    }
    for (const b of document.querySelectorAll(".mhh-repo-hub-badges")) {
      b.remove();
    }
    nativeConvsSection.remove();
    centerDeck.remove();
    threadInspector.remove();
    topbarPill.remove();
    topModalRoot.remove();
    toastHost.remove();
    styleEl.remove();
    delete window.__MHH_ORCA_PRISM_ACTIVE__;
    delete window.__MHH_ORCA_PRISM_API__;
  };
})();
