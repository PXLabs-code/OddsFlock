import { type WalletDatabase } from '../../web3/auth/store'
import { V3Reader, viewMarket } from '../../v3/reader'
import { evidence } from '../../v3/evidence'
import { seriesBySlug } from '../series/registry'
import type { V3Market } from '../../v3/types'

// On-demand memoization only, never calls the reporter or writes to a chain.
// Unavailable RPC, changing blocks, missing signatures or unconfirmed outcomes
// leave a forecast pending. Its score is never imputed from a live quote.
export async function refreshScores(db: WalletDatabase) {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT f.series, f.market_id AS id FROM v31_forecasts f
    LEFT JOIN v31_results r ON f.contract=r.contract AND f.market_id=r.market_id
    WHERE r.contract IS NULL AND f.closes_at+660<=unixepoch()
    ORDER BY (f.market_id+CAST(unixepoch()/60 AS INTEGER))%67, f.series LIMIT 8`,
    )
    .all<{ series: string; id: number }>()
  if (!results.length) return { checked: 0, updated: 0, delayed: false }
  const group = seriesBySlug(results[0].series)
  if (!group) return { checked: 0, updated: 0, delayed: true }
  const ids = results
    .filter((r) => r.series === group.slug)
    .map((r) => r.id)
    .slice(0, 3)
  try {
    const reader = await V3Reader.open(group.net)
    const blockNumber = reader.head.number - 5n
    if (blockNumber <= group.net.block) return { checked: 0, updated: 0, delayed: true }
    const earlier = await reader.client.getBlock({ blockNumber })
    const scored: V3Market[] = []
    for (const marketId of ids) {
      const m = await reader.market(marketId)
      if (!m.result) continue
      const old = viewMarket(
        await reader.client.readContract({
          ...reader.at,
          blockNumber,
          functionName: 'market',
          args: [BigInt(marketId)],
        }),
        marketId,
        Number(earlier.timestamp),
        group.net,
        reader.count,
      )
      if (old.result !== m.result || old.proofHash !== m.proofHash || old.priceE8 !== m.priceE8) continue
      if (m.result !== 'VOID') {
        const signed = await evidence(reader, marketId, { db })
        if (
          !signed.proof ||
          signed.state !== 'resolved' ||
          signed.proofHash !== m.proofHash ||
          signed.priceE8 !== m.priceE8
        )
          continue
      }
      scored.push(m)
    }
    await reader.confirm()
    if (scored.length)
      await db.batch(
        scored.map((m) =>
          db
            .prepare(
              `INSERT INTO v31_results(contract,market_id,outcome,proof_hash,price_e8,height,block_hash,block_time)
     VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(contract,market_id) DO NOTHING`,
            )
            .bind(
              group.net.address,
              m.marketId,
              m.result!,
              m.proofHash,
              m.priceE8,
              String(reader.head.number),
              reader.head.hash,
              Number(reader.head.timestamp),
            ),
        ),
      )
    return { checked: ids.length, updated: scored.length, delayed: ids.length !== scored.length }
  } catch {
    return { checked: ids.length, updated: 0, delayed: true }
  }
}
