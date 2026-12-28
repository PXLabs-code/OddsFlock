// Check whether five source pages reach the previous successful scan. No account operations.
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] !== '--live') throw Error('Use --live to check the current public candidate sample')
let requests = 0
async function get(route, query) {
  if (++requests > 106) throw Error('budget')
  await wait(260)
  const response = await fetch(
    'https://data-api.polymarket.com/v2/' + route + '?' + new URLSearchParams(query),
    {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(14000),
    },
  )
  if (response.status !== 200) throw Error('HTTP ' + response.status)
  return response.json()
}
async function main() {
  const { data } = await get('leaderboard', { time_period: 'day', limit: '21' })
  const ended = []
  const measured = []
  let invalid = 0
  for (const { user_id } of data) {
    const user = user_id.toLowerCase()
    if (!/^0x[0-9a-f]{40}$/.test(user)) throw Error('invalid')
    const start = Math.floor(Date.now() / 1000)
    let cursor,
      oldest = Infinity,
      rows = 0,
      valid = true
    for (let n = 0; n < 5; n++) {
      const value = await get('activity', {
        user,
        full_history: 'true',
        type: 'TRADE',
        limit: '100',
        ...(cursor && { cursor }),
      })
      for (const row of value.data) {
        if (
          row.proxy_wallet.toLowerCase() !== user ||
          row.type !== 'TRADE' ||
          row.timestamp > oldest ||
          !Number.isSafeInteger(row.timestamp)
        )
          valid = false
        oldest = row.timestamp
        rows++
      }
      cursor = value.pagination.next_cursor
      if (!cursor || oldest < start - 10 * 3600 - 120) break
    }
    if (!valid) invalid++
    else if (!cursor) ended.push(rows)
    else measured.push(start - oldest)
  }
  const result = {
    at: new Date().toISOString(),
    requests,
    candidates: data.length,
    invalid,
    completeHistory: ended.length,
    nextCursor: measured.length,
    // Include 120s of overlap, as in execution.recent.
    dense: Object.fromEntries(
      [60, 3600, 36000].map((s) => [s, measured.filter((age) => age <= s + 120).length]),
    ),
    shortestSpanSeconds: measured.length ? Math.min(...measured) : null,
  }
  console.log(JSON.stringify(result))
}
try {
  await main()
} catch (e) {
  console.log(JSON.stringify({ requests, error: /^HTTP \d+$/.test(e.message) ? e.message : e.name }))
  process.exitCode = 1
}
