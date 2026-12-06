export class InputError extends Error {
  constructor(readonly path: string, reason: string) {
    super(path + '：' + reason);
    this.name = 'InputError';
  }
}

export function requireValue(test: unknown, path: string, reason: string): asserts test {
  if (!test) throw new InputError(path, reason);
}

export function object(value: unknown, path: string): Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), path, '须为对象');
  return value as Record<string, unknown>;
}

export function list(value: unknown, path: string, min: number, max: number): unknown[] {
  requireValue(Array.isArray(value) && value.length >= min && value.length <= max,
    path, '数组长度须在 ' + min + ' 至 ' + max + ' 之间');
  return value;
}

export function number(value: unknown, path: string, min: number, max: number): number {
  requireValue(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max,
    path, '数值超出范围 [' + min + ', ' + max + ']');
  return value;
}

export function integer(value: unknown, path: string, min: number, max: number): number {
  const amount = number(value, path, min, max);
  requireValue(Number.isInteger(amount), path, '须为整数');
  return amount;
}

export function id(value: unknown, path: string): string {
  requireValue(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(value), path, '编号格式无效');
  return value;
}

export function unique<T>(rows: T[], key: (item: T) => string, path: string): T[] {
  requireValue(rows.length === new Set(rows.map(key)).size, path, '编号重复');
  return rows;
}

export function instant(value: unknown, path: string): number {
  requireValue(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value),
    path, '需要完整 UTC 秒时刻');
  const time = Date.parse(value);
  requireValue(Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z'),
    path, '时刻不存在');
  return time;
}

export function textOrder(first: string, second: string): number {
  return first === second ? 0 : first < second ? -1 : 1;
}

export interface Point {
  east: number;
  north: number;
}

export interface Knot {
  speed: number;
  kw: number;
}

export interface Turbine extends Point {
  id: string;
  circuit: string;
  diameter: number;
  height: number;
  thrust: number;
  rating: number;
  cutout: number;
  curve: Knot[];
}

export interface Mast extends Point {
  id: string;
  height: number;
  family: string;
}

export type Availability = 'online' | 'idle' | 'unknown';

export interface Reading {
  source: string;
  speed: number;
  from: number;
  error: number;
}

export interface Operating {
  turbine: string;
  state: Availability;
  angle: number;
  cap: number | null;
}

export interface Frame {
  key: string;
  at: number;
  readings: Reading[];
  operating: Operating[];
}

export interface Farm {
  id: string;
  turbines: Turbine[];
  masts: Mast[];
  frames: Frame[];
}

export interface Policy {
  maxWakeDiameters: number;
  expansion: number;
  maxDeficit: number;
  sensorRadius: number;
  minFamilies: number;
  minCoherence: number;
  minDirectionalSpeed: number;
  shear: number;
  maxWind: number;
  maxGapSeconds: number;
  rampKw: number;
}

const policyDefaults: Readonly<Policy> = {
  maxWakeDiameters: 10, expansion: 0.075, maxDeficit: 0.78, sensorRadius: 3500,
  minFamilies: 2, minCoherence: 0.68, minDirectionalSpeed: 0.4, shear: 0.12,
  maxWind: 36, maxGapSeconds: 900, rampKw: 1250,
};

function prop(value: unknown, path: string) {
  const row = object(value, path);
  return {
    east: number(row.east, path + '.east', -120_000, 120_000),
    north: number(row.north, path + '.north', -120_000, 120_000),
  };
}

function readTurbine(value: unknown, index: number): Turbine {
  const path = 'turbines[' + index + ']';
  const row = object(value, path);
  const rating = number(row.rating, path + '.rating', 200, 50_000);
  const cutout = number(row.cutout, path + '.cutout', 5, 70);
  const curve = list(row.curve, path + '.curve', 3, 32).map((value, i) => {
    const name = path + '.curve[' + i + ']';
    const knot = object(value, name);
    return { speed: number(knot.speed, name + '.speed', 0, cutout), kw: number(knot.kw, name + '.kw', 0, rating) };
  });
  requireValue(curve[0].kw === 0 && curve.at(-1)!.speed < cutout, path + '.curve', '零起点及停机边界不合法');
  for (let i = 1; i < curve.length; i++) {
    requireValue(curve[i].speed > curve[i - 1].speed && curve[i].kw >= curve[i - 1].kw, path + '.curve',
      '速度须严格递增且工作区功率非递减');
  }
  return { ...prop(row, path), id: id(row.id, path + '.id'), circuit: id(row.circuit, path + '.circuit'),
    diameter: number(row.diameter, path + '.diameter', 20, 400), height: number(row.height, path + '.height', 20, 350),
    thrust: number(row.thrust, path + '.thrust', 0.01, 0.96), rating, cutout, curve };
}

function readMast(value: unknown, i: number): Mast {
  const path = 'masts[' + i + ']';
  const row = object(value, path);
  return { ...prop(row, path), id: id(row.id, path + '.id'), family: id(row.family, path + '.family'),
    height: number(row.height, path + '.height', 10, 350) };
}

function readReading(value: unknown, name: string, masts: Set<string>): Reading {
  const row = object(value, name);
  const source = id(row.source, name + '.source');
  requireValue(masts.has(source), name, '测点没有登记');
  return { source, speed: number(row.speed, name + '.speed', 0, 70),
    from: number(row.from, name + '.from', 0, 360) % 360, error: number(row.error, name + '.error', 0, 20) };
}

function readOperating(value: unknown, name: string, turbines: Map<string, Turbine>): Operating {
  const row = object(value, name);
  const turbine = id(row.turbine, name + '.turbine');
  const target = turbines.get(turbine);
  requireValue(target, name, '机组没有登记');
  const state = row.state;
  requireValue(state === 'online' || state === 'idle' || state === 'unknown', name + '.state', '状态无效');
  return { turbine, state, angle: number(row.angle ?? 0, name + '.angle', -85, 85),
    cap: row.cap === undefined || row.cap === null ? null : number(row.cap, name + '.cap', 0, target.rating) };
}

function readFrame(value: unknown, i: number, masts: Set<string>, turbines: Map<string, Turbine>): Frame {
  const path = 'frames[' + i + ']';
  const row = object(value, path);
  const reads = list(row.readings, path + '.readings', 0, masts.size)
    .map((value, i) => readReading(value, path + '.readings[' + i + ']', masts));
  const operation = list(row.operating, path + '.operating', 0, turbines.size)
    .map((value, i) => readOperating(value, path + '.operating[' + i + ']', turbines));
  return { key: id(row.key, path + '.key'), at: instant(row.at, path + '.at'),
    readings: unique(reads, value => value.source, path + '.readings').sort((a, b) => textOrder(a.source, b.source)),
    operating: unique(operation, value => value.turbine, path + '.operating').sort((a, b) => textOrder(a.turbine, b.turbine)) };
}

export function parseFarm(value: unknown): Farm {
  const row = object(value, 'farm');
  requireValue(row.schema === 1, 'farm.schema', '版本无效');
  const turbines = unique(list(row.turbines, 'turbines', 1, 400).map(readTurbine), a => a.id, 'turbines');
  const masts = unique(list(row.masts, 'masts', 1, 96).map(readMast), a => a.id, 'masts');
  const positions = new Set(turbines.map(row => row.east + '/' + row.north));
  requireValue(positions.size === turbines.length, 'turbines', '机组水平位置重复');
  const mastIds = new Set(masts.map(row => row.id));
  const turbineIndex = new Map(turbines.map(row => [row.id, row]));
  const rawFrames = list(row.frames, 'frames', 1, 1000);
  requireValue(rawFrames.length * (turbines.length + masts.length) <= 100_000,
    'frames', '时点与设备组合过多');
  const frames = unique(rawFrames.map((value, i) => readFrame(value, i, mastIds, turbineIndex)), row => row.key, 'frames');
  frames.sort((a, b) => a.at - b.at);
  for (let i = 1; i < frames.length; i++) {
    requireValue(frames[i].at > frames[i - 1].at, 'frames.at', '时刻重复');
  }
  return { id: id(row.id, 'farm.id'), frames, turbines: turbines.sort((a, b) => textOrder(a.id, b.id)),
    masts: masts.sort((a, b) => textOrder(a.id, b.id)) };
}

export function parsePolicy(value: unknown = {}): Policy {
  const overrides = object(value, 'policy');
  for (const key of Object.keys(overrides)) {
    requireValue(Object.hasOwn(policyDefaults, key), 'policy.' + key, '未知配置');
  }
  const row = { ...policyDefaults, ...overrides };
  return {
    maxWakeDiameters: number(row.maxWakeDiameters, 'policy.maxWakeDiameters', 1, 40),
    expansion: number(row.expansion, 'policy.expansion', 0.02, 0.4),
    maxDeficit: number(row.maxDeficit, 'policy.maxDeficit', 0.1, 0.95),
    sensorRadius: number(row.sensorRadius, 'policy.sensorRadius', 50, 60_000),
    minFamilies: integer(row.minFamilies, 'policy.minFamilies', 1, 12),
    minCoherence: number(row.minCoherence, 'policy.minCoherence', 0.1, 1),
    minDirectionalSpeed: number(row.minDirectionalSpeed, 'policy.minDirectionalSpeed', 0.1, 12),
    shear: number(row.shear, 'policy.shear', -0.4, 0.7),
    maxWind: number(row.maxWind, 'policy.maxWind', 6, 80),
    maxGapSeconds: integer(row.maxGapSeconds, 'policy.maxGapSeconds', 30, 7200),
    rampKw: number(row.rampKw, 'policy.rampKw', 1, 5_000_000),
  };
}
