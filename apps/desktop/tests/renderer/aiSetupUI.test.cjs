const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function loadComponent(file, imports = {}) {
  const exports = {};
  const output = ts.transpileModule(fs.readFileSync(path.join(__dirname, `../../src/components/${file}.tsx`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "require", output)(exports, name => imports[name] ?? require(name));
  return exports;
}
const { AISetupSection } = loadComponent("AISetupSection");
function component(state, error = null) {
  return renderToStaticMarkup(React.createElement(AISetupSection, { state, error, retry: async () => {} }));
}
const state = { revision: 1, enabled: false, status: "disabled", component: null, received_bytes: 0, total_bytes: null,
  installed_bytes: 1024 ** 3, required_free_bytes: 1.5 * 1024 ** 3, available_bytes: 2 * 1024 ** 3, error: null };

test("AI Settings shows disk estimates before enabling and a determinate download bar with actual byte progress", () => {
  const preview = component(state);
  assert.match(preview, /Estimated AI files/); assert.match(preview, /1\.00 GiB/);
  assert.match(preview, /Additional free space needed/); assert.match(preview, /1\.50 GiB/);
  assert.match(preview, /Available on installation drive/); assert.match(preview, /2\.00 GiB/);
  assert.doesNotMatch(preview, /<progress/);
  const downloading = component({ ...state, enabled: true, status: "downloading", component: "model", received_bytes: 512 * 1024 ** 2, total_bytes: 1024 ** 3 });
  assert.match(downloading, /Qwen2.5-Coder 1\.5B Q4_K_M/);
  assert.match(downloading, /<progress[^>]*value="50"/);
  assert.match(downloading, /50%/); assert.match(downloading, /512\.0 MiB/);
});

test("verification uses indeterminate progress, and setup/cleanup errors expose the appropriate retry", () => {
  const verifying = component({ ...state, enabled: true, status: "verifying" });
  assert.match(verifying, /<progress/); assert.doesNotMatch(verifying, /value=/);
  const blocked = component({ ...state, enabled: true, status: "error", available_bytes: null, error: "Not enough disk space." });
  assert.match(blocked, /Unavailable/); assert.match(blocked, /role="alert"/); assert.match(blocked, /Retry setup/);
  assert.doesNotMatch(blocked, /<progress/);
  const cleanup = component({ ...state, status: "error", error: "Could not remove AI files." });
  assert.match(cleanup, />Retry</);
});

test("Settings keeps files on opt-out and exposes a clear action that is locked during cleanup", async () => {
  let clears = 0;
  const setup = { state, error: null, retry: async () => {}, clearFiles: async () => { clears++; }, clearing: false };
  const { SettingsScreen } = loadComponent("SettingsScreen", {
    "./AISetupSection": { AISetupSection }, "./UpdateSection": { UpdateSection: () => null },
    "../settings/useAISetup": { useAISetup: () => setup },
  });
  const props = { aiEnabled: true, loading: false, saving: false, error: null, onSetAIEnabled: async () => {} };
  const find = (element, predicate) => {
    if (!element || typeof element !== "object") return;
    if (predicate(element)) return element;
    return React.Children.toArray(element.props?.children).map(child => find(child, predicate)).find(Boolean);
  };
  const screen = SettingsScreen(props), markup = renderToStaticMarkup(screen);
  assert.match(markup, /keeps downloaded files for next time/);
  assert.match(markup, /Clear local AI files/);
  assert.match(markup, /Remove llama.cpp and model weights/);
  const button = find(screen, element => element.type === "button" && element.props["aria-describedby"] === "ai-clear-description");
  assert.equal(button.props.disabled, false);
  await button.props.onClick(); assert.equal(clears, 1);
  setup.clearing = true;
  const clearing = SettingsScreen(props);
  assert.equal(find(clearing, element => element.props?.role === "switch").props.disabled, true);
  assert.equal(find(clearing, element => element.type === "button" && element.props["aria-describedby"] === "ai-clear-description").props.disabled, true);
  assert.match(renderToStaticMarkup(clearing), /Clearing…/);
});
