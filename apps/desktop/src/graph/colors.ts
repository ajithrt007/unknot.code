import type { CSSProperties } from "react";

// Change graph colors here. Status labels stay independent of impact colors.
export const GRAPH_COLORS = {
  changed: "#a78bfa",
  affectedCaller: "#f472b6",
  added: "#4ec98b",
  modified: "#e5c07b",
  removed: "#e06c75",
  neutralType: "#858585",
  flow: {
    normal: "#999999", true: "#4ec98b", false: "#e06c75", selected: "#61afef",
    loop: "#e5c07b", exception: "#c678dd", endpoint: "#56b6c2",
  },
} as const;

export const graphColorVariables = {
  "--diff-changed": GRAPH_COLORS.changed,
  "--diff-affected": GRAPH_COLORS.affectedCaller,
  "--diff-added": GRAPH_COLORS.added,
  "--diff-modified": GRAPH_COLORS.modified,
  "--diff-removed": GRAPH_COLORS.removed,
} as CSSProperties;
