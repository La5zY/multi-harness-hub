/**
 * Codex Side Chat 原地轮次步进引擎（跨平台驱动 Codex 内置 `⌥↑` / `⌥↓` 轮次跳转监听器）：
 * - 根因背景：Codex 桌面端与 VS Code 插件共用同一套前端包，但 OpenAI 规定聊天区两侧留白 `< 48px`（总宽 `< 864px`）时自动卸载自带横线导航轨，且未开放跨插件滚屏命令；
 * - 不过 Codex 会话 Webview 始终挂载了不受宽度与 4 轮门槛限制的 `Alt+ArrowUp` / `Alt+ArrowDown` 原生逐轮滚屏监听器；
 * - 本模块精确推演 Codex 内部 `rn(e)` 视口状态机生成最短按键序列，并在确认宿主 IDE 处于前台焦点时安全投递组合键（支持随时中断与 macOS 辅助功能权限自检引导）。
 */
"use strict";

const { spawn, execFile, execFileSync } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const executeFile = promisify(execFile);
const { findBinary } = require("./cliProcesses");
const { macAccessibility } = require("./codexAccessibilityNavigation.jxa");

// Codex rechecks smooth-scroll alignment 350 ms after dispatch.
const CODEX_STEP_DELAY_MS = 500;
const WINDOWS_POWERSHELL = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

let _cachedHostIdePid = 0;

// 按 Codex 前端 `rn(e)` 的真实滚屏判定规则，规划跳到目标轮次所需的最短 `up` / `down` 按键序列
function planCodexTurnKeySteps({ turnIndex = 0, totalTurns = 1, maxSteps = Infinity } = {}) {
  const total = Math.max(1, Math.trunc(Number(totalTurns)) || 1);
  if (!Number.isSafeInteger(total)) return { steps: [], reachedIdx: null, complete: false };
  const index = Math.max(0, Math.min(total - 1, Math.trunc(Number(turnIndex)) || 0));
  // A reopened webview can restore its scroll position, and a user can scroll after any click.
  // Neither VS Code nor Codex exposes a viewport cursor to another extension.
  const fromTop = total + index;
  const behindLast = total - 1 - index;
  const fromBottom = total - 1 + 2 + behindLast;
  if (Math.min(fromTop, fromBottom) > maxSteps) {
    return { steps: [], reachedIdx: null, complete: false };
  }
  const steps = fromTop <= fromBottom
    ? [...Array(total).fill("up"), ...Array(index).fill("down")]
    : [...Array(total - 1).fill("down"), "up", "down", ...Array(behindLast).fill("up")];
  return { steps, reachedIdx: index, complete: true };
}

// 从当前 Extension Host 子进程向上回溯定位宿主 IDE 主程序 PID（兼容 VS Code / Insiders / Cursor / VSCodium）
function resolveHostIdeAppPid(startPid = process.pid) {
  if (startPid === process.pid && _cachedHostIdePid > 1) {
    return _cachedHostIdePid;
  }
  let cur = Number(startPid) || process.pid;
  let best = process.ppid > 1 ? process.ppid : cur;

  if (process.platform === "darwin" || process.platform === "linux") {
    for (let hop = 0; hop < 8 && cur > 1; hop++) {
      try {
        const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(cur)], {
          encoding: "utf8",
          timeout: 1200,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!out) break;
        const m = out.match(/^(\d+)\s+([\s\S]+)$/);
        if (!m) break;
        const ppid = Number(m[1]) || 0;
        const comm = m[2].trim();
        if (
          process.platform === "darwin" &&
          comm.includes(".app/Contents/MacOS/") &&
          !comm.includes("Helper")
        ) {
          best = cur;
          break;
        }
        if (process.platform === "linux" && /(?:^|\/)(?:code|code-insiders|cursor|codium|electron)$/i.test(comm)) {
          best = cur;
        }
        if (ppid <= 1) break;
        cur = ppid;
      } catch {
        break;
      }
    }
  } else if (process.platform === "win32") {
    try {
      const psScript = [
        `$cur = ${cur}; $best = ${best};`,
        "for ($i = 0; $i -lt 8 -and $cur -gt 4; $i++) {",
        "  $p = Get-CimInstance Win32_Process -Filter \"ProcessId = $cur\" -ErrorAction SilentlyContinue;",
        "  if (-not $p) { break }",
        "  if ($p.Name -match '^(Code|Code - Insiders|Cursor|VSCodium)\\.exe$') { $best = [int]$p.ProcessId }",
        "  $cur = [int]$p.ParentProcessId",
        "}",
        "Write-Output $best",
      ].join(" ");
      const out = execFileSync(
        WINDOWS_POWERSHELL,
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { encoding: "utf8", timeout: 2000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      const parsed = Number(out);
      if (Number.isInteger(parsed) && parsed > 4) best = parsed;
    } catch {}
  }

  if (startPid === process.pid && best > 1) {
    _cachedHostIdePid = best;
  }
  return best;
}

// 同步检测 macOS 辅助功能（Accessibility）授权状态，供一键部署脚本 `--doctor` 预检展示；非 macOS 恒为已就绪
function checkMacAccessibilityTrustedSync() {
  if (process.platform !== "darwin") {
    return { applicable: false, trusted: true };
  }
  try {
    const out = execFileSync(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("ApplicationServices"); Boolean($.AXIsProcessTrusted())',
      ],
      { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    return { applicable: true, trusted: out === "true" };
  } catch {
    return { applicable: true, trusted: false };
  }
}

// 生成 macOS JXA 按键投递脚本：先校验辅助功能权限与前台宿主进程 PID，再逐拍发送干净的 `⌥↑` / `⌥↓` 硬件级事件并立即释放修饰键
function buildDarwinJxaStepScript() {
  return [
    'ObjC.import("ApplicationServices");',
    'ObjC.import("AppKit");',
    macAccessibility.toString(),
    "function step(request) {",
    "  if (!$.AXIsProcessTrusted()) {",
    '    try { $.AXIsProcessTrustedWithOptions($({ "AXTrustedCheckOptionPrompt": true })); } catch (e) {}',
    '    return "ERR_AX_PERMISSION";',
    "  }",
    "  var targetPid = request.editorPid;",
    "  var ax = macAccessibility();",
    "  var area = ax.focusedArea(request);",
    '  if (!area) return "ERR_NOT_FRONTMOST:0";',
    "  var codes = request.steps.map(function(direction) { return direction === 'up' ? 126 : 125; });",
    "  var optFlag = 0x00080000;",
    "  var arrowFlags = 0x00080000 | 0x00200000 | 0x00800000;",
    "  for (var i = 0; i < codes.length; i++) {",
    "    var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
    "    var frontPid = front ? Number(front.processIdentifier) : 0;",
    "    if (targetPid > 1 && frontPid !== targetPid) {",
    '      return "ERR_NOT_FRONTMOST:" + i;',
    "    }",
    "    if (i > 0) {",
    "      $.NSThread.sleepForTimeInterval(request.delayMs / 1000);",
    "      var frontAfter = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
    "      var frontPidAfter = frontAfter ? Number(frontAfter.processIdentifier) : 0;",
    "      if (targetPid > 1 && frontPidAfter !== targetPid) {",
    '        return "ERR_NOT_FRONTMOST:" + i;',
    "      }",
    "    }",
    '    if (!ax.same(area, ax.focusedArea(request))) return "ERR_NOT_FRONTMOST:" + i;',
    "    var code = codes[i];",
    "    var optDown = $.CGEventCreateKeyboardEvent($(), 58, true);",
    "    $.CGEventSetFlags(optDown, optFlag);",
    "    var kd = $.CGEventCreateKeyboardEvent($(), code, true);",
    "    $.CGEventSetFlags(kd, arrowFlags);",
    "    var ku = $.CGEventCreateKeyboardEvent($(), code, false);",
    "    $.CGEventSetFlags(ku, arrowFlags);",
    "    var optUp = $.CGEventCreateKeyboardEvent($(), 58, false);",
    "    $.CGEventSetFlags(optUp, 0);",
    "    $.CGEventPost(0, optDown);",
    "    $.CGEventPost(0, kd);",
    "    $.CGEventPost(0, ku);",
    "    $.CGEventPost(0, optUp);",
    "  }",
    '  return "OK:" + codes.length;',
    "}",
    "function run() {",
    '  ObjC.import("Foundation");',
    "  var bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;",
    "  return step(JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding))));",
    "}",
  ].join("\n");
}

// 生成 Windows PowerShell 按键投递脚本：校验前台窗口属于当前 IDE 进程树后，调用 Win32 `keybd_event` 投递 `Alt+Up` / `Alt+Down`
function buildWin32PowerShellStepScript() {
  return [
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class HubKeyStepper {",
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);',
    "  public static void StepAltArrow(byte vk) {",
    "    keybd_event(0x12, 0, 0, UIntPtr.Zero);",
    "    keybd_event(vk, 0, 0x0001, UIntPtr.Zero);",
    "    keybd_event(vk, 0, 0x0001 | 0x0002, UIntPtr.Zero);",
    "    keybd_event(0x12, 0, 0x0002, UIntPtr.Zero);",
    "  }",
    "}",
    "'@",
    "$request = [Console]::In.ReadToEnd() | ConvertFrom-Json",
    "$targetPid = [uint32]$request.editorPid",
    "$codes = @($request.steps | ForEach-Object { if ($_ -eq 'up') { 0x26 } else { 0x28 } })",
    "for ($i = 0; $i -lt $codes.Length; $i++) {",
    "  $fgPid = [uint32]0",
    "  [void][HubKeyStepper]::GetWindowThreadProcessId([HubKeyStepper]::GetForegroundWindow(), [ref]$fgPid)",
    '  if ($targetPid -gt 4 -and $fgPid -ne $targetPid) { Write-Output "ERR_NOT_FRONTMOST:$i"; exit 0 }',
    `  if ($i -gt 0) {`,
    "    Start-Sleep -Milliseconds $request.delayMs",
    "    $fgPidAfter = [uint32]0",
    "    [void][HubKeyStepper]::GetWindowThreadProcessId([HubKeyStepper]::GetForegroundWindow(), [ref]$fgPidAfter)",
    '    if ($targetPid -gt 4 -and $fgPidAfter -ne $targetPid) { Write-Output "ERR_NOT_FRONTMOST:$i"; exit 0 }',
    "  }",
    "  [HubKeyStepper]::StepAltArrow([byte]$codes[$i])",
    "}",
    'Write-Output ("OK:" + $codes.Length)',
  ].join("\n");
}

// Linux 直接以 argv 调用现有 xdotool，节拍在 Node 进程内处理。取消同时终止等待与当前子进程。
async function runLinuxTurnSteps(tool, steps, hostPid, interval, timeout, registerKill) {
  if (!Number.isSafeInteger(hostPid) || hostPid <= 1) return { ok: false, reason: "not_frontmost" };
  const controller = new AbortController();
  let reason = "cancelled";
  const timer = setTimeout(() => { reason = "timeout"; controller.abort(); }, timeout);
  const opts = { encoding: "utf8", signal: controller.signal, maxBuffer: 4096 };
  try {
    registerKill?.(() => controller.abort());
    for (let i = 0; i < steps.length; i++) {
      if (i) await delay(interval, undefined, { signal: controller.signal });
      const { stdout } = await executeFile(tool, ["getactivewindow", "getwindowpid"], opts);
      if (stdout.trim() !== String(hostPid)) return { ok: false, reason: "not_frontmost" };
      await executeFile(tool, ["key", "--clearmodifiers", steps[i] === "up" ? "Alt+Up" : "Alt+Down"], opts);
    }
    return { ok: true, stepsExecuted: steps.length };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? reason : "exec_failed" };
  } finally {
    clearTimeout(timer);
    registerKill?.(null);
  }
}

// 异步执行整串 Codex 轮次步进按键，并支持随时通过 `registerKill` 在用户连点新圆点或切换会话时毫秒级终止
function runCodexTurnStepSequence(
  steps,
  {
    hostPid = 0,
    sessionId = "",
    stepDelayMs = CODEX_STEP_DELAY_MS,
    platform = process.platform,
    registerKill = null,
    spawnImpl = spawn,
  } = {}
) {
  if (!Array.isArray(steps) || steps.some(step => step !== "up" && step !== "down")) {
    return Promise.resolve({ ok: false, reason: "invalid_steps" });
  }
  if (steps.length === 0) {
    return Promise.resolve({ ok: true, stepsExecuted: 0 });
  }
  const effectivePid = Number(hostPid) > 1 ? Number(hostPid) : resolveHostIdeAppPid();
  if (!Number.isSafeInteger(effectivePid) || effectivePid <= (platform === "win32" ? 4 : 1)) {
    return Promise.resolve({ ok: false, reason: "not_frontmost" });
  }
  const delayMs = Number.isFinite(stepDelayMs) ? Math.max(50, Math.round(stepDelayMs)) : CODEX_STEP_DELAY_MS;
  const maxDurationMs = Math.max(3500, steps.length * (delayMs + 90) + 2500);

  let cmd = "";
  let args = [];
  if (platform === "darwin") {
    cmd = "/usr/bin/osascript";
    args = ["-l", "JavaScript", "-e", buildDarwinJxaStepScript()];
  } else if (platform === "win32") {
    cmd = WINDOWS_POWERSHELL;
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      buildWin32PowerShellStepScript(),
    ];
  } else if (platform === "linux") {
    const xdotool = findBinary("xdotool", ["/usr/bin/xdotool", "/usr/local/bin/xdotool"]);
    if (!xdotool || !path.isAbsolute(xdotool)) {
      return Promise.resolve({ ok: false, reason: "missing_tool" });
    }
    return runLinuxTurnSteps(xdotool, steps, effectivePid, delayMs, maxDurationMs, registerKill);
  } else {
    return Promise.resolve({ ok: false, reason: "unsupported_platform" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let outBuf = "";
    let errBuf = "";
    let child = null;
    let timer;

    // 单次收口清理超时计时器并返回按键步进子进程的执行结果
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof registerKill === "function") {
        registerKill(null);
      }
      resolve(res);
    };

    try {
      child = spawnImpl(cmd, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({ editorPid: effectivePid, sessionId, steps, delayMs }));
    } catch (e) {
      finish({ ok: false, reason: "spawn_error", error: String(e?.message || e) });
      return;
    }

    // 在用户连点新节点或切换会话时立即终止当前正在执行的按键步进子进程
    const killNow = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
      finish({ ok: false, reason: "cancelled" });
    };

    if (typeof registerKill === "function") {
      registerKill(killNow);
      if (settled) return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      finish({ ok: false, reason: "timeout" });
    }, maxDurationMs);

    child.stdout?.on("data", (chunk) => {
      if (outBuf.length < 1024) outBuf += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (errBuf.length < 1024) errBuf += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ ok: false, reason: "spawn_error", error: String(err?.message || err) });
    });
    child.on("close", (exitCode) => {
      const trimmed = outBuf.trim();
      if (exitCode === 0 && trimmed === "OK:" + steps.length) {
        finish({ ok: true, stepsExecuted: steps.length });
      } else if (trimmed.includes("ERR_AX_PERMISSION")) {
        finish({ ok: false, reason: "accessibility_permission" });
      } else if (trimmed.includes("ERR_NOT_FRONTMOST")) {
        finish({ ok: false, reason: "not_frontmost" });
      } else {
        finish({
          ok: false,
          reason: "exec_failed",
          error: (trimmed || errBuf.trim()).slice(0, 240),
        });
      }
    });
  });
}

module.exports = {
  CODEX_STEP_DELAY_MS,
  planCodexTurnKeySteps,
  resolveHostIdeAppPid,
  checkMacAccessibilityTrustedSync,
  buildDarwinJxaStepScript,
  buildWin32PowerShellStepScript,
  runLinuxTurnSteps,
  runCodexTurnStepSequence,
};
