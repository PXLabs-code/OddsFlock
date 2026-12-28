import test from 'node:test'
import assert from 'node:assert/strict'
import { absorb, simulateBook } from '../../src/features/copy-trading/simulation.ts'
import { parseSaved, mergeWatch } from '../../src/features/dashboard/saved.ts'
import { fill, rules, target } from './fixtures.mjs'

const initial = () => ({
  target: target(7),
  rules,
  paused: false,
  since: 1,
  started: 1,
  updated: 1,
  fills: [],
})
test('L1: re-observing an id never changes historic size, side or cost and can still settle', () => {
  const f = fill(10)
  const book = absorb(initial(), [f], 15)
  const changed = absorb(
    book,
    [{ ...f, side: 'SELL', size: 1, price: 100000, amount: 1, mark: 600000 }],
    25,
  )
  const r = simulateBook(changed)
  assert.equal(r.cash, 975e6)
  assert.equal(r.positions[0].size, 50e6)
  assert.equal(r.equity, 1005e6)
  const paid = absorb(changed, [{ ...f, amount: 1, payout: 1e6 }], 26)
  const closed = simulateBook(paid)
  assert.equal(closed.cash, 1025e6)
  assert.equal(closed.realized, 25e6)
  assert.equal(paid.fills[0].amount, f.amount)
  assert.equal(paid.settledAt['1'], 26)
})

test('L2: validate stored plans before render or save, leaving an unknown quote unvalued', () => {
  const read = (extra) =>
    parseSaved(
      JSON.stringify({
        stars: [],
        alerts: [],
        books: [{ ...initial(), updated: 20, fills: [fill(10)], ...extra }],
      }),
    ).books[0]
  const old = read({ fills: [{ ...fill(10), mark: undefined, payout: undefined }] })
  assert.equal(simulateBook(old).equity, null)
  for (const bad of [
    { paused: null },
    { target: { ...target(1), address: [target(1).address] } },
    { target: target(0) },
    {
      revisions: [
        { rules, until: 8 },
        { rules, until: 5 },
      ],
    },
    { revisions: {} },
    { settledAt: { 1: false } },
    { settledAt: { constructor: 1 } },
    { fills: [fill(2), fill(2)] },
    { fills: [{ ...fill(2), payout: 1000001 }] },
    { fills: [{ ...fill(2), token: '__proto__' }] },
    { fills: [{ ...fill(2), price: -1 }] },
    { fills: [{ ...fill(2), size: Number.MAX_SAFE_INTEGER }, fill(3)] },
  ])
    assert.throws(() => read(bad))
})

test('L3: notifications survive a missing page and the 50-row display limit without repeating a signal', () => {
  const rows = Array.from({ length: 70 }, (_, i) => fill(100 + i))
  const legacy = { target: target(1), since: 1, updated: 99, seen: [rows[1].id], recent: [] }
  const first = mergeWatch(legacy, rows, 170)
  assert.equal(first.fresh.length, 69)
  assert.equal(first.watch.recent.length, 50)
  const gap = mergeWatch(first.watch, [], 180)
  const next = mergeWatch(gap.watch, [...rows, fill(185)], 190)
  assert.deepEqual(next.fresh, [fill(185)])
  assert.equal(next.watch.seen.length, 71)
  assert.equal(mergeWatch(next.watch, [], 312).watch.seen.length, 0)
})
