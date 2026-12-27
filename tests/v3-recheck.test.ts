import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keccak256 } from 'viem'
import {
  applyAuditPolicy,
  AuditFailure,
  checkOracle,
  compareHistory,
  historicalReplay,
  parseAuditFlag,
} from '../scripts/v3-oracle-check'
import { verificationMode } from '../scripts/verify-v3'
import { verifyProof, type Observation } from '../src/v3/oracle'

// Public attestation encoded in Base Vibenet transaction
// 0xa9b06772061f7e16a3dbc463686650537281e22101929998dab6a2b7626287da.
// Original three prices were independently matched at 04:48 UTC. At 04:52 UTC on
// 2026-12-27, Coinbase returned a different close for the same 04:45 UTC candle.
// This is when the change was observed. Its exact publication time is unknown.
const proof =
  '0x00000000000000000000000000000000000000000000000000000479b539868000000000000000000000000000000000000000000000000000000478dee2eb8000000000000000000000000000000000000000000000000000000478fd582940a889de67be35a0ddf2428f79cf1db85798c544b5142eb5673b8be12c824816006438ad3569ae960ea6e31417ea1e707403db532c170da2df02cd860314648028000000000000000000000000000000000000000000000000000000000000001c'
const domain = {
  chainId: 84538453,
  oracle: '0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD',
  signer: '0x3570c23025E12f398dA394965E5Ba4661BaD8F18',
} as const
const original: Observation = {
  asset: 'BTC',
  closesAt: 1798346700,
  observedAt: 1798346760,
  pricesE8: ['4920778000000', '4917182000000', '4917693000000'],
  priceE8: '4917693000000',
}
const corrected: Observation = {
  ...original,
  pricesE8: ['4917028000000', '4917182000000', '4917693000000'],
  priceE8: '4917182000000',
}
const targets = [
  { marketId: 1, targetE8: '4861000000000', result: 'YES' as const },
  { marketId: 2, targetE8: '5009000000000', result: 'NO' as const },
]

test('2026-12-27 04:52 UTC observation of the Coinbase revision retains the original chain evidence', async () => {
  assert.equal(keccak256(proof), '0x2cd95ef5de4cb5a375c9983faa14f202814ea7427e60e2bca48d3e96503a3b4a')
  const signed = await verifyProof(domain, 'BTC', original.closesAt, proof)
  assert.deepEqual(signed, original)
  const comparison = compareHistory(signed, corrected, targets)
  assert.equal(comparison.revised, true)
  assert.equal(comparison.outcomeChanged, false)
  assert.equal(comparison.sources[0].originalUSD, '49207.78')
  assert.equal(comparison.sources[0].currentUSD, '49170.28')
  assert.deepEqual(
    comparison.sources.map((s) => s.deltaE8),
    ['-3750000000', '0', '0'],
  )
  assert.equal(comparison.median.deltaUSD, '-5.11')
  assert.deepEqual(
    comparison.markets.map((m) => [m.signedDecision, m.currentDecision, m.changed]),
    [
      ['YES', 'YES', false],
      ['NO', 'NO', false],
    ],
  )
  assert.throws(
    () => applyAuditPolicy({ comparison }, false, comparison),
    (e) =>
      e instanceof AuditFailure &&
      e.message.includes('[WARNING]') &&
      e.message.includes('Coinbase Exchange'),
  )
  const report = applyAuditPolicy({ comparison }, true, comparison)
  assert.equal(report.audit.exactMatch, false)
  assert.equal(report.audit.status, 'REVISION_OBSERVED')
  assert.equal(report.audit.warnings.length, 1)
  assert.deepEqual(report.audit.changedOutcomes, [])
  assert.deepEqual(await verifyProof(domain, 'BTC', original.closesAt, proof), original)
})

test('If one strike crosses the historical median, even audit mode fails with a critical alert', () => {
  const affected = compareHistory(original, corrected, [
    ...targets,
    { marketId: 3, targetE8: original.priceE8, result: 'YES' },
  ])
  assert.equal(affected.outcomeChanged, true)
  assert.deepEqual(affected.markets[2], {
    marketId: 3,
    targetE8: original.priceE8,
    onChainResult: 'YES',
    signedDecision: 'YES',
    currentDecision: 'NO',
    changed: true,
  })
  for (const audit of [false, true]) {
    assert.throws(
      () => applyAuditPolicy({ comparison: affected }, audit, affected),
      (e) =>
        e instanceof AuditFailure &&
        e.message.includes('[CRITICAL]') &&
        e.message.includes('market(s) 3'),
    )
  }
  assert.throws(
    () => compareHistory(original, corrected, [{ ...targets[0], result: 'NO' }]),
    /contradicts/,
  )
})

test('One revised component with the same median still fails strict mode and all listing audits', () => {
  const sameMedian: Observation = {
    ...original,
    pricesE8: ['4920779000000', original.pricesE8[1], original.pricesE8[2]],
  }
  const settlement = compareHistory(original, sameMedian, targets)
  assert(settlement.revised)
  assert.equal(settlement.median.deltaE8, '0')
  assert.throws(() => applyAuditPolicy({}, false, settlement), AuditFailure)
  const reference = compareHistory(original, sameMedian)
  for (const audit of [true, false]) {
    assert.throws(() => applyAuditPolicy({}, audit, undefined, [reference]), /Listing reference/)
    const equal = compareHistory(original, original, targets)
    assert.equal(applyAuditPolicy({}, audit, equal).audit.status, 'EXACT_MATCH')
  }
})

test('Revision comparison rejects malformed, misaligned or over-dispersed prices', () => {
  const invalid: Observation[] = [
    { ...corrected, asset: 'ETH' },
    { ...corrected, closesAt: corrected.closesAt + 60, observedAt: corrected.observedAt + 60 },
    { ...corrected, priceE8: original.priceE8 },
    { ...corrected, pricesE8: ['1234', corrected.pricesE8[1], corrected.pricesE8[2]] },
  ]
  for (const sample of invalid) assert.throws(() => compareHistory(original, sample, targets))
})

test('An unresponsive venue cannot become a revision or a verified outcome', async (t) => {
  t.mock.method(Date, 'now', () => 1798348000000)
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('local transport detail')
  })
  await assert.rejects(historicalReplay(original, targets), /HISTORY_UNAVAILABLE BTC 1798346700/)
  assert.equal(network.mock.callCount(), 3)
})

test('Revision mode is opt-in and cannot bypass argument guards', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No network allowed')
  })
  assert.equal(parseAuditFlag([]).auditRevisions, false)
  assert.deepEqual(parseAuditFlag(['--audit-revisions', '--pending']), {
    args: ['--pending'],
    auditRevisions: true,
  })
  assert.equal(verificationMode(['--pending']), true)
  assert.throws(() => parseAuditFlag(['--audit-revisions', '--audit-revisions']))
  assert.throws(() => verificationMode(['--no-receipts']))
  for (const args of [
    ['--audit-revisions'],
    ['--audit-revisions', '--fixtures'],
    ['--asset', 'BTC', String(original.closesAt), '--audit-revisions'],
    ['--transaction', '0x1234', '--audit-revisions'],
  ])
    await assert.rejects(checkOracle(args))
  assert.equal(network.mock.callCount(), 0)
})
