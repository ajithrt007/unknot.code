/**
 * Graph geometry lives here: sizes, cycle groups, columns, row ordering, refresh
 * stability, nested execution regions, and the routes between cards.
 * React components only measure cards and render the returned coordinates.
 */
import type { ExecutionHierarchy } from "../domain/executionFlow";
import type { ExecutionFlow, FlowNode } from "../domain/method";
import type { MethodGraph, MethodNode } from "../domain/method";

export interface Point {
  x: number;
  y: number;
}
export interface NodeSize {
  width: number;
  height: number;
}
export interface GraphLayout {
  positions: Map<string, Point>;
  routes: Map<string, Point[]>;
}

/** Estimate the first paint; measured card dimensions replace this on the next pass. */
export function estimateNodeSize(method: MethodNode): NodeSize {
  const longest = Math.max((method.containing_type ?? "").length, `${method.name}${method.arguments}`.length);
  const textWidth = longest * 7.5;
  const width = Math.min(560, Math.max(160, Math.ceil(textWidth) + 33));
  const wrappedRows = Math.max(1, Math.ceil(textWidth / Math.max(width - 33, 1)));
  return { width, height: 44 + wrappedRows * 16 };
}

export function topLeftMostNodeId(nodes: { id: string; position: Point }[]): string | null {
  return nodes.reduce<{ id: string; position: Point } | null>((best, node) => !best
    || node.position.x < best.position.x || node.position.x === best.position.x && node.position.y < best.position.y ? node : best, null)?.id ?? null;
}

export interface MethodLayoutState {
  projectId: string; key: string; selectedId: string | null; layout: GraphLayout;
}

/** Reuse settled geometry, and keep the selected card fixed when a refresh changes it. */
export function positionMethodGraph(projectId: string, graph: MethodGraph, sizes: Map<string, NodeSize>,
  selectedId: string | null, previous: MethodLayoutState | null): MethodLayoutState {
  const sizeOf = (id: string) => sizes.get(id) ?? estimateNodeSize(graph.methods[id]);
  const key = JSON.stringify([
    Object.keys(graph.methods).sort().map(id => [id, sizeOf(id)]),
    graph.edges.map(edge => [edge.source, edge.target, edge.kind]).sort(),
  ]);
  const cached = previous?.projectId === projectId ? previous : null;
  if (cached?.key === key) return { ...cached, selectedId };
  const layout = computeLayeredLayout(graph, sizeOf, cached?.layout.positions);
  const before = selectedId && cached?.selectedId === selectedId ? cached.layout.positions.get(selectedId) : undefined;
  const after = selectedId ? layout.positions.get(selectedId) : undefined;
  if (before && after) {
    const dx = before.x - after.x, dy = before.y - after.y;
    for (const point of layout.positions.values()) { point.x += dx; point.y += dy; }
    for (const route of layout.routes.values()) for (const point of route) { point.x += dx; point.y += dy; }
  }
  return { projectId, key, selectedId, layout };
}

/** React Flow nested cards use coordinates relative to their enclosing region. */
export function positionWithinParent(positions: Map<string, Point>, id: string, parent?: string): Point {
  const point = positions.get(id)!;
  const origin = parent ? positions.get(parent)! : { x: 0, y: 0 };
  return { x: point.x - origin.x, y: point.y - origin.y };
}

export function nodeCenter(position: Point, size: { width?: number | null; height?: number | null }): Point {
  return { x: position.x + (size.width ?? 180) / 2, y: position.y + (size.height ?? 60) / 2 };
}

export function executionStartViewport(position: Point, height: number, canvasHeight: number) {
  const zoom = 0.85;
  return { x: 24 - position.x * zoom, y: canvasHeight / 2 - (position.y + height / 2) * zoom, zoom };
}

/** Attach precomputed bends to the measured handle centers without moving the cards. */
export function renderEdgeRoute(route: Point[] | undefined, source: Point, target: Point, execution = false) {
  const points = route?.map(point => ({ ...point })) ?? [];
  if (points.length < 2) return null;
  points[0] = source; points[points.length - 1] = target;
  if (points.length > 2) { points[1].y = source.y; points[points.length - 2].y = target.y; }
  const label = execution && points.length > 4 ? { x: (points[2].x + points[3].x) / 2, y: points[2].y }
    : execution ? { x: points[1].x, y: (source.y + target.y) / 2 } : points[Math.floor(points.length / 2)];
  return { path: points.map((point, i) => `${i ? "L" : "M"} ${point.x} ${point.y}`).join(" "), label };
}

interface Unit {
  members: string[];
  width: number;
  height: number;
  rank: number;
  x: number;
  y: number;
  previousY?: number;
}
interface Link {
  source: number;
  target: number;
  weight: number;
}

const COLUMN_GAP = 120;
const ROW_GAP = 60;
const COMPONENT_GAP = 120;
export const relationshipId = (source: string, target: string, kind: string): string =>
  JSON.stringify([source, target, kind]);

// Keep mutually reachable methods in one cycle block. Use a stack for deep graphs.
function cycleGroups(ids: string[], outgoing: Map<string, Set<string>>, incoming: Map<string, Set<string>>): string[][] {
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const seed of ids) {
    if (visited.has(seed)) continue;
    visited.add(seed);
    const stack = [{ id: seed, next: outgoing.get(seed)!.values() }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = top.next.next();
      if (next.done) {
        finished.push(top.id);
        stack.pop();
      } else if (!visited.has(next.value)) {
        visited.add(next.value);
        stack.push({ id: next.value, next: outgoing.get(next.value)!.values() });
      }
    }
  }
  visited.clear();
  const groups: string[][] = [];
  for (const seed of finished.reverse()) {
    if (visited.has(seed)) continue;
    const members: string[] = [];
    const stack = [seed];
    visited.add(seed);
    while (stack.length) {
      const id = stack.pop()!;
      members.push(id);
      for (const parent of incoming.get(id)!) {
        if (visited.has(parent)) continue;
        visited.add(parent);
        stack.push(parent);
      }
    }
    groups.push(members);
  }
  return groups;
}

// Count crossings between adjacent columns without comparing every edge pair.
function crossings(layers: number[][], links: Link[], units: Unit[]): number {
  const order = new Map<number, number>();
  layers.forEach(layer => layer.forEach((id, i) => order.set(id, i)));
  const boundaries: Link[][] = layers.slice(1).map(() => []);
  for (const link of links) boundaries[units[link.source].rank].push(link);
  let total = 0;
  boundaries.forEach((edges, rank) => {
    const tree = new Array<number>(layers[rank + 1].length + 1).fill(0);
    const prefix = (index: number): number => {
      let sum = 0;
      for (let i = index; i > 0; i -= i & -i) sum += tree[i];
      return sum;
    };
    edges.sort((a, b) => order.get(a.source)! - order.get(b.source)! || order.get(a.target)! - order.get(b.target)!);
    let seen = 0;
    for (let start = 0; start < edges.length;) {
      let end = start + 1;
      while (end < edges.length && edges[end].source === edges[start].source) end++;
      // Edges sharing an endpoint do not cross each other.
      for (let i = start; i < end; i++) total += (seen - prefix(order.get(edges[i].target)! + 1)) * edges[i].weight;
      for (let i = start; i < end; i++) {
        const edge = edges[i];
        for (let j = order.get(edge.target)! + 1; j < tree.length; j += j & -j) tree[j] += edge.weight;
        seen += edge.weight;
      }
      start = end;
    }
  });
  return total;
}

function median(values: { value: number; weight: number }[], fallback: number): number {
  if (!values.length) return fallback;
  values.sort((a, b) => a.value - b.value);
  const half = values.reduce((sum, v) => sum + v.weight, 0) / 2;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i].weight;
    if (sum >= half) return sum === half && i + 1 < values.length
      ? (values[i].value + values[i + 1].value) / 2 : values[i].value;
  }
  return fallback;
}

export function computeLayeredLayout(
  graph: MethodGraph,
  sizeOf: (id: string) => NodeSize,
  previous: Map<string, Point> = new Map(),
): GraphLayout {
  const ids = Object.keys(graph.methods).sort();
  const positions = new Map<string, Point>();
  const routes = new Map<string, Point[]>();
  if (!ids.length) return { positions, routes };
  const outgoing = new Map(ids.map(id => [id, new Set<string>()]));
  const incoming = new Map(ids.map(id => [id, new Set<string>()]));
  const edges = graph.edges.filter(e => outgoing.has(e.source) && incoming.has(e.target))
    .slice().sort((a, b) => relationshipId(a.source, a.target, a.kind).localeCompare(relationshipId(b.source, b.target, b.kind)));
  for (const edge of edges) {
    outgoing.get(edge.source)!.add(edge.target);
    incoming.get(edge.target)!.add(edge.source);
  }
  // Collapse cycles first, so the remaining dependency graph can have columns.
  const groups = cycleGroups(ids, outgoing, incoming);
  const owner = new Map<string, number>();
  groups.forEach((members, i) => members.forEach(id => owner.set(id, i)));
  const internal = groups.map(() => [] as typeof edges);
  for (const edge of edges) if (owner.get(edge.source) === owner.get(edge.target)) internal[owner.get(edge.source)!].push(edge);
  const units: Unit[] = groups.map((members, i) => {
    members.sort((a, b) => (previous.get(a)?.y ?? 0) - (previous.get(b)?.y ?? 0) || a.localeCompare(b));
    const padding = internal[i].length ? 24 + internal[i].length * 8 : 0;
    const known = members.filter(id => previous.has(id));
    return {
      members,
      rank: 0,
      x: 0,
      y: 0,
      width: members.reduce((max, id) => Math.max(max, sizeOf(id).width), 0) + padding * 2,
      height: members.reduce((sum, id) => sum + sizeOf(id).height, 0) + (members.length - 1) * ROW_GAP + padding,
      previousY: known.length ? known.reduce((sum, id) => sum + previous.get(id)!.y + sizeOf(id).height / 2, 0) / known.length : undefined,
    };
  });
  const parents = units.map(() => new Set<number>());
  const children = units.map(() => new Set<number>());
  for (const edge of edges) {
    const source = owner.get(edge.source)!;
    const target = owner.get(edge.target)!;
    if (source === target) continue;
    parents[target].add(source); children[source].add(target);
  }

  // Longest paths keep shortcut calls from pulling downstream nodes backwards.
  const remaining = parents.map(p => p.size);
  const queue = remaining.flatMap((count, i) => count ? [] : [i]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const source = queue[cursor];
    for (const target of children[source]) {
      units[target].rank = Math.max(units[target].rank, units[source].rank + 1);
      if (--remaining[target] === 0) queue.push(target);
    }
  }

  // Pack disconnected graphs separately, keeping their previous vertical order.
  const components: number[][] = [];
  const visited = new Set<number>();
  for (let seed = 0; seed < units.length; seed++) {
    if (visited.has(seed)) continue;
    const component = [seed];
    visited.add(seed);
    for (let cursor = 0; cursor < component.length; cursor++) {
      const id = component[cursor];
      for (const next of [...parents[id], ...children[id]]) {
        if (visited.has(next)) continue;
        visited.add(next);
        component.push(next);
      }
    }
    components.push(component);
  }
  const componentOrder = (component: number[]) => component.reduce((min, id) => Math.min(min, units[id].previousY ?? Infinity), Infinity);
  components.sort((a, b) => componentOrder(a) - componentOrder(b) || units[a[0]].members[0].localeCompare(units[b[0]].members[0]));
  const paths = new Map<string, number[]>();
  const links: Link[] = [];
  const componentOf = new Map<number, number[]>();
  components.forEach(component => component.forEach(id => componentOf.set(id, component)));
  for (const edge of edges) {
    const source = owner.get(edge.source)!;
    const target = owner.get(edge.target)!;
    if (source === target) continue;
    const path = [source];
    // Empty slots reserve a clear lane for edges that skip columns.
    for (let rank = units[source].rank + 1; rank < units[target].rank; rank++) {
      const id = units.length;
      units.push({ members: [], width: 0, height: 12, rank, x: 0, y: 0 });
      componentOf.get(source)!.push(id);
      path.push(id);
    }
    path.push(target);
    paths.set(relationshipId(edge.source, edge.target, edge.kind), path);
    // Direct calls have more influence on ordering and alignment than inferred links.
    for (let i = 1; i < path.length; i++) links.push({ source: path[i - 1], target: path[i], weight: edge.kind === "calls" ? 3 : 1 });
  }
  const preceding = units.map(() => [] as { id: number; weight: number }[]);
  const following = units.map(() => [] as { id: number; weight: number }[]);
  for (const link of links) {
    following[link.source].push({ id: link.target, weight: link.weight });
    preceding[link.target].push({ id: link.source, weight: link.weight });
  }
  const maxRank = units.reduce((max, unit) => Math.max(max, unit.rank), 0);
  const columns = new Array<number>(maxRank + 1).fill(0);
  for (const unit of units) columns[unit.rank] = Math.max(columns[unit.rank], unit.width);
  let x = 0;
  const offsets = columns.map(width => {
    const offset = x;
    x += width + COLUMN_GAP;
    return offset;
  });
  let componentY = 0;
  for (const component of components) {
    const lastRank = component.reduce((max, id) => Math.max(max, units[id].rank), 0);
    const layers: number[][] = Array.from({ length: lastRank + 1 }, () => []);
    component.forEach(id => layers[units[id].rank].push(id));
    layers.forEach(layer => layer.sort((a, b) => (units[a].previousY ?? Infinity) - (units[b].previousY ?? Infinity)
      || (units[a].members[0] ?? String(a)).localeCompare(units[b].members[0] ?? String(b))));
    const componentLinks = component.flatMap(id => following[id].map(next => ({ source: id, target: next.id, weight: next.weight })));
    let best = layers.map(layer => layer.slice());
    let bestScore = crossings(layers, componentLinks, units);
    // Sweep towards neighbouring rows, retaining only orders with fewer crossings.
    for (let pass = 0; pass < 8; pass++) {
      const forward = pass % 2 === 0;
      const order = new Map<number, number>();
      layers.forEach(layer => layer.forEach((id, i) => order.set(id, i)));
      for (let step = 0; step < layers.length; step++) {
        const rank = forward ? step : layers.length - 1 - step;
        const score = new Map(layers[rank].map(id => [id, median((forward ? preceding[id] : following[id])
          .map(n => ({ value: order.get(n.id)!, weight: n.weight })), order.get(id)!)]));
        layers[rank].sort((a, b) => score.get(a)! - score.get(b)! || order.get(a)! - order.get(b)!);
        layers[rank].forEach((id, i) => order.set(id, i));
      }
      const score = crossings(layers, componentLinks, units);
      if (score < bestScore) {
        bestScore = score;
        best = layers.map(layer => layer.slice());
      }
    }
    layers.splice(0, layers.length, ...best);
    for (const layer of layers) {
      let y = 0;
      for (const id of layer) {
        units[id].y = y;
        y += units[id].height + ROW_GAP;
      }
    }
    // Align connected cards, then spread overlapping cards without changing order.
    for (let pass = 0; pass < 8; pass++) {
      const forward = pass % 2 === 0;
      for (let step = 0; step < layers.length; step++) {
        const layer = layers[forward ? step : layers.length - 1 - step];
        const desired = layer.map(id => {
          const neighbours = forward ? preceding[id] : following[id];
          const values = neighbours.map(n => ({ value: units[n.id].y + units[n.id].height / 2, weight: n.weight }));
          if (units[id].previousY !== undefined) values.push({ value: units[id].previousY! - componentY, weight: 1 });
          return median(values, units[id].y + units[id].height / 2) - units[id].height / 2;
        });
        let bottom = -Infinity;
        const placed = layer.map((id, i) => {
          const y = Math.max(desired[i], bottom);
          bottom = y + units[id].height + ROW_GAP;
          return y;
        });
        const shift = layer.length ? desired.reduce((sum, y, i) => sum + y - placed[i], 0) / layer.length : 0;
        layer.forEach((id, i) => { units[id].y = placed[i] + shift; });
      }
    }
    const top = component.reduce((min, id) => Math.min(min, units[id].y), Infinity);
    const bottom = component.reduce((max, id) => Math.max(max, units[id].y + units[id].height), -Infinity);
    for (const id of component) {
      const unit = units[id];
      unit.x = offsets[unit.rank];
      unit.y += componentY - top;
      const padding = internal[id]?.length ? 24 + internal[id].length * 8 : 0;
      let y = unit.y;
      for (const member of unit.members) {
        positions.set(member, { x: unit.x + padding, y });
        y += sizeOf(member).height + ROW_GAP;
      }
    }
    componentY += bottom - top + COMPONENT_GAP;
  }

  // Route through reserved slots; cycle edges return around their entire block.
  for (const edge of edges) {
    const key = relationshipId(edge.source, edge.target, edge.kind);
    const source = positions.get(edge.source)!;
    const target = positions.get(edge.target)!;
    const start = { x: source.x + sizeOf(edge.source).width, y: source.y + sizeOf(edge.source).height / 2 };
    const end = { x: target.x, y: target.y + sizeOf(edge.target).height / 2 };
    const path = paths.get(key);
    const points = [start];
    if (path) {
      for (let i = 1; i < path.length; i++) {
        const from = units[path[i - 1]];
        const to = units[path[i]];
        const rail = offsets[from.rank] + columns[from.rank] + COLUMN_GAP / 2;
        const destination = i === path.length - 1 ? end : { x: to.x, y: to.y + to.height / 2 };
        points.push({ x: rail, y: points[points.length - 1].y }, { x: rail, y: destination.y }, destination);
      }
    } else {
      const id = owner.get(edge.source)!;
      const block = units[id];
      const lane = internal[id].indexOf(edge) * 8 + 12;
      const left = block.x + lane;
      const right = block.x + block.width - lane;
      const bottom = block.y + block.height - lane;
      points.push({ x: right, y: start.y }, { x: right, y: bottom }, { x: left, y: bottom }, { x: left, y: end.y }, end);
    }
    routes.set(key, points);
  }
  return { positions, routes };
}

export function flowNodeSize(node: FlowNode): NodeSize {
  const lines = node.label.split("\n").reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 36)), 0);
  return { width: 300, height: 52 + Math.min(node.kind === "code" || node.kind === "loop" ? 12 : 5, lines) * 17 + node.calls.length * 26 };
}

interface FlowEdgeAnchor {
  sourceId: string;
  sourceY: number;
  targetY: number;
  branch: boolean;
}

/** Remove DFS back edges only for ranking; retain and route every original edge. */
export function computeFlowLayout(flow: ExecutionFlow, sizeOf: (node: FlowNode) => NodeSize = flowNodeSize,
  anchors?: Map<string, FlowEdgeAnchor>): GraphLayout & { backEdges: Set<string> } {
  const positions = new Map<string, Point>();
  const routes = new Map<string, Point[]>();
  const backEdges = new Set<string>();
  const nodes = new Map(flow.nodes.map(node => [node.id, node]));
  const outgoing = new Map(flow.nodes.map(node => [node.id, [] as ExecutionFlow["edges"]]));
  for (const edge of flow.edges) if (nodes.has(edge.source) && nodes.has(edge.target)) outgoing.get(edge.source)!.push(edge);
  const priority = (kind: string) => kind === "true" ? 0 : kind === "false" ? 1 : kind === "exception" ? 3 : 2;
  for (const edges of outgoing.values()) edges.sort((a, b) => priority(a.kind) - priority(b.kind) || a.target.localeCompare(b.target) || a.id.localeCompare(b.id));
  const visited = new Set<string>(), active = new Set<string>();
  const order = new Map<string, number>();
  const hasIncoming = new Set(flow.edges.map(edge => edge.target));
  const seeds = flow.nodes.slice().sort((a, b) => Number(b.kind === "entry") - Number(a.kind === "entry")
    || Number(hasIncoming.has(a.id)) - Number(hasIncoming.has(b.id)) || a.id.localeCompare(b.id));
  for (const seed of seeds) {
    if (visited.has(seed.id)) continue;
    visited.add(seed.id); active.add(seed.id);
    order.set(seed.id, order.size);
    const stack = [{ id: seed.id, next: 0 }];
    while (stack.length) {
      const current = stack[stack.length - 1];
      const edge = outgoing.get(current.id)![current.next++];
      if (!edge) { active.delete(current.id); stack.pop(); continue; }
      if (active.has(edge.target)) { backEdges.add(edge.id); continue; }
      if (visited.has(edge.target)) continue;
      visited.add(edge.target); active.add(edge.target);
      order.set(edge.target, order.size);
      stack.push({ id: edge.target, next: 0 });
    }
  }
  const forward = flow.edges.filter(edge => !backEdges.has(edge.id) && nodes.has(edge.source) && nodes.has(edge.target));
  const rank = new Map(flow.nodes.map(node => [node.id, 0]));
  const remaining = new Map(flow.nodes.map(node => [node.id, 0]));
  for (const edge of forward) remaining.set(edge.target, remaining.get(edge.target)! + 1);
  const queue = flow.nodes.filter(node => !remaining.get(node.id)).map(node => node.id);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    for (const edge of outgoing.get(id)!) {
      if (backEdges.has(edge.id)) continue;
      rank.set(edge.target, Math.max(rank.get(edge.target)!, rank.get(id)! + 1));
      remaining.set(edge.target, remaining.get(edge.target)! - 1);
      if (!remaining.get(edge.target)) queue.push(edge.target);
    }
  }
  const layers = new Map<number, FlowNode[]>();
  for (const node of flow.nodes) {
    const column = rank.get(node.id)!;
    if (!layers.has(column)) layers.set(column, []);
    layers.get(column)!.push(node);
  }
  const columns = [...layers.keys()].sort((a, b) => a - b);
  const layerHeight = (layer: FlowNode[]) => layer.reduce((height, node) => height + sizeOf(node).height, 0) + (layer.length - 1) * 85;
  const tallest = Math.max(0, ...[...layers.values()].map(layerHeight));
  const widths = new Map(columns.map(column => [column, Math.max(...layers.get(column)!.map(node => sizeOf(node).width))]));
  const offsets = new Map<number, number>();
  let columnX = 40;
  for (const column of columns) { offsets.set(column, columnX); columnX += widths.get(column)! + 320; }
  for (const column of columns) {
    const layer = layers.get(column)!.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    let y = 40 + (tallest - layerHeight(layer)) / 2;
    for (const node of layer) {
      positions.set(node.id, { x: offsets.get(column)!, y });
      y += sizeOf(node).height + 85;
    }
  }
  // Solve placement constraints together: each split is symmetric about its source,
  // true is above false, and cards in a column keep their clearance. Dykstra's
  // projections retain these constraints even with unequal card/container heights.
  const ids = [...nodes.keys()], indices = new Map(ids.map((id, i) => [id, i]));
  const centers = ids.map(id => positions.get(id)!.y + sizeOf(nodes.get(id)!).height / 2);
  const constraints: { terms: [number, number][]; value: number; equality: boolean; correction: number; norm: number }[] = [];
  const constrain = (terms: [string, number][], value: number, equality = false) => {
    const coefficients = new Map<number, number>();
    for (const [id, weight] of terms) coefficients.set(indices.get(id)!, (coefficients.get(indices.get(id)!) ?? 0) + weight);
    const combined = [...coefficients].filter(([, weight]) => weight !== 0);
    const norm = combined.reduce((sum, [, weight]) => sum + weight * weight, 0);
    if (norm) constraints.push({ terms: combined, value, equality, correction: 0, norm });
  };
  for (const layer of layers.values()) for (let i = 1; i < layer.length; i++) {
    constrain([[layer[i].id, 1], [layer[i - 1].id, -1]], (sizeOf(layer[i]).height + sizeOf(layer[i - 1]).height) / 2 + 85);
  }
  const normalIncoming = new Map(ids.map(id => [id, forward.filter(edge => edge.target === id && edge.kind !== "exception")]));
  for (const edge of forward) if (edge.kind === "next" && normalIncoming.get(edge.target)!.length === 1
    && outgoing.get(edge.source)!.filter(candidate => candidate.kind !== "exception" && !backEdges.has(candidate.id)).length === 1) {
    const anchor = anchors?.get(edge.id);
    constrain([[edge.source, 1], [edge.target, -1]], (anchor?.targetY ?? 0) - (anchor?.sourceY ?? 0), true);
  }
  const pairs = new Map<string, { true?: ExecutionFlow["edges"][number]; false?: ExecutionFlow["edges"][number] }>();
  for (const edge of forward) {
    if (edge.kind !== "true" && edge.kind !== "false") continue;
    const anchor = anchors?.get(edge.id);
    if (anchor ? !anchor.branch : nodes.get(edge.source)!.kind === "loop") continue;
    const key = anchor?.sourceId ?? edge.source;
    const pair = pairs.get(key) ?? {};
    pair[edge.kind] = edge; pairs.set(key, pair);
  }
  for (const pair of pairs.values()) {
    if (!pair.true || !pair.false) continue;
    const yes = pair.true, no = pair.false;
    const sourceOffset = anchors?.get(yes.id)?.sourceY ?? 0;
    const trueOffset = anchors?.get(yes.id)?.targetY ?? 0, falseOffset = anchors?.get(no.id)?.targetY ?? 0;
    constrain([[yes.source, 1], [yes.target, -.5], [no.target, -.5]], (trueOffset + falseOffset) / 2 - sourceOffset, true);
    if (yes.target !== no.target) constrain([[no.target, 1], [yes.target, -1]],
      (sizeOf(nodes.get(yes.target)!).height + sizeOf(nodes.get(no.target)!).height) / 2 + 85 + trueOffset - falseOffset);
  }
  if (pairs.size) {
    for (let pass = 0; pass < 2000; pass++) {
      let movement = 0;
      for (const constraint of constraints) {
        const current = constraint.terms.reduce((sum, [i, weight]) => sum + centers[i] * weight, 0);
        const adjusted = current + constraint.correction * constraint.norm;
        const projection = constraint.equality ? (constraint.value - adjusted) / constraint.norm
          : Math.max(0, (constraint.value - adjusted) / constraint.norm);
        const delta = constraint.correction + projection;
        for (const [i, weight] of constraint.terms) { centers[i] += delta * weight; movement = Math.max(movement, Math.abs(delta * weight)); }
        constraint.correction = -projection;
      }
      if (movement < 1e-7) break;
    }
    const top = Math.min(...ids.map((id, i) => centers[i] - sizeOf(nodes.get(id)!).height / 2));
    ids.forEach((id, i) => { positions.get(id)!.y = centers[i] - sizeOf(nodes.get(id)!).height / 2 - top + 40; });
  }
  const bottom = Math.max(0, ...flow.nodes.map(node => positions.get(node.id)!.y + sizeOf(node).height));
  const splitLanes = new Map<string, number>();
  let outerLane = 0;
  for (const edge of flow.edges) {
    const from = positions.get(edge.source), to = positions.get(edge.target);
    if (!from || !to) continue;
    const start = { x: from.x + sizeOf(nodes.get(edge.source)!).width, y: from.y + sizeOf(nodes.get(edge.source)!).height / 2 };
    const end = { x: to.x, y: to.y + sizeOf(nodes.get(edge.target)!).height / 2 };
    const anchor = anchors?.get(edge.id);
    const branch = (edge.kind === "true" || edge.kind === "false") && (anchor ? anchor.branch : nodes.get(edge.source)!.kind !== "loop");
    const pair = pairs.get(anchor?.sourceId ?? edge.source);
    const sharedTarget = branch && pair?.true && pair.false && pair.true.target === pair.false.target;
    const center = start.y + (anchor?.sourceY ?? 0), destination = end.y + (anchor?.targetY ?? 0);
    const oppositeSide = branch && (edge.kind === "true" ? destination >= center : destination <= center);
    if (backEdges.has(edge.id) || rank.get(edge.target)! - rank.get(edge.source)! > 1 || sharedTarget || oppositeSide) {
      const key = anchor?.sourceId ?? edge.source;
      if (branch && !splitLanes.has(key)) splitLanes.set(key, splitLanes.size);
      const radius = Math.max(center - 40, bottom - center) + 100 + (splitLanes.get(key) ?? 0) * 85;
      const lane = branch ? center + (edge.kind === "true" ? -radius : radius) : bottom + 100 + outerLane++ * 85;
      const rail = offsets.get(rank.get(edge.source)!)! + widths.get(rank.get(edge.source)!)! + 24;
      routes.set(edge.id, [start, { x: rail, y: start.y }, { x: rail, y: lane },
        { x: end.x - 24, y: lane }, { x: end.x - 24, y: end.y }, end]);
    } else {
      const mid = (offsets.get(rank.get(edge.source)!)! + widths.get(rank.get(edge.source)!)! + to.x) / 2 + (edge.kind === "true" ? -40 : edge.kind === "false" ? 40 : 0);
      routes.set(edge.id, [start, { x: mid, y: start.y }, { x: mid, y: end.y }, end]);
    }
  }
  let top = 40;
  for (const route of routes.values()) for (const point of route) top = Math.min(top, point.y);
  if (top < 40) {
    for (const point of positions.values()) point.y += 40 - top;
    for (const route of routes.values()) for (const point of route) point.y += 40 - top;
  }
  return { positions, routes, backEdges };
}

export interface CompoundFlowLayout extends GraphLayout {
  sizes: Map<string, NodeSize>;
  backEdges: Set<string>;
}

/** Lay out each region as a unit, then connect its children through boundary ports. */
export function computeCompoundFlowLayout(flow: ExecutionFlow, hierarchy: ExecutionHierarchy): CompoundFlowLayout {
  const regionById = new Map(hierarchy.regions.map(region => [region.id, region]));
  const nodeById = new Map(flow.nodes.map(node => [node.id, node]));
  interface Scope {
    positions: Map<string, Point>;
    sizes: Map<string, NodeSize>;
    routes: Map<string, Point[]>;
    units: Map<string, { source: string; target: string }>;
    size: NodeSize;
    input: string;
    output: string;
  }
  const scopes = new Map<string | null, Scope>();
  const backEdges = new Set<string>();
  const unitFor = (scope: string | null, nodeId: string): string | undefined => {
    let owner = hierarchy.owners.get(nodeId) ?? null;
    if (owner === scope) return nodeId;
    while (owner) {
      if ((hierarchy.parents.get(owner) ?? null) === scope) return owner;
      owner = hierarchy.parents.get(owner) ?? null;
    }
    return undefined;
  };
  const childrenOf = (scope: string | null) => hierarchy.regions.filter(region => (hierarchy.parents.get(region.id) ?? null) === scope);
  const build = (scopeId: string | null): Scope => {
    const children = childrenOf(scopeId);
    children.forEach(region => build(region.id));
    const input = `${scopeId ?? "root"}:port:in`, output = `${scopeId ?? "root"}:port:out`;
    const units = new Map<string, { source: string; target: string }>();
    const sizes = new Map<string, NodeSize>();
    const nodes = flow.nodes.filter(node => (hierarchy.owners.get(node.id) ?? null) === scopeId);
    for (const node of nodes) sizes.set(node.id, flowNodeSize(node));
    for (const region of children) {
      nodes.push({ id: region.id, kind: "code", label: region.label, calls: [] });
      sizes.set(region.id, scopes.get(region.id)!.size);
    }
    const edges: ExecutionFlow["edges"] = [];
    for (const edge of flow.edges) {
      if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
      const source = unitFor(scopeId, edge.source), target = unitFor(scopeId, edge.target);
      if (!source && !target || source === target && source && regionById.has(source)) continue;
      const mapped = { source: source ?? input, target: target ?? output };
      units.set(edge.id, mapped);
      edges.push({ ...edge, ...mapped });
    }
    for (const id of [input, output]) if (edges.some(edge => edge.source === id || edge.target === id)) {
      nodes.push({ id, kind: "merge", label: "", calls: [] }); sizes.set(id, { width: 0, height: 0 });
    }
    const anchors = new Map<string, FlowEdgeAnchor>();
    for (const edge of edges) {
      const original = flow.edges.find(candidate => candidate.id === edge.id)!;
      const from = regionById.has(edge.source) ? scopes.get(edge.source) : undefined;
      const to = regionById.has(edge.target) ? scopes.get(edge.target) : undefined;
      anchors.set(edge.id, { sourceId: original.source, branch: nodeById.get(original.source)!.kind !== "loop",
        sourceY: from ? from.routes.get(edge.id)![from.routes.get(edge.id)!.length - 1].y - from.size.height / 2 : 0,
        targetY: to ? to.routes.get(edge.id)![0].y - to.size.height / 2 : 0 });
    }
    const local = computeFlowLayout({ ...flow, nodes, edges }, node => sizes.get(node.id)!, anchors);
    for (const id of local.backEdges) backEdges.add(id);
    const padding = scopeId ? { x: 28, y: 58 } : { x: 0, y: 0 };
    let right = 0, bottom = 0;
    for (const [id, point] of local.positions) {
      right = Math.max(right, point.x + sizes.get(id)!.width);
      bottom = Math.max(bottom, point.y + sizes.get(id)!.height);
    }
    for (const route of local.routes.values()) for (const point of route) { right = Math.max(right, point.x); bottom = Math.max(bottom, point.y); }
    const size = { width: Math.max(300, right + padding.x * 2), height: Math.max(140, bottom + padding.y + (scopeId ? 28 : 0)) };
    const positions = new Map([...local.positions].map(([id, point]) => [id, { x: point.x + padding.x, y: point.y + padding.y }]));
    const routes = new Map([...local.routes].map(([id, route]) => {
      const points = route.map(point => ({ x: point.x + padding.x, y: point.y + padding.y }));
      const endpoints = units.get(id)!;
      if (endpoints.source === input) points[0].x = 0;
      if (endpoints.target === output) points[points.length - 1].x = size.width;
      return [id, points] as const;
    }));
    const scope = { positions, sizes, routes, units, size, input, output };
    scopes.set(scopeId, scope); return scope;
  };
  build(null);
  const positions = new Map<string, Point>(), sizes = new Map<string, NodeSize>();
  const collect = (scopeId: string | null, offset: Point) => {
    const scope = scopes.get(scopeId)!;
    for (const [id, point] of scope.positions) {
      if (id === scope.input || id === scope.output) continue;
      const absolute = { x: offset.x + point.x, y: offset.y + point.y };
      positions.set(id, absolute); sizes.set(id, scope.sizes.get(id)!);
      if (regionById.has(id)) collect(id, absolute);
    }
  };
  collect(null, { x: 0, y: 0 });
  const expandRoute = (scopeId: string | null, edgeId: string): Point[] => {
    const scope = scopes.get(scopeId)!;
    const mapped = scope.units.get(edgeId);
    if (!mapped) {
      const edge = flow.edges.find(edge => edge.id === edgeId)!;
      const child = unitFor(scopeId, edge.source);
      if (!child || !regionById.has(child)) return [];
      const offset = scope.positions.get(child)!;
      return expandRoute(child, edgeId).map(point => ({ x: point.x + offset.x, y: point.y + offset.y }));
    }
    const points = scope.routes.get(edgeId)!.map(point => ({ ...point }));
    const childRoute = (id: string) => {
      const offset = scope.positions.get(id)!;
      return expandRoute(id, edgeId).map(point => ({ x: point.x + offset.x, y: point.y + offset.y }));
    };
    const prefix = regionById.has(mapped.source) ? childRoute(mapped.source) : [];
    const suffix = regionById.has(mapped.target) ? childRoute(mapped.target) : [];
    if (prefix.length) { points[0] = prefix[prefix.length - 1]; points[1].y = points[0].y; }
    if (suffix.length) { points[points.length - 1] = suffix[0]; points[points.length - 2].y = suffix[0].y; }
    return [...prefix.slice(0, -1), ...points, ...suffix.slice(1)];
  };
  const routes = new Map(flow.edges.map(edge => [edge.id, expandRoute(null, edge.id)]));
  return { positions, sizes, routes, backEdges };
}
