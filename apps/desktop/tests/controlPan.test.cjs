const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src/graph/useControlPan.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function setup(zoom = 1, commit = true) {
  let now = 0, nextId = 0, viewport = { x: 0, y: 0, zoom };
  const frames = new Map(), listeners = new Map(), cleanups = [], requests = [];
  const window = {
    requestAnimationFrame: callback => { frames.set(++nextId, callback); return nextId; },
    cancelAnimationFrame: id => frames.delete(id),
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name),
  };
  const moduleExports = {};
  new Function("require", "exports", "window", "performance", compiled)(() => ({
    useRef: value => ({ current: value }), useEffect: effect => cleanups.push(effect()),
  }), moduleExports, window, { now: () => now });
  const handlers = moduleExports.useControlPan({
    getViewport: () => viewport,
    setViewport: next => { requests.push(next); if (commit) viewport = next; },
  });
  const mouse = (x, y, ctrlKey = true) => ({ clientX: x, clientY: y, ctrlKey, buttons: 0 });
  return {
    requests,
    enter: (x = 100, y = 100) => handlers.onMouseEnter(mouse(x, y, false)),
    move: (x, y = 100, ctrlKey = true) => handlers.onMouseMoveCapture(mouse(x, y, ctrlKey)),
    key: (name, key = "Control", repeat = false) => listeners.get(name)?.({ key, repeat }),
    tick: (milliseconds = 16) => {
      now += milliseconds;
      const callbacks = [...frames.values()]; frames.clear();
      callbacks.forEach(callback => callback(now));
    },
    leave: handlers.onMouseLeave,
    wheel: handlers.onWheelCapture,
    dispose: () => cleanups.forEach(cleanup => cleanup()),
    pending: () => frames.size,
  };
}

test("Control anchors without moving; displacement drives timed panning rather than dragging", () => {
  const pan = setup();
  pan.enter(); pan.key("keydown"); pan.tick();
  assert.equal(pan.requests.length, 0);
  pan.move(126);
  assert.equal(pan.requests.length, 0, "mouse events only update velocity");
  pan.tick(); pan.tick();
  assert.equal(pan.requests.length, 2, "the animation loop pans between mouse events");
  assert.ok(Math.abs(pan.requests[0].x + 0.96) < 1e-9);
  assert.ok(Math.abs(pan.requests[1].x + 1.92) < 1e-9);
  pan.dispose();
});

test("speed scales with distance outside the dead zone and is independent of zoom", () => {
  for (const zoom of [0.2, 1, 2]) {
    const near = setup(zoom), far = setup(zoom);
    for (const pan of [near, far]) { pan.enter(); pan.key("keydown"); }
    near.move(126); far.move(146);
    near.tick(); far.tick();
    assert.equal(far.requests[0].x, near.requests[0].x * 2);
    assert.equal(near.requests[0].zoom, zoom);
    near.dispose(); far.dispose();
  }
});

test("returning to the anchor or stopping the mouse rests; motion resumes using the same anchor", () => {
  const pan = setup();
  pan.enter(); pan.key("keydown"); pan.move(126); pan.tick();
  pan.move(100); pan.tick();
  assert.equal(pan.requests.length, 1);
  pan.move(126); pan.tick(); pan.tick(100);
  assert.equal(pan.pending(), 0, "a stationary pointer pauses panning");
  const count = pan.requests.length;
  pan.move(146); pan.tick();
  assert.equal(pan.requests.length, count + 1);
  const delta = pan.requests.at(-1).x - pan.requests.at(-2).x;
  assert.ok(Math.abs(delta + 1.92) < 1e-9, "rest preserves the original anchor");
  pan.dispose();
});

test("canvas moves opposite anchor displacement, even when the mouse moves back toward it", () => {
  const pan = setup();
  pan.enter(); pan.key("keydown"); pan.move(146, 146); pan.tick();
  const before = pan.requests.at(-1);
  pan.move(126, 126); pan.tick();
  const after = pan.requests.at(-1);
  assert.ok(after.x < before.x && after.y < before.y);
  pan.move(74, 74); pan.tick();
  assert.ok(pan.requests.at(-1).x > after.x && pan.requests.at(-1).y > after.y);
  pan.dispose();
});

test("release, leaving, blur, wheel and unmount cancel pending animation immediately", () => {
  for (const cancel of [pan => pan.key("keyup"), pan => pan.leave(), pan => pan.key("blur"),
    pan => pan.wheel(), pan => pan.dispose(), pan => pan.move(150, 100, false)]) {
    const pan = setup();
    pan.enter(); pan.key("keydown"); pan.move(126); pan.tick();
    cancel(pan); pan.tick();
    assert.equal(pan.requests.length, 1);
    assert.equal(pan.pending(), 0);
    pan.dispose();
  }
});

test("animation accumulates updates before React Flow commits its viewport", () => {
  const pan = setup(1, false);
  pan.enter(); pan.key("keydown"); pan.move(126); pan.tick(); pan.tick();
  assert.ok(Math.abs(pan.requests[1].x + 1.92) < 1e-9);
  pan.dispose();
});
