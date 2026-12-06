import { id, list, number, object, requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import { rounded, type Range } from '../met/flow.js';
import { curveAt } from '../power/curve.js';
import { assessFrame } from '../run/farm.js';
import { yawFactor } from '../wake/combine.js';
import type { Backend } from '../wake/geometry.js';

interface Probe {
  frame: string;
  turbine: string;
  meter: Range;
}

interface Ledger {
  tolerance: number;
  observations: Probe[];
}

export function readMeters(value: unknown, farm: Farm): Ledger {
  const row = object(value, 'meter-log');
  requireValue(row.schema === 1, 'meter-log.schema', '版本无效');
  const names = new Map(farm.turbines.map(item => [item.id, item.rating]));
  const frames = new Map(farm.frames.map(item => [item.key, item.at]));
  const seen = new Set<string>();
  const observations = list(row.observations, 'meter-log.observations', 1, 3200).map((value, i) => {
    const path = 'meter-log.observations[' + i + ']';
    const row = object(value, path);
    const frame = id(row.frame, path + '.frame');
    const turbine = id(row.turbine, path + '.turbine');
    const rating = names.get(turbine);
    requireValue(frames.has(frame) && rating !== undefined, path, '未知时点或机组');
    const key = frame + '/' + turbine;
    requireValue(!seen.has(key), path, '同一机组与时刻的读数重复');
    seen.add(key);
    const reading = number(row.kw, path + '.kw', 0, rating);
    const uncertainty = number(row.error, path + '.error', 0, rating);
    return { frame, turbine, meter: { low: Math.max(0, reading - uncertainty), high: Math.min(rating, reading + uncertainty) } };
  });
  observations.sort((a, b) => frames.get(a.frame)! - frames.get(b.frame)! || textOrder(a.turbine, b.turbine));
  return { tolerance: number(row.tolerance ?? 0, 'meter-log.tolerance', 0, 50_000), observations };
}

type State = 'below-model' | 'above-model' | 'overlap';

function evidence(model: Range, meter: Range, tolerance: number): { error: Range; state: State; margin: number } {
  const error = { low: meter.low - model.high, high: meter.high - model.low };
  if (error.high < -tolerance) return { error, state: 'below-model', margin: rounded(-error.high) };
  if (error.low > tolerance) return { error, state: 'above-model', margin: rounded(error.low) };
  return { error, state: 'overlap', margin: 0 };
}

function estimateInputs(farm: Farm, policy: Policy, backend: Backend, meters: Ledger) {
  const required = new Set(meters.observations.map(row => row.frame));
  const predictions = new Map(farm.frames.filter(frame => required.has(frame.key))
    .map(frame => [frame.key, assessFrame(farm, frame, policy, backend)]));
  const turbines = new Map(farm.turbines.map(item => [item.id, item]));
  return meters.observations.map(item => {
    const frame = predictions.get(item.frame)!;
    const unit = frame.units.find(unit => unit.id === item.turbine)!;
    const target = turbines.get(item.turbine)!;
    const bound = evidence(unit.power.range, item.meter, meters.tolerance);
    const certainty = unit.power.state !== 'bounded';
    const baseline = unit.ambient.central === null || unit.operating.state === 'unknown'
      ? null : unit.operating.state === 'idle' ? 0
        : Math.min(curveAt(target, unit.ambient.central) * yawFactor(unit.operating.angle) ** 3,
          unit.operating.cap ?? target.rating);
    return { frame: frame.key, at: frame.at, turbine: unit.id, circuit: unit.circuit, ...bound, baseline,
      measured: item.meter, predicted: unit.power.range, hasCentral: certainty,
      possibleDonors: unit.rotor.influences.filter(row => row.deficit.high).map(row => row.source),
      reasons: unit.power.reasons };
  });
}

type Finding = ReturnType<typeof estimateInputs>[number];

function distribution(rows: Finding[]) {
  const result = { compared: 0, overlap: 0, 'below-model': 0, 'above-model': 0, bounded: 0, worstMargin: 0 };
  for (const row of rows) {
    result.compared++;
    result[row.state]++;
    if (!row.hasCentral) result.bounded++;
    result.worstMargin = Math.max(result.worstMargin, row.margin);
  }
  return result;
}

export function analyzeMeters(farm: Farm, policy: Policy, backend: Backend, meters: Ledger) {
  const findings = estimateInputs(farm, policy, backend, meters);
  const groups = new Map<string, Finding[]>();
  for (const row of findings) {
    const group = groups.get(row.circuit) ?? [];
    group.push(row);
    groups.set(row.circuit, group);
  }
  const byCircuit = [...groups].sort(([a], [b]) => textOrder(a, b)).map(([circuit, rows]) =>
    ({ circuit, ...distribution(rows) }));
  return { farm: farm.id, total: distribution(findings), byCircuit, findings };
}
