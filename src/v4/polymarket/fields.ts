import { toMicro, type ClosedRow } from '../metrics'
import type { DetailData, Position } from '../types'

export type Standing = {
  address: string
  name: string
  platformRank: number | null
  pnlMicro: number | null
}

export function check(value: unknown): asserts value {
  if (!value) throw Error('BAD_POLYMARKET_RESPONSE')
}

function object(raw: unknown) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw))
  return raw as Record<string, unknown>
}

export function addressOf(value: unknown) {
  check(typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value))
  return value.toLowerCase()
}

function finite(value: unknown) {
  check(typeof value === 'number' && Number.isFinite(value))
  return value
}
function usdMicro(value: unknown) {
  return toMicro(finite(value))
}
function seconds(value: unknown) {
  const number = finite(value)
  check(Number.isSafeInteger(number) && number > 0 && number < 253_402_300_800)
  return number
}

export function label(raw: unknown) {
  if (typeof raw !== 'string') return ''
  return Array.from(raw.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').trim())
    .slice(0, 300)
    .join('')
}

function standing(raw: unknown, user?: string): Standing {
  const row = object(raw)
  const address = addressOf(row.user_id)
  if (user) check(address === user)
  const rank = user ? row.rank_pnl : row.rank
  check((user && rank === null) || (typeof rank === 'number' && Number.isSafeInteger(rank) && rank > 0))
  return {
    address,
    name: label(row.user_name) || address,
    platformRank: rank as number | null,
    pnlMicro: row.pnl === null ? null : usdMicro(row.pnl),
  }
}

export function publicList(raw: unknown, limit: 10 | 500 | 1000 = 10) {
  const { data } = object(raw)
  check(Array.isArray(data) && data.length <= limit)
  const rows = data.map((x) => standing(x))
  check(new Set(rows.map((x) => x.address)).size === rows.length)
  return rows
}

export function forAddress(raw: unknown, user: string) {
  const { data } = object(raw)
  return data === null ? null : standing(data, user)
}

export function closedPage(raw: unknown, user: string, limit: number) {
  const { data, pagination } = object(raw)
  check(Array.isArray(data) && data.length <= limit)
  const page = object(pagination)
  const cursor = page.next_cursor
  check(cursor === null || (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 4096))
  if (page.has_more !== undefined) check(page.has_more === !!cursor)
  if (cursor) check(data.length)
  const rows: ClosedRow[] = data.map((entry) => {
    const row = object(entry)
    check(addressOf(row.proxy_wallet) === user && row.status === 'CLOSED')
    check(typeof row.token_id === 'string' && /^\d{1,90}$/.test(row.token_id))
    return {
      token_id: row.token_id,
      avg_price: finite(row.avg_price),
      total_size: finite(row.total_size),
      realized_pnl: finite(row.realized_pnl),
      last_event_at: seconds(row.last_event_at),
    }
  })
  return { rows, cursor }
}

export function openPositions(raw: unknown, user: string, limit = 10): Position[] {
  const { data } = object(raw)
  check(Array.isArray(data) && data.length <= limit)
  return data.map((entry) => {
    const row = object(entry)
    // status=OPEN includes settled but still held outcomes on Data API v2.
    // Keep the row's state. Never classify a redeemable position as a live bet.
    const status = row.status
    check(addressOf(row.proxy_wallet) === user)
    check(
      status === 'OPEN' ||
        status === 'REDEEMABLE' ||
        status === 'REDEEMABLE_LOST' ||
        status === 'MERGEABLE',
    )
    const title = label(row.title),
      outcome = label(row.outcome)
    const size = finite(row.current_size),
      valueMicro = usdMicro(row.current_value)
    check(title && outcome && size >= 0 && valueMicro >= 0)
    return {
      status,
      title,
      outcome,
      size,
      valueMicro,
      pnlMicro: row.unrealized_pnl == null ? null : usdMicro(row.unrealized_pnl),
      slug:
        typeof row.event_slug === 'string' && /^[a-zA-Z0-9][A-Za-z0-9_-]{0,240}$/.test(row.event_slug)
          ? row.event_slug
          : null,
    }
  })
}

export function history(
  raw: unknown,
  user: string,
  window: { interval: string; fidelity: '1h' | '1d'; days: number },
  asOf: number,
): NonNullable<DetailData['points']> {
  const series = object(object(raw).data)
  check(addressOf(series.proxy_wallet) === user)
  // The source_fidelity may be coarser. Validate the *returned* resolution.
  check(series.interval === window.interval && series.fidelity === window.fidelity)
  const points = series.points
  check(Array.isArray(points) && points.length <= 4096)
  const start = asOf - window.days * 86_400
  const bucket = window.fidelity === '1h' ? 3600 : 86_400
  let last = 0
  const observations: NonNullable<DetailData['points']> = []
  for (const entry of points) {
    const row = object(entry)
    const at = seconds(row.timestamp)
    // An hourly response may start at the previous whole hour. Accept that
    // boundary bucket, but never plot it outside the selected period.
    check(at > last && at >= start - bucket && at <= asOf)
    last = at
    const pnlMicro = usdMicro(row.realized_pnl)
    if (at >= start) observations.push({ at, pnlMicro })
  }
  check(!points.length || observations.length)
  return observations
}
