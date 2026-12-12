import { posix } from "node:path";
import * as vscode from "vscode";
import { GraphCache } from "./cache";
import { graphViewType, graphWebviewOptions, GraphPanel, revealDeclaration } from "./panel";
import { editorRange, isCandidate, LanguageProviders, symbolAt, type Support } from "./providers";
import type { SymbolNode } from "./protocol";
import { GraphTelemetry } from "./telemetry";

interface Assessment {
  document: vscode.TextDocument;
  version: number;
  pending: Promise<Support>;
  result?: Support;
  checkedAt: number;
}

class CallGraphs implements vscode.Disposable {
  private readonly providers = new LanguageProviders();
  private readonly cache: GraphCache;
  private readonly telemetry: GraphTelemetry;
  private readonly assessments = new Map<string, Assessment>();
  private readonly panels = new Map<string, GraphPanel>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly checks = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cursorMarker = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("unknotCode.cursorBackground"),
    borderColor: new vscode.ThemeColor("unknotCode.cursorBorder"),
    borderStyle: "solid",
    borderWidth: "0 0 0 2px",
  });
  private readonly functionMarker = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground"),
  });
  private readonly subscriptions: vscode.Disposable[];
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private markedFunction?: { editor: vscode.TextEditor; range: vscode.Range };
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.cache = new GraphCache((context.storageUri ?? context.globalStorageUri)?.fsPath);
    this.telemetry = new GraphTelemetry(context.extension.packageJSON.version);
    const watchedFiles = vscode.workspace.createFileSystemWatcher("**/*");
    const openCommand = vscode.commands.registerCommand("unknotCode.openGraph", (uri?: unknown) => this.open(uri));
    this.subscriptions = [
      openCommand,
      vscode.commands.registerCommand("unknotCode.clearCache", () => this.clearCache()),
      vscode.window.registerWebviewPanelSerializer(graphViewType, {
        deserializeWebviewPanel: (panel, state: unknown) => this.restore(panel, state),
      }),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        this.updateMenus();
        if (editor) {
          this.checkEditor(editor);
          for (const panel of this.panels.values()) void panel.follow(editor);
        }
        this.updateMarkers();
      }),
      vscode.window.onDidChangeVisibleTextEditors(editors => {
        for (const editor of editors) this.checkEditor(editor);
        this.updateMarkers();
      }),
      vscode.window.onDidChangeTextEditorSelection(event => this.selectionChanged(event.textEditor)),
      vscode.workspace.onDidOpenTextDocument(document => {
        if (vscode.window.visibleTextEditors.some(editor => editor.document === document)) this.scheduleCheck(document);
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        const id = document.uri.toString();
        this.assessments.delete(id);
        clearTimeout(this.checks.get(id));
        this.checks.delete(id);
        this.updateMenus();
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (!event.contentChanges.length || !isCandidate(event.document)) return;
        if (this.markedFunction?.editor.document === event.document) this.clearFunctionMarker();
        this.scheduleCheck(event.document);
        this.scheduleRefresh();
      }),
      vscode.extensions.onDidChange(() => this.invalidate()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.invalidate()),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("unknotCode.highlightCursorLine")) this.updateMarkers();
      }),
      watchedFiles,
      watchedFiles.onDidCreate(() => this.scheduleRefresh()),
      watchedFiles.onDidChange(() => this.scheduleRefresh()),
      watchedFiles.onDidDelete(() => this.scheduleRefresh()),
      this.cursorMarker,
      this.functionMarker,
      this.telemetry,
    ];
    for (const editor of vscode.window.visibleTextEditors) this.checkEditor(editor);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.checks.values()) clearTimeout(timer);
    clearTimeout(this.refreshTimer);
    for (const panel of this.panels.values()) panel.panel.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
    void this.cache.close().catch(() => undefined);
  }

  private async open(uri?: unknown): Promise<void> {
    const source = uri === undefined ? vscode.window.activeTextEditor?.document.uri : uri instanceof vscode.Uri ? uri : undefined;
    if (!source) return;
    const id = source.toString();
    const pending = this.opening.get(id);
    if (pending) return pending;
    const opening = this.openFile(source).finally(() => this.opening.delete(id));
    this.opening.set(id, opening);
    return opening;
  }

  private async openFile(uri: vscode.Uri): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const version = document.version;
      const support = await this.check(document, true);
      if (this.disposed || document.isClosed) return;
      if (!support.supported) {
        void vscode.window.showInformationMessage(support.reason);
        return;
      }
      const existing = this.panels.get(uri.toString());
      if (existing) {
        existing.panel.reveal();
        return;
      }
      const source = await vscode.window.showTextDocument(document, { preview: false });
      if (this.disposed) return;
      if (version !== document.version) {
        void vscode.window.showInformationMessage("The file changed during the support check. Try again.");
        return;
      }
      const panel = vscode.window.createWebviewPanel(graphViewType, `Graph: ${posix.basename(uri.path)}`,
        vscode.ViewColumn.Beside, graphWebviewOptions(this.context.extensionUri));
      this.attach(panel, document, support.nodes[0], source.viewColumn);
      this.telemetry.track({ name: "graph_opened" });
    } catch {
      if (!this.disposed) void vscode.window.showWarningMessage("UnKnot Code could not open the source file.");
    }
  }

  private async restore(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    try {
      if (!state || typeof state !== "object" || !("uri" in state) || typeof state.uri !== "string") {
        panel.dispose();
        return;
      }
      const uri = vscode.Uri.parse(state.uri, true);
      const document = await vscode.workspace.openTextDocument(uri);
      const support = await this.check(document);
      if (this.disposed || !support.supported || this.panels.has(uri.toString())) {
        panel.dispose();
        return;
      }
      panel.webview.options = graphWebviewOptions(this.context.extensionUri);
      const source = vscode.window.visibleTextEditors.find(editor => editor.document === document);
      this.attach(panel, document, support.nodes[0], source?.viewColumn);
    } catch {
      panel.dispose();
    }
  }

  private attach(panel: vscode.WebviewPanel, document: vscode.TextDocument, focus: SymbolNode, column?: vscode.ViewColumn): void {
    const session = new GraphPanel(panel, document.uri, document, focus, column, {
      extensionUri: this.context.extensionUri,
      providers: this.providers,
      cache: this.cache,
      telemetry: this.telemetry,
      reveal: async (node, column) => {
        const editor = await revealDeclaration(node, column);
        this.clearFunctionMarker();
        const range = editorRange(node.range);
        this.markedFunction = { editor, range };
        editor.setDecorations(this.functionMarker, [range]);
        return editor;
      },
      closed: session => {
        this.panels.delete(session.initialUri.toString());
        this.updateMarkers();
      },
    });
    this.panels.set(document.uri.toString(), session);
    this.updateMarkers();
  }

  private check(document: vscode.TextDocument, force = false): Promise<Support> {
    if (!isCandidate(document)) return this.providers.check(document, () => !this.disposed);
    const id = document.uri.toString();
    const existing = this.assessments.get(id);
    if (existing?.document === document && existing.version === document.version
      && (!existing.result || !force && (existing.result.supported || Date.now() - existing.checkedAt < 250))) {
      return existing.pending;
    }
    if (existing?.result && !existing.result.supported) this.providers.invalidate(document);

    const version = document.version;
    const valid = () => !this.disposed && !document.isClosed
      && this.assessments.get(id) === entry && document.version === version;
    const pending = this.providers.check(document, valid).then(result => {
      if (!valid()) return { supported: false, reason: "The file changed during the support check. Try again." } as const;
      entry.result = result;
      entry.checkedAt = Date.now();
      this.updateMenus();
      this.updateMarkers();
      return result;
    });
    const entry: Assessment = { document, version, pending, checkedAt: 0 };
    this.assessments.set(id, entry);
    return pending;
  }

  private scheduleCheck(document: vscode.TextDocument, attempts = 2, delay = 240): void {
    if (this.disposed || !isCandidate(document)) return;
    const id = document.uri.toString();
    clearTimeout(this.checks.get(id));
    this.checks.set(id, setTimeout(() => {
      this.checks.delete(id);
      void this.check(document).then(result => {
        if (!result.supported && attempts > 0 && !document.isClosed
          && vscode.window.visibleTextEditors.some(editor => editor.document === document)
          && !this.checks.has(id)) this.scheduleCheck(document, attempts - 1, attempts === 2 ? 900 : 2800);
      });
    }, delay));
  }

  private checkEditor(editor: vscode.TextEditor): void {
    this.scheduleCheck(editor.document, 2, 50);
  }

  private updateMenus(): void {
    if (this.disposed) return;
    const resources = [...this.assessments.values()]
      .filter(entry => entry.result?.supported && !entry.document.isClosed && entry.version === entry.document.version)
      .map(entry => entry.document.uri.toString());
    const active = vscode.window.activeTextEditor?.document;
    void vscode.commands.executeCommand("setContext", "unknotCode.graphResources", resources);
    void vscode.commands.executeCommand("setContext", "unknotCode.activeGraphSupported", !!active && resources.includes(active.uri.toString()));
  }

  private selectionChanged(editor: vscode.TextEditor): void {
    const cursor = editor.selection.active;
    if (this.markedFunction?.editor === editor && !this.markedFunction.range.contains(cursor)) this.clearFunctionMarker();
    this.updateMarkers();
    for (const panel of this.panels.values()) void panel.follow(editor);
    const assessment = this.assessments.get(editor.document.uri.toString());
    if (isCandidate(editor.document) && !assessment?.result?.supported
      && !this.checks.has(editor.document.uri.toString()) && (!assessment || Date.now() - assessment.checkedAt > 3000)) {
      this.scheduleCheck(editor.document);
    }
  }

  private updateMarkers(): void {
    if (this.disposed) return;
    const panels = [...this.panels.values()];
    for (const editor of vscode.window.visibleTextEditors) {
      const enabled = vscode.workspace.getConfiguration("unknotCode", editor.document.uri).get("highlightCursorLine", true);
      const assessment = this.assessments.get(editor.document.uri.toString());
      const position = editor.selection.active;
      const paired = enabled && panels.some(panel => panel.follows(editor));
      const focus = paired && assessment?.version === editor.document.version && assessment.result?.supported
        && symbolAt(assessment.result.nodes, position);
      editor.setDecorations(this.cursorMarker, focus ? [editor.document.lineAt(position.line).range] : []);
    }
    const marked = this.markedFunction;
    if (marked && !panels.some(panel => panel.follows(marked.editor))) {
      this.clearFunctionMarker();
    }
  }

  private clearFunctionMarker(): void {
    this.markedFunction?.editor.setDecorations(this.functionMarker, []);
    this.markedFunction = undefined;
  }

  private scheduleRefresh(): void {
    if (this.disposed || !this.panels.size) return;
    for (const panel of this.panels.values()) panel.markStale();
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      for (const panel of this.panels.values()) void panel.refresh();
    }, 300);
  }

  private invalidate(): void {
    this.providers.invalidate();
    this.assessments.clear();
    this.updateMenus();
    for (const editor of vscode.window.visibleTextEditors) this.checkEditor(editor);
    this.scheduleRefresh();
  }

  private async clearCache(): Promise<void> {
    try {
      await this.cache.clear();
      void vscode.window.showInformationMessage("UnKnot Code graph cache cleared.");
    } catch {
      void vscode.window.showWarningMessage("UnKnot Code could not clear the graph cache.");
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(new CallGraphs(context));
}
