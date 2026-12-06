import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectEvents, readEventRules } from '../src/report/events.js';
import { readEdgeRequest, reviewEdges } from '../src/report/edge-delta.js';
import { operatingHistory } from '../src/report/ops.js';
import { readSectors, summarizeSectors } from '../src/report/sectors.js';
import { dailyWindows, integrate, ramps, readWindow, summarize, type Change, type SummaryFrame } from '../src/report/series.js';
import { csv, trace } from '../src/report/trace.js';
import { assess, compareBackends } from '../src/run/farm.js';
import { envelope, readEnvelope } from '../src/study/envelope.js';
import { analyzeMeters, readMeters } from '../src/study/loss.js';
import { compareScenario, readScenario } from '../src/study/scenarios.js';
import { decompose, readPairing } from '../src/study/separation.js';
import { ablate, readAblation } from '../src/wake/ablation.js';
import { dependencies } from '../src/wake/dependencies.js';
import { fixture, mode, near, policy } from './helpers.js';

test('直接路径与索引路径得到同一功率和真实访问计数', () => {
  const farm = fixture();
  const checked = compareBackends(farm, policy);
  const frames = assess(farm, policy, 'indexed');
  assert.equal(checked.equal, true);
  assert.ok(checked.directCount > checked.indexedCount);
  assert.equal(frames[0].units[0].rotor.influences[0].source, 'front');
  assert.ok(frames[0].units[0].power.central! < frames[0].units[1].power.central!);
  assert.equal(frames[0].units[2].power.central, frames[0].units[1].power.central);
  assert.equal(frames[2].units[1].rotor.influences[0].source, 'behind');
});

test('缺测通过空间算子、功率区间和回路汇总传播', () => {
  const farm = fixture();
  farm.frames[0].readings = [farm.frames[0].readings[0]];
  farm.frames[0].operating = [mode('front', 'idle'), mode('behind'), mode('other')];
  const reports = assess(farm, policy, 'indexed');
  const [unknown, idle] = reports[0].units;
  assert.equal(reports[0].flow.status, 'insufficient');
  assert.deepEqual(unknown.power.reasons, ['ambient', 'direction', 'cutout']);
  assert.equal(unknown.power.central, null);
  assert.deepEqual(unknown.power.range, { low: 0, high: 3000 });
  assert.equal(idle.power.central, 0);
  const totals = summarize(reports[0]);
  assert.equal(totals.farm.bounded, 2);
  assert.equal(totals.farm.tracked, 1);
  assert.equal(totals.farm.central, null);
  assert.deepEqual(totals.farm.kw, { low: 0, high: 6000 });
});

test('不跨过长缺口外推，窗口裁剪后保留积分和铭牌上界', () => {
  const farm = fixture();
  const totals = assess(farm, policy, 'indexed').map(summarize);
  const start = readWindow({ from: '2026-01-10T10:05:00Z', to: '2026-01-10T10:20:00Z' });
  const result = integrate(farm, totals, start, policy);
  const row = result.find(row => row.scope === '@farm')!;
  assert.equal(row.coveredSeconds, 300);
  assert.equal(row.missingSeconds, 600);
  assert.equal(row.centralKwh, null);
  const left = totals[0].farm.kw.low;
  const right = totals[1].farm.kw.low;
  const expected = (left + 3 * right) / 4 / 12;
  assert.ok(near(row.kwh.low, expected));
  assert.ok(row.kwh.high >= row.kwh.low + 1500);
  assert.throws(() => dailyWindows([{ from: '2026-01-10T10:05:00Z', to: '2026-01-10T10:20:00Z' },
    { from: '2026-01-10T10:10:00Z', to: '2026-01-10T10:30:00Z' }]), /窗口重叠/);
  const [a, b] = ramps(totals, policy).filter(row => row.scope === '@farm');
  assert.equal(a.state, 'rising');
  assert.equal(b.state, 'gap');
  assert.equal(b.difference, null);
});

test('离线情形替换只在有效时段修改，跨回路可查看上游影响', () => {
  const farm = fixture();
  farm.turbines.find(row => row.id === 'front')!.circuit = 'front-circuit';
  const edits = readScenario({ id: 'offline', edits: [
    { turbine: 'front', state: 'idle', start: '2026-01-10T10:00:00Z', stop: '2026-01-10T10:10:00Z' },
  ] }, farm);
  const report = compareScenario(farm, policy, 'indexed', edits);
  assert.deepEqual(report.frames.map(row => row.frame), ['early']);
  const [frame] = report.frames;
  assert.deepEqual(frame.direct, ['front']);
  assert.deepEqual(frame.impacted.map(row => [row.id, row.operated]), [['behind', false], ['front', true]]);
  assert.ok(frame.circuits.find(row => row.id === 'east')!.central! > 0);
  assert.ok(frame.circuits.find(row => row.id === 'front-circuit')!.central! < 0);
  assert.equal(farm.frames[0].operating.find(row => row.turbine === 'front')!.state, 'online');
  assert.throws(() => readScenario({ id: 'dup', edits: [
    { turbine: 'front', state: 'idle', start: '2026-01-10T10:00:00Z', stop: '2026-01-10T10:40:00Z' },
    { turbine: 'front', state: 'online', start: '2026-01-10T10:10:00Z', stop: '2026-01-10T10:45:00Z' },
  ] }, farm), /重叠/);
});

test('追查局部屏蔽完整保留源机组自己的工作状态', () => {
  const farm = fixture();
  const report = trace(farm, policy, 'indexed', 'early', 'behind');
  assert.equal(report.supports.length, 1);
  assert.equal(report.supports[0].source, 'front');
  assert.equal(report.supports[0].donorState, 'online');
  assert.equal(report.evidence.power.state, 'modelled');
  const changed = ablate(farm, policy, 'indexed', readAblation({ frame: 'early', turbine: 'behind', donors: ['front'] }));
  assert.deepEqual(changed.removed, ['front']);
  assert.deepEqual(changed.remaining, []);
  assert.ok(changed.central! > 0);
  assert.deepEqual(changed.after, { low: 0, high: 0 });
  assert.throws(() => ablate(farm, policy, 'indexed',
    readAblation({ frame: 'early', turbine: 'behind', donors: ['other'] })), /没有有效尾流证据/);
  assert.equal(trace(farm, policy, 'indexed', 'early', 'behind').supports.length, 1);
  assert.match(csv(farm, policy, 'indexed'), /early,2026-01-10T10:00:00.000Z,behind,east/);
});

test('依赖图区分直接影响和完整分组，未知方向不假报独立', () => {
  const farm = fixture();
  const graph = dependencies(farm, 'early', policy, 'indexed');
  assert.equal(graph.arcs, 1);
  assert.deepEqual(graph.components!.map(item => item.machines), [['behind', 'front'], ['other']]);
  assert.deepEqual(graph.connections!.find(row => row.id === 'front')!.targets, ['behind']);
  assert.deepEqual(graph.connections!.find(row => row.id === 'behind')!.ancestors, ['front']);
  const rows = farm.frames.find(row => row.key === 'early')!.readings;
  rows[1].from = 90;
  const uncertain = dependencies(farm, 'early', policy, 'indexed');
  assert.equal(uncertain.flow.status, 'conflicting');
  assert.equal(uncertain.components, null);
  assert.equal(uncertain.connections, null);
});

test('方向段跨零度只取一次，未知方向另列', () => {
  const farm = fixture();
  farm.frames[0].readings = [];
  const cases = summarizeSectors(farm, assess(farm, policy, 'indexed'), readSectors({
    rows: [{ id: 'through-north', from: 315, to: 45 },
      { id: 'east', from: 45, to: 135 }, { id: 'west', from: 225, to: 315 }],
  }));
  assert.equal(cases.find(row => row.name === '@unknown')!.frames, 1);
  assert.equal(cases.find(row => row.name === 'east')!.frames, 1);
  assert.equal(cases.find(row => row.name === 'west')!.frames, 1);
  assert.equal(cases.find(row => row.name === 'through-north')!.frames, 0);
  assert.throws(() => readSectors({ rows: [{ id: 'one', from: 300, to: 40 },
    { id: 'two', from: 20, to: 70 }] }), /重叠/);
});

test('依赖变化只在两端都有方向时报告，变化列表可回读', () => {
  const farm = fixture();
  const report = reviewEdges(farm, policy, 'direct', readEdgeRequest({ from: 'late', to: 'after', scope: 'east' }));
  assert.equal(report.directionDelta, -180);
  assert.deepEqual(report.detail!.find(row => row.id === 'behind')!.removed.map(row => row.id), ['front']);
  assert.deepEqual(report.detail!.find(row => row.id === 'front')!.added.map(row => row.id), ['behind']);
  farm.frames[2].readings = [];
  const bounded = reviewEdges(farm, policy, 'indexed', readEdgeRequest({ from: 'late', to: 'after' }));
  assert.equal(bounded.directionDelta, null);
  assert.equal(bounded.detail, null);
});

test('仪表的不确定区间与模型范围成对核对，不以点差冒充偏差', () => {
  const farm = fixture();
  const report = analyzeMeters(farm, policy, 'indexed', readMeters({ schema: 1, tolerance: 1,
    observations: [
      { frame: 'early', turbine: 'front', kw: 1200, error: 3 },
      { frame: 'early', turbine: 'behind', kw: 5, error: 2 },
      { frame: 'after', turbine: 'other', kw: 2980, error: 10 },
    ] }, farm));
  assert.equal(report.total.compared, 3);
  assert.equal(report.total.overlap, 1);
  assert.equal(report.total['above-model'], 1);
  assert.equal(report.total['below-model'], 1);
  assert.deepEqual(report.findings[0].possibleDonors, ['front']);
  assert.ok(report.total.worstMargin > 1000);
});

test('同一参数备选贯穿两个时点，备选整体范围不拼混', () => {
  const farm = fixture();
  const model = readEnvelope({ variants: [{ id: 'a', offset: 0, weight: 1 }, { id: 'b', offset: 19, weight: 2 }] });
  const result = envelope(farm, policy, 'indexed', model);
  const change = result.transitions[0];
  assert.ok(change.aggregate);
  assert.equal(change.byVariant.length, 2);
  const [initial, latest] = result.frames;
  for (let i = 0; i < 2; i++) {
    const before = initial.alternatives[i].farm.kw;
    const after = latest.alternatives[i].farm.kw;
    assert.equal(change.byVariant[i].range.low, after.low - before.high);
    assert.equal(change.byVariant[i].range.high, after.high - before.low);
  }
  assert.equal(result.transitions[1].state, 'gap');
  assert.deepEqual(result.transitions[1].byVariant, []);
});

test('以同一输入切换天气与设备状态分离贡献，区间不足保留无归因', () => {
  const farm = fixture();
  farm.frames[1].operating.find(row => row.turbine === 'front')!.state = 'idle';
  const pairs = readPairing({ maximumSeconds: 900, pairs: [{ from: 'early', to: 'late' }] }, farm);
  const [plain] = decompose(farm, policy, 'indexed', pairs).results;
  assert.ok(plain.farm.weather! > 0);
  assert.ok(plain.farm.operating! < 0);
  assert.ok(near(plain.farm.weather! + plain.farm.operating! + plain.farm.interaction!, plain.farm.change!));
  farm.frames[1].readings = [];
  const [uncertain] = decompose(farm, policy, 'indexed', pairs).results;
  assert.equal(uncertain.farm.weather, null);
  assert.equal(uncertain.farm.change, null);
  assert.equal(uncertain.farm.evidence.length, 4);
});

test('运行历史按中断间隔拆开，同状态也不可跨过观测缺口', () => {
  const farm = fixture();
  const data = operatingHistory(farm, assess(farm, policy, 'indexed'), policy.maxGapSeconds);
  const row = data.find(row => row.id === 'front')!;
  assert.deepEqual(row.segments.map(part => part.frames), [2, 1]);
  assert.deepEqual(row.gaps, [{ from: 'late', to: 'after', seconds: 1800 }]);
  assert.deepEqual(row.segments[1].observations, [{ id: 'behind', count: 1 }]);
});

test('一次可疑过渡需被同向有效步包围，端点证据防止区间重复相加', () => {
  const values = [[0, 0], [900, 1000], [800, 1650], [2400, 2500]];
  const frames: SummaryFrame[] = values.map(([low, high], i) => ({
    key: 'f' + i, at: 600_000 * i, circuits: [],
    farm: { id: '@farm', kw: { low, high }, central: null, tracked: 0, bounded: 1, units: ['t'] },
  }));
  const steps = ramps(frames, { ...policy, rampKw: 700 });
  assert.deepEqual(steps.map(row => row.state), ['rising', 'unresolved', 'rising']);
  const result = detectEvents(frames, steps, readEventRules({ threshold: 2000 }));
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].bridge, 'f1/f2');
  assert.deepEqual(result.events[0].change, { low: 2400, high: 2500 });
  const gap: Change = { ...steps[1], state: 'gap', difference: null };
  assert.deepEqual(detectEvents(frames, [steps[0], gap, steps[2]], readEventRules()).events, []);
  assert.equal(detectEvents(frames, steps, readEventRules({ bridging: false })).events.length, 0);
});
