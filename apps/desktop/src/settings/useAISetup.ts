import { useCallback, useEffect, useState } from "react";
import { backend } from "../api/client";
import type { AISetupState } from "../domain/method";

export function useAISetup() {
  const [state, setState] = useState<AISetupState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requestingClear, setRequestingClear] = useState(false);
  const receive = useCallback((next: AISetupState) => {
    setState(previous => previous && previous.revision > next.revision ? previous : next);
    setError(null);
  }, []);
  useEffect(() => {
    let active = true;
    const unsubscribe = backend.onAISetupState(next => { if (active) receive(next); });
    void backend.getAISetupState().then(next => { if (active) receive(next); }).catch(() => {
      if (active) setError("Could not check AI setup. Reopen Settings to try again.");
    });
    return () => { active = false; unsubscribe(); };
  }, [receive]);
  const retry = useCallback(async () => {
    try { receive(await backend.retryAISetup()); }
    catch { setError("Could not retry AI setup. Reopen Settings to try again."); }
  }, [receive]);
  const clearFiles = useCallback(async () => {
    setRequestingClear(true);
    setError(null);
    try { receive(await backend.clearLocalAIFiles()); }
    catch { setError("Could not clear local AI files. Try again."); }
    finally { setRequestingClear(false); }
  }, [receive]);
  return { state, error, retry, clearFiles, clearing: requestingClear || state?.status === "removing" };
}
