import { parseFarm, parsePolicy, type Operating, type Turbine } from '../src/model/input.js';

export function turbine(id: string, east: number, north = 0, circuit = 'east'): Turbine {
  return { id, east, north, circuit, diameter: 100, height: 100, thrust: 0.75, rating: 3000, cutout: 25,
    curve: [{ speed: 3, kw: 0 }, { speed: 8, kw: 850 }, { speed: 12, kw: 2250 }, { speed: 16, kw: 3000 }] };
}

export function buildInput(name = 'shoal') {
  const turbines = [turbine('front', 0), turbine('behind', 460), turbine('other', 440, 850, 'north')];
  const masts = [
    { id: 'a', family: 'mast-a', east: 0, north: 200, height: 100 },
    { id: 'b', family: 'mast-b', east: 500, north: 200, height: 100 },
    { id: 'redundant', family: 'mast-a', east: 120, north: 0, height: 100 },
  ];
  const frame = (key: string, at: string, speed: number, from: number) => ({
    key, at,
    readings: masts.map(item => ({ source: item.id, speed, from, error: item.id === 'redundant' ? 0.5 : 0 })),
    operating: turbines.map(item => mode(item.id)),
  });
  return { schema: 1, id: name, turbines, masts, frames: [
    frame('early', '2026-01-10T10:00:00Z', 9, 270), frame('late', '2026-01-10T10:10:00Z', 12, 270),
    frame('after', '2026-01-10T10:40:00Z', 10, 90),
  ] };
}

export function mode(turbine: string, state: Operating['state'] = 'online', angle = 0, cap: number | null = null): Operating {
  return { turbine, state, angle, cap };
}

export function fixture(name?: string) {
  return parseFarm(buildInput(name));
}

export const policy = parsePolicy();

export function near(a: number, b: number, epsilon = 1e-7): boolean {
  return Math.abs(a - b) <= epsilon;
}
