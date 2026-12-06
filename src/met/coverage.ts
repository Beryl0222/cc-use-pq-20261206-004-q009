import { id, list, number, object, requireValue, textOrder, type Farm, type Policy } from '../model/input.js';
import { ambientAt, meanFlow, observations, rounded } from './flow.js';

interface Filter {
  circuit: string | null;
  required: string[];
  minimumAvailability: number;
}

export function readFilter(value: unknown, farm: Farm): Filter {
  const row = object(value, 'coverage');
  const circuit = row.circuit === undefined || row.circuit === null ? null : id(row.circuit, 'coverage.circuit');
  if (circuit !== null) requireValue(farm.turbines.some(row => row.circuit === circuit), 'coverage.circuit', '回路不存在');
  const allFamilies = new Set(farm.masts.map(row => row.family));
  const required = list(row.required ?? [], 'coverage.required', 0, allFamilies.size)
    .map(value => id(value, 'coverage.family')).sort(textOrder);
  requireValue(new Set(required).size === required.length && required.every(row => allFamilies.has(row)),
    'coverage.required', '家族重复或不存在');
  return { circuit, required, minimumAvailability: number(row.minimumAvailability ?? 0.85, 'coverage.minimumAvailability', 0, 1) };
}

function credit(accepted: boolean, usable: number, duration: number) {
  return { acceptableSeconds: accepted ? duration : 0, coverageSeconds: usable * duration, duration };
}

export function observationCoverage(farm: Farm, policy: Policy, filter: Filter) {
  const machines = farm.turbines.filter(row => filter.circuit === null || row.circuit === filter.circuit);
  const samples = farm.frames.map(frame => {
    const data = observations(farm, frame);
    const flow = meanFlow(data, policy);
    const families = new Set(data.map(row => row.site.family));
    const lacking = filter.required.filter(key => !families.has(key));
    const unusable = [];
    for (const unit of machines) {
      const field = ambientAt(unit, data, policy);
      if (field.status !== 'observed') unusable.push({ unit: unit.id, reason: field.status });
    }
    const availability = (machines.length - unusable.length) / machines.length;
    const acceptable = flow.status === 'known' && !lacking.length && availability >= filter.minimumAvailability;
    return { key: frame.key, at: frame.at, availability, acceptable, lacking, unusable, direction: flow.status };
  });
  let comparableSeconds = 0;
  let coverageSeconds = 0;
  let acceptableSeconds = 0;
  let missingSeconds = 0;
  const spans = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const total = (b.at - a.at) / 1000;
    if (total > policy.maxGapSeconds) {
      spans.push({ from: a.key, to: b.key, status: 'gap', seconds: total });
      missingSeconds += total;
      continue;
    }
    const part = credit(a.acceptable && b.acceptable, Math.min(a.availability, b.availability), total);
    coverageSeconds += part.coverageSeconds;
    acceptableSeconds += part.acceptableSeconds;
    comparableSeconds += part.duration;
    spans.push({ from: a.key, to: b.key, status: part.acceptableSeconds ? 'acceptable' : 'insufficient', seconds: total });
  }
  return { circuit: filter.circuit, samples, spans, comparableSeconds, acceptableSeconds, missingSeconds,
    availabilityOverObservedTime: comparableSeconds ? rounded(coverageSeconds / comparableSeconds) : null };
}
