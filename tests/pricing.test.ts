import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterTradeBps, avgCents, curveQuote } from '../src/web3/pricing'

const pool = Object.freeze({ yesReserve: 760_000n, noReserve: 1_240_000n })
const max = (1n << 120n) - 1n

test('62% market shows cost, average cents and resulting YES probability for either outcome', () => {
  for (const [yes, buy, amount, average, bps] of [
    [true, true, 22_473n, 6_243n, 6_284n],
    [true, false, 22_166n, 6_157n, 6_115n],
    [false, true, 13_834n, 3_843n, 6_115n],
    [false, false, 13_527n, 3_758n, 6_284n],
  ] as const) {
    assert.equal(curveQuote(pool, yes, buy, 360n), amount)
    assert.equal(avgCents(amount, 360n), average)
    assert.equal(afterTradeBps(pool, yes, buy, 360n, amount), bps)
  }
})

test('linear enumeration of every possible cent agrees with the curve for small and depleted pools', () => {
  const reserves = [1n, 2n, 99n, 100n, 101n, 1_000n]
  for (const yesReserve of reserves)
    for (const noReserve of reserves)
      for (const yes of [true, false])
        for (const buy of [true, false])
          for (const shares of [1n, 2n, 5n]) {
            const m = { yesReserve, noReserve }
            const units = shares * 100n
            let expected: bigint | undefined
            for (let t = 1n; t <= units; t++) {
              const deltaYes = t - (yes ? units : 0n)
              const deltaNo = t - (yes ? 0n : units)
              const y = yesReserve + (buy ? deltaYes : -deltaYes)
              const n = noReserve + (buy ? deltaNo : -deltaNo)
              if (y > 0n && n > 0n && y * n >= yesReserve * noReserve) {
                expected = t
                if (buy) break
              }
            }
            assert.equal(curveQuote(m, yes, buy, shares), expected)
          }
})

test('reject invalid orders, zero proceeds and impossible pre- or post-trade reserves', () => {
  for (const buy of [true, false]) {
    for (const shares of [-1n, 0n, 10_001n]) {
      assert.equal(curveQuote(pool, true, buy, shares), undefined)
      assert.throws(() => afterTradeBps(pool, true, buy, shares, 1n), RangeError)
    }
    for (const bad of [-1n, 0n, max + 1n]) {
      assert.equal(curveQuote({ ...pool, yesReserve: bad }, false, buy, 1n), undefined)
      assert.equal(curveQuote({ ...pool, noReserve: bad }, false, buy, 1n), undefined)
    }
    const capped = { yesReserve: max, noReserve: max }
    assert.equal(curveQuote(capped, true, buy, 1n), undefined)
    assert.throws(() => afterTradeBps(capped, true, buy, 1n, 50n), RangeError)
    assert.throws(() => afterTradeBps(pool, false, buy, 1n, 0n), RangeError)
    assert.throws(() => afterTradeBps(pool, false, buy, 1n, 101n), RangeError)
  }
  assert.equal(curveQuote({ ...pool, noReserve: 1n }, true, false, 10_000n), undefined)
})

test('prices preserve integer precision far above Number.MAX_SAFE_INTEGER and at the exact cap', () => {
  const large = { yesReserve: max - 500_001n, noReserve: max - 500_001n }
  for (const yes of [true, false]) {
    assert.equal(curveQuote(large, yes, true, 10_000n), 500_001n)
    assert.equal(curveQuote(large, yes, false, 10_000n), 499_999n)
    assert.equal(afterTradeBps(large, yes, true, 10_000n, 500_001n), 5_000n)
    const overflow = { yesReserve: max - 500_000n, noReserve: max - 500_000n }
    assert.equal(curveQuote(overflow, yes, true, 10_000n), undefined)
    assert.equal(curveQuote(overflow, yes, false, 10_000n), undefined)
  }
})

test('post-trade YES bps are rounded half up and clamped away from zero and certainty', () => {
  for (const [yesReserve, noReserve, yes, bps] of [
    [1n, 59n, true, 9_938n],
    [59n, 1n, false, 63n],
    [1n, 1_000_000n, true, 9_999n],
    [1_000_000n, 1n, false, 1n],
  ] as const) {
    const m = { yesReserve, noReserve }
    assert.equal(curveQuote(m, yes, true, 1n), 100n)
    assert.equal(afterTradeBps(m, yes, true, 1n, 100n), bps)
  }
})

test('average price rounds once in hundredths of a cent, including exact ties', () => {
  assert.equal(avgCents(0n, 1n), 0n)
  assert.equal(avgCents(1n, 3n), 33n)
  assert.equal(avgCents(2n, 3n), 67n)
  assert.equal(avgCents(1n, 8n), 13n)
  assert.equal(avgCents(100n, 1n), 10_000n)
  assert.throws(() => avgCents(1n, 0n), RangeError)
  assert.throws(() => avgCents(1n, -1n), RangeError)
  assert.throws(() => avgCents(-1n, 1n), RangeError)
})
