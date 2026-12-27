import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterTradeBps, curveQuote, SEED, UNIT } from '../src/eth/pricing'

const unit = 10n ** 12n
const seed = 10n ** 16n
const cap = (1n << 120n) - 1n
const initial = Object.freeze({ yesReserve: seed, noReserve: seed })
type Pool = Parameters<typeof curveQuote>[0]

// Independent of the contract's binary price search. Round sqrt upward exactly
// using integer Newton iteration, including perfect squares.
function ceilSqrt(value: bigint) {
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2))
  for (;;) {
    const next = (x + value / x) / 2n
    if (next >= x) return x * x === value ? x : x + 1n
    x = next
  }
}

// For selected reserve a and opposite reserve b, the trade fixes the new
// difference d=a'-b'. With a'b' >= ab, minimal b' = ceil((sqrt(d²+4ab)-d)/2).
function reference(pool: Pool, yes: boolean, buy: boolean, shares: bigint) {
  const a = yes ? pool.yesReserve : pool.noReserve
  const b = yes ? pool.noReserve : pool.yesReserve
  const d = a - b - (buy ? shares : -shares) * unit
  const opposite = (ceilSqrt(d * d + 4n * a * b) - d + 1n) / 2n
  const selected = opposite + d
  const amount = buy ? opposite - b : b - opposite
  if (amount <= 0n || selected > cap || opposite > cap) return undefined
  const no = yes ? opposite : selected
  const total = selected + opposite
  const raw = (2n * no * 10000n + total) / (2n * total)
  const bps = raw < 1n ? 1n : raw > 9999n ? 9999n : raw
  return { amount, bps }
}

function compare(pool: Pool, yes: boolean, buy: boolean, shares: bigint) {
  const expected = reference(pool, yes, buy, shares)
  const quote = curveQuote(pool, yes, buy, shares)
  const label = `${buy ? 'buy' : 'sell'} ${shares} ${yes ? 'YES' : 'NO'} at ${pool.yesReserve}/${pool.noReserve} wei`
  assert.equal(quote, expected?.amount, label)
  if (quote !== undefined) {
    assert(quote > 0n && quote <= shares * unit, label)
    if (!buy) assert(quote < shares * unit, label)
    assert.equal(afterTradeBps(pool, yes, buy, shares, quote), expected?.bps, label)
  }
}

test('all 10,000 whole-share sizes on a fresh pool match the independent integer solution', () => {
  assert.equal(UNIT, unit)
  assert.equal(SEED, seed)
  for (let shares = 1n; shares <= 10000n; shares++) {
    compare(initial, true, true, shares)
    compare(initial, true, false, shares)
    compare(initial, false, true, shares)
    compare(initial, false, false, shares)
  }
})

test('both sides and directions agree at one-wei, asymmetric, deep and uint120 reserve boundaries', () => {
  const values = [
    1n,
    2n,
    unit - 1n,
    unit,
    unit + 1n,
    seed - 1n,
    seed,
    seed + 1n,
    17n * seed + 53n,
    cap - unit,
    cap - 1n,
    cap,
  ]
  for (const yesReserve of values) {
    for (const noReserve of values) {
      const pool = Object.freeze({ yesReserve, noReserve })
      for (const yes of [true, false])
        for (const buy of [true, false])
          for (const shares of [1n, 2n, 149n, 9999n, 10000n]) compare(pool, yes, buy, shares)
    }
  }
})

test('reserve swaps can reverse exactly and half-basis points round upward', () => {
  const before = { yesReserve: 10001n * unit, noReserve: 9999n * unit }
  const flipped = { yesReserve: before.noReserve, noReserve: before.yesReserve }
  assert.equal(curveQuote(before, true, true, 4n), 2n * unit)
  assert.equal(afterTradeBps(before, true, true, 4n, 2n * unit), 5001n)
  assert.equal(curveQuote(flipped, true, false, 4n), 2n * unit)
  assert.equal(afterTradeBps(flipped, true, false, 4n, 2n * unit), 5000n)
})

test('tiny and full-payout quotes retain nonzero display prices and reject unusable sale proceeds', () => {
  const cheap = { yesReserve: cap, noReserve: 1n }
  assert.equal(curveQuote(cheap, true, true, 1n), 1n)
  assert.equal(afterTradeBps(cheap, true, true, 1n, 1n), 1n)
  assert.equal(curveQuote(cheap, true, false, 1n), undefined)
  const dear = { yesReserve: 1n, noReserve: cap - unit }
  assert.equal(curveQuote(dear, true, true, 1n), unit)
  assert.equal(afterTradeBps(dear, true, true, 1n, unit), 9999n)
  const overflow = { ...dear, noReserve: dear.noReserve + 1n }
  assert.equal(curveQuote(overflow, true, true, 1n), undefined)
  assert.throws(() => afterTradeBps(overflow, true, true, 1n, unit), RangeError)
})

test('invalid reserves, quantities and post-trade values cannot produce usable prices', () => {
  for (const reserve of [-1n, 0n, cap + 1n, 1n << 256n]) {
    for (const pool of [
      { ...initial, yesReserve: reserve },
      { ...initial, noReserve: reserve },
    ]) {
      assert.equal(curveQuote(pool, true, true, 1n), undefined)
      assert.equal(curveQuote(pool, false, false, 1n), undefined)
      assert.throws(() => afterTradeBps(pool, false, false, 1n, 1n), RangeError)
    }
  }
  for (const size of [-1n, 0n, 10001n, 1n << 256n]) {
    assert.equal(curveQuote(initial, false, true, size), undefined)
    assert.equal(curveQuote(initial, true, false, size), undefined)
    assert.throws(() => afterTradeBps(initial, true, true, size, 1n), RangeError)
  }
  for (const amount of [-1n, 0n, unit + 1n]) {
    assert.throws(() => afterTradeBps(initial, true, true, 1n, amount), RangeError)
    assert.throws(() => afterTradeBps(initial, false, false, 1n, amount), RangeError)
  }
  const tiny = { yesReserve: 1n, noReserve: 1n }
  assert.throws(() => afterTradeBps(tiny, true, false, 1n, 1n), RangeError)
  assert.throws(() => afterTradeBps(tiny, true, true, 1n, 1n), RangeError)
})
