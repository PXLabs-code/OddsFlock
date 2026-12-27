import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseObservation } from '../src/v3/oracle'
import { referenceAt, launchPlan, assets, firstHourly } from '../scripts/v31-launch/plan'
import { termsHash } from '../src/v31/contracts/calls'

const anchors = assets.map((asset, i) => {
  const priceE8 = i ? '157773000000' : '4920370000000'
  return parseObservation({
    asset,
    priceE8,
    pricesE8: [priceE8, priceE8, priceE8],
    closesAt: referenceAt,
    observedAt: referenceAt + 60,
  })
})
test('Vibenet launch has four bounded hourly batches and two separate day/week batches', () => {
  const plan = launchPlan(anchors)
  assert.deepEqual(
    plan.map((s) => s.rows.length),
    [25, 25, 25, 25, 20, 6],
  )
  const seen = new Set<string>()
  const hourly = new Map<string, number>()
  for (const { slug, period, rows } of plan) {
    assert(!seen.has(slug))
    seen.add(slug)
    for (const { closesAt, asset, target } of rows) {
      const key = [asset, closesAt, target].join(':')
      assert(!seen.has(key))
      seen.add(key)
      if (period === 3600) {
        const id = asset + ':' + closesAt
        assert(Number(closesAt) >= firstHourly && Number(closesAt) <= firstHourly + 9 * 3600)
        hourly.set(id, (hourly.get(id) ?? 0) + 1)
      }
    }
  }
  assert.equal(hourly.size, 20)
  assert([...hourly.values()].every((n) => n === 5))
  assert.notEqual(termsHash(plan[0].rows), termsHash([...plan[0].rows].reverse()))
})
test('missing, inconsistent or swapped reference observations fail closed', () => {
  assert.throws(() => launchPlan([]))
  assert.throws(() => launchPlan(anchors.toReversed()))
  assert.throws(() => launchPlan([{ ...anchors[0], priceE8: '5' }, anchors[1]]))
  assert.throws(() => launchPlan([{ ...anchors[0], observedAt: 0 }, anchors[1]]))
})
