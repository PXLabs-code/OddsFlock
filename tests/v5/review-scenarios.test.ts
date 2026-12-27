import { test } from 'node:test'
import assert from 'node:assert/strict'
import { example, examine } from '../../scripts/v5-review-scenarios.mjs'

test('synthetic review never backdates returns and treats control and automation as independent requirements', () => {
  const s = example()
  assert.deepEqual(examine(s), {
    synthetic: true,
    controlFrom: 30,
    operationFrom: 40,
    reasons: [],
    attributableFrom: 50,
  })
  for (const source of ['claim', 'screenshot', 'missing']) {
    const output = examine({ ...s, proof: { ...s.proof, source } })
    assert.equal(output.controlFrom, null)
    assert.equal(output.operationFrom, 40)
    assert.equal(output.attributableFrom, null)
  }
  for (const change of [
    { bound: false },
    { singleUse: false },
    { expires: 100 },
    { revoked: 99 },
    { checked: 101 },
  ]) {
    const result = examine({ ...s, proof: { ...s.proof, ...change } })
    assert.equal(result.controlFrom, null)
    assert.equal(result.attributableFrom, null)
  }
  for (const change of [
    { preTradeLog: false },
    { sampleMatches: false },
    { versionMatches: false },
    { checked: 19 },
    { revoked: 99 },
    { expires: 100 },
  ]) {
    const result = examine({ ...s, operator: { ...s.operator, ...change } })
    assert.equal(result.operationFrom, null)
    assert.equal(result.controlFrom, 30)
    assert.equal(result.attributableFrom, null)
  }
  assert.equal(examine({ ...s, retired: 100 }).attributableFrom, null)
  assert.equal(examine({ ...s, first: { ...s.first, decided: 39 } }).attributableFrom, null)
  assert.equal(examine({ ...s, first: { ...s.first, decided: 101 } }).attributableFrom, null)
})

test('disclosed distinct strategies may coexist; same-direction activity never supplies proof or guilt', () => {
  const s = example()
  for (const sameDirection of [true, false])
    for (const sameOperator of [true, false])
      for (const disclosed of [true, false])
        for (const overlap of [true, false])
          for (const conflictingControl of [true, false]) {
            const related = { sameDirection, sameOperator, disclosed, overlap, conflictingControl }
            const outcome = examine({ ...s, related })
            assert.equal(
              outcome.attributableFrom,
              (sameOperator && !disclosed) || overlap || conflictingControl ? null : 50,
            )
            assert.deepEqual(
              outcome,
              examine({ ...s, related: { ...related, sameDirection: !sameDirection } }),
            )
          }
})

test('pending appeals, conflicts and adverse outcomes suspend attribution; independent review can only start a new interval', () => {
  const s = example()
  const pending = { raised: 60, reviewer: null, decided: null, outcome: 'pending' }
  assert.deepEqual(examine({ ...s, challenge: pending }).reasons, ['appeal_pending'])
  const actors = ['author', 'challenger', 'reviewer-a', 'reviewer-b']
  for (const initial of actors)
    for (const reviewer of actors)
      for (const outcome of ['upheld', 'revoked', 'corrected'])
        for (const decided of [59, 60, 99, 100, 101]) {
          const result = examine({
            ...s,
            first: { reviewer: initial, decided: 50 },
            challenge: { ...pending, reviewer, outcome, decided },
          })
          const valid =
            initial.startsWith('reviewer-') &&
            reviewer.startsWith('reviewer-') &&
            reviewer !== initial &&
            outcome === 'upheld' &&
            decided >= 60 &&
            decided <= 100
          assert.equal(result.attributableFrom, valid ? decided : null)
        }
})

test('invalid, unexpected and credential-shaped inputs never confer status or appear in output', () => {
  const s = example()
  const unexpected = 'example-not-a-secret'
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { ...s, address: unexpected },
    { ...s, proof: { ...s.proof, secret: unexpected } },
    { ...s, operator: { ...s.operator, versionMatches: 1 } },
    { ...s, listed: 21 },
    { ...s, retired: 0 },
    { ...s, asOf: NaN },
    { ...s, first: { ...s.first, reviewer: 'unrecognised' } },
    { ...s, related: { ...s.related, disclosed: 1 } },
    { ...s, challenge: { raised: 90, reviewer: 'reviewer-a', decided: 99, outcome: 'approved' } },
  ]) {
    const out = examine(bad)
    assert.deepEqual(out.reasons, ['invalid_scenario'])
    assert.equal(out.attributableFrom, null)
    assert.equal(JSON.stringify(out).includes(unexpected), false)
  }
})
