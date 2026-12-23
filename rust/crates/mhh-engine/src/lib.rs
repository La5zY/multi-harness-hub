//! [ZH] Multi-Harness Hub 原生 Rust 核心引擎（`mhh-engine`）
//! [EN] Multi-Harness Hub native Rust core engine (`mhh-engine`): zero-GC `mmap` I/O, direct `libsqlite3` + wire Protobuf decoding, Myers/CJK diff + `libz` ZIP XML extraction, `flock` WAL queue, and bounded byte-budget LRU cache.

pub mod cache;
pub mod diff;
pub mod evolution;
pub mod json;
pub mod mmap_scan;
pub mod ontology;
pub mod prompt_queue;
pub mod search;
pub mod sqlite_proto;
pub mod turn_supervisor;

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn json_roundtrip_handles_cjk_and_surrogates() {
        let input = r#"{"title":"多智能体协同 🚀","count":42,"ok":true,"items":["a","b\nc"]}"#;
        let parsed = json::parse_json(input).expect("parse json");
        assert_eq!(
            parsed.get("title").and_then(|v| v.as_str()),
            Some("多智能体协同 🚀")
        );
        assert_eq!(parsed.get("count").and_then(|v| v.as_i64()), Some(42));
        let dumped = parsed.to_json_string();
        let reparsed = json::parse_json(&dumped).expect("reparse json");
        assert_eq!(parsed, reparsed);
    }

    #[test]
    fn bounded_cache_enforces_byte_and_entry_budget() {
        let mut cache = cache::BoundedByteCache::new(3, 100);
        cache.insert("k1".to_string(), "v1".to_string(), 30);
        cache.insert("k2".to_string(), "v2".to_string(), 30);
        cache.insert("k3".to_string(), "v3".to_string(), 30);
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.used_bytes(), 90);
        // Oversized (> 50% budget) item must be rejected without evicting existing entries
        cache.insert("huge".to_string(), "x".repeat(80), 80);
        assert_eq!(cache.len(), 3);
        // Inserting k4 within budget evicts oldest k1
        let _ = cache.get(&"k1".to_string()); // refresh k1 so k2 becomes oldest
        cache.insert("k4".to_string(), "v4".to_string(), 35);
        assert!(cache.get(&"k2".to_string()).is_none());
        assert_eq!(cache.get(&"k1".to_string()), Some("v1".to_string()));
        assert!(cache.used_bytes() <= 100);
    }

    #[test]
    fn mmap_head_tail_and_subagent_scanner_work_zero_copy() {
        let tmp = std::env::temp_dir().join(format!("mhh-rust-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let log_dir = tmp
            .join(".gemini")
            .join("antigravity")
            .join("brain")
            .join("f73f3c53-1111-2222-3333-444455556666")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        let tlog = log_dir.join("transcript.jsonl");
        fs::write(
            &tlog,
            r#"{"type":"SYSTEM_MESSAGE","content":"[Message] timestamp=2026-12-21T00:00:00Z sender=fe53cfb3-a772-439e-9366-3953d2a29ed0\nHello"}"#,
        )
        .unwrap();

        let subs = mmap_scan::collect_subagent_prefixes(&tmp);
        assert_eq!(subs, vec!["f73f3c53".to_string()]);

        let sample = tmp.join("sample.jsonl");
        fs::write(&sample, "HEAD_LINE_1\nMIDDLE_BODY_2\nTAIL_END_3\n").unwrap();
        let tail = mmap_scan::mmap_read_tail_utf8(&sample, 11);
        assert_eq!(tail, "TAIL_END_3\n");
        let ht = mmap_scan::mmap_read_head_tail_utf8(&sample, 12, 11, 16).unwrap();
        assert_eq!(ht.head, "HEAD_LINE_1\n");
        assert_eq!(ht.tail, "TAIL_END_3\n");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn myers_cjk_diff_and_inline_tokens_match_universal_diff_contract() {
        let old_lines = vec![
            "标题：旧架构".to_string(),
            "常驻内存 120MB".to_string(),
            "保留尾部".to_string(),
        ];
        let new_lines = vec![
            "标题：Rust 新架构".to_string(),
            "常驻内存 8MB".to_string(),
            "保留尾部".to_string(),
        ];
        let res = diff::diff_line_arrays_to_json(&old_lines, &new_lines, 1, 1);
        assert_eq!(res.get("added").and_then(|v| v.as_usize()), Some(2));
        assert_eq!(res.get("deleted").and_then(|v| v.as_usize()), Some(2));
        let items = res.get("items").and_then(|v| v.as_array()).unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].get("type").and_then(|v| v.as_str()), Some("mod"));
        assert_eq!(items[2].get("type").and_then(|v| v.as_str()), Some("eq"));
    }

    #[test]
    fn prompt_queue_flock_atomic_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("mhh-rust-q-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let initial = prompt_queue::read_prompt_queue_snapshot(&tmp).unwrap();
        assert_eq!(initial.get("version").and_then(|v| v.as_i64()), Some(1));

        let next = json::parse_json(
            r#"{"version":1,"sessions":{"agy:123":{"items":[{"id":"pq_1","text":"ship rust","status":"queued"}]}}}"#,
        )
        .unwrap();
        prompt_queue::atomic_write_prompt_queue_snapshot(&tmp, &next).unwrap();
        let loaded = prompt_queue::read_prompt_queue_snapshot(&tmp).unwrap();
        assert_eq!(loaded, next);

        // Stale 0-byte lock file without active kernel flock must report `false`, while live FlockGuard reports `true`
        let stale_lock = tmp.join("presence-stale.lock");
        fs::write(&stale_lock, b"").unwrap();
        assert!(!prompt_queue::is_file_flock_held(&stale_lock));
        {
            let _held = prompt_queue::FlockGuard::acquire(&stale_lock, true).unwrap();
            assert!(prompt_queue::is_file_flock_held(&stale_lock));
        }
        assert!(!prompt_queue::is_file_flock_held(&stale_lock));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn proto_step_decoder_and_rss_telemetry_work() {
        assert!(cache::query_process_rss_bytes() > 0);
        // Build a synthetic step_type=14 protobuf payload: field 19 (tag 0x9a, 0x01) -> field 2 (tag 0x12) -> "Hello Rust"
        let msg = b"Hello Rust";
        let mut inner = vec![0x12, msg.len() as u8];
        inner.extend_from_slice(msg);
        let mut outer = vec![0x9a, 0x01, inner.len() as u8];
        outer.extend_from_slice(&inner);
        let step = sqlite_proto::decode_single_agy_step_blob(14, &outer).unwrap();
        assert_eq!(
            step.get("rawUser").and_then(|v| v.as_str()),
            Some("Hello Rust")
        );

        let (t1, o1) = ontology::extract_clean_human_title(
            "修复工作区板点击跳转\n\n<prior_conversation_context origin=\"Coding-Multi-Harness Hub\">\nhistory\n</prior_conversation_context>",
        );
        assert_eq!(t1, "修复工作区板点击跳转");
        assert_eq!(o1, "Coding-Multi-Harness Hub");

        let (t2, o2) = ontology::extract_clean_human_title(
            "# Conversation Context (Organize)\nAssistant: old\n\n# Current User Instruction\n再次整理静水流深目录",
        );
        assert_eq!(t2, "再次整理静水流深目录");
        assert_eq!(o2, "Organize");
    }

    #[test]
    fn omni_search_and_stem_cell_evolution_work_across_cjk_memory_sessions_and_code() {
        let tmp = std::env::temp_dir().join(format!("mhh-rust-omni-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let proj = tmp.join("demo-hub");
        fs::create_dir_all(proj.join("src")).unwrap();
        fs::write(
            proj.join("SHARED_MEMORY.md"),
            "# 架构约定\n全局搜索统一收敛到单一入口，由 Rust 混合索引驱动。\n",
        )
        .unwrap();
        fs::write(
            proj.join("src").join("omniEngine.js"),
            "const fs = require('node:fs');\nexport function launchOmniSpotlight(query) {\n  const m = new Map();\n  return fs.readFileSync(query, 'utf8').split('\\n');\n}\n",
        )
        .unwrap();

        let payload = format!(
            r#"{{"query":"launchOmniSpotlight","domain":"all","baseHome":"{}","projects":[{{"name":"demo-hub","path":"{}"}}],"sessions":[{{"id":"s1","harness":"codex","title":"重构全局搜索 Spotlight","summary":"接入 launchOmniSpotlight 实时预览","projectName":"demo-hub","projectPath":"{}"}}]}}"#,
            tmp.display(),
            proj.display(),
            proj.display()
        );
        let res = search::execute_omni_search(&payload);
        assert_eq!(res.get("ok").and_then(|v| v.as_bool()), Some(true));
        let items = res.get("items").and_then(|v| v.as_array()).unwrap();
        assert!(items.len() >= 2);
        assert_eq!(items[0].get("domain").and_then(|v| v.as_str()), Some("files"));
        assert_eq!(items[0].get("line").and_then(|v| v.as_usize()), Some(2));

        let cjk_payload = format!(
            r#"{{"query":"全局搜索统一收敛","domain":"memory","baseHome":"{}","projects":[{{"name":"demo-hub","path":"{}"}}],"sessions":[]}}"#,
            tmp.display(),
            proj.display()
        );
        let cjk_res = search::execute_omni_search(&cjk_payload);
        let cjk_items = cjk_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert_eq!(cjk_items.len(), 1);
        assert_eq!(cjk_items[0].get("domain").and_then(|v| v.as_str()), Some("memory"));

        // Verify centralized project-memory bucket + session-groups.json memory notes + clean JSONL prose excerpt
        let bucket = tmp
            .join(".multi-harness-hub")
            .join("project-memory")
            .join("demo-hub-28efd6c0f59ab9b0631282a2fb78383f341df20c8b697ff37d54d45eba69fee8");
        fs::create_dir_all(&bucket).unwrap();
        fs::write(
            bucket.join(".hub-project-owner-v2.json"),
            format!(r#"{{"owner":"path:{}"}}"#, proj.display()),
        )
        .unwrap();
        fs::write(
            bucket.join("SHARED_MEMORY.md"),
            "# 核心准则\n跨模型共享记忆零污染落盘于集中式存储桶。\n",
        )
        .unwrap();
        fs::write(
            tmp.join(".multi-harness-hub").join("session-groups.json"),
            r#"{"version":1,"groups":[{"targetKey":"codex:s1","sourceKeys":[],"memory":[{"id":"m1","kind":"decision","text":"统一使用分界缝向右延展的悬浮简报抽屉"}]}]}"#,
        )
        .unwrap();

        let bucket_q = format!(
            r#"{{"query":"集中式存储桶","domain":"memory","baseHome":"{}","projects":[],"sessions":[]}}"#,
            tmp.display()
        );
        let bucket_res = search::execute_omni_search(&bucket_q);
        assert_eq!(
            bucket_res.get("items").and_then(|v| v.as_array()).unwrap().len(),
            1
        );

        let sg_q = format!(
            r#"{{"query":"分界缝向右延展","domain":"memory","baseHome":"{}","projects":[],"sessions":[]}}"#,
            tmp.display()
        );
        let sg_res = search::execute_omni_search(&sg_q);
        assert_eq!(
            sg_res.get("items").and_then(|v| v.as_array()).unwrap().len(),
            1
        );

        let chat_log = tmp.join("chat.jsonl");
        fs::write(
            &chat_log,
            r#"{"type":"response_item","payload":{"role":"assistant","content":[{"type":"output_text","text":"收到你的神秘电波，立刻开始多账号索引验证。"}]}}"#,
        )
        .unwrap();
        let sess_q = format!(
            r#"{{"query":"神秘电波","domain":"sessions","baseHome":"{}","projects":[],"sessions":[{{"id":"s-wave","harness":"antigravity","title":"Friendly Greeting","filePath":"{}"}}]}}"#,
            tmp.display(),
            chat_log.display()
        );
        let sess_res = search::execute_omni_search(&sess_q);
        let sess_items = sess_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert_eq!(sess_items.len(), 1);
        let snip = sess_items[0].get("snippet").and_then(|v| v.as_str()).unwrap();
        assert!(snip.contains("神秘电波"));
        assert!(!snip.contains("response_item"));

        // Ensure evolution audit scores >2.5KB candidate file
        let padded = format!("{}\n{}", fs::read_to_string(proj.join("src").join("omniEngine.js")).unwrap(), "// pad\n".repeat(420));
        fs::write(proj.join("src").join("omniEngine.js"), padded).unwrap();
        let evo_payload = format!(r#"{{"projectPath":"{}"}}"#, proj.display());
        let evo = evolution::analyze_project_evolution(&evo_payload);
        assert_eq!(evo.get("ok").and_then(|v| v.as_bool()), Some(true));
        assert!(evo.get("sevenTierCascade").and_then(|v| v.as_array()).unwrap().len() == 7);

        // Verify centralized Hub memory buckets & 3D Tesseract session-groups.json memory notes recall
        let mem_bucket = tmp.join(".multi-harness-hub").join("memory").join("global-bucket");
        fs::create_dir_all(&mem_bucket).unwrap();
        fs::write(
            mem_bucket.join("CONTEXT.md"),
            "Cross-vendor Substack digest routing invariant.\n",
        )
        .unwrap();
        fs::write(
            tmp.join(".multi-harness-hub").join("session-groups.json"),
            r#"{"version":1,"groups":[{"targetKey":"codex:019b-sess-1","sourceKeys":["codex:019b-sess-1"],"memory":[{"id":"note-11111111-2222-3333-4444-555555555555","custom":true,"kind":"decision","pinned":true,"text":"始终保持与 Orca 字体渲染设置 100% 同步"}]}]}"#,
        )
        .unwrap();

        let sg_payload = format!(
            r#"{{"query":"字体渲染设置","domain":"memory","baseHome":"{}","projects":[],"sessions":[]}}"#,
            tmp.display()
        );
        let sg_res = search::execute_omni_search(&sg_payload);
        let sg_items = sg_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert!(!sg_items.is_empty());
        assert_eq!(sg_items[0].get("sessionId").and_then(|v| v.as_str()), Some("019b-sess-1"));

        // Verify fuzzy matching: 1-edit typo (`subtsack` -> `Substack`), camelCase subsequence (`oeng` -> `omniEngine.js`),
        // non-contiguous CJK subsequence (`全局收敛` -> `全局搜索统一收敛`), and strict top-to-bottom score DESC ranking
        let typo_q = format!(
            r#"{{"query":"subtsack","domain":"all","baseHome":"{}","projects":[{{"name":"demo-hub","path":"{}"}}],"sessions":[]}}"#,
            tmp.display(),
            proj.display()
        );
        let typo_res = search::execute_omni_search(&typo_q);
        let typo_items = typo_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert!(
            !typo_items.is_empty(),
            "1-edit typo `subtsack` must recall `Substack` memory record"
        );

        let subseq_q = format!(
            r#"{{"query":"oeng","domain":"all","baseHome":"{}","projects":[{{"name":"demo-hub","path":"{}"}}],"sessions":[]}}"#,
            tmp.display(),
            proj.display()
        );
        let subseq_res = search::execute_omni_search(&subseq_q);
        let subseq_items = subseq_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert!(
            subseq_items
                .iter()
                .any(|it| it.get("title").and_then(|v| v.as_str()).unwrap_or("").contains("omniEngine")),
            "CamelCase subsequence `oeng` must recall `omniEngine.js`"
        );

        let cjk_fuzzy_q = format!(
            r#"{{"query":"全局收敛","domain":"all","baseHome":"{}","projects":[{{"name":"demo-hub","path":"{}"}}],"sessions":[{{"id":"s-wave","harness":"antigravity","title":"Friendly Greeting","filePath":"{}"}}]}}"#,
            tmp.display(),
            proj.display(),
            chat_log.display()
        );
        let cjk_fuzzy_res = search::execute_omni_search(&cjk_fuzzy_q);
        let cjk_fuzzy_items = cjk_fuzzy_res.get("items").and_then(|v| v.as_array()).unwrap();
        assert!(
            !cjk_fuzzy_items.is_empty(),
            "Non-contiguous CJK subsequence `全局收敛` must recall `全局搜索统一收敛`"
        );
        for pair in cjk_fuzzy_items.windows(2) {
            let s0 = pair[0].get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let s1 = pair[1].get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
            assert!(s0 >= s1, "Omni-Search items must be strictly sorted by relevance score DESC");
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn turn_supervisor_parses_three_vendor_streams_and_supervises_turns_zero_node() {
        let tmp = std::env::temp_dir().join(format!("mhh-rust-turn-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 1) Antigravity + Claude + Codex NDJSON stream parsing & edit delta estimation
        let mut acc = turn_supervisor::StreamAccumulator::default();
        assert!(!turn_supervisor::parse_cli_stream_ndjson_line(
            r#"{"event":"init","conversation_id":"11111111-2222-3333-4444-555555555555"}"#,
            &mut acc
        ));
        assert_eq!(
            acc.spawned_conversation_id,
            "11111111-2222-3333-4444-555555555555"
        );
        assert!(turn_supervisor::parse_cli_stream_ndjson_line(
            r#"{"event":"step_update","step_update":{"thinking_delta":"正在使用 Rust ","tool_calls":[{"name":"update_steps","args":{"steps":[{"title":"原生流解析","status":"in_progress"}]}},{"name":"edit_file","args":{"Path":"/tmp/demo.rs","Target":"old\nsame","Replacement":"new1\nnew2\nsame"}}]}}"#,
            &mut acc
        ));
        assert_eq!(acc.thoughts, vec!["正在使用 Rust ".to_string()]);
        assert_eq!(acc.checklist.len(), 1);
        assert_eq!(acc.tools.len(), 1);
        assert!(acc.tools[0].is_edit);
        assert_eq!(acc.tools[0].added, 2);
        assert_eq!(acc.tools[0].deleted, 1);

        assert!(turn_supervisor::parse_cli_stream_ndjson_line(
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Rust 零进程开销督导完成"}}"#,
            &mut acc
        ));
        assert_eq!(acc.final_text, "Rust 零进程开销督导完成");

        // 2) Full `TurnSupervisorRegistry` end-to-end turn execution + companion + queue settlement
        let fake_cli = tmp.join("fake-codex.sh");
        fs::write(
            &fake_cli,
            "#!/bin/sh\necho '{\"thread_id\":\"th-rust-1\"}'\necho '{\"type\":\"item.completed\",\"item\":{\"type\":\"reasoning\",\"text\":\"Checking zero-GC turn thread\"}}'\necho '{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"PONG_FROM_RUST_SUPERVISOR\"}}'\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_cli, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let hub_dir = tmp.join(".multi-harness-hub");
        fs::create_dir_all(&hub_dir).unwrap();
        fs::write(
            hub_dir.join("prompt-queues.json"),
            r#"{"version":1,"queues":{"codex:sess-r1":[{"id":"pq-1","status":"dispatching","requestId":"req-r1","prompt":"ping"}]}}"#,
        )
        .unwrap();

        let reg = std::sync::Arc::new(turn_supervisor::TurnSupervisorRegistry::new());
        let job = json::parse_json(&format!(
            r#"{{"mode":"inspectorTurn","requestId":"req-r1","sessionKey":"codex:sess-r1","sourceHarness":"codex","sessionId":"sess-r1","targetHarness":"codex","harnessDisplayName":"Codex","cwd":"{}","cliBin":"{}","userBody":"ping","boundQueueItemId":"pq-1","spec":{{"modelLabel":"gpt-6.3-astra","cliModelId":"gpt-6.3-astra","thinkingEffort":"high","fastMode":false}},"attempts":{{"primary":{{"allowDirectResume":false,"baselineNativeTurns":0,"isFallbackAttempt":false,"omitModelFlag":false,"cliArgs":["exec"]}}}}}}"#,
            tmp.display(),
            fake_cli.display()
        ))
        .unwrap();

        let started = reg.start_turn(job, &tmp).expect("start_turn");
        assert_eq!(started.get("ok").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            started.get("supervisorEngine").and_then(|v| v.as_str()),
            Some("rust-daemon")
        );

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        let mut final_st = None;
        while std::time::Instant::now() < deadline {
            if let Some(st) = turn_supervisor::read_live_turn_state("req-r1", &tmp) {
                if st.get("running").and_then(|v| v.as_bool()) == Some(false) {
                    final_st = Some(st);
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let st = final_st.expect("turn finished");
        assert_eq!(st.get("phase").and_then(|v| v.as_str()), Some("done"));
        assert_eq!(
            st.get("snapshot")
                .and_then(|s| s.get("body"))
                .and_then(|v| v.as_str()),
            Some("PONG_FROM_RUST_SUPERVISOR")
        );
        let q_after = fs::read_to_string(hub_dir.join("prompt-queues.json")).unwrap();
        assert!(!q_after.contains("pq-1"), "Settled queue item must be removed");

        // 3) `hydrate_truncated_steps_from_full_jsonl` zero-split step hydration
        let full_jsonl = tmp.join("transcript_full.jsonl");
        fs::write(
            &full_jsonl,
            "{\"step_index\":1,\"content\":\"keep ignore\"}\n{\"step_index\":7,\"content\":\"FULL_USER_BODY\",\"thinking\":\"FULL_COT_TEXT\"}\n",
        )
        .unwrap();
        let hydrated = mmap_scan::hydrate_truncated_steps_from_full_jsonl(&full_jsonl, 1024 * 1024, &[7]);
        assert_eq!(
            hydrated
                .get("7")
                .and_then(|e| e.get("content"))
                .and_then(|v| v.as_str()),
            Some("FULL_USER_BODY")
        );
        assert_eq!(
            hydrated
                .get("7")
                .and_then(|e| e.get("thinking"))
                .and_then(|v| v.as_str()),
            Some("FULL_COT_TEXT")
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
