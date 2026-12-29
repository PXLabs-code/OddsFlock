import type { Position } from '@/types/markets'
import type { PublicResult } from '@/features/reconciliation/ranking'

export type Source = 'wallet' | 'agent'
export type Target = { source: Source; address: string; name: string }
export function key(t: Target) {
  return t.source + '-' + t.address
}
export const windows = {
  wallet: { day: '24小时', week: '7天', month: '30天', all: '全部' },
  agent: { '7d': '7天', '30d': '30天', '90d': '90天', '1y': '1年' },
}
export type Row = Target & {
  audit?: PublicResult
  rank: number
  roiRank?: number
  pnl: number | null
  roi: number | null
  accuracy: number | null
  wins?: number
  count: number | null
  trend: number[]
  cost: number | null
  reason?: string
  proof?: WalletProof
}
export type WalletProof = {
  start: number
  cutoff: number
  openingMicro: number
  closingMicro: number
  buyCount: number
  buyMicro: number
  verifiedPages: number
  pages: { count: number; amount: number; digest: string }[]
}
export type Board = {
  profitRows?: Row[]
  rows: Row[]
  at: number
  total: number
  sample?: number
  source?: Source
  window?: string
  stale?: boolean
  partial?: boolean
  refreshing?: boolean
  cutoff?: number
  formula?: 'buys-v1' | 'olas-v1' | 'ledger-v1'
  snapshot?: string
  excluded?: Record<string, number>
}
export function boardRefreshAt(source: Source, data: Board) {
  return source === 'wallet' ? Math.floor(data.at / 3600) * 3600 + 3840 : Math.floor(data.at) + 5400
}
export const boardMaxAge = 6 * 3600
export type Fill = {
  sequence?: number
  sourceBefore?: number
  execution?: { at: number; depth: number; price: number }
  observation?: number
  ambiguous?: boolean
  opening?: boolean
  unverified?: boolean
  id: string
  at: number
  token: string
  condition?: string
  asset?: string
  eventSlug?: string
  marketSlug?: string
  title: string
  outcome: string
  side: 'BUY' | 'SELL'
  // USD and shares as integer millionths, rates as fractions.
  price: number
  size: number
  amount: number
  // Source-reported USD transfer, which may differ from the fee-free notional.
  reportedAmount?: number
  estimatedAmount?: boolean
  hash: string
  live?: boolean
  payout: number | null
  mark: number | null
}
export type WalletPosition = Position & {
  token?: string
  condition?: string
  mark?: number
  marketSlug?: string
}
export function isOpen(p: Position) {
  return p.status === 'OPEN' || p.status === 'MERGEABLE'
}
export type Pending = { positions: WalletPosition[]; rows: Fill[]; partial?: boolean; stale?: boolean }
export type Page = {
  rows: Fill[]
  next: string | null
  at: number
  missing?: boolean
  stale?: boolean
  refreshing?: boolean
}
export type Rules = {
  capital: number
  mode: 'fixed' | 'ratio'
  value: number
  cap: number
  sync: boolean
  take?: number
  stop?: number
  limit?: number
}
export const unit = 1_000_000
export const defaults = (source: Source): Rules =>
  source === 'agent'
    ? { capital: 100, mode: 'ratio', value: 50, cap: 50, sync: true }
    : { capital: 1000, mode: 'fixed', value: 25, cap: 50, sync: true }
