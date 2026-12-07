import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const file = new URL("../src/main.ts", import.meta.url);
const source = fs.readFileSync(file, "utf8");
const tree = ts.createSourceFile(file.pathname, source, ts.ScriptTarget.Latest, true);
function load(names, dependencies) {
  const functions = tree.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text));
  assert.equal(functions.length, names.length);
  const javascript = ts.transpileModule(functions.map((node) => node.getText(tree)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const context = vm.createContext(dependencies);
  vm.runInContext(javascript, context);
  return context;
}
function startup(overrides = {}) {
  const events = [];
  const state = { restoring: false, workspace: null };
  const context = load(["initializeAppStartup", "applyOpenRequest", "drainOpenRequests"], {
    state, openRequestsReady: false, SESSION_KEY: "session",
    invoke: async (name) => {
      if (name === "startup_args") return { files: ["missing.txt", "current.txt"], directories: [] };
      if (name === "load_session") return JSON.stringify({ draftDocuments: [{ text: "unsaved" }] });
      if (name === "take_open_requests") return [{ files: ["queued.txt"], directories: [] }];
      throw new Error(`Unexpected command: ${name}`);
    },
    localStorage: { getItem: () => null, removeItem: () => events.push("migrated") },
    log: (message) => events.push(message), applySessionSnapshotSettings() {},
    closeMenus() {}, closeSettingsPage() {}, renderAll() {}, requestEditorLayout() {}, discardCleanPlaceholder() {},
    openWorkspacePath: async () => {},
    openPath: async (path) => {
      if (path === "missing.txt") throw new Error("file not found");
      events.push(`open:${path}`);
    },
    restoreSessionSnapshot: async (snapshot, options) => {
      events.push(`restore:${snapshot.draftDocuments[0].text}:${options.preserveActiveDocument}`);
    },
    markAppReady: () => events.push("shown"), scheduleSessionSave: () => events.push("save-scheduled"),
    saveSession: async () => events.push("saved"), syncSystemIntegrationPreferences: async () => {},
    ...overrides,
  });
  return { context, events, state };
}

test("a failed startup file does not skip the remaining files, drafts or queued requests", async () => {
  const { context, events, state } = startup();
  await context.initializeAppStartup();
  assert.ok(events.some((event) => event.includes("missing.txt") && event.includes("file not found")));
  assert.ok(events.includes("open:current.txt"));
  assert.ok(events.includes("restore:unsaved:true"));
  assert.ok(events.includes("open:queued.txt"));
  assert.equal(context.openRequestsReady, true);
  assert.equal(state.restoring, false);
});

test("when every startup file fails the old active document can still be restored", async () => {
  const { context, events } = startup({ openPath: async () => { throw new Error("permission denied"); } });
  await context.initializeAppStartup();
  assert.ok(events.includes("restore:unsaved:false"));
  assert.equal(context.openRequestsReady, true);
});

test("the primary document is shown before slow session restoration and saves stay suspended", async () => {
  let completeRestore;
  const { context, events, state } = startup({
    restoreSessionSnapshot: () => new Promise((resolve) => { completeRestore = resolve; }),
  });
  const operation = context.initializeAppStartup();
  await new Promise(setImmediate);
  assert.ok(events.includes("shown"));
  assert.equal(state.restoring, true);
  assert.equal(context.openRequestsReady, false);
  assert.ok(!events.includes("open:queued.txt"));
  completeRestore();
  await operation;
  assert.equal(state.restoring, false);
  assert.equal(context.openRequestsReady, true);
  assert.ok(events.includes("open:queued.txt"));
});

function clipboard(overrides = {}) {
  const model = {};
  const calls = [];
  const context = load(["runMonacoClipboard", "runClipboardAction", "pastePlainText"], {
    activeDocument: () => ({ readOnly: false }), editorBusyDepth: 0,
    isMarkdownWysiwygActive: () => false, markdownEditor: null,
    editor: { getModel: () => model, focus() {}, getId: () => "editor", getOption: (option) => option !== 169, trigger: (...args) => calls.push(args) },
    navigator: { clipboard: { readText: async () => "A\nB" } },
    document: { execCommand: (kind) => { calls.push([kind]); return true; } },
    InMemoryClipboardMetadataManager: { INSTANCE: { get: () => ({ multicursorText: ["A", "B"] }) } },
    monaco: { editor: { EditorOption: { emptySelectionClipboard: 45, effectiveEditContext: 169 } } },
    NativeEditContextRegistry: { get: () => ({ onWillCopy() {} }) },
    log: (message) => calls.push(["error", message]),
    ...overrides,
  });
  return { context, calls, model };
}

test("copy and cut use Monaco's native clipboard handlers for all selections", async () => {
  const { context, calls } = clipboard();
  await context.runClipboardAction("copy");
  await context.runClipboardAction("cut");
  assert.deepEqual(calls, [["copy"], ["cut"]]);
});

test("paste retains multicursor metadata and uses Monaco's paste operation", async () => {
  const { context, calls } = clipboard();
  await context.runClipboardAction("paste");
  assert.equal(calls[0][1], "paste");
  assert.deepEqual(Array.from(calls[0][2].multicursorText), ["A", "B"]);
  assert.equal(calls[0][2].text, "A\nB");
});

test("EditContext cut copies successfully before invoking Monaco's delete operation", async () => {
  const { context, calls } = clipboard();
  context.editor.getOption = () => true;
  await context.runClipboardAction("cut");
  assert.equal(calls[0][0], "copy");
  assert.equal(calls[1][1], "cut");
});

test("line copy metadata is retained by regular paste but removed by plain paste", async () => {
  const { context, calls } = clipboard({
    InMemoryClipboardMetadataManager: { INSTANCE: { get: () => ({ isFromEmptySelection: true }) } },
  });
  await context.runClipboardAction("paste");
  await context.pastePlainText();
  assert.equal(calls[0][2].pasteOnNewLine, true);
  assert.equal(calls[1][2].pasteOnNewLine, false);
});

test("clipboard permission delays cannot paste into a different document", async () => {
  let resolveRead;
  const { context, calls } = clipboard({ navigator: { clipboard: { readText: () => new Promise((resolve) => { resolveRead = resolve; }) } } });
  const operation = context.runClipboardAction("paste");
  context.editor.getModel = () => ({});
  resolveRead("secret");
  await operation;
  assert.equal(calls.length, 0);
});

test("read-only and busy documents do not receive clipboard edits", async () => {
  const { context, calls } = clipboard({ activeDocument: () => ({ readOnly: true }) });
  await context.runClipboardAction("cut");
  await context.runClipboardAction("paste");
  await context.pastePlainText();
  assert.equal(calls.length, 0);
  context.activeDocument = () => ({ readOnly: false });
  context.editorBusyDepth = 1;
  await context.runClipboardAction("paste");
  assert.equal(calls.length, 0);
});

test("clipboard rejection is observable instead of silently reported as success", async () => {
  const { context, calls } = clipboard({ document: { execCommand: () => false } });
  await context.runClipboardAction("cut");
  assert.equal(calls[0][0], "error");
  assert.match(calls[0][1], /cut/);
});

function tabDrag() {
  const listeners = new Map(), frames = new Map(), timers = new Map();
  let frameId = 0, timerId = 0;
  const classes = () => {
    const values = new Set();
    return { add: (...names) => names.forEach((n) => values.add(n)), remove: (...names) => names.forEach((n) => values.delete(n)), contains: (n) => values.has(n) };
  };
  const tabs = { scrollLeft: 0, getBoundingClientRect: () => ({ left: 0, right: 200 }), querySelectorAll: () => elements };
  const elements = [0, 1].map((index) => ({
    style: {}, classList: classes(), offsetWidth: 100,
    getBoundingClientRect: () => ({ left: index * 104, right: index * 104 + 100, width: 100 }),
  }));
  const state = { documents: [{ id: 1 }, { id: 2 }] };
  const bodyClasses = classes();
  const raf = (callback) => { frames.set(++frameId, callback); return frameId; };
  const cancel = (id) => frames.delete(id);
  const context = load(["handleTabPointerDown"], {
    state, tabDragCleanup: null, ignoreTabClickUntil: 0, renderedTabsSignature: "",
    $: () => tabs, document: { body: { classList: bodyClasses } },
    requestAnimationFrame: raf, cancelAnimationFrame: cancel,
    clearTimeout: (id) => timers.delete(id),
    window: {
      requestAnimationFrame: raf, cancelAnimationFrame: cancel,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name) => listeners.delete(name),
      setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id) => timers.delete(id),
    },
    scheduleTabScrollStateUpdate() {}, renderTabs() {}, activateDocument() {}, scheduleSessionSave() {},
  });
  const start = () => context.handleTabPointerDown(1, elements[0], { button: 0, target: { closest: () => null }, clientX: 50, clientY: 10, pointerId: 1 });
  const move = () => listeners.get("pointermove")({ clientX: 195, clientY: 10, pointerId: 1 });
  const tick = () => {
    const entry = frames.entries().next().value;
    if (!entry) return false;
    frames.delete(entry[0]); entry[1](); return true;
  };
  const settle = () => { for (const [id, fn] of timers) { timers.delete(id); fn(); } };
  return { context, listeners, frames, timers, state, tabs, elements, bodyClasses, start, move, tick, settle };
}

test("stationary tab dragging continues scrolling across animation frames and Escape cancels it", () => {
  const drag = tabDrag();
  drag.start(); drag.move();
  for (let i = 0; i < 5; i++) assert.equal(drag.tick(), true);
  assert.ok(drag.tabs.scrollLeft > 14);
  drag.listeners.get("keydown")({ key: "Escape", preventDefault() {} });
  drag.settle();
  assert.deepEqual(drag.state.documents.map((doc) => doc.id), [1, 2]);
  assert.equal(drag.frames.size, 0);
  assert.equal(drag.context.tabDragCleanup, null);
  assert.equal(drag.bodyClasses.contains("tab-reordering"), false);
  assert.ok(drag.elements.every((el) => !el.classList.contains("tab-settling") && !el.style.transform));
});

test("a new drag cancels a previous pending landing without applying its stale reorder", () => {
  const drag = tabDrag();
  drag.start(); drag.move();
  drag.listeners.get("pointerup")({ pointerId: 1 });
  assert.equal(drag.timers.size, 1);
  drag.start();
  assert.equal(drag.timers.size, 0);
  drag.listeners.get("pointercancel")({ pointerId: 1 });
  drag.settle();
  assert.deepEqual(drag.state.documents.map((doc) => doc.id), [1, 2]);
});

test("Markdown table tools follow the header only while they fit inside the editor", () => {
  const source = fs.readFileSync(new URL("../src/markdownEditor.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("markdownEditor.ts", source, ts.ScriptTarget.Latest, true);
  const toolbar = tree.statements.find((node) => ts.isClassDeclaration(node) && node.name?.text === "EditorTableToolbar");
  const code = ts.transpileModule(toolbar.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let update;
  const Toolbar = vm.runInNewContext(`${code}; EditorTableToolbar`, {
    TableColumnToolbar: class { hide() {} },
    autoUpdate: (_, __, callback) => {
      update = callback;
      update();
      return () => { update = null; };
    },
  });
  const tools = new Toolbar();
  const pane = { left: 100, top: 116, bottom: 610 };
  const table = { left: 140, right: 760, top: 272 };
  tools.muya = { domNode: { clientWidth: 700, getBoundingClientRect: () => pane }, eventCenter: { emit() {} } };
  tools.floatBox = { style: {} };
  tools.container = { style: {}, offsetHeight: 22 };
  tools.show({ getBoundingClientRect: () => table });
  const style = tools.floatBox.style;
  assert.equal(style.visibility, "visible");
  assert.equal(style.top, "248px");
  for (const top of [130, 80, -500, 620]) {
    table.top = top;
    update();
    assert.equal(style.visibility, "hidden");
    assert.equal(tools.capturesContentKeydown, false);
  }
  table.top = 150;
  tools.muya.domNode.clientWidth = 450;
  update();
  assert.equal(style.visibility, "visible");
  assert.equal(tools.container.style.width, "410px");
  pane.top = 156;
  update();
  assert.equal(style.visibility, "hidden");
  tools.hide();
  assert.equal(update, null);
});

function markdownViewBridge() {
  const markdownSource = fs.readFileSync(new URL("../src/markdownEditor.ts", import.meta.url), "utf8");
  const markdownTree = ts.createSourceFile("markdownEditor.ts", markdownSource, ts.ScriptTarget.Latest, true);
  const bridge = markdownTree.statements.find((node) => ts.isClassDeclaration(node) && node.name?.text === "MarkdownEditorBridge");
  const methods = bridge.members.filter((node) => ["saveViewState", "restoreViewState"].includes(node.name?.getText(markdownTree)));
  assert.equal(methods.length, 2);
  const javascript = ts.transpileModule(`class ViewBridge { ${methods.map((node) => node.getText(markdownTree)).join("\n")} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return vm.runInNewContext(`${javascript}; ViewBridge.prototype`);
}

test("Markdown tab snapshots keep scroll positions and selection coordinates without retaining live blocks", () => {
  const prototype = markdownViewBridge();
  const anchorBlock = { path: [8, "children", 0], text: "paragraph", domNode: {} };
  const focusBlock = { path: [10, "children", 0], text: "other paragraph", domNode: {} };
  const root = { scrollTop: 3200, scrollLeft: 12 };
  const saved = prototype.saveViewState.call({ root, muya: {
    getSelection: () => ({ anchor: { block: anchorBlock, path: anchorBlock.path, offset: 3 }, focus: { block: focusBlock, path: focusBlock.path, offset: 7 } }),
    editor: { selection: {} },
  } });
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), {
    scrollTop: 3200, scrollLeft: 12,
    selection: { anchorPath: [8, "children", 0], anchor: { offset: 3 }, focusPath: [10, "children", 0], focus: { offset: 7 } },
  });
  anchorBlock.path[0] = 99;
  assert.equal(saved.selection.anchorPath[0], 8);
  let restored;
  const newAnchor = { path: [8, "children", 0], text: "paragraph", isContent: () => true };
  const newFocus = { path: [10, "children", 0], text: "other paragraph", isContent: () => true };
  prototype.restoreViewState.call({ root, muya: { editor: {
    scrollPage: { queryBlock: (path) => path.shift() === 8 ? newAnchor : newFocus },
    selection: { setSelection: (...selection) => { restored = selection; root.scrollTop = 9000; } },
  } } }, saved);
  assert.equal(restored[0].block, newAnchor);
  assert.equal(restored[1].block, newFocus);
  assert.equal(root.scrollTop, 3200);
  assert.equal(root.scrollLeft, 12);
  assert.equal(saved.selection.anchorPath[0], 8);
});

test("Markdown view snapshots keep a blurred caret and restore reading positions without a selection", () => {
  const prototype = markdownViewBridge();
  const root = { scrollTop: 1800, scrollLeft: 0 };
  const saved = prototype.saveViewState.call({ root, muya: {
    getSelection: () => null,
    editor: { selection: { anchorBlock: {}, anchorPath: [2], anchor: { offset: 4 }, focusBlock: {}, focusPath: [2], focus: { offset: 4 } } },
  } });
  assert.equal(saved.selection.anchor.offset, 4);
  prototype.restoreViewState.call({ root, muya: { editor: { scrollPage: { queryBlock: () => null } } } }, saved);
  assert.equal(root.scrollTop, 1800);
  const noSelection = prototype.saveViewState.call({ root, muya: { getSelection: () => null, editor: { selection: {} } } });
  assert.equal(noSelection.selection, undefined);
});

test("disposing and rebuilding a Markdown tab restores its own view once after content synchronization", () => {
  const events = [];
  const saved = { scrollTop: 3200, scrollLeft: 0 };
  const doc = { id: 1 };
  const old = { documentId: 1, bridge: { saveViewState: () => { events.push("save"); return saved; }, destroy: () => events.push("destroy") }, pane: { remove() {} } };
  const cache = new Map([[1, old]]);
  const context = load(["disposeMarkdownEditor", "activateMarkdownEditor"], {
    state: { documents: [doc], darkMode: false, fontSize: 14 },
    markdownEditorCache: cache, markdownEditor: old.bridge, markdownEditorDocumentId: 1,
    markdownImageObserver: null, markdownImageRefreshFrame: 0,
    window: { cancelAnimationFrame() {} }, resolveEditorFontStack: () => "monospace",
    performance: { now: () => 1 }, observeMarkdownImages() {},
    syncMarkdownEditorFromModel: () => events.push("sync"),
  });
  context.disposeMarkdownEditor(1);
  assert.deepEqual(events, ["save", "destroy"]);
  assert.equal(doc.markdownViewState, saved);
  assert.equal(cache.size, 0);
  const entry = { documentId: 1, pane: { style: {}, setAttribute() {} }, bridge: {
    root: {}, updateAppearance() {}, hideFloatTools() {},
    restoreViewState: (snapshot) => { assert.equal(snapshot, saved); events.push("restore"); },
  } };
  cache.set(1, entry);
  context.activateMarkdownEditor(entry, doc, true);
  context.activateMarkdownEditor(entry, doc);
  assert.deepEqual(events, ["save", "destroy", "sync", "restore", "sync"]);
});

test("a loading Markdown tab displays its own source instead of the previously viewed document", () => {
  const doc = { id: 1, model: {}, readOnly: false };
  let model = {};
  const elements = new Map();
  const context = load(["renderMarkdownSurface"], {
    activeDocument: () => doc, isMarkdownLikeDocument: () => true,
    state: { markdownEditMode: "wysiwyg", restoring: false }, editor: { getModel: () => model },
    markdownEditorCache: new Map(), markdownEditorDocumentId: 0, markdownEditor: null,
    disposeInactiveMarkdownEditors() {}, ensureMarkdownEditor() {},
    attachEditorModel: (document) => { model = document.model; },
    $: (id) => {
      if (!elements.has(id)) elements.set(id, { style: {}, setAttribute() {}, parentElement: { classList: { toggle() {} } } });
      return elements.get(id);
    },
    renderMarkdownPreview() {}, requestEditorLayout() {},
  });
  context.renderMarkdownSurface();
  assert.equal(model, doc.model);
});

test("IME composition cancels stale find timers and searches once after commit", () => {
  const input = new EventTarget();
  let pending;
  const queries = [];
  const context = load(["bindCurrentFindInput", "scheduleCurrentFind"], {
    currentFindTimer: 0,
    window: {
      setTimeout(fn) { pending = fn; return 1; },
      clearTimeout() { pending = undefined; },
    },
    document: { activeElement: input },
    $: id => id === "currentFindInput" ? input : { classList: { contains: () => false } },
    syncCurrentFindControls() {},
    findCurrent() { queries.push(input.value); },
  });
  input.focus = () => {};
  context.bindCurrentFindInput(input);
  input.value = "a";
  input.dispatchEvent(new Event("input"));
  assert.ok(pending);
  input.dispatchEvent(new Event("compositionstart"));
  for (const value of ["an", "ani"]) {
    input.value = value;
    input.dispatchEvent(Object.assign(new Event("input"), { isComposing: true }));
    assert.equal(pending, undefined);
  }
  input.value = "a你";
  input.dispatchEvent(new Event("compositionend"));
  assert.ok(pending);
  input.dispatchEvent(new Event("input"));
  pending();
  assert.deepEqual(queries, ["a你"]);
});

test("tray actions keep edits in memory and explicit quit respects cancellation", async () => {
  const events = [];
  let allow = false;
  const context = load(["requestWindowAction"], {
    state: { minimizeToTray: true }, windowCloseConfirmed: false, windowActionPending: false,
    invoke: async command => events.push(command),
    confirmCloseAll: async () => { events.push("prompt"); return allow; },
    flushSessionBeforeClose: async () => events.push("flush"),
    appWindow: { close: async () => events.push("close"), minimize: async () => events.push("minimize") },
  });
  await context.requestWindowAction("minimize");
  await context.requestWindowAction("close");
  await context.requestWindowAction("quit");
  assert.deepEqual(events, ["hide_to_tray", "hide_to_tray", "prompt"]);
  allow = true;
  context.state.minimizeToTray = false;
  await context.requestWindowAction("minimize");
  context.state.minimizeToTray = true;
  await Promise.all([context.requestWindowAction("quit"), context.requestWindowAction("close")]);
  assert.deepEqual(events.slice(3), ["minimize", "prompt", "flush", "close"]);
});

test("tray creation failure keeps the window open unless the user chooses the taskbar", async () => {
  let confirmed = false;
  let minimized = 0;
  const context = load(["requestWindowAction", "integrationErrorMessage"], {
    state: { minimizeToTray: true }, windowCloseConfirmed: false, windowActionPending: false,
    invoke: async () => { throw new Error("tray unavailable"); },
    log() {},
    askConfirm: async ({ body }) => { assert.match(body, /tray unavailable/); return confirmed; },
    appWindow: { minimize: async () => minimized++ },
  });
  await context.requestWindowAction("close");
  assert.equal(minimized, 0);
  confirmed = true;
  await context.requestWindowAction("minimize");
  assert.equal(minimized, 1);
});
