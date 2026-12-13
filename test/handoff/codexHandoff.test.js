// 验证 Codex 在目标窗口继续旧会话或创建新会话
"use strict";
const { setImmediate: yieldToHost } = require("node:timers/promises");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { once } = require("node:events");
const { CodexProvider } = require("../../src/providers/codexProvider");

// 创建只处理模拟 RPC 的子进程和窗口 API。
function fixture(t, { resumeError = false, windowId = "17", dropTurn = false, approval = false, terminal = "turn/completed", npmShim = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-handoff-"));
  const binary = path.join(dir, "app-server");
  const log = path.join(dir, "requests");
  fs.writeFileSync(binary, `
    const fs = require("node:fs");
    const readline = require("node:readline");
    let failNextResume = ${resumeError};
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
      if (id === undefined || !method) return;
      if (method === "thread/resume" && failNextResume) {
        failNextResume = false;
        console.log(JSON.stringify({ id, error: { message: "resume failed" } }));
        return;
      }
      const threadId = params.threadId || "new-thread";
      let result = {};
      if (method.startsWith("thread/")) result = { thread: { id: threadId } };
      if (method === "turn/start") {
        if (${dropTurn}) process.exit(0);
        result = { turn: { id: "accepted" } };
        if (${approval}) console.log(JSON.stringify({
          id, method: "item/commandExecution/requestApproval",
          params: { threadId, command: "fixture-command" }
        }));
        // 按测试参数模拟服务端终止通知。
        const completed = turnId => console.log(JSON.stringify({
          method: ${JSON.stringify(terminal)}, params: { threadId, turnId, willRetry: false, turn: { id: turnId, status: "completed" } }
        }));
        completed("unrelated");
        setTimeout(() => completed("accepted"), 100);
      }
      console.log(JSON.stringify({ id, result }));
    });
  `, { mode: 0o700 });
  const provider = new CodexProvider();
  // 使用当前 Node 可执行文件启动测试服务。
  let launcher = process.execPath;
  if (npmShim && process.platform === "win32") {
    const shimDir = path.join(dir, "npm tools (local)");
    const pkg = path.join(shimDir, "node_modules", "@openai", "codex");
    fs.mkdirSync(pkg, { recursive: true });
    launcher = path.join(shimDir, "codex.cmd");
    fs.writeFileSync(launcher, "@exit /b 9\r\n");
    fs.copyFileSync(binary, path.join(pkg, "cli.js"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({bin:{codex:"cli.js"}}));
  }
  provider.resolveCliBinary = () => launcher;
  // 模拟扩展已成功激活。
  provider._ensureExtensionActive = async () => true;
  const routes = [];
  const api = {
    // 解析测试 URI 以检查窗口路由。
    Uri: { parse: value => {
      const u = new URL(value);
      return { scheme: u.protocol.slice(0, -1), authority: u.host, path: u.pathname };
    } },
    // 生成包含目标窗口标识的测试外部地址。
    env: { uriScheme: "vscode", asExternalUri: async uri => ({
      ...uri, query: "windowId=" + windowId,
      // 合并 URI 的变更并保留窗口参数。
      with: changes => ({ ...uri, query: "windowId=" + windowId, ...changes }),
    }) },
    // 公布模拟的打开命令并记录路由调用。
    commands: { getCommands: async () => ["vscode.open"], executeCommand: async (command, uri) => routes.push([command, uri]) },
  };
  t.after(async () => {
    // Windows 在子进程关闭前会锁住其工作目录，先监听 close 再请求终止。
    const closed = [...provider._activeChildren].map(child => once(child, "close"));
    provider.dispose();
    await Promise.all(closed);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    provider, routes, api, dir,
    // 读取测试服务记录的请求。
    requests: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [],
    // 通过真实提供器接口提交测试会话。
    send: (sessionId, options = {}) => provider.sendPrompt(api, {}, {
      prompt: "fixture prompt", projectPath: dir, sessionId, sideChatHandoff: true, sessionTitle: "ignored", ...options
    }),
  };
}

for (const sessionId of ["existing", ""]) {
  test(`Codex handoff ${sessionId ? "resumes" : "creates"} and acknowledges the accepted turn`, async t => {
    const f = fixture(t);
    const result = await f.send(sessionId);
    const threadId = sessionId || "new-thread";
    assert.deepEqual(result, { ok: true, accepted: true, sessionId: threadId, reused: Boolean(sessionId), via: "extension" });
    const [child] = f.provider._activeChildren;
    assert.ok(child);
    await once(child, "close");
    assert.equal(f.provider._activeChildren.size, 0);
    assert.deepEqual(f.routes, [["vscode.open", {
      scheme: "vscode", authority: "openai.chatgpt", path: "/local/" + threadId, query: "windowId=17"
    }]]);
    const requests = f.requests().filter(req => req.method.startsWith("thread/") || req.method === "turn/start");
    assert.deepEqual(requests.map(r => r.method), [sessionId ? "thread/resume" : "thread/start", "turn/start"]);
    for (const req of requests) assert.equal(Object.hasOwn(req.params, "model"), false, "respect the active Codex profile");
    assert.equal(requests[1].params.threadId, threadId);
    assert.equal(requests[0].params.sandbox, undefined);
    assert.equal(requests[0].params.approvalPolicy, undefined);
  });
}

test("a persistent Codex server reached through the Windows npm launcher accepts JSON-RPC over stdin", async t => {
  const f = fixture(t, { npmShim: true });
  const result = await f.send("existing");
  assert.equal(result.accepted, true);
  const [child] = f.provider._activeChildren;
  assert.ok(child);
  await once(child, "close");
  assert.equal(f.requests().filter(r => r.method === "turn/start").length, 1);
  assert.equal(f.provider._activeChildren.size, 0);
});

test("failed resume never creates or sends another thread", async t => {
  const f = fixture(t, { resumeError: true });
  assert.match((await f.send("existing")).error, /resume failed/);
  assert.deepEqual(f.routes, []);
  assert.equal(f.requests().at(-1).method, "thread/resume");
  const [closing] = f.provider._activeChildren;
  assert.ok(closing, "the failed RPC still owns its server until its pipes close");
  await once(closing, "close");
  assert.equal(f.provider._activeChildren.size, 0);
});

test("missing window routing fails before submitting a turn", async t => {
  const f = fixture(t, { windowId: "" });
  assert.match((await f.send("")).error, /current VS Code window/);
  assert.deepEqual(f.requests(), []);
  assert.deepEqual(f.routes, []);
});

test("a foreground resume retry stays in Insiders and submits the original thread once", async t => {
  const f = fixture(t, { resumeError:true });
  const opened = [];
  f.api.env.uriScheme = "vscode-insiders";
  f.api.env.openExternal = async ({ scheme, path, query }) => { opened.push([scheme, path, query]); return true; };
  f.provider._sleep = async () => {};
  f.provider.detectFocusedSession = () => ({ sessionId:"existing" });
  f.provider.hasSessionOnDisk = () => true;
  f.provider.detectCapabilities = () => ({ hasExtension:true });
  const result = await f.send("existing", { sideChatHandoff:false, sessionTitle:"" });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, "existing");
  assert.deepEqual(opened, ["/local/existing", "/", "/local/existing"].map(route =>
    ["vscode-insiders", route, "windowId=17"]));
  const methods = f.requests().filter(r => r.method.startsWith("thread/") || r.method === "turn/start");
  assert.deepEqual(methods.map(r => r.method), ["thread/resume", "thread/resume", "turn/start"]);
  assert.ok(methods.every(r => r.params.threadId === "existing"));

  // 首次打开被拒时，精读的完成回执不能再次尝试导航。
  const denied = fixture(t);
  denied.provider.detectCapabilities = () => ({ hasExtension:true });
  const refused = [];
  denied.api.env.openExternal = async uri => { refused.push(uri.path); return false; };
  const reply = await denied.send("existing", { sideChatHandoff:false, sessionTitle:"" });
  assert.equal(reply.ok, true);
  assert.deepEqual(refused, ["/local/existing"]);
  assert.equal(denied.requests().filter(req => req.method === "turn/start").length, 1);
});

test("a rejected current-window command cannot submit or replay a handoff", async t => {
  const f = fixture(t);
  f.api.commands.executeCommand = async (cmd, uri) => { f.routes.push([cmd, uri]); return false; };
  const response = await f.send("existing");
  assert.equal(response.accepted, false);
  assert.equal(f.routes.length, 1);
  assert.deepEqual(f.requests().filter(req => req.method !== "initialize" && req.method !== "initialized")
    .map(req => req.method), ["thread/resume"]);
});

test("Codex archive and delete leave only the targeted conversation in the current Insiders window", async t => {
  const { api, provider } = fixture(t);
  const opened = [], mutations = [];
  api.env.uriScheme = "vscode-insiders";
  api.env.openExternal = async ({ scheme, authority, path, query }) => {
    opened.push([scheme, authority, path, query]);
    return true;
  };
  provider._sleep = async () => {};
  provider._rpc = async (_host, method) => { mutations.push(method); return { ok:true }; };
  provider._syncCompanionStores = () => {};
  provider.detectFocusedSession = () => ({ sessionId:"active" });
  await provider.archiveSession(api, { sessionId:"other" });
  assert.deepEqual(opened, []);
  await provider.archiveSession(api, { sessionId:"active" });
  await provider.deleteSession(api, { sessionId:"active" });
  assert.deepEqual(opened, Array(2).fill(["vscode-insiders", "openai.chatgpt", "/", "windowId=17"]));
  assert.deepEqual(mutations, ["thread/archive", "thread/archive", "thread/delete"]);
});

test("a stale or unaddressed window never receives an ordinary Codex route or a Home fallback", async t => {
  const { api, provider, routes } = fixture(t);
  api.window = { state: { focused:true } };
  api.env.openExternal = async uri => { routes.push(uri); return true; };
  provider.detectFocusedSession = () => ({ sessionId:"active" });
  provider._sleep = async () => {};
  for (const invalid of [{ query:"" }, { query:"windowId=1&windowId=2" }, { authority:"other" },
    { scheme:"vscode-insiders" }, { path:"/local/wrong" }, null]) {
    api.env.asExternalUri = async uri => {
      if (!invalid) throw Error("closed");
      return { ...uri, query:"windowId=17", ...invalid };
    };
    assert.equal(await provider.launchInExtension(api, { sessionId:"active" }), false);
    await provider._navigateSideChatAway(api, "active");
    assert.deepEqual(routes, []);
  }
  api.env.asExternalUri = async uri => {
    api.window.state.focused = false;
    return { ...uri, query:"windowId=17" };
  };
  assert.equal(await provider.launchInExtension(api, { sessionId:"active" }), false);
  assert.deepEqual(routes, []);
});

test("connection lost after submission reports unknown acceptance and never repeats the turn", async t => {
  const f = fixture(t, { dropTurn: true });
  const result = await f.send("existing");
  assert.equal(result.ok, false);
  assert.equal(result.accepted, null);
  assert.equal(result.uncertain, true);
  assert.equal(f.requests().filter(r => r.method === "turn/start").length, 1);
});

test("unavailable approval UI declines the request even if its ID matches a client request", async t => {
  const f = fixture(t, { approval: true });
  assert.equal((await f.send("existing")).accepted, true);
  await once([...f.provider._activeChildren][0], "close");
  assert.equal(f.requests().find(r => r.result)?.result.decision, "decline");
});

for (const terminal of ["turn/failed", "error"]) {
  test(`terminal ${terminal} releases the acknowledged turn's app-server`, { timeout: 5000 }, async t => {
    const f = fixture(t, { terminal });
    assert.equal((await f.send("existing")).accepted, true);
    await once([...f.provider._activeChildren][0], "close");
    assert.equal(f.provider._activeChildren.size, 0);
  });
}

test("a cancelled editor open releases the reservation and cannot submit a late turn", async t => {
  const { sendCodexHandoff } = require("../../src/services/codexHandoff");
  const f = fixture(t);
  f.api.workspace = { isTrusted: true };
  let opening;
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  const opened = new Promise(resolve => { opening = resolve; });
  // 模拟窗口打开请求已经发出但尚未返回。
  f.api.commands.executeCommand = () => { opening(); return stalled; };
  const registry = {
    // 向注册表返回测试提供器。
    get: () => f.provider,
    // 将注册表调用转交给测试提供器。
    sendPrompt: (_, api, bridge, options) => f.provider.sendPrompt(api, bridge, options),
  };
  // 携带额外参数发起一次接力。
  const send = extra => sendCodexHandoff({ registry, vscode: f.api, baseHome: f.dir }, {
    mode: "new", projectPath: f.dir, prompt: "test", ...extra,
  });
  const cancel = new AbortController();
  const pending = send({ signal: cancel.signal });
  await opened;
  cancel.abort();
  assert.equal((await pending).accepted, false);
  release();
  await yieldToHost();
  assert.equal(f.requests().some(r => r.method === "turn/start"), false);
  assert.equal((await send({ deadline: Date.now() - 1 })).accepted, false);
  assert.equal((await send({})).accepted, true);
  assert.equal(f.requests().filter(r => r.method === "turn/start").length, 1);
});

test("an unresponsive extension activation expires before any RPC is launched", async t => {
  const f = fixture(t);
  let finish;
  // 延迟模拟的扩展激活，以测试取消时序。
  f.provider._ensureExtensionActive = () => new Promise(resolve => { finish = resolve; });
  const result = await f.send("existing", { deadline: Date.now() + 50 });
  assert.equal(result.accepted, false);
  finish(true);
  await yieldToHost();
  assert.deepEqual(f.requests(), []);
  assert.equal(f.provider._activeChildren.size, 0);
});

test("a removed workspace fails before a standalone thread can start", async t => {
  const f = fixture(t);
  const result = await f.send("", { projectPath: path.join(f.dir, "removed-project") });
  assert.equal(result.accepted, false);
  assert.match(result.error, /workspace is no longer available/);
  assert.deepEqual(f.requests(), []);
  assert.deepEqual(f.routes, []);
});
