/**
 * 自动化单元测试与静态校验套件（零外部测试框架依赖）
 * Self-contained automated test suite covering core utils, providers, cache, registry, and webview JS.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

// 在加载任何提供器前隔离测试账户，提交和打包时不会读取或登记开发者的真实项目。
const suiteHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-test-profile-"));
Object.assign(process.env, {
  HOME: suiteHome,
  USERPROFILE: suiteHome,
  APPDATA: path.join(suiteHome, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(suiteHome, "AppData", "Local"),
  XDG_CONFIG_HOME: path.join(suiteHome, ".config"),
  MHH_HOME: suiteHome,
  CODEX_HOME: path.join(suiteHome, ".codex"),
  CLAUDE_CONFIG_DIR: path.join(suiteHome, ".claude"),
});
// 释放本次测试进程创建的临时数据。
process.once("exit", () => fs.rmSync(suiteHome, { recursive: true, force: true, maxRetries: 3 }));

// 创建隔离的回收站测试宿主。
function fixtureTrash(root) {
  return {
    // 模拟本地未安装可调用的扩展。
    extensions: { getExtension: () => undefined },
    // 模拟执行无需返回值的编辑器命令。
    commands: { executeCommand: async () => undefined },
    // 在测试宿主中用文件路径表示 URI。
    Uri: { file: (file) => file },
    // 验证删除目标属于临时目录并将文件移入测试回收站。
    workspace: { fs: { delete: async (file, options) => {
      assert.ok(path.resolve(file).startsWith(path.resolve(root) + path.sep));
      assert.equal(options.useTrash, true);
      const bin = fs.mkdtempSync(path.join(root, "test-trash-"));
      fs.renameSync(file, path.join(bin, path.basename(file)));
    } } },
  };
}

const {
  DEEP_READ_SESSION_TITLE,
  CODE_REVIEW_SESSION_TITLE,
  resolveDeepReadSessionId,
  createPersistentSessionCoordinator,
} = require("../src/core/dedicatedChatSessions");
const { normalizePath } = require("../src/core/workspacePaths");
const { parseTimestampMs, cleanTitle, parseAuxiliaryPanelHarness } = require("../src/core/sessionRecords");
const {
  formatTokenCount,
  prettifyModelLabel,
  normalizeTelemetry,
  summarizeTokenTelemetry,
} = require("../src/core/tokenTelemetry");
const { isNoiseFilePath, deriveSessionFilesLabel, isPaperDocumentPath } = require("../src/core/sessionFiles");
const {
  StatCache,
  IncrementalJsonlIndex,
  createBoundedCoalescer,
  listDirectoryEntries,
} = require("../src/core/fileChangeCache");
const {
  resolveGitBinary,
  findGitRoot,
  resolveMainGitRepoRoot,
  parsePorcelainStatusZ,
  parseWorktreeListPorcelain,
  getRepoGitSnapshot,
  enrichHubDataWithGit,
  enrichDirEntriesWithGit,
  readGitFileAtRef,
  collectGitDiff,
  sanitizeBranchSlug,
  findOrphanedRecords,
  parseOrcaSharedPaths,
  createIsolatedWorktree,
  invalidateGitCache,
} = require("../src/core/gitWorkspace");
const {
  resolveConfigPaths,
  isVendorInternalMcpServer,
  parseCodexMcpToml,
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  ensureNativeThinkingEnabled,
} = require("../src/core/mcpSync");
const {
  cleanUserPrompt,
  cleanCommandLabel,
  unwrapJsonArg,
  matchesWorkspacePath,
  resolveFocusedSession,
  discoverMemoryNodes,
  buildLiveSessionOrchestration,
  buildCrossHarnessBoard,
  buildVisualDashboardSnapshot,
} = require("../src/core/sessionMonitor");
const {
  NewsBriefingService,
  decodeEntities,
  stripHtmlToText,
  isLowSignalNoise,
  parseFeedXml,
  parseHfPapersJson,
  classifyTrends,
  rankAndCurateItems,
} = require("../src/core/newsFeed");
const { shellQuote } = require("../src/core/cliProcesses");
const { BaseProvider } = require("../src/providers/baseProvider");
const { AntigravityProvider, unescapePbtxtString } = require("../src/providers/antigravityProvider");
const { CodexProvider } = require("../src/providers/codexProvider");
const { ClaudeProvider } = require("../src/providers/claudeProvider");
const { ProviderRegistry, unifyProjectsByWorkspace } = require("../src/providers/harnessProviderRegistry");
const {
  syncProjectSharedMemory,
  buildCollaborativeActionPayload,
  readProjectCoordinationLedger,
} = require("../src/core/projectMemory");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

console.log(`Running Multi-Harness Hub v${require("../package.json").version} tests...`);

test("normalizePath handles file:// URIs and trailing slashes", () => {
  assert.equal(normalizePath("file:///Users/demo/my%20repo/"), "/Users/demo/my repo");
  assert.equal(normalizePath("/tmp/foo///"), "/tmp/foo");
  assert.equal(normalizePath(""), "");
});

test("parseTimestampMs handles seconds, ms, and ISO strings", () => {
  assert.equal(parseTimestampMs(1700000000), 1700000000000);
  assert.equal(parseTimestampMs(1700000000123), 1700000000123);
  assert.equal(parseTimestampMs("2026-12-01T12:00:00Z"), Date.parse("2026-12-01T12:00:00Z"));
  assert.equal(parseTimestampMs(""), 0);
});

test("unescapePbtxtString decodes UTF-8 octal Chinese titles", () => {
  // "中文" UTF-8 bytes: E4 B8 AD E6 96 87 -> octal \344\270\255\346\226\207
  assert.equal(unescapePbtxtString("\\344\\270\\255\\346\\226\\207 Test \\\"OK\\\""), '中文 Test "OK"');
});

test("isNoiseFilePath filters internal logs/memories but keeps user code", () => {
  assert.equal(isNoiseFilePath("/Users/demo/.codex/memories/MEMORY.md", false), true);
  assert.equal(isNoiseFilePath("/Users/demo/.gemini/antigravity/builtin/skills/foo/SKILL.md", false), true);
  assert.equal(isNoiseFilePath("/Users/demo/project/src/app.py", true), false);
  assert.equal(isNoiseFilePath("/Users/demo/project/src/app.py", false), false);
});

test("StatCache honors signature invalidation and LRU eviction", () => {
  const cache = new StatCache(2);
  cache.set("a", "1", "valA");
  cache.set("b", "1", "valB");
  assert.equal(cache.get("a", "1"), "valA");
  assert.equal(cache.get("a", "2"), undefined);
  cache.set("c", "1", "valC"); // evicts "b" since "a" was just touched
  assert.equal(cache.get("b", "1"), undefined);
  assert.equal(cache.get("a", "1"), "valA");
  assert.equal(cache.get("c", "1"), "valC");
});

test("listDirectoryEntries sorts dirs before files and ignores .git/node_modules", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-test-"));
  try {
    fs.mkdirSync(path.join(tmp, ".git"));
    fs.mkdirSync(path.join(tmp, "node_modules"));
    fs.mkdirSync(path.join(tmp, "zeta"));
    fs.writeFileSync(path.join(tmp, "alpha.js"), "console.log(1);\n");
    const res = listDirectoryEntries(tmp);
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.entries.map((e) => `${e.isDir ? "D" : "F"}:${e.name}`),
      ["D:zeta", "F:alpha.js"]
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI terminal launches preserve separate arguments for all three providers", () => {
  const agy = new AntigravityProvider();
  const cx = new CodexProvider();
  const cl = new ClaudeProvider();
  const agyCmd = agy.buildTerminalCommand("/bin/agy", { sessionId: "abc-123" });
  assert.deepEqual(agyCmd, ["/bin/agy", "--app_data_dir=antigravity", "--resume", "abc-123"]);
  assert.ok(cx.buildTerminalCommand("/bin/codex", { sessionId: "abc-123" }).includes("resume"));
  assert.ok(cl.buildTerminalCommand("/bin/claude", { sessionId: "abc-123" }).includes("--resume"));
  assert.ok(agy.buildTerminalCommand("/bin/agy", { prompt: "精读文章" }).includes("精读文章"));
  assert.ok(cx.buildTerminalCommand("/bin/codex", { prompt: "精读文章" }).includes("精读文章"));
  assert.ok(cl.buildTerminalCommand("/bin/claude", { prompt: "精读文章" }).includes("精读文章"));
  assert.ok(shellQuote("a'b").includes("a"));
});

test("ProviderRegistry aggregates, deduplicates standalone sessions, and caches warm snapshots", () => {
  const reg = new ProviderRegistry();
  const t0 = Date.now();
  const d1 = reg.loadAll({ maxSessionsPerHarness: 30, hideAutomatedReviews: true });
  const t1 = Date.now();
  const d2 = reg.loadAll({ maxSessionsPerHarness: 30, hideAutomatedReviews: true });
  const t2 = Date.now();

  assert.equal(d1.counts.all, d1.sessions.length);
  assert.equal(d2.counts.all, d1.counts.all);

  // 确保 PROJECTS 下的对话与 CONVERSATIONS 零重叠 / Zero duplication between Projects & Conversations
  const projSessionKeys = new Set();
  for (const p of d1.projects) {
    if (p.isVirtual) continue;
    for (const s of p.sessions) projSessionKeys.add(`${s.harness}:${s.id}`);
  }
  for (const s of d1.standaloneSessions) {
    assert.ok(
      !projSessionKeys.has(`${s.harness}:${s.id}`),
      `Standalone session ${s.harness}:${s.id} must not duplicate a project session`
    );
  }

  for (const s of d1.sessions) {
    assert.ok(s.id && typeof s.id === "string");
    assert.ok(["antigravity", "codex", "claude"].includes(s.harness));
    assert.ok(s.title && typeof s.title === "string");
    assert.ok(Array.isArray(s.files));
    if (s.files.length > 0) {
      assert.ok(s.filesLabel && typeof s.filesLabel === "string");
      assert.notEqual(s.filesLabel, "代码与文件");
    }
  }

  console.log(
    `     [perf] cold=${t1 - t0}ms warm=${t2 - t1}ms counts=${JSON.stringify(d1.counts)} standalone=${d1.standaloneSessions.length}`
  );
});

test("media/agentSessionsSidebar.js, media/nexusDashboard.js, and media/turnRail.js pass strict JS syntax validation", () => {
  for (const name of ["agentSessionsSidebar.js", "nexusDashboard.js", "turnRail.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "media", name), "utf8");
    new vm.Script(src, { filename: `media/${name}` });
  }
});

test("newsFeed parses RSS/Atom & HF Papers, strips sponsored noise, and synthesizes trends", () => {
  assert.equal(decodeEntities("xAI&#8217;s Colossus &amp; &quot;AI&quot;"), 'xAI’s Colossus & "AI"');
  assert.equal(decodeEntities("Double&amp;#8217;s &amp;mdash; test"), "Double’s — test");
  assert.equal(stripHtmlToText("<p>Hello <b>world</b>!</p>"), "Hello world!");

  // 过滤 MIT Tech Review Insights 赞助软文和日记流水账
  assert.equal(
    isLowSignalNoise({
      title: "Securing enterprise networks",
      author: "MIT Technology Review Insights",
      sourceId: "mit-tr",
    }),
    true
  );
  assert.equal(isLowSignalNoise({ title: "Week Progress", author: "Simon", sourceId: "simon-willison" }), true);
  assert.equal(
    isLowSignalNoise({
      title: "Anthropic cryptography breakthrough",
      author: "Amit Katwala",
      sourceId: "mit-tr",
    }),
    false
  );

  const sampleRss = `<?xml version="1.0"?><rss><channel><item>
    <title><![CDATA[Harness Engineering for Self-Improvement]]></title>
    <link>https://example.com/harness</link>
    <pubDate>Mon, 30 Nov 2026 12:00:00 GMT</pubDate>
    <description><![CDATA[<p><img src="//cdn.example.com/hero.jpg"/>Deep dive into agentic harnesses and speculative decoding.</p>]]></description>
  </item></channel></rss>`;
  const parsed = parseFeedXml(sampleRss, {
    id: "lillog",
    name: "Lil'Log",
    category: "research",
    rubric: "研究综述",
    weight: 1.25,
    maxItems: 3,
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].image, "https://cdn.example.com/hero.jpg");
  assert.ok(parsed[0].summary.includes("agentic harnesses"));

  const papers = parseHfPapersJson(
    [
      {
        title: "SpecZip: Efficient Speculative Drafter",
        publishedAt: "2026-11-30T10:00:00Z",
        thumbnail: "https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2611.35534.png",
        paper: { id: "2611.35534", upvotes: 42, summary: "Compressed KV cache for fast inference." },
      },
    ],
    { id: "hf-papers", name: "Hugging Face Papers", maxItems: 6, weight: 1.2 }
  );
  assert.equal(papers.length, 1);
  assert.equal(papers[0].upvotes, 42);
  assert.equal(papers[0].arxivUrl, "https://arxiv.org/abs/2611.35534");

  const curated = rankAndCurateItems([...parsed, ...papers], Date.parse("2026-12-01T12:00:00Z"));
  const trends = classifyTrends(curated);
  assert.equal(curated.length, 2);
  assert.ok(trends.some((t) => t.id === "efficiency" || t.id === "agents"));

  const svc = new NewsBriefingService();
  assert.equal(svc.isFresh({ schemaVersion: 3, updatedAt: Date.now(), feedsKey: "[]" }, []), true);
  assert.equal(svc.isFresh({ schemaVersion: 2, updatedAt: Date.now(), feedsKey: "[]" }, []), false);
  assert.equal(svc.isFresh({ schemaVersion: 3, updatedAt: Date.now(), feedsKey: "[]" }, ["https://new.feed/rss"]), false);
});

test("parseAuxiliaryPanelHarness maps right Side Chat panel IDs to all 3 harnesses", () => {
  assert.equal(parseAuxiliaryPanelHarness("workbench.view.extension.antigravity-sidebar"), "antigravity");
  assert.equal(parseAuxiliaryPanelHarness("workbench.view.extension.codexSecondaryViewContainer"), "codex");
  assert.equal(parseAuxiliaryPanelHarness("workbench.view.extension.claude-sidebar-secondary"), "claude");
  assert.equal(parseAuxiliaryPanelHarness("workbench.panel.chat"), "");
  assert.equal(parseAuxiliaryPanelHarness(""), "");
});

test("All src/**/*.js and scripts/*.js files pass JS syntax validation", () => {
  const root = path.join(__dirname, "..");
  const checkDir = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) checkDir(full);
      else if (ent.isFile() && ent.name.endsWith(".js")) {
        const code = fs.readFileSync(full, "utf8");
        new vm.Script(code, { filename: full });
      }
    }
  };
  checkDir(path.join(root, "src"));
  checkDir(path.join(root, "scripts"));
});

test("CodexProvider ignores stale legacy ghost sessions, subagents, and missing-session errors", () => {
  const cx = new CodexProvider();
  assert.equal(cx._isSessionMissingError("Error: No active or archived session found matching id"), true);
  assert.equal(cx._isSessionMissingError("Network timeout"), false);
  if (fs.existsSync(cx._stateDb)) {
    const snap = cx.readStorage({ limit: 30, hideAutomatedReviews: true });
    // 不应再从旧版 codex.db 复活无法删除的幽灵线程
    assert.ok(
      !snap.sessions.some((s) => s.id === "01a1a1fc-eb3e-7733-a514-2f73e86a1d10"),
      "Stale legacy codex.db ghost session must not resurface when state_5.sqlite exists"
    );
    // 不应把内部 thread_spawn 子代理当作独立会话展示
    assert.ok(
      !snap.sessions.some((s) =>
        [
          "01a23242-7dc8-7622-903b-745ff98e7c12",
          "01a23242-aad9-7bd0-921a-63b5d59ad163",
          "01a23242-ba41-7f30-908f-0da2e30b6567",
        ].includes(s.id)
      ),
      "Codex internal subagent threads must be excluded from session snapshots"
    );
  }
});

test("resolveDeepReadSessionId reuses persisted ID, adopts by title, and resets when deleted", () => {
  const sessions = [
    { id: "s1", title: "其他开发对话", updatedAt: 300 },
    { id: "s2", title: DEEP_READ_SESSION_TITLE, updatedAt: 100 },
    { id: "s3", title: DEEP_READ_SESSION_TITLE, updatedAt: 200 },
    { id: "s4", title: "用户手动改名后的精读本", updatedAt: 150 },
  ];
  // 1. 已持久化的 ID 仍存活（即便用户手动改过标题），优先继续复用该对话
  assert.equal(resolveDeepReadSessionId(sessions, "s4"), "s4");
  // 2. 已持久化的 ID 被删除/归档后，自动找回最新一条标题为 AI 情报精读的对话
  assert.equal(resolveDeepReadSessionId(sessions, "deleted-id"), "s3");
  // 3. 尚未持久化过时，按标题自动认领
  assert.equal(resolveDeepReadSessionId(sessions, ""), "s3");
  // 4. 两者都不存在时返回空串，触发首次新建
  assert.equal(resolveDeepReadSessionId([{ id: "s1", title: "日常开发", updatedAt: 100 }], "deleted-id"), "");
});

test("BaseProvider.sendPrompt propagates structured sessionId and reused metadata", async () => {
  class MockProvider extends BaseProvider {
    constructor() {
      super({ id: "mock", name: "Mock", extensionId: "mock.ext" });
    }
    detectCapabilities() {
      return { hasExtension: true, hasCli: false, cliPath: "", desktopApp: "", hasDesktopApp: false };
    }
    async sendPromptInExtension(_v, opts) {
      return { ok: true, sessionId: opts.sessionId || "new-thread-1", reused: Boolean(opts.sessionId), via: "extension" };
    }
  }
  const mp = new MockProvider();
  const r1 = await mp.sendPrompt({}, {}, { prompt: "hi", sessionId: "" });
  assert.equal(r1.ok, true);
  assert.equal(r1.sessionId, "new-thread-1");
  assert.equal(r1.reused, false);
  const r2 = await mp.sendPrompt({}, {}, { prompt: "hi2", sessionId: "new-thread-1" });
  assert.equal(r2.ok, true);
  assert.equal(r2.sessionId, "new-thread-1");
  assert.equal(r2.reused, true);
});

test("No hardcoded personal username paths leak into repo source/scripts/themes", () => {
  const root = path.join(__dirname, "..");
  const checkDirs = ["src", "media", "scripts", "themes"];
  const checkFiles = ["install.sh", "install.ps1", "Install-Workbench.command", "package.json", "README.md", "README.en.md"];
  const scanFile = (fp) => {
    const txt = fs.readFileSync(fp, "utf8");
    assert.ok(!txt.includes("/Users/lazy"), `Hardcoded personal path found in ${fp}`);
  };
  for (const f of checkFiles) scanFile(path.join(root, f));
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) scanFile(full);
    }
  };
  for (const d of checkDirs) walk(path.join(root, d));
});

test("cleanTitle trims and truncates cleanly", () => {
  assert.equal(cleanTitle("  hello   world  ", "fb"), "hello world");
  assert.equal(cleanTitle("", "fb"), "fb");
});

test("deriveSessionFilesLabel names concrete dirs, subdirs, single files, and workflow topics", () => {
  // 1. Single file -> exact filename
  assert.equal(
    deriveSessionFilesLabel([{ name: "train.py", path: "/Users/demo/lab/train.py" }], "/Users/demo/lab").label,
    "train.py"
  );

  // 2. Dominant target folder outside parent project (with a stray external config file)
  const crossProj = deriveSessionFilesLabel(
    [
      { name: "extension.js", path: "/Users/demo/Projects/ai/my-hub/src/extension.js" },
      { name: "sessionRecords.js", path: "/Users/demo/Projects/ai/my-hub/src/core/sessionRecords.js" },
      { name: "package.json", path: "/Users/demo/Projects/ai/my-hub/package.json" },
      { name: "README.md", path: "/Users/demo/Projects/ai/my-hub/README.md" },
      { name: "settings.json", path: "/Users/demo/Library/Application Support/Code/User/settings.json" },
    ],
    "/Users/demo/Desktop/OtherWorkspace"
  );
  assert.equal(crossProj.label, "my-hub");

  // 3. Files inside parent project -> drills into touched subdirs instead of repeating project name
  const subdirs = deriveSessionFilesLabel(
    [
      { name: "attention.py", path: "/Users/demo/Desktop/Lab/labs/day01/attention.py" },
      { name: "model.py", path: "/Users/demo/Desktop/Lab/labs/day01/model.py" },
      { name: "notes.md", path: "/Users/demo/Desktop/Lab/vault/notes.md" },
      { name: "paper.md", path: "/Users/demo/Desktop/Lab/vault/papers/p1.md" },
      { name: "README.md", path: "/Users/demo/Desktop/Lab/README.md" },
    ],
    "/Users/demo/Desktop/Lab"
  );
  assert.equal(subdirs.label, "labs/day01 · vault");

  // 4. All files inside one subdir of parent project -> clean relative path
  const singleSub = deriveSessionFilesLabel(
    [
      { name: "oauth.ts", path: "/Users/demo/Projects/api/src/auth/oauth.ts" },
      { name: "jwt.ts", path: "/Users/demo/Projects/api/src/auth/jwt.ts" },
    ],
    "/Users/demo/Projects/api"
  );
  assert.equal(singleSub.label, "src/auth");

  // 5. Claude workflow scripts -> dominant topic token
  const workflows = deriveSessionFilesLabel(
    [
      {
        name: "shadoweave-architecture-wf_a1b2c3d4.js",
        path: "/Users/demo/.claude/projects/-Users-demo-Work/sess1/workflows/scripts/shadoweave-architecture-wf_a1b2c3d4.js",
      },
      {
        name: "shadoweave-lanes-wf_e5f6a7b8.js",
        path: "/Users/demo/.claude/projects/-Users-demo-Work/sess1/workflows/scripts/shadoweave-lanes-wf_e5f6a7b8.js",
      },
      {
        name: "shadoweave-narrative-wf_9012cdef.js",
        path: "/Users/demo/.claude/projects/-Users-demo-Work/sess1/workflows/scripts/shadoweave-narrative-wf_9012cdef.js",
      },
    ],
    "/Users/demo/Work"
  );
  assert.equal(workflows.label, "shadoweave · workflows");

  // 6. Unrelated loose files under ~/Desktop and ~/Documents do not merge into ~/Desktop
  const loose = deriveSessionFilesLabel(
    [
      { name: "alpha.md", path: "/Users/demo/Desktop/alpha.md" },
      { name: "beta.py", path: "/Users/demo/Documents/beta.py" },
    ],
    ""
  );
  assert.equal(loose.label, "alpha.md · beta.py");
});

test("git.js parses porcelain -z status (incl. renames/Unicode) and worktree topology", () => {
  const rawStatus = [
    "## feat/agent-hub...origin/feat/agent-hub [ahead 2, behind 1]",
    " M src/app.js",
    "A  src/new file.ts",
    "?? docs/说明.md",
    "R  src/renamed.js",
    "src/old.js",
    " D obsolete.txt",
    "",
  ].join("\0");
  const st = parsePorcelainStatusZ(rawStatus, "/tmp/demo-repo");
  assert.equal(st.branch, "feat/agent-hub");
  assert.equal(st.ahead, 2);
  assert.equal(st.behind, 1);
  assert.equal(st.files.get("/tmp/demo-repo/src/app.js")?.code, "M");
  assert.equal(st.files.get("/tmp/demo-repo/src/new file.ts")?.code, "A");
  assert.equal(st.files.get("/tmp/demo-repo/docs/说明.md")?.code, "U");
  assert.equal(st.files.get("/tmp/demo-repo/src/renamed.js")?.code, "R");
  assert.equal(st.files.has("/tmp/demo-repo/src/old.js"), false);
  assert.equal(st.files.get("/tmp/demo-repo/obsolete.txt")?.code, "D");

  const wtRaw = [
    "worktree /tmp/repo-main",
    "HEAD 1111222233334444",
    "branch refs/heads/main",
    "",
    "worktree /tmp/repo-wt-codex",
    "HEAD aaaabbbbccccdddd",
    "branch refs/heads/codex/feature-1",
    "",
  ].join("\n");
  const wts = parseWorktreeListPorcelain(wtRaw, "/tmp/repo-wt-codex");
  assert.equal(wts.length, 2);
  assert.equal(wts[0].isMain, true);
  assert.equal(wts[0].isCurrent, false);
  assert.equal(wts[1].isMain, false);
  assert.equal(wts[1].isCurrent, true);
  assert.equal(wts[1].branch, "codex/feature-1");
});

test("git.js live repo + linked worktree inspection, enrichment, ref read, and diff collection", async () => {
  const { execFileSync } = require("node:child_process");
  const gitBin = resolveGitBinary();
  assert.ok(gitBin, "A working git binary must be resolved");
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-git-test-"));
  const repoDir = path.join(baseTmp, "main-repo");
  const wtDir = path.join(baseTmp, "agent-wt");
  fs.mkdirSync(repoDir);
  try {
    const git = (cwd, args) =>
      execFileSync(gitBin, args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "app.js"), "const x = 1;\n");
    fs.writeFileSync(path.join(repoDir, "clean.js"), "const clean = true;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // Create linked worktree like Codex/Claude --worktree
    git(repoDir, ["worktree", "add", "-b", "agent/feature", wtDir]);

    // Modify one tracked file and add one untracked file in main repo
    fs.writeFileSync(path.join(repoDir, "app.js"), "const x = 2;\n");
    fs.writeFileSync(path.join(repoDir, "extra.js"), "export const y = 42;\n");
    invalidateGitCache();

    const normRepo = fs.realpathSync(repoDir);
    const normWt = fs.realpathSync(wtDir);
    assert.equal(findGitRoot(path.join(normRepo, "app.js")), normRepo);
    assert.equal(findGitRoot(path.join(normWt, "app.js")), normWt);

    const mainSnap = getRepoGitSnapshot(normRepo, { force: true });
    assert.equal(mainSnap.branch, "main");
    assert.equal(mainSnap.dirtyCount, 2);
    assert.equal(mainSnap.isWorktree, false);
    assert.equal(mainSnap.worktrees.length, 2);

    const wtSnap = getRepoGitSnapshot(normWt, { force: true });
    assert.equal(wtSnap.branch, "agent/feature");
    assert.equal(wtSnap.isWorktree, true);

    assert.equal(readGitFileAtRef(normRepo, "app.js", "HEAD"), "const x = 1;\n");

    const enriched = enrichHubDataWithGit(
      {
        projects: [{ id: "codex:p1", harness: "codex", path: normWt, sessions: [] }],
        sessions: [
          {
            id: "s1",
            harness: "claude",
            projectPath: normRepo,
            files: [
              { name: "app.js", path: path.join(normRepo, "app.js"), ext: "js" },
              { name: "extra.js", path: path.join(normRepo, "extra.js"), ext: "js" },
            ],
          },
        ],
        standaloneSessions: [],
      },
      { force: true }
    );
    assert.equal(enriched.projects[0].git.isWorktree, true);
    assert.equal(enriched.projects[0].git.branch, "agent/feature");
    assert.equal(enriched.sessions[0].gitDirtyCount, 2);
    assert.equal(enriched.sessions[0].files[0].gitStatus, "M");
    assert.equal(enriched.sessions[0].files[1].gitStatus, "U");

    const dirEnriched = enrichDirEntriesWithGit(normRepo, [
      { name: "app.js", path: path.join(normRepo, "app.js"), isDir: false, ext: "js" },
    ]);
    assert.equal(dirEnriched[0].gitStatus, "M");

    const diffDirty = await collectGitDiff({
      repoRoot: normRepo,
      filePaths: [path.join(normRepo, "app.js"), path.join(normRepo, "extra.js")],
    });
    assert.equal(diffDirty.ok, true);
    assert.equal(diffDirty.fallbackLatestCommit, false);
    assert.ok(diffDirty.diffText.includes("const x = 2;"));
    assert.ok(diffDirty.diffText.includes("export const y = 42;"));

    const diffClean = await collectGitDiff({
      repoRoot: normRepo,
      filePaths: [path.join(normRepo, "clean.js")],
    });
    assert.equal(diffClean.ok, true);
    assert.equal(diffClean.fallbackLatestCommit, true);
    assert.ok(diffClean.diffText.includes("const clean = true;"));

    assert.equal(CODE_REVIEW_SESSION_TITLE, "AI Code Review");
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("Feature 1: createIsolatedWorktree spawns isolated branch and symlinks node_modules/.env/orca.yaml shared paths", () => {
  const { execFileSync } = require("node:child_process");
  const gitBin = resolveGitBinary();
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-wt-spawn-"));
  const repoDir = path.join(baseTmp, "app-repo");
  const wtBaseDir = path.join(baseTmp, "worktrees");
  fs.mkdirSync(repoDir);

  try {
    const git = (cwd, args) =>
      execFileSync(gitBin, args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "index.js"), "console.log('hi');\n");
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n.env\n.cache-data/\n");
    fs.writeFileSync(path.join(repoDir, "orca.yaml"), "shared:\n  - .cache-data # shared dataset\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);

    // Untracked local heavy deps & secrets in main repo
    fs.mkdirSync(path.join(repoDir, "node_modules", "demo-pkg"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "node_modules", "demo-pkg", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=local-dev\n");
    fs.mkdirSync(path.join(repoDir, ".cache-data"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".cache-data", "weights.bin"), "weights");

    assert.equal(sanitizeBranchSlug("Fix Auth Race!!"), "fix-auth-race");
    assert.deepEqual(parseOrcaSharedPaths(repoDir), [".cache-data"]);

    const res = createIsolatedWorktree({
      repoRoot: repoDir,
      taskSlug: "Fix Auth Race!!",
      harnessId: "codex",
      baseWorktreesDir: wtBaseDir,
      sharedPaths: ["../unsafe-traversal"],
      baseHome: baseTmp,
    });
    assert.equal(res.ok, true);
    assert.equal(res.branch, "codex/fix-auth-race");
    assert.ok(res.linkedDeps.includes("node_modules"));
    assert.ok(res.linkedDeps.includes(".env"));
    assert.ok(res.linkedDeps.includes(".cache-data"));
    assert.ok(!res.linkedDeps.some((p) => p.includes("..")));

    assert.equal(fs.lstatSync(path.join(res.worktreePath, "node_modules")).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(res.worktreePath, ".env")).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(res.worktreePath, ".cache-data")).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(res.worktreePath, ".env"), "utf8"), "API_KEY=local-dev\n");
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("Feature 2 & 5: token telemetry, non-overlapping Claude usage, Codex rollout activity, and orphan detection", () => {
  assert.equal(formatTokenCount(0), "");
  assert.equal(formatTokenCount(850), "850");
  assert.equal(formatTokenCount(4200), "4.2k");
  assert.equal(formatTokenCount(539157), "539k");
  assert.equal(formatTokenCount(1250000), "1.3M");

  const now = Date.parse("2026-12-03T15:00:00Z");
  const tel = summarizeTokenTelemetry(
    [
      { harness: "codex", tokensUsed: 200000, updatedAt: now - 1000 },
      { harness: "claude", tokensUsed: 50000, updatedAt: now - 3 * 24 * 3600 * 1000 },
      { harness: "antigravity", tokensUsed: 100000, updatedAt: now - 12 * 24 * 3600 * 1000 },
    ],
    now
  );
  assert.equal(tel.todayTokens, 200000);
  assert.equal(tel.weekTokens, 250000);
  assert.equal(tel.totalTokens, 350000);
  assert.equal(tel.byHarness.codex, 200000);
  assert.equal(tel.byHarness.claude, 50000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-act-tok-"));
  try {
    // 1. Claude >36KB (<100KB) JSONL: verify zero double-counting & ordinary tool use stays running
    const cl = new ClaudeProvider();
    const claudeLog = path.join(tmp, "sess-claude.jsonl");
    const pad = "x".repeat(42 * 1024);
    const lines = [
      JSON.stringify({ type: "user", cwd: tmp, message: { content: "Build feature" }, pad }),
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_01",
          stop_reason: null,
          usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 120 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_01",
          stop_reason: "tool_use",
          usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 150 },
        },
      }),
    ];
    fs.writeFileSync(claudeLog, lines.join("\n") + "\n", "utf8");
    // A delayed tool call alone is still running
    const fiveSecAgo = new Date(Date.now() - 5000);
    fs.utimesSync(claudeLog, fiveSecAgo, fiveSecAgo);
    const meta = cl._extractSessionMeta(claudeLog);
    assert.equal(meta.tokensUsed, 3150); // 3000 max context + 150 deduplicated output (not doubled!)
    assert.equal(meta.activityState, "running");

    // 2. Codex rollout activity inspector
    const cx = new CodexProvider();
    const rollout = path.join(tmp, "rollout-1.jsonl");
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "exec_approval_request" } }),
      ].join("\n") + "\n"
    );
    assert.equal(cx._inspectRolloutActivity(rollout, "r1", Date.now()), "needs_you");

    fs.appendFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    cx._fileCache.clear();
    assert.equal(cx._inspectRolloutActivity(rollout, "r1", Date.now()), "");

    // 3. Orphaned records scanner: catches registered deleted projects & ws:* deleted sessions, spares live/virtual
    // 仅构造从未创建的普通用户路径，避免 Linux 把隔离测试主目录识别为临时会话。
    const missingRoot = path.join(path.parse(tmp).root, "home", "mhh-fixture", path.basename(tmp));
    const goneProjDir = path.join(missingRoot, "deleted-registered-proj");
    const goneWsDir = path.join(missingRoot, "deleted-adhoc-ws");
    const orphans = findOrphanedRecords({
      projects: [
        {
          id: "codex:uuid-1",
          rawId: "uuid-1",
          harness: "codex",
          name: "Deleted Repo",
          path: goneProjDir,
          isVirtual: false,
          sessions: [{ id: "s-child", harness: "codex", projectPath: goneProjDir }],
        },
        {
          id: `antigravity:ws:${goneWsDir}`,
          rawId: `ws:${goneWsDir}`,
          harness: "antigravity",
          name: "deleted-adhoc-ws",
          path: goneWsDir,
          isVirtual: false,
          sessions: [{ id: "s-ws", harness: "antigravity", projectPath: goneWsDir }],
        },
        {
          id: "antigravity:outside-of-project",
          rawId: "outside-of-project",
          harness: "antigravity",
          name: "Global Sessions",
          path: "",
          isVirtual: true,
          sessions: [],
        },
        {
          id: "claude:live-proj",
          rawId: "live-proj",
          harness: "claude",
          name: "Live Proj",
          path: tmp,
          isVirtual: false,
          sessions: [],
        },
      ],
      sessions: [
        { id: "s-child", harness: "codex", projectId: "codex:uuid-1", projectPath: goneProjDir, title: "Child" },
        {
          id: "s-ws",
          harness: "antigravity",
          projectId: `antigravity:ws:${goneWsDir}`,
          projectPath: goneWsDir,
          title: "Adhoc Chat",
        },
        {
          id: "s-running",
          harness: "claude",
          projectId: "claude:other",
          projectPath: goneWsDir,
          title: "Active Run",
          activityState: "running",
        },
      ],
    });
    assert.equal(orphans.orphanedProjects.length, 1);
    assert.equal(orphans.orphanedProjects[0].rawId, "uuid-1");
    assert.equal(orphans.orphanedProjects[0].sessions.length, 1);
    assert.equal(orphans.orphanedSessions.length, 1);
    assert.equal(orphans.orphanedSessions[0].id, "s-ws");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Feature 3: mcpSync discovers, merges, and losslessly syncs MCP servers & global rules across all 3 harnesses", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-mcp-sync-"));
  try {
    const paths = resolveConfigPaths(fakeHome);
    fs.mkdirSync(path.dirname(paths.antigravityMcp), { recursive: true });
    fs.mkdirSync(path.dirname(paths.codexToml), { recursive: true });

    // 0-byte empty mcp_config.json (real-world edge case)
    fs.writeFileSync(paths.antigravityMcp, "");

    // Codex config.toml with comments, [features], private ChatGPT node_repl, and portable context7
    const initialToml = [
      '# User Codex config',
      'model = "gpt-5.4"',
      "",
      "[features]",
      "multi_agent = true",
      "",
      "[mcp_servers.node_repl]",
      'command = "/Applications/ChatGPT.app/Contents/Resources/node"',
      'args = ["/Applications/ChatGPT.app/Contents/Resources/repl.mjs"]',
      "enabled = true",
      "",
      "[mcp_servers.context7]",
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp"]',
      "enabled = true",
      "",
      "[mcp_servers.context7.env]",
      'CTX_KEY = "secret-123"',
      "",
    ].join("\n");
    fs.writeFileSync(paths.codexToml, initialToml, { mode: 0o600 });

    // Claude ~/.claude.json with existing unrelated preferences + HTTP MCP server
    fs.writeFileSync(
      paths.claudeJson,
      JSON.stringify(
        {
          theme: "dark-daltonized",
          mcpServers: {
            deepwiki: { type: "http", url: "https://mcp.deepwiki.com/mcp" },
          },
        },
        null,
        2
      )
    );

    assert.equal(
      isVendorInternalMcpServer("node_repl", { command: "/Applications/ChatGPT.app/Contents/Resources/node" }),
      true
    );

    const catalog = discoverMcpCatalog(fakeHome);
    assert.deepEqual(
      catalog.servers.map((s) => s.name),
      ["context7", "deepwiki"]
    );
    assert.deepEqual(catalog.servers[0].presentIn, ["codex"]);
    assert.equal(catalog.servers[0].env.CTX_KEY, "secret-123");

    // Sync discovered servers + a dotted server name across all 3 harnesses
    const syncRes = syncMcpServers({
      servers: [
        ...catalog.servers,
        {
          name: "io.github.git",
          command: "uvx",
          args: ["mcp-server-git"],
          env: { GIT_TRACE: "0" },
        },
      ],
      targetHarnesses: ["antigravity", "codex", "claude"],
      baseHome: fakeHome,
    });
    assert.equal(syncRes.ok, true);
    assert.deepEqual(syncRes.syncedHarnesses, ["antigravity", "codex", "claude"]);

    const agyAfter = JSON.parse(fs.readFileSync(paths.antigravityMcp, "utf8"));
    assert.equal(agyAfter.mcpServers.context7.command, "npx");
    assert.equal(agyAfter.mcpServers.context7.env.CTX_KEY, "secret-123");
    assert.equal(agyAfter.mcpServers.deepwiki.url, "https://mcp.deepwiki.com/mcp");
    assert.equal(agyAfter.mcpServers["io.github.git"].command, "uvx");

    const claudeAfter = JSON.parse(fs.readFileSync(paths.claudeJson, "utf8"));
    assert.equal(claudeAfter.theme, "dark-daltonized"); // unrelated fields preserved!
    assert.equal(claudeAfter.mcpServers.context7.type, "stdio");
    assert.equal(claudeAfter.mcpServers.deepwiki.type, "http");

    const tomlAfter = fs.readFileSync(paths.codexToml, "utf8");
    assert.ok(tomlAfter.includes("# User Codex config"));
    assert.ok(tomlAfter.includes("multi_agent = true"));
    assert.ok(tomlAfter.includes("[mcp_servers.node_repl]")); // vendor internal preserved!
    const parsedToml = parseCodexMcpToml(tomlAfter);
    assert.equal(parsedToml.get("deepwiki")?.url, "https://mcp.deepwiki.com/mcp");
    assert.equal(parsedToml.get("io.github.git")?.command, "uvx");
    assert.equal(parsedToml.get("io.github.git")?.env.GIT_TRACE, "0");

    // Global rules seeding & 3-way sync
    fs.writeFileSync(paths.codexRules, "# Team Engineering Rules\n- Always run tests.\n", "utf8");
    const sharedRules = ensureSharedGlobalRulesFile(fakeHome);
    assert.ok(fs.readFileSync(sharedRules, "utf8").includes("Team Engineering Rules"));
    fs.writeFileSync(sharedRules, "# Unified Rules v2\n- Zero external deps.\n", "utf8");
    const rulesRes = syncGlobalRulesToHarnesses({ sourceFile: sharedRules, baseHome: fakeHome });
    assert.equal(rulesRes.ok, true);
    assert.equal(fs.readFileSync(paths.antigravityRules, "utf8"), "# Unified Rules v2\n- Zero external deps.\n");
    assert.equal(fs.readFileSync(paths.codexRules, "utf8"), "# Unified Rules v2\n- Zero external deps.\n");
    assert.equal(fs.readFileSync(paths.claudeRules, "utf8"), "# Unified Rules v2\n- Zero external deps.\n");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("UI templates and client scripts contain zero Chinese button/badge strings", () => {
  const root = path.join(__dirname, "..");
  const uiFiles = [
    path.join(root, "media", "agentSessionsSidebar.js"),
    path.join(root, "media", "nexusDashboard.js"),
    path.join(root, "media", "turnRail.js"),
    path.join(root, "src", "ui", "agentSessionsSidebarTemplate.js"),
    path.join(root, "src", "ui", "nexusDashboardTemplate.js"),
    path.join(root, "src", "ui", "turnRailTemplate.js"),
  ];
  for (const fp of uiFiles) {
    new vm.Script(fs.readFileSync(fp, "utf8"), { filename: fp });
    const stripped = fs
      .readFileSync(fp, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const zhHits = stripped.match(/[\u4e00-\u9fff]+/g) || [];
    assert.equal(zhHits.length, 0, `Unexpected Chinese UI text in ${path.basename(fp)}: ${zhHits.join(", ")}`);
  }
});

test("Sci-Fi Telemetry: prettifyModelLabel, normalizeTelemetry, and Codex rollout Wk/Cache/tok-s/Ctx extraction", () => {
  assert.equal(prettifyModelLabel("gemini-4-carbon-high"), "Gemini 4 Carbon High");
  assert.equal(prettifyModelLabel("gpt-6.2-astra"), "GPT-6.2 Astra");
  assert.equal(prettifyModelLabel("claude-fable-5-1"), "Claude Fable 5.1");

  const norm = normalizeTelemetry({
    model: "gemini-4-carbon-high",
    cacheHitPct: 95.14,
    contextUsedPct: 44.8,
    tokensPerSec: 89.62,
    weeklyRemainingPct: 91.2,
  });
  assert.deepEqual(norm, {
    modelLabel: "Gemini 4 Carbon High",
    cacheHitPct: 95.1,
    contextUsedPct: 45,
    tokensPerSec: 89.6,
    weeklyRemainingPct: 91,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-tel-"));
  try {
    const cx = new CodexProvider();
    const rollout = path.join(tmp, "rollout-tel.jsonl");
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: "2026-12-03T01:00:00.000Z",
          type: "event_msg",
          payload: { type: "task_started" },
        }),
        JSON.stringify({
          timestamp: "2026-12-03T01:00:10.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 100000,
                cached_input_tokens: 92000,
                output_tokens: 850,
              },
              model_context_window: 250000,
            },
            rate_limits: { primary: { used_percent: 9.0 } },
          },
        }),
      ].join("\n") + "\n"
    );
    const tel = normalizeTelemetry(cx._extractRolloutTelemetry(rollout, "t1", "gpt-6.2-astra"));
    assert.equal(tel.modelLabel, "GPT-6.2 Astra");
    assert.equal(tel.cacheHitPct, 92);
    assert.equal(tel.contextUsedPct, 40);
    assert.equal(tel.tokensPerSec, 85);
    assert.equal(tel.weeklyRemainingPct, 91);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Multi-Agent Collaboration Graph Engine, Native CoT Enablement, and Standalone Antigravity pbtxt fallback", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-nexus-"));
  try {
    // 1. Test ensureNativeThinkingEnabled on Antigravity config.json, Codex config.toml & Claude settings.json
    fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "config", "config.json"),
      JSON.stringify({ userSettings: { verboseConversationSteps: true } }) + "\n"
    );
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "config.toml"),
      'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "ultra"\n\n[features]\nmemories = true\n\n[desktop]\nconversationDetailMode = "STEPS_PROSE"\n',
      { mode: 0o600 }
    );
    fs.writeFileSync(path.join(fakeHome, ".claude", "settings.json"), '{"agentPushNotifEnabled":true}\n');

    const cotRes = ensureNativeThinkingEnabled(fakeHome);
    assert.deepEqual(cotRes.updated.sort(), ["antigravity", "claude", "codex"]);
    const tomlUpdated = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.ok(tomlUpdated.includes('model_reasoning_summary = "detailed"'));
    assert.ok(tomlUpdated.includes('conversationDetailMode = "STEPS_EXECUTION"'));
    assert.ok(tomlUpdated.includes("concurrent_reasoning_summaries = true"));
    const claudeUpdated = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeUpdated.alwaysThinkingEnabled, true);
    assert.equal(claudeUpdated.showThinkingSummaries, true);
    const agyUpdated = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "config", "config.json"), "utf8"));
    assert.equal(agyUpdated.userSettings.verboseAgentChat, true);
    assert.equal(agyUpdated.userSettings.contextUsageIndicatorEnabled, true);

    // 2. Test Standalone Antigravity .pbtxt fallback when Antigravity.app is closed
    const agy = new AntigravityProvider();
    agy._annotationsDir = path.join(fakeHome, ".gemini", "antigravity", "annotations");
    fs.mkdirSync(agy._annotationsDir, { recursive: true });
    const pbFile = path.join(agy._annotationsDir, "conv-standalone.pbtxt");
    fs.writeFileSync(
      pbFile,
      'last_user_view_time:{seconds:1796230000 nanos:123000}  title:"Old Title"\n',
      "utf8"
    );
    const renRes = agy._updateAnnotationPbtxt("conv-standalone", { title: 'New "Quoted" Title', pinned: true });
    assert.equal(renRes.ok, true);
    const pbAfter = fs.readFileSync(pbFile, "utf8");
    assert.ok(pbAfter.includes('last_user_view_time:{seconds:1796230000 nanos:123000}'));
    assert.ok(pbAfter.includes('title:"New \\"Quoted\\" Title"'));
    assert.ok(pbAfter.includes("pinned:true"));

    const archRes = agy._updateAnnotationPbtxt("conv-standalone", { pinned: false, archived: true });
    assert.equal(archRes.ok, true);
    const pbAfter2 = fs.readFileSync(pbFile, "utf8");
    assert.ok(!pbAfter2.includes("pinned:true"));
    assert.ok(pbAfter2.includes("archived:true"));

    // 3. Test Memory/Rules Discovery, Antigravity JSON-stringified arg unwrapping, and Shared Handoff Artifact detection
    const repoDir = path.join(fakeHome, "collab-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Shared Repo Rules\n- Coordinate specs via docs/SPEC.md\n");
    const specFile = path.join(repoDir, "SPEC.md");
    fs.writeFileSync(specFile, "# Architecture Spec\n");

    const parsedSteps = unwrapJsonArg('[{"title":"Audit modules","status":"done"}]');
    assert.equal(Array.isArray(parsedSteps), true);
    assert.equal(parsedSteps[0].title, "Audit modules");
    assert.equal(unwrapJsonArg('"Inspecting codebase"'), "Inspecting codebase");

    const agyBrainDir = path.join(fakeHome, ".gemini", "antigravity", "brain", "agy-spec-1");
    fs.mkdirSync(path.join(agyBrainDir, ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(path.join(agyBrainDir, "implementation_plan.md"), "# Plan\n- Step 1\n");
    fs.writeFileSync(
      path.join(agyBrainDir, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-03T02:00:00Z",
        tool_calls: [
          {
            name: "update_steps",
            args: { steps: '[{"title":"Build Bento Deck","status":"done"},{"title":"Run review","status":"in_progress"}]' },
          },
          { name: "update_focus", args: { focus: '"Reviewing codebase"' } },
          { name: "write_file", args: { Path: specFile } },
        ],
      }) + "\n"
    );

    const agySpecSession = {
      id: "agy-spec-1",
      harness: "antigravity",
      title: "Draft Architecture Spec",
      projectName: "collab-repo",
      projectPath: repoDir,
      gitRepoRoot: repoDir,
      gitBranch: "main",
      updatedAt: Date.now() - 30000,
      files: [{ name: "SPEC.md", path: specFile, kind: "edited", gitStatus: "M", gitRepoRoot: repoDir }],
    };
    const codexBuilderSession = {
      id: "cx-impl-2",
      harness: "codex",
      title: "Implement Engine from Spec",
      projectName: "collab-repo",
      projectPath: repoDir,
      gitRepoRoot: repoDir,
      gitBranch: "codex/impl",
      isWorktree: true,
      activityState: "running",
      updatedAt: Date.now(),
      files: [{ name: "SPEC.md", path: specFile, kind: "read", gitStatus: "M", gitRepoRoot: repoDir }],
    };

    const mems = discoverMemoryNodes(repoDir, [agySpecSession], fakeHome);
    assert.ok(mems.some((m) => m.title === "AGENTS.md" && m.scope === "workspace"));
    assert.ok(mems.some((m) => m.title === "implementation_plan.md" && m.sub === "Antigravity Brain Spec"));

    const agyMon = buildLiveSessionOrchestration({
      session: agySpecSession,
      workspacePath: repoDir,
      baseHome: fakeHome,
    });
    assert.equal(agyMon.checklist.length, 2);
    assert.equal(agyMon.focusGoal, "Reviewing codebase");

    const collabBoard = buildCrossHarnessBoard({
      sessions: [codexBuilderSession, agySpecSession],
      activeHarness: "codex",
      openSessionKey: "codex:cx-impl-2",
      openSessionSelectedAt: Date.now(),
      filterMode: "cross",
      workspacePath: repoDir,
      baseHome: fakeHome,
    });
    assert.equal(collabBoard.sideChat.sessionId, "cx-impl-2");
    assert.ok(collabBoard.cards.some((c) => c.sessionId === "agy-spec-1"));
    const handoffArt = collabBoard.artifactNodes.find((a) => a.name === "SPEC.md");
    assert.ok(handoffArt, "Shared SPEC.md artifact should exist");
    assert.equal(handoffArt.isHandoff, true, "SPEC.md written by Antigravity & read by Codex must be marked as a Handoff");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Third-Party CLI Deployer & Smart Default Harness Detection", () => {
  const { parseCliArgs, parseJsonc } = require("../scripts/deploy");

  const cliOpts = parseCliArgs(["--cli", "--with-glass", "--sync-mcp", "--ide=cursor"]);
  assert.equal(cliOpts.yes, true);
  assert.equal(cliOpts.mode, "terminal");
  assert.equal(cliOpts.withGlass, true);
  assert.equal(cliOpts.syncMcp, true);
  assert.equal(cliOpts.ide, "cursor");

  const parsedSettings = parseJsonc(`{
    // Developer comment with https://url.inside.comment
    "workbench.colorTheme": "Light+",
    "harnessHub.customFeeds": [
      "https://openai.com/news/rss.xml", /* inline block comment */
    ],
  }`);
  assert.equal(parsedSettings["workbench.colorTheme"], "Light+");
  assert.deepEqual(parsedSettings["harnessHub.customFeeds"], ["https://openai.com/news/rss.xml"]);

  // Verify smart default harness picks the installed harness for third-party devs who only use Claude or Codex
  class StubProvider extends BaseProvider {
    constructor(id, caps) {
      super({ id, name: id });
      this._caps = caps;
    }
    detectCapabilities() {
      return this._caps;
    }
  }
  const regOnlyClaudeCli = new ProviderRegistry([
    new StubProvider("antigravity", { hasExtension: false, hasCli: false, hasDesktopApp: false }),
    new StubProvider("codex", { hasExtension: false, hasCli: false, hasDesktopApp: false }),
    new StubProvider("claude", { hasExtension: false, hasCli: true, hasDesktopApp: false }),
  ]);
  assert.equal(regOnlyClaudeCli.resolveDefaultHarness(null), "claude");
});

test("Orca-inspired IncrementalJsonlIndex, BoundedCoalescer, and Claude helper filtering", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-orca-"));
  try {
    const idx = new IncrementalJsonlIndex(16);
    const logFile = path.join(tmp, "stream.jsonl");
    let parsedLines = 0;

    // 1. Initial write + incomplete trailing line held safely until newline arrives
    fs.writeFileSync(logFile, '{"step":1}\n{"step":2,"partial":');
    let state = idx.scan(
      logFile,
      () => ({ steps: [] }),
      (line, acc) => {
        parsedLines++;
        acc.steps.push(JSON.parse(line).step);
      }
    );
    assert.deepEqual(state.steps, [1]);
    assert.equal(parsedLines, 1);

    // 2. Append completion of step 2 + step 3 -> only newly completed lines are parsed!
    fs.appendFileSync(logFile, 'true}\n{"step":3}\n');
    state = idx.scan(
      logFile,
      () => ({ steps: [] }),
      (line, acc) => {
        parsedLines++;
        acc.steps.push(JSON.parse(line).step);
      }
    );
    assert.deepEqual(state.steps, [1, 2, 3]);
    assert.equal(parsedLines, 3, "Step 1 must NOT be re-parsed on append");

    // 3. Truncation / rewrite resets cleanly from byte 0
    fs.writeFileSync(logFile, '{"step":9}\n');
    state = idx.scan(
      logFile,
      () => ({ steps: [] }),
      (line, acc) => acc.steps.push(JSON.parse(line).step)
    );
    assert.deepEqual(state.steps, [9]);

    // 4. Bounded coalescer flushes within maxWaitMs even under continuous triggers
    let flushes = 0;
    const coal = createBoundedCoalescer(() => flushes++, { debounceMs: 50, maxWaitMs: 90 });
    for (let i = 0; i < 6; i++) {
      coal.trigger(i);
      await new Promise((r) => setTimeout(r, 22));
    }
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(flushes >= 1, "Bounded coalescer must never starve under continuous streaming");

    // 5. ClaudeProvider skips internal auto-title helper transcripts & tracks queue-operation
    const claude = new ClaudeProvider();
    const helperLog = path.join(tmp, "helper.jsonl");
    fs.writeFileSync(
      helperLog,
      JSON.stringify({
        type: "user",
        message: { content: "Name this chat from the user's first request.\n\nFix login bug" },
      }) + "\n"
    );
    assert.equal(claude._extractSessionMeta(helperLog), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Live Session Agent Orchestration Monitor: XML prompt stripping, Left-Sidebar/Side-Chat focus sync, and real subagent parsing", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-session-mon-"));
  try {
    // 1. Strip system XML wrappers and empty "" command noise
    assert.equal(
      cleanUserPrompt(
        "<USER_REQUEST>\nFix topbar layout\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>"
      ),
      "Fix topbar layout"
    );
    assert.equal(cleanUserPrompt("<environment_context><cwd>/tmp</cwd></environment_context>"), "");
    assert.equal(cleanCommandLabel('""'), "");
    assert.equal(cleanCommandLabel("  node test/hub.test.js  "), "node test/hub.test.js");

    // 2. Focus resolution prioritizes current workspace (`projectPath`) & Left Sidebar selection over stale folders
    const wsDir = path.join(fakeHome, "02_AI_Decade_Mastery_Lab");
    const extRepo = path.join(fakeHome, "multi-harness-hub");
    const staleDocs = path.join(fakeHome, "Documents");

    const agyActiveWs = {
      id: "agy-code-harness",
      harness: "antigravity",
      title: "Code Harness",
      projectName: "02_AI_Decade_Mastery_Lab",
      projectPath: wsDir,
      gitRepoRoot: extRepo,
      updatedAt: Date.now() - 60000,
    };
    const codexStaleDoc = {
      id: "cx-old-doc",
      harness: "codex",
      title: "Old Deep Read",
      projectName: "Documents",
      projectPath: staleDocs,
      gitRepoRoot: staleDocs,
      updatedAt: Date.now() - 86400000,
    };

    const resolvedDefault = resolveFocusedSession({
      sessions: [codexStaleDoc, agyActiveWs],
      activeHarness: "antigravity",
      workspacePath: wsDir,
    });
    assert.equal(resolvedDefault.id, "agy-code-harness", "Must match current workspace even when gitRepoRoot differs");

    const resolvedLeftClick = resolveFocusedSession({
      sessions: [agyActiveWs, codexStaleDoc],
      activeHarness: "antigravity",
      openSessionKey: "codex:cx-old-doc",
      openSessionSelectedAt: Date.now(),
      workspacePath: wsDir,
    });
    assert.equal(resolvedLeftClick.id, "cx-old-doc", "Clicking a session in Left Sidebar must sync Center monitor");

    // 3. Parse real Claude parent session + spawned subagent (`subagents/agent-*.meta.json` + `.jsonl`)
    const clProjDir = path.join(fakeHome, "claude-proj");
    const clSubDir = path.join(clProjDir, "sess-1", "subagents");
    fs.mkdirSync(clSubDir, { recursive: true });
    const srcFile = path.join(wsDir, "engine.py");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(srcFile, "print(1)\n");

    const clParentLog = path.join(clProjDir, "sess-1.jsonl");
    fs.writeFileSync(
      clParentLog,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T04:00:00Z",
          message: { content: "Run protocol migration and verify pytest suite" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-03T04:00:05Z",
          message: {
            model: "claude-fable-5-2",
            content: [
              {
                type: "tool_use",
                name: "TodoWrite",
                input: {
                  todos: [
                    { content: "Migrate protocol store", status: "completed" },
                    { content: "Verify full pytest suite", status: "in_progress" },
                  ],
                },
              },
              { type: "tool_use", name: "Edit", input: { file_path: srcFile } },
            ],
          },
        }),
      ].join("\n") + "\n"
    );

    fs.writeFileSync(
      path.join(clSubDir, "agent-sub1.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "Verify pytest suite" })
    );
    fs.writeFileSync(
      path.join(clSubDir, "agent-sub1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T04:00:10Z",
          message: { content: "Run pytest and check regressions" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-03T04:00:40Z",
          message: {
            model: "claude-fable-5-1",
            content: [
              { type: "tool_use", name: "Bash", input: { description: "Run pytest suite" } },
              { type: "text", text: "Done. All 990 tests passed with zero regressions." },
            ],
          },
        }),
      ].join("\n") + "\n"
    );

    const mon = buildLiveSessionOrchestration({
      session: {
        id: "sess-1",
        harness: "claude",
        title: "HMS Lite Architecture",
        projectName: "02_AI_Decade_Mastery_Lab",
        projectPath: wsDir,
        filePath: clParentLog,
        activityState: "running",
        updatedAt: Date.now(),
        files: [{ name: "engine.py", path: srcFile, kind: "edited", gitStatus: "M", gitRepoRoot: wsDir }],
      },
      allSessions: [agyActiveWs],
      workspacePath: wsDir,
      baseHome: fakeHome,
    });

    assert.equal(mon.title, "HMS Lite Architecture");
    assert.equal(mon.checklist.length, 2);
    assert.equal(mon.subagents.length, 1);
    assert.equal(mon.subagents[0].name, "Verify pytest suite");
    assert.ok(mon.subagents[0].report.includes("990 tests passed"));
    assert.equal(mon.touchedFiles[0].name, "engine.py");
    assert.equal(mon.peerSessions.length, 1);
    assert.equal(mon.peerSessions[0].id, "agy-code-harness");
    assert.ok(mon.timeline.some((t) => t.kind === "subagent_started"));
    assert.ok(mon.timeline.some((t) => t.kind === "subagent_report"));

    // 4. Unified Cross-Harness Living Flow Matrix avoids Side Chat duplication and surfaces other vendors + swarms + gutter edges
    fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "# Shared Rules\n- Bilingual comments\n");
    const clGroupSess = {
      id: "sess-1",
      harness: "claude",
      title: "HMS Lite Architecture",
      projectName: "02_AI_Decade_Mastery_Lab",
      projectPath: wsDir,
      filePath: clParentLog,
      updatedAt: Date.now() - 30000,
      files: [{ name: "engine.py", path: srcFile, kind: "edited", gitStatus: "M", gitRepoRoot: wsDir }],
    };
    const agyCurrentSideChat = {
      ...agyActiveWs,
      updatedAt: Date.now(),
      files: [{ name: "engine.py", path: srcFile, kind: "read", gitStatus: "M", gitRepoRoot: wsDir }],
    };

    const board = buildCrossHarnessBoard({
      sessions: [agyCurrentSideChat, clGroupSess, codexStaleDoc],
      activeHarness: "antigravity",
      openSessionKey: "antigravity:agy-code-harness",
      openSessionSelectedAt: Date.now(),
      filterMode: "cross",
      workspacePath: wsDir,
      baseHome: fakeHome,
    });

    assert.equal(board.sideChat.sessionId, "agy-code-harness", "Right Side Chat bridge anchors active session");
    assert.ok(
      !board.cards.some((c) => c.sessionId === "agy-code-harness"),
      "Center cards must NOT duplicate the session already open in Right Side Chat"
    );
    assert.equal(board.cards.length, 2, "Both Claude swarm and Codex session must appear in center matrix");
    assert.ok(board.cards.some((c) => c.harness === "claude" && c.subagents.length === 1));
    assert.ok(board.cards.some((c) => c.harness === "codex"));
    assert.ok(board.memoryNodes.some((m) => m.title === "AGENTS.md"));
    assert.ok(board.artifactNodes.some((a) => a.name === "engine.py" && a.isHandoff === true));
    assert.equal("edges" in board, false, "Retired wire edges payload must not be serialized");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Project-First Unification & Cross-Harness Shared Memory Hub (Session / Code / Markdown Collaboration)", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-proj-first-"));
  try {
    // 1. Setup a real Git repo + a linked Git worktree + 3 vendor projects pointing to them
    const mainRepo = path.join(fakeHome, "ai-mastery-lab");
    const wtDir = path.join(fakeHome, "worktrees", "codex-branch");
    fs.mkdirSync(path.join(mainRepo, ".git", "worktrees", "codex-branch"), { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "worktrees", "codex-branch")}\n`
    );
    assert.equal(resolveMainGitRepoRoot(wtDir), normalizePath(mainRepo));

    const rawProjects = [
      {
        id: "antigravity:p-agy",
        rawId: "p-agy",
        harness: "antigravity",
        name: "AI Mastery Lab",
        path: mainRepo,
        isVirtual: false,
        updatedAt: 200,
        sessions: [{ id: "s-agy", harness: "antigravity", title: "Code Harness", projectPath: mainRepo, updatedAt: 200 }],
      },
      {
        id: "codex:p-cx",
        rawId: "p-cx",
        harness: "codex",
        name: "codex-branch",
        path: wtDir,
        isVirtual: false,
        updatedAt: 300,
        sessions: [{ id: "s-cx", harness: "codex", title: "Optimize Kernel", projectPath: wtDir, updatedAt: 300 }],
      },
      {
        id: "claude:p-cl",
        rawId: "p-cl",
        harness: "claude",
        name: "ai-mastery-lab",
        path: mainRepo,
        isVirtual: false,
        updatedAt: 250,
        sessions: [{ id: "s-cl", harness: "claude", title: "Architecture Spec", projectPath: mainRepo, updatedAt: 250 }],
      },
    ];

    const unified = unifyProjectsByWorkspace(rawProjects);
    assert.equal(unified.length, 1, "All 3 vendors + linked worktree must merge into 1 top-level Project");
    assert.equal(unified[0].name, "AI Mastery Lab");
    assert.equal(unified[0].path, normalizePath(mainRepo));
    assert.equal(unified[0].sessions.length, 3);
    assert.deepEqual([...unified[0].harnesses].sort(), ["antigravity", "claude", "codex"]);
    assert.equal(unified[0].backingProjects.length, 3);

    // 2. Test Shared Memory synthesis, pinned note preservation, Claude memory mirroring & Markdown/Code/Session collaboration
    fs.writeFileSync(path.join(mainRepo, "AGENTS.md"), "# Bilingual Rule\n- Use Chinese + English comments.\n");
    fs.writeFileSync(path.join(mainRepo, "CLAUDE.md"), "# Architecture Rule\n- Keep zero external dependencies.\n");
    const proposalMd = path.join(mainRepo, "PROPOSAL.md");
    fs.writeFileSync(proposalMd, "# Multi-Agent Proposal\nImplement unified project memory across all 3 harnesses.\n");
    const codePy = path.join(mainRepo, "attention.py");
    fs.writeFileSync(codePy, "def scaled_dot_product(q, k, v):\n    return q @ k.T\n");

    const claudeSlug = normalizePath(mainRepo).replace(/[^a-zA-Z0-9]/g, "-");
    const claudeMemDir = path.join(fakeHome, ".claude", "projects", claudeSlug, "memory");
    fs.mkdirSync(claudeMemDir, { recursive: true });
    fs.writeFileSync(path.join(claudeMemDir, "MEMORY.md"), "Prefer FP32 accumulation before Softmax.\n");

    const sync1 = syncProjectSharedMemory({
      projectPath: mainRepo,
      projectName: "AI Mastery Lab",
      projectSessions: unified[0].sessions,
      baseHome: fakeHome,
    });
    assert.ok(fs.existsSync(sync1.memoryFile));
    assert.ok(fs.existsSync(path.join(claudeMemDir, "hub-shared-project-memory.md")));

    // User pins custom notes in SHARED_MEMORY.md -> must survive subsequent auto-syncs!
    const editedMem = fs
      .readFileSync(sync1.memoryFile, "utf8")
      .replace(
        /<!-- Add permanent[\s\S]*?-->/,
        "- Pinned Decision: Tensor shape flow comments are mandatory."
      );
    require("../src/core/fileStore").atomicWriteTextSync(sync1.memoryFile, editedMem);

    // Launch `continue` on Markdown file (`PROPOSAL.md`) with Codex
    const mdCollab = await buildCollaborativeActionPayload({
      intent: "continue",
      targetKind: "file",
      projectPath: mainRepo,
      projectName: "AI Mastery Lab",
      projectSessions: unified[0].sessions,
      targetFilePath: proposalMd,
      targetHarness: "codex",
      userNote: "Implement Section 1 first",
      baseHome: fakeHome,
    });
    assert.equal(mdCollab.allowWorkspaceWrite, true);
    assert.ok(mdCollab.sessionTitle.includes("Continue · PROPOSAL.md"));
    assert.ok(mdCollab.prompt.includes("Pinned Decision: Tensor shape flow comments are mandatory."));
    assert.ok(mdCollab.prompt.includes("Bilingual Rule"));
    assert.ok(mdCollab.prompt.includes("Architecture Rule"));
    assert.ok(mdCollab.prompt.includes("Prefer FP32 accumulation before Softmax."));
    assert.ok(mdCollab.prompt.includes("Multi-Agent Proposal"));
    assert.ok(mdCollab.prompt.includes("Implement Section 1 first"));

    // Launch `analyze` on Python code file (`attention.py`) with Claude
    const pyAnalyze = await buildCollaborativeActionPayload({
      intent: "analyze",
      targetKind: "file",
      projectPath: mainRepo,
      projectName: "AI Mastery Lab",
      projectSessions: unified[0].sessions,
      targetFilePath: codePy,
      targetHarness: "claude",
      baseHome: fakeHome,
    });
    assert.equal(pyAnalyze.allowWorkspaceWrite, false);
    assert.ok(pyAnalyze.prompt.includes("scaled_dot_product"));

    const ledger = readProjectCoordinationLedger(mainRepo, "AI Mastery Lab", fakeHome);
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].intent, "analyze");
    assert.equal(ledger[1].intent, "continue");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Universal Project Rename: ws:* Codex buckets, Claude projects & multi-vendor cascade", async () => {
  const { createProject, createSession } = require("../src/core/sessionRecords");
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-proj-rename-"));
  try {
    const docsDir = path.join(fakeHome, "Projects", "Documents");
    const claudeOnlyDir = path.join(fakeHome, "ClaudeWorkspace");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(claudeOnlyDir, { recursive: true });

    const agyProjDir = path.join(fakeHome, "agy-projects");
    fs.mkdirSync(agyProjDir, { recursive: true });
    const agyJsonPath = path.join(agyProjDir, "agy-doc-1.json");
    fs.writeFileSync(
      agyJsonPath,
      JSON.stringify({
        id: "agy-doc-1",
        name: "Documents",
        projectResources: {
          resources: [{ folderUri: `file://${normalizePath(docsDir)}` }],
        },
      }),
      "utf8"
    );

    const claudeSlug = normalizePath(docsDir).replace(/[^a-zA-Z0-9]/g, "-");
    const claudeMemDir = path.join(fakeHome, ".claude", "projects", claudeSlug, "memory");
    fs.mkdirSync(claudeMemDir, { recursive: true });

    // Pre-create SHARED_MEMORY.md with a pinned architectural note
    const memInit = syncProjectSharedMemory({
      projectPath: docsDir,
      projectName: "Documents",
      projectSessions: [],
      baseHome: fakeHome,
    });
    fs.writeFileSync(
      memInit.memoryFile,
      fs
        .readFileSync(memInit.memoryFile, "utf8")
        .replace(/<!-- Add permanent[\s\S]*?-->/, "- Keep latency under 50ms."),
      "utf8"
    );

    const agy = new AntigravityProvider();
    agy._projectsDir = agyProjDir;
    agy.readStorage = () => {
      const pObj = JSON.parse(fs.readFileSync(agyJsonPath, "utf8"));
      const p = createProject({
        harness: "antigravity",
        rawId: "ws:" + normalizePath(docsDir),
        name: "",
        path: docsDir,
        updatedAt: 1000,
      });
      const s = createSession({
        id: "agy-s1",
        harness: "antigravity",
        title: "Draft Spec",
        project: p,
        folderPath: docsDir,
        updatedAt: 1000,
      });
      p.sessions.push(s);
      return { projects: [p], sessions: [s], _nativeName: pObj.name };
    };

    const codexRpcCalls = [];
    const cdx = new CodexProvider();
    cdx._stateDb = path.join(fakeHome, "nonexistent.sqlite");
    cdx._globalStatePath = path.join(fakeHome, "nonexistent-gs.json");
    cdx._rpc = async (_vsc, method, params) => {
      codexRpcCalls.push({ method, params });
      return { ok: true, data: { project: { id: "cdx-promoted-1", name: params.name } } };
    };
    cdx.readStorage = () => {
      const p = createProject({
        harness: "codex",
        rawId: `ws:${normalizePath(docsDir)}`,
        name: "Documents",
        path: docsDir,
        updatedAt: 2000,
      });
      const s = createSession({
        id: "cdx-thread-99",
        harness: "codex",
        title: "Deep Research",
        project: p,
        folderPath: docsDir,
        updatedAt: 2000,
      });
      p.sessions.push(s);
      return { projects: [p], sessions: [s] };
    };

    const cld = new ClaudeProvider();
    cld.readStorage = () => {
      const p = createProject({
        harness: "claude",
        rawId: "-Users-fake-ClaudeWorkspace",
        name: "ClaudeWorkspace",
        path: claudeOnlyDir,
        updatedAt: 1500,
      });
      const s = createSession({
        id: "cld-s1",
        harness: "claude",
        title: "Refactor Hook",
        project: p,
        folderPath: claudeOnlyDir,
        updatedAt: 1500,
      });
      p.sessions.push(s);
      return { projects: [p], sessions: [s] };
    };

    const reg = new ProviderRegistry([agy, cdx, cld], { baseHome: fakeHome });
    const before = reg.loadAll({});
    assert.equal(before.projects.length, 2);
    assert.ok(before.projects.every((p) => p.canRename === true), "Every real project must be renameable");

    const docsProj = before.projects.find((p) => p.path === normalizePath(docsDir));
    const renameRes = await reg.renameProject(null, {
      projectId: docsProj.id,
      harness: docsProj.harness,
      rawId: docsProj.rawId,
      projectPath: docsProj.path,
      oldName: docsProj.name,
      backingProjects: docsProj.backingProjects,
      newName: "AI Intelligence Hub",
    });
    assert.equal(renameRes.ok, true);

    // 1. Codex `ws:*` bucket was promoted via `project/import` with its thread attached
    assert.equal(codexRpcCalls.length, 1);
    assert.equal(codexRpcCalls[0].method, "project/import");
    assert.equal(codexRpcCalls[0].params.name, "AI Intelligence Hub");
    assert.deepEqual(codexRpcCalls[0].params.threads, ["cdx-thread-99"]);

    // 2. Antigravity matching folder config JSON cascaded automatically even from a `ws:*` backing
    assert.equal(JSON.parse(fs.readFileSync(agyJsonPath, "utf8")).name, "AI Intelligence Hub");

    // 3. Shared Memory & Claude mirrored memory cascaded while preserving user pinned notes
    const updatedMem = fs.readFileSync(memInit.memoryFile, "utf8");
    assert.ok(updatedMem.includes("# Project Shared Memory · AI Intelligence Hub"));
    assert.ok(updatedMem.includes("- Keep latency under 50ms."));
    const mirroredClaude = fs.readFileSync(path.join(claudeMemDir, "hub-shared-project-memory.md"), "utf8");
    assert.ok(mirroredClaude.includes("AI Intelligence Hub"));

    // 4. Reloaded project AND all child sessions across harnesses cascaded to the new projectName
    const after = reg.loadAll({});
    const renamedProj = after.projects.find((p) => p.path === normalizePath(docsDir));
    assert.equal(renamedProj.name, "AI Intelligence Hub");
    assert.ok(renamedProj.sessions.every((s) => s.projectName === "AI Intelligence Hub"));
    assert.ok(
      after.sessions
        .filter((s) => s.projectId === renamedProj.id)
        .every((s) => s.projectName === "AI Intelligence Hub")
    );

    // 5. Pure Claude Code project also renames cleanly and cascades to its sessions
    const cldProj = after.projects.find((p) => p.path === normalizePath(claudeOnlyDir));
    const cldRename = await reg.renameProject(null, {
      projectId: cldProj.id,
      harness: cldProj.harness,
      rawId: cldProj.rawId,
      projectPath: cldProj.path,
      oldName: cldProj.name,
      backingProjects: cldProj.backingProjects,
      newName: "HMS Core Architecture",
    });
    assert.equal(cldRename.ok, true);
    const after2 = reg.loadAll({});
    const cldAfter = after2.projects.find((p) => p.path === normalizePath(claudeOnlyDir));
    assert.equal(cldAfter.name, "HMS Core Architecture");
    assert.equal(cldAfter.sessions[0].projectName, "HMS Core Architecture");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Persistent Single-Session Paper Deep-Read: coordinator, legacy adoption, Antigravity/Codex/Claude reuse & PDF routing", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-deepread-single-"));
  const agy = new AntigravityProvider();
  const cdx = new CodexProvider();
  const cld = new ClaudeProvider();
  try {
    // 1. Paper file classification (`isPaperDocumentPath`) & legacy paper-thread adoption (`resolveDeepReadSessionId`)
    assert.equal(isPaperDocumentPath("/Users/demo/Downloads/2510.03215v2.pdf"), true);
    assert.equal(isPaperDocumentPath("/Users/demo/papers/attention-mechanism.md"), true);
    assert.equal(isPaperDocumentPath("/Users/demo/paper.tex"), true);
    assert.equal(isPaperDocumentPath("/Users/demo/repo/README.md"), false);
    assert.equal(isPaperDocumentPath("/Users/demo/repo/AGENTS.md"), false);
    assert.equal(isPaperDocumentPath("/Users/demo/repo/src/index.js"), false);

    assert.equal(
      resolveDeepReadSessionId(
        [
          { id: "old-1", title: "精读：Anthropic cryptography breakthrough", updatedAt: 100 },
          { id: "old-2", title: "带我读懂这篇论文", updatedAt: 250 },
        ],
        "",
        DEEP_READ_SESSION_TITLE
      ),
      "old-2"
    );
    // Exact canonical title wins over legacy fallback even if legacy was touched slightly later
    assert.equal(
      resolveDeepReadSessionId(
        [
          { id: "canon-1", title: DEEP_READ_SESSION_TITLE, updatedAt: 200 },
          { id: "old-2", title: "带我读懂这篇论文", updatedAt: 250 },
        ],
        "",
        DEEP_READ_SESSION_TITLE
      ),
      "canon-1"
    );

    // 2. Local PDF / paper `analyze` & `deepRead` payloads lock onto `DEEP_READ_SESSION_TITLE`
    const pdfPath = path.join(fakeHome, "2510.03215v2.pdf");
    fs.writeFileSync(pdfPath, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
    const paperPayload = await buildCollaborativeActionPayload({
      intent: "analyze",
      targetKind: "file",
      projectPath: fakeHome,
      projectName: "Frontier Info",
      targetFilePath: pdfPath,
      targetHarness: "codex",
      baseHome: fakeHome,
    });
    assert.equal(paperPayload.isPaperRead, true);
    assert.equal(paperPayload.sessionTitle, DEEP_READ_SESSION_TITLE);
    assert.equal(paperPayload.allowWorkspaceWrite, false);
    assert.ok(paperPayload.prompt.includes("2510.03215v2.pdf"));

    // 3. Coordinator preserves `savedId` synchronously AND via `hasSessionOnDisk` before SQLite summary flush
    const backingStore = {};
    const slowAsyncStore = {
      get: (k) => backingStore[k] || "",
      set: (k, v) =>
        new Promise((r) =>
          setTimeout(() => {
            backingStore[k] = v;
            r();
          }, 80)
        ),
    };
    const coord = createPersistentSessionCoordinator(slowAsyncStore, DEEP_READ_SESSION_TITLE);

    agy._rootDir = path.join(fakeHome, ".gemini", "antigravity");
    agy._brainDir = path.join(agy._rootDir, "brain");
    agy._cliBrainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    agy._annotationsDir = path.join(agy._rootDir, "annotations");
    agy._dbPath = path.join(agy._rootDir, "conversation_summaries.db");
    fs.mkdirSync(path.join(agy._brainDir, "agy-paper-session-1"), { recursive: true });
    agy.readStorage = () => ({ projects: [], sessions: [] }); // Simulate summary DB not flushed yet!

    const reg = new ProviderRegistry([agy, cdx, cld]);
    coord.saveSessionId("antigravity", "agy-paper-session-1");
    // Must immediately return `agy-paper-session-1` without waiting 80ms and without dropping due to empty `readStorage`
    assert.equal(coord.resolveSessionId(reg, "antigravity"), "agy-paper-session-1");

    // 4. Antigravity repeated Deep-Reads: 1st creates & locks `.pbtxt`, 2nd & 3rd strictly call `openConversation` (zero `startNewConversation`)
    const agyCommands = [];
    agy._sleep = async () => {};
    let createdDirTriggered = false;
    const mockVscodeAgy = {
      Uri: { file: (p) => ({ toString: () => `file://${p}` }) },
      extensions: {
        getExtension: () => ({ isActive: true, activate: async () => {} }),
      },
      commands: {
        executeCommand: async (cmd, ...args) => {
          agyCommands.push({ cmd, args });
          if (cmd === "antigravity.startNewConversation" && !createdDirTriggered) {
            createdDirTriggered = true;
            fs.mkdirSync(path.join(agy._brainDir, "agy-created-uuid-99"), { recursive: true });
          }
        },
      },
    };

    const freshCoord = createPersistentSessionCoordinator(null, DEEP_READ_SESSION_TITLE);
    for (let i = 1; i <= 3; i++) {
      const sid = freshCoord.resolveSessionId(reg, "antigravity");
      const res = await agy.sendPromptInExtension(mockVscodeAgy, {
        prompt: `精读论文 #${i}`,
        sessionId: sid,
        deepReadTitle: DEEP_READ_SESSION_TITLE,
        onSessionCreated: (cid) => freshCoord.saveSessionId("antigravity", cid),
      });
      assert.equal(res.ok, true);
      if (res.sessionId) freshCoord.saveSessionId("antigravity", res.sessionId);
      if (i === 1) {
        assert.equal(res.reused, false);
        assert.equal(res.sessionId, "agy-created-uuid-99");
      } else {
        assert.equal(res.reused, true);
        assert.equal(res.sessionId, "agy-created-uuid-99");
      }
    }
    assert.equal(
      agyCommands.filter((c) => c.cmd === "antigravity.startNewConversation").length,
      1,
      "Antigravity must ONLY call startNewConversation once across 3 paper deep-reads"
    );
    assert.equal(
      agyCommands.filter((c) => c.cmd === "antigravity.openConversation").length,
      2,
      "Subsequent paper deep-reads must reuse the exact same conversation via openConversation"
    );
    const pbtxtContent = fs.readFileSync(
      path.join(agy._annotationsDir, "agy-created-uuid-99.pbtxt"),
      "utf8"
    );
    assert.ok(pbtxtContent.includes(`title:"${DEEP_READ_SESSION_TITLE}"`));

    // 5. Claude Code: when `.jsonl` exists on disk, CLI busy/lock falls back to `claude-vscode.editor.open(sessionId, ...)` instead of creating a new session
    cld._projectsRoot = path.join(fakeHome, ".claude", "projects");
    const cldProjSub = path.join(cld._projectsRoot, "-Users-demo-papers");
    fs.mkdirSync(cldProjSub, { recursive: true });
    fs.writeFileSync(path.join(cldProjSub, "cld-paper-1.jsonl"), '{"type":"user"}\n', "utf8");
    assert.equal(cld.hasSessionOnDisk("cld-paper-1"), true);

    const cldCmds = [];
    cld.resolveCliBinary = () => "/fake/claude";
    const cldPrintCalls = [];
    cld._runClaudePrintTurn = async (_cli, opts) => {
      cldPrintCalls.push(opts);
      return { ok: false, error: "Session locked by active IDE tab" };
    };
    const mockVscodeCld = {
      extensions: { getExtension: () => ({ isActive: true, activate: async () => {} }) },
      workspace: { getConfiguration: () => ({ get: () => "sidebar", update: async () => {} }) },
      commands: {
        executeCommand: async (cmd, ...args) => {
          cldCmds.push({ cmd, args });
        },
      },
    };
    const cldRes = await cld.sendPromptInExtension(mockVscodeCld, {
      prompt: "精读第二篇论文",
      sessionId: "cld-paper-1",
      deepReadTitle: DEEP_READ_SESSION_TITLE,
    });
    assert.equal(cldRes.ok, true);
    assert.equal(cldRes.reused, true);
    assert.equal(cldRes.sessionId, "cld-paper-1");
    assert.equal(cldPrintCalls.length, 1, "Must NOT retry with empty sessionId when .jsonl exists on disk");
    assert.ok(cldCmds.some((c) => c.cmd === "claude-vscode.editor.open" && c.args[0] === "cld-paper-1"));

    // 6. Codex `launchInExtension` & source guard: zero `chatgpt.newChat` calls inside `sendPromptInExtension`
    const codexSrc = fs.readFileSync(
      path.join(__dirname, "..", "src", "providers", "codexProvider.js"),
      "utf8"
    );
    const sendFnStart = codexSrc.indexOf("async sendPromptInExtension(");
    const sendFnEnd = codexSrc.indexOf("_rpc(vscodeApi,", sendFnStart);
    const sendFnCodeOnly = codexSrc
      .slice(sendFnStart, sendFnEnd)
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(
      /\bisNew\s*:\s*true\b/.test(sendFnCodeOnly),
      false,
      "Codex sendPromptInExtension must NEVER invoke isNew: true (chatgpt.newChat)"
    );
  } finally {
    agy.dispose();
    cdx.dispose();
    cld.dispose();
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Zero-Bleed Floating Popovers: opaque theme tokens & solid Webview popover/capsule variables", () => {
  const root = path.join(__dirname, "..");
  const glassSettings = JSON.parse(
    fs.readFileSync(path.join(root, "themes", "settings.glass.json"), "utf8")
  );
  const colorCustomizations = glassSettings["workbench.colorCustomizations"] || {};
  const requiredSolidKeys = [
    "editor.background",
    "sideBar.background",
    "input.background",
    "dropdown.background",
    "dropdown.listBackground",
    "editorWidget.background",
    "editorHoverWidget.background",
    "editorSuggestWidget.background",
    "menu.background",
    "quickInput.background",
    "notifications.background",
    "inlineChat.background",
    "breadcrumbPicker.background",
    "editorStickyScroll.background",
    "sideBarStickyScroll.background",
  ];
  for (const [themeScope, palette] of Object.entries(colorCustomizations)) {
    for (const key of requiredSolidKeys) {
      const val = String(palette[key] || "");
      assert.match(
        val,
        /^#[0-9a-fA-F]{6}$/,
        `${themeScope} -> "${key}" must be a 100% opaque 6-digit hex color to prevent transparent webview dropdowns/popovers (got "${val}")`
      );
    }
  }

  const webviewCss = fs.readFileSync(path.join(root, "media", "agentSessionsSidebar.css"), "utf8");
  for (const m of webviewCss.matchAll(/--hub-(?:menu|action)-bg\s*:\s*([^;]+);/g)) {
    assert.match(
      m[1].trim(),
      /^#[0-9a-fA-F]{6}$/,
      `agentSessionsSidebar.css floating token must be solid 6-digit hex (got "${m[1].trim()}")`
    );
  }

  const welcomeCss = fs.readFileSync(path.join(root, "media", "nexusDashboard.css"), "utf8");
  for (const m of welcomeCss.matchAll(/--ed-(?:popover|action|topbar)-bg\s*:\s*([^;]+);/g)) {
    assert.match(
      m[1].trim(),
      /^#[0-9a-fA-F]{6}$/,
      `nexusDashboard.css floating token must be solid 6-digit hex (got "${m[1].trim()}")`
    );
  }

  const glassCss = fs.readFileSync(path.join(root, "themes", "glass.css"), "utf8");
  assert.ok(glassCss.includes(".editor-instance > .monaco-editor"));
  assert.ok(glassCss.includes(".monaco-select-box-dropdown-container"));
});

test("End-to-End Real CRUD & Writer-Lock Verification across Codex, Antigravity, Claude & Project Removal", async () => {
  const { spawn } = require("node:child_process");
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-real-crud-"));
  let lockHolder = null;

  try {
    const wsFolder = path.join(fakeHome, "Frontier-Workspace");
    fs.mkdirSync(wsFolder, { recursive: true });

    // 1. Real Codex binary writer-lock test (`already has an active writer` / `Error: failed to delete session`)
    const cdx = new CodexProvider();
    cdx._rootDir = path.join(fakeHome, ".codex");
    cdx._stateDb = path.join(cdx._rootDir, "state_5.sqlite");
    cdx._legacyDb = path.join(cdx._rootDir, "sqlite", "codex.db");
    cdx._indexPath = path.join(cdx._rootDir, "session_index.jsonl");
    cdx._globalStatePath = path.join(cdx._rootDir, ".codex-global-state.json");
    fs.mkdirSync(cdx._rootDir, { recursive: true });

    const realCodexBin = cdx.resolveCliBinary();
    if (realCodexBin) {
      const { DatabaseSync } = require("node:sqlite");
      const env = { ...process.env, CODEX_HOME: cdx._rootDir };
      lockHolder = spawn(realCodexBin, ["app-server"], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      let rpcSeq = 1;
      const sendHolderRpc = (method, params) =>
        new Promise((resolve, reject) => {
          const id = rpcSeq++;
          let buf = "";
          const onData = (chunk) => {
            buf += chunk.toString("utf8");
            let nl;
            while ((nl = buf.indexOf("\n")) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              try {
                const msg = JSON.parse(line);
                if (msg.id === id) {
                  clearTimeout(timer);
                  lockHolder.stdout.off("data", onData);
                  resolve(msg);
                  return;
                }
              } catch {}
            }
          };
          const timer = setTimeout(() => {
            lockHolder.stdout.off("data", onData);
            reject(new Error(`Timeout waiting for ${method}`));
          }, 8000);
          lockHolder.stdout.on("data", onData);
          lockHolder.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });

      // Let real `codex app-server` initialize and run its native SQLx migrations on `state_5.sqlite`
      await sendHolderRpc("initialize", {
        clientInfo: { name: "vscode-sidechat-sim", version: "1.0" },
        capabilities: { experimentalApi: true },
      });
      lockHolder.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
      await sendHolderRpc("thread/list", { limit: 1 });

      const sessDir = path.join(cdx._rootDir, "sessions", "2026", "12", "03");
      fs.mkdirSync(sessDir, { recursive: true });
      const tid1 = "01a23265-1111-7663-b4ea-0765e664085d";
      const tid2 = "01a23265-2222-7663-b4ea-0765e664085d";
      const rp1 = path.join(sessDir, `rollout-2026-12-03T12-00-00-${tid1}.jsonl`);
      const rp2 = path.join(sessDir, `rollout-2026-12-03T12-01-00-${tid2}.jsonl`);
      const mkRollout = (tid) =>
        [
          JSON.stringify({
            timestamp: "2026-12-03T12:00:00.000Z",
            type: "session_meta",
            payload: { id: tid, timestamp: "2026-12-03T12:00:00.000Z", cwd: wsFolder, originator: "codex_vscode", cli_version: "0.173.0", source: "vscode" },
          }),
          JSON.stringify({
            timestamp: "2026-12-03T12:00:01.000Z",
            type: "event_msg",
            payload: { type: "user_message", message: "Test real lock" },
          }),
        ].join("\n") + "\n";
      fs.writeFileSync(rp1, mkRollout(tid1));
      fs.writeFileSync(rp2, mkRollout(tid2));

      const cdb = new DatabaseSync(cdx._stateDb);
      const ins = cdb.prepare(
        "INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, archived, updated_at_ms, recency_at_ms) VALUES (?, ?, 1796300000, 1796300010, 'vscode', 'openai', ?, ?, 'read-only', 'never', 120, 1, 0, 1796300010000, 1796300010000)"
      );
      ins.run(tid1, rp1, wsFolder, "Thread One");
      ins.run(tid2, rp2, wsFolder, "Thread Two");
      cdb.close();

      // Acquire active writer locks on BOTH `tid1` and `tid2` via real `thread/resume` (simulating Side Chat open!)
      const r1 = await sendHolderRpc("thread/resume", { threadId: tid1 });
      const r2 = await sendHolderRpc("thread/resume", { threadId: tid2 });
      assert.ok(!r1.error && !r2.error, "Expected lockHolder to resume and lock both real threads");

      // Force `CODEX_HOME` for child RPC/CLI calls inside `cdx` during this test
      const prevCodexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = cdx._rootDir;
      try {
        const beforeSnap = cdx.readStorage({ limit: 20 });
        assert.equal(beforeSnap.sessions.length, 2);
        assert.equal(beforeSnap.sessions[0].canPin, true);

        const pinRes = await cdx.togglePinSession(null, { sessionId: tid1, pinned: true });
        assert.equal(pinRes.ok, true);
        assert.equal(cdx.readStorage({ limit: 20 }).sessions.find((s) => s.id === tid1).pinned, true);

        const renRes = await cdx.renameSession(null, { sessionId: tid1, newTitle: "Locked Rename OK" });
        assert.equal(renRes.ok, true);
        assert.equal(cdx.readStorage({ limit: 20 }).sessions.find((s) => s.id === tid1).title, "Locked Rename OK");

        // Archive `tid1` while `lockHolder` holds its active writer lock!
        const archRes = await cdx.archiveSession(null, { sessionId: tid1 });
        assert.equal(archRes.ok, true, `Expected archive while locked to succeed, got: ${JSON.stringify(archRes)}`);
        assert.equal(
          cdx.readStorage({ limit: 20 }).sessions.some((s) => s.id === tid1),
          false,
          "Archived locked Codex thread must disappear from active sessions"
        );

        // Delete `tid2` while `lockHolder` holds its active writer lock!
        const delRes = await cdx.deleteSession(fixtureTrash(fakeHome), { sessionId: tid2 });
        assert.equal(delRes.ok, true, `Expected delete while locked to succeed, got: ${JSON.stringify(delRes)}`);
        assert.equal(
          cdx.readStorage({ limit: 20 }).sessions.some((s) => s.id === tid2),
          false,
          "Deleted locked Codex thread must be completely removed"
        );
      } finally {
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
      }
    }

    // 2. Antigravity offline/disconnected full CRUD (`rename`, `pin`, `archive`, `delete`) + child subagent cleanup
    const agy = new AntigravityProvider();
    agy._rootDir = path.join(fakeHome, ".gemini", "antigravity");
    agy._dbPath = path.join(agy._rootDir, "conversation_summaries.db");
    agy._annotationsDir = path.join(agy._rootDir, "annotations");
    agy._brainDir = path.join(agy._rootDir, "brain");
    agy._cliBrainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    agy._projectsDir = path.join(fakeHome, ".gemini", "config", "projects");
    agy.resolveCliBinary = () => ""; // Simulate standalone offline without LS or CLI
    fs.mkdirSync(path.join(agy._brainDir, "agy-c1", ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(
      path.join(agy._brainDir, "agy-c1", ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ source: "USER", content: "<USER_REQUEST>Hello AGY</USER_REQUEST>" }) + "\n"
    );
    const { DatabaseSync } = require("node:sqlite");
    const agyDb = new DatabaseSync(agy._dbPath);
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 1,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        not_fully_idle INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, content);
    `);
    agyDb
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?)"
      )
      .run("agy-c1", "Initial AGY", new Date().toISOString(), JSON.stringify([`file://${wsFolder}`]));
    agyDb.close();

    assert.equal((await agy.renameSession(null, { sessionId: "agy-c1", newTitle: "AGY Renamed" })).ok, true);
    assert.equal((await agy.togglePinSession(null, { sessionId: "agy-c1", pinned: true })).ok, true);
    assert.equal(agy.readStorage({ limit: 10 }).sessions[0].pinned, true);
    assert.equal((await agy.deleteSession(fixtureTrash(fakeHome), { sessionId: "agy-c1" })).ok, true);
    assert.equal(agy.readStorage({ limit: 10 }).sessions.length, 0);

    // 3. Claude Code full CRUD (`rename`, `pin`, `archive`, `delete`) + unified `ws:*` project removal without resurrection
    const cld = new ClaudeProvider();
    cld._projectsRoot = path.join(fakeHome, ".claude", "projects");
    cld._annotationsPath = path.join(fakeHome, ".multi-harness-hub", "claude-annotations.json");
    const cldDir = path.join(cld._projectsRoot, "-Frontier-Workspace");
    fs.mkdirSync(cldDir, { recursive: true });
    const cldS1 = path.join(cldDir, "cld-s1.jsonl");
    const cldS2 = path.join(cldDir, "cld-s2.jsonl");
    const sampleLine =
      JSON.stringify({ type: "user", cwd: wsFolder, timestamp: new Date().toISOString(), message: { content: "Task A" } }) + "\n";
    fs.writeFileSync(cldS1, sampleLine);
    fs.writeFileSync(cldS2, sampleLine);

    assert.equal((await cld.togglePinSession(null, { sessionId: "cld-s1", pinned: true })).ok, true);
    assert.equal(cld.readStorage({ limit: 10 }).sessions.find((s) => s.id === "cld-s1").pinned, true);
    assert.equal((await cld.archiveSession(null, { sessionId: "cld-s1" })).ok, true);
    assert.equal(cld.readStorage({ limit: 10 }).sessions.some((s) => s.id === "cld-s1"), false);

    // Unified Registry `deleteProject` with `sessionAction: "delete"` removes remaining sessions & prevents `ws:*` resurrection!
    const reg = new ProviderRegistry([agy, cdx, cld], { baseHome: fakeHome });
    const loaded = reg.loadAll({});
    const targetProj = loaded.projects.find((p) => p.path === normalizePath(wsFolder));
    assert.ok(targetProj, "Expected Frontier-Workspace project before deletion");
    assert.equal(targetProj.canDeleteProject, true);

    const projDelRes = await reg.deleteProject(fixtureTrash(fakeHome), {
      projectId: targetProj.id,
      projectPath: targetProj.path,
      backingProjects: targetProj.backingProjects,
      sessionAction: "delete",
    });
    assert.equal(projDelRes.ok, true);
    assert.equal(
      reg.loadAll({}).projects.some((p) => p.path === normalizePath(wsFolder)),
      false,
      "Deleted project must NOT resurrect as a ws:* bucket after reload"
    );
    assert.equal(fs.existsSync(wsFolder), true, "Local source code folder must NEVER be deleted");
  } finally {
    if (lockHolder) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        lockHolder.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          lockHolder.kill("SIGTERM");
        } catch {
          resolve();
        }
      });
    }
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
});

test("Codex retains ambiguity across overlapping mounts and accepts a foreground navigation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-native-focus-"));
  try {
    const provider = new CodexProvider();
    provider._stateDb = path.join(dir, "unused.sqlite");
    const log = path.join(dir, "Codex.log");
    const sample = () => provider.detectFocusedSession({ codexLogPath: log, validSessionIds: ["a", "b", "c"] });
    const emit = (time, event) => fs.appendFileSync(log, `2026-12-10T10:00:${time}Z [info] ${event}\n`);
    const mount = (time, id, active) => emit(time, `thread_stream_view_activity_changed active=${active} conversationId=${id}`);
    const unknown = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    assert.deepEqual(sample(), unknown);
    emit("00.000", "Activating Codex extension");
    assert.deepEqual(sample(), unknown);
    mount("01.000", "a", true);
    assert.equal(sample().sessionId, "a");
    mount("02.000", "b", true);
    assert.deepEqual(sample(), { ...unknown, mountedSessionIds: ["a", "b"] });
    emit("02.200", "name=thread_navigation outcome=success timingQuality=foreground destination_view_entered wallDurationMs=220");
    assert.equal(sample().sessionId, "b");
    mount("03.000", "b", false);
    assert.deepEqual(sample(), unknown);
    emit("04.000", "maybe_resume_success conversationId=a documentVisibilityState=visible vmEvent=thread_resumed");
    assert.deepEqual(sample(), unknown);
    emit("05.000", "app_server_restart_recovery_done currentConversationId=c");
    assert.equal(sample().sessionId, "c");
    emit("06.000", "initialSurface=home");
    assert.equal(sample().isHomeScreen, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Global activity cannot identify the current native Side Chat in any harness", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-focus-"));
  try {
    // Global annotations may describe a different window.
    const agy = new AntigravityProvider();
    agy._annotationsDir = path.join(fakeHome, "agy-ann");
    fs.mkdirSync(agy._annotationsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agy._annotationsDir, "conv-older.pbtxt"),
      'title:"Older" last_user_view_time:{seconds:1796700100 nanos:100000000}\n'
    );
    fs.writeFileSync(
      path.join(agy._annotationsDir, "conv-active.pbtxt"),
      'title:"Active Right Now" last_user_view_time:{seconds:1796719999 nanos:500000000}\n'
    );
    fs.writeFileSync(
      path.join(agy._annotationsDir, "conv-archived.pbtxt"),
      'title:"Archived" archived:true last_user_view_time:{seconds:1796799999 nanos:0}\n'
    );
    const agyFocus = agy.detectFocusedSession({
      validSessionIds: ["conv-older", "conv-active", "conv-archived"],
    });
    assert.equal(agyFocus.sessionId, "");
    assert.equal(agyFocus.isHomeScreen, false);

    // Parent and child writers can both run outside the current window.
    const cdx = new CodexProvider();
    cdx._rootDir = path.join(fakeHome, "codex");
    cdx._stateDb = path.join(cdx._rootDir, "state_5.sqlite");
    cdx._locksDir = path.join(cdx._rootDir, "thread-writer-locks");
    fs.mkdirSync(cdx._locksDir, { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(cdx._stateDb);
    db.exec("CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);");
    db.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, 'open')").run("parent-t2", "subagent-c2");
    db.close();

    const oldLock = path.join(cdx._locksDir, "parent-t1.lock");
    const newSubLock = path.join(cdx._locksDir, "subagent-c2.lock");
    fs.writeFileSync(oldLock, "");
    fs.utimesSync(oldLock, new Date(1796700000000), new Date(1796700000000));
    fs.writeFileSync(newSubLock, "");
    fs.utimesSync(newSubLock, new Date(1796720000000), new Date(1796720000000));
    const cdxFocus = cdx.detectFocusedSession({
      validSessionIds: ["parent-t1", "parent-t2"],
    });
    assert.equal(cdxFocus.sessionId, "");
    assert.equal(cdxFocus.isHomeScreen, false);

    // Even a live Claude process does not identify the visible sidebar.
    const cld = new ClaudeProvider();
    cld._liveSessionsDir = path.join(fakeHome, "claude-sessions");
    fs.mkdirSync(cld._liveSessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cld._liveSessionsDir, "999999.json"),
      JSON.stringify({ pid: 999999, sessionId: "dead-sess", startedAt: 1796799000000 })
    );
    fs.writeFileSync(
      path.join(cld._liveSessionsDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: "live-sess", startedAt: 1796715000000 })
    );
    const cldFocus = cld.detectFocusedSession({
      validSessionIds: ["dead-sess", "live-sess"],
    });
    assert.equal(cldFocus.sessionId, "");
    assert.equal(cldFocus.isHomeScreen, false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Nested Collapsible File Tree, One-Glance Semantic Summaries, Rename/Finder Relocation Sync & Persistent Worktree RailPlacement", async () => {
  const {
    extractEntrySummary,
    buildSessionFileHierarchy,
    renameFileSystemEntry,
    createFileSystemEntry,
    resolveTrackedFilePath,
    invalidateRelocationScanCache,
    getRevealInOsLabel,
  } = require("../src/core/fileTreeSync");
  const { createIsolatedWorktree, resolveMainGitRepoRoot } = require("../src/core/gitWorkspace");
  const { buildSessionFileEntries } = require("../src/core/sessionFiles");

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-fstree-"));
  try {
    assert.equal(getRevealInOsLabel("darwin"), "Reveal in Finder");
    assert.equal(getRevealInOsLabel("win32"), "Reveal in File Explorer");

    const projDir = path.join(fakeHome, "02_AI_Decade_Mastery_Lab");
    const subDay = path.join(projDir, "labs", "day01_transformer");
    const subVsc = path.join(projDir, ".vscode");
    fs.mkdirSync(subDay, { recursive: true });
    fs.mkdirSync(subVsc, { recursive: true });

    const fAblation = path.join(subDay, "Day01_Ablation_Log.md");
    const fAttn = path.join(subDay, "attention.py");
    const fExt = path.join(subVsc, "extensions.json");
    fs.writeFileSync(fAblation, "# 🧪 Day 01 消融实验实证日志 — Transformer (2017)\n\nDetails...\n");
    fs.writeFileSync(fAttn, '"""\n正弦位置编码与因果多头自注意力算子\n"""\nimport math\n');
    fs.writeFileSync(fExt, '{"recommendations":[]}\n');

    // 1. One-glance semantic summary extraction for Markdown, Python docstring, and config files
    assert.ok(extractEntrySummary(fAblation, false).includes("消融实验实证日志"));
    assert.ok(extractEntrySummary(fAttn, false).includes("正弦位置编码"));
    assert.ok(extractEntrySummary(fExt, false).includes("Recommended VS Code extensions"));
    assert.ok(extractEntrySummary(subVsc, true).includes("VS Code"));

    // 2. True nested collapsible hierarchy (`labs` -> `day01_transformer` -> files; `.vscode` defaultCollapsed)
    const entries = buildSessionFileEntries(new Set([fAblation, fAttn, fExt]), new Set(), projDir);
    const tree = buildSessionFileHierarchy(entries, projDir);
    const vscNode = tree.dirs.find((d) => d.name === ".vscode");
    const labsNode = tree.dirs.find((d) => d.name === "labs");
    assert.ok(vscNode && vscNode.defaultCollapsed === true);
    assert.ok(labsNode && labsNode.defaultCollapsed === false);
    assert.equal(labsNode.dirs[0].name, "day01_transformer");
    assert.equal(labsNode.dirs[0].files.length, 2);

    // 3. Seed tracked path & inode, then rename BOTH via sidebar `renameFileSystemEntry` AND external Finder `fs.renameSync` into a new subfolder!
    assert.equal(resolveTrackedFilePath(fAttn, { projectPath: projDir, baseHome: fakeHome }), normalizePath(fAttn));
    const ren1 = await renameFileSystemEntry(null, {
      oldPath: fAttn,
      newName: "causal_attention.py",
      baseHome: fakeHome,
    });
    assert.equal(ren1.ok, true);
    assert.equal(
      resolveTrackedFilePath(fAttn, { projectPath: projDir, baseHome: fakeHome }),
      ren1.newPath,
      "Historical transcript path must remap to renamed file"
    );

    // Simulate external macOS Finder drag-and-rename into a brand-new nested subfolder `labs/core_ops/flash_attn.py`!
    const finderDir = path.join(projDir, "labs", "core_ops");
    fs.mkdirSync(finderDir, { recursive: true });
    const finderMoved = path.join(finderDir, "flash_attn.py");
    fs.renameSync(ren1.newPath, finderMoved);
    invalidateRelocationScanCache();
    assert.equal(
      resolveTrackedFilePath(fAttn, { projectPath: projDir, baseHome: fakeHome }),
      normalizePath(finderMoved),
      "Inode relocation must track external Finder move + rename into new subfolder automatically"
    );

    // Create new file inside folder and verify disk write
    const created = await createFileSystemEntry(null, {
      parentDir: finderDir,
      name: "notes.md",
      isDir: false,
      sessionKey: "antigravity:s1",
      initialContent: "# Flash Attention 推导笔记\n",
      baseHome: fakeHome,
    });
    assert.equal(created.ok, true);
    assert.ok(extractEntrySummary(created.path, false).includes("Flash Attention"));

    // 4. Persistent `RailPlacement` surviving physical worktree deletion
    const gitRepo = path.join(fakeHome, "main-repo");
    fs.mkdirSync(gitRepo, { recursive: true });
    const { execFileSync } = require("node:child_process");
    const { resolveGitBinary } = require("../src/core/gitWorkspace");
    const gitBin = resolveGitBinary();
    if (gitBin) {
      execFileSync(gitBin, ["-C", gitRepo, "init", "-q"]);
      execFileSync(gitBin, ["-C", gitRepo, "config", "user.email", "dev@example.com"]);
      execFileSync(gitBin, ["-C", gitRepo, "config", "user.name", "Dev"]);
      fs.writeFileSync(path.join(gitRepo, "index.js"), "module.exports = 1;\n");
      execFileSync(gitBin, ["-C", gitRepo, "add", "."]);
      execFileSync(gitBin, ["-C", gitRepo, "commit", "-q", "-m", "init"]);

      const wt = createIsolatedWorktree({
        repoRoot: gitRepo,
        taskSlug: "ephemeral-task",
        harnessId: "codex",
        baseWorktreesDir: path.join(fakeHome, "wts"),
        baseHome: fakeHome,
      });
      assert.equal(wt.ok, true);
      // Physically delete the worktree directory from disk
      fs.rmSync(wt.worktreePath, { recursive: true, force: true });
      const { invalidateGitCache } = require("../src/core/gitWorkspace");
      invalidateGitCache();

      assert.equal(
        resolveMainGitRepoRoot(wt.worktreePath, fakeHome),
        normalizePath(gitRepo),
        "Deleted worktree path must still resolve back to its canonical main repository via RailPlacement"
      );
      const orphans = findOrphanedRecords(
        {
          projects: [],
          sessions: [{ id: "s-wt", harness: "codex", title: "WT Chat", projectPath: wt.worktreePath }],
        },
        { baseHome: fakeHome }
      );
      assert.equal(
        orphans.orphanedSessions.length,
        0,
        "Session from cleaned-up worktree must NOT be misclassified as orphaned while parent repo exists"
      );
    }
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Stdio MCP server discovers the full tool catalog and completes Studio, room and task workflows", async () => {
  const { MCP_TOOLS, handleMcpJsonRpcRequest } = require("../src/mcp/hubMcpServer");
  const { registerBuiltinHubMcpServer, parseCodexMcpToml } = require("../src/core/mcpSync");
  const { spawn } = require("node:child_process");

  assert.equal(MCP_TOOLS.length, 40, `Expected full 40 un-simplified MCP tools, got ${MCP_TOOLS.length}`);

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-mcp-"));
  const projDir = path.join(fakeHome, "studio-repo");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, "CONTEXT.md"),
    "- **RailPlacement**: Persistent worktree-to-project ownership mapping.\n- **SideQ**: Zero-persistence `/side` inquiry.\n"
  );

  try {
    const mcpScript = path.join(__dirname, "..", "src", "mcp", "hubMcpServer.js");
    const regRes = registerBuiltinHubMcpServer({
      serverScriptPath: mcpScript,
      baseHome: fakeHome,
    });
    assert.equal(regRes.ok, true);
    assert.deepEqual(regRes.registered.sort(), ["antigravity", "claude", "codex"]);
    const toml = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.equal(parseCodexMcpToml(toml).get("harness-hub")?.args?.[0], mcpScript);

    // Spawn real stdio MCP Server child process and exercise full JSON-RPC handshake & Studio/DAG/Memory tools
    const child = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, MHH_HOME: fakeHome, MHH_DEFAULT_PROJECT: projDir },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let reqId = 1;
    const pending = new Map();
    let stdoutBuf = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = reqId++;
        const timer = setTimeout(() => reject(new Error(`MCP RPC timeout on ${method}`)), 5000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const callTool = async (name, args = {}) => {
      const resp = await rpc("tools/call", { name, arguments: { projectPath: projDir, ...args } });
      assert.ok(!resp.error, `RPC error calling ${name}: ${JSON.stringify(resp.error)}`);
      return JSON.parse(resp.result.content[0].text);
    };

    try {
      const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
      assert.equal(init.result.serverInfo.name, "multi-harness-hub");

      const listResp = await rpc("tools/list");
      assert.equal(listResp.result.tools.length, 40);
      assert.ok(listResp.result.tools.some((t) => t.name === "hub_ask_peer_agent"));

      // 对真实 stdio 状态响应做检查，隔离的回环守护进程和房间只使用临时测试账户。
      const { startLiveRoomServer, createHostedRoom } = require("../src/daemon/liveRoomDaemon");
      const localDaemon = await startLiveRoomServer({ host: "127.0.0.1", baseHome: fakeHome });
      try {
        const room = await createHostedRoom(localDaemon.info, { projectPath: projDir, roomName: "MCP test room" }, fakeHome);
        assert.ok(room.ok);
        const status = await callTool("hub_room_status");
        assert.equal(status.info.port, localDaemon.info.port);
        assert.equal(status.activeRoom.roomId, room.roomId);
        assert.equal(status.roomState.room.roomId, room.roomId);
        assert.equal(JSON.stringify(status).includes(localDaemon.info.token), false);
        assert.equal(JSON.stringify(status).includes(room.inviteToken), false);
      } finally {
        await localDaemon.close();
      }

      // 1. Slides / PPT Deck Studio full tool lifecycle
      const deckCreated = await callTool("hub_deck_create", {
        title: "AI Decade Architecture Review",
        theme: "midnight-glass",
        slides: [
          { id: "s1", title: "1. Problem & Thesis", bullets: ["Zero-bloat multi-agent hub"] },
          { id: "s2", title: "2. Empirical Benchmarks", metrics: [{ label: "Warm Cache", value: "2ms" }] },
        ],
      });
      assert.equal(deckCreated.ok, true);
      const deckId = deckCreated.deck.id;
      assert.equal((await callTool("hub_deck_add_slide", { artifactId: deckId, slide: { id: "s3", title: "3. Next Steps" } })).ok, true);
      assert.equal((await callTool("hub_deck_reorder_slides", { artifactId: deckId, orderedSlideIds: ["s1", "s3", "s2"] })).ok, true);
      const exported = await callTool("hub_deck_export_html", {
        artifactId: deckId,
        outputPath: path.join(fakeHome, "exported-deck.html"),
      });
      assert.equal(exported.ok, true);
      assert.ok(fs.readFileSync(exported.outputPath, "utf8").includes("AI Decade Architecture Review"));

      // 2. Visual Canvas & UI Prototype Studio full tool lifecycle
      const cvCreated = await callTool("hub_canvas_create", {
        title: "Flight Deck UI Prototype",
        nodes: [{ id: "n1", title: "Sidebar Tree", x: 40, y: 40 }],
      });
      assert.equal(cvCreated.ok, true);
      const cvId = cvCreated.canvas.id;
      assert.equal(
        (
          await callTool("hub_canvas_upsert_node", {
            artifactId: cvId,
            node: { id: "n2", title: "MCP Bridge", x: 320, y: 40 },
            edge: { from: "n1", to: "n2", label: "JSON-RPC" },
          })
        ).ok,
        true
      );
      const protoRes = await callTool("hub_canvas_render_prototype", {
        artifactId: cvId,
        prototypeHtml: "<main><h1>Live Prototype v2</h1></main>",
        prototypeCss: "h1 { color: #2563eb; }",
      });
      assert.equal(protoRes.ok, true);
      assert.ok(protoRes.canvas.prototypeHtml.includes("Live Prototype v2"));

      // 3. Rich Doc / PRD Deliverable + direct workspace `.md` outputPath + Big `@` mention resolution + `resources/read`
      const workspacePrdPath = path.join(projDir, "docs", "PRD.md");
      const docCreated = await callTool("hub_doc_create", {
        title: "Unified Protocol PRD",
        summary: "Cross-harness coordination specification",
        outputPath: "docs/PRD.md",
      });
      assert.equal(docCreated.ok, true);
      assert.ok(fs.existsSync(workspacePrdPath), "hub_doc_create with outputPath must write native .md file into workspace");
      assert.ok(fs.readFileSync(workspacePrdPath, "utf8").includes("# Unified Protocol PRD"));
      const docId = docCreated.doc.id;
      assert.equal(
        (
          await callTool("hub_doc_patch_section", {
            artifactId: docId,
            heading: "Security Model",
            status: "approved",
            content: "Invite-token gated localhost port preview.",
          })
        ).ok,
        true
      );
      const resolvedMention = await callTool("hub_resolve_mention", {
        handle: docCreated.doc.mentionUri,
      });
      assert.equal(resolvedMention.ok, true);
      assert.equal(resolvedMention.artifact.id, docId);

      const resList = await rpc("resources/list");
      assert.equal(resList.result.resources.length, 3);

      // 4. Goal -> Task DAG + SHARED_MEMORY.md with `CONTEXT.md` Domain Glossary
      const dag = await callTool("hub_task_propose_dag", {
        goal: "Ship full Studio & Room parity",
        tasks: [
          { id: "t-mcp", title: "Implement the MCP tool catalog", assignee: "codex", status: "in_progress" },
          { id: "t-ui", title: "Verify UI themes", assignee: "claude", dependsOn: ["t-mcp"] },
        ],
      });
      assert.equal(dag.ok, true);
      assert.equal((await callTool("hub_task_update_status", { taskId: "t-mcp", status: "done", resultSummary: "Tool catalog verified" })).ok, true);

      const mem = await callTool("hub_read_project_memory", {});
      assert.equal(mem.ok, true);
      assert.ok(mem.markdown.includes("Domain Glossary & Naming Rules (`CONTEXT.md`)"));
      assert.ok(mem.markdown.includes("RailPlacement"));
      assert.ok(mem.markdown.includes("Multi-Agent Goal & Task DAG"));
      assert.ok(mem.markdown.includes("Shared Studio Deliverables"));
    } finally {
      child.kill("SIGTERM");
    }

    // Verify Content-Length framing compatibility via direct handler check as well
    const pingResp = await handleMcpJsonRpcRequest({ jsonrpc: "2.0", id: 99, method: "ping" });
    assert.deepEqual(pingResp, { jsonrpc: "2.0", id: 99, result: {} });
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Live Room credential files use owner-only permissions on creation, restart and replacement", async () => {
  const { startLiveRoomServer, httpJsonRequest, writeActiveRoomConfig } = require("../src/daemon/liveRoomDaemon");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-room-perms-"));
  const root = path.join(temp, ".multi-harness-hub");
  const files = ["daemon.json", "live-rooms.json", "active-room.json"].map(name => path.join(root, name));
  // Windows 继承用户目录 ACL；所有平台都验证文件可读和状态保留，仅 POSIX 断言权限位。
  const posix = typeof process.getuid === "function";
  const check = () => {
    for (const file of files) {
      assert.ok(JSON.parse(fs.readFileSync(file, "utf8")));
      if (posix) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  };
  let daemon;
  try {
    daemon = await startLiveRoomServer({ host: "127.0.0.1", baseHome: temp });
    const cfg = { roomId: "fixture", projectPath: temp, inviteToken: "test-invite-for-this-room" };
    const created = await httpJsonRequest("POST", daemon.info.localApiUrl + "/api/rooms/create",
      cfg, { "X-Daemon-Token": daemon.info.token });
    assert.equal(created.ok, true);
    assert.equal(created.roomId, cfg.roomId);
    assert.equal(created.inviteToken, cfg.inviteToken);
    writeActiveRoomConfig(cfg, temp, temp);
    check();
    await daemon.close();
    daemon = null;
    // 旧版或备份恢复的文件可已有宽权限，应在启动时迁移，之后替换仍保持私有。
    fs.writeFileSync(files[0], "{}");
    if (posix) for (const file of files) fs.chmodSync(file, 0o644);
    daemon = await startLiveRoomServer({ host: "127.0.0.1", baseHome: temp });
    check();
    assert.equal(daemon.rooms.get("fixture").inviteToken, cfg.inviteToken);
    if (posix) fs.chmodSync(files[2], 0o644);
    writeActiveRoomConfig(cfg, temp, temp);
    check();
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("Pure-Node Live Collaboration Room Daemon: SSE Sync, Peer Task Assignment & Zero-Deploy Localhost Port Preview Proxy", async () => {
  const http = require("node:http");
  const { startLiveRoomServer, httpJsonRequest } = require("../src/daemon/liveRoomDaemon");

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-room-"));
  // Start a dummy local dev web app to preview through the Room proxy
  const demoApp = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`HELLO_FROM_LOCAL_DEV:${req.url}`);
  });
  await new Promise((r) => demoApp.listen(0, "127.0.0.1", r));
  const demoPort = demoApp.address().port;

  let daemon = null;
  try {
    daemon = await startLiveRoomServer({ host: "127.0.0.1", port: 0, baseHome: fakeHome });
    const apiBase = daemon.info.localApiUrl;

    // 1. Host creates Live Room
    const created = await httpJsonRequest(
      "POST",
      `${apiBase}/api/rooms/create`,
      { name: "AI Lab Live Room", peerName: "Alice" },
      { "X-Daemon-Token": daemon.info.token }
    );
    assert.equal(created.ok, true);
    const { roomId, inviteToken } = created;

    // 2. Open SSE stream and verify real-time push when Teammate Bob joins
    const sseEvents = [];
    const sseReq = http.get(`${apiBase}/api/rooms/${roomId}/events?token=${inviteToken}`, (res) => {
      res.on("data", (chunk) => sseEvents.push(chunk.toString("utf8")));
    });

    await new Promise((r) => setTimeout(r, 80));
    const joined = await httpJsonRequest("POST", `${apiBase}/api/rooms/join`, {
      roomId,
      inviteToken,
      peerName: "Bob",
      device: "MacBook-Pro-2",
    });
    assert.equal(joined.ok, true);

    // 3. Assign peer task & expose localhost dev port
    const assigned = await httpJsonRequest(
      "POST",
      `${apiBase}/api/rooms/${roomId}/tasks/assign`,
      { title: "Benchmark FlashAttention kernel", assignee: "codex", assignedPeer: "Bob" },
      { "X-Room-Token": inviteToken }
    );
    assert.equal(assigned.ok, true);

    const exposed = await httpJsonRequest(
      "POST",
      `${apiBase}/api/rooms/${roomId}/ports/expose`,
      { port: demoPort, label: "Demo Web App" },
      { "X-Room-Token": inviteToken }
    );
    assert.equal(exposed.ok, true);

    const preview = new URL(exposed.localPreviewUrl);
    const previewDocument = await fetch(preview);
    assert.equal(previewDocument.status, 200);
    const cookie = previewDocument.headers.get("set-cookie").split(";")[0];
    await previewDocument.text();
    const readOnly = await fetch(preview, { method: "POST" });
    assert.equal(readOnly.status, 405);
    assert.equal(readOnly.headers.get("allow"), "GET, HEAD");
    assert.equal((await fetch(preview, { method: "HEAD" })).status, 200);
    const asset = new URL("/assets/main.css?v=2", preview);
    const assetRequest = await fetch(asset, {
      headers: { referer: preview.href }, redirect: "manual",
    });
    assert.equal(assetRequest.status, 307);
    const location = assetRequest.headers.get("location");
    assert.equal(location, `/preview/${roomId}/${demoPort}/assets/main.css?v=2`);
    const assetUrl = new URL(location, preview);
    assert.equal((await fetch(assetUrl)).status, 403);
    assert.equal(await (await fetch(assetUrl, { headers: { cookie } })).text(),
      "HELLO_FROM_LOCAL_DEV:/assets/main.css?v=2");
    assert.equal((await fetch(asset)).status, 404);
    const secondRoom = await httpJsonRequest("POST", `${apiBase}/api/rooms/create`, { name: "Second Room" },
      { "X-Daemon-Token": daemon.info.token });
    const secondShare = await httpJsonRequest("POST", `${apiBase}/api/rooms/${secondRoom.roomId}/ports/expose`,
      { port: demoPort }, { "X-Room-Token": secondRoom.inviteToken });
    const secondAsset = await fetch(asset, {
      headers: { referer: secondShare.localPreviewUrl }, redirect: "manual",
    });
    const secondLocation = secondAsset.headers.get("location");
    assert.equal(secondLocation, `/preview/${secondRoom.roomId}/${demoPort}/assets/main.css?v=2`);
    assert.equal((await fetch(new URL(secondLocation, preview), { headers: { cookie } })).status, 403);

    // Unauthorized preview without token MUST be rejected (403)
    const unauthStatus = await new Promise((resolve) => {
      http.get(`${apiBase}/preview/${roomId}/${demoPort}/dashboard`, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.equal(unauthStatus, 403);

    // Authorized preview with room invite token MUST proxy straight to local dev app (200)
    const proxiedBody = await new Promise((resolve) => {
      http.get(
        `${apiBase}/preview/${roomId}/${demoPort}/dashboard?view=compact&token=${inviteToken}`,
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d.toString("utf8")));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        }
      );
    });
    assert.equal(proxiedBody.status, 200);
    assert.equal(proxiedBody.body, "HELLO_FROM_LOCAL_DEV:/dashboard?view=compact");

    await new Promise((r) => setTimeout(r, 60));
    sseReq.destroy();
    assert.ok(
      sseEvents.join("").includes("room_update"),
      "SSE stream must broadcast live room_update frames"
    );
  } finally {
    if (daemon) await daemon.close();
    await new Promise((r) => demoApp.close(r));
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Provider Tape: Deterministic Protocol Cassette Replay across Codex, Antigravity & Claude", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-tape-"));
  try {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    // Tape 1: Codex rollout cassette (`task_started` -> `exec_approval_request` => `needs_you` -> `task_complete` => idle)
    const cx = new CodexProvider();
    const codexTape = path.join(tmp, "tape-codex.jsonl");
    fs.writeFileSync(
      codexTape,
      [
        JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_started" } }),
        JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "exec_approval_request" } }),
      ].join("\n") + "\n"
    );
    assert.equal(cx._inspectRolloutActivity(codexTape, "tape-1", nowMs), "needs_you");

    fs.appendFileSync(
      codexTape,
      JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_complete" } }) + "\n"
    );
    assert.equal(cx._inspectRolloutActivity(codexTape, "tape-1", Date.now()), "");

    // Tape 2: Antigravity transcript cassette (`ask_question` => `needs_you` -> final `PLANNER_RESPONSE` => idle)
    const agy = new AntigravityProvider();
    agy._brainDir = path.join(tmp, "brain");
    const agyLog = path.join(agy._brainDir, "tape-agy", ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(agyLog), { recursive: true });
    fs.writeFileSync(
      agyLog,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: nowIso,
        model: "gemini-4-neon",
        input_tokens: 12000,
        cache_read_tokens: 9000,
        output_tokens: 240,
        tool_calls: [{ name: "ask_question", args: {} }],
      }) + "\n"
    );
    const agyMid = agy._inspectLiveActivity("tape-agy", nowMs, "", false);
    assert.equal(agyMid.state, "needs_you");
    assert.equal(Math.round(agyMid.telemetry.cacheHitPct), 43);

    fs.appendFileSync(
      agyLog,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date().toISOString(),
        tool_calls: [],
      }) + "\n"
    );
    const agyDone = agy._inspectLiveActivity("tape-agy", Date.now(), "", false);
    assert.equal(agyDone.state, "");

    // Tape 3: Claude Code JSONL cassette (`AskUserQuestion` => `needs_you` -> `stop_reason: "end_turn"` => idle)
    const cld = new ClaudeProvider();
    const cldTape = path.join(tmp, "tape-claude.jsonl");
    fs.writeFileSync(
      cldTape,
      [
        JSON.stringify({ type: "user", cwd: tmp, timestamp: nowIso, message: { content: "Deploy service" } }),
        JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          message: { id: "m1", model: "claude-fable-5-2", stop_reason: "tool_use", content: [{ type: "tool_use", name: "AskUserQuestion" }], usage: { input_tokens: 4000, output_tokens: 120 } },
        }),
      ].join("\n") + "\n"
    );
    // An explicit user question remains pending until a response arrives
    const fourSecAgo = new Date(Date.now() - 4000);
    fs.utimesSync(cldTape, fourSecAgo, fourSecAgo);
    assert.equal(cld._extractSessionMeta(cldTape).activityState, "needs_you");

    fs.appendFileSync(
      cldTape,
      JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: { id: "m2", model: "claude-fable-5-2", stop_reason: "end_turn", usage: { input_tokens: 4200, output_tokens: 80 } },
      }) + "\n"
    );
    assert.equal(cld._extractSessionMeta(cldTape).activityState, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 40. 校验配置完成与 VSIX 同版本覆盖安装后的自动重启提示检测原语（构建指纹 + 跨进程信号 + 模态弹窗配置项）
// 40. Verify automatic Reload Window prompt detection primitives (build stamp, cross-process reload signal & settings manifest)
test("Auto-Reload Prompt Detection: same-version VSIX build stamp, cross-process reload signal & manifest", () => {
  const {
    writeReloadSignal,
    readReloadSignal,
    readInstalledExtensionStamp,
  } = require("../src/core/mcpSync");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-reload-test-"));
  try {
    // 1) Cross-process reload signal round-trip & uniqueness
    assert.equal(readReloadSignal(tmp), null);
    const sig1 = writeReloadSignal({
      reason: "Installed multi-harness-hub@2.0.0, synced MCP servers.",
      source: "deploy.js",
      baseHome: tmp,
    });
    assert.equal(sig1.ok, true);
    const read1 = readReloadSignal(tmp);
    assert.ok(read1 && read1.signalId === sig1.signal.signalId);
    assert.equal(read1.source, "deploy.js");
    assert.ok(read1.reason.includes("synced MCP servers"));

    const sig2 = writeReloadSignal({
      reason: "Updated frosted-glass settings.",
      source: "deploy.js",
      baseHome: tmp,
    });
    assert.equal(sig2.ok, true);
    const read2 = readReloadSignal(tmp);
    assert.equal(read2.signalId, sig2.signal.signalId);
    assert.notEqual(read2.signalId, read1.signalId);

    // 2) Same-version VSIX reinstall stamp change detection (`2.0.0` -> `2.0.0` with new buildId / installedTimestamp)
    const extRoot = path.join(tmp, ".vscode", "extensions");
    const extDir = path.join(extRoot, "open-harness.multi-harness-hub-2.0.0");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({ name: "multi-harness-hub", version: "2.0.0" })
    );
    fs.writeFileSync(
      path.join(extDir, "build-meta.json"),
      JSON.stringify({ version: "2.0.0", buildId: "2.0.0-buildA" })
    );
    fs.writeFileSync(
      path.join(extRoot, "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "open-harness.multi-harness-hub" },
          version: "2.0.0",
          metadata: { installedTimestamp: 1700000001000 },
        },
      ])
    );
    const stampA = readInstalledExtensionStamp(extDir);
    assert.ok(stampA.includes("build:2.0.0-buildA"));
    assert.ok(stampA.includes("inst:1700000001000"));

    // Simulate `code --install-extension dist/multi-harness-hub-2.0.0.vsix --force` overwriting same version
    fs.writeFileSync(
      path.join(extDir, "build-meta.json"),
      JSON.stringify({ version: "2.0.0", buildId: "2.0.0-buildB" })
    );
    fs.writeFileSync(
      path.join(extRoot, "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "open-harness.multi-harness-hub" },
          version: "2.0.0",
          metadata: { installedTimestamp: 1700000002500 },
        },
      ])
    );
    const stampB = readInstalledExtensionStamp(extDir);
    assert.notEqual(stampB, stampA);
    assert.ok(stampB.includes("build:2.0.0-buildB"));

    // 3) Manifest exposes `harnessHub.autoPromptReload` (default true) & `harnessHub.reloadWorkbench`
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
    );
    const autoProp = pkg.contributes?.configuration?.properties?.["harnessHub.autoPromptReload"];
    assert.ok(autoProp && autoProp.type === "boolean" && autoProp.default === true);
    assert.ok(
      (pkg.contributes?.commands || []).some((c) => c.command === "harnessHub.reloadWorkbench")
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 41. 校验全局文档阅读模式分流（.md -> 阅读器、.html -> 内置回环浏览器模式、.pdf -> PDF 预览、代码 -> 编辑器）
// 41. Verify global file open-mode routing & real LoopbackHtmlServer static serving, bridge injection & path containment
test("Global Reader & HTML Browser Mode: file classification, LoopbackHtmlServer HTTP serving & traversal guard", async () => {
  const http = require("node:http");
  const {
    HTML_BROWSER_VIEW_TYPE,
    GLOBAL_READER_ASSOCIATIONS,
    classifyFileOpenMode,
    LoopbackHtmlServer,
  } = require("../src/core/htmlPreviewServer");

  assert.equal(classifyFileOpenMode("/repo/docs/README.md"), "markdown");
  assert.equal(classifyFileOpenMode("/repo/notes/guide.markdown"), "markdown");
  assert.equal(classifyFileOpenMode("/repo/notes/card.mdx"), "markdown");
  assert.equal(classifyFileOpenMode("/repo/01_Study_Hub/00_knowledge_atlas.html"), "html");
  assert.equal(classifyFileOpenMode("/repo/index.htm"), "html");
  assert.equal(classifyFileOpenMode("/repo/paper.pdf"), "pdf");
  assert.equal(classifyFileOpenMode("/repo/src/model.py"), "code");
  assert.equal(classifyFileOpenMode("/repo/src/index.js"), "code");
  assert.equal(classifyFileOpenMode("/repo/pyproject.toml"), "code");

  assert.equal(GLOBAL_READER_ASSOCIATIONS["*.md"], "vscode.markdown.preview.editor");
  assert.equal(GLOBAL_READER_ASSOCIATIONS["*.html"], HTML_BROWSER_VIEW_TYPE);
  assert.equal(GLOBAL_READER_ASSOCIATIONS["*.htm"], HTML_BROWSER_VIEW_TYPE);

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  const customEds = pkg.contributes?.customEditors || [];
  const htmlEd = customEds.find((e) => e.viewType === HTML_BROWSER_VIEW_TYPE);
  assert.ok(htmlEd && htmlEd.priority === "default");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-html-browser-test-"));
  const srv = new LoopbackHtmlServer();
  const httpGet = (url) =>
    new Promise((resolve, reject) => {
      http
        .get(url, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        })
        .on("error", reject);
    });

  try {
    const projDir = path.join(tmp, "demo_lab");
    const hubDir = path.join(projDir, "01_Study_Hub");
    const courseDir = path.join(projDir, "02_Daily_Courses");
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "pyproject.toml"), "[project]\nname='demo'\n");
    fs.writeFileSync(
      path.join(hubDir, "atlas.html"),
      '<!DOCTYPE html><html><body><a href="vscode://file/tmp/step1.md">Read</a></body></html>'
    );
    fs.writeFileSync(path.join(hubDir, "progress.json"), JSON.stringify({ ok: true, days: 60 }));
    fs.writeFileSync(path.join(courseDir, "step1_guide.md"), "# Step 1 Guide\n");
    fs.writeFileSync(path.join(tmp, "secret.txt"), "OUTSIDE_MOUNT");

    const { url, rootDir } = await srv.buildPreviewUrl(path.join(hubDir, "atlas.html"));
    assert.equal(rootDir, projDir);

    // HTML response includes injected `vscode://file/` bridge snippet
    const htmlRes = await httpGet(url);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.body.includes('data-hub-html-bridge="1"'));

    // Sibling `./progress.json` and parent-relative `../02_Daily_Courses/step1_guide.md` both resolve cleanly
    const jsonUrl = new URL("./progress.json", url).toString();
    const jsonRes = await httpGet(jsonUrl);
    assert.equal(jsonRes.status, 200);
    assert.equal(JSON.parse(jsonRes.body).days, 60);

    const siblingMdUrl = new URL("../02_Daily_Courses/step1_guide.md", url).toString();
    const mdRes = await httpGet(siblingMdUrl);
    assert.equal(mdRes.status, 200);
    assert.ok(mdRes.body.includes("# Step 1 Guide"));
  } finally {
    srv.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 42. 校验左侧栏文件与文件夹的完整「拖动添加（外部复制导入 / 流式上传 / 空目录挂载）」与「拖出（向上移出子目录 + 历史重映射 + 脱离会话列表）」
// 42. Verify Left Sidebar file & folder drag-in import, stream upload, subfolder move-in/drag-out with path remaps & session detach
test("Left Sidebar File & Folder Drag-In / Drag-Out: external import, subfolder drag-out, upload & detach", async () => {
  const {
    transferFileSystemEntries,
    writeUploadedDropEntries,
    detachSessionFile,
    finalizeSessionFiles,
    buildSessionFileHierarchy,
  } = require("../src/core/fileTreeSync");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-dnd-test-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const projDir = path.join(tmp, "project");
    const extDir = path.join(tmp, "desktop");
    fs.mkdirSync(path.join(projDir, "src", "nested"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "assets_pack"), { recursive: true });

    const origNestedFile = path.join(projDir, "src", "nested", "engine.py");
    fs.writeFileSync(origNestedFile, "# Core attention engine\n");
    const extFile = path.join(extDir, "notes.md");
    fs.writeFileSync(extFile, "# External Research Notes\n");
    fs.writeFileSync(path.join(extDir, "assets_pack", "diagram.svg"), "<svg/>");

    // 1) External drag-in (`sourceOrigin: "external"` from outside project) safely copies file + folder into project & attaches to session
    const sessKey = "codex:sess-dnd-1";
    const dropIn = await transferFileSystemEntries(null, {
      sourcePaths: [extFile, path.join(extDir, "assets_pack")],
      targetDir: projDir,
      targetProjectRoot: projDir,
      targetSessionKey: sessKey,
      mode: "auto",
      sourceOrigin: "external",
      baseHome: fakeHome,
    });
    assert.equal(dropIn.ok, true);
    assert.equal(dropIn.results.length, 2);
    assert.ok(fs.existsSync(extFile), "External original on Desktop must remain untouched");
    assert.ok(fs.existsSync(path.join(projDir, "notes.md")));
    assert.ok(fs.existsSync(path.join(projDir, "assets_pack", "diagram.svg")));

    // 2) Duplicate external drag-in auto-suffixes `notes (1).md` without clobbering existing file
    const dupIn = await transferFileSystemEntries(null, {
      sourcePaths: [extFile],
      targetDir: projDir,
      targetProjectRoot: projDir,
      mode: "auto",
      sourceOrigin: "external",
      baseHome: fakeHome,
    });
    assert.equal(dupIn.ok, true);
    assert.ok(fs.existsSync(path.join(projDir, "notes (1).md")));

    // 3) Internal drag-out (`拖出子目录`): move `src/nested/engine.py` out to `projDir` root and verify historical session log remaps automatically
    const dragOut = await transferFileSystemEntries(null, {
      sourcePaths: [origNestedFile],
      targetDir: projDir,
      targetProjectRoot: projDir,
      mode: "auto",
      sourceOrigin: "internal",
      baseHome: fakeHome,
    });
    assert.equal(dragOut.ok, true);
    assert.equal(dragOut.results[0].action, "moved");
    const movedEngine = path.join(projDir, "engine.py");
    assert.ok(fs.existsSync(movedEngine));
    assert.ok(!fs.existsSync(origNestedFile));

    // Self-containment guard: moving `src` into `src/nested` is rejected cleanly
    const selfDrop = await transferFileSystemEntries(null, {
      sourcePaths: [path.join(projDir, "src")],
      targetDir: path.join(projDir, "src", "nested"),
      targetProjectRoot: projDir,
      mode: "move",
      sourceOrigin: "internal",
      baseHome: fakeHome,
    });
    assert.equal(selfDrop.ok, false);

    // 4) Sandboxed Finder stream drop (`writeUploadedDropEntries`) writes nested folder + empty folder + file safely
    const upRes = writeUploadedDropEntries({
      targetDir: projDir,
      targetSessionKey: sessKey,
      baseHome: fakeHome,
      entries: [
        { relPath: "empty_lab", isDir: true, base64: "" },
        {
          relPath: "dropped_pkg/hello.py",
          isDir: false,
          base64: Buffer.from("print('hi')\n", "utf8").toString("base64"),
        },
      ],
    });
    assert.equal(upRes.ok, true);
    assert.ok(fs.existsSync(path.join(projDir, "empty_lab")));
    assert.ok(fs.existsSync(path.join(projDir, "dropped_pkg", "hello.py")));

    // Session file tree reflects remapped `engine.py`, imported files/folders, and even empty directory `empty_lab`
    const sessFiles = finalizeSessionFiles({
      sessionKey: sessKey,
      rawEdited: [origNestedFile],
      projectPath: projDir,
      baseHome: fakeHome,
    });
    assert.ok(sessFiles.some((f) => f.path === movedEngine));
    const tree = buildSessionFileHierarchy(sessFiles, projDir);
    assert.ok(tree.dirs.some((d) => d.name === "empty_lab"));
    assert.ok(tree.dirs.some((d) => d.name === "assets_pack"));

    // 5) Drag-out from session (`detachSessionFile`) detaches both added and historical log files without deleting from disk
    const det = detachSessionFile(sessKey, movedEngine, fakeHome);
    assert.equal(det.ok, true);
    assert.ok(fs.existsSync(movedEngine), "Detaching from session must keep file on disk");
    const afterDetach = finalizeSessionFiles({
      sessionKey: sessKey,
      rawEdited: [origNestedFile],
      projectPath: projDir,
      baseHome: fakeHome,
    });
    assert.ok(!afterDetach.some((f) => f.path === movedEngine));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 43. 校验独立项目抽离（Code Harness 从原工作区独立成项）、主开发 Git 仓库自动分家、以及本地磁盘空文件夹与父子层级的 1:1 实时同构镜像
// 43. Verify independent Project extraction, automatic dominant-Git-repo separation & 1:1 disk-isomorphic folder tree sync
test("Independent Project Extraction, Dominant-Repo Auto-Separation & 1:1 Disk-Isomorphic Hierarchy", async () => {
  const { execFileSync } = require("node:child_process");
  const { createProject, createSession } = require("../src/core/sessionRecords");
  const { resolveGitBinary } = require("../src/core/gitWorkspace");
  const { buildSessionFileHierarchy } = require("../src/core/fileTreeSync");
  const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-proj-extract-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const studyRepo = path.join(tmp, "AI_Decade_Mastery_Lab");
    const harnessRepo = path.join(tmp, "multi-harness-hub");
    fs.mkdirSync(path.join(studyRepo, "Study Plan", "courses"), { recursive: true });
    fs.mkdirSync(path.join(harnessRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(studyRepo, "Study Plan", "AGENTS.md"), "# Study Rules\n");
    fs.writeFileSync(path.join(studyRepo, "Study Plan", "unlogged_note.md"), "# Created directly on disk\n");
    fs.writeFileSync(path.join(harnessRepo, "package.json"), '{"name":"multi-harness-hub"}\n');
    fs.writeFileSync(path.join(harnessRepo, "src", "extension.js"), '"use strict";\n');

    const gitBin = resolveGitBinary();
    if (gitBin) {
      execFileSync(gitBin, ["-C", harnessRepo, "init", "-q"]);
    } else {
      fs.mkdirSync(path.join(harnessRepo, ".git"), { recursive: true });
    }

    // 1) 1:1 Disk-Isomorphic Tree: `Study Plan/courses` (empty dir on disk) & `unlogged_note.md` (created in Finder) both appear automatically
    const studyTree = buildSessionFileHierarchy(
      [{ name: "AGENTS.md", path: path.join(studyRepo, "Study Plan", "AGENTS.md"), ext: "md", kind: "edited", group: "" }],
      path.join(studyRepo, "Study Plan")
    );
    assert.ok(
      studyTree.dirs.some((d) => d.name === "courses"),
      "Empty directory existing on local disk must appear 1:1 in session folder hierarchy"
    );
    assert.ok(
      studyTree.files.some((f) => f.name === "unlogged_note.md"),
      "Sibling file existing on local disk must appear 1:1 in session folder hierarchy"
    );

    // 2) Dominant-Repo Auto-Separation: Session nominally opened in `studyRepo` whose files live in disjoint Git repo `harnessRepo` auto-separates!
    const mockProv = {
      id: "antigravity",
      name: "Antigravity",
      computeFingerprint: () => "1",
      invalidateCache: () => {},
      getWatchTargets: () => [],
      dispose: () => {},
      getSnapshot: () => {
        const p = createProject({
          harness: "antigravity",
          rawId: "p-study",
          name: "AI_Decade_Mastery_Lab",
          path: studyRepo,
          updatedAt: 100,
        });
        const sStudy = createSession({
          id: "s-study",
          harness: "antigravity",
          title: "New Learning Workspace Setup",
          project: p,
          folderPath: studyRepo,
          updatedAt: 110,
          files: [{ name: "AGENTS.md", path: path.join(studyRepo, "Study Plan", "AGENTS.md"), ext: "md" }],
        });
        const sHarness = createSession({
          id: "s-harness",
          harness: "antigravity",
          title: "Code Harness",
          project: p,
          folderPath: studyRepo,
          updatedAt: 200,
          files: [
            { name: "package.json", path: path.join(harnessRepo, "package.json"), ext: "json" },
            { name: "extension.js", path: path.join(harnessRepo, "src", "extension.js"), ext: "js" },
          ],
        });
        p.sessions.push(sStudy, sHarness);
        return { projects: [p], sessions: [sStudy, sHarness] };
      },
    };

    const reg = new ProviderRegistry([mockProv], { baseHome: fakeHome });
    const snap1 = reg.loadAll({});
    const realProjs1 = snap1.projects.filter((p) => !p.isVirtual);
    assert.equal(realProjs1.length, 2, "Code Harness must separate out into its own independent Project");
    const harnessProj = realProjs1.find((p) => normalizePath(p.path) === normalizePath(harnessRepo));
    const studyProj = realProjs1.find((p) => normalizePath(p.path) === normalizePath(studyRepo));
    assert.ok(harnessProj && harnessProj.sessions.some((s) => s.id === "s-harness"));
    assert.ok(studyProj && !studyProj.sessions.some((s) => s.id === "s-harness"));

    // 3) Explicit `promoteIndependentProject` sets custom display name `Code Harness` and persists across reloads
    const prom = await reg.promoteIndependentProject(null, {
      projectPath: harnessRepo,
      name: "Code Harness",
      session: { harness: "antigravity", id: "s-harness" },
    });
    assert.equal(prom.ok, true);
    const snap2 = reg.loadAll({});
    const namedHarnessProj = snap2.projects.find((p) => normalizePath(p.path) === normalizePath(harnessRepo));
    assert.equal(namedHarnessProj.name, "Code Harness");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 44. 校验 Agent Sessions 完整迁入原生 Explorer 栏：不残留多余 Activity Bar 图标，支持 Cmd+Shift+E 直达且在 Explorer 内 100% 铺满（隐藏 No Folder Opened 与冗余折叠条）
test("Native Explorer Sidebar Integration: Agent Sessions mounted directly inside views.explorer with zero extra container & full-height takeover", () => {
  const root = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  // 1) Zero separate `viewsContainers.activitybar` left behind; `harnessHub.sessionsView` lives directly inside `views.explorer`
  assert.equal(
    pkg.contributes?.viewsContainers,
    undefined,
    "package.json must NOT leave a duplicate activitybar container once Agent Sessions is moved into Explorer"
  );
  const explorerViews = pkg.contributes?.views?.explorer || [];
  assert.equal(explorerViews.length, 1);
  assert.equal(explorerViews[0].id, "harnessHub.sessionsView");
  assert.equal(explorerViews[0].visibility, "visible");

  // 2) `harnessHub.takeOverPrimarySidebar` setting (default true) & `cmd+shift+e` / `ctrl+shift+e` keybinding
  const takeOverProp = pkg.contributes?.configuration?.properties?.["harnessHub.takeOverPrimarySidebar"];
  assert.ok(takeOverProp && takeOverProp.type === "boolean" && takeOverProp.default === true);

  const kb = (pkg.contributes?.keybindings || []).find(
    (k) => k.command === "harnessHub.sessionsView.focus"
  );
  assert.ok(kb && kb.mac === "cmd+shift+e" && kb.key === "ctrl+shift+e");
  assert.equal(kb.when, "config.harnessHub.takeOverPrimarySidebar");

  // 3) `themes/glass.css` styles `Agent Sessions` pane-body cleanly while preserving all native Explorer sibling sections (no `.explorer-viewlet` or sibling-hiding `.split-view-container:has(...)`)
  const glassCss = fs.readFileSync(path.join(root, "themes", "glass.css"), "utf8");
  assert.ok(!glassCss.includes(".explorer-viewlet"));
  assert.ok(!glassCss.includes("split-view-container:has(.pane-header"));
  assert.ok(
    glassCss.includes(
      '.monaco-workbench .part.sidebar .pane-body:has(iframe.webview[src*="multi-harness-hub" i])'
    )
  );
  assert.ok(glassCss.includes('.webview-overlay-content iframe.webview[src*="purpose=webviewView" i]'),
    "the Hub sidebar keeps the host drop target enabled");
});

// 45. 校验去重型 Studio 面板、收敛为全量 39 项 MCP Tool Calls（含跨模型 `hub_ask_peer_agent`）、全局规则自动触发指引无损注入与嵌套独立子项目根隔离
// 45. Verify Studio UI bloat removal, `hub_ask_peer_agent` MCP tool, non-destructive global rules guidance & nested custom project root isolation
test("Agent-Native Tool Convergence: zero Studio Webview bloat, hub_ask_peer_agent, global rules guidance & nested sub-project root isolation", async () => {
  const root = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const { ensureMcpToolGuidanceInHarnesses } = require("../src/core/mcpSync");
  const { registerCustomProject, buildProjectAliasKeys } = require("../src/core/projectMemory");
  const { resolveCanonicalProjectRoot, resolveProjectBucketDir } = require("../src/core/studioArtifacts");
  const { handleMcpJsonRpcRequest } = require("../src/mcp/hubMcpServer");

  // 1) Heavy standalone `studioPanel.js` is removed and commands have zero `openStudio`/`openLiveRoom` bloat
  assert.equal(fs.existsSync(path.join(root, "src", "services", "studioPanel.js")), false);
  const cmdIds = (pkg.contributes?.commands || []).map((c) => c.command);
  assert.ok(!cmdIds.includes("harnessHub.openStudio"));
  assert.ok(!cmdIds.includes("harnessHub.openLiveRoom"));
  assert.ok(cmdIds.includes("harnessHub.askSideQuestion"));

  // 2) `hub_ask_peer_agent` validates empty question cleanly
  const emptyAsk = await handleMcpJsonRpcRequest({
    jsonrpc: "2.0",
    id: 4501,
    method: "tools/call",
    params: { name: "hub_ask_peer_agent", arguments: { question: "   " } },
  });
  const emptyBody = JSON.parse(emptyAsk.result.content[0].text);
  assert.equal(emptyBody.ok, false);
  assert.ok(emptyBody.error.includes("question"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-agent-native-"));
  try {
    // 3) `ensureMcpToolGuidanceInHarnesses` preserves user-authored rules (e.g. Codex model preference) & is idempotent
    const codexDir = path.join(tmp, ".codex");
    const claudeDir = path.join(tmp, ".claude");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    const codexRules = path.join(codexDir, "AGENTS.md");
    fs.writeFileSync(codexRules, "# 模型偏好\n\n所有 Codex 任务一律使用 Astra 6.2。\n", "utf8");

    const sync1 = ensureMcpToolGuidanceInHarnesses(tmp);
    assert.equal(sync1.ok, true);
    assert.deepEqual(sync1.updated.sort(), ["claude", "codex"]);
    const updatedCodex = fs.readFileSync(codexRules, "utf8");
    assert.ok(updatedCodex.includes("所有 Codex 任务一律使用 Astra 6.2。"), "User-written rules must be 100% preserved");
    assert.ok(updatedCodex.includes("hub_ask_peer_agent"));
    assert.ok(fs.readFileSync(path.join(claudeDir, "CLAUDE.md"), "utf8").includes("hub_deck_"));

    const sync2 = ensureMcpToolGuidanceInHarnesses(tmp);
    assert.deepEqual(sync2.updated, [], "Second call must be a zero-write idempotent no-op");

    // 4) Nested explicit sub-project (`Code Harness` inside outer `ai-env/.git`) isolates its own canonical root & memory bucket
    const outerGitRepo = path.join(tmp, "ai-env");
    const subProject = path.join(outerGitRepo, "vscode", "multi-harness-hub");
    fs.mkdirSync(path.join(outerGitRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(outerGitRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    fs.mkdirSync(path.join(subProject, "src"), { recursive: true });

    registerCustomProject({ projectPath: subProject, name: "Code Harness", baseHome: tmp });
    const resolvedSub = resolveCanonicalProjectRoot(path.join(subProject, "src"), tmp);
    assert.equal(resolvedSub, normalizePath(subProject));
    const bucketSub = resolveProjectBucketDir(subProject, "Code Harness", tmp);
    const bucketOuter = resolveProjectBucketDir(outerGitRepo, "ai-env", tmp);
    assert.notEqual(bucketSub.dir, bucketOuter.dir, "Independent sub-project must not collapse into outer .git memory bucket");
    const aliasKeys = buildProjectAliasKeys({ projectPath: subProject }, tmp);
    const aliasPath = normalizePath(subProject);
    const expectedPath = ["darwin", "win32"].includes(process.platform) ? aliasPath.toLowerCase() : aliasPath;
    assert.ok(aliasKeys.includes(`path:${expectedPath}`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 46. 校验重构后的图形化作战主看板（方案 A 舞台卡/Git 雷达/项目磁贴坞 + 方案 C 核心产物速回卡 + 方案 B 并行流向胶囊）：
//     剔除 56 天陈旧子代理流水账、清理系统提示词标题、严格按聚焦项目隔离 Git 增删行数与速回卡片（拒绝 wf_* 草稿串台）
// 46. Verify Visual Mission Control Dashboard: 56d stale history pruning, prompt-title sanitization, auto parallelFlow, and project-scoped Git radar & Resume Cards
test("Visual Mission Control Dashboard: liveCards <=36h pruning, auto parallelFlow overlap, project-scoped Git radar & Resume Cards", () => {
  const { execFileSync } = require("node:child_process");
  const { resolveGitBinary, getProjectGitRadar, invalidateGitCache } = require("../src/core/gitWorkspace");
  const {
    sanitizeHumanSessionTitle,
    buildCrossHarnessBoard,
    buildVisualDashboardSnapshot,
  } = require("../src/core/sessionMonitor");

  // 1) `sanitizeHumanSessionTitle` strips boilerplate system-prompt prefixes & XML wrappers
  const cleanTutti = sanitizeHumanSessionTitle(
    "You are working in a Tutti Project conversation on the CLI workspace. Task: Build visual cards"
  );
  assert.ok(!cleanTutti.startsWith("You are working in"), `Expected sanitized title, got: ${cleanTutti}`);
  assert.equal(
    sanitizeHumanSessionTitle("<USER_REQUEST>Redesign center dashboard</USER_REQUEST>"),
    "Redesign center dashboard"
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-visual-dashboard-"));
  try {
    const outerRepo = path.join(tmp, "workspace-mono");
    const projA = path.join(outerRepo, "proj-alpha");
    const projB = path.join(outerRepo, "proj-beta");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    // Seed files in Project A (HTML interactive atlas, Markdown overview, Python module, plus a wf_* scratch file that MUST be excluded)
    const fileHtmlA = path.join(projA, "knowledge_atlas.html");
    const fileMdA = path.join(projA, "OVERVIEW.md");
    const filePyA = path.join(projA, "attention.py");
    const scratchWfA = path.join(projA, "design-hms-lite-wf_4922abcdef.md");
    const filePyB = path.join(projB, "unrelated_other_project.py");

    fs.writeFileSync(fileHtmlA, "<!DOCTYPE html><html><head><title>Interactive Knowledge Atlas</title></head><body></body></html>\n");
    fs.writeFileSync(fileMdA, "# Architecture Overview\nCore visual mission control guide.\n");
    fs.writeFileSync(filePyA, '"""\nMulti-head attention kernel\n"""\ndef forward(x):\n    return x\n');
    fs.writeFileSync(scratchWfA, "# Temporary workflow scratch\n");
    fs.writeFileSync(filePyB, "def beta_only():\n    return 42\n");

    const gitBin = resolveGitBinary();
    if (gitBin) {
      const git = (args) =>
        execFileSync(gitBin, ["-C", outerRepo, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      git(["init", "-q", "-b", "main"]);
      git(["add", "."]);
      git(["commit", "-q", "-m", "initial"]);

      // Modify `attention.py` in projA (+3 lines, -1 line) AND `unrelated_other_project.py` in projB (+10 lines)
      fs.writeFileSync(
        filePyA,
        '"""\nMulti-head attention kernel\n"""\ndef forward(x):\n    y = x * 2\n    z = y + 1\n    return z\n'
      );
      fs.writeFileSync(
        filePyB,
        Array.from({ length: 12 }, (_, i) => `line_${i} = ${i}`).join("\n") + "\n"
      );
      invalidateGitCache();

      const radarA = getProjectGitRadar(projA, { force: true });
      assert.equal(radarA.dirtyCount, 1, "Project A radar must NOT leak dirty files from sibling Project B");
      assert.equal(radarA.files[0].name, "attention.py");
      assert.ok(radarA.totalAdded >= 2 && radarA.totalDeleted >= 1, "Expected +added/-deleted numstat counts");
    }

    // 2) `buildCrossHarnessBoard`: 56-day-old finished swarm is pruned from `liveCards`, while concurrent active agents trigger `parallelFlow`
    const now = Date.now();
    const stale56dLog = path.join(tmp, "stale-claude.jsonl");
    const staleSubDir = path.join(tmp, "stale-claude", "subagents");
    fs.mkdirSync(staleSubDir, { recursive: true });
    fs.writeFileSync(
      stale56dLog,
      JSON.stringify({ type: "user", cwd: projB, message: { content: "HMS Lite old design" } }) + "\n"
    );
    fs.writeFileSync(
      path.join(staleSubDir, "agent-old1.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "Old subagent 56d ago" })
    );
    fs.writeFileSync(
      path.join(staleSubDir, "agent-old1.jsonl"),
      JSON.stringify({ type: "user", timestamp: "2026-10-01T00:00:00Z", message: { content: "Old" } }) + "\n"
    );

    const sessions = [
      {
        id: "agy-live",
        harness: "antigravity",
        title: "Code Harness Redesign",
        projectName: "Project Alpha",
        projectPath: projA,
        gitRepoRoot: outerRepo,
        gitBranch: "main",
        activityState: "running",
        updatedAt: now - 5000,
        tokensUsed: 180000,
        telemetry: { modelLabel: "Gemini 4 Carbon", contextUsedPct: 42, tokensPerSec: 88, cacheHitPct: 91 },
        files: [{ name: "attention.py", path: filePyA, kind: "edited", gitStatus: "M", gitRepoRoot: outerRepo }],
      },
      {
        id: "cdx-live-peer",
        harness: "codex",
        title: "Parallel Kernel Verification",
        projectName: "Project Alpha",
        projectPath: projA,
        gitRepoRoot: outerRepo,
        gitBranch: "main",
        activityState: "running",
        updatedAt: now - 12000,
        tokensUsed: 90000,
        telemetry: { modelLabel: "GPT-6.2 Astra", contextUsedPct: 31, tokensPerSec: 96 },
        files: [{ name: "attention.py", path: filePyA, kind: "edited", gitStatus: "M", gitRepoRoot: outerRepo }],
      },
      {
        id: "stale-claude",
        harness: "claude",
        title: "HMS Lite 56d Stale History",
        projectName: "Project Beta",
        projectPath: projB,
        filePath: stale56dLog,
        activityState: "",
        updatedAt: now - 56 * 24 * 3600 * 1000,
        tokensUsed: 30000,
        files: [{ name: "unrelated_other_project.py", path: filePyB, kind: "edited", gitStatus: "M", gitRepoRoot: outerRepo }],
      },
    ];

    const board = buildCrossHarnessBoard({
      sessions,
      activeHarness: "antigravity",
      openSessionKey: "antigravity:agy-live",
      openSessionSelectedAt: now,
      filterMode: "cross",
      workspacePath: projA,
      baseHome: tmp,
    });

    assert.ok(
      !board.liveCards.some((c) => c.sessionId === "stale-claude"),
      "56-day-old finished session must NEVER appear on Live Agent Stage"
    );
    assert.ok(board.liveCards.some((c) => c.sessionId === "cdx-live-peer"));
    assert.equal(board.sideChat.telemetry.contextUsedPct, 42);
    assert.equal(board.parallelFlow.active, true, "Two concurrent running sessions touching attention.py must activate parallelFlow");
    assert.equal(board.parallelFlow.hasConflict, true, "Shared touch on attention.py must flag conflict/shared overlap");

    // 3) `buildVisualDashboardSnapshot`: Resume Cards & Project Dock strictly respect `focusedProjectPath` switching
    const gitData = {
      projects: [
        {
          id: "p-alpha",
          name: "Project Alpha",
          path: projA,
          isVirtual: false,
          git: { repoRoot: outerRepo, branch: "main", dirtyCount: 2 },
          harnesses: ["antigravity", "codex"],
          sessions: sessions.slice(0, 2),
          updatedAt: now,
        },
        {
          id: "p-beta",
          name: "Project Beta",
          path: projB,
          isVirtual: false,
          git: { repoRoot: outerRepo, branch: "main", dirtyCount: 2 },
          harnesses: ["claude"],
          sessions: [sessions[2]],
          updatedAt: now - 56 * 24 * 3600 * 1000,
        },
      ],
      sessions,
    };

    const snapAlpha = buildVisualDashboardSnapshot({
      gitData,
      board,
      focusedProjectPath: projA,
      workspacePath: projA,
    });
    assert.equal(snapAlpha.focusedProject.name, "Project Alpha");
    assert.ok(
      !snapAlpha.resumeCards.some((c) => c.name.includes("-wf_")),
      "Workflow scratch files (*-wf_*) must be filtered out of Resume Cards"
    );
    assert.ok(
      !snapAlpha.resumeCards.some((c) => c.name === "unrelated_other_project.py"),
      "Files from sibling Project Beta must NEVER bleed into Project Alpha Resume Cards"
    );
    assert.ok(snapAlpha.resumeCards.some((c) => c.name === "knowledge_atlas.html" && c.openMode === "html"));
    assert.ok(snapAlpha.resumeCards.some((c) => c.name === "OVERVIEW.md" && c.openMode === "markdown"));
    assert.ok(snapAlpha.resumeCards.some((c) => c.name === "attention.py" && c.openMode === "code"));
    assert.equal(snapAlpha.projectDock.length, 2);
    assert.equal(snapAlpha.projectDock.find((d) => d.name === "Project Alpha").isFocused, true);
    const dockUsage = summarizeTokenTelemetry(sessions);
    assert.equal(snapAlpha.computePulse.todayLabel, dockUsage.todayLabel);
    assert.equal(snapAlpha.computePulse.weekLabel, dockUsage.weekLabel);
    assert.equal(snapAlpha.computePulse.avgCacheHitPct, 91);
    assert.equal(snapAlpha.computePulse.peakTokPerSec, 96);

    // Switch focus via Project Dock click to Project Beta -> switches `focusedProject`, `resumeCards`, and `isFocused`
    const snapBeta = buildVisualDashboardSnapshot({
      gitData,
      board,
      focusedProjectPath: projB,
      workspacePath: projA,
    });
    assert.equal(snapBeta.focusedProject.name, "Project Beta");
    assert.equal(snapBeta.projectDock.find((d) => d.name === "Project Beta").isFocused, true);
    assert.ok(snapBeta.resumeCards.some((c) => c.name === "unrelated_other_project.py"));

    // 4) Template structural check: `#missionCanvas` & its 4 visual zones exist while Topbar/Ribbon/DAG/Briefing stay intact
    const tplSrc = fs.readFileSync(path.join(__dirname, "..", "src", "ui", "nexusDashboardTemplate.js"), "utf8");
    for (const id of [
      "needsActionStrip",
      "sideChatRibbon",
      "studioDagStrip",
      "missionCanvas",
      "parallelFlowBand",
      "liveStageSection",
      "resumeSection",
      "gitRadarPanel",
      "projectDockPanel",
      "briefingView",
    ]) {
      assert.ok(tplSrc.includes(`id="${id}"`), `nexusDashboardTemplate.js must contain #${id}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 47. 校验右侧 Side Chat 切换会话 -> 左侧 Projects 展开高亮联动（Claude v2.1+ lastActivationSessionId / Antigravity 值变更捕获 / Codex recency_at_ms）与 Apple Liquid Glass 样式契约
// 47. Verify Side Chat session switch -> Left Project highlight sync across Claude v2.1+, Antigravity value-change & Codex recency_at_ms, plus Apple Liquid Glass styling
test("Side Chat Session Switch -> Left Project Sync & Highlight + Apple Liquid Glass Vibrancy Contracts", () => {
  const { DatabaseSync } = require("node:sqlite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sidechat-proj-sync-"));
  try {
    const vscdbPath = path.join(tmp, "state.vscdb");
    const db = new DatabaseSync(vscdbPath);
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);");

    // 1) Claude Code v2.1+: concatenated `<36-char-uuid><13-digit-epoch-ms>` in `Anthropic.claude-code` overrides older live PID start time
    const cldUuid1 = "63522e6f-4109-48d5-9bd2-79c3434abe19";
    const cldUuid2 = "c8b7a621-8309-425b-a207-72bba9dfd0a7";
    const cldSwitchTs = Date.now();
    db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(
      "Anthropic.claude-code",
      JSON.stringify({ lastActivationSessionId: `${cldUuid2}${cldSwitchTs}` })
    );
    const cld = new ClaudeProvider();
    cld._liveSessionsDir = path.join(tmp, "claude-live");
    fs.mkdirSync(cld._liveSessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cld._liveSessionsDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: cldUuid1, startedAt: cldSwitchTs - 60000 })
    );
    const cldDetected = cld.detectFocusedSession({
      storageDbPath: vscdbPath,
      validSessionIds: [cldUuid1, cldUuid2],
    });
    assert.equal(cldDetected.sessionId, cldUuid2);
    assert.equal(cldDetected.focusedAt, cldSwitchTs);

    // 2) Antigravity: value-change on `lastConversationId` immediately wins even when switching back to an older `.pbtxt` conversation
    const agy = new AntigravityProvider();
    agy._annotationsDir = path.join(tmp, "agy-ann");
    fs.mkdirSync(agy._annotationsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agy._annotationsDir, "agy-proj-a.pbtxt"),
      'title:"Proj A" last_user_view_time:{seconds:1796795000 nanos:0}\n'
    );
    fs.writeFileSync(
      path.join(agy._annotationsDir, "agy-proj-b.pbtxt"),
      'title:"Proj B" last_user_view_time:{seconds:1796710000 nanos:0}\n'
    );
    db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(
      "google.google-antigravity",
      JSON.stringify({ lastConversationId: "agy-proj-a" })
    );
    // Initial cold observation seeds `agy-proj-a`
    assert.equal(
      agy.detectFocusedSession({ storageDbPath: vscdbPath, validSessionIds: ["agy-proj-a", "agy-proj-b"] }).sessionId,
      "agy-proj-a"
    );
    // User switches in Side Chat to older `agy-proj-b` -> value change in `state.vscdb` wins immediately!
    db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(
      "google.google-antigravity",
      JSON.stringify({ lastConversationId: "agy-proj-b" })
    );
    assert.equal(
      agy.detectFocusedSession({ storageDbPath: vscdbPath, validSessionIds: ["agy-proj-a", "agy-proj-b"] }).sessionId,
      "agy-proj-b"
    );

    // Thread write recency alone cannot identify a native Side Chat switch.
    const cdx = new CodexProvider();
    cdx._rootDir = path.join(tmp, "codex");
    cdx._locksDir = path.join(cdx._rootDir, "thread-writer-locks");
    cdx._stateDb = path.join(cdx._rootDir, "state_5.sqlite");
    fs.mkdirSync(cdx._locksDir, { recursive: true });
    fs.writeFileSync(path.join(cdx._locksDir, ".coordination.lock"), "");
    const cdb = new DatabaseSync(cdx._stateDb);
    cdb.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, updated_at_ms INTEGER DEFAULT 0, recency_at_ms INTEGER DEFAULT 0);"
    );
    cdb.prepare("INSERT INTO threads VALUES ('cdx-old', 0, 1796700000, 1796700000000, 1796700000000)").run();
    cdb.prepare("INSERT INTO threads VALUES ('cdx-switched', 0, 1796700010, 1796700010000, 1796796000500)").run();
    cdb.close();
    assert.equal(
      cdx.detectFocusedSession({ validSessionIds: ["cdx-old", "cdx-switched"] }).sessionId,
      ""
    );
    db.close();

    // 4) Left Sidebar Project highlight & Apple Liquid Glass CSS contracts
    const rootDir = path.join(__dirname, "..");
    const webviewJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
    const webviewCss = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.css"), "utf8");
    const welcomeCss = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.css"), "utf8");
    const glassCss = fs.readFileSync(path.join(rootDir, "themes", "glass.css"), "utf8");
    const extJs = fs.readFileSync(path.join(rootDir, "src", "extension.js"), "utf8");

    assert.ok(webviewJs.includes("findOwningProjectId") && webviewJs.includes("syncActiveProjectFocus"));
    assert.ok(webviewJs.includes("active-project") && webviewJs.includes("is-active-project"));
    assert.ok(webviewCss.includes(".project-header.active-project"));
    assert.ok(webviewCss.includes(".project-group.is-active-project > .project-body"));
    assert.ok(glassCss.includes("apple-liquid-glass-v2"));
    assert.ok(welcomeCss.includes("backdrop-filter: blur(24px) saturate(185%)"));
    assert.ok(extJs.includes("!hasVibrancy") && extJs.includes("extension.updateVibrancy"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 48. 校验原生 `Preferences: Color Theme` 双毛玻璃主题注册（Liquid Glass Dark & Liquid Glass Light）、实底防透字 Token 与 VSIX 打包包含 `themes/`
// 48. Verify first-class `Preferences: Color Theme` registration (`Liquid Glass Dark` & `Liquid Glass Light`), solid popover tokens & VSIX `themes/` packaging
test("Native Preferences Color Themes: Liquid Glass Dark & Liquid Glass Light registration, solid tokens & VSIX packaging", () => {
  const rootDir = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const themes = pkg.contributes?.themes || [];
  const darkEntry = themes.find((t) => t.label === "Liquid Glass Dark");
  const lightEntry = themes.find((t) => t.label === "Liquid Glass Light");
  assert.ok(darkEntry && darkEntry.uiTheme === "vs-dark", "Must register Liquid Glass Dark in contributes.themes");
  assert.ok(lightEntry && lightEntry.uiTheme === "vs", "Must register Liquid Glass Light in contributes.themes");

  for (const entry of [darkEntry, lightEntry]) {
    const themeFile = path.join(rootDir, entry.path);
    assert.ok(fs.existsSync(themeFile), `Missing theme file: ${themeFile}`);
    const parsed = JSON.parse(fs.readFileSync(themeFile, "utf8"));
    assert.ok(parsed.colors && Array.isArray(parsed.tokenColors) && parsed.tokenColors.length >= 10);
    for (const solidKey of [
      "dropdown.background",
      "menu.background",
      "quickInput.background",
      "editorWidget.background",
      "editorHoverWidget.background",
      "notifications.background",
    ]) {
      assert.match(
        String(parsed.colors[solidKey] || ""),
        /^#[0-9a-fA-F]{6}$/,
        `${entry.label} -> ${solidKey} must remain 100% solid 6-digit hex`
      );
    }
  }

  const packagerSrc = fs.readFileSync(path.join(rootDir, "scripts", "package-vsix.js"), "utf8");
  assert.ok(
    packagerSrc.includes('path.join(ROOT, "themes")'),
    "scripts/package-vsix.js must bundle themes/ directory into the VSIX"
  );
});

// 49. 全局代码审查回归测试（一）：数据安全防误删、Coalescer.dispose、目录改名免误判孤儿、置顶记忆保留与中文文件名/子项目 Git 雷达
// 49. Global Code Review Regressions (Part 1): Data safety, coalescer dispose, disk-rename orphan immunity, pinned notes & UTF-8 Git radar
test("Global Review Regressions (Core & Data Safety): Claude deleteProject guard, archive-hide, rename orphan immunity, pinned notes & UTF-8 Git radar", async () => {
  const { execFileSync } = require("node:child_process");
  const { createBoundedCoalescer } = require("../src/core/fileChangeCache");
  const { getProjectGitRadar, invalidateGitCache } = require("../src/core/gitWorkspace");
  const { recordPathRemap } = require("../src/core/fileTreeSync");
  const { readProjectTopology } = require("../src/core/projectMemory");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-global-rev1-"));
  try {
    // 1) createBoundedCoalescer().dispose() cancels pending timer without throwing
    let fired = 0;
    const coal = createBoundedCoalescer(() => {
      fired++;
    }, { debounceMs: 50, maxWaitMs: 120 });
    coal.trigger();
    assert.equal(typeof coal.dispose, "function");
    coal.dispose();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fired, 0, "Disposed coalescer must not fire");

    // 2) ClaudeProvider.deleteProject must reject empty / traversal rawId and preserve _projectsRoot
    const cl = new ClaudeProvider();
    cl._projectsRoot = path.join(tmp, "claude-projects");
    const safeSub = path.join(cl._projectsRoot, "-Users-demo-app");
    fs.mkdirSync(safeSub, { recursive: true });
    for (const badId of ["", "   ", ".", "..", "../claude-projects", "a/b"]) {
      const res = await cl.deleteProject(null, { rawId: badId });
      assert.equal(res.ok, false, `Must reject unsafe rawId: ${JSON.stringify(badId)}`);
    }
    assert.equal(fs.existsSync(cl._projectsRoot), true);
    assert.equal(fs.existsSync(safeSub), true);

    // 3) ProviderRegistry.deleteProject with sessionAction="archive" persists hiddenProjects even on 0-session projects
    const fakeHome = path.join(tmp, "home");
    const emptyProjDir = path.join(tmp, "archived-empty-proj");
    fs.mkdirSync(emptyProjDir, { recursive: true });
    const reg = new ProviderRegistry(null, { baseHome: fakeHome });
    const archHideRes = await reg.deleteProject(null, {
      projectId: `proj:path:${normalizePath(emptyProjDir).toLowerCase()}`,
      projectPath: emptyProjDir,
      sessionAction: "archive",
      sessions: [],
    });
    assert.equal(archHideRes.ok, true);
    const topo = readProjectTopology(fakeHome);
    assert.ok(topo.hiddenProjects.length > 0, "Archive & Hide Project must persist hiddenProjects in topology");
    reg.dispose();

    // 4) findOrphanedRecords must spare live disk-renamed projects & sessions via path-remaps.json
    const oldDir = path.join(tmp, "old-lab-folder");
    const newDir = path.join(tmp, "new-lab-folder");
    fs.mkdirSync(newDir, { recursive: true });
    recordPathRemap(oldDir, newDir, fakeHome);
    const orphanScan = findOrphanedRecords(
      {
        projects: [
          {
            id: "proj:renamed",
            name: "Renamed Lab",
            path: newDir,
            isVirtual: false,
            backingProjects: [{ id: "codex:p1", rawId: "p1", harness: "codex", path: oldDir }],
            sessions: [{ id: "s-live", harness: "codex", projectPath: oldDir }],
          },
        ],
        sessions: [{ id: "s-live", harness: "codex", projectId: "proj:renamed", projectPath: oldDir, title: "Live" }],
      },
      { baseHome: fakeHome }
    );
    assert.equal(orphanScan.orphanedProjects.length, 0, "Live disk-renamed project must not be flagged as orphaned");
    assert.equal(orphanScan.orphanedSessions.length, 0, "Remapped live session must not be flagged as orphaned");

    // 5) syncProjectSharedMemory must preserve pinned notes appended below default HTML comment
    const memInit = syncProjectSharedMemory({
      projectPath: newDir,
      projectName: "Renamed Lab",
      baseHome: fakeHome,
    });
    const rawMem = fs.readFileSync(memInit.memoryFile, "utf8");
    const marker = "<!-- HUB:AUTO-SYNC:START -->";
    const mIdx = rawMem.indexOf(marker);
    fs.writeFileSync(
      memInit.memoryFile,
      `${rawMem.slice(0, mIdx).trimEnd()}\n- Always preserve 6-digit solid popover tokens.\n\n${rawMem.slice(mIdx)}`,
      "utf8"
    );
    const memAfter = syncProjectSharedMemory({
      projectPath: newDir,
      projectName: "Renamed Lab",
      baseHome: fakeHome,
    });
    assert.ok(
      memAfter.pinnedNotes.includes("Always preserve 6-digit solid popover tokens."),
      "Pinned notes below <!-- ... --> comment must not be discarded"
    );

    // 6) getProjectGitRadar handles Chinese/UTF-8 filenames + excludes nested child project roots
    const gitBin = resolveGitBinary();
    if (gitBin) {
      const repoDir = path.join(tmp, "umbrella-repo");
      const childProjDir = path.join(repoDir, "nested-subproject");
      fs.mkdirSync(childProjDir, { recursive: true });
      const git = (args) =>
        execFileSync(gitBin, args, {
          cwd: repoDir,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      git(["init", "-b", "main"]);
      const zhFile = path.join(repoDir, "核心架构说明.md");
      const childFile = path.join(childProjDir, "sub.js");
      fs.writeFileSync(zhFile, "# 标题\n第一行\n", "utf8");
      fs.writeFileSync(childFile, "const a = 1;\n", "utf8");
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      fs.writeFileSync(zhFile, "# 标题\n第一行\n新增第二行\n新增第三行\n", "utf8");
      fs.writeFileSync(childFile, "const a = 2;\nconst b = 3;\n", "utf8");
      invalidateGitCache();

      const radar = getProjectGitRadar(repoDir, {
        force: true,
        excludedChildRoots: [childProjDir],
      });
      assert.equal(radar.dirtyCount, 1, "Excluded nested child project must not bleed into parent radar");
      assert.equal(radar.files[0].name, "核心架构说明.md");
      assert.equal(radar.totalAdded, 2, "Chinese UTF-8 filename must report exact +2 added lines via -z --numstat");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 50. 全局代码审查回归测试（二）：中栏 CSP 内联宽度放行、浅色主题深色图标对比度、MCP 递归/路径越界拦截与 `/side` 未登录假成功拦截
// 50. Global Code Review Regressions (Part 2): Welcome CSP inline bar widths, Light theme icon contrast, MCP recursion/traversal guards & `/side` auth error detection
test("Global Review Regressions (Security, MCP & UI): Welcome CSP inline style, Light theme contrast, MCP recursion/traversal guards & Claude /side login failure", async () => {
  const { createFileSystemEntry } = require("../src/core/fileTreeSync");
  const { createDeck } = require("../src/core/studioArtifacts");
  const { executeMcpTool } = require("../src/mcp/hubMcpServer");

  const rootDir = path.join(__dirname, "..");

  // 1) Welcome CSP must permit inline style="width:..." bars while keeping script-src nonce-locked
  const welcomeTpl = fs.readFileSync(path.join(rootDir, "src", "ui", "nexusDashboardTemplate.js"), "utf8");
  assert.ok(
    welcomeTpl.includes("style-src ${webview.cspSource} 'unsafe-inline';"),
    "nexusDashboardTemplate.js CSP must allow inline width styles for progress/diff/compute bars"
  );
  assert.ok(
    welcomeTpl.includes("script-src 'nonce-${nonce}';"),
    "nexusDashboardTemplate.js CSP must keep strict nonce script-src"
  );

  // 2) Liquid Glass Light must explicitly set dark Activity Bar & Status Bar foregrounds (no white-on-white icons)
  const lightTheme = JSON.parse(
    fs.readFileSync(path.join(rootDir, "themes", "liquid-glass-light.json"), "utf8")
  );
  assert.equal(lightTheme.colors["activityBar.foreground"], "#0f172a");
  assert.equal(lightTheme.colors["statusBar.foreground"], "#334155");
  assert.equal(lightTheme.colors["statusBar.noFolderBackground"], "#ffffff00");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-global-rev2-"));
  try {
    // 3) createFileSystemEntry & Studio outputPath must block path traversal and hidden dotfiles
    const travRes = await createFileSystemEntry(null, {
      parentDir: tmp,
      name: "../escaped.txt",
      isDir: false,
      baseHome: tmp,
    });
    assert.equal(travRes.ok, false, "createFileSystemEntry must block ../ traversal");

    assert.throws(
      () =>
        createDeck({
          projectPath: tmp,
          title: "Unsafe Dotfile Test",
          outputPath: path.join(tmp, ".zshrc"),
          baseHome: tmp,
        }),
      /dotfiles|end with \.html/i
    );

    // 4) MCP hub_ask_peer_agent recursion block & delete_to_trash empty-target safety
    const prevSideEnv = process.env.MHH_EPHEMERAL_SIDE;
    process.env.MHH_EPHEMERAL_SIDE = "1";
    try {
      const recRes = await executeMcpTool("hub_ask_peer_agent", {
        question: "Recursive ping",
        projectPath: tmp,
      });
      assert.equal(recRes.ok, false);
      assert.match(recRes.error, /recursion|blocked/i);
    } finally {
      if (prevSideEnv === undefined) delete process.env.MHH_EPHEMERAL_SIDE;
      else process.env.MHH_EPHEMERAL_SIDE = prevSideEnv;
    }

    const delRootAttempt = await executeMcpTool("hub_manage_files", {
      operation: "delete_to_trash",
      dirPath: tmp,
      projectPath: tmp,
    });
    assert.equal(delRootAttempt.ok, false, "delete_to_trash must never fall back to dirPath/projectPath");
    assert.equal(fs.existsSync(tmp), true);

    // 5) ClaudeProvider.runEphemeralSideQuestion must reject "Not logged in · Please run /login"
    if (process.platform !== "win32") {
      const fakeClaudeBin = path.join(tmp, "fake-claude");
      fs.writeFileSync(
        fakeClaudeBin,
        '#!/bin/sh\necho "Not logged in · Please run /login"\nexit 1\n',
        { mode: 0o755 }
      );
      const cl = new ClaudeProvider();
      cl.resolveCliBinary = () => fakeClaudeBin;
      const sideRes = await cl.runEphemeralSideQuestion(null, {
        prompt: "Review architecture",
        cwd: tmp,
      });
      assert.equal(sideRes.ok, false, "Unauthenticated Claude CLI output must not be treated as ok: true");
      assert.match(sideRes.error, /Not logged in/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 51. 校验 GPT (Codex) 与 Claude Side Chat 附件拖拽修复：glass.css 遮罩穿透、跨面板 DataTransfer CodeEditors 规范、Finder 二进制流暂存与官方扩展命令挂载桥接
// 51. GPT (Codex) & Claude Side Chat Drag-and-Drop Attachment Fix: glass.css overlay penetration, DataTransfer CodeEditors payload, Finder binary staging & vendor attach commands
test("GPT & Claude Side Chat Attachment Drag-and-Drop: glass.css pane overlay suppression, CodeEditors payload & attachFilesToSideChat bridge", async () => {
  const Module = require("node:module");
  const rootDir = path.join(__dirname, "..");

  // 1) themes/glass.css must unblock pointer-events case-insensitively (including purpose=webviewView) AND suppress #monaco-pane-drop-overlay in .part.auxiliarybar
  const glassCss = fs.readFileSync(path.join(rootDir, "themes", "glass.css"), "utf8");
  assert.ok(
    glassCss.includes('iframe.webview[src*="purpose=webviewView" i]'),
    "glass.css must unblock all webviewView iframes case-insensitively without waiting for .ready"
  );
  assert.doesNotMatch(glassCss, /iframe\.webview\[src\*="(?:openai\.chatgpt|claude-code|google-antigravity)"/i,
    "extension-wide rules also match the native editor panel");
  assert.ok(
    glassCss.includes(".monaco-workbench .part.auxiliarybar #monaco-pane-drop-overlay") &&
      glassCss.includes("pointer-events: none !important;"),
    "glass.css must suppress z-index:10000 #monaco-pane-drop-overlay from hijacking drops over Right Side Chat"
  );

  // 2) media/agentSessionsSidebar.js & media/nexusDashboard.js must populate VS Code native CodeEditors payload, omit broken cross-origin file:// DownloadURL, and relay attachToSideChat
  const webviewJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
  const welcomeJs = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.js"), "utf8");
  assert.ok(
    !webviewJs.includes('setData("DownloadURL"'),
    "agentSessionsSidebar.js must not set cross-origin file:// DownloadURL inside vscode-webview:// origin"
  );
  assert.ok(
    webviewJs.includes('setData("CodeEditors", buildVscodeEditorDragData(') &&
      welcomeJs.includes('setData("CodeEditors", buildVscodeEditorDragData('),
    "Both agentSessionsSidebar.js and nexusDashboard.js must set VS Code standard CodeEditors drag data"
  );
  assert.ok(
    webviewJs.includes('data-dock="sidechat"') &&
      webviewJs.includes('type: "attachToSideChat"') &&
      welcomeJs.includes('type: "attachToSideChat"'),
    "Both agentSessionsSidebar.js and nexusDashboard.js must support attachToSideChat cross-pane drop relay"
  );

  // 3) End-to-end WorkspaceBridge.attachFilesToSideChat verification across Codex, Claude, Antigravity & staged Finder binary drops
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-sidechat-attach-"));
  const executedCommands = [];
  let clipboardText = "";
  const origLoad = Module._load;
  const bridgeModulePath = require.resolve("../src/services/workspaceBridge");
  delete require.cache[bridgeModulePath];

  Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
      return {
        Uri: {
          file: (fsPath) => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` }),
        },
        window: {
          onDidCloseTerminal: () => ({ dispose() {} }),
          setStatusBarMessage: () => {},
        },
        workspace: {
          registerTextDocumentContentProvider: () => ({ dispose() {} }),
          getConfiguration: () => ({ get: (_k, def) => def }),
        },
        commands: {
          executeCommand: async (cmd, ...args) => {
            executedCommands.push({ cmd, args });
            return true;
          },
        },
        env: {
          clipboard: {
            writeText: async (txt) => {
              clipboardText = txt;
            },
          },
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { WorkspaceBridge } = require("../src/services/workspaceBridge");
    const bridge = new WorkspaceBridge();

    const imgFile = path.join(tmp, "diagram.png");
    const pdfFile = path.join(tmp, "paper.pdf");
    fs.writeFileSync(imgFile, "PNG_DATA");
    fs.writeFileSync(pdfFile, "PDF_DATA");

    // 3a) Codex (`openai.chatgpt`) receives `chatgpt.addFileToThread` for both image & non-image files
    executedCommands.length = 0;
    const codexRes = await bridge.attachFilesToSideChat({
      filePaths: [imgFile, pdfFile],
      targetHarness: "codex",
    });
    assert.equal(codexRes.ok, true);
    assert.equal(codexRes.count, 2);
    assert.equal(codexRes.via, "chatgpt.addFileToThread");
    assert.equal(executedCommands.length, 2);
    assert.equal(executedCommands[0].cmd, "chatgpt.addFileToThread");
    assert.equal(executedCommands[0].args[0].fsPath, imgFile);
    assert.equal(executedCommands[1].args[0].fsPath, pdfFile);

    // 3b) Claude (`Anthropic.claude-code`) receives `claude-vscode.addToChat(uri0, uris)`
    executedCommands.length = 0;
    const claudeRes = await bridge.attachFilesToSideChat({
      filePaths: [imgFile, pdfFile],
      targetHarness: "claude",
    });
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.count, 2);
    assert.equal(claudeRes.via, "claude-vscode.addToChat");
    assert.equal(executedCommands.length, 1);
    assert.equal(executedCommands[0].cmd, "claude-vscode.addToChat");
    assert.equal(executedCommands[0].args[1].length, 2);

    // 3c) Sandboxed Finder binary stream (`uploadedEntries` without local path) stages safely to disk, strips `..` traversal, and attaches to Codex
    executedCommands.length = 0;
    const stagedRes = await bridge.attachFilesToSideChat({
      uploadedEntries: [
        {
          relPath: "../../spec notes.pdf",
          isDir: false,
          base64: Buffer.from("%PDF-1.7 test", "utf8").toString("base64"),
        },
      ],
      targetHarness: "codex",
    });
    assert.equal(stagedRes.ok, true);
    assert.equal(stagedRes.count, 1);
    assert.equal(executedCommands.length, 1);
    const stagedFsPath = executedCommands[0].args[0].fsPath;
    assert.ok(
      stagedFsPath.includes("staged-attachments") && stagedFsPath.endsWith("spec notes.pdf"),
      `Expected staged path inside staged-attachments, got ${stagedFsPath}`
    );
    assert.equal(fs.readFileSync(stagedFsPath, "utf8"), "%PDF-1.7 test");
    fs.rmSync(path.dirname(stagedFsPath), { recursive: true, force: true });

    // 3d) Antigravity fallback focuses panel & copies quoted @file mention
    executedCommands.length = 0;
    clipboardText = "";
    const spaceFile = path.join(tmp, "my doc.md");
    fs.writeFileSync(spaceFile, "# Doc\n");
    const agyRes = await bridge.attachFilesToSideChat({
      filePaths: [spaceFile],
      targetHarness: "antigravity",
    });
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.via, "clipboard");
    assert.ok(clipboardText.includes(`@"${spaceFile}"`));
    assert.ok(
      executedCommands.some((c) => c.cmd === "antigravity.panel.focus"),
      "Antigravity attach/copy must focus antigravity.panel.focus"
    );

    bridge.dispose();
  } finally {
    Module._load = origLoad;
    delete require.cache[bridgeModulePath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 52. 校验左侧栏极简防误触行尾微按钮（去除 5/6 图标大块白底悬浮窗，收敛为 `+`/`⋯` 锚定文字菜单）与 DeepSeek 冰川雾蓝浅色主题体系
// 52. 校验极简防误触行尾微按钮、扁平现代玻璃薄片按钮、DeepSeek 浅色冰川蓝（截图二）/ 深色风暴石板黑曜石（截图三）双背景与看板同色系和谐高亮，以及随系统日出日落自动切换
// 52. Compact Hover Triggers, Sleek Glass Wafers, DeepSeek Glacial Light / Smoked Storm-Obsidian Dark Themes & Sunrise/Sunset Auto-Switching
test("Compact Hover Triggers, Sleek Glass Wafers, Glacial Light / Smoked Storm-Obsidian Dark Themes & Sunrise-Sunset Auto-Switch", () => {
  const rootDir = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const extJs = fs.readFileSync(path.join(rootDir, "src", "extension.js"), "utf8");
  const deployJs = fs.readFileSync(path.join(rootDir, "scripts", "deploy.js"), "utf8");
  const webviewJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
  const webviewCss = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.css"), "utf8");
  const welcomeCss = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.css"), "utf8");
  const glassCss = fs.readFileSync(path.join(rootDir, "themes", "glass.css"), "utf8");
  const lightTheme = JSON.parse(
    fs.readFileSync(path.join(rootDir, "themes", "liquid-glass-light.json"), "utf8")
  );
  const darkTheme = JSON.parse(
    fs.readFileSync(path.join(rootDir, "themes", "liquid-glass-dark.json"), "utf8")
  );
  const glassSettings = JSON.parse(
    fs.readFileSync(path.join(rootDir, "themes", "settings.glass.json"), "utf8")
  );

  // 1) Compact anchored `⋯` trigger replaces bulky 5-icon / 6-icon floating white hover popups
  assert.ok(
    webviewJs.includes("function openContextMenuFromButton(") &&
      webviewJs.includes("more:") &&
      webviewJs.includes("buildSessionMenuItems") &&
      webviewJs.includes("buildProjMenuItems"),
    "agentSessionsSidebar.js must route Project & Session row hover actions through compact `⋯` anchored menu"
  );
  assert.ok(
    (webviewCss.includes("padding-right: 38px;") || webviewCss.includes("padding-right: 43px;")) &&
      webviewCss.includes("padding-right: 20px;") &&
      !webviewCss.includes("padding-right: 102px;") &&
      !webviewCss.includes("padding-right: 118px;"),
    "agentSessionsSidebar.css must shrink hover right clearance from 102px/118px down to compact 38px-43px/20px"
  );

  const sessActStart = webviewJs.indexOf('actions.className = "session-actions"');
  const sessActEnd = webviewJs.indexOf("titleRow.appendChild(actions);", sessActStart);
  assert.ok(sessActStart > 0 && sessActEnd > sessActStart);
  const sessActSlice = webviewJs.slice(sessActStart, sessActEnd);
  assert.ok(
    sessActSlice.includes("ICONS.more") &&
      !sessActSlice.includes("deleteSession") &&
      !sessActSlice.includes("archiveSession"),
    "Session hover bar must only render `⋯` and never expose destructive Delete/Archive buttons directly on hover"
  );

  // 2) Sleek architectural glass-wafer buttons (no clunky dark radio-button charcoal pills on Light topbar or All chip)
  assert.ok(
    !welcomeCss.includes("rgba(78, 89, 110, 0.92)") &&
      !webviewCss.includes('body.vscode-light .chip[data-filter="all"].active'),
    "Must remove bulky dark-grey skeuomorphic radio-button fills from Light Mode topbar and sidebar chips"
  );
  assert.ok(
    welcomeCss.includes("border-radius: 6px;") &&
      welcomeCss.includes("background: rgba(255, 255, 255, 0.94);"),
    "Topbar ghost buttons and active mode wafer must use crisp architectural 6px glass wafers"
  );

  // 3) Screenshot 2 Glacial Light backdrop + Screenshot 3 Smoked Storm-Slate -> Matte Obsidian Dark backdrop + Harmonized Dashboard palette
  assert.ok(
    welcomeCss.includes("background-size: 46px 46px") &&
      welcomeCss.includes("rgba(144, 168, 218, 0.48)") &&
      welcomeCss.includes("rgba(84, 100, 128, 0.44)") &&
      welcomeCss.includes("rgba(18, 20, 24, 0.9)"),
    "nexusDashboard.css must define Screenshot 2 billowy periwinkle Light backdrop and Screenshot 3 storm-slate-to-obsidian Dark backdrop"
  );
  assert.ok(
    !welcomeCss.includes("#34d399") && !welcomeCss.includes("#059669"),
    "Dashboard highlights in nexusDashboard.css must replace clashing neon mint-green (#34d399/#059669) with harmonized periwinkle/storm-steel accents"
  );
  assert.ok(
    glassCss.includes("rgba(144, 168, 218, 0.3)") &&
      glassCss.includes("rgba(84, 100, 128, 0.36)"),
    "themes/glass.css must apply Screenshot 2 Glacial Light and Screenshot 3 Smoked Storm-Slate Dark workbench backdrops"
  );
  assert.equal(lightTheme.colors["editor.background"], "#f6f8fd");
  assert.equal(lightTheme.colors["button.background"], "#4568e6");
  assert.equal(darkTheme.colors["editor.background"], "#181b21");
  assert.equal(darkTheme.colors["sideBar.background"], "#15181e");

  // 4) Zero-restart Sunrise/Sunset automatic OS theme switching contracts
  const autoProp = pkg.contributes?.configuration?.properties?.["harnessHub.autoFollowSystemTheme"];
  assert.ok(autoProp && autoProp.type === "boolean" && autoProp.default === true);
  assert.equal(glassSettings["window.autoDetectColorScheme"], true);
  assert.equal(glassSettings["workbench.preferredLightColorTheme"], "Liquid Glass Light");
  assert.equal(glassSettings["workbench.preferredDarkColorTheme"], "Liquid Glass Dark");
  assert.equal(glassSettings["vscode_vibrancy.theme"], "Custom theme (use imports)");
  assert.equal(glassSettings["vscode_vibrancy.preferredLightTheme"], "Custom theme (use imports)");
  assert.equal(glassSettings["vscode_vibrancy.preferredDarkTheme"], "Custom theme (use imports)");
  assert.ok(
    extJs.includes("ensureSunriseSunsetAutoTheme") &&
      extJs.includes("AppleInterfaceStyle") &&
      deployJs.includes('cur["workbench.preferredDarkColorTheme"] = "Liquid Glass Dark"'),
    "extension.js and deploy.js must enforce and self-heal Sunrise/Sunset OS theme auto-switching"
  );
});

// 53. 校验各家模型 Project 与普通对话（Conversations）严格分层隔离、宽泛目录防串名，以及全局 Code Review 边界修复
test("Per-Model Project & Standalone Conversation Isolation, Broad-Dir Name Safety & Global Code Review Fixes", async () => {
  const { execFileSync } = require("node:child_process");
  const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");
  const { AntigravityProvider } = require("../src/providers/antigravityProvider");
  const { CodexProvider } = require("../src/providers/codexProvider");
  const { ClaudeProvider } = require("../src/providers/claudeProvider");
  const {
    recordProjectCoordinationEvent,
    assignSessionToProject,
    remapCustomProjectOnDisk,
    readProjectTopology,
  } = require("../src/core/projectMemory");
  const {
    createDeck,
    updateDeckSlide,
    addDeckSlide,
    deleteDeckSlide,
    createCanvas,
    renderCanvasStandaloneHtml,
    resolveHubMentionUri,
  } = require("../src/core/studioArtifacts");
  const { collectGitDiff } = require("../src/core/gitWorkspace");
  const { decodeEntities } = require("../src/core/newsFeed");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-proj-isolation-"));
  try {
    const fakeHome = path.join(tmp, "home");
    // 使用注入的主目录验证宽泛目录规则，避免依赖运行测试的用户账户。
    const docsDir = path.join(fakeHome, "Documents");
    const realLabDir = path.join(tmp, "AI_Decade_Mastery_Lab");
    fs.mkdirSync(realLabDir, { recursive: true });

    // 1) Seed Antigravity: real project `AI_Decade_Mastery_Lab`, broad project `Documents`, plus `default-cli-project` & `outside-of-project`
    const agy = new AntigravityProvider();
    agy._rootDir = path.join(fakeHome, ".gemini", "antigravity");
    agy._dbPath = path.join(agy._rootDir, "conversation_summaries.db");
    agy._annotationsDir = path.join(agy._rootDir, "annotations");
    agy._brainDir = path.join(agy._rootDir, "brain");
    agy._conversationsDir = path.join(agy._rootDir, "conversations");
    agy._cliBrainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    agy._projectsDir = path.join(fakeHome, ".gemini", "config", "projects");
    fs.mkdirSync(agy._rootDir, { recursive: true });
    fs.mkdirSync(agy._projectsDir, { recursive: true });

    const writeAgyProj = (id, name, folderPath) => {
      fs.writeFileSync(
        path.join(agy._projectsDir, `${id}.json`),
        JSON.stringify({
          id,
          name,
          projectResources: folderPath ? { resources: [{ folderUri: `file://${folderPath}` }] } : {},
        })
      );
    };
    writeAgyProj("agy-lab", "AI_Decade_Mastery_Lab", realLabDir);
    writeAgyProj("agy-docs", "Documents", docsDir);
    writeAgyProj("default-cli-project", "CLI Project", "");

    const { DatabaseSync } = require("node:sqlite");
    const agyDb = new DatabaseSync(agy._dbPath);
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 1,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        not_fully_idle INTEGER NOT NULL DEFAULT 0
      );
    `);
    const insAgy = agyDb.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, project_id, step_count) VALUES (?, ?, ?, ?, ?, 12)"
    );
    const nowIso = new Date().toISOString();
    insAgy.run("11111111-1111-1111-1111-111111111111", "New Learning Workspace Setup", nowIso, JSON.stringify([`file://${realLabDir}`]), "agy-lab");
    insAgy.run("22222222-2222-2222-2222-222222222222", "Quarterly Notes", nowIso, JSON.stringify([`file://${docsDir}`]), "agy-docs");
    insAgy.run("33333333-3333-3333-3333-333333333333", "CLI Quick Question", nowIso, "[]", "default-cli-project");
    insAgy.run("44444444-4444-4444-4444-444444444444", "Standalone AGY Chat", nowIso, JSON.stringify([`file://${realLabDir}`]), "outside-of-project");
    agyDb.close();

    // 2) Seed Codex: project `Frontier Info` rooted at `~/Documents` with 1 assigned thread, plus 2 unassigned standalone threads (`project_id = NULL`)
    const codexDir = path.join(fakeHome, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const cdx = new CodexProvider();
    cdx._rootDir = codexDir;
    cdx._stateDb = path.join(codexDir, "state_5.sqlite");
    cdx._legacyDb = path.join(codexDir, "sqlite", "codex.db");
    cdx._indexPath = path.join(codexDir, "session_index.jsonl");
    cdx._globalStatePath = path.join(codexDir, ".codex-global-state.json");
    cdx._locksDir = path.join(codexDir, "thread-writer-locks");

    const cdxDb = new DatabaseSync(cdx._stateDb);
    cdxDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER DEFAULT 0, updated_at_ms INTEGER DEFAULT 0);
      CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER DEFAULT 0);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, name TEXT DEFAULT '', title TEXT DEFAULT '', first_user_message TEXT DEFAULT '',
        preview TEXT DEFAULT '', cwd TEXT DEFAULT '', model TEXT DEFAULT '', project_id TEXT,
        is_pinned INTEGER DEFAULT 0, rollout_path TEXT DEFAULT '', tokens_used INTEGER DEFAULT 0,
        recency_at_ms INTEGER DEFAULT 0, updated_at_ms INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0, source TEXT DEFAULT 'vscode'
      );
    `);
    cdxDb.prepare("INSERT INTO projects (id, name, position, updated_at_ms) VALUES (?, ?, 0, 1700000200000)").run("proj-fi", "Frontier Info");
    cdxDb.prepare("INSERT INTO project_roots (project_id, path, position) VALUES (?, ?, 0)").run("proj-fi", docsDir);
    const insCdx = cdxDb.prepare(
      "INSERT INTO threads (id, title, cwd, model, project_id, tokens_used, updated_at_ms, updated_at) VALUES (?, ?, ?, 'gpt-6.2-astra', ?, 1200, ?, 1700000200)"
    );
    insCdx.run("cdx-assigned-1", "AI 情报精读", path.join(docsDir, "reports"), "proj-fi", 1700000200000);
    insCdx.run("cdx-standalone-docs", "制作立讯B端业务PPT", path.join(docsDir, "slides"), null, 1700000250000);
    insCdx.run("cdx-standalone-lab", "润色记忆系统讨论提纲", realLabDir, null, 1700000280000);
    cdxDb.close();

    // 3) Seed Claude: 1 empty ghost folder, 1 bare-HOME standalone chat, and 1 real `AI_Decade_Mastery_Lab` project session
    const claudeProjectsRoot = path.join(fakeHome, ".claude", "projects");
    fs.mkdirSync(path.join(claudeProjectsRoot, "-empty-ghost-stub"), { recursive: true });
    const claudeHomeSlug = path.join(claudeProjectsRoot, "-home-chat");
    const claudeLabSlug = path.join(claudeProjectsRoot, "-lab-project");
    fs.mkdirSync(claudeHomeSlug, { recursive: true });
    fs.mkdirSync(claudeLabSlug, { recursive: true });
    fs.writeFileSync(
      path.join(claudeHomeSlug, "cld-standalone.jsonl"),
      JSON.stringify({ type: "user", cwd: fakeHome, message: { content: "Quick shell tip" } }) + "\n"
    );
    fs.writeFileSync(
      path.join(claudeLabSlug, "cld-lab-1.jsonl"),
      JSON.stringify({ type: "user", cwd: realLabDir, message: { content: "Review Lab syllabus" } }) + "\n"
    );
    const cld = new ClaudeProvider();
    cld._projectsRoot = claudeProjectsRoot;
    cld._annotationsPath = path.join(fakeHome, ".multi-harness-hub", "claude-annotations.json");

    const reg = new ProviderRegistry([agy, cdx, cld], { baseHome: fakeHome });

    const all = reg.loadAll({ maxSessionsPerHarness: 50, hideAutomatedReviews: false });
    const realProjects = all.projects.filter((p) => !p.isVirtual);

    // No fake `CLI Project` and no empty `-empty-ghost-stub` project
    assert.ok(!realProjects.some((p) => p.name === "CLI Project"), "default-cli-project must not appear as a Project");
    assert.ok(!realProjects.some((p) => p.name.includes("ghost")), "0-session Claude folder must not appear as a Project");

    // Standalone conversations stay in `standaloneSessions` (CONVERSATIONS), never sucked into `Frontier Info` or `AI_Decade_Mastery_Lab`
    const standaloneIds = new Set(all.standaloneSessions.map((s) => `${s.harness}:${s.id}`));
    assert.ok(standaloneIds.has("codex:cdx-standalone-docs"), "Unassigned Codex chat in ~/Documents/slides must stay in CONVERSATIONS");
    assert.ok(standaloneIds.has("codex:cdx-standalone-lab"), "Unassigned Codex chat with cwd in AGY project must stay in CONVERSATIONS");
    assert.ok(standaloneIds.has("antigravity:33333333-3333-3333-3333-333333333333"), "CLI Project chat must stay in CONVERSATIONS");
    assert.ok(standaloneIds.has("antigravity:44444444-4444-4444-4444-444444444444"), "outside-of-project chat must stay in CONVERSATIONS");
    assert.ok(standaloneIds.has("claude:cld-standalone"), "Bare-HOME Claude chat must stay in CONVERSATIONS");

    // Broad directory `~/Documents` MUST NOT merge Codex's `Frontier Info` and Antigravity's `Documents`
    const codexFi = realProjects.find((p) => p.name === "Frontier Info");
    const agyDocs = realProjects.find((p) => p.name === "Documents");
    assert.ok(codexFi, "Codex `Frontier Info` project must keep its own project entry");
    assert.ok(agyDocs, "Antigravity `Documents` project must keep its own name without being overwritten by `Frontier Info`");
    assert.deepEqual(codexFi.harnesses, ["codex"]);
    assert.deepEqual(agyDocs.harnesses, ["antigravity"]);
    assert.equal(codexFi.sessions.length, 1);
    assert.equal(codexFi.sessions[0].id, "cdx-assigned-1");

    // Real codebase `AI_Decade_Mastery_Lab` unifies across Antigravity + Claude in `All`, while NOT leaking into Codex
    const labProj = realProjects.find((p) => p.path === realLabDir);
    assert.ok(labProj, "Real project folder must unify in global `All` view");
    assert.ok(labProj.harnesses.includes("antigravity") && labProj.harnesses.includes("claude"));
    assert.ok(!labProj.harnesses.includes("codex"), "Codex standalone chat must not add Codex ownership to AI_Decade_Mastery_Lab");
    assert.equal(labProj.harnessNames.antigravity, "AI_Decade_Mastery_Lab");

    // 4) Global Review fixes verification
    assert.equal(typeof recordProjectCoordinationEvent, "function", "recordProjectCoordinationEvent must be exported");
    const evt = recordProjectCoordinationEvent({
      projectPath: realLabDir,
      projectName: "AI_Decade_Mastery_Lab",
      intent: "note",
      targetHarness: "codex",
      note: "Pinned shared architecture decision",
      baseHome: fakeHome,
    });
    assert.ok(evt && evt.id);

    // `remapCustomProjectOnDisk` preserves `sessionOverrides` when a project folder is renamed on disk
    const oldCustomDir = path.join(tmp, "old-proj");
    const newCustomDir = path.join(tmp, "new-proj");
    fs.mkdirSync(oldCustomDir, { recursive: true });
    assignSessionToProject({
      harness: "codex",
      sessionId: "cdx-standalone-lab",
      projectPath: oldCustomDir,
      projectName: "Old Proj",
      baseHome: fakeHome,
    });
    fs.renameSync(oldCustomDir, newCustomDir);
    remapCustomProjectOnDisk(oldCustomDir, newCustomDir, fakeHome);
    const remappedTopo = readProjectTopology(fakeHome);
    assert.equal(remappedTopo.sessionOverrides["codex:cdx-standalone-lab"].projectPath, newCustomDir);

    // `studioArtifacts`: `0` coordinates preserved; `null` slideIndex/position never clobber slide 0; binary mention omitted safely
    const deck = createDeck({ projectPath: realLabDir, title: "Test Deck", baseHome: fakeHome });
    const addNullPos = addDeckSlide({
      projectPath: realLabDir,
      artifactId: deck.id,
      slide: { title: "Second Slide" },
      position: null,
      baseHome: fakeHome,
    });
    assert.equal(addNullPos.ok, true);
    assert.equal(addNullPos.deck.slides[0].title, "Test Deck");
    assert.equal(addNullPos.deck.slides[1].title, "Second Slide");
    const updNullIdx = updateDeckSlide({
      projectPath: realLabDir,
      artifactId: deck.id,
      slideIndex: null,
      patch: { title: "Should Fail Not Overwrite Slide 0" },
      baseHome: fakeHome,
    });
    assert.equal(updNullIdx.ok, false);
    const delNullIdx = deleteDeckSlide({
      projectPath: realLabDir,
      artifactId: deck.id,
      slideIndex: null,
      baseHome: fakeHome,
    });
    assert.equal(delNullIdx.ok, false);

    const canvas = createCanvas({
      projectPath: realLabDir,
      nodes: [{ id: "n0", title: "Origin Node", x: 0, y: 0, w: 200, h: 100 }],
      baseHome: fakeHome,
    });
    assert.equal(canvas.nodes[0].x, 0);
    assert.equal(canvas.nodes[0].y, 0);
    const canvasHtml = renderCanvasStandaloneHtml(canvas);
    assert.ok(canvasHtml.includes("left:0px;top:0px;"));

    const binFile = path.join(realLabDir, "sample.bin");
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x00, 0x4e]));
    const binMention = await resolveHubMentionUri(`@file:${binFile}`, { projectPath: realLabDir, baseHome: fakeHome });
    assert.equal(binMention.ok, true);
    assert.ok(binMention.content.startsWith("[Binary file omitted:"));

    // `decodeEntities` safely strips out-of-range numeric entities without throwing RangeError
    assert.equal(decodeEntities("Hello &#99999999; &amp; &#x110000; World"), "Hello  &  World");

    // `collectGitDiff` rejects outside-repo filePaths instead of dumping entire repo diff
    const gitRepo = path.join(tmp, "mini-git");
    fs.mkdirSync(gitRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepo });
    fs.writeFileSync(path.join(gitRepo, "inside.txt"), "dirty\n");
    const outsideRes = await collectGitDiff({
      repoRoot: gitRepo,
      filePaths: [path.join(tmp, "outside.txt")],
    });
    assert.equal(outsideRes.ok, false);

    // `nexusDashboard.js` does not reference removed `flowFilterBar`
    const welcomeJs = fs.readFileSync(path.join(__dirname, "..", "media", "nexusDashboard.js"), "utf8");
    assert.ok(!welcomeJs.includes("flowFilterBar"), "nexusDashboard.js must not reference undefined flowFilterBar");

    // Monochrome black/white glowing breathing indicator lights (no muddy brown `#cfa25e` / `#a87630` dots)
    const webviewCssTxt = fs.readFileSync(path.join(__dirname, "..", "media", "agentSessionsSidebar.css"), "utf8");
    const welcomeCssTxt = fs.readFileSync(path.join(__dirname, "..", "media", "nexusDashboard.css"), "utf8");
    assert.ok(
      webviewCssTxt.includes("--hub-dot-bg: #ffffff;") &&
        webviewCssTxt.includes("--hub-dot-bg: #12161f;") &&
        !webviewCssTxt.includes("#cfa25e") &&
        !webviewCssTxt.includes("#a87630"),
      "Sidebar breathing indicator dots must use monochrome black/white glowing tokens without muddy brown"
    );
    assert.ok(
      welcomeCssTxt.includes("--ed-dot-bg: #ffffff;") &&
        welcomeCssTxt.includes("--ed-dot-bg: #12161f;") &&
        !welcomeCssTxt.includes("#cfa25e") &&
        !welcomeCssTxt.includes("#a87630"),
      "Dashboard breathing indicator dots must use monochrome black/white glowing tokens without muddy brown"
    );

    // Topbar read-only project breadcrumb (redundant Auto/Repo scope dropdown and + Task / /side buttons removed)
    const welcomeTplTxt = fs.readFileSync(path.join(__dirname, "..", "src", "ui", "nexusDashboardTemplate.js"), "utf8");
    assert.ok(
      welcomeTplTxt.includes('id="missionTriggerLabel"') &&
        !welcomeTplTxt.includes('id="missionPopover"') &&
        !welcomeTplTxt.includes('id="missionTriggerBtn"') &&
        !welcomeTplTxt.includes("topbarAddTaskBtn") &&
        !welcomeTplTxt.includes("topbarSideAskBtn"),
      "Topbar must render clean read-only project breadcrumb without Auto/Repo dropdown or + Task / /side buttons"
    );

    // Every context/popover menu in `agentSessionsSidebar.js` must assign unique icons per distinct action (zero duplicate icons inside the same menu)
    const webviewJsTxt = fs.readFileSync(path.join(__dirname, "..", "media", "agentSessionsSidebar.js"), "utf8");
    const assertUniqueMenuIcons = (menuName, startMarker, endMarker) => {
      const sIdx = webviewJsTxt.indexOf(startMarker);
      const eIdx = webviewJsTxt.indexOf(endMarker, sIdx + startMarker.length);
      assert.ok(sIdx > 0 && eIdx > sIdx, `Could not locate ${menuName} slice`);
      const slice = webviewJsTxt.slice(sIdx, eIdx);
      const icons = [];
      const re = /icon:\s*(?:[^,\n]+\?\s*(ICONS\.[A-Za-z0-9_]+)\s*:\s*(ICONS\.[A-Za-z0-9_]+)|(ICONS\.[A-Za-z0-9_]+))/g;
      let m;
      while ((m = re.exec(slice)) !== null) {
        icons.push(m[1] ? `${m[1]}|${m[2]}` : m[3]);
      }
      const expanded = icons.flatMap((x) => (x.includes("|") ? [x.split("|")[0]] : [x]));
      const dupes = expanded.filter((ic, idx) => expanded.indexOf(ic) !== idx);
      assert.deepEqual(dupes, [], `${menuName} contains duplicate icons: ${dupes.join(", ")}`);
    };
    assertUniqueMenuIcons("ToolsPopover", "function buildToolsPopover()", "function renderFilterChips");
    assertUniqueMenuIcons("FolderMenu", "function buildFolderContextMenuItems", "function createFolderTreeRow");
    assertUniqueMenuIcons("FileMenu", "const buildFileMenuItems = () => {", "const attachBtn = document.createElement");
    assertUniqueMenuIcons("SessionMenu", "const buildSessionMenuItems = () => {", "if (isEditing) {\n      titleRow.appendChild");
    assertUniqueMenuIcons("ProjectMenu", "const buildProjMenuItems = () => {", "const nameEl = document.createElement");
    assert.ok(
      !webviewJsTxt.includes("GitLens Worktrees / Graph") &&
        !webviewJsTxt.includes("Branch Worktree from File") &&
        !webviewJsTxt.includes("Analyze Project with Any Agent") &&
        !webviewJsTxt.includes("Analyze Session with Any Agent"),
      "Overlapping and misplaced menu entries must be pruned from agentSessionsSidebar.js"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Center Dashboard Active Stage strictly isolates focused Project from standalone Conversations and other running Projects", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-stage-iso-"));
  try {
    const aiDecadeDir = path.join(tmp, "AI-Decade-Mastery");
    const codeHarnessDir = path.join(tmp, "Code-Harness");
    fs.mkdirSync(aiDecadeDir, { recursive: true });
    fs.mkdirSync(codeHarnessDir, { recursive: true });
    fs.writeFileSync(path.join(aiDecadeDir, "AGENTS.md"), "# Lab Spec\n", "utf8");
    fs.writeFileSync(path.join(codeHarnessDir, "nexusDashboard.js"), "// code\n", "utf8");

    const now = Date.now();
    const agyLabSession = {
      id: "agy-lab-real",
      harness: "antigravity",
      title: "New Learning Workspace Setup",
      projectId: "proj:path:ai-decade",
      projectName: "AI_Decade_Mastery_Lab",
      projectPath: aiDecadeDir,
      belongsToRealProject: true,
      activityState: "",
      updatedAt: now - 19 * 3600 * 1000,
    };
    const codexStandaloneSameCwd = {
      id: "cdx-standalone-chat",
      harness: "codex",
      title: "润色记忆系统讨论提纲",
      projectId: "codex:outside-of-project",
      projectName: "Codex Sessions",
      projectPath: aiDecadeDir, // Startup cwd happened to be aiDecadeDir, MUST NOT bind to project!
      belongsToRealProject: false,
      activityState: "",
      updatedAt: now - 3 * 3600 * 1000,
    };
    const agyRunningOtherProj = {
      id: "agy-code-harness-live",
      harness: "antigravity",
      title: "Code Harness",
      projectId: "proj:path:code-harness",
      projectName: "Code Harness",
      projectPath: codeHarnessDir,
      belongsToRealProject: true,
      activityState: "running",
      updatedAt: now - 2000,
    };

    assert.equal(
      matchesWorkspacePath(codexStandaloneSameCwd, aiDecadeDir),
      false,
      "Standalone conversation must NEVER match workspace project via startup cwd"
    );
    assert.equal(matchesWorkspacePath(agyLabSession, aiDecadeDir), true);

    const allSessions = [agyRunningOtherProj, codexStandaloneSameCwd, agyLabSession];
    const board = buildCrossHarnessBoard({
      sessions: allSessions,
      activeHarness: "antigravity",
      openSessionKey: "antigravity:agy-code-harness-live",
      openSessionSelectedAt: now,
      filterMode: "cross",
      workspacePath: aiDecadeDir,
      baseHome: tmp,
    });

    const cdxBoardCard = board.cards.find((c) => c.sessionId === "cdx-standalone-chat");
    assert.ok(cdxBoardCard, "Standalone Codex chat remains discoverable in global cross-harness pool");
    assert.equal(cdxBoardCard.belongsToRealProject, false);
    assert.equal(cdxBoardCard.projectName, "", "Standalone chat must never fabricate a projectName from cwd");

    const gitData = {
      projects: [
        {
          id: "proj:path:ai-decade",
          name: "AI_Decade_Mastery_Lab",
          path: aiDecadeDir,
          isVirtual: false,
          harnesses: ["antigravity"],
          sessions: [agyLabSession],
          updatedAt: agyLabSession.updatedAt,
        },
        {
          id: "proj:path:code-harness",
          name: "Code Harness",
          path: codeHarnessDir,
          isVirtual: false,
          harnesses: ["antigravity"],
          sessions: [agyRunningOtherProj],
          updatedAt: agyRunningOtherProj.updatedAt,
        },
      ],
      sessions: allSessions,
    };

    // Switch Projects panel focus to AI_Decade_Mastery_Lab while Code Harness is running in Right Side Chat
    const snap = buildVisualDashboardSnapshot({
      gitData,
      board,
      focusedProjectPath: aiDecadeDir,
      workspacePath: aiDecadeDir,
      baseHome: tmp,
    });

    assert.equal(snap.focusedProject.name, "AI_Decade_Mastery_Lab");
    assert.deepEqual(
      snap.focusedProjectCards.map((c) => `${c.harness}:${c.sessionId}`),
      ["antigravity:agy-lab-real"],
      "Focusing AI_Decade_Mastery_Lab must ONLY surface its genuine project session — zero Codex standalone chat and zero Code Harness bleed"
    );
    assert.equal(
      snap.focusedProjectCards[0].isSideChat,
      false,
      "Running Code Harness Side Chat must collapse into the top 1-line Side Chat Ribbon instead of invading AI_Decade_Mastery_Lab Active cards"
    );
    assert.equal(snap.parallelFlow.active, false);

    // Verify nexusDashboardPanel.js askAiRead no longer binds new web-briefing Deep Reads to vscode.workspace.workspaceFolders[0]
    const welcomePanelSrc = fs.readFileSync(
      path.join(__dirname, "..", "src", "services", "nexusDashboardPanel.js"),
      "utf8"
    );
    assert.ok(
      welcomePanelSrc.includes("projectPath: deepReadProjectPath") &&
        !welcomePanelSrc.includes("deepReadTitle: DEEP_READ_SESSION_TITLE,\n                  mode: cfg.launchMode,\n                  projectPath: workspacePath"),
      "askAiRead must keep web-briefing Deep Reads standalone unless user explicitly moved that session into a real Project"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Explorer sibling panes preserved, Side Chat bidirectional delete/archive/rename sync, Turn Directory Rail & Marketplace readiness", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const { extractSessionTurnOutline } = require("../src/core/turnOutline");
  const {
    parseCliArgs,
    inspectPermissionsAndPrerequisites,
  } = require("../scripts/deploy");

  const rootDir = path.join(__dirname, "..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-final-release-"));
  try {
    // 1) Explorer native sibling sections (`Open Editors`, `No Folder Opened`/Folders, `Outline`, `Timeline`) MUST NOT be hidden by glass.css
    const glassCss = fs.readFileSync(path.join(rootDir, "themes", "glass.css"), "utf8");
    assert.ok(
      !glassCss.includes("split-view-container:has(.pane-header") &&
        !glassCss.includes("> .monaco-sash {\n  display: none"),
      "themes/glass.css must preserve all native Explorer sibling panes, headers, and sashes"
    );

    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    const explorerView = pkg.contributes?.views?.explorer?.[0];
    assert.ok(explorerView && explorerView.id === "harnessHub.sessionsView");
    assert.equal(explorerView.name, "Agent Sessions");
    assert.equal(explorerView.contextualTitle, undefined);

    // 2) Codex companion catalog & global-state SQLite reconciliation (`sqlite/codex.db` + `.codex-global-state.sqlite`)
    const codexDir = path.join(tmp, "codex");
    fs.mkdirSync(path.join(codexDir, "sqlite"), { recursive: true });
    const cdx = new CodexProvider();
    cdx._rootDir = codexDir;
    cdx._stateDb = path.join(codexDir, "state_5.sqlite");
    cdx._legacyDb = path.join(codexDir, "sqlite", "codex.db");
    cdx._indexPath = path.join(codexDir, "session_index.jsonl");
    cdx._globalStatePath = path.join(codexDir, ".codex-global-state.json");
    cdx._globalStateSqlitePath = path.join(codexDir, ".codex-global-state.sqlite");

    const sdb = new DatabaseSync(cdx._stateDb);
    sdb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT DEFAULT '', title TEXT DEFAULT '', archived INTEGER DEFAULT 0);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    `);
    sdb.prepare("INSERT INTO threads (id, title, archived) VALUES ('cdx-keep', 'Keep Chat', 0)").run();
    sdb.close();

    const ldb = new DatabaseSync(cdx._legacyDb);
    ldb.exec(`
      CREATE TABLE local_thread_catalog (host_id TEXT, thread_id TEXT, display_title TEXT, pending_observed_title INTEGER DEFAULT 0);
      CREATE TABLE thread_timeline_ledger (host_id TEXT, thread_id TEXT);
      CREATE TABLE local_thread_catalog_scan_entries (host_id TEXT, thread_id TEXT, removed INTEGER DEFAULT 0);
      CREATE TABLE active_chat_turns (thread_id TEXT);
      CREATE TABLE local_thread_catalog_metadata (id INTEGER PRIMARY KEY, catalog_revision INTEGER DEFAULT 1);
      INSERT INTO local_thread_catalog_metadata VALUES (1, 10);
      INSERT INTO local_thread_catalog VALUES ('local', 'cdx-keep', 'Keep Chat', 0);
      INSERT INTO local_thread_catalog VALUES ('local', 'cdx-ghost-deleted', 'Deleted Ghost Chat', 0);
      INSERT INTO local_thread_catalog VALUES ('chatgpt:cloud', 'cloud-keep', 'Cloud Chat', 0);
      INSERT INTO thread_timeline_ledger VALUES ('local', 'cdx-ghost-deleted');
    `);
    ldb.close();

    const gsdb = new DatabaseSync(cdx._globalStateSqlitePath);
    gsdb.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key));");
    gsdb.prepare("INSERT INTO settings VALUES ('atom', 'thread-tab-routes-v1:cdx-ghost-deleted', '{}')").run();
    gsdb.prepare("INSERT INTO settings VALUES ('global', 'projectless-thread-ids', ?)").run(
      JSON.stringify(["cdx-keep", "cdx-ghost-deleted"])
    );
    gsdb.prepare("INSERT INTO settings VALUES ('global', 'thread-project-assignments', ?)").run(
      JSON.stringify({ "cdx-keep": "p1", "cdx-ghost-deleted": "p1" })
    );
    gsdb.close();

    fs.writeFileSync(
      cdx._indexPath,
      JSON.stringify({ id: "cdx-keep", thread_name: "Keep Chat" }) +
        "\n" +
        JSON.stringify({ id: "cdx-ghost-deleted", thread_name: "Deleted Ghost Chat" }) +
        "\n"
    );

    const rec = cdx.reconcileOrphanedCatalogEntries(cdx.listOrphanedCatalogEntries());
    assert.equal(rec.ok, true);
    assert.deepEqual(rec.prunedIds, ["cdx-ghost-deleted"]);

    const ldbVerify = new DatabaseSync(cdx._legacyDb);
    const leftCatalog = ldbVerify
      .prepare("SELECT host_id, thread_id, display_title FROM local_thread_catalog ORDER BY thread_id")
      .all();
    assert.deepEqual(
      leftCatalog.map((r) => r.thread_id),
      ["cdx-keep", "cloud-keep"],
      "Orphaned local ghost must be pruned while keeping live local & cloud threads"
    );
    const revRow = ldbVerify.prepare("SELECT catalog_revision FROM local_thread_catalog_metadata").get();
    assert.equal(revRow.catalog_revision, 11);
    ldbVerify.close();

    const gsVerify = new DatabaseSync(cdx._globalStateSqlitePath);
    const tomb = gsVerify
      .prepare("SELECT value FROM settings WHERE key = 'codex-writing-block-deleted-thread-v1:cdx-ghost-deleted'")
      .get();
    assert.equal(tomb, undefined);
    const pless = JSON.parse(
      gsVerify.prepare("SELECT value FROM settings WHERE key = 'projectless-thread-ids'").get().value
    );
    assert.deepEqual(pless, ["cdx-keep", "cdx-ghost-deleted"]);
    gsVerify.close();

    // Codex offline rename updates both state_5.sqlite and sqlite/codex.db display_title
    await cdx.renameSession(null, { sessionId: "cdx-keep", newTitle: "Renamed Live Chat" });
    const ldbRen = new DatabaseSync(cdx._legacyDb);
    assert.equal(
      ldbRen.prepare("SELECT display_title FROM local_thread_catalog WHERE thread_id = 'cdx-keep'").get().display_title,
      "Renamed Live Chat"
    );
    ldbRen.close();

    // 3) Claude bidirectional native `hiddenSessionIds` sync & multi-slug rename/delete
    const cldRoot = path.join(tmp, "claude-projects");
    const slugA = path.join(cldRoot, "-proj-a");
    const slugB = path.join(cldRoot, "-proj-b");
    fs.mkdirSync(slugA, { recursive: true });
    fs.mkdirSync(slugB, { recursive: true });
    fs.writeFileSync(
      path.join(slugA, "cld-hidden.jsonl"),
      JSON.stringify({ type: "user", cwd: slugA, message: { content: "Archived in Claude Side Chat" } }) + "\n"
    );
    fs.writeFileSync(
      path.join(slugA, "cld-visible.jsonl"),
      JSON.stringify({ type: "user", cwd: slugA, message: { content: "Active Claude Chat" } }) + "\n"
    );
    // Mirror stub in slugB
    fs.writeFileSync(
      path.join(slugB, "cld-visible.jsonl"),
      JSON.stringify({ type: "user", cwd: slugA, message: { content: "Active Claude Chat" } }) + "\n"
    );

    const fakeVscDb = path.join(tmp, "claude-state.vscdb");
    const vdb = new DatabaseSync(fakeVscDb);
    vdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);");
    vdb
      .prepare("INSERT INTO ItemTable VALUES ('Anthropic.claude-code', ?)")
      .run(JSON.stringify({ hiddenSessionIds: ["cld-hidden"] }));
    vdb.close();

    const cld = new ClaudeProvider();
    cld._projectsRoot = cldRoot;
    cld._annotationsPath = path.join(tmp, "claude-ann.json");
    cld._vscodeGlobalStateDbPath = fakeVscDb;

    const cldRead = cld.readStorage({ limit: 20 });
    assert.deepEqual(
      cldRead.sessions.map((s) => s.id),
      ["cld-visible"],
      "Session hidden natively in Claude Side Chat must hide in Hub immediately"
    );

    await cld.renameSession(null, { sessionId: "cld-visible", newTitle: "Synced Claude Title" });
    assert.ok(
      fs.existsSync(path.join(slugA, "cld-visible", "custom-title.json")) &&
        fs.existsSync(path.join(slugB, "cld-visible", "custom-title.json")),
      "Claude rename must write custom-title.json across all matching project slugs"
    );

    await cld.deleteSession(fixtureTrash(tmp), { sessionId: "cld-visible" });
    assert.equal(fs.existsSync(path.join(slugA, "cld-visible.jsonl")), false);
    assert.equal(fs.existsSync(path.join(slugB, "cld-visible.jsonl")), false);

    // 保留面板状态，左侧会话变更不能重载整个窗口的 Webview。
    const webviewJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
    const welcomeJs = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.js"), "utf8");
    const svpJs = fs.readFileSync(path.join(rootDir, "src", "services", "agentSessionsSidebar.js"), "utf8");
    assert.ok(webviewJs.includes("vscode.getState") && webviewJs.includes("vscode.setState"));
    assert.ok(welcomeJs.includes("vscode.getState") && welcomeJs.includes("vscode.setState"));
    assert.ok(!svpJs.includes("workbench.action.webview.reloadWebviewAction"), "session changes must not reload unrelated chats");

    // 4) Universal Side Chat Turn Directory Rail (`• | • | ... ⦿`) across Antigravity, Codex, and Claude Code
    const fakeHome = path.join(tmp, "turn-home");

    // 4a. Antigravity transcript.jsonl
    const agyLogDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      "agy-turn-1",
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-09T10:00:00Z",
          content: "<USER_REQUEST>\nBuild unified turn rail\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          tool_name: "write_file",
          args: { Path: "/repo/src/rail.js" },
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          response: "Implemented `rail.js` with hover previews.",
        }),
        JSON.stringify({
          step_index: 3,
          type: "USER_INPUT",
          created_at: "2026-12-09T10:05:00Z",
          content: "<USER_REQUEST>\nAdapt light and dark glass themes\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          response: "Adapted both Liquid Glass themes.",
        }),
      ].join("\n") + "\n"
    );
    const agyOutline = extractSessionTurnOutline(
      { harness: "antigravity", id: "agy-turn-1", title: "Turn Rail" },
      { baseHome: fakeHome }
    );
    assert.equal(agyOutline.totalTurns, 2);
    assert.equal(agyOutline.turns[0].prompt, "Build unified turn rail");
    assert.equal(agyOutline.turns[0].files[0], "/repo/src/rail.js");
    assert.equal(agyOutline.turns[1].prompt, "Adapt light and dark glass themes");

    // 4b. Codex thread_history_1.sqlite
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    const chDb = new DatabaseSync(path.join(fakeHome, ".codex", "thread_history_1.sqlite"));
    chDb.exec(
      "CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, item_type TEXT);"
    );
    chDb
      .prepare("INSERT INTO thread_items VALUES ('cdx-t1', 'turn-a', 'u1', 1, 1796800000000, ?, 'userMessage')")
      .run(
        JSON.stringify({
          type: "userMessage",
          content: [{ type: "text", text: "# Files mentioned by the user:\n## app.js: /repo/app.js\n\nAudit concurrency edge cases" }],
        })
      );
    chDb
      .prepare("INSERT INTO thread_items VALUES ('cdx-t1', 'turn-a', 'a1', 2, 1796800005000, ?, 'agentMessage')")
      .run(JSON.stringify({ type: "agentMessage", text: "Verified mutex locks and WAL transactions." }));
    chDb.close();
    const cdxOutline = extractSessionTurnOutline(
      { harness: "codex", id: "cdx-t1", title: "Audit" },
      { baseHome: fakeHome }
    );
    assert.equal(cdxOutline.totalTurns, 1);
    assert.equal(cdxOutline.turns[0].prompt, "Audit concurrency edge cases");
    assert.ok(cdxOutline.turns[0].response.includes("Verified mutex locks"));

    // 4c. Claude JSONL (deduplicating same promptId & skipping tool_result blocks)
    const cldTurnFile = path.join(tmp, "cld-turns.jsonl");
    fs.writeFileSync(
      cldTurnFile,
      [
        JSON.stringify({
          type: "user",
          promptId: "p-1",
          uuid: "u-1",
          message: { role: "user", content: "Refactor auth middleware" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", name: "Edit", input: { file_path: "/repo/auth.js" } },
              { type: "text", text: "Refactored token refresh flow." },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
        }),
        JSON.stringify({
          type: "user",
          promptId: "p-2",
          uuid: "u-2",
          message: { role: "user", content: "Add unit tests" },
        }),
      ].join("\n") + "\n"
    );
    const cldOutline = extractSessionTurnOutline(
      { harness: "claude", id: "cld-t1", title: "Auth", filePath: cldTurnFile },
      { baseHome: fakeHome }
    );
    assert.equal(cldOutline.totalTurns, 2);
    assert.equal(cldOutline.turns[0].prompt, "Refactor auth middleware");
    assert.equal(cldOutline.turns[0].files[0], "/repo/auth.js");
    assert.equal(cldOutline.turns[1].prompt, "Add unit tests");

    const { resolveTurnRailTitle } = require("../src/core/turnOutline");
    const {
      VIBRANCY_TURN_RAIL_MARKER,
      registerBuiltinHubMcpServer,
      recordVibrancyTurnRailStamp,
      readVibrancyTurnRailStamp,
      getProcessStartTimeMs,
      evaluateVibrancyTurnRailLiveState,
    } = require("../src/core/mcpSync");

    // 4d. Native Side Chat Turn Jumping (Zero Prompt Paste / Zero Clipboard Touch), Left-Gutter Turn Rail & Electron Boot-Time CSS Guard
    assert.equal(resolveTurnRailTitle(0, "sensor"), "Side Turn Rail Empty");
    assert.equal(resolveTurnRailTitle(5, "sensor"), "Side Turn Rail Sensor");
    assert.equal(resolveTurnRailTitle(5, "rail"), "Side Turn Rail Active");

    const welcomeTpl = fs.readFileSync(path.join(rootDir, "src", "ui", "nexusDashboardTemplate.js"), "utf8");
    const webviewTpl = fs.readFileSync(path.join(rootDir, "src", "ui", "agentSessionsSidebarTemplate.js"), "utf8");
    const turnRailTpl = fs.readFileSync(path.join(rootDir, "src", "ui", "turnRailTemplate.js"), "utf8");
    const turnRailCss = fs.readFileSync(path.join(rootDir, "media", "turnRail.css"), "utf8");
    const turnRailJs = fs.readFileSync(path.join(rootDir, "media", "turnRail.js"), "utf8");
    const bridgeJs = fs.readFileSync(path.join(rootDir, "src", "services", "workspaceBridge.js"), "utf8");
    const hudJs = fs.readFileSync(path.join(rootDir, "src", "services", "hudAndSearch.js"), "utf8");
    const jumpFnStart = bridgeJs.indexOf("async jumpToSideChatTurn(");
    const jumpFnSlice = jumpFnStart >= 0 ? bridgeJs.slice(jumpFnStart) : "";
    assert.ok(
      jumpFnStart >= 0 &&
        jumpFnSlice.includes("antigravity.dynamic.conversationView.jumpToPreviousTurn") &&
        jumpFnSlice.includes("antigravity.dynamic.conversationView.jumpToNextTurn") &&
        jumpFnSlice.includes("claude-vscode.focusLastMessage") &&
        jumpFnSlice.includes("claude-vscode.previousPrompt") &&
        jumpFnSlice.includes("claude-vscode.nextPrompt") &&
        jumpFnSlice.includes("stillOwnsNativePanel") &&
        bridgeJs.includes("invalidateTurnCursor(") &&
        !jumpFnSlice.includes("antigravity.dynamic.paste") &&
        !jumpFnSlice.includes("findInConversation") &&
        !jumpFnSlice.includes("clipboard.writeText"),
      "jumpToSideChatTurn must use 100% native turn navigation commands without ever pasting into prompt input or writing to clipboard"
    );

    // Runtime behavioral verification of WorkspaceBridge.jumpToSideChatTurn & invalidateTurnCursor
    {
      const Module = require("node:module");
      const origLoad = Module._load;
      const executedCmds = [];
      let clipboardWrites = 0;
      let launches = 0;
      let infoMessages = 0;
      let registeredAgyTurnCmds = [
        "antigravity.dynamic.conversationView.jumpToPreviousTurn",
        "antigravity.dynamic.conversationView.jumpToNextTurn",
      ];
      let mockWsFolders = undefined;
      const mockAgyPkgJson = {
        contributes: {
          commands: [
            { command: "antigravity.dynamic.conversationView.findInConversation", title: "Find" },
          ],
        },
      };
      const mockVscode = {
        window: {
          onDidCloseTerminal: () => ({ dispose() {} }),
          setStatusBarMessage: () => ({ dispose() {} }),
          showInformationMessage: async () => {
            infoMessages++;
            return undefined;
          },
        },
        workspace: {
          get workspaceFolders() {
            return mockWsFolders;
          },
          registerTextDocumentContentProvider: () => ({ dispose() {} }),
          getConfiguration: () => ({ get: (_k, def) => def }),
        },
        extensions: {
          getExtension: (id) =>
            String(id).toLowerCase() === "google.google-antigravity"
              ? { id: "Google.google-antigravity", packageJSON: mockAgyPkgJson }
              : undefined,
        },
        commands: {
          getCommands: async () => [...registeredAgyTurnCmds],
          executeCommand: async (cmd, ...args) => {
            executedCmds.push([cmd, ...args]);
            return true;
          },
        },
        env: {
          appName: "Visual Studio Code",
          openExternal: async () => true,
          clipboard: {
            writeText: async () => {
              clipboardWrites++;
            },
          },
        },
        Uri: {
          parse: (s) => ({ toString: () => s }),
          file: (s) => ({ scheme: "file", fsPath: s }),
        },
      };
      const realStepper = require("../src/core/codexTurnStepper");
      const dispatchedCodexBatches = [];
      let mockCodexStepResult = { ok: true };
      const bridgeModulePath = require.resolve("../src/services/workspaceBridge");
      const extModulePath = require.resolve("../src/extension");
      delete require.cache[bridgeModulePath];
      delete require.cache[extModulePath];
      Module._load = function (req, parent, isMain) {
        if (req === "vscode") return mockVscode;
        if (req === "../core/codexAccessibilityNavigation") return { navigateCodexAxTurn: async () => ({ ok: false, reason: "unsupported_platform" }) };
        if (req === "../core/codexTurnStepper") {
          return {
            ...realStepper,
            // 测试期间拦截系统级按键子进程，防止向宿主机真实窗口发送物理按键
            runCodexTurnStepSequence: async (steps, opts = {}) => {
              dispatchedCodexBatches.push([...steps]);
              if (typeof opts.registerKill === "function") opts.registerKill(null);
              return mockCodexStepResult.ok
                ? { ok: true, stepsExecuted: steps.length }
                : { ...mockCodexStepResult };
            },
          };
        }
        return origLoad.call(this, req, parent, isMain);
      };
      try {
        // 0) Module-load seeding of Antigravity dynamic turn-jump commands + Antigravity's exact iterator loop
        const { ensureAntigravityDynamicTurnCommandsSeeded } = require("../src/extension");
        assert.equal(
          ensureAntigravityDynamicTurnCommandsSeeded(mockVscode),
          false,
          "Top-level require(src/extension) must have already seeded Antigravity turn commands synchronously"
        );
        const registeredByAgyLoop = [];
        {
          const commands = mockAgyPkgJson.contributes?.commands;
          if (Array.isArray(commands)) {
            const prefix = "antigravity.dynamic.";
            for (const {command} of commands) {
              if (typeof command === "string" && command.startsWith(prefix)) {
                registeredByAgyLoop.push([command, command.substring(prefix.length)]);
              }
            }
          }
        }
        assert.deepEqual(registeredByAgyLoop, [
          ["antigravity.dynamic.conversationView.findInConversation", "conversationView.findInConversation"],
          ["antigravity.dynamic.conversationView.jumpToPreviousTurn", "conversationView.jumpToPreviousTurn"],
          ["antigravity.dynamic.conversationView.jumpToNextTurn", "conversationView.jumpToNextTurn"],
        ]);

        const {
          WorkspaceBridge,
          resolveEffectiveWorkspaceStateDb,
        } = require("../src/services/workspaceBridge");

        // 0b) Empty-window (`No Folder Opened`) state.vscdb resolution
        const fakeUserDir = path.join(tmp, "FakeCodeUser");
        const emptyWinDir = path.join(fakeUserDir, "workspaceStorage", "1796808500509");
        const folderWinDir = path.join(fakeUserDir, "workspaceStorage", "folder-hash");
        const fakeGlobalStorageDir = path.join(fakeUserDir, "globalStorage", "open-harness.multi-harness-hub");
        fs.mkdirSync(emptyWinDir, { recursive: true });
        fs.mkdirSync(folderWinDir, { recursive: true });
        fs.mkdirSync(fakeGlobalStorageDir, { recursive: true });
        fs.writeFileSync(path.join(emptyWinDir, "state.vscdb"), "sqlite-empty");
        fs.writeFileSync(path.join(folderWinDir, "state.vscdb"), "sqlite-folder");
        fs.writeFileSync(path.join(folderWinDir, "workspace.json"), JSON.stringify({ folder: "file:///other" }));
        mockWsFolders = undefined;
        assert.equal(
          resolveEffectiveWorkspaceStateDb({ globalStorageFsPath: fakeGlobalStorageDir }),
          path.join(emptyWinDir, "state.vscdb"),
          "Empty window must resolve folderless workspaceStorage/<timestamp>/state.vscdb"
        );

        const otherEmptyDb = path.join(fakeUserDir, "workspaceStorage", "another-empty", "state.vscdb");
        fs.mkdirSync(path.dirname(otherEmptyDb), { recursive: true });
        fs.writeFileSync(otherEmptyDb, "");
        fs.utimesSync(otherEmptyDb, 100, 100);
        assert.equal(resolveEffectiveWorkspaceStateDb({ globalStorageFsPath: fakeGlobalStorageDir }), "",
          "Widely separated modification times still leave two folderless windows ambiguous");

        const wb = new WorkspaceBridge();
        const mockReg = {
          launch: async () => {
            launches++;
            return { ok: true };
          },
        };

        // 1) Antigravity already open in Side Chat: jump to Turn #8 / 10 -> skips launch, fixed-point bottom anchor + 2x PREV
        const agyJump1 = await wb.jumpToSideChatTurn(mockReg, {
          harness: "antigravity",
          sessionId: "agy-s1",
          turnIndex: 7,
          turnNumber: 8,
          totalTurns: 10,
          prompt: "Check turn 8",
          readNativeSessionId: () => "agy-s1",
        });
        assert.equal(agyJump1.navigationStatus, "dispatched");
        assert.equal(agyJump1.navigatedInPlace, false);
        assert.equal(launches, 0, "Must NOT re-launch conversation when alreadyOpenInSideChat is true");
        assert.equal(clipboardWrites, 0, "Must NEVER touch user clipboard during turn jump");
        assert.deepEqual(
          executedCmds.slice(-4).map((c) => c[0]),
          [
            "antigravity.dynamic.conversationView.jumpToPreviousTurn",
            "antigravity.dynamic.conversationView.jumpToNextTurn",
            "antigravity.dynamic.conversationView.jumpToPreviousTurn",
            "antigravity.dynamic.conversationView.jumpToPreviousTurn",
          ]
        );

        // 2) A second jump must anchor again because the user can scroll between requests.
        executedCmds.length = 0;
        await wb.jumpToSideChatTurn(mockReg, {
          harness: "antigravity",
          sessionId: "agy-s1",
          turnIndex: 4,
          turnNumber: 5,
          totalTurns: 10,
          prompt: "Check turn 5",
          readNativeSessionId: () => "agy-s1",
        });
        assert.deepEqual(executedCmds.map(c => c[0]), [
          ...Array(12).fill("antigravity.dynamic.conversationView.jumpToPreviousTurn"),
          ...Array(4).fill("antigravity.dynamic.conversationView.jumpToNextTurn"),
        ], "manual scrolling between clicks cannot invalidate a fresh boundary anchor");

        // 2b) When Antigravity turn commands were not registered yet (mid-session install before Reload Window), returns navigatedInPlace=false and prompts once
        const wbUnreg = new WorkspaceBridge();
        registeredAgyTurnCmds = [];
        const unregRes = await wbUnreg.jumpToSideChatTurn(mockReg, {
          harness: "antigravity",
          sessionId: "agy-s1",
          turnIndex: 2,
          turnNumber: 3,
          totalTurns: 10,
          readNativeSessionId: () => "agy-s1",
        });
        assert.equal(unregRes.navigatedInPlace, false);
        assert.equal(infoMessages, 1);
        wbUnreg.dispose();
        registeredAgyTurnCmds = [
          "antigravity.dynamic.conversationView.jumpToPreviousTurn",
          "antigravity.dynamic.conversationView.jumpToNextTurn",
        ];

        // 3) Claude already open in Side Chat: jump to Turn #2 / 3 (idx 1) -> top-anchor (4x previousPrompt) + 1x nextPrompt
        executedCmds.length = 0;
        await wb.jumpToSideChatTurn(mockReg, {
          harness: "claude",
          sessionId: "cld-s1",
          turnIndex: 1,
          turnNumber: 2,
          totalTurns: 3,
          prompt: "Second claude prompt",
          readNativeSessionId: () => "cld-s1",
        });
        assert.deepEqual(
          executedCmds.map((c) => c[0]),
          [
            "claude-vscode.previousPrompt",
            "claude-vscode.previousPrompt",
            "claude-vscode.previousPrompt",
            "claude-vscode.previousPrompt",
            "claude-vscode.nextPrompt",
          ]
        );
        assert.equal(clipboardWrites, 0);

        wb.invalidateTurnCursor("antigravity");
        assert.equal(wb._activeJumpSessionByHarness.has("antigravity"), false);
        assert.equal(wb._activeJumpSessionByHarness.has("claude"), true);

        // 4) Per-harness cancellation isolation: invalidating Codex must NOT cancel an in-flight Claude jump
        const cldInFlight = wb.jumpToSideChatTurn(mockReg, {
          harness: "claude",
          sessionId: "cld-s1",
          turnIndex: 0,
          turnNumber: 1,
          totalTurns: 3,
          prompt: "First claude prompt",
          readNativeSessionId: () => "cld-s1",
        });
        wb.invalidateTurnCursor("codex", "cx-other");
        const cldDone = await cldInFlight;
        assert.equal(cldDone.ok, true);
        assert.equal(cldDone.navigationStatus, "dispatched");
        assert.equal(cldDone.navigatedInPlace, false);

        // 5) Codex native turn stepping: plans exact Option+Up/Down steps, re-anchors after manual scrolling, and guides Accessibility permission if blocked
        const cxRes = await wb.jumpToSideChatTurn(mockReg, {
          harness: "codex",
          sessionId: "cx-1",
          readNativeSessionId: () => "cx-1",
          turnIndex: 0,
          turnNumber: 1,
          totalTurns: 5,
          prompt: "First codex turn",
          alreadyOpenInSideChat: true,
        });
        assert.equal(cxRes.ok, true);
        assert.equal(cxRes.navigatedInPlace, false);
        assert.equal(cxRes.navigationStatus, "dispatched");
        assert.deepEqual(dispatchedCodexBatches[0], ["up", "up", "up", "up", "up"]);
        assert.equal(clipboardWrites, 0);

        const cxInc = await wb.jumpToSideChatTurn(mockReg, {
          harness: "codex",
          sessionId: "cx-1",
          readNativeSessionId: () => "cx-1",
          turnIndex: 2,
          turnNumber: 3,
          totalTurns: 5,
          prompt: "Third codex turn",
          alreadyOpenInSideChat: true,
        });
        assert.equal(cxInc.ok, true);
        assert.equal(cxInc.navigatedInPlace, false);
        assert.equal(cxInc.navigationStatus, "dispatched");
        assert.deepEqual(dispatchedCodexBatches[1], ["up", "up", "up", "up", "up", "down", "down"]);

        mockCodexStepResult = { ok: false, reason: "accessibility_permission" };
        const infoBeforeAx = infoMessages;
        const cxAxBlocked = await wb.jumpToSideChatTurn(mockReg, {
          harness: "codex",
          sessionId: "cx-2",
          readNativeSessionId: () => "cx-2",
          turnIndex: 1,
          turnNumber: 2,
          totalTurns: 4,
          prompt: "Blocked by macOS Accessibility",
          alreadyOpenInSideChat: true,
        });
        assert.equal(cxAxBlocked.ok, true);
        assert.equal(cxAxBlocked.navigatedInPlace, false);
        assert.equal(cxAxBlocked.reason, "accessibility_permission");
        if (process.platform === "darwin") {
          assert.equal(infoMessages, infoBeforeAx + 1);
        }
        assert.equal(clipboardWrites, 0);
        wb.dispose();
      } finally {
        Module._load = origLoad;
        delete require.cache[bridgeModulePath];
        delete require.cache[extModulePath];
      }
    }

    // Verify bare `@diff` shorthand handle resolves cleanly in resolveHubMentionUri (matches MCP tool schema)
    const { resolveHubMentionUri } = require("../src/core/studioArtifacts");
    const diffFixture = path.join(fakeHome, "diff-fixture");
    fs.mkdirSync(diffFixture);
    require("node:child_process").execFileSync("git", ["init", "--quiet", diffFixture]);
    fs.writeFileSync(path.join(diffFixture, "example.txt"), "diff fixture content\n");
    const bareDiffMention = await resolveHubMentionUri("@diff", { projectPath: diffFixture });
    assert.equal(bareDiffMention.kind, "diff");
    assert.equal(bareDiffMention.ok, true, bareDiffMention.error);
    assert.match(bareDiffMention.diffText, /diff fixture content/);

    // Verify execFileAsync immediately sends EOF on child stdin so non-TTY CLIs (`codex exec`) never hang waiting for stdin
    const { execFileAsync } = require("../src/core/cliProcesses");
    const eofCheck = await execFileAsync(
      process.execPath,
      ["-e", "let n=0; process.stdin.on('data', c => n+=c.length); process.stdin.on('end', () => { console.log('EOF:'+n); });"],
      2000
    );
    assert.equal(eofCheck.ok, true);
    assert.equal(eofCheck.stdout.trim(), "EOF:0");
    assert.ok(
      !welcomeTpl.includes('id="sideChatTurnRail"') && !webviewTpl.includes('id="turnDirectoryRail"'),
      "Turn Rail must NOT mount inside Left Agent Sessions sidebar or Center Nexus template"
    );
    assert.ok(
      turnRailTpl.includes('id="turnRailNav"') &&
        turnRailTpl.includes('id="turnHoverCaption"') &&
        !turnRailTpl.includes("turnRailPopover") &&
        !turnRailCss.includes("turn-dir-popover") &&
        turnRailCss.includes(".turn-hover-caption") &&
        turnRailCss.includes("paint-order: stroke fill;") &&
        turnRailCss.includes("pointer-events: none !important;") &&
        !turnRailJs.includes("Peek ↗") &&
        !turnRailJs.includes("peekSnapshot") &&
        !bridgeJs.includes("sidechat-turn-snapshot.md") &&
        !hudJs.includes("peekSnapshot"),
      "Turn Rail must render a borderless/boxless floating hover summary caption (zero popover box, zero Peek button, zero center-pane snapshot)"
    );
    assert.ok(
      turnRailCss.includes("background: transparent !important;") &&
        turnRailCss.includes("border: none !important;") &&
        turnRailCss.includes("box-shadow: none !important;") &&
        turnRailCss.includes("width: 2.4px;") &&
        turnRailCss.includes("opacity: 0;") &&
        turnRailCss.includes("body.is-revealed .turn-dir-rail"),
      "turnRail.css must render compact 2.4px micro-dots at rest with zero pill background/border/shadow"
    );
    assert.ok(
      turnRailJs.includes("sampleCompactTurns") &&
        turnRailJs.includes("applyDockWaveFrame") &&
        turnRailJs.includes("WAVE_RADIUS_PX") &&
        turnRailJs.includes("resolveTappedRecord") &&
        !turnRailJs.includes("dotRecords"),
      "turnRail.js must implement compact milestone+recent sampling, 120fps Apple Dock cosine magnification wave, first-click pointerup jump delivery, and zero undefined dotRecords references"
    );
    assert.ok(
      glassCss.includes(VIBRANCY_TURN_RAIL_MARKER) &&
        glassCss.includes("left: 2px !important;") &&
        glassCss.includes("width: 18px !important;") &&
        glassCss.includes("display: none !important;") &&
        glassCss.includes('aria-label*="Turn Rail Active" i]') &&
        glassCss.includes(".monaco-workbench:has(.monaco-sash.active) .webview-overlay-content"),
      "themes/glass.css must stamp hub-side-turn-rail-v2, hide all Side Chat pane headers/dividers, float Turn Rail in Side Chat left gutter, and preserve sash resize"
    );

    // Verify Electron Main Process boot-time guard prevents unstyled accordion mounting prior to Electron restart
    const stampHome = path.join(tmp, "vibrancy-stamp-home");
    const s1 = recordVibrancyTurnRailStamp({
      hadMarkerBefore: false,
      patchedDuringPid: 15070,
      nowMs: 1796832000000,
      baseHome: stampHome,
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.newlyPatched, true);
    const s2 = recordVibrancyTurnRailStamp({
      hadMarkerBefore: true,
      patchedDuringPid: 15070,
      nowMs: 1796839000000,
      baseHome: stampHome,
    });
    assert.equal(s2.newlyPatched, false);
    assert.equal(readVibrancyTurnRailStamp(stampHome).patchedAtMs, 1796832000000);

    const mockMainJs = `/* !! VSCODE-VIBRANCY-START !! */ /* ${VIBRANCY_TURN_RAIL_MARKER} */`;
    const preRestartState = evaluateVibrancyTurnRailLiveState({
      mainJsText: mockMainJs,
      mainJsMtimeMs: 1796832000000,
      electronPid: 15070,
      electronBootMs: 1796822549000,
      stamp: readVibrancyTurnRailStamp(stampHome),
    });
    assert.equal(preRestartState.liveInMemory, false, "Must keep vibrancyCssActive=false before Electron PID restarts");
    assert.equal(preRestartState.needsElectronRestart, true);

    const postRestartState = evaluateVibrancyTurnRailLiveState({
      mainJsText: mockMainJs,
      mainJsMtimeMs: 1796832000000,
      electronPid: 54321,
      electronBootMs: 1796832050000,
      stamp: readVibrancyTurnRailStamp(stampHome),
    });
    assert.equal(postRestartState.liveInMemory, true, "Must set vibrancyCssActive=true once restarted Electron PID boots after patch");
    assert.equal(postRestartState.needsElectronRestart, false);
    assert.ok(getProcessStartTimeMs(process.pid) > 0, "getProcessStartTimeMs must resolve live Node/Electron PID boot timestamp");

    const actEvents = new Set(pkg.activationEvents || []);
    assert.ok(
      actEvents.has("onView:antigravity.panel") &&
        actEvents.has("onCustomEditor:antigravity.artifactEditor"),
      "package.json activationEvents must include Antigravity view/editor events so dynamic turn commands are seeded before Antigravity activates"
    );
    const viewsCfg = pkg.contributes?.views || {};
    assert.equal(viewsCfg["antigravity-sidebar"]?.[0]?.id, "harnessHub.sideTurnRail.antigravity");
    assert.equal(viewsCfg["codexSecondaryViewContainer"]?.[0]?.id, "harnessHub.sideTurnRail.codex");
    assert.equal(viewsCfg["claude-sidebar-secondary"]?.[0]?.id, "harnessHub.sideTurnRail.claude");
    for (const containerKey of ["antigravity-sidebar", "codexSecondaryViewContainer", "claude-sidebar-secondary"]) {
      const w = String(viewsCfg[containerKey][0].when || "");
      assert.ok(w.includes("harnessHub.vibrancyCssActive") && w.includes("config.harnessHub.sideChatTurnRail"));
    }

    // 4e. Synergy invariants: Antigravity `killed=1` precedence, Claude workspace `hiddenSessionIds` precedence, Electron MCP `ELECTRON_RUN_AS_NODE`, and unique command icons
    const agyCheck = new AntigravityProvider();
    agyCheck._rootDir = path.join(tmp, "agy-killed");
    agyCheck._dbPath = path.join(agyCheck._rootDir, "conversation_summaries.db");
    agyCheck._brainDir = path.join(agyCheck._rootDir, "brain");
    agyCheck._cliBrainDir = path.join(agyCheck._rootDir, "cli-brain");
    agyCheck._annotationsDir = path.join(agyCheck._rootDir, "annotations");
    fs.mkdirSync(path.join(agyCheck._brainDir, "killed-uuid"), { recursive: true });
    const kDb = new DatabaseSync(agyCheck._dbPath);
    kDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, summary TEXT, updated_at TEXT, killed INTEGER);");
    kDb.prepare("INSERT INTO conversation_summaries VALUES ('killed-uuid', 'Old', '1796800000', 1)").run();
    kDb.close();
    assert.equal(agyCheck.hasSessionOnDisk("killed-uuid"), false, "Killed Antigravity session must return false even if brain dir remains");

    fs.writeFileSync(
      path.join(slugA, "cld-live-keep.jsonl"),
      JSON.stringify({ type: "user", cwd: slugA, message: { content: "Keep Alive" } }) + "\n"
    );
    cld.setVscodeStoragePaths({ storageDbPath: fakeVscDb });
    assert.equal(cld.hasSessionOnDisk("cld-hidden"), false, "Hidden Claude session must return false in hasSessionOnDisk");
    assert.equal(cld.hasSessionOnDisk("cld-live-keep"), true, "Visible Claude session must return true in hasSessionOnDisk");

    const mcpHome = path.join(tmp, "mcp-electron-home");
    fs.mkdirSync(path.join(mcpHome, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(mcpHome, ".gemini", "config", "mcp_config.json"), "{}\n");
    fs.writeFileSync(path.join(mcpHome, ".claude.json"), "{}\n");
    const mcpReg = registerBuiltinHubMcpServer({
      serverScriptPath: path.join(rootDir, "src", "mcp", "hubMcpServer.js"),
      nodeBin: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin)",
      baseHome: mcpHome,
    });
    assert.equal(mcpReg.ok, true);
    const agyMcpDoc = JSON.parse(fs.readFileSync(path.join(mcpHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.equal(agyMcpDoc.mcpServers["harness-hub"].env.ELECTRON_RUN_AS_NODE, "1");

    const cmdIcons = (pkg.contributes?.commands || []).map((c) => c.icon).filter(Boolean);
    assert.equal(new Set(cmdIcons).size, cmdIcons.length, "All command icons in package.json must be distinct");

    // 5) 1-Click Deployment Parity, OS Permissions Preflight & Official VS Code Marketplace Manifest/Icon
    assert.equal(parseCliArgs([]).withGlass, true, "withGlass must default to true for 1-click parity");
    assert.equal(parseCliArgs(["--no-glass"]).withGlass, false, "--no-glass must cleanly opt out");
    const permReport = inspectPermissionsAndPrerequisites(
      { name: "VS Code", appDir: "", settingsPath: path.join(tmp, "User", "settings.json") },
      { withGlass: false }
    );
    assert.equal(permReport.hubDirWritable, true);
    assert.equal(permReport.settingsDirWritable, true);

    const iconPngPath = path.join(rootDir, "media", "hub-icon.png");
    assert.equal(pkg.icon, "media/hub-icon.png");
    assert.ok(fs.existsSync(iconPngPath), "media/hub-icon.png must exist for @vscode/vsce");
    const pngBuf = fs.readFileSync(iconPngPath);
    assert.deepEqual(
      Array.from(pngBuf.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "hub-icon.png must have a valid PNG signature"
    );
    assert.equal(pngBuf.readUInt32BE(16), 256, "hub-icon.png width must be 256px");
    assert.equal(pngBuf.readUInt32BE(20), 256, "hub-icon.png height must be 256px");
    assert.ok(fs.existsSync(path.join(rootDir, ".vscodeignore")), ".vscodeignore must exist");
    assert.ok(fs.existsSync(path.join(rootDir, "CHANGELOG.md")), "CHANGELOG.md must exist");
    const declaredCmds = new Set((pkg.contributes?.commands || []).map((c) => c.command));
    assert.ok(declaredCmds.has("harnessHub.enableLiquidGlass"));
    assert.ok(declaredCmds.has("harnessHub.openTurnDirectory"));

    // 6) Strict Module Architecture Guard: 0 circular dependencies & 0 upward layer violations across all JS modules
    const allJsModules = [];
    for (const dirName of ["src", "media", "scripts"]) {
      const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.name.endsWith(".js")) allJsModules.push(path.relative(rootDir, full).replace(/\\/g, "/"));
        }
      };
      walk(path.join(rootDir, dirName));
    }
    const depGraph = new Map();
    for (const relFp of allJsModules) {
      const txt = fs.readFileSync(path.join(rootDir, relFp), "utf8");
      const edges = [];
      for (const m of txt.matchAll(/require\(["'](\.[^"']+)["']\)/g)) {
        let tgt = path.posix.normalize(path.posix.join(path.posix.dirname(relFp), m[1]));
        if (!tgt.endsWith(".js")) tgt += ".js";
        edges.push(tgt);
        if (relFp.startsWith("src/core/")) {
          assert.ok(tgt.startsWith("src/core/"), `Core module ${relFp} must not import higher layer ${tgt}`);
        }
        if (relFp.startsWith("src/providers/")) {
          assert.ok(
            !tgt.startsWith("src/services/") && tgt !== "src/extension.js",
            `Provider ${relFp} must not import service/extension ${tgt}`
          );
        }
      }
      depGraph.set(relFp, edges);
    }
    const visitedNodes = new Set();
    const activeStack = new Set();
    const visitDag = (u) => {
      visitedNodes.add(u);
      activeStack.add(u);
      for (const v of depGraph.get(u) || []) {
        assert.ok(!activeStack.has(v), `Circular require detected: ${u} -> ${v}`);
        if (!visitedNodes.has(v)) visitDag(v);
      }
      activeStack.delete(u);
    };
    for (const node of depGraph.keys()) {
      if (!visitedNodes.has(node)) visitDag(node);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Start-Screen Turn Rail Hiding across Codex/Antigravity/Claude & Global Cross-Workspace Project Access", async () => {
  const Module = require("node:module");
  const { DatabaseSync } = require("node:sqlite");
  const { AntigravityProvider } = require("../src/providers/antigravityProvider");
  const { CodexProvider } = require("../src/providers/codexProvider");
  const { ClaudeProvider } = require("../src/providers/claudeProvider");
  const { buildVisualDashboardSnapshot } = require("../src/core/sessionMonitor");
  const { resolveTurnRailTitle } = require("../src/core/turnOutline");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-home-rail-proj-"));
  const origLoad = Module._load;
  try {
    // 1. Codex: `Codex.log` tracks Home screen -> Open thread -> Back to Home screen in real time
    const cdx = new CodexProvider();
    cdx._rootDir = path.join(tmp, "codex");
    cdx._stateDb = path.join(cdx._rootDir, "state_5.sqlite");
    fs.mkdirSync(cdx._rootDir, { recursive: true });
    const codexLog = path.join(tmp, "Codex.log");
    fs.writeFileSync(
      codexLog,
      [
        "2026-12-10 02:23:09.853 [info] app_server_restart_recovery_done currentConversationId=null hostId=local",
        "2026-12-10 02:23:09.896 [info] client.performance.span hostType=extension initialSurface=home",
      ].join("\n") + "\n"
    );
    const cdxAtBoot = cdx.detectFocusedSession({
      codexLogPath: codexLog,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(cdxAtBoot.sessionId, "");
    assert.equal(cdxAtBoot.isHomeScreen, true, "Codex Start screen at boot must report isHomeScreen=true");

    fs.appendFileSync(
      codexLog,
      "2026-12-10 02:23:26.868 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=true conversationId=01a25b4e-7f06-7b81-8a49-365acd2a5b42\n"
    );
    const cdxOpened = cdx.detectFocusedSession({
      codexLogPath: codexLog,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(cdxOpened.sessionId, "01a25b4e-7f06-7b81-8a49-365acd2a5b42");
    assert.equal(cdxOpened.isHomeScreen, false);

    fs.appendFileSync(
      codexLog,
      "2026-12-10 02:24:10.120 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=false conversationId=01a25b4e-7f06-7b81-8a49-365acd2a5b42\n"
    );
    const cdxBackHome = cdx.detectFocusedSession({
      codexLogPath: codexLog,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(cdxBackHome.sessionId, "");
    assert.equal(cdxBackHome.isHomeScreen, false, "A stream unmount alone does not identify Home");

    // 1b. Codex: skips empty CLI `code --install-extension` log dirs, matches reloaded PID past byte 2048 of `exthost.log`, and ignores global RPC bursts
    const fakeCodeDir = path.join(tmp, "CodeApp");
    const fakeGlobalDb = path.join(fakeCodeDir, "User", "globalStorage", "state.vscdb");
    const fakeLogsRoot = path.join(fakeCodeDir, "logs");
    fs.mkdirSync(path.dirname(fakeGlobalDb), { recursive: true });
    fs.writeFileSync(fakeGlobalDb, "");
    const guiExthostDir = path.join(fakeLogsRoot, "20261210T022121", "window1", "exthost");
    fs.mkdirSync(path.join(guiExthostDir, "openai.chatgpt"), { recursive: true });
    for (let i = 1; i <= 8; i++) {
      fs.mkdirSync(path.join(fakeLogsRoot, `20261210T02495${i}`), { recursive: true });
    }
    const paddingNoise = "2026-12-10 02:21:24.000 [info] Extension activation trace line...\n".repeat(120);
    fs.writeFileSync(
      path.join(guiExthostDir, "exthost.log"),
      "2026-12-10 02:21:23.424 [info] Extension host with pid 11111 started\n" +
        paddingNoise +
        "2026-12-10 02:57:34.902 [info] Extension host with pid 93366 started\n"
    );
    const reloadedCodexLog = path.join(guiExthostDir, "openai.chatgpt", "Codex.log");
    fs.writeFileSync(
      reloadedCodexLog,
      [
        "2026-12-10 02:21:25.388 [info] Activating Codex extension",
        "2026-12-10 02:23:26.868 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=true conversationId=01a25b4e-7f06-7b81-8a49-365acd2a5b42",
        "2026-12-10 02:57:36.713 [info] Activating Codex extension",
        "2026-12-10 02:57:36.714 [info] [CodexMcpConnection] Spawning codex app-server",
        "2026-12-10 02:57:41.949 [info] app_server_restart_recovery_done currentConversationId=null hostId=local",
        "2026-12-10 02:57:41.977 [info] client.performance.span hostType=extension initialSurface=home",
      ].join("\n") + "\n"
    );
    const cdxReloadedHome = cdx.detectFocusedSession({
      globalStorageDbPath: fakeGlobalDb,
      extHostPid: 93366,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(cdxReloadedHome.sessionId, "");
    assert.equal(
      cdxReloadedHome.isHomeScreen,
      true,
      "Reloaded window past byte 2048 of exthost.log with 8 empty CLI log folders must still resolve Home screen"
    );

    const spawnTsSec = Math.floor(Date.parse("2026-12-10T02:57:36.714") / 1000);
    const openTsMs = Date.parse("2026-12-10T02:58:00.000");
    fs.appendFileSync(
      reloadedCodexLog,
      "2026-12-10 02:58:00.000 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=true conversationId=01a25b4e-7f06-7b81-8a49-365acd2a5b42\n"
    );
    const logsDb = new DatabaseSync(path.join(cdx._rootDir, "logs_2.sqlite"));
    logsDb.exec(
      "CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, feedback_log_body TEXT);"
    );
    logsDb
      .prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, feedback_log_body) VALUES (?, ?, ?, ?)")
      .run(
        spawnTsSec + 1,
        0,
        "pid:93418:test-uuid",
        'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:1")'
      );
    const backSec = Math.floor((openTsMs + 3000) / 1000);
    logsDb
      .prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, feedback_log_body) VALUES (?, ?, ?, ?)")
      .run(
        backSec,
        100000000,
        "pid:93418:test-uuid",
        'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:26")'
      );
    logsDb
      .prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, feedback_log_body) VALUES (?, ?, ?, ?)")
      .run(
        backSec,
        102000000,
        "pid:93418:test-uuid",
        'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:27")'
      );
    logsDb.close();

    const cdxInstantBack = cdx.detectFocusedSession({
      globalStorageDbPath: fakeGlobalDb,
      extHostPid: 93366,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(cdxInstantBack.sessionId, "01a25b4e-7f06-7b81-8a49-365acd2a5b42");
    assert.equal(cdxInstantBack.isHomeScreen, false, "Global RPC bursts cannot confirm window navigation");
    // 2. Antigravity: clearing `lastConversationId` on `"/"` Start screen hides rail even when `.pbtxt` exists
    const wsDbPath = path.join(tmp, "ws-state.vscdb");
    const wsDb = new DatabaseSync(wsDbPath);
    wsDb.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");

    const agy = new AntigravityProvider();
    agy._annotationsDir = path.join(tmp, "agy-ann");
    fs.mkdirSync(agy._annotationsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agy._annotationsDir, "agy-1.pbtxt"),
      'title:"Old Chat" last_user_view_time:{seconds:1796800000 nanos:0}\n'
    );
    wsDb
      .prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
      .run("google.google-antigravity", JSON.stringify({ lastConversationId: "agy-1" }));
    assert.equal(
      agy.detectFocusedSession({ storageDbPath: wsDbPath, validSessionIds: ["agy-1"] }).sessionId,
      "agy-1"
    );
    wsDb
      .prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
      .run("google.google-antigravity", JSON.stringify({ "jetski.contentSnapshots": {} }));
    const agyHome = agy.detectFocusedSession({ storageDbPath: wsDbPath, validSessionIds: ["agy-1"] });
    assert.equal(agyHome.sessionId, "");
    assert.equal(agyHome.isHomeScreen, true, "Antigravity Start/New-Chat screen must report isHomeScreen=true");

    // 3. Claude Code: `sidebarChatSession` active vs cleared on Start/New-Chat screen
    const cld = new ClaudeProvider();
    wsDb
      .prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
      .run(
        "Anthropic.claude-code",
        JSON.stringify({
          sidebarChatSession: "cld-1",
          panelTabSessions: [],
          storedStartupConfig: { savedAt: 1796800000000 },
        })
      );
    const cldOpen = cld.detectFocusedSession({ storageDbPath: wsDbPath, validSessionIds: ["cld-1"] });
    assert.equal(cldOpen.sessionId, "cld-1");
    assert.equal(cldOpen.isHomeScreen, false);

    wsDb
      .prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)")
      .run(
        "Anthropic.claude-code",
        JSON.stringify({
          lastActivationSessionId: "b56123b0-5e35-4433-a0e1-cd3911e746781796840482346",
          panelTabSessions: [],
          storedStartupConfig: { savedAt: 1796800000000 },
        })
      );
    const cldHome = cld.detectFocusedSession({ storageDbPath: wsDbPath, validSessionIds: ["cld-1"] });
    assert.equal(cldHome.sessionId, "");
    assert.equal(cldHome.isHomeScreen, true, "Claude Start/New-Chat screen must report isHomeScreen=true");
    wsDb.close();

    // 4. `SideChatTurnRailProvider._resolveTargetSession` never falls back to historical sessions on Start screen
    Module._load = function (req, parent, isMain) {
      if (req === "vscode") {
        return {
          workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_k, d) => d }) },
          window: { onDidCloseTerminal: () => ({ dispose() {} }), setStatusBarMessage: () => {} },
          Uri: { joinPath: (...parts) => parts.join("/"), parse: (s) => ({ scheme: "file", fsPath: s }) },
          commands: { executeCommand: async () => {} },
          extensions: { getExtension: () => null },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    delete require.cache[require.resolve("../src/services/sideChatTurnRailProvider")];
    const { SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider");

    let mockDetected = { sessionId: "", focusedAt: Date.now(), isHomeScreen: true };
    const rail = new SideChatTurnRailProvider({
      harnessId: "codex",
      extensionUri: "/ext",
      registry: { detectFocusedSession: () => mockDetected },
      bridge: { invalidateTurnCursor() {} },
      getViewProvider: () => ({
        getOpenSessionState: () => ({
          openSessionKey: "codex:s1",
          selectedAt: Date.now() - 10000,
        }),
      }),
    });
    const sampleSessions = [
      { id: "s1", harness: "codex", activityState: "running" },
      { id: "s2", harness: "codex", activityState: "" },
    ];
    assert.equal(
      rail._resolveTargetSession(sampleSessions),
      null,
      "Turn Rail must resolve to null on Start screen even if stale openSessionKey or running session exists"
    );
    assert.equal(resolveTurnRailTitle(0, "sensor"), "Side Turn Rail Empty");

    mockDetected = { sessionId: "", focusedAt: 0, isHomeScreen: false };
    const railNoOpen = new SideChatTurnRailProvider({
      harnessId: "codex",
      extensionUri: "/ext",
      registry: { detectFocusedSession: () => mockDetected },
      bridge: { invalidateTurnCursor() {} },
      getViewProvider: () => ({
        getOpenSessionState: () => ({ openSessionKey: "", selectedAt: 0 }),
      }),
    });
    assert.equal(
      railNoOpen._resolveTargetSession(sampleSessions),
      null,
      "Turn Rail must never invent harnessSessions[0] when no conversation is open"
    );

    // 5. Global Cross-Workspace Projects & All Cross-Model Project Conversations/Tasks Accessible Everywhere
    const rootDir = path.join(__dirname, "..");
    const webviewJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
    assert.ok(
      webviewJs.includes("const realProjects = state.projects.filter((p) => !p.isVirtual);"),
      "PROJECTS section must be globally accessible across all workspace tabs without hiding other models' projects"
    );
    assert.ok(
      webviewJs.includes("const sessions = allProjSessions;"),
      "Expanding any Project in any workspace tab must display all cross-model conversations/tasks inside that Project"
    );
    assert.ok(
      webviewJs.includes("bodyWrap.appendChild(createSessionRow(s, true));"),
      "Project session rows must always display their model label for cross-workspace clarity"
    );
    assert.ok(
      webviewJs.includes("(s) => state.filterHarness === \"all\" || s.harness === state.filterHarness"),
      "Standalone CONVERSATIONS outside any Project must still filter by the selected workspace tab"
    );

    const dashSnap = buildVisualDashboardSnapshot({
      gitData: {
        projects: [
          {
            id: "proj:name:frontier info",
            name: "Frontier Info",
            path: "",
            isVirtual: false,
            harnesses: ["codex"],
            sessions: [{ id: "c1", harness: "codex", title: "Paper Digest", belongsToRealProject: true }],
          },
        ],
        sessions: [],
      },
      focusedProjectPath: "id:proj:name:frontier info",
      workspacePath: rootDir,
      baseHome: tmp,
    });
    assert.equal(dashSnap.focusedProject.name, "Frontier Info");
    assert.equal(dashSnap.focusedProject.path, "", "Folderless project must not borrow unrelated workspacePath Git radar");
    assert.equal(dashSnap.projectDock.length, 1);
    assert.equal(dashSnap.projectDock[0].isFocused, true);
  } finally {
    Module._load = origLoad;
    delete require.cache[require.resolve("../src/services/sideChatTurnRailProvider")];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex Native Turn-Jump State Machine (rn viewport parity), Cross-Platform Scripts & Mid-Flight Cancellation", async () => {
  const { EventEmitter } = require("node:events");
  const {
    planCodexTurnKeySteps,
    buildDarwinJxaStepScript,
    buildWin32PowerShellStepScript,
    runCodexTurnStepSequence,
  } = require("../src/core/codexTurnStepper");

  // 1:1 复刻 Codex 前端 `537379.f2298b2812.js` 中 `rn(e)` 的视口碰撞与滚屏对齐逻辑（每轮高度 1200px，阈值 ±24px）
  function simulateCodexViewportSteps(totalTurns, startTurnIdx, subTurnScrollPx, steps) {
    const turnH = 1200;
    let scrollTop = startTurnIdx * turnH + subTurnScrollPx;
    for (const dir of steps) {
      const isNext = dir === "down";
      let targetIdx = isNext ? 0 : totalTurns - 1;
      let matched = false;
      for (let idx = totalTurns - 1; idx >= 0; idx--) {
        const c = idx * turnH - scrollTop;
        if (c <= 24) {
          if (isNext) {
            targetIdx = idx + 1 < totalTurns ? idx + 1 : -1;
          } else {
            targetIdx = c < -24 ? idx : idx - 1;
          }
          matched = true;
          break;
        }
        targetIdx = idx;
      }
      if (!matched && totalTurns === 0) targetIdx = -1;
      if (targetIdx >= 0 && targetIdx < totalTurns) {
        scrollTop = targetIdx * turnH;
      }
    }
    return scrollTop;
  }

  // 全覆盖穷举校验：无论起始停在哪一轮的标题顶部（0px）还是长回复深处（+780px），规划出的按键序列都必须 100% 精准停在目标轮次顶部
  for (const total of [1, 2, 4, 7, 12]) {
    for (let startIdx = 0; startIdx < total; startIdx++) {
      for (const subOffset of [0, 780]) {
        for (let targetIdx = 0; targetIdx < total; targetIdx++) {
          const plan = planCodexTurnKeySteps({
            turnIndex: targetIdx,
            totalTurns: total,
            prevCursor: null,
            freshlyOpened: false,
          });
          assert.equal(plan.complete, true);
          assert.equal(plan.reachedIdx, targetIdx);
          const finalScroll = simulateCodexViewportSteps(total, startIdx, subOffset, plan.steps);
          assert.equal(
            finalScroll,
            targetIdx * 1200,
            `Unanchored jump failed for total=${total}, start=${startIdx}+${subOffset}, target=${targetIdx}`
          );
        }
      }
    }
  }

  // 校验新打开会话（默认停在末轮标题或末轮长回复底部）与增量游标（前进、后退、手动下滚后重点同一圆点吸回标题）
  for (const total of [2, 6, 10]) {
    for (const subOffset of [0, 920]) {
      for (let targetIdx = 0; targetIdx < total; targetIdx++) {
        const freshPlan = planCodexTurnKeySteps({
          turnIndex: targetIdx,
          totalTurns: total,
          freshlyOpened: true,
        });
        assert.equal(
          simulateCodexViewportSteps(total, total - 1, subOffset, freshPlan.steps),
          targetIdx * 1200
        );
      }
    }
    for (let curIdx = 0; curIdx < total; curIdx++) {
      for (let targetIdx = 0; targetIdx < total; targetIdx++) {
        const subOffset = curIdx === targetIdx ? 640 : 0;
        const incPlan = planCodexTurnKeySteps({
          turnIndex: targetIdx,
          totalTurns: total,
          prevCursor: { idx: curIdx, totalTurns: total, at: 1000 },
          nowMs: 5000,
        });
        assert.equal(
          simulateCodexViewportSteps(total, curIdx, subOffset, incPlan.steps),
          targetIdx * 1200,
          `Incremental cursor jump failed for total=${total}, cur=${curIdx}, target=${targetIdx}`
        );
      }
    }
  }

  // 校验 macOS JXA 与 Windows PowerShell 脚本均内置前台 PID 安全守卫并在每步末尾完整释放 Option/Alt 修饰键
  const jxaScript = buildDarwinJxaStepScript();
  assert.ok(jxaScript.includes("$.AXIsProcessTrusted()"));
  assert.ok(jxaScript.includes("var targetPid = request.editorPid;"));
  assert.ok(jxaScript.includes("? 126 : 125"));
  assert.ok(jxaScript.includes("$.CGEventSetFlags(optUp, 0);"));

  const psScript = buildWin32PowerShellStepScript();
  assert.ok(psScript.includes("$targetPid = [uint32]$request.editorPid"));
  assert.ok(psScript.includes("{ 0x26 } else { 0x28 }"));
  assert.ok(psScript.includes("keybd_event(0x12, 0, 0x0002, UIntPtr.Zero)"));

  // 校验子进程驱动器对 OK / ERR_AX_PERMISSION / 半途 kill 取消的精确解析
  const makeFakeSpawn = (stdoutText, holdOpen = false) => (_cmd, _args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killedWith = "";
    child.kill = (sig) => {
      child.killedWith = sig;
      setImmediate(() => child.emit("close", 0));
    };
    if (!holdOpen) {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(stdoutText));
        child.emit("close", 0);
      });
    }
    return child;
  };

  const okRun = await runCodexTurnStepSequence(["up", "up"], {
    platform: "darwin",
    hostPid: 71151,
    spawnImpl: makeFakeSpawn("OK:2\n"),
  });
  assert.deepEqual(okRun, { ok: true, stepsExecuted: 2 });

  const axDenied = await runCodexTurnStepSequence(["up"], {
    platform: "darwin",
    hostPid: 71151,
    spawnImpl: makeFakeSpawn("ERR_AX_PERMISSION\n"),
  });
  assert.deepEqual(axDenied, { ok: false, reason: "accessibility_permission" });

  let registeredKiller = null;
  const pendingRun = runCodexTurnStepSequence(["up", "up", "up"], {
    platform: "darwin",
    hostPid: 71151,
    registerKill: (fn) => {
      registeredKiller = fn;
    },
    spawnImpl: makeFakeSpawn("", true),
  });
  assert.equal(typeof registeredKiller, "function");
  registeredKiller();
  const cancelledRun = await pendingRun;
  assert.deepEqual(cancelledRun, { ok: false, reason: "cancelled" });
});

test("Final Global Review: Codex Refocus vs thread/list Home Detection, Start-Screen HUD/⌥⌘T Guard, Generics Preservation, Standalone Safety & Clean Uninstall", async () => {
  const Module = require("node:module");
  const { DatabaseSync } = require("node:sqlite");
  const { extractSessionTurnOutline } = require("../src/core/turnOutline");
  const {
    registerBuiltinHubMcpServer,
    unregisterBuiltinHubMcpServer,
    ensureMcpToolGuidanceInHarnesses,
    parseCodexMcpToml,
    resolveConfigPaths,
  } = require("../src/core/mcpSync");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-final-review-"));
  const origLoad = Module._load;
  try {
    // 1. `extractSessionTurnOutline` preserves code generics (`Promise<Result>`, `Vec<Item>`) while stripping system XML wrappers
    const genericJsonl = path.join(tmp, "generics-turn.jsonl");
    fs.writeFileSync(
      genericJsonl,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "<system-reminder>internal</system-reminder>Fix Promise<Result> and Map<string, Vec<Item>> handling",
        },
      }) + "\n"
    );
    const genericOutline = extractSessionTurnOutline({
      id: "gen-1",
      harness: "codex",
      filePath: genericJsonl,
    });
    assert.equal(genericOutline.turns.length, 1);
    assert.equal(
      genericOutline.turns[0].prompt,
      "Fix Promise<Result> and Map<string, Vec<Item>> handling"
    );
    // 2. Codex `logs_2.sqlite`: 235ms window-refocus burst with `thread/attachment/list` stays in-thread, while Back-to-Home with `thread/list` flips `isHomeScreen=true`
    const cdx = new CodexProvider();
    cdx._rootDir = path.join(tmp, "codex");
    fs.mkdirSync(cdx._rootDir, { recursive: true });
    const fakeCodeDir = path.join(tmp, "CodeApp");
    const fakeGlobalDb = path.join(fakeCodeDir, "User", "globalStorage", "state.vscdb");
    const guiExthostDir = path.join(fakeCodeDir, "logs", "20261210T102028", "window1", "exthost");
    fs.mkdirSync(path.dirname(fakeGlobalDb), { recursive: true });
    fs.writeFileSync(fakeGlobalDb, "");
    fs.mkdirSync(path.join(guiExthostDir, "openai.chatgpt"), { recursive: true });
    fs.writeFileSync(
      path.join(guiExthostDir, "exthost.log"),
      "2026-12-10 10:20:29.000 [info] Extension host with pid 77889 started\n"
    );
    const codexLog = path.join(guiExthostDir, "openai.chatgpt", "Codex.log");
    fs.writeFileSync(
      codexLog,
      [
        "2026-12-10 10:20:31.287 [info] Activating Codex extension",
        "2026-12-10 10:20:31.287 [info] [CodexMcpConnection] Spawning codex app-server",
        "2026-12-10 10:20:51.193 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=true conversationId=01a25b4e-7f06-7b81-8a49-365acd2a5b42",
      ].join("\n") + "\n"
    );

    const spawnSec = Math.floor(Date.parse("2026-12-10T10:20:31.287") / 1000);
    const openMs = Date.parse("2026-12-10T10:20:51.193");
    const logsDbPath = path.join(cdx._rootDir, "logs_2.sqlite");
    const ldb = new DatabaseSync(logsDbPath);
    ldb.exec(
      "CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, feedback_log_body TEXT);"
    );
    const ins = ldb.prepare(
      "INSERT INTO logs (ts, ts_nanos, process_uuid, feedback_log_body) VALUES (?, ?, ?, ?)"
    );
    ins.run(
      spawnSec + 1,
      0,
      "proc-live-1",
      'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:1")'
    );
    // Window refocus 4s later: 235ms gap between getAuthStatus #11 and thread/attachment/list + getAuthStatus #12
    const refocusSec = Math.floor((openMs + 4000) / 1000);
    ins.run(
      refocusSec,
      202000000,
      "proc-live-1",
      'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:11")'
    );
    ins.run(
      refocusSec,
      438000000,
      "proc-live-1",
      'app-server request: thread/attachment/list connection_id=ConnectionId(0) request_id=String("app-server-manager:att-1")'
    );
    ins.run(
      refocusSec,
      443000000,
      "proc-live-1",
      'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:12")'
    );

    const afterRefocus = cdx.detectFocusedSession({
      globalStorageDbPath: fakeGlobalDb,
      extHostPid: 77889,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(
      afterRefocus.isHomeScreen,
      false,
      "235ms window-refocus burst containing thread/attachment/list must NOT false-positive as Home screen"
    );
    assert.equal(afterRefocus.sessionId, "01a25b4e-7f06-7b81-8a49-365acd2a5b42");

    // Auth and list RPCs also occur during background refreshes.
    const homeSec = refocusSec + 10;
    ins.run(
      homeSec,
      100000000,
      "proc-live-1",
      'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:13")'
    );
    ins.run(
      homeSec,
      115000000,
      "proc-live-1",
      'app-server request: thread/list connection_id=ConnectionId(0) request_id=String("app-server-manager:list-1")'
    );
    ins.run(
      homeSec,
      120000000,
      "proc-live-1",
      'app-server request: getAuthStatus connection_id=ConnectionId(0) request_id=String("extension-request:14")'
    );
    ldb.close();

    const afterBackWithList = cdx.detectFocusedSession({
      globalStorageDbPath: fakeGlobalDb,
      extHostPid: 77889,
      validSessionIds: ["01a25b4e-7f06-7b81-8a49-365acd2a5b42"],
    });
    assert.equal(afterBackWithList.isHomeScreen, false);
    assert.equal(afterBackWithList.sessionId, afterRefocus.sessionId);

    // 3. `findOrphanedRecords` never flags standalone `CONVERSATIONS` (`belongsToRealProject: false`) for deletion
    const deletedTmpCwd = path.join(tmp, "gone-launch-cwd");
    const orphanRes = findOrphanedRecords(
      {
        projects: [],
        sessions: [
          {
            id: "standalone-1",
            harness: "codex",
            title: "Standalone Chat",
            projectPath: deletedTmpCwd,
            belongsToRealProject: false,
          },
        ],
      },
      { baseHome: tmp }
    );
    assert.equal(orphanRes.orphanedSessions.length, 0);

    // 4. `ClaudeProvider.deleteSession` passes workspace `storageDbPath` when checking if deleted session is currently open
    const cld = new ClaudeProvider();
    const cldProjDir = path.join(tmp, "claude-projects", "-Users-test");
    fs.mkdirSync(cldProjDir, { recursive: true });
    const cldFile = path.join(cldProjDir, "sess-open-ws.jsonl");
    fs.writeFileSync(cldFile, '{"type":"user","message":{"content":"hi"}}\n');
    cld._projectsRoot = path.join(tmp, "claude-projects");
    cld._annotationsPath = path.join(tmp, "claude-annotations.json");
    cld._vscodeWorkspaceStateDbPath = path.join(tmp, "ws-claude.vscdb");
    let observedStorageDb = "";
    const executedCmds = [];
    cld.detectFocusedSession = (opts = {}) => {
      observedStorageDb = opts.storageDbPath || "";
      return { sessionId: "sess-open-ws", focusedAt: Date.now(), isHomeScreen: false };
    };
    const fakeVscodeForClaude = {
      extensions: { getExtension: () => ({ isActive: true }) },
      commands: {
        executeCommand: async (cmd) => {
          executedCmds.push(cmd);
        },
      },
      Uri: { file: (fp) => ({ fsPath: fp }) },
      workspace: {
        fs: {
          delete: async (u) => fs.rmSync(u.fsPath, { recursive: true, force: true }),
        },
      },
    };
    const delRes = await cld.deleteSession(fakeVscodeForClaude, {
      sessionId: "sess-open-ws",
      filePath: cldFile,
    });
    assert.equal(delRes.ok, true);
    assert.equal(observedStorageDb, cld._vscodeWorkspaceStateDbPath);
    assert.ok(executedCmds.includes("claude-vscode.newConversation"));

    // 5. `SideChatTelemetryHud` & `showTurnDirectoryPalette` hide/guard when on Start screen (`openSessionKey === ""` / `isHomeScreen === true`)
    const infoMessages = [];
    const makeStatusItem = () => ({
      text: "",
      tooltip: null,
      visible: false,
      show() {
        this.visible = true;
      },
      hide() {
        this.visible = false;
      },
      dispose() {},
    });
    const statusItems = [];
    Module._load = function (req, parent, isMain) {
      if (req === "vscode") {
        return {
          StatusBarAlignment: { Right: 2 },
          MarkdownString: class {
            constructor() {
              this.value = "";
              this.isTrusted = false;
            }
            appendMarkdown(s) {
              this.value += s;
            }
          },
          window: {
            createStatusBarItem: () => {
              const it = makeStatusItem();
              statusItems.push(it);
              return it;
            },
            showInformationMessage: (msg) => {
              infoMessages.push(msg);
            },
          },
          workspace: {
            getConfiguration: () => ({ get: (_k, d) => d }),
          },
        };
      }
      return origLoad.apply(this, [req, parent, isMain]);
    };
    delete require.cache[require.resolve("../src/services/hudAndSearch")];
    const { SideChatTelemetryHud, showTurnDirectoryPalette } = require("../src/services/hudAndSearch");

    const sampleJsonl = path.join(tmp, "hud-turn-test.jsonl");
    fs.writeFileSync(
      sampleJsonl,
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Hello turn 1" } }) + "\n"
    );
    const hud = new SideChatTelemetryHud({
      registry: { computeFingerprint: () => "fp", loadAll: () => ({ sessions: [] }), getCatalog: () => [] },
    });
    clearInterval(hud._pollTimer);
    const sampleSess = {
      id: "s-hist",
      harness: "codex",
      title: "Historical Session",
      filePath: sampleJsonl,
      model: "gpt-5.4",
      tokensUsed: 1200,
      updatedAt: Date.now(),
    };
    hud.update({
      sessions: [sampleSess],
      catalog: [{ id: "codex", name: "Codex", flagshipModel: "gpt-5.4" }],
      activeHarness: "codex",
      openSessionKey: "",
    });
    assert.equal(
      hud._turnItem.visible,
      false,
      "Turn-count status bar item must stay hidden on Start screen when openSessionKey is empty"
    );
    hud.update({
      sessions: [sampleSess],
      catalog: [{ id: "codex", name: "Codex", flagshipModel: "gpt-5.4" }],
      activeHarness: "codex",
      openSessionKey: "codex:s-hist",
    });
    assert.equal(hud._turnItem.visible, true);
    hud.dispose();

    const paletteOnHome = await showTurnDirectoryPalette({
      registry: {
        loadAll: () => ({ sessions: [sampleSess] }),
        resolveDefaultHarness: () => "codex",
        detectFocusedSession: () => ({ sessionId: "", focusedAt: Date.now(), isHomeScreen: true }),
      },
      bridge: {},
      viewProvider: {
        getOpenSessionState: () => ({ openSessionKey: "", selectedAt: 0 }),
        getActiveHarnessState: () => ({ harness: "codex", lastSwitchAt: 0 }),
      },
    });
    assert.equal(paletteOnHome, null);
    assert.ok(infoMessages.some((m) => m.includes("Open a conversation in Side Chat first")));

    // 6. `unregisterBuiltinHubMcpServer` cleanly removes `harness-hub` MCP & guidance block while preserving user MCP servers & rules
    const mcpHome = path.join(tmp, "mcp-home");
    const cfgPaths = resolveConfigPaths(mcpHome);
    fs.mkdirSync(path.dirname(cfgPaths.antigravityMcp), { recursive: true });
    fs.mkdirSync(path.dirname(cfgPaths.codexToml), { recursive: true });
    fs.mkdirSync(path.dirname(cfgPaths.claudeRules), { recursive: true });
    fs.writeFileSync(
      cfgPaths.antigravityMcp,
      JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "ctx7"] } } }, null, 2)
    );
    fs.writeFileSync(
      cfgPaths.codexToml,
      'model = "gpt-5.4"\n\n[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "ctx7"]\nenabled = true\n'
    );
    fs.writeFileSync(
      cfgPaths.claudeJson,
      JSON.stringify({ mcpServers: { context7: { type: "stdio", command: "npx", args: ["-y", "ctx7"] } } }, null, 2)
    );
    fs.writeFileSync(cfgPaths.codexRules, "# My Custom Rule\n- Keep code clean.\n");

    const serverScriptPath = path.resolve(__dirname, "..", "src", "mcp", "hubMcpServer.js");
    registerBuiltinHubMcpServer({ serverScriptPath, baseHome: mcpHome });
    ensureMcpToolGuidanceInHarnesses(mcpHome);
    assert.ok(parseCodexMcpToml(fs.readFileSync(cfgPaths.codexToml, "utf8")).has("harness-hub"));
    assert.ok(fs.readFileSync(cfgPaths.codexRules, "utf8").includes("HUB:MCP-TOOL-GUIDANCE:START"));

    const otherPath = path.join(tmp, "other-install", "src", "mcp", "hubMcpServer.js");
    const otherConfig = JSON.parse(fs.readFileSync(cfgPaths.claudeJson, "utf8"));
    otherConfig.mcpServers["harness-hub"].args = [otherPath];
    fs.writeFileSync(cfgPaths.claudeJson, JSON.stringify(otherConfig));
    const pkg = require("../package.json");
    assert.equal(pkg.scripts["vscode:prepublish"], "npm test");
    const hook = pkg.scripts["vscode:uninstall"].split(" ");
    assert.equal(hook[0], "node");
    require("node:child_process").execFileSync(process.execPath, [hook[1]], {
      cwd: path.dirname(require.resolve("../package.json")),
      env: { ...process.env, HOME: mcpHome, USERPROFILE: mcpHome },
    });
    assert.equal(parseCodexMcpToml(fs.readFileSync(cfgPaths.codexToml, "utf8")).has("harness-hub"), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPaths.claudeJson, "utf8")).mcpServers["harness-hub"].args, [otherPath]);
    assert.ok(fs.readFileSync(cfgPaths.claudeRules, "utf8").includes("HUB:MCP-TOOL-GUIDANCE"));
    registerBuiltinHubMcpServer({ serverScriptPath, baseHome: mcpHome });

    const unreg = unregisterBuiltinHubMcpServer({ baseHome: mcpHome });
    assert.deepEqual(unreg.removed.sort(), ["antigravity", "claude", "codex"]);
    assert.equal(
      JSON.parse(fs.readFileSync(cfgPaths.antigravityMcp, "utf8")).mcpServers["harness-hub"],
      undefined
    );
    assert.ok(JSON.parse(fs.readFileSync(cfgPaths.antigravityMcp, "utf8")).mcpServers.context7);
    assert.equal(parseCodexMcpToml(fs.readFileSync(cfgPaths.codexToml, "utf8")).has("harness-hub"), false);
    assert.equal(parseCodexMcpToml(fs.readFileSync(cfgPaths.codexToml, "utf8")).has("context7"), true);
    assert.equal(
      JSON.parse(fs.readFileSync(cfgPaths.claudeJson, "utf8")).mcpServers["harness-hub"],
      undefined
    );
    const cleanedRules = fs.readFileSync(cfgPaths.codexRules, "utf8");
    assert.equal(cleanedRules.includes("HUB:MCP-TOOL-GUIDANCE"), false);
    assert.ok(cleanedRules.includes("# My Custom Rule"));
  } finally {
    Module._load = origLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.0.1 Regression: Standalone Conversation Isolation, Side Chat Universal Dropzone (.pptx/Finder) & 100% English Public Docs/UI", async () => {
  const Module = require("node:module");
  const { DatabaseSync } = require("node:sqlite");
  const {
    resolveStandaloneWorkspaceDir,
    ensureStandaloneWorkspaceDir,
    isStandaloneScratchDir,
  } = require("../src/core/workspacePaths");
  const { resolveTurnRailTitle } = require("../src/core/turnOutline");
  const { readProjectTopology } = require("../src/core/projectMemory");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v201-"));
  const origLoad = Module._load;
  try {
    // 1. Standalone scratch workspace recognition & backward-compatible Deep Read / Code Review title resolution
    const standaloneDir = ensureStandaloneWorkspaceDir(tmp);
    assert.equal(standaloneDir, resolveStandaloneWorkspaceDir(tmp));
    assert.equal(fs.existsSync(standaloneDir), true);
    assert.equal(isStandaloneScratchDir(standaloneDir, tmp), true);
    assert.equal(isStandaloneScratchDir(path.join(tmp, "Documents", "Codex", "2026-12-10", "run"), tmp), true);
    assert.equal(isStandaloneScratchDir(path.join(tmp, "Projects", "real-repo"), tmp), false);

    assert.equal(DEEP_READ_SESSION_TITLE, "AI Briefing Deep Read");
    assert.equal(CODE_REVIEW_SESSION_TITLE, "AI Code Review");
    assert.equal(
      resolveDeepReadSessionId([{ id: "legacy-dr", title: "AI 情报精读", updatedAt: 100 }], ""),
      "legacy-dr",
      "Existing Chinese deep-read threads on disk must still be adopted seamlessly"
    );
    assert.equal(
      resolveDeepReadSessionId([{ id: "legacy-cr", title: "AI 代码审查", updatedAt: 100 }], "", CODE_REVIEW_SESSION_TITLE),
      "legacy-cr"
    );

    // 2. Ordinary projectless Antigravity & Claude chats never merge into existing Projects via open folder / scratch dir
    const realProjDir = path.join(tmp, "Projects", "CodeHarness");
    fs.mkdirSync(realProjDir, { recursive: true });

    const agy = new AntigravityProvider();
    agy._rootDir = path.join(tmp, ".gemini", "antigravity");
    agy._dbPath = path.join(agy._rootDir, "conversation_summaries.db");
    agy._annotationsDir = path.join(agy._rootDir, "annotations");
    agy._brainDir = path.join(agy._rootDir, "brain");
    agy._cliBrainDir = path.join(tmp, ".gemini", "antigravity-cli", "brain");
    agy._projectsDir = path.join(tmp, ".gemini", "config", "projects");
    fs.mkdirSync(agy._rootDir, { recursive: true });
    fs.mkdirSync(agy._projectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agy._projectsDir, "p-real.json"),
      JSON.stringify({
        id: "p-real",
        name: "Code Harness",
        projectResources: { resources: [{ folderUri: `file://${realProjDir}` }] },
      })
    );
    fs.writeFileSync(
      path.join(agy._projectsDir, "p-scratch.json"),
      JSON.stringify({
        id: "p-scratch",
        name: "Conversations",
        isWorkspaceOnly: true,
        projectResources: { resources: [{ folderUri: `file://${standaloneDir}` }] },
      })
    );
    const agyDb = new DatabaseSync(agy._dbPath);
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 1,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        not_fully_idle INTEGER NOT NULL DEFAULT 0
      );
    `);
    const nowIso = new Date().toISOString();
    // Session WITH no project_id even though realProjDir was open in workspace_uris -> MUST stay standalone!
    agyDb
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, project_id) VALUES (?, ?, ?, ?, ?)"
      )
      .run("agy-plain-chat", "Ordinary Chat", nowIso, JSON.stringify([`file://${realProjDir}`]), "");
    // Session started inside standalone Conversations mount -> MUST stay standalone!
    agyDb
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, project_id) VALUES (?, ?, ?, ?, ?)"
      )
      .run("agy-conv-mount", "Mounted Standalone Chat", nowIso, JSON.stringify([`file://${standaloneDir}`]), "p-scratch");
    agyDb.close();

    const cld = new ClaudeProvider();
    cld._projectsRoot = path.join(tmp, ".claude", "projects");
    cld._annotationsPath = path.join(tmp, ".multi-harness-hub", "claude-annotations.json");
    const cldScratchSlug = path.join(cld._projectsRoot, "-Conversations");
    const cldDocsSlug = path.join(cld._projectsRoot, "-Documents");
    fs.mkdirSync(cldScratchSlug, { recursive: true });
    fs.mkdirSync(cldDocsSlug, { recursive: true });
    fs.writeFileSync(
      path.join(cldScratchSlug, "cld-conv-1.jsonl"),
      JSON.stringify({ type: "user", cwd: standaloneDir, message: { content: "Hello standalone Claude" } }) + "\n"
    );
    fs.writeFileSync(
      path.join(cldDocsSlug, "cld-docs-1.jsonl"),
      JSON.stringify({ type: "user", cwd: path.join(tmp, "Documents"), message: { content: "Broad Documents chat" } }) + "\n"
    );

    const reg = new ProviderRegistry([agy, cld], { baseHome: tmp });
    const loaded = reg.loadAll({});
    const realProjs = loaded.projects.filter((p) => !p.isVirtual);
    assert.equal(realProjs.some((p) => p.name === "Conversations"), false, "Standalone Conversations mount must never appear in PROJECTS");
    assert.equal(realProjs.some((p) => p.name === "Documents"), false, "Broad ~/Documents Claude chat must never create a fake Project");
    const standaloneKeys = new Set(loaded.standaloneSessions.map((s) => `${s.harness}:${s.id}`));
    assert.equal(standaloneKeys.has("antigravity:agy-plain-chat"), true);
    assert.equal(standaloneKeys.has("antigravity:agy-conv-mount"), true);
    assert.equal(standaloneKeys.has("claude:cld-conv-1"), true);
    assert.equal(standaloneKeys.has("claude:cld-docs-1"), true);

    // 3. Pending standalone launch pinning: even if a real project session spawns right after clicking standalone `+`, it pins to CONVERSATIONS
    const cldRealSlug = path.join(cld._projectsRoot, "-CodeHarness");
    fs.mkdirSync(cldRealSlug, { recursive: true });

    const attachedCalls = [];
    Module._load = function (req, parent, isMain) {
      if (req === "vscode") {
        return {
          workspace: {
            workspaceFolders: [{ uri: { fsPath: standaloneDir, toString: () => `file://${standaloneDir}` } }],
            getConfiguration: () => ({ get: (_k, d) => d }),
            registerTextDocumentContentProvider: () => ({ dispose() {} }),
          },
          window: {
            activeTextEditor: null,
            onDidCloseTerminal: () => ({ dispose() {} }),
            setStatusBarMessage: () => {},
            showWarningMessage: async () => undefined,
            showInformationMessage: async () => undefined,
          },
          Uri: {
            file: (fp) => ({ scheme: "file", fsPath: fp, toString: () => `file://${fp}` }),
            parse: (s) => ({ scheme: "file", fsPath: s.replace(/^file:\/\//, "") }),
            joinPath: (...parts) => parts.join("/"),
          },
          commands: {
            executeCommand: async (cmd, arg) => {
              attachedCalls.push({ cmd, arg });
            },
          },
          extensions: { getExtension: () => null },
          env: { clipboard: { writeText: async () => {} } },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    delete require.cache[require.resolve("../src/services/workspaceBridge")];
    delete require.cache[require.resolve("../src/services/agentSessionsSidebar")];
    delete require.cache[require.resolve("../src/services/sideChatTurnRailProvider")];
    const { WorkspaceBridge, resolveActiveProjectWorkspaceFolder } = require("../src/services/workspaceBridge");
    const { AgentSessionsSidebarProvider } = require("../src/services/agentSessionsSidebar");
    const { SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider");

    assert.equal(
      resolveActiveProjectWorkspaceFolder({
        workspace: { workspaceFolders: [{ uri: { fsPath: standaloneDir } }] },
      }),
      "",
      "Neutral standalone Conversations folder must resolve to empty project workspace path"
    );

    const bridge = new WorkspaceBridge();
    const svp = new AgentSessionsSidebarProvider("/ext", reg, bridge);
    const launchTs = Date.now();
    svp._recordPendingStandaloneLaunch("claude", launchTs);

    // Simulate Claude writing a brand-new session inside `realProjDir` 2 seconds after standalone `+` click
    fs.writeFileSync(
      path.join(cldRealSlug, "cld-spawned-from-plus.jsonl"),
      JSON.stringify({ type: "user", cwd: realProjDir, message: { content: "Standalone question while project open" } }) + "\n"
    );
    reg.invalidateAll();
    const beforeAdopt = reg.loadAll({});
    assert.equal(
      beforeAdopt.sessions.find((s) => s.id === "cld-spawned-from-plus")?.belongsToRealProject,
      true
    );
    const nativeFocus = reg.detectFocusedSession;
    reg.detectFocusedSession = () => ({ sessionId: "", focusedAt: 0 });
    assert.equal(svp._adoptPendingStandaloneSessions(beforeAdopt), false);
    assert.equal(readProjectTopology(tmp).sessionOverrides["claude:cld-spawned-from-plus"], undefined);
    reg.detectFocusedSession = () => ({ sessionId: "cld-spawned-from-plus", focusedAt: launchTs + 1000 });
    assert.equal(svp._adoptPendingStandaloneSessions(beforeAdopt), true);
    reg.detectFocusedSession = nativeFocus;
    const afterAdopt = reg.loadAll({});
    assert.equal(
      afterAdopt.sessions.find((s) => s.id === "cld-spawned-from-plus")?.belongsToRealProject,
      false,
      "Session spawned from standalone + button must stay pinned in CONVERSATIONS"
    );
    assert.equal(readProjectTopology(tmp).sessionOverrides["claude:cld-spawned-from-plus"]?.standalone, true);
    svp.dispose();

    // 4. Side Chat Turn Rail Dropzone title & sandboxed `.pptx` attachment relay to `chatgpt.addFileToThread`
    assert.equal(resolveTurnRailTitle(0, "dropzone"), "Side Turn Rail Preview Dropzone");
    assert.equal(resolveTurnRailTitle(8, "dropzone"), "Side Turn Rail Preview Dropzone");

    const codexRail = new SideChatTurnRailProvider({
      harnessId: "codex",
      extensionUri: "/ext",
      registry: reg,
      bridge,
    });
    codexRail._view = { visible: true, webview: { postMessage: async () => true } };
    codexRail.setExternalDragActive(true);
    assert.equal(codexRail._railUiMode, "dropzone");

    await codexRail._handleMessage({ type: "setRailUiState", mode: "sensor", dropReceived: true, dropId: 1, dragRevision: 1 });
    await codexRail._handleMessage({
      type: "attachDroppedFiles", dropId: 1, dragRevision: 1,
      filePaths: [],
      entries: [
        {
          relPath: "deck.pptx",
          name: "deck.pptx",
          isDir: false,
          base64: Buffer.from("PPTX-BINARY-PAYLOAD").toString("base64"),
        },
      ],
    });
    assert.equal(codexRail._railUiMode, "sensor", "Dropzone must collapse back to sensor immediately after drop");
    const addFileCall = attachedCalls.find((c) => c.cmd === "chatgpt.addFileToThread");
    assert.ok(addFileCall, "Dropped .pptx must invoke chatgpt.addFileToThread");
    assert.ok(String(addFileCall.arg?.fsPath || "").endsWith("deck.pptx"));
    assert.equal(fs.existsSync(addFileCall.arg.fsPath), true);
    codexRail.dispose();
    bridge.dispose();

    // 5. Public docs, installers, package manifest, and UI summaries contain zero Chinese characters
    const rootDir = path.resolve(__dirname, "..");
    for (const rel of [
      "README.md",
      "README.en.md",
      "CHANGELOG.md",
      ".github/RELEASING.md",
      "Install-Workbench.command",
      "install.sh",
      "install.ps1",
      "package.json",
    ]) {
      const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
      const zh = content.match(/[\u4e00-\u9fff]+/g) || [];
      assert.equal(zh.length, 0, `Public file ${rel} must be 100% English (found: ${zh.join(", ")})`);
    }
  } finally {
    Module._load = origLoad;
    delete require.cache[require.resolve("../src/services/workspaceBridge")];
    delete require.cache[require.resolve("../src/services/agentSessionsSidebar")];
    delete require.cache[require.resolve("../src/services/sideChatTurnRailProvider")];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 60. v2.0.2 回归验证：左栏向上滚动防回拽、原生 Explorer 零 `> Conversations` 假目录栏、快速拖入防闪烁、子项目 Diff 与孤立会话清理
test("v2.0.2 Regressions: Left Sidebar scroll sovereignty, clean Explorer without synthetic Conversations pane, dropzone resize grace, subproject Git Diff & orphan session cleanup", async () => {
  const rootDir = path.resolve(__dirname, "..");

  // 1. Left Sidebar scroll sovereignty & zero NexusDashboardController synthetic selectSession ping-pong
  const welcomePanelSrc = fs.readFileSync(
    path.join(rootDir, "src", "services", "nexusDashboardPanel.js"),
    "utf8"
  );
  assert.equal(
    welcomePanelSrc.includes("vp.syncHighlightSession("),
    false,
    "NexusDashboardController.pushNexusState must never emit synthetic selectSession messages that yank left-sidebar scroll"
  );

  const webviewJsSrc = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
  assert.ok(
    webviewJsSrc.includes("lastUserScrollAt") &&
      webviewJsSrc.includes("lastAutoScrolledSessionKey") &&
      webviewJsSrc.includes("markUserListScrollIntent"),
    "agentSessionsSidebar.js must guard scrollActiveProjectAndSessionIntoView with lastUserScrollAt and lastAutoScrolledSessionKey"
  );
  assert.ok(
    webviewJsSrc.includes("window.hubFileDragAndDrop") &&
      fs.readFileSync(path.join(rootDir, "media", "fileDragAndDrop.js"), "utf8").includes("encodeURIComponent(seg)"),
    "shared toFileUri must segment-encode # and ? safely"
  );

  // 2. Neutral ~/.multi-harness-hub/Conversations mount for 0-folder Codex compatibility + collapse-safe Explorer header hiding
  const extSrc = fs.readFileSync(path.join(rootDir, "src", "extension.js"), "utf8");
  assert.equal(
    extSrc.includes("maybeCloseLegacyStandaloneWorkspace"),
    false,
    "extension.js must never force-close ~/.multi-harness-hub/Conversations (which triggers Codex 'Please open a folder or workspace to continue')"
  );
  assert.ok(
    extSrc.includes("ensureStandaloneWorkspaceMounted") &&
      extSrc.includes("VIBRANCY_EXPLORER_SCRATCH_MARKER"),
    "extension.js must mount ~/.multi-harness-hub/Conversations on 0-folder windows and track hub-standalone-explorer-hide-v1"
  );

  // 3. Fast-drag dropzone 360ms resize grace + Center Editor WebviewPanel pointer-events freedom
  const turnRailJsSrc = fs.readFileSync(path.join(rootDir, "media", "turnRail.js"), "utf8");
  assert.ok(
    turnRailJsSrc.includes("dropzoneEnteredAt") && turnRailJsSrc.includes("refreshDropWatchdog(520)"),
    "turnRail.js must apply a resize grace window on dragleave so fast drags across the 12px/18px sensor never collapse prematurely"
  );
  const glassCssSrc = fs.readFileSync(path.join(rootDir, "themes", "glass.css"), "utf8");
  assert.ok(
    glassCssSrc.includes(require("../src/core/mcpSync").VIBRANCY_EXPLORER_SCRATCH_MARKER),
    "Explorer deployment marker must match the bundled stylesheet"
  );
  assert.equal(
    glassCssSrc.includes('[aria-label^="Conversations " i]'),
    false,
    "glass.css must not rely on broken [aria-label^='Conversations '] selector (VS Code prefixes 'Explorer Section: ')"
  );
  assert.ok(
    glassCssSrc.includes('.webview-overlay-content:has(iframe.webview[src*="purpose=webviewView" i])'),
    "glass.css must scope webview-overlay-content pointer-events override strictly to sidebar WebviewViews"
  );
  assert.equal(
    /\.monaco-workbench:not\(:has\(\.monaco-sash\.active\)\)\s+\.webview-overlay-content\s*,/.test(
      glassCssSrc
    ),
    false,
    "glass.css must not force pointer-events:auto on Center Editor WebviewPanel overlays"
  );

  // 4. Placeholder 0-turn blank session must not synthesize fake Turn #1
  const { extractSessionTurnOutline } = require("../src/core/turnOutline");
  const blankOutline = extractSessionTurnOutline({
    id: "blank-0",
    harness: "codex",
    title: "New Conversation",
    projectPath: "",
    filePath: "",
  });
  assert.equal(blankOutline.totalTurns, 0, "0-turn placeholder session must stay at 0 turns");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v202-reg-"));
  try {
    // 5. registerCustomProject & promoteIndependentProject must reject ~/.multi-harness-hub/Conversations
    const {
      registerCustomProject,
      buildCollaborativeActionPayload,
      resolveProjectMemoryPaths,
    } = require("../src/core/projectMemory");
    const { ensureStandaloneWorkspaceDir } = require("../src/core/workspacePaths");
    const scratchDir = ensureStandaloneWorkspaceDir(tmp);
    const regScratch = registerCustomProject({ projectPath: scratchDir, baseHome: tmp });
    assert.equal(regScratch.ok, false, "registerCustomProject must reject standalone scratch dir");

    const reg = new ProviderRegistry(null, { baseHome: tmp });
    const promScratch = await reg.promoteIndependentProject(null, { projectPath: scratchDir });
    assert.equal(promScratch.ok, false, "promoteIndependentProject must reject standalone scratch dir");
    reg.dispose();

    // 5b. CodexProvider.readStorage must never expose ~/.multi-harness-hub/Conversations as a Project even if Codex SQLite / global-state recorded it
    const { CodexProvider } = require("../src/providers/codexProvider");
    const { DatabaseSync } = require("node:sqlite");
    const cdxHome = path.join(tmp, ".codex");
    fs.mkdirSync(cdxHome, { recursive: true });
    const cdxDbPath = path.join(cdxHome, "state_5.sqlite");
    const cdb = new DatabaseSync(cdxDbPath);
    cdb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, preview TEXT,
        cwd TEXT, model TEXT, project_id TEXT, is_pinned INTEGER, rollout_path TEXT,
        tokens_used INTEGER, archived INTEGER, source TEXT, recency_at_ms INTEGER, updated_at_ms INTEGER, updated_at INTEGER
      );
    `);
    cdb.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?)").run("proj-scratch", "Conversations", "{}", 0, 1700000000000);
    cdb.prepare("INSERT INTO project_roots VALUES (?, ?, ?)").run("proj-scratch", scratchDir, 0);
    cdb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "thr-standalone-1", "", "CCFA vs SCI Paper Question", "CCFA vs SCI", "",
      scratchDir, "gpt-6.2-astra", "proj-scratch", 0, "", 120, 0, "vscode", 1700000005000, 1700000005000, 1700000005
    );
    cdb.close();
    fs.writeFileSync(
      path.join(cdxHome, ".codex-global-state.json"),
      JSON.stringify({
        "local-projects": { "lp-scratch": { name: "Conversations", rootPaths: [scratchDir] } },
        "thread-project-assignments": { "thr-standalone-1": { projectId: "proj-scratch" } },
      }),
      "utf8"
    );
    const cdxProv = new CodexProvider();
    cdxProv._rootDir = cdxHome;
    cdxProv._stateDb = cdxDbPath;
    cdxProv._globalStatePath = path.join(cdxHome, ".codex-global-state.json");
    const cdxSnap = cdxProv.readStorage({ limit: 20, hideAutomatedReviews: true });
    assert.equal(
      cdxSnap.projects.some((p) => !p.isVirtual),
      false,
      "CodexProvider must never materialize ~/.multi-harness-hub/Conversations as a real Project"
    );
    assert.equal(cdxSnap.sessions.length, 1);
    assert.equal(cdxSnap.sessions[0].id, "thr-standalone-1");
    assert.equal(cdxSnap.sessions[0].belongsToRealProject, false);

    // 5c. Per-marker Vibrancy CSS stamp tracking preserves Turn Rail backward compatibility while tracking Explorer scratch CSS marker
    const {
      VIBRANCY_TURN_RAIL_MARKER,
      VIBRANCY_EXPLORER_SCRATCH_MARKER,
      recordVibrancyTurnRailStamp,
      recordVibrancyMarkerStamp,
      readVibrancyTurnRailStamp,
      readVibrancyMarkerStamp,
      evaluateVibrancyMarkerLiveState,
    } = require("../src/core/mcpSync");
    recordVibrancyTurnRailStamp({ hadMarkerBefore: false, patchedDuringPid: 100, nowMs: 10000, baseHome: tmp });
    recordVibrancyMarkerStamp({
      marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
      hadMarkerBefore: false,
      patchedDuringPid: 200,
      nowMs: 20000,
      baseHome: tmp,
    });
    assert.equal(readVibrancyTurnRailStamp(tmp)?.patchedAtMs, 10000);
    assert.equal(readVibrancyMarkerStamp(VIBRANCY_EXPLORER_SCRATCH_MARKER, tmp)?.patchedAtMs, 20000);
    const expLiveBeforeRestart = evaluateVibrancyMarkerLiveState({
      marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
      mainJsText: `/* VSCODE-VIBRANCY-START */ ${VIBRANCY_TURN_RAIL_MARKER} ${VIBRANCY_EXPLORER_SCRATCH_MARKER}`,
      mainJsMtimeMs: 20000,
      electronPid: 200,
      electronBootMs: 15000,
      stamp: readVibrancyMarkerStamp(VIBRANCY_EXPLORER_SCRATCH_MARKER, tmp),
    });
    assert.equal(expLiveBeforeRestart.needsElectronRestart, true);

    // 6. Standalone / skipProjectMemoryWrite collaboration payload must never write project SHARED_MEMORY.md
    const realProj = path.join(tmp, "RealCodeProject");
    fs.mkdirSync(realProj, { recursive: true });
    const memPaths = resolveProjectMemoryPaths(realProj, "RealCodeProject", tmp);
    const standalonePayload = await buildCollaborativeActionPayload({
      intent: "handoff",
      targetKind: "session",
      projectPath: "",
      projectName: "Standalone Chat",
      sourceSession: {
        id: "standalone-s1",
        harness: "codex",
        title: "Polish Presentation Deck",
        projectPath: realProj,
        belongsToRealProject: false,
      },
      targetHarness: "claude",
      skipProjectMemoryWrite: true,
      baseHome: tmp,
    });
    assert.equal(standalonePayload.memoryFile, "");
    assert.equal(
      fs.existsSync(memPaths.memoryFile),
      false,
      "Standalone session collaboration must never create or overwrite a real Project's SHARED_MEMORY.md"
    );

    // 7. findOrphanedRecords preserves child session `harness` and matches unified `hub` backing projects
    const { findOrphanedRecords, collectGitDiff, resolveGitBinary, invalidateGitCache } = require("../src/core/gitWorkspace");
    const deletedDir = path.join("/nonexistent-mhh-v202-test-root", "DeletedProjectDir");
    const orphanSess = {
      id: "orph-s1",
      harness: "claude",
      title: "Orphaned Claude Chat",
      projectId: `proj:path:${deletedDir.toLowerCase()}`,
      projectPath: deletedDir,
      belongsToRealProject: true,
      filePath: path.join(tmp, "orph-s1.jsonl"),
    };
    const orphanRes = findOrphanedRecords(
      {
        projects: [
          {
            id: `proj:path:${deletedDir.toLowerCase()}`,
            harness: "hub",
            rawId: `ws:${deletedDir}`,
            name: "DeletedProjectDir",
            path: deletedDir,
            isVirtual: false,
            backingProjects: [{ harness: "hub", rawId: "custom", name: "DeletedProjectDir", path: deletedDir }],
            sessions: [orphanSess],
          },
        ],
        sessions: [orphanSess],
      },
      { baseHome: tmp }
    );
    assert.equal(orphanRes.orphanedProjects.length, 1);
    assert.equal(orphanRes.orphanedProjects[0].sessions.length, 1);
    assert.equal(
      orphanRes.orphanedProjects[0].sessions[0].harness,
      "claude",
      "findOrphanedRecords must preserve child session harness so deleteProject deletes orphaned sessions"
    );

    // 8. collectGitDiff works cleanly on promoted monorepo subdirectory projects and scopes diff to that subdirectory
    const { execFileSync } = require("node:child_process");
    const gitBin = resolveGitBinary();
    if (gitBin) {
      const monoRoot = path.join(tmp, "monorepo-root");
      const pkgA = path.join(monoRoot, "packages", "pkg-a");
      const pkgB = path.join(monoRoot, "packages", "pkg-b");
      fs.mkdirSync(pkgA, { recursive: true });
      fs.mkdirSync(pkgB, { recursive: true });
      const git = (args) =>
        execFileSync(gitBin, args, {
          cwd: monoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      git(["init", "-b", "main"]);
      fs.writeFileSync(path.join(pkgA, "a.js"), "const a = 1;\n", "utf8");
      fs.writeFileSync(path.join(pkgB, "b.js"), "const b = 1;\n", "utf8");
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      fs.writeFileSync(path.join(pkgA, "a.js"), "const a = 2;\n", "utf8");
      fs.writeFileSync(path.join(pkgB, "b.js"), "const b = 999;\n", "utf8");
      invalidateGitCache();

      const subDiff = await collectGitDiff({ repoRoot: pkgA });
      assert.equal(subDiff.ok, true, "collectGitDiff on a monorepo subdirectory must resolve parent Git root");
      assert.ok(subDiff.diffText.includes("const a = 2;"));
      assert.equal(
        subDiff.diffText.includes("const b = 999;"),
        false,
        "Subdirectory collectGitDiff must stay scoped to packages/pkg-a"
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.0.3 Zero-Flicker Session Switch Lock, WAL Mtime Immunity & Flowing Ultra-Shard Highlight", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v203-test-"));
  const Module = require("node:module");
  const origLoad = Module._load;
  try {
    const rootDir = path.resolve(__dirname, "..");
    const wsStorageDir = path.join(tmp, "User", "workspaceStorage", "win1");
    const extStorageDir = path.join(wsStorageDir, "open-harness.multi-harness-hub");
    fs.mkdirSync(extStorageDir, { recursive: true });
    const vscDbPath = path.join(wsStorageDir, "state.vscdb");
    const vscWalPath = `${vscDbPath}-wal`;

    const vdb = new DatabaseSync(vscDbPath);
    vdb.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
    vdb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("workbench.auxiliarybar.activepanelid", "workbench.view.extension.antigravity-sidebar");
    vdb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("google.google-antigravity", JSON.stringify({ lastConversationId: "agy-old" }));
    vdb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("Anthropic.claude-code", JSON.stringify({ sidebarChatSession: "cld-old" }));
    vdb.close();

    const oldTimeSec = Math.floor((Date.now() - 20000) / 1000);
    fs.utimesSync(vscDbPath, oldTimeSec, oldTimeSec);
    fs.writeFileSync(vscWalPath, "wal-seed", "utf8");
    fs.utimesSync(vscWalPath, oldTimeSec, oldTimeSec);

    // 1. WAL mtime immunity in AntigravityProvider & ClaudeProvider: touching state.vscdb-wal without changing sessionId must NOT bump focusedAt
    const agy = new AntigravityProvider();
    agy._annotationsDir = path.join(tmp, "agy-ann");
    agy._brainDir = path.join(tmp, "agy-brain");
    fs.mkdirSync(path.join(agy._brainDir, "agy-old"), { recursive: true });
    fs.mkdirSync(path.join(agy._brainDir, "agy-new"), { recursive: true });

    const agyFocus1 = agy.detectFocusedSession({
      storageDbPath: vscDbPath,
      validSessionIds: ["agy-old", "agy-new"],
    });
    assert.equal(agyFocus1.sessionId, "agy-old");
    const agyInitialTs = agyFocus1.focusedAt;

    const cld = new ClaudeProvider();
    cld._projectsRoot = path.join(tmp, ".claude", "projects");
    const cldSlug = path.join(cld._projectsRoot, "-Proj");
    fs.mkdirSync(cldSlug, { recursive: true });
    fs.writeFileSync(
      path.join(cldSlug, "cld-old.jsonl"),
      JSON.stringify({ type: "user", cwd: tmp, message: { content: "Old" } }) + "\n"
    );
    fs.writeFileSync(
      path.join(cldSlug, "cld-new.jsonl"),
      JSON.stringify({ type: "user", cwd: tmp, message: { content: "New" } }) + "\n"
    );
    const cldFocus1 = cld.detectFocusedSession({
      storageDbPath: vscDbPath,
      validSessionIds: ["cld-old", "cld-new"],
    });
    assert.equal(cldFocus1.sessionId, "cld-old");
    const cldInitialTs = cldFocus1.focusedAt;

    // Simulate agentSessionsSidebar.js vscode.setState() touching state.vscdb-wal 150ms AFTER user clicked session B
    const clickAt = Date.now();
    const afterClickSec = (clickAt + 500) / 1000;
    fs.utimesSync(vscWalPath, afterClickSec, afterClickSec);

    const agyFocusAfterWal = agy.detectFocusedSession({
      storageDbPath: vscDbPath,
      validSessionIds: ["agy-old", "agy-new"],
    });
    assert.equal(
      agyFocusAfterWal.focusedAt,
      agyInitialTs,
      "Unrelated state.vscdb-wal mtime update must never inflate Antigravity focusedAt for unchanged session"
    );
    assert.ok(agyFocusAfterWal.focusedAt < clickAt);

    const cldFocusAfterWal = cld.detectFocusedSession({
      storageDbPath: vscDbPath,
      validSessionIds: ["cld-old", "cld-new"],
    });
    assert.equal(
      cldFocusAfterWal.focusedAt,
      cldInitialTs,
      "Unrelated state.vscdb-wal mtime update must never inflate Claude focusedAt for unchanged session"
    );
    assert.ok(cldFocusAfterWal.focusedAt < clickAt);

    // 2. Cross-harness WAL immunity in detectActiveSideChatHarness + AgentSessionsSidebarProvider launch lock (zero B -> A -> B bounce)
    const execOrder = [];
    const openedUris = [];
    Module._load = function (req, parent, isMain) {
      if (req === "vscode") {
        return {
          workspace: {
            workspaceFolders: [],
            getConfiguration: () => ({ get: (_k, d) => d }),
            registerTextDocumentContentProvider: () => ({ dispose() {} }),
          },
          window: {
            activeTextEditor: null,
            onDidCloseTerminal: () => ({ dispose() {} }),
            setStatusBarMessage: () => {},
            showWarningMessage: async () => undefined,
            showInformationMessage: async () => undefined,
          },
          Uri: {
            file: (fp) => ({ scheme: "file", fsPath: fp, toString: () => `file://${fp}` }),
            parse: (s) => ({ toString: () => s }),
            joinPath: (...parts) => parts.join("/"),
          },
          commands: {
            executeCommand: async (cmd, ...args) => {
              execOrder.push({ cmd, args });
              return true;
            },
          },
          extensions: {
            getExtension: () => ({ isActive: true, activate: async () => ({}) }),
          },
          env: {
            uriScheme: "vscode",
            asExternalUri: async uri => {
              const u = new URL(String(uri));
              u.searchParams.set("windowId", "42");
              return { scheme:u.protocol.slice(0, -1), authority:u.host, path:u.pathname,
                query:u.search.slice(1), toString: () => u.href };
            },
            openExternal: async (uri) => {
              openedUris.push(String(uri.toString()));
              execOrder.push({ cmd: "env.openExternal", args: [String(uri.toString())] });
              return true;
            },
            clipboard: { writeText: async () => {} },
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    delete require.cache[require.resolve("../src/services/workspaceBridge")];
    delete require.cache[require.resolve("../src/services/agentSessionsSidebar")];
    delete require.cache[require.resolve("../src/services/sideChatTurnRailProvider")];
    const { WorkspaceBridge, detectActiveSideChatHarness } = require("../src/services/workspaceBridge");
    const { AgentSessionsSidebarProvider } = require("../src/services/agentSessionsSidebar");
    const { SideChatTurnRailProvider } = require("../src/services/sideChatTurnRailProvider");

    // Seed baseline panel observation as antigravity, then touch WAL after manual switch to claude
    assert.equal(
      detectActiveSideChatHarness({
        storageFsPath: extStorageDir,
        fallback: "antigravity",
        lastSwitchAt: 0,
      }),
      "antigravity"
    );
    const manualSwitchAt = Date.now();
    fs.utimesSync(vscWalPath, (manualSwitchAt + 400) / 1000, (manualSwitchAt + 400) / 1000);
    assert.equal(
      detectActiveSideChatHarness({
        storageFsPath: extStorageDir,
        fallback: "claude",
        lastSwitchAt: manualSwitchAt,
      }),
      "claude",
      "detectActiveSideChatHarness must keep manual target harness instead of bouncing back on WAL touch"
    );

    // Verify direct sessionId dispatch order in AntigravityProvider & CodexProvider launchInExtension
    execOrder.length = 0;
    const mockVs = require("vscode");
    await agy.launchInExtension(mockVs, { sessionId: "agy-new", projectPath: tmp });
    assert.equal(
      execOrder[0].cmd,
      "antigravity.openConversation",
      "Antigravity launchInExtension must invoke openConversation directly first without pre-focusing old chat"
    );

    execOrder.length = 0;
    const cdx = new CodexProvider();
    await cdx.launchInExtension(mockVs, { sessionId: "cdx-target" });
    assert.equal(
      execOrder[0].cmd,
      "env.openExternal",
      "Codex launchInExtension must dispatch target URI route before focusing container"
    );
    assert.ok(openedUris[0].includes("vscode://openai.chatgpt/local/cdx-target"));

    // Verify AgentSessionsSidebarProvider.runWithSessionLaunchLock blocks stale A bounce and unlocks cleanly when B mounts
    const reg = new ProviderRegistry([agy, cld], { baseHome: tmp });
    const bridge = new WorkspaceBridge();
    const posted = [];
    const svp = new AgentSessionsSidebarProvider("/ext", reg, bridge, () => "antigravity");
    svp.setStoragePaths({ storageDbPath: vscDbPath });
    svp._view = { webview: { postMessage: (m) => posted.push(m) } };
    svp._currentOpenSessionKey = "antigravity:agy-old";

    let releaseLaunch;
    const launchGate = new Promise((r) => {
      releaseLaunch = r;
    });
    svp._activeHarness = "claude";
    svp._currentOpenSessionKey = "claude:cld-new";
    const lockPromise = svp.runWithSessionLaunchLock("claude", "cld-new", () => launchGate);

    assert.equal(svp.getOpenSessionState().launchLocked, true);
    assert.equal(svp.getActiveHarnessState().harness, "claude");
    // A late native observation from another rail must not displace the pending Claude navigation.
    svp.observeSideChatFocus("antigravity", [{ harness: "antigravity", id: "agy-old" }],
      { sessionId: "agy-old", focusedAt: Date.now() });
    assert.equal(svp._currentOpenSessionKey, "claude:cld-new");
    assert.equal(
      posted.some((m) => m.type === "selectSession" && m.sessionId === "agy-old"),
      false,
      "Stale old session must never post selectSession while target session launch is locked"
    );

    const agyRail = new SideChatTurnRailProvider({
      harnessId: "antigravity",
      extensionUri: "/ext",
      registry: reg,
      bridge,
      getViewProvider: () => svp,
      storageDbPath: vscDbPath,
    });
    agyRail._resolveTargetSession([
      { id: "agy-old", harness: "antigravity" },
      { id: "cld-new", harness: "claude" },
    ]);
    assert.equal(svp._currentOpenSessionKey, "claude:cld-new");

    releaseLaunch();
    await lockPromise;
    assert.equal(svp.getOpenSessionState().launchLocked, true, "Post-launch settle window stays locked until target mounts");

    // Simulate Claude Side Chat finishing mount of cld-new in state.vscdb -> lock auto-clears early!
    const vdb2 = new DatabaseSync(vscDbPath);
    vdb2
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("Anthropic.claude-code", JSON.stringify({ sidebarChatSession: "cld-new" }));
    vdb2.close();
    svp._syncActiveSessionFromSideChat({
      sessions: [
        { id: "cld-old", harness: "claude" },
        { id: "cld-new", harness: "claude" },
      ],
    });
    assert.equal(svp.getOpenSessionState().launchLocked, false, "Launch lock must auto-clear once target session mounts");
    assert.equal(svp._currentOpenSessionKey, "claude:cld-new");

    // 3. Semantic 4-Colorway 3D Embossed Pixel-Prism active highlight & README showcase visual contracts
    const wvJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
    const wvCss = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.css"), "utf8");
    assert.ok(wvJs.includes("PIXEL_PRISM_PALETTES"), "agentSessionsSidebar.js must define 4-colorway embossed pixel-prism palettes");
    assert.ok(wvJs.includes("pixel-prism-canvas"), "agentSessionsSidebar.js must mount canvas.pixel-prism-canvas on active session & collab project rows");
    assert.ok(wvJs.includes("is-collab-project"), "agentSessionsSidebar.js must mark multi-agent Projects (>=2 harnesses) with is-collab-project");
    // v2.0.5: batched device-pixel engine, overlay reuse across re-renders, and hover-action layout guard
    assert.ok(wvJs.includes("PRISM_ALPHA_LEVELS"), "Pixel engine must quantize alpha into a cached color LUT");
    assert.ok(wvJs.includes("function fillPrismBucket"), "Pixel engine must batch same-color pixels into a single fill");
    assert.ok(wvJs.includes('"s:" + key') && wvJs.includes('"p:" + proj.id'), "Prism overlays must be reused per session/project to avoid blank-frame flicker");
    assert.ok(wvJs.includes("paintVisiblePrisms(now, true)"), "New canvases must be painted synchronously right after each list render");
    assert.ok(wvJs.includes("vscode-reduce-motion"), "Pixel engine must honor VS Code workbench.reduceMotion");
    assert.ok(
      wvCss.includes(".project-header > *:not(.session-ultra-fx):not(.proj-actions)"),
      "Project-row child stacking rule must exclude .proj-actions so hover buttons stay absolutely positioned"
    );
    assert.equal(
      wvCss.includes(".project-header > *:not(.session-ultra-fx) {"),
      false,
      "Legacy child stacking rule would override .proj-actions { position: absolute }"
    );
    // v2.0.7: collaborative project colors are derived live from the participating harnesses only
    assert.ok(wvJs.includes("function buildCollabPalette"), "Collab pixel palette must be built from participating harnesses");
    assert.ok(wvJs.includes('"collab:" + collabMembers.join("+")'), "Collab overlay theme must encode the live participant list");
    assert.ok(wvJs.includes("header.dataset.collab = collabMembers.join"), "Project header must expose participants via data-collab");
    assert.ok(wvCss.includes('[data-collab="codex+claude"]') && wvCss.includes('[data-collab="antigravity+claude"]'), "CSS color slots must cover every 2-way combination");
    assert.ok(wvCss.includes('[data-collab-count="3"]::before'), "3-way collab rim must cycle three colors");
    const collabRim = wvCss.slice(wvCss.indexOf(".project-header.active-project.is-collab-project::before {"), wvCss.indexOf(".project-header.active-project .chevron,"));
    assert.equal(/236, 72, 153|245, 158, 11|219, 39, 119|217, 119, 6/.test(collabRim), false, "Collab rim must not include colors of non-participating models");
    {
      const palBlock = wvJs.slice(wvJs.indexOf("const PIXEL_PRISM_PALETTES = {"), wvJs.indexOf("function buildCollabPalette"));
      assert.equal(/236, 72, 153|245, 158, 11/.test(palBlock), false, "Collab fallback palette must only use the three model families");
    }
    // v2.0.8 & v2.0.9: solid Right-to-Left horizontal gradient + rocket-plume shattered-prism 3D micro-pixels (zero sanctuary hole, zero diagonal stripes, zero radial conic fan)
    assert.equal(wvJs.includes("const sanctuary"), false, "Pixel lattice must render uniformly across the entire row without carving an interior sanctuary hole");
    assert.ok(
      wvJs.includes("bgStops") &&
        wvJs.includes("PRISM_NOISE_VAL") &&
        wvJs.includes("function prismValueNoise2D") &&
        wvJs.includes("coneSpread") &&
        wvJs.includes("sparkTile") &&
        wvJs.includes("smallTile") &&
        wvJs.includes("crestTile") &&
        wvJs.includes("smoothLift") &&
        !wvJs.includes("document.hasFocus() ? 84"),
      "Pixel-prism engine must render 60fps smooth Hermite Right-to-Left rocket-plume billows without 12fps iframe-unfocused throttling"
    );
    assert.ok(
      wvCss.includes("@keyframes hub-active-icon-glow") &&
        wvCss.includes(".session-item.active .sess-icon.antigravity") &&
        wvCss.includes(".project-header.is-collab-project .proj-h-ic.antigravity"),
      "Active session and collaborative Project icons must render self-luminous neon glow filters for high-contrast legibility"
    );
    assert.equal(
      wvCss.includes(".project-header:hover:not(.editing) .proj-harnesses") ||
        wvCss.includes(".session-item:hover .status-dot") ||
        wvCss.includes(".project-header:focus-within .proj-actions") ||
        wvCss.includes(".session-item:focus-within .session-actions"),
      false,
      "Hovering or clicking a Project or Session row must never hide model icons (.proj-harnesses) or status dots (.status-dot) or stick hover actions via :focus-within"
    );
    assert.ok(
      wvCss.includes(".session-item.active .mini-act") &&
        wvCss.includes(".project-header.active-project.is-collab-project .mini-act"),
      "Hover action buttons (+ / ...) on active prism rows must render high-contrast white glyphs"
    );
    assert.equal(wvCss.includes("hub-ultra-sheen"), false, "Sheen sweep must stay disabled to prevent milky haze");
    assert.equal(
      wvCss.includes("repeating-conic-gradient"),
      false,
      "Active session and collab project borders must use smooth 270deg Right-to-Left linear gradients rather than radial conic fans"
    );
    assert.ok(/\.session-item\.active\s*\{[^}]*background:\s*transparent;/s.test(wvCss), "Active session card CSS container must stay transparent so canvas renders solid R->L gradient cleanly");
    assert.ok(/\.project-header\.is-collab-project\s*\{[^}]*background:\s*transparent;/s.test(wvCss), "Collab project header CSS container must stay transparent so canvas renders solid R->L gradient cleanly");
    // v2.0.6: active rows must stay translucent (no opaque white/navy slabs, no backdrop-filter inside the webview)
    const activeBlock = wvCss.slice(wvCss.indexOf(".session-item.active {"), wvCss.indexOf(".session-item.active::before {"));
    assert.equal(/backdrop-filter\s*:/.test(activeBlock), false, "Active session rows must not use backdrop-filter");
    assert.equal(/rgba\(255, 255, 255, 0\.(8|9)\d*\)/.test(activeBlock), false, "Active session rows must not paint an opaque white fill");
    assert.equal(/rgba\(\d+, \d+, \d+, 0\.(5|6|7|8|9)\d*\)/.test(activeBlock), false, "Active session fills must stay translucent");
    for (const key of ["antigravity", "codex", "claude", "collab"]) {
      assert.ok(wvJs.includes(`${key}:`), `PIXEL_PRISM_PALETTES must include ${key} colorway`);
    }
    assert.ok(wvCss.includes("@property --hub-ultra-angle"), "agentSessionsSidebar.css must register @property --hub-ultra-angle");
    assert.ok(wvCss.includes('.session-item.active[data-harness="antigravity"]::before'), "Antigravity blue pixel-prism rim rule required");
    assert.ok(wvCss.includes('.session-item.active[data-harness="codex"]::before'), "Codex green pixel-prism rim rule required");
    assert.ok(wvCss.includes(".project-header.active-project.is-collab-project::before"), "The selected collaborative project must retain its polychromatic rim");
    assert.ok(!wvCss.includes(".project-header.is-collab-project::before"), "Unselected collaborative projects must not draw a selection rim");
    assert.ok(wvCss.includes("prefers-reduced-motion: reduce"), "agentSessionsSidebar.css must respect prefers-reduced-motion");

    const readmeTxt = fs.readFileSync(path.join(rootDir, "README.md"), "utf8");
    assert.ok(readmeTxt.includes("## Design Philosophy"), "README.md must include Design Philosophy section");
    for (const plate of ["workbench-overview.png", "design-language.png", "architecture-blueprint.png"]) {
      const plateFp = path.join(rootDir, "docs", "assets", plate);
      assert.ok(fs.existsSync(plateFp), `Retina showcase plate docs/assets/${plate} must exist`);
      const sig = Array.from(fs.readFileSync(plateFp).subarray(0, 8));
      assert.deepEqual(sig, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${plate} must be a valid PNG`);
      assert.ok(
        readmeTxt.includes(`https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/${plate}`),
        `README.md must reference HTTPS Marketplace-compatible URL for ${plate}`
      );
    }
  } finally {
    Module._load = origLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.0.11 Regression: Antigravity multi-app_data_dir (antigravity-cli) session deletion & anti-resurrection tombstone", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-agy-cli-del-"));
  try {
    const { DatabaseSync } = require("node:sqlite");
    const agyRoot = path.join(tmpHome, ".gemini", "antigravity");
    const cliRoot = path.join(tmpHome, ".gemini", "antigravity-cli");
    fs.mkdirSync(path.join(agyRoot, "conversations"), { recursive: true });
    fs.mkdirSync(path.join(agyRoot, "brain"), { recursive: true });
    fs.mkdirSync(path.join(agyRoot, "annotations"), { recursive: true });
    fs.mkdirSync(path.join(cliRoot, "conversations"), { recursive: true });
    fs.mkdirSync(path.join(cliRoot, "brain"), { recursive: true });
    fs.mkdirSync(path.join(cliRoot, "presence"), { recursive: true });

    const targetId = "298b5c85-3529-476b-a978-721dd81acb7a";
    const initSummaryDb = (dbPath) => {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          last_modified_time TEXT,
          workspace_uris TEXT,
          project_id TEXT,
          app_data_dir TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER DEFAULT 0,
          killed INTEGER DEFAULT 0,
          step_count INTEGER DEFAULT 0,
          status TEXT,
          not_fully_idle INTEGER DEFAULT 0
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT,
          parent_id TEXT
        );
        CREATE TABLE conversations_fts (
          conversation_id TEXT,
          content TEXT
        );
      `);
      db.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, last_modified_time, workspace_uris, project_id, app_data_dir, nesting_depth, killed, step_count, status, not_fully_idle)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 57, 'IDLE', 0)`
      ).run(
        targetId,
        "",
        "",
        "2026-12-08T09:00:00Z",
        "[]",
        "default-cli-project",
        "antigravity-cli"
      );
      db.prepare("INSERT INTO conversations_fts (conversation_id, content) VALUES (?, ?)").run(
        targetId,
        "cli ghost session"
      );
      db.close();
    };

    const mainDbPath = path.join(agyRoot, "conversation_summaries.db");
    const cliDbPath = path.join(cliRoot, "conversation_summaries.db");
    initSummaryDb(mainDbPath);
    initSummaryDb(cliDbPath);

    const cliConvDb = path.join(cliRoot, "conversations", `${targetId}.db`);
    const cliPresenceLock = path.join(cliRoot, "presence", `${targetId}.lock`);
    fs.writeFileSync(cliConvDb, "sqlite-payload", "utf8");
    fs.writeFileSync(`${cliConvDb}-wal`, "wal-bytes", "utf8");
    fs.writeFileSync(cliPresenceLock, "", "utf8");

    const prov = new AntigravityProvider();
    prov._rootDir = agyRoot;
    prov._dbPath = mainDbPath;
    prov._annotationsDir = path.join(agyRoot, "annotations");
    prov._brainDir = path.join(agyRoot, "brain");
    prov._conversationsDir = path.join(agyRoot, "conversations");
    prov._cliBrainDir = path.join(cliRoot, "brain");
    prov._projectsDir = path.join(tmpHome, ".gemini", "config", "projects");
    prov.resolveCliBinary = () => "";

    // Simulate ConversationService/DeleteConversation removing ONLY from main `antigravity` summary DB
    prov._callConversationService = async (_vscodeApi, method, payload) => {
      assert.equal(method, "DeleteConversation");
      assert.equal(payload.conversationId, targetId);
      const db = new DatabaseSync(mainDbPath);
      db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(targetId);
      db.close();
      return { ok: true };
    };

    assert.equal(prov.hasSessionOnDisk(targetId), true);
    assert.equal(prov.readStorage({ limit: 20 }).sessions.some((s) => s.id === targetId), true);

    const delRes = await prov.deleteSession(fixtureTrash(tmpHome), { sessionId: targetId });
    assert.equal(delRes.ok, true);

    // Secondary `antigravity-cli` DB, conversation `.db` payload, WAL, and stale presence lock must all be purged
    assert.equal(fs.existsSync(cliConvDb), false, "antigravity-cli/conversations/<id>.db must be deleted");
    assert.equal(fs.existsSync(`${cliConvDb}-wal`), false, "antigravity-cli/conversations/<id>.db-wal must be deleted");
    assert.equal(fs.existsSync(cliPresenceLock), false, "antigravity-cli/presence/<id>.lock must be deleted");

    const checkDb = new DatabaseSync(cliDbPath);
    const leftCliRows = checkDb
      .prepare("SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?")
      .all(targetId);
    checkDb.close();
    assert.equal(leftCliRows.length, 0, "antigravity-cli/conversation_summaries.db row must be purged");
    assert.equal(prov.hasSessionOnDisk(targetId), false);

    // Even if a running Language Server flushes a stale in-memory row back into main summary DB, tombstone blocks resurrection
    const reinsertDb = new DatabaseSync(mainDbPath);
    reinsertDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, last_modified_time, workspace_uris, project_id, app_data_dir, nesting_depth, killed, step_count, status, not_fully_idle)
         VALUES (?, '', '', '2026-12-08T09:05:00Z', '[]', 'default-cli-project', 'antigravity-cli', 0, 0, 57, 'IDLE', 0)`
      )
      .run(targetId);
    reinsertDb.close();
    prov.invalidateCache();

    assert.equal(prov.hasSessionOnDisk(targetId), false, "Tombstoned session must report hasSessionOnDisk = false");
    assert.equal(
      prov.readStorage({ limit: 20 }).sessions.some((s) => s.id === targetId),
      false,
      "Tombstoned session must never resurrect in readStorage()"
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("v2.0.12 Regression: OEM factory icons, lean Tools menu, atomic locks, TOML merge & multi-root security guards", async () => {
  const rootDir = path.resolve(__dirname, "..");
  const wvJs = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.js"), "utf8");
  const wvCss = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.css"), "utf8");
  const welJs = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.js"), "utf8");
  const welCss = fs.readFileSync(path.join(rootDir, "media", "nexusDashboard.css"), "utf8");

  // 1. Theme-invariant OEM factory icons across Agent Sessions & Nexus Dashboard
  assert.ok(
    wvJs.includes("buildAntigravityOemSvg") &&
      wvJs.includes('fill="#10A37F"') &&
      wvJs.includes('fill="#D97757"'),
    "agentSessionsSidebar.js must render Google 4-color gradient Antigravity, #10A37F OpenAI Codex, and #D97757 Claude OEM icons"
  );
  assert.ok(
    welJs.includes("buildWelcomeAntigravityOemSvg") &&
      welJs.includes('fill="#10A37F"') &&
      welJs.includes('fill="#D97757"'),
    "nexusDashboard.js must render OEM factory colors across Nexus & Briefing"
  );
  assert.equal(
    wvCss.includes(".session-item.active .sess-icon.claude {\n  color: #ffffff;") ||
      wvCss.includes("color: #6d28d9;") ||
      welCss.includes(".orch-ic.claude { color:"),
    false,
    "CSS must never override OEM brand icons to white, purple, or muted theme variables"
  );

  // 2. Lean global Tools (`≡`) menu without redundant items
  const toolsBlock = wvJs.slice(
    wvJs.indexOf("function buildToolsPopover()"),
    wvJs.indexOf("function renderFilterChips()")
  );
  assert.ok(toolsBlock.includes("Nexus Dashboard & AI Briefing"));
  for (const activeHarness of ["codex", "claude", "antigravity"]) {
    for (const unread of [0, 2]) {
      const buttons = [];
      const messages = [];
      let closed = 0;
      const state = { activeHarness, activityCounts: { unread } };
      vm.runInNewContext(toolsBlock + "\nbuildToolsPopover();", {
        state,
        ICONS: {},
        toolsPopoverItems: { appendChild: (button) => buttons.push(button) },
        createPopoverButton: (options) => options,
        closeToolsPopover: () => closed++,
        vscode: { postMessage: (message) => messages.push(message.type) },
      });
      assert.deepEqual(buttons.map((button) => button.label), [
        "Nexus Dashboard & AI Briefing", "Sync MCP & Global Rules",
        ...(unread ? ["Mark All Read (2)"] : []), "Environment & Maintenance",
      ]);
      for (const button of buttons) button.onClick({ stopPropagation() {} });
      assert.deepEqual(messages, ["openWelcome", "syncMcp", ...(unread ? ["markAllRead"] : []), "openSetup"]);
      assert.equal(closed, buttons.length);
    }
  }
  assert.ok(toolsBlock.includes("Sync MCP & Global Rules"));
  assert.ok(toolsBlock.includes("Environment & Maintenance"));
  for (const pruned of [
    "Side Chat Turn Directory",
    "Project Shared Memory",
    "New Isolated Worktree",
    "Ask Side Question (/side)",
    "Review Git Diff with AI",
    "Clean Orphaned Records",
  ]) {
    assert.equal(toolsBlock.includes(pruned), false, `Tools menu must prune redundant item: ${pruned}`);
  }
  assert.equal(
    wvJs.includes("Ask Side Question") || wvJs.includes("askSideQuestion"),
    false,
    "All manual /side context-menu entries must be removed from agentSessionsSidebar.js (ephemeral /side lives in MCP hub_ask_peer_agent)"
  );
  assert.equal(
    wvCss.includes("opacity: 0.92;") || wvCss.includes("opacity: 0.94;") || welCss.includes("opacity: 0.94;"),
    false,
    "OEM brand icon containers must keep opacity: 1 without background alpha blending"
  );

  // 3. Path/Session ID guards, POSIX root preservation, TOML quoted-header dedup & extra-field preservation
  const { isSafeSessionId, isStrictSubpath, normalizePath } = require("../src/core/workspacePaths");
  const { atomicMutateJsonSync } = require("../src/core/fileStore");
  assert.equal(isSafeSessionId("."), false);
  assert.equal(isSafeSessionId(".."), false);
  assert.equal(isSafeSessionId("../etc"), false);
  assert.equal(isSafeSessionId("a/b"), false);
  assert.equal(isSafeSessionId("298b5c85-3529-476b-a978-721dd81acb7a"), true);
  assert.equal(normalizePath("/"), process.platform === "win32" ? path.sep : "/");
  assert.equal(isStrictSubpath("/tmp/root", "/tmp/root"), false);
  assert.equal(isStrictSubpath("/tmp/root", "/tmp/root/../other"), false);
  assert.equal(isStrictSubpath("/tmp/root", "/tmp/root/child.db"), true);

  const { upsertCodexMcpToml, parseCodexMcpToml } = require("../src/core/mcpSync");
  const mergedToml = upsertCodexMcpToml(
    `[mcp_servers.'demo']\nurl = "https://old.example/mcp"\nenabled = false\nbearer_token_env_var = "DEMO_TOKEN"\nenabled_tools = [\n  "read_doc",\n  "search_docs"\n]\n`,
    { demo: { url: "https://new.example/mcp", args: [], env: {} } }
  );
  assert.equal((mergedToml.match(/\[mcp_servers\./g) || []).length, 1, "Single-quoted TOML server header must be replaced in-place without duplication");
  assert.ok(mergedToml.includes("enabled = false"), "Existing enabled=false flag must be preserved");
  assert.ok(mergedToml.includes('bearer_token_env_var = "DEMO_TOKEN"'), "Vendor-specific auth fields must be preserved");
  assert.ok(
    mergedToml.includes('enabled_tools = [\n  "read_doc",\n  "search_docs"\n]'),
    "Multiline vendor TOML arrays must be preserved intact without truncation"
  );
  assert.equal(parseCodexMcpToml(mergedToml).get("demo")?.url, "https://new.example/mcp");

  // 3b. BaseProvider.sendPrompt must never double-dispatch via CLI after an accepted turn times out
  const { BaseProvider } = require("../src/providers/baseProvider");
  let cliCalledAfterTimeout = false;
  class TimeoutDummyProvider extends BaseProvider {
    constructor() {
      super({ id: "dummy", name: "Dummy", extensionId: "dummy.ext" });
    }
    detectCapabilities() {
      return { hasExtension: true, hasCli: true, cliPath: "/bin/echo", hasDesktopApp: false };
    }
    async sendPromptInExtension() {
      return { ok: false, timedOut: true, sessionId: "s-timeout", error: "Timed out waiting for turn" };
    }
    buildTerminalCommand() {
      cliCalledAfterTimeout = true;
      return "echo duplicate";
    }
  }
  const toRes = await new TimeoutDummyProvider().sendPrompt({}, { runInHarnessTerminal: async () => true }, { prompt: "hi" });
  assert.equal(toRes.ok, false);
  assert.equal(toRes.timedOut, true);
  assert.equal(cliCalledAfterTimeout, false, "Timed-out in-flight turn must not resubmit duplicate prompt to CLI");

  // 3c. Hex IPv4-mapped IPv6 SSRF block in newsFeed
  const { fetchTextWithTimeout } = require("../src/core/newsFeed");
  assert.equal(await fetchTextWithTimeout("http://[::ffff:7f00:1]/secret", 500), "");

  // 4. Unanchored long-conversation Codex turn planner must not report an unverified cursor
  const { planCodexTurnKeySteps } = require("../src/core/codexTurnStepper");
  const unanchored = planCodexTurnKeySteps({
    turnIndex: 99,
    totalTurns: 100,
    maxSteps: 32,
    prevCursor: null,
    freshlyOpened: false,
  });
  assert.equal(unanchored.complete, false);
  assert.equal(unanchored.reachedIdx, null, "Unanchored capped sweep must not claim reachedIdx=99");

  // 5. Codex orphan reconciliation must spare archived=1 threads & atomicMutateJsonSync works cleanly
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-v2012-"));
  try {
    const ledgerFp = path.join(tmp, "ledger.json");
    atomicMutateJsonSync(ledgerFp, { count: 0 }, (cur) => ({ count: (cur.count || 0) + 1 }));
    atomicMutateJsonSync(ledgerFp, { count: 0 }, (cur) => ({ count: (cur.count || 0) + 2 }));
    assert.equal(JSON.parse(fs.readFileSync(ledgerFp, "utf8")).count, 3);

    const { DatabaseSync } = require("node:sqlite");
    const cxRoot = path.join(tmp, ".codex");
    fs.mkdirSync(path.join(cxRoot, "sqlite"), { recursive: true });
    const stateDb = new DatabaseSync(path.join(cxRoot, "state_5.sqlite"));
    stateDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER DEFAULT 0);");
    stateDb.prepare("INSERT INTO threads (id, archived) VALUES ('arch-keep', 1), ('live-keep', 0)").run();
    stateDb.close();

    const catDb = new DatabaseSync(path.join(cxRoot, "sqlite", "codex.db"));
    catDb.exec("CREATE TABLE local_thread_catalog (thread_id TEXT PRIMARY KEY, host_id TEXT);");
    catDb.prepare("INSERT INTO local_thread_catalog (thread_id, host_id) VALUES ('arch-keep', 'local'), ('gone-orphan', 'local')").run();
    catDb.close();

    const cx = new CodexProvider();
    cx._rootDir = cxRoot;
    cx._stateDb = path.join(cxRoot, "state_5.sqlite");
    cx._legacyDb = path.join(cxRoot, "sqlite", "codex.db");
    cx._indexPath = path.join(cxRoot, "session_index.jsonl");
    cx._globalStatePath = path.join(cxRoot, ".codex-global-state.json");
    const rec = cx.reconcileOrphanedCatalogEntries(cx.listOrphanedCatalogEntries());
    assert.equal(rec.ok, true);
    assert.deepEqual(rec.prunedIds, ["gone-orphan"], "Archived threads must never be treated as deleted orphans");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 验证只读模式跳过权限与隔离属性修改，并将参数交给部署入口。
test("read-only installer modes skip shell permission and quarantine changes", () => {
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-install-shell-"));
  try {
    const marker = path.join(dir, "mutation");
    const commands = {
      uname: "echo Darwin",
      xattr: 'touch "$MHH_MUTATION_FILE"',
      chmod: 'touch "$MHH_MUTATION_FILE"',
      node: 'echo "$2"',
    };
    for (const [name, body] of Object.entries(commands)) {
      fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    }
    for (const flag of ["--doctor", "--check", "--dry-run"]) {
      const result = require("node:child_process").execFileSync("bash", [path.resolve(__dirname, "../install.sh"), flag], {
        encoding: "utf8", env: { ...process.env, PATH: dir + ":" + process.env.PATH, MHH_MUTATION_FILE: marker },
      });
      assert.equal(result.trim(), flag);
      assert.equal(fs.existsSync(marker), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.0.13 Anti-Regression Guards: VS Code 1.133+ Explorer > Conversations hide, Antigravity addFileToChat resilience & mixed counts, drag icon opacity & prepack gate", async () => {
  const Module = require("node:module");
  const rootDir = path.join(__dirname, "..");

  // 1. Prepack gate & deploy Hub-authored glass.css auto-sync before baking out/main.js
  const mcpSyncMod = require("../src/core/mcpSync");
  const { syncGlassImports, buildGlassBundle } = require("../src/core/glassImports");
  const glassDir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-glass-"));
  try {
    const src = path.join(rootDir, "themes", "glass.css");
    const dest = path.join(glassDir, "managed", "glass.css");
    const external = path.join(glassDir, "glass.css");
    const uri = require("node:url").pathToFileURL(external).href;
    const custom = "/* hub-side-turn-rail */ body { color: red }";
    fs.writeFileSync(external, custom);
    assert.deepEqual(syncGlassImports([uri], dest, src), [external, dest]);
    assert.equal(fs.readFileSync(external, "utf8"), custom);
    const current = fs.readFileSync(src, "utf8");
    fs.writeFileSync(external, current.split("*/")[0] + "*/");
    assert.deepEqual(syncGlassImports([uri], dest, src), [external]);
    assert.equal(fs.readFileSync(external, "utf8"), current);
    const missing = path.join(glassDir, "deleted.css");
    const warnings = [];
    const bundle = buildGlassBundle([missing, uri], warnings.push.bind(warnings));
    assert.deepEqual(warnings, [missing]);
    const { warnMissingCss } = require("../scripts/deploy");
    const originalWarn = console.warn;
    const output = [];
    try {
      // 记录部署回调输出，检查警告包含失效的样式路径。
      console.warn = (message) => output.push(message);
      assert.equal(buildGlassBundle([missing, uri], warnMissingCss), bundle);
    } finally {
      console.warn = originalWarn;
    }
    assert.deepEqual(output, [`[Warn] Skipping missing CSS import: ${missing}`]);
    assert.equal(bundle, `<style>${current}</style>`);
  } finally {
    fs.rmSync(glassDir, { recursive: true, force: true });
  }
  assert.equal(mcpSyncMod.VIBRANCY_EXPLORER_SCRATCH_MARKER, "hub-standalone-explorer-hide-v3");

  // 2. Dragging rows must never reduce OEM brand SVG opacity below 1
  const wvCss = fs.readFileSync(path.join(rootDir, "media", "agentSessionsSidebar.css"), "utf8");
  assert.equal(
    /\.dragging-row\s*\{\s*opacity:/m.test(wvCss),
    false,
    ".dragging-row must not apply container-level opacity < 1 over OEM brand SVGs"
  );

  // 3. Antigravity attachFilesToSideChat: clipboard failure must NOT block native addFileToChat + panel.focus,
  //    and mixed file+folder selection must accurately report attachedCount=1, copiedCount=2
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-agy-attach-"));
  const origLoad = Module._load;
  const bridgeModulePath = require.resolve("../src/services/workspaceBridge");
  delete require.cache[bridgeModulePath];
  const calls = [];
  let failClipboard = false;
  let failCommands = false;
  let statusMsg = "";

  Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
      return {
        Uri: { file: (fsPath) => ({ scheme: "file", fsPath }) },
        window: {
          onDidCloseTerminal: () => ({ dispose() {} }),
          setStatusBarMessage: (msg) => {
            statusMsg = String(msg || "");
          },
        },
        workspace: {
          registerTextDocumentContentProvider: () => ({ dispose() {} }),
          getConfiguration: () => ({ get: (_k, def) => def }),
        },
        commands: {
          getCommands: async () => ["antigravity.addFileToChat", "antigravity.panel.focus"],
          executeCommand: async (cmd, ...args) => {
            calls.push({ cmd, args });
            if (failCommands) throw new Error("Command unavailable");
            return true;
          },
        },
        env: {
          clipboard: {
            writeText: async (txt) => {
              calls.push({ cmd: "clipboard.writeText", txt });
              if (failClipboard) throw new Error("Simulated clipboard error");
            },
          },
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { WorkspaceBridge } = require("../src/services/workspaceBridge");
    const bridge = new WorkspaceBridge();
    const fileA = path.join(tmp, "note.md");
    const subDir = path.join(tmp, "docs");
    fs.writeFileSync(fileA, "hello");
    fs.mkdirSync(subDir);

    // 3a. Clipboard failure still attaches file natively and focuses antigravity.panel.focus
    failClipboard = true;
    calls.length = 0;
    const clipFailRes = await bridge.attachFilesToSideChat({
      filePaths: [fileA],
      targetHarness: "antigravity",
    });
    assert.equal(clipFailRes.ok, true);
    assert.equal(clipFailRes.attachedCount, 1);
    assert.equal(clipFailRes.copiedCount, 0);
    assert.ok(calls.some((c) => c.cmd === "antigravity.addFileToChat"));
    assert.ok(calls.some((c) => c.cmd === "antigravity.panel.focus"));

    // 3b. Mixed file + folder selection reports honest attachedCount=1, copiedCount=2
    failClipboard = false;
    calls.length = 0;
    const mixedRes = await bridge.attachFilesToSideChat({
      filePaths: [fileA, subDir],
      targetHarness: "antigravity",
    });
    assert.equal(mixedRes.ok, true);
    assert.equal(mixedRes.count, 1);
    assert.equal(mixedRes.attachedCount, 1);
    assert.equal(mixedRes.copiedCount, 2);
    assert.equal(mixedRes.via, "antigravity.addFileToChat+clipboard");
    assert.ok(statusMsg.includes("Attached 1 file(s)") && statusMsg.includes("copied 2 @path(s)"));

    failCommands = true;
    calls.length = 0;
    const fallback = await bridge.attachFilesToSideChat({ filePaths: [fileA, subDir], targetHarness: "antigravity" });
    assert.deepEqual([fallback.ok, fallback.attachedCount, fallback.copiedCount], [true, 0, 2]);
    assert.ok(calls.some((call) => call.cmd === "antigravity.agentSidePanelView.focus"));
    failClipboard = true;
    const failed = await bridge.attachFilesToSideChat({ filePaths: [fileA], targetHarness: "antigravity" });
    assert.deepEqual([failed.ok, failed.attachedCount, failed.copiedCount], [false, 0, 0]);

    bridge.dispose();
  } finally {
    Module._load = origLoad;
    delete require.cache[bridgeModulePath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 将进程隔离的窗口、路由和原生协议用例纳入提交、打包与 CI 使用的主门禁。
test("Global projects, filesystem sync, data safety and persistent Codex handoff", () => {
  const paths = fs.readdirSync(__dirname)
    .filter(name => name.endsWith(".test.js") && !name.endsWith(".ui.test.js") && name !== path.basename(__filename))
    .sort().map(name => path.join(__dirname, name));
  require("node:child_process").execFileSync(process.execPath, ["--test", "--test-concurrency=4", ...paths], { stdio: "inherit" });
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed++;
    console.log(`  ✓ ${t.name}`);
  }
  console.log(`\nAll ${passed} tests passed!`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
