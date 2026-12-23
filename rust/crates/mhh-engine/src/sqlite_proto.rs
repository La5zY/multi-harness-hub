//! [ZH] 原生只读 `libsqlite3` C FFI 与 Antigravity 2.0 `steps.step_payload` Wire-Level Protobuf 零子进程解码器
//! [EN] Direct read-only `libsqlite3` C FFI & Antigravity 2.0 `steps.step_payload` wire-level Protobuf decoder (zero child processes).

use std::collections::BTreeMap;
use std::ffi::CString;
use std::os::raw::{c_char, c_int, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use crate::json::JsonValue;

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
    fn sqlite3_step(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_column_int64(stmt: *mut Sqlite3Stmt, iCol: c_int) -> i64;
    fn sqlite3_column_blob(stmt: *mut Sqlite3Stmt, iCol: c_int) -> *const c_void;
    fn sqlite3_column_text(stmt: *mut Sqlite3Stmt, iCol: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut Sqlite3Stmt, iCol: c_int) -> c_int;
    fn sqlite3_finalize(stmt: *mut Sqlite3Stmt) -> c_int;
    fn sqlite3_close_v2(db: *mut Sqlite3) -> c_int;
}

struct ReadOnlyDb {
    ptr: *mut Sqlite3,
}

impl ReadOnlyDb {
    fn open(path: &Path, busy_ms: c_int) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        unsafe {
            let mut db: *mut Sqlite3 = std::ptr::null_mut();
            // WAL 模式数据库在 `-shm` 尚未落盘时，SQLITE_OPEN_READONLY 会因无法映射共享内存索引返回 SQLITE_CANTOPEN；
            // 优先以 READWRITE 打开并立即执行 `PRAGMA query_only = ON` 锁死只读，无写权限目录自动回退 READONLY。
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
}

impl Drop for ReadOnlyDb {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                let _ = sqlite3_close_v2(self.ptr);
            }
        }
    }
}

struct StmtGuard {
    ptr: *mut Sqlite3Stmt,
}

impl StmtGuard {
    fn prepare(db: &ReadOnlyDb, sql: &str) -> Option<Self> {
        let c_sql = CString::new(sql).ok()?;
        unsafe {
            let mut stmt: *mut Sqlite3Stmt = std::ptr::null_mut();
            let rc = sqlite3_prepare_v2(
                db.ptr,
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

    fn col_str(&self, idx: c_int) -> String {
        unsafe {
            let ptr = sqlite3_column_text(self.ptr, idx);
            let len = sqlite3_column_bytes(self.ptr, idx);
            if ptr.is_null() || len <= 0 {
                return String::new();
            }
            let slice = std::slice::from_raw_parts(ptr, len as usize);
            String::from_utf8_lossy(slice).into_owned()
        }
    }
}

impl Drop for StmtGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                let _ = sqlite3_finalize(self.ptr);
            }
        }
    }
}

/// [ZH] 直接从 `conversation_summaries.db` 提取 `nesting_depth > 0 OR killed = 1` 的子代理 8 位前缀（零 `sqlite3` 子进程）
pub fn collect_subagent_prefixes_from_summaries_db(db_path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Some(db) = ReadOnlyDb::open(db_path, 400) else {
        return out;
    };
    let Some(stmt) = StmtGuard::prepare(
        &db,
        "SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0 OR killed = 1",
    ) else {
        return out;
    };
    unsafe {
        while sqlite3_step(stmt.ptr) == SQLITE_ROW {
            let txt_ptr = sqlite3_column_text(stmt.ptr, 0);
            let len = sqlite3_column_bytes(stmt.ptr, 0);
            if !txt_ptr.is_null() && len >= 8 {
                let slice = std::slice::from_raw_parts(txt_ptr, len as usize);
                if let Ok(s) = std::str::from_utf8(slice) {
                    let trimmed = s.trim();
                    if trimmed.len() >= 8
                        && trimmed.is_char_boundary(8)
                        && trimmed.as_bytes()[..8].iter().all(|b| b.is_ascii_hexdigit())
                    {
                        out.push(trimmed[..8].to_ascii_lowercase());
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
enum ProtoField<'a> {
    Varint { field_no: u32, val: u64 },
    Bytes { field_no: u32, data: &'a [u8] },
}

fn read_varint(buf: &[u8], mut offset: usize) -> Option<(u64, usize)> {
    let mut val: u64 = 0;
    let mut shift: u32 = 0;
    while offset < buf.len() && shift <= 63 {
        let byte = buf[offset];
        offset += 1;
        val |= ((byte & 0x7f) as u64) << shift;
        if (byte & 0x80) == 0 {
            return Some((val, offset));
        }
        shift += 7;
    }
    None
}

fn parse_proto_fields(buf: &[u8]) -> Vec<ProtoField<'_>> {
    let mut fields = Vec::new();
    let mut offset = 0usize;
    while offset < buf.len() {
        let Some((tag, next_off)) = read_varint(buf, offset) else {
            break;
        };
        if tag == 0 {
            break;
        }
        offset = next_off;
        let field_no = (tag >> 3) as u32;
        let wire_type = (tag & 0x07) as u32;
        if field_no == 0 {
            break;
        }
        match wire_type {
            0 => {
                let Some((v, nx)) = read_varint(buf, offset) else {
                    break;
                };
                offset = nx;
                fields.push(ProtoField::Varint { field_no, val: v });
            }
            1 => {
                if offset + 8 > buf.len() {
                    break;
                }
                offset += 8;
            }
            2 => {
                let Some((len_u64, nx)) = read_varint(buf, offset) else {
                    break;
                };
                let len = len_u64 as usize;
                if nx.saturating_add(len) > buf.len() {
                    break;
                }
                fields.push(ProtoField::Bytes {
                    field_no,
                    data: &buf[nx..nx + len],
                });
                offset = nx + len;
            }
            5 => {
                if offset + 4 > buf.len() {
                    break;
                }
                offset += 4;
            }
            _ => break,
        }
    }
    fields
}

/// [ZH] Howard Hinnant 无损公历算法：将 Unix 毫秒时间戳格式化为标准 ISO-8601 `YYYY-MM-DDTHH:MM:SS.mmmZ`
pub fn format_unix_ms_iso8601(ms: i64) -> String {
    let sec_total = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = sec_total.div_euclid(86_400);
    let sod = sec_total.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

pub fn decode_proto_timestamp_iso(meta_bytes: &[u8]) -> String {
    for mf in parse_proto_fields(meta_bytes) {
        if let ProtoField::Bytes { field_no: 1, data } = mf {
            let mut sec: u64 = 0;
            let mut nanos: u64 = 0;
            for tf in parse_proto_fields(data) {
                if let ProtoField::Varint { field_no, val } = tf {
                    if field_no == 1 {
                        sec = val;
                    } else if field_no == 2 {
                        nanos = val;
                    }
                }
            }
            if sec > 946_684_800 && sec < 4_102_444_800 {
                let ms = (sec as i64) * 1000 + ((nanos / 1_000_000) as i64);
                return format_unix_ms_iso8601(ms);
            }
        }
    }
    String::new()
}

fn encode_base64_standard(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push('=');
    }
    out
}

/// [ZH] 原生零子进程解码单帧 Antigravity Protobuf Step BLOB（精确匹配 `step_type` 14 用户帧+媒体附件与 15 助手思维链/工具/回复帧）
pub fn decode_single_agy_step_blob(step_type: i64, blob: &[u8]) -> Option<JsonValue> {
    if blob.is_empty() {
        return None;
    }
    let top_fields = parse_proto_fields(blob);
    let mut step_ts = String::new();
    for f in &top_fields {
        if let ProtoField::Bytes { field_no: 5, data } = f {
            if step_ts.is_empty() {
                step_ts = decode_proto_timestamp_iso(data);
            }
        }
    }

    if step_type == 14 {
        let mut raw_user = String::new();
        let mut media_items: Vec<JsonValue> = Vec::new();
        for f in &top_fields {
            if let ProtoField::Bytes { field_no: 19, data } = f {
                let mut fallback_chunk = String::new();
                for uf in parse_proto_fields(data) {
                    match uf {
                        ProtoField::Bytes {
                            field_no: 2,
                            data: ubytes,
                        } if raw_user.is_empty() && !ubytes.is_empty() => {
                            raw_user = String::from_utf8_lossy(ubytes).into_owned();
                        }
                        ProtoField::Bytes {
                            field_no: 1,
                            data: cbytes,
                        } if fallback_chunk.is_empty() && !cbytes.is_empty() => {
                            for cf in parse_proto_fields(cbytes) {
                                if let ProtoField::Bytes {
                                    field_no: 1,
                                    data: inner,
                                } = cf
                                {
                                    if !inner.is_empty() {
                                        fallback_chunk = String::from_utf8_lossy(inner).into_owned();
                                        break;
                                    }
                                }
                            }
                        }
                        ProtoField::Bytes {
                            field_no: 9,
                            data: mbytes,
                        } if !mbytes.is_empty() && media_items.len() < 24 => {
                            let mut mime_type = String::new();
                            let mut file_name = String::new();
                            let mut uri = String::new();
                            let mut inline_thumb: Option<&[u8]> = None;
                            for mf in parse_proto_fields(mbytes) {
                                match mf {
                                    ProtoField::Bytes { field_no: 1, data: b } if !b.is_empty() => {
                                        mime_type = String::from_utf8_lossy(b).trim().to_string();
                                    }
                                    ProtoField::Bytes { field_no: 4, data: b } if !b.is_empty() => {
                                        file_name = String::from_utf8_lossy(b).trim().to_string();
                                    }
                                    ProtoField::Bytes { field_no: 5, data: b } if !b.is_empty() => {
                                        uri = String::from_utf8_lossy(b).trim().to_string();
                                    }
                                    ProtoField::Bytes { field_no: 6, data: b }
                                        if !b.is_empty() && b.len() <= 512 * 1024 =>
                                    {
                                        inline_thumb = Some(b);
                                    }
                                    _ => {}
                                }
                            }
                            let clean_path = uri
                                .strip_prefix("file://")
                                .unwrap_or(&uri)
                                .trim()
                                .to_string();
                            if !clean_path.is_empty() || inline_thumb.is_some() {
                                let mut m_obj = BTreeMap::new();
                                let eff_mime = if mime_type.is_empty() {
                                    "image/png".to_string()
                                } else {
                                    mime_type
                                };
                                let eff_name = if !file_name.is_empty() {
                                    file_name
                                } else if !clean_path.is_empty() {
                                    Path::new(&clean_path)
                                        .file_name()
                                        .and_then(|n| n.to_str())
                                        .unwrap_or("attachment")
                                        .to_string()
                                } else {
                                    "image.png".to_string()
                                };
                                m_obj.insert("name".to_string(), JsonValue::Str(eff_name));
                                m_obj.insert("mimeType".to_string(), JsonValue::Str(eff_mime.clone()));
                                if !clean_path.is_empty() {
                                    m_obj.insert("path".to_string(), JsonValue::Str(clean_path));
                                }
                                if let Some(tb) = inline_thumb {
                                    let data_url = format!(
                                        "data:{};base64,{}",
                                        eff_mime,
                                        encode_base64_standard(tb)
                                    );
                                    m_obj.insert("dataUrl".to_string(), JsonValue::Str(data_url));
                                }
                                media_items.push(JsonValue::Object(m_obj));
                            }
                        }
                        _ => {}
                    }
                }
                if raw_user.is_empty() && !fallback_chunk.is_empty() {
                    raw_user = fallback_chunk;
                }
            }
        }
        if raw_user.is_empty() && media_items.is_empty() {
            return None;
        }
        let mut obj = BTreeMap::new();
        obj.insert("stepType".to_string(), JsonValue::Number(14.0));
        obj.insert("timestamp".to_string(), JsonValue::Str(step_ts));
        obj.insert("rawUser".to_string(), JsonValue::Str(raw_user));
        if !media_items.is_empty() {
            obj.insert("media".to_string(), JsonValue::Array(media_items));
        }
        return Some(JsonValue::Object(obj));
    }

    if step_type == 15 {
        let mut thoughts = Vec::new();
        let mut tools = Vec::new();
        let mut raw_reply = String::new();
        let mut fallback_reply = String::new();

        for f in &top_fields {
            if let ProtoField::Bytes { field_no: 20, data } = f {
                for pf in parse_proto_fields(data) {
                    match pf {
                        ProtoField::Bytes {
                            field_no: 3,
                            data: tbytes,
                        } if !tbytes.is_empty() => {
                            thoughts.push(JsonValue::Str(
                                String::from_utf8_lossy(tbytes).into_owned(),
                            ));
                        }
                        ProtoField::Bytes {
                            field_no: 7,
                            data: cbytes,
                        } if !cbytes.is_empty() => {
                            let mut tool_name = String::new();
                            let mut tool_args = String::new();
                            for tf in parse_proto_fields(cbytes) {
                                if let ProtoField::Bytes {
                                    field_no: 2,
                                    data: nb,
                                } = tf
                                {
                                    tool_name = String::from_utf8_lossy(nb).into_owned();
                                } else if let ProtoField::Bytes {
                                    field_no: 3,
                                    data: ab,
                                } = tf
                                {
                                    tool_args = String::from_utf8_lossy(ab).into_owned();
                                }
                            }
                            if !tool_name.is_empty() {
                                let mut tm = BTreeMap::new();
                                tm.insert("name".to_string(), JsonValue::Str(tool_name));
                                tm.insert("arguments".to_string(), JsonValue::Str(tool_args));
                                tools.push(JsonValue::Object(tm));
                            }
                        }
                        ProtoField::Bytes {
                            field_no: 8,
                            data: rbytes,
                        } if !rbytes.is_empty() => {
                            raw_reply = String::from_utf8_lossy(rbytes).into_owned();
                        }
                        ProtoField::Bytes {
                            field_no: 1,
                            data: fbytes,
                        } if fallback_reply.is_empty() && !fbytes.is_empty() => {
                            fallback_reply = String::from_utf8_lossy(fbytes).into_owned();
                        }
                        _ => {}
                    }
                }
            }
        }
        let chosen_reply = if !raw_reply.is_empty() {
            raw_reply
        } else {
            fallback_reply
        };
        if chosen_reply.is_empty() && thoughts.is_empty() && tools.is_empty() {
            return None;
        }
        let mut obj = BTreeMap::new();
        obj.insert("stepType".to_string(), JsonValue::Number(15.0));
        obj.insert("timestamp".to_string(), JsonValue::Str(step_ts));
        obj.insert("rawReply".to_string(), JsonValue::Str(chosen_reply));
        if !thoughts.is_empty() {
            obj.insert("thoughts".to_string(), JsonValue::Array(thoughts));
        }
        if !tools.is_empty() {
            obj.insert("tools".to_string(), JsonValue::Array(tools));
        }
        return Some(JsonValue::Object(obj));
    }

    None
}

/// [ZH] 直接在内存通过 `libsqlite3` 读取 `conversations/<uuid>.db` 全部用户/助手 Step 并完成 Protobuf 解码（彻底消除 `sqlite3` 子进程与 hex 字符串双倍膨胀）
pub fn decode_antigravity_sqlite_steps(db_path: &Path) -> Option<Vec<JsonValue>> {
    let db = ReadOnlyDb::open(db_path, 1200)?;
    let stmt = StmtGuard::prepare(
        &db,
        "SELECT step_type, step_payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx ASC",
    )?;
    let mut steps = Vec::new();
    unsafe {
        while sqlite3_step(stmt.ptr) == SQLITE_ROW {
            let step_type = sqlite3_column_int64(stmt.ptr, 0);
            let blob_ptr = sqlite3_column_blob(stmt.ptr, 1);
            let blob_len = sqlite3_column_bytes(stmt.ptr, 1);
            if !blob_ptr.is_null() && blob_len > 0 {
                let slice = std::slice::from_raw_parts(blob_ptr as *const u8, blob_len as usize);
                if let Some(decoded) = decode_single_agy_step_blob(step_type, slice) {
                    steps.push(decoded);
                }
            }
        }
    }
    Some(steps)
}

#[derive(Clone, Debug)]
pub struct OrcaVaultSessionRecord {
    pub harness: String,
    pub session_id: String,
    pub file_path: String,
    pub title: String,
    pub cwd: String,
    pub branch: String,
    pub updated_at_iso: String,
    pub message_count: i64,
}

#[derive(Clone, Debug)]
pub struct OrcaVaultMessageMatch {
    pub harness: String,
    pub session_id: String,
    pub matched_text: String,
}

fn resolve_orca_ai_vault_db_path(base_home: &Path) -> Option<std::path::PathBuf> {
    let candidates = [
        base_home
            .join("Library")
            .join("Application Support")
            .join("Orca")
            .join("ai-vault")
            .join("session-search.sqlite"),
        base_home
            .join("Library")
            .join("Application Support")
            .join("orca")
            .join("ai-vault")
            .join("session-search.sqlite"),
        base_home
            .join(".config")
            .join("Orca")
            .join("ai-vault")
            .join("session-search.sqlite"),
        base_home
            .join(".config")
            .join("orca")
            .join("ai-vault")
            .join("session-search.sqlite"),
        base_home
            .join("AppData")
            .join("Roaming")
            .join("Orca")
            .join("ai-vault")
            .join("session-search.sqlite"),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn normalize_vault_agent(raw_agent: &str) -> &'static str {
    let low = raw_agent.trim().to_ascii_lowercase();
    if low.contains("codex") || low.contains("openai") {
        "codex"
    } else if low.contains("claude") {
        "claude"
    } else if low.contains("antigravity") || low.contains("agy") || low.contains("gemini") {
        "antigravity"
    } else {
        ""
    }
}

/// [ZH] 只读加载 Orca `ai-vault/session-search.sqlite` 中的全量已索引会话（涵盖多账号 `agy-sessions/*`、`codex_home`、分支、消息数及不可用工作树历史）
pub fn read_orca_ai_vault_sessions(base_home: &Path) -> Vec<OrcaVaultSessionRecord> {
    let Some(db_path) = resolve_orca_ai_vault_db_path(base_home) else {
        return Vec::new();
    };
    let Some(db) = ReadOnlyDb::open(&db_path, 450) else {
        return Vec::new();
    };
    let Some(stmt) = StmtGuard::prepare(
        &db,
        "SELECT agent, session_id, file_path, title, COALESCE(cwd, ''), COALESCE(branch, ''), COALESCE(updated_at, ''), message_count \
         FROM sessions ORDER BY updated_at DESC LIMIT 320",
    ) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    unsafe {
        while sqlite3_step(stmt.ptr) == SQLITE_ROW {
            let harness = normalize_vault_agent(&stmt.col_str(0));
            if harness.is_empty() {
                continue;
            }
            let session_id = stmt.col_str(1).trim().to_string();
            if session_id.is_empty() {
                continue;
            }
            out.push(OrcaVaultSessionRecord {
                harness: harness.to_string(),
                session_id,
                file_path: stmt.col_str(2),
                title: stmt.col_str(3),
                cwd: stmt.col_str(4),
                branch: stmt.col_str(5),
                updated_at_iso: stmt.col_str(6),
                message_count: sqlite3_column_int64(stmt.ptr, 7),
            });
        }
    }
    out
}

/// [ZH] 通过 Orca `ai-vault/session-search.sqlite` 的 `messages_fts` 全文索引进行跨全历史轮次（第 1 轮至最新轮）零遗漏检索
pub fn search_orca_ai_vault_full_messages(
    base_home: &Path,
    fts_terms: &[String],
    substring_fallback: &str,
) -> Vec<OrcaVaultMessageMatch> {
    let Some(db_path) = resolve_orca_ai_vault_db_path(base_home) else {
        return Vec::new();
    };
    let Some(db) = ReadOnlyDb::open(&db_path, 450) else {
        return Vec::new();
    };
    let mut matches: Vec<OrcaVaultMessageMatch> = Vec::new();

    // 1) FTS5 高速倒排检索（处理 ASCII 词项与多字短语）
    let safe_fts_tokens: Vec<String> = fts_terms
        .iter()
        .map(|t| {
            t.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .filter(|t| t.chars().count() >= 2)
        .take(5)
        .collect();

    if !safe_fts_tokens.is_empty() {
        let fts_expr = safe_fts_tokens
            .iter()
            .map(|t| format!("\"{}\"*", t))
            .collect::<Vec<_>>()
            .join(" AND ");
        if let Some(stmt) = StmtGuard::prepare(
            &db,
            "SELECT s.agent, s.session_id, COALESCE(f.user_text, '') || ' ' || COALESCE(f.assistant_text, '') || ' ' || COALESCE(f.identifiers, '') \
             FROM messages_fts f \
             JOIN messages m ON m.id = f.rowid \
             JOIN sessions s ON s.id = m.session_row_id \
             WHERE messages_fts MATCH ?1 \
             LIMIT 96",
        ) {
            if stmt.bind_str(1, &fts_expr) {
                unsafe {
                    while sqlite3_step(stmt.ptr) == SQLITE_ROW {
                        let h = normalize_vault_agent(&stmt.col_str(0));
                        let sid = stmt.col_str(1);
                        let txt = stmt.col_str(2);
                        if !h.is_empty() && !sid.is_empty() && !txt.trim().is_empty() {
                            matches.push(OrcaVaultMessageMatch {
                                harness: h.to_string(),
                                session_id: sid,
                                matched_text: txt,
                            });
                        }
                    }
                }
            }
        }
    }

    // 2) CJK 中文与跨词非连续模糊子串补充检索（FTS5 `unicode61` 按空格切分连续汉字串；
    //    先用多段通配 `%seg1%seg2%` 支持非连续关键词如「历史 卡顿」「全局 高亮」，再按双字组兜底召回全量历史消息）
    let clean_sub = substring_fallback.trim();
    if matches.len() < 32 && clean_sub.chars().count() >= 1 {
        let mut pushed_keys: std::collections::BTreeSet<(String, String)> = matches
            .iter()
            .map(|m| (m.harness.clone(), m.session_id.clone()))
            .collect();

        let segs: Vec<String> = clean_sub
            .split_whitespace()
            .map(|s| s.replace('%', "").replace('_', ""))
            .filter(|s| !s.is_empty())
            .take(5)
            .collect();

        let mut candidate_patterns: Vec<String> = Vec::new();
        if !segs.is_empty() {
            candidate_patterns.push(format!("%{}%", segs.join("%")));
        }
        // 若输入是无空格的非连续中文缩写（如「全局高亮」匹配「全局搜索…高亮」），补充首尾双字跨距通配 `%全局%高亮%`
        let cjk_only: Vec<char> = clean_sub
            .chars()
            .filter(|ch| {
                let u = *ch as u32;
                (0x4E00..=0x9FFF).contains(&u)
                    || (0x3400..=0x4DBF).contains(&u)
                    || (0xF900..=0xFAFF).contains(&u)
            })
            .collect();
        if cjk_only.len() >= 3 && cjk_only.len() <= 10 {
            let head: String = cjk_only[..2].iter().collect();
            let tail: String = cjk_only[cjk_only.len() - 2..].iter().collect();
            let span_pat = format!("%{}%{}%", head, tail);
            if !candidate_patterns.contains(&span_pat) {
                candidate_patterns.push(span_pat);
            }
        } else if cjk_only.len() == 2 {
            let flex_pat = format!("%{}%{}%", cjk_only[0], cjk_only[1]);
            if !candidate_patterns.contains(&flex_pat) {
                candidate_patterns.push(flex_pat);
            }
        }

        for pat in candidate_patterns {
            if matches.len() >= 48 {
                break;
            }
            if let Some(stmt) = StmtGuard::prepare(
                &db,
                "SELECT s.agent, s.session_id, \
                        CASE WHEN f.user_text LIKE ?1 THEN f.user_text \
                             WHEN f.assistant_text LIKE ?1 THEN f.assistant_text \
                             ELSE COALESCE(f.tool_text, '') || ' ' || COALESCE(f.identifiers, '') END \
                 FROM messages_fts_content c \
                 JOIN messages m ON m.id = c.id \
                 JOIN sessions s ON s.id = m.session_row_id \
                 JOIN messages_fts f ON f.rowid = c.id \
                 WHERE c.c0 LIKE ?1 OR c.c1 LIKE ?1 OR c.c3 LIKE ?1 \
                 ORDER BY c.id DESC LIMIT 64",
            ) {
                if stmt.bind_str(1, &pat) {
                    unsafe {
                        while sqlite3_step(stmt.ptr) == SQLITE_ROW {
                            let h = normalize_vault_agent(&stmt.col_str(0));
                            let sid = stmt.col_str(1);
                            let txt = stmt.col_str(2);
                            if !h.is_empty()
                                && !sid.is_empty()
                                && !txt.trim().is_empty()
                                && pushed_keys.insert((h.to_string(), sid.clone()))
                            {
                                matches.push(OrcaVaultMessageMatch {
                                    harness: h.to_string(),
                                    session_id: sid,
                                    matched_text: txt,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    matches
}
