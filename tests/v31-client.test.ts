import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keccak256, zeroHash } from 'viem'
import { createHubClient, createV3Client } from '../packages/agent-client/v3'
import { checkSnapshotData, checkTraffic } from '../packages/agent-client/check-directory'
import { publicEvidence } from '../src/v31/evidence'
import { handleAgentRequest } from '../src/agents/server'
import { published } from '../src/agents/protocol'
import { seriesBook, seriesBySlug } from '../src/v31/series/registry'
import { marketQuestion } from '../src/v3/intent'
import { identity } from '../src/v3/config'
import { observedAt } from '../src/v3/oracle'
import { activity, countHttp } from '../src/v31/directory/activity'
import { localDatabase } from '../src/web3/auth/local'
import { keeperSnapshot } from '../src/v31/keeper/status'
import type { V3Book } from '../src/v3/types'

const local = 'http://127.0.0.1:3219'
const direct: typeof fetch = (url, init) => handleAgentRequest(new Request(url, init), local)
const sdk = createHubClient({ origin: local, fetch: direct })
const fake = (data: unknown) => createHubClient({ origin: local, fetch: async () => Response.json(data) })

test('SDK checks the local contract pins, asset list, series ordering and total count', async () => {
  const result = await sdk.series()
  assert.equal(result.series.length, seriesBook.length)
  assert.equal(
    result.marketCount,
    seriesBook.reduce((n, s) => n + s.catalogue.length, 0),
  )
  const altered = structuredClone(result)
  altered.series[1].assets.reverse()
  altered.series[1].contract = result.series[2].contract
  await assert.rejects(fake(altered).series(), { code: 'DIRECTORY_CHANGED' })
  await assert.rejects(fake({ ...result, marketCount: 0 }).series(), { code: 'DIRECTORY_CHANGED' })
  await assert.rejects(fake({ ...result, series: result.series.toReversed() }).series(), {
    code: 'DIRECTORY_CHANGED',
  })
  for (const s of seriesBook) {
    const contract = await createV3Client({ origin: local, fetch: direct, series: s.slug }).contract()
    assert.equal(contract.contract, s.net.address)
    assert.equal(contract.blockNumber, String(s.net.block))
  }
})
test('web SDK pins each internal strategy including claim order, hashes, and P&L', async () => {
  const summary = await sdk.agents('internal')
  assert.equal(summary.scope, 'internal')
  assert.equal(summary.agents.length, 50)
  for (const row of summary.agents) {
    const data = await sdk.profile(row.id, 'internal')
    assert.equal(data.scope, 'internal')
    assert.equal(data.agent.profitMicro, row.profitMicro)
    if (row.id === 's01') {
      const edited = structuredClone(data)
      edited.agent.curveMicro[1] = '5898000'
      await assert.rejects(fake(edited).profile(row.id, 'internal'), { code: 'REPLAY_CHANGED' })
      await assert.rejects(fake(data).profile('s02', 'internal'), { code: 'REPLAY_CHANGED' })
      await assert.rejects(fake(data).profile(row.address, 'public'))
    }
  }
  await assert.rejects(fake({ ...summary, agents: [] }).agents('internal'), { code: 'REPLAY_CHANGED' })
})
test('status checks the term, threshold, source, outcome, shared proof, clock and derived action', () => {
  const s = seriesBySlug('btc-hour-a')!
  const time = s.catalogue[0].closesAt + 720
  const markets = s.catalogue.map((m, i) => {
    const signed = i < 5
    const price = BigInt(s.catalogue[2].targetE8)
    return {
      ...m,
      marketId: i + 1,
      status: i === 0 ? ('resolved' as const) : i < 5 ? ('closed' as const) : ('open' as const),
      question: marketQuestion(m),
      result: i === 0 ? ('YES' as const) : null,
      yesBps: 5000,
      noBps: 5000,
      yesReserveMicro: '10000000000',
      noReserveMicro: '10000000000',
      collateralMicro: '10000000000',
      volumeMicro: '0',
      candleEndsAt: observedAt(m.closesAt),
      submitBefore: m.closesAt + 86400,
      proofHash: signed ? keccak256('0xab') : zeroHash,
      sourceMarketId: signed ? 1 : 0,
      priceE8: signed ? String(price) : '0',
      observedAt: signed ? observedAt(m.closesAt) : 0,
    }
  })
  const book: V3Book = {
    ...identity(s.net),
    markets,
    count: markets.length,
    totalCollateralMicro: String(10000000000n * BigInt(markets.length)),
    block: { hash: keccak256('0xaa'), height: String(s.net.block + 20n), time },
  }
  const valid = keeperSnapshot(book)
  checkSnapshotData(valid, s)
  for (const change of [
    { state: 'open' },
    { sourceMarketId: 2 },
    { proofHash: keccak256('0xbe') },
    { priceE8: '0' },
    { targetE8: '999' },
    { action: 'voidMarket' },
    { overdueSeconds: 99 },
    { nextCheckAt: null },
    { submitBefore: 0 },
  ]) {
    const copy = structuredClone(valid)
    Object.assign(copy.markets[1], change)
    assert.throws(() => checkSnapshotData(copy, s))
  }
  const copy = structuredClone(valid)
  copy.markets[0].result = 'NO'
  assert.throws(() => checkSnapshotData(copy, s))
  assert.throws(() => checkSnapshotData({ ...valid, nextCheckAt: null }, s))
})
test('HTTP counters reconcile both UTC buckets and channels and exclude wallet data', async () => {
  const db = localDatabase()
  for (const status of [200, 200, 400, 429, 503]) await countHttp(db, 'directory', status, Date.now())
  await countHttp(db, 'mcp', 200, Date.now())
  const stats = await activity(db)
  checkTraffic(stats)
  assert.deepEqual(await fake(stats).activity(), stats)
  await assert.rejects(
    fake({ ...stats, channels: stats.channels.toReversed().concat(stats.channels) }).activity(),
  )
  await assert.rejects(fake({ ...stats, totals: { ...stats.totals, requests: 7 } }).activity())
  await assert.rejects(fake({ ...stats, days: [{ ...stats.days[0], rateLimited: 9 }] }).activity())
  assert.equal((await sdk.agents('public')).summary.wallets, 0)
})
test('evidence separates the verified Vibenet window from the immutable replay', async () => {
  const info = publicEvidence(published)
  assert(info.publication.marketCount >= 160)
  assert.equal(info.replay.chainId, 31337)
  assert.equal(info.replay.trades, 10400)
  assert.equal(info.replay.collateralAfterClaimsMicro, '0')
  assert.equal(info.walletTest.simulatedDenials.length, 3)
  assert(info.walletTest.receipts.length >= 7)
  assert(info.walletTest.receipts.every((r) => r.status === 'confirmed' && r.chainId === 84538453))
  const response = await handleAgentRequest(new Request(published + '/evidence/v31.json'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), info)
  const counts = info.totals
  assert.equal(counts.expected, counts.confirmed + counts.failed + counts.unobserved + counts.voided)
  assert.equal(counts.confirmed, counts.first + counts.shared)
  const text = JSON.stringify(info)
  assert(!/privateKey|secret|calldata|rawTransaction|"transaction":\{/.test(text))
})

test('SDK finds the next cutoff and exact strike set across contracts. Any drift or missing match fails closed', async () => {
  const first = seriesBySlug('btc-hour-a')!
  const after = first.catalogue[0].closesAt - 1
  const next = await sdk.upcoming('BTC', after)
  assert.equal(next.closesAt, after + 1)
  assert.equal(next.markets.length, 5)
  for (const [i, market] of next.markets.entries()) {
    assert.deepEqual(market, {
      series: first.slug,
      contract: first.net.address,
      marketId: i + 1,
      targetE8: first.catalogue[i].targetE8,
    })
  }
  const second = await sdk.upcoming('BTC', after + 1)
  assert.equal(second.closesAt, after + 3601)
  assert.equal(second.markets[0].marketId, 6)
  const last = await sdk.upcoming('BTC', 4102444800)
  assert.equal(last.closesAt, null)
  assert.deepEqual(last.markets, [])
  const reply = await sdk.call('series', { asset: 'BTC', after })
  assert.deepEqual(reply.next, next)
  for (const wrong of [
    { ...next, closesAt: 0 },
    { ...next, markets: next.markets.slice(1) },
    { ...next, markets: next.markets.toReversed() },
    { ...next, markets: next.markets.map((m) => ({ ...m, targetE8: '1' })) },
    { ...next, termsOnly: false },
    undefined,
  ]) {
    await assert.rejects(fake({ ...reply, next: wrong }).upcoming('BTC', after))
  }
  for (const query of [
    'asset=btc',
    'asset=BTC&after=010',
    'after=100',
    'asset=BTC&after=5e2',
    'asset=BTC&after=0',
    'asset=BTC&after=1&after=2',
    'asset=ETH&asset=BTC',
  ]) {
    const response = await direct(local + '/api/v31/series/?' + query)
    assert.equal(response.status, 400, query)
  }
})
