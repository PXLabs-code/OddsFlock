import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { type Database, type Statement } from '@/database/store'
import { discover } from '@/features/leaderboard/api'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { filterRows, clear } from '@/features/leaderboard/board'
import { buildRankings, top, validRankings } from '@/features/reconciliation/ranking'
import { load, publish, revoke, validateWire } from '@/features/reconciliation/publications'
import { exactMoney, publicView, type Verification } from '@/features/reconciliation/public-view'
import { begin, end, addr } from './reconciliation-fixture'
import { cohort } from './reconciliation-boards'
import { fixture } from './reconciliation-bundle'
import { Archive } from '../../scripts/reconciliation/archive'
import { recordReview } from '../../scripts/reconciliation/review'
import { assess, stageTape } from '../../scripts/reconciliation/staging'
import { relay } from '../../scripts/reconciliation/relay'
import { digest } from '../../scripts/reconciliation/pages'
import { validTape } from '@/features/reconciliation/signals'

function store() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync('drizzle/0006_reconciliation.sql', 'utf8'))
  const db: Database = {
    prepare(sql) {
      const query = sqlite.prepare(sql)
      let args: (string | number)[] = []
      const stmt: Statement = {
        bind(...values) {
          args = values
          return stmt
        },
        async first<T>() {
          return (query.get(...args) as T) ?? null
        },
        async all<T>() {
          return { results: query.all(...args) as T[] }
        },
      }
      return stmt
    },
    async batch() {
      throw Error('not used')
    },
  }
  return { sqlite, db }
}
test('separate exact verified ranks, absent buy denominator, tied ratios and a complete 1,000-wallet cohort', async () => {
  const { roster, candidates, frame } = cohort()
  assert.equal(validRankings(frame), true)
  assert.equal(frame.body.counts.INCOMPLETE, 996)
  assert.deepEqual(
    frame.body.amount.map((row) => row.rank),
    [1, 2, 3, 3],
  )
  assert.deepEqual(
    frame.body.rate.map((row) => [row.wallet, row.rank]),
    [
      [addr(3), 1],
      [addr(4), 1],
      [addr(2), 3],
    ],
  )
  const close = ['9007199254740993123456', '9007199254740993123457'].map((economic, i) => ({
    ...frame.body.results[i],
    economic,
    denominator: '3000000000000000000000',
  }))
  assert.deepEqual(
    top(close, true).map((row) => row.wallet),
    [addr(2), addr(1)],
  )
  assert.equal(exactMoney('9007199254740993123456'), '$9,007,199,254,740,993.12')
  assert.equal(exactMoney('-1000050', '1000000'), '−100.01%')
  assert.throws(() => buildRankings('day', begin, end, end + 100, roster, candidates.slice(1)), /PARTIAL/)
  assert.throws(
    () => buildRankings('day', begin, end, end + 100, roster, [...candidates.slice(1), candidates[1]]),
    /COHORT/,
  )
  assert.throws(() => buildRankings('day', begin, end + 1, end + 100, roster, candidates), /MIXED_RANGE/)
  const board = publicView({ status: 'VERIFIED', frame, digest: 'a'.repeat(64) })!
  assert.deepEqual(
    filterRows(board, 'roi', clear, '').map((r) => r.rank),
    [1, 1, 3],
  )
  assert.deepEqual(
    filterRows(board, 'pnl', clear, '').map((r) => r.rank),
    [1, 2, 3, 3],
  )
  assert.equal(await validSnapshot(board, 'wallet', 'day'), false)
})
test('atomic heads reject stale races, partial or damaged results and never fall back after revocation', async (t) => {
  const { db, sqlite } = store()
  t.after(() => sqlite.close())
  const { frame } = cohort()
  const at = end + 100
  const read = async (time = at) => (await load(db, [frame.stream], time, validRankings))[0]
  assert.equal((await read()).status, 'PENDING')
  const [d1, d2] = await Promise.all([
    publish(db, frame, validRankings, at),
    publish(db, frame, validRankings, at),
  ])
  assert.equal(d1, d2)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM pnl_publications').get()?.n, 1)
  const first = await read()
  assert.ok(await validateWire(first, frame.stream, at, validRankings))
  assert.ok(!(await validateWire(first, 'board/week', at, validRankings)))
  const partial = structuredClone(frame)
  partial.body.completed--
  await assert.rejects(publish(db, partial, validRankings, at), /INVALID/)
  const wrong = structuredClone(frame)
  wrong.body.results[0].trading = '120'
  assert.equal(validRankings(wrong), false)
  assert.deepEqual(await read(), first)
  assert.deepEqual(await read(frame.expires), { status: 'STALE', cutoff: end })
  const second = { ...frame, generation: at + 1 }
  await publish(db, second, validRankings, at + 1)
  await assert.rejects(publish(db, { ...frame, generation: at - 1 }, validRankings, at + 1))
  sqlite.prepare("UPDATE pnl_publications SET payload='{}' WHERE generation=?").run(at + 1)
  assert.equal((await read(at + 2)).status, 'INVALID')
  await publish(db, { ...frame, generation: at + 2 }, validRankings, at + 2)
  await revoke(db, frame.stream, at + 2, at + 3)
  assert.equal((await read(at + 3)).status, 'INVALID')
})
test('GET-only projections never touch upstream, accept reported grades, leak evidence, or need an authenticated cookie', async (t) => {
  const { db, sqlite } = store()
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('no public read expected')
  })
  t.mock.method(Date, 'now', () => 1000 * (end + 110))
  const { frame } = cohort()
  await publish(db, frame, validRankings, end + 110)
  const call = (query = '', options: RequestInit = {}) =>
    discover(
      new Request('http://localhost/api/v4/discover/?action=verification' + query, {
        headers: { 'X-OddsFlock': 'discover', cookie: 'not-needed=1' },
        ...options,
      }),
      { db },
    )
  const response = await call()
  assert.equal(response.status, 200)
  const list = (await response.json()) as Verification[]
  assert.equal(list.length, 4)
  assert.equal(list[0].status, 'VERIFIED')
  assert.equal(list[1].status, 'PENDING')
  assert.ok(!JSON.stringify(list).includes('fixture-known'))
  for (const attack of [
    call('&status=VERIFIED'),
    call('&address=' + addr(1)),
    call('&action=verification'),
    call('', { method: 'POST' }),
    call('', { headers: { 'X-OddsFlock': 'discover', Origin: 'https://other.invalid' } }),
    call('', { headers: { 'X-OddsFlock': 'discover', Authorization: 'Bearer local' } }),
  ])
    assert.equal((await attack).status, 403)
  sqlite.close()
  const offline = (await (await call()).json()) as Verification[]
  assert.ok(offline.every((v) => v.status === 'INCOMPLETE'))
})

test('per-operation indexes preserve FIFO disposals, flat ties, limits, inventory and separate public cost', async (t) => {
  const { account, id, str } = await import('./reconciliation-fixture')
  const { buildOperations, validOperations } = await import('@/features/reconciliation/operations')
  const x = account({ pUSD: 1000 })
  x.entry('BUY', { pUSD: -501, 1: 1000 }, { fee: str(1) })
  for (let i = 0; i < 255; i++)
    x.entry('SELL', { 1: -2, pUSD: i % 2 ? '0.9' : '0.4' }, { fee: str('0.1') })
  x.mark('1', '0.5')
  const report = x.report()
  const audit = id(9).slice(2),
    frame = buildOperations(report, audit, end + 101)
  const { body } = frame
  assert.equal(body.total, 256)
  assert.equal(body.closed, 255)
  assert.equal(body.index.latest.length, 100)
  assert.equal(body.index.latest[0], 255)
  assert.equal(body.index.earliest[0], 0)
  assert.equal(body.index.gain[0], 254)
  assert.equal(body.index.loss[0], 255)
  const sell = body.rows.find((r) => r.sequence === 254)!
  assert.equal(sell.basis, str(1))
  assert.equal(sell.realized, str('-0.1'))
  assert.equal(body.rows.find((r) => r.sequence === 0)?.realized, null)
  const corrupt = structuredClone(frame)
  corrupt.body.index.latest.reverse()
  assert.equal(validOperations(corrupt), false)
  const { db, sqlite } = store()
  t.after(() => sqlite.close())
  t.mock.method(Date, 'now', () => 1000 * (end + 110))
  await publish(db, frame, validOperations, end + 110)
  const api = (query: string) =>
    discover(
      new Request('http://localhost/api/v4/discover/?action=operations&audit=' + query, {
        headers: { 'X-OddsFlock': 'discover' },
      }),
      { db },
    )
  const read = await (await api(audit)).json()
  assert.equal(await validateWire(read, frame.stream, end + 110, validOperations), true)
  assert.equal((await api(audit + '&rank=1')).status, 403)
  assert.equal((await api('bad')).status, 403)
  assert.equal((await (await api(id(7).slice(2))).json()).status, 'PENDING')
})

test('conditional bounds and explicit estimates remain outside both leaderboards and permit no fabricated rank', async () => {
  const { account } = await import('./reconciliation-fixture')
  const { roster, candidates } = cohort()
  for (const i of [4, 5]) {
    const x = account({ pUSD: 100 }, {}, roster[i])
    x.entry('BUY', { 1: 100, pUSD: -50 })
    if (i === 4)
      x.a.marks = [
        { token: '1', bound: { at: end, low: '0', high: '1000000', evidence: 'fixture-contract' } },
      ]
    else
      x.a.marks = [
        {
          token: '1',
          estimate: {
            at: end,
            price: '800000',
            low: '700000',
            high: '900000',
            source: 'fixture',
            method: 'quote',
            assumption: 'unchanged',
            evidence: 'fixture-indication',
          },
        },
      ]
    candidates[i].report = x.report()
  }
  const f = buildRankings('day', begin, end, end + 100, roster, candidates)
  assert.deepEqual(
    f.body.unranked.map((r) => [r.wallet, r.status]),
    [
      [roster[4], 'BOUNDED'],
      [roster[5], 'ESTIMATED'],
    ],
  )
  assert.equal(f.body.amount.length, 4)
  assert.equal(f.body.rate.length, 3)
  for (const r of f.body.unranked) assert.ok(!f.body.results.some((item) => item.address === r.wallet))
  assert.ok(validRankings(f))
  f.body.unranked[0].wallet = f.body.results[0].address
  assert.ok(!validRankings(f))
})

test('rebuilding the public projection detects a forged staged name even after rehashing', async (t) => {
  const db = new Archive(':memory:')
  const target = store()
  t.after(() => {
    db.close()
    target.sqlite.close()
  })
  const { bundle, findings } = fixture(db)
  recordReview(
    db,
    bundle,
    findings,
    'Separate synthetic projection stores for an integrity test.',
    end + 4,
  )
  const { id } = assess(db, bundle, end + 5)
  const staged = await stageTape(db, id, end + 6)
  const row = db.sql.prepare('SELECT payload FROM staged WHERE stream=?').get(staged.stream)!
  const frame = JSON.parse(String(row.payload))
  frame.body.rows[0].title = 'Forged'
  assert(validTape(frame))
  const forged = JSON.stringify(frame)
  db.sql
    .prepare('UPDATE staged SET payload=?,digest=? WHERE stream=?')
    .run(forged, digest(forged), staged.stream)
  await assert.rejects(
    relay(db, target.db, staged.stream, () => end + 8),
    /STALE_GENERATION|REPLAY_CHANGED/,
  )
  assert.equal(target.sqlite.prepare('SELECT count(*) AS n FROM pnl_publications').get()?.n, 0)
})
test('a source revocation during a cross-database write leaves no live signal', async (t) => {
  const db = new Archive(':memory:')
  const target = store()
  t.after(() => {
    db.close()
    target.sqlite.close()
  })
  const { bundle, findings } = fixture(db)
  recordReview(db, bundle, findings, 'Local source invalidation while writing the projection.', end + 4)
  const { id } = assess(db, bundle, end + 5)
  const staged = await stageTape(db, id, end + 6)
  const proxy: Database = {
    ...target.db,
    prepare(sql) {
      const statement = target.db.prepare(sql)
      if (sql.startsWith('INSERT INTO pnl_publications')) {
        const write = statement.all.bind(statement)
        statement.all = async <T>() => {
          const result = await write<T>()
          db.sql.prepare('UPDATE assessments SET revoked=? WHERE id=?').run(end + 8, id)
          return result
        }
      }
      return statement
    },
  }
  await assert.rejects(
    relay(db, proxy, staged.stream, () => end + 8),
    /RELAY_CHANGED/,
  )
  assert.equal((await load(target.db, [staged.stream], end + 9, validTape))[0].status, 'INVALID')
  assert.equal((await relay(db, target.db, staged.stream, () => end + 9)).status, 'INVALID')
})
