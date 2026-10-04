import type { MethodGraph } from "../domain/method";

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
