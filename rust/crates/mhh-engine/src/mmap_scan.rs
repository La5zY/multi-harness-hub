//! [ZH] POSIX `mmap` 零拷贝大文件首尾切片、增量目录脉冲与 640B 栈缓冲内部子代理高速扫描器
//! [EN] Zero-copy POSIX `mmap` head/tail slicer, directory pulse scanner & stack-buffered subagent prefix detector.

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::sqlite_proto::collect_subagent_prefixes_from_summaries_db;

const PROT_READ: i32 = 0x01;
const MAP_PRIVATE: i32 = 0x0002;
const MAP_FAILED: *mut std::ffi::c_void = !0usize as *mut std::ffi::c_void;
const O_NONBLOCK: i32 = 0x0004;

extern "C" {
    fn mmap(
        addr: *mut std::ffi::c_void,
        len: usize,
        prot: i32,
        flags: i32,
        fd: i32,
        offset: i64,
    ) -> *mut std::ffi::c_void;
    fn munmap(addr: *mut std::ffi::c_void, len: usize) -> i32;
}

struct MmapGuard {
    ptr: *const u8,
    len: usize,
}

impl MmapGuard {
    fn map_file(file: &File, len: usize) -> Option<Self> {
        if len == 0 {
            return None;
        }
        unsafe {
            let raw = mmap(
                std::ptr::null_mut(),
                len,
                PROT_READ,
                MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            );
            if raw == MAP_FAILED || raw.is_null() {
                return None;
            }
            Some(Self {
                ptr: raw as *const u8,
                len,
            })
        }
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

impl Drop for MmapGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() && self.len > 0 {
            unsafe {
                let _ = munmap(self.ptr as *mut std::ffi::c_void, self.len);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct HeadTailSlice {
    pub head: String,
    pub tail: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub revision: String,
}

fn open_regular_nonblocking(path: &Path) -> Option<(File, fs::Metadata)> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((file, meta))
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn metadata_birthtime_ms(meta: &fs::Metadata) -> f64 {
    meta.created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn file_revision(meta: &fs::Metadata) -> String {
    let dev = meta.dev();
    let ino = meta.ino();
    let birth_ms = metadata_birthtime_ms(meta);
    let ctime_ms = (meta.ctime() as f64) * 1000.0 + (meta.ctime_nsec() as f64) / 1_000_000.0;
    let mtime_ms = metadata_mtime_ms(meta);
    format!(
        "{}:{}:{:.0}:{:.0}:{:.0}:{}",
        dev,
        ino,
        birth_ms,
        ctime_ms,
        mtime_ms,
        meta.len()
    )
}

/// [ZH] 零拷贝读取文件末尾 UTF-8 切片（与 `fileChangeCache.readFileTailUtf8` 100% 语义等价）
pub fn mmap_read_tail_utf8(path: &Path, max_bytes: usize) -> String {
    let Some((mut file, meta)) = open_regular_nonblocking(path) else {
        return String::new();
    };
    let size = meta.len() as usize;
    if size == 0 || max_bytes == 0 {
        return String::new();
    }
    let take = size.min(max_bytes);
    if let Some(guard) = MmapGuard::map_file(&file, size) {
        let bytes = guard.as_slice();
        let start = size.saturating_sub(take);
        return String::from_utf8_lossy(&bytes[start..size]).into_owned();
    }
    // 极端句柄受限场景回退到定位读取
    use std::io::{Seek, SeekFrom};
    let mut buf = vec![0u8; take];
    if file.seek(SeekFrom::Start((size - take) as u64)).is_ok() {
        if let Ok(n) = file.read(&mut buf) {
            return String::from_utf8_lossy(&buf[..n]).into_owned();
        }
    }
    String::new()
}

/// [ZH] 零拷贝读取文件首尾 UTF-8 切片（与 `fileChangeCache.readFileHeadTailUtf8` 100% 语义等价）
pub fn mmap_read_head_tail_utf8(
    path: &Path,
    head_bytes: usize,
    tail_bytes: usize,
    whole_limit: usize,
) -> Option<HeadTailSlice> {
    let (mut file, meta) = open_regular_nonblocking(path)?;
    let size = meta.len() as usize;
    if size == 0 {
        return None;
    }
    let whole = size <= whole_limit;
    let head_len = if whole { size } else { head_bytes.min(size) };
    let tail_len = if whole {
        0
    } else {
        tail_bytes.min(size.saturating_sub(head_len))
    };

    let (head, tail) = if let Some(guard) = MmapGuard::map_file(&file, size) {
        let bytes = guard.as_slice();
        let h = String::from_utf8_lossy(&bytes[..head_len]).into_owned();
        let t = if tail_len > 0 {
            String::from_utf8_lossy(&bytes[size - tail_len..size]).into_owned()
        } else {
            String::new()
        };
        (h, t)
    } else {
        use std::io::{Seek, SeekFrom};
        let mut hbuf = vec![0u8; head_len];
        let hn = file.read(&mut hbuf).unwrap_or(0);
        let h = String::from_utf8_lossy(&hbuf[..hn]).into_owned();
        let t = if tail_len > 0 && file.seek(SeekFrom::Start((size - tail_len) as u64)).is_ok() {
            let mut tbuf = vec![0u8; tail_len];
            let tn = file.read(&mut tbuf).unwrap_or(0);
            String::from_utf8_lossy(&tbuf[..tn]).into_owned()
        } else {
            String::new()
        };
        (h, t)
    };

    Some(HeadTailSlice {
        head,
        tail,
        size: meta.len(),
        mtime_ms: metadata_mtime_ms(&meta),
        revision: file_revision(&meta),
    })
}

fn is_hex8_uuid_prefix(name: &str) -> Option<&str> {
    if name.len() < 8 {
        return None;
    }
    let bytes = name.as_bytes();
    for &b in &bytes[..8] {
        if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    if bytes.len() > 8 && bytes[8] != b'-' && !bytes[8].is_ascii_hexdigit() {
        return None;
    }
    Some(&name[..8])
}

fn is_subagent_system_message_head(head_str: &str) -> bool {
    if !head_str.contains("\"SYSTEM_MESSAGE\"") {
        return false;
    }
    let Some(msg_idx) = head_str.find("[Message]") else {
        return false;
    };
    let after = &head_str[msg_idx + "[Message]".len()..];
    let Some(ts_idx) = after.find("timestamp=") else {
        return false;
    };
    let after_ts = &after[ts_idx + "timestamp=".len()..];
    let Some(sender_idx) = after_ts.find("sender=") else {
        return false;
    };
    let sender_val = &after_ts[sender_idx + "sender=".len()..];
    let hex_dash_len = sender_val
        .bytes()
        .take_while(|b| b.is_ascii_hexdigit() || *b == b'-')
        .count();
    hex_dash_len >= 16
}

/// [ZH] 零堆缓冲扫描 `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}` 中的内部子代理 8 位前缀
pub fn collect_subagent_prefixes(base_home: &Path) -> Vec<String> {
    let mut prefixes = BTreeSet::new();
    let gemini_dir = base_home.join(".gemini");
    let flavors = ["antigravity", "antigravity-ide", "antigravity-cli"];

    // 1) 直接通过 libsqlite3 FFI 扫描 conversation_summaries.db（零子进程开销）
    for flavor in &flavors {
        let summaries_db = gemini_dir.join(flavor).join("conversation_summaries.db");
        if summaries_db.is_file() {
            for pref in collect_subagent_prefixes_from_summaries_db(&summaries_db) {
                prefixes.insert(pref);
            }
        }
    }

    // 2) 640B 栈内存切片高速扫描 ~/.gemini/*/brain 与 Orca 隔离沙箱 agy-sessions/*/brain 首帧
    let mut stack_buf = [0u8; 640];
    let mut brain_dirs: Vec<std::path::PathBuf> = flavors
        .iter()
        .map(|flavor| gemini_dir.join(flavor).join("brain"))
        .collect();
    for orca_root in [
        base_home.join("Library").join("Application Support").join("Orca").join("agy-sessions"),
        base_home.join("Library").join("Application Support").join("orca").join("agy-sessions"),
        base_home.join(".config").join("Orca").join("agy-sessions"),
        base_home.join(".config").join("orca").join("agy-sessions"),
    ] {
        if let Ok(sandboxes) = fs::read_dir(&orca_root) {
            for sb in sandboxes.flatten() {
                let b = sb.path().join("brain");
                if b.is_dir() {
                    brain_dirs.push(b);
                }
            }
        }
    }

    for brain_dir in &brain_dirs {
        let Ok(entries) = fs::read_dir(brain_dir) else {
            continue;
        };
        for ent in entries.flatten() {
            let file_name = ent.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if name_str.starts_with('.') {
                continue;
            }
            let Some(raw_pref) = is_hex8_uuid_prefix(name_str) else {
                continue;
            };
            let lower_pref = raw_pref.to_ascii_lowercase();
            if prefixes.contains(&lower_pref) {
                continue;
            }
            for log_name in ["transcript.jsonl", "transcript_full.jsonl"] {
                let tlog = ent
                    .path()
                    .join(".system_generated")
                    .join("logs")
                    .join(log_name);
                if let Ok(mut f) = File::open(&tlog) {
                    if let Ok(n) = f.read(&mut stack_buf) {
                        if n > 0 {
                            let head = String::from_utf8_lossy(&stack_buf[..n]);
                            if is_subagent_system_message_head(&head) {
                                prefixes.insert(lower_pref);
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    prefixes.into_iter().collect()
}

/// [ZH] 超低开销文件系统脉冲指纹：供 VS Code 与 Orca 共享轮询/对比三家智能体会话与任务队列变更
pub fn compute_ecosystem_fs_pulse(base_home: &Path) -> String {
    let watched = [
        base_home.join(".multi-harness-hub").join("prompt-queues.json"),
        base_home.join(".multi-harness-hub").join("orca-companion-turns.json"),
        base_home.join(".multi-harness-hub").join("orca-inspector-turns"),
        base_home.join(".multi-harness-hub").join("deleted-sessions.json"),
        base_home.join(".multi-harness-hub").join("deleted-antigravity-sessions.json"),
        base_home.join(".multi-harness-hub").join("session-meta-overrides.json"),
        base_home.join(".multi-harness-hub").join("project-topology.json"),
        base_home.join(".gemini").join("antigravity").join("conversations"),
        base_home.join(".gemini").join("antigravity").join("brain"),
        base_home.join(".codex").join("sessions"),
        base_home.join(".claude").join("projects"),
    ];
    let mut acc: u64 = 0xcbf29ce484222325;
    for p in &watched {
        if let Ok(meta) = fs::metadata(p) {
            let mix = meta
                .ino()
                .wrapping_mul(31)
                .wrapping_add(meta.mtime() as u64)
                .wrapping_mul(131)
                .wrapping_add(meta.mtime_nsec() as u64)
                .wrapping_add(meta.len());
            acc ^= mix;
            acc = acc.wrapping_mul(0x100000001b3);
        }
    }
    format!("{:016x}", acc)
}
