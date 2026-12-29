import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'
import { sourceAllocation } from '../../scripts/reconciliation/incident-source-basis'

const move = (i: number, kind: string, q: number, g = 0, f = 0) => [
  98108164 + i,
  5,
  20,
  0,
  1795867724 + i * 2,
  kind,
  String(q),
  String(g),
  String(f),
]
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const identity = ['ctf', 0, '1', '60']
const mixed = [
  move(1, 'buy', 60, 40, 2),
  move(2, 'buy', 60, 29, 3),
  move(3, 'otherDispatch', 30),
  move(4, 'toWallet', 60),
]
function batch(keys: unknown[], balances: unknown[], activity: unknown[]) {
  return [keys, balances, activity].map((doc) => doc.map((row) => JSON.stringify(row) + '\n').join(''))
}
function run(parts: string[], size = 1, pins = parts.map(digest)) {
  const data = Buffer.from(parts.join(''))
  const chunks = Array.from({ length: Math.ceil(data.length / 23) }, (_, n) =>
    data.subarray(n * 23, n * 23 + 23),
  )
  return sourceAllocation(Readable.from(chunks), pins, size)
}
test('source projection keeps issuer, owner, unknown lots and the two basis models separate', async () => {
  const result = await run(
    batch(
      [identity, ['ctf', 1, '1', '2'], ['manager', 0, '1', '1']],
      [
        ['20', '50'],
        ['0', '1'],
        ['1', '0'],
      ],
      [
        [0, mixed],
        [1, [move(1, 'buy', 3, 2, 1), move(2, 'toWallet', 2)]],
        [2, [move(1, 'toWallet', 1)]],
      ],
    ),
    3,
  )
  assert.equal(result.withFees.toWallet, 63n)
  assert.equal(result.withFees.fifoCovered, 62n)
  assert.equal(result.withFees.fifoUnpriced, 1n)
  assert.equal(result.withFees.averageCovered, 2n)
  assert.equal(result.withFees.averageUnpriced, 61n)
  assert.equal(result.withFees.allFifoCost, null)
  assert.equal(result.withFees.allAverageCost, null)
  assert.equal(result.withFees.coveredFifoCost, 42n)
  assert.equal(result.principalOnly.coveredFifoCost, 39n)
  assert.equal(result.recipientCost, null)
  assert.equal(result.profit, null)
  assert.equal(result.eligible, false)
})
test('a partial withdrawal conserves integer remainders and never adds the fee twice', async () => {
  const c = await run(batch([identity], [['0', '30']], [[0, mixed]]))
  assert.equal(c.withFees.knownCost, 74n)
  assert.equal(c.withFees.knownOtherDisposalBasis, 21n)
  assert.equal(c.withFees.knownClosingBasis, 16n)
  assert.equal(c.withFees.allFifoCost, 37n)
  assert.equal(c.withFees.allAverageCost, 37n)
  assert.equal(c.principalOnly.allFifoCost, 34n)
  assert.equal(
    c.opening + c.withFees.acquired,
    c.withFees.toWallet + c.withFees.otherDisposals + c.closing,
  )
})
test('partial source costs stay unknown until depleted even when the unknown enters mid-window', async () => {
  const p = await run(
    batch(
      [['manager', 4, '123', '4']],
      [['0', '0']],
      [
        [
          0,
          [
            move(1, 'peerReceipt', 1),
            move(2, 'otherReceipt', 1),
            move(3, 'buy', 2, 1, 1),
            move(4, 'toWallet', 4),
          ],
        ],
      ],
    ),
  )
  assert.equal(p.withFees.coveredFifoCost, 2n)
  assert.equal(p.withFees.fifoUnpriced, 2n)
  assert.equal(p.withFees.averageUnpriced, 4n)
  assert.equal(p.withFees.allFifoCost, null)
  assert.equal(p.withFees.allAverageCost, null)
})
test('digest, completeness, order, interval and identity checks reject malformed evidence', async () => {
  const rows = batch([identity], [['0', '30']], [[0, mixed]])
  await assert.rejects(run(rows, 1, ['1'.repeat(64), ...rows.map(digest).slice(1)]), /DIGEST/)
  await assert.rejects(run([...rows, '[]\n'], 1, rows.map(digest)), /EXCESS/)
  await assert.rejects(run(rows.map((v, i) => (i === 2 ? v.slice(0, -1) : v))), /FINAL_NEWLINE/)
  await assert.rejects(run(rows.map((v, i) => (i === 2 ? '' : v))), /MISSING/)
  await assert.rejects(run(rows.map((v, i) => (i === 0 ? ' ' + v : v))), /NON_CANONICAL/)
  await assert.rejects(
    run(
      batch(
        [identity, identity],
        [
          ['0', '30'],
          ['0', '30'],
        ],
        [
          [0, mixed],
          [1, mixed],
        ],
      ),
      2,
    ),
    /DUPLICATE/,
  )
  for (const [key, pair, events] of [
    [identity, ['0', '31'], [0, mixed]],
    [identity, ['0', '30'], [1, mixed]],
    [identity, ['0', '30'], [0, mixed.slice().reverse()]],
    [identity, ['0', '30'], [0, [move(0, 'buy', 60, 40), ...mixed.slice(1)]]],
    [identity, ['0', '30'], [0, [move(1, 'buy', 60, 40), move(1, 'toWallet', 60)]]],
    [identity, ['0', '30'], [0, [move(1, 'otherReceipt', 60, 40), ...mixed.slice(1)]]],
    [identity, ['0', '30'], [0, [move(1, 'buy', 60, 0), ...mixed.slice(1)]]],
    [identity, ['0', '30'], [0, [...mixed, move(5, 'otherDispatch', 31)]]],
    [identity, ['0', '30'], [0, [...mixed, move(6, 'unsupported', 4)]]],
    [
      ['ctf', 19, '1', '60'],
      ['0', '30'],
      [0, mixed],
    ],
    [
      ['ctf', 0, '01', '60'],
      ['0', '30'],
      [0, mixed],
    ],
    [
      ['ctf', 0, '1', '61'],
      ['0', '30'],
      [0, mixed],
    ],
  ]) {
    await assert.rejects(run(batch([key], [pair], [events])))
  }
})
