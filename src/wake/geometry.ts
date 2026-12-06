import type { Point, Policy, Turbine } from '../model/input.js';
import type { Flow } from '../met/flow.js';

export interface Projected {
  turbine: Turbine;
  down: number;
  cross: number;
}

export interface Edge {
  source: string;
  target: string;
  down: number;
  cross: number;
  separation: number;
  radius: number;
  overlap: number;
  centerLoss: number;
}

export type Backend = 'direct' | 'indexed';

export interface Graph {
  edges: Edge[];
  considered: number;
  candidates: number;
  backend: Backend;
}

const tolerance = 1e-8;

function unitClamp(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

export function overlapFraction(radius: number, rotor: number, separation: number): number {
  if (separation >= radius + rotor) return 0;
  if (separation <= Math.abs(radius - rotor)) return Math.min(1, (radius / rotor) ** 2);
  const limitA = (separation ** 2 + radius ** 2 - rotor ** 2) / (2 * separation * radius);
  const limitB = (separation ** 2 + rotor ** 2 - radius ** 2) / (2 * separation * rotor);
  const product = (-separation + radius + rotor) * (separation + radius - rotor)
    * (separation - radius + rotor) * (separation + radius + rotor);
  const area = radius ** 2 * Math.acos(unitClamp(limitA))
    + rotor ** 2 * Math.acos(unitClamp(limitB)) - Math.sqrt(Math.max(0, product)) / 2;
  return Math.max(0, Math.min(1, area / (Math.PI * rotor ** 2)));
}

export function project(point: Point, flow: Flow) {
  return { down: point.east * flow.east + point.north * flow.north,
    cross: point.east * flow.north - point.north * flow.east };
}

function edge(from: Projected, to: Projected, policy: Policy): Edge | null {
  const down = to.down - from.down;
  if (down <= tolerance || down > from.turbine.diameter * policy.maxWakeDiameters) return null;
  const cross = to.cross - from.cross;
  const radius = from.turbine.diameter / 2 + policy.expansion * down;
  const separation = Math.hypot(cross, to.turbine.height - from.turbine.height);
  const overlap = overlapFraction(radius, to.turbine.diameter / 2, separation);
  if (overlap <= tolerance) return null;
  const expansionLoss = (from.turbine.diameter / (2 * radius)) ** 2;
  const centerLoss = (1 - Math.sqrt(1 - from.turbine.thrust)) * expansionLoss;
  return { source: from.turbine.id, target: to.turbine.id, down, cross, separation, radius, overlap, centerLoss };
}

function direct(rows: Projected[], policy: Policy, graph: Graph): void {
  for (const from of rows) {
    for (const to of rows) {
      if (from === to) continue;
      graph.considered++;
      const candidate = edge(from, to, policy);
      if (!candidate) continue;
      graph.candidates++;
      graph.edges.push(candidate);
    }
  }
}

function crossBuckets(rows: Projected[], width: number): Map<number, Projected[]> {
  const buckets = new Map<number, Projected[]>();
  for (const item of rows) {
    const bucket = Math.floor(item.cross / width);
    const current = buckets.get(bucket) ?? [];
    current.push(item);
    buckets.set(bucket, current);
  }
  for (const entries of buckets.values()) entries.sort((a, b) => a.down - b.down);
  return buckets;
}

function upperBound(array: Projected[], point: number): number {
  let left = 0;
  let right = array.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (array[middle].down <= point) left = middle + 1;
    else right = middle;
  }
  return left;
}

function indexed(rows: Projected[], policy: Policy, graph: Graph): void {
  const maxRotor = Math.max(...rows.map(item => item.turbine.diameter / 2));
  const binWidth = Math.max(40, maxRotor);
  const buckets = crossBuckets(rows, binWidth);
  for (const from of rows) {
    const limit = from.turbine.diameter * policy.maxWakeDiameters;
    const span = from.turbine.diameter / 2 + policy.expansion * limit + maxRotor;
    const first = Math.floor((from.cross - span) / binWidth);
    const last = Math.floor((from.cross + span) / binWidth);
    for (let bucket = first; bucket <= last; bucket++) {
      const entries = buckets.get(bucket);
      if (!entries) continue;
      for (let i = upperBound(entries, from.down); i < entries.length; i++) {
        const to = entries[i];
        if (to.down - from.down > limit) break;
        graph.considered++;
        const candidate = edge(from, to, policy);
        if (!candidate) continue;
        graph.candidates++;
        graph.edges.push(candidate);
      }
    }
  }
}

function edgeOrder(a: Edge, b: Edge): number {
  return a.target === b.target ? (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
    : a.target < b.target ? -1 : 1;
}

export function buildGraph(turbines: Turbine[], flow: Flow, policy: Policy, backend: Backend): Graph {
  const graph: Graph = { backend, considered: 0, candidates: 0, edges: [] };
  if (!turbines.length || flow.status !== 'known') return graph;
  const projected = turbines.map(turbine => ({ turbine, ...project(turbine, flow) }));
  if (backend === 'direct') direct(projected, policy, graph);
  else indexed(projected, policy, graph);
  graph.edges.sort(edgeOrder);
  return graph;
}

export function upstream(graph: Graph): Map<string, Edge[]> {
  const incoming = new Map<string, Edge[]>();
  for (const edge of graph.edges) {
    const group = incoming.get(edge.target) ?? [];
    group.push(edge);
    incoming.set(edge.target, group);
  }
  return incoming;
}
