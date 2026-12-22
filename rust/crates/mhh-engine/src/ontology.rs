//! [ZH] 跨端权威本体与数据库实时对齐引擎（Rust `libsqlite3` 原生实现）
//! - 直接读取 Orca `agent-session-domain.db`（`agent_session_records` / `agent_session_tabs` / `journal_items`），将 Orca 原生新建会话与外部三厂日志 1:1 因果去重融合；
//! - 极速抽取 Antigravity 2.0 `conversations/<uuid>.db` 首条 `step_type=14` 用户指令，彻底解决无 `transcript.jsonl` 时标题退化为 `# Conversation Context (...)` 的问题；
//! - 事务级双向对齐 Orca `ai-vault/session-search.sqlite`、`session-parse-cache.v10.sqlite` 与 Antigravity `conversation_summaries.db`：清除内部子代理导致的 `Unknown location` 刷屏、收敛历史搬迁目录重复分组、修复续接信封标题，并递增 `index_generation` 触发 Orca 原生「智能体会话历史」实时热更新。

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::os::raw::{c_char, c_int, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use crate::json::{parse_json, JsonValue};
use crate::sqlite_proto::decode_single_agy_step_blob;

#[repr(C)]
struct Sqlite3 {
    _private: [u8; 0],
}

#[repr(C)]
struct Sqlite3Stmt {
    _private: [u8; 0],
}

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_OPEN_READONLY: c_int = 0x0000_0001;
const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
const SQLITE_OPEN_NOMUTEX: c_int = 0x0000_8000;
const SQLITE_TRANSIENT_DESTRUCTOR: isize = -1;

extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        ppDb: *mut *mut Sqlite3,
        flags: c_int,
        zVfs: *const c_char,
    ) -> c_int;
    fn sqlite3_exec(
        db: *mut Sqlite3,
        sql: *const c_char,
        callback: *const c_void,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_busy_timeout(db: *mut Sqlite3, ms: c_int) -> c_int;
    fn sqlite3_changes(db: *mut Sqlite3) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut Sqlite3,
        zSql: *const c_char,
        nByte: c_int,
        ppStmt: *mut *mut Sqlite3Stmt,
        pzTail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut Sqlite3Stmt,
        idx: c_int,
        val: *const c_char,
        nByte: c_int,
        destructor: isize,
    ) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut Sqlite3Stmt, idx: c_int, val: i64) -> c_int;
    fn sqlite3_step(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_reset(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_clear_bindings(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_column_int64(stmt: *mut Sqlite3Stmt, iCol: c_int) -> i64;
    fn sqlite3_column_blob(stmt: *mut Sqlite3Stmt, iCol: c_int) -> *const c_void;
    fn sqlite3_column_text(stmt: *mut Sqlite3Stmt, iCol: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut Sqlite3Stmt, iCol: c_int) -> c_int;
    fn sqlite3_finalize(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_close_v2(db: *mut Sqlite3) -> c_int;
}

struct SqliteConn {
    ptr: *mut Sqlite3,
}

impl SqliteConn {
    fn open_query_only(path: &Path, busy_ms: c_int) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        unsafe {
            let mut db: *mut Sqlite3 = std::ptr::null_mut();
            let mut rc = sqlite3_open_v2(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOMUTEX,
                std::ptr::null(),
            );
            if rc != SQLITE_OK || db.is_null() {
                if !db.is_null() {
                    let _ = sqlite3_close_v2(db);
                    db = std::ptr::null_mut();
                }
                rc = sqlite3_open_v2(
                    c_path.as_ptr(),
                    &mut db,
                    SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX,
                    std::ptr::null(),
                );
            }
            if rc != SQLITE_OK || db.is_null() {
                if !db.is_null() {
                    let _ = sqlite3_close_v2(db);
                }
                return None;
            }
            let _ = sqlite3_busy_timeout(db, busy_ms);
            let _ = sqlite3_exec(
                db,
                b"PRAGMA query_only = ON;\0".as_ptr() as *const c_char,
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            Some(Self { ptr: db })
        }
    }

    fn open_read_write(path: &Path, busy_ms: c_int) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        unsafe {
            let mut db: *mut Sqlite3 = std::ptr::null_mut();
            let rc = sqlite3_open_v2(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOMUTEX,
                std::ptr::null(),
            );
            if rc != SQLITE_OK || db.is_null() {
                if !db.is_null() {
                    let _ = sqlite3_close_v2(db);
                }
                return None;
            }
            let _ = sqlite3_busy_timeout(db, busy_ms);
            Some(Self { ptr: db })
        }
    }

    fn exec(&self, sql: &str) -> bool {
        let Ok(c_sql) = CString::new(sql) else {
            return false;
        };
        unsafe {
            sqlite3_exec(
                self.ptr,
                c_sql.as_ptr(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) == SQLITE_OK
        }
    }

    fn changes(&self) -> usize {
        unsafe { sqlite3_changes(self.ptr).max(0) as usize }
    }
}

impl Drop for SqliteConn {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                let _ = sqlite3_close_v2(self.ptr);
            }
        }
    }
}

struct Stmt {
    ptr: *mut Sqlite3Stmt,
}

impl Stmt {
    fn prepare(conn: &SqliteConn, sql: &str) -> Option<Self> {
        let c_sql = CString::new(sql).ok()?;
        unsafe {
            let mut stmt: *mut Sqlite3Stmt = std::ptr::null_mut();
            let rc = sqlite3_prepare_v2(
                conn.ptr,
                c_sql.as_ptr(),
                -1,
                &mut stmt,
                std::ptr::null_mut(),
            );
            if rc != SQLITE_OK || stmt.is_null() {
                if !stmt.is_null() {
                    let _ = sqlite3_finalize(stmt);
                }
                return None;
            }
            Some(Self { ptr: stmt })
        }
    }

    fn bind_str(&self, idx: c_int, s: &str) -> bool {
        let Ok(len) = c_int::try_from(s.len()) else {
            return false;
        };
        unsafe {
            sqlite3_bind_text(
                self.ptr,
                idx,
                s.as_ptr() as *const c_char,
                len,
                SQLITE_TRANSIENT_DESTRUCTOR,
            ) == SQLITE_OK
        }
    }

    fn bind_i64(&self, idx: c_int, val: i64) -> bool {
        unsafe { sqlite3_bind_int64(self.ptr, idx, val) == SQLITE_OK }
    }

    fn step_done(&self) -> bool {
        unsafe {
            let rc = sqlite3_step(self.ptr);
            let _ = sqlite3_reset(self.ptr);
            let _ = sqlite3_clear_bindings(self.ptr);
            rc == SQLITE_DONE || rc == SQLITE_ROW
        }
    }

    fn col_str(&self, col: c_int) -> String {
        unsafe {
            let ptr = sqlite3_column_text(self.ptr, col);
            let len = sqlite3_column_bytes(self.ptr, col);
            if ptr.is_null() || len <= 0 {
                return String::new();
            }
            let slice = std::slice::from_raw_parts(ptr, len as usize);
            String::from_utf8_lossy(slice).into_owned()
        }
    }

    fn col_i64(&self, col: c_int) -> i64 {
        unsafe { sqlite3_column_int64(self.ptr, col) }
    }
}

impl Drop for Stmt {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                let _ = sqlite3_finalize(self.ptr);
            }
        }
    }
}

pub fn resolve_orca_app_data_dir(base_home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let app_sup = base_home.join("Library").join("Application Support");
        let lower = app_sup.join("orca");
        let upper = app_sup.join("Orca");
        if lower.join("ai-vault").is_dir() || lower.join("agent-session-domain.db").is_file() {
            return lower;
        }
        if upper.is_dir() {
            return upper;
        }
        lower
    }
    #[cfg(target_os = "windows")]
    {
        let roam = base_home.join("AppData").join("Roaming");
        let lower = roam.join("orca");
        let upper = roam.join("Orca");
        if lower.join("ai-vault").is_dir() || lower.join("agent-session-domain.db").is_file() {
            return lower;
        }
        if upper.is_dir() {
            return upper;
        }
        lower
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let lower = base_home.join(".config").join("orca");
        let upper = base_home.join(".config").join("Orca");
        if lower.join("ai-vault").is_dir() || lower.join("agent-session-domain.db").is_file() {
            return lower;
        }
        if upper.is_dir() {
            return upper;
        }
        lower
    }
}

/// [ZH] 极速读取 Antigravity 2.0 `conversations/<uuid>.db` 首条 `step_type = 14` 用户原始指令（`< 0.25ms`）
pub fn inspect_agy_db_first_user_turn(db_path: &Path) -> Option<String> {
    let conn = SqliteConn::open_query_only(db_path, 500)?;
    let stmt = Stmt::prepare(
        &conn,
        "SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1",
    )?;
    unsafe {
        if sqlite3_step(stmt.ptr) == SQLITE_ROW {
            let blob_ptr = sqlite3_column_blob(stmt.ptr, 0);
            let blob_len = sqlite3_column_bytes(stmt.ptr, 0);
            if !blob_ptr.is_null() && blob_len > 0 {
                let slice = std::slice::from_raw_parts(blob_ptr as *const u8, blob_len as usize);
                if let Some(decoded) = decode_single_agy_step_blob(14, slice) {
                    if let Some(s) = decoded.get("rawUser").and_then(|v| v.as_str()) {
                        if !s.trim().is_empty() {
                            return Some(s.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

/// [ZH] 从续接/并行信封文本中无损还原真实人类首条指令（兼容顶部 `# Conversation Context (...)` 与底部 `<prior_conversation_context>` 两种格式）
pub fn extract_clean_human_title(raw_text: &str) -> (String, String) {
    let mut text = raw_text.trim();
    if text.is_empty() {
        return (String::new(), String::new());
    }
    if let Some(start) = text.find("<USER_REQUEST>") {
        let rest = &text[start + "<USER_REQUEST>".len()..];
        if let Some(end) = rest.find("</USER_REQUEST>") {
            text = rest[..end].trim();
        } else {
            text = rest.trim();
        }
    }
    // 新格式：首行即人类指令，下方为 `<prior_conversation_context origin="...">`
    if let Some(ctx_pos) = text.find("<prior_conversation_context") {
        let head = text[..ctx_pos].trim();
        let tag_tail = &text[ctx_pos..];
        let mut origin = String::new();
        if let Some(o_idx) = tag_tail.find("origin=\"") {
            let after = &tag_tail[o_idx + 8..];
            if let Some(end_q) = after.find('"') {
                origin = after[..end_q].trim().to_string();
            }
        }
        if !head.is_empty() {
            let first_line = head
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or(head);
            return (truncate_chars(first_line, 96), origin);
        }
    }

    // 历史格式：`# Conversation Context (Origin)` / `# Parallel Demand Context (Origin)` ... `# Current User Instruction` / `# New Parallel Task Instruction`
    let mut origin = String::new();
    let first_line = text.lines().next().unwrap_or("").trim();
    if first_line.starts_with("# Conversation Context")
        || first_line.starts_with("# Parallel Demand Context")
        || first_line.starts_with("# [4D Session Continuation]")
    {
        if let (Some(lp), Some(rp)) = (first_line.find('('), first_line.rfind(')')) {
            if rp > lp + 1 {
                origin = first_line[lp + 1..rp].trim().to_string();
            }
        }
        for marker in [
            "# Current User Instruction",
            "# New Parallel Task Instruction",
            "## Current User Instruction",
            "# User Request",
        ] {
            if let Some(m_idx) = text.rfind(marker) {
                let after = text[m_idx + marker.len()..].trim();
                if let Some(clean_ln) = after
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty() && !l.starts_with("[Attached:"))
                {
                    return (truncate_chars(clean_ln, 96), origin);
                }
            }
        }
    }

    let fallback = text
        .lines()
        .map(str::trim)
        .find(|l| {
            !l.is_empty()
                && !l.starts_with("# Conversation Context")
                && !l.starts_with("# Parallel Demand Context")
                && !l.starts_with("[Attached:")
        })
        .unwrap_or("");
    (truncate_chars(fallback, 96), origin)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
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

fn parse_orca_workspace_id_path(ws_id: &str) -> String {
    let trimmed = ws_id.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Some(sep) = trimmed.find("::") else {
        return if trimmed.starts_with('/') {
            trimmed.to_string()
        } else {
            String::new()
        };
    };
    let rest = &trimmed[sep + 2..];
    if let Some(ws_tail) = rest.find("::workspace:") {
        rest[..ws_tail].trim().to_string()
    } else {
        rest.trim().to_string()
    }
}

/// [ZH] 权威项目路径 vs 宽泛容器/临时草稿夹分类器（消除 `Documents/Orca`、`.multi-harness-hub/Conversations`、`Documents/Codex/...` 误立假项目与归类串组）
pub fn is_non_project_container_or_scratch_dir(
    dir_path: &str,
    base_home: &Path,
    explicit_canonical_paths: &[String],
) -> bool {
    let raw_norm = dir_path.trim().replace('\\', "/");
    let norm = raw_norm.trim_end_matches('/');
    if norm.is_empty() || norm == "/" {
        return true;
    }
    if norm.len() == 2 && norm.as_bytes()[1] == b':' {
        return true;
    }
    let low = norm.to_ascii_lowercase();

    // 若用户显式注册为独立项目（如 `Documents/Orca/静水流深`），必须尊重用户明确登记的顶层项目身份
    for exp in explicit_canonical_paths {
        let exp_norm = exp.trim().replace('\\', "/");
        let exp_clean = exp_norm.trim_end_matches('/').to_ascii_lowercase();
        if !exp_clean.is_empty() && exp_clean == low {
            return false;
        }
    }

    let home_norm_raw = base_home
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let is_under_base_home = !home_norm_raw.is_empty()
        && (low == home_norm_raw
            || low.starts_with(&format!("{}/", home_norm_raw))
            || low.starts_with(&format!("/private{}/", home_norm_raw)));

    if (!is_under_base_home
        && (low == "/tmp"
            || low == "/private/tmp"
            || low == "/var"
            || low == "/var/tmp"
            || low.starts_with("/tmp/")
            || low.starts_with("/private/tmp/")
            || low.starts_with("/var/folders/")
            || low.starts_with("/private/var/folders/")))
        || low.contains("/.orca-preparing")
        || low.contains("/.multi-harness-hub/")
        || low.ends_with("/.multi-harness-hub")
        || low.contains("/.codex/")
        || low.ends_with("/.codex")
        || low.contains("/.claude/")
        || low.ends_with("/.claude")
        || low.contains("/.gemini/")
        || low.ends_with("/.gemini")
    {
        return true;
    }

    let segs: Vec<&str> = low.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() <= 1 {
        return true;
    }
    if segs.len() == 2 && matches!(segs[0], "users" | "home" | "private") {
        return true;
    }

    let home_norm = base_home
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if !home_norm.is_empty() {
        if low == home_norm {
            return true;
        }
        if let Some(rel) = low.strip_prefix(&format!("{}/", home_norm)) {
            if matches!(
                rel,
                "desktop"
                    | "documents"
                    | "downloads"
                    | "projects"
                    | "work"
                    | "workspace"
                    | "workspaces"
                    | "code"
                    | "dev"
                    | "developer"
                    | "repos"
                    | "repositories"
                    | "github"
                    | "orca"
                    | "documents/orca"
                    | "documents/orca/projects"
                    | "documents/orca/workspaces"
                    | "documents/projects"
                    | "documents/workspace"
                    | "documents/workspaces"
                    | "documents/code"
                    | "documents/github"
                    | "documents/repos"
                    | "library"
                    | "library/application support"
                    | "applications"
                    | "appdata"
                    | "appdata/local"
                    | "appdata/roaming"
                    | ".vscode"
            ) {
                return true;
            }
            if rel == "documents/codex"
                || rel.starts_with("documents/codex/")
                || rel == "documents/conversations"
                || rel.starts_with("documents/conversations/")
                || rel.starts_with(".multi-harness-hub/")
                || rel.starts_with("library/containers/")
            {
                return true;
            }
        }
    }

    // 拓扑超容器判定：自身并非 Git 仓库（无 `.git`）且未在显式规范项目表中，但却是已知真实项目的严格父级容器目录（例如 `~/Documents/Orca` 包裹 `Projects/...` 与 `静水流深/...`）
    if !Path::new(norm).join(".git").exists() {
        let prefix = format!("{}/", low);
        for exp in explicit_canonical_paths {
            let exp_clean = exp
                .trim()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase();
            if exp_clean.starts_with(&prefix) {
                return true;
            }
        }
    }

    false
}

/// [ZH] UTF-8 边界安全的 8 字符 ASCII 前缀提取（仅用于 Antigravity `brain/<uuid8>` 子代理匹配，彻底杜绝多字节 UTF-8 切片崩溃）
fn safe_ascii_hex_prefix8(s: &str) -> Option<String> {
    if s.len() >= 8 && s.is_char_boundary(8) && s.as_bytes()[..8].iter().all(|b| b.is_ascii_hexdigit()) {
        Some(s[..8].to_ascii_lowercase())
    } else {
        None
    }
}

/// [ZH] 读取用户已显式删除的精确会话 ID 集合（杜绝 Codex UUIDv7 65.5 秒时间窗前 8 位碰撞）与已绑定原生轨迹的 `#orca-journal:` 会话集合
/// [EN] Load exact deleted session IDs (zero 8-char UUIDv7 prefix collisions) and adopted native session IDs
fn load_deleted_and_adopted_session_sets(base_home: &Path) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut deleted_ids = BTreeSet::new();
    let hub_dir = base_home.join(".multi-harness-hub");
    let ingest_deleted = |raw: &str, out: &mut BTreeSet<String>| {
        let clean = raw.trim();
        if clean.is_empty() {
            return;
        }
        let after_colon = clean
            .find(':')
            .map(|idx| &clean[idx + 1..])
            .unwrap_or(clean);
        let bare = after_colon.strip_prefix("orca-").unwrap_or(after_colon);
        out.insert(clean.to_ascii_lowercase());
        out.insert(after_colon.to_ascii_lowercase());
        if !bare.is_empty() {
            out.insert(bare.to_ascii_lowercase());
            out.insert(format!("orca-{}", bare.to_ascii_lowercase()));
        }
    };

    for file_name in ["deleted-antigravity-sessions.json", "deleted-sessions.json"] {
        let del_json_path = hub_dir.join(file_name);
        if let Ok(raw) = std::fs::read_to_string(&del_json_path) {
            if let Ok(parsed) = parse_json(&raw) {
                if let Some(arr) = parsed.as_array().or_else(|| parsed.get("ids").and_then(|v| v.as_array())) {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            ingest_deleted(s, &mut deleted_ids);
                        }
                    }
                }
                if let Some(k_arr) = parsed.get("keys").and_then(|v| v.as_array()) {
                    for item in k_arr {
                        if let Some(s) = item.as_str() {
                            ingest_deleted(s, &mut deleted_ids);
                        }
                    }
                }
            }
        }
    }

    let mut adopted_orca_sids = BTreeSet::new();
    let orca_dir = resolve_orca_app_data_dir(base_home);
    let db_path = orca_dir.join("agent-session-domain.db");
    if let Some(conn) = SqliteConn::open_query_only(&db_path, 400) {
        if let Some(stmt) = Stmt::prepare(
            &conn,
            "SELECT session_id, COALESCE(adopted_native_id, '') FROM agent_session_records",
        ) {
            unsafe {
                while sqlite3_step(stmt.ptr) == SQLITE_ROW {
                    let orca_sid = stmt.col_str(0);
                    let native_sid = stmt.col_str(1);
                    if !native_sid.is_empty() {
                        let nat_low = native_sid.to_ascii_lowercase();
                        if deleted_ids.contains(&nat_low) && !orca_sid.is_empty() {
                            deleted_ids.insert(orca_sid.to_ascii_lowercase());
                            deleted_ids.insert(format!("orca-{}", orca_sid.to_ascii_lowercase()));
                        } else if !orca_sid.is_empty() {
                            adopted_orca_sids.insert(orca_sid);
                        }
                    }
                }
            }
        }
    }

    (deleted_ids, adopted_orca_sids)
}

/// [ZH] 读取统一会话标题、置顶与归档元数据覆盖表（`~/.multi-harness-hub/session-meta-overrides.json`）
/// [EN] Load unified session title, pin & archive metadata overrides (`session-meta-overrides.json`)
fn load_session_meta_overrides(base_home: &Path) -> BTreeMap<String, (Option<String>, Option<bool>, bool)> {
    let mut map = BTreeMap::new();
    let fp = base_home
        .join(".multi-harness-hub")
        .join("session-meta-overrides.json");
    if let Ok(raw) = std::fs::read_to_string(&fp) {
        if let Ok(parsed) = parse_json(&raw) {
            if let Some(JsonValue::Object(entries)) = parsed.get("entries") {
                for (k, v) in entries {
                    let title = v
                        .get("title")
                        .and_then(|t| t.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let pinned = match v.get("pinned") {
                        Some(JsonValue::Bool(b)) => Some(*b),
                        _ => None,
                    };
                    let archived = matches!(v.get("archived"), Some(JsonValue::Bool(true)));
                    if title.is_some() || pinned.is_some() || archived {
                        map.insert(k.clone(), (title, pinned, archived));
                    }
                }
            }
        }
    }
    map
}

/// [ZH] 直接从 Orca `agent-session-domain.db` 读取全部原生结构化会话（含 `Orca` / `feat/per-workspace-env` / `静水流深` 等仅存在于 Orca 内部的会话）
pub fn read_orca_domain_sessions(base_home: &Path) -> Vec<JsonValue> {
    let (deleted_ids, _) = load_deleted_and_adopted_session_sets(base_home);
    let meta_overrides = load_session_meta_overrides(base_home);
    let companion_dir = base_home.join(".multi-harness-hub").join("orca-inspector-turns");
    let db_path = resolve_orca_app_data_dir(base_home).join("agent-session-domain.db");
    let Some(conn) = SqliteConn::open_query_only(&db_path, 600) else {
        return Vec::new();
    };

    // 直接读取轻量级 `journal_ended_turn_counts` 与 `journal_items` 计数汇总表（零 BLOB 扫描，< 0.3ms）
    let mut turn_counts: BTreeMap<String, i64> = BTreeMap::new();
    if let Some(c_stmt) = Stmt::prepare(
        &conn,
        "SELECT session_id, COALESCE(SUM(count), 0) FROM journal_ended_turn_counts GROUP BY session_id",
    ) {
        unsafe {
            while sqlite3_step(c_stmt.ptr) == SQLITE_ROW {
                let sid = c_stmt.col_str(0);
                let cnt = c_stmt.col_i64(1);
                if !sid.is_empty() {
                    turn_counts.insert(sid, cnt);
                }
            }
        }
    }
    let mut journal_item_counts: BTreeMap<String, i64> = BTreeMap::new();
    if let Some(j_stmt) = Stmt::prepare(
        &conn,
        "SELECT session_id, COUNT(*) FROM journal_items WHERE COALESCE(hidden, 0) = 0 GROUP BY session_id",
    ) {
        unsafe {
            while sqlite3_step(j_stmt.ptr) == SQLITE_ROW {
                let sid = j_stmt.col_str(0);
                let cnt = j_stmt.col_i64(1);
                if !sid.is_empty() {
                    journal_item_counts.insert(sid, cnt);
                }
            }
        }
    }

    let Some(stmt) = Stmt::prepare(
        &conn,
        "SELECT r.session_id, COALESCE(r.adopted_native_id, ''), r.record_json, COALESCE((SELECT MIN(t.tab_id) FROM agent_session_tabs t WHERE t.session_id = r.session_id), '') FROM agent_session_records r",
    ) else {
        return Vec::new();
    };

    let home_norm = base_home.to_string_lossy().trim_end_matches('/').to_string();
    let mut out = Vec::new();
    unsafe {
        while sqlite3_step(stmt.ptr) == SQLITE_ROW {
            let orca_sid = stmt.col_str(0);
            let native_sid = stmt.col_str(1);
            let rec_raw = stmt.col_str(2);
            let tab_id = stmt.col_str(3);
            let orca_low = orca_sid.to_ascii_lowercase();
            let nat_low = native_sid.to_ascii_lowercase();
            if (!orca_low.is_empty()
                && (deleted_ids.contains(&orca_low)
                    || deleted_ids.contains(&format!("orca-{}", orca_low))))
                || (!nat_low.is_empty() && deleted_ids.contains(&nat_low))
            {
                continue;
            }
            let Ok(rec) = parse_json(&rec_raw) else {
                continue;
            };

            let raw_provider = rec
                .get("provider")
                .and_then(|v| v.as_str())
                .unwrap_or("antigravity")
                .to_ascii_lowercase();
            let harness = if raw_provider.contains("codex") {
                "codex"
            } else if raw_provider.contains("claude") {
                "claude"
            } else if raw_provider.contains("antigravity") || raw_provider.contains("agy") {
                "antigravity"
            } else {
                continue;
            };

            let ws_id = rec
                .get("location")
                .and_then(|l| l.get("workspaceId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let raw_project_path = parse_orca_workspace_id_path(ws_id);
            if raw_project_path.contains("/.orca-preparing/") {
                continue;
            }
            let is_container_or_scratch = !raw_project_path.is_empty()
                && is_non_project_container_or_scratch_dir(&raw_project_path, base_home, &[]);
            let project_path = if is_container_or_scratch {
                String::new()
            } else {
                raw_project_path.clone()
            };

            let conv_name = rec
                .get("conversationName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let prov_title = rec
                .get("providerConversationTitle")
                .and_then(|p| p.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let last_turn = rec.get("lastTurn");
            let last_prompt = last_turn
                .and_then(|lt| lt.get("prompt"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let last_reply = last_turn
                .and_then(|lt| lt.get("reply"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let last_state = last_turn
                .and_then(|lt| lt.get("state"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();

            let j_count = turn_counts.get(&orca_sid).copied().unwrap_or(0);
            let j_items = journal_item_counts.get(&orca_sid).copied().unwrap_or(0);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0);

            let effective_id = if !native_sid.is_empty() {
                native_sid.clone()
            } else {
                format!("orca-{}", orca_sid)
            };
            let meta_ov = meta_overrides
                .get(&format!("{}:{}", harness, effective_id))
                .or_else(|| meta_overrides.get(&format!("{}:orca-{}", harness, orca_sid)))
                .or_else(|| meta_overrides.get(&format!("{}:{}", harness, orca_sid)));
            if meta_ov.map(|(_, _, arch)| *arch).unwrap_or(false) {
                continue;
            }
            let custom_title = meta_ov
                .and_then(|(t, _, _)| t.as_deref())
                .unwrap_or("")
                .trim();
            let custom_pinned = meta_ov.and_then(|(_, p, _)| *p);

            let (clean_t, continued_from) = if !custom_title.is_empty() {
                (custom_title.to_string(), String::new())
            } else {
                let raw_title_src = if !conv_name.is_empty() {
                    conv_name
                } else if !prov_title.is_empty() {
                    prov_title
                } else {
                    last_prompt
                };
                let (ct, cf) = extract_clean_human_title(raw_title_src);
                if ct.starts_with("Review the chat transcript at ") && j_count <= 1 {
                    continue;
                }
                (ct, cf)
            };

            let updated_at = rec
                .get("updatedAt")
                .and_then(|v| v.as_f64())
                .or_else(|| {
                    last_turn
                        .and_then(|lt| lt.get("at"))
                        .and_then(|v| v.as_f64())
                })
                .unwrap_or(0.0);
            let created_at = rec
                .get("createdAt")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let has_companion_turns = companion_dir
                .join(format!("{}__{}.jsonl", harness, effective_id))
                .is_file()
                || companion_dir
                    .join(format!("{}__orca-{}.jsonl", harness, orca_sid))
                    .is_file();
            let is_real_project_tab = !tab_id.is_empty()
                && !project_path.is_empty()
                && project_path.trim_end_matches('/') != home_norm;
            let age_anchor = if created_at > 0.0 { created_at } else { updated_at };
            let age_delta = now_ms - age_anchor;
            let is_fresh_open_tab = is_real_project_tab
                && created_at > 0.0
                && now_ms > 0.0
                && age_delta >= -5_000.0
                && age_delta <= 600_000.0;
            // [ZH] 过滤从未发送任何消息（且无 Inspector 伴随轮次）的空白陈旧 Tab 占位壳（使用 `createdAt` 防止 Orca 启动刷新租约 `updatedAt` 导致 9 天前空壳复活）
            // [EN] Skip un-messaged empty placeholder tab shells (`0` turns, `0` journal items, no companion `.jsonl`)
            if clean_t.is_empty()
                && native_sid.is_empty()
                && j_count == 0
                && j_items == 0
                && !has_companion_turns
                && last_prompt.is_empty()
                && last_reply.is_empty()
                && !is_fresh_open_tab
            {
                continue;
            }
            if (is_container_or_scratch
                || (!raw_project_path.is_empty()
                    && raw_project_path.trim_end_matches('/') == home_norm))
                && clean_t.is_empty()
                && !has_companion_turns
            {
                continue;
            }

            let title = if !clean_t.is_empty() {
                clean_t
            } else {
                format!(
                    "{} Chat",
                    match harness {
                        "codex" => "Codex",
                        "claude" => "Claude",
                        _ => "Antigravity",
                    }
                )
            };
            let run_delta = now_ms - updated_at;
            let is_recent_run = updated_at > 0.0
                && now_ms > 0.0
                && run_delta >= -5_000.0
                && run_delta < 120_000.0;
            let activity =
                if is_recent_run && (last_state.contains("run") || last_state.contains("work")) {
                    "running"
                } else {
                    "idle"
                };
            let summary = if !last_reply.is_empty() {
                truncate_chars(last_reply, 180)
            } else {
                String::new()
            };

            let mut m = BTreeMap::new();
            m.insert("id".to_string(), JsonValue::Str(effective_id));
            m.insert("orcaSessionId".to_string(), JsonValue::Str(orca_sid));
            m.insert("nativeSessionId".to_string(), JsonValue::Str(native_sid));
            m.insert("orcaTabId".to_string(), JsonValue::Str(tab_id));
            m.insert("orcaWorkspaceId".to_string(), JsonValue::Str(ws_id.to_string()));
            m.insert("harness".to_string(), JsonValue::Str(harness.to_string()));
            m.insert("title".to_string(), JsonValue::Str(title));
            m.insert("projectPath".to_string(), JsonValue::Str(project_path));
            m.insert("summary".to_string(), JsonValue::Str(summary));
            m.insert("updatedAt".to_string(), JsonValue::Number(updated_at));
            m.insert(
                "activityState".to_string(),
                JsonValue::Str(activity.to_string()),
            );
            m.insert("turnCount".to_string(), JsonValue::Number(j_count.max(j_items) as f64));
            if let Some(pin_val) = custom_pinned {
                m.insert("pinned".to_string(), JsonValue::Bool(pin_val));
            }
            if !continued_from.is_empty() {
                m.insert("continuedFrom".to_string(), JsonValue::Str(continued_from));
            }
            out.push(JsonValue::Object(m));
        }
    }
    out
}

/// [ZH] 直接从 `agent-session-domain.db` 提取纯 Orca 原生会话的完整历史轮次（供中栏舞台回放仅存于 Orca 库中的对话）
pub fn read_orca_domain_session_turns(base_home: &Path, session_lookup_id: &str) -> Vec<JsonValue> {
    let clean_lookup = session_lookup_id
        .strip_prefix("orca-")
        .unwrap_or(session_lookup_id)
        .trim();
    if clean_lookup.is_empty() {
        return Vec::new();
    }
    let db_path = resolve_orca_app_data_dir(base_home).join("agent-session-domain.db");
    let Some(conn) = SqliteConn::open_query_only(&db_path, 600) else {
        return Vec::new();
    };

    // 支持按 orca session_id 或 adopted_native_id 反查
    let mut resolved_orca_sid = String::new();
    let mut fallback_last_turn: Option<(String, String)> = None;
    if let Some(r_stmt) = Stmt::prepare(
        &conn,
        "SELECT session_id, record_json FROM agent_session_records WHERE session_id = ?1 OR adopted_native_id = ?1 LIMIT 1",
    ) {
        if r_stmt.bind_str(1, clean_lookup) {
            unsafe {
                if sqlite3_step(r_stmt.ptr) == SQLITE_ROW {
                    resolved_orca_sid = r_stmt.col_str(0);
                    if let Ok(rec) = parse_json(&r_stmt.col_str(1)) {
                        if let Some(lt) = rec.get("lastTurn") {
                            let p = lt
                                .get("prompt")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let r = lt
                                .get("reply")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if !p.is_empty() || !r.is_empty() {
                                fallback_last_turn = Some((p, r));
                            }
                        }
                    }
                }
            }
        }
    }
    if resolved_orca_sid.is_empty() {
        resolved_orca_sid = clean_lookup.to_string();
    }

    let mut turns = Vec::new();
    let mut has_payload_json = false;
    let mut has_kind_col = false;
    if let Some(ti_stmt) = Stmt::prepare(&conn, "PRAGMA table_info(\"journal_items\")") {
        unsafe {
            while sqlite3_step(ti_stmt.ptr) == SQLITE_ROW {
                let col_nm = ti_stmt.col_str(1);
                if col_nm == "payload_json" {
                    has_payload_json = true;
                } else if col_nm == "kind" {
                    has_kind_col = true;
                }
            }
        }
    }
    let j_sql = if has_payload_json && has_kind_col {
        "SELECT COALESCE(message_role, ''), COALESCE(CAST(prompt AS TEXT), ''), COALESCE(CAST(assistant_prose AS TEXT), ''), COALESCE(payload_json, ''), COALESCE(kind, '') FROM journal_items WHERE session_id = ?1 AND COALESCE(hidden, 0) = 0 AND COALESCE(subagent_row, 0) = 0 ORDER BY ordinal ASC"
    } else if has_payload_json {
        "SELECT COALESCE(message_role, ''), COALESCE(CAST(prompt AS TEXT), ''), COALESCE(CAST(assistant_prose AS TEXT), ''), COALESCE(payload_json, ''), 'message' FROM journal_items WHERE session_id = ?1 AND COALESCE(hidden, 0) = 0 AND COALESCE(subagent_row, 0) = 0 ORDER BY ordinal ASC"
    } else {
        "SELECT COALESCE(message_role, ''), COALESCE(prompt, ''), COALESCE(assistant_prose, ''), '', 'message' FROM journal_items WHERE session_id = ?1 AND COALESCE(hidden, 0) = 0 AND COALESCE(subagent_row, 0) = 0 ORDER BY ordinal ASC"
    };
    if let Some(j_stmt) = Stmt::prepare(&conn, j_sql) {
        if j_stmt.bind_str(1, &resolved_orca_sid) {
            unsafe {
                while sqlite3_step(j_stmt.ptr) == SQLITE_ROW {
                    let role = j_stmt.col_str(0);
                    let prompt_col = j_stmt.col_str(1);
                    let prose_col = j_stmt.col_str(2);
                    let payload_raw = j_stmt.col_str(3);
                    let kind = j_stmt.col_str(4);
                    if !kind.is_empty() && kind != "message" {
                        continue;
                    }
                    if !payload_raw.trim().is_empty() {
                        if let Ok(pj) = parse_json(&payload_raw) {
                            let mut blocks_txt = Vec::new();
                            if let Some(blocks) = pj
                                .get("body")
                                .and_then(|b| b.get("blocks"))
                                .and_then(|v| v.as_array())
                            {
                                for blk in blocks {
                                    if let Some(t) = blk.get("text").and_then(|v| v.as_str()) {
                                        let ct = t.trim();
                                        if !ct.is_empty() {
                                            blocks_txt.push(ct.to_string());
                                        }
                                    }
                                }
                            } else if let Some(t) = pj.get("text").and_then(|v| v.as_str()) {
                                if !t.trim().is_empty() {
                                    blocks_txt.push(t.trim().to_string());
                                }
                            }
                            let joined = blocks_txt.join("\n\n");
                            if !joined.is_empty() {
                                let eff_role = if role == "user" || prompt_col.trim() == "1" {
                                    "user"
                                } else {
                                    "assistant"
                                };
                                let mut obj = BTreeMap::new();
                                obj.insert("role".to_string(), JsonValue::Str(eff_role.to_string()));
                                obj.insert("body".to_string(), JsonValue::Str(joined));
                                turns.push(JsonValue::Object(obj));
                            }
                        }
                        continue;
                    }
                    let pt = prompt_col.trim();
                    if !pt.is_empty() && pt != "0" && pt != "1" {
                        let mut u = BTreeMap::new();
                        u.insert("role".to_string(), JsonValue::Str("user".to_string()));
                        u.insert("body".to_string(), JsonValue::Str(pt.to_string()));
                        turns.push(JsonValue::Object(u));
                    }
                    let at = prose_col.trim();
                    if !at.is_empty() && at != "0" && at != "1" && role != "user" {
                        let mut a = BTreeMap::new();
                        a.insert("role".to_string(), JsonValue::Str("assistant".to_string()));
                        a.insert("body".to_string(), JsonValue::Str(at.to_string()));
                        turns.push(JsonValue::Object(a));
                    }
                }
            }
        }
    }

    if turns.is_empty() {
        if let Some((p, r)) = fallback_last_turn {
            if !p.is_empty() {
                let mut u = BTreeMap::new();
                u.insert("role".to_string(), JsonValue::Str("user".to_string()));
                u.insert("body".to_string(), JsonValue::Str(p));
                turns.push(JsonValue::Object(u));
            }
            if !r.is_empty() {
                let mut a = BTreeMap::new();
                a.insert("role".to_string(), JsonValue::Str("assistant".to_string()));
                a.insert("body".to_string(), JsonValue::Str(r));
                turns.push(JsonValue::Object(a));
            }
        }
    }

    turns
}

fn is_raw_subagent_placeholder_title(title: &str) -> bool {
    let trimmed = title.trim();
    for prefix in ["Antigravity ", "Claude ", "Codex "] {
        if let Some(hex_part) = trimmed.strip_prefix(prefix) {
            if hex_part.len() == 8 && hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
                return true;
            }
        }
    }
    matches!(
        trimmed,
        "Reply with PONG only."
            | "Reply with the single word PONG."
            | "Reply PONG"
            | "PONG"
    )
}

fn extract_brain_uuid_prefix8_from_path(file_path: &str) -> Option<String> {
    for marker in ["/brain/", "/conversations/"] {
        if let Some(idx) = file_path.find(marker) {
            let after = &file_path[idx + marker.len()..];
            let seg = after.split(['/', '.']).next().unwrap_or("");
            if seg.len() >= 8 && seg.as_bytes()[..8].iter().all(|b| b.is_ascii_hexdigit()) {
                return Some(seg[..8].to_ascii_lowercase());
            }
        }
    }
    None
}

/// [ZH] 事务级对齐 Orca `ai-vault`（`session-search.sqlite` + `session-parse-cache.v10.sqlite`）与 Antigravity `conversation_summaries.db`
pub fn reconcile_ecosystem_databases(payload_json: &str) -> JsonValue {
    let mut stats = BTreeMap::new();
    let Ok(payload) = parse_json(payload_json) else {
        stats.insert("ok".to_string(), JsonValue::Bool(false));
        return JsonValue::Object(stats);
    };

    let Some(base_home_str) = payload.get("baseHome").and_then(|v| v.as_str()) else {
        stats.insert("ok".to_string(), JsonValue::Bool(false));
        return JsonValue::Object(stats);
    };
    let base_home = Path::new(base_home_str);
    let heal_agy = payload
        .get("healAgySummaries")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut subagent_prefixes = BTreeSet::new();
    if let Some(arr) = payload.get("subagentPrefixes").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                if let Some(p8) = safe_ascii_hex_prefix8(s.trim()) {
                    subagent_prefixes.insert(p8);
                }
            }
        }
    }

    // 构建规范项目目录表：按精确路径与末级目录名（用于自动收敛历史搬迁前的旧路径，如 `Desktop/静水流深` -> `Documents/Orca/静水流深`）
    let mut canonical_paths: Vec<String> = Vec::new();
    let mut canonical_by_basename: BTreeMap<String, String> = BTreeMap::new();
    let mut basename_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut agy_project_id_by_path: BTreeMap<String, String> = BTreeMap::new();

    if let Some(projs) = payload.get("projects").and_then(|v| v.as_array()) {
        for p in projs {
            let p_path = p
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim_end_matches('/')
                .to_string();
            if p_path.is_empty() || !Path::new(&p_path).is_dir() {
                continue;
            }
            canonical_paths.push(p_path.clone());
            if let Some(agy_pid) = p.get("agyProjectId").and_then(|v| v.as_str()) {
                if !agy_pid.is_empty()
                    && agy_pid != "outside-of-project"
                    && agy_pid != "default-cli-project"
                {
                    agy_project_id_by_path.insert(p_path.to_ascii_lowercase(), agy_pid.to_string());
                }
            }
            if let Some(base) = Path::new(&p_path).file_name().and_then(|n| n.to_str()) {
                let key = base.to_ascii_lowercase();
                *basename_counts.entry(key.clone()).or_insert(0) += 1;
                canonical_by_basename.insert(key, p_path);
            }
        }
    }

    // 构建权威主会话映射：`exactKey / agy_p8 -> (canonicalProjectPath, cleanTitle)` 以及权威独立会话表
    let mut session_map_by_exact: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut standalone_map_by_exact: BTreeMap<String, String> = BTreeMap::new();
    let mut session_map_by_agy_p8: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut standalone_map_by_agy_p8: BTreeMap<String, String> = BTreeMap::new();
    if let Some(sess_arr) = payload.get("sessions").and_then(|v| v.as_array()) {
        for s in sess_arr {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            if sid.is_empty() {
                continue;
            }
            let harness = s.get("harness").and_then(|v| v.as_str()).unwrap_or("");
            if harness == "antigravity" {
                if let Some(pref8) = safe_ascii_hex_prefix8(sid) {
                    if subagent_prefixes.contains(&pref8) {
                        continue;
                    }
                }
            }
            let exact_low = sid.strip_prefix("orca-").unwrap_or(sid).to_ascii_lowercase();
            let is_standalone = s
                .get("standalone")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let p_path = s
                .get("projectPath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim_end_matches('/')
                .to_string();
            let s_title = s
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if is_standalone
                || p_path.is_empty()
                || is_non_project_container_or_scratch_dir(&p_path, base_home, &canonical_paths)
            {
                standalone_map_by_exact.insert(exact_low, s_title.clone());
                if harness == "antigravity" {
                    if let Some(p8) = safe_ascii_hex_prefix8(sid) {
                        standalone_map_by_agy_p8.insert(p8, s_title);
                    }
                }
            } else {
                session_map_by_exact.insert(exact_low, (p_path.clone(), s_title.clone()));
                if harness == "antigravity" {
                    if let Some(p8) = safe_ascii_hex_prefix8(sid) {
                        session_map_by_agy_p8.insert(p8, (p_path, s_title));
                    }
                }
            }
        }
    }
    if let Some(st_arr) = payload.get("standaloneSessions").and_then(|v| v.as_array()) {
        for s in st_arr {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            if sid.is_empty() {
                continue;
            }
            let harness = s.get("harness").and_then(|v| v.as_str()).unwrap_or("");
            if harness == "antigravity" {
                if let Some(pref8) = safe_ascii_hex_prefix8(sid) {
                    if subagent_prefixes.contains(&pref8) {
                        continue;
                    }
                }
            }
            let exact_low = sid.strip_prefix("orca-").unwrap_or(sid).to_ascii_lowercase();
            if session_map_by_exact.contains_key(&exact_low) {
                continue;
            }
            let s_title = s
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            standalone_map_by_exact.insert(exact_low, s_title.clone());
            if harness == "antigravity" {
                if let Some(p8) = safe_ascii_hex_prefix8(sid) {
                    if !session_map_by_agy_p8.contains_key(&p8) {
                        standalone_map_by_agy_p8.insert(p8, s_title);
                    }
                }
            }
        }
    }

    let remap_legacy_cwd = |old_cwd: &str| -> Option<String> {
        let trimmed = old_cwd.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return None;
        }
        if is_non_project_container_or_scratch_dir(trimmed, base_home, &canonical_paths) {
            return Some(String::new());
        }
        if Path::new(trimmed).is_dir() {
            return None;
        }
        if let Some(base) = Path::new(trimmed).file_name().and_then(|n| n.to_str()) {
            let bkey = base.to_ascii_lowercase();
            if basename_counts.get(&bkey).copied() == Some(1) {
                return canonical_by_basename.get(&bkey).cloned();
            }
        }
        None
    };

    let mut vault_deleted = 0usize;
    let mut vault_updated = 0usize;
    let mut parse_cache_updated = 0usize;
    let mut agy_healed = 0usize;

    let (mut purged_exact_ids, adopted_orca_sids) = load_deleted_and_adopted_session_sets(base_home);
    let mut user_renamed_exact_ids = BTreeSet::new();
    for (ov_key, (ov_title, _, ov_archived)) in load_session_meta_overrides(base_home) {
        let after_colon = ov_key
            .find(':')
            .map(|idx| &ov_key[idx + 1..])
            .unwrap_or(&ov_key);
        let bare_low = after_colon
            .strip_prefix("orca-")
            .unwrap_or(after_colon)
            .to_ascii_lowercase();
        if ov_archived && !bare_low.is_empty() {
            purged_exact_ids.insert(bare_low.clone());
            purged_exact_ids.insert(format!("orca-{}", bare_low));
        } else if ov_title.is_some() && !bare_low.is_empty() {
            user_renamed_exact_ids.insert(bare_low);
        }
    }
    let mut ephemeral_p8 = BTreeSet::new();
    if let Some(eph_arr) = payload.get("ephemeralPrefixes").and_then(|v| v.as_array()) {
        for item in eph_arr {
            if let Some(s) = item.as_str() {
                if let Some(p8) = safe_ascii_hex_prefix8(s.trim()) {
                    ephemeral_p8.insert(p8);
                }
            }
        }
    }

    // 1) 对齐 Orca `ai-vault/session-search.sqlite`
    let vault_dir = resolve_orca_app_data_dir(base_home).join("ai-vault");
    let search_db_path = vault_dir.join("session-search.sqlite");
    if let Some(conn) = SqliteConn::open_read_write(&search_db_path, 600) {
        let mut to_delete_ids: Vec<i64> = Vec::new();
        let mut to_update: Vec<(i64, Option<String>, Option<String>)> = Vec::new();
        let mut seen_agent_sid: BTreeSet<(String, String)> = BTreeSet::new();

        if let Some(sel) = Stmt::prepare(
            &conn,
            "SELECT id, agent, session_id, title, COALESCE(cwd, ''), message_count, COALESCE(file_path, '') FROM sessions ORDER BY updated_at DESC, id DESC",
        ) {
            unsafe {
                while sqlite3_step(sel.ptr) == SQLITE_ROW {
                    let row_id = sel.col_i64(0);
                    let agent = sel.col_str(1);
                    let sid = sel.col_str(2);
                    let cur_title = sel.col_str(3);
                    let cur_cwd = sel.col_str(4);
                    let msg_cnt = sel.col_i64(5);
                    let file_path = sel.col_str(6);

                    let exact_low = sid.strip_prefix("orca-").unwrap_or(&sid).to_ascii_lowercase();
                    let hex_p8 = safe_ascii_hex_prefix8(&sid);
                    let is_agy = agent.to_ascii_lowercase().contains("antigravity");

                    let is_authoritative_known = session_map_by_exact.contains_key(&exact_low)
                        || standalone_map_by_exact.contains_key(&exact_low)
                        || (is_agy
                            && hex_p8
                                .as_ref()
                                .map(|p8| {
                                    session_map_by_agy_p8.contains_key(p8)
                                        || standalone_map_by_agy_p8.contains_key(p8)
                                })
                                .unwrap_or(false));
                    let missing_disk_file = !is_authoritative_known
                        && !file_path.is_empty()
                        && !file_path.contains('#')
                        && !Path::new(&file_path).exists();
                    let is_ephemeral_envelope = cur_title.contains("<prior_conversation_context")
                        || cur_title.starts_with("## Attached Files & Folders")
                        || (cur_title.starts_with("Review the chat transcript at ") && msg_cnt <= 2);

                    let dedup_key = (agent.clone(), sid.clone());
                    let is_purged_or_sub = purged_exact_ids.contains(&exact_low)
                        || (is_agy
                            && hex_p8
                                .as_ref()
                                .map(|p8| subagent_prefixes.contains(p8) || ephemeral_p8.contains(p8))
                                .unwrap_or(false))
                        || missing_disk_file
                        || is_ephemeral_envelope
                        || (cur_cwd.is_empty()
                            && msg_cnt <= 2
                            && is_raw_subagent_placeholder_title(&cur_title));
                    if !seen_agent_sid.insert(dedup_key) || is_purged_or_sub {
                        to_delete_ids.push(row_id);
                        continue;
                    }

                    let auth = session_map_by_exact.get(&exact_low).or_else(|| {
                        if is_agy {
                            hex_p8.as_ref().and_then(|p8| session_map_by_agy_p8.get(p8))
                        } else {
                            None
                        }
                    });
                    let standalone_title = standalone_map_by_exact.get(&exact_low).or_else(|| {
                        if is_agy {
                            hex_p8.as_ref().and_then(|p8| standalone_map_by_agy_p8.get(p8))
                        } else {
                            None
                        }
                    });
                    let mut next_cwd: Option<String> = None;
                    if let Some((auth_path, _)) = auth {
                        if !auth_path.is_empty()
                            && !is_non_project_container_or_scratch_dir(
                                auth_path,
                                base_home,
                                &canonical_paths,
                            )
                            && Path::new(auth_path).is_dir()
                            && cur_cwd.trim_end_matches('/') != auth_path
                        {
                            next_cwd = Some(auth_path.clone());
                        }
                    } else if standalone_title.is_some() {
                        if !cur_cwd.trim().is_empty() {
                            next_cwd = Some(String::new());
                        }
                    }
                    if next_cwd.is_none() && !cur_cwd.is_empty() {
                        if let Some(remapped) = remap_legacy_cwd(&cur_cwd) {
                            if remapped != cur_cwd.trim_end_matches('/') {
                                next_cwd = Some(remapped);
                            }
                        }
                    }

                    let mut next_title: Option<String> = None;
                    let has_explicit_rename = user_renamed_exact_ids.contains(&exact_low);
                    let looks_polluted = cur_title.trim().is_empty()
                        || cur_title.starts_with("# Conversation Context")
                        || cur_title.starts_with("# Parallel Demand Context")
                        || cur_title.starts_with("# [4D Session Continuation]")
                        || cur_title.starts_with("## Attached Files & Folders")
                        || cur_title.starts_with("<USER_REQUEST>");
                    if has_explicit_rename || looks_polluted {
                        if let Some((_, auth_title)) = auth {
                            if !auth_title.is_empty() && auth_title != &cur_title {
                                next_title = Some(auth_title.clone());
                            }
                        } else if let Some(st_ttl) = standalone_title {
                            if !st_ttl.is_empty() && st_ttl != &cur_title {
                                next_title = Some(st_ttl.clone());
                            }
                        }
                        if next_title.is_none() && looks_polluted {
                            let (cleaned, _) = extract_clean_human_title(&cur_title);
                            if !cleaned.is_empty() && cleaned != cur_title {
                                next_title = Some(cleaned);
                            }
                        }
                    }

                    if next_cwd.is_some() || next_title.is_some() {
                        to_update.push((row_id, next_cwd, next_title));
                    }
                }
            }
        }

        if (!to_delete_ids.is_empty() || !to_update.is_empty()) && conn.exec("BEGIN IMMEDIATE;") {
            if let Some(del_mfts) = Stmt::prepare(
                &conn,
                "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row_id = ?1)",
            ) {
                for rid in &to_delete_ids {
                    let _ = del_mfts.bind_i64(1, *rid) && del_mfts.step_done();
                }
            }
            if let Some(del_msg) = Stmt::prepare(&conn, "DELETE FROM messages WHERE session_row_id = ?1") {
                for rid in &to_delete_ids {
                    let _ = del_msg.bind_i64(1, *rid) && del_msg.step_done();
                }
            }
            if let Some(del_files) = Stmt::prepare(&conn, "DELETE FROM files WHERE session_row_id = ?1") {
                for rid in &to_delete_ids {
                    let _ = del_files.bind_i64(1, *rid) && del_files.step_done();
                }
            }
            if let Some(del_stmt) = Stmt::prepare(&conn, "DELETE FROM sessions WHERE id = ?1") {
                for rid in &to_delete_ids {
                    if del_stmt.bind_i64(1, *rid) && del_stmt.step_done() {
                        vault_deleted += conn.changes();
                    }
                }
            }
            if let Some(upd_cwd_stmt) =
                Stmt::prepare(&conn, "UPDATE sessions SET cwd = ?1, cwd_key = ?1 WHERE id = ?2")
            {
                for (rid, n_cwd, _) in &to_update {
                    if let Some(c) = n_cwd {
                        if upd_cwd_stmt.bind_str(1, c)
                            && upd_cwd_stmt.bind_i64(2, *rid)
                            && upd_cwd_stmt.step_done()
                        {
                            vault_updated += conn.changes();
                        }
                    }
                }
            }
            if let Some(upd_ttl_stmt) =
                Stmt::prepare(&conn, "UPDATE sessions SET title = ?1 WHERE id = ?2")
            {
                for (rid, _, n_ttl) in &to_update {
                    if let Some(t) = n_ttl {
                        if upd_ttl_stmt.bind_str(1, t)
                            && upd_ttl_stmt.bind_i64(2, *rid)
                            && upd_ttl_stmt.step_done()
                        {
                            vault_updated += conn.changes();
                        }
                    }
                }
            }
            if vault_deleted > 0 || vault_updated > 0 {
                let _ = conn.exec(
                    "INSERT INTO meta(key, value) VALUES ('index_generation', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);",
                );
            }
            let _ = conn.exec("COMMIT;");
        }
    }

    // 2) 同步修正 `ai-vault/session-parse-cache.v10.sqlite`：
    let parse_cache_path = vault_dir.join("session-parse-cache.v10.sqlite");
    if let Some(pconn) = SqliteConn::open_read_write(&parse_cache_path, 500) {
        let mut row_patches: Vec<(String, i64, String)> = Vec::new();
        let mut scope_patches: Vec<(String, String)> = Vec::new();
        let mut scope_deletes: Vec<String> = Vec::new();
        let mut cache_null_tombstones: Vec<String> = Vec::new();
        let mut dead_row_deletes: Vec<String> = Vec::new();

        let mut live_primary_agy_p8: BTreeSet<String> = BTreeSet::new();
        let mut live_native_agy_p8: BTreeSet<String> = BTreeSet::new();
        if let Some(pscan) = Stmt::prepare(&pconn, "SELECT path FROM rows WHERE session != 'null'") {
            unsafe {
                while sqlite3_step(pscan.ptr) == SQLITE_ROW {
                    let p = pscan.col_str(0);
                    if !p.contains('#') && Path::new(&p).exists() {
                        if let Some(p8) = extract_brain_uuid_prefix8_from_path(&p) {
                            live_native_agy_p8.insert(p8.clone());
                            if p.contains("/.gemini/antigravity/brain/") {
                                live_primary_agy_p8.insert(p8);
                            }
                        }
                    }
                }
            }
        }

        if let Some(rsel) = Stmt::prepare(&pconn, "SELECT path, mtime_ms, session FROM rows") {
            unsafe {
                while sqlite3_step(rsel.ptr) == SQLITE_ROW {
                    let r_path = rsel.col_str(0);
                    let r_mtime = rsel.col_i64(1);
                    let r_json = rsel.col_str(2);
                    if !r_path.contains('#') && !Path::new(&r_path).exists() {
                        dead_row_deletes.push(r_path.clone());
                        scope_deletes.push(r_path);
                        continue;
                    }
                    if r_json.trim() == "null" {
                        continue;
                    }
                    if let Some(idx) = r_path.find("#orca-journal:") {
                        let j_sid = &r_path[idx + "#orca-journal:".len()..];
                        let j_low = j_sid.to_ascii_lowercase();
                        if purged_exact_ids.contains(&j_low) || adopted_orca_sids.contains(j_sid) {
                            cache_null_tombstones.push(r_path.clone());
                            scope_deletes.push(r_path);
                            continue;
                        }
                    }
                    let path_pref8 = extract_brain_uuid_prefix8_from_path(&r_path).unwrap_or_default();
                    if !path_pref8.is_empty()
                        && (subagent_prefixes.contains(&path_pref8)
                            || ephemeral_p8.contains(&path_pref8)
                            || (r_path.contains("/.gemini/antigravity-ide/brain/")
                                && live_primary_agy_p8.contains(&path_pref8)))
                    {
                        cache_null_tombstones.push(r_path.clone());
                        scope_deletes.push(r_path);
                        continue;
                    }
                    let Ok(mut parsed) = parse_json(&r_json) else {
                        continue;
                    };
                    if matches!(parsed, JsonValue::Null) {
                        continue;
                    }
                    let sid = parsed
                        .get("sessionId")
                        .or_else(|| parsed.get("session_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let exact_low = sid.strip_prefix("orca-").unwrap_or(&sid).to_ascii_lowercase();
                    let hex_p8 = safe_ascii_hex_prefix8(&sid).or_else(|| {
                        if !path_pref8.is_empty() {
                            Some(path_pref8.clone())
                        } else {
                            None
                        }
                    });
                    let cur_cwd = parsed
                        .get("cwd")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let cur_title = parsed
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if (!exact_low.is_empty() && purged_exact_ids.contains(&exact_low))
                        || hex_p8
                            .as_ref()
                            .map(|p8| subagent_prefixes.contains(p8) || ephemeral_p8.contains(p8))
                            .unwrap_or(false)
                        || is_raw_subagent_placeholder_title(&cur_title)
                        || cur_title.contains("<prior_conversation_context")
                        || cur_title.starts_with("## Attached Files & Folders")
                        || cur_title.starts_with("Review the chat transcript at ")
                    {
                        cache_null_tombstones.push(r_path.clone());
                        scope_deletes.push(r_path);
                        continue;
                    }
                    let _ = &live_native_agy_p8;
                    let auth = if !exact_low.is_empty() {
                        session_map_by_exact.get(&exact_low)
                    } else {
                        None
                    }
                    .or_else(|| {
                        if !path_pref8.is_empty() {
                            session_map_by_agy_p8.get(&path_pref8)
                        } else {
                            None
                        }
                    });
                    let standalone_title = if !exact_low.is_empty() {
                        standalone_map_by_exact.get(&exact_low)
                    } else {
                        None
                    }
                    .or_else(|| {
                        if !path_pref8.is_empty() {
                            standalone_map_by_agy_p8.get(&path_pref8)
                        } else {
                            None
                        }
                    });

                    let mut mutated = false;
                    if let JsonValue::Object(ref mut obj) = parsed {
                        let target_cwd = if let Some((ap, _)) = auth {
                            if !ap.is_empty()
                                && !is_non_project_container_or_scratch_dir(
                                    ap,
                                    base_home,
                                    &canonical_paths,
                                )
                                && Path::new(ap).is_dir()
                            {
                                Some(ap.clone())
                            } else {
                                Some(String::new())
                            }
                        } else if standalone_title.is_some() {
                            Some(String::new())
                        } else {
                            remap_legacy_cwd(&cur_cwd)
                        };
                        if let Some(nc) = target_cwd {
                            if nc.is_empty() {
                                scope_deletes.push(r_path.clone());
                                if !cur_cwd.trim().is_empty() {
                                    obj.insert("cwd".to_string(), JsonValue::Null);
                                    if obj.contains_key("cwdKey") {
                                        obj.insert("cwdKey".to_string(), JsonValue::Null);
                                    }
                                    mutated = true;
                                }
                            } else {
                                scope_patches.push((r_path.clone(), nc.clone()));
                                if nc != cur_cwd.trim_end_matches('/') {
                                    obj.insert("cwd".to_string(), JsonValue::Str(nc.clone()));
                                    if obj.contains_key("cwdKey") {
                                        obj.insert("cwdKey".to_string(), JsonValue::Str(nc));
                                    }
                                    mutated = true;
                                }
                            }
                        }
                        let polluted = cur_title.trim().is_empty()
                            || cur_title.starts_with("# Conversation Context")
                            || cur_title.starts_with("# Parallel Demand Context")
                            || cur_title.starts_with("# [4D Session Continuation]");
                        if polluted {
                            if let Some((_, at)) = auth {
                                if !at.is_empty() && at != &cur_title {
                                    obj.insert("title".to_string(), JsonValue::Str(at.clone()));
                                    mutated = true;
                                }
                            } else if let Some(st_ttl) = standalone_title {
                                if !st_ttl.is_empty() && st_ttl != &cur_title {
                                    obj.insert("title".to_string(), JsonValue::Str(st_ttl.clone()));
                                    mutated = true;
                                }
                            } else {
                                let (cleaned, _) = extract_clean_human_title(&cur_title);
                                if !cleaned.is_empty() && cleaned != cur_title {
                                    obj.insert("title".to_string(), JsonValue::Str(cleaned));
                                    mutated = true;
                                }
                            }
                        }
                    }
                    if mutated {
                        row_patches.push((r_path, r_mtime, parsed.to_json_string()));
                    }
                }
            }
        }

        if let Some(ssel) = Stmt::prepare(&pconn, "SELECT path, COALESCE(cwd, '') FROM scope_cwds")
        {
            unsafe {
                while sqlite3_step(ssel.ptr) == SQLITE_ROW {
                    let s_path = ssel.col_str(0);
                    let s_cwd = ssel.col_str(1);
                    let p8_opt = extract_brain_uuid_prefix8_from_path(&s_path);
                    let is_standalone_scope = p8_opt
                        .as_ref()
                        .map(|p8| standalone_map_by_agy_p8.contains_key(p8))
                        .unwrap_or(false);
                    if is_standalone_scope {
                        scope_deletes.push(s_path);
                        continue;
                    }
                    let auth_cwd = p8_opt
                        .and_then(|p8| session_map_by_agy_p8.get(&p8))
                        .and_then(|(ap, _)| {
                            if !ap.is_empty()
                                && !is_non_project_container_or_scratch_dir(
                                    ap,
                                    base_home,
                                    &canonical_paths,
                                )
                                && Path::new(ap).is_dir()
                            {
                                Some(ap.clone())
                            } else {
                                None
                            }
                        });
                    let target = auth_cwd.or_else(|| remap_legacy_cwd(&s_cwd));
                    if let Some(nc) = target {
                        if nc.is_empty() {
                            scope_deletes.push(s_path);
                        } else if nc != s_cwd.trim_end_matches('/') {
                            scope_patches.push((s_path, nc));
                        }
                    }
                }
            }
        }

        if (!dead_row_deletes.is_empty()
            || !cache_null_tombstones.is_empty()
            || !row_patches.is_empty()
            || !scope_patches.is_empty()
            || !scope_deletes.is_empty())
            && pconn.exec("BEGIN IMMEDIATE;")
        {
            if let Some(ddel) = Stmt::prepare(&pconn, "DELETE FROM rows WHERE path = ?1") {
                for p in &dead_row_deletes {
                    if ddel.bind_str(1, p) && ddel.step_done() {
                        parse_cache_updated += pconn.changes();
                    }
                }
            }
            if let Some(ctomb) =
                Stmt::prepare(&pconn, "UPDATE rows SET session = 'null' WHERE path = ?1")
            {
                for p in &cache_null_tombstones {
                    if ctomb.bind_str(1, p) && ctomb.step_done() {
                        parse_cache_updated += pconn.changes();
                    }
                }
            }
            if let Some(rupd) =
                Stmt::prepare(&pconn, "UPDATE rows SET session = ?1 WHERE path = ?2 AND mtime_ms = ?3")
            {
                for (p, mt, j) in &row_patches {
                    if rupd.bind_str(1, j)
                        && rupd.bind_str(2, p)
                        && rupd.bind_i64(3, *mt)
                        && rupd.step_done()
                    {
                        parse_cache_updated += pconn.changes();
                    }
                }
            }
            if let Some(sdel) = Stmt::prepare(&pconn, "DELETE FROM scope_cwds WHERE path = ?1") {
                for p in &scope_deletes {
                    if sdel.bind_str(1, p) && sdel.step_done() {
                        parse_cache_updated += pconn.changes();
                    }
                }
            }
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let plat_str = std::env::consts::OS;
            if let Some(supd) = Stmt::prepare(
                &pconn,
                "INSERT INTO scope_cwds(path, mtime_ms, size_bytes, platform, sidecar, cwd, seen_at) VALUES (?1, ?2, ?3, ?4, '\"none\"', ?5, ?6) ON CONFLICT(path) DO UPDATE SET cwd = excluded.cwd, seen_at = excluded.seen_at",
            ) {
                for (p, nc) in &scope_patches {
                    let (mt_ms, sz_b) = std::fs::metadata(p)
                        .ok()
                        .map(|m| {
                            let mt = m
                                .modified()
                                .ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_millis() as i64)
                                .unwrap_or(now_ms);
                            (mt, m.len() as i64)
                        })
                        .unwrap_or((now_ms, 0));
                    if supd.bind_str(1, p)
                        && supd.bind_i64(2, mt_ms)
                        && supd.bind_i64(3, sz_b)
                        && supd.bind_str(4, plat_str)
                        && supd.bind_str(5, nc)
                        && supd.bind_i64(6, now_ms)
                        && supd.step_done()
                    {
                        parse_cache_updated += pconn.changes();
                    }
                }
            }
            let _ = pconn.exec("COMMIT;");
        }
    }

    // 3) 可选同步净化 Antigravity `conversation_summaries.db`（使 VS Code 原生 Antigravity 面板与 Orca 双端彻底消灭 `# Conversation Context...` 独立散落卡片）
    if heal_agy {
        let agy_db_path = base_home
            .join(".gemini")
            .join("antigravity")
            .join("conversation_summaries.db");
        if let Some(aconn) = SqliteConn::open_read_write(&agy_db_path, 500) {
            // 先扫描已有真实 project_id -> workspace_uris 对应表
            if let Some(psel) = Stmt::prepare(
                &aconn,
                "SELECT project_id, workspace_uris FROM conversation_summaries WHERE nesting_depth = 0 AND project_id != '' AND project_id != 'outside-of-project' AND project_id != 'default-cli-project'",
            ) {
                unsafe {
                    while sqlite3_step(psel.ptr) == SQLITE_ROW {
                        let pid = psel.col_str(0);
                        let ws_raw = psel.col_str(1);
                        if let Ok(JsonValue::Array(uris)) = parse_json(&ws_raw) {
                            if let Some(first_u) = uris.first().and_then(|v| v.as_str()) {
                                let fs_p = decode_percent_uri_path(
                                    first_u.strip_prefix("file://").unwrap_or(first_u),
                                )
                                .trim_end_matches('/')
                                .to_ascii_lowercase();
                                if !fs_p.is_empty() && !fs_p.contains("/.multi-harness-hub/") {
                                    agy_project_id_by_path.entry(fs_p).or_insert(pid);
                                }
                            }
                        }
                    }
                }
            }

            let mut agy_deletes: Vec<String> = Vec::new();
            let mut agy_updates: Vec<(String, Option<String>, Option<String>)> = Vec::new();

            if let Some(asel) = Stmt::prepare(
                &aconn,
                "SELECT conversation_id, title, preview, project_id, workspace_uris, step_count FROM conversation_summaries WHERE nesting_depth = 0",
            ) {
                unsafe {
                    while sqlite3_step(asel.ptr) == SQLITE_ROW {
                        let cid = asel.col_str(0);
                        let title = asel.col_str(1);
                        let preview = asel.col_str(2);
                        let pid = asel.col_str(3);
                        let ws_raw = asel.col_str(4);
                        let steps = asel.col_i64(5);

                        if steps == 0
                            && title.trim().is_empty()
                            && preview.trim().is_empty()
                            && pid == "default-cli-project"
                        {
                            agy_deletes.push(cid);
                            continue;
                        }

                        let exact_low = cid.to_ascii_lowercase();
                        let auth = session_map_by_exact.get(&exact_low).or_else(|| {
                            safe_ascii_hex_prefix8(&cid)
                                .and_then(|p8| session_map_by_agy_p8.get(&p8))
                        });

                        let mut next_title: Option<String> = None;
                        let candidate = if !title.trim().is_empty() {
                            title.trim()
                        } else {
                            preview.trim()
                        };
                        if candidate.is_empty()
                            || candidate.starts_with("# Conversation Context")
                            || candidate.starts_with("# Parallel Demand Context")
                            || candidate.starts_with("# [4D Session Continuation]")
                        {
                            if let Some((_, at)) = auth {
                                if !at.is_empty()
                                    && !at.starts_with("# Conversation Context")
                                    && at != title.trim()
                                {
                                    next_title = Some(at.clone());
                                }
                            }
                        }

                        let mut next_pid: Option<String> = None;
                        if pid == "default-cli-project" || pid.is_empty() {
                            let mut ws_path_lower = String::new();
                            if let Ok(JsonValue::Array(uris)) = parse_json(&ws_raw) {
                                if let Some(u) = uris.first().and_then(|v| v.as_str()) {
                                    ws_path_lower = decode_percent_uri_path(
                                        u.strip_prefix("file://").unwrap_or(u),
                                    )
                                    .trim_end_matches('/')
                                    .to_ascii_lowercase();
                                }
                            }
                            if ws_path_lower.is_empty() {
                                if let Some((ap, _)) = auth {
                                    ws_path_lower = ap.to_ascii_lowercase();
                                }
                            }
                            if !ws_path_lower.is_empty() {
                                if let Some(real_pid) = agy_project_id_by_path.get(&ws_path_lower) {
                                    next_pid = Some(real_pid.clone());
                                }
                            }
                        }

                        if next_title.is_some() || next_pid.is_some() {
                            agy_updates.push((cid, next_title, next_pid));
                        }
                    }
                }
            }

            if (!agy_deletes.is_empty() || !agy_updates.is_empty()) && aconn.exec("BEGIN IMMEDIATE;")
            {
                if let Some(adel) = Stmt::prepare(
                    &aconn,
                    "DELETE FROM conversation_summaries WHERE conversation_id = ?1",
                ) {
                    for cid in &agy_deletes {
                        if adel.bind_str(1, cid) && adel.step_done() {
                            agy_healed += aconn.changes();
                        }
                    }
                }
                if let Some(at_upd) = Stmt::prepare(
                    &aconn,
                    "UPDATE conversation_summaries SET title = ?1, preview = ?1 WHERE conversation_id = ?2",
                ) {
                    for (cid, n_ttl, _) in &agy_updates {
                        if let Some(t) = n_ttl {
                            if at_upd.bind_str(1, t)
                                && at_upd.bind_str(2, cid)
                                && at_upd.step_done()
                            {
                                agy_healed += aconn.changes();
                            }
                        }
                    }
                }
                if let Some(ap_upd) = Stmt::prepare(
                    &aconn,
                    "UPDATE conversation_summaries SET project_id = ?1 WHERE conversation_id = ?2",
                ) {
                    for (cid, _, n_pid) in &agy_updates {
                        if let Some(p) = n_pid {
                            if ap_upd.bind_str(1, p)
                                && ap_upd.bind_str(2, cid)
                                && ap_upd.step_done()
                            {
                                agy_healed += aconn.changes();
                            }
                        }
                    }
                }
                let _ = aconn.exec("COMMIT;");
            }
        }
    }

    stats.insert("ok".to_string(), JsonValue::Bool(true));
    stats.insert(
        "vaultDeleted".to_string(),
        JsonValue::Number(vault_deleted as f64),
    );
    stats.insert(
        "vaultUpdated".to_string(),
        JsonValue::Number(vault_updated as f64),
    );
    stats.insert(
        "parseCacheUpdated".to_string(),
        JsonValue::Number(parse_cache_updated as f64),
    );
    stats.insert(
        "agyHealed".to_string(),
        JsonValue::Number(agy_healed as f64),
    );
    JsonValue::Object(stats)
}

fn decode_percent_uri_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = hex_val(bytes[i + 1]);
            let h2 = hex_val(bytes[i + 2]);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push((a << 4) | b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
