// 合并历史以只读方式浏览；分页游标保存在扩展宿主。
"use strict";

const fs = require("node:fs");
const { isPrivateCodexItem } = require("../core/nativePublicHistory");
const path = require("node:path");
const crypto = require("node:crypto");

const { normalizeClaudePublicRecord } = require("../core/claudePublicHistory");
const { normalizeAntigravityPublicRecord } = require("../core/antigravityPublicHistory");
const { querySqliteRows } = require("../core/sqlite");

const { imageCandidates, inspectImage } = require("./mergedHistoryImages");

const PAGE_ITEMS = 40;
const TEXT_CHUNK = 12000;
const SECRET_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client_secret|private_key|(?:.*[_-])?(?:token|api[_-]?key|access[_-]?key))$/i;
const INTERNAL_KEY = /^(?:encrypted(?:_.*)?|reasoning(?:_.*)?|internal_chat_message_metadata_passthrough|system|developer|system_prompt|developer_instructions|thinking|redacted_thinking|signature)$/i;

// 遮盖公开文本中的常见凭证和内嵌二进制数据。
function redact(text) {
  return String(text ?? "")
    .replace(/(^|\n)([ \t]*(?:set-cookie|cookie)\s*:\s*)[^\r\n]*/gi, "$1$2[redacted]")
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.~-]+/gi, "[redacted]")
    .replace(/\b(?:sk-[A-Za-z\d_-]{10,}|gh[pousr]_[A-Za-z\d_]{10,}|github_pat_[A-Za-z\d_]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z\d_-]+\.eyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+)\b/g, "[redacted]")
    .replace(/((?:\b[\w-]{1,64}[_-])?(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/data:[\w.+/-]+(?:;[\w=.+/-]+)*;base64,[A-Za-z\d+/=\r\n]+/gi, "[embedded native attachment]");
}

// 从原生附件描述中选取可显示的名称、路径或 ID。
function attachment(value) {
  if (typeof value === "string") return /^data:/i.test(value) ? "[embedded native attachment]" : redact(value);
  return redact(value?.filename || value?.name || value?.path || value?.file_id || value?.url || "embedded native attachment");
}

// 格式化工具参数和结果，同时过滤嵌套对象中的私密内容。
function printable(value) {
  if (typeof value === "string") {
    if (/^\s*[{[]/.test(value)) {
      try { return printable(JSON.parse(value)); } catch { /* ordinary command output */ }
    }
    return redact(value);
  }
  if (value == null) return "";
  const result = JSON.stringify(value, (key, val) => {
    if (SECRET_KEY.test(key)) return "[redacted]";
    if (INTERNAL_KEY.test(key)) return undefined;
    if (val && typeof val === "object" && ["image","input_image","output_image"].includes(val.type)) return "[Native attachment] " + attachment(val.path || val.file_id || val.image_url || val);
    if (val && typeof val === "object" && (["system", "developer"].includes(val.role) ||
      ["reasoning", "analysis", "thinking", "redacted_thinking"].includes(val.type) || val.channel === "analysis")) return "[private content omitted]";
    return typeof val === "string" ? redact(val) : val;
  }, 2);
  return result || "";
}

// 按原始顺序拼接 Codex 公开消息的文本和附件引用。
function content(parts) {
  if (!Array.isArray(parts)) return printable(parts);
  return parts.map((p) => {
    if (typeof p === "string") return redact(p);
    if (["input_text", "output_text", "text"].includes(p?.type)) return redact(p.text);
    if (["input_image", "input_audio", "input_file", "image", "file"].includes(p?.type)) {
      return "[Native attachment] " + attachment(p.filename || p.path || p.file_id || p.image_url || p.audio_url || p.file_url || p);
    }
    return "";
  }).filter(Boolean).join("\n");
}

// 从 Codex 原始事件中提取允许展示的字段，并标记可能重复的镜像消息。
function publicEntry(record) {
  const p = record?.payload;
  if (!p || isPrivateCodexItem(p)) return null;
  let label, body, mirror, refs = [];
  if (record.type === "event_msg" && ["user_message", "agent_message"].includes(p.type)) {
    label = p.type === "user_message" ? "User" : "Assistant";
    body = redact(p.message);
    refs = [p.images, p.local_images, p.attachments].filter(Array.isArray).flat().map(attachment);
    mirror = body;
    if (refs.length) body += "\n" + refs.map((r) => "[Native attachment] " + r).join("\n");
  } else if (record.type === "response_item") {
    if (p.type === "message" && ["user", "assistant"].includes(p.role)) {
      label = p.role === "user" ? "User" : "Assistant";
      body = content(p.content);
      refs = Array.isArray(p.content) ? p.content.filter((c) => ["input_image", "input_audio", "input_file", "image", "file"].includes(c?.type)).map((c) => content([c]).slice("[Native attachment] ".length)) : [];
      mirror = Array.isArray(p.content) ? content(p.content.filter((c) => ["input_text","output_text","text"].includes(c?.type))) : body;
    } else if (["function_call", "custom_tool_call", "local_shell_call", "web_search_call", "tool_search_call", "image_generation_call"].includes(p.type)) {
      label = "Tool call · " + redact(p.name || p.type);
      body = printable(p.arguments ?? p.input ?? p.action ?? p.revised_prompt);
      if (p.type === "image_generation_call" && p.result) body += "\n[Native attachment] generated image";
    } else if (["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(p.type)) {
      label = "Tool result";
      body = printable(p.output ?? p.tools);
    } else return null;
  } else return null;
  if (mirror !== undefined && /^\s*(?:<environment_context>|<permissions instructions>|<subagent_notification>|# AGENTS\.md instructions\s*\n\s*<INSTRUCTIONS>)/i.test(mirror)) return null;
  if (p.call_id) label += " · " + redact(p.call_id);
  return { label, body, timestamp: typeof record.timestamp === "string" ? record.timestamp : "", mirror, refs };
}

// 逐行读取快照内的 JSONL，以原始字节记录分页位置，兼容 CRLF 和多字节字符。
async function* records(filePath, start, end, identity) {
  if (start >= end) return;
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let stream;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < end || (identity && (identity.dev !== stat.dev || identity.ino !== stat.ino))) throw Error("Transcript changed");
    stream = handle.createReadStream({ start, end: end - 1 });
  } catch (err) {
    await handle.close();
    throw err;
  }
  let chunks = [], size = 0, offset = start;
  try {
    for await (const buffer of stream) {
      let i = 0;
      while (i < buffer.length) {
        const lf = buffer.indexOf(10, i);
        const part = buffer.subarray(i, lf < 0 ? buffer.length : lf);
        chunks.push(part);
        size += part.length;
        if (lf < 0) break;
        yield { text: Buffer.concat(chunks, size).toString(), offset, next: offset + size + 1 };
        offset += size + 1;
        chunks = []; size = 0; i = lf + 1;
      }
    }
    if (size) yield { text: Buffer.concat(chunks, size).toString(), offset, next: end };
  } finally { stream.destroy(); }
}

// 按会话所属宿主选择公开记录解析器，检查记录归属。
function normalizeEntry(source, record) {
  if (!record || typeof record !== "object") return null;
  let entry;
  if (source.harness === "claude") {
    if (source.nativeId && record.sessionId && record.sessionId !== source.nativeId) return null;
    entry = normalizeClaudePublicRecord(record, printable);
  } else if (source.harness === "antigravity") {
    entry = normalizeAntigravityPublicRecord(record, printable);
  } else {
    return publicEntry(record);
  }
  return entry && { ...entry, body: redact(entry.body), label: redact(entry.label) };
}

// 从游标开始生成可见条目，合并镜像消息并将长文本分段。
async function* visible(source, cursor) {
  let last = cursor.last;
  for await (const row of records(source.filePath, cursor.offset, source.end, source.identity)) {
    let record;
    try { record = JSON.parse(row.text); } catch {
      yield { label: "History notice", body: "Unreadable native record.", timestamp: "", after: { offset: row.next, last } };
      continue;
    }
    let entry = normalizeEntry(source, record);
    if (!entry) continue;
    const images = imageCandidates(record, source.harness);
    const before = last;
    if (entry.mirror !== undefined) {
      const hash = crypto.createHash("sha256").update(entry.label + "\n" + entry.mirror).digest("hex");
      if (last?.hash === hash && last.type !== record.type) {
        const additional = entry.refs.filter((ref) => !last.refs.includes(ref));
        const newImages = images.length > 0 && !last.hasImages;
        last = null;
        if (!additional.length && !newImages) continue;
        entry = { ...entry, label: "Native attachments", body: additional.join("\n") };
      } else {
        last = { hash, type: record.type, refs: entry.refs, hasImages: images.length > 0 };
      }
    }
    const { label, body, timestamp } = entry;
    let char = row.offset === cursor.offset ? cursor.char || 0 : 0;
    do {
      let next = Math.min(char + TEXT_CHUNK, body.length);
      if (next < body.length && /[\uD800-\uDBFF]/.test(body[next - 1])) next--;
      const more = next < body.length;
      yield { label, body: body.slice(char, next), timestamp, continued: char > 0,
        ...(char === 0 && images.length ? { media: { offset: row.offset, end: row.next, hash: crypto.createHash("sha256").update(row.text).digest("hex"), count: images.length } } : {}),
        after: more ? { offset: row.offset, char: next, last: before } : { offset: row.next, last } };
      char = next;
    } while (char < body.length);
  }
}

// 依时间合并各来源的下一条记录，返回当前页及后续游标。
async function readMergedPage(sources, cursors = sources.map(() => ({ offset: 0 })), limit = PAGE_ITEMS) {
  const streams = sources.map((source, i) => source.db ? attachmentRefs(source, cursors[i]) : source.notice ? historyNotice(source, cursors[i]) : visible(source, cursors[i]));
  const after = cursors.slice();
  const items = [];
  try {
    const heads = await Promise.all(streams.map((s) => s.next()));
    while (items.length < limit) {
      let selected = -1;
      for (let i = 0; i < heads.length; i++) {
        if (!heads[i].done && (selected < 0 || (Date.parse(heads[i].value.timestamp) || 0) < (Date.parse(heads[selected].value.timestamp) || 0))) selected = i;
      }
      if (selected < 0) break;
      const { after: next, ...item } = heads[selected].value;
      items.push({ ...item, source: sources[selected].id });
      after[selected] = next;
      heads[selected] = await streams[selected].next();
    }
    for (let i = 0; i < heads.length; i++) {
      if (heads[i].done && !sources[i].db) after[i] = { offset: sources[i].end };
    }
    return { items, after, hasNext: heads.some((h) => !h.done) };
  } finally { await Promise.all(streams.map((s) => s.return())); }
}

// 将来源不可用等提示作为独立条目显示一次。
async function* historyNotice(source, cursor) {
  if (cursor.offset === 0) yield { label: "History notice", body: source.notice, timestamp: "", after: { offset: 1 } };
}

// 在固定快照范围内分页查询独立存储的原生附件，仅提取当前线程的引用元数据。
async function* attachmentRefs(source, cursor) {
  let rowid = cursor.offset;
  while (rowid < source.end) {
    const rows = querySqliteRows(source.db, `SELECT rowid, id, attachment_type, created_at,
      CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload, '$.filename'), json_extract(payload, '$.path')) END AS ref
      FROM thread_attachments WHERE thread_id = ? AND rowid > CAST(? AS INTEGER) AND rowid <= CAST(? AS INTEGER)
      ORDER BY rowid LIMIT 40`, [source.nativeId, String(rowid), String(source.end)]);
    if (rows._hadTransientError) throw Error("Attachment history unavailable");
    if (!rows.length) break;
    for (const row of rows) {
      rowid = row.rowid;
      const value = Number(row.created_at);
      const date = new Date(value < 1e11 ? value * 1000 : value);
      yield { label: "Native attachment · " + redact(row.attachment_type), body: attachment(row.ref || row.id),
        timestamp: Number.isFinite(date.getTime()) ? date.toISOString() : "", after: { offset: rowid } };
    }
  }
}

// 核验原生记录归属并固定日志和附件的读取边界。
async function snapshotSource(source) {
  const id = source.key || source.id;
  const result = [];
  if (typeof source.filePath === "string" && path.isAbsolute(source.filePath) && path.extname(source.filePath) === ".jsonl") {
    try {
      const stat = await fs.promises.stat(source.filePath);
      if (stat.isFile()) {
        let verified = true;
        if (!source.harness || source.harness === "codex") {
          verified = false;
          for await (const row of records(source.filePath, 0, stat.size)) {
            if (!row.text.trim()) continue;
            const record = JSON.parse(row.text);
            verified = record.type === "session_meta" && record.payload?.id === source.id;
            break;
          }
        }
        if (verified) result.push({ id, nativeId: source.id, filePath: source.filePath, harness: source.harness, end: stat.size, identity: { dev: stat.dev, ino: stat.ino } });
      }
    } catch { /* Keep other sources available. */ }
    if (!source.harness || source.harness === "codex") {
      let dir = path.dirname(source.filePath);
      while (path.dirname(dir) !== dir && !["sessions", "archived_sessions"].includes(path.basename(dir))) dir = path.dirname(dir);
      if (path.dirname(dir) !== dir) {
        const db = path.join(path.dirname(dir), "state_5.sqlite");
        const rows = querySqliteRows(db, "SELECT MAX(rowid) AS high FROM thread_attachments WHERE thread_id = ?", [source.id]);
        if (rows._hadTransientError) result.push({ id, end: 1, notice: "Native attachment references could not be read." });
        if (rows[0]?.high) result.push({ id, nativeId: source.id, db, end: rows[0].high });
      }
    }
  }
  if (!result.some((s) => s.filePath)) result.unshift({ id, end: 1, notice: "Public transcript file unavailable for this source." });
  return result;
}

// 在创建合并组前检查来源是否含有可读取的公开记录。
async function isReadablePublicHistory(source) {
  const snapshots = await snapshotSource(source);
  for (const s of snapshots.filter((snap) => snap.filePath)) {
    for await (const entry of visible(s, { offset: 0 })) {
      if (entry.label !== "History notice") return true;
    }
  }
  return false;
}

// 按宿主保存的位置重新读取原记录，校验内容摘要后提取指定图片。
async function loadImage(locator) {
  const { source, offset, end, hash, ordinal } = locator;
  for await (const row of records(source.filePath, offset, end, source.identity)) {
    if (crypto.createHash("sha256").update(row.text).digest("hex") !== hash) break;
    const record = JSON.parse(row.text);
    if (!normalizeEntry(source, record)) break;
    const value = imageCandidates(record, source.harness)[ordinal];
    if (value) return inspectImage(value);
  }
  return { error: "The original record has changed. Refresh history to reload it." };
}

// 生成分页视图和消息桥接脚本，运行时通过文本节点展示记录。
function historyHtml(nonce) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Merged history</title>
<style nonce="${nonce}">body{max-width:60rem;margin:auto;padding:1rem;color:var(--vscode-foreground);font-family:var(--vscode-font-family)}header{position:sticky;top:0;background:var(--vscode-editor-background);padding:.5rem 0;border-bottom:1px solid var(--vscode-panel-border)}nav{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap}button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:1px solid transparent;padding:.3rem .6rem;cursor:pointer}button:focus-visible{outline:2px solid var(--vscode-focusBorder)}button:disabled{opacity:.55}img{display:block;max-width:100%;height:auto;margin:.5rem 0}article{padding:1rem 0;border-bottom:1px solid var(--vscode-panel-border)}h2{font-size:1em}pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}</style></head>
<body><h1 id="heading">Merged history</h1><p>Read-only history. Preview embedded images on demand. Other attachments reference the original threads. Refresh to include newly appended messages. Continue a conversation in its native thread.</p>
<nav id="sources" aria-label="Native threads"></nav><header><nav aria-label="History pages"><button id="prev" disabled>Previous</button><span id="page" aria-live="polite">Loading…</span><button id="next" disabled>Next</button><button id="refresh">Refresh history</button></nav></header>
<main id="items"></main><script nonce="${nonce}">
const api=acquireVsCodeApi(), byId=(id)=>document.getElementById(id);
let labels=new Map(), previews=new Map();
for(const action of ['prev','next','refresh']) byId(action).onclick=()=>{byId('prev').disabled=true;byId('next').disabled=true;api.postMessage({action});};
window.addEventListener('message',({data})=>{
  if(data.type==='init'){
    byId('heading').textContent=data.title; labels=new Map(data.sources.map(s=>[s.id,s.title]));
    byId('sources').replaceChildren();
    if(data.canContinue) for(const source of data.sources.filter(s=>s.id===data.targetKey)){
      const b=document.createElement('button'); b.textContent='Continue · '+source.title;
      b.onclick=()=>api.postMessage({action:'continue',id:source.id});byId('sources').append(b);
    }
  } else if(data.type==='page'){
    byId('page').textContent='Page '+data.page;
    byId('prev').disabled=data.page===1; byId('next').disabled=!data.hasNext;
    const feed=byId('items'); feed.replaceChildren();previews.clear();
    for(const item of data.items){
      const a=document.createElement('article'),h=document.createElement('h2'),p=document.createElement('pre');
      h.textContent=[labels.get(item.source),item.timestamp,item.label,item.continued?'continued':''].filter(Boolean).join(' · ');
      p.textContent=item.body;a.append(h,p);
      for(const [i,token] of (item.images||[]).entries()){
        const b=document.createElement('button'), box=document.createElement('div');
        b.textContent='View image '+(i+1);b.onclick=()=>{b.disabled=true;api.postMessage({action:'image',token});};
        a.append(b,box);previews.set(token,{b,box});
      }
      feed.append(a);
    }
    if(!data.items.length) feed.textContent='No public history records.';
    window.scrollTo(0,0);
  } else if(data.type==='image'){
    const preview=previews.get(data.token); if(!preview)return;
    preview.b.disabled=false;
    if(data.error){preview.box.textContent=data.error;return;}
    for(const other of previews.values())other.box.replaceChildren();
    const img=document.createElement('img');img.alt='Native thread attachment';img.onerror=()=>{preview.box.textContent='Image data could not be decoded.'};img.src=data.url;preview.box.append(img);
  } else if(data.type==='error'){byId('page').textContent=data.text;}
});
api.postMessage({action:'ready'});</script></body></html>`;
}

// 打开只读面板，处理翻页、刷新、图片预览和继续目标会话操作。
function showMergedSessionHistory(vscode, { title, sources, targetId, targetKey, onContinue }) {
  const safeTitle = redact(title || "Merged history");
  const panel = vscode.window.createWebviewPanel("harnessHub.mergedSessionHistory", safeTitle,
    vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
  const names = sources.map(({ id, key, title: name, harness }) => ({ id: key || id, title: redact([harness, name || id].filter(Boolean).join(" · ")) }));
  const target = sources.find((s) => targetKey ? s.key === targetKey : s.id === targetId) || sources[0];
  const nativeTargetKey = target?.key || target?.id;
  const pages = [];
  const images = new Map();
  let loadingImage = false;
  let snapshots, index = 0, hasNext = false, busy = false, disposed = false;
  let refreshQueued = false;
  panel.onDidDispose(() => { disposed = true; refreshQueued = false; });
  const send = (data) => disposed ? false : panel.webview.postMessage(data);
  async function handleMessage(message) {
    if (disposed || !message || typeof message !== "object") return;
    if (message.action === "image") {
      const locator = images.get(message.token);
      if (!locator) return;
      if (loadingImage) { await send({ type: "image", token: message.token, error: "Another image is loading. Try again." }); return; }
      loadingImage = true;
      try {
        await send({ type: "image", token: message.token, ...await loadImage(locator) });
      } catch { await send({ type: "image", token: message.token, error: "Original image unavailable." }); }
      finally { loadingImage = false; }
      return;
    }
    if (message.action === "continue") {
      if (onContinue && target && message.id === nativeTargetKey) {
        try { await onContinue(target.id); } catch { await vscode.window.showErrorMessage("Could not open the original thread."); }
      }
      return;
    }
    if (busy) {
      if (message.action === "refresh") refreshQueued = true;
      return;
    }
    if (!["ready", "prev", "next", "refresh"].includes(message.action)) return;
    busy = true;
    try {
      let target = index;
      if (message.action === "ready") {
        await send({ type: "init", title: safeTitle, sources: names, targetKey: nativeTargetKey, canContinue: Boolean(onContinue) });
      } else if (message.action === "refresh") { snapshots = null; pages.length = 0; target = 0; }
      else if (message.action === "prev" && index > 0) target--;
      else if (message.action === "next" && hasNext) target++;
      else return;
      if (!snapshots) {
        if (disposed) return;
        snapshots = (await Promise.all(sources.map(snapshotSource))).flat();
        pages[0] = snapshots.map(() => ({ offset: 0 }));
      }
      if (disposed) return;
      const page = await readMergedPage(snapshots, pages[target]);
      if (disposed) return;
      pages[target + 1] = page.after;
      index = target; hasNext = page.hasNext;
      images.clear();
      const items = page.items.map(({ media, ...item }) => {
        if (!media) return item;
        const source = snapshots.find((s) => s.filePath && s.id === item.source);
        item.images = Array.from({ length: media.count }, (_, ordinal) => {
          const token = crypto.randomUUID();
          images.set(token, { ...media, source, ordinal });
          return token;
        });
        return item;
      });
      await send({ type: "page", page: index + 1, items, hasNext });
    } catch {
      await send({ type: "error", text: "Could not read the original history. Reopen this view after checking the native rollout files." });
    } finally {
      busy = false;
      if (refreshQueued && !disposed) {
        refreshQueued = false;
        await handleMessage({ action: "refresh" });
      }
    }
  }
  panel.webview.onDidReceiveMessage(handleMessage);
  panel.webview.html = historyHtml(crypto.randomBytes(24).toString("base64"));
  return panel;
}

module.exports = { showMergedSessionHistory, readMergedPage, isReadablePublicHistory };
