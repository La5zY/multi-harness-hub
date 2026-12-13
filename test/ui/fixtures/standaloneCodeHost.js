// 这些界面测试依赖真实宿主 PID。macOS 从 Code 里直接派生另一个 Code 会共享进程归属，
// 即使用了独立配置，测试退出后程序坞仍可能把工作窗口显示为后台进程。
"use strict";

const { execFileSync } = require("node:child_process");

function assertStandaloneCodeHost() {
  if (process.platform !== "darwin") return;
  // 只沿本次测试的父进程链检查可执行文件，不读取命令行参数或依赖终端环境变量。
  const rows = execFileSync("/bin/ps", ["-Aww", "-o", "pid=,ppid=,comm="], {
    encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024,
  });
  const parents = new Map();
  for (const [, pid, parent, executable] of rows.matchAll(/^ *([0-9]+) +([0-9]+) +(.+)$/gm)) {
    parents.set(Number(pid), { parent: Number(parent), executable });
  }
  for (let pid = process.ppid; pid > 1 && parents.has(pid);) {
    const { parent, executable } = parents.get(pid);
    if (/\/Visual Studio Code(?: - [^/]+)?\.app\/Contents\/MacOS\//.test(executable)) {
      throw new Error("Run this native VS Code UI test from a separate Terminal.app window or CI. " +
        "Launching it inside VS Code can leave a stale macOS Dock background indicator.");
    }
    parents.delete(pid);
    pid = parent;
  }
}

module.exports = { assertStandaloneCodeHost };
