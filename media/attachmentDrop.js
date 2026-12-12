/* Shared by Hub attachment drop targets. Capture protected drag data during the drop event. */
(() => {
  "use strict";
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
      let rest = t.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
      try {
        rest = decodeURIComponent(rest);
      } catch {}
      if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
      return rest;
    }
    if (t.startsWith("/") || /^[A-Za-z]:[\\/]/.test(t)) return t;
    return "";
  }

  // 从拖拽 DataTransfer 中提取全部可用的本地文件与文件夹路径
  function extractDroppedFilePaths(dt) {
    const out = [];
    if (!dt) return out;
    // 对解析出的本地路径去重后追加至待挂载列表
    const pushPath = (raw) => {
      const clean = decodeDroppedFileUri(raw);
      if (clean && !out.includes(clean)) out.push(clean);
    };

    try {
      const hubRaw = dt.getData("application/x-harness-hub-entry");
      if (hubRaw) {
        const parsed = JSON.parse(hubRaw);
        if (parsed?.path) pushPath(parsed.path);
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
            if (item?.resource?.fsPath) pushPath(item.resource.fsPath);
            else if (item?.resource?.path) pushPath(item.resource.path);
          }
        }
      }
    } catch {}

    return out;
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

  // Drag data becomes protected once the drop listener yields.
  function captureDrop(dt) {
    const filePaths = extractDroppedFilePaths(dt);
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
    // Match alternate URI representations one-for-one, preserving duplicate names.
    const alternate = filePaths.filter(path => !native.has(path));
    const unread = pending.filter(({ file, entry }) => {
      const name = entry?.name || file?.name;
      const index = alternate.findIndex(path => path.split(/[\\/]/).pop() === name);
      if (index < 0) return true;
      alternate.splice(index, 1);
      return false;
    });
    return { filePaths, unread };
  }

  async function readDroppedPayload({ filePaths, unread }) {
    const entries = [], failures = [];
    const limit = 120 * 1024 * 1024;
    let bytes = 0;
    async function readRoot({ file, entry }, rootIndex, parent = "") {
      const name = entry?.name || file?.name || "attachment";
      const relPath = parent ? parent + "/" + name : name;
      try {
        if (entry?.isDirectory) {
          const reader = entry.createReader();
          let hasChildren = false;
          while (true) {
            const batch = await new Promise((ok, fail) => reader.readEntries(ok, fail));
            if (!batch.length) break;
            hasChildren = true;
            for (const child of batch) await readRoot({ entry: child }, rootIndex, relPath);
          }
          if (!hasChildren) entries.push({ rootIndex, relPath, isDir: true, base64: "" });
          return;
        }
        if (!file && entry?.isFile) file = await new Promise((ok, fail) => entry.file(ok, fail));
        if (!file) throw new Error("无法读取拖入项");
        if (file.size > limit) throw new Error("单个文件超过 120 MiB");
        if (bytes + file.size > limit) throw new Error("本批次读取数据超过 120 MiB");
        const buffer = await file.arrayBuffer();
        entries.push({ rootIndex, relPath, isDir: false, base64: encodeBufferBase64(buffer) });
        bytes += buffer.byteLength;
      } catch (error) {
        failures.push({ path: relPath, error: error?.message || "读取失败" });
      }
    }
    for (const [index, root] of unread.entries()) await readRoot(root, index);
    return { filePaths, entries, failures };
  }

  window.hubAttachmentDrop = { hasFileDragTypes, captureDrop, readDroppedPayload };
})();
