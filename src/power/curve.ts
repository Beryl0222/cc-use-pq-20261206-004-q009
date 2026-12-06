import { rounded, type Ambient, type Range } from '../met/flow.js';
import type { Operating, Turbine } from '../model/input.js';
import { yawFactor, type RotorWind } from '../wake/combine.js';

export interface Power {
  range: Range;
  central: number | null;
  state: 'modelled' | 'idle' | 'bounded';
  reasons: ('ambient' | 'direction' | 'status' | 'upstream' | 'cutout')[];
  wakeLoss: Range;
}

export function curveAt(turbine: Turbine, speed: number): number {
  if (speed >= turbine.cutout || speed < turbine.curve[0].speed) return 0;
  for (let i = 1; i < turbine.curve.length; i++) {
    const low = turbine.curve[i - 1];
    const high = turbine.curve[i];
    if (speed <= high.speed) return low.kw + (speed - low.speed) * (high.kw - low.kw) / (high.speed - low.speed);
  }
  return turbine.curve.at(-1)!.kw;
}

function powerAt(turbine: Turbine, speed: number, operating: Operating): number {
  const theoretical = curveAt(turbine, speed) * yawFactor(operating.angle) ** 3;
  return Math.min(theoretical, operating.cap ?? turbine.rating);
}

export function possiblePower(turbine: Turbine, range: Range, operating: Operating): Range {
  if (operating.state === 'idle') return { low: 0, high: 0 };
  const unknown = operating.state === 'unknown';
  const highAngle = unknown ? 0 : operating.angle;
  const setup = { ...operating, angle: highAngle };
  const floor = range.high >= turbine.cutout || unknown ? 0 : powerAt(turbine, range.low, setup);
  let ceiling = 0;
  if (range.low < turbine.cutout) {
    if (range.high >= turbine.cutout) {
      ceiling = Math.min(turbine.curve.at(-1)!.kw * yawFactor(highAngle) ** 3, setup.cap ?? turbine.rating);
    } else {
      ceiling = powerAt(turbine, range.high, setup);
    }
  }
  return { low: floor, high: ceiling };
}

export function estimate(turbine: Turbine, ambient: Ambient, wind: RotorWind, operating: Operating): Power {
  const range = possiblePower(turbine, wind.speed, operating);
  const baseline = possiblePower(turbine, ambient.speed, operating);
  const reasons: Power['reasons'] = [];
  if (operating.state === 'idle') {
    return { range, central: 0, state: 'idle', reasons, wakeLoss: { low: 0, high: 0 } };
  }
  if (ambient.central === null) reasons.push('ambient');
  if (wind.sourceState === 'indeterminate-direction') reasons.push('direction');
  if (operating.state === 'unknown') reasons.push('status');
  if (wind.influences.some(item => item.deficit.low !== item.deficit.high)) reasons.push('upstream');
  if (wind.speed.low < turbine.cutout && wind.speed.high >= turbine.cutout) reasons.push('cutout');
  const central = reasons.length || wind.central === null ? null : rounded(powerAt(turbine, wind.central, operating));
  const loss = wind.deficit.high === 0 ? { low: 0, high: 0 }
    : { low: baseline.low - range.high, high: baseline.high - range.low };
  return { range, central, state: central === null ? 'bounded' : 'modelled', reasons, wakeLoss: loss };
}
