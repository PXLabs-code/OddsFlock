import type { ClosedMetric } from './metrics'
import type { Coverage } from './metrics/evidence'
import type { Disclosure, ReputationCommand } from '../v5/reputation/model'

// USD expressions use 6 fractional digits, rates use basis points, times use UTC seconds.
// Registry intentions are informational only. No credentials or custody.
export type Viewer = 'demo-a' | 'demo-b'
export type RegistryAgent = {
  id: string
  disclosure?: Disclosure
  name: string
  description: string
  polymarketAddress: string
  creatorId: string
  createdAt: number
  archivedAt: number | null
  watchers: number
  intentCount: number
  intentMicro: number | null
  watching: boolean
  myIntentMicro: number
}
export type RegistrySnapshot = {
  asOf: number
  viewer: { id: Viewer; nextCreationAt: number }
  agents: RegistryAgent[]
}
export type RegistryCommand =
  | ReputationCommand
  | { kind: 'register'; name: string; description: string; polymarketAddress: string }
  | { kind: 'watch'; agentId: string; watching: boolean }
  | { kind: 'intent'; agentId: string; amountMicro: number; riskAccepted?: true }
  | { kind: 'archive'; agentId: string }
export type Period = 'day' | 'week' | 'month' | 'all'
export type ReviewProgress = { pages: number; received: number }
export type Inspection = {
  address: string
  period: Period
  asOf: number
  closed: ClosedMetric
  coverage: Coverage | null
  pages: number
  fetchedAt: number
  cached: boolean
}
export type Agent = RegistryAgent & {
  coverage?: Coverage | null
  closedPages?: number | null // null if the read failed, including malformed pages
  listingActivity?: { before: number; after: number; currentVersion?: number } | null
  reference: boolean // Polymarket public trader. Never label as bot/Agent or allow intent.
  pnlMicro: number | null // Official Polymarket leaderboard, USD
  platformRank: number | null
  pnlRank: number | null // local cohort rank
  roiRank: number | null
  closed: ClosedMetric
  fetchedAt: number | null
  source: 'live' | 'cached' | 'unavailable' | 'unranked'
}
export type Snapshot = {
  cacheOnly?: true
  archiveUnavailable?: true
  asOf: number
  period: Period
  viewer: RegistrySnapshot['viewer']
  agents: Agent[] // ONLY registered
  references: Agent[] // real public traders (by PnL), no implied agency, ranked separately
  pinned?: Agent // direct link to a public address outside the selected sample
  referencesError: boolean
}
export type Position = {
  // The OPEN query can also return holdings awaiting redemption.
  status: 'OPEN' | 'REDEEMABLE' | 'REDEEMABLE_LOST' | 'MERGEABLE'
  title: string
  outcome: string
  slug: string | null // event_slug
  size: number
  valueMicro: number
  pnlMicro: number | null
}
export type DetailData = {
  polymarketAddress: string
  period: Period
  points: { at: number; pnlMicro: number }[] | null // cumulative realized_pnl observations, not the leaderboard
  positions: Position[] | null // current holdings, including redeemable positions
  asOf: number
}
export type Command = RegistryCommand
