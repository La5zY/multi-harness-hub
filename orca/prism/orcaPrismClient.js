// Multi-Harness Hub · Orca Prism 主渲染窗口深度融合层（运行于 Orca Electron 顶层 DOM，无损保留全部原生能力）
// 1. 左栏统一项目与会话导航（[data-sidebar-projects-list] 内 #mhh-orca-unified-tree，唯一 3D 像素棱镜高亮，原生右键菜单共生扩展）
// 2. 中栏对话与原地分屏阅读舞台（#mhh-orca-thread-inspector + .mhh-ti-split-pane，会话内思维链、完整进度流与代码/Markdown 并排分屏）
// 3. 右栏无框协同与原生会话索引同屏融合（[ 协同 | 简报 ] + 无框工作流拓扑流 + 原生会话检索 + 右下系统级全局 CLI 终端）
// 4. 零重启热启停与跨端全量同步（监听 plugins.onChanged 0ms 无损恢复原生界面；VS Code / CLI / Orca 终端会话增删改实时同步）
(function () {
  "use strict";

  if (typeof window === "undefined" || window !== window.top) return;

  const cfg = window.__MHH_ORCA_PRISM_CONFIG__;
  if (!cfg || !cfg.gatewayOrigin || !cfg.token) return;
  let ACTIVE_INSTANCE_KEY = cfg.buildHash ? `${cfg.token}:${cfg.buildHash}` : String(cfg.token);

  if (
    window.__MHH_ORCA_PRISM_ACTIVE__ === ACTIVE_INSTANCE_KEY &&
    typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function" &&
    document.getElementById("mhh-orca-prism-style") &&
    (document.getElementById("mhh-orca-unified-tree")?.isConnected ||
      !document.querySelector("[data-sidebar-content-shell]"))
  ) {
    return;
  }

  if (Array.isArray(window.__MHH_ORCA_PRISM_TEARDOWNS__)) {
    while (window.__MHH_ORCA_PRISM_TEARDOWNS__.length > 0) {
      const fn = window.__MHH_ORCA_PRISM_TEARDOWNS__.pop();
      try {
        if (typeof fn === "function") fn();
      } catch {}
    }
  }
  if (typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function") {
    try {
      window.__MHH_ORCA_PRISM_TEARDOWN__();
    } catch {}
  }

  // 立即抢占单例活跃锁，彻底阻断守护进程与插件 worker 并发注入导致的双份 DOM 栏位
  window.__MHH_ORCA_PRISM_ACTIVE__ = ACTIVE_INSTANCE_KEY;
  delete document.documentElement.dataset.mhhSidebarPassthrough;

  // 彻底清理可能由旧版本残留的同前缀耦合节点与旧版胶囊，确保新实例永远唯一且零隐藏层残留
  for (const orphan of document.querySelectorAll('[id^="mhh-orca-"], .mhh-wb-workflow-pill, .mhh-wb-hub-sessions')) {
    try {
      orphan.remove();
    } catch {}
  }
  const staleRp = document.querySelector("[data-right-sidebar-panel]");
  if (staleRp) {
    delete staleRp.dataset.mhhHideNativeVault;
  }

  let instanceBootCommitted = false;

  let ORIGIN = String(cfg.gatewayOrigin).replace(/\/+$/, "");
  let TOKEN = String(cfg.token);
  const subagentPrefixes = new Set(
    (Array.isArray(cfg.subagentPrefixes) ? cfg.subagentPrefixes : []).map((s) => String(s).toLowerCase())
  );

  let disposed = false;
  let peekNativeSidebar = false;
  let oemUid = 0;

  // [ZH] 零开销解析 CSS 背景色亮度，彻底解决手动切浅色时移除 `.dark` 但未加 `.light` 导致误判深色的问题
  // [EN] Zero-overhead CSS background luminance detector fixing manual Light mode detection when OS is Dark
  function computeHostColorLuminance(rawColor) {
    const c = String(rawColor || "").trim();
    if (!c || c === "transparent" || c === "rgba(0, 0, 0, 0)") return null;
    const hexM = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hexM) {
      let h = hexM[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
    const rgbM = c.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i);
    if (rgbM) {
      if (rgbM[4] !== undefined && Number(rgbM[4]) <= 0.02) return null;
      return (0.2126 * Number(rgbM[1]) + 0.7152 * Number(rgbM[2]) + 0.0722 * Number(rgbM[3])) / 255;
    }
    return null;
  }

  let cachedOrcaThemeSettings = null;
  try {
    if (typeof window.api?.settings?.getSync === "function") {
      cachedOrcaThemeSettings = window.api.settings.getSync();
    } else if (typeof window.api?.settings?.get === "function") {
      void Promise.resolve(window.api.settings.get())
        .then((s) => {
          if (s && typeof s === "object") {
            cachedOrcaThemeSettings = s;
            if (typeof broadcastHostTheme === "function") broadcastHostTheme();
          }
        })
        .catch(() => {});
    }
  } catch {}

  const PRISM_OPTIC_BG_HEXES = new Set([
    "#14171d",
    "#14171e",
    "#0c0e13",
    "#f5f8fe",
    "#f4f7fd",
    "#f3f6fd",
  ]);

  function quoteCssFontNameIfNeeded(rawName) {
    const clean = String(rawName || "").trim();
    if (!clean || /^(?:default|system|system-ui|inherit|auto|sans-serif|monospace|serif)$/i.test(clean)) {
      return "";
    }
    if (clean.includes(",") || /^['"].*['"]$/.test(clean)) return clean;
    return `"${clean.replace(/"/g, '\\"')}"`;
  }

  function resolveHostFontProfile(root, cs, settings) {
    const defaultSans =
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", system-ui, sans-serif';
    const defaultMono =
      '"SF Mono", "JetBrains Mono", Menlo, ui-monospace, monospace';

    const rawCssAppFont = cs
      ? String(
          cs.getPropertyValue("--app-font-family") ||
            cs.getPropertyValue("--default-font-family") ||
            cs.getPropertyValue("--font-sans") ||
            ""
        ).trim()
      : "";
    const rawCssMonoFont = cs
      ? String(
          cs.getPropertyValue("--default-mono-font-family") ||
            cs.getPropertyValue("--editor-font-family") ||
            cs.getPropertyValue("--font-mono") ||
            ""
        ).trim()
      : "";

    const cfgAppFont = quoteCssFontNameIfNeeded(settings?.appFontFamily);
    const cfgEditorFont = quoteCssFontNameIfNeeded(settings?.editorFontFamily);
    const cfgTermFont = quoteCssFontNameIfNeeded(settings?.terminalFontFamily);

    const sansStack = cfgAppFont
      ? rawCssAppFont && rawCssAppFont.toLowerCase().includes(String(settings.appFontFamily).trim().toLowerCase())
        ? rawCssAppFont
        : `${cfgAppFont}, ${rawCssAppFont || defaultSans}`
      : rawCssAppFont || defaultSans;

    const monoStack = cfgEditorFont
      ? `${cfgEditorFont}, ${rawCssMonoFont || defaultMono}`
      : rawCssMonoFont || defaultMono;

    const terminalStack = cfgTermFont ? `${cfgTermFont}, ${monoStack}` : monoStack;
    const termSizeNum = Number(settings?.terminalFontSize);
    const terminalSizePx = `${Number.isFinite(termSizeNum) && termSizeNum >= 9 && termSizeNum <= 26 ? termSizeNum : 11.2}px`;
    const termWeightNum = Number(settings?.terminalFontWeight);
    const terminalWeight = String(
      Number.isFinite(termWeightNum) && termWeightNum >= 200 && termWeightNum <= 900 ? termWeightNum : 500
    );

    const rawSmooth = String(settings?.codeFontSmoothing || "").trim().toLowerCase();
    const smoothing =
      rawSmooth === "subpixel"
        ? "subpixel-antialiased"
        : rawSmooth === "none"
          ? "none"
          : rawSmooth === "auto"
            ? "auto"
            : "antialiased";

    const rawLig = settings?.editorLigatures;
    const ligatures =
      rawLig === false || rawLig === "none" || rawLig === "off" || rawLig === 0 ? "none" : "normal";

    if (root) {
      for (const [prop, val] of [
        ["--mhh-font-sans", sansStack],
        ["--mhh-font-mono", monoStack],
        ["--mhh-font-terminal", terminalStack],
        ["--mhh-terminal-font-size", terminalSizePx],
        ["--mhh-terminal-font-weight", terminalWeight],
        ["--mhh-code-smoothing", smoothing],
        ["--mhh-code-ligatures", ligatures],
      ]) {
        if (root.style.getPropertyValue(prop) !== val) {
          root.style.setProperty(prop, val);
        }
      }
    }

    return {
      sans: sansStack,
      mono: monoStack,
      terminal: terminalStack,
      terminalSizePx,
      terminalWeight,
      smoothing,
      ligatures,
    };
  }

  function resolveCurrentSvgSansFont() {
    const raw =
      document.documentElement?.style?.getPropertyValue("--mhh-font-sans") ||
      (document.documentElement ? getComputedStyle(document.documentElement).getPropertyValue("--app-font-family") : "") ||
      "-apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif";
    return String(raw)
      .replace(/var\([^)]+\)/g, "")
      .replace(/"/g, "'")
      .replace(/^[,\s]+|[,\s]+$/g, "") || "-apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif";
  }

  function resolveHostThemeProfile() {
    const root = document.documentElement;
    let scheme = "dark";
    let rawBg = "";
    let rootCs = null;
    const hostTokens = {};
    if (root) {
      try {
        const cs = getComputedStyle(root);
        rootCs = cs;
        rawBg = String(cs.getPropertyValue("--background") || "").trim();
        for (const [k, cssProp] of [
          ["bg", "--background"],
          ["sidebar", "--sidebar"],
          ["card", "--card"],
          ["popover", "--popover"],
          ["fg", "--foreground"],
          ["muted", "--muted-foreground"],
          ["primary", "--primary"],
          ["border", "--border"],
        ]) {
          const val = String(cs.getPropertyValue(cssProp) || "").trim();
          if (val) hostTokens[k] = val;
        }
        let detected = null;
        for (const prop of ["--background", "--sidebar", "--orca-background", "--orca-sidebar"]) {
          const lum = computeHostColorLuminance(cs.getPropertyValue(prop));
          if (lum !== null) {
            detected = lum > 0.52 ? "light" : "dark";
            break;
          }
        }
        if (!detected) {
          const bgLum = computeHostColorLuminance(cs.backgroundColor);
          if (bgLum !== null) detected = bgLum > 0.52 ? "light" : "dark";
        }
        if (!detected && document.body) {
          const bodyLum = computeHostColorLuminance(getComputedStyle(document.body).backgroundColor);
          if (bodyLum !== null) detected = bodyLum > 0.52 ? "light" : "dark";
        }
        if (!detected) {
          const cl = root.classList;
          if (cl?.contains("light") || root.dataset?.theme === "light") detected = "light";
          else if (cl?.contains("dark") || root.dataset?.theme === "dark") detected = "dark";
        }
        scheme =
          detected ||
          (window.matchMedia?.("(prefers-color-scheme: light)")?.matches ? "light" : "dark");
      } catch {}
    }

    let settings = cachedOrcaThemeSettings;
    try {
      if (typeof window.api?.settings?.getSync === "function") {
        settings = window.api.settings.getSync() || settings;
        cachedOrcaThemeSettings = settings;
      }
    } catch {}

    let isPrismOptics = false;
    const normBg = rawBg.toLowerCase();
    if (settings && typeof settings === "object") {
      const selectedThemeId = String(
        (scheme === "light"
          ? settings.pluginAppThemeLight ?? settings.pluginAppTheme
          : settings.pluginAppThemeDark ?? settings.pluginAppTheme) || ""
      );
      const wantsLiquidGlass = /liquid-glass-(?:dark|light)/i.test(selectedThemeId);
      const bgMatchesPrismOrUnset = !normBg || PRISM_OPTIC_BG_HEXES.has(normBg);
      isPrismOptics = Boolean(wantsLiquidGlass && bgMatchesPrismOrUnset);
    } else if (normBg && PRISM_OPTIC_BG_HEXES.has(normBg)) {
      isPrismOptics = true;
    }

    if (root) {
      if (root.dataset.mhhTheme !== scheme) root.dataset.mhhTheme = scheme;
      if (isPrismOptics) {
        if (root.dataset.mhhPrismOptics !== "1") root.dataset.mhhPrismOptics = "1";
      } else if (root.dataset.mhhPrismOptics) {
        delete root.dataset.mhhPrismOptics;
      }
    }

    const hostFonts = resolveHostFontProfile(root, rootCs, settings);

    return {
      colorScheme: scheme,
      skinMode: isPrismOptics ? "liquid-glass" : "adaptive",
      isPrismOptics,
      hostTokens,
      hostFonts,
    };
  }

  function detectColorScheme() {
    return resolveHostThemeProfile().colorScheme;
  }
  resolveHostThemeProfile();

  // [ZH] 动态检测 Orca 后台与当前界面语言（优先读取 `<html lang="...">`，兜底识别原生侧栏中文文案与系统语言）
  // [EN] Detect Orca's active backend/UI locale (`<html lang="...">` primary, native sidebar DOM & navigator fallback)
  function isOrcaZh() {
    const lang = String(document.documentElement?.lang || "").trim().toLowerCase();
    if (lang) return lang.startsWith("zh");
    const nativeHints = document.querySelector(
      '[aria-label*="\u5de5\u4f5c\u6811"], [aria-label*="\u667a\u80fd\u4f53"], [aria-label*="\u9879\u76ee\u64cd\u4f5c"]'
    );
    if (nativeHints) return true;
    return String(navigator.language || "").toLowerCase().startsWith("zh");
  }

  function L(zhText, enText) {
    return isOrcaZh() ? zhText : enText;
  }

  // [ZH] 按 Orca 原生左栏时间格式（`32分钟`、`3小时`、`9天` / `32m`、`3h`、`9d`）格式化相对时间戳
  // [EN] Format relative timestamps matching native Orca Left-Sidebar grammar (`32分钟`, `3小时`, `9天` / `32m`, `3h`, `9d`)
  function formatOrcaRelativeAge(tsMs) {
    const ts = Number(tsMs) || 0;
    if (ts <= 0) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return L("\u521a\u521a", "now");
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return isOrcaZh() ? `${mins}\u5206\u949f` : `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return isOrcaZh() ? `${hours}\u5c0f\u65f6` : `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 60) return isOrcaZh() ? `${days}\u5929` : `${days}d`;
    const months = Math.max(1, Math.floor(days / 30));
    return isOrcaZh() ? `${months}\u4e2a\u6708` : `${months}mo`;
  }

  // 原厂矢量品牌图标（与 VS Code 及面板内联保持 100% 一致；显式固化 width/height 防止任何未限宽 flex 容器撑大 SVG）
  function buildOemBrandSvg(harness) {
    if (harness === "codex") {
      return `<svg class="mhh-oem-svg" width="14" height="14" viewBox="0 0 24 24" fill="#10A37F" aria-hidden="true"><path fill="#10A37F" d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`;
    }
    if (harness === "claude") {
      return `<svg class="mhh-oem-svg" width="14" height="14" viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`;
    }
    const uid = ++oemUid;
    const d =
      "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
    return (
      `<svg class="mhh-oem-svg" width="14" height="14" viewBox="0 0 113 113" fill="none" aria-hidden="true">` +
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

  // 注入主题级 Liquid Glass 原生工作台光学样式表（1:1 复刻 VS Code Obsidian Prism 暗黑石板柔雾/浅色冰川晴空、46px 建筑微网格、镜面高光边与纯白呼吸灯）
  const styleEl = document.createElement("style");
  styleEl.id = "mhh-orca-prism-style";
  styleEl.textContent = `
    @property --mhh-ultra-angle {
      syntax: "<angle>";
      inherits: false;
      initial-value: 0deg;
    }

    :root,
    html[data-mhh-theme="light"],
    html.light {
      --mhh-font-sans: var(--app-font-family, var(--default-font-family, var(--font-sans, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif)));
      --mhh-font-mono: var(--default-mono-font-family, var(--editor-font-family, var(--font-mono, "SF Mono", "JetBrains Mono", Menlo, ui-monospace, monospace)));
      --mhh-font-terminal: var(--terminal-font-family, var(--mhh-font-mono));
      --mhh-terminal-font-size: 11.2px;
      --mhh-terminal-font-weight: 500;
      --mhh-code-smoothing: antialiased;
      --mhh-code-ligatures: normal;
      --mhh-dot-bg: #12161f;
      --mhh-dot-glow-strong: 0 0 0 1px rgba(255, 255, 255, 0.94), 0 0 6px rgba(15, 23, 42, 0.48), 0 0 12px rgba(15, 23, 42, 0.2);
      --mhh-dot-glow-soft: 0 0 0 1px rgba(255, 255, 255, 0.6), 0 0 2px rgba(15, 23, 42, 0.16);
      --mhh-border: var(--border, rgba(76, 98, 148, 0.14));
      --mhh-hover: color-mix(in srgb, var(--foreground, #121c2e) 6%, transparent);
      --mhh-fg: var(--foreground, #121c2e);
      --mhh-muted: var(--muted-foreground, #465672);
      --mhh-surface-bg: var(--editor-surface, var(--background, #ffffff));
      --mhh-sidebar-bg: var(--worktree-sidebar, var(--sidebar, var(--background, #f5f8fe)));
      --mhh-card-bg: var(--card, var(--sidebar, #ffffff));
      --mhh-popover-bg: var(--popover, var(--card, #ffffff));
      --mhh-accent: var(--primary, #2563eb);
    }
    html[data-mhh-theme="dark"],
    html.dark {
      --mhh-dot-bg: #ffffff;
      --mhh-dot-glow-strong: 0 0 5px rgba(255, 255, 255, 0.92), 0 0 11px rgba(255, 255, 255, 0.4);
      --mhh-dot-glow-soft: 0 0 2px rgba(255, 255, 255, 0.26), 0 0 4px rgba(255, 255, 255, 0.1);
      --mhh-border: var(--border, rgba(255, 255, 255, 0.095));
      --mhh-hover: color-mix(in srgb, var(--foreground, #eef3fb) 6.5%, transparent);
      --mhh-fg: var(--foreground, #eef3fb);
      --mhh-muted: var(--muted-foreground, #b1c0d6);
      --mhh-surface-bg: var(--editor-surface, var(--background, #14171d));
      --mhh-sidebar-bg: var(--worktree-sidebar, var(--sidebar, var(--background, #171717)));
      --mhh-card-bg: var(--card, var(--sidebar, #171717));
      --mhh-popover-bg: var(--popover, var(--card, #1c1f26));
      --mhh-accent: var(--primary, #60a5fa);
    }

    /* ---- 1. Decoupled Obsidian/Glacier Prism Optical Layer: ONLY active when Liquid Glass Dark/Light is selected (html[data-mhh-prism-optics="1"]); all other themes render 100% native Orca colors! ---- */
    html[data-mhh-prism-optics="1"][data-mhh-theme="dark"] [data-app-left-column] {
      background-color: #14171e !important;
      background-image:
        radial-gradient(96% 52% at 18% 0%, rgba(92, 112, 146, 0.38) 0%, transparent 74%),
        linear-gradient(180deg, rgba(44, 52, 66, 0.48) 0%, rgba(24, 28, 36, 0.62) 52%, rgba(15, 17, 22, 0.8) 100%),
        linear-gradient(to right, rgba(255, 255, 255, 0.022) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(255, 255, 255, 0.022) 1px, transparent 1px) !important;
      background-size: 100% 100%, 100% 100%, 42px 42px, 42px 42px !important;
      border-right: 1px solid rgba(255, 255, 255, 0.08) !important;
    }
    html[data-mhh-prism-optics="1"][data-mhh-theme="dark"] [data-workspace-shell-content],
    html[data-mhh-prism-optics="1"][data-mhh-theme="dark"] #mhh-orca-thread-inspector,
    html[data-mhh-prism-optics="1"][data-mhh-theme="dark"] [data-right-sidebar-open] {
      background-color: #14171e !important;
      background-image:
        radial-gradient(74% 52% at 20% 0%, rgba(92, 112, 146, 0.36) 0%, transparent 74%),
        linear-gradient(180deg, rgba(46, 54, 68, 0.46) 0%, rgba(24, 28, 36, 0.56) 52%, rgba(15, 17, 22, 0.78) 100%),
        linear-gradient(to right, rgba(255, 255, 255, 0.022) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(255, 255, 255, 0.022) 1px, transparent 1px) !important;
      background-size: 100% 100%, 100% 100%, 44px 44px, 44px 44px !important;
    }
    html[data-mhh-prism-optics="1"][data-mhh-theme="light"] [data-app-left-column] {
      background-color: #f3f6fd !important;
      background-image:
        radial-gradient(92% 54% at 88% 14%, rgba(140, 166, 220, 0.3) 0%, transparent 72%),
        linear-gradient(180deg, rgba(255, 255, 255, 0.76) 0%, rgba(235, 241, 252, 0.64) 100%),
        linear-gradient(to right, rgba(78, 106, 166, 0.036) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(78, 106, 166, 0.036) 1px, transparent 1px) !important;
      background-size: 100% 100%, 100% 100%, 42px 42px, 42px 42px !important;
      border-right: 1px solid rgba(84, 108, 162, 0.13) !important;
    }
    html[data-mhh-prism-optics="1"][data-mhh-theme="light"] [data-workspace-shell-content],
    html[data-mhh-prism-optics="1"][data-mhh-theme="light"] #mhh-orca-thread-inspector,
    html[data-mhh-prism-optics="1"][data-mhh-theme="light"] [data-right-sidebar-open] {
      background-color: #f4f7fd !important;
      background-image:
        radial-gradient(68% 54% at 86% 14%, rgba(140, 166, 220, 0.3) 0%, transparent 72%),
        linear-gradient(180deg, rgba(255, 255, 255, 0.78) 0%, rgba(236, 242, 253, 0.64) 100%),
        linear-gradient(to right, rgba(78, 106, 166, 0.036) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(78, 106, 166, 0.036) 1px, transparent 1px) !important;
      background-size: 100% 100%, 100% 100%, 44px 44px, 44px 44px !important;
    }
    html[data-mhh-prism-optics="1"] .titlebar-left,
    html[data-mhh-prism-optics="1"] .titlebar-right,
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] .titlebar,
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] .tab-group-canvas,
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] .bg-app-canvas,
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] [data-native-chat-root],
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] .bg-chat-canvas,
    html[data-mhh-prism-optics="1"] [data-workspace-shell-content] > .bg-background,
    html[data-mhh-prism-optics="1"] [data-left-column-list],
    html[data-mhh-prism-optics="1"] [data-sidebar-content-shell],
    html[data-mhh-prism-optics="1"] [data-sidebar-content-shell] .bg-worktree-sidebar,
    html[data-mhh-prism-optics="1"] [data-sidebar-tinted],
    html[data-mhh-prism-optics="1"] [data-worktree-sidebar],
    html[data-mhh-prism-optics="1"] [data-app-page-column],
    html[data-mhh-prism-optics="1"] [data-right-sidebar-panel-column],
    html[data-mhh-prism-optics="1"] [data-right-sidebar-panel-card],
    html[data-mhh-prism-optics="1"] [data-right-sidebar-panel] {
      background-color: transparent !important;
      background-image: none !important;
      box-shadow: none !important;
    }
    [data-worktree-card-status-slot] .rounded-full,
    [data-worktree-sidebar] .rounded-full[class*="bg-emerald"],
    [data-worktree-sidebar] .rounded-full[class*="bg-green"],
    [data-worktree-card-surface="true"] .rounded-full[class*="bg-emerald"],
    [data-worktree-card-surface="true"] .rounded-full[class*="bg-green"] {
      background: var(--mhh-dot-bg) !important;
      box-shadow: var(--mhh-dot-glow-strong) !important;
      animation: mhhHubBreathe 2.1s ease-in-out infinite !important;
    }
    .mhh-wb-hub-sessions {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    html[data-mhh-theme="light"] .mhh-wb-hub-sessions,
    html.light .mhh-wb-hub-sessions {
      border-top-color: rgba(84, 108, 162, 0.14);
    }
    .mhh-wb-session-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 3px 5px;
      border-radius: 6px;
      font-size: 11.5px;
      line-height: 1.35;
      color: var(--mhh-fg);
      cursor: pointer;
      transition: background 120ms ease;
    }
    .mhh-wb-session-row:hover {
      background: rgba(136, 166, 240, 0.12);
    }
    .mhh-wb-session-title {
      flex: 1 1 0%;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-wb-session-age {
      flex: 0 0 auto;
      font-size: 10.5px;
      color: var(--mhh-muted);
    }

    /* ---- 2. Crisp High-Contrast Native Right-Sidebar Explorer Typography & Saturated Icons (Scoped strictly to Explorer tree rows) ---- */
    [data-right-sidebar-panel]:not([data-mhh-vault-active="1"]) [role="treeitem"],
    [data-right-sidebar-panel]:not([data-mhh-vault-active="1"]) [data-explorer-item] {
      color: var(--mhh-fg) !important;
      font-weight: 490 !important;
      opacity: 1 !important;
    }
    [data-right-sidebar-panel]:not([data-mhh-vault-active="1"]) svg {
      filter: saturate(1.24) contrast(1.06);
      opacity: 0.94;
    }
    [data-right-sidebar-panel]:not([data-mhh-vault-active="1"]) [class*="text-muted-foreground"] {
      color: var(--mhh-muted) !important;
      opacity: 0.96 !important;
    }
    html[data-mhh-theme="light"] [data-right-sidebar-panel] [class*="text-amber"],
    html[data-mhh-theme="light"] [data-right-sidebar-panel] [class*="text-yellow"],
    html.light [data-right-sidebar-panel] [class*="text-amber"],
    html.light [data-right-sidebar-panel] [class*="text-yellow"] {
      color: #b45309 !important;
      font-weight: 680 !important;
    }
    html[data-mhh-theme="dark"] [data-right-sidebar-panel] [class*="text-amber"],
    html[data-mhh-theme="dark"] [data-right-sidebar-panel] [class*="text-yellow"],
    html.dark [data-right-sidebar-panel] [class*="text-amber"],
    html.dark [data-right-sidebar-panel] [class*="text-yellow"] {
      color: #fbbf24 !important;
      font-weight: 660 !important;
    }

    /* ---- 3. Clean Right Activity Rail (Zero Extension Icon & Hidden Redundant AI-Vault — Unified into Global Omni-Search) ---- */
    [data-activity-item-id*="multi-harness-hub"],
    [data-activity-item-id="vault"] {
      display: none !important;
    }
    [data-right-sidebar-panel] [class*="@container/ai-vault"] {
      display: none !important;
    }
    /* Retire redundant Left-Sidebar [Search] box — unified into Global Omni-Search (⌘K / ⌥⌘P) */
    [data-sidebar-content-viewport]:has(#mhh-orca-unified-tree:not([hidden])) [data-contextual-tour-target="sidebar-navigation"] {
      display: none !important;
    }
    [data-right-sidebar-panel] {
      position: relative !important;
    }
    /* Preserve @tanstack/react-virtual fixed row heights & fix Orca Tailwind v4 flow-root line-clamp overflow inside ai-vault! */
    [data-right-sidebar-panel] [class*="@container/ai-vault"] > :first-child {
      padding-top: 5px !important;
    }
    [data-right-sidebar-panel] [class*="@container/ai-vault"] > :first-child h1,
    [data-right-sidebar-panel] [class*="@container/ai-vault"] > :first-child h2 {
      line-height: 1.38 !important;
    }
    [data-right-sidebar-panel] .line-clamp-1 {
      display: -webkit-box !important;
      -webkit-box-orient: vertical !important;
      -webkit-line-clamp: 1 !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
      max-height: 21px !important;
    }
    [data-right-sidebar-panel] .line-clamp-2 {
      display: -webkit-box !important;
      -webkit-box-orient: vertical !important;
      -webkit-line-clamp: 2 !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
      max-height: 35px !important;
    }
    [data-right-sidebar-panel] [class*="ai-vault"] .sticky.top-0 {
      background-color: var(--sidebar, #15181e) !important;
      z-index: 12 !important;
    }
    html.light [data-right-sidebar-panel] [class*="ai-vault"] .sticky.top-0,
    html[data-mhh-theme="light"] [data-right-sidebar-panel] [class*="ai-vault"] .sticky.top-0 {
      background-color: #eef3fc !important;
    }
    /* Frameless High-Tech Fused Workflow Topology Strip (12px horizontal grid aligned 1:1 with native Agent Session History) */
    #mhh-orca-fused-workflow {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 7px;
      padding: 7px 12px 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.075);
      background: transparent;
      box-sizing: border-box;
    }
    html[data-mhh-theme="light"] #mhh-orca-fused-workflow,
    html.light #mhh-orca-fused-workflow {
      border-bottom-color: rgba(84, 108, 162, 0.13);
    }
    #mhh-orca-fused-workflow[hidden] {
      display: none !important;
    }
    /* Compact Collapsible Universal Workspace Changes Strip (coexists above native Orca Agent Session History) */
    #mhh-orca-fused-changes {
      flex: 0 0 auto;
      max-height: 40%;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 7px 12px 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.075);
      background: transparent;
      box-sizing: border-box;
      overflow-y: auto;
      overflow-x: hidden;
    }
    html[data-mhh-theme="light"] #mhh-orca-fused-changes,
    html.light #mhh-orca-fused-changes {
      border-bottom-color: rgba(84, 108, 162, 0.13);
    }
    #mhh-orca-fused-changes[hidden] {
      display: none !important;
    }
    .mhh-fc-hdr {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      cursor: pointer;
      user-select: none;
    }
    .mhh-fc-bar-accent {
      width: 2px;
      height: 11px;
      border-radius: 2px;
      background: #88a6f0;
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-fc-bar-accent,
    html.light .mhh-fc-bar-accent {
      background: #4568e6;
    }
    .mhh-fc-title {
      font: 620 11.4px/1.25 var(--mhh-font-sans);
      color: var(--mhh-fg);
      flex-shrink: 0;
    }
    .mhh-fc-branch {
      font: 500 10.2px/1.2 var(--mhh-font-mono);
      color: rgba(146, 174, 226, 0.86);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      flex: 1 1 auto;
    }
    html[data-mhh-theme="light"] .mhh-fc-branch,
    html.light .mhh-fc-branch {
      color: #4364a0;
    }
    .mhh-fc-totals {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      font: 580 10.2px/1.2 var(--mhh-font-mono);
      font-variant-numeric: tabular-nums;
    }
    .mhh-fc-add { color: #88a6f0; }
    .mhh-fc-del { color: #d47888; }
    .mhh-fc-cnt { color: var(--mhh-muted); opacity: 0.82; }
    html[data-mhh-theme="light"] .mhh-fc-add,
    html.light .mhh-fc-add { color: #3d60d4; }
    html[data-mhh-theme="light"] .mhh-fc-del,
    html.light .mhh-fc-del { color: #be5468; }
    .mhh-fc-rule {
      width: 100%;
      height: 1px;
      background: rgba(255, 255, 255, 0.08);
      display: flex;
      overflow: hidden;
      border-radius: 999px;
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-fc-rule,
    html.light .mhh-fc-rule {
      background: rgba(74, 96, 148, 0.14);
    }
    .mhh-fc-rule.is-delta {
      height: 2px;
      gap: 1.5px;
      background: transparent;
    }
    .mhh-fc-rule-add { height: 100%; background: linear-gradient(90deg, #6e8ee0, #94b0f4); }
    .mhh-fc-rule-del { height: 100%; background: #cf7284; }
    html[data-mhh-theme="light"] .mhh-fc-rule-add,
    html.light .mhh-fc-rule-add { background: linear-gradient(90deg, #486be6, #829ef2); }
    html[data-mhh-theme="light"] .mhh-fc-rule-del,
    html.light .mhh-fc-rule-del { background: #c45c70; }
    .mhh-fc-subbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .mhh-fc-wt-strip {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
      font: 500 9.6px/1.2 var(--mhh-font-mono);
      color: var(--mhh-muted);
      opacity: 0.78;
    }
    .mhh-fc-cats {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex-wrap: wrap;
    }
    .mhh-fc-cat-btn {
      height: 18px;
      padding: 0 6px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.2);
      background: transparent;
      color: var(--mhh-muted);
      font: 530 9.6px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: all 100ms ease;
    }
    .mhh-fc-cat-btn:hover {
      color: var(--mhh-fg);
      border-color: rgba(136, 166, 240, 0.42);
    }
    .mhh-fc-cat-btn.is-active {
      color: #cfe0ff;
      background: rgba(136, 166, 240, 0.16);
      border-color: rgba(136, 166, 240, 0.44);
    }
    html[data-mhh-theme="light"] .mhh-fc-cat-btn.is-active,
    html.light .mhh-fc-cat-btn.is-active {
      color: #1d4ed8;
      background: rgba(37, 99, 235, 0.11);
      border-color: rgba(37, 99, 235, 0.34);
    }
    .mhh-fc-list {
      display: flex;
      flex-direction: column;
      gap: 1px;
      overflow-y: auto;
      min-height: 0;
      padding-right: 2px;
    }
    .mhh-fc-row {
      display: flex;
      align-items: center;
      gap: 6px;
      min-height: 25px;
      padding: 2px 5px;
      margin: 0 -5px;
      border-radius: 5.5px;
      transition: background 90ms ease;
    }
    .mhh-fc-row:hover {
      background: rgba(136, 166, 240, 0.1);
    }
    html[data-mhh-theme="light"] .mhh-fc-row:hover,
    html.light .mhh-fc-row:hover {
      background: rgba(37, 99, 235, 0.065);
    }
    .mhh-fc-code {
      width: 12px;
      font: 660 9.8px/1 var(--mhh-font-mono);
      color: #88a6f0;
      flex-shrink: 0;
      text-align: center;
    }
    .mhh-fc-code.is-D { color: #d47888; }
    .mhh-fc-code.is-A, .mhh-fc-code.is-U { color: #7ea4e8; }
    .mhh-fc-code.is-E { color: #67c5a8; }
    html[data-mhh-theme="light"] .mhh-fc-code { color: #3d60d4; }
    html[data-mhh-theme="light"] .mhh-fc-code.is-D { color: #be5468; }
    .mhh-fc-fmt {
      font: 640 8.6px/1 var(--mhh-font-mono);
      padding: 2px 4px;
      border-radius: 3.5px;
      letter-spacing: 0.02em;
      flex-shrink: 0;
      background: rgba(136, 166, 240, 0.14);
      color: #b4cdfa;
    }
    .mhh-fc-fmt.cat-deck { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
    .mhh-fc-fmt.cat-doc { background: rgba(52, 211, 153, 0.14); color: #6ee7b7; }
    .mhh-fc-fmt.cat-media { background: rgba(192, 132, 252, 0.16); color: #d8b4fe; }
    html[data-mhh-theme="light"] .mhh-fc-fmt { background: rgba(69, 104, 230, 0.1); color: #2b49b6; }
    html[data-mhh-theme="light"] .mhh-fc-fmt.cat-deck { background: rgba(217, 119, 6, 0.12); color: #b45309; }
    html[data-mhh-theme="light"] .mhh-fc-fmt.cat-doc { background: rgba(5, 150, 105, 0.11); color: #047857; }
    html[data-mhh-theme="light"] .mhh-fc-fmt.cat-media { background: rgba(126, 34, 206, 0.1); color: #7e22ce; }
    .mhh-fc-main {
      flex: 1 1 auto;
      min-width: 0;
      display: inline-flex;
      align-items: baseline;
      gap: 5px;
      border: 0;
      background: transparent;
      padding: 0;
      text-align: left;
      cursor: pointer;
      color: inherit;
    }
    .mhh-fc-name {
      font: 520 11px/1.25 var(--mhh-font-mono);
      color: var(--mhh-fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex-shrink: 1;
    }
    .mhh-fc-dir {
      font: 450 9.4px/1.2 var(--mhh-font-mono);
      color: var(--mhh-muted);
      opacity: 0.72;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex-shrink: 2;
    }
    .mhh-fc-meter {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      font: 530 9.6px/1 var(--mhh-font-mono);
      font-variant-numeric: tabular-nums;
    }
    .mhh-fc-bar {
      width: 30px;
      height: 2.5px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.16);
      display: inline-flex;
      overflow: hidden;
      gap: 1px;
    }
    .mhh-fc-bar-a { height: 100%; background: #7b9be6; }
    .mhh-fc-bar-d { height: 100%; background: #cf7284; }
    .mhh-fc-row-acts {
      display: none;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .mhh-fc-row:hover .mhh-fc-row-acts { display: inline-flex; }
    .mhh-fc-row:hover .mhh-fc-bar { display: none; }
    .mhh-fc-act {
      height: 18px;
      padding: 0 5px;
      border-radius: 4px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(15, 19, 27, 0.45);
      color: var(--mhh-fg);
      font: 530 9.6px/1 var(--mhh-font-sans);
      cursor: pointer;
    }
    html[data-mhh-theme="light"] .mhh-fc-act,
    html.light .mhh-fc-act {
      background: rgba(255, 255, 255, 0.85);
      border-color: rgba(74, 96, 148, 0.22);
    }
    .mhh-fc-act:hover {
      border-color: rgba(136, 166, 240, 0.56);
    }
    .mhh-fc-more-btn {
      align-self: flex-start;
      border: 0;
      background: transparent;
      padding: 1px 2px;
      font: 520 9.8px/1.2 var(--mhh-font-mono);
      color: var(--mhh-muted);
      cursor: pointer;
    }
    .mhh-fc-more-btn:hover { color: var(--mhh-fg); }
    .mhh-fc-empty {
      font: 460 10.6px/1.35 var(--mhh-font-sans);
      color: var(--mhh-muted);
      opacity: 0.78;
    }
    /* Universal Document / PPT / Copywriting / Image / Code Semantic Diff Viewer */
    .mhh-top-sheet.is-wide-diff {
      width: min(1040px, calc(100vw - 44px));
      max-height: calc(100vh - 44px);
    }
    .mhh-ud-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px;
      padding: 6px 10px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      background: rgba(148, 163, 184, 0.04);
      flex-shrink: 0;
    }
    .mhh-ud-meta {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font: 520 10.6px/1.2 var(--mhh-font-mono);
    }
    .mhh-ud-seg {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 6px;
      background: rgba(148, 163, 184, 0.12);
    }
    .mhh-ud-seg-btn {
      border: 0;
      background: transparent;
      color: var(--mhh-muted);
      font: 540 10.5px/1 var(--mhh-font-sans);
      padding: 4px 8px;
      border-radius: 4.5px;
      cursor: pointer;
    }
    .mhh-ud-seg-btn.is-active {
      background: rgba(136, 166, 240, 0.24);
      color: var(--mhh-fg);
    }
    html[data-mhh-theme="light"] .mhh-ud-seg-btn.is-active,
    html.light .mhh-ud-seg-btn.is-active {
      background: #ffffff;
      color: #1d4ed8;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }
    .mhh-ud-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 10px 12px 14px;
    }
    .mhh-ud-notice {
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid rgba(136, 166, 240, 0.25);
      background: rgba(136, 166, 240, 0.08);
      font-size: 11.4px;
      line-height: 1.45;
      color: var(--mhh-fg);
    }
    .mhh-ud-sec {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 9px;
      overflow: hidden;
      background: rgba(148, 163, 184, 0.03);
    }
    html[data-mhh-theme="light"] .mhh-ud-sec,
    html.light .mhh-ud-sec {
      background: rgba(255, 255, 255, 0.88);
      border-color: rgba(74, 96, 148, 0.15);
    }
    .mhh-ud-sec-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 11px;
      background: rgba(148, 163, 184, 0.075);
      border-bottom: 1px solid rgba(148, 163, 184, 0.13);
      font-size: 11.5px;
      font-weight: 600;
    }
    .mhh-ud-sec-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .mhh-ud-sec-pills {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      font: 580 10px/1 var(--mhh-font-mono);
    }
    .mhh-ud-sec-status {
      padding: 2px 6px;
      border-radius: 999px;
      font-size: 9.8px;
    }
    .mhh-ud-sec-status.is-modified { background: rgba(136, 166, 240, 0.18); color: #9ec0ff; }
    .mhh-ud-sec-status.is-added { background: rgba(52, 211, 153, 0.18); color: #6ee7b7; }
    .mhh-ud-sec-status.is-deleted { background: rgba(244, 114, 136, 0.18); color: #fda4af; }
    .mhh-ud-sec-status.is-unchanged { background: rgba(148, 163, 184, 0.14); color: var(--mhh-muted); }
    html[data-mhh-theme="light"] .mhh-ud-sec-status.is-modified,
    html.light .mhh-ud-sec-status.is-modified { color: #1d4ed8; }
    html[data-mhh-theme="light"] .mhh-ud-sec-status.is-added,
    html.light .mhh-ud-sec-status.is-added { color: #047857; }
    html[data-mhh-theme="light"] .mhh-ud-sec-status.is-deleted,
    html.light .mhh-ud-sec-status.is-deleted { color: #be123c; }
    .mhh-ud-sec-body {
      display: flex;
      flex-direction: column;
    }
    .mhh-ud-row {
      display: grid;
      grid-template-columns: 20px minmax(0, 1fr);
      gap: 8px;
      padding: 4px 11px;
      font-size: 12.2px;
      line-height: 1.62;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      border-bottom: 1px solid rgba(148, 163, 184, 0.06);
    }
    .mhh-ud-row.is-code {
      font-family: var(--mhh-font-mono);
      font-size: 11.2px;
      line-height: 1.5;
      padding: 2px 10px;
    }
    .mhh-ud-row.is-add { background: rgba(46, 160, 112, 0.11); }
    .mhh-ud-row.is-del { background: rgba(235, 92, 115, 0.11); }
    .mhh-ud-row.is-mod { background: rgba(136, 166, 240, 0.075); }
    html[data-mhh-theme="light"] .mhh-ud-row.is-add,
    html.light .mhh-ud-row.is-add { background: rgba(16, 185, 129, 0.09); }
    html[data-mhh-theme="light"] .mhh-ud-row.is-del,
    html.light .mhh-ud-row.is-del { background: rgba(225, 29, 72, 0.075); }
    html[data-mhh-theme="light"] .mhh-ud-row.is-mod,
    html.light .mhh-ud-row.is-mod { background: rgba(59, 130, 246, 0.06); }
    .mhh-ud-sign {
      font: 700 11px/1.62 var(--mhh-font-mono);
      opacity: 0.72;
      user-select: none;
      text-align: center;
    }
    .mhh-ud-row.is-add .mhh-ud-sign { color: #34d399; }
    .mhh-ud-row.is-del .mhh-ud-sign { color: #f87171; }
    .mhh-ud-row.is-mod .mhh-ud-sign { color: #88a6f0; }
    del.mhh-ud-del {
      background: rgba(244, 63, 94, 0.24);
      color: #fda4af;
      text-decoration: line-through;
      text-decoration-thickness: 1.3px;
      border-radius: 3px;
      padding: 0 2px;
    }
    ins.mhh-ud-ins {
      background: rgba(16, 185, 129, 0.24);
      color: #86efac;
      text-decoration: none;
      border-radius: 3px;
      padding: 0 2px;
      font-weight: 560;
    }
    html[data-mhh-theme="light"] del.mhh-ud-del,
    html.light del.mhh-ud-del {
      background: rgba(225, 29, 72, 0.14);
      color: #9f1239;
    }
    html[data-mhh-theme="light"] ins.mhh-ud-ins,
    html.light ins.mhh-ud-ins {
      background: rgba(5, 150, 105, 0.15);
      color: #065f46;
    }
    .mhh-ud-sbs-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      border-bottom: 1px solid rgba(148, 163, 184, 0.09);
      font-size: 12px;
      line-height: 1.56;
    }
    .mhh-ud-sbs-cell {
      padding: 5px 10px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .mhh-ud-sbs-cell + .mhh-ud-sbs-cell {
      border-left: 1px solid rgba(148, 163, 184, 0.14);
    }
    .mhh-ud-sbs-cell.is-del { background: rgba(235, 92, 115, 0.09); }
    .mhh-ud-sbs-cell.is-add { background: rgba(46, 160, 112, 0.09); }
    .mhh-ud-ctx-btn {
      border: 0;
      background: rgba(148, 163, 184, 0.06);
      color: var(--mhh-muted);
      font: 500 10.6px/1.4 var(--mhh-font-mono);
      padding: 4px 11px;
      text-align: left;
      cursor: pointer;
    }
    .mhh-ud-ctx-btn:hover {
      background: rgba(136, 166, 240, 0.12);
      color: var(--mhh-fg);
    }
    .mhh-ud-img-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
    }
    .mhh-ud-img-card {
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 9px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: rgba(148, 163, 184, 0.04);
    }
    .mhh-ud-img-card img {
      max-width: 100%;
      max-height: 360px;
      object-fit: contain;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.16);
    }
    .mhh-fwf-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .mhh-fwf-goal-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
      cursor: pointer;
    }
    .mhh-fwf-chev {
      font-size: 9.5px;
      color: var(--mhh-muted);
      opacity: 0.72;
      flex-shrink: 0;
    }
    .mhh-fwf-goal {
      font: 570 11.6px/1.3 var(--mhh-font-sans);
      color: var(--mhh-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .mhh-fwf-goal.is-empty {
      color: var(--mhh-muted);
      font-weight: 470;
    }
    .mhh-fwf-actions {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .mhh-fwf-prog {
      font: 620 10.2px/1 var(--mhh-font-mono);
      color: var(--mhh-muted);
      padding: 2px 5.5px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.1);
    }
    .mhh-fwf-ghost-btn {
      display: inline-flex;
      align-items: center;
      gap: 3.5px;
      height: 20px;
      padding: 0 6.5px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 6px;
      background: transparent;
      color: var(--mhh-muted);
      font: 560 10.4px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      transition: color 110ms ease, border-color 110ms ease, background 110ms ease;
    }
    .mhh-fwf-ghost-btn:hover {
      color: var(--mhh-fg);
      border-color: rgba(136, 166, 240, 0.42);
      background: rgba(136, 166, 240, 0.1);
    }
    .mhh-fwf-track {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .mhh-fwf-mini-chain {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .mhh-fwf-arrow {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--mhh-muted);
      opacity: 0.42;
      font-size: 10px;
      flex-shrink: 0;
      user-select: none;
    }
    .mhh-fwf-node {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      min-height: 26px;
      padding: 2.5px 7px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.058);
      border-left: 2px solid rgba(96, 165, 250, 0.72);
      background: rgba(255, 255, 255, 0.02);
      transition: background 120ms ease, border-color 120ms ease;
    }
    .mhh-fwf-node.is-mini-pill {
      min-height: 19px;
      height: 19px;
      padding: 0 5px;
      gap: 3px;
      border-radius: 999px;
      border-left-width: 1px;
      cursor: pointer;
    }
    .mhh-fwf-node.is-mini-pill .mhh-oem-svg {
      width: 10px;
      height: 10px;
    }
    .mhh-fwf-node[data-assignee="codex"] {
      border-left-color: rgba(52, 211, 153, 0.78);
    }
    .mhh-fwf-node[data-assignee="claude"] {
      border-left-color: rgba(217, 119, 87, 0.82);
    }
    html[data-mhh-theme="light"] .mhh-fwf-node,
    html.light .mhh-fwf-node {
      background: rgba(255, 255, 255, 0.66);
      border-color: rgba(84, 108, 162, 0.13);
    }
    .mhh-fwf-node:hover {
      background: rgba(255, 255, 255, 0.044);
      border-color: rgba(148, 178, 246, 0.24);
    }
    html[data-mhh-theme="light"] .mhh-fwf-node:hover,
    html.light .mhh-fwf-node:hover {
      background: rgba(255, 255, 255, 0.94);
    }
    .mhh-fwf-vendor-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 2.5px;
      height: 19px;
      padding: 0 4.5px;
      border: 0;
      border-radius: 5px;
      background: rgba(148, 163, 184, 0.09);
      color: var(--mhh-fg);
      font: 600 9.6px/1 var(--mhh-font-sans);
      cursor: pointer;
      flex-shrink: 0;
    }
    .mhh-fwf-vendor-btn:hover {
      background: rgba(136, 166, 240, 0.22);
    }
    .mhh-fwf-vendor-btn .mhh-oem-svg {
      width: 11px;
      height: 11px;
    }
    .mhh-fwf-node-acts {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
      margin-left: auto;
    }
    .mhh-fwf-mini-act {
      border: 0;
      background: transparent;
      color: var(--mhh-muted);
      font-size: 10.2px;
      padding: 1.5px 4px;
      border-radius: 4px;
      cursor: pointer;
      opacity: 0.58;
      transition: opacity 110ms ease, color 110ms ease, background 110ms ease;
    }
    .mhh-fwf-node:hover .mhh-fwf-mini-act {
      opacity: 0.96;
    }
    .mhh-fwf-mini-act:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-fwf-status-dot {
      font: 660 9.8px/1 var(--mhh-font-sans);
      color: #34d399;
      flex-shrink: 0;
      width: 11px;
      text-align: center;
    }
    .mhh-fwf-status-dot.is-pending {
      color: var(--mhh-muted);
      opacity: 0.72;
    }
    .mhh-fwf-status-dot.is-running {
      color: #60a5fa;
    }
    .mhh-fwf-node-title {
      flex: 1 1 auto;
      min-width: 0;
      font: 540 11.2px/1.28 var(--mhh-font-sans);
      color: var(--mhh-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-fwf-inline-form {
      display: flex;
      align-items: center;
      gap: 5px;
      padding-top: 2px;
    }
    .mhh-fwf-inline-input {
      flex: 1 1 auto;
      min-width: 0;
      height: 23px;
      padding: 0 7px;
      border-radius: 6px;
      border: 1px solid var(--mhh-border);
      background: rgba(15, 19, 27, 0.55);
      color: var(--mhh-fg);
      font: 500 11px/1 var(--mhh-font-sans);
      outline: none;
    }
    html[data-mhh-theme="light"] .mhh-fwf-inline-input,
    html.light .mhh-fwf-inline-input {
      background: #ffffff;
    }
    .mhh-fwf-chips {
      display: flex;
      align-items: center;
      gap: 5px;
      overflow-x: auto;
    }
    .mhh-fwf-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 20px;
      padding: 0 7px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(148, 163, 184, 0.055);
      color: var(--mhh-muted);
      font: 520 10.2px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: color 110ms ease, border-color 110ms ease, background 110ms ease;
    }
    .mhh-fwf-chip:hover {
      color: var(--mhh-fg);
      border-color: rgba(136, 166, 240, 0.38);
      background: rgba(136, 166, 240, 0.12);
    }
    /* ---- Seam-Originating, Exact-Right-Sidebar-Width Smoothly Unfurling Briefing Drawer (60/120fps GPU Clip+Glide) ---- */
    html[data-mhh-briefing-open="1"] [data-right-sidebar-panel-column] > div:first-child > span:first-child {
      opacity: 0 !important;
      transition: opacity 160ms ease;
    }
    #mhh-orca-briefing-edge-cue {
      position: fixed;
      left: calc(100vw - 44px);
      top: 50%;
      transform: translate(-50%, -50%);
      width: 2px;
      height: 54px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.28);
      z-index: 9985;
      pointer-events: none;
      opacity: 0.76;
      transition: opacity 200ms ease, height 230ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms ease;
    }
    #mhh-orca-briefing-edge-cue.is-armed {
      width: 2.5px;
      height: 88px;
      opacity: 1;
      background: rgba(136, 166, 240, 0.78);
    }
    #mhh-orca-briefing-edge-cue.is-hidden {
      opacity: 0 !important;
    }
    html[data-mhh-theme="light"] #mhh-orca-briefing-edge-cue,
    html.light #mhh-orca-briefing-edge-cue {
      background: rgba(100, 116, 139, 0.28);
    }
    html[data-mhh-theme="light"] #mhh-orca-briefing-edge-cue.is-armed,
    html.light #mhh-orca-briefing-edge-cue.is-armed {
      background: rgba(37, 99, 235, 0.64);
    }
    #mhh-orca-vault-deck {
      position: fixed;
      top: 36px;
      left: calc(100vw - 480px);
      width: 440px;
      height: calc(100vh - 60px);
      z-index: 9986;
      display: flex !important;
      flex-direction: column;
      overflow: hidden;
      border-radius: 0;
      border-left: 1px solid var(--mhh-border, rgba(255, 255, 255, 0.1));
      border-right: 1px solid var(--mhh-border, rgba(255, 255, 255, 0.08));
      border-top: 1px solid var(--mhh-border, rgba(255, 255, 255, 0.08));
      background: var(--mhh-surface-bg, var(--sidebar, var(--background, #14171d)));
      box-shadow: 16px 0 42px rgba(0, 0, 0, 0.34);
      clip-path: inset(0 100% 0 0);
      transform: translate3d(0, 0, 0);
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      will-change: clip-path, opacity;
      transition:
        clip-path 320ms cubic-bezier(0.22, 1, 0.36, 1),
        opacity 180ms ease,
        visibility 0s linear 320ms;
    }
    #mhh-orca-vault-deck[data-expand-dir="left"] {
      box-shadow: -16px 0 42px rgba(0, 0, 0, 0.36);
      clip-path: inset(0 0 0 100%);
    }
    #mhh-orca-vault-deck.is-open,
    #mhh-orca-vault-deck[data-expand-dir="left"].is-open {
      clip-path: inset(0 0% 0 0%);
      transform: translate3d(0, 0, 0);
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
      transition:
        clip-path 320ms cubic-bezier(0.22, 1, 0.36, 1),
        opacity 165ms ease,
        visibility 0s linear 0s;
    }
    html[data-mhh-theme="light"] #mhh-orca-vault-deck,
    html.light #mhh-orca-vault-deck {
      background: var(--mhh-surface-bg, var(--sidebar, var(--background, #f6f8fd)));
      border-color: var(--mhh-border, rgba(15, 23, 42, 0.11));
      box-shadow: 12px 0 36px rgba(15, 23, 42, 0.12);
    }
    html[data-mhh-theme="light"] #mhh-orca-vault-deck[data-expand-dir="left"],
    html.light #mhh-orca-vault-deck[data-expand-dir="left"] {
      box-shadow: -12px 0 36px rgba(15, 23, 42, 0.12);
    }
    #mhh-orca-vault-frame {
      display: block !important;
      width: 100%;
      height: 100%;
      flex: 1 1 auto;
      border: 0;
      background: transparent;
    }
    #mhh-orca-right-terminal-dock {
      pointer-events: auto;
    }

    /* ---- 4. Right-Explorer Collapsible Session Files Drawer (Routes Session Files from Left/Header into Unified Right Explorer) ---- */
    #mhh-orca-explorer-session-drawer {
      display: flex;
      flex-direction: column;
      max-height: 46%;
      border-bottom: 1px solid var(--mhh-border);
      background: rgba(128, 146, 180, 0.055);
      flex-shrink: 0;
      overflow: hidden;
    }
    html[data-mhh-theme="light"] #mhh-orca-explorer-session-drawer,
    html.light #mhh-orca-explorer-session-drawer {
      background: rgba(255, 255, 255, 0.72);
    }
    #mhh-orca-explorer-session-drawer[hidden] {
      display: none !important;
    }
    .mhh-esd-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 6px 9px;
      border-bottom: 1px solid var(--mhh-border);
      font: 620 11.1px/1.25 var(--mhh-font-sans);
      color: var(--mhh-fg);
    }
    .mhh-esd-title {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-esd-acts {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .mhh-esd-tree {
      overflow-y: auto;
      padding: 4px 6px 7px;
      display: flex;
      flex-direction: column;
      gap: 1.5px;
    }
    .mhh-esd-folder {
      display: flex;
      align-items: center;
      gap: 5px;
      width: 100%;
      height: 24px;
      padding: 0 6px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--mhh-fg);
      font: 600 11.2px/1 var(--mhh-font-sans);
      text-align: left;
      cursor: pointer;
    }
    .mhh-esd-folder:hover {
      background: var(--mhh-hover);
    }
    .mhh-esd-folder-cnt {
      margin-left: auto;
      font-size: 10px;
      font-weight: 500;
      color: var(--mhh-muted);
    }
    .mhh-esd-files {
      display: flex;
      flex-direction: column;
      gap: 1px;
      padding-left: 13px;
      margin-left: 8px;
      border-left: 1px solid var(--mhh-border);
    }
    .mhh-esd-files[hidden] {
      display: none !important;
    }

    /* VS Code-Inspired Integrated Bottom Terminal Panel docked at the bottom of Center Workspace Stage */
    [data-workspace-shell-content] > [data-app-page-column] {
      margin-bottom: var(--mhh-ctd-height, 0px) !important;
    }
    #mhh-orca-right-terminal-dock {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 47;
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
      border-top: 1px solid var(--mhh-border);
      background: var(--mhh-card-bg);
      color: var(--mhh-fg);
      font-family: var(--mhh-font-terminal);
      -webkit-font-smoothing: var(--mhh-code-smoothing, antialiased);
      font-variant-ligatures: var(--mhh-code-ligatures, normal);
      pointer-events: auto;
      transition: height 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .mhh-rtd-resizer {
      height: 4px;
      cursor: ns-resize;
      background: transparent;
      flex-shrink: 0;
      transition: background 110ms ease;
    }
    .mhh-rtd-resizer:hover {
      background: rgba(59, 130, 246, 0.65);
    }
    #mhh-orca-right-terminal-dock.is-collapsed {
      display: none !important;
      height: 0 !important;
      border-top: 0 !important;
    }
    #mhh-orca-right-terminal-dock.is-collapsed .mhh-rtd-resizer,
    #mhh-orca-right-terminal-dock.is-collapsed .mhh-rtd-body {
      display: none !important;
    }
    .mhh-rtd-hdr {
      height: 29px;
      padding: 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font: 600 11px/1 var(--mhh-font-sans);
      color: var(--mhh-muted);
      user-select: none;
      flex-shrink: 0;
    }
    .mhh-rtd-tab-active {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 28px;
      padding: 0 2px;
      color: var(--mhh-fg);
      font-size: 11px;
      font-weight: 650;
      letter-spacing: 0.03em;
      border-bottom: 1.5px solid #60a5fa;
    }
    .mhh-rtd-shell-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 18px;
      padding: 0 6.5px;
      border-radius: 4.5px;
      background: rgba(148, 163, 184, 0.1);
      color: var(--mhh-muted);
      font: 520 10px/1 var(--mhh-font-mono);
    }
    .mhh-rtd-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-rtd-cwd {
      font-family: var(--mhh-font-mono);
      font-size: 10px;
      font-weight: 500;
      opacity: 0.75;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-rtd-acts {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .mhh-rtd-btn {
      height: 19px;
      padding: 0 6px;
      border-radius: 4.5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      font: 560 10px/1 var(--mhh-font-sans);
      cursor: pointer;
    }
    .mhh-rtd-btn:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
    }
    .mhh-rtd-body {
      flex: 1 1 0%;
      min-height: 0;
      display: flex;
      flex-direction: column;
      border-top: 1px solid var(--mhh-border);
    }
    .mhh-rtd-out {
      flex: 1 1 0%;
      overflow-y: auto;
      padding: 7px 10px;
      margin: 0;
      font-family: var(--mhh-font-terminal);
      font-size: var(--mhh-terminal-font-size, 11.2px);
      font-weight: var(--mhh-terminal-font-weight, 500);
      line-height: 1.44;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--mhh-fg);
    }
    .mhh-rtd-form {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px 6px;
      border-top: 1px solid rgba(128, 146, 180, 0.14);
      flex-shrink: 0;
    }
    .mhh-rtd-prompt {
      color: #60a5fa;
      font-size: var(--mhh-terminal-font-size, 11.2px);
      font-weight: 700;
      flex-shrink: 0;
    }
    .mhh-rtd-input {
      flex: 1 1 auto;
      min-width: 0;
      border: 0;
      outline: none;
      background: transparent;
      color: var(--mhh-fg);
      font-family: var(--mhh-font-terminal);
      font-size: var(--mhh-terminal-font-size, 11.2px);
      font-weight: var(--mhh-terminal-font-weight, 500);
      line-height: 1.3;
    }

    /* Auto-hiding macOS overlay scrollbars across the entire Orca workbench: zero gutter track, completely hidden at rest, subtle 5px glass thumb only while scrolling */
    *::-webkit-scrollbar {
      width: 5px;
      height: 5px;
      background: transparent !important;
    }
    *::-webkit-scrollbar-track,
    *::-webkit-scrollbar-corner {
      background: transparent !important;
      border: 0 !important;
    }
    *::-webkit-scrollbar-thumb {
      background: transparent !important;
      border-radius: 999px;
    }
    html[data-mhh-scrolling="1"] ::-webkit-scrollbar-thumb,
    [data-mhh-scrolling="1"]::-webkit-scrollbar-thumb,
    *::-webkit-scrollbar-thumb:active {
      background: rgba(148, 168, 206, 0.34) !important;
    }
    html.light [data-mhh-scrolling="1"]::-webkit-scrollbar-thumb,
    html.light[data-mhh-scrolling="1"] ::-webkit-scrollbar-thumb,
    html.light *::-webkit-scrollbar-thumb:active {
      background: rgba(76, 98, 148, 0.28) !important;
    }

    /* Symbiotic Liquid Glass & Native Orca Styling */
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
      image-rendering: pixelated;
      pointer-events: none;
    }
    [data-sidebar-projects-list] {
      position: relative !important;
    }
    /* Hover-reveal the Projects / Workspaces section header + (New workspace) button to match sibling action buttons */
    [data-sidebar-section-header="projects"] button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="projects"] button[aria-label="New workspace"],
    [data-sidebar-section-header="workspaces"] button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="workspaces"] button[aria-label="New workspace"] {
      opacity: 0;
      transition: opacity 200ms ease-out, color 150ms ease-out, background-color 150ms ease-out;
    }
    [data-sidebar-section-header="projects"]:hover button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="projects"]:focus-within button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="projects"]:has([data-sidebar-actions-open]) button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="projects"] button[data-contextual-tour-target="workspace-create-control"][data-state="open"],
    [data-sidebar-section-header="projects"] button[data-contextual-tour-target="workspace-create-control"][aria-expanded="true"],
    [data-sidebar-section-header="projects"]:hover button[aria-label="New workspace"],
    [data-sidebar-section-header="projects"]:focus-within button[aria-label="New workspace"],
    [data-sidebar-section-header="projects"]:has([data-sidebar-actions-open]) button[aria-label="New workspace"],
    [data-sidebar-section-header="projects"] button[aria-label="New workspace"][data-state="open"],
    [data-sidebar-section-header="projects"] button[aria-label="New workspace"][aria-expanded="true"],
    [data-sidebar-section-header="workspaces"]:hover button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="workspaces"]:focus-within button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="workspaces"]:has([data-sidebar-actions-open]) button[data-contextual-tour-target="workspace-create-control"],
    [data-sidebar-section-header="workspaces"] button[data-contextual-tour-target="workspace-create-control"][data-state="open"],
    [data-sidebar-section-header="workspaces"] button[data-contextual-tour-target="workspace-create-control"][aria-expanded="true"],
    [data-sidebar-section-header="workspaces"]:hover button[aria-label="New workspace"],
    [data-sidebar-section-header="workspaces"]:focus-within button[aria-label="New workspace"],
    [data-sidebar-section-header="workspaces"]:has([data-sidebar-actions-open]) button[aria-label="New workspace"],
    [data-sidebar-section-header="workspaces"] button[aria-label="New workspace"][data-state="open"],
    [data-sidebar-section-header="workspaces"] button[aria-label="New workspace"][aria-expanded="true"] {
      opacity: 1;
      transition-duration: 300ms;
    }
    html:not([data-mhh-sidebar-passthrough="1"]) [data-sidebar-projects-list],
    [data-sidebar-projects-list]:has(> #mhh-orca-unified-tree:not([data-native-passthrough="1"])) {
      overflow: hidden !important;
    }
    html:not([data-mhh-sidebar-passthrough="1"]) [data-sidebar-projects-list] > :not(#mhh-orca-unified-tree),
    [data-sidebar-projects-list]:has(> #mhh-orca-unified-tree:not([data-native-passthrough="1"])) > :not(#mhh-orca-unified-tree) {
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
    #mhh-orca-unified-tree {
      position: absolute;
      inset: 0;
      z-index: 32;
      display: flex;
      flex-direction: column;
      gap: 3px;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 4px 8px 16px 8px;
      background: transparent !important;
      color: var(--mhh-fg);
      font-family: var(--mhh-font-sans);
      user-select: none;
    }
    #mhh-orca-unified-tree[data-native-passthrough="1"] {
      display: none !important;
    }
    .mhh-ut-filterbar {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 1px 2px 6px 2px;
      border-bottom: 1px solid var(--mhh-border);
      margin-bottom: 2px;
      flex-shrink: 0;
    }
    .mhh-nc-chip {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 22px;
      padding: 0 6.5px;
      border-radius: 5px;
      border: 0;
      background: transparent;
      box-shadow: none;
      color: var(--mhh-muted);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    .mhh-nc-chip:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-nc-chip.is-active {
      color: var(--mhh-fg);
      font-weight: 600;
      background: var(--mhh-hover);
      box-shadow: none;
    }
    .mhh-nc-chip.is-zero:not(.is-active) {
      opacity: 0.46;
    }
    .mhh-nc-chip[data-filter-harness="codex"].is-active {
      background: rgba(16, 163, 127, 0.13);
    }
    .mhh-nc-chip[data-filter-harness="claude"].is-active {
      background: rgba(217, 119, 87, 0.14);
    }
    .mhh-oem-svg {
      width: 13px;
      height: 13px;
      flex-shrink: 0;
      display: block;
    }
    .mhh-nc-chip .mhh-oem-svg {
      width: 11.5px;
      height: 11.5px;
      display: block;
    }

    .mhh-ut-item {
      position: relative;
      isolation: isolate;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
      border-radius: 7.5px;
      border: 1px solid transparent;
      cursor: pointer;
      overflow: hidden;
      transition: background 110ms ease, border-color 110ms ease, box-shadow 140ms ease;
    }
    .mhh-ut-item:hover {
      background: var(--mhh-hover);
    }
    .mhh-ut-item > :not(.mhh-native-prism-fx) {
      position: relative;
      z-index: 3;
    }
    .mhh-ut-item.is-prism-active {
      background: transparent !important;
      border-color: transparent !important;
    }
    .mhh-ut-item.is-prism-active::before {
      content: "";
      position: absolute;
      inset: 0;
      padding: 1px;
      border-radius: inherit;
      pointer-events: none;
      z-index: 2;
      background: linear-gradient(
        270deg,
        rgba(29, 78, 216, 0.94) 0%,
        rgba(96, 165, 250, 0.72) 52%,
        rgba(240, 249, 255, 0.48) 100%
      );
      background-size: 180% 100%;
      -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
      animation: mhhUltraOrbit 4.2s linear infinite;
    }
    .mhh-ut-item.is-prism-active[data-harness="codex"]::before {
      background: linear-gradient(
        270deg,
        rgba(4, 120, 87, 0.94) 0%,
        rgba(52, 211, 153, 0.72) 52%,
        rgba(236, 253, 245, 0.48) 100%
      );
      background-size: 180% 100%;
    }
    .mhh-ut-item.is-prism-active[data-harness="claude"]::before {
      background: linear-gradient(
        270deg,
        rgba(109, 40, 217, 0.94) 0%,
        rgba(167, 139, 250, 0.72) 52%,
        rgba(245, 243, 255, 0.48) 100%
      );
      background-size: 180% 100%;
    }
    .mhh-ut-proj-row.is-collab.is-prism-active::before {
      background: linear-gradient(
        270deg,
        rgba(59, 130, 246, 0.94) 0%,
        rgba(16, 185, 129, 0.76) 50%,
        rgba(255, 255, 255, 0.55) 100%
      );
      background-size: 180% 100%;
    }
    @keyframes mhhUltraOrbit {
      0%, 100% { background-position: 100% 0%; }
      50% { background-position: 25% 0%; }
    }

    html.dark .mhh-ut-item.is-prism-active .mhh-ut-primary {
      color: #ffffff !important;
      font-weight: 600 !important;
      text-shadow: 0 1px 2px rgba(4, 8, 18, 0.72);
    }
    html.dark .mhh-ut-item.is-prism-active .mhh-ut-secondary {
      color: #dce6f8 !important;
      text-shadow: 0 1px 2px rgba(4, 8, 18, 0.75);
    }
    html.light .mhh-ut-item.is-prism-active .mhh-ut-primary {
      color: #0b1324 !important;
      font-weight: 600 !important;
      text-shadow: 0 0 6px rgba(255, 255, 255, 0.9), 0 1px 1px rgba(255, 255, 255, 0.94);
    }
    html.light .mhh-ut-item.is-prism-active .mhh-ut-secondary {
      color: #162235 !important;
      text-shadow: 0 0 5px rgba(255, 255, 255, 0.88), 0 1px 1px rgba(255, 255, 255, 0.92);
    }
    html.light .mhh-ut-item.is-prism-active .mhh-breath-dot {
      --mhh-dot-bg: #ffffff;
      --mhh-dot-glow-strong: 0 0 0 1.35px rgba(15, 23, 42, 0.34), 0 0 8px 1.8px rgba(255, 255, 255, 0.98);
      --mhh-dot-glow-soft: 0 0 0 1px rgba(15, 23, 42, 0.2), 0 0 3px 0.8px rgba(255, 255, 255, 0.72);
    }
    html.light .mhh-sws-agent .mhh-breath-dot {
      --mhh-dot-bg: #0f172a;
      --mhh-dot-glow-strong: 0 0 0 1.4px rgba(255, 255, 255, 0.95), 0 0 6px 1px rgba(37, 99, 235, 0.38);
    }

    /* Dynamic Shattered Liquid-Crystal Stream Memory Icon (16 fine razor crystal slivers & micro-flakes flowing in a Cherenkov vortex) */
    .mhh-memory-prism-3d {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
      overflow: visible;
      transform-style: preserve-3d;
      filter: drop-shadow(0 0 1.25px rgba(56, 189, 248, 0.62)) drop-shadow(0 0 2.6px rgba(99, 102, 241, 0.28));
    }
    html.light .mhh-memory-prism-3d,
    html[data-mhh-theme="light"] .mhh-memory-prism-3d {
      filter: drop-shadow(0 0 1.1px rgba(2, 132, 199, 0.48)) drop-shadow(0 0 2.2px rgba(79, 70, 229, 0.26));
    }
    .mhh-tess-flow-line {
      stroke-dasharray: 5.5 9.5;
      opacity: 0.64;
      animation: mhhTessFlowStream 2.1s linear infinite;
    }
    .mhh-tess-flow-line-alt {
      stroke-dasharray: 4 10;
      opacity: 0.46;
      animation: mhhTessFlowStreamAlt 2.8s linear infinite;
    }
    .mhh-tess-vortex {
      transform-box: view-box;
      transform-origin: 12px 12px;
      animation: mhhTessVortexSpin 7.2s linear infinite;
    }
    .mhh-tess-plume {
      transform-box: view-box;
      transform-origin: 12px 12px;
      animation: mhhTessPlumeGlide 3.1s linear infinite;
    }
    .mhh-tess-splinters {
      transform-box: view-box;
      transform-origin: 12px 12px;
      animation: mhhTessDustCounterGlide 3.8s linear infinite;
    }
    .mhh-tess-s1,
    .mhh-tess-s3 {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhTessBladeWaveA 2.4s ease-in-out infinite;
    }
    .mhh-tess-s3 { animation-delay: -1.15s; }
    .mhh-tess-s2,
    .mhh-tess-s4 {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhTessBladeWaveB 2.85s ease-in-out -0.7s infinite;
    }
    .mhh-tess-s4 { animation-delay: -1.9s; }
    .mhh-tess-s5 {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhTessSparkGlint 1.85s ease-in-out -0.3s infinite;
    }
    .mhh-tess-s6,
    .mhh-tess-s7,
    .mhh-tess-s8,
    .mhh-tess-s9,
    .mhh-tess-s10 {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhTessFacetRipple 2.5s ease-in-out infinite;
    }
    .mhh-tess-s7 { animation-delay: -0.5s; }
    .mhh-tess-s8 { animation-delay: -1.05s; }
    .mhh-tess-s9 { animation-delay: -1.6s; }
    .mhh-tess-s10 { animation-delay: -2.1s; }
    .mhh-tess-m1,
    .mhh-tess-m2,
    .mhh-tess-m3,
    .mhh-tess-m4,
    .mhh-tess-m5,
    .mhh-tess-m6 {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhTessSparkGlint 2.2s ease-in-out infinite;
    }
    .mhh-tess-m2 { animation-delay: -0.38s; }
    .mhh-tess-m3 { animation-delay: -0.76s; }
    .mhh-tess-m4 { animation-delay: -1.14s; }
    .mhh-tess-m5 { animation-delay: -1.52s; }
    .mhh-tess-m6 { animation-delay: -1.9s; }
    .mhh-ti-quiet-btn[data-open-session-memory] {
      color: var(--mhh-muted);
      overflow: visible;
    }
    .mhh-ti-quiet-btn[data-open-session-memory] svg.mhh-memory-prism-3d {
      width: 15px;
      height: 15px;
      opacity: 0.98;
    }
    .mhh-ti-quiet-btn[data-open-session-memory]:hover .mhh-memory-prism-3d {
      filter: drop-shadow(0 0 2.2px rgba(56, 189, 248, 0.92)) drop-shadow(0 0 5px rgba(129, 140, 248, 0.52));
    }
    .mhh-ti-quiet-btn[data-open-session-memory]:hover .mhh-tess-vortex {
      animation-duration: 4.4s;
    }
    @keyframes mhhTessFlowStream {
      from { stroke-dashoffset: 30; }
      to { stroke-dashoffset: 0; }
    }
    @keyframes mhhTessFlowStreamAlt {
      from { stroke-dashoffset: 0; }
      to { stroke-dashoffset: -28; }
    }
    @keyframes mhhTessVortexSpin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes mhhTessPlumeGlide {
      0% { transform: translate(0px, 0px) rotate(0deg); }
      25% { transform: translate(1.25px, -1.05px) rotate(7deg); }
      50% { transform: translate(0.35px, -1.85px) rotate(13deg); }
      75% { transform: translate(-1.05px, -0.75px) rotate(5deg); }
      100% { transform: translate(0px, 0px) rotate(0deg); }
    }
    @keyframes mhhTessDustCounterGlide {
      0% { transform: translate(0px, 0px) rotate(0deg); }
      25% { transform: translate(-1.2px, 1px) rotate(-9deg); }
      50% { transform: translate(-0.25px, 1.8px) rotate(-16deg); }
      75% { transform: translate(1.1px, 0.7px) rotate(-6deg); }
      100% { transform: translate(0px, 0px) rotate(0deg); }
    }
    @keyframes mhhTessBladeWaveA {
      0%, 100% { transform: translate(0px, 0px) rotate(0deg) scale(0.94); opacity: 0.84; }
      50% { transform: translate(-1.05px, -0.85px) rotate(-18deg) scale(1.08); opacity: 1; }
    }
    @keyframes mhhTessBladeWaveB {
      0%, 100% { transform: translate(0px, 0px) rotate(0deg) scale(1.06); opacity: 1; }
      50% { transform: translate(1.05px, 0.85px) rotate(20deg) scale(0.92); opacity: 0.82; }
    }
    @keyframes mhhTessFacetRipple {
      0%, 100% { transform: translate(0px, 0px) rotate(0deg) scale(0.94); opacity: 0.76; }
      50% { transform: translate(0.65px, -0.7px) rotate(-12deg) scale(1.1); opacity: 1; }
    }
    @keyframes mhhTessSparkGlint {
      0%, 100% { transform: scale(0.76); opacity: 0.36; }
      50% { transform: scale(1.26); opacity: 1; }
    }

    /* Zone 3 Right-Sidebar Memory Prism & Stem-Cell Vitality Radar (#mhh-orca-fused-vitality) */
    #mhh-orca-fused-vitality {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 10px 12px 14px;
      box-sizing: border-box;
    }
    #mhh-orca-fused-vitality[hidden] {
      display: none !important;
    }
    .mhh-fv-card {
      display: flex;
      flex-direction: column;
      gap: 7px;
      padding: 10px 11px;
      border-radius: 11px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.042) 0%, rgba(255, 255, 255, 0.015) 100%);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    html.light .mhh-fv-card,
    html[data-mhh-theme="light"] .mhh-fv-card {
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.88) 0%, rgba(244, 248, 255, 0.72) 100%);
      border-color: rgba(84, 108, 162, 0.16);
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.96);
    }
    .mhh-fv-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .mhh-fv-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font: 620 11.4px/1.3 var(--mhh-font-sans);
      color: var(--mhh-fg);
    }
    .mhh-fv-score {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      font: 660 10.4px/1.2 var(--mhh-font-mono);
      color: #34d399;
      background: rgba(16, 185, 129, 0.13);
      border: 1px solid rgba(16, 185, 129, 0.28);
    }
    html.light .mhh-fv-score {
      color: #047857;
      background: rgba(16, 185, 129, 0.11);
    }
    .mhh-fv-meta {
      font: 450 11px/1.45 var(--mhh-font-sans);
      color: var(--mhh-muted);
    }
    .mhh-fv-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .mhh-fv-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6.5px;
      border-radius: 6px;
      font: 540 10.2px/1.25 var(--mhh-font-mono);
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.11);
      border: 1px solid rgba(148, 163, 184, 0.16);
    }
    .mhh-fv-hotspot {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 7px 8.5px;
      border-radius: 8px;
      background: rgba(59, 130, 246, 0.065);
      border: 1px solid rgba(96, 165, 250, 0.18);
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .mhh-fv-hotspot:hover {
      background: rgba(59, 130, 246, 0.12);
      border-color: rgba(96, 165, 250, 0.36);
    }
    .mhh-fv-hotspot-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font: 600 10.8px/1.3 var(--mhh-font-mono);
      color: var(--mhh-fg);
    }
    .mhh-fv-hotspot-arrow {
      color: #60a5fa;
      font-weight: 650;
    }
    html.light .mhh-fv-hotspot-arrow {
      color: #2563eb;
    }
    .mhh-fv-acts {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 2px;
    }
    .mhh-fv-btn {
      height: 23px;
      padding: 0 8.5px;
      border-radius: 6.5px;
      border: 1px solid var(--mhh-border);
      background: rgba(255, 255, 255, 0.045);
      color: var(--mhh-fg);
      font: 560 10.7px/1 var(--mhh-font-sans);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4.5px;
      transition: background 110ms ease, border-color 110ms ease;
    }
    html.light .mhh-fv-btn {
      background: rgba(255, 255, 255, 0.92);
    }
    .mhh-fv-btn:hover {
      background: var(--mhh-hover);
      border-color: rgba(96, 165, 250, 0.42);
    }

    /* Floating Live Duplex Voice HUD Pill (#mhh-orca-voice-hud-pill) */
    #mhh-orca-voice-hud-pill {
      position: fixed;
      left: 50%;
      bottom: 108px;
      transform: translateX(-50%);
      z-index: 99985;
      display: inline-flex;
      align-items: center;
      gap: 9px;
      max-width: min(520px, calc(100vw - 48px));
      padding: 6.5px 12px 6.5px 11px;
      border-radius: 999px;
      border: 1px solid rgba(96, 165, 250, 0.36);
      background: rgba(15, 20, 30, 0.88);
      color: #f1f5f9;
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.14);
      backdrop-filter: blur(18px) saturate(175%);
      -webkit-backdrop-filter: blur(18px) saturate(175%);
      font: 540 11.6px/1.25 var(--mhh-font-sans);
    }
    html.light #mhh-orca-voice-hud-pill,
    html[data-mhh-theme="light"] #mhh-orca-voice-hud-pill {
      background: rgba(255, 255, 255, 0.94);
      color: #0f172a;
      border-color: rgba(37, 99, 235, 0.32);
      box-shadow: 0 12px 28px rgba(15, 23, 42, 0.16), inset 0 1px 0 #ffffff;
    }
    #mhh-orca-voice-hud-pill[hidden] {
      display: none !important;
    }
    .mhh-vhp-beacon {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.9);
      animation: mhhHubBreathe 1.5s ease-in-out infinite;
      flex-shrink: 0;
    }
    #mhh-orca-voice-hud-pill[data-phase="speaking"] .mhh-vhp-beacon {
      background: #a78bfa;
      box-shadow: 0 0 8px rgba(167, 139, 250, 0.9);
    }
    #mhh-orca-voice-hud-pill[data-phase="transcribing"] .mhh-vhp-beacon {
      background: #fbbf24;
      box-shadow: 0 0 8px rgba(251, 191, 36, 0.9);
    }
    .mhh-vhp-wave {
      width: 64px;
      height: 18px;
      flex-shrink: 0;
    }
    .mhh-vhp-label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 280px;
    }
    .mhh-vhp-stop {
      height: 20px;
      padding: 0 7.5px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(239, 68, 68, 0.14);
      color: #fca5a5;
      font: 600 10.4px/1 var(--mhh-font-sans);
      cursor: pointer;
      flex-shrink: 0;
    }
    html.light .mhh-vhp-stop {
      color: #dc2626;
      border-color: rgba(220, 38, 38, 0.25);
    }

    /* Global Local Intelligence Omni-Search 2-Column Spotlight (#mhh-orca-omni-spotlight · Screen-Centered & Draggable) */
    #mhh-orca-omni-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99990;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
      background: rgba(4, 8, 18, 0.42);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
    }
    html.light #mhh-orca-omni-backdrop {
      background: rgba(15, 23, 42, 0.22);
    }
    #mhh-orca-omni-backdrop[hidden] {
      display: none !important;
    }
    #mhh-orca-omni-spotlight {
      width: min(850px, calc(100vw - 36px));
      height: min(556px, calc(100vh - 64px));
      display: flex;
      flex-direction: column;
      border-radius: 14px;
      border: 1px solid var(--mhh-border);
      background: var(--mhh-popover-bg);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.42);
      backdrop-filter: blur(22px) saturate(165%);
      -webkit-backdrop-filter: blur(22px) saturate(165%);
      overflow: hidden;
      color: var(--mhh-fg);
      font-family: var(--mhh-font-sans);
      will-change: transform;
      user-select: none;
    }
    #mhh-orca-omni-spotlight.is-dragging {
      cursor: grabbing !important;
      box-shadow: 0 32px 80px rgba(0, 0, 0, 0.56);
    }
    .mhh-omni-top {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 15px 10px;
      border-bottom: 1px solid var(--mhh-border);
      cursor: grab;
    }
    .mhh-omni-top:active {
      cursor: grabbing;
    }
    .mhh-omni-grip {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      color: var(--mhh-muted);
      opacity: 0.55;
      pointer-events: none;
    }

    /* Symbiotic De-Boxed Orca Workspace Board (Flush Native-Themed Cards with Live In-Card Workflow & Process Rows) */
    [data-worktree-card-surface="true"]:not([data-sidebar-projects-list] *) {
      position: relative;
      box-shadow: none !important;
    }
    [data-worktree-card-surface="true"]:not([data-sidebar-projects-list] *) [class*="border"] {
      border-color: transparent !important;
    }
    .mhh-wbr-input::placeholder {
      color: var(--mhh-muted);
      opacity: 0.72;
    }
    .mhh-wb-inline-wf {
      position: absolute;
      top: 8px;
      right: 34px;
      z-index: 4;
      display: inline-flex;
      align-items: center;
      gap: 3.5px;
      height: 18px;
      padding: 0 5px;
      border-radius: 4px;
      border: 0;
      background: transparent;
      color: var(--mhh-muted);
      font: 560 10px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    .mhh-wb-inline-wf:hover {
      background: var(--mhh-hover);
      color: var(--mhh-fg);
    }
    .mhh-wb-inline-wf svg {
      width: 11px;
      height: 11px;
      flex-shrink: 0;
    }
    #mhh-orca-wb-flow-popover {
      position: fixed;
      z-index: 99985;
      width: 286px;
      padding: 10px 12px;
      border-radius: 11px;
      border: 1px solid var(--mhh-border);
      background: var(--mhh-popover-bg);
      box-shadow: 0 18px 46px rgba(0, 0, 0, 0.36);
      color: var(--mhh-fg);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    #mhh-orca-wb-flow-popover[hidden] {
      display: none !important;
    }
    .mhh-wbf-step {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 5px 6px;
      border-radius: 7px;
      cursor: pointer;
      font: 510 11.4px/1.3 var(--mhh-font-sans);
      transition: background 90ms ease;
    }
    .mhh-wbf-step:hover {
      background: rgba(148, 163, 184, 0.1);
    }
    .mhh-wbf-step svg {
      width: 12px;
      height: 12px;
      flex-shrink: 0;
    }
    .mhh-ti-turn.is-omni-jump-highlight {
      outline: 1px solid rgba(96, 165, 250, 0.55);
      background: rgba(59, 130, 246, 0.08);
      border-radius: 12px;
      transition: outline-color 600ms ease, background 600ms ease;
    }
    .mhh-omni-input {
      flex: 1 1 auto;
      min-width: 0;
      border: 0;
      outline: none;
      background: transparent;
      color: var(--mhh-fg);
      font: 480 14.5px/1.35 var(--mhh-font-sans);
    }
    .mhh-omni-input::placeholder {
      color: var(--mhh-muted);
      opacity: 0.72;
    }
    .mhh-omni-perf {
      flex: 0 0 auto;
      padding: 2.5px 7.5px;
      border-radius: 999px;
      font: 600 10px/1.2 var(--mhh-font-mono);
      color: #60a5fa;
      background: rgba(59, 130, 246, 0.12);
      border: 1px solid rgba(96, 165, 250, 0.24);
      white-space: nowrap;
    }
    html.light .mhh-omni-perf {
      color: #1d4ed8;
    }
    .mhh-omni-domains {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 6px 15px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.11);
      background: rgba(148, 163, 184, 0.035);
    }
    .mhh-omni-dom-pill {
      height: 22px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      font: 560 11px/1 var(--mhh-font-sans);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4.5px;
      transition: all 110ms ease;
    }
    .mhh-omni-dom-pill:hover {
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.09);
    }
    .mhh-omni-dom-pill.is-active {
      color: #ffffff;
      background: #2563eb;
      border-color: rgba(96, 165, 250, 0.55);
      box-shadow: 0 1px 4px rgba(37, 99, 235, 0.32);
    }
    .mhh-omni-main {
      flex: 1 1 0%;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(270px, 43%) 1fr;
    }
    .mhh-omni-list {
      overflow-y: auto;
      padding: 6px;
      border-right: 1px solid rgba(148, 163, 184, 0.12);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .mhh-omni-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 9px;
      border-radius: 9px;
      cursor: pointer;
      border: 1px solid transparent;
      transition: background 90ms ease;
    }
    .mhh-omni-item:hover {
      background: rgba(148, 163, 184, 0.08);
    }
    .mhh-omni-item.is-selected {
      background: rgba(59, 130, 246, 0.16);
      border-color: rgba(96, 165, 250, 0.35);
    }
    html.light .mhh-omni-item.is-selected {
      background: rgba(37, 99, 235, 0.11);
      border-color: rgba(37, 99, 235, 0.28);
    }
    .mhh-omni-item-body {
      flex: 1 1 0%;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1.5px;
    }
    .mhh-omni-item-title {
      font: 590 12.2px/1.3 var(--mhh-font-sans);
      color: var(--mhh-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-omni-item-title mark,
    .mhh-omni-preview-line mark {
      background: rgba(250, 204, 21, 0.26);
      color: inherit;
      border-radius: 3px;
      padding: 0 1.5px;
    }
    .mhh-omni-item-sub {
      font: 450 10.6px/1.25 var(--mhh-font-sans);
      color: var(--mhh-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-omni-badge {
      flex: 0 0 auto;
      padding: 1.5px 5.5px;
      border-radius: 5px;
      font: 640 9.4px/1.2 var(--mhh-font-mono);
      color: var(--mhh-muted);
      background: rgba(148, 163, 184, 0.12);
    }
    .mhh-omni-preview {
      overflow-y: auto;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      min-width: 0;
    }
    .mhh-omni-prev-hdr {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding-bottom: 8px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    }
    .mhh-omni-prev-title {
      font: 640 13px/1.35 var(--mhh-font-sans);
      color: var(--mhh-fg);
    }
    .mhh-omni-prev-path {
      font: 450 10.6px/1.35 var(--mhh-font-mono);
      color: var(--mhh-muted);
      word-break: break-all;
    }
    .mhh-omni-code-box {
      display: flex;
      flex-direction: column;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.15);
      background: rgba(2, 6, 23, 0.34);
      padding: 6px 0;
      font: 450 11.4px/1.55 var(--mhh-font-mono);
      overflow-x: auto;
    }
    html.light .mhh-omni-code-box {
      background: rgba(241, 245, 249, 0.85);
    }
    .mhh-omni-preview-line {
      display: flex;
      gap: 10px;
      padding: 1px 10px;
      white-space: pre;
    }
    .mhh-omni-preview-line.is-hit {
      background: rgba(59, 130, 246, 0.18);
      border-left: 2.5px solid #3b82f6;
      padding-left: 7.5px;
      font-weight: 560;
    }
    .mhh-omni-ln {
      width: 34px;
      flex-shrink: 0;
      text-align: right;
      color: var(--mhh-muted);
      opacity: 0.65;
      user-select: none;
    }
    .mhh-omni-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 14px;
      border-top: 1px solid rgba(148, 163, 184, 0.12);
      background: rgba(148, 163, 184, 0.04);
      font: 480 10.6px/1.2 var(--mhh-font-sans);
      color: var(--mhh-muted);
    }
    .mhh-omni-foot-keys {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .mhh-omni-kbd {
      display: inline-flex;
      align-items: center;
      padding: 1.5px 5px;
      border-radius: 4px;
      border: 1px solid rgba(148, 163, 184, 0.25);
      background: rgba(148, 163, 184, 0.1);
      font: 600 9.8px/1.1 var(--mhh-font-mono);
      color: var(--mhh-fg);
      margin-right: 3px;
    }
    .mhh-ti-split-editor-ta {
      width: 100%;
      height: 100%;
      min-height: 360px;
      box-sizing: border-box;
      border: 0;
      outline: none;
      resize: none;
      padding: 12px 14px;
      background: transparent;
      color: var(--mhh-fg);
      font: 450 12px/1.58 var(--mhh-font-mono);
      tab-size: 2;
    }
    .mhh-vsb-omni-btn {
      width: 24px;
      height: 24px;
      border-radius: 6.5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: color 110ms ease, background 110ms ease, border-color 110ms ease;
    }
    .mhh-vsb-omni-btn:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
    }

    /* Screenshot 5 Native Orca Left-Sidebar Visual Grammar (16x16 rounded-4px repo monogram/icon headers, branch/home/emerald-dot worktrees, localized timestamps, +N session folding, and organic 3D Pixel Prism) */
    .mhh-orca-repo-group {
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-top: 6px;
      flex-shrink: 0;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
    }
    .mhh-orca-repo-group:first-child {
      margin-top: 2px;
    }
    .mhh-ut-repo-hdr {
      display: flex;
      align-items: center;
      gap: 7px;
      height: 28px;
      padding: 0 6px;
      border-radius: 7px;
      cursor: pointer;
      color: var(--mhh-fg);
      transition: background 110ms ease;
    }
    .mhh-ut-repo-hdr:hover {
      background: var(--mhh-hover);
    }
    .mhh-orca-repo-badge {
      width: 16px;
      height: 16px;
      border-radius: 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font: 700 9.2px/1 var(--mhh-font-sans);
      letter-spacing: -0.02em;
      flex-shrink: 0;
      overflow: hidden;
      box-shadow: inset 0 0 0 0.5px rgba(255, 255, 255, 0.14);
    }
    .mhh-orca-repo-badge.is-native-clone {
      box-shadow: none;
      background: transparent;
    }
    .mhh-orca-repo-badge img.mhh-orca-repo-img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      border-radius: 4px;
      display: block;
    }
    .mhh-ut-repo-title {
      font-size: 12.4px;
      font-weight: 650;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1 1 auto;
      min-width: 0;
    }
    .mhh-ut-wt-card {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 1.5px;
      padding: 3px 4px 4px 6px;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
      border-radius: 6px;
      border: 0;
      background: transparent;
      transition: background 140ms ease, box-shadow 140ms ease;
    }
    /* De-boxed active project indicator: subtle 2px left vendor accent line + soft 3% surface tint (zero protruding 4-sided card border or drop shadow) */
    .mhh-ut-wt-card.is-active-wt-card {
      background: color-mix(in srgb, var(--mhh-fg) 3.2%, transparent);
      box-shadow: inset 2px 0 0 rgba(96, 165, 250, 0.88);
    }
    .mhh-ut-wt-card.is-active-wt-card[data-harness="codex"] {
      background: color-mix(in srgb, var(--mhh-fg) 3.2%, transparent);
      box-shadow: inset 2px 0 0 rgba(52, 211, 153, 0.88);
    }
    .mhh-ut-wt-card.is-active-wt-card[data-harness="claude"] {
      background: color-mix(in srgb, var(--mhh-fg) 3.2%, transparent);
      box-shadow: inset 2px 0 0 rgba(217, 119, 87, 0.88);
    }
    .mhh-ut-wt-card.is-active-wt-card[data-collab="1"] {
      background: color-mix(in srgb, var(--mhh-fg) 3.2%, transparent);
      box-shadow: inset 2px 0 0 #60a5fa;
    }
    .mhh-ut-proj-row {
      height: 28px;
      padding: 2px 5px;
      border-radius: 7px;
      gap: 7px;
    }
    .mhh-ut-proj-row.is-project-selected {
      background: transparent;
    }
    .mhh-ut-wt-home {
      display: inline-flex;
      align-items: center;
      color: var(--mhh-muted);
      opacity: 0.78;
      margin-left: 3px;
      flex-shrink: 0;
    }

    /* Universal Duplex Voice Conversation Controls (Pure Icon-Only Circular Buttons + Live Audio Spectrum Canvas) */
    .mhh-voice-cluster {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .mhh-voice-btn,
    .mhh-voice-duplex-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border-radius: 50%;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      cursor: pointer;
      flex-shrink: 0;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 140ms ease, transform 100ms ease;
    }
    .mhh-voice-btn:hover,
    .mhh-voice-duplex-btn:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
    }
    .mhh-voice-btn.is-listening,
    .mhh-voice-duplex-btn.is-active {
      color: #ffffff !important;
      border-color: rgba(96, 165, 250, 0.72) !important;
      background: linear-gradient(135deg, rgba(37, 99, 235, 0.9), rgba(16, 163, 127, 0.86)) !important;
      box-shadow: 0 0 12px rgba(59, 130, 246, 0.4);
    }
    .mhh-voice-duplex-btn.is-speaking {
      border-color: rgba(167, 139, 250, 0.82) !important;
      background: linear-gradient(135deg, rgba(109, 40, 217, 0.9), rgba(59, 130, 246, 0.88)) !important;
    }
    canvas.mhh-voice-wave {
      width: 34px;
      height: 16px;
      display: inline-block;
      vertical-align: middle;
    }
    canvas.mhh-voice-wave[hidden] {
      display: none !important;
    }
    .mhh-ti-ctx-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 22px;
      padding: 0 7.5px;
      border-radius: 999px;
      border: 1px solid var(--mhh-border);
      background: rgba(128, 146, 180, 0.07);
      color: var(--mhh-fg);
      font: 560 10.6px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      transition: background 110ms ease, border-color 110ms ease;
    }
    .mhh-ti-ctx-chip:hover {
      background: var(--mhh-hover);
      border-color: rgba(136, 166, 240, 0.4);
    }
    .mhh-ut-age {
      font-size: 10.8px;
      font-weight: 460;
      color: var(--mhh-muted);
      opacity: 0.82;
      white-space: nowrap;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
      margin-left: 4px;
    }
    .mhh-ut-item.is-prism-active .mhh-ut-age {
      color: #ffffff !important;
      opacity: 0.96;
      text-shadow: 0 1px 2.5px rgba(4, 10, 24, 0.85), 0 0 4px rgba(10, 18, 34, 0.45);
    }
    .mhh-ut-conv-row.is-prism-active:has(.mhh-ut-files-toggle) .mhh-ut-age {
      display: none;
    }
    .mhh-orca-sess-check {
      width: 12px;
      height: 12px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--mhh-muted);
      opacity: 0.72;
      flex-shrink: 0;
    }
    .mhh-ut-item.is-prism-active .mhh-orca-sess-check {
      color: inherit !important;
      opacity: 0.95;
    }
    .mhh-ut-fold-pill {
      display: inline-flex;
      width: fit-content;
      max-width: calc(100% - 24px);
      align-items: center;
      justify-content: flex-start;
      gap: 6px;
      height: 21px;
      margin: 1px 0 1px 20px;
      padding: 0 6px;
      border-radius: 5px;
      border: 0;
      background: transparent;
      color: var(--mhh-muted);
      font: 520 10.8px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    .mhh-ut-fold-pill:hover {
      background: var(--mhh-hover);
      color: var(--mhh-fg);
    }
    .mhh-ut-fold-left {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .mhh-ut-fold-icons {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .mhh-ut-fold-icons > span {
      width: 12px;
      height: 12px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mhh-ut-fold-icons .mhh-oem-svg,
    .mhh-ut-fold-icons svg {
      width: 12px !important;
      height: 12px !important;
      display: block;
    }
    .mhh-ut-conv-row .mhh-ut-files-toggle {
      display: none;
    }
    .mhh-ut-conv-row:hover .mhh-ut-files-toggle,
    .mhh-ut-conv-row.is-prism-active .mhh-ut-files-toggle,
    .mhh-ut-conv-row .mhh-ut-files-toggle.is-expanded {
      display: inline-flex;
    }

    /* Native Drag-and-Drop M&A Merger & Transfer Feedback */
    .mhh-ut-item.is-dragging {
      opacity: 0.52;
    }
    .mhh-ut-item.is-drop-target {
      border-color: rgba(99, 164, 255, 0.78) !important;
      background: rgba(59, 130, 246, 0.16) !important;
      box-shadow: 0 0 0 1px rgba(99, 164, 255, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.18) !important;
    }
    .mhh-ut-item.is-drop-target::after {
      content: attr(data-drop-hint);
      position: absolute;
      right: 6px;
      top: 50%;
      transform: translateY(-50%);
      z-index: 4;
      padding: 2px 6.5px;
      border-radius: 999px;
      background: rgba(29, 78, 216, 0.94);
      color: #ffffff;
      font: 640 9.6px/1.25 var(--mhh-font-sans);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
      pointer-events: none;
    }

    /* 7-Dimension M&A Due-Diligence Sheet Cards */
    .mhh-mna-grid {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mhh-mna-card {
      padding: 9px 12px;
      border-radius: 9px;
      border: 1px solid var(--mhh-border);
      background: rgba(128, 146, 180, 0.06);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mhh-mna-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.8px;
      font-weight: 640;
    }
    .mhh-mna-badge {
      padding: 1.5px 6.5px;
      border-radius: 999px;
      font: 700 9.5px/1.3 var(--mhh-font-mono);
      text-transform: uppercase;
      background: rgba(59, 130, 246, 0.16);
      color: #7ab2ff;
    }
    html.light .mhh-mna-badge {
      color: #1d4ed8;
    }
    .mhh-mna-badge.is-warn {
      background: rgba(245, 158, 11, 0.18);
      color: #fbbf24;
    }
    html.light .mhh-mna-badge.is-warn {
      color: #b45309;
    }
    .mhh-mna-desc {
      font-size: 11.8px;
      line-height: 1.46;
      opacity: 0.86;
    }
    .mhh-mna-advisory {
      padding: 7px 10px;
      border-radius: 8px;
      border-left: 2.5px solid #eab975;
      background: rgba(234, 185, 117, 0.09);
      font-size: 11.5px;
      line-height: 1.45;
    }
    .mhh-ut-chev {
      width: 13px;
      height: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 9.5px;
      color: var(--mhh-muted);
      flex-shrink: 0;
      border-radius: 4px;
    }
    .mhh-ut-chev:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-ut-proj-glyph {
      width: 14px;
      height: 14px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: #84a4f2;
      flex-shrink: 0;
    }
    html.light .mhh-ut-proj-glyph {
      color: #4568e6;
    }
    .mhh-ut-primary {
      font-size: 11.7px;
      font-weight: 560;
      line-height: 1.3;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
      flex: 1 1 auto;
    }
    .mhh-ut-proj-row .mhh-ut-primary {
      font-weight: 600;
    }
    .mhh-ut-secondary {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.2px;
      line-height: 1.25;
      color: var(--mhh-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-variant-numeric: tabular-nums;
    }
    .mhh-ut-branch-wrap,
    .mhh-ut-conv-wrap {
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
      contain: layout style;
    }
    .mhh-ut-children {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-left: 11px;
      padding-left: 10px;
      min-width: 0;
      max-width: calc(100% - 11px);
      box-sizing: border-box;
      flex-shrink: 0;
      border-left: 1px solid rgba(138, 166, 226, 0.23);
      transition: border-color 140ms ease;
    }
    html.light .mhh-ut-children {
      border-left-color: rgba(74, 102, 168, 0.22);
    }
    .mhh-ut-branch-wrap:hover > .mhh-ut-children,
    .mhh-ut-conv-wrap:hover > .mhh-ut-children {
      border-left-color: rgba(138, 168, 242, 0.38);
    }
    html.light .mhh-ut-branch-wrap:hover > .mhh-ut-children,
    html.light .mhh-ut-conv-wrap:hover > .mhh-ut-children {
      border-left-color: rgba(69, 104, 230, 0.36);
    }
    .mhh-ut-dir-hdr {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 2px 5px;
      border-radius: 5px;
      font: 550 10.2px/1.28 var(--mhh-font-mono);
      color: var(--mhh-muted);
      cursor: pointer;
      flex-shrink: 0;
    }
    .mhh-ut-dir-hdr:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-folder-svg {
      color: #6f93eb;
      flex-shrink: 0;
      display: block;
    }
    .mhh-ut-more-btn {
      width: 17px;
      height: 17px;
      padding: 0;
      border: 0;
      border-radius: 4.5px;
      background: transparent;
      color: var(--mhh-muted);
      font: 700 11px/1 var(--mhh-font-sans);
      display: none;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      opacity: 0.86;
      cursor: pointer;
      pointer-events: auto;
      transition: opacity 110ms ease, background 110ms ease, color 110ms ease, transform 110ms ease, filter 120ms ease;
    }
    .mhh-ut-item:hover .mhh-ut-more-btn,
    .mhh-ut-conv-row.is-prism-active .mhh-ut-files-toggle,
    .mhh-ut-repo-hdr:hover .mhh-ut-more-btn,
    .mhh-ut-more-btn.is-expanded,
    .mhh-ut-more-btn:focus-visible {
      display: inline-flex;
    }
    .mhh-ut-item:has(.mhh-ut-more-btn):hover .mhh-ut-age {
      display: none;
    }
    .mhh-ut-more-btn:hover {
      opacity: 1 !important;
      color: var(--mhh-fg);
      background: rgba(128, 148, 196, 0.14);
    }
    /* Active 3D Pixel Prism row: compact, zero background, zero dark shadow — pure luminous white icon glow */
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle,
    .mhh-ut-item.is-prism-active .mhh-ut-more-btn,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-files-toggle,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-more-btn,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-files-toggle,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-more-btn {
      width: 16px;
      height: 16px;
      margin-right: 1.5px;
      color: #ffffff !important;
      opacity: 0.98 !important;
      background: transparent !important;
      box-shadow: none !important;
    }
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle svg,
    .mhh-ut-item.is-prism-active .mhh-ut-more-btn svg {
      color: #ffffff !important;
      filter: drop-shadow(0 0 4.5px rgba(255, 255, 255, 0.95)) drop-shadow(0 0 1.4px rgba(255, 255, 255, 1));
    }
    html.light .mhh-ut-item.is-prism-active .mhh-ut-files-toggle svg,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-more-btn svg,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-files-toggle svg,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-more-btn svg {
      color: #ffffff !important;
      filter: drop-shadow(0 1px 2px rgba(15, 30, 72, 0.68)) drop-shadow(0 0 3.5px rgba(255, 255, 255, 0.92));
    }
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle svg path {
      fill: rgba(255, 255, 255, 0.24);
      stroke-width: 1.85;
    }
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle:hover,
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle.is-expanded,
    .mhh-ut-item.is-prism-active .mhh-ut-more-btn:hover,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-files-toggle:hover,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-files-toggle.is-expanded,
    html.light .mhh-ut-item.is-prism-active .mhh-ut-more-btn:hover,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-files-toggle:hover,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-files-toggle.is-expanded,
    html[data-mhh-theme="light"] .mhh-ut-item.is-prism-active .mhh-ut-more-btn:hover {
      color: #ffffff !important;
      opacity: 1 !important;
      background: transparent !important;
      box-shadow: none !important;
      transform: scale(1.08);
    }
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle:hover svg,
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle.is-expanded svg {
      filter: drop-shadow(0 0 6px rgba(255, 255, 255, 1)) drop-shadow(0 0 1.8px rgba(255, 255, 255, 1));
    }
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle:hover svg path,
    .mhh-ut-item.is-prism-active .mhh-ut-files-toggle.is-expanded svg path {
      fill: rgba(255, 255, 255, 0.38);
    }
    .mhh-ut-folder-link-row {
      padding: 3.5px 6px;
      gap: 6px;
      border-radius: 6px;
      opacity: 0.92;
    }
    .mhh-ut-folder-link-row:hover {
      opacity: 1;
    }
    .mhh-ut-conv-row {
      padding: 5px 7px;
      align-items: center;
      gap: 6.5px;
    }
    .mhh-ut-conv-row.is-prism-active .mhh-nc-icon {
      transform: scale(1.08);
      filter: drop-shadow(0 0 1px rgba(255, 255, 255, 0.62)) drop-shadow(0 1px 2.5px rgba(4, 10, 24, 0.52));
    }

    /* Symbiotic Liquid Glass & Native Orca Styling */
    .mhh-session-work-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin: 1px 2px 2px 21px;
      padding: 2.5px 7px;
      flex-shrink: 0;
      border-radius: 6px;
      border: 1px solid rgba(136, 166, 240, 0.16);
      background: linear-gradient(90deg, rgba(132, 164, 242, 0.09), rgba(255, 255, 255, 0.02));
      font-size: 10.1px;
      color: var(--mhh-muted);
    }
    html.light .mhh-session-work-strip {
      background: linear-gradient(90deg, rgba(69, 104, 230, 0.075), rgba(255, 255, 255, 0.72));
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.92);
    }
    .mhh-sws-agent,
    .mhh-sws-files {
      display: inline-flex;
      align-items: center;
      gap: 4.5px;
      padding: 1px 4px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: inherit;
      font: 550 10.1px/1.3 var(--mhh-font-sans);
      cursor: pointer;
      min-width: 0;
      transition: color 100ms ease, background 100ms ease;
    }
    .mhh-sws-agent {
      flex: 1 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: left;
    }
    .mhh-sws-files {
      flex-shrink: 0;
      color: #93b4f8;
      font-variant-numeric: tabular-nums;
    }
    html.light .mhh-sws-files {
      color: #3659dc;
    }
    .mhh-sws-agent:hover,
    .mhh-sws-files:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }

    .mhh-ut-branch-row {
      padding: 3.5px 7px;
      font-size: 11.2px;
      opacity: 0.88;
    }
    .mhh-ut-file-row {
      padding: 3px 6px;
      font-size: 11.2px;
      border-radius: 5.5px;
    }
    .mhh-ut-file-name {
      font: 460 11.1px/1.28 var(--mhh-font-sans);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
      flex: 1 1 auto;
    }
    .mhh-file-ext-ic {
      width: 13px;
      height: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: var(--mhh-muted);
    }
    .mhh-file-ext-ic.ext-md { color: #a78bfa; }
    .mhh-file-ext-ic.ext-js { color: #facc15; }
    .mhh-file-ext-ic.ext-ts { color: #38bdf8; }
    .mhh-file-ext-ic.ext-json { color: #fb923c; }
    .mhh-file-ext-ic.ext-html { color: #f87171; }
    .mhh-file-ext-ic.ext-css { color: #c084fc; }
    .mhh-file-ext-ic.ext-py { color: #60a5fa; }
    .mhh-file-ext-ic.ext-sh { color: #34d399; }
    html.light .mhh-file-ext-ic.ext-md { color: #7c3aed; }
    html.light .mhh-file-ext-ic.ext-js { color: #b45309; }
    html.light .mhh-file-ext-ic.ext-ts { color: #0284c7; }
    html.light .mhh-file-ext-ic.ext-json { color: #c2410c; }
    html.light .mhh-file-ext-ic.ext-html { color: #dc2626; }
    html.light .mhh-file-ext-ic.ext-css { color: #9333ea; }
    html.light .mhh-file-ext-ic.ext-py { color: #2563eb; }
    html.light .mhh-file-ext-ic.ext-sh { color: #059669; }

    .mhh-ut-pill-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      height: 15.5px;
      padding: 0 4.5px;
      border-radius: 4.5px;
      border: 1px solid var(--mhh-border);
      background: var(--mhh-hover);
      color: inherit;
      font: 600 9.6px/1 var(--mhh-font-sans);
      cursor: pointer;
      flex-shrink: 0;
    }
    html.dark .mhh-ut-item.is-prism-active .mhh-ut-pill-btn {
      background: rgba(12, 18, 32, 0.58);
      border-color: rgba(255, 255, 255, 0.24);
      color: #ffffff;
    }
    html.light .mhh-ut-item.is-prism-active .mhh-ut-pill-btn {
      background: rgba(255, 255, 255, 0.84);
      border-color: rgba(36, 58, 112, 0.22);
      color: #0b1324;
    }
    .mhh-ut-pill-btn:hover {
      border-color: currentColor;
    }
    .mhh-ut-git-badge {
      font: 700 9.6px/15px var(--mhh-font-mono);
      min-width: 15px;
      text-align: center;
      padding: 0 3px;
      border-radius: 4px;
      color: #d4a662;
      cursor: pointer;
      flex-shrink: 0;
    }
    .mhh-ut-git-badge.is-added, .mhh-ut-git-badge.is-untracked {
      color: #84a4ee;
    }
    html.light .mhh-ut-git-badge { color: #9c6a24; }
    html.light .mhh-ut-git-badge.is-added, html.light .mhh-ut-git-badge.is-untracked { color: #3d60d4; }

    .mhh-ut-section-sep {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 8px;
      padding: 4px 4px 5px 4px;
      flex-shrink: 0;
      border-bottom: 1px solid var(--mhh-border);
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--mhh-muted);
    }

    /* Unified file-type vector badges (JS, TS, MD, JSON, CSS, HTML, PY, SH, PDF, IMG) */
    .mhh-file-type-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 15px;
      height: 14px;
      padding: 0 2px;
      border-radius: 3.5px;
      font: 760 9.4px/1 var(--mhh-font-mono);
      letter-spacing: -0.02em;
      flex-shrink: 0;
      color: #93a8cc;
    }
    .mhh-file-type-badge.kind-js { color: #f5b938; }
    .mhh-file-type-badge.kind-ts { color: #38bdf8; }
    .mhh-file-type-badge.kind-md { color: #a78bfa; }
    .mhh-file-type-badge.kind-json { color: #fb923c; }
    .mhh-file-type-badge.kind-css { color: #c084fc; }
    .mhh-file-type-badge.kind-html { color: #f87171; }
    .mhh-file-type-badge.kind-py { color: #60a5fa; }
    .mhh-file-type-badge.kind-sh { color: #34d399; }
    .mhh-file-type-badge.kind-pdf { color: #fb7185; }
    .mhh-file-type-badge.kind-image { color: #5c9dff; }
    .mhh-file-type-badge.kind-dir { color: #84a4f2; }
    html.light .mhh-file-type-badge.kind-js { color: #b45309; }
    html.light .mhh-file-type-badge.kind-ts { color: #0284c7; }
    html.light .mhh-file-type-badge.kind-md { color: #7c3aed; }
    html.light .mhh-file-type-badge.kind-json { color: #c2410c; }
    html.light .mhh-file-type-badge.kind-css { color: #9333ea; }
    html.light .mhh-file-type-badge.kind-html { color: #dc2626; }
    html.light .mhh-file-type-badge.kind-py { color: #2563eb; }
    html.light .mhh-file-type-badge.kind-sh { color: #059669; }
    html.light .mhh-file-type-badge.kind-pdf { color: #e11d48; }
    html.light .mhh-file-type-badge.kind-image { color: #2563eb; }

    /* Narrow Native-Proportion Context Menu (207px Radix parity, 12px radius, crisp 13px single-line items, zero uppercase banner) */
    #mhh-orca-context-menu {
      position: fixed;
      z-index: 10002;
      width: 208px;
      min-width: 198px;
      max-width: 222px;
      padding: 6px;
      border-radius: 10px;
      border: 1px solid var(--mhh-border);
      background: var(--mhh-popover-bg);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
      backdrop-filter: blur(20px) saturate(165%);
      -webkit-backdrop-filter: blur(20px) saturate(165%);
      color: var(--mhh-fg);
      font-family: var(--mhh-font-sans);
      box-sizing: border-box;
    }
    #mhh-orca-context-menu[hidden] {
      display: none !important;
    }
    .mhh-ctx-sep {
      height: 1px;
      margin: 4px -2px;
      background: var(--mhh-border);
    }
    .mhh-ctx-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 10px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: 430 13px/16px var(--mhh-font-sans);
      text-align: left;
      cursor: default;
      box-sizing: border-box;
    }
    .mhh-ctx-item:hover,
    .mhh-radix-symbiotic-item:hover {
      background: rgba(255, 255, 255, 0.13);
    }
    html[data-mhh-theme="light"] .mhh-ctx-item:hover,
    html.light .mhh-ctx-item:hover,
    html[data-mhh-theme="light"] .mhh-radix-symbiotic-item:hover,
    html.light .mhh-radix-symbiotic-item:hover {
      background: rgba(15, 23, 42, 0.075);
    }
    .mhh-ctx-item-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .mhh-ctx-item-lbl {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-ctx-glyph {
      width: 15px;
      height: 15px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--mhh-muted);
      flex-shrink: 0;
    }
    .mhh-ctx-item-left .mhh-oem-svg {
      width: 13.5px;
      height: 13.5px;
    }
    .mhh-ctx-hint {
      font-size: 11px;
      color: var(--mhh-muted);
      opacity: 0.75;
      flex-shrink: 0;
    }
    [data-radix-popper-content-wrapper]:has([role="menu"]) {
      z-index: 10010 !important;
    }
    [data-radix-popper-content-wrapper] [role="menu"] {
      background-color: var(--mhh-popover-bg) !important;
    }
    .mhh-radix-symbiotic-sep {
      height: 1px;
      margin: 4px -2px;
      background: rgba(148, 163, 184, 0.18);
    }
    .mhh-radix-symbiotic-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 10px;
      border-radius: 6px;
      font-size: 13px;
      line-height: 16px;
      font-weight: 400;
      color: inherit;
      cursor: default;
      user-select: none;
      outline: none;
    }

    /* Symbiotic Liquid Glass & Native Orca Styling */
    .mhh-repo-hub-badges {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .mhh-proj-capsule {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 4px;
      border-radius: 4px;
      background: transparent;
      box-shadow: none;
    }
    .mhh-repo-hub-badges .mhh-oem-svg {
      width: 10.5px;
      height: 10.5px;
      display: block;
    }
    .mhh-git-delta {
      color: #8eaaf0;
      font-size: 9.8px;
      font-weight: 620;
      border: 0;
      background: transparent;
      padding: 0;
      cursor: pointer;
      font-variant-numeric: tabular-nums;
    }
    html.light .mhh-git-delta {
      color: #3d60d4;
    }
    .mhh-breath-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--mhh-dot-bg);
      box-shadow: var(--mhh-dot-glow-strong);
      animation: mhhHubBreathe 2.1s ease-in-out infinite;
    }
    @keyframes mhhHubBreathe {
      0%, 100% {
        opacity: 0.96;
        transform: scale(1);
        box-shadow: var(--mhh-dot-glow-strong);
      }
      50% {
        opacity: 0.3;
        transform: scale(0.84);
        box-shadow: var(--mhh-dot-glow-soft);
      }
    }

    .mhh-nc-icon {
      width: 15px;
      height: 15px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      margin-top: 2px;
      transition: transform 140ms ease, filter 140ms ease;
    }
    .mhh-nc-icon .mhh-oem-svg {
      width: 12.5px;
      height: 12.5px;
    }
    .mhh-nc-main {
      min-width: 0;
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 1.5px;
    }
    .mhh-ut-toolbar-spacer {
      flex: 1 1 auto;
    }
    .mhh-ut-icon-btn {
      width: 23px;
      height: 23px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      font-size: 12px;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 100ms ease, border-color 100ms ease, color 100ms ease;
    }
    .mhh-ut-icon-btn:hover {
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
      color: var(--mhh-fg);
    }
    .mhh-ut-conv-subrow {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      min-width: 0;
    }
    .mhh-ut-conv-pills {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .mhh-ut-count-pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 16px;
      height: 15px;
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(128, 128, 128, 0.16);
      color: var(--mhh-muted);
      font-size: 10px;
      font-weight: 600;
      flex-shrink: 0;
    }

    /* Native-fused Center Conversation Stage (100% inherits active Orca theme background & foreground) */
    #mhh-orca-thread-inspector {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: var(--mhh-ctd-height, 0px);
      z-index: 46;
      isolation: isolate;
      display: flex;
      flex-direction: column;
      background: var(--mhh-surface-bg);
      color: var(--mhh-fg);
      font-family: var(--mhh-font-sans);
      overflow: hidden;
    }
    #mhh-orca-thread-inspector[hidden] {
      display: none !important;
    }
    .mhh-ti-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      height: 36px;
      min-height: 36px;
      padding: 0 14px;
      border-bottom: 1px solid var(--mhh-border);
      background: transparent;
      box-shadow: none;
      flex-shrink: 0;
      -webkit-app-region: drag;
    }
    .mhh-ti-hdr-actions,
    .mhh-ti-hdr-actions button {
      -webkit-app-region: no-drag;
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
      gap: 6px;
      flex-shrink: 0;
    }
    .mhh-ti-right-sb-btn {
      width: 26px;
      height: 24px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: color 110ms ease, background 110ms ease, border-color 110ms ease;
    }
    .mhh-ti-right-sb-btn:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
    }
    .mhh-ti-right-sb-btn[hidden] {
      display: none !important;
    }
    /* Side-by-Side In-Session Split File & Rich Markdown Reader Workbench (Screenshot 4) */
    .mhh-ti-workbench {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: row;
      align-items: stretch;
      overflow: hidden;
    }
    .mhh-ti-chat-col {
      flex: 1 1 54%;
      min-width: 300px;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .mhh-ti-split-resizer {
      width: 5px;
      flex: 0 0 5px;
      cursor: col-resize;
      position: relative;
      background: transparent;
      z-index: 4;
    }
    .mhh-ti-split-resizer::after {
      content: "";
      position: absolute;
      top: 0;
      bottom: 0;
      left: 2px;
      width: 1px;
      background: rgba(255, 255, 255, 0.088);
      transition: background 120ms ease;
    }
    html[data-mhh-theme="light"] .mhh-ti-split-resizer::after,
    html.light .mhh-ti-split-resizer::after {
      background: rgba(84, 108, 162, 0.15);
    }
    .mhh-ti-split-resizer:hover::after {
      background: rgba(96, 165, 250, 0.72);
      width: 2px;
    }
    .mhh-ti-split-resizer[hidden],
    .mhh-ti-split-pane[hidden] {
      display: none !important;
    }
    .mhh-ti-split-pane {
      flex: 0 0 var(--mhh-ti-split-width, 46%);
      width: var(--mhh-ti-split-width, 46%);
      min-width: 260px;
      max-width: 66%;
      min-height: 0;
      display: flex;
      flex-direction: column;
      background: rgba(13, 16, 23, 0.36);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      overflow: hidden;
    }
    html[data-mhh-theme="light"] .mhh-ti-split-pane,
    html.light .mhh-ti-split-pane {
      background: rgba(255, 255, 255, 0.56);
    }
    .mhh-ti-split-hdr {
      flex: 0 0 33px;
      height: 33px;
      padding: 0 10px;
      border-bottom: 1px solid var(--mhh-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .mhh-ti-split-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      font: 600 11.8px/1 var(--mhh-font-sans);
    }
    .mhh-ti-split-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-ti-split-line-pill {
      padding: 1.5px 5.5px;
      border-radius: 5px;
      background: rgba(59, 130, 246, 0.16);
      color: #93c5fd;
      font: 620 9.8px/1.2 var(--mhh-font-mono);
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-ti-split-line-pill,
    html.light .mhh-ti-split-line-pill {
      color: #1d4ed8;
    }
    .mhh-ti-split-acts {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .mhh-ti-split-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 10px 0;
      box-sizing: border-box;
    }
    .mhh-ti-split-body.is-markdown {
      padding: 14px 18px 22px;
    }
    .mhh-ti-split-code-line {
      display: flex;
      align-items: flex-start;
      padding: 0 12px 0 0;
      font: 11.6px/1.56 var(--mhh-font-mono);
      white-space: pre;
    }
    .mhh-ti-split-code-line.is-target-line {
      background: rgba(59, 130, 246, 0.17);
      box-shadow: inset 2px 0 0 #60a5fa;
    }
    html[data-mhh-theme="light"] .mhh-ti-split-code-line.is-target-line,
    html.light .mhh-ti-split-code-line.is-target-line {
      background: rgba(59, 130, 246, 0.13);
      box-shadow: inset 2px 0 0 #2563eb;
    }
    .mhh-ti-split-ln {
      width: 48px;
      flex: 0 0 48px;
      padding-right: 12px;
      text-align: right;
      color: var(--mhh-muted);
      opacity: 0.48;
      user-select: none;
      font-variant-numeric: tabular-nums;
    }
    .mhh-ti-split-code-txt {
      flex: 1 1 auto;
      min-width: 0;
    }
    .mhh-ti-split-code-line:hover {
      background: rgba(136, 166, 240, 0.065);
    }
    html[data-mhh-theme="light"] .mhh-ti-split-code-line:hover,
    html.light .mhh-ti-split-code-line:hover {
      background: rgba(37, 99, 235, 0.045);
    }

    /* ---- Multi-Language IDE Syntax Highlighting Palette (Dark Obsidian Prism & Light Glacier Clear) ---- */
    .mhh-syn-kw { color: #ff7b72; font-weight: 530; }
    .mhh-syn-ctl { color: #d2a8ff; font-weight: 520; }
    .mhh-syn-fn { color: #82b4ff; }
    .mhh-syn-type { color: #67d8e6; }
    .mhh-syn-self { color: #ffa657; font-style: italic; }
    .mhh-syn-dec { color: #f2c55c; }
    .mhh-syn-str { color: #91dc96; }
    .mhh-syn-doc { color: #7ac998; }
    .mhh-syn-cmt { color: #7d8b9f; font-style: italic; }
    .mhh-syn-num { color: #f4a868; }
    .mhh-syn-prop { color: #9ecbff; }
    .mhh-syn-op { color: #9db0cc; }
    .mhh-syn-tag { color: #7ee787; }
    .mhh-syn-attr { color: #79c0ff; }
    html[data-mhh-theme="light"] .mhh-syn-kw,
    html.light .mhh-syn-kw { color: #cf222e; }
    html[data-mhh-theme="light"] .mhh-syn-ctl,
    html.light .mhh-syn-ctl { color: #8250df; }
    html[data-mhh-theme="light"] .mhh-syn-fn,
    html.light .mhh-syn-fn { color: #6639ba; }
    html[data-mhh-theme="light"] .mhh-syn-type,
    html.light .mhh-syn-type { color: #0550ae; }
    html[data-mhh-theme="light"] .mhh-syn-self,
    html.light .mhh-syn-self { color: #953800; font-style: italic; }
    html[data-mhh-theme="light"] .mhh-syn-dec,
    html.light .mhh-syn-dec { color: #9a6700; }
    html[data-mhh-theme="light"] .mhh-syn-str,
    html.light .mhh-syn-str { color: #116329; }
    html[data-mhh-theme="light"] .mhh-syn-doc,
    html.light .mhh-syn-doc { color: #1a7f37; }
    html[data-mhh-theme="light"] .mhh-syn-cmt,
    html.light .mhh-syn-cmt { color: #5f6c80; font-style: italic; }
    html[data-mhh-theme="light"] .mhh-syn-num,
    html.light .mhh-syn-num { color: #953800; }
    html[data-mhh-theme="light"] .mhh-syn-prop,
    html.light .mhh-syn-prop { color: #0550ae; }
    html[data-mhh-theme="light"] .mhh-syn-op,
    html.light .mhh-syn-op { color: #475569; }
    html[data-mhh-theme="light"] .mhh-syn-tag,
    html.light .mhh-syn-tag { color: #116329; }
    html[data-mhh-theme="light"] .mhh-syn-attr,
    html.light .mhh-syn-attr { color: #0550ae; }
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
      font: 500 11.5px/1 var(--mhh-font-mono);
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
      padding: 14px 28px 26px;
      display: flex;
      flex-direction: column;
      gap: 18px;
      contain: content;
      overscroll-behavior: contain;
    }
    .mhh-ti-turn {
      max-width: 860px;
      width: 100%;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .mhh-ti-turn.is-user {
      align-items: flex-end;
    }
    .mhh-ti-turn.is-user > .mhh-ti-role {
      display: none !important;
    }
    .mhh-ti-role {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 620;
      opacity: 0.68;
      padding: 0 2px;
    }
    .mhh-ti-role .mhh-oem-svg {
      width: 11.5px;
      height: 11.5px;
    }
    /* Symbiotic Liquid Glass & Native Orca Styling */
    .mhh-ti-bubble {
      font-size: 13.4px;
      line-height: 1.66;
      word-break: break-word;
    }
    .mhh-ti-turn.is-assistant .mhh-ti-bubble {
      width: 100%;
      padding: 2px 2px 6px 2px !important;
      border: 0 !important;
      border-radius: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
      white-space: normal;
    }
    .mhh-ti-turn.is-user .mhh-ti-bubble {
      max-width: 80%;
      padding: 10px 15px;
      border-radius: 13px;
      white-space: pre-wrap;
      border: 1px solid rgba(69, 104, 230, 0.3);
      background: linear-gradient(135deg, rgba(69, 104, 230, 0.14), rgba(45, 132, 244, 0.1));
    }
    html.dark .mhh-ti-turn.is-user .mhh-ti-bubble {
      background: linear-gradient(135deg, rgba(58, 86, 168, 0.32), rgba(38, 56, 102, 0.36));
      border-color: rgba(136, 166, 240, 0.28);
    }

    /* Symbiotic Liquid Glass & Native Orca Styling */
    .mhh-md-root {
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .mhh-md-p {
      margin: 0;
      line-height: 1.74;
    }
    .mhh-md-h1, .mhh-md-h2, .mhh-md-h3, .mhh-md-h4 {
      margin: 8px 0 2px;
      font-weight: 680;
      line-height: 1.35;
      letter-spacing: -0.01em;
    }
    .mhh-md-h1 { font-size: 17.5px; }
    .mhh-md-h2 { font-size: 15.5px; }
    .mhh-md-h3 { font-size: 14.2px; }
    .mhh-md-h4 { font-size: 13.4px; }
    .mhh-md-hr {
      width: 100%;
      border: 0;
      border-top: 1px solid var(--mhh-border);
      margin: 6px 0;
    }
    .mhh-md-list {
      margin: 0;
      padding-left: 20px;
      display: flex;
      flex-direction: column;
      gap: 5.5px;
    }
    .mhh-md-list li {
      line-height: 1.74;
    }
    .mhh-md-quote {
      margin: 2px 0;
      padding: 6px 12px;
      border-left: 2.5px solid rgba(132, 164, 242, 0.58);
      background: rgba(132, 164, 242, 0.065);
      border-radius: 0 7px 7px 0;
      color: var(--mhh-fg);
    }
    .mhh-md-code-inline {
      display: inline;
      padding: 1.5px 6px;
      margin: 0 1px;
      border-radius: 5px;
      font: 540 12.1px/1.38 var(--mhh-font-mono);
      color: #9a5b13;
      background: rgba(217, 138, 43, 0.12);
      border: 1px solid rgba(196, 118, 28, 0.22);
    }
    html.dark .mhh-md-code-inline {
      color: #eab975;
      background: rgba(234, 185, 117, 0.135);
      border-color: rgba(234, 185, 117, 0.22);
    }
    .mhh-md-code-inline.is-file-ref {
      cursor: pointer;
      transition: background 110ms ease, border-color 110ms ease;
    }
    .mhh-md-code-inline.is-file-ref:hover {
      background: rgba(234, 185, 117, 0.24);
      border-color: rgba(234, 185, 117, 0.48);
      text-decoration: underline;
    }
    .mhh-md-file-link,
    .mhh-md-ext-link {
      display: inline-flex;
      align-items: center;
      gap: 4.5px;
      padding: 1px 4px;
      margin: 0 1px;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: #2563eb;
      font: 550 13.1px/1.4 var(--mhh-font-sans);
      text-decoration: none;
      vertical-align: baseline;
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    html.dark .mhh-md-file-link,
    html.dark .mhh-md-ext-link {
      color: #63a4ff;
    }
    .mhh-md-file-link:hover,
    .mhh-md-ext-link:hover {
      background: rgba(99, 164, 255, 0.13);
      text-decoration: underline;
      text-underline-offset: 2.5px;
    }
    .mhh-md-code-wrap {
      margin: 6px 0;
      border-radius: 11px;
      overflow: hidden;
      border: 1px solid rgba(128, 146, 180, 0.22);
      background: rgba(15, 23, 42, 0.048);
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    }
    html.dark .mhh-md-code-wrap,
    html[data-mhh-theme="dark"] .mhh-md-code-wrap {
      background: rgba(11, 14, 21, 0.76);
      border-color: rgba(136, 166, 240, 0.17);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.045);
    }
    .mhh-md-code-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 12px;
      border-bottom: 1px solid rgba(128, 146, 180, 0.14);
      font: 600 10.8px/1 var(--mhh-font-mono);
      color: var(--mhh-muted);
      background: rgba(128, 146, 180, 0.065);
    }
    .mhh-md-code-hdr-acts {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .mhh-md-code-copy {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: 1px solid var(--mhh-border);
      background: rgba(255, 255, 255, 0.03);
      color: inherit;
      border-radius: 5.5px;
      padding: 3px 8px;
      font: 560 10.5px/1.2 var(--mhh-font-sans);
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease, border-color 110ms ease, transform 80ms ease;
    }
    .mhh-md-code-copy:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: rgba(136, 166, 240, 0.38);
    }
    .mhh-md-code-copy:active {
      transform: scale(0.96);
    }
    .mhh-ti-code {
      margin: 0;
      padding: 12px 15px;
      font: 12.2px/1.62 var(--mhh-font-mono);
      overflow-x: auto;
      white-space: pre;
      tab-size: 2;
    }
    .mhh-ti-code.is-wrapped {
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* ---- Publication-Grade LaTeX Math, GFM Callouts, Inline Figures & Diagrams (PapersWithCode Aesthetic) ---- */
    .mhh-md-math-inline {
      display: inline-block;
      vertical-align: middle;
      margin: 0 1.5px;
      font-size: 1.03em;
      line-height: 1.35;
      color: var(--mhh-fg);
    }
    .mhh-md-math-inline math,
    .mhh-md-math-block math {
      font-family: "Latin Modern Math", "STIX Two Math", "Cambria Math", "Apple Symbols", "Times New Roman", serif;
      font-size: 1.05em;
    }
    .mhh-md-math-block {
      position: relative;
      margin: 8px 0;
      padding: 13px 18px;
      border-radius: 11px;
      border: 1px solid rgba(136, 166, 240, 0.16);
      background: rgba(136, 166, 240, 0.045);
      overflow-x: auto;
      overflow-y: hidden;
      text-align: center;
      color: var(--mhh-fg);
    }
    html[data-mhh-theme="light"] .mhh-md-math-block,
    html.light .mhh-md-math-block {
      background: rgba(69, 104, 230, 0.038);
      border-color: rgba(74, 96, 148, 0.14);
    }
    .mhh-md-math-block .katex-display {
      margin: 0.15em 0 !important;
    }
    .mhh-md-math-copy {
      position: absolute;
      top: 6px;
      right: 7px;
      opacity: 0;
      padding: 2px 7px;
      border-radius: 5px;
      border: 1px solid var(--mhh-border);
      background: rgba(20, 24, 34, 0.86);
      color: var(--mhh-muted);
      font: 550 9.8px/1.25 var(--mhh-font-sans);
      cursor: pointer;
      transition: opacity 120ms ease, color 110ms ease;
    }
    html[data-mhh-theme="light"] .mhh-md-math-copy,
    html.light .mhh-md-math-copy {
      background: rgba(255, 255, 255, 0.92);
    }
    .mhh-md-math-block:hover .mhh-md-math-copy {
      opacity: 1;
    }
    .mhh-md-math-copy:hover {
      color: var(--mhh-fg);
    }
    .mhh-md-callout {
      margin: 6px 0;
      padding: 9px 13px;
      border-radius: 9px;
      border: 1px solid rgba(136, 166, 240, 0.22);
      border-left: 3px solid #60a5fa;
      background: rgba(59, 130, 246, 0.075);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mhh-md-callout.kind-tip { border-left-color: #34d399; background: rgba(16, 185, 129, 0.075); border-color: rgba(52, 211, 153, 0.22); }
    .mhh-md-callout.kind-important { border-left-color: #a78bfa; background: rgba(167, 139, 250, 0.08); border-color: rgba(167, 139, 250, 0.24); }
    .mhh-md-callout.kind-warning { border-left-color: #fbbf24; background: rgba(245, 158, 11, 0.08); border-color: rgba(251, 191, 36, 0.24); }
    .mhh-md-callout.kind-caution { border-left-color: #f87171; background: rgba(239, 68, 68, 0.08); border-color: rgba(248, 113, 113, 0.24); }
    .mhh-md-callout-title {
      font: 660 11.6px/1.3 var(--mhh-font-sans);
      letter-spacing: 0.01em;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .mhh-md-figure {
      position: relative;
      margin: 8px 0;
      display: inline-flex;
      flex-direction: column;
      max-width: 100%;
      border-radius: 11px;
      overflow: hidden;
      border: 1px solid var(--mhh-border);
      background: rgba(12, 16, 24, 0.44);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16);
    }
    html[data-mhh-theme="light"] .mhh-md-figure,
    html.light .mhh-md-figure {
      background: rgba(248, 250, 255, 0.92);
      box-shadow: 0 4px 14px rgba(15, 23, 42, 0.07);
    }
    .mhh-md-figure img {
      display: block;
      max-width: 100%;
      max-height: 440px;
      width: auto;
      height: auto;
      object-fit: contain;
      cursor: zoom-in;
      transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .mhh-md-figure-bar {
      position: absolute;
      top: 8px;
      right: 8px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      opacity: 0;
      transform: translateY(-2px);
      transition: opacity 130ms ease, transform 130ms ease;
    }
    .mhh-md-figure:hover .mhh-md-figure-bar {
      opacity: 1;
      transform: translateY(0);
    }
    .mhh-md-fig-btn {
      height: 24px;
      padding: 0 8.5px;
      border-radius: 6.5px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: rgba(15, 19, 28, 0.84);
      color: #f4f7ff;
      font: 570 10.8px/1 var(--mhh-font-sans);
      backdrop-filter: blur(8px);
      cursor: pointer;
    }
    .mhh-md-fig-btn:hover {
      background: rgba(37, 99, 235, 0.88);
      border-color: rgba(147, 197, 253, 0.55);
    }
    .mhh-md-figcaption {
      padding: 6px 11px;
      font-size: 11.4px;
      color: var(--mhh-muted);
      border-top: 1px solid var(--mhh-border);
      text-align: center;
    }
    .mhh-md-diagram-stage {
      padding: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow-x: auto;
      background: rgba(13, 17, 25, 0.36);
      cursor: zoom-in;
    }
    html[data-mhh-theme="light"] .mhh-md-diagram-stage,
    html.light .mhh-md-diagram-stage {
      background: rgba(255, 255, 255, 0.82);
    }
    .mhh-md-diagram-stage svg {
      max-width: 100%;
      height: auto;
      display: block;
    }
    .mhh-md-task-chk {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 14px;
      height: 14px;
      margin-right: 6px;
      border-radius: 4px;
      border: 1.4px solid rgba(148, 163, 184, 0.45);
      vertical-align: -2px;
      font-size: 10px;
      color: transparent;
    }
    .mhh-md-task-chk.is-checked {
      background: rgba(59, 130, 246, 0.88);
      border-color: rgba(96, 165, 250, 0.95);
      color: #ffffff;
    }

    /* Screenshot 2 Native Rounded-Square Attachment Gallery Above User Message Bubble */
    .mhh-turn-att-strip {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
      margin: 0 0 8px auto;
      max-width: min(88%, 740px);
    }
    .mhh-turn-att-card {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 68px;
      padding: 6px 11px 6px 9px;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.13);
      background: rgba(20, 24, 33, 0.78);
      color: inherit;
      font: 520 11.4px/1.28 var(--mhh-font-sans);
      cursor: pointer;
      max-width: 220px;
      overflow: hidden;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
      transition: border-color 130ms ease, transform 120ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 130ms ease;
    }
    .mhh-turn-att-card.is-image-tile {
      width: 68px;
      height: 68px;
      padding: 0;
      justify-content: center;
      background: rgba(14, 17, 24, 0.88);
    }
    html[data-mhh-theme="light"] .mhh-turn-att-card,
    html.light .mhh-turn-att-card {
      background: rgba(255, 255, 255, 0.94);
      border-color: rgba(15, 23, 42, 0.12);
      box-shadow: 0 3px 10px rgba(15, 23, 42, 0.08);
    }
    .mhh-turn-att-card:hover {
      border-color: rgba(147, 197, 253, 0.56);
      transform: translateY(-1.5px);
      box-shadow: 0 7px 18px rgba(0, 0, 0, 0.3);
    }
    .mhh-turn-att-thumb {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: cover;
      flex-shrink: 0;
    }
    .mhh-turn-att-card.is-image-tile .mhh-ti-att-act-btn {
      position: absolute;
      top: 4px;
      right: 4px;
      width: 20px;
      height: 20px;
      padding: 0;
      border-radius: 6px;
      background: rgba(15, 19, 28, 0.78);
      color: #f8fafc;
      border: 1px solid rgba(255, 255, 255, 0.18);
      opacity: 0;
      transition: opacity 110ms ease;
    }
    .mhh-turn-att-card.is-image-tile:hover .mhh-ti-att-act-btn {
      opacity: 1;
    }

    /* Floating Jump-to-Latest Pill (PapersWithCode 1:1 Smooth Navigation) */
    .mhh-ti-jump-latest {
      position: absolute;
      left: 50%;
      top: -36px;
      transform: translateX(-50%);
      z-index: 52;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 27px;
      padding: 0 12px;
      border-radius: 999px;
      border: 1px solid rgba(136, 166, 240, 0.34);
      background: rgba(22, 27, 38, 0.92);
      color: #e6efff;
      font: 590 11.4px/1 var(--mhh-font-sans);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.34);
      backdrop-filter: blur(12px);
      cursor: pointer;
      animation: mhhCrispPopIn 130ms cubic-bezier(0.22, 1, 0.36, 1);
      transition: background 110ms ease, border-color 110ms ease, transform 100ms ease;
    }
    html[data-mhh-theme="light"] .mhh-ti-jump-latest,
    html.light .mhh-ti-jump-latest {
      background: rgba(255, 255, 255, 0.96);
      color: #1e3a8a;
      border-color: rgba(59, 130, 246, 0.32);
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
    }
    .mhh-ti-jump-latest:hover {
      border-color: rgba(96, 165, 250, 0.68);
      transform: translateX(-50%) translateY(-1px);
    }
    .mhh-ti-jump-latest[hidden] {
      display: none !important;
    }

    @keyframes mhhCrispPopIn {
      from {
        opacity: 0;
        transform: scale(0.968) translateY(3px);
      }
      to {
        opacity: 1;
        transform: scale(1) translateY(0);
      }
    }
    .mhh-md-table-wrap {
      overflow-x: auto;
      margin: 4px 0;
      border-radius: 8px;
      border: 1px solid var(--mhh-border);
    }
    .mhh-md-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.2px;
    }
    .mhh-md-table th,
    .mhh-md-table td {
      padding: 6.5px 10px;
      border-bottom: 1px solid var(--mhh-border);
      text-align: left;
    }
    .mhh-md-table th {
      font-weight: 640;
      background: rgba(128, 146, 180, 0.08);
    }
    .mhh-md-table tr:last-child td {
      border-bottom: 0;
    }
    .mhh-top-img-stage {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 8px;
      border-radius: 10px;
      background: rgba(10, 14, 22, 0.48);
      border: 1px solid var(--mhh-border);
      overflow: auto;
      max-height: 62vh;
    }
    html.light .mhh-top-img-stage {
      background: rgba(15, 23, 42, 0.05);
    }
    .mhh-top-img-stage img {
      max-width: 100%;
      max-height: 58vh;
      object-fit: contain;
      border-radius: 6px;
      display: block;
    }
    /* Obsidian Prism Styling for Native Orca Structured Chat Reasoning & In-Session Chain-of-Thought (.mhh-ti-cot) */
    [data-app-page-column] [class*="group/reasoning"] {
      color: var(--mhh-muted);
      transition: color 120ms ease;
    }
    [data-app-page-column] [class*="group/reasoning"]:hover {
      color: var(--mhh-fg);
    }
    /* Anti-clipping CJK typography guard in Right Sidebar top headers (vertical headroom without breaking .truncate or .line-clamp-*) */
    [data-right-sidebar-panel] .truncate {
      line-height: 1.48 !important;
      padding-top: 1px !important;
    }
    [data-right-sidebar-panel] h1,
    [data-right-sidebar-panel] h2,
    [data-right-sidebar-panel] h3,
    [data-right-sidebar-panel] [class*="@container/ai-vault"] > :first-child .font-semibold {
      line-height: 1.48 !important;
      padding-top: 1.5px !important;
    }

    .mhh-ti-cot {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin: 1px 0 4px;
    }
    .mhh-ti-cot-summary {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      width: fit-content;
      max-width: 100%;
      padding: 2.5px 7px 2.5px 2px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--mhh-muted);
      font: 440 12px/1.38 var(--mhh-font-sans);
      cursor: pointer;
      transition: color 120ms ease, background 120ms ease;
    }
    .mhh-ti-cot-summary:hover {
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.075);
    }
    .mhh-ti-cot.is-live .mhh-ti-cot-summary {
      color: color-mix(in srgb, var(--mhh-fg) 84%, var(--mhh-muted));
    }
    .mhh-ti-cot-chev {
      font-size: 9.5px;
      opacity: 0.62;
      transition: transform 140ms ease;
      display: inline-block;
    }
    .mhh-ti-cot.is-expanded .mhh-ti-cot-chev {
      transform: rotate(90deg);
    }
    .mhh-ti-cot-body {
      margin-left: 5px;
      padding: 4px 6px 5px 12px;
      border-left: 1.5px solid rgba(148, 163, 184, 0.24);
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 320px;
      overflow-y: auto;
      scrollbar-width: thin;
      color: var(--mhh-muted);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.62;
    }
    html[data-mhh-theme="light"] .mhh-ti-cot-body,
    html.light .mhh-ti-cot-body {
      border-left-color: rgba(100, 116, 139, 0.24);
    }
    .mhh-ti-cot-body.is-dual-layout {
      max-height: none;
      overflow: visible;
      padding-right: 2px;
    }
    .mhh-ti-cot-body[hidden] {
      display: none !important;
    }
    .mhh-ti-cot-dual {
      display: grid;
      grid-template-columns: minmax(0, 1.42fr) minmax(220px, 0.92fr);
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 680px) {
      .mhh-ti-cot-dual {
        grid-template-columns: minmax(0, 1fr);
      }
    }
    .mhh-ti-cot-col {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 290px;
      overflow-y: auto;
      scrollbar-width: thin;
      padding: 2px 2px;
      border-radius: 0;
      border: 0;
      background: transparent;
    }
    .mhh-ti-cot-dual > .mhh-ti-cot-col + .mhh-ti-cot-col {
      padding-left: 12px;
      border-left: 1px solid var(--mhh-border);
    }
    .mhh-ti-cot-col-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font: 560 10.6px/1.3 var(--mhh-font-sans);
      color: color-mix(in srgb, var(--mhh-fg) 72%, var(--mhh-muted));
      letter-spacing: 0.01em;
      padding-bottom: 3px;
      border-bottom: 1px solid var(--mhh-border);
      flex-shrink: 0;
    }
    .mhh-ti-cot-plan-box {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 3px 0 5px;
      border-radius: 0;
      background: transparent;
      border: 0;
      border-bottom: 1px solid var(--mhh-border);
    }
    .mhh-ti-cot-edit-list {
      display: flex;
      flex-direction: column;
      gap: 1.5px;
    }
    .mhh-ti-cot-edit-row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 7px;
      padding: 3px 6px;
      border-radius: 5px;
      border: 0;
      background: transparent;
      color: var(--mhh-fg);
      font: 480 11.2px/1.3 var(--mhh-font-mono);
      cursor: pointer;
      text-align: left;
      transition: background 110ms ease;
    }
    .mhh-ti-cot-edit-row:hover {
      background: var(--mhh-hover);
    }
    .mhh-ti-cot-edit-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
    }
    .mhh-ti-cot-edit-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-ti-cot-edit-stat {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
    }
    .mhh-ti-cot-add { color: #22c55e; font-weight: 560; }
    .mhh-ti-cot-del { color: #ef4444; font-weight: 560; }
    html.light .mhh-ti-cot-add { color: #15803d; }
    html.light .mhh-ti-cot-del { color: #dc2626; }
    .mhh-ti-cot-trace-details {
      margin-top: 2px;
    }
    .mhh-ti-cot-trace-details > summary {
      list-style: none;
      cursor: pointer;
      user-select: none;
      font: 470 10.8px/1.4 var(--mhh-font-sans);
      color: var(--mhh-muted);
      padding: 2px 2px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .mhh-ti-cot-trace-details > summary::-webkit-details-marker {
      display: none;
    }
    .mhh-ti-cot-trace-details > summary:hover {
      color: var(--mhh-fg);
    }
    .mhh-ti-cot-shimmer {
      font-size: 11.6px;
      color: var(--mhh-muted);
      opacity: 0.82;
      font-style: italic;
    }

    /* Just-in-Time Progressive Turn File-Changes Capsule & Mini Review Trigger */
    .mhh-ti-cot-hdr-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .mhh-ti-cot-diff-pill {
      display: inline-flex;
      align-items: center;
      gap: 5.5px;
      height: 21px;
      padding: 0 8.5px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(148, 163, 184, 0.06);
      color: color-mix(in srgb, var(--mhh-fg) 84%, var(--mhh-muted));
      font: 500 11px/1 var(--mhh-font-sans);
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
    }
    html[data-mhh-theme="light"] .mhh-ti-cot-diff-pill,
    html.light .mhh-ti-cot-diff-pill {
      background: rgba(248, 250, 253, 0.94);
      border-color: rgba(15, 23, 42, 0.12);
    }
    .mhh-ti-cot-diff-pill:hover,
    .mhh-ti-cot-diff-pill.is-hover-open {
      color: var(--mhh-fg);
      border-color: rgba(96, 165, 250, 0.44);
      background: rgba(96, 165, 250, 0.11);
    }
    .mhh-ti-cot.is-expanded .mhh-ti-cot-diff-pill {
      display: none !important;
    }
    .mhh-ti-cot-col-hdr-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .mhh-ti-cot-review-mini {
      display: inline-flex;
      align-items: center;
      gap: 3.5px;
      height: 18px;
      padding: 0 6.5px;
      border-radius: 5px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(255, 255, 255, 0.055);
      color: var(--mhh-fg);
      font: 520 10.2px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: background 110ms ease, border-color 110ms ease;
    }
    html[data-mhh-theme="light"] .mhh-ti-cot-review-mini,
    html.light .mhh-ti-cot-review-mini {
      background: #ffffff;
      border-color: rgba(15, 23, 42, 0.14);
    }
    .mhh-ti-cot-review-mini:hover {
      border-color: rgba(96, 165, 250, 0.48);
      background: rgba(96, 165, 250, 0.12);
    }

    /* Hover Copy & Reuse Message Action Bar Under User & Assistant Turns (Screenshot 2) */
    .mhh-ti-turn-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-height: 22px;
      margin-top: -1px;
      opacity: 0;
      pointer-events: none;
      transform: translateY(-1px);
      transition: opacity 130ms ease, transform 130ms ease;
    }
    .mhh-ti-turn.is-user .mhh-ti-turn-actions {
      justify-content: flex-end;
      padding-right: 3px;
    }
    .mhh-ti-turn.is-assistant .mhh-ti-turn-actions {
      justify-content: flex-start;
      padding-left: 2px;
    }
    .mhh-ti-turn:hover .mhh-ti-turn-actions,
    .mhh-ti-turn:focus-within .mhh-ti-turn-actions,
    .mhh-ti-turn-actions.is-copied {
      opacity: 1;
      pointer-events: auto;
      transform: translateY(0);
    }
    .mhh-ti-msg-act-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 22px;
      padding: 0 6.5px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      font: 480 11px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: color 110ms ease, background 110ms ease, border-color 110ms ease;
    }
    .mhh-ti-msg-act-btn:hover {
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.12);
      border-color: rgba(148, 163, 184, 0.18);
    }
    .mhh-ti-msg-act-btn.is-copied {
      color: #22c55e;
    }
    html.light .mhh-ti-msg-act-btn.is-copied {
      color: #15803d;
    }
    .mhh-ti-cot-step {
      margin: 0;
      word-break: break-word;
      font-weight: 400;
    }
    .mhh-ti-cot-step p {
      margin: 2px 0;
      font-weight: 400;
    }
    .mhh-ti-cot-step ul,
    .mhh-ti-cot-step ol {
      margin: 2px 0 3px;
      padding-left: 17px;
    }
    .mhh-ti-cot-step li {
      margin: 1.5px 0;
    }
    .mhh-ti-cot-step strong,
    .mhh-ti-cot-step b,
    .mhh-ti-cot-step h1,
    .mhh-ti-cot-step h2,
    .mhh-ti-cot-step h3,
    .mhh-ti-cot-step h4 {
      font-weight: 510;
      font-size: 12px;
      color: color-mix(in srgb, var(--mhh-fg) 76%, var(--mhh-muted));
      margin: 3px 0 1px;
    }
    .mhh-ti-cot-step code {
      font-size: 11px;
      padding: 1px 4.5px;
      border-radius: 4px;
      background: rgba(148, 163, 184, 0.1);
      color: color-mix(in srgb, var(--mhh-fg) 80%, var(--mhh-muted));
    }
    .mhh-ti-cot-tools {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding-top: 1px;
    }
    .mhh-ti-cot-tool {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 18px;
      padding: 0 4px;
      border-radius: 4px;
      border: 0;
      background: transparent;
      color: var(--mhh-muted);
      font: 460 10.6px/1 var(--mhh-font-mono);
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    button.mhh-ti-cot-tool {
      cursor: pointer;
      transition: color 110ms ease, background 110ms ease;
    }
    button.mhh-ti-cot-tool:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }

    /* Whisper-quiet minimal native frontier status line (replaces bulky boxed SaaS card in Screenshot B1) */
    .mhh-ti-live-hud {
      max-width: 820px;
      width: 100%;
      margin: 0 auto;
      padding: 3px 4px 4px;
      border: 0;
      border-radius: 0;
      background: transparent;
      display: flex;
      flex-direction: column;
      gap: 3px;
      flex-shrink: 0;
      box-sizing: border-box;
    }
    .mhh-ti-live-hud[hidden] {
      display: none !important;
    }
    .mhh-ti-live-top {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 11.4px;
      color: var(--mhh-muted);
      min-width: 0;
    }
    .mhh-ti-live-pill {
      display: inline-flex;
      align-items: center;
      gap: 5.5px;
      height: 18px;
      padding: 0;
      background: transparent;
      color: color-mix(in srgb, var(--mhh-fg) 80%, var(--mhh-muted));
      font-size: 11.4px;
      font-weight: 460;
      white-space: nowrap;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      flex-shrink: 1;
    }
    .mhh-ti-live-pill > span:last-child {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-ti-live-meta {
      font: 430 10.8px/1.25 var(--mhh-font-mono);
      color: var(--mhh-muted);
      opacity: 0.84;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mhh-ti-live-steps {
      display: flex;
      flex-direction: column;
      gap: 2.5px;
      padding-left: 11px;
      font-size: 11.4px;
      font-weight: 420;
    }
    .mhh-ti-live-step {
      display: flex;
      align-items: center;
      gap: 6px;
      color: var(--mhh-muted);
      font-weight: 420;
      min-width: 0;
    }
    .mhh-ti-live-step.is-done {
      opacity: 0.68;
    }
    .mhh-ti-live-step.is-active,
    .mhh-ti-live-step.is-running {
      color: color-mix(in srgb, var(--mhh-fg) 86%, var(--mhh-muted));
      font-weight: 470;
    }

    /* Floating Liquid-Glass Turn Diff Hover Preview Card (anchored inside #mhh-orca-thread-inspector) */
    #mhh-orca-turn-diff-hover-card {
      position: absolute;
      width: 286px;
      max-width: calc(100% - 24px);
      max-height: 248px;
      overflow-y: auto;
      scrollbar-width: thin;
      z-index: 90;
      padding: 8px;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(22, 26, 34, 0.94);
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(26px) saturate(165%);
      -webkit-backdrop-filter: blur(26px) saturate(165%);
      color: var(--mhh-fg);
      display: flex;
      flex-direction: column;
      gap: 6px;
      box-sizing: border-box;
    }
    html[data-mhh-theme="light"] #mhh-orca-turn-diff-hover-card,
    html.light #mhh-orca-turn-diff-hover-card {
      background: rgba(252, 253, 255, 0.96);
      border-color: rgba(15, 23, 42, 0.12);
      box-shadow: 0 16px 38px rgba(15, 23, 42, 0.14), 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    #mhh-orca-turn-diff-hover-card[hidden] {
      display: none !important;
    }
    .mhh-tdh-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 1px 3px 5px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      font: 540 11px/1.25 var(--mhh-font-sans);
      color: color-mix(in srgb, var(--mhh-fg) 80%, var(--mhh-muted));
    }
    .mhh-tdh-hdr-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .mhh-tdh-list {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    /* In-Session Papers with Code Closed-Loop Study Chip */
    .mhh-pwc-suggest-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 10px;
      margin-bottom: 5px;
      border-radius: 9px;
      border: 1px solid rgba(130, 160, 234, 0.24);
      background: rgba(130, 160, 234, 0.08);
      font-size: 11.5px;
      color: var(--mhh-fg);
    }
    .mhh-pwc-suggest-bar[hidden] { display: none !important; }
    .mhh-pwc-go-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 22px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid rgba(130, 160, 234, 0.36);
      background: rgba(130, 160, 234, 0.16);
      color: var(--mhh-fg);
      font: 500 11.2px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
    }
    .mhh-pwc-go-btn:hover {
      background: rgba(130, 160, 234, 0.26);
    }
    .mhh-chk-svg {
      width: 13.5px;
      height: 13.5px;
      display: block;
      flex-shrink: 0;
    }
    .mhh-chk-svg.is-in-progress .c-dot {
      transform-box: fill-box;
      transform-origin: center;
      animation: mhhFourDotOrbit 1.28s ease-in-out infinite;
    }
    .mhh-chk-svg.is-in-progress .c-dot.d1 { animation-delay: 0s; }
    .mhh-chk-svg.is-in-progress .c-dot.d2 { animation-delay: 0.32s; }
    .mhh-chk-svg.is-in-progress .c-dot.d3 { animation-delay: 0.64s; }
    .mhh-chk-svg.is-in-progress .c-dot.d4 { animation-delay: 0.96s; }
    @keyframes mhhFourDotOrbit {
      0%, 100% { opacity: 0.32; transform: scale(0.84); }
      45% { opacity: 1; transform: scale(1.14); }
    }

    /* Whole-Center-Stage Fuzzy Drop Zone Halo (recognizes file/folder drops anywhere in the chat workspace) */
    #mhh-orca-stage-drop-halo {
      position: absolute;
      inset: 10px;
      z-index: 48;
      pointer-events: none;
      border-radius: 14px;
      border: 1.5px dashed rgba(99, 164, 255, 0.76);
      background: rgba(37, 99, 235, 0.08);
      backdrop-filter: blur(3px);
      -webkit-backdrop-filter: blur(3px);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #mhh-orca-stage-drop-halo[hidden] {
      display: none !important;
    }

    /* Symbiotic Persistent Bottom-Left AppRail Buttons (1:1 identical to Orca QH rail buttons so revealCurrent & workspaceBoard never vanish on other rail tabs) */
    nav [role="toolbar"] button[data-mhh-rail-proxy] {
      display: flex;
      width: 28px;
      height: 28px;
      flex-shrink: 0;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--orca-muted-foreground, var(--mhh-muted));
      cursor: pointer;
      outline: none;
      transition: background-color 130ms ease, color 130ms ease;
    }
    nav [role="toolbar"] button[data-mhh-rail-proxy] > svg {
      opacity: 0.8;
      transition: opacity 130ms ease;
      pointer-events: none;
    }
    nav [role="toolbar"] button[data-mhh-rail-proxy]:hover {
      background: rgba(128, 138, 160, 0.11);
      color: var(--mhh-fg);
    }
    nav [role="toolbar"] button[data-mhh-rail-proxy]:hover > svg,
    nav [role="toolbar"] button[data-mhh-rail-proxy][aria-pressed="true"] > svg {
      opacity: 1;
    }
    nav [role="toolbar"] button[data-mhh-rail-proxy][aria-pressed="true"] {
      background: rgba(128, 138, 160, 0.16);
      color: var(--mhh-fg);
    }
    .mhh-stage-drop-pill {
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(18, 24, 36, 0.92);
      border: 1px solid rgba(136, 166, 240, 0.42);
      color: #e6efff;
      font: 600 12px/1.3 var(--mhh-font-sans);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.36);
    }
    html.light .mhh-stage-drop-pill {
      background: rgba(255, 255, 255, 0.95);
      border-color: rgba(59, 130, 246, 0.38);
      color: #1e3a8a;
      box-shadow: 0 10px 24px rgba(15, 23, 42, 0.12);
    }

    /* Codex-Parity Enlarged Composer (Spacious Input Canvas + Rich Thumbnail Attachment Cards + Instant Copy & In-Page Lightbox Preview) */
    .mhh-ti-composer {
      position: relative;
      padding: 8px 22px 15px;
      background: transparent;
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
    }
    .mhh-ti-card {
      position: relative;
      max-width: 860px;
      width: 100%;
      margin: 0 auto;
      border-radius: 14px;
      border: 1px solid var(--mhh-border);
      background: var(--mhh-card-bg);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
      display: flex;
      flex-direction: column;
      transition: border-color 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms cubic-bezier(0.22, 1, 0.36, 1), background 130ms ease;
    }
    .mhh-ti-card:focus-within {
      border-color: rgba(96, 152, 250, 0.52);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18), 0 0 0 2px rgba(88, 144, 248, 0.12);
    }
    .mhh-ti-card.is-file-drop-over {
      border-color: rgba(99, 164, 255, 0.94) !important;
      background: rgba(59, 130, 246, 0.11) !important;
    }
    /* Floating Top-of-Composer Context Strip: Worktree Selector + Local/Cloud Runtime Target (flat, borderless at rest) */
    .mhh-ti-card-top-strip {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 12px 0;
      flex-wrap: nowrap;
    }
    .mhh-ti-top-pill {
      height: 21px;
      padding: 0 6.5px;
      border-radius: 5px;
      border: 0;
      background: transparent;
      box-shadow: none;
      color: var(--mhh-muted);
      font: 510 11.2px/1 var(--mhh-font-sans);
      display: inline-flex;
      align-items: center;
      gap: 5px;
      max-width: 250px;
      min-width: 0;
      white-space: nowrap;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;
    }
    .mhh-ti-top-pill:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-ti-top-pill svg {
      width: 11.5px;
      height: 11.5px;
      display: block;
      flex-shrink: 0;
      opacity: 0.88;
    }
    .mhh-ti-top-pill > span:not(.mhh-ti-quiet-caret) {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-ti-top-pill.is-worktree-linked {
      color: #93c5fd;
      border-color: rgba(96, 165, 250, 0.32);
      background: rgba(59, 130, 246, 0.095);
    }
    html[data-mhh-theme="light"] .mhh-ti-top-pill.is-worktree-linked,
    html.light .mhh-ti-top-pill.is-worktree-linked {
      color: #1d4ed8;
      border-color: rgba(37, 99, 235, 0.28);
      background: rgba(37, 99, 235, 0.07);
    }
    .mhh-ti-top-pill.is-cloud-mode {
      color: #60a5fa;
      border-color: rgba(96, 165, 250, 0.34);
      background: rgba(59, 130, 246, 0.11);
    }
    html[data-mhh-theme="light"] .mhh-ti-top-pill.is-cloud-mode,
    html.light .mhh-ti-top-pill.is-cloud-mode {
      color: #2563eb;
    }
    .mhh-ti-attachments {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 8px 14px 2px;
    }
    .mhh-ti-attachments[hidden] {
      display: none !important;
    }
    .mhh-ti-att-chip {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 9px;
      min-height: 44px;
      padding: 4px 10px 4px 6px;
      border-radius: 11px;
      border: 1px solid var(--mhh-border);
      background: rgba(128, 146, 180, 0.105);
      font: 560 11.8px/1.25 var(--mhh-font-sans);
      max-width: 280px;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease, transform 100ms ease, box-shadow 120ms ease;
    }
    .mhh-ti-att-chip:hover {
      border-color: rgba(99, 164, 255, 0.54);
      background: rgba(99, 164, 255, 0.14);
      box-shadow: 0 3px 10px rgba(0, 0, 0, 0.14);
    }
    .mhh-ti-att-chip.is-img {
      width: 64px;
      height: 64px;
      min-height: 64px;
      padding: 0;
      border-radius: 12px;
      overflow: visible;
      justify-content: center;
      background: rgba(14, 17, 24, 0.88);
    }
    .mhh-ti-att-img-frame {
      width: 100%;
      height: 100%;
      border-radius: 11px;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(14, 17, 24, 0.88);
    }
    .mhh-ti-att-chip.is-img .mhh-ti-att-thumb {
      width: 100%;
      height: 100%;
      border-radius: 0;
      border: 0;
      display: block;
    }
    .mhh-ti-att-chip.is-img .mhh-ti-att-meta {
      display: none;
    }
    .mhh-ti-att-chip.is-img .mhh-ti-att-acts {
      position: absolute;
      top: -6px;
      right: -6px;
      z-index: 3;
      gap: 2px;
      background: rgba(15, 19, 28, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
      border-radius: 8px;
      padding: 1px 2px;
      opacity: 0;
      transition: opacity 110ms ease;
    }
    html.light .mhh-ti-att-chip.is-img .mhh-ti-att-acts {
      background: rgba(255, 255, 255, 0.96);
      border-color: rgba(15, 23, 42, 0.14);
      box-shadow: 0 4px 10px rgba(15, 23, 42, 0.14);
    }
    .mhh-ti-att-chip.is-img:hover .mhh-ti-att-acts {
      opacity: 1;
    }
    .mhh-ti-att-thumb {
      width: 36px;
      height: 36px;
      border-radius: 7.5px;
      object-fit: cover;
      flex-shrink: 0;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(0, 0, 0, 0.18);
    }
    .mhh-ti-att-icon-box {
      width: 32px;
      height: 32px;
      border-radius: 7.5px;
      background: rgba(136, 166, 240, 0.12);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mhh-ti-att-meta {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .mhh-ti-att-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 590;
    }
    .mhh-ti-att-sub {
      font-size: 10px;
      color: var(--mhh-muted);
      opacity: 0.85;
      white-space: nowrap;
    }
    .mhh-ti-att-acts {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
    }
    .mhh-ti-att-act-btn,
    .mhh-ti-att-rm {
      width: 22px;
      height: 22px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--mhh-muted);
      font-size: 13px;
      line-height: 1;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 100ms ease, color 100ms ease;
    }
    .mhh-ti-att-act-btn:hover,
    .mhh-ti-att-rm:hover {
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.18);
    }
    .mhh-ti-plus-menu {
      position: absolute;
      left: 12px;
      bottom: 46px;
      z-index: 65;
      min-width: 192px;
      padding: 5px;
      border-radius: 11px;
      border: 1px solid var(--mhh-border);
      background: rgba(24, 28, 37, 0.98);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.4);
      display: flex;
      flex-direction: column;
      gap: 2px;
      animation: mhhCrispPopIn 125ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    html.light .mhh-ti-plus-menu {
      background: rgba(255, 255, 255, 0.98);
      box-shadow: 0 10px 24px rgba(15, 23, 42, 0.12);
    }
    .mhh-ti-plus-menu[hidden] {
      display: none !important;
    }
    .mhh-ti-plus-opt {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 9px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--mhh-fg);
      font: 540 11.6px/1.2 var(--mhh-font-sans);
      cursor: pointer;
      text-align: left;
    }
    .mhh-ti-plus-opt:hover {
      background: var(--mhh-hover);
    }

    /* Single Unified Model + Animated Luminous Effort Track + Icon-Only Cross-Vendor Relay Popover */
    .mhh-composer-model-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 26px;
      padding: 0 8.5px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-fg);
      font: 550 12px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      transition: background 110ms ease, border-color 110ms ease;
    }
    .mhh-composer-model-pill:hover,
    .mhh-composer-model-pill.is-open {
      background: rgba(255, 255, 255, 0.065);
      border-color: rgba(255, 255, 255, 0.09);
    }
    html[data-mhh-theme="light"] .mhh-composer-model-pill:hover,
    html[data-mhh-theme="light"] .mhh-composer-model-pill.is-open,
    html.light .mhh-composer-model-pill:hover,
    html.light .mhh-composer-model-pill.is-open {
      background: rgba(15, 23, 42, 0.055);
      border-color: rgba(74, 96, 148, 0.18);
    }
    .mhh-cmp-icon {
      width: 13.5px;
      height: 13.5px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mhh-cmp-icon .mhh-oem-svg {
      width: 13.5px;
      height: 13.5px;
      display: block;
    }
    .mhh-cmp-dots {
      display: inline-flex;
      align-items: center;
      gap: 2.5px;
      margin-left: 1px;
    }
    .mhh-cmp-dot {
      width: 3.5px;
      height: 3.5px;
      border-radius: 50%;
      background: rgba(148, 163, 184, 0.32);
      transition: background 140ms ease, box-shadow 140ms ease;
    }
    .mhh-cmp-dot.is-lit {
      background: #93c5fd;
      box-shadow: 0 0 5px rgba(96, 165, 250, 0.65);
    }
    html[data-mhh-theme="light"] .mhh-cmp-dot.is-lit,
    html.light .mhh-cmp-dot.is-lit {
      background: #3b82f6;
      box-shadow: 0 0 4px rgba(59, 130, 246, 0.45);
    }
    .mhh-cmp-handoff-tag {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      border-radius: 5px;
      background: rgba(52, 211, 153, 0.16);
      color: #34d399;
    }
    html[data-mhh-theme="light"] .mhh-cmp-handoff-tag,
    html.light .mhh-cmp-handoff-tag {
      background: rgba(16, 163, 127, 0.12);
      color: #059669;
    }
    .mhh-cmp-caret {
      color: var(--mhh-muted);
      opacity: 0.72;
      font-size: 10.5px;
      margin-left: 1px;
    }

    #mhh-orca-model-effort-popover {
      position: fixed;
      z-index: 10006;
      width: 256px;
      padding: 8px 9px;
      border-radius: 13px;
      border: 1px solid rgba(255, 255, 255, 0.115);
      background: rgba(24, 27, 34, 0.97);
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.088);
      backdrop-filter: blur(22px) saturate(165%);
      -webkit-backdrop-filter: blur(22px) saturate(165%);
      color: var(--mhh-fg);
      font-family: var(--mhh-font-sans);
      display: flex;
      flex-direction: column;
      gap: 7px;
      box-sizing: border-box;
      animation: mhhCrispPopIn 125ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    html[data-mhh-theme="light"] #mhh-orca-model-effort-popover,
    html.light #mhh-orca-model-effort-popover {
      background: rgba(252, 253, 255, 0.98);
      border-color: rgba(74, 96, 148, 0.19);
      box-shadow: 0 16px 38px rgba(15, 23, 42, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.98);
    }
    #mhh-orca-model-effort-popover[hidden] {
      display: none !important;
    }
    .mhh-mep-body {
      display: grid;
      grid-template-columns: 32px 1fr;
      gap: 6px;
      align-items: stretch;
    }
    /* Balanced Full-Height Left Vertical Vendor Icon Rail (Pure Icons, Hairline Divider, Zero Floating Void) */
    .mhh-mep-vendors {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 2px 5px 2px 0;
      border: 0;
      border-right: 1px solid var(--mhh-border);
      border-radius: 0;
      background: transparent;
    }
    .mhh-mep-vendor-btn {
      position: relative;
      width: 27px;
      height: 27px;
      border: 0;
      border-radius: 7.5px;
      background: transparent;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 120ms ease, box-shadow 120ms ease, transform 100ms ease;
    }
    .mhh-mep-vendor-fast-pip {
      position: absolute;
      right: 2px;
      top: 2px;
      width: 4.5px;
      height: 4.5px;
      border-radius: 50%;
      background: #fbbf24;
      box-shadow: 0 0 5px rgba(251, 191, 36, 0.85);
      pointer-events: none;
    }
    .mhh-mep-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      height: 22px;
      padding: 0 4px 2px 6px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);
      margin-bottom: 2px;
    }
    .mhh-mep-vendor-title {
      font: 640 10.6px/1 var(--mhh-font-sans);
      letter-spacing: 0.02em;
      color: var(--mhh-muted);
      white-space: nowrap;
    }
    .mhh-mep-fast-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      height: 19px;
      padding: 0 6.5px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.2);
      background: rgba(148, 163, 184, 0.06);
      color: var(--mhh-muted);
      font: 600 10px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
    }
    .mhh-mep-fast-btn:hover {
      color: var(--mhh-fg);
      border-color: rgba(251, 191, 36, 0.42);
    }
    .mhh-mep-fast-btn.is-active {
      color: #fde68a;
      border-color: rgba(251, 191, 36, 0.56);
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.22), rgba(251, 191, 36, 0.1));
      box-shadow: 0 0 10px rgba(245, 158, 11, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.12);
    }
    html[data-mhh-theme="light"] .mhh-mep-fast-btn.is-active,
    html.light .mhh-mep-fast-btn.is-active {
      color: #b45309;
      border-color: rgba(217, 119, 6, 0.44);
      background: linear-gradient(135deg, rgba(251, 191, 36, 0.24), rgba(254, 243, 199, 0.72));
      box-shadow: 0 1px 4px rgba(217, 119, 6, 0.14);
    }
    .mhh-mep-model-right {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .mhh-mep-model-tag {
      font: 520 9.8px/1 var(--mhh-font-sans);
      color: var(--mhh-muted);
      opacity: 0.72;
      white-space: nowrap;
    }
    .mhh-mep-model-row.is-active .mhh-mep-model-tag {
      opacity: 0.92;
      color: var(--mhh-fg);
    }
    .mhh-mep-effort-lbl {
      min-width: 24px;
      text-align: center;
      font: 620 10px/1 var(--mhh-font-sans);
      color: var(--mhh-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mhh-cmp-fast-bolt {
      display: inline-flex;
      align-items: center;
      color: #fbbf24;
      font-size: 10.5px;
      line-height: 1;
      margin-left: -1px;
    }
    html[data-mhh-theme="light"] .mhh-cmp-fast-bolt,
    html.light .mhh-cmp-fast-bolt {
      color: #d97706;
    }
    .mhh-top-md-reader {
      max-height: 62vh;
      overflow-y: auto;
      padding: 12px 16px;
      border-radius: 10px;
      border: 1px solid var(--mhh-border);
      background: rgba(14, 18, 26, 0.42);
      font-size: 13px;
      line-height: 1.65;
    }
    html[data-mhh-theme="light"] .mhh-top-md-reader,
    html.light .mhh-top-md-reader {
      background: rgba(255, 255, 255, 0.86);
    }
    .mhh-mep-vendor-btn .mhh-oem-svg {
      width: 14.5px;
      height: 14.5px;
      display: block;
    }
    .mhh-mep-vendor-btn:hover {
      background: rgba(255, 255, 255, 0.065);
      transform: scale(1.04);
    }
    html[data-mhh-theme="light"] .mhh-mep-vendor-btn:hover,
    html.light .mhh-mep-vendor-btn:hover {
      background: rgba(15, 23, 42, 0.055);
    }
    .mhh-mep-vendor-btn.is-active {
      background: rgba(255, 255, 255, 0.125);
      box-shadow: 0 1px 2.5px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }
    html[data-mhh-theme="light"] .mhh-mep-vendor-btn.is-active,
    html.light .mhh-mep-vendor-btn.is-active {
      background: rgba(69, 104, 230, 0.11);
      box-shadow: 0 1px 2.5px rgba(15, 23, 42, 0.08);
    }
    .mhh-mep-models {
      display: flex;
      flex-direction: column;
      gap: 1.5px;
      min-width: 0;
    }
    .mhh-mep-model-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      height: 27px;
      padding: 0 7.5px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--mhh-fg);
      font: 530 11.8px/1 var(--mhh-font-sans);
      cursor: pointer;
      text-align: left;
      transition: background 110ms ease, color 110ms ease;
    }
    .mhh-mep-model-row:hover {
      background: var(--mhh-hover);
    }
    .mhh-mep-model-row.is-active {
      background: rgba(99, 164, 255, 0.13);
      font-weight: 620;
    }
    html[data-mhh-theme="light"] .mhh-mep-model-row.is-active,
    html.light .mhh-mep-model-row.is-active {
      background: rgba(59, 130, 246, 0.11);
    }
    .mhh-mep-model-dot {
      width: 5.5px;
      height: 5.5px;
      border-radius: 50%;
      background: var(--mhh-dot-bg);
      box-shadow: var(--mhh-dot-glow-strong);
      flex-shrink: 0;
    }

    /* Shell-less Claude-Code-Style Thick Segmented Glowing Thinking-Effort Bar + Icon-Only Relay Button */
    .mhh-mep-footer {
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 8px 2px 1px;
      border-top: 1px solid var(--mhh-border);
    }
    .mhh-mep-efforts,
    .mhh-mep-effort-rail {
      position: relative;
      flex: 1 1 auto;
      height: 7.5px;
      padding: 0;
      border: 0;
      border-radius: 0;
      background: transparent;
      box-shadow: none;
      display: flex;
      align-items: center;
      gap: 5px;
      overflow: visible;
    }
    html[data-mhh-theme="light"] .mhh-mep-efforts,
    html.light .mhh-mep-efforts,
    html[data-mhh-theme="light"] .mhh-mep-effort-rail,
    html.light .mhh-mep-effort-rail {
      border: 0;
      background: transparent;
      box-shadow: none;
    }
    .mhh-mep-effort-btn {
      position: relative;
      z-index: 2;
      flex: 1 1 0%;
      width: auto;
      height: 7.5px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.24);
      cursor: pointer;
      transition: background 160ms ease, box-shadow 180ms ease, transform 140ms ease;
    }
    .mhh-mep-effort-btn::before {
      content: "";
      position: absolute;
      inset: -8px 0;
    }
    html[data-mhh-theme="light"] .mhh-mep-effort-btn,
    html.light .mhh-mep-effort-btn {
      background: rgba(148, 163, 184, 0.28);
    }
    .mhh-mep-effort-btn:hover {
      background: rgba(148, 163, 184, 0.4);
    }
    .mhh-mep-effort-btn.is-lit {
      background: linear-gradient(90deg, #3b82f6 0%, #60a5fa 100%);
      box-shadow: 0 0 8px rgba(96, 165, 250, 0.36);
    }
    html[data-mhh-theme="light"] .mhh-mep-effort-btn.is-lit,
    html.light .mhh-mep-effort-btn.is-lit {
      background: linear-gradient(90deg, #3b82f6 0%, #2563eb 100%);
      box-shadow: 0 1px 5px rgba(37, 99, 235, 0.25);
    }
    .mhh-mep-effort-btn.is-active {
      background: linear-gradient(90deg, #60a5fa 0%, #93c5fd 100%);
      box-shadow: 0 0 11px rgba(96, 165, 250, 0.62);
    }
    html[data-mhh-theme="light"] .mhh-mep-effort-btn.is-active,
    html.light .mhh-mep-effort-btn.is-active {
      background: linear-gradient(90deg, #2563eb 0%, #1d4ed8 100%);
      box-shadow: 0 1px 7px rgba(29, 78, 216, 0.4);
    }
    .mhh-ti-send-btn.is-streaming-stop {
      border: 1px solid rgba(248, 113, 113, 0.58) !important;
      background: rgba(239, 68, 68, 0.92) !important;
      color: #ffffff !important;
      box-shadow: 0 2px 10px rgba(239, 68, 68, 0.34);
    }
    .mhh-ti-send-btn.is-streaming-stop:hover {
      transform: scale(1.04);
      filter: brightness(1.07);
    }
    /* Single primary action button invariant: separate stopBtn is permanently hidden */
    .mhh-ti-stop-btn {
      display: none !important;
    }
    .mhh-ti-send-btn.is-queue-mode {
      background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%) !important;
      border-color: rgba(129, 140, 248, 0.55) !important;
      color: #ffffff !important;
      box-shadow: 0 2px 10px rgba(79, 70, 229, 0.34);
    }
    .mhh-vsb-search-btn {
      width: 24px;
      height: 24px;
      padding: 0;
      border-radius: 7px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .mhh-vsb-search-btn:hover {
      color: var(--mhh-fg);
      background: rgba(148, 163, 184, 0.12);
    }
    .mhh-vsb-search-btn.is-active {
      color: #60a5fa;
      background: rgba(59, 130, 246, 0.15);
      border-color: rgba(96, 165, 250, 0.36);
    }
    html[data-mhh-theme="light"] .mhh-vsb-search-btn.is-active,
    html.light .mhh-vsb-search-btn.is-active {
      color: #1d4ed8;
      background: rgba(37, 99, 235, 0.11);
      border-color: rgba(37, 99, 235, 0.3);
    }
    .mhh-ut-queue-badge {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 1px 5px;
      border-radius: 999px;
      font: 600 10px/1.3 var(--mhh-font-sans);
      color: #93c5fd;
      background: rgba(59, 130, 246, 0.16);
      border: 1px solid rgba(96, 165, 250, 0.3);
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-ut-queue-badge,
    html.light .mhh-ut-queue-badge {
      color: #1d4ed8;
      background: rgba(37, 99, 235, 0.1);
      border-color: rgba(37, 99, 235, 0.25);
    }
    /* In-Session Visual Parallel Demand Orchestrator Deck */
    .mhh-ti-demand-deck {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 8px;
      padding: 7px 10px;
      border-radius: 12px;
      border: 1px solid rgba(136, 166, 240, 0.2);
      background: rgba(19, 24, 34, 0.72);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 4px 14px rgba(0, 0, 0, 0.18);
    }
    html[data-mhh-theme="light"] .mhh-ti-demand-deck,
    html.light .mhh-ti-demand-deck {
      background: rgba(248, 250, 255, 0.88);
      border-color: rgba(84, 108, 162, 0.2);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 4px 14px rgba(37, 63, 118, 0.08);
    }
    .mhh-ti-demand-deck[hidden] {
      display: none !important;
    }
    .mhh-tdo-parallel-row,
    .mhh-tdo-subagent-hdr,
    .mhh-tdo-queue-hdr {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      font: 550 11.3px/1.35 var(--mhh-font-sans);
      color: var(--mhh-fg);
    }
    .mhh-tdo-subagent-list,
    .mhh-tdo-queue-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mhh-tdo-queue-item,
    .mhh-tdo-subagent-item {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 4.5px 7px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.035);
      border: 1px solid rgba(255, 255, 255, 0.06);
      min-width: 0;
    }
    html[data-mhh-theme="light"] .mhh-tdo-queue-item,
    html.light .mhh-tdo-queue-item,
    html[data-mhh-theme="light"] .mhh-tdo-subagent-item,
    html.light .mhh-tdo-subagent-item {
      background: rgba(37, 99, 235, 0.04);
      border-color: rgba(84, 108, 162, 0.13);
    }
    .mhh-tdo-idx {
      font: 650 10.2px/1.2 var(--mhh-font-mono);
      color: #60a5fa;
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-tdo-idx,
    html.light .mhh-tdo-idx {
      color: #2563eb;
    }
    .mhh-tdo-text {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font: 500 11.4px/1.35 var(--mhh-font-sans);
      color: var(--mhh-fg);
    }
    .mhh-tdo-pill {
      padding: 1px 5px;
      border-radius: 5px;
      font: 580 10px/1.3 var(--mhh-font-sans);
      color: var(--mhh-muted);
      background: rgba(148, 163, 184, 0.12);
      flex-shrink: 0;
    }
    .mhh-tdo-pill.is-error {
      color: #fca5a5;
      background: rgba(239, 68, 68, 0.16);
    }
    .mhh-tdo-acts {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .mhh-tdo-btn {
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(255, 255, 255, 0.04);
      color: var(--mhh-fg);
      font: 560 10.3px/1.3 var(--mhh-font-sans);
      cursor: pointer;
      transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
    }
    .mhh-tdo-btn:hover {
      background: rgba(59, 130, 246, 0.18);
      border-color: rgba(96, 165, 250, 0.44);
    }
    .mhh-tdo-btn.is-accent {
      color: #93c5fd;
      border-color: rgba(96, 165, 250, 0.34);
      background: rgba(59, 130, 246, 0.13);
    }
    html[data-mhh-theme="light"] .mhh-tdo-btn.is-accent,
    html.light .mhh-tdo-btn.is-accent {
      color: #1d4ed8;
      background: rgba(37, 99, 235, 0.09);
      border-color: rgba(37, 99, 235, 0.28);
    }
    .mhh-ti-turn-error {
      margin-top: 6px;
      padding: 7px 11px;
      border-radius: 8px;
      border: 1px solid rgba(248, 113, 113, 0.36);
      background: rgba(239, 68, 68, 0.11);
      color: #fca5a5;
      font: 520 12px/1.45 var(--mhh-font-sans);
    }
    html[data-mhh-theme="light"] .mhh-ti-turn-error,
    html.light .mhh-ti-turn-error {
      background: rgba(239, 68, 68, 0.08);
      border-color: rgba(220, 38, 38, 0.28);
      color: #b91c1c;
    }
    @keyframes mhhNodePulse {
      0%, 100% { transform: scale(1); }
      50% { transform: scale(1.2); }
    }
    .mhh-mep-continue-btn,
    .mhh-native-pop-relay-btn {
      width: 26px;
      height: 26px;
      padding: 0;
      border-radius: 8px;
      border: 1px solid rgba(136, 166, 240, 0.26);
      background: rgba(59, 130, 246, 0.12);
      color: var(--mhh-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease, transform 120ms ease, box-shadow 140ms ease;
    }
    .mhh-mep-continue-btn:hover,
    .mhh-native-pop-relay-btn:hover {
      background: rgba(59, 130, 246, 0.24);
      border-color: rgba(99, 164, 255, 0.56);
      transform: translateY(-0.5px);
    }
    .mhh-mep-continue-btn.is-cross-vendor,
    .mhh-native-pop-relay-btn.is-cross-vendor {
      color: #6ee7b7;
      border-color: rgba(52, 211, 153, 0.52);
      background: linear-gradient(135deg, rgba(59, 130, 246, 0.22), rgba(16, 185, 129, 0.22));
      box-shadow: 0 0 10px rgba(52, 211, 153, 0.25);
    }
    html[data-mhh-theme="light"] .mhh-mep-continue-btn.is-cross-vendor,
    html[data-mhh-theme="light"] .mhh-native-pop-relay-btn.is-cross-vendor,
    html.light .mhh-mep-continue-btn.is-cross-vendor,
    html.light .mhh-native-pop-relay-btn.is-cross-vendor {
      color: #047857;
    }

    /* Slim non-intrusive consent banner for first-install Global Disk AI Ecosystem alignment */
    .mhh-eco-consent-bar {
      margin: 2px 4px 6px;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid rgba(99, 164, 255, 0.28);
      background: linear-gradient(90deg, rgba(59, 130, 246, 0.12), rgba(16, 185, 129, 0.06));
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 10.6px;
    }
    .mhh-eco-consent-btn {
      height: 20px;
      padding: 0 7px;
      border-radius: 5px;
      border: 1px solid rgba(99, 164, 255, 0.45);
      background: rgba(59, 130, 246, 0.2);
      color: var(--mhh-fg);
      font: 600 10.2px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mhh-eco-consent-btn:hover {
      background: rgba(59, 130, 246, 0.32);
    }
    .mhh-ti-textarea {
      width: 100%;
      min-height: 68px;
      max-height: 240px;
      padding: 9px 16px 7px;
      border: 0;
      background: transparent;
      color: inherit;
      font: 440 13.8px/1.56 var(--mhh-font-sans);
      resize: none;
      outline: none;
      box-sizing: border-box;
    }
    .mhh-ti-textarea::placeholder {
      color: var(--mhh-muted);
      opacity: 0.76;
    }
    .mhh-ti-card-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 8px;
      padding: 4px 12px 10px;
    }
    .mhh-ti-tools-left {
      display: inline-flex;
      align-items: center;
      flex-wrap: nowrap;
      gap: 3px;
      min-width: 0;
      flex: 1 1 auto;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;
    }
    .mhh-ti-tools-left::-webkit-scrollbar {
      display: none;
    }
    .mhh-ti-quiet-btn[data-open-session-explorer] {
      flex: 0 1 auto;
      max-width: 156px;
    }
    .mhh-ti-quiet-caret {
      font-size: 9.5px;
      opacity: 0.62;
      margin-left: -1px;
    }
    .mhh-ti-quiet-btn.is-plan-mode {
      color: #fbbf24;
      opacity: 0.94;
    }
    html.light .mhh-ti-quiet-btn.is-plan-mode {
      color: #b45309;
    }
    .mhh-ti-quiet-btn.is-cloud-mode {
      color: #60a5fa;
      opacity: 0.94;
    }
    html.light .mhh-ti-quiet-btn.is-cloud-mode {
      color: #2563eb;
    }
    .mhh-ti-tools-right {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .mhh-ti-tool-btn {
      height: 24px;
      min-width: 24px;
      padding: 0 6.5px;
      border-radius: 6.5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      font: 560 11.5px/1 var(--mhh-font-sans);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
    }
    .mhh-ti-tool-btn:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
      border-color: var(--mhh-border);
    }
    /* Quiet-Luxury Session Context Actions (right of Model Pill: hairline divider + borderless monochrome micro-triggers) */
    .mhh-ti-quiet-sep {
      width: 1px;
      height: 12px;
      margin: 0 3px;
      background: rgba(148, 163, 184, 0.19);
      flex-shrink: 0;
    }
    html[data-mhh-theme="light"] .mhh-ti-quiet-sep,
    html.light .mhh-ti-quiet-sep {
      background: rgba(74, 96, 148, 0.16);
    }
    .mhh-ti-quiet-btn {
      height: 24px;
      padding: 0 6.5px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--mhh-muted);
      opacity: 0.82;
      font: 480 11.5px/1 var(--mhh-font-sans);
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.01em;
      display: inline-flex;
      align-items: center;
      gap: 4.5px;
      white-space: nowrap;
      flex: 0 0 auto;
      min-width: 0;
      overflow: hidden;
      cursor: pointer;
      transition: color 120ms ease, opacity 120ms ease, background 120ms ease, border-color 120ms ease;
    }
    .mhh-ti-quiet-btn > span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mhh-ti-quiet-btn svg {
      width: 12px;
      height: 12px;
      display: block;
      flex-shrink: 0;
      opacity: 0.86;
    }
    .mhh-ti-quiet-btn.is-icon-only {
      width: 25px;
      padding: 0;
      justify-content: center;
      flex-shrink: 0;
    }
    .mhh-ti-quiet-btn.is-icon-only svg {
      width: 13px;
      height: 13px;
    }
    .mhh-ti-hdr-actions .mhh-ti-quiet-btn[data-open-session-explorer] {
      max-width: 148px;
    }
    .mhh-ti-quiet-btn:hover {
      color: var(--mhh-fg);
      opacity: 1;
      background: rgba(255, 255, 255, 0.052);
      border-color: rgba(255, 255, 255, 0.075);
    }
    html[data-mhh-theme="light"] .mhh-ti-quiet-btn:hover,
    html.light .mhh-ti-quiet-btn:hover {
      background: rgba(15, 23, 42, 0.048);
      border-color: rgba(74, 96, 148, 0.13);
    }
    .mhh-ti-quiet-btn.is-active {
      color: #8ab8ff;
      opacity: 1;
      background: rgba(59, 130, 246, 0.13);
      border-color: rgba(96, 165, 250, 0.34);
    }
    html[data-mhh-theme="light"] .mhh-ti-quiet-btn.is-active,
    html.light .mhh-ti-quiet-btn.is-active {
      color: #1d4ed8;
      background: rgba(37, 99, 235, 0.09);
      border-color: rgba(37, 99, 235, 0.28);
    }
    .mhh-ud-onion-stage {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 180px;
      padding: 12px;
      border-radius: 9px;
      border: 1px solid var(--mhh-border);
      background: rgba(15, 19, 27, 0.45);
      overflow: hidden;
    }
    .mhh-ud-onion-stage img {
      max-width: 100%;
      max-height: 360px;
      object-fit: contain;
      display: block;
    }
    .mhh-ud-onion-after {
      position: absolute;
      inset: 12px;
      margin: auto;
    }
    .mhh-ti-target-label,
    .mhh-ti-mode-label {
      display: block;
      padding: 0 4px;
      font-size: 10.9px;
      font-weight: 560;
      color: var(--mhh-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .mhh-ti-mode-label .mhh-oem-svg {
      width: 11.5px;
      height: 11.5px;
    }
    .mhh-ti-send-btn {
      width: 30px;
      height: 30px;
      padding: 0;
      border-radius: 50%;
      border: 1px solid rgba(69, 104, 230, 0.55);
      background: linear-gradient(135deg, #3b66e4, #2f7ef2);
      color: #ffffff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      cursor: pointer;
      transition: filter 110ms ease, transform 90ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 120ms ease;
    }
    .mhh-ti-send-btn:active {
      transform: scale(0.93);
    }
    .mhh-ti-send-btn[data-vendor="codex"] {
      border-color: rgba(16, 163, 127, 0.6);
      background: linear-gradient(135deg, #0f8a6b, #10a37f);
    }
    .mhh-ti-send-btn[data-vendor="claude"] {
      border-color: rgba(217, 119, 87, 0.62);
      background: linear-gradient(135deg, #c66445, #d97757);
    }
    .mhh-ti-send-btn:hover {
      filter: brightness(1.07);
    }

    /* Bottom Frame Vendor Tab Rail: locks directly into Orca's bottom status-bar frame border */
    .mhh-ti-frame-rail {
      display: flex;
      align-items: stretch;
      justify-content: space-between;
      margin: 0 -18px;
      padding: 0 12px 0 0;
      height: 27px;
      border-top: 1px solid var(--mhh-border);
      background: rgba(18, 22, 30, 0.55);
    }
    html.light .mhh-ti-frame-rail {
      background: rgba(235, 241, 252, 0.72);
    }
    .mhh-ti-vendor-tabs {
      display: inline-flex;
      align-items: stretch;
    }
    .mhh-ti-vendor-tab {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 5.5px;
      padding: 0 11px;
      border: 0;
      border-right: 1px solid var(--mhh-border);
      background: transparent;
      color: var(--mhh-muted);
      font: 550 10.8px/1 var(--mhh-font-sans);
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: color 110ms ease, background 110ms ease;
    }
    .mhh-ti-vendor-tab .mhh-oem-svg {
      width: 12px;
      height: 12px;
      display: block;
    }
    .mhh-ti-vendor-tab:hover {
      color: var(--mhh-fg);
      background: var(--mhh-hover);
    }
    .mhh-ti-vendor-tab.is-active {
      color: var(--mhh-fg);
      font-weight: 630;
      background: rgba(25, 30, 39, 0.96);
      box-shadow: inset 0 1.5px 0 #5c9dff;
    }
    html.light .mhh-ti-vendor-tab.is-active {
      background: rgba(255, 255, 255, 0.96);
      box-shadow: inset 0 1.5px 0 #3b66e4;
    }
    .mhh-ti-vendor-tab[data-target-harness="codex"].is-active {
      box-shadow: inset 0 1.5px 0 #10a37f;
    }
    .mhh-ti-vendor-tab[data-target-harness="claude"].is-active {
      box-shadow: inset 0 1.5px 0 #d97757;
    }
    .mhh-ti-rail-hint {
      display: block;
      line-height: 27px;
      padding-left: 8px;
      font-size: 10.3px;
      color: var(--mhh-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .mhh-ti-mention-pop {
      position: absolute;
      left: 14px;
      bottom: calc(100% + 7px);
      z-index: 60;
      width: min(400px, calc(100% - 28px));
      max-height: 230px;
      overflow-y: auto;
      padding: 5px;
      border-radius: 11px;
      border: 1px solid var(--mhh-border);
      background: rgba(24, 28, 37, 0.97);
      box-shadow: 0 14px 34px rgba(0, 0, 0, 0.42);
      backdrop-filter: blur(18px);
      animation: mhhCrispPopIn 125ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .mhh-ti-mention-item {
      display: flex;
      align-items: center;
      gap: 7px;
      width: 100%;
      padding: 6px 9px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--mhh-fg);
      font: 520 11.8px/1.3 var(--mhh-font-sans);
      text-align: left;
      cursor: pointer;
    }
    .mhh-ti-mention-item:hover,
    .mhh-ti-mention-item.is-active {
      background: rgba(99, 164, 255, 0.16);
    }
    .mhh-ti-mention-path {
      margin-left: auto;
      font: 460 10px/1.2 var(--mhh-font-mono);
      color: var(--mhh-muted);
      opacity: 0.72;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    html.light .mhh-ti-mention-pop {
      background: rgba(252, 253, 255, 0.97);
      box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
    }
    .mhh-ti-mention-pop[hidden] {
      display: none !important;
    }

    /* Symbiotic Liquid Glass & Native Orca Styling */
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
      background: rgba(255, 255, 255, 0.96);
      color: #1b263b;
      border: 1px solid rgba(69, 104, 230, 0.24);
      box-shadow: 0 24px 64px rgba(15, 23, 42, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      font-family: var(--mhh-font-sans);
      animation: mhhCrispPopIn 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .mhh-top-sheet.is-att-lightbox {
      width: min(960px, 93vw);
      max-height: min(88vh, 840px);
    }
    .mhh-lb-code-box {
      max-height: 62vh;
      overflow: auto;
      padding: 10px 0;
      border-radius: 10px;
      border: 1px solid var(--mhh-border);
      background: rgba(11, 14, 22, 0.68);
    }
    html[data-mhh-theme="light"] .mhh-lb-code-box,
    html.light .mhh-lb-code-box {
      background: rgba(248, 250, 255, 0.96);
    }
    .mhh-lb-filmstrip {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      padding: 2px 0 4px;
    }
    .mhh-lb-film-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 30px;
      padding: 0 9px;
      border-radius: 8px;
      border: 1px solid var(--mhh-border);
      background: rgba(148, 163, 184, 0.08);
      color: inherit;
      font: 540 11.2px/1 var(--mhh-font-sans);
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mhh-lb-film-item.is-active {
      border-color: rgba(96, 165, 250, 0.68);
      background: rgba(59, 130, 246, 0.18);
      font-weight: 630;
    }
    .mhh-top-img-stage.is-zoomed {
      align-items: flex-start;
      justify-content: flex-start;
    }
    .mhh-top-img-stage.is-zoomed img {
      max-width: none;
      max-height: none;
      transform-origin: top left;
      cursor: zoom-out;
    }
    .mhh-top-img-stage:not(.is-zoomed) img {
      cursor: zoom-in;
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
      font: 12.5px/1.45 var(--mhh-font-sans);
      padding: 7px 10px;
      outline: none;
    }
    .mhh-top-textarea {
      min-height: 170px;
      font-family: var(--mhh-font-mono);
      font-size: 11.5px;
      resize: vertical;
    }
    .mhh-top-pre {
      margin: 0;
      padding: 10px 12px;
      border-radius: 9px;
      background: rgba(128, 146, 180, 0.09);
      border: 1px solid rgba(128, 146, 180, 0.18);
      font: 11.5px/1.5 var(--mhh-font-mono);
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
      padding: 8px 11px;
      border-radius: 9px;
      border: 1px solid rgba(128, 146, 180, 0.18);
      background: rgba(128, 146, 180, 0.055);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mhh-mm-card.is-pinned {
      border-color: rgba(69, 104, 230, 0.38);
      background: rgba(69, 104, 230, 0.085);
    }
    .mhh-mm-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .mhh-mm-card-acts {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      opacity: 0.68;
    }
    .mhh-mm-card:hover .mhh-mm-card-acts {
      opacity: 1;
    }
    .mhh-mm-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10px;
      font-weight: 650;
      padding: 2px 6.5px;
      border-radius: 4.5px;
      background: rgba(69, 104, 230, 0.16);
    }
    .mhh-mm-tag.kind-requirement {
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
    }
    html.light .mhh-mm-tag.kind-requirement {
      color: #b45309;
    }
    .mhh-mm-tag.kind-task {
      background: rgba(16, 185, 129, 0.15);
      color: #34d399;
    }
    html.light .mhh-mm-tag.kind-task {
      color: #047857;
    }
    .mhh-mm-files-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 7px 9px;
      border-radius: 9px;
      border: 1px solid rgba(148, 163, 184, 0.15);
      background: rgba(148, 163, 184, 0.045);
    }
    .mhh-mm-file-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 23px;
      padding: 0 8px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.2);
      background: rgba(255, 255, 255, 0.035);
      color: var(--mhh-fg);
      font: 550 11px/1 var(--mhh-font-sans);
      cursor: pointer;
      transition: border-color 110ms ease, background 110ms ease;
    }
    html.light .mhh-mm-file-pill {
      background: rgba(255, 255, 255, 0.88);
    }
    .mhh-mm-file-pill:hover {
      border-color: rgba(96, 165, 250, 0.46);
      background: rgba(59, 130, 246, 0.11);
    }
    .mhh-mm-file-sub {
      font-size: 9.8px;
      color: var(--mhh-muted);
      opacity: 0.82;
    }
    #mhh-orca-toast-host {
      position: fixed;
      right: 18px;
      bottom: 36px;
      max-width: min(440px, calc(100vw - 36px));
      z-index: 9999;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 7px;
      pointer-events: none;
    }
    .mhh-top-toast {
      padding: 8px 13px;
      border-radius: 10px;
      font: 550 12px/1.35 var(--mhh-font-sans);
      background: rgba(25, 32, 48, 0.9);
      color: #f4f7ff;
      border: 1px solid rgba(136, 166, 240, 0.3);
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(12px);
    }
    #mhh-orca-unified-tree,
    #mhh-orca-thread-inspector,
    #mhh-orca-omni-spotlight,
    #mhh-orca-context-menu,
    #mhh-orca-model-effort-popover,
    .mhh-top-sheet {
      font-family: var(--mhh-font-sans);
    }
    .mhh-ti-code,
    .mhh-ti-split-code-line,
    .mhh-md-code-inline,
    .mhh-omni-code-box,
    .mhh-ud-row.is-code {
      -webkit-font-smoothing: var(--mhh-code-smoothing, antialiased);
      font-variant-ligatures: var(--mhh-code-ligatures, normal);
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

  const PRISM_ALPHA_LEVELS = 28;
  const PRISM_TONE_STEPS = 24;
  const prismLutCache = new Map();
  const prismBuckets = { tiles: [], extrude: [], spec: [] };
  let pixelPrismRafId = 0;
  let pixelPrismLastFrameAt = 0;
  let pixelPrismPhaseMs = 0;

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
    if (disposed || document.hidden || isPrismMotionReduced()) {
      pixelPrismLastFrameAt = 0;
      return;
    }
    if (!document.querySelector("canvas.pixel-prism-canvas")) {
      pixelPrismLastFrameAt = 0;
      return;
    }
    if (pixelPrismLastFrameAt === 0 || nowMs - pixelPrismLastFrameAt >= 7.5) {
      const dt = pixelPrismLastFrameAt > 0 ? Math.min(48, Math.max(0, nowMs - pixelPrismLastFrameAt)) : 8.33;
      pixelPrismLastFrameAt = nowMs;
      pixelPrismPhaseMs += dt;
      const res = paintVisiblePrisms(pixelPrismPhaseMs || nowMs, false);
      if (res.inViewport === 0) {
        pixelPrismLastFrameAt = 0;
        return;
      }
    }
    pixelPrismRafId = window.requestAnimationFrame(stepPixelPrismLoop);
  }

  function ensurePixelPrismLoop() {
    if (disposed) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const res = paintVisiblePrisms(now, true);
    if (document.hidden || pixelPrismRafId || isPrismMotionReduced() || res.inViewport === 0) return;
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

  // ============================================================================
  // [ZH] 有界 LRU 缓存工厂与全局状态存储（严控长驻内存占用，支持 0ms 会话秒切）
  // [EN] Bounded LRU Cache Factory & Global State (caps memory growth, powers 0ms session switching)
  // ============================================================================
  function createBoundedLru(maxSize = 32) {
    const map = new Map();
    return {
      get(key) {
        if (!map.has(key)) return undefined;
        const val = map.get(key);
        map.delete(key);
        map.set(key, val);
        return val;
      },
      set(key, val) {
        if (map.has(key)) map.delete(key);
        else if (map.size >= maxSize) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
        map.set(key, val);
        return val;
      },
      has(key) {
        return map.has(key);
      },
      delete(key) {
        return map.delete(key);
      },
      clear() {
        map.clear();
      },
    };
  }

  let hubProjectsMeta = [];
  let hubStandaloneSessions = [];
  let hubOrcaWorkspaces = [];
  let hubPromptQueuesBySessionKey = {};
  let hubActiveInspectorSessionKeys = new Set();
  let vaultNativeSearchOpen = false;
  let activeDemandOrchestratorRefresh = null;
  const drainingSessionQueueKeys = new Set();
  const expandedSubagentSessionKeys = new Set();
  let hubHomeDir = "";
  let hubFocusedProjectId = "";
  let hubFocusedProjectPath = "";
  let hubFocusedProjectName = "Workspace";
  let hubFocusedTaskBoard = { goal: "", version: "", tasks: [] };
  let hubFocusedDeliverables = [];
  let hubFocusedGitRadar = null;
  let hubEcosystemConsent = { status: "granted" };
  let hubEcosystemSummary = null;
  let dismissedConsentBanner = false;
  let convFilterHarness = "all";
  let standaloneCollapsed = false;
  let globalChosenHarness = "antigravity";

  // [ZH] 全左栏唯一高亮状态 + 跨重载舞台持久化 + 最新意图导航序号（对齐 VS Code R10/R11 导航与重载恢复不变量）
  // [EN] Strictly single active highlight invariant + cross-reload stage persistence + latest-intent sequence guard
  const PERSISTED_STAGE_STORAGE_KEY = "mhh.orca.persistedStageState.v1";
  let activeNav = { kind: "", key: "" };
  let userNavSeq = 0;
  let pendingStartupRestoreSeq = -1;
  let initialStageRestoreCompleted = false;
  let suspendedInspectorState = null;
  const hubNavHistory = [];
  let hubNavHistoryIdx = -1;
  let isApplyingHubNavHistory = false;

  function readPersistedStageState() {
    try {
      const raw = window.localStorage?.getItem(PERSISTED_STAGE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writePersistedStageState(patch = {}) {
    try {
      const prev = readPersistedStageState() || {};
      const next = {
        navKind: activeNav.kind || prev.navKind || "",
        navKey: activeNav.key || prev.navKey || "",
        sessionKey:
          activeNav.kind === "session"
            ? activeNav.key
            : typeof patch.sessionKey === "string"
              ? patch.sessionKey
              : prev.sessionKey || "",
        projectId: typeof patch.projectId === "string" ? patch.projectId : prev.projectId || "",
        projectPath:
          typeof patch.projectPath === "string"
            ? patch.projectPath
            : hubFocusedProjectPath || prev.projectPath || "",
        splitFilePath:
          typeof patch.splitFilePath === "string"
            ? patch.splitFilePath
            : lastOpenSplitSpec?.filePath || "",
        splitMode:
          typeof patch.splitMode === "string"
            ? patch.splitMode
            : lastOpenSplitSpec?.mode || "file",
        splitLineHint:
          typeof patch.splitLineHint === "number"
            ? patch.splitLineHint
            : Number(lastOpenSplitSpec?.lineHint) || 0,
        centerMode:
          typeof patch.centerMode === "string"
            ? patch.centerMode
            : !threadInspector.hidden
              ? "inspector"
              : prev.centerMode || "inspector",
        updatedAt: Date.now(),
      };
      window.localStorage?.setItem(PERSISTED_STAGE_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }

  function pushHubNavHistory(kind, key, projectPath = "") {
    if (isApplyingHubNavHistory || !kind || !key) return;
    const cur = hubNavHistory[hubNavHistoryIdx];
    if (cur && cur.kind === kind && cur.key === key) return;
    if (hubNavHistoryIdx < hubNavHistory.length - 1) {
      hubNavHistory.splice(hubNavHistoryIdx + 1);
    }
    hubNavHistory.push({ kind, key, projectPath });
    if (hubNavHistory.length > 48) {
      hubNavHistory.shift();
    }
    hubNavHistoryIdx = hubNavHistory.length - 1;
    syncNativeHeaderHistoryButtonsUi();
  }

  function findLiveSessionRecordByKey(sessKey) {
    if (!sessKey) return null;
    for (const p of hubProjectsMeta) {
      for (const s of p.sessions || []) {
        if (`${s.harness}:${s.id}` === sessKey) {
          return { session: s, project: p };
        }
      }
    }
    for (const s of hubStandaloneSessions) {
      if (`${s.harness}:${s.id}` === sessKey) {
        return { session: s, project: null };
      }
    }
    return null;
  }
  let activeDragPayload = null;
  let scheduledTreeRaf = 0;
  let lastMetaRenderSig = "";
  const collapsedProjectIds = new Set();
  const expandedProjectSessionLists = new Set();
  const expandedSessionFileKeys = new Set();
  const expandedDirPaths = new Set();
  const dirEntriesCache = createBoundedLru(24);
  const sessionPayloadCache = createBoundedLru(8);
  const fileMetaCache = createBoundedLru(48);
  const dirLoadingPaths = new Set();

  const unifiedTree = document.createElement("section");
  unifiedTree.id = "mhh-orca-unified-tree";
  unifiedTree.setAttribute("aria-label", "Multi-Harness Unified Projects & Conversations");
  let sidebarPointerPressedUntil = 0;
  let deferredSidebarRenderWhilePressed = false;
  unifiedTree.addEventListener(
    "pointerdown",
    (ev) => {
      if (ev.target instanceof Element && ev.target.closest("button")) {
        sidebarPointerPressedUntil = Date.now() + 1800;
        ev.stopPropagation();
      }
    },
    true
  );
  unifiedTree.addEventListener(
    "mousedown",
    (ev) => {
      if (ev.target instanceof Element && ev.target.closest("button")) {
        ev.stopPropagation();
      }
    },
    true
  );
  unifiedTree.addEventListener(
    "dragstart",
    (ev) => {
      if (ev.target instanceof Element && ev.target.closest("button")) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    },
    true
  );
  function onSidebarPointerRelease() {
    if (!sidebarPointerPressedUntil) return;
    sidebarPointerPressedUntil = 0;
    if (deferredSidebarRenderWhilePressed) {
      deferredSidebarRenderWhilePressed = false;
      window.setTimeout(() => {
        if (!disposed) renderUnifiedSidebarTree();
      }, 0);
    }
  }
  window.addEventListener("pointerup", onSidebarPointerRelease, true);
  window.addEventListener("pointercancel", onSidebarPointerRelease, true);

  // [ZH] 右侧悬浮简报抽屉（鼠标滑至主界面右边缘丝滑延展弹出）+ 资源管理器关联文件折叠抽屉（零右栏扩展按钮）
  // [EN] Right-Edge Hover Floating Briefing Drawer (`Still waters run deep.`) + Native Explorer Session Files Drawer (Zero Right-Rail Extension Icon)
  let fallbackRightSidebarTab = "";
  let explorerSessionTarget = null;
  const collapsedExplorerDirs = new Set();
  const evolutionAuditCacheByPath = new Map();

  const turnDiffHoverCardEl = document.createElement("div");
  turnDiffHoverCardEl.id = "mhh-orca-turn-diff-hover-card";
  turnDiffHoverCardEl.setAttribute("role", "tooltip");
  turnDiffHoverCardEl.hidden = true;
  let turnDiffHoverHideTimer = 0;
  let activeTurnDiffAnchorEl = null;
  let activeInspectorPatchSameSessionFn = null;
  let lastHandledPaperSignalId = "";

  const explorerSessionDrawer = document.createElement("div");
  explorerSessionDrawer.id = "mhh-orca-explorer-session-drawer";
  explorerSessionDrawer.hidden = true;

  const briefingEdgeCue = document.createElement("div");
  briefingEdgeCue.id = "mhh-orca-briefing-edge-cue";
  briefingEdgeCue.setAttribute("aria-hidden", "true");

  const vaultDeck = document.createElement("div");
  vaultDeck.id = "mhh-orca-vault-deck";
  vaultDeck.setAttribute("aria-hidden", "true");
  const vaultFrame = document.createElement("iframe");
  vaultFrame.id = "mhh-orca-vault-frame";
  vaultFrame.title = "Multi-Harness Hub \u00b7 AI Briefing & Papers with Code";
  vaultFrame.addEventListener("load", () => {
    broadcastHostTheme();
    pushHostUiSyncToPluginPanel();
  });

  let floatingBriefingOpen = false;
  let floatingBriefingOpenedAt = 0;
  let isPointerInsideBriefingDrawer = false;
  let briefingInputFocused = false;
  let briefingHoverOpenTimer = 0;
  let briefingAutoCloseTimer = 0;
  let cachedOrcaRightSidebarWidth = 456;
  let lastBriefingSeamX = 0;
  let lastBriefingDrawerLeft = 0;
  let lastBriefingDrawerRight = 0;
  let lastMainPointerX = -1;
  let wasPointerLeftOfSeam = true;
  let briefingManuallyCollapsedLatch = false;
  let lastBriefingFramePointerAt = 0;

  function clearBriefingTimers() {
    if (briefingHoverOpenTimer) {
      window.clearTimeout(briefingHoverOpenTimer);
      briefingHoverOpenTimer = 0;
    }
    if (briefingAutoCloseTimer) {
      window.clearTimeout(briefingAutoCloseTimer);
      briefingAutoCloseTimer = 0;
    }
  }

  // [ZH] 实时对齐主工作区与右侧边栏之间的分界缝（seamX）及整个右侧边栏的精确像素宽度（100% 等宽、从分界缝向右丝滑延展）
  // [EN] Align exact seam coordinate (`seamX`) between Main Stage and Right Sidebar and match 100% of Right Sidebar's exact width
  function syncFloatingBriefingGeometry() {
    const winW = window.innerWidth || 1280;
    const winH = window.innerHeight || 820;
    const stageCol = document.querySelector("[data-app-page-column]") || document.querySelector("[data-workspace-shell-content]");
    const rightPanelCol = document.querySelector("[data-right-sidebar-panel-column]");
    const rightPanel = document.querySelector("[data-right-sidebar-panel]");
    const rColRect = rightPanelCol ? rightPanelCol.getBoundingClientRect() : null;
    const rightPanelOpen = Boolean(rColRect && rColRect.width > 40);

    let seamX = 0;
    let drawerLeft = 0;
    let drawerWidth = 0;
    let drawerTop = 36;
    let drawerHeight = Math.max(240, winH - 60);
    let expandDir = "right";

    if (rightPanelOpen && rColRect) {
      const rPanelRect = rightPanel ? rightPanel.getBoundingClientRect() : rColRect;
      seamX = Math.round(rColRect.left);
      drawerWidth = Math.round(rColRect.width);
      cachedOrcaRightSidebarWidth = drawerWidth;
      drawerLeft = seamX;
      drawerTop = Math.max(34, Math.round(rPanelRect.top || 36));
      drawerHeight = Math.max(200, Math.round(rColRect.bottom - drawerTop));
      expandDir = "right";
    } else {
      const stRect = stageCol ? stageCol.getBoundingClientRect() : null;
      seamX = stRect && stRect.width > 120 ? Math.round(stRect.right) : Math.max(320, winW - 40);
      const targetW = Math.max(280, Math.round(cachedOrcaRightSidebarWidth || 456));
      drawerWidth = Math.min(targetW, Math.max(280, seamX - 64));
      drawerLeft = Math.round(seamX - drawerWidth);
      const bottomY = stRect && stRect.bottom > 200 ? Math.round(stRect.bottom) : winH - 24;
      drawerTop = 36;
      drawerHeight = Math.max(200, bottomY - drawerTop);
      expandDir = "left";
    }

    lastBriefingSeamX = seamX;
    lastBriefingDrawerLeft = drawerLeft;
    lastBriefingDrawerRight = drawerLeft + drawerWidth;

    briefingEdgeCue.style.left = `${seamX}px`;
    briefingEdgeCue.style.top = `${Math.round(drawerTop + drawerHeight * 0.5)}px`;
    if (vaultDeck.dataset.expandDir !== expandDir) {
      vaultDeck.dataset.expandDir = expandDir;
    }
    vaultDeck.style.left = `${drawerLeft}px`;
    vaultDeck.style.top = `${drawerTop}px`;
    vaultDeck.style.width = `${drawerWidth}px`;
    vaultDeck.style.height = `${drawerHeight}px`;

    return {
      seamX,
      drawerLeft,
      drawerRight: drawerLeft + drawerWidth,
      drawerWidth,
      drawerTop,
      drawerBottom: drawerTop + drawerHeight,
      rightPanelOpen,
      expandDir,
    };
  }

  function ensureFloatingBriefingFrameLoaded({ forceReload = false } = {}) {
    const endpointKey = `${ORIGIN}:${TOKEN}`;
    if (!forceReload && vaultFrame.dataset.loadedEndpoint === endpointKey && vaultFrame.getAttribute("src")) {
      return;
    }
    vaultFrame.dataset.loadedEndpoint = endpointKey;
    const scheme = detectColorScheme();
    const lang = isOrcaZh() ? "zh" : "en";
    vaultFrame.src = `${ORIGIN}/surface/nexus?token=${encodeURIComponent(TOKEN)}&theme=${encodeURIComponent(scheme)}&lang=${lang}`;
  }

  function setFloatingBriefingOpen(nextOpen, { immediate = false } = {}) {
    clearBriefingTimers();
    const wantOpen = Boolean(nextOpen);
    syncFloatingBriefingGeometry();
    if (wantOpen) {
      floatingBriefingOpenedAt = Date.now();
      ensureFloatingBriefingFrameLoaded();
      document.documentElement.dataset.mhhBriefingOpen = "1";
    } else {
      briefingInputFocused = false;
      wasPointerLeftOfSeam = false;
      delete document.documentElement.dataset.mhhBriefingOpen;
    }
    floatingBriefingOpen = wantOpen;
    vaultDeck.classList.toggle("is-open", wantOpen);
    vaultDeck.setAttribute("aria-hidden", wantOpen ? "false" : "true");
    briefingEdgeCue.classList.remove("is-armed");
    briefingEdgeCue.classList.toggle("is-hidden", wantOpen);
    if (wantOpen && !immediate) {
      broadcastHostTheme();
      pushHostUiSyncToPluginPanel();
    }
  }

  function scheduleFloatingBriefingAutoClose(delayMs = 320) {
    if (briefingAutoCloseTimer) window.clearTimeout(briefingAutoCloseTimer);
    briefingAutoCloseTimer = window.setTimeout(() => {
      briefingAutoCloseTimer = 0;
      const frameActiveRecently = Date.now() - lastBriefingFramePointerAt < 380;
      const holdBoundaryX = Math.min(lastBriefingSeamX || 0, lastBriefingDrawerLeft || 0) - 36;
      const stillInRightZone = lastMainPointerX >= holdBoundaryX && holdBoundaryX > 0;
      if (!frameActiveRecently && !stillInRightZone && !briefingInputFocused) {
        isPointerInsideBriefingDrawer = false;
        setFloatingBriefingOpen(false);
      }
    }, delayMs);
  }

  vaultDeck.addEventListener("pointerenter", () => {
    isPointerInsideBriefingDrawer = true;
    lastBriefingFramePointerAt = Date.now();
    if (briefingAutoCloseTimer) {
      window.clearTimeout(briefingAutoCloseTimer);
      briefingAutoCloseTimer = 0;
    }
  });
  // 注意：Chromium 对跨源 iframe (`vaultFrame`) 会合成父容器 `pointerleave`，绝不可在此处触发自动收起！

  const rightTerminalDock = document.createElement("div");
  rightTerminalDock.id = "mhh-orca-right-terminal-dock";
  rightTerminalDock.className = "is-collapsed";
  let rightTermExpanded = false;
  let rightTermHeightPx = 215;
  let rightTermCwd = "~";
  const rightTermHistory = [];
  let rightTermHistIdx = -1;

  function formatSystemCliPathLabel(rawCwd) {
    const clean = normalizePosix(String(rawCwd || "~").trim()) || "~";
    const normHome = normalizePosix(hubHomeDir || "");
    if (!clean || clean === "~" || (normHome && clean.toLowerCase() === normHome.toLowerCase())) {
      return "~";
    }
    if (normHome && clean.toLowerCase().startsWith(normHome.toLowerCase() + "/")) {
      return `~/${clean.slice(normHome.length + 1)}`;
    }
    return clean;
  }

  const rtdResizer = document.createElement("div");
  rtdResizer.className = "mhh-rtd-resizer";
  rtdResizer.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = rightTermHeightPx;
    const onMove = (me) => {
      rightTermHeightPx = Math.max(120, Math.min(460, startH + (startY - me.clientY)));
      if (rightTermExpanded) {
        const hPx = `${rightTermHeightPx}px`;
        rightTerminalDock.style.height = hPx;
        document.documentElement.style.setProperty("--mhh-ctd-height", hPx);
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  const rtdHdr = document.createElement("div");
  rtdHdr.className = "mhh-rtd-hdr";
  const rtdTitleWrap = document.createElement("div");
  rtdTitleWrap.className = "mhh-rtd-title";
  const rtdBadge = document.createElement("span");
  rtdBadge.className = "mhh-rtd-tab-active";
  rtdBadge.textContent = "TERMINAL";
  const rtdCwdLabel = document.createElement("span");
  rtdCwdLabel.className = "mhh-rtd-shell-pill";
  rtdTitleWrap.append(rtdBadge, rtdCwdLabel);

  const rtdActs = document.createElement("div");
  rtdActs.className = "mhh-rtd-acts";
  const rtdClearBtn = document.createElement("button");
  rtdClearBtn.type = "button";
  rtdClearBtn.className = "mhh-rtd-btn";
  rtdClearBtn.textContent = L("\u6e05\u5c4f", "Clear");
  rtdClearBtn.title = L("\u6e05\u7a7a\u7ec8\u7aef\u8f93\u51fa (Ctrl+L)", "Clear terminal output (Ctrl+L)");
  const rtdCloseBtn = document.createElement("button");
  rtdCloseBtn.type = "button";
  rtdCloseBtn.className = "mhh-rtd-btn";
  rtdCloseBtn.textContent = "✕";
  rtdCloseBtn.title = L("\u5173\u95ed\u7ec8\u7aef\u9762\u677f (Ctrl+`)", "Close Terminal Panel (Ctrl+`)");
  rtdActs.append(rtdClearBtn, rtdCloseBtn);
  rtdHdr.append(rtdTitleWrap, rtdActs);

  const rtdBody = document.createElement("div");
  rtdBody.className = "mhh-rtd-body";
  const rtdOut = document.createElement("pre");
  rtdOut.className = "mhh-rtd-out";
  rtdOut.textContent = L(
    "\u7cfb\u7edf\u7ea7\u5168\u5c40 CLI \u5df2\u5c31\u7eea (~) · \u53ef\u76f4\u63a5\u6267\u884c orca\u3001codex\u3001claude\u3001git\u3001brew \u7b49\u7cfb\u7edf\u547d\u4ee4\u3002\n",
    "System-level CLI ready (~). Run orca, codex, claude, git, brew, or any global system command.\n"
  );
  const rtdForm = document.createElement("form");
  rtdForm.className = "mhh-rtd-form";
  const rtdPrompt = document.createElement("span");
  rtdPrompt.className = "mhh-rtd-prompt";
  rtdPrompt.textContent = "$";
  const rtdInput = document.createElement("input");
  rtdInput.type = "text";
  rtdInput.className = "mhh-rtd-input";
  rtdInput.placeholder = L("\u8f93\u5165\u7cfb\u7edf\u7ea7 CLI \u547d\u4ee4\u2026", "Run system-level CLI command…");
  rtdForm.append(rtdPrompt, rtdInput);
  rtdBody.append(rtdOut, rtdForm);
  rightTerminalDock.append(rtdResizer, rtdHdr, rtdBody);

  const composerTerminalToggleBtns = new Set();
  function syncComposerTerminalButtonsUi() {
    for (const btn of Array.from(composerTerminalToggleBtns)) {
      if (!btn.isConnected && btn !== activeComposerTermBtn) {
        composerTerminalToggleBtns.delete(btn);
        continue;
      }
      btn.classList.toggle("is-active", Boolean(rightTermExpanded));
      btn.setAttribute("aria-pressed", String(Boolean(rightTermExpanded)));
    }
  }
  let activeComposerTermBtn = null;

  function buildQuietMonoTerminalSvg() {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.5 11.5 6.5 7.5 2.5 3.5"/><line x1="8.2" y1="12" x2="13.5" y2="12"/></svg>`;
  }

  function syncRightTerminalDockHeader() {
    rtdBadge.textContent = L("\u7ec8\u7aef", "TERMINAL");
    rtdClearBtn.textContent = L("\u6e05\u5c4f", "Clear");
    rtdInput.placeholder = L("\u8f93\u5165\u7cfb\u7edf\u7ea7 CLI \u547d\u4ee4\u2026", "Run system-level CLI command…");
    rtdCwdLabel.textContent = `zsh · ${formatSystemCliPathLabel(rightTermCwd)}`;
    rightTerminalDock.classList.toggle("is-collapsed", !rightTermExpanded);
    const hPx = rightTermExpanded ? `${rightTermHeightPx}px` : "0px";
    rightTerminalDock.style.height = hPx;
    if (document.documentElement.style.getPropertyValue("--mhh-ctd-height") !== hPx) {
      document.documentElement.style.setProperty("--mhh-ctd-height", hPx);
    }
    if (document.documentElement.style.getPropertyValue("--mhh-rtd-height")) {
      document.documentElement.style.removeProperty("--mhh-rtd-height");
    }
    syncComposerTerminalButtonsUi();
  }
  syncRightTerminalDockHeader();

  let rightTermProjectPath = "";
  let rightTermScope = "system";

  function setRightDockedTerminalOpen(open, projectPath = "", _projectName = "", scope = "") {
    rightTermExpanded = Boolean(open);
    if (projectPath) {
      rightTermProjectPath = projectPath;
      rightTermScope = scope || "project";
      rightTermCwd = projectPath;
    } else if (scope === "system") {
      rightTermProjectPath = "";
      rightTermScope = "system";
      rightTermCwd = hubHomeDir || "~";
    }
    syncRightTerminalDockHeader();
    mountSurfacesIntoOrcaDom();
    if (rightTermExpanded) {
      setTimeout(() => rtdInput.focus(), 25);
    }
  }

  rtdCloseBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setRightDockedTerminalOpen(false);
  });
  rtdClearBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    rtdOut.textContent = "";
    rtdInput.focus();
  });
  rtdInput.addEventListener("keydown", (ev) => {
    if (ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === "l" || ev.key === "L")) {
      ev.preventDefault();
      rtdOut.textContent = "";
      return;
    }
    if (ev.key === "ArrowUp" && rightTermHistory.length > 0) {
      ev.preventDefault();
      rightTermHistIdx = Math.max(0, rightTermHistIdx <= 0 ? rightTermHistory.length - 1 : rightTermHistIdx - 1);
      rtdInput.value = rightTermHistory[rightTermHistIdx] || "";
    } else if (ev.key === "ArrowDown" && rightTermHistory.length > 0) {
      ev.preventDefault();
      rightTermHistIdx = rightTermHistIdx >= rightTermHistory.length - 1 ? -1 : rightTermHistIdx + 1;
      rtdInput.value = rightTermHistIdx >= 0 ? rightTermHistory[rightTermHistIdx] : "";
    }
  });
  rtdForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const cmd = rtdInput.value.trim();
    if (!cmd) return;
    rtdInput.value = "";
    if (cmd === "clear" || cmd === "cls") {
      rtdOut.textContent = "";
      return;
    }
    rightTermHistory.push(cmd);
    if (rightTermHistory.length > 50) rightTermHistory.shift();
    rightTermHistIdx = -1;
    rtdOut.textContent += `\n$ ${cmd}\n`;
    rtdOut.scrollTop = rtdOut.scrollHeight;
    void (async () => {
      try {
        const resp = await fetch(`${ORIGIN}/terminal-exec`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
          body: JSON.stringify({
            scope: rightTermScope || "system",
            ...(rightTermProjectPath ? { projectPath: rightTermProjectPath } : {}),
            command: cmd,
          }),
        });
        const res = await resp.json();
        if (typeof res?.homeDir === "string" && res.homeDir) {
          hubHomeDir = res.homeDir;
        }
        if (res?.cwd) {
          rightTermCwd = res.cwd;
          syncRightTerminalDockHeader();
        }
        if (res?.stdout) rtdOut.textContent += res.stdout.endsWith("\n") ? res.stdout : `${res.stdout}\n`;
        if (res?.stderr) rtdOut.textContent += res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`;
      } catch (err) {
        rtdOut.textContent += `Error: ${err?.message || String(err)}\n`;
      }
      if (rtdOut.textContent.length > 64000) {
        rtdOut.textContent = rtdOut.textContent.slice(-48000);
      }
      rtdOut.scrollTop = rtdOut.scrollHeight;
    })();
  });

  vaultDeck.append(vaultFrame);

  // ============================================================================
  // [ZH] 全局统一圆角模型 + 思考强度（Thinking Effort）+ 同会话跨厂商接续看板（Screenshots 1, 2 & 3）
  // [EN] Unified Rounded Global Model + Thinking-Effort + Cross-Vendor In-Session Continuation Popover
  // ============================================================================
  const MODEL_EFFORT_STORAGE_KEY = "mhh:orca:modelEffortState";
  let hubModelEffortCatalog = {
    efforts: [
      { id: "low", labelEn: "Low", labelZh: "\u4f4e" },
      { id: "medium", labelEn: "Med", labelZh: "\u4e2d" },
      { id: "high", labelEn: "High", labelZh: "\u9ad8" },
      { id: "xhigh", labelEn: "XHigh", labelZh: "\u8d85\u9ad8" },
    ],
    vendors: {
      antigravity: {
        id: "antigravity",
        name: "Antigravity",
        defaultModelId: "gemini-carbon",
        defaultEffort: "high",
        models: [
          { id: "gemini-carbon", label: "Gemini Carbon", badgeEn: "Flagship", badgeZh: "\u65d7\u8230", supportedEfforts: ["low", "medium", "high"], supportsDedicatedFast: false },
          { id: "gemini-neon", label: "Gemini Neon", badgeEn: "Deep Reasoning", badgeZh: "\u6df1\u5ea6\u63a8\u7406", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: false },
          { id: "gemini-hydrogen", label: "Gemini Hydrogen", badgeEn: "Balanced", badgeZh: "\u5747\u8861", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: false },
          { id: "gemini-helium", label: "Gemini Helium", badgeEn: "Fast", badgeZh: "\u6781\u901f", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: false },
          { id: "orchestrator-carbon", label: "Orchestrator", badgeEn: "Multi-Agent", badgeZh: "\u7f16\u6392", supportedEfforts: ["high", "xhigh"], supportsDedicatedFast: false },
        ],
      },
      codex: {
        id: "codex",
        name: "Codex",
        defaultModelId: "gpt-6.3-astra",
        defaultEffort: "xhigh",
        models: [
          { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", badgeEn: "Preferred", badgeZh: "\u9996\u9009\u6700\u5f3a", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: true },
          { id: "gpt-5.4", label: "GPT-5.4", badgeEn: "General", badgeZh: "\u901a\u7528", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: true },
          { id: "codex-spark", label: "Codex Spark", badgeEn: "Fast", badgeZh: "\u6781\u901f", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: true },
        ],
      },
      claude: {
        id: "claude",
        name: "Claude",
        defaultModelId: "claude-opus-4-6",
        defaultEffort: "high",
        models: [
          { id: "claude-opus-4-6", label: "Claude Opus 4.6", badgeEn: "Flagship", badgeZh: "\u65d7\u8230", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: true },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", badgeEn: "Balanced", badgeZh: "\u5747\u8861", supportedEfforts: ["low", "medium", "high", "xhigh"], supportsDedicatedFast: false },
          { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", badgeEn: "Fast", badgeZh: "\u6781\u901f", supportedEfforts: ["low", "medium", "high"], supportsDedicatedFast: false },
        ],
      },
    },
  };

  let modelEffortState = {
    vendor: "antigravity",
    modelByVendor: {
      antigravity: "gemini-carbon",
      codex: "gpt-6.3-astra",
      claude: "claude-opus-4-6",
    },
    effortByVendor: {
      antigravity: "high",
      codex: "xhigh",
      claude: "high",
    },
    fastByVendor: {
      antigravity: false,
      codex: false,
      claude: false,
    },
  };
  try {
    const savedMe = JSON.parse(localStorage.getItem(MODEL_EFFORT_STORAGE_KEY) || "null");
    if (savedMe && typeof savedMe === "object") {
      if (["antigravity", "codex", "claude"].includes(savedMe.vendor)) {
        modelEffortState.vendor = savedMe.vendor;
      }
      if (savedMe.modelByVendor && typeof savedMe.modelByVendor === "object") {
        Object.assign(modelEffortState.modelByVendor, savedMe.modelByVendor);
      }
      if (savedMe.effortByVendor && typeof savedMe.effortByVendor === "object") {
        Object.assign(modelEffortState.effortByVendor, savedMe.effortByVendor);
      }
      if (savedMe.fastByVendor && typeof savedMe.fastByVendor === "object") {
        for (const vk of ["antigravity", "codex", "claude"]) {
          if (typeof savedMe.fastByVendor[vk] === "boolean") {
            modelEffortState.fastByVendor[vk] = savedMe.fastByVendor[vk];
          }
        }
      }
    }
  } catch {}
  globalChosenHarness = modelEffortState.vendor;

  const EFFORT_ID_ORDER = ["low", "medium", "high", "xhigh"];

  function clampClientEffortForModel(modelEntry, rawEffort, fallbackEffort = "high") {
    const allowed =
      Array.isArray(modelEntry?.supportedEfforts) && modelEntry.supportedEfforts.length > 0
        ? modelEntry.supportedEfforts
        : EFFORT_ID_ORDER;
    const clean = String(rawEffort || "").trim().toLowerCase();
    if (allowed.includes(clean)) return clean;
    const wantIdx = EFFORT_ID_ORDER.indexOf(clean);
    if (wantIdx >= 0) {
      let best = allowed[0];
      let bestDist = Infinity;
      for (const cand of allowed) {
        const dist = Math.abs(EFFORT_ID_ORDER.indexOf(cand) - wantIdx);
        if (dist <= bestDist) {
          bestDist = dist;
          best = cand;
        }
      }
      return best;
    }
    return allowed.includes(fallbackEffort) ? fallbackEffort : allowed[allowed.length - 1];
  }

  function buildClientOrcaLaunchChoice(vendorId, modelId, effortId, fastMode) {
    const m = resolveCurrentVendorModel(vendorId);
    const targetModelId = modelId || m.id;
    const eff = clampClientEffortForModel(m, effortId || resolveCurrentVendorEffort(vendorId).id);
    const fast = Boolean(fastMode);
    if (vendorId === "antigravity") {
      let cliModel = targetModelId;
      if (targetModelId === "gemini-carbon") cliModel = `gemini-4-carbon-${eff}`;
      else if (targetModelId === "gemini-neon") cliModel = `gemini-4-neon-${eff}`;
      else if (targetModelId === "gemini-hydrogen") cliModel = `gemini-4-hydrogen-${eff}`;
      else if (targetModelId === "gemini-helium") cliModel = `gemini-helium-${eff}`;
      else if (targetModelId === "orchestrator-carbon") {
        cliModel = eff === "xhigh" ? "gemini-pro-orchestrator-neon" : "gemini-pro-orchestrator";
      }
      const supportsAgyEffortFlag = !cliModel.startsWith("gemini-pro-orchestrator");
      return {
        cliPreview: `agy --model ${cliModel}${supportsAgyEffortFlag ? ` --effort ${eff}` : ""}${fast ? " --mode auto" : ""}`,
        choice: {
          model: cliModel,
          options: {
            ...(supportsAgyEffortFlag ? { effort: eff } : {}),
            ...(fast ? { fastMode: "true" } : {}),
          },
        },
      };
    }
    if (vendorId === "claude") {
      const dedicatedFast = Boolean(m.supportsDedicatedFast && fast);
      return {
        cliPreview: `claude --model ${targetModelId} --effort ${eff}${dedicatedFast ? ` --settings '{"fastMode":true}'` : ""}`,
        choice: {
          model: targetModelId,
          options: {
            effort: eff,
            ...(m.supportsDedicatedFast ? { fastMode: dedicatedFast ? "true" : "false" } : {}),
          },
        },
      };
    }
    const dedicatedFast = Boolean(m.supportsDedicatedFast && fast);
    return {
      cliPreview: `codex -m ${targetModelId} -c model_reasoning_effort="${eff}"${dedicatedFast ? ` -c service_tier="fast"` : ""}`,
      choice: {
        model: targetModelId,
        options: {
          effort: eff,
          ...(m.supportsDedicatedFast ? { serviceTier: dedicatedFast ? "fast" : "default" } : {}),
        },
      },
    };
  }

  function persistModelEffortState() {
    try {
      localStorage.setItem(MODEL_EFFORT_STORAGE_KEY, JSON.stringify(modelEffortState));
    } catch {}
  }

  // [ZH] 将前端切换的模型、思考强度与极速开关真实同步到后端配置文件（~/.claude/settings.json、~/.codex/config.toml、model-effort-runtime.json）与 Orca 原生 agentLaunchChoices
  // [EN] Push model, thinking effort & fastMode changes directly to backend vendor configs AND Orca native agentLaunchChoices
  async function syncVendorRuntimeToBackendAndOrca(vendorId = modelEffortState.vendor, changedField = "") {
    const curModel = resolveCurrentVendorModel(vendorId);
    const curEffort = resolveCurrentVendorEffort(vendorId);
    const curFast = isCurrentVendorFast(vendorId);
    const localBuilt = buildClientOrcaLaunchChoice(vendorId, curModel.id, curEffort.id, curFast);

    // 1) Sync directly into Orca's native Zustand settings (`agentLaunchChoices`) with strict string-valued options
    try {
      const bridge = await resolveOrcaRendererBridge();
      const st = bridge.mainStore?.getState?.();
      if (st && typeof st.updateSettings === "function") {
        const prevChoices =
          st.settings?.agentLaunchChoices && typeof st.settings.agentLaunchChoices === "object"
            ? st.settings.agentLaunchChoices
            : {};
        st.updateSettings({
          agentLaunchChoices: {
            ...prevChoices,
            [vendorId]: localBuilt.choice,
          },
        });
      }
    } catch {}

    // 2) Persist & apply in Hub backend (`model-effort-runtime.json` + `~/.claude/settings.json` + `~/.codex/config.toml`)
    try {
      const res = await invokeGatewayRpc(
        "hub.sidebarMessage",
        {
          type: "applyVendorRuntimeConfig",
          vendor: vendorId,
          modelId: curModel.id,
          thinkingEffort: curEffort.id,
          fastMode: curFast,
          changedField,
        },
        "sidebar"
      );
      const appliedMsg = Array.isArray(res?.messages)
        ? res.messages.find((m) => m && m.type === "runtimeModelEffortApplied")
        : null;
      if (appliedMsg?.spec) {
        modelEffortState.modelByVendor[vendorId] = appliedMsg.spec.catalogModelId;
        modelEffortState.effortByVendor[vendorId] = appliedMsg.spec.thinkingEffort;
        modelEffortState.fastByVendor[vendorId] = Boolean(appliedMsg.spec.fastMode);
        persistModelEffortState();
        if (typeof activeComposerSetHarness === "function") {
          activeComposerSetHarness(modelEffortState.vendor);
        }
        if (!modelEffortPopover.hidden) {
          renderModelEffortPopoverContents();
          positionModelEffortPopover();
        }
      }
    } catch {}
  }

  function isCurrentVendorFast(vendorId = modelEffortState.vendor) {
    return Boolean(modelEffortState.fastByVendor?.[vendorId]);
  }

  function resolveCurrentVendorModel(vendorId = modelEffortState.vendor) {
    const v = hubModelEffortCatalog.vendors?.[vendorId] || hubModelEffortCatalog.vendors.antigravity;
    const wanted = modelEffortState.modelByVendor[v.id] || v.defaultModelId;
    return v.models.find((m) => m.id === wanted) || v.models[0];
  }

  function resolveCurrentVendorEffort(vendorId = modelEffortState.vendor) {
    const v = hubModelEffortCatalog.vendors?.[vendorId] || hubModelEffortCatalog.vendors.antigravity;
    const m = resolveCurrentVendorModel(v.id);
    const wanted = clampClientEffortForModel(m, modelEffortState.effortByVendor[v.id] || v.defaultEffort || "high", v.defaultEffort || "high");
    const list = hubModelEffortCatalog.efforts || [];
    return list.find((e) => e.id === wanted) || list[2] || { id: "high", labelEn: "High", labelZh: "\u9ad8" };
  }

  let activeComposerSetHarness = null;
  let activeModelPopoverAnchor = null;
  let activeModelPopoverLastRect = null;
  let activeModelPopoverContext = null;

  const modelEffortPopover = document.createElement("div");
  modelEffortPopover.id = "mhh-orca-model-effort-popover";
  modelEffortPopover.setAttribute("role", "dialog");
  modelEffortPopover.hidden = true;
  document.body.appendChild(modelEffortPopover);

  function closeModelEffortPopover() {
    modelEffortPopover.hidden = true;
    modelEffortPopover.replaceChildren();
    if (activeModelPopoverAnchor) {
      activeModelPopoverAnchor.classList.remove("is-open");
      activeModelPopoverAnchor = null;
    }
    activeModelPopoverLastRect = null;
    activeModelPopoverContext = null;
  }

  // [ZH] 从当前正在浏览的 Orca 原生结构化聊天页提取实时上下文，供另一模型厂 Agent 在当前会话无缝接续
  // [EN] Extract live context from an active native Orca structured chat tab for cross-vendor in-session continuation
  async function continueFromNativeOrcaChatWithVendor(targetVendor, modelEntry, effortEntry) {
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const activeWtId = st?.activeWorktreeId || "";
    const sep = activeWtId.indexOf("::");
    const projectPath = sep > 0 ? activeWtId.slice(sep + 2) : hubFocusedProjectPath || "";
    const projectName =
      (projectPath ? projectPath.split("/").filter(Boolean).pop() : "") || hubFocusedProjectName || "Workspace";

    // Detect source vendor & recent visible messages from native chat stage
    const stage = document.querySelector("[data-app-page-column]");
    const nativeModelBtn = stage?.querySelector(
      'button[aria-label*=", Antigravity"], button[aria-label*=", Codex"], button[aria-label*=", Claude"]'
    );
    const aria = String(nativeModelBtn?.getAttribute("aria-label") || "");
    const sourceVendor = /,\s*Codex/i.test(aria)
      ? "codex"
      : /,\s*Claude/i.test(aria)
        ? "claude"
        : "antigravity";

    const editable = findNativeChatEditableInStage(stage);
    const draftVal =
      editable && ("value" in editable ? String(editable.value || "").trim() : String(editable.textContent || "").trim());

    const snippetBlocks = [];
    if (stage) {
      const proseNodes = stage.querySelectorAll('[class*="prose"], [data-message-role], article, p');
      for (const n of Array.from(proseNodes).slice(-8)) {
        const txt = String(n.textContent || "").trim().replace(/\s+/g, " ").slice(0, 280);
        if (txt && txt.length > 12 && !snippetBlocks.includes(txt)) {
          snippetBlocks.push(txt);
        }
      }
    }

    const syntheticSession = {
      harness: sourceVendor,
      sessionId: `orca-live-${Date.now()}`,
      title: `${projectName} · Live Session Continuation`,
      projectName,
      projectPath,
      workspaceId: activeWtId,
      turns: snippetBlocks.slice(-5).map((body, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        body,
      })),
    };

    await launchLiveContinuationInOrcaChat(
      syntheticSession,
      draftVal || "",
      targetVendor,
      [],
      draftVal ? "send" : "draft",
      {
        modelId: modelEntry.id,
        modelLabel: modelEntry.label,
        thinkingEffort: effortEntry.id,
        fastMode: isCurrentVendorFast(targetVendor),
      }
    );
  }

  // [ZH] 同步左侧树高亮到当前项目下对应厂商的最新会话（保持切换厂商时左栏焦点联动一致）
  // [EN] Sync Left-Sidebar active highlight to the focused project's matching vendor session when switching vendors
  function syncLeftHighlightForVendorIfApplicable(vendorId) {
    const focusProj =
      hubProjectsMeta.find((p) => p.id === hubFocusedProjectId) ||
      hubProjectsMeta.find((p) => p.path && hubFocusedProjectPath && normalizePosix(p.path) === normalizePosix(hubFocusedProjectPath)) ||
      hubProjectsMeta[0];
    if (!focusProj) return;
    const matchSess = (focusProj.sessions || []).find((s) => s.harness === vendorId);
    if (matchSess && threadInspector.hidden) {
      setSingleActiveNav("session", `${matchSess.harness}:${matchSess.id}`);
    }
  }

  function buildCrossVendorRelayIconSvg() {
    return `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.05" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3l4 4-4 4"/><path d="M3 11V9a2 2 0 0 1 2-2h16"/><path d="M7 21l-4-4 4-4"/><path d="M21 13v2a2 2 0 0 1-2 2H3"/></svg>`;
  }

  function buildEffortSparkIconSvg() {
    return `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5l2.3 6.2 6.2 2.3-6.2 2.3-2.3 6.2-2.3-6.2-6.2-2.3 6.2-2.3z"/></svg>`;
  }

  function buildDuplexVoiceWaveIconSvg() {
    return `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="10" x2="4" y2="14"/><line x1="8" y1="7" x2="8" y2="17"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="16" y1="7" x2="16" y2="17"/><line x1="20" y1="10" x2="20" y2="14"/></svg>`;
  }

  function resolveEffortLevelIndex(effortId = "high") {
    const idx = ["low", "medium", "high", "xhigh"].indexOf(String(effortId || "high").toLowerCase());
    return idx >= 0 ? idx + 1 : 3;
  }

  function buildFastBoltIconSvg() {
    return `<svg width="10.5" height="10.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2L4.5 13.2h6.1L9.5 22 19.5 10.5h-6.2L13 2z"/></svg>`;
  }

  function formatCompactModelTag(m) {
    const rawZh = String(m?.badgeZh || "");
    const rawEn = String(m?.badgeEn || "");
    if (isOrcaZh()) {
      if (rawZh.includes("\u63a8\u7406")) return "\u63a8\u7406";
      if (rawZh.includes("\u9996\u9009")) return "\u9996\u9009";
      if (rawZh.includes("\u6781\u901f")) return "\u8f7b\u91cf";
      return rawZh.slice(0, 2) || "";
    }
    if (/reasoning/i.test(rawEn)) return "Reason";
    if (/multi/i.test(rawEn)) return "Squad";
    if (/prefer/i.test(rawEn)) return "Top";
    if (/^fast$/i.test(rawEn)) return "Lite";
    return rawEn;
  }

  function renderModelEffortPopoverContents() {
    modelEffortPopover.replaceChildren();
    const curVendor = modelEffortState.vendor;
    const vendorSpec = hubModelEffortCatalog.vendors[curVendor] || hubModelEffortCatalog.vendors.antigravity;
    const curModel = resolveCurrentVendorModel(curVendor);
    const curEffort = resolveCurrentVendorEffort(curVendor);
    const curFast = isCurrentVendorFast(curVendor);
    const curLevel = resolveEffortLevelIndex(curEffort.id);
    const sourceVendor = activeModelPopoverContext?.sourceVendor || curVendor;
    const isCrossVendor = Boolean(activeModelPopoverContext && sourceVendor !== curVendor);

    // 1) 主体双栏：左侧纯图标三厂商竖轨（带极速微点指示）+ 右侧厂商顶栏（独立 Fast Mode 极速开关）与精炼模型列表
    const bodyGrid = document.createElement("div");
    bodyGrid.className = "mhh-mep-body";

    const vendorTrack = document.createElement("div");
    vendorTrack.className = "mhh-mep-vendors";
    for (const vid of ["antigravity", "claude", "codex"]) {
      const vSpec = hubModelEffortCatalog.vendors[vid];
      const vBtn = document.createElement("button");
      vBtn.type = "button";
      vBtn.className = `mhh-mep-vendor-btn${curVendor === vid ? " is-active" : ""}`;
      vBtn.dataset.vendor = vid;
      vBtn.title = vSpec?.name || vid;
      vBtn.setAttribute("aria-label", vSpec?.name || vid);
      vBtn.innerHTML =
        buildOemBrandSvg(vid) +
        (isCurrentVendorFast(vid) ? `<span class="mhh-mep-vendor-fast-pip" aria-hidden="true"></span>` : "");
      vBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        modelEffortState.vendor = vid;
        globalChosenHarness = vid;
        const nextModel = resolveCurrentVendorModel(vid);
        modelEffortState.effortByVendor[vid] = clampClientEffortForModel(
          nextModel,
          modelEffortState.effortByVendor[vid],
          hubModelEffortCatalog.vendors[vid]?.defaultEffort || "high"
        );
        persistModelEffortState();
        if (typeof activeComposerSetHarness === "function") {
          activeComposerSetHarness(vid);
        }
        syncLeftHighlightForVendorIfApplicable(vid);
        renderModelEffortPopoverContents();
        positionModelEffortPopover();
        void syncVendorRuntimeToBackendAndOrca(vid, "vendor");
      });
      vendorTrack.appendChild(vBtn);
    }

    const rightCol = document.createElement("div");
    rightCol.className = "mhh-mep-models";

    const hdrRow = document.createElement("div");
    hdrRow.className = "mhh-mep-hdr";
    const vendorTitle = document.createElement("span");
    vendorTitle.className = "mhh-mep-vendor-title";
    vendorTitle.textContent = vendorSpec.name;
    const fastBtn = document.createElement("button");
    fastBtn.type = "button";
    fastBtn.className = `mhh-mep-fast-btn${curFast ? " is-active" : ""}`;
    fastBtn.dataset.fastToggle = curVendor;
    fastBtn.setAttribute("aria-pressed", curFast ? "true" : "false");
    const runtimePreview = buildClientOrcaLaunchChoice(curVendor, curModel.id, curEffort.id, curFast).cliPreview;
    fastBtn.title = L(
      `\u4e3a ${curModel.label} \u5f00\u542f/\u5173\u95ed\u72ec\u7acb\u6781\u901f\u6a21\u5f0f\uff08\u4e0e\u601d\u8003\u5f3a\u5ea6\u53ef\u540c\u65f6\u5f00\u542f\uff1a${runtimePreview}\uff09`,
      `Toggle independent Fast Mode for ${curModel.label} (${runtimePreview})`
    );
    fastBtn.innerHTML = `${buildFastBoltIconSvg()}<span>${L("\u6781\u901f", "Fast")}</span>`;
    fastBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const nextFast = !isCurrentVendorFast(curVendor);
      modelEffortState.fastByVendor[curVendor] = nextFast;
      persistModelEffortState();
      if (typeof activeComposerSetHarness === "function") {
        activeComposerSetHarness(curVendor);
      }
      renderModelEffortPopoverContents();
      positionModelEffortPopover();
      void syncVendorRuntimeToBackendAndOrca(curVendor, "fastMode");
    });
    hdrRow.append(vendorTitle, fastBtn);
    rightCol.appendChild(hdrRow);

    for (const m of vendorSpec.models) {
      const isSelected = m.id === curModel.id;
      const mRow = document.createElement("button");
      mRow.type = "button";
      mRow.className = `mhh-mep-model-row${isSelected ? " is-active" : ""}`;
      mRow.dataset.modelId = m.id;
      mRow.title = `${m.label} · ${isOrcaZh() ? m.badgeZh : m.badgeEn}`;
      const leftSpan = document.createElement("span");
      leftSpan.style.overflow = "hidden";
      leftSpan.style.textOverflow = "ellipsis";
      leftSpan.style.whiteSpace = "nowrap";
      leftSpan.textContent = m.label;

      const rightWrap = document.createElement("span");
      rightWrap.className = "mhh-mep-model-right";
      const tagText = formatCompactModelTag(m);
      if (tagText) {
        const tagSpan = document.createElement("span");
        tagSpan.className = "mhh-mep-model-tag";
        tagSpan.textContent = tagText;
        rightWrap.appendChild(tagSpan);
      }
      if (isSelected) {
        const dot = document.createElement("span");
        dot.className = "mhh-mep-model-dot";
        rightWrap.appendChild(dot);
      }
      mRow.append(leftSpan, rightWrap);
      mRow.addEventListener("click", (ev) => {
        ev.stopPropagation();
        modelEffortState.modelByVendor[curVendor] = m.id;
        const clampedEff = clampClientEffortForModel(
          m,
          modelEffortState.effortByVendor[curVendor],
          vendorSpec.defaultEffort || "high"
        );
        modelEffortState.effortByVendor[curVendor] = clampedEff;
        persistModelEffortState();
        if (typeof activeComposerSetHarness === "function") {
          activeComposerSetHarness(curVendor);
        }
        renderModelEffortPopoverContents();
        positionModelEffortPopover();
        void syncVendorRuntimeToBackendAndOrca(curVendor, "model");
      });
      rightCol.appendChild(mRow);
    }

    bodyGrid.append(vendorTrack, rightCol);
    modelEffortPopover.appendChild(bodyGrid);

    // 2) 底部无外壳 Claude Code 风格分段粗条思考强度控件（按模型实际支持档位数动态渲染 2/3/4 段发光粗条，无外框胶囊壳、无圆环套光条）
    const footer = document.createElement("div");
    footer.className = "mhh-mep-footer";

    const allowedEfforts =
      Array.isArray(curModel.supportedEfforts) && curModel.supportedEfforts.length > 0
        ? curModel.supportedEfforts
        : EFFORT_ID_ORDER;
    const supportedTiers = (hubModelEffortCatalog.efforts || []).filter((t) => allowedEfforts.includes(t.id));
    const activeTierIdx = Math.max(
      0,
      supportedTiers.findIndex((t) => t.id === curEffort.id)
    );

    const effTrack = document.createElement("div");
    effTrack.className = "mhh-mep-efforts mhh-mep-effort-rail";
    effTrack.dataset.tierCount = String(supportedTiers.length);

    supportedTiers.forEach((tier, idx) => {
      const isAct = tier.id === curEffort.id;
      const isLit = idx <= activeTierIdx;
      const eBtn = document.createElement("button");
      eBtn.type = "button";
      eBtn.className = `mhh-mep-effort-btn${isLit ? " is-lit" : ""}${isAct ? " is-active" : ""}`;
      eBtn.dataset.effort = tier.id;
      const baseTip = isOrcaZh() ? tier.labelZh : tier.labelEn;
      const previewForTier = buildClientOrcaLaunchChoice(curVendor, curModel.id, tier.id, curFast).cliPreview;
      eBtn.title = `${baseTip} · ${previewForTier}`;
      eBtn.setAttribute("aria-label", baseTip);
      eBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        modelEffortState.effortByVendor[curVendor] = tier.id;
        persistModelEffortState();
        if (typeof activeComposerSetHarness === "function") {
          activeComposerSetHarness(curVendor);
        }
        renderModelEffortPopoverContents();
        positionModelEffortPopover();
        void syncVendorRuntimeToBackendAndOrca(curVendor, "effort");
      });
      effTrack.appendChild(eBtn);
    });

    const effLblSpan = document.createElement("span");
    effLblSpan.className = "mhh-mep-effort-lbl";
    const effLbl = isOrcaZh() ? curEffort.labelZh : curEffort.labelEn;
    effLblSpan.textContent = effLbl;

    const contBtn = document.createElement("button");
    contBtn.type = "button";
    contBtn.className = `mhh-mep-continue-btn${isCrossVendor ? " is-cross-vendor" : ""}`;
    const fastSuffix = curFast ? ` · ${L("\u6781\u901f", "Fast")}` : "";
    const relayTip = isCrossVendor
      ? L(
          `\u8f6c\u4ea4 ${vendorSpec.name} (${curModel.label} · ${effLbl}${fastSuffix}) \u63a5\u7eed\u5f53\u524d\u5bf9\u8bdd`,
          `Hand off session to ${vendorSpec.name} (${curModel.label}${fastSuffix})`
        )
      : L(
          `\u4ee5 ${vendorSpec.name} \u7ee7\u7eed\u5bf9\u8bdd (${curModel.label}${fastSuffix})`,
          `Continue in ${vendorSpec.name} Chat (${curModel.label}${fastSuffix})`
        );
    contBtn.title = relayTip;
    contBtn.setAttribute("aria-label", relayTip);
    contBtn.innerHTML = buildCrossVendorRelayIconSvg();
    contBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const ctx = activeModelPopoverContext;
      closeModelEffortPopover();
      if (ctx?.mode === "inspector" && ctx.act) {
        ctx.onTriggerContinuation?.(curVendor, curModel, curEffort, curFast);
      } else if (ctx?.mode === "native") {
        void continueFromNativeOrcaChatWithVendor(curVendor, curModel, curEffort);
      }
    });

    footer.append(effTrack, effLblSpan, contBtn);
    modelEffortPopover.appendChild(footer);
  }

  function positionModelEffortPopover() {
    if (modelEffortPopover.hidden) return;
    // 若触发胶囊因后台会话重绘被替换脱离 DOM，自动重新绑定到当前存活的输入框胶囊，绝不因 0x0 矩形跳到窗口左上角 (10, 8)
    if (!activeModelPopoverAnchor || !activeModelPopoverAnchor.isConnected) {
      if (!threadInspector.hidden) {
        const liveInspectorPill = threadInspector.querySelector(".mhh-composer-model-pill");
        if (liveInspectorPill) {
          activeModelPopoverAnchor = liveInspectorPill;
          liveInspectorPill.classList.add("is-open");
        }
      } else {
        const liveNativeBtn = document.querySelector(
          '[data-app-page-column] button[aria-label*=", Antigravity"], [data-app-page-column] button[aria-label*=", Codex"], [data-app-page-column] button[aria-label*=", Claude"]'
        );
        if (liveNativeBtn) {
          activeModelPopoverAnchor = liveNativeBtn;
        }
      }
    }

    let rect = null;
    let cardTop = null;
    if (activeModelPopoverAnchor && activeModelPopoverAnchor.isConnected) {
      const cand = activeModelPopoverAnchor.getBoundingClientRect();
      if (cand.width > 0 && cand.height > 0) {
        rect = cand;
        const cardEl = activeModelPopoverAnchor.closest(".mhh-ti-card");
        const cardCand = cardEl ? cardEl.getBoundingClientRect() : null;
        cardTop = cardCand && cardCand.height > 0 ? cardCand.top : cand.top;
        activeModelPopoverLastRect = {
          left: cand.left,
          top: cand.top,
          bottom: cand.bottom,
          width: cand.width,
          height: cand.height,
          cardTop,
        };
      }
    }
    if (!rect) {
      if (!activeModelPopoverLastRect) return;
      rect = activeModelPopoverLastRect;
      cardTop = activeModelPopoverLastRect.cardTop ?? rect.top;
    }

    const topRef = cardTop ?? rect.top;
    const popW = modelEffortPopover.offsetWidth || 204;
    const popH = modelEffortPopover.offsetHeight || 198;
    const maxX = Math.max(12, (window.innerWidth || 1280) - popW - 12);
    const left = Math.min(Math.max(10, rect.left), maxX);
    const aboveTop = topRef - popH - 6;
    const top = aboveTop >= 12 ? aboveTop : Math.min((window.innerHeight || 800) - popH - 12, rect.bottom + 8);
    modelEffortPopover.style.left = `${Math.round(left)}px`;
    modelEffortPopover.style.top = `${Math.round(top)}px`;
  }

  function toggleModelEffortPopover(anchorEl, contextObj) {
    if (!modelEffortPopover.hidden && activeModelPopoverAnchor === anchorEl) {
      closeModelEffortPopover();
      return;
    }
    if (activeModelPopoverAnchor) activeModelPopoverAnchor.classList.remove("is-open");
    activeModelPopoverAnchor = anchorEl;
    activeModelPopoverContext = contextObj || null;
    anchorEl.classList.add("is-open");
    renderModelEffortPopoverContents();
    modelEffortPopover.hidden = false;
    positionModelEffortPopover();
  }

  function formatComposerModelPillInnerHtml(vendorId, sourceVendorId = "") {
    const m = resolveCurrentVendorModel(vendorId);
    const e = resolveCurrentVendorEffort(vendorId);
    const fast = isCurrentVendorFast(vendorId);
    const allowed =
      Array.isArray(m.supportedEfforts) && m.supportedEfforts.length > 0 ? m.supportedEfforts : EFFORT_ID_ORDER;
    const supportedTiers = (hubModelEffortCatalog.efforts || []).filter((t) => allowed.includes(t.id));
    const activeIdx = Math.max(
      0,
      supportedTiers.findIndex((t) => t.id === e.id)
    );
    let dotsHtml = `<span class="mhh-cmp-dots" aria-hidden="true">`;
    for (let i = 0; i < supportedTiers.length; i++) {
      dotsHtml += `<span class="mhh-cmp-dot${i <= activeIdx ? " is-lit" : ""}"></span>`;
    }
    dotsHtml += `</span>`;
    const fastHtml = fast ? `<span class="mhh-cmp-fast-bolt" aria-hidden="true">${buildFastBoltIconSvg()}</span>` : "";
    const crossTag =
      sourceVendorId && sourceVendorId !== vendorId
        ? `<span class="mhh-cmp-handoff-tag" aria-hidden="true">${buildCrossVendorRelayIconSvg()}</span>`
        : "";
    return (
      `<span class="mhh-cmp-icon">${buildOemBrandSvg(vendorId)}</span>` +
      `<span>${m.label}</span>` +
      fastHtml +
      dotsHtml +
      crossTag +
      `<span class="mhh-cmp-caret">⌄</span>`
    );
  }

  function onWindowResizeForModelPopover() {
    if (!modelEffortPopover.hidden) positionModelEffortPopover();
    if (!turnDiffHoverCardEl.hidden) hideTurnDiffHoverCard();
  }
  window.addEventListener("resize", onWindowResizeForModelPopover);

  // ============================================================================
  // [ZH] 全模型灵动双工语音对话引擎（同时覆盖 Antigravity / Codex / Claude 以及中栏对话舞台与 Orca 原生聊天页）
  // [EN] Universal Creative Duplex Voice Conversation Engine (Antigravity / Codex / Claude across Inspector & Native Chat)
  // ============================================================================
  const voiceRuntime = {
    startSeq: 0,
    listening: false,
    duplex: false,
    speaking: false,
    transcribing: false,
    engineLabel: "",
    statusHint: "",
    activeBinding: null,
    recognition: null,
    orcaSpeechActive: false,
    orcaModelId: "",
    orcaSampleRate: 16000,
    orcaIsStreaming: false,
    orcaSessionId: "",
    allowedSessionIds: new Set(),
    stoppedResolvers: new Map(),
    segmentHasVoice: false,
    segmentVoiceFrames: 0,
    bargeInFrames: 0,
    lastVoiceAt: 0,
    segmentStartedAt: 0,
    finalizingSegment: false,
    orcaSpeechUnsubs: [],
    audioCtx: null,
    analyser: null,
    mediaStream: null,
    pcmProcessor: null,
    silentGain: null,
    waveRaf: 0,
    silenceTimer: 0,
    baseTextBeforeUtterance: "",
    latestTranscript: "",
    allClusters: new Set(),
  };

  const voiceHudPill = document.createElement("div");
  voiceHudPill.id = "mhh-orca-voice-hud-pill";
  voiceHudPill.hidden = true;
  const voiceHudBeacon = document.createElement("span");
  voiceHudBeacon.className = "mhh-vhp-beacon";
  const voiceHudCanvas = document.createElement("canvas");
  voiceHudCanvas.className = "mhh-vhp-wave";
  const voiceHudLabel = document.createElement("span");
  voiceHudLabel.className = "mhh-vhp-label";
  const voiceHudActionBtn = document.createElement("button");
  voiceHudActionBtn.type = "button";
  voiceHudActionBtn.className = "mhh-vhp-stop";
  voiceHudActionBtn.hidden = true;
  const voiceHudStopBtn = document.createElement("button");
  voiceHudStopBtn.type = "button";
  voiceHudStopBtn.className = "mhh-vhp-stop";
  voiceHudStopBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void stopVoiceCapture({ flushFinal: true });
  });
  voiceHudPill.append(voiceHudBeacon, voiceHudCanvas, voiceHudLabel, voiceHudActionBtn, voiceHudStopBtn);
  document.body.appendChild(voiceHudPill);

  function buildMicGlyphSvg() {
    return `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg>`;
  }

  function stripMarkdownForNaturalSpeech(rawText) {
    return String(rawText || "")
      .slice(0, 8192)
      .replace(/```[\s\S]*?(?:```|$)/g, " ")
      .replace(/`[^`\n]+`/g, " ")
      .replace(/\[([^\[\]\n]+)\]\([^)\n]+\)/g, "$1")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/(?:\/[\w.-]+){2,}/g, " ")
      .replace(/[#>*_~|-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 520);
  }

  function speakAssistantReplyNaturally(rawText) {
    if (!voiceRuntime.duplex || typeof window.speechSynthesis === "undefined") return;
    const clean = stripMarkdownForNaturalSpeech(rawText);
    if (!clean) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      const hasCjk = /[\u4e00-\u9fff]/.test(clean);
      utter.lang = hasCjk ? "zh-CN" : "en-US";
      utter.rate = 1.06;
      voiceRuntime.speaking = true;
      pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
      utter.onend = () => {
        voiceRuntime.speaking = false;
        pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
        if (voiceRuntime.duplex && voiceRuntime.activeBinding && !voiceRuntime.listening) {
          void startVoiceCapture(voiceRuntime.activeBinding, true);
        }
      };
      utter.onerror = () => {
        voiceRuntime.speaking = false;
        pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
      };
      window.speechSynthesis.speak(utter);
    } catch {
      voiceRuntime.speaking = false;
      pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
    }
  }

  function syncVoiceHudPillUi() {
    const active = Boolean(voiceRuntime.listening || voiceRuntime.speaking || voiceRuntime.transcribing || voiceRuntime.statusHint);
    voiceHudPill.hidden = !active;
    if (!active) return;
    const phase = voiceRuntime.speaking
      ? "speaking"
      : voiceRuntime.transcribing
        ? "transcribing"
        : "listening";
    voiceHudPill.dataset.phase = phase;
    voiceHudStopBtn.textContent = L("\u7ed3\u675f Esc", "Stop");
    if (voiceRuntime.statusHint) {
      voiceHudLabel.textContent = voiceRuntime.statusHint;
    } else if (voiceRuntime.speaking) {
      voiceHudLabel.textContent = L(
        "AI \u8bed\u97f3\u56de\u590d\u4e2d \u00b7 \u5f00\u53e3\u5373\u53ef\u6253\u65ad",
        "AI speaking \u00b7 Speak anytime to interrupt"
      );
    } else if (voiceRuntime.transcribing) {
      voiceHudLabel.textContent = L(
        `\u6b63\u5728\u8f6c\u5199${voiceRuntime.engineLabel ? " \u00b7 " + voiceRuntime.engineLabel : ""}\u2026`,
        `Transcribing${voiceRuntime.engineLabel ? " \u00b7 " + voiceRuntime.engineLabel : ""}\u2026`
      );
    } else {
      const preview = voiceRuntime.latestTranscript
        ? `\u201c${voiceRuntime.latestTranscript.slice(-26)}\u201d`
        : voiceRuntime.duplex
          ? L("\u53cc\u5de5\u8bed\u97f3\u5bf9\u8bdd \u00b7 \u81ea\u7136\u505c\u987f\u5373\u53d1\u9001", "Duplex Voice \u00b7 Pause to auto-send")
          : L("\u6b63\u5728\u8046\u542c\u8bed\u97f3\u8f93\u5165\u2026", "Listening for speech\u2026");
      voiceHudLabel.textContent = voiceRuntime.engineLabel
        ? `${preview} (${voiceRuntime.engineLabel})`
        : preview;
    }
  }

  function refreshAllVoiceClustersUi() {
    syncVoiceHudPillUi();
    for (const c of Array.from(voiceRuntime.allClusters)) {
      if (!c.root.isConnected && c.autoPrune) {
        voiceRuntime.allClusters.delete(c);
        continue;
      }
      const isMine = voiceRuntime.activeBinding === c.binding;
      const isListening = Boolean(isMine && (voiceRuntime.listening || voiceRuntime.transcribing));
      const isDuplex = Boolean(isMine && voiceRuntime.duplex);
      if (c.micBtn) {
        c.micBtn.classList.toggle("is-listening", isListening && !isDuplex);
        c.micBtn.title = L(
          "\u8bed\u97f3\u542c\u5199\u8f93\u5165\uff08\u9002\u914d Antigravity / Codex / Claude \u5168\u6a21\u578b\uff09",
          "Voice dictation across Antigravity, Codex & Claude"
        );
      }
      c.duplexBtn.classList.toggle("is-active", isDuplex && (isListening || voiceRuntime.speaking));
      c.duplexBtn.classList.toggle("is-speaking", Boolean(isDuplex && voiceRuntime.speaking));
      c.waveCanvas.hidden = !(isListening || (isDuplex && voiceRuntime.speaking));
      c.duplexBtn.title = L(
        "\u5168\u53cc\u5de5\u7075\u52a8\u8bed\u97f3\u5bf9\u8bdd\u6a21\u5f0f\uff08\u81ea\u7136\u505c\u987f\u81ea\u52a8\u53d1\u9001 + \u8bed\u97f3\u64ad\u62a5 + \u968f\u65f6\u6253\u65ad\uff09",
        "Live Duplex Voice Conversation (auto-send on pause, spoken AI replies & instant barge-in)"
      );
    }
  }

  function stepVoiceWaveform() {
    voiceRuntime.waveRaf = 0;
    if (disposed || (!voiceRuntime.listening && !voiceRuntime.speaking && !voiceRuntime.transcribing)) return;
    let bins = null;
    if (voiceRuntime.analyser) {
      bins = new Uint8Array(voiceRuntime.analyser.frequencyBinCount);
      voiceRuntime.analyser.getByteFrequencyData(bins);
    }
    const t = performance.now() * 0.008;
    const drawBarsOnCanvas = (canvas, wCss, hCss, barCount) => {
      if (!canvas || canvas.hidden) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const w = (canvas.width = wCss);
      const h = (canvas.height = hCss);
      ctx.clearRect(0, 0, w, h);
      const gap = 2.5;
      const bw = Math.max(2, Math.floor((w - gap * (barCount - 1)) / barCount));
      ctx.fillStyle = voiceRuntime.speaking
        ? "#a78bfa"
        : detectColorScheme() === "light"
          ? "#2563eb"
          : "#7dd3fc";
      for (let i = 0; i < barCount; i++) {
        let amp = 0.24 + 0.2 * Math.sin(t + i * 0.72);
        if (bins && bins.length > 0 && !voiceRuntime.speaking) {
          const idx = Math.min(bins.length - 1, Math.floor((i / barCount) * Math.min(24, bins.length)));
          amp = Math.max(0.16, Math.min(1, (bins[idx] / 255) * 1.45));
        }
        const bh = Math.max(3, Math.round(amp * (h - 3)));
        const x = Math.round(i * (bw + gap));
        const y = Math.round((h - bh) / 2);
        ctx.beginPath();
        ctx.roundRect(x, y, bw, bh, 1.5);
        ctx.fill();
      }
    };
    for (const c of voiceRuntime.allClusters) {
      drawBarsOnCanvas(c.waveCanvas, 68, 32, 8);
    }
    if (!voiceHudPill.hidden) {
      drawBarsOnCanvas(voiceHudCanvas, 64, 18, 10);
    }
    voiceRuntime.waveRaf = window.requestAnimationFrame(stepVoiceWaveform);
  }

  async function stopVoiceCapture({ keepDuplex = false, flushFinal = false } = {}) {
    if (voiceRuntime.silenceTimer) {
      clearTimeout(voiceRuntime.silenceTimer);
      voiceRuntime.silenceTimer = 0;
    }
    const pendingSid = voiceRuntime.orcaSessionId;
    const hadVoiceInSegment = Boolean(voiceRuntime.segmentHasVoice && pendingSid && voiceRuntime.orcaSpeechActive);
    voiceRuntime.orcaSessionId = "";
    voiceRuntime.segmentHasVoice = false;
    voiceRuntime.finalizingSegment = false;

    if (flushFinal && hadVoiceInSegment && typeof window.api?.speech?.stopDictation === "function") {
      voiceRuntime.transcribing = true;
      refreshAllVoiceClustersUi();
      try {
        const waitStopped = new Promise((resolve) => {
          const timer = window.setTimeout(() => {
            voiceRuntime.stoppedResolvers.delete(pendingSid);
            resolve(false);
          }, 2600);
          voiceRuntime.stoppedResolvers.set(pendingSid, () => {
            window.clearTimeout(timer);
            resolve(true);
          });
        });
        await window.api.speech.stopDictation(pendingSid);
        await waitStopped;
      } catch {}
    } else if (pendingSid && voiceRuntime.orcaSpeechActive) {
      try {
        void window.api?.speech?.cancelDictation?.(pendingSid)?.catch?.(() => {});
      } catch {}
    }

    voiceRuntime.listening = false;
    voiceRuntime.transcribing = false;
    voiceRuntime.statusHint = "";
    voiceHudActionBtn.hidden = true;
    voiceHudActionBtn.onclick = null;
    if (!keepDuplex) {
      voiceRuntime.duplex = false;
      try {
        window.speechSynthesis?.cancel?.();
      } catch {}
      voiceRuntime.speaking = false;
    }
    if (voiceRuntime.recognition) {
      try {
        const rec = voiceRuntime.recognition;
        voiceRuntime.recognition = null;
        rec.onend = null;
        rec.onerror = null;
        rec.stop();
      } catch {}
    }
    if (voiceRuntime.orcaSpeechActive || voiceRuntime.orcaSpeechUnsubs.length > 0) {
      voiceRuntime.orcaSpeechActive = false;
      voiceRuntime.allowedSessionIds.clear();
      for (const fn of voiceRuntime.stoppedResolvers.values()) {
        try { fn(); } catch {}
      }
      voiceRuntime.stoppedResolvers.clear();
      for (const unsub of voiceRuntime.orcaSpeechUnsubs.splice(0)) {
        try {
          unsub?.();
        } catch {}
      }
    }
    if (voiceRuntime.pcmProcessor) {
      try {
        voiceRuntime.pcmProcessor.disconnect();
      } catch {}
      voiceRuntime.pcmProcessor = null;
    }
    if (voiceRuntime.silentGain) {
      try {
        voiceRuntime.silentGain.disconnect();
      } catch {}
      voiceRuntime.silentGain = null;
    }
    if (voiceRuntime.mediaStream) {
      for (const tr of voiceRuntime.mediaStream.getTracks()) {
        try {
          tr.stop();
        } catch {}
      }
      voiceRuntime.mediaStream = null;
    }
    if (voiceRuntime.audioCtx) {
      try {
        void voiceRuntime.audioCtx.close();
      } catch {}
      voiceRuntime.audioCtx = null;
      voiceRuntime.analyser = null;
    }
    if (!keepDuplex) {
      voiceRuntime.activeBinding = null;
    }
    pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
  }

  function scheduleDuplexAutoSubmit(binding, delayMs = 1150) {
    if (!voiceRuntime.duplex || !binding) return;
    if (voiceRuntime.silenceTimer) clearTimeout(voiceRuntime.silenceTimer);
    voiceRuntime.silenceTimer = window.setTimeout(() => {
      voiceRuntime.silenceTimer = 0;
      if (!voiceRuntime.duplex || voiceRuntime.activeBinding !== binding) return;
      const curText = String(binding.getText?.() || "").trim();
      if (!curText) return;
      void stopVoiceCapture({ keepDuplex: true }).then(() => {
        binding.submit?.();
      });
    }, delayMs);
  }

  async function startVoiceCapture(binding, duplexMode = false) {
    if (!binding || disposed) return;
    try {
      window.speechSynthesis?.cancel?.();
    } catch {}
    voiceRuntime.speaking = false;

    await stopVoiceCapture({ keepDuplex: false });
    const mySeq = ++voiceRuntime.startSeq;
    voiceRuntime.activeBinding = binding;
    voiceRuntime.duplex = Boolean(duplexMode);
    voiceRuntime.listening = true;
    voiceRuntime.transcribing = false;
    voiceRuntime.statusHint = "";
    voiceRuntime.engineLabel = "";
    voiceRuntime.baseTextBeforeUtterance = String(binding.getText?.() || "").trim();
    voiceRuntime.latestTranscript = "";
    refreshAllVoiceClustersUi();
    if (!voiceRuntime.waveRaf) {
      voiceRuntime.waveRaf = window.requestAnimationFrame(stepVoiceWaveform);
    }

    let deliveredFinalInTurn = false;
    const applySpokenDelta = (spokenText, isFinal = false) => {
      if (disposed || voiceRuntime.startSeq !== mySeq) return;
      const clean = String(spokenText || "").trim();
      if (!clean) return;
      try {
        window.speechSynthesis?.cancel?.();
        voiceRuntime.speaking = false;
      } catch {}
      voiceRuntime.latestTranscript = clean;
      const merged = voiceRuntime.baseTextBeforeUtterance
        ? `${voiceRuntime.baseTextBeforeUtterance} ${clean}`
        : clean;
      binding.setText?.(merged);
      if (isFinal) {
        deliveredFinalInTurn = true;
        voiceRuntime.baseTextBeforeUtterance = merged;
        voiceRuntime.latestTranscript = "";
      }
      refreshAllVoiceClustersUi();
      if (voiceRuntime.duplex && (voiceRuntime.orcaIsStreaming || !voiceRuntime.orcaSpeechActive)) {
        scheduleDuplexAutoSubmit(binding, isFinal ? 420 : 1200);
      }
    };

    // 1. 优先查询 Orca 本地神经语音引擎（精确对齐 DictationController 3 参数 ABI: startDictation(modelId, context, sessionId) + feedAudio(Float32Array, sampleRate, sessionId)）
    let readyModelId = "";
    let readyModelLabel = "";
    let readySampleRate = 16000;
    let readyStreaming = false;
    try {
      if (typeof window.api?.speech?.getModelStates === "function") {
        const [statesRaw, catalogRaw] = await Promise.all([
          window.api.speech.getModelStates(),
          typeof window.api.speech.getCatalog === "function" ? window.api.speech.getCatalog() : Promise.resolve([]),
        ]);
        if (disposed || voiceRuntime.startSeq !== mySeq || !voiceRuntime.listening || voiceRuntime.activeBinding !== binding) {
          return;
        }
        const states = Array.isArray(statesRaw) ? statesRaw : Object.values(statesRaw || {});
        const catalog = Array.isArray(catalogRaw) ? catalogRaw : [];
        const catById = new Map(catalog.filter((c) => c?.id).map((c) => [c.id, c]));
        const readyModels = states.filter((m) => m && (m.status === "ready" || m.installed === true || m.active === true));
        // 优先选择支持中英多语种的已就绪模型（如 whisper-large-v3-turbo / sense-voice / zipformer-bilingual）
        const preferred =
          readyModels.find((m) => /whisper-large|sense-voice|bilingual|zh/i.test(String(m.id || ""))) ||
          readyModels.find((m) => catById.get(m.id)?.streaming) ||
          readyModels[0] ||
          null;
        if (preferred?.id) {
          const catMeta = catById.get(preferred.id) || null;
          readyModelId = String(preferred.id);
          readyModelLabel = String(catMeta?.label || preferred.id).replace(/\s+int8$/i, "");
          readySampleRate = Number(catMeta?.sampleRate) || 16000;
          readyStreaming = Boolean(catMeta?.streaming);
        }
      }
    } catch {}

    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (disposed || voiceRuntime.startSeq !== mySeq || !voiceRuntime.listening || voiceRuntime.activeBinding !== binding) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        voiceRuntime.mediaStream = stream;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const actx = new AudioCtx({ sampleRate: readySampleRate });
          if (actx.state === "suspended") {
            try { await actx.resume(); } catch {}
          }
          const src = actx.createMediaStreamSource(stream);
          const analyser = actx.createAnalyser();
          analyser.fftSize = 64;
          src.connect(analyser);
          voiceRuntime.audioCtx = actx;
          voiceRuntime.analyser = analyser;

          if (readyModelId && typeof window.api?.speech?.startDictation === "function") {
            try {
              voiceRuntime.orcaModelId = readyModelId;
              voiceRuntime.orcaSampleRate = actx.sampleRate || readySampleRate;
              voiceRuntime.orcaIsStreaming = readyStreaming;
              voiceRuntime.engineLabel = readyModelLabel || "Whisper";

              const makeSid = () =>
                typeof window.crypto?.randomUUID === "function"
                  ? window.crypto.randomUUID()
                  : `mhh-voice-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

              const unsubPartial = window.api.speech.onPartialTranscript?.((ev) => {
                const sid = typeof ev === "object" && ev ? ev.sessionId : "";
                if (sid && !voiceRuntime.allowedSessionIds.has(sid)) return;
                applySpokenDelta(typeof ev === "string" ? ev : ev?.text || "", false);
              });
              const unsubFinal = window.api.speech.onFinalTranscript?.((ev) => {
                const sid = typeof ev === "object" && ev ? ev.sessionId : "";
                if (sid && !voiceRuntime.allowedSessionIds.has(sid)) return;
                applySpokenDelta(typeof ev === "string" ? ev : ev?.text || "", true);
              });
              const unsubStopped = window.api.speech.onStopped?.((ev) => {
                const sid = typeof ev === "string" ? ev : ev?.sessionId || "";
                const res = sid ? voiceRuntime.stoppedResolvers.get(sid) : null;
                if (res) {
                  voiceRuntime.stoppedResolvers.delete(sid);
                  res();
                }
              });
              const unsubErr = window.api.speech.onError?.((ev) => {
                const sid = typeof ev === "object" && ev ? ev.sessionId : "";
                const res = sid ? voiceRuntime.stoppedResolvers.get(sid) : null;
                if (res) {
                  voiceRuntime.stoppedResolvers.delete(sid);
                  res();
                }
              });
              for (const fn of [unsubPartial, unsubFinal, unsubStopped, unsubErr]) {
                if (fn) voiceRuntime.orcaSpeechUnsubs.push(fn);
              }

              const openOrcaSpeechSegment = async () => {
                if (disposed || voiceRuntime.startSeq !== mySeq || !voiceRuntime.listening) return false;
                const sid = makeSid();
                voiceRuntime.allowedSessionIds.add(sid);
                deliveredFinalInTurn = false;
                voiceRuntime.segmentHasVoice = false;
                voiceRuntime.segmentVoiceFrames = 0;
                voiceRuntime.segmentStartedAt = performance.now();
                voiceRuntime.lastVoiceAt = voiceRuntime.segmentStartedAt;
                await window.api.speech.startDictation(readyModelId, null, sid);
                if (disposed || voiceRuntime.startSeq !== mySeq || !voiceRuntime.listening) {
                  try { void window.api.speech.cancelDictation?.(sid)?.catch?.(() => {}); } catch {}
                  return false;
                }
                voiceRuntime.orcaSessionId = sid;
                voiceRuntime.finalizingSegment = false;
                voiceRuntime.transcribing = false;
                refreshAllVoiceClustersUi();
                return true;
              };

              const startedOk = await openOrcaSpeechSegment();
              if (!startedOk) return;

              const finalizeNonStreamingSegment = async () => {
                const sid = voiceRuntime.orcaSessionId;
                if (!sid || voiceRuntime.finalizingSegment) return;
                voiceRuntime.finalizingSegment = true;
                voiceRuntime.orcaSessionId = "";
                voiceRuntime.transcribing = true;
                refreshAllVoiceClustersUi();

                const waitStopped = new Promise((resolve) => {
                  const timer = window.setTimeout(() => {
                    voiceRuntime.stoppedResolvers.delete(sid);
                    resolve(false);
                  }, 3200);
                  voiceRuntime.stoppedResolvers.set(sid, () => {
                    window.clearTimeout(timer);
                    resolve(true);
                  });
                });
                try {
                  await window.api.speech.stopDictation(sid);
                  await waitStopped;
                } catch {}
                if (disposed || voiceRuntime.startSeq !== mySeq || !voiceRuntime.listening) return;
                voiceRuntime.transcribing = false;
                voiceRuntime.finalizingSegment = false;

                const curText = String(binding.getText?.() || "").trim();
                if (voiceRuntime.duplex && deliveredFinalInTurn && curText) {
                  await stopVoiceCapture({ keepDuplex: true });
                  binding.submit?.();
                  return;
                }
                // 连续听写或静音空段：无缝开启下一段本地 Whisper 会话
                await openOrcaSpeechSegment();
              };

              const proc = actx.createScriptProcessor(2048, 1, 1);
              const silentGain = actx.createGain();
              silentGain.gain.value = 0;
              proc.onaudioprocess = (e) => {
                if (!voiceRuntime.orcaSpeechActive || disposed || voiceRuntime.startSeq !== mySeq) return;
                const input = e.inputBuffer.getChannelData(0);
                let sumSq = 0;
                for (let i = 0; i < input.length; i++) {
                  const v = input[i];
                  sumSq += v * v;
                }
                const rms = Math.sqrt(sumSq / Math.max(1, input.length));
                const now = performance.now();

                // 实时语音打断（Barge-in）：AI 正在播报时用户开口说话立即切回聆听
                if (voiceRuntime.speaking) {
                  if (rms > 0.032) {
                    voiceRuntime.bargeInFrames += 1;
                    if (voiceRuntime.bargeInFrames >= 3) {
                      voiceRuntime.bargeInFrames = 0;
                      try { window.speechSynthesis?.cancel?.(); } catch {}
                      voiceRuntime.speaking = false;
                      refreshAllVoiceClustersUi();
                    }
                  } else {
                    voiceRuntime.bargeInFrames = 0;
                  }
                }

                const curSid = voiceRuntime.orcaSessionId;
                if (!curSid || voiceRuntime.finalizingSegment) return;

                // 拷贝独立 Float32Array 缓冲区（避免 WebAudio 复用底层内存覆盖在途 IPC 帧）
                const f32Copy = new Float32Array(input.length);
                f32Copy.set(input);
                try {
                  void window.api.speech.feedAudio(f32Copy, voiceRuntime.orcaSampleRate, curSid);
                } catch {}

                if (rms > 0.0115) {
                  voiceRuntime.segmentVoiceFrames += 1;
                  voiceRuntime.lastVoiceAt = now;
                  if (voiceRuntime.segmentVoiceFrames >= 2) {
                    voiceRuntime.segmentHasVoice = true;
                  }
                } else if (
                  !voiceRuntime.orcaIsStreaming &&
                  voiceRuntime.segmentHasVoice &&
                  (now - voiceRuntime.lastVoiceAt >= (voiceRuntime.duplex ? 980 : 1220) ||
                    now - voiceRuntime.segmentStartedAt >= 24000)
                ) {
                  void finalizeNonStreamingSegment();
                }
              };
              src.connect(proc);
              proc.connect(silentGain);
              silentGain.connect(actx.destination);
              voiceRuntime.pcmProcessor = proc;
              voiceRuntime.silentGain = silentGain;
              voiceRuntime.orcaSpeechActive = true;
            } catch {
              voiceRuntime.orcaSpeechActive = false;
            }
          }
        }
      } catch (micErr) {
        await stopVoiceCapture();
        showTopToast(
          L(
            `\u65e0\u6cd5\u8bbf\u95ee\u9ea6\u514b\u98ce\uff08${String(micErr?.message || micErr)}\uff09\uff0c\u8bf7\u5728 macOS \u7cfb\u7edf\u8bbe\u7f6e -> \u9690\u79c1\u4e0e\u5b89\u5168\u6027 -> \u9ea6\u514b\u98ce\u4e2d\u6388\u6743 Orca\u3002`,
            `Microphone permission denied (${String(micErr?.message || micErr)}). Grant Orca microphone access in System Settings.`
          )
        );
        return;
      }
    }

    if (!voiceRuntime.orcaSpeechActive) {
      const promptLocalWhisperSetup = () => {
        voiceRuntime.listening = false;
        voiceRuntime.duplex = false;
        voiceRuntime.statusHint = L(
          "\u672a\u68c0\u6d4b\u5230\u5df2\u542f\u7528\u7684\u672c\u5730\u8bed\u97f3\u6a21\u578b",
          "No local speech model enabled yet"
        );
        if (typeof window.api?.speech?.downloadModel === "function") {
          voiceHudActionBtn.hidden = false;
          voiceHudActionBtn.textContent = L("\u4e00\u952e\u4e0b\u8f7d Whisper Turbo", "Download Whisper Turbo");
          voiceHudActionBtn.onclick = (ev) => {
            ev.stopPropagation();
            voiceHudActionBtn.disabled = true;
            voiceRuntime.statusHint = L("\u6b63\u5728\u540e\u53f0\u4e0b\u8f7d Whisper Turbo\u2026", "Downloading Whisper Turbo\u2026");
            syncVoiceHudPillUi();
            void window.api.speech.downloadModel("whisper-large-v3-turbo").then(() => {
              voiceHudActionBtn.disabled = false;
              void stopVoiceCapture();
              void startVoiceCapture(binding, duplexMode);
            }).catch(() => {
              voiceHudActionBtn.disabled = false;
              void stopVoiceCapture();
            });
          };
        }
        refreshAllVoiceClustersUi();
      };

      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRec) {
        promptLocalWhisperSetup();
        return;
      }
      try {
        const rec = new SpeechRec();
        rec.lang = isOrcaZh() ? "zh-CN" : "en-US";
        rec.continuous = true;
        rec.interimResults = true;
        voiceRuntime.engineLabel = "WebSpeech";
        rec.onresult = (ev) => {
          let interim = "";
          let finalChunk = "";
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const res = ev.results[i];
            const txt = res?.[0]?.transcript || "";
            if (res.isFinal) finalChunk += txt;
            else interim += txt;
          }
          if (finalChunk) applySpokenDelta(finalChunk, true);
          else if (interim) applySpokenDelta(interim, false);
        };
        rec.onerror = (ev) => {
          const code = String(ev?.error || "");
          // Electron 无 Google Speech API Key 时会立即抛出 network / service-not-allowed，禁止死循环重启，直接引导本地 Whisper
          if (code === "network" || code === "service-not-allowed" || code === "not-allowed") {
            try { rec.onend = null; rec.stop(); } catch {}
            voiceRuntime.recognition = null;
            promptLocalWhisperSetup();
            return;
          }
          if (!voiceRuntime.duplex) void stopVoiceCapture();
        };
        rec.onend = () => {
          if (voiceRuntime.listening && voiceRuntime.activeBinding === binding && voiceRuntime.duplex && voiceRuntime.recognition === rec) {
            try {
              rec.start();
            } catch {
              void stopVoiceCapture();
            }
          } else if (voiceRuntime.activeBinding === binding && !voiceRuntime.duplex) {
            void stopVoiceCapture();
          }
        };
        voiceRuntime.recognition = rec;
        rec.start();
      } catch {
        promptLocalWhisperSetup();
        return;
      }
    }

    pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
    if (!voiceRuntime.waveRaf) {
      voiceRuntime.waveRaf = window.requestAnimationFrame(stepVoiceWaveform);
    }
  }

  function createVoiceClusterForComposer(binding, { autoPrune = false, hideDictateMic = false } = {}) {
    const root = document.createElement("span");
    root.className = "mhh-voice-cluster";

    const waveCanvas = document.createElement("canvas");
    waveCanvas.className = "mhh-voice-wave";
    waveCanvas.hidden = true;
    root.appendChild(waveCanvas);

    let micBtn = null;
    if (!hideDictateMic) {
      micBtn = document.createElement("button");
      micBtn.type = "button";
      micBtn.className = "mhh-voice-btn";
      micBtn.dataset.voiceAction = "dictate";
      micBtn.innerHTML = buildMicGlyphSvg();
      micBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (voiceRuntime.listening && voiceRuntime.activeBinding === binding && !voiceRuntime.duplex) {
          void stopVoiceCapture({ flushFinal: true });
        } else {
          void startVoiceCapture(binding, false);
        }
      });
      root.appendChild(micBtn);
    }

    const duplexBtn = document.createElement("button");
    duplexBtn.type = "button";
    duplexBtn.className = "mhh-voice-duplex-btn";
    duplexBtn.dataset.voiceAction = "duplex";
    duplexBtn.innerHTML = buildDuplexVoiceWaveIconSvg();
    duplexBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if ((voiceRuntime.duplex || voiceRuntime.speaking) && voiceRuntime.activeBinding === binding) {
        void stopVoiceCapture({ flushFinal: true });
      } else {
        void startVoiceCapture(binding, true);
      }
    });

    root.appendChild(duplexBtn);
    const entry = { root, waveCanvas, micBtn, duplexBtn, binding, autoPrune };
    voiceRuntime.allClusters.add(entry);
    pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
    return root;
  }

  // [ZH] 严守「一个按钮一个界面」（修复最新 Screenshot 1）：在 Orca 原生聊天页绝不并排添加第二个模型胶囊，直接将纯图标跨厂接续能力嵌入 Orca 原生模型弹出框内
  // [EN] Strictly ONE model button & ONE popover in native Orca chat: zero duplicate composer pills; inject icon-only Cross-Vendor Relay inside Orca's native popover
  function syncNativeChatComposerModelBridge() {
    for (const oldPill of document.querySelectorAll(".mhh-native-composer-hub-pill")) {
      oldPill.remove();
    }
    const stage = document.querySelector("[data-app-page-column]");
    if (!stage) return;
    const nativeBtn =
      stage.querySelector(
        'button[aria-label^="Select agent"], button[aria-label^="\u9009\u62e9\u667a\u80fd\u4f53"], button[aria-label*=", Antigravity"], button[aria-label*=", Codex"], button[aria-label*=", Claude"]'
      );
    if (!nativeBtn || !nativeBtn.parentElement) return;
    const aria = String(nativeBtn.getAttribute("aria-label") || "");
    const nativeVendor = /,\s*(?:Codex|GPT)/i.test(aria)
      ? "codex"
      : /,\s*(?:Claude|Opus|Sonnet|Haiku)/i.test(aria)
        ? "claude"
        : "antigravity";

    // 1) 在原生输入框右侧仅补充 1 枚无文字纯图标「双工语音对话声波」按钮（不重复添加 Orca 已自带的麦克风图标）
    if (!nativeBtn.parentElement.querySelector(".mhh-voice-cluster")) {
      const nativeVoiceBinding = {
        getText() {
          const ed = findNativeChatEditableInStage(stage);
          if (!ed) return "";
          return "value" in ed ? String(ed.value || "") : String(ed.textContent || "");
        },
        setText(val) {
          const ed = findNativeChatEditableInStage(stage);
          if (!ed) return;
          ed.focus();
          if ("value" in ed) {
            const proto = ed instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(ed, val);
            else ed.value = val;
            ed.dispatchEvent(new Event("input", { bubbles: true }));
          } else {
            try {
              const sel = window.getSelection?.();
              if (sel) {
                sel.selectAllChildren(ed);
              }
              if (!document.execCommand || !document.execCommand("insertText", false, val)) {
                ed.textContent = val;
                ed.dispatchEvent(new InputEvent("input", { bubbles: true, data: val }));
              }
            } catch {
              ed.textContent = val;
              ed.dispatchEvent(new InputEvent("input", { bubbles: true, data: val }));
            }
          }
        },
        submit() {
          const ed = findNativeChatEditableInStage(stage);
          if (ed) {
            ed.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
            );
          }
        },
      };
      const vCluster = createVoiceClusterForComposer(nativeVoiceBinding, {
        autoPrune: true,
        hideDictateMic: true,
      });
      nativeBtn.insertAdjacentElement("afterend", vCluster);
    }
    if (!nativeBtn.parentElement.querySelector(".mhh-native-term-toggle")) {
      const natTermBtn = document.createElement("button");
      natTermBtn.type = "button";
      natTermBtn.className = `mhh-ti-quiet-btn mhh-native-term-toggle${rightTermExpanded ? " is-active" : ""}`;
      natTermBtn.innerHTML = `${buildQuietMonoTerminalSvg()}<span>${L("\u7ec8\u7aef", "Terminal")}</span>`;
      natTermBtn.title = L("\u5c55\u5f00/\u6536\u8d77\u5e95\u90e8\u7cfb\u7edf CLI \u7ec8\u7aef (Ctrl+`)", "Toggle Bottom System CLI Terminal (Ctrl+`)");
      natTermBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setRightDockedTerminalOpen(!rightTermExpanded);
      });
      composerTerminalToggleBtns.add(natTermBtn);
      nativeBtn.insertAdjacentElement("afterend", natTermBtn);
    }

    // 2) 当用户点开 Orca 原生唯一模型弹出框时，在其底部栏右侧共生挂载 1 枚 26x26 纯图标跨厂接续按钮（⇄）
    for (const pop of document.querySelectorAll("[data-radix-popper-content-wrapper]")) {
      const searchIn = pop.querySelector('input[placeholder*="Search"], input[placeholder*="\u641c\u7d22"]');
      if (!searchIn) continue;
      let footerRow = null;
      for (const btn of pop.querySelectorAll("button")) {
        const t = (btn.textContent || "").trim();
        if (t.includes("Fast") || t.includes("\u5feb\u901f")) {
          footerRow = btn.parentElement;
          break;
        }
      }
      if (!footerRow) continue;
      let relayBtn = footerRow.querySelector(".mhh-native-pop-relay-btn");
      if (!relayBtn) {
        relayBtn = document.createElement("button");
        relayBtn.type = "button";
        relayBtn.className = "mhh-native-pop-relay-btn is-cross-vendor";
        relayBtn.innerHTML = buildCrossVendorRelayIconSvg();
        relayBtn.title = L(
          "\u5728\u5f53\u524d\u4f1a\u8bdd\u7531\u6240\u9009\u5382\u5546\u6a21\u578b\u65e0\u7f1d\u63a5\u7eed\u5bf9\u8bdd",
          "Continue this conversation seamlessly with the selected vendor"
        );
        relayBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const activeTab = pop.querySelector('[role="tab"][aria-selected="true"]');
          const tabHint = `${activeTab?.getAttribute("aria-label") || ""} ${activeTab?.textContent || ""}`;
          const detectedTarget = /claude/i.test(tabHint)
            ? "claude"
            : /codex|openai|gpt/i.test(tabHint)
              ? "codex"
              : /antigravity|gemini/i.test(tabHint)
                ? "antigravity"
                : nativeVendor === "antigravity"
                  ? "codex"
                  : "antigravity";
          const m = resolveCurrentVendorModel(detectedTarget);
          const e = resolveCurrentVendorEffort(detectedTarget);
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          void continueFromNativeOrcaChatWithVendor(detectedTarget, m, e);
        });
        footerRow.appendChild(relayBtn);
      }
    }
    pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
  }

  // [ZH] 中央工作区全域模糊文件/文件夹拖放光晕层
  // [EN] Whole-Center-Stage fuzzy file/folder drop indicator halo
  const stageDropHalo = document.createElement("div");
  stageDropHalo.id = "mhh-orca-stage-drop-halo";
  stageDropHalo.hidden = true;
  const stageDropPill = document.createElement("div");
  stageDropPill.className = "mhh-stage-drop-pill";
  stageDropPill.textContent = L(
    "\u62d6\u5165\u804a\u5929\u7a97\u53e3\u4efb\u610f\u4f4d\u7f6e\u5373\u53ef\u6302\u8f7d\u5e76\u9884\u89c8\u6587\u4ef6\u6216\u6587\u4ef6\u5939",
    "Drop anywhere in chat to attach & preview files or folders"
  );
  stageDropHalo.appendChild(stageDropPill);

  const lastSyncedWorkflowRevByWorktree = new Map();

  const threadInspector = document.createElement("div");
  threadInspector.id = "mhh-orca-thread-inspector";
  threadInspector.hidden = true;
  let activeInspectedConversation = null;
  let liveInspectorTailTimer = 0;
  let liveInspectorSyncDebounceTimer = 0;
  let activeInspectorPullFn = null;
  let activeComposerRefreshAttachments = null;
  let activeComposerFocusInput = null;
  const pendingAttachmentsBySessionKey = new Map();
  const draftTextBySessionKey = new Map();

  function formatHarnessDisplayName(harness) {
    if (harness === "codex") return "Codex";
    if (harness === "claude") return "Claude";
    return "Antigravity";
  }

  function decodeFileUriToPath(rawUri) {
    const clean = String(rawUri || "").trim();
    if (!clean) return "";
    if (clean.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(clean)) return clean;
    if (/^file:\/\//i.test(clean)) {
      try {
        const u = new URL(clean);
        let p = decodeURIComponent(u.pathname || "");
        if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
        return p;
      } catch {
        return decodeURIComponent(clean.replace(/^file:\/\//i, ""));
      }
    }
    return "";
  }

  function isFilesystemDragEvent(ev) {
    if (activeDragPayload) return activeDragPayload.kind === "fs";
    const dt = ev?.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    const types = Array.from(dt.types || []);
    return types.some((t) =>
      [
        "Files",
        "application/x-harness-hub-entry",
        "CodeFiles",
        "ResourceURLs",
        "application/vnd.code.uri-list",
        "text/uri-list",
      ].includes(t)
    );
  }

  function buildLocalImageEndpointSrc(absPath) {
    return `${ORIGIN}/local-file?kind=image&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(absPath)}`;
  }

  function buildSafeLocalFileUri(absPath) {
    const norm = normalizePosix(absPath || "");
    if (!norm.startsWith("/")) return "";
    const encoded = norm
      .split("/")
      .map((seg, i) => (i === 0 ? "" : encodeURIComponent(seg)))
      .join("/");
    return `file://${encoded}`;
  }

  function readImageBlobAsDataUrl(file) {
    if (!file || typeof FileReader === "undefined") return Promise.resolve("");
    const mime = String(file.type || "").toLowerCase();
    const nm = String(file.name || "").toLowerCase();
    const looksImg =
      mime.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(nm);
    if (!looksImg || (Number(file.size) || 0) > 18 * 1024 * 1024) return Promise.resolve("");
    return new Promise((resolve) => {
      try {
        const fr = new FileReader();
        fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : "");
        fr.onerror = () => resolve("");
        fr.readAsDataURL(file);
      } catch {
        resolve("");
      }
    });
  }

  function bindResilientLocalImage(imgEl, absPath, dataUrl = "") {
    if (!(imgEl instanceof HTMLImageElement)) return;
    const cleanPath = String(absPath || "").trim();
    imgEl.decoding = "async";
    if (cleanPath) {
      imgEl.dataset.mhhLocalImgPath = cleanPath;
    }
    if (dataUrl) {
      imgEl.dataset.mhhHasInlineData = "1";
      imgEl.src = dataUrl;
    } else if (cleanPath) {
      imgEl.src = buildLocalImageEndpointSrc(cleanPath);
    }
    imgEl.addEventListener("error", () => {
      if (cleanPath && imgEl.dataset.mhhTriedHttpRetry !== "1") {
        imgEl.dataset.mhhTriedHttpRetry = "1";
        delete imgEl.dataset.mhhHasInlineData;
        const freshUrl = `${buildLocalImageEndpointSrc(cleanPath)}&_r=${Date.now()}`;
        window.setTimeout(() => {
          if (imgEl.isConnected) imgEl.src = freshUrl;
        }, 120);
        return;
      }
      if (cleanPath && imgEl.dataset.mhhTriedFileUri !== "1") {
        imgEl.dataset.mhhTriedFileUri = "1";
        const fileUri = buildSafeLocalFileUri(cleanPath);
        if (fileUri && imgEl.src !== fileUri) {
          imgEl.src = fileUri;
          return;
        }
      }
      if (imgEl.dataset.mhhFallbackRendered !== "1") {
        imgEl.dataset.mhhFallbackRendered = "1";
        const fallbackSvg =
          `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" fill="none">` +
          `<rect width="64" height="64" rx="11" fill="#131823"/>` +
          `<rect x="16" y="18" width="32" height="28" rx="4" stroke="#64748b" stroke-width="2"/>` +
          `<circle cx="25" cy="27" r="3" fill="#60a5fa"/>` +
          `<path d="M18 42l9-9 7 6 6-5 6 8" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</svg>`;
        imgEl.src = `data:image/svg+xml;utf8,${encodeURIComponent(fallbackSvg)}`;
      }
    });
  }

  async function normalizeAttachmentPaths(rawEntries) {
    const seen = new Set();
    const out = [];
    for (const entry of Array.isArray(rawEntries) ? rawEntries : []) {
      const rawPath = typeof entry === "string" ? entry : entry?.path || entry?.filePath || "";
      const decoded = decodeFileUriToPath(rawPath);
      if (!decoded) continue;
      const normKey = normalizePosix(decoded);
      if (!normKey || seen.has(normKey)) continue;
      seen.add(normKey);
      const hintDir = Boolean(typeof entry === "object" && entry?.isDirectory);
      const inlineDataUrl = typeof entry === "object" && typeof entry?.dataUrl === "string" ? entry.dataUrl : "";
      const inlineSize = typeof entry === "object" && Number(entry?.size) > 0 ? Number(entry.size) : 0;
      const meta = await queryLocalFileMeta(decoded);
      if (typeof entry === "string" && meta && meta.exists === false) continue;
      const finalPath = meta?.realPath || decoded;
      const isDir = meta ? Boolean(meta.isDirectory) : hintDir;
      const baseName =
        normalizePosix(finalPath).split("/").filter(Boolean).pop() ||
        (typeof entry === "object" && entry?.name) ||
        finalPath;
      out.push({
        path: finalPath,
        name: baseName,
        isDirectory: isDir,
        isFile: !isDir,
        size: Number(meta?.size) || inlineSize || 0,
        ext: isDir ? "" : String(baseName.split(".").pop() || "").toLowerCase(),
        ...(inlineDataUrl ? { dataUrl: inlineDataUrl, isImage: true } : {}),
      });
    }
    return out;
  }

  async function postClipboardAttachmentWithRetry(payload) {
    const attempt = async () => {
      const resp = await fetch(`${ORIGIN}/clipboard-attachment`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    };
    try {
      return await attempt();
    } catch {
      await new Promise((r) => window.setTimeout(r, 240));
      return attempt();
    }
  }

  async function extractDroppedFilesystemItems(ev) {
    const candidates = [];
    if (activeDragPayload?.kind === "fs" && Array.isArray(activeDragPayload.paths)) {
      for (const p of activeDragPayload.paths) {
        candidates.push({ path: p, isDirectory: Boolean(activeDragPayload.isDirectory) });
      }
    }
    const dt = ev?.dataTransfer;
    if (dt) {
      for (const f of Array.from(dt.files || [])) {
        let fp = "";
        try {
          fp = window.api?.fs?.getPathForFile?.(f) || "";
        } catch {}
        if (!fp && typeof f?.path === "string") fp = f.path;
        if (fp) {
          const dataUrl = await readImageBlobAsDataUrl(f);
          candidates.push({
            path: fp,
            name: f.name || "",
            size: Number(f.size) || 0,
            isDirectory: f.type === "" && f.size === 0,
            ...(dataUrl ? { dataUrl } : {}),
          });
        } else if (String(f?.type || "").startsWith("image/")) {
          const dataUrl = await readImageBlobAsDataUrl(f);
          if (dataUrl) {
            try {
              const info = await postClipboardAttachmentWithRetry({
                dataUrl,
                fileName: f.name || "dropped-image",
                mimeType: f.type || "image/png",
              });
              if (info?.ok && info.path) {
                candidates.push({ ...info, dataUrl });
              }
            } catch {}
          }
        }
      }
      const tryGet = (mime) => {
        try {
          return String(dt.getData(mime) || "").trim();
        } catch {
          return "";
        }
      };
      const hubRaw = tryGet("application/x-harness-hub-entry");
      if (hubRaw) {
        try {
          const parsed = JSON.parse(hubRaw);
          if (parsed?.filePath || parsed?.path) {
            candidates.push({
              path: parsed.filePath || parsed.path,
              isDirectory: Boolean(parsed.isDirectory),
            });
          }
        } catch {}
      }
      for (const jsonMime of ["CodeFiles", "ResourceURLs"]) {
        const jRaw = tryGet(jsonMime);
        if (!jRaw) continue;
        try {
          const arr = JSON.parse(jRaw);
          if (Array.isArray(arr)) {
            for (const item of arr) {
              const p = decodeFileUriToPath(item);
              if (p) candidates.push({ path: p });
            }
          }
        } catch {}
      }
      for (const uriMime of ["application/vnd.code.uri-list", "text/uri-list"]) {
        const uRaw = tryGet(uriMime);
        if (!uRaw) continue;
        for (const line of uRaw.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean || clean.startsWith("#")) continue;
          const p = decodeFileUriToPath(clean);
          if (p) candidates.push({ path: p });
        }
      }
      if (candidates.length === 0) {
        const plain = tryGet("text/plain");
        if (plain && !/^(antigravity|codex|claude):/i.test(plain)) {
          for (const line of plain.split(/\r?\n/)) {
            const p = decodeFileUriToPath(line.trim());
            if (p) candidates.push({ path: p });
          }
        }
      }
    }
    return normalizeAttachmentPaths(candidates);
  }

  function addAttachmentsForSession(sessKey, items) {
    if (!sessKey || !Array.isArray(items) || items.length === 0) return { added: 0, total: 0 };
    const list = pendingAttachmentsBySessionKey.get(sessKey) || [];
    const existing = new Set(list.map((it) => normalizePosix(it.path)));
    let added = 0;
    for (const it of items) {
      const k = normalizePosix(it.path);
      if (!k || existing.has(k)) continue;
      existing.add(k);
      list.push(it);
      added += 1;
    }
    pendingAttachmentsBySessionKey.set(sessKey, list);
    return { added, total: list.length };
  }

  function promptSafeProjectImportModal(targetPath, targetLabel, items) {
    const cleanTarget = normalizePosix(targetPath);
    const valid = (Array.isArray(items) ? items : []).filter((it) => {
      const normSrc = normalizePosix(it.path);
      if (!normSrc || normSrc.toLowerCase() === cleanTarget.toLowerCase()) return false;
      if (cleanTarget.toLowerCase().startsWith(normSrc.toLowerCase() + "/")) return false;
      return true;
    });
    if (valid.length === 0) {
      showTopToast("Dropped path is already inside or identical to this folder.");
      return;
    }
    const summaryLines = [
      `Target Project Folder: ${targetPath}`,
      `Collision Safety: Existing user files are NEVER overwritten (duplicate names receive an "-imported" suffix).`,
      "",
      "Items to Import:",
      ...valid.map((it) => `  • ${it.isDirectory ? "[Folder]" : "[File]"} ${it.name}  ←  ${it.path}`),
    ];
    renderTopModal(
      {
        kind: "confirmWorkflowAction",
        title: `Import ${valid.length} Item${valid.length > 1 ? "s" : ""} into ${targetLabel}`,
        subtitle: "Safe non-destructive file & directory import",
        body: summaryLines.join("\n"),
        confirmLabel: `Import ${valid.length} Item${valid.length > 1 ? "s" : ""}`,
        payload: {
          type: "importDroppedPathsIntoProject",
          targetDir: targetPath,
          sourcePaths: valid.map((it) => it.path),
        },
      },
      "sidebar",
      "hub.sidebarMessage"
    );
  }

  const topModalRoot = document.createElement("div");
  topModalRoot.id = "mhh-orca-top-modal-root";
  topModalRoot.hidden = true;
  document.body.appendChild(topModalRoot);

  const toastHost = document.createElement("div");
  toastHost.id = "mhh-orca-toast-host";
  document.body.appendChild(toastHost);

  const activeToastTimersByEl = new WeakMap();
  function showTopToast(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    // Deduplicate identical active toasts so background events never stack 20 identical pills
    for (const existing of toastHost.querySelectorAll(".mhh-top-toast")) {
      if (existing.dataset.toastMsg === clean) {
        const prevT = activeToastTimersByEl.get(existing);
        if (prevT) clearTimeout(prevT);
        activeToastTimersByEl.set(
          existing,
          setTimeout(() => existing.remove(), 3200)
        );
        return;
      }
    }
    while (toastHost.children.length >= 3) {
      toastHost.firstElementChild?.remove();
    }
    const el = document.createElement("div");
    el.className = "mhh-top-toast";
    el.dataset.toastMsg = clean;
    el.textContent = clean;
    toastHost.appendChild(el);
    activeToastTimersByEl.set(
      el,
      setTimeout(() => el.remove(), 3400)
    );
  }

  function buildAllGridSvg() {
    return `<svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/></svg>`;
  }

  function buildLayersProjectSvg(isNested = false) {
    if (isNested) {
      return `<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="1.5" width="6" height="4" rx="1"/><path d="M4.5 7.5v4h3"/><rect x="9" y="9" width="5.5" height="5" rx="1"/></svg>`;
    }
    return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>`;
  }

  // 与 VS Code `agentSessionsSidebar.js` 完全一致的斜置单色矢量图钉
  function buildPinSvg() {
    return `<svg width="10.5" height="10.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="color:#84a4f2;flex-shrink:0;transform:rotate(32deg)" aria-hidden="true"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>`;
  }

  function classifyFileExtClass(filePath = "") {
    const ext = String(filePath || "").split(".").pop()?.toLowerCase() || "";
    if (["md", "mdx", "markdown"].includes(ext)) return "ext-md";
    if (["js", "mjs", "cjs", "jsx"].includes(ext)) return "ext-js";
    if (["ts", "tsx"].includes(ext)) return "ext-ts";
    if (["json", "jsonc"].includes(ext)) return "ext-json";
    if (["html", "htm"].includes(ext)) return "ext-html";
    if (["css", "scss", "less"].includes(ext)) return "ext-css";
    if (ext === "py") return "ext-py";
    if (["sh", "bash", "zsh"].includes(ext)) return "ext-sh";
    return "";
  }

  function buildFileSvg() {
    return `<svg width="11.5" height="11.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }

  function buildImageBadgeSvg() {
    return `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="m21 15-4.6-4.6a1.6 1.6 0 0 0-2.3 0L6 18.5"/></svg>`;
  }

  function buildFolderSvg() {
    return `<svg class="mhh-folder-svg" width="10.5" height="10.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  }

  // 根据文件路径或服务端元数据推断与 VS Code / Antigravity 1:1 对齐的文件类型分类与徽标文本
  function inferClientFileTypeMeta(filePath = "", explicit = null) {
    if (explicit && (explicit.isDir || explicit.isDirectory || explicit.fileKind === "dir")) {
      return { kind: "dir", badge: "DIR", isImage: false };
    }
    const clean = String(filePath || "").split("#")[0].split("?")[0];
    const base = clean.split("/").pop() || "";
    const hasDot = base.includes(".") && !base.startsWith(".");
    const ext = (explicit?.ext || (hasDot ? base.split(".").pop() : "") || "").toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff"].includes(ext)) {
      return { kind: "image", badge: "IMG", isImage: true };
    }
    if (["js", "mjs", "cjs", "jsx"].includes(ext)) return { kind: "js", badge: "JS", isImage: false };
    if (["ts", "tsx", "mts", "cts"].includes(ext)) return { kind: "ts", badge: "TS", isImage: false };
    if (["md", "mdx", "markdown"].includes(ext)) return { kind: "md", badge: "MD", isImage: false };
    if (["json", "jsonc", "jsonl"].includes(ext)) return { kind: "json", badge: "{}", isImage: false };
    if (["css", "scss", "less"].includes(ext)) return { kind: "css", badge: "CSS", isImage: false };
    if (["html", "htm", "vue", "svelte"].includes(ext)) return { kind: "html", badge: "<>", isImage: false };
    if (["py", "pyi"].includes(ext)) return { kind: "py", badge: "PY", isImage: false };
    if (["sh", "bash", "zsh", "command", "ps1"].includes(ext)) return { kind: "sh", badge: "SH", isImage: false };
    if (ext === "pdf") return { kind: "pdf", badge: "PDF", isImage: false };
    if (["yml", "yaml", "toml"].includes(ext)) return { kind: "json", badge: "CFG", isImage: false };
    return { kind: "file", badge: "", isImage: false };
  }

  function buildFileTypeBadgeNode(filePath = "", explicit = null) {
    const meta = inferClientFileTypeMeta(filePath, explicit);
    const span = document.createElement("span");
    span.className = `mhh-file-type-badge kind-${meta.kind}`;
    if (meta.kind === "dir") {
      span.innerHTML = buildFolderSvg();
    } else if (meta.isImage) {
      span.innerHTML = buildImageBadgeSvg();
    } else if (meta.badge) {
      span.textContent = meta.badge;
    } else {
      span.innerHTML = buildFileSvg();
    }
    return span;
  }

  function buildQuietMonoFolderSvg() {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.5h5a1.3 1.3 0 0 1 1.3 1.3v6.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z"/></svg>`;
  }

  function buildQuietMonoStarSvg() {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.1l1.45 4.05L13.5 7.6l-4.05 1.45L8 13.1 6.55 9.05 2.5 7.6l4.05-1.45z"/></svg>`;
  }

  // Dynamic Shattered Liquid-Crystal Stream Memory Icon (16 fine razor crystal slivers & micro-flakes flowing in a Cherenkov current)
  let memoryPrismUidSeq = 0;
  function build3dRotatingMemoryPrismSvg() {
    const uid = ++memoryPrismUidSeq;
    return (
      `<svg class="mhh-memory-prism-3d" viewBox="0 0 24 24" fill="none" aria-hidden="true">` +
      `<defs>` +
      `<linearGradient id="mhhTessFlow_${uid}" x1="2" y1="20" x2="22" y2="3" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.72"/>` +
      `<stop offset="50%" stop-color="#38bdf8" stop-opacity="0.92"/>` +
      `<stop offset="100%" stop-color="#a78bfa" stop-opacity="0.76"/>` +
      `</linearGradient>` +
      `<linearGradient id="mhhTessA_${uid}" x1="5" y1="4" x2="12" y2="12" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#f0f9ff"/><stop offset="48%" stop-color="#67e8f9"/><stop offset="100%" stop-color="#0284c7"/>` +
      `</linearGradient>` +
      `<linearGradient id="mhhTessB_${uid}" x1="12" y1="2" x2="21" y2="11" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#ffffff"/><stop offset="45%" stop-color="#7dd3fc"/><stop offset="100%" stop-color="#6366f1"/>` +
      `</linearGradient>` +
      `<linearGradient id="mhhTessC_${uid}" x1="3" y1="13" x2="18" y2="21" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#99f6e4"/><stop offset="50%" stop-color="#22d3ee"/><stop offset="100%" stop-color="#8b5cf6"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<path class="mhh-tess-flow-line" d="M2.2 19.4C7.2 18.2 8.4 7.2 12.8 11.6C16.4 15.2 17.8 6.2 21.8 3.4" stroke="url(#mhhTessFlow_${uid})" stroke-width="0.68" stroke-linecap="round"/>` +
      `<path class="mhh-tess-flow-line-alt" d="M3.6 8.4C8.8 5.8 14.6 18.2 20.4 14.6" stroke="url(#mhhTessFlow_${uid})" stroke-width="0.5" stroke-linecap="round"/>` +
      `<g class="mhh-tess-vortex">` +
      `<polygon class="mhh-tess-s1" points="6.4,8.2 10.7,6.2 8.7,8.9" fill="url(#mhhTessA_${uid})" stroke="#e0f2fe" stroke-width="0.22" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s2" points="13.8,6.5 17.6,9.4 14.5,9.3" fill="url(#mhhTessB_${uid})" stroke="#e0f2fe" stroke-width="0.22" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s3" points="15.3,12.7 17.3,16.7 14.1,14.5" fill="url(#mhhTessC_${uid})" stroke="#c7d2fe" stroke-width="0.22" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s4" points="6.5,13.8 10.0,15.6 7.3,17.2" fill="url(#mhhTessA_${uid})" stroke="#a5f3fc" stroke-width="0.22" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s5" points="10.6,11.1 13.5,10.1 12.0,12.4" fill="#f0f9ff"/>` +
      `</g>` +
      `<g class="mhh-tess-plume">` +
      `<polygon class="mhh-tess-s6" points="16.8,2.8 21.3,1.5 18.4,5.1" fill="url(#mhhTessB_${uid})" stroke="#ffffff" stroke-width="0.2" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s7" points="19.2,6.8 22.7,5.8 20.6,8.7" fill="url(#mhhTessA_${uid})"/>` +
      `<polygon class="mhh-tess-s8" points="10.1,1.5 13.5,2.8 11.0,4.1" fill="#bae6fd"/>` +
      `<polygon class="mhh-tess-s9" points="2.7,18.9 7.0,17.2 4.8,20.7" fill="url(#mhhTessC_${uid})" stroke="#a5f3fc" stroke-width="0.2" stroke-linejoin="round"/>` +
      `<polygon class="mhh-tess-s10" points="1.5,14.2 5.0,13.2 3.3,15.9" fill="url(#mhhTessC_${uid})"/>` +
      `</g>` +
      `<g class="mhh-tess-splinters">` +
      `<polygon class="mhh-tess-m1" points="21.3,3.7 23.3,4.3 21.9,5.7" fill="#ffffff"/>` +
      `<polygon class="mhh-tess-m2" points="3.1,4.8 5.4,4.0 4.3,6.1" fill="#67e8f9"/>` +
      `<polygon class="mhh-tess-m3" points="1.3,9.6 3.6,8.8 2.5,10.9" fill="#a5f3fc"/>` +
      `<polygon class="mhh-tess-m4" points="16.2,18.6 18.6,19.4 16.9,21.0" fill="#c4b5fd"/>` +
      `<polygon class="mhh-tess-m5" points="10.3,20.2 12.7,21.1 11.1,22.5" fill="#5eead4"/>` +
      `<polygon class="mhh-tess-m6" points="20.1,11.8 22.3,12.6 20.7,14.0" fill="#a78bfa"/>` +
      `</g>` +
      `</svg>`
    );
  }

  function buildOmniLensSvg(size = 13.5) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7.5"/><path d="m20 20-3.85-3.85"/></svg>`;
  }

  function buildQuietCotSparkSvg() {
    return `<svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8" opacity="0.72"/><path d="M8 5v3.2l2.1 1.3"/></svg>`;
  }

  // 全局窄版原生比例右键 / ⋯ 上下文菜单（208px 宽度、12px 圆角、13px 单行排版、100% 跟随 Orca 语种）
  const contextMenuEl = document.createElement("div");
  contextMenuEl.id = "mhh-orca-context-menu";
  contextMenuEl.hidden = true;
  document.body.appendChild(contextMenuEl);

  function closeFloatingContextMenu() {
    contextMenuEl.hidden = true;
    contextMenuEl.replaceChildren();
  }

  function openFloatingContextMenu(ev, _unusedTitle, items) {
    ev.preventDefault();
    ev.stopPropagation();
    contextMenuEl.replaceChildren();
    for (const item of items) {
      if (!item) continue;
      if (item.separator) {
        const sep = document.createElement("div");
        sep.className = "mhh-ctx-sep";
        contextMenuEl.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mhh-ctx-item";
      const left = document.createElement("span");
      left.className = "mhh-ctx-item-left";
      if (item.harnessIcon) {
        const ic = document.createElement("span");
        ic.className = "mhh-ctx-glyph";
        ic.innerHTML = buildOemBrandSvg(item.harnessIcon);
        left.appendChild(ic);
      } else if (item.svgHtml) {
        const g = document.createElement("span");
        g.className = "mhh-ctx-glyph";
        g.innerHTML = item.svgHtml;
        left.appendChild(g);
      } else if (item.glyph) {
        const g = document.createElement("span");
        g.className = "mhh-ctx-glyph";
        g.textContent = item.glyph;
        left.appendChild(g);
      }
      const lbl = document.createElement("span");
      lbl.className = "mhh-ctx-item-lbl";
      lbl.textContent = item.label;
      left.appendChild(lbl);
      btn.appendChild(left);
      if (item.hint) {
        const hint = document.createElement("span");
        hint.className = "mhh-ctx-hint";
        hint.textContent = item.hint;
        btn.appendChild(hint);
      }
      btn.addEventListener("click", (clickEv) => {
        clickEv.stopPropagation();
        closeFloatingContextMenu();
        item.onClick?.();
      });
      contextMenuEl.appendChild(btn);
    }
    contextMenuEl.hidden = false;
    const anchorRect =
      ev.currentTarget instanceof Element && ev.type === "click"
        ? ev.currentTarget.getBoundingClientRect()
        : null;
    const mw = contextMenuEl.offsetWidth || 208;
    const mh = contextMenuEl.offsetHeight || 220;
    const vpW = window.innerWidth || 1200;
    const vpH = window.innerHeight || 800;
    const openUpward = Boolean(anchorRect && anchorRect.bottom + mh + 16 > vpH && anchorRect.top > mh + 16);
    const rawX = anchorRect
      ? openUpward
        ? anchorRect.left
        : anchorRect.right - 6
      : Number(ev.clientX) || 24;
    const rawY = anchorRect
      ? openUpward
        ? anchorRect.top - mh - 6
        : anchorRect.bottom + 4
      : Number(ev.clientY) || 24;
    const maxX = Math.max(12, vpW - mw - 12);
    const maxY = Math.max(12, vpH - mh - 12);
    contextMenuEl.style.left = `${Math.min(Math.max(8, rawX), maxX)}px`;
    contextMenuEl.style.top = `${Math.min(Math.max(8, rawY), maxY)}px`;
  }

  // [ZH] 查找底层原生 Orca 左栏对应的工作树 DOM 节点（支持虚拟滚动位置同步与子目录向上匹配父工作树，确保 100% 继承原生菜单）
  // [EN] Locate underlying native Orca worktree DOM node (syncs virtual scroller & supports ancestor fallback for nested folders)
  function findNativeOrcaWorktreeDom(projectPath, { allowAncestor = false, syncVirtualScroll = false } = {}) {
    const normTarget = normalizePosix(projectPath || "").toLowerCase();
    if (!normTarget) return null;
    const listRoot = document.querySelector("[data-sidebar-projects-list]") || document;
    if (syncVirtualScroll) {
      const nativeVirtual = listRoot.querySelector("[data-worktree-sidebar]");
      if (nativeVirtual && Math.abs(nativeVirtual.scrollTop - unifiedTree.scrollTop) > 40) {
        nativeVirtual.scrollTop = unifiedTree.scrollTop;
      }
    }
    let bestAncestor = null;
    let bestAncestorLen = 0;
    for (const opt of listRoot.querySelectorAll("[data-worktree-id]")) {
      const wtId = String(opt.getAttribute("data-worktree-id") || "");
      const sep = wtId.indexOf("::");
      const wtPath = sep > 0 ? normalizePosix(wtId.slice(sep + 2)).toLowerCase() : "";
      if (!wtPath) continue;
      if (wtPath === normTarget) {
        const surface = opt.querySelector("[data-worktree-card-surface]") || opt;
        const portBtn = opt.querySelector('button[aria-label*="\u7aef\u53e3"], button[aria-label*="port" i]');
        return { optionEl: opt, surfaceEl: surface, portBtn, exact: true };
      }
      if (allowAncestor && normTarget.startsWith(wtPath + "/") && wtPath.length > bestAncestorLen) {
        bestAncestorLen = wtPath.length;
        bestAncestor = opt;
      }
    }
    if (bestAncestor) {
      const surface = bestAncestor.querySelector("[data-worktree-card-surface]") || bestAncestor;
      return { optionEl: bestAncestor, surfaceEl: surface, portBtn: null, exact: false };
    }
    return null;
  }

  function findNativeOrcaRepoHeaderDom(headerLabel = "", headerPath = "", explicitRepoId = "") {
    const cleanLbl = String(headerLabel || "").trim().toLowerCase();
    const baseName = normalizePosix(headerPath || "").split("/").pop()?.toLowerCase() || "";
    const listRoot = document.querySelector("[data-sidebar-projects-list]") || document;
    const repoMeta = findOrcaRepoMetaForPath(headerPath, headerLabel);
    const targetRepoId = explicitRepoId || repoMeta?.id || "";
    const extractParts = (hdr) => {
      const rowWrap = hdr.parentElement || hdr;
      const dragWrap = hdr.querySelector("[data-repo-header-drag-handle]") || hdr;
      const iconEl = dragWrap.firstElementChild || null;
      const menuBtn = rowWrap.querySelector("[data-repo-header-actions-menu-trigger]");
      const createBtn = [...rowWrap.querySelectorAll("button[data-repo-header-action]")].find(
        (b) => !b.hasAttribute("data-repo-header-actions-menu-trigger")
      );
      return { headerEl: hdr, iconEl, menuBtn, createBtn, repoId: hdr.getAttribute("data-repo-header-id") || "" };
    };
    if (targetRepoId) {
      for (const hdr of listRoot.querySelectorAll("[data-repo-header-id]")) {
        if (hdr.getAttribute("data-repo-header-id") === targetRepoId) {
          return extractParts(hdr);
        }
      }
    }
    for (const hdr of listRoot.querySelectorAll("[data-repo-header-id]")) {
      const aria = String(
        (hdr.parentElement || hdr).querySelector("[data-repo-header-actions-menu-trigger]")?.getAttribute("aria-label") ||
          hdr.textContent ||
          ""
      ).toLowerCase();
      const exactTitle = String(hdr.textContent || "").trim().toLowerCase();
      if (
        (cleanLbl && (exactTitle === cleanLbl || aria.startsWith(cleanLbl + " "))) ||
        (baseName && (exactTitle === baseName || aria.startsWith(baseName + " ")))
      ) {
        return extractParts(hdr);
      }
    }
    return null;
  }

  function closeOpenNativeRadixMenus() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  }

  // [ZH] 在已弹出的 Orca 原生 Radix 菜单底部无痕共生生长出我们的独创能力项（1:1 复刻原生 207px 几何尺寸、字号与悬停态，零割裂感）
  // [EN] Symbiotically grow our unique Code Harness innovations inside Orca's live native Radix `[role="menu"]`
  function augmentOpenNativeRadixMenu(extraItems, anchorPoint = null) {
    const menus = [...document.querySelectorAll('[data-radix-popper-content-wrapper] [role="menu"], [role="menu"][data-state="open"]')];
    const menuEl = menus[0];
    if (!menuEl) return false;
    for (const stale of menuEl.querySelectorAll(".mhh-radix-symbiotic-sep, .mhh-radix-symbiotic-item")) {
      stale.remove();
    }
    const valid = extraItems.filter(Boolean);
    if (!valid.length) return true;

    const sep = document.createElement("div");
    sep.setAttribute("role", "separator");
    sep.className = "mhh-radix-symbiotic-sep";
    menuEl.appendChild(sep);

    for (const item of valid) {
      const row = document.createElement("div");
      row.setAttribute("role", "menuitem");
      row.tabIndex = -1;
      row.className = "mhh-radix-symbiotic-item";
      const left = document.createElement("span");
      left.className = "mhh-ctx-item-left";
      if (item.harnessIcon) {
        const ic = document.createElement("span");
        ic.className = "mhh-ctx-glyph";
        ic.innerHTML = buildOemBrandSvg(item.harnessIcon);
        left.appendChild(ic);
      } else if (item.svgHtml) {
        const g = document.createElement("span");
        g.className = "mhh-ctx-glyph";
        g.innerHTML = item.svgHtml;
        left.appendChild(g);
      } else if (item.glyph) {
        const g = document.createElement("span");
        g.className = "mhh-ctx-glyph";
        g.textContent = item.glyph;
        left.appendChild(g);
      }
      const lbl = document.createElement("span");
      lbl.className = "mhh-ctx-item-lbl";
      lbl.textContent = item.label;
      left.appendChild(lbl);
      row.appendChild(left);
      if (item.hint) {
        const h = document.createElement("span");
        h.className = "mhh-ctx-hint";
        h.textContent = item.hint;
        row.appendChild(h);
      }
      row.addEventListener("mouseenter", () => {
        const focused = menuEl.querySelector('[role="menuitem"]:focus, [data-highlighted]');
        if (focused && focused !== row && typeof focused.blur === "function") focused.blur();
      });
      const triggerItem = (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeOpenNativeRadixMenus();
        setTimeout(() => item.onClick?.(), 15);
      };
      row.addEventListener("pointerup", triggerItem);
      row.addEventListener("click", triggerItem);
      menuEl.appendChild(row);
    }

    if (anchorPoint) {
      const popWrap = menuEl.closest("[data-radix-popper-content-wrapper]");
      if (popWrap) {
        const rect = menuEl.getBoundingClientRect();
        if (Math.hypot(rect.left - anchorPoint.x, rect.top - anchorPoint.y) > 48) {
          const mw = rect.width || 208;
          const mh = rect.height || 240;
          const clampedX = Math.min(Math.max(8, anchorPoint.x), Math.max(12, (window.innerWidth || 1200) - mw - 12));
          const clampedY = Math.min(Math.max(8, anchorPoint.y), Math.max(12, (window.innerHeight || 800) - mh - 12));
          popWrap.style.transform = `translate3d(${Math.round(clampedX)}px, ${Math.round(clampedY)}px, 0)`;
        }
      }
    }
    return true;
  }

  function isNavActive(kind, key) {
    return Boolean(key && activeNav.kind === kind && activeNav.key === key);
  }

  function setSingleActiveNav(kind, key, opts = {}) {
    const nextKind = String(kind || "");
    const nextKey = String(key || "");
    if (!opts.isAutoRestore) {
      userNavSeq += 1;
    }
    activeNav = { kind: nextKind, key: nextKey };
    if (nextKind === "session" && nextKey) {
      const hit = findLiveSessionRecordByKey(nextKey);
      if (hit?.project?.id) {
        collapsedProjectIds.delete(hit.project.id);
        expandedProjectSessionLists.add(hit.project.id);
      }
      pushHubNavHistory("session", nextKey, hit?.project?.path || hit?.session?.projectPath || "");
      writePersistedStageState({
        sessionKey: nextKey,
        projectId: hit?.project?.id || "",
        projectPath: hit?.project?.path || hit?.session?.projectPath || "",
      });
    } else if (nextKind === "project" && nextKey) {
      const proj = hubProjectsMeta.find((p) => p.id === nextKey) || null;
      collapsedProjectIds.delete(nextKey);
      pushHubNavHistory("project", nextKey, proj?.path || "");
      writePersistedStageState({
        projectId: nextKey,
        projectPath: proj?.path || "",
      });
    }
    renderUnifiedSidebarTree();
    syncAppRailBottomTools();
    if (!explorerSessionDrawer.hidden) {
      renderExplorerSessionDrawer();
      ensurePixelPrismLoop();
    }
  }

  function ensureInitialActiveNav() {
    if (activeNav.kind && activeNav.key) {
      if (activeNav.kind === "session" && findLiveSessionRecordByKey(activeNav.key)) return;
      if (activeNav.kind === "project" && hubProjectsMeta.some((p) => p.id === activeNav.key)) return;
      if (activeNav.kind !== "session" && activeNav.kind !== "project") return;
    }
    const persisted = readPersistedStageState();
    if (persisted?.sessionKey) {
      const hit = findLiveSessionRecordByKey(persisted.sessionKey);
      if (hit) {
        if (hit.project?.id) {
          collapsedProjectIds.delete(hit.project.id);
          expandedProjectSessionLists.add(hit.project.id);
        }
        activeNav = { kind: "session", key: persisted.sessionKey };
        pushHubNavHistory("session", persisted.sessionKey, hit.project?.path || hit.session?.projectPath || "");
        return;
      }
    }
    if (persisted?.projectId) {
      const pHit = hubProjectsMeta.find((p) => p.id === persisted.projectId);
      if (pHit) {
        const pLead = (pHit.sessions || [])[0];
        if (pLead) {
          activeNav = { kind: "session", key: `${pLead.harness}:${pLead.id}` };
          pushHubNavHistory("session", activeNav.key, pHit.path || "");
        } else {
          activeNav = { kind: "project", key: pHit.id };
          pushHubNavHistory("project", pHit.id, pHit.path || "");
        }
        return;
      }
    }
    const focusProj =
      hubProjectsMeta.find((p) => p.id === hubFocusedProjectId) ||
      (hubFocusedProjectPath
        ? hubProjectsMeta.find((p) => canonicalOrcaPathKey(p.path) === canonicalOrcaPathKey(hubFocusedProjectPath))
        : null) ||
      hubProjectsMeta[0] ||
      null;
    if (focusProj) {
      const topSess = (focusProj.sessions || [])[0];
      if (topSess) {
        activeNav = { kind: "session", key: `${topSess.harness}:${topSess.id}` };
        pushHubNavHistory("session", activeNav.key, focusProj.path || "");
      } else {
        activeNav = { kind: "project", key: focusProj.id };
        pushHubNavHistory("project", focusProj.id, focusProj.path || "");
      }
      return;
    }
    if (hubStandaloneSessions[0]) {
      const s = hubStandaloneSessions[0];
      activeNav = { kind: "session", key: `${s.harness}:${s.id}` };
      pushHubNavHistory("session", activeNav.key, "");
    }
  }

  function toggleNativeSidebarPassthrough() {
    // 已彻底统一原生 Orca 会话与跨厂商会话至单一共生树，永久禁用双层透视隐藏层
    peekNativeSidebar = false;
    delete document.documentElement.dataset.mhhSidebarPassthrough;
    unifiedTree.removeAttribute("data-native-passthrough");
    renderUnifiedSidebarTree();
    return false;
  }

  async function requestProjectDirectoryEntries(dirPath) {
    if (!dirPath || dirLoadingPaths.has(dirPath)) return;
    dirLoadingPaths.add(dirPath);
    try {
      const res = await invokeGatewayRpc("hub.sidebarMessage", { type: "listFiles", dirPath }, "sidebar");
      const msg = Array.isArray(res?.messages)
        ? res.messages.find((m) => m && m.type === "dirEntries" && m.dirPath)
        : null;
      if (msg && msg.ok) {
        dirEntriesCache.set(dirPath, Array.isArray(msg.entries) ? msg.entries : []);
        if (msg.dirPath !== dirPath) {
          dirEntriesCache.set(msg.dirPath, Array.isArray(msg.entries) ? msg.entries : []);
        }
      } else {
        dirEntriesCache.set(dirPath, []);
      }
    } finally {
      dirLoadingPaths.delete(dirPath);
      renderUnifiedSidebarTree();
    }
  }

  function openConversationContextMenu(ev, s, fallbackProjPath = "") {
    const projPath = s.projectPath || fallbackProjPath || "";
    const actLike = {
      harness: s.harness,
      sessionId: s.id,
      title: s.title,
      projectPath: projPath,
      projectName: s.projectName || "",
      filePath: s.filePath || "",
    };
    const otherHarnesses = ["antigravity", "codex", "claude"].filter((h) => h !== s.harness);
    const labelFor = (h) => (h === "codex" ? "Codex" : h === "claude" ? "Claude" : "Antigravity");
    openFloatingContextMenu(ev, "", [
      {
        harnessIcon: s.harness,
        label: L(
          `\u4ee5 ${labelFor(s.harness)} \u7ee7\u7eed`,
          `Continue in ${labelFor(s.harness)}`
        ),
        onClick: () => void launchLiveContinuationInOrcaChat(actLike, "", s.harness),
      },
      ...otherHarnesses.map((targetH) => ({
        harnessIcon: targetH,
        label: L(
          `\u8f6c\u4ea4 ${labelFor(targetH)} \u63a5\u7eed`,
          `Hand off to ${labelFor(targetH)}`
        ),
        onClick: () => void launchLiveContinuationInOrcaChat(actLike, "", targetH),
      })),
      {
        glyph: ">_",
        label: L("\u7ec8\u7aef\u7eed\u804a", "Continue in Terminal"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "resumeCliInOrcaPane",
              targetHarness: s.harness,
              sessionId: s.id,
              projectPath: projPath,
              title: s.title || "",
            },
            "sidebar"
          ),
      },
      { separator: true },
      {
        svgHtml: build3dRotatingMemoryPrismSvg(),
        label:
          s.memoryCount > 0
            ? `${L("\u4f1a\u8bdd\u8bb0\u5fc6", "Conversation Memory")} (${s.memoryCount})`
            : L("\u4f1a\u8bdd\u8bb0\u5fc6", "Conversation Memory"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "viewMergedMemory", harness: s.harness, sessionId: s.id },
            "sidebar"
          ),
      },
      {
        glyph: "⊕",
        label: L("7D \u5408\u5e76\u5386\u53f2\u4e0e\u8bb0\u5fc6\u2026", "7D Merge History & Memory…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "mergeSessionHistories", harness: s.harness, sessionId: s.id },
            "sidebar"
          ),
      },
      s.isMergedGroup
        ? {
            glyph: "⊖",
            label: L("\u89e3\u9664\u5408\u5e76\u5206\u7ec4", "Dissolve Merged Group"),
            onClick: () =>
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                { type: "dissolveHistoryGroup", harness: s.harness, sessionId: s.id },
                "sidebar"
              ),
          }
        : null,
      { separator: true },
      {
        glyph: "⌖",
        label: s.pinned
          ? L("\u53d6\u6d88\u7f6e\u9876", "Unpin Conversation")
          : L("\u7f6e\u9876\u5bf9\u8bdd", "Pin Conversation"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "togglePinSession", harness: s.harness, sessionId: s.id, pinned: !s.pinned },
            "sidebar"
          ),
      },
      {
        glyph: "✎",
        label: L("\u91cd\u547d\u540d\u2026", "Rename…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "renameSession", harness: s.harness, sessionId: s.id, currentTitle: s.title },
            "sidebar"
          ),
      },
      {
        glyph: "⇄",
        label: L("\u79fb\u81f3\u5176\u4ed6\u9879\u76ee\u2026", "Move to Project…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "moveSessionToProject", harness: s.harness, sessionId: s.id, title: s.title },
            "sidebar"
          ),
      },
      {
        glyph: "⧉",
        label: L("\u590d\u5236\u4f1a\u8bdd ID", "Copy Session ID"),
        onClick: () => {
          navigator.clipboard?.writeText(String(s.id || "")).then(() => {
            showTopToast(L("\u5df2\u590d\u5236\u4f1a\u8bdd ID", "Copied Session ID"));
          });
        },
      },
      { separator: true },
      {
        glyph: "✕",
        label: L("\u5220\u9664\u5bf9\u8bdd\u2026", "Delete Conversation…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "deleteSession",
              harness: s.harness,
              sessionId: s.id,
              title: s.title || "",
              filePath: s.filePath || "",
              lang: isOrcaZh() ? "zh" : "en",
            },
            "sidebar"
          ),
      },
    ]);
  }

  function buildSymbioticHarnessItemsForProject(proj, { includeNativeRepoSettings = false } = {}) {
    const repoMeta = includeNativeRepoSettings ? findOrcaRepoMetaForPath(proj?.path, proj?.name) : null;
    return [
      repoMeta
        ? {
            glyph: "◈",
            label: L("\u66f4\u6539\u9879\u76ee\u56fe\u6807\u2026", "Change Project Icon…"),
            onClick: () => void openNativeOrcaRepoSettings(proj.path, { iconSection: true, fallbackLabel: proj.name }),
          }
        : null,
      repoMeta
        ? {
            glyph: "⚙",
            label: L("\u9879\u76ee\u8bbe\u7f6e\u2026", "Project Settings…"),
            onClick: () => void openNativeOrcaRepoSettings(proj.path, { iconSection: false, fallbackLabel: proj.name }),
          }
        : null,
      {
        svgHtml: build3dRotatingMemoryPrismSvg(),
        label: L("\u5171\u4eab\u8bb0\u5fc6", "Shared Memory"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "openProjectMemory", projectPath: proj.path, projectName: proj.name },
            "sidebar"
          ),
      },
      {
        glyph: "⊞",
        label: L("7D \u5408\u5e76\u4e0e\u8fde\u7eed\u6027\u2026", "7D Merger & Continuity…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "openMergerCenter", projectPath: proj.path, projectName: proj.name },
            "sidebar"
          ),
      },
      proj.dirtyCount > 0
        ? {
            harnessIcon: "codex",
            label: L(
              `AI \u5ba1\u67e5\u672a\u63d0\u4ea4\u53d8\u66f4 (±${proj.dirtyCount})`,
              `AI Review Diff (±${proj.dirtyCount})`
            ),
            onClick: () =>
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                { type: "reviewGitDiff", repoRoot: proj.path, harness: "codex" },
                "sidebar"
              ),
          }
        : null,
      {
        glyph: ">_",
        label: L("\u5e95\u90e8\u7cfb\u7edf\u7ec8\u7aef", "Bottom System CLI"),
        onClick: () => setRightDockedTerminalOpen(true, proj.path, proj.name),
      },
    ].filter(Boolean);
  }

  function openRepoHeaderContextMenu(ev, grp) {
    ev.preventDefault();
    ev.stopPropagation();
    closeFloatingContextMenu();
    const anchorRect =
      ev.currentTarget instanceof Element ? ev.currentTarget.getBoundingClientRect() : null;
    const clientX = ev.type === "click" && anchorRect ? Math.round(anchorRect.left) : Number(ev.clientX) || 120;
    const clientY = ev.type === "click" && anchorRect ? Math.round(anchorRect.bottom + 4) : Number(ev.clientY) || 120;
    const nativeRepo = findNativeOrcaRepoHeaderDom(grp.headerLabel, grp.headerPath);
    if (nativeRepo?.menuBtn) {
      const extra = [
        ...buildSymbioticHarnessItemsForProject(grp.ownerProj, { includeNativeRepoSettings: false }),
        {
          glyph: "✦",
          label: L("\u78c1\u76d8 AI \u751f\u6001\u5bf9\u9f50\u2026", "AI Ecosystem Alignment…"),
          onClick: () =>
            void invokeGatewayRpc("hub.sidebarMessage", { type: "openEcosystemAlignModal" }, "sidebar"),
        },
      ];
      setTimeout(() => {
        nativeRepo.menuBtn.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" })
        );
        nativeRepo.menuBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
        const tryAugment = (attempt = 0) => {
          if (augmentOpenNativeRadixMenu(extra, { x: clientX, y: clientY })) return;
          if (attempt < 2) {
            setTimeout(() => tryAugment(attempt + 1), 36);
          } else {
            openProjectContextMenu(ev, grp.ownerProj, { skipNativeLookup: true });
          }
        };
        setTimeout(() => tryAugment(0), 26);
      }, 0);
      return;
    }
    openProjectContextMenu(ev, grp.ownerProj);
  }

  function openProjectContextMenu(ev, proj, opts = {}) {
    ev.preventDefault();
    ev.stopPropagation();
    closeFloatingContextMenu();
    const anchorRect =
      ev.currentTarget instanceof Element && ev.type === "click"
        ? ev.currentTarget.getBoundingClientRect()
        : null;
    const clientX = anchorRect ? Math.round(anchorRect.left) : Number(ev.clientX) || 140;
    const clientY = anchorRect ? Math.round(anchorRect.bottom + 4) : Number(ev.clientY) || 180;

    if (!opts.skipNativeLookup && proj?.path) {
      const nativeWt = findNativeOrcaWorktreeDom(proj.path, {
        allowAncestor: true,
        syncVirtualScroll: true,
      });
      if (nativeWt?.surfaceEl) {
        const extra = buildSymbioticHarnessItemsForProject(proj, { includeNativeRepoSettings: true });
        setTimeout(() => {
          nativeWt.surfaceEl.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              button: 2,
              buttons: 2,
              pointerType: "mouse",
              clientX,
              clientY,
            })
          );
          nativeWt.surfaceEl.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              view: window,
              button: 2,
              buttons: 2,
              clientX,
              clientY,
            })
          );
          const tryAugmentWt = (attempt = 0) => {
            if (augmentOpenNativeRadixMenu(extra, { x: clientX, y: clientY })) return;
            if (attempt < 2) {
              setTimeout(() => tryAugmentWt(attempt + 1), 38);
            } else {
              openProjectContextMenu(ev, proj, { skipNativeLookup: true });
            }
          };
          setTimeout(() => tryAugmentWt(0), 26);
        }, 0);
        return;
      }
    }

    // 兜底窄版本地化菜单（用于尚未注册到 Orca 原生工作树列表的外部磁盘项目或离线测试）
    openFloatingContextMenu(ev, "", [
      ...buildSymbioticHarnessItemsForProject(proj, { includeNativeRepoSettings: true }),
      { separator: true },
      {
        svgHtml: buildQuietMonoFolderSvg(),
        label: L("\u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u6253\u5f00", "Open in Right Explorer"),
        onClick: () => void openProjectInOrcaRightPanel(proj.path, "explorer", proj.id),
      },
      {
        glyph: "⑂",
        label: L("\u67e5\u770b Git \u53d8\u66f4", "Open Git Source Control"),
        hint: proj.dirtyCount > 0 ? `±${proj.dirtyCount}` : "",
        onClick: () => void openProjectInOrcaRightPanel(proj.path, "source-control", proj.id),
      },
      {
        glyph: "✦",
        label: L("\u78c1\u76d8 AI \u751f\u6001\u5bf9\u9f50\u2026", "AI Ecosystem Alignment…"),
        onClick: () =>
          void invokeGatewayRpc("hub.sidebarMessage", { type: "openEcosystemAlignModal" }, "sidebar"),
      },
      { separator: true },
      {
        glyph: "✎",
        label: L("\u91cd\u547d\u540d\u2026", "Rename…"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "renameProject", projectId: proj.id, projectPath: proj.path, currentName: proj.name },
            "sidebar"
          ),
      },
      {
        glyph: "↗",
        label: L("\u5728 Finder \u4e2d\u663e\u793a", "Reveal in Finder"),
        onClick: () =>
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "revealInFinder", targetPath: proj.path },
            "sidebar"
          ),
      },
    ]);
  }

  function normalizeClientSessionFiles(rawFiles, repoRoot = "") {
    if (!Array.isArray(rawFiles) || !rawFiles.length) return [];
    const normRoot = normalizePosix(repoRoot || "").toLowerCase();
    const seenPath = new Set();
    const deduped = [];
    for (const f of rawFiles) {
      if (!f || !f.path) continue;
      const np = normalizePosix(f.path);
      if (
        /\/(?:node_modules|dist|\.vscode-test|\.git|orca-plugin-bundle)\//.test(np) ||
        /\/rust\/target\//.test(np) ||
        /\/orca-plugin\/(?:main\.mjs|orca-plugin\.json|mcp\/|media\/|native\/|themes\/|terminal\/|assets\/|panel\/orcaPrismClient\.js|panel\/orcaCatalog\.js)/.test(
          np
        )
      ) {
        continue;
      }
      const pKey = np.toLowerCase();
      if (seenPath.has(pKey)) continue;
      seenPath.add(pKey);
      deduped.push({ ...f, _normP: np, _base: np.split("/").pop() || f.name || np });
    }
    if (normRoot) {
      const inRootBases = new Set(
        deduped
          .filter((it) => it._normP.toLowerCase().startsWith(normRoot + "/"))
          .map((it) => it._base.toLowerCase())
      );
      if (inRootBases.size > 0) {
        for (let i = deduped.length - 1; i >= 0; i--) {
          const it = deduped[i];
          if (!it.linked && !it._normP.toLowerCase().startsWith(normRoot + "/") && inRootBases.has(it._base.toLowerCase())) {
            deduped.splice(i, 1);
          }
        }
      }
    }
    const GENERIC_SEG = new Set(["src", "lib", "app", "crates", "packages", "panel", "host", "prism"]);
    const byBase = new Map();
    for (const it of deduped) {
      const k = it._base.toLowerCase();
      if (!byBase.has(k)) byBase.set(k, []);
      byBase.get(k).push(it);
    }
    for (const grp of byBase.values()) {
      if (grp.length <= 1) {
        grp[0].displayName = grp[0].name || grp[0]._base;
        continue;
      }
      for (const it of grp) {
        if (it.name && it.name.includes("/")) {
          it.displayName = it.name;
          continue;
        }
        const segs = it._normP.split("/").filter(Boolean);
        segs.pop();
        let chosen = "";
        for (let idx = segs.length - 1; idx >= 0; idx--) {
          if (!GENERIC_SEG.has(segs[idx].toLowerCase())) {
            chosen = segs[idx];
            break;
          }
        }
        if (!chosen && segs.length) chosen = segs[segs.length - 1];
        it.displayName = chosen ? `${chosen}/${it._base}` : it._base;
      }
    }
    return deduped;
  }

  function renderSessionFileRow(f, sessKey, harness, repoRoot, { insideFolderGroup = false } = {}) {
    const fileNavKey = `${sessKey}::${f.path}`;
    const fActive = isNavActive("file", fileNavKey);
    const fRow = document.createElement("div");
    fRow.className = `mhh-ut-item mhh-ut-file-row${fActive ? " is-prism-active" : ""}`;
    fRow.dataset.sessionFilePath = f.path;
    fRow.dataset.harness = harness;
    fRow.title = f.relativePath || f.path;

    const badgeNode = buildFileTypeBadgeNode(f.path, f);
    const fname = document.createElement("span");
    fname.className = "mhh-ut-file-name mhh-ut-primary";
    const bareBase = f.path.split("/").pop() || f.name;
    fname.textContent = insideFolderGroup
      ? bareBase
      : f.displayName || f.name || bareBase;

    fRow.append(badgeNode, fname);
    if (fActive) {
      attachPrismWaveToElement(fRow, harness, "session");
    }
    fRow.draggable = true;
    fRow.addEventListener("dragstart", (ev) => {
      activeDragPayload = { kind: "fs", paths: [f.path], isDirectory: false };
      fRow.classList.add("is-dragging");
      try {
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = "copyLink";
          ev.dataTransfer.setData("text/plain", f.path);
          ev.dataTransfer.setData("text/uri-list", `file://${encodeURI(f.path)}`);
          ev.dataTransfer.setData("application/x-harness-hub-entry", JSON.stringify({ filePath: f.path }));
        }
      } catch {}
    });
    fRow.addEventListener("dragend", () => {
      fRow.classList.remove("is-dragging");
      activeDragPayload = null;
    });
    fRow.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setSingleActiveNav("file", fileNavKey);
      void openSmartFileOrArtifactInOrca({
        filePath: f.path,
        repoRoot,
        syncExplorer: true,
      });
    });
    return fRow;
  }

  // ============================================================================
  // [ZH] Screenshot 5 原生 Orca 左栏视觉图标构建器（16x16 圆角仓库徽标、Git 分叉 SVG、主工作树小屋 SVG、对话完成对勾 SVG）
  // [EN] Screenshot 5 Native Orca Left-Sidebar Visual Icon Builders (16x16 repo monogram, branch-fork, home, session check)
  // ============================================================================
  const ORCA_MONOGRAM_PALETTE = [
    { bg: "#2e2a52", fg: "#c8c2ff" }, // Indigo (like [AD])
    { bg: "#4e283c", fg: "#f5bed8" },
    { bg: "#1f3d39", fg: "#9de8db" }, // Teal
    { bg: "#263852", fg: "#b5d4ff" }, // Slate Blue
    { bg: "#463423", fg: "#f3cfa4" }, // Warm Amber
  ];

  const LUCIDE_FALLBACK_PATHS = {
    sparkles:
      '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>',
    database:
      '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
    box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
    brain: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    bookopen: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/>',
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  };
  const cachedNativeRepoIconHtmlById = new Map();

  function buildOrcaRepoMonogramNode(label = "", repoPath = "", explicitRepoId = "") {
    const badge = document.createElement("span");
    badge.className = "mhh-orca-repo-badge";
    const repoMeta = findOrcaRepoMetaForPath(repoPath, label, explicitRepoId);
    if (repoMeta?.repoIcon?.name) badge.dataset.repoIconName = String(repoMeta.repoIcon.name);
    if (repoMeta?.badgeColor) badge.dataset.repoBadgeColor = String(repoMeta.badgeColor);
    const iconCacheSig = `${repoMeta?.badgeColor || ""}::${JSON.stringify(repoMeta?.repoIcon || null)}`;

    const labelCacheKey = `label:${String(label || repoPath.split("/").pop() || "").trim().toLowerCase()}`;
    // 1) Prefer live native `[data-repo-header-id]` icon clone, cached by both repoId and canonical label across virtual scroll unmounts
    const nativeRepoDom = findNativeOrcaRepoHeaderDom(label, repoPath, repoMeta?.id || explicitRepoId || "");
    if (nativeRepoDom?.iconEl) {
      const innerSpan = nativeRepoDom.iconEl.firstElementChild || nativeRepoDom.iconEl;
      if (innerSpan) {
        const effId = repoMeta?.id || explicitRepoId || nativeRepoDom.repoId || "";
        if (effId) {
          cachedNativeRepoIconHtmlById.set(effId, { sig: iconCacheSig, html: innerSpan.outerHTML });
        }
        if (labelCacheKey !== "label:") {
          cachedNativeRepoIconHtmlById.set(labelCacheKey, { sig: iconCacheSig, html: innerSpan.outerHTML });
        }
        badge.classList.add("is-native-clone");
        badge.appendChild(innerSpan.cloneNode(true));
        return badge;
      }
    }
    const cachedKey =
      (repoMeta?.id && cachedNativeRepoIconHtmlById.has(repoMeta.id) && repoMeta.id) ||
      (explicitRepoId && cachedNativeRepoIconHtmlById.has(explicitRepoId) && explicitRepoId) ||
      (cachedNativeRepoIconHtmlById.has(labelCacheKey) && labelCacheKey) ||
      "";
    if (cachedKey) {
      const cached = cachedNativeRepoIconHtmlById.get(cachedKey);
      if (cached && cached.sig === iconCacheSig && cached.html) {
        badge.classList.add("is-native-clone");
        badge.innerHTML = cached.html;
        return badge;
      }
    }

    // 2) 当原生虚拟列表滚出视口或离线环境下，直接读取 Orca Store / API 的 `repoIcon` 与 `badgeColor` 渲染
    if (repoMeta?.repoIcon && typeof repoMeta.repoIcon === "object") {
      const ri = repoMeta.repoIcon;
      const accent =
        repoMeta.badgeColor && repoMeta.badgeColor !== "#737373" ? repoMeta.badgeColor : "#8b5cf6";
      if (ri.type === "image" && ri.src) {
        const img = document.createElement("img");
        img.className = "mhh-orca-repo-img";
        img.src = ri.src;
        img.alt = "";
        img.draggable = false;
        badge.classList.add("is-native-clone");
        badge.appendChild(img);
        return badge;
      }
      if (ri.type === "emoji" && (ri.emoji || ri.value)) {
        badge.style.background = `color-mix(in srgb, ${accent} 18%, transparent)`;
        badge.style.fontSize = "11px";
        badge.textContent = String(ri.emoji || ri.value);
        return badge;
      }
      if (ri.type === "lucide" && ri.name) {
        const key = String(ri.name).replace(/[-_\s]/g, "").toLowerCase();
        const svgBody = LUCIDE_FALLBACK_PATHS[key] || LUCIDE_FALLBACK_PATHS.sparkles;
        badge.dataset.repoIconName = String(ri.name);
        badge.dataset.repoBadgeColor = accent;
        badge.style.background = `color-mix(in srgb, ${accent} 16%, transparent)`;
        badge.style.boxShadow = `inset 0 0 0 0.5px color-mix(in srgb, ${accent} 28%, transparent)`;
        badge.style.color = accent;
        badge.innerHTML = `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svgBody}</svg>`;
        return badge;
      }
    }

    const clean = String(repoMeta?.displayName || label || repoPath.split("/").pop() || "P").trim();
    const low = clean.toLowerCase();
    // Built-in Orca personal workspace uses native purple Sparkles emblem (#8b5cf6)
    if (!repoMeta && low === "orca") {
      const accent = "#8b5cf6";
      badge.dataset.repoIconName = "Sparkles";
      badge.dataset.repoBadgeColor = accent;
      badge.style.background = `color-mix(in srgb, ${accent} 16%, transparent)`;
      badge.style.boxShadow = `inset 0 0 0 0.5px color-mix(in srgb, ${accent} 28%, transparent)`;
      badge.style.color = accent;
      badge.innerHTML = `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LUCIDE_FALLBACK_PATHS.sparkles}</svg>`;
      return badge;
    }
    // Pixel-checkerboard emblem fallback when no custom GitHub/Lucide repoIcon is configured
    if (!repoMeta && (low.includes("harness-hub") || low === "code harness")) {
      badge.style.background = "#e8f0f2";
      badge.innerHTML =
        `<svg width="14" height="14" viewBox="0 0 12 12" aria-hidden="true">` +
        `<rect width="12" height="12" rx="2" fill="#e6f2f0"/>` +
        `<rect x="0" y="0" width="3" height="3" fill="#77c3b8"/><rect x="6" y="0" width="3" height="3" fill="#77c3b8"/>` +
        `<rect x="3" y="3" width="3" height="3" fill="#9bd5cc"/><rect x="9" y="3" width="3" height="3" fill="#77c3b8"/>` +
        `<rect x="0" y="6" width="3" height="3" fill="#9bd5cc"/><rect x="6" y="6" width="3" height="3" fill="#77c3b8"/>` +
        `<rect x="3" y="9" width="3" height="3" fill="#77c3b8"/><rect x="9" y="9" width="3" height="3" fill="#9bd5cc"/>` +
        `</svg>`;
      return badge;
    }
    const cjkMatch = clean.match(/[\u4e00-\u9fff]/);
    let monogram = "PR";
    if (cjkMatch) {
      monogram = cjkMatch[0];
    } else {
      const parts = clean.split(/[-_\s.]+/).filter(Boolean);
      monogram =
        parts.length >= 2
          ? (parts[0][0] + parts[1][0]).toUpperCase()
          : clean.slice(0, 2).toUpperCase();
    }
    if (repoMeta?.badgeColor && repoMeta.badgeColor !== "#737373") {
      badge.style.background = `color-mix(in srgb, ${repoMeta.badgeColor} 20%, transparent)`;
      badge.style.color = repoMeta.badgeColor;
      badge.style.boxShadow = `inset 0 0 0 0.5px color-mix(in srgb, ${repoMeta.badgeColor} 32%, transparent)`;
      badge.textContent = monogram;
      return badge;
    }
    let hash = 0;
    for (let i = 0; i < clean.length; i += 1) {
      hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
    }
    const tone = ORCA_MONOGRAM_PALETTE[hash % ORCA_MONOGRAM_PALETTE.length];
    badge.style.background = tone.bg;
    badge.style.color = tone.fg;
    badge.textContent = monogram;
    return badge;
  }

  function buildOrcaGitBranchSvg() {
    return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.74;flex-shrink:0" aria-hidden="true"><circle cx="5" cy="3.5" r="1.6"/><circle cx="5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M5 5.1v5.8"/><path d="M11.5 7.1c0 2.4-2.2 3-6.5 3.4"/></svg>`;
  }

  function buildOrcaHomeGlyphSvg() {
    return `<svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 7.2L8 2.6l5.5 4.6v5.7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/><path d="M6.3 13.9V9.6h3.4v4.3"/></svg>`;
  }

  function buildOrcaSessionCheckSvg() {
    return `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.4 8.4l2.9 2.9 6.3-6.5"/></svg>`;
  }

  // [ZH] 渲染单条会话行：融合 Screenshot 5 原生 Orca 单行清透质感（左侧呼吸灯/完成对勾 + 原厂图标 + 标题 + 本地化时间）与我们的 3D 像素棱镜涌浪及可展开关联文件
  // [EN] Render single conversation row: fuses Screenshot 5 native Orca single-line clarity with 3D Pixel Prism wave & expandable touched files
  function renderConversationEntry(s, fallbackProjPath = "") {
    const wrap = document.createElement("div");
    wrap.className = "mhh-ut-conv-wrap";
    const sessKey = `${s.harness}:${s.id}`;
    const active = isNavActive("session", sessKey);
    const files = Array.isArray(s.files) ? s.files : [];
    const displayFileCount = Math.max(Number(s.totalFileCount) || 0, files.length);
    const filesExpanded = expandedSessionFileKeys.has(sessKey);
    const hasCompletedAllSteps =
      Boolean(s.allStepsCompleted) ||
      (() => {
        const m = /^(\d+)\/(\d+)(?:\s*(?:·|\u00b7)\s*(.*))?$/.exec(String(s.phaseSummary || "").trim());
        return Boolean(m && Number(m[2]) > 0 && Number(m[1]) >= Number(m[2]) && !String(m[3] || "").trim());
      })();
    const isStreamingInInspector = activeInspectorStreamsBySessionKey.has(sessKey);
    const isWorking =
      isStreamingInInspector ||
      s.livePaneState === "working" ||
      (s.activityState === "running" && !hasCompletedAllSteps);

    const row = document.createElement("div");
    row.className = `mhh-ut-item mhh-ut-conv-row${active ? " is-prism-active" : ""}`;
    row.style.alignItems = "center";
    row.style.padding = "4.5px 7px";
    row.style.gap = "6px";
    row.dataset.sessionKey = sessKey;
    row.dataset.harness = s.harness;

    // 前置固定单槽位原厂模型图标；运行态呼吸灯与 VS Code 1:1 对齐置于右侧深色 3D 像素棱镜尾端（彻底解决浅色主题下左端白底白点隐形与图标跳位问题）
    const ic = document.createElement("span");
    ic.className = "mhh-nc-icon";
    ic.style.marginTop = "0";
    ic.innerHTML = buildOemBrandSvg(s.harness);
    row.appendChild(ic);

    const titleEl = document.createElement("div");
    titleEl.className = "mhh-ut-primary";
    titleEl.textContent = s.title;
    row.appendChild(titleEl);

    const liveQueuedCount = Array.isArray(hubPromptQueuesBySessionKey[sessKey])
      ? hubPromptQueuesBySessionKey[sessKey].length
      : Number(s.queuedPromptCount) || 0;
    if (liveQueuedCount > 0) {
      const qBadge = document.createElement("span");
      qBadge.className = "mhh-ut-queue-badge";
      qBadge.textContent = `\u23f3 ${liveQueuedCount}`;
      qBadge.title = L(
        `${liveQueuedCount} \u6761\u5f85\u529e\u6307\u4ee4\u6392\u961f\u4e2d`,
        `${liveQueuedCount} follow-up prompt(s) queued`
      );
      row.appendChild(qBadge);
    }

    if (isWorking) {
      const dot = document.createElement("span");
      dot.className = "mhh-breath-dot";
      dot.title = L("\u5bf9\u8bdd\u6b63\u5728\u8fd0\u884c\u4e2d", "Session running");
      row.appendChild(dot);
    }

    // [ZH] 去除左栏会话行内的 [记忆 · 4] 与不可折叠文件列表，悬停/选中时仅保留极简文件夹跳转图标，点击直达右侧统一「资源管理器」折叠树
    // [EN] Zero left-row pill clutter: subtle hover/active folder jump icon routes session files directly to Right-Sidebar Explorer
    if (files.length > 0) {
      const filesPill = document.createElement("button");
      filesPill.type = "button";
      filesPill.className = `mhh-ut-more-btn mhh-ut-files-toggle${explorerSessionTarget?.sessKey === sessKey ? " is-expanded" : ""}`;
      filesPill.dataset.toggleSessionFiles = sessKey;
      filesPill.innerHTML = buildFolderSvg();
      filesPill.title = L(
        `\u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u4e2d\u67e5\u770b\u672c\u6b21\u5bf9\u8bdd\u5173\u8054\u7684 ${displayFileCount} \u4e2a\u6587\u4ef6`,
        `Reveal ${displayFileCount} session file(s) in Right-Sidebar Explorer`
      );
      filesPill.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void openSessionFilesInRightExplorer(s, s.projectPath || fallbackProjPath || "");
      });
      row.appendChild(filesPill);
    }

    const ageStr = formatOrcaRelativeAge(s.updatedAt);
    if (ageStr) {
      const ageEl = document.createElement("span");
      ageEl.className = "mhh-ut-age";
      ageEl.textContent = ageStr;
      row.appendChild(ageEl);
    }

    if (active) {
      attachPrismWaveToElement(row, s.harness, "session");
    }

    // Native Drag-and-Drop: Drag Conversation onto Conversation -> 7D History & Memory Merger; Drag onto Project -> Transfer
    row.draggable = true;
    row.addEventListener("dragstart", (ev) => {
      activeDragPayload = {
        kind: "session",
        sessionKey: sessKey,
        title: s.title,
        harness: s.harness,
        projectPath: s.projectPath || fallbackProjPath || "",
      };
      row.classList.add("is-dragging");
      try {
        ev.dataTransfer?.setData("text/plain", sessKey);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "copyMove";
      } catch {}
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("is-dragging");
      activeDragPayload = null;
    });
    row.addEventListener("dragover", (ev) => {
      if (activeDragPayload?.kind === "session") {
        if (activeDragPayload.sessionKey === sessKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        row.classList.add("is-drop-target");
        row.dataset.dropHint = L("\u2295 \u5408\u5e76\u5386\u53f2\u4e0e\u8bb0\u5fc6", "⊕ Merge History & Memory");
        return;
      }
      if (isFilesystemDragEvent(ev)) {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
        row.classList.add("is-drop-target");
        row.dataset.dropHint = L("📎 \u6253\u5f00\u5e76\u6302\u8f7d\u9644\u4ef6", "📎 Open & Attach");
      }
    });
    row.addEventListener("dragleave", () => {
      row.classList.remove("is-drop-target");
      delete row.dataset.dropHint;
    });
    row.addEventListener("drop", (ev) => {
      row.classList.remove("is-drop-target");
      delete row.dataset.dropHint;
      if (activeDragPayload?.kind === "session") {
        if (activeDragPayload.sessionKey === sessKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        const srcKey = activeDragPayload.sessionKey;
        activeDragPayload = null;
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          {
            type: "planContinuityMerger",
            mode: "session_into_session",
            sourceSessionKey: srcKey,
            targetSessionKey: sessKey,
          },
          "sidebar"
        );
        return;
      }
      if (isFilesystemDragEvent(ev)) {
        ev.preventDefault();
        ev.stopPropagation();
        void (async () => {
          const items = await extractDroppedFilesystemItems(ev);
          activeDragPayload = null;
          if (!items.length) return;
          addAttachmentsForSession(sessKey, items);
          setSingleActiveNav("session", sessKey);
          if (
            !threadInspector.hidden &&
            activeInspectedConversation &&
            `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === sessKey
          ) {
            activeComposerRefreshAttachments?.();
            activeComposerFocusInput?.();
          } else {
            await invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "openSession",
                harness: s.harness,
                sessionId: s.id,
                projectPath: s.projectPath || fallbackProjPath || "",
              },
              "sidebar"
            );
            activeComposerFocusInput?.();
          }
          showTopToast(`Attached ${items.length} item${items.length > 1 ? "s" : ""} to "${s.title}".`);
        })();
      }
    });

    row.addEventListener("click", () => {
      openSessionInStageByRecord(s, fallbackProjPath);
    });
    row.addEventListener("contextmenu", (ev) => openConversationContextMenu(ev, s, fallbackProjPath));
    wrap.appendChild(row);

    // 仅在会话真实运行中且尚未完成全部 N/N 步骤时才在会话行下方展示实时进度亮条；步骤全部完成（如 5/5）后自动隐藏
    const showWorkStrip = Boolean(isWorking && !hasCompletedAllSteps);
    if (showWorkStrip) {
      const strip = document.createElement("div");
      strip.className = "mhh-session-work-strip";

      const agentBtn = document.createElement("button");
      agentBtn.type = "button";
      agentBtn.className = "mhh-sws-agent";
      const statusText =
        s.phaseSummary || L("\u667a\u80fd\u4f53\u6267\u884c\u4e2d · \u67e5\u770b\u5b9e\u65f6\u8fdb\u5ea6", "Agent working · Live detail ↗");
      const miniDot = document.createElement("span");
      miniDot.className = "mhh-breath-dot";
      miniDot.style.width = "5px";
      miniDot.style.height = "5px";
      agentBtn.appendChild(miniDot);
      const stLbl = document.createElement("span");
      stLbl.style.overflow = "hidden";
      stLbl.style.textOverflow = "ellipsis";
      stLbl.textContent = statusText;
      agentBtn.appendChild(stLbl);
      agentBtn.title = L(
        "\u67e5\u770b\u6b63\u5728\u6267\u884c\u7684\u5b9e\u65f6\u6b65\u9aa4\u4e0e\u53f3\u680f\u5de5\u4f5c\u6d41\u770b\u677f",
        "Inspect live execution steps & sync Right-Sidebar Workflow"
      );
      agentBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openSessionInStageByRecord(s, fallbackProjPath);
      });
      strip.appendChild(agentBtn);
      wrap.appendChild(strip);
    }

    return wrap;
  }

  // [ZH] 渲染单个 Worktree / 项目卡片（单一前置语义图标 + 静息态仅显示相对时间，悬停按需披露操作，彻底消除 🏠 / ☆ / :4 等不明图标堆砌）
  // [EN] Render single Worktree / Project card with 1 clear leading icon, clean resting timestamp, and hover-only actions
  function renderProjectBranch(proj, childProjectsMap, depth = 0, opts = {}) {
    const branchWrap = document.createElement("div");
    branchWrap.className = "mhh-ut-branch-wrap";
    const visited = opts.visited instanceof Set ? opts.visited : new Set();
    if (!proj || visited.has(proj.id) || depth > 8) return branchWrap;
    const nextVisited = new Set(visited);
    nextVisited.add(proj.id);
    const isCollapsed = collapsedProjectIds.has(proj.id);
    const active = isNavActive("project", proj.id);
    const ownsActiveChild =
      (activeNav.kind === "session" &&
        (proj.sessions || []).some((s) => `${s.harness}:${s.id}` === activeNav.key)) ||
      (activeNav.kind === "file" &&
        (activeNav.key === `dir:${proj.path}` ||
          (proj.sessions || []).some((s) => activeNav.key.startsWith(`${s.harness}:${s.id}::`))));
    const isSelectedCapsule = active || ownsActiveChild;
    const harnesses = Array.isArray(proj.harnesses) && proj.harnesses.length ? proj.harnesses : ["antigravity"];
    const prismTheme = harnesses.length >= 2 ? `collab:${harnesses.join("+")}` : harnesses[0];
    const isCollab = harnesses.length >= 2;

    const wtCard = document.createElement("div");
    wtCard.className = `mhh-ut-wt-card${isSelectedCapsule ? " is-active-wt-card" : ""}`;
    const activeSessInProj =
      activeNav.kind === "session"
        ? (proj.sessions || []).find((s) => `${s.harness}:${s.id}` === activeNav.key)
        : null;
    wtCard.dataset.harness = activeSessInProj?.harness || harnesses[0];
    if (isCollab && !activeSessInProj) wtCard.dataset.collab = "1";

    const pRow = document.createElement("div");
    pRow.className = `mhh-ut-item mhh-ut-proj-row${isCollab ? " is-collab" : ""}${isSelectedCapsule ? " is-project-selected" : ""}`;
    pRow.dataset.projectId = proj.id;
    pRow.dataset.projectPath = proj.path || "";
    pRow.dataset.harness = harnesses[0];

    const nativeStoreMeta = proj.path
      ? orcaNativeMetaByPath.get(normalizePosix(proj.path).toLowerCase()) || null
      : null;
    const effectiveProjName =
      nativeStoreMeta?.displayName && proj.name === proj.folderBase
        ? nativeStoreMeta.displayName
        : proj.name;

    const glyph = document.createElement("span");
    glyph.className = "mhh-ut-proj-glyph";
    const isGitEntry = Boolean(proj.isGitRepo || proj.isGitWorktree || proj.branch);
    const projRepoMeta = findOrcaRepoMetaForPath(proj.path || "", proj.name || "", proj.orcaRepoId || "");
    if (depth > 0) {
      glyph.innerHTML = buildLayersProjectSvg(true);
    } else if (opts.isTopSingleProject) {
      const repoBadgeEl = buildOrcaRepoMonogramNode(
        projRepoMeta?.displayName || opts.groupHeaderLabel || effectiveProjName,
        proj.path,
        proj.orcaRepoId || ""
      );
      if (projRepoMeta) {
        repoBadgeEl.title = L("\u70b9\u51fb\u66f4\u6539\u9879\u76ee\u56fe\u6807", "Click to change project icon");
        repoBadgeEl.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void openNativeOrcaRepoSettings(proj.path, { iconSection: true, fallbackLabel: effectiveProjName });
        });
      }
      glyph.appendChild(repoBadgeEl);
    } else if (isGitEntry) {
      glyph.style.color = "var(--mhh-muted)";
      glyph.innerHTML = buildOrcaGitBranchSvg();
    } else {
      glyph.innerHTML = buildFolderSvg();
    }

    const nameEl = document.createElement("span");
    nameEl.className = "mhh-ut-primary";
    nameEl.textContent = effectiveProjName;
    nameEl.title = `${effectiveProjName}\n${proj.path || ""}`;
    pRow.append(glyph, nameEl);

    const badges = document.createElement("span");
    badges.className = "mhh-repo-hub-badges";

    if (nativeStoreMeta?.isUnread) {
      const unreadDot = document.createElement("span");
      unreadDot.style.width = "6px";
      unreadDot.style.height = "6px";
      unreadDot.style.borderRadius = "50%";
      unreadDot.style.background = "#60a5fa";
      unreadDot.style.flexShrink = "0";
      unreadDot.title = L("\u672a\u8bfb", "Unread");
      badges.appendChild(unreadDot);
    }

    // 无论项目处于展开或折叠态，只要内部有运行中的任务均同步呈现呼吸灯（与 VS Code 1:1 对齐，修复 Screenshot 7）
    const hasStreamingChild = (proj.sessions || []).some((s) =>
      activeInspectorStreamsBySessionKey.has(`${s.harness}:${s.id}`)
    );
    if (proj.activityState === "running" || hasStreamingChild) {
      const dot = document.createElement("span");
      dot.className = "mhh-breath-dot";
      dot.title = L("\u9879\u76ee\u6709\u6b63\u5728\u8fd0\u884c\u7684\u667a\u80fd\u4f53\u4efb\u52a1", "Active agent task running in project");
      badges.appendChild(dot);
    }

    if (proj.dirtyCount > 0) {
      const gitBtn = document.createElement("button");
      gitBtn.type = "button";
      gitBtn.className = "mhh-ut-more-btn mhh-git-delta";
      gitBtn.style.width = "auto";
      gitBtn.style.padding = "0 3px";
      gitBtn.textContent = `±${proj.dirtyCount}`;
      gitBtn.title = L(
        `${proj.dirtyCount} \u5904\u672a\u63d0\u4ea4\u53d8\u66f4 · \u70b9\u51fb\u5728\u53f3\u4fa7\u6e90\u4ee3\u7801\u63a7\u5236\u4e2d\u67e5\u770b`,
        `${proj.dirtyCount} uncommitted change(s) · Click to inspect in Right Git Source Control`
      );
      gitBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setSingleActiveNav("project", proj.id);
        void openProjectInOrcaRightPanel(proj.path, "source-control", proj.id);
      });
      badges.appendChild(gitBtn);
    }

    const latestTs =
      Number(proj.updatedAt) ||
      Math.max(0, ...(proj.sessions || []).map((s) => Number(s.updatedAt) || 0));
    const projAge = formatOrcaRelativeAge(latestTs);
    if (projAge) {
      const ageSpan = document.createElement("span");
      ageSpan.className = "mhh-ut-age";
      ageSpan.textContent = projAge;
      badges.appendChild(ageSpan);
    }

    if (proj.path) {
      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "mhh-ut-more-btn";
      expBtn.dataset.projectExplorerPath = proj.path;
      expBtn.title = L("\u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u4e2d\u6253\u5f00\u76ee\u5f55", "Open folder in Right Explorer");
      expBtn.innerHTML = buildFolderSvg();
      expBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void openProjectInOrcaRightPanel(proj.path, "explorer", proj.id);
      });
      badges.appendChild(expBtn);
    }

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "mhh-ut-more-btn";
    moreBtn.textContent = "⋯";
    moreBtn.title = L("\u9879\u76ee\u64cd\u4f5c\uff08\u5171\u4eab\u8bb0\u5fc6\u3001\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u3001Git\u3001\u53f3\u4e0b\u89d2\u7ec8\u7aef\u3001\u5408\u5e76\u5ba1\u8ba1\uff09", "Project actions");
    moreBtn.addEventListener("click", (ev) => openProjectContextMenu(ev, proj));
    badges.appendChild(moreBtn);

    pRow.appendChild(badges);

    const visibleSessions = (proj.sessions || []).filter(
      (s) => convFilterHarness === "all" || s.harness === convFilterHarness
    );

    if (proj.path) {
      pRow.draggable = true;
      pRow.addEventListener("dragstart", (ev) => {
        activeDragPayload = {
          kind: "project",
          projectId: proj.id,
          projectPath: proj.path,
          projectName: proj.name,
        };
        pRow.classList.add("is-dragging");
        try {
          ev.dataTransfer?.setData("text/plain", proj.path);
          if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "copyMove";
        } catch {}
      });
      pRow.addEventListener("dragend", () => {
        pRow.classList.remove("is-dragging");
        activeDragPayload = null;
      });
      pRow.addEventListener("dragover", (ev) => {
        if (activeDragPayload?.kind === "session" || activeDragPayload?.kind === "project") {
          if (activeDragPayload.kind === "project" && activeDragPayload.projectId === proj.id) return;
          ev.preventDefault();
          ev.stopPropagation();
          pRow.classList.add("is-drop-target");
          pRow.dataset.dropHint =
            activeDragPayload.kind === "session"
              ? L("⇄ \u8fc1\u5165\u4f1a\u5e76\u540c\u6b65\u8bb0\u5fc6", "⇄ Transfer & Sync Memory")
              : L("⊞ \u90e8\u95e8\u7ea7\u5408\u5e76\u5ba1\u8ba1", "⊞ Department Merger");
          return;
        }
        if (isFilesystemDragEvent(ev)) {
          if (activeDragPayload?.kind === "fs" && activeDragPayload.paths?.[0] === proj.path) return;
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
          pRow.classList.add("is-drop-target");
          pRow.dataset.dropHint = L("📥 \u5bfc\u5165\u6587\u4ef6/\u76ee\u5f55", "📥 Import Files / Folders");
        }
      });
      pRow.addEventListener("dragleave", () => {
        pRow.classList.remove("is-drop-target");
        delete pRow.dataset.dropHint;
      });
      pRow.addEventListener("drop", (ev) => {
        pRow.classList.remove("is-drop-target");
        delete pRow.dataset.dropHint;
        if (activeDragPayload?.kind === "session" || activeDragPayload?.kind === "project") {
          if (activeDragPayload.kind === "project" && activeDragPayload.projectId === proj.id) return;
          ev.preventDefault();
          ev.stopPropagation();
          const payload = activeDragPayload;
          activeDragPayload = null;
          if (payload.kind === "session") {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "planContinuityMerger",
                mode: "session_into_project",
                sourceSessionKey: payload.sessionKey,
                targetProjectPath: proj.path,
                targetProjectName: proj.name,
              },
              "sidebar"
            );
          } else if (payload.kind === "project") {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "planContinuityMerger",
                mode: "project_into_project",
                sourceProjectPath: payload.projectPath,
                sourceProjectName: payload.projectName,
                targetProjectPath: proj.path,
                targetProjectName: proj.name,
              },
              "sidebar"
            );
          }
          return;
        }
        if (isFilesystemDragEvent(ev)) {
          ev.preventDefault();
          ev.stopPropagation();
          void (async () => {
            const items = await extractDroppedFilesystemItems(ev);
            activeDragPayload = null;
            if (items.length) promptSafeProjectImportModal(proj.path, proj.name, items);
          })();
        }
      });
    }

    pRow.addEventListener("click", () => {
      collapsedProjectIds.delete(proj.id);
      const leadSess =
        visibleSessions[0] || (convFilterHarness === "all" ? (proj.sessions || [])[0] : null) || null;
      if (leadSess) {
        openSessionInStageByRecord(leadSess, proj.path);
      } else {
        setSingleActiveNav("project", proj.id);
        if (isOrcaWorkspaceBoardOpen()) {
          void returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true });
        }
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          { type: "selectProjectRow", projectId: proj.id, projectPath: proj.path },
          "sidebar"
        );
      }
    });
    pRow.addEventListener("contextmenu", (ev) => openProjectContextMenu(ev, proj));
    wtCard.appendChild(pRow);

    if (!isCollapsed) {
      const nestedChildren = childProjectsMap.get(proj.id) || [];
      const normProjPath = normalizePosix(proj.path).toLowerCase();
      const siblingProjectPaths = new Set([
        ...hubProjectsMeta.map((x) => normalizePosix(x.path).toLowerCase()).filter(Boolean),
        ...hubOrcaWorkspaces.map((w) => normalizePosix(w?.path || "").toLowerCase()).filter(Boolean),
      ]);
      const extraWorktrees = (proj.worktrees || []).filter((wt) => {
        const p = normalizePosix(wt?.path || "").toLowerCase();
        if (!p || p === normProjPath || siblingProjectPaths.has(p)) return false;
        if (/\/(?:\.orca-preparing|\.multi-harness-hub\/maintenance)(?:\/|$)/i.test(p)) return false;
        if (/^detached@/i.test(String(wt?.branch || ""))) return false;
        return true;
      });

      const children = document.createElement("div");
      children.className = "mhh-ut-children";

      // 1) 未单独成项的附加 Git Worktree 分支行（如 `⑂ feat/per-workspace-env`）
      for (const wt of extraWorktrees) {
        const wtKey = `wt:${wt.path}`;
        const wtAct = isNavActive("worktree", wtKey);
        const wtRow = document.createElement("div");
        wtRow.className = `mhh-ut-item mhh-ut-branch-row${wtAct ? " is-prism-active" : ""}`;
        wtRow.title = `${wt.branch || wt.path}\n${L("\u70b9\u51fb\u5207\u6362\u5230\u8be5 Git \u5de5\u4f5c\u6811", "Click to switch to this Git worktree")}`;
        const bIc = document.createElement("span");
        bIc.style.display = "inline-flex";
        bIc.innerHTML = buildOrcaGitBranchSvg();
        const bLbl = document.createElement("span");
        bLbl.className = "mhh-ut-primary";
        bLbl.style.fontSize = "11.5px";
        bLbl.textContent = wt.branch || wt.path.split("/").pop();
        wtRow.append(bIc, bLbl);
        if (wtAct) {
          attachPrismWaveToElement(wtRow, prismTheme, "project");
        }
        wtRow.addEventListener("click", (ev) => {
          ev.stopPropagation();
          setSingleActiveNav("worktree", wtKey);
          void activateWorktreeInCenterStage(wt.path);
        });
        children.appendChild(wtRow);
      }

      // 2) 嵌套子项目
      for (const childProj of nestedChildren) {
        children.appendChild(renderProjectBranch(childProj, childProjectsMap, depth + 1, { visited: nextVisited }));
      }

      // 3) Native conversation rows + compact translucent `+N ›` fold capsule (always preview top 2 recent chats; fold only when >= 2 older idle chats remain)
      const isExpandedSessions = isSelectedCapsule || expandedProjectSessionLists.has(proj.id);
      const DIRECT_RECENT_CAP = 2;
      let directSessions = visibleSessions;
      let foldedSessions = [];
      if (!isExpandedSessions && visibleSessions.length >= DIRECT_RECENT_CAP + 2) {
        const priority = visibleSessions.filter((s) => s.activityState === "running" || s.pinned);
        const picked = priority.slice(0, DIRECT_RECENT_CAP);
        for (const s of visibleSessions) {
          if (picked.length >= DIRECT_RECENT_CAP) break;
          if (!picked.includes(s)) picked.push(s);
        }
        const pickedSet = new Set(picked);
        directSessions = visibleSessions.filter((s) => pickedSet.has(s));
        foldedSessions = visibleSessions.filter((s) => !pickedSet.has(s));
      }

      for (const s of directSessions) {
        children.appendChild(renderConversationEntry(s, proj.path));
      }

      if (foldedSessions.length > 0) {
        const foldBtn = document.createElement("button");
        foldBtn.type = "button";
        foldBtn.className = "mhh-ut-fold-pill";
        const fLeft = document.createElement("span");
        fLeft.className = "mhh-ut-fold-left";
        const icGroup = document.createElement("span");
        icGroup.className = "mhh-ut-fold-icons";
        const distinctFoldHarnesses = [...new Set(foldedSessions.map((s) => s.harness))].slice(0, 3);
        for (const fh of distinctFoldHarnesses) {
          const sp = document.createElement("span");
          sp.style.display = "inline-flex";
          sp.innerHTML = buildOemBrandSvg(fh);
          icGroup.appendChild(sp);
        }
        const plusCnt = document.createElement("span");
        plusCnt.textContent = `+${foldedSessions.length}`;
        fLeft.append(icGroup, plusCnt);
        const rChev = document.createElement("span");
        rChev.textContent = "›";
        foldBtn.append(fLeft, rChev);
        foldBtn.title = L(
          `\u5c55\u5f00\u5168\u90e8 ${visibleSessions.length} \u6761\u8de8\u6a21\u578b\u5386\u53f2\u4f1a\u8bdd`,
          `Expand all ${visibleSessions.length} conversations`
        );
        foldBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          expandedProjectSessionLists.add(proj.id);
          renderUnifiedSidebarTree();
        });
        children.appendChild(foldBtn);
      } else if (!isSelectedCapsule && expandedProjectSessionLists.has(proj.id) && visibleSessions.length >= DIRECT_RECENT_CAP + 2) {
        const collapseBtn = document.createElement("button");
        collapseBtn.type = "button";
        collapseBtn.className = "mhh-ut-fold-pill";
        collapseBtn.textContent = L("\u2039 \u6536\u8d77", "\u2039 Less");
        collapseBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          expandedProjectSessionLists.delete(proj.id);
          renderUnifiedSidebarTree();
        });
        children.appendChild(collapseBtn);
      }

      if (children.childElementCount > 0) {
        wtCard.appendChild(children);
      }
    }

    branchWrap.appendChild(wtCard);
    return branchWrap;
  }

  // [ZH] 在原生左栏 `[data-sidebar-projects-list]` 渲染共生树：不加冗余顶部筛选栏，按仓库家族（`[🏁] multi-harness-hub` -> `⑂ Code Harness` + `⑂ feat/per-workspace-env`）自然分组
  // [EN] Render Symbiotic Left-Sidebar Tree in `[data-sidebar-projects-list]` grouped by Orca Repo Family without foreign top filter bars
  function renderUnifiedSidebarTree() {
    if (disposed) return;
    ensureInitialActiveNav();
    unifiedTree.replaceChildren();

    const projectOwnedKeys = new Set();
    const countsByHarness = { antigravity: 0, codex: 0, claude: 0 };
    for (const p of hubProjectsMeta) {
      for (const s of p.sessions || []) {
        const k = `${s.harness}:${s.id}`;
        if (!projectOwnedKeys.has(k)) {
          projectOwnedKeys.add(k);
          if (countsByHarness[s.harness] !== undefined) countsByHarness[s.harness] += 1;
        }
      }
    }
    const cleanStandalone = hubStandaloneSessions.filter((s) => !projectOwnedKeys.has(`${s.harness}:${s.id}`));
    for (const s of cleanStandalone) {
      if (countsByHarness[s.harness] !== undefined) countsByHarness[s.harness] += 1;
    }
    const totalSessionCount = countsByHarness.antigravity + countsByHarness.codex + countsByHarness.claude;

    // [ZH] 顶栏多模型筛选胶囊：首项用直白「全部 N」取代晦涩的四宫格图标，0 会话项弱化透明度
    // [EN] Multi-model session filter chips: explicit "All N" label instead of cryptic 4-grid icon
    const filterBar = document.createElement("div");
    filterBar.className = "mhh-ut-filterbar";
    for (const [fkey, fCount, fIconHtml, fTip] of [
      ["all", totalSessionCount, "", L("\u663e\u793a\u5168\u90e8\u6a21\u578b\u4f1a\u8bdd", "Show all conversations")],
      ["antigravity", countsByHarness.antigravity, buildOemBrandSvg("antigravity"), "Antigravity"],
      ["codex", countsByHarness.codex, buildOemBrandSvg("codex"), "Codex"],
      ["claude", countsByHarness.claude, buildOemBrandSvg("claude"), "Claude"],
    ]) {
      const chip = document.createElement("button");
      chip.type = "button";
      const isZero = fkey !== "all" && fCount === 0;
      chip.className = `mhh-nc-chip${convFilterHarness === fkey ? " is-active" : ""}${isZero ? " is-zero" : ""}`;
      chip.dataset.filterHarness = fkey;
      chip.title = fTip;
      chip.innerHTML =
        fkey === "all"
          ? `<span>${L("\u5168\u90e8", "All")} ${fCount}</span>`
          : `<span style="display:inline-flex">${fIconHtml}</span><span>${fCount}</span>`;
      chip.addEventListener("click", (ev) => {
        ev.stopPropagation();
        convFilterHarness = convFilterHarness === fkey && fkey !== "all" ? "all" : fkey;
        renderUnifiedSidebarTree();
      });
      filterBar.appendChild(chip);
    }
    const spacer = document.createElement("span");
    spacer.className = "mhh-ut-toolbar-spacer";
    filterBar.append(spacer);
    unifiedTree.appendChild(filterBar);

    // [ZH] 全局去重项目层级：
    // 1. 凡在 Orca `st.repos` 中独立注册的顶层项目（如 `AI-Decade-Mastery-2016-2026`），一律尊从 Orca 顶层独立项目地位，绝不因磁盘路径前缀被吞入父目录造成嵌套重叠；
    // 2. 单目录非多工作树项目（如 `Orca`、`Still waters run Deep`、`AI_Decade_Mastery_Lab`）直接扁平渲染为单一项目卡片并挂载 1:1 原生图标，彻底消除 `静水流深 -> Still waters run Deep` / `Orca -> Orca` 双层重复行；
    // 3. 仅拥有多个 Git Worktree 的仓库（如 `multi-harness-hub` -> `⑂ Code Harness` + `⑂ feat/per-workspace-env`）才展示外层仓库家族头。
    const byId = new Map(hubProjectsMeta.map((p) => [p.id, p]));
    const childProjectsMap = new Map();
    const rootProjects = [];
    for (const p of hubProjectsMeta) {
      const pRepoMeta = findOrcaRepoMetaForPath(p.path || "", p.name || "", p.orcaRepoId || "");
      if (pRepoMeta?.hiddenFromSidebar) continue;
      const parentProj = p.parentProjectId ? byId.get(p.parentProjectId) : null;
      const parentRepoMeta = parentProj
        ? findOrcaRepoMetaForPath(parentProj.path || "", parentProj.name || "", parentProj.orcaRepoId || "")
        : null;
      const parentHidden = Boolean(parentRepoMeta?.hiddenFromSidebar);
      const sameCanonicalAsParent =
        parentProj && p.path && parentProj.path && canonicalOrcaPathKey(p.path) === canonicalOrcaPathKey(parentProj.path);
      const diffOrcaRepo =
        parentProj && p.orcaRepoId && parentProj.orcaRepoId && p.orcaRepoId !== parentProj.orcaRepoId;
      const isIndependentGitFamily =
        Boolean(p.isGitRepo || p.isGitWorktree || p.repoFamilyRoot) &&
        (!parentProj?.repoFamilyRoot ||
          canonicalOrcaPathKey(parentProj.repoFamilyRoot) !== canonicalOrcaPathKey(p.repoFamilyRoot || p.path));
      if (parentProj && !parentHidden && !pRepoMeta && !sameCanonicalAsParent && !diffOrcaRepo && !isIndependentGitFamily) {
        const arr = childProjectsMap.get(p.parentProjectId) || [];
        arr.push(p);
        childProjectsMap.set(p.parentProjectId, arr);
      } else {
        rootProjects.push(p);
      }
    }

    const repoGroups = [];
    const repoGroupByKey = new Map();
    for (const rp of rootProjects) {
      const famRoot = canonicalOrcaPathKey(rp.repoFamilyRoot || "");
      const nestedKids = childProjectsMap.get(rp.id) || [];
      const rpRepoMeta = findOrcaRepoMetaForPath(rp.path || "", rp.name || "", rp.orcaRepoId || "");
      const effectiveRepoId = String(rp.orcaRepoId || rpRepoMeta?.id || "");
      const groupKey = effectiveRepoId
        ? `repo:${effectiveRepoId}`
        : famRoot
          ? `fam:${famRoot}`
          : "";
      if (!groupKey && (rp.sessions || []).length === 0 && nestedKids.length > 0 && !rpRepoMeta) {
        repoGroups.push({
          repoId: "",
          headerLabel: rp.name,
          headerPath: rp.path,
          ownerProj: rp,
          members: nestedKids,
          repoOrderIdx: 999,
        });
        continue;
      }
      if (groupKey) {
        let grp = repoGroupByKey.get(groupKey);
        if (!grp) {
          const famRepoMeta = findOrcaRepoMetaForPath(
            rpRepoMeta?.path || rp.repoFamilyRoot || rp.path,
            rpRepoMeta?.displayName || rp.repoFamilyName || rp.name,
            effectiveRepoId
          );
          grp = {
            repoId: effectiveRepoId,
            headerLabel:
              famRepoMeta?.displayName ||
              (famRepoMeta?.path ? famRepoMeta.path.split("/").pop() : "") ||
              rp.repoFamilyName ||
              rp.folderBase ||
              rp.name,
            headerPath: famRepoMeta?.path || rp.repoFamilyRoot || rp.path,
            ownerProj: rp,
            members: [],
            repoOrderIdx: famRepoMeta?.orderIdx ?? 999,
          };
          repoGroupByKey.set(groupKey, grp);
          repoGroups.push(grp);
        }
        grp.members.push(rp);
      } else {
        repoGroups.push({
          repoId: "",
          headerLabel: rpRepoMeta?.displayName || rp.folderBase || rp.name,
          headerPath: rp.path,
          ownerProj: rp,
          members: [rp],
          repoOrderIdx: rpRepoMeta?.orderIdx ?? 999,
        });
      }
    }

    // 补充仅在 Orca 注册但尚无 AI 会话的原生工作区（按 `ws.repoId` 优先汇入所属仓库家族，如 `Orca` + `基本问题`、`multi-harness-hub` + `feat/per-workspace-env`）
    if (hubOrcaWorkspaces.length > 0) {
      const coveredPaths = new Set();
      for (const p of hubProjectsMeta) {
        if (p.path) coveredPaths.add(canonicalOrcaPathKey(p.path));
      }
      for (const ws of hubOrcaWorkspaces) {
        const normWs = canonicalOrcaPathKey(ws?.path || "");
        if (!normWs || coveredPaths.has(normWs)) continue;
        if (/\/(?:\.orca-preparing|\.multi-harness-hub\/maintenance)(?:\/|$)/i.test(normWs)) continue;
        if (/^detached@/i.test(String(ws?.branch || ws?.displayName || ws?.name || ""))) continue;
        const wsRepoId = String(ws?.repoId || "");
        const wsRepoMeta = findOrcaRepoMetaForPath(ws.path, ws.displayName || ws.name, wsRepoId);
        if (wsRepoMeta?.hiddenFromSidebar) continue;
        coveredPaths.add(normWs);
        const synthetic = {
          id: `orcaws:${ws.workspaceId || normWs}`,
          orcaRepoId: wsRepoId,
          name: ws.displayName || ws.name || ws.path.split("/").pop(),
          path: ws.path,
          folderBase: ws.path.split("/").pop(),
          isGitRepo: !ws.isFolder && Boolean(ws.repoId || ws.branch),
          isGitWorktree: !ws.isFolder && Boolean(ws.branch && ws.branch !== "main" && ws.branch !== "master"),
          branch: ws.branch || "",
          harnesses: [],
          dirtyCount: 0,
          sessions: [],
        };
        const matchedGrp =
          (wsRepoId && repoGroupByKey.get(`repo:${wsRepoId}`)) ||
          repoGroups.find((g) =>
            g.members.some((m) =>
              (m.worktrees || []).some((wt) => canonicalOrcaPathKey(wt?.path || "") === normWs)
            )
          ) ||
          null;
        if (matchedGrp) {
          // 若同一家族已有带真实会话的子工作区（如 `Orca` 下的 `基本问题`），不额外塞入与外层同名的 0 会话空根目录占位行
          const isRedundantRootPlaceholder =
            canonicalOrcaPathKey(ws.path) === canonicalOrcaPathKey(matchedGrp.headerPath) &&
            String(synthetic.name).trim().toLowerCase() === String(matchedGrp.headerLabel).trim().toLowerCase() &&
            matchedGrp.members.length >= 1;
          if (!isRedundantRootPlaceholder) {
            matchedGrp.members.push(synthetic);
          }
        } else {
          const grpObj = {
            repoId: wsRepoId,
            headerLabel: wsRepoMeta?.displayName || synthetic.name,
            headerPath: wsRepoMeta?.path || ws.path,
            ownerProj: synthetic,
            members: [synthetic],
            repoOrderIdx: wsRepoMeta?.orderIdx ?? 998,
          };
          if (wsRepoId) repoGroupByKey.set(`repo:${wsRepoId}`, grpObj);
          repoGroups.push(grpObj);
        }
      }
    }

    // 严格对齐 Orca 原生左栏项目排序
    repoGroups.sort((a, b) => (a.repoOrderIdx ?? 999) - (b.repoOrderIdx ?? 999));

    for (const grp of repoGroups) {
      const groupBox = document.createElement("div");
      groupBox.className = "mhh-orca-repo-group";
      const groupCollapseKey = `grp:${grp.headerPath || grp.ownerProj.id}`;
      const grpCollapsed = collapsedProjectIds.has(groupCollapseKey);

      const firstMember = grp.members[0] || null;
      const memberExtraWorktrees =
        firstMember && Array.isArray(firstMember.worktrees)
          ? firstMember.worktrees.filter(
              (wt) =>
                wt?.path &&
                canonicalOrcaPathKey(wt.path) !== canonicalOrcaPathKey(firstMember.path) &&
                !/\/(?:\.orca-preparing|\.multi-harness-hub\/maintenance)(?:\/|$)/i.test(wt.path) &&
                !/^detached@/i.test(String(wt?.branch || ""))
            )
          : [];
      const showOuterRepoHeader = Boolean(
        grp.headerLabel &&
          (grp.members.length > 1 ||
            memberExtraWorktrees.length > 0 ||
            (firstMember &&
              grp.repoId &&
              canonicalOrcaPathKey(firstMember.path) !== canonicalOrcaPathKey(grp.headerPath) &&
              String(firstMember.name || "").trim().toLowerCase() !== String(grp.headerLabel).trim().toLowerCase()))
      );

      if (showOuterRepoHeader) {
        const hdr = document.createElement("div");
        hdr.className = "mhh-ut-repo-hdr";
        const repoBadgeEl = buildOrcaRepoMonogramNode(grp.headerLabel, grp.headerPath, grp.repoId || "");
        if (findOrcaRepoMetaForPath(grp.headerPath, grp.headerLabel, grp.repoId || "")) {
          repoBadgeEl.title = L("\u70b9\u51fb\u66f4\u6539\u9879\u76ee\u56fe\u6807", "Click to change project icon");
          repoBadgeEl.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void openNativeOrcaRepoSettings(grp.headerPath, { iconSection: true, fallbackLabel: grp.headerLabel });
          });
        }
        hdr.appendChild(repoBadgeEl);
        const ttl = document.createElement("span");
        ttl.className = "mhh-ut-repo-title";
        ttl.textContent = grp.headerLabel;
        hdr.appendChild(ttl);

        const nativeRepoDom = findNativeOrcaRepoHeaderDom(grp.headerLabel, grp.headerPath);
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "mhh-ut-more-btn";
        moreBtn.textContent = "⋯";
        moreBtn.title =
          nativeRepoDom?.menuBtn?.getAttribute("aria-label") ||
          L("\u9879\u76ee\u64cd\u4f5c", "Project actions");
        moreBtn.addEventListener("click", (ev) => openRepoHeaderContextMenu(ev, grp));
        hdr.appendChild(moreBtn);

        if (nativeRepoDom?.createBtn) {
          const createWtBtn = document.createElement("button");
          createWtBtn.type = "button";
          createWtBtn.className = "mhh-ut-more-btn";
          createWtBtn.style.fontSize = "13.5px";
          createWtBtn.textContent = "+";
          createWtBtn.title =
            nativeRepoDom.createBtn.getAttribute("aria-label") ||
            L("\u521b\u5efa\u65b0\u5de5\u4f5c\u6811 / \u5de5\u4f5c\u533a", "Create worktree / workspace");
          createWtBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            nativeRepoDom.createBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          });
          hdr.appendChild(createWtBtn);
        }

        hdr.addEventListener("click", () => {
          if (collapsedProjectIds.has(groupCollapseKey)) collapsedProjectIds.delete(groupCollapseKey);
          else collapsedProjectIds.add(groupCollapseKey);
          renderUnifiedSidebarTree();
        });
        hdr.addEventListener("contextmenu", (ev) => openRepoHeaderContextMenu(ev, grp));
        groupBox.appendChild(hdr);
      }

      if (!showOuterRepoHeader || !grpCollapsed) {
        for (const member of grp.members) {
          const isTopSingleProject = !showOuterRepoHeader;
          if (String(member.id).startsWith("orcaws:")) {
            const wsAct = isNavActive("worktree", member.id);
            const wtCard = document.createElement("div");
            wtCard.className = `mhh-ut-wt-card${wsAct ? " is-active-wt-card" : ""}`;
            const wsRow = document.createElement("div");
            wsRow.className = `mhh-ut-item mhh-ut-proj-row${wsAct ? " is-prism-active" : ""}`;
            const ic = document.createElement("span");
            ic.className = "mhh-ut-proj-glyph";
            if (isTopSingleProject) {
              const repoBadgeEl = buildOrcaRepoMonogramNode(
                grp.headerLabel || member.name,
                member.path,
                grp.repoId || member.orcaRepoId || ""
              );
              if (findOrcaRepoMetaForPath(member.path, member.name)) {
                repoBadgeEl.title = L("\u70b9\u51fb\u66f4\u6539\u9879\u76ee\u56fe\u6807", "Click to change project icon");
                repoBadgeEl.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  void openNativeOrcaRepoSettings(member.path, { iconSection: true, fallbackLabel: member.name });
                });
              }
              ic.appendChild(repoBadgeEl);
            } else {
              ic.innerHTML = member.isGitRepo ? buildOrcaGitBranchSvg() : buildFolderSvg();
            }
            const lbl = document.createElement("span");
            lbl.className = "mhh-ut-primary";
            lbl.textContent = member.name;
            const wsBadges = document.createElement("span");
            wsBadges.className = "mhh-repo-hub-badges";
            if (member.path) {
              const expBtn = document.createElement("button");
              expBtn.type = "button";
              expBtn.className = "mhh-ut-more-btn";
              expBtn.title = L("\u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u4e2d\u6253\u5f00\u76ee\u5f55", "Open folder in Right Explorer");
              expBtn.innerHTML = buildFolderSvg();
              expBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                void openProjectInOrcaRightPanel(member.path, "explorer", member.id);
              });
              wsBadges.appendChild(expBtn);
            }
            const wsMoreBtn = document.createElement("button");
            wsMoreBtn.type = "button";
            wsMoreBtn.className = "mhh-ut-more-btn";
            wsMoreBtn.textContent = "⋯";
            wsMoreBtn.title = L("\u5de5\u4f5c\u533a\u64cd\u4f5c", "Workspace actions");
            wsMoreBtn.addEventListener("click", (ev) =>
              isTopSingleProject ? openRepoHeaderContextMenu(ev, grp) : openProjectContextMenu(ev, member)
            );
            wsBadges.appendChild(wsMoreBtn);
            wsRow.append(ic, lbl, wsBadges);
            if (wsAct) attachPrismWaveToElement(wsRow, "antigravity", "project");
            wsRow.addEventListener("click", () => {
              setSingleActiveNav("worktree", member.id);
              void activateWorktreeInCenterStage(member.path, member.id.replace(/^orcaws:/, ""));
            });
            wsRow.addEventListener("contextmenu", (ev) =>
              isTopSingleProject ? openRepoHeaderContextMenu(ev, grp) : openProjectContextMenu(ev, member)
            );
            wtCard.appendChild(wsRow);
            groupBox.appendChild(wtCard);
          } else {
            groupBox.appendChild(
              renderProjectBranch(member, childProjectsMap, 0, {
                isTopSingleProject,
                groupHeaderLabel: grp.headerLabel,
                groupHeaderPath: grp.headerPath,
              })
            );
          }
        }
      }
      unifiedTree.appendChild(groupBox);
    }

    // 底部独立会话（严格仅包含不属于任何项目的会话，且同步遵循顶栏模型筛选器）
    const visibleStandalone = cleanStandalone.filter(
      (s) => convFilterHarness === "all" || s.harness === convFilterHarness
    );
    if (visibleStandalone.length > 0) {
      const sep = document.createElement("div");
      sep.className = "mhh-ut-section-sep";
      sep.style.cursor = "pointer";
      const sepTitle = document.createElement("span");
      sepTitle.textContent = `${standaloneCollapsed ? "▸" : "▾"} ${L("\u72ec\u7acb\u4f1a\u8bdd", "Standalone")} (${visibleStandalone.length})`;
      const sepHint = document.createElement("span");
      sepHint.style.opacity = "0.68";
      sepHint.style.fontWeight = "500";
      sepHint.textContent = L("\u672a\u5f52\u5c5e\u9879\u76ee", "Unassigned");
      sep.append(sepTitle, sepHint);
      sep.addEventListener("click", () => {
        standaloneCollapsed = !standaloneCollapsed;
        renderUnifiedSidebarTree();
      });
      unifiedTree.appendChild(sep);

      if (!standaloneCollapsed) {
        for (const s of visibleStandalone) {
          unifiedTree.appendChild(renderConversationEntry(s, ""));
        }
      }
    }

    ensurePixelPrismLoop();
  }

  let lastPushedHostUiSig = "";
  function pushHostUiSyncToPluginPanel({ openProjectPicker = false } = {}) {
    if (cfg.enableSse === false) return;
    const profile = resolveHostThemeProfile();
    const { colorScheme, skinMode, hostTokens, hostFonts } = profile;
    const lang = isOrcaZh() ? "zh" : "en";
    const tab = "briefing";
    const tokSig = `${hostTokens.bg || ""}|${hostTokens.sidebar || ""}|${hostTokens.fg || ""}|${hostTokens.border || ""}`;
    const fontSig = `${hostFonts.sans || ""}|${hostFonts.mono || ""}|${hostFonts.smoothing || ""}`;
    const sig = `${colorScheme}::${skinMode}::${tokSig}::${fontSig}::${lang}::${tab}::${openProjectPicker ? Date.now() : 0}`;
    if (!openProjectPicker && sig === lastPushedHostUiSig) return;
    lastPushedHostUiSig = sig;
    void fetch(`${ORIGIN}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
      body: JSON.stringify({
        name: "hub.nexusMessage",
        input: {
          type: "syncHostUiContext",
          colorScheme,
          skinMode,
          hostTokens,
          hostFonts,
          lang,
          tab,
          unifiedEmbed: true,
          openProjectPicker,
        },
      }),
    }).catch(() => {});
  }

  // [ZH] 在右侧统一「资源管理器」顶部渲染 100% 支持逐级文件夹折叠的「本次对话关联文件」抽屉
  // [EN] Render 100% collapsible per-folder Session Files drawer at the top of Orca's unified Right-Sidebar Explorer
  function renderExplorerSessionDrawer() {
    if (!explorerSessionTarget || !Array.isArray(explorerSessionTarget.files) || explorerSessionTarget.files.length === 0) {
      explorerSessionDrawer.hidden = true;
      explorerSessionDrawer.replaceChildren();
      return;
    }
    const { sessKey, harness, title, repoRoot, files: rawDrawerFiles } = explorerSessionTarget;
    const files = normalizeClientSessionFiles(rawDrawerFiles, repoRoot);
    explorerSessionDrawer.hidden = false;
    explorerSessionDrawer.replaceChildren();

    const groups = new Map();
    for (const f of files) {
      const relDir =
        f.relativeDir ||
        (() => {
          const normP = normalizePosix(f.path || "");
          const normR = normalizePosix(repoRoot || "");
          if (normR && normP.toLowerCase().startsWith(normR.toLowerCase() + "/")) {
            const sub = normP.slice(normR.length + 1);
            const idx = sub.lastIndexOf("/");
            return idx > 0 ? sub.slice(0, idx) : ".";
          }
          return ".";
        })();
      if (!groups.has(relDir)) groups.set(relDir, []);
      groups.get(relDir).push(f);
    }

    const dirKeys = [...groups.keys()].filter((k) => k !== ".").sort((a, b) => a.localeCompare(b));
    const allCollapsed = dirKeys.length > 0 && dirKeys.every((k) => collapsedExplorerDirs.has(`${sessKey}::${k}`));

    const hdr = document.createElement("div");
    hdr.className = "mhh-esd-hdr";
    const ttl = document.createElement("div");
    ttl.className = "mhh-esd-title";
    const ic = document.createElement("span");
    ic.className = "mhh-oem-wrap";
    ic.innerHTML = buildOemBrandSvg(harness);
    const lbl = document.createElement("span");
    lbl.style.overflow = "hidden";
    lbl.style.textOverflow = "ellipsis";
    lbl.textContent = `${L("\u5bf9\u8bdd\u6587\u4ef6", "Session Files")} · ${title} (${files.length})`;
    ttl.append(ic, lbl);

    const acts = document.createElement("div");
    acts.className = "mhh-esd-acts";
    if (dirKeys.length > 0) {
      const foldAllBtn = document.createElement("button");
      foldAllBtn.type = "button";
      foldAllBtn.className = "mhh-rtd-btn";
      foldAllBtn.dataset.esdFoldAll = "1";
      foldAllBtn.textContent = allCollapsed ? L("\u5c55\u5f00", "Expand") : L("\u6298\u53e0", "Collapse");
      foldAllBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        for (const k of dirKeys) {
          const ck = `${sessKey}::${k}`;
          if (allCollapsed) collapsedExplorerDirs.delete(ck);
          else collapsedExplorerDirs.add(ck);
        }
        renderExplorerSessionDrawer();
      });
      acts.appendChild(foldAllBtn);
    }
    const closeDrawerBtn = document.createElement("button");
    closeDrawerBtn.type = "button";
    closeDrawerBtn.className = "mhh-rtd-btn";
    closeDrawerBtn.textContent = "×";
    closeDrawerBtn.title = L("\u6536\u8d77\u672c\u6b21\u5bf9\u8bdd\u6587\u4ef6\u89c6\u56fe", "Close session files filter");
    closeDrawerBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      explorerSessionTarget = null;
      renderExplorerSessionDrawer();
      renderUnifiedSidebarTree();
    });
    acts.appendChild(closeDrawerBtn);
    hdr.append(ttl, acts);
    explorerSessionDrawer.appendChild(hdr);

    const tree = document.createElement("div");
    tree.className = "mhh-esd-tree";

    const rootFiles = groups.get(".") || [];
    for (const f of rootFiles) {
      tree.appendChild(renderSessionFileRow(f, sessKey, harness, repoRoot));
    }

    for (const dirKey of dirKeys) {
      const dirFiles = groups.get(dirKey) || [];
      const collapseKey = `${sessKey}::${dirKey}`;
      const isCollapsed = collapsedExplorerDirs.has(collapseKey);

      const folderBtn = document.createElement("button");
      folderBtn.type = "button";
      folderBtn.className = "mhh-esd-folder";
      folderBtn.dataset.esdFolder = dirKey;
      folderBtn.setAttribute("aria-expanded", String(!isCollapsed));
      const chev = document.createElement("span");
      chev.style.width = "10px";
      chev.textContent = isCollapsed ? "▸" : "▾";
      const fIc = document.createElement("span");
      fIc.style.display = "inline-flex";
      fIc.innerHTML = buildFolderSvg();
      const dName = document.createElement("span");
      dName.style.overflow = "hidden";
      dName.style.textOverflow = "ellipsis";
      dName.style.whiteSpace = "nowrap";
      dName.textContent = dirKey;
      const cnt = document.createElement("span");
      cnt.className = "mhh-esd-folder-cnt";
      cnt.textContent = String(dirFiles.length);
      folderBtn.append(chev, fIc, dName, cnt);

      const fullDir = repoRoot ? `${normalizePosix(repoRoot)}/${dirKey}` : dirKey;
      folderBtn.draggable = true;
      folderBtn.addEventListener("dragstart", (ev) => {
        activeDragPayload = { kind: "fs", paths: [fullDir], isDirectory: true };
        try {
          if (ev.dataTransfer) {
            ev.dataTransfer.effectAllowed = "copyLink";
            ev.dataTransfer.setData("text/plain", fullDir);
            ev.dataTransfer.setData("text/uri-list", `file://${encodeURI(fullDir)}`);
            ev.dataTransfer.setData(
              "application/x-harness-hub-entry",
              JSON.stringify({ filePath: fullDir, isDirectory: true })
            );
          }
        } catch {}
      });
      folderBtn.addEventListener("dragend", () => {
        activeDragPayload = null;
      });
      folderBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (collapsedExplorerDirs.has(collapseKey)) collapsedExplorerDirs.delete(collapseKey);
        else collapsedExplorerDirs.add(collapseKey);
        renderExplorerSessionDrawer();
      });
      tree.appendChild(folderBtn);

      const filesContainer = document.createElement("div");
      filesContainer.className = "mhh-esd-files";
      filesContainer.hidden = isCollapsed;
      if (!isCollapsed) {
        const dirBaseCounts = new Map();
        for (const f of dirFiles) {
          const b = (f.path.split("/").pop() || f.name || "").toLowerCase();
          dirBaseCounts.set(b, (dirBaseCounts.get(b) || 0) + 1);
        }
        for (const f of dirFiles) {
          const b = (f.path.split("/").pop() || f.name || "").toLowerCase();
          filesContainer.appendChild(
            renderSessionFileRow(f, sessKey, harness, repoRoot, {
              insideFolderGroup: (dirBaseCounts.get(b) || 0) <= 1,
            })
          );
        }
      }
      tree.appendChild(filesContainer);
    }

    explorerSessionDrawer.appendChild(tree);
  }

  async function openSessionFilesInRightExplorer(sessionLike, fallbackRepoRoot = "") {
    if (!sessionLike) return;
    const sid = sessionLike.id || sessionLike.sessionId || "";
    const harness = sessionLike.harness || "antigravity";
    const sessKey = `${harness}:${sid}`;
    const files = Array.isArray(sessionLike.files) ? sessionLike.files : [];
    const repoRoot = sessionLike.projectPath || fallbackRepoRoot || hubFocusedProjectPath || "";
    if (!files.length) {
      if (repoRoot) await openProjectInOrcaRightPanel(repoRoot, "explorer");
      return;
    }
    explorerSessionTarget = {
      sessKey,
      harness,
      title: sessionLike.title || sid,
      repoRoot,
      files,
    };
    renderUnifiedSidebarTree();
    await openProjectInOrcaRightPanel(repoRoot, "explorer");
    renderExplorerSessionDrawer();
  }

  function bindNativeVaultRowInterception(rightPanel) {
    if (!rightPanel || rightPanel.__mhhBoundVaultRowSync) return;
    rightPanel.__mhhBoundVaultRowSync = true;
    rightPanel.addEventListener(
      "click",
      (ev) => {
        const tgt = ev.target instanceof Element ? ev.target : null;
        if (!tgt) return;
        const row = tgt.closest('[class*="group/session-row"]');
        if (!row) return;
        if (tgt.closest('button[aria-haspopup], [role="menuitem"], svg.lucide-trash, [aria-label*="Delete"], [aria-label*="Archive"]')) {
          return;
        }
        const rowText = String(row.textContent || "").trim();
        if (!rowText) return;
        const allCandidates = [
          ...hubProjectsMeta.flatMap((p) => (p.sessions || []).map((s) => ({ s, projPath: p.path || "" }))),
          ...hubStandaloneSessions.map((s) => ({ s, projPath: s.projectPath || "" })),
        ];
        const matched = allCandidates.find(
          ({ s }) => s?.title && s.title.length >= 4 && rowText.includes(s.title.slice(0, Math.min(28, s.title.length)))
        );
        if (matched) {
          ev.stopPropagation();
          openSessionInStageByRecord(matched.s, matched.projPath);
        }
      },
      true
    );
  }

  let activeHeaderRightSbBtn = null;
  function syncHeaderRightSidebarToggleUi(isOpen) {
    if (activeHeaderRightSbBtn) {
      activeHeaderRightSbBtn.hidden = Boolean(isOpen);
    }
  }

  async function syncVaultCommandDeckVisibility() {
    const rightPanel = document.querySelector("[data-right-sidebar-panel]");
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    let curTab = st ? String(st.rightSidebarTab || "") : fallbackRightSidebarTab;
    let isOpen = st ? Boolean(st.rightSidebarOpen) : Boolean(fallbackRightSidebarTab);
    if (st && Number(st.rightSidebarWidth) >= 220) {
      cachedOrcaRightSidebarWidth = Math.round(Number(st.rightSidebarWidth));
    }
    syncFloatingBriefingGeometry();
    if (st && (curTab === "vault" || curTab.includes("multi-harness-hub"))) {
      try {
        st.setRightSidebarOpen?.(false);
        st.setRightSidebarTab?.("explorer");
        curTab = "explorer";
        isOpen = false;
        window.requestAnimationFrame(() => {
          if (!disposed) syncFloatingBriefingGeometry();
        });
      } catch {}
    }
    syncHeaderRightSidebarToggleUi(isOpen);
    if (!rightPanel) return;
    delete rightPanel.dataset.mhhVaultActive;
    delete rightPanel.dataset.mhhHideNativeVault;
    bindNativeVaultRowInterception(rightPanel);
    for (const stale of rightPanel.querySelectorAll(
      "#mhh-orca-vault-segbar, #mhh-orca-fused-workflow, #mhh-orca-fused-changes, #mhh-orca-fused-vitality, #mhh-orca-vault-deck"
    )) {
      if (stale !== vaultDeck) stale.remove();
    }
    const isExplorerTab = Boolean(isOpen && curTab === "explorer");
    if (isExplorerTab && explorerSessionTarget) {
      if (explorerSessionDrawer.parentElement !== rightPanel || rightPanel.firstElementChild !== explorerSessionDrawer) {
        rightPanel.insertBefore(explorerSessionDrawer, rightPanel.firstChild);
      }
      renderExplorerSessionDrawer();
    } else {
      explorerSessionDrawer.hidden = true;
    }
  }

  // [ZH] 将用户在任意会话内通过自然语言/语音描述形成的任务流与实时进程，原生投射进 Orca「工作区板」四列与卡片内部（零外置横条、零 SaaS 按钮、100% 虚拟列表行高自测量）
  // [EN] Project natural-language/voice session workflows & live processes natively into Orca Workspace Board lanes & cards (zero outer bars, zero SaaS buttons, 100% virtualizer-safe)
  const projectedBoardPaneKeys = new Map();

  async function syncWorkspaceBoardWithWorkflow() {
    document.getElementById("mhh-orca-wb-workflow-ribbon")?.remove();
    if (!hubProjectsMeta.length) return;
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();

    const desiredPaneMap = new Map();

    if (st) {
      const nativeRowsMap = st.agentStatusByPaneKey?.rows instanceof Map ? st.agentStatusByPaneKey.rows : new Map();

      for (const proj of hubProjectsMeta) {
        if (!proj.path) continue;
        const wsTarget = resolveOrcaWorkspaceTarget(st, proj.path, "");
        if (!wsTarget.id || wsTarget.id.startsWith("folder:")) continue;

        if (proj.workflowStage && proj.workflowRevision && typeof st.updateWorktreeMeta === "function") {
          const prevRev = lastSyncedWorkflowRevByWorktree.get(wsTarget.id);
          if (prevRev !== proj.workflowRevision) {
            lastSyncedWorkflowRevByWorktree.set(wsTarget.id, proj.workflowRevision);
            let curWt = null;
            for (const list of Object.values(st.worktreesByRepo || {})) {
              const hit = (Array.isArray(list) ? list : []).find((w) => w?.id === wsTarget.id);
              if (hit) {
                curWt = hit;
                break;
              }
            }
            if (curWt && curWt.workspaceStatus !== proj.workflowStage) {
              try {
                await st.updateWorktreeMeta(wsTarget.id, { workspaceStatus: proj.workflowStage });
              } catch {}
            }
          }
        }

        if (typeof st.setAgentStatus === "function") {
          const wfTasks = Array.isArray(proj.workflowTasks) ? proj.workflowTasks : [];
          const sessions = Array.isArray(proj.sessions) ? proj.sessions : [];
          const coveredSessionIds = new Set();
          for (const [npk, nrow] of nativeRowsMap.entries()) {
            if (String(npk).includes(":mhh-")) continue;
            if (nrow?.worktreeId === wsTarget.id) {
              const m = String(npk).match(/^structured-agent-session-([^:]+):/);
              if (m?.[1]) coveredSessionIds.add(m[1]);
            }
          }

          wfTasks.forEach((step, idx) => {
            const agentType = ["antigravity", "codex", "claude"].includes(step.assignee)
              ? step.assignee
              : "antigravity";
            const linkedSess =
              (step.linkedSessionId && sessions.find((s) => s.id === step.linkedSessionId)) ||
              sessions.find((s) => s.harness === agentType) ||
              sessions[0] ||
              null;
            if (linkedSess?.id) coveredSessionIds.add(linkedSess.id);

            const stepState =
              step.status === "done"
                ? "done"
                : step.status === "in_progress" || linkedSess?.activityState === "running"
                  ? "working"
                  : "waiting";
            const titleLabel = `${idx + 1}/${wfTasks.length} \u00b7 ${step.title || step.id}`;
            const summaryText = String(step.resultSummary || linkedSess?.summary || "").slice(0, 180);
            const safeStepKey = String(step.id || idx).replace(/[^a-zA-Z0-9_-]/g, "_");
            const safeProjKey = String(proj.id || "proj").replace(/[^a-zA-Z0-9_-]/g, "_");
            const paneKey = `structured-agent-session-mhh-wf-${safeProjKey}-${safeStepKey}:mhh-wf-${safeStepKey}`;
            const sig = `${wsTarget.id}::${agentType}::${stepState}::${titleLabel}::${summaryText}`;
            const updatedAt = Number(step.updatedAt || linkedSess?.updatedAt) || Date.now();
            desiredPaneMap.set(paneKey, {
              sig,
              worktreeId: wsTarget.id,
              agentType,
              state: stepState,
              title: titleLabel,
              summary: summaryText,
              updatedAt,
              session: linkedSess,
              projectPath: proj.path,
            });
          });

          // 同步跨端（VS Code / 终端 CLI）实时运行中或待确认的会话进入同一工作区板卡片
          const liveExtraSessions = sessions
            .filter(
              (s) =>
                s?.id &&
                !coveredSessionIds.has(s.id) &&
                (s.activityState === "running" || s.activityState === "needs_you")
            )
            .slice(0, 3);
          for (const s of liveExtraSessions) {
            const agentType = ["antigravity", "codex", "claude"].includes(s.harness)
              ? s.harness
              : "antigravity";
            const liveState = s.activityState === "running" ? "working" : "waiting";
            const safeSid = String(s.id).replace(/[^a-zA-Z0-9_-]/g, "_");
            const paneKey = `structured-agent-session-mhh-live-${agentType}-${safeSid}:mhh-live-${safeSid}`;
            const titleLabel = s.title || `${agentType} session`;
            const summaryText = String(s.summary || "").slice(0, 160);
            const sig = `${wsTarget.id}::${agentType}::${liveState}::${titleLabel}::${summaryText}`;
            desiredPaneMap.set(paneKey, {
              sig,
              worktreeId: wsTarget.id,
              agentType,
              state: liveState,
              title: titleLabel,
              summary: summaryText,
              updatedAt: Number(s.updatedAt) || Date.now(),
              session: s,
              projectPath: proj.path,
            });
          }
        }
      }

      if (typeof st.dropAgentStatus === "function") {
        for (const oldPk of [...projectedBoardPaneKeys.keys()]) {
          if (!desiredPaneMap.has(oldPk)) {
            projectedBoardPaneKeys.delete(oldPk);
            try {
              st.dropAgentStatus(oldPk);
            } catch {}
          }
        }
      }

      if (typeof st.setAgentStatus === "function") {
        for (const [pk, spec] of desiredPaneMap.entries()) {
          const prev = projectedBoardPaneKeys.get(pk);
          if (prev && prev.sig === spec.sig && st.agentStatusByPaneKey?.rows?.has?.(pk)) {
            prev.session = spec.session;
            prev.projectPath = spec.projectPath;
            continue;
          }
          projectedBoardPaneKeys.set(pk, spec);
          try {
            st.setAgentStatus(
              pk,
              {
                agentType: spec.agentType,
                state: spec.state,
                prompt: spec.title,
                ...(spec.summary ? { lastAssistantMessage: spec.summary } : {}),
              },
              spec.title,
              {
                updatedAt: spec.updatedAt,
                stateStartedAt: spec.updatedAt,
              },
              { worktreeId: spec.worktreeId }
            );
          } catch {}
        }
      }
    }

    // 在「工作区板」卡片（同时涵盖 Git Worktree 与 Folder Workspace）上无重复补充精简 Workflow / Governance 微胶囊
    const folderPathById = new Map();
    const fwRaw = st?.folderWorkspaces;
    for (const fw of Array.isArray(fwRaw) ? fwRaw : Object.values(fwRaw || {})) {
      const fp = fw?.folderPath || fw?.path || "";
      if (fw?.id && fp) {
        const fid = String(fw.id).startsWith("folder:") ? String(fw.id) : `folder:${fw.id}`;
        folderPathById.set(fid, normalizePosix(fp).toLowerCase());
      }
    }

    const wsPathById = new Map();
    for (const ws of hubOrcaWorkspaces) {
      if (ws?.workspaceId && ws?.path) {
        wsPathById.set(String(ws.workspaceId), canonicalOrcaPathKey(ws.path));
      }
    }

    const resolveBoardCardOwner = (card) => {
      return card.closest("[data-workspace-board-worktree-id], [data-worktree-id]");
    };

    const resolveBoardCardCanonicalPath = (card) => {
      const opt = resolveBoardCardOwner(card);
      const wtId =
        opt?.getAttribute("data-workspace-board-worktree-id") ||
        opt?.getAttribute("data-worktree-id") ||
        "";
      if (wtId && wsPathById.has(wtId)) {
        return wsPathById.get(wtId) || "";
      }
      const sep = wtId.indexOf("::");
      const rawTail = sep > 0 ? wtId.slice(sep + 2).replace(/::workspace:[^:]+$/i, "") : "";
      return rawTail ? canonicalOrcaPathKey(rawTail) : folderPathById.get(wtId) || "";
    };

    // 仅处理真正位于中央「工作区板」的卡片（严格跳过左栏隐藏原生 DOM），按规范磁盘路径去重（彻底消除同一项目 `git-worktree` 与 `folder:` / `::workspace:` 双卡重复）
    const boardCards = [...document.querySelectorAll('[data-worktree-card-surface="true"]')].filter(
      (c) => !c.closest("[data-sidebar-projects-list]")
    );
    const winnerCardByPath = new Map();
    for (const card of boardCards) {
      const opt = resolveBoardCardOwner(card);
      const wtId =
        opt?.getAttribute("data-workspace-board-worktree-id") ||
        opt?.getAttribute("data-worktree-id") ||
        "";
      const wtPath = resolveBoardCardCanonicalPath(card);
      if (!wtPath) continue;
      const isClone = wtId.includes("::workspace:") || wtId.startsWith("folder:");
      const prev = winnerCardByPath.get(wtPath);
      if (!prev || (prev.isClone && !isClone)) {
        winnerCardByPath.set(wtPath, { card, isClone });
      }
    }

    for (const card of boardCards) {
      const opt = resolveBoardCardOwner(card);
      const wtPath = resolveBoardCardCanonicalPath(card);
      const winner = wtPath ? winnerCardByPath.get(wtPath) : null;
      if (winner && winner.card !== card && opt instanceof HTMLElement) {
        opt.dataset.mhhSubagentHidden = "1";
        opt.style.display = "none";
        continue;
      }
      if (opt instanceof HTMLElement && opt.dataset.mhhSubagentHidden === "1") {
        delete opt.dataset.mhhSubagentHidden;
        opt.style.display = "";
      }

      const optRepoPrefix = (() => {
        const rawWt =
          opt?.getAttribute("data-workspace-board-worktree-id") ||
          opt?.getAttribute("data-worktree-id") ||
          "";
        const idx = rawWt.indexOf("::");
        return idx > 0 ? rawWt.slice(0, idx) : "";
      })();
      const proj =
        (wtPath
          ? hubProjectsMeta.find((p) => canonicalOrcaPathKey(p.path) === wtPath)
          : null) ||
        (optRepoPrefix
          ? hubProjectsMeta.find(
              (p) =>
                p.orcaRepoId === optRepoPrefix &&
                Array.isArray(p.workflowTasks) &&
                p.workflowTasks.length > 0
            )
          : null);

      // 捕获阶段绑定工作区板卡片与会话行一键跳回（防止 Orca 内部子按钮 stopPropagation 吞掉点击事件导致无法跳回对话）
      if (!card.__mhhBoundBoardJumpCapture) {
        card.__mhhBoundBoardJumpCapture = true;
        card.addEventListener(
          "click",
          (ev) => {
            if (!isOrcaWorkspaceBoardOpen()) return;
            const tgt = ev.target instanceof Element ? ev.target : null;
            if (
              tgt &&
              tgt.closest(
                '[role="menuitem"], [aria-haspopup="menu"], [data-radix-collection-item], [draggable="true"][data-drag-handle]'
              )
            ) {
              return;
            }
            const clickedHubRow = tgt?.closest(".mhh-wb-session-row");
            const curPath = resolveBoardCardCanonicalPath(card);
            const curProj = curPath
              ? hubProjectsMeta.find((p) => canonicalOrcaPathKey(p.path) === curPath)
              : proj;
            if (!curProj) return;
            let chosen = null;
            if (clickedHubRow?.dataset?.sessionKey) {
              chosen = (curProj.sessions || []).find(
                (s) => `${s.harness}:${s.id}` === clickedHubRow.dataset.sessionKey
              );
            }
            if (!chosen && tgt) {
              const rowTxt = (tgt.closest("button, [role='button'], div")?.textContent || "").trim();
              if (rowTxt) {
                for (const spec of projectedBoardPaneKeys.values()) {
                  if (spec.session && spec.title && rowTxt.includes(spec.title.slice(0, Math.min(20, spec.title.length)))) {
                    chosen = spec.session;
                    break;
                  }
                }
                if (!chosen) {
                  chosen = (curProj.sessions || []).find(
                    (s) => s.title && (rowTxt.includes(s.title.slice(0, 18)) || s.title.includes(rowTxt.slice(0, 18)))
                  );
                }
              }
            }
            if (!chosen) chosen = (curProj.sessions || [])[0] || null;
            if (chosen) {
              ev.stopPropagation();
              window.setTimeout(() => {
                openSessionInStageByRecord(chosen, curProj.path || "");
              }, 0);
            }
          },
          true
        );
      }

      card.querySelector(".mhh-wb-workflow-pill")?.remove();
      card.querySelector(".mhh-wb-hub-sessions")?.remove();

      // 在工作区板卡片右上角零高度增量嵌入无框多智能体 Workflow 链路胶囊（悬停/点击展开浮动拓扑详情并支持一键直达对应会话）
      const wfTasks = Array.isArray(proj?.workflowTasks) ? proj.workflowTasks : [];
      const existingBadge = card.querySelector(".mhh-wb-inline-wf");
      if (wfTasks.length > 0) {
        const doneCnt = wfTasks.filter((t) => t.status === "done").length;
        const wfSig = `${wfTasks.map((t) => `${t.id}:${t.assignee}:${t.status}`).join("|")}`;
        if (!existingBadge || existingBadge.dataset.wfSig !== wfSig) {
          existingBadge?.remove();
          const pill = document.createElement("span");
          pill.className = "mhh-wb-inline-wf";
          pill.dataset.wfSig = wfSig;
          const uniqueHarnesses = [...new Set(wfTasks.map((t) => t.assignee || "antigravity"))].slice(0, 3);
          const iconsHtml = uniqueHarnesses.map((h) => buildOemBrandSvg(h)).join("");
          pill.innerHTML = `${iconsHtml}<span>${doneCnt}/${wfTasks.length}</span>`;
          pill.title = proj.workflowGoal || L("\u591a\u667a\u80fd\u4f53\u5de5\u4f5c\u6d41", "Multi-Agent Workflow");
          pill.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            showWorkspaceBoardWorkflowPopover(pill, proj);
          });
          card.appendChild(pill);
        }
      } else if (existingBadge) {
        existingBadge.remove();
      }
    }
  }

  let wbFlowPopoverEl = null;
  function closeWorkspaceBoardWorkflowPopover() {
    if (wbFlowPopoverEl) wbFlowPopoverEl.hidden = true;
  }
  function showWorkspaceBoardWorkflowPopover(anchorEl, proj) {
    if (!wbFlowPopoverEl) {
      wbFlowPopoverEl = document.createElement("div");
      wbFlowPopoverEl.id = "mhh-orca-wb-flow-popover";
      wbFlowPopoverEl.hidden = true;
      document.body.appendChild(wbFlowPopoverEl);
      document.addEventListener("mousedown", (ev) => {
        if (wbFlowPopoverEl && !wbFlowPopoverEl.hidden && !wbFlowPopoverEl.contains(ev.target) && !anchorEl.contains(ev.target)) {
          wbFlowPopoverEl.hidden = true;
        }
      });
    }
    const wfTasks = Array.isArray(proj?.workflowTasks) ? proj.workflowTasks : [];
    wbFlowPopoverEl.replaceChildren();
    const hdr = document.createElement("div");
    hdr.style.font = "600 11.5px/1.35 var(--mhh-font-sans)";
    hdr.style.paddingBottom = "4px";
    hdr.style.borderBottom = "1px solid rgba(148, 163, 184, 0.14)";
    hdr.textContent = proj.workflowGoal || `${proj.name} \u00b7 ${L("\u5de5\u4f5c\u6d41", "Workflow")}`;
    wbFlowPopoverEl.appendChild(hdr);

    for (const step of wfTasks) {
      const row = document.createElement("div");
      row.className = "mhh-wbf-step";
      const stMark = document.createElement("span");
      stMark.style.fontSize = "11px";
      stMark.style.color = step.status === "done" ? "#34d399" : step.status === "in_progress" ? "#60a5fa" : "var(--mhh-muted)";
      stMark.textContent = step.status === "done" ? "\u2713" : step.status === "in_progress" ? "\u25cf" : "\u25cb";
      const ic = document.createElement("span");
      ic.style.display = "inline-flex";
      ic.innerHTML = buildOemBrandSvg(step.assignee || "antigravity");
      const ttl = document.createElement("span");
      ttl.style.flex = "1 1 auto";
      ttl.style.overflow = "hidden";
      ttl.style.textOverflow = "ellipsis";
      ttl.style.whiteSpace = "nowrap";
      ttl.textContent = step.title || step.id;
      row.append(stMark, ic, ttl);
      row.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeWorkspaceBoardWorkflowPopover();
        const sessions = proj.sessions || [];
        const matched =
          (step.linkedSessionId && sessions.find((s) => s.id === step.linkedSessionId)) ||
          sessions.find((s) => s.harness === step.assignee) ||
          sessions[0] ||
          null;
        if (matched) {
          openSessionInStageByRecord(matched, proj.path || "");
        }
      });
      wbFlowPopoverEl.appendChild(row);
    }

    wbFlowPopoverEl.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const left = Math.max(12, Math.min(window.innerWidth - 300, rect.right - 260));
    const top = Math.min(window.innerHeight - 220, rect.bottom + 6);
    wbFlowPopoverEl.style.left = `${Math.round(left)}px`;
    wbFlowPopoverEl.style.top = `${Math.round(top)}px`;
  }

  // 将统一左栏树、右侧原生智能体融合看板与中栏历史会话阅读器挂载到 Orca 原生锚点
  let lastSeenNativeRepoHdrSig = "";
  function mountSurfacesIntoOrcaDom() {
    if (disposed || (instanceBootCommitted && window.__MHH_ORCA_PRISM_ACTIVE__ !== ACTIVE_INSTANCE_KEY)) return;
    // 严格仅在「工作区」视图的 [data-sidebar-projects-list] 存在时挂载左栏树；切换到「活动」等其他左轨页时立即退让，彻底杜绝双层叠影
    const projectsSlot = document.querySelector("[data-sidebar-projects-list]");
    const projectsSlotVisible = Boolean(
      projectsSlot && !projectsSlot.hidden && !projectsSlot.classList.contains("hidden")
    );
    if (projectsSlotVisible) {
      unifiedTree.hidden = false;
      const curNativeHdrSig = [...projectsSlot.querySelectorAll("[data-repo-header-id]")]
        .map((el) => {
          const drag = el.querySelector("[data-repo-header-drag-handle]") || el;
          return `${el.getAttribute("data-repo-header-id")}:${(drag.firstElementChild?.innerHTML || "").length}`;
        })
        .join("|");
      const nativeHdrChanged = Boolean(curNativeHdrSig && curNativeHdrSig !== lastSeenNativeRepoHdrSig);
      if (nativeHdrChanged) lastSeenNativeRepoHdrSig = curNativeHdrSig;
      if (unifiedTree.parentElement !== projectsSlot) {
        projectsSlot.appendChild(unifiedTree);
        renderUnifiedSidebarTree();
      } else if (nativeHdrChanged) {
        renderUnifiedSidebarTree();
      }
    } else {
      unifiedTree.hidden = true;
      if (unifiedTree.parentElement) {
        unifiedTree.remove();
      }
    }

    const centerStage =
      document.querySelector("[data-workspace-shell-content]") ||
      document.querySelector("[data-app-page-column]");
    if (centerStage) {
      const pos = getComputedStyle(centerStage).position;
      if (pos === "static") centerStage.style.position = "relative";
      if (threadInspector.parentElement !== centerStage) {
        centerStage.appendChild(threadInspector);
      }
      if (stageDropHalo.parentElement !== centerStage) {
        centerStage.appendChild(stageDropHalo);
      }
      if (rightTerminalDock.parentElement !== centerStage) {
        centerStage.appendChild(rightTerminalDock);
      }
    }

    if (document.body) {
      if (briefingEdgeCue.parentElement !== document.body) {
        document.body.appendChild(briefingEdgeCue);
      }
      if (vaultDeck.parentElement !== document.body) {
        document.body.appendChild(vaultDeck);
      }
      syncFloatingBriefingGeometry();
    }

    syncNativeChatComposerModelBridge();
    syncAppRailBottomTools();
    syncNativeHeaderHistoryButtonsUi();
    void ensureOrcaMainStoreSubscription();
    void syncVaultCommandDeckVisibility();
    void syncWorkspaceBoardWithWorkflow();
  }

  // [ZH] 左下角导航工具常驻与双向联动（修复点击左上其他导航页或收起侧栏时「显示当前项 ⌖」与「工作区板 |||」消失、以及「显示当前项」被误判置灰的问题）
  // [EN] Persistent & symbiotic bottom-left AppRail tools (`revealCurrent` & `workspaceBoard` stay accessible across all rail pages and sync 1:1 with Unified Tree & Thread Inspector)
  const RAIL_CROSSHAIR_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="22" x2="18" y1="12" y2="12"></line><line x1="6" x2="2" y1="12" y2="12"></line><line x1="12" x2="12" y1="6" y2="2"></line><line x1="12" x2="12" y1="22" y2="18"></line></svg>';
  const RAIL_KANBAN_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3v14"></path><path d="M12 3v8"></path><path d="M19 3v18"></path></svg>';
  let observedNativeBoardBtn = null;
  let workspaceBoardBtnObserver = null;

  function isOrcaWorkspaceBoardOpen() {
    const b = document.querySelector('[data-app-rail-item="workspaceBoard"]:not([data-mhh-rail-proxy])');
    return Boolean(b && b.getAttribute("aria-pressed") === "true");
  }

  async function returnToOrcaWorkspacesSurface({ closeBoardIfOpen = true } = {}) {
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (st) {
      try {
        st.closeTaskPage?.();
        st.closeAutomationsPage?.();
        st.closeArtifactsPage?.();
        st.closeSkillsPage?.();
        st.closeMobilePage?.();
        st.closePluginsPage?.();
        st.closeSpacePage?.();
        st.closeSettingsPage?.();
        st.setSidebarBody?.("workspaces");
        st.setSidebarOpen?.(true);
        st.setActiveView?.("terminal");
      } catch {}
    } else {
      const wsBtn = document.querySelector('[data-app-rail-item="workspaces"]');
      if (wsBtn && !document.querySelector("[data-sidebar-projects-list]")) {
        wsBtn.click();
      }
    }
    if (closeBoardIfOpen && isOrcaWorkspaceBoardOpen()) {
      document.querySelector('[data-app-rail-item="workspaceBoard"]:not([data-mhh-rail-proxy])')?.click();
    }
  }

  async function revealActiveItemInUnifiedSidebar() {
    await returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true });
    await new Promise((r) => window.requestAnimationFrame(() => r()));
    mountSurfacesIntoOrcaDom();
    ensureInitialActiveNav();
    if (activeNav.kind === "session" && activeNav.key) {
      const hit = findLiveSessionRecordByKey(activeNav.key);
      if (hit?.project?.id) {
        collapsedProjectIds.delete(hit.project.id);
        expandedProjectSessionLists.add(hit.project.id);
      }
      renderUnifiedSidebarTree();
      if (threadInspector.hidden && hit?.session) {
        openSessionInStageByRecord(hit.session, hit.project?.path || "", { isAutoRestore: true });
      }
    } else if (activeNav.kind === "project" && activeNav.key) {
      collapsedProjectIds.delete(activeNav.key);
      renderUnifiedSidebarTree();
    }
    const targetRow =
      unifiedTree.querySelector(".is-prism-active") ||
      unifiedTree.querySelector(".is-project-selected") ||
      unifiedTree.querySelector(".mhh-ut-conv-row, .mhh-ut-proj-row");
    if (targetRow instanceof HTMLElement) {
      targetRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  async function openOrcaWorkspaceBoardFromAnySurface() {
    if (!threadInspector.hidden) {
      closeThreadInspector({ reason: "surface-yield" });
    }
    if (rightTermExpanded) {
      setRightDockedTerminalOpen(false);
    }
    await returnToOrcaWorkspacesSurface({ closeBoardIfOpen: false });
    for (let step = 0; step < 8; step += 1) {
      const nativeBoard = document.querySelector('[data-app-rail-item="workspaceBoard"]:not([data-mhh-rail-proxy])');
      if (nativeBoard instanceof HTMLElement) {
        if (nativeBoard.getAttribute("aria-pressed") !== "true") {
          nativeBoard.click();
        }
        syncAppRailBottomTools();
        return true;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  }

  function restoreNativeRevealButtonAttrs() {
    const rev = document.querySelector('[data-app-rail-item="revealCurrent"]:not([data-mhh-rail-proxy])');
    if (rev instanceof HTMLElement) {
      if (typeof rev.__mhhBoundRevealHandler === "function") {
        rev.removeEventListener("click", rev.__mhhBoundRevealHandler, true);
        delete rev.__mhhBoundRevealHandler;
        delete rev.__mhhBoundRevealClick;
      }
      if (rev.dataset.mhhRevealEnhanced === "1") {
        if (rev.dataset.mhhOrigDisabled) rev.setAttribute("aria-disabled", rev.dataset.mhhOrigDisabled);
        if (rev.dataset.mhhOrigCls) rev.className = rev.dataset.mhhOrigCls;
        if (rev.dataset.mhhOrigAria) rev.setAttribute("aria-label", rev.dataset.mhhOrigAria);
        rev.removeAttribute("title");
        delete rev.dataset.mhhRevealEnhanced;
        delete rev.dataset.mhhOrigDisabled;
        delete rev.dataset.mhhOrigCls;
        delete rev.dataset.mhhOrigAria;
      }
    }
  }

  function syncAppRailBottomTools() {
    if (disposed) return;
    const accountBtn = document.querySelector('nav [role="toolbar"] [data-app-rail-item="account"]');
    const bottomGroup = accountBtn?.parentElement;
    if (!(bottomGroup instanceof HTMLElement)) return;

    const nativeReveal = bottomGroup.querySelector('[data-app-rail-item="revealCurrent"]:not([data-mhh-rail-proxy])');
    const nativeBoard = bottomGroup.querySelector('[data-app-rail-item="workspaceBoard"]:not([data-mhh-rail-proxy])');
    let proxyReveal = bottomGroup.querySelector('button[data-mhh-rail-proxy="revealCurrent"]');
    let proxyBoard = bottomGroup.querySelector('button[data-mhh-rail-proxy="workspaceBoard"]');

    // 1) `revealCurrent` (`显示当前项 ⌖`): 原生存在时解除空终端误置灰并绑定统一树定位；原生被卸载时无缝挂载 1:1 常驻代理按钮
    if (nativeReveal instanceof HTMLElement) {
      if (proxyReveal) proxyReveal.remove();
      const hasTarget = Boolean(activeNav.key || hubProjectsMeta.length || hubStandaloneSessions.length);
      if (hasTarget) {
        if (nativeReveal.dataset.mhhRevealEnhanced !== "1") {
          nativeReveal.dataset.mhhRevealEnhanced = "1";
          nativeReveal.dataset.mhhOrigDisabled = nativeReveal.getAttribute("aria-disabled") || "";
          nativeReveal.dataset.mhhOrigCls = nativeReveal.className;
          nativeReveal.dataset.mhhOrigAria = nativeReveal.getAttribute("aria-label") || "";
        }
        if (nativeReveal.hasAttribute("aria-disabled")) {
          nativeReveal.removeAttribute("aria-disabled");
        }
        if (nativeReveal.className.includes("opacity-40")) {
          nativeReveal.className = nativeReveal.className
            .replace(/cursor-default/g, "")
            .replace(/hover:bg-transparent/g, "hover:bg-worktree-sidebar-foreground/6")
            .replace(/\[&>svg\]:opacity-40/g, "[&>svg]:opacity-80")
            .replace(/hover:\[&>svg\]:opacity-40/g, "hover:[&>svg]:opacity-100")
            .replace(/\s+/g, " ")
            .trim();
        }
        const revealLbl = L("\u663e\u793a\u5f53\u524d\u9879", "Reveal current item");
        if (nativeReveal.getAttribute("aria-label") !== revealLbl) {
          nativeReveal.setAttribute("aria-label", revealLbl);
        }
        nativeReveal.title = revealLbl;
      }
      if (!nativeReveal.__mhhBoundRevealClick) {
        nativeReveal.__mhhBoundRevealClick = true;
        const revealHandler = (ev) => {
          if (disposed) return;
          ev.preventDefault();
          ev.stopPropagation();
          void revealActiveItemInUnifiedSidebar();
        };
        nativeReveal.__mhhBoundRevealHandler = revealHandler;
        nativeReveal.addEventListener("click", revealHandler, true);
      }
    } else {
      if (!(proxyReveal instanceof HTMLButtonElement)) {
        proxyReveal = document.createElement("button");
        proxyReveal.type = "button";
        proxyReveal.dataset.mhhRailProxy = "revealCurrent";
        proxyReveal.dataset.appRailItem = "revealCurrent";
        proxyReveal.innerHTML = RAIL_CROSSHAIR_SVG;
        proxyReveal.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void revealActiveItemInUnifiedSidebar();
        });
      }
      const revealLbl = L("\u663e\u793a\u5f53\u524d\u9879", "Reveal current item");
      proxyReveal.setAttribute("aria-label", revealLbl);
      proxyReveal.title = revealLbl;
      const anchorBefore = nativeBoard || proxyBoard || accountBtn;
      if (proxyReveal.parentElement !== bottomGroup || proxyReveal.nextElementSibling !== anchorBefore) {
        bottomGroup.insertBefore(proxyReveal, anchorBefore);
      }
    }

    // 2) `workspaceBoard` (`工作区板 |||`): 原生存在时监听开关状态与对话舞台自动避让恢复；切到其他左轨页时无缝保留 1:1 常驻入口
    if (nativeBoard instanceof HTMLElement) {
      if (proxyBoard) proxyBoard.remove();
      if (observedNativeBoardBtn !== nativeBoard) {
        workspaceBoardBtnObserver?.disconnect();
        observedNativeBoardBtn = nativeBoard;
        workspaceBoardBtnObserver = new MutationObserver(() => {
          if (disposed) return;
          const openNow = nativeBoard.getAttribute("aria-pressed") === "true";
          if (openNow) {
            if (!threadInspector.hidden) closeThreadInspector({ reason: "surface-yield" });
            if (rightTermExpanded) setRightDockedTerminalOpen(false);
            window.requestAnimationFrame(() => void syncWorkspaceBoardWithWorkflow());
            window.setTimeout(() => void syncWorkspaceBoardWithWorkflow(), 140);
            window.setTimeout(() => void syncWorkspaceBoardWithWorkflow(), 360);
          } else {
            void restoreSuspendedInspectorIfEligible();
          }
        });
        workspaceBoardBtnObserver.observe(nativeBoard, {
          attributes: true,
          attributeFilter: ["aria-pressed"],
        });
      }
    } else {
      if (workspaceBoardBtnObserver) {
        workspaceBoardBtnObserver.disconnect();
        workspaceBoardBtnObserver = null;
        observedNativeBoardBtn = null;
      }
      if (!(proxyBoard instanceof HTMLButtonElement)) {
        proxyBoard = document.createElement("button");
        proxyBoard.type = "button";
        proxyBoard.dataset.mhhRailProxy = "workspaceBoard";
        proxyBoard.dataset.appRailItem = "workspaceBoard";
        proxyBoard.setAttribute("aria-pressed", "false");
        proxyBoard.innerHTML = RAIL_KANBAN_SVG;
        proxyBoard.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void openOrcaWorkspaceBoardFromAnySurface();
        });
      }
      const boardLbl = L("\u5de5\u4f5c\u533a\u677f", "Workspace board");
      proxyBoard.setAttribute("aria-label", boardLbl);
      proxyBoard.title = boardLbl;
      if (proxyBoard.parentElement !== bottomGroup || proxyBoard.nextElementSibling !== accountBtn) {
        bottomGroup.insertBefore(proxyBoard, accountBtn);
      }
    }
  }

  function syncNativeHeaderHistoryButtonsUi() {
    const backBtn = document.querySelector(
      'button.sidebar-toggle-compact[aria-label="\u8fd4\u56de"], button.sidebar-toggle-compact[aria-label="Back"]'
    );
    const fwdBtn = document.querySelector(
      'button.sidebar-toggle-compact[aria-label="\u524d\u8fdb"], button.sidebar-toggle-compact[aria-label="Forward"]'
    );
    if (backBtn instanceof HTMLButtonElement && hubNavHistoryIdx > 0) {
      backBtn.disabled = false;
      backBtn.removeAttribute("aria-disabled");
    }
    if (fwdBtn instanceof HTMLButtonElement && hubNavHistoryIdx >= 0 && hubNavHistoryIdx < hubNavHistory.length - 1) {
      fwdBtn.disabled = false;
      fwdBtn.removeAttribute("aria-disabled");
    }
    const anchorParent = (fwdBtn || backBtn)?.parentElement;
    if (anchorParent instanceof HTMLElement && !anchorParent.querySelector("#mhh-orca-header-omni-btn")) {
      const hdrOmniBtn = document.createElement("button");
      hdrOmniBtn.type = "button";
      hdrOmniBtn.id = "mhh-orca-header-omni-btn";
      hdrOmniBtn.className = "mhh-vsb-omni-btn";
      hdrOmniBtn.innerHTML = buildOmniLensSvg(13.5);
      const lbl = L(
        "\u672c\u5730\u667a\u80fd\u5168\u5c40\u641c\u7d22\uff08\u2318K / \u2325\u2318P\uff09",
        "Local Intelligence Global Omni-Search (\u2318K / \u2325\u2318P)"
      );
      hdrOmniBtn.title = lbl;
      hdrOmniBtn.setAttribute("aria-label", lbl);
      hdrOmniBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openLocalIntelligenceOmniSpotlight();
      });
      anchorParent.insertBefore(hdrOmniBtn, (fwdBtn || backBtn).nextSibling);
    }
  }

  function stepHubNavigationHistory(delta) {
    const targetIdx = hubNavHistoryIdx + delta;
    if (targetIdx < 0 || targetIdx >= hubNavHistory.length) return false;
    const entry = hubNavHistory[targetIdx];
    if (!entry) return false;
    hubNavHistoryIdx = targetIdx;
    isApplyingHubNavHistory = true;
    try {
      if (entry.kind === "session") {
        const hit = findLiveSessionRecordByKey(entry.key);
        if (hit?.session) {
          openSessionInStageByRecord(hit.session, hit.project?.path || entry.projectPath || "");
          syncNativeHeaderHistoryButtonsUi();
          return true;
        }
      } else if (entry.kind === "project") {
        const proj = hubProjectsMeta.find((p) => p.id === entry.key);
        if (proj) {
          setSingleActiveNav("project", proj.id);
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "selectProjectRow", projectId: proj.id, projectPath: proj.path },
            "sidebar"
          );
          syncNativeHeaderHistoryButtonsUi();
          return true;
        }
      }
    } finally {
      isApplyingHubNavHistory = false;
    }
    return false;
  }

  function openSessionInStageByRecord(s, fallbackProjPath = "", opts = {}) {
    if (!s || !s.id) return;
    const sessKey = `${s.harness}:${s.id}`;
    const projPath = s.projectPath || fallbackProjPath || "";
    if (!opts.isAutoRestore) {
      suspendedInspectorState = null;
      suppressInspectorAutoYieldUntil = Date.now() + 900;
    }
    setSingleActiveNav("session", sessKey, { isAutoRestore: Boolean(opts.isAutoRestore) });
    const restoreSeq = opts.isAutoRestore ? userNavSeq : -1;
    if (opts.isAutoRestore) {
      pendingStartupRestoreSeq = restoreSeq;
    }
    if (opts.restoreSplitSpec && opts.restoreSplitSpec.filePath) {
      lastOpenSplitSpec = {
        sessKey,
        filePath: opts.restoreSplitSpec.filePath,
        lineHint: Number(opts.restoreSplitSpec.lineHint) || 0,
        lineEndHint: 0,
        label: opts.restoreSplitSpec.filePath.split("/").pop() || "File",
        repoRoot: projPath,
        workspaceId: "",
        meta: null,
        mode: opts.restoreSplitSpec.mode || "file",
        gitStatus: "",
      };
    }
    const renderStageNow = () => {
      mountSurfacesIntoOrcaDom();
      const cached = sessionPayloadCache.get(sessKey);
      if (cached) {
        renderConversationThreadInspector(cached);
      } else {
        renderConversationThreadInspector({
          kind: "openConversationInOrca",
          harness: s.harness,
          sessionId: s.id,
          title: s.title,
          meta: s.meta || "",
          projectName: s.projectName || "",
          projectPath: projPath,
          subagents: Array.isArray(s.subagents) ? s.subagents : [],
          turns: [],
          summary: L("\u6b63\u5728\u52a0\u8f7d\u5bf9\u8bdd\u8bb0\u5f55\u2026", "Loading conversation turns\u2026"),
        });
      }
    };
    const needExitOverlay =
      !opts.isAutoRestore &&
      (isOrcaWorkspaceBoardOpen() || !document.querySelector("[data-workspace-shell-content]"));
    if (needExitOverlay) {
      void returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true }).then(() => {
        window.requestAnimationFrame(() => {
          renderStageNow();
        });
      });
    } else {
      renderStageNow();
    }
    writePersistedStageState({
      sessionKey: sessKey,
      projectPath: projPath,
      centerMode: "inspector",
    });
    void (async () => {
      if (!opts.isAutoRestore) {
        const bridge = await resolveOrcaRendererBridge();
        const st = bridge.mainStore?.getState?.();
        if ((st?.activeView && st.activeView !== "terminal") || isOrcaWorkspaceBoardOpen()) {
          await returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true });
          mountSurfacesIntoOrcaDom();
        }
      }
      await invokeGatewayRpc(
        "hub.sidebarMessage",
        {
          type: "openSession",
          harness: s.harness,
          sessionId: s.id,
          title: s.title || "",
          filePath: s.filePath || "",
          projectPath: projPath,
        },
        "sidebar"
      );
      if (opts.isAutoRestore && pendingStartupRestoreSeq === restoreSeq) {
        pendingStartupRestoreSeq = -1;
      }
    })();
  }

  function hasActiveRichNativeEditorOrBrowserTab(st) {
    if (!st) return false;
    const wtId = st.activeWorktreeId || "";
    const gid = st.activeGroupIdByWorktree?.[wtId] || "";
    const tid = st.activeTabIdByGroup?.[gid] || "";
    const tabs = Array.isArray(st.unifiedTabsByWorktree?.[wtId]) ? st.unifiedTabsByWorktree[wtId] : [];
    const activeTab = tabs.find((t) => t && t.id === tid) || null;
    return Boolean(
      activeTab &&
        (activeTab.contentType === "editor" ||
          activeTab.contentType === "diff" ||
          activeTab.contentType === "browser" ||
          activeTab.contentType === "agent-session")
    );
  }

  async function restoreSuspendedInspectorIfEligible() {
    if (disposed || !threadInspector.hidden || !suspendedInspectorState) return false;
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (st?.activeView && st.activeView !== "terminal") return false;
    if (isOrcaWorkspaceBoardOpen()) return false;
    const snap = suspendedInspectorState;
    suspendedInspectorState = null;
    const hit = findLiveSessionRecordByKey(snap.sessionKey);
    if (!hit?.session) return false;
    openSessionInStageByRecord(hit.session, hit.project?.path || snap.projectPath || "", {
      isAutoRestore: true,
      restoreSplitSpec: snap.splitSpec || null,
    });
    return true;
  }

  async function restoreStageOnInitialHydration() {
    if (disposed || initialStageRestoreCompleted) return;
    if (hubProjectsMeta.length === 0 && hubStandaloneSessions.length === 0) return;
    initialStageRestoreCompleted = true;
    const seqAtStart = userNavSeq;
    const persisted = readPersistedStageState();
    ensureInitialActiveNav();
    if (userNavSeq !== seqAtStart || !threadInspector.hidden) return;

    let targetSess = null;
    let targetProjPath = "";
    if (activeNav.kind === "session" && activeNav.key) {
      const hit = findLiveSessionRecordByKey(activeNav.key);
      if (hit?.session) {
        targetSess = hit.session;
        targetProjPath = hit.project?.path || hit.session.projectPath || "";
      }
    } else if (activeNav.kind === "project" && activeNav.key) {
      const pHit = hubProjectsMeta.find((p) => p.id === activeNav.key);
      if (pHit && (pHit.sessions || [])[0]) {
        targetSess = pHit.sessions[0];
        targetProjPath = pHit.path || "";
      }
    }
    if (!targetSess) return;

    const bridge = await resolveOrcaRendererBridge();
    if (disposed || userNavSeq !== seqAtStart || !threadInspector.hidden) return;
    const st = bridge.mainStore?.getState?.();
    const sessKey = `${targetSess.harness}:${targetSess.id}`;
    const restoreSplitSpec =
      persisted?.splitFilePath && (!persisted.sessionKey || persisted.sessionKey === sessKey)
        ? {
            filePath: persisted.splitFilePath,
            mode: persisted.splitMode || "file",
            lineHint: Number(persisted.splitLineHint) || 0,
          }
        : null;

    // 1) 若窗口重载时正停留在设置/任务/自动化/工作区板等独立页面，先挂起恢复快照，待切回工作区即刻呈现
    if ((st?.activeView && st.activeView !== "terminal") || isOrcaWorkspaceBoardOpen()) {
      suspendedInspectorState = {
        sessionKey: sessKey,
        projectPath: targetProjPath,
        splitSpec: restoreSplitSpec,
      };
      return;
    }

    // 2) 若用户上次显式切换到原生编辑器/Diff/浏览器标签页且该标签页依然存活，尊重该原生标签页；否则一律自动加载选中会话（彻底杜绝左栏高亮、中栏空白初始页）
    if (persisted?.centerMode === "native" && hasActiveRichNativeEditorOrBrowserTab(st)) {
      return;
    }

    suppressInspectorAutoYieldUntil = Date.now() + 1800;
    openSessionInStageByRecord(targetSess, targetProjPath, {
      isAutoRestore: true,
      restoreSplitSpec,
    });
  }

  // [ZH] 订阅 Orca 原生 Zustand Store 与 `window.api.repos`：当用户执行「更改项目图标」「项目设置」「置顶」「未读」「静音」「隐藏」「创建组」「+ 新工作树」或打开任意原生编辑器/PDF/Diff/终端/浏览器标签页时 0ms 双向无损联动
  // [EN] Subscribe to Orca's Zustand mainStore & `window.api.repos` so Icon/Color changes, Project Settings, Native Menus, and Native Center Tabs sync in 0ms
  const orcaNativeMetaByPath = new Map();
  const orcaRepoByPath = new Map();
  const orcaRepoById = new Map();
  let orcaApiReposCache = [];
  let reposChangedUnsub = null;
  let orcaStoreUnsub = null;
  let orcaStoreBindAttempted = false;
  let lastOrcaStoreSyncSig = "";
  let lastOrcaRightTabSig = "";
  let lastOrcaRailViewSig = "";
  let lastOrcaCenterTabSig = "";
  let suppressInspectorAutoYieldUntil = 0;

  function canonicalOrcaPathKey(p) {
    return normalizePosix(p || "")
      .toLowerCase()
      .replace(/^\/private(?=\/)/, "");
  }

  function indexOrcaReposIntoMaps(repoList) {
    orcaRepoByPath.clear();
    orcaRepoById.clear();
    (Array.isArray(repoList) ? repoList : []).forEach((r, idx) => {
      if (!r || !r.id) return;
      const rec = {
        id: String(r.id),
        path: String(r.path || ""),
        displayName: typeof r.displayName === "string" ? r.displayName.trim() : "",
        badgeColor: typeof r.badgeColor === "string" ? r.badgeColor : "",
        repoIcon: r.repoIcon || null,
        projectGroupId: r.projectGroupId || "",
        hiddenFromSidebar: Boolean(r.hiddenFromSidebar),
        orderIdx: idx,
      };
      orcaRepoById.set(rec.id, rec);
      if (rec.path) {
        orcaRepoByPath.set(canonicalOrcaPathKey(rec.path), rec);
      }
    });
  }

  function findOrcaRepoMetaForPath(targetPath = "", fallbackLabel = "", explicitRepoId = "") {
    if (explicitRepoId && orcaRepoById.has(String(explicitRepoId))) {
      return orcaRepoById.get(String(explicitRepoId));
    }
    const norm = canonicalOrcaPathKey(targetPath);
    if (norm && orcaRepoByPath.has(norm)) return orcaRepoByPath.get(norm);
    const cleanLbl = String(fallbackLabel || "").trim().toLowerCase();
    if (cleanLbl) {
      for (const rec of orcaRepoById.values()) {
        if (rec.displayName && rec.displayName.toLowerCase() === cleanLbl) return rec;
        if (rec.path && rec.path.split("/").pop()?.toLowerCase() === cleanLbl) return rec;
      }
    }
    return null;
  }

  async function openNativeOrcaRepoSettings(repoPath, { iconSection = false, fallbackLabel = "" } = {}) {
    const repoMeta = findOrcaRepoMetaForPath(repoPath, fallbackLabel);
    const domMatch = findNativeOrcaRepoHeaderDom(fallbackLabel, repoPath, repoMeta?.id || "");
    const repoId = repoMeta?.id || domMatch?.repoId || "";
    if (!repoId) return false;
    closeThreadInspector();
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (!st || typeof st.openSettingsPage !== "function") return false;
    st.openSettingsTarget?.({
      pane: "repo",
      repoId,
      ...(iconSection ? { sectionId: `repo-${repoId}-icon` } : {}),
    });
    st.openSettingsPage();
    return true;
  }

  function computeOrcaActiveCenterTabSig(st) {
    if (!st) return "";
    const wtId = st.activeWorktreeId || "";
    const gid = st.activeGroupIdByWorktree?.[wtId] || "";
    const tid = st.activeTabIdByGroup?.[gid] || "";
    const tabs = Array.isArray(st.unifiedTabsByWorktree?.[wtId]) ? st.unifiedTabsByWorktree[wtId] : [];
    const activeTab = tabs.find((t) => t && t.id === tid) || null;
    return [
      tid,
      activeTab?.contentType || "",
      activeTab?.entityId || "",
      activeTab?.lastFocusedAt || 0,
      tabs.length,
    ].join("::");
  }

  function snapshotOrcaStoreMeta(st) {
    orcaNativeMetaByPath.clear();
    const parts = [];
    const effectiveRepos =
      Array.isArray(st?.repos) && st.repos.length > 0 ? st.repos : orcaApiReposCache;
    indexOrcaReposIntoMaps(effectiveRepos);
    for (const r of orcaRepoById.values()) {
      parts.push(
        `repo:${r.id}:${r.displayName}:${r.badgeColor}:${JSON.stringify(r.repoIcon)}:${r.projectGroupId}:${r.hiddenFromSidebar ? 1 : 0}`
      );
    }
    if (!st) {
      parts.sort();
      return parts.join("|");
    }
    const unreadMap = st.workspacesMarkedUnreadByUser || {};
    const mutedMap = st.notificationsMutedByWorktree || {};
    for (const list of Object.values(st.worktreesByRepo || {})) {
      for (const wt of Array.isArray(list) ? list : []) {
        if (!wt?.path) continue;
        const norm = normalizePosix(wt.path).toLowerCase();
        const isUnread = Boolean(wt.isUnread || unreadMap[wt.id]);
        const isMuted = Boolean(mutedMap[wt.id]);
        const entry = {
          id: wt.id,
          displayName: typeof wt.displayName === "string" ? wt.displayName.trim() : "",
          isPinned: Boolean(wt.isPinned),
          isUnread,
          isMuted,
          isArchived: Boolean(wt.isArchived),
          workspaceStatus: wt.workspaceStatus || "",
        };
        orcaNativeMetaByPath.set(norm, entry);
        parts.push(
          `${norm}:${entry.displayName}:${entry.isPinned ? 1 : 0}:${isUnread ? 1 : 0}:${isMuted ? 1 : 0}:${entry.isArchived ? 1 : 0}`
        );
      }
    }
    const fwRaw = st.folderWorkspaces;
    for (const fw of Array.isArray(fwRaw) ? fwRaw : Object.values(fwRaw || {})) {
      const fp = fw?.folderPath || fw?.path || "";
      if (!fp) continue;
      const norm = normalizePosix(fp).toLowerCase();
      if (!orcaNativeMetaByPath.has(norm)) {
        const name = typeof fw.displayName === "string" ? fw.displayName.trim() : fw.name || "";
        orcaNativeMetaByPath.set(norm, {
          id: String(fw.id || ""),
          displayName: name,
          isPinned: Boolean(fw.isPinned),
          isUnread: false,
          isMuted: false,
          isArchived: false,
          workspaceStatus: "",
        });
        parts.push(`fw:${norm}:${name}:${fw.isPinned ? 1 : 0}`);
      }
    }
    parts.sort();
    return parts.join("|");
  }

  async function refreshOrcaReposFromApi() {
    if (disposed || typeof window.api?.repos?.list !== "function") return;
    try {
      const list = await window.api.repos.list();
      if (Array.isArray(list)) {
        orcaApiReposCache = list;
        const bridge = await resolveOrcaRendererBridge();
        const st = bridge.mainStore?.getState?.();
        const nextSig = snapshotOrcaStoreMeta(st);
        if (nextSig !== lastOrcaStoreSyncSig) {
          lastOrcaStoreSyncSig = nextSig;
          renderUnifiedSidebarTree();
        }
      }
    } catch {}
  }

  if (typeof window.api?.repos?.onChanged === "function") {
    try {
      reposChangedUnsub = window.api.repos.onChanged(() => {
        void refreshOrcaReposFromApi();
      });
    } catch {}
  }
  void refreshOrcaReposFromApi();

  async function ensureOrcaMainStoreSubscription() {
    if (orcaStoreBindAttempted || disposed) return;
    orcaStoreBindAttempted = true;
    const bridge = await resolveOrcaRendererBridge();
    const store = bridge.mainStore;
    if (!store || typeof store.getState !== "function" || disposed) return;
    const initSt = store.getState();
    lastOrcaStoreSyncSig = snapshotOrcaStoreMeta(initSt);
    lastOrcaRightTabSig = `${Boolean(initSt?.rightSidebarOpen)}::${initSt?.rightSidebarTab || ""}`;
    lastOrcaRailViewSig = `${initSt?.sidebarBody || ""}::${initSt?.activeView || ""}`;
    lastOrcaCenterTabSig = computeOrcaActiveCenterTabSig(initSt);
    if (lastOrcaStoreSyncSig) renderUnifiedSidebarTree();
    if (typeof store.subscribe === "function") {
      orcaStoreUnsub = store.subscribe((st) => {
        if (disposed) return;
        if (st?.activeModal && st.activeModal !== "none") {
          closeModelEffortPopover();
          closeFloatingContextMenu();
        }
        const nextRailViewSig = `${st?.sidebarBody || ""}::${st?.activeView || ""}`;
        if (nextRailViewSig !== lastOrcaRailViewSig) {
          lastOrcaRailViewSig = nextRailViewSig;
          if (st?.sidebarBody && st.sidebarBody !== "workspaces" && unifiedTree.parentElement) {
            unifiedTree.hidden = true;
            unifiedTree.remove();
          }
          if (st?.activeView && st.activeView !== "terminal") {
            if (!threadInspector.hidden) closeThreadInspector({ reason: "surface-yield" });
            if (rightTermExpanded) setRightDockedTerminalOpen(false);
          } else if ((!st?.activeView || st.activeView === "terminal") && !isOrcaWorkspaceBoardOpen()) {
            void restoreSuspendedInspectorIfEligible();
          }
          window.setTimeout(() => mountSurfacesIntoOrcaDom(), 0);
        }
        const nextCenterTabSig = computeOrcaActiveCenterTabSig(st);
        if (nextCenterTabSig !== lastOrcaCenterTabSig) {
          lastOrcaCenterTabSig = nextCenterTabSig;
          // 当用户在 Orca 原生右侧资源管理器、源代码控制、智能体会话历史、⌘K 或快捷键打开/聚焦任意原生标签页时，立即自动让出中栏检视器！
          if (!threadInspector.hidden && Date.now() > suppressInspectorAutoYieldUntil) {
            closeThreadInspector({ reason: "user-explicit" });
          }
        }
        const nextRightSig = `${Boolean(st?.rightSidebarOpen)}::${st?.rightSidebarTab || ""}`;
        if (nextRightSig !== lastOrcaRightTabSig) {
          lastOrcaRightTabSig = nextRightSig;
          void syncVaultCommandDeckVisibility();
        }
        const nextMetaSig = snapshotOrcaStoreMeta(st);
        if (nextMetaSig !== lastOrcaStoreSyncSig) {
          lastOrcaStoreSyncSig = nextMetaSig;
          if (!scheduledTreeRaf) {
            scheduledTreeRaf = window.requestAnimationFrame(() => {
              scheduledTreeRaf = 0;
              renderUnifiedSidebarTree();
            });
          }
        }
      });
    }
  }

  // 动态绑定 Orca 渲染器自身的 Zustand Store、AI Vault 恢复引擎与原生结构化聊天启动器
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
        const wtActUrl = urls.find((u) => /\/assets\/worktree-activation-[^/]+\.js(?:\?|$)/.test(u));
        const launchUrl = urls.find(
          (u) =>
            /\/assets\/structured-agent-session-launch-[^/]+\.js(?:\?|$)/.test(u) &&
            !/create|surface|reload|publication|message/.test(u)
        );
        let mainStore = null;
        let resumeInChatLaunch = null;
        let activateWorktree = null;
        let launchStructuredNativeChat = null;

        if (clientUrl) {
          const clientMod = await import(clientUrl);
          mainStore =
            Object.values(clientMod).find(
              (v) => typeof v === "function" && typeof v.getState === "function" && typeof v.getState()?.openFile === "function"
            ) || null;
        }
        if (wtActUrl) {
          const wtMod = await import(wtActUrl);
          activateWorktree =
            Object.values(wtMod).find(
              (fn) => typeof fn === "function" && fn.length >= 1 && String(fn).includes("executionHostId")
            ) || null;
        }
        if (resumeUrl) {
          const resumeMod = await import(resumeUrl);
          resumeInChatLaunch =
            Object.values(resumeMod).find(
              (fn) => typeof fn === "function" && fn.length >= 4 && String(fn).includes("structured-native-chat")
            ) || null;
          if (!activateWorktree) {
            activateWorktree =
              Object.values(resumeMod).find(
                (fn) => typeof fn === "function" && fn.length === 2 && String(fn).includes("executionHostId")
              ) || null;
          }
        }
        if (launchUrl) {
          const launchMod = await import(launchUrl);
          launchStructuredNativeChat =
            Object.values(launchMod).find(
              (fn) => typeof fn === "function" && fn.length === 3 && String(fn).includes("launchResult")
            ) || null;
        }
        return { mainStore, resumeInChatLaunch, activateWorktree, launchStructuredNativeChat };
      } catch {
        return { mainStore: null, resumeInChatLaunch: null, activateWorktree: null, launchStructuredNativeChat: null };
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

  function stopLiveInspectorTailTimer() {
    if (liveInspectorTailTimer) {
      clearTimeout(liveInspectorTailTimer);
      clearInterval(liveInspectorTailTimer);
      liveInspectorTailTimer = 0;
    }
    if (liveInspectorSyncDebounceTimer) {
      clearTimeout(liveInspectorSyncDebounceTimer);
      liveInspectorSyncDebounceTimer = 0;
    }
    activeInspectorPullFn = null;
  }

  function requestActiveInspectorLiveSync({ immediate = false } = {}) {
    if (disposed || threadInspector.hidden || !activeInspectedConversation || typeof activeInspectorPullFn !== "function") {
      return;
    }
    if (liveInspectorSyncDebounceTimer) {
      if (!immediate) return;
      clearTimeout(liveInspectorSyncDebounceTimer);
      liveInspectorSyncDebounceTimer = 0;
    }
    liveInspectorSyncDebounceTimer = window.setTimeout(() => {
      liveInspectorSyncDebounceTimer = 0;
      if (!disposed && !threadInspector.hidden && typeof activeInspectorPullFn === "function") {
        void activeInspectorPullFn();
      }
    }, immediate ? 60 : 120);
  }

  function closeThreadInspector(opts = {}) {
    const reason =
      opts && typeof opts === "object" && typeof opts.reason === "string"
        ? opts.reason
        : "user-explicit";
    if (reason === "surface-yield") {
      if (activeInspectedConversation?.sessionId) {
        const sKey = `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`;
        suspendedInspectorState = {
          sessionKey: sKey,
          projectPath: activeInspectedConversation.projectPath || hubFocusedProjectPath || "",
          splitSpec:
            lastOpenSplitSpec && lastOpenSplitSpec.sessKey === sKey
              ? { ...lastOpenSplitSpec }
              : null,
        };
      }
    } else {
      userNavSeq += 1;
      suspendedInspectorState = null;
      lastOpenSplitSpec = null;
      writePersistedStageState({ centerMode: "native", splitFilePath: "" });
    }
    if (activeInspectedConversation && (voiceRuntime.listening || voiceRuntime.duplex || voiceRuntime.speaking)) {
      stopVoiceCapture();
    }
    stopLiveInspectorTailTimer();
    closeModelEffortPopover();
    threadInspector.hidden = true;
    activeInspectedConversation = null;
    activeComposerRefreshAttachments = null;
    activeComposerFocusInput = null;
    activeComposerSetHarness = null;
  }

  // [ZH] 联动切换 Orca 右侧原生功能面板（`explorer` / `source-control`）或丝滑展开/收起右侧悬浮简报抽屉（`nexus` / `briefing`，零右栏图标）
  // [EN] Switch native Orca Right-Sidebar (`explorer` / `source-control`) or toggle the right-edge floating Briefing drawer (`nexus` / `briefing`)
  async function syncOrcaRightSidebar(target = "briefing", { toggle = false } = {}) {
    if (target !== "explorer" && target !== "source-control") {
      const nextOpen = toggle ? !floatingBriefingOpen : true;
      if (!nextOpen) briefingManuallyCollapsedLatch = true;
      else briefingManuallyCollapsedLatch = false;
      setFloatingBriefingOpen(nextOpen);
      return nextOpen;
    }
    if (floatingBriefingOpen) {
      briefingManuallyCollapsedLatch = true;
      setFloatingBriefingOpen(false);
    }
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (!st) {
      fallbackRightSidebarTab = target;
      await syncVaultCommandDeckVisibility();
      return true;
    }
    try {
      if (target === "explorer") {
        if (typeof st.showRightSidebarFiles === "function") {
          st.showRightSidebarFiles();
        } else {
          st.setRightSidebarOpen?.(true);
          st.setRightSidebarTab?.("explorer");
        }
      } else {
        st.setRightSidebarOpen?.(true);
        st.setRightSidebarTab?.("source-control");
      }
      await syncVaultCommandDeckVisibility();
      return true;
    } catch {
      return false;
    }
  }

  // 切换到指定项目的 Orca Worktree 并同步打开右栏对应功能面板（Explorer 自动将该目录设为右栏原生资源管理器根路径）
  async function openProjectInOrcaRightPanel(projectPath, rightTab = "explorer", projectId = "") {
    suppressInspectorAutoYieldUntil = Date.now() + 420;
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, projectPath, "");
    if (st && wsTarget.id) {
      try {
        if (st.activeWorktreeId !== wsTarget.id) {
          if (typeof bridge.activateWorktree === "function") bridge.activateWorktree(wsTarget.id);
          else st.setActiveWorktree?.(wsTarget.id);
        }
        if (rightTab === "explorer" && projectPath) {
          const latest = bridge.mainStore.getState();
          latest.setExplorerDisplayRootForWorktree?.(wsTarget.id, projectPath);
        }
      } catch {}
    }
    if (projectId || projectPath) {
      void invokeGatewayRpc(
        "hub.nexusMessage",
        { type: "focusDashboardProject", projectId, projectPath },
        "nexus"
      );
    }
    await syncOrcaRightSidebar(rightTab);
  }

  // 自动清理早期误将目录当作文件打开所残留的错误 Editor 标签页（如 `.github` / `docs` -> `Not a regular file`）
  let healedBrokenDirTabsOnce = false;
  async function healBrokenDirectoryEditorTabs() {
    if (healedBrokenDirTabsOnce) return;
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    if (!st || !st.unifiedTabsByWorktree) return;
    healedBrokenDirTabsOnce = true;
    const closeFn =
      typeof st.closeUnifiedTab === "function"
        ? (id) => st.closeUnifiedTab(id)
        : typeof st.closeTab === "function"
          ? (id) => st.closeTab(id)
          : null;
    if (!closeFn) return;
    for (const [wtId, tabs] of Object.entries(st.unifiedTabsByWorktree)) {
      const sep = wtId.indexOf("::");
      const wtPath = sep > 0 ? wtId.slice(sep + 2) : "";
      for (const tab of Array.isArray(tabs) ? tabs : []) {
        if (tab?.contentType !== "editor") continue;
        const candidate = String(tab.filePath || tab.entityId || "");
        const absCandidate =
          candidate.startsWith("/") ? candidate : wtPath && candidate ? `${normalizePosix(wtPath)}/${candidate}` : "";
        if (!absCandidate.startsWith("/")) continue;
        const meta = await queryLocalFileMeta(absCandidate);
        if (meta && meta.isDirectory) {
          try {
            closeFn(tab.id);
          } catch {}
        }
      }
    }
  }

  async function queryLocalFileMeta(absPath) {
    if (!absPath || !String(absPath).startsWith("/")) return null;
    const cached = fileMetaCache.get(absPath);
    if (cached && Date.now() - cached.at < 6000) return cached.data;
    try {
      const resp = await fetch(
        `${ORIGIN}/local-file?meta=1&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(absPath)}`
      );
      if (!resp.ok) return null;
      const data = await resp.json();
      fileMetaCache.set(absPath, { at: Date.now(), data });
      return data;
    } catch {
      return null;
    }
  }

  // [ZH] 一键复制任意附件（图片直接复制高清像素到系统剪贴板供任意应用 Cmd+V 粘贴；代码/文档复制全文或 @路径）
  // [EN] Universal 1-click attachment copy (copies image pixels or file text/@path directly to OS clipboard)
  let lastCopiedAttachmentRecord = null;
  async function copyAttachmentItemToClipboard(item, mode = "auto") {
    if (!item?.path) return false;
    const meta = await queryLocalFileMeta(item.path);
    const realPath = meta?.realPath || item.path;
    const typeMeta = inferClientFileTypeMeta(realPath, meta || item);
    lastCopiedAttachmentRecord = { ...item, path: realPath };

    if (mode === "path") {
      const refStr = `@${realPath}`;
      try {
        if (typeof navigator.clipboard?.writeText === "function") {
          await navigator.clipboard.writeText(refStr);
          showTopToast(L("\u2713 \u5df2\u590d\u5236\u9644\u4ef6 @\u8def\u5f84", "\u2713 Copied attachment @path"));
          return true;
        }
      } catch {}
    }

    if (typeMeta.isImage && !item.isDirectory && !meta?.isDirectory && mode !== "path") {
      // 1) Web ClipboardItem (converts JPEG/WebP to PNG via offscreen canvas when required by Chromium clipboard)
      if (typeof navigator.clipboard?.write === "function" && typeof ClipboardItem === "function") {
        try {
          const imgUrl = `${ORIGIN}/local-file?kind=image&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(realPath)}`;
          const resp = await fetch(imgUrl);
          if (resp.ok) {
            let blob = await resp.blob();
            if (blob.type !== "image/png") {
              blob = await new Promise((resolve, reject) => {
                const tmpImg = new Image();
                tmpImg.crossOrigin = "anonymous";
                const objUrl = URL.createObjectURL(blob);
                tmpImg.onload = () => {
                  try {
                    const cv = document.createElement("canvas");
                    cv.width = tmpImg.naturalWidth || 1;
                    cv.height = tmpImg.naturalHeight || 1;
                    cv.getContext("2d")?.drawImage(tmpImg, 0, 0);
                    URL.revokeObjectURL(objUrl);
                    cv.toBlob((pngBlob) => (pngBlob ? resolve(pngBlob) : reject(new Error("toBlob failed"))), "image/png");
                  } catch (e) {
                    URL.revokeObjectURL(objUrl);
                    reject(e);
                  }
                };
                tmpImg.onerror = (e) => {
                  URL.revokeObjectURL(objUrl);
                  reject(e);
                };
                tmpImg.src = objUrl;
              });
            }
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            showTopToast(L("\u2713 \u5df2\u590d\u5236\u56fe\u7247\u5230\u526a\u8d34\u677f\uff08\u53ef\u76f4\u63a5 Cmd+V \u7c98\u8d34\uff09", "\u2713 Image copied to clipboard (ready to Cmd+V)"));
            return true;
          }
        } catch {}
      }
      // 2) Native OS clipboard fallback via local 127.0.0.1 gateway
      try {
        const hostCopy = await fetch(`${ORIGIN}/copy-attachment`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
          body: JSON.stringify({ path: realPath, mode: "image" }),
        });
        if (hostCopy.ok) {
          const resJson = await hostCopy.json();
          if (resJson?.ok) {
            showTopToast(L("\u2713 \u5df2\u590d\u5236\u56fe\u7247\u5230\u7cfb\u7edf\u526a\u8d34\u677f", "\u2713 Image copied to system clipboard"));
            return true;
          }
        }
      } catch {}
    }

    // 3) Code / Markdown / Text / Folder attachment copy
    try {
      if (!item.isDirectory && !meta?.isDirectory && mode !== "path") {
        const txtResp = await fetch(
          `${ORIGIN}/local-file?kind=text&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(realPath)}`
        );
        if (txtResp.ok) {
          const txtData = await txtResp.json();
          if (txtData?.ok && typeof txtData.body === "string") {
            if (typeof navigator.clipboard?.writeText === "function") {
              await navigator.clipboard.writeText(txtData.body);
              showTopToast(L("\u2713 \u5df2\u590d\u5236\u9644\u4ef6\u5185\u5bb9", "\u2713 Copied attachment contents"));
              return true;
            }
          }
        }
      }
      const hostCopy = await fetch(`${ORIGIN}/copy-attachment`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
        body: JSON.stringify({ path: realPath, mode: mode === "path" ? "path" : "auto" }),
      });
      if (hostCopy.ok) {
        const resJson = await hostCopy.json();
        if (resJson?.ok) {
          showTopToast(
            resJson.copiedKind === "path"
              ? L("\u2713 \u5df2\u590d\u5236\u9644\u4ef6\u8def\u5f84", "\u2713 Copied attachment path")
              : L("\u2713 \u5df2\u590d\u5236\u9644\u4ef6\u5185\u5bb9", "\u2713 Copied attachment contents")
          );
          return true;
        }
      }
    } catch {}

    try {
      await navigator.clipboard?.writeText(`@${realPath}`);
      showTopToast(L("\u2713 \u5df2\u590d\u5236\u9644\u4ef6 @\u8def\u5f84", "\u2713 Copied attachment @path"));
      return true;
    } catch {
      showTopToast(L("\u590d\u5236\u5931\u8d25", "Copy failed"));
      return false;
    }
  }

  function formatHumanFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  // [ZH] 页内零跳转附件灯箱预览（直接在当前页面丝滑弹出，支持多附件 ←/→ 切换、图片缩放、语法高亮代码、Markdown 公式渲染与一键复制，绝不另开新窗口或挤压聊天框）
  // [EN] In-page zero-navigation attachment lightbox (stays right on the current page with ←/→ gallery, zoom, syntax-highlighted code, LaTeX Markdown & 1-click Copy)
  async function previewAttachedItemInPlace(item, repoRoot = "", galleryList = []) {
    if (!item?.path && !item?.imageUrl && !item?.svgMarkup) return;
    const normalizedGallery =
      Array.isArray(galleryList) && galleryList.length > 0
        ? galleryList
        : [item];
    let activeIdx = Math.max(
      0,
      normalizedGallery.findIndex((x) =>
        item.path ? normalizePosix(x?.path || "") === normalizePosix(item.path) : x === item
      )
    );

    const loadSlidePayload = async (entry) => {
      if (entry?.svgMarkup) {
        return {
          kind: "svgDiagram",
          title: entry.name || "Diagram Preview",
          subtitle: entry.subtitle || "Vector Diagram",
          svgMarkup: entry.svgMarkup,
          rawSource: entry.rawSource || entry.svgMarkup,
        };
      }
      if (entry?.imageUrl && !entry?.path) {
        return {
          kind: "image",
          title: entry.name || "Image Preview",
          subtitle: entry.imageUrl,
          imageUrl: entry.imageUrl,
          realPath: "",
          sizeLabel: "",
        };
      }
      const meta = await queryLocalFileMeta(entry.path);
      const realPath = meta?.realPath || entry.path;
      const typeMeta = inferClientFileTypeMeta(realPath, meta || entry);
      const baseTitle = entry.name || realPath.split("/").pop() || "Attachment";
      const sizeLabel = formatHumanFileSize(meta?.size || entry.size || 0);

      if (entry.isDirectory || meta?.isDirectory) {
        const res = await invokeGatewayRpc("hub.sidebarMessage", { type: "listFiles", dirPath: realPath }, "sidebar");
        const dirMsg = Array.isArray(res?.messages) ? res.messages.find((m) => m?.type === "dirEntries") : null;
        const entries = Array.isArray(dirMsg?.entries) ? dirMsg.entries : [];
        return {
          kind: "folder",
          title: baseTitle,
          subtitle: realPath,
          realPath,
          sizeLabel: `${entries.length} items`,
          entries,
        };
      }

      if (typeMeta.isImage) {
        return {
          kind: "image",
          title: baseTitle,
          subtitle: [sizeLabel, realPath].filter(Boolean).join(" · "),
          imageUrl: entry.dataUrl || entry.imageUrl || buildLocalImageEndpointSrc(realPath),
          realPath,
          sizeLabel,
        };
      }

      let textBody = "";
      try {
        const resp = await fetch(
          `${ORIGIN}/local-file?kind=text&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(realPath)}`
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data?.ok) textBody = String(data.body || "");
        }
      } catch {}

      return {
        kind: /\.mdx?$/i.test(realPath) ? "markdown" : "code",
        title: baseTitle,
        subtitle: [sizeLabel, realPath].filter(Boolean).join(" · "),
        realPath,
        sizeLabel,
        language: inferEditorLanguage(realPath),
        body: textBody || L("(\u7a7a\u6587\u4ef6\u6216\u4e8c\u8fdb\u5236\u9644\u4ef6)", "(Empty or binary attachment)"),
      };
    };

    const initialPayload = await loadSlidePayload(normalizedGallery[activeIdx]);
    renderTopModal(
      {
        kind: "inPageAttachmentLightbox",
        title: initialPayload.title,
        subtitle: initialPayload.subtitle,
        slide: initialPayload,
        gallery: normalizedGallery,
        activeIdx,
        repoRoot,
        loadSlidePayload,
      },
      "sidebar",
      "hub.sidebarMessage"
    );
  }

  let activeOpenSplitFileFn = null;
  let activeCloseSplitFileFn = null;
  let activeIsSplitOpenFn = null;
  let lastOpenSplitSpec = null;

  // [ZH] 在当前会话主界面直接向右分屏打开代码、Markdown 富文本或图片预览（支持行号定位高亮、拖拽调宽与一键转原生编辑器，绝不打断对话上下文）
  // [EN] Open code, Rich Markdown, or image directly in a side-by-side Split Pane inside the active Session Stage
  async function openFileInSessionSplitPane({
    filePath,
    lineHint = 0,
    lineEndHint = 0,
    label = "",
    repoRoot = "",
    workspaceId = "",
    autoEdit = false,
  } = {}) {
    if (!filePath || threadInspector.hidden || typeof activeOpenSplitFileFn !== "function") {
      return openSmartFileOrArtifactInOrca({
        filePath,
        lineHint,
        lineEndHint,
        label,
        repoRoot,
        workspaceId,
        preferInSessionSplit: false,
        autoEdit,
      });
    }
    const cleanPath = String(filePath).split("#")[0];
    const meta = await queryLocalFileMeta(cleanPath);
    if (meta && meta.exists === false) {
      showTopToast(L(`\u672a\u627e\u5230\u6587\u4ef6: ${cleanPath.split("/").pop()}`, `File not found: ${cleanPath.split("/").pop()}`));
      return false;
    }
    const realPath = meta?.realPath || cleanPath;
    if (meta?.isDirectory) {
      await openProjectInOrcaRightPanel(realPath, "explorer");
      return true;
    }
    return activeOpenSplitFileFn({
      filePath: realPath,
      lineHint,
      lineEndHint,
      label: label || realPath.split("/").pop() || "File",
      repoRoot,
      workspaceId,
      meta,
      autoEdit,
    });
  }

  // 智能打开任意本地路径：会话主界面内默认原地分屏展开详细内容；目录转入右侧资源管理器；显式请求时直达中栏原生编辑器
  async function openSmartFileOrArtifactInOrca({
    filePath,
    lineHint = 0,
    lineEndHint = 0,
    label = "",
    repoRoot = "",
    workspaceId = "",
    isDiff = false,
    syncExplorer = true,
    preferInSessionSplit = true,
    autoEdit = false,
  } = {}) {
    if (!filePath) return false;
    const cleanPath = String(filePath).split("#")[0];
    const meta = await queryLocalFileMeta(cleanPath);
    const realPath = meta?.realPath || cleanPath;

    if (meta && meta.exists && meta.isDirectory) {
      await openProjectInOrcaRightPanel(realPath, "explorer");
      showTopToast(`Opened folder "${realPath.split("/").pop()}" in Right Explorer.`);
      return true;
    }

    if (meta && meta.exists === false) {
      showTopToast(`File not found on disk: ${cleanPath.split("/").pop()}`);
      return false;
    }

    if (
      preferInSessionSplit &&
      !isDiff &&
      !threadInspector.hidden &&
      typeof activeOpenSplitFileFn === "function"
    ) {
      return activeOpenSplitFileFn({
        filePath: realPath,
        lineHint,
        lineEndHint,
        label: label || realPath.split("/").pop() || "File",
        repoRoot,
        workspaceId,
        meta,
        autoEdit,
      });
    }

    const typeMeta = inferClientFileTypeMeta(realPath, meta);
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, realPath, workspaceId);
    const normReal = normalizePosix(realPath).toLowerCase();
    const normWs = normalizePosix(wsTarget?.path || "").toLowerCase();
    const isInsideOrcaWorktree = Boolean(
      normWs && (normReal === normWs || normReal.startsWith(normWs + "/"))
    );

    if (typeMeta.isImage && meta?.isFile) {
      const imageUrl = `${ORIGIN}/local-file?kind=image&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(realPath)}`;
      renderTopModal(
        {
          kind: "imagePreview",
          title: label || realPath.split("/").pop() || "Image Preview",
          subtitle: realPath,
          imageUrl,
          filePath: isInsideOrcaWorktree ? realPath : "",
          rawPath: realPath,
          repoRoot: repoRoot || wsTarget?.path || "",
        },
        "sidebar",
        "hub.sidebarMessage"
      );
      return true;
    }

    if (!isInsideOrcaWorktree && meta?.isFile) {
      try {
        const resp = await fetch(
          `${ORIGIN}/local-file?kind=text&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(realPath)}`
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data?.ok) {
            renderTopModal(
              {
                kind: "externalFilePreview",
                title: label || realPath.split("/").pop() || "File Preview",
                subtitle: lineHint > 0 ? `${realPath} (Line ${lineHint})` : realPath,
                rawPath: realPath,
                body: data.body || "",
              },
              "sidebar",
              "hub.sidebarMessage"
            );
            return true;
          }
        }
      } catch {}
    }

    return openRealFileInOrca({
      filePath: realPath,
      repoRoot,
      workspaceId,
      isDiff,
      syncExplorer,
      lineHint,
    });
  }

  async function activateWorktreeInCenterStage(targetPath, fallbackWorkspaceId = "") {
    closeThreadInspector();
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, targetPath, fallbackWorkspaceId);
    if (st && wsTarget.id) {
      try {
        st.closeSettingsPage?.();
        st.setActiveView?.("terminal");
        if (typeof bridge.activateWorktree === "function") {
          bridge.activateWorktree(wsTarget.id);
        } else {
          st.setActiveWorktree?.(wsTarget.id);
          clickNativeWorktreeCardInDom(wsTarget.id);
        }
        return true;
      } catch {}
    }
    if (fallbackWorkspaceId) return clickNativeWorktreeCardInDom(fallbackWorkspaceId);
    return false;
  }

  // [ZH] 点击左栏项目行：优先检查是否已有打开的原生会话或代码标签页，绝不盲目激活空 Worktree 弹出黑框终端（修复 Screenshot 7）
  // [EN] Project row selection: inspect existing rich tabs first; never blindly activate an empty worktree that spawns a blank PTY terminal
  async function selectProjectStageInOrca(act) {
    if (act?.projectPath) {
      hubFocusedProjectPath = act.projectPath;
      syncRightTerminalDockHeader();
    }
    await syncOrcaRightSidebar("nexus");

    if (act?.leadConversation && act.leadConversation.sessionId) {
      await openRealConversationInOrca(act.leadConversation);
      return;
    }

    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, act?.projectPath || "", act?.workspaceId || "");

    if (st && wsTarget.id) {
      const tabs = Array.isArray(st.unifiedTabsByWorktree?.[wsTarget.id])
        ? st.unifiedTabsByWorktree[wsTarget.id]
        : [];
      const richTab =
        tabs.find((t) => t.contentType === "agent-session") ||
        tabs.find((t) => t.contentType === "editor" || t.contentType === "diff") ||
        null;
      if (richTab) {
        try {
          closeThreadInspector();
          st.closeSettingsPage?.();
          st.setActiveView?.("terminal");
          if (st.activeWorktreeId !== wsTarget.id) {
            if (typeof bridge.activateWorktree === "function") bridge.activateWorktree(wsTarget.id);
            else st.setActiveWorktree?.(wsTarget.id);
          }
          st.focusGroup?.(wsTarget.id, richTab.groupId);
          st.activateTab?.(richTab.id);
          if (richTab.contentType) st.setActiveTabType?.(richTab.contentType, wsTarget.id);
          return;
        } catch {}
      }
    }
  }

  // 直接在 Orca 原生中栏编辑器中打开任意代码、Markdown 阅读页或 Git Diff，并在右栏处于 Explorer 时自动同步文件树定位
  async function openRealFileInOrca({
    filePath,
    repoRoot = "",
    workspaceId = "",
    isDiff = false,
    openedByHost = false,
    syncExplorer = false,
  } = {}) {
    if (!filePath) return false;
    const preMeta = await queryLocalFileMeta(filePath);
    if (preMeta && preMeta.exists && preMeta.isDirectory) {
      await openProjectInOrcaRightPanel(preMeta.realPath || filePath, "explorer");
      return true;
    }
    if (preMeta && preMeta.realPath) filePath = preMeta.realPath;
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
      let latest = bridge.mainStore.getState();
      if (typeof latest.ensureWorktreeRootGroup === "function") {
        try {
          latest.ensureWorktreeRootGroup(wsTarget.id);
          latest = bridge.mainStore.getState();
        } catch {}
      }
      const targetGroupId = latest.activeGroupIdByWorktree?.[wsTarget.id] ?? undefined;
      if (isDiff && typeof latest.openDiff === "function") {
        latest.openDiff(wsTarget.id, filePath, relPath, language, false, { targetGroupId });
        return true;
      }
      // [ZH] 对 `.md` / `.mdx` 文档优先唤起 Orca 原生富文本 Markdown 阅读器（openMarkdownPreview + rich 模式）
      // [EN] Open `.md` / `.mdx` files directly in Orca's native Rich Markdown Reader (`openMarkdownPreview` / `rich` view mode)
      const isMarkdownFile = /\.mdx?$/i.test(filePath) || language === "markdown";
      if (isMarkdownFile && typeof latest.openMarkdownPreview === "function") {
        const openedPreview = latest.openMarkdownPreview(
          {
            filePath,
            relativePath: relPath,
            worktreeId: wsTarget.id,
            runtimeEnvironmentId: null,
            language: "markdown",
          },
          {
            ...(targetGroupId ? { targetGroupId } : {}),
          }
        );
        if (openedPreview !== false) {
          if (syncExplorer && latest.rightSidebarOpen && latest.rightSidebarTab === "explorer") {
            try {
              latest.revealInExplorer?.(wsTarget.id, filePath);
            } catch {}
          }
          return true;
        }
      }
      const openedFileId = await latest.openFile(
        {
          filePath,
          relativePath: relPath,
          worktreeId: wsTarget.id,
          runtimeEnvironmentId: null,
          language,
          mode: isMarkdownFile ? "view" : "edit",
        },
        {
          preview: false,
          focusEditor: true,
          ...(targetGroupId ? { targetGroupId } : {}),
        }
      );
      if (isMarkdownFile && openedFileId && typeof latest.setMarkdownViewMode === "function") {
        try {
          latest.setMarkdownViewMode(openedFileId, "rich");
        } catch {}
      }
      if (syncExplorer && latest.rightSidebarOpen && latest.rightSidebarTab === "explorer") {
        try {
          latest.revealInExplorer?.(wsTarget.id, filePath);
        } catch {}
      }
      return true;
    } catch (err) {
      showTopToast(`Could not open ${filePath.split("/").pop()}: ${err?.message || err}`);
      return false;
    }
  }

  // 构建会话内已知文件的快速索引表，使反引号代码胶囊（如 `orcaPrismClient.js`、`orca-plugin.json`）也能一键在编辑器中打开
  function buildSessionFileLookup(projectPath = "", sessionFiles = []) {
    const byExact = new Map();
    const byBase = new Map();
    for (const f of Array.isArray(sessionFiles) ? sessionFiles : []) {
      const p = typeof f === "string" ? f : f?.path || "";
      if (!p) continue;
      const base = p.split("/").pop();
      if (base && !byBase.has(base.toLowerCase())) byBase.set(base.toLowerCase(), p);
      if (f?.relativePath) byExact.set(String(f.relativePath).toLowerCase(), p);
    }
    return {
      resolveCodeToken(token) {
        const clean = String(token || "").trim().replace(/^['"]|['"]$/g, "");
        if (!clean || clean.length > 180 || /\s/.test(clean) || /^[0-9/]+$/.test(clean)) return "";
        const noHash = clean.split("#")[0].replace(/:\d+(?::\d+)?$/, "");
        if (noHash.startsWith("/") && /\.[a-z0-9]{1,8}$/i.test(noHash)) return noHash;
        const low = noHash.toLowerCase();
        if (byExact.has(low)) return byExact.get(low);
        if (byBase.has(low)) return byBase.get(low);
        if (
          projectPath &&
          !noHash.startsWith("http") &&
          !noHash.startsWith("--") &&
          /^(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:js|mjs|cjs|jsx|ts|tsx|md|json|css|scss|html|py|sh|yml|yaml|toml|rs|go|sql|png|jpg|jpeg|webp|svg|pdf)$/i.test(
            noHash
          )
        ) {
          return `${normalizePosix(projectPath)}/${noHash}`;
        }
        return "";
      },
    };
  }

  // ---- 出版级多语言 O(N) 语法高亮引擎 + 双核 LaTeX 数学公式（Orca 原生 KaTeX + 内置语义 MathML）+ 矢量图表渲染器 ----
  const syntaxHighlightLru = createBoundedLru(120);
  const mathRenderLru = createBoundedLru(640);
  let hostKatexEngine = null;
  let hostKatexPromise = null;

  function ensureHostKatexEngine() {
    if (hostKatexEngine) return Promise.resolve(hostKatexEngine);
    if (hostKatexPromise) return hostKatexPromise;
    hostKatexPromise = (async () => {
      try {
        const cssHref = cfg?.hostAssets?.katexCss || "";
        if (cssHref && !document.getElementById("mhh-orca-katex-css")) {
          const link = document.createElement("link");
          link.id = "mhh-orca-katex-css";
          link.rel = "stylesheet";
          link.href = cssHref;
          document.head.appendChild(link);
        }
        let jsHref = cfg?.hostAssets?.katexJs || "";
        if (!jsHref) {
          const found = [...document.querySelectorAll("script[src], link[href]")]
            .map((el) => el.getAttribute("src") || el.getAttribute("href") || "")
            .find((u) => /\/assets\/katex-[A-Za-z0-9_-]+\.js$/i.test(u) && !/katex\.min-/i.test(u));
          if (found) jsHref = found;
        }
        if (!jsHref) return null;
        const mod = await import(jsHref);
        const engine = mod?.t || mod?.default || (typeof mod?.renderToString === "function" ? mod : null);
        if (engine && typeof engine.renderToString === "function") {
          hostKatexEngine = engine;
          // 无缝升级页面上首批已用 MathML 预渲染的公式节点
          for (const el of document.querySelectorAll("[data-mhh-tex-pending='1']")) {
            const rawTex = el.getAttribute("data-mhh-tex") || "";
            const isDisp = el.getAttribute("data-mhh-tex-display") === "1";
            if (!rawTex) continue;
            try {
              const html = renderKatexCached(rawTex, isDisp);
              if (html) {
                el.removeAttribute("data-mhh-tex-pending");
                const targetBox = el.querySelector(".mhh-md-math-inner") || el;
                targetBox.innerHTML = html;
              }
            } catch {}
          }
          return engine;
        }
      } catch {}
      return null;
    })();
    return hostKatexPromise;
  }
  void ensureHostKatexEngine();

  function renderKatexCached(tex, displayMode) {
    if (!hostKatexEngine) return "";
    const cacheKey = `${displayMode ? "D" : "I"}:${tex}`;
    const hit = mathRenderLru.get(cacheKey);
    if (hit) return hit;
    try {
      const html = hostKatexEngine.renderToString(tex, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: "ignore",
        trust: false,
      });
      if (html) {
        mathRenderLru.set(cacheKey, html);
        return html;
      }
    } catch {}
    return "";
  }

  const TEX_SYMBOLS = {
    alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", epsilon: "\u03f5", varepsilon: "\u03b5",
    zeta: "\u03b6", eta: "\u03b7", theta: "\u03b8", vartheta: "\u03d1", iota: "\u03b9", kappa: "\u03ba",
    lambda: "\u03bb", mu: "\u03bc", nu: "\u03bd", xi: "\u03be", pi: "\u03c0", varpi: "\u03d6",
    rho: "\u03c1", varrho: "\u03f1", sigma: "\u03c3", varsigma: "\u03c2", tau: "\u03c4", upsilon: "\u03c5",
    phi: "\u03d5", varphi: "\u03c6", chi: "\u03c7", psi: "\u03c8", omega: "\u03c9",
    Gamma: "\u0393", Delta: "\u0394", Theta: "\u0398", Lambda: "\u039b", Xi: "\u039e", Pi: "\u03a0",
    Sigma: "\u03a3", Upsilon: "\u03a5", Phi: "\u03a6", Psi: "\u03a8", Omega: "\u03a9",
    cdot: "\u22c5", cdots: "\u22ef", ldots: "\u2026", dots: "\u2026", vdots: "\u22ee", ddots: "\u22f1",
    times: "\u00d7", div: "\u00f7", pm: "\u00b1", mp: "\u2213", circ: "\u00b0", bullet: "\u2219",
    star: "\u22c6", ast: "\u2217", oplus: "\u2295", otimes: "\u2297", odot: "\u2299",
    leq: "\u2264", le: "\u2264", geq: "\u2265", ge: "\u2265", neq: "\u2260", ne: "\u2260",
    approx: "\u2248", equiv: "\u2261", sim: "\u223c", simeq: "\u2243", cong: "\u2245", propto: "\u221d",
    ll: "\u226a", gg: "\u226b", in: "\u2208", notin: "\u2209", ni: "\u220b",
    subset: "\u2282", subseteq: "\u2286", supset: "\u2283", supseteq: "\u2287",
    cup: "\u222a", cap: "\u2229", setminus: "\u2216", emptyset: "\u2205", varnothing: "\u2205",
    forall: "\u2200", exists: "\u2203", nexists: "\u2204", neg: "\u00ac", lnot: "\u00ac",
    land: "\u2227", lor: "\u2228", implies: "\u27f9", iff: "\u27fa",
    to: "\u2192", rightarrow: "\u2192", leftarrow: "\u2190", leftrightarrow: "\u2194",
    Rightarrow: "\u21d2", Leftarrow: "\u21d0", Leftrightarrow: "\u21d4",
    longmapsto: "\u27fc", mapsto: "\u21a6", uparrow: "\u2191", downarrow: "\u2193",
    sum: "\u2211", prod: "\u220f", coprod: "\u2210", int: "\u222b", iint: "\u222c", oint: "\u222e",
    partial: "\u2202", nabla: "\u2207", infty: "\u221e", aleph: "\u2135", ell: "\u2113", hbar: "\u210f",
    Re: "\u211c", Im: "\u2111", wp: "\u2118",
    langle: "\u27e8", rangle: "\u27e9", lceil: "\u2308", rceil: "\u2309", lfloor: "\u230a", rfloor: "\u230b",
    vert: "|", Vert: "\u2016", mid: "|", parallel: "\u2225", perp: "\u22a5", angle: "\u2220", triangle: "\u25b3",
    checkmark: "\u2713", dagger: "\u2020", ddagger: "\u2021",
  };

  const TEX_FUNCTIONS = new Set([
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
    "sinh", "cosh", "tanh", "exp", "log", "ln", "lg", "lim", "limsup", "liminf",
    "sup", "inf", "max", "min", "arg", "argmax", "argmin", "det", "dim", "ker",
    "deg", "gcd", "Pr", "hom", "tr", "rank", "diag", "softmax", "sigmoid", "Attention", "RoPE",
  ]);

  const TEX_ACCENTS = {
    hat: "\u0302", widehat: "\u0302", bar: "\u0304", overline: "\u00af",
    vec: "\u2192", overrightarrow: "\u2192", tilde: "\u0303", widetilde: "\u0303",
    dot: "\u02d9", ddot: "\u00a8", check: "\u02c7", breve: "\u02d8",
  };

  function escapeXmlText(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 零外部依赖 TeX -> 标准浏览器原生 MathML 排版器（支持分式、上下标、根式、矩阵、希腊字母、\text 中文混排与修饰符）
  function renderTexToMathMlHtml(rawTex, displayMode = false) {
    const src = String(rawTex || "").trim();
    if (!src) return "";
    let pos = 0;
    const len = src.length;

    const skipSpaces = () => {
      while (pos < len && /\s/.test(src[pos])) pos++;
    };

    const readBracedRaw = () => {
      skipSpaces();
      if (src[pos] !== "{") return pos < len ? src[pos++] : "";
      pos++;
      let depth = 1;
      let start = pos;
      while (pos < len && depth > 0) {
        if (src[pos] === "\\") {
          pos += 2;
          continue;
        }
        if (src[pos] === "{") depth++;
        else if (src[pos] === "}") depth--;
        pos++;
      }
      return src.slice(start, Math.max(start, pos - 1));
    };

    const parseAtom = (depth) => {
      if (depth > 28) return "";
      skipSpaces();
      if (pos >= len || src[pos] === "}" || src[pos] === "&") return "";

      if (src[pos] === "{") {
        pos++;
        const inner = parseExpr(depth + 1, "}");
        if (src[pos] === "}") pos++;
        return `<mrow>${inner}</mrow>`;
      }

      if (src[pos] === "\\") {
        pos++;
        if (pos >= len) return "";
        const ch = src[pos];
        if (!/[A-Za-z]/.test(ch)) {
          pos++;
          if (ch === "|") return `<mo>\u2016</mo>`;
          if (ch === "," || ch === ";" || ch === ":") return `<mspace width="0.22em"/>`;
          if (ch === "!") return "";
          if (ch === " ") return `<mspace width="0.32em"/>`;
          if (ch === "\\") return `<mspace linebreak="newline"/>`;
          return `<mo>${escapeXmlText(ch)}</mo>`;
        }
        let cmdStart = pos;
        while (pos < len && /[A-Za-z]/.test(src[pos])) pos++;
        const cmd = src.slice(cmdStart, pos);

        if (cmd === "left" || cmd === "right" || cmd === "bigl" || cmd === "bigr" || cmd === "Bigl" || cmd === "Bigr") {
          skipSpaces();
          if (pos < len) {
            if (src[pos] === ".") {
              pos++;
              return "";
            }
            if (src.startsWith("\\|", pos)) {
              pos += 2;
              return `<mo>\u2016</mo>`;
            }
            if (src.startsWith("\\{", pos) || src.startsWith("\\}", pos)) {
              const b = src[pos + 1];
              pos += 2;
              return `<mo>${b}</mo>`;
            }
            if (src.startsWith("\\langle", pos)) {
              pos += 7;
              return `<mo>\u27e8</mo>`;
            }
            if (src.startsWith("\\rangle", pos)) {
              pos += 7;
              return `<mo>\u27e9</mo>`;
            }
            const dCh = src[pos++];
            return `<mo>${escapeXmlText(dCh)}</mo>`;
          }
          return "";
        }

        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
          const num = parseAtom(depth + 1);
          const den = parseAtom(depth + 1);
          return `<mfrac><mrow>${num}</mrow><mrow>${den}</mrow></mfrac>`;
        }

        if (cmd === "binom") {
          const top = parseAtom(depth + 1);
          const bot = parseAtom(depth + 1);
          return `<mrow><mo>(</mo><mfrac linethickness="0"><mrow>${top}</mrow><mrow>${bot}</mrow></mfrac><mo>)</mo></mrow>`;
        }

        if (cmd === "sqrt") {
          skipSpaces();
          let deg = "";
          if (src[pos] === "[") {
            pos++;
            const dStart = pos;
            while (pos < len && src[pos] !== "]") pos++;
            const degRaw = src.slice(dStart, pos);
            if (src[pos] === "]") pos++;
            deg = renderTexInner(degRaw, depth + 1);
          }
          const rad = parseAtom(depth + 1);
          return deg ? `<mroot><mrow>${rad}</mrow><mrow>${deg}</mrow></mroot>` : `<msqrt><mrow>${rad}</mrow></msqrt>`;
        }

        if (
          cmd === "text" ||
          cmd === "textrm" ||
          cmd === "mathrm" ||
          cmd === "textbf" ||
          cmd === "mathbf" ||
          cmd === "mathit" ||
          cmd === "mathsf" ||
          cmd === "texttt" ||
          cmd === "mathcal" ||
          cmd === "mathbb" ||
          cmd === "operatorname"
        ) {
          const rawTxt = readBracedRaw()
            .replace(/\\_/g, "_")
            .replace(/\\%/g, "%")
            .replace(/\\&/g, "&")
            .replace(/\\#/g, "#")
            .replace(/\\\{/g, "{")
            .replace(/\\\}/g, "}");
          const variant =
            cmd === "textbf" || cmd === "mathbf"
              ? ' mathvariant="bold"'
              : cmd === "texttt"
                ? ' mathvariant="monospace"'
                : cmd === "mathbb"
                  ? ' mathvariant="double-struck"'
                  : cmd === "mathcal"
                    ? ' mathvariant="script"'
                    : ' mathvariant="normal"';
          return `<mtext${variant}>${escapeXmlText(rawTxt)}</mtext>`;
        }

        if (cmd === "quad") return `<mspace width="1em"/>`;
        if (cmd === "qquad") return `<mspace width="2em"/>`;
        if (cmd === "hspace" || cmd === "vspace") {
          readBracedRaw();
          return `<mspace width="0.5em"/>`;
        }
        if (cmd === "color" || cmd === "textcolor") {
          const clr = readBracedRaw();
          if (cmd === "textcolor") {
            const body = parseAtom(depth + 1);
            return `<mstyle style="color:${escapeXmlText(clr)}">${body}</mstyle>`;
          }
          return "";
        }

        if (Object.prototype.hasOwnProperty.call(TEX_ACCENTS, cmd)) {
          const base = parseAtom(depth + 1);
          return `<mover accent="true"><mrow>${base}</mrow><mo>${escapeXmlText(TEX_ACCENTS[cmd])}</mo></mover>`;
        }

        if (cmd === "begin") {
          const env = readBracedRaw().trim();
          const endTag = `\\end{${env}}`;
          const endIdx = src.indexOf(endTag, pos);
          const bodyRaw = endIdx >= 0 ? src.slice(pos, endIdx) : src.slice(pos);
          pos = endIdx >= 0 ? endIdx + endTag.length : len;
          const rows = bodyRaw
            .split(/\\\\/)
            .map((r) => r.trim())
            .filter(Boolean);
          const mtrs = rows
            .map((rowStr) => {
              const cols = rowStr.split("&").map((c) => `<mtd><mrow>${renderTexInner(c.trim(), depth + 1)}</mrow></mtd>`);
              return `<mtr>${cols.join("")}</mtr>`;
            })
            .join("");
          const table = `<mtable>${mtrs}</mtable>`;
          if (env === "pmatrix") return `<mrow><mo>(</mo>${table}<mo>)</mo></mrow>`;
          if (env === "bmatrix") return `<mrow><mo>[</mo>${table}<mo>]</mo></mrow>`;
          if (env === "Bmatrix") return `<mrow><mo>{</mo>${table}<mo>}</mo></mrow>`;
          if (env === "vmatrix") return `<mrow><mo>|</mo>${table}<mo>|</mo></mrow>`;
          if (env === "Vmatrix") return `<mrow><mo>\u2016</mo>${table}<mo>\u2016</mo></mrow>`;
          if (env === "cases") return `<mrow><mo>{</mo>${table}</mrow>`;
          return table;
        }

        if (TEX_FUNCTIONS.has(cmd)) {
          return `<mi mathvariant="normal">${escapeXmlText(cmd)}</mi>`;
        }
        if (Object.prototype.hasOwnProperty.call(TEX_SYMBOLS, cmd)) {
          const sym = TEX_SYMBOLS[cmd];
          const isGreekId = /^[a-z\u03b1-\u03c9\u0391-\u03a9]$/i.test(sym);
          return isGreekId ? `<mi>${sym}</mi>` : `<mo>${escapeXmlText(sym)}</mo>`;
        }
        return `<mi>${escapeXmlText(cmd)}</mi>`;
      }

      const ch = src[pos];
      if (/[0-9]/.test(ch)) {
        let nStart = pos;
        while (pos < len && /[0-9.,]/.test(src[pos])) pos++;
        return `<mn>${escapeXmlText(src.slice(nStart, pos))}</mn>`;
      }
      if (/[A-Za-z]/.test(ch)) {
        pos++;
        return `<mi>${escapeXmlText(ch)}</mi>`;
      }
      pos++;
      if (ch === "-") return `<mo>\u2212</mo>`;
      if (ch === "*") return `<mo>\u2217</mo>`;
      return `<mo>${escapeXmlText(ch)}</mo>`;
    };

    const parseScripted = (depth) => {
      let base = parseAtom(depth);
      if (!base) return "";
      let sub = "";
      let sup = "";
      while (pos < len) {
        skipSpaces();
        if (src[pos] === "'") {
          let primes = "";
          while (src[pos] === "'") {
            primes += "\u2032";
            pos++;
          }
          sup = sup ? `${sup}<mo>${primes}</mo>` : `<mo>${primes}</mo>`;
          continue;
        }
        if (src[pos] === "_" && !sub) {
          pos++;
          sub = parseAtom(depth + 1) || `<mi></mi>`;
          continue;
        }
        if (src[pos] === "^" && !sup) {
          pos++;
          sup = parseAtom(depth + 1) || `<mi></mi>`;
          continue;
        }
        break;
      }
      if (sub && sup) return `<msubsup><mrow>${base}</mrow><mrow>${sub}</mrow><mrow>${sup}</mrow></msubsup>`;
      if (sub) return `<msub><mrow>${base}</mrow><mrow>${sub}</mrow></msub>`;
      if (sup) return `<msup><mrow>${base}</mrow><mrow>${sup}</mrow></msup>`;
      return base;
    };

    const parseExpr = (depth, stopChar = "") => {
      const parts = [];
      while (pos < len) {
        skipSpaces();
        if (pos >= len) break;
        if (stopChar && src[pos] === stopChar) break;
        if (src[pos] === "}") break;
        const item = parseScripted(depth);
        if (!item) {
          if (pos < len && src[pos] !== stopChar && src[pos] !== "}") pos++;
          else break;
        } else {
          parts.push(item);
        }
      }
      return parts.join("");
    };

    function renderTexInner(subTex, depth) {
      const savedPos = pos;
      return (() => {
        const subHtml = renderTexToMathMlInnerOnly(subTex, depth);
        pos = savedPos;
        return subHtml;
      })();
    }

    const bodyMl = parseExpr(0, "");
    return `<math xmlns="http://www.w3.org/1998/Math/MathML"${displayMode ? ' display="block"' : ""}><mrow>${bodyMl}</mrow></math>`;
  }

  function renderTexToMathMlInnerOnly(subTex, depth = 0) {
    if (!subTex || depth > 24) return escapeXmlText(subTex || "");
    const full = renderTexToMathMlHtml(subTex, false);
    return full
      .replace(/^<math[^>]*><mrow>/, "")
      .replace(/<\/mrow><\/math>$/, "");
  }

  function createLatexMathDomNode(rawTex, displayMode = false) {
    const cleanTex = String(rawTex || "").trim();
    const el = document.createElement(displayMode ? "div" : "span");
    el.className = displayMode ? "mhh-md-math-block" : "mhh-md-math-inline";
    el.setAttribute("data-mhh-tex", cleanTex);
    el.setAttribute("data-mhh-tex-display", displayMode ? "1" : "0");

    const inner = document.createElement("span");
    inner.className = "mhh-md-math-inner";
    const katexHtml = renderKatexCached(cleanTex, displayMode);
    if (katexHtml) {
      inner.innerHTML = katexHtml;
    } else {
      el.setAttribute("data-mhh-tex-pending", "1");
      inner.innerHTML = renderTexToMathMlHtml(cleanTex, displayMode);
      void ensureHostKatexEngine();
    }
    el.appendChild(inner);

    if (displayMode) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "mhh-md-math-copy";
      copyBtn.textContent = "Copy TeX";
      copyBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        navigator.clipboard?.writeText(cleanTex).then(() => {
          copyBtn.textContent = "\u2713 Copied";
          setTimeout(() => {
            copyBtn.textContent = "Copy TeX";
          }, 1300);
        });
      });
      el.appendChild(copyBtn);
    }
    return el;
  }

  // O(N) 多语言状态机语法高亮器（支持 Python 多行三引号文档字符串、JS/TS 模板字符串、C/Rust/Go 块注释、Shell/JSON/YAML/SQL/Diff 等）
  const SYN_KEYWORDS_DECL = new Set([
    "def", "class", "function", "fn", "func", "struct", "enum", "trait", "impl", "interface", "type",
    "const", "let", "var", "static", "pub", "private", "protected", "public", "readonly", "final",
    "namespace", "module", "package", "import", "from", "export", "as", "use", "mod", "crate",
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "UPDATE", "DELETE", "JOIN", "LEFT", "RIGHT", "INNER",
    "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "GROUP", "BY", "ORDER", "LIMIT", "HAVING", "VALUES",
  ]);
  const SYN_KEYWORDS_CTL = new Set([
    "if", "elif", "else", "for", "while", "do", "switch", "case", "default", "match", "break", "continue",
    "return", "yield", "await", "async", "try", "except", "catch", "finally", "raise", "throw",
    "with", "assert", "pass", "del", "in", "is", "not", "and", "or", "lambda", "typeof", "instanceof",
    "new", "delete", "void", "defer", "go", "select", "chan", "where", "unsafe", "loop", "move",
    "then", "fi", "esac", "done", " end",
  ]);
  const SYN_TYPES_BUILTINS = new Set([
    "int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object", "any", "unknown",
    "never", "string", "number", "boolean", "symbol", "bigint", "usize", "isize", "u8", "u16", "u32", "u64",
    "i8", "i16", "i32", "i64", "f32", "f64", "Vec", "Option", "Result", "Box", "Arc", "Rc", "String",
    "Promise", "Array", "Map", "Set", "WeakMap", "WeakSet", "Object", "Error", "RegExp", "Date", "Math",
    "JSON", "Buffer", "URL", "URLSearchParams", "Tensor", "Module", "nn", "torch", "np", "pd",
  ]);
  const SYN_CONSTS = new Set([
    "True", "False", "None", "true", "false", "null", "undefined", "NaN", "Infinity", "nil", "Some", "Ok", "Err",
  ]);
  const SYN_SELF = new Set(["self", "cls", "this", "super", "Self"]);

  function normalizeSyntaxLang(rawLang = "") {
    const l = String(rawLang || "").trim().toLowerCase();
    if (l === "py" || l === "python" || l === "python3") return "python";
    if (["js", "javascript", "mjs", "cjs", "jsx", "javascriptreact"].includes(l)) return "javascript";
    if (["ts", "typescript", "tsx", "typescriptreact"].includes(l)) return "typescript";
    if (["sh", "bash", "zsh", "shell", "shellscript", "console"].includes(l)) return "shell";
    if (["json", "jsonc", "jsonl"].includes(l)) return "json";
    if (["yml", "yaml", "toml", "ini", "conf"].includes(l)) return "config";
    if (["html", "htm", "xml", "svg", "vue", "svelte"].includes(l)) return "html";
    if (["css", "scss", "less"].includes(l)) return "css";
    if (["diff", "patch"].includes(l)) return "diff";
    if (["rs", "rust", "go", "golang", "c", "cpp", "cc", "h", "hpp", "java", "kotlin", "swift", "sql"].includes(l)) return l;
    return l || "generic";
  }

  function tokenizeCodeBlockByLines(codeText, rawLang = "") {
    const lang = normalizeSyntaxLang(rawLang);
    const full = String(codeText || "");
    const cacheKey = `${lang}::${full.length}::${full.slice(0, 96)}::${full.slice(-96)}`;
    const cached = syntaxHighlightLru.get(cacheKey);
    if (cached) return cached;

    const lines = full.split(/\r?\n/);
    const out = new Array(lines.length);
    const isPy = lang === "python";
    const isShellOrCfg = lang === "shell" || lang === "config";
    const isDiff = lang === "diff";
    const isHtml = lang === "html";

    let multiState = ""; // "py3d" | "py3s" | "blockCmt" | "tmpl"

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const tokens = [];
      const pushTok = (cls, val) => {
        if (!val) return;
        const prev = tokens[tokens.length - 1];
        if (prev && prev.c === cls) prev.v += val;
        else tokens.push({ c: cls, v: val });
      };

      if (!line) {
        out[li] = [{ c: "", v: " " }];
        continue;
      }

      if (isDiff) {
        if (line.startsWith("+") && !line.startsWith("+++")) {
          out[li] = [{ c: "mhh-syn-str", v: line }];
          continue;
        }
        if (line.startsWith("-") && !line.startsWith("---")) {
          out[li] = [{ c: "mhh-syn-kw", v: line }];
          continue;
        }
        if (line.startsWith("@@")) {
          out[li] = [{ c: "mhh-syn-ctl", v: line }];
          continue;
        }
      }

      let i = 0;
      const n = line.length;
      while (i < n) {
        if (multiState === "py3d" || multiState === "py3s") {
          const delim = multiState === "py3d" ? '"""' : "'''";
          const endIdx = line.indexOf(delim, i);
          if (endIdx === -1) {
            pushTok("mhh-syn-doc", line.slice(i));
            i = n;
          } else {
            pushTok("mhh-syn-doc", line.slice(i, endIdx + 3));
            i = endIdx + 3;
            multiState = "";
          }
          continue;
        }
        if (multiState === "blockCmt") {
          const endIdx = line.indexOf("*/", i);
          if (endIdx === -1) {
            pushTok("mhh-syn-cmt", line.slice(i));
            i = n;
          } else {
            pushTok("mhh-syn-cmt", line.slice(i, endIdx + 2));
            i = endIdx + 2;
            multiState = "";
          }
          continue;
        }
        if (multiState === "tmpl") {
          let j = i;
          let closed = false;
          while (j < n) {
            if (line[j] === "\\") {
              j += 2;
              continue;
            }
            if (line[j] === "`") {
              j++;
              closed = true;
              break;
            }
            j++;
          }
          pushTok("mhh-syn-str", line.slice(i, j));
          i = j;
          if (closed) multiState = "";
          continue;
        }

        const ch = line[i];

        // Whitespace
        if (ch === " " || ch === "\t") {
          let j = i + 1;
          while (j < n && (line[j] === " " || line[j] === "\t")) j++;
          pushTok("", line.slice(i, j));
          i = j;
          continue;
        }

        // Python / Ruby / Shell / YAML / TOML `#` line comments
        if (ch === "#" && (isPy || isShellOrCfg || lang === "generic")) {
          pushTok("mhh-syn-cmt", line.slice(i));
          break;
        }
        // SQL `--` comment
        if (ch === "-" && line[i + 1] === "-" && lang === "sql") {
          pushTok("mhh-syn-cmt", line.slice(i));
          break;
        }
        // `//` line comment & `/*` block comment
        if (ch === "/" && line[i + 1] === "/" && !isPy && !isHtml) {
          pushTok("mhh-syn-cmt", line.slice(i));
          break;
        }
        if (ch === "/" && line[i + 1] === "*" && !isPy) {
          const endIdx = line.indexOf("*/", i + 2);
          if (endIdx === -1) {
            pushTok("mhh-syn-cmt", line.slice(i));
            multiState = "blockCmt";
            break;
          } else {
            pushTok("mhh-syn-cmt", line.slice(i, endIdx + 2));
            i = endIdx + 2;
            continue;
          }
        }
        // HTML comment
        if (isHtml && line.startsWith("<!--", i)) {
          const endIdx = line.indexOf("-->", i + 4);
          if (endIdx === -1) {
            pushTok("mhh-syn-cmt", line.slice(i));
            break;
          }
          pushTok("mhh-syn-cmt", line.slice(i, endIdx + 3));
          i = endIdx + 3;
          continue;
        }

        // Python triple-quoted docstrings (including f""" / r""")
        if (
          isPy &&
          (line.startsWith('"""', i) ||
            line.startsWith("'''", i) ||
            ((ch === "f" || ch === "r" || ch === "b" || ch === "u") &&
              (line.startsWith('"""', i + 1) || line.startsWith("'''", i + 1))))
        ) {
          const pfxLen = ch === '"' || ch === "'" ? 0 : 1;
          const delim = line.slice(i + pfxLen, i + pfxLen + 3);
          const endIdx = line.indexOf(delim, i + pfxLen + 3);
          if (endIdx === -1) {
            pushTok("mhh-syn-doc", line.slice(i));
            multiState = delim === '"""' ? "py3d" : "py3s";
            break;
          } else {
            pushTok("mhh-syn-doc", line.slice(i, endIdx + 3));
            i = endIdx + 3;
            continue;
          }
        }

        // Single/double/backtick strings
        if (
          ch === '"' ||
          ch === "'" ||
          ch === "`" ||
          (isPy && (ch === "f" || ch === "r" || ch === "b") && (line[i + 1] === '"' || line[i + 1] === "'"))
        ) {
          const pfxLen = ch === '"' || ch === "'" || ch === "`" ? 0 : 1;
          const quote = line[i + pfxLen];
          let j = i + pfxLen + 1;
          let closed = false;
          while (j < n) {
            if (line[j] === "\\") {
              j += 2;
              continue;
            }
            if (line[j] === quote) {
              j++;
              closed = true;
              break;
            }
            j++;
          }
          const rawStr = line.slice(i, j);
          if (quote === "`" && !closed && !isPy) {
            multiState = "tmpl";
          }
          // JSON key check
          let k = j;
          while (k < n && (line[k] === " " || line[k] === "\t")) k++;
          const isJsonKey = lang === "json" && line[k] === ":";
          pushTok(isJsonKey ? "mhh-syn-prop" : "mhh-syn-str", rawStr);
          i = j;
          continue;
        }

        // Decorators / attributes (`@decorator`, `#[derive]`)
        if (ch === "@" && /[A-Za-z_]/.test(line[i + 1] || "")) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_.]/.test(line[j])) j++;
          pushTok("mhh-syn-dec", line.slice(i, j));
          i = j;
          continue;
        }

        // HTML/JSX tags `<div` / `</div>`
        if (isHtml && ch === "<" && /[A-Za-z/!]/.test(line[i + 1] || "")) {
          let j = i + 1;
          if (line[j] === "/" || line[j] === "!") j++;
          while (j < n && /[A-Za-z0-9_:-]/.test(line[j])) j++;
          pushTok("mhh-syn-tag", line.slice(i, j));
          i = j;
          continue;
        }

        // Numbers (hex, binary, float, scientific)
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(line[i + 1] || ""))) {
          let j = i;
          if (line[j] === "0" && /[xXbBoO]/.test(line[j + 1] || "")) {
            j += 2;
            while (j < n && /[0-9a-fA-F_]/.test(line[j])) j++;
          } else {
            while (j < n && /[0-9._]/.test(line[j])) j++;
            if (/[eE]/.test(line[j] || "") && /[0-9+-]/.test(line[j + 1] || "")) {
              j += 2;
              while (j < n && /[0-9_]/.test(line[j])) j++;
            }
          }
          while (j < n && /[a-zA-Z]/.test(line[j])) j++;
          pushTok("mhh-syn-num", line.slice(i, j));
          i = j;
          continue;
        }

        // Identifiers & keywords
        if (/[A-Za-z_$]/.test(ch)) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j++;
          const word = line.slice(i, j);
          const prevNonSpace = (() => {
            let p = i - 1;
            while (p >= 0 && (line[p] === " " || line[p] === "\t")) p--;
            return p >= 0 ? line[p] : "";
          })();
          let nextIdx = j;
          while (nextIdx < n && (line[nextIdx] === " " || line[nextIdx] === "\t")) nextIdx++;
          const nextCh = line[nextIdx] || "";

          let cls = "";
          if (SYN_SELF.has(word)) {
            cls = "mhh-syn-self";
          } else if (SYN_CONSTS.has(word)) {
            cls = "mhh-syn-num";
          } else if (prevNonSpace !== "." && SYN_KEYWORDS_DECL.has(word)) {
            cls = "mhh-syn-kw";
          } else if (prevNonSpace !== "." && SYN_KEYWORDS_CTL.has(word)) {
            cls = "mhh-syn-ctl";
          } else if (SYN_TYPES_BUILTINS.has(word) || (/^[A-Z][A-Za-z0-9_]*$/.test(word) && nextCh !== "(")) {
            cls = "mhh-syn-type";
          } else if (nextCh === "(" || /^__[a-z0-9_]+__$/i.test(word)) {
            cls = "mhh-syn-fn";
          } else if (prevNonSpace === ".") {
            cls = "mhh-syn-prop";
          } else if (isShellOrCfg && nextCh === "=") {
            cls = "mhh-syn-prop";
          }
          pushTok(cls, word);
          i = j;
          continue;
        }

        // Operators & punctuation
        if (/[=+\-*/%<>!&|^~?:]/.test(ch)) {
          let j = i + 1;
          while (j < n && /[=+\-*/%<>!&|^~?:]/.test(line[j])) j++;
          pushTok("mhh-syn-op", line.slice(i, j));
          i = j;
          continue;
        }

        pushTok("", ch);
        i++;
      }

      out[li] = tokens.length ? tokens : [{ c: "", v: " " }];
    }

    syntaxHighlightLru.set(cacheKey, out);
    return out;
  }

  function appendTokensIntoElement(parentEl, tokenArr) {
    for (let ti = 0; ti < tokenArr.length; ti++) {
      const tk = tokenArr[ti];
      if (!tk.c) {
        parentEl.appendChild(document.createTextNode(tk.v));
      } else {
        const sp = document.createElement("span");
        sp.className = tk.c;
        sp.textContent = tk.v;
        parentEl.appendChild(sp);
      }
    }
  }

  function appendSyntaxHighlightedLine(parentEl, singleLineText, lang = "generic") {
    const lineTokens = tokenizeCodeBlockByLines(singleLineText, lang)[0] || [{ c: "", v: singleLineText || " " }];
    appendTokensIntoElement(parentEl, lineTokens);
  }

  function renderSyntaxHighlightedBlockInto(preEl, codeText, lang = "generic") {
    preEl.replaceChildren();
    const linesTokens = tokenizeCodeBlockByLines(codeText, lang);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < linesTokens.length; i++) {
      if (i > 0) frag.appendChild(document.createTextNode("\n"));
      appendTokensIntoElement(frag, linesTokens[i]);
    }
    preEl.appendChild(frag);
  }

  // ---- 安全 SVG 消毒器与轻量纯 JS Mermaid 矢量流程图/时序图布局渲染器（"图就是图"） ----
  function sanitizeSvgMarkupToElement(rawSvg) {
    try {
      const doc = new DOMParser().parseFromString(String(rawSvg || "").trim(), "image/svg+xml");
      const svg = doc.documentElement;
      if (!svg || svg.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
      for (const bad of svg.querySelectorAll("script, foreignObject, iframe, object, embed")) {
        bad.remove();
      }
      for (const el of [svg, ...svg.querySelectorAll("*")]) {
        for (const attr of [...el.attributes]) {
          const an = attr.name.toLowerCase();
          const av = String(attr.value || "").trim().toLowerCase();
          if (an.startsWith("on") || av.startsWith("javascript:") || av.startsWith("data:text/html")) {
            el.removeAttribute(attr.name);
          }
        }
      }
      return document.importNode(svg, true);
    } catch {
      return null;
    }
  }

  function renderMermaidSourceToSvgMarkup(rawSource) {
    const src = String(rawSource || "").trim();
    if (!src) return "";
    const lines = src
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("%%"));
    if (!lines.length) return "";

    const header = lines[0];
    const isLight = detectColorScheme() === "light";
    const strokeClr = isLight ? "#4f68a8" : "#8aa8f4";
    const boxFill = isLight ? "#f4f7ff" : "#1b2232";
    const boxBorder = isLight ? "#9bb2e8" : "#4b6296";
    const textClr = isLight ? "#121c2e" : "#eef3fb";
    const mutedClr = isLight ? "#4b5b78" : "#a8b8d2";
    const svgFont =
      typeof resolveCurrentSvgSansFont === "function"
        ? resolveCurrentSvgSansFont()
        : "-apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif";

    // 1) Sequence Diagram (`sequenceDiagram`)
    if (/^sequenceDiagram\b/i.test(header)) {
      const actors = [];
      const actorMap = new Map();
      const messages = [];
      const ensureActor = (id, label) => {
        const cleanId = id.trim();
        if (!actorMap.has(cleanId)) {
          const obj = { id: cleanId, label: (label || cleanId).replace(/^["']|["']$/g, "") };
          actorMap.set(cleanId, obj);
          actors.push(obj);
        } else if (label) {
          actorMap.get(cleanId).label = label.replace(/^["']|["']$/g, "");
        }
      };
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i];
        const pm = /^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(ln);
        if (pm) {
          ensureActor(pm[1], pm[2] || pm[1]);
          continue;
        }
        const mm = /^([A-Za-z0-9_.-]+)\s*(--?>>|--?>|-\)|--\))\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(ln);
        if (mm) {
          ensureActor(mm[1]);
          ensureActor(mm[3]);
          messages.push({ from: mm[1], arrow: mm[2], to: mm[3], text: mm[4].trim() });
        }
      }
      if (actors.length === 0) return "";
      const colW = 168;
      const padX = 36;
      const topY = 24;
      const msgH = 44;
      const w = Math.max(320, padX * 2 + actors.length * colW);
      const h = topY + 56 + messages.length * msgH + 36;
      const xOf = (id) => padX + actors.findIndex((a) => a.id === id) * colW + colW / 2;

      const parts = [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="${svgFont}">`,
        `<defs><marker id="mhhSeqArr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${strokeClr}"/></marker></defs>`,
      ];
      for (const a of actors) {
        const cx = xOf(a.id);
        parts.push(
          `<line x1="${cx}" y1="${topY + 34}" x2="${cx}" y2="${h - 18}" stroke="${boxBorder}" stroke-dasharray="4 4" stroke-width="1.2" opacity="0.65"/>`,
          `<rect x="${cx - 64}" y="${topY}" width="128" height="34" rx="8" fill="${boxFill}" stroke="${boxBorder}" stroke-width="1.35"/>`,
          `<text x="${cx}" y="${topY + 21}" text-anchor="middle" fill="${textClr}" font-size="12" font-weight="600">${escapeXmlText(a.label.slice(0, 18))}</text>`
        );
      }
      messages.forEach((m, idx) => {
        const y = topY + 68 + idx * msgH;
        const x1 = xOf(m.from);
        const x2 = xOf(m.to);
        const dashed = m.arrow.startsWith("--") ? ' stroke-dasharray="5 4"' : "";
        if (x1 === x2) {
          parts.push(
            `<path d="M ${x1} ${y - 8} H ${x1 + 42} V ${y + 10} H ${x1 + 4}" fill="none" stroke="${strokeClr}" stroke-width="1.5"${dashed} marker-end="url(#mhhSeqArr)"/>`,
            `<text x="${x1 + 48}" y="${y + 4}" fill="${mutedClr}" font-size="11.2">${escapeXmlText(m.text)}</text>`
          );
        } else {
          const mid = (x1 + x2) / 2;
          parts.push(
            `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${strokeClr}" stroke-width="1.55"${dashed} marker-end="url(#mhhSeqArr)"/>`,
            `<text x="${mid}" y="${y - 7}" text-anchor="middle" fill="${textClr}" font-size="11.2" font-weight="520">${escapeXmlText(m.text)}</text>`
          );
        }
      });
      parts.push(`</svg>`);
      return parts.join("");
    }

    // 2) Flowchart / Graph / StateDiagram (`flowchart TD|LR`, `graph TD|LR`, `stateDiagram-v2`)
    const dirMatch = /^(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)\b/i.exec(header);
    const isState = /^stateDiagram(?:-v2)?\b/i.test(header);
    if (!dirMatch && !isState && !/^(?:flowchart|graph)\b/i.test(header)) return "";
    const isHorizontal = dirMatch && (dirMatch[1].toUpperCase() === "LR" || dirMatch[1].toUpperCase() === "RL");

    const nodes = new Map();
    const edges = [];
    const parseNodeSpec = (rawToken) => {
      const t = rawToken.trim();
      const m = /^([A-Za-z0-9_.-]+)(?:\(\[([\s\S]+?)\]\)|\[\[([\s\S]+?)\]\]|\(\(([\s\S]+?)\)\)|\[([\s\S]+?)\]|\(([\s\S]+?)\)|\{([\s\S]+?)\})?$/.exec(t);
      if (!m) return null;
      const id = m[1];
      const lbl = (m[2] || m[3] || m[4] || m[5] || m[6] || m[7] || "").replace(/^["']|["']$/g, "").trim();
      const shape = m[7] ? "diamond" : m[4] ? "circle" : m[2] || m[6] ? "round" : "rect";
      if (!nodes.has(id)) {
        nodes.set(id, { id, label: lbl || id, shape });
      } else if (lbl) {
        const cur = nodes.get(id);
        cur.label = lbl;
        cur.shape = shape;
      }
      return id;
    };

    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i].replace(/;$/, "").trim();
      if (/^(?:subgraph|end|direction|style|classDef|class|click|linkStyle)\b/i.test(ln)) continue;
      const edgeRe = /^(.+?)\s*(?:--\s*([^->|]+?)\s*-->|==\s*([^=>|]+?)\s*==>|-.\s*([^.>|]+?)\s*.->|(-->|==>|-.->|---))\s*(?:\|([^|]+)\|\s*)?(.+)$/;
      const em = edgeRe.exec(ln);
      if (em) {
        const fromId = parseNodeSpec(em[1]);
        const toId = parseNodeSpec(em[7]);
        const finalLbl = (em[6] || em[2] || em[3] || em[4] || "").trim();
        const dashed = ln.includes("-.->") || ln.includes("-.");
        if (fromId && toId) {
          edges.push({ from: fromId, to: toId, label: finalLbl, dashed });
          continue;
        }
      }
      if (isState && ln.includes("-->")) {
        const [lhs, rhs] = ln.split("-->");
        const [toPart, lblPart] = (rhs || "").split(":");
        const fId = lhs.trim() === "[*]" ? "__start__" : parseNodeSpec(lhs);
        const tId = (toPart || "").trim() === "[*]" ? "__end__" : parseNodeSpec(toPart || "");
        if (fId === "__start__" && !nodes.has("__start__")) nodes.set("__start__", { id: "__start__", label: "●", shape: "circle" });
        if (tId === "__end__" && !nodes.has("__end__")) nodes.set("__end__", { id: "__end__", label: "◉", shape: "circle" });
        if (fId && tId) edges.push({ from: fId, to: tId, label: (lblPart || "").trim(), dashed: false });
        continue;
      }
      parseNodeSpec(ln);
    }

    if (nodes.size === 0) return "";

    // Rank assignment via BFS topological layering
    const inDeg = new Map();
    const adj = new Map();
    for (const id of nodes.keys()) {
      inDeg.set(id, 0);
      adj.set(id, []);
    }
    for (const e of edges) {
      if (e.from !== e.to) {
        adj.get(e.from)?.push(e.to);
        inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
      }
    }
    const rank = new Map();
    const queue = [];
    for (const [id, deg] of inDeg.entries()) {
      if (deg === 0) {
        rank.set(id, 0);
        queue.push(id);
      }
    }
    if (queue.length === 0) {
      const firstId = nodes.keys().next().value;
      rank.set(firstId, 0);
      queue.push(firstId);
    }
    while (queue.length > 0) {
      const u = queue.shift();
      const ru = rank.get(u) || 0;
      for (const v of adj.get(u) || []) {
        if (!rank.has(v)) {
          rank.set(v, Math.min(18, ru + 1));
          queue.push(v);
        }
      }
    }
    for (const id of nodes.keys()) {
      if (!rank.has(id)) rank.set(id, 0);
    }

    const layers = new Map();
    for (const [id, r] of rank.entries()) {
      if (!layers.has(r)) layers.set(r, []);
      layers.get(r).push(nodes.get(id));
    }
    const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
    const maxPerLayer = Math.max(1, ...[...layers.values()].map((arr) => arr.length));

    const nodeW = 154;
    const nodeH = 42;
    const gapMain = isHorizontal ? 76 : 58;
    const gapCross = isHorizontal ? 26 : 30;
    const pad = 28;

    const totalMain = sortedRanks.length * (isHorizontal ? nodeW : nodeH) + Math.max(0, sortedRanks.length - 1) * gapMain;
    const totalCross = maxPerLayer * (isHorizontal ? nodeH : nodeW) + Math.max(0, maxPerLayer - 1) * gapCross;
    const svgW = (isHorizontal ? totalMain : totalCross) + pad * 2;
    const svgH = (isHorizontal ? totalCross : totalMain) + pad * 2;

    const coords = new Map();
    sortedRanks.forEach((rk, layerIdx) => {
      const arr = layers.get(rk);
      const layerSpan = arr.length * (isHorizontal ? nodeH : nodeW) + Math.max(0, arr.length - 1) * gapCross;
      const startCross = pad + (totalCross - layerSpan) / 2;
      arr.forEach((nd, idx) => {
        const mainPos = pad + layerIdx * ((isHorizontal ? nodeW : nodeH) + gapMain);
        const crossPos = startCross + idx * ((isHorizontal ? nodeH : nodeW) + gapCross);
        const x = isHorizontal ? mainPos : crossPos;
        const y = isHorizontal ? crossPos : mainPos;
        coords.set(nd.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
      });
    });

    const svgParts = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" font-family="${svgFont}">`,
      `<defs><marker id="mhhFlowArr" viewBox="0 0 10 10" refX="8.8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${strokeClr}"/></marker></defs>`,
    ];

    for (const e of edges) {
      const a = coords.get(e.from);
      const b = coords.get(e.to);
      if (!a || !b) continue;
      const x1 = isHorizontal ? (b.cx >= a.cx ? a.x + nodeW : a.x) : a.cx;
      const y1 = isHorizontal ? a.cy : (b.cy >= a.cy ? a.y + nodeH : a.y);
      const x2 = isHorizontal ? (b.cx >= a.cx ? b.x : b.x + nodeW) : b.cx;
      const y2 = isHorizontal ? b.cy : (b.cy >= a.cy ? b.y : b.y + nodeH);
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const dPath = isHorizontal
        ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
      const dashAttr = e.dashed ? ' stroke-dasharray="5 4"' : "";
      svgParts.push(
        `<path d="${dPath}" fill="none" stroke="${strokeClr}" stroke-width="1.65"${dashAttr} marker-end="url(#mhhFlowArr)"/>`
      );
      if (e.label) {
        const lw = Math.min(130, Math.max(36, e.label.length * 7.4 + 12));
        svgParts.push(
          `<rect x="${mx - lw / 2}" y="${my - 10}" width="${lw}" height="19" rx="5" fill="${boxFill}" stroke="${boxBorder}" stroke-width="0.9"/>`,
          `<text x="${mx}" y="${my + 3.5}" text-anchor="middle" fill="${mutedClr}" font-size="10.4" font-weight="550">${escapeXmlText(e.label.slice(0, 22))}</text>`
        );
      }
    }

    for (const nd of nodes.values()) {
      const c = coords.get(nd.id);
      if (!c) continue;
      const rx = nd.shape === "round" ? 18 : nd.shape === "circle" ? 21 : 9;
      if (nd.shape === "diamond") {
        svgParts.push(
          `<polygon points="${c.cx},${c.y - 4} ${c.x + nodeW + 4},${c.cy} ${c.cx},${c.y + nodeH + 4} ${c.x - 4},${c.cy}" fill="${boxFill}" stroke="${boxBorder}" stroke-width="1.4"/>`
        );
      } else {
        svgParts.push(
          `<rect x="${c.x}" y="${c.y}" width="${nodeW}" height="${nodeH}" rx="${rx}" fill="${boxFill}" stroke="${boxBorder}" stroke-width="1.4"/>`
        );
      }
      const cleanLbl = nd.label.replace(/<br\s*\/?>/gi, " · ").slice(0, 24);
      svgParts.push(
        `<text x="${c.cx}" y="${c.cy + 4.2}" text-anchor="middle" fill="${textClr}" font-size="11.8" font-weight="590">${escapeXmlText(cleanLbl)}</text>`
      );
    }

    svgParts.push(`</svg>`);
    return svgParts.join("");
  }

  function resolveMarkdownImageUrl(rawSrc, projectPath = "") {
    const clean = String(rawSrc || "").trim().replace(/^<|>$/g, "");
    if (!clean) return { displayUrl: "", localPath: "" };
    if (/^(?:data:image\/|blob:|https?:\/\/)/i.test(clean)) {
      return { displayUrl: clean, localPath: "" };
    }
    let absPath = "";
    if (/^file:\/\//i.test(clean)) {
      absPath = decodeFileUriToPath(clean);
    } else if (clean.startsWith("/")) {
      absPath = clean;
    } else if (projectPath && !clean.includes("://")) {
      absPath = `${normalizePosix(projectPath)}/${clean.replace(/^\.\//, "")}`;
    }
    if (absPath) {
      return {
        displayUrl: `${ORIGIN}/local-file?kind=image&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(absPath)}`,
        localPath: absPath,
      };
    }
    return { displayUrl: clean, localPath: "" };
  }

  function buildMarkdownFigureNode(altText, rawSrc, ctx) {
    const { displayUrl, localPath } = resolveMarkdownImageUrl(rawSrc, ctx?.projectPath || "");
    if (!displayUrl) return document.createTextNode(`![${altText || ""}](${rawSrc || ""})`);
    const fig = document.createElement("figure");
    fig.className = "mhh-md-figure";

    const img = document.createElement("img");
    img.alt = altText || "Figure";
    img.decoding = "async";
    if (localPath) {
      bindResilientLocalImage(img, localPath, "");
    } else {
      img.src = displayUrl;
    }
    const previewItem = localPath
      ? { path: localPath, name: altText || localPath.split("/").pop() || "Image", isFile: true, isDirectory: false }
      : { imageUrl: displayUrl, name: altText || "Figure" };
    img.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void previewAttachedItemInPlace(previewItem, ctx?.projectPath || "");
    });
    fig.appendChild(img);

    const bar = document.createElement("div");
    bar.className = "mhh-md-figure-bar";
    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "mhh-md-fig-btn";
    zoomBtn.textContent = L("\u9884\u89c8", "Preview");
    zoomBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void previewAttachedItemInPlace(previewItem, ctx?.projectPath || "");
    });
    bar.appendChild(zoomBtn);

    if (localPath) {
      const cpBtn = document.createElement("button");
      cpBtn.type = "button";
      cpBtn.className = "mhh-md-fig-btn";
      cpBtn.textContent = L("\u590d\u5236", "Copy");
      cpBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void copyAttachmentItemToClipboard(previewItem);
      });
      bar.appendChild(cpBtn);
    }
    fig.appendChild(bar);

    const cleanCap = String(altText || "").trim();
    if (cleanCap && cleanCap.toLowerCase() !== "image" && cleanCap.toLowerCase() !== "screenshot") {
      const cap = document.createElement("figcaption");
      cap.className = "mhh-md-figcaption";
      cap.textContent = cleanCap;
      fig.appendChild(cap);
    }
    return fig;
  }

  // O(N) 扫描提取行内 LaTeX 公式（支持 `$$...$$`、`\[...\]`、`\(...\)` 与智能避开 `$100` 货币金额的 `$...$`）
  function splitTextWithInlineMath(rawText) {
    const s = String(rawText || "");
    if (!s || (!s.includes("$") && !s.includes("\\(") && !s.includes("\\["))) {
      return [{ kind: "text", value: s }];
    }
    const segs = [];
    let buf = "";
    let i = 0;
    const n = s.length;
    const flushText = () => {
      if (buf) {
        segs.push({ kind: "text", value: buf });
        buf = "";
      }
    };

    let noInlineDollarUntil = 0;
    while (i < n) {
      // Escaped `\$` -> literal `$`
      if (s[i] === "\\" && s[i + 1] === "$") {
        buf += "$";
        i += 2;
        continue;
      }
      // Inline code span `` `...` `` must never be parsed as math
      if (s[i] === "`") {
        const endTick = s.indexOf("`", i + 1);
        if (endTick > i) {
          buf += s.slice(i, endTick + 1);
          i = endTick + 1;
          continue;
        }
      }
      // `\[ ... \]` display math inside line
      if (s[i] === "\\" && s[i + 1] === "[") {
        const closeIdx = s.indexOf("\\]", i + 2);
        if (closeIdx > i + 2) {
          flushText();
          segs.push({ kind: "math", display: true, value: s.slice(i + 2, closeIdx) });
          i = closeIdx + 2;
          continue;
        }
      }
      // `\( ... \)` inline math
      if (s[i] === "\\" && s[i + 1] === "(") {
        const closeIdx = s.indexOf("\\)", i + 2);
        if (closeIdx > i + 2) {
          flushText();
          segs.push({ kind: "math", display: false, value: s.slice(i + 2, closeIdx) });
          i = closeIdx + 2;
          continue;
        }
      }
      // `$$ ... $$` display math
      if (s[i] === "$" && s[i + 1] === "$") {
        const closeIdx = s.indexOf("$$", i + 2);
        if (closeIdx > i + 2) {
          flushText();
          segs.push({ kind: "math", display: true, value: s.slice(i + 2, closeIdx) });
          i = closeIdx + 2;
          continue;
        }
      }
      // `$ ... $` inline math (strictly single-pass O(N): each char visited at most twice, zero string slicing unless digit)
      if (s[i] === "$" && s[i + 1] !== "$" && i >= noInlineDollarUntil) {
        const afterOpen = s[i + 1] || "";
        if (afterOpen >= "0" && afterOpen <= "9") {
          const currencyMatch =
            /^\$[0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?(?:[kKmMbB]\b)?(?=\s+(?![+\-*/=<>^_\\$])|[\uff0c\u3002\u3001\uff1b\uff1a\uff01\uff1f,.;:!?)}\]\u4e00-\u9fa5]|$)/.exec(
              s.slice(i, Math.min(n, i + 40))
            );
          if (currencyMatch) {
            buf += currencyMatch[0];
            i += currencyMatch[0].length;
            continue;
          }
        }
        if (afterOpen && !/\s/.test(afterOpen)) {
          let j = i + 1;
          const jLimit = Math.min(n, i + 1024);
          let foundClose = -1;
          let abortedAtNextOpenDollar = -1;
          let sawAnyDollar = false;
          while (j < jLimit && s[j] !== "\n") {
            if (s[j] === "\\") {
              j += 2;
              continue;
            }
            if (s[j] === "$") {
              sawAnyDollar = true;
              if (s[j + 1] === "$") {
                abortedAtNextOpenDollar = j;
                break;
              }
              const beforeClose = s[j - 1] || "";
              const afterClose = s[j + 1] || "";
              if (!/\s/.test(beforeClose) && !/[0-9$]/.test(afterClose)) {
                foundClose = j;
              } else {
                abortedAtNextOpenDollar = j;
              }
              break;
            }
            j++;
          }
          if (!sawAnyDollar && (j >= n || s[j] === "\n")) {
            noInlineDollarUntil = j;
          }
          if (foundClose > i + 1) {
            const innerMath = s.slice(i + 1, foundClose);
            const isLikelyCurrencyRange = /^[0-9]+(?:,[0-9]{3})+(?:\.[0-9]+)?$/.test(innerMath);
            if (!isLikelyCurrencyRange) {
              flushText();
              segs.push({ kind: "math", display: false, value: innerMath });
              i = foundClose + 1;
              continue;
            }
          } else if (abortedAtNextOpenDollar > i) {
            buf += s.slice(i, abortedAtNextOpenDollar);
            i = abortedAtNextOpenDollar;
            continue;
          }
        }
      }
      buf += s[i];
      i++;
    }
    flushText();
    return segs;
  }

  function appendPlainTextOrInlineMath(container, rawSlice) {
    for (const seg of splitTextWithInlineMath(rawSlice)) {
      if (seg.kind === "math") {
        container.appendChild(createLatexMathDomNode(seg.value, seg.display));
      } else if (seg.value) {
        container.appendChild(document.createTextNode(seg.value));
      }
    }
  }

  function openSafeExternalUrl(url) {
    const clean = String(url || "").trim();
    if (!/^https?:\/\//i.test(clean)) return;
    try {
      if (typeof window.api?.shell?.openExternal === "function") {
        void window.api.shell.openExternal(clean);
        return;
      }
    } catch {}
    window.open(clean, "_blank", "noopener,noreferrer");
  }

  // 安全渲染行内 Markdown（支持行内/块级 LaTeX 公式、图片 `![alt](url)`、琥珀色代码高亮胶囊、文件类型矢量徽标链接、外链、加粗、斜体与删除线）
  function appendInlineMarkdown(container, text, ctx, depth = 0) {
    const src = String(text || "");
    if (!src) return;
    if (depth > 4) {
      appendPlainTextOrInlineMath(container, src);
      return;
    }
    const tokenRe =
      /<agent-embed\s+[^>]{0,1024}?\bsrc=["']file:\/\/([^"']+)["'][^>]{0,512}?>\s*(?:<\/agent-embed>)?|`([^`\n]+)`|!\[([^\[\]\n]*)\]\(([^)\s]+)\)|\[([^\[\]\n]+)\]\(((?:file|https?):\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<![A-Za-z0-9*])\*([^*\s][^*\n]*?)\*(?![A-Za-z0-9*])|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'`\]])/gi;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(src)) !== null) {
      if (m.index > lastIdx) {
        appendPlainTextOrInlineMath(container, src.slice(lastIdx, m.index));
      }
      if (m[1] !== undefined) {
        let embedPath = m[1];
        try {
          embedPath = decodeURIComponent(m[1]);
        } catch {}
        const baseLbl = embedPath.split("/").pop() || "Interactive Widget";
        const embedBtn = document.createElement("button");
        embedBtn.type = "button";
        embedBtn.className = "mhh-md-file-link";
        embedBtn.dataset.fileHref = embedPath;
        embedBtn.title = `Interactive Generative UI Widget · ${embedPath}`;
        embedBtn.appendChild(buildFileTypeBadgeNode(embedPath));
        const lblSpan = document.createElement("span");
        lblSpan.textContent = `Interactive Widget · ${baseLbl}`;
        embedBtn.appendChild(lblSpan);
        embedBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void openSmartFileOrArtifactInOrca({
            filePath: embedPath,
            label: baseLbl,
            repoRoot: ctx.projectPath,
            workspaceId: ctx.workspaceId,
          });
        });
        container.appendChild(embedBtn);
      } else if (m[2] !== undefined) {
        const codeText = m[2];
        const codeEl = document.createElement("code");
        codeEl.className = "mhh-md-code-inline";
        codeEl.textContent = codeText;
        const matchedFile = ctx.fileLookup?.resolveCodeToken(codeText) || "";
        if (matchedFile) {
          codeEl.classList.add("is-file-ref");
          codeEl.title = `Open ${matchedFile}`;
          codeEl.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void openSmartFileOrArtifactInOrca({
              filePath: matchedFile,
              label: codeText,
              repoRoot: ctx.projectPath,
              workspaceId: ctx.workspaceId,
            });
          });
        }
        container.appendChild(codeEl);
      } else if (m[3] !== undefined && m[4] !== undefined) {
        container.appendChild(buildMarkdownFigureNode(m[3], m[4], ctx));
      } else if (m[5] !== undefined && m[6] !== undefined) {
        if (/^file:\/\//i.test(m[6])) {
          const rawTarget = m[6].replace(/^file:\/\//i, "");
          const hashIdx = rawTarget.indexOf("#");
          const encodedPath = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
          const hashFrag = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1) : "";
          let decodedPath = encodedPath;
          try {
            decodedPath = decodeURIComponent(encodedPath);
          } catch {}
          const lineMatch = /^L(\d+)(?:-L?(\d+))?/i.exec(hashFrag);
          const lineHint = lineMatch ? Number.parseInt(lineMatch[1], 10) : 0;
          const lineEndHint = lineMatch?.[2] ? Number.parseInt(lineMatch[2], 10) : lineHint;

          const linkLabel = m[5];
          const linkBtn = document.createElement("button");
          linkBtn.type = "button";
          linkBtn.className = "mhh-md-file-link";
          linkBtn.dataset.fileHref = decodedPath;
          linkBtn.title = lineHint > 0 ? `${decodedPath} (L${lineHint}${lineEndHint > lineHint ? `-${lineEndHint}` : ""})` : decodedPath;
          linkBtn.appendChild(buildFileTypeBadgeNode(decodedPath));
          const lblSpan = document.createElement("span");
          lblSpan.textContent = linkLabel;
          linkBtn.appendChild(lblSpan);
          linkBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const tMeta = inferClientFileTypeMeta(decodedPath);
            if (tMeta.isImage) {
              void previewAttachedItemInPlace(
                { path: decodedPath, name: linkLabel, isFile: true, isDirectory: false },
                ctx.projectPath || ""
              );
              return;
            }
            void openSmartFileOrArtifactInOrca({
              filePath: decodedPath,
              lineHint,
              lineEndHint,
              label: linkLabel,
              repoRoot: ctx.projectPath,
              workspaceId: ctx.workspaceId,
            });
          });
          container.appendChild(linkBtn);
        } else {
          const a = document.createElement("a");
          a.className = "mhh-md-ext-link";
          a.href = m[6];
          a.rel = "noopener noreferrer";
          a.textContent = `${m[5]} ↗`;
          a.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            openSafeExternalUrl(m[6]);
          });
          container.appendChild(a);
        }
      } else if (m[7] !== undefined) {
        const strong = document.createElement("strong");
        appendInlineMarkdown(strong, m[7], ctx, depth + 1);
        container.appendChild(strong);
      } else if (m[8] !== undefined) {
        const del = document.createElement("del");
        appendInlineMarkdown(del, m[8], ctx, depth + 1);
        container.appendChild(del);
      } else if (m[9] !== undefined) {
        const em = document.createElement("em");
        appendInlineMarkdown(em, m[9], ctx, depth + 1);
        container.appendChild(em);
      } else if (m[10] !== undefined) {
        const a = document.createElement("a");
        a.className = "mhh-md-ext-link";
        a.href = m[10];
        a.rel = "noopener noreferrer";
        a.textContent = `${m[10]} ↗`;
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openSafeExternalUrl(m[10]);
        });
        container.appendChild(a);
      }
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < src.length) {
      appendPlainTextOrInlineMath(container, src.slice(lastIdx));
    }
  }

  function renderMarkdownBlocksInto(rootEl, textBlock, ctx) {
    const lines = String(textBlock || "").split(/\r?\n/);
    let i = 0;

    const isTableSep = (ln) => {
      const s = String(ln || "").trim();
      if (!s || !s.includes("|") || !s.includes("---")) return false;
      const inner = s.replace(/^\|/, "").replace(/\|$/, "");
      const cells = inner.split("|");
      if (cells.length === 0) return false;
      for (let ci = 0; ci < cells.length; ci += 1) {
        const cell = cells[ci].trim();
        if (!cell) return false;
        const stripped = cell.replace(/^:/, "").replace(/:$/, "");
        if (stripped.length < 3) return false;
        for (let ch = 0; ch < stripped.length; ch += 1) {
          if (stripped.charCodeAt(ch) !== 45) return false;
        }
      }
      return true;
    };
    const splitTableCells = (ln) =>
      String(ln || "")
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());

    while (i < lines.length) {
      const loopStartIdx = i;
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }

      // Multi-line or single-line Display Math `$$ ... $$` or `\[ ... \]`
      if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
        const isDollar = trimmed.startsWith("$$");
        const closeToken = isDollar ? "$$" : "\\]";
        if (trimmed.length > 4 && trimmed.endsWith(closeToken)) {
          const singleTex = trimmed.slice(2, -2).trim();
          if (singleTex && (!isDollar || !singleTex.includes("$$"))) {
            rootEl.appendChild(createLatexMathDomNode(singleTex, true));
            i += 1;
            continue;
          }
        }
        const mathLines = [];
        const firstRest = trimmed.slice(2).trim();
        if (firstRest) mathLines.push(firstRest);
        let j = i + 1;
        let closed = false;
        while (j < lines.length) {
          const lt = lines[j].trim();
          const closePos = lt.indexOf(closeToken);
          if (closePos >= 0) {
            const before = lt.slice(0, closePos).trim();
            if (before) mathLines.push(before);
            closed = true;
            j += 1;
            break;
          }
          mathLines.push(lines[j]);
          j += 1;
        }
        if (closed || mathLines.length > 0) {
          rootEl.appendChild(createLatexMathDomNode(mathLines.join("\n"), true));
          i = j;
          continue;
        }
      }

      // Standalone Figure line `![alt](url)`
      const figMatch = /^!\[([^\[\]]*)\]\(([^)\s]+)\)$/.exec(trimmed);
      if (figMatch) {
        rootEl.appendChild(buildMarkdownFigureNode(figMatch[1], figMatch[2], ctx));
        i += 1;
        continue;
      }

      if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
        const hr = document.createElement("hr");
        hr.className = "mhh-md-hr";
        rootEl.appendChild(hr);
        i += 1;
        continue;
      }

      const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        const level = Math.min(4, hMatch[1].length);
        const hEl = document.createElement(`h${level}`);
        hEl.className = `mhh-md-h${level}`;
        appendInlineMarkdown(hEl, hMatch[2], ctx);
        rootEl.appendChild(hEl);
        i += 1;
        continue;
      }

      if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const wrap = document.createElement("div");
        wrap.className = "mhh-md-table-wrap";
        const tbl = document.createElement("table");
        tbl.className = "mhh-md-table";
        const thead = document.createElement("thead");
        const headTr = document.createElement("tr");
        for (const hCell of splitTableCells(line)) {
          const th = document.createElement("th");
          appendInlineMarkdown(th, hCell, ctx);
          headTr.appendChild(th);
        }
        thead.appendChild(headTr);
        tbl.appendChild(thead);

        const tbody = document.createElement("tbody");
        i += 2;
        while (i < lines.length && lines[i].trim().includes("|")) {
          const tr = document.createElement("tr");
          for (const cellText of splitTableCells(lines[i])) {
            const td = document.createElement("td");
            appendInlineMarkdown(td, cellText, ctx);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        tbl.appendChild(tbody);
        wrap.appendChild(tbl);
        rootEl.appendChild(wrap);
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec((quoteLines[0] || "").trim());
        if (alertMatch) {
          const kind = alertMatch[1].toLowerCase();
          const callout = document.createElement("div");
          callout.className = `mhh-md-callout kind-${kind}`;
          const titleDiv = document.createElement("div");
          titleDiv.className = "mhh-md-callout-title";
          const iconMap = { note: "\u2139", tip: "\u2726", important: "\u25c6", warning: "\u26a0", caution: "\u26d4" };
          titleDiv.textContent = `${iconMap[kind] || "\u2139"} ${alertMatch[1].toUpperCase()}${alertMatch[2] ? ` · ${alertMatch[2]}` : ""}`;
          callout.appendChild(titleDiv);
          const restQuote = quoteLines.slice(1).join("\n").trim();
          if (restQuote) {
            const bodyDiv = document.createElement("div");
            renderMarkdownBlocksInto(bodyDiv, restQuote, ctx);
            callout.appendChild(bodyDiv);
          }
          rootEl.appendChild(callout);
          continue;
        }
        const bq = document.createElement("blockquote");
        bq.className = "mhh-md-quote";
        quoteLines.forEach((ql, idx) => {
          if (idx > 0) bq.appendChild(document.createElement("br"));
          appendInlineMarkdown(bq, ql, ctx);
        });
        rootEl.appendChild(bq);
        continue;
      }

      const listMatch = /^(\s*)([-*•]|\d+\.)\s+(.+)$/.exec(line);
      if (listMatch) {
        const isOrdered = /^\d+\./.test(listMatch[2]);
        const listEl = document.createElement(isOrdered ? "ol" : "ul");
        listEl.className = "mhh-md-list";
        while (i < lines.length) {
          const lm = /^(\s*)([-*•]|\d+\.)\s+(.+)$/.exec(lines[i]);
          if (!lm) break;
          const li = document.createElement("li");
          const indentSpaces = (lm[1] || "").replace(/\t/g, "  ").length;
          if (indentSpaces >= 2) {
            li.style.marginLeft = `${Math.min(48, Math.floor(indentSpaces / 2) * 14)}px`;
          }
          let itemBody = lm[3];
          const taskMatch = /^\[([ xX])\]\s+(.+)$/.exec(itemBody);
          if (taskMatch) {
            li.style.listStyle = "none";
            const chk = document.createElement("span");
            const checked = taskMatch[1].toLowerCase() === "x";
            chk.className = `mhh-md-task-chk${checked ? " is-checked" : ""}`;
            chk.textContent = checked ? "\u2713" : "";
            li.appendChild(chk);
            itemBody = taskMatch[2];
          }
          appendInlineMarkdown(li, itemBody, ctx);
          listEl.appendChild(li);
          i += 1;
        }
        rootEl.appendChild(listEl);
        continue;
      }

      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        const curTrim = cur.trim();
        if (
          !curTrim ||
          curTrim.startsWith("$$") ||
          curTrim.startsWith("\\[") ||
          /^!\[([^\[\]]*)\]\(([^)\s]+)\)$/.test(curTrim) ||
          /^(?:---+|___+|\*\*\*+)$/.test(curTrim) ||
          /^(#{1,6})\s+/.test(curTrim) ||
          /^\s*>\s?/.test(cur) ||
          /^(\s*)([-*•]|\d+\.)\s+/.test(cur) ||
          (curTrim.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
        ) {
          break;
        }
        paraLines.push(cur);
        i += 1;
      }
      if (paraLines.length > 0) {
        const p = document.createElement("p");
        p.className = "mhh-md-p";
        paraLines.forEach((pl, idx) => {
          if (idx > 0) p.appendChild(document.createElement("br"));
          appendInlineMarkdown(p, pl, ctx);
        });
        rootEl.appendChild(p);
      }
      if (i === loopStartIdx) {
        i += 1;
      }
    }
  }

  // O(N) 围栏块切分器（完美支持流式输出途中尚未闭合的尾部 ``` 代码块，消除流式闪烁）
  function splitMarkdownFencedBlocks(rawBody) {
    const src = String(rawBody || "");
    const segments = [];
    let cursor = 0;
    while (cursor < src.length) {
      const openIdx = src.indexOf("```", cursor);
      if (openIdx === -1) {
        segments.push({ fenced: false, text: src.slice(cursor) });
        break;
      }
      if (openIdx > cursor) {
        segments.push({ fenced: false, text: src.slice(cursor, openIdx) });
      }
      const nlIdx = src.indexOf("\n", openIdx + 3);
      if (nlIdx === -1) {
        segments.push({ fenced: true, lang: src.slice(openIdx + 3).trim().toLowerCase() || "code", inner: "" });
        break;
      }
      const lang = src.slice(openIdx + 3, nlIdx).trim().split(/\s+/)[0]?.toLowerCase() || "code";
      const closeIdx = src.indexOf("```", nlIdx + 1);
      if (closeIdx === -1) {
        segments.push({ fenced: true, lang, inner: src.slice(nlIdx + 1) });
        break;
      }
      segments.push({ fenced: true, lang, inner: src.slice(nlIdx + 1, closeIdx).replace(/\r?\n$/, "") });
      cursor = closeIdx + 3;
    }
    return segments;
  }

  // 将对话正文渲染为出版级富文本 DOM（LaTeX 数学公式、多语言语法高亮代码块、Mermaid/SVG 矢量图、图片灯箱、GFM 表格与可点击文件徽标）
  function buildFormattedTurnFragment(bodyText, projectPath, workspaceId, sessionFiles = []) {
    const frag = document.createDocumentFragment();
    const root = document.createElement("div");
    root.className = "mhh-md-root";
    const ctx = {
      projectPath: projectPath || "",
      workspaceId: workspaceId || "",
      fileLookup: buildSessionFileLookup(projectPath, sessionFiles),
    };
    const segments = splitMarkdownFencedBlocks(bodyText);
    for (const seg of segments) {
      if (!seg.fenced) {
        if (seg.text) renderMarkdownBlocksInto(root, seg.text, ctx);
        continue;
      }
      const lang = seg.lang || "code";
      const inner = seg.inner || "";

      // 1) Fenced Math (` ```math / latex / tex `) -> Display LaTeX Math Block
      if (lang === "math" || lang === "latex" || lang === "tex" || lang === "katex") {
        root.appendChild(createLatexMathDomNode(inner, true));
        continue;
      }

      // 2) Fenced Diagram (` ```mermaid ` / ` ```svg `) -> Interactive Visual Diagram Card
      if (lang === "mermaid" || (lang === "svg" && inner.trim().startsWith("<svg"))) {
        const svgMarkup = lang === "svg" ? inner.trim() : renderMermaidSourceToSvgMarkup(inner);
        const svgEl = svgMarkup ? sanitizeSvgMarkupToElement(svgMarkup) : null;
        if (svgEl) {
          const card = document.createElement("div");
          card.className = "mhh-md-code-wrap";
          const hdr = document.createElement("div");
          hdr.className = "mhh-md-code-hdr";
          const langSpan = document.createElement("span");
          langSpan.textContent = lang === "mermaid" ? "diagram · mermaid" : "diagram · svg";
          const acts = document.createElement("div");
          acts.className = "mhh-md-code-hdr-acts";

          const stage = document.createElement("div");
          stage.className = "mhh-md-diagram-stage";
          stage.appendChild(svgEl);

          const pre = document.createElement("pre");
          pre.className = "mhh-ti-code";
          pre.hidden = true;
          renderSyntaxHighlightedBlockInto(pre, inner, lang === "svg" ? "html" : "config");

          const openDiagPreview = () => {
            void previewAttachedItemInPlace(
              {
                name: lang === "mermaid" ? "Mermaid Diagram" : "SVG Diagram",
                subtitle: "Interactive Vector Diagram",
                svgMarkup,
                rawSource: inner,
              },
              projectPath
            );
          };
          stage.addEventListener("click", openDiagPreview);

          const toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "mhh-md-code-copy";
          toggleBtn.textContent = L("\u6e90\u7801", "Source");
          toggleBtn.addEventListener("click", () => {
            const showSrc = !stage.hidden;
            stage.hidden = showSrc;
            pre.hidden = !showSrc;
            toggleBtn.textContent = showSrc ? L("\u56fe\u8868", "Diagram") : L("\u6e90\u7801", "Source");
          });

          const zoomBtn = document.createElement("button");
          zoomBtn.type = "button";
          zoomBtn.className = "mhh-md-code-copy";
          zoomBtn.textContent = L("\u653e\u5927", "Zoom");
          zoomBtn.addEventListener("click", openDiagPreview);

          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "mhh-md-code-copy";
          copyBtn.textContent = "Copy";
          copyBtn.addEventListener("click", () => {
            navigator.clipboard?.writeText(inner).then(() => {
              copyBtn.textContent = "\u2713 Copied";
              setTimeout(() => {
                copyBtn.textContent = "Copy";
              }, 1400);
            });
          });

          acts.append(toggleBtn, zoomBtn, copyBtn);
          hdr.append(langSpan, acts);
          card.append(hdr, stage, pre);
          root.appendChild(card);
          continue;
        }
      }

      // 3) Standard Syntax-Highlighted Code Block
      const codeWrap = document.createElement("div");
      codeWrap.className = "mhh-md-code-wrap";
      const codeHdr = document.createElement("div");
      codeHdr.className = "mhh-md-code-hdr";
      const langSpan = document.createElement("span");
      const lineCount = inner ? inner.split(/\r?\n/).length : 0;
      langSpan.textContent = lineCount > 1 ? `${lang} · ${lineCount} lines` : lang;
      const hdrActs = document.createElement("div");
      hdrActs.className = "mhh-md-code-hdr-acts";

      const pre = document.createElement("pre");
      pre.className = "mhh-ti-code";
      renderSyntaxHighlightedBlockInto(pre, inner, lang);

      const wrapBtn = document.createElement("button");
      wrapBtn.type = "button";
      wrapBtn.className = "mhh-md-code-copy";
      wrapBtn.textContent = L("\u6362\u884c", "Wrap");
      wrapBtn.addEventListener("click", () => {
        const wrapped = pre.classList.toggle("is-wrapped");
        wrapBtn.textContent = wrapped ? L("\u4e0d\u6362\u884c", "No Wrap") : L("\u6362\u884c", "Wrap");
      });

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "mhh-md-code-copy";
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", () => {
        navigator.clipboard?.writeText(inner).then(() => {
          copyBtn.textContent = "\u2713 Copied";
          setTimeout(() => {
            copyBtn.textContent = "Copy";
          }, 1400);
        });
      });
      hdrActs.append(wrapBtn, copyBtn);
      codeHdr.append(langSpan, hdrActs);
      codeWrap.append(codeHdr, pre);
      root.appendChild(codeWrap);
    }
    frag.appendChild(root);
    return frag;
  }

  function formatAttachmentsPromptSection(attachedItems) {
    if (!Array.isArray(attachedItems) || attachedItems.length === 0) return "";
    const lines = [
      "## Attached Files & Folders",
      ...attachedItems.map((it) => `- @${it.path} (${it.isDirectory ? "Folder" : "File"})`),
    ];
    return lines.join("\n");
  }

  // 构建跨模型/跨环境无缝接续上下文信封（携带用户选定的模型与思考强度档位）
  function buildContinuationContextPrompt(act, targetHarness, followUpText = "", attachedItems = [], modelOpts = {}) {
    const turns = Array.isArray(act?.turns) ? act.turns.slice(-6) : [];
    const chosenModel = modelOpts.modelLabel || resolveCurrentVendorModel(targetHarness).label;
    const chosenEffort = (modelOpts.thinkingEffort || resolveCurrentVendorEffort(targetHarness).id || "high").toUpperCase();
    const chosenFast = modelOpts.fastMode !== undefined ? Boolean(modelOpts.fastMode) : isCurrentVendorFast(targetHarness);
    const lines = [
      `[Execution Target: ${formatHarnessDisplayName(targetHarness)} · Model: ${chosenModel} · Thinking Effort: ${chosenEffort}${
        chosenFast ? " · Mode: FAST" : ""
      }${
        targetHarness !== act.harness ? ` · In-Session Continuation from ${formatHarnessDisplayName(act.harness)}` : ""
      }]`,
      `# [Session Continuation${targetHarness !== act.harness ? " · Cross-Model Handoff" : ""}] ${act.title || act.sessionId}`,
      `- Project: ${act.projectName || "Workspace"}${act.projectPath ? ` (${act.projectPath})` : ""}`,
      `- Source Agent: ${formatHarnessDisplayName(act.harness)} (${act.sessionId})`,
      ...(act.filePath ? [`- Transcript Reference: ${act.filePath}`] : []),
    ];
    const attBlock = formatAttachmentsPromptSection(attachedItems);
    if (attBlock) lines.push("", attBlock);
    if (turns.length > 0) {
      lines.push("", "## Recent Context");
      for (const t of turns) {
        const who = t.role === "user" ? "User" : "Assistant";
        const snippet = String(t.body || "").trim().replace(/\s+/g, " ").slice(0, 340);
        if (snippet) lines.push(`- **${who}**: ${snippet}`);
      }
    }
    lines.push(
      "",
      followUpText
        ? `## Next Instruction\n${followUpText}`
        : "Please review the repository state and continue seamlessly from where this conversation left off."
    );
    return lines.join("\n");
  }

  // 在 Orca 原生结构化聊天标签页中无缝接续或跨模型交接会话（支持指定模型、思考强度与同会话跨厂商接力）
  async function launchLiveContinuationInOrcaChat(
    act,
    followUpText = "",
    overrideHarness = "",
    attachedItems = [],
    explicitDelivery = "",
    modelOpts = {}
  ) {
    const targetHarness = overrideHarness || act.harness || "antigravity";
    const targetName = formatHarnessDisplayName(targetHarness);
    const chosenModelEntry = resolveCurrentVendorModel(targetHarness);
    const chosenEffortEntry = resolveCurrentVendorEffort(targetHarness);
    const effectiveModelId = modelOpts.modelId || chosenModelEntry.id;
    const effectiveModelLabel = modelOpts.modelLabel || chosenModelEntry.label;
    const effectiveEffort = modelOpts.thinkingEffort || chosenEffortEntry.id;
    const effectiveFast =
      modelOpts.fastMode !== undefined ? Boolean(modelOpts.fastMode) : isCurrentVendorFast(targetHarness);
    const attBlock = formatAttachmentsPromptSection(attachedItems);
    const combinedFollowUp = [String(followUpText || "").trim(), attBlock].filter(Boolean).join("\n\n");
    const delivery =
      explicitDelivery === "draft" || explicitDelivery === "send"
        ? explicitDelivery
        : combinedFollowUp
          ? "send"
          : "draft";
    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, act.projectPath, act.workspaceId);
    closeThreadInspector();

    const recordCreatedTab = (beforeIds) => {
      setTimeout(() => {
        const latestSt = bridge.mainStore?.getState?.();
        const afterTabs = latestSt?.unifiedTabsByWorktree?.[wsTarget.id] || [];
        const created = afterTabs.find((t) => !beforeIds.has(t.id) && t.contentType === "agent-session");
        // [ZH] 自动回收 `activateWorktree` 在同一事件帧连带弹出的空白默认终端标签页，确保绝不产生多余终端进程
        // [EN] Prune any unwanted default terminal tab auto-spawned by `activateWorktree` alongside the new chat tab
        const closeFn =
          typeof latestSt?.closeUnifiedTab === "function"
            ? (id) => latestSt.closeUnifiedTab(id)
            : typeof latestSt?.closeTab === "function"
              ? (id) => latestSt.closeTab(id)
              : null;
        if (created && closeFn) {
          for (const extraTerm of afterTabs) {
            if (!beforeIds.has(extraTerm.id) && extraTerm.contentType === "terminal") {
              try {
                closeFn(extraTerm.id);
              } catch {}
            }
          }
        }
        if (created) {
          launchedTabBySessionKey.set(`${act.harness}:${act.sessionId}`, {
            worktreeId: wsTarget.id,
            tabId: created.id,
            groupId: created.groupId,
          });
          latestSt?.activateTab?.(created.id);
          renderUnifiedSidebarTree();
        }
      }, 650);
    };

    // 1) 同模型且支持原生历史气泡直恢（Codex / Claude / CLI）且无额外跨会话追问草稿时：直接打开带完整原生历史气泡的结构化聊天标签页
    if (
      !combinedFollowUp &&
      targetHarness === act.harness &&
      act.canDirectOrcaChatResume &&
      bridge.resumeInChatLaunch &&
      wsTarget.id &&
      act.filePath
    ) {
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
        recordCreatedTab(beforeIds);
        return true;
      } catch {}
    }

    // 2) VS Code Antigravity IDE 历史或跨模型同会话接续：直接拉起 Orca 原生结构化聊天标签页并预填/发送完整 4D 上下文信封与模型思考强度参数
    if (typeof bridge.launchStructuredNativeChat === "function" && wsTarget.id) {
      try {
        const beforeIds = new Set((st?.unifiedTabsByWorktree?.[wsTarget.id] || []).map((t) => t.id));
        st?.closeSettingsPage?.();
        st?.setActiveView?.("terminal");
        if (st.activeWorktreeId !== wsTarget.id) {
          bridge.activateWorktree?.(wsTarget.id);
        }
        let handoffPrompt = "";
        try {
          const briefRes = await invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "buildFourDimBrief",
              session: act,
              targetHarness,
              followUpText: combinedFollowUp,
              modelId: effectiveModelId,
              thinkingEffort: effectiveEffort,
              fastMode: effectiveFast,
            },
            "sidebar"
          );
          const msg = Array.isArray(briefRes?.messages)
            ? briefRes.messages.find((m) => m && m.type === "fourDimBrief")
            : null;
          if (msg?.brief) handoffPrompt = msg.brief;
        } catch {}
        if (!handoffPrompt) {
          handoffPrompt = buildContinuationContextPrompt(act, targetHarness, followUpText, attachedItems, {
            modelLabel: effectiveModelLabel,
            thinkingEffort: effectiveEffort,
            fastMode: effectiveFast,
          });
        }
        const builtLaunch = buildClientOrcaLaunchChoice(
          targetHarness,
          effectiveModelId,
          effectiveEffort,
          effectiveFast
        );
        if (st && typeof st.updateSettings === "function") {
          const prevChoices =
            st.settings?.agentLaunchChoices && typeof st.settings.agentLaunchChoices === "object"
              ? st.settings.agentLaunchChoices
              : {};
          try {
            st.updateSettings({
              agentLaunchChoices: {
                ...prevChoices,
                [targetHarness]: builtLaunch.choice,
              },
            });
          } catch {}
        }
        bridge.launchStructuredNativeChat(wsTarget.id, targetHarness, {
          requestId: crypto.randomUUID(),
          executionHostId: "local",
          prompt: handoffPrompt,
          promptDelivery: delivery,
          launchOptions: builtLaunch.choice,
        });
        recordCreatedTab(beforeIds);
        showTopToast(
          delivery === "send"
            ? L(
                `\u5df2\u8f6c\u4ea4 ${targetName} (${effectiveModelLabel}) \u63a5\u7eed\u6267\u884c…`,
                `Continuing with ${targetName} (${effectiveModelLabel})…`
              )
            : L(
                `\u5df2\u5c06\u4f1a\u8bdd\u4e0a\u4e0b\u6587\u5e26\u5165 ${targetName} (${effectiveModelLabel}) \u8f93\u5165\u6846\u3002`,
                `Staged continuation draft in ${targetName} (${effectiveModelLabel}).`
              )
        );
        return true;
      } catch {}
    }

    // 3) 兜底：在 Orca 中栏面板直接拉起对应 CLI 续聊（携带模型与思考强度）
    await invokeGatewayRpc(
      "hub.sidebarMessage",
      {
        type: "resumeCliInOrcaPane",
        targetHarness,
        sessionId: targetHarness === act.harness ? act.sessionId : "",
        projectPath: act.projectPath || "",
        title: act.title || "",
        modelId: effectiveModelId,
        thinkingEffort: effectiveEffort,
        fastMode: effectiveFast,
      },
      "sidebar"
    );
    return true;
  }

  // [ZH] 复刻截图 3 的动态步骤图标（完成=圆环对勾、进行中=2×2 四点呼吸矩阵动效、待执行=空心圆环）
  // [EN] Animated vector checklist step glyph matching Screenshot 3 (done = circle-check, in_progress = 2x2 4-dot matrix, pending = hollow ring)
  function buildClientChecklistGlyphSvg(status) {
    if (status === "done") {
      return (
        `<svg class="mhh-chk-svg is-done" viewBox="0 0 16 16" aria-hidden="true">` +
        `<circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.58"/>` +
        `<path d="M5.1 8.2l1.95 1.95 3.85-4.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg>`
      );
    }
    if (status === "in_progress") {
      return (
        `<svg class="mhh-chk-svg is-in-progress" viewBox="0 0 16 16" aria-hidden="true">` +
        `<circle class="c-dot d1" cx="5.1" cy="5.1" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d2" cx="10.9" cy="5.1" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d3" cx="10.9" cy="10.9" r="1.65" fill="currentColor"/>` +
        `<circle class="c-dot d4" cx="5.1" cy="10.9" r="1.65" fill="currentColor"/>` +
        `</svg>`
      );
    }
    return (
      `<svg class="mhh-chk-svg is-pending" viewBox="0 0 16 16" aria-hidden="true">` +
      `<circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.48"/>` +
      `</svg>`
    );
  }

  function resolveEffectiveLiveTelemetry(actObj) {
    const base = actObj?.liveTelemetry || null;
    const turns = Array.isArray(actObj?.turns) ? actObj.turns : [];
    const tail = turns.length > 0 ? turns[turns.length - 1] : null;
    const tailThinking = Boolean(tail && tail.role !== "user" && tail.isThinkingOnly);
    if (!base && !tailThinking) return null;
    const checklist =
      Array.isArray(base?.checklist) && base.checklist.length > 0
        ? base.checklist
        : tail && tail.role !== "user" && Array.isArray(tail.checklist)
          ? tail.checklist
          : [];
    return {
      ...(base || {}),
      activityState: base?.activityState || (tailThinking ? "running" : "idle"),
      checklist,
    };
  }

  function populateLiveExecutionHud(hudEl, live) {
    hudEl.replaceChildren();
    const checklist = Array.isArray(live?.checklist) ? live.checklist : [];
    const doneSteps = checklist.filter((c) => c.status === "done" || c.status === "skipped").length;
    const hasInProgressStep = checklist.some((c) => c.status === "in_progress");
    const hasRunningSub =
      Array.isArray(live?.subagents) && live.subagents.some((a) => a.status === "running");
    const allChecklistDone =
      checklist.length > 0 && doneSteps >= checklist.length && !hasInProgressStep && !hasRunningSub;
    const isLive =
      live &&
      !allChecklistDone &&
      (live.activityState === "running" || hasRunningSub);
    if (!isLive) {
      hudEl.hidden = true;
      return;
    }
    hudEl.hidden = false;
    const top = document.createElement("div");
    top.className = "mhh-ti-live-top";

    const pill = document.createElement("span");
    pill.className = "mhh-ti-live-pill";
    const dot = document.createElement("span");
    dot.className = "mhh-breath-dot";
    dot.style.width = "5px";
    dot.style.height = "5px";
    const pillTxt = document.createElement("span");
    const rawFocus = typeof live?.focus === "string" ? live.focus.replace(/[`*_~]+/g, "").replace(/\s+/g, " ").trim() : "";
    pillTxt.textContent =
      checklist.length === 0 && rawFocus && rawFocus.length <= 72
        ? rawFocus
        : L("\u6b63\u5728\u6267\u884c", "Working");
    pill.append(dot, pillTxt);
    top.appendChild(pill);

    const metaBits = [
      checklist.length ? `${doneSteps}/${checklist.length}` : "",
      live.modelLabel || "",
      live.gitBranch ? `\u2387 ${live.gitBranch}` : "",
      live.ctxPct > 0 ? `${live.ctxPct}% ctx` : "",
      live.tokPerSec > 0 ? `${live.tokPerSec} tok/s` : "",
    ].filter(Boolean);
    if (metaBits.length > 0) {
      const meta = document.createElement("span");
      meta.className = "mhh-ti-live-meta";
      meta.textContent = metaBits.join(" \u00b7 ");
      top.appendChild(meta);
    }
    hudEl.appendChild(top);

    if (checklist.length > 0) {
      const stepsBox = document.createElement("div");
      stepsBox.className = "mhh-ti-live-steps";
      for (const item of checklist) {
        const row = document.createElement("div");
        const st =
          item.status === "done"
            ? "is-done"
            : item.status === "in_progress"
              ? "is-running"
              : "is-pending";
        row.className = `mhh-ti-live-step ${st}`.trim();
        const mark = document.createElement("span");
        mark.style.display = "inline-flex";
        mark.style.flexShrink = "0";
        mark.innerHTML = buildClientChecklistGlyphSvg(item.status);
        const lbl = document.createElement("span");
        lbl.style.overflow = "hidden";
        lbl.style.textOverflow = "ellipsis";
        lbl.style.whiteSpace = "nowrap";
        lbl.textContent = item.title || item.label || item.text || "";
        row.append(mark, lbl);
        stepsBox.appendChild(row);
      }
      hudEl.appendChild(stepsBox);
    }
  }

  function computeTurnIdentityKey(t, fallbackIdx = 0) {
    if (!t) return `empty:${fallbackIdx}`;
    const bodyHead = String(t.body || "").trim().slice(0, 96);
    const attHead =
      !bodyHead && Array.isArray(t.attachments) && t.attachments.length > 0
        ? t.attachments.map((a) => a?.path || a?.name || "img").join("|").slice(0, 96)
        : "";
    return `${t.role}::${t.timestamp || ""}::${bodyHead || attHead || (t.isThinkingOnly ? "thinking-frontier" : fallbackIdx)}`;
  }

  function computeTurnRenderSignature(t) {
    if (!t) return "";
    const thoughts = Array.isArray(t.thoughts) ? t.thoughts : [];
    const tools = Array.isArray(t.tools) ? t.tools : [];
    const checklist = Array.isArray(t.checklist) ? t.checklist : [];
    const atts = Array.isArray(t.attachments) ? t.attachments : [];
    const lastThought = thoughts.length ? String(thoughts[thoughts.length - 1] || "") : "";
    const bodyStr = String(t.body || "");
    const toolSig = tools.map((tl) => `${tl?.name || ""}:${tl?.detail || ""}:${tl?.added || 0}:${tl?.deleted || 0}`).join("|");
    const chkSig = checklist.map((c) => `${c?.status || ""}:${c?.title || ""}`).join("|");
    const attSig = atts.map((a) => a?.path || a?.name || "img").join("|");
    return `${t.role}::${t.timestamp || ""}::${t.harness || ""}::${t.modelLabel || ""}::${bodyStr.slice(0, 80)}:${bodyStr.length}::${thoughts.length}:${lastThought.length}:${lastThought.slice(-48)}::${tools.length}:${toolSig}::${chkSig}::${atts.length}:${attSig}::${t.isThinkingOnly ? 1 : 0}::${t.errorText || ""}`;
  }

  const CLIENT_EDIT_TOOL_RE =
    /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|create_file|delete_file|notebook_edit|str_replace_editor|file_change|apply_patch|edit|write)$/i;
  const cotScrollStateByTurnKey = new Map();

  function classifyTurnToolsForDualWorkbench(tools = []) {
    const editedMap = new Map();
    const traceTools = [];
    const radarFiles = Array.isArray(hubFocusedGitRadar?.files) ? hubFocusedGitRadar.files : [];

    for (const tl of Array.isArray(tools) ? tools : []) {
      if (!tl || !tl.name) continue;
      const isEdit = Boolean(tl.isEdit || CLIENT_EDIT_TOOL_RE.test(String(tl.name)));
      if (isEdit && (tl.filePath || tl.detail)) {
        const fp = String(tl.filePath || "").trim().replace(/^["'`]+|["'`]+$/g, "");
        const cleanDet = String(tl.detail || tl.name || "").trim().replace(/^["'`]+|["'`]+$/g, "");
        const key = fp ? normalizePosix(fp).toLowerCase() : `d:${cleanDet.toLowerCase()}`;
        const name = fp ? (fp.split("/").pop() || fp).replace(/^["'`]+|["'`]+$/g, "") : cleanDet;
        const prev = editedMap.get(key) || {
          filePath: fp,
          name,
          added: 0,
          deleted: 0,
          editCount: 0,
          gitStatus: "M",
        };
        prev.editCount += 1;
        prev.added += Number(tl.added) || 0;
        prev.deleted += Number(tl.deleted) || 0;
        if (!prev.filePath && fp) prev.filePath = fp;
        editedMap.set(key, prev);
      } else {
        traceTools.push(tl);
      }
    }

    for (const item of editedMap.values()) {
      if (item.added === 0 && item.deleted === 0 && radarFiles.length > 0) {
        const hit = radarFiles.find(
          (rf) =>
            (item.filePath && rf.path && normalizePosix(rf.path).toLowerCase() === normalizePosix(item.filePath).toLowerCase()) ||
            (rf.name && rf.name.toLowerCase() === item.name.toLowerCase())
        );
        if (hit) {
          item.added = Number(hit.added) || 0;
          item.deleted = Number(hit.deleted) || 0;
          if (hit.code) item.gitStatus = hit.code;
          if (!item.filePath && hit.path) item.filePath = hit.path;
        }
      }
    }

    const editedFiles = Array.from(editedMap.values());
    let totalAdded = 0;
    let totalDeleted = 0;
    for (const f of editedFiles) {
      totalAdded += f.added;
      totalDeleted += f.deleted;
    }
    return { editedFiles, traceTools, totalAdded, totalDeleted };
  }

  function bindCotPaneScrollMemory(paneEl, stateKey) {
    if (!paneEl || !stateKey) return;
    paneEl.addEventListener(
      "scroll",
      () => {
        const dist = paneEl.scrollHeight - paneEl.scrollTop - paneEl.clientHeight;
        if (cotScrollStateByTurnKey.size > 160 && !cotScrollStateByTurnKey.has(stateKey)) {
          const oldest = cotScrollStateByTurnKey.keys().next().value;
          if (oldest) cotScrollStateByTurnKey.delete(oldest);
        }
        cotScrollStateByTurnKey.set(stateKey, {
          scrollTop: paneEl.scrollTop,
          pinnedUp: dist >= 34,
        });
      },
      { passive: true }
    );
  }

  function replaceTurnElementPreservingScroll(streamEl, nextEl, curEl, { autoFollowStreamBottom = false, isLiveFrontier = false } = {}) {
    if (!streamEl) return;
    const prevStreamScrollTop = streamEl.scrollTop;
    const turnKey = nextEl?.dataset?.turnKey || curEl?.dataset?.turnKey || "";

    const capturePane = (root, sel, subKey) => {
      const el = root?.querySelector(sel);
      if (!el) return cotScrollStateByTurnKey.get(`${turnKey}::${subKey}`) || null;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      const mem = cotScrollStateByTurnKey.get(`${turnKey}::${subKey}`);
      return {
        scrollTop: el.scrollTop,
        pinnedUp: el.scrollHeight > el.clientHeight + 4 ? dist >= 34 : Boolean(mem?.pinnedUp),
      };
    };

    const prevLeft = capturePane(curEl, ".mhh-ti-cot-left-scroll, .mhh-ti-cot-body:not(.is-dual-layout)", "left");
    const prevRight = capturePane(curEl, ".mhh-ti-cot-right-scroll", "right");
    const oldTraceDetails = curEl?.querySelector(".mhh-ti-cot-trace-details");
    const prevTraceToggled = oldTraceDetails?.dataset?.userToggled === "1";
    const prevTraceOpen = Boolean(oldTraceDetails?.open);

    if (curEl && curEl.parentElement === streamEl) {
      streamEl.replaceChild(nextEl, curEl);
    }

    if (prevTraceToggled) {
      const nextTrace = nextEl?.querySelector(".mhh-ti-cot-trace-details");
      if (nextTrace) {
        nextTrace.open = prevTraceOpen;
        nextTrace.dataset.userToggled = "1";
      }
    }

    const restorePane = (sel, prev, subKey) => {
      const el = nextEl?.querySelector(sel);
      if (!el) return;
      if (isLiveFrontier && (!prev || !prev.pinnedUp)) {
        el.scrollTop = el.scrollHeight;
      } else if (prev && prev.scrollTop > 0) {
        el.scrollTop = prev.scrollTop;
      }
      if (turnKey) {
        cotScrollStateByTurnKey.set(`${turnKey}::${subKey}`, {
          scrollTop: el.scrollTop,
          pinnedUp: Boolean(prev?.pinnedUp),
        });
      }
    };

    restorePane(".mhh-ti-cot-left-scroll, .mhh-ti-cot-body:not(.is-dual-layout)", prevLeft, "left");
    restorePane(".mhh-ti-cot-right-scroll", prevRight, "right");

    if (autoFollowStreamBottom) {
      streamEl.scrollTop = streamEl.scrollHeight;
    } else {
      streamEl.scrollTop = prevStreamScrollTop;
    }
  }

  async function writeTextToSystemClipboard(rawText) {
    const text = String(rawText || "");
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const tmp = document.createElement("textarea");
      tmp.value = text;
      tmp.setAttribute("readonly", "readonly");
      tmp.style.position = "fixed";
      tmp.style.opacity = "0";
      tmp.style.left = "-9999px";
      document.body.appendChild(tmp);
      tmp.select();
      const ok = document.execCommand("copy");
      tmp.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function clearTurnDiffHoverTimer() {
    if (turnDiffHoverHideTimer) {
      window.clearTimeout(turnDiffHoverHideTimer);
      turnDiffHoverHideTimer = 0;
    }
  }

  function hideTurnDiffHoverCard() {
    clearTurnDiffHoverTimer();
    turnDiffHoverCardEl.hidden = true;
    turnDiffHoverCardEl.replaceChildren();
    if (activeTurnDiffAnchorEl) {
      activeTurnDiffAnchorEl.classList.remove("is-hover-open");
      activeTurnDiffAnchorEl = null;
    }
  }

  function scheduleHideTurnDiffHoverCard(delayMs = 165) {
    clearTurnDiffHoverTimer();
    turnDiffHoverHideTimer = window.setTimeout(() => {
      turnDiffHoverHideTimer = 0;
      hideTurnDiffHoverCard();
    }, delayMs);
  }

  function showTurnDiffHoverCard(anchorEl, { editedFiles = [], totalAdded = 0, totalDeleted = 0, onOpenFile, onReviewFirst } = {}) {
    if (!anchorEl || !editedFiles.length || threadInspector.hidden) return;
    clearTurnDiffHoverTimer();
    if (activeTurnDiffAnchorEl && activeTurnDiffAnchorEl !== anchorEl) {
      activeTurnDiffAnchorEl.classList.remove("is-hover-open");
    }
    activeTurnDiffAnchorEl = anchorEl;
    anchorEl.classList.add("is-hover-open");
    if (turnDiffHoverCardEl.parentElement !== threadInspector) {
      threadInspector.appendChild(turnDiffHoverCardEl);
    }
    turnDiffHoverCardEl.replaceChildren();

    const hdr = document.createElement("div");
    hdr.className = "mhh-tdh-hdr";
    const hdrLeft = document.createElement("span");
    hdrLeft.className = "mhh-tdh-hdr-left";
    const cntTxt = document.createElement("span");
    cntTxt.textContent =
      editedFiles.length === 1
        ? L("1 \u4e2a\u6587\u4ef6\u53d8\u66f4", "1 file changed")
        : L(`${editedFiles.length} \u4e2a\u6587\u4ef6\u53d8\u66f4`, `${editedFiles.length} files changed`);
    hdrLeft.appendChild(cntTxt);
    if (totalAdded > 0) {
      const a = document.createElement("span");
      a.className = "mhh-ti-cot-add";
      a.textContent = `+${totalAdded}`;
      hdrLeft.appendChild(a);
    }
    if (totalDeleted > 0) {
      const d = document.createElement("span");
      d.className = "mhh-ti-cot-del";
      d.textContent = `-${totalDeleted}`;
      hdrLeft.appendChild(d);
    }
    const revBtn = document.createElement("button");
    revBtn.type = "button";
    revBtn.className = "mhh-ti-cot-review-mini";
    revBtn.textContent = `${L("\u5ba1\u9605", "Review")} \u2197`;
    revBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      hideTurnDiffHoverCard();
      onReviewFirst?.();
    });
    hdr.append(hdrLeft, revBtn);
    turnDiffHoverCardEl.appendChild(hdr);

    const list = document.createElement("div");
    list.className = "mhh-tdh-list";
    for (const ef of editedFiles) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "mhh-ti-cot-edit-row";
      row.title = ef.filePath || ef.name;
      const left = document.createElement("span");
      left.className = "mhh-ti-cot-edit-left";
      left.appendChild(buildFileTypeBadgeNode(ef.filePath || ef.name));
      const nm = document.createElement("span");
      nm.className = "mhh-ti-cot-edit-name";
      nm.textContent = ef.name;
      left.appendChild(nm);
      const stat = document.createElement("span");
      stat.className = "mhh-ti-cot-edit-stat";
      if (ef.added > 0 || ef.deleted > 0) {
        if (ef.added > 0) {
          const a = document.createElement("span");
          a.className = "mhh-ti-cot-add";
          a.textContent = `+${ef.added}`;
          stat.appendChild(a);
        }
        if (ef.deleted > 0) {
          const d = document.createElement("span");
          d.className = "mhh-ti-cot-del";
          d.textContent = `-${ef.deleted}`;
          stat.appendChild(d);
        }
      } else {
        stat.textContent = L("\u5df2\u7f16\u8f91", "Edited");
      }
      row.append(left, stat);
      row.addEventListener("click", (ev) => {
        ev.stopPropagation();
        hideTurnDiffHoverCard();
        onOpenFile?.(ef);
      });
      list.appendChild(row);
    }
    turnDiffHoverCardEl.appendChild(list);
    turnDiffHoverCardEl.hidden = false;

    const tiRect = threadInspector.getBoundingClientRect();
    const pillRect = anchorEl.getBoundingClientRect();
    const cardW = 286;
    const cardH = Math.min(248, turnDiffHoverCardEl.offsetHeight || 140);
    const leftPx = Math.max(12, Math.min(Math.max(12, tiRect.width - cardW - 12), Math.round(pillRect.left - tiRect.left)));
    const belowTop = Math.round(pillRect.bottom - tiRect.top + 6);
    const aboveTop = Math.round(pillRect.top - tiRect.top - cardH - 6);
    const topPx = belowTop + cardH > tiRect.height - 90 && aboveTop > 40 ? aboveTop : Math.max(42, belowTop);
    turnDiffHoverCardEl.style.left = `${leftPx}px`;
    turnDiffHoverCardEl.style.top = `${topPx}px`;
  }

  turnDiffHoverCardEl.addEventListener("mouseenter", clearTurnDiffHoverTimer);
  turnDiffHoverCardEl.addEventListener("mouseleave", () => scheduleHideTurnDiffHoverCard(140));

  function createTurnDomElement(t, act, resolvedWorkspaceId, opts = {}) {
    const wrap = document.createElement("div");
    wrap.className = `mhh-ti-turn ${t.role === "user" ? "is-user" : "is-assistant"}`;
    const isLiveFrontier = Boolean(
      t.role !== "user" && opts.isLatestTurn && (opts.isLiveRunning || t.isThinkingOnly)
    );
    const turnKey = computeTurnIdentityKey(t, opts.turnIndex || 0);
    wrap.dataset.turnSig = computeTurnRenderSignature(t);
    wrap.dataset.turnKey = turnKey;
    wrap.dataset.turnLiveFrontier = isLiveFrontier ? "1" : "0";
    const turnHarness = t.harness || act.harness || "antigravity";
    if (t.role !== "user") {
      const roleLbl = document.createElement("div");
      roleLbl.className = "mhh-ti-role";
      const brandIc = document.createElement("span");
      brandIc.style.display = "inline-flex";
      brandIc.innerHTML = buildOemBrandSvg(turnHarness);
      roleLbl.appendChild(brandIc);
      const roleTxt = document.createElement("span");
      roleTxt.textContent = t.modelLabel
        ? `${formatHarnessDisplayName(turnHarness)} \u00b7 ${t.modelLabel}`
        : formatHarnessDisplayName(turnHarness);
      roleLbl.appendChild(roleTxt);
      wrap.appendChild(roleLbl);
    }

    // [ZH] 会话内思维链与双栏实时工作台（左栏：文字思维链 + 执行计划清单 ⇄ 右栏：实时编辑文件 + 折叠工具轨迹）
    // [EN] In-session Chain-of-Thought & Dual-Column Live Workbench (Left: Streaming Text Reasoning & Plan <-> Right: Edited Files + Compact Tool Trace)
    const thoughts = t.role !== "user" && Array.isArray(t.thoughts) ? t.thoughts.filter(Boolean) : [];
    const tools = t.role !== "user" && Array.isArray(t.tools) ? t.tools.filter(Boolean) : [];
    const turnChecklist =
      t.role !== "user"
        ? Array.isArray(t.checklist) && t.checklist.length > 0
          ? t.checklist
          : isLiveFrontier && Array.isArray(act?.liveTelemetry?.checklist)
            ? act.liveTelemetry.checklist
            : []
        : [];
    const { editedFiles, traceTools, totalAdded, totalDeleted } =
      t.role !== "user"
        ? classifyTurnToolsForDualWorkbench(tools)
        : { editedFiles: [], traceTools: [], totalAdded: 0, totalDeleted: 0 };

    const openTurnEditedFileDiff = (fileItem) => {
      const targetPath = fileItem?.filePath || "";
      if (!targetPath) return;
      if (typeof activeOpenSplitFileFn === "function") {
        void activeOpenSplitFileFn({
          filePath: targetPath,
          repoRoot: act.projectPath || hubFocusedProjectPath || "",
          mode: "diff",
          gitStatus: fileItem.gitStatus || "M",
        });
      } else {
        void openSmartFileOrArtifactInOrca({
          filePath: targetPath,
          repoRoot: act.projectPath || "",
          workspaceId: resolvedWorkspaceId || act.workspaceId || "",
          syncExplorer: true,
        });
      }
    };

    const triggerFirstTurnFileDiff = () => {
      const firstWithPath = editedFiles.find((f) => f.filePath) || editedFiles[0];
      if (firstWithPath) openTurnEditedFileDiff(firstWithPath);
    };

    const historicalChecklist = !isLiveFrontier ? turnChecklist : [];

    if (
      t.role !== "user" &&
      (isLiveFrontier || thoughts.length > 0 || tools.length > 0 || editedFiles.length > 0 || historicalChecklist.length > 0)
    ) {
      const initialExpanded =
        typeof opts.forceExpanded === "boolean" ? opts.forceExpanded : isLiveFrontier;

      const cot = document.createElement("div");
      cot.className = `mhh-ti-cot${isLiveFrontier ? " is-live" : ""}${initialExpanded ? " is-expanded" : ""}`;

      const cotHdrRow = document.createElement("div");
      cotHdrRow.className = "mhh-ti-cot-hdr-row";

      const sumBtn = document.createElement("button");
      sumBtn.type = "button";
      sumBtn.className = "mhh-ti-cot-summary";
      sumBtn.setAttribute("aria-expanded", String(initialExpanded));

      if (isLiveFrontier) {
        const dot = document.createElement("span");
        dot.className = "mhh-breath-dot";
        dot.style.width = "5.5px";
        dot.style.height = "5.5px";
        sumBtn.appendChild(dot);
      } else {
        const spk = document.createElement("span");
        spk.style.display = "inline-flex";
        spk.innerHTML = buildQuietCotSparkSvg();
        sumBtn.appendChild(spk);
      }

      const countBits = [
        thoughts.length ? `${thoughts.length} ${L("\u6bb5\u63a8\u7406", "thoughts")}` : "",
        traceTools.length ? `${traceTools.length} ${L("\u6b21\u5de5\u5177", "tools")}` : "",
      ].filter(Boolean);
      const sumLbl = document.createElement("span");
      const baseTitle = isLiveFrontier
        ? L("\u6b63\u5728\u601d\u8003\u2026", "Thinking\u2026")
        : L("\u601d\u8003\u8fc7\u7a0b", "Thought process");
      sumLbl.textContent = countBits.length ? `${baseTitle} \u00b7 ${countBits.join(" \u00b7 ")}` : baseTitle;
      const chev = document.createElement("span");
      chev.className = "mhh-ti-cot-chev";
      chev.textContent = "\u25b8";
      sumBtn.append(sumLbl, chev);
      cotHdrRow.appendChild(sumBtn);

      if (editedFiles.length > 0) {
        const diffPill = document.createElement("button");
        diffPill.type = "button";
        diffPill.className = "mhh-ti-cot-diff-pill";
        diffPill.dataset.turnDiffPill = "1";
        const pillName = document.createElement("span");
        pillName.textContent =
          editedFiles.length === 1
            ? editedFiles[0].name
            : L(`${editedFiles.length} \u4e2a\u6587\u4ef6`, `${editedFiles.length} files`);
        diffPill.appendChild(pillName);
        if (totalAdded > 0) {
          const a = document.createElement("span");
          a.className = "mhh-ti-cot-add";
          a.textContent = `+${totalAdded}`;
          diffPill.appendChild(a);
        }
        if (totalDeleted > 0) {
          const d = document.createElement("span");
          d.className = "mhh-ti-cot-del";
          d.textContent = `-${totalDeleted}`;
          diffPill.appendChild(d);
        }
        const openPreview = () =>
          showTurnDiffHoverCard(diffPill, {
            editedFiles,
            totalAdded,
            totalDeleted,
            onOpenFile: openTurnEditedFileDiff,
            onReviewFirst: triggerFirstTurnFileDiff,
          });
        diffPill.addEventListener("mouseenter", openPreview);
        diffPill.addEventListener("focus", openPreview);
        diffPill.addEventListener("mouseleave", () => scheduleHideTurnDiffHoverCard(165));
        diffPill.addEventListener("blur", () => scheduleHideTurnDiffHoverCard(120));
        diffPill.addEventListener("click", (ev) => {
          ev.stopPropagation();
          hideTurnDiffHoverCard();
          triggerFirstTurnFileDiff();
        });
        cotHdrRow.appendChild(diffPill);
      }

      const hasLeftReasoning = Boolean(thoughts.length > 0 || historicalChecklist.length > 0 || isLiveFrontier);
      const useDualWorkbench = Boolean(
        hasLeftReasoning &&
          (editedFiles.length > 0 || (traceTools.length > 0 && (thoughts.length > 0 || historicalChecklist.length > 0)))
      );

      const cotBody = document.createElement("div");
      cotBody.className = `mhh-ti-cot-body${useDualWorkbench ? " is-dual-layout" : ""}`;
      cotBody.hidden = !initialExpanded;

      const sanitizeThoughtMarkdown = (rawTh) =>
        String(rawTh || "")
          .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
          .replace(/<\/?[a-z]+-citation[^>]*>/gi, "")
          .trim();

      const appendReasoningNodes = (container) => {
        for (const th of thoughts) {
          const cleanedTh = sanitizeThoughtMarkdown(th);
          if (!cleanedTh) continue;
          const stepDiv = document.createElement("div");
          stepDiv.className = "mhh-ti-cot-step";
          stepDiv.appendChild(
            buildFormattedTurnFragment(
              cleanedTh,
              act.projectPath || "",
              resolvedWorkspaceId || act.workspaceId || "",
              act.files || []
            )
          );
          container.appendChild(stepDiv);
        }
        if (thoughts.length === 0 && isLiveFrontier) {
          const shim = document.createElement("div");
          shim.className = "mhh-ti-cot-shimmer";
          shim.textContent = L(
            "\u6b63\u5728\u6d41\u5f0f\u540c\u6b65\u6a21\u578b\u63a8\u7406\u4e0e\u4e0a\u4e0b\u6587\u2026",
            "Streaming reasoning thoughts\u2026"
          );
          container.appendChild(shim);
        }
        // Only render historical plan checklist inside collapsed-by-default completed turns; while isLiveFrontier is active, liveHud right below renders the single live checklist!
        if (historicalChecklist.length > 0) {
          const planBox = document.createElement("div");
          planBox.className = "mhh-ti-cot-plan-box";
          for (const item of historicalChecklist) {
            const row = document.createElement("div");
            const st =
              item.status === "done"
                ? "is-done"
                : item.status === "in_progress"
                  ? "is-running"
                  : "is-pending";
            row.className = `mhh-ti-live-step ${st}`.trim();
            const mark = document.createElement("span");
            mark.style.display = "inline-flex";
            mark.style.flexShrink = "0";
            mark.innerHTML = buildClientChecklistGlyphSvg(item.status);
            const lbl = document.createElement("span");
            lbl.style.overflow = "hidden";
            lbl.style.textOverflow = "ellipsis";
            lbl.style.whiteSpace = "nowrap";
            lbl.textContent = item.title || item.label || item.text || "";
            row.append(mark, lbl);
            planBox.appendChild(row);
          }
          container.appendChild(planBox);
        }
      };

      const buildToolPillNode = (tl) => {
        const cleanDetail = tl.detail ? String(tl.detail).replace(/^["'`]+|["'`]+$/g, "") : "";
        const cleanFp = tl.filePath ? String(tl.filePath).replace(/^["'`]+|["'`]+$/g, "") : "";
        const badgeText = cleanDetail ? `${tl.name} \u00b7 ${cleanDetail}` : tl.name;
        const el = document.createElement(cleanFp ? "button" : "span");
        if (cleanFp) {
          el.type = "button";
          el.title = cleanFp;
          el.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void openSmartFileOrArtifactInOrca({
              filePath: cleanFp,
              repoRoot: act.projectPath || "",
              workspaceId: resolvedWorkspaceId || act.workspaceId || "",
              syncExplorer: true,
            });
          });
        }
        el.className = "mhh-ti-cot-tool";
        el.textContent = badgeText;
        return el;
      };

      const appendChangesAndTraceNodes = (container) => {
        if (editedFiles.length > 0) {
          const editList = document.createElement("div");
          editList.className = "mhh-ti-cot-edit-list";
          for (const ef of editedFiles) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "mhh-ti-cot-edit-row";
            row.title = ef.filePath
              ? `${ef.filePath}\n${L("\u70b9\u51fb\u5728\u5bf9\u8bdd\u53f3\u4fa7\u5206\u5c4f\u67e5\u770b Diff \u53d8\u66f4", "Click to inspect semantic diff in side split")}`
              : ef.name;
            const left = document.createElement("span");
            left.className = "mhh-ti-cot-edit-left";
            left.appendChild(buildFileTypeBadgeNode(ef.filePath || ef.name));
            const nm = document.createElement("span");
            nm.className = "mhh-ti-cot-edit-name";
            nm.textContent = ef.name;
            left.appendChild(nm);

            const stat = document.createElement("span");
            stat.className = "mhh-ti-cot-edit-stat";
            if (ef.added > 0 || ef.deleted > 0) {
              if (ef.added > 0) {
                const a = document.createElement("span");
                a.className = "mhh-ti-cot-add";
                a.textContent = `+${ef.added}`;
                stat.appendChild(a);
              }
              if (ef.deleted > 0) {
                const d = document.createElement("span");
                d.className = "mhh-ti-cot-del";
                d.textContent = `-${ef.deleted}`;
                stat.appendChild(d);
              }
            } else {
              stat.textContent = L("\u5df2\u7f16\u8f91", "Edited");
            }
            row.append(left, stat);
            row.addEventListener("click", (ev) => {
              ev.stopPropagation();
              openTurnEditedFileDiff(ef);
            });
            editList.appendChild(row);
          }
          container.appendChild(editList);
        }

        if (traceTools.length > 0) {
          if (traceTools.length <= 4 && editedFiles.length === 0) {
            const toolWrap = document.createElement("div");
            toolWrap.className = "mhh-ti-cot-tools";
            for (const tl of traceTools) toolWrap.appendChild(buildToolPillNode(tl));
            container.appendChild(toolWrap);
          } else {
            // 始终置顶展示最新 2 条活跃工具，其余折叠入轻量抽屉，彻底消灭 57 个灰色工具胶囊淹没文字思维链的乱象
            const latestActive = traceTools.slice(-2);
            const olderRest = traceTools.slice(0, -2);
            const recentWrap = document.createElement("div");
            recentWrap.className = "mhh-ti-cot-tools";
            for (const tl of latestActive) recentWrap.appendChild(buildToolPillNode(tl));
            container.appendChild(recentWrap);

            if (olderRest.length > 0) {
              const det = document.createElement("details");
              det.className = "mhh-ti-cot-trace-details";
              const sum = document.createElement("summary");
              sum.textContent = L(
                `\u67e5\u770b\u5176\u4f59 ${olderRest.length} \u6b21\u8bfb\u53d6\u4e0e\u547d\u4ee4 \u25be`,
                `Show ${olderRest.length} earlier reads & commands \u25be`
              );
              det.addEventListener("toggle", () => {
                det.dataset.userToggled = "1";
              });
              const restWrap = document.createElement("div");
              restWrap.className = "mhh-ti-cot-tools";
              restWrap.style.marginTop = "4px";
              for (const tl of olderRest) restWrap.appendChild(buildToolPillNode(tl));
              det.append(sum, restWrap);
              container.appendChild(det);
            }
          }
        }
      };

      if (useDualWorkbench) {
        const dual = document.createElement("div");
        dual.className = "mhh-ti-cot-dual";

        const leftCol = document.createElement("div");
        leftCol.className = "mhh-ti-cot-col is-reasoning mhh-ti-cot-left-scroll";
        const leftHdr = document.createElement("div");
        leftHdr.className = "mhh-ti-cot-col-hdr";
        const leftTitle = document.createElement("span");
        leftTitle.textContent = historicalChecklist.length > 0
          ? L("\u601d\u7ef4\u94fe\u4e0e\u6267\u884c\u8ba1\u5212", "Reasoning & Plan")
          : L("\u6587\u5b57\u601d\u7ef4\u94fe", "Reasoning");
        const leftCnt = document.createElement("span");
        leftCnt.textContent = thoughts.length > 0 ? `${thoughts.length}` : "";
        leftHdr.append(leftTitle, leftCnt);
        leftCol.appendChild(leftHdr);
        appendReasoningNodes(leftCol);
        bindCotPaneScrollMemory(leftCol, `${turnKey}::left`);

        const rightCol = document.createElement("div");
        rightCol.className = "mhh-ti-cot-col is-changes mhh-ti-cot-right-scroll";
        const rightHdr = document.createElement("div");
        rightHdr.className = "mhh-ti-cot-col-hdr";
        const rightTitle = document.createElement("span");
        rightTitle.textContent = editedFiles.length > 0
          ? L("\u5b9e\u65f6\u6587\u4ef6\u53d8\u66f4\u4e0e\u8f68\u8ff9", "File Changes & Trace")
          : L("\u6267\u884c\u8f68\u8ff9", "Tool Trace");
        const rightHdrActs = document.createElement("span");
        rightHdrActs.className = "mhh-ti-cot-col-hdr-right";
        const rightStat = document.createElement("span");
        rightStat.className = "mhh-ti-cot-edit-stat";
        if (totalAdded > 0 || totalDeleted > 0) {
          if (totalAdded > 0) {
            const a = document.createElement("span");
            a.className = "mhh-ti-cot-add";
            a.textContent = `+${totalAdded}`;
            rightStat.appendChild(a);
          }
          if (totalDeleted > 0) {
            const d = document.createElement("span");
            d.className = "mhh-ti-cot-del";
            d.textContent = `-${totalDeleted}`;
            rightStat.appendChild(d);
          }
        } else if (editedFiles.length > 0) {
          rightStat.textContent = `${editedFiles.length}`;
        }
        rightHdrActs.appendChild(rightStat);
        if (editedFiles.length > 0) {
          const miniRevBtn = document.createElement("button");
          miniRevBtn.type = "button";
          miniRevBtn.className = "mhh-ti-cot-review-mini";
          miniRevBtn.textContent = `${L("\u5ba1\u9605", "Review")} \u2197`;
          miniRevBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            triggerFirstTurnFileDiff();
          });
          rightHdrActs.appendChild(miniRevBtn);
        }
        rightHdr.append(rightTitle, rightHdrActs);
        rightCol.appendChild(rightHdr);
        appendChangesAndTraceNodes(rightCol);
        bindCotPaneScrollMemory(rightCol, `${turnKey}::right`);

        dual.append(leftCol, rightCol);
        cotBody.appendChild(dual);
      } else {
        appendReasoningNodes(cotBody);
        appendChangesAndTraceNodes(cotBody);
        bindCotPaneScrollMemory(cotBody, `${turnKey}::left`);
      }

      sumBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const nextOpen = cotBody.hidden;
        if (nextOpen) hideTurnDiffHoverCard();
        cotBody.hidden = !nextOpen;
        cot.classList.toggle("is-expanded", nextOpen);
        cot.dataset.userToggled = "1";
        sumBtn.setAttribute("aria-expanded", String(nextOpen));
      });

      cot.append(cotHdrRow, cotBody);
      wrap.appendChild(cot);
    }

    const cleanBody = String(t.body || "").trim();
    const nativeAtts = t.role === "user" && Array.isArray(t.attachments) ? t.attachments : [];
    if (t.role === "user" || cleanBody || nativeAtts.length > 0) {
      let displayBody = String(t.body || "");
      const extractedAtts = [];
      const seenAttKeys = new Set();
      const pushTurnAtt = (attObj) => {
        if (!attObj) return;
        const k = attObj.path ? `p:${normalizePosix(attObj.path)}` : `d:${(attObj.dataUrl || "").slice(0, 96)}`;
        if (seenAttKeys.has(k)) return;
        seenAttKeys.add(k);
        extractedAtts.push(attObj);
      };
      for (const na of nativeAtts) {
        pushTurnAtt({
          path: na.path || "",
          dataUrl: na.dataUrl || "",
          name: na.name || (na.path ? na.path.split("/").pop() : "image"),
          isImage: Boolean(na.isImage),
          isDirectory: Boolean(na.isDirectory),
          isFile: !na.isDirectory,
        });
      }
      if (t.role === "user" && displayBody.includes("## Attached Files & Folders")) {
        const bodyLines = displayBody.split(/\r?\n/);
        const keptLines = [];
        let inAttSec = false;
        for (let li = 0; li < bodyLines.length; li++) {
          const ln = bodyLines[li];
          if (/^##\s+Attached Files & Folders\s*$/i.test(ln.trim())) {
            inAttSec = true;
            continue;
          }
          if (inAttSec) {
            const am = /^-\s+@(.+?)\s+\((File|Folder)\)\s*$/i.exec(ln.trim());
            if (am) {
              const ap = am[1].trim();
              const isDir = am[2].toLowerCase() === "folder";
              pushTurnAtt({
                path: ap,
                name: ap.split("/").pop() || ap,
                isDirectory: isDir,
                isFile: !isDir,
              });
              continue;
            }
            if (!ln.trim()) continue;
            inAttSec = false;
          }
          keptLines.push(ln);
        }
        displayBody = keptLines.join("\n").trim();
      }

      // Screenshot 2 Effect: Render crisp 68x68 rounded-12px square thumbnail gallery DIRECTLY ABOVE the user message bubble
      if (t.role === "user" && extractedAtts.length > 0) {
        const strip = document.createElement("div");
        strip.className = "mhh-turn-att-strip";
        for (const att of extractedAtts) {
          const tMeta = inferClientFileTypeMeta(att.path || att.name || "", att);
          const isImg = Boolean((att.isImage || tMeta.isImage || att.dataUrl) && !att.isDirectory);
          const cardEl = document.createElement("div");
          cardEl.className = `mhh-turn-att-card${isImg ? " is-image-tile" : ""}`;
          cardEl.title = `${att.path || att.name}\n${L("\u70b9\u51fb\u5728\u5f53\u524d\u9875\u9884\u89c8 \u00b7 \u53f3\u952e\u590d\u5236", "Click for in-page preview \u00b7 Right-click to copy")}`;
          if (isImg) {
            const th = document.createElement("img");
            th.className = "mhh-turn-att-thumb";
            th.decoding = "async";
            th.alt = att.name || "attachment";
            bindResilientLocalImage(th, att.path || "", att.dataUrl || "");
            cardEl.appendChild(th);
          } else {
            const icBox = document.createElement("span");
            icBox.style.display = "inline-flex";
            if (att.isDirectory) icBox.innerHTML = buildFolderSvg();
            else icBox.appendChild(buildFileTypeBadgeNode(att.path || att.name));
            const nm = document.createElement("span");
            nm.style.overflow = "hidden";
            nm.style.textOverflow = "ellipsis";
            nm.style.whiteSpace = "nowrap";
            nm.textContent = att.name;
            cardEl.append(icBox, nm);
          }
          if (att.path) {
            const cpBtn = document.createElement("button");
            cpBtn.type = "button";
            cpBtn.className = "mhh-ti-att-act-btn";
            cpBtn.title = L("\u590d\u5236\u9644\u4ef6", "Copy attachment");
            cpBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
            cpBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              void copyAttachmentItemToClipboard(att);
            });
            cardEl.appendChild(cpBtn);
          }
          cardEl.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const previewEntry = att.dataUrl && !att.path ? { name: att.name, imageUrl: att.dataUrl } : att;
            const galleryEntries = extractedAtts.map((x) =>
              x.dataUrl && !x.path ? { name: x.name, imageUrl: x.dataUrl } : x
            );
            void previewAttachedItemInPlace(previewEntry, act.projectPath || "", galleryEntries);
          });
          strip.appendChild(cardEl);
        }
        wrap.appendChild(strip);
      }

      if (displayBody || (t.role !== "user" && cleanBody)) {
        const bubble = document.createElement("div");
        bubble.className = "mhh-ti-bubble";
        bubble.appendChild(
          buildFormattedTurnFragment(
            displayBody,
            act.projectPath,
            resolvedWorkspaceId || act.workspaceId,
            act.files || []
          )
        );
        wrap.appendChild(bubble);
      }

      // Hover message action bar with Copy & Reuse-in-Composer under user & assistant messages
      const copyableText = String(displayBody || cleanBody || "").trim();
      if (copyableText) {
        const actionsBar = document.createElement("div");
        actionsBar.className = "mhh-ti-turn-actions";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "mhh-ti-msg-act-btn";
        copyBtn.dataset.turnAction = "copy";
        copyBtn.title = L("\u590d\u5236\u6d88\u606f", "Copy message");
        copyBtn.setAttribute("aria-label", L("\u590d\u5236\u6d88\u606f", "Copy message"));
        const copySvg = `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
        const checkSvg = `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
        copyBtn.innerHTML = `${copySvg}<span>${L("\u590d\u5236", "Copy")}</span>`;
        copyBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void writeTextToSystemClipboard(copyableText).then((ok) => {
            if (!ok) return;
            copyBtn.classList.add("is-copied");
            actionsBar.classList.add("is-copied");
            copyBtn.innerHTML = `${checkSvg}<span>${L("\u5df2\u590d\u5236", "Copied")}</span>`;
            window.setTimeout(() => {
              copyBtn.classList.remove("is-copied");
              actionsBar.classList.remove("is-copied");
              copyBtn.innerHTML = `${copySvg}<span>${L("\u590d\u5236", "Copy")}</span>`;
            }, 1450);
          });
        });
        actionsBar.appendChild(copyBtn);

        if (t.role === "user") {
          const reuseBtn = document.createElement("button");
          reuseBtn.type = "button";
          reuseBtn.className = "mhh-ti-msg-act-btn";
          reuseBtn.dataset.turnAction = "reuse";
          reuseBtn.title = L("\u586b\u5165\u8f93\u5165\u6846\u91cd\u65b0\u7f16\u8f91", "Edit & reuse in composer");
          reuseBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
          reuseBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const taEl = threadInspector.querySelector(".mhh-ti-textarea");
            if (taEl instanceof HTMLTextAreaElement) {
              taEl.value = copyableText;
              if (activeInspectedConversation) {
                draftTextBySessionKey.set(
                  `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`,
                  copyableText
                );
              }
              taEl.dispatchEvent(new Event("input", { bubbles: true }));
              taEl.focus();
            }
          });
          actionsBar.appendChild(reuseBtn);
        }

        wrap.appendChild(actionsBar);
      }
    }
    if (t.errorText) {
      const errBox = document.createElement("div");
      errBox.className = "mhh-ti-turn-error";
      errBox.textContent = String(t.errorText);
      wrap.appendChild(errBox);
    }
    return wrap;
  }

  // [ZH] 原地会话流式执行注册表：在当前历史对话舞台内原地发送、实时渲染思维链与回复流，绝不关闭检视器或跳往空白原生聊天页
  // [EN] In-place inspector turn streaming registry: stream CoT, tool pills & Markdown replies right inside `.mhh-ti-stream` without ever closing `#mhh-orca-thread-inspector`
  const activeInspectorStreamsBySessionKey = new Map();
  const sessionWorktreeOverrideByKey = new Map();
  const locallyAbortedSessionUntilByKey = new Map();
  let activeComposerWorktreeSyncFn = null;
  const SEND_UP_ARROW_SVG = `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>`;
  const STOP_SQUARE_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>`;

  function buildWorktreeBranchSvg() {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.8" r="1.7"/><circle cx="4.5" cy="12.2" r="1.7"/><circle cx="11.5" cy="5.8" r="1.7"/><path d="M4.5 5.5v5"/><path d="M11.5 7.5c0 2.2-1.6 3-7 3"/></svg>`;
  }

  function resolveEffectiveSessionProjectPath(sessKey, actObj = null) {
    const ov = sessKey ? sessionWorktreeOverrideByKey.get(sessKey) : "";
    return normalizePosix(ov || actObj?.projectPath || "");
  }

  function applySessionWorktreeOverrideToAct(sessKey, actObj) {
    if (!sessKey || !actObj || typeof actObj !== "object") return actObj;
    const ov = sessionWorktreeOverrideByKey.get(sessKey);
    if (ov) {
      actObj.projectPath = ov;
      const hitProj = hubProjectsMeta.find(
        (p) => p?.path && normalizePosix(p.path).toLowerCase() === normalizePosix(ov).toLowerCase()
      );
      if (hitProj?.name) actObj.projectName = hitProj.name;
    }
    return actObj;
  }

  function isSessionCurrentlyBusy(sessKey, actObj = null) {
    const inPlace = activeInspectorStreamsBySessionKey.get(sessKey);
    if (inPlace && !inPlace.finished) return true;
    const abortGraceUntil = locallyAbortedSessionUntilByKey.get(sessKey) || 0;
    if (abortGraceUntil > Date.now()) return false;
    if (hubActiveInspectorSessionKeys.has(sessKey)) return true;
    const hit = findLiveSessionRecordByKey(sessKey);
    if (hit?.session?.activityState === "running") return true;
    if (hit?.session?.livePaneState === "working") {
      const hitUpd = Number(hit.session.updatedAt) || 0;
      if (hitUpd > 0 && Date.now() - hitUpd < 120000) return true;
    }
    const turns = Array.isArray(actObj?.turns) ? actObj.turns : [];
    const tailTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    if (tailTurn && tailTurn.role !== "user" && tailTurn.isThinkingOnly) {
      const ts = tailTurn.timestamp ? Date.parse(tailTurn.timestamp) : 0;
      if (ts > 0 && Date.now() - ts < 20000) return true;
    }
    return false;
  }

  function detectClientPaperIntent(text = "", attachments = []) {
    const cleanText = String(text || "").trim();
    const attList = Array.isArray(attachments) ? attachments : [];
    const paperAtts = attList.filter((a) => /\.(?:pdf|tex|bib)$/i.test(String(a?.path || a?.name || "")));
    const arxivM =
      cleanText.match(/(?:arxiv(?:\.org\/(?:abs|pdf|html)\/|:)\s*|\b)(\d{4}\.\d{4,5})(?:v\d+)?\b/i) ||
      String(paperAtts[0]?.path || paperAtts[0]?.name || "").match(/(\d{4}\.\d{4,5})/);
    const arxivId = arxivM ? arxivM[1] : "";
    const zhVerb = /(?:\u5e26\u6211|\u5e2e\u6211|\u966a\u6211)?\s*(?:\u5b66\u4e60|\u7cbe\u8bfb|\u5bfc\u8bfb|\u5e26\u8bfb|\u8bfb\u4e00\u4e0b|\u7814\u8bfb|\u89e3\u8bfb|\u62c6\u89e3|\u8bb2\u89e3)/.test(cleanText);
    const zhNoun = /(?:\u8bba\u6587|\u6587\u732e|paper|arxiv|papers\s*with\s*code|pdf)/i.test(cleanText);
    const enPaper = /\b(?:deep\s*read|guided?\s*read|read\s+this\s+paper|study\s+this\s+paper|explain\s+this\s+paper|paperswithcode|papers\s+with\s+code)\b/i.test(cleanText);
    const matched = Boolean(enPaper || (zhVerb && (zhNoun || paperAtts.length > 0 || arxivId)) || paperAtts.length > 0);
    if (!matched) return null;
    let query = arxivId;
    if (!query && paperAtts[0]) {
      query = String(paperAtts[0].name || paperAtts[0].path || "")
        .split("/")
        .pop()
        .replace(/\.(?:pdf|tex|bib)$/i, "")
        .replace(/[_-]+/g, " ")
        .trim();
    }
    if (!query && cleanText) {
      query = cleanText.replace(/https?:\/\/\S+/gi, "").trim().slice(0, 90);
    }
    return {
      query: query || "",
      title: query || paperAtts[0]?.name || "Paper",
      attachmentPaths: paperAtts.map((a) => a.path).filter(Boolean),
    };
  }

  async function launchPapersWithCodeClosedLoop({
    query = "",
    title = "",
    userPrompt = "",
    sourceUrl = "",
    attachmentPaths = [],
    autoSend = true,
  } = {}) {
    const pwcUrl = query
      ? `https://paperswithcode.co/search?q_meta=&q_type=&q=${encodeURIComponent(query)}`
      : "https://paperswithcode.co";
    const curAct = activeInspectedConversation;
    const sessKey = curAct ? `${curAct.harness}:${curAct.sessionId}` : "";
    const rpcRes = await invokeGatewayRpc(
      "hub.sidebarMessage",
      {
        type: "launchPaperDeepRead",
        title: title || query || "Paper Deep Read",
        query,
        userPrompt,
        sourceUrl,
        attachmentPaths,
        preferZh: isOrcaZh(),
        autoSend,
        targetHarness: globalChosenHarness || curAct?.harness || "antigravity",
        sessionId: curAct?.sessionId || "",
      },
      "sidebar"
    );
    const launchedMsg = Array.isArray(rpcRes?.messages)
      ? rpcRes.messages.find((m) => m && m.type === "paperDeepReadLaunched")
      : null;
    if (launchedMsg?.signalId) lastHandledPaperSignalId = launchedMsg.signalId;
    const resolvedUrl = launchedMsg?.papersWithCodeUrl || pwcUrl;
    const guidedPrompt = launchedMsg?.prompt || "";

    // 同时尝试通过 Orca 原生渲染层 store 直接在当前工作树创建内置浏览器标签页（`contentType: "browser"`）
    try {
      const bridge = await resolveOrcaRendererBridge();
      const st = bridge.mainStore?.getState?.();
      if (st) {
        if (typeof st.createBrowserTab === "function") {
          st.createBrowserTab(st.activeWorktreeId || undefined, resolvedUrl);
        } else if (typeof st.openBrowserTab === "function") {
          st.openBrowserTab(resolvedUrl);
        }
      }
    } catch {}

    showTopToast(
      L(
        `\u2726 \u5df2\u5728\u4e2d\u680f\u6253\u5f00 Papers with Code \u5e76\u542f\u52a8\u95ed\u73af\u5bfc\u8bfb`,
        `\u2726 Opened Papers with Code in Center Workspace & started guided Deep Read`
      )
    );

    if (autoSend && guidedPrompt && !threadInspector.hidden && curAct && sessKey) {
      const stream = threadInspector.querySelector(".mhh-ti-stream");
      const liveHud = threadInspector.querySelector(".mhh-ti-live-hud");
      const sendBtn = threadInspector.querySelector(".mhh-ti-send-btn");
      const stopBtn = threadInspector.querySelector(".mhh-ti-stop-btn");
      const ta = threadInspector.querySelector(".mhh-ti-textarea");
      if (stream && liveHud) {
        if (ta) {
          ta.value = "";
          draftTextBySessionKey.delete(sessKey);
        }
        pendingAttachmentsBySessionKey.delete(sessKey);
        activeComposerRefreshAttachments?.();
        const tH = globalChosenHarness || curAct.harness || "antigravity";
        await dispatchInPlaceInspectorTurn({
          act: curAct,
          sessKey,
          text: guidedPrompt,
          attachedItems: [],
          targetHarness: tH,
          modelObj: resolveCurrentVendorModel(tH),
          effortObj: resolveCurrentVendorEffort(tH),
          fastMode: isCurrentVendorFast(tH),
          stream,
          liveHud,
          sendBtn,
          stopBtn,
          ta,
        });
      }
    }
    return true;
  }

  // Single Smart Morphing Primary Action Button:
  // - Idle: Send (up-arrow)
  // - Running + empty composer: Stop (red square)
  // - Running + typed text or pending attachments: Queue/Send follow-up (up-arrow)
  function setInspectorSendBtnState(sendBtn, isStreaming, stopBtn = null, explicitHasDraft = undefined) {
    if (stopBtn instanceof HTMLElement) {
      stopBtn.hidden = true;
    }
    if (!sendBtn) return;
    let hasDraft = false;
    if (typeof explicitHasDraft === "boolean") {
      hasDraft = explicitHasDraft;
    } else {
      const hostCard = sendBtn.closest(".mhh-ti-card");
      const taEl = hostCard?.querySelector(".mhh-ti-textarea");
      const attEl = hostCard?.querySelector(".mhh-ti-attachments");
      hasDraft = Boolean(
        (taEl && String(taEl.value || "").trim().length > 0) ||
          (attEl && !attEl.hidden && attEl.children.length > 0)
      );
    }
    if (isStreaming && !hasDraft) {
      sendBtn.dataset.actionMode = "stop";
      sendBtn.classList.add("is-streaming-stop");
      sendBtn.classList.remove("is-queue-mode");
      sendBtn.title = L("\u505c\u6b62\u5f53\u524d\u751f\u6210 (Esc)", "Stop current generation (Esc)");
      sendBtn.setAttribute("aria-label", L("\u505c\u6b62", "Stop"));
      sendBtn.innerHTML = STOP_SQUARE_SVG;
    } else if (isStreaming && hasDraft) {
      sendBtn.dataset.actionMode = "queue";
      sendBtn.classList.remove("is-streaming-stop");
      sendBtn.classList.add("is-queue-mode");
      sendBtn.title = L(
        "\u53d1\u9001\u540e\u7eed\u6307\u4ee4\u81f3\u5f53\u524d\u8fd0\u884c\u4f1a\u8bdd (Enter) \u00b7 \u6e05\u7a7a\u8f93\u5165\u6216\u6309 Esc \u505c\u6b62\u5f53\u524d\u751f\u6210",
        "Send follow-up into running session (Enter) \u00b7 Clear input or press Esc to Stop"
      );
      sendBtn.setAttribute("aria-label", L("\u52a0\u5165\u961f\u5217", "Queue"));
      sendBtn.innerHTML = SEND_UP_ARROW_SVG;
    } else {
      sendBtn.dataset.actionMode = "send";
      sendBtn.classList.remove("is-streaming-stop", "is-queue-mode");
      sendBtn.title = L("\u53d1\u9001\u6d88\u606f\uff08Enter\uff09", "Send message (Enter)");
      sendBtn.setAttribute("aria-label", L("\u53d1\u9001", "Send"));
      sendBtn.innerHTML = SEND_UP_ARROW_SVG;
    }
  }

  async function maybeAutoDrainSessionQueue(sessKey) {
    if (disposed || !sessKey || drainingSessionQueueKeys.has(sessKey)) return false;
    if (isSessionCurrentlyBusy(sessKey)) return false;
    const qList = hubPromptQueuesBySessionKey[sessKey] || [];
    if (!qList.some((it) => it.status === "queued")) return false;
    drainingSessionQueueKeys.add(sessKey);
    try {
      const claimReqId = `pq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const claimRes = await invokeGatewayRpc(
        "hub.sidebarMessage",
        { type: "claimNextQueuedPrompt", sessionKey: sessKey, requestId: claimReqId },
        "sidebar"
      );
      const claimMsg = Array.isArray(claimRes?.messages)
        ? claimRes.messages.find((m) => m && m.type === "promptQueueClaimed")
        : null;
      if (claimMsg?.queue) {
        hubPromptQueuesBySessionKey[sessKey] = claimMsg.queue;
      }
      const item = claimMsg?.item;
      if (!item) return false;
      activeDemandOrchestratorRefresh?.();
      renderUnifiedSidebarTree();

      const isCurrentlyOnStage =
        !threadInspector.hidden &&
        activeInspectedConversation &&
        `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === sessKey;
      const targetHarness = item.targetHarness || item.harness || "antigravity";
      const modelObj =
        (hubModelEffortCatalog.vendors?.[targetHarness]?.models || []).find((m) => m.id === item.modelId) ||
        resolveCurrentVendorModel(targetHarness);
      const effortObj =
        (hubModelEffortCatalog.efforts || []).find((e) => e.id === item.thinkingEffort) ||
        resolveCurrentVendorEffort(targetHarness);

      if (isCurrentlyOnStage) {
        const stream = threadInspector.querySelector(".mhh-ti-stream");
        const liveHud = threadInspector.querySelector(".mhh-ti-live-hud");
        const sendBtn = threadInspector.querySelector(".mhh-ti-send-btn");
        const stopBtn = threadInspector.querySelector(".mhh-ti-stop-btn");
        const ta = threadInspector.querySelector(".mhh-ti-textarea");
        if (stream && liveHud) {
          await dispatchInPlaceInspectorTurn({
            act: activeInspectedConversation,
            sessKey,
            text: item.displayPrompt || item.prompt,
            attachedItems: item.attachments || [],
            targetHarness,
            modelObj,
            effortObj,
            fastMode: Boolean(item.fastMode),
            stream,
            liveHud,
            sendBtn,
            stopBtn,
            ta,
            queueItemId: item.id,
          });
          return true;
        }
      }

      // 后台非当前打开会话的自动排空：传入 queueItemId 由宿主在 CLI 真正完成时结算队列，彻底杜绝提前结清引发第二条指令并发抢杀第一条
      hubActiveInspectorSessionKeys.add(sessKey);
      const bgRes = await invokeGatewayRpc(
        "hub.sidebarMessage",
        {
          type: "sendInspectorTurn",
          requestId: claimReqId,
          queueItemId: item.id,
          sourceHarness: item.harness,
          sessionId: item.sessionId,
          targetHarness,
          projectPath:
            sessionWorktreeOverrideByKey.get(sessKey) ||
            item.projectPath ||
            resolveEffectiveSessionProjectPath(sessKey, activeInspectedConversation) ||
            "",
          projectName: item.projectName || "",
          title: findLiveSessionRecordByKey(sessKey)?.session?.title || "",
          prompt: [String(item.prompt || "").trim(), formatAttachmentsPromptSection(item.attachments || [])].filter(Boolean).join("\n\n"),
          displayPrompt: item.displayPrompt || item.prompt,
          modelId: modelObj.id,
          thinkingEffort: effortObj.id,
          fastMode: Boolean(item.fastMode),
          permissionMode: item.permissionMode || composerPermissionMode,
        },
        "sidebar"
      );
      const started = Array.isArray(bgRes?.messages)
        ? bgRes.messages.find((m) => m && m.type === "inspectorTurnStarted")
        : null;
      if (!started || started.ok === false) {
        hubActiveInspectorSessionKeys.delete(sessKey);
        await invokeGatewayRpc(
          "hub.sidebarMessage",
          {
            type: "completeQueuedPrompt",
            sessionKey: sessKey,
            itemId: item.id,
            requestId: claimReqId,
            ok: false,
            error: started?.error || "Failed to start background queued turn",
          },
          "sidebar"
        );
      }
      return true;
    } finally {
      drainingSessionQueueKeys.delete(sessKey);
    }
  }

  // Global Composer Permission Mode ("full-access" | "workspace-auto" | "read-only") & Execution Target ("local" | "cloud" | remoteHostId)
  const PERMISSION_STORAGE_KEY = "mhh.orca.permissionMode.v1";
  const RUNTIME_TARGET_STORAGE_KEY = "mhh.orca.executionTarget.v1";
  let composerPermissionMode = (() => {
    try {
      const saved = String(window.localStorage?.getItem(PERMISSION_STORAGE_KEY) || "").trim();
      if (saved === "workspace-auto" || saved === "read-only" || saved === "full-access") return saved;
    } catch {}
    return "full-access";
  })();
  let composerExecutionTarget = (() => {
    try {
      const saved = String(window.localStorage?.getItem(RUNTIME_TARGET_STORAGE_KEY) || "").trim();
      if (saved) return saved;
    } catch {}
    return "local";
  })();
  let cachedOrcaRuntimeHosts = [];
  let cachedOrcaCloudEmail = "";

  async function refreshOrcaRuntimeAndPermissionState() {
    try {
      if (typeof window.api?.runtimeEnvironments?.list === "function") {
        const list = await window.api.runtimeEnvironments.list().catch(() => []);
        if (Array.isArray(list)) cachedOrcaRuntimeHosts = list.filter((h) => h && h.id);
      }
      if (typeof window.api?.orcaProfiles?.list === "function") {
        const prof = await window.api.orcaProfiles.list().catch(() => null);
        const active = Array.isArray(prof?.profiles)
          ? prof.profiles.find((p) => p && p.id === prof.activeProfileId) || prof.profiles[0]
          : null;
        cachedOrcaCloudEmail = String(active?.cloud?.email || "").trim();
      }
      const bridge = await resolveOrcaRendererBridge();
      const st = bridge.mainStore?.getState?.();
      const natPerm = String(st?.settings?.nativeChatPermissionMode || st?.settings?.agentPermissionDefault || "").trim();
      if (!window.localStorage?.getItem(PERMISSION_STORAGE_KEY) && natPerm) {
        if (natPerm === "accept-edits" || natPerm === "auto") composerPermissionMode = "workspace-auto";
        else if (natPerm === "ask" || natPerm === "plan") composerPermissionMode = "read-only";
        else composerPermissionMode = "full-access";
      }
      const activeEnvId = String(st?.settings?.activeRuntimeEnvironmentId || st?.activeWorkspaceExecutionHostId || "").trim();
      if (!window.localStorage?.getItem(RUNTIME_TARGET_STORAGE_KEY) && activeEnvId && activeEnvId !== "local") {
        composerExecutionTarget = activeEnvId;
      }
    } catch {}
  }
  void refreshOrcaRuntimeAndPermissionState();

  function syncPermissionModeToOrcaStore(mode) {
    composerPermissionMode = mode;
    try {
      window.localStorage?.setItem(PERMISSION_STORAGE_KEY, mode);
    } catch {}
    const orcaVal = mode === "workspace-auto" ? "accept-edits" : mode === "read-only" ? "ask" : "full-access";
    void resolveOrcaRendererBridge().then((b) => {
      const st = b.mainStore?.getState?.();
      try {
        st?.updateSettings?.({
          nativeChatPermissionMode: orcaVal,
          agentPermissionDefault: orcaVal,
        });
      } catch {}
    });
  }

  function syncExecutionTargetToOrcaStore(targetId) {
    composerExecutionTarget = targetId || "local";
    try {
      window.localStorage?.setItem(RUNTIME_TARGET_STORAGE_KEY, composerExecutionTarget);
    } catch {}
    void resolveOrcaRendererBridge().then((b) => {
      const st = b.mainStore?.getState?.();
      const remoteEnvId =
        composerExecutionTarget === "local" || composerExecutionTarget === "cloud"
          ? null
          : composerExecutionTarget;
      try {
        st?.setActiveRuntimeEnvironmentPreference?.(remoteEnvId || "local");
      } catch {}
      try {
        st?.updateSettings?.({ activeRuntimeEnvironmentId: remoteEnvId });
      } catch {}
    });
  }

  function buildQuietRuntimeTargetSvg(isCloud) {
    if (isCloud) {
      return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.6 12.4h7.1a2.7 2.7 0 0 0 .3-5.38A3.8 3.8 0 0 0 4.7 5.8a2.9 2.9 0 0 0-.1 6.6z"/></svg>`;
    }
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.3" y="3" width="11.4" height="7.8" rx="1.4"/><path d="M1.4 12.8h13.2"/></svg>`;
  }

  function buildQuietPermissionShieldSvg() {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.9l5.1 2v3.8c0 3.2-2.1 5.6-5.1 6.5-3-0.9-5.1-3.3-5.1-6.5V3.9z"/></svg>`;
  }

  async function dispatchInPlaceInspectorTurn({
    act,
    sessKey,
    text = "",
    displayText = "",
    attachedItems = [],
    targetHarness,
    modelObj,
    effortObj,
    fastMode,
    stream,
    liveHud,
    sendBtn,
    stopBtn = null,
    ta,
    resolvedWorkspaceId = "",
    onTurnCountDelta,
    queueItemId = "",
  }) {
    const cleanText = String(text || "").trim();
    const cleanDisplayText = String(displayText || "").trim();
    const attBlock = formatAttachmentsPromptSection(attachedItems);
    const fullPrompt = [cleanText, attBlock].filter(Boolean).join("\n\n");
    const visibleUserBody = cleanDisplayText ? [cleanDisplayText, attBlock].filter(Boolean).join("\n\n") : fullPrompt;
    if (!fullPrompt) {
      ta?.focus();
      return false;
    }

    const placeholder = stream.querySelector('[data-empty-placeholder="1"]');
    if (placeholder) placeholder.remove();

    const curModel = modelObj || resolveCurrentVendorModel(targetHarness);
    const curEffort = effortObj || resolveCurrentVendorEffort(targetHarness);
    const curFast = typeof fastMode === "boolean" ? fastMode : isCurrentVendorFast(targetHarness);
    const requestId = `insp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (!Array.isArray(act.turns)) act.turns = [];
    const userTurnObj = {
      role: "user",
      body: visibleUserBody,
      ...(Array.isArray(attachedItems) && attachedItems.length > 0 ? { attachments: attachedItems } : {}),
      timestamp: new Date().toISOString(),
    };
    const assistantTurnObj = {
      role: "assistant",
      harness: targetHarness,
      modelLabel: curModel.label,
      thoughts: [],
      tools: [],
      checklist: [],
      focus: "",
      body: "",
      errorText: "",
      isThinkingOnly: true,
      timestamp: new Date().toISOString(),
    };
    act.turns.push(userTurnObj, assistantTurnObj);
    sessionPayloadCache.set(sessKey, act);

    const userEl = createTurnDomElement(userTurnObj, act, resolvedWorkspaceId, {
      isLatestTurn: false,
      isLiveRunning: false,
      turnIndex: act.turns.length - 2,
    });
    userEl.dataset.streamUserReqId = requestId;
    let assistantEl = createTurnDomElement(assistantTurnObj, act, resolvedWorkspaceId, {
      isLatestTurn: true,
      isLiveRunning: true,
      forceExpanded: true,
      turnIndex: act.turns.length - 1,
    });
    assistantEl.dataset.streamReqId = requestId;
    stream.insertBefore(userEl, liveHud);
    stream.insertBefore(assistantEl, liveHud);
    onTurnCountDelta?.(2);
    stream.scrollTop = stream.scrollHeight;

    let liveRefs = { stream, liveHud, sendBtn, stopBtn, ta, act, resolvedWorkspaceId, userEl, assistantEl };
    setInspectorSendBtnState(sendBtn, true, stopBtn);

    let streamFlushRaf = 0;
    let latestDonePhase = "";
    const flushStreamDomNow = () => {
      streamFlushRaf = 0;
      const curStream = liveRefs.stream;
      const isDoneNow = Boolean(latestDonePhase);
      if (curStream && curStream.isConnected) {
        if (liveRefs.liveHud && liveRefs.liveHud.isConnected) {
          populateLiveExecutionHud(
            liveRefs.liveHud,
            isDoneNow
              ? null
              : {
                  activityState: "running",
                  modelLabel: assistantTurnObj.modelLabel || curModel.label,
                  checklist: assistantTurnObj.checklist,
                  focus: assistantTurnObj.focus,
                  gitBranch: hubFocusedGitRadar?.branch || "",
                }
          );
        }
        const curEl =
          curStream.querySelector(`.mhh-ti-turn[data-stream-req-id="${requestId}"]`) ||
          (liveRefs.assistantEl?.parentElement === curStream ? liveRefs.assistantEl : null);
        const wasNearBottom = curStream.scrollHeight - curStream.scrollTop - curStream.clientHeight < 140;
        const oldCot = curEl?.querySelector(".mhh-ti-cot");
        const userToggled = oldCot?.dataset.userToggled === "1";
        const prevOpen = Boolean(oldCot && !oldCot.querySelector(".mhh-ti-cot-body")?.hidden);
        const nextEl = createTurnDomElement(
          assistantTurnObj,
          liveRefs.act || act,
          liveRefs.resolvedWorkspaceId || resolvedWorkspaceId,
          {
            isLatestTurn: true,
            isLiveRunning: !isDoneNow,
            turnIndex: Math.max(0, ((liveRefs.act || act)?.turns?.length || 1) - 1),
            ...(userToggled
              ? { forceExpanded: prevOpen }
              : { forceExpanded: !isDoneNow || (!assistantTurnObj.body && assistantTurnObj.thoughts.length > 0) }),
          }
        );
        nextEl.dataset.streamReqId = requestId;
        if (latestDonePhase === "error") {
          nextEl.dataset.turnTransientError = "1";
          const curUserEl =
            curStream.querySelector(`.mhh-ti-turn[data-stream-user-req-id="${requestId}"]`) || liveRefs.userEl;
          if (curUserEl) curUserEl.dataset.turnTransientError = "1";
        }
        if (userToggled) {
          const repCot = nextEl.querySelector(".mhh-ti-cot");
          if (repCot) repCot.dataset.userToggled = "1";
        }
        if (curEl && curEl.parentElement === curStream) {
          replaceTurnElementPreservingScroll(curStream, nextEl, curEl, {
            autoFollowStreamBottom: wasNearBottom,
            isLiveFrontier: !isDoneNow,
          });
        } else if (liveRefs.liveHud && liveRefs.liveHud.parentElement === curStream) {
          const prevSt = curStream.scrollTop;
          curStream.insertBefore(nextEl, liveRefs.liveHud);
          curStream.scrollTop = wasNearBottom ? curStream.scrollHeight : prevSt;
        }
        liveRefs.assistantEl = nextEl;
      }
    };

    const streamStartedAt = Date.now();
    const streamRecord = {
      requestId,
      sessKey,
      assistantTurnObj,
      startedAt: streamStartedAt,
      finished: false,
      rebindDom(nextRefs) {
        liveRefs = { ...liveRefs, ...nextRefs };
        setInspectorSendBtnState(liveRefs.sendBtn, !this.finished, liveRefs.stopBtn);
      },
      settleOrphaned() {
        if (this.finished) return;
        assistantTurnObj.isThinkingOnly = false;
        latestDonePhase = "done";
        if (streamFlushRaf) {
          window.cancelAnimationFrame(streamFlushRaf);
          streamFlushRaf = 0;
        }
        flushStreamDomNow();
        this.finished = true;
        activeInspectorStreamsBySessionKey.delete(sessKey);
        renderUnifiedSidebarTree();
        setInspectorSendBtnState(liveRefs.sendBtn, false, liveRefs.stopBtn);
        activeDemandOrchestratorRefresh?.();
        window.setTimeout(() => {
          requestActiveInspectorLiveSync({ immediate: true });
          void maybeAutoDrainSessionQueue(sessKey);
        }, 80);
      },
      applyPacket(pkt) {
        if (!pkt || this.finished) return;
        const phase = String(pkt.phase || "delta");
        const isDone = phase === "done" || phase === "error" || phase === "aborted";
        if (pkt.targetHarness) assistantTurnObj.harness = pkt.targetHarness;
        if (pkt.modelLabel) assistantTurnObj.modelLabel = pkt.modelLabel;
        const incomingThoughts = Array.isArray(pkt.thoughts) ? pkt.thoughts.filter(Boolean) : [];
        const incomingTools = Array.isArray(pkt.tools) ? pkt.tools.filter(Boolean) : [];
        const incomingChecklist = Array.isArray(pkt.checklist) ? pkt.checklist : [];
        const incomingBody = String(pkt.body || "");

        if (incomingThoughts.length > 0) {
          assistantTurnObj.thoughts = incomingThoughts;
        } else if (isDone && assistantTurnObj.thoughts.length === 0) {
          assistantTurnObj.thoughts = [];
        }
        if (incomingTools.length > 0 || !isDone) {
          assistantTurnObj.tools = incomingTools;
        }
        if (incomingChecklist.length > 0) {
          assistantTurnObj.checklist = incomingChecklist;
        }
        if (typeof pkt.focus === "string" && pkt.focus) {
          assistantTurnObj.focus = pkt.focus;
        }
        if (incomingBody) {
          assistantTurnObj.body = incomingBody;
        }
        if (phase === "error") {
          assistantTurnObj.errorText = String(pkt.error || L("\u6a21\u578b\u8c03\u7528\u5931\u8d25", "Agent execution failed"));
        } else if (phase === "aborted" && !assistantTurnObj.body) {
          assistantTurnObj.body = L("_(\u5df2\u505c\u6b62\u751f\u6210)_", "_(Generation stopped)_");
        }
        assistantTurnObj.isThinkingOnly = !isDone && !assistantTurnObj.body;

        if (isDone) {
          latestDonePhase = phase;
          if (streamFlushRaf) {
            window.cancelAnimationFrame(streamFlushRaf);
            streamFlushRaf = 0;
          }
          flushStreamDomNow();
          this.finished = true;
          activeInspectorStreamsBySessionKey.delete(sessKey);
          renderUnifiedSidebarTree();
          setInspectorSendBtnState(liveRefs.sendBtn, false, liveRefs.stopBtn);
          sessionPayloadCache.set(sessKey, liveRefs.act || act);
          if (queueItemId) {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "completeQueuedPrompt",
                sessionKey: sessKey,
                itemId: queueItemId,
                requestId,
                ok: phase !== "error",
                error: phase === "error" ? assistantTurnObj.errorText : "",
              },
              "sidebar"
            ).then((qRes) => {
              const qMsg = Array.isArray(qRes?.messages)
                ? qRes.messages.find((m) => m && m.type === "promptQueueUpdated")
                : null;
              if (qMsg?.queue) hubPromptQueuesBySessionKey[sessKey] = qMsg.queue;
              activeDemandOrchestratorRefresh?.();
              renderUnifiedSidebarTree();
              if (phase === "done") {
                void maybeAutoDrainSessionQueue(sessKey);
              }
            });
          } else if (phase === "done") {
            window.setTimeout(() => {
              void maybeAutoDrainSessionQueue(sessKey);
            }, 60);
          }
          if (phase === "done" && assistantTurnObj.body) {
            speakAssistantReplyNaturally(assistantTurnObj.body);
          } else if (phase === "error" && !queueItemId && cleanText && liveRefs.ta && !liveRefs.ta.value.trim()) {
            liveRefs.ta.value = cleanText;
            draftTextBySessionKey.set(sessKey, cleanText);
          }
          activeDemandOrchestratorRefresh?.();
          if (phase !== "error") {
            window.setTimeout(() => requestActiveInspectorLiveSync({ immediate: true }), 180);
          }
        } else if (!streamFlushRaf) {
          streamFlushRaf = window.requestAnimationFrame(flushStreamDomNow);
        }
      },
    };
    locallyAbortedSessionUntilByKey.delete(sessKey);
    activeInspectorStreamsBySessionKey.set(sessKey, streamRecord);
    renderUnifiedSidebarTree();

    try {
      const res = await invokeGatewayRpc(
        "hub.sidebarMessage",
        {
          type: "sendInspectorTurn",
          requestId,
          sourceHarness: act.harness,
          sessionId: act.sessionId,
          targetHarness,
          projectPath: resolveEffectiveSessionProjectPath(sessKey, act),
          projectName: act.projectName || "",
          title: act.title || "",
          filePath: act.filePath || "",
          prompt: fullPrompt,
          displayPrompt: visibleUserBody,
          modelId: curModel.id,
          thinkingEffort: curEffort.id,
          fastMode: curFast,
          permissionMode: composerPermissionMode,
        },
        "sidebar"
      );
      const startedMsg = Array.isArray(res?.messages)
        ? res.messages.find((m) => m && m.type === "inspectorTurnStarted")
        : null;
      if (startedMsg?.naturalMemoryMerge?.mergedCount > 0) {
        const nm = startedMsg.naturalMemoryMerge;
        const vList = Array.isArray(nm.vendors) && nm.vendors.length > 0 ? nm.vendors.join(" / ") : "cross-vendor";
        showTopToast(
          L(
            `\u2726 \u5df2\u5728\u5f53\u524d\u4f1a\u8bdd\u81ea\u52a8\u878d\u5408 ${nm.mergedCount} \u6761\u8de8\u6a21\u578b\u8bb0\u5fc6 (${vList})`,
            `\u2726 Auto-merged ${nm.mergedCount} cross-vendor memory context(s) (${vList})`
          )
        );
      }
      if (startedMsg?.naturalWorkflow?.stepCount > 0) {
        const nw = startedMsg.naturalWorkflow;
        showTopToast(
          L(
            `\u2726 \u5df2\u4ece\u5bf9\u8bdd\u81ea\u52a8\u7f16\u6392 ${nw.stepCount} \u6b65\u5de5\u4f5c\u6d41${nw.spawnedCount > 0 ? ` (\u5df2\u62c9\u8d77 ${nw.spawnedCount} \u4e2a\u5e76\u884c\u65b0\u4f1a\u8bdd)` : ""} \u00b7 \u5df2\u540c\u6b65\u81f3\u5de5\u4f5c\u533a\u677f`,
            `\u2726 Auto-orchestrated ${nw.stepCount}-step workflow${nw.spawnedCount > 0 ? ` (${nw.spawnedCount} parallel session spawned)` : ""} \u00b7 synced to Workspace Board`
          )
        );
        void refreshTopbarMeta(true);
      }
      if ((!res || !startedMsg || startedMsg.ok === false) && !streamRecord.finished) {
        streamRecord.applyPacket({
          requestId,
          sessionKey: sessKey,
          phase: "error",
          error:
            startedMsg?.error ||
            L(
              "\u672c\u5730\u5f15\u64ce\u8fde\u63a5\u6682\u672a\u5c31\u7eea\uff0c\u5df2\u4e3a\u60a8\u6062\u590d\u8f93\u5165\u8349\u7a3f",
              "Local Hub engine unavailable; your draft has been restored."
            ),
        });
      } else if (!streamRecord.finished) {
        // [ZH] 轻量状态轮询兜底：若网关热重启后旧 requestId 已结束或不存在（`!running && !snapshot`），自动释放孤儿锁并同步落盘历史，彻底杜绝会话永久卡在运行态
        // [EN] Fallback status poll with orphan-lock auto-healing when host restarts or turn expires (`!running && !snapshot`)
        let pollErrStreak = 0;
        const pollIfNeeded = async () => {
          if (disposed || streamRecord.finished) return;
          const sseHealthy = Boolean(es && es.readyState === 1);
          try {
            const pRes = await invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "pollInspectorTurn", requestId },
              "sidebar",
              { silent: true }
            );
            if (!pRes) {
              pollErrStreak += 1;
              if (pollErrStreak >= 12 && Date.now() - streamStartedAt > 12000) {
                streamRecord.settleOrphaned();
                return;
              }
            } else {
              pollErrStreak = 0;
              const stMsg = Array.isArray(pRes?.messages)
                ? pRes.messages.find((m) => m && m.type === "inspectorTurnStatus")
                : null;
              if (stMsg?.snapshot && !streamRecord.finished) {
                streamRecord.applyPacket(stMsg.snapshot);
                if (stMsg.running === false && !streamRecord.finished) {
                  streamRecord.settleOrphaned();
                  return;
                }
              } else if (stMsg && stMsg.running === false && !stMsg.snapshot && Date.now() - streamStartedAt > 2400) {
                streamRecord.settleOrphaned();
                return;
              }
            }
          } catch {
            pollErrStreak += 1;
          }
          if (!streamRecord.finished) {
            const nextDelay = pollErrStreak > 0 ? Math.min(2500, 350 * pollErrStreak) : sseHealthy ? 750 : 140;
            window.setTimeout(pollIfNeeded, nextDelay);
          }
        };
        window.setTimeout(pollIfNeeded, es && es.readyState === 1 ? 650 : 90);
      }
    } catch (err) {
      if (!streamRecord.finished) {
        streamRecord.applyPacket({
          requestId,
          sessionKey: sessKey,
          phase: "error",
          error: err?.message || String(err),
        });
      }
    }
    return true;
  }

  // [ZH] 在中栏渲染与原生 Orca 无缝融合的对话舞台（极简 38px 顶栏、会话内实时思维链 + 底部前沿进度 HUD、模型胶囊右侧素雅高级文件/记忆微触发器）
  // [EN] Render native-fused Center Conversation Stage (clean 38px header, in-session Chain-of-Thought + bottom frontier Live HUD, quiet-luxury composer actions)
  function renderConversationThreadInspector(act, resolvedWorkspaceId = "") {
    const prevKey = activeInspectedConversation
      ? `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`
      : "";
    const sessKey = `${act.harness}:${act.sessionId}`;
    if (prevKey && prevKey !== sessKey && (voiceRuntime.listening || voiceRuntime.duplex || voiceRuntime.speaking)) {
      stopVoiceCapture();
    }
    stopLiveInspectorTailTimer();
    mountSurfacesIntoOrcaDom();
    activeInspectedConversation = act;
    if (lastOpenSplitSpec && lastOpenSplitSpec.sessKey !== sessKey) {
      lastOpenSplitSpec = null;
    }
    if (Array.isArray(act.turns) && act.turns.length > 0) {
      sessionPayloadCache.set(sessKey, act);
    }
    if (modelEffortPopover.hidden) {
      globalChosenHarness = act.harness || globalChosenHarness || "antigravity";
      modelEffortState.vendor = globalChosenHarness;
    }

    hideTurnDiffHoverCard();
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

    const rightSbBtn = document.createElement("button");
    rightSbBtn.type = "button";
    rightSbBtn.className = "mhh-ti-right-sb-btn";
    rightSbBtn.setAttribute("aria-label", L("\u5207\u6362\u53f3\u4fa7\u8fb9\u680f", "Toggle Right Sidebar"));
    rightSbBtn.title = L("\u5c55\u5f00\u53f3\u4fa7\u8fb9\u680f", "Open Right Sidebar");
    rightSbBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2.5"/><line x1="15" y1="3" x2="15" y2="21"/></svg>`;
    rightSbBtn.hidden = true;
    rightSbBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void (async () => {
        const bridge = await resolveOrcaRendererBridge();
        const st = bridge.mainStore?.getState?.();
        if (st) {
          if (st.rightSidebarTab === "vault" || String(st.rightSidebarTab || "").includes("multi-harness-hub")) {
            st.setRightSidebarTab?.("explorer");
          }
          if (typeof st.toggleRightSidebar === "function") st.toggleRightSidebar();
          else st.setRightSidebarOpen?.(true);
        }
        await syncVaultCommandDeckVisibility();
      })();
    });
    activeHeaderRightSbBtn = rightSbBtn;
    void resolveOrcaRendererBridge().then((b) => {
      const st = b.mainStore?.getState?.();
      syncHeaderRightSidebarToggleUi(st ? Boolean(st.rightSidebarOpen) : Boolean(fallbackRightSidebarTab));
    });

    const nativeWorkspaceBtn = document.createElement("button");
    nativeWorkspaceBtn.type = "button";
    nativeWorkspaceBtn.className = "mhh-rtd-btn";
    nativeWorkspaceBtn.hidden = !launchedTabBySessionKey.has(sessKey);
    nativeWorkspaceBtn.textContent = L("\u539f\u751f\u6807\u7b7e ↗", "Native Tabs ↗");
    nativeWorkspaceBtn.title = L(
      "\u5207\u6362\u81f3 Orca \u539f\u751f\u7f16\u8f91\u5668 / \u7ec8\u7aef / \u6d4f\u89c8\u5668 / \u539f\u751f\u804a\u5929\u6807\u7b7e\u680f (Esc)",
      "Switch to native Orca Editor / Terminal / Browser / Chat tabs (Esc)"
    );
    nativeWorkspaceBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeThreadInspector({ reason: "user-explicit" });
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "mhh-top-esc";
    closeBtn.textContent = "✕";
    closeBtn.title = L("\u5173\u95ed\u5bf9\u8bdd\u89c6\u56fe (Esc)", "Close conversation view (Esc)");
    closeBtn.addEventListener("click", () => closeThreadInspector({ reason: "user-explicit" }));
    hdrActions.append(nativeWorkspaceBtn, rightSbBtn, closeBtn);
    hdr.append(titleWrap, hdrActions);
    threadInspector.appendChild(hdr);

    const workbench = document.createElement("div");
    workbench.className = "mhh-ti-workbench";
    const chatCol = document.createElement("div");
    chatCol.className = "mhh-ti-chat-col";
    const splitResizer = document.createElement("div");
    splitResizer.className = "mhh-ti-split-resizer";
    splitResizer.hidden = true;
    const splitPane = document.createElement("aside");
    splitPane.className = "mhh-ti-split-pane";
    splitPane.hidden = true;

    splitResizer.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      const wbRect = workbench.getBoundingClientRect();
      if (wbRect.width < 300) return;
      const onMove = (me) => {
        const rightWidthPct = Math.min(64, Math.max(30, ((wbRect.right - me.clientX) / wbRect.width) * 100));
        workbench.style.setProperty("--mhh-ti-split-width", `${rightWidthPct.toFixed(1)}%`);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    const closeSplitViewer = () => {
      lastOpenSplitSpec = null;
      writePersistedStageState({ splitFilePath: "" });
      splitResizer.hidden = true;
      splitPane.hidden = true;
      splitPane.replaceChildren();
    };
    activeCloseSplitFileFn = closeSplitViewer;
    activeIsSplitOpenFn = () => !splitPane.hidden;

    activeOpenSplitFileFn = async ({
      filePath: targetFp,
      lineHint = 0,
      lineEndHint = 0,
      label = "",
      repoRoot = "",
      workspaceId = "",
      meta = null,
      mode = "file",
      gitStatus = "",
      diffData = null,
      autoEdit = false,
    }) => {
      lastOpenSplitSpec = {
        sessKey,
        filePath: targetFp,
        lineHint,
        lineEndHint,
        label,
        repoRoot,
        workspaceId,
        meta,
        mode,
        gitStatus,
      };
      writePersistedStageState({
        sessionKey: sessKey,
        splitFilePath: targetFp,
        splitMode: mode || "file",
        splitLineHint: Number(lineHint) || 0,
        centerMode: "inspector",
      });
      const typeMeta = inferClientFileTypeMeta(targetFp, meta);
      const baseName = targetFp.split("/").pop() || label || "File";
      const isMd = /\.mdx?$/i.test(targetFp);

      splitPane.replaceChildren();
      const shdr = document.createElement("div");
      shdr.className = "mhh-ti-split-hdr";
      const stitle = document.createElement("div");
      stitle.className = "mhh-ti-split-title";
      stitle.appendChild(buildFileTypeBadgeNode(targetFp));
      const sname = document.createElement("span");
      sname.className = "mhh-ti-split-name";
      sname.textContent = mode === "diff" ? `${L("\u53d8\u66f4", "Diff")} · ${baseName}` : baseName;
      sname.title = targetFp;
      stitle.appendChild(sname);
      if (lineHint > 0) {
        const lpill = document.createElement("span");
        lpill.className = "mhh-ti-split-line-pill";
        lpill.textContent = lineEndHint > lineHint ? `L${lineHint}-${lineEndHint}` : `L${lineHint}`;
        stitle.appendChild(lpill);
      }

      const sacts = document.createElement("div");
      sacts.className = "mhh-ti-split-acts";
      let mdToggleBtn = null;
      if (isMd && mode !== "diff") {
        mdToggleBtn = document.createElement("button");
        mdToggleBtn.type = "button";
        mdToggleBtn.className = "mhh-rtd-btn";
        mdToggleBtn.textContent = L("\u6e90\u7801", "Source");
        sacts.appendChild(mdToggleBtn);
      }
      let inlineEditBtn = null;
      if (!typeMeta.isImage && mode !== "diff") {
        inlineEditBtn = document.createElement("button");
        inlineEditBtn.type = "button";
        inlineEditBtn.className = "mhh-rtd-btn";
        inlineEditBtn.textContent = L("\u270e \u7f16\u8f91", "\u270e Edit");
        inlineEditBtn.title = L("\u539f\u5730\u7f16\u8f91\u5e76\u4fdd\u5b58 (\u2318S)", "Edit inline & save (\u2318S)");
        sacts.appendChild(inlineEditBtn);
      }
      const openFullBtn = document.createElement("button");
      openFullBtn.type = "button";
      openFullBtn.className = "mhh-rtd-btn";
      openFullBtn.textContent = L("\u7f16\u8f91\u5668 ↗", "Editor ↗");
      openFullBtn.title = L("\u5728 Orca \u5b8c\u6574\u7f16\u8f91\u5668\u6807\u7b7e\u9875\u4e2d\u6253\u5f00", "Open in full Orca Editor tab");
      openFullBtn.addEventListener("click", () => {
        void openRealFileInOrca({
          filePath: targetFp,
          repoRoot: repoRoot || act.projectPath || "",
          workspaceId: workspaceId || resolvedWorkspaceId || act.workspaceId || "",
          syncExplorer: true,
        });
      });
      const sclose = document.createElement("button");
      sclose.type = "button";
      sclose.className = "mhh-rtd-btn";
      sclose.textContent = "✕";
      sclose.title = L("\u5173\u95ed\u5206\u5c4f (Esc)", "Close split view (Esc)");
      sclose.addEventListener("click", closeSplitViewer);
      sacts.append(openFullBtn, sclose);
      shdr.append(stitle, sacts);

      const sbody = document.createElement("div");
      sbody.className = "mhh-ti-split-body";
      splitPane.append(shdr, sbody);
      splitResizer.hidden = false;
      splitPane.hidden = false;

      const isRichDocSplit = /\.(?:pptx|docx|xlsx|pdf|odp|odt|ods|rtf|doc|pages|key|numbers)$/i.test(targetFp);
      if (mode === "diff" || isRichDocSplit) {
        sbody.style.display = "flex";
        sbody.style.flexDirection = "column";
        sbody.style.padding = "0";
        sbody.style.overflow = "hidden";
        let resolvedDiff = diffData;
        if (!resolvedDiff) {
          try {
            const q = new URLSearchParams({
              token: TOKEN,
              path: targetFp,
              repoRoot: repoRoot || act.projectPath || "",
              gitStatus: gitStatus || "",
            });
            const resp = await fetch(`${ORIGIN}/universal-diff?${q.toString()}`);
            if (resp.ok) resolvedDiff = await resp.json();
          } catch {}
        }
        renderUniversalDiffMount(sbody, resolvedDiff, {
          filePath: targetFp,
          repoRoot: repoRoot || act.projectPath || "",
          gitStatus,
          workspaceId: workspaceId || resolvedWorkspaceId || act.workspaceId || "",
          isSplit: true,
        });
        return true;
      }

      if (typeMeta.isImage) {
        sbody.style.padding = "14px";
        const stage = document.createElement("div");
        stage.className = "mhh-top-img-stage";
        const img = document.createElement("img");
        img.alt = baseName;
        bindResilientLocalImage(img, targetFp, "");
        stage.appendChild(img);
        sbody.appendChild(stage);
        return true;
      }

      try {
        const resp = await fetch(
          `${ORIGIN}/local-file?kind=text&token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent(targetFp)}`
        );
        const data = resp.ok ? await resp.json() : null;
        let textContent = data?.ok ? String(data.body || "") : L("(\u65e0\u6cd5\u8bfb\u53d6\u6587\u4ef6\u5185\u5bb9)", "(Unable to read file)");

        const codeLang = inferEditorLanguage(targetFp);
        let isEditingInline = false;
        const renderInlineEditor = () => {
          isEditingInline = true;
          sbody.classList.remove("is-markdown");
          sbody.replaceChildren();
          if (inlineEditBtn) inlineEditBtn.textContent = L("\ud83d\udcbe \u4fdd\u5b58 \u2318S", "\ud83d\udcbe Save \u2318S");
          const edTa = document.createElement("textarea");
          edTa.className = "mhh-ti-split-editor-ta";
          edTa.spellcheck = false;
          edTa.value = textContent;
          const saveNow = async () => {
            try {
              const sv = await fetch(`${ORIGIN}/save-local-file`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
                body: JSON.stringify({ path: targetFp, content: edTa.value }),
              });
              const svJson = sv.ok ? await sv.json() : null;
              if (svJson?.ok) {
                textContent = edTa.value;
                showTopToast(L(`\u5df2\u4fdd\u5b58 ${baseName}`, `Saved ${baseName}`));
              } else {
                showTopToast(L(`\u4fdd\u5b58\u5931\u8d25: ${svJson?.error || ""}`, `Save failed: ${svJson?.error || ""}`));
              }
            } catch (err) {
              showTopToast(L(`\u4fdd\u5b58\u5931\u8d25: ${String(err)}`, `Save failed: ${String(err)}`));
            }
          };
          edTa.addEventListener("keydown", (kev) => {
            if ((kev.metaKey || kev.ctrlKey) && String(kev.code || "").toLowerCase() === "keys") {
              kev.preventDefault();
              kev.stopPropagation();
              void saveNow();
            }
          });
          edTa.__mhhSaveNow = saveNow;
          sbody.appendChild(edTa);
          requestAnimationFrame(() => {
            edTa.focus();
            if (lineHint > 0) {
              const linesArr = textContent.split("\n");
              const targetIdx = Math.max(0, Math.min(linesArr.length - 1, lineHint - 1));
              let charPos = 0;
              for (let i = 0; i < targetIdx; i++) charPos += linesArr[i].length + 1;
              edTa.setSelectionRange(charPos, charPos + (linesArr[targetIdx]?.length || 0));
              const approxLineHeight = 19;
              edTa.scrollTop = Math.max(0, (targetIdx - 5) * approxLineHeight);
            }
          });
        };

        const renderCodeLines = () => {
          isEditingInline = false;
          if (inlineEditBtn) inlineEditBtn.textContent = L("\u270e \u7f16\u8f91", "\u270e Edit");
          sbody.classList.remove("is-markdown");
          sbody.replaceChildren();
          const linesTokens = tokenizeCodeBlockByLines(textContent, codeLang);
          const endLn = Math.max(lineHint, lineEndHint || lineHint);
          let firstTargetEl = null;
          const frag = document.createDocumentFragment();
          for (let i = 0; i < linesTokens.length; i++) {
            const ln = i + 1;
            const row = document.createElement("div");
            const hit = lineHint > 0 && ln >= lineHint && ln <= endLn;
            row.className = `mhh-ti-split-code-line${hit ? " is-target-line" : ""}`;
            const num = document.createElement("span");
            num.className = "mhh-ti-split-ln";
            num.textContent = String(ln);
            const code = document.createElement("span");
            code.className = "mhh-ti-split-code-txt";
            appendTokensIntoElement(code, linesTokens[i]);
            row.append(num, code);
            if (hit && !firstTargetEl) firstTargetEl = row;
            frag.appendChild(row);
          }
          sbody.appendChild(frag);
          if (firstTargetEl) {
            requestAnimationFrame(() => {
              firstTargetEl.scrollIntoView({ block: "center" });
            });
          }
        };

        if (inlineEditBtn && !data?.truncated) {
          inlineEditBtn.addEventListener("click", () => {
            const existingTa = sbody.querySelector(".mhh-ti-split-editor-ta");
            if (isEditingInline && existingTa?.__mhhSaveNow) {
              void existingTa.__mhhSaveNow().then(() => renderCodeLines());
            } else {
              renderInlineEditor();
            }
          });
        }

        if (autoEdit && !data?.truncated) {
          renderInlineEditor();
        } else if (isMd && lineHint <= 0) {
          let showingSource = false;
          const renderMdReader = () => {
            sbody.classList.add("is-markdown");
            sbody.replaceChildren();
            sbody.appendChild(
              buildFormattedTurnFragment(
                textContent,
                repoRoot || act.projectPath || "",
                workspaceId || resolvedWorkspaceId || act.workspaceId || "",
                act.files || []
              )
            );
          };
          renderMdReader();
          mdToggleBtn?.addEventListener("click", () => {
            showingSource = !showingSource;
            if (showingSource) {
              renderCodeLines();
              mdToggleBtn.textContent = L("\u9605\u8bfb", "Reader");
            } else {
              renderMdReader();
              mdToggleBtn.textContent = L("\u6e90\u7801", "Source");
            }
          });
        } else {
          renderCodeLines();
          if (isMd && mdToggleBtn) {
            let showingSource = true;
            mdToggleBtn.textContent = L("\u9605\u8bfb", "Reader");
            mdToggleBtn.addEventListener("click", () => {
              showingSource = !showingSource;
              if (showingSource) {
                renderCodeLines();
                mdToggleBtn.textContent = L("\u9605\u8bfb", "Reader");
              } else {
                sbody.classList.add("is-markdown");
                sbody.replaceChildren();
                sbody.appendChild(
                  buildFormattedTurnFragment(
                    textContent,
                    repoRoot || act.projectPath || "",
                    workspaceId || resolvedWorkspaceId || act.workspaceId || "",
                    act.files || []
                  )
                );
                mdToggleBtn.textContent = L("\u6e90\u7801", "Source");
              }
            });
          }
        }
        return true;
      } catch {
        return false;
      }
    };

    const stream = document.createElement("div");
    stream.className = "mhh-ti-stream";
    const isLiveRunningNow = act.liveTelemetry?.activityState === "running";
    let renderedTurnCount = 0;
    const turns = Array.isArray(act.turns) ? act.turns : [];
    if (turns.length === 0) {
      const empty = document.createElement("div");
      empty.className = "mhh-ti-turn";
      empty.dataset.emptyPlaceholder = "1";
      const bub = document.createElement("div");
      bub.className = "mhh-ti-bubble";
      bub.textContent =
        act.summary ||
        L(
          "\u5bf9\u8bdd\u5df2\u5c31\u7eea\uff0c\u53ef\u5c06\u6587\u4ef6\u6216\u6587\u4ef6\u5939\u62d6\u5165\u7a97\u53e3\u4efb\u610f\u4f4d\u7f6e\uff0c\u6216\u5728\u4e0b\u65b9\u7ee7\u7eed\u63d0\u95ee\u3002",
          "Conversation loaded. Drop files or folders anywhere in this window, or type below to continue."
        );
      empty.appendChild(bub);
      stream.appendChild(empty);
    } else {
      turns.forEach((t, idx) => {
        stream.appendChild(
          createTurnDomElement(t, act, resolvedWorkspaceId, {
            isLatestTurn: idx === turns.length - 1,
            isLiveRunning: isLiveRunningNow,
            turnIndex: idx,
          })
        );
      });
      renderedTurnCount = turns.length;
    }

    // [ZH] 截图 3 实时执行进度 HUD 置于会话消息流最底部（实时思维链正下方、截图 5 输入框正上方），始终紧随推理前沿
    // [EN] Position Live Execution HUD inside `.mhh-ti-stream` as its bottom frontier sentinel right below the latest Chain-of-Thought & above the composer
    const liveHud = document.createElement("div");
    liveHud.className = "mhh-ti-live-hud";
    populateLiveExecutionHud(liveHud, resolveEffectiveLiveTelemetry(act));
    stream.appendChild(liveHud);
    chatCol.appendChild(stream);

    // [ZH] 极简输入框：仅保留左下角单一 `+`（添加文件或文件夹）与右下角发送按钮；模型切换器直接位于 Orca 最底部原生状态栏
    // [EN] Minimalist composer: single `+` attachment button on bottom-left, clean Send button on bottom-right; vendor icons live in Orca status bar
    let chosenHarness = globalChosenHarness;
    const composer = document.createElement("div");
    composer.className = "mhh-ti-composer";

    const card = document.createElement("div");
    card.className = "mhh-ti-card";

    const attWrap = document.createElement("div");
    attWrap.className = "mhh-ti-attachments";
    attWrap.hidden = true;

    const ta = document.createElement("textarea");
    ta.className = "mhh-ti-textarea";
    ta.rows = 1;
    ta.value = draftTextBySessionKey.get(sessKey) || "";

    const mentionPop = document.createElement("div");
    mentionPop.className = "mhh-ti-mention-pop";
    mentionPop.hidden = true;

    const plusMenu = document.createElement("div");
    plusMenu.className = "mhh-ti-plus-menu";
    plusMenu.hidden = true;

    const cardBar = document.createElement("div");
    cardBar.className = "mhh-ti-card-bar";

    const toolsLeft = document.createElement("div");
    toolsLeft.className = "mhh-ti-tools-left";

    const hiddenFileInput = document.createElement("input");
    hiddenFileInput.type = "file";
    hiddenFileInput.multiple = true;
    hiddenFileInput.hidden = true;
    let taIsComposing = false;
    let lastKnownTaSelection = { start: ta.value.length, end: ta.value.length };
    const recordTaSelection = () => {
      if (typeof ta.selectionStart === "number" && typeof ta.selectionEnd === "number") {
        lastKnownTaSelection = { start: ta.selectionStart, end: ta.selectionEnd };
      }
    };
    ta.addEventListener("compositionstart", () => {
      taIsComposing = true;
    });
    ta.addEventListener("compositionend", () => {
      taIsComposing = false;
      recordTaSelection();
    });
    ta.addEventListener("keyup", recordTaSelection);
    ta.addEventListener("click", recordTaSelection);
    ta.addEventListener("select", recordTaSelection);
    ta.addEventListener("blur", recordTaSelection);

    // 挂载附件时不打断正在进行的打字与中文输入法组合：若输入框已聚焦则零焦点扰动，若从文件选择器返回则精准恢复原光标位置
    const restoreTextareaFocusNonDisruptive = () => {
      if (taIsComposing || document.activeElement === ta) return;
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        activeEl !== document.body &&
        (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable)
      ) {
        return;
      }
      try {
        ta.focus({ preventScroll: true });
        const maxLen = ta.value.length;
        const s = Math.min(maxLen, Math.max(0, lastKnownTaSelection.start));
        const e = Math.min(maxLen, Math.max(s, lastKnownTaSelection.end));
        ta.setSelectionRange(s, e);
      } catch {}
    };

    const pwcSuggestBar = document.createElement("div");
    pwcSuggestBar.className = "mhh-pwc-suggest-bar";
    pwcSuggestBar.hidden = true;
    const syncPwcSuggestBar = () => {
      const attList = pendingAttachmentsBySessionKey.get(sessKey) || [];
      const intent = detectClientPaperIntent(ta.value, attList);
      if (!intent) {
        pwcSuggestBar.hidden = true;
        pwcSuggestBar.replaceChildren();
        return;
      }
      pwcSuggestBar.hidden = false;
      pwcSuggestBar.replaceChildren();
      const lbl = document.createElement("span");
      lbl.style.overflow = "hidden";
      lbl.style.textOverflow = "ellipsis";
      lbl.style.whiteSpace = "nowrap";
      lbl.textContent = `\u2726 ${L("\u8bc6\u522b\u5230\u8bba\u6587\u5b66\u4e60\u9700\u6c42", "Paper study detected")}${intent.query ? ` \u00b7 ${intent.query.slice(0, 42)}` : ""}`;
      const goBtn = document.createElement("button");
      goBtn.type = "button";
      goBtn.className = "mhh-pwc-go-btn";
      goBtn.dataset.action = "launch-papers-with-code";
      goBtn.textContent = L("\u8054\u52a8 Papers with Code \u95ed\u73af\u5bfc\u8bfb \u2197", "Open Papers with Code & Guided Study \u2197");
      goBtn.title = L(
        "\u5728\u4e2d\u680f\u6253\u5f00 https://paperswithcode.co \u5e76\u7531\u5f53\u524d\u6a21\u578b\u81ea\u52a8\u53d1\u9001\u7ed3\u6784\u5316\u5e26\u8bfb\u63d0\u793a\u8bcd",
        "Open https://paperswithcode.co in Center Workspace and auto-send structured guided study prompt"
      );
      goBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const userNote = ta.value.trim();
        void launchPapersWithCodeClosedLoop({
          query: intent.query,
          title: intent.title,
          userPrompt: userNote,
          attachmentPaths: intent.attachmentPaths,
          autoSend: true,
        });
      });
      pwcSuggestBar.append(lbl, goBtn);
    };

    hiddenFileInput.addEventListener("change", () => {
      void (async () => {
        const raw = [];
        for (const f of Array.from(hiddenFileInput.files || [])) {
          let fp = "";
          try {
            fp = window.api?.fs?.getPathForFile?.(f) || "";
          } catch {}
          if (!fp && typeof f.path === "string") fp = f.path;
          const dataUrl = await readImageBlobAsDataUrl(f);
          if (fp) {
            raw.push({ path: fp, name: f.name, size: Number(f.size) || 0, ...(dataUrl ? { dataUrl } : {}) });
          } else if (dataUrl) {
            try {
              const resp = await fetch(`${ORIGIN}/clipboard-attachment`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
                body: JSON.stringify({
                  dataUrl,
                  fileName: f.name || "uploaded-image",
                  mimeType: f.type || "image/png",
                }),
              });
              if (resp.ok) {
                const info = await resp.json();
                if (info?.ok && info.path) raw.push({ ...info, dataUrl });
              }
            } catch {}
          }
        }
        hiddenFileInput.value = "";
        if (!raw.length) return;
        const items = await normalizeAttachmentPaths(raw);
        addAttachmentsForSession(sessKey, items);
        renderAttachmentsUi();
        restoreTextareaFocusNonDisruptive();
      })();
    });

    const triggerPickFiles = async () => {
      plusMenu.hidden = true;
      if (typeof window.api?.shell?.pickAttachments === "function") {
        try {
          const picked = await window.api.shell.pickAttachments();
          const arr = Array.isArray(picked)
            ? picked
            : Array.isArray(picked?.filePaths)
              ? picked.filePaths
              : Array.isArray(picked?.attachments)
                ? picked.attachments
                : [];
          if (arr.length > 0) {
            const items = await normalizeAttachmentPaths(arr);
            addAttachmentsForSession(sessKey, items);
            renderAttachmentsUi();
            restoreTextareaFocusNonDisruptive();
          }
          return;
        } catch {}
      }
      hiddenFileInput.click();
    };

    const triggerPickFolder = async () => {
      plusMenu.hidden = true;
      if (typeof window.api?.shell?.pickDirectory === "function") {
        try {
          const picked = await window.api.shell.pickDirectory();
          const dirPath =
            typeof picked === "string"
              ? picked
              : picked?.path || picked?.directoryPath || picked?.filePaths?.[0] || "";
          if (dirPath) {
            const items = await normalizeAttachmentPaths([{ path: dirPath, isDirectory: true }]);
            addAttachmentsForSession(sessKey, items);
            renderAttachmentsUi();
            restoreTextareaFocusNonDisruptive();
          }
          return;
        } catch {}
      }
      if (act.projectPath) {
        const items = await normalizeAttachmentPaths([{ path: act.projectPath, isDirectory: true }]);
        addAttachmentsForSession(sessKey, items);
        renderAttachmentsUi();
        restoreTextareaFocusNonDisruptive();
      }
    };

    const optFiles = document.createElement("button");
    optFiles.type = "button";
    optFiles.className = "mhh-ti-plus-opt";
    optFiles.innerHTML = `${buildFileSvg()}<span>${L("\u6dfb\u52a0\u6587\u4ef6\u2026", "Attach Files…")}</span>`;
    optFiles.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void triggerPickFiles();
    });

    const optFolder = document.createElement("button");
    optFolder.type = "button";
    optFolder.className = "mhh-ti-plus-opt";
    optFolder.innerHTML = `${buildFolderSvg()}<span>${L("\u6dfb\u52a0\u6587\u4ef6\u5939\u2026", "Attach Folder…")}</span>`;
    optFolder.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void triggerPickFolder();
    });
    plusMenu.append(optFiles, optFolder);

    const addPlusBtn = document.createElement("button");
    addPlusBtn.type = "button";
    addPlusBtn.className = "mhh-ti-tool-btn mhh-ti-attach-plus";
    addPlusBtn.dataset.composerAction = "attach-files";
    addPlusBtn.title = L("\u6dfb\u52a0\u6587\u4ef6\u6216\u6587\u4ef6\u5939\uff08\u6216\u76f4\u63a5\u62d6\u5165\u7a97\u53e3\u4efb\u610f\u4f4d\u7f6e\uff09", "Add files or folders (+ or drag anywhere into chat)");
    addPlusBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
    addPlusBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeModelEffortPopover();
      plusMenu.hidden = !plusMenu.hidden;
    });

    // Screenshot 2 位置统一圆角模型 + 思考强度 + 同会话跨厂商接续看板入口
    const modelEffortBtn = document.createElement("button");
    modelEffortBtn.type = "button";
    modelEffortBtn.className = "mhh-composer-model-pill";
    modelEffortBtn.dataset.composerAction = "model-effort-picker";
    modelEffortBtn.title = L(
      "\u5207\u6362\u6a21\u578b\u5382\u5546\u3001\u63a8\u7406\u601d\u8003\u5f3a\u5ea6\uff0c\u6216\u7531\u53e6\u4e00\u5bb6\u6a21\u578b\u5728\u5f53\u524d\u4f1a\u8bdd\u63a5\u7eed\u5bf9\u8bdd",
      "Switch vendor, model, thinking effort, or continue this conversation with another agent"
    );
    modelEffortBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      plusMenu.hidden = true;
      toggleModelEffortPopover(modelEffortBtn, {
        mode: "inspector",
        sourceVendor: act.harness,
        act,
        onTriggerContinuation: (targetV) => {
          chosenHarness = targetV;
          refreshComposerTargetUi();
          submitComposer();
        },
      });
    });

    // Muted-gray contextual session & runtime controls placed cleanly at the bottom of the composer card
    const isUuidSegment = (seg) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(seg || ""));
    const isGeneratedSessionStorePath = (p) =>
      /\/(?:\.gemini\/antigravity\/brain|\.claude\/projects|\.codex\/sessions|\.multi-harness-hub)\//i.test(
        normalizePosix(p)
      );
    const deriveSessionFilesDisplayLabel = (filesArr, projPath) => {
      const paths = (Array.isArray(filesArr) ? filesArr : [])
        .map((f) => normalizePosix(typeof f === "string" ? f : f?.path || ""))
        .filter(Boolean);
      if (paths.length === 0) {
        const fallbackProj = normalizePosix(projPath || "").split("/").filter(Boolean).pop() || "";
        return fallbackProj && !isUuidSegment(fallbackProj) ? fallbackProj : "";
      }
      const diskFiles = paths.filter((p) => !isGeneratedSessionStorePath(p));
      if (diskFiles.length > 0) {
        const dirSegLists = diskFiles
          .map((p) => p.split("/").slice(0, -1).filter(Boolean))
          .filter((segs) => segs.length > 0);
        if (dirSegLists.length > 0) {
          let common = [...dirSegLists[0]];
          for (let i = 1; i < dirSegLists.length; i++) {
            const cur = dirSegLists[i];
            let k = 0;
            while (k < common.length && k < cur.length && common[k].toLowerCase() === cur[k].toLowerCase()) {
              k++;
            }
            common = common.slice(0, k);
          }
          while (common.length > 0 && (isUuidSegment(common[common.length - 1]) || common[common.length - 1].startsWith("."))) {
            common.pop();
          }
          const commonFolder = common[common.length - 1] || "";
          if (commonFolder && commonFolder.toLowerCase() !== "users" && commonFolder.toLowerCase() !== "home") {
            return commonFolder;
          }
        }
        const projFolder = normalizePosix(projPath || "").split("/").filter(Boolean).pop() || "";
        if (projFolder && !isUuidSegment(projFolder)) return projFolder;
      }
      if (paths.length === 1) {
        const singleBase = paths[0].split("/").pop() || "";
        if (singleBase && !isUuidSegment(singleBase) && singleBase.length <= 22) {
          return singleBase;
        }
      }
      const exts = paths.map((p) => (p.split(".").pop() || "").toLowerCase());
      if (exts.every((e) => ["md", "mdx", "pdf", "txt", "doc", "docx"].includes(e))) {
        return L("\u751f\u6210\u6587\u6863", "Generated Docs");
      }
      if (exts.every((e) => ["html", "htm", "png", "jpg", "jpeg", "webp", "svg"].includes(e))) {
        return L("\u751f\u6210\u89c6\u56fe", "Generated Views");
      }
      return L("\u4f1a\u8bdd\u4ea7\u51fa", "Session Outputs");
    };

    const quietSep = document.createElement("span");
    quietSep.className = "mhh-ti-quiet-sep";
    quietSep.setAttribute("aria-hidden", "true");

    // Top-of-Composer Floating Context Strip: Worktree Selector + Local/Cloud Execution Target
    const cardTopStrip = document.createElement("div");
    cardTopStrip.className = "mhh-ti-card-top-strip";

    const worktreeTopBtn = document.createElement("button");
    worktreeTopBtn.type = "button";
    worktreeTopBtn.className = "mhh-ti-top-pill";
    worktreeTopBtn.dataset.composerAction = "worktree-picker";

    const cleanBranchLabel = (rawBr = "") =>
      String(rawBr || "")
        .trim()
        .replace(/^refs\/heads\//i, "")
        .replace(/^refs\/remotes\//i, "");

    const collectAvailableWorktreesForComposer = async () => {
      const activePath = normalizePosix(sessionWorktreeOverrideByKey.get(sessKey) || act.projectPath || "");
      const normActive = activePath.toLowerCase();
      const matchedProj =
        hubProjectsMeta.find((p) => p?.path && normalizePosix(p.path).toLowerCase() === normActive) ||
        hubProjectsMeta.find(
          (p) =>
            p?.repoFamilyRoot &&
            activePath &&
            normActive.startsWith(normalizePosix(p.repoFamilyRoot).toLowerCase())
        ) ||
        null;
      const familyRoot = normalizePosix(matchedProj?.repoFamilyRoot || activePath).toLowerCase();
      const repoId = String(matchedProj?.orcaRepoId || "");
      const seenPaths = new Set();
      const entries = [];
      const pushWt = (wtPath, branch = "", displayName = "", orcaWtId = "", isWorktree = false) => {
        const cleanP = normalizePosix(wtPath);
        if (!cleanP) return;
        const lowP = cleanP.toLowerCase();
        if (seenPaths.has(lowP)) return;
        seenPaths.add(lowP);
        entries.push({
          path: cleanP,
          branch: cleanBranchLabel(branch),
          name: displayName || cleanP.split("/").pop() || cleanP,
          orcaWtId: orcaWtId || "",
          isWorktree: Boolean(isWorktree),
        });
      };

      try {
        const bridge = await resolveOrcaRendererBridge();
        const st = bridge.mainStore?.getState?.();
        if (st?.worktreesByRepo) {
          for (const [rid, list] of Object.entries(st.worktreesByRepo)) {
            for (const w of Array.isArray(list) ? list : []) {
              if (!w?.path) continue;
              const lowW = normalizePosix(w.path).toLowerCase();
              const belongs =
                (repoId && rid === repoId) ||
                (familyRoot && (lowW === familyRoot || lowW.startsWith(familyRoot + "-") || lowW.startsWith(familyRoot + "/"))) ||
                !activePath;
              if (belongs) {
                pushWt(w.path, w.branch || "", w.displayName || w.name || "", w.id || "", lowW !== familyRoot);
              }
            }
          }
        }
      } catch {}

      for (const p of hubProjectsMeta) {
        if (!p?.path) continue;
        const lowP = normalizePosix(p.path).toLowerCase();
        const lowFam = normalizePosix(p.repoFamilyRoot || "").toLowerCase();
        const belongs =
          (repoId && p.orcaRepoId === repoId) ||
          (familyRoot && (lowP === familyRoot || lowFam === familyRoot)) ||
          !activePath;
        if (belongs) {
          pushWt(p.path, p.branch || "", p.name || "", "", Boolean(p.isGitWorktree));
          for (const gw of Array.isArray(p.worktrees) ? p.worktrees : []) {
            if (gw?.path) pushWt(gw.path, gw.branch || "", gw.branch || gw.path.split("/").pop(), "", !gw.isMain);
          }
        }
      }

      if (activePath && entries.length === 0) {
        pushWt(
          activePath,
          matchedProj?.branch || hubFocusedGitRadar?.branch || "",
          act.projectName || activePath.split("/").pop(),
          "",
          Boolean(matchedProj?.isGitWorktree)
        );
      }
      return { activePath, familyRoot, repoId, entries };
    };

    const syncWorktreeTopBtn = () => {
      const curPath = normalizePosix(sessionWorktreeOverrideByKey.get(sessKey) || act.projectPath || "");
      if (curPath && act.projectPath !== curPath) {
        act.projectPath = curPath;
      }
      const lowCur = curPath.toLowerCase();
      const hitProj = curPath
        ? hubProjectsMeta.find((p) => p?.path && normalizePosix(p.path).toLowerCase() === lowCur)
        : null;
      const br = cleanBranchLabel(hitProj?.branch || (lowCur === normalizePosix(hubFocusedProjectPath).toLowerCase() ? hubFocusedGitRadar?.branch : "") || "");
      const folderName = hitProj?.name || (curPath ? curPath.split("/").pop() : "");
      const isLinkedWt = Boolean(
        hitProj?.isGitWorktree ||
          (hitProj?.repoFamilyRoot && normalizePosix(hitProj.repoFamilyRoot).toLowerCase() !== lowCur)
      );
      worktreeTopBtn.classList.toggle("is-worktree-linked", isLinkedWt);
      const pillText = !curPath
        ? L("\u9009\u62e9 Worktree", "Select Worktree")
        : br && folderName && br.toLowerCase() !== folderName.toLowerCase()
          ? `${folderName} \u00b7 ${br}`
          : br || folderName;
      worktreeTopBtn.replaceChildren();
      worktreeTopBtn.insertAdjacentHTML("beforeend", buildWorktreeBranchSvg());
      const wtSpan = document.createElement("span");
      wtSpan.textContent = pillText;
      const wtCaret = document.createElement("span");
      wtCaret.className = "mhh-ti-quiet-caret";
      wtCaret.textContent = "\u25be";
      worktreeTopBtn.append(wtSpan, wtCaret);
      worktreeTopBtn.title = curPath
        ? L(
            `\u5f53\u524d\u5de5\u4f5c\u6811: ${pillText}\n${curPath}\n\u70b9\u51fb\u5207\u6362\u6216\u65b0\u5efa Git Worktree`,
            `Worktree: ${pillText}\n${curPath}\nClick to switch or create Git Worktree`
          )
        : L("\u7ed1\u5b9a\u6216\u65b0\u5efa Git Worktree", "Bind or create a Git Worktree");
    };
    syncWorktreeTopBtn();
    activeComposerWorktreeSyncFn = () => {
      syncWorktreeTopBtn();
      syncQuietFilesBtn((activeInspectedConversation || act)?.files || []);
    };

    worktreeTopBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const anchorEvent = {
        type: "click",
        currentTarget: worktreeTopBtn,
        clientX: ev.clientX,
        clientY: ev.clientY,
        preventDefault() {},
        stopPropagation() {},
      };
      void (async () => {
        const { activePath, entries } = await collectAvailableWorktreesForComposer();
        const lowActive = activePath.toLowerCase();
        const menuItems = entries.slice(0, 14).map((wt) => {
          const isCur = wt.path.toLowerCase() === lowActive;
          const lbl =
            wt.branch && wt.name && wt.branch.toLowerCase() !== wt.name.toLowerCase()
              ? `${wt.name} \u00b7 ${wt.branch}`
              : wt.branch || wt.name;
          return {
            glyph: isCur ? "\u2713" : "\u2442",
            label: lbl,
            hint: wt.isWorktree ? "Worktree" : wt.branch || "Main",
            onClick: () => {
              sessionWorktreeOverrideByKey.set(sessKey, wt.path);
              act.projectPath = wt.path;
              act.projectName = wt.name;
              syncWorktreeTopBtn();
              syncQuietFilesBtn(act.files || []);
              if (wt.orcaWtId) {
                void resolveOrcaRendererBridge().then((b) => {
                  try {
                    b.mainStore?.getState?.()?.setActiveWorktree?.(wt.orcaWtId);
                  } catch {}
                });
              }
              window.setTimeout(() => triggerSessionWarmPipePrewarm(), 40);
              showTopToast(
                L(`\u2442 \u5df2\u5207\u6362\u5de5\u4f5c\u6811\u81f3 ${lbl}`, `\u2442 Switched worktree to ${lbl}`)
              );
            },
          };
        });
        const baseRepoPath = activePath || hubFocusedProjectPath || entries[0]?.path || "";
        if (baseRepoPath) {
          if (menuItems.length > 0) menuItems.push({ separator: true });
          menuItems.push({
            glyph: "+",
            label: L("\u65b0\u5efa Worktree\u2026", "New Worktree\u2026"),
            hint: "git worktree",
            onClick: () => {
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                {
                  type: "createComposerWorktree",
                  repoRoot: baseRepoPath,
                  harness: chosenHarness,
                  sessionKey: sessKey,
                  lang: isOrcaZh() ? "zh" : "en",
                },
                "sidebar"
              );
            },
          });
        }
        openFloatingContextMenu(anchorEvent, "", menuItems);
      })();
    });

    const quietRuntimeBtn = document.createElement("button");
    quietRuntimeBtn.type = "button";
    quietRuntimeBtn.className = "mhh-ti-top-pill";
    quietRuntimeBtn.dataset.composerAction = "runtime-target";
    const syncQuietRuntimeBtn = () => {
      const matchedHost = cachedOrcaRuntimeHosts.find((h) => h.id === composerExecutionTarget);
      const isCloudOrRemote = composerExecutionTarget === "cloud" || Boolean(matchedHost);
      quietRuntimeBtn.classList.toggle("is-cloud-mode", isCloudOrRemote);
      const runtimeLbl = matchedHost
        ? matchedHost.name || matchedHost.displayName || matchedHost.hostname || "Cloud"
        : composerExecutionTarget === "cloud"
          ? L("\u4e91\u7aef", "Cloud")
          : L("\u672c\u5730", "Local");
      quietRuntimeBtn.replaceChildren();
      quietRuntimeBtn.insertAdjacentHTML("beforeend", buildQuietRuntimeTargetSvg(isCloudOrRemote));
      const rtSpan = document.createElement("span");
      rtSpan.textContent = runtimeLbl;
      const rtCaret = document.createElement("span");
      rtCaret.className = "mhh-ti-quiet-caret";
      rtCaret.textContent = "\u25be";
      quietRuntimeBtn.append(rtSpan, rtCaret);
      quietRuntimeBtn.title = isCloudOrRemote
        ? L(
            `\u6267\u884c\u73af\u5883: ${runtimeLbl}${cachedOrcaCloudEmail ? ` (${cachedOrcaCloudEmail})` : ""} \u00b7 \u70b9\u51fb\u5207\u6362\u672c\u5730 / \u4e91\u7aef\u4e3b\u673a`,
            `Runtime: ${runtimeLbl}${cachedOrcaCloudEmail ? ` (${cachedOrcaCloudEmail})` : ""} \u00b7 Switch Local / Cloud runtime`
          )
        : L(
            "\u6267\u884c\u73af\u5883: \u672c\u5730\u7ec8\u7aef (Local) \u00b7 \u70b9\u51fb\u5207\u6362\u672c\u5730 / \u4e91\u7aef\u73af\u5883",
            "Runtime: Local Machine \u00b7 Click to switch Local / Cloud environment"
          );
    };
    syncQuietRuntimeBtn();
    quietRuntimeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const anchorEvent = {
        type: "click",
        currentTarget: quietRuntimeBtn,
        clientX: ev.clientX,
        clientY: ev.clientY,
        preventDefault() {},
        stopPropagation() {},
      };
      void (async () => {
        await refreshOrcaRuntimeAndPermissionState();
        const menuItems = [
          {
            glyph: composerExecutionTarget === "local" ? "\u2713" : " ",
            label: L("\u672c\u5730\u8fd0\u884c", "Local Machine"),
            hint: "Rust Core",
            onClick: () => {
              syncExecutionTargetToOrcaStore("local");
              syncQuietRuntimeBtn();
            },
          },
        ];
        for (const host of cachedOrcaRuntimeHosts) {
          const hName = host.name || host.displayName || host.hostname || host.id;
          menuItems.push({
            glyph: composerExecutionTarget === host.id ? "\u2713" : "\u2601",
            label: `${hName}`,
            hint: L("\u8fdc\u7a0b", "Remote"),
            onClick: () => {
              syncExecutionTargetToOrcaStore(host.id);
              syncQuietRuntimeBtn();
            },
          });
        }
        menuItems.push({
          glyph: composerExecutionTarget === "cloud" ? "\u2713" : "\u2601",
          label: L("\u4e91\u7aef\u73af\u5883", "Orca Cloud"),
          hint: cachedOrcaCloudEmail ? L("\u5df2\u8fde\u63a5", "Linked") : "Cloud",
          onClick: () => {
            if (cachedOrcaRuntimeHosts.length > 0) {
              syncExecutionTargetToOrcaStore(cachedOrcaRuntimeHosts[0].id);
            } else {
              syncExecutionTargetToOrcaStore("cloud");
            }
            syncQuietRuntimeBtn();
          },
        });
        menuItems.push({ separator: true });
        menuItems.push({
          svgHtml: buildQuietRuntimeTargetSvg(true),
          label: L("\u4e91\u7aef\u63a7\u5236\u53f0 \u2197", "Cloud Console \u2197"),
          onClick: () => {
            void window.api?.orcaProfiles?.openCloudConsole?.({}).catch(() => {});
          },
        });
        openFloatingContextMenu(anchorEvent, "", menuItems);
      })();
    });

    const quietPermBtn = document.createElement("button");
    quietPermBtn.type = "button";
    quietPermBtn.className = "mhh-ti-quiet-btn";
    quietPermBtn.dataset.composerAction = "permission-mode";
    const syncQuietPermBtn = () => {
      quietPermBtn.classList.toggle("is-plan-mode", composerPermissionMode === "read-only");
      const permLabel =
        composerPermissionMode === "read-only"
          ? L("\u53ea\u8bfb\u89c4\u5212", "Plan Only")
          : composerPermissionMode === "workspace-auto"
            ? L("\u5de5\u4f5c\u533a\u81ea\u52a8", "Auto Edit")
            : L("\u5b8c\u5168\u6743\u9650", "Full Access");
      quietPermBtn.replaceChildren();
      quietPermBtn.insertAdjacentHTML("beforeend", buildQuietPermissionShieldSvg());
      const pmSpan = document.createElement("span");
      pmSpan.textContent = permLabel;
      const pmCaret = document.createElement("span");
      pmCaret.className = "mhh-ti-quiet-caret";
      pmCaret.textContent = "\u25be";
      quietPermBtn.append(pmSpan, pmCaret);
      quietPermBtn.title = L(
        `\u6267\u884c\u6743\u9650: ${permLabel} \u00b7 \u540c\u6b65\u63a7\u5236 Antigravity / Codex / Claude CLI \u6c99\u7bb1\u4e0e Orca \u6743\u9650`,
        `Permissions: ${permLabel} \u00b7 Controls Antigravity, Codex & Claude CLI sandbox + Orca permissions`
      );
    };
    syncQuietPermBtn();
    quietPermBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const applyPerm = (nextMode) => {
        syncPermissionModeToOrcaStore(nextMode);
        syncQuietPermBtn();
        window.setTimeout(() => triggerSessionWarmPipePrewarm(), 40);
      };
      openFloatingContextMenu(ev, "", [
        {
          glyph: composerPermissionMode === "full-access" ? "\u2713" : " ",
          label: L("\u5b8c\u5168\u6743\u9650", "Full Access"),
          hint: L("\u514d\u5ba1\u6279", "Bypass"),
          onClick: () => applyPerm("full-access"),
        },
        {
          glyph: composerPermissionMode === "workspace-auto" ? "\u2713" : " ",
          label: L("\u5de5\u4f5c\u533a\u81ea\u52a8", "Auto Edit"),
          hint: L("\u6c99\u7bb1", "Sandbox"),
          onClick: () => applyPerm("workspace-auto"),
        },
        {
          glyph: composerPermissionMode === "read-only" ? "\u2713" : " ",
          label: L("\u53ea\u8bfb\u89c4\u5212", "Plan Only"),
          hint: L("\u53ea\u8bfb", "Read-only"),
          onClick: () => applyPerm("read-only"),
        },
      ]);
    });

    const quietFilesBtn = document.createElement("button");
    quietFilesBtn.type = "button";
    quietFilesBtn.className = "mhh-ti-quiet-btn";
    quietFilesBtn.dataset.openSessionExplorer = sessKey;
    const syncQuietFilesBtn = (filesArr) => {
      const list = Array.isArray(filesArr) ? filesArr : [];
      const curProjPath = resolveEffectiveSessionProjectPath(sessKey, activeInspectedConversation || act);
      const folderOrSemanticName = deriveSessionFilesDisplayLabel(list, curProjPath);
      quietFilesBtn.hidden = !folderOrSemanticName;
      quietFilesBtn.replaceChildren();
      quietFilesBtn.insertAdjacentHTML("beforeend", buildQuietMonoFolderSvg());
      const folderLblSpan = document.createElement("span");
      folderLblSpan.textContent = folderOrSemanticName;
      quietFilesBtn.appendChild(folderLblSpan);
      quietFilesBtn.title = L(
        `${folderOrSemanticName} \u00b7 \u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u4e2d\u67e5\u770b\u9879\u76ee\u4e0e\u4f1a\u8bdd\u6587\u4ef6`,
        `${folderOrSemanticName} \u00b7 Open project & session files in Right-Sidebar Explorer`
      );
    };
    syncQuietFilesBtn(act.files);
    quietFilesBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const curAct = activeInspectedConversation || act;
      const effProjPath = resolveEffectiveSessionProjectPath(sessKey, curAct);
      if (Array.isArray(curAct.files) && curAct.files.length > 0 && !sessionWorktreeOverrideByKey.has(sessKey)) {
        void openSessionFilesInRightExplorer(
          {
            id: curAct.sessionId,
            harness: curAct.harness,
            title: curAct.title,
            projectPath: effProjPath,
            files: curAct.files,
          },
          effProjPath
        );
      } else if (effProjPath) {
        void openProjectInOrcaRightPanel(effProjPath, "explorer");
      }
    });

    const quietMemBtn = document.createElement("button");
    quietMemBtn.type = "button";
    quietMemBtn.className = "mhh-ti-quiet-btn";
    quietMemBtn.dataset.openSessionMemory = sessKey;
    quietMemBtn.innerHTML = `${build3dRotatingMemoryPrismSvg()}<span>${L("\u8bb0\u5fc6", "Memory")}</span>`;
    quietMemBtn.title = L(
      "\u4f1a\u8bdd\u8bb0\u5fc6 \u00b7 \u67e5\u770b\u6216\u7528\u81ea\u7136\u8bed\u8a00\u66f4\u65b0",
      "Conversation Memory \u00b7 View or update in plain language"
    );
    quietMemBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const curAct = activeInspectedConversation || act;
      void invokeGatewayRpc(
        "hub.sidebarMessage",
        { type: "viewMergedMemory", harness: curAct.harness, sessionId: curAct.sessionId },
        "sidebar"
      );
    });

    const quietTermBtn = document.createElement("button");
    quietTermBtn.type = "button";
    quietTermBtn.className = `mhh-ti-quiet-btn${rightTermExpanded ? " is-active" : ""}`;
    quietTermBtn.dataset.toggleCenterTerminal = "1";
    quietTermBtn.setAttribute("aria-pressed", String(Boolean(rightTermExpanded)));
    quietTermBtn.innerHTML = `${buildQuietMonoTerminalSvg()}<span>${L("\u7ec8\u7aef", "Terminal")}</span>`;
    quietTermBtn.title = L(
      "\u5c55\u5f00/\u6536\u8d77\u5bf9\u8bdd\u6846\u5e95\u90e8\u7cfb\u7edf\u7ea7 CLI \u7ec8\u7aef (Ctrl+`)",
      "Toggle Bottom System-Level CLI Terminal (Ctrl+`)"
    );
    quietTermBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setRightDockedTerminalOpen(!rightTermExpanded);
    });
    activeComposerTermBtn = quietTermBtn;
    composerTerminalToggleBtns.add(quietTermBtn);

    cardTopStrip.append(worktreeTopBtn, quietRuntimeBtn);

    toolsLeft.append(
      hiddenFileInput,
      addPlusBtn,
      modelEffortBtn,
      quietSep,
      quietPermBtn,
      quietFilesBtn,
      quietMemBtn,
      quietTermBtn
    );

    const toolsRight = document.createElement("div");
    toolsRight.className = "mhh-ti-tools-right";

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "mhh-ti-stop-btn";
    stopBtn.dataset.composerAction = "stop";
    stopBtn.hidden = !activeInspectorStreamsBySessionKey.has(sessKey);
    stopBtn.title = L("\u505c\u6b62\u5f53\u524d\u751f\u6210", "Stop current generation");
    stopBtn.setAttribute("aria-label", L("\u505c\u6b62", "Stop"));
    stopBtn.innerHTML = STOP_SQUARE_SVG;

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "mhh-ti-send-btn";
    sendBtn.dataset.composerAction = "send";
    sendBtn.title = L("\u53d1\u9001\u6d88\u606f\uff08Enter\uff09", "Send message (Enter)");
    sendBtn.setAttribute("aria-label", L("\u53d1\u9001", "Send"));
    sendBtn.innerHTML = `<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>`;

    const inspectorVoiceCluster = createVoiceClusterForComposer(
      {
        getText: () => ta.value,
        setText: (val) => {
          ta.value = val;
          draftTextBySessionKey.set(sessKey, val);
          autoResizeTextarea();
          syncPwcSuggestBar();
          setInspectorSendBtnState(sendBtn, isSessionCurrentlyBusy(sessKey, act), stopBtn);
        },
        submit: () => {
          submitComposer(ta.value.trim() || (pendingAttachmentsBySessionKey.get(sessKey) || []).length ? "send" : "draft");
        },
      },
      { autoPrune: true }
    );

    toolsRight.append(inspectorVoiceCluster, stopBtn, sendBtn);
    cardBar.append(toolsLeft, toolsRight);

    const autoResizeTextarea = () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(240, Math.max(68, ta.scrollHeight))}px`;
    };

    const jumpLatestBtn = document.createElement("button");
    jumpLatestBtn.type = "button";
    jumpLatestBtn.className = "mhh-ti-jump-latest";
    jumpLatestBtn.hidden = true;
    jumpLatestBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg><span>${L("\u56de\u5230\u6700\u65b0", "Jump to latest")}</span>`;
    jumpLatestBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      stream.scrollTo({ top: stream.scrollHeight, behavior: "smooth" });
      jumpLatestBtn.hidden = true;
    });
    stream.addEventListener(
      "scroll",
      () => {
        if (!turnDiffHoverCardEl.hidden) hideTurnDiffHoverCard();
        const dist = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
        const wantShow = dist > 240;
        if (jumpLatestBtn.hidden === wantShow) {
          jumpLatestBtn.hidden = !wantShow;
        }
      },
      { passive: true }
    );

    const refreshComposerTargetUi = () => {
      const targetName = formatHarnessDisplayName(chosenHarness);
      const curModel = resolveCurrentVendorModel(chosenHarness);
      const curEffort = resolveCurrentVendorEffort(chosenHarness);
      const effShort = isOrcaZh() ? curEffort.labelZh : curEffort.labelEn;
      const isSame = chosenHarness === act.harness;
      const isBusy = isSessionCurrentlyBusy(sessKey, act);
      modelEffortBtn.innerHTML = formatComposerModelPillInnerHtml(chosenHarness, act.harness);
      ta.placeholder = isBusy
        ? L(
            "\u5f53\u524d\u5bf9\u8bdd\u6b63\u5728\u8fd0\u884c · \u6309 Enter \u65e0\u635f\u52a0\u5165\u5f85\u529e\u961f\u5217\uff0c\u652f\u6301\u4e00\u952e\u5408\u5e76\u3001\u8f6c\u5411\u6216\u5e76\u884c\u65b0\u5f00\u2026",
            "Session busy \u00b7 Press Enter to queue losslessly, coalesce, steer, or fork parallel\u2026"
          )
        : isSame
          ? L(
              `\u8f93\u5165\u6d88\u606f\uff0c@ \u5f15\u7528\u6587\u4ef6\uff0cCmd+V \u76f4\u63a5\u7c98\u8d34\u622a\u56fe/\u9644\u4ef6\uff0c\u6216\u62d6\u5165\u7a97\u53e3\u4efb\u610f\u4f4d\u7f6e…`,
              `Ask anything, @ to mention, Cmd+V to paste screenshots/files, or drop anywhere…`
            )
          : L(
              `\u7531 ${targetName} (${curModel.label} · ${effShort}) \u63a5\u7eed\u5f53\u524d\u5bf9\u8bdd — \u652f\u6301 Cmd+V \u7c98\u8d34\u622a\u56fe\u4e0e\u9875\u5185\u9884\u89c8…`,
              `Continue with ${targetName} (${curModel.label} · ${effShort}) — Cmd+V paste or drop files anywhere…`
            );
      sendBtn.dataset.vendor = chosenHarness;
      setInspectorSendBtnState(sendBtn, isBusy, activeInspectorStreamsBySessionKey.has(sessKey) ? stopBtn : null);
      if (!activeInspectorStreamsBySessionKey.has(sessKey)) stopBtn.hidden = true;
    };

    const renderAttachmentsUi = () => {
      const list = pendingAttachmentsBySessionKey.get(sessKey) || [];
      attWrap.replaceChildren();
      attWrap.hidden = list.length === 0;
      for (const item of list) {
        const typeMeta = inferClientFileTypeMeta(item.path, item);
        const isImgAtt = Boolean((typeMeta.isImage || item.isImage || item.dataUrl) && !item.isDirectory);
        const chip = document.createElement("span");
        chip.className = `mhh-ti-att-chip${item.isDirectory ? " is-dir" : ""}${isImgAtt ? " is-img" : ""}`;
        chip.dataset.attachedPath = item.path;
        chip.title = `${item.path}\n${L("\u5355\u51fb\u5728\u5f53\u524d\u9875\u9884\u89c8 · \u53f3\u952e\u66f4\u591a\u64cd\u4f5c", "Click for in-page preview · Right-click for more")}`;

        if (isImgAtt) {
          const frame = document.createElement("span");
          frame.className = "mhh-ti-att-img-frame";
          const thumb = document.createElement("img");
          thumb.className = "mhh-ti-att-thumb";
          thumb.alt = item.name;
          bindResilientLocalImage(thumb, item.path, item.dataUrl || "");
          frame.appendChild(thumb);
          chip.appendChild(frame);
        } else {
          const icSpan = document.createElement("span");
          icSpan.className = "mhh-ti-att-icon-box";
          if (item.isDirectory) icSpan.innerHTML = buildFolderSvg();
          else icSpan.appendChild(buildFileTypeBadgeNode(item.path));
          chip.appendChild(icSpan);
        }

        const metaCol = document.createElement("span");
        metaCol.className = "mhh-ti-att-meta";
        const nameSpan = document.createElement("span");
        nameSpan.className = "mhh-ti-att-name";
        nameSpan.textContent = item.name;
        const subSpan = document.createElement("span");
        subSpan.className = "mhh-ti-att-sub";
        const szTxt = formatHumanFileSize(item.size || 0);
        subSpan.textContent = item.isDirectory
          ? L("\u6587\u4ef6\u5939 · \u9875\u5185\u9884\u89c8", "Folder · In-page preview")
          : typeMeta.isImage
            ? [L("\u56fe\u7247", "Image"), szTxt || L("\u9875\u5185\u9884\u89c8", "Preview")].filter(Boolean).join(" · ")
            : [(item.ext || "").toUpperCase() || L("\u6587\u4ef6", "File"), szTxt || L("\u9875\u5185\u9884\u89c8", "Preview")]
                .filter(Boolean)
                .join(" · ");
        metaCol.append(nameSpan, subSpan);

        const actsBox = document.createElement("span");
        actsBox.className = "mhh-ti-att-acts";

        const copyAttBtn = document.createElement("button");
        copyAttBtn.type = "button";
        copyAttBtn.className = "mhh-ti-att-act-btn";
        copyAttBtn.title = typeMeta.isImage
          ? L("\u590d\u5236\u56fe\u7247\u5230\u526a\u8d34\u677f", "Copy image to clipboard")
          : L("\u590d\u5236\u9644\u4ef6\u5185\u5bb9", "Copy attachment");
        copyAttBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
        copyAttBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void copyAttachmentItemToClipboard(item);
        });

        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "mhh-ti-att-rm";
        rmBtn.textContent = "×";
        rmBtn.title = L("\u79fb\u9664\u9644\u4ef6", "Remove attachment");
        rmBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const cur = (pendingAttachmentsBySessionKey.get(sessKey) || []).filter(
            (x) => normalizePosix(x.path) !== normalizePosix(item.path)
          );
          if (cur.length) pendingAttachmentsBySessionKey.set(sessKey, cur);
          else pendingAttachmentsBySessionKey.delete(sessKey);
          renderAttachmentsUi();
        });

        actsBox.append(copyAttBtn, rmBtn);
        chip.append(metaCol, actsBox);
        chip.addEventListener("click", () => {
          void previewAttachedItemInPlace(item, act.projectPath || "", list);
        });
        chip.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openFloatingContextMenu(ev, "", [
            {
              label: L("\u5728\u5f53\u524d\u9875\u9884\u89c8", "Preview in Current Page"),
              onClick: () => void previewAttachedItemInPlace(item, act.projectPath || "", list),
            },
            {
              label: typeMeta.isImage ? L("\u590d\u5236\u56fe\u7247", "Copy Image") : L("\u590d\u5236\u9644\u4ef6\u5185\u5bb9", "Copy Attachment"),
              onClick: () => void copyAttachmentItemToClipboard(item),
            },
            {
              label: L("\u590d\u5236 @\u8def\u5f84\u5f15\u7528", "Copy @Path Reference"),
              onClick: () => void copyAttachmentItemToClipboard(item, "path"),
            },
            ...(item.isDirectory
              ? []
              : [
                  {
                    label: L("\u5728\u53f3\u4fa7\u5206\u5c4f\u6253\u5f00", "Open in Side Split"),
                    onClick: () =>
                      void openFileInSessionSplitPane({
                        filePath: item.path,
                        label: item.name,
                        repoRoot: act.projectPath || "",
                      }),
                  },
                ]),
            { separator: true },
            {
              label: L("\u79fb\u9664\u9644\u4ef6", "Remove"),
              onClick: () => rmBtn.click(),
            },
          ]);
        });
        attWrap.appendChild(chip);
      }
      refreshComposerTargetUi();
    };

    let mentionSelectedIndex = 0;
    let currentMentionMatches = [];
    const selectMentionCandidate = (c) => {
      if (!c) return;
      addAttachmentsForSession(sessKey, [
        {
          path: c.path,
          name: c.isDirectory ? act.projectPath.split("/").pop() || c.name : c.name,
          isDirectory: c.isDirectory,
          isFile: !c.isDirectory,
        },
      ]);
      const caret = ta.selectionStart || ta.value.length;
      const before = ta.value.slice(0, caret).replace(/(?:^|\s)@[^\s]*$/, (m) => (m.startsWith(" ") ? " " : ""));
      const after = ta.value.slice(caret);
      ta.value = before + after;
      draftTextBySessionKey.set(sessKey, ta.value);
      mentionPop.hidden = true;
      currentMentionMatches = [];
      renderAttachmentsUi();
      ta.focus();
    };

    const renderMentionCandidates = (filterQuery = "") => {
      const q = String(filterQuery || "").trim().toLowerCase();
      const candidates = [];
      const seen = new Set();
      if (act.projectPath) {
        seen.add(normalizePosix(act.projectPath));
        candidates.push({
          path: act.projectPath,
          name: `${act.projectName || act.projectPath.split("/").pop()} (Project Folder)`,
          rel: act.projectPath,
          isDirectory: true,
        });
      }
      for (const f of Array.isArray(act.files) ? act.files : []) {
        if (!f?.path) continue;
        const k = normalizePosix(f.path);
        if (seen.has(k)) continue;
        seen.add(k);
        candidates.push({
          path: f.path,
          name: f.path.split("/").pop() || f.name,
          rel: f.relativePath || f.path,
          isDirectory: false,
        });
      }
      currentMentionMatches = candidates
        .filter((c) => !q || c.name.toLowerCase().includes(q) || c.rel.toLowerCase().includes(q))
        .slice(0, 10);
      mentionPop.replaceChildren();
      if (!currentMentionMatches.length) {
        mentionPop.hidden = true;
        return;
      }
      mentionSelectedIndex = Math.min(mentionSelectedIndex, currentMentionMatches.length - 1);
      currentMentionMatches.forEach((c, idx) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = `mhh-ti-mention-item${idx === mentionSelectedIndex ? " is-active" : ""}`;
        const badge = document.createElement("span");
        badge.style.display = "inline-flex";
        if (c.isDirectory) badge.innerHTML = buildFolderSvg();
        else badge.appendChild(buildFileTypeBadgeNode(c.path));
        const nm = document.createElement("span");
        nm.style.fontWeight = "600";
        nm.textContent = c.name;
        const rel = document.createElement("span");
        rel.className = "mhh-ti-mention-path";
        rel.textContent = c.rel;
        row.append(badge, nm, rel);
        row.addEventListener("mouseenter", () => {
          mentionSelectedIndex = idx;
          for (const [ri, el] of [...mentionPop.children].entries()) {
            el.classList.toggle("is-active", ri === idx);
          }
        });
        row.addEventListener("click", () => selectMentionCandidate(c));
        mentionPop.appendChild(row);
      });
      mentionPop.hidden = false;
    };

    const demandDeck = document.createElement("div");
    demandDeck.id = "mhh-ti-demand-orchestrator";
    demandDeck.className = "mhh-ti-demand-deck";
    demandDeck.hidden = true;

    const renderDemandOrchestratorUi = () => {
      refreshComposerTargetUi();
      const qItems = Array.isArray(hubPromptQueuesBySessionKey[sessKey])
        ? hubPromptQueuesBySessionKey[sessKey]
        : [];
      const curProj = act.projectPath
        ? hubProjectsMeta.find(
            (p) => p.path && normalizePosix(p.path).toLowerCase() === normalizePosix(act.projectPath).toLowerCase()
          )
        : null;
      const nowMs = Date.now();
      const parallelSiblings = (curProj?.sessions || []).filter((s) => {
        const sKey = `${s.harness}:${s.id}`;
        if (sKey === sessKey) return false;
        const isLiveRunning =
          s.livePaneState === "working" || (s.activityState === "running" && !s.allStepsCompleted);
        const hasPendingQueue = (hubPromptQueuesBySessionKey[sKey] || []).some(
          (q) => q.status === "queued" || q.status === "dispatching"
        );
        const isRecentParallelFork =
          Boolean(s.continuedFrom) && nowMs - (Number(s.updatedAt) || 0) < 25 * 60 * 1000;
        return isLiveRunning || hasPendingQueue || isRecentParallelFork;
      });
      const liveRec = findLiveSessionRecordByKey(sessKey);
      const subagents =
        Array.isArray(liveRec?.session?.subagents) && liveRec.session.subagents.length > 0
          ? liveRec.session.subagents
          : Array.isArray(act.subagents)
            ? act.subagents
            : [];
      const runningSubagents = subagents.filter((x) => x && x.status === "running");

      if (parallelSiblings.length === 0 && runningSubagents.length === 0 && qItems.length === 0) {
        demandDeck.hidden = true;
        demandDeck.replaceChildren();
        return;
      }

      demandDeck.hidden = false;
      demandDeck.replaceChildren();

      // 1) 同项目并行需求运筹矩阵（直观呈现同项目正在并行运行或刚分叉完成的兄弟通道 + 一键无损秒切）
      if (parallelSiblings.length > 0) {
        const pHdr = document.createElement("div");
        pHdr.className = "mhh-tdo-queue-hdr";
        const pTitle = document.createElement("span");
        pTitle.className = "mhh-tdo-text";
        pTitle.style.fontWeight = "600";
        pTitle.textContent = `\u26a1 ${L("\u5e76\u884c\u9700\u6c42\u8fd0\u7b79", "Parallel Demand Lanes")} · ${L("\u5f53\u524d\u4f1a\u8bdd", "Current")} + ${parallelSiblings.length} ${L("\u6761\u5e76\u884c\u901a\u9053", "parallel lane(s)")}`;
        pHdr.appendChild(pTitle);
        demandDeck.appendChild(pHdr);
      }
      for (const sib of parallelSiblings.slice(0, 4)) {
        const sibRunning =
          sib.livePaneState === "working" || (sib.activityState === "running" && !sib.allStepsCompleted);
        const pRow = document.createElement("div");
        pRow.className = "mhh-tdo-parallel-row";
        pRow.dataset.parallelSiblingKey = `${sib.harness}:${sib.id}`;
        if (sibRunning) {
          const dot = document.createElement("span");
          dot.className = "mhh-breath-dot";
          dot.style.width = "5.5px";
          dot.style.height = "5.5px";
          pRow.appendChild(dot);
        } else {
          const chk = document.createElement("span");
          chk.className = "mhh-tdo-pill";
          chk.textContent = L("\u5e76\u884c\u5c31\u7eea", "Ready");
          pRow.appendChild(chk);
        }
        const ic = document.createElement("span");
        ic.className = "mhh-oem-wrap";
        ic.innerHTML = buildOemBrandSvg(sib.harness);
        const txt = document.createElement("span");
        txt.className = "mhh-tdo-text";
        const stepInfo = sib.phaseSummary
          ? ` · ${sib.phaseSummary}`
          : sib.meta
            ? ` · ${sib.meta}`
            : "";
        const statePrefix = sibRunning
          ? L("\u5e76\u884c\u6267\u884c\u4e2d", "Running in parallel")
          : L("\u5e76\u884c\u901a\u9053", "Parallel lane");
        txt.textContent = `${statePrefix}: ${sib.title}${stepInfo}`;
        const jumpBtn = document.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "mhh-tdo-btn is-accent";
        jumpBtn.textContent = L("\u5207\u6362\u67e5\u770b \u2197", "View \u2197");
        jumpBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openSessionInStageByRecord(sib, curProj?.path || act.projectPath || "");
        });
        pRow.append(ic, txt, jumpBtn);
        demandDeck.appendChild(pRow);
      }

      // 2) Active Running Subagents Only (just-in-time: disappears automatically once subagents finish)
      if (runningSubagents.length > 0) {
        const subExpanded = expandedSubagentSessionKeys.has(sessKey);
        const subHdr = document.createElement("div");
        subHdr.className = "mhh-tdo-subagent-hdr";
        subHdr.style.cursor = "pointer";
        const roleCounts = new Map();
        for (const sa of runningSubagents) {
          const rName = sa.role || sa.name || sa.typeName || "Subagent";
          roleCounts.set(rName, (roleCounts.get(rName) || 0) + 1);
        }
        const rolesPreview = Array.from(roleCounts.entries())
          .slice(0, 3)
          .map(([rName, cnt]) => (cnt > 1 ? `${rName} \u00d7${cnt}` : rName))
          .join(" \u00b7 ");
        const subDot = document.createElement("span");
        subDot.className = "mhh-breath-dot";
        subDot.style.width = "5px";
        subDot.style.height = "5px";
        const subTxt = document.createElement("span");
        subTxt.className = "mhh-tdo-text";
        subTxt.textContent = `${subExpanded ? "\u25be" : "\u25b8"} \u21b3 ${runningSubagents.length} ${L("\u4e2a\u5b50\u4ee3\u7406\u5e76\u884c\u4e2d", "active subagent(s)")} \u00b7 ${rolesPreview}`;
        subHdr.append(subDot, subTxt);
        subHdr.addEventListener("click", () => {
          if (expandedSubagentSessionKeys.has(sessKey)) expandedSubagentSessionKeys.delete(sessKey);
          else expandedSubagentSessionKeys.add(sessKey);
          renderDemandOrchestratorUi();
        });
        demandDeck.appendChild(subHdr);

        if (subExpanded) {
          const subList = document.createElement("div");
          subList.className = "mhh-tdo-subagent-list";
          for (const sa of runningSubagents) {
            const sItem = document.createElement("div");
            sItem.className = "mhh-tdo-subagent-item";
            const sRole = document.createElement("span");
            sRole.className = "mhh-tdo-text";
            sRole.textContent = `${sa.role || sa.name || "Subagent"}${sa.typeName ? ` (${sa.typeName})` : ""}`;
            const sPill = document.createElement("span");
            sPill.className = "mhh-tdo-pill";
            sPill.textContent = L("\u6267\u884c\u4e2d", "Running");
            sItem.append(sRole, sPill);
            subList.appendChild(sItem);
          }
          demandDeck.appendChild(subList);
        }
      }

      // 3) 会话内无损待办指令队列（顺延接续 / 合并执行 / 立即转向 / 并行新开 / 撤回草稿）
      if (qItems.length > 0) {
        const qHdr = document.createElement("div");
        qHdr.className = "mhh-tdo-queue-hdr";
        const qTitle = document.createElement("span");
        qTitle.className = "mhh-tdo-text";
        qTitle.style.fontWeight = "600";
        qTitle.textContent = `\u23f3 ${L("\u5f85\u529e\u961f\u5217", "Queued Demands")} (${qItems.length})`;
        qHdr.appendChild(qTitle);

        const qHdrActs = document.createElement("div");
        qHdrActs.className = "mhh-tdo-acts";
        if (qItems.filter((x) => x.status === "queued" || x.status === "failed").length >= 2) {
          const coalBtn = document.createElement("button");
          coalBtn.type = "button";
          coalBtn.className = "mhh-tdo-btn is-accent";
          coalBtn.dataset.queueAction = "coalesce";
          coalBtn.textContent = L("\u5408\u5e76\u6267\u884c", "Coalesce All");
          coalBtn.title = L(
            "\u5c06\u961f\u5217\u4e2d\u7684\u591a\u6761\u9700\u6c42\u6309\u987a\u5e8f\u5408\u5e76\u4e3a\u4e00\u6761\u7ed3\u6784\u5316\u6307\u4ee4\u7edf\u4e00\u6267\u884c",
            "Merge queued demands into one structured numbered prompt"
          );
          coalBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "coalesceQueuedPrompts", sessionKey: sessKey },
              "sidebar"
            ).then((r) => {
              const m = Array.isArray(r?.messages) ? r.messages.find((x) => x.type === "promptQueueUpdated") : null;
              if (m?.queue) hubPromptQueuesBySessionKey[sessKey] = m.queue;
              renderDemandOrchestratorUi();
              renderUnifiedSidebarTree();
            });
          });
          qHdrActs.appendChild(coalBtn);
        }
        qHdr.appendChild(qHdrActs);
        demandDeck.appendChild(qHdr);

        const qListEl = document.createElement("div");
        qListEl.className = "mhh-tdo-queue-list";
        qItems.forEach((item, idx) => {
          const row = document.createElement("div");
          row.className = "mhh-tdo-queue-item";
          row.dataset.queueItemId = item.id;

          const idxEl = document.createElement("span");
          idxEl.className = "mhh-tdo-idx";
          idxEl.textContent = `#${idx + 1}`;

          const bodyEl = document.createElement("span");
          bodyEl.className = "mhh-tdo-text";
          const attNote = Array.isArray(item.attachments) && item.attachments.length > 0 ? `[+${item.attachments.length}] ` : "";
          bodyEl.textContent = `${attNote}${item.displayPrompt || item.prompt}`;
          bodyEl.title = item.displayPrompt || item.prompt;

          const stPill = document.createElement("span");
          stPill.className = `mhh-tdo-pill${item.status === "failed" ? " is-error" : ""}`;
          stPill.textContent =
            item.status === "dispatching"
              ? L("\u6d3e\u53d1\u4e2d", "Sending")
              : item.status === "failed"
                ? L("\u5931\u8d25", "Failed")
                : L("\u987a\u5ef6\u5f85\u53d1", "Next");
          if (item.error) stPill.title = item.error;

          const acts = document.createElement("div");
          acts.className = "mhh-tdo-acts";

          if (item.status === "failed") {
            const retryBtn = document.createElement("button");
            retryBtn.type = "button";
            retryBtn.className = "mhh-tdo-btn is-accent";
            retryBtn.textContent = L("\u91cd\u8bd5", "Retry");
            retryBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              void invokeGatewayRpc(
                "hub.sidebarMessage",
                { type: "updateQueuedPrompt", sessionKey: sessKey, itemId: item.id, retryFailed: true },
                "sidebar"
              ).then((r) => {
                const m = Array.isArray(r?.messages) ? r.messages.find((x) => x.type === "promptQueueUpdated") : null;
                if (m?.queue) hubPromptQueuesBySessionKey[sessKey] = m.queue;
                renderDemandOrchestratorUi();
                void maybeAutoDrainSessionQueue(sessKey);
              });
            });
            acts.appendChild(retryBtn);
          }

          // 立即转向（Steer Now）
          const steerBtn = document.createElement("button");
          steerBtn.type = "button";
          steerBtn.className = "mhh-tdo-btn";
          steerBtn.dataset.queueAction = "steer";
          steerBtn.textContent = L("\u26a1 \u7acb\u5373\u8f6c\u5411", "\u26a1 Steer");
          steerBtn.title = L(
            "\u7acb\u5373\u4e2d\u65ad\u5f53\u524d\u8f6e\u6b21\u5e76\u539f\u5730\u6267\u884c\u8be5\u6307\u4ee4",
            "Checkpoint active turn and run this instruction immediately"
          );
          steerBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void (async () => {
              const running = activeInspectorStreamsBySessionKey.get(sessKey);
              if (running && !running.finished) {
                await invokeGatewayRpc(
                  "hub.sidebarMessage",
                  { type: "abortInspectorTurn", requestId: running.requestId, sessionKey: sessKey },
                  "sidebar"
                );
                running.applyPacket({ requestId: running.requestId, sessionKey: sessKey, phase: "aborted" });
              }
              const remRes = await invokeGatewayRpc(
                "hub.sidebarMessage",
                { type: "removeQueuedPrompt", sessionKey: sessKey, itemId: item.id },
                "sidebar"
              );
              const remMsg = Array.isArray(remRes?.messages)
                ? remRes.messages.find((x) => x.type === "promptQueueUpdated")
                : null;
              if (remMsg?.queue) hubPromptQueuesBySessionKey[sessKey] = remMsg.queue;
              renderDemandOrchestratorUi();
              renderUnifiedSidebarTree();
              const tH = item.targetHarness || chosenHarness;
              await dispatchInPlaceInspectorTurn({
                act,
                sessKey,
                text: item.displayPrompt || item.prompt,
                attachedItems: item.attachments || [],
                targetHarness: tH,
                modelObj: resolveCurrentVendorModel(tH),
                effortObj: resolveCurrentVendorEffort(tH),
                fastMode: Boolean(item.fastMode),
                stream,
                liveHud,
                sendBtn,
                stopBtn,
                ta,
                resolvedWorkspaceId,
                onTurnCountDelta: (d) => {
                  renderedTurnCount += d;
                },
              });
            })();
          });
          acts.appendChild(steerBtn);

          // 并行新开（Fork Parallel Session）
          const forkBtn = document.createElement("button");
          forkBtn.type = "button";
          forkBtn.className = "mhh-tdo-btn is-accent";
          forkBtn.dataset.queueAction = "fork-parallel";
          forkBtn.textContent = L("\u2442 \u5e76\u884c\u65b0\u5f00", "\u2442 Parallel");
          forkBtn.title = L(
            "\u4e0d\u6253\u65ad\u5f53\u524d\u5bf9\u8bdd\uff0c\u5728\u540c\u9879\u76ee\u4e0b\u7acb\u5373\u5e76\u884c\u542f\u52a8\u65b0\u4f1a\u8bdd\u540c\u65f6\u6267\u884c",
            "Keep current turn running and spawn a parallel sibling session in this project"
          );
          forkBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const fullForkPrompt = [String(item.prompt || "").trim(), formatAttachmentsPromptSection(item.attachments || [])]
              .filter(Boolean)
              .join("\n\n");
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "forkParallelSessionFromPrompt",
                sessionKey: sessKey,
                queueItemId: item.id,
                sourceHarness: act.harness,
                parentSessionId: act.sessionId,
                parentTitle: act.title || "",
                targetHarness: item.targetHarness || chosenHarness,
                projectPath: resolveEffectiveSessionProjectPath(sessKey, act) || hubFocusedProjectPath || "",
                projectName: act.projectName || hubFocusedProjectName || "",
                prompt: fullForkPrompt,
                modelId: item.modelId || resolveCurrentVendorModel(item.targetHarness || chosenHarness).id,
                thinkingEffort: item.thinkingEffort || resolveCurrentVendorEffort(item.targetHarness || chosenHarness).id,
                fastMode: Boolean(item.fastMode),
              },
              "sidebar"
            ).then((r) => {
              const m = Array.isArray(r?.messages) ? r.messages.find((x) => x.type === "parallelSessionForked") : null;
              if (m?.queue) hubPromptQueuesBySessionKey[sessKey] = m.queue;
              renderDemandOrchestratorUi();
              void refreshTopbarMeta(true);
            });
          });
          acts.appendChild(forkBtn);

          // 撤回草稿（Withdraw to Composer without losing 1 char）
          const withdrawBtn = document.createElement("button");
          withdrawBtn.type = "button";
          withdrawBtn.className = "mhh-tdo-btn";
          withdrawBtn.dataset.queueAction = "withdraw";
          withdrawBtn.textContent = "\u00d7";
          withdrawBtn.title = L("\u64a4\u56de\u81f3\u8f93\u5165\u6846\u7f16\u8f91", "Withdraw back to composer input");
          withdrawBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "removeQueuedPrompt", sessionKey: sessKey, itemId: item.id },
              "sidebar"
            ).then((r) => {
              const m = Array.isArray(r?.messages) ? r.messages.find((x) => x.type === "promptQueueUpdated") : null;
              if (m?.queue) hubPromptQueuesBySessionKey[sessKey] = m.queue;
              const restoredTxt = m?.removed?.displayPrompt || item.displayPrompt || item.prompt || "";
              if (restoredTxt) {
                ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${restoredTxt}` : restoredTxt;
                draftTextBySessionKey.set(sessKey, ta.value);
                autoResizeTextarea();
              }
              if (Array.isArray(m?.removed?.attachments) && m.removed.attachments.length > 0) {
                addAttachmentsForSession(sessKey, m.removed.attachments);
                renderAttachmentsUi();
              }
              renderDemandOrchestratorUi();
              renderUnifiedSidebarTree();
              ta.focus();
            });
          });
          acts.appendChild(withdrawBtn);

          row.append(idxEl, bodyEl, stPill, acts);
          qListEl.appendChild(row);
        });
        demandDeck.appendChild(qListEl);
      }
    };
    activeDemandOrchestratorRefresh = renderDemandOrchestratorUi;

    const submitComposer = () => {
      const text = ta.value.trim();
      const attached = [...(pendingAttachmentsBySessionKey.get(sessKey) || [])];
      if (!text && attached.length === 0) {
        ta.focus();
        return;
      }
      const curModel = resolveCurrentVendorModel(chosenHarness);
      const curEffort = resolveCurrentVendorEffort(chosenHarness);
      const curFast = isCurrentVendorFast(chosenHarness);
      const existingQueue = hubPromptQueuesBySessionKey[sessKey] || [];
      const shouldEnqueue = isSessionCurrentlyBusy(sessKey, act) || existingQueue.some((x) => x.status === "queued");

      if (composerExecutionTarget !== "local") {
        const matchedRemote = cachedOrcaRuntimeHosts.find((h) => h.id === composerExecutionTarget);
        if (matchedRemote) {
          ta.value = "";
          draftTextBySessionKey.delete(sessKey);
          pendingAttachmentsBySessionKey.delete(sessKey);
          renderAttachmentsUi();
          autoResizeTextarea();
          void (async () => {
            try {
              const bridge = await resolveOrcaRendererBridge();
              const st = bridge.mainStore?.getState?.();
              const wsTarget = resolveOrcaWorkspaceTarget(st, act.projectPath, resolvedWorkspaceId || act.workspaceId);
              if (wsTarget?.id && typeof bridge.launchStructuredNativeChat === "function") {
                const builtLaunch = buildClientOrcaLaunchChoice(chosenHarness, curModel.id, curEffort.id, curFast);
                const fullPrompt = [text, formatAttachmentsPromptSection(attached)].filter(Boolean).join("\n\n");
                bridge.launchStructuredNativeChat(wsTarget.id, chosenHarness, {
                  requestId: crypto.randomUUID(),
                  executionHostId: matchedRemote.id,
                  prompt: fullPrompt,
                  promptDelivery: "send",
                  launchOptions: builtLaunch.choice,
                });
                closeThreadInspector({ reason: "user-explicit" });
                showTopToast(
                  L(
                    `\u2601 \u5df2\u6d3e\u53d1\u81f3\u4e91\u7aef/\u8fdc\u7a0b\u73af\u5883 ${matchedRemote.name || matchedRemote.id}`,
                    `\u2601 Dispatched to Cloud/Remote runtime ${matchedRemote.name || matchedRemote.id}`
                  )
                );
                return;
              }
            } catch {}
          })();
          if (matchedRemote) return;
        } else if (composerExecutionTarget === "cloud") {
          showTopToast(
            L(
              "\u2601 \u5c1a\u672a\u914d\u5bf9\u8fdc\u7a0b Orca \u4e91\u4e3b\u673a\uff0c\u5df2\u81ea\u52a8\u4f7f\u7528\u672c\u5730\u5f15\u64ce\u6267\u884c\uff08\u53ef\u5728\u300c\u4e91\u7aef \u25be\u300d\u6253\u5f00\u4e91\u63a7\u5236\u53f0\uff09",
              "\u2601 No remote Orca Cloud host paired yet; executing locally (open Cloud Console from Cloud \u25be)"
            )
          );
        }
      }

      if (shouldEnqueue) {
        void (async () => {
          const enqRes = await invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "enqueueSessionPrompt",
              sessionKey: sessKey,
              harness: act.harness,
              sessionId: act.sessionId,
              projectPath: resolveEffectiveSessionProjectPath(sessKey, act) || hubFocusedProjectPath || "",
              projectName: act.projectName || hubFocusedProjectName || "",
              prompt: text,
              displayPrompt: text,
              attachments: attached,
              targetHarness: chosenHarness,
              modelId: curModel.id,
              thinkingEffort: curEffort.id,
              fastMode: curFast,
              permissionMode: composerPermissionMode,
            },
            "sidebar"
          );
          const enqMsg = Array.isArray(enqRes?.messages)
            ? enqRes.messages.find((m) => m && m.type === "promptQueueUpdated")
            : null;
          if (!enqMsg || enqMsg.ok === false) {
            showTopToast(enqMsg?.error || L("\u52a0\u5165\u961f\u5217\u5931\u8d25", "Failed to queue prompt"));
            return;
          }
          // 先确认持久化成功，再清空输入框，保证 0% 提示词丢失
          hubPromptQueuesBySessionKey[sessKey] = enqMsg.queue || [];
          ta.value = "";
          draftTextBySessionKey.delete(sessKey);
          pendingAttachmentsBySessionKey.delete(sessKey);
          renderAttachmentsUi();
          autoResizeTextarea();
          renderDemandOrchestratorUi();
          renderUnifiedSidebarTree();
          // 若后端核实该会话实际上已无活跃运行进程且未被外部 IDE 锁占用，立即自动解锁并排空执行本次消息
          if (enqMsg.actuallyBusy === false && !enqMsg.externallyLocked) {
            const staleStream = activeInspectorStreamsBySessionKey.get(sessKey);
            if (staleStream && !staleStream.finished && typeof staleStream.settleOrphaned === "function") {
              staleStream.settleOrphaned();
            }
            const turnsArr = Array.isArray(act?.turns) ? act.turns : [];
            if (turnsArr.length > 0 && turnsArr[turnsArr.length - 1]?.isThinkingOnly) {
              turnsArr[turnsArr.length - 1].isThinkingOnly = false;
            }
          }
          if (!isSessionCurrentlyBusy(sessKey, act) || (enqMsg.actuallyBusy === false && !enqMsg.externallyLocked)) {
            void maybeAutoDrainSessionQueue(sessKey);
          }
        })();
        return;
      }

      ta.value = "";
      draftTextBySessionKey.delete(sessKey);
      pendingAttachmentsBySessionKey.delete(sessKey);
      renderAttachmentsUi();
      autoResizeTextarea();
      void dispatchInPlaceInspectorTurn({
        act,
        sessKey,
        text,
        attachedItems: attached,
        targetHarness: chosenHarness,
        modelObj: curModel,
        effortObj: curEffort,
        fastMode: curFast,
        stream,
        liveHud,
        sendBtn,
        stopBtn,
        ta,
        resolvedWorkspaceId,
        onTurnCountDelta: (d) => {
          renderedTurnCount += d;
        },
      });
    };

    ta.addEventListener("input", () => {
      plusMenu.hidden = true;
      recordTaSelection();
      draftTextBySessionKey.set(sessKey, ta.value);
      autoResizeTextarea();
      syncPwcSuggestBar();
      setInspectorSendBtnState(sendBtn, isSessionCurrentlyBusy(sessKey, act), stopBtn);
      const atMatch = ta.value.slice(0, ta.selectionStart || ta.value.length).match(/(?:^|\s)@([^\s]*)$/);
      if (atMatch) {
        mentionSelectedIndex = 0;
        renderMentionCandidates(atMatch[1]);
      } else {
        mentionPop.hidden = true;
      }
    });
    // Codex 1:1 剪贴板粘贴体验：直接 Cmd+V 粘贴截图/复制的图片或 Finder 文件自动转为页内可预览可复制附件芯片
    ta.addEventListener("paste", (ev) => {
      const cd = ev.clipboardData;
      if (!cd) return;
      const dtFiles = Array.from(cd.files || []);
      const localPaths = [];
      const imageBlobs = [];
      for (const f of dtFiles) {
        let diskPath = "";
        try {
          diskPath = window.api?.fs?.getPathForFile?.(f) || "";
        } catch {}
        if (!diskPath && typeof f.path === "string") diskPath = f.path;
        if (diskPath) {
          localPaths.push({ path: diskPath, name: f.name || "", size: f.size || 0 });
        } else if (String(f.type || "").startsWith("image/")) {
          imageBlobs.push(f);
        }
      }
      if (imageBlobs.length === 0 && localPaths.length === 0 && cd.items) {
        for (const it of Array.from(cd.items)) {
          if (it.kind === "file" && String(it.type || "").startsWith("image/")) {
            const blob = it.getAsFile();
            if (blob) imageBlobs.push(blob);
          }
        }
      }
      if (localPaths.length > 0) {
        ev.preventDefault();
        void (async () => {
          const enriched = [];
          for (let i = 0; i < localPaths.length; i++) {
            const lp = localPaths[i];
            const srcFile = dtFiles.find((df) => df && df.name === lp.name) || dtFiles[i];
            const dataUrl = srcFile ? await readImageBlobAsDataUrl(srcFile) : "";
            enriched.push(dataUrl ? { ...lp, dataUrl } : lp);
          }
          const items = await normalizeAttachmentPaths(enriched);
          if (items.length) {
            addAttachmentsForSession(sessKey, items);
            renderAttachmentsUi();
            showTopToast(L(`\u5df2\u7c98\u8d34 ${items.length} \u4e2a\u9644\u4ef6`, `Pasted ${items.length} attachment(s)`));
          }
        })();
        return;
      }
      if (imageBlobs.length > 0) {
        ev.preventDefault();
        void (async () => {
          const saved = [];
          for (const blob of imageBlobs) {
            try {
              const dataUrl = await readImageBlobAsDataUrl(blob);
              if (!dataUrl) continue;
              const info = await postClipboardAttachmentWithRetry({
                dataUrl,
                fileName: blob.name || "screenshot",
                mimeType: blob.type || "image/png",
              });
              if (info?.ok && info.path) saved.push({ ...info, dataUrl, isImage: true });
            } catch {}
          }
          if (saved.length > 0) {
            const normSaved = await normalizeAttachmentPaths(saved);
            addAttachmentsForSession(sessKey, normSaved.length ? normSaved : saved);
            renderAttachmentsUi();
            showTopToast(
              L(
                `\u2713 \u5df2\u7c98\u8d34 ${saved.length} \u5f20\u56fe\u7247\uff08\u70b9\u51fb\u5373\u53ef\u5728\u5f53\u524d\u9875\u9884\u89c8\uff09`,
                `\u2713 Pasted ${saved.length} image(s) (click to preview in-page)`
              )
            );
          }
        })();
      }
    });
    ta.addEventListener("keydown", (ev) => {
      if (!mentionPop.hidden && currentMentionMatches.length > 0) {
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault();
          mentionSelectedIndex =
            (mentionSelectedIndex + (ev.key === "ArrowDown" ? 1 : currentMentionMatches.length - 1)) %
            currentMentionMatches.length;
          for (const [ri, el] of [...mentionPop.children].entries()) {
            el.classList.toggle("is-active", ri === mentionSelectedIndex);
          }
          mentionPop.children[mentionSelectedIndex]?.scrollIntoView?.({ block: "nearest" });
          return;
        }
        if ((ev.key === "Enter" || ev.key === "Tab") && !ev.isComposing) {
          ev.preventDefault();
          selectMentionCandidate(currentMentionMatches[mentionSelectedIndex]);
          return;
        }
      }
      if (ev.key === "Escape" && (!mentionPop.hidden || !plusMenu.hidden)) {
        ev.preventDefault();
        ev.stopPropagation();
        mentionPop.hidden = true;
        plusMenu.hidden = true;
        return;
      }
      if (ev.key === "Escape" && !ta.value.trim()) {
        const runningStream = activeInspectorStreamsBySessionKey.get(sessKey);
        if (runningStream && !runningStream.finished) {
          ev.preventDefault();
          ev.stopPropagation();
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "abortInspectorTurn", requestId: runningStream.requestId, sessionKey: sessKey },
            "sidebar"
          );
          runningStream.applyPacket({ requestId: runningStream.requestId, sessionKey: sessKey, phase: "aborted" });
          return;
        }
      }
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitComposer();
      }
    });
    const abortActiveSessionTurnNow = () => {
      locallyAbortedSessionUntilByKey.set(sessKey, Date.now() + 8000);
      const runningStream = activeInspectorStreamsBySessionKey.get(sessKey);
      if (runningStream && !runningStream.finished) {
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          {
            type: "abortInspectorTurn",
            requestId: runningStream.requestId,
            sessionKey: sessKey,
          },
          "sidebar",
          { silent: true }
        );
        runningStream.applyPacket({ requestId: runningStream.requestId, sessionKey: sessKey, phase: "aborted" });
        return true;
      }
      return false;
    };
    stopBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      abortActiveSessionTurnNow();
    });
    sendBtn.addEventListener("click", (ev) => {
      if (sendBtn.dataset.actionMode === "stop") {
        ev.stopPropagation();
        if (!abortActiveSessionTurnNow()) {
          // 若是外部/残留 busy 态但无本地 streamRecord，直接解锁并刷新状态
          const turnsArr = Array.isArray(act?.turns) ? act.turns : [];
          if (turnsArr.length > 0 && turnsArr[turnsArr.length - 1]?.isThinkingOnly) {
            turnsArr[turnsArr.length - 1].isThinkingOnly = false;
          }
          populateLiveExecutionHud(liveHud, null);
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "abortInspectorTurn", sessionKey: sessKey },
            "sidebar",
            { silent: true }
          );
          refreshComposerTargetUi();
        }
        return;
      }
      submitComposer();
    });

    card.append(cardTopStrip, attWrap, mentionPop, plusMenu, ta, cardBar);
    composer.append(jumpLatestBtn, pwcSuggestBar, demandDeck, card);
    chatCol.appendChild(composer);
    workbench.append(chatCol, splitResizer, splitPane);
    threadInspector.appendChild(workbench);

    const existingRunningStream = activeInspectorStreamsBySessionKey.get(sessKey);
    if (existingRunningStream && !existingRunningStream.finished) {
      existingRunningStream.rebindDom({ stream, liveHud, sendBtn, stopBtn, ta, act, resolvedWorkspaceId });
    }

    activeComposerRefreshAttachments = () => {
      renderAttachmentsUi();
      syncPwcSuggestBar();
    };
    activeComposerFocusInput = () => {
      restoreTextareaFocusNonDisruptive();
      autoResizeTextarea();
    };
    activeComposerSetHarness = (nextHarness) => {
      chosenHarness = nextHarness;
      refreshComposerTargetUi();
    };

    renderAttachmentsUi();
    syncPwcSuggestBar();
    renderDemandOrchestratorUi();

    threadInspector.appendChild(turnDiffHoverCardEl);
    // 若重绘会话舞台时模型弹出框正处于打开状态，无缝迁移锚点与回调至新胶囊，杜绝旧锚点悬空跳向左上角
    if (!modelEffortPopover.hidden && activeModelPopoverContext?.mode === "inspector") {
      chosenHarness = modelEffortState.vendor;
      refreshComposerTargetUi();
      activeModelPopoverAnchor = modelEffortBtn;
      modelEffortBtn.classList.add("is-open");
      activeModelPopoverContext = {
        mode: "inspector",
        sourceVendor: act.harness,
        act,
        onTriggerContinuation: (targetV) => {
          chosenHarness = targetV;
          refreshComposerTargetUi();
          submitComposer();
        },
      };
      requestAnimationFrame(() => positionModelEffortPopover());
    }

    if (lastOpenSplitSpec && lastOpenSplitSpec.sessKey === sessKey && lastOpenSplitSpec.filePath) {
      void activeOpenSplitFileFn(lastOpenSplitSpec);
    }

    const triggerSessionWarmPipePrewarm = () => {
      if (disposed || chosenHarness !== act.harness) return;
      if (chosenHarness !== "antigravity" && chosenHarness !== "claude") return;
      if (isSessionCurrentlyBusy(sessKey, act)) return;
      const curModel = resolveCurrentVendorModel(chosenHarness);
      const curEffort = resolveCurrentVendorEffort(chosenHarness);
      const curFast = isCurrentVendorFast(chosenHarness);
      void invokeGatewayRpc(
        "hub.sidebarMessage",
        {
          type: "prewarmInspectorTurn",
          sourceHarness: act.harness,
          sessionId: act.sessionId,
          targetHarness: chosenHarness,
          projectPath: resolveEffectiveSessionProjectPath(sessKey, act),
          modelId: curModel.id,
          thinkingEffort: curEffort.id,
          fastMode: curFast,
          permissionMode: composerPermissionMode,
        },
        "sidebar"
      ).catch(() => {});
    };
    ta.addEventListener("focus", triggerSessionWarmPipePrewarm);
    if (document.hasFocus()) {
      window.setTimeout(triggerSessionWarmPipePrewarm, 180);
    }

    requestAnimationFrame(() => {
      autoResizeTextarea();
      stream.scrollTop = stream.scrollHeight;
    });

    // [ZH] 跨端全自动实时会话与思维链同步：SSE `hub.changed` 毫秒级触发 + 自适应活跃尾随（运行/推理中 1s、空闲可见 2.8s），全量签名对账不丢轮次、不重复气泡、不跳回顶部、不打断输入草稿与已展开思维链
    // [EN] Always-alive cross-window conversation & Chain-of-Thought sync: instant SSE trigger + adaptive tailing (1s when running/thinking, 2.8s when idle) with zero-jump scroll preservation
    let pullInFlight = false;
    const reconcileInspectorTurnsDom = (freshTurns, fresh, freshLiveRunning) => {
      const prevStreamScrollTop = stream.scrollTop;
      const wasNearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 140;
      if (freshTurns.length === 0) return;

      const placeholder = stream.querySelector('[data-empty-placeholder="1"]');
      if (placeholder) placeholder.remove();

      const existingEls = [...stream.querySelectorAll(":scope > .mhh-ti-turn")];
      const userToggleMap = new Map();
      const prevSeenKeys = new Set();
      const keyedPool = new Map();
      for (const el of existingEls) {
        if (el.dataset.turnTransientError === "1") continue;
        const key = el.dataset.turnKey || "";
        if (key) {
          prevSeenKeys.add(key);
          if (!keyedPool.has(key)) keyedPool.set(key, []);
          keyedPool.get(key).push(el);
        }
        const oldCot = el.querySelector(".mhh-ti-cot");
        if (key && oldCot?.dataset.userToggled === "1") {
          userToggleMap.set(key, Boolean(!oldCot.querySelector(".mhh-ti-cot-body")?.hidden));
        }
      }

      const desiredEls = [];
      for (let i = 0; i < freshTurns.length; i += 1) {
        const turnData = freshTurns[i];
        const isLatest = i === freshTurns.length - 1;
        const wantLiveFrontier = Boolean(
          turnData.role !== "user" && isLatest && (freshLiveRunning || turnData.isThinkingOnly)
        );
        const wantSig = computeTurnRenderSignature(turnData);
        const turnKey = computeTurnIdentityKey(turnData, i);
        const bucket = keyedPool.get(turnKey);
        const matchedEl = bucket && bucket.length > 0 ? bucket.shift() : null;

        if (
          matchedEl &&
          matchedEl.dataset.turnSig === wantSig &&
          matchedEl.dataset.turnLiveFrontier === (wantLiveFrontier ? "1" : "0")
        ) {
          desiredEls.push(matchedEl);
          continue;
        }

        const hasUserToggle = userToggleMap.has(turnKey);
        const forcedOpenState = hasUserToggle ? userToggleMap.get(turnKey) : undefined;
        const nextEl = createTurnDomElement(turnData, fresh, resolvedWorkspaceId, {
          isLatestTurn: isLatest,
          isLiveRunning: freshLiveRunning,
          turnIndex: i,
          ...(hasUserToggle ? { forceExpanded: forcedOpenState } : {}),
        });
        if (hasUserToggle) {
          const repCot = nextEl.querySelector(".mhh-ti-cot");
          if (repCot) repCot.dataset.userToggled = "1";
        }
        if (matchedEl && matchedEl.parentNode === stream) {
          replaceTurnElementPreservingScroll(stream, nextEl, matchedEl, {
            autoFollowStreamBottom: wasNearBottom,
            isLiveFrontier: wantLiveFrontier,
          });
        }
        desiredEls.push(nextEl);

        if (
          isLatest &&
          !freshLiveRunning &&
          !turnData.isThinkingOnly &&
          !prevSeenKeys.has(turnKey) &&
          turnData?.role !== "user" &&
          turnData?.body
        ) {
          speakAssistantReplyNaturally(turnData.body);
        }
      }

      for (const leftoverList of keyedPool.values()) {
        for (const staleEl of leftoverList) {
          staleEl.remove();
        }
      }
      for (const el of existingEls) {
        if (!el.dataset.turnKey && el.dataset.turnTransientError !== "1" && !desiredEls.includes(el)) {
          el.remove();
        }
      }

      let cursorNode = liveHud;
      for (let idx = desiredEls.length - 1; idx >= 0; idx -= 1) {
        const node = desiredEls[idx];
        if (node.parentNode !== stream || node.nextElementSibling !== cursorNode) {
          stream.insertBefore(node, cursorNode);
        }
        cursorNode = node;
      }
      renderedTurnCount = freshTurns.length;
      if (wasNearBottom) {
        stream.scrollTop = stream.scrollHeight;
      } else {
        stream.scrollTop = prevStreamScrollTop;
      }
    };

    const scheduleNextAdaptiveTail = (isFast) => {
      if (
        disposed ||
        threadInspector.hidden ||
        !activeInspectedConversation ||
        `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` !== sessKey
      ) {
        return;
      }
      if (liveInspectorTailTimer) {
        clearTimeout(liveInspectorTailTimer);
        liveInspectorTailTimer = 0;
      }
      const delayMs = isFast ? 1000 : 2800;
      liveInspectorTailTimer = window.setTimeout(() => {
        liveInspectorTailTimer = 0;
        if (!document.hidden || isFast) {
          void pullActiveInspectorLiveTail();
        } else {
          scheduleNextAdaptiveTail(false);
        }
      }, delayMs);
    };

    const pullActiveInspectorLiveTail = async () => {
      if (
        disposed ||
        threadInspector.hidden ||
        !activeInspectedConversation ||
        `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` !== sessKey
      ) {
        stopLiveInspectorTailTimer();
        return;
      }
      const inFlightStream = activeInspectorStreamsBySessionKey.get(sessKey);
      if (inFlightStream && !inFlightStream.finished) {
        scheduleNextAdaptiveTail(true);
        return;
      }
      if (pullInFlight) return;
      pullInFlight = true;
      let nextFast = false;
      try {
        const resp = await fetch(`${ORIGIN}/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
          body: JSON.stringify({
            name: "hub.sidebarMessage",
            input: {
              type: "openSession",
              harness: act.harness,
              sessionId: act.sessionId,
              projectPath: resolveEffectiveSessionProjectPath(sessKey, act),
              silentTail: true,
            },
          }),
        });
        if (resp.ok) {
          const payload = await resp.json();
          const fresh = payload?.domAction;
          if (
            fresh &&
            fresh.sessionId === act.sessionId &&
            !threadInspector.hidden &&
            activeInspectedConversation &&
            `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === sessKey
          ) {
            const stillStreaming = activeInspectorStreamsBySessionKey.get(sessKey);
            if (!stillStreaming || stillStreaming.finished) {
              applySessionWorktreeOverrideToAct(sessKey, fresh);
              activeInspectedConversation = fresh;
              sessionPayloadCache.set(sessKey, fresh);
              const freshLiveRunning = fresh.liveTelemetry?.activityState === "running";
              populateLiveExecutionHud(liveHud, resolveEffectiveLiveTelemetry(fresh));
              syncQuietFilesBtn(fresh.files);
              nativeWorkspaceBtn.hidden = !launchedTabBySessionKey.has(sessKey);
              const freshTurns = Array.isArray(fresh.turns) ? fresh.turns : [];
              reconcileInspectorTurnsDom(freshTurns, fresh, freshLiveRunning);
              const tailTurn = freshTurns[freshTurns.length - 1];
              nextFast = Boolean(freshLiveRunning || tailTurn?.isThinkingOnly);
            }
          }
        }
      } catch {} finally {
        pullInFlight = false;
        scheduleNextAdaptiveTail(nextFast);
      }
    };

    activeInspectorPullFn = pullActiveInspectorLiveTail;
    activeInspectorPatchSameSessionFn = (nextAct) => {
      applySessionWorktreeOverrideToAct(sessKey, nextAct);
      activeInspectedConversation = nextAct;
      sessionPayloadCache.set(sessKey, nextAct);
      titleEl.textContent = nextAct.title || nextAct.sessionId;
      metaEl.textContent = [nextAct.projectName, nextAct.meta].filter(Boolean).join(" \u00b7 ");
      const freshLiveRunning = nextAct.liveTelemetry?.activityState === "running";
      populateLiveExecutionHud(liveHud, resolveEffectiveLiveTelemetry(nextAct));
      syncQuietFilesBtn(nextAct.files);
      syncWorktreeTopBtn();
      nativeWorkspaceBtn.hidden = !launchedTabBySessionKey.has(sessKey);
      const freshTurns = Array.isArray(nextAct.turns) ? nextAct.turns : [];
      reconcileInspectorTurnsDom(freshTurns, nextAct, freshLiveRunning);
      renderDemandOrchestratorUi();
      refreshComposerTargetUi();
    };
    const initialTailTurn = turns[turns.length - 1];
    scheduleNextAdaptiveTail(Boolean(isLiveRunningNow || initialTailTurn?.isThinkingOnly));
  }

  // 在中栏 `#mhh-orca-thread-inspector` 全域支持文件与文件夹拖放附件（涵盖 Finder、右栏资源管理器、右栏 Nexus 芯片与左栏文件/目录）
  threadInspector.addEventListener("dragover", (ev) => {
    if (threadInspector.hidden || !activeInspectedConversation) return;
    if (!isFilesystemDragEvent(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    threadInspector.querySelector(".mhh-ti-card")?.classList.add("is-file-drop-over");
  });
  threadInspector.addEventListener("dragleave", (ev) => {
    if (!threadInspector.contains(ev.relatedTarget)) {
      threadInspector.querySelector(".mhh-ti-card")?.classList.remove("is-file-drop-over");
    }
  });
  threadInspector.addEventListener("drop", (ev) => {
    threadInspector.querySelector(".mhh-ti-card")?.classList.remove("is-file-drop-over");
    if (threadInspector.hidden || !activeInspectedConversation) return;
    if (!isFilesystemDragEvent(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const sessKey = `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`;
    void (async () => {
      const items = await extractDroppedFilesystemItems(ev);
      activeDragPayload = null;
      if (!items.length) return;
      const { added } = addAttachmentsForSession(sessKey, items);
      activeComposerRefreshAttachments?.();
      activeComposerFocusInput?.();
      const dirCnt = items.filter((i) => i.isDirectory).length;
      const fileCnt = items.length - dirCnt;
      const parts = [
        dirCnt ? `${dirCnt} folder${dirCnt > 1 ? "s" : ""}` : "",
        fileCnt ? `${fileCnt} file${fileCnt > 1 ? "s" : ""}` : "",
      ].filter(Boolean);
      showTopToast(
        added > 0
          ? `Attached ${parts.join(" & ")} to composer.`
          : `${parts.join(" & ")} already attached.`
      );
    })();
  });

  // [ZH] 在中栏打开真实会话：先只读检查是否已有原生标签页，严禁预先调用 `activateWorktree` 触发空白终端弹窗（彻底修复 Screenshot 7）
  // [EN] Open conversation in Center Stage: inspect open tabs read-only first; NEVER call `activateWorktree` on IDE transcripts (eliminates terminal pop-up bug)
  async function openRealConversationInOrca(act) {
    if (!act || !act.sessionId) return;
    const sessKey = `${act.harness}:${act.sessionId}`;
    if (lastOpenSplitSpec && lastOpenSplitSpec.sessKey !== sessKey) {
      lastOpenSplitSpec = null;
    }
    if (Array.isArray(act.turns) && act.turns.length > 0) {
      sessionPayloadCache.set(sessKey, act);
    }
    if (act.projectPath) {
      hubFocusedProjectPath = act.projectPath;
      syncRightTerminalDockHeader();
    }

    const bridge = await resolveOrcaRendererBridge();
    const st = bridge.mainStore?.getState?.();
    const wsTarget = resolveOrcaWorkspaceTarget(st, act.projectPath, act.workspaceId);

    // 若当前会话正处于原地流式回复生成途中，屏蔽迟到的 openConversationInOrca 全量重绘，保护实时流式气泡
    const activeStreamRec = activeInspectorStreamsBySessionKey.get(sessKey);
    if (
      !threadInspector.hidden &&
      activeInspectedConversation &&
      `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === sessKey &&
      activeStreamRec &&
      !activeStreamRec.finished
    ) {
      return;
    }

    // 2) [ZH] 关键修复：若当前会话已挂载于舞台且已有真实轮次，一律走原地增量补丁（0% 重建 `<textarea>`，绝不打断正在输入的文字、光标位置或中文输入法组合）
    //    [EN] Critical fix: When the same session is already mounted with turns, patch in-place without recreating `<textarea>` (zero typing/IME interruption)
    if (
      !threadInspector.hidden &&
      activeInspectedConversation &&
      `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === sessKey &&
      !threadInspector.querySelector('[data-empty-placeholder="1"]') &&
      typeof activeInspectorPatchSameSessionFn === "function"
    ) {
      activeInspectorPatchSameSessionFn(act);
      return;
    }

    renderConversationThreadInspector(act, wsTarget.id);
  }

  // 在 Orca 原生主页 / AI Vault 列表中无损隐藏内部子代理行与内部暂存桶，并将残余 `Unknown location` 分组头智能映射为真实归属项目或「独立会话」
  function filterInternalSubagentRows() {
    for (const grpHdr of document.querySelectorAll('[data-right-sidebar-panel] [data-state], [data-right-sidebar-panel] button')) {
      const hdrTxt = String(grpHdr.textContent || "").trim();
      if (/\.multi-harness-hub\/Conversations|\.orca-preparing/i.test(hdrTxt)) {
        const container = grpHdr.closest("[data-state]") || grpHdr;
        if (container instanceof HTMLElement) {
          container.dataset.mhhSubagentHidden = "1";
          container.style.display = "none";
        }
      }
    }

    const rows = document.querySelectorAll('[class*="group/session-row"]');
    const touchedContainers = new Set();
    const virtualContainers = new Set();

    for (const row of rows) {
      const text = String(row.textContent || "").trim();
      if (!text) continue;
      const titleEl = row.querySelector(".line-clamp-1");
      const rowTitle = String(titleEl?.textContent || "").trim();
      const previewEl = row.querySelector(".line-clamp-2");
      const vRow = row.closest(".ai-vault-session-row");
      if (vRow?.parentElement) virtualContainers.add(vRow.parentElement);

      const rowSig = `${rowTitle.slice(0, 96)}::${text.slice(0, 120)}::${subagentPrefixes.size}::${hubProjectsMeta.length}`;
      if (row.dataset.mhhCheckedSubagent === rowSig) continue;
      row.dataset.mhhCheckedSubagent = rowSig;

      let isInternalSubagent = false;
      const m =
        rowTitle.match(/^(?:Antigravity|Claude|Codex)\s+([0-9a-f]{8})$/i) ||
        text.match(/\b(?:Antigravity|Claude|Codex)\s+([0-9a-f]{8})(?=$|[^0-9a-f])/i);
      const hasSingleMsgHint = /(?:^|\D)1\s*(?:\u6761\u6d88\u606f|msgs?)\b/i.test(text);
      if (m && (subagentPrefixes.has(m[1].toLowerCase()) || hasSingleMsgHint)) {
        isInternalSubagent = true;
      } else if (
        rowTitle === "Reply with PONG only." ||
        rowTitle === "Reply with the single word PONG." ||
        (rowTitle.startsWith("# Conversation Context (") && hasSingleMsgHint) ||
        (text.includes("/.gemini/antigravity/brain/") &&
          (hasSingleMsgHint ||
            text.includes("summary sent to parent agent") ||
            text.includes("summary sent to the caller agent")))
      ) {
        isInternalSubagent = true;
      } else {
        if (titleEl && rowTitle.startsWith("# Conversation Context (")) {
          const cm = /^#\s*Conversation Context\s*\(([^)]*)\)?/i.exec(rowTitle);
          if (cm?.[1]) titleEl.textContent = `${cm[1].trim()} \u00b7 ${L("\u7eed\u63a5", "Continued")}`;
        }
        if (previewEl && /#\s*(?:Conversation|Parallel Demand)\s*Context\s*\(/i.test(previewEl.textContent || "")) {
          for (const sp of previewEl.querySelectorAll("span")) {
            const stxt = String(sp.textContent || "");
            if (/#\s*(?:Conversation|Parallel Demand)\s*Context\s*\(/i.test(stxt)) {
              sp.textContent = stxt
                .replace(/#\s*(?:Conversation|Parallel Demand)\s*Context\s*\([^)]*\)\s*/gi, "")
                .replace(/\bAssistant:\s*/i, "")
                .trim();
            }
          }
        }
      }

      if (isInternalSubagent) {
        row.dataset.mhhSubagentHidden = "1";
        row.style.display = "none";
        if (row.parentElement) touchedContainers.add(row.parentElement);
      } else if (row.dataset.mhhSubagentHidden === "1") {
        delete row.dataset.mhhSubagentHidden;
        row.style.display = "";
        if (row.parentElement) touchedContainers.add(row.parentElement);
      }
      if (row.parentElement) touchedContainers.add(row.parentElement);
    }

    const resolveProjectLabelForVisibleRows = (visRows) => {
      const matchedNames = new Set();
      for (const vr of visRows) {
        const vrTitle = String(vr.querySelector?.(".line-clamp-1")?.textContent || vr.textContent || "").trim();
        for (const p of hubProjectsMeta) {
          for (const s of p.sessions || []) {
            if (s.title && s.title.length >= 4 && (vrTitle.includes(s.title.slice(0, 24)) || s.title.includes(vrTitle.slice(0, 24)))) {
              matchedNames.add(p.folderBase || p.name);
            }
          }
        }
      }
      if (matchedNames.size === 1) return [...matchedNames][0];
      return L("\u72ec\u7acb\u4f1a\u8bdd", "Standalone");
    };

    // 1) Virtualized `ai-vault` flat sibling segments (`div[data-index]` group headers + `div[data-index].ai-vault-session-row`)
    const allVaultVirtRoots = new Set(virtualContainers);
    for (const vRoot of document.querySelectorAll('[data-right-sidebar-panel] [class*="ai-vault"]')) {
      for (const idxNode of vRoot.querySelectorAll("[data-index]")) {
        if (idxNode.parentElement) allVaultVirtRoots.add(idxNode.parentElement);
      }
    }
    for (const vc of allVaultVirtRoots) {
      const indexed = [...vc.querySelectorAll(":scope > [data-index]")].sort(
        (a, b) => Number(a.getAttribute("data-index") || 0) - Number(b.getAttribute("data-index") || 0)
      );
      let curHeader = null;
      let curRows = [];
      let hiddenCountDelta = 0;
      const setVirtualHeaderCollapsedHidden = (hdrEl, shouldHide) => {
        const inner = hdrEl.firstElementChild instanceof HTMLElement ? hdrEl.firstElementChild : hdrEl;
        if (shouldHide) {
          hdrEl.dataset.mhhSubagentHidden = "1";
          inner.style.display = "none";
        } else if (hdrEl.dataset.mhhSubagentHidden === "1") {
          delete hdrEl.dataset.mhhSubagentHidden;
          inner.style.display = "";
          hdrEl.style.display = "";
        }
      };
      const flushVirtualSegment = () => {
        if (!curHeader) return;
        const hdrText = String(curHeader.textContent || "");
        const isInternalBucket = /\.multi-harness-hub\/Conversations|\.orca-preparing/i.test(hdrText);
        const isUnknownBucket =
          /Unknown location/i.test(hdrText) || Boolean(curHeader.dataset.mhhOrigUnknownLabel);
        let origBadgeCount = null;
        let badgeEl = null;
        for (const sp of curHeader.querySelectorAll("span")) {
          const rawB = (sp.textContent || "").trim();
          if (sp.childElementCount === 0 && /^\d+$/.test(rawB)) {
            badgeEl = sp;
            if (!sp.dataset.mhhOrigCount) sp.dataset.mhhOrigCount = rawB;
            origBadgeCount = Number(sp.dataset.mhhOrigCount);
            break;
          }
        }
        const visRows = curRows.filter((r) => r.dataset.mhhSubagentHidden !== "1");
        const standaloneCount = Array.isArray(hubStandaloneSessions) ? hubStandaloneSessions.length : 0;
        const shouldHideHeader =
          isInternalBucket ||
          origBadgeCount === 0 ||
          (isUnknownBucket &&
            ((curRows.length > 0 && visRows.length === 0) ||
              (curRows.length === 0 && standaloneCount === 0)));
        if (shouldHideHeader) {
          if (Number.isFinite(origBadgeCount) && origBadgeCount > 0) {
            hiddenCountDelta += origBadgeCount;
          }
          setVirtualHeaderCollapsedHidden(curHeader, true);
        } else {
          setVirtualHeaderCollapsedHidden(curHeader, false);
          if (isUnknownBucket) {
            const replacement =
              visRows.length > 0
                ? resolveProjectLabelForVisibleRows(visRows)
                : L("\u72ec\u7acb\u4f1a\u8bdd", "Standalone");
            const titleSpan = curHeader.querySelector("span.truncate");
            if (titleSpan) {
              if (!curHeader.dataset.mhhOrigUnknownLabel) {
                curHeader.dataset.mhhOrigUnknownLabel = titleSpan.textContent || "Unknown location";
              }
              if (titleSpan.textContent !== replacement) {
                titleSpan.textContent = replacement;
                titleSpan.dataset.mhhRewrittenUnknown = "1";
              }
            }
            if (curRows.length === 0 && badgeEl && Number.isFinite(origBadgeCount) && origBadgeCount > standaloneCount) {
              hiddenCountDelta += origBadgeCount - standaloneCount;
              if (badgeEl.textContent !== String(standaloneCount)) {
                badgeEl.textContent = String(standaloneCount);
              }
            }
          }
          if (curRows.length > 0 && badgeEl && Number.isFinite(origBadgeCount)) {
            const hiddenInSeg = curRows.length - visRows.length;
            hiddenCountDelta += Math.max(0, hiddenInSeg);
            const adjusted = Math.max(visRows.length, origBadgeCount - hiddenInSeg);
            if ((badgeEl.textContent || "").trim() !== String(adjusted)) {
              badgeEl.textContent = String(adjusted);
            }
          }
        }
      };
      for (const item of indexed) {
        if (!item.classList.contains("ai-vault-session-row")) {
          flushVirtualSegment();
          curHeader = item;
          curRows = [];
        } else {
          const innerRow = item.querySelector('[class*="group/session-row"]');
          if (innerRow) curRows.push(innerRow);
        }
      }
      flushVirtualSegment();

      const vaultRoot = vc.closest('[class*="ai-vault"]');
      const searchInput = vaultRoot?.querySelector('input[type="search"], input[placeholder]');
      const isSearching = Boolean(searchInput && String(searchInput.value || "").trim());
      if (vaultRoot && !isSearching) {
        for (const bar of vaultRoot.children) {
          if (bar.contains(vc)) continue;
          for (const node of bar.querySelectorAll("span, div")) {
            if (node.childElementCount !== 0) continue;
            const raw = (node.textContent || "").trim();
            const m = raw.match(/^(\d+)\s+(sessions?|\u4e2a\u4f1a\u8bdd)$/i);
            if (!m && !node.dataset.mhhOrigTotalText) continue;
            if (!node.dataset.mhhOrigTotalText) {
              node.dataset.mhhOrigTotalText = raw;
            }
            const origM = node.dataset.mhhOrigTotalText.match(/^(\d+)\s+(sessions?|\u4e2a\u4f1a\u8bdd)$/i);
            if (!origM) continue;
            const origTotal = Number(origM[1]);
            const suffix = origM[2];
            const nextTotal = Math.max(0, origTotal - hiddenCountDelta);
            const nextLabel = `${nextTotal} ${suffix}`;
            if (node.textContent !== nextLabel) {
              node.textContent = nextLabel;
            }
          }
        }
      }
    }

    const seenGroups = new Set();
    for (const parent of touchedContainers) {
      const groupWrap = parent.closest?.("[data-state], #unknown-group");
      if (!groupWrap || seenGroups.has(groupWrap)) continue;
      seenGroups.add(groupWrap);
      const allGroupRows = groupWrap.querySelectorAll('[class*="group/session-row"]');
      if (!allGroupRows.length) continue;
      const visibleRows = Array.from(allGroupRows).filter((r) => r.dataset.mhhSubagentHidden !== "1");
      const visibleCount = visibleRows.length;
      if (/Unknown location/i.test(groupWrap.textContent || "") || groupWrap.dataset.mhhOrigUnknownLabel) {
        if (visibleCount === 0) {
          groupWrap.dataset.mhhSubagentHidden = "1";
          groupWrap.style.display = "none";
        } else {
          if (groupWrap.dataset.mhhSubagentHidden === "1") {
            delete groupWrap.dataset.mhhSubagentHidden;
            groupWrap.style.display = "";
          }
          const replacementTitle = resolveProjectLabelForVisibleRows(visibleRows);
          const walker = document.createTreeWalker(groupWrap, NodeFilter.SHOW_TEXT);
          let tn = walker.nextNode();
          while (tn) {
            const val = tn.nodeValue || "";
            if (/Unknown location/i.test(val)) {
              groupWrap.dataset.mhhOrigUnknownLabel = "Unknown location";
              tn.nodeValue = val.replace(/Unknown location/gi, replacementTitle);
              if (tn.parentElement) tn.parentElement.dataset.mhhRewrittenUnknown = "1";
            }
            tn = walker.nextNode();
          }
          for (const badge of groupWrap.querySelectorAll("span, div")) {
            if (
              badge.childElementCount === 0 &&
              /^\d+$/.test((badge.textContent || "").trim()) &&
              (Number((badge.textContent || "").trim()) === allGroupRows.length || badge.dataset.mhhOrigCount)
            ) {
              if (!badge.dataset.mhhOrigCount) {
                badge.dataset.mhhOrigCount = (badge.textContent || "").trim();
              }
              badge.textContent = String(visibleCount);
            }
          }
        }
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

  const BACKGROUND_SILENT_RPC_TYPES = new Set([
    "pollInspectorTurn",
    "prewarmInspectorTurn",
    "releaseWarmInspectorTurn",
    "syncOrcaAccountEnv",
    "ready",
    "syncHostUiContext",
  ]);

  // 通过回环网关调用后端 RPC（对瞬态热重载网络重连自动重试 1 次，且后台轮询绝不弹出 `Failed to fetch` 提示框风暴）
  async function invokeGatewayRpc(name, input, targetSurface = "sidebar", opts = {}) {
    const msgType = String(input?.type || "");
    const isSilentBg = Boolean(
      opts?.silent || name === "hub.pollState" || BACKGROUND_SILENT_RPC_TYPES.has(msgType)
    );
    const sendFetchOnce = async () => {
      const resp = await fetch(`${ORIGIN}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Mhh-Token": TOKEN,
        },
        body: JSON.stringify({ name, input: input || {} }),
      });
      if (!resp.ok) throw new Error(`Gateway RPC ${resp.status}`);
      return resp.json();
    };
    try {
      let res;
      try {
        res = await sendFetchOnce();
      } catch (firstErr) {
        const errTxt = String(firstErr?.message || firstErr || "");
        if (/failed to fetch|networkerror|load failed/i.test(errTxt)) {
          await new Promise((r) => window.setTimeout(r, 240));
          res = await sendFetchOnce();
        } else {
          throw firstErr;
        }
      }
      if (res && typeof res === "object") {
        if (Array.isArray(res.messages) && res.messages.length > 0 && targetSurface === "nexus") {
          try {
            vaultFrame.contentWindow?.postMessage(
              { type: "mhh:forwardedMessages", token: TOKEN, messages: res.messages },
              "*"
            );
          } catch {}
        }
        if (res.domAction) executeHostDomAction(res.domAction);
        if (res.toast) showTopToast(res.toast);
        if (res.modal) renderTopModal(res.modal, targetSurface, name);
        if (
          input &&
          [
            "togglePinSession",
            "renameSession",
            "confirmDeleteSession",
            "deleteProject",
            "forgetOfflineProject",
            "deleteFsEntry",
            "createFsEntry",
            "renameFsEntry",
            "renameProject",
            "moveSessionToProject",
            "mergeSessionHistories",
            "dissolveHistoryGroup",
            "addGroupMemoryNote",
            "executeContinuityMerger",
            "importDroppedPathsIntoProject",
            "setEcosystemConsentAndAlign",
            "createComposerWorktree",
          ].includes(msgType)
        ) {
          lastMetaRenderSig = "";
          void refreshTopbarMeta(true);
        }
      }
      return res;
    } catch (err) {
      if (!isSilentBg) {
        const rawErr = String(err?.message || "");
        const friendly = /failed to fetch|networkerror|load failed/i.test(rawErr)
          ? L(
              "\u672c\u5730\u5f15\u64ce\u6b63\u5728\u91cd\u8fde\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5",
              "Reconnecting to local Hub engine, please try again shortly."
            )
          : rawErr || "Hub request failed.";
        showTopToast(friendly);
      }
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
    sheet.className = spec.kind === "universalDiff" ? "mhh-top-sheet is-wide-diff" : "mhh-top-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.addEventListener("click", (e) => e.stopPropagation());

    const hdr = document.createElement("div");
    hdr.className = "mhh-top-hdr";
    const hdrLeft = document.createElement("div");
    const titleEl = document.createElement("h3");
    titleEl.className = "mhh-top-title";
    const memItemsCount = Array.isArray(spec.items) ? spec.items.length : 0;
    const memFilesCount = Array.isArray(spec.memoryFiles) ? spec.memoryFiles.length : 0;
    const memMemberCount = Array.isArray(spec.members) ? spec.members.length : 1;
    if (spec.kind === "universalDiff") {
      titleEl.textContent = spec.title || L("\u5185\u5bb9\u53d8\u66f4", "Changes");
    } else if (spec.kind === "mergedMemory") {
      const sTitle = spec.sessionTitle || String(spec.title || "").replace(/^Memory\s*·\s*/i, "") || "Conversation";
      titleEl.textContent = L(`\u8bb0\u5fc6\u4e2d\u67a2 · ${sTitle}`, `Unified Memory · ${sTitle}`);
    } else {
      titleEl.textContent = spec.title || "Multi-Harness Hub";
    }
    hdrLeft.appendChild(titleEl);
    const resolvedSubtitle =
      spec.kind === "mergedMemory"
        ? memMemberCount > 1
          ? L(
              `\u5df2\u5408\u5e76 ${memMemberCount} \u6bb5\u8de8\u6a21\u578b\u5bf9\u8bdd · \u8054\u901a ${memFilesCount} \u4efd\u5171\u4eab\u8bb0\u5fc6\u6e90 · ${memItemsCount} \u6761\u7ea6\u675f\u4e0e\u51b3\u7b56`,
              `${memMemberCount} linked conversations · ${memFilesCount} shared memory file(s) · ${memItemsCount} item(s)`
            )
          : L(
              `\u4e09\u7aef\u5171\u4eab\u8bb0\u5fc6\u5df2\u8054\u901a\uff08${memFilesCount} \u4efd\u8bb0\u5fc6\u6e90\uff09· \u81ea\u52a8\u63d0\u70bc ${memItemsCount} \u6761\u7ea6\u675f\u4e0e\u51b3\u7b56`,
              `3-way shared memory active (${memFilesCount} source file(s)) · ${memItemsCount} constraint(s) & decision(s)`
            )
        : spec.subtitle;
    if (resolvedSubtitle) {
      const subEl = document.createElement("div");
      subEl.className = "mhh-top-sub";
      subEl.textContent = resolvedSubtitle;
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

    const fallbackExecCopy = (str) => {
      try {
        const ta = document.createElement("textarea");
        ta.value = str;
        ta.setAttribute("readonly", "readonly");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return Boolean(ok);
      } catch {
        return false;
      }
    };

    const copyText = (val) => {
      const str = String(val || "");
      const okMsg = L("\u5df2\u590d\u5236\u8bb0\u5fc6\u4e0a\u4e0b\u6587", "Copied to clipboard.");
      const failMsg = L("\u526a\u8d34\u677f\u6682\u4e0d\u53ef\u7528", "Clipboard unavailable.");
      void (async () => {
        try {
          if (typeof window.api?.clipboard?.writeText === "function") {
            await window.api.clipboard.writeText(str);
            showTopToast(okMsg);
            return;
          }
        } catch {}
        try {
          if (typeof navigator.clipboard?.writeText === "function") {
            await navigator.clipboard.writeText(str);
            showTopToast(okMsg);
            return;
          }
        } catch {}
        if (fallbackExecCopy(str)) {
          showTopToast(okMsg);
          return;
        }
        try {
          const hostRes = await invokeGatewayRpc(
            "hub.sidebarMessage",
            { type: "copyToSystemClipboard", text: str },
            "sidebar"
          );
          const hit = Array.isArray(hostRes?.messages)
            ? hostRes.messages.find((m) => m && m.type === "clipboardCopied")
            : null;
          if (hit?.ok) {
            showTopToast(okMsg);
            return;
          }
        } catch {}
        showTopToast(failMsg);
      })();
    };

    if (spec.kind === "universalDiff") {
      titleEl.textContent = spec.title || L("\u5185\u5bb9\u53d8\u66f4", "Changes");
    } else if (spec.kind === "mergedMemory") {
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

      const memFiles = Array.isArray(spec.memoryFiles) ? spec.memoryFiles : [];
      if (memFiles.length > 0) {
        const filesBar = document.createElement("div");
        filesBar.className = "mhh-mm-files-bar";
        for (const mf of memFiles) {
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "mhh-mm-file-pill";
          pill.title = `${mf.filePath}\n${L("\u5355\u51fb\u5728\u4f1a\u8bdd\u53f3\u4fa7\u5206\u5c4f\u9605\u8bfb\u8bb0\u5fc6\u539f\u6587", "Click to inspect memory file in Split View")}`;
          pill.appendChild(buildFileTypeBadgeNode(mf.filePath || mf.title));
          const tSpan = document.createElement("span");
          tSpan.textContent = mf.title;
          const sSpan = document.createElement("span");
          sSpan.className = "mhh-mm-file-sub";
          sSpan.textContent =
            mf.scope === "project-shared"
              ? L("\u4e09\u7aef\u4e2d\u67a2", "3-Way Hub")
              : mf.scope === "workspace"
                ? L("\u9879\u76ee\u89c4\u5219", "Workspace")
                : mf.scope === "global"
                  ? L("\u5168\u5c40\u89c4\u5219", "Global")
                  : L("\u6a21\u578b\u8bb0\u5fc6", "Agent Mem");
          pill.append(tSpan, sSpan);
          pill.addEventListener("click", () => {
            closeTopModal();
            void openFileInSessionSplitPane({
              filePath: mf.filePath,
              label: mf.title,
              repoRoot: spec.projectPath || "",
            });
          });
          filesBar.appendChild(pill);
        }
        body.appendChild(filesBar);
      }

      const kindLabelFor = (k) => {
        if (k === "requirement") return L("\u7ea6\u675f", "CONSTRAINT");
        if (k === "decision") return L("\u51b3\u7b56", "DECISION");
        if (k === "task") return L("\u5f85\u529e", "TASK");
        if (k === "proposal") return L("\u65b9\u6848", "PROPOSAL");
        if (k === "fact") return L("\u4e8b\u5b9e", "FACT");
        return L("\u8bb0\u5fc6", "NOTE");
      };

      const list = document.createElement("div");
      list.className = "mhh-top-list";
      const items = Array.isArray(spec.items) ? spec.items : [];
      if (!items.length) {
        const empty = document.createElement("div");
        empty.style.opacity = "0.75";
        empty.style.fontSize = "12px";
        empty.style.lineHeight = "1.5";
        empty.textContent = L(
          "\u9879\u76ee\u5171\u4eab\u8bb0\u5fc6\uff08SHARED_MEMORY.md\uff09\u5df2\u81ea\u52a8\u5728\u540e\u53f0\u4e3a Antigravity\u3001Codex\u3001Claude \u5b9e\u65f6\u5bf9\u9f50\u3002\u4f60\u4e5f\u53ef\u5728\u4e0b\u65b9\u7528\u4e00\u53e5\u81ea\u7136\u8bed\u8a00\u9489\u4f4f\u957f\u671f\u89c4\u5219\u3002",
          "SHARED_MEMORY.md is automatically synced across Antigravity, Codex, and Claude. Add a permanent constraint or decision below in plain language."
        );
        list.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = `mhh-mm-card${item.pinned ? " is-pinned" : ""}`;
          const topRow = document.createElement("div");
          topRow.className = "mhh-mm-card-top";
          const tag = document.createElement("span");
          tag.className = `mhh-mm-tag kind-${item.kind || "note"}`;
          const srcHint = item.pinned
            ? L(" · \u5df2\u9489\u4f4f", " · PINNED")
            : item.autoExtracted
              ? L(" · \u81ea\u52a8\u63d0\u70bc", " · AUTO")
              : "";
          tag.textContent = `${kindLabelFor(item.kind)}${srcHint}`;

          const cardActs = document.createElement("div");
          cardActs.className = "mhh-mm-card-acts";
          const pinToggle = document.createElement("button");
          pinToggle.type = "button";
          pinToggle.className = "mhh-rtd-btn";
          pinToggle.textContent = item.pinned ? L("\u5df2\u9489", "Pinned") : L("\u9489\u4f4f", "Pin");
          pinToggle.title = L("\u9489\u4f4f/\u53d6\u6d88\u9489\u4f4f\u8be5\u6761\u8bb0\u5fc6", "Toggle pin on this memory item");
          pinToggle.addEventListener("click", () => {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "amendGroupMemoryItem", targetKey: spec.targetKey, itemId: item.id, op: "pin" },
              "sidebar"
            );
          });
          const hideToggle = document.createElement("button");
          hideToggle.type = "button";
          hideToggle.className = "mhh-rtd-btn";
          hideToggle.textContent = "✕";
          hideToggle.title = L("\u4ece\u8bb0\u5fc6\u6e05\u5355\u79fb\u9664", "Dismiss this memory item");
          hideToggle.addEventListener("click", () => {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "amendGroupMemoryItem", targetKey: spec.targetKey, itemId: item.id, op: "hide" },
              "sidebar"
            );
          });
          cardActs.append(pinToggle, hideToggle);
          topRow.append(tag, cardActs);

          const txt = document.createElement("div");
          txt.style.fontSize = "12.4px";
          txt.style.lineHeight = "1.46";
          txt.textContent = item.text;
          card.append(topRow, txt);
          list.appendChild(card);
        }
      }
      body.appendChild(list);

      // [ZH] 零心智负担自然语言记忆栏：一句自然语言回车即可自动分类并同步至会话记忆与 SHARED_MEMORY.md
      // [EN] Zero-friction natural-language memory bar: syncs directly to conversation memory & SHARED_MEMORY.md
      const nlForm = document.createElement("form");
      nlForm.style.display = "flex";
      nlForm.style.gap = "8px";
      const noteIn = document.createElement("input");
      noteIn.type = "text";
      noteIn.className = "mhh-top-input";
      noteIn.style.flex = "1";
      noteIn.placeholder = L(
        "\u7528\u81ea\u7136\u8bed\u8a00\u8865\u5145\u957f\u671f\u7ea6\u675f\u6216\u51b3\u7b56\uff08\u56de\u8f66\u81ea\u52a8\u540c\u6b65\u4e09\u7aef\u5171\u4eab\u8bb0\u5fc6\uff09\u2026",
        "Add a constraint or decision in plain language (Enter syncs across all 3 harnesses)…"
      );
      const pinBtn = document.createElement("button");
      pinBtn.type = "submit";
      pinBtn.className = "mhh-top-btn";
      pinBtn.textContent = L("\u540c\u6b65 ↵", "Sync ↵");
      nlForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const val = noteIn.value.trim();
        if (!val) return noteIn.focus();
        noteIn.value = "";
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          {
            type: "addGroupMemoryNote",
            targetKey: spec.targetKey,
            projectPath: spec.projectPath || "",
            projectName: spec.projectName || "",
            kind: "auto",
            text: val,
            pinned: true,
          },
          "sidebar"
        );
      });
      nlForm.append(noteIn, pinBtn);
      body.appendChild(nlForm);

      addBtn(L("\u5173\u95ed", "Close"), "ghost", closeTopModal);
      if (spec.projectPath) {
        addBtn(L("\u7f16\u8f91 SHARED_MEMORY", "Edit SHARED_MEMORY"), "ghost", () => {
          closeTopModal();
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "openProjectMemory",
              projectPath: spec.projectPath,
              projectName: spec.projectName || "",
            },
            "sidebar"
          );
        });
      }
      addBtn(L("\u590d\u5236\u8bb0\u5fc6\u4e0a\u4e0b\u6587", "Copy Context"), "primary", () => copyText(spec.contextCopy || ""));
    } else if (spec.kind === "omniSearch") {
      const input = document.createElement("input");
      input.type = "search";
      input.className = "mhh-top-input";
      input.placeholder = L(
        "\u8de8 Antigravity\u3001Codex\u3001Claude \u641c\u7d22\u9879\u76ee\u3001\u4f1a\u8bdd\u4e0e\u5168\u6587\u8bb0\u5f55\u2026",
        "Search projects, conversations & full-text transcripts across Antigravity, Codex & Claude…"
      );
      const list = document.createElement("div");
      list.className = "mhh-top-list";
      const entries = Array.isArray(spec.entries) ? spec.entries : [];
      let vaultHits = [];
      let vaultSearchTimer = 0;
      let vaultSearchSeq = 0;

      const appendEntryButton = (entry) => {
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
          if (entry.entryKind === "project") {
            setSingleActiveNav("project", entry.projectId);
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              { type: "selectProjectRow", projectId: entry.projectId, projectPath: entry.projectPath },
              "sidebar"
            );
          } else {
            setSingleActiveNav("session", `${entry.harness}:${entry.sessionId}`);
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "openSession",
                harness: entry.harness,
                sessionId: entry.sessionId,
                projectPath: entry.projectPath || "",
              },
              "sidebar"
            );
          }
        });
        list.appendChild(btn);
      };

      const renderRows = () => {
        const q = input.value.trim().toLowerCase();
        list.replaceChildren();
        const filtered = entries.filter(
          (e) => !q || String(e.title || "").toLowerCase().includes(q) || String(e.meta || "").toLowerCase().includes(q)
        );
        const shownKeys = new Set();
        for (const entry of filtered.slice(0, 30)) {
          if (entry.sessionId) shownKeys.add(`${entry.harness}:${entry.sessionId}`);
          appendEntryButton(entry);
        }
        const extraVault = vaultHits.filter((v) => v.sessionId && !shownKeys.has(`${v.harness}:${v.sessionId}`));
        if (q.length >= 2 && extraVault.length > 0) {
          const sep = document.createElement("div");
          sep.style.fontSize = "10.5px";
          sep.style.fontWeight = "700";
          sep.style.letterSpacing = "0.04em";
          sep.style.textTransform = "uppercase";
          sep.style.opacity = "0.62";
          sep.style.padding = "6px 6px 2px";
          sep.textContent = L("\u5168\u6587\u5386\u53f2\u5339\u914d", "Full-Text Transcript Matches");
          list.appendChild(sep);
          for (const v of extraVault.slice(0, 15)) {
            appendEntryButton(v);
          }
        }
      };

      input.addEventListener("input", () => {
        const rawQ = input.value.trim();
        vaultHits = [];
        renderRows();
        if (vaultSearchTimer) clearTimeout(vaultSearchTimer);
        if (rawQ.length < 2 || typeof window.api?.aiVault?.searchSessions !== "function") return;
        const seq = ++vaultSearchSeq;
        vaultSearchTimer = window.setTimeout(async () => {
          try {
            let res = null;
            try {
              res = await window.api.aiVault.searchSessions({ query: rawQ, limit: 15 });
            } catch {
              res = await window.api.aiVault.searchSessions(rawQ);
            }
            if (seq !== vaultSearchSeq || topModalRoot.hidden) return;
            const rows = Array.isArray(res) ? res : Array.isArray(res?.sessions) ? res.sessions : Array.isArray(res?.results) ? res.results : [];
            vaultHits = rows
              .map((r) => {
                const rawAgent = String(r?.agent || r?.harness || r?.provider || "").toLowerCase();
                const harness = rawAgent.includes("codex")
                  ? "codex"
                  : rawAgent.includes("claude")
                    ? "claude"
                    : "antigravity";
                const sessionId = String(r?.sessionId || r?.id || "");
                if (!sessionId) return null;
                return {
                  entryKind: "session",
                  harness,
                  sessionId,
                  title: String(r?.title || r?.snippet || sessionId).slice(0, 96),
                  meta: String(r?.cwd || r?.projectPath || "Vault transcript match"),
                  projectPath: String(r?.cwd || r?.projectPath || ""),
                };
              })
              .filter(Boolean);
            renderRows();
          } catch {}
        }, 160);
      });
      renderRows();
      body.append(input, list);
      addBtn(L("\u5173\u95ed", "Close"), "ghost", closeTopModal);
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
                type: "planContinuityMerger",
                mode: "session_into_project",
                sourceSessionKey: `${spec.harness}:${spec.sessionId}`,
                targetProjectPath: item.path,
                targetProjectName: item.name,
              },
              "sidebar"
            );
          } else {
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "planContinuityMerger",
                mode: "session_into_session",
                sourceSessionKey: item.key,
                targetSessionKey: spec.targetKey,
              },
              "sidebar"
            );
          }
        });
        list.appendChild(btn);
      }
      body.appendChild(list);
      addBtn(L("\u53d6\u6d88", "Cancel"), "ghost", closeTopModal);
    } else if (spec.kind === "mergerCenterPicker") {
      const gov = spec.governance;
      if (gov) {
        const card = document.createElement("div");
        card.className = "mhh-mna-card";
        const top = document.createElement("div");
        top.className = "mhh-mna-card-top";
        const tl = document.createElement("span");
        tl.textContent = "Current Workspace Governance & Provenance";
        const bdg = document.createElement("span");
        bdg.className = `mhh-mna-badge${gov.skillConflicts?.length ? " is-warn" : ""}`;
        bdg.textContent = gov.instructionAlignment || "active";
        top.append(tl, bdg);
        const desc = document.createElement("div");
        desc.className = "mhh-mna-desc";
        desc.textContent = [
          gov.instructionNote,
          `Skills: ${gov.skills?.length || 0}`,
          `Workflow steps: ${gov.workflowTaskCount || 0}`,
          `Recorded M&A provenance receipts: ${gov.provenanceReceipts?.length || 0}`,
        ]
          .filter(Boolean)
          .join(" · ");
        card.append(top, desc);
        body.appendChild(card);
      }

      const projects = Array.isArray(spec.projects) ? spec.projects : [];
      if (projects.length > 0 && spec.targetProjectPath) {
        const pLbl = document.createElement("div");
        pLbl.style.fontSize = "11px";
        pLbl.style.fontWeight = "650";
        pLbl.style.opacity = "0.72";
        pLbl.textContent = "Department Merger · Preview Merging Another Project Into This Workspace:";
        body.appendChild(pLbl);
        const pList = document.createElement("div");
        pList.className = "mhh-top-list";
        pList.style.maxHeight = "165px";
        for (const p of projects) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "mhh-top-row-btn";
          const left = document.createElement("span");
          left.className = "mhh-top-row-left";
          left.textContent = `⊞ ${p.name}`;
          const right = document.createElement("span");
          right.className = "mhh-top-row-meta";
          right.textContent = `${p.sessionCount || 0} sessions · ${p.path.split("/").pop()}`;
          btn.append(left, right);
          btn.addEventListener("click", () => {
            closeTopModal();
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "planContinuityMerger",
                mode: "project_into_project",
                sourceProjectPath: p.path,
                sourceProjectName: p.name,
                targetProjectPath: spec.targetProjectPath,
                targetProjectName: spec.targetProjectName,
              },
              "sidebar"
            );
          });
          pList.appendChild(btn);
        }
        body.appendChild(pList);
      }

      const sessions = Array.isArray(spec.sessions) ? spec.sessions : [];
      if (sessions.length > 0 && spec.targetProjectPath) {
        const sLbl = document.createElement("div");
        sLbl.style.fontSize = "11px";
        sLbl.style.fontWeight = "650";
        sLbl.style.opacity = "0.72";
        sLbl.textContent = "Session Transfer · Absorb Any Conversation & Its Memory Into This Workspace:";
        body.appendChild(sLbl);
        const sList = document.createElement("div");
        sList.className = "mhh-top-list";
        sList.style.maxHeight = "165px";
        for (const s of sessions) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "mhh-top-row-btn";
          const left = document.createElement("span");
          left.className = "mhh-top-row-left";
          const ic = document.createElement("span");
          ic.className = "mhh-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(s.harness);
          const nm = document.createElement("span");
          nm.textContent = s.title;
          left.append(ic, nm);
          const right = document.createElement("span");
          right.className = "mhh-top-row-meta";
          right.textContent = s.projectName;
          btn.append(left, right);
          btn.addEventListener("click", () => {
            closeTopModal();
            void invokeGatewayRpc(
              "hub.sidebarMessage",
              {
                type: "planContinuityMerger",
                mode: "session_into_project",
                sourceSessionKey: s.key,
                targetProjectPath: spec.targetProjectPath,
                targetProjectName: spec.targetProjectName,
              },
              "sidebar"
            );
          });
          sList.appendChild(btn);
        }
        body.appendChild(sList);
      }
      addBtn("Close", "primary", closeTopModal);
    } else if (spec.kind === "mergerDueDiligence") {
      const grid = document.createElement("div");
      grid.className = "mhh-mna-grid";
      for (const dim of Array.isArray(spec.dimensions) ? spec.dimensions : []) {
        const card = document.createElement("div");
        card.className = "mhh-mna-card";
        const top = document.createElement("div");
        top.className = "mhh-mna-card-top";
        const tl = document.createElement("span");
        tl.textContent = dim.label;
        const bdg = document.createElement("span");
        const isWarn = /conflict|warn|collision|advisory/i.test(dim.status || "");
        bdg.className = `mhh-mna-badge${isWarn ? " is-warn" : ""}`;
        bdg.textContent = String(dim.status || "aligned").replace(/_/g, " ");
        top.append(tl, bdg);
        const desc = document.createElement("div");
        desc.className = "mhh-mna-desc";
        desc.textContent = dim.summary || "";
        card.append(top, desc);
        grid.appendChild(card);
      }
      body.appendChild(grid);

      for (const adv of Array.isArray(spec.advisories) ? spec.advisories : []) {
        if (!adv) continue;
        const advBox = document.createElement("div");
        advBox.className = "mhh-mna-advisory";
        advBox.textContent = adv;
        body.appendChild(advBox);
      }

      const opts = Array.isArray(spec.options) ? spec.options : [];
      const strategySel = document.createElement("select");
      strategySel.className = "mhh-top-select";
      strategySel.style.width = "100%";
      for (const opt of opts) {
        strategySel.add(new Option(opt.label, opt.id, Boolean(opt.recommended), Boolean(opt.recommended)));
      }
      if (opts.length > 0) {
        body.appendChild(strategySel);
      }

      addBtn(L("\u53d6\u6d88", "Cancel"), "ghost", closeTopModal);
      addBtn(L("\u6267\u884c\u5408\u5e76\u5e76\u751f\u6210\u6eaf\u6e90\u56de\u6267", "Execute with Provenance Receipt").replace("\u6e90", "\u6e90"), "primary", () => {
        const chosenStrategy = strategySel.value || opts[0]?.id || "";
        closeTopModal();
        void invokeGatewayRpc(
          "hub.sidebarMessage",
          {
            type: "executeContinuityMerger",
            mode: spec.mode,
            strategy: chosenStrategy,
            sourceSessionKey: spec.sourceSessionKey || "",
            targetSessionKey: spec.targetSessionKey || "",
            sourceProjectPath: spec.sourceProjectPath || "",
            sourceProjectName: spec.sourceProjectName || "",
            targetProjectPath: spec.targetProjectPath || "",
            targetProjectName: spec.targetProjectName || "",
          },
          "sidebar"
        );
      });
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
      addBtn(L("\u53d6\u6d88", "Cancel"), "ghost", closeTopModal);
      addBtn(spec.confirmLabel || L("\u786e\u8ba4", "Create"), "primary", submit);
      setTimeout(() => input.focus(), 20);
    } else if (spec.kind === "inPageAttachmentLightbox") {
      sheet.classList.add("is-att-lightbox");
      const gallery = Array.isArray(spec.gallery) && spec.gallery.length ? spec.gallery : [spec.slide];
      let curIdx = Number(spec.activeIdx) || 0;
      let curSlide = spec.slide;

      const stageWrap = document.createElement("div");
      stageWrap.style.display = "flex";
      stageWrap.style.flexDirection = "column";
      stageWrap.style.gap = "10px";
      body.appendChild(stageWrap);

      if (gallery.length > 1) {
        const strip = document.createElement("div");
        strip.className = "mhh-lb-filmstrip";
        gallery.forEach((gItem, gi) => {
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = `mhh-lb-film-item${gi === curIdx ? " is-active" : ""}`;
          pill.textContent = `${gi + 1}. ${gItem.name || (gItem.path || "").split("/").pop() || "Item"}`;
          pill.addEventListener("click", () => void switchSlide(gi));
          strip.appendChild(pill);
        });
        body.insertBefore(strip, stageWrap);
      }

      const paintLightboxSlide = (slide) => {
        curSlide = slide;
        titleEl.textContent =
          gallery.length > 1 ? `${slide.title} (${curIdx + 1}/${gallery.length})` : slide.title;
        const subEl = hdrLeft.querySelector(".mhh-top-sub");
        if (subEl) subEl.textContent = slide.subtitle || "";
        stageWrap.replaceChildren();
        actions.replaceChildren();

        if (slide.kind === "svgDiagram") {
          const diagBox = document.createElement("div");
          diagBox.className = "mhh-top-img-stage";
          diagBox.style.padding = "20px";
          const svgEl = sanitizeSvgMarkupToElement(slide.svgMarkup);
          if (svgEl) diagBox.appendChild(svgEl);
          stageWrap.appendChild(diagBox);
          addBtn(L("\u590d\u5236\u6e90\u7801", "Copy Source"), "", () => copyText(slide.rawSource || slide.svgMarkup || ""));
          addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
          return;
        }

        if (slide.kind === "image") {
          const imgStage = document.createElement("div");
          imgStage.className = "mhh-top-img-stage";
          const img = document.createElement("img");
          img.src = slide.imageUrl || "";
          img.alt = slide.title || "Attachment";
          let zoomed = false;
          img.addEventListener("load", () => {
            const subNode = hdrLeft.querySelector(".mhh-top-sub");
            if (subNode && img.naturalWidth && img.naturalHeight) {
              subNode.textContent = [
                `${img.naturalWidth}\u00d7${img.naturalHeight}`,
                slide.sizeLabel,
                slide.realPath,
              ]
                .filter(Boolean)
                .join(" · ");
            }
          });
          const toggleZoom = () => {
            zoomed = !zoomed;
            imgStage.classList.toggle("is-zoomed", zoomed);
            if (zoomed && img.naturalWidth) {
              img.style.width = `${Math.max(img.naturalWidth, 900)}px`;
            } else {
              img.style.width = "";
            }
          };
          img.addEventListener("click", toggleZoom);
          imgStage.appendChild(img);
          stageWrap.appendChild(imgStage);

          if (gallery.length > 1) {
            addBtn("\u2190", "ghost", () => void switchSlide((curIdx + gallery.length - 1) % gallery.length));
            addBtn("\u2192", "ghost", () => void switchSlide((curIdx + 1) % gallery.length));
          }
          addBtn(L("\u7f29\u653e", "Zoom"), "ghost", toggleZoom);
          if (slide.realPath) {
            addBtn(L("\u590d\u5236 @\u8def\u5f84", "Copy @Path"), "ghost", () =>
              void copyAttachmentItemToClipboard({ path: slide.realPath, name: slide.title }, "path")
            );
            addBtn(L("\u590d\u5236\u56fe\u7247", "Copy Image"), "", () =>
              void copyAttachmentItemToClipboard({ path: slide.realPath, name: slide.title })
            );
          }
          addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
          return;
        }

        if (slide.kind === "markdown") {
          const mdReader = document.createElement("div");
          mdReader.className = "mhh-top-md-reader";
          mdReader.appendChild(buildFormattedTurnFragment(slide.body || "", spec.repoRoot || "", ""));
          const codeBox = document.createElement("div");
          codeBox.className = "mhh-lb-code-box";
          codeBox.hidden = true;
          const linesTokens = tokenizeCodeBlockByLines(slide.body || "", "markdown");
          linesTokens.forEach((tks, idx) => {
            const row = document.createElement("div");
            row.className = "mhh-ti-split-code-line";
            const ln = document.createElement("span");
            ln.className = "mhh-ti-split-ln";
            ln.textContent = String(idx + 1);
            const txt = document.createElement("span");
            txt.className = "mhh-ti-split-code-txt";
            appendTokensIntoElement(txt, tks);
            row.append(ln, txt);
            codeBox.appendChild(row);
          });
          stageWrap.append(mdReader, codeBox);

          const srcBtn = addBtn(L("\u67e5\u770b\u6e90\u7801", "Source"), "ghost", () => {
            const showSrc = !mdReader.hidden;
            mdReader.hidden = showSrc;
            codeBox.hidden = !showSrc;
            srcBtn.textContent = showSrc ? L("\u9605\u8bfb\u89c6\u56fe", "Reader") : L("\u67e5\u770b\u6e90\u7801", "Source");
          });
          if (slide.realPath && !threadInspector.hidden) {
            addBtn(L("\u5206\u5c4f\u6253\u5f00", "Split View"), "ghost", () => {
              closeTopModal();
              void openFileInSessionSplitPane({
                filePath: slide.realPath,
                label: slide.title,
                repoRoot: spec.repoRoot || "",
              });
            });
          }
          addBtn(L("\u590d\u5236\u5185\u5bb9", "Copy"), "", () => copyText(slide.body || ""));
          addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
          return;
        }

        if (slide.kind === "folder") {
          const list = document.createElement("div");
          list.className = "mhh-top-list";
          const entries = Array.isArray(slide.entries) ? slide.entries : [];
          if (!entries.length) {
            const empty = document.createElement("div");
            empty.className = "mhh-fc-empty";
            empty.textContent = L("\u6587\u4ef6\u5939\u4e3a\u7a7a", "Empty folder");
            list.appendChild(empty);
          } else {
            for (const ent of entries) {
              const isDir = Boolean(ent.isDir || ent.isDirectory);
              const fullEntryPath = `${normalizePosix(slide.realPath)}/${ent.name}`;
              const rowBtn = document.createElement("button");
              rowBtn.type = "button";
              rowBtn.className = "mhh-top-row-btn";
              const left = document.createElement("span");
              left.className = "mhh-top-row-left";
              if (isDir) left.insertAdjacentHTML("beforeend", buildFolderSvg());
              else left.appendChild(buildFileTypeBadgeNode(fullEntryPath));
              const nm = document.createElement("span");
              nm.textContent = ent.name;
              left.appendChild(nm);
              const right = document.createElement("span");
              right.className = "mhh-top-row-meta";
              right.textContent = isDir ? L("\u6587\u4ef6\u5939", "Folder") : L("\u9875\u5185\u9884\u89c8", "Preview");
              rowBtn.append(left, right);
              rowBtn.addEventListener("click", () => {
                void previewAttachedItemInPlace(
                  { path: fullEntryPath, name: ent.name, isDirectory: isDir, isFile: !isDir },
                  spec.repoRoot || ""
                );
              });
              list.appendChild(rowBtn);
            }
          }
          stageWrap.appendChild(list);
          if (slide.realPath) {
            addBtn(L("\u590d\u5236 @\u8def\u5f84", "Copy @Path"), "ghost", () =>
              void copyAttachmentItemToClipboard({ path: slide.realPath, name: slide.title, isDirectory: true }, "path")
            );
            addBtn(L("\u5728\u53f3\u4fa7\u8d44\u6e90\u7ba1\u7406\u5668\u6253\u5f00", "Open in Right Explorer"), "", () => {
              closeTopModal();
              void openProjectInOrcaRightPanel(slide.realPath, "explorer");
            });
          }
          addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
          return;
        }

        // Syntax-highlighted Code / Config / Text attachment
        const codeBox = document.createElement("div");
        codeBox.className = "mhh-lb-code-box";
        const linesTokens = tokenizeCodeBlockByLines(slide.body || "", slide.language || "generic");
        const frag = document.createDocumentFragment();
        linesTokens.forEach((tks, idx) => {
          const row = document.createElement("div");
          row.className = "mhh-ti-split-code-line";
          const ln = document.createElement("span");
          ln.className = "mhh-ti-split-ln";
          ln.textContent = String(idx + 1);
          const txt = document.createElement("span");
          txt.className = "mhh-ti-split-code-txt";
          appendTokensIntoElement(txt, tks);
          row.append(ln, txt);
          frag.appendChild(row);
        });
        codeBox.appendChild(frag);
        stageWrap.appendChild(codeBox);

        if (gallery.length > 1) {
          addBtn("\u2190", "ghost", () => void switchSlide((curIdx + gallery.length - 1) % gallery.length));
          addBtn("\u2192", "ghost", () => void switchSlide((curIdx + 1) % gallery.length));
        }
        if (slide.realPath) {
          addBtn(L("\u590d\u5236 @\u8def\u5f84", "Copy @Path"), "ghost", () =>
            void copyAttachmentItemToClipboard({ path: slide.realPath, name: slide.title }, "path")
          );
          if (!threadInspector.hidden) {
            addBtn(L("\u5206\u5c4f\u6253\u5f00", "Split View"), "ghost", () => {
              closeTopModal();
              void openFileInSessionSplitPane({
                filePath: slide.realPath,
                label: slide.title,
                repoRoot: spec.repoRoot || "",
              });
            });
          }
        }
        addBtn(L("\u590d\u5236\u5185\u5bb9", "Copy"), "", () => copyText(slide.body || ""));
        addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
      };

      const switchSlide = async (nextIdx) => {
        if (nextIdx < 0 || nextIdx >= gallery.length || typeof spec.loadSlidePayload !== "function") return;
        curIdx = nextIdx;
        for (const [pi, pillEl] of [...body.querySelectorAll(".mhh-lb-film-item")].entries()) {
          pillEl.classList.toggle("is-active", pi === curIdx);
        }
        const nextSlide = await spec.loadSlidePayload(gallery[curIdx]);
        if (!topModalRoot.hidden) paintLightboxSlide(nextSlide);
      };

      sheet.tabIndex = -1;
      sheet.addEventListener("keydown", (kev) => {
        if (gallery.length > 1 && kev.key === "ArrowLeft") {
          kev.preventDefault();
          void switchSlide((curIdx + gallery.length - 1) % gallery.length);
        } else if (gallery.length > 1 && kev.key === "ArrowRight") {
          kev.preventDefault();
          void switchSlide((curIdx + 1) % gallery.length);
        }
      });

      paintLightboxSlide(curSlide);
      requestAnimationFrame(() => sheet.focus());
    } else if (spec.kind === "imagePreview") {
      const stage = document.createElement("div");
      stage.className = "mhh-top-img-stage";
      const img = document.createElement("img");
      img.src = spec.imageUrl || "";
      img.alt = spec.title || "Preview";
      stage.appendChild(img);
      body.appendChild(stage);
      const imgPath = spec.rawPath || spec.filePath || "";
      if (imgPath) {
        addBtn(L("\u590d\u5236\u56fe\u7247", "Copy Image"), "", () =>
          void copyAttachmentItemToClipboard({ path: imgPath, name: spec.title || "Image" })
        );
      }
      addBtn(L("\u590d\u5236\u8def\u5f84", "Copy Path"), "ghost", () => copyText(imgPath));
      if (spec.rawPath) {
        addBtn(L("\u5728 Finder \u4e2d\u663e\u793a", "Reveal in Finder"), "ghost", () => {
          closeTopModal();
          void invokeGatewayRpc("hub.sidebarMessage", { type: "revealInFinder", targetPath: spec.rawPath }, "sidebar");
        });
      }
      if (spec.filePath) {
        addBtn(L("\u5728\u7f16\u8f91\u5668\u4e2d\u6253\u5f00", "Open in Orca Editor"), "", () => {
          closeTopModal();
          void openRealFileInOrca({ filePath: spec.filePath, repoRoot: spec.repoRoot || "", syncExplorer: true });
        });
      }
      addBtn(L("\u5173\u95ed", "Close"), "primary", closeTopModal);
    } else if (spec.kind === "editMemory") {
      const ta = document.createElement("textarea");
      ta.className = "mhh-top-textarea";
      ta.value = spec.body || "";
      body.appendChild(ta);
      addBtn(L("\u590d\u5236\u8def\u5f84", "Copy Path"), "ghost", () => copyText(spec.filePath || ""));
      if (spec.filePath && spec.projectPath) {
        addBtn(L("\u5728\u7f16\u8f91\u5668\u4e2d\u6253\u5f00", "Open in Orca Editor"), "ghost", () => {
          closeTopModal();
          void openSmartFileOrArtifactInOrca({
            filePath: spec.filePath,
            label: "SHARED_MEMORY.md",
            repoRoot: spec.projectPath,
          });
        });
      }
      addBtn(L("\u53d6\u6d88", "Cancel"), "ghost", closeTopModal);
      addBtn(L("\u4fdd\u5b58\u5171\u4eab\u8bb0\u5fc6", "Save SHARED_MEMORY.md"), "primary", () => {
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
          void invokeGatewayRpc(
            "hub.nexusMessage",
            {
              type: "deliverModalPromptToPane",
              spawnNewPane: true,
              targetHarness: spec.targetHarness,
              projectPath: spec.projectPath || "",
              prompt: ta.value,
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
      addBtn("Global AI Ecosystem Align…", "", () => {
        closeTopModal();
        void invokeGatewayRpc("hub.nexusMessage", { type: "openEcosystemAlignModal" }, surface);
      });
      addBtn("Sync Projects, MCP & Feeds", "primary", () => {
        const feeds = feedTa.value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        closeTopModal();
        void invokeGatewayRpc("hub.nexusMessage", { type: "saveOrcaHubSettings", customFeeds: feeds }, surface);
      });
    } else if (spec.kind === "ecosystemConsent") {
      titleEl.textContent = L(
        "\u672c\u673a AI \u751f\u6001\u81ea\u52a8\u8bc6\u522b\u4e0e Orca \u5bf9\u9f50",
        "Global Disk AI Ecosystem Discovery & Orca Alignment"
      );
      const subNode = hdrLeft.querySelector(".mhh-top-sub");
      if (subNode) {
        subNode.textContent = L(
          "\u4ec5\u5728\u672c\u5730\u4ee5\u53ea\u8bfb\u65b9\u5f0f\u8bc6\u522b\u4e09\u5bb6 AI \u5de5\u5177\u7684\u5bf9\u8bdd\u3001\u5de5\u4f5c\u6811\u3001\u8bb0\u5fc6\u89c4\u5219\u4e0e MCP \u914d\u7f6e\uff0c\u5e76\u81ea\u52a8\u89c4\u6574\u5230 Orca \u9879\u76ee\u6811\u3002",
          "Read-only local discovery that unifies your AI conversations, Git worktrees, memories, skills & MCP tools into Orca."
        );
      }
      const sum = spec.lastAlignedSummary;
      const infoCard = document.createElement("div");
      infoCard.className = "mhh-mna-card";
      const scopeLines = isOrcaZh()
        ? [
            "1. \u8de8\u6a21\u578b\u5386\u53f2\u5bf9\u8bdd\u4e0e\u4ea7\u51fa\uff1aAntigravity\u3001Codex\u3001Claude Code \u4f1a\u8bdd\u8bb0\u5f55\u3001\u5173\u8054\u6587\u4ef6\u4e0e\u5b50\u4ee3\u7406\u53bb\u91cd\u3002",
            "2. \u9879\u76ee\u6587\u4ef6\u5939\u4e0e Git \u5de5\u4f5c\u6811\uff1a\u672c\u673a\u5e38\u7528\u5de5\u4f5c\u533a\u6d45\u5c42\u8bc6\u522b\uff08<= 3 \u5c42\uff0c\u8df3\u8fc7 Library / node_modules / .git\uff09\uff0c\u4e0e\u5de6\u680f\u8def\u5f84\u7edf\u4e00\u5bf9\u9f50\u3002",
            "3. \u8bb0\u5fc6\u3001\u89c4\u5219\u4e0e\u6280\u80fd\uff1aAGENTS.md\u3001CLAUDE.md\u3001GEMINI.md\u3001.agents/skills\u3001SHARED_MEMORY.md \u4e0e\u5de5\u4f5c\u6d41\u770b\u677f\u3002",
            "4. MCP \u4e0e Orca \u9759\u9ed8\u6ce8\u518c\uff1a42 \u5de5\u5177 Hub MCP \u670d\u52a1\u4e0e Orca \u5de5\u4f5c\u533a\u9759\u9ed8\u540c\u6b65\uff08\u96f6\u7ec8\u7aef\u5f39\u7a97\uff09\u3002",
          ]
        : [
            "1. AI Harnesses & Conversations: Antigravity, Codex & Claude Code transcripts, deliverables & subagent deduplication.",
            "2. Workspaces, Folders & Git Worktrees: Bounded local workspace root scan (<= 3 levels, skips Library/node_modules/.git) unified with Left-Sidebar paths & aliases.",
            "3. Memory, Rules & Skills: AGENTS.md, CLAUDE.md, GEMINI.md, .agents/skills, SHARED_MEMORY.md & Workflow task boards.",
            "4. MCP & Orca Registration: 42-tool Hub MCP server, discovered MCP configs & silent Orca workspace registration (zero terminal pop-ups).",
          ];
      if (sum) {
        scopeLines.push(
          "",
          isOrcaZh()
            ? `\u4e0a\u6b21\u5bf9\u9f50\u5feb\u7167\uff1a${sum.projectsAligned} \u4e2a\u9879\u76ee\uff08\u542b ${sum.nestedSubprojects} \u4e2a\u5b50\u9879\u76ee\u3001${sum.gitWorktrees} \u4e2a\u5de5\u4f5c\u6811\uff09· ${sum.conversationsIndexed} \u6761\u5bf9\u8bdd · ${sum.skillsDiscovered} \u9879\u6280\u80fd · ${sum.mcpServersDetected} \u4e2a MCP \u670d\u52a1\u3002`
            : `Last Aligned Snapshot: ${sum.projectsAligned} projects (${sum.nestedSubprojects} nested, ${sum.gitWorktrees} worktrees) · ${sum.conversationsIndexed} conversations · ${sum.skillsDiscovered} skills · ${sum.mcpServersDetected} MCP servers.`
        );
      }
      const pre = document.createElement("pre");
      pre.className = "mhh-top-pre";
      pre.textContent = scopeLines.join("\n");
      infoCard.appendChild(pre);
      body.appendChild(infoCard);

      addBtn(L("\u6682\u4e0d\u5f00\u542f", "Not Now"), "ghost", () => {
        hubEcosystemConsent = { status: "declined" };
        dismissedConsentBanner = true;
        renderUnifiedSidebarTree();
        closeTopModal();
        void invokeGatewayRpc(
          defaultChannel,
          { type: "setEcosystemConsentAndAlign", consentStatus: "declined" },
          surface
        );
      });
      const confirmAlignBtn = addBtn(
        L("\u6388\u6743\u5e76\u7acb\u5373\u5bf9\u9f50", "Authorize & Align Ecosystem"),
        "primary",
        () => {
          confirmAlignBtn.disabled = true;
          confirmAlignBtn.textContent = L("\u6b63\u5728\u626b\u63cf\u5e76\u5bf9\u9f50\u2026", "Aligning…");
          hubEcosystemConsent = { status: "granted" };
          dismissedConsentBanner = true;
          renderUnifiedSidebarTree();
          showTopToast(
            L(
              "\u6b63\u5728\u626b\u63cf\u5e76\u5bf9\u9f50\u672c\u673a AI \u5de5\u4f5c\u6811\u3001\u4f1a\u8bdd\u4e0e MCP\u2026",
              "Scanning and aligning local AI worktrees, sessions & MCP…"
            )
          );
          void invokeGatewayRpc(
            defaultChannel,
            { type: "setEcosystemConsentAndAlign", consentStatus: "granted" },
            surface
          ).finally(() => {
            closeTopModal();
          });
        }
      );
    } else if (spec.kind === "folderAttachmentPreview") {
      const pre = document.createElement("pre");
      pre.className = "mhh-top-pre";
      pre.textContent = spec.body || "";
      body.appendChild(pre);
      if (spec.folderPath) {
        addBtn("Open in Right Explorer ↗", "primary", () => {
          closeTopModal();
          void openProjectInOrcaRightPanel(spec.folderPath, "explorer");
        });
      }
      addBtn("Close", "ghost", closeTopModal);
    } else if (spec.kind === "confirmTaskStatus" || spec.kind === "confirmWorkflowAction") {
      if (spec.body) {
        const pre = document.createElement("pre");
        pre.className = "mhh-top-pre";
        pre.textContent = spec.body;
        body.appendChild(pre);
      }
      addBtn(L("\u53d6\u6d88", "Cancel"), "ghost", closeTopModal);
      addBtn(spec.confirmLabel || L("\u786e\u8ba4", "Confirm"), "primary", () => {
        closeTopModal();
        void invokeGatewayRpc(defaultChannel, spec.payload, surface);
      });
    } else {
      const refPath = String(spec.rawPath || spec.filePath || spec.title || "");
      const isMdPreview = /\.mdx?$/i.test(refPath);
      if (isMdPreview) {
        const mdBox = document.createElement("div");
        mdBox.className = "mhh-top-md-reader";
        mdBox.appendChild(buildFormattedTurnFragment(spec.body || "", spec.repoRoot || "", ""));
        const pre = document.createElement("pre");
        pre.className = "mhh-top-pre";
        pre.textContent = spec.body || "";
        pre.hidden = true;
        body.append(mdBox, pre);
        const toggleModeBtn = addBtn(L("\u67e5\u770b\u6e90\u7801", "View Source"), "ghost", () => {
          const showingSource = !pre.hidden;
          pre.hidden = showingSource;
          mdBox.hidden = !showingSource;
          toggleModeBtn.textContent = showingSource
            ? L("\u67e5\u770b\u6e90\u7801", "View Source")
            : L("\u9605\u8bfb\u89c6\u56fe", "Reader View");
        });
      } else {
        const codeBox = document.createElement("div");
        codeBox.className = "mhh-lb-code-box";
        const extLang = inferEditorLanguage(refPath);
        const linesTokens = tokenizeCodeBlockByLines(spec.body || "", extLang);
        const frag = document.createDocumentFragment();
        linesTokens.forEach((tks, idx) => {
          const row = document.createElement("div");
          row.className = "mhh-ti-split-code-line";
          const ln = document.createElement("span");
          ln.className = "mhh-ti-split-ln";
          ln.textContent = String(idx + 1);
          const txt = document.createElement("span");
          txt.className = "mhh-ti-split-code-txt";
          appendTokensIntoElement(txt, tks);
          row.append(ln, txt);
          frag.appendChild(row);
        });
        codeBox.appendChild(frag);
        body.appendChild(codeBox);
      }
      if (spec.filePath) {
        addBtn(L("\u5728 Orca \u4e2d\u6253\u5f00", "Open in Orca"), "primary", () => {
          closeTopModal();
          void openSmartFileOrArtifactInOrca({
            filePath: spec.filePath,
            repoRoot: spec.repoRoot || "",
            syncExplorer: true,
          });
        });
      }
      addBtn(L("\u590d\u5236", "Copy"), "", () => copyText(spec.body || ""));
      addBtn(L("\u5173\u95ed", "Close"), spec.filePath ? "ghost" : "primary", closeTopModal);
    }

    sheet.append(hdr, body, actions);
    topModalRoot.appendChild(sheet);
  }

  function computeTopbarMetaSignature(meta) {
    const projs = Array.isArray(meta?.projects) ? meta.projects : [];
    const stand = Array.isArray(meta?.standaloneSessions) ? meta.standaloneSessions : [];
    const pSig = projs
      .map(
        (p) =>
          `${p.id}:${p.name}:${p.dirtyCount}:${p.activityState}:${p.workflowRevision || ""}:${p.governance?.provenanceCount || 0}:` +
          (p.sessions || [])
            .map(
              (s) =>
                `${s.harness}:${s.id}:${s.title}:${s.pinned ? 1 : 0}:${s.activityState}:${s.livePaneState}:${s.allStepsCompleted ? 1 : 0}:${s.phaseSummary || ""}:${s.memoryCount}:${s.totalFileCount || (s.files || []).length}:${s.gitDirtyCount}`
            )
            .join(",")
      )
      .join("|");
    const sSig = stand
      .map(
        (s) =>
          `${s.harness}:${s.id}:${s.title}:${s.pinned ? 1 : 0}:${s.activityState || ""}:${s.livePaneState || ""}:${s.allStepsCompleted ? 1 : 0}:${s.phaseSummary || ""}:${s.memoryCount}:${s.totalFileCount || (s.files || []).length}`
      )
      .join(",");
    const gr = meta?.focusedGitRadar || {};
    const grFiles = Array.isArray(gr.files) ? gr.files : Array.isArray(gr.localFiles) ? gr.localFiles : [];
    const grSig = `${gr.hasGit === false ? 0 : 1}:${gr.branch || ""}:${gr.dirtyCount || 0}:${gr.totalAdded || 0}:${gr.totalDeleted || 0}:${grFiles.slice(0, 12).map((f) => `${f.name}:${f.code}:${f.added}:${f.deleted}`).join(",")}`;
    const pqSig = Object.entries(meta?.promptQueues || {})
      .map(([k, arr]) => `${k}=${Array.isArray(arr) ? arr.map((x) => `${x.id}:${x.status}:${x.updatedAt}`).join(",") : ""}`)
      .sort()
      .join("|");
    return `${meta?.focusedProjectId || ""}::${meta?.ecosystemConsent?.status || ""}::${grSig}::${pSig}::${sSig}::${pqSig}::${(meta?.orcaWorkspaces || []).length}`;
  }

  // 刷新左栏统一项目→对话→文件层级树（带结构指纹去重与帧合并，无变化轮询 0 DOM 开销）
  let initialMetaHydrated = false;
  let lastSyncedBackendRuntimeSig = "";
  async function refreshTopbarMeta(forceRender = false) {
    try {
      const resp = await fetch(`${ORIGIN}/meta?token=${encodeURIComponent(TOKEN)}`);
      if (!resp.ok) return;
      const meta = await resp.json();
      if (Array.isArray(meta.subagentPrefixes)) {
        for (const p of meta.subagentPrefixes) subagentPrefixes.add(String(p).toLowerCase());
      }
      const nextSig = computeTopbarMetaSignature(meta);
      if (typeof meta.homeDir === "string" && meta.homeDir) {
        hubHomeDir = meta.homeDir;
      }
      if (typeof meta.focusedProjectId === "string") hubFocusedProjectId = meta.focusedProjectId;
      if (typeof meta.focusedProjectPath === "string" && meta.focusedProjectPath) {
        hubFocusedProjectPath = meta.focusedProjectPath;
      }
      if (typeof meta.focusedProjectName === "string" && meta.focusedProjectName) {
        hubFocusedProjectName = meta.focusedProjectName;
      }
      if (meta.ecosystemConsent && typeof meta.ecosystemConsent === "object") {
        hubEcosystemConsent = meta.ecosystemConsent;
      }
      if (meta.ecosystemSummary) hubEcosystemSummary = meta.ecosystemSummary;
      if (meta.modelEffortCatalog && meta.modelEffortCatalog.vendors) {
        hubModelEffortCatalog = meta.modelEffortCatalog;
        let healedSavedVendorModel = false;
        for (const vk of ["antigravity", "codex", "claude"]) {
          const catModels = hubModelEffortCatalog.vendors?.[vk]?.models;
          if (Array.isArray(catModels) && catModels.length > 0) {
            const curSaved = String(modelEffortState.modelByVendor[vk] || "").toLowerCase();
            if (!catModels.some((m) => String(m.id || "").toLowerCase() === curSaved)) {
              modelEffortState.modelByVendor[vk] =
                hubModelEffortCatalog.vendors[vk].defaultModelId || catModels[0].id;
              healedSavedVendorModel = true;
            }
          }
        }
        if (healedSavedVendorModel) {
          persistModelEffortState();
          // 若 Orca 原生 agentLaunchChoices.codex 中曾残留该账号未授权的旧静态模型，自动修复为当前账号授权模型
          void resolveOrcaRendererBridge().then((b) => {
            try {
              const st = b.mainStore?.getState?.();
              const codexModels = hubModelEffortCatalog.vendors?.codex?.models || [];
              const curNativeCodex = st?.settings?.agentLaunchChoices?.codex?.model;
              if (
                curNativeCodex &&
                codexModels.length > 0 &&
                !codexModels.some((m) => String(m.id || "").toLowerCase() === String(curNativeCodex).toLowerCase())
              ) {
                const healedChoice = buildClientOrcaLaunchChoice(
                  "codex",
                  modelEffortState.modelByVendor.codex,
                  modelEffortState.effortByVendor.codex,
                  modelEffortState.fastByVendor.codex
                ).choice;
                st.updateSettings?.({
                  agentLaunchChoices: {
                    ...(st.settings?.agentLaunchChoices || {}),
                    codex: healedChoice,
                  },
                });
              }
            } catch {}
          });
        }
      }
      if (meta.runtimeModelEffort && typeof meta.runtimeModelEffort === "object") {
        const rt = meta.runtimeModelEffort;
        const rtSig = JSON.stringify({
          m: rt.modelByVendor || null,
          e: rt.effortByVendor || null,
          f: rt.fastByVendor || null,
        });
        if (!initialMetaHydrated || rtSig !== lastSyncedBackendRuntimeSig) {
          lastSyncedBackendRuntimeSig = rtSig;
          if (rt.modelByVendor && typeof rt.modelByVendor === "object") {
            Object.assign(modelEffortState.modelByVendor, rt.modelByVendor);
          }
          if (rt.effortByVendor && typeof rt.effortByVendor === "object") {
            Object.assign(modelEffortState.effortByVendor, rt.effortByVendor);
          }
          if (rt.fastByVendor && typeof rt.fastByVendor === "object") {
            for (const vk of ["antigravity", "codex", "claude"]) {
              if (typeof rt.fastByVendor[vk] === "boolean") {
                modelEffortState.fastByVendor[vk] = rt.fastByVendor[vk];
              }
            }
          }
          persistModelEffortState();
          if (typeof activeComposerSetHarness === "function") {
            activeComposerSetHarness(modelEffortState.vendor);
          }
        }
      }
      if (meta.focusedTaskBoard && typeof meta.focusedTaskBoard === "object") {
        hubFocusedTaskBoard = meta.focusedTaskBoard;
      }
      if (Array.isArray(meta.focusedDeliverables)) {
        hubFocusedDeliverables = meta.focusedDeliverables;
      }
      if (meta.focusedGitRadar && typeof meta.focusedGitRadar === "object") {
        hubFocusedGitRadar = meta.focusedGitRadar;
      }
      syncRightTerminalDockHeader();
      if (Array.isArray(meta.projects)) hubProjectsMeta = meta.projects;
      if (Array.isArray(meta.standaloneSessions)) hubStandaloneSessions = meta.standaloneSessions;
      if (Array.isArray(meta.orcaWorkspaces)) hubOrcaWorkspaces = meta.orcaWorkspaces;
      if (meta.promptQueues && typeof meta.promptQueues === "object") {
        hubPromptQueuesBySessionKey = meta.promptQueues;
      }
      if (Array.isArray(meta.activeInspectorSessionKeys)) {
        hubActiveInspectorSessionKeys = new Set(meta.activeInspectorSessionKeys.map(String));
      }
      if (meta.paperSignal && meta.paperSignal.id) {
        lastHandledPaperSignalId = meta.paperSignal.id;
      }

      // [ZH] 跨端删除会话同步：若某条会话已在 VS Code、终端或本窗口删除，自动回收缓存并优雅关闭已失效的对话舞台
      // [EN] Cross-harness session deletion sync: evict deleted sessions from cache and close stale Thread Inspector views
      if (initialMetaHydrated) {
        const liveSessionKeys = new Set();
        for (const p of hubProjectsMeta) {
          for (const s of p.sessions || []) liveSessionKeys.add(`${s.harness}:${s.id}`);
        }
        for (const s of hubStandaloneSessions) {
          liveSessionKeys.add(`${s.harness}:${s.id}`);
        }
        if (
          !threadInspector.hidden &&
          activeInspectedConversation &&
          liveSessionKeys.size > 0 &&
          !liveSessionKeys.has(`${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`)
        ) {
          sessionPayloadCache.delete(`${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`);
          closeThreadInspector();
        }
      }
      if (forceRender || !initialMetaHydrated || nextSig !== lastMetaRenderSig || !unifiedTree.childElementCount) {
        if (!forceRender && initialMetaHydrated && Date.now() < sidebarPointerPressedUntil) {
          deferredSidebarRenderWhilePressed = true;
        } else {
          lastMetaRenderSig = nextSig;
          if (forceRender || !initialMetaHydrated || !unifiedTree.childElementCount) {
            initialMetaHydrated = true;
            if (scheduledTreeRaf) {
              window.cancelAnimationFrame(scheduledTreeRaf);
              scheduledTreeRaf = 0;
            }
            renderUnifiedSidebarTree();
            filterInternalSubagentRows();
          } else if (!scheduledTreeRaf) {
            scheduledTreeRaf = window.requestAnimationFrame(() => {
              scheduledTreeRaf = 0;
              renderUnifiedSidebarTree();
              filterInternalSubagentRows();
            });
          }
        }
      }
      filterInternalSubagentRows();
      syncAppRailBottomTools();
      void restoreStageOnInitialHydration();
      requestActiveInspectorLiveSync();
      activeDemandOrchestratorRefresh?.();
      for (const [qKey, qArr] of Object.entries(hubPromptQueuesBySessionKey)) {
        if (Array.isArray(qArr) && qArr.some((it) => it.status === "queued") && !isSessionCurrentlyBusy(qKey)) {
          void maybeAutoDrainSessionQueue(qKey);
        }
      }
      void syncVaultCommandDeckVisibility();
      void syncWorkspaceBoardWithWorkflow();
      void healBrokenDirectoryEditorTabs();
    } catch {}
  }

  // [ZH] 智能精读直达当前主工作区对话：论文携带 Papers with Code 检索档案结构化带读，非论文/Substack 直接发入现成对话总结精读（零剪贴板复制、零外跳 GitHub 页）
  // [EN] Deliver Deep Read directly into the active center-stage conversation (Papers with Code dossier lecture for papers; in-session summary for articles/Substack)
  async function deliverDeepReadPromptToMainStage(act) {
    if (!act || !act.prompt) return false;
    setFloatingBriefingOpen(false);
    if (isOrcaWorkspaceBoardOpen()) {
      await returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true });
      mountSurfacesIntoOrcaDom();
    }

    const attItems = Array.isArray(act.attachmentPaths)
      ? act.attachmentPaths
          .filter(Boolean)
          .map((fp) => ({
            path: String(fp),
            name: String(fp).split("/").pop() || "Paper",
            isDirectory: false,
          }))
      : [];

    const dispatchToOpenInspector = () => {
      if (threadInspector.hidden || !activeInspectedConversation) return false;
      const curAct = activeInspectedConversation;
      const sessKey = `${curAct.harness}:${curAct.sessionId}`;
      const stream = threadInspector.querySelector(".mhh-ti-stream");
      const liveHud = threadInspector.querySelector(".mhh-ti-live-hud");
      const sendBtn = threadInspector.querySelector(".mhh-ti-send-btn");
      const stopBtn = threadInspector.querySelector(".mhh-ti-stop-btn");
      const ta = threadInspector.querySelector(".mhh-ti-textarea");
      const tH = globalChosenHarness || curAct.harness || "antigravity";
      if (!stream || !liveHud) return false;
      if (act.autoSend === false) {
        if (ta) {
          ta.value = act.prompt;
          ta.focus();
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return true;
      }
      void dispatchInPlaceInspectorTurn({
        act: curAct,
        sessKey,
        text: act.prompt,
        displayText: act.displayPrompt || "",
        attachedItems: attItems,
        targetHarness: tH,
        modelObj: resolveCurrentVendorModel(tH),
        effortObj: resolveCurrentVendorEffort(tH),
        fastMode: isCurrentVendorFast(tH),
        stream,
        liveHud,
        sendBtn,
        stopBtn,
        ta,
      });
      return true;
    };

    if (dispatchToOpenInspector()) return true;

    // 若当前尚未打开某个具体会话，自动在主工作区打开当前焦点项目（或最近活跃项目）的现成对话并立即发送精读
    const focusProj =
      hubProjectsMeta.find((p) => p.id === hubFocusedProjectId && Array.isArray(p.sessions) && p.sessions.length > 0) ||
      hubProjectsMeta.find(
        (p) =>
          p.path &&
          hubFocusedProjectPath &&
          normalizePosix(p.path) === normalizePosix(hubFocusedProjectPath) &&
          Array.isArray(p.sessions) &&
          p.sessions.length > 0
      ) ||
      hubProjectsMeta.find((p) => Array.isArray(p.sessions) && p.sessions.length > 0) ||
      null;
    const candidateSession = focusProj?.sessions?.[0] || hubStandaloneSessions?.[0] || null;
    if (candidateSession) {
      openSessionInStageByRecord(candidateSession, focusProj?.path || candidateSession.projectPath || "");
      await new Promise((r) => window.setTimeout(r, 90));
      if (dispatchToOpenInspector()) return true;
    }

    // 兜底：若本机尚无任何历史对话，直接填入并发送至 Orca 主界面原生对话输入框
    const stage = document.querySelector("[data-app-page-column]");
    const ed = stage ? findNativeChatEditableInStage(stage) : null;
    if (ed) {
      ed.focus();
      if ("value" in ed) {
        const proto = ed instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(ed, act.prompt);
        else ed.value = act.prompt;
        ed.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        ed.textContent = act.prompt;
        ed.dispatchEvent(new InputEvent("input", { bubbles: true, data: act.prompt }));
      }
      if (act.autoSend !== false) {
        window.setTimeout(() => {
          ed.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
          );
        }, 45);
      }
      return true;
    }
    return false;
  }

  let lastActionDedupSig = "";
  let lastActionDedupAt = 0;

  function executeHostDomAction(act) {
    if (!act || typeof act !== "object") return;
    const sig = `${act.kind}:${act.projectId || ""}:${act.sessionId || ""}:${act.filePath || ""}:${act.workspaceId || ""}:${act.title || ""}`;
    const now = Date.now();
    if (sig === lastActionDedupSig && now - lastActionDedupAt < 180) return;
    lastActionDedupSig = sig;
    lastActionDedupAt = now;

    if (act.kind === "openCenterDeck" || act.kind === "toggleFloatingBriefing") {
      setFloatingBriefingOpen(act.kind === "toggleFloatingBriefing" ? !floatingBriefingOpen : true);
    } else if (act.kind === "selectProjectInOrca") {
      if (act.leadConversation?.harness && act.leadConversation?.sessionId) {
        setSingleActiveNav("session", `${act.leadConversation.harness}:${act.leadConversation.sessionId}`, {
          isAutoRestore: true,
        });
      } else if (act.projectId) {
        setSingleActiveNav("project", act.projectId, { isAutoRestore: true });
      }
      void selectProjectStageInOrca(act);
    } else if (act.kind === "openConversationInOrca") {
      const targetKey = act.harness && act.sessionId ? `${act.harness}:${act.sessionId}` : "";
      if (
        pendingStartupRestoreSeq >= 0 &&
        userNavSeq !== pendingStartupRestoreSeq &&
        activeNav.kind === "session" &&
        activeNav.key &&
        activeNav.key !== targetKey
      ) {
        return;
      }
      if (targetKey) {
        setSingleActiveNav("session", targetKey, { isAutoRestore: true });
        writePersistedStageState({
          sessionKey: targetKey,
          projectPath: act.projectPath || hubFocusedProjectPath || "",
          centerMode: "inspector",
        });
      }
      void openRealConversationInOrca(act);
    } else if (act.kind === "openFileInOrca") {
      void openRealFileInOrca({
        filePath: act.filePath,
        repoRoot: act.repoRoot || "",
        workspaceId: act.workspaceId || "",
        isDiff: false,
        openedByHost: Boolean(act.openedByHost),
        syncExplorer: true,
      });
    } else if (act.kind === "openDiffInOrca") {
      void openUniversalDiffInOrca({
        filePath: act.filePath,
        repoRoot: act.repoRoot || "",
        gitStatus: act.gitStatus || "",
        workspaceId: act.workspaceId || "",
      });
    } else if (act.kind === "deliverDeepReadToStage" || act.kind === "openPapersWithCodeInOrca") {
      void deliverDeepReadPromptToMainStage(act);
    } else if (act.kind === "sessionDeletedInOrca") {
      const removedKey = act.sessionKey || (act.harness && act.sessionId ? `${act.harness}:${act.sessionId}` : "");
      const bareSid = String(act.bareSessionId || act.sessionId || "").replace(/^orca-/, "");
      const targetTabIds = new Set(
        Array.isArray(act.orcaTabIds) && act.orcaTabIds.length > 0
          ? act.orcaTabIds
          : bareSid
            ? [`structured-agent-session-${bareSid}`]
            : []
      );
      const targetSids = new Set(
        [act.sessionId, bareSid, bareSid ? `orca-${bareSid}` : "", ...(Array.isArray(act.orcaSessionIds) ? act.orcaSessionIds : [])]
          .map((x) => String(x || "").trim())
          .filter(Boolean)
      );
      const relatedKeys = new Set(
        [
          removedKey,
          act.harness && bareSid ? `${act.harness}:${bareSid}` : "",
          act.harness && bareSid ? `${act.harness}:orca-${bareSid}` : "",
        ].filter(Boolean)
      );
      for (const rk of relatedKeys) {
        const runningStream = activeInspectorStreamsBySessionKey.get(rk);
        if (runningStream) {
          runningStream.finished = true;
          activeInspectorStreamsBySessionKey.delete(rk);
        }
        sessionPayloadCache.delete(rk);
        launchedTabBySessionKey.delete(rk);
        sessionWorktreeOverrideByKey.delete(rk);
        locallyAbortedSessionUntilByKey.delete(rk);
        draftTextBySessionKey.delete(rk);
        pendingAttachmentsBySessionKey.delete(rk);
        delete hubPromptQueuesBySessionKey[rk];
        if (isNavActive("session", rk)) {
          setSingleActiveNav("", "");
        }
      }
      if (
        !threadInspector.hidden &&
        activeInspectedConversation &&
        (relatedKeys.has(`${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`) ||
          targetSids.has(String(activeInspectedConversation.sessionId || "")))
      ) {
        closeThreadInspector();
      }
      // 乐观移除前端项目与独立会话缓存，并同步关闭 Orca mainStore 中打开的对应原生 agent-session 标签页（彻底阻断渲染层回写复活）
      for (const proj of hubProjectsMeta) {
        if (Array.isArray(proj.sessions)) {
          proj.sessions = proj.sessions.filter(
            (s) => s && !targetSids.has(String(s.id || "")) && !(s.orcaSessionId && targetSids.has(String(s.orcaSessionId)))
          );
          proj.sessionCount = proj.sessions.length;
        }
      }
      hubStandaloneSessions = hubStandaloneSessions.filter(
        (s) => s && !targetSids.has(String(s.id || "")) && !(s.orcaSessionId && targetSids.has(String(s.orcaSessionId)))
      );
      renderUnifiedSidebarTree();
      void resolveOrcaRendererBridge().then((b) => {
        const st = b?.mainStore?.getState?.();
        if (!st) return;
        const closeFn =
          typeof st.closeUnifiedTab === "function"
            ? (tid) => st.closeUnifiedTab(tid, { preserveWorktreeSelection: true, recordInteraction: false })
            : typeof st.closeTab === "function"
              ? (tid) => st.closeTab(tid)
              : null;
        if (!closeFn) return;
        for (const tabs of Object.values(st.unifiedTabsByWorktree || {})) {
          for (const t of Array.isArray(tabs) ? [...tabs] : []) {
            if (!t?.id) continue;
            if (
              targetTabIds.has(t.id) ||
              (t.entityId && targetSids.has(String(t.entityId))) ||
              (t.sessionId && targetSids.has(String(t.sessionId))) ||
              (t.orcaSessionId && targetSids.has(String(t.orcaSessionId)))
            ) {
              try {
                closeFn(t.id);
              } catch {}
            }
          }
        }
      });
      lastMetaRenderSig = "";
      void refreshTopbarMeta(true);
    } else if (act.kind === "sessionRenamedInOrca") {
      const targetKey = act.sessionKey || (act.harness && act.sessionId ? `${act.harness}:${act.sessionId}` : "");
      const bareSid = String(act.bareSessionId || act.sessionId || "").replace(/^orca-/, "");
      const newTitle = String(act.newTitle || "").trim();
      if (newTitle) {
        for (const proj of hubProjectsMeta) {
          for (const s of proj.sessions || []) {
            if (`${s.harness}:${s.id}` === targetKey || (Boolean(bareSid) && s.orcaSessionId === bareSid)) {
              s.title = newTitle;
            }
          }
        }
        for (const s of hubStandaloneSessions) {
          if (`${s.harness}:${s.id}` === targetKey || (Boolean(bareSid) && s.orcaSessionId === bareSid)) {
            s.title = newTitle;
          }
        }
        for (const ck of [
          targetKey,
          act.harness && bareSid ? `${act.harness}:${bareSid}` : "",
          act.harness && bareSid ? `${act.harness}:orca-${bareSid}` : "",
        ]) {
          if (ck && sessionPayloadCache.has(ck)) {
            const cached = sessionPayloadCache.get(ck);
            if (cached && typeof cached === "object") cached.title = newTitle;
          }
        }
        if (
          activeInspectedConversation &&
          (`${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}` === targetKey ||
            (Boolean(bareSid) && String(activeInspectedConversation.sessionId || "").replace(/^orca-/, "") === bareSid))
        ) {
          activeInspectedConversation.title = newTitle;
          const hdrTitle = threadInspector.querySelector(".mhh-ti-title");
          if (hdrTitle) hdrTitle.textContent = newTitle;
        }
        renderUnifiedSidebarTree();
        void resolveOrcaRendererBridge().then((b) => {
          const st = b?.mainStore?.getState?.();
          if (!st || !bareSid) return;
          for (const tabs of Object.values(st.unifiedTabsByWorktree || {})) {
            for (const t of Array.isArray(tabs) ? tabs : []) {
              if (
                t?.entityId === bareSid ||
                t?.orcaSessionId === bareSid ||
                t?.id === `structured-agent-session-${bareSid}`
              ) {
                try {
                  st.setTabCustomLabel?.(t.id, newTitle);
                } catch {}
              }
            }
          }
        });
      }
      lastMetaRenderSig = "";
      void refreshTopbarMeta(true);
    } else if (act.kind === "composerWorktreeCreated") {
      const wtPath = normalizePosix(act.worktreePath || "");
      if (wtPath) {
        const curStageKey = activeInspectedConversation
          ? `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`
          : "";
        const targetKey = act.sessionKey || curStageKey;
        if (targetKey) {
          sessionWorktreeOverrideByKey.set(targetKey, wtPath);
        }
        if (activeInspectedConversation && (!act.sessionKey || curStageKey === targetKey)) {
          activeInspectedConversation.projectPath = wtPath;
          if (act.branch) activeInspectedConversation.projectName = act.branch;
        }
        void resolveOrcaRendererBridge().then((b) => {
          const st = b?.mainStore?.getState?.();
          try {
            st?.fetchAllWorktrees?.();
          } catch {}
        });
        lastMetaRenderSig = "";
        void refreshTopbarMeta(true).then(() => {
          activeComposerWorktreeSyncFn?.();
        });
      }
    } else if (act.kind === "openRightDockedTerminal") {
      setRightDockedTerminalOpen(true, act.projectPath || "", act.projectName || "", act.scope || "");
    } else if (act.kind === "activateWorkspace" || act.kind === "focusTerminal" || act.kind === "revealLiveStage") {
      void activateWorktreeInCenterStage(act.projectPath || "", act.workspaceId || "");
    }
  }

  // ============================================================================
  // [ZH] 本地智能全局搜索引擎（#mhh-orca-omni-spotlight · ⌘K / ⌥⌘P）
  //      统一索引记忆/技能、代码符号与行号、跨厂深层会话内容与 Rust 干细胞多语言架构进化蓝图，双栏实时预览 + 一键直达编辑
  // [EN] Local Intelligence Global Omni-Search Spotlight (#mhh-orca-omni-spotlight · ⌘K / ⌥⌘P)
  // ============================================================================
  const omniBackdropEl = document.createElement("div");
  omniBackdropEl.id = "mhh-orca-omni-backdrop";
  omniBackdropEl.hidden = true;
  document.body.appendChild(omniBackdropEl);

  const OMNI_DOMAINS = [
    ["all", "\u5168\u90e8", "All"],
    ["memory", "\u8bb0\u5fc6\u4e0e\u6280\u80fd", "Memory & Skills"],
    ["code", "\u4ee3\u7801\u4e0e\u6587\u4ef6", "Code & Files"],
    ["session", "Agent \u5bf9\u8bdd", "Conversations"],
    ["stem-cell", "\u5e72\u7ec6\u80de\u8fdb\u5316", "Stem-Cell"],
  ];

  let omniSelectedIdx = 0;
  let omniActiveDomain = "all";
  let omniCurrentItems = [];
  let omniDebounceTimer = 0;
  let omniReqSeq = 0;
  let omniDragOffsetX = 0;
  let omniDragOffsetY = 0;

  function closeLocalIntelligenceOmniSpotlight() {
    if (omniDebounceTimer) {
      clearTimeout(omniDebounceTimer);
      omniDebounceTimer = 0;
    }
    omniReqSeq++;
    omniBackdropEl.hidden = true;
    omniBackdropEl.replaceChildren();
  }

  function appendHighlightedQueryText(el, rawText, query) {
    const src = String(rawText || "");
    const q = String(query || "").trim().replace(/:(\d+)(?::\d+)?$/, "").trim();
    if (!q || q.length < 1) {
      el.textContent = src;
      return;
    }
    const tokens = q
      .split(/\s+/)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .filter(Boolean);
    if (!tokens.length) {
      el.textContent = src;
      return;
    }
    const re = new RegExp(`(${tokens.join("|")})`, "gi");
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) el.appendChild(document.createTextNode(src.slice(last, m.index)));
      const mk = document.createElement("mark");
      mk.textContent = m[1];
      el.appendChild(mk);
      last = m.index + m[0].length;
    }
    if (last < src.length) el.appendChild(document.createTextNode(src.slice(last)));
  }

  function buildDefaultOmniQuickItems() {
    const items = [];
    for (const p of hubProjectsMeta.slice(0, 6)) {
      for (const s of (p.sessions || []).slice(0, 3)) {
        items.push({
          domain: "session",
          title: s.title || s.id,
          subtitle: `${p.name} \u00b7 ${s.harness}`,
          badge: s.harness.toUpperCase(),
          harness: s.harness,
          sessionId: s.id,
          projectPath: p.path || "",
          projectName: p.name || "",
          filePath: s.filePath || "",
          snippet: s.phaseSummary || p.path || "",
          previewLines: [],
          _sessionRec: s,
        });
      }
    }
    for (const s of hubStandaloneSessions.slice(0, 5)) {
      items.push({
        domain: "session",
        title: s.title || s.id,
        subtitle: `${L("\u72ec\u7acb\u4f1a\u8bdd", "Standalone")} \u00b7 ${s.harness}`,
        badge: s.harness.toUpperCase(),
        harness: s.harness,
        sessionId: s.id,
        projectPath: "",
        projectName: "",
        filePath: s.filePath || "",
        snippet: "",
        previewLines: [],
        _sessionRec: s,
      });
    }
    for (const p of hubProjectsMeta.slice(0, 6)) {
      items.push({
        domain: "stem-cell",
        title: `${L("\u5e72\u7ec6\u80de\u67b6\u6784\u8fdb\u5316\u8bca\u65ad", "Stem-Cell Vitality Audit")} \u00b7 ${p.name}`,
        subtitle: p.path || "",
        badge: "STEM-CELL",
        projectPath: p.path || "",
        projectName: p.name || "",
        filePath: p.path || "",
      });
    }
    return items.slice(0, 22);
  }

  function openLocalIntelligenceOmniSpotlight({ initialQuery = "", initialDomain = "all" } = {}) {
    if (!omniBackdropEl.hidden && !initialQuery && initialDomain === omniActiveDomain) {
      closeLocalIntelligenceOmniSpotlight();
      return;
    }
    omniActiveDomain = initialDomain || "all";
    omniSelectedIdx = 0;
    omniBackdropEl.replaceChildren();
    omniBackdropEl.hidden = false;

    const modal = document.createElement("div");
    modal.id = "mhh-orca-omni-spotlight";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    const applyModalDragTransform = () => {
      modal.style.transform = `translate3d(${Math.round(omniDragOffsetX)}px, ${Math.round(omniDragOffsetY)}px, 0)`;
    };
    applyModalDragTransform();
    modal.addEventListener("click", (ev) => ev.stopPropagation());
    omniBackdropEl.onclick = () => closeLocalIntelligenceOmniSpotlight();

    const topRow = document.createElement("div");
    topRow.className = "mhh-omni-top";
    topRow.title = L("\u6309\u4f4f\u62d6\u52a8\u60ac\u6d6e\u7a97 \u00b7 \u53cc\u51fb\u56de\u5230\u5c4f\u5e55\u4e2d\u592e", "Drag anywhere on top bar \u00b7 Double-click to re-center");
    const gripSpan = document.createElement("span");
    gripSpan.className = "mhh-omni-grip";
    gripSpan.innerHTML = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.1"/><circle cx="7" cy="3" r="1.1"/><circle cx="3" cy="7" r="1.1"/><circle cx="7" cy="7" r="1.1"/><circle cx="3" cy="11" r="1.1"/><circle cx="7" cy="11" r="1.1"/></svg>`;
    const lensSpan = document.createElement("span");
    lensSpan.style.display = "inline-flex";
    lensSpan.style.color = "#60a5fa";
    lensSpan.innerHTML = buildOmniLensSvg(16);
    const input = document.createElement("input");
    input.type = "text";
    input.className = "mhh-omni-input";
    input.value = initialQuery;
    input.placeholder = L(
      "\u641c\u7d22\u8bb0\u5fc6\u3001\u4ee3\u7801\u7b26\u53f7\u4e0e\u884c\u53f7 (file:120)\u3001\u8de8\u5382 Agent \u5bf9\u8bdd\u6216\u5e72\u7ec6\u80de\u91cd\u6784\u70ed\u70b9\u2026",
      "Search memory, code symbols & file:line, deep agent chats, or Stem-Cell hotspots\u2026"
    );
    const perfPill = document.createElement("span");
    perfPill.className = "mhh-omni-perf";
    perfPill.textContent = "Rust \u00b7 <1ms";
    topRow.append(gripSpan, lensSpan, input, perfPill);

    // 丝滑指针拖拽 + 视口边界夹紧（点击输入框本身仍保持原生文本选择，拖拽顶栏任意非输入区域自由移动，双击一键居中）
    let dragPointerId = -1;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragBaseX = 0;
    let dragBaseY = 0;
    topRow.addEventListener("dblclick", (ev) => {
      if (ev.target === input) return;
      omniDragOffsetX = 0;
      omniDragOffsetY = 0;
      applyModalDragTransform();
    });
    topRow.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.target === input || (ev.target instanceof Element && ev.target.closest("input, button"))) {
        return;
      }
      ev.preventDefault();
      dragPointerId = ev.pointerId;
      dragStartX = ev.clientX;
      dragStartY = ev.clientY;
      dragBaseX = omniDragOffsetX;
      dragBaseY = omniDragOffsetY;
      modal.classList.add("is-dragging");
      try {
        topRow.setPointerCapture(ev.pointerId);
      } catch {}
    });
    topRow.addEventListener("pointermove", (ev) => {
      if (ev.pointerId !== dragPointerId) return;
      const maxX = Math.max(40, (window.innerWidth - modal.offsetWidth) / 2 + modal.offsetWidth * 0.35);
      const maxY = Math.max(40, (window.innerHeight - modal.offsetHeight) / 2 + modal.offsetHeight * 0.35);
      omniDragOffsetX = Math.max(-maxX, Math.min(maxX, dragBaseX + (ev.clientX - dragStartX)));
      omniDragOffsetY = Math.max(-maxY, Math.min(maxY, dragBaseY + (ev.clientY - dragStartY)));
      applyModalDragTransform();
    });
    const endModalDrag = (ev) => {
      if (ev.pointerId !== dragPointerId) return;
      dragPointerId = -1;
      modal.classList.remove("is-dragging");
      try {
        topRow.releasePointerCapture(ev.pointerId);
      } catch {}
      input.focus();
    };
    topRow.addEventListener("pointerup", endModalDrag);
    topRow.addEventListener("pointercancel", endModalDrag);

    const domRow = document.createElement("div");
    domRow.className = "mhh-omni-domains";
    const domButtons = new Map();
    for (const [domId, zhLbl, enLbl] of OMNI_DOMAINS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `mhh-omni-dom-pill${omniActiveDomain === domId ? " is-active" : ""}`;
      b.dataset.omniDomain = domId;
      b.textContent = L(zhLbl, enLbl);
      b.addEventListener("click", () => {
        omniActiveDomain = domId;
        for (const [id, el] of domButtons) el.classList.toggle("is-active", id === domId);
        triggerOmniQuery(input.value, true);
        input.focus();
      });
      domButtons.set(domId, b);
      domRow.appendChild(b);
    }

    const mainGrid = document.createElement("div");
    mainGrid.className = "mhh-omni-main";
    const listCol = document.createElement("div");
    listCol.className = "mhh-omni-list";
    const prevCol = document.createElement("div");
    prevCol.className = "mhh-omni-preview";
    mainGrid.append(listCol, prevCol);

    const footRow = document.createElement("div");
    footRow.className = "mhh-omni-foot";
    const footKeys = document.createElement("div");
    footKeys.className = "mhh-omni-foot-keys";
    footKeys.innerHTML =
      `<span><kbd class="mhh-omni-kbd">\u21b5</kbd>${L("\u76f4\u8fbe\u5e76\u7f16\u8f91", "Jump & Edit")}</span>` +
      `<span><kbd class="mhh-omni-kbd">\u2318\u21b5</kbd>${L("\u5b8c\u6574\u7f16\u8f91\u5668", "Full Editor")}</span>` +
      `<span><kbd class="mhh-omni-kbd">\u2325\u21b5</kbd>${L("\u5f15\u7528\u81f3\u5bf9\u8bdd", "Cite in Chat")}</span>` +
      `<span><kbd class="mhh-omni-kbd">Tab</kbd>${L("\u5207\u6362\u7ef4\u5ea6", "Domain")}</span>` +
      `<span><kbd class="mhh-omni-kbd">Esc</kbd>${L("\u5173\u95ed", "Close")}</span>`;
    const footCount = document.createElement("span");
    footRow.append(footKeys, footCount);

    modal.append(topRow, domRow, mainGrid, footRow);
    omniBackdropEl.appendChild(modal);

    const executePickedHit = async (hit, { forceFullEditor = false, citeInChat = false } = {}) => {
      if (!hit) return;
      const activeQueryText = String(input.value || "").trim().replace(/:(\d+)(?::\d+)?$/, "").trim();
      closeLocalIntelligenceOmniSpotlight();

      if (citeInChat && hit.filePath) {
        const refToken = hit.lineNumber > 0 ? `@${hit.filePath}:${hit.lineNumber} ` : `@${hit.filePath} `;
        const ta = !threadInspector.hidden ? threadInspector.querySelector(".mhh-ti-textarea") : null;
        if (ta instanceof HTMLTextAreaElement) {
          ta.value = `${ta.value}${ta.value && !/\s$/.test(ta.value) ? " " : ""}${refToken}`;
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.focus();
          return;
        }
        const nativeEd = findNativeChatEditableInStage(null);
        if (nativeEd) {
          insertPathsIntoNativeEditable(nativeEd, [{ path: hit.lineNumber > 0 ? `${hit.filePath}:${hit.lineNumber}` : hit.filePath }]);
          return;
        }
      }

      if (isOrcaWorkspaceBoardOpen()) {
        await returnToOrcaWorkspacesSurface({ closeBoardIfOpen: true });
      }

      if (
        hit.domain === "session" ||
        (hit.domain === "memory" && hit.sessionId && (!hit.filePath || String(hit.filePath).endsWith("session-groups.json")))
      ) {
        const bareSid = String(hit.sessionId || "").replace(/^orca-/, "");
        const foundLive =
          findLiveSessionRecordByKey(`${hit.harness}:${hit.sessionId}`) ||
          findLiveSessionRecordByKey(`${hit.harness}:${bareSid}`) ||
          findLiveSessionRecordByKey(`${hit.harness}:orca-${bareSid}`);
        const rec =
          hit._sessionRec ||
          foundLive?.session || {
            id: hit.sessionId,
            harness: hit.harness || "antigravity",
            title: hit.title,
            filePath: hit.filePath || "",
            projectPath: hit.projectPath || "",
          };
        openSessionInStageByRecord(rec, hit.projectPath || foundLive?.project?.path || "");
        if (activeQueryText.length >= 2) {
          const qLow = activeQueryText.toLowerCase();
          window.setTimeout(() => {
            const turnsEls = [...threadInspector.querySelectorAll(".mhh-ti-turn")];
            const matchedTurn = turnsEls.reverse().find((el) => String(el.textContent || "").toLowerCase().includes(qLow));
            if (matchedTurn instanceof HTMLElement) {
              matchedTurn.scrollIntoView({ behavior: "smooth", block: "center" });
              matchedTurn.classList.add("is-omni-jump-highlight");
              window.setTimeout(() => matchedTurn.classList.remove("is-omni-jump-highlight"), 2200);
            }
          }, 260);
        }
        return;
      }

      if (hit.domain === "stem-cell" && !hit.isHotspotFile) {
        const audit = hit._stemAudit || (hit.projectPath ? evolutionAuditCacheByPath.get(hit.projectPath) : null);
        if (audit) {
          const md = [
            `# Stem-Cell Polyglot Architecture Blueprint \u00b7 ${audit.projectName || "Project"} (${audit.vitalityScore}/100)`,
            "",
            `## Host ABI & Runtime Constraints`,
            ...(audit.hostAbiConstraints || []).map((c) => `- ${c}`),
            "",
            `## Top Module Refactoring Hotspots`,
            ...(audit.moduleHotspots || []).slice(0, 8).map(
              (h, i) => `${i + 1}. **${h.relPath}** (${h.lines} LOC, \`${h.currentLanguage} -> ${h.recommendedTarget}\`) \u2014 ${h.rationale}`
            ),
            "",
            `## 4-Phase Strangler-Fig & Shadow Verification Plan`,
            ...(audit.stranglerPlan || []).map((p) => `- **Phase ${String(p.phase).replace(/^Phase\\s+/i, "")} \u00b7 ${p.title}**: ${p.detail}`),
          ].join("\n");
          renderTopModal(
            {
              kind: "readOnlyDoc",
              title: `${audit.projectName || "Project"} \u00b7 Stem-Cell Blueprint (${audit.vitalityScore}/100)`,
              subtitle: hit.projectPath || "",
              body: md,
            },
            "nexus",
            "hub.nexusMessage"
          );
        } else if (hit.projectPath) {
          openLocalIntelligenceOmniSpotlight({ initialDomain: "stem-cell" });
        }
        return;
      }

      if (hit.filePath) {
        if (!forceFullEditor && !threadInspector.hidden) {
          await openFileInSessionSplitPane({
            filePath: hit.filePath,
            lineHint: hit.lineNumber || 1,
            label: hit.title,
            repoRoot: hit.projectPath || hubFocusedProjectPath || "",
            autoEdit: true,
          });
          return;
        }
        const bridge = await resolveOrcaRendererBridge();
        const st = bridge.mainStore?.getState?.();
        const wsTarget = resolveOrcaWorkspaceTarget(st, hit.filePath, hit.projectPath || "");
        if (forceFullEditor && wsTarget?.id) {
          await openRealFileInOrca({
            filePath: hit.filePath,
            repoRoot: hit.projectPath || "",
            syncExplorer: true,
          });
          return;
        }
        const projMatch =
          hubProjectsMeta.find((p) => p.path && hit.projectPath && normalizePosix(p.path) === normalizePosix(hit.projectPath)) ||
          hubProjectsMeta[0] ||
          null;
        const fallbackSess = (projMatch?.sessions || [])[0] || hubStandaloneSessions[0] || null;
        if (fallbackSess) {
          openSessionInStageByRecord(fallbackSess, projMatch?.path || hit.projectPath || "", {
            restoreSplitSpec: { filePath: hit.filePath, lineHint: hit.lineNumber || 1 },
          });
          return;
        }
        await openRealFileInOrca({
          filePath: hit.filePath,
          repoRoot: hit.projectPath || "",
          syncExplorer: true,
        });
      }
    };

    const renderOmniPreview = (hit) => {
      prevCol.replaceChildren();
      if (!hit) {
        const emp = document.createElement("div");
        emp.className = "mhh-fv-meta";
        emp.textContent = L("\u672a\u627e\u5230\u5339\u914d\u7ed3\u679c", "No matching local intelligence records.");
        prevCol.appendChild(emp);
        return;
      }

      const phdr = document.createElement("div");
      phdr.className = "mhh-omni-prev-hdr";
      const ptitle = document.createElement("div");
      ptitle.className = "mhh-omni-prev-title";
      const showLineInHdr = hit.domain !== "session" && hit.domain !== "stem-cell" && hit.lineNumber > 0;
      const hasTrailingLn = showLineInHdr && String(hit.title || "").endsWith(`:${hit.lineNumber}`);
      ptitle.textContent = showLineInHdr && !hasTrailingLn ? `${hit.title} : L${hit.lineNumber}` : hit.title;
      const ppath = document.createElement("div");
      ppath.className = "mhh-omni-prev-path";
      ppath.textContent = hit.filePath || hit.subtitle || "";
      phdr.append(ptitle, ppath);
      prevCol.appendChild(phdr);

      if (hit._stemAudit) {
        const audit = hit._stemAudit;
        const sumCard = document.createElement("div");
        sumCard.className = "mhh-fv-card";
        const sTop = document.createElement("div");
        sTop.className = "mhh-fv-hdr";
        const sLbl = document.createElement("span");
        sLbl.className = "mhh-fv-title";
        sLbl.textContent = `${audit.projectName || "Project"} \u00b7 ${L("\u67b6\u6784\u6d3b\u529b\u8bc4\u5206", "Architecture Vitality")}`;
        const sSc = document.createElement("span");
        sSc.className = "mhh-fv-score";
        sSc.textContent = `${audit.vitalityScore}/100`;
        sTop.append(sLbl, sSc);
        sumCard.appendChild(sTop);

        for (const stp of (audit.stranglerPlan || []).slice(0, 4)) {
          const pEl = document.createElement("div");
          pEl.className = "mhh-fv-meta";
          pEl.textContent = `Phase ${stp.phase} \u00b7 ${stp.title}: ${stp.detail}`;
          sumCard.appendChild(pEl);
        }
        prevCol.appendChild(sumCard);

        const tierCard = document.createElement("div");
        tierCard.className = "mhh-fv-card";
        const tHdr = document.createElement("div");
        tHdr.className = "mhh-fv-title";
        tHdr.textContent = L("7 \u5c42\u5e72\u7ec6\u80de\u8fdb\u5316\u94fe\u8def (Skill \u2192 Organization)", "7-Tier Stem-Cell Evolution Cascade");
        tierCard.appendChild(tHdr);
        for (const tr of audit.sevenTierCascade || []) {
          const rEl = document.createElement("div");
          rEl.className = "mhh-fv-meta";
          rEl.textContent = `${tr.tier} ${tr.name} \u2014 ${tr.role}`;
          tierCard.appendChild(rEl);
        }
        prevCol.appendChild(tierCard);
        return;
      }

      if (Array.isArray(hit.previewLines) && hit.previewLines.length > 0) {
        const cbox = document.createElement("div");
        cbox.className = "mhh-omni-code-box";
        for (const pl of hit.previewLines) {
          const row = document.createElement("div");
          row.className = `mhh-omni-preview-line${pl.isMatch ? " is-hit" : ""}`;
          const ln = document.createElement("span");
          ln.className = "mhh-omni-ln";
          ln.textContent = String(pl.line || "");
          const txt = document.createElement("span");
          appendHighlightedQueryText(txt, pl.text || "", input.value);
          row.append(ln, txt);
          cbox.appendChild(row);
        }
        prevCol.appendChild(cbox);
      } else if (hit.snippet) {
        const sbox = document.createElement("div");
        sbox.className = "mhh-fv-card";
        const stxt = document.createElement("div");
        stxt.className = "mhh-fv-meta";
        stxt.style.whiteSpace = "pre-wrap";
        appendHighlightedQueryText(stxt, hit.snippet, input.value);
        sbox.appendChild(stxt);
        prevCol.appendChild(sbox);
      }

      const actBar = document.createElement("div");
      actBar.className = "mhh-fv-acts";
      const editNowBtn = document.createElement("button");
      editNowBtn.type = "button";
      editNowBtn.className = "mhh-fv-btn";
      editNowBtn.textContent =
        hit.domain === "session"
          ? L("\u21b5 \u6253\u5f00\u5bf9\u8bdd", "\u21b5 Open Conversation")
          : L("\u21b5 \u76f4\u8fbe\u5e76\u539f\u5730\u7f16\u8f91", "\u21b5 Jump & Edit Inline");
      editNowBtn.addEventListener("click", () => void executePickedHit(hit));
      actBar.appendChild(editNowBtn);
      if (hit.filePath && hit.domain !== "session") {
        const fullEdBtn = document.createElement("button");
        fullEdBtn.type = "button";
        fullEdBtn.className = "mhh-fv-btn";
        fullEdBtn.textContent = L("\u2318\u21b5 Orca \u5b8c\u6574\u7f16\u8f91\u5668", "\u2318\u21b5 Full Orca Editor");
        fullEdBtn.addEventListener("click", () => void executePickedHit(hit, { forceFullEditor: true }));
        actBar.appendChild(fullEdBtn);
      }
      prevCol.appendChild(actBar);
    };

    const renderOmniList = () => {
      listCol.replaceChildren();
      footCount.textContent = `${omniCurrentItems.length} ${L("\u9879", "results")}`;
      if (!omniCurrentItems.length) {
        renderOmniPreview(null);
        return;
      }
      omniSelectedIdx = Math.max(0, Math.min(omniCurrentItems.length - 1, omniSelectedIdx));
      omniCurrentItems.forEach((hit, idx) => {
        const row = document.createElement("div");
        row.className = `mhh-omni-item${idx === omniSelectedIdx ? " is-selected" : ""}`;
        const icWrap = document.createElement("span");
        icWrap.style.display = "inline-flex";
        icWrap.style.flexShrink = "0";
        if (hit.domain === "memory") {
          icWrap.innerHTML = build3dRotatingMemoryPrismSvg();
        } else if (hit.domain === "session") {
          icWrap.innerHTML = buildOemBrandSvg(hit.harness || "antigravity");
        } else if (hit.domain === "stem-cell") {
          icWrap.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="#34d399" stroke-width="1.5" stroke-linecap="round"><path d="M8 1.6v12.8"/><circle cx="4.2" cy="4.5" r="1.3" fill="#34d399"/><circle cx="11.8" cy="8" r="1.3" fill="#60a5fa"/><circle cx="4.2" cy="11.5" r="1.3" fill="#a78bfa"/></svg>`;
        } else {
          icWrap.appendChild(buildFileTypeBadgeNode(hit.filePath || hit.title));
        }

        const body = document.createElement("div");
        body.className = "mhh-omni-item-body";
        const tEl = document.createElement("div");
        tEl.className = "mhh-omni-item-title";
        const showLineInRow = hit.domain !== "session" && hit.domain !== "stem-cell" && hit.lineNumber > 0;
        const alreadyHasLn = showLineInRow && String(hit.title || "").endsWith(`:${hit.lineNumber}`);
        const dispTitle = showLineInRow && !alreadyHasLn ? `${hit.title}:${hit.lineNumber}` : hit.title.replace(/:1$/, "");
        appendHighlightedQueryText(tEl, dispTitle, input.value);
        const sEl = document.createElement("div");
        sEl.className = "mhh-omni-item-sub";
        sEl.textContent = hit.subtitle || hit.projectName || "";
        body.append(tEl, sEl);

        const bdg = document.createElement("span");
        bdg.className = "mhh-omni-badge";
        bdg.textContent = hit.symbolKind || hit.badge || hit.domain.toUpperCase();

        row.append(icWrap, body, bdg);
        row.addEventListener("mouseenter", () => {
          if (omniSelectedIdx === idx) return;
          omniSelectedIdx = idx;
          for (const [i, child] of Array.from(listCol.children).entries()) {
            child.classList.toggle("is-selected", i === idx);
          }
          renderOmniPreview(omniCurrentItems[omniSelectedIdx]);
        });
        row.addEventListener("click", (ev) => {
          void executePickedHit(hit, {
            forceFullEditor: Boolean(ev.metaKey || ev.ctrlKey),
            citeInChat: Boolean(ev.altKey),
          });
        });
        listCol.appendChild(row);
      });
      renderOmniPreview(omniCurrentItems[omniSelectedIdx]);
      const selEl = listCol.children[omniSelectedIdx];
      if (selEl instanceof HTMLElement) selEl.scrollIntoView({ block: "nearest" });
    };

    const triggerOmniQuery = (rawVal, immediate = false) => {
      if (omniDebounceTimer) clearTimeout(omniDebounceTimer);
      const q = String(rawVal || "").trim();
      const mySeq = ++omniReqSeq;

      const runFetch = async () => {
        if (omniActiveDomain === "stem-cell") {
          const targetProjPath = hubFocusedProjectPath || hubProjectsMeta[0]?.path || "";
          try {
            const r = await fetch(`${ORIGIN}/evolution-audit`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
              body: JSON.stringify({ projectPath: targetProjPath }),
            });
            const audit = r.ok ? await r.json() : null;
            if (mySeq !== omniReqSeq) return;
            if (audit?.ok) {
              evolutionAuditCacheByPath.set(targetProjPath, audit);
              perfPill.textContent = `Rust \u00b7 ${((Number(audit.elapsedUs) || 350) / 1000).toFixed(2)}ms`;
              const stemItems = [
                {
                  domain: "stem-cell",
                  title: `${audit.projectName || "Workspace"} \u00b7 ${L("\u5168\u5c40\u5e72\u7ec6\u80de\u8fdb\u5316\u84dd\u56fe", "Stem-Cell Evolution Blueprint")} (${audit.vitalityScore}/100)`,
                  subtitle: (audit.detectedLanguages || []).map((l) => `${l.language} (${l.files}f)`).join(" \u00b7 "),
                  badge: `${audit.vitalityScore}/100`,
                  projectPath: targetProjPath,
                  _stemAudit: audit,
                },
                ...(audit.moduleHotspots || [])
                  .filter((h) => !q || h.relPath.toLowerCase().includes(q.toLowerCase()) || h.recommendedTarget.toLowerCase().includes(q.toLowerCase()))
                  .map((h) => ({
                    domain: "stem-cell",
                    isHotspotFile: true,
                    title: h.relPath,
                    subtitle: `${h.currentLanguage} \u2192 ${h.recommendedTarget} \u00b7 ${h.strategy}`,
                    badge: h.dominantAxis,
                    filePath: h.filePath,
                    lineNumber: 1,
                    projectPath: targetProjPath,
                    snippet: `${h.rationale}\n\nLines: ${h.lines} LOC \u00b7 Dominant Pressure: ${h.dominantAxis}\nRecommended Target Runtime: ${h.recommendedTarget}`,
                  })),
              ];
              omniCurrentItems = stemItems;
              omniSelectedIdx = 0;
              renderOmniList();
              return;
            }
          } catch {}
        }

        if (!q && omniActiveDomain === "all") {
          omniCurrentItems = buildDefaultOmniQuickItems();
          omniSelectedIdx = 0;
          perfPill.textContent = "Rust \u00b7 Ready";
          renderOmniList();
          return;
        }

        try {
          const projectsPayload = hubProjectsMeta
            .filter((p) => p && p.path)
            .map((p) => ({ id: p.id, name: p.name, path: p.path }));
          const sessionsPayload = [
            ...hubProjectsMeta.flatMap((p) =>
              (p.sessions || []).map((s) => ({
                id: s.id,
                harness: s.harness,
                title: s.title,
                projectName: p.name,
                projectPath: p.path,
                filePath: s.filePath || "",
                summary: s.phaseSummary || "",
                updatedAt: s.updatedAt || 0,
                files: (s.files || []).slice(0, 16),
              }))
            ),
            ...hubStandaloneSessions.map((s) => ({
              id: s.id,
              harness: s.harness,
              title: s.title,
              projectName: "",
              projectPath: "",
              filePath: s.filePath || "",
              summary: s.phaseSummary || "",
              updatedAt: s.updatedAt || 0,
              files: (s.files || []).slice(0, 16),
            })),
          ];
          const resp = await fetch(`${ORIGIN}/omni-search`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
            body: JSON.stringify({
              query: q,
              domain: omniActiveDomain,
              limit: 64,
              projects: projectsPayload,
              sessions: sessionsPayload,
            }),
          });
          const data = resp.ok ? await resp.json() : null;
          if (mySeq !== omniReqSeq) return;
          const elapsedMs = ((Number(data?.elapsedUs) || 420) / 1000).toFixed(2);
          perfPill.textContent = `${data?.engine === "rust" ? "Rust" : "Engine"} \u00b7 ${elapsedMs}ms`;
          omniCurrentItems = Array.isArray(data?.hits) ? data.hits : [];
          omniSelectedIdx = 0;
          renderOmniList();
        } catch {
          if (mySeq !== omniReqSeq) return;
          omniCurrentItems = [];
          renderOmniList();
        }
      };

      if (immediate) void runFetch();
      else omniDebounceTimer = window.setTimeout(() => void runFetch(), 35);
    };

    input.addEventListener("input", () => triggerOmniQuery(input.value, false));
    input.addEventListener("keydown", (kev) => {
      if (kev.key === "Escape") {
        kev.preventDefault();
        kev.stopPropagation();
        closeLocalIntelligenceOmniSpotlight();
        return;
      }
      if (kev.key === "ArrowDown") {
        kev.preventDefault();
        if (omniCurrentItems.length) {
          omniSelectedIdx = (omniSelectedIdx + 1) % omniCurrentItems.length;
          renderOmniList();
        }
        return;
      }
      if (kev.key === "ArrowUp") {
        kev.preventDefault();
        if (omniCurrentItems.length) {
          omniSelectedIdx = (omniSelectedIdx - 1 + omniCurrentItems.length) % omniCurrentItems.length;
          renderOmniList();
        }
        return;
      }
      if (kev.key === "Tab") {
        kev.preventDefault();
        const curDomIdx = OMNI_DOMAINS.findIndex((d) => d[0] === omniActiveDomain);
        const nextIdx = kev.shiftKey
          ? (curDomIdx - 1 + OMNI_DOMAINS.length) % OMNI_DOMAINS.length
          : (curDomIdx + 1) % OMNI_DOMAINS.length;
        omniActiveDomain = OMNI_DOMAINS[nextIdx][0];
        for (const [id, el] of domButtons) el.classList.toggle("is-active", id === omniActiveDomain);
        triggerOmniQuery(input.value, true);
        return;
      }
      if (kev.key === "Enter") {
        kev.preventDefault();
        kev.stopPropagation();
        const picked = omniCurrentItems[omniSelectedIdx];
        if (picked) {
          void executePickedHit(picked, {
            forceFullEditor: Boolean(kev.metaKey || kev.ctrlKey),
            citeInChat: Boolean(kev.altKey),
          });
        }
      }
    });

    triggerOmniQuery(initialQuery, true);
    requestAnimationFrame(() => {
      input.focus();
      if (initialQuery) input.select();
    });
  }

  let lastUiHotkeyAt = 0;
  function executeUiHotkeyAction(action) {
    const now = Date.now();
    if (now - lastUiHotkeyAt < 180) return;
    lastUiHotkeyAt = now;
    if (action === "toggleCenterDeck" || action === "toggleNexusPanel") {
      void syncOrcaRightSidebar("nexus", { toggle: true });
    } else if (action === "openOmniSearch") {
      openLocalIntelligenceOmniSpotlight();
    } else if (action === "toggleSidebarPeek") {
      toggleNativeSidebarPassthrough();
    }
  }

  // [ZH] 鼠标滑至主工作区与右侧边栏之间的分界缝（Screenshot 1 seam）自动向右丝滑延展弹出与整个右侧边栏等宽的简报（Screenshot 2）
  // [EN] Seam-anchored hover sensor: hovering the divider seam between Main Stage and Right Sidebar unfurls Briefing rightward across the exact Right Sidebar width
  function onWindowPointerDownForBriefing() {
    if (briefingHoverOpenTimer) {
      window.clearTimeout(briefingHoverOpenTimer);
      briefingHoverOpenTimer = 0;
    }
    briefingEdgeCue.classList.remove("is-armed");
  }
  window.addEventListener("pointerdown", onWindowPointerDownForBriefing, { capture: true, passive: true });

  function onWindowResizeForBriefingGeometry() {
    syncFloatingBriefingGeometry();
  }
  window.addEventListener("resize", onWindowResizeForBriefingGeometry, { passive: true });

  function onWindowPointerMoveForBriefing(ev) {
    if (disposed) return;
    if (ev.buttons !== 0) {
      if (briefingHoverOpenTimer) {
        window.clearTimeout(briefingHoverOpenTimer);
        briefingHoverOpenTimer = 0;
      }
      briefingEdgeCue.classList.remove("is-armed");
      if (!floatingBriefingOpen) syncFloatingBriefingGeometry();
      return;
    }
    if (!omniBackdropEl.hidden || !topModalRoot.hidden || !contextMenuEl.hidden) return;

    const geom = syncFloatingBriefingGeometry();
    const prevX = lastMainPointerX;
    lastMainPointerX = ev.clientX;
    const holdLeftBoundary = Math.min(geom.seamX, geom.drawerLeft);

    if (ev.clientX <= geom.seamX - 6) {
      wasPointerLeftOfSeam = true;
    }
    if (ev.clientX < holdLeftBoundary - 36) {
      briefingManuallyCollapsedLatch = false;
    }

    if (floatingBriefingOpen) {
      // [ZH] 只要鼠标处于分界缝右侧或简报覆盖区（含最右侧轨道区），100% 稳固保持绝不自动收起；仅当明显移回中央主工作区 320ms 后自动收起
      // [EN] Keep Briefing 100% rock-solid whenever cursor is anywhere right of `holdLeftBoundary - 28`; retract only when cursor returns to center stage
      if (ev.clientX >= holdLeftBoundary - 28 || briefingInputFocused) {
        isPointerInsideBriefingDrawer = true;
        if (briefingAutoCloseTimer) {
          window.clearTimeout(briefingAutoCloseTimer);
          briefingAutoCloseTimer = 0;
        }
        return;
      }
      isPointerInsideBriefingDrawer = false;
      const outsideGrace = Date.now() - floatingBriefingOpenedAt > 420;
      const frameQuiet = Date.now() - lastBriefingFramePointerAt > 360;
      if (outsideGrace && frameQuiet && ev.clientX < holdLeftBoundary - 44 && !briefingInputFocused) {
        if (!briefingAutoCloseTimer) scheduleFloatingBriefingAutoClose(320);
      }
      return;
    }

    if (briefingManuallyCollapsedLatch) {
      briefingEdgeCue.classList.remove("is-armed");
      return;
    }

    if (ev.clientY < geom.drawerTop + 4 || ev.clientY > geom.drawerBottom - 4) {
      briefingEdgeCue.classList.remove("is-armed");
      if (briefingHoverOpenTimer) {
        window.clearTimeout(briefingHoverOpenTimer);
        briefingHoverOpenTimer = 0;
      }
      return;
    }

    const tgt = ev.target instanceof Element ? ev.target : null;
    if (tgt && tgt.closest("[data-activity-item-id]")) {
      briefingEdgeCue.classList.remove("is-armed");
      if (briefingHoverOpenTimer) {
        window.clearTimeout(briefingHoverOpenTimer);
        briefingHoverOpenTimer = 0;
      }
      return;
    }

    const justCrossedLeftToRight =
      (wasPointerLeftOfSeam || (prevX >= 0 && prevX < geom.seamX - 2)) &&
      ev.clientX >= geom.seamX - 6;
    const hoveringSeamOrRightZone =
      (ev.clientX >= geom.seamX - 10 && ev.clientX <= geom.seamX + 12) ||
      justCrossedLeftToRight;

    if (hoveringSeamOrRightZone) {
      briefingEdgeCue.classList.add("is-armed");
      if (!briefingHoverOpenTimer) {
        briefingHoverOpenTimer = window.setTimeout(() => {
          briefingHoverOpenTimer = 0;
          if (!disposed && !floatingBriefingOpen && !briefingManuallyCollapsedLatch && lastMainPointerX >= geom.seamX - 12) {
            setFloatingBriefingOpen(true);
          }
        }, 95);
      }
    } else {
      briefingEdgeCue.classList.remove("is-armed");
      if (briefingHoverOpenTimer) {
        window.clearTimeout(briefingHoverOpenTimer);
        briefingHoverOpenTimer = 0;
      }
    }
  }
  window.addEventListener("pointermove", onWindowPointerMoveForBriefing, { passive: true });

  // 监听面板消息（全窗口模态框、0ms 直通 DOM 动作、悬浮简报指针保活与显式收起、外部链接、全局快捷键）
  function onWindowMessage(ev) {
    const d = ev.data;
    if (!d || typeof d !== "object" || d.token !== TOKEN) return;
    if (d.type === "mhh:openTopModal" && d.spec) {
      renderTopModal(d.spec, d.surface || "sidebar", d.channel || "hub.sidebarMessage");
    } else if (d.type === "mhh:domAction" && d.action) {
      executeHostDomAction(d.action);
    } else if (d.type === "mhh:briefingPointerActive") {
      lastBriefingFramePointerAt = Date.now();
      isPointerInsideBriefingDrawer = true;
      if (briefingAutoCloseTimer) {
        window.clearTimeout(briefingAutoCloseTimer);
        briefingAutoCloseTimer = 0;
      }
    } else if (d.type === "mhh:collapseFloatingBriefing") {
      briefingManuallyCollapsedLatch = true;
      isPointerInsideBriefingDrawer = false;
      setFloatingBriefingOpen(false);
    } else if (d.type === "mhh:briefingInputFocus") {
      briefingInputFocused = Boolean(d.focused);
    } else if (d.type === "mhh:openCenterDeck") {
      briefingManuallyCollapsedLatch = false;
      setFloatingBriefingOpen(true);
    } else if (d.type === "mhh:toggleCenterDeck") {
      const next = !floatingBriefingOpen;
      briefingManuallyCollapsedLatch = !next;
      setFloatingBriefingOpen(next);
    } else if (d.type === "mhh:toggleSidebarPeek") {
      executeUiHotkeyAction("toggleSidebarPeek");
    } else if (d.type === "mhh:openExternal" && typeof d.url === "string" && /^https?:\/\//i.test(d.url)) {
      window.open(d.url, "_blank", "noopener,noreferrer");
    }
  }
  window.addEventListener("message", onWindowMessage);

  // 监听顶层键盘快捷键（⌥⌘H 切换右侧悬浮简报，⌥⌘P 全局速搜，⌥⌘B 左栏原生透视，Esc 退出浮层/对话检视器）
  function onWindowKeydown(ev) {
    if (ev.key === "Escape") {
      // 中文/日韩输入法组词期间按 Esc 仅用于取消拼音候选串，严禁误杀运行中任务或关闭对话舞台
      if (ev.isComposing || ev.keyCode === 229) return;
      if (!omniBackdropEl.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeLocalIntelligenceOmniSpotlight();
        return;
      }
      if (floatingBriefingOpen) {
        ev.preventDefault();
        ev.stopPropagation();
        briefingManuallyCollapsedLatch = true;
        setFloatingBriefingOpen(false);
        return;
      }
      if (voiceRuntime.listening || voiceRuntime.speaking || voiceRuntime.statusHint) {
        ev.preventDefault();
        ev.stopPropagation();
        void stopVoiceCapture({ flushFinal: true });
        return;
      }
      if (!modelEffortPopover.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeModelEffortPopover();
        return;
      }
      if (!contextMenuEl.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeFloatingContextMenu();
        return;
      }
      if (!topModalRoot.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeTopModal();
        return;
      }
      const hasNativeRadixOverlay = Boolean(
        document.querySelector(
          '[role="dialog"]:not(#mhh-orca-top-modal-root *), [role="menu"]:not(#mhh-orca-context-menu *), [data-radix-popper-content-wrapper]'
        )
      );
      if (hasNativeRadixOverlay) {
        return;
      }
      if (!threadInspector.hidden) {
        const openComposerMenu = threadInspector.querySelector(
          ".mhh-ti-mention-pop:not([hidden]), .mhh-ti-plus-menu:not([hidden])"
        );
        if (openComposerMenu instanceof HTMLElement) {
          ev.preventDefault();
          ev.stopPropagation();
          for (const mEl of threadInspector.querySelectorAll(".mhh-ti-mention-pop, .mhh-ti-plus-menu")) {
            if (mEl instanceof HTMLElement) mEl.hidden = true;
          }
          return;
        }
        if (!turnDiffHoverCardEl.hidden) {
          ev.preventDefault();
          hideTurnDiffHoverCard();
          return;
        }
        const curStageKey = activeInspectedConversation
          ? `${activeInspectedConversation.harness}:${activeInspectedConversation.sessionId}`
          : "";
        const activeStream = curStageKey ? activeInspectorStreamsBySessionKey.get(curStageKey) : null;
        if ((activeStream && !activeStream.finished) || (curStageKey && hubActiveInspectorSessionKeys.has(curStageKey))) {
          ev.preventDefault();
          ev.stopPropagation();
          locallyAbortedSessionUntilByKey.set(curStageKey, Date.now() + 8000);
          hubActiveInspectorSessionKeys.delete(curStageKey);
          void invokeGatewayRpc(
            "hub.sidebarMessage",
            {
              type: "abortInspectorTurn",
              requestId: activeStream?.requestId || "",
              sessionKey: curStageKey,
            },
            "sidebar",
            { silent: true }
          );
          activeStream?.applyPacket({
            requestId: activeStream.requestId,
            sessionKey: curStageKey,
            phase: "aborted",
          });
          return;
        }
        ev.preventDefault();
        if (typeof activeIsSplitOpenFn === "function" && activeIsSplitOpenFn()) {
          activeCloseSplitFileFn?.();
          return;
        }
        closeThreadInspector({ reason: "user-explicit" });
        return;
      }
    }
    if (ev.metaKey && !ev.altKey && !ev.ctrlKey && !ev.shiftKey && (ev.key === "[" || ev.key === "]")) {
      const activeEl = document.activeElement;
      const inEditable =
        activeEl instanceof HTMLElement &&
        (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable);
      if (!inEditable && stepHubNavigationHistory(ev.key === "[" ? -1 : 1)) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
    }
    if (ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.code === "Backquote" || ev.key === "`")) {
      ev.preventDefault();
      ev.stopPropagation();
      setRightDockedTerminalOpen(!rightTermExpanded);
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && String(ev.code || "").toLowerCase() === "keyk") {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      openLocalIntelligenceOmniSpotlight();
      return;
    }
    if (ev.altKey && (ev.metaKey || ev.ctrlKey)) {
      const code = String(ev.code || "").toLowerCase();
      if (code === "keyh") {
        ev.preventDefault();
        executeUiHotkeyAction("toggleNexusPanel");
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

  // 自动隐藏滚动条状态驱动：仅在真实滚动发生的 700ms 内显露 5px 半透滑块，静止态 100% 隐形
  const scrollHideTimers = new WeakMap();
  function onWindowScrollCapture(ev) {
    const t = ev.target === document ? document.documentElement : ev.target;
    if (!(t instanceof Element)) return;
    t.setAttribute("data-mhh-scrolling", "1");
    const prev = scrollHideTimers.get(t);
    if (prev) clearTimeout(prev);
    scrollHideTimers.set(
      t,
      setTimeout(() => {
        t.removeAttribute("data-mhh-scrolling");
      }, 700)
    );
  }
  window.addEventListener("scroll", onWindowScrollCapture, { capture: true, passive: true });

  // 在 Orca 原生实时聊天面板（当 `#mhh-orca-thread-inspector` 隐藏时）兜底支持文件夹与跨栏文件芯片拖入输入框
  function findNativeChatEditableInStage(targetEl) {
    const stage =
      document.querySelector("[data-app-page-column]") ||
      document.querySelector("[data-workspace-shell-content]");
    if (!stage) return null;
    if (targetEl instanceof Element && stage.contains(targetEl)) {
      const direct = targetEl.closest("textarea, [contenteditable='true']");
      if (direct) return direct;
    }
    return stage.querySelector("textarea, [contenteditable='true']");
  }

  function insertPathsIntoNativeEditable(editable, items) {
    if (!editable || !items.length) return false;
    const refs = items.map((it) => `@${it.path}`).join(" ") + " ";
    editable.focus();
    if (editable.tagName === "TEXTAREA" || editable.tagName === "INPUT") {
      const proto = editable.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const start = typeof editable.selectionStart === "number" ? editable.selectionStart : editable.value.length;
      const end = typeof editable.selectionEnd === "number" ? editable.selectionEnd : editable.value.length;
      const prefix = start > 0 && !/\s$/.test(editable.value.slice(0, start)) ? " " : "";
      const nextVal = editable.value.slice(0, start) + prefix + refs + editable.value.slice(end);
      if (setter) setter.call(editable, nextVal);
      else editable.value = nextVal;
      editable.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    if (editable.isContentEditable) {
      document.execCommand("insertText", false, refs);
      return true;
    }
    return false;
  }

  // [ZH] 中央工作区全域模糊拖放识别（无论是我们的对话舞台还是 Orca 原生聊天页，拖入窗口任意位置均可识别并显示光晕与预览）
  // [EN] Whole-Center-Stage fuzzy file & folder drop recognition (works across the entire center workspace, not just the input box)
  let stageHaloHideTimer = 0;
  function pulseStageDropHalo() {
    stageDropHalo.hidden = false;
    if (stageHaloHideTimer) clearTimeout(stageHaloHideTimer);
    stageHaloHideTimer = window.setTimeout(() => {
      stageDropHalo.hidden = true;
    }, 240);
  }

  function isEventInsideCenterStage(ev) {
    const stage =
      document.querySelector("[data-app-page-column]") ||
      document.querySelector("[data-workspace-shell-content]");
    return Boolean(stage && ev.target instanceof Element && stage.contains(ev.target));
  }

  function onNativeStageDragOver(ev) {
    if (!isEventInsideCenterStage(ev)) return;
    if (!isFilesystemDragEvent(ev)) return;
    pulseStageDropHalo();

    if (!threadInspector.hidden && activeInspectedConversation) {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
      threadInspector.querySelector(".mhh-ti-card")?.classList.add("is-file-drop-over");
      return;
    }

    // [ZH] 原生 Orca 聊天页：即使鼠标在聊天消息流空白处而非输入框上，也允许松手直接把路径挂入下方聊天输入框
    // [EN] Native Orca chat view: allow dropping anywhere in the chat stage (fuzzy drop), routing references into the chat input
    const editable = findNativeChatEditableInStage(ev.target);
    if (!editable) return;
    const types = Array.from(ev.dataTransfer?.types || []);
    const isDirectInputTarget = ev.target instanceof Element && Boolean(ev.target.closest("textarea, [contenteditable='true']"));
    if (!isDirectInputTarget || activeDragPayload?.kind === "fs" || !types.includes("Files")) {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    }
  }

  function onNativeStageDrop(ev) {
    stageDropHalo.hidden = true;
    threadInspector.querySelector(".mhh-ti-card")?.classList.remove("is-file-drop-over");
    if (!isEventInsideCenterStage(ev)) return;
    if (!isFilesystemDragEvent(ev)) return;

    if (!threadInspector.hidden) return; // Handled by threadInspector's own drop handler

    const editable = findNativeChatEditableInStage(ev.target);
    if (!editable) return;
    const types = Array.from(ev.dataTransfer?.types || []);
    const isDirectInputTarget = ev.target instanceof Element && Boolean(ev.target.closest("textarea, [contenteditable='true']"));

    // 1) [ZH] 拖到原生聊天窗口空白处/消息区（模糊识别）或跨栏芯片拖入：统一提取文件/文件夹路径写入聊天框
    //    [EN] Dropped anywhere in native chat area outside input box (fuzzy drop) or cross-panel Hub chip drop
    if (!isDirectInputTarget || activeDragPayload?.kind === "fs" || !types.includes("Files")) {
      ev.preventDefault();
      ev.stopPropagation();
      void (async () => {
        const items = await extractDroppedFilesystemItems(ev);
        activeDragPayload = null;
        if (items.length && insertPathsIntoNativeEditable(editable, items)) {
          showTopToast(`Attached ${items.length} item${items.length > 1 ? "s" : ""} into native chat input.`);
        }
      })();
      return;
    }

    // 2) [ZH] 直接拖入原生聊天框且包含文件夹时，自动补充 `@/folder/path` 引用
    //    [EN] When Finder drop directly onto native input includes directories, inject `@/folder/path` references
    const dtFiles = Array.from(ev.dataTransfer?.files || []);
    if (dtFiles.length > 0 && typeof window.api?.fs?.getPathForFile === "function") {
      const rawPaths = dtFiles
        .map((f) => {
          try {
            return window.api.fs.getPathForFile(f) || "";
          } catch {
            return "";
          }
        })
        .filter(Boolean);
      if (rawPaths.length > 0) {
        void (async () => {
          const items = await normalizeAttachmentPaths(rawPaths);
          const dirs = items.filter((it) => it.isDirectory);
          if (dirs.length > 0 && insertPathsIntoNativeEditable(editable, dirs)) {
            showTopToast(`Inserted ${dirs.length} folder path${dirs.length > 1 ? "s" : ""} into native chat input.`);
          }
        })();
      }
    }
  }
  async function syncOrcaNativeAccountEnvToHost() {
    try {
      let codexHome = "";
      let claudeConfigDir = "";
      if (typeof window.api?.codexAccounts?.list === "function") {
        const cx = await window.api.codexAccounts.list().catch(() => null);
        const activeId = cx?.activeAccountId || cx?.activeAccountIdsByRuntime?.host || "";
        if (activeId && Array.isArray(cx?.accounts)) {
          const hit = cx.accounts.find((a) => a && (a.id === activeId || a.accountId === activeId));
          codexHome = String(hit?.codexHome || hit?.homePath || hit?.configDir || "").trim();
        }
      }
      if (typeof window.api?.claudeAccounts?.list === "function") {
        const cl = await window.api.claudeAccounts.list().catch(() => null);
        const activeId = cl?.activeAccountId || cl?.activeAccountIdsByRuntime?.host || "";
        if (activeId && Array.isArray(cl?.accounts)) {
          const hit = cl.accounts.find((a) => a && (a.id === activeId || a.accountId === activeId));
          claudeConfigDir = String(hit?.claudeConfigDir || hit?.homePath || hit?.configDir || "").trim();
        }
      }
      if (codexHome || claudeConfigDir) {
        await invokeGatewayRpc(
          "hub.sidebarMessage",
          { type: "syncOrcaAccountEnv", codexHome, claudeConfigDir },
          "sidebar"
        );
      }
    } catch {}
  }
  void syncOrcaNativeAccountEnvToHost();

  function onWindowDragEndOrBlur(ev) {
    activeDragPayload = null;
    stageDropHalo.hidden = true;
    threadInspector.querySelector(".mhh-ti-card")?.classList.remove("is-file-drop-over");
    for (const el of document.querySelectorAll(".is-drop-target")) {
      el.classList.remove("is-drop-target");
    }
    // 窗口失焦（例如用户 Cmd+Tab 切回 VS Code）时立即释放空闲热通道锁，确保 VS Code 0ms 原生直连无锁竞争
    if (ev?.type === "blur" && !disposed) {
      void invokeGatewayRpc(
        "hub.sidebarMessage",
        { type: "releaseWarmInspectorTurn", sessionKey: "" },
        "sidebar"
      ).catch(() => {});
    }
  }
  window.addEventListener("dragover", onNativeStageDragOver, true);
  window.addEventListener("drop", onNativeStageDrop, true);
  window.addEventListener("dragend", onWindowDragEndOrBlur, true);
  window.addEventListener("blur", onWindowDragEndOrBlur);

  // 当用户点击原生 Bots 区域或原生顶栏切换按钮时，自动收起中栏历史对话检视器并刷新右侧智能体融合看板状态
  function onWindowClickCapture(ev) {
    const t = ev.target;
    if (!(t instanceof Element)) return;
    if (
      !turnDiffHoverCardEl.hidden &&
      !t.closest("#mhh-orca-turn-diff-hover-card, .mhh-ti-cot-diff-pill")
    ) {
      hideTurnDiffHoverCard();
    }
    if (
      !modelEffortPopover.hidden &&
      !t.closest("#mhh-orca-model-effort-popover, .mhh-composer-model-pill, .mhh-native-composer-hub-pill")
    ) {
      closeModelEffortPopover();
    }
    if (!contextMenuEl.hidden && !t.closest("#mhh-orca-context-menu")) {
      closeFloatingContextMenu();
    }
    for (const pm of document.querySelectorAll(".mhh-ti-plus-menu:not([hidden])")) {
      if (!t.closest(".mhh-ti-plus-menu, .mhh-ti-attach-plus")) pm.hidden = true;
    }
    if (floatingBriefingOpen && !t.closest("#mhh-orca-vault-deck")) {
      setFloatingBriefingOpen(false);
    }
    if (t.closest("[data-activity-item-id]")) {
      setTimeout(() => {
        void syncVaultCommandDeckVisibility();
      }, 30);
    }
    if (
      t.closest(
        "#mhh-orca-unified-tree, #mhh-orca-right-terminal-dock, .mhh-native-term-toggle, #mhh-orca-vault-deck, #mhh-orca-explorer-session-drawer, #mhh-orca-model-effort-popover, #mhh-orca-turn-diff-hover-card, .mhh-native-composer-hub-pill, .mhh-voice-cluster, #mhh-orca-thread-inspector, #mhh-orca-top-modal-root, #mhh-orca-context-menu"
      )
    ) {
      return;
    }
    const collapseAllNativeBtn = t.closest(
      '[data-projects-collapse-toggle], [aria-label*="\u6298\u53e0\u6240\u6709\u9879\u76ee"], [aria-label*="\u5c55\u5f00\u6240\u6709\u9879\u76ee"], [aria-label*="Collapse all" i], [aria-label*="Expand all" i]'
    );
    if (collapseAllNativeBtn) {
      const allKeys = [];
      for (const p of hubProjectsMeta) {
        allKeys.push(p.id);
        if (p.path) allKeys.push(`grp:${p.path}`);
        if (p.repoFamilyRoot) allKeys.push(`grp:${p.repoFamilyRoot}`);
      }
      for (const ws of hubOrcaWorkspaces) {
        if (ws?.path) allKeys.push(`grp:${ws.path}`);
      }
      const anyOpen = allKeys.some((k) => !collapsedProjectIds.has(k));
      if (anyOpen) {
        for (const k of allKeys) collapsedProjectIds.add(k);
      } else {
        collapsedProjectIds.clear();
      }
      window.requestAnimationFrame(() => renderUnifiedSidebarTree());
      return;
    }
    const nativeBackBtn = t.closest(
      'button.sidebar-toggle-compact[aria-label="\u8fd4\u56de"], button.sidebar-toggle-compact[aria-label="Back"]'
    );
    if (nativeBackBtn && stepHubNavigationHistory(-1)) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    const nativeFwdBtn = t.closest(
      'button.sidebar-toggle-compact[aria-label="\u524d\u8fdb"], button.sidebar-toggle-compact[aria-label="Forward"]'
    );
    if (nativeFwdBtn && stepHubNavigationHistory(1)) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (t.closest("[data-app-rail-item]")) {
      const railBtn = t.closest("[data-app-rail-item]");
      if (railBtn?.hasAttribute("data-mhh-rail-proxy")) {
        return;
      }
      const railItem = railBtn?.getAttribute("data-app-rail-item") || "";
      // 仅在真正切换到占据中央主工作区的全屏左轨页（如任务/自动化/产物/技能/手机端/插件）时挂起对话舞台；
      // 点击「工作区」「活动（仅左侧收件箱）」「显示当前项」「账户」「自定义」时绝不误关当前对话！
      const FULL_CENTER_RAIL_PAGES = new Set([
        "tasks",
        "automations",
        "artifacts",
        "skills",
        "mobile",
        "plugins",
      ]);
      if (FULL_CENTER_RAIL_PAGES.has(railItem) && !threadInspector.hidden) {
        closeThreadInspector({ reason: "surface-yield" });
      }
      window.setTimeout(() => {
        mountSurfacesIntoOrcaDom();
        if (railItem === "workspaces") {
          void restoreSuspendedInspectorIfEligible();
        }
      }, 0);
      return;
    }
    // 仅当用户点击透视模式下的原生工作树行或原生 Bot 列表项时才显式切回原生视图；
    // 点击「切换侧边栏 ⌘B」「隐藏导航栏」「折叠 Bots」「折叠 项目」「工作区选项」等顶栏/侧栏控制按钮绝不误关对话！
    if (!threadInspector.hidden && t.closest("[data-worktree-id], #native-bots-list [role='option'], [data-bot-id]")) {
      closeThreadInspector({ reason: "user-explicit" });
    }
  }
  window.addEventListener("click", onWindowClickCapture, true);

  // [ZH] 0ms 同步 Orca 任意主题切换（含同深色系切换如 Liquid Glass ⇄ One Dark Pro ⇄ Orca Default）与语言变更到全局与右栏面板
  // [EN] 0ms sync of any Orca theme change (including same-polarity theme switches) & locale across all surfaces
  let lastBroadcastLang = isOrcaZh() ? "zh" : "en";
  function broadcastHostTheme() {
    const profile = resolveHostThemeProfile();
    const { colorScheme, skinMode, hostTokens, hostFonts } = profile;
    const lang = isOrcaZh() ? "zh" : "en";
    const frames = new Set([vaultFrame, ...document.querySelectorAll("[data-right-sidebar-panel] iframe")]);
    for (const fr of frames) {
      try {
        fr?.contentWindow?.postMessage(
          { type: "mhh:hostTheme", token: TOKEN, colorScheme, skinMode, hostTokens, hostFonts, lang },
          "*"
        );
        fr?.contentWindow?.postMessage({ type: "mhh:hostLocale", token: TOKEN, lang }, "*");
      } catch {}
    }
    const webviews = document.querySelectorAll(
      "[data-right-sidebar-panel] webview, webview[src*='orca-plugin-frame://']"
    );
    const wvMsgJson = JSON.stringify({ type: "mhh:hostTheme", colorScheme, skinMode, hostTokens, hostFonts, lang });
    for (const wv of webviews) {
      try {
        if (typeof wv?.executeJavaScript === "function") {
          void Promise.resolve(wv.executeJavaScript(`window.postMessage(${wvMsgJson}, "*");`, false)).catch(() => {});
        }
      } catch {}
    }
    if (lang !== lastBroadcastLang) {
      lastBroadcastLang = lang;
      stageDropPill.textContent = L(
        "\u62d6\u5165\u804a\u5929\u7a97\u53e3\u4efb\u610f\u4f4d\u7f6e\u5373\u53ef\u6302\u8f7d\u5e76\u9884\u89c8\u6587\u4ef6\u6216\u6587\u4ef6\u5939",
        "Drop anywhere in chat to attach & preview files or folders"
      );
      renderUnifiedSidebarTree();
      renderExplorerSessionDrawer();
      syncNativeChatComposerModelBridge();
      if (!threadInspector.hidden && activeInspectedConversation) {
        renderConversationThreadInspector(activeInspectedConversation);
      }
      void syncVaultCommandDeckVisibility();
    }
    pushHostUiSyncToPluginPanel();
    refreshAllVoiceClustersUi();
    for (const cv of document.querySelectorAll("canvas.pixel-prism-canvas")) {
      cv.__prismPainted = false;
    }
    ensurePixelPrismLoop();
  }

  let themeSyncRaf = 0;
  function scheduleHostThemeBroadcast() {
    if (themeSyncRaf || disposed) return;
    themeSyncRaf = window.requestAnimationFrame(() => {
      themeSyncRaf = 0;
      broadcastHostTheme();
    });
  }

  const themeObserver = new MutationObserver(scheduleHostThemeBroadcast);
  if (document.documentElement) {
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "lang", "style", "data-terminal-pane-scheme"],
    });
  }
  const headThemeObserver = new MutationObserver(scheduleHostThemeBroadcast);
  if (document.head) {
    headThemeObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
  }
  let orcaSettingsUnsub = null;
  if (typeof window.api?.settings?.onChanged === "function") {
    try {
      orcaSettingsUnsub = window.api.settings.onChanged((nextSettings) => {
        if (nextSettings && typeof nextSettings === "object") {
          cachedOrcaThemeSettings = nextSettings;
        } else if (typeof window.api?.settings?.get === "function") {
          void Promise.resolve(window.api.settings.get())
            .then((s) => {
              if (s && typeof s === "object") cachedOrcaThemeSettings = s;
              scheduleHostThemeBroadcast();
            })
            .catch(() => {});
        }
        scheduleHostThemeBroadcast();
      });
    } catch {}
  }

  let domRaf = 0;
  let pendingVaultSubagentFilter = false;
  const isOwnHubNodeFast = (node) => {
    let cur = node instanceof Element ? node : node?.parentElement;
    let hops = 0;
    while (cur && hops < 12) {
      const id = cur.id || "";
      if (id.startsWith("mhh-orca-")) return true;
      const cls = typeof cur.className === "string" ? cur.className : "";
      if (cls.includes("mhh-") || cur.hasAttribute?.("data-mhh-rail-proxy")) return true;
      cur = cur.parentElement;
      hops++;
    }
    return false;
  };
  const domObserver = new MutationObserver((mutations) => {
    let sawExternal = false;
    let sawVaultArea = false;
    for (let mi = 0; mi < mutations.length; mi++) {
      const tgt = mutations[mi].target;
      if (isOwnHubNodeFast(tgt)) continue;
      sawExternal = true;
      const el = tgt instanceof Element ? tgt : tgt?.parentElement;
      if (el?.closest?.("[data-right-sidebar-panel]")) sawVaultArea = true;
      if (sawVaultArea) break;
    }
    if (!sawExternal) return;
    if (sawVaultArea) pendingVaultSubagentFilter = true;
    if (domRaf) return;
    domRaf = window.requestAnimationFrame(() => {
      domRaf = 0;
      mountSurfacesIntoOrcaDom();
      if (pendingVaultSubagentFilter) {
        pendingVaultSubagentFilter = false;
        filterInternalSubagentRows();
      }
    });
  });
  domObserver.observe(document.body, { childList: true, subtree: true });

  // [ZH] 窗口失焦/最小化时自动冻结 3D 棱镜 RAF 帧循环，恢复可见时无缝唤醒（后台 0% CPU/GPU 占用）
  // [EN] Pause 3D Pixel Prism RAF loop when window is hidden/minimized and resume on visibility restore (0% idle CPU/GPU)
  function onVisibilityChange() {
    if (document.hidden) {
      if (pixelPrismRafId) {
        window.cancelAnimationFrame(pixelPrismRafId);
        pixelPrismRafId = 0;
      }
    } else {
      ensurePixelPrismLoop();
    }
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  let lastAiVaultRefreshTriggeredAt = 0;
  function triggerNativeAiVaultRefreshOnce({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastAiVaultRefreshTriggeredAt < 18000) return false;
    const vaultRoot = document.querySelector('[data-right-sidebar-panel] [class*="@container/ai-vault"]');
    if (!vaultRoot) return false;
    if (!force) {
      const txt = vaultRoot.textContent || "";
      const hasStaleSubagentNoise =
        txt.includes("Unknown location") || /\bAntigravity\s+[0-9a-f]{8}\b/i.test(txt);
      if (!hasStaleSubagentNoise) return false;
    }
    const hdrRow = vaultRoot.firstElementChild;
    const refreshBtn =
      vaultRoot.querySelector(
        'button[aria-label*="Refresh" i], button[title*="Refresh" i], button[aria-label*="\u5237\u65b0"], button[title*="\u5237\u65b0"], button:has(svg.lucide-refresh-cw)'
      ) ||
      (hdrRow ? [...hdrRow.querySelectorAll("button")].pop() : null);
    if (refreshBtn instanceof HTMLElement) {
      lastAiVaultRefreshTriggeredAt = now;
      refreshBtn.click();
      return true;
    }
    return false;
  }

  // [ZH] 订阅守护进程 SSE 事件流（带 110ms 突发事件合并去抖，避免高频消息引发连续重排）
  // [EN] Subscribe to daemon SSE stream with 110ms burst coalescing to prevent redundant layout thrashing
  let es = null;
  let sseRefreshTimer = 0;
  function connectDaemonEventSource() {
    if (cfg.enableSse === false || disposed) return;
    try {
      es?.close();
    } catch {}
    try {
      es = new EventSource(`${ORIGIN}/events?token=${encodeURIComponent(TOKEN)}`);
      es.onmessage = (ev) => {
        try {
          const pkt = JSON.parse(ev.data);
          if (pkt.event === "hub.changed" || pkt.event === "connected") {
            if (!sseRefreshTimer) {
              sseRefreshTimer = window.setTimeout(() => {
                sseRefreshTimer = 0;
                void refreshTopbarMeta().then(() => {
                  window.setTimeout(() => triggerNativeAiVaultRefreshOnce(), 260);
                });
              }, 110);
            }
          } else if (pkt.event === "hub.vaultReconciled") {
            window.setTimeout(() => triggerNativeAiVaultRefreshOnce({ force: true }), 120);
          } else if (pkt.event === "orca.domAction" && pkt.payload) {
            executeHostDomAction(pkt.payload);
          } else if (pkt.event === "orca.inspectorStream" && pkt.payload) {
            const rec = activeInspectorStreamsBySessionKey.get(String(pkt.payload.sessionKey || ""));
            if (rec && (!pkt.payload.requestId || rec.requestId === pkt.payload.requestId)) {
              rec.applyPacket(pkt.payload);
            }
          } else if (pkt.event === "orca.uiCommand" && pkt.payload?.action) {
            executeUiHotkeyAction(pkt.payload.action);
          }
        } catch {}
      };
    } catch {}
  }
  connectDaemonEventSource();

  window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__ = function (nextEndpoint) {
    if (disposed || !nextEndpoint?.gatewayOrigin || !nextEndpoint?.token) return false;
    ORIGIN = String(nextEndpoint.gatewayOrigin).replace(/\/+$/, "");
    TOKEN = String(nextEndpoint.token);
    if (nextEndpoint.buildHash) {
      ACTIVE_INSTANCE_KEY = `${TOKEN}:${nextEndpoint.buildHash}`;
    } else {
      ACTIVE_INSTANCE_KEY = TOKEN;
    }
    window.__MHH_ORCA_PRISM_ACTIVE__ = ACTIVE_INSTANCE_KEY;
    fileMetaCache.clear();
    connectDaemonEventSource();
    if (vaultFrame.dataset.loadedEndpoint) {
      ensureFloatingBriefingFrameLoaded({ forceReload: true });
    }
    for (const img of document.querySelectorAll("img[data-mhh-local-img-path]")) {
      if (img instanceof HTMLImageElement && img.dataset.mhhHasInlineData !== "1") {
        const p = img.dataset.mhhLocalImgPath || "";
        if (p) {
          delete img.dataset.mhhTriedFileUri;
          delete img.dataset.mhhFallbackRendered;
          img.src = buildLocalImageEndpointSrc(p);
        }
      }
    }
    lastMetaRenderSig = "";
    void refreshTopbarMeta(true);
    requestActiveInspectorLiveSync({ immediate: true });
    return true;
  };

  // [ZH] 监听 Orca 插件启用/禁用事件：当用户关闭或卸载本插件时，无需重启 Orca，0ms 一步到位无损恢复 100% 原生界面（与切换主题完全一致）
  // [EN] Subscribe to Orca plugin enable/disable events for 0ms zero-restart restoration to stock Orca UI
  let pluginsChangedUnsub = null;
  async function checkAndTeardownIfPluginDisabled() {
    if (disposed || typeof window.api?.plugins?.list !== "function") return;
    try {
      const list = await window.api.plugins.list();
      if (!Array.isArray(list)) return;
      const hit = list.find(
        (p) => p && (String(p.pluginKey || "").endsWith(".multi-harness-hub") || p.name === "Multi-Harness Hub")
      );
      const st = String(hit?.status || "").toLowerCase();
      // 仅当用户在 Orca 插件面板显式禁用或卸载插件时才恢复原生界面；绝不在 worker 重启/空闲过渡态（"stopped"/"idle"/"inactive"）误触发卸载！
      if (!hit || hit.enabled === false || st === "disabled") {
        window.__MHH_ORCA_PRISM_TEARDOWN__?.();
      }
    } catch {}
  }
  if (typeof window.api?.plugins?.onChanged === "function") {
    try {
      pluginsChangedUnsub = window.api.plugins.onChanged(() => {
        void checkAndTeardownIfPluginDisabled();
      });
    } catch {}
  }

  mountSurfacesIntoOrcaDom();
  filterInternalSubagentRows();
  void refreshTopbarMeta();

  window.__MHH_ORCA_PRISM_API__ = {
    resolveOrcaRendererBridge,
    syncOrcaRightSidebar,
    syncVaultCommandDeckVisibility,
    syncWorkspaceBoardWithWorkflow,
    syncAppRailBottomTools,
    revealActiveItemInUnifiedSidebar,
    restoreStageOnInitialHydration,
    restoreSuspendedInspectorIfEligible,
    setFloatingBriefingOpen,
    syncFloatingBriefingGeometry,
    deliverDeepReadPromptToMainStage,
    setRightDockedTerminalOpen,
    populateLiveExecutionHud,
    openFileInSessionSplitPane,
    openLocalIntelligenceOmniSpotlight,
    closeLocalIntelligenceOmniSpotlight,
    toggleSidebarPeek() {
      return toggleNativeSidebarPassthrough();
    },
    refreshTopbarMeta,
    renderUnifiedSidebarTree,
    filterInternalSubagentRows,
    buildFormattedTurnFragment,
    tokenizeCodeBlockByLines,
    renderTexToMathMlHtml,
    splitTextWithInlineMath,
    renderMermaidSourceToSvgMarkup,
    previewAttachedItemInPlace,
    copyAttachmentItemToClipboard,
  };

  window.__MHH_ORCA_PRISM_TEARDOWN__ = function () {
    disposed = true;
    stopLiveInspectorTailTimer();
    stopVoiceCapture();
    for (const [sKey, rec] of Array.from(activeInspectorStreamsBySessionKey.entries())) {
      if (rec && !rec.finished && rec.requestId) {
        rec.finished = true;
        try {
          void fetch(`${ORIGIN}/rpc`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Mhh-Token": TOKEN },
            body: JSON.stringify({
              name: "hub.sidebarMessage",
              input: { type: "abortInspectorTurn", requestId: rec.requestId, sessionKey: sKey },
            }),
          }).catch(() => {});
        } catch {}
      }
    }
    activeInspectorStreamsBySessionKey.clear();
    workspaceBoardBtnObserver?.disconnect();
    workspaceBoardBtnObserver = null;
    observedNativeBoardBtn = null;
    restoreNativeRevealButtonAttrs();
    activeHeaderRightSbBtn = null;
    activeOpenSplitFileFn = null;
    activeCloseSplitFileFn = null;
    activeIsSplitOpenFn = null;
    activeDemandOrchestratorRefresh = null;
    activeComposerWorktreeSyncFn = null;
    if (scheduledTreeRaf) {
      window.cancelAnimationFrame(scheduledTreeRaf);
      scheduledTreeRaf = 0;
    }
    if (voiceRuntime.waveRaf) {
      window.cancelAnimationFrame(voiceRuntime.waveRaf);
      voiceRuntime.waveRaf = 0;
    }
    if (sseRefreshTimer) {
      clearTimeout(sseRefreshTimer);
      sseRefreshTimer = 0;
    }
    if (stageHaloHideTimer) {
      clearTimeout(stageHaloHideTimer);
      stageHaloHideTimer = 0;
    }
    if (domRaf) {
      window.cancelAnimationFrame(domRaf);
      domRaf = 0;
    }
    if (pixelPrismRafId) {
      window.cancelAnimationFrame(pixelPrismRafId);
      pixelPrismRafId = 0;
    }
    try {
      pluginsChangedUnsub?.();
    } catch {}
    pluginsChangedUnsub = null;
    try {
      reposChangedUnsub?.();
    } catch {}
    reposChangedUnsub = null;
    try {
      orcaSettingsUnsub?.();
    } catch {}
    orcaSettingsUnsub = null;
    try {
      orcaStoreUnsub?.();
    } catch {}
    orcaStoreUnsub = null;
    try {
      es?.close();
    } catch {}
    if (themeSyncRaf) {
      window.cancelAnimationFrame(themeSyncRaf);
      themeSyncRaf = 0;
    }
    themeObserver.disconnect();
    headThemeObserver.disconnect();
    domObserver.disconnect();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("pointermove", onWindowPointerMoveForBriefing);
    window.removeEventListener("pointerdown", onWindowPointerDownForBriefing, true);
    window.removeEventListener("resize", onWindowResizeForBriefingGeometry);
    window.removeEventListener("keydown", onWindowKeydown, true);
    window.removeEventListener("click", onWindowClickCapture, true);
    window.removeEventListener("scroll", onWindowScrollCapture, { capture: true });
    window.removeEventListener("pointerup", onSidebarPointerRelease, true);
    window.removeEventListener("pointercancel", onSidebarPointerRelease, true);
    window.removeEventListener("dragover", onNativeStageDragOver, true);
    window.removeEventListener("drop", onNativeStageDrop, true);
    window.removeEventListener("dragend", onWindowDragEndOrBlur, true);
    window.removeEventListener("blur", onWindowDragEndOrBlur);
    window.removeEventListener("resize", onWindowResizeForModelPopover);
    const rp = document.querySelector("[data-right-sidebar-panel]");
    if (rp) {
      delete rp.dataset.mhhVaultActive;
      delete rp.dataset.mhhHideNativeVault;
    }
    delete document.documentElement.dataset.mhhBriefingOpen;
    delete document.documentElement.dataset.mhhTheme;
    delete document.documentElement.dataset.mhhPrismOptics;
    delete document.documentElement.dataset.mhhSidebarPassthrough;
    for (const prop of [
      "--mhh-rtd-height",
      "--mhh-ctd-height",
      "--mhh-font-sans",
      "--mhh-font-mono",
      "--mhh-font-terminal",
      "--mhh-terminal-font-size",
      "--mhh-terminal-font-weight",
      "--mhh-code-smoothing",
      "--mhh-code-ligatures",
    ]) {
      document.documentElement.style.removeProperty(prop);
    }
    for (const hiddenEl of document.querySelectorAll('[data-mhh-subagent-hidden="1"], [data-mhh-filtered-subagent="1"], #unknown-group')) {
      if (hiddenEl instanceof HTMLElement) {
        hiddenEl.style.display = "";
        delete hiddenEl.dataset.mhhSubagentHidden;
        delete hiddenEl.dataset.mhhFilteredSubagent;
      }
    }
    for (const checkedRow of document.querySelectorAll('[data-mhh-checked-subagent="1"]')) {
      if (checkedRow instanceof HTMLElement) delete checkedRow.dataset.mhhCheckedSubagent;
    }
    for (const badgeEl of document.querySelectorAll("[data-mhh-orig-count]")) {
      if (badgeEl instanceof HTMLElement) {
        badgeEl.textContent = badgeEl.dataset.mhhOrigCount || badgeEl.textContent;
        delete badgeEl.dataset.mhhOrigCount;
      }
    }
    void resolveOrcaRendererBridge().then((b) => {
      const st = b.mainStore?.getState?.();
      if (st) {
        if (typeof st.dropAgentStatus === "function") {
          for (const pk of projectedBoardPaneKeys.keys()) {
            try {
              st.dropAgentStatus(pk);
            } catch {}
          }
          projectedBoardPaneKeys.clear();
        }
        if (String(st.rightSidebarTab || "").includes("multi-harness-hub")) {
          st.setRightSidebarTab?.("vault");
        }
      }
    });
    for (const p of document.querySelectorAll(".mhh-wb-workflow-pill, .mhh-wb-inline-wf, #mhh-orca-wb-workflow-ribbon, #mhh-orca-wb-flow-popover, #mhh-orca-vault-segbar, .mhh-native-composer-hub-pill, .mhh-native-term-toggle, .mhh-native-pop-relay-btn, .mhh-radix-symbiotic-sep, .mhh-radix-symbiotic-item, .mhh-voice-cluster, [data-mhh-rail-proxy], #mhh-orca-native-vault-strip, #mhh-orca-header-omni-btn")) {
      p.remove();
    }
    clearBriefingTimers();
    closeLocalIntelligenceOmniSpotlight();
    omniBackdropEl.remove();
    voiceHudPill.remove();
    unifiedTree.remove();
    explorerSessionDrawer.remove();
    briefingEdgeCue.remove();
    vaultDeck.remove();
    rightTerminalDock.remove();
    for (const rwEl of document.querySelectorAll("[data-mhh-rewritten-unknown]")) {
      const grp = rwEl.closest("[data-state]") || rwEl;
      if (grp?.dataset?.mhhOrigUnknownLabel) {
        rwEl.textContent = grp.dataset.mhhOrigUnknownLabel;
        delete grp.dataset.mhhOrigUnknownLabel;
      }
      delete rwEl.dataset.mhhRewrittenUnknown;
    }
    hideTurnDiffHoverCard();
    turnDiffHoverCardEl.remove();
    modelEffortPopover.remove();
    stageDropHalo.remove();
    threadInspector.remove();
    topModalRoot.remove();
    toastHost.remove();
    contextMenuEl.remove();
    document.getElementById("mhh-orca-katex-css")?.remove();
    styleEl.remove();
    if (Array.isArray(window.__MHH_ORCA_PRISM_TEARDOWNS__)) {
      const idx = window.__MHH_ORCA_PRISM_TEARDOWNS__.indexOf(teardownSelfRef);
      if (idx >= 0) window.__MHH_ORCA_PRISM_TEARDOWNS__.splice(idx, 1);
    }
    if (window.__MHH_ORCA_PRISM_ACTIVE__ === ACTIVE_INSTANCE_KEY) {
      delete window.__MHH_ORCA_PRISM_ACTIVE__;
    }
    delete window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__;
    delete window.__MHH_ORCA_PRISM_API__;
  };
  const teardownSelfRef = window.__MHH_ORCA_PRISM_TEARDOWN__;

  if (!Array.isArray(window.__MHH_ORCA_PRISM_TEARDOWNS__)) {
    window.__MHH_ORCA_PRISM_TEARDOWNS__ = [];
  }
  window.__MHH_ORCA_PRISM_TEARDOWNS__.push(teardownSelfRef);
  instanceBootCommitted = true;
})();
