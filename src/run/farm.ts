import { ambientAt, meanFlow, observations, type Ambient, type Flow } from '../met/flow.js';
import type { Farm, Frame, Operating, Policy, Turbine } from '../model/input.js';
import { estimate, type Power } from '../power/curve.js';
import { combine, modeFor, operatingIndex, type RotorWind } from '../wake/combine.js';
import { buildGraph, upstream, type Backend, type Graph } from '../wake/geometry.js';

export interface Unit {
  id: string;
  circuit: string;
  operating: Operating;
  ambient: Ambient;
  rotor: RotorWind;
  power: Power;
}

export interface InstantReport {
  key: string;
  at: number;
  flow: Flow;
  units: Unit[];
  work: Omit<Graph, 'edges'>;
}

function calculate(turbine: Turbine, input: ReturnType<typeof observations>, flow: Flow,
  incoming: ReturnType<typeof upstream>, modes: Map<string, Operating>, policy: Policy): Unit {
  const ambient = ambientAt(turbine, input, policy);
  const operating = modeFor(turbine.id, modes);
  const rotor = combine(ambient, flow, incoming.get(turbine.id) ?? [], modes, policy);
  return { id: turbine.id, circuit: turbine.circuit, operating, ambient, rotor,
    power: estimate(turbine, ambient, rotor, operating) };
}

export function assessFrame(farm: Farm, frame: Frame, policy: Policy, backend: Backend): InstantReport {
  const input = observations(farm, frame);
  const flow = meanFlow(input, policy);
  const graph = buildGraph(farm.turbines, flow, policy, backend);
  const incoming = upstream(graph);
  const modes = operatingIndex(frame.operating);
  return { key: frame.key, at: frame.at, flow, work: { backend, considered: graph.considered, candidates: graph.candidates },
    units: farm.turbines.map(turbine => calculate(turbine, input, flow, incoming, modes, policy)) };
}

export function assess(farm: Farm, policy: Policy, backend: Backend): InstantReport[] {
  return farm.frames.map(frame => assessFrame(farm, frame, policy, backend));
}

export function compareBackends(farm: Farm, policy: Policy) {
  const frames = [];
  let equal = true;
  let directCount = 0;
  let indexedCount = 0;
  for (const frame of farm.frames) {
    const direct = assessFrame(farm, frame, policy, 'direct');
    const indexed = assessFrame(farm, frame, policy, 'indexed');
    const byUnit = direct.units.filter((unit, i) => JSON.stringify(unit) !== JSON.stringify(indexed.units[i]))
      .map(unit => unit.id);
    equal &&= byUnit.length === 0;
    directCount += direct.work.considered;
    indexedCount += indexed.work.considered;
    frames.push({ key: frame.key, differences: byUnit, direct: direct.work, indexed: indexed.work });
  }
  return { equal, directCount, indexedCount, frames };
}
