import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { cacheKey, type GraphCache } from "./cache";
import { editorRange, isCandidate, symbolAt, type LanguageProviders } from "./providers";
import type { CallGraph, GraphMessage, HostMessage, SymbolNode } from "./protocol";
import type { GraphTelemetry } from "./telemetry";

export const graphViewType = "unknotCode.callGraph";

function escapeAttribute(text: string): string {
  return text.replace(/[&<>"']/g, character => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!
  ));
}

function isGraphMessage(value: unknown): value is GraphMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  switch (value.type) {
    case "ready":
    case "retry":
    case "pan":
      return true;
    case "openNode":
      return "id" in value && typeof value.id === "string";
    default:
      return false;
  }
}

interface PanelServices {
  extensionUri: vscode.Uri;
  providers: LanguageProviders;
  cache: GraphCache;
  telemetry: GraphTelemetry;
  reveal(node: SymbolNode, column: vscode.ViewColumn | undefined): Promise<vscode.TextEditor>;
  closed(panel: GraphPanel): void;
}

export class GraphPanel {
  private document: vscode.TextDocument;
  private focus: SymbolNode;
  private sourceColumn: vscode.ViewColumn | undefined;
  private revision = 0;
  private navigation = 0;
  private followRevision = 0;
  private message: HostMessage = { type: "loading" };
  private liveGraph?: CallGraph;
  private panned = false;
  private closed = false;
  private jumps = 0;

  constructor(
    readonly panel: vscode.WebviewPanel,
    readonly initialUri: vscode.Uri,
    document: vscode.TextDocument,
    focus: SymbolNode,
    column: vscode.ViewColumn | undefined,
    private readonly services: PanelServices,
  ) {
    this.document = document;
    this.focus = focus;
    this.sourceColumn = column;
    this.panel.webview.onDidReceiveMessage(value => {
      if (isGraphMessage(value)) void this.receive(value).catch(() => {
        if (!this.closed) this.publish({ type: "status", text: "The call graph could not complete this action. Try again." });
      });
    });
    this.panel.onDidDispose(() => {
      this.closed = true;
      this.revision++;
      this.services.closed(this);
    });
    this.panel.webview.html = this.html();
    void this.load(true);
  }

  follows(editor: vscode.TextEditor): boolean {
    return this.panel.visible && isCandidate(editor.document)
      && (this.sourceColumn === undefined || editor.viewColumn === this.sourceColumn);
  }

  async follow(editor: vscode.TextEditor): Promise<void> {
    const followRevision = ++this.followRevision;
    if (this.jumps || !this.follows(editor) || vscode.window.activeTextEditor !== editor) return;
    const selection = editor.selection.active;
    const version = editor.document.version;
    const nodes = await this.services.providers.symbols(editor.document).catch(() => []);
    if (this.closed || this.jumps || followRevision !== this.followRevision || version !== editor.document.version
      || vscode.window.activeTextEditor !== editor
      || !this.follows(editor) || !selection.isEqual(editor.selection.active)) return;
    const focus = symbolAt(nodes, selection);
    if (!focus || focus.id === this.focus.id && focus.name === this.focus.name) return;
    this.document = editor.document;
    this.sourceColumn = editor.viewColumn;
    this.focus = focus;
    void this.load(false);
  }

  markStale(): void {
    this.revision++;
    const graph = this.liveGraph;
    if (!graph) return;
    this.liveGraph = undefined;
    this.publish({ type: "graph", graph, pending: true });
  }

  async refresh(): Promise<void> {
    const revision = ++this.revision;
    try {
      const document = await vscode.workspace.openTextDocument(this.document.uri);
      if (!isCandidate(document)) {
        if (revision === this.revision) this.publish({ type: "status", text: "Call graphs are unavailable for this file type." });
        return;
      }
      const version = document.version;
      const nodes = await this.services.providers.symbols(document);
      if (this.closed || revision !== this.revision || version !== document.version) return;
      const exact = nodes.find(node => node.id === this.focus.id && node.name === this.focus.name);
      const matches = nodes.filter(node => node.name === this.focus.name && node.detail === this.focus.detail);
      const focus = exact ?? (matches.length === 1 ? matches[0] : undefined) ?? nodes[0];
      if (!focus) {
        this.publish({ type: "status", text: "The language provider returned no functions or methods for this file." });
        return;
      }
      this.document = document;
      this.focus = focus;
      void this.load(false);
    } catch {
      if (!this.closed && revision === this.revision) this.publish({ type: "status", text: "The source file is unavailable." });
    }
  }

  private async receive(message: GraphMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.publish(this.message);
        break;
      case "retry":
        await this.refresh();
        break;
      case "pan":
        if (!this.panned && this.liveGraph) {
          this.panned = true;
          this.services.telemetry.track({ name: "graph_pan_used" });
        }
        break;
      case "openNode":
        await this.openNode(message.id);
        break;
    }
  }

  private async openNode(id: string): Promise<void> {
    const graph = this.liveGraph;
    const node = graph?.nodes.find(item => item.id === id);
    if (!node) return;
    const navigation = ++this.navigation;
    this.services.telemetry.track({ name: "graph_node_selected" });
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(node.uri));
    const version = document.version;
    const current = await this.services.providers.currentNode(node, document);
    if (this.closed || navigation !== this.navigation || this.liveGraph !== graph) return;
    if (!current || version !== document.version) {
      this.markStale();
      await this.refresh();
      return;
    }

    this.jumps++;
    try {
      const editor = await this.services.reveal(current, this.sourceColumn);
      if (this.closed || navigation !== this.navigation) return;
      this.document = editor.document;
      this.sourceColumn = editor.viewColumn;
      this.services.telemetry.track({ name: "graph_source_opened" });
      if (this.focus.id === current.id && this.liveGraph === graph) return;
      this.focus = current;
      void this.load(false);
    } finally {
      this.jumps--;
    }
  }

  private async load(useCache: boolean): Promise<void> {
    const revision = ++this.revision;
    const document = this.document;
    const focus = this.focus;
    const version = document.version;
    const current = () => !this.closed && revision === this.revision && !document.isClosed && version === document.version;
    const key = cacheKey(focus.id, document.getText());
    const started = performance.now();

    this.liveGraph = undefined;
    if (this.message.type === "graph" && this.message.graph.focusId === focus.id) {
      this.publish({ ...this.message, pending: true });
    } else {
      this.publish({ type: "loading" });
    }
    if (useCache) {
      const previous = await this.services.cache.read(key);
      if (current() && previous) this.publish({ type: "graph", graph: previous, pending: true });
    }
    if (!current()) return;
    const graph = await this.services.providers.graph(focus, current).catch(() => undefined);
    if (!current()) return;
    this.services.telemetry.track({
      name: "graph_load_completed",
      outcome: graph ? "success" : "unavailable",
      duration: performance.now() - started,
    });
    if (!graph) {
      const declaration = { focusId: focus.id, nodes: [focus], edges: [], limited: false };
      this.liveGraph = declaration;
      this.publish({ type: "graph", graph: declaration, pending: false, notice: "Calls unavailable for this function" });
      return;
    }
    this.liveGraph = graph;
    this.publish({ type: "graph", graph, pending: false });
    void this.services.cache.write(key, graph);
  }

  private publish(message: HostMessage): void {
    this.message = message;
    void this.panel.webview.postMessage(message);
  }

  private html(): string {
    const webview = this.panel.webview;
    const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.services.extensionUri, "dist", file));
    const nonce = randomBytes(24).toString("base64");
    const policy = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <link rel="stylesheet" href="${asset("graph.css")}">
    <title>UnKnot Code Call Graph</title>
  </head>
  <body>
    <div id="root" data-source="${escapeAttribute(this.initialUri.toString())}"></div>
    <script nonce="${nonce}" src="${asset("graph.js")}"></script>
  </body>
</html>`;
  }
}

export function graphWebviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")] };
}

export async function revealDeclaration(node: SymbolNode, column?: vscode.ViewColumn): Promise<vscode.TextEditor> {
  const declaration = editorRange(node.selection).start;
  const editor = await vscode.window.showTextDocument(vscode.Uri.parse(node.uri), {
    viewColumn: column,
    selection: new vscode.Range(declaration, declaration),
    preview: false,
  });
  editor.revealRange(editorRange(node.selection), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  return editor;
}
