// 筛除内部文件并生成会话的物料名称与目录分组
"use strict";

const path = require("node:path");
const { normalizePath, isTooBroadDir, isStrictSubpath } = require("./workspacePaths");

// 过滤掉运行日志、临时缓存、内置 skill 文档等噪音文件，保留真正的用户代码与产物
// Exclude runtime logs, temp scratch, and built-in docs so only user code/artifacts surface
function isNoiseFilePath(filePath, isWrite = false) {
  if (!filePath) return true;
  const p = filePath.replace(/\\/g, "/");
  if (!p.startsWith("/") && !/^[a-zA-Z]:\//.test(p)) return true;

  if (
    p.includes("/.system_generated/") ||
    p.includes("/.user_uploaded/") ||
    p.includes("/.gemini/antigravity/builtin/") ||
    p.includes("/.gemini/antigravity/scratch/") ||
    p.includes("/.codex/memories/") ||
    p.includes("/.Trash/") ||
    p.startsWith("/tmp/") ||
    p.startsWith("/private/tmp/") ||
    p.startsWith("/var/") ||
    p.startsWith("/private/var/")
  ) {
    return true;
  }
  if (/\/\.gemini\/antigravity\/brain\/[^/]+\/scratch\//.test(p)) return true;
  if (/\/\.claude\/projects\/[^/]+\/memory\//.test(p)) return true;

  // 过滤构建产物目录、第三方依赖与旧版镜像导出副本，杜绝在 Session Files 中与权威源码重复出现
  if (
    /\/(?:node_modules|dist|\.vscode-test|\.git)\//.test(p) ||
    /\/rust\/target\//.test(p) ||
    /\/target\/(?:debug|release|aarch64-[^/]+|x86_64-[^/]+)\//.test(p) ||
    /\/orca-plugin-bundle\//.test(p) ||
    /\/orca-plugin\/(?:main\.mjs|orca-plugin\.json|mcp\/|media\/|native\/|themes\/|terminal\/|assets\/|panel\/orcaPrismClient\.js|panel\/orcaCatalog\.js)/.test(
      p
    )
  ) {
    return true;
  }

  const base = path.basename(p);
  if (
    !base ||
    base.startsWith(".") ||
    base.includes(".resolved") ||
    base.endsWith(".metadata.json") ||
    base.endsWith(".log") ||
    base.endsWith(".vsix") ||
    base.endsWith(".sqlite") ||
    base.endsWith(".sqlite-wal") ||
    base.endsWith(".sqlite-shm") ||
    base.endsWith(".db") ||
    base.endsWith(".lock")
  ) {
    return true;
  }

  // 只读浏览时额外屏蔽第三方插件源码和应用包内部文件
  // When collecting read-only references, skip third-party extension bundles and app internals
  if (!isWrite) {
    if (
      p.includes("/.vscode/extensions/") ||
      p.includes("/.gemini/config/plugins/") ||
      p.startsWith("/Applications/") ||
      p.includes("/Library/Application Support/Code/logs/")
    ) {
      return true;
    }
  }
  return false;
}

const SIGNIFICANT_SUBDIRS = new Set([
  "src",
  "scripts",
  "media",
  "test",
  "tests",
  "docs",
  "User",
  "labs",
  "vault",
  "core",
  "providers",
  "services",
  "themes",
]);

const WORKFLOW_NOISE_TOKENS = new Set([
  "wf",
  "workflow",
  "workflows",
  "script",
  "scripts",
  "design",
  "review",
  "check",
  "verify",
  "fix",
  "test",
  "tests",
  "implement",
  "understand",
  "restore",
  "close",
  "gaps",
  "round2",
  "round3",
  "v1",
  "v2",
  "v3",
  "real",
  "pure",
  "branch",
  "final",
  "draft",
  "temp",
  "tmp",
  "new",
  "update",
  "edit",
  "build",
  "run",
  "code",
  "all",
]);

// 判断文件是否属于 Harness 内部会话产物目录（如 Claude workflows 或 Antigravity brain）
// Classify whether a file lives inside an internal harness artifact directory
function isInternalSessionArtifact(filePath) {
  if (!filePath) return "";
  const p = filePath.replace(/\\/g, "/");
  if (/\/\.claude\/projects\/[^/]+\/[^/]+\/workflows\//.test(p)) return "workflow";
  if (/\/\.gemini\/antigravity\/brain\/[^/]+\//.test(p)) return "artifact";
  return "";
}

// 在一组真实文件路径中定位最具代表性的深层公共根目录
// Locate the deepest directory covering the dominant majority of real session files
function findDominantDirectory(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return "";
  if (paths.length === 1) {
    const d = normalizePath(path.dirname(paths[0]));
    return d && !isTooBroadDir(d) ? d : "";
  }

  const counts = new Map();
  for (const fullPath of paths) {
    let cur = normalizePath(path.dirname(fullPath));
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (!isTooBroadDir(cur)) {
        counts.set(cur, (counts.get(cur) || 0) + 1);
      }
      const parent = normalizePath(path.dirname(cur));
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  if (counts.size === 0) return "";

  let maxCount = 0;
  for (const c of counts.values()) {
    if (c > maxCount) maxCount = c;
  }
  const minMajority = Math.max(2, Math.ceil(paths.length * 0.5));
  if (maxCount < minMajority) return "";

  // 允许少量外部配置文件存在时仍下钻到真正的主项目目录（如 27/28 -> multi-harness-hub）
  // Allow descending past a couple of stray sibling files into the true target folder
  const descendThreshold = Math.max(minMajority, Math.ceil(maxCount * 0.78));
  let bestDir = "";
  let bestDepth = -1;
  let bestCount = -1;

  for (const [dir, count] of counts.entries()) {
    if (count < descendThreshold) continue;
    const depth = dir.replace(/\\/g, "/").split("/").filter(Boolean).length;
    if (
      depth > bestDepth ||
      (depth === bestDepth && count > bestCount) ||
      (depth === bestDepth && count === bestCount && dir.length < bestDir.length)
    ) {
      bestDir = dir;
      bestDepth = depth;
      bestCount = count;
    }
  }
  return bestDir;
}

// 当主目录与父级项目相同时，提炼本次对话实际涉及的子模块路径（如 vault · labs/day01_transformer）
// When dominant root equals parent projectPath, summarize touched subdirs to avoid repeating project name
function summarizeSubdirsUnderBase(paths, baseDir) {
  const normBase = normalizePath(baseDir);
  if (!normBase) return "";

  const buckets = new Map();
  let subdirFileTotal = 0;

  for (const fullPath of paths) {
    const dir = normalizePath(path.dirname(fullPath));
    if (dir !== normBase && !dir.startsWith(normBase + path.sep)) continue;
    const rel = path.relative(normBase, dir).replace(/\\/g, "/");
    if (!rel || rel === "." || rel.startsWith("..")) continue;
    const top = rel.split("/")[0];
    if (!buckets.has(top)) buckets.set(top, []);
    buckets.get(top).push(rel.split("/"));
    subdirFileTotal++;
  }

  if (buckets.size === 0 || buckets.size > 3 || subdirFileTotal < Math.ceil(paths.length * 0.5)) {
    return "";
  }

  const summaries = [];
  for (const [top, segLists] of buckets.entries()) {
    let common = segLists[0].slice();
    for (let i = 1; i < segLists.length; i++) {
      const next = segLists[i];
      let j = 0;
      while (j < common.length && j < next.length && common[j] === next[j]) j++;
      common = common.slice(0, j);
    }
    summaries.push({
      label: common.length > 0 ? common.join("/") : top,
      count: segLists.length,
    });
  }

  summaries.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const allJoined = summaries.map((s) => s.label).join(" · ");
  if (summaries.length <= 2 || allJoined.length <= 32) {
    return allJoined;
  }
  return `${summaries[0].label} · ${summaries[1].label}…`;
}

// 从内部工作流/产物文件名提炼核心主题词（去掉随机 hash 与通用动词）
// Extract dominant topic label from internal workflow script / artifact filenames
function summarizeInternalFiles(files, isAllWorkflows) {
  // 剥离内部工作流或临时产物文件名中的随机哈希后缀，提炼可读短词干
  const cleanStem = (name) => {
    const base = path.basename(name, path.extname(name));
    return base
      .replace(/-wf_[0-9a-f-]+$/i, "")
      .replace(/_[0-9a-f]{6,}$/i, "")
      .trim();
  };

  const stems = files.map((f) => cleanStem(f.name)).filter(Boolean);
  const tokenDocs = new Map();
  const tokenStarts = new Map();

  for (const stem of stems) {
    const rawTokens = stem
      .toLowerCase()
      .split(/[-_\s.]+/)
      .filter((t) => t.length >= 2 && !WORKFLOW_NOISE_TOKENS.has(t) && !/^\d+$/.test(t));
    const unique = new Set(rawTokens);
    for (const tok of unique) {
      tokenDocs.set(tok, (tokenDocs.get(tok) || 0) + 1);
    }
    if (rawTokens[0]) {
      tokenStarts.set(rawTokens[0], (tokenStarts.get(rawTokens[0]) || 0) + 1);
    }
  }

  let bestTok = "";
  let bestCount = 0;
  let bestStarts = 0;
  for (const [tok, cnt] of tokenDocs.entries()) {
    const starts = tokenStarts.get(tok) || 0;
    if (
      cnt > bestCount ||
      (cnt === bestCount && starts > bestStarts) ||
      (cnt === bestCount && starts === bestStarts && tok.length > bestTok.length)
    ) {
      bestTok = tok;
      bestCount = cnt;
      bestStarts = starts;
    }
  }

  const threshold = Math.max(2, Math.ceil(files.length * 0.5));
  if (bestTok && bestCount >= threshold) {
    return isAllWorkflows ? `${bestTok} · workflows` : `${bestTok} · artifacts`;
  }

  const displayItems = isAllWorkflows ? stems : files.map((f) => f.name);
  const uniqueNames = Array.from(new Set(displayItems)).filter(Boolean);
  if (uniqueNames.length === 0) return files[0]?.name || "";
  if (uniqueNames.length <= 2) return uniqueNames.join(" · ");
  return `${uniqueNames[0]} · ${uniqueNames[1]}…`;
}

// 为对话下的文件入口生成贴合原对话内容的真实指代名称（不再统一显示“代码与文件”）
// Derive a concrete label describing what this session's files actually refer to
function deriveSessionFilesLabel(files, projectPath = "") {
  if (!Array.isArray(files) || files.length === 0) {
    return { label: "", rootPath: "" };
  }
  if (files.length === 1) {
    return {
      label: files[0].name,
      rootPath: normalizePath(files[0].isDir ? files[0].path : path.dirname(files[0].path)),
    };
  }

  const realFiles = [];
  let workflowCount = 0;
  for (const f of files) {
    const kind = isInternalSessionArtifact(f.path);
    if (!kind) realFiles.push(f);
    else if (kind === "workflow") workflowCount++;
  }

  const normProj = normalizePath(projectPath);

  if (realFiles.length > 0) {
    const realPaths = realFiles.map((f) => f.path);
    // 跨项目引用不授予共同上级的浏览权，也不能把它用作新文件的默认位置。
    const inside = normProj && realPaths.filter(p => p === normProj || isStrictSubpath(normProj, p));
    if (inside.length && inside.length < realPaths.length) {
      return { label: path.basename(normProj), rootPath: normProj };
    }
    const dominantRoot = findDominantDirectory(realPaths);

    if (dominantRoot) {
      if (normProj && dominantRoot === normProj) {
        const subSummary = summarizeSubdirsUnderBase(realPaths, dominantRoot);
        if (subSummary) return { label: subSummary, rootPath: dominantRoot };
        if (realFiles.length <= 2) {
          return { label: realFiles.map((f) => f.name).join(" · "), rootPath: dominantRoot };
        }
        return { label: path.basename(dominantRoot), rootPath: dominantRoot };
      }

      if (normProj && dominantRoot.startsWith(normProj + path.sep)) {
        const rel = path.relative(normProj, dominantRoot).replace(/\\/g, "/");
        if (rel) return { label: rel, rootPath: dominantRoot };
      }

      return { label: path.basename(dominantRoot) || dominantRoot, rootPath: dominantRoot };
    }

    if (realFiles.length <= 2) {
      return { label: realFiles.map((f) => f.name).join(" · "), rootPath: "" };
    }

    // 零散跨目录文件：按所在目录聚合取前 2 个真实目录名 / Scattered files: top 2 folder names
    const dirCounts = new Map();
    for (const f of realFiles) {
      const dir = normalizePath(path.dirname(f.path));
      const base = path.basename(dir) || f.name;
      dirCounts.set(base, (dirCounts.get(base) || 0) + 1);
    }
    const ranked = Array.from(dirCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (ranked.length === 1) {
      return { label: ranked[0][0], rootPath: normalizePath(path.dirname(realFiles[0].path)) };
    }
    const head = `${ranked[0][0]} · ${ranked[1][0]}`;
    return { label: ranked.length > 2 ? `${head}…` : head, rootPath: "" };
  }

  return {
    label: summarizeInternalFiles(files, workflowCount === files.length),
    rootPath: normalizePath(path.dirname(files[0].path)),
  };
}

// 计算文件相对于会话主导工程目录的分组显示标签（如 `src/services` 或 `Artifacts`）
function computeFileGroup(fullPath, basePath) {
  const dir = path.dirname(fullPath);
  if (basePath && (dir === basePath || dir.startsWith(basePath + path.sep))) {
    return path.relative(basePath, dir).replace(/\\/g, "/") || "";
  }
  if (/\/\.gemini\/antigravity\/brain\/[^/]+$/.test(dir.replace(/\\/g, "/"))) {
    return "Artifacts";
  }
  const segs = dir.split(/[\\/]/).filter(Boolean);
  if (segs.length >= 2) {
    const tail = segs.slice(-2);
    return SIGNIFICANT_SUBDIRS.has(tail[1]) ? tail.join("/") : tail[1];
  }
  return segs[0] || "";
}

// 手动关联在首次编辑后仍然有效。自动枚举的子项继承目录标记，但没有单独关联。
function isExplicitSessionLink(entry) {
  return entry?.kind !== "disk" && (entry?.linked === true || entry?.kind === "linked");
}

// 对一组会话文件执行：1) 规范路径归一化去重；2) 同项目内权威源码优先吸收外部镜像副本；3) 多级父目录智能消歧，确保任意两条文件绝不出现相同显示名
function disambiguateSessionFileEntries(rawEntries, projectPath = "") {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
  const normProj = normalizePath(projectPath);
  const projKey = normProj ? normProj.toLowerCase() : "";

  // 1) 按规范路径去重（保留 edited > linked > read 优先级）
  const rankKind = (k) => (k === "edited" ? 3 : k === "linked" ? 2 : 1);
  const byPathKey = new Map();
  for (const item of rawEntries) {
    if (!item || !item.path) continue;
    const normP = normalizePath(item.path);
    if (!normP) continue;
    const pKey = process.platform === "linux" ? normP : normP.toLowerCase();
    const prev = byPathKey.get(pKey);
    if (!prev || rankKind(item.kind) > rankKind(prev.kind) || (item.linked && !prev.linked)) {
      byPathKey.set(pKey, {
        ...item,
        path: normP,
        baseName: path.basename(normP),
      });
    }
  }

  let deduped = [...byPathKey.values()];

  // 2) 当会话已有项目内的权威文件（如 `multi-harness-hub/README.md` 或 `orca/prism/orcaPrismClient.js`）时，
  //    自动折叠项目外同名导出镜像副本（保留显式 linked 项），消除跨仓发布时 `README.md` / `package.json` 重复刷屏
  if (projKey) {
    const inProjBaseNames = new Set();
    for (const it of deduped) {
      const low = it.path.toLowerCase();
      if (low === projKey || low.startsWith(projKey + path.sep)) {
        inProjBaseNames.add(it.baseName.toLowerCase());
      }
    }
    if (inProjBaseNames.size > 0) {
      deduped = deduped.filter((it) => {
        if (it.linked) return true;
        const low = it.path.toLowerCase();
        const inProj = low === projKey || low.startsWith(projKey + path.sep);
        if (inProj) return true;
        if (isInternalSessionArtifact(it.path)) return true;
        return !inProjBaseNames.has(it.baseName.toLowerCase());
      });
    }
  }

  // 3) 多级路径智能消歧（如 `mhh-engine/src/lib.rs` vs `mhh-napi/src/lib.rs`、`rust/Cargo.toml` vs `mhh-daemon/Cargo.toml`）
  const GENERIC_MID_SEGMENTS = new Set(["src", "lib", "app", "crates", "packages", "panel", "host", "prism"]);
  const byBase = new Map();
  for (const it of deduped) {
    const k = it.baseName.toLowerCase();
    if (!byBase.has(k)) byBase.set(k, []);
    byBase.get(k).push(it);
  }

  for (const group of byBase.values()) {
    if (group.length <= 1) {
      group[0].name = group[0].baseName;
      delete group[0].baseName;
      continue;
    }
    // 提取每个文件的祖先目录段数组
    const segsByItem = group.map((it) => {
      const relSource =
        normProj && isStrictSubpath(normProj, it.path)
          ? path.relative(normProj, path.dirname(it.path))
          : path.dirname(it.path);
      return relSource.split(/[\\/]/).filter((s) => s && s !== ".");
    });

    // 先选最具区分度的首个非通用父目录段（例如跳过共有的 `src` 直接取 `mhh-engine/lib.rs` vs `mhh-napi/lib.rs`）
    const buildCandidateAtDepth = (segs, depth) => {
      if (!segs.length) return "";
      if (depth === 1) {
        for (let idx = segs.length - 1; idx >= 0; idx--) {
          if (!GENERIC_MID_SEGMENTS.has(segs[idx].toLowerCase())) {
            return segs[idx];
          }
        }
        return segs[segs.length - 1];
      }
      const slice = segs.slice(Math.max(0, segs.length - depth));
      return slice.join("/");
    };

    const maxSegLen = Math.max(1, ...segsByItem.map((s) => s.length));
    let chosenLabels = group.map((it, i) => {
      const p = buildCandidateAtDepth(segsByItem[i], 1);
      return p ? `${p}/${it.baseName}` : it.baseName;
    });

    for (let depth = 2; depth <= maxSegLen + 1; depth++) {
      const counts = new Map();
      for (const lbl of chosenLabels) counts.set(lbl.toLowerCase(), (counts.get(lbl.toLowerCase()) || 0) + 1);
      const hasCollision = [...counts.values()].some((c) => c > 1);
      if (!hasCollision) break;
      chosenLabels = group.map((it, i) => {
        const cur = chosenLabels[i];
        if ((counts.get(cur.toLowerCase()) || 0) <= 1) return cur;
        const p = buildCandidateAtDepth(segsByItem[i], depth);
        return p ? `${p}/${it.baseName}` : it.baseName;
      });
    }

    for (let i = 0; i < group.length; i++) {
      group[i].name = chosenLabels[i];
      delete group[i].baseName;
    }
  }

  return deduped;
}

// 优先展示本对话创建/修改过的文件；若只有阅读记录则退回展示读取过的文件
// Prefer files created or modified by the session; fall back to read files for Q&A walkthroughs
function buildSessionFileEntries(editedSet, readSet, projectPath, limit = 60, linked = null) {
  const source = editedSet.size > 0 ? editedSet : readSet;
  // 手动关联与日志读写是两种独立事实，同一个路径只展示一次。
  const allPaths = linked?.size ? [...new Set([...source, ...linked])] : Array.from(source);
  const realPaths = allPaths.filter((p) => !isInternalSessionArtifact(p));
  const groupBase = findDominantDirectory(realPaths) || normalizePath(projectPath);

  const rawEntries = [];
  for (const fullPath of allPaths) {
    const name = path.basename(fullPath);
    const ext = path.extname(name).replace(/^\./, "").toLowerCase();
    rawEntries.push({
      name,
      path: fullPath,
      ext,
      kind: editedSet.has(fullPath) ? "edited" : readSet.has(fullPath) ? "read" : "linked",
      ...(linked?.has(fullPath) ? { linked: true } : {}),
      group: computeFileGroup(fullPath, groupBase),
    });
  }
  const entries = disambiguateSessionFileEntries(rawEntries, groupBase || projectPath);
  entries.sort((a, b) => {
    const g = a.group.localeCompare(b.group, undefined, { numeric: true, sensitivity: "base" });
    return g !== 0 ? g : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
  // 只限制阅读记录，避免排序把产出目录或手动关联的文件挤掉。
  return entries.filter((entry, index) => entry.kind === "edited" || index < limit || entry.linked);
}

// 识别本地文件是否为学术论文 / 文献手稿（PDF / LaTeX / BibTeX / ArXiv 编号文档等），以便将其精读与分析统一定向至固定精读会话
// Detect whether a local file is an academic paper or literature document so paper analyses reuse the single Deep-Read session
const REPO_DOC_NAMES = new Set([
  "readme.md",
  "agents.md",
  "claude.md",
  "gemini.md",
  "shared_memory.md",
  "changelog.md",
  "contributing.md",
  "license.md",
  "skill.md",
]);

// 判断文件路径是否为学术论文或文献文档（PDF / TeX / Bib / ArXiv 编号文稿），以便自动路由至精读会话
function isPaperDocumentPath(filePath = "") {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  const base = path.basename(norm);
  const lowerBase = base.toLowerCase();
  if (REPO_DOC_NAMES.has(lowerBase)) return false;
  const ext = path.extname(lowerBase);
  if (ext === ".pdf" || ext === ".tex" || ext === ".bib" || ext === ".epub" || ext === ".djvu") {
    return true;
  }
  if (ext === ".md" || ext === ".mdx" || ext === ".txt" || ext === ".html") {
    if (/\b\d{4}\.\d{4,5}(?:v\d+)?\b/i.test(norm)) return true;
    if (/\u8bba\u6587|\u6587\u732e|\u7cbe\u8bfb/.test(norm)) return true;
    if (/(?:^|[/\\._\s-])(?:paper|papers|arxiv|preprint|literature|manuscript)(?:$|[/\\._\s-])/i.test(norm)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  isExplicitSessionLink,
  isInternalSessionArtifact,
  isNoiseFilePath,
  deriveSessionFilesLabel,
  disambiguateSessionFileEntries,
  buildSessionFileEntries,
  isPaperDocumentPath,
};
