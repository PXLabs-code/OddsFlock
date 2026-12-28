import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { openStore } from '../../scripts/vps.mjs'
import { passed, reconcile } from '../../scripts/reconcile-paper.mjs'
import { applyScan } from '../../src/features/copy-trading/engine.ts'
import { account, fill, strategy, historyFeed, depth, intercept } from './fixtures.mjs'
import { tick } from '../../src/features/portfolio/account-api.ts'

test('A15: independent read-only reconciliation detects duplicate events, corrupt balances, incomplete histories and lot mismatches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-audit-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'snapshot.sqlite')
  const db = openStore(file)
  const p = strategy(241)
  const a = account(p)
  const quote = () =>
    new Map([
      [
        '1',
        { asks: [{ price: 500000, size: 100e6 }], bids: [{ price: 400000, size: 150e6 }], payout: null },
      ],
    ])
  const entries = [
    ...applyScan(a, [{ plan: p, fill: fill(10) }], quote(), 15),
    ...applyScan(a, [{ plan: p, fill: fill(20, 'SELL'), before: 40e6 }], quote(), 25),
  ]
  const add = async (n, state, history) => {
    const owner = 'private-test-' + n
    await db
      .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES(?,?,1,?)')
      .bind(owner, 'private-tag-' + n, JSON.stringify(state))
      .all()
    for (const line of history)
      await db
        .prepare('INSERT INTO paper_history(owner,recorded,entries) VALUES(?,?,?)')
        .bind(owner, line.at, JSON.stringify([line]))
        .all()
  }
  const dump = async () =>
    await db.batch(
      ['paper_accounts', 'paper_history'].map((table) =>
        db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid'),
      ),
    )
  try {
    await add(1, a, entries)
    const original = await dump()
    const clean = reconcile(file)
    assert.ok(passed(clean))
    assert.equal(clean.lines, 2)
    const cli = execFileSync(process.execPath, ['scripts/reconcile-paper.mjs', '--read-only', file], {
      encoding: 'utf8',
    })
    assert.deepEqual(JSON.parse(cli), clean)
    assert.deepEqual(await dump(), original)
    await add(2, { ...a, cash: a.cash + 1 }, entries)
    await add(3, a, [entries[0], { ...entries[1], sourceId: entries[0].sourceId }])
    await add(
      4,
      a,
      entries.map((x) => ({ ...x, asset: undefined, sourceId: undefined })),
    )
    await add(5, a, [entries[0]])
    await add(6, { ...a, lots: [{ ...a.lots[0], shares: a.lots[0].shares + 1 }] }, entries)
    await add(7, { ...a, cash: 0.5 }, entries)
    await add(8, a, [entries[0], { ...entries[1], eligibleShares: 20e6 }])
    await add(9, { ...a, lots: [{ ...a.lots[0], recentBuys: { 10: 30e6 } }] }, entries)
    const before = await dump()
    const checked = reconcile(file)
    assert.equal(passed(checked), false)
    assert.equal(checked.accounts, 9)
    assert.equal(checked.duplicateSource, 1)
    assert.equal(checked.unbalanced, 1)
    assert.equal(checked.invalid, 2)
    assert.equal(checked.historyMismatch, 4)
    assert.equal(checked.legacy, 1)
    assert.equal(JSON.stringify(checked).includes('private-'), false)
    assert.deepEqual(await dump(), before)
  } finally {
    db.close()
  }
})

test('A17: failure in the second history chunk rolls back every line, then all 340 reconcile exactly after retry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-chunk-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'backup.sqlite')
  const db = openStore(file)
  t.after(() => db.close())
  const at = Math.floor(Date.now() / 1000) - 5
  const p = strategy(251, at - 36000)
  p.rules.value = 1
  const a = account(p)
  const original = JSON.stringify(a)
  intercept(t, (url) => (url.host === 'clob.polymarket.com' ? [depth()] : historyFeed(url, at)))
  await db
    .prepare(
      "INSERT INTO paper_accounts(owner,email_tag,created,due,portfolio) VALUES('test','tag',1,1,?)",
    )
    .bind(original)
    .all()
  await db
    .prepare(
      "CREATE TEMP TRIGGER fail_second BEFORE INSERT ON paper_history WHEN (SELECT count(*) FROM paper_history)=1 BEGIN SELECT RAISE(ABORT,'second chunk'); END",
    )
    .all()
  await tick(db)
  const snapshot = await db
    .prepare('SELECT portfolio,revision,failures,lease FROM paper_accounts')
    .first()
  assert.deepEqual({ ...snapshot }, { portfolio: original, revision: 0, failures: 1, lease: 0 })
  assert.equal(reconcile(file).lines, 0)
  await db.prepare('DROP TRIGGER fail_second').all()
  for (let n = 0; n < 2; n++) {
    await db.prepare('UPDATE paper_accounts SET due=1').all()
    await tick(db)
    const report = reconcile(file)
    assert.equal(report.lines, 340)
    assert.equal(passed(report), true)
    const latest = JSON.parse(
      (await db.prepare('SELECT portfolio FROM paper_accounts').first()).portfolio,
    )
    assert.deepEqual([latest.cash, latest.lots[0].cost, latest.lots[0].shares], [660e6, 340e6, 680e6])
  }
})
