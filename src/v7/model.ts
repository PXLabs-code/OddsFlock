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
  rank: number
  pnl: number | null
  roi: number | null
  accuracy: number | null
  count: number | null
  trend: number[]
  cost: number | null
  reason?: string
}
export type Board = { rows: Row[]; at: number; total: number }
export type Fill = {
  id: string
  at: number
  token: string
  title: string
  outcome: string
  side: 'BUY' | 'SELL'
  // USD and shares as integer millionths, rates as fractions.
  price: number
  size: number
  amount: number
  hash: string
  payout: number | null
  mark: number | null
}
export type Page = { rows: Fill[]; next: string | null; at: number; missing?: boolean }
export type Rules = {
  capital: number
  mode: 'fixed' | 'ratio'
  value: number
  cap: number
  sync: boolean
}
export const unit = 1_000_000
export const defaults = (source: Source): Rules =>
  source === 'agent'
    ? { capital: 100, mode: 'ratio', value: 50, cap: 50, sync: true }
    : { capital: 1000, mode: 'fixed', value: 25, cap: 50, sync: true }
