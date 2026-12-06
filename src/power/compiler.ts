import type { Operating, Turbine } from '../model/input.js';
import { curveAt, possiblePower } from './curve.js';
import { rounded, type Range } from '../met/flow.js';
import { yawFactor } from '../wake/combine.js';

interface Segment {
  low: number;
  high: number;
  base: number;
  rate: number;
  endpoint: 'curve' | 'cap' | 'cutout';
}

export function compileCurve(unit: Turbine, config: Operating): Segment[] {
  const yaw = config.state === 'unknown' ? 1 : yawFactor(config.angle) ** 3;
  const cap = config.cap ?? unit.rating;
  const knots = unit.curve;
  const output: Segment[] = [];
  if (config.state === 'idle') return [{ low: 0, high: unit.cutout, base: 0, rate: 0, endpoint: 'cutout' }];
  if (knots[0].speed > 0) output.push({ low: 0, high: knots[0].speed, base: 0, rate: 0, endpoint: 'curve' });
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1];
    const b = knots[i];
    const power = a.kw * yaw;
    const delta = (b.kw - a.kw) * yaw;
    const rate = delta / (b.speed - a.speed);
    if (power >= cap) {
      output.push({ low: a.speed, high: b.speed, base: cap, rate: 0, endpoint: 'cap' });
    } else if (power + delta > cap) {
      const at = a.speed + (cap - power) / rate;
      output.push({ low: a.speed, high: at, base: power, rate, endpoint: 'cap' });
      output.push({ low: at, high: b.speed, base: cap, rate: 0, endpoint: 'curve' });
    } else {
      output.push({ low: a.speed, high: b.speed, base: power, rate, endpoint: 'curve' });
    }
  }
  const last = knots.at(-1)!;
  output.push({ low: last.speed, high: unit.cutout, base: Math.min(last.kw * yaw, cap), rate: 0, endpoint: 'cutout' });
  return output;
}

export function inverseRange(unit: Turbine, config: Operating, target: Range) {
  const parts = compileCurve(unit, config);
  const eligible = [];
  for (const segment of parts) {
    const peak = segment.base + segment.rate * (segment.high - segment.low);
    if (peak < target.low || segment.base > target.high) continue;
    if (segment.rate === 0) {
      eligible.push({ from: segment.low, to: segment.high, endIncluded: false, kW: segment.base });
    } else {
      const from = Math.max(segment.low, segment.low + (target.low - segment.base) / segment.rate);
      const to = Math.min(segment.high, segment.low + (target.high - segment.base) / segment.rate);
      if (from < segment.high && from <= to) {
        eligible.push({ from: rounded(from), to: rounded(to), endIncluded: to < segment.high, kW: null });
      }
    }
  }
  const aboveCutout = target.low === 0;
  return { eligible, aboveCutout, conditionalOnAvailable: config.state === 'unknown' };
}

export function curveDiagnostic(unit: Turbine, config: Operating, window: Range, measured: Range) {
  return {
    unit: unit.id,
    state: config.state,
    speed: window,
    cutoutSpeed: unit.cutout,
    crossesCutout: window.low < unit.cutout && window.high >= unit.cutout,
    activeCapKw: config.cap,
    power: possiblePower(unit, window, config),
    bareAtBounds: [rounded(curveAt(unit, window.low)), rounded(curveAt(unit, window.high))],
    compatibleSpeed: inverseRange(unit, config, measured),
    segments: compileCurve(unit, config),
  };
}
