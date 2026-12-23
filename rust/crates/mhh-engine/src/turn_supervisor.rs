//! [ZH] 原生 Rust 零进程膨胀后台对话轮次督导器与三厂商流式 NDJSON 解析引擎（Zero-V8 Detached Turn Supervisor）
//! - 设计目的：将原本每轮对话需要额外拉起一个 ~75MB V8 Node 子进程（`detachedTurnWorker.cjs`）的后台轮次督导器，
//!   彻底下沉至常驻仅 ~5.6MB 内存的 `mhh-core` Rust 守护进程内（单轮仅占 ~256KiB 原生线程栈，启动延迟 <0.25ms）；
//! - 全链路闭环：涵盖 Antigravity (`agy`) / OpenAI (`codex`) / Anthropic (`claude`) 三家流式 NDJSON 解析、
//!   `libsqlite3` + `mmap` 实时思维链与计划清单（CoT）采集、模型降级/锁冲突自动回退重试、`55ms` 合并原子写盘、
//!   跨 IDE 伴随轮次追加（`orca-inspector-turns`）以及持久化指令队列（`prompt-queues.json`）原子结算。
//!
//! [EN] Native Rust Zero-V8 Detached Turn Supervisor & 3-Vendor Streaming NDJSON Engine.
//! Hosts active CLI conversation turns inside the resident ~5.6MB `mhh-core` daemon using lightweight 256KiB OS threads,
//! eliminating ~75MB per-turn Node/V8 process overhead and ~45ms cold-boot latency while preserving 100% survival
//! across Orca/VS Code restarts, plugin hot-updates, and UI reloads.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::json::{parse_json, JsonValue};
use crate::mmap_scan::mmap_read_tail_utf8;
use crate::sqlite_proto::{decode_antigravity_sqlite_steps, format_unix_ms_iso8601};

const DEFAULT_MAX_TURN_WALL_MS: u64 = 2 * 60 * 60 * 1000;
const RECENT_DONE_RETENTION_MS: i64 = 3 * 60 * 1000;
const STARTUP_PID_GRACE_MS: i64 = 3500;
const LIVE_RUN_MAX_AGE_MS: i64 = 2 * 60 * 60 * 1000;
const LEGACY_PIDLESS_MAX_AGE_MS: i64 = 45 * 1000;

const SIGTERM_NUM: i32 = 15;
const SIGKILL_NUM: i32 = 9;
const EPERM_ERRNO: i32 = 1;

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// [ZH] 获取当前 Unix 毫秒时间戳
/// [EN] Current Unix timestamp in milliseconds
pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// [ZH] 零开销探测目标操作系统 PID 是否仍然存活（兼容权限受限的 EPERM 返回）
/// [EN] Probe whether an OS process PID is alive via `kill(pid, 0)`
pub fn is_pid_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    let rc = unsafe { kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(EPERM_ERRNO)
}

fn send_signal_to_process_tree(child_pid: i32, sig: i32) {
    if child_pid <= 1 {
        return;
    }
    unsafe {
        if kill(-child_pid, sig) != 0 {
            let _ = kill(child_pid, sig);
        }
    }
}

/// [ZH] 按 UTF-8 字符边界安全截取前 `max_chars` 个字符（彻底杜绝中文多字节截断 panic）
/// [EN] UTF-8 character-boundary safe prefix truncation
fn clip_prefix_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

/// [ZH] 按 UTF-8 字符边界安全保留末尾 `max_chars` 个字符
/// [EN] UTF-8 character-boundary safe suffix retention
fn keep_tail_chars(s: &str, max_chars: usize) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s.to_string();
    }
    s.chars().skip(total - max_chars).collect()
}

/// [ZH] 规范化轮次请求 ID 为安全文件名
/// [EN] Sanitize turn requestId for filesystem paths
pub fn sanitize_turn_id(raw_id: &str) -> String {
    let trimmed = raw_id.trim();
    let src = if trimmed.is_empty() { "turn" } else { trimmed };
    let mut out = String::with_capacity(src.len().min(120));
    for ch in src.chars() {
        if out.len() >= 120 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "turn".to_string()
    } else {
        out
    }
}

pub fn resolve_live_turns_dir(base_home: &Path) -> PathBuf {
    base_home.join(".multi-harness-hub").join("live-turns")
}

pub fn resolve_live_turn_job_path(request_id: &str, base_home: &Path) -> PathBuf {
    resolve_live_turns_dir(base_home).join(format!("{}.job.json", sanitize_turn_id(request_id)))
}

pub fn resolve_live_turn_state_path(request_id: &str, base_home: &Path) -> PathBuf {
    resolve_live_turns_dir(base_home).join(format!("{}.state.json", sanitize_turn_id(request_id)))
}

pub fn resolve_live_turn_abort_path(request_id: &str, base_home: &Path) -> PathBuf {
    resolve_live_turns_dir(base_home).join(format!("{}.abort", sanitize_turn_id(request_id)))
}

fn unlink_quiet(path: &Path) {
    let _ = fs::remove_file(path);
}

fn write_json_file_atomic(file_path: &Path, val: &JsonValue, mode: u32) -> Result<(), String> {
    let parent = file_path
        .parent()
        .ok_or_else(|| "Missing parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let fname = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state.json");
    let tmp_path = parent.join(format!(
        ".{}.mhh-tmp.{}.{}.{}",
        fname,
        std::process::id(),
        now_unix_ms(),
        seq
    ));
    let mut body = val.to_json_string();
    body.push('\n');
    {
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed creating temp file {}: {}", tmp_path.display(), e))?;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
        f.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    }
    if let Err(e) = fs::rename(&tmp_path, file_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed renaming {} -> {}: {}",
            tmp_path.display(),
            file_path.display(),
            e
        ));
    }
    Ok(())
}

/// [ZH] 与 Node 层 `src/core/fileStore.js` (`withFileLockSync`) 100% 协议兼容的 `.mhh.lock` 跨语言互斥文件锁（含死进程 PID 自动回收）
/// [EN] Cross-language `.mhh.lock` mutex 100% protocol-compatible with `src/core/fileStore.js` (`withFileLockSync`)
fn with_mhh_file_lock<T>(target_path: &Path, timeout_ms: u64, f: impl FnOnce() -> T) -> Result<T, String> {
    if let Some(parent) = target_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let lock_path = PathBuf::from(format!("{}.mhh.lock", target_path.display()));
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(120));
    let my_pid = std::process::id() as i32;

    loop {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut lf) => {
                let _ = write!(lf, "{}:{}\n", my_pid, now_unix_ms());
                drop(lf);
                struct LockDrop(PathBuf);
                impl Drop for LockDrop {
                    fn drop(&mut self) {
                        let _ = fs::remove_file(&self.0);
                    }
                }
                let _guard = LockDrop(lock_path);
                return Ok(f());
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(raw) = fs::read_to_string(&lock_path) {
                    let owner_pid = raw
                        .split(':')
                        .next()
                        .and_then(|s| s.trim().parse::<i32>().ok())
                        .unwrap_or(0);
                    if owner_pid > 1 && owner_pid != my_pid && !is_pid_alive(owner_pid) {
                        let _ = fs::remove_file(&lock_path);
                        continue;
                    }
                }
                if Instant::now() >= deadline {
                    return Err(format!("Timed out acquiring lock {}", lock_path.display()));
                }
                std::thread::sleep(Duration::from_millis(8));
            }
            Err(err) => {
                if Instant::now() >= deadline {
                    return Err(format!("Failed acquiring lock {}: {}", lock_path.display(), err));
                }
                std::thread::sleep(Duration::from_millis(8));
            }
        }
    }
}

/// [ZH] 判断是否为编辑类工具名（对齐 `STREAM_EDIT_TOOL_RE`）
/// [EN] Check whether a tool name represents a file-mutating edit operation
pub fn is_stream_edit_tool_name(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "edit_file"
            | "write_file"
            | "multi_replace_file_content"
            | "replace_file_content"
            | "create_file"
            | "apply_patch"
            | "str_replace_editor"
            | "str_replace_based_edit_tool"
            | "file_change"
            | "edit"
            | "write"
            | "notebookedit"
            | "notebook_edit"
            | "delete_file"
    )
}

fn split_lines_universal(s: &str) -> Vec<&str> {
    if s.is_empty() {
        return Vec::new();
    }
    s.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect()
}

fn count_line_pair_delta(old_s: &str, new_s: &str) -> (usize, usize) {
    if old_s.is_empty() && new_s.is_empty() {
        return (0, 0);
    }
    let old_l = split_lines_universal(old_s);
    let new_l = split_lines_universal(new_s);
    let mut pre = 0usize;
    let min_len = old_l.len().min(new_l.len());
    while pre < min_len && old_l[pre] == new_l[pre] {
        pre += 1;
    }
    let mut suf = 0usize;
    while suf < min_len - pre && old_l[old_l.len() - 1 - suf] == new_l[new_l.len() - 1 - suf] {
        suf += 1;
    }
    let deleted = old_l.len().saturating_sub(pre + suf);
    let added = new_l.len().saturating_sub(pre + suf);
    (added, deleted)
}

/// [ZH] 估算流式编辑工具调用的增删行数（与 `estimateStreamToolDiffDelta` 100% 一致）
/// [EN] Estimate added/deleted line counts for streaming edit tool calls
pub fn estimate_stream_tool_diff_delta(
    tool_name: &str,
    params: Option<&JsonValue>,
) -> (usize, usize) {
    let Some(p) = params else {
        return (0, 0);
    };
    if p.as_object().is_none() {
        return (0, 0);
    }
    let lower = tool_name.trim().to_ascii_lowercase();
    if lower == "write_file" || lower == "create_file" || lower == "write" {
        let content = p
            .get("Content")
            .and_then(|v| v.as_str())
            .or_else(|| p.get("content").and_then(|v| v.as_str()))
            .or_else(|| p.get("CodeContent").and_then(|v| v.as_str()))
            .unwrap_or("");
        if !content.is_empty() {
            return (split_lines_universal(content).len(), 0);
        }
        return (0, 0);
    }
    let mut added = 0usize;
    let mut deleted = 0usize;
    if let Some(edits) = p.get("Edits").and_then(|v| v.as_array()) {
        for ed in edits {
            let old_s = ed
                .get("Target")
                .and_then(|v| v.as_str())
                .or_else(|| ed.get("old_string").and_then(|v| v.as_str()))
                .unwrap_or("");
            let new_s = ed
                .get("Replacement")
                .and_then(|v| v.as_str())
                .or_else(|| ed.get("new_string").and_then(|v| v.as_str()))
                .unwrap_or("");
            let (a, d) = count_line_pair_delta(old_s, new_s);
            added += a;
            deleted += d;
        }
    } else if let Some(chunks) = p.get("ReplacementChunks").and_then(|v| v.as_array()) {
        for ch in chunks {
            let old_s = ch
                .get("TargetContent")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let new_s = ch
                .get("ReplacementContent")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (a, d) = count_line_pair_delta(old_s, new_s);
            added += a;
            deleted += d;
        }
    } else {
        let old_opt = p
            .get("Target")
            .and_then(|v| v.as_str())
            .or_else(|| p.get("TargetContent").and_then(|v| v.as_str()))
            .or_else(|| p.get("old_string").and_then(|v| v.as_str()))
            .or_else(|| p.get("old_str").and_then(|v| v.as_str()));
        let new_opt = p
            .get("Replacement")
            .and_then(|v| v.as_str())
            .or_else(|| p.get("ReplacementContent").and_then(|v| v.as_str()))
            .or_else(|| p.get("new_string").and_then(|v| v.as_str()))
            .or_else(|| p.get("new_str").and_then(|v| v.as_str()));
        if old_opt.is_some() || new_opt.is_some() {
            let (a, d) = count_line_pair_delta(old_opt.unwrap_or(""), new_opt.unwrap_or(""));
            added += a;
            deleted += d;
        }
    }
    (added, deleted)
}

#[derive(Debug, Clone, Default)]
pub struct ChecklistStep {
    pub title: String,
    pub status: String,
}

impl ChecklistStep {
    pub fn to_json(&self) -> JsonValue {
        let mut m = BTreeMap::new();
        m.insert("title".to_string(), JsonValue::Str(self.title.clone()));
        m.insert("status".to_string(), JsonValue::Str(self.status.clone()));
        JsonValue::Object(m)
    }
}

#[derive(Debug, Clone, Default)]
pub struct ToolRecord {
    pub name: String,
    pub detail: String,
    pub file_path: String,
    pub is_edit: bool,
    pub added: usize,
    pub deleted: usize,
}

impl ToolRecord {
    pub fn to_json(&self) -> JsonValue {
        let mut m = BTreeMap::new();
        m.insert("name".to_string(), JsonValue::Str(self.name.clone()));
        if !self.detail.is_empty() {
            m.insert("detail".to_string(), JsonValue::Str(self.detail.clone()));
        }
        if !self.file_path.is_empty() {
            m.insert(
                "filePath".to_string(),
                JsonValue::Str(self.file_path.clone()),
            );
        }
        if self.is_edit {
            m.insert("isEdit".to_string(), JsonValue::Bool(true));
            if self.added > 0 {
                m.insert("added".to_string(), JsonValue::Number(self.added as f64));
            }
            if self.deleted > 0 {
                m.insert(
                    "deleted".to_string(),
                    JsonValue::Number(self.deleted as f64),
                );
            }
        }
        JsonValue::Object(m)
    }
}

/// [ZH] 三厂商统一流式累积状态机（零 GC 增量维护思维链、工具记录、计划清单与正文）
/// [EN] Unified 3-vendor streaming accumulator state machine
#[derive(Debug, Clone, Default)]
pub struct StreamAccumulator {
    pub spawned_conversation_id: String,
    pub thoughts: Vec<String>,
    pub tools: Vec<ToolRecord>,
    pub tool_keys: BTreeSet<String>,
    pub checklist: Vec<ChecklistStep>,
    pub focus: String,
    pub streamed_text: String,
    pub final_text: String,
    pub plain_lines: Vec<String>,
    pub error_messages: Vec<String>,
    pub stderr_text: String,
    pub turn_failed: bool,
    pub new_thinking_block_pending: bool,
}

impl StreamAccumulator {
    pub fn current_structured_body(&self) -> String {
        if !self.final_text.is_empty() {
            self.final_text.clone()
        } else {
            self.streamed_text.trim().to_string()
        }
    }

    pub fn current_body(&self) -> String {
        let structured = self.current_structured_body();
        if !structured.is_empty() {
            structured
        } else {
            self.plain_lines.join("\n").trim().to_string()
        }
    }

    pub fn add_thought(&mut self, txt: &str) {
        let clean = txt.trim();
        if clean.is_empty() {
            return;
        }
        if self.thoughts.last().map(|s| s.as_str()) != Some(clean) {
            self.thoughts.push(clean.to_string());
        }
    }

    pub fn append_thought_delta(&mut self, delta: &str) {
        if delta.is_empty() {
            return;
        }
        if let Some(last) = self.thoughts.last_mut() {
            last.push_str(delta);
        } else {
            self.thoughts.push(delta.to_string());
        }
    }

    pub fn add_tool(
        &mut self,
        name: &str,
        detail: &str,
        file_path: &str,
        raw_params: Option<&JsonValue>,
    ) {
        let nm = name.trim();
        if nm.is_empty() {
            return;
        }
        if nm == "update_steps" {
            if let Some(steps_arr) = raw_params
                .and_then(|p| p.get("steps"))
                .and_then(|v| v.as_array())
            {
                let mut next = Vec::new();
                for s in steps_arr {
                    if let Some(title) = s.get("title").and_then(|v| v.as_str()) {
                        let clean_t = title.trim();
                        if !clean_t.is_empty() {
                            let st = s
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("pending")
                                .trim();
                            next.push(ChecklistStep {
                                title: clean_t.to_string(),
                                status: if st.is_empty() {
                                    "pending".to_string()
                                } else {
                                    st.to_string()
                                },
                            });
                        }
                    }
                }
                self.checklist = next;
                return;
            }
        }
        if nm == "update_focus" {
            if let Some(fc) = raw_params
                .and_then(|p| p.get("focus"))
                .and_then(|v| v.as_str())
            {
                let clean_f = fc.trim();
                if !clean_f.is_empty() {
                    self.focus = clip_prefix_chars(clean_f, 140);
                }
            }
        }
        let trimmed_fp = file_path.trim();
        let clean_fp = if trimmed_fp.starts_with('/') {
            trimmed_fp.to_string()
        } else {
            String::new()
        };
        let clean_detail = if !detail.trim().is_empty() {
            clip_prefix_chars(detail.trim(), 80)
        } else if !clean_fp.is_empty() {
            let base = Path::new(&clean_fp)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            clip_prefix_chars(base, 80)
        } else {
            String::new()
        };
        let key = format!("{}::{}::{}", nm, clean_detail, clean_fp);
        if self.tool_keys.insert(key) {
            let is_edit = is_stream_edit_tool_name(nm);
            let (added, deleted) = if is_edit {
                estimate_stream_tool_diff_delta(nm, raw_params)
            } else {
                (0, 0)
            };
            self.tools.push(ToolRecord {
                name: nm.to_string(),
                detail: clean_detail,
                file_path: clean_fp,
                is_edit,
                added,
                deleted,
            });
        }
    }

    pub fn to_json(&self) -> JsonValue {
        let mut m = BTreeMap::new();
        m.insert(
            "spawnedConversationId".to_string(),
            JsonValue::Str(self.spawned_conversation_id.clone()),
        );
        m.insert(
            "thoughts".to_string(),
            JsonValue::Array(self.thoughts.iter().cloned().map(JsonValue::Str).collect()),
        );
        m.insert(
            "tools".to_string(),
            JsonValue::Array(self.tools.iter().map(|t| t.to_json()).collect()),
        );
        m.insert(
            "checklist".to_string(),
            JsonValue::Array(self.checklist.iter().map(|c| c.to_json()).collect()),
        );
        m.insert("focus".to_string(), JsonValue::Str(self.focus.clone()));
        m.insert(
            "streamedText".to_string(),
            JsonValue::Str(self.streamed_text.clone()),
        );
        m.insert(
            "finalText".to_string(),
            JsonValue::Str(self.final_text.clone()),
        );
        m.insert("body".to_string(), JsonValue::Str(self.current_body()));
        m.insert(
            "plainLines".to_string(),
            JsonValue::Array(
                self.plain_lines
                    .iter()
                    .cloned()
                    .map(JsonValue::Str)
                    .collect(),
            ),
        );
        m.insert(
            "errorMessages".to_string(),
            JsonValue::Array(
                self.error_messages
                    .iter()
                    .cloned()
                    .map(JsonValue::Str)
                    .collect(),
            ),
        );
        m.insert("turnFailed".to_string(), JsonValue::Bool(self.turn_failed));
        JsonValue::Object(m)
    }
}

fn is_braille_spinner_only(s: &str) -> bool {
    s.chars().all(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '⠋' | '⠙' | '⠹' | '⠸' | '⠼' | '⠴' | '⠦' | '⠧' | '⠇' | '⠏'
            )
    })
}

fn basename_str(fp: &str) -> &str {
    Path::new(fp)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
}

fn first_non_empty_str<'a>(obj: &'a JsonValue, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            if !s.is_empty() {
                return s;
            }
        }
    }
    ""
}

fn json_err_string(v: &JsonValue) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(m) = v.get("message").and_then(|x| x.as_str()) {
        return m.to_string();
    }
    v.to_json_string()
}

/// [ZH] 解析单行三家智能体 CLI（Antigravity `agy` / OpenAI `codex` / Anthropic `claude`）流式 NDJSON 输出
/// [EN] Parse a single streaming NDJSON output line across Antigravity, Codex, and Claude CLI formats
pub fn parse_cli_stream_ndjson_line(line: &str, acc: &mut StreamAccumulator) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    if !trimmed.starts_with('{') {
        if !is_braille_spinner_only(trimmed) {
            acc.plain_lines.push(trimmed.to_string());
        }
        return true;
    }
    let Ok(parsed) = parse_json(trimmed) else {
        return false;
    };
    if parsed.as_object().is_none() {
        return false;
    }

    let obj = if parsed.get("type").and_then(|v| v.as_str()) == Some("stream_event")
        && parsed.get("event").and_then(|v| v.as_object()).is_some()
    {
        if let Some(sid) = parsed.get("session_id").and_then(|v| v.as_str()) {
            if !sid.is_empty() && acc.spawned_conversation_id.is_empty() {
                acc.spawned_conversation_id = sid.to_string();
            }
        }
        parsed.get("event").unwrap()
    } else {
        &parsed
    };

    for id_key in ["conversation_id", "thread_id", "session_id"] {
        if let Some(cid) = obj.get(id_key).and_then(|v| v.as_str()) {
            if !cid.is_empty() {
                acc.spawned_conversation_id = cid.to_string();
                break;
            }
        }
    }

    // 0) Antigravity CLI (`agy --output-format stream-json`)
    if let Some(ev) = obj.get("event").and_then(|v| v.as_str()) {
        if ev == "init" {
            if let Some(cid) = obj.get("conversation_id").and_then(|v| v.as_str()) {
                if !cid.is_empty() {
                    acc.spawned_conversation_id = cid.to_string();
                }
            }
            return false;
        }
        if ev == "step_update" {
            if let Some(su) = obj.get("step_update") {
                if su.as_object().is_some() {
                    if let Some(cid) = su.get("conversation_id").and_then(|v| v.as_str()) {
                        if !cid.is_empty() {
                            acc.spawned_conversation_id = cid.to_string();
                        }
                    }
                    let mut touched = false;
                    if let Some(td) = su.get("thinking_delta").and_then(|v| v.as_str()) {
                        if !td.is_empty() {
                            acc.append_thought_delta(td);
                            touched = true;
                        }
                    } else if let Some(th) = su
                        .get("thinking")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            su.get("thought")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                        })
                        .or_else(|| {
                            su.get("planner_response")
                                .and_then(|p| p.get("thinking"))
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                        })
                        .or_else(|| {
                            su.get("thought_summary")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                        })
                        .or_else(|| {
                            su.get("reasoning")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                        })
                    {
                        acc.add_thought(th);
                        touched = true;
                    }

                    let st_type = su
                        .get("step_type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let has_text_delta = su
                        .get("text_delta")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    if st_type == "thinking" && !has_text_delta {
                        if let Some(c) = su.get("content").and_then(|v| v.as_str()) {
                            if !c.trim().is_empty() {
                                acc.add_thought(c);
                                touched = true;
                            }
                        }
                    }

                    let tool_name = su
                        .get("tool_name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            su.get("tool_info")
                                .and_then(|ti| ti.get("name"))
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                        })
                        .or_else(|| {
                            su.get("name")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                        })
                        .unwrap_or("");

                    if !tool_name.is_empty() {
                        let params = su
                            .get("tool_info")
                            .and_then(|ti| ti.get("parameters"))
                            .or_else(|| su.get("tool_args"));
                        let raw_fp = params
                            .map(|p| {
                                first_non_empty_str(
                                    p,
                                    &["Path", "file_path", "TargetFile", "DirectoryPath", "path"],
                                )
                            })
                            .unwrap_or("");
                        let fp_str = if raw_fp.starts_with('/') { raw_fp } else { "" };
                        let detail_str = if !fp_str.is_empty() {
                            basename_str(fp_str)
                        } else {
                            params
                                .map(|p| {
                                    first_non_empty_str(p, &["toolSummary", "CommandLine", "query"])
                                })
                                .filter(|s| !s.is_empty())
                                .or_else(|| su.get("summary").and_then(|v| v.as_str()))
                                .unwrap_or("")
                        };
                        acc.add_tool(tool_name, detail_str, fp_str, params);
                        touched = true;
                    }

                    if let Some(tcs) = su.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tcs {
                            let tc_name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let tc_args = tc.get("args");
                            let tc_fp = tc_args
                                .map(|a| first_non_empty_str(a, &["Path", "file_path"]))
                                .unwrap_or("");
                            let detail = if tc_fp.starts_with('/') {
                                basename_str(tc_fp)
                            } else {
                                tc_args
                                    .and_then(|a| a.get("toolSummary"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                            };
                            acc.add_tool(tc_name, detail, tc_fp, tc_args);
                            touched = true;
                        }
                    }

                    if !st_type.is_empty()
                        && !matches!(
                            st_type.as_str(),
                            "user_input"
                                | "agent_response"
                                | "thinking"
                                | "planner_response"
                                | "checkpoint"
                                | "system_message"
                        )
                        && tool_name.is_empty()
                    {
                        let sum = su.get("summary").and_then(|v| v.as_str()).unwrap_or("");
                        acc.add_tool(&st_type, sum, "", None);
                        touched = true;
                    }

                    if let Some(td) = su.get("text_delta").and_then(|v| v.as_str()) {
                        if !td.is_empty() {
                            acc.streamed_text.push_str(td);
                            touched = true;
                        }
                    } else if st_type == "agent_response" {
                        if let Some(c) = su.get("content").and_then(|v| v.as_str()) {
                            if !c.trim().is_empty() {
                                acc.final_text = c.trim().to_string();
                                touched = true;
                            }
                        }
                    }
                    return touched;
                }
            }
        }
        if ev == "result" {
            if let Some(res) = obj.get("result") {
                if res.as_object().is_some() {
                    if let Some(cid) = res.get("conversation_id").and_then(|v| v.as_str()) {
                        if !cid.is_empty() {
                            acc.spawned_conversation_id = cid.to_string();
                        }
                    }
                    if let Some(resp) = res.get("response").and_then(|v| v.as_str()) {
                        if !resp.trim().is_empty() {
                            acc.final_text = resp.trim().to_string();
                        }
                    }
                    let is_err_status = res.get("status").and_then(|v| v.as_str()) == Some("ERROR");
                    if let Some(err_val) = res.get("error") {
                        if !matches!(err_val, JsonValue::Null | JsonValue::Bool(false)) {
                            let em = json_err_string(err_val);
                            if !em.is_empty() || is_err_status {
                                acc.error_messages.push(em);
                            }
                        }
                    }
                    return true;
                }
            }
        }
    }

    let obj_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");

    // 1) Claude / Antigravity streaming content_block deltas
    if obj_type == "content_block_start" {
        if let Some(cb) = obj.get("content_block") {
            let cb_type = cb.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if cb_type == "thinking" {
                acc.new_thinking_block_pending = true;
                if let Some(th) = cb.get("thinking").and_then(|v| v.as_str()) {
                    if !th.trim().is_empty() {
                        acc.add_thought(th);
                        acc.new_thinking_block_pending = false;
                    }
                }
                return true;
            }
            if cb_type == "tool_use" {
                let name = cb.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let input = cb.get("input");
                let raw_fp = input
                    .map(|inp| first_non_empty_str(inp, &["Path", "file_path", "path"]))
                    .unwrap_or("");
                let fp_str = if raw_fp.starts_with('/') { raw_fp } else { "" };
                let detail = if !fp_str.is_empty() {
                    basename_str(fp_str)
                } else {
                    input
                        .and_then(|inp| inp.get("command"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                };
                acc.add_tool(name, detail, fp_str, input);
                return true;
            }
        }
    }

    let has_delta_text_or_thinking = obj
        .get("delta")
        .map(|d| {
            d.get("text").and_then(|v| v.as_str()).is_some()
                || d.get("thinking").and_then(|v| v.as_str()).is_some()
        })
        .unwrap_or(false);

    if obj_type == "content_block_delta"
        || obj_type == "thinking_delta"
        || obj_type == "text_delta"
        || has_delta_text_or_thinking
    {
        let d = obj
            .get("delta")
            .filter(|v| v.as_object().is_some())
            .unwrap_or(obj);
        let d_type = d.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let mut append_or_start_thought = |chunk: &str| {
            if acc.new_thinking_block_pending {
                acc.new_thinking_block_pending = false;
                if !chunk.is_empty() {
                    acc.thoughts.push(chunk.to_string());
                }
                return;
            }
            acc.append_thought_delta(chunk);
        };
        if d_type == "thinking_delta" {
            if let Some(th) = d.get("thinking").and_then(|v| v.as_str()) {
                if !th.is_empty() {
                    append_or_start_thought(th);
                }
            }
        } else if d_type == "text_delta" {
            if let Some(tx) = d.get("text").and_then(|v| v.as_str()) {
                if !tx.is_empty() {
                    acc.streamed_text.push_str(tx);
                }
            }
        } else if let Some(tx) = d.get("text").and_then(|v| v.as_str()) {
            acc.streamed_text.push_str(tx);
        } else if let Some(th) = d.get("thinking").and_then(|v| v.as_str()) {
            append_or_start_thought(th);
        }
        return true;
    }

    if obj_type == "tool_use" {
        let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let input = obj.get("input");
        let raw_fp = input
            .map(|inp| first_non_empty_str(inp, &["Path", "file_path", "path"]))
            .unwrap_or("");
        let fp_str = if raw_fp.starts_with('/') { raw_fp } else { "" };
        let detail = if !fp_str.is_empty() {
            basename_str(fp_str)
        } else {
            input
                .and_then(|inp| inp.get("command"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
        };
        acc.add_tool(name, detail, fp_str, input);
        return true;
    }

    // 2) Antigravity PLANNER_RESPONSE
    if obj_type == "PLANNER_RESPONSE" {
        if let Some(th) = obj
            .get("thinking")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| obj.get("thought").and_then(|v| v.as_str()))
        {
            acc.add_thought(th);
        }
        if let Some(tcs) = obj.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in tcs {
                let tc_name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let tc_args = tc.get("args");
                let raw_fp = tc_args
                    .map(|a| first_non_empty_str(a, &["Path", "file_path"]))
                    .unwrap_or("");
                let fp_str = if raw_fp.starts_with('/') { raw_fp } else { "" };
                let detail = if !fp_str.is_empty() {
                    basename_str(fp_str)
                } else {
                    tc_args
                        .and_then(|a| a.get("toolSummary"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                };
                acc.add_tool(tc_name, detail, fp_str, tc_args);
            }
        }
        if let Some(c) = obj.get("content").and_then(|v| v.as_str()) {
            if !c.trim().is_empty() {
                acc.final_text = c.trim().to_string();
            }
        }
        return true;
    }

    // 3) Claude stream-json assistant / result records
    let msg_role = obj
        .get("message")
        .and_then(|m| m.get("role"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if obj_type == "assistant" || msg_role == "assistant" {
        if let Some(content_arr) = obj
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|v| v.as_array())
        {
            let is_api_err = obj
                .get("is_api_error_message")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || obj
                    .get("error")
                    .map(|v| !matches!(v, JsonValue::Null | JsonValue::Bool(false)))
                    .unwrap_or(false);
            if is_api_err {
                let joined: Vec<&str> = content_arr
                    .iter()
                    .filter_map(|b| b.get("text").and_then(|v| v.as_str()))
                    .filter(|s| !s.is_empty())
                    .collect();
                let err_txt = if !joined.is_empty() {
                    joined.join(" ").trim().to_string()
                } else {
                    obj.get("error")
                        .map(json_err_string)
                        .unwrap_or_else(|| "API error".to_string())
                };
                acc.error_messages.push(err_txt);
                acc.turn_failed = true;
                return true;
            }
            let mut text_parts = Vec::new();
            for blk in content_arr {
                let b_type = blk.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if b_type == "thinking" {
                    if let Some(th) = blk.get("thinking").and_then(|v| v.as_str()) {
                        if !th.is_empty() {
                            acc.add_thought(th);
                        }
                    }
                } else if b_type == "tool_use" {
                    if let Some(nm) = blk.get("name").and_then(|v| v.as_str()) {
                        if !nm.is_empty() {
                            let inp = blk.get("input");
                            let raw_fp = inp
                                .map(|i| first_non_empty_str(i, &["file_path", "path"]))
                                .unwrap_or("");
                            let fp_str = if raw_fp.starts_with('/') { raw_fp } else { "" };
                            let detail = if !fp_str.is_empty() {
                                basename_str(fp_str)
                            } else {
                                inp.and_then(|i| i.get("command"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                            };
                            acc.add_tool(nm, detail, fp_str, inp);
                        }
                    }
                } else if b_type == "text" {
                    if let Some(tx) = blk.get("text").and_then(|v| v.as_str()) {
                        if !tx.is_empty() {
                            text_parts.push(tx.to_string());
                        }
                    }
                }
            }
            if !text_parts.is_empty() {
                acc.final_text = text_parts.join("\n\n").trim().to_string();
            }
            return true;
        }
    }

    if obj_type == "result" {
        let is_err = obj
            .get("is_error")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || obj
                .get("subtype")
                .and_then(|v| v.as_str())
                .map(|s| s.starts_with("error"))
                .unwrap_or(false);
        if is_err {
            let err_txt = obj
                .get("result")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| obj.get("error").map(json_err_string))
                .unwrap_or_else(|| "Agent execution error".to_string());
            acc.error_messages.push(err_txt);
            acc.turn_failed = true;
            return true;
        }
        if let Some(res_str) = obj.get("result").and_then(|v| v.as_str()) {
            if !res_str.trim().is_empty() {
                acc.final_text = res_str.trim().to_string();
                return true;
            }
        }
    }

    // 4) Codex exec --json events
    if matches!(
        obj_type,
        "item.completed" | "item.updated" | "item.started"
    ) {
        if let Some(it) = obj.get("item") {
            let it_type = it
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if it_type == "error" {
                let is_warn = it.get("severity").and_then(|v| v.as_str()) == Some("warning");
                if !is_warn {
                    let em = it
                        .get("message")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| it.get("error").map(json_err_string))
                        .unwrap_or_default();
                    if !em.is_empty() {
                        acc.error_messages.push(em);
                    }
                }
                return false;
            }
            if it_type == "reasoning" {
                let sum_arr = it
                    .get("summary")
                    .and_then(|v| v.as_array())
                    .or_else(|| it.get("summary_text").and_then(|v| v.as_array()))
                    .or_else(|| it.get("raw_content").and_then(|v| v.as_array()));
                if let Some(arr) = sum_arr {
                    for s in arr {
                        let st = s
                            .as_str()
                            .or_else(|| s.get("text").and_then(|v| v.as_str()))
                            .unwrap_or("");
                        if !st.is_empty() {
                            acc.add_thought(st);
                        }
                    }
                } else if let Some(tx) = it.get("text").and_then(|v| v.as_str()) {
                    if !tx.is_empty() {
                        acc.add_thought(tx);
                    }
                }
            } else if it_type == "agent_message" || it_type == "agentmessage" {
                if let Some(tx) = it.get("text").and_then(|v| v.as_str()) {
                    if !tx.trim().is_empty() {
                        acc.final_text = tx.trim().to_string();
                    }
                } else if let Some(arr) = it.get("content").and_then(|v| v.as_array()) {
                    let joined: Vec<&str> = arr
                        .iter()
                        .filter_map(|c| {
                            c.as_str()
                                .or_else(|| c.get("text").and_then(|v| v.as_str()))
                        })
                        .filter(|s| !s.is_empty())
                        .collect();
                    let j = joined.join("\n").trim().to_string();
                    if !j.is_empty() {
                        acc.final_text = j;
                    }
                }
            } else if it_type == "command_execution" || it_type == "commandexecution" {
                let cmd_str = if let Some(arr) = it.get("command").and_then(|v| v.as_array()) {
                    arr.get(2)
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            arr.iter()
                                .filter_map(|x| x.as_str())
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                } else {
                    it.get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                };
                if !cmd_str.is_empty() {
                    acc.add_tool("shell", &cmd_str, "", None);
                }
            } else if it_type == "file_change" || it_type == "filechange" {
                let fp = if let Some(ch_arr) = it.get("changes").and_then(|v| v.as_array()) {
                    ch_arr
                        .first()
                        .and_then(|c| c.get("path"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                } else {
                    it.get("path").and_then(|v| v.as_str()).unwrap_or("")
                };
                let detail = if !fp.is_empty() { basename_str(fp) } else { "" };
                let abs_fp = if fp.starts_with('/') { fp } else { "" };
                acc.add_tool("file_change", detail, abs_fp, None);
            } else if it_type == "mcp_tool_call" {
                if let Some(tl) = it.get("tool").and_then(|v| v.as_str()) {
                    if !tl.is_empty() {
                        let srv = it.get("server").and_then(|v| v.as_str()).unwrap_or("");
                        acc.add_tool(tl, srv, "", None);
                    }
                }
            }
            return true;
        }
    }

    if obj_type == "turn.failed" {
        acc.turn_failed = true;
        let em = obj
            .get("error")
            .map(json_err_string)
            .or_else(|| {
                obj.get("message")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default();
        if !em.is_empty() {
            acc.error_messages.push(em);
        }
        return true;
    }

    if let Some(msg) = obj.get("msg") {
        if msg.as_object().is_some() {
            let m_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if m_type == "agent_reasoning" {
                if let Some(tx) = msg.get("text").and_then(|v| v.as_str()) {
                    if !tx.is_empty() {
                        acc.add_thought(tx);
                    }
                }
            } else if m_type == "agent_message" {
                if let Some(m) = msg.get("message").and_then(|v| v.as_str()) {
                    acc.final_text = m.trim().to_string();
                }
            }
            return true;
        }
    }

    if let Some(c) = obj.get("content").and_then(|v| v.as_str()) {
        let role = obj.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "assistant" || obj_type == "message" {
            acc.final_text = c.trim().to_string();
            return true;
        }
    }

    if obj_type == "error"
        || obj
            .get("error")
            .map(|v| !matches!(v, JsonValue::Null | JsonValue::Bool(false)))
            .unwrap_or(false)
    {
        let em = obj
            .get("error")
            .map(json_err_string)
            .or_else(|| {
                obj.get("message")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default();
        if !em.is_empty() {
            acc.error_messages.push(em);
        }
    }

    true
}

/// [ZH] 批量解析流式 NDJSON 行并返回结构化累积快照（供 N-API 与影子一致性测试调用）
/// [EN] Batch-parse streaming NDJSON lines into an accumulated JSON snapshot
pub fn parse_cli_stream_ndjson_batch_to_json(lines_json: &str) -> JsonValue {
    let mut acc = StreamAccumulator::default();
    if let Ok(parsed) = parse_json(lines_json) {
        if let Some(arr) = parsed.as_array() {
            for item in arr {
                if let Some(line) = item.as_str() {
                    let _ = parse_cli_stream_ndjson_line(line, &mut acc);
                }
            }
        } else if let Some(single) = parsed.as_str() {
            for line in single.lines() {
                let _ = parse_cli_stream_ndjson_line(line, &mut acc);
            }
        }
    }
    acc.to_json()
}

// ============================================================================
// 跨 IDE 运行态账本、伴随轮次追加与指令队列原子结算
// ============================================================================

fn resolve_inspector_live_run_path(base_home: &Path) -> PathBuf {
    base_home
        .join(".multi-harness-hub")
        .join("orca-live-runs.json")
}

fn resolve_companion_pulse_path(base_home: &Path) -> PathBuf {
    base_home
        .join(".multi-harness-hub")
        .join("orca-companion-sync.json")
}

fn resolve_companion_turns_path(harness: &str, session_id: &str, base_home: &Path) -> PathBuf {
    let safe_h: String = if harness.is_empty() {
        "antigravity".to_string()
    } else {
        harness
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    let raw_s = if session_id.is_empty() {
        "session"
    } else {
        session_id
    };
    let safe_s: String = raw_s
        .chars()
        .take(96)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    base_home
        .join(".multi-harness-hub")
        .join("orca-inspector-turns")
        .join(format!("{}__{}.jsonl", safe_h, safe_s))
}

fn touch_companion_pulse(session_key: &str, base_home: &Path) {
    let mut m = BTreeMap::new();
    m.insert("version".to_string(), JsonValue::Number(1.0));
    m.insert(
        "sessionKey".to_string(),
        JsonValue::Str(session_key.to_string()),
    );
    m.insert(
        "updatedAt".to_string(),
        JsonValue::Number(now_unix_ms() as f64),
    );
    let _ = write_json_file_atomic(
        &resolve_companion_pulse_path(base_home),
        &JsonValue::Object(m),
        0o600,
    );
}

pub fn append_inspector_companion_turn(
    base_home: &Path,
    harness: &str,
    session_id: &str,
    turn_obj: &JsonValue,
) -> bool {
    if harness.is_empty() || session_id.is_empty() {
        return false;
    }
    let fp = resolve_companion_turns_path(harness, session_id, base_home);
    if let Some(parent) = fp.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let mut line = turn_obj.to_json_string();
    line.push('\n');
    let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&fp) else {
        return false;
    };
    let _ = fs::set_permissions(&fp, fs::Permissions::from_mode(0o600));
    if f.write_all(line.as_bytes()).is_err() {
        return false;
    }
    touch_companion_pulse(&format!("{}:{}", harness, session_id), base_home);
    true
}

pub fn set_inspector_live_run_state(
    base_home: &Path,
    harness: &str,
    session_id: &str,
    live_state: Option<BTreeMap<String, JsonValue>>,
) -> bool {
    if harness.is_empty() || session_id.is_empty() {
        return false;
    }
    let session_key = format!("{}:{}", harness, session_id);
    let fp = resolve_inspector_live_run_path(base_home);
    if let Some(parent) = fp.parent() {
        let _ = fs::create_dir_all(parent);
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    with_mhh_file_lock(&fp, 2500, || {
        let mut raw_runs = BTreeMap::new();
        if let Ok(txt) = fs::read_to_string(&fp) {
            if let Ok(parsed) = parse_json(&txt) {
                if let Some(r) = parsed.get("runs").and_then(|v| v.as_object()) {
                    raw_runs = r.clone();
                }
            }
        }
        let now = now_unix_ms();
        let mut active = BTreeMap::new();
        for (k, rec) in &raw_runs {
            let Some(obj) = rec.as_object() else {
                continue;
            };
            let updated = obj
                .get("updatedAtMs")
                .and_then(|v| v.as_i64())
                .or_else(|| obj.get("startedAtMs").and_then(|v| v.as_i64()))
                .unwrap_or(0);
            let owner_pid = obj
                .get("ownerPid")
                .and_then(|v| v.as_i64())
                .unwrap_or(0) as i32;
            let child_pid = obj
                .get("childPid")
                .and_then(|v| v.as_i64())
                .unwrap_or(0) as i32;
            let max_age = if owner_pid > 1 {
                LIVE_RUN_MAX_AGE_MS
            } else {
                LEGACY_PIDLESS_MAX_AGE_MS
            };
            let age_ok = updated > 0 && (now - updated) <= max_age;
            let owner_ok = owner_pid <= 1 || is_pid_alive(owner_pid);
            let child_ok = child_pid <= 1 || is_pid_alive(child_pid);
            if age_ok && owner_ok && child_ok {
                active.insert(k.clone(), JsonValue::Object(obj.clone()));
            }
        }

        match live_state {
            None => {
                if !raw_runs.contains_key(&session_key) {
                    return true;
                }
                active.remove(&session_key);
            }
            Some(next_fields) => {
                let mut merged = active
                    .get(&session_key)
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default();
                let prev_owner = merged
                    .get("ownerPid")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let prev_started = merged
                    .get("startedAtMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                for (fk, fv) in next_fields {
                    merged.insert(fk, fv);
                }
                let owner_pid = merged
                    .get("ownerPid")
                    .and_then(|v| v.as_i64())
                    .filter(|p| *p > 1)
                    .unwrap_or_else(|| {
                        if prev_owner > 1 {
                            prev_owner
                        } else {
                            std::process::id() as i64
                        }
                    });
                let started_ms = merged
                    .get("startedAtMs")
                    .and_then(|v| v.as_i64())
                    .filter(|t| *t > 0)
                    .unwrap_or_else(|| if prev_started > 0 { prev_started } else { now });
                merged.insert("ownerPid".to_string(), JsonValue::Number(owner_pid as f64));
                merged.insert("harness".to_string(), JsonValue::Str(harness.to_string()));
                merged.insert(
                    "sessionId".to_string(),
                    JsonValue::Str(session_id.to_string()),
                );
                merged.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
                merged.insert(
                    "startedAtMs".to_string(),
                    JsonValue::Number(started_ms as f64),
                );
                merged.insert("updatedAtMs".to_string(), JsonValue::Number(now as f64));
                active.insert(session_key, JsonValue::Object(merged));
            }
        }

        let mut doc = BTreeMap::new();
        doc.insert("version".to_string(), JsonValue::Number(1.0));
        doc.insert("updatedAt".to_string(), JsonValue::Number(now as f64));
        doc.insert("runs".to_string(), JsonValue::Object(active));
        write_json_file_atomic(&fp, &JsonValue::Object(doc), 0o600).is_ok()
    })
    .unwrap_or(false)
}

fn settle_queued_prompt_in_ledger(
    base_home: &Path,
    session_key: &str,
    item_id: &str,
    request_id: &str,
    ok: bool,
    err_text: &str,
) {
    if session_key.trim().is_empty() || (item_id.is_empty() && request_id.is_empty()) {
        return;
    }
    let store_path = base_home
        .join(".multi-harness-hub")
        .join("prompt-queues.json");
    if !store_path.is_file() {
        return;
    }
    let _ = with_mhh_file_lock(&store_path, 2500, || {
        let Ok(raw) = fs::read_to_string(&store_path) else {
            return;
        };
        let Ok(parsed) = parse_json(&raw) else {
            return;
        };
        let Some(mut queues_map) = parsed.get("queues").and_then(|v| v.as_object()).cloned() else {
            return;
        };
        let Some(arr) = queues_map
            .get(session_key)
            .and_then(|v| v.as_array())
            .map(|s| s.to_vec())
        else {
            return;
        };
        let mut next_list = Vec::with_capacity(arr.len());
        let mut matched = false;
        let now = now_unix_ms();
        for entry in arr {
            let id_hit = !item_id.is_empty()
                && entry.get("id").and_then(|v| v.as_str()) == Some(item_id);
            let req_hit = !request_id.is_empty()
                && entry.get("requestId").and_then(|v| v.as_str()) == Some(request_id);
            if !matched && (id_hit || req_hit) {
                matched = true;
                if ok {
                    continue;
                }
                if let Some(mut obj) = entry.as_object().cloned() {
                    obj.insert("status".to_string(), JsonValue::Str("failed".to_string()));
                    obj.insert(
                        "error".to_string(),
                        JsonValue::Str(if err_text.is_empty() {
                            "Dispatch failed".to_string()
                        } else {
                            err_text.to_string()
                        }),
                    );
                    obj.insert("requestId".to_string(), JsonValue::Str(String::new()));
                    obj.insert("updatedAt".to_string(), JsonValue::Number(now as f64));
                    next_list.push(JsonValue::Object(obj));
                }
            } else {
                next_list.push(entry);
            }
        }
        if !matched {
            return;
        }
        if next_list.is_empty() {
            queues_map.remove(session_key);
        } else {
            queues_map.insert(session_key.to_string(), JsonValue::Array(next_list));
        }
        let mut root = BTreeMap::new();
        root.insert("version".to_string(), JsonValue::Number(1.0));
        root.insert("queues".to_string(), JsonValue::Object(queues_map));
        let _ = write_json_file_atomic(&store_path, &JsonValue::Object(root), 0o644);
    });
}

// ============================================================================
// 状态读取、僵尸自愈、枚举与显式中止（Stop `■`）
// ============================================================================

/// [ZH] 读取单条后台轮次状态并在进程已消亡时自动自愈状态（兼容共享 `rust-daemon` 守护模型）
/// [EN] Read a detached turn state record and auto-heal if its supervisor/child PIDs exited
pub fn read_live_turn_state(request_id: &str, base_home: &Path) -> Option<JsonValue> {
    if request_id.trim().is_empty() {
        return None;
    }
    let fp = resolve_live_turn_state_path(request_id, base_home);
    let raw = fs::read_to_string(&fp).ok()?;
    let st = parse_json(raw.trim()).ok()?;
    let obj = st.as_object()?;
    let req_id = obj.get("requestId")?.as_str()?;
    if req_id.is_empty() {
        return None;
    }
    let running = obj.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
    if running {
        let now = now_unix_ms();
        let sup_pid = obj
            .get("supervisorPid")
            .and_then(|v| v.as_i64())
            .unwrap_or(0) as i32;
        let child_pid = obj
            .get("childPid")
            .and_then(|v| v.as_i64())
            .unwrap_or(0) as i32;
        let is_shared_daemon = obj
            .get("supervisorSharedDaemon")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || obj.get("supervisorEngine").and_then(|v| v.as_str()) == Some("rust-daemon");
        let started_at = obj
            .get("startedAtMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let sup_alive = sup_pid > 1 && is_pid_alive(sup_pid);
        let child_alive = child_pid > 1 && is_pid_alive(child_pid);
        let abort_file = resolve_live_turn_abort_path(req_id, base_home);
        let was_aborted = abort_file.exists();
        let ever_had_pid = sup_pid > 1 || child_pid > 1;
        let within_grace = !ever_had_pid && !was_aborted && (now - started_at) < STARTUP_PID_GRACE_MS;

        let dead = if is_shared_daemon {
            !sup_alive && !child_alive && !within_grace
        } else {
            !sup_alive && !child_alive && !within_grace
        };

        if dead {
            let mut healed = obj.clone();
            let mut snap = healed
                .get("snapshot")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            let has_body = snap
                .get("body")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let healed_phase = if was_aborted {
                "aborted"
            } else if has_body {
                "done"
            } else {
                "error"
            };
            snap.insert(
                "phase".to_string(),
                JsonValue::Str(healed_phase.to_string()),
            );
            if healed_phase == "error" && !snap.contains_key("error") {
                snap.insert(
                    "error".to_string(),
                    JsonValue::Str("Background turn process exited unexpectedly.".to_string()),
                );
            }
            if was_aborted {
                unlink_quiet(&abort_file);
            }
            let next_seq = healed.get("seq").and_then(|v| v.as_i64()).unwrap_or(1) + 1;
            healed.insert("running".to_string(), JsonValue::Bool(false));
            healed.insert(
                "phase".to_string(),
                JsonValue::Str(healed_phase.to_string()),
            );
            healed.insert("finishedAtMs".to_string(), JsonValue::Number(now as f64));
            healed.insert("updatedAtMs".to_string(), JsonValue::Number(now as f64));
            healed.insert("seq".to_string(), JsonValue::Number(next_seq as f64));
            healed.insert("snapshot".to_string(), JsonValue::Object(snap));
            let healed_val = JsonValue::Object(healed);
            let _ = write_json_file_atomic(&fp, &healed_val, 0o600);
            let sh = obj
                .get("sourceHarness")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let sid = obj.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
            if !sh.is_empty() && !sid.is_empty() {
                set_inspector_live_run_state(base_home, sh, sid, None);
            }
            return Some(healed_val);
        }
    }
    Some(st)
}

pub fn list_live_turn_states(base_home: &Path, include_recent_done_ms: i64) -> Vec<JsonValue> {
    let dir = resolve_live_turns_dir(base_home);
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let now = now_unix_ms();
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let fname = ent.file_name().to_string_lossy().into_owned();
        if !fname.ends_with(".state.json") {
            continue;
        }
        let req_id = &fname[..fname.len() - ".state.json".len()];
        let Some(st) = read_live_turn_state(req_id, base_home) else {
            continue;
        };
        let running = st
            .get("running")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !running {
            let finished = st
                .get("finishedAtMs")
                .and_then(|v| v.as_i64())
                .or_else(|| st.get("updatedAtMs").and_then(|v| v.as_i64()))
                .unwrap_or(0);
            let done_age = now - finished;
            if done_age > include_recent_done_ms.max(RECENT_DONE_RETENTION_MS) {
                unlink_quiet(&dir.join(&fname));
                if let Some(real_req) = st.get("requestId").and_then(|v| v.as_str()) {
                    unlink_quiet(&resolve_live_turn_job_path(real_req, base_home));
                    unlink_quiet(&resolve_live_turn_abort_path(real_req, base_home));
                }
                continue;
            }
            if done_age > include_recent_done_ms {
                continue;
            }
        }
        out.push(st);
    }
    out.sort_by_key(|v| v.get("startedAtMs").and_then(|x| x.as_i64()).unwrap_or(0));
    out
}

pub fn find_live_turn_state(
    request_id: &str,
    session_key: &str,
    base_home: &Path,
) -> Option<JsonValue> {
    if !request_id.is_empty() {
        if let Some(direct) = read_live_turn_state(request_id, base_home) {
            return Some(direct);
        }
    }
    if session_key.is_empty() {
        return None;
    }
    let states = list_live_turn_states(base_home, 18_000);
    if let Some(running) = states
        .iter()
        .rev()
        .find(|s| {
            s.get("running").and_then(|v| v.as_bool()).unwrap_or(false)
                && s.get("sessionKey").and_then(|v| v.as_str()) == Some(session_key)
        })
    {
        return Some(running.clone());
    }
    states
        .into_iter()
        .rev()
        .find(|s| {
            !s.get("running").and_then(|v| v.as_bool()).unwrap_or(false)
                && s.get("sessionKey").and_then(|v| v.as_str()) == Some(session_key)
        })
}

// ============================================================================
// ISO-8601 解析与实时 Antigravity `.db` / `transcript.jsonl` 思维链采集
// ============================================================================

fn parse_iso8601_to_ms(s: &str) -> Option<i64> {
    let t = s.trim();
    if t.len() < 19 {
        return None;
    }
    let b = t.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = t[0..4].parse().ok()?;
    let month: i64 = t[5..7].parse().ok()?;
    let day: i64 = t[8..10].parse().ok()?;
    let hour: i64 = t[11..13].parse().ok()?;
    let min: i64 = t[14..16].parse().ok()?;
    let sec: i64 = t[17..19].parse().ok()?;

    let mut rest = &t[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits: String = after_dot.chars().take_while(|c| c.is_ascii_digit()).collect();
        rest = &after_dot[digits.len()..];
        if !digits.is_empty() {
            let mut padded = digits;
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded[..3].parse().unwrap_or(0);
        }
    }

    let mut tz_offset_sec: i64 = 0;
    let rest_trim = rest.trim();
    if !rest_trim.is_empty() && rest_trim != "Z" && rest_trim != "z" {
        let sign = if rest_trim.starts_with('+') {
            1i64
        } else if rest_trim.starts_with('-') {
            -1i64
        } else {
            0i64
        };
        if sign != 0 && rest_trim.len() >= 6 {
            let tzh: i64 = rest_trim[1..3].parse().unwrap_or(0);
            let tzm: i64 = if rest_trim.as_bytes()[3] == b':' {
                rest_trim[4..6].parse().unwrap_or(0)
            } else {
                rest_trim[3..5].parse().unwrap_or(0)
            };
            tz_offset_sec = sign * (tzh * 3600 + tzm * 60);
        }
    }

    // Howard Hinnant civil-to-days
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = (if month > 2 { month - 3 } else { month + 9 }) as u64;
    let doy = (153 * m_adj + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    let utc_sec = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_sec;
    Some(utc_sec * 1000 + millis)
}

fn is_uuid_v4_like(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    for (idx, b) in s.bytes().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn file_mtime_and_size(p: &Path) -> Option<(i64, u64)> {
    let meta = fs::metadata(p).ok()?;
    let ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((ms, meta.len()))
}

fn merge_harvested_thought(thoughts: &mut Vec<String>, raw: &str) -> bool {
    let clean = clip_prefix_chars(raw.trim(), 4200);
    if clean.is_empty() {
        return false;
    }
    let existing_idx = thoughts.iter().position(|x| {
        if x == &clean {
            return true;
        }
        let pref = clip_prefix_chars(x, 48);
        !pref.is_empty() && clean.starts_with(&pref)
    });
    if let Some(idx) = existing_idx {
        if clean.len() > thoughts[idx].len() {
            thoughts[idx] = clean;
            return true;
        }
        return false;
    }
    thoughts.push(clean);
    if thoughts.len() > 24 {
        let drop_n = thoughts.len() - 24;
        thoughts.drain(0..drop_n);
    }
    true
}

fn harvest_tool_from_json_call(
    acc: &mut StreamAccumulator,
    raw_name: &str,
    args_val: Option<&JsonValue>,
    project_path: &str,
) -> bool {
    let nm = raw_name.trim();
    if nm.is_empty() {
        return false;
    }
    let parsed_args: Option<JsonValue> = match args_val {
        Some(JsonValue::Str(s)) => {
            let t = s.trim();
            if t.starts_with('{') {
                parse_json(t).ok()
            } else {
                None
            }
        }
        Some(other) if other.as_object().is_some() => Some(other.clone()),
        _ => None,
    };
    let obj_ref = parsed_args.as_ref();
    let prev_tools_len = acc.tools.len();
    let prev_checklist_len = acc.checklist.len();
    let prev_focus = acc.focus.clone();

    let cand_fp = obj_ref
        .map(|o| {
            first_non_empty_str(
                o,
                &["Path", "file_path", "filePath", "path", "TargetFile"],
            )
        })
        .unwrap_or("")
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '`'));

    let mut abs_fp = String::new();
    if !cand_fp.is_empty() {
        if cand_fp.starts_with('/') {
            abs_fp = cand_fp.to_string();
        } else if project_path.starts_with('/') {
            let joined = Path::new(project_path).join(cand_fp);
            if joined.is_file() {
                abs_fp = joined.to_string_lossy().into_owned();
            }
        }
    }

    let detail = if !cand_fp.is_empty() {
        basename_str(cand_fp).to_string()
    } else if let Some(o) = obj_ref {
        let s = first_non_empty_str(
            o,
            &[
                "toolSummary",
                "description",
                "CommandLine",
                "command",
                "cmd",
                "query",
                "pattern",
            ],
        );
        s.lines().next().unwrap_or("").trim().to_string()
    } else {
        String::new()
    };

    acc.add_tool(nm, &detail, &abs_fp, obj_ref);
    acc.tools.len() != prev_tools_len
        || acc.checklist.len() != prev_checklist_len
        || acc.focus != prev_focus
}

fn sync_live_antigravity_trajectory_cot(
    base_home: &Path,
    target_id: &str,
    allow_direct_resume: bool,
    baseline_native_turns: usize,
    turn_started_at_ms: i64,
    project_path: &str,
    is_final_harvest: bool,
    last_sig: &mut String,
    acc: &mut StreamAccumulator,
) -> bool {
    if !is_uuid_v4_like(target_id) {
        return false;
    }
    let mut chosen_kind = "";
    let mut chosen_path = PathBuf::new();
    let mut tlog_candidate = PathBuf::new();
    let mut best_mtime: i64 = 0;
    let mut sig_parts = Vec::new();

    for sub in ["antigravity", "antigravity-cli"] {
        let tlog = base_home
            .join(".gemini")
            .join(sub)
            .join("brain")
            .join(target_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let db_log = base_home
            .join(".gemini")
            .join(sub)
            .join("conversations")
            .join(format!("{}.db", target_id));
        let db_wal = PathBuf::from(format!("{}-wal", db_log.display()));

        if let Some((tms, tsz)) = file_mtime_and_size(&tlog) {
            sig_parts.push(format!("t:{}:{}", tms, tsz));
            tlog_candidate = tlog.clone();
            if tms >= best_mtime {
                best_mtime = tms;
                chosen_kind = "tlog";
                chosen_path = tlog;
            }
        }
        if let Some((dms, dsz)) = file_mtime_and_size(&db_log) {
            let (wms, wsz) = file_mtime_and_size(&db_wal).unwrap_or((0, 0));
            let eff_ms = dms.max(wms);
            sig_parts.push(format!("d:{}:{}:{}", eff_ms, dsz, wsz));
            if eff_ms > best_mtime + 25 || chosen_path.as_os_str().is_empty() {
                best_mtime = eff_ms;
                chosen_kind = "db";
                chosen_path = db_log;
            }
        }
    }

    if chosen_path.as_os_str().is_empty() || best_mtime < turn_started_at_ms - 3000 {
        return false;
    }
    let sig = sig_parts.join("|");
    if !is_final_harvest && sig == *last_sig {
        return false;
    }
    *last_sig = sig;

    let mut changed = false;

    if chosen_kind == "db" {
        if let Some(steps) = decode_antigravity_sqlite_steps(&chosen_path) {
            // 聚合最近一组用户帧之后的全部助手步骤（stepType == 15），并计算总轮次数对齐 baseline_native_turns
            let mut turn_count = 0usize;
            let mut tail_thoughts: Vec<String> = Vec::new();
            let mut tail_tools: Vec<(String, Option<JsonValue>)> = Vec::new();
            let mut tail_has_reply = false;
            let mut tail_ts_ms: i64 = 0;
            let mut last_was_user = false;

            for st in &steps {
                let st_type = st.get("stepType").and_then(|v| v.as_i64()).unwrap_or(0);
                let ts_str = st.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
                if st_type == 14 {
                    if !tail_thoughts.is_empty() || !tail_tools.is_empty() {
                        if !tail_has_reply {
                            turn_count += 1;
                        }
                        tail_thoughts.clear();
                        tail_tools.clear();
                        tail_has_reply = false;
                    }
                    let raw_u = st.get("rawUser").and_then(|v| v.as_str()).unwrap_or("");
                    if !raw_u.trim().is_empty() && !last_was_user {
                        turn_count += 1;
                        last_was_user = true;
                    }
                } else if st_type == 15 {
                    last_was_user = false;
                    if let Some(ms) = parse_iso8601_to_ms(ts_str) {
                        tail_ts_ms = tail_ts_ms.max(ms);
                    }
                    if let Some(ths) = st.get("thoughts").and_then(|v| v.as_array()) {
                        for th in ths {
                            if let Some(s) = th.as_str() {
                                tail_thoughts.push(s.to_string());
                            }
                        }
                    }
                    if let Some(tls) = st.get("tools").and_then(|v| v.as_array()) {
                        for tl in tls {
                            let nm = tl
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let args = tl.get("arguments").cloned();
                            if !nm.is_empty() {
                                tail_tools.push((nm, args));
                            }
                        }
                    }
                    let rep = st.get("rawReply").and_then(|v| v.as_str()).unwrap_or("");
                    if !rep.trim().is_empty() {
                        turn_count += 1;
                        tail_has_reply = true;
                    }
                }
            }
            if (!tail_thoughts.is_empty() || !tail_tools.is_empty()) && !tail_has_reply {
                turn_count += 1;
            }

            let is_thinking_only = !tail_has_reply && (!tail_thoughts.is_empty() || !tail_tools.is_empty());
            let belongs = !allow_direct_resume
                || turn_count > baseline_native_turns
                || is_thinking_only
                || (tail_ts_ms > 0 && tail_ts_ms >= turn_started_at_ms - 2500);

            if belongs {
                for th in &tail_thoughts {
                    if merge_harvested_thought(&mut acc.thoughts, th) {
                        changed = true;
                    }
                }
                for (nm, args) in &tail_tools {
                    if harvest_tool_from_json_call(acc, nm, args.as_ref(), project_path) {
                        changed = true;
                    }
                }
            }
        }
    }

    if !tlog_candidate.as_os_str().is_empty() {
        if let Some((tms, _)) = file_mtime_and_size(&tlog_candidate) {
            if tms >= turn_started_at_ms - 2500 {
                let slice = mmap_read_tail_utf8(&tlog_candidate, 65536);
                for ln in slice.lines() {
                    let trimmed = ln.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let has_cot_keys = trimmed.contains("update_steps")
                        || trimmed.contains("update_focus")
                        || (chosen_kind == "tlog"
                            && (trimmed.contains("\"thinking\"")
                                || trimmed.contains("\"thought\"")
                                || trimmed.contains("\"tool_calls\"")));
                    if !has_cot_keys {
                        continue;
                    }
                    let Ok(rec) = parse_json(trimmed) else {
                        continue;
                    };
                    if let Some(ca) = rec.get("created_at").and_then(|v| v.as_str()) {
                        if let Some(cms) = parse_iso8601_to_ms(ca) {
                            if cms < turn_started_at_ms - 2500 {
                                continue;
                            }
                        }
                    }
                    if chosen_kind == "tlog" {
                        if let Some(th) = rec
                            .get("thinking")
                            .and_then(|v| v.as_str())
                            .or_else(|| rec.get("thought").and_then(|v| v.as_str()))
                        {
                            if merge_harvested_thought(&mut acc.thoughts, th) {
                                changed = true;
                            }
                        }
                    }
                    if let Some(tcs) = rec.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tcs {
                            let nm = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            if harvest_tool_from_json_call(acc, nm, tc.get("args"), project_path) {
                                changed = true;
                            }
                        }
                    }
                }
            }
        }
    }

    changed
}

// ============================================================================
// 活跃轮次内存控制表（供 `mhh-core` 常驻守护进程零进程膨胀并发督导多会话）
// ============================================================================

pub struct ActiveTurnControl {
    pub request_id: String,
    pub session_key: String,
    pub base_home: PathBuf,
    pub aborted: AtomicBool,
    pub child_pid: AtomicI32,
}

pub struct TurnRegistry {
    turns: Mutex<BTreeMap<String, Arc<ActiveTurnControl>>>,
}

impl Default for TurnRegistry {
    fn default() -> Self {
        Self::new()
    }
}

pub type TurnSupervisorRegistry = TurnRegistry;

impl TurnRegistry {
    pub fn new() -> Self {
        Self {
            turns: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn active_count(&self) -> usize {
        self.turns.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn active_turns(&self) -> usize {
        self.active_count()
    }

    pub fn abort_turns(&self, request_id: &str, session_key: &str, base_home: &Path) -> JsonValue {
        abort_live_turns(base_home, request_id, session_key, Some(self))
    }

    pub fn start_turn(
        self: &Arc<Self>,
        job_or_params: JsonValue,
        default_home: &Path,
    ) -> Result<JsonValue, String> {
        if let Some(jp) = job_or_params.get("jobPath").and_then(|v| v.as_str()) {
            if !jp.trim().is_empty() {
                return start_turn_in_daemon(self, Path::new(jp), default_home);
            }
        }
        let job_val = job_or_params
            .get("job")
            .cloned()
            .unwrap_or(job_or_params);
        let req_id = job_val
            .get("requestId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "Missing requestId for detached turn".to_string())?;
        let base_home = job_val
            .get("baseHome")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| default_home.to_path_buf());
        let job_path = resolve_live_turn_job_path(req_id, &base_home);
        write_json_file_atomic(&job_path, &job_val, 0o600)?;
        start_turn_in_daemon(self, &job_path, &base_home)
    }

    fn register(&self, ctrl: Arc<ActiveTurnControl>) {
        if let Ok(mut m) = self.turns.lock() {
            m.insert(ctrl.request_id.clone(), ctrl);
        }
    }

    fn unregister(&self, request_id: &str) {
        if let Ok(mut m) = self.turns.lock() {
            m.remove(request_id);
        }
    }

    pub fn abort_matching(&self, request_id: &str, session_key: &str) -> usize {
        let mut matched = Vec::new();
        if let Ok(m) = self.turns.lock() {
            for ctrl in m.values() {
                let hit = (!request_id.is_empty() && ctrl.request_id == request_id)
                    || (!session_key.is_empty() && ctrl.session_key == session_key);
                if hit {
                    matched.push(Arc::clone(ctrl));
                }
            }
        }
        for ctrl in &matched {
            ctrl.aborted.store(true, Ordering::SeqCst);
            let cpid = ctrl.child_pid.load(Ordering::SeqCst);
            if cpid > 1 {
                send_signal_to_process_tree(cpid, SIGTERM_NUM);
            }
        }
        matched.len()
    }
}

/// [ZH] 仅在用户显式点击「停止（■）」时中止匹配轮次（严禁向共享 `mhh-core` 守护进程发送 `SIGTERM`！）
/// [EN] Abort matching live turns without ever signaling the shared `mhh-core` daemon PID
pub fn abort_live_turns(
    base_home: &Path,
    request_id: &str,
    session_key: &str,
    registry: Option<&TurnRegistry>,
) -> JsonValue {
    let mut aborted_count = 0usize;
    if let Some(reg) = registry {
        aborted_count += reg.abort_matching(request_id, session_key);
    }
    let all = list_live_turn_states(base_home, 5000);
    let my_pid = std::process::id() as i32;
    for st in &all {
        let running = st.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
        if !running {
            continue;
        }
        let st_req = st.get("requestId").and_then(|v| v.as_str()).unwrap_or("");
        let st_sess = st.get("sessionKey").and_then(|v| v.as_str()).unwrap_or("");
        let hit = (!request_id.is_empty() && st_req == request_id)
            || (!session_key.is_empty() && st_sess == session_key);
        if !hit {
            continue;
        }
        aborted_count = aborted_count.max(1);
        let mut abort_marker = BTreeMap::new();
        abort_marker.insert(
            "abortedAt".to_string(),
            JsonValue::Number(now_unix_ms() as f64),
        );
        let _ = write_json_file_atomic(
            &resolve_live_turn_abort_path(st_req, base_home),
            &JsonValue::Object(abort_marker),
            0o600,
        );
        let is_rust_supervisor = st
            .get("supervisorSharedDaemon")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || st
                .get("supervisorEngine")
                .and_then(|v| v.as_str())
                .map(|s| s.starts_with("rust-"))
                .unwrap_or(false);
        let sup_pid = st
            .get("supervisorPid")
            .and_then(|v| v.as_i64())
            .unwrap_or(0) as i32;
        let child_pid = st
            .get("childPid")
            .and_then(|v| v.as_i64())
            .unwrap_or(0) as i32;

        // Rust 督导引擎（`rust-daemon` 与 `rust-standalone`）通过 `.abort` 标记与子进程组信号在 <40ms 内自清理并落盘 `aborted` 状态；仅对旧版 Node worker 发送 SIGTERM
        if !is_rust_supervisor && sup_pid > 1 && sup_pid != my_pid && is_pid_alive(sup_pid) {
            unsafe {
                let _ = kill(sup_pid, SIGTERM_NUM);
            }
        }
        if child_pid > 1 && is_pid_alive(child_pid) {
            send_signal_to_process_tree(child_pid, SIGTERM_NUM);
        }
        let sh = st
            .get("sourceHarness")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let sid = st.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
        if !sh.is_empty() && !sid.is_empty() {
            set_inspector_live_run_state(base_home, sh, sid, None);
        }
    }
    let mut res = BTreeMap::new();
    res.insert("ok".to_string(), JsonValue::Bool(true));
    res.insert(
        "abortedCount".to_string(),
        JsonValue::Number(aborted_count as f64),
    );
    JsonValue::Object(res)
}

// ============================================================================
// 原生回合督导执行内核（支持 `mhh-core` 守护内线程模式与独立 CLI 模式）
// ============================================================================

enum PipeEvent {
    StdoutLine(String),
    StdoutEof,
    StderrChunk(String),
}

#[derive(Clone)]
struct AttemptPlan {
    allow_direct_resume: bool,
    baseline_native_turns: usize,
    is_fallback_attempt: bool,
    omit_model_flag: bool,
    cli_args: Vec<String>,
}

fn parse_attempt_plan(val: &JsonValue) -> Option<AttemptPlan> {
    let args_arr = val.get("cliArgs")?.as_array()?;
    let cli_args: Vec<String> = args_arr
        .iter()
        .map(|x| x.as_str().unwrap_or("").to_string())
        .collect();
    Some(AttemptPlan {
        allow_direct_resume: val
            .get("allowDirectResume")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        baseline_native_turns: val
            .get("baselineNativeTurns")
            .and_then(|v| v.as_usize())
            .unwrap_or(0),
        is_fallback_attempt: val
            .get("isFallbackAttempt")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        omit_model_flag: val
            .get("omitModelFlag")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        cli_args,
    })
}

fn extract_spawn_env(job: &JsonValue) -> Vec<(String, String)> {
    let mut env_map = BTreeMap::new();
    for (k, v) in std::env::vars() {
        if k != "ELECTRON_RUN_AS_NODE" {
            env_map.insert(k, v);
        }
    }
    if let Some(obj) = job.get("env").and_then(|v| v.as_object()) {
        env_map.clear();
        for (k, v) in obj {
            if k == "ELECTRON_RUN_AS_NODE" {
                continue;
            }
            if let Some(s) = v.as_str() {
                env_map.insert(k.clone(), s.to_string());
            } else if let Some(n) = v.as_f64() {
                env_map.insert(k.clone(), (n as i64).to_string());
            } else if let Some(b) = v.as_bool() {
                env_map.insert(k.clone(), if b { "1" } else { "0" }.to_string());
            }
        }
    }
    env_map.into_iter().collect()
}

fn is_model_or_tier_error(combined: &str) -> bool {
    let low = combined.to_ascii_lowercase();
    if low.contains("model is not supported")
        || low.contains("model_not_found")
        || low.contains("unknown model")
    {
        return true;
    }
    if low.contains("service tier ") && low.contains(" is unavailable") {
        return true;
    }
    if let Some(idx) = low.find("model") {
        let window = &low[idx..low.len().min(idx + 64)];
        if window.contains("does not exist") {
            return true;
        }
    }
    false
}

fn is_hard_auth_or_quota_error(combined: &str) -> bool {
    let low = combined.to_ascii_lowercase();
    low.contains("not logged in")
        || low.contains("authentication_failed")
        || low.contains("no_credential")
        || low.contains("quota")
        || low.contains("rate limit")
}

fn cleanup_ephemeral_agy_conversation(
    base_home: &Path,
    cli_bin: &str,
    env_pairs: &[(String, String)],
    allow_direct_resume: bool,
    target_harness: &str,
    session_id: &str,
    spawned_id: &str,
) {
    let cid = spawned_id.trim();
    if allow_direct_resume
        || target_harness != "antigravity"
        || cid.is_empty()
        || cid == session_id
        || !is_uuid_v4_like(cid)
    {
        return;
    }
    if !cli_bin.is_empty() {
        if let Ok(mut child) = Command::new(cli_bin)
            .args(["--app_data_dir=antigravity", "conversations", "clean", "--yes", cid])
            .env_clear()
            .envs(env_pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    }
    for sub in ["antigravity", "antigravity-cli"] {
        let root = base_home.join(".gemini").join(sub);
        let _ = fs::remove_dir_all(root.join("brain").join(cid));
        for rel in [
            root.join("conversations").join(format!("{}.pb", cid)),
            root.join("conversations").join(format!("{}.db", cid)),
            root.join("conversations").join(format!("{}.db-wal", cid)),
            root.join("conversations").join(format!("{}.db-shm", cid)),
            root.join("annotations").join(format!("{}.pbtxt", cid)),
            root.join("implicit").join(format!("{}.pb", cid)),
        ] {
            let _ = fs::remove_file(rel);
        }
    }
}

fn build_initial_turn_state(job: &JsonValue, supervisor_pid: i32, shared_daemon: bool) -> JsonValue {
    let now = now_unix_ms();
    let request_id = job
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mode = job
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("inspectorTurn")
        .to_string();
    let session_key = job
        .get("sessionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let source_harness = job
        .get("sourceHarness")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let session_id = job
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let target_harness = job
        .get("targetHarness")
        .and_then(|v| v.as_str())
        .unwrap_or("antigravity")
        .to_string();
    let started_at_ms = job
        .get("turnStartedAtMs")
        .and_then(|v| v.as_i64())
        .filter(|t| *t > 0)
        .unwrap_or(now);
    let spec = job.get("spec");
    let model_label = spec
        .and_then(|s| s.get("modelLabel"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cli_model_id = spec
        .and_then(|s| s.get("cliModelId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let thinking_effort = spec
        .and_then(|s| s.get("thinkingEffort"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let fast_mode = spec
        .and_then(|s| s.get("fastMode"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let user_body = job
        .get("userBody")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user_iso = job
        .get("userSubmittedIso")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format_unix_ms_iso8601(now));

    let mut snap = BTreeMap::new();
    snap.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
    snap.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
    snap.insert("phase".to_string(), JsonValue::Str("started".to_string()));
    snap.insert(
        "targetHarness".to_string(),
        JsonValue::Str(target_harness.clone()),
    );
    if mode == "parallelFork" {
        snap.insert(
            "spawnedConversationId".to_string(),
            JsonValue::Str(String::new()),
        );
    } else {
        snap.insert("modelLabel".to_string(), JsonValue::Str(model_label));
        snap.insert("cliModelId".to_string(), JsonValue::Str(cli_model_id));
        snap.insert(
            "thinkingEffort".to_string(),
            JsonValue::Str(thinking_effort),
        );
        snap.insert("fastMode".to_string(), JsonValue::Bool(fast_mode));
        snap.insert("userBody".to_string(), JsonValue::Str(user_body));
        snap.insert("userTimestamp".to_string(), JsonValue::Str(user_iso));
        snap.insert("thoughts".to_string(), JsonValue::Array(Vec::new()));
        snap.insert("tools".to_string(), JsonValue::Array(Vec::new()));
        snap.insert("checklist".to_string(), JsonValue::Array(Vec::new()));
        snap.insert("focus".to_string(), JsonValue::Str(String::new()));
        snap.insert("body".to_string(), JsonValue::Str(String::new()));
    }

    let mut st = BTreeMap::new();
    st.insert("version".to_string(), JsonValue::Number(1.0));
    st.insert("mode".to_string(), JsonValue::Str(mode));
    st.insert(
        "supervisorEngine".to_string(),
        JsonValue::Str(
            if shared_daemon {
                "rust-daemon"
            } else {
                "rust-standalone"
            }
            .to_string(),
        ),
    );
    st.insert(
        "supervisorSharedDaemon".to_string(),
        JsonValue::Bool(shared_daemon),
    );
    st.insert("requestId".to_string(), JsonValue::Str(request_id));
    st.insert("sessionKey".to_string(), JsonValue::Str(session_key));
    st.insert("sourceHarness".to_string(), JsonValue::Str(source_harness));
    st.insert("sessionId".to_string(), JsonValue::Str(session_id));
    st.insert("targetHarness".to_string(), JsonValue::Str(target_harness));
    st.insert(
        "supervisorPid".to_string(),
        JsonValue::Number(supervisor_pid as f64),
    );
    st.insert("childPid".to_string(), JsonValue::Number(0.0));
    st.insert("phase".to_string(), JsonValue::Str("started".to_string()));
    st.insert("running".to_string(), JsonValue::Bool(true));
    st.insert("seq".to_string(), JsonValue::Number(1.0));
    st.insert(
        "startedAtMs".to_string(),
        JsonValue::Number(started_at_ms as f64),
    );
    st.insert("updatedAtMs".to_string(), JsonValue::Number(now as f64));
    st.insert("snapshot".to_string(), JsonValue::Object(snap));
    JsonValue::Object(st)
}

/// [ZH] 在常驻 `mhh-core` 守护进程内以 256KiB 轻量线程启动一轮后台对话（0 额外进程，延迟 <0.25ms）
/// [EN] Start a supervised turn on a 256KiB OS thread inside the resident `mhh-core` daemon
pub fn start_turn_in_daemon(
    registry: &Arc<TurnRegistry>,
    job_path: &Path,
    default_home: &Path,
) -> Result<JsonValue, String> {
    let raw = fs::read_to_string(job_path)
        .map_err(|e| format!("Failed reading turn job {}: {}", job_path.display(), e))?;
    let job = parse_json(raw.trim()).map_err(|e| format!("Invalid turn job JSON: {}", e))?;
    let request_id = job
        .get("requestId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Missing job.requestId".to_string())?
        .to_string();
    let session_key = job
        .get("sessionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let base_home = job
        .get("baseHome")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_home.to_path_buf());

    let state_path = resolve_live_turn_state_path(&request_id, &base_home);
    let abort_path = resolve_live_turn_abort_path(&request_id, &base_home);
    unlink_quiet(&abort_path);

    let sup_pid = std::process::id() as i32;
    let initial_state = build_initial_turn_state(&job, sup_pid, true);
    write_json_file_atomic(&state_path, &initial_state, 0o600)?;

    let mode = job
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("inspectorTurn");
    let source_harness = job
        .get("sourceHarness")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let session_id = job.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    if mode != "parallelFork" && !source_harness.is_empty() && !session_id.is_empty() {
        let mut live_entry = BTreeMap::new();
        live_entry.insert(
            "requestId".to_string(),
            JsonValue::Str(request_id.clone()),
        );
        live_entry.insert("ownerPid".to_string(), JsonValue::Number(sup_pid as f64));
        live_entry.insert(
            "targetHarness".to_string(),
            JsonValue::Str(
                job.get("targetHarness")
                    .and_then(|v| v.as_str())
                    .unwrap_or("antigravity")
                    .to_string(),
            ),
        );
        live_entry.insert(
            "modelLabel".to_string(),
            JsonValue::Str(
                job.get("spec")
                    .and_then(|s| s.get("modelLabel"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            ),
        );
        let ub = job.get("userBody").and_then(|v| v.as_str()).unwrap_or("");
        live_entry.insert(
            "userBody".to_string(),
            JsonValue::Str(clip_prefix_chars(ub, 360)),
        );
        let started_ms = initial_state
            .get("startedAtMs")
            .and_then(|v| v.as_i64())
            .unwrap_or_else(now_unix_ms);
        live_entry.insert(
            "startedAtMs".to_string(),
            JsonValue::Number(started_ms as f64),
        );
        set_inspector_live_run_state(&base_home, source_harness, session_id, Some(live_entry));
    }

    let ctrl = Arc::new(ActiveTurnControl {
        request_id: request_id.clone(),
        session_key,
        base_home: base_home.clone(),
        aborted: AtomicBool::new(false),
        child_pid: AtomicI32::new(0),
    });
    registry.register(Arc::clone(&ctrl));

    let reg_clone = Arc::clone(registry);
    let job_path_buf = job_path.to_path_buf();
    let spawn_res = std::thread::Builder::new()
        .name(format!("mhh-turn-{}", clip_prefix_chars(&request_id, 18)))
        .stack_size(256 * 1024)
        .spawn(move || {
            let _ = execute_turn_job(&job, &job_path_buf, &base_home, &ctrl, true);
            reg_clone.unregister(&ctrl.request_id);
        });

    if let Err(err) = spawn_res {
        registry.unregister(&request_id);
        let err_msg = format!("Failed spawning Rust turn thread: {}", err);
        unlink_quiet(job_path);
        return Err(err_msg);
    }

    let mut out = BTreeMap::new();
    out.insert("ok".to_string(), JsonValue::Bool(true));
    out.insert(
        "backend".to_string(),
        JsonValue::Str("rust-daemon".to_string()),
    );
    out.insert(
        "supervisorEngine".to_string(),
        JsonValue::Str("rust-daemon".to_string()),
    );
    out.insert(
        "supervisorPid".to_string(),
        JsonValue::Number(sup_pid as f64),
    );
    out.insert("state".to_string(), initial_state);
    Ok(JsonValue::Object(out))
}

/// [ZH] 独立进程阻塞执行单轮对话任务文件（供 `mhh-core run-turn <jobPath>` 兜底调用）
/// [EN] Standalone blocking turn runner (`mhh-core run-turn <jobPath>`)
pub fn run_turn_job_file_blocking(job_path: &Path, default_home: &Path) -> i32 {
    let Ok(raw) = fs::read_to_string(job_path) else {
        return 1;
    };
    let Ok(job) = parse_json(raw.trim()) else {
        return 1;
    };
    let request_id = job
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if request_id.is_empty() {
        return 1;
    }
    let base_home = job
        .get("baseHome")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_home.to_path_buf());
    let ctrl = Arc::new(ActiveTurnControl {
        request_id,
        session_key: job
            .get("sessionKey")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        base_home: base_home.clone(),
        aborted: AtomicBool::new(false),
        child_pid: AtomicI32::new(0),
    });
    if execute_turn_job(&job, job_path, &base_home, &ctrl, false) {
        0
    } else {
        1
    }
}

fn spawn_piped_cli_and_pump(
    cli_bin: &str,
    cli_args: &[String],
    cwd: &Path,
    env_pairs: &[(String, String)],
    ctrl: &Arc<ActiveTurnControl>,
) -> Result<(std::process::Child, mpsc::Receiver<PipeEvent>), String> {
    let mut cmd = Command::new(cli_bin);
    cmd.args(cli_args)
        .current_dir(cwd)
        .env_clear()
        .envs(env_pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed launching {}: {}", cli_bin, e))?;
    let cpid = child.id() as i32;
    ctrl.child_pid.store(cpid, Ordering::SeqCst);

    let (tx, rx) = mpsc::channel::<PipeEvent>();

    if let Some(stdout) = child.stdout.take() {
        let tx_out = tx.clone();
        let _ = std::thread::Builder::new()
            .name("mhh-turn-out".to_string())
            .stack_size(64 * 1024)
            .spawn(move || {
                let mut reader = BufReader::with_capacity(16 * 1024, stdout);
                let mut raw_line = Vec::with_capacity(2048);
                loop {
                    raw_line.clear();
                    match reader.read_until(b'\n', &mut raw_line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let s = String::from_utf8_lossy(&raw_line).into_owned();
                            if tx_out.send(PipeEvent::StdoutLine(s)).is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = tx_out.send(PipeEvent::StdoutEof);
            });
    } else {
        let _ = tx.send(PipeEvent::StdoutEof);
    }

    if let Some(mut stderr) = child.stderr.take() {
        let tx_err = tx;
        let _ = std::thread::Builder::new()
            .name("mhh-turn-err".to_string())
            .stack_size(64 * 1024)
            .spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    match stderr.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let s = String::from_utf8_lossy(&buf[..n]).into_owned();
                            if tx_err.send(PipeEvent::StderrChunk(s)).is_err() {
                                break;
                            }
                        }
                    }
                }
            });
    }

    Ok((child, rx))
}

fn execute_turn_job(
    job: &JsonValue,
    job_path: &Path,
    base_home: &Path,
    ctrl: &Arc<ActiveTurnControl>,
    shared_daemon: bool,
) -> bool {
    let request_id = job
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mode = job
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("inspectorTurn");
    let session_key = job
        .get("sessionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let source_harness = job
        .get("sourceHarness")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let session_id = job
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let target_harness = job
        .get("targetHarness")
        .and_then(|v| v.as_str())
        .unwrap_or("antigravity")
        .to_string();
    let harness_display_name = job
        .get("harnessDisplayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&target_harness)
        .to_string();
    let project_path = job
        .get("projectPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_cwd = job.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let cwd = if !raw_cwd.is_empty() && Path::new(raw_cwd).is_dir() {
        PathBuf::from(raw_cwd)
    } else {
        std::env::current_dir().unwrap_or_else(|_| base_home.to_path_buf())
    };
    let env_pairs = extract_spawn_env(job);
    let cli_bin = job
        .get("cliBin")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let spec = job.get("spec");
    let model_label = spec
        .and_then(|s| s.get("modelLabel"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cli_model_id = spec
        .and_then(|s| s.get("cliModelId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let thinking_effort = spec
        .and_then(|s| s.get("thinkingEffort"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let fast_mode = spec
        .and_then(|s| s.get("fastMode"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let user_body = job
        .get("userBody")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user_submitted_iso = job
        .get("userSubmittedIso")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format_unix_ms_iso8601(now_unix_ms()));
    let turn_started_at_ms = job
        .get("turnStartedAtMs")
        .and_then(|v| v.as_i64())
        .filter(|t| *t > 0)
        .unwrap_or_else(now_unix_ms);
    let bound_queue_item_id = job
        .get("boundQueueItemId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let max_wall_ms = job
        .get("maxWallMs")
        .and_then(|v| v.as_usize())
        .map(|v| v as u64)
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MAX_TURN_WALL_MS);

    let state_path = resolve_live_turn_state_path(&request_id, base_home);
    let abort_path = resolve_live_turn_abort_path(&request_id, base_home);
    let sup_pid = std::process::id() as i32;
    let engine_tag = if shared_daemon {
        "rust-daemon"
    } else {
        "rust-standalone"
    };
    let mut seq: i64 = 2;

    let finalize_files = || {
        ctrl.child_pid.store(0, Ordering::SeqCst);
        unlink_quiet(job_path);
        unlink_quiet(&abort_path);
    };

    // 模式 B：并行分叉新会话（`parallelFork`）
    if mode == "parallelFork" {
        let cli_args: Vec<String> = job
            .get("cliArgs")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|x| x.as_str().unwrap_or("").to_string())
                    .collect()
            })
            .unwrap_or_default();

        let write_fork_state =
            |seq_num: &mut i64, running: bool, phase: &str, cpid: i32, spawned_id: &str, err_opt: Option<&str>| {
                let now = now_unix_ms();
                *seq_num += 1;
                let mut snap = BTreeMap::new();
                snap.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
                snap.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
                snap.insert("phase".to_string(), JsonValue::Str(phase.to_string()));
                snap.insert(
                    "targetHarness".to_string(),
                    JsonValue::Str(target_harness.clone()),
                );
                snap.insert(
                    "spawnedConversationId".to_string(),
                    JsonValue::Str(spawned_id.to_string()),
                );
                if let Some(em) = err_opt {
                    snap.insert("error".to_string(), JsonValue::Str(em.to_string()));
                }
                let mut st = BTreeMap::new();
                st.insert("version".to_string(), JsonValue::Number(1.0));
                st.insert("mode".to_string(), JsonValue::Str("parallelFork".to_string()));
                st.insert(
                    "supervisorEngine".to_string(),
                    JsonValue::Str(engine_tag.to_string()),
                );
                st.insert(
                    "supervisorSharedDaemon".to_string(),
                    JsonValue::Bool(shared_daemon),
                );
                st.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
                st.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
                st.insert(
                    "targetHarness".to_string(),
                    JsonValue::Str(target_harness.clone()),
                );
                st.insert(
                    "spawnedConversationId".to_string(),
                    JsonValue::Str(spawned_id.to_string()),
                );
                st.insert(
                    "supervisorPid".to_string(),
                    JsonValue::Number(sup_pid as f64),
                );
                st.insert(
                    "childPid".to_string(),
                    JsonValue::Number(if running { cpid } else { 0 } as f64),
                );
                st.insert("phase".to_string(), JsonValue::Str(phase.to_string()));
                st.insert("running".to_string(), JsonValue::Bool(running));
                st.insert("seq".to_string(), JsonValue::Number(*seq_num as f64));
                st.insert(
                    "startedAtMs".to_string(),
                    JsonValue::Number(turn_started_at_ms as f64),
                );
                st.insert("updatedAtMs".to_string(), JsonValue::Number(now as f64));
                if !running {
                    st.insert("finishedAtMs".to_string(), JsonValue::Number(now as f64));
                }
                st.insert("snapshot".to_string(), JsonValue::Object(snap));
                let _ = write_json_file_atomic(&state_path, &JsonValue::Object(st), 0o600);
            };

        let (mut child, rx) = match spawn_piped_cli_and_pump(&cli_bin, &cli_args, &cwd, &env_pairs, ctrl) {
            Ok(pair) => pair,
            Err(err) => {
                write_fork_state(&mut seq, false, "error", 0, "", Some(&err));
                finalize_files();
                return false;
            }
        };
        let cpid = child.id() as i32;
        write_fork_state(&mut seq, true, "started", cpid, "", None);

        let mut acc = StreamAccumulator::default();
        let boot_instant = Instant::now();
        let mut kill_sent_at: Option<Instant> = None;
        let mut was_aborted = false;

        loop {
            match rx.recv_timeout(Duration::from_millis(80)) {
                Ok(PipeEvent::StdoutLine(ln)) => {
                    let had_id = !acc.spawned_conversation_id.is_empty();
                    let _ = parse_cli_stream_ndjson_line(&ln, &mut acc);
                    if !had_id && !acc.spawned_conversation_id.is_empty() {
                        write_fork_state(
                            &mut seq,
                            true,
                            "delta",
                            cpid,
                            &acc.spawned_conversation_id,
                            None,
                        );
                    }
                }
                Ok(PipeEvent::StderrChunk(_)) => {}
                Ok(PipeEvent::StdoutEof) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }

            if !was_aborted && (ctrl.aborted.load(Ordering::Relaxed) || abort_path.exists()) {
                was_aborted = true;
                send_signal_to_process_tree(cpid, SIGTERM_NUM);
                kill_sent_at = Some(Instant::now());
            } else if kill_sent_at.is_none()
                && boot_instant.elapsed() >= Duration::from_millis(max_wall_ms)
            {
                send_signal_to_process_tree(cpid, SIGTERM_NUM);
                kill_sent_at = Some(Instant::now());
            } else if let Some(ks) = kill_sent_at {
                if ks.elapsed() >= Duration::from_millis(1800) {
                    send_signal_to_process_tree(cpid, SIGKILL_NUM);
                }
            }
        }

        let wait_deadline = Instant::now() + Duration::from_millis(2000);
        loop {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            if Instant::now() >= wait_deadline {
                send_signal_to_process_tree(cpid, SIGKILL_NUM);
                let _ = child.wait();
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        if was_aborted || abort_path.exists() {
            write_fork_state(
                &mut seq,
                false,
                "aborted",
                0,
                &acc.spawned_conversation_id,
                None,
            );
        } else {
            write_fork_state(
                &mut seq,
                false,
                "done",
                0,
                &acc.spawned_conversation_id,
                None,
            );
        }
        finalize_files();
        return true;
    }

    // 模式 A：标准会话原地轮次（`inspectorTurn`，含模型降级重试与锁冲突上下文回退）
    let mut attempt_plans = BTreeMap::new();
    if let Some(att_obj) = job.get("attempts").and_then(|v| v.as_object()) {
        for (k, v) in att_obj {
            if let Some(plan) = parse_attempt_plan(v) {
                attempt_plans.insert(k.clone(), plan);
            }
        }
    }

    let mut queue_settled = false;
    let mut settle_queue = |ok: bool, err_text: &str| {
        if bound_queue_item_id.is_empty() || queue_settled {
            return;
        }
        queue_settled = true;
        settle_queued_prompt_in_ledger(
            base_home,
            &session_key,
            &bound_queue_item_id,
            &request_id,
            ok,
            err_text,
        );
    };

    let mut current_attempt_key = "primary".to_string();

    loop {
        let Some(plan) = attempt_plans.get(&current_attempt_key).cloned() else {
            if !source_harness.is_empty() && !session_id.is_empty() {
                set_inspector_live_run_state(base_home, &source_harness, &session_id, None);
            }
            settle_queue(false, "Invalid detached turn attempt plan");
            finalize_files();
            return false;
        };

        let mut acc = StreamAccumulator {
            spawned_conversation_id: if plan.allow_direct_resume {
                session_id.clone()
            } else {
                String::new()
            },
            ..StreamAccumulator::default()
        };

        let flush_state = |seq_num: &mut i64,
                           acc_ref: &StreamAccumulator,
                           phase: &str,
                           running: bool,
                           cpid: i32,
                           err_opt: Option<&str>| {
            let now = now_unix_ms();
            *seq_num += 1;
            let body_val = if phase == "error" {
                acc_ref.current_structured_body()
            } else {
                acc_ref.current_body()
            };

            let mut snap = BTreeMap::new();
            snap.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
            snap.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
            snap.insert("phase".to_string(), JsonValue::Str(phase.to_string()));
            snap.insert(
                "targetHarness".to_string(),
                JsonValue::Str(target_harness.clone()),
            );
            snap.insert("modelLabel".to_string(), JsonValue::Str(model_label.clone()));
            snap.insert("cliModelId".to_string(), JsonValue::Str(cli_model_id.clone()));
            snap.insert(
                "thinkingEffort".to_string(),
                JsonValue::Str(thinking_effort.clone()),
            );
            snap.insert("fastMode".to_string(), JsonValue::Bool(fast_mode));
            snap.insert("userBody".to_string(), JsonValue::Str(user_body.clone()));
            snap.insert(
                "userTimestamp".to_string(),
                JsonValue::Str(user_submitted_iso.clone()),
            );
            snap.insert(
                "thoughts".to_string(),
                JsonValue::Array(acc_ref.thoughts.iter().cloned().map(JsonValue::Str).collect()),
            );
            snap.insert(
                "tools".to_string(),
                JsonValue::Array(acc_ref.tools.iter().map(|t| t.to_json()).collect()),
            );
            snap.insert(
                "checklist".to_string(),
                JsonValue::Array(acc_ref.checklist.iter().map(|c| c.to_json()).collect()),
            );
            snap.insert("focus".to_string(), JsonValue::Str(acc_ref.focus.clone()));
            snap.insert("body".to_string(), JsonValue::Str(body_val));
            if let Some(em) = err_opt {
                snap.insert("error".to_string(), JsonValue::Str(em.to_string()));
            }

            let mut st = BTreeMap::new();
            st.insert("version".to_string(), JsonValue::Number(1.0));
            st.insert(
                "mode".to_string(),
                JsonValue::Str("inspectorTurn".to_string()),
            );
            st.insert(
                "supervisorEngine".to_string(),
                JsonValue::Str(engine_tag.to_string()),
            );
            st.insert(
                "supervisorSharedDaemon".to_string(),
                JsonValue::Bool(shared_daemon),
            );
            st.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
            st.insert("sessionKey".to_string(), JsonValue::Str(session_key.clone()));
            st.insert(
                "sourceHarness".to_string(),
                JsonValue::Str(source_harness.clone()),
            );
            st.insert("sessionId".to_string(), JsonValue::Str(session_id.clone()));
            st.insert(
                "targetHarness".to_string(),
                JsonValue::Str(target_harness.clone()),
            );
            st.insert(
                "supervisorPid".to_string(),
                JsonValue::Number(sup_pid as f64),
            );
            st.insert(
                "childPid".to_string(),
                JsonValue::Number(if running { cpid } else { 0 } as f64),
            );
            st.insert("phase".to_string(), JsonValue::Str(phase.to_string()));
            st.insert("running".to_string(), JsonValue::Bool(running));
            st.insert("seq".to_string(), JsonValue::Number(*seq_num as f64));
            st.insert(
                "startedAtMs".to_string(),
                JsonValue::Number(turn_started_at_ms as f64),
            );
            st.insert("updatedAtMs".to_string(), JsonValue::Number(now as f64));
            if !running {
                st.insert("finishedAtMs".to_string(), JsonValue::Number(now as f64));
            }
            st.insert("snapshot".to_string(), JsonValue::Object(snap));
            let _ = write_json_file_atomic(&state_path, &JsonValue::Object(st), 0o600);

            if !source_harness.is_empty() && !session_id.is_empty() {
                if running {
                    let mut live_entry = BTreeMap::new();
                    live_entry.insert("requestId".to_string(), JsonValue::Str(request_id.clone()));
                    live_entry.insert("ownerPid".to_string(), JsonValue::Number(sup_pid as f64));
                    if cpid > 1 {
                        live_entry.insert("childPid".to_string(), JsonValue::Number(cpid as f64));
                    }
                    live_entry.insert(
                        "targetHarness".to_string(),
                        JsonValue::Str(target_harness.clone()),
                    );
                    live_entry.insert(
                        "modelLabel".to_string(),
                        JsonValue::Str(model_label.clone()),
                    );
                    live_entry.insert(
                        "userBody".to_string(),
                        JsonValue::Str(clip_prefix_chars(&user_body, 360)),
                    );
                    live_entry.insert("focus".to_string(), JsonValue::Str(acc_ref.focus.clone()));
                    live_entry.insert(
                        "checklist".to_string(),
                        JsonValue::Array(acc_ref.checklist.iter().map(|c| c.to_json()).collect()),
                    );
                    live_entry.insert(
                        "thoughtsCount".to_string(),
                        JsonValue::Number(acc_ref.thoughts.len() as f64),
                    );
                    live_entry.insert(
                        "toolsCount".to_string(),
                        JsonValue::Number(acc_ref.tools.len() as f64),
                    );
                    live_entry.insert(
                        "startedAtMs".to_string(),
                        JsonValue::Number(turn_started_at_ms as f64),
                    );
                    set_inspector_live_run_state(
                        base_home,
                        &source_harness,
                        &session_id,
                        Some(live_entry),
                    );
                } else {
                    set_inspector_live_run_state(base_home, &source_harness, &session_id, None);
                }
            }
        };

        let persist_pair = |acc_ref: &StreamAccumulator, reply_body: &str| {
            let mut u_obj = BTreeMap::new();
            u_obj.insert("role".to_string(), JsonValue::Str("user".to_string()));
            u_obj.insert("body".to_string(), JsonValue::Str(user_body.clone()));
            u_obj.insert(
                "directResumed".to_string(),
                JsonValue::Bool(plan.allow_direct_resume),
            );
            u_obj.insert(
                "timestamp".to_string(),
                JsonValue::Str(user_submitted_iso.clone()),
            );
            append_inspector_companion_turn(
                base_home,
                &source_harness,
                &session_id,
                &JsonValue::Object(u_obj),
            );

            if !reply_body.is_empty() || !acc_ref.thoughts.is_empty() || !acc_ref.tools.is_empty() {
                let mut a_obj = BTreeMap::new();
                a_obj.insert("role".to_string(), JsonValue::Str("assistant".to_string()));
                a_obj.insert(
                    "harness".to_string(),
                    JsonValue::Str(target_harness.clone()),
                );
                a_obj.insert(
                    "modelLabel".to_string(),
                    JsonValue::Str(model_label.clone()),
                );
                a_obj.insert(
                    "thoughts".to_string(),
                    JsonValue::Array(acc_ref.thoughts.iter().cloned().map(JsonValue::Str).collect()),
                );
                a_obj.insert(
                    "tools".to_string(),
                    JsonValue::Array(acc_ref.tools.iter().map(|t| t.to_json()).collect()),
                );
                a_obj.insert("body".to_string(), JsonValue::Str(reply_body.to_string()));
                a_obj.insert(
                    "directResumed".to_string(),
                    JsonValue::Bool(plan.allow_direct_resume),
                );
                a_obj.insert(
                    "timestamp".to_string(),
                    JsonValue::Str(format_unix_ms_iso8601(now_unix_ms())),
                );
                append_inspector_companion_turn(
                    base_home,
                    &source_harness,
                    &session_id,
                    &JsonValue::Object(a_obj),
                );
            }
        };

        let (mut child, rx) =
            match spawn_piped_cli_and_pump(&cli_bin, &plan.cli_args, &cwd, &env_pairs, ctrl) {
                Ok(pair) => pair,
                Err(spawn_err) => {
                    settle_queue(false, &spawn_err);
                    flush_state(&mut seq, &acc, "error", false, 0, Some(&spawn_err));
                    finalize_files();
                    return false;
                }
            };

        let cpid = child.id() as i32;
        flush_state(&mut seq, &acc, "started", true, cpid, None);

        let attempt_boot = Instant::now();
        let mut last_flush = Instant::now();
        let mut last_cot_poll = Instant::now();
        let mut last_trajectory_sig = String::new();
        let mut dirty_delta = false;
        let mut was_aborted = false;
        let mut timed_out = false;
        let mut kill_sent_at: Option<Instant> = None;

        loop {
            match rx.recv_timeout(Duration::from_millis(55)) {
                Ok(PipeEvent::StdoutLine(ln)) => {
                    if parse_cli_stream_ndjson_line(&ln, &mut acc) {
                        dirty_delta = true;
                    }
                    // 连续排空当前缓冲区内已就绪的行，合并为单次 55ms 刷盘
                    while let Ok(ev) = rx.try_recv() {
                        match ev {
                            PipeEvent::StdoutLine(l2) => {
                                if parse_cli_stream_ndjson_line(&l2, &mut acc) {
                                    dirty_delta = true;
                                }
                            }
                            PipeEvent::StderrChunk(ch) => {
                                acc.stderr_text.push_str(&ch);
                                acc.stderr_text = keep_tail_chars(&acc.stderr_text, 2400);
                            }
                            PipeEvent::StdoutEof => {
                                dirty_delta = false;
                                break;
                            }
                        }
                    }
                }
                Ok(PipeEvent::StderrChunk(ch)) => {
                    acc.stderr_text.push_str(&ch);
                    acc.stderr_text = keep_tail_chars(&acc.stderr_text, 2400);
                }
                Ok(PipeEvent::StdoutEof) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }

            if !was_aborted && (ctrl.aborted.load(Ordering::Relaxed) || abort_path.exists()) {
                was_aborted = true;
                send_signal_to_process_tree(cpid, SIGTERM_NUM);
                kill_sent_at = Some(Instant::now());
            } else if !timed_out
                && kill_sent_at.is_none()
                && attempt_boot.elapsed() >= Duration::from_millis(max_wall_ms)
            {
                timed_out = true;
                send_signal_to_process_tree(cpid, SIGTERM_NUM);
                kill_sent_at = Some(Instant::now());
            } else if let Some(ks) = kill_sent_at {
                if ks.elapsed() >= Duration::from_millis(1800) {
                    send_signal_to_process_tree(cpid, SIGKILL_NUM);
                }
            }

            if target_harness == "antigravity"
                && !was_aborted
                && last_cot_poll.elapsed() >= Duration::from_millis(650)
            {
                last_cot_poll = Instant::now();
                let target_id = if !acc.spawned_conversation_id.is_empty() {
                    acc.spawned_conversation_id.clone()
                } else if plan.allow_direct_resume {
                    session_id.clone()
                } else {
                    String::new()
                };
                if !target_id.is_empty()
                    && sync_live_antigravity_trajectory_cot(
                        base_home,
                        &target_id,
                        plan.allow_direct_resume,
                        plan.baseline_native_turns,
                        turn_started_at_ms,
                        &project_path,
                        false,
                        &mut last_trajectory_sig,
                        &mut acc,
                    )
                {
                    dirty_delta = true;
                }
            }

            if dirty_delta && last_flush.elapsed() >= Duration::from_millis(55) {
                dirty_delta = false;
                last_flush = Instant::now();
                flush_state(&mut seq, &acc, "delta", true, cpid, None);
            }
        }

        // 排空可能残留的 stderr 消息并回收子进程退出码
        while let Ok(ev) = rx.try_recv() {
            if let PipeEvent::StderrChunk(ch) = ev {
                acc.stderr_text.push_str(&ch);
                acc.stderr_text = keep_tail_chars(&acc.stderr_text, 2400);
            }
        }

        let mut exit_code: i32 = -1;
        let wait_deadline = Instant::now() + Duration::from_millis(2200);
        loop {
            match child.try_wait() {
                Ok(Some(st)) => {
                    exit_code = st.code().unwrap_or(-1);
                    break;
                }
                Ok(None) => {
                    if Instant::now() >= wait_deadline {
                        send_signal_to_process_tree(cpid, SIGKILL_NUM);
                        exit_code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => break,
            }
        }
        ctrl.child_pid.store(0, Ordering::SeqCst);

        if target_harness == "antigravity" {
            let target_id = if !acc.spawned_conversation_id.is_empty() {
                acc.spawned_conversation_id.clone()
            } else if plan.allow_direct_resume {
                session_id.clone()
            } else {
                String::new()
            };
            if !target_id.is_empty() {
                let _ = sync_live_antigravity_trajectory_cot(
                    base_home,
                    &target_id,
                    plan.allow_direct_resume,
                    plan.baseline_native_turns,
                    turn_started_at_ms,
                    &project_path,
                    true,
                    &mut last_trajectory_sig,
                    &mut acc,
                );
            }
        }

        if timed_out {
            if !plan.allow_direct_resume && (!acc.thoughts.is_empty() || !acc.tools.is_empty()) {
                persist_pair(&acc, &acc.current_structured_body());
            }
            let wall_err = format!("{} turn exceeded 2h wall-clock limit.", harness_display_name);
            settle_queue(false, &wall_err);
            flush_state(&mut seq, &acc, "error", false, 0, Some(&wall_err));
            cleanup_ephemeral_agy_conversation(
                base_home,
                &cli_bin,
                &env_pairs,
                plan.allow_direct_resume,
                &target_harness,
                &session_id,
                &acc.spawned_conversation_id,
            );
            finalize_files();
            return false;
        }

        if was_aborted || ctrl.aborted.load(Ordering::Relaxed) || abort_path.exists() {
            let partial = acc.current_structured_body();
            if !partial.is_empty()
                || (!plan.allow_direct_resume
                    && (!acc.thoughts.is_empty() || !acc.tools.is_empty()))
            {
                persist_pair(&acc, &partial);
            }
            settle_queue(false, "Turn aborted");
            flush_state(&mut seq, &acc, "aborted", false, 0, None);
            cleanup_ephemeral_agy_conversation(
                base_home,
                &cli_bin,
                &env_pairs,
                plan.allow_direct_resume,
                &target_harness,
                &session_id,
                &acc.spawned_conversation_id,
            );
            finalize_files();
            return true;
        }

        let structured_body = acc.current_structured_body();
        let mut combined_errors = acc.error_messages.join(" ");
        if !acc.stderr_text.is_empty() {
            combined_errors.push(' ');
            combined_errors.push_str(&acc.stderr_text);
        }

        if structured_body.is_empty() && (exit_code != 0 || acc.turn_failed) {
            let next_no_model_key = if plan.is_fallback_attempt {
                "fallbackNoModel"
            } else {
                "primaryNoModel"
            };
            if is_model_or_tier_error(&combined_errors)
                && !plan.omit_model_flag
                && acc.tools.is_empty()
                && attempt_plans.contains_key(next_no_model_key)
            {
                cleanup_ephemeral_agy_conversation(
                    base_home,
                    &cli_bin,
                    &env_pairs,
                    plan.allow_direct_resume,
                    &target_harness,
                    &session_id,
                    &acc.spawned_conversation_id,
                );
                current_attempt_key = next_no_model_key.to_string();
                continue;
            }
            let next_fallback_key = if plan.omit_model_flag {
                "fallbackNoModel"
            } else {
                "fallback"
            };
            if plan.allow_direct_resume
                && !plan.is_fallback_attempt
                && !is_hard_auth_or_quota_error(&combined_errors)
                && acc.thoughts.is_empty()
                && acc.tools.is_empty()
                && attempt_plans.contains_key(next_fallback_key)
            {
                cleanup_ephemeral_agy_conversation(
                    base_home,
                    &cli_bin,
                    &env_pairs,
                    plan.allow_direct_resume,
                    &target_harness,
                    &session_id,
                    &acc.spawned_conversation_id,
                );
                current_attempt_key = next_fallback_key.to_string();
                continue;
            }
        }

        let valid_reply = if acc.turn_failed {
            String::new()
        } else if !structured_body.is_empty() {
            structured_body.clone()
        } else if exit_code == 0 {
            let cb = acc.current_body();
            if !cb.is_empty() {
                cb
            } else if !acc.tools.is_empty() {
                format!(
                    "_(Completed {} tool action{})_",
                    acc.tools.len(),
                    if acc.tools.len() > 1 { "s" } else { "" }
                )
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        if !valid_reply.is_empty() {
            if acc.final_text.is_empty() && structured_body.is_empty() && acc.current_body().is_empty() {
                acc.final_text = valid_reply.clone();
            }
            persist_pair(&acc, &valid_reply);
            settle_queue(true, "");
            flush_state(&mut seq, &acc, "done", false, 0, None);
            cleanup_ephemeral_agy_conversation(
                base_home,
                &cli_bin,
                &env_pairs,
                plan.allow_direct_resume,
                &target_harness,
                &session_id,
                &acc.spawned_conversation_id,
            );
            finalize_files();
            return true;
        } else {
            if !plan.allow_direct_resume && (!acc.thoughts.is_empty() || !acc.tools.is_empty()) {
                persist_pair(&acc, "");
            }
            let stderr_tail = {
                let lines: Vec<&str> = acc
                    .stderr_text
                    .trim()
                    .lines()
                    .map(|l| l.trim())
                    .filter(|l| !l.is_empty())
                    .collect();
                let start = lines.len().saturating_sub(3);
                lines[start..].join(" ")
            };
            let plain_tail = {
                let start = acc.plain_lines.len().saturating_sub(2);
                acc.plain_lines[start..].join(" ").trim().to_string()
            };
            let err_detail = acc
                .error_messages
                .last()
                .cloned()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    if !stderr_tail.is_empty() {
                        Some(stderr_tail)
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    if !plain_tail.is_empty() {
                        Some(plain_tail)
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| format!("Process exited with code {}", exit_code));

            settle_queue(false, &err_detail);
            flush_state(&mut seq, &acc, "error", false, 0, Some(&err_detail));
            cleanup_ephemeral_agy_conversation(
                base_home,
                &cli_bin,
                &env_pairs,
                plan.allow_direct_resume,
                &target_harness,
                &session_id,
                &acc.spawned_conversation_id,
            );
            finalize_files();
            return false;
        }
    }
}
