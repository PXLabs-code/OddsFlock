import { isHex, keccak256 } from 'viem'
import published from '../../docs/evidence/btc-vibenet.json'
import { ServiceError } from '../agents/protocol'
import { readSnapshot } from '../eth/retry'
import type { WalletDatabase } from '../web3/auth/store'
import { pinnedTerms } from '../v31/series/pins'
import { publicV3, requireV3, type V3Network } from './config'
import {
  fetchObservation,
  isOracleAsset,
  oracleSources,
  parseObservation,
  sourceUrls,
  verifyProof,
} from './oracle'
import { V3Reader } from './reader'
import type { V3Market, V3Recheck } from './types'

const compare = (priceE8: string, recheckedPriceE8: string) => ({
  priceE8,
  recheckedPriceE8,
  deltaE8: String(BigInt(recheckedPriceE8) - BigInt(priceE8)),
})

// Keep this path independent of the signing service. An absent or invalid database
// row may never be repaired, replaced with a new candle or masked by the local copy.
async function archivedPrices(net: V3Network, m: V3Market, db?: WalletDatabase) {
  try {
    const { asset, closesAt } = m
    requireV3(isOracleAsset(asset))
    let proof: unknown
    let record: unknown
    if (db) {
      const row = await db
        .prepare(
          'SELECT observation, proof FROM v3_observations WHERE chain_id=? AND oracle=? AND asset=? AND closes_at=?',
        )
        .bind(net.chainId, net.oracle.toLowerCase(), asset, closesAt)
        .first<{ observation: string; proof: string | null }>()
      requireV3(row)
      proof = row.proof
      record = JSON.parse(row.observation)
    } else {
      requireV3(
        published.chainId === net.chainId &&
          published.contract === net.address &&
          published.oracle === net.oracle &&
          published.signer === net.signer &&
          published.marketId === m.sourceMarketId &&
          published.proofHash === m.proofHash,
      )
      proof = published.proof
      record = {
        asset: published.asset,
        closesAt: published.closesAt,
        observedAt: published.candleEndsAt,
        pricesE8: published.sources.map((s) => s.priceE8),
        priceE8: published.priceE8,
      }
    }
    requireV3(isHex(proof) && proof.length === 386 && keccak256(proof) === m.proofHash)
    const stored = parseObservation(record)
    const signed = await verifyProof(net, asset, closesAt, proof)
    requireV3(
      stored.asset === asset &&
        stored.closesAt === closesAt &&
        stored.pricesE8.every((price, i) => price === signed.pricesE8[i]) &&
        signed.priceE8 === m.priceE8 &&
        signed.observedAt === m.observedAt,
    )
    return { signed, proof }
  } catch {
    throw new ServiceError(
      'UNVERIFIED_ARCHIVE',
      'The signed settlement archive could not be verified.',
      503,
    )
  }
}

async function lockedMarket(net: V3Network, marketId: number) {
  try {
    return await readSnapshot(async () => {
      const reader = await V3Reader.open(net)
      // market() also verifies the source market when the observation was shared.
      const m = await reader.market(marketId)
      await reader.confirm()
      return { m, header: reader.header }
    })
  } catch (e) {
    if (e instanceof ServiceError) throw e
    throw new ServiceError(
      'RPC_UNAVAILABLE',
      'The settlement block could not be verified. Retry later.',
      503,
    )
  }
}

/** The rechecked result is hypothetical. The authenticated on-chain settlement stays final. */
export async function recheckMarket(
  marketId: number,
  db?: WalletDatabase,
  net: V3Network = publicV3,
): Promise<V3Recheck> {
  requireV3(
    Number.isSafeInteger(marketId) &&
      marketId >= 1 &&
      marketId <= (pinnedTerms(net.address)?.length ?? 0),
    'MARKET_NOT_FOUND',
    'Select a market from the public V3 catalogue.',
    404,
  )
  const { m, header } = await lockedMarket(net, marketId)
  const { result, sourceMarketId, proofHash, targetE8 } = m
  requireV3(
    m.status === 'resolved' && (result === 'YES' || result === 'NO') && sourceMarketId > 0,
    'MARKET_NOT_RESOLVED',
    'Only resolved YES or NO markets with a locked price can be rechecked.',
    409,
  )
  const { signed, proof } = await archivedPrices(net, m, db)
  const { asset, closesAt, observedAt, priceE8 } = signed
  const current = await fetchObservation(asset, closesAt).catch(() => {
    throw new ServiceError(
      'SOURCE_UNAVAILABLE',
      'Could not validate all three historical closes. The on-chain result is unchanged.',
      503,
    )
  })
  const urls = sourceUrls(asset, closesAt)
  const sources = oracleSources.map((name, i) => ({
    name,
    url: urls[i],
    ...compare(signed.pricesE8[i], current.pricesE8[i]),
    changed: signed.pricesE8[i] !== current.pricesE8[i],
  }))
  const recheckedResult = BigInt(current.priceE8) >= BigInt(targetE8) ? 'YES' : 'NO'
  return {
    ...header,
    marketId,
    asset,
    targetE8,
    closesAt,
    observedAt,
    checkedAt: Math.floor(Date.now() / 1000),
    sourceMarketId,
    proofHash,
    proof,
    status: sources.some((s) => s.changed) ? 'revised' : 'match',
    ...compare(priceE8, current.priceE8),
    medianChanged: priceE8 !== current.priceE8,
    result,
    recheckedResult,
    resultChanged: result !== recheckedResult,
    sources,
  }
}
