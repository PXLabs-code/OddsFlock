// Read-only verification of the complete edition. Never imports signer.ts.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fetchReporterObservation } from '../../src/v3/oracle'
import { pins } from '../../src/v31/series/pins'
import { assets, referenceAt, type Edition } from './plan'
import { checkPublisher, checkBootMarket } from './check'
import { original, progress, readOnly } from './network'

async function main() {
  const args = process.argv.slice(2)
  assert(!args.length || (args.length === 1 && args[0] === '--refresh-references'))
  const e: Edition = JSON.parse(await readFile('docs/evidence/v31-publication.json', 'utf8'))
  const tip = await readOnly('ledger', original)
  await readOnly('factory', () => checkPublisher(e))
  assert.deepEqual(
    pins.filter((p) => !p.automatic),
    e.published,
  )
  const closed = new Set<string>()
  let count = 0
  for (let i = 0; i < e.published.length; i++) {
    const p = await readOnly(e.published[i].slug, () => checkBootMarket(e, i))
    count += p.catalogue.length
    p.catalogue.forEach((m) => closed.add(m.asset + '@' + m.closesAt))
    progress({
      series: p.slug,
      transaction: p.transaction,
      contract: p.address,
      markets: p.catalogue.length,
      termsHash: p.termsHash,
    })
  }
  let revised = 0
  if (args.length)
    for (const [i, asset] of assets.entries()) {
      const latest = await readOnly('prices ' + asset, () => fetchReporterObservation(asset, referenceAt))
      const prior = e.anchors[i]
      const exact = latest.pricesE8.every((x, j) => x === prior.pricesE8[j])
      if (!exact) revised++
      progress({ reference: asset, exact, published: prior.pricesE8, now: latest.pricesE8 })
    }
  progress({
    factory: e.factory,
    chainId: e.chainId,
    block: tip.number,
    bootstrapMarkets: count,
    distinctAssetCutoffs: closed.size,
    publishedTermsMatch: true,
    refreshed: args.length > 0,
    referenceChanges: args.length ? revised : null,
    note: 'Listing reference prices are not settlement evidence.',
  })
}
main().catch(() => {
  console.error('V3.1 publication could not be verified.')
  process.exitCode = 1
})
