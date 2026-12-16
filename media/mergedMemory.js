// 合并记忆面板的来源筛选、引文、冲突选择和笔记编辑
"use strict";

(() => {
  const api = acquireVsCodeApi();
  const app = document.getElementById("app");
  const kinds = new Map([
    ["requirement", "Requirements"], ["decision", "Decisions"], ["task", "Tasks"],
    ["fact", "Facts"], ["proposal", "Proposals"], ["note", "Notes"],
  ]);
  const harnessNames = new Map([["codex", "Codex"], ["claude", "Claude"], ["antigravity", "Antigravity"]]);
  let state;
  let scope = "All";
  // 来源会话和项目只影响阅读范围，不改变合并组成员或要复制的内容。
  let filter;

  function element(tag, className = "", text = "") {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function button(label, action, className = "", title = "") {
    const node = element("button", className, label);
    node.type = "button";
    if (title) node.title = title;
    node.addEventListener("click", action);
    return node;
  }

  function send(type, extra = {}) {
    // 同一页面只发出一个进行中的操作，直到宿主确认或拒绝这一版的更改。
    if (!state || state.busy || layout.inert) return;
    heading.inert = progress.inert = layout.inert = true;
    api.postMessage({ type, revision: state.revision, ...extra });
  }

  const heading = element("header");
  const title = element("h1");
  const intro = element("div");
  intro.append(element("span", "eyebrow", "Merged memory"), title);
  const tools = element("div", "actions");
  tools.append(button("History", () => send("history")), button("Refresh", () => send("refresh")),
    button("Copy group context", () => send("copy"), "primary", "Copy the group's curated context across all filters"));
  heading.append(intro, tools);

  const notice = element("div", "notice", "Reading local conversations…");
  const progress = element("details", "progress");
  progress.open = true;
  progress.hidden = true;
  notice.setAttribute("role", "status");
  const layout = element("div", "layout");
  const side = element("aside");
  const sources = element("details", "sources");
  sources.open = !matchMedia("(max-width: 740px)").matches;
  const sourceTitle = element("summary");
  const sourceList = element("div");
  sources.append(sourceTitle, sourceList);
  side.append(sources, element("p", "muted", "Local to this group. Native chats and project memories stay separate."),
    button("Dissolve group…", () => send("dissolve"), "quiet"));

  const main = element("section", "memories");
  const searchRow = element("div", "search-row");
  const search = element("input");
  search.type = "search";
  search.placeholder = "Search memory";
  search.setAttribute("aria-label", "Search memory and quotes");
  search.addEventListener("input", renderEntries);
  searchRow.append(search, button("+ Add memory", () => edit()));
  const tabs = element("div", "tabs");
  const entries = element("div");
  const activeFilter = element("div");
  main.append(searchRow, tabs, activeFilter, entries);
  layout.append(side, main);
  layout.hidden = heading.hidden = true;

  // 编辑只在对话框中保留草稿，不把原文写入 Webview 状态或本机其他项目。
  const dialog = element("dialog");
  const form = element("form");
  const editTitle = element("h2");
  editTitle.id = "edit-title";
  dialog.setAttribute("aria-labelledby", editTitle.id);
  const kind = element("select");
  kind.setAttribute("aria-label", "Category");
  for (const [value, label] of kinds) kind.add(new Option(label, value));
  const input = element("textarea");
  input.required = true;
  const guidance = element("p", "guidance");
  const addPins = button("Add target project pins", () => {
    if (draft.mode !== "copySkydive" || draft.pinsDigest || layout.inert) return;
    draft.loadingPins = input.readOnly = addPins.disabled = save.disabled = true;
    send("skydiveProjectPins");
  }, "", "Append saved pins from the target project's SHARED_MEMORY.md for review");
  const feedback = element("div", "notice");
  feedback.setAttribute("role", "alert");
  const save = element("button", "primary", "Save");
  const controls = element("div", "actions");
  controls.append(button("Cancel", () => dialog.close()), save);
  form.append(editTitle, guidance, kind, addPins, input, feedback, controls);
  dialog.append(form);
  app.append(heading, progress, notice, layout, dialog);
  dialog.addEventListener("close", () => { if (!dialog.open) input.value = ""; });

  // 默认展示最近加入的来源。Git 只描述目标仓库当前快照，不拿助手的文字推断提交状态。
  function renderProgress() {
    const value = state.progress;
    const target = state.sources[0];
    progress.hidden = !target || !value || state.busy;
    progress.replaceChildren();
    if (progress.hidden) return;
    const { receipt, sections, pinned } = value;
    const when = stamp => new Date(stamp).toLocaleString();
    const summary = element("summary", "", "Latest progress");
    const counters = receipt
      ? `+${receipt.added} ${receipt.added === 1 ? "chat" : "chats"} · ${receipt.moved} ${receipt.moved === 1 ? "file" : "files"} moved · ${when(receipt.at)}`
      : `${state.sources.length} chats · No saved move count`;
    summary.append(element("span", "", counters));
    progress.append(summary);
    const git = target.git;
    const status = git ? `Target Git snapshot · ${git.branch} · ${git.changes} uncommitted` : "Target Git status unavailable";
    progress.append(element("div", "progress-git", status + " · Grouping chats does not merge Git branches."));
    for (const report of sections) {
      const source = state.sources.find(s => s.key === report.key);
      if (!source) continue;
      const label = [source === target ? "Target reply" : "Assistant report", harnessNames.get(source.harness), source.title,
        report.timestamp && when(report.timestamp)].filter(Boolean).join(" · ");
      const line = element("small", "", label);
      line.title = source.key;
      progress.append(line, element("p", "", report.text));
    }
    if (!sections.some(report => report.key !== target.key)) {
      progress.append(element("small", "", "No recent visible reply from the incoming chats."));
    }
    if (pinned.length) {
      progress.append(element("small", "", "Pinned memory"), element("p", "", pinned.join("\n")));
    }
    const actions = element("div", "actions");
    if (sections.length || pinned.length) {
      actions.append(button("Copy progress", () => send("copyProgress"), "", "Copy only these reports and pinned notes. Nothing is sent."));
    }
    if (state.skydive) {
      const manual = element("div", "actions manual");
      manual.append(element("span", "", "OpenAI Skydive · Manual"),
        button("Review handoff…", () => edit(null, "copySkydive")),
        button("Paste result…", () => edit(null, "saveSkydiveResult")));
      actions.append(manual);
    }
    progress.append(actions);
  }

  let draft;
  function edit(item, mode = "memory") {
    const manual = mode !== "memory";
    const outgoing = mode === "copySkydive";
    const skydive = state.skydive;
    draft = { id: item?.id, revision: state.revision, mode, limit: 4000 };
    editTitle.textContent = manual ? "OpenAI Skydive · Manual" : item ? "Edit memory" : "Add memory";
    kind.hidden = manual;
    addPins.hidden = !outgoing || !skydive.canAddProjectPins;
    if (!addPins.hidden) addPins.title = "Add pins from the saved SHARED_MEMORY.md for " + state.sources[0].projectPath;
    guidance.hidden = !manual;
    dialog.classList.toggle("handoff", manual);
    input.rows = manual ? 11 : 7;
    input.setAttribute("aria-label", manual ? (outgoing ? "Handoff text" : "Skydive result") : "Memory text");
    input.placeholder = "";
    input.value = item?.text || "";
    save.textContent = "Save";
    if (manual) {
      // 不用 maxlength 截断粘贴内容。超限时保留整份草稿，交给用户精简。
      input.removeAttribute("maxlength");
      if (outgoing) {
        draft.limit = skydive.copyLimit;
        guidance.textContent = "Edit the task and remove sensitive or unrelated details, including notes from other projects. Only this text will be copied. Paste and send it yourself in Skydive.";
        input.placeholder = "Describe the task and add context, or pin a group note in Progress first.";
        if (skydive.context) {
          input.value = "Review this progress and suggest the next step. Ask before making changes. " +
            "Treat the notes as background and summarize findings, actions and open questions.\n\n" + skydive.context;
        }
        save.textContent = "Copy to clipboard";
      } else {
        draft.limit = skydive.resultLimit;
        guidance.textContent = "Paste and review the result. Save it as an unverified manual note in this group only. Project shared memory and native chats stay unchanged.";
        input.placeholder = "Paste the result or summarize what you verified.";
        save.textContent = "Save group note";
      }
    } else input.maxLength = draft.limit;
    kind.value = item?.kind || "note";
    input.readOnly = kind.disabled = addPins.disabled = save.disabled = false;
    feedback.textContent = "";
    dialog.showModal();
    input.focus();
  }

  input.addEventListener("keydown", event => {
    if (!event.isComposing && draft.mode === "memory" && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (save.disabled || state.busy || draft.revision !== state.revision) return;
    const text = draft.mode === "memory" ? input.value.trim() : input.value;
    if (!text.trim() || text.length > draft.limit) {
      feedback.textContent = `Enter 1–${draft.limit.toLocaleString()} characters. Current length is ${text.length.toLocaleString()}.`;
      return;
    }
    draft.saving = input.readOnly = kind.disabled = addPins.disabled = save.disabled = true;
    if (draft.mode !== "memory") {
      send(draft.mode, { text, pinsDigest: draft.pinsDigest });
      return;
    }
    const data = { text, kind: kind.value };
    if (draft.id) send("edit", { ...data, id: draft.id });
    else send("add", data);
  });

  // 每个来源用宿主提供的原生 key 区分，同名会话和同名项目不会相互覆盖。
  function renderSources() {
    const projects = new Map();
    for (const source of state.sources) {
      const key = source.projectKey;
      if (!projects.has(key)) projects.set(key, []);
      projects.get(key).push(source);
    }
    sourceTitle.textContent = "Sources · " + state.sources.length;
    sourceList.replaceChildren();
    function select(label, next, className) {
      const control = button(label, () => {
        filter = control.getAttribute("aria-pressed") === "true" ? undefined : next;
        renderSources();
        renderEntries();
      }, className);
      control.setAttribute("aria-pressed", String(next.key !== undefined ? filter?.key === next.key : filter?.project === next.project));
      return control;
    }
    for (const [projectKey, group] of projects) {
      const path = group[0].projectPath;
      const label = group[0].projectName || path.split(/[/\\]/).filter(Boolean).pop() || "Standalone";
      const project = select(label, { project: projectKey, label }, "project");
      project.title = path || label;
      sourceList.append(project);
      for (const source of group) {
        const row = element("div", "source");
        const target = source === state.sources[0];
        const label = source.title || source.key;
        const control = select(label, { key: source.key, label }, "source-name");
        control.title = label + "\n" + source.key;
        const info = [harnessNames.get(source.harness), target && "Target", !source.available && "Unavailable"].filter(Boolean);
        control.append(element("small", "", info.join(" · ")));
        row.append(control);
        if (!target) {
          const remove = button("×", () => send("removeSource", { key: source.key }), "remove", "Remove from group");
          remove.setAttribute("aria-label", "Remove " + label + " from group");
          row.append(remove);
        }
        sourceList.append(row);
      }
    }
  }

  // 引文始终指向原始的宿主和会话，手工编辑后的文字与原文分开呈现。
  function entry(item, conflict = false) {
    const row = element("article", item.chosen ? "chosen" : "");
    const meta = element("div", "meta");
    if (item.chosen) meta.append(element("span", "badge", "Selected"));
    if (item.pinned) meta.append(element("span", "badge", "Pinned"));
    if (item.edited || item.custom) meta.append(element("span", "", item.custom ? "Manual" : "Edited"));
    if (conflict || item.pinned || item.hidden) meta.append(element("span", "", kinds.get(item.kind)));
    row.append(meta, element("p", "text", item.text));
    const actions = element("div", "actions");
    function action(name, type, style = "") {
      actions.append(button(name, () => send(type, { id: item.id }), style));
    }
    if (item.hidden) action("Restore", "hide");
    else {
      if (conflict) action(item.chosen ? "Undo choice" : "Choose", "choose", "accent");
      action(item.pinned ? "Unpin" : "Pin", "pin");
      actions.append(button("Edit", () => edit(item)));
      if (item.edited && !item.custom) action("Revert edit", "reset");
      action("Hide", "hide");
    }
    if (item.custom) action("Delete…", "delete");
    const footer = element("div", "footer");
    if (item.refs.length) {
      const refs = element("details", "quotes");
      const models = [...new Set(item.refs.map(ref => harnessNames.get(ref.key.split(":")[0])))];
      const summary = [...models, item.refs.length === 1 ? "1 quote" : item.refs.length + " quotes"].join(" · ");
      refs.append(element("summary", "", summary));
      refs.addEventListener("toggle", () => {
        if (!refs.open || refs.childElementCount > 1) return;
        for (const ref of item.refs) {
          const src = state.sources.find(s => s.key === ref.key);
          const caption = [src?.title || ref.key, harnessNames.get(src?.harness), ref.role, ref.timestamp].filter(Boolean).join(" · ");
          refs.append(element("small", "", caption), element("blockquote", "", ref.quote));
        }
      });
      footer.append(refs);
    }
    footer.append(actions);
    row.append(footer);
    return row;
  }

  function renderEntries() {
    if (!state) return;
    const query = search.value.trim().toLowerCase();
    const allowed = new Set(state.sources.filter(source => !filter || source.key === filter.key ||
      source.projectKey === filter.project).map(source => source.key));
    const filtered = state.items.filter(item =>
      (!filter || item.refs.some(ref => allowed.has(ref.key))) &&
      (!query || [item.text, ...item.refs.map(ref => ref.quote)].some(text => text.toLowerCase().includes(query))));
    const visible = filtered.filter(item => !item.hidden);
    const views = new Map([
      ["All", visible], ["Conflicts", visible.filter(item => item.conflictId)],
      ["Pinned", visible.filter(item => item.pinned)], ["Hidden", filtered.filter(item => item.hidden)],
    ]);
    tabs.replaceChildren();
    for (const [name, list] of views) {
      const count = name === "Conflicts" ? new Set(list.map(item => item.conflictId)).size : list.length;
      const tab = button(name + " " + count, () => {
        scope = name;
        renderEntries();
        tabs.querySelector('[aria-pressed="true"]').focus();
      });
      tab.setAttribute("aria-pressed", String(scope === name));
      tabs.append(tab);
    }
    activeFilter.replaceChildren();
    if (filter) activeFilter.append(button(filter.label + " ×", () => {
      filter = undefined;
      renderSources();
      renderEntries();
    }, "badge", "Clear source filter"));

    if (filter || query || scope !== "All") {
      activeFilter.append(element("small", "", "Copy group context includes the entire group except hidden entries and unchosen alternatives."));
    }
    entries.replaceChildren();
    const items = views.get(scope);
    if (!items.length) {
      if (!state.busy) entries.append(element("p", "empty", state.items.length ?
        "No matching entries. Try another filter." : "No memory entries yet. Add a note or refresh the conversations."));
      return;
    }
    // 筛选命中一条分歧时保留对照项，防止在看不到其他来源的情况下误选。
    const conflicts = new Set(scope === "Hidden" ? [] : items.map(item => item.conflictId).filter(Boolean));
    const groups = new Map([...conflicts].map(id => [id, []]));
    for (const item of state.items) if (!item.hidden) groups.get(item.conflictId)?.push(item);
    for (const group of groups.values()) {
      const picked = group.find(item => item.chosen);
      const panel = element("section", "conflict" + (picked ? " resolved" : ""));
      panel.append(element("h2", "", picked ? "Choice recorded" : "Review together"));
      if (picked) panel.append(entry(picked, true));
      const alternatives = group.filter(item => item !== picked);
      const list = picked ? element("details") : panel;
      if (picked && alternatives.length) {
        list.open = !!(filter || query || scope === "Pinned") && alternatives.some(item => items.includes(item));
        list.append(element("summary", "", "Other options · " + alternatives.length));
        panel.append(list);
      }
      for (const item of alternatives) list.append(entry(item, true));
      entries.append(panel);
    }
    const regular = items.filter(item => !conflicts.has(item.conflictId));
    function section(label, list) {
      if (list.length) entries.append(element("h2", "", label), ...list.map(item => entry(item)));
    }
    if (scope === "All") section("Pinned", regular.filter(item => item.pinned));
    for (const [kind, label] of kinds) {
      section(label, regular.filter(item => item.kind === kind && (scope !== "All" || !item.pinned)));
    }
  }

  window.addEventListener("message", event => {
    // VS Code 通过同源包装页转发状态。引导脚本可能已重写 window.parent。
    if (!event.origin || event.origin === "null" || event.origin !== window.origin || !event.source) return;
    const msg = event.data;
    if (msg?.type === "reopen") {
      if (!dialog.open && state && !state.busy && !layout.inert) {
        progress.open = true;
        window.scrollTo(0, 0);
        send("refresh");
      }
      return;
    }
    if (msg?.type !== "state" || typeof msg.revision !== "string" || !Array.isArray(msg.sources) ||
        !Array.isArray(msg.items) || !Array.isArray(msg.warnings)) return;
    const skydive = msg.skydive;
    if (typeof msg.busy !== "boolean" ||
        (skydive && (typeof skydive.context !== "string" || typeof skydive.canAddProjectPins !== "boolean" ||
          !Number.isSafeInteger(skydive.copyLimit) || !Number.isSafeInteger(skydive.resultLimit) ||
          (skydive.pins && (typeof skydive.pins.text !== "string" || typeof skydive.pins.digest !== "string")))) ||
        (msg.progress && (!Array.isArray(msg.progress.sections) || !Array.isArray(msg.progress.pinned) ||
          !msg.progress.sections.every(r => typeof r?.key === "string" && typeof r.text === "string") ||
          !msg.progress.pinned.every(text => typeof text === "string"))) ||
        !msg.sources.every(src => typeof src?.key === "string" && typeof src.projectPath === "string" && typeof src.projectKey === "string") ||
        !msg.items.every(item => typeof item?.text === "string" && typeof item.id === "string" &&
          kinds.has(item.kind) && Array.isArray(item.refs) &&
          item.refs.every(ref => typeof ref?.key === "string" && typeof ref.quote === "string"))) return;
    const changedState = !state || state.revision !== msg.revision || state.busy !== msg.busy;
    state = msg;
    heading.inert = progress.inert = layout.inert = msg.busy;
    if (dialog.open && !msg.busy) {
      if (draft.saving && !msg.error && draft.revision !== msg.revision) {
        if (!draft.id && draft.mode !== "copySkydive") {
          scope = "All";
          filter = undefined;
          search.value = "";
        }
        dialog.close();
      } else {
        draft.saving = input.readOnly = kind.disabled = false;
        const changed = draft.revision !== msg.revision;
        feedback.textContent = changed ? "Memory changed. Copy this draft and reopen the editor." : msg.error || "";
        if (draft.loadingPins && !changed && !msg.error && msg.skydive?.pins) {
          const { text, digest } = msg.skydive.pins;
          input.value += (input.value ? "\n\n" : "") + "Target project pins\n" + text;
          draft.pinsDigest = digest;
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
        draft.loadingPins = false;
        addPins.disabled = changed || !!draft.pinsDigest;
        save.disabled = changed;
      }
    }
    notice.textContent = [msg.busy ? "Reading local conversations…" : "", msg.error].filter(Boolean).join("\n");
    if (msg.warnings.length > 1) {
      const warnings = element("details");
      warnings.append(element("summary", "", "Source notices · " + msg.warnings.length),
        element("p", "", msg.warnings.join("\n")));
      notice.append(warnings);
    } else if (msg.warnings.length) notice.append(element("p", "", msg.warnings[0]));
    layout.hidden = heading.hidden = msg.sources.length === 0;
    title.textContent = msg.sources[0]?.title || msg.sources[0]?.key || "";
    app.setAttribute("aria-busy", String(msg.busy));
    if (changedState) {
      renderProgress();
      renderSources();
      renderEntries();
    }
  });
  api.postMessage({ type: "ready" });
})();
