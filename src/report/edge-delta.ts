import { id, object, requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import { rounded } from '../met/flow.js';
import { assessFrame, type InstantReport, type Unit } from '../run/farm.js';
import type { Influence } from '../wake/combine.js';
import type { Backend } from '../wake/geometry.js';

interface PairRequest {
  from: string;
  to: string;
  scope: string | null;
}

export function readEdgeRequest(input: unknown): PairRequest {
  const row = object(input, 'edge-review');
  const from = id(row.from, 'from');
  const to = id(row.to, 'to');
  requireValue(from !== to, 'edge-review', '需要选择两个不同时点');
  return { from, to, scope: row.scope === undefined || row.scope === null ? null : id(row.scope, 'scope') };
}

function bySource(unit: Unit): Map<string, Influence> {
  return new Map(unit.rotor.influences.filter(row => row.deficit.high > 0).map(row => [row.source, row]));
}

function magnitudes(item: Influence) {
  return { geometry: { distance: rounded(item.edge.separation), coverage: rounded(item.edge.overlap),
    down: rounded(item.edge.down) }, state: item.status,
    loss: { low: rounded(item.deficit.low), high: rounded(item.deficit.high) } };
}

function compareUnit(left: Unit, right: Unit) {
  const before = bySource(left);
  const after = bySource(right);
  const added = [...after].filter(([id]) => !before.has(id)).map(([id, item]) => ({ id, ...magnitudes(item) }));
  const removed = [...before].filter(([id]) => !after.has(id)).map(([id, item]) => ({ id, ...magnitudes(item) }));
  const changed = [];
  for (const [id, a] of before) {
    const b = after.get(id);
    if (!b) continue;
    const former = magnitudes(a);
    const now = magnitudes(b);
    if (JSON.stringify(former) !== JSON.stringify(now)) changed.push({ id, before: former, after: now });
  }
  return { id: left.id, circuit: left.circuit, added, removed, changed,
    estimateBefore: left.power.central, estimateAfter: right.power.central };
}

function directionalChange(a: InstantReport, b: InstantReport) {
  if (a.flow.status !== 'known' || b.flow.status !== 'known') return null;
  return rounded(((b.flow.angle - a.flow.angle + 540) % 360) - 180);
}

export function reviewEdges(farm: Farm, policy: Policy, backend: Backend, request: PairRequest) {
  const left = farm.frames.find(row => row.key === request.from);
  const right = farm.frames.find(row => row.key === request.to);
  requireValue(left && right && left.at < right.at, 'edge-review', '时点不存在或先后顺序有误');
  const a = assessFrame(farm, left, policy, backend);
  const b = assessFrame(farm, right, policy, backend);
  const active = a.units.map((unit, i) => ({ unit, after: b.units[i] }))
    .filter(({ unit }) => request.scope === null || unit.circuit === request.scope);
  requireValue(active.length, 'edge-review.scope', '指定回路不存在');
  const reliable = a.flow.status === 'known' && b.flow.status === 'known';
  const detail = reliable ? active.map(({ unit, after }) => compareUnit(unit, after)) : null;
  detail?.sort((left, right) => textOrder(left.id, right.id));
  return { from: request.from, to: request.to, scope: request.scope,
    directionDelta: directionalChange(a, b), before: a.flow.status, after: b.flow.status, detail };
}
