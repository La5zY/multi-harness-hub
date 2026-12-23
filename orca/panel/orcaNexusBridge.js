/**
 * Orca 面板统一前端桥接层（同时服务 Nexus & Workflow 与 Agent Sessions 双面板）：
 * 1. 通过 acquireVsCodeApi().onHostMessage 直接在同帧内投递宿主消息，彻底绕开 Orca 沙盒 iframe `window.origin === "null"` 限制；
 * 2. 实时监听 `<html class="light|dark">` 与 `orca.on("theme")`，零闪烁切换 Liquid Glass 深浅色与 3D 像素棱镜调色板；
 * 3. 提供毛玻璃内联模态框（Merged Memory 合并记忆检视器、⌘K 全局速切、SHARED_MEMORY 编辑、Orca 中栏终端派发与工作流门禁）。
 */
(function () {
  "use strict";

  const SURFACE = document.body?.dataset?.orcaSurface === "sidebar" ? "sidebar" : "nexus";
  const REQUEST_CHANNEL = SURFACE === "sidebar" ? "hub.sidebarMessage" : "hub.nexusMessage";
  const STORAGE_KEY = SURFACE === "sidebar" ? "mhh:orca:sidebarState" : "mhh:orca:nexusState";
  if (SURFACE === "nexus") {
    try {
      for (const storageKey of [STORAGE_KEY, "mhh:welcomeUiState"]) {
        const prev = JSON.parse(window.localStorage?.getItem(storageKey) || "null");
        if (!prev || prev.mode !== "briefing") {
          window.localStorage?.setItem(
            storageKey,
            JSON.stringify({ ...(prev || {}), mode: "briefing" })
          );
        }
      }
    } catch {}
  }

  const orcaApi = window.orca || null;
  const backdrop = document.getElementById("orcaModalBackdrop");
  const toastHost = document.getElementById("orcaToastHost");
  const hostMessageListeners = new Set();
  let memoryStateFallback = null;
  let lastSeq = 0;
  let pollBusy = false;
  let oemUid = 0;

  // [ZH] 动态界面语言同步：与宿主 Orca 的 `<html lang="zh|en">` 保持一致（使用 \uXXXX 转义确保跨平台脚本便携检测通过）
  // [EN] Dynamic UI locale parity with Orca host `<html lang="zh|en">`
  function isHostChinese() {
    const attr = String(
      document.documentElement?.dataset?.mhhLang || document.documentElement?.lang || ""
    )
      .trim()
      .toLowerCase();
    return attr.startsWith("zh");
  }

  let lastAppliedSurfaceLang = "";
  function applyStaticSurfaceLocale() {
    if (SURFACE !== "nexus") return;
    const zh = isHostChinese();
    const nextLang = zh ? "zh" : "en";
    const nexusLbl = document.querySelector("#modeNexusBtn span:last-child");
    if (nexusLbl) nexusLbl.textContent = zh ? "\u5de5\u4f5c\u6d41" : "Nexus";
    const briefLbl = document.querySelector("#modeBriefingBtn span:last-child");
    if (briefLbl) briefLbl.textContent = zh ? "\u7b80\u62a5" : "Briefing";
    const memBtn = document.getElementById("openFocusedMemoryBtn");
    if (memBtn) memBtn.textContent = zh ? "\u5171\u4eab\u8bb0\u5fc6 \u2197" : "Memory \u2197";
    const refLbl = document.querySelector("#refreshBtn span");
    if (refLbl) refLbl.textContent = zh ? "\u5237\u65b0" : "Refresh";
    const colBtn = document.getElementById("collapseBriefingBtn");
    if (colBtn) {
      const colTip = zh ? "\u6536\u8d77\u7b80\u62a5 (Esc)" : "Collapse Briefing (Esc)";
      colBtn.title = colTip;
      colBtn.setAttribute("aria-label", colTip);
    }
    const pwcNativeBtn = document.getElementById("openPwcNativeBtn");
    if (pwcNativeBtn) {
      const pwcTip = zh
        ? "\u5207\u6362\u81f3 Papers with Code \u539f\u751f\u4fa7\u680f\u5de5\u4f5c\u53f0"
        : "Switch to Native Papers with Code Sidebar";
      pwcNativeBtn.title = pwcTip;
      pwcNativeBtn.setAttribute("aria-label", pwcTip);
    }
    const catMap = {
      all: zh ? "\u7cbe\u9009" : "Top",
      research: zh ? "\u8bba\u6587" : "Papers",
      substack: "Substack",
      industry: zh ? "\u5b9e\u9a8c\u5ba4" : "Labs",
      "trend:agents": zh ? "\u667a\u80fd\u4f53" : "Agents",
      voices: zh ? "\u89c2\u70b9" : "Voices",
    };
    for (const tab of document.querySelectorAll("#sectionNav .nav-tab")) {
      const k = tab.getAttribute("data-cat") || "";
      if (catMap[k]) tab.textContent = catMap[k];
    }
    const feedsBtn = document.getElementById("customFeedsBtn");
    if (feedsBtn) feedsBtn.textContent = zh ? "\u8ba2\u9605\u6e90" : "Feeds";
    const setupBtn = document.getElementById("setupBtn");
    if (setupBtn) setupBtn.textContent = zh ? "\u8bbe\u7f6e" : "Setup";
    if (lastAppliedSurfaceLang !== nextLang) {
      lastAppliedSurfaceLang = nextLang;
      if (typeof window.__MHH_SET_UI_LANG__ === "function") {
        window.__MHH_SET_UI_LANG__(nextLang);
      }
    }
  }

  // 滚动时短暂浮现极细毛玻璃滚动条，静止 700ms 后完全隐匿
  const scrollHideTimers = new WeakMap();
  let rootScrollTimer = 0;
  window.addEventListener(
    "scroll",
    (ev) => {
      const tgt = ev.target;
      if (tgt === document || tgt === document.documentElement || tgt === document.body) {
        document.documentElement.setAttribute("data-mhh-scrolling", "1");
        if (rootScrollTimer) clearTimeout(rootScrollTimer);
        rootScrollTimer = setTimeout(() => {
          document.documentElement.removeAttribute("data-mhh-scrolling");
        }, 700);
      } else if (tgt instanceof Element) {
        tgt.setAttribute("data-mhh-scrolling", "1");
        const prev = scrollHideTimers.get(tgt);
        if (prev) clearTimeout(prev);
        scrollHideTimers.set(
          tgt,
          setTimeout(() => {
            tgt.removeAttribute("data-mhh-scrolling");
          }, 700)
        );
      }
    },
    { capture: true, passive: true }
  );

  // 在 Orca 无外网权限的插件面板帧内，通过 trusted-worker 安全拉取并缓存 Briefing 栅格封面图（彻底消除 img-src CSP 拦截）
  if (SURFACE === "nexus" && typeof orcaApi?.plugin?.request === "function") {
    const resolvedImgCache = new Map();
    const MAX_RESOLVED_IMG_CACHE = 36;
    const inflightImgMap = new Map();
    let activeImgFetches = 0;
    const waitQueue = [];

    const runWithImgSlot = async (fn) => {
      if (activeImgFetches >= 4) {
        await new Promise((resolve) => waitQueue.push(resolve));
      }
      activeImgFetches += 1;
      try {
        return await fn();
      } finally {
        activeImgFetches -= 1;
        const next = waitQueue.shift();
        if (next) next();
      }
    };

    window.__MHH_RESOLVE_EXTERNAL_IMAGE__ = function (httpsUrl) {
      const key = String(httpsUrl || "").trim();
      if (!key.startsWith("https://")) return Promise.resolve("");
      if (resolvedImgCache.has(key)) return Promise.resolve(resolvedImgCache.get(key));
      if (inflightImgMap.has(key)) return inflightImgMap.get(key);

      const task = runWithImgSlot(async () => {
        try {
          const parts = [];
          let offset = 0;
          for (let hop = 0; hop < 12; hop++) {
            const res = await orcaApi.plugin.request(
              "hub.fetchBriefingImage",
              { url: key, offset },
              { timeoutMs: 10000 }
            );
            if (!res?.ok) return "";
            if (typeof res.dataUrl === "string" && res.done) {
              parts.push(res.dataUrl);
              break;
            }
            if (typeof res.chunk !== "string" || !res.chunk.length) break;
            parts.push(res.chunk);
            offset = Number(res.nextOffset) || offset + res.chunk.length;
            if (res.done) break;
          }
          const dataUrl = parts.join("");
          if (resolvedImgCache.size >= MAX_RESOLVED_IMG_CACHE) {
            const oldest = resolvedImgCache.keys().next().value;
            if (oldest) resolvedImgCache.delete(oldest);
          }
          resolvedImgCache.set(key, dataUrl);
          return dataUrl;
        } catch {
          return "";
        } finally {
          inflightImgMap.delete(key);
        }
      });
      inflightImgMap.set(key, task);
      return task;
    };
  }

  // 原厂矢量品牌图标（4 色渐变 Antigravity、OpenAI Codex 绿结、Anthropic Claude 星芒）
  function buildOemBrandSvg(harness) {
    if (harness === "codex") {
      return `<svg class="orca-oem-svg" viewBox="0 0 24 24" fill="#10A37F" aria-hidden="true"><path fill="#10A37F" d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z"/></svg>`;
    }
    if (harness === "claude") {
      return `<svg class="orca-oem-svg" viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`;
    }
    const uid = ++oemUid;
    const d =
      "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
    return (
      `<svg class="orca-oem-svg" viewBox="0 0 113 113" fill="none" aria-hidden="true">` +
      `<defs>` +
      `<linearGradient id="oAgyB_${uid}" x1="56" y1="18" x2="56" y2="96" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F6A828"/><stop offset="36%" stop-color="#4AA3F8"/><stop offset="100%" stop-color="#2B88FF"/>` +
      `</linearGradient>` +
      `<radialGradient id="oAgyR_${uid}" cx="70" cy="24" r="38" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#F3533E" stop-opacity="0.96"/><stop offset="55%" stop-color="#C875A8" stop-opacity="0.48"/><stop offset="100%" stop-color="#3C9CF9" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<radialGradient id="oAgyG_${uid}" cx="36" cy="36" r="34" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#46BA77" stop-opacity="0.92"/><stop offset="60%" stop-color="#45AEBE" stop-opacity="0.45"/><stop offset="100%" stop-color="#3A9CFB" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>` +
      `<path d="${d}" fill="url(#oAgyB_${uid})"/><path d="${d}" fill="url(#oAgyR_${uid})"/><path d="${d}" fill="url(#oAgyG_${uid})"/>` +
      `</svg>`
    );
  }

  // [ZH] 零开销解析任意 CSS 颜色亮度（支持 #hex / rgb / hsl / oklch，0ms 同步判定深浅色）
  // [EN] Zero-overhead CSS color luminance resolver for instant Light/Dark theme detection
  function resolveCssColorLuminance(rawColor) {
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
      const r = Number(rgbM[1]);
      const g = Number(rgbM[2]);
      const b = Number(rgbM[3]);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
    try {
      const cv = document.createElement("canvas");
      cv.width = 1;
      cv.height = 1;
      const ctx = cv.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#15181e";
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        if (d[3] <= 5) return null;
        return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255;
      }
    } catch {}
    return null;
  }

  const PRISM_OPTIC_BG_HEXES = new Set([
    "#14171d",
    "#14171e",
    "#0c0e13",
    "#f5f8fe",
    "#f4f7fd",
    "#f3f6fd",
  ]);

  let latchedHostScheme = "";
  try {
    const qTheme = new URLSearchParams(window.location.search || "").get("theme");
    if (qTheme === "light" || qTheme === "dark") latchedHostScheme = qTheme;
  } catch {}

  // [ZH] 0ms 准确解析 Orca 当前主题与原生语义令牌（仅在 Liquid Glass 主题下开启雾光网格，其余任意主题 0ms 原生承接宿主色板）
  // [EN] 0ms resolution of Orca's active theme & semantic tokens (Liquid Glass optics only on Liquid Glass themes; 0ms native adaptation on all others)
  function applyThemeScheme(explicitScheme) {
    if (explicitScheme === "light" || explicitScheme === "dark") {
      latchedHostScheme = explicitScheme;
    }
    let isLight = null;
    if (explicitScheme === "light") isLight = true;
    else if (explicitScheme === "dark") isLight = false;

    try {
      const rootEl = document.documentElement;
      const rootStyle = getComputedStyle(rootEl);
      const bodyStyle = document.body ? getComputedStyle(document.body) : null;
      const rawBg = String(rootStyle.getPropertyValue("--background") || "").trim();
      for (const [cssProp, hostVar] of [
        ["--background", "--mhh-host-bg"],
        ["--sidebar", "--mhh-host-sidebar"],
        ["--card", "--mhh-host-card"],
        ["--popover", "--mhh-host-popover"],
        ["--foreground", "--mhh-host-fg"],
        ["--muted-foreground", "--mhh-host-muted"],
        ["--primary", "--mhh-host-primary"],
        ["--border", "--mhh-host-border"],
      ]) {
        const val = String(rootStyle.getPropertyValue(cssProp) || "").trim();
        if (val) rootEl.style.setProperty(hostVar, val);
      }
      if (rawBg && document.body) {
        const normBg = rawBg.toLowerCase();
        const nextSkin = PRISM_OPTIC_BG_HEXES.has(normBg) ? "liquid-glass" : "adaptive";
        if (document.body.dataset.hubSkin !== nextSkin) {
          document.body.dataset.hubSkin = nextSkin;
        }
      }
      if (isLight === null) {
        const candidates = [
          rawBg,
          rootStyle.getPropertyValue("--sidebar"),
          rootStyle.getPropertyValue("--orca-background"),
          rootStyle.getPropertyValue("--orca-sidebar"),
          bodyStyle?.getPropertyValue("--background"),
          bodyStyle?.getPropertyValue("--orca-background"),
        ];
        for (const cand of candidates) {
          const lum = resolveCssColorLuminance(cand);
          if (lum !== null) {
            isLight = lum > 0.52;
            break;
          }
        }
      }
    } catch {}

    if (isLight === null) {
      const rootCl = document.documentElement?.classList;
      const dataTheme = String(
        document.documentElement?.dataset?.mhhTheme || document.documentElement?.dataset?.theme || ""
      ).toLowerCase();
      if (dataTheme === "light" || rootCl?.contains("light")) isLight = true;
      else if (dataTheme === "dark" || rootCl?.contains("dark")) isLight = false;
      else if (latchedHostScheme === "light") isLight = true;
      else if (latchedHostScheme === "dark") isLight = false;
    }

    if (isLight === null) {
      isLight = Boolean(window.matchMedia?.("(prefers-color-scheme: light)")?.matches);
    }

    const prevLight = document.body.classList.contains("vscode-light");
    const nextScheme = isLight ? "light" : "dark";
    if (document.documentElement.dataset.mhhTheme !== nextScheme) {
      document.documentElement.dataset.mhhTheme = nextScheme;
    }
    document.body.classList.toggle("vscode-light", isLight);
    document.body.classList.toggle("vscode-dark", !isLight);
    if (prevLight !== isLight) {
      try {
        window.dispatchEvent(new Event("resize"));
      } catch {}
    }
  }

  const toastTimersByEl = new WeakMap();
  function showToast(text) {
    const clean = String(text || "").trim();
    if (!clean || !toastHost) return;
    for (const existing of toastHost.querySelectorAll(".orca-toast")) {
      if (existing.dataset.toastMsg === clean) {
        const prev = toastTimersByEl.get(existing);
        if (prev) clearTimeout(prev);
        toastTimersByEl.set(
          existing,
          setTimeout(() => existing.remove(), 3400)
        );
        return;
      }
    }
    while (toastHost.children.length >= 3) {
      toastHost.firstElementChild?.remove();
    }
    const item = document.createElement("div");
    item.className = "orca-toast";
    item.dataset.toastMsg = clean;
    item.textContent = clean;
    toastHost.appendChild(item);
    toastTimersByEl.set(
      item,
      setTimeout(() => {
        item.remove();
      }, 3600)
    );
  }

  function closeModal() {
    if (!backdrop) return;
    backdrop.hidden = true;
    backdrop.replaceChildren();
  }

  function copyTextToClipboard(text) {
    const value = String(text || "");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(
        () => showToast("Copied to clipboard."),
        () => fallbackCopy(value)
      );
      return;
    }
    fallbackCopy(value);
  }

  function fallbackCopy(value) {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("Copied to clipboard.");
    } catch {
      showToast("Copy failed — select text manually.");
    }
  }

  // 直接在同帧回调监听器中投递宿主消息（完全免疫 sandboxed iframe `window.origin === "null"`）
  function dispatchHostMessageToWebview(msg) {
    if (!msg || typeof msg !== "object") return;
    if (hostMessageListeners.size > 0) {
      for (const fn of hostMessageListeners) {
        try {
          fn(msg);
        } catch (err) {
          console.error("[multi-harness-hub] host message handler error:", err);
        }
      }
      return;
    }
    if (window.origin && window.origin !== "null") {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.origin,
          source: window,
          data: msg,
        })
      );
    }
  }
  window.__MHH_DISPATCH_HOST_MESSAGE__ = dispatchHostMessageToWebview;

  async function sendToWorker(payload, overrideChannel = "") {
    if (!orcaApi?.plugin?.request) return null;
    const channel = overrideChannel || REQUEST_CHANNEL;
    try {
      const res = await orcaApi.plugin.request(channel, payload, { timeoutMs: 25000 });
      if (res && typeof res === "object") {
        if (Number.isInteger(res.seq)) lastSeq = res.seq;
        if (Array.isArray(res.messages) && (!overrideChannel || overrideChannel === REQUEST_CHANNEL)) {
          for (const m of res.messages) dispatchHostMessageToWebview(m);
        }
        if (res.toast) showToast(res.toast);
        if (res.modal) openModal(res.modal);
      }
      return res;
    } catch (err) {
      const pType = String(payload?.type || "");
      if (pType !== "ready" && pType !== "syncHostUiContext") {
        showToast(err?.message || "Orca worker request failed.");
      }
      return null;
    }
  }

  // 渲染毛玻璃模态框（当运行在窄宽度的 Orca 原生左栏内嵌帧时，自动委托顶层主窗口渲染宽幅居中毛玻璃浮层）
  function openModal(spec) {
    if (!spec) return;
    if (window.__MHH_TOP_MODAL_TOKEN__ && window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          type: "mhh:openTopModal",
          token: window.__MHH_TOP_MODAL_TOKEN__,
          surface: SURFACE,
          channel: REQUEST_CHANNEL,
          spec,
        },
        "*"
      );
      return;
    }
    if (!backdrop) return;
    backdrop.replaceChildren();
    backdrop.hidden = false;

    const sheet = document.createElement("div");
    sheet.className = "orca-modal-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.addEventListener("click", (e) => e.stopPropagation());

    const hdr = document.createElement("div");
    hdr.className = "orca-modal-hdr";
    const hdrText = document.createElement("div");
    const titleEl = document.createElement("h3");
    titleEl.className = "orca-modal-title";
    titleEl.textContent = spec.title || "Multi-Harness Hub";
    hdrText.appendChild(titleEl);
    if (spec.subtitle) {
      const subEl = document.createElement("div");
      subEl.className = "orca-modal-sub";
      subEl.textContent = spec.subtitle;
      hdrText.appendChild(subEl);
    }
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "orca-modal-close";
    closeBtn.textContent = "Esc";
    closeBtn.addEventListener("click", closeModal);
    hdr.append(hdrText, closeBtn);
    sheet.appendChild(hdr);

    const body = document.createElement("div");
    body.className = "orca-modal-body";
    const actions = document.createElement("div");
    actions.className = "orca-modal-actions";

    const addAction = (label, cls, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `orca-mbtn ${cls || ""}`.trim();
      btn.textContent = label;
      btn.addEventListener("click", onClick);
      actions.appendChild(btn);
      return btn;
    };

    if (spec.kind === "mergedMemory") {
      // 参与合并组的会话成员胶囊行（带原厂 SVG 图标）
      if (Array.isArray(spec.members) && spec.members.length > 0) {
        const memBar = document.createElement("div");
        memBar.className = "orca-mm-members";
        for (const m of spec.members) {
          const chip = document.createElement("span");
          chip.className = "orca-mm-member";
          const ic = document.createElement("span");
          ic.className = "orca-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(m.harness);
          const lbl = document.createElement("span");
          lbl.textContent = m.title;
          chip.append(ic, lbl);
          memBar.appendChild(chip);
        }
        body.appendChild(memBar);
      }

      const list = document.createElement("div");
      list.className = "orca-mm-list";
      const items = Array.isArray(spec.items) ? spec.items : [];
      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "orca-mm-empty";
        empty.textContent = "No pinned or extracted notes yet. Add a decision or requirement below.";
        list.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = `orca-mm-card${item.pinned ? " is-pinned" : ""}`;
          const meta = document.createElement("div");
          meta.className = "orca-mm-meta";
          const badge = document.createElement("span");
          badge.className = `orca-mm-kind kind-${item.kind || "note"}`;
          badge.textContent = String(item.kind || "note").toUpperCase();
          meta.appendChild(badge);
          if (item.pinned) {
            const pinTag = document.createElement("span");
            pinTag.className = "orca-mm-pin";
            pinTag.textContent = "PINNED";
            meta.appendChild(pinTag);
          }
          const txt = document.createElement("div");
          txt.className = "orca-mm-text";
          txt.textContent = item.text;
          card.append(meta, txt);
          list.appendChild(card);
        }
      }
      body.appendChild(list);

      // [ZH] 零心智负担自然语言记忆输入栏：去除手工下拉框与 Pin 按钮，一句自然语言即可自动归类并同步记忆
      // [EN] Zero-friction natural-language memory bar: replaces manual category dropdown with conversational 1-line input
      const nlWrap = document.createElement("form");
      nlWrap.className = "orca-mm-nl-form";
      const noteIn = document.createElement("input");
      noteIn.type = "text";
      noteIn.className = "orca-modal-input orca-mm-nl-input";
      noteIn.placeholder = isHostChinese()
        ? "\u7528\u81ea\u7136\u8bed\u8a00\u8865\u5145\u6216\u66f4\u65b0\u8bb0\u5fc6\uff08\u4f8b\uff1a\u7edf\u4e00\u4f7f\u7528 Astra 6.3 \u590d\u5ba1\uff0c\u56de\u8f66\u5373\u540c\u6b65\uff09\u2026"
        : "Tell AI in plain language what to remember or update (Enter to sync)\u2026";
      const saveBtn = document.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "orca-mbtn";
      saveBtn.textContent = isHostChinese() ? "\u540c\u6b65 ↵" : "Sync ↵";
      nlWrap.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const val = noteIn.value.trim();
        if (!val) {
          noteIn.focus();
          return;
        }
        closeModal();
        void sendToWorker(
          {
            type: "addGroupMemoryNote",
            targetKey: spec.targetKey,
            kind: "auto",
            text: val,
            pinned: true,
          },
          "hub.sidebarMessage"
        );
      });
      nlWrap.append(noteIn, saveBtn);
      body.appendChild(nlWrap);

      addAction(isHostChinese() ? "\u5173\u95ed" : "Close", "ghost", closeModal);
      addAction(isHostChinese() ? "\u590d\u5236\u8bb0\u5fc6\u4e0a\u4e0b\u6587" : "Copy Context", "primary", () =>
        copyTextToClipboard(spec.contextCopy || "")
      );
    } else if (spec.kind === "omniSearch") {
      const searchIn = document.createElement("input");
      searchIn.type = "search";
      searchIn.className = "orca-modal-input";
      searchIn.style.width = "100%";
      searchIn.placeholder = "Type to filter projects & conversations…";
      const list = document.createElement("div");
      list.className = "orca-pane-list";

      const entries = Array.isArray(spec.entries) ? spec.entries : [];
      const renderEntries = () => {
        const q = searchIn.value.trim().toLowerCase();
        list.replaceChildren();
        const filtered = entries.filter(
          (e) => !q || String(e.title || "").toLowerCase().includes(q) || String(e.meta || "").toLowerCase().includes(q)
        );
        for (const entry of filtered.slice(0, 28)) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "orca-pane-btn";
          const left = document.createElement("span");
          left.className = "orca-pane-left";
          const ic = document.createElement("span");
          ic.className = "orca-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(entry.harness);
          const lbl = document.createElement("span");
          lbl.textContent = entry.entryKind === "project" ? `▸ ${entry.title}` : entry.title;
          left.append(ic, lbl);
          const right = document.createElement("span");
          right.className = "orca-pane-state";
          right.textContent = entry.entryKind === "project" ? "Project" : entry.meta;
          btn.append(left, right);
          btn.addEventListener("click", () => {
            closeModal();
            if (entry.entryKind === "project") {
              void sendToWorker({
                type: SURFACE === "sidebar" ? "selectProjectRow" : "focusDashboardProject",
                projectId: entry.projectId,
                projectPath: entry.projectPath,
              });
            } else {
              void sendToWorker({
                type: "openSession",
                harness: entry.harness,
                sessionId: entry.sessionId,
                projectPath: entry.projectPath,
              });
            }
          });
          list.appendChild(btn);
        }
      };
      searchIn.addEventListener("input", renderEntries);
      renderEntries();
      body.append(searchIn, list);
      addAction("Close", "ghost", closeModal);
      setTimeout(() => searchIn.focus(), 20);
    } else if (spec.kind === "pickTargetProject") {
      const list = document.createElement("div");
      list.className = "orca-pane-list";
      for (const proj of spec.projects || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "orca-pane-btn";
        const left = document.createElement("span");
        left.textContent = proj.name;
        const right = document.createElement("span");
        right.className = "orca-pane-state";
        right.textContent = proj.path;
        btn.append(left, right);
        btn.addEventListener("click", () => {
          closeModal();
          void sendToWorker(
            {
              type: "moveSessionToProject",
              harness: spec.harness,
              sessionId: spec.sessionId,
              targetProjectPath: proj.path,
              targetProjectName: proj.name,
            },
            "hub.sidebarMessage"
          );
        });
        list.appendChild(btn);
      }
      body.appendChild(list);
      addAction("Cancel", "ghost", closeModal);
    } else if (spec.kind === "pickMergeSource") {
      const list = document.createElement("div");
      list.className = "orca-pane-list";
      for (const cand of spec.candidates || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "orca-pane-btn";
        const left = document.createElement("span");
        left.textContent = cand.label;
        const right = document.createElement("span");
        right.className = "orca-pane-state";
        right.textContent = cand.projectName;
        btn.append(left, right);
        btn.addEventListener("click", () => {
          closeModal();
          void sendToWorker(
            {
              type: "mergeSessionHistories",
              sourceKey: cand.key,
              targetKey: spec.targetKey,
            },
            "hub.sidebarMessage"
          );
        });
        list.appendChild(btn);
      }
      body.appendChild(list);
      addAction("Cancel", "ghost", closeModal);
    } else if (spec.kind === "promptInput") {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "orca-modal-input";
      input.style.width = "100%";
      input.placeholder = spec.placeholder || "";
      input.value = spec.initialValue || "";
      body.appendChild(input);
      const submit = () => {
        const val = input.value.trim();
        if (!val) {
          input.focus();
          return;
        }
        closeModal();
        void sendToWorker({ ...spec.payload, name: val });
      };
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) {
          ev.preventDefault();
          submit();
        }
      });
      addAction("Cancel", "ghost", closeModal);
      addAction(spec.confirmLabel || "Create", "primary", submit);
      setTimeout(() => input.focus(), 20);
    } else if (spec.kind === "editMemory") {
      const ta = document.createElement("textarea");
      ta.className = "orca-modal-textarea";
      ta.value = spec.body || "";
      body.appendChild(ta);
      addAction("Copy Path", "ghost", () => copyTextToClipboard(spec.filePath || ""));
      addAction("Cancel", "ghost", closeModal);
      addAction("Save SHARED_MEMORY.md", "primary", () => {
        closeModal();
        void sendToWorker({
          type: "saveProjectMemory",
          projectPath: spec.projectPath,
          projectName: spec.projectName,
          content: ta.value,
        });
      });
    } else if (spec.kind === "pickOrcaPane" || spec.kind === "sendPromptToPane") {
      const panes = Array.isArray(spec.panes) ? spec.panes : [];
      const promptArea = document.createElement("textarea");
      promptArea.className = "orca-modal-textarea";
      promptArea.value = spec.prompt || "";

      if (panes.length > 0) {
        const paneList = document.createElement("div");
        paneList.className = "orca-pane-list";
        for (const p of panes) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "orca-pane-btn";
          const left = document.createElement("span");
          left.className = "orca-pane-left";
          const ic = document.createElement("span");
          ic.className = "orca-oem-wrap";
          ic.innerHTML = buildOemBrandSvg(p.harness);
          const txt = document.createElement("span");
          txt.textContent = `${p.harnessName || p.harness} · ${p.title}`;
          left.append(ic, txt);
          const right = document.createElement("span");
          right.className = "orca-pane-state";
          right.textContent = p.state || "ready";
          btn.append(left, right);
          btn.addEventListener("click", () => {
            closeModal();
            if (spec.kind === "pickOrcaPane") {
              void sendToWorker({
                type: "dispatchDagTask",
                projectPath: spec.projectPath,
                projectName: spec.projectName,
                taskId: spec.taskId,
                expectedTaskVersion: spec.expectedTaskVersion,
                terminalId: p.terminalId,
                confirmedPaneChoice: true,
              });
            } else {
              void sendToWorker({
                type: "deliverModalPromptToPane",
                targetHarness: p.harness,
                terminalId: p.terminalId,
                prompt: promptArea.value,
              });
            }
          });
          paneList.appendChild(btn);
        }
        body.appendChild(paneList);
      }

      body.appendChild(promptArea);

      if (spec.canResumeCli && spec.sessionId) {
        addAction("Resume CLI in Orca Pane", "primary", () => {
          closeModal();
          void sendToWorker(
            {
              type: "resumeCliInOrcaPane",
              targetHarness: spec.targetHarness,
              sessionId: spec.sessionId,
              projectPath: spec.projectPath || "",
            },
            "hub.sidebarMessage"
          );
        });
      } else if (spec.targetHarness) {
        addAction("Launch New Orca Pane", "", () => {
          closeModal();
          void sendToWorker({
            type: "deliverModalPromptToPane",
            spawnNewPane: true,
            targetHarness: spec.targetHarness,
            projectPath: spec.projectPath || "",
            prompt: promptArea.value,
          });
        });
      }
      addAction("Copy Prompt", spec.canResumeCli ? "" : "primary", () => copyTextToClipboard(promptArea.value));
      addAction("Close", "ghost", closeModal);
    } else if (spec.kind === "startWorkflow") {
      const pre = document.createElement("pre");
      pre.className = "orca-modal-pre";
      pre.textContent = spec.body || "";
      body.appendChild(pre);

      const loopRow = document.createElement("div");
      loopRow.className = "orca-modal-row";
      const loopChk = document.createElement("input");
      loopChk.type = "checkbox";
      loopChk.id = "orcaWfLoopChk";
      loopChk.checked = spec.loopEnabled !== false;
      const loopLbl = document.createElement("label");
      loopLbl.htmlFor = "orcaWfLoopChk";
      loopLbl.textContent = "Auto Review-Fix Closed Loop";
      const roundSel = document.createElement("select");
      roundSel.className = "orca-modal-select";
      for (const n of [1, 2, 3, 5, 8]) {
        const opt = document.createElement("option");
        opt.value = String(n);
        opt.textContent = `Max ${n} round${n > 1 ? "s" : ""}`;
        if (n === (spec.defaultMaxRounds || 3)) opt.selected = true;
        roundSel.appendChild(opt);
      }
      loopRow.append(loopChk, loopLbl, roundSel);
      body.appendChild(loopRow);

      const launchMode = (checkpoints, fallback) => {
        closeModal();
        void sendToWorker({
          type: "workflowAction",
          action: "start",
          confirmed: true,
          projectPath: spec.projectPath,
          projectName: spec.projectName,
          version: spec.version,
          ...(spec.identity ? { identity: spec.identity } : {}),
          checkpoints,
          fallback,
          maxReviewRounds: loopChk.checked ? Number(roundSel.value) || 3 : 0,
        });
      };
      addAction("Cancel", "ghost", closeModal);
      addAction("Review every step", "", () => launchMode(true, false));
      addAction("Run with quota handoff", "", () => launchMode(false, true));
      addAction("Run the plan", "primary", () => launchMode(false, false));
    } else if (spec.kind === "reviseWorkflow") {
      if (spec.body) {
        const pre = document.createElement("pre");
        pre.className = "orca-modal-pre";
        pre.textContent = spec.body;
        body.appendChild(pre);
      }
      const input = document.createElement("input");
      input.type = "text";
      input.className = "orca-modal-input";
      input.placeholder = "Describe the changes needed before re-running this step…";
      body.appendChild(input);
      addAction("Cancel", "ghost", closeModal);
      addAction("Request changes", "primary", () => {
        const fb = input.value.trim();
        if (!fb) {
          input.focus();
          return;
        }
        closeModal();
        void sendToWorker({
          type: "workflowAction",
          action: "revise",
          confirmed: true,
          projectPath: spec.projectPath,
          projectName: spec.projectName,
          version: spec.version,
          ...(spec.identity ? { identity: spec.identity } : {}),
          feedback: fb,
        });
      });
    } else if (spec.kind === "transferWorkflow") {
      for (const eng of spec.engines || []) {
        addAction(`Switch to ${eng}`, "primary", () => {
          closeModal();
          void sendToWorker({
            type: "workflowAction",
            action: "transfer",
            confirmed: true,
            projectPath: spec.projectPath,
            projectName: spec.projectName,
            version: spec.version,
            ...(spec.identity ? { identity: spec.identity } : {}),
            engine: eng,
          });
        });
      }
      addAction("Cancel", "ghost", closeModal);
    } else if (spec.kind === "resolveUncertainTask") {
      addAction("Cancel", "ghost", closeModal);
      addAction("Allow retry (not sent)", "", () => {
        closeModal();
        void sendToWorker({
          type: "resolveTaskDispatch",
          projectPath: spec.projectPath,
          projectName: spec.projectName,
          taskId: spec.taskId,
          expectedTaskVersion: spec.expectedTaskVersion,
          outcome: "not_sent",
        });
      });
      addAction("Mark sent", "primary", () => {
        closeModal();
        void sendToWorker({
          type: "resolveTaskDispatch",
          projectPath: spec.projectPath,
          projectName: spec.projectName,
          taskId: spec.taskId,
          expectedTaskVersion: spec.expectedTaskVersion,
          outcome: "sent",
        });
      });
    } else if (spec.kind === "confirmTaskStatus" || spec.kind === "confirmWorkflowAction") {
      if (spec.body) {
        const pre = document.createElement("pre");
        pre.className = "orca-modal-pre";
        pre.textContent = spec.body;
        body.appendChild(pre);
      }
      addAction("Cancel", "ghost", closeModal);
      addAction(spec.confirmLabel || "Confirm", "primary", () => {
        closeModal();
        void sendToWorker(spec.payload);
      });
    } else if (spec.kind === "hubSettings") {
      const summary = spec.syncSummary || {};
      const pre = document.createElement("pre");
      pre.className = "orca-modal-pre";
      pre.textContent = [
        `Live Orca Agent Panes: ${spec.orcaPanesCount || 0}`,
        `Synced Orca Workspaces: ${summary.orcaWorkspacesSynced ?? "ready"}`,
        `Standalone MCP Script: ${summary.scriptPath || "ready"}`,
        `Orca bot-tools.json: ${summary.orcaBotToolsPath || "auto-detected"}`,
        `Synced MCP Harnesses: ${(summary.registered || []).join(", ") || "up to date"}`,
        `Global Rules Synced: ${(summary.syncedHarnesses || []).join(", ") || "up to date"}`,
      ].join("\n");
      body.appendChild(pre);

      const feedTa = document.createElement("textarea");
      feedTa.className = "orca-modal-textarea";
      feedTa.style.minHeight = "90px";
      feedTa.placeholder = "Custom RSS/Atom feed URLs (one https:// URL per line)…";
      feedTa.value = (spec.customFeeds || []).join("\n");
      body.appendChild(feedTa);

      addAction("Close", "ghost", closeModal);
      addAction("Sync Projects, MCP & Feeds", "primary", () => {
        const feeds = feedTa.value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        closeModal();
        void sendToWorker({ type: "saveOrcaHubSettings", customFeeds: feeds }, "hub.nexusMessage");
      });
    } else if (spec.kind === "pickProject") {
      const list = document.createElement("div");
      list.className = "orca-pane-list";
      const realProjects = (spec.projects || []).filter((p) => !p.isVirtual);
      for (const proj of realProjects) {
        const isChild = Boolean(proj.parentProjectPath);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `orca-pane-btn${isChild ? " is-nested-child" : ""}`;
        const left = document.createElement("span");
        left.className = "orca-pane-left";
        const ic = document.createElement("span");
        ic.className = "orca-oem-wrap";
        ic.innerHTML = buildOemBrandSvg((proj.harnesses || [])[0] || "antigravity");
        const nameEl = document.createElement("span");
        nameEl.textContent = isChild ? `↳ ${proj.name}` : proj.name;
        left.append(ic, nameEl);
        const right = document.createElement("span");
        right.className = "orca-pane-state";
        right.textContent = proj.gitBranch
          ? `⎇ ${proj.gitBranch}`
          : `${(proj.sessions || []).length} chat${(proj.sessions || []).length === 1 ? "" : "s"}`;
        btn.append(left, right);
        btn.addEventListener("click", () => {
          closeModal();
          void sendToWorker({
            type: "focusDashboardProject",
            projectId: proj.id,
            projectPath: proj.path || "",
          });
        });
        list.appendChild(btn);
      }
      body.appendChild(list);
      addAction("Close", "ghost", closeModal);
    } else {
      const pre = document.createElement("pre");
      pre.className = "orca-modal-pre";
      pre.textContent = spec.body || "";
      body.appendChild(pre);
      if (spec.filePath) {
        addAction("Open in Orca Editor", "primary", () => {
          closeModal();
          void sendToWorker(
            {
              type: "openFileInOrcaDirect",
              filePath: spec.filePath,
              repoRoot: spec.repoRoot || "",
            },
            "hub.nexusMessage"
          );
        });
      }
      addAction("Copy", "", () => copyTextToClipboard(spec.body || ""));
      addAction("Close", spec.filePath ? "ghost" : "primary", closeModal);
    }

    sheet.append(body, actions);
    backdrop.appendChild(sheet);
  }

  backdrop?.addEventListener("click", closeModal);
  function resolveParentBridgeToken() {
    return (
      window.__MHH_PARENT_TOKEN__ ||
      window.__MHH_TOP_MODAL_TOKEN__ ||
      (() => {
        try {
          return new URLSearchParams(window.location.search || "").get("token") || "";
        } catch {
          return "";
        }
      })()
    );
  }

  if (SURFACE === "nexus") {
    const collapseBtn = document.getElementById("collapseBriefingBtn");
    if (collapseBtn) {
      collapseBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const tok = resolveParentBridgeToken();
        if (tok && window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "mhh:collapseFloatingBriefing", token: tok }, "*");
        }
      });
    }

    if (window.parent && window.parent !== window) {
      let lastActivityPostAt = 0;
      const notifyParentPointerActive = () => {
        const now = Date.now();
        if (now - lastActivityPostAt < 55) return;
        lastActivityPostAt = now;
        const tok = resolveParentBridgeToken();
        if (tok) {
          window.parent.postMessage({ type: "mhh:briefingPointerActive", token: tok }, "*");
        }
      };
      window.addEventListener("pointerenter", notifyParentPointerActive, { passive: true });
      window.addEventListener("pointermove", notifyParentPointerActive, { passive: true });
      window.addEventListener("pointerdown", notifyParentPointerActive, { capture: true, passive: true });
      window.addEventListener("wheel", notifyParentPointerActive, { capture: true, passive: true });

      const isTextControl = (el) =>
        el instanceof Element &&
        Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
      window.addEventListener(
        "focusin",
        (ev) => {
          const tok = resolveParentBridgeToken();
          if (tok && isTextControl(ev.target)) {
            window.parent.postMessage({ type: "mhh:briefingInputFocus", token: tok, focused: true }, "*");
          }
        },
        true
      );
      window.addEventListener(
        "focusout",
        () => {
          window.setTimeout(() => {
            const tok = resolveParentBridgeToken();
            if (tok && !isTextControl(document.activeElement)) {
              window.parent.postMessage({ type: "mhh:briefingInputFocus", token: tok, focused: false }, "*");
            }
          }, 30);
        },
        true
      );
    }
  }

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (backdrop && !backdrop.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeModal();
        return;
      }
      const tok = resolveParentBridgeToken();
      if (SURFACE === "nexus" && tok && window.parent && window.parent !== window) {
        ev.preventDefault();
        ev.stopPropagation();
        window.parent.postMessage({ type: "mhh:collapseFloatingBriefing", token: tok }, "*");
        return;
      }
    }
    if (window.__MHH_PARENT_TOKEN__ && window.parent && window.parent !== window && ev.altKey && (ev.metaKey || ev.ctrlKey)) {
      const code = String(ev.code || "").toLowerCase();
      if (code === "keyh") {
        ev.preventDefault();
        window.parent.postMessage({ type: "mhh:toggleCenterDeck", token: window.__MHH_PARENT_TOKEN__ }, "*");
      } else if (code === "keyp") {
        ev.preventDefault();
        void sendToWorker({ type: "openOmniSearch" });
      } else if (code === "keyb") {
        ev.preventDefault();
        window.parent.postMessage({ type: "mhh:toggleSidebarPeek", token: window.__MHH_PARENT_TOKEN__ }, "*");
      }
    }
  });

  // 在 Nexus 顶栏点击项目名打开带原厂图标与父子缩进的项目切换器（同时驱动 Orca 左栏工作区切换）
  const projTrigger = document.getElementById("missionTriggerLabel");
  if (projTrigger) {
    const openProjectPicker = async () => {
      if (!orcaApi?.plugin?.request) return;
      try {
        const snap = await orcaApi.plugin.request("hub.sessionsRequest", { action: "snapshot" }, { timeoutMs: 12000 });
        if (snap && Array.isArray(snap.projects) && snap.projects.length > 0) {
          openModal({
            kind: "pickProject",
            title: "Switch Focused Project",
            subtitle: "Synchronized across Hub, Orca Left Sidebar & Center Stage",
            projects: snap.projects,
          });
        }
      } catch {}
    };
    projTrigger.addEventListener("click", openProjectPicker);
    projTrigger.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        void openProjectPicker();
      }
    });
  }

  // 暴露与 VS Code Webview 100% 兼容且携带 onHostMessage 直连通道的 acquireVsCodeApi
  window.acquireVsCodeApi = function () {
    return {
      getState() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          return raw ? JSON.parse(raw) : null;
        } catch {
          return memoryStateFallback;
        }
      },
      setState(next) {
        memoryStateFallback = next || {};
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(memoryStateFallback));
        } catch {}
        return memoryStateFallback;
      },
      onHostMessage(listener) {
        if (typeof listener === "function") {
          hostMessageListeners.add(listener);
        }
        return () => hostMessageListeners.delete(listener);
      },
      postMessage(msg) {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "openExternal" && typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
          if (typeof orcaApi?.shell?.openExternal === "function") {
            void orcaApi.shell.openExternal(msg.url);
          } else {
            window.open(msg.url, "_blank", "noopener,noreferrer");
          }
          return;
        }
        if (msg.type === "openWelcome" && window.__MHH_PARENT_TOKEN__ && window.parent && window.parent !== window) {
          window.parent.postMessage(
            {
              type: "mhh:openCenterDeck",
              token: window.__MHH_PARENT_TOKEN__,
              tab: "nexus",
            },
            "*"
          );
          return;
        }
        void sendToWorker(msg);
      },
    };
  };

  let lastHandledPickerAt = 0;
  let lastSyncedTab = "";
  function applyHostUiContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.colorScheme === "light" || ctx.colorScheme === "dark") {
      const wantLight = ctx.colorScheme === "light";
      if (document.documentElement.classList.contains("light") !== wantLight) {
        document.documentElement.classList.toggle("light", wantLight);
      }
      if (document.documentElement.classList.contains("dark") === wantLight) {
        document.documentElement.classList.toggle("dark", !wantLight);
      }
      applyThemeScheme(ctx.colorScheme);
    }
    if (ctx.skinMode === "adaptive" || ctx.skinMode === "liquid-glass") {
      if (document.body.dataset.hubSkin !== ctx.skinMode) {
        document.body.dataset.hubSkin = ctx.skinMode;
      }
    }
    if (ctx.hostTokens && typeof ctx.hostTokens === "object") {
      const rootEl = document.documentElement;
      for (const [k, cssVar] of [
        ["bg", "--mhh-host-bg"],
        ["sidebar", "--mhh-host-sidebar"],
        ["card", "--mhh-host-card"],
        ["popover", "--mhh-host-popover"],
        ["fg", "--mhh-host-fg"],
        ["muted", "--mhh-host-muted"],
        ["primary", "--mhh-host-primary"],
        ["border", "--mhh-host-border"],
      ]) {
        const val = String(ctx.hostTokens[k] || "").trim();
        if (val) rootEl.style.setProperty(cssVar, val);
      }
    }
    if (ctx.hostFonts && typeof ctx.hostFonts === "object") {
      const rootEl = document.documentElement;
      const fSans = String(ctx.hostFonts.fontSans || ctx.hostFonts.sans || "").trim();
      const fMono = String(ctx.hostFonts.fontMono || ctx.hostFonts.mono || "").trim();
      const fSmooth = String(ctx.hostFonts.codeSmoothing || ctx.hostFonts.smoothing || "").trim();
      const fLig = String(ctx.hostFonts.codeLigatures || ctx.hostFonts.ligatures || "").trim();
      if (fSans) rootEl.style.setProperty("--mhh-host-font-sans", fSans);
      if (fMono) rootEl.style.setProperty("--mhh-host-font-mono", fMono);
      if (fSmooth) rootEl.style.setProperty("--mhh-host-code-smoothing", fSmooth);
      if (fLig) rootEl.style.setProperty("--mhh-host-code-ligatures", fLig);
    }
    if (typeof ctx.lang === "string" && ctx.lang) {
      const norm = ctx.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
      if (document.documentElement.lang !== norm) document.documentElement.lang = norm;
      if (document.documentElement.dataset.mhhLang !== norm) document.documentElement.dataset.mhhLang = norm;
      applyStaticSurfaceLocale();
    }
    if (typeof ctx.unifiedEmbed === "boolean") {
      document.body.classList.toggle("is-unified-vault-embed", ctx.unifiedEmbed);
    }
    if (SURFACE === "nexus") {
      lastSyncedTab = "briefing";
      if (typeof window.__MHH_FORCE_BRIEFING_MODE__ === "function") {
        window.__MHH_FORCE_BRIEFING_MODE__();
      } else {
        document.getElementById("modeBriefingBtn")?.click();
      }
    } else if ((ctx.tab === "nexus" || ctx.tab === "briefing") && ctx.tab !== lastSyncedTab) {
      lastSyncedTab = ctx.tab;
      const btnId = ctx.tab === "briefing" ? "modeBriefingBtn" : "modeNexusBtn";
      document.getElementById(btnId)?.click();
    }
    if (ctx.openProjectPicker && Number(ctx.at) > lastHandledPickerAt) {
      lastHandledPickerAt = Number(ctx.at) || Date.now();
      document.getElementById("missionTriggerLabel")?.click();
    }
  }

  async function syncDeepCouplingBanner(attached) {
    if (SURFACE !== "nexus") return;
    let bar = document.getElementById("orcaDeepCoupleBanner");
    if (attached !== false) {
      if (bar) bar.remove();
      return;
    }
    const zh = isHostChinese();
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "orcaDeepCoupleBanner";
      bar.className = "orca-deep-couple-banner";
      const label = document.createElement("span");
      label.className = "orca-dcb-text";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "orca-mbtn primary orca-dcb-btn";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = zh
          ? "\u6b63\u5728\u65e0\u635f\u91cd\u5f00\u5e76\u6302\u8f7d..."
          : "Activating...";
        try {
          await orcaApi?.plugin?.request?.("hub.activateDeepCoupling", {}, { timeoutMs: 8000 });
        } catch {
          btn.disabled = false;
        }
      });
      bar.append(label, btn);
      document.body.prepend(bar);
    }
    const lblEl = bar.querySelector(".orca-dcb-text");
    const btnEl = bar.querySelector(".orca-dcb-btn");
    if (lblEl) {
      lblEl.textContent = zh
        ? "\u5de6\u680f 3D \u9879\u76ee\u6811\u4e0e\u4e2d\u680f\u5bf9\u8bdd\u5149\u5f71\u5c42\u5c1a\u672a\u6302\u8f7d"
        : "Left 3D project tree & center stage not attached yet";
    }
    if (btnEl && !btnEl.disabled) {
      btnEl.textContent = zh
        ? "\u26a1 \u4e00\u952e\u6fc0\u6d3b\u4e09\u680f\u878d\u5408"
        : "\u26a1 Activate 3-Column Hub";
    }
  }

  async function pollChanges(force = false) {
    if (pollBusy || document.hidden || !orcaApi?.plugin?.request) return;
    pollBusy = true;
    try {
      const res = await orcaApi.plugin.request(
        "hub.pollState",
        { sinceSeq: lastSeq, force, surface: SURFACE },
        { timeoutMs: 12000 }
      );
      if (res?.hostUiContext) {
        applyHostUiContext(res.hostUiContext);
      }
      if (typeof res?.deepCouplingAttached === "boolean") {
        void syncDeepCouplingBanner(res.deepCouplingAttached);
      }
      if (res?.changed) {
        lastSeq = Number(res.seq) || lastSeq;
        if (SURFACE === "sidebar") {
          if (res.sidebarState) dispatchHostMessageToWebview(res.sidebarState);
        } else {
          if (res.board) dispatchHostMessageToWebview({ type: "nexusState", board: res.board });
          if (res.briefing) dispatchHostMessageToWebview(res.briefing);
        }
      }
    } catch {
    } finally {
      pollBusy = false;
    }
  }

  applyThemeScheme(latchedHostScheme || undefined);
  applyStaticSurfaceLocale();
  if (SURFACE !== "nexus" || !window.parent || window.parent === window) {
    const collapseBtn = document.getElementById("collapseBriefingBtn");
    if (collapseBtn) collapseBtn.hidden = true;
    const pwcBtn = document.getElementById("openPwcNativeBtn");
    if (pwcBtn) pwcBtn.hidden = true;
  } else {
    const pwcBtn = document.getElementById("openPwcNativeBtn");
    if (pwcBtn) {
      pwcBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        try {
          if (window.__MHH_PARENT_TOKEN__) {
            window.parent.postMessage(
              {
                type: "mhh:switchVaultSurface",
                surface: "pwc",
                token: window.__MHH_PARENT_TOKEN__,
              },
              "*"
            );
          }
        } catch {}
      });
    }
  }
  try {
    if (new URLSearchParams(window.location.search || "").get("embed") === "unified") {
      document.body.classList.add("is-unified-vault-embed");
    }
  } catch {}
  window.addEventListener("message", (ev) => {
    const d = ev?.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "mhh:hostTheme") {
      applyHostUiContext(d);
      if (d.colorScheme === "light" || d.colorScheme === "dark") {
        applyThemeScheme(d.colorScheme);
      }
    } else if (d.type === "mhh:hostLocale" && typeof d.lang === "string") {
      const norm = d.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
      if (document.documentElement.lang !== norm) document.documentElement.lang = norm;
      if (document.documentElement.dataset.mhhLang !== norm) document.documentElement.dataset.mhhLang = norm;
      applyStaticSurfaceLocale();
    } else if (d.type === "mhh:switchNexusTab") {
      const nextTab = d.tab === "briefing" ? "briefing" : "nexus";
      lastSyncedTab = nextTab;
      const btnId = nextTab === "briefing" ? "modeBriefingBtn" : "modeNexusBtn";
      document.getElementById(btnId)?.click();
    } else if (d.type === "mhh:setUnifiedVaultEmbed") {
      document.body.classList.toggle("is-unified-vault-embed", Boolean(d.enabled));
    } else if (d.type === "mhh:openProjectPickerModal") {
      document.getElementById("missionTriggerLabel")?.click();
    }
  });
  if (typeof orcaApi?.on === "function") {
    orcaApi.on("theme", (payload) => {
      applyThemeScheme(payload?.colorScheme);
    });
  }
  if (typeof orcaApi?.plugin?.on === "function") {
    orcaApi.plugin.on("hub.changed", () => {
      void pollChanges(true);
    });
    orcaApi.plugin.on("hub.uiSync", (ctx) => {
      applyHostUiContext(ctx);
    });
  }
  void pollChanges(false);
  if (document.documentElement && typeof MutationObserver === "function") {
    const obs = new MutationObserver(() => {
      applyThemeScheme();
      applyStaticSurfaceLocale();
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-mhh-theme", "lang", "data-mhh-lang", "style"],
    });
    if (document.head) {
      new MutationObserver(() => applyThemeScheme()).observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void pollChanges(false);
  });
  setInterval(() => {
    void pollChanges(false);
  }, 2400);
})();
