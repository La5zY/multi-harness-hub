/**
 * [ZH] 跨 IDE（Orca ⇄ VS Code）实时伴随对话轮次与运行态同步账本
 * [EN] Shared cross-IDE (Orca <-> VS Code) companion turn & live-run synchronization store.
 *
 * Why:
 * - When a conversation is unlocked (verified via POSIX `flock`), Orca resumes the native vendor CLI
 *   directly (`--resume <id>`), writing straight into the shared native `.db` / `.jsonl`.
 * - When a conversation IS actively `flock`-locked by an open IDE window (or continues cross-vendor
 *   in-place), companion turns and live streaming run telemetry are written here so VS Code's
 *   Left Sidebar, Session Monitor, Status HUD, and Merged History stay synchronized in <150ms.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { readFileTailUtf8 } = require("./fileChangeCache");
const { HOME } = require("./workspacePaths");

const MAX_COMPANION_TAIL_BYTES = 4 * 1024 * 1024;
const LIVE_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const LEGACY_PIDLESS_MAX_AGE_MS = 45 * 1000;

function isLiveProcessPid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

let _overlayCacheKey = "";
let _overlayCacheMap = new Map();

function resolveInspectorCompanionDir(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "orca-inspector-turns");
}

function resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome = HOME) {
  const safeH = String(harness || "antigravity").replace(/[^a-z0-9_-]/gi, "_");
  const safeS = String(sessionId || "session").replace(/[^a-z0-9._-]/gi, "_").slice(0, 96);
  return path.join(resolveInspectorCompanionDir(baseHome), `${safeH}__${safeS}.jsonl`);
}

function resolveInspectorLiveRunPath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "orca-live-runs.json");
}

function resolveCompanionPulsePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "orca-companion-sync.json");
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function touchCompanionPulse(sessionKey, baseHome = HOME) {
  try {
    writeJsonAtomic(resolveCompanionPulsePath(baseHome), {
      version: 1,
      sessionKey: String(sessionKey || ""),
      updatedAt: Date.now(),
    });
  } catch {}
}

function appendInspectorCompanionTurn(harness, sessionId, turnObj, baseHome = HOME) {
  if (!harness || !sessionId || !turnObj || typeof turnObj !== "object") return false;
  try {
    const fp = resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome);
    fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
    fs.appendFileSync(fp, JSON.stringify(turnObj) + "\n", { encoding: "utf8", mode: 0o600 });
    touchCompanionPulse(`${harness}:${sessionId}`, baseHome);
    return true;
  } catch {
    return false;
  }
}

function readInspectorCompanionTurns(harness, sessionId, baseHome = HOME) {
  const fp = resolveInspectorCompanionTurnsPath(harness, sessionId, baseHome);
  if (!fs.existsSync(fp)) return [];
  try {
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size <= 0) return [];
    const clipped = st.size > MAX_COMPANION_TAIL_BYTES;
    const raw = readFileTailUtf8(fp, MAX_COMPANION_TAIL_BYTES) || "";
    const lines = raw.split(/\r?\n/);
    if (clipped && lines.length > 1) lines.shift();
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && (parsed.role === "user" || parsed.role === "assistant")) {
          out.push(parsed);
        }
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function readInspectorLiveRuns(baseHome = HOME) {
  const fp = resolveInspectorLiveRunPath(baseHome);
  if (!fs.existsSync(fp)) return {};
  try {
    const raw = fs.readFileSync(fp, "utf8");
    const parsed = raw ? JSON.parse(raw) : null;
    const runs = parsed && typeof parsed.runs === "object" && parsed.runs ? parsed.runs : {};
    const now = Date.now();
    const active = {};
    let prunedZombie = false;
    for (const [k, rec] of Object.entries(runs)) {
      if (!rec || typeof rec !== "object") {
        prunedZombie = true;
        continue;
      }
      const updated = Number(rec.updatedAtMs || rec.startedAtMs) || 0;
      const ownerPid = Number(rec.ownerPid) || 0;
      const childPid = Number(rec.childPid) || 0;
      const maxAge = ownerPid > 1 ? LIVE_RUN_MAX_AGE_MS : LEGACY_PIDLESS_MAX_AGE_MS;
      const ageOk = updated > 0 && now - updated <= maxAge;
      const ownerOk = ownerPid <= 1 || isLiveProcessPid(ownerPid);
      const childOk = childPid <= 1 || isLiveProcessPid(childPid);
      if (ageOk && ownerOk && childOk) {
        active[k] = rec;
      } else {
        prunedZombie = true;
      }
    }
    if (prunedZombie) {
      try {
        writeJsonAtomic(fp, {
          version: 1,
          updatedAt: now,
          runs: active,
        });
      } catch {}
    }
    return active;
  } catch {
    return {};
  }
}

function setInspectorLiveRunState(harness, sessionId, liveStateOrNull, baseHome = HOME) {
  if (!harness || !sessionId) return false;
  const sessionKey = `${harness}:${sessionId}`;
  try {
    const current = readInspectorLiveRuns(baseHome);
    if (!liveStateOrNull) {
      if (!Object.prototype.hasOwnProperty.call(current, sessionKey)) return true;
      delete current[sessionKey];
    } else {
      const prev = current[sessionKey] || {};
      const now = Date.now();
      current[sessionKey] = {
        ...prev,
        ...liveStateOrNull,
        ownerPid: Number(liveStateOrNull.ownerPid || prev.ownerPid) || process.pid,
        harness,
        sessionId,
        sessionKey,
        startedAtMs: Number(liveStateOrNull.startedAtMs || prev.startedAtMs) || now,
        updatedAtMs: now,
      };
    }
    writeJsonAtomic(resolveInspectorLiveRunPath(baseHome), {
      version: 1,
      updatedAt: Date.now(),
      runs: current,
    });
    return true;
  } catch {
    return false;
  }
}

function statKey(p) {
  try {
    const st = fs.statSync(p);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "0:0";
  }
}

function listCompanionSessionOverlays(baseHome = HOME) {
  const dir = resolveInspectorCompanionDir(baseHome);
  const liveFile = resolveInspectorLiveRunPath(baseHome);
  const pulseFile = resolveCompanionPulsePath(baseHome);
  const cacheSig = `${baseHome}::${statKey(dir)}::${statKey(liveFile)}::${statKey(pulseFile)}`;
  if (cacheSig === _overlayCacheKey) {
    return _overlayCacheMap;
  }

  const map = new Map();
  const liveRuns = readInspectorLiveRuns(baseHome);
  for (const [sessionKey, run] of Object.entries(liveRuns)) {
    const ts = Number(run.updatedAtMs || run.startedAtMs) || Date.now();
    map.set(sessionKey, {
      updatedAtMs: ts,
      isRunning: true,
      summary: String(run.focus || run.userBody || "").trim().slice(0, 180),
      liveRun: run,
    });
  }

  if (fs.existsSync(dir)) {
    try {
      for (const fn of fs.readdirSync(dir)) {
        if (!fn.endsWith(".jsonl")) continue;
        const sep = fn.indexOf("__");
        if (sep <= 0) continue;
        const harness = fn.slice(0, sep);
        const sessionId = fn.slice(sep + 2, -".jsonl".length);
        if (!harness || !sessionId) continue;
        const fp = path.join(dir, fn);
        let st;
        try {
          st = fs.statSync(fp);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size <= 0) continue;
        const tail = readFileTailUtf8(fp, 16 * 1024) || "";
        const lines = tail.trim().split(/\r?\n/);
        let lastTurn = null;
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const ln = lines[i].trim();
          if (!ln.startsWith("{")) continue;
          try {
            const obj = JSON.parse(ln);
            if (obj && (obj.role === "user" || obj.role === "assistant")) {
              lastTurn = obj;
              break;
            }
          } catch {}
        }
        const turnTs = lastTurn?.timestamp ? Date.parse(lastTurn.timestamp) : 0;
        const updatedAtMs = Math.max(Math.round(st.mtimeMs || 0), Number.isFinite(turnTs) ? turnTs : 0);
        const sessionKey = `${harness}:${sessionId}`;
        const existing = map.get(sessionKey);
        const snippet = String(lastTurn?.body || "").replace(/\s+/g, " ").trim().slice(0, 180);
        map.set(sessionKey, {
          updatedAtMs: Math.max(existing?.updatedAtMs || 0, updatedAtMs),
          isRunning: Boolean(existing?.isRunning),
          summary: existing?.isRunning && existing.summary ? existing.summary : snippet || existing?.summary || "",
          liveRun: existing?.liveRun || null,
          hasCompanionTurns: true,
        });
      }
    } catch {}
  }

  _overlayCacheKey = cacheSig;
  _overlayCacheMap = map;
  return map;
}

module.exports = {
  resolveInspectorCompanionDir,
  resolveInspectorCompanionTurnsPath,
  resolveInspectorLiveRunPath,
  resolveCompanionPulsePath,
  appendInspectorCompanionTurn,
  readInspectorCompanionTurns,
  readInspectorLiveRuns,
  setInspectorLiveRunState,
  listCompanionSessionOverlays,
};
