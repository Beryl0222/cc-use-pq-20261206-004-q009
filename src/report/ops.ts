import { textOrder, type Availability, type Farm, type Operating } from '../model/input.js';
import { rounded } from '../met/flow.js';
import { modeFor, operatingIndex } from '../wake/combine.js';
import type { InstantReport } from '../run/farm.js';

interface Segment {
  state: Availability;
  start: string;
  stop: string;
  frames: number;
  firstKw: number | null;
  lastKw: number | null;
  minimum: number;
  maximum: number;
  observations: { id: string; count: number }[];
}

interface OperatingFrame {
  key: string;
  at: number;
  item: Operating;
  central: number | null;
  low: number;
  high: number;
  donors: string[];
}

function stateRows(farm: Farm, reports: InstantReport[]) {
  const result = new Map<string, OperatingFrame[]>(farm.turbines.map(row => [row.id, []]));
  for (let i = 0; i < reports.length; i++) {
    const report = reports[i];
    const modes = operatingIndex(farm.frames[i].operating);
    for (const unit of report.units) {
      const powers = unit.power;
      result.get(unit.id)!.push({ key: report.key, at: report.at, item: modeFor(unit.id, modes),
        central: powers.central, low: powers.range.low, high: powers.range.high,
        donors: unit.rotor.influences.filter(x => x.deficit.high > 0).map(x => x.source) });
    }
  }
  return result;
}

function compress(rows: OperatingFrame[], start: number, stop: number): Segment {
  const first = rows[start];
  const last = rows[stop - 1];
  let minimum = Infinity;
  let maximum = 0;
  const seen = new Map<string, number>();
  for (let i = start; i < stop; i++) {
    const row = rows[i];
    minimum = Math.min(minimum, row.low);
    maximum = Math.max(maximum, row.high);
    for (const id of row.donors) seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const observations = [...seen].map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || textOrder(a.id, b.id));
  return { state: first.item.state, start: first.key, stop: last.key, frames: stop - start,
    firstKw: first.central, lastKw: last.central, minimum: rounded(minimum), maximum: rounded(maximum), observations };
}

function continuous(a: OperatingFrame, b: OperatingFrame, gap: number): boolean {
  return b.at - a.at <= gap && a.item.state === b.item.state
    && a.item.cap === b.item.cap && a.item.angle === b.item.angle;
}

function split(rows: OperatingFrame[], gap: number): Segment[] {
  if (!rows.length) return [];
  const output = [];
  let start = 0;
  for (let i = 1; i < rows.length; i++) {
    if (continuous(rows[i - 1], rows[i], gap)) continue;
    output.push(compress(rows, start, i));
    start = i;
  }
  output.push(compress(rows, start, rows.length));
  return output;
}

export function operatingHistory(farm: Farm, reports: InstantReport[], maxGapSeconds: number) {
  const duration = maxGapSeconds * 1000;
  const rows = stateRows(farm, reports);
  return [...rows].sort(([a], [b]) => textOrder(a, b)).map(([id, list]) => ({
    id, gaps: list.slice(1).map((item, index) => ({ left: list[index], right: item }))
      .filter(({ left, right }) => right.at - left.at > duration).map(({ left, right }) => ({
        from: left.key, to: right.key, seconds: (right.at - left.at) / 1000,
      })),
    segments: split(list, duration),
  }));
}
