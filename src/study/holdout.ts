import { id, list, number, object, parseFarm, parsePolicy, requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import { rounded, type Range } from '../met/flow.js';
import { assessFrame, type InstantReport } from '../run/farm.js';
import { summarize } from '../report/series.js';
import type { Backend } from '../wake/geometry.js';

interface Reference {
  frame: string;
  scope: string;
  kind: 'unit' | 'circuit' | 'farm';
  measured: number;
  meterError: number;
  weight: number;
}

interface Campaign {
  id: string;
  group: 'development' | 'holdout';
  family: string;
  farm: Farm;
  readings: Reference[];
}

interface Panel {
  campaigns: Campaign[];
  widthCost: number;
}

interface Candidate {
  id: string;
  policy: Policy;
}

function reference(value: unknown, farm: Farm, index: number): Reference {
  const path = 'meters[' + index + ']';
  const row = object(value, path);
  const frame = id(row.frame, path + '.frame');
  requireValue(farm.frames.some(item => item.key === frame), path, '时点不存在');
  const kind = row.kind;
  requireValue(kind === 'unit' || kind === 'circuit' || kind === 'farm', path + '.kind', '目标类型无效');
  const scope = kind === 'farm' ? '@farm' : id(row.scope, path + '.scope');
  const members = kind === 'farm' ? farm.turbines
    : farm.turbines.filter(item => kind === 'unit' ? item.id === scope : item.circuit === scope);
  requireValue(members.length > 0, path, '计量目标不存在');
  const maximum = members.reduce((sum, item) => sum + item.rating, 0);
  return { frame, kind, scope, measured: number(row.measured, path + '.measured', 0, maximum),
    meterError: number(row.meterError, path + '.meterError', 0, maximum),
    weight: number(row.weight ?? 1, path + '.weight', 0.01, 100) };
}

function campaign(value: unknown, index: number): Campaign {
  const path = 'campaigns[' + index + ']';
  const row = object(value, path);
  const farm = parseFarm(row.farm);
  const group = row.group;
  requireValue(group === 'development' || group === 'holdout', path + '.group', '必须指定分组');
  const readings = list(row.meters, path + '.meters', 1, 400).map((value, i) => reference(value, farm, i));
  const keys = readings.map(row => [row.frame, row.kind, row.scope].join('/'));
  requireValue(new Set(keys).size === keys.length, path + '.meters', '同一时点和目标重复计量');
  readings.sort((a, b) => textOrder(a.frame, b.frame) || textOrder(a.kind, b.kind) || textOrder(a.scope, b.scope));
  return { farm, group, readings, id: id(row.id, path + '.id'), family: id(row.family, path + '.family') };
}

export function readPanel(value: unknown): Panel {
  const row = object(value, 'panel');
  requireValue(row.schema === 1, 'panel.schema', '未知版本');
  const campaigns = list(row.campaigns, 'panel.campaigns', 2, 16).map(campaign);
  const identity = new Map<string, Campaign['group']>();
  const ids = new Set<string>();
  const content = new Set<string>();
  const families = new Set<string>();
  let slots = 0;
  for (const record of campaigns) {
    requireValue(!ids.has(record.id), 'campaigns.id', '观察活动重复');
    ids.add(record.id);
    requireValue(!content.has(record.farm.id), 'campaigns.farm.id', '同一采样包不能重复计入');
    content.add(record.farm.id);
    const prior = identity.get(record.family);
    requireValue(prior === undefined || prior === record.group, 'campaigns.family', '同一采样活动不能跨开发和留出');
    identity.set(record.family, record.group);
    families.add(record.group);
    slots += record.farm.turbines.length * record.farm.frames.length;
  }
  requireValue(families.size === 2, 'campaigns.group', '开发及留出均需有实际记录');
  requireValue(slots <= 45_000, 'campaigns', '合计复核规模过大');
  campaigns.sort((a, b) => textOrder(a.id, b.id));
  return { campaigns, widthCost: number(row.widthCost, 'panel.widthCost', 0.01, 3) };
}

export function readCandidates(value: unknown): Candidate[] {
  const items = list(value, 'candidates', 1, 10).map((value, i) => {
    const path = 'candidates[' + i + ']';
    const row = object(value, path);
    requireValue(Object.hasOwn(row, 'policy'), path, '缺少参数配置');
    return { id: id(row.id, path + '.id'), policy: parsePolicy(row.policy) };
  });
  requireValue(new Set(items.map(row => row.id)).size === items.length, 'candidates', '参数名称重复');
  return items;
}

function allowedPower(report: InstantReport, row: Reference): { range: Range; central: number | null } {
  if (row.kind === 'unit') {
    const unit = report.units.find(item => item.id === row.scope)!;
    return { range: unit.power.range, central: unit.power.central };
  }
  const summary = summarize(report);
  const aggregate = row.kind === 'farm' ? summary.farm : summary.circuits.find(item => item.id === row.scope)!;
  return { range: aggregate.kw, central: aggregate.central };
}

function missDistance(first: Range, second: Range): number {
  return Math.max(0, first.low - second.high, second.low - first.high);
}

function evaluateRecord(campaign: Campaign, policy: Policy, backend: Backend, widthCost: number) {
  const frames = new Map<string, InstantReport>();
  const selected = new Set(campaign.readings.map(row => row.frame));
  for (const row of campaign.farm.frames) {
    if (selected.has(row.key)) frames.set(row.key, assessFrame(campaign.farm, row, policy, backend));
  }
  const entries = campaign.readings.map(record => {
    const predicted = allowedPower(frames.get(record.frame)!, record);
    const meter = { low: Math.max(0, record.measured - record.meterError), high: record.measured + record.meterError };
    const missed = missDistance(predicted.range, meter);
    const width = predicted.range.high - predicted.range.low;
    return { frame: record.frame, kind: record.kind, scope: record.scope, observed: meter, predicted: predicted.range,
      weight: record.weight, distance: rounded(missed), penalty: missed + widthCost * width,
      centralError: predicted.central === null ? null : rounded(predicted.central - record.measured) };
  });
  const weight = entries.reduce((sum, item) => sum + item.weight, 0);
  const cost = entries.reduce((sum, item) => sum + item.penalty * item.weight, 0) / weight;
  const misses = entries.filter(item => item.distance > 0).length;
  return { id: campaign.id, family: campaign.family, cost, misses, entries };
}

function score(campaigns: Campaign[], candidate: Candidate, backend: Backend, widthCost: number) {
  const records = campaigns.map(row => evaluateRecord(row, candidate.policy, backend, widthCost));
  const byFamily = new Map<string, number[]>();
  for (const report of records) {
    const values = byFamily.get(report.family) ?? [];
    values.push(report.cost);
    byFamily.set(report.family, values);
  }
  const familyScores = [...byFamily].sort(([a], [b]) => textOrder(a, b)).map(([family, values]) => ({
    family, cost: rounded(values.reduce((sum, value) => sum + value, 0) / values.length),
  }));
  const overall = familyScores.reduce((sum, row) => sum + row.cost, 0) / familyScores.length;
  return { score: rounded(overall), misses: records.reduce((sum, row) => sum + row.misses, 0), records, familyScores };
}

export function calibrate(panel: Panel, candidates: Candidate[], backend: Backend) {
  requireValue(candidates.length > 0, 'candidates', '没有候选参数');
  const development = panel.campaigns.filter(row => row.group === 'development');
  const holdout = panel.campaigns.filter(row => row.group === 'holdout');
  const scores = candidates.map(candidate => ({ candidate, fit: score(development, candidate, backend, panel.widthCost) }));
  scores.sort((a, b) => a.fit.score - b.fit.score || a.fit.misses - b.fit.misses || textOrder(a.candidate.id, b.candidate.id));
  const selected = scores[0].candidate;
  return { selected: selected.id, policy: selected.policy,
    development: scores.map(row => ({ id: row.candidate.id, ...row.fit })),
    holdout: score(holdout, selected, backend, panel.widthCost) };
}
