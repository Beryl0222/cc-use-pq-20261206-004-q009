import type { Ambient, Flow, Range } from '../met/flow.js';
import { rounded } from '../met/flow.js';
import type { Operating, Policy } from '../model/input.js';
import type { Edge } from './geometry.js';

export interface Influence {
  source: string;
  edge: Edge;
  status: Operating['state'];
  deficit: Range;
}

export interface RotorWind {
  speed: Range;
  central: number | null;
  deficit: Range;
  influences: Influence[];
  sourceState: 'tracked' | 'indeterminate-direction';
}

export function operatingIndex(items: Operating[]): Map<string, Operating> {
  return new Map(items.map(item => [item.turbine, item]));
}

export function modeFor(name: string, modes: Map<string, Operating>): Operating {
  return modes.get(name) ?? { turbine: name, state: 'unknown', angle: 0, cap: null };
}

export function yawFactor(angle: number): number {
  return Math.max(0, Math.cos(angle * Math.PI / 180));
}

function strength(edge: Edge, operating: Operating): Influence {
  const loss = edge.centerLoss * edge.overlap;
  const status = operating.state;
  const active = loss * yawFactor(operating.angle) ** 2;
  const deficit = status === 'idle' ? { low: 0, high: 0 }
    : status === 'online' ? { low: active, high: active } : { low: 0, high: loss };
  return { source: edge.source, edge, status, deficit };
}

function rss(influences: Influence[], range: keyof Range): number {
  return Math.sqrt(influences.reduce((sum, item) => sum + item.deficit[range] ** 2, 0));
}

export function combine(ambient: Ambient, flow: Flow, edges: Edge[], modes: Map<string, Operating>, policy: Policy): RotorWind {
  if (flow.status !== 'known') {
    return { central: null, sourceState: 'indeterminate-direction', influences: [],
      deficit: { low: 0, high: policy.maxDeficit },
      speed: { low: ambient.speed.low * (1 - policy.maxDeficit), high: ambient.speed.high } };
  }
  const influences = edges.map(item => strength(item, modeFor(item.source, modes)));
  const low = Math.min(policy.maxDeficit, rss(influences, 'low'));
  const high = Math.min(policy.maxDeficit, rss(influences, 'high'));
  return { influences, deficit: { low, high }, sourceState: 'tracked',
    speed: { low: ambient.speed.low * (1 - high), high: ambient.speed.high * (1 - low) },
    central: ambient.central !== null && low === high ? rounded(ambient.central * (1 - low)) : null };
}
