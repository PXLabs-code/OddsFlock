import assert from 'node:assert/strict'
import { seed, unit } from './plan'
import { maxShares } from './policy'
export function emptyPool() {
  return { yesReserve: seed, noReserve: seed, collateral: seed, volume: 0n }
}
export type Pool = ReturnType<typeof emptyPool>
export function odds(p: Pool) {
  const total = p.yesReserve + p.noReserve
  return Number((10000n * p.noReserve + total / 2n) / total)
}
/** Independent adjacent-integer proof. A buyer paying one micro less or a seller
 * receiving one more would violate k. No SDK or Solidity binary search reused. */
export function checkPrice(p: Pool, yes: boolean, buy: boolean, shares: number, amount: bigint) {
  assert(Number.isSafeInteger(shares) && shares > 0 && shares <= maxShares)
  const q = BigInt(shares) * unit
  assert(amount > 0n && (buy ? amount <= q : amount < q))
  const a = yes ? p.yesReserve : p.noReserve
  const b = yes ? p.noReserve : p.yesReserve
  const x = buy ? a + amount - q : a + q - amount
  const y = buy ? b + amount : b - amount
  assert(x > 0n && y > 0n && x * y >= a * b)
  assert((x - 1n) * (y - 1n) < a * b)
  p.yesReserve = yes ? x : y
  p.noReserve = yes ? y : x
  p.volume += amount
  p.collateral += buy ? amount : -amount
  assert(p.collateral >= p.yesReserve && p.collateral >= p.noReserve)
}
