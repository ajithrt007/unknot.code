const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const ts = require("typescript");
const repo = path.resolve(__dirname, "../../../..");

function load(file, requireModule) {
  const exports = {};
  new Function("exports", "require", ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src", file), "utf8"), {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText)(exports, requireModule);
  return exports;
}
const { flowMatchesSource } = load("workspace/executionFlow.ts");
const { computeFlowLayout, flowNodeSize } = load("graph/positioning.ts");
const { executionHierarchy, groupExecutionFlow } = load("domain/executionFlow.ts");
const { toExecutionFlow } = load("graph/adapter.ts", name => {
  if (name === "./colors") return load("graph/colors.ts");
  if (name === "./positioning") return load("graph/positioning.ts");
  if (name === "../domain/executionFlow") return { executionHierarchy, groupExecutionFlow };
  if (name === "../domain/method") return load("domain/method.ts");
  throw new Error(`Unexpected dependency: ${name}`);
});

test("Code groups contain straight-line statements, calls, and returns while branches stay separate", () => {
  const code = (id, kind, label, line, calls = []) => ({ id, kind, label, calls,
    location: { file_path: "/test.cs", start_line: line, start_column: 3, end_line: line, end_column: 12 } });
  const nodes = [
    { id: "entry", kind: "entry", label: "Entry", calls: [] },
    code("init", "statements", "int x = 1;", 2),
    code("call", "call", "Load();", 3, [{ label: "Load", target_id: "Load()" }]),
    { id: "empty", kind: "merge", label: "Continue", calls: [] },
    code("test", "condition", "x > 0", 4),
    code("a", "statements", "x++;", 5),
    code("a-call", "call", "Save(x);", 6, [{ label: "Save", target_id: "Save(int)" }]),
    code("b", "statements", "x--;", 8),
    code("shared", "call", "Save(x);", 10, [{ label: "Save", target_id: "Save(int)" }]),
    code("return", "return", "return x;", 11),
    { id: "exit", kind: "exit", label: "Exit", calls: [] },
  ];
  const edges = [["entry", "init"], ["init", "call"], ["call", "empty"], ["empty", "test"],
    ["test", "a", "true"], ["test", "b", "false"], ["a", "a-call"], ["a-call", "shared"], ["b", "shared"], ["shared", "return"], ["return", "exit"]]
    .map(([source, target, kind = "next"], i) => ({ id: String(i), source, target, kind, label: kind === "next" ? "" : `${kind}: x > 0` }));
  const original = { version: 1, status: "available", nodes, edges };
  const snapshot = JSON.stringify(original);
  const grouped = groupExecutionFlow(original);
  assert.deepEqual(grouped.nodes.filter(node => node.kind === "code").map(node => node.label), [
    "int x = 1;\nLoad();", "x++;\nSave(x);", "x--;", "Save(x);\nreturn x;",
  ]);
  assert.equal(grouped.nodes.find(node => node.id === "init").calls[0].target_id, "Load()");
  assert.equal(grouped.nodes.find(node => node.id === "a").calls[0].target_id, "Save(int)");
  assert.deepEqual(grouped.nodes.find(node => node.id === "init").location,
    { file_path: "/test.cs", start_line: 2, start_column: 3, end_line: 3, end_column: 12 });
  assert.deepEqual(grouped.edges.filter(edge => edge.source === "test").map(edge => [edge.label, edge.target]), [["true", "a"], ["false", "b"]]);
  assert.equal(grouped.edges.filter(edge => edge.target === "shared").length, 2, "branches join at shared code without absorbing it");
  assert.equal(JSON.stringify(original), snapshot, "cached data is unchanged");
});

test("grouping preserves parallel branch outcomes, loop back edges, and closed Code cycles", () => {
  const nodes = [
    { id: "condition", kind: "loop", label: "ready", calls: [] },
    { id: "empty-a", kind: "merge", label: "Continue", calls: [] },
    { id: "empty-b", kind: "merge", label: "Continue", calls: [] },
    { id: "a", kind: "statements", label: "a();", calls: [] },
    { id: "b", kind: "call", label: "b();", calls: [] },
  ];
  const edges = [["condition", "empty-a", "true"], ["condition", "empty-b", "false"], ["empty-a", "condition"],
    ["empty-b", "condition"], ["a", "b"], ["b", "a"]].map(([source, target, kind = "next"], i) => ({ id: String(i), source, target, kind, label: `${kind}: ready` }));
  const flow = { version: 1, status: "available", nodes, edges };
  const grouped = groupExecutionFlow(flow);
  assert.deepEqual(grouped.nodes.map(node => [node.id, node.kind, node.label]), [["condition", "loop", "ready"], ["a", "code", "a();\nb();"]]);
  assert.deepEqual(grouped.edges.map(edge => [edge.source, edge.target, edge.kind]), [["condition", "condition", "true"], ["condition", "condition", "false"], ["a", "a", "next"]]);
  const rendered = toExecutionFlow(flow, true, () => {});
  assert.ok(rendered.edges.filter(edge => edge.source === "condition").every(edge => edge.label === ""), "loop edges have no outcome labels");
  const emptyLoop = groupExecutionFlow({ ...flow,
    nodes: [{ id: "repeat", kind: "merge", label: "Continue", calls: [] }],
    edges: [{ id: "repeat-edge", source: "repeat", target: "repeat", kind: "next", label: "" }],
  });
  assert.equal(emptyLoop.nodes[0].kind, "loop", "an empty infinite loop remains a loop node");
  assert.equal(emptyLoop.edges[0].target, "repeat");
});

test("flow source matching preserves indentation, columns, CRLF, and detects unindexed edits", () => {
  const result = { source_text: "void Run() {\n    Helper();\n  }", location: { start_line: 20, start_column: 3, end_line: 22, end_column: 4 } };
  const source = { code: "  void Run() {\n    Helper();\n  } // suffix", start_line: 20 };
  assert.equal(flowMatchesSource(result, source), true);
  assert.equal(flowMatchesSource(result, { ...source, code: source.code.replaceAll("\n", "\r\n") }), true);
  assert.equal(flowMatchesSource(result, { ...source, code: source.code.replace("Helper", "Other") }), false);
  assert.equal(flowMatchesSource(result, { ...source, start_line: 21 }), false);
  assert.equal(flowMatchesSource(result, null), false);
  assert.equal(flowMatchesSource({ source_text: "Run();", location: { start_line: 1, start_column: 3, end_line: 1, end_column: 9 } }, { start_line: 1, code: "  Run(); rest" }), true);
});

test("flow layout runs left to right and retains merges, parallel outcomes, self loops, and routed back edges", () => {
  const nodes = ["entry", "condition", "body", "merge", "exit"].map(id => ({ id, kind: id === "condition" ? "condition" : "statements", label: id, calls: [] }));
  const edges = [["entry", "condition"], ["condition", "body"], ["condition", "merge"], ["body", "condition"], ["merge", "exit"], ["merge", "exit"], ["body", "body"]]
    .map(([source, target], i) => ({ id: String(i), source, target, kind: i === 1 ? "true" : i === 2 ? "false" : "next", label: "" }));
  const flow = { nodes, edges };
  const layout = computeFlowLayout(flow);
  assert.deepEqual([...layout.backEdges].sort(), ["3", "6"]);
  assert.equal(layout.positions.size, nodes.length);
  assert.equal(layout.routes.size, edges.length);
  assert.ok(layout.positions.get("merge").x > layout.positions.get("condition").x);
  for (const [id, points] of layout.routes) {
    const edge = edges.find(edge => edge.id === id);
    const source = layout.positions.get(edge.source), target = layout.positions.get(edge.target);
    assert.deepEqual(points[0], { x: source.x + 300, y: source.y + flowNodeSize(nodes.find(node => node.id === edge.source)).height / 2 });
    assert.deepEqual(points.at(-1), { x: target.x, y: target.y + flowNodeSize(nodes.find(node => node.id === edge.target)).height / 2 });
    if (!layout.backEdges.has(id)) assert.ok(target.x > source.x, "forward execution advances to the right");
    assert.ok(points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)), id);
    if (layout.backEdges.has(id)) assert.ok(points.length > 4);
  }
  assert.deepEqual(computeFlowLayout(flow), layout);
});

test("true stays above false with equal center offsets, regardless of input order and card heights", () => {
  const flow = { nodes: [
    ["entry", "entry"], ["outer", "condition"], ["inner", "condition"], ["no", "code"],
    ["yes-a", "code"], ["yes-b", "code"], ["join", "code"], ["exit", "exit"],
  ].map(([id, kind]) => ({ id, kind, label: id, calls: [] })), edges: [
    ["entry", "outer"], ["outer", "no", "false"], ["outer", "inner", "true"],
    ["inner", "yes-b", "false"], ["inner", "yes-a", "true"],
    ["yes-a", "join"], ["yes-b", "join"], ["no", "join"], ["join", "exit"],
  ].map(([source, target, kind = "next"], i) => ({ id: String(i), source, target, kind, label: "" })) };
  const size = node => ({ width: 300, height: node.id === "no" ? 220 : node.id === "yes-b" ? 180 : 69 });
  const layout = computeFlowLayout(flow, size);
  const center = id => layout.positions.get(id).y + size(flow.nodes.find(node => node.id === id)).height / 2;
  for (const [parent, yes, no] of [["outer", "inner", "no"], ["inner", "yes-a", "yes-b"]]) {
    assert.ok(center(yes) < center(parent) && center(parent) < center(no));
    assert.ok(Math.abs(center(parent) - (center(yes) + center(no)) / 2) < 1e-5, `${parent}: equal branch offsets`);
  }
  const shuffled = computeFlowLayout({ nodes: flow.nodes.slice().reverse(), edges: flow.edges.slice().reverse() }, size);
  for (const [id, point] of layout.positions) {
    assert.ok(Math.abs(point.y - shuffled.positions.get(id).y) < 1e-5, `${id}: stable vertical placement`);
    assert.equal(point.x, shuffled.positions.get(id).x);
  }
  for (const edge of flow.edges.filter(edge => ["true", "false"].includes(edge.kind))) {
    const route = layout.routes.get(edge.id), start = route[0].y;
    const turn = route.find(point => Math.abs(point.y - start) > 1e-5);
    assert.ok(turn && (edge.kind === "true" ? turn.y < start : turn.y > start), `${edge.kind}: predictable edge departure`);
  }
  for (const column of new Set([...layout.positions.values()].map(point => point.x))) {
    const cards = flow.nodes.filter(node => layout.positions.get(node.id).x === column).sort((a, b) => layout.positions.get(a.id).y - layout.positions.get(b.id).y);
    for (let i = 1; i < cards.length; i++) assert.ok(layout.positions.get(cards[i].id).y - layout.positions.get(cards[i - 1].id).y >= size(cards[i - 1]).height + 84.99999);
  }
});

function analyze(fixture, rootPath = path.join(repo, "examples", fixture)) {
  return new Promise((resolve, reject) => {
    const executable = path.join(repo, "packages/csharp-analyzer/bin/Debug/net10.0", process.platform === "win32" ? "CSharpAnalyzer.exe" : "CSharpAnalyzer");
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    let stderr = "", failure = null, complete = null;
    const nodes = [];
    const timer = setTimeout(() => { failure = new Error(`Analyzer timed out: ${stderr}`); child.kill(); }, 60000);
    child.stderr.on("data", chunk => stderr += chunk);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("exit", code => {
      clearTimeout(timer); lines.close();
      if (failure) reject(failure);
      else if (code !== 0 || !complete) reject(new Error(`Analyzer failed (${code}): ${stderr}`));
      else resolve({ nodes, complete });
    });
    const send = request => child.stdin.write(JSON.stringify({ version: 1, ...request }) + "\n");
    lines.on("line", line => {
      try {
        const event = JSON.parse(line);
        if (event.type === "ready") send({ type: "index", request_id: "flow-test", project_id: "test", root_path: rootPath, full_index: true, changed_paths: [], change_seq: 1 });
        if (event.type === "node_batch") nodes.push(...event.items);
        if (event.type === "error") { failure = new Error(event.message); send({ type: "shutdown" }); }
        if (event.type === "index_complete") { complete = event; send({ type: "shutdown" }); }
      } catch (error) { failure = error; child.kill(); }
    });
  });
}

test("Roslyn projects evaluation order, guarded switches, cycles, returns and source call targets", { timeout: 90000 }, async () => {
  const { nodes } = await analyze("ExecutionFlow");
  const method = name => {
    const node = nodes.find(node => node.name === name);
    assert.ok(node, name); return node;
  };
  const flow = name => {
    const result = method(name).execution_flow;
    assert.equal(result.status, "available", `${name}: ${result.message}`);
    const ids = new Set(result.nodes.map(node => node.id));
    assert.ok(result.edges.every(edge => ids.has(edge.source) && ids.has(edge.target)));
    return result;
  };
  const branches = flow("Branches");
  const conditions = branches.nodes.filter(node => node.kind === "condition");
  assert.equal(conditions.length, 2);
  for (const condition of conditions) assert.deepEqual(branches.edges.filter(edge => edge.source === condition.id).map(edge => edge.kind).sort(), ["false", "true"]);
  for (const edge of branches.edges.filter(edge => edge.kind !== "next")) assert.equal(edge.label, edge.kind);
  const helper = branches.nodes.find(node => node.label.includes("Helper(3)"));
  assert.ok(helper);
  assert.ok(branches.edges.filter(edge => edge.target === helper.id).length >= 2, "shared continuation");
  const targets = branches.nodes.flatMap(node => node.calls.map(call => call.target_id));
  assert.equal(new Set(targets).size, 2, "overloads remain distinct");
  for (const name of ["ShortCircuit", "Either"]) {
    const result = flow(name);
    const first = result.nodes.find(node => node.kind === "condition");
    assert.ok(first.label.includes(name === "Either" ? "value < 0" : "value > 0"));
    const call = result.nodes.find(node => node.calls.some(call => call.label === "Check"));
    assert.ok(call);
    assert.ok(result.edges.some(edge => edge.source === first.id && edge.target === call.id && edge.kind === (name === "Either" ? "false" : "true")), "call only on the required outcome");
    assert.ok(result.nodes.some(node => node.label === "return branch result"), "merged values are not replaced with one branch's expression");
    assert.ok(result.nodes.some(node => node.label === `branch result = ${name === "Either" ? "true" : "false"}`));
  }
  const cases = flow("Cases");
  assert.ok(cases.nodes.some(node => node.kind === "switch_case" && node.label.includes("value < 10")));
  assert.ok(cases.edges.filter(edge => edge.kind !== "next").every(edge => edge.label === "true" || edge.label === "false"));
  const defaultBody = cases.nodes.find(node => node.label.includes("Helper(2)"));
  assert.ok(cases.edges.some(edge => edge.kind === "false" && edge.target === defaultBody.id));
  const loops = flow("Loops");
  assert.ok(loops.nodes.filter(node => node.kind === "loop").length >= 4);
  assert.ok(computeFlowLayout(loops).backEdges.size >= 4);
  assert.equal(loops.loops.length, 4);
  for (const name of ["Loops", "NestedLoops", "WhileShortCircuit"]) {
    const source = flow(name);
    const rendered = toExecutionFlow(source, true, () => {});
    assert.equal(rendered.nodes.filter(node => node.data.region?.kind === "loop").length, source.loops.length);
    assert.ok(rendered.nodes.some(node => node.data.node.kind === "loop" && !node.data.region));
    assert.ok(rendered.edges.filter(edge => edge.kind !== "exception" && rendered.nodes.find(node => node.id === edge.source)?.data.node.kind === "loop").every(edge => edge.label === ""));
    assertContained(rendered);
  }
  const straightLine = groupExecutionFlow(flow("StraightLine"));
  assert.deepEqual(straightLine.nodes.map(node => node.kind), ["entry", "code", "exit"]);
  const block = straightLine.nodes.find(node => node.kind === "code");
  assert.ok(block.label.includes("total =") && block.label.includes("Helper(total)") && block.label.includes("return total"));
  assert.equal(block.calls.length, 2, "overload navigation survives grouping");
  for (const name of ["Branches", "Cases", "ShortCircuit", "Either", "TryCatch", "TryFinallyReturn", "UsingDeclaration"])
    assertSymmetricSplits(toExecutionFlow(flow(name), true, () => {}), name);
  const groupedBranches = groupExecutionFlow(branches);
  assert.ok(groupedBranches.nodes.some(node => node.kind === "code" && node.label.includes("Helper(3)") && node.label.includes("return value")));
  const enumeration = flow("ForeachExit");
  assert.ok(enumeration.nodes.filter(node => node.label.includes(".Dispose(")).length >= 2, "return/break have separate cleanup continuations");
  const reached = new Set([enumeration.nodes.find(node => node.kind === "entry").id]);
  for (let size = -1; size !== reached.size;) {
    size = reached.size;
    for (const edge of enumeration.edges) if (reached.has(edge.source)) reached.add(edge.target);
  }
  assert.equal(reached.size, enumeration.nodes.length, "normal foreach cleanup is connected");
  const renderedEnumeration = toExecutionFlow(enumeration, true, () => {});
  const enumLoop = renderedEnumeration.nodes.find(node => node.data.region?.kind === "loop");
  const enumExit = renderedEnumeration.nodes.find(node => node.data.node.kind === "exit");
  assert.ok(renderedEnumeration.edges.some(edge => edge.target === enumExit.id), "return from foreach still reaches method exit after cleanup");
  assert.ok(enumLoop);
  assert.ok(renderedEnumeration.nodes.some(node => node.data.node.kind === "code" && node.data.node.label.includes("return 0")), "code after foreach remains outside the loop");
  assert.equal(flow("EarlyReturn").nodes.filter(node => node.kind === "return").length, 2);
  const throws = flow("Throws");
  const terminal = throws.nodes.find(node => node.kind === "throw");
  assert.ok(terminal); assert.ok(throws.edges.some(edge => edge.source === terminal.id && edge.kind === "exception"));
  assert.equal(method("Bodyless").execution_flow.status, "empty");
  assert.equal(method("UnsupportedLock").execution_flow.status, "unsupported");
  for (const name of ["UsingDeclaration", "UsingStatement", "NestedUsing"]) {
    const source = flow(name);
    const disposal = source.nodes.filter(node => node.label.includes(".Dispose("));
    assert.ok(disposal.length, `${name}: disposal is visible`);
    const reachesDisposal = start => {
      const visited = new Set(), pending = [start];
      while (pending.length) {
        const id = pending.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        if (disposal.some(node => node.id === id)) return true;
        pending.push(...source.edges.filter(edge => edge.source === id).map(edge => edge.target));
      }
      return false;
    };
    for (const node of source.nodes.filter(node => node.kind === "return" || node.kind === "throw"))
      assert.ok(reachesDisposal(node.id), `${name}: ${node.label} passes through disposal`);
    assert.ok(source.nodes.some(node => node.label === "Unhandled exception"), `${name}: exceptions remain represented`);
    assertContained(toExecutionFlow(source, true, () => {}));
  }
  assert.ok(flow("TryFinally").regions.some(region => region.kind === "finally"));
  for (const name of ["TryCatch", "FilteredCatch", "TryFinallyReturn", "NestedTry", "Rethrow", "ExceptionInFinally", "EmptyCatch"]) {
    const source = flow(name);
    const rendered = toExecutionFlow(source, true, () => {});
    assert.ok(rendered.nodes.some(node => node.data.region?.kind === "try_catch"), name);
    assert.ok(source.edges.some(edge => edge.kind === "exception"), name);
    assertContained(rendered);
  }
  const caught = flow("TryCatch");
  const throwNode = caught.nodes.find(node => node.kind === "throw");
  const handler = caught.regions.find(region => region.kind === "catch");
  assert.ok(caught.edges.some(edge => edge.source === throwNode.id && handler.node_ids.includes(edge.target)), "typed explicit throws enter their catch");
  const filtered = flow("FilteredCatch");
  const filter = filtered.nodes.find(node => node.kind === "condition" && node.label.includes("value > 0"));
  const fallbackCatch = filtered.regions.find(region => region.kind === "catch" && region.label === "Catch (Exception)");
  assert.ok(filtered.edges.some(edge => edge.source === filter.id && edge.kind === "false" && fallbackCatch.node_ids.includes(edge.target)), "failed filters continue to the next handler");
  const cleanup = flow("TryFinallyReturn");
  const finalRegion = cleanup.regions.find(region => region.kind === "finally");
  for (const node of cleanup.nodes.filter(node => node.kind === "return"))
    assert.ok(cleanup.edges.some(edge => edge.source === node.id && finalRegion.node_ids.includes(edge.target)), "returns pass through finally");
  const nestedTry = flow("NestedTry");
  const innerThrow = nestedTry.nodes.find(node => node.kind === "throw");
  const outerCatch = nestedTry.regions.find(region => region.kind === "catch" && region.label === "Catch (Exception)");
  assert.ok(nestedTry.edges.some(edge => edge.source === innerThrow.id && outerCatch.node_ids.includes(edge.target)), "unmatched inner exceptions reach the outer catch");
  assert.equal(flow("Deferred").nodes.flatMap(node => node.calls).some(call => call.label === "Helper"), false);
  flow("NestedFunction");
  const entry = nodes.find(node => node.kind === "entry_point");
  assert.equal(entry.execution_flow.status, "available", entry.execution_flow.message);
  assert.ok(entry.execution_flow.nodes.some(node => node.calls.some(call => call.label === "Branches")));
  for (const node of branches.nodes.filter(node => node.location)) {
    assert.equal(node.location.file_path, method("Branches").file_path);
    assert.ok(node.location.start_line >= method("Branches").location.start_line);
    assert.ok(node.location.end_line <= method("Branches").location.end_line);
  }
});

test("OrderSystem keeps its existing nine methods and seven edges", { timeout: 90000 }, async () => {
  const { nodes, complete } = await analyze("OrderSystem");
  assert.equal(complete.nodes, 9); assert.equal(complete.edges, 7);
  assert.ok(nodes.every(node => node.execution_flow.status === "available"), JSON.stringify(nodes.map(node => [node.name, node.execution_flow.message])));
});

test("Indexer.Run has an execution graph with using cleanup within the payload limit", { timeout: 90000 }, async () => {
  const { nodes } = await analyze("CSharpAnalyzer", path.join(repo, "packages/csharp-analyzer/CSharpAnalyzer.csproj"));
  const run = nodes.find(node => node.name === "Run" && node.containing_type.endsWith("Indexer"));
  assert.ok(run);
  const flow = run.execution_flow;
  assert.equal(flow.status, "available", flow.message);
  assert.ok(flow.nodes.some(node => node.label.includes("workspace.Dispose(")));
  assert.ok(Buffer.byteLength(JSON.stringify(flow)) <= 384 * 1024);
  assert.ok(new Set(flow.nodes.map(node => node.id)).size === flow.nodes.length);
  assertContained(toExecutionFlow(flow, true, () => {}));
});

function viewFixture(t) {
  const slots = [], effects = [], requests = [];
  let index = 0, dirty = true, tree;
  const same = (a, b) => a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const react = {
    useRef(initial) { return slots[index++] ?? (slots[index - 1] = { current: initial }); },
    useState(initial) { const slot = slots[index++] ?? (slots[index - 1] = { value: initial }); return [slot.value, next => { slot.value = typeof next === "function" ? next(slot.value) : next; dirty = true; }]; },
    useMemo(fn, deps) { const slot = slots[index++] ?? (slots[index - 1] = {}); if (!same(slot.deps, deps)) { slot.value = fn(); slot.deps = deps; } return slot.value; },
    useEffect(fn, deps) { const slot = slots[index++] ?? (slots[index - 1] = {}); if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = fn(); }); } },
  };
  const backend = { getMethodFlow(project, method, revision) {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    requests.push({ project, method, revision, resolve, reject }); return promise;
  } };
  const { ExecutionFlowView } = load("components/ExecutionFlowView.tsx", name => {
    if (name === "../graph/positioning") return load("graph/positioning.ts");
    if (name === "../graph/useControlPan") return { useControlPan: () => ({}) };
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (name === "reactflow") return { __esModule: true, default: "ReactFlow", Position: { Left: "left", Right: "right" } };
    if (name === "../api/client") return { backend };
    if (name === "../workspace/executionFlow") return { flowMatchesSource };
    if (name === "../graph/adapter") return { toExecutionFlow: (flow, canNavigate) => ({ nodes: flow.nodes.map(node => ({ id: node.id, data: { node, canNavigate } })), edges: flow.edges }) };
    throw new Error(`Unexpected dependency: ${name}`);
  });
  const reveals = [];
  let props = { projectId: "p", methodId: "A", revision: "v1", source: { code: "void A() {}", start_line: 1 }, pending: false, onReveal: (location, openPanel) => reveals.push({ location, openPanel }), onNavigate() {} };
  const render = changes => {
    if (changes) { props = { ...props, ...changes }; dirty = true; }
    for (let n = 0; dirty || effects.length; n++) {
      assert.ok(n < 100);
      if (dirty) { dirty = false; index = 0; tree = ExecutionFlowView(props); }
      effects.splice(0).forEach(effect => effect());
    }
    return tree;
  };
  t.after(() => slots.forEach(slot => slot.cleanup?.()));
  const result = (method, revision = "v1") => ({ method_id: method, revision, source_text: `void ${method}() {}`, location: { start_line: 1, start_column: 1, end_line: 1, end_column: 12 },
    flow: { status: "available", nodes: [{ id: "code", kind: "statements", label: "code", calls: [], location: { start_line: 1, start_column: 6, end_line: 1, end_column: 7 } }], edges: [] } });
  render();
  return { requests, render, result, reveals };
}

function renderedFlow(tree) {
  if (tree?.type === "ReactFlow") return tree;
  const children = tree?.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = child && typeof child === "object" ? renderedFlow(child) : null;
    if (found) return found;
  }
  return null;
}

test("flow view ignores superseded responses and pauses navigation for unindexed source", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = viewFixture(t);
  f.render({ methodId: "B", source: { code: "void B() {}", start_line: 1 } });
  f.requests[1].resolve(f.result("B")); await new Promise(resolve => setImmediate(resolve));
  let tree = f.render();
  assert.equal(tree.props.className, "execution-view");
  let canvas = renderedFlow(tree);
  assert.equal(canvas.props.nodes[0].data.canNavigate, true);
  canvas.props.onNodeClick({}, canvas.props.nodes[0]);
  t.mock.timers.tick(250);
  assert.equal(f.reveals.length, 1);
  assert.equal(f.reveals[0].openPanel, false);
  f.requests[0].resolve(f.result("A")); await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderedFlow(f.render()).props.nodes[0].data.canNavigate, true, "late A cannot overwrite B");
  tree = f.render({ source: { code: "void B() { Edit(); }", start_line: 1 } });
  canvas = renderedFlow(tree);
  assert.equal(canvas.props.nodes[0].data.canNavigate, false);
  canvas.props.onNodeClick({}, canvas.props.nodes[0]);
  t.mock.timers.tick(250);
  assert.equal(f.reveals.length, 1);
  tree = f.render({ pending: true });
  assert.equal(tree.props.children, "Waiting for edits to be analyzed…");
  assert.equal(f.requests.length, 2);
  f.render({ revision: "v2", pending: false });
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[2].revision, "v2");
});

function absolutePosition(nodes, node) {
  const parent = node.parentNode && nodes.find(candidate => candidate.id === node.parentNode);
  const origin = parent ? absolutePosition(nodes, parent) : { x: 0, y: 0 };
  return { x: origin.x + node.position.x, y: origin.y + node.position.y };
}
function assertSymmetricSplits(graph, name) {
  const center = id => {
    const node = graph.nodes.find(node => node.id === id);
    return absolutePosition(graph.nodes, node).y + node.style.height / 2;
  };
  for (const node of graph.nodes.filter(node => !node.data.region && ["condition", "switch_case"].includes(node.data.node.kind))) {
    const yes = graph.edges.find(edge => edge.source === node.id && edge.kind === "true");
    const no = graph.edges.find(edge => edge.source === node.id && edge.kind === "false");
    for (const edge of [yes, no].filter(Boolean)) {
      const route = edge.data.points, start = route[0].y;
      const turn = route.find(point => Math.abs(point.y - start) > 1e-5);
      assert.ok(turn && (edge.kind === "true" ? turn.y < start : turn.y > start), `${name}: ${node.data.node.label}: ${edge.kind} route`);
    }
    if (!yes || !no || yes.target === no.target) continue;
    assert.ok(center(yes.target) < center(node.id) && center(node.id) < center(no.target), `${name}: ${node.data.node.label}: true above, false below`);
    assert.ok(Math.abs(center(node.id) - (center(yes.target) + center(no.target)) / 2) < 1e-4, `${name}: ${node.data.node.label}: centered split`);
  }
}
function assertContained(graph) {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  for (const node of graph.nodes) {
    assert.ok(Number.isFinite(node.position.x) && Number.isFinite(node.position.y));
    if (!node.parentNode) continue;
    const parent = byId.get(node.parentNode);
    assert.ok(parent?.data.region, node.id);
    assert.ok(node.position.x >= 20 && node.position.y >= 50, `${node.id}: region header and padding remain clear`);
    assert.ok(node.position.x + node.style.width <= parent.style.width, `${node.id}: width fits region`);
    assert.ok(node.position.y + node.style.height <= parent.style.height, `${node.id}: height fits region`);
  }
  for (const edge of graph.edges) {
    const points = edge.data.points;
    assert.ok(points.length >= 2, edge.id);
    const source = byId.get(edge.source), target = byId.get(edge.target);
    const start = absolutePosition(graph.nodes, source), end = absolutePosition(graph.nodes, target);
    const close = (a, b) => Math.abs(a - b) < 1e-6;
    assert.ok(close(points[0].x, start.x + source.style.width) && close(points[0].y, start.y + source.style.height / 2), `${edge.id}: source handle`);
    assert.ok(close(points.at(-1).x, end.x) && close(points.at(-1).y, end.y + target.style.height / 2), `${edge.id}: target handle`);
    for (let i = 1; i < points.length; i++) {
      assert.ok(close(points[i].x, points[i - 1].x) || close(points[i].y, points[i - 1].y), `orthogonal route ${edge.id}`);
    }
  }
}

test("nested loop boxes retain condition branches and consistent outcome colors", () => {
  const region = (id, start, end, members) => ({ id, kind: "loop", label: id, node_ids: members,
    location: { file_path: "/sample.cs", start_line: start, start_column: 1, end_line: end, end_column: 2 } });
  const flow = { version: 1, status: "available", nodes: [
    ["entry", "entry"], ["outer", "loop"], ["condition", "condition"], ["a", "call"], ["b", "call"],
    ["inner", "loop"], ["body", "statements"], ["increment", "statements"], ["after", "call"], ["exit", "exit"],
  ].map(([id, kind]) => ({ id, kind, label: id, calls: [] })), edges: [
    ["entry", "outer"], ["outer", "condition", "true"], ["outer", "after", "false"],
    ["condition", "a", "true"], ["condition", "b", "false"], ["a", "inner"], ["b", "inner"],
    ["inner", "body", "true"], ["body", "inner"], ["inner", "increment", "false"], ["increment", "outer"], ["after", "exit"],
  ].map(([source, target, kind = "next"], i) => ({ id: String(i), source, target, kind, label: kind === "next" ? "" : kind })),
    regions: [region("outer-box", 2, 20, ["outer", "condition", "a", "b", "inner", "body", "increment"]), region("inner-box", 8, 12, ["inner", "body"])] };
  const rendered = toExecutionFlow(flow, true, () => {});
  const node = id => rendered.nodes.find(node => node.id === id);
  assert.equal(node("inner-box").parentNode, "outer-box");
  assert.equal(node("body").parentNode, "inner-box");
  assert.equal(node("condition").parentNode, "outer-box");
  assert.equal(node("a").data.outcome, "true");
  assert.equal(node("b").data.outcome, "false");
  for (const id of ["condition", "body", "increment", "after"]) {
    assert.equal(node(id).data.outcome, undefined, `${id}: implicit loop outcomes remain neutral`);
  }
  const branches = rendered.edges.filter(edge => edge.source === "condition");
  assert.deepEqual(branches.map(edge => edge.label), ["true", "false"]);
  assert.deepEqual(branches.map(edge => edge.style.stroke), ["#4ec98b", "#e06c75"]);
  assert.ok(branches.every(edge => edge.markerEnd.color === edge.style.stroke));
  assert.ok(rendered.edges.filter(edge => ["inner", "outer"].includes(edge.source)).every(edge => edge.label === ""));
  assertContained(rendered);
});
