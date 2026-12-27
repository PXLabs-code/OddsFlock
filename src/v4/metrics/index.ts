import type { Period } from '../types'

/** Fields from Polymarket Data API v2 /positions?status=CLOSED for one wallet. */
export type ClosedRow = {
  token_id: string
  avg_price: number
  total_size: number
  realized_pnl: number
  last_event_at: number
}

export type ClosedMetric = {
  roiBps: number | null
  costMicro: number | null
  realizedMicro: number | null
  events: number | null // Number of closed token positions, not distinct prediction events.
  reason: 'incomplete' | 'unknown_cost' | 'empty' | 'invalid' | null
  // Present only when rounding to micros changes the ratio. Both integers
  // use the same decimal scale and survive the server's JSON boundary.
  exactRatio?: readonly [realized: string, cost: string]
}

const days: Record<Period, number> = { day: 1, week: 7, month: 30, all: Infinity }
export const windowStart = (period: Period, asOf: number) => asOf - days[period] * 86_400
const seconds = (x: number) => Number.isSafeInteger(x) && x > 0 && x <= 253_402_300_799

function unavailable(reason: NonNullable<ClosedMetric['reason']>): ClosedMetric {
  return {
    roiBps: null,
    costMicro: null,
    realizedMicro: null,
    events: reason === 'empty' ? 0 : null,
    reason,
  }
}

// Use the decimal representation of the parsed API numbers. Sum products
// before rounding so sub-micro fractions are not lost on every position.
type Decimal = { units: bigint; places: number }

function decimal(value: number): Decimal {
  const [mantissa, exponent = '0'] = value.toString().split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  return { units: BigInt(whole + fraction), places: fraction.length - Number(exponent) }
}

function atScale(value: Decimal, places: number) {
  return value.units * 10n ** BigInt(places - value.places)
}

function accumulate(total: Decimal, term: Decimal) {
  const places = Math.max(total.places, term.places)
  total.units = atScale(total, places) + atScale(term, places)
  total.places = places
}

// Halfway cases round away from zero, including losses.
function nearest(n: bigint, d: bigint) {
  const magnitude = ((n < 0n ? -n : n) * 2n + d) / (2n * d)
  return n < 0n ? -magnitude : magnitude
}

function micro(total: Decimal) {
  if (total.places <= 6) return atScale(total, 6)
  return nearest(total.units, 10n ** BigInt(total.places - 6))
}

/** Convert an individual published amount without a binary float multiplication. */
export function toMicro(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('INVALID_AMOUNT')
  const result = Number(micro(decimal(value)))
  if (!Number.isSafeInteger(result)) throw new RangeError('INVALID_AMOUNT')
  return result
}

/** Estimated return on the acquisition cost of closed positions selected by
 * last activity. This cannot measure account equity or return on deposits. */
export function measureClosed(
  rows: readonly ClosedRow[],
  period: Period,
  asOf: number,
  complete: boolean,
): ClosedMetric {
  if (complete !== true) return unavailable('incomplete')
  if (!Array.isArray(rows) || !Object.hasOwn(days, period) || !seconds(asOf))
    return unavailable('invalid')
  const start = windowStart(period, asOf)
  const tokens = new Set<string>()
  const cost = { units: 0n, places: 6 }
  const realized = { units: 0n, places: 6 }
  let events = 0
  let unknownCost = false
  for (const row of rows) {
    // Validate the entire pagination result. A repeated token can signal a
    // restarted or shifting cursor, even if the two timestamps differ.
    if (
      !row ||
      typeof row.token_id !== 'string' ||
      !/^\d{1,90}$/.test(row.token_id) ||
      !seconds(row.last_event_at) ||
      !Number.isFinite(row.avg_price) ||
      row.avg_price < 0 ||
      row.avg_price > 1 ||
      !Number.isFinite(row.total_size) ||
      row.total_size < 0 ||
      row.total_size > Number.MAX_SAFE_INTEGER ||
      !Number.isFinite(row.realized_pnl) ||
      Math.abs(row.realized_pnl) >= Number.MAX_SAFE_INTEGER / 1_000_000
    )
      return unavailable('invalid')
    const token = row.token_id.replace(/^0+(?=\d)/, '')
    if (tokens.has(token)) return unavailable('invalid')
    tokens.add(token)
    if (row.last_event_at <= start || row.last_event_at > asOf) continue
    events++
    accumulate(realized, decimal(row.realized_pnl))
    if (!row.avg_price || !row.total_size) unknownCost = true
    const price = decimal(row.avg_price)
    const size = decimal(row.total_size)
    accumulate(cost, { units: price.units * size.units, places: price.places + size.places })
  }
  if (!events) return unavailable('empty')
  const amount = micro(realized)
  const basis = micro(cost)
  const realizedMicro = Number(amount)
  const costMicro = Number(basis)
  if (!Number.isSafeInteger(realizedMicro) || !Number.isSafeInteger(costMicro))
    return unavailable('invalid')
  if (unknownCost || basis === 0n) return { ...unavailable('unknown_cost'), events, realizedMicro }
  const places = Math.max(realized.places, cost.places)
  const n = atScale(realized, places)
  const d = atScale(cost, places)
  const roiBps = Number(nearest(n * 10_000n, d))
  if (!Number.isSafeInteger(roiBps)) return unavailable('invalid')
  const metric: ClosedMetric = { roiBps, costMicro, realizedMicro, events, reason: null }
  if (n * basis !== d * amount) metric.exactRatio = [n.toString(), d.toString()]
  return metric
}

type AgentScore = { id: string; pnlMicro: number | null; closed: ClosedMetric }
type Ranks = { pnlRank: number | null; roiRank: number | null }
type Score = { id: string; n: bigint; d: bigint }

// A finite JS number needs at most 324 decimal places. A product can use
// twice that plus 10 whole digits (safe micro amounts) and a possible sign.
const maxLength = 2 * 324 + 10 + 1

function closedScore(id: string, metric: ClosedMetric): Score | null {
  const { reason, events, costMicro, realizedMicro, roiBps, exactRatio } = metric
  if (
    reason !== null ||
    roiBps === null ||
    !Number.isSafeInteger(roiBps) ||
    events === null ||
    !Number.isSafeInteger(events) ||
    events <= 0 ||
    costMicro === null ||
    !Number.isSafeInteger(costMicro) ||
    costMicro <= 0 ||
    realizedMicro === null ||
    !Number.isSafeInteger(realizedMicro)
  )
    return null
  let n = BigInt(realizedMicro)
  let d = BigInt(costMicro)
  if (exactRatio !== undefined) {
    if (!Array.isArray(exactRatio) || exactRatio.length !== 2) return null
    const [amount, basis] = exactRatio
    if (
      typeof amount !== 'string' ||
      typeof basis !== 'string' ||
      amount.length > maxLength ||
      basis.length > maxLength ||
      !/^-?[1-9]\d*$/.test(amount) ||
      !/^[1-9]\d*$/.test(basis)
    )
      return null
    n = BigInt(amount)
    d = BigInt(basis)
    // Verify that both parts really round back to the published micro amounts.
    // Rounding across a power of ten can add a digit, e.g. 9.99 becomes 10.
    const extra = basis.length - String(costMicro).length
    if (extra < 0) return null
    let scale = 10n ** BigInt(extra)
    if (nearest(d, scale) > BigInt(costMicro)) scale *= 10n
    if (nearest(n, scale) !== BigInt(realizedMicro) || nearest(d, scale) !== BigInt(costMicro))
      return null
  }
  if (nearest(n * 10_000n, d) !== BigInt(roiBps)) return null
  return { id, n, d }
}

function compare(a: Score, b: Score) {
  const difference = a.n * b.d - b.n * a.d
  return difference > 0n ? -1 : difference < 0n ? 1 : 0
}

/** Competition ranking within a single supplied cohort. Keep public traders
 * separate from registered agents. Official platform ranks are independent. */
export function rankAgents(rows: readonly AgentScore[]): Map<string, Ranks> {
  const result = new Map<string, Ranks>()
  const pnl: Score[] = []
  const roi: Score[] = []
  for (const { id, pnlMicro, closed } of rows) {
    if (typeof id !== 'string' || !id.trim() || result.has(id)) throw new RangeError('INVALID_AGENT_ID')
    result.set(id, { pnlRank: null, roiRank: null })
    if (pnlMicro !== null && Number.isSafeInteger(pnlMicro)) pnl.push({ id, n: BigInt(pnlMicro), d: 1n })
    const score = closedScore(id, closed)
    if (score) roi.push(score)
  }
  for (const [field, scores] of [
    ['pnlRank', pnl],
    ['roiRank', roi],
  ] as const) {
    scores.sort(compare)
    let rank = 0
    for (const [i, score] of scores.entries()) {
      if (i === 0 || compare(scores[i - 1], score) !== 0) rank = i + 1
      result.get(score.id)![field] = rank
    }
  }
  return result
}
