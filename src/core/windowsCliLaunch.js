// 在 Windows 上解析命令行入口并保留参数边界
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 按 Windows 原生程序的 argv 解析规则编码空格、引号与结尾反斜线。
function quoteNativeArg(value) {
  const text = String(value);
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

// 自定义批处理使用固定命令模板；文件名与参数分别放在环境变量中，禁用延迟展开。
function windowsBatchLaunch(file, args) {
  const values = [file, ...args].map(String);
  if (values.some(value => /["\r\n\0]/.test(value))) {
    throw new Error("This Windows batch launcher cannot carry a literal quote or newline. Use the vendor's native CLI executable.");
  }
  const env = Object.fromEntries(values.map((value, i) => ["MHH_BATCH_" + i, value]));
  const refs = values.map((_, i) => '"%MHH_BATCH_' + i + '%"');
  return {
    file: path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", '"' + refs.join(" ") + '"'],
    verbatim: true,
    env,
  };
}

// 优先解析官方 npm CLI 的原生/Node 入口，保留自定义批处理的普通参数调用。
function resolveWindowsCli(file, args, harnessId, findBinary) {
  let launch = { file, args, env: {} };
  if (/\.(?:bat|cmd)$/i.test(file)) {
    const pkg = { codex: "@openai/codex", claude: "@anthropic-ai/claude-code" }[harnessId];
    const dir = path.dirname(file);
    const root = pkg && path.join(dir, "node_modules", pkg);
    let target;
    if (root) {
      try {
        const { bin } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
        const entry = typeof bin === "string" ? bin : bin?.[harnessId];
        if (entry) {
          const candidate = path.resolve(root, entry);
          if (candidate.startsWith(root + path.sep) && fs.statSync(candidate).isFile()) target = candidate;
        }
      } catch { /* 自定义包装器不一定来自 npm。 */ }
    }
    const node = target && /\.(?:m?js|cjs)$/i.test(target) && findBinary("node", [path.join(dir, "node.exe")]);
    if (node) launch = { file: node, args: [target, ...args], env: {} };
    else if (target && /\.exe$/i.test(target)) launch.file = target;
    else launch = windowsBatchLaunch(file, args);
  }
  return launch;
}

// 在已有 cmd、PowerShell 或 Bash 终端里执行固定指令，完成后回到原来的交互 shell。
function windowsTerminalLaunch(file, args, harnessId, findBinary) {
  const launch = resolveWindowsCli(file, args, harnessId, findBinary);
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$p = New-Object System.Diagnostics.ProcessStartInfo',
    '$p.UseShellExecute = $false',
    '$p.FileName = $env:MHH_TERMINAL_FILE',
    '$p.Arguments = $env:MHH_TERMINAL_ARGS',
    '$child = [System.Diagnostics.Process]::Start($p)',
    '$child.WaitForExit()',
    'exit $child.ExitCode',
  ].join('; ');
  return {
    command: 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, "utf16le").toString("base64"),
    env: {
      NoDefaultCurrentDirectoryInExePath: "1",
      ...launch.env,
      MHH_TERMINAL_FILE: launch.file,
      MHH_TERMINAL_ARGS: launch.verbatim ? launch.args.join(" ") : launch.args.map(quoteNativeArg).join(" "),
    },
  };
}

module.exports = { windowsBatchLaunch, resolveWindowsCli, windowsTerminalLaunch };
