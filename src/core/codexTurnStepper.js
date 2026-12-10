/**
 * Codex Side Chat 原地轮次步进引擎（跨平台驱动 Codex 内置 `⌥↑` / `⌥↓` 轮次跳转监听器）：
 * - 根因背景：Codex 桌面端与 VS Code 插件共用同一套前端包，但 OpenAI 规定聊天区两侧留白 `< 48px`（总宽 `< 864px`）时自动卸载自带横线导航轨，且未开放跨插件滚屏命令；
 * - 不过 Codex 会话 Webview 始终挂载了不受宽度与 4 轮门槛限制的 `Alt+ArrowUp` / `Alt+ArrowDown` 原生逐轮滚屏监听器；
 * - 本模块精确推演 Codex 内部 `rn(e)` 视口状态机生成最短按键序列，并在确认宿主 IDE 处于前台焦点时安全投递组合键（支持随时中断与 macOS 辅助功能权限自检引导）。
 */
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const { findBinary } = require("./process");

const CODEX_CURSOR_TTL_MS = 20000;
const CODEX_MAX_STEPS = 32;
const CODEX_STEP_DELAY_MS = 260;

let _cachedHostIdePid = 0;

// 按 Codex 前端 `rn(e)` 的真实滚屏判定规则，规划跳到目标轮次所需的最短 `up` / `down` 按键序列
function planCodexTurnKeySteps({
  turnIndex = 0,
  totalTurns = 1,
  prevCursor = null,
  freshlyOpened = false,
  nowMs = Date.now(),
  cursorTtlMs = CODEX_CURSOR_TTL_MS,
  maxSteps = CODEX_MAX_STEPS,
} = {}) {
  const safeTotal = Math.max(1, Number(totalTurns) || 1);
  const safeIdx = Math.max(0, Math.min(safeTotal - 1, Number(turnIndex) || 0));
  const stepsFromLatest = Math.max(0, safeTotal - 1 - safeIdx);
  const cap = Math.max(4, Number(maxSteps) || CODEX_MAX_STEPS);

  // 只有 1 轮对话时，按一次 `up` 即可从长回复底部回到首轮提问标题（若已在顶部则原生无操作）
  if (safeTotal === 1) {
    return { steps: ["up"], reachedIdx: 0, complete: true };
  }

  const hasFreshCursor = Boolean(
    !freshlyOpened &&
      prevCursor &&
      prevCursor.totalTurns === safeTotal &&
      Number.isInteger(prevCursor.idx) &&
      prevCursor.idx >= 0 &&
      prevCursor.idx < safeTotal &&
      nowMs - Number(prevCursor.at || 0) <= cursorTtlMs
  );

  // 20 秒内有同会话精确游标时，直接按差值增量步进；重复点击同一节点则用双向锚定吸回该轮提问顶部
  if (hasFreshCursor) {
    const delta = safeIdx - prevCursor.idx;
    if (delta < 0) {
      const actualBack = Math.min(-delta, cap);
      const reachedIdx = Math.max(0, prevCursor.idx - actualBack);
      return {
        steps: new Array(actualBack).fill("up"),
        reachedIdx,
        complete: reachedIdx === safeIdx,
      };
    }
    if (delta > 0) {
      const actualFwd = Math.min(delta, cap);
      const reachedIdx = Math.min(safeTotal - 1, prevCursor.idx + actualFwd);
      return {
        steps: new Array(actualFwd).fill("down"),
        reachedIdx,
        complete: reachedIdx === safeIdx,
      };
    }
    return {
      steps: safeIdx < safeTotal - 1 ? ["down", "up"] : ["up", "down"],
      reachedIdx: safeIdx,
      complete: true,
    };
  }

  // 刚从会话列表/左栏新打开该会话时，Codex 默认停在末轮：只需 `up + down` 即可消除长短回复差异并精确锁死末轮顶部
  if (freshlyOpened) {
    const fromBottomSteps = 2 + stepsFromLatest;
    const fromTopSteps = safeTotal + safeIdx;
    if (fromBottomSteps <= fromTopSteps && fromBottomSteps <= cap) {
      return {
        steps: ["up", "down", ...new Array(stepsFromLatest).fill("up")],
        reachedIdx: safeIdx,
        complete: true,
      };
    }
  }

  // 无游标且会话原本已打开时，自动对比「归顶正向推进」与「归底反向回退」两条路径，取步数更短的一侧
  const topTotalCost = safeTotal + safeIdx;
  const bottomTotalCost = safeTotal - 1 + 2 + stepsFromLatest;

  if (topTotalCost <= bottomTotalCost && safeTotal <= cap) {
    const actualFwd = Math.min(safeIdx, Math.max(0, cap - safeTotal));
    const complete = actualFwd === safeIdx;
    return {
      steps: [...new Array(safeTotal).fill("up"), ...new Array(actualFwd).fill("down")],
      reachedIdx: complete ? actualFwd : null,
      cursorEstablished: complete,
      complete,
    };
  }

  const actualBack = Math.min(stepsFromLatest, Math.max(0, cap - 3));
  const sweepDown = Math.min(safeTotal - 1, Math.max(1, cap - 2 - actualBack));
  const reachedIdx = Math.max(0, safeTotal - 1 - actualBack);
  const anchorEstablished = sweepDown >= safeTotal - 1;
  const complete = reachedIdx === safeIdx && anchorEstablished;
  return {
    steps: [
      ...new Array(sweepDown).fill("down"),
      "up",
      "down",
      ...new Array(actualBack).fill("up"),
    ],
    reachedIdx: anchorEstablished ? reachedIdx : null,
    cursorEstablished: anchorEstablished,
    complete,
  };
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
        "powershell.exe",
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
function buildDarwinJxaStepScript(steps, hostPid, stepDelayMs) {
  const codes = steps.map((dir) => (dir === "up" ? 126 : 125));
  const delaySec = Math.max(0.05, (Number(stepDelayMs) || CODEX_STEP_DELAY_MS) / 1000);
  const safePid = Math.max(0, Number(hostPid) || 0);
  return [
    'ObjC.import("ApplicationServices");',
    'ObjC.import("AppKit");',
    "function run() {",
    "  if (!$.AXIsProcessTrusted()) {",
    '    try { $.AXIsProcessTrustedWithOptions($({ "AXTrustedCheckOptionPrompt": true })); } catch (e) {}',
    '    return "ERR_AX_PERMISSION";',
    "  }",
    `  var targetPid = ${safePid};`,
    `  var codes = [${codes.join(",")}];`,
    "  var optFlag = 0x00080000;",
    "  var arrowFlags = 0x00080000 | 0x00200000 | 0x00800000;",
    "  for (var i = 0; i < codes.length; i++) {",
    "    var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
    "    var frontPid = front ? Number(front.processIdentifier) : 0;",
    "    if (targetPid > 1 && frontPid !== targetPid) {",
    '      return "ERR_NOT_FRONTMOST:" + i;',
    "    }",
    "    if (i > 0) {",
    `      $.NSThread.sleepForTimeInterval(${delaySec.toFixed(3)});`,
    "      var frontAfter = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
    "      var frontPidAfter = frontAfter ? Number(frontAfter.processIdentifier) : 0;",
    "      if (targetPid > 1 && frontPidAfter !== targetPid) {",
    '        return "ERR_NOT_FRONTMOST:" + i;',
    "      }",
    "    }",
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
  ].join("\n");
}

// 生成 Windows PowerShell 按键投递脚本：校验前台窗口属于当前 IDE 进程树后，调用 Win32 `keybd_event` 投递 `Alt+Up` / `Alt+Down`
function buildWin32PowerShellStepScript(steps, hostPid, stepDelayMs) {
  const vkCodes = steps.map((dir) => (dir === "up" ? "0x26" : "0x28"));
  const delayMs = Math.max(50, Math.round(Number(stepDelayMs) || CODEX_STEP_DELAY_MS));
  const safePid = Math.max(0, Number(hostPid) || 0);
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
    `$targetPid = [uint32]${safePid}`,
    `$codes = @(${vkCodes.join(",")})`,
    "for ($i = 0; $i -lt $codes.Length; $i++) {",
    "  $fgPid = [uint32]0",
    "  [void][HubKeyStepper]::GetWindowThreadProcessId([HubKeyStepper]::GetForegroundWindow(), [ref]$fgPid)",
    '  if ($targetPid -gt 4 -and $fgPid -ne $targetPid) { Write-Output "ERR_NOT_FRONTMOST:$i"; exit 0 }',
    `  if ($i -gt 0) {`,
    `    Start-Sleep -Milliseconds ${delayMs}`,
    "    $fgPidAfter = [uint32]0",
    "    [void][HubKeyStepper]::GetWindowThreadProcessId([HubKeyStepper]::GetForegroundWindow(), [ref]$fgPidAfter)",
    '    if ($targetPid -gt 4 -and $fgPidAfter -ne $targetPid) { Write-Output "ERR_NOT_FRONTMOST:$i"; exit 0 }',
    "  }",
    "  [HubKeyStepper]::StepAltArrow([byte]$codes[$i])",
    "}",
    'Write-Output ("OK:" + $codes.Length)',
  ].join("\n");
}

// 异步执行整串 Codex 轮次步进按键，并支持随时通过 `registerKill` 在用户连点新圆点或切换会话时毫秒级终止
function runCodexTurnStepSequence(
  steps,
  {
    hostPid = 0,
    stepDelayMs = CODEX_STEP_DELAY_MS,
    platform = process.platform,
    registerKill = null,
    spawnImpl = spawn,
  } = {}
) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return Promise.resolve({ ok: true, stepsExecuted: 0 });
  }
  const effectivePid = Number(hostPid) > 1 ? Number(hostPid) : resolveHostIdeAppPid();
  const maxDurationMs = Math.max(3500, steps.length * (stepDelayMs + 90) + 2500);

  let cmd = "";
  let args = [];
  if (platform === "darwin") {
    cmd = "/usr/bin/osascript";
    args = ["-l", "JavaScript", "-e", buildDarwinJxaStepScript(steps, effectivePid, stepDelayMs)];
  } else if (platform === "win32") {
    cmd = "powershell.exe";
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      buildWin32PowerShellStepScript(steps, effectivePid, stepDelayMs),
    ];
  } else if (platform === "linux") {
    const xdotool = findBinary("xdotool", ["/usr/bin/xdotool", "/usr/local/bin/xdotool"]);
    if (!xdotool) {
      return Promise.resolve({ ok: false, reason: "missing_tool" });
    }
    const keySeq = steps.map((d) => (d === "up" ? "Alt+Up" : "Alt+Down"));
    const delaySec = Math.max(0.05, (Number(stepDelayMs) || CODEX_STEP_DELAY_MS) / 1000).toFixed(3);
    const sh = [
      "set -e",
      "i=0",
      `for k in ${keySeq.join(" ")}; do`,
      `  if [ "${effectivePid}" -gt 1 ]; then`,
      `    fg=$(${JSON.stringify(xdotool)} getactivewindow getwindowpid 2>/dev/null || echo 0)`,
      `    if [ "$fg" != "0" ] && [ "$fg" != "${effectivePid}" ]; then echo "ERR_NOT_FRONTMOST:$i"; exit 0; fi`,
      "  fi",
      `  if [ "$i" -gt 0 ]; then`,
      `    sleep ${delaySec}`,
      `    if [ "${effectivePid}" -gt 1 ]; then`,
      `      fgAfter=$(${JSON.stringify(xdotool)} getactivewindow getwindowpid 2>/dev/null || echo 0)`,
      `      if [ "$fgAfter" != "0" ] && [ "$fgAfter" != "${effectivePid}" ]; then echo "ERR_NOT_FRONTMOST:$i"; exit 0; fi`,
      "    fi",
      "  fi",
      `  ${JSON.stringify(xdotool)} key --clearmodifiers "$k"`,
      "  i=$((i + 1))",
      "done",
      `echo "OK:${steps.length}"`,
    ].join("\n");
    cmd = "/bin/sh";
    args = ["-c", sh];
  } else {
    return Promise.resolve({ ok: false, reason: "unsupported_platform" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let outBuf = "";
    let errBuf = "";
    let child = null;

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
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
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
    }

    const timer = setTimeout(() => {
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
    child.on("close", () => {
      const trimmed = outBuf.trim();
      if (trimmed.startsWith("OK:")) {
        const n = Number(trimmed.slice(3)) || steps.length;
        finish({ ok: true, stepsExecuted: n });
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
  CODEX_CURSOR_TTL_MS,
  planCodexTurnKeySteps,
  resolveHostIdeAppPid,
  checkMacAccessibilityTrustedSync,
  buildDarwinJxaStepScript,
  buildWin32PowerShellStepScript,
  runCodexTurnStepSequence,
};
