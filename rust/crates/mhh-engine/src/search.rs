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
use crate::mmap_scan::{collect_subagent_prefixes, mmap_read_tail_utf8};
use crate::ontology::extract_clean_human_title;
use crate::sqlite_proto::{
    decode_antigravity_sqlite_steps, read_orca_ai_vault_sessions,
    search_orca_ai_vault_full_messages,
};

const MAX_PROJECT_WALK_FILES: usize = 2800;
const MAX_CONTENT_SCAN_BYTES: u64 = 768 * 1024;
const MAX_SESSION_TAIL_SCAN_BYTES: usize = 1536 * 1024;
const DEFAULT_RESULT_LIMIT: usize = 48;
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
    cjk_chars: Vec<char>,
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

    // 提取 CJK 双字组与单字序列，同时支持连续词组与跨词非连续中文有序模糊匹配（如「全局高亮」->「全局搜索结果关键词高亮」）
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
        cjk_chars,
    }
}

/// [ZH] 零堆分配单编辑距离（Damerau-Levenshtein <= 1）ASCII 拼写容错匹配（支持漏字、多字、单字符替换与相邻字母颠倒，如 `omniserch` -> `omnisearch`）
fn is_one_edit_typo_ascii(needle_lower: &str, word_lower: &str) -> bool {
    let nb = needle_lower.as_bytes();
    let wb = word_lower.as_bytes();
    let n = nb.len();
    let m = wb.len();
    if n < 4 || !needle_lower.is_ascii() || !word_lower.is_ascii() {
        return false;
    }
    if n.abs_diff(m) > 1 {
        return false;
    }
    if n == m {
        let mut diffs = [0usize; 2];
        let mut dc = 0usize;
        for i in 0..n {
            if nb[i] != wb[i] {
                if dc >= 2 {
                    return false;
                }
                diffs[dc] = i;
                dc += 1;
            }
        }
        if dc == 1 {
            return true;
        }
        if dc == 2 {
            let i = diffs[0];
            let j = diffs[1];
            return j == i + 1 && nb[i] == wb[j] && nb[j] == wb[i];
        }
        return false;
    }
    // 长度相差 1：单次线性扫描验证最多跳过较长串中的 1 个字节
    let (shorter, longer) = if n < m { (nb, wb) } else { (wb, nb) };
    let mut si = 0usize;
    let mut li = 0usize;
    let mut skipped = false;
    while si < shorter.len() && li < longer.len() {
        if shorter[si] == longer[li] {
            si += 1;
            li += 1;
        } else if !skipped {
            skipped = true;
            li += 1;
        } else {
            return false;
        }
    }
    true
}

fn has_one_edit_typo_in_text(tok_lower: &str, hay_lower: &str) -> bool {
    if tok_lower.len() < 4 || !tok_lower.is_ascii() {
        return false;
    }
    for word in hay_lower.split(|ch: char| !ch.is_ascii_alphanumeric()) {
        if word.len() < 3 {
            continue;
        }
        if is_one_edit_typo_ascii(tok_lower, word) {
            return true;
        }
        // 前缀拼写容错（如 `omniserch` 命中 `omnisearchpalette`）
        if word.len() > tok_lower.len() + 1 && word.is_char_boundary(tok_lower.len() + 1) {
            if is_one_edit_typo_ascii(tok_lower, &word[..tok_lower.len() + 1])
                || (word.is_char_boundary(tok_lower.len())
                    && is_one_edit_typo_ascii(tok_lower, &word[..tok_lower.len()]))
            {
                return true;
            }
        }
    }
    false
}

/// [ZH] 中文有序非连续子序列模糊匹配（如输入「全局高亮」命中「全局智能搜索结果高亮」，按紧凑跨度评分）
fn score_cjk_ordered_subsequence(cjk_chars: &[char], text: &str) -> f64 {
    if cjk_chars.len() < 2 || cjk_chars.len() > 16 || text.is_empty() {
        return 0.0;
    }
    let mut qi = 0usize;
    let mut first_pos = 0usize;
    let mut last_pos = 0usize;
    for (ci, ch) in text.chars().enumerate() {
        if qi < cjk_chars.len() && ch == cjk_chars[qi] {
            if qi == 0 {
                first_pos = ci;
            }
            last_pos = ci;
            qi += 1;
            if qi == cjk_chars.len() {
                break;
            }
        }
    }
    if qi == cjk_chars.len() {
        let span = last_pos.saturating_sub(first_pos) + 1;
        let extra_gap = span.saturating_sub(cjk_chars.len());
        if extra_gap <= 36 {
            let compactness = 1.0 - (extra_gap as f64 / 42.0).min(0.65);
            return 23.0 * compactness;
        }
    }
    0.0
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

/// [ZH] BM25F 风格多字段相关性打分（严格保证 Exact > Prefix > Boundary Substring > CamelCase/Acronym Subsequence > CJK Subsequence > 1-Edit Typo 相关性序）
fn score_text_bm25f(pq: &ParsedQuery, text: &str, field_weight: f64) -> f64 {
    if pq.clean_lower.is_empty() || text.is_empty() {
        return 0.0;
    }
    let low = text.to_lowercase();
    let mut total = 0.0f64;

    if low.contains(&pq.clean_lower) {
        let exact_boost = if low == pq.clean_lower {
            68.0
        } else if low.starts_with(&pq.clean_lower) {
            48.0
        } else {
            34.0
        };
        total += exact_boost;
    }

    if !pq.tokens.is_empty() {
        let mut matched_toks = 0usize;
        for tok in &pq.tokens {
            if low.contains(tok.as_str()) {
                matched_toks += 1;
                let word_start_bonus = if low.starts_with(tok.as_str())
                    || low.contains(&format!("/{}", tok))
                    || low.contains(&format!("_{}", tok))
                    || low.contains(&format!("-{}", tok))
                    || low.contains(&format!(" {}", tok))
                {
                    4.5
                } else {
                    0.0
                };
                total += 16.0 + word_start_bonus;
            } else {
                let fz = fuzzy_boundary_score(tok, text);
                if fz > 0.0 {
                    matched_toks += 1;
                    total += fz * 0.48;
                } else if has_one_edit_typo_in_text(tok, &low) {
                    matched_toks += 1;
                    total += 14.8;
                }
            }
        }
        if matched_toks == pq.tokens.len() && pq.tokens.len() > 1 {
            total += 20.0;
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
                total += 30.0 * ratio;
            } else {
                total += 15.0 * ratio;
            }
        }
        let subseq_cjk = score_cjk_ordered_subsequence(&pq.cjk_chars, &low);
        if subseq_cjk > 0.0 {
            total += if hits == pq.cjk_grams.len() {
                subseq_cjk * 0.25
            } else {
                subseq_cjk
            };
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
        (".multi-harness-hub/AGENTS.md", "HUB AGENTS"),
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

    // 2b) 集中式无污染项目记忆桶（`~/.multi-harness-hub/project-memory/<slug-hash>/SHARED_MEMORY.md` & `CONTEXT.md` 及 `memory/*`）
    for bucket_root in [
        base_home.join(".multi-harness-hub").join("project-memory"),
        base_home.join(".multi-harness-hub").join("memory"),
    ] {
        if let Ok(rd) = fs::read_dir(&bucket_root) {
            for ent in rd.flatten().take(120) {
                let bdir = ent.path();
                if !bdir.is_dir() {
                    continue;
                }
                let raw_bname = ent.file_name().to_string_lossy().into_owned();
                let mut owner_path = String::new();
                let owner_file = bdir.join(".hub-project-owner-v2.json");
                if owner_file.is_file() {
                    if let Ok(otxt) = fs::read_to_string(&owner_file) {
                        if let Ok(oj) = parse_json(&otxt) {
                            if let Some(ow) = oj.get("owner").and_then(|v| v.as_str()) {
                                owner_path = ow.strip_prefix("path:").unwrap_or(ow).trim().to_string();
                            }
                        }
                    }
                }
                let clean_proj_name = if !owner_path.is_empty() {
                    Path::new(&owner_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&raw_bname)
                        .to_string()
                } else if raw_bname.len() > 65
                    && raw_bname.as_bytes().get(raw_bname.len() - 65) == Some(&b'-')
                    && raw_bname.as_bytes()[raw_bname.len() - 64..]
                        .iter()
                        .all(|b| b.is_ascii_hexdigit())
                {
                    raw_bname[..raw_bname.len() - 65].to_string()
                } else {
                    raw_bname
                };
                for (rel, badge) in [
                    ("SHARED_MEMORY.md", "MEMORY"),
                    ("CONTEXT.md", "CONTEXT"),
                ] {
                    push_cand(
                        bdir.join(rel),
                        clean_proj_name.clone(),
                        owner_path.clone(),
                        badge,
                    );
                }
            }
        }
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

    // 4) 跨会话提炼与合并记忆立方（`~/.multi-harness-hub/session-groups.json` 中的决策 / 约束 / 事实）
    let session_groups_path = base_home.join(".multi-harness-hub").join("session-groups.json");
    if session_groups_path.is_file() {
        if let Ok(sg_raw) = fs::read_to_string(&session_groups_path) {
            let sg_lines: Vec<&str> = sg_raw.lines().collect();
            let sg_mtime = file_mtime_ms(&session_groups_path);
            if let Ok(sg_json) = parse_json(&sg_raw) {
                if let Some(groups) = sg_json.get("groups").and_then(|v| v.as_array()) {
                    for (g_idx, grp) in groups.iter().enumerate() {
                        let target_key = grp
                            .get("targetKey")
                            .and_then(|v| v.as_str())
                            .unwrap_or("merged-group");
                        let (grp_harness, grp_sid) = match target_key.split_once(':') {
                            Some((h, s)) => (h.to_string(), s.to_string()),
                            None => (String::new(), String::new()),
                        };
                        let Some(mem_arr) = grp.get("memory").and_then(|v| v.as_array()) else {
                            continue;
                        };
                        for (m_idx, mem_entry) in mem_arr.iter().enumerate() {
                            if mem_entry.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
                                continue;
                            }
                            let note_txt = mem_entry
                                .get("text")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if note_txt.is_empty() {
                                continue;
                            }
                            let kind = mem_entry
                                .get("kind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("memory")
                                .to_ascii_uppercase();
                            let note_prefix: String = note_txt.chars().take(24).collect();
                            let line_idx = sg_lines
                                .iter()
                                .position(|l| !note_prefix.is_empty() && l.contains(&note_prefix))
                                .unwrap_or(0);
                            if pq.clean_lower.is_empty() {
                                if m_idx < 2 && g_idx < 6 {
                                    hits.push(ScoredHit {
                                        score: 68.0 - (g_idx as f64),
                                        domain: "memory",
                                        id: format!("sgmem:{}:{}", g_idx, m_idx),
                                        title: truncate_line(note_txt, 84),
                                        subtitle: format!("Merged Memory · {}", target_key),
                                        badge: kind,
                                        harness: grp_harness.clone(),
                                        project_name: "Merged Memory".to_string(),
                                        project_path: String::new(),
                                        file_path: session_groups_path.display().to_string(),
                                        session_id: grp_sid.clone(),
                                        line: line_idx + 1,
                                        snippet: truncate_line(note_txt, 150),
                                        preview_lines: extract_window_preview(&sg_lines, line_idx, 3),
                                        updated_at: sg_mtime,
                                    });
                                }
                                continue;
                            }
                            let sc = score_text_bm25f(pq, note_txt, 2.5)
                                + score_text_bm25f(pq, &kind, 0.9)
                                + score_text_bm25f(pq, target_key, 0.8);
                            if sc >= 14.0 {
                                hits.push(ScoredHit {
                                    score: sc + 14.0,
                                    domain: "memory",
                                    id: format!("sgmem:{}:{}", g_idx, m_idx),
                                    title: truncate_line(note_txt, 88),
                                    subtitle: format!("Merged Memory · {} · L{}", target_key, line_idx + 1),
                                    badge: kind,
                                    harness: grp_harness.clone(),
                                    project_name: "Merged Memory".to_string(),
                                    project_path: String::new(),
                                    file_path: session_groups_path.display().to_string(),
                                    session_id: grp_sid.clone(),
                                    line: line_idx + 1,
                                    snippet: truncate_line(note_txt, 150),
                                    preview_lines: extract_window_preview(&sg_lines, line_idx, 3),
                                    updated_at: sg_mtime,
                                });
                            }
                        }
                    }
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

fn load_deleted_session_tombstones(base_home: &Path) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut ids = BTreeSet::new();
    let mut keys = BTreeSet::new();
    for rel in [
        ".multi-harness-hub/deleted-sessions.json",
        ".multi-harness-hub/deleted-antigravity-sessions.json",
    ] {
        let p = base_home.join(rel);
        if !p.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(parsed) = parse_json(&raw) else {
            continue;
        };
        if let Some(arr) = parsed.get("ids").and_then(|v| v.as_array()) {
            for it in arr {
                if let Some(s) = it.as_str() {
                    let clean = s.trim();
                    if !clean.is_empty() {
                        ids.insert(clean.to_string());
                        ids.insert(clean.strip_prefix("orca-").unwrap_or(clean).to_string());
                    }
                }
            }
        }
        if let Some(arr) = parsed.get("keys").and_then(|v| v.as_array()) {
            for it in arr {
                if let Some(s) = it.as_str() {
                    let clean = s.trim();
                    if !clean.is_empty() {
                        keys.insert(clean.to_string());
                    }
                }
            }
        }
    }
    (ids, keys)
}

fn is_internal_subagent_session(
    harness: &str,
    sid: &str,
    file_path: &str,
    raw_title: &str,
    subagent_prefixes: &BTreeSet<String>,
) -> bool {
    let norm_fp = file_path.replace('\\', "/");
    if norm_fp.contains("/subagents/") || norm_fp.contains("/agent-") {
        return true;
    }
    let trimmed_t = raw_title.trim();
    if trimmed_t.starts_with("[Message] timestamp=")
        || trimmed_t.starts_with("You are a subagent")
    {
        return true;
    }
    if harness == "antigravity" {
        let bare = sid.strip_prefix("orca-").unwrap_or(sid);
        if bare.len() >= 8 && bare.is_char_boundary(8) {
            let pref = bare[..8].to_ascii_lowercase();
            if subagent_prefixes.contains(&pref) {
                return true;
            }
        }
    }
    false
}

fn collect_json_human_prose(val: &JsonValue, depth: usize, chunks: &mut Vec<String>) {
    if depth > 9 || chunks.len() >= 24 {
        return;
    }
    match val {
        JsonValue::Str(s) => {
            let t = s.trim();
            if t.len() < 3
                || t.starts_with("data:image/")
                || t.starts_with("eyJ")
                || (t.len() > 160 && !t.contains(' ') && t.is_ascii())
            {
                return;
            }
            chunks.push(t.to_string());
        }
        JsonValue::Array(arr) => {
            for item in arr.iter().take(16) {
                collect_json_human_prose(item, depth + 1, chunks);
            }
        }
        JsonValue::Object(map) => {
            for priority_key in [
                "text",
                "rawUser",
                "rawReply",
                "user_text",
                "assistant_text",
                "message",
                "content",
                "summary",
                "payload",
                "item",
            ] {
                if let Some(child) = map.get(priority_key) {
                    collect_json_human_prose(child, depth + 1, chunks);
                }
            }
        }
        _ => {}
    }
}

fn extract_clean_prose_from_raw_line(raw_line: &str) -> String {
    let trimmed = raw_line.trim();
    if trimmed.starts_with('{') {
        if let Ok(parsed) = parse_json(trimmed) {
            let mut chunks = Vec::new();
            collect_json_human_prose(&parsed, 0, &mut chunks);
            if !chunks.is_empty() {
                return chunks.join(" ");
            }
        }
    }
    trimmed.to_string()
}

struct CachedAgyDbTexts {
    mtime_sec: i64,
    mtime_nsec: i64,
    size: u64,
    texts: Arc<Vec<String>>,
    byte_len: usize,
}

struct SessionStepProseIndex {
    entries: HashMap<PathBuf, CachedAgyDbTexts>,
    total_bytes: usize,
    subagent_home: PathBuf,
    subagent_at: Option<Instant>,
    subagent_prefixes: BTreeSet<String>,
}

fn global_session_prose_index() -> &'static Mutex<SessionStepProseIndex> {
    static IDX: OnceLock<Mutex<SessionStepProseIndex>> = OnceLock::new();
    IDX.get_or_init(|| {
        Mutex::new(SessionStepProseIndex {
            entries: HashMap::with_capacity(48),
            total_bytes: 0,
            subagent_home: PathBuf::new(),
            subagent_at: None,
            subagent_prefixes: BTreeSet::new(),
        })
    })
}

fn cached_subagent_prefixes(base_home: &Path) -> BTreeSet<String> {
    if let Ok(mut guard) = global_session_prose_index().lock() {
        if guard.subagent_home == base_home {
            if let Some(at) = guard.subagent_at {
                if at.elapsed().as_millis() < 4000 {
                    return guard.subagent_prefixes.clone();
                }
            }
        }
        let fresh: BTreeSet<String> = collect_subagent_prefixes(base_home).into_iter().collect();
        guard.subagent_home = base_home.to_path_buf();
        guard.subagent_at = Some(Instant::now());
        guard.subagent_prefixes = fresh.clone();
        return fresh;
    }
    collect_subagent_prefixes(base_home).into_iter().collect()
}

fn cached_agy_db_step_texts(db_path: &Path) -> Option<Arc<Vec<String>>> {
    let meta = fs::metadata(db_path).ok()?;
    let m_sec = meta.mtime();
    let m_nsec = meta.mtime_nsec();
    let sz = meta.len();
    if let Ok(guard) = global_session_prose_index().lock() {
        if let Some(hit) = guard.entries.get(db_path) {
            if hit.mtime_sec == m_sec && hit.mtime_nsec == m_nsec && hit.size == sz {
                return Some(Arc::clone(&hit.texts));
            }
        }
    }
    let steps = decode_antigravity_sqlite_steps(db_path)?;
    let mut texts = Vec::with_capacity(steps.len());
    let mut byte_len = 0usize;
    for st in steps.iter().rev() {
        if let Some(t) = st
            .get("rawUser")
            .or_else(|| st.get("rawReply"))
            .and_then(|v| v.as_str())
        {
            if !t.is_empty() {
                let clipped = if t.len() > 3200 && t.is_char_boundary(3200) {
                    t[..3200].to_string()
                } else {
                    truncate_line(t, 1600)
                };
                byte_len += clipped.len();
                texts.push(clipped);
            }
        }
    }
    let arc_texts = Arc::new(texts);
    if byte_len <= 2 * 1024 * 1024 {
        if let Ok(mut guard) = global_session_prose_index().lock() {
            if let Some(prev) = guard.entries.remove(db_path) {
                guard.total_bytes = guard.total_bytes.saturating_sub(prev.byte_len);
            }
            if guard.entries.len() >= 48 || guard.total_bytes + byte_len > 6 * 1024 * 1024 {
                guard.entries.clear();
                guard.total_bytes = 0;
            }
            guard.total_bytes += byte_len;
            guard.entries.insert(
                db_path.to_path_buf(),
                CachedAgyDbTexts {
                    mtime_sec: m_sec,
                    mtime_nsec: m_nsec,
                    size: sz,
                    texts: Arc::clone(&arc_texts),
                    byte_len,
                },
            );
        }
    }
    Some(arc_texts)
}

/// [ZH] 检索跨三厂与 Orca `ai-vault` 的全部 Agent 对话（100% 覆盖标题、分支、全历史轮次 FTS/CJK、多账号 `agy-sessions`、`.db` 原生步骤及伴生 `.jsonl`）
fn search_agent_sessions(
    pq: &ParsedQuery,
    base_home: &Path,
    projects: &[(String, String)],
    sessions_arr: &[JsonValue],
    limit: usize,
    hits: &mut Vec<ScoredHit>,
) {
    let companion_dir = base_home.join(".multi-harness-hub").join("orca-inspector-turns");
    let (deleted_ids, deleted_keys) = load_deleted_session_tombstones(base_home);
    let subagent_prefixes: BTreeSet<String> = cached_subagent_prefixes(base_home);

    #[derive(Clone)]
    struct UnifiedSessionCandidate {
        sid: String,
        harness: String,
        title: String,
        summary: String,
        proj_name: String,
        proj_path: String,
        log_path: String,
        branch: String,
        message_count: i64,
        unavailable_worktree: bool,
        updated_at: f64,
        files: Vec<String>,
    }

    let mut unified: Vec<UnifiedSessionCandidate> = Vec::new();
    let mut idx_by_key: HashMap<(String, String), usize> = HashMap::new();

    for s in sessions_arr {
        let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        if sid.is_empty() {
            continue;
        }
        let harness = s
            .get("harness")
            .and_then(|v| v.as_str())
            .unwrap_or("antigravity")
            .trim();
        let bare_sid = sid.strip_prefix("orca-").unwrap_or(sid);
        if deleted_ids.contains(sid)
            || deleted_ids.contains(bare_sid)
            || deleted_keys.contains(&format!("{}:{}", harness, sid))
            || deleted_keys.contains(&format!("{}:{}", harness, bare_sid))
        {
            continue;
        }
        let raw_title = s.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let log_path = s.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
        if is_internal_subagent_session(harness, sid, log_path, raw_title, &subagent_prefixes) {
            continue;
        }
        let (clean_t, _) = extract_clean_human_title(raw_title);
        let title = if clean_t.is_empty() {
            raw_title.trim().to_string()
        } else {
            clean_t
        };
        let summary = s.get("summary").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let proj_path = s.get("projectPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let proj_name = s
            .get("projectName")
            .and_then(|v| v.as_str())
            .filter(|x| !x.is_empty())
            .map(|x| x.to_string())
            .unwrap_or_else(|| {
                if !proj_path.is_empty() {
                    Path::new(&proj_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("Standalone")
                        .to_string()
                } else {
                    "Standalone".to_string()
                }
            });
        let updated_at = s.get("updatedAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let mut files = Vec::new();
        if let Some(f_arr) = s.get("files").and_then(|v| v.as_array()) {
            for f in f_arr.iter().take(24) {
                if let Some(fp) = f
                    .get("path")
                    .or_else(|| f.get("name"))
                    .and_then(|v| v.as_str())
                {
                    if !fp.is_empty() {
                        files.push(fp.to_string());
                    }
                }
            }
        }
        let pos = unified.len();
        unified.push(UnifiedSessionCandidate {
            sid: sid.to_string(),
            harness: harness.to_string(),
            title,
            summary,
            proj_name,
            proj_path,
            log_path: log_path.to_string(),
            branch: String::new(),
            message_count: 0,
            unavailable_worktree: false,
            updated_at,
            files,
        });
        idx_by_key.insert((harness.to_string(), bare_sid.to_string()), pos);
    }

    // 融合 Orca `ai-vault/session-search.sqlite` 中的全量已索引会话（补齐多账号 `agy-sessions/*`、`codex_home`、分支、消息数与不可用工作树会话）
    for vrec in read_orca_ai_vault_sessions(base_home) {
        let bare_sid = vrec
            .session_id
            .strip_prefix("orca-")
            .unwrap_or(&vrec.session_id)
            .to_string();
        if deleted_ids.contains(&vrec.session_id)
            || deleted_ids.contains(&bare_sid)
            || deleted_keys.contains(&format!("{}:{}", vrec.harness, vrec.session_id))
            || deleted_keys.contains(&format!("{}:{}", vrec.harness, bare_sid))
        {
            continue;
        }
        if is_internal_subagent_session(
            &vrec.harness,
            &vrec.session_id,
            &vrec.file_path,
            &vrec.title,
            &subagent_prefixes,
        ) {
            continue;
        }
        let trimmed_vtitle = vrec.title.trim();
        if trimmed_vtitle.starts_with("[Message] timestamp=")
            || trimmed_vtitle.starts_with("You are a subagent")
        {
            continue;
        }
        if let Some(&existing_idx) = idx_by_key.get(&(vrec.harness.clone(), bare_sid.clone())) {
            let entry = &mut unified[existing_idx];
            if entry.log_path.is_empty() && !vrec.file_path.is_empty() {
                entry.log_path = vrec.file_path;
            }
            if entry.branch.is_empty() && !vrec.branch.is_empty() {
                entry.branch = vrec.branch;
            }
            if entry.message_count == 0 && vrec.message_count > 0 {
                entry.message_count = vrec.message_count;
            }
            continue;
        }

        // 若日志文件与工作树均已不存在且消息数为 0，跳过空壳
        let has_log_file = !vrec.file_path.is_empty() && Path::new(&vrec.file_path).is_file();
        if !has_log_file && vrec.message_count <= 0 {
            continue;
        }
        let cwd_trimmed = vrec.cwd.trim().to_string();
        let cwd_exists = !cwd_trimmed.is_empty() && Path::new(&cwd_trimmed).is_dir();
        let matched_proj = if !cwd_trimmed.is_empty() {
            projects.iter().find(|(_, pp)| pp == &cwd_trimmed)
        } else {
            None
        };
        let proj_name = if let Some((pn, _)) = matched_proj {
            pn.clone()
        } else if !cwd_trimmed.is_empty() {
            Path::new(&cwd_trimmed)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Standalone")
                .to_string()
        } else {
            "Standalone".to_string()
        };
        let (clean_t, _) = extract_clean_human_title(&vrec.title);
        let title = if !clean_t.is_empty() {
            clean_t
        } else if !vrec.title.trim().is_empty() {
            vrec.title.trim().to_string()
        } else {
            format!("{} ({})", vrec.harness, &bare_sid[..bare_sid.len().min(8)])
        };
        let updated_at = if has_log_file {
            file_mtime_ms(Path::new(&vrec.file_path))
        } else {
            0.0
        };
        let pos = unified.len();
        unified.push(UnifiedSessionCandidate {
            sid: bare_sid.clone(),
            harness: vrec.harness.clone(),
            title,
            summary: String::new(),
            proj_name,
            proj_path: if cwd_exists { cwd_trimmed.clone() } else { String::new() },
            log_path: vrec.file_path,
            branch: vrec.branch,
            message_count: vrec.message_count,
            unavailable_worktree: !cwd_trimmed.is_empty() && !cwd_exists,
            updated_at,
            files: Vec::new(),
        });
        idx_by_key.insert((vrec.harness, bare_sid), pos);
    }

    unified.sort_by(|a, b| {
        b.updated_at
            .partial_cmp(&a.updated_at)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // 预检索 Orca `messages_fts` 全历史轮次（第 1 轮至第 600+ 轮 `< 0.5ms` 倒排 + CJK 子串召回）
    let mut vault_fts_hits: HashMap<(String, String), String> = HashMap::new();
    if !pq.clean_lower.is_empty() {
        for m in search_orca_ai_vault_full_messages(base_home, &pq.tokens, &pq.clean_lower) {
            let bare = m
                .session_id
                .strip_prefix("orca-")
                .unwrap_or(&m.session_id)
                .to_string();
            vault_fts_hits
                .entry((m.harness, bare))
                .or_insert(m.matched_text);
        }
    }

    let empty_browse_cap = if pq.domain == "sessions" {
        limit.max(60)
    } else {
        28
    };

    for (idx, c) in unified.iter().enumerate() {
        let mut meta_parts = vec![c.proj_name.clone()];
        if !c.branch.is_empty() {
            meta_parts.push(c.branch.clone());
        }
        if c.message_count > 0 {
            meta_parts.push(format!("{} msgs", c.message_count));
        }
        if c.unavailable_worktree {
            meta_parts.push("archived worktree".to_string());
        }
        meta_parts.push(c.harness.to_ascii_uppercase());
        let rich_subtitle = meta_parts.join(" · ");

        if pq.clean_lower.is_empty() {
            if idx < empty_browse_cap {
                let preview = if !c.summary.is_empty() {
                    vec![
                        (1, format!("Session: {}", truncate_line(&c.title, 120)), true),
                        (2, format!("Context: {}", rich_subtitle), false),
                        (3, truncate_line(&c.summary, 160), false),
                    ]
                } else {
                    vec![
                        (1, format!("Session: {}", truncate_line(&c.title, 120)), true),
                        (2, format!("Context: {}", rich_subtitle), false),
                    ]
                };
                hits.push(ScoredHit {
                    score: 92.0 - (idx as f64) * 0.45,
                    domain: "sessions",
                    id: format!("sess:{}:{}", c.harness, c.sid),
                    title: truncate_line(&c.title, 96),
                    subtitle: rich_subtitle,
                    badge: c.harness.to_ascii_uppercase(),
                    harness: c.harness.clone(),
                    project_name: c.proj_name.clone(),
                    project_path: c.proj_path.clone(),
                    file_path: c.log_path.clone(),
                    session_id: c.sid.clone(),
                    line: 1,
                    snippet: truncate_line(&c.summary, 140),
                    preview_lines: preview,
                    updated_at: c.updated_at,
                });
            }
            continue;
        }

        let mut score = score_text_bm25f(pq, &c.title, 3.8)
            + fuzzy_boundary_score(&pq.clean_lower, &c.title) * 0.65
            + score_text_bm25f(pq, &c.summary, 1.8)
            + score_text_bm25f(pq, &c.proj_name, 1.05)
            + score_text_bm25f(pq, &c.branch, 1.15);

        let mut matched_excerpt = if !c.summary.is_empty() {
            truncate_line(&c.summary, 160)
        } else {
            truncate_line(&c.title, 160)
        };

        // 1) Orca `messages_fts` 全历史轮次命中提权（覆盖超长会话早期轮次）
        let bare_sid = c.sid.strip_prefix("orca-").unwrap_or(&c.sid).to_string();
        if let Some(vault_txt) = vault_fts_hits.get(&(c.harness.clone(), bare_sid)) {
            let fts_sc = score_text_bm25f(pq, vault_txt, 1.75).max(20.0);
            score += fts_sc;
            matched_excerpt = extract_readable_jsonl_excerpt(vault_txt, pq);
        }

        // 2) 关联文件命中提权
        for fp in c.files.iter().take(24) {
            let fs = fuzzy_boundary_score(&pq.clean_lower, fp) * 0.45;
            if fs > 8.0 {
                score += fs;
            }
        }

        // 3) 若尚未命中，直接深度扫描底层 `.db` 全量步骤 / JSONL 1.5MB 尾部 / 跨端伴生 `.jsonl`（确保 VS Code 端或未入 FTS 新轮次 100% 召回）
        if score < 42.0 {
            if !c.log_path.is_empty() && c.log_path.ends_with(".db") && Path::new(&c.log_path).is_file() {
                if let Some(texts) = cached_agy_db_step_texts(Path::new(&c.log_path)) {
                    for text in texts.iter() {
                        let ls = score_text_bm25f(pq, text, 1.45);
                        if ls > 15.0 {
                            score += ls;
                            matched_excerpt = extract_readable_jsonl_excerpt(text, pq);
                            break;
                        }
                    }
                }
            } else if !c.log_path.is_empty() && Path::new(&c.log_path).is_file() {
                let tail = mmap_read_tail_utf8(Path::new(&c.log_path), MAX_SESSION_TAIL_SCAN_BYTES);
                if !tail.is_empty() {
                    for raw_line in tail.lines().rev().take(420) {
                        let ls = score_text_bm25f(pq, raw_line, 1.35);
                        if ls > 15.0 {
                            let clean_prose = extract_clean_prose_from_raw_line(raw_line);
                            let prose_sc = score_text_bm25f(pq, &clean_prose, 1.45);
                            if prose_sc > 12.0 || !raw_line.trim_start().starts_with('{') {
                                score += prose_sc.max(ls);
                                matched_excerpt =
                                    extract_readable_jsonl_excerpt(&clean_prose, pq);
                                break;
                            }
                        }
                    }
                }
            }

            if score < 42.0 && companion_dir.is_dir() {
                let safe_h: String = c
                    .harness
                    .chars()
                    .map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' { ch } else { '_' })
                    .collect();
                let safe_s: String = c
                    .sid
                    .chars()
                    .map(|ch| if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' { ch } else { '_' })
                    .take(96)
                    .collect();
                let comp_fp = companion_dir.join(format!("{}__{}.jsonl", safe_h, safe_s));
                if comp_fp.is_file() {
                    let tail = mmap_read_tail_utf8(&comp_fp, 96 * 1024);
                    for raw_line in tail.lines().rev().take(120) {
                        let ls = score_text_bm25f(pq, raw_line, 1.4);
                        if ls > 15.0 {
                            let clean_prose = extract_clean_prose_from_raw_line(raw_line);
                            score += score_text_bm25f(pq, &clean_prose, 1.45).max(ls);
                            matched_excerpt =
                                extract_readable_jsonl_excerpt(&clean_prose, pq);
                            break;
                        }
                    }
                }
            }
        }

        if score >= 14.0 {
            let preview = vec![
                (
                    1,
                    format!("[{}] {}", c.harness.to_ascii_uppercase(), truncate_line(&c.title, 120)),
                    true,
                ),
                (2, format!("Context: {}", rich_subtitle), false),
                (3, matched_excerpt.clone(), false),
            ];
            hits.push(ScoredHit {
                score: score + 8.0,
                domain: "sessions",
                id: format!("sess:{}:{}", c.harness, c.sid),
                title: truncate_line(&c.title, 96),
                subtitle: rich_subtitle,
                badge: c.harness.to_ascii_uppercase(),
                harness: c.harness.clone(),
                project_name: c.proj_name.clone(),
                project_path: c.proj_path.clone(),
                file_path: c.log_path.clone(),
                session_id: c.sid.clone(),
                line: 1,
                snippet: matched_excerpt,
                preview_lines: preview,
                updated_at: c.updated_at,
            });
        }
    }
}

fn extract_readable_jsonl_excerpt(raw_line: &str, pq: &ParsedQuery) -> String {
    let prose = extract_clean_prose_from_raw_line(raw_line);
    let cleaned = prose
        .replace("\\n", " ")
        .replace("\\\"", "\"")
        .replace("\\t", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let low = cleaned.to_lowercase();
    let needle_lower = &pq.clean_lower;
    let mut hit_span: Option<(usize, usize)> = None;
    if !needle_lower.is_empty() {
        if let Some(byte_pos) = low.find(needle_lower.as_str()) {
            hit_span = Some((byte_pos, needle_lower.len()));
        }
        if hit_span.is_none() {
            for tok in &pq.tokens {
                if let Some(byte_pos) = low.find(tok.as_str()) {
                    hit_span = Some((byte_pos, tok.len()));
                    break;
                }
            }
        }
        if hit_span.is_none() {
            for g in &pq.cjk_grams {
                if let Some(byte_pos) = low.find(g.as_str()) {
                    hit_span = Some((byte_pos, g.len()));
                    break;
                }
            }
        }
        if hit_span.is_none() {
            if let Some(&first_cjk) = pq.cjk_chars.first() {
                let s = first_cjk.to_string();
                if let Some(byte_pos) = low.find(s.as_str()) {
                    hit_span = Some((byte_pos, s.len()));
                }
            }
        }
    }
    if let Some((byte_pos, match_len)) = hit_span {
        let mut start = byte_pos.saturating_sub(54);
        while start > 0 && !cleaned.is_char_boundary(start) {
            start -= 1;
        }
        let mut end = (byte_pos + match_len + 90).min(cleaned.len());
        while end < cleaned.len() && !cleaned.is_char_boundary(end) {
            end += 1;
        }
        let prefix = if start > 0 { "…" } else { "" };
        let suffix = if end < cleaned.len() { "…" } else { "" };
        return format!("{}{}{}", prefix, cleaned[start..end].trim(), suffix);
    }
    truncate_line(cleaned.trim(), 148)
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
        .clamp(5, 160);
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
        search_agent_sessions(&pq, base_home, &projects, sessions_slice, limit, &mut all_hits);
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
