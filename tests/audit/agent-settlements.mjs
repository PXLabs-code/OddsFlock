// Recalculate seven-day Agent figures using the public settlement index.
// This opt-in process uses only read-only GraphQL queries and public HTTP GET.
// Output only aggregate figures. Never send a key, cookie or private account identifier.
import { setTimeout as wait } from 'node:timers/promises'
if (process.argv[2] !== '--live') throw Error('Use --live to read the public settlement sources')
const app =
  'https://predict.olas.network/api/leaderboard?agentType=polystrat&rankBy=pnl&window=7d&offset=0&limit=100'
const squid = 'https://subgraph.autonolas.tech/squid/predict-polymarket/graphql'
const mech = 'https://mech-analytics-api.autonolas.tech/v1/data/scored-rows?'
const day = 86400
const report = { start: new Date().toISOString(), requests: 0 }
let stage = 'board'
const check = (v) => {
  if (!v) throw Error('unexpected shape')
}
async function read(url, query, variables) {
  check(url === app || (url === squid && query?.startsWith('query ')) || url.startsWith(mech))
  if (report.requests >= 60) throw Error('budget')
  await wait(450)
  report.requests++
  const r = await fetch(url, {
    method: query ? 'POST' : 'GET',
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', ...(query ? { 'Content-Type': 'application/json' } : {}) },
    body: query ? JSON.stringify({ query, variables }) : undefined,
    signal: AbortSignal.timeout(20000),
  })
  if (!r.ok) throw Error('HTTP ' + r.status)
  if (Number(r.headers.get('content-length') ?? 0) > 12 * 1024 * 1024) throw Error('size')
  const b = await r.json()
  if (query && (b.errors || !b.data)) throw Error('query unavailable')
  return query ? b.data : b
}
const daysQuery =
  'query SettledDays($ids:[String!]!,$from:BigInt!){dailyProfitStatistics(limit:1000,orderBy:id_ASC,where:{date_gte:$from,traderAgentId_in:$ids}){date traderAgentId dailyTradedSettled dailyProfit profitParticipants} squidStatus{height}}'
const questionQuery =
  'query Resolved($ids:[String!]!){questions(limit:500,where:{id_in:$ids}){id metadata{title} resolution{winningIndex}}}'
const betQuery =
  'query SettledBets($bettor:String!,$ids:[String!]!,$cursor:String!){bets(limit:1000,orderBy:id_ASC,where:{bettorId_eq:$bettor,questionId_in:$ids,id_gt:$cursor}){id bettorId outcomeIndex amount shares isBuy questionId}}'
const safeError = (e) =>
  /^(HTTP \d{3}|unexpected shape|budget|size|query unavailable)$/.test(e.message) ? e.message : e.name
const asDollars = (n) => Number(n) / 1e6
const near = (x, y) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.000001
async function main() {
  const fromBoard = await read(app)
  const asOf = Date.parse(fromBoard.updatedAt) / 1000
  check(
    Number.isFinite(asOf) &&
      fromBoard.agentType === 'polystrat' &&
      fromBoard.window === '7d' &&
      fromBoard.rankBy === 'pnl',
  )
  const begin = Math.floor(asOf / day) * day - 6 * day
  const sample = fromBoard.agents.filter((r) => r.volume > 0).slice(0, 10)
  const ids = sample.map((r) => r.address.toLowerCase())
  check(ids.length && new Set(ids).size === ids.length && ids.every((x) => /^0x[0-9a-f]{40}$/.test(x)))
  Object.assign(report, { published: fromBoard.updatedAt, agents: ids.length })
  stage = 'daily'
  const { dailyProfitStatistics: daily, squidStatus } = await read(squid, daysQuery, {
    ids,
    from: String(begin),
  })
  check(
    daily.length > 0 &&
      daily.length < 1000 &&
      daily.every(
        (r) => ids.includes(r.traderAgentId.toLowerCase()) && r.date >= begin && r.date <= asOf,
      ),
  )
  report.days = daily.length
  report.indexHeight = Number(squidStatus.height)
  const markets = [
    ...new Set(daily.flatMap((x) => x.profitParticipants ?? []).map((s) => s.toLowerCase())),
  ]
  check(markets.length && markets.every((id) => /^0x[a-f0-9]{64}$/.test(id)))
  report.questions = markets.length
  const answers = new Map()
  stage = 'resolutions'
  for (let i = 0; i < markets.length; i += 500) {
    const q = await read(squid, questionQuery, { ids: markets.slice(i, i + 500) })
    for (const row of q.questions) {
      if (row.resolution?.winningIndex == null) continue
      answers.set(row.id.toLowerCase(), {
        winner: Number(row.resolution.winningIndex),
        title: row.metadata?.title,
      })
    }
  }
  const checks = []
  report.emptyDays = 0
  report.unknownCosts = 0
  report.unresolved = 0
  const withFees = process.argv.includes('--fees')
  const input = []
  stage = 'bets'
  for (const [i, who] of ids.entries()) {
    const days = daily.filter((r) => r.traderAgentId.toLowerCase() === who)
    const dates = new Map()
    const titles = new Map()
    for (const row of days)
      for (const raw of row.profitParticipants ?? []) {
        const id = raw.toLowerCase()
        const d = Number(row.date)
        dates.set(id, Math.max(dates.get(id) ?? 0, d))
        const title = answers.get(id)?.title
        if (title) titles.set(title, Math.max(titles.get(title) ?? 0, d))
      }
    const markets = [...dates.keys()]
    const counted = new Map()
    const unique = new Set()
    let buy = 0n,
      buys = 0,
      hits = 0,
      eligible = 0,
      settledPayout = 0n,
      allBinaryBuys = true
    for (let offset = 0; offset < markets.length; offset += 500) {
      let cursor = ''
      for (;;) {
        const batch = markets.slice(offset, offset + 500)
        const response = await read(squid, betQuery, { bettor: who, ids: batch, cursor })
        for (const b of response.bets) {
          const id = b.questionId.toLowerCase()
          check(b.bettorId.toLowerCase() === who && batch.includes(id) && !unique.has(b.id))
          unique.add(b.id)
          const answer = answers.get(id)
          if (!answer) {
            report.unresolved++
            continue
          }
          if (!b.isBuy || ![0, 1].includes(answer.winner) || BigInt(b.shares) <= 0n) allBinaryBuys = false
          if (answer.winner === Number(b.outcomeIndex)) settledPayout += BigInt(b.shares)
          if (answer.winner >= 0) {
            eligible++
            if (answer.winner === Number(b.outcomeIndex)) hits++
          }
          const amount = BigInt(b.amount)
          if (amount > 0n) {
            buy += amount
            buys++
          }
          counted.set(id, (counted.get(id) ?? 0n) + (amount > 0n ? amount : 0n))
        }
        if (response.bets.length < 1000) break
        cursor = response.bets.at(-1).id
      }
    }
    const empty = days.filter((d) => !d.profitParticipants?.length)
    report.emptyDays += empty.length
    report.unknownCosts += empty.filter((d) => BigInt(d.dailyTradedSettled) > 0n).length
    const complete =
      markets.length > 0 &&
      markets.every((id) => counted.has(id)) &&
      empty.every((d) => BigInt(d.dailyTradedSettled) <= 0n)
    const gross = days.reduce((s, d) => s + BigInt(d.dailyProfit), 0n)
    const row = sample[i]
    const difference = asDollars(gross) - row.pnl
    const coverage = {
      trades: row.trades === buys,
      volume: near(row.volume, asDollars(buy)),
      accuracy: eligible ? near(row.accuracy, hits / eligible) : row.accuracy === null,
    }
    const comparable = complete && allBinaryBuys
    checks.push({
      complete,
      bets: unique.size,
      buys,
      ...coverage,
      comparable,
      cashflowMatches: comparable && gross === settledPayout - buy,
      cashflowWithinCent: comparable && Math.abs(asDollars(gross - settledPayout + buy)) < 0.01,
      feeMultipleOfCent: difference >= -1e-6 && near(100 * difference, Math.round(100 * difference)),
      roiUsingResidual: complete && near(row.roi, row.pnl / (asDollars(buy) + difference)),
    })
    input.push({ who, titles, gross, buy, row, complete })
  }
  report.bets = checks.reduce((s, r) => s + r.bets, 0)
  report.buys = checks.reduce((s, r) => s + r.buys, 0)
  report.matches = Object.fromEntries(
    [
      'complete',
      'trades',
      'volume',
      'accuracy',
      'comparable',
      'cashflowMatches',
      'cashflowWithinCent',
      'feeMultipleOfCent',
      'roiUsingResidual',
    ].map((k) => [k, checks.filter((r) => r[k]).length]),
  )
  if (!withFees) return
  // Read only agents with full buy cost coverage. Restrict to 2 pages each.
  // Historic requests attached to a title settled in the current window count on its settlement day.
  stage = 'fees'
  report.fees = {
    attempts: 0,
    pagedOut: 0,
    comparable: 0,
    observed: 0,
    pnlMatches: 0,
    roiMatches: 0,
    deltaCents: [],
    unmatched: [],
  }
  const stats = report.fees
  for (const { who, titles, gross, buy, row } of input.filter((x) => x.complete)) {
    let cursor
    stats.attempts++
    const used = new Set()
    let n = 0
    const times = []
    for (let i = 0; i < 2; i++) {
      const params = new URLSearchParams({
        requester: who,
        chain_id: '137',
        since: new Date((begin - 388 * day) * 1000).toISOString(),
        sort: 'requested_at',
        sort_direction: 'asc',
        limit: '2000',
        ...(cursor ? { cursor } : {}),
      })
      const page = await read(mech + params)
      for (const r of page.rows) {
        const t = Math.floor(Date.parse(r.requested_at) / 1000)
        check(typeof r.request_id === 'string' && Number.isFinite(t))
        if (used.has(r.request_id) || t > asOf) continue
        used.add(r.request_id)
        if (t >= begin || titles.has(r.question_title)) {
          n++
          times.push(t)
        }
      }
      cursor = page.next_cursor
      if (!cursor) break
    }
    if (cursor) {
      stats.pagedOut++
      continue
    }
    stats.comparable++
    stats.observed += n
    const profit = asDollars(gross) - 0.01 * n
    stats.deltaCents.push(Math.round(100 * (profit - row.pnl)))
    if (!near(row.pnl, profit))
      stats.unmatched.push({
        gapCents: Math.round(100 * (profit - row.pnl)),
        beforeWindow: times.filter((t) => t < begin).length,
        withinLastMinutes: [1, 5, 15, 60].map((m) => times.filter((t) => asOf - t < m * 60).length),
        lastTwoAgesSec: times.slice(-2).map((t) => asOf - t),
      })
    if (near(row.pnl, profit)) stats.pnlMatches++
    if (near(row.roi, profit / (asDollars(buy) + 0.01 * n))) stats.roiMatches++
  }
}
try {
  await main()
} catch (e) {
  report.failure = { stage, error: safeError(e) }
  process.exitCode = 1
}
console.log(JSON.stringify({ ...report, end: new Date().toISOString() }))
