import { DiffEditor } from "@monaco-editor/react";
import { useEffect, useRef } from "react";
import type { editor as MonacoEditor } from "monaco-editor";
import type { MethodDiffSource, MethodNode } from "../domain/method";

function SourceComparison({ methodId, comparison }: { methodId: string; comparison: MethodDiffSource }) {
  const instance = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null);
  useEffect(() => () => {
    const editor = instance.current;
    const models = editor?.getModel();
    // Detach first: Monaco's diff worker may still be reading these models.
    editor?.setModel(null);
    models?.original.dispose(); models?.modified.dispose();
    instance.current = null;
  }, []);
  const python = (comparison.modified_path ?? comparison.original_path ?? "").toLowerCase().endsWith(".py");
  const extension = python ? "py" : "cs";
  return <DiffEditor
    height="100%" language={python ? "python" : "csharp"} theme="vs-dark"
    original={comparison.original?.code ?? ""} modified={comparison.modified?.code ?? ""}
    originalModelPath={`unknot-diff://${comparison.comparison_id}/${encodeURIComponent(methodId)}/baseline.${extension}`}
    modifiedModelPath={`unknot-diff://${comparison.comparison_id}/${encodeURIComponent(methodId)}/saved.${extension}`}
    keepCurrentOriginalModel keepCurrentModifiedModel
    onMount={editor => {
      instance.current = editor;
      editor.getOriginalEditor().updateOptions({ lineNumbers: line => String(line + (comparison.original?.start_line ?? 1) - 1) });
      editor.getModifiedEditor().updateOptions({ lineNumbers: line => String(line + (comparison.modified?.start_line ?? 1) - 1) });
    }}
    options={{ readOnly: true, originalEditable: false, domReadOnly: true,
      renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, renderSideBySideInlineBreakpoint: 700,
      minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false,
      wordWrap: "on", fontSize: 13, padding: { top: 12 }, quickSuggestions: false,
      suggestOnTriggerCharacters: false, parameterHints: { enabled: false } }}
  />;
}

/** Both sides belong to one completed comparison and remain read-only. */
export function MethodDiffEditor({ method, comparison, pending, failed }: {
  method: MethodNode | null; comparison: MethodDiffSource | null; pending: boolean; failed: boolean;
}) {
  const unchangedText = comparison?.original && comparison.modified
    && comparison.original.code.replace(/\r\n?/g, "\n") === comparison.modified.code.replace(/\r\n?/g, "\n");
  return <aside className="method-editor method-editor--diff">
    <div className="editor-heading"><span>{method?.fully_qualified_name ?? "Code comparison"}</span>
      {comparison && <span className={`method-diff-badge diff-${comparison.change}`}>{comparison.change}</span>}
    </div>
    <div className="method-diff-meta">
      <span title={comparison?.original_path ?? "Method absent in baseline"}>Baseline {comparison?.baseline_sha?.slice(0, 8) ?? "(empty)"}</span>
      <span title={comparison?.modified_path ?? "Method removed from saved code"}>Saved code</span>
      {unchangedText && <small>Declaration unchanged; file location or relationships changed.</small>}
    </div>
    <div className="editor-content">
      {pending ? <div className="editor-empty" role="status">Updating code comparison…</div>
        : failed || !comparison ? <div className="editor-empty" role="status">Something went wrong.</div>
        : <SourceComparison key={`${comparison.comparison_id}:${method?.id}`} methodId={method?.id ?? "method"} comparison={comparison} />}
    </div>
  </aside>;
}
