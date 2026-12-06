import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInput } from './helpers.js';

const work = await mkdtemp(join(tmpdir(), 'wake-inspect-'));
function cli(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, ['dist/src/cli.js', ...args], { encoding: 'utf8' }));
}

try {
  const source = buildInput('shoal-demo');
  const input = join(work, 'farm.json');
  const archive = join(work, 'archive.json');
  const windows = join(work, 'windows.json');
  await writeFile(input, JSON.stringify(source));
  await writeFile(windows, JSON.stringify([{ from: '2026-01-10T10:05:00Z', to: '2026-01-10T10:20:00Z' }]));
  const direct = cli('compare', '--farm', input);
  assert.equal(direct.equal, true);
  assert.ok(direct.indexedCount < direct.directCount);
  const evidence = cli('trace', '--farm', input, '--frame', 'early', '--unit', 'behind');
  assert.equal(evidence.supports[0].source, 'front');
  const [period] = cli('energy', '--farm', input, '--windows', windows);
  const farm = period.energy.find((row: { scope: string }) => row.scope === '@farm');
  assert.equal(farm.coveredSeconds, 300);
  assert.equal(farm.missingSeconds, 600);
  assert.equal(farm.centralKwh, null);
  const pinned = cli('freeze', '--farm', input, '--output', archive);
  const restored = cli('replay', '--archive', archive);
  assert.equal(restored.manifest.result, pinned.manifest.result);
  assert.equal(restored.result.detailed[0].units[0].rotor.influences[0].source, 'front');
  console.log(JSON.stringify({ sameOperators: direct.equal, examined: [direct.directCount, direct.indexedCount],
    donor: evidence.supports[0].source, observedSeconds: farm.coveredSeconds, uncoveredSeconds: farm.missingSeconds,
    archiveReplayed: restored.manifest.result === pinned.manifest.result }, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
