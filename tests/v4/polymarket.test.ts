import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPolymarket } from '../../src/v4/polymarket'
import { PublicReads } from '../../src/v4/polymarket/source'
import type { RegistryAgent, RegistrySnapshot } from '../../src/v4/types'
import { fixture, wallet } from './public-data.mjs'

const asOf = 1_790_000_000
const now = () => asOf * 1000
const endpoint = 'https://data-api.polymarket.com'
const pin = 'poly-' + wallet(2)
type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>
function adapter(handle: Handler) {
  const fetcher: typeof fetch = async (input, init) => handle(new URL(String(input)), init)
  return fetcher
}
function profile(i: number): RegistryAgent {
  return {
    id: 'registered-' + i,
    name: 'Agent ' + i,
    description: 'local listing',
    polymarketAddress: wallet(i),
    creatorId: 'demo-a',
    createdAt: asOf - 600,
    archivedAt: null,
    watchers: 1,
    intentCount: 1,
    intentMicro: 123450000,
    watching: true,
    myIntentMicro: 123450000,
  }
}
function registry(...ids: number[]): RegistrySnapshot {
  return { viewer: { id: 'demo-b', nextCreationAt: 0 }, asOf, agents: ids.map(profile) }
}

test('realistic data contract A–E: independent PnL and estimated ROI ranks, separate cohorts, no personal outbound data', async () => {
  const calls: { url: URL; init?: RequestInit }[] = []
  const api = createPolymarket({
    now,
    fetcher: adapter((url, init) => {
      calls.push({ url, init })
      return fixture(url, asOf)
    }),
  })
  const input = registry(1, 2, 3, 4, 5)
  const board = await api.getBoard(input, 'week')
  assert.equal(board.referencesError, false)
  assert.deepEqual(
    board.agents.map((a) => [a.pnlRank, a.roiRank, a.closed.roiBps, a.closed.reason]),
    [
      [2, 1, 1500, null],
      [1, 3, 1000, null],
      [3, null, null, 'unknown_cost'],
      [4, null, null, 'incomplete'],
      [null, 1, 1500, null],
    ],
  )
  assert.equal(board.agents[2].pnlMicro, 0)
  assert.equal(board.agents[3].pnlMicro, -5_000_000)
  assert.equal(board.agents[4].source, 'unranked')
  assert.equal(board.agents[0].name, 'Agent 1')
  assert.equal(board.agents[0].myIntentMicro, 123450000)
  assert.equal(board.references.length, 4)
  assert.equal(board.references[0].name, 'Birch')
  assert.equal(board.references[0].roiRank, 2)
  assert(board.references.every((a) => a.reference && !a.intentMicro && !a.watching))
  assert.equal(
    calls.filter(
      ({ url }) => url.pathname.endsWith('/positions') && url.searchParams.get('user') === wallet(1),
    ).length,
    2,
  )
  const second = calls.find(({ url }) => url.searchParams.get('cursor') === 'next+/=')!.url.searchParams
  assert.equal(second.get('sort_by'), 'TIMESTAMP')
  assert.equal(second.get('sort_direction'), 'DESC')
  assert.equal(second.get('status'), 'CLOSED')
  assert(second.has('user'))
  for (const { url, init } of calls) {
    assert.equal(url.origin, endpoint)
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.body, undefined)
    assert(!/demo-a|demo-b|intent|123450000|registered-|local%20listing/.test(url.href))
    assert.deepEqual(Object.keys(init?.headers || {}), ['Accept'])
  }
  // The public cache never persists the local user's saved state.
  const secondViewer = registry(1)
  secondViewer.viewer.id = 'demo-a'
  secondViewer.agents[0].watching = false
  secondViewer.agents[0].myIntentMicro = 0
  const current = await api.getBoard(secondViewer, 'week')
  assert.equal(current.agents.length, 1)
  assert.equal(current.agents[0].source, 'cached')
  assert.equal(current.agents[0].myIntentMicro, 0)
  assert.equal(current.agents[0].watching, false)
  assert.equal(current.agents[0].pnlRank, 1)
  assert.equal(current.agents[0].platformRank, 2)
})

test('a pinned comparison address may leave the top sample, archived agents and missing inputs do not rank', async () => {
  const api = createPolymarket({ now, fetcher: adapter((url) => fixture(url, asOf)) })
  const local = registry(1, 2)
  local.agents[1].archivedAt = asOf
  const week = await api.getBoard(local, 'week', pin)
  assert.equal(week.pinned, undefined)
  assert.equal(week.agents[1].pnlRank, null)
  assert.equal(week.agents[1].roiRank, null)
  assert.equal(week.agents[0].pnlRank, 1)
  const day = await api.getBoard(local, 'day', pin)
  assert.equal(day.pinned?.id, pin)
  assert.equal(day.pinned?.reference, true)
  assert.equal(day.pinned?.pnlRank, null)
  assert.equal(day.pinned?.roiRank, null)
  assert(!day.references.some((a) => a.id === pin))
  const month = await api.getBoard(local, 'month')
  assert.equal(month.referencesError, true)
  assert.equal(month.agents[0].source, 'unavailable')
  assert.equal(month.agents[0].pnlMicro, null)
  assert.equal(month.agents[0].roiRank, 1)
})

test('detail is a cumulative series plus independent open positions. A failed or mismatched leg cannot erase the other', async () => {
  const api = createPolymarket({ now, fetcher: adapter((url) => fixture(url, asOf)) })
  const detail = await api.getDetail(wallet(2), 'week')
  assert.deepEqual(
    detail.points?.map((p) => p.pnlMicro),
    [20, 18, 29, 21, 25, 35].map((n) => n * 1e6),
  )
  assert.deepEqual(detail.positions, [
    {
      status: 'OPEN',
      title: 'Demo weather market',
      outcome: 'Over 20 degrees',
      slug: 'demo-weather',
      size: 100,
      valueMicro: 48_250_000,
      pnlMicro: -15_500_000,
    },
    {
      status: 'REDEEMABLE',
      title: 'Settled sample',
      outcome: 'Below 10 degrees',
      slug: 'settled-sample',
      size: 50,
      valueMicro: 0,
      pnlMicro: -21_000_000,
    },
  ])
  const broken = createPolymarket({
    now,
    fetcher: adapter(async (url) => {
      const raw = await fixture(url, asOf).json()
      if (url.pathname.endsWith('user-pnl')) raw.data.proxy_wallet = wallet(7)
      else {
        raw.data[0].event_slug = 'https://invalid.example/'
        raw.data[0].unrealized_pnl = null
      }
      return Response.json(raw)
    }),
  })
  const result = await broken.getDetail(wallet(2), 'week')
  assert.equal(result.points, null)
  assert.equal(result.positions?.[0].slug, null)
  assert.equal(result.positions?.[0].pnlMicro, null)
  const missing = await api.getDetail(wallet(6), 'week')
  assert.equal(missing.points, null)
  assert.equal(missing.positions, null)
  await assert.rejects(api.getDetail('https://invalid.example', 'week'))
  await assert.rejects(api.getDetail(wallet(0), 'week'))
  await assert.rejects(api.getBoard(registry(1), 'all', 'not-a-pin'))
})

test('only observations at the requested resolution and within the period can be charted', async () => {
  for (const issue of ['resolution', 'future', 'past', 'boundary', 'valid'] as const) {
    const api = createPolymarket({
      now,
      fetcher: adapter(async (url) => {
        const raw = await fixture(url, asOf).json()
        if (url.pathname.endsWith('/user-pnl')) {
          raw.data.source_fidelity = '1d'
          if (issue === 'resolution') raw.data.fidelity = '1d'
          if (issue === 'future') raw.data.points.at(-1).timestamp = asOf + 1
          if (issue === 'past') raw.data.points[0].timestamp = asOf - 90 * 86400
          if (issue === 'boundary') raw.data.points[0].timestamp = asOf - 86400 - 3500
        }
        return Response.json(raw)
      }),
    })
    const { positions, points } = await api.getDetail(wallet(1), 'day')
    assert.equal(positions?.length, 1)
    if (issue === 'valid') assert.equal(points?.length, 6)
    else if (issue === 'boundary') {
      assert.equal(points?.length, 5)
      assert.equal(points?.[0].pnlMicro, 18_000_000)
    } else assert.equal(points, null)
  }
})

test('held position states stay distinct. Closed, invalid or foreign rows cannot enter the holdings panel', async () => {
  for (const [status, address, valid] of [
    ['REDEEMABLE_LOST', wallet(1), true],
    ['MERGEABLE', wallet(1), true],
    ['CLOSED', wallet(1), false],
    ['NEW_STATUS', wallet(1), false],
    ['REDEEMABLE', wallet(9), false],
  ] as const) {
    const api = createPolymarket({
      now,
      fetcher: adapter(async (url) => {
        const raw = await fixture(url, asOf).json()
        if (url.pathname.endsWith('/positions'))
          Object.assign(raw.data[0], { status, proxy_wallet: address })
        return Response.json(raw)
      }),
    })
    const { positions, points } = await api.getDetail(wallet(1), 'day')
    if (valid) assert.equal(positions?.[0].status, status)
    else assert.equal(positions, null)
    assert.equal(points?.length, 6)
  }
})

test('pagination stops at the window boundary and refuses disorder, duplicate records, cursor cycles and truncated data', async () => {
  for (const mode of [
    'covered',
    'bad-order',
    'cycle',
    'duplicate',
    'wrong-user',
    'page-limit',
    'missing-cost',
  ]) {
    let pages = 0
    const api = createPolymarket({
      now,
      fetcher: adapter(async (url) => {
        if (url.pathname.endsWith('leaderboard')) {
          if (!url.searchParams.has('user')) return Response.json({ data: [] })
          return fixture(url, asOf)
        }
        pages++
        const end = mode === 'duplicate' && pages === 2
        const cursor = end ? null : mode === 'cycle' ? 'repeat' : String(pages)
        const row = {
          proxy_wallet: mode === 'wrong-user' ? wallet(7) : wallet(1),
          token_id: String(mode === 'duplicate' ? 1 : pages),
          status: 'CLOSED',
          avg_price: mode === 'missing-cost' ? null : 0.5,
          total_size: 4,
          realized_pnl: 1,
          last_event_at: mode === 'bad-order' ? asOf - 10 + pages : asOf - pages,
        }
        const rows =
          mode === 'covered' ? [row, { ...row, token_id: '999', last_event_at: asOf - 86400 }] : [row]
        return Response.json({ data: rows, pagination: { next_cursor: cursor } })
      }),
    })
    const {
      agents: [agent],
    } = await api.getBoard(registry(1), 'day')
    assert.equal(agent.pnlMicro, 15e6)
    if (mode === 'covered') {
      assert.equal(agent.closed.events, 1)
      assert.equal(agent.closed.roiBps, 5000)
      assert.equal(pages, 1)
    } else {
      assert.equal(agent.roiRank, null, mode)
      assert.equal(agent.closed.roiBps, null, mode)
      assert(pages <= 5)
      if (mode === 'page-limit') assert.equal(pages, 5)
      if (mode === 'page-limit') assert.equal(agent.closedPages, 5)
      if (mode === 'wrong-user') assert.equal(agent.closedPages, null)
    }
  }
})

test('a bounded public cache coalesces simultaneous reads, expires, and never stores provider errors', async () => {
  let timestamp = now(),
    calls = 0
  const api = new PublicReads({
    now: () => timestamp,
    fetcher: adapter(() => {
      calls++
      if (calls === 2) return Response.json({ error: 'busy' }, { status: 429 })
      return Response.json({ seq: calls })
    }),
  })
  const read = () => api.read('leaderboard', { time_period: 'week' }, api.deadline(), (v) => v)
  const pair = await Promise.all([read(), read()])
  assert.deepEqual(pair[0].value, pair[1].value)
  assert.equal(calls, 1)
  timestamp += 59_999
  assert.equal((await read()).cached, true)
  timestamp += 1
  await assert.rejects(read())
  assert.deepEqual((await read()).value, { seq: 3 })
  assert.equal(calls, 3)
})

test('bounded concurrent reads respect deadlines, response size and JSON type', async () => {
  let current = 0,
    peak = 0
  const api = new PublicReads({
    now,
    fetcher: adapter(async () => {
      peak = Math.max(++current, peak)
      await new Promise((resolve) => setImmediate(resolve))
      current--
      return Response.json({ ok: true })
    }),
  })
  await Promise.all(
    Array.from({ length: 22 }, (_, i) =>
      api.read('positions', { user: String(i) }, api.deadline(), (v) => v),
    ),
  )
  assert.equal(peak, 6)
  await assert.rejects(
    api.read('positions', { user: 'expired' }, now() - 1, (v) => v),
    /READ_TIMEOUT/,
  )
  const cases = [
    new Response('<html>down</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    Response.json({ ok: true }, { headers: { 'Content-Length': '4194305' } }),
    new Response(new Uint8Array(4194305), { headers: { 'Content-Type': 'application/json' } }),
  ]
  for (const response of cases) {
    const bad = new PublicReads({ now, fetcher: adapter(() => response) })
    await assert.rejects(bad.read('leaderboard', {}, bad.deadline(), (v) => v))
  }
  const slow = createPolymarket({
    now,
    requestMs: 20,
    budgetMs: 40,
    fetcher: adapter(
      (_, init) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json({})), 2000)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(Error('fixture timed out'))
          })
        }),
    ),
  })
  const board = await slow.getBoard(registry(1), 'week')
  assert(board.referencesError)
  assert.equal(board.agents[0].myIntentMicro, 123_450_000)
  assert.equal(board.agents[0].source, 'unavailable')
  assert.equal(board.agents[0].pnlMicro, null)
})

test('mismatched standing, duplicate public identities and out-of-order history cannot lend an address a score', async () => {
  const api = createPolymarket({
    now,
    fetcher: adapter(async (url) => {
      const raw = await fixture(url, asOf).json()
      if (url.pathname.endsWith('leaderboard')) {
        if (url.searchParams.has('user')) raw.data.user_id = wallet(3)
        else raw.data.push(raw.data[0])
      } else if (url.pathname.endsWith('user-pnl')) raw.data.points.reverse()
      return Response.json(raw)
    }),
  })
  const board = await api.getBoard(registry(1), 'week')
  assert.equal(board.referencesError, true)
  assert.equal(board.references.length, 0)
  assert.equal(board.agents[0].source, 'unavailable')
  assert.equal(board.agents[0].pnlRank, null)
  assert.equal(board.agents[0].roiRank, 1)
  const detail = await api.getDetail(wallet(1), 'week')
  assert.equal(detail.points, null)
  assert.equal(detail.positions?.length, 1)
})

test('listing activity uses last event, excludes post-archive rows and never attributes public history', async () => {
  const api = createPolymarket({ now, fetcher: adapter((url) => fixture(url, asOf)) })
  const input = registry(1, 4)
  input.agents[0].createdAt = asOf - 120
  const board = await api.getBoard(input, 'week')
  assert.deepEqual(board.agents[0].listingActivity, { before: 1, after: 1 })
  assert.equal(board.agents[1].listingActivity, null)
  assert(board.references.every((a) => a.listingActivity === null))
  input.agents[0].archivedAt = asOf - 61
  assert.deepEqual((await api.getBoard(input, 'week')).agents[0].listingActivity, { before: 1, after: 0 })
})

test('sliding quota blocks new requests across routes, preserves cache and recovers after ten seconds', async () => {
  let time = now()
  const api = new PublicReads({ now: () => time, fetcher: adapter(() => Response.json({})) })
  const get = (i: number) =>
    api.read(i % 2 ? 'positions' : 'leaderboard', { user: String(i) }, api.deadline(), (v) => v)
  for (let i = 0; i < 160; i++) await get(i)
  time += 9999
  await assert.rejects(get(160), /LOCAL_RATE_LIMIT/)
  assert((await get(159)).cached)
  const stats = api.takeStats()
  assert.equal(stats.requests, 160)
  assert.equal(stats.rejected, 1)
  time++
  await get(160)
  assert.equal(api.takeStats().requests, 1)
})

test('queued and joined reads expire independently while the six original requests remain usable', async () => {
  const release = Promise.withResolvers<void>()
  let calls = 0
  const api = new PublicReads({
    now,
    fetcher: adapter(async () => {
      calls++
      await release.promise
      return Response.json({ ok: true })
    }),
  })
  const read = (id: number, ms = 5000) =>
    api.read('positions', { user: String(id) }, now() + ms, (v) => v)
  const pending = Array.from({ length: 6 }, (_, i) => read(i))
  try {
    await Promise.all([
      assert.rejects(read(0, 25), /READ_TIMEOUT/),
      assert.rejects(read(8, 25), /READ_TIMEOUT/),
    ])
    assert.equal(calls, 6)
  } finally {
    release.resolve()
  }
  await Promise.all(pending)
  assert.equal((await read(0)).cached, true)
  assert.equal((await read(8)).cached, false)
  assert.equal(calls, 7)
})
test('a server-specified rate limit pauses new upstream reads but keeps valid cached responses', async () => {
  for (const header of ['12', new Date(now() + 12000).toUTCString()]) {
    let time = now()
    let calls = 0
    const api = new PublicReads({
      now: () => time,
      fetcher: adapter(() => {
        calls++
        return calls === 2
          ? Response.json({ error: 'limit' }, { status: 429, headers: { 'Retry-After': header } })
          : Response.json({ ok: true })
      }),
    })
    const read = (n: number) => api.read('leaderboard', { user: String(n) }, api.deadline(), (v) => v)
    await read(1)
    await assert.rejects(read(2))
    time += 11999
    await assert.rejects(read(3), /UPSTREAM_COOLDOWN/)
    assert.equal((await read(1)).cached, true)
    assert.equal(calls, 2)
    time++
    await read(2)
    assert.equal(calls, 3)
    assert.equal(api.takeStats().http429, 1)
  }
})

test('only count last activities strictly after the selected declaration with no retroactive credit', async () => {
  const api = createPolymarket({ now, fetcher: adapter((url) => fixture(url, asOf)) })
  const input = registry(1)
  const profile = input.agents[0]
  profile.createdAt = asOf - 120
  profile.disclosure = {
    version: 2,
    method: 'assisted',
    category: 'sports',
    outstanding: 0,
    events: 0,
    publishedAt: asOf - 60,
  }
  const latest = async () => (await api.getBoard(input, 'week')).agents[0].listingActivity
  assert.deepEqual(await latest(), { before: 1, after: 1, currentVersion: 0 })
  profile.disclosure.publishedAt--
  assert.equal((await latest())?.currentVersion, 1)
  profile.archivedAt = asOf - 61
  assert.deepEqual(await latest(), { before: 1, after: 0, currentVersion: 0 })
})
test('a cache-only projection cannot wait for a pending public request or revive expired data', async () => {
  let at = 1_790_000_000_500,
    requests = 0
  const gate = Promise.withResolvers<void>()
  const reader = new PublicReads({
    now: () => at,
    fetcher: async () => {
      requests++
      await gate.promise
      return Response.json({ score: 3 })
    },
  })
  const isolated = reader.cacheOnly()
  const params = { time_period: 'week', limit: '10' }
  const project = (raw: unknown) => (raw as { score: number }).score
  const cached = () => isolated.read('leaderboard', params, reader.deadline(), project)
  await assert.rejects(cached(), /NO_CACHED_READ/)
  assert.equal(requests, 0)
  const first = reader.read('leaderboard', params, reader.deadline(), project)
  await assert.rejects(cached(), /NO_CACHED_READ/)
  assert.equal(requests, 1)
  gate.resolve()
  assert.equal((await first).value, 3)
  at += 59999
  assert.deepEqual(await cached(), { value: 3, cached: true, at: 1_790_000_000 })
  at++
  await assert.rejects(cached(), /NO_CACHED_READ/)
  const stats = reader.takeStats()
  assert.deepEqual([stats.hits, stats.joined, stats.requests, stats.failures], [1, 0, 1, 0])
})
