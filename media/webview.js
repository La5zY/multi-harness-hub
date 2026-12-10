/**
 * 左侧 Agent Sessions 侧边栏前端脚本：
 * 负责全局跨工作空间互通的项目分组（PROJECTS：在任意模型工作空间均可访问所有 Project 及其下全部跨模型对话与任务）、
 * 按工作空间筛选的独立对话列表（CONVERSATIONS）、行内重命名、右键与 `⋯` 菜单、以及文件/文件夹双向拖拽。
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const CATALOG = Array.isArray(window.__HUB_CATALOG__) ? window.__HUB_CATALOG__ : [];

  let oemIconUidSeq = 0;

  // 生成 Google Antigravity 原厂四色光谱渐变矢量图标（每次调用分配独立渐变 ID，避免多实例或折叠隐藏容器导致 SVG url(#id) 失效，深浅主题与选中态永不变色）
  function buildAntigravityOemSvg() {
    const uid = ++oemIconUidSeq;
    const pathD =
      "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
    return (
      `<svg class="oem-brand-svg oem-agy" viewBox="0 0 113 113" fill="none" aria-hidden="true">` +
      `<defs>` +
      `<linearGradient id="agyOemBase_${uid}" x1="56" y1="18" x2="56" y2="96" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F6A828"/>` +
      `<stop offset="36%" stop-color="#4AA3F8"/>` +
      `<stop offset="100%" stop-color="#2B88FF"/>` +
      `</linearGradient>` +
      `<radialGradient id="agyOemRed_${uid}" cx="70" cy="24" r="38" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F3533E" stop-opacity="0.96"/>` +
      `<stop offset="55%" stop-color="#C875A8" stop-opacity="0.48"/>` +
      `<stop offset="100%" stop-color="#3C9CF9" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<radialGradient id="agyOemGrn_${uid}" cx="36" cy="36" r="34" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#46BA77" stop-opacity="0.92"/>` +
      `<stop offset="60%" stop-color="#45AEBE" stop-opacity="0.45"/>` +
      `<stop offset="100%" stop-color="#3A9CFB" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>` +
      `<path d="${pathD}" fill="url(#agyOemBase_${uid})"/>` +
      `<path d="${pathD}" fill="url(#agyOemRed_${uid})"/>` +
      `<path d="${pathD}" fill="url(#agyOemGrn_${uid})"/>` +
      `</svg>`
    );
  }

  const ICONS = {
    // 每次读取动态产出独立渐变 ID 的 Google Antigravity 原厂四色标
    get antigravity() {
      return buildAntigravityOemSvg();
    },
    codex: `<svg class="oem-brand-svg oem-codex" viewBox="0 0 24 24" fill="#10A37F" aria-hidden="true"><path fill="#10A37F" d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`,
    claude: `<svg class="oem-brand-svg oem-claude" viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`,
    folder: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.5h5.5a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2z"/></svg>`,
    folderOpen: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.5h5.3a1.1 1.1 0 0 1 1.1 1.1v1H3.4a1.1 1.1 0 0 0-1.05.78L1.8 11.8z"/><path d="M2.1 12.2l1.2-4.6a1 1 0 0 1 .97-.75h9.9a.8.8 0 0 1 .77 1.02l-1.1 4.1a1.2 1.2 0 0 1-1.16.88H3.1a1 1 0 0 1-1-.65z"/></svg>`,
    file: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.8h5.2l3.3 3.3v9.1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z"/><path d="M9.2 1.8v3.3h3.3"/></svg>`,
    codeFile: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.8h5.2l3.3 3.3v9.1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z"/><path d="M6.4 9.2L5 10.6 6.4 12"/><path d="M9.6 9.2l1.4 1.4L9.6 12"/></svg>`,
    edit: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.5l2.2 2.2-7.6 7.6-2.9.7.7-2.9 7.6-7.6z"/></svg>`,
    pin: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.8 2.2l4 4-1.4 1.4-1.1-.4-2.5 2.5.4 1.8-1.2 1.2-2.2-2.2-3 3-.6-.6 3-3-2.2-2.2 1.2-1.2 1.8.4 2.5-2.5-.4-1.1z"/></svg>`,
    archive: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="3" rx="0.8"/><path d="M3.2 5.5v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.5"/><path d="M6.4 8.8h3.2"/></svg>`,
    trash: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 4.4h10.4"/><path d="M6 4.4V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4"/><path d="M4.2 4.4l.7 8.4a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.4"/></svg>`,
    terminal: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6"/><path d="M4.6 6.2L6.8 8 4.6 9.8"/><path d="M8.4 9.8h3"/></svg>`,
    diff: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.2 3.5v5"/><path d="M2.7 6h5"/><path d="M8.8 10.5h4.5"/><rect x="1.8" y="1.8" width="12.4" height="12.4" rx="2"/></svg>`,
    history: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.3 5.8"/><path d="M2.3 2.8v3h3"/><path d="M8 5.2v3l2 1.2"/></svg>`,
    branch: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6"/><path d="M11.5 7c0 2.5-2 3-7 3.5"/></svg>`,
    worktree: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.4" width="5.2" height="5.2" rx="1"/><rect x="8.8" y="8.4" width="5.2" height="5.2" rx="1"/><path d="M7.2 5h2.2a1.6 1.6 0 0 1 1.6 1.6v1.8"/></svg>`,
    sparkle: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.35 3.65L13 7l-3.65 1.35L8 12l-1.35-3.65L3 7l3.65-1.35z"/><path d="M12.6 10.8l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55z"/></svg>`,
    chatPlus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.4 3.2h11.2a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.2l-3.2 2.4v-2.4H2.4a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1z"/><path d="M8 5.2v4.2M5.9 7.3h4.2"/></svg>`,
    memory: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="3.6" rx="5" ry="1.8"/><path d="M3 3.6v4.2c0 1 2.24 1.8 5 1.8s5-.8 5-1.8V3.6"/><path d="M3 7.8v4.2c0 1 2.24 1.8 5 1.8s5-.8 5-1.8V7.8"/></svg>`,
    book: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 3.4c1.8-.6 3.8-.4 5.8.6 2-1 4-1.2 5.8-.6v9.2c-1.8-.6-3.8-.4-5.8.6-2-1-4-1.2-5.8-.6z"/><path d="M8 4v9.2"/></svg>`,
    filePlus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.8h5.2l3.3 3.3v9.1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z"/><path d="M9.2 1.8v3.3h3.3"/><path d="M7.8 7.6v3.6M6 9.4h3.6"/></svg>`,
    upload: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 10.4V3.2"/><path d="M5.2 5.8L8 3l2.8 2.8"/><path d="M2.6 10.8v2a1 1 0 0 0 1 1h8.8a1 1 0 0 0 1-1v-2"/></svg>`,
    window: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.6" width="12" height="10.8" rx="1.5"/><path d="M2 5.8h12"/><path d="M5.4 5.8v7.6"/></svg>`,
    globe: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M2.4 8h11.2"/><path d="M8 2.2c1.7 1.6 2.6 3.6 2.6 5.8S9.7 12.2 8 13.8C6.3 12.2 5.4 10.2 5.4 8S6.3 3.8 8 2.2z"/></svg>`,
    nestProject: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="1.5" width="6" height="4" rx="1"/><path d="M4.5 7.5v4h3"/><rect x="9" y="9" width="5.5" height="5" rx="1"/></svg>`,
    moveFolder: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.5h5.5a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2z"/><path d="M6 9.2h4.2"/><path d="M8.6 7.6l1.8 1.6-1.8 1.6"/></svg>`,
    promote: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="6.2" width="7.6" height="7.2" rx="1.2"/><path d="M8.8 7.2L13.6 2.4"/><path d="M10 2.4h3.6V6"/></svg>`,
    unlink: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M5.4 8h5.2"/></svg>`,
    clean: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.5l3 3L12.8 5"/><path d="M2.5 4.5h4M2.5 12.5h2.5"/></svg>`,
    allGrid: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1"/></svg>`,
    plus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>`,
    external: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5h6.5V10"/><path d="M12.5 3.5L5.5 10.5"/></svg>`,
    sync: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 5.5h9.8l-2.2-2.2"/><path d="M13.2 10.5H3.4l2.2 2.2"/></svg>`,
    check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg>`,
    home: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 7.4L8 2.8l5.5 4.6"/><path d="M4.2 6.6v6.2a.8.8 0 0 0 .8.8h6a.8.8 0 0 0 .8-.8V6.6"/></svg>`,
    refresh: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.6L13.5 6"/><path d="M13.5 2.8V6h-3.2"/></svg>`,
    sliders: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.2" fill="currentColor"/><circle cx="10.5" cy="8" r="1.2" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.2" fill="currentColor"/></svg>`,
    attach: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.1 7.4l-5.6 5.6a3.4 3.4 0 0 1-4.8-4.8l5.8-5.8a2.2 2.2 0 0 1 3.1 3.1l-5.7 5.7a1.1 1.1 0 0 1-1.6-1.6l5.1-5.1"/></svg>`,
    turnRail: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="3" r="1.5" fill="currentColor" stroke="none"/><path d="M8 5.6v2.2"/><circle cx="8" cy="10" r="1.5" fill="currentColor" stroke="none"/><circle cx="8" cy="13.5" r="1.8"/></svg>`,
    more: `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.4" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.6" cy="8" r="1.2"/></svg>`,
  };

  const CODE_EXTS = new Set([
    "py", "js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "md", "mdx",
    "html", "htm", "css", "scss", "sh", "zsh", "bash", "toml", "yaml", "yml",
    "rs", "go", "c", "cc", "cpp", "h", "hpp", "java", "kt", "swift", "rb",
    "php", "sql", "ipynb", "xml", "vue", "svelte", "dockerfile", "makefile",
  ]);

  const state = {
    projects: [],
    sessions: [],
    standaloneSessions: [],
    counts: { all: 0, antigravity: 0, codex: 0, claude: 0 },
    activityCounts: { running: 0, needsYou: 0, unread: 0, total: 0 },
    capabilities: {},
    hasGitLens: false,
    enabledHarnesses: CATALOG.map((c) => c.id),
    activeHarness: "antigravity",
    activeSessionKey: "",
    activeFilePath: "",
    editingSessionKey: "",
    editingProjectId: "",
    editingFsKey: "",
    revealLabel: "Reveal in Finder",
    isPointerOverList: false,
    pendingRenderAfterHover: false,
    forceNextStateRender: false,
    filterHarness: "all",
    expandedProjects: new Set(),
    userExpandedProjects: new Set(),
    shownProjectFiles: new Set(),
    expandedDirs: new Set(),
    expandedSessionFiles: new Set(),
    collapsedSessionSubdirs: new Set(),
    toggledSessionSubdirs: new Set(),
    dirCache: new Map(),
  };

  let restoredFromVscodeState = false;
  let pendingRestoredScrollTop = 0;
  let scrollSaveTimer = null;
  let lastUserScrollAt = 0;
  let programmaticScrollUntil = 0;
  let lastAutoScrolledSessionKey = "";
  let pendingSessionClick = 0;
  let sessionClickSequence = Date.now();
  let acknowledgedClick = 0;

  // 同时拒绝点击确认之前和确认之后才送达的旧焦点消息。
  function acceptsFocusMessage(sequence) {
    if (Number.isFinite(sequence) && sequence < acknowledgedClick) return false;
    if (pendingSessionClick && sequence !== pendingSessionClick) return false;
    if (Number.isFinite(sequence)) acknowledgedClick = sequence;
    pendingSessionClick = 0;
    return true;
  }

  /* ---- 实心从右向左渐变 + 3D 凸起像素涌动渲染引擎（深色→浅色→白 · Antigravity 蓝 · Codex 绿 · Claude 紫 · 协同项目实时混色） ---- */
  const PIXEL_PRISM_PALETTES = {
    light: {
      antigravity: {
        // 实心基底从右(0)向左(1)连续渐变色带：深宝蓝 → 蔚蓝 → 清透天蓝 → 冰晶浅蓝 → 纯白
        bgStops: [
          [0.0, "rgba(30, 74, 212, 0.78)"],
          [0.28, "rgba(59, 130, 246, 0.70)"],
          [0.56, "rgba(132, 192, 254, 0.68)"],
          [0.80, "rgba(214, 235, 255, 0.82)"],
          [1.0, "rgba(255, 255, 255, 0.96)"],
        ],
        // 凸起像素顶面色带（比同位置基底亮半阶，体现向上凸起受光感）
        ramp: [
          [37, 99, 235],
          [72, 148, 250],
          [147, 202, 255],
          [224, 240, 255],
          [255, 255, 255],
        ],
        // 凸起像素右下 1px 立体厚度阴影色带（从深海蓝平滑过渡至左端冰天蓝，让左端白像素也有清晰立体浮雕边）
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
        // 深色主题实心从右向左渐变：右端深邃皇家蓝 → 中段清亮蔚蓝 → 左端柔和冰蓝微光（既保留实心渐变，又确保左侧白字高对比锐利）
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

  // 渐变色阶数与透明度分档：实心水平渐变铺底 + 14 档柔顺淡入淡出透明度查找表，彻底消除像素突现闪烁
  const PRISM_ALPHA_LEVELS = 14;
  const PRISM_TONE_STEPS = 12;
  const prismLutCache = new Map();
  const prismOverlayCache = new Map();
  const prismBuckets = { tiles: [], extrude: [], spec: [] };
  let pixelPrismRafId = 0;
  let pixelPrismLastDrawAt = 0;

  // 预生成 256 项 Murmur3 雪崩乱序哈希表与二维各向同性平滑噪声函数：100% 消除线性同余伪随机造成的斜向条纹，生成圆润自然的从右向左 3D 像素涌浪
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

  // 二维各向同性双线性平滑噪声（无任何方向倾角偏置，传入 x + speed * t 即可产生纯粹从右向左翻涌的圆润 3D 像素起伏）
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
  // 判断当前是否应关闭像素流动动画（系统“减少动态效果”或 VS Code 的 workbench.reduceMotion）
  function isPrismMotionReduced() {
    if (document.body && document.body.classList.contains("vscode-reduce-motion")) return true;
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  // 判断当前侧栏是否处于浅色主题（决定使用浅色或深色实心渐变色带）
  function isPrismLightTheme() {
    const cl = document.body ? document.body.classList : null;
    return Boolean(cl && (cl.contains("vscode-light") || cl.contains("vscode-high-contrast-light")));
  }

  // 在多段 RGB 色带中按 t ∈ [0, 1] 平滑线性插值，生成从深色→浅色→纯白的连续过渡色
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

  // 协同项目的实时配色：严格只取实际参与的模型（如 "collab:antigravity+codex" = 蓝+绿），构建从右向左的实心多色→白渐变底与各自凸起像素色轨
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
      const alpha = isLight ? (0.74 - idx * 0.05) : (0.80 - idx * 0.12);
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
    return {
      tracks,
      bgStops,
      specular: modeMap.collab.specular,
    };
  }

  // 构建并缓存“实心渐变底 + 12 档深浅色阶 × 10 档凸起强度”查找表
  function getPrismLut(isLight, themeKey) {
    const key = (isLight ? "L:" : "D:") + themeKey;
    const hit = prismLutCache.get(key);
    if (hit) return hit;
    const modeMap = isLight ? PIXEL_PRISM_PALETTES.light : PIXEL_PRISM_PALETTES.dark;
    const collabPal = buildCollabPalette(modeMap, themeKey, isLight);
    const singlePal = modeMap[themeKey] || modeMap.claude;
    const tracks = collabPal ? collabPal.tracks : [singlePal];
    const bgStops = collabPal ? collabPal.bgStops : singlePal.bgStops;
    const T = PRISM_TONE_STEPS;
    const L = PRISM_ALPHA_LEVELS;
    const tLen = tracks.length;

    const aMin = isLight ? 0.10 : 0.08;
    const aSpan = isLight ? 0.86 : 0.82;
    const facetStyles = [];
    const extrudeStyles = [];

    for (let tr = 0; tr < tLen; tr++) {
      const pal = tracks[tr];
      for (let ti = 0; ti < T; ti++) {
        const toneT = ti / (T - 1);
        const rgb = sampleColorRamp(pal.ramp, toneT);
        const exRgb = sampleColorRamp(pal.extrude, toneT * 0.92);
        const exA = isLight ? (0.48 - toneT * 0.14) : (0.64 - toneT * 0.26);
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
      const a = Math.min(0.94, (isLight ? 0.40 : 0.30) + ((lv + 1) / L) * 0.50);
      specStyles.push(`rgba(${sp[0]},${sp[1]},${sp[2]},${a.toFixed(3)})`);
    }

    const lut = { bgStops, facetStyles, extrudeStyles, specStyles, tLen, bucketCount: tLen * T * L };
    prismLutCache.set(key, lut);
    return lut;
  }

  // 创建（或复用上一帧同一行的）像素棱镜图层：同一会话/项目在列表重绘时沿用原画布，避免闪烁
  function createPixelPrismOverlay(themeKey, variant, cacheKey, isIdle) {
    const theme = themeKey || "claude";
    const v = variant || "session";
    const idleFlag = isIdle ? "1" : "0";
    if (cacheKey) {
      const cached = prismOverlayCache.get(cacheKey);
      if (cached && cached.dataset.prismTheme === theme && cached.dataset.prismVariant === v) {
        cached.dataset.prismIdle = idleFlag;
        const innerCv = cached.firstElementChild;
        if (innerCv) innerCv.dataset.prismIdle = idleFlag;
        return cached;
      }
    }
    const wrap = document.createElement("span");
    wrap.className = "session-ultra-fx pixel-prism-fx is-" + v;
    wrap.dataset.prismTheme = theme;
    wrap.dataset.prismVariant = v;
    wrap.dataset.prismIdle = idleFlag;
    wrap.setAttribute("aria-hidden", "true");
    const cv = document.createElement("canvas");
    cv.className = "pixel-prism-canvas";
    cv.dataset.prismTheme = theme;
    cv.dataset.prismVariant = v;
    cv.dataset.prismIdle = idleFlag;
    wrap.appendChild(cv);
    if (cacheKey) prismOverlayCache.set(cacheKey, wrap);
    return wrap;
  }

  // 预计算破碎棱镜像素粒子场：在精细网格基础上注入 ±1 物理像素微碎裂偏移与多尺寸棱镜碎块比例，打破死板瓷砖感，呈现真实破碎棱镜颗粒
  function ensurePrismGeometry(cv) {
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (w < 12 || h < 10) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    const prev = cv.__prismGeo;
    if (prev && prev.bw === bw && prev.bh === bh) return prev;

    cv.width = bw;
    cv.height = bh;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    const isProject = cv.dataset.prismVariant === "project";
    // 高密度饱满破碎棱镜网格（2x Retina 下 5~6px 紧凑步进，像素尺寸加大一档至 3px/4px/5px/6px 混排，颗粒更饱满密集且保留 1px 清晰晶面缝隙）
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
    const radius = isProject ? 7 : 7.5;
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
      const cssGy = (basePy / dpr) / 2.6;
      // -1 表示顶部，0 表示中轴，+1 表示底部
      const vNorm = (cy - halfH) / Math.max(1, halfH);
      for (let gx = 0; gx < cols; gx++) {
        const basePx = originX + gx * pitch;
        const cx = (basePx + midTile * 0.5) / dpr;
        const qx = Math.abs(cx - halfW) - (halfW - radius);
        const outDist =
          Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
        if (-outDist < 0.85) continue;

        const u = Math.min(1, Math.max(0, cx / Math.max(1, w)));
        const cssGx = (basePx / dpr) / 2.6;
        let hMix = Math.imul((gx + 37) ^ Math.imul(gy + 91, 0x27d4eb2d), 0x85ebca6b);
        hMix = Math.imul(hMix ^ (hMix >>> 13), 0xc2b2ae35);
        hMix = (hMix ^ (hMix >>> 16)) >>> 0;
        const cPhase = ((hMix & 0x3ff) / 1024) * 6.28318;
        // 适度 ±1 物理像素微碎裂错位，既打破整齐方砖网格的机械感，又避免大颗粒相互挤压重叠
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

    const n = tmpX.length;
    const geo = {
      ctx,
      bw,
      bh,
      n,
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
      theme: cv.dataset.prismTheme || "claude",
      isProject,
      liftPx: Math.max(1, Math.round(0.75 * dpr)),
    };
    cv.__prismGeo = geo;
    return geo;
  }

  // 取出（并清空复用）指定数量的颜色分桶，避免每帧重新分配数组造成 GC 抖动
  function resetPrismBucketList(list, count) {
    for (let k = 0; k < count; k++) {
      if (list[k]) list[k].length = 0;
      else list[k] = [];
    }
    return list;
  }

  // 批量填充破碎棱镜像素分桶（每 4 项 x,y,w,h 支持正方形微像素与长方形棱镜碎晶片混排）：mode=-1 画右下 1px 立体底棱，mode=1 画左上 1px 高光晶棱
  function fillPrismBucket(ctx, style, coords, mode) {
    if (!coords.length) return;
    ctx.fillStyle = style;
    ctx.beginPath();
    if (mode > 0) {
      for (let k = 0; k < coords.length; k += 4) {
        const x = coords[k];
        const y = coords[k + 1];
        const sw = coords[k + 2];
        const sh = coords[k + 3];
        if (sw < 3 || sh < 3) continue;
        ctx.rect(x, y, sw, 1);
        ctx.rect(x, y + 1, 1, sh - 2);
      }
    } else if (mode < 0) {
      for (let k = 0; k < coords.length; k += 4) {
        const x = coords[k];
        const y = coords[k + 1];
        const sw = coords[k + 2];
        const sh = coords[k + 3];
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

  // 绘制【实心从右向左渐变 + 火箭尾烟喷涌流体动力学 + 棱镜破碎立体像素颗粒】
  function drawPixelPrismFrame(cv, timeSec, isLight) {
    const geo = ensurePrismGeometry(cv);
    if (!geo) return false;
    const ctx = geo.ctx;
    const lut = getPrismLut(isLight, geo.theme);
    const T = PRISM_TONE_STEPS;
    const L = PRISM_ALPHA_LEVELS;
    const tLen = lut.tLen;
    const isIdle = cv.dataset.prismIdle === "1";

    const tiles = resetPrismBucketList(prismBuckets.tiles, lut.bucketCount);
    const extrude = resetPrismBucketList(prismBuckets.extrude, tLen * T);
    const spec = resetPrismBucketList(prismBuckets.spec, L);

    // 60fps 丝滑连续从右向左（+gx + speed * t）火箭尾烟喷涌：连续平流速度避免跨格跳帧频闪，全平滑 Hermite 过渡消除硬切闪烁
    const jetCore = timeSec * 4.2;
    const plumeRoll = timeSec * 2.65;
    const eddyRoll = timeSec * 1.45;
    const sparkFly = timeSec * 5.2;
    const trackShift = timeSec * 1.65;
    const {
      xs,
      ys,
      us,
      vs,
      gxs,
      gys,
      cellPhases,
      hashMod,
      sparkTile,
      smallTile,
      midTile,
      crestTile,
      liftPx,
    } = geo;

    for (let i = 0; i < geo.n; i++) {
      // u: 1.0 为右侧高压深色核心喷口，0.0 为左侧渐浅至纯白与飞溅碎晶扩散端；vAbs: 0 为喷流中轴，1 为上下边缘
      const u = us[i];
      const vAbs = Math.abs(vs[i]);
      const gx = gxs[i];
      const gy = gys[i];
      const cp = cellPhases[i];
      const hm = hashMod[i];

      // 火箭尾烟锥形扩散包络：右端喷口紧实高能，向左喷涌时翻滚膨胀铺满整条卡片
      const coneSpread = 0.64 + (1 - u) * 0.66;
      const radialFalloff = Math.max(0, (vAbs - coneSpread) * 0.24);

      // 域扭曲二维湍流：模拟尾烟从右向左高速喷射时的涡旋翻滚气团（各向同性 0 斜纹）
      const warpX = (prismValueNoise2D(gx * 0.25 + eddyRoll, gy * 0.29 + 7.3) - 0.5) * 1.65;
      const warpY = (prismValueNoise2D(gx * 0.23 + eddyRoll * 1.12, gy * 0.27 + 23.9) - 0.5) * 1.45;
      const scale = 0.19 + u * 0.07;
      const billow = prismValueNoise2D(gx * scale + plumeRoll + warpX, gy * 0.24 + warpY + 3.1);
      const jetStream = prismValueNoise2D(gx * 0.42 + jetCore, gy * 0.50 + warpY * 0.45 + 19.7);

      // 连续平滑飞溅棱镜碎晶场（使用 smoothstep 替代二值跳变，彻底消除单帧闪烁跳变）
      const rawSpark = (Math.sin(gx * 0.48 + sparkFly + cp * 1.6) + 1) * 0.5;
      const sparkEnvRaw = Math.min(
        1,
        Math.max(0, (prismValueNoise2D(gx * 0.52 + sparkFly * 0.55, gy * 0.54 + 53.1) - 0.28) / 0.38)
      );
      const sparkEnv = 0.30 + 0.70 * sparkEnvRaw * sparkEnvRaw * (3 - 2 * sparkEnvRaw);
      const sharpSpark = rawSpark * rawSpark * sparkEnv;

      const surge =
        billow * 0.45 +
        jetStream * 0.31 +
        sharpSpark * 0.24 +
        u * 0.17 -
        radialFalloff;

      // 高密度颗粒覆盖（约 76%~84% 区域涌动饱满立体棱镜像素，彻底消除大块空白秃斑，同时保留波谷起伏与 1px 晶缝呼吸感）
      const baseThresh = isIdle ? 0.35 : geo.isProject ? 0.27 : 0.25;
      const thresh = baseThresh + (1 - u) * 0.04;
      if (surge < thresh) continue;

      const lift = Math.min(1, (surge - thresh) / (0.90 - thresh));
      // 棱镜碎面折射差：相邻碎像素在色阶上跳变 ±2 档（深色晶面与亮白高光碎晶交错闪烁）
      const facetJitter = ((hm % 7) - 3) * 0.062;

      const isCrest = lift > 0.56;
      const isMid = !isCrest && lift > 0.26;
      const isSpark = !isCrest && sharpSpark > 0.50 && lift > 0.18;

      // 多形态饱满破碎棱镜颗粒：大号 3D 核心凸起块 + 横向喷射矩形棱镜晶片 + 饱满中粒像素 + 飞溅火花粒
      let sw;
      let sh;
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

      // 沿喷涌流向从右(u=1 深色 0.0)向左(u=0 浅色→纯白 1.0)平滑渐变，飞溅火花与高凸起晶面折射出更亮色阶
      const horizFade = 1 - u;
      const sparkBright = isSpark ? 0.18 : 0;
      const tonePos = Math.min(1, Math.max(0, horizFade * 0.86 + lift * 0.18 + sparkBright + facetJitter));
      const ti = Math.min(T - 1, Math.max(0, Math.round(tonePos * (T - 1))));

      let trackIdx = 0;
      if (tLen > 1) {
        const cNoise = prismValueNoise2D(gx * 0.19 + trackShift + warpX * 0.42, gy * 0.23 + 41.5);
        trackIdx = Math.min(tLen - 1, Math.max(0, Math.floor(cNoise * tLen * 1.45 + (hm % tLen) * 0.35) % tLen));
      }

      // 连续平滑淡入淡出曲线（消除越过阈值瞬间的透明度硬跳变，让流动如丝般顺滑）
      const smoothLift = lift * lift * (3 - 2 * lift);
      const leftEase = isLight ? 1.0 : (0.30 + u * 0.70);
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

    // 第 1 层：100% 实心水平从右向左连续渐变基底（右深色 → 中浅色 → 左纯白，伴随喷口柔和呼吸推进，绝无斜纹与空洞）
    const pulse = Math.sin(timeSec * 2.65) * (geo.bw * 0.03);
    const bgGrad = ctx.createLinearGradient(geo.bw + pulse, 0, pulse, 0);
    for (let k = 0; k < lut.bgStops.length; k++) {
      bgGrad.addColorStop(lut.bgStops[k][0], lut.bgStops[k][1]);
    }
    ctx.globalAlpha = isIdle ? 0.68 : 1.0;
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, geo.bw, geo.bh);
    ctx.globalAlpha = 1.0;

    // 第 2 层：在实心渐变之上批量绘制从右向左翻滚喷涌的棱镜破碎 3D 凸起像素颗粒与飞溅微晶片
    for (let ei = 0; ei < tLen * T; ei++) {
      fillPrismBucket(ctx, lut.extrudeStyles[ei], extrude[ei], -1);
    }
    for (let bi = 0; bi < lut.bucketCount; bi++) {
      fillPrismBucket(ctx, lut.facetStyles[(bi / L) | 0][bi % L], tiles[bi], 0);
    }
    for (let lv = 0; lv < L; lv++) {
      fillPrismBucket(ctx, lut.specStyles[lv], spec[lv], 1);
    }
    cv.__prismPainted = true;
    return true;
  }

  // 立即重绘所有在视口内的像素棱镜画布（用于首帧、主题切换、窗口尺寸变化与减少动态模式）
  function paintVisiblePrisms(nowMs, onlyUnpainted) {
    const canvases = document.querySelectorAll("canvas.pixel-prism-canvas");
    if (!canvases.length) return { painted: 0, inViewport: 0 };
    const isLight = isPrismLightTheme();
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

  // 驱动像素流动的共享 60fps 帧循环：在视口内保持满帧 60fps 丝滑渲染，当所有棱镜画布滚出视口外时自动休眠零开销，滚动回来瞬间唤醒
  function stepPixelPrismLoop(nowMs) {
    pixelPrismRafId = 0;
    if (document.hidden || isPrismMotionReduced()) return;
    if (!document.querySelector("canvas.pixel-prism-canvas")) return;
    if (nowMs - pixelPrismLastDrawAt >= 15) {
      pixelPrismLastDrawAt = nowMs;
      const res = paintVisiblePrisms(nowMs, false);
      if (res.inViewport === 0) return;
    }
    pixelPrismRafId = window.requestAnimationFrame(stepPixelPrismLoop);
  }

  // 列表重绘或滚动后调用：清理已离开页面的缓存图层，同步补画刚进入视口的画布，并按需唤醒 60fps 帧循环
  function ensurePixelPrismLoop() {
    for (const [k, wrap] of prismOverlayCache) {
      if (!wrap.isConnected) prismOverlayCache.delete(k);
    }
    if (document.hidden) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const res = paintVisiblePrisms(now, true);
    if (pixelPrismRafId || isPrismMotionReduced()) return;
    if (res.inViewport === 0) return;
    pixelPrismRafId = window.requestAnimationFrame(stepPixelPrismLoop);
  }

  // 主题、尺寸或可见性变化时强制整体重绘一次（减少动态模式下也能立刻换成正确配色）
  function forceRepaintPrisms() {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    paintVisiblePrisms(now, false);
    ensurePixelPrismLoop();
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) forceRepaintPrisms();
  });
  window.addEventListener("resize", forceRepaintPrisms);
  window.addEventListener("focus", forceRepaintPrisms);
  if (typeof MutationObserver === "function" && document.body) {
    new MutationObserver(forceRepaintPrisms).observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  try {
    const saved = typeof vscode.getState === "function" ? vscode.getState() : null;
    if (saved && typeof saved === "object") {
      restoredFromVscodeState = true;
      if (typeof saved.filterHarness === "string" && saved.filterHarness) {
        state.filterHarness = saved.filterHarness;
      }
      if (typeof saved.activeHarness === "string" && saved.activeHarness) {
        state.activeHarness = saved.activeHarness;
      }
      if (typeof saved.activeSessionKey === "string") {
        state.activeSessionKey = saved.activeSessionKey;
        lastAutoScrolledSessionKey = saved.activeSessionKey;
      }
      if (typeof saved.activeFilePath === "string") {
        state.activeFilePath = saved.activeFilePath;
      }
      for (const key of [
        "expandedProjects",
        "userExpandedProjects",
        "shownProjectFiles",
        "expandedDirs",
        "expandedSessionFiles",
        "collapsedSessionSubdirs",
        "toggledSessionSubdirs",
      ]) {
        if (Array.isArray(saved[key])) {
          state[key] = new Set(saved[key]);
        }
      }
      pendingRestoredScrollTop = Number(saved.scrollTop) || 0;
    }
  } catch {}

  // 将左侧树的展开状态、当前筛选模型、选中会话及滚动位置持久化到 VS Code Webview 状态中
  function savePersistedUiState() {
    try {
      if (typeof vscode.setState !== "function") return;
      vscode.setState({
        filterHarness: state.filterHarness,
        activeHarness: state.activeHarness,
        activeSessionKey: state.activeSessionKey,
        activeFilePath: state.activeFilePath,
        expandedProjects: Array.from(state.expandedProjects),
        userExpandedProjects: Array.from(state.userExpandedProjects),
        shownProjectFiles: Array.from(state.shownProjectFiles),
        expandedDirs: Array.from(state.expandedDirs),
        expandedSessionFiles: Array.from(state.expandedSessionFiles).slice(-300),
        collapsedSessionSubdirs: Array.from(state.collapsedSessionSubdirs).slice(-300),
        toggledSessionSubdirs: Array.from(state.toggledSessionSubdirs).slice(-300),
        scrollTop:
          typeof listContainer !== "undefined" && listContainer
            ? listContainer.scrollTop
            : pendingRestoredScrollTop,
      });
    } catch {}
  }

  const filterChips = document.getElementById("filterChips");
  const listContainer = document.getElementById("listContainer");
  const newBtn = document.getElementById("newBtn");
  const newPopover = document.getElementById("newPopover");
  const newPopoverItems = document.getElementById("newPopoverItems");
  const toolsBtn = document.getElementById("toolsBtn");
  const toolsPopover = document.getElementById("toolsPopover");
  const toolsPopoverItems = document.getElementById("toolsPopoverItems");
  const ctxMenu = document.getElementById("ctxMenu");
  const hoverTip = document.createElement("div");
  hoverTip.className = "hover-fullname-tip";
  document.body.appendChild(hoverTip);
  let hoverTipTimer = null;

  // 隐藏长标题截断时悬浮显示的完整名称浮签
  function hideHoverFullName() {
    if (hoverTipTimer) {
      clearTimeout(hoverTipTimer);
      hoverTipTimer = null;
    }
    hoverTip.classList.remove("visible");
  }

  // 鼠标悬停在显示不全的标题上时，弹出小浮签显示完整名字，并限制在侧边栏宽度内防止右侧被裁掉
  document.addEventListener("mouseover", (e) => {
    if (e.target?.closest?.(".proj-actions, .session-actions, .file-collab-act, .ctx-menu, .new-popover")) {
      hideHoverFullName();
      return;
    }
    const target = e.target?.closest?.(".session-title, .proj-name, .tree-label, .tree-summary, .popover-model");
    if (!target || target.scrollWidth <= target.clientWidth + 1) {
      hideHoverFullName();
      return;
    }
    const fullText = (target.textContent || "").trim();
    if (!fullText) return;
    if (hoverTipTimer) clearTimeout(hoverTipTimer);
    hoverTipTimer = setTimeout(() => {
      const rect = target.getBoundingClientRect();
      const maxW = Math.max(120, Math.min(248, window.innerWidth - 12));
      hoverTip.style.maxWidth = `${maxW}px`;
      hoverTip.style.left = "6px";
      hoverTip.textContent = fullText;
      hoverTip.classList.add("visible");
      const tipW = Math.min(maxW, hoverTip.offsetWidth || maxW);
      const tipH = hoverTip.offsetHeight || 26;
      const left = Math.max(6, Math.min(rect.left, window.innerWidth - tipW - 6));
      const top =
        rect.bottom + 6 + tipH > window.innerHeight
          ? Math.max(6, rect.top - tipH - 5)
          : rect.bottom + 6;
      hoverTip.style.left = `${Math.round(left)}px`;
      hoverTip.style.top = `${Math.round(top)}px`;
    }, 340);
  });
  document.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget || !e.relatedTarget.closest?.(".session-title, .proj-name, .tree-label, .tree-summary, .popover-model")) {
      hideHoverFullName();
    }
  });
  document.addEventListener("scroll", hideHoverFullName, true);
  document.addEventListener("mousedown", hideHoverFullName, true);

  /* ---- 通用小组件：右键菜单、行内输入框、图标颜色 / Shared UI primitives ---- */

  // 打开顶栏右上角 `+` 新建旗舰模型聊天菜单
  function openPopover() {
    closeCtxMenu();
    closeToolsPopover();
    newPopover.classList.add("open");
    newBtn.classList.add("open");
  }

  // 收起顶栏 `+` 新建聊天菜单
  function closePopover() {
    newPopover.classList.remove("open");
    newBtn.classList.remove("open");
  }

  // 打开顶栏 `Tools` 工具弹出菜单并刷新实时 Token 用量摘要
  function openToolsPopover() {
    closeCtxMenu();
    closePopover();
    buildToolsPopover();
    if (toolsPopover) toolsPopover.classList.add("open");
    if (toolsBtn) toolsBtn.classList.add("open");
  }

  // 收起顶栏 `Tools` 工具弹出菜单
  function closeToolsPopover() {
    if (toolsPopover) toolsPopover.classList.remove("open");
    if (toolsBtn) toolsBtn.classList.remove("open");
  }

  let ctxMenuAnchor = null;

  // 关闭当前打开的右键或 `⋯` 操作菜单并移除锚点行高亮
  function closeCtxMenu() {
    if (ctxMenuAnchor) {
      ctxMenuAnchor.classList.remove("menu-open");
      ctxMenuAnchor.closest?.(".project-header, .session-item, .tree-row")?.classList.remove("menu-active");
      ctxMenuAnchor = null;
    }
    ctxMenu.classList.remove("open");
    ctxMenu.innerHTML = "";
  }

  // 按给定菜单项配置填充操作菜单 DOM（支持分割线、图标与危险红色项）
  function populateContextMenuEntries(entries) {
    ctxMenu.innerHTML = "";
    for (const entry of entries) {
      if (entry.separator) {
        const sep = document.createElement("div");
        sep.className = "ctx-sep";
        ctxMenu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.className = "ctx-item" + (entry.danger ? " danger" : "");
      btn.setAttribute("role", "menuitem");
      btn.innerHTML = (entry.icon || "") + "<span></span>";
      btn.querySelector("span").textContent = entry.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeCtxMenu();
        entry.onClick();
      });
      ctxMenu.appendChild(btn);
    }
  }

  // 通用右键菜单，自动限制在视口内避免裁切 / Unified viewport-clamped context menu
  function openContextMenu(e, entries) {
    e.preventDefault();
    e.stopPropagation();
    hideHoverFullName();
    closePopover();
    closeToolsPopover();
    closeCtxMenu();
    populateContextMenuEntries(entries);

    ctxMenu.classList.add("open");
    const w = Math.max(ctxMenu.offsetWidth || 170, 170);
    const h = Math.max(ctxMenu.offsetHeight || 110, 110);
    ctxMenu.style.left = Math.min(e.clientX, Math.max(6, window.innerWidth - w - 8)) + "px";
    ctxMenu.style.top = Math.min(e.clientY, Math.max(6, window.innerHeight - h - 8)) + "px";
  }

  // 点击行尾极简 `⋯` 微按钮时贴合锚点展开菜单（再次点击同一按钮自动收起，零大块悬浮工具条遮挡防误触）
  // Open or toggle the unified labeled menu anchored neatly to a row's compact `⋯` button
  function openContextMenuFromButton(anchorEl, entries) {
    hideHoverFullName();
    closePopover();
    closeToolsPopover();
    if (ctxMenu.classList.contains("open") && ctxMenuAnchor === anchorEl) {
      closeCtxMenu();
      return;
    }
    closeCtxMenu();
    populateContextMenuEntries(entries);
    ctxMenuAnchor = anchorEl;
    anchorEl.classList.add("menu-open");
    anchorEl.closest?.(".project-header, .session-item, .tree-row")?.classList.add("menu-active");

    ctxMenu.classList.add("open");
    const rect = anchorEl.getBoundingClientRect();
    const w = Math.max(ctxMenu.offsetWidth || 172, 172);
    const h = Math.max(ctxMenu.offsetHeight || 110, 110);
    const left = Math.max(6, Math.min(rect.right - w, window.innerWidth - w - 6));
    const top =
      rect.bottom + 4 + h > window.innerHeight
        ? Math.max(6, rect.top - h - 4)
        : rect.bottom + 4;
    ctxMenu.style.left = `${Math.round(left)}px`;
    ctxMenu.style.top = `${Math.round(top)}px`;
  }

  // 通用行内重命名输入框 / Unified inline rename input for sessions and projects
  function createInlineInput(initialValue, onCommit, onCancel) {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "rename-input";
    input.value = initialValue || "";
    let done = false;

    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        if (done) return;
        done = true;
        onCommit(input.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (done) return;
        done = true;
        onCancel();
      }
    });
    input.addEventListener("blur", () => {
      if (done) return;
      done = true;
      onCommit(input.value);
    });
    return input;
  }

  // 下一帧自动聚焦并全选当前行内重命名输入框中的文字
  function focusInlineInput() {
    requestAnimationFrame(() => {
      const input = document.querySelector(".rename-input");
      if (input) {
        input.focus();
        input.select();
      }
    });
  }

  // 判断当前侧边栏是否正处于会话、项目或文件的行内重命名输入态
  function isEditingAny() {
    return Boolean(state.editingSessionKey || state.editingProjectId || state.editingFsKey);
  }

  // 取消当前正在进行的任何行内重命名并还原列表显示
  function cancelAnyEdit() {
    if (!isEditingAny()) return;
    state.editingSessionKey = "";
    state.editingProjectId = "";
    state.editingFsKey = "";
    renderAll();
  }

  // 统一管理会话、项目、文件三类行内重命名状态，确保同一时刻只有一个输入框处于编辑态
  function startInlineEdit(field, value) {
    if (!value) return;
    closeCtxMenu();
    closePopover();
    closeToolsPopover();
    state.editingSessionKey = "";
    state.editingProjectId = "";
    state.editingFsKey = "";
    state[field] = value;
    renderAll();
    focusInlineInput();
  }

  // 进入指定会话标题的行内重命名状态
  function startSessionRename(key) {
    startInlineEdit("editingSessionKey", key);
  }

  // 进入指定项目名称的行内重命名状态
  function startProjectRename(projId) {
    startInlineEdit("editingProjectId", projId);
  }

  // 进入指定磁盘文件或子文件夹的行内重命名状态
  function startFsEntryRename(fsKey) {
    startInlineEdit("editingFsKey", fsKey);
  }

  // 提交磁盘文件或子文件夹的新名称并通知扩展后端重命名与同步路径映射
  function commitFsEntryRename(oldPath, currentName, rawNewVal) {
    const nextVal = String(rawNewVal || "").trim();
    state.editingFsKey = "";
    if (!oldPath || !nextVal || nextVal === currentName) {
      renderAll();
      return;
    }
    state.forceNextStateRender = true;
    renderAll();
    vscode.postMessage({
      type: "renameFsEntry",
      oldPath,
      newName: nextVal,
    });
  }

  // 乐观更新会话标题并通知后端同步写入对应模型的会话存储
  function commitSessionRename(s, raw) {
    const nextTitle = (raw || "").replace(/\s+/g, " ").trim();
    state.editingSessionKey = "";
    if (!nextTitle || nextTitle === s.title) {
      renderAll();
      return;
    }
    // 乐观更新本地视图，减少等待感 / Optimistic title update before server round-trip
    s.title = nextTitle;
    for (const list of [state.sessions, state.standaloneSessions]) {
      for (const item of list) {
        if (item.harness === s.harness && item.id === s.id) item.title = nextTitle;
      }
    }
    for (const p of state.projects) {
      for (const item of p.sessions || []) {
        if (item.harness === s.harness && item.id === s.id) item.title = nextTitle;
      }
    }
    renderAll();
    state.forceNextStateRender = true;
    vscode.postMessage({
      type: "renameSession",
      harness: s.harness,
      sessionId: s.id,
      newTitle: nextTitle,
      filePath: s.filePath || "",
    });
  }

  // 乐观更新项目名称并通知后端跨三家模型与共享记忆级联改名
  function commitProjectRename(proj, raw) {
    const nextName = (raw || "").replace(/\s+/g, " ").trim();
    state.editingProjectId = "";
    if (!nextName || nextName === proj.name) {
      renderAll();
      return;
    }
    const oldName = proj.name;
    // 在乐观改写前先拍下底层多厂商项目的原始名称快照，保证后端按旧名准确匹配各自配置记录
    const originalBackingProjects = Array.isArray(proj.backingProjects)
      ? proj.backingProjects.map((bp) => ({ ...bp }))
      : [];
    // 先在前端立即更新项目名与子会话归属名，避免等后端刷新的延迟感
    proj.name = nextName;
    if (proj.harnessNames && typeof proj.harnessNames === "object") {
      for (const hk of Object.keys(proj.harnessNames)) proj.harnessNames[hk] = nextName;
    }
    if (Array.isArray(proj.backingProjects)) {
      for (const bp of proj.backingProjects) bp.name = nextName;
    }
    const childKeys = new Set((proj.sessions || []).map((s) => `${s.harness}:${s.id}`));
    for (const s of proj.sessions || []) s.projectName = nextName;
    for (const list of [state.sessions, state.standaloneSessions]) {
      for (const item of list || []) {
        if (item.projectId === proj.id || childKeys.has(`${item.harness}:${item.id}`)) {
          item.projectName = nextName;
        }
      }
    }
    renderAll();
    state.forceNextStateRender = true;
    vscode.postMessage({
      type: "renameProject",
      projectId: proj.id,
      harness: proj.harness,
      rawId: proj.rawId,
      projectPath: proj.path || "",
      oldName,
      backingProjects: originalBackingProjects,
      sessionIds: (proj.sessions || []).filter((s) => s.harness === "codex").map((s) => s.id),
      newName: nextName,
    });
  }

  // 触发项目级统一跨模型协同（支持在任意 Project / Session / 代码或 Markdown 文件上选用任意模型）
  // Trigger Project-first multi-agent collaboration (`continue` | `handoff` | `branch` | `analyze`)
  function triggerCollaborate(payload) {
    closeCtxMenu();
    closePopover();
    closeToolsPopover();
    vscode.postMessage({ type: "collaborate", ...payload });
  }

  // 构造统一的「继续工作 / 跨模型接力 / 新建隔离分支」协同菜单项数组
  function buildCollabMenuEntries(base, { continueLabel, handoffLabel, branchLabel, hasGit = false }) {
    const out = [
      {
        icon: ICONS.chatPlus,
        label: continueLabel,
        onClick: () => triggerCollaborate({ ...base, intent: "continue" }),
      },
    ];
    if (handoffLabel) {
      out.push({
        icon: ICONS.sync,
        label: handoffLabel,
        onClick: () => triggerCollaborate({ ...base, intent: "handoff" }),
      });
    }
    if (hasGit) {
      out.push({
        icon: ICONS.branch,
        label: branchLabel || "Branch in Isolated Worktree…",
        onClick: () => triggerCollaborate({ ...base, intent: "branch" }),
      });
    }
    return out;
  }

  // 向后端发起移除或归档隐藏整个项目的请求（保留本地磁盘源码不动）
  function requestDeleteProject(proj, sessionCount) {
    state.forceNextStateRender = true;
    vscode.postMessage({
      type: "deleteProject",
      projectId: proj.id,
      harness: proj.harness,
      rawId: proj.rawId,
      backingProjects: proj.backingProjects || [],
      name: proj.name,
      projectPath: proj.path || "",
      sessionCount,
    });
  }

  // 根据文件扩展名返回对应的语法图标配色样式类名
  function extClass(ext) {
    if (!ext) return "";
    if (ext === "py" || ext === "ipynb") return "ext-py";
    if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "ext-js";
    if (ext === "ts" || ext === "tsx") return "ext-ts";
    if (ext === "md" || ext === "mdx") return "ext-md";
    if (ext === "json" || ext === "toml" || ext === "yaml" || ext === "yml") return "ext-json";
    if (ext === "html" || ext === "htm" || ext === "xml") return "ext-html";
    if (ext === "css" || ext === "scss") return "ext-css";
    if (ext === "sh" || ext === "zsh" || ext === "bash") return "ext-sh";
    return CODE_EXTS.has(ext) ? "ext-code" : "";
  }

  // 将时间戳格式化为简短的相对时间标签（如 `now`、`5m`、`3h`、`2d`）
  function formatRelTime(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "now";
    const min = Math.floor(diffSec / 60);
    if (min < 60) return min + "m";
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + "h";
    const day = Math.floor(hr / 24);
    if (day < 30) return day + "d";
    const d = new Date(ts);
    return d.getMonth() + 1 + "/" + d.getDate();
  }

  // 返回指定模型在本机当前可用的最佳连接方式标签（`Side Chat` / `CLI` / `Desktop`）
  function capabilityTag(harnessId) {
    const c = state.capabilities[harnessId] || {};
    if (c.hasExtension) return "Side Chat";
    if (c.hasCli) return "CLI";
    if (c.hasDesktopApp) return "Desktop";
    return "Not detected";
  }

  /* ---- 顶部新建旗舰菜单与胶囊切换栏 / Flagship popover & filter pills ---- */

  // 创建弹出菜单中的单条带双行说明的按钮元素
  function createPopoverButton({ iconHtml, iconCls = "", label, sub, onClick }) {
    const btn = document.createElement("button");
    btn.className = "popover-item";
    btn.setAttribute("role", "menuitem");

    const ic = document.createElement("span");
    ic.className = "popover-icon" + (iconCls ? " " + iconCls : "");
    ic.innerHTML = iconHtml || "";

    const text = document.createElement("span");
    text.className = "popover-text";
    const l1 = document.createElement("span");
    l1.className = "popover-model";
    l1.textContent = label;
    const l2 = document.createElement("span");
    l2.className = "popover-harness";
    l2.textContent = sub;
    text.append(l1, l2);
    btn.append(ic, text);
    btn.addEventListener("click", onClick);
    return btn;
  }

  // 直接发起不属于任何 Project 的纯独立新对话（普通对话落入 CONVERSATIONS，绝不混入既有项目）
  function startStandaloneConversation(harnessId, modelLabel = "") {
    const target = harnessId || (state.filterHarness !== "all" ? state.filterHarness : state.activeHarness) || "antigravity";
    const cat = CATALOG.find((c) => c.id === target);
    const chosenModel =
      modelLabel ||
      cat?.flagshipModel ||
      (cat?.models && cat.models[0] ? cat.models[0].label : cat?.name || "");
    closePopover();
    closeToolsPopover();
    closeCtxMenu();
    state.activeHarness = target;
    state.activeSessionKey = "";
    pendingSessionClick = ++sessionClickSequence;
    renderAll();
    vscode.postMessage({
      type: "newSession",
      clickSequence: pendingSessionClick,
      harness: target,
      modelLabel: chosenModel,
      standalone: true,
    });
  }

  // 构建顶栏 `+` 新建旗舰聊天菜单（列出已启用的三家模型入口）
  function buildNewChatPopover() {
    newPopoverItems.innerHTML = "";
    const enabledSet = new Set(state.enabledHarnesses);
    for (const h of CATALOG) {
      if (enabledSet.size > 0 && !enabledSet.has(h.id)) continue;
      const flagship = h.flagshipModel || (h.models && h.models[0] ? h.models[0].label : h.name);
      newPopoverItems.appendChild(
        createPopoverButton({
          iconHtml: ICONS[h.id] || "",
          iconCls: h.id,
          label: flagship,
          sub: `${h.name} · Standalone Chat · ${capabilityTag(h.id)}`,
          onClick: (e) => {
            e.stopPropagation();
            startStandaloneConversation(h.id, flagship);
          },
        })
      );
    }
  }

  // 构建精简纯粹的顶栏 `Tools` 全局菜单（仅保留真正跨项目全局的高频入口，砍掉与项目右键菜单、悬浮轮次条或系统维护二级页重复的冗余项）
  function buildToolsPopover() {
    if (!toolsPopoverItems) return;
    toolsPopoverItems.innerHTML = "";

    const toolEntries = [
      {
        icon: ICONS.home,
        label: "Nexus Dashboard & AI Briefing",
        sub: "Open center command deck · ⌥⌘H",
        onClick: () => vscode.postMessage({ type: "openWelcome" }),
      },
      {
        icon: ICONS.sync,
        label: "Sync MCP & Global Rules",
        sub: "Antigravity · Codex · Claude",
        onClick: () => vscode.postMessage({ type: "syncMcp" }),
      },
    ];

    if ((state.activityCounts?.unread || 0) > 0) {
      toolEntries.push({
        icon: ICONS.check,
        label: `Mark All Read (${state.activityCounts.unread})`,
        sub: "Clear unread indicators",
        onClick: () => {
          state.forceNextStateRender = true;
          vscode.postMessage({ type: "markAllRead" });
        },
      });
    }

    toolEntries.push({
      icon: ICONS.sliders,
      label: "Environment & Maintenance",
      sub: "Health, orphans & settings",
      onClick: () => vscode.postMessage({ type: "openSetup" }),
    });

    for (const item of toolEntries) {
      toolsPopoverItems.appendChild(
        createPopoverButton({
          iconHtml: item.icon,
          label: item.label,
          sub: item.sub,
          onClick: (e) => {
            e.stopPropagation();
            closeToolsPopover();
            item.onClick();
          },
        })
      );
    }
  }

  // 渲染顶栏模型筛选胶囊切换条（All / Antigravity / Codex / Claude）
  function renderFilterChips() {
    filterChips.innerHTML = "";
    const enabledSet = new Set(state.enabledHarnesses);

    // 创建顶部单个模型工作空间筛选胶囊按钮并绑定切换点击事件
    const makeChip = (id, html, title) => {
      const btn = document.createElement("button");
      btn.className = "chip" + (state.filterHarness === id ? " active" : "");
      btn.dataset.filter = id;
      btn.title = title;
      btn.innerHTML = html;
      btn.addEventListener("click", () => {
        closeCtxMenu();
        closeToolsPopover();
        state.filterHarness = id;
        renderFilterChips();
        renderAll();
        if (id !== "all") {
          state.activeHarness = id;
          vscode.postMessage({ type: "switchHarness", harness: id });
        }
      });
      return btn;
    };

    filterChips.appendChild(
      makeChip("all", `${ICONS.allGrid}<span id="cnt-all">${state.counts.all || 0}</span>`, "All harnesses")
    );

    for (const h of CATALOG) {
      if (enabledSet.size > 0 && !enabledSet.has(h.id)) continue;
      const cnt = state.counts[h.id] || 0;
      filterChips.appendChild(
        makeChip(
          h.id,
          `${ICONS[h.id] || ""}<span id="cnt-${h.id}">${cnt}</span>`,
          `${h.name} (${capabilityTag(h.id)})`
        )
      );
    }
  }

  // 仅原地更新顶栏各模型胶囊上的会话数量数字，避免重绘按钮导致焦点闪烁
  function updateChipCountsOnly() {
    const allEl = document.getElementById("cnt-all");
    if (allEl) allEl.textContent = String(state.counts.all || 0);
    for (const h of CATALOG) {
      const el = document.getElementById("cnt-" + h.id);
      if (el) el.textContent = String(state.counts[h.id] || 0);
    }
  }

  /* ---- 文件树（项目按需目录 + 对话专属代码文件）/ File trees ---- */

  // 按需向后端请求读取指定文件夹下的第一层子目录与文件列表
  function requestDirEntries(dirPath, force = false) {
    if (!dirPath) return;
    const existing = state.dirCache.get(dirPath);
    if (!force && existing && (existing.loading || existing.entries)) return;
    state.dirCache.set(dirPath, { loading: true, entries: null, truncated: false, error: "" });
    vscode.postMessage({ type: "listFiles", dirPath });
  }

  // 切换文件树中某个子文件夹的展开/折叠状态（首次展开时自动异步拉取目录内容）
  function toggleDir(dirPath) {
    if (state.expandedDirs.has(dirPath)) {
      state.expandedDirs.delete(dirPath);
      vscode.postMessage({ type: "collapseDir", dirPath });
    } else {
      state.expandedDirs.add(dirPath);
      requestDirEntries(dirPath, false);
    }
    renderAll();
  }

  // 控制项目顶层目录树开关：顶栏按钮负责「显示/隐藏整个目录入口」，点击 `Documents/` 行本身只折叠/展开子项而不消失
  // Header folder button toggles root tree visibility; clicking `Documents/` row itself folds/unfolds in-place without vanishing
  function toggleProjectRootFiles(proj, hasSessions = true) {
    if (!proj?.path) return;
    state.expandedProjects.add(proj.id);
    if (!hasSessions) {
      toggleDir(proj.path);
      return;
    }
    if (state.shownProjectFiles.has(proj.path)) {
      state.shownProjectFiles.delete(proj.path);
      state.expandedDirs.delete(proj.path);
      vscode.postMessage({ type: "collapseDir", dirPath: proj.path });
    } else {
      state.shownProjectFiles.add(proj.path);
      state.expandedDirs.add(proj.path);
      requestDirEntries(proj.path, false);
    }
    renderAll();
  }

  // 在文件树行尾追加浅色一句话用途摘要（无摘要时插入弹性占位符把右侧按钮顶齐）
  function appendSummaryOrSpacer(row, summaryText) {
    if (summaryText) {
      const sumEl = document.createElement("span");
      sumEl.className = "tree-summary";
      sumEl.textContent = summaryText;
      row.appendChild(sumEl);
    } else {
      const sp = document.createElement("span");
      sp.className = "tree-spacer";
      row.appendChild(sp);
    }
  }

  // 提取路径的上一级父目录路径
  function parentDirOfPath(p) {
    const s = String(p || "").replace(/[\\/]+$/, "");
    const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return idx > 0 ? s.slice(0, idx) : "";
  }

  // 提取路径末尾的文件名或文件夹名
  function baseNameOfPath(p) {
    const s = String(p || "").replace(/[\\/]+$/, "");
    const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  // 判断候选路径是否等于基准目录或位于基准目录内部
  function isSameOrSubPath(candidate, baseDir) {
    if (!candidate || !baseDir) return false;
    const c = String(candidate).replace(/\\/g, "/").replace(/\/+$/, "");
    const b = String(baseDir).replace(/\\/g, "/").replace(/\/+$/, "");
    return c === b || c.startsWith(b + "/");
  }

  // 判断嵌套子目录或文件是否允许向上移出到祖父目录（绝不允许把项目根目录自身移出项目边界）
  function canMoveOutToParent(entryPath, projectPath) {
    if (!entryPath) return "";
    if (projectPath) {
      if (!isSameOrSubPath(entryPath, projectPath) || isSameOrSubPath(projectPath, entryPath)) {
        return "";
      }
    }
    const parent = parentDirOfPath(entryPath);
    const grand = parentDirOfPath(parent);
    if (!parent || !grand || grand === parent) return "";
    if (projectPath && !isSameOrSubPath(grand, projectPath)) return "";
    return grand;
  }

  /* ---- 文件与文件夹双向拖拽引擎（支持 Finder/Explorer 外部拖入添加、子文件夹移入与向上拖出、跨面板投递） ---- */
  /* ---- Bidirectional file & folder Drag-and-Drop engine (Finder/Explorer import, subfolder move-in/out & cross-pane drag-out) ---- */

  let activeInternalDrag = null;
  let activeDragSession = null;
  let dragHoverExpandTimer = null;
  let dragHoverExpandEl = null;

  const dragOutDock = document.createElement("div");
  dragOutDock.className = "drag-out-dock";
  dragOutDock.innerHTML =
    `<div class="drag-out-zone drag-out-sidechat" data-dock="sidechat">→ Attach to Side Chat</div>` +
    `<div class="drag-out-zone" data-dock="parent">↑ Move Out to Parent</div>` +
    `<div class="drag-out-zone" data-dock="promote">↗ Independent Project</div>` +
    `<div class="drag-out-zone" data-dock="detach">✕ Remove from Session</div>`;
  document.body.appendChild(dragOutDock);

  const dockSideChatZone = dragOutDock.querySelector('[data-dock="sidechat"]');
  const dockParentZone = dragOutDock.querySelector('[data-dock="parent"]');
  const dockPromoteZone = dragOutDock.querySelector('[data-dock="promote"]');
  const dockDetachZone = dragOutDock.querySelector('[data-dock="detach"]');

  // 返回当前右侧活跃 Side Chat 对应的模型名称，用于拖拽投递栏与挂载按钮文案展示
  function activeSideChatName() {
    if (state.activeHarness === "codex") return "Codex";
    if (state.activeHarness === "claude") return "Claude";
    if (state.activeHarness === "antigravity") return "Antigravity";
    return "Side Chat";
  }

  // 检测外部拖入事件是否携带本地文件或 VS Code 编辑器资源引用
  function hasExternalFileDragTypes(dt) {
    if (!dt || !dt.types) return false;
    const types = Array.from(dt.types).map((t) => String(t).toLowerCase());
    return (
      types.includes("files") ||
      types.includes("application/vnd.code.uri-list") ||
      types.includes("text/uri-list") ||
      types.includes("resourceurls") ||
      types.includes("codeeditors") ||
      types.includes("codefiles")
    );
  }

  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape" && activeDragSession) {
        activeDragSession.cancelledByEsc = true;
      }
    },
    true
  );

  window.addEventListener(
    "dragenter",
    (ev) => {
      if (activeInternalDrag || !hasExternalFileDragTypes(ev.dataTransfer)) return;
      dockSideChatZone.style.display = "flex";
      dockSideChatZone.textContent = `→ Attach to ${activeSideChatName()}`;
      dockParentZone.style.display = "none";
      dockPromoteZone.style.display = "none";
      dockDetachZone.style.display = "none";
      dragOutDock.classList.add("visible");
    },
    true
  );

  window.addEventListener(
    "dragleave",
    (ev) => {
      if (!activeInternalDrag && ev.relatedTarget === null) {
        clearDragVisuals();
      }
    },
    true
  );

  window.addEventListener("mousemove", (ev) => {
    if (ev.buttons === 0 && !activeInternalDrag && dragOutDock.classList.contains("visible")) {
      clearDragVisuals();
    }
  });

  // 将本地绝对路径按路径分段安全编码为标准 `file://` URI（转义 `#` 与 `?`，防止文件名含井号或问号时路径被截断）
  function toFileUri(absPath) {
    const norm = String(absPath || "").replace(/\\/g, "/");
    const encoded = norm
      .split("/")
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join("/");
    return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
  }

  // 将 `file://`（含 `file://localhost/...`）URI 或原始路径字符串还原为本地磁盘绝对路径
  function fromFileUri(rawUri) {
    const t = String(rawUri || "").trim();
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

  // 清除拖拽过程中的所有高亮样式、悬停自动展开定时器与底部拖拽投递坞
  function clearDragVisuals() {
    if (dragHoverExpandTimer) {
      clearTimeout(dragHoverExpandTimer);
      dragHoverExpandTimer = null;
    }
    dragHoverExpandEl = null;
    dragOutDock.classList.remove("visible");
    dockSideChatZone.classList.remove("drop-target-active");
    dockParentZone.classList.remove("drop-target-active");
    dockPromoteZone.classList.remove("drop-target-active");
    dockDetachZone.classList.remove("drop-target-active");
    for (const el of document.querySelectorAll(".drop-target-active, .dragging-row")) {
      el.classList.remove("drop-target-active", "dragging-row");
    }
  }

  // 根据当前被拖拽的对象（会话、文件夹或文件）动态展示底部对应的快捷投递槽位
  function updateDragOutDockForPayload(payload) {
    if (!payload) {
      dragOutDock.classList.remove("visible");
      return;
    }
    if (payload.isSession) {
      dockSideChatZone.style.display = "none";
      dockParentZone.style.display = "none";
      dockDetachZone.style.display = "none";
      dockPromoteZone.style.display = "flex";
      dockPromoteZone.textContent = "↗ Extract as Independent Project";
      dragOutDock.classList.add("visible");
      return;
    }
    if (!payload.path) {
      dragOutDock.classList.remove("visible");
      return;
    }
    dockSideChatZone.style.display = "flex";
    dockSideChatZone.textContent = `→ Attach to ${activeSideChatName()}`;
    const grandParent = canMoveOutToParent(payload.path, payload.projectPath || "");
    dockParentZone.style.display = grandParent ? "flex" : "none";
    if (grandParent) {
      dockParentZone.textContent = `↑ Move Out to "${baseNameOfPath(grandParent) || "Parent"}"`;
    }
    dockPromoteZone.style.display = payload.isDir ? "flex" : "none";
    if (payload.isDir) {
      dockPromoteZone.textContent = "↗ Promote to Independent Project";
    }
    dockDetachZone.style.display = payload.sessionKey ? "flex" : "none";
    dragOutDock.classList.add("visible");
  }

  // 从 DataTransfer 提取所有本地文件与文件夹路径（兼容内部拖拽、VS Code 资源管理器、编辑器标签页及系统 Finder）
  // Extract local file & folder paths across internal Hub drags, VS Code Explorer, Editor tabs, and OS Finder
  function extractDroppedPaths(dt) {
    if (!dt) return { paths: [], internal: null };
    let internal = null;
    const out = [];
    // 将拖拽解析出的文件 URI 规范化去重后收集到路径数组
    const pushPath = (p) => {
      const clean = fromFileUri(p);
      if (clean && !out.includes(clean)) out.push(clean);
    };

    try {
      const hubRaw = dt.getData("application/x-harness-hub-entry");
      if (hubRaw) {
        internal = JSON.parse(hubRaw);
        if (internal && internal.path) pushPath(internal.path);
      }
    } catch {}

    try {
      const cfRaw = dt.getData("CodeFiles");
      if (cfRaw) {
        const arr = JSON.parse(cfRaw);
        if (Array.isArray(arr)) arr.forEach(pushPath);
      }
    } catch {}

    try {
      const resRaw = dt.getData("ResourceURLs");
      if (resRaw) {
        const arr = JSON.parse(resRaw);
        if (Array.isArray(arr)) arr.forEach(pushPath);
      }
    } catch {}

    for (const mime of ["application/vnd.code.uri-list", "text/uri-list"]) {
      try {
        const listRaw = dt.getData(mime);
        if (listRaw) {
          listRaw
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
            if (item?.resource?.path) pushPath(item.resource.path);
            else if (item?.resource?.fsPath) pushPath(item.resource.fsPath);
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

    if (out.length === 0 && activeInternalDrag && activeInternalDrag.path) {
      internal = activeInternalDrag;
      pushPath(activeInternalDrag.path);
    }

    return { paths: out, internal };
  }

  // 当沙箱拦截了 Finder 拖入的本地绝对路径时，通过 webkitGetAsEntry 递归读取文件与多层子文件夹二进制流上传落盘
  // Fallback recursive FileSystemEntry reader when sandboxed OS Finder drops omit `file://` path URIs
  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  // 递归读取沙箱拖拽事件中的 `webkitGetAsEntry` 文件与子目录二进制流，并汇总任何读取失败的路径防止静默漏文件
  async function readWebkitEntriesFromDrop(dt) {
    const results = [];
    const failedPaths = [];
    // 递归读取浏览器拖拽 DataTransfer 中的单个文件或文件夹条目
    const readEntry = (entry, prefix) =>
      new Promise((resolve) => {
        if (!entry) return resolve();
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile) {
          entry.file(
            (file) => {
              file
                .arrayBuffer()
                .then((buf) => {
                  results.push({ relPath, isDir: false, base64: arrayBufferToBase64(buf) });
                  resolve();
                })
                .catch(() => {
                  failedPaths.push(relPath);
                  resolve();
                });
            },
            () => {
              failedPaths.push(relPath);
              resolve();
            }
          );
        } else if (entry.isDirectory) {
          results.push({ relPath, isDir: true, base64: "" });
          const reader = entry.createReader();
          const allChildren = [];
          // 分批循环拉取 DirectoryReader 下的全部子目录项（规避浏览器单次 100 项上限）
          const pump = () => {
            reader.readEntries(
              (batch) => {
                if (!batch || batch.length === 0) {
                  Promise.all(allChildren.map((c) => readEntry(c, relPath))).then(() => resolve());
                } else {
                  allChildren.push(...batch);
                  pump();
                }
              },
              () => {
                failedPaths.push(relPath);
                resolve();
              }
            );
          };
          pump();
        } else {
          resolve();
        }
      });

    if (dt.items && dt.items.length > 0) {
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
        results.failedPaths = failedPaths;
        return results;
      }
    }

    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i];
        try {
          const buf = await f.arrayBuffer();
          results.push({ relPath: f.name, isDir: false, base64: arrayBufferToBase64(buf) });
        } catch {
          failedPaths.push(f.name);
        }
      }
    }
    results.failedPaths = failedPaths;
    return results;
  }

  // 构造符合 VS Code 原生编辑区拖拽协议的 `CodeEditors` JSON 数据（支持从左栏直接拖进中间打开标签页）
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

  // 判断用户从左栏拖出文件并在窗口右侧松手时，是否应自动桥接挂载为右侧 Side Chat 附件
  function shouldRelayUnhandledDropToSideChat(ev, session) {
    if (!session || !session.payload || !session.payload.path) return false;
    if (session.internalDropHandled || session.cancelledByEsc) return false;
    const dropEffect = ev.dataTransfer ? ev.dataTransfer.dropEffect : "none";
    if (dropEffect && dropEffect !== "none") return false;

    const endX = typeof ev.screenX === "number" && ev.screenX !== 0 ? ev.screenX : session.lastScreenX;
    const endY = typeof ev.screenY === "number" && ev.screenY !== 0 ? ev.screenY : session.lastScreenY;
    if (!endX && !endY) return false;

    // On macOS, pressing Escape animates the drag preview back to startScreenX before firing dragend
    if (
      typeof ev.screenX === "number" &&
      ev.screenX !== 0 &&
      Math.abs(ev.screenX - session.startScreenX) < 48 &&
      Math.abs(session.lastScreenX - session.startScreenX) > 120
    ) {
      return false;
    }

    const winLeft = typeof window.screenX === "number" ? window.screenX : window.screenLeft || 0;
    const winTop = typeof window.screenY === "number" ? window.screenY : window.screenTop || 0;
    const winW = window.outerWidth || 0;
    const winH = window.outerHeight || 0;
    if (winW <= 0 || winH <= 0) return false;

    const relX = endX - winLeft;
    const relY = endY - winTop;
    // 严格收紧到右侧辅助栏（Side Chat）所在区域，避免在中间编辑器被拒放或窗口外松手误触发附件挂载
    const minRightZoneX = Math.max((window.innerWidth || 260) + 180, winW * 0.72);
    return relX >= minRightZoneX && relX <= winW - 4 && relY >= 28 && relY <= winH - 20;
  }

  // 为任意文件行、文件夹行或项目头绑定「拖出」数据源（支持拖出到主编辑器、Side Chat、Finder 桌面及树内其他目录）
  // Make any file row, folder row, or project header draggable out to Editor, Side Chat, OS Finder, or sibling/parent folders
  function bindTreeDragSource(el, payload) {
    if (!el || !payload || (!payload.path && !payload.isSession)) return;
    el.draggable = true;
    el.addEventListener("dragstart", (ev) => {
      ev.stopPropagation();
      closeCtxMenu();
      activeInternalDrag = payload;
      activeDragSession = {
        payload,
        startScreenX: ev.screenX || 0,
        startScreenY: ev.screenY || 0,
        lastScreenX: ev.screenX || 0,
        lastScreenY: ev.screenY || 0,
        cancelledByEsc: false,
        internalDropHandled: false,
      };
      el.classList.add("dragging-row");
      updateDragOutDockForPayload(payload);
      if (payload.path) {
        vscode.postMessage({ type: "internalFileDragState", active: true });
      }
      if (!ev.dataTransfer) return;

      ev.dataTransfer.effectAllowed = "all";
      ev.dataTransfer.setData("application/x-harness-hub-entry", JSON.stringify(payload));
      if (payload.path) {
        const uri = toFileUri(payload.path);
        const uriList = `${uri}\r\n`;
        ev.dataTransfer.setData("text/uri-list", uriList);
        ev.dataTransfer.setData("application/vnd.code.uri-list", uriList);
        ev.dataTransfer.setData("ResourceURLs", JSON.stringify([uri]));
        ev.dataTransfer.setData("CodeFiles", JSON.stringify([payload.path]));
        ev.dataTransfer.setData("CodeEditors", buildVscodeEditorDragData(payload.path));
        ev.dataTransfer.setData("text/plain", payload.path);
      } else {
        ev.dataTransfer.setData("text/plain", payload.title || payload.sessionId || "");
      }
    });
    el.addEventListener("drag", (ev) => {
      if (activeDragSession && (ev.screenX !== 0 || ev.screenY !== 0)) {
        activeDragSession.lastScreenX = ev.screenX;
        activeDragSession.lastScreenY = ev.screenY;
      }
    });
    el.addEventListener("dragend", (ev) => {
      const finishedSession = activeDragSession;
      activeDragSession = null;
      activeInternalDrag = null;
      clearDragVisuals();
      if (finishedSession?.payload?.path) {
        vscode.postMessage({ type: "internalFileDragState", active: false });
      }
      if (state.pendingRenderAfterHover && !state.isPointerOverList && !isEditingAny()) {
        state.pendingRenderAfterHover = false;
        renderAll();
      }
      if (shouldRelayUnhandledDropToSideChat(ev, finishedSession)) {
        vscode.postMessage({
          type: "attachToSideChat",
          filePaths: [finishedSession.payload.path],
        });
      }
    });
  }

  // 为文件夹行、会话行、项目标题行绑定「拖入添加 / 移动 / 悬停自动展开」放置目标
  // Make any folder row, session card, or project header a rich drop target with 520ms auto-expand on hover
  function bindTreeDropTarget(
    el,
    {
      targetDir = "",
      targetProjectRoot = "",
      targetSessionKey = "",
      defaultMode = "auto",
      onAutoExpand = null,
      onDropSuccess = null,
      openAsProjectOnly = false,
      acceptsProjectFolder = false,
    } = {}
  ) {
    if (!el) return;

    const canMoveProjectHere = (source) =>
      acceptsProjectFolder && targetProjectRoot && targetDir &&
      !isSameOrSubPath(targetDir, source) && source !== targetProjectRoot;

    // 校验内部拖拽是否落在了自身原目录或同级无效目标上，防止原地空操作
    const isInvalidInternalSelfDrop = (altKey) => {
      if (!activeInternalDrag) return false;
      if (activeInternalDrag.isProject) {
        return openAsProjectOnly ? !activeInternalDrag.parentProjectPath : !canMoveProjectHere(activeInternalDrag.path);
      }
      if (activeInternalDrag.isSession) {
        // 会话行只能拖到「Projects 栏（独立成项）」或「另一个不同的项目头（迁移归属）」
        // Session drags only drop onto `Projects` header (promote) or a different Project header (re-home)
        if (openAsProjectOnly) return false;
        if (targetProjectRoot && !targetSessionKey && activeInternalDrag.projectPath !== targetProjectRoot) {
          return false;
        }
        return true;
      }
      if (!activeInternalDrag.path) return false;
      if (openAsProjectOnly) return !activeInternalDrag.isDir;
      const src = activeInternalDrag.path;
      if (targetDir) {
        if (activeInternalDrag.isDir && isSameOrSubPath(targetDir, src)) return true;
        if (
          !altKey &&
          defaultMode !== "linkSessionOnly" &&
          parentDirOfPath(src) === targetDir &&
          (!targetSessionKey || targetSessionKey === activeInternalDrag.sessionKey)
        ) {
          return true;
        }
      }
      return false;
    };

    el.addEventListener("dragover", (ev) => {
      if (isInvalidInternalSelfDrop(ev.altKey)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.dataTransfer) {
        ev.dataTransfer.dropEffect = ev.altKey && !activeInternalDrag?.isProject
          ? "copy"
          : activeInternalDrag
            ? "move"
            : "copy";
      }
      if (!el.classList.contains("drop-target-active")) {
        for (const other of document.querySelectorAll(".drop-target-active")) {
          if (other !== el) other.classList.remove("drop-target-active");
        }
        el.classList.add("drop-target-active");
      }
      // 重绘折叠的文件树会移除原生拖拽源；项目移动完成后再展开目标。
      if (!activeInternalDrag?.isProject && typeof onAutoExpand === "function" && dragHoverExpandEl !== el) {
        if (dragHoverExpandTimer) clearTimeout(dragHoverExpandTimer);
        dragHoverExpandEl = el;
        dragHoverExpandTimer = setTimeout(() => {
          dragHoverExpandTimer = null;
          onAutoExpand();
        }, 520);
      }
    });

    el.addEventListener("dragleave", (ev) => {
      if (el.contains(ev.relatedTarget)) return;
      el.classList.remove("drop-target-active");
      if (dragHoverExpandEl === el) {
        if (dragHoverExpandTimer) clearTimeout(dragHoverExpandTimer);
        dragHoverExpandTimer = null;
        dragHoverExpandEl = null;
      }
    });

    el.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (activeDragSession) activeDragSession.internalDropHandled = true;
      const dt = ev.dataTransfer;
      const altCopy = Boolean(ev.altKey);
      const { paths, internal } = extractDroppedPaths(dt);
      clearDragVisuals();
      activeInternalDrag = null;

      if (internal?.isProject) {
        if (openAsProjectOnly && internal.parentProjectPath) {
          state.forceNextStateRender = true;
          vscode.postMessage({ type: "promoteToProject", folderPath: internal.path, suggestedName: internal.name, skipPrompt: true });
          return;
        }
        if (canMoveProjectHere(internal.path)) {
          state.forceNextStateRender = true;
          vscode.postMessage({
            type: "moveProjectIntoFolder",
            projectPath: internal.path,
            targetProjectRoot,
            targetDir,
          });
        }
        return;
      }

      if (openAsProjectOnly) {
        if (internal && internal.isSession) {
          state.forceNextStateRender = true;
          vscode.postMessage({
            type: "promoteToProject",
            harness: internal.harness,
            sessionId: internal.sessionId,
            folderPath: internal.filesRootPath || "",
            suggestedName: internal.title || "",
          });
          return;
        }
        if (paths.length > 0) {
          state.forceNextStateRender = true;
          vscode.postMessage({ type: "dropOpenProject", sourcePaths: paths });
        }
        return;
      }

      if (internal && internal.isSession && targetProjectRoot && !targetSessionKey) {
        state.forceNextStateRender = true;
        if (typeof onDropSuccess === "function") onDropSuccess();
        vscode.postMessage({
          type: "moveSessionToProject",
          harness: internal.harness,
          sessionId: internal.sessionId,
          title: internal.title || "",
          targetProjectPath: targetProjectRoot,
        });
        return;
      }

      if (paths.length > 0) {
        let mode = defaultMode;
        if (altCopy) {
          mode = "copy";
        } else if (mode === "sessionSmart") {
          // 保持与本地磁盘物理目录 100% 一致：只要目标会话对应具体磁盘目录，拖入即真实移动/复制到该磁盘目录
          // Keep 1:1 disk consistency: when a session maps to a real disk folder, physically move/copy into that folder
          mode = targetDir ? "auto" : "linkSessionOnly";
        }

        if (typeof onDropSuccess === "function") onDropSuccess();
        state.forceNextStateRender = true;
        vscode.postMessage({
          type: "dropFsEntries",
          sourcePaths: paths,
          targetDir,
          targetProjectRoot: targetProjectRoot || targetDir,
          targetSessionKey,
          mode,
          sourceOrigin: internal ? "internal" : "external",
        });
        return;
      }

      // 回退：Finder 沙箱未暴露本地路径时读取二进制流写入 targetDir
      // Fallback: stream files & folders via webkitGetAsEntry when OS Finder drops omit file:// URIs
      if (targetDir && dt) {
        const uploaded = await readWebkitEntriesFromDrop(dt);
        if (uploaded.length > 0 || (uploaded.failedPaths && uploaded.failedPaths.length > 0)) {
          if (uploaded.length > 0 && typeof onDropSuccess === "function") onDropSuccess();
          state.forceNextStateRender = true;
          vscode.postMessage({
            type: "uploadDroppedEntries",
            targetDir,
            targetSessionKey,
            entries: uploaded,
            failedPaths: uploaded.failedPaths || [],
          });
        }
      }
    });
  }

  // 绑定底部「向上拖出子文件夹」与「从会话列表移出」双快捷放置槽
  // Wire bottom Quick Drop-Out zones ("Attach to Side Chat", "Move Out to Parent", "Promote", & "Remove from Session")
  dockSideChatZone.addEventListener("dragover", (ev) => {
    const canDropInternal = Boolean(activeInternalDrag && activeInternalDrag.path);
    const canDropExternal = !activeInternalDrag && hasExternalFileDragTypes(ev.dataTransfer);
    if (!canDropInternal && !canDropExternal) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    dockSideChatZone.classList.add("drop-target-active");
  });
  dockSideChatZone.addEventListener("dragleave", () => {
    dockSideChatZone.classList.remove("drop-target-active");
  });
  dockSideChatZone.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (activeDragSession) activeDragSession.internalDropHandled = true;
    const dt = ev.dataTransfer;
    const { paths, internal } = extractDroppedPaths(dt);
    const fallbackPath = activeInternalDrag?.path || internal?.path || "";
    clearDragVisuals();
    activeInternalDrag = null;
    if (paths.length > 0 || fallbackPath) {
      vscode.postMessage({
        type: "attachToSideChat",
        filePaths: paths.length > 0 ? paths : [fallbackPath],
      });
      return;
    }
    if (dt) {
      const uploaded = await readWebkitEntriesFromDrop(dt);
      if (uploaded.length > 0) {
        vscode.postMessage({
          type: "attachToSideChat",
          entries: uploaded,
        });
      }
    }
  });

  dockParentZone.addEventListener("dragover", (ev) => {
    if (!activeInternalDrag || !canMoveOutToParent(activeInternalDrag.path, activeInternalDrag.projectPath)) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    dockParentZone.classList.add("drop-target-active");
  });
  dockParentZone.addEventListener("dragleave", () => {
    dockParentZone.classList.remove("drop-target-active");
  });
  dockParentZone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (activeDragSession) activeDragSession.internalDropHandled = true;
    const payload = activeInternalDrag || extractDroppedPaths(ev.dataTransfer).internal;
    clearDragVisuals();
    activeInternalDrag = null;
    if (!payload || !payload.path) return;
    const grandParent = canMoveOutToParent(payload.path, payload.projectPath);
    if (!grandParent) return;
    state.forceNextStateRender = true;
    if (payload.isProject) {
      vscode.postMessage({
        type: "moveProjectIntoFolder", projectPath: payload.path,
        targetProjectRoot: payload.projectPath, targetDir: grandParent,
      });
      return;
    }
    vscode.postMessage({
      type: "dropFsEntries",
      sourcePaths: [payload.path],
      targetDir: grandParent,
      targetProjectRoot: payload.projectPath || grandParent,
      targetSessionKey: payload.sessionKey || "",
      mode: "move",
      sourceOrigin: "internal",
    });
  });

  dockDetachZone.addEventListener("dragover", (ev) => {
    if (!activeInternalDrag || !activeInternalDrag.sessionKey) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    dockDetachZone.classList.add("drop-target-active");
  });
  dockDetachZone.addEventListener("dragleave", () => {
    dockDetachZone.classList.remove("drop-target-active");
  });
  dockDetachZone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (activeDragSession) activeDragSession.internalDropHandled = true;
    const payload = activeInternalDrag || extractDroppedPaths(ev.dataTransfer).internal;
    clearDragVisuals();
    activeInternalDrag = null;
    if (!payload || !payload.path || !payload.sessionKey) return;
    state.forceNextStateRender = true;
    vscode.postMessage({
      type: "detachSessionFile",
      sessionKey: payload.sessionKey,
      targetPath: payload.path,
    });
  });

  dockPromoteZone.addEventListener("dragover", (ev) => {
    if (!activeInternalDrag || (!activeInternalDrag.isDir && !activeInternalDrag.isSession)) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    dockPromoteZone.classList.add("drop-target-active");
  });
  dockPromoteZone.addEventListener("dragleave", () => {
    dockPromoteZone.classList.remove("drop-target-active");
  });
  dockPromoteZone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (activeDragSession) activeDragSession.internalDropHandled = true;
    const payload = activeInternalDrag || extractDroppedPaths(ev.dataTransfer).internal;
    clearDragVisuals();
    activeInternalDrag = null;
    if (!payload) return;
    state.forceNextStateRender = true;
    if (payload.isSession) {
      vscode.postMessage({
        type: "promoteToProject",
        harness: payload.harness,
        sessionId: payload.sessionId,
        folderPath: payload.filesRootPath || "",
        suggestedName: payload.title || "",
      });
    } else if (payload.isDir && payload.path) {
      vscode.postMessage({
        type: "promoteToProject",
        folderPath: payload.path,
        suggestedName: payload.name || "",
      });
    }
  });

  // 生成文件夹行右键或 `⋯` 菜单的完整操作项（挂载到聊天、旁路提问、新建文件/子目录、打开终端、升级独立项目等）
  function buildFolderContextMenuItems(dirPath, dirName, meta = {}) {
    const items = [];
    if (dirPath) {
      const grandParent = canMoveOutToParent(dirPath, meta.projectPath || "");
      const isAlreadyProjRoot = Boolean(meta.projectPath && dirPath === meta.projectPath);
      items.push(
        {
          icon: ICONS.attach,
          label: `Attach Folder to ${activeSideChatName()} Side Chat`,
          onClick: () =>
            vscode.postMessage({ type: "attachToSideChat", filePaths: [dirPath] }),
        },
        {
          icon: ICONS.chatPlus,
          label: "New Agent Session in Folder…",
          onClick: () =>
            triggerCollaborate({
              targetKind: "project",
              projectPath: dirPath,
              projectName: meta.projectName || dirName,
            }),
        },
        { separator: true },
        {
          icon: ICONS.filePlus,
          label: "New File in Folder…",
          onClick: () =>
            vscode.postMessage({
              type: "createFsEntry",
              parentDir: dirPath,
              isDir: false,
              sessionKey: meta.sessionKey || "",
            }),
        },
        {
          icon: ICONS.folder,
          label: "New Subfolder…",
          onClick: () =>
            vscode.postMessage({
              type: "createFsEntry",
              parentDir: dirPath,
              isDir: true,
              sessionKey: meta.sessionKey || "",
            }),
        },
        {
          icon: ICONS.upload,
          label: "Add Existing Files / Folders…",
          onClick: () =>
            vscode.postMessage({
              type: "pickAndAddFsEntries",
              targetDir: dirPath,
              targetProjectRoot: meta.projectPath || dirPath,
              targetSessionKey: meta.sessionKey || "",
            }),
        },
        { separator: true },
        {
          icon: ICONS.window,
          label: "Open Folder in VS Code",
          onClick: () => vscode.postMessage({ type: "openProjectFolder", path: dirPath }),
        },
        {
          icon: ICONS.external,
          label: state.revealLabel || "Reveal in Finder",
          onClick: () => vscode.postMessage({ type: "revealInFinder", targetPath: dirPath }),
        },
        {
          icon: ICONS.terminal,
          label: "Open Terminal Here",
          onClick: () =>
            vscode.postMessage({ type: "openTerminalAt", targetPath: dirPath, label: dirName }),
        },
        {
          icon: ICONS.edit,
          label: "Rename Folder…",
          onClick: () => startFsEntryRename(meta.editKey || `dir:${dirPath}`),
        },
        ...(!isAlreadyProjRoot
          ? [
              {
                icon: ICONS.promote,
                label: "Promote Folder to Independent Project…",
                onClick: () =>
                  vscode.postMessage({
                    type: "promoteToProject",
                    folderPath: dirPath,
                    suggestedName: dirName,
                  }),
              },
            ]
          : []),
        ...(grandParent
          ? [
              {
                icon: ICONS.moveFolder,
                label: `Move Out to "${baseNameOfPath(grandParent)}"`,
                onClick: () => {
                  state.forceNextStateRender = true;
                  vscode.postMessage({
                    type: "dropFsEntries",
                    sourcePaths: [dirPath],
                    targetDir: grandParent,
                    targetProjectRoot: meta.projectPath || grandParent,
                    targetSessionKey: meta.sessionKey || "",
                    mode: "move",
                    sourceOrigin: "internal",
                  });
                },
              },
            ]
          : []),
        ...(meta.sessionKey
          ? [
              {
                icon: ICONS.unlink,
                label: "Remove Folder from Session List",
                onClick: () => {
                  state.forceNextStateRender = true;
                  vscode.postMessage({
                    type: "detachSessionFile",
                    sessionKey: meta.sessionKey,
                    targetPath: dirPath,
                  });
                },
              },
            ]
          : []),
        { separator: true },
        {
          icon: ICONS.trash,
          label: "Move Folder to Trash…",
          danger: true,
          onClick: () => vscode.postMessage({ type: "deleteFsEntry", targetPath: dirPath }),
        }
      );
    }
    return items;
  }

  // 统一文件夹树行组件：一处实现覆盖项目根目录（`Documents/`）、项目子目录、会话根目录与会话多层子文件夹
  // Unified collapsible folder-row component shared across project roots, project subdirs, session roots, and session subdirs
  function createFolderTreeRow({
    labelText,
    dirPath = "",
    renameBaseName = "",
    editKey = "",
    summary = "",
    fileCount = 0,
    depth = null,
    extraClass = "",
    isOpen = false,
    onToggle,
    meta = {},
  }) {
    const effectiveBase =
      renameBaseName ||
      (dirPath ? dirPath.split(/[\\/]/).filter(Boolean).pop() : "") ||
      labelText;
    const isEditing = Boolean(dirPath && editKey && state.editingFsKey === editKey);

    const row = document.createElement(isEditing ? "div" : "button");
    if (!isEditing) row.type = "button";
    row.className =
      "tree-row" +
      (extraClass ? " " + extraClass : "") +
      (isOpen ? "" : " collapsed") +
      (isEditing ? " editing" : "");
    if (typeof depth === "number") {
      row.style.paddingLeft = 8 + depth * 12 + "px";
    }
    row.title = [
      summary ? `${labelText} — ${summary}` : labelText,
      fileCount > 0 ? `${fileCount} file(s)` : "",
      dirPath,
    ]
      .filter(Boolean)
      .join("\n");

    const chev = document.createElement("span");
    chev.className = "chevron";
    chev.textContent = "▾";

    const icon = document.createElement("span");
    icon.className = "tree-icon dir";
    icon.innerHTML = isOpen ? ICONS.folderOpen : ICONS.folder;

    row.appendChild(chev);
    row.appendChild(icon);

    if (isEditing) {
      row.appendChild(
        createInlineInput(
          effectiveBase,
          (val) => commitFsEntryRename(dirPath, effectiveBase, val),
          () => cancelAnyEdit()
        )
      );
      return row;
    }

    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = labelText;
    row.appendChild(label);

    appendSummaryOrSpacer(row, summary);

    if (dirPath) {
      const moreBtn = document.createElement("span");
      moreBtn.className = "file-collab-act";
      moreBtn.title = "Folder actions…";
      moreBtn.innerHTML = ICONS.more;
      moreBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenuFromButton(
          moreBtn,
          buildFolderContextMenuItems(dirPath, effectiveBase, {
            ...meta,
            editKey,
          })
        );
      });
      row.appendChild(moreBtn);
    }

    if (fileCount > 0) {
      const cnt = document.createElement("span");
      cnt.className = "session-files-count";
      cnt.textContent = String(fileCount);
      row.appendChild(cnt);
    }

    row.addEventListener("click", (e) => {
      e.stopPropagation();
      onToggle();
    });

    if (dirPath && !isEditing) {
      const project = state.projects.find((p) => !p.isVirtual && p.path === dirPath);
      bindTreeDragSource(row, {
        path: dirPath,
        isProject: Boolean(project),
        parentProjectPath: project?.parentProjectPath,
        isDir: true,
        name: effectiveBase,
        sessionKey: meta.sessionKey || "",
        projectPath: meta.projectPath || "",
      });
    }

    if ((dirPath || meta.projectPath) && !isEditing) {
      bindTreeDropTarget(row, {
        acceptsProjectFolder: !meta.sessionKey && Boolean(meta.projectPath),
        targetDir: dirPath || meta.projectPath || "",
        targetProjectRoot: meta.projectPath || dirPath || "",
        targetSessionKey: meta.sessionKey || "",
        defaultMode: "auto",
        onAutoExpand: !isOpen && typeof onToggle === "function" ? () => onToggle() : null,
        onDropSuccess: () => {
          if (!isOpen && typeof onToggle === "function") onToggle();
        },
      });
    }

    if (dirPath) {
      if (editKey) {
        row.addEventListener("keydown", (e) => {
          if (e.key === "F2") {
            e.preventDefault();
            e.stopPropagation();
            startFsEntryRename(editKey);
          }
        });
      }
      row.addEventListener("contextmenu", (e) => {
        openContextMenu(
          e,
          buildFolderContextMenuItems(dirPath, effectiveBase, {
            ...meta,
            editKey,
          })
        );
      });
    }

    return row;
  }

  // 创建单个文件树节点行（支持智能分流阅读/源码打开、Git Diff 徽标直跳、双向拖拽与行内改名）
  function createFileRow(entry, depth, meta = {}) {
    const editKey = `file:${meta.sessionKey || "proj"}:${entry.path}`;
    const isEditing = state.editingFsKey === editKey;
    const btn = document.createElement(isEditing ? "div" : "button");
    if (!isEditing) btn.type = "button";
    btn.className =
      "tree-row" +
      (state.activeFilePath === entry.path ? " active" : "") +
      (isEditing ? " editing" : "");
    btn.style.paddingLeft = 8 + depth * 12 + "px";
    const statusMap = { M: "Modified", A: "Added", U: "Untracked", D: "Deleted", R: "Renamed", C: "Conflict" };
    const statusHint = entry.gitStatus ? `Git: ${statusMap[entry.gitStatus] || entry.gitStatus} (click badge for diff)` : "";
    btn.title = [
      entry.summary ? `${entry.name} — ${entry.summary}` : entry.name,
      entry.path,
      statusHint,
    ]
      .filter(Boolean)
      .join("\n");

    // 支持将文件从左侧会话树直接拖出到主编辑器、右侧 Side Chat、Finder 桌面，或在左侧目录树内拖入/拖出子文件夹
    // Enable full bidirectional drag-out & internal tree re-nesting on file rows
    if (entry.path && !isEditing) {
      bindTreeDragSource(btn, {
        path: entry.path,
        isDir: false,
        name: entry.name,
        sessionKey: meta.sessionKey || "",
        projectPath: meta.projectPath || entry.gitRepoRoot || "",
      });
    }

    // 当用户把其他文件直接拖到某个文件行上时，智能投递到该文件所在的同级文件夹内
    // Dropping onto a sibling file row routes cleanly into that file's parent folder
    const fileParentDir = parentDirOfPath(entry.path);
    if (fileParentDir && !isEditing) {
      bindTreeDropTarget(btn, {
        targetDir: fileParentDir,
        targetProjectRoot: meta.projectPath || entry.gitRepoRoot || fileParentDir,
        targetSessionKey: meta.sessionKey || "",
        defaultMode: "auto",
      });
    }

    const spacer = document.createElement("span");
    spacer.className = "chevron";

    const icon = document.createElement("span");
    const cls = extClass(entry.ext);
    icon.className = "tree-icon" + (cls ? " " + cls : "");
    icon.innerHTML = CODE_EXTS.has(entry.ext) ? ICONS.codeFile : ICONS.file;

    btn.appendChild(spacer);
    btn.appendChild(icon);

    if (isEditing) {
      btn.appendChild(
        createInlineInput(
          entry.name,
          (val) => commitFsEntryRename(entry.path, entry.name, val),
          () => cancelAnyEdit()
        )
      );
      return btn;
    }

    const label = document.createElement("span");
    label.className = "tree-label" + (entry.gitStatus ? " git-dirty-" + entry.gitStatus : "");
    label.textContent = entry.name;
    btn.appendChild(label);

    appendSummaryOrSpacer(btn, entry.summary || "");

    // 构建单个文件或子文件夹行的右键快捷操作菜单项列表
    const buildFileMenuItems = () => {
      const isMd = entry.ext === "md" || entry.ext === "markdown" || entry.ext === "mdx";
      const isHtml = entry.ext === "html" || entry.ext === "htm";
      const parentDir = parentDirOfPath(entry.path);
      const baseCollab = {
        targetKind: "file",
        filePath: entry.path,
        projectPath: meta.projectPath || entry.gitRepoRoot || "",
        projectName: meta.projectName || "",
        sourceHarness: meta.sourceHarness || "",
      };
      const isPaper =
        /\.(?:pdf|tex|bib|epub|djvu)$/i.test(entry.path) ||
        (isMd && /\b\d{4}\.\d{4,5}(?:v\d+)?\b|\u8bba\u6587|\u6587\u732e|\u7cbe\u8bfb|paper|arxiv/i.test(entry.path));
      const primaryOpenLabel = isMd
        ? "Open in Markdown Reader"
        : isHtml
          ? "Open in Browser Mode"
          : "Open in Code Editor";
      const items = [
        {
          icon: isMd || isHtml ? ICONS.file : ICONS.codeFile,
          label: primaryOpenLabel,
          onClick: () => {
            state.activeFilePath = entry.path;
            renderAll();
            vscode.postMessage({ type: "openFile", filePath: entry.path });
          },
        },
        ...(isMd || isHtml
          ? [
              {
                icon: ICONS.codeFile,
                label: "Edit Source Code",
                onClick: () => {
                  state.activeFilePath = entry.path;
                  renderAll();
                  vscode.postMessage({
                    type: "openFile",
                    filePath: entry.path,
                    forceSource: true,
                  });
                },
              },
            ]
          : []),
        ...(isHtml
          ? [
              {
                icon: ICONS.globe,
                label: "Open in System Browser",
                onClick: () =>
                  vscode.postMessage({
                    type: "openInExternalBrowser",
                    filePath: entry.path,
                  }),
              },
            ]
          : []),
        {
          icon: ICONS.attach,
          label: `Attach to ${activeSideChatName()} Side Chat`,
          onClick: () =>
            vscode.postMessage({ type: "attachToSideChat", filePaths: [entry.path] }),
        },
        { separator: true },
        ...(isPaper
          ? [
              {
                icon: ICONS.book,
                label: "Deep Read Paper (Same Persistent Session)…",
                onClick: () => triggerCollaborate({ ...baseCollab, intent: "deepRead" }),
              },
            ]
          : []),
        {
          icon: ICONS.chatPlus,
          label: "Collaborate on File with Agent…",
          onClick: () => triggerCollaborate(baseCollab),
        },
      ];
      if (entry.gitRepoRoot) {
        items.push(
          { separator: true },
          {
            icon: ICONS.diff,
            label: entry.gitStatus ? "Open Git Diff (HEAD)" : "Diff with Previous",
            onClick: () =>
              vscode.postMessage({
                type: "openFileDiff",
                filePath: entry.path,
                gitStatus: entry.gitStatus || "",
                repoRoot: entry.gitRepoRoot,
              }),
          },
          {
            icon: ICONS.sparkle,
            label: "Review Diff with Active AI",
            onClick: () =>
              vscode.postMessage({
                type: "reviewGitDiff",
                repoRoot: entry.gitRepoRoot,
                filePaths: [entry.path],
                label: entry.name,
                sourceHarness: meta.sourceHarness || "",
              }),
          },
          {
            icon: ICONS.history,
            label: state.hasGitLens ? "File History (GitLens)" : "File History (Timeline)",
            onClick: () => vscode.postMessage({ type: "openFileHistory", filePath: entry.path }),
          }
        );
      }
      items.push(
        { separator: true },
        ...(parentDir
          ? [
              {
                icon: ICONS.filePlus,
                label: "New Sibling File…",
                onClick: () =>
                  vscode.postMessage({
                    type: "createFsEntry",
                    parentDir,
                    isDir: false,
                    sessionKey: meta.sessionKey || "",
                  }),
              },
            ]
          : []),
        {
          icon: ICONS.edit,
          label: "Rename…",
          onClick: () => startFsEntryRename(editKey),
        },
        {
          icon: ICONS.external,
          label: state.revealLabel || "Reveal in Finder",
          onClick: () => vscode.postMessage({ type: "revealInFinder", targetPath: entry.path }),
        },
        {
          icon: ICONS.terminal,
          label: "Open Terminal in File Folder",
          onClick: () =>
            vscode.postMessage({ type: "openTerminalAt", targetPath: entry.path, label: entry.name }),
        }
      );
      if (parentDir) {
        const grandParent = canMoveOutToParent(
          entry.path,
          meta.projectPath || entry.gitRepoRoot || ""
        );
        items.push(
          ...(grandParent
            ? [
                {
                  icon: ICONS.moveFolder,
                  label: `Move Out to "${baseNameOfPath(grandParent)}"`,
                  onClick: () => {
                    state.forceNextStateRender = true;
                    vscode.postMessage({
                      type: "dropFsEntries",
                      sourcePaths: [entry.path],
                      targetDir: grandParent,
                      targetProjectRoot: meta.projectPath || entry.gitRepoRoot || grandParent,
                      targetSessionKey: meta.sessionKey || "",
                      mode: "move",
                      sourceOrigin: "internal",
                    });
                  },
                },
              ]
            : []),
          ...(meta.sessionKey
            ? [
                {
                  icon: ICONS.unlink,
                  label: "Remove from Session List",
                  onClick: () => {
                    state.forceNextStateRender = true;
                    vscode.postMessage({
                      type: "detachSessionFile",
                      sessionKey: meta.sessionKey,
                      targetPath: entry.path,
                    });
                  },
                },
              ]
            : []),
          { separator: true },
          {
            icon: ICONS.trash,
            label: "Move to Trash…",
            danger: true,
            onClick: () => {
              if (state.activeFilePath === entry.path) state.activeFilePath = "";
              vscode.postMessage({ type: "deleteFsEntry", targetPath: entry.path });
            },
          }
        );
      }
      return items;
    };

    const attachBtn = document.createElement("span");
    attachBtn.className = "file-collab-act";
    attachBtn.title = `Attach to ${activeSideChatName()} Side Chat`;
    attachBtn.innerHTML = ICONS.attach;
    attachBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ type: "attachToSideChat", filePaths: [entry.path] });
    });
    btn.appendChild(attachBtn);

    const moreBtn = document.createElement("span");
    moreBtn.className = "file-collab-act";
    moreBtn.title = "File actions…";
    moreBtn.innerHTML = ICONS.more;
    moreBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenuFromButton(moreBtn, buildFileMenuItems());
    });
    btn.appendChild(moreBtn);

    if (entry.gitStatus) {
      const badge = document.createElement("span");
      badge.className = "git-badge git-" + entry.gitStatus;
      badge.textContent = entry.gitStatus;
      badge.title = `Open Git Diff: ${entry.name}`;
      badge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeCtxMenu();
        state.activeFilePath = entry.path;
        renderAll();
        vscode.postMessage({
          type: "openFileDiff",
          filePath: entry.path,
          gitStatus: entry.gitStatus,
          repoRoot: entry.gitRepoRoot || "",
        });
      });
      btn.appendChild(badge);
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeCtxMenu();
      state.activeFilePath = entry.path;
      renderAll();
      vscode.postMessage({ type: "openFile", filePath: entry.path });
    });

    btn.addEventListener("keydown", (e) => {
      if (e.key === "F2") {
        e.preventDefault();
        e.stopPropagation();
        startFsEntryRename(editKey);
      }
    });

    btn.addEventListener("contextmenu", (e) => {
      openContextMenu(e, buildFileMenuItems());
    });
    return btn;
  }

  // 将已展开文件夹下的子目录与文件按层级深度追加渲染进列表容器
  function appendDirChildren(container, dirPath, depth, projMeta = {}) {
    const cached = state.dirCache.get(dirPath);
    if (!cached || cached.loading) {
      const hint = document.createElement("div");
      hint.className = "tree-hint";
      hint.style.paddingLeft = 20 + depth * 12 + "px";
      hint.textContent = "Loading...";
      container.appendChild(hint);
      return;
    }
    if (cached.error) {
      const hint = document.createElement("div");
      hint.className = "tree-hint";
      hint.style.paddingLeft = 20 + depth * 12 + "px";
      hint.textContent = "Unavailable: " + cached.error;
      container.appendChild(hint);
      return;
    }

    const entries = Array.isArray(cached.entries) ? cached.entries : [];
    if (!entries.length) {
      const hint = document.createElement("div");
      hint.className = "tree-hint";
      hint.style.paddingLeft = 20 + depth * 12 + "px";
      hint.textContent = "Empty folder";
      container.appendChild(hint);
      return;
    }

    for (const entry of entries) {
      if (entry.isDir) {
        const isOpen = state.expandedDirs.has(entry.path);
        container.appendChild(
          createFolderTreeRow({
            labelText: entry.name,
            dirPath: entry.path,
            renameBaseName: entry.name,
            editKey: `pdir:${entry.path}`,
            summary: entry.summary || "",
            depth,
            isOpen,
            onToggle: () => toggleDir(entry.path),
            meta: projMeta,
          })
        );
        if (isOpen) appendDirChildren(container, entry.path, depth + 1, projMeta);
      } else {
        container.appendChild(createFileRow(entry, depth, projMeta));
      }
    }

    if (cached.truncated) {
      const more = document.createElement("div");
      more.className = "tree-hint";
      more.style.paddingLeft = 20 + depth * 12 + "px";
      more.textContent = "First 160 items · open folder to view all";
      container.appendChild(more);
    }
  }

  // 递归渲染单条会话关联的子文件夹与文件树，每级目录都能独立展开、重命名或在 Finder 中查看
  function appendSessionHierarchyNode(container, node, depth, sessionMeta) {
    const dirs = Array.isArray(node?.dirs) ? node.dirs : [];
    const files = Array.isArray(node?.files) ? node.files : [];

    for (const dirNode of dirs) {
      const subKey = `${sessionMeta.sessionKey}::${dirNode.path || dirNode.relKey || dirNode.name}`;
      if (dirNode.defaultCollapsed && !state.toggledSessionSubdirs.has(subKey)) {
        state.collapsedSessionSubdirs.add(subKey);
      }
      const isOpen = !state.collapsedSessionSubdirs.has(subKey);

      container.appendChild(
        createFolderTreeRow({
          labelText: dirNode.name,
          dirPath: dirNode.path || "",
          renameBaseName: dirNode.name,
          editKey: dirNode.path ? `sdir:${sessionMeta.sessionKey}:${dirNode.path}` : "",
          summary: dirNode.summary || "",
          fileCount: dirNode.fileCount || 0,
          depth,
          extraClass: "session-subdir",
          isOpen,
          onToggle: () => {
            state.toggledSessionSubdirs.add(subKey);
            if (state.collapsedSessionSubdirs.has(subKey)) state.collapsedSessionSubdirs.delete(subKey);
            else state.collapsedSessionSubdirs.add(subKey);
            renderAll();
          },
          meta: sessionMeta,
        })
      );
      if (isOpen) {
        appendSessionHierarchyNode(container, dirNode, depth + 1, sessionMeta);
      }
    }

    for (const f of files) {
      container.appendChild(createFileRow(f, depth, sessionMeta));
    }
  }

  // 渲染单条会话下关联的代码与产物文件列表（有层级目录树时按树状展示，否则平铺展示）
  function appendSessionFileList(container, session, sessionMeta = {}) {
    const files = Array.isArray(session?.files) ? session.files : [];
    const tree = session?.fileTree;
    if (tree && (Array.isArray(tree.dirs) || Array.isArray(tree.files))) {
      appendSessionHierarchyNode(container, tree, 1, sessionMeta);
      return;
    }

    for (const f of files) {
      container.appendChild(createFileRow(f, 1, sessionMeta));
    }
  }

  /* ---- 渲染单条对话行（项目内会话与独立对话共用） ---- */

  const statusLabels = { running: "Running", needs_you: "Needs input", unread: "Unread reply" };

  function sessionTooltip(s) {
    return [s.title, statusLabels[s.activityState],
      s.tokensUsed > 0 ? `${s.tokensUsed.toLocaleString()} tokens` : "",
      s.projectPath || s.projectName].filter(Boolean).join("\n");
  }

  // 原位更新状态灯，鼠标停留期间保留当前行和菜单。
  function updateActivityDot(container, className, status, label, before = null) {
    let dot = container.querySelector("." + className);
    if (!status) {
      if (dot) dot.remove();
      return;
    }
    if (!dot) {
      dot = document.createElement("span");
      container.insertBefore(dot, before);
      dot.style.animationDelay = `-${Date.now() % 2100}ms`;
    }
    dot.className = className + " " + status;
    dot.title = label;
  }

  function refreshVisibleActivity() {
    const sessions = new Map(state.sessions.map(s => [s.harness + ":" + s.id, s]));
    for (const row of listContainer.querySelectorAll(".session-item[data-session-key]")) {
      const s = sessions.get(row.dataset.sessionKey);
      const title = row.querySelector(".session-title-row");
      if (!title || row.classList.contains("editing")) continue;
      if (s) row.title = sessionTooltip(s);
      updateActivityDot(title, "status-dot", s?.activityState, statusLabels[s?.activityState], title.querySelector(".session-actions"));
    }
    for (const group of listContainer.querySelectorAll(".project-group")) {
      const header = group.querySelector(":scope > .project-header");
      if (!header || header.classList.contains("editing")) continue;
      updateProjectActivityDot(header, group.dataset.projectId, header.querySelector(".proj-count, .proj-actions"));
    }
  }

  // 构造单条会话列表行 DOM（包含状态呼吸点、标题改名框、跨模型接力菜单与会话关联文件树）
  function createSessionRow(s, showHarnessLabel) {
    const key = s.harness + ":" + s.id;
    const isEditing = state.editingSessionKey === key;
    const caps = state.capabilities[s.harness] || {};
    const wrap = document.createElement("div");
    wrap.className = "session-wrap";

    const isActive = key === state.activeSessionKey;
    const row = document.createElement("div");
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.dataset.harness = s.harness || "antigravity";
    row.className =
      "session-item" +
      (isActive ? " active" : "") +
      (isEditing ? " editing" : "");
    if (isActive && !isEditing) {
      const prismTheme =
        s.harness === "codex" ? "codex" : s.harness === "claude" ? "claude" : "antigravity";
      row.appendChild(createPixelPrismOverlay(prismTheme, "session", "s:" + key));
    }
    row.dataset.sessionKey = key;
    row.title = sessionTooltip(s);

    const iconWrap = document.createElement("span");
    iconWrap.className = "sess-icon " + s.harness;
    iconWrap.innerHTML = ICONS[s.harness] || "";

    const body = document.createElement("div");
    body.className = "session-body";

    const titleRow = document.createElement("div");
    titleRow.className = "session-title-row";

    // 构建单条对话的右键上下文菜单（支持继续工作、跨模型接力、改名、归档与移入废纸篓；无痕 `/side` 收敛由后台 MCP 自动调用）
    const buildSessionMenuItems = () => {
      const baseSessionCollab = {
        targetKind: "session",
        sessionId: s.id,
        sourceHarness: s.harness,
        projectPath: s.projectPath || "",
        projectName: s.projectName || "",
      };
      const items = [
        ...buildCollabMenuEntries(baseSessionCollab, {
          continueLabel: "Continue Work with Any Agent…",
          handoffLabel: "Handoff Session & Memory to Agent…",
          hasGit: Boolean(s.gitRepoRoot),
        }),
      ];
      if (s.gitRepoRoot) {
        const dirtyFiles = (s.files || []).filter((f) => f.gitStatus).map((f) => f.path);
        const scopeFiles =
          dirtyFiles.length > 0
            ? dirtyFiles
            : (s.files || []).filter((f) => f.gitRepoRoot === s.gitRepoRoot).map((f) => f.path);
        items.push({
          icon: ICONS.sparkle,
          label:
            s.gitDirtyCount > 0
              ? `Review Diff with AI (${s.gitDirtyCount})`
              : "Review Git Diff with AI",
          onClick: () =>
            vscode.postMessage({
              type: "reviewGitDiff",
              repoRoot: s.gitRepoRoot,
              filePaths: scopeFiles,
              label: s.title,
              sourceHarness: s.harness,
            }),
        });
      }
      items.push(
        { separator: true },
        {
          icon: ICONS.upload,
          label: "Add Files / Folders to Session…",
          onClick: () => {
            state.expandedSessionFiles.add(key);
            vscode.postMessage({
              type: "pickAndAddFsEntries",
              targetDir: s.filesRootPath || s.projectPath || "",
              targetProjectRoot: s.projectPath || s.filesRootPath || "",
              targetSessionKey: key,
            });
          },
        }
      );
      if (caps.hasCli) {
        items.push({
          icon: ICONS.terminal,
          label: "Resume in Terminal CLI",
          onClick: () =>
            vscode.postMessage({
              type: "openInTerminal",
              harness: s.harness,
              sessionId: s.id,
              projectPath: s.projectPath || "",
            }),
        });
      }
      items.push({ separator: true });
      if (s.canPin) {
        items.push({
          icon: ICONS.pin,
          label: s.pinned ? "Unpin" : "Pin",
          onClick: () => {
            state.forceNextStateRender = true;
            vscode.postMessage({
              type: "togglePinSession",
              harness: s.harness,
              sessionId: s.id,
              pinned: !s.pinned,
            });
          },
        });
      }
      items.push(
        { icon: ICONS.edit, label: "Rename (F2)", onClick: () => startSessionRename(key) },
        ...(s.historyMergeAvailable ? [{
          icon: ICONS.nestProject,
          label: "Merge Histories…",
          onClick: () => vscode.postMessage({ type: "mergeSessionHistories", harness: s.harness, sessionId: s.id }),
        }] : []),
        ...(s.mergedSourceKeys?.length ? [
          {
            icon: ICONS.file, label: "View Merged History",
            onClick: () => vscode.postMessage({ type: "viewMergedHistory", harness: s.harness, sessionId: s.id }),
          },
          {
            icon: ICONS.branch, label: "Dissolve History Group",
            onClick: () => vscode.postMessage({ type: "dissolveHistoryGroup", harness: s.harness, sessionId: s.id }),
          },
        ] : []),
        ...(s.belongsToRealProject
          ? [
              {
                icon: ICONS.unlink,
                label: "Move to Standalone Conversations",
                onClick: () => {
                  state.forceNextStateRender = true;
                  vscode.postMessage({
                    type: "moveSessionToProject",
                    harness: s.harness,
                    sessionId: s.id,
                    title: s.title,
                    targetProjectPath: "",
                    targetProjectName: "",
                  });
                },
              },
            ]
          : []),
        {
          icon: ICONS.moveFolder,
          label: "Move Session to Another Project…",
          onClick: () =>
            vscode.postMessage({
              type: "moveSessionToProject",
              harness: s.harness,
              sessionId: s.id,
              title: s.title,
            }),
        }
      );
      if (!s.belongsToRealProject || (s.filesRootPath && s.filesRootPath !== s.projectPath)) {
        items.push({
          icon: ICONS.promote,
          label: "Extract as Independent Project…",
          onClick: () =>
            vscode.postMessage({
              type: "promoteToProject",
              harness: s.harness,
              sessionId: s.id,
              folderPath: s.filesRootPath || "",
              suggestedName: s.title,
            }),
        });
      }
      if (s.canArchive) {
        items.push({
          icon: ICONS.archive,
          label: "Archive",
          onClick: () => {
            state.forceNextStateRender = true;
            vscode.postMessage({ type: "archiveSession", harness: s.harness, sessionId: s.id });
          },
        });
      }
      items.push(
        { separator: true },
        {
          icon: ICONS.trash,
          label: "Delete...",
          danger: true,
          onClick: () => {
            state.forceNextStateRender = true;
            vscode.postMessage({
              type: "deleteSession",
              harness: s.harness,
              sessionId: s.id,
              title: s.title,
              filePath: s.filePath || "",
            });
          },
        }
      );
      return items;
    };

    if (isEditing) {
      titleRow.appendChild(
        createInlineInput(
          s.title,
          (val) => commitSessionRename(s, val),
          () => cancelAnyEdit()
        )
      );
    } else {
      if (s.pinned) {
        const pinDot = document.createElement("span");
        pinDot.className = "pin-dot";
        pinDot.title = "Pinned";
        pinDot.innerHTML = ICONS.pin;
        titleRow.appendChild(pinDot);
      }

      const titleEl = document.createElement("div");
      titleEl.className = "session-title";
      titleEl.textContent = s.title;
      titleEl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startSessionRename(key);
      });
      titleRow.appendChild(titleEl);

      updateActivityDot(titleRow, "status-dot", s.activityState, statusLabels[s.activityState]);

      // 彻底告别宽达 126px 的 6 图标白色悬浮窗：仅保留行尾 18px 极简 `⋯` 微按钮，完整露出标题并杜绝误点归档/删除
      // Single compact 18px `⋯` trigger replaces the wide 6-icon floating popup to prevent accidental clicks
      const actions = document.createElement("span");
      actions.className = "session-actions";
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "mini-act";
      moreBtn.title = "Session actions…";
      moreBtn.innerHTML = ICONS.more;
      moreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openContextMenuFromButton(moreBtn, buildSessionMenuItems());
      });
      actions.appendChild(moreBtn);
      titleRow.appendChild(actions);
    }

    const metaEl = document.createElement("div");
    metaEl.className = "session-meta";

    const projEl = document.createElement("span");
    projEl.className = "session-proj";
    const metaParts = [];
    if (showHarnessLabel) {
      metaParts.push(
        s.harness === "antigravity" ? "Antigravity" : s.harness === "codex" ? "Codex" : "Claude Code"
      );
    }
    if (s.meta) metaParts.push(s.meta);
    if (s.isWorktree && s.gitBranch) metaParts.push(`⎇ ${s.gitBranch}`);
    projEl.textContent = metaParts.join(" · ");

    metaEl.appendChild(projEl);

    if (s.gitDirtyCount > 0) {
      const dirtyEl = document.createElement("span");
      dirtyEl.className = "session-dirty-badge";
      dirtyEl.textContent = `±${s.gitDirtyCount}`;
      dirtyEl.title = `${s.gitDirtyCount} uncommitted Git change${s.gitDirtyCount > 1 ? "s" : ""}`;
      metaEl.appendChild(dirtyEl);
    }

    const timeEl = document.createElement("span");
    timeEl.className = "session-time";
    timeEl.textContent = formatRelTime(s.updatedAt);

    metaEl.appendChild(timeEl);
    body.appendChild(titleRow);
    body.appendChild(metaEl);
    row.appendChild(iconWrap);
    row.appendChild(body);

    if (!isEditing) {
      // 支持拖动任意会话卡片：拖到 Projects 标题栏或底部槽直接独立成新 Project，拖到另一项目头直接迁移归属
      // Make Session rows draggable to extract as an independent Project or move into another Project
      bindTreeDragSource(row, {
        isSession: true,
        harness: s.harness,
        sessionId: s.id,
        title: s.title,
        filesRootPath: s.filesRootPath || "",
        projectPath: s.projectPath || "",
      });

      // 支持把外部或项目内的文件与文件夹直接拖到任意对话行上挂载添加
      // Allow dragging files or folders directly onto a Conversation Session row to attach/import them
      bindTreeDropTarget(row, {
        targetDir: s.filesRootPath || s.projectPath || "",
        targetProjectRoot: s.projectPath || s.filesRootPath || "",
        targetSessionKey: key,
        defaultMode: "sessionSmart",
        onDropSuccess: () => {
          state.expandedSessionFiles.add(key);
        },
      });

      row.addEventListener("click", (e) => {
        closeCtxMenu();
        closeToolsPopover();
        // 双击标题触发行内重命名：第二次快速点击命中标题区域时直接切入编辑框，不被第一次点击触发的 DOM 重建吞掉
        if (
          e &&
          e.target &&
          typeof e.target.closest === "function" &&
          e.target.closest(".session-title") &&
          (e.detail >= 2 ||
            (state._lastTitleClickKey === `s:${key}` && Date.now() - (state._lastTitleClickAt || 0) < 340))
        ) {
          state._lastTitleClickKey = "";
          state._lastTitleClickAt = 0;
          e.preventDefault();
          e.stopPropagation();
          startSessionRename(key);
          return;
        }
        if (e && e.target && typeof e.target.closest === "function" && e.target.closest(".session-title")) {
          state._lastTitleClickKey = `s:${key}`;
          state._lastTitleClickAt = Date.now();
        }
        if (s.mergedSourceKeys?.length) {
          vscode.postMessage({ type: "viewMergedHistory", harness: s.harness, sessionId: s.id });
          return;
        }
        if (s.activityState === "unread") {
          s.activityState = "";
          if (state.activityCounts && state.activityCounts.unread > 0) {
            state.activityCounts.unread--;
            state.activityCounts.total = Math.max(0, (state.activityCounts.total || 1) - 1);
          }
        }
        state.activeSessionKey = key;
        lastAutoScrolledSessionKey = key;
        pendingSessionClick = ++sessionClickSequence;
        state.activeHarness = s.harness;
        if (state.filterHarness !== "all" && state.filterHarness !== s.harness) {
          state.filterHarness = s.harness;
        }
        renderFilterChips();
        renderAll();
        vscode.postMessage({
          type: "openSession",
          clickSequence: pendingSessionClick,
          harness: s.harness,
          sessionId: s.id,
          projectPath: s.projectPath || "",
        });
      });
      row.addEventListener("keydown", (e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          row.click();
        } else if (e.key === "F2") {
          e.preventDefault();
          startSessionRename(key);
        }
      });
      row.addEventListener("contextmenu", (e) => {
        openContextMenu(e, buildSessionMenuItems());
      });
    }

    wrap.appendChild(row);

    // 对话专属代码文件树，紧贴在该对话下方；名称直接引用原对话指代的目录/文件，不再统称“代码与文件”
    // Per-session files attached under this row, labeled with what the conversation actually references
    const sessionFiles = Array.isArray(s.files) ? s.files : [];
    if (sessionFiles.length > 0) {
      const filesBox = document.createElement("div");
      filesBox.className = "session-files-box";
      const sessionMeta = {
        sessionKey: key,
        sourceHarness: s.harness,
        projectPath: s.projectPath || "",
        projectName: s.projectName || "",
      };

      if (sessionFiles.length === 1 && !sessionFiles[0].isDir) {
        // 只有一个文件时直接铺开显示，点一下就能打开，不套多余文件夹
        const only = sessionFiles[0];
        filesBox.appendChild(createFileRow(only, 0, sessionMeta));
      } else {
        const isOpen = state.expandedSessionFiles.has(key);
        const folderLabel = s.filesLabel || sessionFiles[0].name;
        const rootPath = s.filesRootPath || "";

        filesBox.appendChild(
          createFolderTreeRow({
            labelText: folderLabel,
            dirPath: rootPath,
            editKey: rootPath ? `sroot:${key}:${rootPath}` : "",
            summary: s.filesRootSummary || "",
            fileCount: sessionFiles.length,
            extraClass: "files-root",
            isOpen,
            onToggle: () => {
              if (state.expandedSessionFiles.has(key)) state.expandedSessionFiles.delete(key);
              else state.expandedSessionFiles.add(key);
              renderAll();
            },
            meta: sessionMeta,
          })
        );
        if (isOpen) {
          appendSessionFileList(filesBox, s, sessionMeta);
        }
      }
      wrap.appendChild(filesBox);
    }

    return wrap;
  }

  /* ---- 主列表渲染：上方 Projects 项目区，下方 Conversations 独立对话区 ---- */

  let projectParents = new Map();
  let projectActivity = new Map();
  let directProjectActivity = new Map();

  // 只有用户明确移动过的项目才作为子项目展示。
  function indexProjectParents(projects, foldCase) {
    const pathKey = (value) => {
      const key = String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
      return foldCase ? key.toLowerCase() : key;
    };
    const byPath = new Map(projects.filter((p) => !p.isVirtual && p.path).map((p) => [pathKey(p.path), p]));
    const parents = new Map();
    for (const p of projects) {
      if (p.isVirtual || !p.parentProjectPath) continue;
      const parentKey = pathKey(p.parentProjectPath);
      const parent = byPath.get(parentKey);
      if (parent && pathKey(p.path).startsWith(parentKey + "/")) {
        parents.set(p.id, parent.id);
      }
    }
    return parents;
  }

  function expandProjectAncestors(id) {
    for (let parent = projectParents.get(id); parent; parent = projectParents.get(parent)) {
      state.expandedProjects.add(parent);
    }
  }

  // 根据 `harness:sessionId` 找到该会话所属的真实 Project ID（独立对话返回空字符串）。
  function findOwningProjectId(sessionKey) {
    if (!sessionKey) return "";
    for (const p of state.projects) {
      if (p.isVirtual) continue;
      if ((p.sessions || []).some((s) => s.harness + ":" + s.id === sessionKey)) {
        return p.id;
      }
    }
    return "";
  }

  // 判断某个项目下是否包含正在运行或等待用户确认的实时活跃对话
  function projectHasLiveActivity(proj) {
    return projectActivity.has(proj?.id);
  }

  // 项目头汇总直接会话与下级项目，运行优先于等待输入。
  function updateProjectActivityDot(header, id, before = null) {
    const status = projectActivity.get(id);
    const inSubproject = status && directProjectActivity.get(id) !== status;
    const label = status === "running" ? "Active agent session" : "Session needs input";
    updateActivityDot(header, "proj-dirty-dot", status, label + (inSubproject ? " in a subproject" : ""), before);
  }

  // 右侧 Side Chat 切换会话时联动更新左栏：展开目标项目；若为独立对话或从右侧主动切模型则同步顶栏工作空间胶囊
  function syncActiveProjectFocus(nextSessionKey, prevSessionKey, opts = {}) {
    const isSideChatSwitch = Boolean(opts.isSideChatSwitch);
    const isInitial = Boolean(opts.isInitial);
    const nextHarness = String(nextSessionKey || "").split(":")[0];
    const nextProjId = findOwningProjectId(nextSessionKey);
    const prevProjId = findOwningProjectId(prevSessionKey);
    if (
      nextHarness &&
      state.filterHarness !== "all" &&
      state.filterHarness !== nextHarness &&
      (!nextProjId || isSideChatSwitch)
    ) {
      state.filterHarness = nextHarness;
    }

    if (isInitial) {
      for (const p of state.projects) {
        if (p.isVirtual || !Array.isArray(p.sessions) || p.sessions.length === 0) continue;
        if (p.id === nextProjId || projectHasLiveActivity(p)) {
          state.expandedProjects.add(p.id);
        }
      }
      if (state.expandedProjects.size === 0) {
        const firstReal = state.projects.find(
          (p) => !p.isVirtual && Array.isArray(p.sessions) && p.sessions.length > 0
        );
        if (firstReal) state.expandedProjects.add(firstReal.id);
      }
      for (const id of state.expandedProjects) expandProjectAncestors(id);
    }

    if (nextProjId) {
      state.expandedProjects.add(nextProjId);
    }
    if (
      isSideChatSwitch &&
      prevProjId &&
      prevProjId !== nextProjId &&
      !state.userExpandedProjects.has(prevProjId)
    ) {
      const prevProj = state.projects.find((p) => p.id === prevProjId);
      if (!projectHasLiveActivity(prevProj)) {
        state.expandedProjects.delete(prevProjId);
      }
    }
    if (nextProjId) expandProjectAncestors(nextProjId);
  }

  // 右侧切换会话或通过全局搜索跳转时，在绝不打断用户主动滚动的前提下平滑定位到激活会话（同一会话绝不重复拉拽）
  function scrollActiveProjectAndSessionIntoView({ force = false } = {}) {
    const targetKey = state.activeSessionKey || "";
    if (!targetKey) return;
    if (!force) {
      if (targetKey === lastAutoScrolledSessionKey) return;
      if (state.isPointerOverList || Date.now() - lastUserScrollAt < 2600) {
        lastAutoScrolledSessionKey = targetKey;
        return;
      }
    }
    lastAutoScrolledSessionKey = targetKey;
    programmaticScrollUntil = Date.now() + 520;
    requestAnimationFrame(() => {
      programmaticScrollUntil = Date.now() + 520;
      const projHdr = listContainer.querySelector(".project-header.active-project");
      const activeEl = listContainer.querySelector(".session-item.active");
      if (projHdr && activeEl && listContainer) {
        const cRect = listContainer.getBoundingClientRect();
        const pRect = projHdr.getBoundingClientRect();
        const sRect = activeEl.getBoundingClientRect();
        const spanH = sRect.bottom - pRect.top;
        if (spanH > 0 && spanH <= cRect.height - 20) {
          if (pRect.top < cRect.top + 6) {
            projHdr.scrollIntoView({ block: "start", behavior: "smooth" });
            return;
          }
          if (sRect.bottom > cRect.bottom - 6) {
            activeEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
            return;
          }
          return;
        }
      }
      if (activeEl && typeof activeEl.scrollIntoView === "function") {
        activeEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } else if (projHdr && typeof projHdr.scrollIntoView === "function") {
        projHdr.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    });
  }

  // 全量渲染左侧 Agent Sessions 面板（上方独立 PROJECTS 区 + 下方独立 CONVERSATIONS 区）
  function renderAll() {
    updateChipCountsOnly();
    const activeProjectId = findOwningProjectId(state.activeSessionKey);
    const frag = document.createDocumentFragment();

    // PROJECTS 区在任意工作空间下均全局互通：随时可访问其他模型工作空间创建的全部 Project 及其内部所有跨模型对话与任务
    const realProjects = state.projects.filter((p) => !p.isVirtual);

    const baseStandalone = Array.isArray(state.standaloneSessions)
      ? state.standaloneSessions
      : state.sessions.filter((s) => !s.belongsToRealProject);

    const filteredStandalone = baseStandalone.filter(
      (s) => state.filterHarness === "all" || s.harness === state.filterHarness
    );

    // 首次安装且本地还没有任何会话时，展示环境检查向导入口
    if (state.projects.length === 0 && state.sessions.length === 0) {
      const box = document.createElement("div");
      box.className = "empty";
      box.textContent = "No local sessions yet. Click + to start a chat or open Setup.";
      const cta = document.createElement("button");
      cta.className = "setup-cta";
      cta.textContent = "Setup & Environment Check";
      cta.addEventListener("click", () => vscode.postMessage({ type: "openSetup" }));
      box.appendChild(document.createElement("br"));
      box.appendChild(cta);
      frag.appendChild(box);
    }

    // ---- 第一部分：PROJECTS（项目区） ----
    const projSection = document.createElement("div");
    projSection.className = "section";
    const projHeader = document.createElement("div");
    projHeader.className = "section-header";
    projHeader.title = "Drag any folder or session here to extract it as an independent Project";
    projHeader.innerHTML =
      `<span>Projects</span>` +
      `<span class="section-hdr-right">` +
      `<span class="section-count">${realProjects.length}</span>` +
      `<button type="button" class="section-add-btn" title="Add Global Project Folder…">${ICONS.plus}</button>` +
      `</span>`;
    projHeader.querySelector(".section-add-btn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      vscode.postMessage({ type: "addLocalFolderProject" });
    });
    bindTreeDropTarget(projHeader, { openAsProjectOnly: true });
    projSection.appendChild(projHeader);

    if (!realProjects.length) {
      const emp = document.createElement("div");
      emp.className = "empty";
      emp.textContent = "No matching projects";
      projSection.appendChild(emp);
    } else {
      const children = new Map();
      for (const project of realProjects) {
        const parentId = projectParents.get(project.id) || "";
        if (!children.has(parentId)) children.set(parentId, []);
        children.get(parentId).push(project);
      }
      const renderProject = (proj, container) => {
        const groupEl = document.createElement("div");
        groupEl.dataset.projectId = proj.id;
        const isExpanded = state.expandedProjects.has(proj.id);
        const isActiveProj = Boolean(activeProjectId && proj.id === activeProjectId);
        groupEl.className =
          "project-group" +
          (isExpanded ? "" : " collapsed") +
          (isActiveProj ? " is-active-project" : "");

        const allProjSessions = proj.sessions || [];
        const sessions = allProjSessions;
        const projHarnessSet = new Set(
          allProjSessions.map((s) => s.harness).filter((hid) => hid && hid !== "hub")
        );
        // 参与模型按固定顺序（Antigravity → Codex → Claude）排列，保证同一组合的颜色顺序稳定；新模型加入后下一次刷新即实时换色
        const HARNESS_ORDER = ["antigravity", "codex", "claude"];
        const projHarnesses = Array.from(projHarnessSet).sort(
          (x, y) => HARNESS_ORDER.indexOf(x) - HARNESS_ORDER.indexOf(y)
        );
        const collabMembers = projHarnesses.filter((h) => HARNESS_ORDER.includes(h));
        const isCollabProj = collabMembers.length >= 2;

        const displayProjName = proj.name;
        const isEditingProj = state.editingProjectId === proj.id;
        const header = document.createElement("div");
        header.className =
          "project-header" +
          (isActiveProj ? " active-project" : "") +
          (isCollabProj ? " is-collab-project" : "") +
          (isEditingProj ? " editing" : "");
        if (isCollabProj) {
          header.dataset.projAccent = "collab";
          header.dataset.collab = collabMembers.join("+");
          header.dataset.collabCount = String(collabMembers.length);
        } else if (projHarnesses[0]) {
          header.dataset.projAccent = projHarnesses[0];
        }
        if (isCollabProj && !isEditingProj) {
          header.appendChild(
            createPixelPrismOverlay(
              "collab:" + collabMembers.join("+"),
              "project",
              "p:" + proj.id,
              !isActiveProj
            )
          );
        }
        if (!isEditingProj) header.tabIndex = 0;
        const gitTip = proj.git
          ? [
              `Branch: ${proj.git.branch}${proj.git.isWorktree ? " (Worktree)" : ""}`,
              proj.git.dirtyCount > 0 ? `${proj.git.dirtyCount} uncommitted` : "Clean",
              proj.git.worktreeCount > 1 ? `${proj.git.worktreeCount} worktrees` : "",
            ]
              .filter(Boolean)
              .join(" · ")
          : "";
        header.title = [displayProjName, proj.path || "", gitTip].filter(Boolean).join("\n");

        const chev = document.createElement("span");
        chev.className = "chevron";
        chev.textContent = "▾";

        const badge = document.createElement("span");
        badge.className = "proj-badge unified";
        badge.innerHTML = isExpanded ? ICONS.folderOpen : ICONS.folder;

        const countEl = document.createElement("span");
        countEl.className = "proj-count";
        countEl.textContent = String(sessions.length);

        header.appendChild(chev);
        header.appendChild(badge);

        if (isEditingProj) {
          header.appendChild(
            createInlineInput(
              displayProjName,
              (val) => commitProjectRename(proj, val),
              () => cancelAnyEdit()
            )
          );
        } else {
          const canRenameProj = proj.canRename !== false;
          const canDeleteProj = proj.canDeleteProject !== false;

          // 构建单个项目头部的右键操作菜单（新建/续接对话、独立 Worktree、代码审查、重命名与移除）
          const buildProjMenuItems = () => {
            const baseProjCollab = {
              targetKind: "project",
              projectPath: proj.path || "",
              projectName: displayProjName,
            };
            const items = [
              ...buildCollabMenuEntries(baseProjCollab, {
                continueLabel: "New / Continue Session with Agent…",
                hasGit: Boolean(proj.git),
              }),
              ...(proj.git
                ? [
                    {
                      icon: ICONS.sparkle,
                      label:
                        proj.git.dirtyCount > 0
                          ? `Review Changes with AI (${proj.git.dirtyCount})`
                          : `Review Latest Commit (${proj.git.branch})`,
                      onClick: () =>
                        vscode.postMessage({
                          type: "reviewGitDiff",
                          repoRoot: proj.git.repoRoot,
                          filePaths: [],
                          label: proj.name,
                          sourceHarness: proj.harness,
                        }),
                    },
                  ]
                : []),
              {
                icon: ICONS.memory,
                label: "Open Project Shared Memory (SHARED_MEMORY.md)",
                onClick: () =>
                  vscode.postMessage({
                    type: "openProjectMemory",
                    projectPath: proj.path || "",
                    projectName: displayProjName,
                  }),
              },
            ];
            if (proj.canOpenFolder && proj.path) {
              const isProjFilesVisible =
                sessions.length === 0
                  ? state.expandedDirs.has(proj.path)
                  : state.shownProjectFiles.has(proj.path);
              items.push(
                { separator: true },
                {
                  icon: isProjFilesVisible ? ICONS.folderOpen : ICONS.folder,
                  label: isProjFilesVisible ? "Hide Project Files" : "Show Project Files",
                  onClick: () => toggleProjectRootFiles(proj, sessions.length > 0),
                },
                {
                  icon: ICONS.moveFolder,
                  label: "Rename Folder on Disk…",
                  // 向宿主请求重命名磁盘目录。
                  onClick: () => vscode.postMessage({ type: "renameProjectFolder", oldPath: proj.path }),
                },
                {
                  icon: ICONS.nestProject,
                  label: "Move Project Folder into Another Project…",
                  onClick: () => vscode.postMessage({ type: "moveProjectIntoFolder", projectPath: proj.path }),
                },
                ...(proj.parentProjectPath ? [{
                  icon: ICONS.promote,
                  label: "Show as Independent Project",
                  onClick: () => vscode.postMessage({ type: "promoteToProject", folderPath: proj.path, suggestedName: proj.name, skipPrompt: true }),
                }] : []),
                {
                  icon: ICONS.upload,
                  label: "Add Files / Folders to Project…",
                  onClick: () => {
                    state.expandedProjects.add(proj.id);
                    state.shownProjectFiles.add(proj.path);
                    state.expandedDirs.add(proj.path);
                    vscode.postMessage({
                      type: "pickAndAddFsEntries",
                      targetDir: proj.path,
                      targetProjectRoot: proj.path,
                      targetSessionKey: "",
                    });
                  },
                },
                {
                  icon: ICONS.window,
                  label: "Open Folder in VS Code",
                  onClick: () => vscode.postMessage({ type: "openProjectFolder", path: proj.path }),
                },
                {
                  icon: ICONS.external,
                  label: state.revealLabel || "Reveal in Finder",
                  onClick: () => vscode.postMessage({ type: "revealInFinder", targetPath: proj.path }),
                },
                {
                  icon: ICONS.terminal,
                  label: "Open Terminal in Project",
                  onClick: () =>
                    vscode.postMessage({
                      type: "openTerminalAt",
                      targetPath: proj.path,
                      label: proj.name,
                    }),
                }
              );
            }
            if (proj.git) {
              const siblingWts = (proj.git.worktrees || []).filter((w) => !w.isCurrent);
              if (siblingWts.length > 0) {
                items.push({ separator: true });
                for (const wt of siblingWts.slice(0, 5)) {
                  items.push({
                    icon: ICONS.worktree,
                    label: `Open Worktree: ${wt.branch} (${wt.name})`,
                    onClick: () =>
                      vscode.postMessage({
                        type: "openWorktree",
                        path: wt.path,
                        newWindow: true,
                      }),
                  });
                }
              }
            }
            if (canRenameProj || canDeleteProj) {
              items.push({ separator: true });
            }
            if (canRenameProj) {
              // 打开项目显示名称的内联编辑器。
              items.push({ icon: ICONS.edit, label: "Rename Project Display Name (F2)", onClick: () => startProjectRename(proj.id) });
            }
            if (canDeleteProj) {
              items.push({
                icon: ICONS.trash,
                label: "Remove Project…",
                danger: true,
                onClick: () => requestDeleteProject(proj, allProjSessions.length),
              });
            }
            return items;
          };

          const nameEl = document.createElement("span");
          nameEl.className = "proj-name";
          nameEl.textContent = displayProjName;

          // 项目头仅保留 `+`（新建/协同）与 `⋯`（完整文字菜单）两枚 18px 幽灵微按钮，彻底消除 5 图标大白框遮挡与误删
          const actions = document.createElement("span");
          actions.className = "proj-actions";

          const addProjBtn = document.createElement("button");
          addProjBtn.type = "button";
          addProjBtn.className = "mini-act collab";
          addProjBtn.title = `New / Continue Session in "${displayProjName}"…`;
          addProjBtn.innerHTML = ICONS.plus;
          addProjBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            triggerCollaborate({
              targetKind: "project",
              projectPath: proj.path || "",
              projectName: displayProjName,
              ...(state.filterHarness !== "all" ? { targetHarness: state.filterHarness } : {}),
            });
          });
          actions.appendChild(addProjBtn);

          const moreProjBtn = document.createElement("button");
          moreProjBtn.type = "button";
          moreProjBtn.className = "mini-act";
          moreProjBtn.title = "Project actions…";
          moreProjBtn.innerHTML = ICONS.more;
          moreProjBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openContextMenuFromButton(moreProjBtn, buildProjMenuItems());
            if (e.detail === 0) ctxMenu.querySelector("button")?.focus();
          });
          actions.appendChild(moreProjBtn);

          header.appendChild(nameEl);

          // 在所有工作空间下均展示该项目涉及的多模型协同徽标，方便随时识别与接力跨模型项目进展
          if (projHarnesses.length > 0) {
            const hWrap = document.createElement("span");
            hWrap.className = "proj-harnesses";
            for (const hid of projHarnesses) {
              if (!ICONS[hid]) continue;
              const hDot = document.createElement("span");
              hDot.className = "proj-h-ic " + hid;
              hDot.innerHTML = ICONS[hid];
              hWrap.appendChild(hDot);
            }
            header.appendChild(hWrap);
          }

          if (proj.git && proj.git.isWorktree && proj.git.branch) {
            const wtPill = document.createElement("span");
            wtPill.className = "proj-wt-pill";
            wtPill.textContent = `⎇ ${proj.git.branch}`;
            wtPill.title = `Git Worktree: ${proj.git.branch}`;
            header.appendChild(wtPill);
          }
          updateProjectActivityDot(header, proj.id);
          if (proj.git?.dirtyCount > 0) {
            const changes = document.createElement("span");
            changes.className = "session-dirty-badge";
            changes.textContent = `±${proj.git.dirtyCount}`;
            changes.title = `${proj.git.dirtyCount} uncommitted changes`;
            header.appendChild(changes);
          }
          header.appendChild(countEl);
          header.appendChild(actions);

          if (proj.canOpenFolder && proj.path) {
            // 支持直接拖动项目头向外投递整个项目目录，或把深层子目录文件拖回项目头一键移出到项目根目录，以及从 Finder 拖入文件/文件夹添加进项目
            // Project header acts as both drag-out folder source and drop target (moves nested items out to project root or imports external drops)
            bindTreeDragSource(header, {
              path: proj.path,
              isProject: true,
              parentProjectPath: proj.parentProjectPath,
              isDir: true,
              name: proj.name,
              sessionKey: "",
              projectPath: proj.path,
            });
            bindTreeDropTarget(header, {
              acceptsProjectFolder: true,
              targetDir: proj.path,
              targetProjectRoot: proj.path,
              targetSessionKey: "",
              defaultMode: "auto",
              onAutoExpand: !isExpanded
                ? () => {
                    state.expandedProjects.add(proj.id);
                    if (activeDragSession) {
                      groupEl.classList.remove("collapsed");
                      state.pendingRenderAfterHover = true;
                    } else {
                      renderAll();
                    }
                  }
                : null,
              onDropSuccess: () => {
                state.expandedProjects.add(proj.id);
                state.shownProjectFiles.add(proj.path);
                state.expandedDirs.add(proj.path);
              },
            });
          }

          header.addEventListener("click", (e) => {
            if (
              canRenameProj &&
              e &&
              e.target &&
              typeof e.target.closest === "function" &&
              e.target.closest(".proj-name") &&
              (e.detail >= 2 ||
                (state._lastTitleClickKey === `p:${proj.id}` && Date.now() - (state._lastTitleClickAt || 0) < 340))
            ) {
              state._lastTitleClickKey = "";
              state._lastTitleClickAt = 0;
              e.preventDefault();
              e.stopPropagation();
              startProjectRename(proj.id);
              return;
            }
            if (canRenameProj && e && e.target && typeof e.target.closest === "function" && e.target.closest(".proj-name")) {
              state._lastTitleClickKey = `p:${proj.id}`;
              state._lastTitleClickAt = Date.now();
            }
            if (state.expandedProjects.has(proj.id)) {
              state.expandedProjects.delete(proj.id);
              state.userExpandedProjects.delete(proj.id);
            } else {
              state.expandedProjects.add(proj.id);
              state.userExpandedProjects.add(proj.id);
            }
            renderAll();
          });
          header.addEventListener("keydown", (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              header.click();
            } else if (e.key === "F2" && canRenameProj) {
              e.preventDefault();
              startProjectRename(proj.id);
            }
          });
          header.addEventListener("contextmenu", (e) => {
            openContextMenu(e, buildProjMenuItems());
          });
        }

        const bodyWrap = document.createElement("div");
        bodyWrap.className = "project-body";

        // 已折叠的项目跳过内部成百上千条隐藏会话与文件树的 DOM 构建与事件挂载，展开时才按需渲染
        if (isExpanded) {
          for (const child of children.get(proj.id) || []) renderProject(child, bodyWrap);
          if (sessions.length > 0) {
            for (const s of sessions) {
              bodyWrap.appendChild(createSessionRow(s, true));
            }
          } else if (!proj.canOpenFolder) {
            const emp = document.createElement("div");
            emp.className = "proj-empty";
            emp.textContent = "No sessions · click + to start";
            bodyWrap.appendChild(emp);
          }
        }

        // 还没有会话的本地项目默认展示目录入口；有会话的项目开启文件树后，点击根目录行只折叠/展开子项而不把入口隐藏掉
        const showRootFiles =
          isExpanded &&
          (sessions.length === 0 ||
            state.shownProjectFiles.has(proj.path) ||
            state.expandedDirs.has(proj.path));
        if (proj.canOpenFolder && proj.path && showRootFiles) {
          const filesBox = document.createElement("div");
          filesBox.className = "files-box";
          const isFilesOpen = state.expandedDirs.has(proj.path);
          const folderName = proj.path.split(/[\\/]/).filter(Boolean).pop() || proj.name || "Folder";

          filesBox.appendChild(
            createFolderTreeRow({
              labelText: folderName + "/",
              dirPath: proj.path,
              renameBaseName: folderName,
              editKey: `proot:${proj.path}`,
              extraClass: "files-root",
              isOpen: isFilesOpen,
              onToggle: () => {
                state.shownProjectFiles.add(proj.path);
                toggleDir(proj.path);
              },
              meta: { projectPath: proj.path, projectName: proj.name },
            })
          );
          if (isFilesOpen) {
            appendDirChildren(filesBox, proj.path, 1, {
              projectPath: proj.path,
              projectName: proj.name,
            });
          }
          bodyWrap.appendChild(filesBox);
        }

        groupEl.appendChild(header);
        groupEl.appendChild(bodyWrap);
        container.appendChild(groupEl);
      };
      for (const root of children.get("") || []) renderProject(root, projSection);
    }
    frag.appendChild(projSection);

    // ---- 第二部分：CONVERSATIONS（不属于任何 Project 的独立对话） ----
    const convSection = document.createElement("div");
    convSection.className = "section";
    const convHeader = document.createElement("div");
    convHeader.className = "section-header";
    const convAddTitle =
      state.filterHarness !== "all"
        ? `New Standalone ${
            state.filterHarness === "codex"
              ? "Codex"
              : state.filterHarness === "claude"
                ? "Claude Code"
                : "Antigravity"
          } Conversation`
        : "New Standalone Conversation…";
    convHeader.innerHTML =
      `<span>Conversations</span>` +
      `<span class="section-hdr-right">` +
      `<span class="section-count">${filteredStandalone.length}</span>` +
      `<button type="button" class="section-add-btn" data-role="new-standalone-conv" title="${convAddTitle}">${ICONS.plus}</button>` +
      `</span>`;
    const convAddBtn = convHeader.querySelector('[data-role="new-standalone-conv"]');
    convAddBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (state.filterHarness !== "all") {
        startStandaloneConversation(state.filterHarness);
        return;
      }
      const enabledSet = new Set(state.enabledHarnesses);
      const enabledCatalog = CATALOG.filter((h) => enabledSet.size === 0 || enabledSet.has(h.id));
      if (enabledCatalog.length === 1) {
        startStandaloneConversation(enabledCatalog[0].id);
        return;
      }
      openContextMenuFromButton(
        convAddBtn,
        enabledCatalog.map((h) => ({
          icon: ICONS[h.id] || ICONS.chatPlus,
          label: `New ${h.name} Conversation`,
          onClick: () => startStandaloneConversation(h.id),
        }))
      );
    });
    convSection.appendChild(convHeader);

    if (!filteredStandalone.length) {
      const emp = document.createElement("div");
      emp.className = "empty";
      emp.textContent = "No standalone conversations";
      convSection.appendChild(emp);
    } else {
      for (const s of filteredStandalone) {
        convSection.appendChild(createSessionRow(s, state.filterHarness === "all"));
      }
    }
    frag.appendChild(convSection);

    const prevScroll = listContainer.scrollTop;
    listContainer.innerHTML = "";
    listContainer.appendChild(frag);
    listContainer.scrollTop = prevScroll;
    savePersistedUiState();
    ensurePixelPrismLoop();
  }





  /* ---- 事件绑定与消息监听 / Event listeners ---- */

  newBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.filterHarness !== "all") {
      startStandaloneConversation(state.filterHarness);
      return;
    }
    if (newPopover.classList.contains("open")) closePopover();
    else openPopover();
  });

  if (toolsBtn) {
    toolsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (toolsPopover && toolsPopover.classList.contains("open")) closeToolsPopover();
      else openToolsPopover();
    });
  }

  document.addEventListener("click", () => {
    closePopover();
    closeToolsPopover();
    closeCtxMenu();
  });

  // 鼠标移出会话列表区域后，在未处于拖拽或行内编辑状态时立即执行悬停期间被延迟挂起的状态重绘
  const flushDeferredHoverRender = () => {
    state.isPointerOverList = false;
    if (state.pendingRenderAfterHover && !isEditingAny() && !activeDragSession) {
      state.pendingRenderAfterHover = false;
      renderAll();
    }
  };

  // 记录用户主动滚动侧边栏的时间戳，防止后台轮询或右侧焦点抖动将用户正在向上翻阅的列表强行拉回当前对话
  const markUserListScrollIntent = () => {
    lastUserScrollAt = Date.now();
  };

  listContainer.addEventListener("mouseenter", () => {
    state.isPointerOverList = true;
  });
  listContainer.addEventListener("mouseleave", flushDeferredHoverRender);
  listContainer.addEventListener("wheel", markUserListScrollIntent, { passive: true });
  listContainer.addEventListener("touchmove", markUserListScrollIntent, { passive: true });
  listContainer.addEventListener("scroll", () => {
    if (Date.now() > programmaticScrollUntil) {
      lastUserScrollAt = Date.now();
    }
    closeCtxMenu();
    ensurePixelPrismLoop();
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      scrollSaveTimer = null;
      savePersistedUiState();
    }, 140);
  });
  window.addEventListener("blur", () => {
    closePopover();
    closeToolsPopover();
    closeCtxMenu();
    flushDeferredHoverRender();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closePopover();
      closeToolsPopover();
      closeCtxMenu();
      return;
    }
    if (isEditingAny()) return;
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K" || e.key === "p" || e.key === "P")) {
      e.preventDefault();
      vscode.postMessage({ type: "openOmniSearch" });
    } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      vscode.postMessage({ type: "openOmniSearch" });
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "state") {
      state.projects = Array.isArray(msg.projects) ? msg.projects : [];
      projectParents = indexProjectParents(state.projects, msg.foldProjectPaths);
      projectActivity = new Map();
      directProjectActivity = new Map();
      for (const p of state.projects) {
        const sessions = p.sessions || [];
        const status = sessions.some(s => s.activityState === "running") ? "running" :
          sessions.some(s => s.activityState === "needs_you") ? "needs_you" : "";
        if (!status) continue;
        directProjectActivity.set(p.id, status);
        for (let id = p.id; id; id = projectParents.get(id)) {
          if (projectActivity.get(id) === "running" || projectActivity.get(id) === status) break;
          projectActivity.set(id, status);
        }
      }
      state.sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
      state.standaloneSessions = Array.isArray(msg.standaloneSessions)
        ? msg.standaloneSessions
        : state.sessions.filter((s) => !s.belongsToRealProject);
      state.counts = msg.counts || state.counts;
      if (msg.activityCounts) state.activityCounts = msg.activityCounts;
      if (msg.capabilities) state.capabilities = msg.capabilities;
      if (typeof msg.hasGitLens === "boolean") state.hasGitLens = msg.hasGitLens;
      if (Array.isArray(msg.enabledHarnesses) && msg.enabledHarnesses.length > 0) {
        state.enabledHarnesses = msg.enabledHarnesses;
      }
      const manualClickLocked = !acceptsFocusMessage(msg.clickSequence);
      if (msg.activeHarness && !manualClickLocked) state.activeHarness = msg.activeHarness;
      if (typeof msg.revealLabel === "string" && msg.revealLabel) {
        state.revealLabel = msg.revealLabel;
      }

      // 右侧 Side Chat 切换会话后，左侧自动联动切换到对应 Project 并高亮 Project Header + Session 行
      // Auto-sync Left Sidebar Project focus, active Project highlight & scroll when Right Side Chat switches session
      let activeSessionChangedFromBackend = false;
      let activeSessionClearedFromBackend = false;
      const prevSessionKey = state.activeSessionKey;
      if (typeof msg.activeSessionKey === "string") {
        if (
          !manualClickLocked &&
          msg.activeSessionKey !== state.activeSessionKey
        ) {
          state.activeSessionKey = msg.activeSessionKey;
          if (msg.activeSessionKey) {
            activeSessionChangedFromBackend = true;
          } else {
            activeSessionClearedFromBackend = true;
          }
        }
      }

      const wasRestoredReload = Boolean(msg.initialLoad && restoredFromVscodeState);
      if (wasRestoredReload) {
        restoredFromVscodeState = false;
        if (
          state.activeSessionKey &&
          !state.sessions.some((s) => s.harness + ":" + s.id === state.activeSessionKey)
        ) {
          state.activeSessionKey = msg.activeSessionKey || "";
        }
        for (const dirPath of state.expandedDirs) {
          requestDirEntries(dirPath, false);
        }
      } else if (msg.initialLoad || activeSessionChangedFromBackend) {
        syncActiveProjectFocus(state.activeSessionKey, prevSessionKey, {
          isSideChatSwitch: activeSessionChangedFromBackend && !msg.initialLoad,
          isInitial: Boolean(msg.initialLoad),
        });
      }

      const genuinelySwitchedToNewSession = Boolean(
        activeSessionChangedFromBackend &&
          state.activeSessionKey &&
          state.activeSessionKey !== lastAutoScrolledSessionKey
      );
      const forceNow = Boolean(
        msg.initialLoad ||
          state.forceNextStateRender ||
          genuinelySwitchedToNewSession ||
          activeSessionClearedFromBackend
      );
      state.forceNextStateRender = false;

      if (isEditingAny()) {
        return;
      }
      if (activeDragSession || (state.isPointerOverList && !forceNow)) {
        refreshVisibleActivity();
        state.pendingRenderAfterHover = true;
        if (filterChips && filterChips.children.length > 0) {
          updateChipCountsOnly();
        } else {
          renderFilterChips();
        }
        if (newPopover && !newPopover.classList.contains("open")) {
          buildNewChatPopover();
        }
      } else {
        buildNewChatPopover();
        renderFilterChips();
        state.pendingRenderAfterHover = false;
        renderAll();
        if (wasRestoredReload) {
          if (pendingRestoredScrollTop > 0) {
            programmaticScrollUntil = Date.now() + 360;
            listContainer.scrollTop = pendingRestoredScrollTop;
            pendingRestoredScrollTop = 0;
          }
          if (state.activeSessionKey) {
            lastAutoScrolledSessionKey = state.activeSessionKey;
          }
        } else if (msg.initialLoad && state.activeSessionKey) {
          scrollActiveProjectAndSessionIntoView({ force: true });
        } else if (genuinelySwitchedToNewSession) {
          scrollActiveProjectAndSessionIntoView({ force: false });
        }
      }
    } else if (msg.type === "selectSession" && msg.harness && msg.sessionId) {
      const prevSessionKey = state.activeSessionKey;
      const nativeKey = msg.harness + ":" + msg.sessionId;
      const group = state.sessions.find(s => s.mergedSourceKeys?.includes(nativeKey));
      const nextKey = group ? group.harness + ":" + group.id : nativeKey;
      const forceScroll = Boolean(msg.forceScroll);
      if (!acceptsFocusMessage(msg.clickSequence)) return;
      if (nextKey === prevSessionKey && !forceScroll) {
        return;
      }
      state.activeHarness = msg.harness;
      state.activeSessionKey = nextKey;
      syncActiveProjectFocus(nextKey, prevSessionKey, {
        isSideChatSwitch: Boolean(msg.fromSideChat || nextKey !== prevSessionKey),
        isInitial: false,
      });
      renderFilterChips();
      if (!activeDragSession && !isEditingAny()) {
        renderAll();
      } else {
        state.pendingRenderAfterHover = true;
      }
      if (forceScroll || (msg.shouldScroll !== false && nextKey !== lastAutoScrolledSessionKey)) {
        scrollActiveProjectAndSessionIntoView({ force: forceScroll });
      }
    } else if (msg.type === "projectAdded") {
      const project = state.projects.find((item) => item.id === msg.projectId);
      if (project?.path) {
        state.expandedProjects.add(project.id);
        state.userExpandedProjects.add(project.id);
        expandProjectAncestors(project.id);
        state.shownProjectFiles.add(project.path);
        state.expandedDirs.add(project.path);
        requestDirEntries(project.path, true);
        renderAll();
        listContainer.querySelector(`[data-project-id="${CSS.escape(project.id)}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (msg.type === "dirEntries" && msg.dirPath) {
      state.dirCache.set(msg.dirPath, {
        loading: false,
        entries: Array.isArray(msg.entries) ? msg.entries : [],
        truncated: Boolean(msg.truncated),
        error: msg.error || "",
      });
      if (activeDragSession) {
        state.pendingRenderAfterHover = true;
      } else if (!isEditingAny()) {
        renderAll();
      }
    } else if (msg.type === "fsEntryRenamed" && msg.oldPath && msg.newPath) {
      const oldP = String(msg.oldPath);
      const newP = String(msg.newPath);
      if (msg.targetProjectRoot) {
        const target = state.projects.find((p) => p.path === msg.targetProjectRoot);
        if (target) {
          state.expandedProjects.add(target.id);
          expandProjectAncestors(target.id);
        }
        state.forceNextStateRender = true;
      }
      // 将持久化展开集合中的旧目录前缀同步替换为改名后的新路径前缀
      const remapPrefix = (val) => {
        if (!val) return val;
        if (val === oldP) return newP;
        if (val.startsWith(oldP + "/") || val.startsWith(oldP + "\\")) {
          return newP + val.slice(oldP.length);
        }
        return val;
      };
      state.activeFilePath = remapPrefix(state.activeFilePath);
      for (const setObj of [state.expandedDirs, state.shownProjectFiles]) {
        for (const v of Array.from(setObj)) {
          const nextV = remapPrefix(v);
          if (nextV !== v) {
            setObj.delete(v);
            setObj.add(nextV);
          }
        }
      }
      const oldId = "proj:path:" + (msg.foldProjectPaths ? oldP.toLowerCase() : oldP);
      const newId = "proj:path:" + (msg.foldProjectPaths ? newP.toLowerCase() : newP);
      for (const expanded of [state.expandedProjects, state.userExpandedProjects]) {
        for (const id of Array.from(expanded)) {
          if (id === oldId || id.startsWith(oldId + "/") || id.startsWith(oldId + "\\")) {
            expanded.delete(id);
            expanded.add(newId + id.slice(oldId.length));
          }
        }
      }
      for (const [k, val] of Array.from(state.dirCache.entries())) {
        const nextK = remapPrefix(k);
        if (nextK !== k) {
          state.dirCache.delete(k);
          state.dirCache.set(nextK, val);
        }
      }
      savePersistedUiState();
    }
  });

  buildNewChatPopover();
  renderFilterChips();
  vscode.postMessage({ type: "ready" });
})();
