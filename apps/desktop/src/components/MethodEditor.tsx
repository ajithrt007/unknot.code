import { attachSemantics, defineCodeTheme, snippetRange } from "../editor/semantics";
import Editor from "@monaco-editor/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { useExplanations } from "../explanations/useExplanations";
import type { editor as MonacoEditor } from "monaco-editor";
import type { MethodNode, MethodSource, SourceLocation } from "../domain/method";
import { ToolbarIcon } from "./ToolbarIcon";
import { backend } from "../api/client";

export function MethodEditor({
  baselineLabel,
  method,
  aiEnabled,
  source,
  projectId,
  revision,
  explanationReady,
  visible,
  onSave,
  draft,
  onDraft,
  onReload,
  onNavigate,
  reveal,
}: {
  baselineLabel?: string;
  method: MethodNode | null;
  aiEnabled: boolean;
  source: MethodSource | null;
  projectId: string;
  revision: string;
  explanationReady: boolean;
  visible: boolean;
  onSave: (code: string) => Promise<void>;
  draft: string | null;
  onDraft: (code: string) => void;
  onReload: () => boolean;
  onNavigate: (id: string) => void;
  reveal?: { location: SourceLocation; nonce: number } | null;
}) {
  const historical = !!baselineLabel || !!method?.id.startsWith("baseline:");
  const historicalRef = useRef(historical); historicalRef.current = historical;
  const saveTimer = useRef<number>();
  const provider = useRef<{ dispose(): void }>();
  const content = useRef<HTMLDivElement>(null);
  const editorInstance = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const projectRef = useRef(projectId); projectRef.current = projectId;
  const navigateRef = useRef(onNavigate); navigateRef.current = onNavigate;
  const saveRef = useRef(onSave); saveRef.current = onSave;
  const savesInFlight = useRef(0);
  useEffect(() => () => provider.current?.dispose(), []);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    // Measure the constrained grid cell, not Monaco's content-sized DOM node.
    // This rewraps lines on shrinking, window resizing, and reopening the panel.
    const observer = new ResizeObserver(() => {
      if (element.clientWidth > 0 && element.clientHeight > 0) {
        editorInstance.current?.layout({ width: element.clientWidth, height: element.clientHeight });
      }
    });
    observer.observe(element);
    return () => { observer.disconnect(); editorInstance.current = null; };
  }, []);
  const [saving, setSaving] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  useEffect(() => {
    const editor = editorInstance.current;
    if (historical || !editorReady || !editor || !source || !reveal || !visible || draft !== null) return;
    const range = snippetRange(reveal.location, source);
    if (!range) return;
    editor.setSelection(range);
    editor.revealRangeInCenter(range);
    editor.focus();
  }, [reveal, source, editorReady, visible, draft, historical]);
  const [explanationEditor, setExplanationEditor] = useState<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const [monacoApi, setMonacoApi] = useState<typeof Monaco | null>(null);
  useEffect(() => {
    if (historical || !explanationEditor || !monacoApi || !source || draft !== null || !explanationReady) return;
    return attachSemantics(explanationEditor, monacoApi, source, id => navigateRef.current(id));
  }, [explanationEditor, monacoApi, source, method?.id, projectId, revision, draft, explanationReady, historical]);
  const explanation = useExplanations(!historical && method && source && explanationReady && draft === null ? {
    project_id: projectId, id: method.id, revision, source_version: source.version,
  } : null, explanationEditor, monacoApi, source?.start_line ?? 1, visible, aiEnabled);
  useEffect(() => {
    if (historical || draft === null || !method || !source) return;
    const save = saveRef.current;
    saveTimer.current = window.setTimeout(async () => {
      savesInFlight.current++;
      setSaving(true);
      try {
        await save(draft);
      } catch {
        // Workspace displays the save error; prevent an unhandled promise.
      } finally {
        savesInFlight.current--;
        setSaving(savesInFlight.current > 0);
      }
    }, 500);
    return () => window.clearTimeout(saveTimer.current);
  }, [draft, method?.id, projectId, source?.version, historical]);
  const change = (code: string | undefined) => {
    if (!historicalRef.current && code !== undefined && method) onDraft(code);
  };
  return (
    <aside className={`method-editor${explanation ? " method-editor--explanation" : ""}${baselineLabel ? " method-editor--historical" : ""}`}>
      {baselineLabel && <div className="baseline-label">{baselineLabel}</div>}
      <div className="editor-heading">
        <span>
          {method ? method.fully_qualified_name : "No method selected"}
        </span>
        {saving && <em>Saving…</em>}
        {method && <div className="editor-actions">
          <button type="button" title="Unfold all" aria-label="Unfold all" disabled={!source || !editorReady}
            onClick={() => { void editorInstance.current?.getAction("editor.unfoldAll")?.run(); }}>
            <ToolbarIcon name="expand" />
          </button>
          <button type="button" title="Fold all" aria-label="Fold all" disabled={!source || !editorReady}
            onClick={() => { void editorInstance.current?.getAction("editor.foldAll")?.run(); }}>
            <ToolbarIcon name="collapse" />
          </button>
          <button type="button" title="Reload source" aria-label="Reload source" onClick={() => {
            if (onReload()) window.clearTimeout(saveTimer.current);
          }} disabled={saving || historical}>
            <ToolbarIcon name="reload" />
          </button>
        </div>}
      </div>
      {explanation && <div className="local-explanation-summary" aria-live="polite">
        {explanation.lines ? explanation.lines.map((line, index) => <div key={index}>{line}</div>)
          : <div className={explanation.error ? "local-explanation-error" : ""}>{explanation.error ?? "Explaining method locally…"}</div>}
        {explanation.error && <button type="button" onClick={explanation.retry}>Retry explanation</button>}
      </div>}
      <div className="editor-content" ref={content}>
        {method && source ? (
          <Editor
            height="100%"
            language={(method.file_path ?? "").toLowerCase().endsWith(".py") ? "python" : "csharp"}
            theme="unknot-dark"
            beforeMount={defineCodeTheme}
            value={draft ?? source.code}
            onChange={change}
            onMount={(editor, monaco) => {
              editorInstance.current = editor;
              setExplanationEditor(editor);
              setMonacoApi(monaco);
              setEditorReady(true);
              editor.onDidDispose(() => {
                if (editorInstance.current === editor) {
                  editorInstance.current = null;
                  setEditorReady(false);
                  setExplanationEditor(null);
                }
              });
              const element = content.current;
              if (element && element.clientWidth > 0 && element.clientHeight > 0) {
                editor.layout({ width: element.clientWidth, height: element.clientHeight });
              }
              provider.current?.dispose();
              provider.current = monaco.languages.registerCompletionItemProvider((method.file_path ?? "").toLowerCase().endsWith(".py") ? "python" : "csharp", {
                async provideCompletionItems(model, position, _context, token) {
                  if (historicalRef.current || model !== editor.getModel()) return { suggestions: [] };
                  const word = model.getWordUntilPosition(position);
                  const range = {
                    startLineNumber: position.lineNumber,
                    endLineNumber: position.lineNumber,
                    startColumn: word.startColumn,
                    endColumn: word.endColumn,
                  };
                  const project = projectRef.current;
                  const methods = await backend.completeMethodName(project, word.word).catch(() => []);
                  if (historicalRef.current || token.isCancellationRequested || project !== projectRef.current) return { suggestions: [] };
                  return {
                    suggestions: methods.map((candidate) => ({
                      label: candidate.display_name,
                      kind: monaco.languages.CompletionItemKind.Method,
                      insertText: candidate.name,
                      detail: candidate.fully_qualified_name,
                      range,
                    })),
                  };
                },
              });
            }}
            options={{
              readOnly: true,
              "semanticHighlighting.enabled": true,
              folding: true,
              minimap: { enabled: false },
              lineNumbers: (value) =>
                String(Number(value) + source.start_line - 1),
              scrollBeyondLastLine: false,
              fontSize: 13,
              padding: { top: 12 },
              wordWrap: "on",
              automaticLayout: false,
            }}
          />
        ) : (
          <div className="editor-empty">
            Select a method in the graph or explorer to inspect its code.
          </div>
        )}
      </div>
    </aside>
  );
}
