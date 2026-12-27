import assert from 'node:assert/strict'
import { stringToHex } from 'viem'
import {
  oracleAssets,
  parseObservation,
  fetchObservation,
  type Observation,
  type OracleAsset,
} from '../src/v3/oracle'

export type Listing = { asset: OracleAsset; targetE8: string; closesAt: number }
export function terms(prices: Observation[], opening: number) {
  assert.equal(prices.length, oracleAssets.length)
  assert(Number.isSafeInteger(opening) && opening > 0)
  const minute = Math.floor(opening / 60) * 60
  const session = Math.ceil(opening / 3600) * 3600
  const listing = (index: number, closesAt: number, bps: number): Listing => {
    const { asset, priceE8, observedAt } = parseObservation(prices[index])
    assert(asset === oracleAssets[index] && observedAt === prices[0].observedAt)
    assert(observedAt <= opening - 30 && observedAt >= opening - 1800)
    // Round strikes to four significant decimal digits without float arithmetic.
    const n = (BigInt(priceE8) * BigInt(10000 + bps)) / 10000n
    const step = 10n ** BigInt(Math.max(0, n.toString().length - 4))
    const target = ((n + step / 2n) / step) * step
    assert(target > 0n && target <= 10n ** 20n)
    return { asset, targetE8: String(target), closesAt }
  }
  const proofAt = minute + 30 * 60
  return [
    listing(0, proofAt, -150),
    listing(0, proofAt, 150),
    ...[1, 7, 30, 90].flatMap((days, j) =>
      oracleAssets.map((_, i) =>
        listing(i, session + days * 86400, (i % 2 === 0 ? 1 : -1) * [50, -200, 500, -1000][j]),
      ),
    ),
  ]
}
export const deploymentArgs = (catalogue: readonly Listing[]) =>
  catalogue.map(({ asset, targetE8, closesAt }) => ({
    asset: stringToHex(asset, { size: 32 }),
    target: BigInt(targetE8),
    closesAt: BigInt(closesAt),
  }))
export async function references() {
  // Do not mix timestamps if any source is unavailable. Strike evidence is separate from settlement.
  const now = Math.floor(Date.now() / 60000) * 60
  for (const lag of [5, 10, 15]) {
    const prices: Observation[] = []
    try {
      for (let i = 0; i < oracleAssets.length; i += 2) {
        prices.push(
          ...(await Promise.all(
            oracleAssets.slice(i, i + 2).map((a) => fetchObservation(a, now - lag * 60)),
          )),
        )
      }
      return prices
    } catch {
      console.error('Incomplete reference at ' + new Date((now - lag * 60) * 1000).toISOString())
    }
  }
  throw Error('No complete reference snapshot. No deployment.')
}
