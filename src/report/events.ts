import { rounded, type Range } from '../met/flow.js';
import { integer, number, object, requireValue, textOrder } from '../model/input.js';
import type { Change, SummaryFrame } from './series.js';

interface Rules {
  steps: number;
  bridging: boolean;
  threshold: number;
}

export function readEventRules(value: unknown = {}) {
  const row = object(value, 'events');
  const bridging = row.bridging ?? true;
  requireValue(typeof bridging === 'boolean', 'events.bridging', '须为布尔值');
  return { bridging, steps: integer(row.steps ?? 2, 'events.steps', 1, 24),
    threshold: number(row.threshold ?? 1600, 'events.threshold', 1, 10_000_000) };
}

type Movement = 'rising' | 'falling';

interface Event {
  scope: string;
  from: string;
  to: string;
  movement: Movement;
  transitions: string[];
  bridge: string | null;
  seconds: number;
  change: Range;
}

interface Pending {
  movement: Movement;
  items: Change[];
  provisional: Change | null;
  bridge: Change | null;
  support: number;
}

function append(pending: Pending, change: Change) {
  if (pending.provisional) {
    pending.bridge = pending.provisional;
    pending.items.push(pending.provisional);
    pending.provisional = null;
  }
  pending.items.push(change);
  pending.support++;
}

function admitBridge(row: Change, direction: Movement): boolean {
  const delta = row.difference;
  if (!delta || row.state !== 'unresolved') return false;
  return direction === 'rising' ? delta.high > 0 && delta.low <= 0 : delta.low < 0 && delta.high >= 0;
}

function bound(a: SummaryFrame, b: SummaryFrame, scope: string): Range {
  const before = [a.farm, ...a.circuits].find(row => row.id === scope)!;
  const after = [b.farm, ...b.circuits].find(row => row.id === scope)!;
  return { low: rounded(after.kw.low - before.kw.high), high: rounded(after.kw.high - before.kw.low) };
}

function accept(candidate: Pending, frames: Map<string, SummaryFrame>, threshold: Rules): Event | null {
  if (candidate.support < threshold.steps) return null;
  const first = candidate.items[0];
  const last = candidate.items.at(-1)!;
  const change = bound(frames.get(first.from)!, frames.get(last.to)!, first.scope);
  const enough = candidate.movement === 'rising' ? change.low >= threshold.threshold : change.high <= -threshold.threshold;
  if (!enough) return null;
  return { scope: first.scope, from: first.from, to: last.to, movement: candidate.movement,
    transitions: candidate.items.map(row => row.from + '/' + row.to),
    bridge: candidate.bridge ? candidate.bridge.from + '/' + candidate.bridge.to : null,
    change, seconds: candidate.items.reduce((sum, row) => sum + row.durationSeconds, 0) };
}

function eventsForScope(rows: Change[], frames: Map<string, SummaryFrame>, rules: Rules): Event[] {
  const output: Event[] = [];
  let pending: Pending | null = null;
  const finish = () => {
    if (pending) {
      const event = accept(pending, frames, rules);
      if (event) output.push(event);
    }
    pending = null;
  };
  for (const change of rows) {
    if (pending && change.from !== (pending.provisional?.to ?? pending.items.at(-1)?.to)) finish();
    if (change.state === 'rising' || change.state === 'falling') {
      if (pending && pending.movement !== change.state) finish();
      if (!pending) pending = { movement: change.state, items: [], provisional: null, bridge: null, support: 0 };
      append(pending, change);
    } else if (pending && rules.bridging && !pending.bridge && !pending.provisional && admitBridge(change, pending.movement)) {
      pending.provisional = change;
    } else {
      finish();
    }
  }
  finish();
  return output;
}

export function detectEvents(frames: SummaryFrame[], changes: Change[], rules: Rules) {
  const times = new Map(frames.map(row => [row.key, row]));
  const byScope = new Map<string, Change[]>();
  for (const row of changes) {
    const existing = byScope.get(row.scope) ?? [];
    existing.push(row);
    byScope.set(row.scope, existing);
  }
  const results = [...byScope].sort(([a], [b]) => textOrder(a, b)).map(([scope, steps]) => ({
    scope, events: eventsForScope(steps, times, rules),
    unknownSteps: steps.filter(row => row.state === 'unresolved' || row.state === 'gap').length,
  }));
  return { events: results.flatMap(item => item.events), coverage: results.map(({ events, ...row }) =>
    ({ ...row, events: events.length })) };
}
