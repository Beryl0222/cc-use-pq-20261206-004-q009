import { rounded, type Range } from '../met/flow.js';
import { instant, list, object, requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import type { InstantReport, Unit } from '../run/farm.js';

export interface Aggregate {
  id: string;
  kw: Range;
  central: number | null;
  tracked: number;
  bounded: number;
  units: string[];
}

export interface SummaryFrame {
  key: string;
  at: number;
  circuits: Aggregate[];
  farm: Aggregate;
}

interface Window {
  from: number;
  to: number;
}

export type RampState = 'rising' | 'falling' | 'small' | 'unresolved' | 'gap';

export interface Change {
  from: string;
  to: string;
  scope: string;
  durationSeconds: number;
  difference: Range | null;
  central: number | null;
  state: RampState;
}

export interface Energy {
  scope: string;
  kwh: Range;
  coveredSeconds: number;
  missingSeconds: number;
  centralKwh: number | null;
}

export function aggregate(id: string, units: Unit[]): Aggregate {
  let low = 0;
  let high = 0;
  let central = 0;
  let bounded = 0;
  const members: string[] = [];
  for (const unit of units) {
    const item = unit.power;
    low += item.range.low;
    high += item.range.high;
    if (item.central === null) bounded++;
    else central += item.central;
    members.push(unit.id);
  }
  return { id, kw: { low, high }, central: bounded ? null : rounded(central), tracked: units.length - bounded,
    bounded, units: members };
}

export function summarize(report: InstantReport): SummaryFrame {
  const grouped = new Map<string, Unit[]>();
  for (const unit of report.units) {
    const existing = grouped.get(unit.circuit) ?? [];
    existing.push(unit);
    grouped.set(unit.circuit, existing);
  }
  const circuits = [...grouped].sort(([a], [b]) => textOrder(a, b)).map(([name, members]) => aggregate(name, members));
  return { key: report.key, at: report.at, circuits, farm: aggregate('@farm', report.units) };
}

function slopeState(range: Range, minimum: number): RampState {
  if (range.low >= minimum) return 'rising';
  if (range.high <= -minimum) return 'falling';
  if (range.low > -minimum && range.high < minimum) return 'small';
  return 'unresolved';
}

function changes(a: SummaryFrame, b: SummaryFrame, policy: Policy): Change[] {
  const durationSeconds = (b.at - a.at) / 1000;
  const before = [a.farm, ...a.circuits];
  const after = new Map([b.farm, ...b.circuits].map(row => [row.id, row]));
  return before.map(left => {
    const right = after.get(left.id);
    const header = { from: a.key, to: b.key, scope: left.id, durationSeconds };
    if (!right || durationSeconds > policy.maxGapSeconds) {
      return { ...header, state: 'gap', difference: null, central: null };
    }
    const difference = { low: right.kw.low - left.kw.high, high: right.kw.high - left.kw.low };
    return { ...header, state: slopeState(difference, policy.rampKw), difference,
      central: left.central === null || right.central === null ? null : rounded(right.central - left.central) };
  });
}

export function ramps(frames: SummaryFrame[], policy: Policy): Change[] {
  const found: Change[] = [];
  for (let i = 1; i < frames.length; i++) found.push(...changes(frames[i - 1], frames[i], policy));
  return found;
}

export function readWindow(value: unknown): Window {
  const row = object(value, 'window');
  const from = instant(row.from, 'window.from');
  const to = instant(row.to, 'window.to');
  requireValue(to > from, 'window', '时间窗必须递增');
  return { from, to };
}

function linear(a: number, b: number, position: number): number {
  return a + (b - a) * position;
}

function trapezoid(a: number, b: number, start: number, stop: number, hours: number): number {
  return (linear(a, b, start) + linear(a, b, stop)) / 2 * hours;
}

interface EnergyState {
  total: Energy;
  centralAvailable: boolean;
}

function ratingByScope(farm: Farm): Map<string, number> {
  const ratings = new Map([['@farm', 0]]);
  for (const unit of farm.turbines) {
    ratings.set('@farm', ratings.get('@farm')! + unit.rating);
    ratings.set(unit.circuit, (ratings.get(unit.circuit) ?? 0) + unit.rating);
  }
  return ratings;
}

function accumulating(scopes: Map<string, number>): Map<string, EnergyState> {
  return new Map([...scopes].map(([scope]) => [scope, {
    total: { scope, kwh: { low: 0, high: 0 }, coveredSeconds: 0, missingSeconds: 0, centralKwh: 0 },
    centralAvailable: true,
  }]));
}

function addInterval(state: EnergyState, a: Aggregate, b: Aggregate, start: number, stop: number, seconds: number): void {
  const hours = seconds / 3600;
  const total = state.total;
  total.coveredSeconds += seconds;
  total.kwh.low += trapezoid(a.kw.low, b.kw.low, start, stop, hours);
  total.kwh.high += trapezoid(a.kw.high, b.kw.high, start, stop, hours);
  if (a.central === null || b.central === null) state.centralAvailable = false;
  else total.centralKwh! += trapezoid(a.central, b.central, start, stop, hours);
}

export function integrate(farm: Farm, frames: SummaryFrame[], window: Window, policy: Policy): Energy[] {
  const ratings = ratingByScope(farm);
  const sums = accumulating(ratings);
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1];
    const b = frames[i];
    const span = b.at - a.at;
    if (span > policy.maxGapSeconds * 1000) continue;
    const lower = Math.max(window.from, a.at);
    const upper = Math.min(window.to, b.at);
    if (upper <= lower) continue;
    const start = (lower - a.at) / span;
    const stop = (upper - a.at) / span;
    const seconds = (upper - lower) / 1000;
    const left = [a.farm, ...a.circuits];
    const right = new Map([b.farm, ...b.circuits].map(row => [row.id, row]));
    for (const row of left) {
      const next = right.get(row.id);
      if (next) addInterval(sums.get(row.id)!, row, next, start, stop, seconds);
    }
  }
  const duration = (window.to - window.from) / 1000;
  return [...sums].sort(([a], [b]) => textOrder(a, b)).map(([scope, state]) => {
    const total = state.total;
    const missing = duration - total.coveredSeconds;
    const unknown = missing * ratings.get(scope)! / 3600;
    return { ...total, missingSeconds: missing, kwh: { low: rounded(total.kwh.low), high: rounded(total.kwh.high + unknown) },
      centralKwh: missing || !state.centralAvailable ? null : rounded(total.centralKwh!) };
  });
}

export function dailyWindows(value: unknown): Window[] {
  const parsed = list(value, 'windows', 1, 48).map(readWindow);
  parsed.sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < parsed.length; i++) {
    requireValue(parsed[i].from >= parsed[i - 1].to, 'windows', '窗口重叠，合计会重复计入发电量');
  }
  return parsed;
}
