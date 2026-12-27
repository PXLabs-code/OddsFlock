import assert from 'node:assert/strict'
import { test } from 'node:test'
import { numberToHex, zeroHash } from 'viem'
import { published } from '../src/agents/protocol'
import { identity } from '../src/v3/config'
import { observedAt, reporterDelay } from '../src/v3/oracle'
import type { V3Receipt } from '../src/v3/types'
import type { KeeperMarket } from '../src/v31/keeper/status'
import { seriesBySlug } from '../src/v31/series/registry'
import { publicEvidence } from '../src/v31/evidence'
import { archiveState, settlementMetrics } from '../src/v31/verified/metrics'
import { project, type Receipt } from '../scripts/v31-index/project'
import { checkSiteEvidence } from '../scripts/v31-index/gate'
import { compareSettlement } from '../packages/agent-client/settlement'
import { inspectSettlement } from '../packages/agent-client/v3'

const digest = (n: number) => numberToHex(n, { size: 32 })
const slug = 'btc-hour-a'
const group = seriesBySlug(slug)!
const row = group.catalogue[0]
const eligible = observedAt(row.closesAt) + reporterDelay
function line(marketId: number): Receipt {
  const terms = group.catalogue[marketId - 1]
  assert.equal(terms.closesAt, row.closesAt)
  return {
    series: slug,
    contract: group.net.address,
    marketId,
    hash: digest(marketId + 10),
    block: String(group.net.block + BigInt(marketId)),
    time: eligible + 3 * marketId,
    sourceMarketId: 1,
    proofHash: digest(2),
    priceE8: row.targetE8,
    result: BigInt(row.targetE8) >= BigInt(terms.targetE8) ? 'YES' : 'NO',
  }
}
const data = project([line(1), line(2), line(3)], [])
const series = (d: typeof data) => d.series.find((s) => s.slug === slug)!
const sample = series(data).markets[1]
const live: KeeperMarket = {
  asset: row.asset,
  closesAt: row.closesAt,
  marketId: 2,
  targetE8: group.catalogue[1].targetE8,
  state: 'resolved',
  result: 'NO',
  priceE8: row.targetE8,
  action: null,
  proofHash: digest(2),
  candleEndsAt: observedAt(row.closesAt),
  submitBefore: row.closesAt + 86400,
  sourceMarketId: 1,
  eligibleAt: eligible,
  nextCheckAt: null,
  overdueSeconds: 0,
}
const head = { time: eligible + 20, height: String(group.net.block + 20n), hash: digest(100) }
function included(id: number): V3Receipt {
  const claim = line(id)
  return {
    ...identity(group.net),
    block: head,
    action: 'settle',
    status: 'confirmed',
    marketId: id,
    hash: claim.hash,
    inputHash: digest(8),
    from: group.net.signer,
    gasPaidWei: '100',
    burnedMicro: '1',
    inclusion: { time: claim.time, height: claim.block, hash: digest(100 + id) },
    confirmations: String(21 - id),
    result: claim.result!,
    sourceMarketId: claim.sourceMarketId!,
    priceE8: claim.priceE8!,
    proofHash: claim.proofHash!,
    observedAt: live.candleEndsAt,
    ...(id === 1 ? { proof: '0x12' as const } : {}),
  }
}
// The reader here is a stand-in for the already validated receipt returned by
// the authenticated client. RPC inclusion and proof recovery use separate EVM tests.
test('archive compares shared settles with their first lock in that contract', async () => {
  const calls: string[] = []
  const check = () =>
    compareSettlement(data, slug, 2, async (hash, pin) => {
      assert.equal(pin, group)
      calls.push(hash)
      return included(hash === line(1).hash ? 1 : 2)
    })
  const matched = await check()
  assert.equal(matched.receipt.result, 'NO')
  assert.equal(matched.source.result, 'YES')
  assert.deepEqual(calls, [line(1).hash, line(2).hash])
  assert.equal((await compareSettlement(data, slug, 1, async () => included(1))).source.marketId, 1)
  for (const patch of [
    { hash: digest(123) },
    { result: 'YES' as const },
    { status: 'failed' as const },
    { proofHash: zeroHash },
    { sourceMarketId: 2 },
    { confirmations: '1' },
    { inclusion: included(1).inclusion },
    { priceE8: '1' },
    { contract: group.net.oracle },
    { proof: '0xff' as const },
    { action: 'sell' as const },
  ]) {
    await assert.rejects(
      compareSettlement(data, slug, 2, async (hash) =>
        hash === line(1).hash ? included(1) : { ...included(2), ...patch },
      ),
    )
  }
})

test('the public SDK rejects invalid or missing claims before any network access', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw Error('offline')
  })
  for (const patch of [
    { hash: 'not a hash' },
    { proofHash: digest(999) },
    { result: 'YES' },
    { status: 'failed' },
    { block: '3' },
    { asset: 'XRP' },
    { eligibleAt: 1 },
    { delaySeconds: 0 },
    { confirmedAt: 1 },
    { sourceMarketId: 5 },
    { sourceMarketId: 3 },
    { hash: line(1).hash },
    { priceE8: '1' },
  ]) {
    const doc = structuredClone(data)
    Object.assign(series(doc).markets[1], patch)
    await assert.rejects(inspectSettlement(doc, slug, 2))
  }
  for (const doc of [
    null,
    { ...data, chainId: 10 },
    { ...data, series: [series(data), series(data)] },
    { ...data, series: [{ ...series(data), contract: group.net.oracle }] },
  ])
    await assert.rejects(inspectSettlement(doc, slug, 2))
  await assert.rejects(inspectSettlement(data, slug, 9))
  await assert.rejects(inspectSettlement(data, 'unlisted', 1))
  assert.equal(network.mock.callCount(), 0)
})
test('distinct asset/cutoff counts and nearest rank times ignore missing evidence', () => {
  assert.deepEqual(settlementMetrics(project([], [])), {
    assetCutoffs: 0,
    delaySamples: 0,
    p50Seconds: null,
    p95Seconds: null,
    maxSeconds: null,
  })
  assert.deepEqual(settlementMetrics(data), {
    assetCutoffs: 1,
    delaySamples: 3,
    p50Seconds: 6,
    p95Seconds: 9,
    maxSeconds: 9,
  })
  assert.equal(archiveState(sample, live, head), 'verified')
  assert.equal(archiveState(undefined, live, head), 'outside')
  assert.equal(archiveState(series(project([], [])).markets[1], live, head), 'pending')
  assert.equal(archiveState({ ...sample, status: 'failed' }, live, head), 'failed')
  for (const patch of [
    { sourceMarketId: 3 },
    { asset: 'ETH' },
    { priceE8: '0' },
    { proofHash: zeroHash },
    { result: 'YES' as const },
  ]) {
    assert.equal(archiveState(sample, { ...live, ...patch }, head), 'mismatch')
  }
  assert.equal(archiveState(sample, live, { ...head, time: eligible }), 'mismatch')
})
test('a consistent but incomplete release can pass publication checks only', () => {
  const doc = publicEvidence(published)
  checkSiteEvidence(doc, false)
  const preview = { ...doc, ...data, measurements: { ...doc.measurements, ...settlementMetrics(data) } }
  checkSiteEvidence(preview, false)
  assert.throws(() => checkSiteEvidence(preview, true))
  assert.throws(() =>
    checkSiteEvidence({ ...preview, totals: { ...preview.totals, confirmed: 122 } }, false),
  )
  assert.throws(() =>
    checkSiteEvidence({ ...preview, measurements: { ...preview.measurements, assetCutoffs: 3 } }, false),
  )
  if (doc.totals.confirmed === 122 && doc.rolls.length === 4 && doc.walletTest.phase === 'complete') {
    checkSiteEvidence(doc, true)
    for (const patch of [{ phase: 'holding' }, { receipts: doc.walletTest.receipts.slice(0, 8) }])
      assert.throws(() =>
        checkSiteEvidence({ ...doc, walletTest: { ...doc.walletTest, ...patch } }, true),
      )
  }
})
