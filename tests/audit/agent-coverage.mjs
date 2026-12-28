// Compare the ROI ranking in a PnL shortlist with the complete same-version Olas year.
// No identifiers or source rows are persisted. Stop on throttling or an inconsistent series.
import { setTimeout as wait } from 'node:timers/promises'
if (process.argv[2] !== '--live') throw Error('Use --live to read the public Olas year')
let requests = 0
async function main() {
  let published, total
  const entries = []
  const distinct = new Set()
  do {
    if (requests >= 4) throw Error('page limit')
    if (requests) await wait(500)
    requests++
    const query = new URLSearchParams({
      agentType: 'polystrat',
      rankBy: 'pnl',
      window: '1y',
      offset: String(entries.length),
      limit: '100',
    })
    const r = await fetch('https://predict.olas.network/api/leaderboard?' + query, {
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/json' },
    })
    if (r.status !== 200) throw Error('HTTP ' + r.status)
    const b = await r.json()
    published ??= b.updatedAt
    total ??= b.totalRanked
    if (
      !Number.isSafeInteger(total) ||
      b.totalRanked !== total ||
      b.agentType !== 'polystrat' ||
      b.window !== '1y' ||
      b.rankBy !== 'pnl' ||
      b.updatedAt !== published ||
      !Number.isFinite(Date.parse(published)) ||
      !b.agents.length ||
      b.agents.length > 100
    )
      throw Error('sample changed')
    for (const row of b.agents) {
      const id = row.address.toLowerCase()
      if (
        !/^0x[0-9a-f]{40}$/.test(id) ||
        distinct.has(id) ||
        !Number.isFinite(row.pnl) ||
        !Number.isFinite(row.roi) ||
        !Number.isFinite(row.volume) ||
        (entries.length && entries.at(-1).pnl < row.pnl)
      )
        throw Error('sample changed')
      distinct.add(id)
      entries.push({ pnl: row.pnl, roi: row.roi, volume: row.volume, inside: entries.length < 100 })
    }
  } while (entries.length < total)
  if (entries.length !== total) throw Error('sample changed')
  const roi = entries.filter((r) => r.volume > 0).sort((a, b) => b.roi - a.roi)
  const cover = [1, 10, 25, 50, 100].map((n) => {
    const group = roi.filter((x) => x.roi >= (roi[n - 1]?.roi ?? -Infinity))
    return {
      top: n,
      includingTies: group.length,
      absentFromPnlSample: group.filter((x) => !x.inside).length,
    }
  })
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      published,
      requests,
      total,
      eligible: roi.length,
      inside: roi.filter((r) => r.inside).length,
      cover,
    }),
  )
}
main().catch((e) => {
  console.log(
    JSON.stringify({
      requests,
      error: /^(HTTP \d+|page limit|sample changed)$/.test(e.message) ? e.message : e.name,
    }),
  )
  process.exitCode = 1
})
