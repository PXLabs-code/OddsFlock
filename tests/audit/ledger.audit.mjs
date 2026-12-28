import test from 'node:test'
import assert from 'node:assert/strict'
import { applyScan } from '../../src/features/copy-trading/engine.ts'
import { simulate } from '../../src/features/copy-trading/simulation.ts'
import { account, fill, rules, strategy } from './fixtures.mjs'

const scale = 1000000n
const min = (a, b) => (a < b ? a : b)
const big = BigInt
function generator(seed) {
  let x = seed
  return (bound) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % bound
  }
}

test('independent integer ledger: 50,000 hosted buys, sales, partial fills, stops and settlements', () => {
  const next = generator(20261228)
  const counts = { buys: 0, sells: 0, stops: 0, settled: 0, partial: 0, noTrade: 0 }
  for (let i = 0; i < 200; ++i) {
    const p = strategy(i + 1)
    const a = account(p)
    const limit = big(a.limit)
    let cash = big(a.capital),
      cost = 0n,
      q = 0n,
      realized = 0n
    for (let n = 1; n <= 250; n++) {
      const at = n * 100 // distinct bursts
      const ask = big(20000 + next(970001))
      const bid = ask - big(1 + next(19000))
      const capacity = big(1000000 + next(130000000))
      const action = q ? next(10) : 0
      const value = 1 + next(60)
      const requested = big(value) * scale
      const ratio = big(1 + next(100))
      p.rules.value = value
      p.rules.stop = action === 8 ? 10 : 0
      p.rules.take = action === 8 ? 10 : 0
      const final = action === 9 ? big(next(2)) * scale : null
      const events = []
      if (action < 5) {
        events.push({ plan: p, fill: fill(at) })
        const spend = min(limit - cost, requested)
        if (spend > 0 && cash >= spend) {
          const bought = min((spend * scale) / ask, capacity)
          const paid = (bought * ask) / scale
          if (paid > 0) {
            q += bought
            cost += paid
            cash -= paid
            counts.buys++
          }
        }
      } else {
        let order = 0n
        if (action < 8) {
          events.push({
            plan: p,
            before: 100e6,
            fill: { ...fill(at, 'SELL'), size: Number(ratio * scale) },
          })
          order = (q * ratio) / 100n
        } else if (action === 8) {
          const mark = (q * bid) / scale
          if (mark * 10n <= cost * 9n || mark * 10n >= cost * 11n) {
            order = q
            counts.stops++
          }
        } else {
          order = q
          counts.settled++
        }
        const executed = final === null ? min(capacity, order) : q
        const proceeds = (executed * (final ?? bid)) / scale
        if (executed && (proceeds || final !== null)) {
          if (executed < order) counts.partial++
          const basis = (cost * executed) / q
          q -= executed
          cost -= basis
          cash += proceeds
          realized += proceeds - basis
          counts.sells++
        }
      }
      const book = new Map([
        [
          '1',
          {
            asks: [{ price: Number(ask), size: Number(capacity) }],
            bids: [{ price: Number(bid), size: Number(capacity) }],
            payout: final === null ? null : Number(final),
          },
        ],
      ])
      if (!applyScan(a, events, book, at).length) counts.noTrade++
      assert.deepEqual(
        [a.cash, a.realized, a.lots[0]?.shares ?? 0, a.lots[0]?.cost ?? 0],
        [cash, realized, q, cost].map(Number),
        'account ' + i + ' step ' + n,
      )
      assert.ok(cash >= 0n && cost <= limit)
    }
  }
  console.log('Integer reference', counts)
})

test('local simulation: 20,000 fills across 100 books, cash, realized and marked value in micros', () => {
  const next = generator(6321)
  for (let n = 0; n < 100; n++) {
    let cash = 1000n * scale,
      original = 0n,
      q = 0n,
      cost = 0n,
      realized = 0n
    const events = []
    for (let i = 0; i < 200; i++) {
      const buy = !original || next(2)
      const price = big(10000 + next(980000))
      const size = big(100000 + next(50000000))
      const amount = (price * size) / scale
      const trade = {
        ...fill(i + 1, buy ? 'BUY' : 'SELL'),
        size: Number(size),
        price: Number(price),
        amount: Number(amount),
        mark: 410000,
      }
      events.push(trade)
      if (buy) {
        original += size
        const budget = min((amount * 17n) / 100n, 5n * scale)
        const bought = (budget * scale) / price
        if (cash >= budget && bought > 0) {
          cash -= budget
          q += bought
          cost += budget
        }
      } else {
        const sold = (q * min(size, original)) / original
        original -= min(size, original)
        if (sold > 0) {
          const revenue = (sold * price) / scale
          const basis = (cost * sold) / q
          q -= sold
          cost -= basis
          realized += revenue - basis
          cash += revenue
        }
      }
    }
    const result = simulate(events.reverse(), { ...rules, mode: 'ratio', value: 17, cap: 5 })
    assert.deepEqual(
      [result.cash, result.realized, result.equity, result.positions[0]?.basis ?? 0],
      [cash, realized, cash + (q * 41n) / 100n, cost].map(Number),
    )
  }
})
