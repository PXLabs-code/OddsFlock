import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Archive } from '../../scripts/reconciliation/archive'
import {
  comparePages,
  decodePage,
  legacyImpact,
  lossless,
  manifestJson,
  type Page,
  walk,
} from '../../scripts/reconciliation/pages'
import { Markets, leaderboard, pnlEndpoints } from '../../scripts/reconciliation/markets'
import { Reader, SourceFailure } from '../../scripts/reconciliation/public-read'
import { account, addr, begin, end, id, micro, proof } from './reconciliation-fixture'
import { verify } from '@/features/reconciliation/verify'

const w = { start: begin, end, wallet: addr(1) }
const row = {
  transaction_hash: id(2),
  token_id: '9',
  type: 'TRADE',
  condition_id: id(99),
  proxy_wallet: w.wallet,
  timestamp: begin + 10,
  side: 'BUY',
  size: 2,
  price: 0.25,
  usdc_size: 0.5,
}
function page(cursor: string | null, next: string | null, items: unknown[], ref = 'sample'): Page {
  return {
    cursor,
    ref,
    raw: JSON.stringify({ data: items, pagination: { next_cursor: next, has_more: !!next } }),
  }
}
const ok = () => Response.json({ data: [row], pagination: { next_cursor: null, has_more: false } })
test('retains raw counts, checks direction and compares two multisets under different page sizes', () => {
  const early = { ...row, timestamp: begin + 1 },
    late = { ...row, timestamp: end }
  const first = page(null, 's', [late, row])
  const desc = [first, first, page('s', null, [row, early])]
  const asc = [page(null, 'a', [early]), page('a', 'b', [row, row]), page('b', null, [late])]
  const result = comparePages(desc, asc, w)
  assert.equal(result.rows.length, 4)
  assert.equal(result.retries, 1)
  assert.equal(result.collisions.length, 1)
  const stats = legacyImpact(result.rows)
  assert.equal(stats.lost, 1)
  assert.equal(stats.publicNotional, micro(2))
  assert.equal(stats.legacyLostNotional, 500000n)
  assert.throws(() => walk([first], w, 'DESC'), /TRUNCATED/)
  assert.throws(() => walk([first, page('y', null, [row])], w, 'DESC'), /GAP/)
  assert.throws(() => walk([first, page('s', 's', [row])], w, 'DESC'), /CYCLE/)
  assert.throws(() => walk([first, page(null, 's', [row])], w, 'DESC'), /CHANGED/)
  assert.throws(() => walk([first, page('s', null, [])], w, 'DESC'), /EMPTY_TAIL/)
  assert.throws(() => walk(desc, w, 'ASC'), /DIRECTION/)
  assert.throws(() => comparePages(desc, [page(null, null, [early, row, late])], w), /MISMATCH/)
  assert.equal(walk([page(null, null, [])], w, 'DESC').rows.length, 0)
})
test('lossless public decoding refuses shifted times, foreign owners, missing fields and precision loss', () => {
  const raw = page(null, null, [row]).raw
  const large = raw.replace('"size":2', '"size":900719925474099312345.123456')
  assert.equal(decodePage(large, w).rows[0].quantity, '900719925474099312345123456')
  for (const edit of [
    { timestamp: begin },
    { timestamp: end + 1 },
    { side: 'SOLD' },
    { price: 0.0000001 },
    { size: 0 },
    { token_id: '0' },
    { proxy_wallet: addr(2) },
    { transaction_hash: undefined },
  ])
    assert.throws(() => decodePage(page(null, null, [{ ...row, ...edit }]).raw, w))
  assert.throws(() => decodePage('[]', w))
  assert.throws(() => decodePage(raw.replace('"has_more":false', '"has_more":true'), w))
  const curve = JSON.stringify({
    data: {
      proxy_wallet: w.wallet,
      points: [
        { timestamp: begin, realized_pnl: 10, economic_pnl: 20 },
        { timestamp: end, realized_pnl: 11, economic_pnl: 19 },
      ],
    },
  })
  assert.equal(pnlEndpoints(curve, w).deltas.economic_pnl, -1000000n)
  assert.equal(pnlEndpoints(curve, { ...w, start: begin + 1 }).deltas.realized_pnl, null)
  const official = leaderboard(JSON.stringify({ data: [{ user_id: w.wallet, pnl: 0.000001 }] }), w.wallet)
  assert.equal(official.value, 1n)
  assert.equal(official.coverage, 'OFFICIAL_ONLY')
})
test('closed public origins, bounded retries, Retry-After, bad content and offline failures', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  for (const code of [400, 429, 500, 502, 503]) {
    let n = 0
    const waits: number[] = []
    const reader = new Reader(db, {
      budget: 4,
      minDelayMs: 0,
      wait: async (ms) => {
        waits.push(ms)
      },
      fetcher: async (url, init) => {
        assert.equal(new URL(String(url)).hostname, 'data-api.polymarket.com')
        assert.equal(init?.credentials, 'omit')
        assert.equal(init?.redirect, 'error')
        if (++n === 1) return new Response('bad', { status: code, headers: { 'Retry-After': '2' } })
        return ok()
      },
    })
    const read = reader.official('activity')
    if (code === 400) await assert.rejects(read, /HTTP_400/)
    else {
      const result = await read
      assert.equal(db.body(result.ref), result.body)
      assert.deepEqual(waits, [2000])
    }
    assert.equal(n, code === 400 ? 1 : 2)
    assert.throws(() => reader.official('activity', { authorization: 'a' }), /PARAMETER/)
    await assert.rejects(
      reader.rpc('polygon.drpc.org', ['eth_call', [{ to: addr(1), data: '0xdeadbeef' }, '0x1']]),
      /SELECTOR/,
    )
  }
  const long = new Reader(db, {
    budget: 2,
    fetcher: async () => new Response('bad', { status: 429, headers: { 'retry-after': '60' } }),
  })
  await assert.rejects(long.official('activity'), (e: SourceFailure) => e.retryAfter === 60)
  const down = new Reader(db, {
    budget: 2,
    minDelayMs: 0,
    wait: async () => {},
    fetcher: async () => {
      throw Error('sensitive upstream failure')
    },
  })
  await assert.rejects(down.official('activity'), /^Error: UNAVAILABLE$/)
  await assert.rejects(down.official('activity'), /BUDGET/)
  const bad = new Reader(db, { budget: 1, fetcher: async () => new Response('plain') })
  await assert.rejects(bad.official('activity'), /RESPONSE_TYPE/)
  const timer = setTimeout(() => {}, 500)
  try {
    const timeout = new Reader(db, {
      budget: 1,
      timeoutMs: 5,
      fetcher: async (_, init) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(Error('expired'))),
        ),
    })
    await assert.rejects(timeout.official('activity'), /TIMEOUT/)
  } finally {
    clearTimeout(timer)
  }
})
test('changed responses cannot overwrite evidence; at most one worker can advance a lane', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reconciliation-')),
    path = join(dir, 'public.sqlite')
  const db = new Archive(path),
    other = new Archive(path)
  t.after(() => {
    db.close()
    other.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const put = (text: string) =>
    db.put({
      source: 'A',
      upstream: 'data-api.polymarket.com',
      request: '/v2/activity',
      captured: end,
      status: 200,
      bytes: Buffer.from(text),
    })
  const original = put('one')
  db.savePage('walk', '', 'cursor', original)
  other.savePage('walk', '', 'cursor', original)
  assert.throws(() => db.savePage('walk', '', 'cursor', put('two')), /CHANGED/)
  assert.throws(() => db.sql.exec('UPDATE artifacts SET status=201'), /immutable/)
  assert.throws(() => db.sql.exec('DELETE FROM artifacts'), /immutable/)
  assert.equal(other.body(original), 'one')
  for (const owner of [db, other])
    for (const id of ['1', '2', '3']) owner.enqueue(id, id === '3' ? 'small' : 'large', begin)
  const job = db.claim(begin, 10)!,
    small = other.claim(begin, 10)!
  assert.equal(job.id, '1')
  assert.equal(small.id, '3')
  assert.equal(db.claim(begin + 2), undefined)
  other.finish(small, 'done', 'completed', '', begin + 3)
  const reclaimed = other.claim(begin + 11)!
  assert.equal(reclaimed.id, job.id)
  assert.throws(() => db.finish(job, 'done', '', '', begin + 12), /LEASE_LOST/)
  other.finish(reclaimed, 'retry', 'page-2', 'HTTP_429', begin + 12, 100)
  const second = db.claim(begin + 13)!
  assert.equal(second.id, '2')
  db.finish(second, 'done', '', '', begin + 14)
  assert.equal(db.claim(begin + 100), undefined)
  assert.equal(db.claim(begin + 112)?.checkpoint, 'page-2')
  assert.throws(
    () =>
      db.atomic(() => {
        db.enqueue('aborted', 'failed', begin)
        throw Error('INTERRUPT')
      }),
    /INTERRUPT/,
  )
  assert.equal(db.sql.prepare("SELECT id FROM jobs WHERE id='aborted'").get(), undefined)
})
test('API resume does not repeat a successful page after restart or manufacture a partial result', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let calls = 0
  const markets = new Markets(
    new Reader(db, {
      budget: 2,
      minDelayMs: 0,
      fetcher: async (url) => {
        calls++
        const cursor = new URL(String(url)).searchParams.get('cursor')
        return Response.json(JSON.parse(page(cursor, cursor ? null : 'next', [row]).raw))
      },
    }),
  )
  await assert.rejects(markets.pages(w, 'capture', 'DESC', 1), /TRUNCATED/)
  const data = await markets.pages(w, 'capture', 'DESC', 2)
  assert.equal(calls, 2)
  const resumed = new Markets(new Reader(db, { budget: 0 }))
  assert.deepEqual(await resumed.pages(w, 'capture', 'DESC', 2), data)
  assert.equal((await resumed.probe(w)).status, 'INCONCLUSIVE')
})
test('reorg keeps the orphan, revokes descendant snapshots and marks the canonical rescan', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const ref = db.put({
    source: 'B',
    upstream: 'polygon.drpc.org',
    request: 'block',
    captured: end,
    status: 200,
    bytes: Buffer.from('block'),
  })
  const { a } = account()
  db.recordBlock(a.opening.block, id(0), ref)
  db.recordBlock(a.closing.block, id(86400), ref)
  const r = verify(a, end, proof)
  assert.equal(r.status, 'VERIFIED')
  assert.equal(db.save(a, r), db.save(a, r))
  assert.ok(db.latest(a.wallet, 86401))
  assert.equal(db.recordBlock({ ...a.opening.block, hash: id(2222) }, id(0), ref), true)
  assert.equal(db.latest(a.wallet, 86401), undefined)
  assert.equal(db.block(86401), undefined)
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM blocks WHERE canonical=0').get()?.n, 2)
  assert.equal(db.claim()?.lane, 'canonical')
  assert.throws(() => db.save(a, r), /ORPHAN_SNAPSHOT/)
})

test('scheduled public walks survive worker restart, enforce budgets and preserve retry evidence', async (t) => {
  const { schedule, workOnce, inspectJob } = await import('../../scripts/reconciliation/jobs')
  const dir = mkdtempSync(join(tmpdir(), 'jobs-')),
    path = join(dir, 'public.sqlite')
  const first = new Archive(path)
  const plan = {
    ...w,
    task: 'activity',
    period: 'day',
    run: 'oneshot',
    budget: 1,
    maxPages: 1,
    limit: 500,
  } as const
  const job = schedule(first, plan, begin)
  assert.equal(schedule(first, plan, begin), job)
  let time = begin,
    requests = 0
  const run = (db: Archive) =>
    workOnce(
      db,
      {
        minDelayMs: 0,
        fetcher: async (url) => {
          const u = new URL(String(url))
          assert.equal(u.hostname, 'data-api.polymarket.com')
          requests++
          if (requests === 1) return new Response('', { status: 429, headers: { 'Retry-After': '30' } })
          assert.equal(u.searchParams.get('sort_direction'), requests === 2 ? 'DESC' : 'ASC')
          return ok()
        },
      },
      () => time,
    )
  const backoff = await run(first)
  assert.equal(backoff.state, 'ready')
  assert.equal(inspectJob(first, job).ready, begin + 30)
  time += 25
  assert.equal((await run(first)).state, 'idle')
  time += 5
  assert.equal((await run(first)).state, 'ready')
  first.close()
  const db = new Archive(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  time += 10
  assert.equal((await run(db)).state, 'done')
  const record = inspectJob(db, job)
  assert.equal(record.result.rows, 1)
  assert.equal(record.result.pages.ASC.length, 1)
  assert.equal(requests, 3)
  assert.equal((await run(db)).state, 'idle')
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM artifacts WHERE status=429').get()?.n, 1)
  assert.throws(() => schedule(db, { ...plan, budget: 501 }), /INVALID_PLAN/)
  assert.throws(() => schedule(db, { ...plan, run: 'token_secret' }), /INVALID_PLAN/)
})

test('duplicate API or manifest members including escaped aliases cannot shadow an amount or cursor', () => {
  const raw = page(null, null, [row]).raw
  assert.throws(() => decodePage(raw.replace('"price":', '"price":1,"price":'), w), /DUPLICATE_JSON_KEY/)
  const escaped = raw.replace('"size":', '"si\\u007ae":2,"size":')
  assert.throws(() => decodePage(escaped, w), /DUPLICATE_JSON_KEY/)
  for (const parse of [manifestJson, lossless]) {
    assert.throws(() => parse('{"nested":[{"x":{"a":2},"x":3}]}'), /DUPLICATE_JSON_KEY/)
    assert.throws(() => parse('{"next_cursor":null,"next_cursor":null}'), /DUPLICATE_JSON_KEY/)
    const values = ['x:y', ':', '/', '\\":{}', '"', ['a:', { '': ':\\' }], null]
    assert.deepEqual(parse(JSON.stringify(values)), values)
    assert.deepEqual(parse(JSON.stringify({ 'a:b': { 'a:b': true } })), { 'a:b': { 'a:b': true } })
  }
  assert.throws(() => manifestJson('{"block":9007199254740993}'), /MANIFEST_INTEGER/)
  assert.throws(() => manifestJson('{"block":10.00000000000000000001}'), /MANIFEST_INTEGER/)
  assert.deepEqual(lossless('{"price":0.123456,"amount":9007199254740993}'), {
    price: '0.123456',
    amount: '9007199254740993',
  })
})
