import {
  hashTypedData,
  isAddressEqual,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
  zeroHash,
  type Hash,
} from 'viem'
import { ServiceError } from '../../agents/protocol'
import { WalletStore, type WalletDatabase } from '../../web3/auth/store'
import { executeV3 } from '../../v3/execute'
import type { V3Receipt } from '../../v3/types'
import { seriesBySlug } from '../series/registry'
import { parseSignedForecast, type Forecast } from './sign'

const unavailable = () =>
  new ServiceError('DIRECTORY_UNAVAILABLE', 'Public forecast storage is unavailable.', 503)
async function limit(db: WalletDatabase, origin: string, id: string, cap: number) {
  const slot = Math.floor(Date.now() / 600000)
  const bucket = keccak256(stringToHex(['v31', origin, slot, id].join('|'))).slice(2)
  if (!(await new WalletStore(db, origin).allow(bucket, (slot + 1) * 600000, cap)))
    throw new ServiceError('FORECAST_RATE_LIMIT', 'Forecast limit reached. Retry in ten minutes.', 429)
}

export function checkTrade(input: Forecast, r: V3Receipt) {
  const s = seriesBySlug(input.series)
  if (
    !s ||
    input.tradeHash === zeroHash ||
    r.chainId !== 84538453 ||
    r.contract !== s.net.address ||
    r.action !== 'buy' ||
    r.hash.toLowerCase() !== input.tradeHash.toLowerCase() ||
    !isAddressEqual(r.from, input.agent) ||
    r.marketId !== input.marketId ||
    r.status !== 'confirmed' ||
    BigInt(r.confirmations) < 3n ||
    r.side !== (input.yesBps >= 5000 ? 'YES' : 'NO') ||
    r.inclusion.time > input.issuedAt + 5
  )
    throw new ServiceError(
      'TRADE_MISMATCH',
      'Attach your own confirmed buy on this side of this exact market, or omit the optional receipt.',
      422,
    )
}

/** A purpose-bound public EIP-712 signature is accepted only by this explicit
 * REST endpoint. Neither login signatures nor signed transactions are valid. */
export async function publishForecast(raw: unknown, origin: string, peer: string, db?: WalletDatabase) {
  const { data, input } = parseSignedForecast(raw, origin)
  const { message: m, domain: d } = data
  const now = Math.floor(Date.now() / 1000)
  if (m.issuedAt > now + 5 || m.expiresAt <= now || now > m.closesAt - 60)
    throw new ServiceError(
      'FORECAST_EXPIRED',
      'Time window closed. Obtain fresh terms before publishing.',
      409,
    )
  if (!db) throw unavailable()
  await limit(db, origin, 'peer:' + peer, 60)
  let valid = false
  try {
    const who = await recoverTypedDataAddress({ ...data, signature: input.signature })
    valid = isAddressEqual(who, m.agent)
  } catch {}
  if (!valid)
    throw new ServiceError(
      'INVALID_FORECAST_SIGNATURE',
      'The typed forecast signature is not valid for this origin and wallet.',
      403,
    )
  const agent = m.agent.toLowerCase()
  const digest = hashTypedData(data)
  await limit(db, origin, 'agent:' + agent, 24)
  const previous = async () =>
    db
      .prepare(
        'SELECT digest,submitted_at AS submittedAt FROM v31_forecasts WHERE agent=? AND asset=? AND closes_at=?',
      )
      .bind(agent, m.asset, m.closesAt)
      .first<{ digest: Hash; submittedAt: number }>()
  const result = (submittedAt: number, duplicate: boolean) => ({
    accepted: true,
    public: true,
    duplicate,
    agent: m.agent,
    series: m.series,
    marketId: m.marketId,
    submittedAt,
    digest,
  })
  const check = async () => {
    const row = await previous()
    if (!row) return
    if (row.digest !== digest)
      throw new ServiceError(
        'FORECAST_LOCKED',
        'One immutable forecast per address, asset and UTC cutoff is allowed across all series.',
        409,
      )
    return result(row.submittedAt, true)
  }
  const existing = await check()
  if (existing) return existing
  if (m.tradeHash !== zeroHash) {
    const series = seriesBySlug(m.series)!
    const r = (await executeV3('receipt', { hash: m.tradeHash }, series.net)) as V3Receipt
    checkTrade(input, r)
  }
  // The database checks its own time in the same atomic insert. In particular,
  // a slow receipt lookup or concurrent write cannot backdate a prediction.
  const inserted = await db
    .prepare(
      `INSERT INTO v31_forecasts(chain_id,contract,series,market_id,agent,asset,closes_at,
     target_e8,yes_bps,issued_at,expires_at,submitted_at,origin,trade_hash,digest,signature)
    SELECT 84538453,?,?,?,?,?,?,?,?,?,?,unixepoch(),?,?,?,?
    WHERE unixepoch()<=?-60 AND unixepoch()<? AND unixepoch()>=?-5
    ON CONFLICT(agent,asset,closes_at) DO NOTHING
    RETURNING submitted_at AS submittedAt`,
    )
    .bind(
      d.verifyingContract,
      m.series,
      m.marketId,
      agent,
      m.asset,
      m.closesAt,
      String(m.targetE8),
      m.yesBps,
      m.issuedAt,
      m.expiresAt,
      origin,
      m.tradeHash.toLowerCase(),
      digest,
      input.signature,
      m.closesAt,
      m.expiresAt,
      m.issuedAt,
    )
    .first<{ submittedAt: number }>()
  if (inserted) return result(inserted.submittedAt, false)
  const winner = await check()
  if (winner) return winner
  throw new ServiceError('FORECAST_EXPIRED', 'The prediction expired during verification.', 409)
}
