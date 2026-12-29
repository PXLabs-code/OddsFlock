import { canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import { isToken, type Period } from '@/features/reconciliation/model'
import { observationKey } from '@/features/reconciliation/transactions'
import { tradePage } from '@/services/polymarket/trades'
import { seconds } from './archive'
import {
  captureBuyPage,
  comparePages,
  decodePage,
  digest,
  publishedPage,
  validateWindow,
  type Direction,
  type Page,
  type Window,
} from './pages'
import { freshness, leaderboard, pnlEndpoints, priceAt, tokenMapping, walletStanding } from './references'
export { leaderboard, pnlEndpoints } from './references'
import { Reader, SourceFailure } from './public-read'
export function failure(e: unknown) {
  return {
    status: 'INCONCLUSIVE',
    code: e instanceof Error && /^[A-Z_0-9]{1,80}$/.test(e.message) ? e.message : 'UNAVAILABLE',
    ...(e instanceof SourceFailure && { ref: e.ref, retryAfter: e.retryAfter }),
  }
}
// An invalid control cursor can be recorded and the next sample tried.
// A rate limit or explicit wait must instead reach the job retry policy.
function sampleFailure(e: unknown) {
  if (e instanceof SourceFailure && (e.message === 'HTTP_429' || e.retryAfter > 0)) throw e
  return failure(e)
}
export function activityParams(
  w: Window,
  dir: Direction,
  limit: number,
  cursor?: string | null,
  side?: 'BUY',
): Record<string, string> {
  validateWindow(w)
  requireFact(integer(limit, 1) <= 1000, 'PAGE_LIMIT')
  return {
    user: w.wallet,
    type: 'TRADE',
    start: String(w.start + 1),
    end: String(w.end),
    limit: String(limit),
    // The v2 SDK sends sort_direction and repeats every filter with each
    // cursor. Keep the earlier all-trades request byte compatible.
    ...(side ? { side, exclude_deposits_withdrawals: 'false' } : { sort_by: 'TIMESTAMP' }),
    sort_direction: dir,
    ...(cursor && { cursor }),
  }
}
export function activityStream(w: Window, run: string, dir: Direction, limit: number, side?: 'BUY') {
  requireFact(/^[a-z0-9-]{1,64}$/.test(run), 'CAPTURE_NAME')
  return digest(canonical(['activity-v2', run, w, dir, limit, ...(side ? [side] : [])]))
}
function publishedBuys(raw: string, w: Window, limit: number, policy: 'strict' | 'recapture') {
  const exact =
    policy === 'recapture' ? captureBuyPage(raw, w, limit) : publishedPage(raw, w, limit, 'BUY')
  // The lossless parser preserves decimal tokens as strings. Independently
  // run the app's wire decoder to reject changed JSON types and any quantity
  // or cash amount that the legacy parser cannot represent without loss.
  let app: ReturnType<typeof tradePage>
  try {
    app = tradePage(JSON.parse(raw))
  } catch {
    throw Error('LEGACY_PAGE_SHAPE')
  }
  requireFact(app.next === exact.next && app.rows.length === exact.rows.length, 'LEGACY_PAGE_SHAPE')
  const rows = exact.rows.map((row, i) => {
    const parsed = app.rows[i]
    requireFact(
      row.condition === parsed.condition &&
        row.quantity === String(parsed.sizeMicro) &&
        row.amount === (parsed.reportedAmount === undefined ? null : String(parsed.reportedAmount)),
      'LEGACY_VALUE_MISMATCH',
    )
    return { ...row, legacyPrice: String(parsed.priceMicro) }
  })
  return { rows, next: exact.next }
}
export class Markets {
  constructor(readonly source: Reader) {}
  async pages(w: Window, run: string, dir: Direction, maxPages: number, limit = 500) {
    const pages: Page[] = []
    for await (const { page } of this.activity(w, run, dir, maxPages, limit, decodePage)) pages.push(page)
    return pages
  }
  publishedBuys(
    w: Window,
    run: string,
    dir: Direction,
    maxPages: number,
    limit = 500,
    notBefore = w.end,
    policy: 'strict' | 'recapture' = 'strict',
  ) {
    const decode = (body: string) => publishedBuys(body, w, limit, policy)
    return this.activity(w, run, dir, maxPages, limit, decode, 'BUY', notBefore)
  }
  private async *activity<T extends { at: number }>(
    w: Window,
    run: string,
    dir: Direction,
    maxPages: number,
    limit: number,
    decode: (raw: string, w: Window, limit: number, side?: 'BUY') => { rows: T[]; next: string | null },
    side?: 'BUY',
    notBefore = w.end,
  ) {
    const stream = activityStream(w, run, dir, limit, side)
    let cursor: string | null = null
    const seen = new Set<string | null>()
    let previous = dir === 'ASC' ? w.start : w.end
    let priorCapture = Math.max(w.end, notBefore)
    for (let i = 0; i < integer(maxPages, 1); i++) {
      requireFact(!seen.has(cursor), 'CURSOR_CYCLE')
      seen.add(cursor)
      const saved = this.source.archive.savedPage(stream, cursor ?? '')
      const params = activityParams(w, dir, limit, cursor, side)
      let body: string, ref: string, captured: number | undefined
      if (saved) {
        ref = saved.artifact
        const item = this.source.archive.get(ref)
        captured = item.captured
        requireFact(
          item.source === 'A' &&
            item.upstream === 'data-api.polymarket.com' &&
            item.status === 200 &&
            item.request === '/v2/activity?' + new URLSearchParams(params),
          'PAGE_BINDING',
        )
        body = new TextDecoder('utf-8', { fatal: true }).decode(item.bytes)
      } else {
        const response = await this.source.official('activity', params)
        body = response.body
        ref = response.ref
      }
      let rows: T[], next: string | null
      try {
        if (side) {
          captured ??= this.source.archive.get(ref).captured
          requireFact(captured >= priorCapture && captured <= seconds(), 'CAPTURE_TIME')
          priorCapture = captured
        }
        const decoded = decode(body, w, limit, side)
        next = decoded.next
        rows = decoded.rows
        requireFact(!saved || saved.next === next, 'PAGE_BINDING')
        requireFact(!next || !seen.has(next), 'CURSOR_CYCLE')
        requireFact(rows.length || i === 0, 'EMPTY_TAIL')
        for (const row of rows) {
          requireFact(dir === 'ASC' ? row.at >= previous : row.at <= previous, 'DIRECTION_VIOLATION')
          previous = row.at
        }
      } catch (error) {
        const code = error instanceof SyntaxError ? 'INVALID_JSON' : failure(error).code
        throw new SourceFailure(code === 'UNAVAILABLE' ? 'PAGE_SHAPE' : code, 0, ref)
      }
      if (!saved) this.source.archive.savePage(stream, cursor ?? '', next, ref, this.source.checkLease)
      yield { page: { raw: body, cursor, ref }, rows, captured: priorCapture }
      if (!next) return
      cursor = next
    }
    throw Error('PAGE_TRUNCATED')
  }
  async trades(w: Window, run: string, maxPages: number, limit = 500) {
    return comparePages(
      await this.pages(w, run, 'DESC', maxPages, limit),
      await this.pages(w, run, 'ASC', maxPages, limit),
      w,
      limit,
    )
  }
  // Probe small controlled variants. Empty data or a repeated body has several
  // explanations. Neither is evidence of complete pagination or no activity.
  async probe(w: Window) {
    const observations: Record<string, unknown> = {}
    const initial = activityParams(w, 'DESC', 3)
    const read = async (label: string, params: Record<string, string>, window = w) => {
      let evidence: string | undefined
      try {
        const response = await this.source.official('activity', params)
        evidence = response.ref
        const { rows, next } = decodePage(response.body, window, 3)
        const keys = rows.map(observationKey)
        observations[label] = {
          evidence,
          rows: keys.length,
          duplicates: keys.length - new Set(keys).size,
          first: rows[0]?.at,
          last: rows.at(-1)?.at,
          more: !!next,
          sequence: digest(canonical(keys)),
        }
        return { rows, next }
      } catch (e) {
        observations[label] = { ...sampleFailure(e), evidence }
        return null
      }
    }
    const head = await read('head', initial)
    if (!head?.rows.length) return { status: 'INCONCLUSIVE', observations }
    const top = head.rows[0].at
    const tail = await read('ascending', { ...initial, sort_direction: 'ASC' })
    const bottom = tail?.rows[0]?.at
    if (top > w.start + 1)
      await read('earlierEnd', { ...initial, end: String(top - 1) }, { ...w, end: top - 1 })
    if (bottom && bottom < w.end)
      await read(
        'laterStart',
        { ...initial, sort_direction: 'ASC', start: String(bottom + 1) },
        { ...w, start: bottom },
      )
    if (head.next) await read('cursor', { ...initial, cursor: head.next })
    await read('invalidCursor', { ...initial, cursor: 'invalid-control' })
    for (const offset of [1, 10000, 10001])
      await read('offset' + offset, { ...initial, offset: String(offset) })
    await read('repeat', initial)
    return {
      status: 'OBSERVED',
      observations,
      requires: ['CHAIN_TOTALS', 'SECOND_CAPTURE_FOR_LAG', 'UPSTREAM_LIMITS'],
    }
  }
  async officialReferences(w: Window, period: Period) {
    validateWindow(w)
    const user = w.wallet
    const interval = { day: '1w', week: '1m', month: 'all', all: 'all' }[period]
    const refs: Record<string, unknown> = {}
    for (const [tag, route, query] of [
      ['schema', 'schema', {}],
      ['freshness', 'status', {}],
      ['standing', 'leaderboard', { user, time_period: period }],
      ['documentation', 'docs', {}],
      ['candidates', 'leaderboard', { time_period: period, limit: '1000' }],
      ['pnl', 'pnl', { user, interval, fidelity: period === 'all' ? '1d' : '1h' }],
      ['open', 'positions', { user, status: 'OPEN', limit: '250' }],
      ['closed', 'positions', { user, status: 'CLOSED', limit: '250' }],
      [
        'trades',
        'trades',
        { user, taker_only: 'false', limit: '3', start: String(w.start + 1), end: String(w.end) },
      ],
      [
        'movements',
        'activity',
        {
          user,
          limit: '3',
          start: String(w.start + 1),
          end: String(w.end),
          exclude_deposits_withdrawals: 'false',
        },
      ],
      [
        'tips',
        'activity',
        { user, limit: '3', type: 'TIP', start: String(w.start + 1), end: String(w.end) },
      ],
      ['comboPositions', 'comboPositions', { user, limit: '3' }],
      ['comboActivity', 'comboActivity', { user, limit: '3' }],
      ['rewardMarkets', 'rewards', {}],
    ] as const) {
      let evidence: string | undefined
      try {
        const r = await this.source.official(route, query)
        evidence = r.ref
        if (route === 'pnl') refs[tag] = { evidence, ...pnlEndpoints(r.body, w) }
        else if (route === 'status') refs[tag] = { evidence, ...freshness(r.body) }
        else if (tag === 'standing') refs[tag] = { evidence, ...walletStanding(r.body, w.wallet) }
        else if (route === 'leaderboard')
          refs[tag] = { evidence, ...leaderboard(r.body, w.wallet, period) }
        else
          refs[tag] = {
            evidence,
            coverage: route === 'docs' || route === 'schema' ? 'DOCUMENT_ONLY' : 'SAMPLE_ONLY',
          }
      } catch (e) {
        refs[tag] = { ...sampleFailure(e), evidence }
      }
    }
    return refs
  }
  async market(w: Window, token: string, condition: string) {
    validateWindow(w)
    requireFact(isToken(token), 'TOKEN')
    hash(condition)
    const records: Record<string, unknown> = {}
    for (const [tag, route, query] of [
      ['token', 'tokens', { token_id: token }],
      ['resolution', 'resolutions', { condition }],
      ['closing', 'prices', { token_id: token, as_of: String(w.end) }],
      ['opening', 'prices', { token_id: token, as_of: String(w.start) }],
      ['market', 'market', { clob_token_ids: token, condition_ids: condition }],
      ['feeSchedule', 'fee', { token_id: token }],
    ] as const) {
      if (tag === 'opening' && !w.start) continue
      let evidence: string | undefined
      try {
        const response = await this.source.official(route, query)
        evidence = response.ref
        records[tag] = {
          evidence,
          ...(route === 'prices'
            ? priceAt(response.body, tag === 'closing' ? w.end : w.start)
            : route === 'tokens'
              ? tokenMapping(response.body, token, condition)
              : { coverage: 'SAMPLE_ONLY' }),
        }
      } catch (e) {
        const issue = sampleFailure(e)
        records[tag] = { ...issue, evidence: evidence ?? issue.ref }
      }
    }
    return { ...records, usableForValuation: false }
  }
}
