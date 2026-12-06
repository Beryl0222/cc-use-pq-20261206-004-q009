import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instant, parseFarm, parsePolicy } from '../src/model/input.js';
import { ambientAt, direction, meanFlow, observations } from '../src/met/flow.js';
import { monitor, stationPairs } from '../src/met/diagnostic.js';
import { observationCoverage, readFilter } from '../src/met/coverage.js';
import { curveAt, possiblePower } from '../src/power/curve.js';
import { compileCurve, curveDiagnostic } from '../src/power/compiler.js';
import { buildGraph, overlapFraction, project } from '../src/wake/geometry.js';
import { combine, modeFor, operatingIndex } from '../src/wake/combine.js';
import { buildInput, fixture, mode, near, policy, turbine } from './helpers.js';

test('接收乱序时点并稳定排序，原始材料不变', () => {
  const source = buildInput();
  source.frames.reverse();
  source.turbines.reverse();
  source.frames[0].readings.reverse();
  const original = structuredClone(source);
  const farm = parseFarm(source);
  assert.deepEqual(farm.frames.map(row => row.key), ['early', 'late', 'after']);
  assert.deepEqual(farm.turbines.map(row => row.id), ['behind', 'front', 'other']);
  assert.deepEqual(farm.frames.at(-1)!.readings.map(row => row.source), ['a', 'b', 'redundant']);
  assert.deepEqual(source, original);
});

test('拒绝重复传感器、机组位置、未知读数和无效时刻', () => {
  const duplicate = buildInput();
  duplicate.masts[1].id = duplicate.masts[0].id;
  assert.throws(() => parseFarm(duplicate), /编号重复/);
  const same = buildInput();
  same.turbines[1].east = same.turbines[0].east;
  assert.throws(() => parseFarm(same), /位置重复/);
  const missing = buildInput();
  missing.frames[0].readings[0].source = 'absent';
  assert.throws(() => parseFarm(missing), /测点没有登记/);
  assert.throws(() => instant('2026-02-29T10:00:00Z', 'date'), /时刻不存在/);
  assert.throws(() => instant('2026-01-10T23:00:00+08:00', 'date'), /UTC/);
  assert.throws(() => parsePolicy({ expansion: 0 }), /超出范围/);
  assert.throws(() => parsePolicy({ expanson: 0.1 }), /未知配置/);
});

test('功率曲线与容量的边界都在输入侧核实', () => {
  const curve = buildInput();
  curve.turbines[1].curve[2].kw = 300;
  assert.throws(() => parseFarm(curve), /非递减/);
  const cap = buildInput();
  cap.frames[1].operating[1].cap = 3100;
  assert.throws(() => parseFarm(cap), /cap/);
  const repeated = buildInput();
  repeated.frames[1].at = repeated.frames[0].at;
  assert.throws(() => parseFarm(repeated), /时刻重复/);
  const bad = buildInput();
  bad.turbines[0].cutout = 16;
  assert.throws(() => parseFarm(bad), /停机边界/);
});

test('圆周向量平均在北跨零度正确，反向证据不能给确定向', () => {
  const source = buildInput();
  const [one, two] = source.frames[0].readings;
  one.from = 359;
  two.from = 1;
  const farm = parseFarm(source);
  const data = observations(farm, farm.frames[0]);
  const consensus = meanFlow(data, policy);
  assert.equal(consensus.status, 'known');
  assert.equal(consensus.angle, 180);
  assert.equal(consensus.families, 2);
  assert.ok(consensus.coherence > 0.99);
  data[0].reading.from = 0;
  data[1].reading.from = 180;
  assert.equal(meanFlow(data, policy).status, 'conflicting');
  assert.ok(near(direction(270).east, 1));
  assert.ok(near(direction(270).north, 0));
});

test('同一来源组去重，缺测和冲突不会得到确定性风向', () => {
  const farm = fixture();
  const frame = farm.frames[0];
  const sample = observations(farm, frame);
  const oneGroup = sample.filter(item => item.site.family === 'mast-a');
  const target = farm.turbines[0];
  const none = ambientAt(target, oneGroup.filter(() => false), policy);
  const single = ambientAt(target, oneGroup, policy);
  assert.equal(none.status, 'outside-range');
  assert.equal(single.status, 'undersampled');
  assert.equal(single.families, 1);
  assert.deepEqual(single.speed, { low: 0, high: 36 });
  assert.equal(single.central, null);
  assert.equal(meanFlow(oneGroup, policy).status, 'insufficient');
  const calm = sample.map(item => ({ ...item, reading: { ...item.reading, speed: 0.05 } }));
  assert.equal(meanFlow(calm, policy).status, 'calm');
  const diagnostics = monitor(farm, frame, policy);
  assert.deepEqual(diagnostics.withoutFamily.map(row => row.remaining), ['insufficient', 'insufficient']);
  assert.equal(diagnostics.pairs.filter(pair => pair.sameFamily).length, 1);
  assert.equal(stationPairs(frame, farm, policy)[0].directionGap, 0);
});

test('高度折算与测点不确定区间均能回查', () => {
  const farm = fixture();
  const data = observations(farm, farm.frames[0]);
  const target = { ...farm.turbines[0], height: 200 };
  data[0].reading.error = 1;
  const estimate = ambientAt(target, data, { ...policy, shear: 0.5 });
  assert.equal(estimate.families, 2);
  assert.ok(estimate.sources.every(row => near(row.wind, 9 * Math.sqrt(2))));
  assert.ok(near(estimate.central!, 9 * Math.sqrt(2)));
  assert.ok(estimate.speed.low <= estimate.central! && estimate.speed.high > estimate.central!);
  assert.equal(estimate.status, 'observed');
});

test('圆交面积检查切点、内包和部分交叠', () => {
  assert.equal(overlapFraction(5, 3, 8), 0);
  assert.equal(overlapFraction(5, 3, 0), 1);
  assert.equal(overlapFraction(2, 4, 1), 0.25);
  const middle = overlapFraction(5, 5, 5);
  assert.ok(near(middle, 2 / 3 - Math.sqrt(3) / (2 * Math.PI)));
  assert.ok(overlapFraction(5, 5, 5.1) < middle);
  assert.ok(overlapFraction(5, 5, 9.999) > 0);
});

test('世界方向变化可反转尾流，错层机组不贡献', () => {
  const farm = fixture();
  const flow = meanFlow(observations(farm, farm.frames[0]), policy);
  assert.ok(near(project({ east: 30, north: 5 }, flow).down, 30));
  const graph = buildGraph(farm.turbines, flow, policy, 'direct');
  assert.deepEqual(graph.edges.map(row => [row.source, row.target]), [['front', 'behind']]);
  const rotated = meanFlow(observations(farm, farm.frames[2]), policy);
  assert.deepEqual(buildGraph(farm.turbines, rotated, policy, 'indexed').edges.map(row => [row.source, row.target]),
    [['behind', 'front']]);
  const raised = farm.turbines.map(unit => unit.id === 'behind' ? { ...unit, height: 340 } : unit);
  assert.equal(buildGraph(raised, flow, policy, 'indexed').edges.length, 0);
});

test('索引邻域在不同风向和多种尺寸下逐边等同直接算子', () => {
  const farm = fixture();
  const data = observations(farm, farm.frames[0]);
  const rows = Array.from({ length: 48 }, (_, index) => ({
    ...turbine('unit-' + index, 166 * (index % 8) - 500, 420 * Math.floor(index / 8) - 460),
    diameter: 72 + index % 6 * 12, height: 70 + index % 4 * 20,
  }));
  for (const from of [0, 22, 45, 90, 180, 269, 355]) {
    for (const pair of data) pair.reading.from = from;
    const flow = meanFlow(data, policy);
    const direct = buildGraph(rows, flow, policy, 'direct');
    const indexed = buildGraph(rows, flow, policy, 'indexed');
    assert.deepEqual(indexed.edges, direct.edges, '方向 ' + from);
    assert.ok(indexed.considered < direct.considered);
    assert.ok(indexed.candidates <= indexed.considered);
  }
});

test('尾流合成保留已知、闲置与上游状态未知的上下界', () => {
  const farm = fixture();
  const data = observations(farm, farm.frames[0]);
  const flow = meanFlow(data, policy);
  const ambient = ambientAt(farm.turbines[0], data, policy);
  const edges = buildGraph(farm.turbines, flow, policy, 'direct').edges;
  const active = combine(ambient, flow, edges, operatingIndex([mode('front')]), policy);
  const idle = combine(ambient, flow, edges, operatingIndex([mode('front', 'idle')]), policy);
  const uncertain = combine(ambient, flow, edges, operatingIndex([]), policy);
  assert.equal(active.deficit.low, active.deficit.high);
  assert.ok(active.deficit.low > 0);
  assert.equal(idle.central, ambient.central);
  assert.equal(uncertain.central, null);
  assert.equal(uncertain.speed.low, active.speed.low);
  assert.equal(uncertain.speed.high, idle.speed.high);
  assert.equal(modeFor('front', new Map()).state, 'unknown');
  const two = combine(ambient, flow, [...edges, { ...edges[0], source: 'other' }],
    operatingIndex([mode('front'), mode('other')]), policy);
  assert.ok(near(two.deficit.high, active.deficit.high * Math.sqrt(2)));
});

test('停机跳变会使功率下界为零，厂级限值仍限制上界', () => {
  const unit = turbine('one', 0);
  const config = mode('one', 'online', 0, 2450);
  assert.equal(curveAt(unit, 3), 0);
  assert.equal(curveAt(unit, 10), 1550);
  assert.equal(curveAt(unit, 25), 0);
  assert.deepEqual(possiblePower(unit, { low: 24, high: 27 }, config), { low: 0, high: 2450 });
  assert.deepEqual(possiblePower(unit, { low: 25, high: 27 }, config), { low: 0, high: 0 });
  assert.equal(possiblePower(unit, { low: 12, high: 13 }, mode('one', 'unknown')).low, 0);
});

test('可复核功率曲线中局部上限与风速可行域', () => {
  const unit = turbine('one', 0);
  const config = mode('one', 'online', 0, 1100);
  const compiled = compileCurve(unit, config);
  assert.ok(compiled.some(row => row.endpoint === 'cap' && row.rate > 0));
  const output = curveDiagnostic(unit, config, { low: 9, high: 24 }, { low: 1100, high: 1100 });
  assert.ok(output.compatibleSpeed.eligible.length >= 2);
  assert.equal(output.compatibleSpeed.aboveCutout, false);
  assert.equal(output.power.high, 1100);
  const stalled = curveDiagnostic(unit, mode('one', 'idle'), { low: 9, high: 24 }, { low: 10, high: 20 });
  assert.equal(stalled.compatibleSpeed.eligible.length, 0);
});

test('覆盖报告对超长间隔不补证，观察组需求和范围均有审计', () => {
  const farm = fixture();
  farm.frames[1].readings.splice(1, 1);
  const filter = readFilter({ circuit: 'east', required: ['mast-b'] }, farm);
  const report = observationCoverage(farm, policy, filter);
  assert.equal(report.comparableSeconds, 600);
  assert.equal(report.acceptableSeconds, 0);
  assert.equal(report.missingSeconds, 1800);
  assert.equal(report.samples[1].lacking[0], 'mast-b');
  assert.equal(report.samples[1].unusable.length, 2);
  assert.deepEqual(report.spans.map(row => row.status), ['insufficient', 'gap']);
  assert.throws(() => readFilter({ circuit: 'absent' }, farm), /回路不存在/);
});
