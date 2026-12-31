// Three disposable, private databases and the existing synthetic evidence
// vectors. No operator materials, network access or application database.
import { strict as assert } from 'node:assert'
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { unit } from '@/types/model'
import { publish } from '../../scripts/mac/files'
import { activate, fresh, state } from '../../scripts/mac/observation'
import { publishOrders, type OrderBinding } from '../../scripts/mac/orders'
import { Archive } from '../../scripts/reconciliation/archive'
import { recordReview } from '../../scripts/reconciliation/review'
import { assess, stageTape } from '../../scripts/reconciliation/staging'
import { fixture } from './reconciliation-bundle'
import { addr, begin, end } from './reconciliation-fixture'

const scope = 'test-orders-only'
const targets = Array.from({ length: 10 }, (_, i) => addr(i + 3))
const rules = {
  capital: 1000,
  mode: 'fixed',
  value: 25,
  cap: 50,
  sync: true,
  stop: 0,
  take: 0,
  limit: 250,
}

function cohort(dir: string) {
  const db = fresh()
  try {
    for (let slot = 1; slot <= 100; slot++) {
      const owner = 'test:' + slot
      const plans = [0, 1].map((i) => ({
        target: { source: 'wallet', address: targets[(slot - 1 + i) % 10], name: 'Fixture' },
        rules,
        paused: false,
        since: begin - 1,
        checked: begin - 1,
        version: i + 1,
        seen: [],
        bursts: {},
        ...(i ? { signalVersion: 'orders-v1' } : { activityVersion: 'public-activity-v1' }),
      }))
      const capital = 1000 * unit
      const portfolio = JSON.stringify({
        capital,
        cash: capital,
        limit: 250 * unit,
        realized: 0,
        plans,
        lots: [],
      })
      db.prepare(
        `INSERT INTO paper_accounts(owner,email_tag,created,revision,portfolio,due)
        VALUES(?,?,?,2,?,?)`,
      ).run(owner, owner, begin - 2, portfolio, begin + 19)
      db.prepare('INSERT INTO paper_test_accounts VALUES(?,?,?,?,?)').run(
        owner,
        scope,
        slot,
        begin - 2,
        end + 100,
      )
      db.prepare("INSERT INTO paper_passwords VALUES(?,'test','test',1,?)").run(owner, begin - 2)
      for (const kind of ['ENROLLED', 'PASSWORD_LOGIN', 'FOLLOW', 'FOLLOW'])
        db.prepare("INSERT INTO paper_test_events(owner,recorded,kind,payload) VALUES(?,?,?,'{}')").run(
          owner,
          begin - 1,
          kind,
        )
    }
    activate(db, targets)
    db.prepare(
      "UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.plans[1].checked',CAST(? AS INTEGER))",
    ).run(begin)
    publish(dir, db)
  } finally {
    db.close()
  }
  const app = new DatabaseSync(join(dir, 'cohort.sqlite'))
  app.exec('PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF')
  state(app, 'RUNNING')
  return app
}

function lab(t: TestContext) {
  let now = end + 10
  t.mock.method(Date, 'now', () => now * 1000)
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'))
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'orders-private-'))
  const file = (name: string) => {
    const path = join(dir, name + '.sqlite')
    closeSync(openSync(path, 'wx', 0o600))
    return path
  }
  const db = cohort(dir)
  const path = file('evidence')
  const source = new Archive(path)
  const archive = new Archive(path, { readOnly: true })
  const journal = new DatabaseSync(file('checkpoint'))
  const binding = { archive, journal, scope }
  const run = (extra: Record<string, unknown> = {}) =>
    publishOrders(db, { ...binding, ...extra } as OrderBinding)
  t.after(() => {
    if (journal.isOpen) journal.close()
    archive.close()
    source.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function stage(serial: number) {
    const { bundle, findings } = fixture(source, begin, serial)
    recordReview(
      source,
      bundle,
      findings,
      'Isolated synthetic regression only, no live approval.',
      end + 4,
    )
    const { id } = assess(source, bundle, end + 5)
    await stageTape(source, id, end + 6)
    return id
  }
  return {
    db,
    binding,
    source,
    archive,
    journal,
    file,
    run,
    stage,
    advance: () => {
      now += 31 * 86400
    },
  }
}

test('only a live cohort, its own scope and three distinct private handles can commission a journal', async (t) => {
  const f = lab(t)
  const memory = new DatabaseSync(':memory:')
  t.after(() => memory.close())
  f.source.sql.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
  assert.equal(f.source.readOnly, false)
  assert.equal(f.archive.readOnly, true)
  for (const change of [
    { archive: f.source },
    { archive: f.archive.sql.location() },
    { archive: { sql: f.archive.sql, readOnly: true } },
    { journal: memory },
    { journal: f.archive.sql },
    { journal: f.db },
    { scope: 'different-run' },
    { scope: 'sensitive@invalid' },
    { targets },
    { checked: 0 },
    { clock: () => begin },
    { limit: 1 },
    { initialize: 'yes' },
  ]) {
    const out = await f.run({ initialize: true, ...change })
    assert.equal(out.status, 'BLOCKED')
    assert(!JSON.stringify(out).includes('sensitive'))
  }
  assert.equal((await publishOrders(memory, f.binding)).status, 'BLOCKED')
  state(f.db, 'PAUSED')
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  state(f.db, 'RUNNING')
  f.db.exec("UPDATE paper_test_accounts SET run='other' WHERE slot=1")
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  f.db.prepare('UPDATE paper_test_accounts SET run=?').run(scope)
  f.db.exec(
    "UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.plans[1].checked',1) WHERE owner='test:1'",
  )
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  f.db
    .prepare(
      "UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.plans[1].checked',CAST(? AS INTEGER))",
    )
    .run(begin)
  f.advance()
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  assert(!f.db.prepare("SELECT 1 FROM mac_log WHERE kind='ORDER_BINDING'").get())
  assert(!f.journal.prepare('SELECT 1 FROM sqlite_schema').get())
})

test('offline immutable archives stay readable but cannot supply a live order supervisor', async (t) => {
  const f = lab(t)
  const path = f.file('idle')
  new Archive(path).close()
  const uri = pathToFileURL(path)
  uri.searchParams.set('immutable', '1')
  const archive = new Archive(uri.href, { readOnly: true })
  try {
    assert.equal(archive.readOnly, true)
    assert.equal(archive.directReader, false)
    assert.equal(archive.sql.prepare('SELECT count(*) AS n FROM staged').get()?.n, 0)
    assert.equal((await f.run({ archive, initialize: true })).status, 'BLOCKED')
    assert(!f.db.prepare("SELECT 1 FROM mac_log WHERE kind='ORDER_BINDING'").get())
    assert(!f.journal.prepare('SELECT 1 FROM sqlite_schema').get())
  } finally {
    archive.close()
  }
})

test('empty material waits, no alternate journal or implicit reset can take over a binding', async (t) => {
  const f = lab(t)
  assert.equal((await f.run()).status, 'BLOCKED')
  const result = await f.run({ initialize: true })
  assert.equal(result.status, 'WAITING', JSON.stringify(result))
  assert.equal(result.pending, 10)
  for (const value of [...targets, scope, f.archive.sql.location()!])
    assert(!JSON.stringify(result).includes(value))
  assert.equal((await f.run()).status, 'WAITING')
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  const reader = new DatabaseSync(f.db.location()!, { readOnly: true })
  try {
    assert.equal((await publishOrders(reader, f.binding)).status, 'BLOCKED')
  } finally {
    reader.close()
  }
  const journal = new DatabaseSync(f.file('alternate'))
  const other = f.file('other')
  new Archive(other).close()
  const archive = new Archive(other, { readOnly: true })
  try {
    assert.equal((await f.run({ journal, initialize: true })).status, 'BLOCKED')
    assert.equal((await f.run({ journal })).status, 'BLOCKED')
    assert.equal((await f.run({ archive })).status, 'BLOCKED')
    assert(!journal.prepare('SELECT 1 FROM sqlite_schema').get())
  } finally {
    journal.close()
    archive.close()
  }
  const log = f.db.prepare("SELECT detail FROM mac_log WHERE kind='ORDER_BINDING'").all()
  assert.equal(log.length, 1)
  assert.match(String(log[0].detail), /^[A-F0-9]{64}$/)
  assert(!f.db.prepare('SELECT 1 FROM pnl_publications').get())
})

test('only checked orders count, using the slowest follower per wallet and replaying revocations', async (t) => {
  const f = lab(t)
  const id = await f.stage(3)
  f.db
    .prepare(
      "UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.plans[1].checked',CAST(? AS INTEGER)) WHERE owner='test:100'",
    )
    .run(begin - 1)
  const first = await f.run({ initialize: true })
  assert.equal(first.status, 'WAITING', JSON.stringify(first))
  assert.deepEqual([first.verified, first.ready, first.gap, first.pending], [1, 0, 1, 9])
  f.db
    .prepare(
      "UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.plans[1].checked',CAST(? AS INTEGER)) WHERE owner='test:100'",
    )
    .run(begin)
  for (let serial = 4; serial <= 12; serial++) await f.stage(serial)
  const current = await f.run()
  assert.equal(current.status, 'CURRENT', JSON.stringify(current))
  assert.equal(current.ready, 10)
  f.source.sql.prepare('UPDATE assessments SET revoked=? WHERE id=?').run(end + 10, id)
  const after = await f.run()
  assert.equal(after.withdrawals, 1, JSON.stringify(after))
  assert.notEqual(after.status, 'CURRENT')
  assert.equal(
    f.db.prepare('SELECT count(*) AS n FROM pnl_publications WHERE revoked IS NULL').get()?.n,
    9,
  )
})

test('an interrupted checkpoint reopens the same journal and compensates before any fresh write', async (t) => {
  const f = lab(t)
  assert.equal((await f.run({ initialize: true })).status, 'WAITING')
  await f.stage(3)
  f.journal.exec(`CREATE TRIGGER fail_after_insert BEFORE UPDATE ON order_checkpoint
    WHEN NEW.value='{}' AND OLD.value<>'{}' BEGIN SELECT RAISE(ABORT,'private fault'); END`)
  const crash = await f.run()
  assert.deepEqual([crash.status, crash.phase], ['BLOCKED', 'JOURNAL'])
  assert(!JSON.stringify(crash).includes('private fault'))
  assert.equal(f.db.prepare('SELECT revoked FROM pnl_publications').get()?.revoked, null)
  f.journal.exec('DROP TRIGGER fail_after_insert')
  const path = f.journal.location()!
  f.journal.close()
  const journal = new DatabaseSync(path)
  try {
    await f.stage(4)
    const recovered = await f.run({ journal })
    assert.deepEqual([recovered.status, recovered.compensated, recovered.attempted], ['RECOVERED', 1, 0])
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM pnl_publications').get()?.n, 1)
    assert.equal(f.db.prepare('SELECT revoked FROM pnl_publications').get()?.revoked, end + 10)
  } finally {
    journal.close()
  }
})

test('unexpected projection SQL and out-of-scope staging cannot publish anything', async (t) => {
  const f = lab(t)
  f.db.exec(`CREATE TRIGGER outside AFTER INSERT ON pnl_publications
    BEGIN UPDATE paper_accounts SET due=0; END`)
  assert.equal((await f.run({ initialize: true })).status, 'BLOCKED')
  f.db.exec('DROP TRIGGER outside')
  await f.stage(13)
  const result = await f.run({ initialize: true })
  assert.deepEqual([result.status, result.phase], ['BLOCKED', 'SCOPE'])
  assert(!f.db.prepare('SELECT 1 FROM pnl_publications').get())
  assert(!f.db.prepare('SELECT 1 FROM paper_accounts WHERE due=0').get())
})
