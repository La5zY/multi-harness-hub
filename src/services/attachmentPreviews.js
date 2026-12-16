// 在窗口内按需预览拖入的本地附件，预览页面不读取路径、不调用模型。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const zlib = require("node:zlib");
const inflate = require("node:util").promisify(zlib.inflateRaw);
const { execFileAsync } = require("../core/cliProcesses");
const { attachmentStamp } = require("../core/attachmentFiles");
const { escapeHtml } = require("../core/htmlEscaping");
const { inspectImage } = require("./mergedHistoryImages");

const MiB = 1024 * 1024;
const documents = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".pages",
  ".key",
  ".numbers",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
]);
const images = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".heic", ".tif", ".tiff", ".bmp"]);
const media = new Set([".mp3", ".wav", ".ogg", ".oga", ".mp4", ".webm", ".flac", ".m4a", ".mov", ".mkv", ".avi"]);
const extension = (file) => path.extname(file.path).toLowerCase();
const supportsOpen = (file) => !file.folder && [documents, images, media].some((set) => set.has(extension(file)));

// 按安装版 VS Code 内置编辑器的格式打开。保留系统应用按钮应对旧版或缺少解码器的机器。
function editorFor(file, vscode) {
  if (file.folder) return "";
  const ext = extension(file);
  if ([".mp3", ".wav", ".ogg", ".oga"].includes(ext)) return "vscode.audioPreview";
  if ([".mp4", ".webm"].includes(ext)) return "vscode.videoPreview";
  if (ext === ".pdf") {
    if (vscode.extensions?.getExtension("vscode.pdf-preview")) return "vscode.pdfPreview";
    if (vscode.extensions?.getExtension("tomoki1207.pdf")) return "pdf.preview";
  }
  return "";
}

// 只接受小型普通 ZIP 的指定正文片段。拒绝分卷、加密、超限和重复记录，不解压到磁盘。
async function officeExcerpt(bytes, ext, signal) {
  const names =
    ext === ".docx"
      ? ["word/document.xml"]
      : ext === ".pptx"
        ? ["ppt/slides/slide1.xml", "ppt/slides/slide2.xml", "ppt/slides/slide3.xml"]
        : ["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"];
  if (bytes.length > 12 * MiB || signal.aborted) return "";
  const end = bytes.lastIndexOf(Buffer.from("504b0506", "hex"));
  if (end < 0 || end + 22 > bytes.length || bytes.readUInt32LE(end + 4)) return "";
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  if (count > 2048 || at + bytes.readUInt32LE(end + 12) !== end) return "";
  const parts = new Map();
  for (let i = 0; i < count; i++) {
    const pos = at;
    if (pos + 46 > end || bytes.readUInt32LE(pos) !== 0x02014b50) return "";
    const length = bytes.readUInt16LE(pos + 28);
    at += 46 + length + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
    if (at > end || signal.aborted) return "";
    if (length > 64) continue;
    const name = bytes.toString("utf8", pos + 46, pos + 46 + length);
    if (!names.includes(name)) continue;
    const method = bytes.readUInt16LE(pos + 10),
      compressed = bytes.readUInt32LE(pos + 20);
    const size = bytes.readUInt32LE(pos + 24),
      local = bytes.readUInt32LE(pos + 42);
    if (
      parts.has(name) ||
      bytes.readUInt16LE(pos + 8) & 1 ||
      ![0, 8].includes(method) ||
      size > MiB ||
      compressed > MiB ||
      local + 30 > pos ||
      bytes.readUInt32LE(local) !== 0x04034b50
    )
      return "";
    const data = local + 30 + length + bytes.readUInt16LE(local + 28);
    if (
      data + compressed > pos ||
      length !== bytes.readUInt16LE(local + 26) ||
      bytes.toString("utf8", local + 30, local + 30 + length) !== name
    )
      return "";
    const raw = bytes.subarray(data, data + compressed);
    const xml = method === 8 ? await inflate(raw, { maxOutputLength: MiB }) : raw;
    if (xml.length !== size || (zlib.crc32 && zlib.crc32(xml) !== bytes.readUInt32LE(pos + 16))) return "";
    parts.set(name, xml.toString("utf8"));
  }
  // 仅取文本节点和首张表的非空单元格。忽略公式、关系、宏和未引用的共享字符串。
  const text = (xml) => Array.from(xml.matchAll(/<(?:w:t|a:t|t|v)(?:\s[^<>]*)?>([^<]+)/g), (m) => m[1]).join(" ");
  const output = [];
  if (ext === ".xlsx") {
    const strings = (parts.get(names[0]) || "").split("</si>");
    for (const cell of (parts.get(names[1]) || "").split("</c>", 64)) {
      const value = text(cell);
      const shared = /<c\s[^<>]*\bt="s"/.test(cell);
      const index = shared && /^\d{1,7}$/.test(value) ? Number(value) : -1;
      const item = shared ? text((strings[index] || "").slice(0, 4096)) : value;
      if (item) output.push(item.slice(0, 1024));
    }
  } else for (const name of names) if (parts.has(name)) output.push(text(parts.get(name)).slice(0, 8192));
  const entities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
  return output
    .join("\n")
    .trim()
    .slice(0, 8192)
    .replace(/&(amp|quot|apos|lt|gt);/g, (_, key) => entities[key]);
}

// Quick Look 只接触本次读取的副本，不向 Webview 暴露原目录或在附件旁生成缩略图。
async function thumbnail(bytes, ext, signal) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hub-preview-"));
  try {
    const name = path.join(dir, "preview" + ext);
    await fs.promises.writeFile(name, bytes, { flag: "wx", mode: 0o600, signal });
    const result = await execFileAsync("/usr/bin/qlmanage", ["-t", "-s", "1024", "-o", dir, name], 6000, {
      signal,
      maxBuffer: 65536,
      cwd: dir,
    });
    if (!result.ok || signal.aborted) return null;
    const png = await fs.promises.readFile(name + ".png", { signal });
    return inspectImage(png.toString("base64")).url;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function verify(file, stat) {
  if (attachmentStamp(stat) !== file.stamp) throw Error("File changed. Preview it again from Explorer.");
}

// 每次仅加载选中项，所有文本均作为纯文本显示。未识别的二进制只展示头部字节。
async function readAttachmentPreview(file, signal) {
  if (file.folder) {
    verify(file, await fs.promises.stat(file.path));
    const dir = await fs.promises.opendir(file.path);
    const items = [];
    for await (const entry of dir) {
      if (items.length >= 100) {
        items.push("…");
        break;
      }
      items.push(entry.name + (entry.isDirectory() ? "/" : ""));
    }
    verify(file, await fs.promises.stat(file.path));
    return { text: items.join("\n") || "Empty folder" };
  }
  const ext = extension(file);
  const raster = images.has(ext) && file.size <= 8 * MiB;
  const office = [".docx", ".xlsx", ".pptx"].includes(ext) && file.size <= 12 * MiB;
  const system = process.platform === "darwin" && (documents.has(ext) || images.has(ext)) && file.size <= 32 * MiB;
  const handle = await fs.promises.open(file.path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  let bytes;
  try {
    verify(file, await handle.stat());
    bytes = Buffer.alloc(raster || system || office ? file.size : Math.min(32768, file.size));
    for (let pos = 0; pos < bytes.length; ) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw Error("File changed while reading.");
      pos += bytesRead;
    }
    verify(file, await handle.stat());
  } finally {
    await handle.close();
  }
  if (!bytes.length) return { text: "Empty file" };
  if (raster) {
    const { url } = inspectImage(bytes.toString("base64"));
    if (url) return { url };
  }
  if (system && !signal.aborted) {
    const url = await thumbnail(bytes, ext, signal).catch(() => null);
    if (url) return { url };
  }
  if (office) {
    const text = await officeExcerpt(bytes, ext, signal).catch(() => "");
    if (text) return { text: "Text excerpt\n\n" + text };
  }
  if (media.has(ext)) return { text: "Choose a player to preview this file." };
  if (supportsOpen(file)) return { text: "Use Open in default app to view the full document." };
  if (bytes.includes(0)) {
    return { text: "Binary · first bytes\n" + bytes.subarray(0, 64).toString("hex").match(/../g).join(" ") };
  }
  const text = bytes.toString("utf8");
  if (!text.trim()) {
    return { text: `Blank file (whitespace only · ${file.size.toLocaleString()} B)\n${text}` };
  }
  return { text: text + (bytes.length < file.size ? "\n… (first 32 KiB)" : "") };
}

// 文件名、目录、错误信息只进入经过转义的文本节点。页面只能发送当前批次内的数字序号。
function previewHtml(batch, items) {
  const nonce = randomBytes(20).toString("hex");
  const failures = (batch.failures || []).map((f) => escapeHtml((f.path || "") + " · " + f.error));
  const note = batch.confirm ? "Review before attaching" : "Local preview · check delivery in Side Chat";
  const copied = batch.copiedCount ? " · " + batch.copiedCount + " path(s) copied for manual paste" : "";
  const options = items.map((file, index) => {
    const size = file.folder ? "Folder" : file.size.toLocaleString() + " B";
    return (
      '<option value="' +
      index +
      '">' +
      escapeHtml(path.basename(file.path)) +
      " · " +
      size +
      " · " +
      escapeHtml(path.dirname(file.path)) +
      "</option>"
    );
  });
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">
body{margin:auto;padding:1.2rem;max-width:65rem;font:var(--vscode-font-size) var(--vscode-font-family)}
h1{font-size:1.2rem}p,details{color:var(--vscode-descriptionForeground);overflow-wrap:anywhere}
select,button{padding:.45rem .75rem;font:inherit;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid var(--vscode-contrastBorder, transparent)}
select{width:100%;max-width:100%;background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground)}
nav{display:flex;flex-wrap:wrap;gap:.5rem;margin:.75rem 0}button{cursor:pointer}button:disabled{opacity:.45;cursor:auto}
button:hover,#confirm:hover{background:var(--vscode-button-hoverBackground);color:var(--vscode-button-foreground)}
#confirm{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
img{max-width:100%;max-height:68vh;object-fit:contain}pre{white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}
</style></head><body>
<h1>${escapeHtml(batch.label)} · ${items.length} attachment(s)</h1>
<p>${note}${copied}</p>
${failures.length ? "<details><summary>" + failures.length + " unavailable</summary>" + failures.join("<br>") + "</details>" : ""}
<select id="files" aria-label="Preview file" size="${Math.min(items.length, 5)}">${options.join("")}</select>
<nav><button id="reveal">Show in folder</button><button id="editor" hidden>Preview in VS Code</button><button id="open" hidden>Open in default app</button>
${batch.confirm ? '<button id="confirm">Attach ' + items.length + " to " + escapeHtml(batch.label) + "</button>" : ""}</nav>
<main aria-live="polite"><pre id="text"></pre><img id="image" alt="Attachment preview" hidden></main>
<script nonce="${nonce}">
const api=acquireVsCodeApi(), byId=id=>document.getElementById(id), files=byId("files"), image=byId("image"), text=byId("text");
function send(action){api.postMessage({action,index:files.selectedIndex});}
for(const id of ["reveal","open","editor","confirm"]) if(byId(id)) byId(id).onclick=()=>{
  if(id==="confirm") byId(id).disabled=true;
  send(id);
};
window.addEventListener("message",event=>{
  if(!event.source||!event.origin||event.origin==="null"||event.origin!==window.origin) return;
  const data=event.data;
  if(data?.index!==files.selectedIndex) return;
  text.textContent=data.text||"";
  byId("open").hidden=!data.canOpen;
  byId("editor").hidden=!data.canPreview;
  image.hidden=!data.url;
  if(data.url) image.src=data.url;
});
image.onerror=()=>{image.hidden=true;text.textContent="Preview unavailable. Show the original in its folder.";};
files.onchange=()=>{
  image.hidden=true; byId("open").hidden=true; byId("editor").hidden=true;
  text.textContent="Loading…";send("preview");
};
files.selectedIndex=0; files.onchange();
</script></body></html>`;
}

// 仅在当前窗口内保留最近记录。普通拖入不会抢占输入焦点，主动预览才打开编辑器。
class AttachmentPreviews {
  constructor(vscode) {
    this.vscode = vscode;
    this.panels = new Set();
  }

  record(batch) {
    const { window, StatusBarAlignment } = this.vscode;
    if (!window.createStatusBarItem) return;
    if (this.latest?.label === batch.label && this.latest.isCurrentTarget?.() && batch.isCurrentTarget?.()) {
      // 连续投递时合并回看列表，同名文件以完整路径区分。
      batch.files = new Map([...this.latest.files, ...batch.files].slice(-Math.max(128, batch.files.size)));
    }
    this.latest = batch;
    if (!this.item) {
      this.item = window.createStatusBarItem(StatusBarAlignment.Right, 101);
      this.item.name = "Preview attachments";
      this.item.command = "harnessHub.previewAttachments";
      this.item.tooltip = "Preview recent local attachments";
    }
    this.item.text = "$(attach) Preview " + batch.files.size;
    this.item.show();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(), 10 * 60 * 1000);
    this.timer.unref?.();
  }

  clear() {
    clearTimeout(this.timer);
    this.latest = null;
    this.item?.hide();
  }

  openLatest() {
    if (!this.latest) return false;
    if (this.latest.isCurrentTarget && !this.latest.isCurrentTarget()) {
      this.clear();
      this.vscode.window.showWarningMessage("The chat changed. Select the attachments again in Explorer.");
    } else this.open(this.latest);
    return true;
  }

  open(batch) {
    const { vscode } = this;
    const items = [...batch.files.values()];
    const panel = vscode.window.createWebviewPanel(
      "harnessHub.attachmentPreviews",
      "Attachments · " + batch.label,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
      { enableScripts: true, localResourceRoots: [] }
    );
    this.panels.add(panel);
    let reading,
      confirmed = false;
    panel.onDidDispose(() => {
      reading?.abort();
      this.panels.delete(panel);
      if (!confirmed && typeof batch.onCancel === "function") {
        void Promise.resolve(batch.onCancel()).catch(() => {});
      }
    });
    panel.webview.onDidReceiveMessage(async (message) => {
      if (!this.panels.has(panel) || !Number.isSafeInteger(message?.index)) return;
      const { index, action } = message;
      const file = items[index];
      if (!file) return;
      const editor = editorFor(file, vscode);
      try {
        if (action === "preview") {
          reading?.abort();
          reading = new AbortController();
          const { signal } = reading;
          const content = await readAttachmentPreview(file, signal).catch((error) => ({ text: error.message }));
          if (!signal.aborted)
            await panel.webview.postMessage({ index, canOpen: supportsOpen(file), canPreview: !!editor, ...content });
        } else if (action === "confirm" && batch.confirm && !confirmed) {
          confirmed = true;
          panel.dispose();
          await batch.confirm();
        } else if (action === "reveal" || (action === "open" && supportsOpen(file)) || (action === "editor" && editor)) {
          verify(file, await fs.promises.stat(file.path));
          const uri = vscode.Uri.file(file.path);
          if (action === "reveal") await vscode.commands.executeCommand("revealFileInOS", uri);
          else if (action === "editor") await vscode.commands.executeCommand("vscode.openWith", uri, editor, { preview: true });
          else if (!(await vscode.env.openExternal(uri))) throw Error("No default application could open this file.");
        }
      } catch (error) {
        vscode.window.showErrorMessage("Attachment preview: " + error.message);
      }
    });
    panel.webview.html = previewHtml(batch, items);
  }

  dispose() {
    this.clear();
    this.item?.dispose();
    for (const panel of this.panels) panel.dispose();
  }
}

module.exports = { AttachmentPreviews, readAttachmentPreview, officeExcerpt };
