//! [ZH] POSIX `flock` 跨进程文件锁 + `fsync` + 原子 `rename` 无损指令队列账本引擎
//! [EN] POSIX `flock` cross-process file lock + `fsync` + atomic `rename` WAL prompt queue store.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

use crate::json::{parse_json, JsonValue};

const LOCK_EX: i32 = 0x02;
const LOCK_SH: i32 = 0x01;
const LOCK_NB: i32 = 0x04;
const LOCK_UN: i32 = 0x08;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

/// [ZH] 无损非阻塞探测目标 `.lock` 文件当前是否真的被活跃进程持有内核级 `flock`（彻底淘汰 `fs.existsSync` 对残留 0 字节锁文件的误判）
/// [EN] Non-blocking POSIX `flock` probe: returns `true` ONLY if another open file description currently holds an active kernel `flock` on `lock_path`.
pub fn is_file_flock_held(lock_path: &Path) -> bool {
    if !lock_path.is_file() {
        return false;
    }
    let Ok(file) = OpenOptions::new().read(true).open(lock_path) else {
        return false;
    };
    let fd = file.as_raw_fd();
    // 使用共享非阻塞锁 `LOCK_SH | LOCK_NB` 探测排他写锁持有者，避免抢占外部智能体即将获取的共享/写锁窗口
    let rc = unsafe { flock(fd, LOCK_SH | LOCK_NB) };
    if rc == 0 {
        unsafe {
            let _ = flock(fd, LOCK_UN);
        }
        return false;
    }
    let err = std::io::Error::last_os_error();
    matches!(err.raw_os_error(), Some(35) | Some(11))
        || err.kind() == std::io::ErrorKind::WouldBlock
}

pub struct FlockGuard {
    file: File,
}

impl FlockGuard {
    pub fn acquire(lock_path: &Path, exclusive: bool) -> Result<Self, String> {
        if let Some(parent) = lock_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|e| format!("Failed to open lock file {}: {}", lock_path.display(), e))?;
        let op = if exclusive { LOCK_EX } else { LOCK_SH };
        let rc = unsafe { flock(file.as_raw_fd(), op) };
        if rc != 0 {
            return Err(format!("flock failed on {}", lock_path.display()));
        }
        Ok(Self { file })
    }
}

impl Drop for FlockGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = flock(self.file.as_raw_fd(), LOCK_UN);
        }
    }
}

pub fn resolve_prompt_queue_paths(base_home: &Path) -> (PathBuf, PathBuf) {
    let hub_dir = base_home.join(".multi-harness-hub");
    (
        hub_dir.join("prompt-queues.json"),
        hub_dir.join("prompt-queues.json.lock"),
    )
}

/// [ZH] 在共享读锁下读取 `~/.multi-harness-hub/prompt-queues.json` 快照（VS Code 与 Orca 零撕裂并发读取）
pub fn read_prompt_queue_snapshot(base_home: &Path) -> Result<JsonValue, String> {
    let (ledger_path, lock_path) = resolve_prompt_queue_paths(base_home);
    if !ledger_path.is_file() {
        return parse_json("{\"version\":1,\"queues\":{}}");
    }
    let _guard = FlockGuard::acquire(&lock_path, false)?;
    let mut raw = String::new();
    let mut f = File::open(&ledger_path)
        .map_err(|e| format!("Failed to open prompt queue ledger: {}", e))?;
    f.read_to_string(&mut raw)
        .map_err(|e| format!("Failed to read prompt queue ledger: {}", e))?;
    if raw.trim().is_empty() {
        return parse_json("{\"version\":1,\"queues\":{}}");
    }
    parse_json(&raw)
}

/// [ZH] 在排他锁下执行原子写盘（`tmp` -> `sync_all` -> `rename`），确保断电或崩溃零损坏
pub fn atomic_write_prompt_queue_snapshot(
    base_home: &Path,
    value: &JsonValue,
) -> Result<(), String> {
    let (ledger_path, lock_path) = resolve_prompt_queue_paths(base_home);
    let _guard = FlockGuard::acquire(&lock_path, true)?;
    let parent = ledger_path
        .parent()
        .ok_or_else(|| "Invalid ledger parent path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp_path = parent.join(format!(
        ".prompt-queues.tmp.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let mut serialized = value.to_json_string();
    serialized.push('\n');
    {
        let mut tmp = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp queue ledger: {}", e))?;
        tmp.write_all(serialized.as_bytes())
            .map_err(|e| format!("Failed to write temp queue ledger: {}", e))?;
        tmp.sync_all()
            .map_err(|e| format!("Failed to fsync temp queue ledger: {}", e))?;
    }
    fs::rename(&tmp_path, &ledger_path)
        .map_err(|e| format!("Failed to atomically rename queue ledger: {}", e))?;
    Ok(())
}
