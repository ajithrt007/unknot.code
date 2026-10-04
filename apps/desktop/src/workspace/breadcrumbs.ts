import type { MethodGraph, MethodNode } from "../domain/method";

export interface BreadcrumbEntry {
  id: string;
  displayName: string;
  fullyQualifiedName: string;
}

export type NavigationIntent =
  | { kind: "traverse" }
  | { kind: "lookup" }
  | { kind: "breadcrumb"; index: number }
  | { kind: "refresh" };

function entry(method: MethodNode): BreadcrumbEntry {
  return { id: method.id, displayName: method.name, fullyQualifiedName: method.fully_qualified_name };
}

// Called only after the latest focus request succeeds. Absence from a focus
// slice does not mean a historical method was deleted, so retain its label.
export function updateBreadcrumbs(
  trail: BreadcrumbEntry[], graph: MethodGraph, id: string | null, intent: NavigationIntent,
): BreadcrumbEntry[] {
  if (!id) return [];
  const method = graph.methods[id];
  if (!method) throw new Error(`Focused method missing from graph: ${id}`);
  const refreshed = trail.map(crumb => graph.methods[crumb.id] ? entry(graph.methods[crumb.id]) : crumb);
  const current = entry(method);
  if (intent.kind === "lookup") return [current];
  if (intent.kind === "breadcrumb") {
    if (refreshed[intent.index]?.id !== id) throw new Error("Breadcrumb is no longer available");
    return refreshed.slice(0, intent.index + 1);
  }
  if (intent.kind === "refresh") return refreshed.length ? refreshed : [current];
  return refreshed[refreshed.length - 1]?.id === id ? refreshed : [...refreshed, current];
}
