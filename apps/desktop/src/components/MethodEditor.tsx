import Editor from "@monaco-editor/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { editor as MonacoEditor } from "monaco-editor";
import type { MethodNode, MethodSource, SourceLocation } from "../domain/method";
import { backend } from "../api/client";

export function MethodEditor({
  reveal,
  baselineLabel,
  method,
  source,
  projectId,
  onSave,
  draft,
  onDraft,
  onReload,
}: {
  reveal?: { location: SourceLocation; nonce: number };
  baselineLabel?: string;
  method: MethodNode | null;
  source: MethodSource | null;
  projectId: string;
  onSave: (code: string) => Promise<void>;
  draft: string | null;
  onDraft: (code: string) => void;
  onReload: () => boolean;
}) {
  const saveTimer = useRef<number>();
  const provider = useRef<{ dispose(): void }>();
  const content = useRef<HTMLDivElement>(null);
  const editorInstance = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const historicalRef = useRef(!!baselineLabel); historicalRef.current = !!baselineLabel;
  const projectRef = useRef(projectId); projectRef.current = projectId;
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
  const [editorReady, setEditorReady] = useState(false);
  useEffect(() => {
    const editor = editorInstance.current;
    if (!editorReady || !editor || !source || !reveal || baselineLabel) return;
    const startLineNumber = reveal.location.start_line - source.start_line + 1;
    const endLineNumber = reveal.location.end_line - source.start_line + 1;
    if (startLineNumber < 1 || endLineNumber < startLineNumber || endLineNumber > source.code.split(/\r?\n/).length) return;
    const range = { startLineNumber, endLineNumber, startColumn: reveal.location.start_column, endColumn: reveal.location.end_column };
    editor.setSelection(range); editor.revealRangeInCenter(range); editor.focus();
  }, [editorReady, source, reveal, baselineLabel]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (baselineLabel || draft === null || !method || !source) return;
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
  }, [draft, method?.id, projectId, source?.version, baselineLabel]);
  const change = (code: string | undefined) => {
    if (!historicalRef.current && code !== undefined && method) onDraft(code);
  };
  return (
    <aside className={`method-editor${baselineLabel ? " method-editor--historical" : ""}`}>
      {baselineLabel && <div className="baseline-label">{baselineLabel}</div>}
      <div className="editor-heading">
        <span>
          {method ? method.fully_qualified_name : "No method selected"}
        </span>
        {saving && <em>Saving…</em>}
        {method && <button onClick={() => {
          if (onReload()) window.clearTimeout(saveTimer.current);
        }} disabled={saving || !!baselineLabel}>Reload source</button>}
      </div>
      <div className="editor-content" ref={content}>
        {method && source ? (
          <Editor
            height="100%"
            language="csharp"
            theme="vs-dark"
            value={draft ?? source.code}
            onChange={change}
            onMount={(editor, monaco) => {
              editorInstance.current = editor;
              setEditorReady(true);
              editor.onDidDispose(() => {
                if (editorInstance.current === editor) editorInstance.current = null;
              });
              const element = content.current;
              if (element && element.clientWidth > 0 && element.clientHeight > 0) {
                editor.layout({ width: element.clientWidth, height: element.clientHeight });
              }
              provider.current?.dispose();
              provider.current = monaco.languages.registerCompletionItemProvider("csharp", {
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
