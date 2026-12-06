const assert = require("node:assert/strict");
const { readdir } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const vscode = require("vscode");

const command = "unknotCode.openGraph";
const extensionId = "unknot-code.unknot-code";
const graphTab = tab => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("unknotCode.callGraph");
const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(graphTab);

async function waitFor(read, detail) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  assert.fail(detail);
}

async function cachedGraph(name) {
  const workspaceStorage = path.join(process.env.UNKNOT_TEST_USER_DATA, "User", "workspaceStorage");
  for (const folder of await readdir(workspaceStorage).catch(() => [])) {
    let db;
    try {
      db = new DatabaseSync(path.join(workspaceStorage, folder, extensionId, "call-graphs.sqlite"), { readOnly: true });
      for (const row of db.prepare("SELECT graph FROM snapshots").all()) {
        const graph = JSON.parse(row.graph);
        if (graph.nodes.find(node => node.id === graph.focusId)?.name === name) return graph;
      }
    } catch {
      // VS Code and the extension may still be opening workspace storage.
    } finally {
      db?.close();
    }
  }
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, "The extension was loaded into the VS Code test host");
  await extension.activate();
  const workspace = vscode.workspace.workspaceFolders[0].uri;
  const source = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace, "source.ts"));
  const editor = await vscode.window.showTextDocument(source);
  await waitFor(async () => {
    const items = await vscode.commands.executeCommand("vscode.prepareCallHierarchy", source.uri, new vscode.Position(2, 16));
    return items?.length;
  }, "The built-in TypeScript provider did not start");

  await vscode.commands.executeCommand(command, source.uri);
  const first = await waitFor(() => cachedGraph("firstMethod"), "The first function was not graphed or cached");
  assert.equal(tabs().length, 1);
  const method = id => first.nodes.find(node => node.id === id)?.name;
  assert.ok(first.edges.some(edge => method(edge.source) === "secondMethod" && method(edge.target) === "firstMethod"), "Incoming calls appear");
  assert.ok(first.edges.some(edge => method(edge.source) === "firstMethod" && method(edge.target) === "calculateTotal"), "Calls across files appear");

  await vscode.commands.executeCommand(command, source.uri);
  assert.equal(tabs().length, 1, "Opening the same file reuses its graph tab");
  await vscode.window.showTextDocument(source, { viewColumn: editor.viewColumn });
  editor.selection = new vscode.Selection(7, 12, 7, 12);
  const second = await waitFor(() => cachedGraph("secondMethod"), "Moving the caret did not change the graph focus");
  assert.equal(second.nodes.find(node => node.id === second.focusId).name, "secondMethod");

  editor.selection = new vscode.Selection(11, 9, 11, 9);
  const leaf = await waitFor(() => cachedGraph("leaf"), "A function with zero calls should still have a graph");
  assert.equal(leaf.edges.length, 0);

  // A graph follows the source editor group when navigation changes files.
  const totals = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace, "totals.ts"));
  const totalsEditor = await vscode.window.showTextDocument(totals, {
    viewColumn: editor.viewColumn,
    selection: new vscode.Range(0, 16, 0, 16),
    preview: false,
  });
  await waitFor(() => cachedGraph("calculateTotal"), "The graph did not follow the new active source file");
  await vscode.commands.executeCommand("unknotCode.clearCache");
  await vscode.window.showTextDocument(source, {
    viewColumn: totalsEditor.viewColumn,
    selection: new vscode.Range(7, 12, 7, 12),
    preview: false,
  });
  await waitFor(() => cachedGraph("secondMethod"), "The graph did not follow the previous source file");
  await vscode.commands.executeCommand("unknotCode.clearCache");
  await vscode.commands.executeCommand("workbench.action.navigateBack");
  await waitFor(() => vscode.window.activeTextEditor?.document.uri.toString() === totals.uri.toString(),
    "VS Code did not navigate back to the second source file");
  await waitFor(() => cachedGraph("calculateTotal"), "The graph did not follow VS Code Back");
  await vscode.commands.executeCommand("unknotCode.clearCache");
  await vscode.commands.executeCommand("workbench.action.navigateForward");
  await waitFor(() => vscode.window.activeTextEditor?.document.uri.toString() === source.uri.toString(),
    "VS Code did not navigate forward to the first source file");
  await waitFor(() => cachedGraph("secondMethod"), "The graph did not follow VS Code Forward");

  const cProvider = vscode.languages.registerDocumentSymbolProvider({ language: "c", scheme: "file" }, {
    provideDocumentSymbols() {
      const range = new vscode.Range(0, 0, 0, 24);
      return [new vscode.DocumentSymbol("nativeEntry", "", vscode.SymbolKind.Function, range, new vscode.Range(0, 4, 0, 15))];
    },
  });
  const cHierarchy = vscode.languages.registerCallHierarchyProvider({ language: "c", scheme: "file" }, {
    prepareCallHierarchy(document) {
      return new vscode.CallHierarchyItem(vscode.SymbolKind.Function, "nativeEntry", "", document.uri,
        new vscode.Range(0, 0, 0, 24), new vscode.Range(0, 4, 0, 15));
    },
    provideCallHierarchyIncomingCalls() { return []; },
    provideCallHierarchyOutgoingCalls() { return []; },
  });
  const cUri = vscode.Uri.joinPath(workspace, "sample.c");
  await vscode.workspace.fs.writeFile(cUri, Buffer.from("int nativeEntry() { }\n"));
  const cDocument = await vscode.workspace.openTextDocument(cUri);
  await vscode.languages.setTextDocumentLanguage(cDocument, "c");
  await vscode.commands.executeCommand(command, cUri);
  await waitFor(() => cachedGraph("nativeEntry"), "A C file with a call hierarchy provider should open a graph");
  assert.equal(tabs().length, 2);
  cProvider.dispose();
  cHierarchy.dispose();

  for (const [name, content] of [["excluded.yaml", "name: order\n"], ["excluded.json", "{}"], ["excluded.jsonc", "{}"], ["excluded.sql", "select 1;"], ["empty.ts", "// No functions\n"], ["outside.py", "def unsupported():\n    pass\n"]]) {
    const uri = vscode.Uri.joinPath(workspace, name);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    await vscode.commands.executeCommand(command, uri);
    assert.equal(tabs().length, 2, `${name} should not open a graph`);
  }

  console.log("Passed: TypeScript call hierarchy, first method, caret sync, SQLite snapshots, graph tab reuse, and unsupported files.");
};
