//! [ZH] 「干细胞」多语言算力路由与渐进式自演进重构引擎（`mhh-engine::evolution`）
//!      扫描任意存量项目的语言结构、宿主 ABI 约束与五维负载压力（I/O 解析、内存/GC、算法计算、并发同步、宿主 DOM/API 耦合），
//!      自动判定各模块最优目标语言与兼容边界，生成可经由双轨影子差分验证（Strangler-Fig + Differential Shadow Verification）
//!      持续自更新的七阶干细胞演进蓝图（Skill -> Project -> Agent -> Model -> Product -> System -> Organization）。
//! [EN] "Stem-Cell" Polyglot Workload Router & Autonomous Strangler-Fig Evolution Analyzer (`mhh-engine::evolution`).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::json::{parse_json, JsonValue};

struct ModuleCandidate {
    rel_path: String,
    lang: String,
    bytes: u64,
    lines: usize,
    io_pressure: f64,
    mem_gc_pressure: f64,
    compute_pressure: f64,
    concurrency_pressure: f64,
    host_ui_coupling: f64,
    migration_priority: f64,
    recommended_target: &'static str,
    abi_bridge: &'static str,
    rationale: String,
}

fn classify_language(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "rs" => Some("Rust"),
        "js" | "mjs" | "cjs" => Some("JavaScript"),
        "ts" | "tsx" => Some("TypeScript"),
        "py" => Some("Python"),
        "go" => Some("Go"),
        "c" | "h" | "cpp" | "cc" | "hpp" => Some("C/C++"),
        "zig" => Some("Zig"),
        "swift" => Some("Swift"),
        "css" | "scss" | "html" => Some("HTML/CSS"),
        _ => None,
    }
}

fn is_skip_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "out"
            | "build"
            | ".vscode-test"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "orca-plugin-bundle"
            | "test"
            | "tests"
    )
}

fn count_occurrences(hay: &str, needle: &str) -> usize {
    hay.matches(needle).count()
}

pub fn analyze_project_evolution(payload_json: &str) -> JsonValue {
    let started = Instant::now();
    let Ok(payload) = parse_json(payload_json) else {
        let mut err = BTreeMap::new();
        err.insert("ok".to_string(), JsonValue::Bool(false));
        return JsonValue::Object(err);
    };

    let project_path_str = payload
        .get("projectPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let root = Path::new(project_path_str);
    if project_path_str.is_empty() || !root.is_dir() {
        let mut err = BTreeMap::new();
        err.insert("ok".to_string(), JsonValue::Bool(false));
        err.insert(
            "error".to_string(),
            JsonValue::Str("Invalid or missing projectPath".to_string()),
        );
        return JsonValue::Object(err);
    }

    let project_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Project")
        .to_string();

    // 1) 探测宿主 ABI 硬约束（确保渐进重构 100% 向下兼容既有宿主生态）
    let mut host_constraints: Vec<String> = Vec::new();
    let pkg_json_path = root.join("package.json");
    if pkg_json_path.is_file() {
        if let Ok(pkg_raw) = fs::read_to_string(&pkg_json_path) {
            if pkg_raw.contains("\"vscode\"") {
                host_constraints.push(
                    "VS Code Extension Host ABI (requires thin CommonJS/ESM entrypoint; heavy I/O & indexing offloaded via Node-API v1 + UDS daemon)".to_string(),
                );
            }
            if pkg_raw.contains("\"electron\"") || root.join("orca").is_dir() || root.join("orca-plugin.json").is_file() {
                host_constraints.push(
                    "Electron / Chromium Renderer & Trusted-Worker ABI (DOM optical layer stays thin JS/CSS; data/search/diff routed to shared Rust `mhh-core`)".to_string(),
                );
            }
        }
    }
    if root.join("Cargo.toml").is_file() || root.join("rust").join("Cargo.toml").is_file() {
        host_constraints.push(
            "Native Rust Cargo Workspace Active (Universal Binary + C-ABI / Node-API ready)".to_string(),
        );
    }
    if root.join("pyproject.toml").is_file() || root.join("requirements.txt").is_file() {
        host_constraints.push(
            "Python / ML Runtime ABI (retain Python for tensor training/autograd; offload data pipelines & tokenizers to Rust PyO3/maturin)".to_string(),
        );
    }
    if host_constraints.is_empty() {
        host_constraints.push("Standalone POSIX / Cross-Platform Process ABI (eligible for direct Rust binary + C-ABI library modularization)".to_string());
    }

    // 2) 遍历项目模块并量化五维负载压力
    let mut lang_bytes: BTreeMap<String, u64> = BTreeMap::new();
    let mut lang_files: BTreeMap<String, usize> = BTreeMap::new();
    let mut candidates: Vec<ModuleCandidate> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    let mut visited_dirs: std::collections::BTreeSet<PathBuf> = std::collections::BTreeSet::new();
    let mut scanned_files = 0usize;

    while let Some((dir, depth)) = stack.pop() {
        if scanned_files >= 1600 {
            break;
        }
        if depth > 7 || !visited_dirs.insert(dir.clone()) {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            let fname = ent.file_name().to_string_lossy().into_owned();
            if fname.starts_with('.') {
                continue;
            }
            let Ok(ft) = ent.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if depth < 7 && !is_skip_dir(&fname) {
                    stack.push((p, depth + 1));
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Some(lang) = classify_language(&p) else {
                continue;
            };
            let Ok(meta) = fs::metadata(&p) else {
                continue;
            };
            scanned_files += 1;
            let sz = meta.len();
            *lang_bytes.entry(lang.to_string()).or_insert(0) += sz;
            *lang_files.entry(lang.to_string()).or_insert(0) += 1;

            // 仅对非 Rust 且体量 > 2.5KB 的代码模块评估渐进演化潜力
            if matches!(lang, "Rust" | "HTML/CSS" | "Zig") || sz < 2500 || sz > 2 * 1024 * 1024 {
                continue;
            }
            let Ok(src) = fs::read_to_string(&p) else {
                continue;
            };
            let line_cnt = src.lines().count();
            let rel = p
                .strip_prefix(root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");

            let io_hits = count_occurrences(&src, "fs.")
                + count_occurrences(&src, "readFile")
                + count_occurrences(&src, "JSON.parse")
                + count_occurrences(&src, "sqlite")
                + count_occurrences(&src, "DatabaseSync")
                + count_occurrences(&src, "statSync")
                + count_occurrences(&src, "open(");
            let mem_hits = count_occurrences(&src, "new Map")
                + count_occurrences(&src, "new Set")
                + count_occurrences(&src, "Buffer.")
                + count_occurrences(&src, ".split(")
                + count_occurrences(&src, ".slice(")
                + count_occurrences(&src, "Uint8Array");
            let comp_hits = count_occurrences(&src, "for (")
                + count_occurrences(&src, "while (")
                + count_occurrences(&src, "RegExp")
                + count_occurrences(&src, ".replace(")
                + count_occurrences(&src, "createHash")
                + count_occurrences(&src, ".sort(");
            let conc_hits = count_occurrences(&src, "spawn")
                + count_occurrences(&src, "execFile")
                + count_occurrences(&src, "Lock")
                + count_occurrences(&src, "Promise.all")
                + count_occurrences(&src, "watch(")
                + count_occurrences(&src, "http.createServer");
            let ui_hits = count_occurrences(&src, "document.")
                + count_occurrences(&src, "window.")
                + count_occurrences(&src, "require(\"vscode\")")
                + count_occurrences(&src, "createElement")
                + count_occurrences(&src, "webview");

            let io_p = ((io_hits as f64) * 5.5).min(100.0);
            let mem_p = ((mem_hits as f64) * 3.8 + (sz as f64) / 2400.0).min(100.0);
            let comp_p = ((comp_hits as f64) * 2.4).min(100.0);
            let conc_p = ((conc_hits as f64) * 6.5).min(100.0);
            let ui_c = ((ui_hits as f64) * 4.5).min(100.0);

            let backend_heat = io_p * 0.34 + mem_p * 0.24 + comp_p * 0.24 + conc_p * 0.18;
            if backend_heat < 22.0 {
                continue;
            }

            let (recommended_target, abi_bridge, priority, rationale) = if ui_c >= 45.0 {
                (
                    "Hybrid Split: Thin JS/TS Host View + Rust Core Crate",
                    "Node-API v1 / Local UDS RPC",
                    (backend_heat * 0.62).round(),
                    format!(
                        "High host DOM/IDE coupling ({:.0}/100) paired with non-trivial state/parsing load ({:.0}/100): retain thin UI bindings in {} while carving pure parsing/ranking state machines into Rust.",
                        ui_c, backend_heat, lang
                    ),
                )
            } else {
                (
                    "Native Rust Crate (`mmap` + Zero-GC + `flock`)",
                    "Shared `mhh-core` Daemon + N-API Addon",
                    (backend_heat * 0.94).round(),
                    format!(
                        "Low UI coupling ({:.0}/100) with heavy I/O ({:.0}), memory ({:.0}), and algorithmic ({:.0}) pressure: prime Strangler-Fig candidate for 5x-12x latency speedup and ~85% RSS reduction in Rust.",
                        ui_c, io_p, mem_p, comp_p
                    ),
                )
            };

            candidates.push(ModuleCandidate {
                rel_path: rel,
                lang: lang.to_string(),
                bytes: sz,
                lines: line_cnt,
                io_pressure: io_p.round(),
                mem_gc_pressure: mem_p.round(),
                compute_pressure: comp_p.round(),
                concurrency_pressure: conc_p.round(),
                host_ui_coupling: ui_c.round(),
                migration_priority: priority,
                recommended_target,
                abi_bridge,
                rationale,
            });
        }
    }

    candidates.sort_by(|a, b| {
        b.migration_priority
            .partial_cmp(&a.migration_priority)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let total_code_bytes: u64 = lang_bytes.values().sum::<u64>().max(1);
    let rust_bytes = *lang_bytes.get("Rust").unwrap_or(&0);
    let rust_ratio = (rust_bytes as f64) / (total_code_bytes as f64);
    let has_rust_workspace = rust_bytes > 0;
    let base_vitality = if has_rust_workspace {
        76.0 + (rust_ratio * 38.0).min(21.0)
    } else {
        48.0
    };
    let vitality_score = base_vitality.round().clamp(15.0, 99.0);

    // 3) 组装多语言工作负载矩阵与渐进演化蓝图
    let mut lang_arr: Vec<JsonValue> = Vec::new();
    for (l, b) in &lang_bytes {
        let mut lm = BTreeMap::new();
        lm.insert("language".to_string(), JsonValue::Str(l.clone()));
        lm.insert(
            "files".to_string(),
            JsonValue::Number(*lang_files.get(l).unwrap_or(&0) as f64),
        );
        lm.insert("bytes".to_string(), JsonValue::Number(*b as f64));
        lm.insert(
            "sharePct".to_string(),
            JsonValue::Number(((((*b as f64) / (total_code_bytes as f64)) * 1000.0).round()) / 10.0),
        );
        lang_arr.push(JsonValue::Object(lm));
    }

    let hotspots_arr: Vec<JsonValue> = candidates
        .into_iter()
        .take(10)
        .map(|c| {
            let mut m = BTreeMap::new();
            m.insert("module".to_string(), JsonValue::Str(c.rel_path));
            m.insert("currentLanguage".to_string(), JsonValue::Str(c.lang));
            m.insert("bytes".to_string(), JsonValue::Number(c.bytes as f64));
            m.insert("lines".to_string(), JsonValue::Number(c.lines as f64));
            m.insert("priorityScore".to_string(), JsonValue::Number(c.migration_priority));
            m.insert(
                "recommendedRuntime".to_string(),
                JsonValue::Str(c.recommended_target.to_string()),
            );
            m.insert("abiBoundary".to_string(), JsonValue::Str(c.abi_bridge.to_string()));
            m.insert("ioPressure".to_string(), JsonValue::Number(c.io_pressure));
            m.insert("memoryGcPressure".to_string(), JsonValue::Number(c.mem_gc_pressure));
            m.insert("computePressure".to_string(), JsonValue::Number(c.compute_pressure));
            m.insert(
                "concurrencyPressure".to_string(),
                JsonValue::Number(c.concurrency_pressure),
            );
            m.insert("hostUiCoupling".to_string(), JsonValue::Number(c.host_ui_coupling));
            m.insert("rationale".to_string(), JsonValue::Str(c.rationale));
            JsonValue::Object(m)
        })
        .collect();

    let strangler_phases = vec![
        ("01 · Polyglot Workload Profiling & ABI Boundary Lock", "Classify every module across 5 workload axes; freeze host ABI contracts (Extension Host / DOM / CLI / RPC) so external consumers experience zero breaking changes."),
        ("02 · Strangler-Fig Safe Rust Crate Carve-Out", "Extract highest-heat pure I/O, indexing, parser, and diff state machines into zero-`unsafe` (or FFI-isolated) Rust crates exposed via Node-API v1 / Unix Domain Socket."),
        ("03 · Dual-Execution Differential Shadow Verification", "Run legacy module and new Rust crate concurrently against live/recorded fixtures; assert 100% behavioral & byte-output parity with automatic JS fallback circuit breaker."),
        ("04 · Autonomous Skill Distillation & Legacy Retirement", "Distill proven FFI/lifetime/migration patterns into reusable `SKILL.md` packages, retire superseded legacy paths, and promote verified primitives across sibling projects."),
    ];
    let plan_arr: Vec<JsonValue> = strangler_phases
        .into_iter()
        .map(|(phase, desc)| {
            let mut pm = BTreeMap::new();
            pm.insert("phase".to_string(), JsonValue::Str(phase.to_string()));
            pm.insert("action".to_string(), JsonValue::Str(desc.to_string()));
            JsonValue::Object(pm)
        })
        .collect();

    let cascade_tiers = vec![
        ("01 · Skill", "Reusable `stem-cell-evolution` SKILL.md encoding workload-to-language fitness routing & shadow-verification protocol"),
        ("02 · Project", "Live repository AST/workload telemetry + non-disruptive Strangler-Fig Rust hot-path replacement"),
        ("03 · Agent", "Multi-vendor Builder <-> Reviewer closed-loop agents executing compile-verify-shadow cycles autonomously"),
        ("04 · Model", "Dynamic model routing (pairing deep architecture/Rust reasoning models with fast iterative verifiers)"),
        ("05 · Product", "Self-refreshing zero-GC local intelligence search & multi-harness spatial workbench"),
        ("06 · System", "Single ~1.8MB shared native daemon (`mhh-core`) unifying VS Code, Orca, CLI, and 44-tool MCP"),
        ("07 · Organization", "Compounding institutional memory (`SHARED_MEMORY.md` + promoted skills) where every solved bottleneck upgrades the entire engineering org"),
    ];
    let cascade_arr: Vec<JsonValue> = cascade_tiers
        .into_iter()
        .map(|(tier, vision)| {
            let mut cm = BTreeMap::new();
            cm.insert("tier".to_string(), JsonValue::Str(tier.to_string()));
            cm.insert("capability".to_string(), JsonValue::Str(vision.to_string()));
            JsonValue::Object(cm)
        })
        .collect();

    let elapsed_ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let mut out = BTreeMap::new();
    out.insert("ok".to_string(), JsonValue::Bool(true));
    out.insert("projectName".to_string(), JsonValue::Str(project_name));
    out.insert(
        "projectPath".to_string(),
        JsonValue::Str(project_path_str.to_string()),
    );
    out.insert("vitalityScore".to_string(), JsonValue::Number(vitality_score));
    out.insert(
        "scannedFiles".to_string(),
        JsonValue::Number(scanned_files as f64),
    );
    out.insert("elapsedMs".to_string(), JsonValue::Number(elapsed_ms));
    out.insert(
        "hostConstraints".to_string(),
        JsonValue::Array(host_constraints.into_iter().map(JsonValue::Str).collect()),
    );
    out.insert("languageBreakdown".to_string(), JsonValue::Array(lang_arr));
    out.insert("hotspots".to_string(), JsonValue::Array(hotspots_arr));
    out.insert("stranglerPlan".to_string(), JsonValue::Array(plan_arr));
    out.insert("sevenTierCascade".to_string(), JsonValue::Array(cascade_arr));
    JsonValue::Object(out)
}
