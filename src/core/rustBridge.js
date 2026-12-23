/**
 * [ZH] Rust 原生核心引擎极薄胶水层（双模驱动：`mhh_napi.node` 进程内零序列化加速 + `mhh-core` Unix Domain Socket 跨 IDE 共享守护进程）
 * [EN] Thin JS host bridge for Multi-Harness Hub's Rust engine:
 *   - Phase 2 (In-Process Hot-Path N-API): loads Universal Binary `mhh_napi.node` with automatic JS fallback on unsupported platforms.
 *   - Phase 1 (Shared Multi-IDE Daemon): ensures a single ultra-low-memory (~1.7–6 MB RSS) `mhh-core` Rust daemon on `~/.multi-harness-hub/run/mhh-core.sock` shared simultaneously by VS Code, Orca, and the 42-tool MCP server.
 */
"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { HOME } = require("./workspacePaths");

let _addonAttempted = false;
let _nativeAddon = null;
let _nativeAddonPath = "";
const _daemonEnsureBySocket = new Map();
const _flockProbeMemo = new Map();
const _materializedBinMemo = new Map();

function isRustDisabledByEnv() {
  return process.env.MHH_DISABLE_RUST === "1";
}

function platformFolderCandidates() {
  if (process.platform === "darwin") {
    return ["darwin-universal", `darwin-${process.arch}`];
  }
  return [`${process.platform}-${process.arch}`];
}

function candidateNativeRoots(searchRoot = "", baseHome = HOME) {
  const roots = [];
  if (searchRoot) roots.push(path.join(searchRoot, "native"));
  // 1) VS Code extension & repo root (`src/core/rustBridge.js` -> `../../native`)
  roots.push(path.resolve(__dirname, "..", "..", "native"));
  // 2) Orca bundled `main.mjs` (`__dirname` === `orca-plugin/`)
  roots.push(path.resolve(__dirname, "native"));
  // 3) Orca bundled `mcp/hubMcpServer.cjs` (`__dirname` === `orca-plugin/mcp/`)
  roots.push(path.resolve(__dirname, "..", "native"));
  // 4) Standalone user runtime (`~/.multi-harness-hub/bin`)
  if (baseHome) {
    roots.push(path.join(baseHome, ".multi-harness-hub", "bin"));
  }
  return [...new Set(roots)];
}

function resolvePackagedBinary(fileName, { searchRoot = "", baseHome = HOME } = {}) {
  const folders = platformFolderCandidates();
  for (const root of candidateNativeRoots(searchRoot, baseHome)) {
    for (const folder of folders) {
      const cand = path.join(root, folder, fileName);
      if (fs.existsSync(cand)) return cand;
    }
    const flatCand = path.join(root, fileName);
    if (fs.existsSync(flatCand)) return flatCand;
  }
  return "";
}

function loadNativeAddon(options = {}) {
  if (isRustDisabledByEnv()) return null;
  if (_addonAttempted && !options.forceReload) return _nativeAddon;
  _addonAttempted = true;
  const addonFile = resolvePackagedBinary("mhh_napi.node", options);
  if (!addonFile) {
    _nativeAddon = null;
    _nativeAddonPath = "";
    return null;
  }
  try {
    const dynRequire = require;
    _nativeAddon = dynRequire(addonFile);
    _nativeAddonPath = addonFile;
    return _nativeAddon;
  } catch {
    _nativeAddon = null;
    _nativeAddonPath = "";
    return null;
  }
}

function isNativeRustLoaded() {
  return Boolean(loadNativeAddon());
}

function getNativeEngineInfo() {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.engineInfoJson !== "function") return null;
  try {
    return JSON.parse(addon.engineInfoJson());
  } catch {
    return null;
  }
}

function readTailUtf8(filePath, maxBytes = 32 * 1024) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.readTailUtf8 !== "function") return null;
  try {
    return addon.readTailUtf8(String(filePath || ""), Number(maxBytes) || 0);
  } catch {
    return null;
  }
}

function readHeadTailUtf8(filePath, headBytes = 36 * 1024, tailBytes = 64 * 1024, wholeLimit) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.readHeadTailUtf8Json !== "function") return undefined;
  const limit =
    wholeLimit === undefined ? headBytes + Math.max(0, tailBytes) : Number(wholeLimit) || 0;
  try {
    const raw = addon.readHeadTailUtf8Json(
      String(filePath || ""),
      Number(headBytes) || 0,
      Number(tailBytes) || 0,
      limit
    );
    return raw ? JSON.parse(raw) : null;
  } catch {
    return undefined;
  }
}

function collectSubagentPrefixes(baseHome = HOME) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.collectSubagentPrefixesJson !== "function") return null;
  try {
    const raw = addon.collectSubagentPrefixesJson(String(baseHome || HOME));
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodeAntigravityDbSteps(dbPath, options = {}) {
  const target = String(dbPath || "").trim();
  if (!target) return null;
  const addon = loadNativeAddon(options);
  if (addon && typeof addon.decodeAntigravityDbStepsJson === "function") {
    try {
      const raw = addon.decodeAntigravityDbStepsJson(target);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  const baseHome = options.baseHome || HOME;
  if (isLiveDaemonSocketReady(baseHome)) {
    const rpcHit = queryRustDaemonSync("decode_agy_db", { path: target }, { baseHome, autoBoot: false, timeoutMs: 1400 });
    return Array.isArray(rpcHit) ? rpcHit : null;
  }
  return null;
}

function diffLineArrays(oldLines, newLines, startLineOld = 1, startLineNew = 1) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.diffLineArraysJson !== "function") return null;
  try {
    const payload = JSON.stringify({
      oldLines: Array.isArray(oldLines) ? oldLines : [],
      newLines: Array.isArray(newLines) ? newLines : [],
      startLineOld: Number(startLineOld) || 1,
      startLineNew: Number(startLineNew) || 1,
    });
    const raw = addon.diffLineArraysJson(payload);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function extractZipXmlEntries(filePath) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.extractZipXmlJson !== "function") return null;
  try {
    const raw = addon.extractZipXmlJson(String(filePath || ""));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function extractZipXmlEntriesFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  const addon = loadNativeAddon();
  if (!addon || typeof addon.extractZipXmlBufferJson !== "function") return null;
  try {
    const raw = addon.extractZipXmlBufferJson(buf);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function hydrateTruncatedAgySteps(fullPath, maxBytes = 4 * 1024 * 1024, wantedIndices = [], options = {}) {
  const target = String(fullPath || "").trim();
  if (!target || !Array.isArray(wantedIndices) || wantedIndices.length === 0) return null;
  const addon = loadNativeAddon(options);
  if (addon && typeof addon.hydrateAgyFullStepsJson === "function") {
    try {
      const raw = addon.hydrateAgyFullStepsJson(target, Number(maxBytes) || 4 * 1024 * 1024, JSON.stringify(wantedIndices));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  const baseHome = options.baseHome || HOME;
  if (isLiveDaemonSocketReady(baseHome)) {
    const rpcHit = queryRustDaemonSync(
      "hydrate_agy_full_steps",
      { path: target, maxBytes: Number(maxBytes) || 4 * 1024 * 1024, wantedIndices },
      { baseHome, autoBoot: false, timeoutMs: 1200 }
    );
    return rpcHit && typeof rpcHit === "object" ? rpcHit : null;
  }
  return null;
}

function parseCliStreamLineNative(line) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.parseCliStreamLineJson !== "function") return null;
  try {
    const raw = addon.parseCliStreamLineJson(String(line || ""));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readLiveTurnStateNative(requestId, baseHome = HOME) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.readLiveTurnStateJson !== "function") return undefined;
  try {
    const raw = addon.readLiveTurnStateJson(String(requestId || ""), String(baseHome || HOME));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return undefined;
  }
}

function listLiveTurnStatesNative(baseHome = HOME, includeRecentDoneMs = 180_000) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.listLiveTurnStatesJson !== "function") return undefined;
  try {
    const raw = addon.listLiveTurnStatesJson(String(baseHome || HOME), Math.max(0, Number(includeRecentDoneMs) || 0));
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function findLiveTurnStateNative({ requestId = "", sessionKey = "", baseHome = HOME } = {}) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.findLiveTurnStateJson !== "function") return undefined;
  try {
    const raw = addon.findLiveTurnStateJson(
      String(requestId || ""),
      String(sessionKey || ""),
      String(baseHome || HOME)
    );
    return raw ? JSON.parse(raw) : null;
  } catch {
    return undefined;
  }
}

function ecosystemFsPulse(baseHome = HOME) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.ecosystemFsPulse !== "function") return "";
  try {
    return String(addon.ecosystemFsPulse(String(baseHome || HOME)) || "");
  } catch {
    return "";
  }
}

function inspectAgyDbFirstUserTurn(dbPath) {
  const addon = loadNativeAddon();
  if (!addon || typeof addon.inspectAgyDbFirstUserTurn !== "function") return "";
  try {
    return String(addon.inspectAgyDbFirstUserTurn(String(dbPath || "")) || "");
  } catch {
    return "";
  }
}

function readOrcaDomainSessions(baseHome = HOME) {
  const addon = loadNativeAddon({ baseHome });
  if (!addon || typeof addon.readOrcaDomainSessionsJson !== "function") return [];
  try {
    const raw = addon.readOrcaDomainSessionsJson(String(baseHome || HOME));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readOrcaDomainSessionTurns(baseHome = HOME, sessionId = "") {
  const addon = loadNativeAddon({ baseHome });
  if (addon && typeof addon.readOrcaDomainSessionTurnsJson === "function") {
    try {
      const raw = addon.readOrcaDomainSessionTurnsJson(String(baseHome || HOME), String(sessionId || ""));
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  if (isLiveDaemonSocketReady(baseHome)) {
    const rpcHit = queryRustDaemonSync(
      "read_orca_domain_turns",
      { baseHome: String(baseHome || HOME), sessionId: String(sessionId || "") },
      { baseHome, autoBoot: false, timeoutMs: 1200 }
    );
    return Array.isArray(rpcHit) ? rpcHit : [];
  }
  return [];
}

function reconcileEcosystemDatabases(payload = {}) {
  const addon = loadNativeAddon({ baseHome: payload.baseHome || HOME });
  if (!addon || typeof addon.reconcileEcosystemDbsJson !== "function") return { ok: false };
  try {
    const raw = addon.reconcileEcosystemDbsJson(JSON.stringify(payload || {}));
    return raw ? JSON.parse(raw) : { ok: false };
  } catch {
    return { ok: false };
  }
}

function jsFallbackOmniSearch(payload = {}) {
  const started = Date.now();
  const qRaw = String(payload.query || "").trim();
  const qLow = qRaw.toLowerCase();
  const reqDomain = String(payload.domain || "all").toLowerCase();
  const limit = Math.min(100, Math.max(5, Number(payload.limit) || 36));
  const items = [];
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];

  if (reqDomain === "all" || reqDomain === "memory") {
    for (const p of projects) {
      if (!p?.path) continue;
      for (const rel of ["SHARED_MEMORY.md", "CONTEXT.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
        const fp = path.join(p.path, rel);
        if (!fs.existsSync(fp)) continue;
        try {
          const txt = fs.readFileSync(fp, "utf8");
          const lines = txt.split(/\r?\n/);
          let bestIdx = 0;
          let matched = !qLow;
          if (qLow) {
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(qLow)) {
                bestIdx = i;
                matched = true;
                break;
              }
            }
          }
          if (matched) {
            items.push({
              id: `mem:${fp}:${bestIdx + 1}`,
              domain: "memory",
              score: qLow ? 82 : 70,
              title: `${p.name || path.basename(p.path)} · ${rel}`,
              subtitle: `${p.name || path.basename(p.path)} · L${bestIdx + 1}`,
              badge: "MEMORY",
              projectName: p.name || path.basename(p.path),
              projectPath: p.path,
              filePath: fp,
              line: bestIdx + 1,
              snippet: String(lines[bestIdx] || "").slice(0, 150),
              previewLines: lines.slice(Math.max(0, bestIdx - 2), bestIdx + 3).map((t, k) => ({
                line: Math.max(0, bestIdx - 2) + k + 1,
                text: String(t || "").slice(0, 160),
                isMatch: Math.max(0, bestIdx - 2) + k === bestIdx,
              })),
            });
          }
        } catch {}
      }
    }
  }

  if (reqDomain === "all" || reqDomain === "sessions") {
    for (const s of sessions) {
      if (!s?.id) continue;
      const hay = `${s.title || ""} ${s.summary || ""} ${s.projectName || ""}`.toLowerCase();
      if (!qLow || hay.includes(qLow)) {
        items.push({
          id: `sess:${s.harness || "antigravity"}:${s.id}`,
          domain: "sessions",
          score: qLow && String(s.title || "").toLowerCase().includes(qLow) ? 95 : 75,
          title: String(s.title || s.id).slice(0, 96),
          subtitle: `${s.projectName || "Standalone"} · ${String(s.harness || "antigravity").toUpperCase()}`,
          badge: String(s.harness || "antigravity").toUpperCase(),
          harness: s.harness || "antigravity",
          projectName: s.projectName || "Standalone",
          projectPath: s.projectPath || "",
          filePath: s.filePath || "",
          sessionId: s.id,
          line: 1,
          snippet: String(s.summary || s.title || "").slice(0, 150),
          previewLines: [
            { line: 1, text: String(s.title || ""), isMatch: true },
            { line: 2, text: String(s.summary || ""), isMatch: false },
          ],
        });
      }
    }
  }

  items.sort((a, b) => b.score - a.score);
  return {
    ok: true,
    engine: "js-fallback",
    query: qRaw,
    domain: reqDomain,
    elapsedMs: Date.now() - started,
    totalMatched: items.length,
    counts: {
      all: items.length,
      sessions: items.filter((x) => x.domain === "sessions").length,
      memory: items.filter((x) => x.domain === "memory").length,
      files: items.filter((x) => x.domain === "files").length,
      evolution: items.filter((x) => x.domain === "evolution").length,
    },
    items: items.slice(0, limit),
  };
}

function normalizeRequestedOmniDomain(dom) {
  const d = String(dom || "all").trim().toLowerCase();
  if (d === "code" || d === "file" || d === "files") return "files";
  if (d === "session" || d === "sessions" || d === "chat") return "sessions";
  if (d === "stem-cell" || d === "evolution" || d === "stem") return "evolution";
  if (d === "memory" || d === "skills") return "memory";
  return "all";
}

function normalizeOmniSearchResult(rawRes) {
  if (!rawRes || typeof rawRes !== "object" || !rawRes.ok) return rawRes;
  const rawList = Array.isArray(rawRes.items)
    ? rawRes.items
    : Array.isArray(rawRes.hits)
      ? rawRes.hits
      : [];
  const hits = rawList.map((it) => {
    const rawDom = String(it.domain || "");
    const uiDom =
      rawDom === "files"
        ? "code"
        : rawDom === "sessions"
          ? "session"
          : rawDom === "evolution"
            ? "stem-cell"
            : rawDom || "code";
    const lineNum = Number(it.lineNumber ?? it.line) || 1;
    return {
      ...it,
      domain: uiDom,
      rawDomain: rawDom,
      line: lineNum,
      lineNumber: lineNum,
    };
  });
  const elapsedMs = Number(rawRes.elapsedMs) || 0.25;
  const isRust = String(rawRes.engine || "").startsWith("rust");
  return {
    ...rawRes,
    engine: isRust ? "rust" : rawRes.engine || "js-fallback",
    rawEngine: rawRes.engine || "",
    elapsedMs,
    elapsedUs: Number(rawRes.elapsedUs) || Math.max(10, Math.round(elapsedMs * 1000)),
    items: hits,
    hits,
  };
}

function normalizeEvolutionAuditResult(rawAudit, fallbackProjPath = "") {
  if (!rawAudit || typeof rawAudit !== "object" || !rawAudit.ok) return rawAudit;
  const pPath = String(rawAudit.projectPath || fallbackProjPath || "");
  const rawLangs = Array.isArray(rawAudit.languageBreakdown)
    ? rawAudit.languageBreakdown
    : Array.isArray(rawAudit.detectedLanguages)
      ? rawAudit.detectedLanguages
      : [];
  const detectedLanguages = rawLangs.map((l) => ({
    ...l,
    lines: Number(l.lines) || Math.max(1, Math.round((Number(l.bytes) || 0) / 38)),
  }));
  const rawHotspots = Array.isArray(rawAudit.hotspots)
    ? rawAudit.hotspots
    : Array.isArray(rawAudit.moduleHotspots)
      ? rawAudit.moduleHotspots
      : [];
  const moduleHotspots = rawHotspots.map((h) => {
    const relPath = String(h.relPath || h.module || "");
    const axes = [
      ["I/O", Number(h.ioPressure) || 0],
      ["Memory/GC", Number(h.memoryGcPressure) || 0],
      ["Compute", Number(h.computePressure) || 0],
      ["Concurrency", Number(h.concurrencyPressure) || 0],
      ["UI-ABI", Number(h.hostUiCoupling) || 0],
    ].sort((a, b) => b[1] - a[1]);
    return {
      ...h,
      relPath,
      filePath: h.filePath || (pPath && relPath ? path.join(pPath, relPath) : relPath),
      recommendedTarget: h.recommendedTarget || h.recommendedRuntime || "Rust",
      strategy: h.strategy || h.abiBoundary || "Strangler-Fig",
      dominantAxis: h.dominantAxis || `${axes[0][0]} (${axes[0][1]})`,
    };
  });
  const stranglerPlan = (Array.isArray(rawAudit.stranglerPlan) ? rawAudit.stranglerPlan : []).map((p, idx) => ({
    ...p,
    phase: p.phase || String(idx + 1),
    title: p.title || p.phase || `Phase ${idx + 1}`,
    detail: p.detail || p.action || "",
  }));
  const sevenTierCascade = (Array.isArray(rawAudit.sevenTierCascade) ? rawAudit.sevenTierCascade : []).map((c) => ({
    ...c,
    name: c.name || c.tier || "",
    role: c.role || c.capability || "",
  }));
  const elapsedMs = Number(rawAudit.elapsedMs) || 0.25;
  return {
    ...rawAudit,
    engine: "rust",
    elapsedMs,
    elapsedUs: Number(rawAudit.elapsedUs) || Math.max(10, Math.round(elapsedMs * 1000)),
    detectedLanguages,
    hostAbiConstraints: Array.isArray(rawAudit.hostConstraints)
      ? rawAudit.hostConstraints
      : rawAudit.hostAbiConstraints || [],
    moduleHotspots,
    stranglerPlan,
    sevenTierCascade,
  };
}

function omniSearch(payload = {}) {
  const normPayload = {
    ...payload,
    domain: normalizeRequestedOmniDomain(payload.domain),
  };
  const addon = loadNativeAddon({ baseHome: normPayload.baseHome || HOME });
  if (addon && typeof addon.omniSearchJson === "function") {
    try {
      const raw = addon.omniSearchJson(JSON.stringify(normPayload));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.ok) return normalizeOmniSearchResult(parsed);
      }
    } catch {}
  }
  return null;
}

function analyzeProjectEvolution(payload = {}) {
  const addon = loadNativeAddon({ baseHome: payload.baseHome || HOME });
  if (addon && typeof addon.analyzeProjectEvolutionJson === "function") {
    try {
      const raw = addon.analyzeProjectEvolutionJson(JSON.stringify(payload || {}));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.ok) return normalizeEvolutionAuditResult(parsed, payload.projectPath);
      }
    } catch {}
  }
  return null;
}

/**
 * [ZH] 非阻塞内核级 POSIX `flock` 锁探测（优先进程内 N-API `<5µs`；在 Apple 签名 Electron 宿主内无缝回退至独立 Rust `mhh-core check-flock` 二进制）
 * [EN] Non-blocking POSIX `flock` probe: returns `true` ONLY when an active open file descriptor holds a kernel `flock` on `lockPath`.
 */
function isFileFlockHeld(lockPath, options = {}) {
  const target = String(lockPath || "").trim();
  if (!target || process.platform === "win32" || !fs.existsSync(target)) return false;
  const baseHome = options.baseHome || HOME;
  const addon = loadNativeAddon({ ...options, baseHome });
  if (addon && typeof addon.isFileFlockHeld === "function") {
    try {
      return addon.isFileFlockHeld(target) === "1";
    } catch {}
  }
  const now = Date.now();
  const cached = _flockProbeMemo.get(target);
  if (cached && now - cached.at < 750) {
    return cached.held;
  }
  const daemonBin =
    materializeStandaloneRustBinaries({ searchRoot: options.searchRoot || "", baseHome }) ||
    resolvePackagedBinary("mhh-core.bin", { searchRoot: options.searchRoot || "", baseHome });
  if (daemonBin && fs.existsSync(daemonBin)) {
    try {
      const out = execFileSync(daemonBin, ["check-flock", target], {
        encoding: "utf8",
        timeout: 600,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const held = String(out || "").trim() === "1";
      if (_flockProbeMemo.size >= 64) {
        const oldest = _flockProbeMemo.keys().next().value;
        if (oldest) _flockProbeMemo.delete(oldest);
      }
      _flockProbeMemo.set(target, { at: now, held });
      return held;
    } catch {}
  }
  return false;
}

// ============================================================================
// Phase 1: Single Shared Unix Domain Socket `mhh-core` Rust Daemon
// ============================================================================

function resolveRustDaemonSocketPath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "run", "mhh-core.sock");
}

// 将通用二进制同步物化到 `~/.multi-harness-hub/bin/`，确保卸载或关闭任一 IDE 后另一端与独立 MCP 仍零依赖常驻工作
function materializeStandaloneRustBinaries(options = {}) {
  const { searchRoot = "", baseHome = HOME } = options || {};
  const memoKey = `${baseHome || HOME}::${searchRoot || ""}`;
  const now = Date.now();
  const memoHit = _materializedBinMemo.get(memoKey);
  if (
    memoHit &&
    !options?._forceMaterialize &&
    now - memoHit.at < 60_000 &&
    memoHit.daemonPath &&
    fs.existsSync(memoHit.daemonPath)
  ) {
    if (options && typeof options === "object") {
      options._replacedDaemon = false;
    }
    return memoHit.daemonPath;
  }

  const binDir = path.join(baseHome || HOME, ".multi-harness-hub", "bin");
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const srcDaemon = resolvePackagedBinary(`mhh-core.bin${exeSuffix}`, { searchRoot, baseHome });
  const srcNapi = resolvePackagedBinary("mhh_napi.node", { searchRoot, baseHome });
  const dstDaemon = path.join(binDir, `mhh-core${exeSuffix}`);
  const dstNapi = path.join(binDir, "mhh_napi.node");

  let replacedAny = false;
  const copyAtomicIfChanged = (src, dst, mode) => {
    if (!src || !fs.existsSync(src)) {
      return fs.existsSync(dst) ? dst : "";
    }
    if (path.resolve(src) === path.resolve(dst)) return dst;
    try {
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const srcStat = fs.statSync(src);
      const existedBefore = fs.existsSync(dst);
      let same = false;
      if (existedBefore) {
        const dstStat = fs.statSync(dst);
        same = dstStat.size === srcStat.size && Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 1;
        if (!same && dstStat.size === srcStat.size) {
          same = fs.readFileSync(src).equals(fs.readFileSync(dst));
        }
      }
      if (!same) {
        const tmp = `${dst}.tmp.${process.pid}.${Date.now()}`;
        fs.copyFileSync(src, tmp);
        fs.chmodSync(tmp, mode);
        fs.renameSync(tmp, dst);
        if (existedBefore) replacedAny = true;
      } else {
        try {
          fs.chmodSync(dst, mode);
        } catch {}
      }
      return dst;
    } catch {
      return fs.existsSync(dst) ? dst : src;
    }
  };

  const installedDaemon = copyAtomicIfChanged(srcDaemon, dstDaemon, 0o755);
  copyAtomicIfChanged(srcNapi, dstNapi, 0o644);
  if (installedDaemon) {
    _materializedBinMemo.set(memoKey, { at: now, daemonPath: installedDaemon });
  }
  if (options && typeof options === "object") {
    options._replacedDaemon = replacedAny;
  }
  return installedDaemon;
}

function queryRustDaemon(method, params = {}, options = {}) {
  const baseHome = options.baseHome || process.env.MHH_HOME || HOME;
  const socketPath = options.socketPath || resolveRustDaemonSocketPath(baseHome);
  const timeoutMs = Math.max(120, Number(options.timeoutMs) || 1800);

  return new Promise((resolve, reject) => {
    if (isRustDisabledByEnv() || process.platform === "win32") {
      reject(new Error("Rust Unix socket daemon disabled or unsupported on platform"));
      return;
    }
    if (!fs.existsSync(socketPath)) {
      reject(new Error(`mhh-core socket not found at ${socketPath}`));
      return;
    }
    let settled = false;
    let buf = "";
    const client = net.createConnection({ path: socketPath });
    client.setEncoding("utf8");
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error(`mhh-core RPC timeout (${method})`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.end();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    client.on("connect", () => {
      const frame = JSON.stringify({ id: 1, method, params }) + "\n";
      client.write(frame);
    });
    client.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length > 32 * 1024 * 1024) {
        client.destroy();
        finish(new Error("mhh-core RPC response exceeded 32 MiB"));
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line);
        if (msg && msg.ok) finish(null, msg.result);
        else finish(new Error(msg?.error || "mhh-core RPC error"));
      } catch (e) {
        finish(e);
      }
    });
    client.on("error", (err) => finish(err));
    client.on("close", () => {
      if (!settled) finish(new Error("mhh-core socket closed before reply"));
    });
  });
}

function isOsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function hasActiveLiveTurnsOnDisk(baseHome = HOME, daemonPid = 0) {
  const dir = path.join(baseHome || HOME, ".multi-harness-hub", "live-turns");
  if (!fs.existsSync(dir)) return false;
  try {
    for (const fn of fs.readdirSync(dir)) {
      if (!fn.endsWith(".state.json")) continue;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(dir, fn), "utf8"));
        if (!st || !st.running) continue;
        const cpid = Number(st.childPid) || 0;
        const spid = Number(st.supervisorPid) || 0;
        if (daemonPid > 1 && spid > 1 && spid !== daemonPid) continue;
        if ((cpid > 1 && isOsPidAlive(cpid)) || (daemonPid > 1 && spid === daemonPid && isOsPidAlive(spid))) {
          return true;
        }
      } catch {}
    }
  } catch {}
  return false;
}

function queryRustDaemonSync(method, params = {}, options = {}) {
  if (isRustDisabledByEnv() || process.platform === "win32") return null;
  const baseHome = options.baseHome || process.env.MHH_HOME || HOME;
  const socketPath = options.socketPath || resolveRustDaemonSocketPath(baseHome);
  const timeoutMs = Math.max(150, Number(options.timeoutMs) || 1800);
  const paramsJson = JSON.stringify(params || {});

  const addon = loadNativeAddon({ baseHome, searchRoot: options.searchRoot || "" });
  if (addon && typeof addon.callDaemonSyncJson === "function" && fs.existsSync(socketPath)) {
    try {
      const rawLine = addon.callDaemonSyncJson(socketPath, String(method), paramsJson, timeoutMs);
      if (rawLine) {
        const msg = JSON.parse(rawLine);
        if (msg && msg.ok) return msg.result;
        if (!/unknown rpc method/i.test(String(msg?.error || ""))) {
          return null;
        }
      }
    } catch {}
  }

  const allowAutoBoot =
    options.autoBoot !== false && (!process.env.NODE_TEST_CONTEXT || Boolean(options.allowDaemonInTest));
  if (!fs.existsSync(socketPath) && !allowAutoBoot) return null;

  const daemonBin =
    materializeStandaloneRustBinaries({ searchRoot: options.searchRoot || "", baseHome }) ||
    resolvePackagedBinary("mhh-core.bin", { searchRoot: options.searchRoot || "", baseHome });
  if (!daemonBin || !fs.existsSync(daemonBin)) return null;

  const cliArgs = ["rpc", String(method), "--home", baseHome, "--socket", socketPath];
  if (options.paramsFile && fs.existsSync(options.paramsFile)) {
    cliArgs.push("--params-file", options.paramsFile);
  } else {
    cliArgs.push("--params", paramsJson);
  }
  if (allowAutoBoot) cliArgs.push("--auto-boot");

  try {
    const out = execFileSync(daemonBin, cliArgs, {
      encoding: "utf8",
      timeout: timeoutMs + 900,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, MHH_HOME: baseHome },
    });
    const line = String(out || "").trim();
    if (!line) return null;
    const msg = JSON.parse(line);
    return msg && msg.ok ? msg.result : null;
  } catch {
    return null;
  }
}

function startDetachedTurnInRust({
  jobPath,
  baseHome = HOME,
  socketPath = "",
  searchRoot = "",
  allowDaemonInTest = false,
} = {}) {
  if (isRustDisabledByEnv() || process.platform === "win32" || !jobPath || !fs.existsSync(jobPath)) {
    return null;
  }
  const effectiveSock = socketPath || resolveRustDaemonSocketPath(baseHome);
  const canUseDaemon = !process.env.NODE_TEST_CONTEXT || Boolean(allowDaemonInTest) || fs.existsSync(effectiveSock);
  if (canUseDaemon) {
    const rpcRes = queryRustDaemonSync(
      "turn_start",
      { jobPath },
      {
        baseHome,
        socketPath: effectiveSock,
        searchRoot,
        autoBoot: true,
        allowDaemonInTest,
        timeoutMs: 2200,
      }
    );
    if (rpcRes && rpcRes.ok) {
      return {
        ok: true,
        supervisorEngine: "rust-daemon",
        supervisorSharedDaemon: true,
        supervisorPid: Number(rpcRes.supervisorPid) || readDaemonPidFromDisk(effectiveSock),
        state: rpcRes.state || null,
      };
    }
  }

  // 隔离临时目录测试（或共享 UDS 未启用时）：仍使用 ~1.8MB 独立原生 Rust 二进制执行，0 Node V8 进程开销且跑完即退不留孤儿守护进程
  const daemonBin =
    materializeStandaloneRustBinaries({ searchRoot, baseHome }) ||
    resolvePackagedBinary("mhh-core.bin", { searchRoot, baseHome });
  if (!daemonBin || !fs.existsSync(daemonBin)) return null;

  try {
    const env = { ...process.env, MHH_HOME: baseHome };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(daemonBin, ["run-turn", jobPath, "--home", baseHome], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    if (typeof child.unref === "function") child.unref();
    return {
      ok: true,
      supervisorEngine: "rust-standalone",
      supervisorSharedDaemon: false,
      supervisorPid: Number(child.pid) || 0,
      state: null,
    };
  } catch {
    return null;
  }
}

function abortDetachedTurnInRust({
  requestId = "",
  sessionKey = "",
  baseHome = HOME,
  socketPath = "",
} = {}) {
  if (isRustDisabledByEnv() || process.platform === "win32") return null;
  const effectiveSock = socketPath || resolveRustDaemonSocketPath(baseHome);
  if (!fs.existsSync(effectiveSock)) return null;
  return queryRustDaemonSync(
    "turn_abort",
    { requestId: String(requestId || ""), sessionKey: String(sessionKey || ""), baseHome: String(baseHome || HOME) },
    { baseHome, socketPath: effectiveSock, autoBoot: false, timeoutMs: 900 }
  );
}

function readDaemonPidFromDisk(socketPath) {
  const pidPath = socketPath.replace(/\.sock$/i, ".pid");
  try {
    if (!fs.existsSync(pidPath)) return 0;
    const n = Number(String(fs.readFileSync(pidPath, "utf8") || "").trim());
    return Number.isInteger(n) && n > 1 ? n : 0;
  } catch {
    return 0;
  }
}

async function terminateDaemonAndWaitRelease(pidCandidate, socketPath) {
  const pid = (Number(pidCandidate) > 1 ? Number(pidCandidate) : 0) || readDaemonPidFromDisk(socketPath);
  if (pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 650;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") return;
      return;
    }
    await new Promise((r) => setTimeout(r, 45));
  }
}

async function ensureRustCoreDaemon(options = {}) {
  if (isRustDisabledByEnv() || process.platform === "win32") {
    return { ok: false, reason: "disabled" };
  }
  if (process.env.NODE_TEST_CONTEXT && !options.allowInTest) {
    return { ok: false, reason: "skipped-in-unit-test" };
  }
  const baseHome = options.baseHome || process.env.MHH_HOME || HOME;
  const socketPath = options.socketPath || resolveRustDaemonSocketPath(baseHome);
  const matState = {
    searchRoot: options.searchRoot || "",
    baseHome,
    _forceMaterialize: Boolean(options.forceRestart),
    _replacedDaemon: false,
  };
  const daemonBinPre = materializeStandaloneRustBinaries(matState);

  const expectedVer = getNativeEngineInfo()?.version || "";
  if (!matState._replacedDaemon && !options.forceRestart) {
    try {
      const alive = await queryRustDaemon("ping", {}, { baseHome, socketPath, timeoutMs: 400 });
      if (alive && alive.ok && (!expectedVer || !alive.version || alive.version === expectedVer)) {
        return { ok: true, reused: true, socketPath, stats: alive };
      }
      const busyNow =
        Number(alive?.activeTurns) > 0 || hasActiveLiveTurnsOnDisk(baseHome, Number(alive?.pid) || 0);
      if (busyNow && alive && alive.ok) {
        return {
          ok: true,
          reused: true,
          deferredUpgradeUntilIdle: true,
          socketPath,
          stats: alive,
          pid: alive.pid,
        };
      }
      await terminateDaemonAndWaitRelease(alive?.pid, socketPath);
    } catch {}
  } else {
    let oldPid = 0;
    let oldStats = null;
    try {
      oldStats = await queryRustDaemon("stats", {}, { baseHome, socketPath, timeoutMs: 260 });
      oldPid = Number(oldStats?.pid) || 0;
    } catch {}
    const busyNow =
      Number(oldStats?.activeTurns) > 0 || hasActiveLiveTurnsOnDisk(baseHome, oldPid);
    if (busyNow && oldStats && oldStats.ok && !options.forceKillActiveTurns) {
      return {
        ok: true,
        reused: true,
        deferredUpgradeUntilIdle: true,
        socketPath,
        stats: oldStats,
        pid: oldPid,
      };
    }
    await terminateDaemonAndWaitRelease(oldPid, socketPath);
  }

  const sockKey = path.resolve(socketPath);
  const inflightBoot = _daemonEnsureBySocket.get(sockKey);
  if (inflightBoot && !options.forceRestart) {
    return inflightBoot;
  }

  const launchTask = (async () => {
    const daemonBin = daemonBinPre || materializeStandaloneRustBinaries({
      searchRoot: options.searchRoot || "",
      baseHome,
    });
    if (!daemonBin || !fs.existsSync(daemonBin)) {
      return { ok: false, reason: "binary-not-found" };
    }
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const child = spawn(
      daemonBin,
      ["daemon", "--home", baseHome, "--socket", socketPath],
      {
        detached: !options.foregroundForTest,
        stdio: "ignore",
        env: { ...process.env, MHH_HOME: baseHome },
      }
    );
    if (!options.foregroundForTest && typeof child.unref === "function") {
      child.unref();
    }

    const deadline = Date.now() + (Number(options.startupTimeoutMs) || 3500);
    while (Date.now() < deadline) {
      try {
        const stats = await queryRustDaemon("stats", {}, { baseHome, socketPath, timeoutMs: 450 });
        if (stats && stats.ok) {
          return {
            ok: true,
            reused: false,
            socketPath,
            stats,
            pid: stats.pid || child.pid,
          };
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 45));
    }
    return { ok: false, reason: "startup-timeout", socketPath };
  })();

  const tracked = launchTask.finally(() => {
    if (_daemonEnsureBySocket.get(sockKey) === tracked) {
      _daemonEnsureBySocket.delete(sockKey);
    }
  });
  _daemonEnsureBySocket.set(sockKey, tracked);
  return tracked;
}

async function callRustDaemonWithAutoBoot(method, params = {}, options = {}) {
  const baseHome = options.baseHome || process.env.MHH_HOME || HOME;
  const rpcTimeout = Math.max(400, Number(options.timeoutMs) || 1800);
  try {
    return await queryRustDaemon(method, params, { ...options, baseHome, timeoutMs: rpcTimeout });
  } catch (err) {
    const isUnknownMethod = /unknown rpc method|unknown method/i.test(String(err?.message || err));
    const boot = await ensureRustCoreDaemon({ ...options, baseHome, forceRestart: isUnknownMethod });
    if (!boot?.ok) return null;
    try {
      return await queryRustDaemon(method, params, {
        ...options,
        baseHome,
        timeoutMs: Math.max(1200, rpcTimeout),
      });
    } catch {
      return null;
    }
  }
}

async function decodeAntigravityDbStepsAsync(dbPath, options = {}) {
  const target = String(dbPath || "").trim();
  if (!target) return null;
  if (isNativeRustLoaded()) {
    const hit = decodeAntigravityDbSteps(target);
    if (Array.isArray(hit)) return hit;
  }
  const baseHome = options.baseHome || HOME;
  const rpcHit = await callRustDaemonWithAutoBoot(
    "decode_agy_db",
    { path: target },
    { ...options, baseHome, timeoutMs: 2200 }
  );
  return Array.isArray(rpcHit) ? rpcHit : null;
}

async function inspectAgyDbFirstUserTurnAsync(dbPath, options = {}) {
  const target = String(dbPath || "").trim();
  if (!target) return "";
  if (isNativeRustLoaded()) {
    const hit = inspectAgyDbFirstUserTurn(target);
    if (hit) return hit;
  }
  const baseHome = options.baseHome || HOME;
  const rpcHit = await callRustDaemonWithAutoBoot(
    "inspect_agy_first_user",
    { path: target },
    { ...options, baseHome, timeoutMs: 1000 }
  );
  return typeof rpcHit === "string" ? rpcHit : "";
}

function isLiveDaemonSocketReady(baseHome = HOME) {
  if (isRustDisabledByEnv() || process.platform === "win32") return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  return fs.existsSync(resolveRustDaemonSocketPath(baseHome));
}

async function collectSubagentPrefixesAsync(baseHome = HOME) {
  const syncHit = collectSubagentPrefixes(baseHome);
  if (Array.isArray(syncHit)) return syncHit;
  const rpcHit = await callRustDaemonWithAutoBoot("collect_subagents", { baseHome }, { baseHome });
  return Array.isArray(rpcHit) ? rpcHit : null;
}

async function ecosystemFsPulseAsync(baseHome = HOME) {
  const syncHit = ecosystemFsPulse(baseHome);
  if (syncHit) return syncHit;
  const rpcHit = await callRustDaemonWithAutoBoot("fs_pulse", { baseHome }, { baseHome });
  return typeof rpcHit?.pulse === "string" ? rpcHit.pulse : "";
}

async function readOrcaDomainSessionsAsync(baseHome = HOME) {
  if (isNativeRustLoaded()) return readOrcaDomainSessions(baseHome);
  const rpcHit = await callRustDaemonWithAutoBoot("read_orca_domain_sessions", { baseHome }, { baseHome });
  return Array.isArray(rpcHit) ? rpcHit : [];
}

async function readOrcaDomainSessionTurnsAsync(baseHome = HOME, sessionId = "") {
  if (isNativeRustLoaded()) return readOrcaDomainSessionTurns(baseHome, sessionId);
  const rpcHit = await callRustDaemonWithAutoBoot(
    "read_orca_domain_turns",
    { baseHome, sessionId: String(sessionId || "") },
    { baseHome }
  );
  return Array.isArray(rpcHit) ? rpcHit : [];
}

async function reconcileEcosystemDatabasesAsync(payload = {}) {
  const baseHome = payload.baseHome || HOME;
  if (isLiveDaemonSocketReady(baseHome)) {
    try {
      const rpcFast = await queryRustDaemon("reconcile_ecosystem_dbs", payload, {
        baseHome,
        timeoutMs: 2500,
      });
      if (rpcFast && typeof rpcFast === "object") return rpcFast;
    } catch {}
  }
  if (isNativeRustLoaded()) return reconcileEcosystemDatabases(payload);
  const rpcHit = await callRustDaemonWithAutoBoot("reconcile_ecosystem_dbs", payload, {
    baseHome,
    timeoutMs: 2500,
  });
  return rpcHit && typeof rpcHit === "object" ? rpcHit : { ok: false };
}

async function omniSearchAsync(payload = {}) {
  const baseHome = payload.baseHome || HOME;
  const normPayload = {
    ...payload,
    domain: normalizeRequestedOmniDomain(payload.domain),
  };
  if (isLiveDaemonSocketReady(baseHome)) {
    try {
      const rpcFast = await queryRustDaemon("omni_search", normPayload, {
        baseHome,
        timeoutMs: 2500,
      });
      if (rpcFast && typeof rpcFast === "object" && rpcFast.ok) {
        return normalizeOmniSearchResult(rpcFast);
      }
    } catch {}
  }
  const syncHit = omniSearch(normPayload);
  if (syncHit?.ok) return syncHit;
  const rpcHit = await callRustDaemonWithAutoBoot("omni_search", normPayload, {
    baseHome,
    timeoutMs: 2500,
  });
  if (rpcHit && typeof rpcHit === "object" && rpcHit.ok) return normalizeOmniSearchResult(rpcHit);
  return normalizeOmniSearchResult(jsFallbackOmniSearch(normPayload));
}

async function analyzeProjectEvolutionAsync(payload = {}) {
  const baseHome = payload.baseHome || HOME;
  if (isLiveDaemonSocketReady(baseHome)) {
    try {
      const rpcFast = await queryRustDaemon("analyze_project_evolution", payload, {
        baseHome,
        timeoutMs: 2500,
      });
      if (rpcFast && typeof rpcFast === "object" && rpcFast.ok) {
        return normalizeEvolutionAuditResult(rpcFast, payload.projectPath);
      }
    } catch {}
  }
  const syncHit = analyzeProjectEvolution(payload);
  if (syncHit?.ok) return syncHit;
  const rpcHit = await callRustDaemonWithAutoBoot("analyze_project_evolution", payload, {
    baseHome,
    timeoutMs: 2500,
  });
  if (rpcHit && typeof rpcHit === "object" && rpcFastOrHit(rpcHit)) {
    return normalizeEvolutionAuditResult(rpcHit, payload.projectPath);
  }
  return { ok: false, error: "Rust evolution engine unavailable" };
}

function rpcFastOrHit(v) {
  return Boolean(v && typeof v === "object" && v.ok);
}

async function isFileFlockHeldAsync(lockPath, options = {}) {
  const target = String(lockPath || "").trim();
  if (!target || process.platform === "win32" || !fs.existsSync(target)) return false;
  if (isNativeRustLoaded()) return isFileFlockHeld(target, options);
  const baseHome = options.baseHome || HOME;
  const rpcHit = await callRustDaemonWithAutoBoot("is_file_flock_held", { path: target }, { ...options, baseHome });
  if (rpcHit && typeof rpcHit.held === "boolean") return rpcHit.held;
  return isFileFlockHeld(target, options);
}

async function getRustEngineTelemetry(baseHome = HOME) {
  const napi = getNativeEngineInfo();
  const socketPath = resolveRustDaemonSocketPath(baseHome);
  let daemon = null;
  try {
    daemon = await queryRustDaemon("stats", {}, { baseHome, socketPath, timeoutMs: 300 });
  } catch {}
  return {
    napiLoaded: Boolean(napi?.ok),
    napiAddonPath: _nativeAddonPath || "",
    napiVersion: napi?.version || "",
    daemonActive: Boolean(daemon?.ok),
    daemonSocketPath: socketPath,
    daemonPid: daemon?.pid || 0,
    daemonRssBytes: daemon?.rssBytes || 0,
    daemonRssMB: daemon?.rssMB || 0,
    daemonConnectedClients: daemon?.connectedClients || 0,
    daemonCacheBytes: daemon?.cacheBytes || 0,
    daemonActiveTurns: daemon?.activeTurns || 0,
  };
}

module.exports = {
  loadNativeAddon,
  isNativeRustLoaded,
  getNativeEngineInfo,
  readTailUtf8,
  readHeadTailUtf8,
  collectSubagentPrefixes,
  decodeAntigravityDbSteps,
  decodeAntigravityDbStepsAsync,
  diffLineArrays,
  extractZipXmlEntries,
  extractZipXmlEntriesFromBuffer,
  hydrateTruncatedAgySteps,
  parseCliStreamLineNative,
  readLiveTurnStateNative,
  listLiveTurnStatesNative,
  findLiveTurnStateNative,
  ecosystemFsPulse,
  inspectAgyDbFirstUserTurn,
  inspectAgyDbFirstUserTurnAsync,
  readOrcaDomainSessions,
  readOrcaDomainSessionTurns,
  reconcileEcosystemDatabases,
  omniSearch,
  analyzeProjectEvolution,
  isFileFlockHeld,
  collectSubagentPrefixesAsync,
  ecosystemFsPulseAsync,
  readOrcaDomainSessionsAsync,
  readOrcaDomainSessionTurnsAsync,
  reconcileEcosystemDatabasesAsync,
  omniSearchAsync,
  analyzeProjectEvolutionAsync,
  isFileFlockHeldAsync,
  resolveRustDaemonSocketPath,
  materializeStandaloneRustBinaries,
  queryRustDaemon,
  queryRustDaemonSync,
  startDetachedTurnInRust,
  abortDetachedTurnInRust,
  ensureRustCoreDaemon,
  getRustEngineTelemetry,
};
