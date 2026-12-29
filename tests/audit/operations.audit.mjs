import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { backup, DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, openStore } from '../../scripts/vps.mjs'
import { tick } from '../../src/features/portfolio/account-api.ts'
import { scan } from '../../src/features/copy-trading/execution.ts'
import { account, activity, depth, hash, intercept, lot, page, strategy, target } from './fixtures.mjs'
import { key } from '../../src/types/model.ts'

const origin = 'https://oddsflock.invalid'
function store(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  return db
}
function seed(db, a, id = 1) {
  return db
    .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,1,?,1)')
    .bind('test-' + id, 'tag-' + id, JSON.stringify(a))
    .all()
}
function held(n = 1) {
  const p = strategy(7)
  p.paused = true // The risk engine must keep valuing positions while new buys are paused.
  const a = account(p)
  for (let i = 1; i <= n; i++) {
    a.lots.push(lot(p, String(i), 2))
    a.cash -= 1e6
  }
  return a
}

test('S1: 30 virtual days of hourly clock pulses for 100 due accounts with open positions', async (t) => {
  const db = store(t)
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  let reads = 0
  intercept(t, () => {
    reads++
    return [depth()]
  })
  const a = held()
  for (let n = 1; n <= 100; n++) await seed(db, a, n)
  let unvisited = 0
  for (let i = 0; i < 30 * 24; i++) {
    await tick(db)
    if (i === 0)
      unvisited = (await db.prepare('SELECT COUNT(*) AS n FROM paper_accounts WHERE revision=0').first())
        .n
    clock += 3600000
  }
  const counts = await db
    .prepare(
      'SELECT min(revision) AS low, max(revision) AS high, sum(failures) AS failures, sum(lease) AS leases FROM paper_accounts',
    )
    .first()
  console.log('S1 virtual days', { reads, unvisitedAfterFirstPulse: unvisited, ...counts })
  assert.equal(unvisited, 0)
  // Each invocation visits all 100 owners but needs one book for the shared asset.
  assert.equal(reads, 720)
  assert.deepEqual([counts.low, counts.high, counts.failures, counts.leases], [720, 720, 0, 0])
  assert.equal((await db.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok')
})

test('S2: clock should expose a failed batch when every account scan fails', async (t) => {
  const db = store(t)
  await seed(db, held())
  const { default: worker } = await import('../../dist/server/index.js')
  const warning = t.mock.method(console, 'warn', () => {})
  const failure = t.mock.method(console, 'error', () => {})
  intercept(t, () => [{ ...depth(), bids: [{ price: 'unavailable', size: '10' }] }])
  const result = await worker.fetch(new Request(origin + '/api/paper-clock/'), { DB: db })
  const row = await db.prepare('SELECT revision,failures,lease,due FROM paper_accounts').first()
  assert.equal(row.failures, 1)
  assert.equal(row.revision, 0)
  assert.equal(row.lease, 0)
  assert.ok(
    !result.ok || warning.mock.callCount() > 0 || failure.mock.callCount() > 0,
    'Clock returned HTTP ' + result.status + ' despite 1/1 failed scans',
  )
})

test('S3: slow multi-batch order books must not let a second clock re-claim an in-flight account', async (t) => {
  const db = store(t)
  const a = held(325)
  await seed(db, a)
  let clock = Date.now()
  const start = clock
  t.mock.method(Date, 'now', () => clock)
  let reads = 0
  intercept(t, async (_, init) => {
    ++reads
    clock += 7500 // Below the per-call timeout. No wall-clock sleep.
    if (reads === 13) await tick(db)
    return JSON.parse(init.body).map((b) => depth(b.token_id))
  })
  await tick(db)
  const row = await db.prepare('SELECT revision, failures, lease FROM paper_accounts').first()
  console.log('S3', { virtualSeconds: (clock - start) / 1000, reads, ...row })
  assert.equal(row.revision, 1)
  assert.equal(reads, 13, 'A second scan started after expiry of the original 90s lease')
})

test('S4: a dense but fully paginated account must be able to save a checkpoint', async (t) => {
  const db = store(t)
  const at = Math.floor(Date.now() / 1000)
  const a = account(...Array.from({ length: 20 }, (_, i) => strategy(200 + i, at - 150)))
  await seed(db, a)
  let pages = 0
  const asset = '7'.repeat(76)
  intercept(t, (url) => {
    if (url.pathname === '/v2/activity') {
      const p = Number(url.searchParams.get('cursor') || 0)
      const who = url.searchParams.get('user')
      pages++
      return page(
        Array.from({ length: 100 }, (_, i) => ({
          ...activity(who, at - 1 - p),
          transaction_hash: hash(1000 + p * 100 + i),
          token_id: asset,
        })),
        p === 4 ? null : String(p + 1),
      )
    }
    if (url.hostname === 'clob.polymarket.com') return [depth(asset)]
  })
  await tick(db)
  const row = await db
    .prepare('SELECT revision,failures,length(portfolio) AS size FROM paper_accounts')
    .first()
  const history = (await db.prepare('SELECT count(*) AS n FROM paper_history').first()).n
  assert.equal(pages, 100)
  await scan(a)
  const attemptedBytes = Buffer.byteLength(JSON.stringify(a))
  console.log('S4', { history, attemptedBytes, ...row })
  assert.equal(row.revision, 1, '20 sources × 5 pages × 100 fills: no checkpoint was committed')
})

test('S7: a fresh HTTP flag must not make the preheater accept a previous-hour wallet cutoff', async (t) => {
  const end = Math.floor(Date.now() / 3600000) * 3600
  t.mock.method(Date, 'now', () => (end + 350) * 1000)
  const old = process.exitCode
  const log = t.mock.method(console, 'log', () => {})
  let calls = 0
  let previous = true
  intercept(t, (url) => {
    calls++
    assert.equal(url.origin, origin)
    const source = url.searchParams.get('source')
    const window = url.searchParams.get('window')
    const board = url.searchParams.get('action') === 'board'
    const sample = { ...target(5), source, rank: 1, roiRank: 1, pnl: 1, roi: 0.1, cost: 10, trend: [1] }
    const wallet = source === 'wallet'
    const at = wallet && previous ? end - 3000 : end + 300
    const step = window === 'all' ? 86400 : 3600
    const cutoff = wallet ? Math.floor(at / step) * step : at
    if (wallet && board)
      sample.proof = {
        cutoff,
        start: window === 'all' ? 0 : cutoff - 86400 * { day: 1, week: 7, month: 30 }[window],
        closingMicro: 1e6,
        openingMicro: 0,
        buyMicro: 10e6,
        buyCount: 1,
        verifiedPages: 1,
        pages: [{ count: 1, amount: 10e6, digest: 'a'.repeat(64) }],
      }
    const body = {
      rows: [sample],
      ...(wallet && {
        profitRows: [
          {
            ...target(5),
            rank: 1,
            pnl: 1,
            cost: null,
            roi: null,
            trend: [],
            count: null,
            accuracy: null,
          },
        ],
      }),
      at,
      cutoff,
      source,
      window,
      total: 1,
      sample: 1,
      excluded: {},
      formula: wallet ? 'buys-v1' : 'olas-v1',
    }
    const snapshot = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    return Response.json(
      board
        ? { ...body, snapshot, stale: false, refreshing: false }
        : { rows: [], at: end + 300, stale: false },
      { headers: { 'x-cache-status': 'fresh' } },
    )
  })
  let status
  try {
    process.exitCode = 0
    await import('../../scripts/refresh-discovery.mjs')
    status = process.exitCode
    assert.equal(calls, 9)
    calls = 0
    previous = false
    process.exitCode = 0
    await import('../../scripts/refresh-discovery.mjs?fresh')
    assert.equal(process.exitCode, 0)
    assert.equal(calls, 10)
  } finally {
    process.exitCode = old
    log.mock.restore()
  }
  assert.ok(calls >= 8)
  assert.notEqual(status, 0, 'Four previous-hour wallet snapshots yielded exit code 0')
})

test('S5: VPS exposes the configured alert pass to the Worker for the enabled feature', async (t) => {
  const old = process.env.ODDSFLOCK_ALERT_CODES
  const code = randomBytes(32).toString('hex')
  process.env.ODDSFLOCK_ALERT_CODES = code
  t.after(() => {
    if (old === undefined) delete process.env.ODDSFLOCK_ALERT_CODES
    else process.env.ODDSFLOCK_ALERT_CODES = old
  })
  const { dispatch, server } = await createApp({ origin, filename: ':memory:' })
  t.after(() => server.close())
  const response = await dispatch(
    new Request(origin + '/api/v4/discover/?source=wallet&action=plans', {
      headers: { 'X-OddsFlock': 'discover' },
    }),
  )
  assert.equal(response.status, 200)
  assert.equal((await response.json()).alerts, true)
  const access = (handler, pass) =>
    handler(
      new Request(origin + '/api/v4/discover/?source=wallet&action=access', {
        headers: { 'X-OddsFlock': 'discover', Authorization: 'Bearer ' + pass },
      }),
    )
  assert.equal((await access(dispatch, code)).status, 200)
  assert.equal((await access(dispatch, 'x'.repeat(64))).status, 403)
  delete process.env.ODDSFLOCK_ALERT_CODES
  const restarted = await createApp({ origin, filename: ':memory:' })
  t.after(() => restarted.server.close())
  assert.equal((await access(restarted.dispatch, code)).status, 403)
})

test('S6: online SQLite backup with WAL, restore into isolation and invalidate old sessions and OTPs', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'oddsflock-backup-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const from = join(folder, 'source.sqlite')
  const to = join(folder, 'restored.sqlite')
  const db = openStore(from)
  const a = held(3)
  const owner = 'test-1'
  const line = JSON.stringify([{ action: 'test', amount: 1e6 }])
  try {
    await seed(db, a)
    await db
      .prepare('INSERT INTO paper_favorites VALUES(?,?,?,1)')
      .bind(owner, key(target(1)), JSON.stringify(target(1)))
      .all()
    await db
      .prepare('INSERT INTO paper_history(owner,recorded,entries) VALUES(?,1,?)')
      .bind(owner, line)
      .all()
    await db
      .prepare("INSERT INTO paper_sessions VALUES('example',?,?,'test',9999999999)")
      .bind(owner, origin)
      .all()
    await db
      .prepare("INSERT INTO paper_verification VALUES('synthetic','tag','test','test',1,2,0,0,1)")
      .all()
    const source = new DatabaseSync(from, { readOnly: true })
    try {
      assert.equal(source.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      await backup(source, to)
    } finally {
      source.close()
    }
    await db.prepare('UPDATE paper_accounts SET revision=revision+1').all()
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM paper_sessions').first()).n, 1)
  } finally {
    db.close()
  }
  const copy = openStore(to)
  try {
    await copy.batch([
      copy.prepare('DELETE FROM paper_sessions'),
      copy.prepare('DELETE FROM paper_verification'),
      copy.prepare('UPDATE paper_accounts SET lease=0'),
    ])
    assert.equal((await copy.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok')
    assert.equal((await copy.prepare('PRAGMA foreign_key_check').all()).results.length, 0)
    const restored = await copy.prepare('SELECT revision, portfolio FROM paper_accounts').first()
    assert.deepEqual(JSON.parse(restored.portfolio), a)
    assert.equal(restored.revision, 0)
    assert.equal((await copy.prepare('SELECT entries FROM paper_history').first()).entries, line)
    assert.equal(
      (await copy.prepare('SELECT target FROM paper_favorites').first()).target,
      key(target(1)),
    )
    for (const table of ['paper_sessions', 'paper_verification'])
      assert.equal((await copy.prepare('SELECT COUNT(*) AS n FROM ' + table).first()).n, 0)
  } finally {
    copy.close()
  }
})
