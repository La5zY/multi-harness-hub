// 归一化模型名称与用量，计算速度、缓存和上下文占比
"use strict";

// 根据单步生成 Token 数与前后两条事件的时间差估算吞吐速率（tok/s），过滤异常极值
function computeStepTokensPerSec(outTokens, prevMs, curMs) {
  const out = Number(outTokens) || 0;
  if (out < 15 || !prevMs || !curMs) return null;
  const dtSec = (curMs - prevMs) / 1000;
  if (dtSec < 0.25 || dtSec > 180) return null;
  const rate = out / dtSec;
  return rate > 1 && rate < 2500 ? rate : null;
}

// 将本地 Token 数格式化为紧凑易读标签（如 12.4k / 539k / 1.3M）
// Format raw token count into a compact human-readable badge
function formatTokenCount(raw) {
  const n = Math.floor(Number(raw) || 0);
  if (n <= 0) return "";
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1000000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
}

// 将底层模型 slug 规范化为可读型号名（如 gemini-4-carbon-high -> Gemini 4 Carbon High）
// Format raw model slug into a clean human-readable model label
function prettifyModelLabel(raw, fallback = "") {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  if (/^gpt-/i.test(s)) {
    const rest = s.slice(4).replace(/-/g, " ");
    return "GPT-" + rest.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  if (/^claude-/i.test(s)) {
    return s
      .replace(/-(\d+)-(\d+)(?=-|$)/g, "-$1.$2")
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
  }
  if (/^gemini-/i.test(s)) {
    return s
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
  }
  return s;
}

// 标准化单条会话的纯本地实时遥测指标（Wk % · tok/s · Cache % · Context %）
// Normalize per-session local telemetry metrics (weekly quota, throughput, KV-cache hit, context %)
function normalizeTelemetry(raw = null) {
  if (!raw || typeof raw !== "object") return null;
  const cacheHitPct =
    typeof raw.cacheHitPct === "number" && Number.isFinite(raw.cacheHitPct) && raw.cacheHitPct >= 0
      ? Math.round(Math.min(100, raw.cacheHitPct) * 10) / 10
      : null;
  const contextUsedPct =
    typeof raw.contextUsedPct === "number" && Number.isFinite(raw.contextUsedPct) && raw.contextUsedPct > 0
      ? Math.min(100, Math.max(1, Math.round(raw.contextUsedPct)))
      : null;
  const tokensPerSec =
    typeof raw.tokensPerSec === "number" &&
    Number.isFinite(raw.tokensPerSec) &&
    raw.tokensPerSec > 0 &&
    raw.tokensPerSec < 2500
      ? Math.round(raw.tokensPerSec * 10) / 10
      : null;
  const weeklyRemainingPct =
    typeof raw.weeklyRemainingPct === "number" && Number.isFinite(raw.weeklyRemainingPct)
      ? Math.max(0, Math.min(100, Math.round(raw.weeklyRemainingPct)))
      : null;
  const modelLabel = prettifyModelLabel(raw.modelLabel || raw.model || "");

  if (
    cacheHitPct === null &&
    contextUsedPct === null &&
    tokensPerSec === null &&
    weeklyRemainingPct === null &&
    !modelLabel
  ) {
    return null;
  }
  return {
    modelLabel,
    cacheHitPct,
    contextUsedPct,
    tokensPerSec,
    weeklyRemainingPct,
  };
}

// 纯本地汇总今日 / 7日 / 全部活跃会话的 Token 消耗（不访问任何外部云端配额接口）
// Summarize local session token usage across Today, 7d, and All loaded sessions
function summarizeTokenTelemetry(sessions = [], nowMs = Date.now()) {
  const dayStart = new Date(nowMs);
  dayStart.setHours(0, 0, 0, 0);
  const todayCutoff = dayStart.getTime();
  const weekCutoff = nowMs - 7 * 24 * 3600 * 1000;

  let todayTokens = 0;
  let weekTokens = 0;
  let totalTokens = 0;
  const byHarness = { antigravity: 0, codex: 0, claude: 0 };
  const weekByHarness = { antigravity: 0, codex: 0, claude: 0 };

  for (const s of Array.isArray(sessions) ? sessions : []) {
    const tok = Math.max(0, Math.floor(Number(s?.tokensUsed) || 0));
    if (!tok) continue;
    totalTokens += tok;
    if (s.harness && s.harness in byHarness) byHarness[s.harness] += tok;
    const ts = Number(s.updatedAt) || 0;
    if (ts >= todayCutoff) todayTokens += tok;
    if (ts >= weekCutoff) {
      weekTokens += tok;
      if (s.harness && s.harness in weekByHarness) weekByHarness[s.harness] += tok;
    }
  }

  return {
    todayTokens,
    todayLabel: formatTokenCount(todayTokens) || "0",
    weekTokens,
    weekLabel: formatTokenCount(weekTokens) || "0",
    totalTokens,
    totalLabel: formatTokenCount(totalTokens) || "0",
    byHarness,
    weekByHarness,
  };
}

module.exports = {
  computeStepTokensPerSec,
  formatTokenCount,
  prettifyModelLabel,
  normalizeTelemetry,
  summarizeTokenTelemetry,
};
