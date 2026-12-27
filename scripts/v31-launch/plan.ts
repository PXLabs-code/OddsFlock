import assert from 'node:assert/strict'
import { hexToString, type Address, type Hash } from 'viem'
import { catalogue } from '../../src/v3/catalogue'
import { parseObservation, type Observation } from '../../src/v3/oracle'
import { definition, nextTerms, termsHash, type Definition, type Period } from '../v31-contracts/deploy'
import type { Pin } from '../../src/v31/series/pins'

export const referenceAt = Date.parse('2026-12-27T05:30:00Z') / 1000
export const firstHourly = Date.parse('2026-12-27T10:00:00Z') / 1000
export const firstMidnight = Date.parse('2026-12-28T00:00:00Z') / 1000
export const assets = ['BTC', 'ETH'] as const
export type Listing = { slug: string; period: Period; rows: Definition[] }
export type RecordTx = {
  kind: string
  hash: Hash
  from: Address
  to: Address | null
  created: Address | null
  block: string
  blockHash: Hash
  nonce: number
  gasUsed: string
  gasPrice: string
  inputHash: Hash
  time: number
}
export type Edition = {
  chainId: 84538453
  factory: Address
  publisher: Address
  oracle: Address
  signer: Address
  anchors: Observation[]
  transactions: RecordTx[]
  published: Pin[]
}

export function launchPlan(anchors: readonly Observation[]) {
  assert.equal(anchors.length, assets.length)
  const prices = assets.map((asset, i) => {
    const value = parseObservation(anchors[i])
    assert(value.asset === asset && value.closesAt === referenceAt)
    return BigInt(value.priceE8)
  })
  const result: Listing[] = []
  for (let start = 0; start < 10; start += 5) {
    assets.forEach((asset, i) => {
      const rows = Array.from({ length: 5 }, (_, hour) =>
        nextTerms(asset, prices[i], BigInt(firstHourly + (start + hour - 1) * 3600), 3600),
      ).flat()
      result.push({
        slug: asset.toLowerCase() + '-hour-' + (start === 0 ? 'a' : 'b'),
        period: 3600,
        rows,
      })
    })
  }
  // Each UTC date has independent BTC and ETH observations. A blank slot
  // on the following Monday is reserved for permissionless weekly roll.
  result.push({
    slug: 'daily',
    period: 86400,
    rows: Array.from({ length: 10 }, (_, day) =>
      assets.map((asset, i) => definition(asset, prices[i], BigInt(firstMidnight + day * 86400))),
    ).flat(),
  })
  result.push({
    slug: 'weekly',
    period: 604800,
    rows: [0, 2, 3].flatMap((week) =>
      assets.map((asset, i) =>
        definition(asset, (prices[i] * 105n) / 100n, BigInt(firstMidnight + week * 604800)),
      ),
    ),
  })
  const seen = new Set(catalogue.map((x) => [x.asset, x.targetE8, x.closesAt].join(':')))
  for (const { rows, period } of result) {
    assert(rows.length > 0 && rows.length <= 25)
    for (const row of rows) {
      const tuple = [hexToString(row.asset, { size: 32 }), row.target, row.closesAt].join(':')
      assert(!seen.has(tuple) && row.closesAt % BigInt(period) === BigInt(period === 604800 ? 345600 : 0))
      seen.add(tuple)
    }
  }
  return result
}

export function toPin(
  factory: Address,
  batch: number,
  listing: Listing,
  markets: Address,
  receipt: RecordTx,
  automatic = false,
): Pin {
  return {
    slug: listing.slug,
    address: markets,
    block: receipt.block,
    transaction: receipt.hash,
    factory,
    batch,
    period: listing.period,
    automatic,
    termsHash: termsHash(listing.rows),
    catalogue: listing.rows.map((d) => ({
      asset: hexToString(d.asset, { size: 32 }),
      targetE8: String(d.target),
      closesAt: Number(d.closesAt),
    })),
  }
}
