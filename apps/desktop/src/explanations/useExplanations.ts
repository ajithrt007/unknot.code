import { useEffect, useState } from "react";
import type * as Monaco from "monaco-editor";
import type { ExplanationRequest, ExplanationResult, ExplanationStatus } from "../domain/method";
import { backend } from "../api/client";
import { ExplanationSession } from "./session";
import { attachSelectionTooltip } from "./selectionTooltip";

export function useExplanations(context: Omit<ExplanationRequest, "request_id"> | null,
  editor: Monaco.editor.IStandaloneCodeEditor | null, monaco: typeof Monaco | null, startLine: number, visible: boolean, aiEnabled: boolean) {
  const [status, setStatus] = useState<ExplanationStatus | null>(null);
  const [summary, setSummary] = useState<{ key: string; result: ExplanationResult | null } | null>(null);
  const key = context ? JSON.stringify(context) : null;
  const [attempt, setAttempt] = useState(0);
  const summaryKey = key ? `${key}\0${attempt}` : null;
  const retry = () => {
    setAttempt(current => current + 1);
    if (!status?.error) return;
    void backend.explanationStatus().then(setStatus).catch(() => {
      setStatus({ enabled: true, error: "Could not check local explanation configuration." });
    });
  };
  useEffect(() => {
    if (!aiEnabled) { setStatus(null); return; }
    let active = true;
    void backend.explanationStatus().then(result => { if (active) setStatus(result); }).catch(() => {
      if (active) setStatus({ enabled: true, error: "Could not check local explanation configuration." });
    });
    return () => { active = false; };
  }, [aiEnabled]);
  useEffect(() => {
    if (!aiEnabled || !key || !summaryKey || !status?.enabled || status.error) return;
    const request: Omit<ExplanationRequest, "request_id"> = JSON.parse(key);
    const session = new ExplanationSession(backend.cancelExplanation);
    setSummary({ key: summaryKey, result: null });
    const request_id = crypto.randomUUID();
    void session.run(request_id, () => backend.explainMethod({ ...request, request_id }), result => setSummary({ key: summaryKey, result }));
    return () => session.cancel();
  }, [key, summaryKey, status, aiEnabled]);
  useEffect(() => {
    if (!aiEnabled || !key || !status?.enabled || status.error || !editor || !monaco || !visible) return;
    return attachSelectionTooltip(editor, monaco, JSON.parse(key), startLine, backend);
  }, [key, editor, monaco, startLine, visible, status, aiEnabled]);
  if (!aiEnabled || !status?.enabled || !key) return null;
  if (status.error) return { error: status.error, retry };
  if (summary?.key !== summaryKey || !summary.result) return { loading: true };
  return "lines" in summary.result ? { lines: summary.result.lines } : { error: summary.result.error.message, retry };
}
