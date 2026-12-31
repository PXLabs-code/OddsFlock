import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Archive } from '../../scripts/reconciliation/archive'
import { join } from 'node:path'
import { test } from 'node:test'
import { read } from '../../scripts/mac/files'
import { duration } from '../../scripts/mac/observation'
import { connect, latest, maintain, prepare, run, safeReason } from '../../scripts/mac/runner'
import { addr, id } from './reconciliation-fixture'

test('local run persists credentials-free ledgers, resumes the same window, archives and freezes once', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mac-follow-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const targets = Array.from({ length: 10 }, (_, i) => addr(i + 1))
  let now = 1_800_000_000_000
  let boot = true
  let free = 512
  let clock = new AbortController()
  const real = fs.statfsSync(root)
  // Exercise the disk guard without depending on free space on the CI host.
  const space = t.mock.method(fs, 'statfsSync', () => ({ ...real, bavail: free, bsize: 1048576 }))
  syncBuiltinESMExports()
  t.after(() => {
    space.mock.restore()
    syncBuiltinESMExports()
  })
  t.mock.method(Date, 'now', () => now)
  t.mock.method(console, 'warn', () => {})
  t.mock.method(console, 'log', (line: string) => {
    if (JSON.parse(line).state === 'RUNNING') {
      boot = false
      now += 25000
    }
  })
  const forbidden: unknown[] = []
  const reads: string[] = []
  const events = { open: false }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    try {
      assert.equal(init.credentials, 'omit')
      const u = new URL(url)
      reads.push(u.pathname)
      if (u.pathname === '/books') {
        assert.equal(u.origin, 'https://clob.polymarket.com')
        const tokens = JSON.parse(String(init.body)) as { token_id: string }[]
        return Response.json(
          tokens.map(({ token_id }) => ({
            asset_id: token_id,
            market: id(Number(token_id)),
            timestamp: String(now),
            bids: [{ price: '0.40', size: '1000' }],
            asks: [{ price: '0.50', size: '1000' }],
          })),
        )
      }
      assert.equal(u.origin, 'https://data-api.polymarket.com')
      assert.equal(u.pathname, '/v2/activity')
      const wallet = u.searchParams.get('user')!
      assert(targets.includes(wallet))
      const index = targets.indexOf(wallet) + 1
      if (!boot) clock.abort()
      const data =
        boot || (events.open && index === 1)
          ? [
              {
                type: 'TRADE',
                proxy_wallet: wallet,
                token_id: String(index),
                condition_id: id(index),
                transaction_hash: id(500 + index),
                timestamp: now / 1000 - 10,
                size: 20,
                price: 0.5,
                usdc_size: 10,
                side: 'BUY',
              },
            ]
          : []
      return Response.json({ data, pagination: { next_cursor: null, has_more: false } })
    } catch (e) {
      forbidden.push(e)
      throw e
    }
  })
  const plan = await prepare(root, targets)
  assert.equal(plan.accounts, 0)
  assert.equal(existsSync(join(root, 'cohort.sqlite')), false)
  const native = globalThis.setTimeout
  const timer = t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    if (ms !== 60000) return native(callback, ms)
    now += ms
    queueMicrotask(callback)
  })
  events.open = true
  const first = await run(root, clock.signal)
  timer.mock.restore()
  assert.equal(first.state, 'PAUSED')
  assert.equal(first.ends, first.started + duration)
  assert.equal(first.claims, 100)
  assert.equal(first.scanned, 100)
  assert.equal(first.pending, 0)
  assert.equal(first.channels[0].n, 10)
  assert.equal(first.channels[0].unique, 1)
  assert.equal(first.channels[1].n, 0)
  assert.equal(first.virtualUSD.realized, 0)
  assert.equal(first.virtualUSD.equity, 99950)
  const db = connect(root, targets, true)
  try {
    for (const table of ['paper_sessions', 'paper_passwords', 'paper_password_grants', 'paper_history'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM paper_test_events').get()?.n, 400)
  } finally {
    db.close()
  }
  const integrity = maintain(root, 'verify')
  assert('integrity' in integrity && integrity.integrity === 'OK')
  assert.equal(integrity.events, 200)
  assert.equal(integrity.history, 10)
  assert.equal(integrity.files, 1)
  assert.deepEqual(latest(root), first)
  await assert.rejects(prepare(root, targets), /MAC_EXISTS/)
  assert.throws(() => connect(root, targets.toReversed()), /MAC_TARGET_MISMATCH/)
  const prior = reads.length
  now += 3600000
  free = 511
  await assert.rejects(run(root, new AbortController().signal), /MAC_LOW_DISK/)
  assert.equal(reads.length, prior)
  free = 512
  events.open = false
  clock = new AbortController()
  const next = await run(root, clock.signal)
  assert.equal(next.started, first.started)
  assert.equal(next.ends, first.ends)
  assert.equal(next.claims, 200)
  assert(next.missed >= 720)
  assert.equal(next.channels[0].n, 10)
  // Explicitly commissioned, empty independent archive: a publication read
  // must fail closed, while the other wallet continues advancing normally.
  const view = connect(root, targets, true)
  const scope = String(view.prepare('SELECT run FROM paper_test_accounts LIMIT 1').get()?.run)
  view.close()
  const evidence = join(root, 'evidence.sqlite')
  const journalPath = join(root, 'checkpoints.sqlite')
  for (const f of [evidence, journalPath]) fs.closeSync(fs.openSync(f, 'wx', 0o600))
  new Archive(evidence).close()
  const source = new Archive(evidence, { readOnly: true })
  const journal = new DatabaseSync(journalPath)
  try {
    clock = new AbortController()
    now += 120000
    const waiting = await run(root, clock.signal, undefined, {
      archive: source,
      journal,
      scope,
      initialize: true,
    })
    assert.equal(waiting.scanned, 300)
    assert.equal(waiting.channels[1].n, 0)
    const audit = connect(root, targets, true)
    try {
      assert.equal(audit.prepare('SELECT status FROM mac_order_checks').get()?.status, 'WAITING')
      const stats = JSON.parse(String(audit.prepare('SELECT metrics FROM mac_run').get()?.metrics))
      assert.equal(stats.plans[1].reasons.ORDERS_INCOMPLETE, 1)
      assert.equal(stats.plans[0].advanced, 3)
    } finally {
      audit.close()
    }
    await assert.rejects(run(root, new AbortController().signal), /MAC_ORDER_BINDING_REQUIRED/)
  } finally {
    source.close()
    journal.close()
  }
  const endReads = reads.length
  const end = maintain(root, 'stop')
  assert('state' in end && end.state === 'STOPPED')
  assert.equal(end.due, 0)
  now += 86400000
  assert.equal((await run(root, new AbortController().signal)).asOf, end.asOf)
  assert.equal(latest(root).state, 'STOPPED')
  const after = maintain(root, 'verify')
  assert('integrity' in after && after.integrity === 'OK')
  assert.equal(after.events, 600)
  assert.equal(reads.length, endReads)
  const archive = read(join(root, 'reports'), 'summary.json')
  assert(!archive.includes('@') && !archive.includes('test:') && !archive.includes('password'))
  assert.deepEqual(forbidden, [])
})

test('diagnostics never include a native error string', () => {
  assert.equal(safeReason(Error('MAC_ENROLL_password-login_403')), 'MAC_ENROLL_password-login_403')
  assert.equal(safeReason(Error('MAC_LOCAL /Users/private')), 'MAC_LOCAL_ERROR')
  assert.equal(safeReason('password not a code'), 'MAC_LOCAL_ERROR')
})
