import { type Farm, type Frame, type Policy, textOrder } from '../model/input.js';
import { ambientAt, direction, meanFlow, observations, rounded } from './flow.js';

interface Pair {
  first: string;
  second: string;
  sameFamily: boolean;
  speedGap: number;
  directionGap: number | null;
  compatibleSpeed: boolean;
}

function deltaDegrees(first: number, second: number): number {
  return Math.abs(((first - second + 540) % 360) - 180);
}

export function stationPairs(frame: Frame, farm: Farm, policy: Policy): Pair[] {
  const data = observations(farm, frame);
  const pairs: Pair[] = [];
  for (let left = 0; left < data.length; left++) {
    for (let right = left + 1; right < data.length; right++) {
      const a = data[left];
      const b = data[right];
      const hA = (100 / a.site.height) ** policy.shear;
      const hB = (100 / b.site.height) ** policy.shear;
      const difference = Math.abs(a.reading.speed * hA - b.reading.speed * hB);
      const enoughSpeed = Math.min(a.reading.speed, b.reading.speed) >= policy.minDirectionalSpeed;
      pairs.push({ first: a.site.id, second: b.site.id, sameFamily: a.site.family === b.site.family,
        speedGap: rounded(difference),
        compatibleSpeed: difference <= a.reading.error * hA + b.reading.error * hB,
        directionGap: enoughSpeed ? rounded(deltaDegrees(a.reading.from, b.reading.from)) : null });
    }
  }
  return pairs;
}

function familyRemoval(frame: Frame, farm: Farm, policy: Policy) {
  const input = observations(farm, frame);
  const families = new Set(input.map(item => item.site.family));
  const baseline = meanFlow(input, policy);
  const exclusions = [];
  for (const family of [...families].sort(textOrder)) {
    const reduced = input.filter(item => item.site.family !== family);
    const remaining = meanFlow(reduced, policy);
    const lost = [];
    for (const item of farm.turbines) {
      const a = ambientAt(item, input, policy);
      const b = ambientAt(item, reduced, policy);
      if (a.central !== null && b.central === null) lost.push(item.id);
    }
    const shift = baseline.status === 'known' && remaining.status === 'known'
      ? rounded(deltaDegrees(baseline.angle, remaining.angle)) : null;
    exclusions.push({ family, remaining: remaining.status, shift, lost });
  }
  return exclusions;
}

export function monitor(farm: Farm, frame: Frame, policy: Policy) {
  const data = observations(farm, frame);
  const present = new Set(data.map(item => item.site.id));
  const absent = farm.masts.filter(mast => !present.has(mast.id)).map(mast => mast.id);
  const evidence = data.map(({ site, reading }) => ({ source: site.id, family: site.family, speed: reading.speed,
    direction: direction(reading.from), error: reading.error }));
  return { frame: frame.key, flow: meanFlow(data, policy), absent,
    evidence, pairs: stationPairs(frame, farm, policy), withoutFamily: familyRemoval(frame, farm, policy) };
}
