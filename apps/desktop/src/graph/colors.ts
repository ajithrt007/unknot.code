import type { CSSProperties } from "react";

// Every graph colour lives here, including selection, impact and execution flow.
export const GRAPH_COLORS = {
  focus: "#3794ff", caller: "#d7ba7d", callee: "#4ec9b0",
  background: "#1e1e1e", nodeBackground: "#252526", nodeBorder: "#555555",
  text: "#d4d4d4", mutedText: "#a0a0a0", handle: "#858585", grid: "#333333",
  changed: "#a78bfa", affectedCaller: "#f472b6",
  added: "#4ec98b", modified: "#e5c07b", removed: "#e06c75", neutralType: "#858585",
  edge: { normal: "#5a5a5a", selected: "#007fd4", text: "#858585" },
  classPalette: { saturation: 50, lightness: 60 },
  flow: {
    normal: "#999999", true: "#4ec98b", false: "#e06c75", selected: "#61afef",
    loop: "#e5c07b", exception: "#c678dd", endpoint: "#56b6c2", thrown: "#df7777",
    conditionBackground: "#292b30", nodeBorder: "#666666", text: "#dddddd", mutedText: "#aaaaaa",
    labelBackground: "#1e1e1ef2", groupText: "#d9a7e8",
    buttonBackground: "#333333", buttonHover: "#444444",
  },
} as const;

/** A deterministic hue keeps classmates recognisable across graph columns. */
export function classColor(type: string): string {
  let hash = 0;
  for (const character of type) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return `hsl(${((hash % 360) + 360) % 360}, ${GRAPH_COLORS.classPalette.saturation}%, ${GRAPH_COLORS.classPalette.lightness}%)`;
}

export const graphColorVariables = {
  "--graph-focus": GRAPH_COLORS.focus, "--graph-caller": GRAPH_COLORS.caller, "--graph-callee": GRAPH_COLORS.callee,
  "--graph-background": GRAPH_COLORS.background, "--graph-node-background": GRAPH_COLORS.nodeBackground,
  "--graph-node-border": GRAPH_COLORS.nodeBorder, "--graph-text": GRAPH_COLORS.text,
  "--graph-muted": GRAPH_COLORS.mutedText, "--graph-handle": GRAPH_COLORS.handle, "--graph-grid": GRAPH_COLORS.grid,
  "--graph-edge": GRAPH_COLORS.edge.normal, "--graph-edge-selected": GRAPH_COLORS.edge.selected,
  "--graph-edge-text": GRAPH_COLORS.edge.text,
  "--diff-changed": GRAPH_COLORS.changed, "--diff-affected": GRAPH_COLORS.affectedCaller,
  "--diff-added": GRAPH_COLORS.added, "--diff-modified": GRAPH_COLORS.modified, "--diff-removed": GRAPH_COLORS.removed,
  ...Object.fromEntries(Object.entries(GRAPH_COLORS.flow).map(([name, color]) => ["--flow-" + name, color])),
} as CSSProperties;
