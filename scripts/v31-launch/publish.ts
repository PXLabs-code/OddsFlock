// Archived, one-time bootstrap for the 2026-12-27 Vibenet edition.
// No arguments performs a read-only dry run, even with a configured wallet.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { getContractAddress, keccak256 } from 'viem'
import { publicV3 as net } from '../../src/v3/config'
import { fetchReporterObservation } from '../../src/v3/oracle'
import { factoryRuntimeHash } from '../../src/v31/contracts'
import { deployFactoryData, createBatchData, termsHash } from '../v31-contracts/deploy'
import { verifyFactory } from '../v31-contracts/verify'
import { client, original, progress, readOnly, snapshot } from './network'
import { ephemeral, guardedRead } from './signer'
import { checkedBatch } from './check'
import { assets, firstHourly, launchPlan, referenceAt, type Edition } from './plan'

async function main() {
  const args = process.argv.slice(2)
  const write = args.length === 1 && args[0] === '--publish-vibenet-test-batches'
  assert(!args.length || write)
  execFileSync(process.execPath, ['scripts/v31-contracts/build.mjs', '--check'], { stdio: 'pipe' })
  const records = 'docs/evidence/v31-publication.json',
    pins = 'src/v31/series/published.json'
  if (write) {
    assert(process.stdin.isTTY, 'Require interactive recovery console')
    assert.deepEqual(JSON.parse(await readFile(pins, 'utf8')), [])
  }
  const tip = await readOnly('Vibenet', original)
  const anchors = []
  for (const asset of assets)
    anchors.push(await readOnly('anchor ' + asset, () => fetchReporterObservation(asset, referenceAt)))
  const plan = launchPlan(anchors)
  const account = ephemeral(),
    publisher = account.from
  const factory = getContractAddress({ from: publisher, nonce: 0n })
  const deployment = deployFactoryData(net.oracle, publisher)
  const estimate = await readOnly('verify factory runtime', async () => {
    const result = await client.call({ account: publisher, data: deployment, gas: 5_900_000n })
    assert(result.data && keccak256(result.data) === factoryRuntimeHash)
    return client.estimateGas({ account: publisher, data: deployment })
  })
  assert(estimate < 5_400_000n)
  progress({
    write,
    chainId: 84538453,
    block: tip.number,
    publisher,
    factory,
    estimate,
    anchors,
    plan: plan.map((s) => ({ slug: s.slug, count: s.rows.length, termsHash: termsHash(s.rows) })),
  })
  if (!write) return
  assert(Number(tip.timestamp) < firstHourly - 2400)
  const edition: Edition = {
    chainId: 84538453,
    oracle: net.oracle,
    signer: net.signer,
    publisher,
    factory,
    anchors,
    transactions: [],
    published: [],
  }
  await writeFile(records, JSON.stringify(edition) + '\n', { flag: 'wx', mode: 0o600 })
  await account.once(39_000_000_000_000_000n)
  const tx = await account.send('factory', deployment)
  assert(tx.created === factory)
  edition.transactions.push(tx)
  await guardedRead('record factory', () => snapshot(records, edition))
  const binding = { oracle: net.oracle, signer: net.signer, publisher }
  for (const [i, s] of plan.entries()) {
    const data = createBatchData(s.period, s.rows)
    await guardedRead('bootstrap ' + s.slug, async () => {
      const verified = await verifyFactory(client, factory, binding)
      assert(verified.batchCount === BigInt(i))
      const r = await client.call({ account: publisher, to: factory, data, gas: 5_950_000n })
      assert(r.data && r.data.length === 66)
    })
    const receipt = await account.send(s.slug, data, factory)
    edition.transactions.push(receipt)
    await guardedRead('record receipt', () => snapshot(records, edition))
    const pin = await guardedRead('terms ' + s.slug, () => checkedBatch(factory, i + 1, s, receipt))
    edition.published.push(pin)
    await guardedRead('record listing', () => snapshot(records, edition))
    progress({
      slug: s.slug,
      contract: pin.address,
      firstCutoff: pin.catalogue[0].closesAt,
      termsHash: pin.termsHash,
    })
  }
  await guardedRead('save static pins', () => snapshot(pins, edition.published))
  progress({ factory, total: edition.published.reduce((n, p) => n + p.catalogue.length, 0), done: true })
}
main().catch((e) => {
  progress({ operation: 'bootstrap failed', category: e instanceof Error ? e.name : 'unknown' })
  process.exitCode = 1
})
