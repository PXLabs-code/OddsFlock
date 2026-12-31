// Interrupt only a disposable QA child. Parent verifies actual WAL recovery and retries.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from '../../scripts/vps.mjs'
import { key } from '../../src/types/model.ts'
import { account, activity, depth, page, strategy } from './fixtures.mjs'

const origin = 'https://oddsflock.invalid'
assert.equal(process.argv[2], '--isolated')
assert.equal(JSON.parse(readFileSync('dist/release.json', 'utf8')).origin, origin)
const stopAt = process.argv[3]
const stages = ['claim', 'portfolio', 'history', 'commit']
const epoch = 1800000000
let now = epoch
let pricedAt
Date.now = () => now * 1000
const plan = strategy(903, epoch - 240)
globalThis.fetch = async (input) => {
  const url = new URL(input)
  if (url.hostname === 'clob.polymarket.com') {
    pricedAt = now
    return Response.json([depth()])
  }
  assert.equal(url.hostname, 'data-api.polymarket.com')
  assert.equal(url.pathname, '/v2/activity')
  if (stopAt === 'claim' && now === epoch) process.exit(81)
  const start = Number(url.searchParams.get('start'))
  const end = Number(url.searchParams.get('end'))
  assert.ok(start >= plan.since && start <= end && end <= now)
  const trades = [epoch - 10, epoch - 190].filter((at) => at >= start && at <= end)
  return Response.json(page(trades.map((at) => activity(plan.target.address, at))))
}
const { default: worker } = await import('../../dist/server/index.js')
async function tick(db, at) {
  now = at
  const r = await worker.fetch(new Request(origin + '/api/paper-clock/'), { DB: db })
  assert.equal(r.status, 204)
}
async function read(db, expected) {
  const r = await db.prepare('SELECT portfolio,revision,failures,lease FROM paper_accounts').first()
  const a = JSON.parse(r.portfolio)
  const lines = (await db.prepare('SELECT entries FROM paper_history').all()).results
  const count = lines.flatMap((v) => JSON.parse(v.entries))
  assert.equal(r.failures, 0)
  assert.equal(a.lots.length, 1)
  assert.equal(a.plans[0].warning, undefined)
  assert.equal(a.cash, 1e9 - expected * 25e6)
  assert.equal(a.realized, 0)
  assert.equal(a.lots[0].cost, expected * 25e6)
  assert.equal(a.lots[0].shares, expected * 50e6)
  assert.equal(count.length, expected)
  assert.ok(count.every((v) => v.amount === 25e6 && v.action === '跟随买入'))
  assert.equal((await db.prepare('SELECT target FROM paper_favorites').first()).target, key(plan.target))
  return { revision: r.revision, lease: r.lease, buys: count.length, cash: a.cash / 1e6 }
}
if (stopAt) {
  assert.ok(stages.includes(stopAt))
  const dir = process.argv[4]
  assert.equal(dirname(dir), tmpdir())
  assert.match(basename(dir), /^oddsflock-cut-[a-zA-Z0-9]{6}$/)
  const file = join(dir, 'sample.sqlite')
  assert.ok(!existsSync(file))
  const db = openStore(file)
  await db
    .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
    .bind('sample', 'demo', plan.since, JSON.stringify(account(plan)), plan.since)
    .all()
  await db
    .prepare('INSERT INTO paper_favorites VALUES(?,?,?,?)')
    .bind('sample', key(plan.target), JSON.stringify(plan.target), plan.since)
    .all()
  await tick(db, epoch - 180)
  const first = await read(db, 1)
  assert.equal(first.revision, 1)
  const batch = db.batch.bind(db)
  db.batch = async (statements) => {
    // The lease transaction also has two statements. Only interrupt
    // portfolio/history writes after the second trade has been priced.
    if (pricedAt !== epoch) return batch(statements)
    assert.equal(statements.length, 2)
    if (stopAt === 'portfolio' || stopAt === 'history') {
      const cut = stopAt === 'portfolio' ? 1 : 2
      // Both real writes still use the original SQLite transaction implementation.
      statements.splice(cut, 0, { execute: () => process.exit(81 + cut) })
    }
    const rows = await batch(statements)
    if (stopAt === 'commit') process.exit(84)
    return rows
  }
  await tick(db, epoch)
  assert.fail('Child did not reach the intended interruption')
} else {
  const cases = []
  for (const [i, stage] of stages.entries()) {
    const dir = mkdtempSync(join(tmpdir(), 'oddsflock-cut-'))
    try {
      const file = join(dir, 'sample.sqlite')
      const params = ['--import', 'tsx', fileURLToPath(import.meta.url), '--isolated', stage, dir]
      const child = spawnSync(process.execPath, params, { timeout: 30000, encoding: 'utf8' })
      assert.equal(child.status, 81 + i, child.stderr)
      const walBytes = statSync(file + '-wal').size
      assert.ok(walBytes > 0)
      const db = openStore(file)
      try {
        const committed = stage === 'commit'
        const initial = await read(db, committed ? 2 : 1)
        assert.equal(initial.revision, committed ? 2 : 1)
        assert.equal(initial.lease, committed ? 0 : epoch + 90)
        await tick(db, epoch + 89)
        const before = await read(db, committed ? 2 : 1)
        if (!committed) assert.deepEqual(before, initial)
        await tick(db, epoch + 90)
        const recovered = await read(db, 2)
        assert.equal(recovered.lease, 0)
        await tick(db, epoch + 3600)
        const final = await read(db, 2)
        assert.equal(final.lease, 0)
        assert.equal((await db.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok')
        assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0)
        cases.push({ stage, walBytes, initial, before, recovered, final })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  console.log('RECOVERY ' + JSON.stringify(cases))
}
