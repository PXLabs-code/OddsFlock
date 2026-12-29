import { test } from 'node:test'
import assert from 'node:assert/strict'
import { account, addr, begin, end, id, micro, str } from './reconciliation-fixture'
import { orderFixture } from './reconciliation-orders'
import { buildTape, localTrades, tapeAfter, validTape } from '@/features/reconciliation/signals'
import { defaults } from '@/types/model'
import { absorb, simulateBook, type Book } from '@/features/copy-trading/simulation'
import { blankAccount, type Strategy } from '@/features/copy-trading/engine'
import { scan } from '@/features/copy-trading/execution'
import { type Database } from '@/database/store'
import { fingerprint } from '@/features/leaderboard/integrity'
import { type Stored } from '@/features/reconciliation/publications'

const wallet = addr(1)
const target = { address: wallet, source: 'wallet' as const, name: 'Fixture' }
const rules = { ...defaults('wallet'), stop: 0, take: 0, limit: 500 }

test('only matched orders qualify. Position gifts, cash, rebates, conversions and redemption never emit an order', () => {
  const x = account()
  x.entry('DEPOSIT', { pUSD: 1000 })
  x.entry('BUY', { pUSD: -100, 1: 200 })
  x.entry(
    'POSITION_IN',
    { 1: 100 },
    {
      counterparty: addr(7),
      transfer: {
        classification: 'external',
        fairValue: str(50),
        fairAt: begin + 3,
        fairEvidence: 'fixture-value',
      },
    },
  )
  x.entry('MAKER_REBATE', { pUSD: 5 })
  x.entry('SPLIT', { pUSD: -100, 2: 100, 3: 100 })
  x.entry('MERGE', { pUSD: 100, 2: -100, 3: -100 })
  x.entry('CONTRACT_MIGRATION', { 1: -100, 4: 100 })
  x.entry('SELL', { 1: -100, pUSD: 60 })
  x.settle('4', 1, 1, 9)
  x.entry('REDEEM', { 4: -100, pUSD: 100 }, {}, 10)
  x.mark('1', '0.5')
  const r = x.amount(65)
  const frame = buildTape(x.a, r, id(7).slice(2), end + 100)
  assert.deepEqual(
    frame.body.rows.map((f) => [f.side, f.sourceBefore]),
    [
      ['BUY', undefined],
      ['SELL', 200e6],
    ],
  )
  assert.equal(tapeAfter(frame, wallet, begin + 3, begin + 3, end + 110).length, 1)
  assert.equal(tapeAfter(frame, wallet, begin, end, end + 110).length, 0)
  assert.throws(() => tapeAfter(frame, addr(2), begin, begin, end + 110), /PENDING/)
  assert.throws(() => tapeAfter(frame, wallet, begin, begin, end + 120), /PENDING/)
  assert.throws(() => tapeAfter(frame, wallet, begin - 2, begin - 1, end + 110), /PENDING/)
  assert.throws(() => localTrades(frame, wallet, begin, begin, end + 110), /PENDING/)
  const forged = structuredClone(frame)
  forged.body.rows.push(forged.body.rows[0])
  assert.equal(validTape(forged), false)
  const wrongPrice = structuredClone(frame)
  wrongPrice.body.rows[0].price++
  assert.equal(validTape(wrongPrice), false)
  const wrongSource = structuredClone(frame)
  wrongSource.body.rows[0].sourceBefore = 7777
  assert.equal(validTape(wrongSource), false)
  x.a.receipts[1].orders = []
  const e = x.a.receipts[1].entries[0]
  delete e.orderLog
  e.aggregate = true
  assert.throws(() => buildTape(x.a, x.report(), id(7).slice(2), end + 100), /ORDER_EVIDENCE/)
})
test('local paper trades use own granted capital, pre-sale denominator and a single shared depth tick', () => {
  const x = account({ pUSD: 1000 })
  x.entry('BUY', { 1: 100, pUSD: -10 })
  x.entry('BUY', { 1: 100, pUSD: -10 }, {}, 1)
  x.entry('SELL', { 1: -50, pUSD: 20 })
  x.mark('1', '0.4')
  const r = x.amount(60)
  const frame = buildTape(
    x.a,
    r,
    id(7).slice(2),
    end + 100,
    new Map([
      [
        '1',
        {
          observedAt: end + 100,
          asks: [{ price: 500000, size: 50000000 }],
          bids: [{ price: 400000, size: 50000000 }],
          payout: null,
        },
      ],
    ]),
  )
  const book: Book = {
    target,
    rules,
    signalVersion: 'orders-v1',
    updated: begin,
    since: begin,
    started: begin,
    fills: [],
    paused: false,
  }
  const { rows, at, quotes } = localTrades(frame, wallet, begin, begin, end + 101)
  const saved = absorb(book, rows, at, quotes)
  const result = simulateBook(saved)
  assert.equal(result.entries.length, 3)
  assert.equal(result.entries[1].skip, '盘口深度不足')
  assert.equal(result.entries[2].fill.price, 100000)
  assert.equal(result.entries[2].fill.execution?.price, 500000)
  assert.equal(result.positions[0].size, 37500000)
  assert.equal(result.cash, 980e6)
  assert.equal(result.realized, -1250000)
  assert.deepEqual(simulateBook(absorb(saved, rows, at, quotes)), result)
  assert.equal(book.fills.length, 0)
})
test('failure, corrupted or replayed tape cannot advance a plan or spend funds; an owned lot still settles', async (t) => {
  t.mock.method(Date, 'now', () => end * 1000)
  let settled = false,
    calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const host = new URL(url).hostname
    assert.ok(['clob.polymarket.com', 'gamma-api.polymarket.com'].includes(host))
    calls++
    if (host === 'gamma-api.polymarket.com')
      return Response.json([
        {
          clobTokenIds: '["1","2"]',
          outcomePrices: '["1","0"]',
          closed: true,
          umaResolutionStatus: 'resolved',
        },
      ])
    return Response.json(
      settled
        ? []
        : [
            {
              asset_id: '1',
              timestamp: String(end * 1000),
              asks: [{ price: '0.5', size: '100' }],
              bids: [{ price: '0.4', size: '200' }],
            },
          ],
    )
  })
  const plan: Strategy = {
    target,
    rules,
    since: begin,
    checked: begin,
    signalVersion: 'orders-v1',
    paused: false,
    bursts: {},
    seen: [],
  }
  const a = { ...blankAccount(), capital: 1e9, cash: 1e9, limit: 500e6, plans: [plan] }
  await scan(a)
  assert.equal(plan.checked, begin)
  assert.equal(a.cash, 1e9)
  assert.match(plan.warning!, /已核验/)
  assert.equal(calls, 0)
  const frame = orderFixture(wallet, end)
  const stored: Stored = {
    stream: frame.stream,
    generation: frame.generation,
    cutoff: frame.cutoff,
    expires: frame.expires,
    payload: JSON.stringify(frame),
    digest: '0'.repeat(64),
    revoked: null,
  }
  const db = {
    prepare: () => ({ bind: () => ({ all: async () => ({ results: [stored] }) }) }),
  } as unknown as Database
  assert.deepEqual(await scan(a, undefined, undefined, db), [])
  assert.equal(a.cash, 1e9)
  stored.digest = await fingerprint(frame)
  const result = await scan(a, undefined, undefined, db)
  assert.equal(result.length, 1)
  assert.equal(a.cash, Number(micro(975)))
  assert.equal(result[0].price, 500000)
  assert.equal(plan.checked, end)
  assert.equal((await scan(a, undefined, undefined, db)).length, 0)
  assert.equal(a.cash, 975e6)
  stored.revoked = end
  settled = true
  assert.equal((await scan(a, undefined, undefined, db))[0].action, '结算')
  assert.equal(a.cash, 1025e6)
  assert.equal(a.lots.length, 0)
})
