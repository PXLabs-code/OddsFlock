import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createApp, openStore } from '../../scripts/vps.mjs'
import { applied } from '../../scripts/release-inputs.mjs'

const sha = (input) => createHash('sha256').update(input).digest('hex')
const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8'))

test('a populated pre-cleanup database reopens with its original session and unmodified account rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'accounts.sqlite')
  const old = new DatabaseSync(filename)
  old.exec('CREATE TABLE odds_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)')
  // Build the archived da99f5e schema independently of the current migration runner.
  for (const [tag, hash] of applied.slice(0, 6)) {
    const sql = readFileSync('drizzle/' + tag + '.sql', 'utf8')
    assert.equal(sha(sql), hash)
    old.exec(sql)
    old.prepare('INSERT INTO odds_migrations VALUES(?,?)').run(tag, hash)
  }
  const token = 'a'.repeat(64)
  const star = { source: 'wallet', name: 'Example', address: '0x' + '2'.repeat(40) }
  const target = 'wallet-' + star.address
  const plan = {
    target: star,
    rules: { capital: 1000, mode: 'fixed', value: 25, cap: 50, sync: true },
    since: 10,
    checked: 40,
    seen: ['existing'],
    paused: true,
    bursts: {},
  }
  const lot = {
    target,
    asset: '22',
    market: 'event',
    title: 'Sample',
    outcome: 'Yes',
    shares: 50000000,
    cost: 25000000,
    bid: 550000,
    marked: 42,
  }
  const account = {
    capital: 1000000000,
    cash: 975000000,
    limit: 50000000,
    realized: 0,
    plans: [plan],
    lots: [lot],
  }
  const line = {
    at: 42,
    target,
    title: 'Sample',
    outcome: 'Yes',
    action: 'BUY',
    price: 500000,
    amount: 25000000,
    gain: 0,
  }
  old
    .prepare(
      "INSERT INTO paper_accounts(owner,email_tag,created,revision,portfolio) VALUES('user','tag',10,7,?)",
    )
    .run(JSON.stringify(account))
  old
    .prepare("INSERT INTO paper_sessions VALUES(?,'user',?,'a***@example.invalid',?)")
    .run(sha(token), origin, Math.floor(Date.now() / 1000) + 3600)
  old.prepare("INSERT INTO paper_favorites VALUES('user',?,?,21)").run(target, JSON.stringify(star))
  old
    .prepare("INSERT INTO paper_history(owner,recorded,entries) VALUES('user',42,?)")
    .run(JSON.stringify([line]))
  old.exec("INSERT INTO discovery_cache(cache_key,payload,revision) VALUES('board','sample',5)")
  const snapshot = (db) =>
    [
      'odds_migrations',
      'paper_accounts',
      'paper_sessions',
      'paper_favorites',
      'paper_history',
      'discovery_cache',
    ].map((name) => db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all())
  const before = snapshot(old)
  old.close()
  const { server, dispatch } = await createApp({ origin, filename })
  try {
    const response = await dispatch(
      new Request(origin + '/api/paper/', {
        headers: { 'X-OddsFlock': 'account', Cookie: '__Host-oddsflock=' + token },
      }),
    )
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.status, 'active')
    assert.equal(data.revision, 7)
    // A historical bid must be hidden from the current valuation. The raw
    // database must still match the complete original snapshot below.
    assert.deepEqual(data.account, {
      ...account,
      lots: [{ ...lot, bid: null }],
      plans: [{ ...plan, seen: [] }],
    })
    assert.deepEqual(data.stars, [star])
    assert.deepEqual(data.history, [line])
    const guest = await dispatch(
      new Request(origin + '/api/paper/', { headers: { 'X-OddsFlock': 'account' } }),
    )
    assert.deepEqual(await guest.json(), { status: 'anonymous', configured: false })
    const current = new DatabaseSync(filename, { readOnly: true })
    try {
      const after = snapshot(current)
      const added = after[0].splice(before[0].length)
      assert.deepEqual(after, before)
      assert.deepEqual(
        added.map(({ tag, hash }) => [tag, hash]),
        applied.slice(6).map(([tag, hash]) => [tag, hash]),
      )
      assert.equal(current.prepare('SELECT count(*) AS n FROM pnl_publications').get().n, 0)
      assert.deepEqual(current.prepare('PRAGMA foreign_key_check').all(), [])
      assert.equal(current.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    } finally {
      current.close()
    }
  } finally {
    server.close()
  }
})

test('a failed 0007 migration rolls back all schema additions and keeps the 0006 snapshot', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'accounts.sqlite')
  const old = new DatabaseSync(filename)
  try {
    old.exec('CREATE TABLE odds_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)')
    for (const [tag, hash] of applied.slice(0, 7)) {
      const sql = readFileSync('drizzle/' + tag + '.sql', 'utf8')
      assert.equal(sha(sql), hash)
      old.exec(sql)
      old.prepare('INSERT INTO odds_migrations VALUES(?,?)').run(tag, hash)
    }
    old.exec("INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES('a','b',1,'{}')")
    // A collision in the final statement occurs after all four CREATE TABLEs.
    old.exec('CREATE INDEX paper_test_events_time ON paper_accounts(created)')
  } finally {
    old.close()
  }
  assert.throws(() => openStore(filename), /already exists/)
  const db = new DatabaseSync(filename)
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM odds_migrations').get().n, 7)
    assert.equal(db.prepare('SELECT count(*) AS n FROM paper_accounts').get().n, 1)
    assert.equal(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND (name LIKE 'paper_test_%' OR name LIKE 'paper_password%')",
        )
        .get(),
      undefined,
    )
    db.exec('DROP INDEX paper_test_events_time')
  } finally {
    db.close()
  }
  openStore(filename).close()
  const current = new DatabaseSync(filename, { readOnly: true })
  try {
    assert.equal(current.prepare('SELECT count(*) AS n FROM odds_migrations').get().n, 8)
    assert.equal(current.prepare("SELECT created FROM paper_accounts WHERE owner='a'").get().created, 1)
    for (const table of [
      'paper_passwords',
      'paper_password_grants',
      'paper_test_accounts',
      'paper_test_events',
    ])
      assert.equal(current.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
    assert.deepEqual(current.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    current.close()
  }
})
