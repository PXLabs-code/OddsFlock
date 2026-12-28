import { measureClosed, toMicro, windowStart, type ClosedRow } from '@/lib/metrics'
import { addressOf, check } from '@/services/polymarket/fields'
import { walkClosed } from '@/services/polymarket/closed'
import { limits, type PublicReads } from '@/services/polymarket/source'
import type { Period } from '@/types/markets'
import { unit } from '@/types/model'

type Holding = ClosedRow & { settled: boolean }
function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function number(value: unknown) {
  check(typeof value === 'number' && Number.isFinite(value))
  return value
}

function heldPage(raw: unknown, user: string) {
  const { data, pagination } = object(raw)
  check(Array.isArray(data) && data.length <= limits.pageSize)
  const { next_cursor: cursor, has_more: more } = object(pagination)
  check(
    cursor === null ||
      (typeof cursor === 'string' && cursor.length && cursor.length <= 4096 && data.length),
  )
  check(more === undefined || more === !!cursor)
  const rows = data.map((item): Holding => {
    const r = object(item)
    const settled = r.status === 'REDEEMABLE' || r.status === 'REDEEMABLE_LOST'
    check(settled || r.status === 'OPEN' || r.status === 'MERGEABLE')
    check(addressOf(r.proxy_wallet) === user && typeof r.token_id === 'string')
    return {
      token_id: r.token_id,
      avg_price: number(r.avg_price),
      total_size: number(r.total_size),
      last_event_at: number(r.last_event_at),
      settled,
      realized_pnl: number(r.realized_pnl) + (settled ? number(r.unrealized_pnl) : 0),
    }
  })
  return { rows, cursor }
}

async function held(reads: PublicReads, user: string, period: Period, at: number, deadline: number) {
  const start = windowStart(period, at)
  const params: Record<string, string> = {
    user,
    status: 'OPEN',
    sort_by: 'TIMESTAMP',
    sort_direction: 'DESC',
    limit: String(limits.pageSize),
    end: String(at),
    ...(start >= 0 ? { start: String(start + 1) } : {}),
  }
  let before = at
  const rows: Holding[] = []
  const seen = new Set<string>()
  for (let i = 0; i < limits.pages; i++) {
    const { value } = await reads.read('positions', params, deadline, (raw) => heldPage(raw, user))
    for (const row of value.rows) {
      check(row.last_event_at <= before)
      before = row.last_event_at
      if (before > start) rows.push(row)
    }
    if (!value.cursor || before <= start) return rows
    check(!seen.has(value.cursor))
    seen.add(value.cursor)
    params.cursor = value.cursor
  }
  return null
}

// A 1m response contains 720 hourly observations (719 changes). Request a
// longer series so the opening observation is included, even across a sale.
const intervals = { day: '1w', week: '1m', month: 'all', all: 'all' } as const
export function changes(raw: unknown, user: string, period: Period, at: number) {
  const series = object(object(raw).data)
  check(addressOf(series.proxy_wallet) === user && series.interval === intervals[period])
  check(series.fidelity === (period === 'all' ? '1d' : '1h') && Array.isArray(series.points))
  const start = windowStart(period, at)
  let last = 0
  let cutoff = 0
  const values: number[] = []
  for (const item of series.points) {
    const p = object(item)
    const time = number(p.timestamp)
    check(Number.isSafeInteger(time) && time > last)
    last = time
    if (time < start || time > at) continue
    if (!values.length && period !== 'all') check(time === start)
    cutoff = time
    const total = toMicro(number(p.realized_pnl)) + toMicro(number(p.unrealized_pnl))
    check(Number.isSafeInteger(total))
    values.push(total)
  }
  // A trailing live observation may follow the last complete hour.
  check(values.length && (period === 'all' ? cutoff >= at - 86400 : cutoff === at))
  const base = period === 'all' ? 0 : values[0]
  const trend = values
    .filter((_, i) => !(i % Math.ceil(values.length / 64)) || i === values.length - 1)
    .map((v) => (v - base) / unit)
  return { pnl: trend.at(-1)!, trend }
}

export async function periodStats(reads: PublicReads, user: string, period: Period, now: number) {
  const at = Math.floor(now / 3600) * 3600
  const deadline = reads.deadline()
  const closed = await walkClosed(reads, user, period, at, deadline)
  if (!closed.sample || (closed.closed.reason && closed.closed.reason !== 'empty'))
    return { reason: closed.coverage?.missingCost ? '成本缺失' : '数据不完整' }
  const holdings = await held(reads, user, period, at, deadline)
  if (!holdings) return { reason: '数据不完整' }
  const combined = [...closed.sample, ...holdings]
  if (!combined.length) return { reason: '暂无操作' }
  const { costMicro } = measureClosed(combined, period, at, true)
  if (!costMicro) return { reason: '成本缺失' }
  const finished = [...closed.sample, ...holdings.filter((h) => h.settled)]
  const wins = finished.filter((p) => p.realized_pnl > 0).length
  const { value } = await reads.read(
    'user-pnl',
    { user, interval: intervals[period], fidelity: period === 'all' ? '1d' : '1h' },
    reads.deadline(),
    (raw) => changes(raw, user, period, at),
    true,
  )
  const cost = costMicro / unit
  return {
    ...value,
    cost,
    roi: value.pnl / cost,
    count: finished.length,
    wins,
    accuracy: finished.length ? wins / finished.length : null,
  }
}
