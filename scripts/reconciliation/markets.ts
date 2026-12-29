import { canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import { isToken, type Period } from '@/features/reconciliation/model'
import { observationKey } from '@/features/reconciliation/transactions'
import {
  comparePages,
  decodePage,
  digest,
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
export function activityParams(w: Window, dir: Direction, limit: number, cursor?: string | null) {
  validateWindow(w)
  requireFact(integer(limit, 1) <= 1000, 'PAGE_LIMIT')
  return {
    user: w.wallet,
    type: 'TRADE',
    start: String(w.start + 1),
    end: String(w.end),
    limit: String(limit),
    sort_by: 'TIMESTAMP',
    sort_direction: dir,
    ...(cursor && { cursor }),
  }
}
export class Markets {
  constructor(readonly source: Reader) {}
  async pages(w: Window, run: string, dir: Direction, maxPages: number, limit = 500) {
    requireFact(/^[a-z0-9-]{1,64}$/.test(run), 'CAPTURE_NAME')
    const stream = digest(canonical(['activity-v2', run, w, dir, limit]))
    let cursor: string | null = null
    const seen = new Set<string | null>()
    const pages: Page[] = []
    for (let i = 0; i < integer(maxPages, 1); i++) {
      requireFact(!seen.has(cursor), 'CURSOR_CYCLE')
      seen.add(cursor)
      const saved = this.source.archive.savedPage(stream, cursor ?? '')
      const { body, ref } = saved
        ? { body: this.source.archive.body(saved.artifact), ref: saved.artifact }
        : await this.source.official('activity', activityParams(w, dir, limit, cursor))
      const { next } = decodePage(body, w, limit)
      requireFact(!next || !seen.has(next), 'CURSOR_CYCLE')
      pages.push({ raw: body, cursor, ref })
      if (!saved) this.source.archive.savePage(stream, cursor ?? '', next, ref)
      if (!next) return pages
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
        observations[label] = { ...failure(e), evidence }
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
        refs[tag] = { ...failure(e), evidence }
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
        records[tag] = { ...failure(e), evidence: evidence ?? failure(e).ref }
      }
    }
    return { ...records, usableForValuation: false }
  }
}
