import { measureClosed, windowStart, type ClosedRow } from '../metrics'
import { coverage } from '../metrics/evidence'
import type { Period, ReviewProgress } from '../types'
import { addressOf, check, closedPage } from './fields'
import { limits, type PublicReads } from './source'

export type WalkMode = 'board' | 'deep'

/**
 * A seek cursor does not carry the time filters. Bind every page to the
 * same explicit second, even if the provider changes during the walk.
 * No result or cursor is carried from one time window to another.
 */
export async function walkClosed(
  reads: Pick<PublicReads, 'read'>,
  address: string,
  period: Period,
  asOf: number,
  deadline: number,
  mode: WalkMode,
  report?: (progress: ReviewProgress) => void,
) {
  const user = addressOf(address)
  const start = windowStart(period, asOf)
  check(Number.isSafeInteger(asOf) && asOf > 0 && asOf <= 253_402_300_799 && !Number.isNaN(start))
  const pageSize = mode === 'deep' ? limits.deepPageSize : limits.pageSize
  const maxPages = mode === 'deep' ? limits.deepPages : limits.pages
  const params: Record<string, string> = {
    user,
    status: 'CLOSED',
    sort_by: 'TIMESTAMP',
    sort_direction: 'DESC',
    limit: String(pageSize),
    ...(start >= 0 ? { start: String(start + 1) } : {}),
    end: String(asOf),
  }
  const seen = new Set<string>()
  const rows: ClosedRow[] = []
  let before = asOf
  let at = Infinity
  let cached = false
  let complete = false
  let pages = 0
  while (pages < maxPages) {
    const page = await reads.read(
      'positions',
      params,
      deadline,
      (body) => closedPage(body, user, pageSize),
      mode === 'deep',
    )
    pages++
    at = Math.min(at, page.at)
    cached ||= page.cached
    for (const row of page.value.rows) {
      check(row.last_event_at <= before)
      before = row.last_event_at
      rows.push(row)
    }
    report?.({ pages, received: rows.length })
    const cursor = page.value.cursor
    if (cursor === null || before <= start) {
      complete = true
      break
    }
    check(!seen.has(cursor))
    seen.add(cursor)
    // No later page can restore a missing denominator. Keep the public
    // ranking fast, while an explicit inspection can still count outcomes.
    if (mode === 'board' && page.value.rows.some((row) => !row.avg_price || !row.total_size)) break
    params.cursor = cursor
  }
  // Validate duplicates and values on the entire prefix. The prefix may
  // explain missing cost, but its statistics must never enter the ranking.
  const validated = measureClosed(rows, period, asOf, true)
  const valid = validated.reason !== 'invalid'
  const sample = valid ? rows.filter((r) => r.last_event_at > start) : null
  return {
    pages,
    at,
    cached,
    closed: complete || !valid ? validated : measureClosed([], period, asOf, false),
    coverage: sample ? coverage(sample, asOf, complete) : null,
    sample: complete ? sample : null,
  }
}
