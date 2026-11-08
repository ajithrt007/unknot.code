const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(file, dependencies, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src", file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("exports", "require", ...Object.keys(globals), code)(exports, name => {
    assert.ok(name in dependencies, `Unexpected import: ${name}`); return dependencies[name];
  }, ...Object.values(globals));
  return exports;
}
function gesture(t) {
  let now = 0, sequence = 0, viewport = { x: 80, y: 60, zoom: 0.7 };
  const frames = new Map(), listeners = new Map(), cleanups = [], updates = [];
  const window = {
    requestAnimationFrame(fn) { const id = ++sequence; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
  };
  const { useControlPan } = load("graph/useControlPan.ts", { react: {
    useRef: value => ({ current: value }), useEffect: fn => cleanups.push(fn()),
  } }, { window, performance: { now: () => now } });
  const handlers = useControlPan({ getViewport: () => viewport, setViewport(value) { viewport = value; updates.push(value); } });
  const advance = (milliseconds = 16) => { now += milliseconds; const ready = [...frames.values()]; frames.clear(); ready.forEach(fn => fn(now)); };
  const emit = (type, event = {}) => listeners.get(type)?.forEach(fn => fn(event));
  const enter = (x = 100, y = 100, ctrlKey = false) => handlers.onMouseEnter({ clientX: x, clientY: y, ctrlKey });
  const move = (x, y, ctrlKey = true) => handlers.onMouseMoveCapture({ clientX: x, clientY: y, ctrlKey });
  const arm = () => { enter(); emit("keydown", { key: "Control" }); move(160, 140); };
  t.after(() => cleanups.forEach(cleanup => cleanup()));
  return { handlers, advance, emit, enter, move, arm, updates, frames, viewport: () => viewport, dispose: () => cleanups.forEach(fn => fn()) };
}

test("Control plus mouse movement pans without dragging, while ordinary movement and tiny jitter do not", t => {
  const f = gesture(t); f.enter(); f.move(140, 120, false); f.advance(); assert.equal(f.updates.length, 0);
  f.emit("keydown", { key: "Control" }); f.move(143, 122); f.advance(); assert.equal(f.updates.length, 0);
  f.move(200, 150); f.advance(); assert.ok(f.viewport().x < 80); assert.ok(f.viewport().y < 60);
  assert.equal(f.viewport().zoom, 0.7);
});
test("releasing Control, leaving the canvas, and losing window focus cancel pending pan frames", t => {
  for (const stop of [f => f.emit("keyup", { key: "Control" }), f => f.handlers.onMouseLeave(), f => f.emit("blur")]) {
    const f = gesture(t); f.arm(); assert.equal(f.frames.size, 1); stop(f); f.advance();
    assert.equal(f.updates.length, 0); assert.equal(f.frames.size, 0);
  }
});
test("stationary pointers stop and re-entering with Control starts from a new anchor", t => {
  const f = gesture(t); f.arm(); f.advance(); const moving = f.updates.length;
  f.advance(150); assert.equal(f.updates.length, moving); assert.equal(f.frames.size, 0);
  f.handlers.onMouseLeave(); const stopped = f.viewport();
  f.enter(600, 400, true); f.move(600, 400); f.advance(); assert.deepEqual(f.viewport(), stopped);
  f.move(620, 410); f.advance(); assert.ok(f.viewport().x < stopped.x); assert.equal(f.viewport().zoom, stopped.zoom);
});
test("scrolling and unmounting stop Control pan without consuming wheel events or leaking listeners", t => {
  const f = gesture(t); f.arm(); let prevented = false;
  f.handlers.onWheelCapture({ preventDefault() { prevented = true; } }); f.advance();
  assert.equal(prevented, false); assert.equal(f.updates.length, 0);
  f.move(220, 180); assert.equal(f.frames.size, 1); f.dispose(); f.advance();
  assert.equal(f.frames.size, 0); assert.equal(f.updates.length, 0);
  f.emit("keydown", { key: "Control" }); assert.equal(f.frames.size, 0);
});

test("Default and Diff method canvases attach the shared Control gesture without disabling normal dragging", () => {
  const handlers = { onMouseEnter() {}, onMouseLeave() {}, onMouseMoveCapture() {}, onWheelCapture() {} };
  const instance = {}, calls = [];
  const react = { useCallback: fn => fn, useEffect() {}, useMemo: fn => fn(), useRef: value => ({ current: value }),
    useState: value => [value === null ? instance : typeof value === "function" ? value() : value, () => {}] };
  const jsx = (type, props) => ({ type, props });
  const dependencies = { react, "react/jsx-runtime": { jsx, jsxs: jsx },
    reactflow: { __esModule: true, default: "ReactFlow", Background: "Background", Controls: "Controls" },
    "../graph/adapter": { toReactFlowNodes: () => [], toReactFlowEdges: () => [], applySelection: (nodes, edges) => ({ nodes, edges }), applyDiff: (nodes, edges) => ({ nodes, edges }) },
    "../graph/positioning": { positionMethodGraph: () => ({ layout: { positions: new Map(), routes: new Map() } }) },
    "../graph/useControlPan": { useControlPan(value) { calls.push(value); return handlers; } },
    "./MethodNode": { MethodNode: "MethodNode" }, "./LayeredEdge": { LayeredEdge: "LayeredEdge" },
  };
  const { GraphView } = load("components/GraphView.tsx", dependencies);
  for (const diff of [undefined, { counts: { modified: 1 } }]) {
    const tree = GraphView({ projectId: "project", graph: { methods: {}, edges: [] }, selectedId: null, onSelect() {}, focusRequest: null, diff });
    for (const [name, handler] of Object.entries(handlers)) assert.equal(tree.props[name], handler, `${name} must reach the method canvas`);
    assert.notEqual(tree.props.children.props.panOnDrag, false);
  }
  assert.deepEqual(calls, [instance, instance]);
});
