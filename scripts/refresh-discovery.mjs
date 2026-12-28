// Node 22+. Only read public snapshots from this Site. The server controls
// expiry and refresh leases. No credentials, cache bypass or publishing.
import { setTimeout as wait } from 'node:timers/promises'
const endpoint = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v4/discover/'
async function snapshot(params, limit) {
  const start = Date.now()
  let failures = 0
  let last
  do {
    const r = await fetch(endpoint + '?' + new URLSearchParams(params), {
      headers: { 'X-OddsFlock': 'discover' },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(15000),
    }).catch(() => null)
    if (r?.status === 200) {
      last = await r.json()
      if (r.headers.get('x-cache-status') === 'fresh') return last
    } else if (r) {
      await r.body?.cancel()
      if (r.status < 500 && ![202, 429].includes(r.status)) break
    }
    const pending = r?.status === 202 || r?.headers.get('x-cache-status') === 'refreshing'
    if (!pending && ++failures > 2) break
    const delay = Math.max(Number(r?.headers.get('retry-after')) || 1, pending ? 1.5 : 3 ** failures)
    if (Date.now() + delay * 1000 > start + limit) break
    await wait(delay * 1000)
  } while (Date.now() - start < limit)
  process.exitCode = 1
  return last
}

const queue = new Map()
for (const [source, periods] of [
  ['wallet', ['month', 'day', 'week', 'all']],
  ['agent', ['30d', '7d', '90d', '1y']],
]) {
  for (const window of periods) {
    const data = await snapshot({ action: 'board', source, window }, 105000)
    console.log(source, window, data?.rows?.length ?? 'unavailable', data?.at, data?.stale ? 'stale' : '')
    for (const { address } of data?.rows?.slice(0, source === 'wallet' ? 21 : 7) ?? []) {
      queue.set(source + address, { source, address })
    }
  }
}
let completed = 0
async function worker() {
  for (;;) {
    const next = queue.keys().next().value
    if (!next) return
    const target = queue.get(next)
    queue.delete(next)
    const data = await snapshot({ action: 'trades', ...target }, 25000)
    if (data?.rows && !data.stale) completed++
    await wait(450)
  }
}
console.log('Trade pages requested', queue.size)
await Promise.all([worker(), worker()])
console.log('Fresh trade pages', completed)
