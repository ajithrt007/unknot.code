const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ProjectStore } = require("../../dist-electron/store.js");
const { GraphStore } = require("../../dist-electron/db/graphStore.js");

function method(id, name, args, kind = "method") {
  return { id, name, arguments: args, kind, language: "csharp", display_name: `C.${name}${args}`,
    fully_qualified_name: `Sample.C.${name}${args}`, containing_type: "Sample.C", file_path: "/test/C.cs",
    location: { file_path: "/test/C.cs", start_line: 1, start_column: 1, end_line: 1, end_column: 20 },
    source_text: "// indexed source" };
}

test("storage returns independent method names and arguments through every node query", t => {
  const registry = new ProjectStore(os.tmpdir(), { dbFileName: ":memory:" });
  t.after(() => registry.close());
  const project = registry.upsert("/test/metadata").id;
  const store = new GraphStore(registry.sqlite);
  // The separate fields are authoritative, even when display_name differs.
  const node = { ...method("a", "GetOrder", "(int, string)"), display_name: "Different.LegacyLabel()" };
  store.ingest({ version: 1, type: "node_batch", project_id: project, request_id: "v1", scope_key: "a", items: [node] });
  store.activate(project, "v1", ["a"], ["a"]);
  const cls = store.classes(project)[0];
  const results = [store.node(project, "a"), store.source(project, "a").method,
    store.roots(project).methods.a, store.focus(project, "a").methods.a,
    store.methods(project, cls.id)[0], store.symbols(project, "Get", true)[0], store.search(project, "indexed")[0].method];
  for (const result of results) {
    assert.equal(result.name, "GetOrder");
    assert.equal(result.arguments, "(int, string)");
  }
  const row = registry.sqlite.prepare("SELECT name, arguments FROM nodes").get();
  assert.deepEqual(row, { name: "GetOrder", arguments: "(int, string)" });
});

test("migration backfills existing nodes, overloads, tuple parameters, and top-level entries", t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-method-migration-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const current = path.join(__dirname, "../../electron/db/migrations");
  const legacy = path.join(temp, "legacy-migrations");
  fs.mkdirSync(path.join(legacy, "meta"), { recursive: true });
  const journal = JSON.parse(fs.readFileSync(path.join(current, "meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.slice(0, 2);
  fs.writeFileSync(path.join(legacy, "meta/_journal.json"), JSON.stringify(journal));
  for (const entry of journal.entries) fs.copyFileSync(path.join(current, `${entry.tag}.sql`), path.join(legacy, `${entry.tag}.sql`));

  const oldRegistry = new ProjectStore(temp, { migrationsFolder: legacy });
  let project;
  const nodes = [method("a", "Get", "(int)"), method("b", "Get", "((int count, string label), List<int>)"),
    method("c", "Empty", "()"), { ...method("entry", "Main", "(string[])", "entry_point"), display_name: "Program.Main (top-level)" }];
  try {
    project = oldRegistry.upsert("/test/legacy").id;
    const insert = oldRegistry.sqlite.prepare(`INSERT INTO nodes
      (project_id, revision, scope_key, id, kind, language, name, display_name, containing_type, file_path, source_text, data)
      VALUES (?, 'v1', 'a', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const node of nodes) {
      const { arguments: args, name, source_text, kind, language, ...oldData } = node;
      insert.run(project, node.id, kind, language, name, node.display_name, node.containing_type, node.file_path, source_text, JSON.stringify(oldData));
    }
    oldRegistry.sqlite.prepare("UPDATE projects SET active_scopes = ? WHERE id = ?").run(JSON.stringify({ a: "v1" }), project);
  } finally {
    oldRegistry.close();
  }

  for (let reopen = 0; reopen < 2; reopen++) {
    const registry = new ProjectStore(temp);
    try {
      const graph = new GraphStore(registry.sqlite).roots(project);
      assert.equal(Object.keys(graph.methods).length, nodes.length);
      for (const expected of nodes) {
        assert.equal(graph.methods[expected.id].name, expected.name);
        assert.equal(graph.methods[expected.id].arguments, expected.arguments);
      }
    } finally {
      registry.close();
    }
  }
});
