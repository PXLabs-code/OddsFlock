// Local transport only. These cases cannot establish a production fill.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { assertLedger, blankAccount, type Account, type Strategy } from '@/features/copy-trading/engine'
import { scan, type ScanTrace } from '@/features/copy-trading/execution'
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
  const calls: string[] = []
  const pagination = { next_cursor: null, has_more: false }
  t.mock.method(globalThis, 'fetch', async (raw: string | URL | Request) => {
    const { pathname, searchParams } = new URL(raw instanceof Request ? raw.url : raw)
    calls.push(pathname)
    if (pathname === '/v2/activity') return Response.json({ data: page, pagination })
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
              first_entry_at: at - 45,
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
  return { a, plan, at, calls }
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
