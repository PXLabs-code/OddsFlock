// Run in isolated QA with the built migrations. A virtual clock exercises a
// whole queue rotation, intermittent publication and a real SQLite restart.
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { account as source, begin, id, proof } from '../unit/reconciliation-fixture.ts'
import { account, depth, strategy, user } from './fixtures.mjs'
import { buildTape, validTape } from '../../src/features/reconciliation/signals.ts'
import { verify } from '../../src/features/reconciliation/verify.ts'
import { publish, revoke } from '../../src/features/reconciliation/publications.ts'
import { openStore } from '../../scripts/vps.mjs'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
assert.equal(process.env.WALLET_ORIGIN, 'https://oddsflock.invalid')
const start = Math.max(1900000000, Math.floor(Date.now() / 1000) + 86400)
const owners = 100
const wallet = user(700)
const unit = 1000000
const orders = 40
const interval = 180
let now = start,
  unexpected = 0,
  books = 0
Date.now = () => now * 1000
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  if (url.href === 'https://clob.polymarket.com/books' && init.method === 'POST') {
    books++
    return Response.json([depth()])
  }
  unexpected++
  throw Error('Projection consumers must not use activity fallback')
}
const { tick } = await import('../../src/features/portfolio/account-api.ts')

// Keep immutable source order times and transaction IDs across rolling windows.
// Each source order costs 10 for 100 shares. A follower spends its own 1 for
// 2 shares from its local book. Neither amount nor price can be copied.
function frame() {
  const x = source({ pUSD: 1000 }, {}, wallet)
  const a = x.a
  for (let n = 1; n <= orders && start + n * interval <= now; n++) {
    x.entry('BUY', { pUSD: -10, 1: 100 }, { market: 'Sample' }, n * interval)
  }
  for (const r of a.receipts) r.block.at += start - begin
  for (const row of a.activity) row.at += start - begin
  a.start = now - 86400
  a.end = now
  Object.assign(a.opening.block, { at: a.start, nextAt: a.start + 1 })
  Object.assign(a.closing.block, { at: now, nextAt: now + 1 })
  if (a.activity.length) x.mark('1', '0.4', now)
  const report = verify(a, now, proof)
  assert.equal(report.status, 'VERIFIED', report.reasons.join())
  return buildTape(a, report, id(now).slice(2), now)
}
const dir = mkdtempSync(join(tmpdir(), 'odds-rotation-'))
const filename = join(dir, 'paper.sqlite')
let db
try {
  db = openStore(filename)
  for (let n = 1; n <= owners; n++) {
    const plan = strategy(700, start)
    plan.signalVersion = 'orders-v1'
    plan.rules.value = 1
    await db
      .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
      .bind('owner' + n, 'synthetic-' + n, start, JSON.stringify(account(plan)), start + 60)
      .all()
  }
  const state = async () =>
    (await db.prepare('SELECT owner,revision,lease,failures,portfolio FROM paper_accounts').all()).results
  let checkpoints = 0,
    warnings = 0,
    peakLag = 0,
    commits = 0,
    restarts = 0
  const last = new Map()
  for (let minute = 1; minute <= 130; minute++) {
    now = start + minute * 60
    // At 32 and 33 the last available frame is expired. A live but revoked
    // generation must not fall through to a still-current previous frame.
    if (minute < 31 || minute > 33) {
      const f = frame()
      await publish(db, f, validTape, now)
      if (minute === 81) await revoke(db, f.stream, f.generation, now)
    }
    if (minute === 34 || minute === 82) {
      db.close()
      db = openStore(filename)
      restarts++
    }
    if (minute === 55 || minute === 110) await Promise.all([tick(db), tick(db)])
    else await tick(db)
    const rows = await state()
    assert.equal(rows.length, owners)
    for (const row of rows) {
      const a = JSON.parse(row.portfolio),
        plan = a.plans[0]
      const old = last.get(row.owner) ?? { revision: 0, checked: start }
      const count = Math.min(orders, Math.floor((plan.checked - start) / interval))
      assert.equal(row.lease + row.failures, 0)
      assert.equal(plan.signalVersion, 'orders-v1')
      assert.ok(plan.checked >= old.checked && plan.checked <= now)
      assert.ok(row.revision === old.revision || row.revision === old.revision + 1)
      if (row.revision > old.revision) {
        commits++
        if ([32, 33, 81].includes(minute)) {
          assert.ok(plan.warning)
          assert.equal(plan.checked, old.checked)
          warnings++
        } else assert.equal(plan.warning, undefined)
      }
      assert.equal(a.cash, (1000 - count) * unit)
      assert.equal(a.realized, 0)
      assert.equal(a.lots.length, count ? 1 : 0)
      assert.equal(a.lots[0]?.shares ?? 0, 2 * count * unit)
      assert.equal(a.lots[0]?.cost ?? 0, count * unit)
      peakLag = Math.max(peakLag, now - plan.checked)
      last.set(row.owner, { revision: row.revision, checked: plan.checked })
      checkpoints++
    }
  }
  const history = (await db.prepare('SELECT owner,entries FROM paper_history').all()).results
  const all = new Map()
  for (const row of history) {
    const lines = all.get(row.owner) ?? []
    lines.push(...JSON.parse(row.entries))
    all.set(row.owner, lines)
  }
  assert.equal(all.size, owners)
  for (const lines of all.values()) {
    assert.equal(lines.length, orders)
    assert.ok(lines.every((line) => line.action === '跟随买入' && line.amount === unit))
  }
  assert.equal(unexpected, 0)
  assert.equal(warnings, 30)
  assert.equal(commits, 1320)
  assert.equal((await db.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok')
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
  console.log(
    JSON.stringify({
      synthetic: true,
      signal: 'orders-v1',
      owners,
      sourceOrders: orders,
      virtualMinutes: 130,
      concurrentTicks: 2,
      restarts,
      checkpoints,
      commits,
      warnings,
      peakLag,
      books,
      unexpected,
      history: owners * orders,
      each: { cash: 960, cost: 40, shares: 80 },
      integrity: 'ok',
    }),
  )
} finally {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
}
