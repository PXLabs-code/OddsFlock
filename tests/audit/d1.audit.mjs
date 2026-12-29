// Run the packaged Worker against workerd + disposable D1. Same loopback origin
// substitution as tests/integration/d1.integration.ts, with no live bindings.
import assert from 'node:assert/strict'
import { publishOrder } from '../unit/reconciliation-orders.ts'
import { syntheticFrame } from '../unit/reconciliation-boards.ts'
import { load, publish, revoke } from '../../src/features/reconciliation/publications.ts'
import { periods, streamFor, validRankings } from '../../src/features/reconciliation/ranking.ts'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { key } from '../../src/types/model.ts'
import { account, strategy, target, rules, page, activity, depth, historyFeed } from './fixtures.mjs'

async function fixture(t, feed) {
  const base = process.env.PX_D1_TOOLS
  assert.ok(base)
  const load = createRequire(resolve(base, 'package.json'))
  const { Miniflare, convertV4MiniflareOptions } = load('miniflare')
  const origin = 'https://127.0.0.1:3541'
  const raw = await readFile('dist/server/index.js', 'utf8')
  assert.equal(raw.match(/WALLET_ORIGIN:"https:\/\/oddsflock.invalid"/g)?.length, 1)
  const script = raw.replace(
    'WALLET_ORIGIN:"https://oddsflock.invalid"',
    'WALLET_ORIGIN:"' + origin + '"',
  )
  const mail = new Map()
  const at = Math.floor(Date.now() / 1000) - 5
  let forwarded = 0
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      script,
      modules: true,
      host: '127.0.0.1',
      port: 3541,
      cf: {},
      compatibilityDate: '2026-01-01',
      d1Databases: ['DB'],
      bindings: {
        ODDSFLOCK_MAIL_SECRET: randomBytes(32).toString('hex'),
        ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
      },
      outboundService: async (req) => {
        if (['authorization', 'cookie'].some((h) => req.headers.has(h))) forwarded++
        const url = new URL(req.url)
        if (url.host === 'script.google.com') {
          const { email, code, id } = JSON.parse((await req.json()).message)
          mail.set(email, code)
          return Response.json({ id, ok: true })
        }
        if (feed) {
          const reply = await feed(url, at)
          if (reply) return Response.json(reply)
        }
        if (url.host === 'data-api.polymarket.com' && url.pathname === '/v2/activity')
          return Response.json(page([activity(url.searchParams.get('user'), at)]))
        if (url.host === 'clob.polymarket.com') return Response.json([depth()])
        return new Response(null, { status: 503 })
      },
    }),
  )
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('DB')
  const journal = JSON.parse(await readFile('dist/drizzle/meta/_journal.json', 'utf8'))
  for (const { tag } of journal.entries) {
    const sql = await readFile('dist/drizzle/' + tag + '.sql', 'utf8')
    await db.batch(sql.split('--> statement-breakpoint').map((s) => db.prepare(s.trim())))
  }
  const api = async (body, cookie = '') => {
    const response = await mf.dispatchFetch(origin + '/api/paper/', {
      headers: { 'x-oddsflock': 'account', 'content-type': 'application/json', origin, cookie },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
    })
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    }
  }
  const login = async (n) => {
    const email = 'person' + n + '@example.invalid'
    assert.equal((await api({ action: 'send', email })).status, 200)
    const auth = await api({ action: 'verify', email, code: mail.get(email) })
    assert.equal(auth.status, 200)
    const read = async () => (await api(undefined, auth.cookie)).data
    const { sessionId } = await read()
    const send = (body) => api({ sessionId, ...body }, auth.cookie)
    assert.equal((await send({ action: 'favorite', target: target(n), enabled: true })).status, 200)
    const started = await send({
      action: 'follow',
      revision: 0,
      target: target(n),
      rules: { ...rules, value: n * 10 },
    })
    assert.equal(started.status, 200)
    return { read, send, sessionId, email, cookie: auth.cookie }
  }
  return { db, origin, mf, at, login, forwarded: () => forwarded }
}

test('D1: two registered owners, repeated clocks, isolated fills, restart of a paused strategy', async (t) => {
  const { db, origin, mf, at, login, forwarded } = await fixture(t)
  const [a, b] = await Promise.all([login(1), login(2)])
  assert.equal(
    (await b.send({ sessionId: a.sessionId, action: 'favorite', target: target(1), enabled: true }))
      .status,
    409,
  )
  const records = (await db.prepare('SELECT owner,portfolio FROM paper_accounts').all()).results
  assert.equal(records.length, 2)
  for (const row of records) {
    const saved = JSON.parse(row.portfolio)
    assert.equal(saved.plans[0].signalVersion, 'orders-v1')
    await publishOrder(db, saved.plans[0].target.address, at)
    saved.plans[0].since = saved.plans[0].checked = at - 120
    await db
      .prepare('UPDATE paper_accounts SET portfolio=?,due=1 WHERE owner=?')
      .bind(JSON.stringify(saved), row.owner)
      .run()
  }
  const wakes = await Promise.all(
    Array.from({ length: 12 }, () => mf.dispatchFetch(origin + '/api/paper-clock/')),
  )
  assert.ok(wakes.every((r) => r.status === 204))
  if (process.env.ODDSFLOCK_TEST_TRANSFER === '1') {
    const { verifyTransfer } = await import('./account-transfer.mjs')
    await verifyTransfer(db, [a, b])
  }
  for (const [n, owner] of [
    [1, a],
    [2, b],
  ]) {
    const data = await owner.read()
    const id = key(target(n))
    assert.equal(data.revision, 2)
    assert.deepEqual(data.stars, [target(n)])
    assert.equal(data.account.lots.length, 1)
    assert.equal(data.account.lots[0].shares, 20e6 * n)
    assert.equal(data.account.cash, (1000 - 10 * n) * 1e6)
    assert.deepEqual(
      data.history.map((r) => r.target),
      [id],
    )
    const pause = await owner.send({ action: 'pause', id, revision: 2 })
    assert.equal(pause.data.account.plans[0].paused, true)
    assert.equal((await owner.send({ action: 'remove', id, revision: 3 })).status, 400)
    assert.equal(
      (await owner.send({ action: 'pause', id, revision: 3 })).data.account.plans[0].paused,
      false,
    )
    assert.equal(
      (await owner.send({ action: 'close', id, asset: '1', revision: 4, maxShares: 20e6 * n })).status,
      200,
    )
    const after = await owner.read()
    assert.equal(after.account.realized, -2e6 * n)
    assert.deepEqual(
      after.history.map((r) => r.target),
      [id, id],
    )
  }
  assert.equal(forwarded(), 0)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_history').first()).n, 4)
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0)
})

test('D2: workerd stores compressed staging privately, resumes at page 11 and commits only once', async (t) => {
  const cursors = [],
    cutoffs = []
  const { db, origin, mf, login, at, forwarded } = await fixture(t, (url, when) => {
    if (url.pathname !== '/v2/activity') return
    const q = url.searchParams
    const offset = Number(q.get('cursor') ?? 0)
    const records = Array.from({ length: 1051 }, (_, i) => activity(q.get('user'), when - i)).filter(
      (f) => f.timestamp >= Number(q.get('start')) && f.timestamp <= Number(q.get('end')),
    )
    cursors.push(offset)
    cutoffs.push(Number(q.get('end')))
    return page(
      records.slice(offset, offset + 100),
      records.length > offset + 100 ? String(offset + 100) : null,
    )
  })
  const owner = await login(3)
  const get = async () =>
    JSON.parse((await db.prepare('SELECT portfolio FROM paper_accounts').first()).portfolio)
  const saved = await get()
  // Restored pre-migration plan. New orders use the verified feed tested in D1.
  assert.equal(saved.plans[0].signalVersion, 'orders-v1')
  delete saved.plans[0].signalVersion
  saved.plans[0].rules.sync = false
  saved.plans[0].checked = saved.plans[0].since = at - 1800
  await db.prepare('UPDATE paper_accounts SET portfolio=?').bind(JSON.stringify(saved)).run()
  async function wake() {
    await db.prepare('UPDATE paper_accounts SET due=1').run()
    const res = await mf.dispatchFetch(origin + '/api/paper-clock/')
    assert.equal(res.status, 204)
    return owner.read()
  }
  const first = await wake()
  assert.equal(first.revision, 2)
  assert.equal(first.account.cash, 1000e6)
  assert.equal(first.history.length, 0)
  assert.equal(first.account.plans[0].backlog, undefined)
  assert.ok((await get()).plans[0].backlog?.length)
  assert.deepEqual(
    cursors,
    Array.from({ length: 10 }, (_, i) => i * 100),
  )
  const second = await wake()
  assert.equal(second.revision, 3)
  assert.equal(second.account.cash, 970e6)
  assert.equal(second.account.lots[0].shares, 60e6)
  assert.equal(second.history.length, 1)
  assert.equal(second.history[0].cashAfter, 970e6)
  assert.equal((await get()).plans[0].backlog, undefined)
  assert.equal(cursors.at(-1), 1000)
  assert.equal(new Set(cutoffs).size, 1)
  const third = await wake()
  assert.equal(third.account.cash, 970e6)
  assert.deepEqual(third.history, second.history)
  assert.equal(forwarded(), 0)
})

test('D3: D1 history splits by UTF-8 bytes and returns only the 150 newest lines across batch boundaries', async (t) => {
  const { db, origin, mf, login, at, forwarded } = await fixture(t, historyFeed)
  const owner = await login(7)
  const saved = JSON.parse((await db.prepare('SELECT portfolio FROM paper_accounts').first()).portfolio)
  const p = saved.plans[0]
  // Exercise existing, unmigrated high-frequency plan history and byte limits.
  assert.equal(p.signalVersion, 'orders-v1')
  delete p.signalVersion
  p.rules.value = 1
  p.checked = p.since = at - 36000
  await db.prepare('UPDATE paper_accounts SET portfolio=?,due=1').bind(JSON.stringify(saved)).run()
  assert.equal((await mf.dispatchFetch(origin + '/api/paper-clock/')).status, 204)
  const current = await owner.read()
  assert.equal(current.account.cash, 660e6)
  assert.equal(current.account.lots[0].cost, 340e6)
  assert.equal(current.account.lots[0].shares, 680e6)
  const { results } = await db.prepare('SELECT entries FROM paper_history ORDER BY id').all()
  assert.ok(results.length >= 4)
  assert.ok(
    results.every((r) => Buffer.byteLength(r.entries) <= 192000 && JSON.parse(r.entries).length <= 150),
  )
  const lines = results.flatMap((r) => JSON.parse(r.entries))
  assert.equal(lines.length, 340)
  assert.equal(new Set(lines.map((r) => r.sourceId)).size, 340)
  assert.equal(current.history.length, 150)
  assert.ok(
    current.history.every(
      (r, i) =>
        r.sourceAt === at - i * 100 &&
        r.cashAfter === (660 + i) * 1e6 &&
        r.sourceId === lines[339 - i].sourceId,
    ),
  )
  assert.equal(forwarded(), 0)
})

test(
  'D1: all twenty order heads are pinned through commit and replay exactly once after revocation',
  { timeout: 40000 },
  async (t) => {
    const size = 20
    const plans = Array.from({ length: size }, (_, i) => strategy(800 + i))
    const signal = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let calls = 0
    const { db, at, mf, origin } = await fixture(t, async (url) => {
      assert.equal(url.host, 'clob.polymarket.com')
      calls++
      signal.resolve()
      await resume.promise
      return plans.map((_, i) => depth(String(i + 1)))
    })
    for (const [i, p] of plans.entries()) {
      p.since = p.checked = at - 120
      p.signalVersion = 'orders-v1'
      await publishOrder(db, p.target.address, at, String(i + 1))
    }
    const input = JSON.stringify(account(...plans))
    await db
      .prepare(
        "INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES('batch','sample',?,?,1)",
      )
      .bind(at - 120, input)
      .run()
    const wake = () => mf.dispatchFetch(origin + '/api/paper-clock/')
    const state = () =>
      db
        .prepare("SELECT revision,portfolio,lease,failures FROM paper_accounts WHERE owner='batch'")
        .first()
    const entries = () =>
      db
        .prepare(
          "SELECT coalesce(sum(json_array_length(entries)),0) n FROM paper_history WHERE owner='batch'",
        )
        .first()
    const flight = wake()
    try {
      await Promise.race([
        signal.promise,
        flight.then(() => {
          throw Error('Pricing did not start')
        }),
      ])
      await db
        .prepare('UPDATE pnl_publications SET revoked=? WHERE stream=?')
        .bind(at + 1, 'orders/' + plans.at(-1).target.address)
        .run()
    } finally {
      resume.resolve()
    }
    assert.equal((await flight).status, 204)
    const stopped = await state()
    assert.equal(stopped.portfolio, input)
    assert.equal(stopped.revision, 0)
    assert.equal(stopped.failures, 1)
    assert.equal(stopped.lease, 0)
    assert.equal((await entries()).n, 0)
    const reissue = at + 1
    await publishOrder(db, plans.at(-1).target.address, reissue, String(size), 2)
    for (let i = 0; i < 2; i++) {
      await db.prepare("UPDATE paper_accounts SET due=1 WHERE owner='batch'").run()
      assert.equal((await wake()).status, 204)
      const after = await state()
      const saved = JSON.parse(after.portfolio)
      assert.equal(after.revision, 1 + i)
      assert.equal(after.failures, 0)
      assert.equal(after.lease, 0)
      assert.equal(saved.cash, 500e6)
      assert.equal(saved.lots.length, size)
      assert.equal((await entries()).n, size)
      assert.equal(saved.plans.at(-1).checked, reissue)
      assert.ok(saved.plans.every((p) => !p.warning))
    }
    assert.equal(calls, 3)
  },
)

test('D4: latest-only lookup remains bounded over archived generations without skipping tombstones', async (t) => {
  const { db, mf, origin, at } = await fixture(t)
  const streams = periods.map(streamFor)
  // Archived rows only need to occupy the real compound index. Each stream
  // will have a valid head before we revoke, damage or expire that head.
  await db
    .prepare(
      `WITH RECURSIVE archive(n) AS
    (VALUES(1) UNION ALL SELECT n+1 FROM archive WHERE n<2500),
    streams(name) AS (VALUES(?),(?),(?),(?))
    INSERT INTO pnl_publications
    SELECT name,n,n,n+1,printf('%064d',n),'{}',n+1 FROM archive CROSS JOIN streams`,
    )
    .bind(...streams)
    .run()
  const now = at + 5
  const inserts = []
  function probe(calls) {
    return {
      prepare(sql) {
        if (sql.startsWith('SELECT digest')) return db.prepare(sql)
        return {
          bind: (...keys) => ({
            async all() {
              const reply = await db
                .prepare(sql)
                .bind(...keys)
                .all()
              calls.push({ rows: reply.results.length, read: reply.meta.rows_read })
              return reply
            },
          }),
        }
      },
    }
  }
  for (const period of periods) {
    const frame = syntheticFrame(period, period === 'month' ? at - 4100 : at, 1)
    await publish(probe(inserts), frame, validRankings, frame.generation)
    if (period === 'day') {
      const older = { ...syntheticFrame(period, at - 10, 1), generation: now + 1 }
      await assert.rejects(publish(db, older, validRankings, now + 1), /STALE_OR_CONFLICTING/)
    }
    if (period === 'week') {
      const next = { ...frame, generation: now + 1 }
      await publish(db, next, validRankings, now + 1)
      await revoke(db, next.stream, next.generation, now + 2)
    }
    if (period === 'all')
      await db
        .prepare("UPDATE pnl_publications SET payload='{}' WHERE stream=? AND generation=?")
        .bind(frame.stream, frame.generation)
        .run()
  }
  const calls = []
  const list = await load(probe(calls), streams, now + 2, validRankings)
  assert.deepEqual(
    list.map((w) => w.status),
    ['VERIFIED', 'INVALID', 'STALE', 'INVALID'],
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rows, 4)
  const res = await mf.dispatchFetch(origin + '/api/v4/discover/?action=verification', {
    headers: { 'X-OddsFlock': 'discover' },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), list)
  const maxInsertReads = Math.max(...inserts.map((i) => i.read))
  console.log('HEAD_READ', JSON.stringify({ archived: 10000, ...calls[0], maxInsertReads }))
  assert.equal(inserts.length, 4)
  assert.ok(maxInsertReads <= 32, 'publishing a new generation must not scan the archive')
  assert.ok(calls[0].read <= 32, 'reading the latest four heads must not scan the archive')
})
