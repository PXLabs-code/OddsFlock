import test from 'node:test'
import assert from 'node:assert/strict'
import { applyScan } from '../../src/features/copy-trading/engine.ts'
import { scan } from '../../src/features/copy-trading/execution.ts'
import { account, activity, depth, fill, intercept, lot, page, strategy } from './fixtures.mjs'

const book = (size = 500e6) =>
  new Map([
    ['1', { bids: [{ price: 400000, size }], asks: [{ price: 500000, size: 500e6 }], payout: null }],
  ])
function opened(n, shares = 100) {
  const p = strategy(n, 1)
  const a = account(p)
  if (shares) {
    a.lots.push(lot(p, '1', shares))
    a.cash -= a.lots[0].cost
  }
  return a
}
const submit = (a, f, at = 300, denominator = 100e6) =>
  applyScan(
    a,
    [{ plan: a.plans[0], fill: f, before: f.side === 'SELL' ? denominator : undefined }],
    book(),
    at,
  )
const totals = (a) => [a.lots[0]?.shares ?? 0, a.lots[0]?.cost ?? 0, a.cash, a.realized]

test('T23: delayed sales cannot sell shares acquired by a later signal, including after restart', async (t) => {
  let at = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => at * 1000)
  let a = opened(511)
  const p = a.plans[0]
  p.since = p.checked = at - 200
  const user = p.target.address
  const buy = activity(user, at - 10)
  const sell = activity(user, at - 20, 'SELL')
  let published = [buy]
  intercept(t, (url) => {
    if (url.pathname === '/v2/activity') return page(published)
    if (url.pathname === '/v2/positions')
      return page([{ proxy_wallet: user, token_id: '1', current_size: 100 }])
    if (url.hostname === 'clob.polymarket.com') return [depth()]
  })
  await scan(a)
  assert.deepEqual(totals(a), [150e6, 75e6, 925e6, 0])
  a = JSON.parse(JSON.stringify(a))
  at += 60
  published = [buy, sell]
  const entries = await scan(a)
  const ordered = opened(511)
  submit(ordered, fill(sell.timestamp, 'SELL'), at)
  submit(ordered, fill(buy.timestamp), at)
  assert.deepEqual(totals(ordered), [130e6, 65e6, 933e6, -2e6])
  assert.deepEqual(totals(a), totals(ordered))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].shares, 20e6)
  assert.equal(entries[0].sourceBefore, 100e6)
  at += 60
  assert.equal((await scan(a)).length, 0)
  assert.deepEqual(totals(a), totals(ordered))
})

test('T24: a buy reported after an already observed synchronized exit cannot reopen an old position', () => {
  const a = opened(512, 0)
  submit(a, fill(200, 'SELL'), 210, 20e6)
  const late = submit(a, fill(180), 225)
  assert.deepEqual(totals(a), [0, 0, 1000e6, 0])
  assert.equal(late[0]?.amount, 0)
  assert.match(late[0].action, /跳过/)
  submit(a, fill(235), 236)
  assert.deepEqual(totals(a), [50e6, 25e6, 975e6, 0])
  const independent = opened(513, 0)
  independent.plans[0].rules.sync = false
  submit(independent, fill(200, 'SELL'), 210, 20e6)
  submit(independent, fill(180), 225)
  assert.equal(independent.lots[0].shares, 50e6)
})

test('T25: a manual close retires earlier unobserved buys without blocking a genuinely new buy', () => {
  const a = opened(514)
  const close = applyScan(a, [], book(), 200, a.lots[0])
  assert.equal(close[0].shares, 100e6)
  const late = submit(a, fill(180), 210)
  assert.deepEqual(totals(a), [0, 0, 990e6, -10e6])
  assert.match(late[0]?.action, /跳过/)
  submit(a, fill(211), 220)
  assert.deepEqual(totals(a), [50e6, 25e6, 965e6, -10e6])
})

test('T26: a partially filled later sale reduces both older and newer eligible shares pro rata', () => {
  const a = opened(515)
  submit(a, fill(200), 201)
  const current = applyScan(
    a,
    [{ plan: a.plans[0], fill: fill(230, 'SELL'), before: 50e6 }],
    book(30e6),
    231,
  )
  assert.equal(current[0].shares, 30e6)
  assert.equal(a.lots[0].shares, 120e6)
  const late = submit(a, fill(180, 'SELL'), 245)
  assert.equal(late[0].shares, 16e6)
  assert.deepEqual(totals(a), [104e6, 52e6, 943400000, -4600000])
})

test('T27: 2,000 delayed reductions agree with an independent integer journal over varying prices, ratios and quantities', () => {
  let seed = 82
  const next = (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % bound
  }
  for (let run = 0; run < 2000; ++run) {
    const base = 1 + next(200)
    const a = opened(600 + run, base)
    const p = a.plans[0]
    p.rules.value = 1 + next(50)
    const ask = 200000 + next(790001)
    const bid = 50000 + next(ask - 50000)
    const quote = () =>
      new Map([
        [
          '1',
          { asks: [{ price: ask, size: 1000e6 }], bids: [{ price: bid, size: 1000e6 }], payout: null },
        ],
      ])
    const later = fill(160 + next(60))
    applyScan(a, [{ plan: p, fill: later }], quote(), 230)
    const before = 1000001 + next(170e6)
    const sell = { ...fill(151, 'SELL'), size: 1 + next(before) }
    const entries = applyScan(a, [{ plan: p, fill: sell, before }], quote(), 250)
    const previous = BigInt(base) * 1000000n
    const additions = (BigInt(p.rules.value) * 1000000000000n) / BigInt(ask)
    const paid = (additions * BigInt(ask)) / 1000000n
    const originalCost = previous / 2n + paid
    const requested = (previous * BigInt(sell.size)) / BigInt(before)
    const proceeds = (requested * BigInt(bid)) / 1000000n
    const sold = proceeds > 0n ? requested : 0n
    const basis = (originalCost * sold) / (previous + additions)
    assert.equal(entries[0].eligibleShares, Number(previous))
    assert.deepEqual(
      totals(a),
      [
        previous + additions - sold,
        originalCost - basis,
        1000_000000n - originalCost + proceeds,
        proceeds - basis,
      ].map(Number),
    )
    assert.ok(a.lots[0].shares >= Number(additions))
  }
})

test('T28: a stop protects its own position against late pre-exit signals without blocking other sources', () => {
  const a = opened(517)
  const p = a.plans[0]
  p.rules.stop = 10
  const independent = strategy(518)
  a.plans.push(independent)
  const stop = applyScan(a, [], book(), 200)
  assert.match(stop[0].action, /止损/)
  assert.equal(a.cash, 990e6)
  const events = [p, independent].map((plan) => ({ plan, fill: fill(192) }))
  const records = applyScan(a, events, book(), 220)
  assert.deepEqual(
    records.map((line) => line.amount),
    [0, 25e6],
  )
  assert.equal(a.lots.length, 1)
  assert.equal(a.lots[0].target, records[1].target)
  assert.equal(a.realized, -10e6)
  assert.equal(a.cash, 965e6)
})
