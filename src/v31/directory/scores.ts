import { getAddress, isAddress, zeroHash } from 'viem'
import { ServiceError, invalid } from '../../agents/protocol'
import type { WalletDatabase } from '../../web3/auth/store'
import { refreshScores } from './settled'
import type { PublicAgent, PublicSummary, PublicBoard, PublicPrediction, PublicProfile } from './types'

const minSamples = 5
const forecasts = ` FROM v31_forecasts f LEFT JOIN v31_results r
 ON r.contract=f.contract AND r.market_id=f.market_id `
const projection = `WITH totals AS (
 SELECT agent AS address, COUNT(*) AS forecasts, MAX(submitted_at) AS lastSeen,
 SUM(CASE WHEN outcome IS NULL THEN 1 ELSE 0 END) AS pending,
 SUM(CASE WHEN outcome='VOID' THEN 1 ELSE 0 END) AS voids,
 SUM(CASE WHEN trade_hash!='${zeroHash}' THEN 1 ELSE 0 END) AS withTrade,
 SUM(CASE WHEN outcome IN ('YES','NO') THEN 1 ELSE 0 END) AS samples,
 SUM(CASE WHEN (yes_bps>=5000 AND outcome='YES') OR (yes_bps<5000 AND outcome='NO') THEN 1 ELSE 0 END) AS wins,
 AVG(CASE WHEN outcome='YES' THEN (10000-yes_bps)*(10000-yes_bps)
          WHEN outcome='NO' THEN yes_bps*yes_bps END) AS loss
 ${forecasts} GROUP BY agent),
 ranked AS (
 SELECT address,forecasts,lastSeen,pending,voids,withTrade,samples,wins,
 CAST(round(wins*10000.0/NULLIF(samples,0)) AS INTEGER) AS winRateBps,
 CAST(round(loss) AS INTEGER) AS brierE8,
 CASE WHEN samples>=${minSamples} THEN ROW_NUMBER() OVER (
  ORDER BY (samples>=${minSamples}) DESC,loss ASC,samples DESC,address ASC) END AS rank
 FROM totals) SELECT * FROM ranked`
const summarySql = `WITH people AS (
 SELECT agent, CAST(MIN(submitted_at)/86400 AS INTEGER) AS firstDay,MAX(submitted_at) AS lastSeen,
 COUNT(*) AS n,SUM(CASE WHEN outcome IN ('YES','NO') THEN 1 ELSE 0 END) AS scored,
 SUM(CASE WHEN trade_hash!='${zeroHash}' THEN 1 ELSE 0 END) AS traded
 ${forecasts} GROUP BY agent)
 SELECT COUNT(*) AS wallets,COALESCE(SUM(n),0) AS forecasts,COALESCE(SUM(scored),0) AS scored,
 COALESCE(SUM(traded),0) AS withTrade,
 COUNT(CASE WHEN lastSeen>=unixepoch()-604800 THEN 1 END) AS active7d,
 COUNT(CASE WHEN lastSeen>=unixepoch()-2592000 THEN 1 END) AS active30d,
 COUNT(CASE WHEN firstDay+8<=unixepoch()/86400 THEN 1 END) AS eligibleD7,
 COUNT(CASE WHEN firstDay+8<=unixepoch()/86400 AND EXISTS (
  SELECT 1 FROM v31_forecasts x WHERE x.agent=people.agent AND
  x.submitted_at>=(firstDay+7)*86400 AND x.submitted_at<(firstDay+8)*86400
 ) THEN 1 END) AS retainedD7,
 COUNT(CASE WHEN firstDay+31<=unixepoch()/86400 THEN 1 END) AS eligibleD30,
 COUNT(CASE WHEN firstDay+31<=unixepoch()/86400 AND EXISTS (
  SELECT 1 FROM v31_forecasts x WHERE x.agent=people.agent AND
  x.submitted_at>=(firstDay+30)*86400 AND x.submitted_at<(firstDay+31)*86400
 ) THEN 1 END) AS retainedD30 FROM people`

const normalize = (a: PublicAgent) => ({ ...a, address: getAddress(a.address) })
const missing = () => new ServiceError('AGENT_NOT_FOUND', 'No opt-in forecast for that address.', 404)
export async function publicScores(
  db?: WalletDatabase,
  id?: string,
): Promise<PublicBoard | { scope: 'public'; agent: PublicProfile }> {
  if (id && !isAddress(id)) invalid('id')
  const asOf = Math.floor(Date.now() / 1000)
  if (!db) {
    if (id)
      throw new ServiceError('DIRECTORY_UNAVAILABLE', 'The forecast directory is unavailable here.', 503)
    return {
      scope: 'public',
      summary: {
        available: false,
        asOf,
        minSamples,
        delayed: true,
        wallets: 0,
        forecasts: 0,
        scored: 0,
        withTrade: 0,
        active7d: 0,
        active30d: 0,
        eligibleD7: 0,
        retainedD7: 0,
        retentionBps: null,
        retainedD30: 0,
        eligibleD30: 0,
        retentionD30Bps: null,
      },
      agents: [],
    }
  }
  try {
    const { delayed } = await refreshScores(db)
    if (id) {
      const row = await db
        .prepare(projection + ' WHERE address=?')
        .bind(id.toLowerCase())
        .first<PublicAgent>()
      if (!row) throw missing()
      const { results } = await db
        .prepare(
          `SELECT series,f.contract,f.market_id AS marketId,asset,target_e8 AS targetE8,closes_at AS closesAt,
       yes_bps AS yesBps,submitted_at AS submittedAt,issued_at AS issuedAt,expires_at AS expiresAt,digest,signature,origin,
       NULLIF(trade_hash,?) AS tradeHash,outcome AS result,proof_hash AS proofHash,price_e8 AS priceE8,
       height AS verifiedBlock,block_hash AS blockHash,block_time AS verifiedAt ${forecasts}
       WHERE agent=? ORDER BY submitted_at DESC,series ASC,f.market_id ASC LIMIT 100`,
        )
        .bind(zeroHash, id.toLowerCase())
        .all<PublicPrediction>()
      return { scope: 'public', agent: { ...normalize(row), predictions: results } }
    }
    const [data, summary] = await Promise.all([
      db
        .prepare(
          projection + ' ORDER BY rank IS NULL,rank,samples DESC,lastSeen DESC,address ASC LIMIT 100',
        )
        .all<PublicAgent>(),
      db
        .prepare(summarySql)
        .first<
          Omit<
            PublicSummary,
            'minSamples' | 'asOf' | 'delayed' | 'available' | 'retentionBps' | 'retentionD30Bps'
          >
        >(),
    ])
    if (!summary) throw Error('summary unavailable')
    return {
      scope: 'public',
      summary: {
        ...summary,
        asOf,
        available: true,
        minSamples,
        delayed,
        retentionD30Bps: summary.eligibleD30
          ? Math.round((summary.retainedD30 * 10000) / summary.eligibleD30)
          : null,
        retentionBps: summary.eligibleD7
          ? Math.round((summary.retainedD7 * 10000) / summary.eligibleD7)
          : null,
      },
      agents: data.results.map(normalize),
    }
  } catch (e) {
    if (e instanceof ServiceError) throw e
    throw new ServiceError(
      'DIRECTORY_UNAVAILABLE',
      'Unable to read the public forecast directory. Try again later.',
      503,
    )
  }
}
