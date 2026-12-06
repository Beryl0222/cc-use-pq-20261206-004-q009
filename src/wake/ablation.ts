import { id, list, object, requireValue, type Farm, type Policy } from '../model/input.js';
import { meanFlow, observations, rounded } from '../met/flow.js';
import { estimate } from '../power/curve.js';
import { assessFrame } from '../run/farm.js';
import { combine, operatingIndex } from './combine.js';
import type { Backend } from './geometry.js';

interface Request {
  frame: string;
  turbine: string;
  donors: string[];
}

export function readAblation(value: unknown): Request {
  const row = object(value, 'ablation');
  const donors = list(row.donors, 'ablation.donors', 1, 400).map(item => id(item, 'donor'));
  requireValue(donors.length === new Set(donors).size, 'ablation.donors', '重复来源');
  return { donors, frame: id(row.frame, 'ablation.frame'), turbine: id(row.turbine, 'ablation.turbine') };
}

export function ablate(farm: Farm, policy: Policy, backend: Backend, request: Request) {
  const frame = farm.frames.find(row => row.key === request.frame);
  const turbine = farm.turbines.find(row => row.id === request.turbine);
  requireValue(frame && turbine, 'ablation', '时点或机组不存在');
  const input = observations(farm, frame);
  const flow = meanFlow(input, policy);
  const report = assessFrame(farm, frame, policy, backend);
  requireValue(flow.status === 'known', 'ablation.frame', '风向无法判定');
  const unit = report.units.find(row => row.id === request.turbine)!;
  const supports = unit.rotor.influences.filter(row => row.deficit.high > 0);
  const available = new Set(supports.map(item => item.source));
  requireValue(request.donors.every(id => available.has(id)), 'ablation.donors', '来源没有有效尾流证据');
  const modes = operatingIndex(frame.operating);
  const removed = new Set(request.donors);
  const residual = supports.filter(item => !removed.has(item.source)).map(item => item.edge);
  const rotor = combine(unit.ambient, flow, residual, modes, policy);
  const power = estimate(turbine, unit.ambient, rotor, unit.operating);
  const before = unit.power;
  const difference = { low: rounded(power.range.low - before.range.high), high: rounded(power.range.high - before.range.low) };
  const central = power.central !== null && before.central !== null ? rounded(power.central - before.central) : null;
  return { frame: frame.key, unit: turbine.id, removed: [...removed].sort(), before: unit.rotor.deficit,
    after: rotor.deficit, difference, central, remaining: residual.map(item => item.source) };
}
