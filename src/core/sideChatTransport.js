// 在本机编辑器窗口间转发侧聊请求和回执
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { readCommunicationFile } = require("./communicationFiles");

const MAX_BYTES = 256 * 1024;
// 三个顺序 RPC 最多占用 20 + 20 + 30 秒，预留工作台打开视图和传输时间。
const DISPATCH_TIMEOUT_MS = 100_000;
const PROBE_TIMEOUT_MS = 1_200;
const HEARTBEAT_MS = 5_000;
const LEASE_MS = 20_000;
const REQUEST_KEYS = new Set(["projectPath", "prompt", "mode", "taskId", "sourceHarness", "sourceSessionId", "targetHarness", "targetSessionId", "targetTitle"]);

// 仅在本用户的私有注册目录保存窗口的随机密钥和回环端口。
function registry(baseHome) {
  const dir = path.join(baseHome, ".multi-harness-hub", "side-chat-windows");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Side Chat window registry is not private");
  }
  return dir;
}

// 路径必须指向现有的绝对目录，同一符号链接目标视为同一工作区。
function canonical(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return "";
  try {
    const real = fs.realpathSync.native(value);
    return fs.statSync(real).isDirectory() ? real : "";
  } catch { return ""; }
}

// 限定专用端点的数据结构和大小，拒绝通用编辑器命令。
function valid(input) {
  return input && Object.keys(input).every((k) => REQUEST_KEYS.has(k))
    && typeof input.prompt === "string" && input.prompt.trim().length > 0
    && Buffer.byteLength(input.prompt) <= 96 * 1024
    && typeof input.projectPath === "string" && input.projectPath.length <= 8192
    && [undefined, "auto", "continue", "new"].includes(input.mode)
    && [undefined, "antigravity", "codex", "claude"].includes(input.targetHarness)
    && ["taskId", "sourceHarness", "sourceSessionId", "targetSessionId", "targetTitle"].every((k) =>
      input[k] === undefined || (typeof input[k] === "string" && input[k].length <= 1024));
}

// 加密和认证消息，即使系统将旧端口分配给其他程序也不会泄漏提示词。
function seal(key, direction, data) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(direction));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
}

// 验证认证标签后才解析消息，区分请求和响应以防止反射。
function unseal(key, direction, text) {
  const wire = Buffer.from(text, "base64");
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, wire.subarray(0, 12));
  cipher.setAAD(Buffer.from(direction));
  cipher.setAuthTag(wire.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(wire.subarray(28)), cipher.final()]));
}

// 按收到的字节数限制消息体，同时适用于请求和响应。
async function readBody(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error("Side Chat message too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// 保存扩展宿主启动时继承的 CLI 管道标识，用于区分打开同一项目的窗口。
function cliHook() {
  return process.env.VSCODE_IPC_HOOK_CLI || process.env.IPC_HOOK_CLI || "";
}

// 注册当前窗口，探测与实际投递时均重新检查窗口当前打开的工作区（支持独立 Hub 窗口承接已登记项目）。
function registerSideChatWindow({ baseHome = os.homedir(), getProjects, getRegisteredProjects = () => [], isFocused, onDispatch }) {
  const key = crypto.randomBytes(32);
  const hook = cliHook();
  const file = path.join(registry(baseHome), crypto.randomUUID() + ".json");
  const seen = new Map();
  const activeControllers = new Set();
  let disposed = false;
  let heartbeat;
  const server = http.createServer(async (req, res) => {
    const timer = setTimeout(() => res.destroy(), DISPATCH_TIMEOUT_MS + 1000);
    res.once("close", () => clearTimeout(timer));
    try {
      if (req.method !== "POST" || req.url !== "/side-chat") throw new Error();
      const data = unseal(key, "request", await readBody(req));
      const now = Date.now();
      if (!Number.isSafeInteger(data.at) || Math.abs(now - data.at) > 15000 ||
          typeof data.id !== "string" || data.id.length !== 36 || seen.has(data.id)) throw new Error();
      for (const [id, expires] of seen) if (expires < now) seen.delete(id);
      seen.set(data.id, data.at + 15000);
      const project = canonical(data.projectPath);
      const direct = !!project && (await getProjects()).some((p) => canonical(p) === project);
      const registered = !direct && !!project && (await getRegisteredProjects()).some((p) => canonical(p) === project);
      const matches = direct || registered;
      let result;
      if (disposed || res.destroyed || Date.now() >= data.at + (data.op === "probe" ? PROBE_TIMEOUT_MS : DISPATCH_TIMEOUT_MS)) {
        throw new Error();
      }
      if (data.op === "probe") {
        result = { ok: true, matches, direct, focused: Boolean(await isFocused()), hook };
      } else if (data.op === "dispatch" && matches && valid(data.request) && canonical(data.request.projectPath) === project) {
        const controller = new AbortController();
        activeControllers.add(controller);
        // 连接断开时取消当前请求。
        const disconnect = () => controller.abort();
        res.once("close", disconnect);
        try {
          result = await onDispatch({ ...data.request, projectPath: project,
            deadline: data.at + DISPATCH_TIMEOUT_MS, signal: controller.signal });
        } finally {
          res.off("close", disconnect);
          activeControllers.delete(controller);
        }
      } else {
        result = { ok: false, error: "Side Chat request or workspace no longer matches" };
      }
      res.end(seal(key, "response", { id: data.id, result }));
    } catch { res.writeHead(400).end(); }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      try {
        if (disposed) { server.close(); resolve(); return; }
        const entry = { port: server.address().port, key: key.toString("hex"), pid: process.pid, hook };
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, file);
        // 租约只由可读取当前项目与焦点的宿主续期；卡死的进程会自然退出候选集合。
        let refreshing = false;
        heartbeat = setInterval(async () => {
          if (refreshing) return;
          refreshing = true;
          try {
            await Promise.all([getProjects(), isFocused()]);
            if (!disposed) {
              const now = new Date();
              fs.utimesSync(file, now, now);
            }
          } catch {} finally { refreshing = false; }
        }, HEARTBEAT_MS);
        heartbeat.unref();
        server.unref();
        resolve({ port: entry.port });
      } catch (error) { server.close(); reject(error); }
    });
  });
  // 释放传输服务及其监听资源。
  return { ready, dispose() {
    disposed = true;
    for (const controller of activeControllers) {
      try { controller.abort(); } catch {}
    }
    activeControllers.clear();
    clearInterval(heartbeat);
    fs.rmSync(file, { force: true });
    if (server.listening) {
      server.close();
      // 断开在途连接，触发其 AbortSignal，避免窗口重载后仍向旧窗口投递。
      server.closeAllConnections();
    }
  } };
}

// 每个请求只发送一次，响应必须由对应窗口认证并与请求标识一致。
async function exchange(entry, op, projectPath, request) {
  const key = Buffer.from(entry.key, "hex");
  const id = crypto.randomUUID();
  const body = seal(key, "request", { id, at: Date.now(), op, projectPath, request });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: entry.port, path: "/side-chat", method: "POST", agent: false }, async (res) => {
      try {
        const reply = unseal(key, "response", await readBody(res));
        if (reply.id !== id || typeof reply.result?.ok !== "boolean") throw new Error("Invalid window response");
        resolve(reply.result);
      } catch (error) { reject(error); }
    });
    const timer = setTimeout(() => req.destroy(new Error("Side Chat window timed out")), op === "probe" ? PROBE_TIMEOUT_MS : DISPATCH_TIMEOUT_MS);
    req.once("close", () => clearTimeout(timer));
    req.once("error", reject);
    req.end(body);
  });
}

// 探测所有已注册窗口，在唯一可信目标上最多执行一次投递。
async function dispatchToSideChatWindow({ baseHome = os.homedir(), ...request }) {
  let dispatched = false;
  try {
    const project = canonical(request.projectPath);
    if (!valid(request) || !project) return { ok: false, error: "Invalid Side Chat request or workspace" };
    const dir = registry(baseHome);
    const names = fs.readdirSync(dir).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n));
    const hook = cliHook();
    const entries = [];
    const readRegistration = file => readCommunicationFile(dir, file, { maxBytes: 16384, privateMode: true });
    for (const name of names) {
      const file = path.join(dir, name);
      let snapshot;
      try {
        snapshot = readRegistration(file);
      } catch (error) {
        if (error.code !== "MHH_COMMUNICATION_FILE_CHANGED") continue;
        // 心跳续租可能恰好改变时间戳。只重读登记一次，仍不稳定则中止整次路由，
        // 防止漏掉前台窗口后把同项目的后台窗口当作唯一目标。
        snapshot = readRegistration(file);
      }
      try {
        const { text, mtimeMs } = snapshot;
        const entry = JSON.parse(text);
        if (!entry || !Number.isSafeInteger(entry.pid) || entry.pid < 1 || !Number.isInteger(entry.port) ||
            entry.port < 1 || entry.port > 65535 || typeof entry.key !== "string" || !/^[a-f0-9]{64}$/i.test(entry.key) ||
            typeof entry.hook !== "string") throw new Error("Invalid Side Chat window registration");
        try { process.kill(entry.pid, 0); } catch (e) {
          if (e.code !== "ESRCH") throw e;
          fs.rmSync(file, { force: true });
          continue;
        }
        if (Date.now() - mtimeMs <= LEASE_MS) entries.push(entry);
      } catch {
        // 无效/不可读取的登记不具备路由资格。认证后无回执的请求仍不得重试。
        continue;
      }
    }
    // 已继承 CLI 管道的直接项目窗口优先；若当前管道仅命中独立聚合窗口，继续探测其他管道中的直接项目窗口。
    const preferred = entries.filter((entry) => hook && entry.hook === hook);
    const groups = [preferred, entries.filter((entry) => !preferred.includes(entry))].filter((g) => g.length > 0);
    let targets = [];
    for (const group of groups) {
      const probes = await Promise.all(group.map(async (entry) => {
        try {
          const info = await exchange(entry, "probe", project);
          return info.matches ? { entry, ...info } : null;
        } catch (error) {
          if (error.code === "ECONNREFUSED") return null;
          throw error;
        }
      }));
      targets.push(...probes.filter(Boolean));
      if (targets.some((item) => item.direct)) break;
    }
    if (targets.length > 1 && targets.some((item) => item.direct)) {
      targets = targets.filter((item) => item.direct);
    }
    if (targets.length > 1 && hook && targets.some((item) => item.entry.hook === hook)) {
      targets = targets.filter((item) => item.entry.hook === hook);
    }
    if (targets.length > 1) targets = targets.filter((item) => item.focused);
    if (targets.length !== 1) return { ok: false, error: "No unique open Side Chat window for this workspace" };
    dispatched = true;
    return await exchange(targets[0].entry, "dispatch", project, request);
  } catch {
    return { ok: false, uncertain: dispatched, error: dispatched ? "Delivery unconfirmed; request was not retried" : "Unable to verify Side Chat windows" };
  }
}

module.exports = { DISPATCH_TIMEOUT_MS, registerSideChatWindow, dispatchToSideChatWindow };
