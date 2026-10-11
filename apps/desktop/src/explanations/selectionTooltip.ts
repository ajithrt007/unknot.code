import type * as Monaco from "monaco-editor";
import type { ExplanationRequest, ExplanationResult, SelectionExplanationRequest } from "../domain/method";
import { ExplanationSession } from "./session";

interface Api {
  explainSelection: (request: SelectionExplanationRequest) => Promise<ExplanationResult>;
  cancelExplanation: (id: string) => Promise<void>;
}

export function attachSelectionTooltip(editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco,
  context: Omit<ExplanationRequest, "request_id">, startLine: number, api: Api): () => void {
  const element = document.createElement("div");
  element.className = "local-explanation-tooltip";
  element.setAttribute("role", "tooltip");
  element.setAttribute("aria-live", "polite");
  const session = new ExplanationSession(api.cancelExplanation);
  let position: Monaco.IPosition | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dismissed = false;
  const widget: Monaco.editor.IContentWidget = {
    getId: () => "unknot-code.selection-explanation",
    getDomNode: () => element,
    getPosition: () => position ? { position, preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.BELOW] } : null,
    allowEditorOverflow: false,
    suppressMouseDown: true,
  };
  editor.addContentWidget(widget);
  const clear = () => {
    clearTimeout(timer);
    session.cancel();
    position = null;
    element.replaceChildren();
    editor.layoutContentWidget(widget);
  };
  const display = (lines: string[]) => {
    element.replaceChildren(...lines.map(line => {
      const row = document.createElement("div");
      row.textContent = line;
      return row;
    }));
    editor.layoutContentWidget(widget);
  };
  const selectionChanged = () => {
    clear();
    dismissed = false;
    const selection = editor.getSelection();
    const model = editor.getModel();
    if (!selection || selection.isEmpty() || !model?.getValueInRange(selection).trim() || editor.getSelections()?.length !== 1) return;
    timer = setTimeout(() => {
      if (dismissed || editor.getModel() !== model) return;
      position = { lineNumber: selection.startLineNumber, column: selection.startColumn };
      display(["Explaining selection locally…"]);
      const request_id = crypto.randomUUID();
      void session.run(request_id, () => api.explainSelection({ ...context, request_id, selection: {
        start_line: startLine + selection.startLineNumber - 1, start_column: selection.startColumn,
        end_line: startLine + selection.endLineNumber - 1, end_column: selection.endColumn,
      } }), result => {
        if ("lines" in result) display(result.lines);
        else if (result.error.code !== "cancelled") display([result.error.message]);
        else clear();
      });
    }, 1000);
  };
  const updateWidth = () => {
    const width = `${Math.max(80, Math.min(360, editor.getLayoutInfo().contentWidth - 24))}px`;
    // Monaco's widget container has no intrinsic width. maxWidth alone lets
    // an absolutely positioned tooltip shrink to a few characters.
    element.style.width = width;
    element.style.maxWidth = width;
  };
  const listeners = [
    editor.onDidChangeCursorSelection(selectionChanged),
    editor.onDidChangeModelContent(clear),
    editor.onDidChangeModel(clear),
    editor.onDidScrollChange(() => editor.layoutContentWidget(widget)),
    editor.onDidLayoutChange(() => {
      updateWidth();
      editor.layoutContentWidget(widget);
    }),
    editor.onKeyDown(event => { if (event.keyCode === monaco.KeyCode.Escape) { dismissed = true; clear(); } }),
  ];
  updateWidth();
  selectionChanged();
  return () => {
    clear();
    listeners.forEach(listener => listener.dispose());
    editor.removeContentWidget(widget);
  };
}
