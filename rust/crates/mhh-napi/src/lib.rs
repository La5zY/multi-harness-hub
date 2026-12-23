//! [ZH] Node-API (ABI v1) 原生零序列化热路径加速模块（跨 Node 20/22/24 与 VS Code / Orca Electron 永久二进制兼容）
//! [EN] Raw Node-API (ABI v1) native zero-serialization hot-path addon (`mhh_napi.node`).

use std::collections::BTreeMap;
use std::ffi::CString;
use std::io::{BufRead, BufReader, Write};
use std::os::raw::{c_char, c_int, c_void};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use mhh_engine::cache::query_process_rss_bytes;
use mhh_engine::diff::{diff_line_arrays_to_json, extract_zip_xml_entries};
use mhh_engine::evolution::analyze_project_evolution;
use mhh_engine::json::{parse_json, JsonValue};
use mhh_engine::mmap_scan::{
    collect_subagent_prefixes, compute_ecosystem_fs_pulse,
    hydrate_truncated_steps_from_full_jsonl, mmap_read_head_tail_utf8, mmap_read_tail_utf8,
};
use mhh_engine::ontology::{
    inspect_agy_db_first_user_turn, read_orca_domain_session_turns, read_orca_domain_sessions,
    reconcile_ecosystem_databases,
};
use mhh_engine::prompt_queue::is_file_flock_held;
use mhh_engine::search::execute_omni_search;
use mhh_engine::sqlite_proto::decode_antigravity_sqlite_steps;
use mhh_engine::turn_supervisor::{
    find_live_turn_state, list_live_turn_states, parse_cli_stream_ndjson_line,
    read_live_turn_state, StreamAccumulator,
};
use mhh_engine::ENGINE_VERSION;

#[repr(C)]
pub struct napi_env__ {
    _private: [u8; 0],
}
#[allow(non_camel_case_types)]
pub type napi_env = *mut napi_env__;

#[repr(C)]
pub struct napi_value__ {
    _private: [u8; 0],
}
#[allow(non_camel_case_types)]
pub type napi_value = *mut napi_value__;

#[repr(C)]
pub struct napi_callback_info__ {
    _private: [u8; 0],
}
#[allow(non_camel_case_types)]
pub type napi_callback_info = *mut napi_callback_info__;

#[allow(non_camel_case_types)]
pub type napi_callback =
    Option<unsafe extern "C" fn(env: napi_env, info: napi_callback_info) -> napi_value>;

#[repr(C)]
pub struct napi_module {
    pub nm_version: c_int,
    pub nm_flags: u32,
    pub nm_filename: *const c_char,
    pub nm_register_func:
        Option<unsafe extern "C" fn(env: napi_env, exports: napi_value) -> napi_value>,
    pub nm_modname: *const c_char,
    pub nm_priv: *mut c_void,
    pub reserved: [*mut c_void; 4],
}

extern "C" {
    fn napi_module_register(mod_: *mut napi_module);
    fn napi_get_cb_info(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> c_int;
    fn napi_get_value_string_utf8(
        env: napi_env,
        value: napi_value,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> c_int;
    fn napi_get_value_double(env: napi_env, value: napi_value, result: *mut f64) -> c_int;
    fn napi_create_string_utf8(
        env: napi_env,
        str_: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> c_int;
    fn napi_get_null(env: napi_env, result: *mut napi_value) -> c_int;
    fn napi_create_function(
        env: napi_env,
        utf8name: *const c_char,
        length: usize,
        cb: napi_callback,
        data: *mut c_void,
        result: *mut napi_value,
    ) -> c_int;
    fn napi_set_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> c_int;
    fn napi_is_buffer(env: napi_env, value: napi_value, result: *mut bool) -> c_int;
    fn napi_get_buffer_info(
        env: napi_env,
        value: napi_value,
        data: *mut *mut c_void,
        length: *mut usize,
    ) -> c_int;
}

unsafe fn js_null(env: napi_env) -> napi_value {
    let mut val: napi_value = std::ptr::null_mut();
    let _ = napi_get_null(env, &mut val);
    val
}

unsafe fn js_str(env: napi_env, s: &str) -> napi_value {
    let mut val: napi_value = std::ptr::null_mut();
    let rc = napi_create_string_utf8(env, s.as_ptr() as *const c_char, s.len(), &mut val);
    if rc == 0 && !val.is_null() {
        val
    } else {
        js_null(env)
    }
}

unsafe fn extract_args<const N: usize>(env: napi_env, info: napi_callback_info) -> [napi_value; N] {
    let mut argv: [napi_value; N] = [std::ptr::null_mut(); N];
    let mut argc = N;
    let _ = napi_get_cb_info(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    );
    argv
}

unsafe fn arg_string(env: napi_env, val: napi_value) -> Option<String> {
    if val.is_null() {
        return None;
    }
    let mut len: usize = 0;
    if napi_get_value_string_utf8(env, val, std::ptr::null_mut(), 0, &mut len) != 0 {
        return None;
    }
    let mut buf = vec![0u8; len + 1];
    let mut written: usize = 0;
    if napi_get_value_string_utf8(
        env,
        val,
        buf.as_mut_ptr() as *mut c_char,
        buf.len(),
        &mut written,
    ) != 0
    {
        return None;
    }
    buf.truncate(written);
    String::from_utf8(buf).ok()
}

unsafe fn arg_usize(env: napi_env, val: napi_value, default: usize) -> usize {
    if val.is_null() {
        return default;
    }
    let mut num: f64 = 0.0;
    if napi_get_value_double(env, val, &mut num) == 0 && num.is_finite() && num >= 0.0 {
        num as usize
    } else {
        default
    }
}

unsafe extern "C" fn cb_engine_info(env: napi_env, _info: napi_callback_info) -> napi_value {
    let mut obj = BTreeMap::new();
    obj.insert("ok".to_string(), JsonValue::Bool(true));
    obj.insert(
        "backend".to_string(),
        JsonValue::Str("rust-napi".to_string()),
    );
    obj.insert(
        "version".to_string(),
        JsonValue::Str(ENGINE_VERSION.to_string()),
    );
    obj.insert(
        "arch".to_string(),
        JsonValue::Str(std::env::consts::ARCH.to_string()),
    );
    obj.insert(
        "rssBytes".to_string(),
        JsonValue::Number(query_process_rss_bytes() as f64),
    );
    js_str(env, &JsonValue::Object(obj).to_json_string())
}

unsafe extern "C" fn cb_read_tail_utf8(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<2>(env, info);
    let Some(path_str) = arg_string(env, args[0]) else {
        return js_str(env, "");
    };
    let max_bytes = arg_usize(env, args[1], 32 * 1024);
    let text = mmap_read_tail_utf8(Path::new(&path_str), max_bytes);
    js_str(env, &text)
}

unsafe extern "C" fn cb_read_head_tail_utf8(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<4>(env, info);
    let Some(path_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let head_bytes = arg_usize(env, args[1], 36 * 1024);
    let tail_bytes = arg_usize(env, args[2], 64 * 1024);
    let whole_limit = arg_usize(env, args[3], head_bytes + tail_bytes);
    let Some(slice) =
        mmap_read_head_tail_utf8(Path::new(&path_str), head_bytes, tail_bytes, whole_limit)
    else {
        return js_null(env);
    };
    let mut obj = BTreeMap::new();
    obj.insert("head".to_string(), JsonValue::Str(slice.head));
    obj.insert("tail".to_string(), JsonValue::Str(slice.tail));
    obj.insert("size".to_string(), JsonValue::Number(slice.size as f64));
    obj.insert("mtimeMs".to_string(), JsonValue::Number(slice.mtime_ms));
    obj.insert("revision".to_string(), JsonValue::Str(slice.revision));
    js_str(env, &JsonValue::Object(obj).to_json_string())
}

unsafe extern "C" fn cb_collect_subagents(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(home_str) = arg_string(env, args[0]) else {
        return js_str(env, "[]");
    };
    let prefixes = collect_subagent_prefixes(Path::new(&home_str));
    let arr = JsonValue::Array(prefixes.into_iter().map(JsonValue::Str).collect());
    js_str(env, &arr.to_json_string())
}

unsafe extern "C" fn cb_decode_agy_db(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(db_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let Some(steps) = decode_antigravity_sqlite_steps(Path::new(&db_str)) else {
        return js_null(env);
    };
    js_str(env, &JsonValue::Array(steps).to_json_string())
}

unsafe extern "C" fn cb_diff_lines_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(payload_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let Ok(parsed) = parse_json(&payload_str) else {
        return js_null(env);
    };
    let old_lines: Vec<String> = parsed
        .get("oldLines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|x| x.as_str().unwrap_or("").to_string())
                .collect()
        })
        .unwrap_or_default();
    let new_lines: Vec<String> = parsed
        .get("newLines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|x| x.as_str().unwrap_or("").to_string())
                .collect()
        })
        .unwrap_or_default();
    let start_old = parsed
        .get("startLineOld")
        .and_then(|v| v.as_usize())
        .unwrap_or(1);
    let start_new = parsed
        .get("startLineNew")
        .and_then(|v| v.as_usize())
        .unwrap_or(1);
    let res = diff_line_arrays_to_json(&old_lines, &new_lines, start_old, start_new);
    js_str(env, &res.to_json_string())
}

unsafe extern "C" fn cb_extract_zip_xml(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(path_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let Ok(bytes) = std::fs::read(Path::new(&path_str)) else {
        return js_null(env);
    };
    let entries = extract_zip_xml_entries(&bytes);
    let mut map = BTreeMap::new();
    for (name, xml) in entries {
        map.insert(name, JsonValue::Str(xml));
    }
    js_str(env, &JsonValue::Object(map).to_json_string())
}

unsafe extern "C" fn cb_fs_pulse(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(home_str) = arg_string(env, args[0]) else {
        return js_str(env, "0");
    };
    let pulse = compute_ecosystem_fs_pulse(Path::new(&home_str));
    js_str(env, &pulse)
}

unsafe extern "C" fn cb_inspect_agy_first_user(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(db_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    match inspect_agy_db_first_user_turn(Path::new(&db_str)) {
        Some(raw) => js_str(env, &raw),
        None => js_null(env),
    }
}

unsafe extern "C" fn cb_read_orca_domain_sessions(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(home_str) = arg_string(env, args[0]) else {
        return js_str(env, "[]");
    };
    let list = read_orca_domain_sessions(Path::new(&home_str));
    js_str(env, &JsonValue::Array(list).to_json_string())
}

unsafe extern "C" fn cb_read_orca_domain_turns(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<2>(env, info);
    let Some(home_str) = arg_string(env, args[0]) else {
        return js_str(env, "[]");
    };
    let Some(sid) = arg_string(env, args[1]) else {
        return js_str(env, "[]");
    };
    let turns = read_orca_domain_session_turns(Path::new(&home_str), &sid);
    js_str(env, &JsonValue::Array(turns).to_json_string())
}

unsafe extern "C" fn cb_reconcile_ecosystem_dbs(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(payload_str) = arg_string(env, args[0]) else {
        return js_str(env, "{\"ok\":false}");
    };
    let res = reconcile_ecosystem_databases(&payload_str);
    js_str(env, &res.to_json_string())
}

unsafe extern "C" fn cb_omni_search(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(payload_str) = arg_string(env, args[0]) else {
        return js_str(env, "{\"ok\":false}");
    };
    let res = execute_omni_search(&payload_str);
    js_str(env, &res.to_json_string())
}

unsafe extern "C" fn cb_analyze_project_evolution(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(payload_str) = arg_string(env, args[0]) else {
        return js_str(env, "{\"ok\":false}");
    };
    let res = analyze_project_evolution(&payload_str);
    js_str(env, &res.to_json_string())
}

unsafe extern "C" fn cb_is_file_flock_held(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(path_str) = arg_string(env, args[0]) else {
        return js_str(env, "0");
    };
    if is_file_flock_held(Path::new(&path_str)) {
        js_str(env, "1")
    } else {
        js_str(env, "0")
    }
}

unsafe extern "C" fn cb_extract_zip_xml_buffer(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    if args[0].is_null() {
        return js_null(env);
    }
    let mut is_buf = false;
    if napi_is_buffer(env, args[0], &mut is_buf) != 0 || !is_buf {
        return js_null(env);
    }
    let mut data_ptr: *mut c_void = std::ptr::null_mut();
    let mut len: usize = 0;
    if napi_get_buffer_info(env, args[0], &mut data_ptr, &mut len) != 0
        || data_ptr.is_null()
        || len < 22
    {
        return js_null(env);
    }
    let slice = std::slice::from_raw_parts(data_ptr as *const u8, len);
    let entries = extract_zip_xml_entries(slice);
    let mut map = BTreeMap::new();
    for (name, xml) in entries {
        map.insert(name, JsonValue::Str(xml));
    }
    js_str(env, &JsonValue::Object(map).to_json_string())
}

unsafe extern "C" fn cb_hydrate_agy_full_steps(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<3>(env, info);
    let Some(full_path) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let max_bytes = arg_usize(env, args[1], 4 * 1024 * 1024);
    let Some(wanted_json) = arg_string(env, args[2]) else {
        return js_null(env);
    };
    let Ok(parsed) = parse_json(&wanted_json) else {
        return js_null(env);
    };
    let wanted: Vec<i64> = parsed
        .as_array()
        .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    let res = hydrate_truncated_steps_from_full_jsonl(Path::new(&full_path), max_bytes, &wanted);
    js_str(env, &res.to_json_string())
}

unsafe extern "C" fn cb_parse_cli_stream_line(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<1>(env, info);
    let Some(line) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let mut acc = StreamAccumulator::default();
    let touched = parse_cli_stream_ndjson_line(&line, &mut acc);
    let mut root = BTreeMap::new();
    root.insert("touched".to_string(), JsonValue::Bool(touched));
    root.insert("acc".to_string(), acc.to_json());
    js_str(env, &JsonValue::Object(root).to_json_string())
}

unsafe extern "C" fn cb_read_live_turn_state(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<2>(env, info);
    let Some(req_id) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let Some(home_str) = arg_string(env, args[1]) else {
        return js_null(env);
    };
    match read_live_turn_state(&req_id, Path::new(&home_str)) {
        Some(st) => js_str(env, &st.to_json_string()),
        None => js_null(env),
    }
}

unsafe extern "C" fn cb_list_live_turn_states(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<2>(env, info);
    let Some(home_str) = arg_string(env, args[0]) else {
        return js_str(env, "[]");
    };
    let recent_ms = arg_usize(env, args[1], 180_000) as i64;
    let states = list_live_turn_states(Path::new(&home_str), recent_ms);
    js_str(env, &JsonValue::Array(states).to_json_string())
}

unsafe extern "C" fn cb_find_live_turn_state(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let args = extract_args::<3>(env, info);
    let req_id = arg_string(env, args[0]).unwrap_or_default();
    let sess_key = arg_string(env, args[1]).unwrap_or_default();
    let Some(home_str) = arg_string(env, args[2]) else {
        return js_null(env);
    };
    match find_live_turn_state(&req_id, &sess_key, Path::new(&home_str)) {
        Some(found) => js_str(env, &found.to_json_string()),
        None => js_null(env),
    }
}

unsafe extern "C" fn cb_call_daemon_sync(env: napi_env, info: napi_callback_info) -> napi_value {
    let args = extract_args::<4>(env, info);
    let Some(sock_str) = arg_string(env, args[0]) else {
        return js_null(env);
    };
    let Some(method_str) = arg_string(env, args[1]) else {
        return js_null(env);
    };
    let params_raw = arg_string(env, args[2]).unwrap_or_else(|| "{}".to_string());
    let timeout_ms = arg_usize(env, args[3], 1800).max(100) as u64;
    let Ok(params_val) = parse_json(&params_raw) else {
        return js_null(env);
    };
    let Ok(mut stream) = UnixStream::connect(Path::new(&sock_str)) else {
        return js_null(env);
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms)));
    let mut req = BTreeMap::new();
    req.insert("id".to_string(), JsonValue::Number(1.0));
    req.insert("method".to_string(), JsonValue::Str(method_str));
    req.insert("params".to_string(), params_val);
    let mut payload = JsonValue::Object(req).to_json_string();
    payload.push('\n');
    if stream.write_all(payload.as_bytes()).is_err() || stream.flush().is_err() {
        return js_null(env);
    }
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return js_null(env);
    }
    js_str(env, line.trim())
}

unsafe fn export_fn(env: napi_env, exports: napi_value, name: &str, cb: napi_callback) {
    let Ok(cname) = CString::new(name) else {
        return;
    };
    let mut fn_val: napi_value = std::ptr::null_mut();
    if napi_create_function(
        env,
        cname.as_ptr(),
        name.len(),
        cb,
        std::ptr::null_mut(),
        &mut fn_val,
    ) == 0
        && !fn_val.is_null()
    {
        let _ = napi_set_named_property(env, exports, cname.as_ptr(), fn_val);
    }
}

unsafe extern "C" fn init_module(env: napi_env, exports: napi_value) -> napi_value {
    export_fn(env, exports, "engineInfoJson", Some(cb_engine_info));
    export_fn(env, exports, "readTailUtf8", Some(cb_read_tail_utf8));
    export_fn(
        env,
        exports,
        "readHeadTailUtf8Json",
        Some(cb_read_head_tail_utf8),
    );
    export_fn(
        env,
        exports,
        "collectSubagentPrefixesJson",
        Some(cb_collect_subagents),
    );
    export_fn(
        env,
        exports,
        "decodeAntigravityDbStepsJson",
        Some(cb_decode_agy_db),
    );
    export_fn(env, exports, "diffLineArraysJson", Some(cb_diff_lines_json));
    export_fn(env, exports, "extractZipXmlJson", Some(cb_extract_zip_xml));
    export_fn(env, exports, "ecosystemFsPulse", Some(cb_fs_pulse));
    export_fn(
        env,
        exports,
        "inspectAgyDbFirstUserTurn",
        Some(cb_inspect_agy_first_user),
    );
    export_fn(
        env,
        exports,
        "readOrcaDomainSessionsJson",
        Some(cb_read_orca_domain_sessions),
    );
    export_fn(
        env,
        exports,
        "readOrcaDomainSessionTurnsJson",
        Some(cb_read_orca_domain_turns),
    );
    export_fn(
        env,
        exports,
        "reconcileEcosystemDbsJson",
        Some(cb_reconcile_ecosystem_dbs),
    );
    export_fn(env, exports, "omniSearchJson", Some(cb_omni_search));
    export_fn(
        env,
        exports,
        "analyzeProjectEvolutionJson",
        Some(cb_analyze_project_evolution),
    );
    export_fn(
        env,
        exports,
        "isFileFlockHeld",
        Some(cb_is_file_flock_held),
    );
    export_fn(
        env,
        exports,
        "extractZipXmlBufferJson",
        Some(cb_extract_zip_xml_buffer),
    );
    export_fn(
        env,
        exports,
        "hydrateAgyFullStepsJson",
        Some(cb_hydrate_agy_full_steps),
    );
    export_fn(
        env,
        exports,
        "parseCliStreamLineJson",
        Some(cb_parse_cli_stream_line),
    );
    export_fn(
        env,
        exports,
        "readLiveTurnStateJson",
        Some(cb_read_live_turn_state),
    );
    export_fn(
        env,
        exports,
        "listLiveTurnStatesJson",
        Some(cb_list_live_turn_states),
    );
    export_fn(
        env,
        exports,
        "findLiveTurnStateJson",
        Some(cb_find_live_turn_state),
    );
    export_fn(
        env,
        exports,
        "callDaemonSyncJson",
        Some(cb_call_daemon_sync),
    );
    exports
}

const MOD_NAME: &[u8] = b"mhh_napi\0";
const FILE_NAME: &[u8] = b"mhh_napi.rs\0";

#[cfg(target_os = "macos")]
#[used]
#[link_section = "__DATA,__mod_init_func"]
static INIT_ARRAY: unsafe extern "C" fn() = register_napi_addon;

#[cfg(not(target_os = "macos"))]
#[used]
#[link_section = ".init_array"]
static INIT_ARRAY: unsafe extern "C" fn() = register_napi_addon;

static mut MODULE_DESC: napi_module = napi_module {
    nm_version: 1,
    nm_flags: 0,
    nm_filename: FILE_NAME.as_ptr() as *const c_char,
    nm_register_func: Some(init_module),
    nm_modname: MOD_NAME.as_ptr() as *const c_char,
    nm_priv: std::ptr::null_mut(),
    reserved: [std::ptr::null_mut(); 4],
};

unsafe extern "C" fn register_napi_addon() {
    napi_module_register(&raw mut MODULE_DESC);
}
