import { id, instant, list, number, object, requireValue, textOrder, type Farm, type Frame, type Operating, type Policy } from '../model/input.js';
import { rounded } from '../met/flow.js';
import { assessFrame } from '../run/farm.js';
import { summarize, type Aggregate } from '../report/series.js';
import type { Backend } from '../wake/geometry.js';

interface Edit extends Operating {
  start: number;
  stop: number;
}

interface Scenario {
  id: string;
  edits: Edit[];
}

function parseEdit(value: unknown, farm: Farm, where: string): Edit {
  const row = object(value, where);
  const turbine = id(row.turbine, where + '.turbine');
  const unit = farm.turbines.find(item => item.id === turbine);
  requireValue(unit, where + '.turbine', '未登记机组');
  const state = row.state;
  requireValue(state === 'online' || state === 'idle' || state === 'unknown', where + '.state', '状态无效');
  const start = instant(row.start, where + '.start');
  const stop = instant(row.stop, where + '.stop');
  requireValue(start < stop, where, '变更区间应递增');
  requireValue(farm.frames.some(frame => frame.at >= start && frame.at < stop), where, '变更没有包含真实时点');
  return { turbine, state, start, stop, angle: number(row.angle ?? 0, where + '.angle', -85, 85),
    cap: row.cap === undefined || row.cap === null ? null : number(row.cap, where + '.cap', 0, unit.rating) };
}

export function readScenario(value: unknown, farm: Farm): Scenario {
  const row = object(value, 'scenario');
  const edits = list(row.edits, 'scenario.edits', 1, 400)
    .map((value, index) => parseEdit(value, farm, 'scenario.edits[' + index + ']'));
  edits.sort((a, b) => textOrder(a.turbine, b.turbine) || a.start - b.start);
  for (let i = 1; i < edits.length; i++) {
    const before = edits[i - 1];
    const next = edits[i];
    requireValue(before.turbine !== next.turbine || before.stop <= next.start, 'scenario.edits', '同一机组变更重叠');
  }
  return { id: id(row.id, 'scenario.id'), edits };
}

function modified(frame: Frame, edits: Edit[]): { frame: Frame; changed: string[] } {
  const operations = new Map(frame.operating.map(item => [item.turbine, item]));
  const changed: string[] = [];
  for (const edit of edits) {
    if (edit.start > frame.at || edit.stop <= frame.at) continue;
    const { turbine, state, angle, cap } = edit;
    const original = operations.get(turbine);
    if (!original || original.state !== state || original.angle !== angle || original.cap !== cap) changed.push(turbine);
    operations.set(turbine, { turbine, state, angle, cap });
  }
  return { frame: { ...frame, operating: [...operations.values()] }, changed };
}

function change(before: Aggregate, after: Aggregate) {
  return { id: before.id,
    delta: { low: rounded(after.kw.low - before.kw.high), high: rounded(after.kw.high - before.kw.low) },
    central: before.central === null || after.central === null ? null : rounded(after.central - before.central),
    bounded: [before.bounded, after.bounded],
  };
}

function caseFrame(farm: Farm, frame: Frame, policy: Policy, backend: Backend, edited: ReturnType<typeof modified>) {
  const before = assessFrame(farm, frame, policy, backend);
  const after = assessFrame(farm, edited.frame, policy, backend);
  const left = summarize(before);
  const right = summarize(after);
  const direct = new Set(edited.changed);
  const impacted = [];
  for (let i = 0; i < before.units.length; i++) {
    const a = before.units[i];
    const b = after.units[i];
    if (!direct.has(a.id) && JSON.stringify(a.rotor) === JSON.stringify(b.rotor)) continue;
    impacted.push({ id: a.id, operated: direct.has(a.id),
      deficits: [a.rotor.deficit, b.rotor.deficit], powers: [a.power, b.power] });
  }
  return { frame: frame.key, at: frame.at, direct: edited.changed, impacted,
    farm: change(left.farm, right.farm), circuits: left.circuits.map((row, i) => change(row, right.circuits[i])) };
}

export function compareScenario(farm: Farm, policy: Policy, backend: Backend, scenario: Scenario) {
  const frames = [];
  for (const frame of farm.frames) {
    const edited = modified(frame, scenario.edits);
    if (edited.changed.length) frames.push(caseFrame(farm, frame, policy, backend, edited));
  }
  return { scenario: scenario.id, farm: farm.id, frames };
}
