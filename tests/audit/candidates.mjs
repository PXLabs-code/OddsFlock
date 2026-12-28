// Node 24, standalone. Run with --live only. Resolve the app's TS imports without host dependencies.
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] !== '--live') throw Error('Use --live to read public Polymarket data')
registerHooks({
  resolve(id, context, next) {
    if (!id.startsWith('@/')) return next(id, context)
    return { shortCircuit: true, url: new URL('../../src/' + id.slice(2) + '.ts', import.meta.url).href }
  },
})
const { PublicReads } = await import('@/services/polymarket/source')
const { publicList } = await import('@/services/polymarket/fields')
const { periodStats } = await import('@/features/leaderboard/period')
const { activityPage } = await import('@/services/markets/sources')
let requests = 0
let stopped = false
const fetcher = async (url, init) => {
  const parsed = new URL(url)
  if (
    parsed.origin !== 'https://data-api.polymarket.com' ||
    init.method !== 'GET' ||
    !/^\/v2\/(leaderboard|positions|user-pnl|activity)$/.test(parsed.pathname) ||
    stopped ||
    requests >= 300
  )
    throw Error('STOP')
  await wait(240)
  requests++
  const r = await fetch(url, { ...init, credentials: 'omit', redirect: 'error' })
  if (r.status === 429) stopped = true
  return r
}
const output = (data) => console.log(JSON.stringify(data))
const now = () => new Date().toISOString()
const sample = []
output({ start: now() })
for (const period of ['day', 'week']) {
  const reads = new PublicReads({ fetcher, budgetMs: 16000, requestMs: 12000 })
  const stats = {}
  let candidates
  try {
    candidates = await reads.read(
      'leaderboard',
      { time_period: period, limit: '21' },
      reads.deadline(),
      (body) => publicList(body, 500),
    )
  } catch {
    output({ period, sourceUnavailable: true })
    continue
  }
  const cutoff = Math.floor(candidates.at / 3600) * 3600
  const start = cutoff - 86400 * (period === 'day' ? 1 : 7)
  for (const [index, user] of candidates.value.entries()) {
    if (stopped) break
    if (period === 'day' && index < 5) sample.push(user.address)
    let stage = 'start'
    let diagnostic
    const instrumented = {
      deadline: () => reads.deadline(),
      read: async (route, params, deadline, parse, long, projection) => {
        stage = route + (params.status ? '-' + params.status : '')
        return reads.read(
          route,
          params,
          deadline,
          (body) => {
            try {
              return parse(body)
            } catch (e) {
              const data = body.data
              const points = data?.points
              diagnostic = Array.isArray(points)
                ? {
                    points: points.length,
                    opening: points.some((x) => x.timestamp === start),
                    closing: points.some((x) => x.timestamp === cutoff),
                    latestVsCutoff: points.at(-1)?.timestamp - cutoff,
                    earliestVsStart: points[0]?.timestamp - start,
                    unsorted: points.some((x, i) => i > 0 && x.timestamp <= points[i - 1].timestamp),
                  }
                : { count: data?.length, missing: data == null }
              throw e
            }
          },
          long,
          projection,
        )
      },
    }
    let status
    try {
      const value = await periodStats(instrumented, user.address, period, candidates.at)
      status = value.reason ?? 'rankable'
    } catch (e) {
      status = 'failed'
      output({
        period,
        candidate: index + 1,
        stage,
        diagnostic,
        error: /^[A-Z_]+$/.test(e.message) ? e.message : e.name,
      })
    }
    stats[status] = (stats[status] || 0) + 1
  }
  output({ period, cutoff: new Date(cutoff * 1000).toISOString(), stats, reads: reads.takeStats() })
}
const fills = { count: 0, same: 0, maxDollarDiff: 0, overOneCent: 0, parseErrors: 0 }
for (const user of sample) {
  if (stopped) break
  const reads = new PublicReads({ fetcher, budgetMs: 16000, requestMs: 12000 })
  try {
    await reads.read(
      'activity',
      { user, full_history: 'true', type: 'TRADE', limit: '100' },
      reads.deadline(),
      (body) => {
        const { rows } = activityPage(body)
        for (const [i, r] of rows.entries()) {
          const raw = body.data[i]
          if (!Number.isFinite(raw.usdc_size)) continue
          const amount = Number((BigInt(r.priceMicro) * BigInt(r.sizeMicro)) / 1000000n)
          const error = Math.abs(amount - Math.round(raw.usdc_size * 1e6))
          fills.count++
          if (!error) fills.same++
          if (error > 10000) fills.overOneCent++
          fills.maxDollarDiff = Math.max(fills.maxDollarDiff, error / 1e6)
        }
        return true
      },
    )
  } catch {
    fills.parseErrors++
  }
}
output({ fills, requests, stopped, end: now() })
