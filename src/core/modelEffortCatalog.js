/**
 * [ZH] 全局统一模型目录、思考强度（Thinking Effort）档位、极速模式（Fast Mode）与三厂商真实后台运行参数引擎
 * [EN] Global Unified Model Catalog, Thinking-Effort Tiers, Fast Mode & 3-Vendor Real Backend Runtime Engine
 *
 * [ZH] 设计职责：
 *   1. 为输入框左下角统一圆角看板提供三家厂商（Antigravity / Codex / Claude）的权威模型清单、真实支持档位（supportedEfforts）与独立极速通道能力（supportsDedicatedFast）；
 *   2. 将前端选定的模型 + 思考强度 + 极速模式 1:1 映射为各家 CLI（`agy` / `codex` / `claude`）、Orca 原生 `agentLaunchChoices` / `launchOptions` 以及本地配置文件（`~/.claude/settings.json`、`~/.codex/config.toml`、`~/.multi-harness-hub/model-effort-runtime.json`）的真实生效参数；
 *   3. 杜绝虚假前端开关：不具备独立 `service_tier="fast"` 通道的模型在开启「极速」时真实切换至低延迟推理档位（`low`），调高推理强度时自动关闭极速，保证 UI 与底层进程 100% 一致。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME } = require("./workspacePaths");
const { atomicWriteTextSync, withFileLockSync } = require("./fileStore");
const { tomlStatements, _unquoteTomlString } = require("./mcpSync");

function extractTopLevelTomlHead(rawToml) {
  const src = String(rawToml || "");
  if (!src) return "";
  try {
    const out = [];
    for (const stmt of tomlStatements(src)) {
      if (stmt.table !== null) break;
      out.push(...stmt.lines);
    }
    return out.join("\n");
  } catch {
    return src.split(/^\s*\[/m, 1)[0] || src;
  }
}

const VENDOR_ORDER = ["antigravity", "codex", "claude"];

const THINKING_EFFORT_TIERS = [
  { id: "low", labelEn: "Low", labelZh: "\u4f4e" },
  { id: "medium", labelEn: "Med", labelZh: "\u4e2d" },
  { id: "high", labelEn: "High", labelZh: "\u9ad8" },
  { id: "xhigh", labelEn: "XHigh", labelZh: "\u8d85\u9ad8" },
];

const EFFORT_ORDER = ["low", "medium", "high", "xhigh"];

const VENDOR_MODEL_CATALOG = {
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    defaultModelId: "gemini-carbon",
    defaultEffort: "high",
    models: [
      {
        id: "gemini-carbon",
        label: "Gemini Carbon",
        badgeEn: "Flagship",
        badgeZh: "\u65d7\u8230",
        supportedEfforts: ["low", "medium", "high"],
        supportsDedicatedFast: false,
      },
      {
        id: "gemini-neon",
        label: "Gemini Neon",
        badgeEn: "Deep Reasoning",
        badgeZh: "\u6df1\u5ea6\u63a8\u7406",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: false,
      },
      {
        id: "gemini-hydrogen",
        label: "Gemini Hydrogen",
        badgeEn: "Balanced",
        badgeZh: "\u5747\u8861",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: false,
      },
      {
        id: "gemini-helium",
        label: "Gemini Helium",
        badgeEn: "Fast",
        badgeZh: "\u6781\u901f",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: false,
      },
      {
        id: "orchestrator-carbon",
        label: "Orchestrator",
        badgeEn: "Multi-Agent",
        badgeZh: "\u7f16\u6392",
        supportedEfforts: ["high", "xhigh"],
        supportsDedicatedFast: false,
      },
    ],
  },
  codex: {
    id: "codex",
    name: "Codex",
    defaultModelId: "gpt-6.3-astra",
    defaultEffort: "xhigh",
    models: [
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3 Astra",
        badgeEn: "Preferred",
        badgeZh: "\u9996\u9009\u6700\u5f3a",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: true,
      },
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        badgeEn: "General",
        badgeZh: "\u901a\u7528",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: true,
      },
      {
        id: "codex-spark",
        label: "Codex Spark",
        badgeEn: "Fast",
        badgeZh: "\u6781\u901f",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: true,
      },
    ],
  },
  claude: {
    id: "claude",
    name: "Claude",
    defaultModelId: "claude-opus-4-6",
    defaultEffort: "high",
    models: [
      {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        badgeEn: "Flagship",
        badgeZh: "\u65d7\u8230",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: true,
      },
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        badgeEn: "Balanced",
        badgeZh: "\u5747\u8861",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        supportsDedicatedFast: false,
      },
      {
        id: "claude-haiku-4-5",
        label: "Claude Haiku 4.5",
        badgeEn: "Fast",
        badgeZh: "\u6781\u901f",
        supportedEfforts: ["low", "medium", "high"],
        supportsDedicatedFast: false,
      },
    ],
  },
};

function normalizeVendorId(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "codex" || clean === "claude" || clean === "antigravity") return clean;
  return "antigravity";
}

// 从本机 `~/.codex/models_cache.json` 与 `~/.codex/config.toml` 动态识别当前登录账号真实授权可用的 GPT/Codex 模型列表与推理档位
function discoverLiveCodexModelsFromDisk(baseHome = HOME) {
  if (!baseHome) return null;
  const cachePath = path.join(baseHome, ".codex", "models_cache.json");
  if (!fs.existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const rows = Array.isArray(raw?.models) ? raw.models : [];
    if (rows.length === 0) return null;

    const allEntitledSlugs = new Set();
    const bySlug = new Map();
    for (const r of rows) {
      const slug = typeof r?.slug === "string" ? r.slug.trim() : "";
      if (!slug) continue;
      allEntitledSlugs.add(slug.toLowerCase());
      bySlug.set(slug.toLowerCase(), r);
    }
    if (allEntitledSlugs.size === 0) return null;

    let configModel = "";
    let customModelProvider = "";
    const tomlPath = path.join(baseHome, ".codex", "config.toml");
    if (fs.existsSync(tomlPath)) {
      try {
        const head = extractTopLevelTomlHead(fs.readFileSync(tomlPath, "utf8"));
        const m = /^\s*model\s*=\s*"([^"]+)"/im.exec(head);
        if (m && m[1].trim()) configModel = m[1].trim();
        const pm = /^\s*model_provider\s*=\s*"([^"]+)"/im.exec(head);
        if (pm && pm[1].trim()) customModelProvider = pm[1].trim();
      } catch {}
    }

    const visibleRows = rows
      .filter(
        (r) =>
          r &&
          typeof r.slug === "string" &&
          r.slug.trim() &&
          (r.visibility === "list" ||
            !r.visibility ||
            (configModel && r.slug.trim().toLowerCase() === configModel.toLowerCase()))
      )
      .sort((a, b) => (Number(a.priority) || 99) - (Number(b.priority) || 99));

    const chosenRows = visibleRows.length > 0 ? visibleRows : rows.slice(0, 4);
    const models = chosenRows.map((r, idx) => {
      const slug = r.slug.trim();
      const rawEfforts = Array.isArray(r.supported_reasoning_levels)
        ? r.supported_reasoning_levels
            .map((lv) => String(lv?.effort || lv || "").trim().toLowerCase())
            .filter((e) => EFFORT_ORDER.includes(e))
        : [];
      const supportedEfforts = rawEfforts.length > 0 ? [...new Set(rawEfforts)] : [...EFFORT_ORDER];
      const serviceTiers = Array.isArray(r.service_tiers)
        ? r.service_tiers.map((t) => String(t || "").toLowerCase())
        : [];
      const supportsDedicatedFast = serviceTiers.includes("fast");
      const supportsPriorityTier = serviceTiers.includes("priority");
      return {
        id: slug,
        label: String(r.display_name || slug).trim(),
        badgeEn: idx === 0 ? "Preferred" : /fast|mini|spark|reserve/i.test(slug) ? "Fast" : "Entitled",
        badgeZh: idx === 0 ? "\u9996\u9009\u6700\u5f3a" : /fast|mini|spark|reserve/i.test(slug) ? "\u6781\u901f" : "\u5df2\u6388\u6743",
        supportedEfforts,
        supportsDedicatedFast,
        supportsPriorityTier,
      };
    });

    if (models.length === 0) return null;
    const isCustomProvider = Boolean(customModelProvider && customModelProvider.toLowerCase() !== "openai");
    const validConfigModel =
      configModel && (allEntitledSlugs.has(configModel.toLowerCase()) || isCustomProvider)
        ? bySlug.get(configModel.toLowerCase())?.slug || configModel
        : "";
    const preferredAstra = models.find((m) => m.id.toLowerCase() === "gpt-6.3-astra");
    const defaultModelId = validConfigModel || preferredAstra?.id || models[0].id;

    return {
      models,
      defaultModelId,
      allEntitledSlugs,
      configModel,
      customModelProvider,
      isCustomProvider,
      hasInvalidConfigModel: Boolean(
        configModel && !isCustomProvider && !allEntitledSlugs.has(configModel.toLowerCase())
      ),
    };
  } catch {
    return null;
  }
}

function getDynamicVendorModelCatalog(baseHome = HOME) {
  const liveCodex = discoverLiveCodexModelsFromDisk(baseHome);
  if (!liveCodex) return VENDOR_MODEL_CATALOG;
  return {
    ...VENDOR_MODEL_CATALOG,
    codex: {
      ...VENDOR_MODEL_CATALOG.codex,
      defaultModelId: liveCodex.defaultModelId,
      models: liveCodex.models,
    },
  };
}

function resolveVendorModelEntry(vendor, modelId = "", baseHome = null) {
  const normV = normalizeVendorId(vendor);
  const catalog = baseHome ? getDynamicVendorModelCatalog(baseHome) : VENDOR_MODEL_CATALOG;
  const v = catalog[normV];
  const list = v.models;
  const cleanWanted = String(modelId || "").trim().toLowerCase();
  const hit = list.find(
    (m) =>
      m.id.toLowerCase() === cleanWanted ||
      m.label.toLowerCase() === cleanWanted ||
      (v.id === "antigravity" && cleanWanted.startsWith("gemini-4-carbon") && m.id === "gemini-carbon") ||
      (v.id === "antigravity" && cleanWanted.startsWith("gemini-4-neon") && m.id === "gemini-neon") ||
      (v.id === "antigravity" && cleanWanted.startsWith("gemini-4-hydrogen") && m.id === "gemini-hydrogen") ||
      (v.id === "antigravity" && cleanWanted.startsWith("gemini-helium") && m.id === "gemini-helium") ||
      (v.id === "antigravity" && cleanWanted.startsWith("gemini-pro-orchestrator") && m.id === "orchestrator-carbon")
  );
  if (hit) return hit;
  if (normV === "codex") {
    const liveCodex = baseHome ? discoverLiveCodexModelsFromDisk(baseHome) : null;
    if (liveCodex && !liveCodex.isCustomProvider) {
      return list.find((m) => m.id === liveCodex.defaultModelId) || list[0];
    }
    if (cleanWanted && /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(cleanWanted)) {
      return {
        id: String(modelId).trim(),
        label: String(modelId).trim(),
        badgeEn: "Custom",
        badgeZh: "\u81ea\u5b9a\u4e49",
        supportedEfforts: [...EFFORT_ORDER],
        supportsDedicatedFast: true,
      };
    }
  }
  return list[0];
}

/**
 * [ZH] 按具体模型真实支持的档位钳制思考强度（如 Gemini Carbon 最高为 high，Orchestrator 为 high/xhigh）
 * [EN] Clamp thinking effort to the model's real supported effort tiers
 */
function clampEffortForModel(modelEntry, rawEffort, fallbackEffort = "high") {
  const allowed =
    Array.isArray(modelEntry?.supportedEfforts) && modelEntry.supportedEfforts.length > 0
      ? modelEntry.supportedEfforts
      : EFFORT_ORDER;
  const clean = String(rawEffort || "").trim().toLowerCase();
  if (allowed.includes(clean)) return clean;
  if (clean === "max" || clean === "ultra") {
    return allowed[allowed.length - 1];
  }
  const wantIdx = EFFORT_ORDER.indexOf(clean);
  if (wantIdx >= 0) {
    let best = allowed[0];
    let bestDist = Infinity;
    for (const cand of allowed) {
      const dist = Math.abs(EFFORT_ORDER.indexOf(cand) - wantIdx);
      if (dist <= bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
    return best;
  }
  return allowed.includes(fallbackEffort) ? fallbackEffort : allowed[allowed.length - 1];
}

function normalizeThinkingEffort(raw, vendor = "antigravity", modelId = "", baseHome = null) {
  const normV = normalizeVendorId(vendor);
  const def = VENDOR_MODEL_CATALOG[normV]?.defaultEffort || "high";
  if (modelId) {
    const model = resolveVendorModelEntry(normV, modelId, baseHome);
    return clampEffortForModel(model, raw, def);
  }
  const clean = String(raw || "").trim().toLowerCase();
  if (THINKING_EFFORT_TIERS.some((t) => t.id === clean)) return clean;
  return def;
}

function formatEffortShortLabel(effortId, isZh = false) {
  const tier = THINKING_EFFORT_TIERS.find((t) => t.id === effortId) || THINKING_EFFORT_TIERS[2];
  return isZh ? tier.labelZh : tier.labelEn;
}

/**
 * [ZH] 解析真实落地的 CLI 参数、Orca 原生 `agentLaunchChoices`（严格全字符串 options）与生效档位
 * [EN] Resolve real CLI flags, Orca `agentLaunchChoices` (strict string-valued options), and effective effort/fast state
 */
function resolveVendorRuntimeExecutionSpec({
  vendor = "antigravity",
  modelId = "",
  thinkingEffort = "",
  fastMode = false,
  baseHome = null,
} = {}) {
  const normVendor = normalizeVendorId(vendor);
  const model = resolveVendorModelEntry(normVendor, modelId, baseHome);
  const allowedEfforts = model.supportedEfforts || EFFORT_ORDER;
  const effectiveFast = Boolean(fastMode);
  const effectiveEffort = clampEffortForModel(
    model,
    thinkingEffort,
    VENDOR_MODEL_CATALOG[normVendor]?.defaultEffort || "high"
  );

  let cliModelId = model.id;
  let cliArgs = [];
  let orcaLaunchChoice = { model: model.id, options: {} };

  if (normVendor === "antigravity") {
    if (model.id === "gemini-carbon") {
      cliModelId = `gemini-4-carbon-${effectiveEffort}`;
    } else if (model.id === "gemini-neon") {
      cliModelId = `gemini-4-neon-${effectiveEffort}`;
    } else if (model.id === "gemini-hydrogen") {
      cliModelId = `gemini-4-hydrogen-${effectiveEffort}`;
    } else if (model.id === "gemini-helium") {
      cliModelId = `gemini-helium-${effectiveEffort}`;
    } else if (model.id === "orchestrator-carbon") {
      cliModelId = effectiveEffort === "xhigh" ? "gemini-pro-orchestrator-neon" : "gemini-pro-orchestrator";
    }
    const supportsAgyEffortFlag = !cliModelId.startsWith("gemini-pro-orchestrator");
    cliArgs = [
      "--app_data_dir=antigravity",
      "--model",
      cliModelId,
      ...(supportsAgyEffortFlag ? ["--effort", effectiveEffort] : []),
    ];
    if (effectiveFast) {
      cliArgs.push("--mode", "auto");
    }
    // Orca `yv(choice)` requires every entry in `options` to be a non-empty string
    orcaLaunchChoice = {
      model: cliModelId,
      options: {
        ...(supportsAgyEffortFlag ? { effort: effectiveEffort } : {}),
        ...(effectiveFast ? { fastMode: "true" } : {}),
      },
    };
  } else if (normVendor === "claude") {
    cliModelId = model.id;
    const dedicatedFast = Boolean(model.supportsDedicatedFast && effectiveFast);
    cliArgs = ["--model", cliModelId, "--effort", effectiveEffort];
    if (dedicatedFast) {
      cliArgs.push("--settings", '{"fastMode":true}');
    }
    orcaLaunchChoice = {
      model: cliModelId,
      options: {
        effort: effectiveEffort,
        ...(model.supportsDedicatedFast ? { fastMode: dedicatedFast ? "true" : "false" } : {}),
      },
    };
  } else if (normVendor === "codex") {
    cliModelId = model.id;
    const dedicatedFast = Boolean(model.supportsDedicatedFast && effectiveFast);
    cliArgs = ["-m", cliModelId, "-c", `model_reasoning_effort="${effectiveEffort}"`];
    if (dedicatedFast) {
      cliArgs.push("-c", 'service_tier="fast"');
    }
    orcaLaunchChoice = {
      model: cliModelId,
      options: {
        effort: effectiveEffort,
        ...(model.supportsDedicatedFast ? { serviceTier: dedicatedFast ? "fast" : "default" } : {}),
      },
    };
  }

  const cliPreview =
    normVendor === "antigravity"
      ? `agy ${cliArgs.join(" ")}`
      : normVendor === "claude"
        ? `claude ${cliArgs.join(" ")}`
        : `codex ${cliArgs.join(" ")}`;

  return {
    vendor: normVendor,
    catalogModelId: model.id,
    modelLabel: model.label,
    supportedEfforts: [...allowedEfforts],
    supportsDedicatedFast: Boolean(model.supportsDedicatedFast),
    cliModelId,
    thinkingEffort: effectiveEffort,
    fastMode: effectiveFast,
    cliArgs,
    cliPreview,
    orcaLaunchChoice,
  };
}

function resolveRuntimePrefsStorePath(baseHome = HOME) {
  return path.join(baseHome || HOME, ".multi-harness-hub", "model-effort-runtime.json");
}

function readInitialNativeDiskHints(baseHome = HOME) {
  const hints = {
    codexModel: "",
    codexEffort: "",
    codexFast: null,
    claudeEffort: "",
    claudeFast: null,
    claudeModel: "",
  };
  try {
    const codexTomlPath = path.join(baseHome || HOME, ".codex", "config.toml");
    if (fs.existsSync(codexTomlPath)) {
      const txt = fs.readFileSync(codexTomlPath, "utf8");
      const head = extractTopLevelTomlHead(txt);
      const modM = /^\s*model\s*=\s*"([^"]+)"/im.exec(head);
      if (modM && modM[1].trim()) {
        hints.codexModel = modM[1].trim();
      }
      const effM = /^\s*model_reasoning_effort\s*=\s*"([a-z0-9_-]+)"/im.exec(head);
      if (effM && (EFFORT_ORDER.includes(effM[1].toLowerCase()) || effM[1].toLowerCase() === "max")) {
        hints.codexEffort = effM[1].toLowerCase() === "max" ? "xhigh" : effM[1].toLowerCase();
      }
      const tierM = /^\s*service_tier\s*=\s*"([a-z0-9_-]+)"/im.exec(head);
      if (tierM) {
        hints.codexFast = tierM[1].toLowerCase() === "fast";
      }
    }
  } catch {}
  try {
    const claudeSettingsPath = path.join(baseHome || HOME, ".claude", "settings.json");
    if (fs.existsSync(claudeSettingsPath)) {
      const obj = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
      if (obj && typeof obj === "object") {
        if (typeof obj.effortLevel === "string" && EFFORT_ORDER.includes(obj.effortLevel.toLowerCase())) {
          hints.claudeEffort = obj.effortLevel.toLowerCase();
        }
        if (typeof obj.fastMode === "boolean") {
          hints.claudeFast = obj.fastMode;
        }
        if (typeof obj.model === "string" && obj.model.trim()) {
          hints.claudeModel = obj.model.trim();
        }
      }
    }
  } catch {}
  return hints;
}

// 当本机存在真实 `~/.codex/models_cache.json` 且 `~/.codex/config.toml` 被误写为当前账号未授权的旧静态模型时，自动修复为账号首要授权模型
function healInvalidCodexTomlModelIfNeeded(baseHome = HOME, liveCodex = null) {
  if (!baseHome || !liveCodex || !liveCodex.hasInvalidConfigModel) return;
  const staleStaticSlugs = new Set(["gpt-6.3-astra", "gpt-5.4", "codex-spark"]);
  if (!staleStaticSlugs.has(String(liveCodex.configModel || "").toLowerCase())) return;
  const codexTomlPath = path.join(baseHome, ".codex", "config.toml");
  if (!fs.existsSync(codexTomlPath)) return;
  try {
    withFileLockSync(codexTomlPath, () => {
      let raw = fs.readFileSync(codexTomlPath, "utf8");
      raw = upsertTopLevelTomlKey(raw, "model", JSON.stringify(liveCodex.defaultModelId));
      const defaultEntry = liveCodex.models.find((m) => m.id === liveCodex.defaultModelId) || liveCodex.models[0];
      if (defaultEntry && !defaultEntry.supportsDedicatedFast) {
        raw = upsertTopLevelTomlKey(raw, "service_tier", null);
      }
      atomicWriteTextSync(codexTomlPath, raw, { defaultMode: 0o600 });
    });
  } catch {}
}

/**
 * [ZH] 读取当前本机持久化的三厂商模型、思考强度与极速状态（首次自动对齐 `~/.codex/config.toml`、`~/.codex/models_cache.json` 与 `~/.claude/settings.json`）
 * [EN] Read persisted 3-vendor model, thinking effort & fastMode state (seeded & validated against real ~/.codex/models_cache.json, ~/.codex/config.toml & ~/.claude/settings.json)
 */
function readRuntimeModelEffortState(baseHome = HOME) {
  const liveCodex = discoverLiveCodexModelsFromDisk(baseHome);
  if (liveCodex?.hasInvalidConfigModel) {
    healInvalidCodexTomlModelIfNeeded(baseHome, liveCodex);
  }
  const hints = readInitialNativeDiskHints(baseHome);
  const initialCodexModel = liveCodex
    ? liveCodex.defaultModelId
    : hints.codexModel || "gpt-6.3-astra";
  const state = {
    vendor: "antigravity",
    modelByVendor: {
      antigravity: "gemini-carbon",
      codex: initialCodexModel,
      claude: hints.claudeModel
        ? resolveVendorModelEntry("claude", hints.claudeModel, baseHome).id
        : "claude-opus-4-6",
    },
    effortByVendor: {
      antigravity: "high",
      codex: hints.codexEffort || "xhigh",
      claude: hints.claudeEffort || "high",
    },
    fastByVendor: {
      antigravity: false,
      codex: hints.codexFast !== null ? hints.codexFast : false,
      claude: hints.claudeFast !== null ? hints.claudeFast : false,
    },
  };

  const storePath = resolveRuntimePrefsStorePath(baseHome);
  if (fs.existsSync(storePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(storePath, "utf8"));
      if (saved && typeof saved === "object") {
        state.vendor = normalizeVendorId(saved.vendor || state.vendor);
        for (const v of VENDOR_ORDER) {
          if (saved.modelByVendor?.[v]) {
            const rawSavedModel = String(saved.modelByVendor[v]).trim();
            if (v === "codex" && liveCodex && !liveCodex.allEntitledSlugs.has(rawSavedModel.toLowerCase())) {
              state.modelByVendor[v] = liveCodex.defaultModelId;
            } else {
              state.modelByVendor[v] = resolveVendorModelEntry(v, rawSavedModel, baseHome).id;
            }
          }
          if (typeof saved.fastByVendor?.[v] === "boolean") {
            state.fastByVendor[v] = saved.fastByVendor[v];
          }
          if (saved.effortByVendor?.[v]) {
            state.effortByVendor[v] = normalizeThinkingEffort(
              saved.effortByVendor[v],
              v,
              state.modelByVendor[v],
              baseHome
            );
          }
        }
      }
    } catch {}
  }

  const resolvedByVendor = {};
  for (const v of VENDOR_ORDER) {
    const spec = resolveVendorRuntimeExecutionSpec({
      vendor: v,
      modelId: state.modelByVendor[v],
      thinkingEffort: state.effortByVendor[v],
      fastMode: state.fastByVendor[v],
      baseHome,
    });
    state.modelByVendor[v] = spec.catalogModelId;
    state.effortByVendor[v] = spec.thinkingEffort;
    state.fastByVendor[v] = spec.fastMode;
    resolvedByVendor[v] = spec;
  }

  return {
    ...state,
    resolvedByVendor,
  };
}

function upsertTopLevelTomlKey(rawToml, key, valueLiteral) {
  const src = String(rawToml || "");
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  try {
    const stmts = [...tomlStatements(src)];
    let firstTableStmtIdx = stmts.findIndex((s) => s.table !== null);
    if (firstTableStmtIdx < 0) firstTableStmtIdx = stmts.length;

    for (let i = 0; i < firstTableStmtIdx; i += 1) {
      const stmt = stmts[i];
      const eqIdx = stmt.clean.indexOf("=");
      if (eqIdx < 0) continue;
      const stmtKey = _unquoteTomlString(stmt.clean.slice(0, eqIdx).trim());
      if (stmtKey === key) {
        if (valueLiteral === null) {
          stmts.splice(i, 1);
        } else {
          stmt.lines = [`${key} = ${valueLiteral}`];
        }
        const joined = stmts.flatMap((s) => s.lines).join(eol);
        return joined ? joined.replace(/(?:\r?\n)*$/, eol) : "";
      }
    }
    if (valueLiteral === null) return src;
    stmts.splice(firstTableStmtIdx, 0, {
      table: null,
      clean: `${key} = ${valueLiteral}`,
      lines: [`${key} = ${valueLiteral}`],
    });
    return stmts.flatMap((s) => s.lines).join(eol).replace(/(?:\r?\n)*$/, eol);
  } catch {
    const lines = src.length ? src.split(/\r?\n/) : [];
    const escapedKey = String(key).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const keyRe = new RegExp(`^\\s*${escapedKey}\\s*=`);
    let firstTableIdx = lines.findIndex((l) => /^\s*\[/.test(l));
    if (firstTableIdx < 0) firstTableIdx = lines.length;
    for (let i = 0; i < firstTableIdx; i += 1) {
      if (keyRe.test(lines[i])) {
        if (valueLiteral === null) lines.splice(i, 1);
        else lines[i] = `${key} = ${valueLiteral}`;
        return lines.join(eol).replace(/(?:\r?\n)*$/, eol);
      }
    }
    if (valueLiteral === null) return src;
    lines.splice(firstTableIdx, 0, `${key} = ${valueLiteral}`);
    return lines.join(eol).replace(/(?:\r?\n)*$/, eol);
  }
}

/**
 * [ZH] 将用户在面板中调整的模型、思考强度与极速模式原子持久化至本机配置，并同步写入对应厂商真实配置文件（`~/.claude/settings.json`、`~/.codex/config.toml`）
 * [EN] Atomically persist vendor model/effort/fastMode and sync real native vendor config files (~/.claude/settings.json, ~/.codex/config.toml)
 */
function applyVendorRuntimeConfig({
  vendor = "antigravity",
  modelId = "",
  thinkingEffort = "",
  fastMode,
  changedField = "",
  baseHome = HOME,
} = {}) {
  const normVendor = normalizeVendorId(vendor);
  const storePath = resolveRuntimePrefsStorePath(baseHome);
  const liveCodex = normVendor === "codex" ? discoverLiveCodexModelsFromDisk(baseHome) : null;
  let nextState = null;
  let activeSpec = null;

  withFileLockSync(storePath, () => {
    const cur = readRuntimeModelEffortState(baseHome);
    const prevModelId = cur.modelByVendor[normVendor];
    const targetModel = modelId
      ? resolveVendorModelEntry(normVendor, modelId, baseHome)
      : resolveVendorModelEntry(normVendor, prevModelId, baseHome);
    let nextFast = typeof fastMode === "boolean" ? fastMode : Boolean(cur.fastByVendor[normVendor]);
    let nextEffort = thinkingEffort
      ? clampEffortForModel(targetModel, thinkingEffort, cur.effortByVendor[normVendor])
      : clampEffortForModel(targetModel, cur.effortByVendor[normVendor]);

    // Codex OAuth / Claude Sonnet·Haiku 等无独立 fast 通道的模型：开启极速真实切至 low 推理档位，调高推理档位自动关闭极速
    if (normVendor !== "antigravity" && !targetModel.supportsDedicatedFast) {
      if (changedField === "fastMode" && nextFast) {
        nextEffort = clampEffortForModel(targetModel, "low", nextEffort);
      } else if ((changedField === "effort" || changedField === "thinkingEffort") && nextFast && nextEffort !== "low") {
        nextFast = false;
      }
    }

    activeSpec = resolveVendorRuntimeExecutionSpec({
      vendor: normVendor,
      modelId: targetModel.id,
      thinkingEffort: nextEffort,
      fastMode: nextFast,
      baseHome,
    });

    nextState = {
      vendor: normVendor,
      modelByVendor: { ...cur.modelByVendor, [normVendor]: activeSpec.catalogModelId },
      effortByVendor: { ...cur.effortByVendor, [normVendor]: activeSpec.thinkingEffort },
      fastByVendor: { ...cur.fastByVendor, [normVendor]: activeSpec.fastMode },
      updatedAt: Date.now(),
    };
    atomicWriteTextSync(storePath, JSON.stringify(nextState, null, 2) + "\n", { defaultMode: 0o600 });
  });

  const syncedFiles = [storePath];

  // 1) Claude 真实后台同步：原子更新 ~/.claude/settings.json（保留全部 hooks 与既有字段，仅更新经 Claude 2.1 二进制 schema 验证的合法键）
  if (normVendor === "claude" && activeSpec) {
    const claudeSettingsPath = path.join(baseHome || HOME, ".claude", "settings.json");
    try {
      withFileLockSync(claudeSettingsPath, () => {
        let existing = {};
        if (fs.existsSync(claudeSettingsPath)) {
          const raw = fs.readFileSync(claudeSettingsPath, "utf8").trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("Malformed settings.json");
            }
            existing = parsed;
          }
        }
        const updated = {
          ...existing,
          alwaysThinkingEnabled: true,
          effortLevel: activeSpec.thinkingEffort,
        };
        if (changedField === "model" || existing.model) {
          updated.model = activeSpec.cliModelId;
        }
        if (activeSpec.supportsDedicatedFast) {
          updated.fastMode = Boolean(activeSpec.fastMode);
        } else if (Object.prototype.hasOwnProperty.call(updated, "fastMode")) {
          updated.fastMode = false;
        }
        atomicWriteTextSync(claudeSettingsPath, JSON.stringify(updated, null, 2) + "\n", {
          defaultMode: 0o600,
        });
        syncedFiles.push(claudeSettingsPath);
      });
    } catch {}
  }

  // 2) Codex 真实后台同步：原子更新 ~/.codex/config.toml 顶层 `model_reasoning_effort` 与 `service_tier`（有 `models_cache.json` 时严格校验模型与 `service_tiers` 合法性）
  if (normVendor === "codex" && activeSpec) {
    const codexTomlPath = path.join(baseHome || HOME, ".codex", "config.toml");
    try {
      withFileLockSync(codexTomlPath, () => {
        let raw = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, "utf8") : "";
        raw = upsertTopLevelTomlKey(raw, "model_reasoning_effort", JSON.stringify(activeSpec.thinkingEffort));
        const modelEntitled =
          !liveCodex || liveCodex.allEntitledSlugs.has(String(activeSpec.cliModelId || "").toLowerCase());
        if (changedField === "model" && modelEntitled) {
          raw = upsertTopLevelTomlKey(raw, "model", JSON.stringify(activeSpec.cliModelId));
        }
        const topHead = extractTopLevelTomlHead(raw);
        const liveModelEntry = liveCodex?.models?.find(
          (m) => m.id.toLowerCase() === String(activeSpec.cliModelId || "").toLowerCase()
        );
        const allowPriorityTier = !liveCodex || Boolean(liveModelEntry?.supportsPriorityTier);
        if (activeSpec.fastMode && activeSpec.supportsDedicatedFast) {
          raw = upsertTopLevelTomlKey(raw, "service_tier", '"fast"');
        } else if (liveCodex && !activeSpec.supportsDedicatedFast) {
          raw = upsertTopLevelTomlKey(raw, "service_tier", null);
        } else if (!activeSpec.fastMode && /^\s*service_tier\s*=\s*"fast"/im.test(topHead)) {
          raw = upsertTopLevelTomlKey(raw, "service_tier", allowPriorityTier ? '"priority"' : null);
        }
        atomicWriteTextSync(codexTomlPath, raw, { defaultMode: 0o600 });
        syncedFiles.push(codexTomlPath);
      });
    } catch {}
  }

  const full = readRuntimeModelEffortState(baseHome);
  return {
    ok: true,
    vendor: normVendor,
    spec: activeSpec,
    state: full,
    syncedFiles,
  };
}

function buildModelEffortContinuationDirective({
  sourceVendor = "antigravity",
  targetVendor = "antigravity",
  modelId = "",
  thinkingEffort = "high",
  fastMode = false,
  baseHome = null,
} = {}) {
  const normSource = normalizeVendorId(sourceVendor);
  const spec = resolveVendorRuntimeExecutionSpec({
    vendor: targetVendor,
    modelId,
    thinkingEffort,
    fastMode,
    baseHome,
  });
  const crossVendor = normSource !== spec.vendor;
  return {
    targetVendor: spec.vendor,
    modelId: spec.catalogModelId,
    cliModelId: spec.cliModelId,
    modelLabel: spec.modelLabel,
    thinkingEffort: spec.thinkingEffort,
    fastMode: spec.fastMode,
    orcaLaunchChoice: spec.orcaLaunchChoice,
    cliArgs: spec.cliArgs,
    cliPreview: spec.cliPreview,
    crossVendor,
    directiveLine: `[Execution Target: ${VENDOR_MODEL_CATALOG[spec.vendor].name} · Model: ${spec.modelLabel} (${spec.cliModelId}) · Thinking Effort: ${spec.thinkingEffort.toUpperCase()}${spec.fastMode ? " · Mode: FAST" : ""}${crossVendor ? ` · In-Session Continuation from ${VENDOR_MODEL_CATALOG[normSource].name}` : ""}]`,
  };
}

module.exports = {
  VENDOR_ORDER,
  THINKING_EFFORT_TIERS,
  VENDOR_MODEL_CATALOG,
  discoverLiveCodexModelsFromDisk,
  getDynamicVendorModelCatalog,
  normalizeVendorId,
  clampEffortForModel,
  normalizeThinkingEffort,
  resolveVendorModelEntry,
  formatEffortShortLabel,
  resolveVendorRuntimeExecutionSpec,
  readRuntimeModelEffortState,
  applyVendorRuntimeConfig,
  buildModelEffortContinuationDirective,
};
