const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const exported = {};
const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/components/DependencyWarnings.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
new Function("exports", "require", code)(exported, require);
const render = props => renderToStaticMarkup(React.createElement(exported.DependencyWarnings, props));

test("warning disclosure is absent when clean and separates escaped current and historical messages", () => {
  assert.equal(render({}), ""); assert.equal(render({ current: [], baseline: [] }), "");
  const warning = { code: "NU1903", message: '<script>alert("warning")</script>', file_path: "/project/Test.csproj" };
  const html = render({ current: [warning], baseline: [{ ...warning, code: "NU1902", message: "Historical package" }] });
  assert.match(html, /Dependency warnings \(2\)/);
  assert.match(html, /Current code · NU1903/); assert.match(html, /Baseline · NU1902/);
  assert.match(html, /Analysis completed/); assert.match(html, /title="\/project\/Test.csproj"/);
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
});
