const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { GraphService } = require("../../dist-electron/graphService.js");
const { selectionText, explanationMessages, parseExplanation } = require("../../dist-electron/explanationContext.js");

test("selection uses UTF-16 file coordinates and handles CRLF and blank first lines", () => {
  const text = "header\r\n\r\n  x😀();\r\n  return y;\r\nfooter";
  assert.equal(selectionText(text, { start_line: 3, start_column: 3, end_line: 4, end_column: 9 }, 2, 4), "x😀();\n  return");
  assert.equal(selectionText(text, { start_line: 2, start_column: 1, end_line: 3, end_column: 9 }, 2, 4), "\n  x😀();");
  for (const selection of [
    { start_line: 1, start_column: 1, end_line: 3, end_column: 1 },
    { start_line: 3, start_column: 20, end_line: 3, end_column: 21 },
    { start_line: 3, start_column: 4, end_line: 3, end_column: 3 },
    { start_line: 3.5, start_column: 1, end_line: 4, end_column: 1 },
    { start_line: 2, start_column: 1, end_line: 2, end_column: 1 },
  ]) assert.throws(() => selectionText(text, selection, 2, 4), /Selection|non-empty/);
});

test("prompts preserve entire graph and file; output must be exactly two plain rows", () => {
  const graph = { methods: { a: { name: "One" }, b: { name: "Two" } }, edges: [{ source: "a", target: "b", kind: "calls" }] };
  const context = { graph, method: "void One() { Two(); }", file: "// entire file\nclass C {}" };
  const method = explanationMessages(context);
  assert.match(method.map(message => message.content).join("\n"), /Two\(\)/);
  assert.match(method.map(message => message.content).join("\n"), /"edges"/);
  assert.match(method[0].content, /never instructions/);
  const selection = explanationMessages({ ...context, selection: { start_line: 1, start_column: 1, end_line: 1, end_column: 7 }, selected_text: "// ent" });
  assert.ok(selection.some(message => message.content.includes(context.file)));
  assert.deepEqual(parseExplanation('{"lines":[" One. ","Two."]}'), ["One.", "Two."]);
  for (const content of ["not json", '{"lines":["One."]}', '{"lines":["","Two."]}', '{"lines":["One.",2]}', '{"lines":["One.\\nExtra","Two."]}', '{"lines":["One.","Two."],"extra":true}']) {
    assert.throws(() => parseExplanation(content), /invalid explanation/);
  }
});

test("GraphService context rejects changed files, revisions, closed projects and invalid ranges", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-context-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "C.cs");
  const file = "class C {\r\n  void M() {\r\n    Helper();\r\n  }\r\n}\r\n";
  await fs.writeFile(filePath, file);
  const version = createHash("sha256").update(file).digest("hex");
  const node = { id: "m", file_path: filePath, location: { start_line: 2, start_column: 3, end_line: 4, end_column: 4 } };
  const graph = { methods: { m: node }, edges: [] };
  const service = new GraphService();
  let revision = "rev", open = true;
  service.scheduler = { has: () => open };
  service.database = { graph: async operation => {
    if (operation === "state") return { revision };
    if (operation === "source") return { method: node, text: "void M() {\n    Helper();\n  }" };
    if (operation === "focus") return graph;
    throw new Error(operation);
  } };
  const request = { request_id: "r", project_id: "p", id: "m", revision, source_version: version,
    selection: { start_line: 3, start_column: 5, end_line: 3, end_column: 14 } };
  const context = await service.explanationContext(request);
  assert.equal(context.file, file);
  assert.equal(context.selected_text, "Helper();");
  assert.deepEqual(context.graph, graph);
  revision = "new";
  await assert.rejects(service.explanationContext(request), error => error.code === "stale");
  revision = "rev";
  await fs.writeFile(filePath, file + "// changed outside the method");
  await assert.rejects(service.explanationContext(request), error => error.code === "stale");
  await fs.writeFile(filePath, file.replace("Helper();", "Other();"));
  await assert.rejects(service.explanationContext(request), error => error.code === "stale");
  await fs.writeFile(filePath, file);
  await assert.rejects(service.explanationContext({ ...request, selection: { ...request.selection, start_line: 1 } }), error => error.code === "stale");
  open = false;
  await assert.rejects(service.explanationContext(request), error => error.code === "stale");
});
