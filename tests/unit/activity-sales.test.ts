// Local transport only. These cases cannot establish a production fill.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { assertLedger, blankAccount, type Account, type Strategy } from '@/features/copy-trading/engine'
import { createScanBatch, scan, type ScanTrace } from '@/features/copy-trading/execution'
import { defaults, key } from '@/types/model'
import { addr, id } from './reconciliation-fixture'

function prepare(
  t: TestContext,
  index: number,
  held: boolean,
  remaining: number | null,
  earlierBuy = false,
  closed?: number | 'wrong-time' | 'incomplete',
) {
  const address = addr(index),
    at = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => at * 1000)
  const target = { address, name: 'Local', source: 'wallet' as const }
  const plan: Strategy = {
    activityVersion: 'public-activity-v1',
    target,
    since: at - 90,
    checked: at - 90,
    paused: false,
    rules: { ...defaults('wallet'), take: 0, stop: 0, limit: 500 },
    seen: [],
    bursts: {},
  }
  const a: Account = {
    ...blankAccount(),
    plans: [plan],
    capital: 1000e6,
    cash: held ? 980e6 : 1000e6,
    limit: 500e6,
  }
  if (held)
    a.lots.push({
      target: key(target),
      asset: '123',
      market: id(12),
      title: 'Test',
      outcome: 'Yes',
      shares: 40e6,
      cost: 20e6,
      bid: null,
      marked: at - 60,
    })
  assertLedger(a)
  const base = {
    proxy_wallet: address,
    type: 'TRADE',
    transaction_hash: id(35),
    condition_id: id(12),
    token_id: '123',
    size: 10,
    price: 0.5,
    side: 'SELL',
    timestamp: at - 30,
    title: 'Test',
    outcome: 'Yes',
  }
  const page = [base]
  if (earlierBuy) page.push({ ...base, timestamp: at - 40, transaction_hash: id(34), side: 'BUY' })
  const feed = { trades: page, all: page, firstAt: at - 45 }
  const confirmations: URLSearchParams[] = []
  const calls: string[] = []
  const pagination = { next_cursor: null, has_more: false }
  t.mock.method(globalThis, 'fetch', async (raw: string | URL | Request) => {
    const { pathname, searchParams } = new URL(raw instanceof Request ? raw.url : raw)
    calls.push(pathname)
    if (pathname === '/v2/activity') {
      if (searchParams.has('type')) return Response.json({ data: feed.trades, pagination })
      confirmations.push(searchParams)
      const from = Number(searchParams.get('start'))
      const through = Number(searchParams.get('end'))
      const data = feed.all.filter(({ timestamp }) => timestamp >= from && timestamp <= through)
      return Response.json({ data, pagination })
    }
    if (pathname === '/v2/positions') {
      assert.equal(searchParams.get('condition'), base.condition_id)
      if (searchParams.get('status') === 'CLOSED' && closed !== undefined) {
        return Response.json({
          data: [
            {
              proxy_wallet: address,
              condition_id: base.condition_id,
              token_id: '123',
              status: 'CLOSED',
              current_size: typeof closed === 'number' ? closed : 0,
              first_entry_at: feed.firstAt,
              last_event_at: base.timestamp + Number(closed === 'wrong-time'),
              total_size: 50,
              redeemable: false,
            },
          ],
          pagination: closed === 'incomplete' ? { has_more: true, next_cursor: 'another' } : pagination,
        })
      }
      return Response.json({
        data:
          remaining === null
            ? []
            : [
                {
                  proxy_wallet: address,
                  token_id: '123',
                  condition_id: base.condition_id,
                  status: 'OPEN',
                  current_size: remaining,
                },
              ],
        pagination,
      })
    }
    if (pathname === '/books')
      return Response.json([
        {
          asset_id: '123',
          timestamp: at,
          bids: [{ price: '0.5', size: '80' }],
          asks: [{ price: '0.6', size: '80' }],
        },
      ])
    throw Error('UNEXPECTED_URL')
  })
  return { a, plan, at, calls, feed, confirmations }
}
test('a public sale cannot liquidate paper shares by treating an unlisted balance as zero', async (t) => {
  const { a, plan, at } = prepare(t, 703, true, null)
  const traces: ScanTrace[] = []
  const entries = await scan(a, undefined, undefined, undefined, [], traces)
  assert.equal(entries.length, 0)
  assert.equal(a.lots[0].shares, 40e6)
  assert.equal(traces[0].reason, 'INVENTORY_UNOBSERVED')
  assert.equal(traces[0].inventoryComplete, true)
  assert.equal(traces[0].inventoryRows, 0)
  assert.equal(plan.checked, at - 90)
  assertLedger(a)
})
test('the same guard protects a buy that would precede a sale in this batch', async (t) => {
  const { a, plan, at } = prepare(t, 704, false, null, true)
  const traces: ScanTrace[] = []
  assert.equal((await scan(a, undefined, undefined, undefined, [], traces)).length, 0)
  assert.equal(traces[0].reason, 'INVENTORY_UNOBSERVED')
  assert.equal(plan.checked, at - 90)
  assert.equal(a.cash, a.capital)
})
test('an unheld public sale needs no denominator and leaves an explicit no-position receipt', async (t) => {
  const { a, plan, at } = prepare(t, 705, false, null)
  const traces: ScanTrace[] = []
  const entries = await scan(a, undefined, undefined, undefined, [], traces)
  assert.equal(entries.length, 0)
  assert.equal(plan.checked, at)
  assert.equal(traces[0].events[0].result, 'SALE_WITHOUT_HOLDING')
  assert.equal(a.cash, a.capital)
})
test('an explicitly visible remaining balance sizes the sale, and the quote supplies the execution price', async (t) => {
  const { a, plan, at, calls } = prepare(t, 706, true, 30, false, 0)
  const traces: ScanTrace[] = []
  const [sale] = await scan(a, undefined, undefined, undefined, [], traces)
  assert.equal(traces[0].inventoryConditions, 1)
  assert.equal(traces[0].inventoryPages, 1)
  assert.equal(traces[0].inventoryRows, 1)
  assert.equal(calls.filter((p) => p === '/v2/positions').length, 1)
  assert.equal(traces[0].closedInventory, undefined)
  assert.equal(sale.sourceShares, 10e6)
  assert.equal(sale.eligibleShares, 40e6)
  assert.equal(sale.sourceBefore, 40e6)
  assert.equal(sale.shares, 10e6)
  assert.equal(a.lots[0].shares, 30e6)
  assert.equal(a.cash, 985e6)
  assert.equal(traces[0].events[0].result, 'FOLLOW_SELL')
  assert.equal(plan.checked, at)
  assertLedger(a)
})

for (const [i, remaining, sold] of [
  [707, 0, 40e6],
  [708, 30, 10e6],
  [709, 0.000001, 39999996],
] as const) {
  test(
    'an explicitly closed position with ' + remaining + ' shares binds the final sale to the ledger',
    async (t) => {
      const { a, plan, at, calls } = prepare(t, i, true, null, false, remaining)
      const traces: ScanTrace[] = []
      const [sale] = await scan(a, undefined, undefined, undefined, [], traces)
      assert.equal(calls.filter((p) => p === '/v2/positions').length, 2)
      assert.deepEqual(traces[0].closedInventory, {
        startedAt: at,
        finishedAt: at,
        requested: 1,
        candidates: 1,
        matched: 1,
        status: 'COMPLETE',
        http: null,
      })
      assert.deepEqual(traces[0].events[0].inventoryProof, {
        kind: 'CLOSED_POSITION',
        remaining: remaining * 1e6,
        firstAt: at - 45,
        lastAt: at - 30,
        sourceBefore: 10e6 + remaining * 1e6,
        sourceShares: 10e6,
      })
      assert.equal(sale.sourceBefore, 10e6 + remaining * 1e6)
      assert.equal(sale.shares, sold)
      assert.equal(a.lots[0]?.shares ?? 0, 40e6 - sold)
      assert.equal(traces[0].events[0].result, 'FOLLOW_SELL')
      assert.equal(plan.checked, at)
      assertLedger(a)
    },
  )
}
for (const testCase of ['wrong-time', 'incomplete', -1] as const) {
  test('closed inventory with ' + testCase + ' does not advance the cursor or sell', async (t) => {
    const { a, plan, at } = prepare(t, 710, true, null, false, testCase)
    const traces: ScanTrace[] = []
    assert.equal((await scan(a, undefined, undefined, undefined, [], traces)).length, 0)
    assert.equal(traces[0].closedInventory?.matched, 0)
    assert.equal(
      traces[0].closedInventory?.status,
      testCase === 'wrong-time' ? 'COMPLETE' : testCase === 'incomplete' ? 'INCOMPLETE' : 'INVALID',
    )
    assert.equal(traces[0].reason, 'INVENTORY_UNOBSERVED')
    assert.equal(a.lots[0].shares, 40e6)
    assert.equal(plan.checked, at - 90)
    assertLedger(a)
  })
}

// The complete wallet activity is an independent read. Changes to it must
// never rewrite the three candidate sales from the TRADE-only endpoint.
function series(t: TestContext, wallet: number, residual = 0.01) {
  const f = prepare(t, wallet, true, null, false, residual)
  const { feed, at } = f
  const base = feed.trades[0]
  const first = { ...base, timestamp: at - 59, transaction_hash: id(33), size: 27 }
  const middle = { ...base, timestamp: at - 50, transaction_hash: id(34), size: 3 }
  const last = { ...base, size: 8.04 }
  feed.trades = [last, middle, first]
  feed.all = structuredClone(feed.trades)
  feed.firstAt = at - 75
  return { ...f, first, middle, last }
}

test('a complete sale series uses the explicit residual to reduce the actual eligible lot in order', async (t) => {
  const { a, plan, at, calls, feed, confirmations, first, middle, last } = series(t, 720)
  // A trade for a different token cannot change this token's denominator.
  feed.all.splice(1, 0, {
    ...middle,
    token_id: '124',
    transaction_hash: id(36),
    timestamp: at - 36,
    side: 'BUY',
  })
  const traces: ScanTrace[] = []
  const entries = await scan(a, undefined, undefined, undefined, [], traces, createScanBatch())
  assert.equal(entries.length, 3)
  assert.equal(plan.checked, at)
  assert.equal(traces[0].status, 'SCANNED')
  assert.equal(traces[0].followFills, 3)
  assert.equal(traces[0].ledgerRows, 3)
  assert.equal(traces[0].inventoryComplete, true)
  assert.equal(traces[0].inventoryRows, 0)
  assert.equal(traces[0].closedInventory?.matched, 1)
  const range = confirmations.find((p) => p.get('start') === String(first.timestamp))
  assert.ok(range)
  assert.equal(range.get('end'), String(last.timestamp))
  assert.equal(range.get('user'), plan.target.address)
  assert.equal(range.get('exclude_deposits_withdrawals'), 'false')
  assert.equal(range.has('condition'), false)
  const closed = { remaining: 10_000, firstAt: feed.firstAt, lastAt: last.timestamp }
  assert.deepEqual(
    traces[0].events.map((e) => e.inventoryProof),
    [
      {
        kind: 'CLOSED_SERIES',
        ...closed,
        sourceShares: 27_000_000,
        sourceBefore: 38_050_000,
        laterCount: 2,
        soldLater: 11_040_000,
      },
      {
        kind: 'CLOSED_SERIES',
        ...closed,
        sourceShares: 3_000_000,
        sourceBefore: 11_050_000,
        laterCount: 1,
        soldLater: 8_040_000,
      },
      { kind: 'CLOSED_POSITION', ...closed, sourceShares: 8_040_000, sourceBefore: 8_050_000 },
    ],
  )
  assert.ok(traces[0].events.every((e) => e.result === 'FOLLOW_SELL'))
  assert.equal(new Set(traces[0].events.map((e) => e.sourceRef)).size, 3)
  // Each request is floor(eligible * sold / before) in microshares.
  assert.deepEqual(
    entries.map((e) => [
      e.sourceAt,
      e.sourceShares,
      e.sourceBefore,
      e.eligibleShares,
      e.shares,
      e.remaining,
      e.cashAfter,
    ]),
    [
      [first.timestamp, 27_000_000, 38_050_000, 40_000_000, 28_383_705, 11_616_295, 994_191_852],
      [middle.timestamp, 3_000_000, 11_050_000, 11_616_295, 3_153_745, 8_462_550, 995_768_724],
      [last.timestamp, 8_040_000, 8_050_000, 8_462_550, 8_452_037, 10_513, 999_994_742],
    ],
  )
  assert.equal(a.lots[0].shares, 10_513)
  assert.equal(a.lots[0].cost, 5_257)
  assert.equal(a.realized, -1)
  assertLedger(a)

  const replay: ScanTrace[] = []
  const seen = structuredClone(plan.seen)
  const repeated = await scan(a, undefined, undefined, undefined, [], replay, createScanBatch())
  assert.deepEqual(repeated, [])
  assert.equal(replay[0].replayedRows, 3)
  assert.equal(replay[0].followFills, 0)
  assert.equal(replay[0].closedInventory, undefined)
  assert.deepEqual(plan.seen, seen)
  assert.equal(a.cash, 999_994_742)
  assert.equal(a.lots[0].shares, 10_513)
  assert.equal(calls.filter((path) => path === '/v2/positions').length, 2)
  assert.ok(calls.every((path) => ['/books', '/v2/activity', '/v2/positions'].includes(path)))
  assertLedger(a)
})

test('exactly twelve sales over 300 seconds remain auditable without a shared batch', async (t) => {
  const { a, plan, feed, at, first, last } = series(t, 740)
  plan.since = plan.checked = at - 400
  feed.firstAt = at - 350
  for (let j = 0; j < 9; j++)
    feed.trades.push({
      ...first,
      size: 1,
      timestamp: at - 90 - j * 30,
      transaction_hash: id(51 + j),
    })
  feed.all = structuredClone(feed.trades)
  const traces: ScanTrace[] = []
  const entries = await scan(a, undefined, undefined, undefined, [], traces)
  assert.equal(entries.length, 12)
  assert.equal(traces[0].truncated, false)
  assert.equal(traces[0].followFills, 12)
  assert.deepEqual(traces[0].events[0].inventoryProof, {
    kind: 'CLOSED_SERIES',
    firstAt: feed.firstAt,
    lastAt: last.timestamp,
    sourceShares: 1_000_000,
    sourceBefore: 47_050_000,
    laterCount: 11,
    soldLater: 46_040_000,
    remaining: 10_000,
  })
  assert.equal(traces[0].events.at(-1)?.inventoryProof?.kind, 'CLOSED_POSITION')
  assert.equal(plan.checked, at)
  assertLedger(a)
})

const brokenSeries = [
  'omitted middle sale',
  'extra same-token trade',
  'intervening split',
  'same-second sales',
  'repeated transaction hash',
  'late first sale',
  'late first entry',
  'unsafe cumulative balance',
  'over 12 sales',
  'over 300 seconds',
] as const
for (const [i, defect] of brokenSeries.entries()) {
  test('closed sale series preserves the original checkpoint and lot with ' + defect, async (t) => {
    // The last two denominators fit independently, but adding 27 more shares
    // to this residual would exceed safe integer microshares.
    const residual = defect === 'unsafe cumulative balance' ? 9_007_199_220 : 0.01
    const { a, plan, feed, at, first, middle } = series(t, 721 + i, residual)
    if (defect === 'omitted middle sale') feed.all.splice(1, 1)
    if (defect === 'extra same-token trade' || defect === 'intervening split')
      feed.all.splice(1, 0, {
        ...middle,
        timestamp: at - 36,
        type: defect === 'intervening split' ? 'SPLIT' : 'TRADE',
        transaction_hash: id(36),
      })
    if (defect === 'same-second sales') first.timestamp = feed.all[2].timestamp = middle.timestamp
    if (defect === 'repeated transaction hash')
      first.transaction_hash = feed.all[2].transaction_hash = middle.transaction_hash
    if (defect === 'late first sale') plan.checked = first.timestamp
    if (defect === 'late first entry') feed.firstAt = first.timestamp
    if (defect === 'over 12 sales') {
      for (let j = 1; j <= 10; j++)
        feed.trades.push({ ...first, timestamp: first.timestamp - j, transaction_hash: id(40 + j) })
      feed.all = structuredClone(feed.trades)
    }
    if (defect === 'over 300 seconds') {
      plan.since = plan.checked = at - 400
      feed.firstAt = at - 350
      first.timestamp = feed.all[2].timestamp = at - 331
    }
    const before = plan.checked
    const traces: ScanTrace[] = []
    const entries = await scan(a, undefined, undefined, undefined, [], traces, createScanBatch())
    assert.deepEqual(entries, [])
    assert.equal(traces[0].reason, 'INVENTORY_UNOBSERVED')
    assert.equal(traces[0].followFills, 0)
    assert.equal(traces[0].checkedAfter, before)
    assert.equal(plan.checked, before)
    assert.deepEqual(plan.seen, [])
    assert.equal(a.lots[0].shares, 40e6)
    assert.equal(a.cash, 980e6)
    assertLedger(a)
  })
}
