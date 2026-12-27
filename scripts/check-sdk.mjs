// Run after npm run sdk:build. The downloaded bytes must match our own trusted
// build. The test only imports local code and never creates a key or transaction.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const root = new URL('../public/sdk/', import.meta.url)
const origin = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
const start = performance.now()
const elapsed = () => Math.round(performance.now() - start)
async function get(path) {
  const r = await fetch(origin + path, {
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(25000),
  })
  assert.equal(r.status, 200, path + ' returned ' + r.status)
  // The public Cloudflare edge may add its own bot-management cookie.
  assert(r.headers.getSetCookie().every((c) => c.startsWith('__cf_bm=')))
  return r
}
async function download(v) {
  const name = v + '.mjs'
  const [local, cdn, sum] = await Promise.all([
    readFile(new URL(name, root)),
    get('/sdk/' + name),
    get('/sdk/' + name + '.sha256'),
  ])
  const hash = createHash('sha256').update(local).digest('hex')
  assert.equal(await sum.text(), hash + '  ' + name + '\n')
  assert.match(cdn.headers.get('content-type'), /^text\/javascript/)
  assert(Buffer.from(await cdn.arrayBuffer()).equals(local))
  return hash
}
async function readAll() {
  // Pin all discovery targets to the known service, even when the index is replaced.
  const index = await (await get('/llms.txt')).text()
  for (const path of [
    '/sdk/v3.mjs',
    '/evidence/v3.json',
    '/openapi.json',
    '/api/v3/markets/?status=open',
  ])
    assert(index.includes('(' + origin + path + ')'), 'Missing public entry: ' + path)
  const discoveredMs = elapsed()
  const sha256 = await download('v3')
  const downloadedMs = elapsed()
  const { publicV3, createV3Client, inspectV3Receipt } = await import('../public/sdk/v3.mjs')
  const px = createV3Client()
  const markets = (await px.markets()).markets
  const firstReadMs = elapsed()
  const m = markets.find((r) => r.status === 'open' && r.closesAt > Date.now() / 1000 + 180)
  assert(m, 'No eligible market remains')
  const order = { marketId: m.marketId, action: 'buy', side: 'YES', shares: 1 }
  const quote = await px.quote(order)
  const firstQuoteMs = elapsed()
  assert(BigInt(quote.amountMicro) > 0n)
  const manifest = await (await get('/evidence/v3.json')).json()
  assert.equal(manifest.publicNetwork.contract, publicV3.address)
  assert.equal(manifest.publicNetwork.marketCount, markets.length)
  assert.equal(manifest.client.module, origin + '/sdk/v3.mjs')
  assert.equal(manifest.isolatedRuns.chainId, 31337)
  // An incomplete manifest must not quietly turn verification into an empty loop.
  const loadRecord = async (path) =>
    JSON.parse(await readFile(new URL('../docs/' + path, import.meta.url), 'utf8'))
  const [release, signed, replay] = await Promise.all([
    loadRecord('v3-deployment.json'),
    loadRecord('evidence/btc-vibenet.json'),
    loadRecord('evidence/v3-summary.json'),
  ])
  const network = manifest.publicNetwork
  const [oracle, market, ...samples] = release.transactions
  assert.equal(network.marketDeployment, market.hash)
  assert.equal(network.oracleDeployment, oracle.hash)
  assert.equal(network.marketCount, release.catalogue.length)
  assert.equal(network.chainId, release.chainId)
  assert.equal(network.archivedObservation.proof, signed.proof)
  assert.equal(network.archivedObservation.proofHash, signed.proofHash)
  const receiptKey = ({ action, hash }) => ({ action, hash })
  assert.equal(samples.length, 6)
  assert.deepEqual(network.transactions.map(receiptKey), samples.map(receiptKey))
  assert.equal(manifest.isolatedRuns.replay.archiveSHA256, replay.sha256)
  assert.equal(manifest.isolatedRuns.replay.buysAndSells, replay.trades)
  assert.equal(manifest.isolatedRuns.replay.signedTransactions, replay.signedTransactions)
  assert.equal(manifest.isolatedRuns.trials.runs.length, 3)
  const ethSha256 = await download('v2')
  const v2 = await import('../public/sdk/v2.mjs')
  assert.equal((await v2.createAgentClient().contract()).chainId, publicV3.chainId)
  const references = await (await get('/api/v3/reference/')).json()
  const checks = references.sources.map(({ name, status, httpStatus }) => ({ name, status, httpStatus }))
  console.log({
    sha256,
    ethSha256,
    discoveredMs,
    downloadedMs,
    firstReadMs,
    firstQuoteMs,
    markets: markets.length,
    marketId: m.marketId,
    amountMicro: quote.amountMicro,
    block: quote.block.height,
    broadcast: false,
    checks,
  })
  assert(references.ok, 'The reference candles could not all be verified')
  for (const sample of manifest.publicNetwork.transactions) {
    const r = await px.receipt({ hash: sample.hash })
    assert.equal(r.status, 'confirmed')
    assert.equal(String(r.inclusion.height), samples.find((s) => s.hash === sample.hash).block)
    assert.equal(r.action, sample.action === 'settleShared' ? 'settle' : sample.action)
    assert.equal(sample.receipt, origin + '/api/v3/receipt/?hash=' + sample.hash)
    if (sample.action === 'settle' || sample.action === 'settleShared') {
      const rpc = await inspectV3Receipt(sample.hash, publicV3)
      const archived = manifest.publicNetwork.archivedObservation
      assert.equal(rpc.inclusion.hash, r.inclusion.hash)
      assert.equal(rpc.priceE8, archived.priceE8)
      assert.equal(rpc.proofHash, archived.proofHash)
      assert.equal(rpc.sourceMarketId, archived.sourceMarket)
      if (sample.action === 'settle') {
        assert.equal(rpc.proof, archived.proof)
        assert.equal(rpc.hash, archived.lockingTransaction)
      } else assert.equal(rpc.proof, undefined)
    }
    console.log(sample.action, r.hash, r.inclusion.height)
  }
  const archived = manifest.publicNetwork.archivedObservation
  if (archived) {
    const review = await px.recheck({ marketId: archived.sourceMarket })
    assert.equal(review.proofHash, archived.proofHash)
    assert.equal(review.priceE8, archived.priceE8)
    console.log(
      'Recheck',
      review.status,
      'signed',
      review.priceE8,
      'current',
      review.recheckedPriceE8,
      'resultChanged',
      review.resultChanged,
    )
    assert.equal(review.resultChanged, false)
  }
  assert(firstQuoteMs < 600000)
}
readAll().catch((e) => {
  console.error(e?.code || e?.name, e?.message || 'Check failed')
  process.exitCode = 1
})
