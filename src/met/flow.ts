import { textOrder, type Farm, type Frame, type Mast, type Point, type Policy, type Reading, type Turbine } from '../model/input.js';

export interface Range { low: number; high: number }
export interface Flow extends Point {
  angle: number;
  coherence: number;
  families: number;
  status: 'known' | 'insufficient' | 'conflicting' | 'calm';
}

export interface SourceWeight {
  source: string;
  family: string;
  distance: number;
  weight: number;
  wind: number;
  error: number;
}

export interface Ambient {
  speed: Range;
  central: number | null;
  sources: SourceWeight[];
  families: number;
  status: 'observed' | 'undersampled' | 'outside-range';
}

export function rounded(value: number): number {
  const answer = Math.round(value * 1e9) / 1e9;
  return answer === 0 ? 0 : answer;
}

export function direction(from: number): Point {
  const radians = from * Math.PI / 180;
  return { east: -Math.sin(radians), north: -Math.cos(radians) };
}

type Input = { reading: Reading; site: Mast };

export function observations(farm: Farm, frame: Frame): Input[] {
  const byMast = new Map(farm.masts.map(mast => [mast.id, mast]));
  return frame.readings.map(reading => ({ reading, site: byMast.get(reading.source)! }));
}

function stronger(a: Input, b: Input): number {
  return a.reading.error - b.reading.error || textOrder(a.site.id, b.site.id);
}

function represented(input: Input[]): Input[] {
  const picks = new Map<string, Input>();
  for (const item of input) {
    const former = picks.get(item.site.family);
    if (!former || stronger(item, former) < 0) picks.set(item.site.family, item);
  }
  return [...picks.values()].sort((a, b) => textOrder(a.site.family, b.site.family));
}

export function meanFlow(data: Input[], policy: Policy): Flow {
  const chosen = represented(data);
  let east = 0;
  let north = 0;
  let total = 0;
  for (const { reading } of chosen) {
    const unit = direction(reading.from);
    const weight = reading.speed / (1 + reading.error);
    east += unit.east * weight;
    north += unit.north * weight;
    total += weight;
  }
  const strength = Math.hypot(east, north);
  const coherence = total ? Math.min(1, strength / total) : 0;
  const angle = strength ? (Math.atan2(east, north) * 180 / Math.PI + 360) % 360 : 0;
  const status = chosen.length < policy.minFamilies ? 'insufficient'
    : total / chosen.length < policy.minDirectionalSpeed ? 'calm'
      : coherence < policy.minCoherence ? 'conflicting' : 'known';
  return { east: strength ? east / strength : 0, north: strength ? north / strength : 0,
    angle: rounded(angle), coherence: rounded(coherence), families: chosen.length, status };
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.east - b.east, a.north - b.north);
}

function closer(a: SourceWeight, b: SourceWeight): number {
  return b.weight - a.weight || textOrder(a.source, b.source);
}

export function ambientAt(target: Turbine, data: Input[], policy: Policy): Ambient {
  const ranked = new Map<string, SourceWeight>();
  for (const { reading, site } of data) {
    const separation = distance(target, site);
    if (separation > policy.sensorRadius) continue;
    const scale = (target.height / site.height) ** policy.shear;
    const weight = 1 / (1 + (separation / 250) ** 2) / (1 + reading.error);
    const member = { source: site.id, family: site.family, distance: separation, weight,
      wind: reading.speed * scale, error: reading.error * scale };
    const previous = ranked.get(site.family);
    if (!previous || closer(member, previous) < 0) ranked.set(site.family, member);
  }
  const sources = [...ranked.values()].sort((a, b) => textOrder(a.family, b.family));
  const families = sources.length;
  if (families < policy.minFamilies) {
    return { speed: { low: 0, high: policy.maxWind }, central: null, sources, families,
      status: families ? 'undersampled' : 'outside-range' };
  }
  const weight = sources.reduce((sum, row) => sum + row.weight, 0);
  const central = sources.reduce((sum, row) => sum + row.weight * row.wind, 0) / weight;
  const spread = sources.reduce((worst, row) => Math.max(worst, Math.abs(row.wind - central) + row.error), 0);
  return { central: rounded(central), sources, families, status: 'observed',
    speed: { low: Math.max(0, central - spread), high: central + spread } };
}
