import { id, list, number, object, requireValue, textOrder, type Farm, type Frame, type Policy } from '../model/input.js';
import { rounded } from '../met/flow.js';
import { summarize, type Aggregate } from '../report/series.js';
import { assessFrame } from '../run/farm.js';
import type { Backend } from '../wake/geometry.js';

interface Match {
  from: string;
  to: string;
  note: string;
}

interface Comparison {
  pairs: Match[];
  maximumSeconds: number;
}

export function readPairing(value: unknown, farm: Farm): Comparison {
  const row = object(value, 'pairing');
  const maximumSeconds = number(row.maximumSeconds, 'pairing.maximumSeconds', 1, 7 * 24 * 3600);
  const times = new Map(farm.frames.map(frame => [frame.key, frame.at]));
  const pairs = list(row.pairs, 'pairing.pairs', 1, 100).map((value, index) => {
    const name = 'pairs[' + index + ']';
    const item = object(value, name);
    const from = id(item.from, name + '.from');
    const to = id(item.to, name + '.to');
    const first = times.get(from);
    const last = times.get(to);
    requireValue(first !== undefined && last !== undefined && last > first, name, '需要两个有先后关系的有效时点');
    requireValue(last - first <= maximumSeconds * 1000, name, '超过允许时间跨度');
    return { from, to, note: item.note === undefined ? 'manual' : id(item.note, name + '.note') };
  });
  requireValue(new Set(pairs.map(row => row.from + '/' + row.to)).size === pairs.length, 'pairs', '重复比较');
  pairs.sort((a, b) => times.get(a.from)! - times.get(b.from)! || times.get(a.to)! - times.get(b.to)!);
  return { pairs, maximumSeconds };
}

interface Drivers {
  before: Aggregate;
  weatherOnly: Aggregate;
  stateOnly: Aggregate;
  after: Aggregate;
}

function separationOf(input: Drivers) {
  const values = [input.before, input.weatherOnly, input.stateOnly, input.after];
  const evidence = values.map(row => ({ id: row.id, central: row.central, kw: row.kw }));
  const [a, b, c, d] = values.map(row => row.central);
  if (a === null || b === null || c === null || d === null) {
    return { evidence, weather: null, operating: null, interaction: null, change: null };
  }
  return { evidence, weather: rounded(b - a), operating: rounded(c - a),
    interaction: rounded(d - c - b + a), change: rounded(d - a) };
}

function mixed(first: Frame, last: Frame, basis: 'weather' | 'state'): Frame {
  return basis === 'weather' ? { ...last, operating: first.operating } : { ...first, operating: last.operating };
}

export function decompose(farm: Farm, policy: Policy, backend: Backend, plan: Comparison) {
  const byId = new Map(farm.frames.map(frame => [frame.key, frame]));
  const actual = new Map<string, ReturnType<typeof summarize>>();
  const summaryFor = (frame: Frame) => {
    const prior = actual.get(frame.key);
    if (prior) return prior;
    const result = summarize(assessFrame(farm, frame, policy, backend));
    actual.set(frame.key, result);
    return result;
  };
  const result = [];
  for (const pair of plan.pairs) {
    const first = byId.get(pair.from)!;
    const last = byId.get(pair.to)!;
    const before = summaryFor(first);
    const after = summaryFor(last);
    const weatherOnly = summarize(assessFrame(farm, mixed(first, last, 'weather'), policy, backend));
    const stateOnly = summarize(assessFrame(farm, mixed(first, last, 'state'), policy, backend));
    const circuits = before.circuits.map((row, i) => ({ circuit: row.id,
      ...separationOf({ before: row, after: after.circuits[i], weatherOnly: weatherOnly.circuits[i], stateOnly: stateOnly.circuits[i] }) }));
    circuits.sort((a, b) => textOrder(a.circuit, b.circuit));
    result.push({ ...pair, farm: separationOf({ before: before.farm, after: after.farm,
      weatherOnly: weatherOnly.farm, stateOnly: stateOnly.farm }), circuits });
  }
  return { farm: farm.id, method: '固定输入做反事实比较，仅描述模型内差异', results: result };
}
