import { isHex, keccak256 } from 'viem'
import { publicV3, requireV3 as check, type V3Network } from './config'
import { testHeader, terms } from './intent'
import {
  isOracleAsset,
  oracleFinalityDelay,
  oracleSources,
  parseObservation,
  sourceUrls,
  verifyProof,
} from './oracle'
import type { V3Recheck } from './types'

// Only the original observation is signed. Validate every derived field but do
// not claim the latest exchange responses can be authenticated by that signature.
export async function validateRecheck(data: V3Recheck, input: { marketId: number }, net: V3Network) {
  check(net.chainId === publicV3.chainId)
  testHeader(net, data)
  const row = terms(net, input.marketId)
  const source = terms(net, data.sourceMarketId)
  check(
    row &&
      source &&
      data.marketId === input.marketId &&
      row.asset === data.asset &&
      row.closesAt === data.closesAt &&
      row.targetE8 === data.targetE8 &&
      source.asset === row.asset &&
      source.closesAt === row.closesAt &&
      isOracleAsset(data.asset) &&
      Number.isSafeInteger(data.checkedAt) &&
      data.observedAt + oracleFinalityDelay <= data.block.time &&
      data.checkedAt >= data.block.time - 5 &&
      data.checkedAt <= Math.floor(Date.now() / 1000) + 5 &&
      isHex(data.proof) &&
      data.proof.length === 386 &&
      keccak256(data.proof) === data.proofHash,
  )
  const signed = await verifyProof(net, data.asset, data.closesAt, data.proof)
  const urls = sourceUrls(data.asset, data.closesAt)
  check(
    data.observedAt === signed.observedAt &&
      data.priceE8 === signed.priceE8 &&
      Array.isArray(data.sources) &&
      data.sources.length === oracleSources.length,
  )
  const latest = parseObservation({
    asset: data.asset,
    closesAt: data.closesAt,
    observedAt: data.observedAt,
    pricesE8: data.sources.map((s) => s.recheckedPriceE8),
    priceE8: data.recheckedPriceE8,
  })
  const difference = (a: string, b: string) => String(BigInt(b) - BigInt(a))
  for (const [i, s] of data.sources.entries()) {
    check(
      s.name === oracleSources[i] &&
        s.url === urls[i] &&
        s.priceE8 === signed.pricesE8[i] &&
        s.changed === (s.priceE8 !== s.recheckedPriceE8) &&
        s.deltaE8 === difference(s.priceE8, s.recheckedPriceE8),
    )
  }
  const outcome = (n: string) => (BigInt(n) >= BigInt(row.targetE8) ? 'YES' : 'NO')
  check(
    data.status === (data.sources.some((s) => s.changed) ? 'revised' : 'match') &&
      data.deltaE8 === difference(signed.priceE8, latest.priceE8) &&
      data.medianChanged === (signed.priceE8 !== latest.priceE8) &&
      data.result === outcome(signed.priceE8) &&
      data.recheckedResult === outcome(latest.priceE8) &&
      data.resultChanged === (data.result !== data.recheckedResult),
  )
}
