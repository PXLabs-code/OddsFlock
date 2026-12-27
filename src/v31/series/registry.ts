import { publicV3, requireV3, type V3Network } from '../../v3/config'
import { catalogue } from '../../v3/catalogue'
import { release } from '../../v3/release'
import { pins } from './pins'
import type { OracleAsset } from '../../v3/oracle'

export const seriesBook = Object.freeze([
  Object.freeze({ slug: 'v3', net: publicV3, catalogue, period: 0, transaction: release.transaction }),
  ...pins.map((pin) =>
    Object.freeze({
      slug: pin.slug,
      net: Object.freeze({ ...publicV3, address: pin.address, block: BigInt(pin.block) }),
      catalogue: pin.catalogue,
      period: pin.period,
      transaction: pin.transaction,
    }),
  ),
])
export type MarketSeries = (typeof seriesBook)[number]
export function seriesBySlug(slug: string) {
  return seriesBook.find((s) => s.slug === slug)
}
export function seriesFor(net: V3Network) {
  const item = seriesBook.find((s) => s.net.address === net.address)
  requireV3(item, 'UNSUPPORTED_DEPLOYMENT', 'Select a published market series.', 404)
  return item
}
export const seriesPath = (slug: string) => (slug === 'v3' ? '/api/v3/' : '/api/v31/series/' + slug + '/')
export function seriesDirectory() {
  return seriesBook.map(({ slug, net, catalogue, transaction, period }) => {
    const pin = pins.find((p) => p.slug === slug)
    const closes = catalogue.map((t) => t.closesAt)
    return {
      slug,
      chainId: net.chainId,
      contract: net.address,
      oracle: net.oracle,
      signer: net.signer,
      deploymentBlock: String(net.block),
      transaction,
      periodSeconds: period || null,
      assets: Array.from(new Set(catalogue.map((t) => t.asset))),
      count: catalogue.length,
      firstCutoff: Math.min(...closes),
      lastCutoff: Math.max(...closes),
      path: seriesPath(slug),
      ...(pin
        ? { factory: pin.factory, batch: pin.batch, termsHash: pin.termsHash, automatic: pin.automatic }
        : {}),
    }
  })
}

// This projection never queries the chain. It lets an agent locate the nearest
// relevant contract without polling every batch or assuming orders are open.
export function nextTerms(asset: OracleAsset, after: number) {
  let closesAt: number | null = null
  const markets: {
    series: string
    contract: V3Network['address']
    marketId: number
    targetE8: string
  }[] = []
  for (const item of seriesBook) {
    for (const [index, term] of item.catalogue.entries()) {
      if (
        term.asset !== asset ||
        term.closesAt <= after ||
        (closesAt !== null && term.closesAt > closesAt)
      )
        continue
      if (term.closesAt !== closesAt) {
        markets.length = 0
        closesAt = term.closesAt
      }
      markets.push({
        series: item.slug,
        contract: item.net.address,
        marketId: index + 1,
        targetE8: term.targetE8,
      })
    }
  }
  return { asset, after, closesAt, termsOnly: true as const, markets }
}
