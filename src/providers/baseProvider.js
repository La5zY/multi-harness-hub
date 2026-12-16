/**
 * Harness 适配器基类（Adapter + Strategy 模式）
 * Base HarnessProvider contract (Adapter + Strategy pattern).
 *
 * 每家 AI 工具只需继承此类并实现各自的数据读取、变更写入与启动策略，
 * 新增第四家工具时无需修改 UI 或其他适配器。
 * Extend this class to plug in a new AI harness without touching UI or sibling providers.
 */
"use strict";
const { setTimeout: delay } = require("node:timers/promises");

const fs = require("node:fs");
const { terminateOwnedChild } = require("../core/cliProcesses");
const path = require("node:path");
const { HOME } = require("../core/workspacePaths");
const { sessionFilesRemapSig } = require("../core/fileTreeSync");
const { StatCache, IncrementalJsonlIndex } = require("../core/fileChangeCache");

class BaseProvider {
  // 初始化模型适配器基础元数据、快照缓存、文件指纹缓存及子进程托管集合
  constructor(meta) {
    this.id = meta.id;
    this._baseHome = meta.baseHome || HOME;
    this.name = meta.name;
    this.shortName = meta.shortName || meta.name;
    this.extensionId = meta.extensionId || "";
    this.flagshipModel = meta.flagshipModel || meta.name;
    this.models = Array.isArray(meta.models) ? meta.models : [];
    this.desktopAppPaths = Array.isArray(meta.desktopAppPaths) ? meta.desktopAppPaths : [];

    // 每个适配器内部维护快照缓存、文件 stat 缓存、增量 JSONL 读取器及活跃子进程集合
    this._snapshotSig = "";
    this._snapshot = null;
    this._fileCache = new StatCache(256);
    this._jsonlIndex = new IncrementalJsonlIndex(256);
    this._baseAdoptTimers = new Set();
    this._activeChildren = new Set();
  }

  // 返回供 Webview / QuickPick 使用的轻量目录信息
  // Lightweight catalog descriptor exposed to Webview and QuickPick
  getCatalogEntry(capabilities = null) {
    return {
      id: this.id,
      name: this.name,
      shortName: this.shortName,
      extensionId: this.extensionId,
      flagshipModel: this.flagshipModel,
      models: this.models,
      capabilities: capabilities || undefined,
    };
  }

  // 子类实现：返回当前 provider 底层存储的快速 stat 指纹
  // Subclass hook: cheap stat fingerprint covering this provider's storage files
  computeFingerprint() {
    return "0";
  }

  // 子类实现：读取 { projects, sessions }
  // Subclass hook: read raw { projects, sessions } from local storage
  readStorage(_opts) {
    return { projects: [], sessions: [] };
  }

  // 按指纹缓存快照：底层文件没变就直接复用内存结果，活跃任务按 5 秒粒度复核状态不拖尾
  // Fingerprint-gated snapshot cache: skip disk/SQLite reads when unchanged, while aging live states every 5s
  getSnapshot(opts = {}) {
    const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.maxSessionsPerHarness) || 50)));
    const hideReviews = opts.hideAutomatedReviews !== false;
    // 每批会话共用同一份关联记录指纹，其他窗口只改链接也会使快照失效。
    const linkRevision = sessionFilesRemapSig(this._baseHome);
    const fp = this.computeFingerprint() + "|" + linkRevision;
    // 结合磁盘指纹与运行态脉冲窗口生成快照缓存签名，兼顾零冗余 I/O 与实时状态刷新
    const makeSig = (sessions) => {
      const hasLive = Boolean(
        sessions?.some((s) => s.activityState === "running" || s.activityState === "needs_you")
      );
      const tick = hasLive ? `|t=${Math.floor(Date.now() / 5000)}` : "";
      return `${fp}|limit=${limit}|rev=${hideReviews ? 1 : 0}${tick}`;
    };
    if (this._snapshot && this._snapshotSig === makeSig(this._snapshot.sessions)) {
      return this._snapshot;
    }
    const next = this.readStorage({ limit, hideAutomatedReviews: hideReviews, linkRevision });
    this._snapshotSig = makeSig(next?.sessions);
    this._snapshot = next;
    return next;
  }

  // 清空当前适配器的内存快照缓存，强制下次读取重新扫描底层存储
  invalidateCache() {
    this._snapshotSig = "";
    this._snapshot = null;
  }

  // 扩展退出时统一回收后台收编定时器与未退出的 CLI 子进程
  dispose() {
    for (const t of this._baseAdoptTimers) clearTimeout(t);
    this._baseAdoptTimers.clear();
    for (const child of this._activeChildren) {
      terminateOwnedChild(child);
    }
    this._activeChildren.clear();
  }

  // 从已安装的官方 VS Code 扩展目录中收集内置的 CLI 二进制候选路径（供 Codex 与 Claude Code 共用）
  _collectBundledCliCandidates(vscodeApi, extDirPrefix, relBinaryPaths = []) {
    const candidates = [];
    try {
      const ext = vscodeApi?.extensions?.getExtension(this.extensionId);
      if (ext?.extensionPath) {
        for (const rel of relBinaryPaths) candidates.push(path.join(ext.extensionPath, rel));
      }
    } catch {}

    const extRoot = path.join(HOME, ".vscode", "extensions");
    if (extDirPrefix && fs.existsSync(extRoot)) {
      try {
        const dirs = fs
          .readdirSync(extRoot)
          .filter((d) => d.toLowerCase().startsWith(extDirPrefix.toLowerCase()))
          .sort()
          .reverse();
        for (const d of dirs) {
          for (const rel of relBinaryPaths) candidates.push(path.join(extRoot, d, rel));
        }
      } catch {}
    }
    return candidates;
  }

  // 组装临时只读 `/side` 旁路问答的完整提问文本（供 Codex 与 Claude Code 共用）
  _buildEphemeralSidePrompt(cleanPrompt, contextText = "") {
    return [
      "You are answering a transient `/side` question in read-only mode. Give a concise, directly actionable answer without modifying any files.",
      contextText ? `\n<REFERENCE_CONTEXT>\n${String(contextText).slice(0, 14000)}\n</REFERENCE_CONTEXT>` : "",
      `\n<SIDE_QUESTION>\n${cleanPrompt}\n</SIDE_QUESTION>`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  // 子类实现：直接校验指定 sessionId 在磁盘/数据库中是否仍然存活（未归档/未删除），
  // 防止新会话刚创建尚未进快照列表时被误判失效而重复开新对话框
  // Subclass hook: check whether `sessionId` still exists on disk/DB (unarchived) even if outside snapshot top-N
  hasSessionOnDisk(_sessionId) {
    return false;
  }

  // 子类实现：返回需要监听的本地目录列表 [{ dir, recursive, match }]
  // Subclass hook: directory watch descriptors for real-time updates
  getWatchTargets() {
    return [];
  }

  // 子类实现：定位本地 CLI 可执行路径
  // Subclass hook: locate local vendor CLI binary
  resolveCliBinary(_vscodeApi) {
    return "";
  }

  // 子类实现：构造在集成终端里启动或恢复会话的 CLI 程序路径和逐项参数
  // Subclass hook: build executable and argument list to start/resume a session in VS Code terminal
  buildTerminalCommand(_cliBin, _options) {
    return "";
  }

  // 按指定毫秒数异步延时等待，供子类轮询 UI 就绪或重试命令时复用
  _sleep(ms) {
    return delay(ms);
  }

  // 安全执行一条 VS Code 命令，成功返回 true，命令不存在或报错时静默返回 false
  async _execCommand(vscodeApi, cmd, ...args) {
    try {
      const result = await vscodeApi.commands.executeCommand(cmd, ...args);
      return result !== false;
    } catch {
      return false;
    }
  }

  // 确保对应的官方 Side Chat 扩展已被激活并返回扩展实例
  async _ensureExtensionActive(vscodeApi) {
    if (!vscodeApi || !this.extensionId) return null;
    const ext = vscodeApi.extensions.getExtension(this.extensionId);
    if (!ext) return null;
    if (!ext.isActive) {
      try {
        await ext.activate();
      } catch {}
    }
    return ext;
  }

  // 子类实现：探测该模型当前在右侧 Side Chat 中正在聚焦/打开的会话 `{ sessionId, focusedAt }`
  // Subclass hook: detect which conversation is currently focused/open in the right Side Chat
  detectFocusedSession(_options = {}) {
    return { sessionId: "", focusedAt: 0 };
  }

  // 子类实现：执行不写入历史会话库、不产生侧栏新记录的临时只读 `/side` 提问
  async runEphemeralSideQuestion(_vscodeApi, _options = {}) {
    return { ok: false, error: `${this.name} ephemeral /side execution not available` };
  }

  // 子类实现：通过已安装的 VS Code 扩展切换/打开右侧 Side Chat
  // Subclass hook: open/focus this provider's VS Code Side Chat extension
  async launchInExtension(_vscodeApi, _options) {
    return false;
  }

  // 子类实现：直接向右侧 Side Chat 扩展发送一条 Prompt（用于“发给 AI 精读”等一键联动）
  // Subclass hook: inject/submit a prompt directly into this provider's VS Code Side Chat
  async sendPromptInExtension(_vscodeApi, _options) {
    return false;
  }

  // 当走集成终端 CLI 启动首个持久会话（如首次精读）时，后台自动认领新生成的会话 ID 并锁定标题，保证后续全部续聊同一会话
  // When launching the first persistent session via integrated CLI terminal, adopt & rename the created ID in background
  _scheduleTerminalSessionAdoption(vscodeApi, beforeIds, targetTitle, onSessionCreated) {
    if (!targetTitle && typeof onSessionCreated !== "function") return;
    const delays = [3500, 9000, 18000];
    let adopted = false;
    for (const ms of delays) {
      const timer = setTimeout(async () => {
        this._baseAdoptTimers.delete(timer);
        if (adopted) return;
        this.invalidateCache();
        const snap = this.readStorage({ limit: 30 });
        const freshCandidates = (snap?.sessions || []).filter((s) => s?.id && !beforeIds.has(s.id));
        if (freshCandidates.length !== 1) return;
        const candidate = freshCandidates[0];
        adopted = true;
        if (targetTitle && typeof this.renameSession === "function") {
          try {
            await this.renameSession(vscodeApi, {
              sessionId: candidate.id,
              newTitle: targetTitle,
              filePath: candidate.filePath,
            });
          } catch {}
        }
        this.invalidateCache();
        if (typeof onSessionCreated === "function") {
          try {
            onSessionCreated(candidate.id);
          } catch {}
        }
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
      this._baseAdoptTimers.add(timer);
    }
  }

  // 统一发送 Prompt：优先直发右侧扩展，纯终端模式或无扩展时自动回退集成终端 CLI
  // Unified prompt handoff: Side Chat extension first, falling back to integrated CLI terminal
  async sendPrompt(vscodeApi, bridge, options = {}) {
    if (options.sideChatHandoff) {
      const result = await this.sendPromptInExtension(vscodeApi, { ...options, taskDispatch: true });
      const confirmed =
        result &&
        typeof result === "object" &&
        result.ok === true &&
        result.accepted === true &&
        Boolean(result.sessionId) &&
        !["prefill", "clipboard-fallback", "terminal"].includes(result.via);
      if (confirmed) {
        return {
          ...result,
          ok: true,
          accepted: true,
          via: result.via || "extension",
        };
      }
      if (result && typeof result === "object") {
        return {
          ...result,
          ok: false,
          accepted: result.uncertain ? null : false,
          harnessName: this.name,
          error: result.error || `${this.name} Side Chat handoff was not confirmed`,
        };
      }
      return { ok: false, accepted: false, dispatched: false, harnessName: this.name, error: `${this.name} Side Chat handoff failed` };
    }
    const requestedMode = options.mode || "auto";
    const caps = this.detectCapabilities(vscodeApi);
    const targetTitle =
      options.sessionTitle !== undefined ? options.sessionTitle : options.deepReadTitle || "";

    if (requestedMode !== "terminal" && caps.hasExtension) {
      const extRes = await this.sendPromptInExtension(vscodeApi, options);
      if (extRes === true) {
        return { ok: true, via: "extension", harnessName: this.name, sessionId: options.sessionId || "" };
      }
      if (extRes && typeof extRes === "object" && extRes.ok) {
        return {
          ok: true,
          via: extRes.via || "extension",
          ...(options.taskDispatch ? { accepted: extRes.accepted === true } : {}),
          harnessName: this.name,
          sessionId: extRes.sessionId || options.sessionId || "",
          reused: Boolean(extRes.reused),
        };
      }
      // 原生请求已经发出或回执丢失时，不向终端或剪贴板重复投递。
      if (extRes?.dispatched === true || extRes?.uncertain === true) {
        return { ...extRes, harnessName: this.name };
      }
      if (options.taskDispatch && extRes?.dispatched !== false) {
        return { ok: false, error: extRes?.error || "Native dispatch could not be confirmed. Check the conversation before retrying." };
      }
      if (extRes && typeof extRes === "object" && extRes.timedOut) {
        return {
          ok: false,
          timedOut: true,
          via: extRes.via || "extension",
          harnessName: this.name,
          sessionId: extRes.sessionId || options.sessionId || "",
          reused: Boolean(extRes.reused),
          error: extRes.error || `${this.name} turn timed out after dispatch`,
        };
      }
      // 显式指定扩展侧聊通道时，扩展投递失败不得静默切换到集成终端或剪贴板，必须由用户明确决定
      if (requestedMode === "extension") {
        return {
          ...(extRes && typeof extRes === "object" ? extRes : {}),
          ok: false,
          accepted: extRes?.uncertain ? null : false,
          dispatched: extRes?.dispatched === false ? false : extRes?.dispatched,
          via: extRes?.via || "extension",
          harnessName: this.name,
          error: extRes?.error || `${this.name} Side Chat extension could not deliver this request`,
        };
      }
    }
    if (requestedMode === "extension") {
      return {
        ok: false,
        accepted: false,
        dispatched: false,
        via: "extension",
        harnessName: this.name,
        error: `${this.name} Side Chat extension is not available in this window`,
      };
    }

    // 用户已离开当前窗口时，失败的投递不能再拉起终端或改写剪贴板。
    if (vscodeApi?.window?.state?.focused === false) {
      return { ok: false, dispatched: false, error: "Window lost focus before fallback", harnessName: this.name };
    }
    if (caps.hasCli) {
      const cmd = this.buildTerminalCommand(caps.cliPath, options);
      if (cmd) {
        let beforeIds = null;
        if (!options.sessionId && (targetTitle || typeof options.onSessionCreated === "function")) {
          this.invalidateCache();
          beforeIds = new Set((this.readStorage({ limit: 120 })?.sessions || []).map((s) => s.id));
        }
        const ok = await bridge.runInHarnessTerminal({
          harnessId: this.id,
          title: `${this.name} CLI`,
          command: cmd,
          cwd: options.projectPath || "",
        });
        if (ok) {
          if (beforeIds) {
            this._scheduleTerminalSessionAdoption(vscodeApi, beforeIds, targetTitle, options.onSessionCreated);
          }
          return {
            ok: true,
            via: "terminal",
            harnessName: this.name,
            sessionId: options.sessionId || "",
            reused: Boolean(options.sessionId),
          };
        }
      }
    }

    if (options.taskDispatch || vscodeApi?.window?.state?.focused === false) {
      return { ok: false, dispatched: false, error: `No delivery channel available for ${this.name}`, harnessName: this.name };
    }

    // 当目标扩展不支持直传提问文本时，将提示词自动写入系统剪贴板并给出粘贴提示
    const copyPromptAsFallback = async () => {
      if (vscodeApi?.window?.state?.focused === false || !options.prompt || !vscodeApi?.env?.clipboard?.writeText) return false;
      try {
        await vscodeApi.env.clipboard.writeText(String(options.prompt));
        return true;
      } catch {
        return false;
      }
    };

    if (
      caps.hasExtension &&
      (await this.launchInExtension(vscodeApi, { sessionId: options.sessionId || "" }))
    ) {
      if (await copyPromptAsFallback()) {
        return {
          ok: true,
          via: "clipboard-fallback",
          harnessName: this.name,
          sessionId: options.sessionId || "",
          reused: Boolean(options.sessionId),
        };
      }
    }

    await copyPromptAsFallback();
    return { ok: false, dispatched: false, error: `Unable to send prompt to ${this.name}`, harnessName: this.name };
  }

  // 探测当前机器上可用的三种形态：VS Code 扩展 / 本地 CLI / 官方桌面端
  // Detect available runtime surfaces on this machine: VS Code extension, CLI, or Desktop app
  detectCapabilities(vscodeApi) {
    let hasExtension = false;
    if (vscodeApi && this.extensionId) {
      try {
        hasExtension = Boolean(vscodeApi.extensions.getExtension(this.extensionId));
      } catch {}
    }
    const cliPath = this.resolveCliBinary(vscodeApi) || "";
    const desktopApp = this.desktopAppPaths.find((p) => fs.existsSync(p)) || "";
    return {
      hasExtension,
      cliPath,
      hasCli: Boolean(cliPath),
      desktopApp,
      hasDesktopApp: Boolean(desktopApp),
    };
  }

  // 混合模式统一调度：自动在扩展 / 集成终端 CLI / 桌面端之间选择最优入口
  // Hybrid launch strategy: routes between Side Chat extension, integrated CLI terminal, and Desktop app
  async launch(vscodeApi, bridge, options = {}) {
    const requestedMode = options.mode || "auto";
    const caps = this.detectCapabilities(vscodeApi);

    // 尝试通过官方 VS Code 右侧 Side Chat 扩展打开或恢复会话
    const tryExtension = async () => {
      if (!caps.hasExtension) return false;
      return Boolean(await this.launchInExtension(vscodeApi, options));
    };

    // 尝试在 VS Code 集成终端中拼装并执行对应厂商的 CLI 命令启动会话
    const tryTerminal = async () => {
      if (!caps.hasCli) return false;
      const cmd = this.buildTerminalCommand(caps.cliPath, options);
      if (!cmd) return false;
      return bridge.runInHarnessTerminal({
        harnessId: this.id,
        title: `${this.name} CLI`,
        command: cmd,
        cwd: options.projectPath || "",
      });
    };

    // 尝试唤起本机安装的对应厂商独立桌面端 App
    const tryDesktop = async () => {
      if (!caps.hasDesktopApp) return false;
      return bridge.openDesktopApp(caps.desktopApp);
    };

    if (requestedMode === "extension") {
      if (await tryExtension()) return { ok: true, via: "extension" };
      if (options.nativeSessionOnly) return { ok: false, error: `Unable to open the target conversation in ${this.name} Side Chat` };
      if (await tryTerminal()) return { ok: true, via: "terminal" };
      return {
        ok: false,
        error:
          caps.hasExtension || caps.hasCli
            ? `Detected ${this.name}, but failed to open it via VS Code extension or CLI`
            : `${this.name} VS Code extension or local CLI not installed`,
      };
    }

    if (requestedMode === "terminal") {
      if (await tryTerminal()) return { ok: true, via: "terminal" };
      return {
        ok: false,
        error: caps.hasCli
          ? `Detected ${this.name} CLI, but failed to launch it in the terminal`
          : `${this.name} CLI binary not found on PATH`,
      };
    }

    if (requestedMode === "desktop") {
      if (await tryDesktop()) return { ok: true, via: "desktop" };
      return {
        ok: false,
        error: caps.hasDesktopApp
          ? `Detected ${this.name} Desktop app, but failed to open it`
          : `${this.name} Desktop application not found`,
      };
    }

    // auto 策略：有扩展优先走右侧 Side Chat，否则自动降级到集成终端 CLI 或桌面端
    // Auto strategy: Side Chat extension first, seamlessly falling back to CLI terminal or Desktop app
    if (await tryExtension()) return { ok: true, via: "extension" };
    if (await tryTerminal()) return { ok: true, via: "terminal" };
    if (await tryDesktop()) return { ok: true, via: "desktop" };

    const detectedChannels = [
      caps.hasExtension ? "VS Code extension" : "",
      caps.hasCli ? "CLI" : "",
      caps.hasDesktopApp ? "Desktop app" : "",
    ].filter(Boolean);
    if (detectedChannels.length > 0) {
      return {
        ok: false,
        error: `Detected ${this.name} (${detectedChannels.join(", ")}), but could not open the conversation in this window`,
      };
    }
    return {
      ok: false,
      error: `No ${this.name} VS Code extension, CLI, or Desktop app detected`,
    };
  }

  /* ---- 变更操作默认兜底实现（由各家模型子类按能力覆写） ---- */

  // 子类覆写：重命名一条历史对话并同步到底层存储
  async renameSession(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support renaming conversations` };
  }

  // 子类覆写：置顶或取消置顶一条历史对话
  async togglePinSession(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support native pinning` };
  }

  // 子类覆写：归档隐藏一条历史对话（保留本地原始文件不删除）
  async archiveSession(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support archiving; use Delete instead` };
  }

  // 子类覆写：彻底删除一条历史对话记录并同步清理索引
  async deleteSession(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support deleting conversations` };
  }

  // 子类覆写：修改项目的显示名称
  async renameProject(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support renaming projects` };
  }

  // 子类覆写：从会话列表中移除项目记录（绝不删除磁盘上的真实源码目录）
  async deleteProject(_vscodeApi, _params) {
    return { ok: false, error: `${this.name} does not support removing projects` };
  }
}

module.exports = { BaseProvider };
