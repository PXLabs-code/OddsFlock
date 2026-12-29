// Full offline pipeline with 1,000 distinct synthetic addresses. Two new
// disposable files, no credentials, no network, no production configuration.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Archive, seconds } from '../../scripts/reconciliation/archive.ts'
import { recordReview } from '../../scripts/reconciliation/review.ts'
import { assess, stageBoard, stageOperations, stageTape } from '../../scripts/reconciliation/staging.ts'
import { relay } from '../../scripts/reconciliation/relay.ts'
import { fixture } from '../unit/reconciliation-bundle.ts'
import { addr, id, str } from '../unit/reconciliation-fixture.ts'
import { discover } from '../../src/features/leaderboard/api.ts'
import { publicView } from '../../src/features/reconciliation/public-view.ts'
import { filterRows, clear } from '../../src/features/leaderboard/board.tsx'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
process.umask(0o077)
const root = mkdtempSync(join(tmpdir(), 'of-cohort-'))
const raw = join(root, 'synthetic.sqlite')
const projections = join(root, 'projection.sqlite')
const db = new Archive(raw)
const app = new DatabaseSync(projections)
app.exec(readFileSync('drizzle/0006_reconciliation.sql', 'utf8'))
const target = {
  prepare(sql) {
    assert.match(sql, /pnl_publications/)
    const q = app.prepare(sql)
    let args = []
    return {
      bind(...a) {
        args = a
        return this
      },
      async first() {
        return q.get(...args) ?? null
      },
      async all() {
        return { results: q.all(...args) }
      },
    }
  },
}
const tick = performance.now()
const elapsed = () => Math.round(performance.now() - tick)
async function read(query) {
  const response = await discover(
    new Request('http://localhost/api/v4/discover/?' + query, { headers: { 'X-OddsFlock': 'discover' } }),
    { db: target },
  )
  assert.equal(response.status, 200)
  return response.json()
}
try {
  const cutoff = seconds() - 10,
    start = cutoff - 86400
  const roster = Array.from({ length: 1000 }, (_, i) => addr(i + 3))
  const reference = db.put({
    source: 'A',
    upstream: 'data-api.polymarket.com',
    request: '/v2/leaderboard?time_period=day&limit=1000',
    captured: cutoff + 2,
    status: 200,
    bytes: Buffer.from(
      JSON.stringify({
        data: roster.map((user_id) => ({ user_id, pnl: 50 })),
        pagination: { has_more: false, next_cursor: null },
      }),
    ),
  })
  const ids = []
  let closing, tape, operations
  for (const [i, wallet] of roster.entries()) {
    const { bundle, findings } = fixture(db, start, i + 3)
    const a = bundle.audit
    assert.equal(a.wallet, wallet)
    a.official.push({
      wallet,
      field: 'leaderboard',
      value: str(50),
      scope: 'unknown',
      fees: null,
      rewards: null,
      unrealized: true,
      externalIn: null,
      externalOut: null,
      evidence: reference,
      start,
      end: cutoff,
    })
    findings.push({ proof: reference, purpose: 'official' })
    // Twenty unresolved prices, including the very last candidate. The
    // remaining 980 are identical known outcomes, all at competition rank 1.
    const missing = (i + 1) % 50 === 0
    if (missing) a.marks = []
    recordReview(
      db,
      bundle,
      findings,
      'Generated test fixtures in a disposable local store. No real wallet data.',
      cutoff + 4,
    )
    const assessment = assess(db, bundle, cutoff + 5)
    const r = assessment.result
    assert.equal(r.status, missing ? 'INCOMPLETE' : 'VERIFIED', JSON.stringify(r.reasons))
    if (!missing) {
      assert.equal(r.metrics.economic.value, 50000000n)
      assert.equal(r.metrics.roi.denominator, 100000000n)
    }
    ids.push(assessment.id)
    if (!i) {
      closing = a.closing.block
      tape = await stageTape(db, assessment.id, cutoff + 7)
      operations = await stageOperations(db, assessment.id, cutoff + 7)
      for (const frame of [tape, operations]) {
        const result = await relay(db, target, frame.stream)
        assert.equal(result.digest, frame.digest)
      }
      const feed = await read('action=signals&address=' + wallet)
      assert.equal(feed.status, 'VERIFIED')
      assert.equal(feed.frame.body.rows.length, 1)
      assert.equal((await read('action=operations&audit=' + assessment.id)).frame.body.total, 1)
    }
  }
  const assessed = elapsed()
  console.log('assessed', assessed)
  const rosterInput = { period: 'day', start, cutoff, ids, roster, sources: [reference] }
  assert.throws(() => stageBoard(db, { ...rosterInput, ids: ids.slice(1) }), /PARTIAL_ROSTER/)
  assert.equal((await read('action=verification'))[0].status, 'PENDING')
  const board = await stageBoard(db, rosterInput)
  const staged = elapsed()
  console.log('staged', staged)
  assert.equal((await relay(db, target, board.stream)).digest, board.digest)
  const published = elapsed()
  const [wire, ...rest] = await read('action=verification')
  assert(rest.every((row) => row.status === 'PENDING'))
  assert.equal(wire.status, 'VERIFIED')
  assert.equal(wire.digest, board.digest)
  const body = wire.frame.body
  assert.equal(body.completed, 1000)
  assert.equal(body.counts.INCOMPLETE, 20)
  assert.equal(body.counts.VERIFIED, 980)
  assert.equal(body.rateCount, 980)
  for (const metric of ['pnl', 'roi']) {
    const rows = filterRows(publicView(wire), metric, clear, '')
    assert.equal(rows.length, 100)
    assert(
      rows.every(
        (r) => r.rank === 1 && r.audit.economic === '50000000' && r.audit.denominator === '100000000',
      ),
    )
    assert.equal(rows[0].address, roster[0])
    assert(!rows.some((r) => (roster.indexOf(r.address) + 1) % 50 === 0))
  }
  assert(!JSON.stringify(wire).includes(reference))
  const reorg = db.recordBlock(
    { number: closing.number + 1, at: closing.at + 1, hash: id(818181) },
    id(898989),
    closing.evidence,
  )
  assert(reorg)
  for (const frame of [board, operations, tape])
    assert.equal((await relay(db, target, frame.stream)).status, 'INVALID')
  assert.equal((await read('action=verification'))[0].status, 'INVALID')
  assert.equal((await read('action=operations&audit=' + ids[0])).status, 'INVALID')
  assert.equal((await read('action=signals&address=' + roster[0])).status, 'INVALID')
  const revoked = app
    .prepare('SELECT count(*) AS n FROM pnl_publications WHERE revoked IS NOT NULL')
    .get().n
  assert.equal(revoked, 3)
  const rows = (table) => db.sql.prepare('SELECT count(*) AS n FROM ' + table).get().n
  db.sql.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  console.log(
    JSON.stringify({
      synthetic: true,
      sourceArtifacts: rows('artifacts'),
      assessmentCount: rows('assessments'),
      ledgerEntries: rows('ledger_entries'),
      eligibleBeforeReorg: body.counts.VERIFIED,
      withheldBeforeReorg: body.counts.INCOMPLETE,
      amountRows: body.amount.length,
      rateRows: body.rate.length,
      revoked,
      publicHead: 'INVALID',
      milliseconds: {
        assess: assessed,
        stage: staged - assessed,
        relay: published - staged,
        total: elapsed(),
      },
      archiveBytes: statSync(raw).size,
      projectionBytes: statSync(projections).size,
      maxRssKiB: process.resourceUsage().maxRSS,
    }),
  )
} finally {
  db.close()
  app.close()
  rmSync(root, { force: true, recursive: true })
}
