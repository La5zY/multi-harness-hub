// 验证本机跨窗口通信和未获授权的请求处理
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { registerSideChatWindow, dispatchToSideChatWindow } = require("../../src/core/sideChatTransport");

// 用隔离目录模拟两个窗口和动态工作区，不启动任何编辑器。
test("routes exactly once to a private open Side Chat window", async (t) => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ipc-"));
  const project = path.join(baseHome, "project");
  const alias = path.join(baseHome, "alias");
  fs.mkdirSync(project);
  fs.symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const windows = [];
  const calls = [];
  const oldHook = process.env.VSCODE_IPC_HOOK_CLI;
  t.after(() => {
    for (const window of windows) window.dispose();
    if (oldHook === undefined) delete process.env.VSCODE_IPC_HOOK_CLI;
    else process.env.VSCODE_IPC_HOOK_CLI = oldHook;
    fs.rmSync(baseHome, { recursive: true, force: true });
  });
  const state = [{ projects: [project], focus: false }, { projects: [alias], focus: true }];
  for (let i = 0; i < state.length; i++) {
    process.env.VSCODE_IPC_HOOK_CLI = "hook" + i;
    const window = registerSideChatWindow({
      // 读取指定测试窗口当前公开的项目与焦点。
      baseHome, getProjects: () => state[i].projects, isFocused: () => state[i].focus,
      // 记录由该窗口接受的接力请求。
      onDispatch: (request) => {
        calls.push(i);
        assert.ok(request.deadline > Date.now());
        assert.equal(request.signal.aborted, false);
        assert.equal(request.projectPath, fs.realpathSync.native(project));
        if (request.prompt === "throw") throw new Error("request may have been accepted");
        return { ok: true, id: i };
      },
    });
    windows.push(window);
    await window.ready;
  }
  const request = { baseHome, projectPath: alias, prompt: "private prompt", mode: "auto" };
  process.env.VSCODE_IPC_HOOK_CLI = "hook0";
  assert.deepEqual(await dispatchToSideChatWindow(request), { ok: true, id: 0 });
  process.env.VSCODE_IPC_HOOK_CLI = "other";
  assert.deepEqual(await dispatchToSideChatWindow(request), { ok: true, id: 1 });
  state[1].focus = false;
  assert.equal((await dispatchToSideChatWindow(request)).ok, false);
  state[0].projects = [];
  assert.deepEqual(await dispatchToSideChatWindow(request), { ok: true, id: 1 });
  assert.equal((await dispatchToSideChatWindow({ ...request, command: "forbidden" })).ok, false);
  assert.equal((await dispatchToSideChatWindow({ ...request, prompt: "throw" })).uncertain, true);
  assert.deepEqual(calls, [0, 1, 1, 1]);
  const registryPath = path.join(baseHome, ".multi-harness-hub", "side-chat-windows");
  const fixtureFile = path.join(registryPath, "00000000-0000-0000-0000-000000000000.json");
  fs.writeFileSync(fixtureFile, JSON.stringify({pid:process.pid,port:"42",key:"fixture",hook:""}), {mode:0o600});
  assert.equal((await dispatchToSideChatWindow(request)).id,1);
  assert.deepEqual(calls,[0,1,1,1,1]);
  fs.unlinkSync(fixtureFile);
  const dir = path.join(baseHome, ".multi-harness-hub", "side-chat-windows");
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes(request.prompt));
    if (process.getuid) assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
  for (const window of windows) {
    const {port} = await window.ready;
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/side-chat" }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end(JSON.stringify(request));
    });
    assert.equal(status, 400);
  }
  assert.deepEqual(calls, [0, 1, 1, 1, 1]);
  // 用独立 Node 进程模拟 stdio MCP，确认不依赖同进程内存或 editor API。
  const script = "require(process.argv[1]).dispatchToSideChatWindow(JSON.parse(process.argv[2])).then(r => console.log(JSON.stringify(r)))";
  const child = await promisify(execFile)(process.execPath, ["-e", script, require.resolve("../../src/core/sideChatTransport"), JSON.stringify(request)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true,
  });
  assert.deepEqual(JSON.parse(child.stdout), { ok: true, id: 1 });
  assert.deepEqual(calls, [0, 1, 1, 1, 1, 1]);
  for (const window of windows) window.dispose();
  assert.equal((await dispatchToSideChatWindow(request)).ok, false);
});

// 模拟端口可连接但扩展宿主卡死，验证有效租约内拒绝歧义、过期后恢复。
test("an unrelated hook cannot block the caller and a stalled window lease expires", async (t) => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ipc-lease-"));
  const oldHook = process.env.VSCODE_IPC_HOOK_CLI;
  process.env.VSCODE_IPC_HOOK_CLI = "current";
  let calls = 0;
  const current = registerSideChatWindow({
    // 模拟一个具有项目且已获得焦点的窗口。
    baseHome, getProjects: () => [baseHome], isFocused: () => true,
    // 对分派次数计数并返回成功。
    onDispatch: () => ({ ok: true, calls: ++calls }),
  });
  const stalled = http.createServer(() => {});
  t.after(() => {
    current.dispose();
    stalled.closeAllConnections();
    stalled.close();
    if (oldHook === undefined) delete process.env.VSCODE_IPC_HOOK_CLI;
    else process.env.VSCODE_IPC_HOOK_CLI = oldHook;
    fs.rmSync(baseHome, { recursive: true, force: true });
  });
  await current.ready;
  await new Promise((resolve) => { stalled.listen(0, "127.0.0.1", resolve); });
  const record = { port: stalled.address().port, key: "aa".repeat(32), hook: "other", pid: process.pid };
  const file = path.join(baseHome, ".multi-harness-hub", "side-chat-windows", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json");
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  const request = { baseHome, projectPath: baseHome, prompt: "hello" };
  assert.equal((await dispatchToSideChatWindow(request)).calls, 1);
  process.env.VSCODE_IPC_HOOK_CLI = "external";
  assert.equal((await dispatchToSideChatWindow(request)).ok, false);
  assert.equal(calls, 1);
  const expired = new Date(Date.now() - 60_000);
  fs.utimesSync(file, expired, expired);
  assert.equal((await dispatchToSideChatWindow(request)).calls, 2);
});

test("communication files pin the opened revision, retain exact file IDs and leave sharing errors intact", t => {
  const { readCommunicationFile } = require("../../src/core/communicationFiles");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-room-file-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const file = path.join(root, "active room.json");
  fs.writeFileSync(file, "message", {mode:0o600});
  const read = () => readCommunicationFile(root, file, {maxBytes:7, privateMode:true});
  assert.equal(read().text, "message");
  assert.throws(() => readCommunicationFile(root,file,{maxBytes:3}), /transfer limit/);
  assert.throws(() => readCommunicationFile(root,path.join(root,"..","other"),{maxBytes:7}), /outside/);

  // 部分 NTFS 标识超过 JS Number 的精度，两个相邻的 64 位值也必须区分。
  const fstat = fs.fstatSync, lstat = fs.lstatSync;
  const first = 2n ** 54n;
  const a = t.mock.method(fs, "fstatSync", function(...args) {
    const st = fstat.apply(this,args); st.ino = first; return st;
  });
  const b = t.mock.method(fs, "lstatSync", function(...args) {
    const st = lstat.apply(this,args); st.ino = first + 1n; return st;
  });
  assert.throws(read,/identity changed/);
  a.mock.restore(); b.mock.restore();

  const open = fs.openSync;
  const c = t.mock.method(fs, "openSync", function(target, ...args) {
    if (target === file) throw Object.assign(Error("file in use"), {code:"EBUSY"});
    return open.call(this,target,...args);
  });
  assert.throws(read,{code:"EBUSY"});
  c.mock.restore();
  const d = t.mock.method(fs.realpathSync, "native", () => { throw Object.assign(Error("unavailable"),{code:"ENOSYS"}); });
  assert.equal(read().text,"message");
  d.mock.restore();
});

test("a heartbeat during registration reads cannot redirect Side Chat to a background window", async t => {
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ipc-renew-"));
  const dir = path.join(baseHome, ".multi-harness-hub", "side-chat-windows");
  const windows = [], calls = [];
  t.after(() => {
    for (const window of windows) window.dispose();
    fs.rmSync(baseHome, { recursive: true, force: true });
  });
  for (const focused of [true, false]) {
    const window = registerSideChatWindow({
      baseHome, getProjects: () => [baseHome], isFocused: () => focused,
      onDispatch: () => { calls.push(focused); return { ok: true, focused }; },
    });
    windows.push(window);
    await window.ready;
  }
  const { port } = await windows[0].ready;
  const file = fs.readdirSync(dir).map(name => path.join(dir, name))
    .find(candidate => JSON.parse(fs.readFileSync(candidate, "utf8")).port === port);
  const identity = fs.statSync(file, { bigint: true });
  const read = fs.readSync;
  let remaining = 1, renewals = 0;
  // 恰好在读取和复查之间模拟另一个扩展宿主续租，不依赖计时器调度。
  t.mock.method(fs, "readSync", function(fd, ...args) {
    const count = read.call(this, fd, ...args);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (remaining && stat.dev === identity.dev && stat.ino === identity.ino) {
      remaining--;
      const now = new Date(Date.now() + ++renewals * 1000);
      fs.utimesSync(file, now, now);
    }
    return count;
  });
  const request = { baseHome, projectPath: baseHome, prompt: "fixture" };
  assert.deepEqual(await dispatchToSideChatWindow(request), { ok: true, focused: true });
  assert.equal(renewals, 1);
  remaining = 2;
  const result = await dispatchToSideChatWindow(request);
  assert.equal(renewals, 3);
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.deepEqual(calls, [true]);
});
