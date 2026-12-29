import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Archive } from '../../scripts/reconciliation/archive'
import { Markets, activityParams } from '../../scripts/reconciliation/markets'
import { Reader } from '../../scripts/reconciliation/public-read'
import {
  dailySnapshot,
  freshness,
  leaderboard,
  pnlEndpoints,
  priceAt,
  tokenMapping,
  walletStanding,
} from '../../scripts/reconciliation/references'
import { addr, id } from './reconciliation-fixture'

const w = { wallet: addr(1), start: 1795867724, end: 1798459724 }
const data = (value: unknown) => JSON.stringify({ data: value })
const page = (data: unknown[], next: string | null = null, summary?: unknown) =>
  JSON.stringify({ data, summary, pagination: { has_more: !!next, next_cursor: next } })
const response = (body: string) => new Response(body, { headers: { 'content-type': 'application/json' } })
test('finite marked board, lifetime realized board, unranked user and user curve do not share a provenance or cutoff', () => {
  const item = { user_id: w.wallet, pnl: '7.001', rank_volume: 0, rank_pnl: null }
  assert.equal(leaderboard(data([item]), w.wallet, 'month').basis, 'MARKED_NET_OF_FLOWS')
  assert.equal(leaderboard(data([item]), w.wallet, 'all').basis, 'REALIZED_ONLY')
  assert.equal(walletStanding(data(item), w.wallet).value, 7001000n)
  assert.equal(walletStanding(data(item), w.wallet).rankVolume, null)
  assert.throws(() => walletStanding(data(item), addr(2)), /WALLET/)
  assert.throws(() => leaderboard(data([item, item]), w.wallet), /DUPLICATE/)
  const point = {
    timestamp: w.start,
    source_block: 98108164,
    realized_market_pnl: 10,
    realized_combo_pnl: -2,
    realized_lp_pnl: 1,
    realized_pnl: 9,
    unrealized_pnl: 1,
    position_pnl: 10,
    fees: -3,
    fees_refunded: 2,
    fees_paid: -1,
    maker_rebate: 3,
    taker_rebate: 2,
    reward_income: 1,
    yield_income: 2,
    referral_income: 3,
    sponsored_income: 6,
    wallet_income: 11,
    economic_pnl: 21,
    settled_pnl: 20,
    trade_pnl: 10,
  }
  const curve = (extra: Record<string, unknown>) =>
    pnlEndpoints(
      data({
        proxy_wallet: w.wallet,
        source_fidelity: '1d',
        points: [point, { ...point, timestamp: w.end, source_block: 99836127, ...extra }],
      }),
      w,
    )
  const valid = curve({
    realized_market_pnl: 11,
    realized_pnl: 10,
    position_pnl: 11,
    settled_pnl: 21,
    economic_pnl: 22,
    trade_pnl: 11,
  })
  assert.equal(valid.coverage, 'BOUNDARIES_ONLY')
  assert.equal(valid.deltas.economic_pnl, 1000000n)
  assert.equal(valid.deltas.cashflow_net, null)
  assert.equal(valid.end?.block, 99836127)
  assert.equal(valid.personAggregationPossible, true)
  assert.equal(curve({ economic_pnl: 27 }).coverage, 'CONFLICT')
  assert.equal(curve({ source_block: null }).coverage, 'INCOMPLETE')
  assert.equal(curve({ economic_pnl: 19.0000001 }).deltas.economic_pnl, null)
  assert.equal(curve({ timestamp: w.end - 1 }).deltas.trade_pnl, null)
})
test('price buckets, missing historical observations, market migrations and stale watermarks are never settlement proof', () => {
  const tick = { price: 0.3, timestamp: w.end - 10, resolution_seconds: 300 }
  assert.equal(priceAt(page([tick]), w.end).reason, 'LOOKAHEAD')
  assert.equal(priceAt(page([{ ...tick, timestamp: w.start }]), w.end).reason, 'STALE_PRICE')
  assert.equal(
    priceAt(page([{ ...tick, resolution_seconds: 0, price: 1 }]), w.end).usableForValuation,
    false,
  )
  assert.equal(priceAt(page([]), w.end).coverage, 'UNPRICED')
  assert.throws(() => priceAt(page([tick], 'more'), w.end), /PAGE/)
  const row = {
    module: 'neg_risk',
    token_id: '6',
    condition_id: id(77),
    structural_condition_id: id(256),
    outcome_index: 1,
  }
  assert.equal(tokenMapping(data([row]), '6', id(77)).structural, id(256))
  assert.throws(() => tokenMapping(data([row]), '6', id(76)), /TOKEN_MAPPING/)
  assert.equal(tokenMapping(data([]), '6', id(76)).coverage, 'UNLISTED')
  const service = {
    age_seconds: 600,
    computed_at: '2026-12-28T12:08:44Z',
    ingestion: { chain_id: 137, min_synced_block: 1, max_synced_block: 20 },
    serving: { lag_seconds: null, worst: null },
  }
  assert.equal(freshness(data(service)).coverage, 'UNKNOWN')
  assert.throws(() => freshness(data({ ...service, ingestion: { chain_id: 1 } })), /UPSTREAM/)
  assert.equal(activityParams({ ...w, start: 0 }, 'DESC', 1000).start, '1')
  assert.throws(() => activityParams(w, 'ASC', 1001), /PAGE_LIMIT/)
})
test('daily official snapshot cross-check preserves basis marks and dust exclusion, detects truncated pages and changed cuts', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const date = '2026-11-27',
    summary = { date, cut: '2026-11-28T00:00:00Z', positions: 2, closed_block: 123 }
  const first = { asset: '1', module: 0, price_source: 'basis', size: '1.01' }
  const make = (pages: string[]) =>
    new Reader(db, {
      budget: 4,
      minDelayMs: 0,
      fetcher: async (url, options) => {
        const u = new URL(String(url))
        assert.equal(u.pathname, '/v2/positions/snapshot')
        assert.equal(u.searchParams.get('date'), date)
        assert.equal(new Headers(options?.headers).get('accept-encoding'), 'gzip')
        return response(pages.shift()!)
      },
    })
  const source = make([
    page([first], 'next', summary),
    page([{ ...first, asset: '2', price_source: 'settlement' }]),
  ])
  await assert.rejects(dailySnapshot(source, w, 'daily', date, 1), /PAGE_TRUNCATED/)
  const final = await dailySnapshot(source, w, 'daily', date, 2)
  assert.equal(final.count, 2)
  assert.equal(final.bySource.basis, 1)
  assert.equal(final.completeInventory, false)
  assert.equal(source.remaining, 2)
  await assert.rejects(
    dailySnapshot(make([page([first], null, summary)]), w, 'missing', date, 3),
    /COUNT/,
  )
  await assert.rejects(
    dailySnapshot(make([page([first, first], null, summary)]), w, 'dup', date, 3),
    /ROW/,
  )
  await assert.rejects(
    dailySnapshot(
      make([page([first], null, { ...summary, cut: '2026-11-28T12:08:44Z' })]),
      w,
      'cut',
      date,
      3,
    ),
    /CUT/,
  )
})
test('market reference reads isolate failures and request historical as_of, never the current quote as a fallback', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const times: string[] = []
  const r = new Reader(db, {
    budget: 7,
    minDelayMs: 0,
    fetcher: async (url) => {
      const u = new URL(String(url))
      if (u.pathname === '/v2/prices-history') {
        times.push(u.searchParams.get('as_of')!)
        return response(page([]))
      }
      if (u.pathname === '/v2/resolutions') return new Response('', { status: 400 })
      return response(data([]))
    },
  })
  const found = await new Markets(r).market(w, '1', id(3))
  assert.deepEqual(times, [String(w.end), String(w.start)])
  assert.equal(found.usableForValuation, false)
  assert.ok('resolution' in found)
  assert.ok(found.resolution && typeof found.resolution === 'object' && 'code' in found.resolution)
  assert.equal(found.resolution.code, 'HTTP_400')
})
