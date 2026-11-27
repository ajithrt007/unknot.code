import type * as Monaco from "monaco-editor";
import type { EditorMetadata, EditorRange, MethodSource, SemanticKind } from "../domain/method";

export const semanticKinds: SemanticKind[] = ["class", "interface", "struct", "enum", "typeParameter", "method", "property", "field", "parameter", "variable", "namespace", "enumMember"];
const colors = ["4EC9B0", "B8D7A3", "86C691", "B8D7A3", "B8D7A3", "DCDCAA", "9CDCFE", "9CDCFE", "9CDCFE", "9CDCFE", "D4D4D4", "4FC1FF"];

export function defineCodeTheme(monaco: typeof Monaco): void {
  monaco.editor.defineTheme("unknot-dark", {
    base: "vs-dark", inherit: true,
    rules: semanticKinds.map((token, index) => ({ token, foreground: colors[index] })),
    colors: {},
  });
}

export function snippetRange(range: EditorRange, source: MethodSource, lines = source.code.split("\n")): Monaco.IRange | null {
  const start = range.start_line - source.start_line + 1;
  const end = range.end_line - source.start_line + 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length
    || !Number.isInteger(range.start_column) || !Number.isInteger(range.end_column)
    || range.start_column < 1 || range.end_column < 1
    || range.start_column > lines[start - 1].length + 1 || range.end_column > lines[end - 1].length + 1
    || (start === end && range.end_column <= range.start_column)) return null;
  return { startLineNumber: start, startColumn: range.start_column, endLineNumber: end, endColumn: range.end_column };
}

export function encodeSemanticTokens(source: MethodSource): Uint32Array {
  const lines = source.code.split("\n");
  const tokens = (source.editor_metadata?.version === 1 ? source.editor_metadata.tokens : [])
    .map(token => ({ range: snippetRange(token, source, lines), kind: semanticKinds.indexOf(token.kind) }))
    .filter((token): token is { range: Monaco.IRange; kind: number } => token.range !== null && token.kind >= 0)
    .sort((a, b) => a.range.startLineNumber - b.range.startLineNumber || a.range.startColumn - b.range.startColumn);
  const data: number[] = [];
  let previousLine = 0, previousColumn = 0, previousEnd = 0;
  for (const { range, kind } of tokens) {
    const line = range.startLineNumber - 1, column = range.startColumn - 1;
    if (range.endLineNumber !== range.startLineNumber || (line === previousLine && column < previousEnd)) continue;
    data.push(line - previousLine, line === previousLine ? column - previousColumn : column, range.endColumn - range.startColumn, kind, 0);
    previousLine = line; previousColumn = column; previousEnd = range.endColumn - 1;
  }
  return new Uint32Array(data);
}

export function attachSemantics(editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco,
  source: MethodSource, navigate: (id: string) => void): () => void {
  const model = editor.getModel();
  if (!model) return () => {};
  const metadata: EditorMetadata | undefined = source.editor_metadata?.version === 1 ? source.editor_metadata : undefined;
  const lines = source.code.split("\n");
  const references = (metadata?.references ?? []).flatMap(reference => {
    const range = snippetRange(reference, source, lines);
    return range ? [{ range, id: reference.target_id }] : [];
  });
  const provider = monaco.languages.registerDocumentSemanticTokensProvider(model.getLanguageId?.() ?? "csharp", {
    getLegend: () => ({ tokenTypes: semanticKinds, tokenModifiers: [] }),
    provideDocumentSemanticTokens: candidate => candidate === model ? { data: encodeSemanticTokens(source) } : null,
    releaseDocumentSemanticTokens: () => {},
  });
  const decorations = editor.createDecorationsCollection();
  let position: Monaco.IPosition | null = null;
  const referenceAt = (at: Monaco.IPosition | null) => at && references.find(({ range }) =>
    (at.lineNumber > range.startLineNumber || (at.lineNumber === range.startLineNumber && at.column >= range.startColumn))
    && (at.lineNumber < range.endLineNumber || (at.lineNumber === range.endLineNumber && at.column < range.endColumn)));
  const highlight = (modifier: boolean) => {
    const reference = modifier && referenceAt(position);
    decorations.set(reference ? [{ range: reference.range, options: { inlineClassName: "method-reference-link" } }] : []);
  };
  const move = editor.onMouseMove(event => {
    position = event.target.type === monaco.editor.MouseTargetType.CONTENT_TEXT ? event.target.position : null;
    highlight(event.event.ctrlKey || event.event.metaKey);
  });
  const leave = editor.onMouseLeave(() => { position = null; highlight(false); });
  const down = editor.onMouseDown(event => {
    if (!event.event.leftButton || !(event.event.ctrlKey || event.event.metaKey)
      || event.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return;
    const reference = referenceAt(event.target.position);
    if (!reference) return;
    event.event.preventDefault();
    navigate(reference.id);
  });
  const key = (event: KeyboardEvent) => highlight(event.ctrlKey || event.metaKey);
  const blur = () => { position = null; highlight(false); };
  window.addEventListener("keydown", key);
  window.addEventListener("keyup", key);
  window.addEventListener("blur", blur);
  return () => {
    provider.dispose(); move.dispose(); leave.dispose(); down.dispose(); decorations.clear();
    window.removeEventListener("keydown", key);
    window.removeEventListener("keyup", key);
    window.removeEventListener("blur", blur);
  };
}
