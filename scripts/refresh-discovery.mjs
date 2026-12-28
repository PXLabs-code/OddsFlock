// Node 22+. Only read public snapshots from this Site. The server controls
// expiry and refresh leases. No credentials, cache bypass or publishing.
import { setTimeout as wait } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { taskOrigin } from './task-origin.mjs'
const endpoint = taskOrigin() + '/api/v4/discover/'

function current(data, params) {
  const now = Math.floor(Date.now() / 1000)
  if (
    !Array.isArray(data?.rows) ||
    data.stale ||
    data.refreshing ||
    data.partial ||
    !Number.isFinite(data.at) ||
    data.at > now + 60
  )
    return false
  if (params.action === 'trades') return now - data.at <= 180
  const { snapshot, stale, refreshing, ...body } = data
  if (
    stale !== false ||
    refreshing !== false ||
    snapshot !== createHash('sha256').update(JSON.stringify(body)).digest('hex') ||
    new Set(data.rows.map((r) => r.address)).size !== data.rows.length ||
    !Number.isSafeInteger(data.sample) ||
    data.sample !== data.rows.length + Object.values(data.excluded ?? {}).reduce((n, v) => n + v, 0)
  )
    return false
  if (
    !data.rows.length ||
    data.source !== params.source ||
    data.window !== params.window ||
    !/^[a-f0-9]{64}$/.test(data.snapshot) ||
    data.rows.some(
      (r) =>
        r.source !== data.source ||
        !/^0x[0-9a-f]{40}$/.test(r.address) ||
        !Number.isFinite(r.pnl) ||
        !Number.isFinite(r.roi) ||
        !Number.isFinite(r.cost) ||
        r.cost <= 0,
    )
  )
    return false
  if (params.source === 'agent')
    return data.formula === 'olas-v1' && data.cutoff === data.at && now - data.at < 5400
  const step = params.window === 'all' ? 86400 : 3600
  const start =
    params.window === 'all' ? 0 : data.cutoff - 86400 * { day: 1, week: 7, month: 30 }[params.window]
  return (
    data.formula === 'buys-v1' &&
    data.cutoff === Math.floor(data.at / step) * step &&
    Math.floor(data.at / 3600) >= Math.floor((now - 240) / 3600) &&
    data.rows.every(
      (r) =>
        r.proof?.cutoff === data.cutoff &&
        r.proof.start === start &&
        r.proof.buyMicro / 1e6 === r.cost &&
        r.proof.verifiedPages > 0 &&
        r.proof.buyCount > 0 &&
        Array.isArray(r.proof.pages) &&
        r.proof.pages.reduce((n, p) => n + p.amount, 0) === r.proof.buyMicro &&
        r.proof.pages.reduce((n, p) => n + p.count, 0) === r.proof.buyCount &&
        (r.proof.closingMicro - r.proof.openingMicro) / 1e6 === r.pnl &&
        (r.proof.closingMicro - r.proof.openingMicro) / r.proof.buyMicro === r.roi,
    )
  )
}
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
      last = await r.json().catch(() => null)
      if (r.headers.get('x-cache-status') === 'fresh') {
        if (current(last, params)) return last
        break
      }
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
  return undefined
}

const queue = new Map()
// Independent feeds can warm in parallel. Keep each upstream sequential.
await Promise.all(
  [
    ['wallet', ['month', 'day', 'week', 'all']],
    ['agent', ['30d', '7d', '90d', '1y']],
  ].map(async ([source, periods]) => {
    for (const window of periods) {
      const data = await snapshot(
        { action: 'board', source, window },
        source === 'wallet' ? 660000 : 105000,
      )
      console.log(
        source,
        window,
        data?.rows?.length ?? 'unavailable',
        data?.at,
        data?.stale ? 'stale' : '',
      )
      for (const { address } of (data?.profitRows ?? data?.rows)?.slice(
        0,
        source === 'wallet' ? 21 : 7,
      ) ?? []) {
        queue.set(source + address, { source, address })
      }
    }
  }),
)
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
