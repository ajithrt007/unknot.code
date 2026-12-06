import * as vscode from "vscode";
import type { CallEdge, CallGraph, Point, SourceRange, SymbolNode } from "./protocol";

const excludedLanguages = new Set(["yaml", "json", "jsonc", "sql"]);
const excludedExtensions = /\.(?:ya?ml|jsonc?|sql)$/i;
const supportedSchemes = new Set(["file", "vscode-remote"]);
const callableKinds = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);
const maxProbeSymbols = 8;
const maxNodes = 100;
const maxEdges = 250;
const maxLookups = 35;

export type Support =
  | { supported: true; nodes: SymbolNode[] }
  | { supported: false; reason: string };

export function isCandidate(document: vscode.TextDocument): boolean {
  return supportedSchemes.has(document.uri.scheme)
    && !excludedLanguages.has(document.languageId)
    && !excludedExtensions.test(document.uri.path);
}

function point(position: vscode.Position): Point {
  return [position.line, position.character];
}

function range(value: vscode.Range): SourceRange {
  return [point(value.start), point(value.end)];
}

export function editorRange(value: SourceRange): vscode.Range {
  return new vscode.Range(...value[0], ...value[1]);
}

function symbolNode(uri: vscode.Uri, name: string, detail: string, full: vscode.Range, selection: vscode.Range): SymbolNode {
  return {
    id: JSON.stringify([uri.toString(), selection.start.line, selection.start.character]),
    uri: uri.toString(),
    file: vscode.workspace.asRelativePath(uri, true),
    name,
    detail,
    range: range(full),
    selection: range(selection),
  };
}

function fromItem(item: vscode.CallHierarchyItem): SymbolNode {
  return symbolNode(item.uri, item.name, item.detail ?? "", item.range, item.selectionRange);
}

export function symbolAt(nodes: readonly SymbolNode[], position: vscode.Position): SymbolNode | undefined {
  // Outlines list containing symbols ahead of their children.
  return nodes.findLast(node => {
    const full = editorRange(node.range);
    return full.start.isBeforeOrEqual(position)
      && (position.isBefore(full.end) || full.isEmpty && position.isEqual(full.start));
  });
}

function callHierarchyItem(items: vscode.CallHierarchyItem[] | undefined, node: SymbolNode) {
  return items?.find(item => item.uri.toString() === node.uri
    && item.selectionRange.start.isEqual(editorRange(node.selection).start));
}

export class LanguageProviders {
  private outlines = new WeakMap<vscode.TextDocument, { version: number; pending: Promise<SymbolNode[]> }>();
  private queue: Promise<unknown> = Promise.resolve();

  invalidate(document?: vscode.TextDocument): void {
    if (document) this.outlines.delete(document);
    else this.outlines = new WeakMap();
  }

  symbols(document: vscode.TextDocument): Promise<SymbolNode[]> {
    const last = this.outlines.get(document);
    if (last?.version === document.version) return last.pending;
    const pending = this.readSymbols(document.uri);
    this.outlines.set(document, { version: document.version, pending });
    const forget = () => {
      if (this.outlines.get(document)?.pending === pending) this.outlines.delete(document);
    };
    void pending.then(nodes => {
      if (!nodes.length) forget();
    }, forget);
    return pending;
  }

  async check(document: vscode.TextDocument, current: () => boolean): Promise<Support> {
    if (!isCandidate(document)) return { supported: false, reason: "Call graphs are unavailable for this file type." };
    const missing = { supported: false, reason: "The language provider returned no call hierarchy for this file." } as const;
    try {
      const nodes = await this.symbols(document);
      if (!nodes.length) return { supported: false, reason: "No functions or methods are available from the language provider." };
      for (const node of nodes.slice(0, maxProbeSymbols)) {
        if (!current()) break;
        const item = await this.run(() => current() ? this.prepare(node) : undefined);
        if (item) return { supported: true, nodes };
      }
    } catch {
      return missing;
    }
    return missing;
  }

  async currentNode(node: SymbolNode, document: vscode.TextDocument): Promise<SymbolNode | undefined> {
    const outline = await this.symbols(document);
    const symbol = outline.find(candidate => candidate.id === node.id && candidate.name === node.name);
    if (symbol) return symbol;
    const item = await this.run(() => this.prepare(node));
    return item?.name === node.name ? fromItem(item) : undefined;
  }

  async graph(focus: SymbolNode, current: () => boolean): Promise<CallGraph | undefined> {
    const nodes = new Map([[focus.id, focus]]);
    const edges = new Map<string, CallEdge>();
    const queue = [{ node: focus, level: 0 }];
    let limited = false;
    let lookups = 0;

    const addCall = (node: SymbolNode, item: vscode.CallHierarchyItem, incoming: boolean, sites: readonly vscode.Range[], level: number) => {
      if (!supportedSchemes.has(item.uri.scheme)) return;
      const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(focus.uri));
      if (root && !vscode.workspace.getWorkspaceFolder(item.uri)) return;
      const other = fromItem(item);
      const source = incoming ? other.id : node.id;
      const target = incoming ? node.id : other.id;
      const key = JSON.stringify([source, target]);
      const previous = edges.get(key);
      if (previous) {
        const known = new Set(previous.sites.map(site => JSON.stringify(site)));
        for (const location of sites.map(range)) {
          const key = JSON.stringify(location);
          if (known.has(key)) continue;
          known.add(key);
          previous.sites.push(location);
        }
        return;
      }
      if ((!nodes.has(other.id) && nodes.size === maxNodes) || edges.size === maxEdges) {
        limited = true;
        return;
      }
      if (!nodes.has(other.id)) {
        nodes.set(other.id, other);
        queue.push({ node: other, level: level + 1 });
      }
      edges.set(key, { source, target, sites: sites.map(range) });
    };

    for (const { node, level } of queue) {
      if (!current()) return;
      if (level >= 1) continue;
      if (lookups++ === maxLookups) {
        limited = true;
        break;
      }
      const result = await this.run(async () => {
        if (!current()) return;
        const item = await this.prepare(node);
        if (!item || !current()) return;
        // VS Code keeps call hierarchy items in short-lived provider sessions.
        const [incoming, outgoing] = await Promise.all([
          vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>("vscode.provideIncomingCalls", item),
          vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", item),
        ]);
        return { incoming: incoming ?? [], outgoing: outgoing ?? [] };
      });
      if (!current()) return;
      if (!result) {
        if (level === 0) return;
        continue;
      }
      for (const call of result.incoming) addCall(node, call.from, true, call.fromRanges, level);
      for (const call of result.outgoing) addCall(node, call.to, false, call.fromRanges, level);
    }

    return {
      focusId: focus.id,
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      limited,
    };
  }

  private async readSymbols(uri: vscode.Uri): Promise<SymbolNode[]> {
    const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
      "vscode.executeDocumentSymbolProvider", uri,
    );
    const nodes: SymbolNode[] = [];
    const visit = (symbol: vscode.DocumentSymbol | vscode.SymbolInformation, container = "") => {
      if ("children" in symbol) {
        if (callableKinds.has(symbol.kind)) {
          nodes.push(symbolNode(uri, symbol.name, symbol.detail || container, symbol.range, symbol.selectionRange));
        }
        for (const child of symbol.children) visit(child, symbol.name);
      } else if (callableKinds.has(symbol.kind) && symbol.location.uri.toString() === uri.toString()) {
        const full = symbol.location.range;
        nodes.push(symbolNode(uri, symbol.name, symbol.containerName, full, new vscode.Range(full.start, full.start)));
      }
    };
    for (const symbol of symbols ?? []) visit(symbol);
    nodes.sort((a, b) => a.range[0][0] - b.range[0][0] || a.range[0][1] - b.range[0][1]
      || b.range[1][0] - a.range[1][0] || b.range[1][1] - a.range[1][1]);
    return [...new Map(nodes.map(node => [node.id, node])).values()];
  }

  private async prepare(node: SymbolNode): Promise<vscode.CallHierarchyItem | undefined> {
    const uri = vscode.Uri.parse(node.uri);
    const declaration = editorRange(node.selection).start;
    const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", uri, declaration);
    const exact = callHierarchyItem(items, node);
    // Some providers expose flat SymbolInformation with only a full declaration range.
    return exact ?? items?.find(item => item.uri.toString() === node.uri && item.name === node.name
      && editorRange(node.range).contains(item.selectionRange.start));
  }

  private run<T>(action: () => T | Promise<T>): Promise<T> {
    const pending = this.queue.then(action);
    this.queue = pending.catch(() => undefined);
    return pending;
  }
}
