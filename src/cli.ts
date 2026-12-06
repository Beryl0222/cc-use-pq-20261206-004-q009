import { observationCoverage, readFilter } from './met/coverage.js';
import { reviewEdges, readEdgeRequest } from './report/edge-delta.js';
import { detectEvents, readEventRules } from './report/events.js';
import { analyzeMeters, readMeters } from './study/loss.js';
import { ablate, readAblation } from './wake/ablation.js';
import { difference, freeze, parseBackend, readJson, replay, writeArchive } from './archive/replay.js';
import { id, number, object, parseFarm, parsePolicy, requireValue } from './model/input.js';
import { monitor } from './met/diagnostic.js';
import { curveDiagnostic } from './power/compiler.js';
import { operatingHistory } from './report/ops.js';
import { readSectors, summarizeSectors } from './report/sectors.js';
import { dailyWindows, integrate, ramps, summarize } from './report/series.js';
import { csv, trace } from './report/trace.js';
import { assess, compareBackends } from './run/farm.js';
import { envelope, readEnvelope } from './study/envelope.js';
import { calibrate, readCandidates, readPanel } from './study/holdout.js';
import { compareScenario, readScenario } from './study/scenarios.js';
import { decompose, readPairing } from './study/separation.js';
import { modeFor, operatingIndex } from './wake/combine.js';
import { dependencies } from './wake/dependencies.js';

const commands = {
  inspect: ['farm', 'policy', 'backend'],
  compare: ['farm', 'policy'],
  trace: ['farm', 'policy', 'backend', 'frame', 'unit'],
  dependencies: ['farm', 'policy', 'backend', 'frame'],
  met: ['farm', 'policy', 'frame'],
  curve: ['farm', 'frame', 'unit', 'window'],
  export: ['farm', 'policy', 'backend'],
  energy: ['farm', 'policy', 'backend', 'windows'],
  sectors: ['farm', 'policy', 'backend', 'groups'],
  history: ['farm', 'policy', 'backend'],
  coverage: ['farm', 'policy', 'filter'],
  edges: ['farm', 'policy', 'backend', 'request'],
  events: ['farm', 'policy', 'backend', 'rules'],
  meters: ['farm', 'policy', 'backend', 'readings'],
  ablate: ['farm', 'policy', 'backend', 'request'],
  scenario: ['farm', 'policy', 'backend', 'edits'],
  alternatives: ['farm', 'policy', 'backend', 'settings'],
  attribution: ['farm', 'policy', 'backend', 'pairs'],
  fit: ['panel', 'candidates', 'backend'],
  freeze: ['farm', 'policy', 'backend', 'output'],
  replay: ['archive'],
  diff: ['before', 'after'],
} as const;

type Command = keyof typeof commands;

class Options {
  private readonly values = new Map<string, string>();

  constructor(tokens: string[], allowed: readonly string[]) {
    requireValue(tokens.length % 2 === 0, 'args', '每个选项需要一个值');
    for (let i = 0; i < tokens.length; i += 2) {
      const key = tokens[i].slice(2);
      const value = tokens[i + 1];
      requireValue(tokens[i].startsWith('--') && allowed.includes(key), 'args', '未知选项 ' + tokens[i]);
      requireValue(!this.values.has(key), key, '选项重复');
      requireValue(value && !value.startsWith('--'), key, '缺少参数值');
      this.values.set(key, value);
    }
  }

  get(name: string, fallback?: string): string {
    const value = this.values.get(name) ?? fallback;
    requireValue(value !== undefined, name, '缺少必需的选项');
    return value;
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  async json(name: string, limit?: number): Promise<unknown> {
    return readJson(this.get(name), limit);
  }
}

function ranges(value: unknown) {
  const row = object(value, 'window');
  const speedLow = number(row.speedLow, 'speedLow', 0, 100);
  const speedHigh = number(row.speedHigh, 'speedHigh', speedLow, 100);
  const meterLow = number(row.meterLow, 'meterLow', 0, 50_000);
  const meterHigh = number(row.meterHigh, 'meterHigh', meterLow, 50_000);
  return { speed: { low: speedLow, high: speedHigh }, meter: { low: meterLow, high: meterHigh } };
}

async function execute(command: Command, options: Options) {
  if (command === 'replay') return replay(await options.json('archive'));
  if (command === 'diff') return difference(await options.json('before'), await options.json('after'));
  const backend = parseBackend(options.get('backend', 'indexed'));
  if (command === 'fit') {
    const panel = readPanel(await options.json('panel'));
    return calibrate(panel, readCandidates(await options.json('candidates', 128 * 1024)), backend);
  }
  const farm = parseFarm(await options.json('farm'));
  const policy = parsePolicy(options.has('policy') ? await options.json('policy', 128 * 1024) : undefined);
  switch (command) {
    case 'compare':
      return compareBackends(farm, policy);
    case 'inspect': {
      const frames = assess(farm, policy, backend);
      const totals = frames.map(summarize);
      return { farm: farm.id, frames, totals, changes: ramps(totals, policy) };
    }
    case 'export':
      return csv(farm, policy, backend);
    case 'trace':
      return trace(farm, policy, backend, id(options.get('frame'), 'frame'), id(options.get('unit'), 'unit'));
    case 'dependencies':
      return dependencies(farm, id(options.get('frame'), 'frame'), policy, backend);
    case 'met': {
      const frame = farm.frames.find(row => row.key === options.get('frame'));
      requireValue(frame, 'frame', '找不到时点');
      return monitor(farm, frame, policy);
    }
    case 'curve': {
      const frame = farm.frames.find(row => row.key === options.get('frame'));
      const target = farm.turbines.find(row => row.id === options.get('unit'));
      requireValue(frame && target, 'curve', '找不到时点或机组');
      const range = ranges(await options.json('window', 1024));
      return curveDiagnostic(target, modeFor(target.id, operatingIndex(frame.operating)), range.speed, range.meter);
    }
    case 'energy': {
      const windows = dailyWindows(await options.json('windows', 32_768));
      const totals = assess(farm, policy, backend).map(summarize);
      return windows.map(window => ({ ...window, energy: integrate(farm, totals, window, policy) }));
    }
    case 'sectors':
      return summarizeSectors(farm, assess(farm, policy, backend), readSectors(await options.json('groups', 32_768)));
    case 'coverage':
      return observationCoverage(farm, policy, readFilter(await options.json('filter', 16_384), farm));
    case 'edges':
      return reviewEdges(farm, policy, backend, readEdgeRequest(await options.json('request', 16_384)));
    case 'events': {
      const totals = assess(farm, policy, backend).map(summarize);
      const rules = readEventRules(options.has('rules') ? await options.json('rules', 16_384) : undefined);
      return detectEvents(totals, ramps(totals, policy), rules);
    }
    case 'meters':
      return analyzeMeters(farm, policy, backend, readMeters(await options.json('readings', 500_000), farm));
    case 'ablate':
      return ablate(farm, policy, backend, readAblation(await options.json('request', 32_768)));
    case 'history':
      return operatingHistory(farm, assess(farm, policy, backend), policy.maxGapSeconds);
    case 'scenario':
      return compareScenario(farm, policy, backend, readScenario(await options.json('edits', 500_000), farm));
    case 'alternatives':
      return envelope(farm, policy, backend, readEnvelope(await options.json('settings', 32_768)));
    case 'attribution':
      return decompose(farm, policy, backend, readPairing(await options.json('pairs', 32_768), farm));
    case 'freeze': {
      const archive = freeze(farm, policy, backend);
      const path = options.get('output');
      await writeArchive(path, archive);
      return { path, manifest: archive.manifest };
    }
  }
}

async function main(args: string[]): Promise<void> {
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    const usage = { usage: 'npm start -- <命令> --<选项> <值>', commands: Object.keys(commands), options: commands };
    process.stdout.write(JSON.stringify(usage, null, 2) + '\n');
    return;
  }
  const action = args[0];
  requireValue(Object.hasOwn(commands, action), 'command', '未知命令 ' + action);
  const command = action as Command;
  const content = await execute(command, new Options(args.slice(1), commands[command]));
  process.stdout.write(typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 2;
}
