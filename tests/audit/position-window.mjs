// Controlled public read. Repeat the same last_event_at filter and verify if rows moved past it.
// The comparison stays in memory. Aggregate differences are the only output.
import { setTimeout as wait } from 'node:timers/promises'
if (process.argv[2] !== '--live') throw Error('Use --live for a timed public read')
const base = 'https://data-api.polymarket.com/v2/'
let count = 0
async function get(name, params) {
  if (++count > 90) throw Error('budget')
  await wait(300)
  const response = await fetch(base + name + '?' + new URLSearchParams(params), {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(14000),
  })
  if (response.status !== 200) throw Error('HTTP ' + response.status)
  return response.json()
}
async function sample(user, from, to) {
  const entries = new Map()
  for (const status of ['OPEN', 'CLOSED']) {
    const params = {
      user,
      status,
      sort_by: 'TIMESTAMP',
      sort_direction: 'DESC',
      limit: '250',
      start: String(from + 1),
      end: String(to),
    }
    for (let step = 0; step < 5; step++) {
      const { data, pagination } = await get('positions', params)
      for (const row of data) {
        if (
          row.proxy_wallet.toLowerCase() !== user ||
          row.last_event_at <= from ||
          row.last_event_at > to ||
          entries.has(row.token_id)
        )
          return null
        entries.set(row.token_id, row.total_size * row.avg_price)
      }
      if (!pagination.next_cursor) break
      if (step === 4) return null
      params.cursor = pagination.next_cursor
    }
  }
  return entries
}
async function compare() {
  const active = process.argv.includes('--active')
  const { data } = await get('leaderboard', { time_period: 'day', limit: active ? '21' : '3' })
  let users = data.map((x) => x.user_id.toLowerCase()).filter((u) => /^0x[\da-f]{40}$/.test(u))
  if (active) {
    // This is a targeted test of mutability, not an estimate for all wallets.
    const scores = []
    for (const user of users) {
      const fills = await get('activity', { user, type: 'TRADE', limit: '100', full_history: 'true' })
      scores.push({
        user,
        recent: fills.data.filter((x) => x.timestamp > Date.now() / 1000 - 600).length,
      })
    }
    users = scores
      .sort((a, b) => b.recent - a.recent)
      .slice(0, 5)
      .map((s) => s.user)
  }
  const end = Math.floor(Date.now() / 1000)
  const start = end - (active ? 3600 : 86400)
  console.log(
    JSON.stringify({
      cutoff: new Date(end * 1000).toISOString(),
      sample: users.length,
      hours: (end - start) / 3600,
    }),
  )
  const before = []
  for (const u of users) before.push(await sample(u, start, end))
  // Let the public ledger change naturally. Never initiate trades or refresh a hosted task.
  await wait(180000)
  for (const [i, user] of users.entries()) {
    const a = before[i]
    const b = await sample(user, start, end)
    const newer = await sample(user, end, Math.floor(Date.now() / 1000))
    if (!a || !b || !newer) {
      console.log(JSON.stringify({ sample: i + 1, incomplete: true }))
      continue
    }
    const cost = (rows) => [...rows.values()].reduce((sum, v) => sum + v, 0)
    const missing = [...a.keys()].filter((id) => !b.has(id))
    console.log(
      JSON.stringify({
        sample: i + 1,
        initial: a.size,
        repeated: b.size,
        missing: missing.length,
        movedToLaterWindow: missing.filter((id) => newer.has(id)).length,
        dollarDelta: +(cost(b) - cost(a)).toFixed(2),
      }),
    )
  }
  console.log(JSON.stringify({ count, end: new Date().toISOString() }))
}
try {
  await compare()
} catch (e) {
  console.log(JSON.stringify({ count, error: /^HTTP \d+$/.test(e.message) ? e.message : e.name }))
  process.exitCode = 1
}
