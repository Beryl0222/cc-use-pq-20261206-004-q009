import { rounded } from '../met/flow.js';
import { requireValue, type Farm, type Policy } from '../model/input.js';
import { assessFrame, type Unit } from '../run/farm.js';
import type { Backend } from '../wake/geometry.js';
import { summarize } from './series.js';

function recordUnit(unit: Unit) {
  return { id: unit.id, circuit: unit.circuit, central: unit.power.central,
    low: rounded(unit.power.range.low), high: rounded(unit.power.range.high),
    reasons: unit.power.reasons.join(','), neighbors: unit.rotor.influences.length };
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

function csvCell(value: unknown): string {
  const word = value === null ? '' : String(value);
  return /[,"\n\r]/.test(word) ? '"' + word.replace(/"/g, '""') + '"' : word;
}

export function csv(farm: Farm, policy: Policy, backend: Backend): string {
  const lines = [['frame', 'utc', 'unit', 'circuit', 'central_kw', 'low_kw', 'high_kw', 'reasons', 'neighbors'].join(',')];
  for (const frame of farm.frames) {
    const report = assessFrame(farm, frame, policy, backend);
    for (const unit of report.units) {
      const data = recordUnit(unit);
      lines.push([frame.key, iso(frame.at), data.id, data.circuit, data.central, data.low, data.high,
        data.reasons, data.neighbors].map(csvCell).join(','));
    }
  }
  return lines.join('\n') + '\n';
}

export function trace(farm: Farm, policy: Policy, backend: Backend, key: string, id: string) {
  const frame = farm.frames.find(frame => frame.key === key);
  requireValue(frame, 'frame', '没有该时点');
  const report = assessFrame(farm, frame, policy, backend);
  const main = report.units.find(unit => unit.id === id);
  requireValue(main, 'turbine', '没有该机组');
  const units = new Map(report.units.map(item => [item.id, item]));
  const linked = main.rotor.influences.map(row => ({
    ...row, donorState: units.get(row.source)!.operating.state,
  }));
  const downstream = report.units.flatMap(unit => unit.rotor.influences
    .filter(item => item.source === id).map(item => ({ target: unit.id, deficit: item.deficit })));
  const circuit = summarize(report).circuits.find(x => x.id === main.circuit)!;
  return { frame: key, at: iso(frame.at), flow: report.flow, evidence: main, circuit,
    supports: linked, downstream };
}
