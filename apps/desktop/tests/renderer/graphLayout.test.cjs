const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/graph/positioning.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const layout = {};
new Function("exports", compiled)(layout);
const { computeLayeredLayout, relationshipId } = layout;
const size = () => ({ width: 180, height: 60 });
const graph = (ids, pairs) => ({
  methods: Object.fromEntries(ids.map(id => [id, { id }])),
  edges: pairs.map(([source, target, kind = "calls"]) => ({ source, target, kind })),
});

test("shortcut edges keep downstream methods in later columns and avoid cards", () => {
  const g = graph(["A", "B", "C"], [["A", "B"], ["B", "C"], ["A", "C"]]);
  const result = computeLayeredLayout(g, size);
  assert.ok(result.positions.get("A").x < result.positions.get("B").x);
  assert.ok(result.positions.get("B").x < result.positions.get("C").x);
  const route = result.routes.get(relationshipId("A", "C", "calls"));
  const b = result.positions.get("B");
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]; const c = route[i];
    assert.ok(a.x === c.x || a.y === c.y, "routes are orthogonal");
    const crosses = a.x === c.x
      ? a.x > b.x && a.x < b.x + 180 && Math.max(a.y, c.y) > b.y && Math.min(a.y, c.y) < b.y + 60
      : a.y > b.y && a.y < b.y + 60 && Math.max(a.x, c.x) > b.x && Math.min(a.x, c.x) < b.x + 180;
    assert.equal(crosses, false, "shortcut does not pass through B");
  }
});

test("cycles stay in one block, route below it, and precede downstream methods", () => {
  const g = graph(["A", "B", "C", "D"], [["A", "B"], ["B", "A"], ["B", "C"], ["D", "D"]]);
  const result = computeLayeredLayout(g, size);
  const a = result.positions.get("A"); const b = result.positions.get("B");
  assert.equal(a.x, b.x);
  assert.ok(Math.abs(a.y - b.y) >= 120);
  assert.ok(result.positions.get("C").x > b.x);
  const route = result.routes.get(relationshipId("B", "A", "calls"));
  assert.ok(Math.max(...route.map(p => p.y)) > Math.max(a.y, b.y) + 60);
  assert.ok(result.positions.get("D").y > Math.max(a.y, b.y) + 60);
});

test("column ordering removes crossed independent branches sharing a root", () => {
  const g = graph(["Root", "A", "B", "C", "D"], [["Root", "A"], ["Root", "B"], ["A", "D"], ["B", "C"]]);
  const p = computeLayeredLayout(g, size).positions;
  assert.ok((p.get("A").y - p.get("B").y) * (p.get("D").y - p.get("C").y) > 0);
});

test("parents align between their children and measured cards stay separate", () => {
  const g = graph(["Root", "A", "B"], [["Root", "A"], ["Root", "B"]]);
  const sizes = id => ({ width: id === "A" ? 500 : 180, height: id === "A" ? 150 : 60 });
  const p = computeLayeredLayout(g, sizes).positions;
  const centre = id => p.get(id).y + sizes(id).height / 2;
  assert.ok(centre("Root") > Math.min(centre("A"), centre("B")));
  assert.ok(centre("Root") < Math.max(centre("A"), centre("B")));
  assert.ok(p.get("B").y >= p.get("A").y + 150 + 60);
});

test("previous row order survives refreshes and input order does not affect layout", () => {
  const g = graph(["Root", "A", "B"], [["Root", "A"], ["Root", "B"]]);
  const previous = new Map([["Root", { x: 0, y: 50 }], ["B", { x: 300, y: 0 }], ["A", { x: 300, y: 120 }]]);
  const p = computeLayeredLayout(g, size, previous).positions;
  assert.ok(p.get("B").y < p.get("A").y);
  const reordered = { methods: Object.fromEntries(Object.entries(g.methods).reverse()), edges: g.edges.slice().reverse() };
  assert.deepEqual(computeLayeredLayout(g, size), computeLayeredLayout(reordered, size));
});

test("empty graphs and deep caller chains produce finite positions", () => {
  assert.equal(computeLayeredLayout(graph([], []), size).positions.size, 0);
  const ids = Array.from({ length: 1500 }, (_, i) => String(i));
  const g = graph(ids, ids.slice(1).map((id, i) => [ids[i], id]));
  const result = computeLayeredLayout(g, size);
  assert.equal(result.positions.size, ids.length);
  for (const p of result.positions.values()) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

test("mixed cycles and long edges never route through unrelated cards", () => {
  let seed = 42;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let sample = 0; sample < 40; sample++) {
    const ids = Array.from({ length: 12 }, (_, i) => String(i));
    const pairs = [];
    for (const source of ids) for (const target of ids) if (random() < 0.08) pairs.push([source, target]);
    const g = graph(ids, pairs);
    const sizes = new Map(ids.map(id => [id, { width: 160 + random() * 300, height: 60 + random() * 100 }]));
    const result = computeLayeredLayout(g, id => sizes.get(id));
    for (const edge of g.edges) {
      const route = result.routes.get(relationshipId(edge.source, edge.target, edge.kind));
      for (const id of ids) {
        if (id === edge.source || id === edge.target) continue;
        const p = result.positions.get(id); const size = sizes.get(id);
        for (let i = 1; i < route.length; i++) {
          const a = route[i - 1]; const b = route[i];
          const crosses = a.x === b.x
            ? a.x > p.x && a.x < p.x + size.width && Math.max(a.y, b.y) > p.y && Math.min(a.y, b.y) < p.y + size.height
            : a.y > p.y && a.y < p.y + size.height && Math.max(a.x, b.x) > p.x && Math.min(a.x, b.x) < p.x + size.width;
          assert.equal(crosses, false, `sample ${sample}: ${edge.source}->${edge.target} intersects ${id}`);
        }
      }
    }
  }
});

test("the unified positioning entry point reuses settled geometry and anchors selections across structural refreshes", () => {
  const g = graph(["Root", "A", "B"], [["Root", "A"], ["A", "B"]]);
  const sizes = new Map(Object.keys(g.methods).map(id => [id, size()]));
  const first = layout.positionMethodGraph("p", g, sizes, "B", null);
  const repeated = layout.positionMethodGraph("p", { ...g }, sizes, "B", first);
  assert.equal(repeated.layout, first.layout);
  const changed = graph(["Root", "A", "B", "New"], [["Root", "A"], ["A", "B"], ["Root", "New"]]);
  const resized = new Map(sizes); resized.set("A", { width: 500, height: 80 });
  const next = layout.positionMethodGraph("p", changed, resized, "B", repeated);
  assert.deepEqual(next.layout.positions.get("B"), first.layout.positions.get("B"));
  for (const route of next.layout.routes.values()) assert.ok(route.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
  const fresh = layout.positionMethodGraph("another", changed, resized, "B", repeated);
  assert.equal(fresh.projectId, "another");
});


test("shared edge routing attaches measured handles and keeps execution labels between them", () => {
  const points = [{ x: 0, y: 0 }, { x: 70, y: 0 }, { x: 70, y: 100 }, { x: 100, y: 100 }];
  const original = structuredClone(points);
  const rendered = layout.renderEdgeRoute(points, { x: 10, y: 20 }, { x: 110, y: 120 }, true);
  assert.equal(rendered.path, "M 10 20 L 70 20 L 70 120 L 110 120");
  assert.deepEqual(rendered.label, { x: 70, y: 70 });
  assert.deepEqual(points, original, "rendering must not mutate the cached layout");
});
