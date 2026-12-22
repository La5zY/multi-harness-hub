/**
 * 全球高信噪比 AI 情报聚合引擎（零外部依赖，支持 RSS/Atom/HF Daily Papers + og:image 补全 + 磁盘缓存）
 * Zero-dependency global AI intelligence feed aggregator (Labs, Industry, Research Papers, Substack Voices).
 */
"use strict";

const { markupToText } = require("./markupText");
const fs = require("node:fs");
const path = require("node:path");
const { HOME } = require("./workspacePaths");
const { atomicWriteTextSync } = require("./fileStore");
const {
  PAPERS_WITH_CODE_ORIGIN,
  PAPERS_WITH_CODE_GITHUB_ORG_URL,
  PWC_OFFICIAL_REPOSITORIES,
} = require("./papersWithCodeLoop");

const CACHE_DIR = path.join(HOME, ".multi-harness-hub");
const CACHE_FILE = path.join(CACHE_DIR, "ai-briefing-cache.json");
// 后台静默刷新的缓存保鲜窗口（30 分钟）
const CACHE_TTL_MS = 30 * 60 * 1000;
const BRIEFING_SCHEMA_VERSION = 4;

// 严格精选的高信噪比全球 AI 信源（前沿实验室 / 产业深度 / 学术突破 / 独立专栏）
// Curated high-signal global AI sources spanning frontier labs, industry, papers, and independent writers
const DEFAULT_SOURCES = [
  // ---- 产业与前沿实验室 / Industry & Frontier Labs ----
  {
    id: "anthropic-eng",
    name: "Anthropic Engineering",
    category: "industry",
    rubric: "Frontier Eng",
    type: "rss",
    weight: 1.28,
    maxItems: 4,
    url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_engineering.xml",
  },
  {
    id: "anthropic-news",
    name: "Anthropic",
    category: "industry",
    rubric: "Frontier Lab",
    type: "rss",
    weight: 1.25,
    maxItems: 4,
    url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_news.xml",
  },
  {
    id: "deepmind",
    name: "Google DeepMind",
    category: "industry",
    rubric: "Frontier Lab",
    type: "rss",
    weight: 1.26,
    maxItems: 4,
    url: "https://deepmind.google/blog/rss.xml",
  },
  {
    id: "openai",
    name: "OpenAI",
    category: "industry",
    rubric: "Frontier Lab",
    type: "rss",
    weight: 1.22,
    maxItems: 4,
    url: "https://openai.com/news/rss.xml",
  },
  {
    id: "semianalysis",
    name: "SemiAnalysis",
    category: "industry",
    rubric: "Compute & Infra",
    type: "rss",
    weight: 1.26,
    maxItems: 4,
    url: "https://www.semianalysis.com/feed",
  },
  {
    id: "mit-tr",
    name: "MIT Tech Review",
    category: "industry",
    rubric: "Industry",
    type: "rss",
    weight: 1.08,
    maxItems: 4,
    url: "https://www.technologyreview.com/topic/artificial-intelligence/feed",
  },

  // ---- 学术突破与开源研究 / Academic Breakthroughs & Open Research ----
  {
    id: "hf-papers",
    name: "Hugging Face Papers",
    category: "research",
    rubric: "Paper + Code",
    type: "hf-papers",
    weight: 1.24,
    maxItems: 10,
    url: "https://huggingface.co/api/daily_papers?limit=18",
  },
  {
    id: "pwc-github-org",
    name: "Papers with Code · GitHub",
    category: "pwc",
    rubric: "PwC Open-Source",
    type: "pwc-github-org",
    weight: 1.22,
    maxItems: 6,
    url: "https://api.github.com/orgs/paperswithcode/repos?per_page=14&sort=updated",
  },
  {
    id: "hf-blog",
    name: "Hugging Face",
    category: "research",
    rubric: "Open Research",
    type: "rss",
    weight: 1.16,
    maxItems: 4,
    url: "https://huggingface.co/blog/feed.xml",
  },
  {
    id: "lillog",
    name: "Lil'Log · Lilian Weng",
    category: "research",
    rubric: "Research Survey",
    type: "rss",
    weight: 1.26,
    maxItems: 3,
    url: "https://lilianweng.github.io/index.xml",
  },

  // ---- 独立深度观察与 Substack / Independent Voices & Substack ----
  {
    id: "ahead-of-ai",
    name: "Ahead of AI · Sebastian Raschka",
    category: "voices",
    rubric: "Architecture",
    type: "rss",
    weight: 1.22,
    maxItems: 4,
    url: "https://magazine.sebastianraschka.com/feed",
  },
  {
    id: "interconnects",
    name: "Interconnects · Nathan Lambert",
    category: "voices",
    rubric: "Models & RL",
    type: "rss",
    weight: 1.2,
    maxItems: 4,
    url: "https://www.interconnects.ai/feed",
  },
  {
    id: "one-useful-thing",
    name: "One Useful Thing · Ethan Mollick",
    category: "voices",
    rubric: "Adoption",
    type: "rss",
    weight: 1.15,
    maxItems: 3,
    url: "https://www.oneusefulthing.org/feed",
  },
  {
    id: "import-ai",
    name: "Import AI · Jack Clark",
    category: "voices",
    rubric: "Dispatch",
    type: "rss",
    weight: 1.16,
    maxItems: 3,
    url: "https://importai.substack.com/feed",
  },
  {
    id: "latent-space",
    name: "Latent Space",
    category: "voices",
    rubric: "AI Engineering",
    type: "rss",
    weight: 1.12,
    maxItems: 4,
    url: "https://www.latent.space/feed",
  },
  {
    id: "simon-willison",
    name: "Simon Willison",
    category: "voices",
    rubric: "Engineering",
    type: "rss",
    weight: 1.06,
    maxItems: 3,
    aiKeywordFilter: true,
    url: "https://simonwillison.net/atom/everything/",
  },
];

// 自动识别迭代趋势赛道，帮助读者在 3 秒内抓住当下主线
// Curated AI iteration tracks for instant trend synthesis
const TREND_TRACKS = [
  {
    id: "agents",
    label: "Agents",
    pattern: /\b(agent|agentic|harness|tool[\s-]?use|mcp|autonomous|workflow|coding|claude code|codex|computer use|self-improv)/i,
  },
  {
    id: "efficiency",
    label: "Systems",
    pattern: /\b(speculative|drafter|kv[\s-]?cache|quantiz|attention|positional|embedding|mamba|moe|inference|latency|rust|kernel|compress|flash|routing)/i,
  },
  {
    id: "reasoning",
    label: "Reasoning",
    pattern: /\b(reasoning|post[\s-]?training|rlhf|reinforcement|rlvr|distill|verifier|alignment|eval|benchmark|test[\s-]?time|thinking)/i,
  },
  {
    id: "infra",
    label: "Compute",
    pattern: /\b(datacenter|data center|gigawatt|gpu|nvidia|blackwell|rubin|tpu|chip|cluster|colossus|semiconductor|power|energy|hbm|rack)/i,
  },
  {
    id: "open",
    label: "Open",
    pattern: /\b(open[\s-]?source|open[\s-]?weight|open[\s-]?model|hugging[\s-]?face|llama|qwen|deepseek|mistral|gemma|weights|fine[\s-]?tun)/i,
  },
  {
    id: "science",
    label: "Science",
    pattern: /\b(molecule|protein|biology|chemistry|physics|video|vision|multimodal|world model|robot|embodied|3d|audio|speech|math|medical|climate)/i,
  },
  {
    id: "industry",
    label: "Industry",
    pattern: /\b(enterprise|ipo|organization|adoption|policy|regulation|safety|security|economic|productivity|market|startup|revenue)/i,
  },
];

const AI_SIGNAL_RE =
  /\b(ai|llm|gpt|claude|gemini|openai|anthropic|deepmind|model|agent|transformer|neural|inference|training|benchmark|diffusion|embedding|mcp|codex|qwen|llama|deepseek|gpu|nvidia|token|prompt|rag)\b/i;

// 过滤赞助软文、个人流水账与琐碎小版本发布日志，守住高信噪比底线
// Reject sponsored advertorials, weekly diaries, and minor release changelogs to keep signal high
function isLowSignalNoise({ title = "", summary = "", author = "", url = "", sourceId = "" }) {
  const lowAuthor = author.toLowerCase();
  const lowTitle = title.toLowerCase();
  const lowUrl = url.toLowerCase();

  if (
    lowAuthor.includes("insights") ||
    lowAuthor.includes("sponsored") ||
    lowUrl.includes("/sponsored/") ||
    lowTitle.startsWith("sponsored:")
  ) {
    return true;
  }
  if (/^(weeknotes?|week progress|weekly roundup|open thread)\b/i.test(title.trim())) {
    return true;
  }
  if (sourceId === "simon-willison" && /\b\d+\.\d+(?:a|b|rc)\d+\b/i.test(title)) {
    return true;
  }
  // 跳过 OpenAI 纯客户营销案例，保留模型发布、技术与核心观点
  // Skip generic OpenAI enterprise customer case studies while keeping model/research/product news
  if (
    sourceId === "openai" &&
    /\b(builds a|unlocks the|scales|transforms|partners with)\b/i.test(title) &&
    /\b(enterprise|small business(?:es)?|customer|retail|bank|marketing)\b/i.test(`${title} ${summary}`)
  ) {
    return true;
  }
  return false;
}

/* ---- HTML 实体解码与摘要清洗工具 / XML & HTML text utilities ---- */

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
};

// 解码 RSS/Atom 中的 CDATA、十六进制/十进制字符实体及 WordPress/Substack 双重转义实体
function decodeEntities(raw) {
  if (!raw || typeof raw !== "string") return "";
  // 兼容 WordPress/Substack 常见的双重转义实体（如 &amp;#8217; / &amp;mdash;）
  // Unwrap double-encoded entities common in RSS feeds before decoding
  const unwrapped = raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;(#x?[0-9a-f]+;|[a-z]+;)/gi, "&$1");
  return unwrapped
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

// 剥离 HTML 标签与脚本样式噪音，按整词边界截断为干净的纯文本摘要
function stripHtmlToText(raw, maxLen = 210, article = false) {
  if (!raw || typeof raw !== "string") return "";
  const text = decodeEntities(markupToText(raw, article))
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
  if (!text) return "";
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.65 ? cut.slice(0, lastSpace) : cut).trim() + "…";
}

// 规范化图片 URL（解码 HTML 实体并将 `//` 协议相对地址补全为 `https://`）
function normalizeImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  let u = decodeEntities(rawUrl).trim();
  if (u.startsWith("//")) u = `https:${u}`;
  return u;
}

// 过滤掉网站图标、1x1 追踪像素、头像及超小缩略图，仅保留适合作为文章封面的 HTTPS 配图
function isUsableImageUrl(rawUrl) {
  const u = normalizeImageUrl(rawUrl);
  if (!u.startsWith("https://")) return false;
  const low = u.toLowerCase();
  if (
    low.includes("favicon") ||
    low.includes("pixel") ||
    low.includes("spacer") ||
    low.includes("1x1") ||
    low.includes("tracking") ||
    low.includes("gravatar") ||
    low.includes("emoji") ||
    low.includes("icon-") ||
    low.endsWith(".ico") ||
    low.endsWith(".svg") ||
    low.includes("substackcdn.com/image/fetch/w_36") ||
    low.includes("substackcdn.com/image/fetch/w_48") ||
    low.includes("substackcdn.com/image/fetch/w_64") ||
    low.includes("youtube.com/vi/")
  ) {
    return false;
  }
  return true;
}

// 从单条 RSS/Atom XML 节点文本中提取指定标签的内部内容
function extractTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  return m ? m[1] : "";
}

// 从 RSS/Atom 条目中提取首张可用封面配图（优先媒体附件标签，其次正文 `<img>`）
function extractImageFromItemBlock(block) {
  // 1. 优先取 RSS 标准媒体标签 <media:content> / <media:thumbnail> / <enclosure>
  // Prefer structured media tags first
  const candidates = [];
  for (const m of block.matchAll(/<media:(?:content|thumbnail)[^>]+url=["']([^"']+)["'][^>]*>/gi)) {
    candidates.push(m[1]);
  }
  for (const m of block.matchAll(/<enclosure[^>]+>/gi)) {
    const tag = m[0];
    if (/type=["'](?:audio|video)/i.test(tag)) continue;
    const u = tag.match(/url=["']([^"']+)["']/i);
    if (u) candidates.push(u[1]);
  }

  // 2. 再从正文/摘要 HTML 提取首张高质量正文配图
  // Fallback to first usable inline <img> inside decoded content/description
  const decoded = decodeEntities(block);
  for (const m of decoded.matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    candidates.push(m[1]);
  }

  for (const raw of candidates) {
    const clean = normalizeImageUrl(raw);
    if (isUsableImageUrl(clean)) return clean;
  }
  return "";
}

// 先解一层 XML 包装。CDATA 里的 HTML 保持原样，正文中的转义示例在取出文字后才解码。
function unwrapFeedMarkup(raw) {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi,
    (match, cdata) => cdata === undefined ? decodeEntities(match) : cdata);
}

// 轻量零依赖 RSS 2.0 + Atom XML 解析器 / Lightweight zero-dep RSS & Atom parser
function parseFeedXml(xml, source) {
  if (!xml || typeof xml !== "string") return [];
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks = isAtom
    ? Array.from(xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)).map((m) => m[0])
    : Array.from(xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)).map((m) => m[0]);

  const items = [];
  for (const block of blocks) {
    const title = stripHtmlToText(unwrapFeedMarkup(extractTag(block, "title")), 150);
    if (!title) continue;

    let url;
    if (isAtom) {
      const altLink =
        block.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
        block.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']alternate["']/i) ||
        block.match(/<link[^>]+href=["']([^"']+)["']/i);
      url = altLink ? decodeEntities(altLink[1]).trim() : "";
    } else {
      url = decodeEntities(markupToText(unwrapFeedMarkup(extractTag(block, "link")))).trim();
      if (!url) {
        const guid = decodeEntities(extractTag(block, "guid")).trim();
        if (guid.startsWith("http")) url = guid;
      }
    }
    if (!URL.canParse(url) || /[<>\s]/u.test(url)) continue;
    const link = new URL(url);
    if (!["https:", "http:"].includes(link.protocol) || link.username || link.password) continue;

    const rawDate =
      extractTag(block, "pubDate") ||
      extractTag(block, "published") ||
      extractTag(block, "updated") ||
      extractTag(block, "dc:date");
    const parsedTime = Date.parse(decodeEntities(rawDate).trim());
    const publishedAt = Number.isFinite(parsedTime) ? parsedTime : 0;

    const rawDesc =
      extractTag(block, "description") ||
      extractTag(block, "summary") ||
      extractTag(block, "content:encoded") ||
      extractTag(block, "content");
    const summary = stripHtmlToText(unwrapFeedMarkup(rawDesc), 220);

    const rawAuthor =
      extractTag(block, "dc:creator") ||
      extractTag(block, "author") ||
      "";
    const author = stripHtmlToText(unwrapFeedMarkup(extractTag(rawAuthor, "name") || rawAuthor), 48);

    if (isLowSignalNoise({ title, summary, author, url, sourceId: source.id })) continue;

    // 针对综合性个人博客（如 Simon Willison），仅保留实质性 AI/LLM 相关深度条目
    // Filter multi-topic personal blogs strictly to substantive AI/LLM entries
    if (source.aiKeywordFilter) {
      const corpus = `${title} ${summary}`;
      if (!AI_SIGNAL_RE.test(corpus) || summary.length < 55) continue;
    }

    const image = extractImageFromItemBlock(block);
    items.push({
      id: `${source.id}:${url}`,
      title,
      url,
      summary,
      image,
      author,
      sourceId: source.id,
      sourceName: source.name,
      category: source.category,
      rubric: source.rubric,
      weight: source.weight || 1,
      publishedAt,
      upvotes: 0,
    });

    if (items.length >= (source.maxItems || 4)) break;
  }
  return items;
}

// 将 Hugging Face Daily Papers JSON 接口返回的热门论文解析为统一简报条目并按点赞数排序
function parseHfPapersJson(json, source) {
  if (!Array.isArray(json)) return [];
  const items = [];
  for (const row of json) {
    const paper = row?.paper || {};
    const paperId = String(paper.id || "").trim();
    const title = stripHtmlToText(row.title || paper.title || "", 150);
    if (!title || !paperId) continue;

    const url = `https://huggingface.co/papers/${encodeURIComponent(paperId)}`;
    const summary = stripHtmlToText(paper.ai_summary || row.summary || paper.summary || "", 220);
    const publishedAt = Date.parse(row.publishedAt || paper.publishedAt || "") || 0;
    const upvotes = Number(paper.upvotes || 0);
    const image = isUsableImageUrl(row.thumbnail) ? row.thumbnail : "";
    const org = row.organization?.fullname || row.organization?.name || "";
    const firstAuthor = Array.isArray(paper.authors) && paper.authors[0]?.name ? paper.authors[0].name : "";
    const rawRepo =
      (typeof paper.githubRepo === "string" && paper.githubRepo.trim()) ||
      (typeof row.githubRepo === "string" && row.githubRepo.trim()) ||
      (String(paper.summary || row.summary || "").match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/)?.[0] ?? "");
    const githubRepo = /^https?:\/\/github\.com\//i.test(rawRepo) ? rawRepo.replace(/\.git$/i, "") : "";
    const githubStars = Number(paper.githubStars || row.githubStars || 0);
    const pwcUrl = `${PAPERS_WITH_CODE_ORIGIN}/search?q_meta=&q_type=&q=${encodeURIComponent(paperId)}`;

    items.push({
      id: `hf-paper:${paperId}`,
      title,
      url,
      arxivId: paperId,
      arxivUrl: `https://arxiv.org/abs/${encodeURIComponent(paperId)}`,
      pwcUrl,
      githubRepo,
      githubStars,
      summary,
      image,
      author: org || firstAuthor || "arXiv",
      sourceId: source.id,
      sourceName: source.name,
      category: "research",
      rubric: githubRepo ? `Paper + Code${org ? ` · ${org}` : ""}` : org ? `Paper · ${org}` : "Daily Paper",
      weight: (source.weight || 1.15) + Math.min(0.25, upvotes / 160) + (githubRepo ? 0.08 : 0),
      publishedAt,
      upvotes,
    });
  }
  return items
    .sort((a, b) => b.upvotes - a.upvotes || b.publishedAt - a.publishedAt)
    .slice(0, source.maxItems || 10);
}

// 解析 Papers with Code 官方 GitHub 组织仓库（若网络受限或触发 API 限流，无缝回退至内置权威仓库目录）
function parsePwcGithubOrgJson(json, source) {
  const byName = new Map();
  for (const preset of PWC_OFFICIAL_REPOSITORIES) {
    byName.set(preset.name.toLowerCase(), { ...preset, updatedAt: 0 });
  }
  if (Array.isArray(json)) {
    for (const r of json) {
      const nm = String(r?.name || "").trim();
      const htmlUrl = String(r?.html_url || "").trim();
      if (!nm || !htmlUrl || r?.archived) continue;
      const key = nm.toLowerCase();
      const prev = byName.get(key);
      byName.set(key, {
        name: nm,
        fullName: String(r.full_name || `paperswithcode/${nm}`),
        url: htmlUrl,
        language: String(r.language || prev?.language || "Python"),
        stars: Math.max(Number(r.stargazers_count) || 0, Number(prev?.stars) || 0),
        summary: stripHtmlToText(r.description || prev?.summary || "Papers with Code open-source repository.", 220),
        updatedAt: Date.parse(r.pushed_at || r.updated_at || "") || 0,
      });
    }
  }
  return [...byName.values()]
    .sort((a, b) => (b.stars || 0) - (a.stars || 0))
    .slice(0, source?.maxItems || 6)
    .map((repo) => ({
      id: `pwc-repo:${repo.name}`,
      title: `${repo.fullName} — ${repo.language}`,
      url: repo.url,
      githubRepo: repo.url,
      githubStars: repo.stars || 0,
      pwcUrl: `${PAPERS_WITH_CODE_ORIGIN}/search?q_meta=&q_type=&q=${encodeURIComponent(repo.name)}`,
      pwcOrgUrl: PAPERS_WITH_CODE_GITHUB_ORG_URL,
      summary: repo.summary,
      image: "",
      author: "paperswithcode",
      sourceId: source?.id || "pwc-github-org",
      sourceName: "Papers with Code · GitHub",
      category: "pwc",
      rubric: `PwC Repo · ★ ${(repo.stars || 0).toLocaleString()}`,
      weight: source?.weight || 1.2,
      publishedAt: repo.updatedAt || Date.now() - 36 * 3600 * 1000,
      upvotes: repo.stars || 0,
    }));
}

// 为每条新闻打上趋势标签，并汇总当下最活跃的迭代主线
// Tag each item with matching AI iteration tracks and synthesize active trends
function classifyTrends(items) {
  const counts = new Map();
  for (const t of TREND_TRACKS) counts.set(t.id, { id: t.id, label: t.label, count: 0 });

  for (const item of items) {
    const corpus = `${item.title} ${item.summary}`;
    const tags = [];
    for (const track of TREND_TRACKS) {
      if (track.pattern.test(corpus)) {
        tags.push({ id: track.id, label: track.label });
        counts.get(track.id).count += 1;
      }
    }
    if (tags.length === 0) {
      const fallbackId = item.category === "research" ? "reasoning" : "industry";
      const fb = TREND_TRACKS.find((t) => t.id === fallbackId);
      if (fb) {
        tags.push({ id: fb.id, label: fb.label });
        counts.get(fb.id).count += 1;
      }
    }
    item.trends = tags.slice(0, 2);
  }

  return Array.from(counts.values())
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);
}

// 综合新鲜度、信源权重、是否有配图做编辑级排序，并限制单源刷屏
// Editorial ranking balancing freshness, source authority, cover imagery, and per-source diversity
function rankAndCurateItems(rawItems, nowMs = Date.now()) {
  const seenUrls = new Set();
  const seenTitles = new Set();
  const deduped = [];

  for (const item of rawItems) {
    const normUrl = String(item.url || "").replace(/\/+$/, "").toLowerCase();
    const normTitle = String(item.title || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
    if (!normUrl || seenUrls.has(normUrl) || (normTitle && seenTitles.has(normTitle))) continue;
    seenUrls.add(normUrl);
    if (normTitle) seenTitles.add(normTitle);

    const ageHours = item.publishedAt > 0 ? Math.max(0, (nowMs - item.publishedAt) / 3600000) : 240;
    // 半衰期约 6 天，让 24-72h 内的重磅发布稳居前排，同时保留本周重磅工程与深度长文
    // ~6-day freshness half-life keeps breaking releases on top while preserving flagship deep dives
    const freshness = 1 / (1 + ageHours / 144);
    const score = freshness * (item.weight || 1);
    deduped.push({ item, score });
  }

  deduped.sort((a, b) => b.score - a.score || b.item.publishedAt - a.item.publishedAt);

  // 单源限额：确保各大前沿实验室、学术论文与独立作者均衡呈现，避免单源霸屏
  // Per-source diversity cap for a balanced global panoramic briefing
  const perSource = new Map();
  const curated = [];
  for (const { item } of deduped) {
    const cap = item.sourceId === "hf-papers" ? 8 : item.sourceId === "pwc-github-org" ? 6 : 2;
    const cur = perSource.get(item.sourceId) || 0;
    if (cur >= cap) continue;
    perSource.set(item.sourceId, cur + 1);
    curated.push({ ...item });
    if (curated.length === 28) break;
  }

  return curated;
}

/* ---- 网络抓取与 og:image 轻量补全 / Network fetcher & og:image enrichment ---- */

// 校验 IP 字符串是否为回环、链路本地、保留段或内网私网地址（含十进制与十六进制 IPv4-mapped IPv6 归一化）
function _isPrivateIpAddress(ipStr) {
  let host = String(ipStr || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);

  let v4Candidate = host;
  if (host.startsWith("::ffff:")) {
    v4Candidate = host.slice(7);
  } else if (/^(?:0+:){5}ffff:/i.test(host)) {
    v4Candidate = host.replace(/^(?:0+:){5}ffff:/i, "");
  }
  const hexMapped = v4Candidate.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    v4Candidate = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }

  const ipv4 = v4Candidate.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const nums = [Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4])];
    if (nums.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return false;
  }

  if (
    host === "::" ||
    host === "::1" ||
    /^(?:0+:){7}0*1?$/.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^ff[0-9a-f]{2}:/i.test(host) ||
    host.startsWith("2001:db8:")
  ) {
    return true;
  }
  return false;
}

// 校验目标 URL 是否为安全的公网 HTTP(S) 地址（拦截本机回环、局域网与私网网段防止 SSRF）
function _isSafePublicHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = (u.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (_isPrivateIpAddress(host)) return false;
    return true;
  } catch {
    return false;
  }
}

// 解析域名并校验全部返回 IP 均为公网地址，返回已绑定的公网 IP 与协议族以彻底阻断 DNS Rebinding TOCTOU
async function _resolvePinnedPublicEndpoint(rawUrl) {
  if (!_isSafePublicHttpUrl(rawUrl)) return null;
  try {
    const net = require("node:net");
    const dns = require("node:dns").promises;
    const u = new URL(String(rawUrl));
    const host = (u.hostname || "").replace(/^\[|\]$/g, "");
    const ipVer = net.isIP(host);
    if (ipVer) {
      if (_isPrivateIpAddress(host)) return null;
      return { address: host, family: ipVer };
    }
    const addrs = await dns.lookup(host, { all: true });
    if (!Array.isArray(addrs) || addrs.length === 0) return null;
    if (!addrs.every((rec) => rec && rec.address && !_isPrivateIpAddress(rec.address))) {
      return null;
    }
    return { address: addrs[0].address, family: addrs[0].family || (addrs[0].address.includes(":") ? 6 : 4) };
  } catch {
    return null;
  }
}

// 使用已通过私网校验的固定公网 IP 建立单跳 HTTP(S) 连接（同时保留原始 Host 与 TLS SNI），杜绝二次解析 DNS 重绑定
function _requestPinnedOnce(targetUrl, pinned, remainingMs, maxBytes) {
  const http = require("node:http");
  const https = require("node:https");
  const zlib = require("node:zlib");
  return new Promise((resolve) => {
    let settled = false;
    // 确保单跳请求在成功、重定向、超时或异常时只触发一次结果回调
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    let u;
    try {
      u = new URL(targetUrl);
    } catch {
      finish(null);
      return;
    }
    const isHttps = u.protocol === "https:";
    const transport = isHttps ? https : http;
    const rawHost = (u.hostname || "").replace(/^\[|\]$/g, "");
    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: rawHost,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: "GET",
        timeout: Math.max(400, remainingMs),
        servername: isHttps && !require("node:net").isIP(rawHost) ? rawHost : undefined,
        lookup: (_h, opts, cb) => {
          if (opts && opts.all) {
            return cb(null, [{ address: pinned.address, family: pinned.family }]);
          }
          return cb(null, pinned.address, pinned.family);
        },
        headers: {
          Host: u.host,
          "User-Agent": "MultiHarnessHub/2.0 (Editorial AI Briefing)",
          Accept: "application/rss+xml, application/atom+xml, application/json, text/html, */*;q=0.8",
          "Accept-Encoding": "gzip, deflate",
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return finish({ status, location: res.headers.location || "", body: "" });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return finish(null);
        }
        const enc = String(res.headers["content-encoding"] || "").toLowerCase();
        let stream = res;
        if (enc === "gzip" || enc === "x-gzip") {
          stream = res.pipe(zlib.createGunzip());
        } else if (enc === "deflate") {
          stream = res.pipe(zlib.createInflate());
        }
        const chunks = [];
        let total = 0;
        stream.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf);
          total += buf.byteLength;
          if (total >= maxBytes) {
            try {
              req.destroy();
            } catch {}
            finish({ status, location: "", body: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8") });
          }
        });
        stream.on("end", () => {
          finish({ status, location: "", body: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8") });
        });
        stream.on("error", () => {
          if (total > 0) {
            finish({ status, location: "", body: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8") });
          } else {
            finish(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

// 带超时、逐跳重定向 DNS 私网拦截与已校验 IP 绑定地安全拉取公网文本内容
async function fetchTextWithTimeout(url, timeoutMs = 6500, maxBytes = 512 * 1024) {
  if (!_isSafePublicHttpUrl(url)) return "";
  const deadline = Date.now() + Math.max(500, timeoutMs);
  let currentUrl = String(url);
  for (let hop = 0; hop < 5; hop++) {
    const rem = deadline - Date.now();
    if (rem <= 0) return "";
    const pinned = await _resolvePinnedPublicEndpoint(currentUrl);
    if (!pinned) return "";
    const hopRes = await _requestPinnedOnce(currentUrl, pinned, rem, maxBytes);
    if (!hopRes) return "";
    if (hopRes.status >= 300 && hopRes.status < 400) {
      if (!hopRes.location) return "";
      try {
        currentUrl = new URL(hopRes.location, currentUrl).toString();
      } catch {
        return "";
      }
      if (!_isSafePublicHttpUrl(currentUrl)) return "";
      continue;
    }
    return hopRes.body || "";
  }
  return "";
}

// 轻量抓取网页前 48KB HTML 头部，提取 `og:image` 或 `twitter:image` 社交分享大图
async function fetchOgImage(articleUrl) {
  const headHtml = await fetchTextWithTimeout(articleUrl, 4000, 48 * 1024);
  if (!headHtml) return "";
  const metaTags = headHtml.match(/<meta\b[^>]{1,1024}>/gi) || [];
  const patterns = [
    /\bproperty=["']og:image(?::secure_url)?["'][^>]*\bcontent=["']([^"']+)["']/i,
    /\bcontent=["']([^"']+)["'][^>]*\bproperty=["']og:image(?::secure_url)?["']/i,
    /\bname=["']twitter:image(?::src)?["'][^>]*\bcontent=["']([^"']+)["']/i,
    /\bcontent=["']([^"']+)["'][^>]*\bname=["']twitter:image(?::src)?["']/i,
  ];
  for (const tag of metaTags) {
    for (const re of patterns) {
      const m = tag.match(re);
      if (m && m[1]) {
        let imgUrl = decodeEntities(m[1]).trim();
        if (imgUrl.startsWith("/")) {
          try {
            imgUrl = new URL(imgUrl, articleUrl).toString();
          } catch {}
        }
        if (isUsableImageUrl(imgUrl)) return imgUrl;
      }
    }
  }
  return "";
}

// 点击“发给 AI 精读”时抓取正文纯文本片段（2.5 秒超时，失败自动降级回 RSS 摘要）
// Fetch clean readable excerpt of an article for AI deep-reading (2.5s timeout, graceful fallback)
async function fetchArticleExcerpt(articleUrl, maxChars = 4200) {
  if (!articleUrl || !/^https?:\/\//i.test(articleUrl)) return "";
  const html = await fetchTextWithTimeout(articleUrl, 2800, 220 * 1024);
  if (!html) return "";
  const mainBlock =
    (html.match(/<article[\s>][\s\S]*?<\/article>/i) ||
      html.match(/<main[\s>][\s\S]*?<\/main>/i) ||
      html.match(/<body[\s>][\s\S]*?<\/body>/i) ||
      [])[0] || html;
  return stripHtmlToText(mainBlock, maxChars, true);
}

// 从本地磁盘读取上一次缓存的每日 AI 简报数据，实现离线或启动首屏秒开
function readDiskCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
      return parsed;
    }
  } catch {}
  return null;
}

// 将最新抓取编排好的每日 AI 简报快照持久化写入本地缓存文件
function writeDiskCache(edition) {
  try {
    atomicWriteTextSync(CACHE_FILE, JSON.stringify(edition), { defaultMode: 0o600 });
  } catch {}
}

// 合并内置高信噪比全球 AI 信源与用户在设置中自定义的 RSS/Atom 订阅源
function buildSourceList(customFeeds = []) {
  const list = [...DEFAULT_SOURCES];
  if (Array.isArray(customFeeds)) {
    for (let i = 0; i < customFeeds.length; i++) {
      const raw = customFeeds[i];
      const url = typeof raw === "string" ? raw.trim() : String(raw?.url || "").trim();
      if (!url.startsWith("http")) continue;
      let host = "Custom Feed";
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {}
      list.push({
        id: `custom-${i}`,
        name: (typeof raw === "object" && raw.name) || host,
        category: (typeof raw === "object" && raw.category) || "voices",
        rubric: (typeof raw === "object" && raw.rubric) || "Custom Feed",
        type: "rss",
        weight: 1.15,
        maxItems: 4,
        url,
      });
    }
  }
  return list;
}

// 抓取信源、补全头图并提炼趋势，交给当前订阅对应的请求决定是否保存。
async function fetchLiveBriefing({ customFeeds = [], previousImageCache = {} } = {}) {
  const sources = buildSourceList(customFeeds);
  const ogCache = { ...previousImageCache };

  const settled = await Promise.allSettled(
    sources.map(async (src) => {
      if (src.type === "pwc-github-org") {
        const body = await fetchTextWithTimeout(src.url, 4500);
        if (!body) return { id: src.id, ok: false, items: [] };
        try {
          return { id: src.id, ok: true, items: parsePwcGithubOrgJson(JSON.parse(body), src) };
        } catch {
          return { id: src.id, ok: true, items: parsePwcGithubOrgJson(null, src) };
        }
      }
      const body = await fetchTextWithTimeout(src.url, 6500);
      if (!body) return { id: src.id, ok: false, items: [] };
      if (src.type === "hf-papers") {
        try {
          const json = JSON.parse(body);
          return { id: src.id, ok: true, items: parseHfPapersJson(json, src) };
        } catch {
          return { id: src.id, ok: false, items: [] };
        }
      }
      return { id: src.id, ok: true, items: parseFeedXml(body, src) };
    })
  );

  const rawItems = [];
  let okSources = 0;
  for (const res of settled) {
    if (res.status === "fulfilled" && res.value.ok) {
      if (res.value.items.length > 0) okSources++;
      rawItems.push(...res.value.items);
    }
  }

  const curated = rankAndCurateItems(rawItems);

  // 为前 10 篇缺少 RSS 配图的重磅文章并行抓取 og:image（命中本地缓存则跳过网络请求）
  // Enrich top 10 imageless flagship articles via lightweight og:image head-fetch (cached by URL)
  const needOg = [];
  for (const item of curated) {
    if (item.image) continue;
    if (item.url in ogCache) {
      item.image = ogCache[item.url] || "";
      continue;
    }
    if (needOg.length < 10) needOg.push(item);
  }

  await Promise.allSettled(
    needOg.map(async (item) => {
      const img = await fetchOgImage(item.url);
      ogCache[item.url] = img;
      if (img) item.image = img;
    })
  );

  // 裁剪 ogCache 体积，只保留最近 120 条 URL 映射 / Cap ogCache entries
  const trimmedOg = {};
  for (const k of Object.keys(ogCache).slice(-120)) trimmedOg[k] = ogCache[k];

  const trends = classifyTrends(curated);

  // 将首篇带高质量大图且权重高的前沿文章排到头版位置 / Promote top illustrated story to Lead Feature
  const leadIdx = curated.findIndex((it) => it.image && it.category !== "research");
  if (leadIdx > 0 && leadIdx < 10) {
    const [lead] = curated.splice(leadIdx, 1);
    curated.unshift(lead);
  }

  return {
    schemaVersion: BRIEFING_SCHEMA_VERSION,
    updatedAt: Date.now(),
    feedsKey: JSON.stringify(customFeeds || []),
    sourceCount: okSources,
    totalSources: sources.length,
    trends,
    items: curated,
    ogCache: trimmedOg,
  };
}

class NewsBriefingService {
  // 初始化每日 AI 情报服务（维护内存快照与并发请求去重锁）
  constructor() {
    this._memoryEdition = null;
    this._inFlight = null;
  }

  // 切换订阅后只复用同一组来源的缓存。无来源标记的历史缓存限默认订阅使用。
  getCachedEdition(customFeeds = []) {
    const key = JSON.stringify(customFeeds || []);
    if (this._inFlight?.key !== key) this._inFlight = null;
    this._memoryEdition ||= readDiskCache();
    return (this._memoryEdition?.feedsKey ?? "[]") === key ? this._memoryEdition : null;
  }

  // 检查缓存简报是否仍在有效期内且自定义订阅源配置未发生变化
  isFresh(edition, customFeeds = []) {
    if (!edition || !edition.updatedAt) return false;
    if (edition.schemaVersion !== BRIEFING_SCHEMA_VERSION) return false;
    if ((edition.feedsKey ?? "[]") !== JSON.stringify(customFeeds || [])) return false;
    return Date.now() - edition.updatedAt < CACHE_TTL_MS;
  }

  // 获取最新一期 AI 简报（未过期直接复用缓存，过期或强制刷新时合并并发请求抓取全网信源）
  async getEdition({ force = false, customFeeds = [] } = {}) {
    const cached = this.getCachedEdition(customFeeds);
    if (!force && this.isFresh(cached, customFeeds)) return cached;

    if (this._inFlight) return this._inFlight.promise;
    const request = { key: JSON.stringify(customFeeds || []) };
    this._inFlight = request;
    request.promise = fetchLiveBriefing({ customFeeds, previousImageCache: cached?.ogCache || {} })
      .then(edition => {
        if (!edition.items.length) return cached || edition;
        if (this._inFlight === request) {
          this._memoryEdition = edition;
          writeDiskCache(edition);
        }
        return edition;
      })
      .finally(() => {
        if (this._inFlight === request) this._inFlight = null;
      });
    return request.promise;
  }
}

module.exports = {
  NewsBriefingService,
  decodeEntities,
  stripHtmlToText,
  isLowSignalNoise,
  parseFeedXml,
  parseHfPapersJson,
  parsePwcGithubOrgJson,
  classifyTrends,
  rankAndCurateItems,
  fetchArticleExcerpt,
  fetchTextWithTimeout,
};
