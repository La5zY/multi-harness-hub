/**
 * [ZH] 全球 AI 情报简报、Substack 专栏与 Papers with Code 智能精读前端（无日期冗余、清爽分栏、论文/文章双路智能直投会话）
 * [EN] Editorial Global AI Briefing, Substack & Papers with Code Frontend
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
        state.activeCategory = saved.activeCategory === "pwc" ? "research" : saved.activeCategory;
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

  function formatCompactAge(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 120) return "now";
    const m = Math.floor(diffSec / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${d}d`;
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

  function isClientAcademicPaperItem(item) {
    if (!item || typeof item !== "object") return false;
    const url = String(item.url || "").trim();
    const arxivUrl = String(item.arxivUrl || "").trim();
    const cat = String(item.category || "").trim().toLowerCase();
    const srcId = String(item.sourceId || "").trim().toLowerCase();
    if (cat === "substack" || /substack\.com|interconnects\.ai|semianalysis\.com|sebastianraschka\.com|oneusefulthing\.org|latent\.space|dwarkesh\.com/i.test(url)) {
      return Boolean(arxivUrl || /arxiv\.org\/\d|(\d{4}\.\d{4,5})/i.test(url));
    }
    if (cat === "research" || srcId === "hf-papers" || Boolean(arxivUrl)) return true;
    return /^https?:\/\/(?:[\w-]+\.)?(?:arxiv\.org|openreview\.net|aclanthology\.org|paperswithcode\.co(?:m)?|semanticscholar\.org|proceedings\.neurips\.cc|proceedings\.mlr\.press|iclr\.cc|jmlr\.org)\//i.test(url) ||
      /^https?:\/\/huggingface\.co\/papers\//i.test(url) ||
      /\.pdf(?:[?#].*)?$/i.test(url);
  }

  function handleStoryPrimaryClick(item, cardEl) {
    if (!item) return;
    // 简报内论文链接点击即在侧边栏拉起原生 Papers with Code 演示并自动填入发送导读提示词（无需跳出外部浏览器）
    if (isClientAcademicPaperItem(item)) {
      const aiBtn = cardEl ? cardEl.querySelector(".inline-link.ai-read") : null;
      askAiToRead(item, aiBtn);
      return;
    }
    openExternal(item.url);
  }

  function askAiToRead(item, btnEl) {
    if (state.pendingReads.has(item.id)) return;
    state.pendingReads.set(item.id, "Reading…");
    if (btnEl) {
      btnEl.dataset.pending = "1";
      setAiBtnLabel(btnEl, "Reading…");
    }
    vscode.postMessage({
      type: "askAiRead",
      itemId: item.id,
      title: item.title,
      url: item.url,
      arxivUrl: item.arxivUrl || "",
      githubRepo: item.githubRepo || "",
      category: item.category || "",
      sourceId: item.sourceId || "",
      sourceName: item.sourceName || "",
      summary: item.summary || "",
      preferZh: isZhUi(),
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
    if (item.author && !String(item.sourceName || "").toLowerCase().includes(item.author.toLowerCase())) {
      byParts.push(item.author);
    }
    if (item.publishedAt) byParts.push(formatCompactAge(item.publishedAt));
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

    const aiBtn = document.createElement("button");
    aiBtn.className = "inline-link ai-read";
    aiBtn.dataset.itemId = item.id;
    aiBtn.title = isZhUi()
      ? "\u8bba\u6587\u81ea\u52a8\u68c0\u7d22 Papers with Code \u7ed3\u6784\u5316\u7cbe\u8bb2\uff1b\u6587\u7ae0\u76f4\u63a5\u53d1\u5165\u4e3b\u754c\u9762\u5bf9\u8bdd\u603b\u7ed3"
      : "Papers: query Papers with Code & explain in chat · Articles: summarize directly in active chat";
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
    art.addEventListener("click", () => handleStoryPrimaryClick(item, art));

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
    art.addEventListener("click", () => handleStoryPrimaryClick(item, art));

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
    art.addEventListener("click", () => handleStoryPrimaryClick(item, art));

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

  function bindFloatingInputFocusRelay(inp) {
    if (!inp) return;
    const notify = (focused) => {
      try {
        if (window.parent && window.parent !== window && window.__MHH_PARENT_TOKEN__) {
          window.parent.postMessage(
            { type: "mhh:briefingInputFocus", token: window.__MHH_PARENT_TOKEN__, focused: Boolean(focused) },
            "*"
          );
        }
      } catch {}
    };
    inp.addEventListener("focus", () => notify(true));
    inp.addEventListener("blur", () => notify(false));
  }

  // [ZH] Papers 栏目顶部无框检索线：输入 arXiv 编号或论文名回车，后台查询 Papers with Code 并直接发入当前对话精讲（绝不跳无意义的 GitHub 页）
  function createPapersWithCodeWorkbench() {
    const zh = isZhUi();
    const box = document.createElement("section");
    box.className = "pwc-workbench";

    const form = document.createElement("form");
    form.className = "pwc-wb-form";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "pwc-wb-input";
    inp.placeholder = zh
      ? "\u8f93\u5165 arXiv \u7f16\u53f7\u6216\u8bba\u6587\u6807\u9898\u56de\u8f66\uff0c\u81ea\u52a8\u68c0\u7d22 Papers with Code \u5e76\u5728\u5f53\u524d\u5bf9\u8bdd\u7ed3\u6784\u5316\u7cbe\u8bb2\u2026"
      : "Enter arXiv ID or paper title and press Enter for Papers with Code guided lecture in chat\u2026";
    bindFloatingInputFocusRelay(inp);
    form.appendChild(inp);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const q = inp.value.trim();
      if (!q) return;
      vscode.postMessage({
        type: "launchPaperDeepRead",
        query: q,
        title: q,
        preferZh: zh,
      });
      inp.value = "";
    });
    box.appendChild(form);
    return box;
  }

  // [ZH] Substack 一级栏目顶部极简种子订阅栏：输入 `@handle` 或 Substack 链接回车即可持久化加入个人订阅源
  function createSubstackSeedsBar() {
    const zh = isZhUi();
    const box = document.createElement("section");
    box.className = "pwc-workbench substack-seed-bar";

    const form = document.createElement("form");
    form.className = "pwc-wb-form";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "pwc-wb-input";
    inp.placeholder = zh
      ? "\u6dfb\u52a0\u4f60\u7684 Substack \u8d26\u53f7\u6216\u4e13\u680f\uff08\u5982 @handle \u6216 name.substack.com\uff0c\u56de\u8f66\u5373\u523b\u8ba2\u9605\uff09\u2026"
      : "Add Substack handle or URL (e.g. @handle or name.substack.com \u2014 press Enter to subscribe)\u2026";
    bindFloatingInputFocusRelay(inp);
    form.appendChild(inp);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const val = inp.value.trim();
      if (!val) return;
      vscode.postMessage({ type: "addSubstackSeed", seed: val });
      inp.value = "";
    });
    box.appendChild(form);

    const seeds = Array.isArray(state.edition?.substackSeeds) ? state.edition.substackSeeds : [];
    if (seeds.length > 0) {
      const shelf = document.createElement("div");
      shelf.className = "pwc-wb-repos";
      for (const s of seeds) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "pwc-wb-repo-chip";
        chip.title = `${s.url} — Click × to remove`;
        const lbl = document.createElement("span");
        lbl.className = "pwc-chip-name";
        lbl.textContent = `${s.handle || s.name} ×`;
        chip.appendChild(lbl);
        chip.addEventListener("click", () => {
          vscode.postMessage({ type: "removeSubstackSeed", seed: s.url });
        });
        shelf.appendChild(chip);
      }
      box.appendChild(shelf);
    }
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
    for (const tab of sectionNav.querySelectorAll(".nav-tab")) {
      tab.classList.toggle("active", tab.dataset.cat === state.activeCategory);
    }

    const ed = state.edition;
    if (!ed || !Array.isArray(ed.items) || ed.items.length === 0) {
      freshnessText.textContent = state.loading ? "Syncing…" : "Offline";
      colophonMeta.textContent = "";
      editorialBody.innerHTML = state.loading
        ? '<div class="loading-state"><div class="loading-title">Fetching feeds…</div></div>'
        : '<div class="loading-state"><div class="loading-title">Unable to reach global AI feeds</div><div class="loading-sub">Check your network connection and click Refresh to retry</div></div>';
      return;
    }

    freshnessText.textContent = state.loading
      ? "Syncing…"
      : `${ed.sourceCount}/${ed.totalSources} · ${formatCompactAge(ed.updatedAt)}`;
    colophonMeta.textContent = `${ed.sourceCount} sources · ${ed.items.length} dispatches`;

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
    if (state.activeCategory === "research") {
      frag.appendChild(createPapersWithCodeWorkbench());
    } else if (state.activeCategory === "substack") {
      frag.appendChild(createSubstackSeedsBar());
    }

    if (items.length === 0) {
      const emp = document.createElement("div");
      emp.className = "loading-state";
      emp.innerHTML =
        '<div class="loading-title">No matching dispatches</div><div class="loading-sub">Switch section or add a Substack handle above</div>';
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

      const papers = items.filter((it) => !used.has(it.id) && it.category === "research").slice(0, 6);
      if (papers.length > 0) {
        frag.appendChild(createDeskHeader("Papers", `${papers.length}`));
        const list = document.createElement("section");
        list.className = "stream-list";
        for (const it of papers) {
          used.add(it.id);
          list.appendChild(createStreamItem(it));
        }
        frag.appendChild(list);
      }

      const substacks = items.filter((it) => !used.has(it.id) && it.category === "substack").slice(0, 6);
      if (substacks.length > 0) {
        frag.appendChild(createDeskHeader("Substack", `${substacks.length}`));
        const list = document.createElement("section");
        list.className = "stream-list";
        for (const it of substacks) {
          used.add(it.id);
          list.appendChild(createStreamItem(it));
        }
        frag.appendChild(list);
      }

      const rest = items.filter((it) => !used.has(it.id));
      if (rest.length > 0) {
        frag.appendChild(createDeskHeader("Dispatches", `${rest.length}`));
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
        frag.appendChild(createDeskHeader("Dispatches", `${items.length - 1}`));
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
    freshnessText.textContent = "Syncing…";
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
      const label = msg.queued ? "Queued…" : "Reading…";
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
          const resultLabel = msg.ok ? "Opened in Chat" : "Failed";
          setAiBtnLabel(b, resultLabel);
          setTimeout(() => {
            if (b.isConnected && !state.pendingReads.has(b.dataset.itemId)) {
              setAiBtnLabel(b, "Deep Read");
            }
          }, 2600);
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

  // 零缝隙悬浮自动隐藏滚动胶囊（同时服务于 Orca 右缘简报抽屉与 VS Code 简报面板，0px 滚动槽占位）
  (function mountBriefingFloatingScrollPill() {
    const pill = document.createElement("div");
    pill.className = "hub-floating-scroll-pill";
    pill.setAttribute("aria-hidden", "true");
    document.body.appendChild(pill);
    let hideTimer = 0;
    let rafId = 0;
    let activeTarget = null;
    let hovering = false;
    let drag = null;

    const scheduleHide = (ms = 720) => {
      if (hideTimer) clearTimeout(hideTimer);
      if (hovering || drag) return;
      hideTimer = setTimeout(() => {
        hideTimer = 0;
        if (!hovering && !drag) pill.classList.remove("is-visible");
      }, ms);
    };

    const syncPill = (el) => {
      const isRoot = !el || el === document || el === document.documentElement || el === document.body;
      const sc = isRoot ? document.scrollingElement || document.documentElement : el;
      if (!sc || (!isRoot && !sc.isConnected)) {
        pill.classList.remove("is-visible");
        return;
      }
      const sh = sc.scrollHeight || 0;
      const ch = isRoot ? window.innerHeight : sc.clientHeight || 0;
      if (sh <= ch + 3) {
        pill.classList.remove("is-visible");
        return;
      }
      const r = isRoot
        ? { top: 0, right: window.innerWidth, width: window.innerWidth, height: window.innerHeight }
        : sc.getBoundingClientRect();
      if (r.width < 48 || r.height < 48) {
        pill.classList.remove("is-visible");
        return;
      }
      const pad = 3;
      const trackH = Math.max(24, r.height - pad * 2);
      const thumbH = Math.max(24, Math.min(Math.round(trackH * 0.82), Math.round((ch / sh) * trackH)));
      const maxScroll = Math.max(1, sh - ch);
      const ratio = Math.max(0, Math.min(1, (sc.scrollTop || 0) / maxScroll));
      const y = Math.round(r.top + pad + ratio * Math.max(0, trackH - thumbH));
      const x = Math.round(r.right - 7);
      pill.style.height = `${thumbH}px`;
      pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      pill.classList.add("is-visible");
      pill._meta = { sc, trackH, thumbH, maxScroll };
    };

    pill.addEventListener("pointerenter", () => {
      hovering = true;
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = 0;
      }
    });
    pill.addEventListener("pointerleave", () => {
      hovering = false;
      if (!drag) scheduleHide(420);
    });
    pill.addEventListener("pointerdown", (ev) => {
      const m = pill._meta;
      if (!m || !m.sc) return;
      ev.preventDefault();
      ev.stopPropagation();
      try {
        pill.setPointerCapture(ev.pointerId);
      } catch {}
      pill.classList.add("is-dragging");
      drag = {
        id: ev.pointerId,
        startY: ev.clientY,
        startTop: m.sc.scrollTop || 0,
        sc: m.sc,
        travel: Math.max(1, m.trackH - m.thumbH),
        maxScroll: m.maxScroll,
      };
    });
    pill.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      drag.sc.scrollTop = drag.startTop + ((ev.clientY - drag.startY) / drag.travel) * drag.maxScroll;
      syncPill(drag.sc);
    });
    const endDrag = (ev) => {
      if (!drag || (ev && ev.pointerId !== drag.id)) return;
      try {
        if (ev) pill.releasePointerCapture(ev.pointerId);
      } catch {}
      drag = null;
      pill.classList.remove("is-dragging");
      if (!hovering) scheduleHide(520);
    };
    pill.addEventListener("pointerup", endDrag);
    pill.addEventListener("pointercancel", endDrag);

    window.addEventListener(
      "scroll",
      (ev) => {
        activeTarget = ev.target === document ? document.documentElement : ev.target;
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            syncPill(activeTarget);
          });
        }
        scheduleHide(720);
      },
      { capture: true, passive: true }
    );
  })();

  vscode.postMessage({ type: "ready" });
})();
