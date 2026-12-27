import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { createRegistry, RegistryError } from '../../src/v4/registry'
import { handleLab } from '../../src/v4/http'
import { dataQuery } from '../../src/v6/commands'
import { catalogPageMatches } from '../../src/v6/schema.mjs'
import { exportCatalog } from '../../scripts/v6-catalog.mjs'

const a = 'demo-a',
  b = 'demo-b'
const host = '127.0.0.1:3100',
  origin = 'http://' + host
const url = origin + '/api/v4/'
const headers = {
  host,
  origin,
  'content-type': 'application/json',
  'x-oddsflock-lab': '1',
  'sec-fetch-site': 'same-origin',
}
function setup(t: TestContext) {
  const previous = process.env.ODDSFLOCK_LAB
  process.env.ODDSFLOCK_LAB = '1'
  let at = 1_790_000_000
  const db = createRegistry({ path: ':memory:', clock: () => at })
  t.after(() => {
    db.close()
    if (previous === undefined) delete process.env.ODDSFLOCK_LAB
    else process.env.ODDSFLOCK_LAB = previous
  })
  const id = db.execute(a, 'register-owner', {
    kind: 'register',
    name: 'Example',
    description: 'Start',
    polymarketAddress: '0x' + 'a'.repeat(40),
  }).agents[0].id
  const other = db
    .execute(b, 'register-other', {
      kind: 'register',
      name: 'Other',
      description: 'Another',
      polymarketAddress: '0x' + 'b'.repeat(40),
    })
    .agents.find((x) => x.creatorId === b)!.id
  function publish(n: number) {
    at++
    db.execute(a, 'release-' + n, {
      kind: 'publish',
      agentId: id,
      expected: n - 1,
      method: 'manual',
      category: 'events',
      description: 'Revised',
      changes: 'Revision ' + n,
    })
  }
  const stats = { opened: 0, publicReads: 0 }
  async function unexpected(): Promise<never> {
    stats.publicReads++
    throw Error('No upstream requests permitted')
  }
  const services: NonNullable<Parameters<typeof handleLab>[1]> = {
    open() {
      stats.opened++
      return db
    },
    getBoard: unexpected,
    getDetail: unexpected,
    inspectHistory: unexpected,
    weekly: unexpected,
  }
  const get = (query: string, custom: HeadersInit = headers) =>
    handleLab(new Request(url + '?' + query, { headers: custom }), services)
  const post = (value: unknown, custom: HeadersInit = headers) =>
    handleLab(
      new Request(url, {
        method: 'POST',
        headers: custom,
        body: typeof value === 'string' ? value : JSON.stringify(value),
      }),
      services,
    )
  return { db, id, other, publish, get, post, stats, services }
}

test('the read-only interface rejects duplicate keys and any viewer, hidden or extra parameters before database access', async (t) => {
  const { get, stats } = setup(t)
  for (const input of ['data=catalog', 'data=developers&limit=1', 'data=releases&agent=abc&limit=50'])
    assert.doesNotThrow(() => dataQuery(new URLSearchParams(input)))
  for (const query of [
    'data=wallet',
    'data=catalog&viewer=demo-a',
    'data=catalog&data=developers',
    'data=catalog&limit=51',
    'data=catalog&limit=1&limit=1',
    'data=catalog&limit=1e1',
    'data=developers&agent=a',
    'data=catalog&after=abc',
    'data=catalog&after=ab&revision=secret',
    'data=catalog&revision=' + 'a'.repeat(64),
    'data=releases',
    'data=releases&agent=abc&after=0&revision=' + 'a'.repeat(64),
    'data=releases&agent=..',
    'viewer=demo-a&market=desk&period=day',
    'market=desk',
    'market=orders&viewer=demo-b',
    'market=desk&viewer=demo-a&viewer=demo-b',
    'market=desk&viewer=demo-a&paper=books',
  ])
    assert.equal((await get(query)).status, 400, query)
  for (const custom of [
    { ...headers, authorization: 'rejected' },
    { ...headers, origin: 'https://other.invalid' },
    { ...headers, 'sec-fetch-site': 'cross-site' },
    { ...headers, 'x-oddsflock-lab': '0' },
  ]) {
    assert.equal((await get('data=catalog', custom)).status, 403)
    assert.equal((await get('viewer=demo-a&market=desk', custom)).status, 403)
  }
  assert.deepEqual(stats, { opened: 0, publicReads: 0 })
})

test('market writes are scoped, require flat commands and never dispatch a leaderboard or publish private fields', async (t) => {
  const { id, get, post, stats } = setup(t)
  const payload = {
    viewer: b,
    requestId: 'new-subscribe',
    command: { kind: 'market.subscribe', agentId: id, version: 1 },
  }
  for (const input of [
    { ...payload, period: 'week' },
    { ...payload, pin: 'poly-0x' + '1'.repeat(40) },
    { ...payload, command: { ...payload.command, price: 1 } },
    JSON.stringify(payload).replace('"version":1', '"version":1,"version":2'),
    JSON.stringify(payload).replace('"version":1', '"version":1e0'),
  ])
    assert.equal((await post(input)).status, 400)
  assert.equal((await post(payload, { ...headers, origin: 'null' })).status, 403)
  assert.equal(stats.opened, 0)
  const response = await post(payload)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const data = await response.json()
  assert.deepEqual(Object.keys(data), ['market'])
  assert.equal(data.market.subscriptions[0].agentId, id)
  assert.equal((await (await get('market=desk&viewer=demo-a')).json()).market.subscriptions.length, 0)
  const publicResult = await get('data=catalog')
  assert.equal(publicResult.status, 200)
  assert.equal(publicResult.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(publicResult.headers.get('cache-control'), 'private, no-store')
  assert(!publicResult.headers.has('access-control-allow-origin'))
  const page = (await publicResult.json()).page
  assert(catalogPageMatches(page, 'catalog', undefined, 25))
  assert(!JSON.stringify(page).includes(data.market.subscriptions[0].id))
  assert.equal(stats.publicReads, 0)
})

test('public page revisions are stable across private changes and prevent combining different catalogs', (t) => {
  const { db, id, other, publish } = setup(t)
  const read = (q: string) => db.catalog(new URLSearchParams(q))
  const first = read('data=catalog&limit=1')
  assert.equal(first.rows.length, 1)
  assert(first.next)
  const next = 'data=catalog&limit=1&after=' + first.next + '&revision=' + first.revision
  const second = read(next)
  assert.equal(second.next, null)
  assert.deepEqual(
    new Set([...first.rows, ...second.rows].map((r) => ('id' in r ? r.id : null))),
    new Set([id, other]),
  )
  const developers = read('data=developers')
  db.execute(b, 'interest', { kind: 'intent', agentId: id, amountMicro: 6000001, riskAccepted: true })
  db.execute(b, 'bookmark', { kind: 'watch', agentId: id, watching: true })
  db.updateMarket(b, 'subscription', { kind: 'market.subscribe', agentId: id, version: 1 })
  assert.deepEqual(read(next), second)
  assert.deepEqual(read('data=developers'), developers)
  for (const page of [read('data=catalog'), read('data=developers'), read('data=releases&agent=' + id)]) {
    assert(catalogPageMatches(page, page.dataset, page.dataset === 'releases' ? id : undefined, 25))
    assert.doesNotMatch(
      JSON.stringify(page),
      /demo-a|demo-b|intent|watching|6000001|subscriber|readThrough|paper|requestId|viewer|profileRevision/,
    )
  }
  publish(2)
  assert.throws(
    () => read(next),
    (e) => e instanceof RegistryError && e.code === 'CATALOG_CHANGED',
  )
  assert.throws(() => read('data=releases&agent=unknown'), /AGENT_NOT_FOUND/)
  const secondProfile = 'data=developers&limit=1&after=maker-01&revision=' + developers.revision
  assert.equal(read(secondProfile).rows.length, 1)
  db.updateMarket(a, 'profile-name', {
    kind: 'market.profile',
    alias: 'Analyst',
    bio: 'Forecasts',
    expected: 0,
  })
  assert.throws(() => read(secondProfile), /CATALOG_CHANGED/)
  db.execute(a, 'archive-entry', { kind: 'archive', agentId: id })
  assert.equal(read('data=catalog').rows.length, 2)
})

async function localServer(t: TestContext, listener: RequestListener) {
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  assert(address && typeof address !== 'string')
  return String(address.port)
}

test('the example consumer reads 115 releases over three local pages and refuses changing snapshots', async (t) => {
  const { id, services, publish } = setup(t)
  for (let n = 2; n <= 115; n++) publish(n)
  const requests: string[] = []
  const port = await localServer(t, async (req, res) => {
    requests.push(req.url!)
    assert.equal(req.method, 'GET')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers['x-oddsflock-lab'], '1')
    const incoming = new Request('http://' + req.headers.host + req.url, {
      headers: { host: req.headers.host!, 'x-oddsflock-lab': '1' },
    })
    const reply = await handleLab(incoming, services)
    const text = await reply.text()
    if (requests.length === 4) publish(116)
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(text)
  })
  const report = await exportCatalog('releases', port, id)
  assert.equal(requests.length, 3)
  assert.deepEqual(
    report.rows.map((r: { version: number }) => r.version),
    Array.from({ length: 115 }, (_, i) => 115 - i),
  )
  assert(requests[1].includes('after=66'))
  assert(requests[2].includes('after=16'))
  await assert.rejects(exportCatalog('releases', port, id), /CATALOG_CHANGED/)
  assert.equal(requests.length, 5)
})

test('the example consumer does not accept a URL, credentials, redirects or arbitrary response fields', async (t) => {
  let reads = 0
  const port = await localServer(t, (_req, res) => {
    if (++reads === 1) res.writeHead(302, { location: '/do-not-follow' }).end()
    else
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          page: {
            schema: 'oddsflock.catalog.v1',
            dataset: 'catalog',
            asOf: 1,
            local: true,
            rows: [],
            next: null,
            revision: '1'.repeat(64),
            viewer: 'demo-a',
          },
        }),
      )
  })
  for (const value of ['https://not-a-server.invalid', '99999', '0001', '80:3000', '0', 'user@host'])
    await assert.rejects(exportCatalog('catalog', value, undefined), /INVALID_ARGUMENTS/)
  await assert.rejects(exportCatalog('catalog', port, undefined), /READ_FAILED/)
  assert.equal(reads, 1)
  await assert.rejects(exportCatalog('catalog', port, undefined), /READ_FAILED/)
  assert.equal(reads, 2)
})
