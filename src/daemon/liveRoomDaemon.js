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

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { escapeHtml: _escapeHtml, isPidAlive: isProcessAlive } = require("../core/types");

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

// 以 `0600` 私有权限安全写入包含房间邀请令牌的 JSON 状态文件
function _writeJsonSafe(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    if (process.platform !== "win32") fs.chmodSync(fp, 0o600);
  } catch {}
}

// 判断请求来源 IP 是否为本机回环地址（127.0.0.1 / ::1）
function _isLoopbackAddress(addr) {
  const clean = String(addr || "").trim();
  return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
}

// 读取当前工作区已加入或主持的活跃协同房间连接配置
function readActiveRoomConfig(baseHome = DEFAULT_HOME) {
  const { activeRoomFile } = resolveDaemonStatePaths(baseHome);
  return _readJsonSafe(activeRoomFile, null);
}

// 保存或清空（传 `null`）当前活跃的协同房间连接配置
function writeActiveRoomConfig(cfg, baseHome = DEFAULT_HOME) {
  const { activeRoomFile } = resolveDaemonStatePaths(baseHome);
  if (!cfg) {
    try {
      if (fs.existsSync(activeRoomFile)) fs.unlinkSync(activeRoomFile);
    } catch {}
    return null;
  }
  _writeJsonSafe(activeRoomFile, cfg);
  return cfg;
}

/* ==========================================================================
 * 一、进程内 / 独立后台共用的 HTTP + SSE + 端口预览代理服务器核心
 * ========================================================================== */

// 创建进程内或守护进程共用的实时协同房间 HTTP + SSE + 本地端口反向代理服务实例
function createLiveRoomServer({ baseHome = DEFAULT_HOME, adminToken = "" } = {}) {
  const paths = resolveDaemonStatePaths(baseHome);
  fs.mkdirSync(paths.root, { recursive: true });
  const daemonToken = adminToken || crypto.randomBytes(16).toString("hex");

  // 恢复持久化的房间列表，重启后历史房间与共享产物不丢失
  // Hydrate persisted rooms so restarting VS Code or daemon preserves shared rooms & artifacts
  const persisted = _readJsonSafe(paths.roomsStoreFile, { rooms: {} });
  const rooms = new Map();
  for (const [rid, rObj] of Object.entries(persisted?.rooms || {})) {
    if (rObj && rObj.roomId) rooms.set(rid, rObj);
  }

  // roomId -> Set<http.ServerResponse> (SSE 实时订阅连接池 / Active SSE subscribers per room)
  const sseClients = new Map();

  // 将内存中的全部局域网协同房间状态原子持久化写入本地 JSON 存储
  const persistRooms = () => {
    const obj = {};
    for (const [k, v] of rooms.entries()) obj[k] = v;
    _writeJsonSafe(paths.roomsStoreFile, { version: 1, rooms: obj });
  };

  // 向指定协同房间内所有在线的 SSE 客户端实时广播房间事件
  const broadcastRoomEvent = (roomId, eventType, payload) => {
    const subs = sseClients.get(roomId);
    if (!subs || subs.size === 0) return;
    const msg = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(subs)) {
      try {
        res.write(msg);
      } catch {
        subs.delete(res);
      }
    }
  };

  // 读取并解析 HTTP 请求体中的 UTF-8 JSON 数据（带体积上限保护）
  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 6 * 1024 * 1024) {
          reject(new Error("Payload too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (!raw.trim()) return resolve({});
        try {
          resolve(JSON.parse(raw));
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

  // 校验请求是否携带本机守护进程管理令牌或来自本机回环管理调用
  const isPrivilegedHostCaller = (req) => {
    const hdrTok = String(req.headers["x-daemon-token"] || "").trim();
    if (hdrTok && hdrTok === daemonToken) return true;
    // Allow direct local non-browser host calls (VS Code extension / local CLI on 127.0.0.1 without browser Origin)
    return _isLoopbackAddress(req.socket?.remoteAddress) && !req.headers.origin;
  };

  // 校验请求头或 URL 参数中的房间邀请令牌是否具备该房间的访问权限
  const verifyRoomAccess = (room, req, urlObj) => {
    if (!room || !room.inviteToken) return false;
    const tok = String(
      req.headers["x-room-token"] ||
        req.headers["x-daemon-token"] ||
        urlObj.searchParams.get("token") ||
        ""
    ).trim();
    const safeRoomId = String(room.roomId || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cookieHeader = String(req.headers.cookie || "");
    const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)mhh_room_${safeRoomId}=([^;]+)`));
    const cookieTok = cookieMatch ? cookieMatch[1].trim() : "";
    return Boolean(
      (tok && (tok === room.inviteToken || tok === daemonToken)) ||
        (cookieTok && cookieTok === room.inviteToken)
    );
  };

  // 渲染局域网浏览器可直接打开查看的实时协同房间看板与共享产物网页
  const renderBrowserRoomPage = (room, hostHeader) => {
    const peers = Object.values(room.peers || {});
    const artifacts = Object.values(room.artifacts || {});
    const tasks = Array.isArray(room.tasks) ? room.tasks : [];
    const ports = Object.values(room.exposedPorts || {});
    const events = (room.events || []).slice(0, 20);
    const baseProto = `http://${hostHeader}`;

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
            `<div class="row"><a href="${baseProto}/preview/${encodeURIComponent(room.roomId)}/${
              pt.port
            }/?token=${encodeURIComponent(room.inviteToken)}" target="_blank">↗ Port ${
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
      room.inviteToken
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
        const peerId = String(body.peerId || `peer-${os.hostname()}`);
        const peerName = String(body.peerName || os.userInfo().username || "Host");
        const now = Date.now();

        const room = existing || {
          roomId,
          name: String(body.name || "Harness Hub Live Room"),
          projectPath: String(body.projectPath || ""),
          inviteToken,
          createdAt: now,
          updatedAt: now,
          peers: {},
          artifacts: {},
          tasks: [],
          goal: "",
          sharedMemoryMd: "",
          sharedSessions: [],
          exposedPorts: {},
          events: [],
        };

        if (body.name) room.name = String(body.name);
        if (body.projectPath) room.projectPath = String(body.projectPath);
        room.updatedAt = now;
        room.peers[peerId] = {
          peerId,
          peerName,
          role: "host",
          device: os.hostname(),
          harnesses: Array.isArray(body.harnesses) ? body.harnesses : ["antigravity", "codex", "claude"],
          joinedAt: now,
          lastSeenAt: now,
        };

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
          room,
        });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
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
        const peerId = String(body.peerId || `peer-${crypto.randomBytes(3).toString("hex")}`);
        const peerName = String(body.peerName || os.hostname() || "Teammate");
        room.peers[peerId] = {
          peerId,
          peerName,
          role: "member",
          device: String(body.device || os.hostname()),
          harnesses: Array.isArray(body.harnesses) ? body.harnesses : ["antigravity", "codex", "claude"],
          joinedAt: room.peers[peerId]?.joinedAt || now,
          lastSeenAt: now,
        };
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
        return sendJson(res, 200, { ok: true, peerId, room });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    }

    // 4. 浏览器可视化房间看板 / Browser Live Room Dashboard
    const roomPageMatch = pathname.match(/^\/room\/([A-Za-z0-9_-]+)$/);
    if (req.method === "GET" && roomPageMatch) {
      const room = rooms.get(roomPageMatch[1]);
      if (!verifyRoomAccess(room, req, urlObj)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("403 Forbidden: Valid room invite token required.");
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": `mhh_room_${room.roomId}=${room.inviteToken}; Path=/; HttpOnly; SameSite=Lax`,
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
      if (!verifyRoomAccess(room, req, urlObj)) {
        return sendJson(res, 403, { ok: false, error: "Unauthorized room token" });
      }

      if (req.method === "GET" && action === "state") {
        return sendJson(res, 200, {
          ok: true,
          room,
          peers: Object.values(room.peers || {}),
          artifacts: Object.values(room.artifacts || {}),
          exposedPorts: Object.values(room.exposedPorts || {}),
        });
      }

      if (req.method === "GET" && action === "peers") {
        return sendJson(res, 200, { ok: true, peers: Object.values(room.peers || {}) });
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
        const now = Date.now();
        if (typeof body.sharedMemoryMd === "string") room.sharedMemoryMd = body.sharedMemoryMd;
        if (typeof body.goal === "string") room.goal = body.goal;
        if (Array.isArray(body.tasks)) room.tasks = body.tasks;
        if (Array.isArray(body.sharedSessions)) room.sharedSessions = body.sharedSessions.slice(0, 30);
        if (Array.isArray(body.artifacts)) {
          for (const art of body.artifacts) {
            if (art?.id) room.artifacts[art.id] = art;
          }
        } else if (body.artifact?.id) {
          room.artifacts[body.artifact.id] = body.artifact;
        }
        if (body.message) {
          room.events = [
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
        room.updatedAt = now;
        persistRooms();
        broadcastRoomEvent(roomId, "room_update", {
          type: "sync",
          updatedAt: now,
          artifactCount: Object.keys(room.artifacts || {}).length,
          taskCount: (room.tasks || []).length,
        });
        return sendJson(res, 200, {
          ok: true,
          updatedAt: now,
          artifactCount: Object.keys(room.artifacts || {}).length,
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
        const taskId = String(body.taskId || `rtask-${now.toString(36)}`);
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
        room.tasks = tasks;
        const ev = {
          id: `ev-${now.toString(36)}`,
          ts: now,
          type: "task_assigned",
          author: String(body.author || "Coordinator"),
          message: `Assigned "${item.title}" to ${item.assignedPeer ? `${item.assignedPeer} / ` : ""}${item.assignee}`,
        };
        room.events = [ev, ...(room.events || [])].slice(0, 60);
        room.updatedAt = now;
        persistRooms();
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
        room.exposedPorts = room.exposedPorts || {};
        room.exposedPorts[String(port)] = {
          port,
          label: String(body.label || `Local Dev Server :${port}`),
          exposedBy: String(body.author || os.hostname()),
          exposedAt: now,
        };
        const addr = server.address();
        const daemonPort = typeof addr === "object" && addr ? addr.port : 0;
        const lanIp = listLanIpv4Addresses()[0] || "127.0.0.1";
        const previewUrl = `http://${lanIp}:${daemonPort}/preview/${roomId}/${port}/?token=${room.inviteToken}`;
        const localPreviewUrl = `http://127.0.0.1:${daemonPort}/preview/${roomId}/${port}/?token=${room.inviteToken}`;
        room.updatedAt = now;
        persistRooms();
        broadcastRoomEvent(roomId, "room_update", { type: "port_exposed", port, previewUrl });
        return sendJson(res, 200, { ok: true, port, previewUrl, localPreviewUrl });
      }
    }

    // 6. 免部署本地开发端口反向代理（`/preview/:roomId/:port/*` -> `http://127.0.0.1:<port>/*`）
    // Zero-deploy localhost port preview proxy gated by room invite token / session cookie
    const previewMatch = pathname.match(/^\/preview\/([A-Za-z0-9_-]+)\/(\d+)(\/.*)?$/);
    if (previewMatch) {
      const roomId = previewMatch[1];
      const targetPort = Number(previewMatch[2]);
      const forwardPath = previewMatch[3] || "/";
      const room = rooms.get(roomId);
      if (!verifyRoomAccess(room, req, urlObj)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("403 Forbidden: Room invite token required for preview.");
      }
      if (!room.exposedPorts || !room.exposedPorts[String(targetPort)]) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(`Port ${targetPort} has not been explicitly exposed in Room ${roomId}.`);
      }

      const fwdParams = new URLSearchParams(urlObj.searchParams);
      fwdParams.delete("token");
      const fwdQs = fwdParams.toString();
      const targetUrlPath = `${forwardPath}${fwdQs ? `?${fwdQs}` : ""}`;

      const upstreamHeaders = { ...req.headers, host: `127.0.0.1:${targetPort}` };
      delete upstreamHeaders["x-room-token"];
      delete upstreamHeaders["x-daemon-token"];
      if (upstreamHeaders.cookie) {
        const filteredCookies = String(upstreamHeaders.cookie)
          .split(";")
          .map((c) => c.trim())
          .filter((c) => c && !/^mhh_room_/i.test(c));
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
            outHeaders["set-cookie"] = `mhh_room_${room.roomId}=${room.inviteToken}; Path=/; HttpOnly; SameSite=Lax`;
          }
          res.writeHead(proxyRes.statusCode || 200, outHeaders);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on("timeout", () => {
        proxyReq.destroy(new Error("Upstream preview timed out"));
      });
      proxyReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`502 Localhost Preview Unreachable (127.0.0.1:${targetPort}): ${err.message}`);
        } else {
          res.end();
        }
      });
      req.pipe(proxyReq);
      return;
    }

      return sendJson(res, 404, { ok: false, error: `Unknown daemon route: ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
      try {
        res.end();
      } catch {}
    }
  });

  return { server, daemonToken, rooms, closeSseClients };
}

// 启动协同房间 HTTP 服务器并把监听端口、PID 与管理令牌登记到 `daemon.json`
function startLiveRoomServer({ host = "0.0.0.0", port = 0, baseHome = DEFAULT_HOME, adminToken = "" } = {}) {
  const { server, daemonToken, rooms, closeSseClients } = createLiveRoomServer({ baseHome, adminToken });
  const paths = resolveDaemonStatePaths(baseHome);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const info = {
        pid: process.pid,
        host,
        port: actualPort,
        token: daemonToken,
        localApiUrl: `http://127.0.0.1:${actualPort}`,
        lanIps: listLanIpv4Addresses(),
        startedAt: Date.now(),
      };
      _writeJsonSafe(paths.daemonInfoFile, info);
      resolve({
        ok: true,
        info,
        rooms,
        close: () =>
          new Promise((r) => {
            try {
              if (fs.existsSync(paths.daemonInfoFile)) {
                const cur = _readJsonSafe(paths.daemonInfoFile, null);
                if (cur?.pid === process.pid) fs.unlinkSync(paths.daemonInfoFile);
              }
            } catch {}
            closeSseClients();
            if (typeof server.closeAllConnections === "function") {
              try {
                server.closeAllConnections();
              } catch {}
            }
            server.close(() => r());
          }),
      });
    });
  });
}

/* ==========================================================================
 * 二、客户端 HTTP 调用与守护进程按需拉起管理（零配置自动唤醒）
 * ========================================================================== */

// 发送带超时保护的 HTTP(S) JSON 请求并自动解析响应体
function httpJsonRequest(method, fullUrl, body = null, headers = {}, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(fullUrl);
    } catch (err) {
      return resolve({ ok: false, error: err?.message || "Invalid URL" });
    }
    const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const transport = u.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname: u.hostname,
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
        res.on("data", (d) => {
          raw += d;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw || "{}");
            resolve({ status: res.statusCode || 200, ...parsed });
          } catch {
            resolve({
              ok: (res.statusCode || 500) < 400,
              status: res.statusCode || 500,
              raw,
            });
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

// 检查本机协同守护进程是否存活且健康探针可正常响应
async function getDaemonStatus(baseHome = DEFAULT_HOME) {
  const { daemonInfoFile } = resolveDaemonStatePaths(baseHome);
  const info = _readJsonSafe(daemonInfoFile, null);
  if (!info || !info.port || !isProcessAlive(info.pid)) {
    return { running: false, info: null, activeRoom: readActiveRoomConfig(baseHome) };
  }
  const health = await httpJsonRequest("GET", `http://127.0.0.1:${info.port}/api/health`, null, {}, 1800);
  if (!health?.ok) {
    return { running: false, info: null, activeRoom: readActiveRoomConfig(baseHome) };
  }
  return {
    running: true,
    info,
    health,
    activeRoom: readActiveRoomConfig(baseHome),
  };
}

// 确保本机后台协同守护进程已运行（已存活直接复用，未启动则分离拉起独立 Node 子进程）
async function ensureLocalDaemonRunning({ host = "0.0.0.0", port = 0, baseHome = DEFAULT_HOME } = {}) {
  const cur = await getDaemonStatus(baseHome);
  if (cur.running && cur.info) return { ok: true, info: cur.info, reused: true };

  // 作为独立后台子进程分离启动，关闭单个 VS Code 窗口不中断多端协同房间
  // Spawn detached pure-Node daemon process so Live Collaboration Rooms survive individual window reloads
  const token = crypto.randomBytes(16).toString("hex");
  const child = spawn(
    process.execPath,
    [__filename, "--daemon", "--host", host, "--port", String(port || 0), "--home", baseHome, "--token", token],
    {
      detached: true,
      stdio: "ignore",
      env: process.env,
    }
  );
  child.unref();

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const st = await getDaemonStatus(baseHome);
    if (st.running && st.info) {
      return { ok: true, info: st.info, reused: false };
    }
  }
  return { ok: false, error: "Timed out starting local Live Room daemon" };
}

// 从完整的房间邀请链接中提取 `apiBaseUrl`、`roomId` 与 `inviteToken`
function parseRoomJoinInput(rawUrlOrCode) {
  const s = String(rawUrlOrCode || "").trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    const m = u.pathname.match(/\/room\/([A-Za-z0-9_-]+)/);
    const roomId = m ? m[1] : u.searchParams.get("roomId") || "";
    const inviteToken = u.searchParams.get("token") || "";
    const apiBaseUrl = `${u.protocol}//${u.host}`;
    if (roomId && inviteToken) {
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
  readActiveRoomConfig,
  writeActiveRoomConfig,
  startLiveRoomServer,
  httpJsonRequest,
  getDaemonStatus,
  ensureLocalDaemonRunning,
  parseRoomJoinInput,
};
