import { id, list, number, object, requireValue, textOrder, type Farm, type Frame, type Policy } from '../model/input.js';
import { assessFrame, type InstantReport } from '../run/farm.js';
import { rounded, type Range } from '../met/flow.js';
import { summarize } from '../report/series.js';
import type { Backend } from '../wake/geometry.js';

interface Variant {
  id: string;
  offset: number;
  expansion: number | null;
  weight: number;
}

interface Plan {
  variants: Variant[];
  minimumWeight: number;
  rampKw: number;
}

function variant(value: unknown, i: number): Variant {
  const path = 'variants[' + i + ']';
  const row = object(value, path);
  return { id: id(row.id, path + '.id'), offset: number(row.offset ?? 0, path + '.offset', -90, 90),
    expansion: row.expansion === null || row.expansion === undefined ? null
      : number(row.expansion, path + '.expansion', 0.02, 0.4),
    weight: number(row.weight, path + '.weight', 0.001, 1000) };
}

export function readEnvelope(value: unknown): Plan {
  const row = object(value, 'envelope');
  const variants = list(row.variants, 'variants', 1, 24).map(variant);
  requireValue(new Set(variants.map(item => item.id)).size === variants.length, 'variants', '组名重复');
  variants.sort((a, b) => textOrder(a.id, b.id));
  return { variants, minimumWeight: number(row.minimumWeight ?? 0.7, 'minimumWeight', 0.01, 1),
    rampKw: number(row.rampKw ?? 1250, 'rampKw', 1, 5_000_000) };
}

function rotate(frame: Frame, offset: number): Frame {
  if (offset === 0) return frame;
  return { ...frame, readings: frame.readings.map(row => ({ ...row, from: ((row.from + offset) % 360 + 360) % 360 })) };
}

function solve(farm: Farm, frame: Frame, policy: Policy, backend: Backend, row: Variant) {
  const config = row.expansion === null ? policy : { ...policy, expansion: row.expansion };
  const report = assessFrame(farm, rotate(frame, row.offset), config, backend);
  return { variant: row, report, summary: summarize(report) };
}

interface Candidate {
  id: string;
  weight: number;
  range: Range;
  central: number | null;
}

function margin(candidates: Candidate[], minimum: number) {
  const observed = candidates.filter(candidate => candidate.central !== null);
  const total = candidates.reduce((sum, row) => sum + row.weight, 0);
  const weight = observed.reduce((sum, row) => sum + row.weight, 0);
  const accepted = weight / total;
  const range = { low: Math.min(...candidates.map(row => row.range.low)), high: Math.max(...candidates.map(row => row.range.high)) };
  const average = weight ? observed.reduce((sum, row) => sum + row.central! * row.weight, 0) / weight : null;
  return { range, central: accepted >= minimum && average !== null ? rounded(average) : null,
    supportedWeight: rounded(accepted), missing: candidates.filter(item => item.central === null).map(item => item.id) };
}

function origin(row: Variant, available: { range: Range; central: number | null }): Candidate {
  return { id: row.id, weight: row.weight, range: available.range, central: available.central };
}

type Alternative = ReturnType<typeof solve>;

function footprint(report: InstantReport): string[] {
  return report.units.flatMap(unit => unit.rotor.influences.map(item => item.source + '/' + unit.id));
}

function estimate(alternatives: Alternative[], minimum: number) {
  const reference = alternatives[0].report;
  const units = reference.units.map((item, index) => {
    const options = alternatives.map(variant => origin(variant.variant, variant.report.units[index].power));
    const possible = options.map(row => row.id);
    return { id: item.id, ...margin(options, minimum), used: possible };
  });
  const circuits = alternatives[0].summary.circuits.map((item, index) => {
    const options = alternatives.map(({ variant, summary }) =>
      origin(variant, { range: summary.circuits[index].kw, central: summary.circuits[index].central }));
    return { circuit: item.id, ...margin(options, minimum) };
  });
  const farm = alternatives.map(({ variant, summary }) =>
    origin(variant, { range: summary.farm.kw, central: summary.farm.central }));
  return { key: reference.key, at: reference.at, units, circuits, farm: margin(farm, minimum),
    alternatives: alternatives.map(({ variant, report, summary }) =>
      ({ id: variant.id, weight: variant.weight, angle: report.flow.angle, edges: footprint(report), farm: summary.farm })) };
}

function classify(range: Range, threshold: number) {
  if (range.low >= threshold) return 'rising';
  if (range.high <= -threshold) return 'falling';
  if (range.low > -threshold && range.high < threshold) return 'small';
  return 'unresolved';
}

function compared(left: Alternative[], right: Alternative[], plan: Plan, seconds: number, policy: Policy) {
  const base = { from: left[0].report.key, to: right[0].report.key, seconds };
  if (seconds > policy.maxGapSeconds) return { ...base, state: 'gap', aggregate: null, byVariant: [] };
  const byVariant = left.map(({ variant, summary }, i) => {
    const after = right[i].summary.farm;
    const before = summary.farm;
    const range = { low: after.kw.low - before.kw.high, high: after.kw.high - before.kw.low };
    const central = after.central === null || before.central === null ? null : rounded(after.central - before.central);
    return origin(variant, { range, central });
  });
  const aggregate = margin(byVariant, plan.minimumWeight);
  return { ...base, state: classify(aggregate.range, plan.rampKw), aggregate, byVariant };
}

export function envelope(farm: Farm, policy: Policy, backend: Backend, plan: Plan) {
  requireValue(farm.frames.length * farm.turbines.length * plan.variants.length <= 45_000,
    'envelope', '时点与方案组合过多，请缩小复核窗口');
  let previous: Alternative[] | null = null;
  const frames = [];
  const transitions = [];
  for (const frame of farm.frames) {
    const alternatives = plan.variants.map(variant => solve(farm, frame, policy, backend, variant));
    frames.push(estimate(alternatives, plan.minimumWeight));
    if (previous !== null) {
      transitions.push(compared(previous, alternatives, plan, (frame.at - previous[0].report.at) / 1000, policy));
    }
    previous = alternatives;
  }
  return { farm: farm.id, frames, transitions };
}
