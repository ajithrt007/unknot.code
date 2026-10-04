import { useCallback, useEffect, useState } from "react";
import { defaultPanelLayout, readPanelLayout, writePanelLayout, type Panel } from "./panelLayout";

export function usePanelLayout() {
  const [layout, setLayout] = useState(() => {
    try { return readPanelLayout(window.localStorage); }
    catch { return { ...defaultPanelLayout }; }
  });
  useEffect(() => {
    try { writePanelLayout(window.localStorage, layout); }
    catch { /* Accessing localStorage itself can throw. */ }
  }, [layout]);
  const togglePanel = useCallback((panel: Panel) => {
    setLayout(current => ({ ...current, [`${panel}Open`]: !current[`${panel}Open`] }));
  }, []);
  const resizePanel = useCallback((panel: Panel, width: number) => {
    setLayout(current => ({ ...current, [`${panel}Width`]: width }));
  }, []);
  return { layout, togglePanel, resizePanel };
}
