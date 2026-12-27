import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createPolymarket } from '../../src/v4/polymarket'
import { handleLab } from '../../src/v4/http'
import { createRegistry } from '../../src/v4/registry'
import type { Reputation } from '../../src/v5/reputation/model'
import type { WeeklyDirectory } from '../../src/v4/evidence/model'
import type { DetailData, Inspection, Period, Snapshot } from '../../src/v4/types'

const host = '127.0.0.1:3100'
const origin = 'http://' + host
const endpoint = origin + '/api/v4/'
const headers = {
  host,
  origin,
  'x-oddsflock-lab': '1',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
}
const query = '?viewer=demo-a&period=week'
const address = '0x' + 'a'.repeat(40)
const pin = 'poly-' + address
const zero = '0x' + '0'.repeat(40)
const profile = {
  kind: 'register',
  name: 'Alpha',
  description: 'A description with "text": 关注',
  polymarketAddress: address,
}
const body = (command: unknown = profile, viewer = 'demo-a', requestId: string = randomUUID()) => ({
  viewer,
  requestId,
  period: 'week',
  command,
})

function setup(t: TestContext) {
  const previous = process.env.ODDSFLOCK_LAB
  process.env.ODDSFLOCK_LAB = '1'
  const db = createRegistry({ path: ':memory:', clock: () => 1_800_000_000 })
  t.after(() => {
    db.close()
    if (previous === undefined) delete process.env.ODDSFLOCK_LAB
    else process.env.ODDSFLOCK_LAB = previous
  })
  const observed = {
    opened: 0,
    boards: [] as [Period, string | undefined][],
    details: [] as [string, Period][],
  }
  const services: NonNullable<Parameters<typeof handleLab>[1]> = {
    open() {
      observed.opened++
      return db
    },
    async getBoard(data, period, pin) {
      observed.boards.push([period, pin])
      // Simulate unavailable public data. A completed write remains readable
      // during aggregation; this query would fail inside a nested transaction.
      assert.deepEqual(db.snapshot(data.viewer.id), data)
      return {
        ...data,
        period,
        references: [],
        referencesError: true,
        agents: data.agents.map((a) => ({
          ...a,
          reference: false,
          pnlMicro: null,
          platformRank: null,
          pnlRank: null,
          roiRank: null,
          fetchedAt: null,
          source: 'unavailable',
          closed: {
            roiBps: null,
            costMicro: null,
            realizedMicro: null,
            events: null,
            reason: 'incomplete',
          },
        })),
      }
    },
    async weekly() {
      throw Error('Unexpected weekly list')
    },
    async inspectHistory() {
      throw Error('Unexpected inspection')
    },
    async getDetail(polymarketAddress, period) {
      observed.details.push([polymarketAddress, period])
      return { polymarketAddress, period, points: null, positions: null, asOf: 1_800_000_000 }
    },
  }
  async function call(req: Request) {
    const response = await handleLab(req, services)
    assert.match(response.headers.get('cache-control')!, /private, no-store/)
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert(!response.headers.has('access-control-allow-origin'))
    assert(!response.headers.has('set-cookie'))
    const data = (await response.json()) as {
      snapshot?: Snapshot
      reputation?: Reputation
      detail?: DetailData
      inspection?: Inspection
      trail?: unknown
      weekly?: WeeklyDirectory
      error?: { code: string }
    }
    return { status: response.status, ...data }
  }
  const get = (q = query, custom: HeadersInit = headers) =>
    call(new Request(endpoint + q, { headers: custom }))
  const post = (data: unknown, custom: HeadersInit = headers) =>
    call(new Request(endpoint, { headers: custom, method: 'POST', body: JSON.stringify(data) }))
  function untouched() {
    assert.deepEqual(observed, { opened: 0, boards: [], details: [] })
    assert.equal(db.snapshot('demo-a').agents.length, 0)
  }
  return { call, get, post, observed, services, db, untouched }
}

test('only explicit loopback opt-in, matching local headers and same-origin requests reach the registry', async (t) => {
  const { call, get, post, untouched } = setup(t)
  delete process.env.ODDSFLOCK_LAB
  assert.equal((await get()).error?.code, 'LAB_DISABLED')
  assert.equal((await post(body())).status, 403)
  process.env.ODDSFLOCK_LAB = '1'
  const denied: Record<string, string>[] = [
    { host: 'public.invalid:3100' },
    { host: '127.0.0.1.invalid:3100' },
    { host: 'localhost:3101' },
    { origin: 'null' },
    { origin: 'https://127.0.0.1:3100' },
    { origin: 'http://localhost:3100' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'x-oddsflock-lab': '0' },
    { authorization: 'Bearer abc' },
    { 'proxy-authorization': 'credentials' },
    { 'x-forwarded-host': 'public.invalid' },
    { 'x-forwarded-proto': 'https' },
    { 'x-forwarded-port': '1234' },
    { 'x-forwarded-for': '203.0.113.1' },
    { forwarded: 'for=203.0.113.2' },
  ]
  for (const invalid of denied) {
    assert.equal((await get(query, { ...headers, ...invalid })).status, 403)
    assert.equal((await post(body(), { ...headers, ...invalid })).status, 403)
  }
  const absent = new Headers(headers)
  absent.delete('origin')
  assert.equal((await post(body(), absent)).status, 403)
  absent.delete('x-oddsflock-lab')
  assert.equal((await get(query, absent)).status, 403)
  for (const url of ['https://127.0.0.1:3100/', 'http://public.invalid:3100/', 'http://localhost:3101/'])
    assert.equal((await call(new Request(url + query, { headers }))).status, 403)
  assert.equal((await call(new Request(endpoint, { headers, method: 'DELETE' }))).status, 405)
  untouched()
})

test('board and detail reads use disjoint input shapes and valid canonical addresses', async (t) => {
  const { call, get, observed, untouched } = setup(t)
  for (const q of [
    '',
    '?viewer=demo-a',
    '?period=day',
    '?viewer=other&period=week',
    '?viewer=demo-a&period=7d',
    query + '&period=day',
    query + '&viewer=demo-b',
    query + '&other=1',
    query + '&pin=',
    query + '&pin=' + address,
    query + '&detail=' + pin,
    query + '&pin=' + pin + '&detail=' + address,
    query + '&detail=' + address + '&detail=' + address,
    query + '&pin=' + pin + '&pin=' + pin,
    ...[zero, '0x' + 'A'.repeat(40), address + 'a', address.slice(1), 'https://public.invalid'].flatMap(
      (value) => [query + '&pin=poly-' + value, query + '&detail=' + value],
    ),
  ])
    assert.equal((await get(q)).status, 400, q)
  untouched()
  const detail = await get(query + '&detail=' + address)
  assert.equal(detail.detail?.polymarketAddress, address)
  assert(!detail.snapshot)
  assert.equal(observed.opened, 0)
  assert.deepEqual(observed.details, [[address, 'week']])
  for (const period of ['day', 'week', 'month', 'all']) {
    const data = await get('?period=' + period + '&viewer=demo-b&pin=' + pin, {
      host,
      'x-oddsflock-lab': '1',
    })
    assert.equal(data.snapshot?.viewer.id, 'demo-b')
    assert.equal(data.snapshot?.period, period)
    assert(!data.detail)
    assert.deepEqual(observed.boards.at(-1), [period, pin])
  }
  const proxied = {
    ...headers,
    'x-forwarded-host': host,
    'x-forwarded-port': '3100',
    'x-forwarded-proto': 'http',
    'x-forwarded-for': '::ffff:127.0.0.1',
  }
  const normalized = new Request('http://localhost:3100/api/v4/' + query, { headers: proxied })
  assert.equal((await call(normalized)).status, 200)
  const ipv6 = '[::1]:3100'
  assert.equal(
    (
      await call(
        new Request('http://' + ipv6 + '/api/v4/' + query, {
          headers: { host: ipv6, 'x-oddsflock-lab': '1' },
        }),
      )
    ).status,
    200,
  )
})

test('invalid JSON, duplicate keys, extra fields, malformed commands and overlong bodies cannot trigger I/O', async (t) => {
  const { post, call, untouched } = setup(t)
  const raw = (bytes: BodyInit, custom: HeadersInit = headers, url = endpoint) =>
    call(new Request(url, { method: 'POST', headers: custom, body: bytes }))
  const valid = body()
  const encoded = JSON.stringify(valid)
  for (const data of [
    null,
    [],
    {},
    { ...valid, period: 'last_week' },
    { ...valid, period: undefined },
    { ...valid, viewer: 'unknown' },
    { ...valid, requestId: 'x' },
    { ...valid, requestId: 'x'.repeat(81) },
    { ...valid, pin: null },
    { ...valid, pin: 'poly-' + zero },
    { ...valid, pin: address },
    { ...valid, detail: address },
    { ...valid, unexpected: true },
    body([]),
    body({ kind: 'unknown' }),
    body({ ...profile, privateKey: 'extra' }),
    body({ ...profile, polymarketAddress: zero }),
    body({ ...profile, name: 'No\u202Eway' }),
    body({ ...profile, creatorId: 'demo-b' }),
    body({ kind: 'archive', agentId: 'x', owner: 'demo-b' }),
    body({ kind: 'watch', agentId: 'x', watching: 1 }),
    body({ kind: 'intent', agentId: 'x', amountMicro: -1 }),
    body({ kind: 'intent', agentId: 'x', amountMicro: 1.1 }),
    body({ kind: 'intent', agentId: 'x', amountMicro: 2 ** 53, riskAccepted: true }),
  ])
    assert.equal((await post(data)).status, 400)
  assert.equal(
    (await post(body({ kind: 'intent', agentId: 'x', amountMicro: 1 }))).error?.code,
    'RISK_REQUIRED',
  )
  assert.equal((await raw(encoded, headers, endpoint + query)).status, 400)
  assert.equal((await raw(encoded, { ...headers, 'content-type': 'text/plain' })).status, 415)
  assert.equal((await raw(encoded, { ...headers, 'content-encoding': 'gzip' })).status, 415)
  assert.equal((await raw(encoded, { ...headers, 'content-length': '4097' })).status, 413)
  assert.equal((await raw(encoded, { ...headers, 'content-length': '1' })).status, 400)
  assert.equal((await raw(encoded + ' '.repeat(4096))).status, 413)
  assert.equal((await raw(new Uint8Array([255, 254]))).status, 400)
  assert.equal((await raw('{')).status, 400)
  assert.equal((await raw('{"viewer":"demo-b",' + encoded.slice(1))).status, 400)
  assert.equal((await raw(encoded.replace('"name":', '"name":"Beta","name":'))).status, 400)
  untouched()
})

test('two viewers can register, watch, change and withdraw an intention even when public data is unavailable', async (t) => {
  const { post, get, observed } = setup(t)
  const register = { ...body(), pin }
  const created = await post(register)
  assert.equal(created.status, 200)
  assert.deepEqual(observed.boards[0], ['week', pin])
  assert(created.snapshot?.referencesError)
  const agent = created.snapshot.agents[0]
  assert.equal(agent.pnlMicro, null)
  assert.equal(agent.description, profile.description)
  assert.equal(agent.creatorId, 'demo-a')
  const watch = { kind: 'watch', agentId: agent.id, watching: true }
  const offer = { kind: 'intent', agentId: agent.id, amountMicro: 125_000_001, riskAccepted: true }
  assert.equal((await post(body(watch))).error?.code, 'FORBIDDEN')
  assert.equal((await post(body({ ...watch, agentId: pin }, 'demo-b'))).status, 404)
  assert.equal((await post(body(watch, 'demo-b'))).snapshot?.agents[0].watchers, 1)
  assert.equal(
    (await post(body({ ...offer, riskAccepted: false }, 'demo-b'))).error?.code,
    'RISK_REQUIRED',
  )
  const first = body(offer, 'demo-b')
  const mine = (await post(first)).snapshot!.agents[0]
  assert.equal(mine.myIntentMicro, offer.amountMicro)
  assert(mine.watching)
  const theirs = (await get()).snapshot!.agents[0]
  assert.equal(theirs.intentCount, 1)
  assert.equal(theirs.intentMicro, null)
  assert.equal(theirs.myIntentMicro, 0)
  assert(!theirs.watching)
  const updated = await post(body({ ...offer, amountMicro: 200_000_000 }, 'demo-b'))
  assert.equal(updated.snapshot?.agents[0].myIntentMicro, 200_000_000)
  assert.equal(updated.snapshot?.agents[0].intentCount, 1)
  const withdrawn = await post(body({ kind: 'intent', agentId: agent.id, amountMicro: 0 }, 'demo-b'))
  assert.equal(withdrawn.snapshot?.agents[0].intentMicro, 0)
  assert.deepEqual(await post(first), withdrawn)
  assert.equal((await post({ ...first, command: watch })).error?.code, 'IDEMPOTENCY_CONFLICT')
  const archive = { kind: 'archive', agentId: agent.id }
  assert.equal((await post(body(archive, 'demo-b'))).status, 403)
  assert.equal((await post(body(archive))).snapshot?.agents[0].archivedAt, created.snapshot.asOf)
  assert.equal((await post(body(offer, 'demo-b'))).error?.code, 'AGENT_CLOSED')
  assert.equal(
    (await post(body({ ...watch, watching: false }, 'demo-b'))).snapshot?.agents[0].watchers,
    0,
  )
})

test('an interruption after commit hides internal errors and safely replays the same request ID', async (t) => {
  const { post, get, db, services } = setup(t)
  const original = services.getBoard
  const request = body()
  services.getBoard = async () => {
    throw Error('internal path')
  }
  assert.deepEqual(await post(request), { status: 500, error: { code: 'RESULT_UNKNOWN' } })
  const committed = db.snapshot('demo-a')
  assert.equal(committed.agents.length, 1)
  assert.deepEqual(await get(), { status: 500, error: { code: 'READ_FAILED' } })
  services.getBoard = original
  const response = await post({ ...request, period: 'month' })
  assert.equal(response.status, 200)
  assert.equal(response.snapshot?.agents[0].id, committed.agents[0].id)
  assert.equal(response.snapshot?.agents.length, 1)
  assert.equal(response.snapshot?.period, 'month')
})

test('an offline Polymarket read cannot block withdrawal or transmit private preferences', async (t) => {
  const { services, get, post, call, db } = setup(t)
  const outgoing: Request[] = []
  const offline = createPolymarket({
    fetcher: async (input, init) => {
      outgoing.push(new Request(input, init))
      throw new Error('offline')
    },
  })
  Object.assign(services, offline)
  const registration = await post(
    body({ ...profile, description: 'do-not-forward' }, 'demo-a', 'local-request'),
    {
      ...headers,
      cookie: 'local-only=private',
    },
  )
  const agent = registration.snapshot!.agents[0]
  assert.equal(agent.source, 'unavailable')
  assert.equal(agent.closed.roiBps, null)
  assert.equal(agent.pnlMicro, null)
  const operation = { kind: 'intent', agentId: agent.id, amountMicro: 981_234_567, riskAccepted: true }
  const offered = await post(body(operation, 'demo-b'))
  assert.equal(offered.snapshot?.agents[0].myIntentMicro, operation.amountMicro)

  const tiny = JSON.stringify(body(operation, 'demo-b')).replace('981234567', '1e-999')
  const malformed = await call(new Request(endpoint, { method: 'POST', headers, body: tiny }))
  assert.equal(malformed.status, 400)
  assert.equal(db.snapshot('demo-b').agents[0].myIntentMicro, operation.amountMicro)
  const withdrawn = await post(body({ kind: 'intent', agentId: agent.id, amountMicro: 0 }, 'demo-b'))
  assert.equal(withdrawn.snapshot?.agents[0].myIntentMicro, 0)
  const result = await get(query + '&detail=' + address)
  assert.equal(result.detail?.points, null)
  assert.equal(result.detail?.positions, null)

  assert(outgoing.length > 0)
  for (const read of outgoing) {
    assert.equal(read.method, 'GET')
    assert.equal(read.credentials, 'omit')
    assert.equal(read.redirect, 'error')
    assert.equal(read.body, null)
    assert.deepEqual([...read.headers], [['accept', 'application/json']])
    const url = new URL(read.url)
    assert.equal(url.origin, 'https://data-api.polymarket.com')
    assert.match(url.pathname, /^\/v2\/(positions|leaderboard|user-pnl)$/)
    if (url.searchParams.has('user')) assert.equal(url.searchParams.get('user'), address)
    assert(!read.url.includes(agent.id))
    assert.doesNotMatch(read.url, /981234567|do-not-forward|private|local-request|demo-[ab]/)
  }
})

test('inspection accepts one public address, rejects supplied time windows and leaks no private fields', async (t) => {
  const { services, get, untouched } = setup(t)
  const calls: string[] = []
  services.inspectHistory = async (value, period) => {
    calls.push(value)
    return {
      address: value,
      period,
      asOf: 123,
      fetchedAt: 123,
      pages: 1,
      cached: false,
      coverage: null,
      closed: { reason: 'empty', events: 0, realizedMicro: null, costMicro: null, roiBps: null },
    }
  }
  for (const extra of [
    '',
    '0x' + 'A'.repeat(40),
    zero,
    pin,
    address + '&period=month',
    address + '&pin=' + pin,
    address + '&detail=' + address,
    address + '&asOf=42',
    address + '&inspect=' + address,
  ]) {
    assert.equal((await get(query + '&inspect=' + extra)).status, 400)
  }
  assert.equal(calls.length, 0)
  const ok = await get(query + '&inspect=' + address)
  assert.equal(ok.status, 200)
  assert.equal(ok.inspection?.address, address)
  assert.deepEqual(calls, [address])
  assert(!JSON.stringify(ok).includes('demo-a'))
  untouched()
})

test('streamed review yields counts, suppresses raw failures and stops at cancellation without borrowing credentials', async (t) => {
  const { services, call } = setup(t)
  const stream = () =>
    handleLab(
      new Request(endpoint + query + '&inspect=' + address, {
        headers: { ...headers, accept: 'application/x-ndjson' },
      }),
      services,
    )
  services.inspectHistory = async (value, period, _anchor, notify) => {
    notify?.({ pages: 1, received: 1 })
    throw Error('sensitive-provider-diagnostics')
  }
  const failed = await stream()
  assert.equal(failed.headers.get('content-type'), 'application/x-ndjson')
  assert.match(failed.headers.get('cache-control')!, /no-store/)
  const lines = (await failed.text())
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert.deepEqual(lines, [{ progress: { pages: 1, received: 1 } }, { error: { code: 'READ_FAILED' } }])
  const release = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  let passed = false
  services.inspectHistory = async (value, period, _anchor, notify) => {
    notify?.({ pages: 1, received: 1 })
    await release.promise
    try {
      notify?.({ pages: 2, received: 2 })
      passed = true
    } finally {
      ended.resolve()
    }
    throw Error()
  }
  const reader = (await stream()).body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /received/)
  await reader.cancel()
  release.resolve()
  await ended.promise
  assert.equal(passed, false)
  const blocked = await call(
    new Request(endpoint + query + '&inspect=' + address, {
      headers: { ...headers, accept: 'application/x-ndjson', authorization: 'no' },
    }),
  )
  assert.equal(blocked.status, 403)
})

test('an unavailable observation file cannot undo a committed withdrawal or cause a write to repeat', async (t) => {
  const { services, get, post, db } = setup(t)
  let openAttempts = 0
  services.evidence = () => {
    openAttempts++
    throw Error('unavailable-evidence.sqlite')
  }
  const registered = await post(body())
  assert.equal(registered.status, 200)
  assert.equal(registered.snapshot?.archiveUnavailable, true)
  const agentId = registered.snapshot!.agents[0].id
  const saved = await post(
    body({ kind: 'intent', agentId, amountMicro: 66000001, riskAccepted: true }, 'demo-b'),
  )
  assert.equal(saved.snapshot?.agents[0].myIntentMicro, 66000001)
  const request = body({ kind: 'intent', agentId, amountMicro: 0 }, 'demo-b')
  const cancelled = await post(request)
  assert.equal(cancelled.status, 200)
  // Pure preference changes no longer attempt to record observations.
  assert.equal(cancelled.snapshot?.archiveUnavailable, undefined)
  assert.equal(db.snapshot('demo-b').agents[0].myIntentMicro, 0)
  assert.deepEqual(await post(request), cancelled)
  assert.equal(openAttempts, 1)
  assert.equal((await get()).snapshot?.archiveUnavailable, true)
  assert.equal(openAttempts, 2)
  const result = await get(query + '&trail=' + address)
  assert.equal(result.error?.code, 'READ_FAILED')
  assert(!JSON.stringify(result).includes('sqlite'))
})

test('history reads are local, disjoint and allow only canonical public address lookups', async (t) => {
  const { get, services, untouched } = setup(t)
  const { openEvidence } = await import('../../src/v4/evidence/store')
  const evidence = openEvidence(':memory:')
  t.after(() => evidence.close())
  let opens = 0
  services.evidence = () => {
    opens++
    return evidence
  }
  for (const q of [
    query + '&trail=' + zero,
    query + '&trail=' + address + '&detail=' + address,
    query + '&trail=' + address + '&inspect=' + address,
    query + '&trail=' + address + '&viewer=demo-b',
    query + '&trail=demo-b',
    query + '&trail=' + pin,
  ]) {
    assert.equal((await get(q)).status, 400)
  }
  assert.equal(opens, 0)
  const r = await get(query + '&trail=' + address)
  assert.equal(r.status, 200)
  assert.deepEqual(r.trail, { address, period: 'week', samples: [] })
  assert.equal(opens, 1)
  untouched()
})

test('weekly readers are separately available, strictly scoped, and do not touch registrations', async (t) => {
  const { get, services, untouched } = setup(t)
  let calls = 0
  const live = { asOf: 120, rows: [] }
  const fixed = { asOf: 90, rows: [] }
  services.evidence = () => ({
    fixed: () => {
      calls++
      return fixed
    },
    recordBoard: () => {
      throw Error('unexpected write')
    },
    trail: () => {
      throw Error('unexpected read')
    },
  })
  services.weekly = async () => {
    calls++
    return live
  }
  const valid = query + '&weekly=1'
  for (const q of [
    query + '&weekly=',
    query + '&weekly=0',
    valid + '&weekly=1',
    valid + '&pin=' + pin,
    valid + '&detail=' + address,
    valid + '&trail=' + address,
    valid.replace('demo-a', 'guest'),
    valid.replace('period=week', 'period=day'),
    valid + '&limit=50',
  ])
    assert.equal((await get(q)).status, 400, q)
  assert.equal(calls, 0)
  assert.deepEqual((await get(valid)).weekly, { current: live, fixed, archiveUnavailable: false })
  assert.equal(calls, 2)
  services.weekly = async () => {
    throw Error('provider-details')
  }
  assert.deepEqual((await get(valid)).weekly, { current: null, fixed, archiveUnavailable: false })
  services.evidence = () => {
    throw Error('local-path')
  }
  services.weekly = async () => live
  assert.deepEqual((await get(valid)).weekly, { current: live, fixed: null, archiveUnavailable: true })
  untouched()
})

test('version history and local appeals never use a board read and expose no other viewer preferences', async (t) => {
  const { get, post, observed, untouched } = setup(t)
  const endpoint = '?viewer=demo-a&reputation=sample'
  for (const malformed of [
    endpoint + '&viewer=demo-b',
    endpoint + '&reputation=another',
    endpoint + '&period=week',
    endpoint + '&paper=books',
    endpoint + '&weekly=1',
    '?reputation=sample',
    '?viewer=demo-a&reputation=..',
  ]) {
    assert.equal((await get(malformed)).status, 400)
  }
  assert.equal((await get(endpoint, { ...headers, origin: 'https://unrelated.invalid' })).status, 403)
  untouched()
  assert.equal((await get(endpoint)).status, 404)
  const agentId = (await post(body())).snapshot!.agents[0].id
  const release = {
    kind: 'publish',
    agentId,
    expected: 1,
    method: 'automated',
    category: 'sports',
    description: 'Example',
    changes: 'Update',
  }
  assert.equal((await post(body({ ...release, verified: true }))).status, 400)
  assert.equal(
    (await post(body({ ...release, changes: 'private key: test' }))).error?.code,
    'PRIVATE_INPUT',
  )
  assert.equal((await post(body(release, 'demo-b'))).status, 403)
  assert.equal((await post(body(release))).snapshot?.agents[0].disclosure?.version, 2)
  assert.equal((await post(body(release))).status, 409)
  assert.equal(
    (await post(body({ kind: 'intent', agentId, riskAccepted: true, amountMicro: 21459653 }, 'demo-b')))
      .status,
    200,
  )
  const question = {
    kind: 'question',
    agentId,
    version: 1,
    topic: 'operation',
    reason: 'missing_run_log',
  }
  assert.equal((await post(body(question, 'demo-b'))).status, 200)
  const before = observed.boards.length
  const url = '?viewer=demo-a&reputation=' + agentId
  const author = (await get(url)).reputation!
  assert.equal(author.schema, 'oddsflock.reputation.v1')
  assert.equal(author.releases[1].description, profile.description)
  assert.equal(author.reviews[0].mine, false)
  assert.equal(author.reviews[0].version, 1)
  assert.equal((await get(url.replace('demo-a', 'demo-b'))).reputation?.reviews[0].mine, true)
  assert.equal(observed.boards.length, before)
  assert.doesNotMatch(
    JSON.stringify(author),
    /demo-a|demo-b|intentMicro|watchers|21459653|token|signature/,
  )
})
test('local edits never reveal timing through an upstream read, even after cache expiry or failed data reads', async (t) => {
  const { services, post, get } = setup(t)
  let ms = 1_800_000_000_000,
    attempts = 0,
    observations = 0
  const { fixture } = await import('./public-data.mjs')
  const api = createPolymarket({
    now: () => ms,
    fetcher: async (url) => {
      attempts++
      return fixture(new URL(String(url)), Math.floor(ms / 1000))
    },
  })
  Object.assign(services, api, {
    evidence: () => ({
      recordBoard: () => {
        observations++
      },
    }),
  })
  const created = await post(body({ ...profile, polymarketAddress: '0x' + '1'.repeat(40) }))
  const agentId = created.snapshot!.agents[0].id
  assert.equal(created.snapshot!.agents[0].closed.roiBps, 1500)
  assert.equal(observations, 1)
  assert(attempts > 0)
  const previous = attempts
  const tick = await post(body({ kind: 'watch', agentId, watching: true }, 'demo-b'))
  assert.equal(tick.snapshot!.agents[0].closed.roiBps, 1500)
  assert(tick.snapshot?.cacheOnly)
  assert.equal(tick.snapshot!.agents[0].source, 'cached')
  assert.equal(attempts, previous)
  assert.equal(observations, 1)
  ms += 60_000
  for (let i = 0; i < 180; i++) {
    const result = await post(
      body({ kind: 'intent', agentId, amountMicro: i % 2, riskAccepted: true }, 'demo-b'),
    )
    assert.equal(result.status, 200)
    assert.equal(result.snapshot!.agents[0].myIntentMicro, i % 2)
    assert.equal(result.snapshot!.agents[0].closed.roiBps, null)
    assert(result.snapshot?.referencesError)
  }
  assert.equal(
    (
      await post(
        body(
          { kind: 'question', agentId, topic: 'control', reason: 'controller_conflict', version: 1 },
          'demo-b',
        ),
      )
    ).status,
    200,
  )
  assert.equal(
    (
      await post(
        body({
          kind: 'publish',
          agentId,
          expected: 1,
          method: 'manual',
          category: 'events',
          description: 'Revised',
          changes: 'New version',
        }),
      )
    ).status,
    200,
  )
  assert.equal((await post(body({ kind: 'archive', agentId }))).snapshot?.agents[0].myIntentMicro, 0)
  assert.equal(attempts, previous)
  assert.equal(observations, 1)
  const reloaded = await get()
  assert.equal(reloaded.snapshot?.agents[0].closed.roiBps, 1500)
  assert.equal(reloaded.snapshot?.cacheOnly, undefined)
  assert(attempts > previous)
  assert.equal(observations, 2)
})
