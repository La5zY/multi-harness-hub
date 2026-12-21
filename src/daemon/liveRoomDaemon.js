#!/usr/bin/env node
/**
 * 纯本地 Node 轻量协同守护进程与多端实时房间服务（Live Collaboration Room & Zero-Deploy Port Proxy）
 * Pure-Node zero-dependency background coordination daemon (`hubd`) providing:
 * 1. Multi-device / multi-peer Live Collaboration Rooms (HTTP + SSE real-time state stream);
 * 2. Live sync of Shared Memory, Goal-to-Tasks DAG, Studio Artifacts (Slides / Canvas / Docs), & `@` mentions;
 * 3. Zero-deploy localhost port preview proxy (`/preview/:roomId/:port/*`) so teammates/devices preview local apps safely.
 *
 * 设计动机（Why）：
 * 不引入重型 Go 二进制或强绑定外部云厂商，纯靠 Node 原生 `node:http` + `Server-Sent Events` + 本地反向代理，
 * 在 0 外部依赖的前提下完整对齐跨设备协同房间、远程伙伴 Agent 派单与免部署本地预览的全部核心能力。
 */
"use strict";
const { setTimeout: delay } = require("node:timers/promises");

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { readCommunicationFile } = require("../core/communicationFiles");
const { escapeHtml: _escapeHtml } = require("../core/htmlEscaping");
const { isPidAlive: isProcessAlive, terminateOwnedChild } = require("../core/cliProcesses");
const { withFileLockSync, atomicWriteTextSync, isJsonObject } = require("../core/fileStore");

const MAX_ROOM_REQUEST_UNITS = 6 * 1024 * 1024;
const MAX_ROOM_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_HOME = os.homedir();

// 返回本地协同守护进程的状态、房间数据及当前激活房间配置文件路径
function resolveDaemonStatePaths(baseHome = DEFAULT_HOME) {
  const root = path.join(baseHome || DEFAULT_HOME, ".multi-harness-hub");
  return {
    root,
    daemonInfoFile: path.join(root, "daemon.json"),
    roomsStoreFile: path.join(root, "live-rooms.json"),
    activeRoomFile: path.join(root, "active-room.json"),
  };
}

// 启动时收紧旧版遗留的当前用户凭证文件，通过文件描述符操作以避免路径替换。
function restrictLegacyRoomFiles(paths) {
  if (typeof process.getuid !== "function") return;
  for (const file of [paths.daemonInfoFile, paths.roomsStoreFile, paths.activeRoomFile]) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o077)) {
        fs.fchmodSync(fd, stat.mode & 0o600);
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}

// 枚举本机所有非回环的局域网 IPv4 地址，用于生成跨设备访问的房间与端口预览链接
function listLanIpv4Addresses() {
  const out = [];
  const nets = os.networkInterfaces() || {};
  for (const list of Object.values(nets)) {
    for (const item of list || []) {
      if (item && item.family === "IPv4" && !item.internal && item.address) {
        out.push(item.address);
      }
    }
  }
  return out;
}

// 安全读取本地 JSON 文件，文件不存在或格式异常时返回默认值
function _readJsonSafe(fp, fallback) {
  if (!fp || !fs.existsSync(fp)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return fallback;
  }
}

// 动态名称保留普通 JSON 对象的磁盘与 HTTP 格式，内存中仅访问字典自己的键。
function roomDictionary(entries) {
  return Object.assign(Object.create(null), entries);
}

// 成员与制品保留原有字符串键；拒绝会被隐式转换或无限增长的标识。
function validRoomEntryId(id) {
  return typeof id === "string" && id.length <= 256 && id.trim().length > 0;
}

// 内部使用 Map 管理成员、制品与端口，旧磁盘及 HTTP 客户端继续收发相同的 JSON 对象。
function serializeRoom(room) {
  return { ...room, peers: Object.fromEntries(room.peers), artifacts: Object.fromEntries(room.artifacts),
    exposedPorts: Object.fromEntries(room.exposedPorts) };
}

// 以 `0600` 私有权限跨进程原子替换写入包含房间邀请令牌的 JSON 状态文件，绝不产生半截损坏文件
function _writeJsonSafe(fp, obj) {
  const { withFileLockSync, atomicWriteTextSync } = require("../core/fileStore");
  fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
  withFileLockSync(fp, () => {
    atomicWriteTextSync(fp, JSON.stringify(obj, null, 2) + "\n", { defaultMode: 0o600, preserveExistingMode: false });
  });
}

// 判断请求来源 IP 是否为本机回环地址（127.0.0.1 / ::1）
function _isLoopbackAddress(addr) {
  const clean = String(addr || "").trim();
  return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
}

// 从房间主邀请令牌单向派生仅限端口预览路由使用的只读预览令牌，彻底隔离预览脚本与房间写 API
function _derivePreviewToken(room) {
  if (!room || !room.inviteToken) return "";
  return crypto
    .createHash("sha256")
    .update(`mhh-preview-v1:${room.roomId || ""}:${room.inviteToken}`)
    .digest("hex")
    .slice(0, 32);
}

// 从房间主邀请令牌单向派生仅限 SSE 实时事件流订阅的只读令牌，杜绝看板 HTML 嵌入写令牌
function _deriveEventsToken(room) {
  if (!room || !room.inviteToken) return "";
  return crypto
    .createHash("sha256")
    .update(`mhh-events-v1:${room.roomId || ""}:${room.inviteToken}`)
    .digest("hex")
    .slice(0, 32);
}

// 从 Host 请求头中剥离端口号，仅保留纯净主机名或括号包裹的 IPv6 字面量以拼接独立预览端口源
function _extractHostWithoutPort(hostHeader) {
  const h = String(hostHeader || "127.0.0.1").trim();
  if (h.startsWith("[")) {
    const close = h.indexOf("]");
    return close !== -1 ? h.slice(0, close + 1) : h;
  }
  return h.split(":")[0] || "127.0.0.1";
}

// 旧登记可以只有房间标识；已提供的凭据与 URL 必须仍是同一份合法绑定。
function validRoomBinding(binding) {
  if (!isJsonObject(binding) || typeof binding.roomId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(binding.roomId)) return false;
  if (binding.projectPath !== undefined && typeof binding.projectPath !== "string") return false;
  if (binding.mode !== undefined && !["host", "member"].includes(binding.mode)) return false;
  if (binding.inviteToken !== undefined && (typeof binding.inviteToken !== "string" || !/^[!-~]{1,512}$/.test(binding.inviteToken))) return false;
  if (binding.apiBaseUrl !== undefined) {
    try {
      const url = new URL(binding.apiBaseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.origin !== binding.apiBaseUrl || !binding.inviteToken) return false;
      if (binding.mode === "host" && !_isLoopbackAddress(url.hostname.replace(/^\[|\]$/g, ""))) return false;
    } catch { return false; }
  }
  for (const link of [binding.lanUrl, binding.localUrl]) {
    if (link === undefined) continue;
    const parsed = parseRoomJoinInput(link);
    if (!parsed || parsed.roomId !== binding.roomId || parsed.inviteToken !== binding.inviteToken) return false;
    if (binding.mode === "member" && parsed.apiBaseUrl !== binding.apiBaseUrl) return false;
  }
  return true;
}

function validRoomRegistry(data) {
  if (!isJsonObject(data)) return false;
  if (!Object.hasOwn(data, "byProject")) return validRoomBinding(data);
  return isJsonObject(data.byProject) && Object.entries(data.byProject).every(([key, binding]) =>
    path.isAbsolute(key) && validRoomBinding(binding) && (!binding.projectPath || path.resolve(binding.projectPath) === path.resolve(key))) &&
    (data.defaultRoom == null || validRoomBinding(data.defaultRoom));
}

// 同一份快照用于验证、解析和写前比较；已存在但不可验证的文件必须原样保留。
function readRoomRegistrySnapshot(file, restorePrivateMode = false) {
  try {
    const { text } = readCommunicationFile(path.dirname(file), file, { maxBytes: 8 * 1024 * 1024, privateMode: true, restorePrivateMode });
    const value = JSON.parse(text);
    if (!validRoomRegistry(value)) throw new Error("Invalid room registry");
    return { text, value };
  } catch (error) {
    if (error.code === "ENOENT" && !fs.lstatSync(file, { throwIfNoEntry: false })) return { text:null, value:null };
    throw new Error("Cannot update active room registry: " + error.message);
  }
}

// 读取当前工作区（按 `projectPath` 隔离绑定，无项目路径时回退默认槽）已加入或主持的活跃协同房间连接配置
function readActiveRoomConfig(baseHome = DEFAULT_HOME, projectPath = "") {
  const { activeRoomFile } = resolveDaemonStatePaths(baseHome);
  let raw;
  try { raw = readRoomRegistrySnapshot(activeRoomFile).value; } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  if (raw.byProject && typeof raw.byProject === "object") {
    if (projectPath) {
      const key = path.resolve(String(projectPath));
      if (raw.byProject[key]) return raw.byProject[key];
      return null;
    }
    return raw.defaultRoom || Object.values(raw.byProject)[0] || null;
  }
  if (projectPath && (!raw.projectPath || path.resolve(raw.projectPath) !== path.resolve(String(projectPath)))) {
    return null;
  }
  return raw.roomId ? raw : null;
}

// 按项目路径隔离保存或清空（传 `null`）当前活跃的协同房间连接配置，避免多窗口串房间投递
function writeActiveRoomConfig(cfg, baseHome = DEFAULT_HOME, projectPath = "") {
  const { withFileLockSync, atomicWriteTextSync } = require("../core/fileStore");
  const { activeRoomFile } = resolveDaemonStatePaths(baseHome);
  fs.mkdirSync(path.dirname(activeRoomFile), { recursive: true, mode: 0o700 });
  const key = projectPath ? path.resolve(String(projectPath)) : cfg?.projectPath ? path.resolve(String(cfg.projectPath)) : "";
  return withFileLockSync(activeRoomFile, () => {
    if (cfg !== null && !validRoomBinding(cfg)) throw new Error("Invalid active room binding");
    const {text: original, value: existing} = readRoomRegistrySnapshot(activeRoomFile, true);
    const store =
      existing && typeof existing === "object" && existing.byProject && typeof existing.byProject === "object"
        ? { byProject: roomDictionary(existing.byProject), defaultRoom: existing.defaultRoom || null }
        : {
            byProject: roomDictionary(existing?.roomId && existing?.projectPath ? { [path.resolve(existing.projectPath)]: existing } : null),
            defaultRoom: existing?.roomId ? existing : null,
          };
    if (!cfg) {
      if (key) {
        delete store.byProject[key];
        if (store.defaultRoom?.projectPath && path.resolve(store.defaultRoom.projectPath) === key) store.defaultRoom = Object.values(store.byProject)[0] || null;
      } else {
        store.byProject = roomDictionary();
        store.defaultRoom = null;
      }
      if (Object.keys(store.byProject).length === 0 && !store.defaultRoom) {
        try {
          if (fs.existsSync(activeRoomFile)) fs.unlinkSync(activeRoomFile);
        } catch {}
        return null;
      }
    } else {
      if (key) store.byProject[key] = { ...cfg, projectPath: key };
      store.defaultRoom = cfg;
    }
    const mergedOut = {
      ...(store.defaultRoom || {}),
      byProject: store.byProject,
      defaultRoom: store.defaultRoom,
    };
    atomicWriteTextSync(activeRoomFile, JSON.stringify(mergedOut, null, 2) + "\n", { defaultMode: 0o600, preserveExistingMode: false, expectedText: original });
    return cfg;
  });
}

/* ==========================================================================
 * 一、进程内 / 独立后台共用的 HTTP + SSE + 端口预览代理服务器核心
 * ========================================================================== */

// 创建进程内或守护进程共用的实时协同房间 HTTP + SSE + 本地端口反向代理服务实例
function createLiveRoomServer({ baseHome = DEFAULT_HOME, adminToken = "" } = {}) {
  const paths = resolveDaemonStatePaths(baseHome);
  fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  restrictLegacyRoomFiles(paths);
  const daemonToken = adminToken || crypto.randomBytes(16).toString("hex");

  // 恢复持久化的房间列表，重启后历史房间与共享产物不丢失
  // Hydrate persisted rooms so restarting VS Code or daemon preserves shared rooms & artifacts
  const persisted = _readJsonSafe(paths.roomsStoreFile, { rooms: {} });
  const rooms = new Map();
  for (const [rid, rObj] of Object.entries(persisted?.rooms || {})) {
    if (rObj && rObj.roomId) {
      rooms.set(rid, { ...rObj, stateRevision: rObj.stateRevision || crypto.randomUUID(), peers: new Map(Object.entries(rObj.peers || {})),
        artifacts: new Map(Object.entries(rObj.artifacts || {})), exposedPorts: new Map(Object.entries(rObj.exposedPorts || {})) });
    }
  }

  // roomId -> Set<http.ServerResponse> (SSE 实时订阅连接池 / Active SSE subscribers per room)
  const sseClients = new Map();

  // 将内存中的全部局域网协同房间状态原子持久化写入本地 JSON 存储
  const persistRooms = (current, changes) => {
    // 共享状态与任务派发先提交磁盘快照。写入失败不能在内存中留下未确认的新版本。
    const snapshot = Array.from(rooms, ([id, room]) =>
      [id, serializeRoom(room === current ? { ...room, ...changes } : room)]);
    _writeJsonSafe(paths.roomsStoreFile, { version: 1, rooms: Object.fromEntries(snapshot) });
    if (current) Object.assign(current, changes);
  };

  // 向指定协同房间内所有在线的 SSE 客户端实时广播房间事件（对消费缓慢积压超 2MB 的慢连接自动断流防内存膨胀）
  const broadcastRoomEvent = (roomId, eventType, payload) => {
    const subs = sseClients.get(roomId);
    if (!subs || subs.size === 0) return;
    const msg = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(subs)) {
      try {
        if (typeof res.writableLength === "number" && res.writableLength > 2 * 1024 * 1024) {
          subs.delete(res);
          res.end();
          continue;
        }
        res.write(msg);
      } catch {
        subs.delete(res);
      }
    }
  };

  // 读取并解析 HTTP 请求体中的 UTF-8 JSON 数据（带体积上限保护）
  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = "", received = 0;
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        received += chunk.length;
        if (received > MAX_ROOM_REQUEST_UNITS) {
          reject(new Error("Payload too large"));
          req.destroy();
          return;
        }
        raw += chunk;
      });
      req.on("end", () => {
        if (!raw.trim()) return resolve({});
        try {
          const value = JSON.parse(raw);
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new SyntaxError();
          resolve(value);
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });

  // 按指定 HTTP 状态码向客户端返回带跨域头的 JSON 响应
  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
  };

  // 客户端只收到稳定的分类提示，JSON 片段、内部路径和异常详情不进入网络响应。
  const sendRequestError = (res, error) => error instanceof SyntaxError
    ? sendJson(res, 400, { ok: false, error: "Expected a JSON object." })
    : sendJson(res, 500, { ok: false, error: "Room request could not be completed." });

  // 校验请求是否携带本机守护进程管理令牌或来自本机回环管理调用
  const isPrivilegedHostCaller = (req) => {
    const hdrTok = String(req.headers["x-daemon-token"] || "").trim();
    if (hdrTok && hdrTok === daemonToken) return true;
    // Allow direct local non-browser host calls (VS Code extension / local CLI on 127.0.0.1 without browser Origin)
    return _isLoopbackAddress(req.socket?.remoteAddress) && !req.headers.origin;
  };

  // 校验房间看板与房间 API 访问权限：POST 变更请求强制要求显式令牌头，SSE 流额外接受只读事件令牌
  const verifyRoomAccess = (room, req, urlObj, { requireHeaderForPost = false, allowEventsToken = false } = {}) => {
    if (!room || !room.inviteToken) return false;
    const hdrTok = String(
      req.headers["x-room-token"] || req.headers["x-daemon-token"] || ""
    ).trim();
    if (hdrTok && (hdrTok === room.inviteToken || hdrTok === daemonToken)) {
      return true;
    }
    if (requireHeaderForPost && String(req.method || "GET").toUpperCase() !== "GET") {
      return false;
    }
    const qTok = String(urlObj.searchParams.get("token") || "").trim();
    if (qTok && (qTok === room.inviteToken || qTok === daemonToken)) {
      return true;
    }
    if (allowEventsToken && qTok && qTok === _deriveEventsToken(room)) {
      return true;
    }
    const safeRoomId = String(room.roomId || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cookieHeader = String(req.headers.cookie || "");
    const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)mhh_room_${safeRoomId}=([^;]+)`));
    const cookieTok = cookieMatch ? cookieMatch[1].trim() : "";
    return Boolean(cookieTok && cookieTok === room.inviteToken);
  };

  // 校验端口预览代理访问权限：支持单向派生的只读预览令牌与专属 `/preview/<roomId>/` 路径隔离 Cookie
  const verifyPreviewAccess = (room, req, urlObj) => {
    if (!room || !room.inviteToken) return false;
    const previewTok = _derivePreviewToken(room);
    const qTok = String(
      req.headers["x-room-token"] ||
        req.headers["x-daemon-token"] ||
        urlObj.searchParams.get("token") ||
        ""
    ).trim();
    if (qTok && (qTok === previewTok || qTok === room.inviteToken || qTok === daemonToken)) {
      return true;
    }
    const safeRoomId = String(room.roomId || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cookieHeader = String(req.headers.cookie || "");
    const prevMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)mhh_prev_${safeRoomId}=([^;]+)`));
    const cookieTok = prevMatch ? prevMatch[1].trim() : "";
    return Boolean(cookieTok && cookieTok === previewTok);
  };

  let getPreviewPort = () => 0;

  // 渲染局域网浏览器可直接打开查看的实时协同房间看板与共享产物网页（绝不嵌入写令牌，预览全部跳往独立端口源）
  const renderBrowserRoomPage = (room, hostHeader) => {
    const peers = Array.from(room.peers.values());
    const artifacts = Array.from(room.artifacts.values());
    const tasks = Array.isArray(room.tasks) ? room.tasks : [];
    const ports = Array.from(room.exposedPorts.values());
    const events = (room.events || []).slice(0, 20);
    const hostOnly = _extractHostWithoutPort(hostHeader);
    const pPort = getPreviewPort();
    const previewBaseProto = pPort ? `http://${hostOnly}:${pPort}` : `http://${hostHeader}`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Live Room · ${_escapeHtml(room.name)}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: #0b101d; color: #f1f5f9; }
  header { padding: 16px 24px; background: #131b2e; border-bottom: 1px solid #23314d; display: flex; justify-content: space-between; align-items: center; }
  .pill { padding: 3px 10px; border-radius: 999px; background: rgba(16,185,129,0.16); color: #34d399; font-size: 12px; font-weight: 600; }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 18px; padding: 24px; }
  .card { background: #131b2e; border: 1px solid #23314d; border-radius: 12px; padding: 16px 18px; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: #38bdf8; margin: 0 0 12px; }
  .row { padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 13px; }
  .row:last-child { border-bottom: none; }
  a { color: #38bdf8; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .muted { color: #94a3b8; font-size: 12px; }
</style>
</head>
<body>
  <header>
    <div><strong>${_escapeHtml(room.name)}</strong> <span class="muted">Room ID: ${_escapeHtml(room.roomId)}</span></div>
    <span class="pill" id="liveBadge">LIVE · ${peers.length} peer(s)</span>
  </header>
  <main>
    <section class="card">
      <h2>Connected Peers & Agents (${peers.length})</h2>
      ${peers
        .map(
          (p) =>
            `<div class="row"><strong>${_escapeHtml(p.peerName)}</strong> <span class="muted">(${_escapeHtml(
              p.device || "VS Code"
            )} · ${_escapeHtml((p.harnesses || []).join(", "))})</span></div>`
        )
        .join("") || '<div class="muted">No peers joined yet</div>'}
    </section>
    <section class="card">
      <h2>Zero-Deploy Localhost Previews (${ports.length})</h2>
      ${ports
        .map(
          (pt) =>
            `<div class="row"><a href="${previewBaseProto}/preview/${encodeURIComponent(room.roomId)}/${
              pt.port
            }/?token=${encodeURIComponent(_derivePreviewToken(room))}" target="_blank" rel="noopener noreferrer">↗ Port ${
              pt.port
            } · ${_escapeHtml(pt.label || "Local App")}</a></div>`
        )
        .join("") || '<div class="muted">No localhost ports exposed yet</div>'}
    </section>
    <section class="card">
      <h2>Shared Studio Deliverables (${artifacts.length})</h2>
      ${artifacts
        .map(
          (a) =>
            `<div class="row"><strong>[${_escapeHtml(String(a.kind || "").toUpperCase())}]</strong> ${_escapeHtml(
              a.title
            )} <span class="muted">(${_escapeHtml(a.id)})</span></div>`
        )
        .join("") || '<div class="muted">No Studio Decks / Canvases / Docs shared yet</div>'}
    </section>
    <section class="card">
      <h2>Multi-Agent Task DAG (${tasks.length})</h2>
      ${tasks
        .map(
          (t) =>
            `<div class="row"><strong>[${_escapeHtml(String(t.status || "").toUpperCase())}]</strong> ${_escapeHtml(
              t.title
            )} <span class="muted">→ ${_escapeHtml(t.assignee || "agent")}</span></div>`
        )
        .join("") || '<div class="muted">No tasks in Room DAG yet</div>'}
    </section>
    <section class="card" style="grid-column: 1 / -1;">
      <h2>Real-Time Room Feed</h2>
      <div id="feed">
        ${events
          .map(
            (ev) =>
              `<div class="row"><strong>${_escapeHtml(ev.author || "Peer")}</strong>: ${_escapeHtml(
                ev.message || ev.type
              )}</div>`
          )
          .join("") || '<div class="muted">Waiting for live events…</div>'}
      </div>
    </section>
  </main>
  <script>
    const es = new EventSource('/api/rooms/${encodeURIComponent(room.roomId)}/events?token=${encodeURIComponent(
      _deriveEventsToken(room)
    )}');
    es.addEventListener('room_update', () => location.reload());
  </script>
</body>
</html>`;
  };

  // 在守护进程退出前主动关闭所有活跃的 SSE 实时订阅长连接
  const closeSseClients = () => {
    for (const subs of sseClients.values()) {
      for (const res of subs) {
        try {
          res.end();
        } catch {}
      }
    }
    sseClients.clear();
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }

    const hostHeader = req.headers.host || "127.0.0.1";
    const urlObj = new URL(req.url || "/", `http://${hostHeader}`);
    const pathname = urlObj.pathname;

    // 1. 守护进程健康探针 / Health check
    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        roomCount: rooms.size,
        lanIps: listLanIpv4Addresses(),
        uptimeSec: Math.round(process.uptime()),
      });
    }

    // 2. 创建或复用协同房间 / Create Live Collaboration Room (host-only)
    if (req.method === "POST" && pathname === "/api/rooms/create") {
      if (!isPrivilegedHostCaller(req)) {
        return sendJson(res, 403, { ok: false, error: "Only the local host daemon owner may create rooms" });
      }
      try {
        const body = await readJsonBody(req);
        const roomId =
          String(body.roomId || `room-${crypto.randomBytes(3).toString("hex")}`).replace(
            /[^a-zA-Z0-9_-]/g,
            ""
          ) || `room-${Date.now().toString(36)}`;
        const existing = rooms.get(roomId);
        if (
          existing &&
          req.headers["x-daemon-token"] !== daemonToken &&
          body.inviteToken !== existing.inviteToken
        ) {
          return sendJson(res, 403, { ok: false, error: "Valid room inviteToken or daemonToken required to update existing room" });
        }
        const inviteToken =
          existing?.inviteToken || String(body.inviteToken || crypto.randomBytes(12).toString("hex"));
        const peerId = body.peerId === undefined ? `peer-${os.hostname()}` : body.peerId;
        if (!validRoomEntryId(peerId)) return sendJson(res, 400, {ok: false, error: "Invalid peer ID"});
        const peerName = String(body.peerName || os.userInfo().username || "Host");
        const now = Date.now();

        const room = existing || {
          roomId,
          name: String(body.name || "Harness Hub Live Room"),
          projectPath: String(body.projectPath || ""),
          inviteToken,
          createdAt: now,
          updatedAt: now,
          peers: new Map(),
          artifacts: new Map(),
          stateRevision: crypto.randomUUID(),
          tasks: [],
          goal: "",
          sharedMemoryMd: "",
          sharedSessions: [],
          exposedPorts: new Map(),
          events: [],
        };

        if (body.name) room.name = String(body.name);
        if (body.projectPath) room.projectPath = String(body.projectPath);
        room.updatedAt = now;
        room.peers.set(peerId, {
          peerId,
          peerName,
          role: "host",
          device: os.hostname(),
          harnesses: Array.isArray(body.harnesses) ? body.harnesses : ["antigravity", "codex", "claude"],
          joinedAt: now,
          lastSeenAt: now,
        });

        rooms.set(roomId, room);
        persistRooms();

        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const lanIps = listLanIpv4Addresses();
        const localUrl = `http://127.0.0.1:${port}/room/${roomId}?token=${inviteToken}`;
        const lanUrl = lanIps[0]
          ? `http://${lanIps[0]}:${port}/room/${roomId}?token=${inviteToken}`
          : localUrl;

        return sendJson(res, 200, {
          ok: true,
          roomId,
          inviteToken,
          localUrl,
          lanUrl,
          apiBaseUrl: `http://${lanIps[0] || "127.0.0.1"}:${port}`,
          room: serializeRoom(room),
        });
      } catch (err) {
        return sendRequestError(res, err);
      }
    }

    // 3. 加入已有房间 / Join Room
    if (req.method === "POST" && pathname === "/api/rooms/join") {
      try {
        const body = await readJsonBody(req);
        const roomId = String(body.roomId || "").trim();
        const room = rooms.get(roomId);
        if (!room) return sendJson(res, 404, { ok: false, error: `Room not found: ${roomId}` });
        if (body.inviteToken !== room.inviteToken && req.headers["x-daemon-token"] !== daemonToken) {
          return sendJson(res, 403, { ok: false, error: "Invalid room invite token" });
        }
        const now = Date.now();
        const peerId = body.peerId === undefined ? `peer-${crypto.randomBytes(3).toString("hex")}` : body.peerId;
        if (!validRoomEntryId(peerId)) return sendJson(res, 400, {ok: false, error: "Invalid peer ID"});
        if (room.peers.get(peerId)?.role === "host") {
          return sendJson(res, 409, { ok: false, error: "That peer ID belongs to the room host" });
        }
        const peerName = String(body.peerName || os.hostname() || "Teammate");
        room.peers.set(peerId, {
          peerId,
          peerName,
          role: "member",
          device: String(body.device || os.hostname()),
          harnesses: Array.isArray(body.harnesses) ? body.harnesses : ["antigravity", "codex", "claude"],
          joinedAt: room.peers.get(peerId)?.joinedAt || now,
          lastSeenAt: now,
        });
        const ev = {
          id: `ev-${now.toString(36)}`,
          ts: now,
          type: "peer_joined",
          author: peerName,
          message: `${peerName} joined the Live Collaboration Room`,
        };
        room.events = [ev, ...(room.events || [])].slice(0, 60);
        room.updatedAt = now;
        persistRooms();
        broadcastRoomEvent(roomId, "room_update", { type: "peer_joined", peerId, peerName });
        return sendJson(res, 200, { ok: true, peerId, room: serializeRoom(room) });
      } catch (err) {
        return sendRequestError(res, err);
      }
    }

    // 4. 浏览器可视化房间看板 / Browser Live Room Dashboard
    const roomPageMatch = pathname.match(/^\/room\/([A-Za-z0-9_-]+)$/);
    if (req.method === "GET" && roomPageMatch) {
      const fetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
      if (fetchDest && fetchDest !== "document") {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("403 Forbidden: Room dashboard requires top-level document navigation.");
      }
      const room = rooms.get(roomPageMatch[1]);
      if (!verifyRoomAccess(room, req, urlObj)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("403 Forbidden: Valid room invite token required.");
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Set-Cookie": `mhh_room_${room.roomId}=${room.inviteToken}; Path=/room/${room.roomId}; HttpOnly; SameSite=Strict`,
      });
      return res.end(renderBrowserRoomPage(room, hostHeader));
    }

    // 5. 房间 API 路由：状态查询 / SSE 实时流 / 同步产物与任务 / 跨端派单 / 暴露本地预览端口
    const apiMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)\/([a-z/]+)$/);
    if (apiMatch) {
      const roomId = apiMatch[1];
      const action = apiMatch[2];
      const room = rooms.get(roomId);
      if (!room) return sendJson(res, 404, { ok: false, error: `Room not found: ${roomId}` });
      const isReadOnlySse = req.method === "GET" && action === "events";
      if (!verifyRoomAccess(room, req, urlObj, { requireHeaderForPost: true, allowEventsToken: isReadOnlySse })) {
        return sendJson(res, 403, { ok: false, error: "Unauthorized room token" });
      }

      if (req.method === "GET" && action === "state") {
        const publicRoom = serializeRoom(room);
        delete publicRoom.inviteToken;
        return sendJson(res, 200, {
          ok: true,
          room: publicRoom,
          peers: Array.from(room.peers.values()),
          artifacts: Array.from(room.artifacts.values()),
          exposedPorts: Array.from(room.exposedPorts.values()),
        });
      }

      if (req.method === "GET" && action === "peers") {
        return sendJson(res, 200, { ok: true, peers: Array.from(room.peers.values()) });
      }

      if (req.method === "GET" && action === "events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ roomId, ts: Date.now() })}\n\n`);
        if (!sseClients.has(roomId)) sseClients.set(roomId, new Set());
        sseClients.get(roomId).add(res);
        req.on("close", () => {
          const subs = sseClients.get(roomId);
          if (subs) {
            subs.delete(res);
            if (subs.size === 0) sseClients.delete(roomId);
          }
        });
        return;
      }

      if (req.method === "POST" && action === "sync") {
        const body = await readJsonBody(req);
        const artifacts = Object.hasOwn(body, "artifacts") ? body.artifacts :
          Object.hasOwn(body, "artifact") ? [body.artifact] : [];
        if (!Array.isArray(artifacts) || artifacts.some(artifact => !isJsonObject(artifact) ||
            !validRoomEntryId(artifact.id))) {
          return sendJson(res, 400, { ok: false, error: "Each artifact needs a non-empty string ID of at most 256 characters." });
        }
        // 分享单件制品不替换共享状态。整板写入必须与读取时的版本一致，冲突时整个批次均不生效。
        const writesState = ["tasks", "goal", "sharedMemoryMd", "sharedSessions"].some(key => Object.hasOwn(body, key));
        if ((Object.hasOwn(body, "tasks") && !Array.isArray(body.tasks)) ||
            (Object.hasOwn(body, "goal") && typeof body.goal !== "string") ||
            (Object.hasOwn(body, "sharedMemoryMd") && typeof body.sharedMemoryMd !== "string") ||
            (Object.hasOwn(body, "sharedSessions") && !Array.isArray(body.sharedSessions))) {
          return sendJson(res, 400, { ok: false, error: "Invalid shared project state." });
        }
        // 整板快照也可能包含制品。只有新增和原样重试可以省略版本，替换已有制品须先读取当前版本。
        const changed = artifacts.filter(item => !room.artifacts.has(item.id) ||
          JSON.stringify(item) !== JSON.stringify(room.artifacts.get(item.id)));
        const replacing = changed.some(item => room.artifacts.has(item.id));
        if ((writesState || replacing || Object.hasOwn(body, "expectedRevision")) && body.expectedRevision !== room.stateRevision) {
          return sendJson(res, 409, { ok: false, error: "Room state changed or revision missing. Review the latest room state before syncing." });
        }
        const now = Date.now();
        const changes = { updatedAt: now, artifacts: new Map(room.artifacts) };
        if (writesState || changed.length) changes.stateRevision = crypto.randomUUID();
        if (typeof body.sharedMemoryMd === "string") changes.sharedMemoryMd = body.sharedMemoryMd;
        if (typeof body.goal === "string") changes.goal = body.goal;
        if (Array.isArray(body.tasks)) changes.tasks = body.tasks;
        if (Array.isArray(body.sharedSessions)) changes.sharedSessions = body.sharedSessions.slice(0, 30);
        for (const artifact of changed) changes.artifacts.set(artifact.id, artifact);
        if (body.message) {
          changes.events = [
            {
              id: `ev-${now.toString(36)}`,
              ts: now,
              type: "sync",
              author: String(body.author || "Agent"),
              message: String(body.message),
            },
            ...(room.events || []),
          ].slice(0, 60);
        }
        persistRooms(room, changes);
        broadcastRoomEvent(roomId, "room_update", {
          type: "sync",
          updatedAt: now,
          artifactCount: room.artifacts.size,
          taskCount: (room.tasks || []).length,
        });
        return sendJson(res, 200, {
          ok: true,
          updatedAt: now,
          stateRevision: room.stateRevision,
          artifactCount: room.artifacts.size,
          taskCount: (room.tasks || []).length,
        });
      }

      if (req.method === "POST" && action === "events") {
        const body = await readJsonBody(req);
        const now = Date.now();
        const ev = {
          id: `ev-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          ts: now,
          type: String(body.type || "mention"),
          author: String(body.author || "Peer"),
          targetPeer: String(body.targetPeer || ""),
          mentionUri: String(body.mentionUri || ""),
          message: String(body.message || ""),
        };
        room.events = [ev, ...(room.events || [])].slice(0, 60);
        room.updatedAt = now;
        persistRooms();
        broadcastRoomEvent(roomId, "room_update", ev);
        return sendJson(res, 200, { ok: true, event: ev });
      }

      if (req.method === "POST" && action === "tasks/assign") {
        const body = await readJsonBody(req);
        const now = Date.now();
        const tasks = Array.isArray(room.tasks) ? [...room.tasks] : [];
        const taskId = String(body.taskId || `rtask-${crypto.randomUUID()}`);
        const idx = tasks.findIndex((t) => t.id === taskId);
        const item = {
          id: taskId,
          title: String(body.title || (idx >= 0 ? tasks[idx].title : "Assigned Task")),
          description: String(body.description || (idx >= 0 ? tasks[idx].description : "")),
          assignee: String(body.assignee || "codex"),
          assignedPeer: String(body.assignedPeer || ""),
          status: String(body.status || "approved"),
          artifactId: String(body.artifactId || ""),
          updatedAt: now,
        };
        if (idx >= 0) tasks[idx] = { ...tasks[idx], ...item };
        else tasks.push(item);
        const ev = {
          id: `ev-${now.toString(36)}`,
          ts: now,
          type: "task_assigned",
          author: String(body.author || "Coordinator"),
          message: `Assigned "${item.title}" to ${item.assignedPeer ? `${item.assignedPeer} / ` : ""}${item.assignee}`,
        };
        persistRooms(room, { tasks, stateRevision: crypto.randomUUID(), updatedAt: now,
          events: [ev, ...(room.events || [])].slice(0, 60) });
        broadcastRoomEvent(roomId, "room_update", { type: "task_assigned", task: item });
        return sendJson(res, 200, { ok: true, task: item });
      }

      if (req.method === "POST" && action === "ports/expose") {
        if (!isPrivilegedHostCaller(req)) {
          return sendJson(res, 403, { ok: false, error: "Only the local host machine may expose localhost ports" });
        }
        const body = await readJsonBody(req);
        const port = Number(body.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return sendJson(res, 400, { ok: false, error: "Invalid port number (1-65535)" });
        }
        const now = Date.now();
        room.exposedPorts.set(String(port), {
          port,
          label: String(body.label || `Local Dev Server :${port}`),
          exposedBy: String(body.author || os.hostname()),
          exposedAt: now,
        });
        const addr = server.address();
        const daemonPort = typeof addr === "object" && addr ? addr.port : 0;
        const isolatedPreviewPort = getPreviewPort() || daemonPort;
        const lanIp = listLanIpv4Addresses()[0] || "127.0.0.1";
        const previewTok = _derivePreviewToken(room);
        const previewUrl = `http://${lanIp}:${isolatedPreviewPort}/preview/${roomId}/${port}/?token=${previewTok}`;
        const localPreviewUrl = `http://127.0.0.1:${isolatedPreviewPort}/preview/${roomId}/${port}/?token=${previewTok}`;
        room.updatedAt = now;
        persistRooms();
        broadcastRoomEvent(roomId, "room_update", { type: "port_exposed", port, previewUrl });
        return sendJson(res, 200, {
          ok: true,
          port,
          previewPort: isolatedPreviewPort,
          previewUrl,
          localPreviewUrl,
        });
      }
    }

    // 6. 看板同端口收到浏览器 `/preview/*` 请求时强制 307 跳转到独立预览端口源，彻底隔离浏览器同源上下文
    const previewMatch = pathname.match(/^\/preview\/([A-Za-z0-9_-]+)\/(\d+)(\/.*)?$/);
    if (previewMatch) {
      const pPort = getPreviewPort();
      const isBrowserTraffic = Boolean(
        req.headers["sec-fetch-mode"] ||
          req.headers["sec-fetch-dest"] ||
          req.headers.origin ||
          req.headers.referer
      );
      if (pPort && isBrowserTraffic) {
        const hostOnly = _extractHostWithoutPort(hostHeader);
        res.writeHead(307, {
          Location: `http://${hostOnly}:${pPort}${req.url || "/"}`,
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      return handlePreviewProxyRequest(req, res, urlObj, previewMatch);
    }

      return sendJson(res, 404, { ok: false, error: `Unknown daemon route: ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        return sendRequestError(res, err);
      }
      try {
        res.end();
      } catch {}
    }
  });

  // 在独立端口源上执行免部署本地开发端口反向代理（`/preview/:roomId/:port/*` -> `http://127.0.0.1:<port>/*`）
  function handlePreviewProxyRequest(req, res, urlObj, previewMatch) {
    const roomId = previewMatch[1];
    const targetPort = Number(previewMatch[2]);
    const forwardPath = previewMatch[3] || "/";
    const room = rooms.get(roomId);
    if (!verifyPreviewAccess(room, req, urlObj)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("403 Forbidden: Room invite token required for preview.");
    }
    if (!room.exposedPorts.has(String(targetPort))) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(`Port ${targetPort} has not been explicitly exposed in Room ${roomId}.`);
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end("Read-only preview supports GET and HEAD.");
    }

    const fwdParams = new URLSearchParams(urlObj.searchParams);
    fwdParams.delete("token");
    const fwdQs = fwdParams.toString();
    const targetUrlPath = `${forwardPath}${fwdQs ? `?${fwdQs}` : ""}`;

    const upstreamHeaders = { ...req.headers, host: `127.0.0.1:${targetPort}` };
    // 引荐页面的查询参数可能包含房间令牌，避免转发给上游。
    delete upstreamHeaders.referer;
    delete upstreamHeaders["x-room-token"];
    delete upstreamHeaders["x-daemon-token"];
    if (upstreamHeaders.cookie) {
      const filteredCookies = String(upstreamHeaders.cookie)
        .split(";")
        .map((c) => c.trim())
        .filter((c) => c && !/^mhh_(?:room|prev)_/i.test(c));
      if (filteredCookies.length > 0) upstreamHeaders.cookie = filteredCookies.join("; ");
      else delete upstreamHeaders.cookie;
    }

    const proxyReq = http.request(
      {
        hostname: "127.0.0.1",
        port: targetPort,
        path: targetUrlPath,
        method: req.method,
        headers: upstreamHeaders,
        timeout: 15000,
      },
      (proxyRes) => {
        const outHeaders = { ...proxyRes.headers };
        if (urlObj.searchParams.get("token")) {
          const authCookie = `mhh_prev_${room.roomId}=${_derivePreviewToken(
            room
          )}; Path=/preview/${room.roomId}/; HttpOnly; SameSite=Lax`;
          const prevCookie = outHeaders["set-cookie"];
          outHeaders["set-cookie"] = Array.isArray(prevCookie)
            ? [authCookie, ...prevCookie]
            : prevCookie
              ? [authCookie, prevCookie]
              : authCookie;
        }
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on("timeout", () => {
      proxyReq.destroy(new Error("Upstream preview timed out"));
    });
    proxyReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Localhost preview is unavailable.");
      } else {
        res.end();
      }
    });
    req.pipe(proxyReq);
  }

  // 独立浏览器源的预览 HTTP 服务器（端口与房间管理 API 不同，从根源阻断预览脚本访问房间看板同源上下文）
  const previewServer = http.createServer((req, res) => {
    try {
      const hostHeader = req.headers.host || "127.0.0.1";
      const urlObj = new URL(req.url || "/", `http://${hostHeader}`);
      const previewMatch = urlObj.pathname.match(/^\/preview\/([A-Za-z0-9_-]+)\/(\d+)(\/.*)?$/);
      if (!previewMatch) {
        // 按同源引荐页面补全根路径资源的房间前缀，让浏览器使用对应房间的 Cookie。
        const referrer = URL.canParse(req.headers.referer) ? new URL(req.headers.referer) : null;
        const prefix = referrer?.origin === urlObj.origin &&
          referrer.pathname.match(/^\/preview\/([A-Za-z0-9_-]+)\/(\d+)(?:\/|$)/);
        if ((req.method === "GET" || req.method === "HEAD") && prefix &&
            rooms.get(prefix[1])?.exposedPorts.has(prefix[2]) && !urlObj.pathname.startsWith("/preview/")) {
          res.writeHead(307, {
            Location: `/preview/${prefix[1]}/${prefix[2]}${urlObj.pathname}${urlObj.search}`,
            "Cache-Control": "no-store",
            Vary: "Referer",
          });
          return res.end();
        }
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("404 Not Found: Isolated preview origin serves /preview/:roomId/:port/* only.");
      }
      return handlePreviewProxyRequest(req, res, urlObj, previewMatch);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid preview request.");
      } else {
        try {
          res.end();
        } catch {}
      }
    }
  });

  // 读取独立预览源服务器当前绑定的监听端口号
  getPreviewPort = () => {
    const pAddr = previewServer.address();
    return typeof pAddr === "object" && pAddr ? pAddr.port : 0;
  };

  return { server, previewServer, daemonToken, rooms, closeSseClients };
}

// 启动协同房间主 HTTP 服务器与独立源预览服务器，并把监听端口、PID 与管理令牌登记到 `daemon.json`
function startLiveRoomServer({ host = "0.0.0.0", port = 0, baseHome = DEFAULT_HOME, adminToken = "" } = {}) {
  const { server, previewServer, daemonToken, rooms, closeSseClients } = createLiveRoomServer({
    baseHome,
    adminToken,
  });
  const paths = resolveDaemonStatePaths(baseHome);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      previewServer.once("error", error => { server.close(); reject(error); });
      previewServer.listen(0, host, () => {
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        const pAddr = previewServer.address();
        const previewPort = typeof pAddr === "object" && pAddr ? pAddr.port : 0;
        const info = {
          pid: process.pid,
          host,
          port: actualPort,
          previewPort,
          token: daemonToken,
          localApiUrl: `http://127.0.0.1:${actualPort}`,
          lanIps: listLanIpv4Addresses(),
          startedAt: Date.now(),
        };
        try {
          _writeJsonSafe(paths.daemonInfoFile, info);
        } catch (error) {
          server.close();
          previewServer.close();
          reject(error);
          return;
        }
        resolve({
          ok: true,
          info,
          rooms,
          close: () =>
            new Promise((r) => {
              try {
                if (fs.existsSync(paths.daemonInfoFile)) {
                  const cur = _readJsonSafe(paths.daemonInfoFile, null);
                  if (cur?.pid === process.pid && cur.token === daemonToken && cur.port === actualPort) fs.unlinkSync(paths.daemonInfoFile);
                }
              } catch {}
              closeSseClients();
              if (typeof server.closeAllConnections === "function") {
                try {
                  server.closeAllConnections();
                } catch {}
              }
              if (typeof previewServer.closeAllConnections === "function") {
                try {
                  previewServer.closeAllConnections();
                } catch {}
              }
              previewServer.close(() => {
                server.close(() => r());
              });
            }),
        });
      });
    });
  });
}

/* ==========================================================================
 * 二、客户端 HTTP 调用与守护进程按需拉起管理（零配置自动唤醒）
 * ========================================================================== */

// 发送带超时保护的 HTTP(S) JSON 请求并自动解析响应体
async function httpJsonRequest(method, fullUrl, body = null, headers = {}, timeoutMs = 6000) {
  let u;
  try {
    u = new URL(fullUrl);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return { ok: false, error: "Invalid room service URL" };
    if (Object.keys(headers).some(key => key.toLowerCase() === "x-daemon-token") && !_isLoopbackAddress(u.hostname.replace(/^\[|\]$/g, ""))) {
      return { ok: false, error: "Daemon administration requires a loopback address" };
    }
  } catch (err) {
    return { ok: false, error: err?.message || "Invalid URL" };
  }
  const serialized = body == null ? "" : JSON.stringify(body);
  if (serialized.length > MAX_ROOM_REQUEST_UNITS) return {ok:false, error:"Room request exceeds the size limit"};
  return new Promise((resolve) => {
    const payload = serialized ? Buffer.from(serialized, "utf8") : null;
    const transport = u.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        timeout: timeoutMs,
        headers: {
          Accept: "application/json",
          ...(payload
            ? {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        let received = 0;
        res.on("error", () => resolve({ok:false, error:"Incomplete room service response"}));
        res.on("data", (d) => {
          received += Buffer.byteLength(d);
          if (received > MAX_ROOM_RESPONSE_BYTES) {
            resolve({ok:false, error:"Room service response exceeds the size limit"});
            res.destroy();
            return;
          }
          raw += d;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw);
            const status = res.statusCode || 500;
            if (!isJsonObject(parsed) || typeof parsed.ok !== "boolean") throw Error();
            resolve({ ...parsed, status, ok: status >= 200 && status < 300 && parsed.ok });
          } catch {
            resolve({ ok: false, status: res.statusCode || 500, error: "Invalid room service response" });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "Daemon request timed out" });
    });
    req.on("error", (err) => resolve({ ok: false, error: err?.message || String(err) }));
    if (payload) req.write(payload);
    req.end();
  });
}

// 由创建方生成房间和邀请身份；只在本机服务确认整份邀请后保存本地生成的登记。
async function createHostedRoom(info, { projectPath, roomName, peerName }, baseHome = DEFAULT_HOME) {
  const roomId = "room-" + crypto.randomBytes(16).toString("hex");
  const inviteToken = crypto.randomBytes(24).toString("hex");
  const apiBaseUrl = info.localApiUrl;
  const created = await httpJsonRequest("POST", apiBaseUrl + "/api/rooms/create",
    { roomId, inviteToken, name: roomName, projectPath, peerName }, { "X-Daemon-Token": info.token });
  if (!created.ok) return created;
  const suffix = "/room/" + roomId + "?token=" + inviteToken;
  const localUrl = apiBaseUrl + suffix;
  const permittedLinks = [localUrl, ...listLanIpv4Addresses().map(ip => "http://" + ip + ":" + info.port + suffix)];
  const lanUrl = permittedLinks.find(url => url === created.lanUrl);
  if (!lanUrl || created.localUrl !== localUrl || created.roomId !== roomId || created.inviteToken !== inviteToken ||
      created.room?.roomId !== roomId || created.room?.inviteToken !== inviteToken) {
    return { ok: false, error: "Local daemon did not confirm the requested room and invite addresses" };
  }
  writeActiveRoomConfig({ mode: "host", projectPath, apiBaseUrl, localUrl, lanUrl, roomId, inviteToken }, baseHome, projectPath);
  return created;
}

// 检查本机协同守护进程是否存活且健康探针可正常响应
async function getDaemonStatus(baseHome = DEFAULT_HOME, projectPath = "") {
  const { root, daemonInfoFile } = resolveDaemonStatePaths(baseHome);
  const activeRoom = readActiveRoomConfig(baseHome, projectPath);
  const offline = { running: false, info: null, activeRoom };
  let info;
  try {
    const record = readCommunicationFile(root, daemonInfoFile, { maxBytes: 64 * 1024, privateMode: true });
    info = JSON.parse(record.text);
  } catch (error) {
    if (error.code === "ENOENT") return offline;
    return { ...offline, error: "Cannot verify the local Live Room registration" };
  }
  if (!info || !Number.isSafeInteger(info.pid) || info.pid <= 1 || typeof info.token !== "string" || !info.token ||
      !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
    return { ...offline, error: "Invalid local Live Room registration" };
  }
  if (!isProcessAlive(info.pid)) return offline;
  const health = await httpJsonRequest("GET", `http://127.0.0.1:${info.port}/api/health`, null, {}, 1800);
  if (!health?.ok || health.pid !== info.pid) {
    // 登记的进程仍在运行。不能把临时超时、端口错配当成冷启动，另起进程覆盖它的房间。
    return { ...offline, error: "Cannot confirm the running Live Room daemon. Check its registration and retry." };
  }
  return {
    running: true,
    info: { ...info, localApiUrl: `http://127.0.0.1:${info.port}` },
    health,
    activeRoom,
  };
}

// 确保本机后台协同守护进程已运行（通过启动锁文件串行冷启动，防止多窗口同时拉起双守护进程互覆状态）
async function ensureLocalDaemonRunning({ host = "0.0.0.0", port = 0, baseHome = DEFAULT_HOME } = {}) {
  const cur = await getDaemonStatus(baseHome);
  if (cur.error) return { ok: false, error: cur.error };
  if (cur.running && cur.info) return { ok: true, info: cur.info, reused: true };

  const { root } = resolveDaemonStatePaths(baseHome);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const spawnLock = path.join(root, "daemon-spawn.lock");
  const owner = process.pid + ":" + crypto.randomUUID();
  // 在短临界区内完成租约接管与释放；异步等候 daemon 上线时不会阻塞同一宿主的其他任务。
  const acquire = () => withFileLockSync(spawnLock, () => {
    let previous;
    try { previous = fs.readFileSync(spawnLock, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; previous = null; }
    if (previous !== null) {
      const holder = Number(previous.split(":")[0]);
      if (!Number.isSafeInteger(holder) || holder <= 1 || isProcessAlive(holder)) return false;
    }
    atomicWriteTextSync(spawnLock, owner, { expectedText: previous, defaultMode: 0o600 });
    return true;
  });
  let ownsLease = false, child = null, spawnFailure = "";
  try {
    const deadline = Date.now() + 4500;
    do {
      if (!ownsLease && acquire()) {
        ownsLease = true;
        // 第一次探活后可能已有其他窗口完整启动并释放了租约。
        const latest = await getDaemonStatus(baseHome);
        if (latest.error) return { ok: false, error: latest.error };
        if (latest.running) return { ok: true, info: latest.info, reused: true };
        child = spawn(process.execPath, [__filename, "--daemon", "--host", host,
          "--port", String(port || 0), "--home", baseHome], {
          detached: true, stdio: "ignore", windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        child.once("error", error => { spawnFailure = error.message; });
        child.once("exit", () => { spawnFailure ||= "Local Live Room daemon exited during startup"; });
        child.unref();
      }
      await delay(120);
      const status = await getDaemonStatus(baseHome);
      if (status.running) return { ok: true, info: status.info, reused: !child };
      if (spawnFailure) return { ok: false, error: spawnFailure };
    } while (Date.now() < deadline);
    if (child) terminateOwnedChild(child);
    return { ok: false, error: "Timed out starting local Live Room daemon" };
  } finally {
    if (ownsLease) withFileLockSync(spawnLock, () => {
      try { if (fs.readFileSync(spawnLock, "utf8") === owner) fs.unlinkSync(spawnLock); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    });
  }
}

// 从完整的房间邀请链接中提取 `apiBaseUrl`、`roomId` 与 `inviteToken`
function parseRoomJoinInput(rawUrlOrCode) {
  if (typeof rawUrlOrCode !== "string") return null;
  const s = rawUrlOrCode.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.hash) return null;
    const m = u.pathname.match(/^\/room\/([A-Za-z0-9_-]+)\/?$/);
    if (!m && u.pathname !== "/") return null;
    const roomId = m ? m[1] : u.searchParams.get("roomId") || "";
    const inviteToken = u.searchParams.get("token") || "";
    const apiBaseUrl = `${u.protocol}//${u.host}`;
    if (/^[A-Za-z0-9_-]{1,256}$/.test(roomId) && /^[!-~]{1,512}$/.test(inviteToken)) {
      return { apiBaseUrl, roomId, inviteToken };
    }
  } catch {}
  return null;
}

if (require.main === module && process.argv.includes("--daemon")) {
  // 从守护进程启动命令行参数中提取指定开关对应的配置值
  const argVal = (flag, def) => {
    const i = process.argv.indexOf(flag);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
  };
  const host = argVal("--host", "0.0.0.0");
  const port = Number(argVal("--port", "0")) || 0;
  const baseHome = argVal("--home", DEFAULT_HOME);
  const adminToken = argVal("--token", "");
  startLiveRoomServer({ host, port, baseHome, adminToken }).catch((err) => {
    process.stderr.write(`LiveRoomDaemon error: ${err?.message || err}\n`);
    process.exit(1);
  });
}

module.exports = {
  createHostedRoom,
  readActiveRoomConfig,
  writeActiveRoomConfig,
  startLiveRoomServer,
  httpJsonRequest,
  getDaemonStatus,
  ensureLocalDaemonRunning,
  MAX_ROOM_REQUEST_UNITS,
  parseRoomJoinInput,
};
