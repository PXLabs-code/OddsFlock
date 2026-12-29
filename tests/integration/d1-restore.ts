// Only the small synthetic fixture in d1.integration.ts. No filenames, SQL,
// database bindings or credentials are accepted from the operator.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import type { Database } from '@/database/store'
import { applyScan, blankAccount, type Strategy } from '@/features/copy-trading/engine'
import { key } from '@/types/model'
import { account, fill, strategy } from '../audit/fixtures.mjs'
import { applied, checkMigration } from '../../scripts/release-inputs.mjs'
import { verifyRestore } from '../../scripts/reconciliation/restore-check'

// The fixture uses text, null and safe integers only. Unlisted tables must
// remain empty in both independent databases. Use only synthetic credentials.
const columns = {
  paper_accounts: 'owner,email_tag,created,revision,portfolio,batch_id,due,lease,failures',
  paper_history: 'id,owner,recorded,entries',
  paper_favorites: 'owner,target,profile,created',
  paper_sessions: 'digest,owner,origin,label,expires',
  paper_passwords: 'owner,salt,digest,iterations,changed',
  paper_password_grants: 'session_digest,owner,expires',
  paper_test_accounts: 'owner,run,slot,created,expires',
  paper_test_events: 'id,owner,recorded,kind,payload',
  pnl_publications: 'stream,generation,cutoff,expires,digest,payload,revoked',
}
type Row = Record<string, number | string | null>
const sequences = [
  { name: 'paper_history', seq: 17 },
  { name: 'paper_test_events', seq: 29 },
]
const sequence = 'SELECT name,seq FROM sqlite_sequence ORDER BY name'
const advance = 'UPDATE sqlite_sequence SET seq=? WHERE name=?'
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

export async function seedAccount(db: Database) {
  const plan: Strategy = {
    ...strategy(5, 10),
    target: { name: '测试账户', address: '0x' + '5'.repeat(40), source: 'wallet' },
    signalVersion: 'orders-v1',
    checked: 40,
  }
  const a = account(plan)
  const quote = { asks: [{ price: 500000, size: 100e6 }], bids: [], payout: null }
  const entries = applyScan(
    a,
    [{ plan, fill: { ...fill(20), side: 'BUY' } }],
    new Map([['1', quote]]),
    40,
  )
  assert.equal(a.cash, 975e6)
  assert.equal(entries.length, 1)
  await db.batch([
    db
      .prepare(
        "INSERT INTO paper_accounts(owner,email_tag,created,revision,portfolio) VALUES('demo','sample',1,7,?)",
      )
      .bind(JSON.stringify(a)),
    db
      .prepare("INSERT INTO paper_history(id,owner,recorded,entries) VALUES(9,'demo',40,?)")
      .bind(JSON.stringify(entries)),
    db
      .prepare("INSERT INTO paper_favorites VALUES('demo',?,?,42)")
      .bind(key(plan.target), JSON.stringify(plan.target)),
    db.prepare("INSERT INTO paper_sessions VALUES('mock','demo','https://example.invalid','mock',300)"),
    db.prepare("INSERT INTO paper_passwords VALUES('demo','fixture','mock',100000,30)"),
    db.prepare("INSERT INTO paper_password_grants VALUES('mock','demo',120)"),
    db
      .prepare("INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES('test','slot',1,?)")
      .bind(JSON.stringify(blankAccount())),
    db.prepare("INSERT INTO paper_test_accounts VALUES('test','example',1,30,300)"),
    db.prepare("INSERT INTO paper_test_events VALUES(5,'test',40,'check','{}')"),
    // The high-water mark must not be inferred from MAX(id).
    ...sequences.map(({ name, seq }) => db.prepare(advance).bind(seq, name)),
  ])
}

// The two test Workers are quiescent while read. In particular, these
// separate queries are not an atomic backup of a running service.
async function materialize(db: Database, path: string) {
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  const offline = new DatabaseSync(path)
  try {
    for (const [i, [tag]] of applied.entries()) {
      const bytes = readFileSync('dist/drizzle/' + tag + '.sql')
      checkMigration(i, tag, bytes)
      offline.exec(bytes.toString('utf8'))
    }
    // Rebuilding the files from the same pinned migrations could otherwise
    // conceal a missing index, changed constraint, extra trigger or view in D1.
    const schema = 'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name'
    const expected = offline
      .prepare(schema)
      .all()
      .map((row) => ({ ...row }))
    assert.deepEqual((await db.prepare(schema).all<Row>()).results, expected)
    for (const row of expected) {
      if (row.type !== 'table') continue
      const name = String(row.name)
      if (name === 'sqlite_sequence' || Object.hasOwn(columns, name)) continue
      assert.match(name, /^[a-z0-9_]+$/)
      assert.equal(await db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').first(), null)
    }
    for (const [table, fields] of Object.entries(columns)) {
      const names = fields.split(',')
      const insert = offline.prepare(
        'INSERT INTO ' + table + '(' + fields + ') VALUES(' + names.map(() => '?').join(',') + ')',
      )
      const { results } = await db.prepare('SELECT * FROM ' + table).all<Row>()
      for (const row of results) {
        assert.deepEqual(Object.keys(row).sort(), [...names].sort())
        const data = names.map((c) => row[c])
        assert(data.every((v) => v === null || typeof v === 'string' || Number.isSafeInteger(v)))
        insert.run(...data)
      }
    }
    const { results } = await db.prepare(sequence).all<{ name: string; seq: number }>()
    assert.deepEqual(results, sequences)
    for (const { name, seq } of results) assert.equal(offline.prepare(advance).run(seq, name).changes, 1)
  } finally {
    offline.close()
  }
  return sha(path)
}

export async function referenceCopy(t: TestContext, db: Database) {
  const root = mkdtempSync(join(tmpdir(), 'odds-d1-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reference = join(root, 'reference.sqlite')
  const digest = await materialize(db, reference)
  return async (fresh: Database) => {
    const copy = new DatabaseSync(reference, { readOnly: true })
    try {
      const batch = []
      for (const [table, fields] of Object.entries(columns)) {
        assert.equal(await fresh.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').first(), null)
        for (const row of copy.prepare('SELECT ' + fields + ' FROM ' + table).all()) {
          const values = fields.split(',').map((c) => row[c])
          const args = values.filter((v) => v !== null)
          assert(args.every((v) => typeof v === 'string' || typeof v === 'number'))
          const slots = values.map((v) => (v === null ? 'NULL' : '?')).join(',')
          batch.push(
            fresh
              .prepare('INSERT INTO ' + table + '(' + fields + ') VALUES(' + slots + ')')
              .bind(...args),
          )
        }
      }
      const saved = copy
        .prepare(sequence)
        .all()
        .map((r) => ({ ...r }))
      assert.deepEqual(saved, sequences)
      for (const { name, seq } of sequences) batch.push(fresh.prepare(advance).bind(seq, name))
      await fresh.batch(batch)
    } finally {
      copy.close()
    }
    const restored = join(root, 'restored.sqlite')
    const actual = await materialize(fresh, restored)
    const result = await verifyRestore(reference, digest, restored, actual)
    assert.equal(result.status, 'MATCH')
    assert.equal(result.applicationTables, 19)
    assert.equal(result.migration, '0007_account_security')
    assert.equal(result.ledger.accounts, 2)
    assert.equal(result.ledger.lines, 1)
    assert.equal(result.historyBatches, 1)
    assert.equal(result.favorites, 1)
    assert.equal(result.publications, 2)
    assert.equal(result.reviewCredentials, true)
    assert.equal(result.reviewTestAccounts, true)
    assert.equal(result.productionVerified, false)
    assert.equal(result.cutoverAuthorized, false)
  }
}
