import test from 'node:test'
import assert from 'node:assert/strict'
import { unit } from '../../src/types/model.ts'
import { applyScan } from '../../src/features/copy-trading/engine.ts'
import { absorb, simulateBook } from '../../src/features/copy-trading/simulation.ts'
import { scan } from '../../src/features/copy-trading/execution.ts'
import {
  account,
  activity,
  depth,
  fill,
  hash,
  intercept,
  lot,
  page,
  rules,
  strategy,
  target,
} from './fixtures.mjs'

const now = () => Math.floor(Date.now() / 1000)
function agentFeed(t, plan, records, inventory = 0) {
  plan.target.source = 'agent'
  intercept(t, (url) => {
    if (url.hostname === 'subgraph.autonolas.tech')
      return {
        data: {
          bets: records().map((f) => ({
            id: f.hash + '_1',
            bettorId: plan.target.address,
            questionId: f.condition,
            blockTimestamp: String(f.at),
            amount: String(f.amount),
            shares: String(f.size),
            isBuy: f.side === 'BUY',
            outcomeIndex: '0',
            transactionHash: f.hash,
            question: { metadata: { title: 'Test' }, resolution: null },
          })),
        },
      }
    if (url.hostname === 'gamma-api.polymarket.com')
      return [
        {
          clobTokenIds: '["1","2"]',
          conditionId: hash(1),
          outcomePrices: '["0.5","0.5"]',
          closed: false,
        },
      ]
    if (url.hostname === 'clob.polymarket.com') return [depth()]
    if (url.pathname === '/v2/positions')
      return page([{ proxy_wallet: plan.target.address, token_id: '1', current_size: inventory }])
  })
}

test('T1: a fill that disappears for one scan must not be copied twice when it returns', async (t) => {
  const start = now()
  let time = start
  t.mock.method(Date, 'now', () => time * 1000)
  const plan = strategy(111, start - 50)
  plan.rules = { ...rules, mode: 'ratio', value: 100, cap: 50 }
  const a = account(plan)
  const trade = fill(start)
  let visible = true
  agentFeed(t, plan, () => (visible ? [trade] : []))
  assert.equal((await scan(a)).length, 1)
  assert.equal(a.cash, 990 * unit)
  visible = false
  time += 60
  assert.equal((await scan(a)).length, 0)
  visible = true
  time += 60
  const replay = await scan(a)
  assert.equal(
    a.cash,
    990 * unit,
    'Repeated debit: ' + replay.length + ' duplicate execution, balance ' + a.cash / unit,
  )
})

test('T2: a delayed sale must account for a later buy already in the overlap', async (t) => {
  const at = now()
  const p = strategy(112, at - 180)
  const laterBuy = fill(at - 10)
  const earlierSale = fill(at - 20, 'SELL')
  agentFeed(t, p, () => [laterBuy, earlierSale], 100)
  p.checked = at - 5
  p.seen = [laterBuy.hash + '_1']
  const a = account(p)
  a.lots.push(lot(p, '1', 100))
  a.cash -= a.lots[0].cost
  a.limit = a.lots[0].cost // The later buy was seen and skipped at the market limit.
  // The source went 100 -> 80 -> 100. With the later buy already seen, the
  // newly discovered sale has a denominator of 100, never 120.
  const entries = await scan(a)
  assert.equal(entries.length, 1)
  assert.equal(a.lots[0].shares, 80 * unit)
})

test('T3: an outage after a final payout must not reverse it or remove a later funded trade', () => {
  const book = {
    target: target(),
    started: 10,
    updated: 10,
    since: 10,
    paused: false,
    fills: [],
    rules: { ...rules, capital: 25, value: 25, cap: 25 },
  }
  const win = { ...fill(20), payout: unit, mark: unit }
  const paid = absorb(book, [win], 30)
  const next = fill(40, 'BUY', '2')
  const before = absorb(paid, [next, win], 45)
  const after = absorb(before, [next, { ...win, payout: null, mark: null }], 60)
  const original = simulateBook(before)
  assert.equal(original.cash, 25 * unit)
  assert.equal(original.realized, 25 * unit)
  const actual = simulateBook(after)
  assert.deepEqual(
    [actual.cash, actual.realized, actual.settlements.length, actual.entries[0].skip ?? null],
    [original.cash, original.realized, 1, null],
  )
})

test('T4: closing a single position must not set a missing-book warning on unrelated plans', async (t) => {
  const p = strategy(113),
    other = strategy(114)
  const a = account(p, other)
  a.lots.push(lot(p), lot(other, '2'))
  a.cash -= 50 * unit
  intercept(t, () => [depth()])
  const log = await scan(a, a.lots[0])
  assert.equal(log[0].action, '手动平仓')
  assert.equal(a.lots.length, 1)
  assert.equal(other.warning, undefined)
})

test('T5: six-hour-old depth must not trigger a current stop loss', async (t) => {
  const p = strategy(115)
  p.rules.stop = 15
  p.paused = true
  const a = account(p)
  a.lots.push(lot(p))
  a.cash -= 25 * unit
  intercept(t, () => [{ ...depth(), timestamp: String(Date.now() - 6 * 3600000) }])
  const log = await scan(a)
  assert.equal(a.lots.length, 1, 'Stale quote triggered ' + log[0]?.action + ', PnL ' + a.realized / unit)
})

test('T6: an incomplete source page must not commit a partial buy or advance the checkpoint', async (t) => {
  const start = now() - 200
  const p = strategy(117, start)
  const a = account(p)
  intercept(t, () => page([activity(p.target.address, start + 5)], 'repeat'))
  const log = await scan(a)
  assert.deepEqual(log, [])
  assert.equal(p.checked, start)
  assert.match(p.warning, /成交过密/)
  assert.equal(a.cash, a.capital)
})

test('T7: no depth response, retry, and repeated scans debit exactly one buy', async (t) => {
  const start = now() - 200
  const p = strategy(118, start)
  const a = account(p)
  let ready = false
  intercept(t, (url) => {
    if (url.pathname === '/v2/activity') return page([activity(p.target.address, start + 150)])
    if (url.hostname === 'clob.polymarket.com')
      return ready ? [depth()] : new Response(null, { status: 503 })
    return []
  })
  assert.deepEqual(await scan(a), [])
  assert.equal(p.checked, start)
  assert.equal(a.cash, a.capital)
  ready = true
  assert.equal((await scan(a)).length, 1)
  assert.equal(a.cash, a.capital - 25 * unit)
  assert.equal((await scan(a)).length, 0)
  assert.equal(a.lots[0].shares, 50 * unit)
})

test('T8: allocated market depth must be shared across sources, including partial exits', () => {
  const p = strategy(119),
    other = strategy(120)
  const a = account(p, other)
  const book = (side) =>
    new Map([
      [
        '1',
        {
          bids: [{ size: 60 * unit, price: 400000 }],
          asks: [{ size: 60 * unit, price: 500000 }],
          payout: side,
        },
      ],
    ])
  applyScan(
    a,
    [p, other].map((plan) => ({ plan, fill: fill(10) })),
    book(null),
    20,
  )
  assert.deepEqual(
    a.lots.map((x) => x.shares),
    [50 * unit, 10 * unit],
  )
  assert.equal(a.cash, 970 * unit)
  p.rules.stop = other.rules.stop = 10
  const sale = book(null)
  sale.get('1').bids[0].size = 55 * unit
  applyScan(a, [], sale, 30)
  assert.deepEqual(
    a.lots.map((x) => x.shares),
    [5 * unit],
  )
  assert.equal(a.realized, -5500000)
  applyScan(a, [], book(unit), 40)
  assert.equal(a.cash, 997 * unit)
  assert.equal(a.realized, -3 * unit)
})

test('T9: a thin best bid can trigger take-profit even though actual proceeds imply a loss', () => {
  const p = strategy(121)
  p.rules.take = 15
  const a = account(p)
  a.lots.push(lot(p, '1', 100))
  a.cash -= 50 * unit
  const q = {
    bids: [
      { price: 600000, size: unit },
      { price: 200000, size: 99 * unit },
    ],
    asks: [],
    payout: null,
  }
  const log = applyScan(a, [], new Map([['1', q]]), 60)
  // This is the documented top-of-book trigger. The lower depth is actually consumed.
  assert.equal(log[0].action, '止盈')
  assert.equal(log[0].amount, 20400000)
  assert.equal(a.realized, -29600000)
  assert.equal(a.cash, 970400000)
  assert.equal(a.lots.length, 0)
})

test('T10: all sources and outcome tokens share the market cost cap, even after a reduction', () => {
  const a = strategy(122)
  const b = strategy(123)
  const paper = account(a, b)
  paper.limit = 30 * unit
  const books = () =>
    new Map(
      ['1', '2', '3'].map((id) => [
        id,
        {
          asks: [{ size: 1000 * unit, price: 500000 }],
          bids: [{ size: 1000 * unit, price: 400000 }],
          payout: null,
        },
      ]),
    )
  const buy = (plan, at, id) => ({ plan, fill: { ...fill(at, 'BUY', id), condition: hash(1) } })
  applyScan(paper, [buy(a, 10, '1'), buy(b, 12, '2')], books(), 15)
  assert.deepEqual(
    paper.lots.map((v) => v.cost),
    [25e6, 5e6],
  )
  paper.limit = 15e6
  const log = applyScan(paper, [buy(b, 120, '2')], books(), 125)
  assert.equal(log[0].action, '跳过 · 市场投入上限')
  assert.deepEqual(
    paper.lots.map((v) => v.cost),
    [25e6, 5e6],
  )
  applyScan(paper, [{ plan: b, fill: fill(200, 'BUY', '3') }], books(), 205)
  assert.deepEqual(
    paper.lots.map((v) => v.cost),
    [25e6, 5e6, 15e6],
  )
  assert.equal(paper.cash, 955e6)
})

test('T11: a split buy cannot breach the configured ratio cap within 90s, 91s is a separate burst', () => {
  const plan = strategy(124)
  plan.rules = { ...rules, mode: 'ratio', value: 50, cap: 6 }
  const a = account(plan)
  const quotes = new Map([['1', { asks: [{ price: 500000, size: 200 * unit }], bids: [], payout: null }]])
  const log = applyScan(
    a,
    [10, 100, 190, 281].map((at) => ({ plan, fill: fill(at) })),
    quotes,
    282,
  )
  assert.deepEqual(
    log.map((x) => x.amount),
    [5e6, 1e6, 5e6],
  )
  assert.equal(a.cash, 989e6)
  assert.equal(a.lots[0].shares, 22e6)
  assert.equal(a.lots[0].bid, null)
})

test('T15: late buys share the earlier group and its cap after a newer group traded', () => {
  for (const mode of ['ratio', 'fixed']) {
    const p = strategy(170)
    p.rules = { ...rules, mode, value: mode === 'fixed' ? 25 : 50, cap: mode === 'fixed' ? 25 : 6 }
    const a = account(p)
    const quote = () =>
      new Map([['1', { asks: [{ price: 500000, size: 300e6 }], bids: [], payout: null }]])
    const run = (t) => applyScan(a, [{ plan: p, fill: fill(t) }], quote(), 300)
    run(100)
    run(250)
    const held = run(145)
    assert.equal(held.length, mode === 'fixed' ? 0 : 1)
    assert.equal(held[0]?.amount ?? 0, mode === 'fixed' ? 0 : 1e6)
    assert.equal(1000e6 - a.cash, mode === 'fixed' ? 50e6 : 11e6)
    // An observed sale separates future buys, including another trade in
    // the same second, but cannot move an earlier print to this next group.
    applyScan(a, [{ plan: p, fill: fill(260, 'SELL'), before: 200e6 }], quote(), 301)
    assert.equal(run(260).length, 1)
    assert.equal(run(146).length, 0)
  }
})
test('T16: stale, future, crossed, duplicate and backwards books never trigger risk sales', async (t) => {
  const at = now()
  t.mock.method(Date, 'now', () => at * 1000)
  let books = []
  intercept(t, (url) => (url.host === 'clob.polymarket.com' ? books : []))
  for (const rows of [
    [{ ...depth(), timestamp: undefined }],
    [{ ...depth(), timestamp: [String(at)] }],
    [{ ...depth(), timestamp: at - 121 }],
    [{ ...depth(), timestamp: String(at + 16) }],
    [{ ...depth(), timestamp: String(at - 10) }],
    [{ ...depth(), asks: [{ price: '0.3', size: '100' }] }],
    [depth(), depth()],
  ]) {
    books = rows
    const p = strategy(175)
    p.paused = true
    p.rules.stop = 10
    const a = account(p)
    a.lots.push({ ...lot(p), marked: at - 5 })
    a.cash -= 25e6
    const result = await scan(a)
    assert.deepEqual(result, [])
    assert.equal(a.lots[0].bid, null)
    assert.equal(a.cash, 975e6)
    assert.equal(a.realized, 0)
    assert.ok(p.warning)
  }
})
test('T17: an unconfirmed book, duplicate price or non-decimal price cannot produce a fill', async (t) => {
  let bids
  intercept(t, () => [{ ...depth(), bids }])
  const p = strategy(177)
  p.paused = true
  const a = account(p)
  a.lots.push(lot(p))
  a.cash -= 25e6
  const original = structuredClone(a)
  for (const rows of [
    [{ price: '0x1', size: '1' }],
    [
      { price: '0.3', size: '5' },
      { price: '0.30', size: '5' },
    ],
    [{ price: '1.1', size: '50' }],
    [{ price: '0.1', size: '9.0000009' }],
  ]) {
    bids = rows
    await assert.rejects(() => scan(a, a.lots[0]), /BOOK_LEVEL/)
    assert.deepEqual(a, original)
  }
})
test('T18: final payouts require a complete distribution and unambiguous token mapping', async () => {
  const { marks } = await import('../../src/services/markets/sources.ts')
  const item = {
    clobTokenIds: '["1","2"]',
    outcomePrices: '["1","0"]',
    closed: true,
    umaResolutionStatus: 'resolved',
  }
  for (const prices of [
    ['1', '1'],
    ['1', 'bad'],
    ['0.25', '0.25'],
    ['1', '0.0000001'],
    ['0', '0'],
  ]) {
    const q = marks([{ ...item, outcomePrices: JSON.stringify(prices) }], ['1'])
    assert.equal(q.get('1')?.payout, null)
  }
  assert.equal(marks([{ ...item, clobTokenIds: '["1","1"]' }], ['1']).size, 0)
  assert.equal(marks([item, { ...item, outcomePrices: '["0","1"]' }], ['1']).size, 0)
  assert.equal(marks([{ ...item, outcomePrices: '[["1"],"0"]' }], ['1']).size, 0)
  assert.equal(marks([{ ...item, outcomePrices: '["0.5","0.5"]' }], ['1']).get('1')?.payout, 500000)
})
test('T19: ratio simulation logs both source amounts, executed size, basis and exact cash', async (t) => {
  const p = strategy(179, now() - 90)
  p.rules = { ...rules, mode: 'ratio', value: 50, cap: 10 }
  const a = account(p)
  intercept(t, (url) => {
    if (url.pathname === '/v2/activity')
      return page([{ ...activity(p.target.address, p.since + 2), usdc_size: 10.21 }])
    if (url.host === 'clob.polymarket.com') return [depth()]
  })
  const logs = await scan(a)
  assert.equal(logs.length, 1)
  const r = logs[0]
  assert.deepEqual(
    [r.sourceAmount, r.reportedAmount, r.amount, r.shares, r.basis, r.cashAfter],
    [10e6, 10.21e6, 5e6, 10e6, 5e6, 995e6],
  )
  assert.equal(r.rule.value, 50)
  assert.ok(r.sourceAt && r.sourceId && r.quoteAt)
})

test('T20: the second strategy only triggers on remaining depth after the first consumes the best bid', () => {
  for (const nextPrice of [null, 400000, 650000]) {
    const left = strategy(220),
      right = strategy(221)
    left.rules.take = right.rules.take = 20
    const a = account(left, right)
    a.lots = [lot(left), lot(right)]
    a.cash -= 50e6
    const bids = [{ size: 50e6, price: 700000 }]
    if (nextPrice !== null) bids.push({ size: 50e6, price: nextPrice })
    const log = applyScan(a, [], new Map([['1', { bids, asks: [], payout: null }]]), 200)
    assert.equal(log[0].amount, 35e6)
    assert.equal(log[0].action, '止盈')
    if (nextPrice === 650000) {
      assert.equal(log.length, 2)
      assert.equal(log[1].amount, 32.5e6)
      assert.equal(a.lots.length, 0)
      assert.equal(a.realized, 17.5e6)
    } else {
      assert.equal(log.length, 1)
      assert.equal(a.lots[0].bid, nextPrice)
      assert.equal(a.cash, 985e6)
      assert.equal(a.realized, 10e6)
      assert.equal(a.lots[0].shares, 50e6)
    }
  }
})

test('T21: conflicting market attribution cannot bypass the market limit and final trades never reopen a position', () => {
  const p = strategy(222)
  const a = account(p)
  a.lots.push(lot(p))
  a.cash -= 25e6
  a.limit = 25e6
  const q = () =>
    new Map([
      ['1', { bids: [{ price: 4e5, size: 80e6 }], asks: [{ price: 5e5, size: 80e6 }], payout: null }],
    ])
  const log = applyScan(a, [{ plan: p, fill: { ...fill(100), condition: hash(2) } }], q(), 101)
  assert.equal(log[0].action, '跳过 · 市场标识不一致')
  a.limit = 1000e6
  for (const payout of [1e6, 0])
    assert.deepEqual(applyScan(a, [{ plan: p, fill: { ...fill(200), payout } }], q(), 201), [])
  assert.equal(a.lots[0].shares, 50e6)
  assert.equal(a.cash, 975e6)
})

test('T22: canonical Agent identities, verified Gamma fallback and conflicting final outcomes', async (t) => {
  const { agentPage, agentTrades } = await import('../../src/services/markets/sources.ts')
  const who = target(223).address
  const tx = hash(0xabcdef)
  const at = now() - 60
  const trade = {
    id: tx.toUpperCase() + '_1',
    transactionHash: tx,
    bettorId: who,
    questionId: hash(987),
    blockTimestamp: String(at),
    amount: '10000000',
    shares: '20000000',
    isBuy: true,
    outcomeIndex: '0',
    question: { metadata: { title: 'Sample' }, resolution: null },
  }
  const raw = () => ({ data: { bets: [trade] } })
  const f = agentTrades(raw(), who, at, 0).rows[0]
  assert.equal(f.id, tx + '_1')
  assert.throws(() => agentTrades({ data: { bets: [trade, { ...trade, id: tx + '_1' }] } }, who, at, 0))
  intercept(t, (url) => {
    if (url.host === 'subgraph.autonolas.tech') return raw()
    if (url.host === 'gamma-api.polymarket.com')
      return [
        {
          clobTokenIds: '["11","12"]',
          conditionId: hash(987),
          closed: true,
          outcomePrices: '["1","0"]',
          umaResolutionStatus: 'resolved',
        },
      ]
  })
  assert.equal((await agentPage(who, at + 1 + ':0')).rows[0].payout, 1e6)
  trade.question.resolution = { winningIndex: '1' }
  await assert.rejects(() => agentPage(who, at + 2 + ':0'), /BAD_POLYMARKET_RESPONSE/)
})
