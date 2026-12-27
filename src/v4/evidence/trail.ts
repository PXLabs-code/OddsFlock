import { windowStart } from '../metrics'
import type { Agent } from '../types'
import type { TrailEntry } from './model'

// Eligibility here describes the time window only. It never certifies a
// publisher, algorithm, strategy version or absence of manual activity.
export function windowRelation(
  sample: Pick<TrailEntry, 'period' | 'asOf'>,
  agent: Pick<Agent, 'reference' | 'createdAt' | 'archivedAt'>,
) {
  if (agent.reference) return 'address'
  if (sample.asOf <= agent.createdAt) return 'before'
  if (agent.archivedAt !== null && sample.asOf > agent.archivedAt) return 'retired'
  return windowStart(sample.period, sample.asOf) < agent.createdAt ? 'overlap' : 'during'
}

export function summarizeTrail(
  samples: readonly TrailEntry[],
  agent: Pick<Agent, 'reference' | 'createdAt' | 'archivedAt'>,
) {
  const dates = new Set<number>()
  let within = 0,
    readable = 0,
    eligible = 0
  for (const sample of samples) {
    dates.add(Math.floor(sample.asOf / 86400))
    if (windowRelation(sample, agent) === 'during') within++
    if (sample.pnlMicro !== null) readable++
    if (sample.roiBps !== null) eligible++
  }
  return { hours: samples.length, days: dates.size, within, readable, eligible }
}
