/**
 * 跨平台命令行探测、子进程调用与 Stdio JSON-RPC 客户端
 * Cross-platform CLI binary discovery, async child-process runner, and stdio JSON-RPC client.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { resolveWindowsCli } = require("./windowsCliLaunch");

// 判断给定操作系统 PID 是否仍在运行（使用信号 0 零副作用探测）
// Zero-side-effect OS process liveness probe via signal 0
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// 检查给定路径是否为本机存在且具备可执行权限的普通文件
function isExecutableFile(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 收集第三方开发者常用的全局 CLI 目录（解决从桌面图标启动 VS Code 时 PATH 不全导致找不到 agy / codex / claude 的痛点）
// Collect common user-level CLI directories so GUI-launched VS Code finds npm/pnpm/bun/volta/nvm/local binaries
function _commonUserCliDirs() {
  const home = os.homedir();
  if (process.platform === "win32") {
    return [
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "pnpm") : "",
      path.join(home, ".local", "bin"),
      path.join(home, ".gemini", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".bun", "bin"),
    ].filter(Boolean);
  }

  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, "Library", "pnpm"),
    path.join(home, ".local", "share", "pnpm"),
    path.join(home, ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];

  // 兼容 nvm 安装的全局 npm CLI（按版本号数值排序取最高版本目录，确保 v22 排在 v9 前面）
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  if (fs.existsSync(nvmDir)) {
    try {
      const vers = fs
        .readdirSync(nvmDir)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
      if (vers.length > 0) dirs.unshift(path.join(nvmDir, vers[vers.length - 1], "bin"));
    } catch {}
  }
  return dirs;
}

// 按显式路径 -> 系统 PATH -> 常见用户级 CLI 目录依次查找可执行文件
// Locate a CLI binary across explicit candidates, system PATH, and common user package-manager dirs
function findBinary(name, extraCandidates = []) {
  for (const candidate of extraCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const pathEnv = process.env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  const dirs = pathEnv.split(sep).filter(Boolean);
  for (const d of _commonUserCliDirs()) {
    if (!dirs.includes(d)) dirs.push(d);
  }

  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(full)) return full;
    }
  }
  return "";
}

// 仅终止调用方持有的子进程。忽略 TERM 的 CLI 在宽限期后强制退出，close 时回收定时器。
const terminatingChildren = new WeakSet();
function terminateOwnedChild(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null || terminatingChildren.has(child)) return;
  terminatingChildren.add(child);
  const timer = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  }, 1200);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
  child.kill("SIGTERM");
}

// 终端和后台 RPC 共享 Windows 包装器解析。已有调用者的 cwd、管道和隔离环境原样传递。
function cliProcessArgs(file, args, options) {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(file)) return [file, args, options];
  const harness = path.basename(file, path.extname(file)).toLowerCase();
  const launch = resolveWindowsCli(file, args, harness, findBinary);
  return [launch.file, launch.args, {
    ...options,
    env: { ...(options.env || process.env), ...launch.env },
    windowsVerbatimArguments: Boolean(launch.verbatim),
  }];
}

// 用可持续读写的管道启动真实 CLI 进程。
function spawnCliProcess(file, args, options) {
  return spawn(...cliProcessArgs(file, args, options));
}

// 异步调用外部可执行程序并返回 `{ ok, stdout, stderr }`，立即关闭子进程 stdin 防止 CLI（如 `codex exec`）阻塞等待标准输入
function execFileAsync(bin, args, timeoutMs = 10000, options = {}) {
  return new Promise((resolve) => {
    const execOpts = {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: options.maxBuffer || 8 * 1024 * 1024,
      windowsHide: true,
    };
    if (options.env) execOpts.env = options.env;
    if (options.signal?.aborted) return resolve({ok:false,killed:true});
    if (options.cwd) execOpts.cwd = options.cwd;
    const child = execFile(...cliProcessArgs(bin, args, execOpts), (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, stdout: stdout || "", stderr: stderr || "", code: err.code, killed: err.killed, signal: err.signal });
      } else {
        resolve({ ok: true, stdout: stdout || "", stderr: stderr || "" });
      }
    });
    if (options.signal) {
      const abort = () => terminateOwnedChild(child);
      options.signal.addEventListener("abort", abort, {once:true});
      child.once("close", () => options.signal.removeEventListener("abort", abort));
    }
    if (options.children) {
      options.children.add(child);
      child.once("close", () => options.children.delete(child));
    }
    try {
      if (child?.stdin) {
        child.stdin.on("error", () => {}); // 子程序提前退出时由 execFile 的回调统一报告。
        child.stdin.end(options.input);
      }
    } catch {}
  });
}

// 旁路评审错误只暴露可操作的状态。子程序诊断、命令行和用户提示均可能包含项目私有内容。
function peerReviewFailure(label, result, timeoutSeconds) {
  if (/not logged in|authentication failed|please run \/login/i.test(
    String(result.stderr || "").slice(0, 2048) + "\n" + String(result.stdout || "").slice(0, 2048))) {
    return { ok: false, error: label + " CLI: Not logged in. Sign in to run a review." };
  }
  if (result.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { ok: false, error: label + " review exceeded its output limit." };
  if (result.killed) return { ok: false, error: label + " review stopped before completion (" + timeoutSeconds + "s deadline)." };
  if (result.code === "ENOENT" || result.code === "EACCES") return { ok: false, error: label + " review CLI could not start." };
  const status = Number.isInteger(result.code) ? " (exit " + result.code + ")" : "";
  return { ok: false, error: label + " review produced no final answer" + status + "." };
}

// 单次短生命周期的 Stdio JSON-RPC 调用，结束后立即清理子进程防止残留僵尸进程
// One-shot newline-delimited JSON-RPC call over stdio with deterministic process cleanup
function callStdioJsonRpc({ bin, args, clientInfo, method, params, timeoutMs = 8000, children }) {
  if (!bin) {
    return Promise.resolve({ ok: false, error: "Local vendor CLI binary not found" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let expectedId = 1;
    let buf = "";
    let stderrBuf = "";
    const child = spawnCliProcess(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    if (children) {
      children.add(child);
      child.once("close", () => children.delete(child));
    }

    // 单次收口结束子进程调用，清理超时定时器并返回标准输出与退出码
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      terminateOwnedChild(child);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `RPC request ${method} timed out (${timeoutMs}ms)` });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({ ok: false, error: err && err.message ? err.message : String(err) });
    });

    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 600) stderrBuf += chunk.slice(0, 600 - stderrBuf.length);
    });

    child.stdout.on("data", (chunk) => {
      if (settled) return;
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;

        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }

        // 双向请求可以使用相同编号。只接收当前步骤的应答，重复握手不能重发重命名等操作。
        if (msg?.id !== expectedId || msg.method !== undefined) continue;
        if (msg.error) return finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error) });
        if (!Object.hasOwn(msg, "result")) continue;
        if (expectedId === 2) return finish({ ok: true, data: msg.result || {} });
        expectedId = 2;
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n");
        } catch (e) {
          return finish({ ok: false, error: String(e) });
        }
      }
    });

    child.stdin.on("error", error => finish({ ok: false, error: error.message }));
    child.on("close", (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: stderrBuf.trim() || `Subprocess exited unexpectedly (code=${code})`,
        });
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo,
            capabilities: { experimentalApi: true },
          },
        }) + "\n"
      );
    } catch (e) {
      finish({ ok: false, error: String(e) });
    }
  });
}

// 安全转义 shell 参数（用于集成终端启动 CLI）
// Escape a single POSIX shell argument for integrated terminal launch commands
function shellQuote(arg) {
  const s = String(arg || "");
  return `'${s.replace(/'/g, "'\\''")}'`;
}

module.exports = {
  isPidAlive,
  terminateOwnedChild,
  spawnCliProcess,
  peerReviewFailure,
  findBinary,
  execFileAsync,
  callStdioJsonRpc,
  shellQuote,
};
