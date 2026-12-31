import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { tick } from '@/features/portfolio/account-api'
import { unit } from '@/types/model'
import { adapter } from '../../scripts/mac/database'
import { enroll } from '../../scripts/mac/enroll'
import {
  activate,
  beginPulse,
  checkRun,
  closePulse,
  duration,
  fresh,
  progress,
  pulse,
  report,
  state,
} from '../../scripts/mac/observation'
import { addr, id } from './reconciliation-fixture'

const targets = Array.from({ length: 10 }, (_, i) => addr(i + 1))
const activity = 'public-activity-v1'
const orders = 'orders-v1'
const ready = { claims: 100, scanned: 100, failed: 0, lost: 0 }

async function fixture(t: TestContext) {
  const db = fresh()
  t.after(() => db.close())
  let ms = 1_800_000_000_000
  t.mock.method(Date, 'now', () => ms)
  const calls = { pages: 0, positions: 0, books: 0 }
  const unexpected: unknown[] = []
  const pagination = { next_cursor: null, has_more: false }
  let started = 0
  // The account service and scheduler are real. Only the external read APIs
  // are fixtures. Also check for swallowed network errors after all scans.
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    try {
      assert(started > 0)
      const url = new URL(input instanceof Request ? input.url : input)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      if (url.href === 'https://clob.polymarket.com/books') {
        assert.equal(init.method, 'POST')
        assert.deepEqual(JSON.parse(String(init.body)), [{ token_id: '1' }])
        calls.books++
        return Response.json([
          {
            asset_id: '1',
            timestamp: ms / 1000,
            asks: [{ price: '0.50', size: '500' }],
            bids: [{ price: '0.40', size: '500' }],
          },
        ])
      }
      assert.equal(url.origin, 'https://data-api.polymarket.com')
      assert.equal(init.method, 'GET')
      const q = url.searchParams
      const wallet = q.get('user')
      assert(wallet && targets.includes(wallet))
      const token = { proxy_wallet: wallet, token_id: '1', condition_id: id(200) }
      if (url.pathname === '/v2/positions') {
        assert.equal(wallet, targets[0])
        assert.equal(q.get('status'), 'OPEN')
        assert.equal(q.get('condition'), id(200))
        calls.positions++
        return Response.json({ data: [{ ...token, status: 'OPEN', current_size: 10 }], pagination })
      }
      assert.equal(url.pathname, '/v2/activity')
      assert.equal(q.get('type'), 'TRADE')
      assert.equal(q.get('end'), String(ms / 1000))
      calls.pages++
      const n = targets.indexOf(wallet)
      const trade = (offset: number, sell = false) => ({
        ...token,
        type: 'TRADE',
        transaction_hash: id(sell ? 500 : 100 + n),
        timestamp: started + offset,
        side: sell ? 'SELL' : 'BUY',
        size: sell ? 10 : 20,
        price: 0.5,
        usdc_size: sell ? 5 : 10,
      })
      const trades = [[trade(124, true), trade(25)], [trade(24)], [trade(144)], [trade(30), trade(30)]]
      const data = (trades[n] ?? []).filter(
        (row) => row.timestamp >= Number(q.get('start')) && row.timestamp <= Number(q.get('end')),
      )
      return Response.json({ data, pagination })
    } catch (error) {
      unexpected.push(error)
      throw error
    }
  })
  t.after(() => assert.deepEqual(unexpected, []))
  t.mock.method(console, 'warn', () => {})

  // Advance only the enrollment peer cooldown. The pooled scheduler keeps
  // its real 5ms refill timer and the normal SQLite adapter.
  const timer = t.mock.method(globalThis, 'setTimeout', (resume: () => void, wait: number) => {
    assert.equal(wait, 60_000)
    ms += wait
    queueMicrotask(resume)
  })
  try {
    await enroll(adapter(db), targets)
  } finally {
    timer.mock.restore()
  }
  const run = activate(db, targets)
  started = run.started
  assert.equal(started, ms / 1000)
  assert.equal(run.ends, started + duration)
  return {
    db,
    calls,
    at: (offset: number) => {
      ms = (started + offset) * 1000
    },
  }
}

test('100 local accounts reconcile unattended fills, blocked scans, rollback and expiry', async (t) => {
  const { db, calls, at } = await fixture(t)
  assert.equal(checkRun(db, targets).state, 'PAUSED')
  await assert.rejects(pulse(db), /MAC_INACTIVE/)
  assert.throws(() => checkRun(db, targets.toReversed()), /MAC_TARGET_MISMATCH/)
  const edit = db.prepare(`UPDATE paper_accounts SET portfolio=json_set(portfolio,?,json(?))
    WHERE owner=(SELECT owner FROM paper_test_accounts WHERE slot=1)`)
  for (const [path, invalid, original] of [
    ['$.plans[0].target.address', targets[2], targets[0]],
    ['$.plans[1].version', 3, 2],
    ['$.plans[0].rules.cap', 40, 50],
    ['$.plans[1].rules.sync', 1, true],
  ] as const) {
    edit.run(path, JSON.stringify(invalid))
    assert.throws(() => checkRun(db, targets), /MAC_ACCOUNT_CONFIG/)
    edit.run(path, JSON.stringify(original))
  }
  state(db, 'RUNNING')
  assert.deepEqual(await pulse(db), { claims: 0, scanned: 0, failed: 0, lost: 0 })
  assert.deepEqual(calls, { pages: 0, positions: 0, books: 0 })

  at(20)
  assert.deepEqual(await pulse(db), ready)
  assert.deepEqual(calls, { pages: 10, positions: 0, books: 0 })
  const idle = report(db, true)
  assert.equal(idle.balances.total.capital, 100_000 * unit)
  assert.equal(idle.plans.length, 200)
  assert(idle.plans.filter((p) => p.feed === activity).every((p) => p.empty === 1 && p.advanced === 1))
  assert(
    idle.plans
      .filter((p) => p.feed === orders)
      .every((p) => p.blocked === 1 && p.reasons.ORDERS_PENDING === 1),
  )
  assert.equal(idle.daily.length, 11)

  // Two source buys reach ten followers each, one exactly on the 60s boundary.
  at(85)
  assert.deepEqual(await pulse(db), ready)
  assert.deepEqual(calls, { pages: 20, positions: 0, books: 1 })
  const bought = report(db)
  assert.equal(bought.balances.total.cash, 99_500 * unit)
  assert.equal(bought.balances.total.profit, -100 * unit)
  assert.equal(bought.balances.total.positions, 20)
  // Moving an open position to the other channel would still conserve the
  // total account balance. The per-plan cost checkpoint must catch it.
  edit.run('$.lots[0].target', JSON.stringify('wallet-' + targets[1]))
  assert.throws(() => report(db), /MAC_CHECKPOINT_COST/)
  edit.run('$.lots[0].target', JSON.stringify('wallet-' + targets[0]))
  assert.equal(bought.maxGap, 65)
  assert.equal(bought.missed, 15)
  const publicTotal = bought.latencies.find((r) => r.wallet === 'ALL' && r.feed === activity)
  assert.deepEqual(publicTotal, {
    wallet: 'ALL',
    feed: activity,
    n: 20,
    unique: 2,
    timely: 10,
    p50: 60,
    p95: 61,
    max: 61,
  })
  assert(bought.latencies.filter((r) => r.feed === orders).every((r) => !r.n && r.p95 === null))
  assert.equal(
    bought.plans.filter((p) => p.reasons.AMBIGUOUS === 1 && p.wallet === targets[3]).length,
    10,
  )
  assert.equal(db.prepare('SELECT count(*) AS n FROM mac_sources WHERE followers=1023').get()?.n, 2)
  at(105)
  assert.deepEqual(await pulse(db), ready)
  assert.equal(db.prepare('SELECT count(*) AS n FROM paper_history').get()?.n, 20)

  // Interrupt between the scheduler commit and the metrics checkpoint. An
  // inconsistent last source must roll back *all* counts for this pulse.
  at(125)
  beginPulse(db)
  await tick(adapter(db), 'paper-clock')
  assert.equal(calls.positions, 1)
  assert.throws(() => report(db), /MAC_OPEN_PULSE/)
  assert.throws(() => state(db, 'PAUSED'), /MAC_OPEN_PULSE/)
  const last = db.prepare('SELECT id,owner,entries FROM paper_history ORDER BY id DESC LIMIT 1').get()!
  const patch = db.prepare('UPDATE paper_history SET entries=? WHERE id=?')
  const lines = JSON.parse(String(last.entries))
  assert.equal(lines[0].action, '跟随卖出')
  const before = progress(db)
  for (const [change, message] of [
    [{ sourceId: 'mismatched' }, 'MAC_LEDGER_EVENT'],
    [{ target: 'wallet-' + addr(999) }, 'MAC_LEDGER_LINE'],
    [{ amount: lines[0].amount + 1 }, 'MAC_LEDGER_SALE'],
    [{ basis: lines[0].basis - 1 }, 'MAC_LEDGER_SALE'],
    [{ cashAfter: lines[0].cashAfter + 1 }, 'MAC_LEDGER_CASH'],
  ] as const) {
    patch.run(JSON.stringify([{ ...lines[0], ...change }]), last.id)
    assert.throws(() => closePulse(db, 'INTERRUPTED'), { message })
    assert.deepEqual(progress(db), before)
    assert.equal(db.prepare('SELECT count(*) AS n FROM mac_sources').get()?.n, 2)
  }
  patch.run(last.entries, last.id)
  const receipt = db
    .prepare(
      `SELECT id,payload FROM paper_test_events
    WHERE owner=? AND kind='SCANNED' ORDER BY id DESC LIMIT 1`,
    )
    .get(last.owner)!
  db.prepare("UPDATE paper_test_events SET payload=json_set(payload,'$.cost',0) WHERE id=?").run(
    receipt.id,
  )
  assert.throws(() => closePulse(db, 'INTERRUPTED'), /MAC_LEDGER_TOTALS/)
  db.prepare('UPDATE paper_test_events SET payload=? WHERE id=?').run(receipt.payload, receipt.id)
  assert.deepEqual(closePulse(db, 'INTERRUPTED'), ready)
  assert.equal(closePulse(db, 'INTERRUPTED'), undefined)
  const sold = report(db, true)
  assert.equal(sold.interrupted, 1)
  assert.equal(sold.pending, 0)
  assert.equal(sold.balances.total.realized, -25 * unit)
  assert.equal(sold.balances.total.unrealized, -75 * unit)
  assert.equal(sold.balances.groups.find((g) => g.wallet === targets[0])?.realized, -25 * unit)
  assert(sold.balances.plans.filter((p) => p.feed === orders).every((p) => p.realized === 0))
  assert.equal(sold.daily.length, 11)
  assert.equal(sold.daily.find((d) => d.wallet === 'ALL')?.fills, 30)

  // Abort one real SCANNED write. Its calculation must not count as a fill
  // until that account's retry actually commits a matching receipt and history.
  db.exec(`CREATE TEMP TRIGGER fail_one BEFORE INSERT ON paper_test_events
    WHEN NEW.kind='SCANNED' AND NEW.owner=(SELECT owner FROM paper_test_accounts WHERE slot=3)
    BEGIN SELECT RAISE(ABORT,'injected'); END`)
  at(145)
  assert.deepEqual(await pulse(db), { ...ready, scanned: 99, failed: 1 })
  db.exec('DROP TRIGGER fail_one')
  const failed = report(db)
  const follower = failed.plans.find((p) => p.slot === 3 && p.feed === activity)!
  assert.equal(follower.buys, 0)
  assert.equal(follower.reasons.SCAN_ERROR, 1)
  assert.equal(failed.latencies.find((r) => r.wallet === targets[2] && r.feed === activity)?.n, 9)
  at(175)
  assert.deepEqual(await pulse(db), ready)
  const recovered = report(db, true)
  const aggregate = recovered.latencies.find((r) => r.wallet === 'ALL' && r.feed === activity)!
  assert.deepEqual([aggregate.n, aggregate.unique, aggregate.timely], [40, 4, 30])
  assert.equal(recovered.scanned, 599)
  assert.equal(recovered.failed, 1)
  assert.equal(recovered.claims, 600)
  assert.equal(recovered.pending, 0)

  // A day without a pulse cannot mint a fresh valuation or new sales.
  at(86400)
  const next = report(db, true)
  assert.equal(next.daily.length, 22)
  assert.equal(next.daily.find((d) => d.day === 2 && d.wallet === 'ALL')?.fills, 40)
  assert.equal(next.balances.total.stale, 30)
  assert.equal(next.balances.total.profit, null)
  const priorCalls = { ...calls }
  at(duration)
  await assert.rejects(pulse(db), /MAC_INACTIVE/)
  state(db, 'RUNNING')
  assert.equal(checkRun(db, targets).state, 'EXPIRED')
  assert.throws(() => state(db, 'RUNNING'), /MAC_FINISHED/)
  assert.equal(report(db).due, 0)
  assert.deepEqual(calls, priorCalls)
})
