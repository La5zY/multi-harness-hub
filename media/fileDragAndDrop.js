/* Shared by Hub attachment drop targets. Capture protected drag data during the drop event. */
(() => {
  "use strict";
  // 为每次跨 Webview 拖拽生成独立编号。同一文件连续拖两次也是两个独立操作。
  function newDragId() {
    return Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
  }

  // 坐标只能用于提示用户重试。没有接收方回执时，不能按窗口宽度猜测文件投给了哪个聊天。
  function mayNeedDropRetry(ev, drag) {
    if (!drag || drag.cancelledByEsc || drag.internalDropHandled || ev.dataTransfer?.dropEffect !== "none") return false;
    const endX = ev.screenX || drag.lastScreenX;
    const endY = ev.screenY || drag.lastScreenY;
    const x = endX - window.screenX, y = endY - window.screenY;
    return Math.abs(endX - drag.startScreenX) >= 48 && x >= window.outerWidth * 0.62 &&
      x < window.outerWidth && y >= 28 && y < window.outerHeight - 20;
  }

  // 外部文件横穿 Hub 到侧聊时提前打开接收层，避免依赖鼠标恰好停在十几个像素的感应带。
  // 只提示接收方准备，不接管当前窗格的 drop，也不在拖动期间读取受保护的内容。
  function prepareSideChatOnTransit(notify) {
    let lastPreview = 0;
    const preview = ev => {
      if (!hasFileDragTypes(ev.dataTransfer) || Array.from(ev.dataTransfer.types).includes("application/x-harness-hub-entry") ||
          ev.target?.closest?.(".unavailable-project")) return;
      const now = Date.now();
      if (now - lastPreview < 500) return;
      lastPreview = now;
      notify(true);
    };
    window.addEventListener("dragenter", preview, true);
    window.addEventListener("dragover", preview, true);
    window.addEventListener("drop", () => {
      if (lastPreview && Date.now() - lastPreview < 1500) notify(false);
      lastPreview = 0;
    }, true);
  }

  // 仅转换 Windows 路径分隔符。Finder 允许反斜杠出现在单个文件名中。
  function dragPath(value) {
    return /^(?:[a-z]:[\\/]|\\\\)/i.test(value) ? value.replace(/\\/g, "/") : value;
  }

  // 将本地绝对路径按分段安全编码为标准 `file://` URI（转义 `#` 与 `?`，防止文件名含特殊符号时被截断）
  function toFileUri(absPath) {
    if (!absPath) return "";
    const norm = dragPath(String(absPath));
    const encoded = norm
      .split("/")
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join("/");
    return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
  }

  // 构造 VS Code 编辑器可识别的拖拽载荷，支持把文件条目直接拖进编辑区或右侧聊天栏
  function buildVscodeEditorDragData(absPath) {
    const norm = dragPath(String(absPath || ""));
    const uri = toFileUri(absPath);
    return JSON.stringify([
      {
        resource: {
          $mid: 1,
          fsPath: absPath,
          external: uri,
          path: norm.startsWith("/") ? norm : "/" + norm,
          scheme: "file",
        },
        isExternal: true,
      },
    ]);
  }

  // 检测拖入事件是否携带任何本地文件、文件夹或 VS Code 资源引用（兼容 Finder、微信、桌面与左侧文件树）
  function hasFileDragTypes(dt) {
    if (!dt || !dt.types) return false;
    const types = Array.from(dt.types).map((t) => String(t).toLowerCase());
    return (
      types.includes("files") ||
      types.includes("application/x-harness-hub-entry") ||
      types.includes("application/vnd.code.uri-list") ||
      types.includes("text/uri-list") ||
      types.includes("resourceurls") ||
      types.includes("codefiles") ||
      types.includes("codeeditors")
    );
  }

  // 将 `file://`（含 `file://localhost/...`）URI 或本地路径字符串规范化还原为磁盘绝对路径
  function decodeDroppedFileUri(raw) {
    const t = String(raw || "").trim();
    if (!t || t.startsWith("#")) return "";
    if (/^file:\/\//i.test(t)) {
      if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(t) || /[?#]/.test(t)) return "";
      let rest = t.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
      try {
        rest = decodeURIComponent(rest);
      } catch { return ""; }
      if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
      return rest;
    }
    if (/^[A-Za-z]:[\\/]/.test(t)) return t.replace(/\\/g, "/");
    if (t.startsWith("/")) return t;
    return "";
  }

  // 从拖拽 DataTransfer 中提取全部可用的本地文件与文件夹路径
  function extractDroppedFilePaths(dt) {
    const out = [];
    const rejected = new Set();
    const remoteAliases = new Set();
    let internal = null;
    if (!dt) return { filePaths: out, internal, rejected };
    // 对解析出的本地路径去重后追加至待挂载列表
    const pushPath = (raw) => {
      const clean = decodeDroppedFileUri(raw);
      if (clean && !out.includes(clean)) out.push(clean);
      if (!clean && typeof raw === "string" && /^(file|vscode-remote):/i.test(raw)) rejected.add(raw);
    };

    try {
      const hubRaw = dt.getData("application/x-harness-hub-entry");
      if (hubRaw) {
        internal = JSON.parse(hubRaw);
        if (internal?.path) pushPath(internal.path);
      }
    } catch {}

    for (const jsonMime of ["CodeFiles", "ResourceURLs"]) {
      try {
        const raw = dt.getData(jsonMime);
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) arr.forEach(pushPath);
        }
      } catch {}
    }

    for (const listMime of ["application/vnd.code.uri-list", "text/uri-list"]) {
      try {
        const raw = dt.getData(listMime);
        if (raw) {
          raw
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith("#"))
            .forEach(pushPath);
        }
      } catch {}
    }

    try {
      const edRaw = dt.getData("CodeEditors");
      if (edRaw) {
        const arr = JSON.parse(edRaw);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item?.resource?.authority || item?.resource?.scheme && item.resource.scheme !== "file") {
              rejected.add(item.resource.external || item.resource.path || item.resource.scheme);
              // 同一个 VS Code 条目可能同时附带 CodeFiles 的无协议路径。拒绝回退到同名本地资源。
              for (const alias of [item.resource.path, item.resource.fsPath]) {
                if (alias) remoteAliases.add(decodeDroppedFileUri(alias));
              }
              continue;
            }
            if (item?.resource?.fsPath) pushPath(item.resource.fsPath);
            else if (item?.resource?.path) pushPath(item.resource.path);
          }
        }
      }
    } catch {}

    return { filePaths: out.filter(path => !remoteAliases.has(path)), internal, rejected };
  }

  // 将二进制 ArrayBuffer 编码为 Base64 字符串供后端暂存挂载
  function encodeBufferBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  // 浏览器在首次异步等待后会收回拖放数据，路径与文件句柄须一次性读取。
  function captureDrop(dt = {}) {
    const { filePaths, internal, rejected } = extractDroppedFilePaths(dt);
    const files = Array.from(dt.files || []);
    const items = Array.from(dt.items || []).filter(item => item.kind === "file");
    const roots = items.map(item => {
      let file, entry;
      try { file = item.getAsFile?.(); } catch {}
      try { entry = item.webkitGetAsEntry?.(); } catch {}
      return { file, entry };
    });
    const remaining = new Set(files);
    for (const root of roots) remaining.delete(root.file);
    // FileList and file-kind items share order, but an engine may omit directory placeholders.
    if (files.length === roots.length) {
      roots.forEach((root, index) => {
        const file = files[index];
        if (remaining.delete(file) && (!root.file || file.path)) root.file = file;
      });
    }
    for (const file of remaining) {
      const root = roots.find(root => !root.file && !root.entry);
      if (root) root.file = file;
      else roots.push({ file });
    }
    const pending = [];
    const native = new Set();
    for (const root of roots) {
      const path = decodeDroppedFileUri(root.file?.path);
      if (path) {
        native.add(path);
        if (!filePaths.includes(path)) filePaths.push(path);
      } else {
        pending.push(root);
      }
    }
    // 同名 URI 只确定候选，不能证明它和用户拖入的文件是同一份内容。
    const alternate = filePaths.filter(path => !native.has(path));
    const pairs = [];
    const unread = pending.filter(({ file, entry }) => {
      const name = entry?.name || file?.name;
      const index = alternate.findIndex(path => path.split("/").pop() === name);
      if (index < 0) return true;
      const [path] = alternate.splice(index, 1);
      if (!entry?.isDirectory) pairs.push({ file, entry, path });
      return false;
    });
    return { filePaths, unread, internal, pairs, rejected };
  }

  async function readDroppedPayload({ filePaths, unread, pairs = [], rejected = [] }, { includeDirectories = false } = {}) {
    const entries = [], pathCopies = [];
    const failures = Array.from(rejected, path => ({ path, error: "Expected a local file URI." }));
    const unverified = new Set();
    const limit = 120 * 1024 * 1024;
    const MAX_FILES = 256;
    const MAX_DEPTH = 12;
    const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".turbo"]);
    let bytes = 0;
    let fileCount = 0;
    let limitExceeded = false;
    async function readRoot({ file, entry, path }, rootIndex, parent = "", depth = 0) {
      if (limitExceeded) return;
      const name = entry?.name || file?.name || "attachment";
      const relPath = parent ? parent + "/" + name : name;
      try {
        if (entry?.isDirectory) {
          if (depth > 0 && SKIP_DIRS.has(name)) return;
          if (depth >= MAX_DEPTH) {
            failures.push({ path: relPath, error: `Directory exceeds maximum nesting depth (${MAX_DEPTH})` });
            return;
          }
          const reader = entry.createReader();
          if (includeDirectories) entries.push({ rootIndex, relPath, isDir: true, base64: "" });
          let hasChildren = false;
          while (!limitExceeded) {
            const batch = await new Promise((ok, fail) => { reader.readEntries(ok, fail); });
            if (!batch.length) break;
            hasChildren = true;
            for (const child of batch) {
              if (limitExceeded) break;
              await readRoot({ entry: child }, rootIndex, relPath, depth + 1);
            }
          }
          if (!hasChildren && !includeDirectories) entries.push({ rootIndex, relPath, isDir: true, base64: "" });
          return;
        }
        if (fileCount >= MAX_FILES) {
          limitExceeded = true;
          throw new Error(`Drop exceeds the ${MAX_FILES}-file safety limit`);
        }
        if (!file && entry?.isFile) file = await new Promise((ok, fail) => { entry.file(ok, fail); });
        if (!file) throw new Error("Cannot read the dropped item");
        if (file.size > limit) throw new Error("File exceeds the 120 MiB limit");
        if (bytes + file.size > limit) {
          limitExceeded = true;
          throw new Error("Files in this drop exceed the 120 MiB limit");
        }
        const buffer = await file.arrayBuffer();
        const base64 = encodeBufferBase64(buffer);
        if (path) pathCopies.push({ rootIndex, relPath, base64, path });
        else entries.push({ rootIndex, relPath, isDir: false, base64 });
        bytes += buffer.byteLength;
        fileCount += 1;
      } catch (error) {
        if (path) unverified.add(path);
        failures.push({ path: relPath, error: error?.message || "File read failed" });
      }
    }
    for (const [index, root] of unread.entries()) await readRoot(root, index);
    // 项目导入保留原路径协议。附件才需要将同名文件的字节交给宿主核对。
    if (!includeDirectories) {
      for (const [index, pair] of pairs.entries()) await readRoot(pair, unread.length + index);
    }
    return {
      filePaths: filePaths.filter(path => !unverified.has(path)),
      entries, failures,
      ...(pathCopies.length ? { pathCopies } : {}),
    };
  }

  window.hubFileDragAndDrop = {
    newDragId, mayNeedDropRetry, prepareSideChatOnTransit, toFileUri, buildVscodeEditorDragData, hasFileDragTypes, captureDrop, readDroppedPayload,
  };
})();
