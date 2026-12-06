import { requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import { assessFrame } from '../run/farm.js';
import type { Backend, Edge } from './geometry.js';

interface Group {
  id: string;
  span: number;
  machines: string[];
  edges: number;
  independent: boolean;
}

interface Adjacency {
  outgoing: Map<string, Edge[]>;
  incoming: Map<string, Edge[]>;
}

function append(map: Map<string, Edge[]>, key: string, edge: Edge): void {
  const existing = map.get(key) ?? [];
  existing.push(edge);
  map.set(key, existing);
}

function index(edges: Edge[]): Adjacency {
  const outgoing = new Map<string, Edge[]>();
  const incoming = new Map<string, Edge[]>();
  for (const edge of edges) {
    append(outgoing, edge.source, edge);
    append(incoming, edge.target, edge);
  }
  return { outgoing, incoming };
}

function closure(id: string, edges: Map<string, Edge[]>, next: (edge: Edge) => string): string[] {
  const complete = new Set([id]);
  const pending = [id];
  for (let i = 0; i < pending.length; i++) {
    for (const arc of edges.get(pending[i]) ?? []) {
      const name = next(arc);
      if (complete.has(name)) continue;
      complete.add(name);
      pending.push(name);
    }
  }
  complete.delete(id);
  return [...complete].sort(textOrder);
}

function weakCluster(all: string[], graph: Adjacency, circuit: Map<string, string>): Group[] {
  const unseen = new Set(all);
  const output: Group[] = [];
  for (const id of all) {
    if (!unseen.delete(id)) continue;
    const cluster = [id];
    let edgeCount = 0;
    const circuits = new Set([circuit.get(id)]);
    for (let i = 0; i < cluster.length; i++) {
      const current = cluster[i];
      const outgoing = graph.outgoing.get(current) ?? [];
      const incoming = graph.incoming.get(current) ?? [];
      edgeCount += outgoing.length;
      for (const member of [...outgoing.map(row => row.target), ...incoming.map(row => row.source)]) {
        if (unseen.delete(member)) cluster.push(member);
        circuits.add(circuit.get(member));
      }
    }
    output.push({ id, span: circuits.size, machines: cluster.sort(textOrder), edges: edgeCount, independent: edgeCount === 0 });
  }
  return output;
}

function directInfluence(all: string[], graph: Adjacency) {
  return all.map(id => {
    const descendants = closure(id, graph.outgoing, edge => edge.target);
    const ancestors = closure(id, graph.incoming, edge => edge.source);
    const outgoing = graph.outgoing.get(id) ?? [];
    const incoming = graph.incoming.get(id) ?? [];
    return { id, targets: outgoing.map(edge => edge.target).sort(textOrder), sources: incoming.map(edge => edge.source).sort(textOrder),
      descendants, ancestors };
  });
}

export function dependencies(farm: Farm, frameId: string, policy: Policy, backend: Backend) {
  const frame = farm.frames.find(row => row.key === frameId);
  requireValue(frame, 'frame', '时点不存在');
  const report = assessFrame(farm, frame, policy, backend);
  const edges = report.units.flatMap(unit => unit.rotor.influences.filter(item => item.deficit.high > 0).map(item => item.edge));
  const map = index(edges);
  const ids = report.units.map(row => row.id).sort(textOrder);
  const circuit = new Map(report.units.map(unit => [unit.id, unit.circuit]));
  const components = report.flow.status === 'known' ? weakCluster(ids, map, circuit) : null;
  const connections = report.flow.status === 'known' ? directInfluence(ids, map) : null;
  return { frame: frameId, flow: report.flow, arcs: edges.length, components, connections };
}
