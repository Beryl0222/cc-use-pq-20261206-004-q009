import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { id, object, parseFarm, parsePolicy, requireValue, type Farm, type Policy } from '../model/input.js';
import { assess } from '../run/farm.js';
import { ramps, summarize } from '../report/series.js';
import type { Backend } from '../wake/geometry.js';

const maximum = 96 * 1024 * 1024;
const revision = 'circle-wake-v1';

export function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('不支持非有限数');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}';
  }
  throw new TypeError('归档只支持 JSON 数据');
}

export function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function parseBackend(value: unknown): Backend {
  requireValue(value === 'direct' || value === 'indexed', 'backend', '须为 direct 或 indexed');
  return value;
}

export function dataFor(farm: Farm) {
  return { schema: 1, id: farm.id, turbines: farm.turbines, masts: farm.masts,
    frames: farm.frames.map(frame => ({ ...frame, at: new Date(frame.at).toISOString().replace('.000Z', 'Z') })) };
}

function manifestDigest(value: unknown, path: string): string {
  requireValue(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), path, '校验值无效');
  return value;
}

function payload(farm: Farm, policy: Policy, backend: Backend) {
  const detailed = assess(farm, policy, backend);
  const summary = detailed.map(summarize);
  return { farm: farm.id, detailed, summary, changes: ramps(summary, policy) };
}

export function freeze(farm: Farm, policy: Policy, backend: Backend) {
  const input = dataFor(farm);
  const result = payload(farm, policy, backend);
  return { schema: 1, revision, input, policy, result,
    manifest: { farm: farm.id, input: hash(input), policy: hash(policy), result: hash(result), backend } };
}

export type Bundle = ReturnType<typeof freeze>;

export function validateArchive(value: unknown) {
  const archive = object(value, 'archive');
  requireValue(archive.schema === 1 && archive.revision === revision, 'archive.revision', '归档版本不受支持');
  const manifest = object(archive.manifest, 'manifest');
  const input = parseFarm(archive.input);
  const policy = parsePolicy(archive.policy);
  const declared = { farm: id(manifest.farm, 'manifest.farm'),
    input: manifestDigest(manifest.input, 'manifest.input'), policy: manifestDigest(manifest.policy, 'manifest.policy'),
    result: manifestDigest(manifest.result, 'manifest.result'), backend: parseBackend(manifest.backend) };
  requireValue(declared.farm === input.id, 'manifest.farm', '风场编号与归档不一致');
  requireValue(hash(dataFor(input)) === declared.input, 'archive.input', '输入校验不一致');
  requireValue(hash(policy) === declared.policy, 'archive.policy', '参数校验不一致');
  requireValue(hash(archive.result) === declared.result, 'archive.result', '结果校验不一致');
  return { input, policy, manifest: declared };
}

export function replay(value: unknown) {
  const archive = validateArchive(value);
  const regenerated = payload(archive.input, archive.policy, archive.manifest.backend);
  requireValue(hash(regenerated) === archive.manifest.result, 'archive.replay', '当前结果不能重现归档');
  return { manifest: archive.manifest, result: regenerated };
}

export function difference(before: unknown, after: unknown) {
  const a = replay(before);
  const b = replay(after);
  requireValue(a.manifest.input === b.manifest.input, 'diff', '只能比较同一输入上的参数工作区');
  return { farm: a.manifest.farm, parametersChanged: a.manifest.policy !== b.manifest.policy,
    frames: a.result.detailed.map((frame, index) => {
      const current = b.result.detailed[index];
      const changed = frame.units.filter((unit, at) => hash(unit) !== hash(current.units[at])).map(unit => unit.id);
      return { key: frame.key, considered: [frame.work.considered, current.work.considered], changed };
    }) };
}

export async function readJson(path: string, limit = maximum): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireValue(stat.isFile() && stat.size <= limit, path, '应为未超过读取上限的普通文件');
    const pieces: Buffer[] = [];
    let position = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      requireValue(position <= limit, path, '文件超出读取上限');
      pieces.push(chunk.subarray(0, bytesRead));
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces));
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new TypeError(path + '：JSON 格式无效', { cause: error });
    }
  } finally {
    await file.close();
  }
}

async function flushDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function writeArchive(path: string, archive: Bundle): Promise<void> {
  const directory = dirname(path);
  const temporary = join(directory, '.' + basename(path) + '.' + randomUUID() + '.tmp');
  const encoded = canonical(archive) + '\n';
  requireValue(Buffer.byteLength(encoded) <= maximum, path, '归档超过写入上限，可缩短取样区间');
  let ownsFile = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    ownsFile = true;
    try {
      await handle.writeFile(encoded);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, path);
    await flushDirectory(directory);
  } finally {
    if (ownsFile) await unlink(temporary);
  }
}
