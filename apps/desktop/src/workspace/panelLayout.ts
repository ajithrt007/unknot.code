export interface PanelLayout {
  explorerOpen: boolean;
  editorOpen: boolean;
  explorerWidth: number;
  editorWidth: number;
}

export type Panel = "explorer" | "editor";
export const layoutStorageKey = "unknotcode:layout:v1";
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
    const value: unknown = JSON.parse(storage.getItem(layoutStorageKey) ?? storage.getItem("codegraph:layout:v1") ?? "null");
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
  // The editor overlays the graph. Its visibility and width must never
  // change the explorer width (and therefore the underlying canvas size).
  const explorerMax = Math.max(0, workspaceWidth - dividerWidth - graphMinimum);
  const explorer = layout.explorerOpen
    ? Math.min(explorerMax, Math.max(panelMinimums.explorer, layout.explorerWidth)) : 0;
  const editorMax = Math.max(0, workspaceWidth - explorer
    - Number(layout.explorerOpen) * dividerWidth - dividerWidth - graphMinimum);
  const editor = layout.editorOpen
    ? Math.min(editorMax, Math.max(panelMinimums.editor, layout.editorWidth)) : 0;
  return { explorer, editor };
}

export function panelResizeBounds(panel: Panel, layout: PanelLayout, workspaceWidth: number) {
  const widths = fitPanelWidths(layout, workspaceWidth);
  const other = panel === "explorer" ? 0 : widths.explorer;
  const handles = panel === "explorer" ? dividerWidth
    : (Number(layout.explorerOpen) + 1) * dividerWidth;
  const max = Math.max(0, workspaceWidth - handles - graphMinimum - other);
  return { min: Math.min(panelMinimums[panel], max), max };
}
