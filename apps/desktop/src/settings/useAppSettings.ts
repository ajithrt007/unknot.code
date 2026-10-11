import { useCallback, useEffect, useState } from "react";
import { backend } from "../api/client";
import type { AppSettings } from "../domain/method";

export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings>({ ai_features_enabled: false });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let updates = 0;
    const unsubscribe = backend.onSettingsChanged(next => {
      updates++;
      if (active) { setSettings(next); setLoading(false); }
    });
    void backend.getSettings().then(next => {
      if (active && updates === 0) setSettings(next);
    }).catch(() => {
      if (active) setError("Could not load settings. Restart the app to try again.");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; unsubscribe(); };
  }, []);

  const setAIEnabled = useCallback(async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try { setSettings(await backend.setAIEnabled(enabled)); }
    catch { setError("Could not save your AI preference. Try again."); }
    finally { setSaving(false); }
  }, []);
  return { settings, loading, saving, error, setAIEnabled };
}
