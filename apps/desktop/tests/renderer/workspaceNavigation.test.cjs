const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Run the actual workspace hook's state/effects without DOM or Monaco. Tests
// control promise completion order and flush renders at user/event boundaries.
function hookRuntime() {
  const slots = [];
  let index = 0;
  let dirty = true;
  let value;
  let hook;
  const effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const slot = create => slots[index] ?? (slots[index] = create());
  const react = {
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      index++;
      state.set ??= next => { state.value = typeof next === "function" ? next(state.value) : next; dirty = true; };
      return [state.value, state.set];
    },
    useRef(initial) { const ref = slot(() => ({ current: initial })); index++; return ref; },
    useCallback(callback, deps) {
      const state = slot(() => ({})); index++;
      if (!same(state.deps, deps)) { state.callback = callback; state.deps = deps; }
      return state.callback;
    },
    useEffect(effect, deps) {
      const state = slot(() => ({})); index++;
      if (!same(state.deps, deps)) {
        state.deps = deps;
        effects.push(() => { state.cleanup?.(); state.cleanup = effect(); });
      }
    },
  };
  return {
    react,
    setHook: next => { hook = next; },
    flush() {
      let iterations = 0;
      while (dirty || effects.length) {
        if (++iterations > 100) throw new Error("Hook did not settle");
        if (dirty) { dirty = false; index = 0; value = hook(); }
        effects.splice(0).forEach(effect => effect());
      }
      return value;
    },
    dispose: () => slots.forEach(state => state.cleanup?.()),
  };
}

function load(relative, dependencies, ui, storage) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src", relative), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exported = {};
  new Function("exports", "require", "window", "localStorage", code)(exported, name => {
    assert.ok(name in dependencies, `Unexpected import: ${name}`);
    return dependencies[name];
  }, ui, storage);
  return exported;
}

async function fixture(t, restoredId, preferences = []) {
  const runtime = hookRuntime();
  t.after(() => runtime.dispose());
  const graph = { methods: Object.fromEntries(["A", "B", "C", "D", "E"].map(id => [id, {
    id, name: id, arguments: "()", display_name: `Sample.${id}()`, fully_qualified_name: `Sample.${id}()`,
  }])), edges: [
    { source: "A", target: "B", kind: "calls" }, { source: "A", target: "C", kind: "calls" },
    { source: "B", target: "D", kind: "calls" }, { source: "C", target: "E", kind: "calls" },
  ] };
  const roots = id => ({ project_id: id, source_path: `/sample/${id}.csproj`,
    graph: { methods: { A: graph.methods.A }, edges: [] }, revision: "v1", status: "ready", error: null });
  const handlers = {
    focus: async (_project, id) => { if (!graph.methods[id]) throw new Error(`method not found: ${id}`); return graph; },
    source: async (_project, id) => ({ code: `void ${id}() {}`, start_line: 1, version: "v1" }),
    roots: async id => roots(id),
  };
  const listeners = new Map();
  const requests = [];
  const activeProjects = [];
  const ui = { confirm: () => true, alert: () => {} };
  const values = new Map([...(restoredId ? [["unknotcode:lastSelected:p", restoredId]] : []), ...preferences]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const gitCalls = [];
  const backend = {
    getGitContext: async () => ({ root: "/sample", branch: "main", head: "head", branches: [], operation: null }),
    setDiff: async (project, request) => { gitCalls.push(["diff", project, request]); },
    checkoutBranch: async (project, ref) => { gitCalls.push(["checkout", project, ref]); },
    getDiffGraph: async () => handlers.diff,
    getMethodDiffSource: (...args) => handlers.diffSource ? handlers.diffSource(...args) : Promise.resolve({ comparison_id: args[1], baseline_sha: "sha", change: "removed", original: { code: `historical ${args[2]}`, start_line: 1, version: "base" }, modified: null }),
    getBaselineSource: async (_project, _comparison, id) => ({ code: `historical ${id}`, start_line: 1, version: "base" }),
    onRepositoryStatus: fn => { listeners.set("repository", fn); return () => listeners.delete("repository"); },
    onDiffStatus: fn => { listeners.set("diff", fn); return () => listeners.delete("diff"); },
    listProjects: async () => ["p", "q"].map(id => ({ id, path: `/sample/${id}.csproj` })),
    setActiveProject: async id => { activeProjects.push(id); },
    onLoadProgress: fn => { listeners.set("progress", fn); return () => listeners.delete("progress"); },
    onIndexStatus: fn => { listeners.set("status", fn); return () => listeners.delete("status"); },
    loadProject: async id => roots(id),
    closeProject: async () => {},
    getFocusGraph: (project, id) => { requests.push({ project, id }); return handlers.focus(project, id); },
    getMethodSource: (project, id) => handlers.source(project, id),
    getRoots: id => handlers.roots(id),
  };
  const { EditorDrafts } = load("workspace/editorDrafts.ts", {}, ui, storage);
  const breadcrumbs = load("workspace/breadcrumbs.ts", {}, ui, storage);
  const { useWorkspace } = load("workspace/useWorkspace.ts", {
    react: runtime.react, "../api/client": { backend }, "./editorDrafts": { EditorDrafts }, "./breadcrumbs": breadcrumbs,
  }, ui, storage);
  runtime.setHook(useWorkspace);
  runtime.flush(); await tick(); runtime.flush();
  const workspace = () => runtime.flush();
  const open = async (project = "p") => { await workspace().openRecent(project); await tick(); workspace(); };
  const select = async (id, intent = { kind: "traverse" }, project = "p") => {
    const pending = workspace().select(project, id, intent);
    workspace();
    const result = await pending;
    await tick(); workspace();
    return result;
  };
  const tab = (project = "p") => workspace().tabs.find(tab => tab.id === project);
  const trail = (project = "p") => tab(project).breadcrumbs.map(crumb => crumb.id);
  const status = async update => { listeners.get("status")(update); workspace(); await tick(); workspace(); };
  await open();
  return { workspace, open, select, tab, trail, status, handlers, ui, storage, requests, graph, listeners, gitCalls, activeProjects };
}

test("workspace trails survive tab switches, reset on lookups, and seed on reopen", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.trail(), []);
  for (const id of ["A", "B", "D"]) assert.equal(await f.select(id), true);
  assert.deepEqual(f.trail(), ["A", "B", "D"]);
  await f.select("B", { kind: "breadcrumb", index: 1 });
  assert.deepEqual(f.trail(), ["A", "B"]);
  await f.select("C"); await f.select("C");
  assert.deepEqual(f.trail(), ["A", "B", "C"]);
  await f.open("q"); await f.select("E", { kind: "lookup" }, "q");
  f.workspace().setActiveTab("p");
  assert.deepEqual(f.trail(), ["A", "B", "C"]);
  assert.deepEqual(f.trail("q"), ["E"]);
  await f.open("p"); // Opening an already-open project preserves its trail.
  assert.deepEqual(f.trail(), ["A", "B", "C"]);
  await f.select("D", { kind: "lookup" });
  assert.deepEqual(f.trail(), ["D"]);
  f.workspace().closeTab("p");
  assert.equal(f.tab(), undefined);
  await f.open("p");
  assert.deepEqual(f.trail(), ["D"]);
  await f.select(null);
  assert.deepEqual(f.trail(), []);
  assert.equal(f.tab().focusRequest, null);
});

test("restored selection begins a single-node trail", async t => {
  const f = await fixture(t, "D");
  assert.deepEqual(f.trail(), ["D"]);
  assert.equal(f.tab().focusRequest.id, "D");
});

test("cancelled unsaved-edit navigation changes neither history nor focus", async t => {
  const f = await fixture(t);
  await f.select("A");
  f.workspace().changeDraft("p", "A", "unsaved");
  const previousFocus = f.tab().focusRequest;
  f.ui.confirm = () => false;
  assert.equal(await f.select("B"), false);
  assert.deepEqual(f.trail(), ["A"]);
  assert.equal(f.tab().selectedId, "A");
  assert.equal(f.tab().focusRequest, previousFocus);
  assert.equal(f.tab().draft, "unsaved");
  assert.deepEqual(f.requests.map(request => request.id), ["A"]);
});

test("superseded requests cannot append breadcrumbs, recenter, or overwrite stored selection", async t => {
  const f = await fixture(t);
  await f.select("A");
  const old = deferred();
  f.handlers.focus = async (_project, id) => id === "B" ? old.promise : f.graph;
  const pending = f.workspace().select("p", "B", { kind: "traverse" });
  const previousFocus = f.tab().focusRequest;
  assert.deepEqual(f.trail(), ["A"]);
  await f.select("D");
  const latestFocus = f.tab().focusRequest;
  assert.notEqual(latestFocus, previousFocus);
  old.resolve(f.graph);
  assert.equal(await pending, false);
  assert.deepEqual(f.trail(), ["A", "D"]);
  assert.equal(f.tab().focusRequest, latestFocus);
  assert.equal(f.storage.getItem("unknotcode:lastSelected:p"), "D");
});

test("source-read errors still commit valid graph navigation", async t => {
  const f = await fixture(t);
  await f.select("A");
  f.handlers.source = async () => { throw new Error("Source is newer than the graph"); };
  assert.equal(await f.select("B"), true);
  assert.deepEqual(f.trail(), ["A", "B"]);
  assert.equal(f.tab().focusRequest.id, "B");
  assert.match(f.tab().error, /Source is newer/);
});

test("refresh preserves history and completes a navigation overtaken by indexing", async t => {
  const f = await fixture(t);
  await f.select("A");
  const old = deferred(); let requests = 0;
  const revised = { ...f.graph, methods: { ...f.graph.methods, B: { ...f.graph.methods.B, arguments: "(int)", display_name: "Sample.B(int)" } } };
  f.handlers.focus = async () => ++requests === 1 ? old.promise : revised;
  const pending = f.workspace().select("p", "B", { kind: "traverse" });
  f.workspace();
  await f.status({ project_id: "p", status: "ready", revision: "v2" });
  assert.deepEqual(f.trail(), ["A", "B"]);
  assert.equal(f.tab().breadcrumbs[1].displayName, "B");
  const latestFocus = f.tab().focusRequest;
  old.resolve(f.graph); assert.equal(await pending, false);
  await f.status({ project_id: "p", status: "ready", revision: "v3" });
  assert.deepEqual(f.trail(), ["A", "B"]);
  assert.equal(f.tab().focusRequest, latestFocus);
  f.workspace().reloadSource("p", "B");
  await tick();
  assert.deepEqual(f.trail(), ["A", "B"]);
});

test("missing historical methods fall back to roots without committing their navigation", async t => {
  const f = await fixture(t);
  for (const id of ["A", "B", "D"]) await f.select(id);
  f.handlers.focus = async () => { throw new Error("method not found: B"); };
  assert.equal(await f.select("B", { kind: "breadcrumb", index: 1 }), false);
  assert.deepEqual(f.trail(), []);
  assert.equal(f.tab().selectedId, null);
  assert.equal(f.tab().focusRequest, null);
  assert.match(f.tab().error, /method not found/);
});

test("closed tabs cannot be recreated by late focus responses", async t => {
  const f = await fixture(t);
  await f.select("A");
  const old = deferred();
  f.handlers.focus = async () => old.promise;
  const pending = f.workspace().select("p", "B", { kind: "traverse" });
  f.workspace().closeTab("p");
  old.resolve(f.graph);
  assert.equal(await pending, false);
  assert.equal(f.tab(), undefined);
});

test("transient focus/root failures retain the completed trail and focus", async t => {
  const f = await fixture(t);
  await f.select("A");
  const previousFocus = f.tab().focusRequest;
  const previousSource = f.tab().source;
  f.handlers.focus = async () => { throw new Error("database unavailable"); };
  f.handlers.roots = async () => { throw new Error("database unavailable"); };
  assert.equal(await f.select("B"), false);
  assert.deepEqual(f.trail(), ["A"]);
  assert.equal(f.tab().focusRequest, previousFocus);
  assert.equal(f.tab().selectedId, "A");
  assert.equal(f.tab().source, previousSource);
  assert.equal(await f.select(null), false);
  assert.deepEqual(f.trail(), ["A"]);
  assert.equal(f.tab().focusRequest, previousFocus);
  assert.equal(f.tab().selectedId, "A");
});

test("stale breadcrumb indices are rejected before fetching or moving focus", async t => {
  const f = await fixture(t);
  await f.select("A"); await f.select("B");
  const previousFocus = f.tab().focusRequest;
  const count = f.requests.length;
  assert.equal(await f.select("A", { kind: "breadcrumb", index: 1 }), false);
  assert.equal(f.requests.length, count);
  assert.deepEqual(f.trail(), ["A", "B"]);
  assert.equal(f.tab().focusRequest, previousFocus);
});


test("diff selections retain the overview, use historical source, and clear ghosts on exit", async t => {
  const f = await fixture(t);
  f.workspace().setView("p", "diff-uncommitted"); f.workspace();
  const id = "baseline:base:Old";
  const graph = { methods: { ...f.graph.methods, [id]: { ...f.graph.methods.B, id, name: "Old" } }, edges: [...f.graph.edges, { source: "A", target: id, kind: "calls" }] };
  const result = { graph, comparison_id: "comparison", revision: "v1", baseline_sha: "sha", node_changes: { [id]: "removed" }, edge_changes: {}, affected_ids: ["A"], counts: { added: 0, modified: 0, removed: 1 } };
  f.handlers.diff = result;
  f.listeners.get("diff")({ project_id: "p", status: "ready", result });
  f.workspace(); await tick(); f.workspace();
  assert.equal(await f.select(id), true);
  assert.equal(f.tab().source.code, `historical ${id}`);
  assert.ok(f.tab().loaded.graph.methods.A);
  assert.ok(f.tab().loaded.graph.methods.E);
  assert.equal(f.requests.some(r => r.id === id), false, "ghosts never go to the live focus API");
  f.workspace().setView("p", "default"); f.workspace(); await tick(); f.workspace();
  assert.equal(f.tab().selectedId, null); assert.deepEqual(f.trail(), []);
  assert.equal(f.tab().source, null);
  f.workspace().setView("p", "diff-uncommitted"); f.workspace();
  await f.select(id); await f.select("A");
  assert.deepEqual(f.trail(), [id, "A"]);
  f.workspace().setView("p", "default"); f.workspace(); await tick(); f.workspace();
  assert.equal(f.tab().selectedId, "A"); assert.deepEqual(f.trail(), ["A"]);
});
test("comparison targets never checkout and are retained across tab switches", async t => {
  const f = await fixture(t);
  f.workspace().setTarget("p", "refs/heads/main"); f.workspace();
  assert.equal(f.gitCalls.length, 0);
  f.workspace().setView("p", "diff-branch"); f.workspace();
  assert.deepEqual(f.gitCalls[0], ["diff", "p", { mode: "branch", target_ref: "refs/heads/main" }]);
  await f.open("q"); f.workspace().setActiveTab("p"); f.workspace();
  assert.equal(f.tab().targetRef, "refs/heads/main"); assert.equal(f.tab().view, "diff-branch");
  assert.equal(f.gitCalls.some(call => call[0] === "checkout"), false);
});
test("repository transitions reject stale source navigation and preserve Git controls", async t => {
  const f = await fixture(t); await f.select("A");
  f.listeners.get("repository")({ project_id: "p", context: f.tab().git, switching: true, refreshing: false }); f.workspace();
  assert.equal(f.tab().source, null); assert.equal(f.tab().selectedId, null);
  assert.equal(await f.select("B"), false);
  assert.ok(f.tab().git);
  f.listeners.get("repository")({ project_id: "p", context: { ...f.tab().git, branch: "other" }, switching: false, refreshing: false, unavailable: "Project unavailable on this branch" }); f.workspace();
  assert.equal(f.tab().git.branch, "other"); assert.equal(await f.select("B"), false);
});

test("switching views completes an in-flight selection before showing execution flow", async t => {
  const f = await fixture(t);
  const oldGraph = deferred(); const oldSource = deferred();
  let graphs = 0; let sources = 0;
  f.handlers.focus = () => ++graphs === 1 ? oldGraph.promise : Promise.resolve(f.graph);
  f.handlers.source = () => ++sources === 1 ? oldSource.promise : Promise.resolve({ code: "void B() { Current(); }", start_line: 1, version: "v2" });
  const pending = f.workspace().select("p", "B", { kind: "traverse" });
  f.workspace();
  assert.equal(f.tab().selectedId, "B"); assert.deepEqual(f.trail(), []);
  f.workspace().setView("p", "execution"); f.workspace(); await tick(); f.workspace();
  assert.equal(f.tab().view, "execution");
  assert.deepEqual(f.trail(), ["B"]);
  assert.equal(f.tab().source.code, "void B() { Current(); }");
  oldGraph.resolve(f.graph); oldSource.resolve({ code: "outdated", start_line: 1, version: "v1" });
  assert.equal(await pending, false);
  assert.equal(f.tab().source.version, "v2");
});

test("current-code warnings stay separate from historical warnings and clear only on completed revisions", async t => {
  const f = await fixture(t);
  const warning = { code: "NU1903", message: "Current package warning", file_path: "/sample/p.csproj" };
  await f.status({ project_id: "p", status: "ready", revision: "v2", warnings: [warning] });
  assert.deepEqual(f.tab().loaded.warnings, [warning]);
  await f.open("q"); f.workspace().setActiveTab("p"); f.workspace();
  assert.deepEqual(f.tab().loaded.warnings, [warning]);
  assert.equal(f.tab("q").loaded.warnings, undefined);
  await f.status({ project_id: "p", status: "indexing" });
  assert.deepEqual(f.tab().loaded.warnings, [warning]);
  await f.status({ project_id: "p", status: "error", error: "Dependency missing" });
  assert.deepEqual(f.tab().loaded.warnings, [warning]);
  f.workspace().setView("p", "diff-uncommitted"); f.workspace();
  const historical = { ...warning, message: "Historical warning" };
  const result = { graph: f.graph, comparison_id: "warnings", revision: "v2", warnings: [historical], node_changes: {}, counts: { added: 0, modified: 0, removed: 0 } };
  f.handlers.diff = result;
  f.listeners.get("diff")({ project_id: "p", status: "ready", result }); f.workspace(); await tick(); f.workspace();
  assert.deepEqual(f.tab().loaded.warnings, [warning]);
  assert.deepEqual(f.tab().diff.warnings, [historical]);
  await f.status({ project_id: "p", status: "ready", revision: "v3", warnings: [] });
  assert.deepEqual(f.tab().loaded.warnings, []);
  assert.deepEqual(f.tab().diff.warnings, [historical]);
});


test("comparison targets survive closed tabs and new sessions without checking out another branch", async t => {
  const f = await fixture(t);
  const ref = "refs/remotes/origin/main";
  f.workspace().setTarget("p", ref); f.workspace();
  assert.equal(f.storage.getItem("unknotcode:comparisonTarget:p"), ref);
  f.workspace().closeTab("p"); f.workspace(); await f.open("p");
  assert.equal(f.tab().targetRef, ref); assert.equal(f.tab().view, "default");
  const reopened = await fixture(t, undefined, [["unknotcode:comparisonTarget:p", ref]]);
  assert.equal(reopened.tab().targetRef, ref); assert.equal(reopened.tab().git.branch, "main");
  assert.equal(reopened.gitCalls.length, 0);
  reopened.workspace().setView("p", "diff-branch"); reopened.workspace();
  assert.deepEqual(reopened.gitCalls.at(-1), ["diff", "p", { mode: "branch", target_ref: ref }]);
  reopened.workspace().setTarget("p", ""); reopened.workspace();
  assert.equal(reopened.storage.getItem("unknotcode:comparisonTarget:p"), null);
});

test("a newer comparison target rejects an in-flight code comparison without publishing historical text", async t => {
  const f = await fixture(t); const pending = deferred();
  f.workspace().setTarget("p", "refs/heads/main"); f.workspace().setView("p", "diff-branch"); f.workspace();
  const result = { graph: f.graph, comparison_id: "old", revision: "v1", baseline_sha: "sha", node_changes: { B: "modified" }, edge_changes: {}, affected_ids: ["A"], counts: { added: 0, modified: 1, removed: 0 } };
  f.handlers.diff = result;
  f.listeners.get("diff")({ project_id: "p", status: "ready", result }); f.workspace(); await tick(); f.workspace();
  f.handlers.diffSource = () => pending.promise;
  const selection = f.workspace().select("p", "B"); f.workspace();
  f.workspace().setTarget("p", "refs/heads/other"); f.workspace();
  pending.resolve({ comparison_id: "old", change: "modified", original: { code: "old baseline", start_line: 1 }, modified: { code: "old current", start_line: 1 } });
  assert.equal(await selection, false); assert.equal(f.tab().sourceDiff, null);
  assert.equal(f.tab().targetRef, "refs/heads/other"); assert.equal(f.tab().diffStatus, "updating");
});

test("Settings is an application tab, preserves project navigation, and deactivates project priority", async t => {
  const f = await fixture(t);
  await f.select("B");
  const requests = f.requests.length;
  assert.equal(f.activeProjects.at(-1), "p");
  f.workspace().setActiveTab("settings");
  assert.equal(f.workspace().activeTab, "settings");
  assert.equal(f.activeProjects.at(-1), null);
  assert.equal(f.tab().selectedId, "B");
  f.workspace().setActiveTab("p"); f.workspace();
  assert.equal(f.activeProjects.at(-1), "p");
  assert.equal(f.requests.length, requests);
  assert.deepEqual(f.trail(), ["B"]);
});

test("view mode is isolated per tab, preserves drafts and selection, and defaults on reopen", async t => {
  const f = await fixture(t);
  assert.equal(f.tab().view, "default");
  await f.select("A");
  f.workspace().changeDraft("p", "A", "unsaved");
  f.workspace().setView("p", "execution");
  assert.equal(f.tab().view, "execution");
  assert.equal(f.tab().draft, "unsaved");
  assert.equal(f.tab().selectedId, "A");
  await f.open("q");
  assert.equal(f.tab("q").view, "default");
  f.workspace().setActiveTab("p");
  assert.equal(f.tab().view, "execution");
  f.workspace().closeTab("p");
  await f.open("p");
  assert.equal(f.tab().view, "default");
});
