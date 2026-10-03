import { useCallback, useEffect, useRef, useState } from "react";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installed"
  | "error";

/** How long the silent startup check may take before giving up. */
const STARTUP_CHECK_TIMEOUT_MS = 20_000;

// Update feed (`latest.json` published alongside releases).
// Overridable for forks.
const UPDATE_URL =
  "https://github.com/ajithrt007/code-graph/releases/latest/download/latest.json";

const message = (value: unknown): string => {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) {
      return record.message;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
};

export interface AvailableUpdate {
  version: string;
  body: string | undefined;
}

async function fetchWithTimeout(url: string, timeout: number): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function useUpdater(autoCheck: boolean) {
  const [status, setStatus] = useState<UpdateStatus>("idle");
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState("3.2.0");
  const autoChecked = useRef(false);

  useEffect(() => {
    window.electronAPI
      ?.appVersion()
      .then(setAppVersion)
      .catch(() => undefined);
  }, []);

  const checkForUpdates = useCallback(async (timeout = STARTUP_CHECK_TIMEOUT_MS) => {
    setStatus("checking");
    setError(null);
    setProgress(null);
    try {
      const res = await fetchWithTimeout(UPDATE_URL, timeout);
      if (!res.ok) throw new Error(`update server responded ${res.status}`);
      const latest = (await res.json()) as { version: string; notes?: string; body?: string };
      const current = await window.electronAPI?.appVersion().catch(() => "3.2.0");
      if (!latest?.version || compareVersions(latest.version, current ?? "0.0.0") <= 0) {
        setUpdate(null);
        setStatus("up-to-date");
        return;
      }
      setUpdate({ version: latest.version, body: latest.notes ?? latest.body });
      setStatus("available");
    } catch (err) {
      setUpdate(null);
      setError(message(err));
      setStatus("error");
    }
  }, []);

  const downloadAndInstall = useCallback(async () => {
    // Electron build does not auto-install from the renderer: open the
    // releases page so the user can download the installer.
    try {
      await window.electronAPI?.openExternal(
        "https://github.com/ajithrt007/code-graph/releases/latest",
      );
      setStatus("available");
    } catch (err) {
      setError(message(err));
      setStatus("error");
    }
  }, []);

  const restartNow = useCallback(async () => {
    await checkForUpdates();
  }, [checkForUpdates]);

  // Silent startup check: surfaces availability, never installs.
  // Guarded for StrictMode double-mount; never blocks rendering.
  useEffect(() => {
    if (!autoCheck || autoChecked.current) return;
    autoChecked.current = true;
    void checkForUpdates();
  }, [autoCheck, checkForUpdates]);

  return {
    appVersion,
    status,
    update,
    progress,
    error,
    checkForUpdates,
    downloadAndInstall,
    restartNow,
  };
}
