import { isHash, zeroHash, type Address, type Hash } from 'viem'
import { observedAt, reporterDelay } from '../../src/v3/oracle'
import { seriesBySlug } from '../../src/v31/series/registry'
import type {
  Counts,
  VerifiedMarket,
  VerifiedRoll,
  VerifiedSeries,
  VerifiedSnapshot,
} from '../../src/v31/verified'
import { check } from '../v31-keeper/policy'

export type Receipt = {
  series: string
  contract: Address
  marketId: number
  hash: Hash
  block: string
  time: number
  result: 'YES' | 'NO' | 'VOID' | null
  sourceMarketId: number | null
  priceE8: string | null
  proofHash: Hash | null
}

export const baseScope: readonly [string, number, number][] = [
  ['v3', 3, 10],
  ['btc-hour-a', 1, 25],
  ['eth-hour-a', 1, 25],
  ['btc-hour-b', 1, 25],
  ['eth-hour-b', 1, 25],
  ['daily', 1, 2],
  ['weekly', 1, 2],
]
export const hourly = ['btc-hour-20261227-20', 'eth-hour-20261227-20'] as const
export const weekly = ['btc-week-20270104', 'eth-week-20270104'] as const
export function scope(rolling: boolean): readonly [string, number, number][] {
  if (!rolling) return baseScope
  return [...baseScope, ...hourly.map((slug): [string, number, number] => [slug, 1, 5])]
}
export function counts(rows: readonly VerifiedMarket[]): Counts {
  const totals: Counts = {
    expected: rows.length,
    confirmed: 0,
    first: 0,
    shared: 0,
    voided: 0,
    failed: 0,
    unobserved: 0,
  }
  for (const row of rows) {
    totals[row.status]++
    if (row.status === 'confirmed') totals[row.sourceMarketId === row.marketId ? 'first' : 'shared']++
  }
  return totals
}

export function marketRow(slug: string, id: number, tx?: Receipt): VerifiedMarket {
  const source = seriesBySlug(slug)
  const pin = source?.catalogue[id - 1]
  check(source && pin, 'INDEX_UNKNOWN_MARKET')
  const { asset, closesAt } = pin
  const eligibleAt = observedAt(closesAt) + reporterDelay
  const base = { marketId: id, asset, closesAt, eligibleAt }
  const empty = { sourceMarketId: null, priceE8: null, proofHash: null, delaySeconds: null }
  if (!tx)
    return {
      ...base,
      status: 'unobserved',
      result: null,
      hash: null,
      block: null,
      confirmedAt: null,
      ...empty,
    }
  const { hash, block, time, result, sourceMarketId, priceE8, proofHash } = tx
  check(
    tx.series === slug &&
      tx.contract === source.net.address &&
      tx.marketId === id &&
      isHash(hash) &&
      hash !== zeroHash &&
      /^[1-9]\d{0,19}$/.test(block) &&
      BigInt(block) >= source.net.block &&
      Number.isSafeInteger(time) &&
      time > 0,
    'INDEX_RECEIPT_MISMATCH',
  )
  const inclusion = { hash, block, confirmedAt: time }
  if (result === null || result === 'VOID') {
    check(
      !sourceMarketId &&
        (!priceE8 || priceE8 === '0') &&
        (!proofHash || proofHash === zeroHash) &&
        (result === null || time >= closesAt + 86400),
      'INDEX_RECEIPT_MISMATCH',
    )
    return { ...base, status: result === 'VOID' ? 'voided' : 'failed', result, ...inclusion, ...empty }
  }
  const lock = sourceMarketId && source.catalogue[sourceMarketId - 1]
  check(
    lock &&
      lock.asset === asset &&
      lock.closesAt === closesAt &&
      priceE8 &&
      /^[1-9]\d{0,20}$/.test(priceE8) &&
      BigInt(priceE8) <= 10n ** 20n &&
      result === (BigInt(priceE8) >= BigInt(pin.targetE8) ? 'YES' : 'NO') &&
      proofHash &&
      isHash(proofHash) &&
      proofHash !== zeroHash &&
      time >= eligibleAt &&
      (sourceMarketId !== id || time < closesAt + 86400),
    'INDEX_INVALID_LOCK',
  )
  return {
    ...base,
    status: 'confirmed',
    result,
    ...inclusion,
    delaySeconds: time - eligibleAt,
    sourceMarketId,
    priceE8,
    proofHash,
  }
}

export function project(
  receipts: readonly Receipt[],
  verifiedRolls: readonly VerifiedRoll[],
): VerifiedSnapshot {
  const sequence = [...hourly, ...weekly] as readonly string[]
  const rolls = [...verifiedRolls].sort((a, b) => sequence.indexOf(a.slug) - sequence.indexOf(b.slug))
  const byId = new Map<string, Receipt>()
  const hashes = new Set<string>()
  const locks = new Map<string, string>()
  let asOf: number | null = null
  for (const roll of rolls) {
    const pin = seriesBySlug(roll.slug)
    check(
      sequence.includes(roll.slug) &&
        pin &&
        pin.net.address === roll.contract &&
        pin.transaction === roll.hash &&
        pin.net.block === BigInt(roll.block) &&
        roll.marketCount === 5 &&
        !hashes.has(roll.hash),
      'INDEX_ROLL_MISMATCH',
    )
    hashes.add(roll.hash)
    asOf = Math.max(asOf ?? 0, roll.confirmedAt)
  }
  for (const pair of [hourly, weekly]) {
    check(
      pair.every((s) => rolls.some((p) => p.slug === s)) ||
        pair.every((s) => !rolls.some((p) => p.slug === s)),
      'INDEX_PARTIAL_ROLL',
    )
  }
  for (const tx of receipts) {
    const key = tx.series + '#' + tx.marketId
    check(!byId.has(key) && !hashes.has(tx.hash), 'INDEX_DUPLICATE_RECEIPT')
    byId.set(key, tx)
    hashes.add(tx.hash)
    asOf = Math.max(asOf ?? 0, tx.time)
  }
  const series: VerifiedSeries[] = []
  for (const [slug, start, end] of scope(rolls.some((p) => p.slug === hourly[0]))) {
    const entry = seriesBySlug(slug)
    check(entry, 'INDEX_UNKNOWN_SERIES')
    const markets: VerifiedMarket[] = []
    for (let i = start; i <= end; i++) {
      const key = slug + '#' + i
      const row = marketRow(slug, i, byId.get(key))
      byId.delete(key)
      if (row.status === 'confirmed') {
        const domain = row.asset + '@' + row.closesAt
        const lock = row.proofHash + '@' + row.priceE8
        check(!locks.has(domain) || locks.get(domain) === lock, 'INDEX_PRICE_CONFLICT')
        locks.set(domain, lock)
      }
      markets.push(row)
    }
    series.push({ slug, contract: entry.net.address, counts: counts(markets), markets })
  }
  check(!byId.size, 'INDEX_OUTSIDE_SCOPE')
  return {
    format: 'predictx-verified/1',
    chainId: 84538453,
    asOf,
    totals: counts(series.flatMap((s) => s.markets)),
    series,
    rolls,
  }
}
