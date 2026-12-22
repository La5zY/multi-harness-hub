//! [ZH] 单机共享低内存 Rust 核心守护进程（`mhh-core`）：通过 Unix Domain Socket 同时服务 VS Code、Orca 与 42-Tool MCP
//! [EN] Shared ultra-low-memory Rust core daemon (`mhh-core`) serving VS Code, Orca, and 42-Tool MCP over Unix Domain Socket.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mhh_engine::cache::{query_process_rss_bytes, BoundedByteCache};
use mhh_engine::diff::{diff_line_arrays_to_json, extract_zip_xml_entries};
use mhh_engine::evolution::analyze_project_evolution;
use mhh_engine::json::{parse_json, JsonValue};
use mhh_engine::mmap_scan::{
    collect_subagent_prefixes, compute_ecosystem_fs_pulse, mmap_read_head_tail_utf8,
    mmap_read_tail_utf8,
};
use mhh_engine::ontology::{
    inspect_agy_db_first_user_turn, read_orca_domain_session_turns, read_orca_domain_sessions,
    reconcile_ecosystem_databases,
};
use mhh_engine::prompt_queue::{
    atomic_write_prompt_queue_snapshot, is_file_flock_held, read_prompt_queue_snapshot,
};
use mhh_engine::search::execute_omni_search;
use mhh_engine::sqlite_proto::decode_antigravity_sqlite_steps;
use mhh_engine::ENGINE_VERSION;

const LOCK_EX: i32 = 0x02;
const LOCK_NB: i32 = 0x04;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

struct DaemonState {
    base_home: PathBuf,
    started_at: Instant,
    active_clients: AtomicUsize,
    total_requests: AtomicU64,
    // 严格限制在 48 条 / 768 KiB 以内的极薄共享元数据缓存，彻底杜绝缓存膨胀
    ring_cache: Mutex<BoundedByteCache<String, String>>,
    // 串行化跨 IDE SQLite 对齐写事务，彻底消除 VS Code 与 Orca 并发调用导致的 SQLITE_BUSY 争用
    reconcile_mutex: Mutex<()>,
}

impl DaemonState {
    fn new(base_home: PathBuf) -> Self {
        Self {
            base_home,
            started_at: Instant::now(),
            active_clients: AtomicUsize::new(0),
            total_requests: AtomicU64::new(0),
            ring_cache: Mutex::new(BoundedByteCache::new(48, 768 * 1024)),
            reconcile_mutex: Mutex::new(()),
        }
    }
}

fn default_home_dir() -> PathBuf {
    if let Ok(mhh) = std::env::var("MHH_HOME") {
        if !mhh.trim().is_empty() {
            return PathBuf::from(mhh);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    PathBuf::from("/tmp")
}

fn default_socket_path(base_home: &Path) -> PathBuf {
    base_home
        .join(".multi-harness-hub")
        .join("run")
        .join("mhh-core.sock")
}

fn handle_rpc_request(state: &DaemonState, req: &JsonValue) -> Result<JsonValue, String> {
    state.total_requests.fetch_add(1, Ordering::Relaxed);
    let method = req
        .get("method")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing method".to_string())?;
    let params = req.get("params");

    match method {
        "ping" | "stats" => {
            let rss = query_process_rss_bytes();
            let (cache_len, cache_bytes) = state
                .ring_cache
                .lock()
                .map(|c| (c.len(), c.used_bytes()))
                .unwrap_or((0, 0));
            let mut m = BTreeMap::new();
            m.insert("ok".to_string(), JsonValue::Bool(true));
            m.insert(
                "engine".to_string(),
                JsonValue::Str("mhh-core-rust".to_string()),
            );
            m.insert(
                "version".to_string(),
                JsonValue::Str(ENGINE_VERSION.to_string()),
            );
            m.insert(
                "arch".to_string(),
                JsonValue::Str(std::env::consts::ARCH.to_string()),
            );
            m.insert(
                "pid".to_string(),
                JsonValue::Number(std::process::id() as f64),
            );
            m.insert("rssBytes".to_string(), JsonValue::Number(rss as f64));
            m.insert(
                "rssMB".to_string(),
                JsonValue::Number(((rss as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0),
            );
            m.insert(
                "uptimeMs".to_string(),
                JsonValue::Number(state.started_at.elapsed().as_millis() as f64),
            );
            m.insert(
                "connectedClients".to_string(),
                JsonValue::Number(state.active_clients.load(Ordering::Relaxed) as f64),
            );
            m.insert(
                "totalRequests".to_string(),
                JsonValue::Number(state.total_requests.load(Ordering::Relaxed) as f64),
            );
            m.insert(
                "cacheEntries".to_string(),
                JsonValue::Number(cache_len as f64),
            );
            m.insert(
                "cacheBytes".to_string(),
                JsonValue::Number(cache_bytes as f64),
            );
            Ok(JsonValue::Object(m))
        }
        "trim_caches" => {
            if let Ok(mut c) = state.ring_cache.lock() {
                c.clear();
            }
            let mut m = BTreeMap::new();
            m.insert("ok".to_string(), JsonValue::Bool(true));
            m.insert(
                "rssBytes".to_string(),
                JsonValue::Number(query_process_rss_bytes() as f64),
            );
            Ok(JsonValue::Object(m))
        }
        "fs_pulse" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            let pulse = compute_ecosystem_fs_pulse(&home_override);
            let mut m = BTreeMap::new();
            m.insert("pulse".to_string(), JsonValue::Str(pulse));
            Ok(JsonValue::Object(m))
        }
        "collect_subagents" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            let pulse = compute_ecosystem_fs_pulse(&home_override);
            let cache_key = format!("subagents:{}:{}", home_override.display(), pulse);
            if let Ok(mut c) = state.ring_cache.lock() {
                if let Some(hit) = c.get(&cache_key) {
                    if let Ok(val) = parse_json(&hit) {
                        return Ok(val);
                    }
                }
            }
            let prefixes = collect_subagent_prefixes(&home_override);
            let val = JsonValue::Array(prefixes.into_iter().map(JsonValue::Str).collect());
            let serialized = val.to_json_string();
            if let Ok(mut c) = state.ring_cache.lock() {
                c.insert(cache_key, serialized.clone(), serialized.len());
            }
            Ok(val)
        }
        "read_tail" => {
            let file_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            let max_bytes = params
                .and_then(|p| p.get("maxBytes"))
                .and_then(|v| v.as_usize())
                .unwrap_or(32 * 1024);
            let text = mmap_read_tail_utf8(Path::new(file_path), max_bytes);
            Ok(JsonValue::Str(text))
        }
        "read_head_tail" => {
            let file_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            let head_bytes = params
                .and_then(|p| p.get("headBytes"))
                .and_then(|v| v.as_usize())
                .unwrap_or(36 * 1024);
            let tail_bytes = params
                .and_then(|p| p.get("tailBytes"))
                .and_then(|v| v.as_usize())
                .unwrap_or(64 * 1024);
            let whole_limit = params
                .and_then(|p| p.get("wholeLimit"))
                .and_then(|v| v.as_usize())
                .unwrap_or(head_bytes + tail_bytes);
            let Some(slice) = mmap_read_head_tail_utf8(
                Path::new(file_path),
                head_bytes,
                tail_bytes,
                whole_limit,
            ) else {
                return Ok(JsonValue::Null);
            };
            let mut m = BTreeMap::new();
            m.insert("head".to_string(), JsonValue::Str(slice.head));
            m.insert("tail".to_string(), JsonValue::Str(slice.tail));
            m.insert("size".to_string(), JsonValue::Number(slice.size as f64));
            m.insert("mtimeMs".to_string(), JsonValue::Number(slice.mtime_ms));
            m.insert("revision".to_string(), JsonValue::Str(slice.revision));
            Ok(JsonValue::Object(m))
        }
        "decode_agy_db" => {
            let db_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            let Some(steps) = decode_antigravity_sqlite_steps(Path::new(db_path)) else {
                return Ok(JsonValue::Null);
            };
            Ok(JsonValue::Array(steps))
        }
        "diff_lines" => {
            let p = params.ok_or_else(|| "Missing params".to_string())?;
            let old_lines: Vec<String> = p
                .get("oldLines")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| x.as_str().unwrap_or("").to_string())
                        .collect()
                })
                .unwrap_or_default();
            let new_lines: Vec<String> = p
                .get("newLines")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| x.as_str().unwrap_or("").to_string())
                        .collect()
                })
                .unwrap_or_default();
            let start_old = p
                .get("startLineOld")
                .and_then(|v| v.as_usize())
                .unwrap_or(1);
            let start_new = p
                .get("startLineNew")
                .and_then(|v| v.as_usize())
                .unwrap_or(1);
            Ok(diff_line_arrays_to_json(
                &old_lines, &new_lines, start_old, start_new,
            ))
        }
        "extract_zip_xml" => {
            let file_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            let bytes = fs::read(Path::new(file_path))
                .map_err(|e| format!("Failed to read archive {}: {}", file_path, e))?;
            let entries = extract_zip_xml_entries(&bytes);
            let mut m = BTreeMap::new();
            for (name, xml) in entries {
                m.insert(name, JsonValue::Str(xml));
            }
            Ok(JsonValue::Object(m))
        }
        "queue_read" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            read_prompt_queue_snapshot(&home_override)
        }
        "queue_write" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            let ledger = params
                .and_then(|p| p.get("ledger"))
                .ok_or_else(|| "Missing params.ledger".to_string())?;
            atomic_write_prompt_queue_snapshot(&home_override, ledger)?;
            let mut m = BTreeMap::new();
            m.insert("ok".to_string(), JsonValue::Bool(true));
            Ok(JsonValue::Object(m))
        }
        "inspect_agy_first_user" => {
            let db_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            match inspect_agy_db_first_user_turn(Path::new(db_path)) {
                Some(raw) => Ok(JsonValue::Str(raw)),
                None => Ok(JsonValue::Null),
            }
        }
        "read_orca_domain_sessions" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            Ok(JsonValue::Array(read_orca_domain_sessions(&home_override)))
        }
        "read_orca_domain_turns" => {
            let home_override = params
                .and_then(|p| p.get("baseHome"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| state.base_home.clone());
            let sid = params
                .and_then(|p| p.get("sessionId"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.sessionId".to_string())?;
            Ok(JsonValue::Array(read_orca_domain_session_turns(
                &home_override,
                sid,
            )))
        }
        "reconcile_ecosystem_dbs" => {
            let _guard = state.reconcile_mutex.lock().ok();
            let payload_str = params
                .map(|p| p.to_json_string())
                .unwrap_or_else(|| "{}".to_string());
            Ok(reconcile_ecosystem_databases(&payload_str))
        }
        "omni_search" => {
            let payload_str = params
                .map(|p| p.to_json_string())
                .unwrap_or_else(|| "{}".to_string());
            Ok(execute_omni_search(&payload_str))
        }
        "analyze_project_evolution" => {
            let payload_str = params
                .map(|p| p.to_json_string())
                .unwrap_or_else(|| "{}".to_string());
            Ok(analyze_project_evolution(&payload_str))
        }
        "is_file_flock_held" => {
            let lock_path = params
                .and_then(|p| p.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing params.path".to_string())?;
            let held = is_file_flock_held(Path::new(lock_path));
            let mut m = BTreeMap::new();
            m.insert("ok".to_string(), JsonValue::Bool(true));
            m.insert("held".to_string(), JsonValue::Bool(held));
            Ok(JsonValue::Object(m))
        }
        _ => Err(format!("Unknown RPC method: {}", method)),
    }
}

fn serve_client(stream: UnixStream, state: Arc<DaemonState>) {
    state.active_clients.fetch_add(1, Ordering::Relaxed);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    if let Ok(mut writer) = stream.try_clone() {
        const MAX_RPC_FRAME_BYTES: usize = 16 * 1024 * 1024;
        let mut reader = BufReader::with_capacity(16 * 1024, stream);
        let mut raw_buf: Vec<u8> = Vec::with_capacity(4096);
        loop {
            raw_buf.clear();
            let read_res = (&mut reader)
                .take((MAX_RPC_FRAME_BYTES + 1) as u64)
                .read_until(b'\n', &mut raw_buf);
            let Ok(n) = read_res else {
                break;
            };
            if n == 0 || raw_buf.len() > MAX_RPC_FRAME_BYTES {
                break;
            }
            let line = String::from_utf8_lossy(&raw_buf);
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let mut resp = BTreeMap::new();
            match parse_json(trimmed) {
                Ok(req_obj) => {
                    let id_val = req_obj.get("id").cloned().unwrap_or(JsonValue::Null);
                    resp.insert("id".to_string(), id_val);
                    match handle_rpc_request(&state, &req_obj) {
                        Ok(result) => {
                            resp.insert("ok".to_string(), JsonValue::Bool(true));
                            resp.insert("result".to_string(), result);
                        }
                        Err(err_msg) => {
                            resp.insert("ok".to_string(), JsonValue::Bool(false));
                            resp.insert("error".to_string(), JsonValue::Str(err_msg));
                        }
                    }
                }
                Err(parse_err) => {
                    resp.insert("id".to_string(), JsonValue::Null);
                    resp.insert("ok".to_string(), JsonValue::Bool(false));
                    resp.insert(
                        "error".to_string(),
                        JsonValue::Str(format!("Invalid JSON: {}", parse_err)),
                    );
                }
            }
            let mut out = JsonValue::Object(resp).to_json_string();
            out.push('\n');
            if writer.write_all(out.as_bytes()).is_err() || writer.flush().is_err() {
                break;
            }
        }
    }
    state.active_clients.fetch_sub(1, Ordering::Relaxed);
}

fn run_daemon(sock_path: PathBuf, base_home: PathBuf) -> i32 {
    let run_dir = sock_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_home.join(".multi-harness-hub").join("run"));
    if fs::create_dir_all(&run_dir).is_err() {
        return 1;
    }
    let _ = fs::set_permissions(&run_dir, fs::Permissions::from_mode(0o700));

    // 单实例内核级排他锁：VS Code 与 Orca 即使在同一毫秒并发拉起，也只有唯一一个 mhh-core 进程驻留内存！
    let lock_path = sock_path.with_extension("lock");
    let Ok(lock_file) = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
    else {
        return 1;
    };
    let rc = unsafe { flock(lock_file.as_raw_fd(), LOCK_EX | LOCK_NB) };
    if rc != 0 {
        // 已有活跃守护进程持有锁，当前进程直接零开销退出
        return 0;
    }

    if sock_path.exists() {
        let _ = fs::remove_file(&sock_path);
    }
    let listener = match UnixListener::bind(&sock_path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("mhh-core failed to bind {}: {}", sock_path.display(), e);
            return 1;
        }
    };
    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));

    let pid_path = sock_path.with_extension("pid");
    let _ = fs::write(&pid_path, format!("{}\n", std::process::id()));

    let state = Arc::new(DaemonState::new(base_home));

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let st = Arc::clone(&state);
                let _ = std::thread::Builder::new()
                    .name("mhh-rpc".to_string())
                    .stack_size(512 * 1024)
                    .spawn(move || serve_client(stream, st));
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    0
}

fn query_once(sock_path: &Path, method: &str) -> Result<String, String> {
    let mut stream = UnixStream::connect(sock_path)
        .map_err(|e| format!("Daemon not reachable at {}: {}", sock_path.display(), e))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let req = format!("{{\"id\":1,\"method\":\"{}\",\"params\":{{}}}}\n", method);
    stream
        .write_all(req.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream);
    let mut resp = String::new();
    reader.read_line(&mut resp).map_err(|e| e.to_string())?;
    Ok(resp.trim().to_string())
}

fn run_mcp_bridge(delegate_script: Option<PathBuf>) -> i32 {
    let script = delegate_script.or_else(|| {
        let home = default_home_dir();
        let cand = home
            .join(".multi-harness-hub")
            .join("mcp")
            .join("hubMcpServer.cjs");
        if cand.is_file() {
            Some(cand)
        } else {
            None
        }
    });
    let Some(target_js) = script else {
        eprintln!("mhh-core mcp: hubMcpServer.cjs not found");
        return 1;
    };
    let node_bin = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
        "node",
    ]
    .iter()
    .find(|cand| **cand == "node" || Path::new(cand).is_file())
    .copied()
    .unwrap_or("node");

    match Command::new(node_bin)
        .arg(target_js)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
    {
        Ok(st) => st.code().unwrap_or(0),
        Err(e) => {
            eprintln!("mhh-core mcp failed to launch delegate: {}", e);
            1
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let subcmd = args.first().map(|s| s.as_str()).unwrap_or("status");

    if subcmd == "--version" || subcmd == "-V" || subcmd == "version" {
        println!("mhh-core {}", ENGINE_VERSION);
        return;
    }

    if subcmd == "check-flock" {
        let target = args.get(1).map(|s| s.as_str()).unwrap_or("");
        let held = !target.is_empty() && is_file_flock_held(Path::new(target));
        println!("{}", if held { "1" } else { "0" });
        return;
    }

    let mut base_home = default_home_dir();
    let mut sock_override: Option<PathBuf> = None;
    let mut delegate_override: Option<PathBuf> = None;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--home" if i + 1 < args.len() => {
                base_home = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--socket" if i + 1 < args.len() => {
                sock_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--delegate" if i + 1 < args.len() => {
                delegate_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }

    let sock_path = sock_override.unwrap_or_else(|| default_socket_path(&base_home));

    let code = match subcmd {
        "daemon" => run_daemon(sock_path, base_home),
        "mcp" => run_mcp_bridge(delegate_override),
        "status" | "ping" => match query_once(&sock_path, "stats") {
            Ok(json_line) => {
                println!("{}", json_line);
                0
            }
            Err(e) => {
                eprintln!("{}", e);
                1
            }
        },
        _ => {
            eprintln!(
                "Usage: mhh-core <daemon|status|mcp|--version> [--home <dir>] [--socket <sock>]"
            );
            1
        }
    };
    std::process::exit(code);
}
