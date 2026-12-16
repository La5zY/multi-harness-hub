// 发布前核验 CodeQL 报告完整性及安全和质量告警
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 这些规则同时覆盖安全和质量检查，防止误用仅含安全规则的扫描结果。
const requiredRules = [
  "js/file-system-race", "js/missing-origin-check", "js/remote-property-injection",
  "js/unused-local-variable", "js/trivial-conditional",
];

function verifyCodeQLReport(report) {
  if (report?.version !== "2.1.0" || !Array.isArray(report.runs) || !report.runs.length) {
    throw new Error("Missing or invalid CodeQL SARIF report");
  }
  const rules = new Set();
  for (const run of report.runs) {
    if (run.tool?.driver?.name !== "CodeQL" || !Array.isArray(run.results) ||
        run.invocations?.some(i => i.executionSuccessful === false)) {
      throw new Error("Incomplete CodeQL analysis");
    }
    if (run.results.length) {
      // GitHub 会合并或过滤结果。保留原始报告的定位信息，不打印源码和消息正文。
      const summary = new Set(run.results.map(result => {
        const at = result?.locations?.[0]?.physicalLocation;
        return JSON.stringify([result?.ruleId, at?.artifactLocation?.uri, at?.region?.startLine]);
      }));
      throw new Error(`CodeQL reported ${run.results.length} finding(s)\n${[...summary].join("\n")}`);
    }
    for (const pack of [run.tool.driver, ...(run.tool.extensions || [])]) {
      for (const rule of pack.rules || []) rules.add(rule.id);
    }
  }
  for (const rule of requiredRules) {
    if (!rules.has(rule)) throw new Error("Missing expected CodeQL rule " + rule);
  }
  return rules.size;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) throw new Error("Missing CodeQL output directory");
  const files = fs.readdirSync(dir).filter(name => name.endsWith(".sarif"));
  if (!files.length) throw new Error("No SARIF file generated");
  for (const name of files) {
    const count = verifyCodeQLReport(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
    console.log("CodeQL checked " + count + " rules. No findings.");
  }
}

module.exports = { verifyCodeQLReport };
