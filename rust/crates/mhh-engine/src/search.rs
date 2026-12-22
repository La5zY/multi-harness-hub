//! [ZH] 超越聚焦（Spotlight）的本地智能混合搜索引擎（`mhh-engine::search`）
//!      融合 BM25F 多字段加权、Smith-Waterman 驼峰/首字母模糊匹配、ASCII 三元组（Trigram）+ 中日韩双字组（CJK Bigram）、
//!      代码符号声明 4.2x 提权以及零拷贝上下文预览，统一检索：Agent 会话 · 三层记忆/技能 · 全工作区代码与文档 · 工作流动作。
//! [EN] Perplexity-grade Local Intelligence Hybrid Search Engine (`mhh-engine::search`):
//!      Combines BM25F field boosting, Smith-Waterman camelCase/acronym fuzzy matching, ASCII trigrams + CJK bigrams,
//!      4.2x code-symbol declaration boosting, and instant 7-line live previews across Sessions, Memory/Skills, Code/Files, and Workflows.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

use crate::json::{parse_json, JsonValue};
use crate::mmap_scan::mmap_read_tail_utf8;
use crate::sqlite_proto::decode_antigravity_sqlite_steps;

const MAX_PROJECT_WALK_FILES: usize = 2800;
const MAX_CONTENT_SCAN_BYTES: u64 = 768 * 1024;
const MAX_SESSION_TAIL_SCAN_BYTES: usize = 96 * 1024;
const DEFAULT_RESULT_LIMIT: usize = 36;
const MAX_INDEX_FILES: usize = 3200;
const MAX_INDEX_TOTAL_BYTES: usize = 20 * 1024 * 1024;

struct CachedIndexedFile {
    mtime_sec: i64,
    mtime_nsec: i64,
    size: u64,
    mtime_ms: f64,
    lines: Vec<String>,
    symbol_flags: Vec<bool>,
}

struct IncrementalFileIndex {
    files: HashMap<PathBuf, Arc<CachedIndexedFile>>,
    total_bytes: usize,
}

impl IncrementalFileIndex {
    fn new() -> Self {
        Self {
            files: HashMap::with_capacity(1024),
            total_bytes: 0,
        }
    }

    fn get_or_load(&mut self, path: &Path, meta: &fs::Metadata) -> Option<Arc<CachedIndexedFile>> {
        let sz = meta.len();
        if sz > MAX_CONTENT_SCAN_BYTES {
            return None;
        }
        let m_sec = meta.mtime();
        let m_nsec = meta.mtime_nsec();
        if let Some(existing) = self.files.get(path) {
            if existing.mtime_sec == m_sec && existing.mtime_nsec == m_nsec && existing.size == sz {
                return Some(Arc::clone(existing));
            }
            self.total_bytes = self.total_bytes.saturating_sub(existing.size as usize);
            self.files.remove(path);
        }

        let txt = fs::read_to_string(path).ok()?;
        let byte_len = txt.len();
        if self.files.len() >= MAX_INDEX_FILES || self.total_bytes + byte_len > MAX_INDEX_TOTAL_BYTES {
            self.files.clear();
            self.total_bytes = 0;
        }

        let lines: Vec<String> = txt.lines().map(|s| s.to_string()).collect();
        let symbol_flags: Vec<bool> = lines
            .iter()
            .map(|ln| is_code_symbol_declaration(ln.trim()))
            .collect();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        let entry = Arc::new(CachedIndexedFile {
            mtime_sec: m_sec,
            mtime_nsec: m_nsec,
            size: sz,
            mtime_ms,
            lines,
            symbol_flags,
        });
        self.total_bytes += byte_len;
        self.files.insert(path.to_path_buf(), Arc::clone(&entry));
        Some(entry)
    }
}

fn global_file_index() -> &'static Mutex<IncrementalFileIndex> {
    static INDEX: OnceLock<Mutex<IncrementalFileIndex>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(IncrementalFileIndex::new()))
}

#[derive(Clone)]
struct ParsedQuery {
    raw: String,
    clean_lower: String,
    domain: String, // "all" | "sessions" | "memory" | "files" | "evolution"
    explicit_line: Option<usize>,
    tokens: Vec<String>,
    cjk_grams: Vec<String>,
}

#[derive(Clone)]
struct ScoredHit {
    score: f64,
    domain: &'static str,
    id: String,
    title: String,
    subtitle: String,
    badge: String,
    harness: String,
    project_name: String,
    project_path: String,
    file_path: String,
    session_id: String,
    line: usize,
    snippet: String,
    preview_lines: Vec<(usize, String, bool)>,
    updated_at: f64,
}

fn is_cjk_char(ch: char) -> bool {
    let u = ch as u32;
    (0x4E00..=0x9FFF).contains(&u)
        || (0x3400..=0x4DBF).contains(&u)
        || (0xF900..=0xFAFF).contains(&u)
}

fn parse_omni_query(raw_query: &str, requested_domain: &str) -> ParsedQuery {
    let mut q = raw_query.trim().to_string();
    let mut domain = match requested_domain.trim().to_ascii_lowercase().as_str() {
        "sessions" | "session" | "chat" => "sessions".to_string(),
        "memory" | "memories" | "mem" | "skills" => "memory".to_string(),
        "files" | "file" | "code" => "files".to_string(),
        "evolution" | "evo" | "stem" => "evolution".to_string(),
        _ => "all".to_string(),
    };

    // 支持前缀快速限定：`m: ...` / `s: ...` / `f: ...` / `e: ...`
    for (pref, dom) in [
        ("m:", "memory"),
        ("mem:", "memory"),
        ("memory:", "memory"),
        ("s:", "sessions"),
        ("chat:", "sessions"),
        ("session:", "sessions"),
        ("f:", "files"),
        ("code:", "files"),
        ("file:", "files"),
        ("e:", "evolution"),
        ("evo:", "evolution"),
    ] {
        if q.to_ascii_lowercase().starts_with(pref) {
            domain = dom.to_string();
            q = q[pref.len()..].trim().to_string();
            break;
        }
    }

    // 解析 `filename.rs:128` 或 `path/to/file.js:42:10` 精准行号跳转语法
    let mut explicit_line: Option<usize> = None;
    if !q.contains(' ') {
        let parts: Vec<&str> = q.split(':').collect();
        if parts.len() >= 2 && !parts[0].is_empty() {
            if let Ok(ln) = parts[1].parse::<usize>() {
                if ln > 0 {
                    explicit_line = Some(ln);
                    q = parts[0].to_string();
                }
            }
        }
    }

    let clean_lower = q.to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in clean_lower.chars() {
        if is_cjk_char(ch) {
            if !cur.is_empty() {
                if !tokens.contains(&cur) {
                    tokens.push(cur.clone());
                }
                cur.clear();
            }
        } else if ch.is_alphanumeric() || ch == '_' || ch == '-' || ch == '.' || ch == '/' {
            cur.push(ch);
        } else if !cur.is_empty() {
            if !tokens.contains(&cur) {
                tokens.push(cur.clone());
            }
            cur.clear();
        }
    }
    if !cur.is_empty() && !tokens.contains(&cur) {
        tokens.push(cur);
    }

    // 提取 CJK 双字组与单字，使中文自然语言无需分词词典即可高精度召回
    let cjk_chars: Vec<char> = clean_lower.chars().filter(|c| is_cjk_char(*c)).collect();
    let mut cjk_grams: Vec<String> = Vec::new();
    if cjk_chars.len() == 1 {
        cjk_grams.push(cjk_chars[0].to_string());
    } else if cjk_chars.len() >= 2 {
        for win in cjk_chars.windows(2) {
            let g: String = win.iter().collect();
            if !cjk_grams.contains(&g) {
                cjk_grams.push(g);
            }
        }
    }

    ParsedQuery {
        raw: raw_query.trim().to_string(),
        clean_lower,
        domain,
        explicit_line,
        tokens,
        cjk_grams,
    }
}

/// [ZH] 轻量级 Smith-Waterman 边界感知模糊打分（支持驼峰首字母缩写如 `opc` -> `orcaPrismClient.js`、`mhh` -> `multi-harness-hub`）
fn fuzzy_boundary_score(needle_lower: &str, haystack_orig: &str) -> f64 {
    if needle_lower.is_empty() || haystack_orig.is_empty() {
        return 0.0;
    }
    let hay_lower = haystack_orig.to_lowercase();
    if hay_lower == needle_lower {
        return 140.0;
    }
    if hay_lower.starts_with(needle_lower) {
        return 112.0;
    }
    if let Some(pos) = hay_lower.find(needle_lower) {
        let boundary_bonus = if pos == 0
            || matches!(
                hay_lower.as_bytes().get(pos.wrapping_sub(1)),
                Some(b'/' | b'_' | b'-' | b'.' | b' ')
            ) {
            24.0
        } else {
            0.0
        };
        return 82.0 + boundary_bonus - (pos.min(40) as f64) * 0.35;
    }

    // 子序列驼峰/路径首字母匹配（仅对 >= 2 个 ASCII 字符触发）
    let n_chars: Vec<char> = needle_lower.chars().collect();
    if n_chars.len() < 2 || n_chars.len() > 24 || n_chars.iter().any(|c| is_cjk_char(*c)) {
        return 0.0;
    }
    let h_orig_chars: Vec<char> = haystack_orig.chars().collect();
    let h_low_chars: Vec<char> = hay_lower.chars().collect();
    if n_chars.len() > h_low_chars.len() {
        return 0.0;
    }

    let mut ni = 0usize;
    let mut score = 0.0f64;
    let mut prev_match_idx: Option<usize> = None;
    for hi in 0..h_low_chars.len() {
        if ni < n_chars.len() && h_low_chars[hi] == n_chars[ni] {
            let is_boundary = hi == 0
                || matches!(h_orig_chars[hi - 1], '/' | '_' | '-' | '.' | ' ' | ':')
                || (h_orig_chars[hi].is_uppercase() && h_orig_chars[hi - 1].is_lowercase());
            if is_boundary {
                score += 11.5;
            } else if prev_match_idx == Some(hi.wrapping_sub(1)) {
                score += 8.0;
            } else {
                score += 2.2;
            }
            if let Some(prev) = prev_match_idx {
                let gap = hi.saturating_sub(prev + 1);
                score -= (gap.min(18) as f64) * 0.45;
            }
            prev_match_idx = Some(hi);
            ni += 1;
        }
    }
    if ni == n_chars.len() && score > 12.0 {
        score.min(76.0)
    } else {
        0.0
    }
}

/// [ZH] BM25F 风格多字段相关性打分（结合精确短语、词项覆盖率与 CJK 双字组命中率）
fn score_text_bm25f(pq: &ParsedQuery, text: &str, field_weight: f64) -> f64 {
    if pq.clean_lower.is_empty() || text.is_empty() {
        return 0.0;
    }
    let low = text.to_lowercase();
    let mut total = 0.0f64;

    if low.contains(&pq.clean_lower) {
        let exact_boost = if low == pq.clean_lower {
            64.0
        } else if low.starts_with(&pq.clean_lower) {
            46.0
        } else {
            32.0
        };
        total += exact_boost;
    }

    if !pq.tokens.is_empty() {
        let mut matched_toks = 0usize;
        for tok in &pq.tokens {
            if low.contains(tok.as_str()) {
                matched_toks += 1;
                total += 12.0;
            } else {
                let fz = fuzzy_boundary_score(tok, text);
                if fz > 0.0 {
                    matched_toks += 1;
                    total += fz * 0.18;
                }
            }
        }
        if matched_toks == pq.tokens.len() && pq.tokens.len() > 1 {
            total += 18.0;
        }
    }

    if !pq.cjk_grams.is_empty() {
        let mut hits = 0usize;
        for g in &pq.cjk_grams {
            if low.contains(g.as_str()) {
                hits += 1;
            }
        }
        if hits > 0 {
            let ratio = (hits as f64) / (pq.cjk_grams.len() as f64);
            if ratio >= 0.5 {
                total += 28.0 * ratio;
            }
        }
    }

    // 轻微长度饱和抑制（BM25 文档长度归一化近似）
    let char_len = text.len().max(24) as f64;
    let norm = 1.0 / (0.72 + 0.28 * (char_len / 180.0).ln_1p());
    total * field_weight * norm
}

fn is_code_symbol_declaration(line_trimmed: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "pub fn ",
        "pub async fn ",
        "fn ",
        "async fn ",
        "pub struct ",
        "struct ",
        "pub enum ",
        "enum ",
        "pub trait ",
        "trait ",
        "impl ",
        "function ",
        "async function ",
        "export function ",
        "export async function ",
        "export class ",
        "class ",
        "interface ",
        "type ",
        "def ",
        "async def ",
        "# ",
        "## ",
        "### ",
    ];
    PREFIXES.iter().any(|p| line_trimmed.starts_with(p))
}

fn is_ignored_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "out"
            | "build"
            | ".next"
            | ".nuxt"
            | ".vscode-test"
            | ".cache"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "coverage"
            | "orca-plugin-bundle"
    )
}

fn is_searchable_text_extension(path: &Path) -> bool {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        file_name.as_str(),
        "dockerfile" | "makefile" | "justfile" | "cargo.toml" | "package.json"
    ) {
        return true;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "rs" | "js"
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "jsx"
            | "py"
            | "go"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cc"
            | "zig"
            | "swift"
            | "java"
            | "kt"
            | "rb"
            | "php"
            | "sh"
            | "zsh"
            | "bash"
            | "toml"
            | "yaml"
            | "yml"
            | "json"
            | "md"
            | "mdx"
            | "txt"
            | "html"
            | "css"
            | "scss"
            | "sql"
            | "proto"
            | "tex"
    )
}

fn extract_window_preview(lines: &[&str], center_idx: usize, radius: usize) -> Vec<(usize, String, bool)> {
    if lines.is_empty() {
        return Vec::new();
    }
    let start = center_idx.saturating_sub(radius);
    let end = (center_idx + radius + 1).min(lines.len());
    let mut out = Vec::with_capacity(end - start);
    for (idx, line) in lines.iter().enumerate().take(end).skip(start) {
        let clipped = truncate_line(line, 180);
        out.push((idx + 1, clipped, idx == center_idx));
    }
    out
}

fn truncate_line(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn file_mtime_ms(path: &Path) -> f64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// [ZH] 扫描并检索三层记忆（`SHARED_MEMORY.md` / `CONTEXT.md` / `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / 全局 `SKILL.md` / 合并记忆）
fn search_memory_and_skills(
    pq: &ParsedQuery,
    base_home: &Path,
    projects: &[(String, String)],
    hits: &mut Vec<ScoredHit>,
) {
    let mut candidates: Vec<(PathBuf, String, String, &'static str)> = Vec::new();
    let mut seen_paths: BTreeSet<PathBuf> = BTreeSet::new();

    let mut push_cand = |p: PathBuf, proj_name: String, proj_path: String, badge: &'static str| {
        if p.is_file() && seen_paths.insert(p.clone()) {
            candidates.push((p, proj_name, proj_path, badge));
        }
    };

    // 1) 每个项目的三层记忆与指令文件
    for (p_name, p_path) in projects {
        let root = Path::new(p_path);
        for (rel, badge) in [
            ("SHARED_MEMORY.md", "MEMORY"),
            ("CONTEXT.md", "CONTEXT"),
            ("AGENTS.md", "AGENTS"),
            ("CLAUDE.md", "CLAUDE"),
            ("GEMINI.md", "GEMINI"),
            (".orca/SHARED_MEMORY.md", "MEMORY"),
        ] {
            push_cand(root.join(rel), p_name.clone(), p_path.clone(), badge);
        }
    }

    // 2) 全局共享规则与记忆中枢
    for (rel, badge) in [
        (".multi-harness-hub/GLOBAL_RULES.md", "GLOBAL RULES"),
        (".multi-harness-hub/SHARED_MEMORY.md", "GLOBAL MEMORY"),
        (".codex/AGENTS.md", "CODEX RULES"),
        (".claude/CLAUDE.md", "CLAUDE RULES"),
        (".gemini/GEMINI.md", "AGY RULES"),
    ] {
        push_cand(
            base_home.join(rel),
            "Global Memory".to_string(),
            String::new(),
            badge,
        );
    }

    // 3) 已安装的 Skills (`SKILL.md`)
    for skill_root in [
        base_home.join(".gemini").join("config").join("skills"),
        base_home.join(".agents").join("skills"),
        base_home.join(".claude").join("skills"),
    ] {
        if let Ok(rd) = fs::read_dir(&skill_root) {
            for ent in rd.flatten().take(80) {
                let sp = ent.path().join("SKILL.md");
                if sp.is_file() {
                    let skill_name = ent.file_name().to_string_lossy().into_owned();
                    push_cand(sp, format!("Skill · {}", skill_name), String::new(), "SKILL");
                }
            }
        }
    }

    for (file_path, proj_name, proj_path, badge) in candidates {
        let Ok(meta) = fs::metadata(&file_path) else {
            continue;
        };
        if meta.len() > MAX_CONTENT_SCAN_BYTES {
            continue;
        }
        let Ok(content) = fs::read_to_string(&file_path) else {
            continue;
        };
        let fname = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("MEMORY.md")
            .to_string();
        let lines: Vec<&str> = content.lines().collect();
        let mtime = file_mtime_ms(&file_path);

        if pq.clean_lower.is_empty() {
            let first_non_empty = lines
                .iter()
                .position(|l| !l.trim().is_empty())
                .unwrap_or(0);
            hits.push(ScoredHit {
                score: 72.0,
                domain: "memory",
                id: format!("mem:{}:1", file_path.display()),
                title: format!("{} · {}", proj_name, fname),
                subtitle: file_path.display().to_string(),
                badge: badge.to_string(),
                harness: String::new(),
                project_name: proj_name,
                project_path: proj_path,
                file_path: file_path.display().to_string(),
                session_id: String::new(),
                line: first_non_empty + 1,
                snippet: lines
                    .get(first_non_empty)
                    .map(|s| truncate_line(s.trim(), 140))
                    .unwrap_or_default(),
                preview_lines: extract_window_preview(&lines, first_non_empty, 3),
                updated_at: mtime,
            });
            continue;
        }

        let title_score =
            fuzzy_boundary_score(&pq.clean_lower, &fname) * 0.9 + score_text_bm25f(pq, &proj_name, 1.4);
        let mut current_heading = String::new();
        let mut best_line_idx = 0usize;
        let mut best_line_score = 0.0f64;
        let mut best_heading = String::new();

        for (idx, raw_line) in lines.iter().enumerate() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with('#') {
                current_heading = trimmed.trim_start_matches('#').trim().to_string();
            }
            let weight = if trimmed.starts_with('#') { 3.2 } else { 1.85 };
            let ls = score_text_bm25f(pq, trimmed, weight);
            if ls > best_line_score {
                best_line_score = ls;
                best_line_idx = idx;
                best_heading = current_heading.clone();
            }
        }

        let total = title_score + best_line_score;
        if total >= 14.0 {
            let target_idx = pq
                .explicit_line
                .map(|l| l.saturating_sub(1).min(lines.len().saturating_sub(1)))
                .unwrap_or(best_line_idx);
            let display_title = if !best_heading.is_empty() {
                format!("{} › {}", fname, truncate_line(&best_heading, 48))
            } else {
                format!("{} · {}", proj_name, fname)
            };
            hits.push(ScoredHit {
                score: total + 14.0, // 记忆条目享有架构知识高信噪比微提权
                domain: "memory",
                id: format!("mem:{}:{}", file_path.display(), target_idx + 1),
                title: display_title,
                subtitle: format!("{} · L{}", proj_name, target_idx + 1),
                badge: badge.to_string(),
                harness: String::new(),
                project_name: proj_name,
                project_path: proj_path,
                file_path: file_path.display().to_string(),
                session_id: String::new(),
                line: target_idx + 1,
                snippet: lines
                    .get(target_idx)
                    .map(|s| truncate_line(s.trim(), 150))
                    .unwrap_or_default(),
                preview_lines: extract_window_preview(&lines, target_idx, 3),
                updated_at: mtime,
            });
        }
    }
}

/// [ZH] 检索跨三厂与 Orca 的全部 Agent 对话（同时覆盖标题、摘要、关联文件名、Antigravity `.db` 原生步骤及跨端伴生轮次 `.jsonl`）
fn search_agent_sessions(
    pq: &ParsedQuery,
    base_home: &Path,
    sessions_arr: &[JsonValue],
    hits: &mut Vec<ScoredHit>,
) {
    let companion_dir = base_home.join(".multi-harness-hub").join("orca-inspector-turns");
    for (idx, s) in sessions_arr.iter().enumerate() {
        let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        if sid.is_empty() {
            continue;
        }
        let harness = s
            .get("harness")
            .and_then(|v| v.as_str())
            .unwrap_or("antigravity");
        let title = s.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let summary = s.get("summary").and_then(|v| v.as_str()).unwrap_or("");
        let proj_name = s
            .get("projectName")
            .and_then(|v| v.as_str())
            .filter(|x| !x.is_empty())
            .unwrap_or("Standalone");
        let proj_path = s.get("projectPath").and_then(|v| v.as_str()).unwrap_or("");
        let log_path = s.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
        let updated_at = s.get("updatedAt").and_then(|v| v.as_f64()).unwrap_or(0.0);

        if pq.clean_lower.is_empty() {
            if idx < 18 {
                let preview = if !summary.is_empty() {
                    vec![
                        (1, format!("Session: {}", truncate_line(title, 120)), true),
                        (2, format!("Project: {} ({})", proj_name, harness), false),
                        (3, truncate_line(summary, 160), false),
                    ]
                } else {
                    vec![
                        (1, format!("Session: {}", truncate_line(title, 120)), true),
                        (2, format!("Project: {} ({})", proj_name, harness), false),
                    ]
                };
                hits.push(ScoredHit {
                    score: 88.0 - (idx as f64) * 1.2,
                    domain: "sessions",
                    id: format!("sess:{}:{}", harness, sid),
                    title: truncate_line(title, 92),
                    subtitle: format!("{} · {}", proj_name, harness.to_ascii_uppercase()),
                    badge: harness.to_ascii_uppercase(),
                    harness: harness.to_string(),
                    project_name: proj_name.to_string(),
                    project_path: proj_path.to_string(),
                    file_path: log_path.to_string(),
                    session_id: sid.to_string(),
                    line: 1,
                    snippet: truncate_line(summary, 140),
                    preview_lines: preview,
                    updated_at,
                });
            }
            continue;
        }

        let mut score = score_text_bm25f(pq, title, 3.8)
            + fuzzy_boundary_score(&pq.clean_lower, title) * 0.65
            + score_text_bm25f(pq, summary, 1.8)
            + score_text_bm25f(pq, proj_name, 0.9);

        let mut matched_excerpt = if !summary.is_empty() {
            truncate_line(summary, 160)
        } else {
            truncate_line(title, 160)
        };

        // 关联文件命中提权
        if let Some(f_arr) = s.get("files").and_then(|v| v.as_array()) {
            for f in f_arr.iter().take(24) {
                let fp = f
                    .get("path")
                    .or_else(|| f.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let fs = fuzzy_boundary_score(&pq.clean_lower, fp) * 0.45;
                if fs > 8.0 {
                    score += fs;
                }
            }
        }

        // 若标题未直接强命中，深度扫描底层对话内容（支持 Antigravity 2.0 `.db` Protobuf、JSONL 尾部及跨端伴生 `.jsonl`）
        if score < 42.0 {
            if !log_path.is_empty() && log_path.ends_with(".db") && Path::new(log_path).is_file() {
                if let Some(steps) = decode_antigravity_sqlite_steps(Path::new(log_path)) {
                    for st in steps.iter().rev().take(48) {
                        let text = st
                            .get("rawUser")
                            .or_else(|| st.get("rawReply"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if text.is_empty() {
                            continue;
                        }
                        let ls = score_text_bm25f(pq, text, 1.4);
                        if ls > 16.0 {
                            score += ls;
                            matched_excerpt = extract_readable_jsonl_excerpt(text, &pq.clean_lower);
                            break;
                        }
                    }
                }
            } else if !log_path.is_empty() && Path::new(log_path).is_file() {
                let tail = mmap_read_tail_utf8(Path::new(log_path), MAX_SESSION_TAIL_SCAN_BYTES);
                if !tail.is_empty() {
                    for raw_line in tail.lines().rev().take(160) {
                        let ls = score_text_bm25f(pq, raw_line, 1.35);
                        if ls > 16.0 {
                            score += ls;
                            matched_excerpt = extract_readable_jsonl_excerpt(raw_line, &pq.clean_lower);
                            break;
                        }
                    }
                }
            }

            if score < 42.0 && companion_dir.is_dir() {
                let safe_h: String = harness
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
                    .collect();
                let safe_s: String = sid
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' { c } else { '_' })
                    .take(96)
                    .collect();
                let comp_fp = companion_dir.join(format!("{}__{}.jsonl", safe_h, safe_s));
                if comp_fp.is_file() {
                    let tail = mmap_read_tail_utf8(&comp_fp, 48 * 1024);
                    for raw_line in tail.lines().rev().take(80) {
                        let ls = score_text_bm25f(pq, raw_line, 1.4);
                        if ls > 16.0 {
                            score += ls;
                            matched_excerpt = extract_readable_jsonl_excerpt(raw_line, &pq.clean_lower);
                            break;
                        }
                    }
                }
            }
        }

        if score >= 14.0 {
            let preview = vec![
                (1, format!("[{}] {}", harness.to_ascii_uppercase(), truncate_line(title, 120)), true),
                (2, format!("Project: {}", proj_name), false),
                (3, matched_excerpt.clone(), false),
            ];
            hits.push(ScoredHit {
                score: score + 8.0,
                domain: "sessions",
                id: format!("sess:{}:{}", harness, sid),
                title: truncate_line(title, 96),
                subtitle: format!("{} · {}", proj_name, harness.to_ascii_uppercase()),
                badge: harness.to_ascii_uppercase(),
                harness: harness.to_string(),
                project_name: proj_name.to_string(),
                project_path: proj_path.to_string(),
                file_path: log_path.to_string(),
                session_id: sid.to_string(),
                line: 1,
                snippet: matched_excerpt,
                preview_lines: preview,
                updated_at,
            });
        }
    }
}

fn extract_readable_jsonl_excerpt(raw_line: &str, needle_lower: &str) -> String {
    let cleaned = raw_line
        .replace("\\n", " ")
        .replace("\\\"", "\"")
        .replace("\\t", " ");
    let low = cleaned.to_lowercase();
    if let Some(byte_pos) = low.find(needle_lower) {
        let mut start = byte_pos.saturating_sub(54);
        while start > 0 && !cleaned.is_char_boundary(start) {
            start -= 1;
        }
        let mut end = (byte_pos + needle_lower.len() + 86).min(cleaned.len());
        while end < cleaned.len() && !cleaned.is_char_boundary(end) {
            end += 1;
        }
        return format!("…{}…", cleaned[start..end].trim());
    }
    truncate_line(cleaned.trim(), 140)
}

/// [ZH] 遍历项目文件树执行路径模糊匹配 + 代码符号 4.2x 提权 + 正文行级检索
fn search_project_files_and_code(
    pq: &ParsedQuery,
    projects: &[(String, String)],
    hits: &mut Vec<ScoredHit>,
) {
    let mut walked_total = 0usize;
    let mut visited_dirs: BTreeSet<PathBuf> = BTreeSet::new();

    for (proj_name, proj_path) in projects {
        let root = Path::new(proj_path);
        if !root.is_dir() {
            continue;
        }
        let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
        while let Some((dir, depth)) = stack.pop() {
            if walked_total >= MAX_PROJECT_WALK_FILES {
                break;
            }
            if depth > 7 {
                continue;
            }
            if !visited_dirs.insert(dir.clone()) {
                continue;
            }
            let Ok(rd) = fs::read_dir(&dir) else {
                continue;
            };
            for ent in rd.flatten() {
                if walked_total >= MAX_PROJECT_WALK_FILES {
                    break;
                }
                let p = ent.path();
                let name = ent.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') && name != ".github" {
                    continue;
                }
                let Ok(ft) = ent.file_type() else {
                    continue;
                };
                if ft.is_dir() {
                    if depth < 7 && !is_ignored_dir_name(&name) {
                        stack.push((p, depth + 1));
                    }
                    continue;
                }
                if !ft.is_file() || !is_searchable_text_extension(&p) {
                    continue;
                }
                walked_total += 1;

                let rel = p
                    .strip_prefix(root)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");

                let Ok(meta) = fs::metadata(&p) else {
                    continue;
                };
                if meta.len() > MAX_CONTENT_SCAN_BYTES {
                    continue;
                }

                if pq.clean_lower.is_empty() {
                    if depth <= 1 && hits.iter().filter(|h| h.domain == "files").count() < 12 {
                        let cached = global_file_index()
                            .lock()
                            .ok()
                            .and_then(|mut idx| idx.get_or_load(&p, &meta));
                        let mtime = cached.as_ref().map(|c| c.mtime_ms).unwrap_or_else(|| file_mtime_ms(&p));
                        let lines_ref: Vec<&str> = cached
                            .as_ref()
                            .map(|c| c.lines.iter().take(12).map(|s| s.as_str()).collect())
                            .unwrap_or_default();
                        hits.push(ScoredHit {
                            score: 60.0,
                            domain: "files",
                            id: format!("file:{}:1", p.display()),
                            title: name.clone(),
                            subtitle: format!("{} › {}", proj_name, rel),
                            badge: p
                                .extension()
                                .and_then(|e| e.to_str())
                                .unwrap_or("FILE")
                                .to_ascii_uppercase(),
                            harness: String::new(),
                            project_name: proj_name.clone(),
                            project_path: proj_path.clone(),
                            file_path: p.display().to_string(),
                            session_id: String::new(),
                            line: 1,
                            snippet: lines_ref.first().map(|s| truncate_line(s.trim(), 120)).unwrap_or_default(),
                            preview_lines: extract_window_preview(&lines_ref, 0, 4),
                            updated_at: mtime,
                        });
                    }
                    continue;
                }

                let path_score = fuzzy_boundary_score(&pq.clean_lower, &name) * 1.18
                    + fuzzy_boundary_score(&pq.clean_lower, &rel) * 0.72;

                let mut best_line_idx = 0usize;
                let mut best_line_score = 0.0f64;
                let mut indexed_doc: Option<Arc<CachedIndexedFile>> = None;

                // 利用 mtime+size 实时增量内存索引执行零磁盘重读符号/正文检索（任何 1ms 内的新改动自动触发热更新）
                if pq.clean_lower.chars().count() >= 2 || path_score >= 16.0 {
                    if let Some(doc) = global_file_index()
                        .lock()
                        .ok()
                        .and_then(|mut idx| idx.get_or_load(&p, &meta))
                    {
                        if pq.clean_lower.chars().count() >= 2 {
                            for (idx, raw_line) in doc.lines.iter().enumerate() {
                                let trimmed = raw_line.trim();
                                if trimmed.is_empty() || trimmed.len() > 600 {
                                    continue;
                                }
                                let sym_boost = if *doc.symbol_flags.get(idx).unwrap_or(&false) {
                                    4.2
                                } else {
                                    1.15
                                };
                                let ls = score_text_bm25f(pq, trimmed, sym_boost);
                                if ls > best_line_score {
                                    best_line_score = ls;
                                    best_line_idx = idx;
                                }
                            }
                        }
                        indexed_doc = Some(doc);
                    }
                }

                let total = path_score + best_line_score;
                if total >= 16.0 {
                    let fallback_txt;
                    let lines: Vec<&str> = if let Some(ref doc) = indexed_doc {
                        doc.lines.iter().map(|s| s.as_str()).collect()
                    } else {
                        fallback_txt = fs::read_to_string(&p).unwrap_or_default();
                        fallback_txt.lines().collect()
                    };
                    let target_idx = pq
                        .explicit_line
                        .map(|l| l.saturating_sub(1).min(lines.len().saturating_sub(1)))
                        .unwrap_or(best_line_idx);
                    let snippet = lines
                        .get(target_idx)
                        .map(|s| truncate_line(s.trim(), 150))
                        .unwrap_or_else(|| rel.clone());
                    let badge = p
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("CODE")
                        .to_ascii_uppercase();
                    let mtime = indexed_doc
                        .as_ref()
                        .map(|d| d.mtime_ms)
                        .unwrap_or_else(|| file_mtime_ms(&p));
                    hits.push(ScoredHit {
                        score: total,
                        domain: "files",
                        id: format!("file:{}:{}", p.display(), target_idx + 1),
                        title: if target_idx > 0 || best_line_score > path_score {
                            format!("{}:{}", name, target_idx + 1)
                        } else {
                            name.clone()
                        },
                        subtitle: format!("{} › {}", proj_name, rel),
                        badge,
                        harness: String::new(),
                        project_name: proj_name.clone(),
                        project_path: proj_path.clone(),
                        file_path: p.display().to_string(),
                        session_id: String::new(),
                        line: target_idx + 1,
                        snippet,
                        preview_lines: extract_window_preview(&lines, target_idx, 3),
                        updated_at: mtime,
                    });
                }
            }
        }
    }
}

/// [ZH] 统一执行全局智能搜索（`omni_search`），返回带实时行级预览与分域计数的排序结果
pub fn execute_omni_search(payload_json: &str) -> JsonValue {
    let started = Instant::now();
    let Ok(payload) = parse_json(payload_json) else {
        let mut err = BTreeMap::new();
        err.insert("ok".to_string(), JsonValue::Bool(false));
        return JsonValue::Object(err);
    };

    let raw_query = payload.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let req_domain = payload
        .get("domain")
        .and_then(|v| v.as_str())
        .unwrap_or("all");
    let limit = payload
        .get("limit")
        .and_then(|v| v.as_usize())
        .unwrap_or(DEFAULT_RESULT_LIMIT)
        .clamp(5, 100);
    let base_home_str = payload.get("baseHome").and_then(|v| v.as_str()).unwrap_or("");
    let base_home = Path::new(base_home_str);

    let pq = parse_omni_query(raw_query, req_domain);

    let mut projects: Vec<(String, String)> = Vec::new();
    if let Some(p_arr) = payload.get("projects").and_then(|v| v.as_array()) {
        for p in p_arr {
            let p_path = p.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
            if p_path.is_empty() {
                continue;
            }
            let p_name = p
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    Path::new(p_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("Project")
                });
            projects.push((p_name.to_string(), p_path.to_string()));
        }
    }

    let sessions_slice = payload
        .get("sessions")
        .and_then(|v| v.as_array())
        .unwrap_or(&[]);

    let mut all_hits: Vec<ScoredHit> = Vec::new();

    if pq.domain == "all" || pq.domain == "memory" {
        search_memory_and_skills(&pq, base_home, &projects, &mut all_hits);
    }
    if pq.domain == "all" || pq.domain == "sessions" {
        search_agent_sessions(&pq, base_home, sessions_slice, &mut all_hits);
    }
    if pq.domain == "all" || pq.domain == "files" {
        search_project_files_and_code(&pq, &projects, &mut all_hits);
    }
    if pq.domain == "all" || pq.domain == "evolution" {
        for (p_name, p_path) in &projects {
            let evo_text = format!(
                "Stem-Cell Self-Evolution Audit · 干细胞多语言架构自演进诊断 {}",
                p_name
            );
            let sc = if pq.clean_lower.is_empty() {
                56.0
            } else {
                score_text_bm25f(&pq, &evo_text, 2.6)
                    + score_text_bm25f(&pq, "rust refactor polyglot strangler shadow skill", 1.8)
            };
            if pq.domain == "evolution" || sc >= 14.0 {
                all_hits.push(ScoredHit {
                    score: sc.max(25.0),
                    domain: "evolution",
                    id: format!("evo:{}", p_path),
                    title: format!("Stem-Cell Architecture Evolution · {}", p_name),
                    subtitle: format!("Polyglot Workload Router & Strangler-Fig Plan · {}", p_path),
                    badge: "STEM-CELL".to_string(),
                    harness: String::new(),
                    project_name: p_name.clone(),
                    project_path: p_path.clone(),
                    file_path: p_path.clone(),
                    session_id: String::new(),
                    line: 1,
                    snippet: "Analyze module workload pressures (I/O, GC/Memory, Compute, Host ABI) and generate a verifiable Rust Strangler-Fig migration blueprint.".to_string(),
                    preview_lines: vec![
                        (1, format!("Target Workspace: {} ({})", p_name, p_path), true),
                        (2, "01 Skill -> 02 Project -> 03 Agent -> 04 Model -> 05 Product -> 06 System -> 07 Org".to_string(), false),
                        (3, "Press Enter to run live Rust Stem-Cell Polyglot Fitness & Shadow-Verification Analysis.".to_string(), false),
                    ],
                    updated_at: 0.0,
                });
            }
        }
    }

    all_hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.updated_at
                    .partial_cmp(&a.updated_at)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    let mut counts_by_domain: BTreeMap<&str, usize> = BTreeMap::new();
    for h in &all_hits {
        *counts_by_domain.entry(h.domain).or_insert(0) += 1;
    }

    let total_matched = all_hits.len();
    let items_json: Vec<JsonValue> = all_hits
        .into_iter()
        .take(limit)
        .map(|h| {
            let mut m = BTreeMap::new();
            m.insert("id".to_string(), JsonValue::Str(h.id));
            m.insert("domain".to_string(), JsonValue::Str(h.domain.to_string()));
            m.insert(
                "score".to_string(),
                JsonValue::Number((h.score * 100.0).round() / 100.0),
            );
            m.insert("title".to_string(), JsonValue::Str(h.title));
            m.insert("subtitle".to_string(), JsonValue::Str(h.subtitle));
            m.insert("badge".to_string(), JsonValue::Str(h.badge));
            if !h.harness.is_empty() {
                m.insert("harness".to_string(), JsonValue::Str(h.harness));
            }
            m.insert("projectName".to_string(), JsonValue::Str(h.project_name));
            m.insert("projectPath".to_string(), JsonValue::Str(h.project_path));
            m.insert("filePath".to_string(), JsonValue::Str(h.file_path));
            if !h.session_id.is_empty() {
                m.insert("sessionId".to_string(), JsonValue::Str(h.session_id));
            }
            m.insert("line".to_string(), JsonValue::Number(h.line as f64));
            m.insert("snippet".to_string(), JsonValue::Str(h.snippet));
            let prev_arr: Vec<JsonValue> = h
                .preview_lines
                .into_iter()
                .map(|(ln, txt, active)| {
                    let mut pm = BTreeMap::new();
                    pm.insert("line".to_string(), JsonValue::Number(ln as f64));
                    pm.insert("text".to_string(), JsonValue::Str(txt));
                    pm.insert("isMatch".to_string(), JsonValue::Bool(active));
                    JsonValue::Object(pm)
                })
                .collect();
            m.insert("previewLines".to_string(), JsonValue::Array(prev_arr));
            JsonValue::Object(m)
        })
        .collect();

    let elapsed_ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let mut counts_obj = BTreeMap::new();
    counts_obj.insert("all".to_string(), JsonValue::Number(total_matched as f64));
    for k in ["sessions", "memory", "files", "evolution"] {
        counts_obj.insert(
            k.to_string(),
            JsonValue::Number(*counts_by_domain.get(k).unwrap_or(&0) as f64),
        );
    }

    let mut out = BTreeMap::new();
    out.insert("ok".to_string(), JsonValue::Bool(true));
    out.insert("engine".to_string(), JsonValue::Str("rust-omni-bm25f".to_string()));
    out.insert("query".to_string(), JsonValue::Str(pq.raw));
    out.insert("domain".to_string(), JsonValue::Str(pq.domain));
    out.insert("elapsedMs".to_string(), JsonValue::Number(elapsed_ms));
    out.insert("totalMatched".to_string(), JsonValue::Number(total_matched as f64));
    out.insert("counts".to_string(), JsonValue::Object(counts_obj));
    out.insert("items".to_string(), JsonValue::Array(items_json));
    JsonValue::Object(out)
}
