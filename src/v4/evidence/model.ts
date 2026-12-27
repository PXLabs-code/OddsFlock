import type { Agent, Period } from '../types'
import type { ClosedMetric } from '../metrics'
import type { Coverage } from '../metrics/evidence'

export type CostState =
  'ok' | 'empty' | 'unknown_cost' | 'invalid' | 'read_failed' | 'page_limit' | 'cost_gap' | 'not_sampled'
export type StandingState = 'found' | 'not_seen' | 'unranked' | 'unavailable'
export type Observation = {
  address: string
  period: Period
  asOf: number
  fetchedAt: number | null
  standing: StandingState
  pnlMicro: number | null
  platformRank: number | null
  state: CostState
  checked: number | null
  missingCost: number | null
  roiBps: number | null
  costMicro: number | null
  realizedMicro: number | null
  winRateBps: number | null
}
export type TrailEntry = Observation & { source: 'cohort' | 'directory'; formula: string }
export type Trail = {
  address: string
  period: Period
  samples: TrailEntry[]
}

export type Round = {
  seq: number
  started: number
  finished: number
  returned: number | null
  requests: number
  positionReads: number
  failures: number
  throttled: number
  peak: number
  decodedBytes: number
}

type Scan = { closed: ClosedMetric; coverage?: Coverage | null }
export function scanFields(scan: Scan | null | undefined) {
  const closed = scan?.closed
  const coverage = scan?.coverage
  const state: CostState =
    scan === undefined
      ? 'not_sampled'
      : !closed
        ? 'read_failed'
        : closed.reason === 'incomplete'
          ? !coverage
            ? 'read_failed'
            : coverage.missingCost
              ? 'cost_gap'
              : 'page_limit'
          : (closed.reason ?? 'ok')
  return {
    state,
    checked: coverage?.checked ?? null,
    missingCost: coverage?.missingCost ?? null,
    roiBps: closed?.roiBps ?? null,
    costMicro: closed?.costMicro ?? null,
    realizedMicro: closed?.realizedMicro ?? null,
    winRateBps: coverage?.summary?.winRateBps ?? null,
  }
}

export function fromDirectory(agent: Agent, period: Period, asOf: number): Observation {
  return {
    address: agent.polymarketAddress,
    period,
    asOf: agent.coverage?.asOf ?? asOf,
    fetchedAt: agent.fetchedAt,
    standing:
      agent.pnlMicro !== null ? 'found' : agent.source === 'unavailable' ? 'unavailable' : 'unranked',
    pnlMicro: agent.pnlMicro,
    platformRank: agent.platformRank,
    ...scanFields(agent),
  }
}

export type WeeklyRow = {
  address: string
  name?: string
  pnlMicro: number | null
  platformRank: number | null
  initialRank?: number | null
  standing: StandingState
}

export type WeeklySample = {
  asOf: number
  rows: WeeklyRow[]
}

export type WeeklyDirectory = {
  current: WeeklySample | null
  fixed: WeeklySample | null
  archiveUnavailable: boolean
}
