import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../../scripts/vps.mjs'
import { periodStats } from '../../src/features/leaderboard/period.ts'
import { boardSnapshot, ranked } from '../../src/features/leaderboard/snapshots.ts'
import { PublicReads } from '../../src/services/polymarket/source.ts'
import { tradeLines } from '../../src/features/trading/trade-results.ts'
import { activity, fill, history, intercept, page, position, target, user } from './fixtures.mjs'

const hour = 3600
const day = hour * 24

test('R8: FIFO attribution on the public detail page conserves cash flows over 50,000 share lots', () => {
  // Integer quantities and micro-dollar prices let us check the matched amounts
  // independently, one share at a time, including a carried position and payout.
  let seed = 73
  const next = (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % bound
  }
  let quantity = 0
  for (let run = 0; run < 100; run++) {
    const entries = []
    const held = []
    const gains = []
    const mark = run % 3 === 0 ? 1000000 : run % 3 === 1 ? 0 : 375000
    let sold = 0
    let receipts = 0
    while (quantity < (run + 1) * 500) {
      const i = entries.length
      const buy = !held.length || next(100) < 55
      const size = Math.min(1 + next(8), buy ? (run + 1) * 500 - quantity : held.length)
      const price = 1000 + 1000 * next(999)
      entries.push({
        ...fill(i + 1, buy ? 'BUY' : 'SELL'),
        size: size * 1e6,
        price,
        amount: size * price,
        mark,
        payout: run % 3 === 2 ? null : mark,
      })
      gains[i] = 0
      if (buy) {
        for (let j = 0; j < size; j++) held.push({ i, price })
        quantity += size
        receipts -= size * price
      } else {
        for (const share of held.splice(0, size)) {
          gains[share.i] += price - share.price
          gains[i] += price - share.price
        }
        sold += gains[i]
        receipts += size * price
      }
    }
    for (const share of held) gains[share.i] += mark - share.price
    const actual = tradeLines(entries.reverse()).reverse()
    assert.deepEqual(
      actual.map((x) => x.pnl),
      gains,
    )
    const sum = (side) => actual.filter((x) => x.fill.side === side).reduce((a, x) => a + x.pnl, 0)
    assert.equal(sum('BUY'), receipts + held.length * mark)
    assert.equal(sum('SELL'), sold)
  }
  assert.equal(quantity, 50000)
})

test('R1: one short history must not keep a previous ranking after all eligible peers updated', async (t) => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const end = Math.floor(Date.now() / 3600000) * hour
  const start = end - day
  const old = {
    at: end - 2 * hour,
    total: 1,
    rows: [{ ...target(30), pnl: 99, roi: 9.9, cost: 10, rank: 1, roiRank: 1 }],
  }
  await db
    .prepare('INSERT INTO discovery_cache(cache_key,payload,expires,touched) VALUES(?,?,?,?)')
    .bind('board:wallet:day', JSON.stringify(old), end + 4 * hour, old.at)
    .all()
  let short = 0
  intercept(t, (url) => {
    const who = url.searchParams.get('user')
    if (url.pathname === '/v2/leaderboard')
      return page([1, 2].map((n) => ({ user_id: user(n), rank: n, pnl: 10, user_name: 'Sample' })))
    if (url.pathname === '/v2/activity') return page([activity(who, end - 1)])
    if (url.pathname === '/v2/positions')
      return page(url.searchParams.get('status') === 'OPEN' ? [] : [position(who, end - 1)])
    if (url.pathname === '/v2/user-pnl') {
      if (who === user(2)) short++
      return history(who, [
        [start + (who === user(2) ? 15 * hour : 0), 2],
        [end, 12],
      ])
    }
  })
  let result
  for (let i = 0; i < 4; i++) {
    // Advance only the retry gate, leaving both payload and retry queue untouched.
    await db.prepare("UPDATE discovery_cache SET retry_at=0 WHERE cache_key='board:wallet:day'").all()
    result = await boardSnapshot({ db }, 'wallet', 'day')
  }
  const state = await db
    .prepare("SELECT failures,work FROM discovery_cache WHERE cache_key='board:wallet:day'")
    .first()
  const draft = state.work && JSON.parse(state.work)
  console.log('R1', {
    short,
    failures: state.failures,
    stale: result.stale,
    cutoffLagHours: (end - result.value.cutoff) / hour,
    queued: draft?.queue?.length,
    computed: draft?.board?.rows?.filter((r) => r.cost > 0).length,
  })
  assert.equal(result.value.rows[0]?.pnl, 10)
  assert.equal(result.value.cutoff, end)
  assert.deepEqual(result.value.excluded, { 历史不足: 1 })
  assert.equal(result.value.rows.length, 1)
})

test('R2: all-time PnL and denominator must have a common closing observation', async () => {
  const midnight = 20000 * day
  const end = midnight + 7 * hour
  const rows = [position(user(10), midnight + 4 * hour, 2), position(user(10), midnight - 100, 1)]
  rows[0].total_size = 200
  const reads = new PublicReads({
    fetcher: async (input) => {
      const url = new URL(input)
      if (url.pathname === '/v2/user-pnl')
        return Response.json(history(user(10), [[midnight, 5]], '1d', 'all'))
      const bound = Number(url.searchParams.get('end'))
      if (url.pathname === '/v2/activity') {
        const tape = [
          { ...activity(user(10), midnight + 4 * hour), usdc_size: 100, size: 200 },
          activity(user(10), midnight - 100),
        ]
        return Response.json(page(tape.filter((r) => r.timestamp <= bound)))
      }
      return Response.json(
        page(
          url.searchParams.get('status') === 'OPEN' ? [] : rows.filter((r) => r.last_event_at <= bound),
        ),
      )
    },
  })
  const result = await periodStats(reads, user(10), 'all', end)
  // The $100 of additional cost is first acquired after the actual PnL cutoff.
  assert.deepEqual([result.cost, result.roi, result.proof?.cutoff], [10, 0.5, midnight])
})

test('R3: hourly PnL projections must not be reused for another cutoff within the 60s cache', async () => {
  const end = 20000 * day + hour
  let now = (end - 10) * 1000
  let requests = 0
  const who = user(20)
  const reads = new PublicReads({
    now: () => now,
    fetcher: async (path) => {
      const url = new URL(path)
      if (url.pathname === '/v2/activity') return Response.json(page([activity(who, end - 4000)]))
      if (url.pathname === '/v2/positions')
        return Response.json(
          page(url.searchParams.get('status') === 'OPEN' ? [] : [position(who, end - 4000)]),
        )
      requests++
      return Response.json(
        history(who, [
          [end - day - hour, 2],
          [end - day, 4],
          [end - hour, 12],
          ...(now >= end * 1000 ? [[end, 40]] : []),
        ]),
      )
    },
  })
  assert.equal((await periodStats(reads, who, 'day', now / 1000)).pnl, 10)
  now += 20000
  const after = await periodStats(reads, who, 'day', now / 1000)
  assert.equal(after.pnl, 36, 'Prior cutoff was reused, source reads: ' + requests)
})

test('R4: an upstream Agent snapshot older than the six-hour fallback must not become fresh', async (t) => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  intercept(t, () => ({
    updatedAt: new Date(Date.now() - 3 * day * 1000).toISOString(),
    window: '90d',
    rankBy: 'pnl',
    agentType: 'polystrat',
    totalRanked: 1,
    agents: [
      { address: user(1), name: 'Example', rank: 1, trades: 1, accuracy: 1, pnl: 2, roi: 0.5, volume: 4 },
    ],
  }))
  const result = await boardSnapshot({ db }, 'agent', '90d')
  assert.ok(!result.value || result.stale, '72-hour-old observations were marked fresh')
})

test('500 seeded boards: independent competition ranks, complete costs, and equal ties', () => {
  let state = 119
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  for (let i = 0; i < 500; i++) {
    const rows = Array.from({ length: 21 }, (_, n) => {
      const pnl = (next() % 11) - 5
      const cost = next() % 5
      return { ...target(n + 1), rank: 0, pnl, cost, roi: cost ? pnl / cost : null }
    })
    const actual = ranked({ total: rows.length, at: 1, rows }).rows
    const ok = rows.filter((r) => r.cost > 0)
    assert.equal(actual.length, ok.length)
    for (const [metric, rank] of [
      ['pnl', 'rank'],
      ['roi', 'roiRank'],
    ]) {
      const scores = ok.map((r) => r[metric]).sort((a, b) => b - a)
      for (const r of actual) assert.equal(r[rank], scores.indexOf(r[metric]) + 1)
    }
  }
})
