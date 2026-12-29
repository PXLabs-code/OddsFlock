// Run only against the trusted local output of build-worker.mjs. This is not
// a transport mode of the public CLI and never accepts a URL or module path.
import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { applied, checkMigration } from '../../scripts/release-inputs.mjs'
import { localWorkerBytes, origin, profile } from '../../scripts/public-acceptance/baseline.ts'
import { audit, statusCode } from '../../scripts/public-acceptance/http.ts'
import { recover } from '../../scripts/public-acceptance/recovery.ts'
import { ranked, closingTime, fingerprint } from '../../src/features/leaderboard/integrity.ts'
import { periods } from '../../src/features/reconciliation/ranking.ts'
import { windows } from '../../src/types/model.ts'
import { syntheticFrame } from '../unit/reconciliation-boards.ts'
import { addr } from '../unit/reconciliation-fixture.ts'
import { coldRecovery } from './recovery.cold.mjs'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
let external = 0
globalThis.fetch = () => {
  external++
  throw Error('No network in isolated Worker tests')
}
const bytes = await localWorkerBytes()
const file = new URL('../../dist/release.json', import.meta.url)
const info = await lstat(file)
assert(info.isFile() && info.size < 1_000_000)
const receipt = JSON.parse(await readFile(file, 'utf8'))
const site = new URL(receipt.origin)
assert.equal(site.protocol, 'https:')
assert.equal(site.origin, receipt.origin)
const digest = Buffer.from(receipt.sha256['server/index.js'], 'base64').toString('hex')
assert.equal(Buffer.from(digest, 'hex').toString('base64'), receipt.sha256['server/index.js'])
const baseline = profile(bytes, digest, site.origin)
const { default: worker } = await import('../../dist/server/index.js')

const db = new DatabaseSync(':memory:')
const now = Math.floor(Date.now() / 1000)
let selects = 0
const DB = {
  prepare(sql) {
    assert.match(sql, /^SELECT /)
    selects++
    const query = db.prepare(sql)
    return {
      bind: (...args) => ({
        all: async () => ({ results: query.all(...args) }),
        first: async () => query.get(...args),
      }),
    }
  },
}

const results = []
function local(request) {
  const url = new URL(request.url)
  assert.equal(url.origin, origin)
  assert.equal(request.method, 'GET')
  // Keep the public request allowlist intact. Adapt only the in-memory
  // Request passed directly to this local Worker's fetch handler.
  return worker.fetch(new Request(site.origin + url.pathname + url.search, request), { DB })
}
async function round(label, exit, guest, statuses, displays) {
  const before = selects
  db.exec('PRAGMA query_only=ON')
  const report = await audit(baseline, local)
  db.exec('PRAGMA query_only=OFF')
  assert.equal(external, 0)
  assert.equal(selects - before, 2)
  assert.equal(report.calls.length, Object.keys(baseline.staticFiles).length + 8)
  assert.deepEqual(report.fail, [])
  assert.equal(statusCode(report), exit)
  assert.equal(report.guest, guest)
  assert.equal(report.walletLogin, 'BLOCKED')
  assert.equal(report.boards.length, 8)
  assert(
    report.boards.every((b) =>
      guest === 'PASS'
        ? b.status === 'CURRENT' && b.amount === 1 && b.rate === 1
        : b.status === 'MISSING',
    ),
  )
  assert.deepEqual(
    report.projections.map((v) => v.status),
    statuses,
  )
  assert.deepEqual(
    report.projections.map((v) => v.expectedDisplay),
    displays,
  )
  for (const v of report.projections) {
    if (v.status === 'VERIFIED') assert(v.amount === 100 && v.rate === 100 && v.goalReached)
    else assert(!Object.hasOwn(v, 'amount') && !Object.hasOwn(v, 'rate'))
  }
  results.push({ label, exit, calls: report.calls.length })
}

async function fillReferenceCache() {
  for (const [source, scopes] of Object.entries(windows)) {
    for (const window of Object.keys(scopes)) {
      const wallet = source === 'wallet'
      const cutoff = wallet ? closingTime(window, now) : now
      const plain = {
        source,
        address: addr(1),
        name: 'Fixture',
        rank: 1,
        accuracy: null,
        count: null,
        pnl: 1,
        roi: null,
        cost: null,
        trend: [],
      }
      const proof = wallet
        ? {
            start: window === 'all' ? 0 : cutoff - 86400 * { day: 1, week: 7, month: 30 }[window],
            cutoff,
            openingMicro: 0,
            closingMicro: 1e6,
            buyCount: 1,
            buyMicro: 2e6,
            verifiedPages: 1,
            pages: [{ digest: '9'.repeat(64), count: 1, amount: 2e6 }],
          }
        : undefined
      const b = ranked({
        source,
        window,
        formula: wallet ? 'buys-v1' : 'olas-v1',
        at: now,
        cutoff,
        total: 1,
        rows: [{ ...plain, roi: 0.5, cost: 2, trend: [1], ...(wallet && { proof }) }],
        ...(wallet && { profitRows: [plain] }),
      })
      const data = JSON.stringify({ ...b, snapshot: await fingerprint(b) })
      db.prepare('INSERT INTO discovery_cache(cache_key,payload,expires,touched) VALUES(?,?,?,?)').run(
        'board:' + source + ':' + window,
        data,
        now + 3000,
        now,
      )
    }
  }
}

try {
  for (const index of [3, 6]) {
    const [name] = applied[index]
    const sql = await readFile(new URL('../../drizzle/' + name + '.sql', import.meta.url))
    checkMigration(index, name, sql)
    db.exec(sql.toString('utf8'))
  }
  const all = (value) => periods.map(() => value)
  await round('empty', 2, 'INCOMPLETE', all('PENDING'), all('UNAVAILABLE'))
  await fillReferenceCache()
  await round('references', 2, 'PASS', all('PENDING'), all('OFFICIAL_REFERENCE'))
  // Hot snapshots must agree across both preloads and the eight normal
  // board routes. Even in refresh mode no lease or write is needed here.
  db.prepare('UPDATE discovery_cache SET retry_at=?').run(now + 600)
  db.exec('PRAGMA query_only=ON')
  const previous = selects
  const r = await recover(baseline, local, 'refresh')
  db.exec('PRAGMA query_only=OFF')
  assert.equal(statusCode(r), 0)
  assert.equal(r.ready, 8)
  assert.equal(r.newer, 0)
  assert(r.boards.every((b) => b.attempts === 1 && b.change === 'UNCHANGED'))
  assert.equal(external, 0)
  assert.equal(selects - previous, 12)
  assert.deepEqual(r.after.gaps, ['VERIFIED_COVERAGE'])
  results.push({ label: 'already-warm', ready: r.ready, newer: r.newer })
  for (const period of periods) {
    const f = syntheticFrame(period, now - 10)
    db.prepare(
      'INSERT INTO pnl_publications(stream,generation,cutoff,expires,digest,payload) VALUES(?,?,?,?,?,?)',
    ).run(f.stream, f.generation, f.cutoff, f.expires, await fingerprint(f), JSON.stringify(f))
  }
  await round('independent', 0, 'PASS', all('VERIFIED'), all('INDEPENDENT'))
  db.exec("UPDATE pnl_publications SET revoked=1 WHERE stream='board/month'")
  await round(
    'revoked',
    2,
    'PASS',
    periods.map((p) => (p === 'month' ? 'INVALID' : 'VERIFIED')),
    periods.map((p) => (p === 'month' ? 'OFFICIAL_REFERENCE' : 'INDEPENDENT')),
  )
  const recovery = await coldRecovery(baseline, site.origin)
  console.log(
    JSON.stringify({ scope: 'ISOLATED_WORKER', synthetic: true, external, selects, results, recovery }),
  )
} finally {
  db.close()
}
