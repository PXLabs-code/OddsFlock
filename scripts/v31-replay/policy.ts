// Policy inputs stop at the archived opening candle, the strike and the current
// AMM. Neither settlement observations nor scores are arguments to a strategy.
import assert from 'node:assert/strict'
import type { Address, Hash } from 'viem'
import type { Observation } from '../../src/v3/oracle'

const families = ['Axis', 'Band', 'Venue', 'Depth', 'Range'] as const
export const walletCount = 50
export const maxShares = 60
export const perPoolBudget = 3_200_000_000n

export function profile(i: number) {
  assert(Number.isInteger(i) && i >= 0 && i < walletCount)
  const family = families[i % families.length]
  const n = Math.floor(i / families.length)
  return {
    id: 's' + String(i + 1).padStart(2, '0'),
    name: family + ' ' + String(n + 1).padStart(2, '0'),
    family,
    n,
  }
}
export type Pick = ReturnType<typeof predict>
const bound = (min: number, n: number, max: number) => Math.min(max, Math.max(min, n))
const relative = (p: bigint, ref: bigint) => Number(((p - ref) * 1000000n) / ref) / 100

/** Ten predeclared profiles per family. The degree of dispersion and prior
 * directional bias vary by profile. Market prices are integer basis points. */
export function predict(i: number, open: Observation, target: bigint, poolBps: number) {
  const { family, n } = profile(i)
  const base = BigInt(open.priceE8)
  const entries = open.pricesE8.map((v) => relative(BigInt(v), base))
  const spread = Math.max(...entries) - Math.min(...entries)
  const width = 35 + 12 * n
  const bias = (((n * 7) % 11) - 5) * 9
  const distance = relative(base, target) + bias
  const cdf = (gap: number, width: number) => 5000 + (5000 * gap) / (width + Math.abs(gap))
  let p: number
  switch (family) {
    case 'Axis':
      p = cdf(distance, width)
      break
    case 'Band':
      p = 5000 + (3800 * distance) / (width + 75)
      break
    case 'Venue':
      p =
        entries.reduce(
          (sum, offset, k) => sum + cdf(distance + offset, width) * (k === n % 3 ? 2 : 1),
          0,
        ) / 4
      break
    case 'Depth':
      p = (cdf(distance, width) * (9 - n / 2) + poolBps * (1 + n / 2)) / 10
      break
    case 'Range':
      p = cdf(distance, width + spread * (3 + n))
      break
  }
  const yesBps = bound(100, Math.round(p), 9900)
  const conviction = Math.abs(yesBps - 5000)
  const edge = Math.abs(yesBps - poolBps)
  const shares = bound(8, 8 + n + Math.floor(conviction / 190) + Math.floor(edge / 460), maxShares)
  return { yesBps, side: yesBps >= 5000 ? ('YES' as const) : ('NO' as const), shares, poolBps }
}

export function trim(i: number, p: Pick, poolBps: number) {
  const direction = p.side === 'YES' ? 1 : -1
  const shift = (poolBps - p.poolBps) * direction
  // Sell a larger slice when other agents bid our side up or conviction is low.
  const percent = bound(
    18,
    33 + profile(i).n * 2 + Math.trunc(shift / 20) - Math.trunc(Math.abs(p.yesBps - 5000) / 250),
    78,
  )
  return bound(1, Math.floor((p.shares * percent) / 100), p.shares - 1)
}

// Rotate queue priority to avoid granting a single trader the first fill.
export function queue(size: number, index: number, sell: boolean) {
  const start = (index * 17 + (sell ? 23 : 0)) % size
  const entries = Array.from({ length: size }, (_, j) => (j * 13 + start) % size)
  assert.equal(new Set(entries).size, size)
  return entries
}

/** Independent signed forecast bound to the precise local buy and prior block. */
export function commitment(
  contract: Address,
  marketId: number,
  pick: Pick,
  parent: Hash,
  inputHash: Hash,
) {
  return {
    domain: {
      name: 'PredictX internal forecast',
      version: '3.1',
      chainId: 31337,
      verifyingContract: contract,
    },
    primaryType: 'Forecast',
    types: {
      Forecast: [
        { name: 'marketId', type: 'uint256' },
        { name: 'yesBps', type: 'uint256' },
        { name: 'poolBps', type: 'uint256' },
        { name: 'parent', type: 'bytes32' },
        { name: 'inputHash', type: 'bytes32' },
      ],
    },
    message: {
      marketId: BigInt(marketId),
      yesBps: BigInt(pick.yesBps),
      poolBps: BigInt(pick.poolBps),
      parent,
      inputHash,
    },
  } as const
}
