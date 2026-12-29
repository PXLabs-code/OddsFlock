// Node 22+. Only read public snapshots from this Site. The server controls
// expiry and refresh leases. No credentials, cache bypass or publishing.
import { setTimeout as wait } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { retryMs, warmFeed } from './discovery-round.mjs'
import { taskOrigin } from './task-origin.mjs'
const endpoint = taskOrigin() + '/api/v4/discover/'
const args = process.argv.slice(2)
if (args.length > 1 || (args.length && !['--once', '--boards-only'].includes(args[0])))
  throw Error('USAGE')
const once = args[0] === '--once'
const validAddress = (s) => typeof s === 'string' && /^0x[0-9a-f]{40}$/.test(s) && !/^0x0+$/.test(s)

// Check the ranks as published, including exact wallet ratios and ties.
// Comparing the displayed percentages would hide small denominator differences.
function ranks(rows) {
  const net = (r) => (r.proof ? r.proof.closingMicro - r.proof.openingMicro : r.pnl)
  if (
    rows.some(
      (r, i, a) =>
        (i > 0 && net(r) > net(a[i - 1])) ||
        r.rank !== (i && net(r) === net(a[i - 1]) ? a[i - 1].rank : i + 1),
    )
  )
    return false
  function compare(a, b) {
    if (!a.proof) return b.roi - a.roi
    const left = BigInt(a.proof.closingMicro - a.proof.openingMicro) * BigInt(b.proof.buyMicro)
    const right = BigInt(b.proof.closingMicro - b.proof.openingMicro) * BigInt(a.proof.buyMicro)
    return left === right ? 0 : left > right ? -1 : 1
  }
  return [...rows]
    .sort(compare)
    .every((r, i, a) => r.roiRank === (i && compare(r, a[i - 1]) === 0 ? a[i - 1].roiRank : i + 1))
}

function current(data, params) {
  const now = Math.floor(Date.now() / 1000)
  if (
    !Array.isArray(data?.rows) ||
    data.stale ||
    data.refreshing ||
    (data.partial !== undefined && data.partial !== false) ||
    !Number.isFinite(data.at) ||
    data.at <= 0 ||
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
    !Number.isSafeInteger(data.total) ||
    data.total < data.sample ||
    data.sample > (params.source === 'wallet' ? 1000 : 100) ||
    Object.values(data.excluded ?? {}).some((n) => !Number.isSafeInteger(n) || n <= 0) ||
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
        !validAddress(r.address) ||
        typeof r.name !== 'string' ||
        !Array.isArray(r.trend) ||
        !r.trend.every(Number.isFinite) ||
        r.audit !== undefined ||
        r.reason ||
        !Number.isFinite(r.pnl) ||
        !Number.isFinite(r.roi) ||
        !Number.isFinite(r.cost) ||
        r.cost <= 0,
    )
  )
    return false
  if (params.source === 'agent')
    return (
      data.formula === 'olas-v1' &&
      data.cutoff === data.at &&
      now - Math.floor(data.at) < 5400 &&
      data.profitRows === undefined &&
      data.rows.every((r) => !r.proof) &&
      ranks(data.rows)
    )
  const step = params.window === 'all' ? 86400 : 3600
  const start =
    params.window === 'all' ? 0 : data.cutoff - 86400 * { day: 1, week: 7, month: 30 }[params.window]
  return (
    data.formula === 'buys-v1' &&
    !(data.rows.length < 100 && data.excluded?.['尚未核验'] > 0) &&
    Number.isSafeInteger(data.at) &&
    data.total === data.sample &&
    Array.isArray(data.profitRows) &&
    data.profitRows.length > 0 &&
    data.profitRows.length <= Math.min(data.sample, 100) &&
    new Set(data.profitRows.map((r) => r.address)).size === data.profitRows.length &&
    data.profitRows.every(
      (r, i, a) =>
        r.source === 'wallet' &&
        validAddress(r.address) &&
        r.audit === undefined &&
        r.proof === undefined &&
        r.reason === undefined &&
        typeof r.name === 'string' &&
        r.count === null &&
        r.accuracy === null &&
        Array.isArray(r.trend) &&
        r.trend.length === 0 &&
        r.roi === null &&
        r.cost === null &&
        Number.isFinite(r.pnl) &&
        Number.isSafeInteger(Math.round(r.pnl * 1e6)) &&
        r.pnl === Math.round(r.pnl * 1e6) / 1e6 &&
        (!i || r.pnl <= a[i - 1].pnl) &&
        r.rank === (i && r.pnl === a[i - 1].pnl ? a[i - 1].rank : i + 1),
    ) &&
    data.cutoff === Math.floor(data.at / step) * step &&
    Math.floor(data.at / 3600) >= Math.floor((now - 240) / 3600) &&
    data.rows.every(
      (r) =>
        r.proof?.cutoff === data.cutoff &&
        r.trend.at(-1) === r.pnl &&
        Number.isSafeInteger(r.proof.closingMicro - r.proof.openingMicro) &&
        [
          r.proof.buyMicro,
          r.proof.buyCount,
          r.proof.openingMicro,
          r.proof.closingMicro,
          r.proof.verifiedPages,
        ].every(Number.isSafeInteger) &&
        (start !== 0 || r.proof.openingMicro === 0) &&
        r.proof.verifiedPages <= 10 &&
        r.proof.verifiedPages <= r.proof.buyCount &&
        r.proof.buyCount <= 500 * r.proof.verifiedPages &&
        r.proof.start === start &&
        r.proof.buyMicro / 1e6 === r.cost &&
        r.proof.verifiedPages > 0 &&
        r.proof.buyCount > 0 &&
        Array.isArray(r.proof.pages) &&
        r.proof.pages.length > 0 &&
        r.proof.pages.length <= 10 &&
        r.proof.pages.every(
          (p) =>
            Number.isSafeInteger(p.count) &&
            p.count > 0 &&
            p.count <= 500 &&
            Number.isSafeInteger(p.amount) &&
            p.amount > 0 &&
            /^[a-f0-9]{64}$/.test(p.digest),
        ) &&
        r.proof.pages.reduce((n, p) => n + p.amount, 0) === r.proof.buyMicro &&
        r.proof.pages.reduce((n, p) => n + p.count, 0) === r.proof.buyCount &&
        (r.proof.closingMicro - r.proof.openingMicro) / 1e6 === r.pnl &&
        (r.proof.closingMicro - r.proof.openingMicro) / r.proof.buyMicro === r.roi,
    ) &&
    ranks(data.rows)
  )
}

async function observe(params, timeout) {
  const response = await fetch(endpoint + '?' + new URLSearchParams(params), {
    headers: { 'X-OddsFlock': 'discover' },
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(timeout),
  }).catch(() => null)
  if (!response) return { status: 'NETWORK' }
  const retry = retryMs(response.headers.get('retry-after'), Date.now())
  const tag = response.headers.get('x-cache-status')
  if (response.status === 200 && tag === 'fresh') {
    // Headers can arrive before a connection drops or the request times out.
    // Only retry a failed read, never a complete but invalid snapshot.
    const text = await response.text().catch(() => null)
    if (text === null) return { status: 'NETWORK', retry }
    try {
      const data = JSON.parse(text)
      if (current(data, params)) return { status: 'READY', board: data }
    } catch {
      /* malformed public wire */
    }
    return { status: 'REJECTED' }
  }
  await response.body?.cancel().catch(() => {})
  if (response.status === 429) return { status: 'THROTTLED', retry }
  if (response.status === 202 && tag !== 'refreshing') return { status: 'REJECTED' }
  if ((response.status === 202 || response.status === 200) && tag === 'refreshing')
    return { status: 'PENDING', retry }
  if (response.status === 200 && tag !== 'stale') return { status: 'REJECTED' }
  // The Worker can expose a shared upstream cooldown as either a stale
  // response or a 503 with Retry-After. Respect both across the feed.
  if (response.status === 200 || response.status >= 500)
    return { status: retry > 0 ? 'THROTTLED' : 'UNAVAILABLE', retry }
  return { status: 'DENIED' }
}

const groups = await Promise.all(['wallet', 'agent'].map((source) => warmFeed(source, observe, { once })))
const results = groups.flat()
const boards = results.map(({ board, ...state }) => {
  if (!board) return state
  // A slow sibling may have crossed an hourly boundary. Recheck ages at
  // reporting time and do not warm trades for a stale or rejected generation.
  if (!current(board, state)) return { ...state, status: 'STALE' }
  return {
    ...state,
    at: board.at,
    cutoff: board.cutoff,
    amount: (board.profitRows ?? board.rows).length,
    rate: board.rows.length,
  }
})
if (boards.some((b) => b.status !== 'READY')) process.exitCode = 1
console.log(JSON.stringify({ scope: 'PUBLIC_REFERENCE_ONLY', boards }))

// Same per-source concurrency as board reads. One shared Retry-After must
// also hold back that source's trade requests, including after the last board.
async function trades(source) {
  const queue = new Set()
  for (const [i, row] of results.entries()) {
    if (row.source !== source || boards[i].status !== 'READY') continue
    for (const item of (row.board.profitRows ?? row.board.rows).slice(0, source === 'wallet' ? 21 : 7))
      queue.add(item.address)
  }
  const stats = { source, planned: queue.size, completed: 0, throttled: false }
  if (boards.some((b) => b.source === source && b.status === 'THROTTLED'))
    return { ...stats, throttled: true }
  for (const address of queue) {
    const end = Date.now() + 25000
    let failures = 0,
      success = false
    for (let attempt = 0; attempt < 17 && Date.now() < end; attempt++) {
      const r = await observe(
        { action: 'trades', source, address },
        Math.min(15000, Math.max(1, end - Date.now())),
      )
      if (r.status === 'READY') {
        stats.completed++
        success = true
        break
      }
      if (r.status === 'THROTTLED') return { ...stats, throttled: true }
      if (r.status === 'DENIED' || r.status === 'REJECTED') break
      const pending = r.status === 'PENDING'
      if (!pending && ++failures > 2) break
      const delay = Math.max(r.retry || 0, pending ? 1500 : 1000 * 3 ** failures)
      if (Date.now() + delay >= end) break
      await wait(delay)
    }
    if (!success) process.exitCode = 1
    await wait(450)
  }
  return stats
}
if (!args.length) {
  const pages = await Promise.all(['wallet', 'agent'].map(trades))
  if (pages.some((group) => group.completed !== group.planned)) process.exitCode = 1
  console.log(JSON.stringify({ scope: 'PUBLIC_TRADES_ONLY', pages }))
}
