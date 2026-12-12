"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyCodeQLReport } = require("../scripts/verify-codeql-report");

test("release review requires security and quality rules plus an explicit empty result set", () => {
  const rules = ["js/file-system-race", "js/missing-origin-check", "js/remote-property-injection",
    "js/unused-local-variable", "js/trivial-conditional"].map(id => ({ id }));
  const tool = { driver: { name: "CodeQL", rules: [] }, extensions: [{ rules }] };
  const clean = { tool, results: [] };
  const check = (...runs) => verifyCodeQLReport({ version: "2.1.0", runs });
  assert.equal(check(clean), rules.length);
  assert.equal(check({ tool: { driver: { name: "CodeQL", rules } }, results: [] }), rules.length);
  assert.throws(() => check(), /invalid/);
  assert.throws(() => check({ tool }), /Incomplete/);
  assert.throws(() => check({ ...clean, invocations: [{ executionSuccessful: false }] }), /Incomplete/);
  assert.throws(() => check(clean, { tool, results: [{ level: "note" }] }), /1 finding/);
  assert.throws(() => check({ tool: { driver: tool.driver }, results: [] }), /Missing expected/);
  assert.throws(() => check({ tool, results: Array(43).fill({}) }), /43 finding/);
});
