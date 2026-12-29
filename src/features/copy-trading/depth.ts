import { safe } from '@/lib/accounting'
import { decimal, requireFact, SCALE } from '@/features/reconciliation/amount'
export type BookLevel = { price: string; size: string }
export type Depth = { asset_id: string; timestamp: string | number; asks: BookLevel[]; bids: BookLevel[] }
export function bookTime(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  if (!/^\d{10}(\d{3})?$/.test(String(value))) return null
  return Math.floor(Number(value) / (String(value).length === 13 ? 1000 : 1))
}
export function side(rows: BookLevel[], buy: boolean) {
  const seen = new Set<number>()
  const value = (v: string) => {
    requireFact(typeof v === 'string' && /^\d+(?:\.\d{1,6}0*)?$/.test(v), 'BOOK_LEVEL')
    return safe(decimal(v.replace(/^0+(?=\d)/, '')))
  }
  return rows
    .map((r) => {
      const price = value(r.price),
        size = value(r.size)
      requireFact(price > 0 && price <= Number(SCALE) && size > 0 && !seen.has(price), 'BOOK_LEVEL')
      seen.add(price)
      return { price, size }
    })
    .sort((a, b) => (buy ? a.price - b.price : b.price - a.price))
}
