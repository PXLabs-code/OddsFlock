import { toMicro, windowStart } from '@/lib/metrics'
import { safe } from '@/lib/accounting'
import { addressOf, check } from '@/services/polymarket/fields'
import { limits, type PublicReads } from '@/services/polymarket/source'
import type { Period } from '@/types/markets'
import { unit, type WalletProof } from '@/types/model'
import { purchases } from '@/features/leaderboard/purchases'
import { closingTime } from '@/features/leaderboard/integrity'

function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function number(value: unknown) {
  check(typeof value === 'number' && Number.isFinite(value))
  return value
}

function resultsPage(raw: unknown, user: string, status: 'CLOSED' | 'OPEN') {
  const { data, pagination } = object(raw)
  check(Array.isArray(data) && data.length <= limits.pageSize)
  const { next_cursor: cursor, has_more: more } = object(pagination)
  check(
    cursor === null ||
      (typeof cursor === 'string' && cursor.length && cursor.length <= 4096 && data.length),
  )
  check(more === undefined || more === !!cursor)
  const rows = data.map((item) => {
    const r = object(item)
    const redeemed = r.status === 'REDEEMABLE' || r.status === 'REDEEMABLE_LOST'
    check(
      status === 'CLOSED'
        ? r.status === 'CLOSED'
        : redeemed || r.status === 'OPEN' || r.status === 'MERGEABLE',
    )
    check(
      addressOf(r.proxy_wallet) === user &&
        typeof r.token_id === 'string' &&
        /^\d{1,90}$/.test(r.token_id),
    )
    const at = number(r.last_event_at)
    check(Number.isSafeInteger(at))
    return {
      token: r.token_id.replace(/^0+(?=\d)/, ''),
      at,
      finished: redeemed || status === 'CLOSED',
      gain: safe(toMicro(number(r.realized_pnl)) + (redeemed ? toMicro(number(r.unrealized_pnl)) : 0)),
    }
  })
  return { rows, cursor }
}

// This descriptive metric is observed when the board is built. Re-reading
// mutable positions later must not alter the frozen revenue or cost inputs.
async function results(
  reads: PublicReads,
  user: string,
  start: number,
  cutoff: number,
  deadline: number,
) {
  const tokens = new Set<string>()
  let count = 0,
    wins = 0
  for (const status of ['CLOSED', 'OPEN'] as const) {
    const params: Record<string, string> = {
      user,
      status,
      sort_by: 'TIMESTAMP',
      sort_direction: 'DESC',
      limit: String(limits.pageSize),
      end: String(cutoff),
      start: String(start + 1),
    }
    let before = cutoff
    const seen = new Set<string>()
    for (let i = 0; i < limits.pages; i++) {
      const { value } = await reads.read(
        'positions',
        params,
        deadline,
        (raw) => resultsPage(raw, user, status),
        false,
        'outcomes',
      )
      for (const row of value.rows) {
        check(row.at <= before && row.at > start && !tokens.has(row.token))
        tokens.add(row.token)
        before = row.at
        if (row.finished) {
          count++
          if (row.gain > 0) wins++
        }
      }
      if (!value.cursor) break
      if (seen.has(value.cursor) || i === limits.pages - 1) return null
      seen.add(value.cursor)
      params.cursor = value.cursor
    }
  }
  return { count, wins, accuracy: count ? wins / count : null }
}

// Request a longer series so the opening observation is included.
const intervals = { day: '1w', week: '1m', month: 'all', all: 'all' } as const
class ShortHistory extends Error {}
function projection(raw: unknown, user: string, period: Period, at: number) {
  const series = object(object(raw).data)
  check(addressOf(series.proxy_wallet) === user && series.interval === intervals[period])
  check(series.fidelity === (period === 'all' ? '1d' : '1h') && Array.isArray(series.points))
  const start = windowStart(period, at)
  let last = 0,
    cutoff = 0
  const values: number[] = []
  for (const item of series.points) {
    const p = object(item)
    const time = number(p.timestamp)
    check(Number.isSafeInteger(time) && time > last)
    last = time
    if (time < start || time > at) continue
    if (!values.length && period !== 'all' && time !== start) throw new ShortHistory()
    cutoff = time
    values.push(safe(toMicro(number(p.realized_pnl)) + toMicro(number(p.unrealized_pnl))))
  }
  if (!values.length) throw new ShortHistory()
  // A trailing live point is not a substitute for the required boundary.
  if (cutoff !== at) throw Error('MISSING_CLOSE')
  const openingMicro = period === 'all' ? 0 : values[0]
  const closingMicro = values.at(-1)!
  const trend = values
    .filter((_, i) => !(i % Math.ceil(values.length / 64)) || i === values.length - 1)
    .map((v) => safe(v - openingMicro) / unit)
  return { pnl: trend.at(-1)!, trend, openingMicro, closingMicro }
}

export function changes(raw: unknown, user: string, period: Period, at: number) {
  const { pnl, trend } = projection(raw, user, period, closingTime(period, at))
  return { pnl, trend }
}

export async function periodStats(reads: PublicReads, user: string, period: Period, now: number) {
  const cutoff = closingTime(period, now)
  const start = Math.max(0, windowStart(period, cutoff))
  try {
    const deadline = reads.deadline()
    const orders = await purchases(reads, user, start, cutoff, deadline)
    if (orders.reason !== undefined) return { reason: orders.reason }
    const { value } = await reads.read(
      'user-pnl',
      { user, interval: intervals[period], fidelity: period === 'all' ? '1d' : '1h' },
      deadline,
      (raw) => projection(raw, user, period, cutoff),
      true,
      period + '/' + cutoff,
    )
    const outcome = await results(reads, user, start, cutoff, deadline)
    if (!outcome) return { reason: '头寸分页未读完' }
    const { pnl, trend, openingMicro, closingMicro } = value
    const proof: WalletProof = { start, cutoff, openingMicro, closingMicro, ...orders }
    const roi = safe(closingMicro - openingMicro) / proof.buyMicro
    return { pnl, trend, ...outcome, cost: proof.buyMicro / unit, roi, proof }
  } catch (error) {
    if (error instanceof ShortHistory) return { reason: '历史不足' }
    if (
      error instanceof Error &&
      ['BAD_POLYMARKET_RESPONSE', 'INVALID_AMOUNT', 'INCONSISTENT_PAPER_DATA'].includes(error.message)
    )
      return { reason: '字段或归属无法核对' }
    throw error
  }
}
