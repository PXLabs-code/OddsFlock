import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PublicReads } from '@/services/polymarket/source'
const asOf = 1_790_000_000
const now = () => asOf * 1000
type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>
function adapter(handle: Handler) {
  const fetcher: typeof fetch = async (input, init) => handle(new URL(String(input)), init)
  return fetcher
}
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
  const slow = new PublicReads({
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
  await assert.rejects(slow.read('positions', {}, slow.deadline(), (v) => v))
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
