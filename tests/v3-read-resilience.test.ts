import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BaseError, ContractFunctionRevertedError, keccak256 } from 'viem'
import { verifyProof, sourceUrls, parseObservation, reporterDelay } from '../src/v3/oracle'
import { ServiceError } from '../src/agents/protocol'
import { executeV3 } from '../src/v3/execute'
import { V3Reader } from '../src/v3/reader'
import { handleAgentRequest } from '../src/agents/server'
import { catalogue } from '../src/v3/catalogue'
import { examples } from '../src/v3/examples'
import { publicV3 } from '../src/v3/config'
import { readClient } from '../src/eth/rpc'

test('only transient upstream reads may restart a V3 snapshot, once', async (t) => {
  const transient = new BaseError('Temporary upstream read failure')
  const fail = new ServiceError('UNVERIFIED_MARKET', 'Market mismatch', 422)
  const reverted = new ContractFunctionRevertedError({ abi: [], functionName: 'buy' })
  const open = t.mock.method(V3Reader, 'open', async () => {
    throw transient
  })
  await assert.rejects(executeV3('markets', {}), (err) => err === transient)
  assert.equal(open.mock.callCount(), 2)
  for (const error of [
    fail,
    reverted,
    new BaseError('Nested', { cause: reverted }),
    new Error('Unexpected'),
  ]) {
    open.mock.mockImplementationOnce(async () => {
      throw error
    })
    const before = open.mock.callCount()
    await assert.rejects(executeV3('markets', {}), (err) => err === error)
    assert.equal(open.mock.callCount(), before + 1)
  }
  assert(!('sendRawTransaction' in readClient()))
  assert(!('sendTransaction' in readClient()))
  assert(!('signMessage' in readClient()))
})

test('the public evidence directory separates isolated benchmarks from public transactions', async () => {
  const origin = 'https://agent.example'
  const read = async (path: string) => handleAgentRequest(new Request(origin + path), origin)
  const doc = await (await read('/evidence/v3.json')).json()
  assert.equal(doc.publicNetwork.chainId, publicV3.chainId)
  assert.equal(doc.publicNetwork.contract, publicV3.address)
  assert.equal(doc.publicNetwork.marketCount, catalogue.length)
  assert.equal(doc.publicNetwork.transactions.length, examples.length)
  for (const { action, hash } of examples) {
    const row = doc.publicNetwork.transactions.find((t: { action: string }) => t.action === action)
    assert.equal(row.verify, origin + '/verify/?hash=' + hash)
    assert.equal(row.receipt, origin + '/api/v3/receipt/?hash=' + hash)
  }
  const saved = doc.publicNetwork.archivedObservation
  assert.equal(saved.lockingTransaction, examples.find((row) => row.action === 'settle')?.hash)
  assert.equal(keccak256(saved.proof), saved.proofHash)
  const o = await verifyProof(publicV3, 'BTC', catalogue[0].closesAt, saved.proof)
  assert.equal(o.priceE8, saved.priceE8)
  assert.equal(o.observedAt, saved.observedAt)
  assert.deepEqual(
    o.pricesE8,
    saved.sources.map((s: { priceE8: string }) => s.priceE8),
  )
  assert.deepEqual(
    sourceUrls('BTC', catalogue[0].closesAt),
    saved.sources.map((s: { url: string }) => s.url),
  )
  assert(
    BigInt(o.priceE8) >= BigInt(catalogue[0].targetE8) &&
      BigInt(o.priceE8) < BigInt(catalogue[1].targetE8),
  )
  const r = saved.historicalRecheck
  assert.equal(doc.publicNetwork.pricing.currentReporterDelaySeconds, reporterDelay)
  assert.equal(doc.publicNetwork.pricing.contractDelaySeconds, 30)
  assert.equal(r.proofHash, saved.proofHash)
  assert.equal(r.status, 'revised')
  assert.equal(r.resultChanged, false)
  assert.equal(r.priceE8, parseObservation(r).priceE8)
  assert.equal(r.pricesE8[0], '4917028000000')
  assert.equal(r.deltaE8, String(BigInt(r.priceE8) - BigInt(saved.priceE8)))
  assert.deepEqual(r.marketIds, [1, 2])
  for (const id of r.marketIds) {
    assert.equal(r.live[id - 1], origin + '/api/v3/recheck/?marketId=' + id)
    assert.equal(
      BigInt(r.priceE8) >= BigInt(catalogue[id - 1].targetE8),
      BigInt(saved.priceE8) >= BigInt(catalogue[id - 1].targetE8),
    )
  }
  assert((await (await read('/skill.md')).text()).includes('v3_recheck_prices'))
  assert.equal(doc.isolatedRuns.chainId, 31337)
  assert.equal(doc.isolatedRuns.trials.runs.length, 3)
  assert(doc.isolatedRuns.trials.runs.every((r: { firstBuyMs: number }) => r.firstBuyMs < 600000))
  assert.equal(doc.isolatedRuns.replay.buysAndSells, 1020)
  assert.equal(doc.isolatedRuns.replay.collateralAfterClaimsMicro, '0')
  assert.equal((await read('/api/v3/reference/?marketId=1')).status, 400)
  assert.equal((await read('/api/v3/reference/?url=anything')).status, 400)
  assert.match(await (await read('/sitemap.xml')).text(), /en\/verify\//)
  for (const path of ['/llms.txt', '/skill.md', '/llms-full.txt']) {
    const content = await (await read(path)).text()
    assert(content.includes('/sdk/v3.mjs'))
    assert(!content.includes('github.com/PXLabs-code'))
  }
})
