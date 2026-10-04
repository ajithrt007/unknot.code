export interface PanelLayout {
  explorerOpen: boolean;
  editorOpen: boolean;
  explorerWidth: number;
  editorWidth: number;
}

export type Panel = "explorer" | "editor";
export const layoutStorageKey = "codegraph:layout:v1";
export const defaultPanelLayout: PanelLayout = {
  explorerOpen: true,
  editorOpen: true,
  explorerWidth: 270,
  editorWidth: 530,
};
export const panelMinimums = { explorer: 180, editor: 280 };
export const graphMinimum = 240;
export const dividerWidth = 6;

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;

export function readPanelLayout(storage: LayoutStorage): PanelLayout {
  try {
    const value: unknown = JSON.parse(storage.getItem(layoutStorageKey) ?? "null");
    if (!value || typeof value !== "object") return { ...defaultPanelLayout };
    const saved = value as Record<string, unknown>;
    const width = (panel: Panel): number => {
      const candidate = saved[`${panel}Width`];
      return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0
        ? Math.max(panelMinimums[panel], candidate)
        : defaultPanelLayout[`${panel}Width`];
    };
    return {
      explorerOpen: typeof saved.explorerOpen === "boolean" ? saved.explorerOpen : true,
      editorOpen: typeof saved.editorOpen === "boolean" ? saved.editorOpen : true,
      explorerWidth: width("explorer"),
      editorWidth: width("editor"),
    };
  } catch {
    return { ...defaultPanelLayout };
  }
}

export function writePanelLayout(storage: LayoutStorage, layout: PanelLayout): void {
  try { storage.setItem(layoutStorageKey, JSON.stringify(layout)); }
  catch { /* Layout preferences are optional when storage is unavailable. */ }
}

// Compute rendered widths without changing the user's preferred widths.
export function fitPanelWidths(layout: PanelLayout, workspaceWidth: number) {
  const handles = (Number(layout.explorerOpen) + Number(layout.editorOpen)) * dividerWidth;
  const available = Math.max(0, workspaceWidth - handles - graphMinimum);
  const explorerMin = layout.explorerOpen ? panelMinimums.explorer : 0;
  const editorMin = layout.editorOpen ? panelMinimums.editor : 0;
  const explorer = layout.explorerOpen ? Math.max(explorerMin, layout.explorerWidth) : 0;
  const editor = layout.editorOpen ? Math.max(editorMin, layout.editorWidth) : 0;
  if (explorer + editor <= available) return { explorer, editor };
  const minimum = explorerMin + editorMin;
  // Also avoid overflow in previews smaller than Electron's 800px minimum.
  if (available < minimum) {
    const scale = minimum ? available / minimum : 0;
    return { explorer: explorerMin * scale, editor: editorMin * scale };
  }
  const extra = explorer - explorerMin + editor - editorMin;
  const scale = extra ? (available - minimum) / extra : 0;
  return {
    explorer: explorerMin + (explorer - explorerMin) * scale,
    editor: editorMin + (editor - editorMin) * scale,
  };
}

export function panelResizeBounds(panel: Panel, layout: PanelLayout, workspaceWidth: number) {
  const widths = fitPanelWidths(layout, workspaceWidth);
  const other = panel === "explorer" ? widths.editor : widths.explorer;
  const handles = (Number(layout.explorerOpen) + Number(layout.editorOpen)) * dividerWidth;
  const max = Math.max(0, workspaceWidth - handles - graphMinimum - other);
  return { min: Math.min(panelMinimums[panel], max), max };
}
