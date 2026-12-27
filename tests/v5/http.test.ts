import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { handleLab } from '../../src/v4/http'
import { createPolymarket } from '../../src/v4/polymarket'
import { openBooks } from '../../src/v5/paper/storage'
import { defaults } from '../../src/v5/paper/model'

const host = '127.0.0.1:3100'
const origin = 'http://' + host
const base = origin + '/api/v4/'
const headers = { host, origin, 'content-type': 'application/json', 'x-oddsflock-lab': '1' }
const query = '?viewer=demo-a&paper='
const id = '22ae94c6-abf6-42ba-95f0-afc58ad928fb'
const source = '0x' + 'a'.repeat(40)
const create = { ...defaults, source, mode: 'forward', kind: 'paper.create', riskAccepted: true }
const action = { viewer: 'demo-a', requestId: 'paper-request', command: create }

function setup(t: TestContext) {
  const before = process.env.ODDSFLOCK_LAB
  process.env.ODDSFLOCK_LAB = '1'
  const books = openBooks({ path: ':memory:', clock: () => 1_790_000_000 })
  t.after(() => {
    books.close()
    if (before === undefined) delete process.env.ODDSFLOCK_LAB
    else process.env.ODDSFLOCK_LAB = before
  })
  const counts = { registry: 0, upstream: 0, paper: 0 }
  const services = {
    ...createPolymarket({
      fetcher: async () => {
        counts.upstream++
        throw Error()
      },
    }),
    open: () => {
      counts.registry++
      throw Error()
    },
    paper: () => {
      counts.paper++
      return books
    },
  }
  async function call(q: string, body?: unknown, h: Record<string, string> = headers) {
    const r = await handleLab(
      new Request(base + q, {
        headers: h,
        method: body ? 'POST' : 'GET',
        body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      }),
      services,
    )
    assert.match(r.headers.get('cache-control') ?? '', /private, no-store/)
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert(!r.headers.has('set-cookie'))
    return { status: r.status, ...(await r.json()) }
  }
  return { call, counts }
}

test('paper commands and exports reject unknown keys, external origins, forged revisions and duplicate JSON before storage', async (t) => {
  const { call, counts } = setup(t)
  for (const h of [
    { ...headers, origin: 'http://localhost:3100' },
    { ...headers, authorization: 'test' },
    { ...headers, 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal((await call('', action, h)).status, 403)
    assert.equal((await call(query + 'books', undefined, h)).status, 403)
  }
  for (const q of [
    '',
    '?paper=books',
    query + 'books&viewer=demo-b',
    query + 'books&before=10',
    query + 'books&period=week',
    query + 'bad',
    query + id + '&paper=books',
    query + id + '&before=0',
    query + id + '&export=1',
    query + id + '&export=1&revision=01',
    query + id + '&export=1&revision=1&pin=' + source,
    query + id + '&revision=1',
  ]) {
    assert.equal((await call(q)).status, 400, q)
  }
  const json = JSON.stringify(action)
  for (const body of [
    { ...action, period: 'week' },
    { ...action, pin: 'poly-' + source },
    { ...action, viewer: 'x' },
    { ...action, command: { ...create, privateKey: 'never' } },
    { ...action, command: { kind: 'paper.execute' } },
    json.replace('"command":', '"command":{},"command":'),
    json.replace('"feeBps":50', '"feeBps":10,"feeBps":50'),
    json.replace('"feeBps":50', '"feeBps":1e-999'),
  ])
    assert.equal((await call('', body)).status, 400)
  assert.equal(
    (await call('', { ...action, command: { ...create, riskAccepted: false } })).error.code,
    'RISK_REQUIRED',
  )
  assert.deepEqual(counts, { registry: 0, upstream: 0, paper: 0 })
})

test('local paper endpoints do not need a board, and enforce viewer ownership on every query and mutation', async (t) => {
  const { call, counts } = setup(t)
  const created = await call('', action)
  assert.equal(created.status, 200)
  const book = created.paper.selected
  assert(book)
  assert.equal((await call(query + 'books')).paper.selected.id, book.id)
  assert.equal((await call(query + book.id + '&before=10')).status, 200)
  const download = query + book.id + '&export=1&revision=0'
  const receipt = await call(download)
  assert.equal(receipt.archive.book.source, source)
  assert.equal(receipt.archive.simulated, true)
  assert(!JSON.stringify(receipt.archive).includes('demo-a'))
  for (const q of [query + book.id, download, query + book.id + '&before=10']) {
    const denied = await call(q.replace('demo-a', 'demo-b'))
    assert.equal(denied.status, 404)
    assert(!JSON.stringify(denied).includes(source))
  }
  const stop = {
    viewer: 'demo-b',
    requestId: 'stop-request',
    command: { kind: 'paper.stop', id: book.id, revision: 0 },
  }
  assert.equal((await call('', stop)).status, 404)
  assert.equal((await call('', { ...stop, viewer: 'demo-a' })).paper.selected.status, 'stopped')
  assert.equal((await call(download)).error.code, 'BOOK_CHANGED')
  assert.equal((await call('', action)).paper.selected.status, 'stopped')
  assert.equal(counts.registry, 0)
  assert.equal(counts.upstream, 0)
})
