import { useCallback, useEffect, useRef, useState } from "react";
import { backend } from "../api/client";
import type { AppUpdateState } from "../domain/method";

export function useUpdater(autoCheck: boolean) {
  const [state, setState] = useState<AppUpdateState>({ status: "idle", app_version: "" });
  const events = useRef(0);
  useEffect(() => {
    let active = true;
    const unsubscribe = backend.onUpdateState(next => { events.current++; if (active) setState(next); });
    const before = events.current;
    void backend.getUpdateState().then(next => { if (active && events.current === before) setState(next); })
      .catch(() => { if (active) setState({ status: "error", app_version: "", error: "Could not read update status. Restart the app to try again." }); });
    if (autoCheck) void backend.checkUpdates(false).catch(() => undefined);
    return () => { active = false; unsubscribe(); };
  }, [autoCheck]);
  const failed = (message: string) => setState(current => ({ ...current, status: "error", error: message }));
  const checkForUpdates = useCallback(async () => {
    const before = events.current;
    try { const next = await backend.checkUpdates(); if (events.current === before) setState(next); }
    catch { failed("Could not check for updates. Restart the app to try again."); }
  }, []);
  const downloadAndInstall = useCallback(async () => {
    const before = events.current;
    try { const next = await backend.downloadUpdate(); if (events.current === before) setState(next); }
    catch { failed("Could not download the update. Try checking for updates again."); }
  }, []);
  const restartNow = useCallback(async () => {
    try { await backend.installUpdate(); }
    catch { failed("Could not restart to install the update. Restart the app to try again."); }
  }, []);
  return { appVersion: state.app_version, status: state.status, update: state.version ? { version: state.version, body: state.notes } : null,
    progress: state.progress ?? null, error: state.error ?? null, message: state.message,
    checkForUpdates, downloadAndInstall, restartNow };
}
