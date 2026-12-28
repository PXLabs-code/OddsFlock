// Explicitly opt in. One pass of anonymous public GETs, no cookies, RPC, account or clock endpoints.
// No addresses, source rows or query strings in the report. This is a point-in-time comparison.
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] !== '--live') throw Error('Use --live for the public comparison only')
const site = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v4/discover/'
const poly = 'https://data-api.polymarket.com/v2/'
const olas = 'https://predict.olas.network/api/leaderboard'
const intervals = { day: '1w', week: '1m', month: 'all', all: 'all' }
const output = (data) => console.log(JSON.stringify(data))
let requests = 0
const unavailable = new Set()
async function get(path, params) {
  if (unavailable.has(path) || requests >= 360) throw Error('stopped')
  await wait(220)
  requests++
  const r = await fetch(path + '?' + new URLSearchParams(params), {
    method: 'GET',
    headers: { Accept: 'application/json', ...(path === site && { 'X-OddsFlock': 'discover' }) },
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(18000),
  })
  if (r.status === 429) unavailable.add(path)
  if (r.status !== 200) {
    await r.body?.cancel()
    throw Error('HTTP ' + r.status)
  }
  return r.json()
}
const reason = (e) =>
  /^(HTTP \d{3}|stopped|invalid|pages|missing endpoint|coverage)$/.test(e.message) ? e.message : e.name
const count = (items, test) => items.filter(test).length
const at = (s) => new Date(1000 * s).toISOString()
const badRank = (rows) =>
  count(rows, (r) =>
    ['pnl', 'roi'].some(
      (k) => r[k === 'pnl' ? 'rank' : 'roiRank'] !== count(rows, (x) => x[k] > r[k]) + 1,
    ),
  )
const near = (a, b, tolerance = 0.005) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < tolerance
const addr = (s) => {
  if (!/^0x[a-f0-9]{40}$/i.test(s)) throw Error('invalid')
  return s.toLowerCase()
}
const sampled = []
output({ start: new Date().toISOString() })
for (const [source, windows] of [
  ['wallet', Object.keys(intervals)],
  ['agent', ['7d', '30d', '90d', '1y']],
]) {
  for (const window of windows) {
    try {
      const b = await get(site, { source, window, action: 'board' })
      const rows = b.rows
      const info = {
        source,
        window,
        at: at(b.at),
        rows: rows.length,
        total: b.total,
        stale: !!b.stale,
        partial: !!b.partial,
        refreshing: !!b.refreshing,
        wrongRank: badRank(rows),
        distinct: new Set(rows.map((x) => addr(x.address))).size,
        invalid: count(rows, (r) => !(r.cost > 0) || ![r.pnl, r.roi].every(Number.isFinite)),
      }
      if (source === 'agent') {
        const raw = await get(olas, {
          agentType: 'polystrat',
          rankBy: 'pnl',
          window,
          offset: '0',
          limit: '100',
        })
        if (raw.window !== window || raw.agentType !== 'polystrat' || raw.rankBy !== 'pnl')
          throw Error('invalid')
        const upstream = raw.agents.filter((r) => r.volume > 0)
        const byId = new Map(upstream.map((r) => [addr(r.address), r]))
        info.olasAt = raw.updatedAt
        info.olasValid = upstream.length
        info.sameVersion = Date.parse(raw.updatedAt) === b.at * 1000
        info.exact = count(rows, (r) => {
          const o = byId.get(r.address)
          return (
            o &&
            r.pnl === o.pnl &&
            r.roi === o.roi &&
            r.accuracy === o.accuracy &&
            r.cost === o.volume &&
            r.count === o.trades
          )
        })
      } else {
        const upstream = await get(poly + 'leaderboard', { time_period: window, limit: '21' })
        const candidates = new Set(upstream.data.map((x) => addr(x.user_id)))
        info.inCurrentSample = count(rows, (r) => candidates.has(r.address))
        info.ratioMatches = count(rows, (r) => near(r.pnl / r.cost, r.roi, 1e-10))
        sampled.push({ window, rows, end: Math.floor(b.at / 3600) * 3600 })
      }
      output(info)
    } catch (e) {
      output({ source, window, error: reason(e) })
    }
  }
}

// Compute independently in dollars, comparing at published cent / 0.01 percentage point precision.
// Re-reading current positions filtered by last_event_at cannot reconstruct a historical portfolio.
async function positions(user, status, start, end) {
  const rows = []
  let cursor = ''
  const used = new Set()
  for (let i = 0; i < 5; i++) {
    const response = await get(poly + 'positions', {
      user,
      status,
      sort_by: 'TIMESTAMP',
      sort_direction: 'DESC',
      limit: '250',
      ...(start > 0 && { start: String(start + 1) }),
      end: String(end),
      ...(cursor && { cursor }),
    })
    for (const p of response.data) {
      if (
        addr(p.proxy_wallet) !== user ||
        !(p.last_event_at > start && p.last_event_at <= end) ||
        (status === 'CLOSED') !== (p.status === 'CLOSED')
      )
        throw Error('invalid')
      rows.push(p)
    }
    cursor = response.pagination.next_cursor
    if (cursor === null && !response.pagination.has_more) return rows
    if (!cursor || used.has(cursor)) throw Error('invalid')
    used.add(cursor)
  }
  throw Error('pages')
}

for (const { window, rows, end } of sampled) {
  const start = end - { day: 1, week: 7, month: 30, all: Infinity }[window] * 86400
  const totals = {
    window,
    cutoff: at(end),
    published: rows.length,
    pnlMatch: 0,
    costMatch: 0,
    roiMatch: 0,
    winsAndCountMatch: 0,
    comparable: 0,
    positions: 0,
    pnlRead: 0,
  }
  const errors = {}
  const rechecked = []
  const later = { rows: 0, positions: 0, estimatedCost: 0 }
  for (const row of rows) {
    try {
      const user = addr(row.address)
      const fidelity = window === 'all' ? '1d' : '1h'
      const interval = intervals[window]
      const { data } = await get(poly + 'user-pnl', { user, interval, fidelity })
      if (addr(data.proxy_wallet) !== user || data.interval !== interval || data.fidelity !== fidelity)
        throw Error('invalid')
      const points = data.points.filter((x) => x.timestamp >= start && x.timestamp <= end)
      if (
        !points.length ||
        (window === 'all'
          ? end - points.at(-1).timestamp > 86400
          : points[0].timestamp !== start || points.at(-1).timestamp !== end)
      )
        throw Error('missing endpoint')
      const balance = (p) => p.realized_pnl + p.unrealized_pnl
      const pnl = balance(points.at(-1)) - (window === 'all' ? 0 : balance(points[0]))
      totals.pnlRead++
      if (near(row.pnl, pnl)) totals.pnlMatch++
      if (!near(row.pnl, pnl) || (window === 'all' && points.at(-1).timestamp !== end))
        output({
          window,
          rank: row.rank,
          observedEnd: at(points.at(-1).timestamp),
          pnlDelta: +(pnl - row.pnl).toFixed(4),
        })
      const held = [
        ...(await positions(user, 'CLOSED', start, end)),
        ...(await positions(user, 'OPEN', start, end)),
      ]
      if (
        !held.length ||
        new Set(held.map((p) => p.token_id)).size !== held.length ||
        held.some((p) => !(p.avg_price > 0 && p.total_size > 0))
      )
        throw Error('coverage')
      const cost = held.reduce((acc, p) => acc + p.avg_price * p.total_size, 0)
      const moved = held.filter((p) => p.last_event_at > points.at(-1).timestamp)
      if (moved.length) {
        later.rows++
        later.positions += moved.length
        later.estimatedCost += moved.reduce((acc, p) => acc + p.avg_price * p.total_size, 0)
      }
      rechecked.push({ before: row.roiRank, roi: pnl / cost })
      const done = held.filter((p) => ['CLOSED', 'REDEEMABLE', 'REDEEMABLE_LOST'].includes(p.status))
      const wins = count(done, (p) => p.realized_pnl + (p.status === 'CLOSED' ? 0 : p.unrealized_pnl) > 0)
      totals.comparable++
      totals.positions += held.length
      if (near(cost, row.cost)) totals.costMatch++
      if (near(pnl / cost, row.roi, 0.00005)) totals.roiMatch++
      if (done.length === row.count && wins === row.wins) totals.winsAndCountMatch++
      if (
        !near(cost, row.cost) ||
        !near(pnl / cost, row.roi, 0.00005) ||
        done.length !== row.count ||
        wins !== row.wins
      )
        output({
          window,
          rank: row.rank,
          costDelta: +(cost - row.cost).toFixed(2),
          roiDeltaPp: +((pnl / cost - row.roi) * 100).toFixed(4),
          countDelta: done.length - row.count,
          winsDelta: wins - row.wins,
        })
    } catch (e) {
      const id = reason(e)
      errors[id] = (errors[id] ?? 0) + 1
    }
  }
  if (window === 'all')
    totals.lastEventAfterPnlPoint = { ...later, estimatedCost: +later.estimatedCost.toFixed(2) }
  // Compare only within the entire published set. Do not rank an incomplete re-read.
  if (rows.length > 0 && rechecked.length === rows.length) {
    const changes = rechecked.map(({ before, roi }) =>
      Math.abs(before - (1 + rechecked.filter((x) => x.roi > roi + 1e-10).length)),
    )
    totals.changedRoiRanks = changes.filter((x) => x !== 0).length
    totals.maxRankShift = Math.max(...changes)
  }
  output({ ...totals, errors })
}
output({ end: new Date().toISOString(), requests })
