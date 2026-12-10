/**
 * 跨平台命令行探测、子进程调用与 Stdio JSON-RPC 客户端
 * Cross-platform CLI binary discovery, async child-process runner, and stdio JSON-RPC client.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");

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

// 异步调用外部可执行程序并返回 `{ ok, stdout, stderr }`，立即关闭子进程 stdin 防止 CLI（如 `codex exec`）阻塞等待标准输入
function execFileAsync(bin, args, timeoutMs = 10000, options = {}) {
  return new Promise((resolve) => {
    const execOpts = {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: options.maxBuffer || 8 * 1024 * 1024,
      windowsHide: true,
    };
    if (options.env) execOpts.env = options.env;
    if (options.cwd) execOpts.cwd = options.cwd;
    const child = execFile(bin, args, execOpts, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, stdout: stdout || "", stderr: stderr || err.message });
      } else {
        resolve({ ok: true, stdout: stdout || "", stderr: stderr || "" });
      }
    });
    try {
      if (child && child.stdin) child.stdin.end();
    } catch {}
  });
}

// 单次短生命周期的 Stdio JSON-RPC 调用，结束后立即清理子进程防止残留僵尸进程
// One-shot newline-delimited JSON-RPC call over stdio with deterministic process cleanup
function callStdioJsonRpc({ bin, args, clientInfo, method, params, timeoutMs = 8000 }) {
  if (!bin) {
    return Promise.resolve({ ok: false, error: "Local vendor CLI binary not found" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    let stderrBuf = "";
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    // 单次收口结束子进程调用，清理超时定时器并返回标准输出与退出码
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill("SIGTERM");
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `RPC request ${method} timed out (${timeoutMs}ms)` });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({ ok: false, error: err && err.message ? err.message : String(err) });
    });

    if (child.stderr && typeof child.stderr.setEncoding === "function") {
      child.stderr.setEncoding("utf8");
    }
    if (child.stdout && typeof child.stdout.setEncoding === "function") {
      child.stdout.setEncoding("utf8");
    }

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 600) stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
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

        if (msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error) });
            return;
          }
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n");
          } catch (e) {
            finish({ ok: false, error: String(e) });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ ok: false, error: msg.error.message || JSON.stringify(msg.error) });
          } else {
            finish({ ok: true, data: msg.result || {} });
          }
          return;
        }
      }
    });

    child.on("exit", (code) => {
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
  if (process.platform === "win32") {
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

module.exports = {
  isPidAlive,
  findBinary,
  execFileAsync,
  callStdioJsonRpc,
  shellQuote,
};
