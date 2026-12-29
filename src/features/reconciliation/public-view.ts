import { type Board, type Row } from '@/types/model'
import { abs, atoms, SCALE } from './amount'
import type { Wire } from './publications'
import type { PublicResult, Rankings } from './ranking'
export type Verification = Wire<Rankings>
export function exactMoney(raw: string, denominator?: string, places = 2) {
  const n = atoms(raw)
  const d = denominator ? atoms(denominator, false) : SCALE
  if (!d) return '—'
  const scale = 10n ** BigInt(places)
  const rounded = (abs(n) * (denominator ? 100n : 1n) * scale + d / 2n) / d
  const full = (rounded / scale).toLocaleString('en-US')
  const part = (rounded % scale).toString().padStart(places, '0')
  return (n < 0n ? '−' : '') + (denominator ? '' : '$') + full + '.' + part + (denominator ? '%' : '')
}
export function publicView(wire: Verification): Board | undefined {
  if (wire.status !== 'VERIFIED') return
  const { body, cutoff } = wire.frame
  const results = new Map(body.results.map((r) => [r.address, r]))
  function row(result: PublicResult, rank: number, rate: boolean): Row {
    return {
      source: 'wallet',
      address: result.address,
      name: result.name,
      rank,
      ...(rate && { roiRank: rank }),
      audit: result,
      trend: [],
      accuracy: null,
      count: result.orders,
      // Numeric projections are for the existing search controls only.
      // Rank and display always use the exact integer strings.
      pnl: Number(result.economic) / 1e6,
      cost: result.denominator === null ? null : Number(result.denominator) / 1e6,
      roi: result.denominator === null ? null : Number(result.economic) / Number(result.denominator),
    }
  }
  return {
    source: 'wallet',
    window: body.period,
    formula: 'ledger-v1',
    at: cutoff,
    cutoff,
    snapshot: wire.digest,
    total: body.sample,
    sample: body.sample,
    rows: body.rate.map((item) => row(results.get(item.wallet)!, item.rank, true)),
    profitRows: body.amount.map((item) => row(results.get(item.wallet)!, item.rank, false)),
  }
}
