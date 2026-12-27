import { isHash, zeroHash, type Hash } from 'viem'
import { isRecord } from '../../src/agents/protocol'
import { requireV3 as check } from '../../src/v3/config'
import { observedAt, reporterDelay } from '../../src/v3/oracle'
import { inspectV3Receipt } from '../../src/v3/receipt'
import type { V3Receipt } from '../../src/v3/types'
import { seriesBySlug, type MarketSeries } from '../../src/v31/series/registry'

// An untrusted evidence file may supply transaction IDs, never a network,
// RPC URL, contract or authorization. Only the selected price lock and
// requested settlement are attested. No whole-file trust is inferred.
function claim(markets: unknown[], series: MarketSeries, marketId: number) {
  check(Number.isSafeInteger(marketId) && marketId >= 1 && marketId <= series.catalogue.length)
  const terms = series.catalogue[marketId - 1]
  const rows = markets.filter((m) => isRecord(m) && m.marketId === marketId)
  const m: unknown = rows[0]
  check(rows.length === 1 && isRecord(m))
  const eligible = observedAt(terms.closesAt) + reporterDelay
  const { sourceMarketId, hash, proofHash, priceE8, confirmedAt, block, result } = m
  check(
    m.status === 'confirmed' &&
      m.closesAt === terms.closesAt &&
      m.asset === terms.asset &&
      m.eligibleAt === eligible &&
      typeof priceE8 === 'string' &&
      /^[1-9]\d{0,20}$/.test(priceE8) &&
      BigInt(priceE8) <= 10n ** 20n &&
      result === (BigInt(priceE8) >= BigInt(terms.targetE8) ? 'YES' : 'NO') &&
      typeof sourceMarketId === 'number' &&
      Number.isSafeInteger(sourceMarketId) &&
      sourceMarketId >= 1 &&
      sourceMarketId <= series.catalogue.length &&
      typeof hash === 'string' &&
      isHash(hash) &&
      hash !== zeroHash &&
      typeof proofHash === 'string' &&
      isHash(proofHash) &&
      proofHash !== zeroHash &&
      typeof block === 'string' &&
      /^[1-9]\d{0,19}$/.test(block) &&
      BigInt(block) >= series.net.block &&
      typeof confirmedAt === 'number' &&
      Number.isSafeInteger(confirmedAt) &&
      confirmedAt >= eligible &&
      m.delaySeconds === confirmedAt - eligible &&
      (marketId !== sourceMarketId || confirmedAt < terms.closesAt + 86400),
  )
  // Keep primitive copies before the first await.
  return { hash, marketId, block, confirmedAt, result, priceE8, proofHash, sourceMarketId, ...terms }
}

function bind(summary: ReturnType<typeof claim>, receipt: V3Receipt) {
  check(
    receipt.status === 'confirmed' &&
      receipt.action === 'settle' &&
      receipt.hash === summary.hash &&
      receipt.marketId === summary.marketId &&
      receipt.inclusion.height === summary.block &&
      receipt.inclusion.time === summary.confirmedAt &&
      BigInt(receipt.confirmations) >= 2n &&
      receipt.observedAt === observedAt(summary.closesAt) &&
      receipt.priceE8 === summary.priceE8 &&
      receipt.proofHash === summary.proofHash &&
      receipt.sourceMarketId === summary.sourceMarketId &&
      receipt.result === summary.result &&
      (summary.sourceMarketId === summary.marketId ? !!receipt.proof : receipt.proof === undefined),
    'RECEIPT_MISMATCH',
    'The archive and the included settlement do not agree.',
  )
}

// For the release checker this consumes locally verified responses from the site.
// Only inspectSettlement with its fixed RPC reader is exported in the public SDK.
export async function compareSettlement(
  snapshot: unknown,
  slug: string,
  marketId: number,
  read: (hash: Hash, series: MarketSeries) => Promise<V3Receipt>,
) {
  const series = seriesBySlug(slug)
  check(
    series &&
      isRecord(snapshot) &&
      snapshot.format === 'predictx-verified/1' &&
      snapshot.chainId === series.net.chainId &&
      Array.isArray(snapshot.series) &&
      snapshot.series.length <= 128,
  )
  const found = snapshot.series.filter((s: unknown) => isRecord(s) && s.slug === slug)
  const group: unknown = found[0]
  check(
    found.length === 1 &&
      isRecord(group) &&
      group.contract === series.net.address &&
      Array.isArray(group.markets) &&
      group.markets.length <= series.catalogue.length,
  )

  const selected = claim(group.markets, series, marketId)
  const first =
    selected.sourceMarketId === marketId
      ? selected
      : claim(group.markets, series, selected.sourceMarketId)
  check(
    first.sourceMarketId === first.marketId &&
      first.closesAt === selected.closesAt &&
      first.asset === selected.asset &&
      first.proofHash === selected.proofHash &&
      first.priceE8 === selected.priceE8 &&
      first.confirmedAt <= selected.confirmedAt &&
      BigInt(first.block) <= BigInt(selected.block) &&
      (first === selected || first.hash !== selected.hash),
  )
  const inspect = (hash: Hash) => read(hash, series)
  const source = await inspect(first.hash)
  check(source.chainId === series.net.chainId && source.contract === series.net.address)
  bind(first, source)
  const receipt = first === selected ? source : await inspect(selected.hash)
  check(receipt.chainId === series.net.chainId && receipt.contract === series.net.address)
  bind(selected, receipt)
  // Conflicting observations on the same inclusion block cannot support a match.
  if (selected.block === first.block) check(source.inclusion.hash === receipt.inclusion.hash)
  return { series: slug, receipt, source }
}

export async function inspectSettlement(snapshot: unknown, slug: string, marketId: number) {
  return compareSettlement(snapshot, slug, marketId, (hash, series) => inspectV3Receipt(hash, series.net))
}
