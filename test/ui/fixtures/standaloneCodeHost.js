// macOS 会把同一应用已经退出的测试实例和仍在运行的工作窗口一起登记在程序坞。
// 即使使用 open -n 和独立配置也会发生。只在没有工作实例时运行原生 GUI 测试。
"use strict";

const { execFileSync } = require("node:child_process");

function assertStandaloneCodeHost() {
  if (process.platform !== "darwin") return;
  const result = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
    ObjC.import("AppKit");
    ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"].some(id =>
      Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count) > 0);
  `], { encoding: "utf8", timeout: 5000 });
  if (result.trim() !== "false") {
    throw new Error("VS Code is already running. Run this macOS GUI test in a separate login session or CI, " +
      "or quit VS Code and run it from Terminal. The test will not close your editor.");
  }
}

module.exports = { assertStandaloneCodeHost };
