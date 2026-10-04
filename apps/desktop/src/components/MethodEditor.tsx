import Editor from "@monaco-editor/react";
import { useEffect, useRef, useState } from "react";
import type { MethodNode, MethodSource } from "../domain/method";
import { backend } from "../api/client";

export function MethodEditor({
  method,
  source,
  projectId,
  onSave,
  draft,
  onDraft,
  onReload,
}: {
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
  const projectRef = useRef(projectId); projectRef.current = projectId;
  const saveRef = useRef(onSave); saveRef.current = onSave;
  const savesInFlight = useRef(0);
  useEffect(() => () => provider.current?.dispose(), []);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (draft === null || !method || !source) return;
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
  }, [draft, method?.id, projectId, source?.version]);
  const change = (code: string | undefined) => {
    if (code !== undefined && method) onDraft(code);
  };
  return (
    <aside className="method-editor">
      <div className="editor-heading">
        <span>
          {method ? method.fully_qualified_name : "No method selected"}
        </span>
        {saving && <em>Saving…</em>}
        {method && <button onClick={() => {
          if (onReload()) window.clearTimeout(saveTimer.current);
        }} disabled={saving}>Reload source</button>}
      </div>
      {method && source ? (
        <Editor
          height="100%"
          language="csharp"
          theme="vs-dark"
          value={draft ?? source.code}
          onChange={change}
          onMount={(editor, monaco) => {
            provider.current?.dispose();
            provider.current = monaco.languages.registerCompletionItemProvider("csharp", {
              async provideCompletionItems(model, position, _context, token) {
                if (model !== editor.getModel()) return { suggestions: [] };
                const word = model.getWordUntilPosition(position);
                const range = {
                  startLineNumber: position.lineNumber,
                  endLineNumber: position.lineNumber,
                  startColumn: word.startColumn,
                  endColumn: word.endColumn,
                };
                const project = projectRef.current;
                const methods = await backend.completeMethodName(project, word.word).catch(() => []);
                if (token.isCancellationRequested || project !== projectRef.current) return { suggestions: [] };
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
            readOnly: false,
            minimap: { enabled: false },
            lineNumbers: (value) =>
              String(Number(value) + source.start_line - 1),
            scrollBeyondLastLine: false,
            fontSize: 13,
            padding: { top: 12 },
            wordWrap: "on",
            automaticLayout: true,
          }}
        />
      ) : (
        <div className="editor-empty">
          Select a method in the graph or explorer to inspect and edit its code.
        </div>
      )}
    </aside>
  );
}
