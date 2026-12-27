// This module runs only in the server or an isolated loopback fixture.
// The caller selects a market ID. All observation fields and URLs come from the pinned market.
import { isHex, keccak256, type Hex } from 'viem'
import observation from '../../docs/evidence/btc-vibenet.json'
import type { WalletDatabase } from '../web3/auth/store'
import { type V3Network, requireV3 } from './config'
import { signObservation } from './oracle-sign'
import {
  fetchReporterObservation,
  isOracleAsset,
  oracleSources,
  sourceUrls,
  parseObservation,
  verifyProof,
  oracleFinalityDelay,
  reporterDelay,
  type OracleAsset,
  type Observation,
} from './oracle'
import type { V3Reader } from './reader'
import type { V3Evidence } from './types'

export type V3ServerOptions = {
  db?: WalletDatabase
  attestationKey?: Hex
  fixtureProof?: (id: number) => Promise<Hex>
}
async function archive(
  db: WalletDatabase,
  net: V3Network,
  asset: OracleAsset,
  closesAt: number,
  signingKey?: Hex,
) {
  const id = [net.chainId, net.oracle.toLowerCase(), asset, closesAt]
  const read = () =>
    db
      .prepare(
        'SELECT observation, proof FROM v3_observations WHERE chain_id=? AND oracle=? AND asset=? AND closes_at=?',
      )
      .bind(...id)
      .first<{ observation: string; proof: Hex | null }>()
  let row = await read()
  let checked: Observation | undefined
  if (!row && signingKey) {
    checked = await fetchReporterObservation(asset, closesAt)
    // Resolve overlapping reads before signing. All requests use the winning candle.
    await db.batch([
      db
        .prepare(
          'INSERT INTO v3_observations(chain_id,oracle,asset,closes_at,observation,recorded_at) VALUES (?,?,?,?,?,?) ON CONFLICT(chain_id,oracle,asset,closes_at) DO NOTHING',
        )
        .bind(...id, JSON.stringify(checked), Math.floor(Date.now() / 1000)),
    ])
    row = await read()
  }
  if (!row) return
  const raw = row.observation
  const record = parseObservation(JSON.parse(raw))
  requireV3(record.asset === asset && record.closesAt === closesAt)
  if (row.proof === null && signingKey) {
    // A crash can leave an unsigned row from an earlier policy. Both Coinbase
    // windows and all three venue prices must still match before signing.
    checked ??= await fetchReporterObservation(asset, closesAt)
    requireV3(checked.pricesE8.every((price, i) => price === record.pricesE8[i]))
    const now = Date.now()
    requireV3(now >= (record.observedAt + reporterDelay) * 1000 && now < (closesAt + 86400) * 1000)
    const proof = await signObservation(net, record, signingKey)
    // Finish an interrupted first write, never replace a saved proof. Only publish
    // the proof reloaded from the archive, even when another request won the race.
    await db.batch([
      db
        .prepare(
          'UPDATE v3_observations SET proof=? WHERE chain_id=? AND oracle=? AND asset=? AND closes_at=? AND observation=? AND proof IS NULL',
        )
        .bind(proof, ...id, raw),
    ])
    row = await read()
    requireV3(row && row.observation === raw)
  }
  if (row.proof) return { record, proof: row.proof }
}
export async function evidence(
  reader: V3Reader,
  marketId: number,
  options: V3ServerOptions,
): Promise<V3Evidence> {
  const m = await reader.market(marketId)
  const { asset, closesAt, candleEndsAt, submitBefore } = m
  requireV3(isOracleAsset(asset))
  const urls = sourceUrls(asset, closesAt)
  const sources = oracleSources.map((name, i) => ({ name, url: urls[i] }))
  const base = { ...reader.header, marketId, asset, closesAt, candleEndsAt, submitBefore, sources }
  const { net } = reader,
    t = reader.header.block.time
  if (m.result === 'VOID') return { ...base, state: 'void' }
  if (t < closesAt) return { ...base, state: 'scheduled' }
  if (t < candleEndsAt + oracleFinalityDelay) return { ...base, state: 'waiting' }
  if (!m.sourceMarketId && t >= submitBefore) return { ...base, state: 'voidable' }
  const locked = m.sourceMarketId > 0
  const publishAt = candleEndsAt + reporterDelay
  if (!locked && net.chainId === 84538453 && (t < publishAt || Date.now() < publishAt * 1000))
    return { ...base, state: 'waiting' }
  const fallback: V3Evidence = locked
    ? {
        ...base,
        state: m.result ? 'resolved' : 'shared',
        priceE8: m.priceE8,
        proofHash: m.proofHash,
        sourceMarketId: m.sourceMarketId,
        ...(!m.result ? { proof: '0x' } : {}),
      }
    : { ...base, state: 'unavailable' }
  try {
    let proof: Hex | undefined
    let record: Observation | undefined
    if (net.chainId === 31337) proof = await options.fixtureProof?.(marketId)
    else if (options.db) {
      // A locked quote can only be read, including when the signing service is offline.
      const archived = await archive(
        options.db,
        net,
        asset,
        closesAt,
        locked ? undefined : options.attestationKey,
      )
      proof = archived?.proof
      record = archived?.record
    } else if (
      locked &&
      net.chainId === 84538453 &&
      net.address === observation.contract &&
      net.oracle === observation.oracle &&
      net.signer === observation.signer &&
      m.sourceMarketId === observation.marketId &&
      m.proofHash === observation.proofHash &&
      observation.closesAt === closesAt &&
      observation.asset === asset &&
      isHex(observation.proof)
    ) {
      // A local Next server without D1 can inspect the published, already locked
      // transaction. This proof is never offered for an unpriced round.
      proof = observation.proof
    }
    if (!proof || proof === '0x') return fallback
    const obs = await verifyProof(net, asset, closesAt, proof)
    if (record) requireV3(record.pricesE8.every((p, i) => p === obs.pricesE8[i]))
    const digest = keccak256(proof)
    if (locked) requireV3(m.priceE8 === obs.priceE8 && digest === m.proofHash)
    const prices = sources.map((s, i) => ({ ...s, priceE8: obs.pricesE8[i] }))
    if (locked) return { ...fallback, sources: prices, ...(m.result ? { proof } : {}) }
    return { ...base, state: 'ready', sources: prices, priceE8: obs.priceE8, proof, proofHash: digest }
  } catch {
    // Missing or divergent quotes never create an alternative price, and do not leak upstream errors.
    return fallback
  }
}
