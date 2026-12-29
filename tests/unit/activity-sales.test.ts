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
  const { a, plan, at } = prepare(t, 706, true, 30)
  const traces: ScanTrace[] = []
  const [sale] = await scan(a, undefined, undefined, undefined, [], traces)
  assert.equal(traces[0].inventoryConditions, 1)
  assert.equal(traces[0].inventoryPages, 1)
  assert.equal(traces[0].inventoryRows, 1)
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
