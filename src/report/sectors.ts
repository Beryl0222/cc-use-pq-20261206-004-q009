import { list, number, object, requireValue, textOrder, type Farm } from '../model/input.js';
import { rounded } from '../met/flow.js';
import type { InstantReport } from '../run/farm.js';

interface Sector {
  id: string;
  from: number;
  to: number;
}

interface Options {
  sectors: Sector[];
  minKw: number;
}

function contains(sector: Sector, angle: number): boolean {
  return sector.from < sector.to ? angle >= sector.from && angle < sector.to
    : angle >= sector.from || angle < sector.to;
}

export function readSectors(value: unknown): Options {
  const row = object(value, 'sectors');
  const sectors = list(row.rows, 'sectors.rows', 1, 36).map((value, i) => {
    const path = 'sectors.rows[' + i + ']';
    const row = object(value, path);
    const id = row.id;
    requireValue(typeof id === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(id), path + '.id', '编号格式无效');
    const from = number(row.from, path + '.from', 0, 360) % 360;
    const to = number(row.to, path + '.to', 0, 360) % 360;
    requireValue(from !== to, path, '方向段不能覆盖整圆或为空');
    return { id, from, to };
  });
  requireValue(new Set(sectors.map(row => row.id)).size === sectors.length, 'sectors.id', '编号重复');
  const cuts = new Set(sectors.flatMap(row => [row.from, row.to]));
  for (const cut of cuts) {
    requireValue(sectors.filter(row => contains(row, cut)).length <= 1, 'sectors', '方向段重叠');
  }
  sectors.sort((a, b) => textOrder(a.id, b.id));
  return { sectors, minKw: number(row.minKw ?? 0, 'sectors.minKw', 0, 50_000) };
}

interface Sum {
  targets: Set<string>;
  possible: number;
  certain: number;
  disputed: number;
  donors: Map<string, number>;
  lossMin: number;
  lossMax: number;
}

interface Ledger {
  frames: number;
  circuits: Map<string, Sum>;
}

function initialize(): Sum {
  return { targets: new Set(), possible: 0, certain: 0, disputed: 0, donors: new Map(), lossMin: 0, lossMax: 0 };
}

function buildLedger(sectors: string[], circuits: string[]) {
  const index = new Map<string, Ledger>();
  for (const group of sectors) {
    index.set(group, { frames: 0, circuits: new Map(circuits.map(name => [name, initialize()])) });
  }
  return index;
}

function addFrame(bucket: Ledger, report: InstantReport, minKw: number): void {
  bucket.frames++;
  for (const row of report.units) {
    const sum = bucket.circuits.get(row.circuit)!;
    sum.lossMin += row.power.wakeLoss.low;
    sum.lossMax += row.power.wakeLoss.high;
    if (row.power.state === 'bounded') sum.disputed++;
    if (row.power.wakeLoss.high <= minKw) continue;
    sum.possible++;
    if (row.power.wakeLoss.low > minKw) sum.certain++;
    sum.targets.add(row.id);
    for (const item of row.rotor.influences) {
      if (!item.deficit.high) continue;
      sum.donors.set(item.source, (sum.donors.get(item.source) ?? 0) + 1);
    }
  }
}

export function summarizeSectors(farm: Farm, frames: InstantReport[], options: Options) {
  const circuits = [...new Set(farm.turbines.map(item => item.circuit))].sort(textOrder);
  const summary = buildLedger([...options.sectors.map(row => row.id), '@other', '@unknown'], circuits);
  for (const report of frames) {
    const name = report.flow.status === 'known'
      ? options.sectors.find(sector => contains(sector, report.flow.angle % 360))?.id ?? '@other'
      : '@unknown';
    addFrame(summary.get(name)!, report, options.minKw);
  }
  return [...summary].map(([name, record]) => ({
    name, frames: record.frames,
    circuits: [...record.circuits].map(([id, sum]) => ({
      id, potentialCases: sum.possible, confirmedCases: sum.certain, bounded: sum.disputed,
      units: [...sum.targets].sort(textOrder),
      donors: [...sum.donors].map(([unit, times]) => ({ unit, times }))
        .sort((a, b) => b.times - a.times || textOrder(a.unit, b.unit)),
      averageLoss: record.frames ? { low: rounded(sum.lossMin / record.frames), high: rounded(sum.lossMax / record.frames) } : null,
    })),
  }));
}
