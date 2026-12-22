/**
 * [ZH] 全球 AI 情报简报与 Papers with Code 闭环论文导读前端（已彻底移除旧 Nexus SaaS 看板）
 * [EN] Pure Global AI Intelligence Briefing & Papers with Code Guided Study Frontend
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  // [ZH] 主题与布局 100% 解耦：仅在 Liquid Glass 主题下启用微网格与雾光底板，其余任意第三方/原生主题 0ms 承接宿主原色
  // [EN] 100% Theme/UI Decoupling: enable Liquid Glass mist only on Liquid Glass themes; adapt in 0ms to any other host theme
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

  function isZhUi() {
    const attr = String(
      document.documentElement?.dataset?.mhhLang || document.documentElement?.lang || ""
    )
      .trim()
      .toLowerCase();
    return attr.startsWith("zh");
  }

  const SPARKLE_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 2l1.35 3.65L13 7l-3.65 1.35L8 12l-1.35-3.65L3 7l3.65-1.35z"/>' +
    '<path d="M12.6 10.8l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55z"/>' +
    "</svg>";

  const state = {
    edition: null,
    activeCategory: "all",
    loading: false,
    pendingReads: new Map(),
  };

  let pendingRestoredScrollY = 0;
  let savedScrollY = 0;
  let scrollSaveTimer = null;

  try {
    const saved = typeof vscode.getState === "function" ? vscode.getState() : null;
    if (saved && typeof saved === "object") {
      if (typeof saved.activeCategory === "string" && saved.activeCategory) {
        state.activeCategory = saved.activeCategory;
      }
      const restored = Number(saved.scrollByMode?.briefing ?? saved.scrollY) || 0;
      pendingRestoredScrollY = Math.max(0, restored);
      savedScrollY = pendingRestoredScrollY;
    }
  } catch {}

  function saveBriefingUiState() {
    try {
      if (typeof vscode.setState !== "function") return;
      savedScrollY = Math.max(0, window.scrollY || 0);
      vscode.setState({
        mode: "briefing",
        activeCategory: state.activeCategory,
        scrollY: savedScrollY,
        scrollByMode: { briefing: savedScrollY },
      });
    } catch {}
  }

  if (window.hubFileDragAndDrop?.prepareSideChatOnTransit) {
    window.hubFileDragAndDrop.prepareSideChatOnTransit((active) =>
      vscode.postMessage({ type: "previewFileDrag", active })
    );
  }

  const editionLine = document.getElementById("editionLine");
  const freshnessText = document.getElementById("freshnessText");
  const refreshBtn = document.getElementById("refreshBtn");
  const sectionNav = document.getElementById("sectionNav");
  const editorialBody = document.getElementById("editorialBody");
  const colophonMeta = document.getElementById("colophonMeta");

  function setAiBtnLabel(btnEl, text) {
    if (!btnEl) return;
    btnEl.innerHTML = SPARKLE_ICON + "<span></span>";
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
    const mountSeq = (container.__mhhImgSeq = (container.__mhhImgSeq || 0) + 1);
    let source;
    try {
      source = new URL(item.image);
    } catch {}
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

    if (item.githubRepo) {
      const repoBtn = document.createElement("button");
      repoBtn.className = "inline-link pwc-repo-pill";
      const stars = Number(item.githubStars) || 0;
      repoBtn.textContent = stars > 0 ? `Code ★${stars >= 1000 ? `${(stars / 1000).toFixed(1)}k` : stars} ↗` : "Code ↗";
      repoBtn.title = item.githubRepo;
      repoBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openExternal(item.githubRepo);
      });
      actions.appendChild(repoBtn);
    }

    if (item.pwcUrl) {
      const pwcBtn = document.createElement("button");
      pwcBtn.className = "inline-link";
      pwcBtn.textContent = "PwC ↗";
      pwcBtn.title = item.pwcUrl;
      pwcBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openExternal(item.pwcUrl);
      });
      actions.appendChild(pwcBtn);
    }

    const aiBtn = document.createElement("button");
    aiBtn.className = "inline-link ai-read";
    aiBtn.dataset.itemId = item.id;
    aiBtn.title = "Send to active AI session for Guided Paper & Code Deep Read";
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

  // [ZH] 无框杂志级 Papers with Code 专题台（零突出方框、零外置 SaaS 提交按钮：回车直达导读，或在任意对话语音/文字直接唤醒）
  // [EN] Frameless editorial Papers with Code study line (zero protruding boxes, zero SaaS buttons: press Enter or speak naturally in any chat)
  const PWC_GITHUB_ORG_REPOS_URL = "https://github.com/orgs/paperswithcode/repositories?type=all";
  const PWC_QUICK_REPOS = [
    ["paperswithcode-data", "https://github.com/paperswithcode/paperswithcode-data", "SOTA & Code Links"],
    ["galai", "https://github.com/paperswithcode/galai", "GALACTICA"],
    ["axcell", "https://github.com/paperswithcode/axcell", "Leaderboard Extractor"],
    ["sota-extractor", "https://github.com/paperswithcode/sota-extractor", "Task-Dataset-Metric"],
    ["paperswithcode-client", "https://github.com/paperswithcode/paperswithcode-client", "Python API"],
  ];

  function createPapersWithCodeWorkbench() {
    const zh = isZhUi();
    const box = document.createElement("section");
    box.className = "pwc-workbench";

    const hdr = document.createElement("div");
    hdr.className = "pwc-wb-hdr";
    const titleWrap = document.createElement("div");
    titleWrap.className = "pwc-wb-title-wrap";
    const badge = document.createElement("span");
    badge.className = "pwc-wb-kicker";
    badge.textContent = "PAPERS WITH CODE";
    const title = document.createElement("span");
    title.className = "pwc-wb-title";
    title.textContent = zh
      ? "\u8bba\u6587 \u21c4 \u5f00\u6e90\u4ed3\u5e93\u95ed\u73af\u5bfc\u8bfb"
      : "Paper \u21c4 Open-Source Code Loop";
    titleWrap.append(badge, title);

    const links = document.createElement("div");
    links.className = "pwc-wb-links";
    const orgBtn = document.createElement("button");
    orgBtn.type = "button";
    orgBtn.className = "inline-link";
    orgBtn.textContent = zh ? "GitHub \u5f00\u6e90\u5e93 \u2197" : "GitHub Org \u2197";
    orgBtn.title = PWC_GITHUB_ORG_REPOS_URL;
    orgBtn.addEventListener("click", () => openExternal(PWC_GITHUB_ORG_REPOS_URL));

    const siteBtn = document.createElement("button");
    siteBtn.type = "button";
    siteBtn.className = "inline-link";
    siteBtn.textContent = "paperswithcode.co \u2197";
    siteBtn.addEventListener("click", () => openExternal("https://paperswithcode.co"));
    links.append(orgBtn, siteBtn);
    hdr.append(titleWrap, links);
    box.appendChild(hdr);

    const form = document.createElement("form");
    form.className = "pwc-wb-form";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "pwc-wb-input";
    inp.placeholder = zh
      ? "\u8f93\u5165 arXiv \u7f16\u53f7\u3001\u8bba\u6587\u6807\u9898\u6216\u4ed3\u5e93\u56de\u8f66\u5bfc\u8bfb\uff08\u6216\u76f4\u63a5\u5728\u5bf9\u8bdd\u4e2d\u8bed\u97f3/\u81ea\u7136\u8bed\u8a00\u63d0\u95ee\uff09\u2026"
      : "Type arXiv ID, paper title, or repo and press Enter (or ask naturally by voice/text in chat)\u2026";
    form.appendChild(inp);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const q = inp.value.trim();
      if (!q) return;
      vscode.postMessage({
        type: "launchPaperDeepRead",
        query: q,
        title: q,
      });
      inp.value = "";
    });
    box.appendChild(form);

    const shelf = document.createElement("div");
    shelf.className = "pwc-wb-repos";
    for (const [repoName, repoUrl, repoDesc] of PWC_QUICK_REPOS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "pwc-wb-repo-chip";
      chip.title = `${repoDesc}\nClick: Guided Study · Alt/⌘+Click: ${repoUrl}`;
      const nameSpan = document.createElement("span");
      nameSpan.className = "pwc-chip-name";
      nameSpan.textContent = repoName;
      chip.appendChild(nameSpan);
      chip.addEventListener("click", (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.altKey) {
          openExternal(repoUrl);
          return;
        }
        vscode.postMessage({
          type: "launchPaperDeepRead",
          query: repoName,
          title: `paperswithcode/${repoName} (${repoDesc})`,
          sourceUrl: repoUrl,
        });
      });
      shelf.appendChild(chip);
    }
    box.appendChild(shelf);
    return box;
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
    if (state.activeCategory === "pwc") {
      items = items.filter(
        (it) => it.category === "pwc" || Boolean(it.githubRepo) || it.sourceId === "hf-papers"
      );
      items.sort((a, b) => {
        const aHasRepo = a.category === "pwc" || a.githubRepo ? 1 : 0;
        const bHasRepo = b.category === "pwc" || b.githubRepo ? 1 : 0;
        if (aHasRepo !== bHasRepo) return bHasRepo - aHasRepo;
        return (b.upvotes || 0) - (a.upvotes || 0);
      });
    } else if (state.activeCategory.startsWith("trend:")) {
      const trendId = state.activeCategory.slice(6);
      items = items.filter(
        (it) => Array.isArray(it.trends) && it.trends.some((t) => t.id === trendId)
      );
    } else if (state.activeCategory !== "all") {
      items = items.filter((it) => it.category === state.activeCategory);
    }

    const frag = document.createDocumentFragment();
    if (state.activeCategory === "pwc" || state.activeCategory === "research") {
      frag.appendChild(createPapersWithCodeWorkbench());
    }

    if (items.length === 0) {
      const emp = document.createElement("div");
      emp.className = "loading-state";
      emp.innerHTML =
        '<div class="loading-title">No matching stories</div><div class="loading-sub">Switch section to browse other dispatches</div>';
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

      const papers = items.filter((it) => !used.has(it.id) && (it.category === "research" || it.category === "pwc")).slice(0, 7);
      if (papers.length > 0) {
        frag.appendChild(createDeskHeader("Papers & Code", `${papers.length} PAPERS`));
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

    const prevY = window.scrollY > 0 ? window.scrollY : Math.max(0, Number(savedScrollY) || 0);
    editorialBody.innerHTML = "";
    editorialBody.appendChild(frag);
    if (prevY > 0) window.scrollTo(0, prevY);
  }

  sectionNav.addEventListener("click", (e) => {
    const tab = e.target.closest(".nav-tab");
    if (!tab || !tab.dataset.cat) return;
    if (tab.dataset.cat !== state.activeCategory) {
      savedScrollY = 0;
    }
    state.activeCategory = tab.dataset.cat;
    renderBriefing();
    window.scrollTo({ top: 0, behavior: "smooth" });
    saveBriefingUiState();
  });

  window.addEventListener("scroll", () => {
    if (document.documentElement && document.documentElement.clientHeight <= 0) return;
    if (!Array.isArray(state.edition?.items) || state.edition.items.length === 0) return;
    savedScrollY = Math.max(0, window.scrollY || 0);
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      scrollSaveTimer = null;
      saveBriefingUiState();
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

  function handleHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "briefingState") {
      state.edition = msg.edition || null;
      state.loading = Boolean(msg.loading);
      refreshBtn.classList.toggle("spinning", state.loading);
      renderBriefing();
      const hasRenderedItems = Array.isArray(state.edition?.items) && state.edition.items.length > 0;
      const restoreY = pendingRestoredScrollY > 0 ? pendingRestoredScrollY : savedScrollY;
      if (restoreY > 0 && hasRenderedItems) {
        window.scrollTo(0, restoreY);
        savedScrollY = restoreY;
        pendingRestoredScrollY = 0;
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
      if (state.edition) renderBriefing();
    }
  };

  renderEditionDate();
  vscode.postMessage({ type: "ready" });
})();
