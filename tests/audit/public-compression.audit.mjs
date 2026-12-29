// Only the local Worker and synthetic SQLite state, never an upstream or a user account.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { createApp, openStore } from '../../scripts/vps.mjs'
import { buildOperations, validOperations } from '../../src/features/reconciliation/operations.ts'
import { publish, revoke } from '../../src/features/reconciliation/publications.ts'
import { validRankings } from '../../src/features/reconciliation/ranking.ts'
import { cohort, syntheticFrame } from '../unit/reconciliation-boards.ts'
import { end } from '../unit/reconciliation-fixture.ts'
import { account, strategy } from './fixtures.mjs'

const origin = 'https://oddsflock.invalid'
const endpoint = '/api/v4/discover/?action=verification'
const host = '127.0.0.1'
async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'of-coding-'))
  const filename = join(root, 'test.sqlite')
  const db = openStore(filename)
  let server
  t.after(async () => {
    try {
      if (server?.listening) {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      }
    } finally {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(blocked.mock.callCount(), 0)
  })
  const blocked = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No upstream in this test')
  })
  server = (await createApp({ origin, filename })).server
  server.listen(0, host)
  await once(server, 'listening')
  const get = async (path, accept, headers = {}, method = 'GET') => {
    const req = request({
      host,
      port: server.address().port,
      path,
      method,
      signal: AbortSignal.timeout(10000),
      headers: {
        host: new URL(origin).host,
        'x-oddsflock': 'discover',
        ...(accept !== undefined && { 'accept-encoding': accept }),
        ...headers,
      },
    })
    req.end()
    const [res] = await once(req, 'response')
    const raw = []
    for await (const chunk of res) raw.push(chunk)
    const bytes = Buffer.concat(raw)
    const coding = res.headers['content-encoding']
    const plain = !bytes.length
      ? bytes
      : coding === 'br'
        ? brotliDecompressSync(bytes)
        : coding === 'gzip'
          ? gunzipSync(bytes)
          : bytes
    return { code: res.statusCode, headers: res.headers, coding, plain, bytes }
  }
  return { db, get }
}

test('VPS negotiates encodings by weight and never reuses compressed bytes across codings', async (t) => {
  const { get } = await setup(t)
  const home = await get('/')
  assert.equal(home.code, 200)
  assert.equal(home.coding, undefined)
  assert.match(home.headers.vary, /Accept-Encoding/)
  assert.match(home.headers.etag, /^"/)
  const offers = [
    ['br, gzip', 'br'],
    ['BR;Q=0.8, gzip;q=0.9', 'gzip'],
    ['gzip;q=0,br;q=0', undefined],
    ['br;q=0,*;q=1', 'gzip'],
    ['br;q=0.6,identity;q=0.9', undefined],
    ['br;q=0,br,deflate', undefined],
    ['zstd,br;q=0.001', 'br'],
    ['br;q=1.7, gzip;q=bad', undefined],
    ['*;q=0, gzip;q=1', 'gzip'],
    ['gzip', 'gzip'],
    ['br', 'br'],
  ]
  await Promise.all(
    offers.map(async ([header, expected]) => {
      const got = await get('/', header)
      assert.equal(got.code, 200)
      assert.equal(got.coding, expected, header)
      assert.deepEqual(got.plain, home.plain)
      assert.equal(got.headers.etag, (expected ? 'W/' : '') + home.headers.etag)
      assert.equal(got.headers['content-security-policy'], home.headers['content-security-policy'])
      assert.equal(got.headers['cache-control'], home.headers['cache-control'])
      assert.equal(got.headers.vary, home.headers.vary)
    }),
  )
  for (const denied of ['*;q=0', 'identity;q=0, gzip;q=0, br;q=0']) {
    const res = await get('/', denied)
    assert.equal(res.code, 406)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.bytes.length, 0)
  }
  const html = home.plain.toString('utf8')
  for (const asset of [
    html.match(/src="(\/_next\/static\/[^"]+\.js)"/)?.[1],
    html.match(/href="(\/_next\/static\/[^"]+\.css)"/)?.[1],
  ]) {
    assert(asset)
    const original = await get(asset)
    const br = await get(asset, 'br, identity;q=0')
    assert.equal(br.coding, 'br')
    assert.deepEqual(br.plain, original.plain)
    assert.match(br.headers['cache-control'], /immutable/)
  }
})

test('VPS accepts weak revalidation, preserving Vary and bodyless HEAD and 304 responses', async (t) => {
  const { get } = await setup(t)
  const full = await get('/', 'br')
  assert.match(full.headers.etag, /^W\//)
  for (const method of ['GET', 'HEAD']) {
    const cached = await get('/', 'gzip', { 'if-none-match': full.headers.etag }, method)
    assert.equal(cached.code, 304)
    assert.equal(cached.bytes.length, 0)
    assert.equal(cached.headers.etag, full.headers.etag)
    assert.equal(cached.headers.vary, full.headers.vary)
    assert.equal(cached.headers['content-length'], undefined)
  }
  const head = await get('/', 'br', {}, 'HEAD')
  assert.equal(head.code, 200)
  assert.equal(head.bytes.length, 0)
  assert.equal(head.headers.etag, full.headers.etag)
  assert.equal(head.headers.vary, full.headers.vary)
  assert.equal((await get('/', 'br', { 'if-none-match': 'W/"other"' })).code, 200)
})

test('VPS reads the publication head before compression, never serving a cached generation after withdrawal', async (t) => {
  const { db, get } = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  const frame = syntheticFrame('month', now - 60)
  await publish(db, frame, validRankings, now)
  const first = await get(endpoint)
  for (const coding of ['br', 'gzip', 'br']) {
    const view = await get(endpoint, coding)
    assert.equal(view.coding, coding)
    assert.deepEqual(view.plain, first.plain)
    assert(view.bytes.length < view.plain.length)
    assert.equal(JSON.parse(view.plain)[2].status, 'VERIFIED')
    assert.match(view.headers['cache-control'], /no-store/)
  }
  assert.equal((await get(endpoint, 'br', { cookie: 'test=synthetic' })).coding, undefined)
  assert.equal((await get(endpoint, 'br', { authorization: 'test' })).code, 403)
  await revoke(db, frame.stream, frame.generation, now)
  for (const coding of ['br', 'gzip']) {
    const revoked = await get(endpoint, coding)
    assert.equal(JSON.parse(revoked.plain)[2].status, 'INVALID')
    assert.equal(revoked.coding, undefined)
    assert(!revoked.plain.toString().includes('Fixture'))
  }
})

test('VPS encodes the public operations projection only for its exact request shape', async (t) => {
  const { db, get } = await setup(t)
  const { report, auditId } = cohort().candidates[1]
  const operations = buildOperations(report, auditId, end + 100)
  await publish(db, operations, validOperations, end + 100)
  t.mock.method(Date, 'now', () => (end + 120) * 1000)
  const path = '/api/v4/discover/?action=operations&audit=' + auditId
  const original = await get(path)
  assert.equal(original.code, 200)
  assert.equal(JSON.parse(original.plain).status, 'VERIFIED')
  const data = await get(path, 'br, identity;q=0')
  assert.equal(data.coding, 'br')
  assert.deepEqual(data.plain, original.plain)
  assert.match(data.headers['cache-control'], /no-store/)
  for (const [url, headers] of [
    [path + '&extra=1'],
    [path + '&audit=' + auditId],
    [path, { authorization: 'test' }],
  ]) {
    const denied = await get(url, 'br, identity;q=0', headers)
    assert.equal(denied.code, 403)
    assert.equal(denied.coding, undefined)
  }
  const other = await get('/api/v4/discover/?action=signals&address=' + report.wallet, 'br, identity;q=0')
  assert.equal(other.code, 200)
  assert.equal(other.coding, undefined)
})

test('VPS keeps personalized, protected and unlisted responses unencoded', async (t) => {
  const { get, db } = await setup(t)
  const token = randomBytes(32).toString('hex')
  const digest = createHash('sha256').update(token).digest('hex')
  const portfolio = account(...Array.from({ length: 6 }, (_, i) => strategy(i + 1)))
  await db
    .prepare("INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES('test','tag',1,?)")
    .bind(JSON.stringify(portfolio))
    .all()
  await db
    .prepare("INSERT INTO paper_sessions VALUES(?,'test',?,'mock',?)")
    .bind(digest, origin, Math.floor(Date.now() / 1000) + 3600)
    .all()
  const result = await get('/api/paper/', 'br, gzip', {
    'x-oddsflock': 'account',
    cookie: '__Host-oddsflock=' + token,
  })
  assert.equal(result.code, 200)
  assert(result.bytes.length > 1024)
  assert.equal(result.coding, undefined)
  assert.match(result.headers['cache-control'], /no-store/)
  for (const [path, headers] of [
    ['/', { authorization: 'test' }],
    ['/mark.svg'],
    ['/api/v4/discover/?action=preload'],
    ['/api/wallet/'],
    ['/unknown/'],
  ]) {
    const data = await get(path, 'gzip, br', headers)
    assert.equal(data.coding, undefined)
    assert.doesNotMatch(data.headers.vary ?? '', /Accept-Encoding/)
  }
})
