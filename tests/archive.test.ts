import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonical, dataFor, difference, freeze, hash, readJson, replay, validateArchive, writeArchive } from '../src/archive/replay.js';
import { calibrate, readCandidates, readPanel } from '../src/study/holdout.js';
import { fixture, buildInput, policy } from './helpers.js';

function panelSource() {
  return { schema: 1, widthCost: 0.25, campaigns: [
    { id: 'calib', family: 'week-a', group: 'development', farm: buildInput('train'),
      meters: [{ frame: 'early', kind: 'unit', scope: 'behind', measured: 850, meterError: 8 }] },
    { id: 'validation', family: 'week-b', group: 'holdout', farm: buildInput('holdout'),
      meters: [{ frame: 'early', kind: 'farm', measured: 3300, meterError: 8 }] },
  ] };
}

test('留出组只用于复核冻结的参数选择', () => {
  const candidates = readCandidates([{ id: 'shallow', policy: { expansion: 0.05 } },
    { id: 'wide', policy: { expansion: 0.2 } }]);
  const inputs = panelSource();
  const original = calibrate(readPanel(inputs), candidates, 'indexed');
  assert.ok(['shallow', 'wide'].includes(original.selected));
  assert.equal(original.development.length, 2);
  assert.equal(original.holdout.records.length, 1);
  inputs.campaigns[1].meters[0].measured = 8500;
  const changed = calibrate(readPanel(inputs), candidates, 'indexed');
  assert.equal(original.selected, changed.selected);
  assert.deepEqual(original.development, changed.development);
  assert.notDeepEqual(original.holdout, changed.holdout);
  assert.deepEqual(changed.holdout.familyScores.map(row => row.family), ['week-b']);
});

test('同一采样活动和同一采样包不能跨开发与留出重复使用', () => {
  const shared = panelSource();
  shared.campaigns[1].family = shared.campaigns[0].family;
  assert.throws(() => readPanel(shared), /不能跨/);
  const duplicate = panelSource();
  duplicate.campaigns[1].farm.id = duplicate.campaigns[0].farm.id;
  assert.throws(() => readPanel(duplicate), /重复计入/);
  const invalid = panelSource();
  invalid.campaigns[1].meters[0].frame = 'later';
  assert.throws(() => readPanel(invalid), /时点不存在/);
  assert.throws(() => readCandidates([{ id: 'a', policy: {} }, { id: 'a', policy: {} }]), /重复/);
});

test('摘要与排序无关，完整报告能从归档复算', () => {
  const farm = fixture();
  const archive = freeze(farm, policy, 'indexed');
  const output = replay(archive);
  assert.equal(output.manifest.backend, 'indexed');
  assert.deepEqual(output.result, archive.result);
  assert.equal(output.manifest.input, hash(dataFor(farm)));
  assert.equal(canonical({ one: 3, two: ['a', null] }), canonical({ two: ['a', null], one: 3 }));
  assert.throws(() => canonical({ wrong: Infinity }), /非有限数/);
  assert.equal(archive.result.detailed[0].units[0].rotor.influences[0].source, 'front');
});

test('检测输入、参数和报告分别被改动，简单重写摘要无法伪装复算', () => {
  const archive = freeze(fixture(), policy, 'indexed');
  const badInput = structuredClone(archive);
  badInput.input.frames[0].readings[0].speed++;
  assert.throws(() => validateArchive(badInput), /archive.input/);
  const badSettings = structuredClone(archive);
  badSettings.policy.expansion += 0.005;
  assert.throws(() => validateArchive(badSettings), /archive.policy/);
  const badReport = structuredClone(archive);
  badReport.result.summary[0].farm.kw.low++;
  assert.throws(() => validateArchive(badReport), /archive.result/);
  badReport.manifest.result = hash(badReport.result);
  assert.throws(() => replay(badReport), /不能重现/);
});

test('索引和参考报告差异只反映候选访问次数，参数变化能定位受影响机组', () => {
  const farm = fixture();
  const a = freeze(farm, policy, 'indexed');
  const b = freeze(farm, policy, 'direct');
  const checked = difference(a, b);
  assert.equal(checked.parametersChanged, false);
  assert.ok(checked.frames[0].considered[0] < checked.frames[0].considered[1]);
  assert.deepEqual(checked.frames.map(row => row.changed), [[], [], []]);
  const adjusted = freeze(farm, { ...policy, expansion: 0.19 }, 'indexed');
  const compared = difference(a, adjusted);
  assert.equal(compared.parametersChanged, true);
  assert.deepEqual(compared.frames[0].changed, ['behind']);
  assert.throws(() => difference(a, freeze(fixture('separate'), policy, 'indexed')), /同一输入/);
});

test('同一归档竞争写入只允许一个完成，失败不会覆盖已有文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wake-test-'));
  try {
    const path = join(dir, 'locked.json');
    const first = freeze(fixture(), policy, 'direct');
    const second = freeze(fixture('alternative'), policy, 'indexed');
    const results = await Promise.allSettled([writeArchive(path, first), writeArchive(path, second)]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.deepEqual(await readdir(dir), ['locked.json']);
    const stored = await readJson(path);
    assert.ok(['shoal', 'alternative'].includes(replay(stored).manifest.farm));
    const bytes = await readFile(path);
    await assert.rejects(() => writeArchive(path, first), /EEXIST/);
    assert.deepEqual(await readFile(path), bytes);
    await assert.rejects(() => readJson(path, 8), /上限/);
    await assert.rejects(() => readJson(dir), /普通文件/);
    const invalid = join(dir, 'wrong.json');
    await writeFile(invalid, '{broken');
    await assert.rejects(() => readJson(invalid), /JSON 格式/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('命令行支持实地材料入口、错误状态及复算核对', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wake-cli-'));
  try {
    const far = join(dir, 'farm.json');
    const target = join(dir, 'record.json');
    await writeFile(far, JSON.stringify(buildInput()));
    const cli = (...args: string[]) => spawnSync(process.execPath, ['dist/src/cli.js', ...args], { encoding: 'utf8' });
    const use = cli();
    assert.equal(use.status, 0, use.stderr);
    assert.ok(JSON.parse(use.stdout).commands.includes('alternatives'));
    const run = cli('inspect', '--farm', far);
    assert.equal(run.status, 0, run.stderr);
    const contents = JSON.parse(run.stdout);
    assert.equal(contents.totals.length, 3);
    assert.equal(contents.frames[0].units[0].rotor.influences[0].source, 'front');
    const pin = cli('freeze', '--farm', far, '--output', target);
    assert.equal(pin.status, 0, pin.stderr);
    const result = cli('replay', '--archive', target);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).result.summary, contents.totals);
    const duplicate = cli('inspect', '--farm', far, '--farm', far);
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /选项重复/);
    assert.equal(cli('inspect', '--farm').status, 2);
  } finally {
    await rm(dir, { recursive: true });
  }
});
