import assert from 'node:assert/strict'
import { test } from 'node:test'
import { curveQuote } from '../../src/eth/pricing'
import { getReplayAgent, replayMarkets } from '../../src/v31/replay'
import { genesis, plan, closesAt, seed, unit } from '../../scripts/v31-replay/plan'
import { emptyPool, checkPrice, odds } from '../../scripts/v31-replay/amm'
import { predict, profile, queue, trim, perPoolBudget, maxShares } from '../../scripts/v31-replay/policy'
import { rounded, stats } from '../../scripts/v31-replay/score'

test('104 distinct strikes use exactly eight opening candles and fit within the pre-close window', () => {
  const p = plan('full')
  assert.equal(p.size, 50)
  assert.equal(p.markets.length, 104)
  assert.equal(p.perGroup, 52)
  assert.equal(p.trades, 10400)
  assert.equal(p.total, 15807)
  assert.equal(p.observations, 8)
  assert.equal(new Set(p.markets.map((m) => m.group + '/' + m.marketId)).size, 104)
  assert.equal(new Set(p.markets.map((m) => m.open.asset + '/' + m.definition.target)).size, 104)
  assert.equal(new Set(p.markets.map((m) => m.open.asset)).size, 8)
  assert(p.markets.every((m) => m.open.observedAt < genesis))
  assert(genesis + p.beforeClose + 90 < closesAt)
  assert(BigInt(maxShares * p.perGroup) * unit < perPoolBudget && perPoolBudget < seed)
})

test('All strategy profiles and probability vectors are distinct. Every partial sale leaves a position', () => {
  const p = plan('full')
  const profiles = new Set(),
    vectors = new Set()
  for (let i = 0; i < p.size; i++) {
    profiles.add(profile(i).name)
    const v = p.markets.map((m) => {
      const pick = predict(i, m.open, m.definition.target, 5000)
      assert(pick.yesBps >= 100 && pick.yesBps <= 9900)
      assert.equal(pick.side, pick.yesBps >= 5000 ? 'YES' : 'NO')
      for (const px of [100, 5000, 9900]) {
        const sold = trim(i, pick, px)
        assert(sold >= 1 && sold < pick.shares)
      }
      return pick.yesBps
    })
    vectors.add(v.join('/'))
  }
  assert.equal(profiles.size, p.size)
  assert.equal(vectors.size, p.size)
  for (const sell of [true, false]) {
    const turns = p.markets.map((m) => queue(p.size, m.index, sell))
    assert(turns.every((row) => row.length === p.size && new Set(row).size === p.size))
    assert.equal(new Set(turns.map((row) => row[0])).size, p.size)
  }
})

test('The independent invariant rejects either direction of a one-micro quote mismatch', () => {
  for (const yes of [true, false]) {
    const pool = emptyPool()
    for (const [buy, shares] of [
      [true, 29],
      [true, 40],
      [false, 38],
    ] as const) {
      const amount = curveQuote(pool, yes, buy, BigInt(shares), unit)!
      for (const delta of [-1n, 1n])
        assert.throws(() => checkPrice({ ...pool }, yes, buy, shares, amount + delta))
      checkPrice(pool, yes, buy, shares, amount)
      assert(yes ? odds(pool) > 5000 : odds(pool) < 5000)
    }
  }
})

test('Scoring uses binary YES probabilities and equity drawdown, with no integer losses at the boundary', () => {
  assert.equal(rounded(-1n, 2n), -1)
  assert.equal(rounded(1n, 2n), 1)
  const m = replayMarkets[0],
    r = getReplayAgent('s01')!.predictions[0]
  const data = stats(
    [
      { ...m, index: 0, result: 'YES' },
      { ...m, index: 1, result: 'YES' },
    ],
    [
      { ...r, index: 0, yesBps: 7500, side: 'YES', profitMicro: '100' },
      { ...r, index: 1, yesBps: 2500, side: 'NO', profitMicro: '-55' },
    ],
    1000n,
  )
  assert.deepEqual(data, {
    samples: 2,
    wins: 1,
    winRateBps: 5000,
    brierE8: 31250000,
    profitMicro: '45',
    returnBps: 450,
    maxDrawdownBps: 500,
    curveMicro: ['0', '100', '45'],
  })
  assert.equal(getReplayAgent('__proto__'), undefined)
  assert.equal(getReplayAgent('constructor'), undefined)
})
