import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { applied, checkJournal, checkMigration } from '../../scripts/release-inputs.mjs'
import { inspectSnapshot } from '../../scripts/reconciliation/backup.mjs'
import { verifyRestore } from '../../scripts/reconciliation/restore-check'

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const marker = 'synthetic-private-field'
function copies(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'oddsflock-offline-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const a = join(root, 'reference.sqlite'),
    b = join(root, 'restored.sqlite')
  const db = new DatabaseSync(a)
  const target = { source: 'wallet', address: '0x' + '2'.repeat(40), name: 'Example' }
  const key = 'wallet-' + target.address
  const account = {
    capital: 1000000000,
    cash: 975000000,
    realized: 0,
    limit: 100000000,
    plans: [
      {
        target,
        signalVersion: 'orders-v1',
        since: 10,
        checked: 40,
        paused: false,
        seen: [],
        bursts: {},
        rules: { capital: 1000, mode: 'fixed', value: 25, cap: 50, sync: true },
      },
    ],
    lots: [
      {
        target: key,
        asset: '22',
        market: 'example',
        title: 'Example',
        outcome: 'Yes',
        shares: 50000000,
        cost: 25000000,
        bid: null,
        marked: 42,
      },
    ],
  }
  const history = [
    {
      action: '跟随买入',
      target: key,
      sourceId: 'id',
      asset: '22',
      market: 'example',
      shares: 50000000,
      amount: 25000000,
      basis: 25000000,
      cashAfter: 975000000,
      gain: 0,
    },
  ]
  try {
    for (const [tag] of applied) db.exec(readFileSync('drizzle/' + tag + '.sql', 'utf8'))
    for (const owner of ['first', 'second']) {
      db.prepare(
        'INSERT INTO paper_accounts(owner,email_tag,created,portfolio,revision) VALUES(?,?,1,?,7)',
      ).run(owner, marker + owner, JSON.stringify(account))
      db.prepare('INSERT INTO paper_history(owner,recorded,entries) VALUES(?,42,?)').run(
        owner,
        JSON.stringify(history),
      )
      db.prepare('INSERT INTO paper_favorites VALUES(?,?,?,12)').run(owner, key, JSON.stringify(target))
    }
    db.prepare("INSERT INTO paper_sessions VALUES(?,'first','https://example.invalid','mock',300)").run(
      marker,
    )
    db.prepare("INSERT INTO pnl_publications VALUES('board/month',100,90,110,?,'{}',101)").run(
      '0'.repeat(64),
    )
    db.exec(
      "INSERT INTO discovery_cache(cache_key,payload,revision) VALUES('k',CAST(x'610062' AS TEXT),9007199254740992)",
    )
  } finally {
    db.close()
  }
  chmodSync(a, 0o600)
  copyFileSync(a, b)
  const change = (sql: string, file = b) => {
    const db = new DatabaseSync(file)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }
  const check = () => verifyRestore(a, sha(a), b, sha(b))
  return { a, b, root, check, change }
}
test('restore compares all deployed tables and sequence, and replays each owner without returning identities', async (t) => {
  const { a, b, change, check } = copies(t)
  change('PRAGMA user_version=19;VACUUM')
  assert.notEqual(sha(a), sha(b))
  const result = await check()
  assert.equal(result.status, 'MATCH')
  assert.equal(result.applicationTables, 15)
  assert.equal(result.ledger.accounts, 2)
  assert.equal(result.ledger.lines, 2)
  assert.equal(result.historyBatches, 2)
  assert.equal(result.favorites, 2)
  assert.equal(result.reviewCredentials, true)
  assert.equal(result.productionVerified, false)
  assert.equal(result.cutoverAuthorized, false)
  assert(!JSON.stringify(result).includes(marker))
  await assert.rejects(inspectSnapshot('accounts', a, sha(a)))
})
test('standalone WAL files with escaped paths produce no files, and cache leases require review', async (t) => {
  const { a, root, change } = copies(t)
  change("PRAGMA journal_mode=WAL; UPDATE discovery_cache SET owner='pending'", a)
  const b = join(root, 'copy ?#%.sqlite')
  copyFileSync(a, b)
  const before = readdirSync(root)
  const result = await verifyRestore(a, sha(a), b, sha(b))
  assert.equal(result.status, 'MATCH')
  assert.equal(result.reviewLeases, true)
  assert.equal(result.emptyAccounts, false)
  assert.deepEqual(readdirSync(root), before)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(b + suffix, '')
    await assert.rejects(verifyRestore(a, sha(a), b, sha(b)))
    rmSync(b + suffix)
  }
})
test('equal counts do not hide permutations, lost revocations, typed data changes or changed sequence', async (t) => {
  const { a, b, change, check } = copies(t)
  for (const sql of [
    "UPDATE paper_accounts SET revision=revision-1 WHERE owner='first'",
    "UPDATE paper_history SET owner='second' WHERE owner='first'",
    "UPDATE paper_favorites SET profile='{}'",
    'UPDATE paper_sessions SET expires=expires+1',
    'UPDATE pnl_publications SET revoked=NULL',
    "UPDATE sqlite_sequence SET seq=seq+1 WHERE name='paper_history'",
    'UPDATE discovery_cache SET revision=9007199254740993',
    "UPDATE discovery_cache SET payload=CAST(x'610063' AS TEXT)",
    "UPDATE discovery_cache SET payload=x'610062'",
    "DELETE FROM paper_history WHERE owner='second'",
  ]) {
    copyFileSync(a, b)
    change(sql)
    await assert.rejects(check(), /D1_DATA_MISMATCH/, sql)
  }
})
test('restores reject missing indexes, wrong files and credentials, live sidecars and changed table definitions', async (t) => {
  const { a, b, change, check, root } = copies(t)
  await assert.rejects(verifyRestore(a, sha(a), a, sha(a)), /NEED_TWO_COPIES/)
  await assert.rejects(verifyRestore(a, 'a'.repeat(64), b, sha(b)))
  for (const sql of [
    'DROP INDEX paper_due',
    'DROP TABLE pnl_publications',
    'ALTER TABLE paper_accounts ADD COLUMN extra TEXT',
    'CREATE VIEW unexpected AS SELECT * FROM paper_sessions',
  ]) {
    copyFileSync(a, b)
    change(sql)
    await assert.rejects(check(), /D1_SCHEMA_MISMATCH/)
  }
  const link = join(root, 'soft')
  symlinkSync(a, link)
  await assert.rejects(verifyRestore(link, sha(a), b, sha(b)), /NEED_PRIVATE_COPY/)
  copyFileSync(a, b)
  chmodSync(b, 0o644)
  await assert.rejects(check(), /NEED_PRIVATE_COPY/)
  chmodSync(b, 0o600)
  writeFileSync(b + '-wal', 'not standalone')
  await assert.rejects(check())
  linkSync(a, join(root, 'hard'))
  await assert.rejects(check(), /NEED_PRIVATE_COPY/)
})
test('a byte-identical copy cannot excuse missing history or a broken cash identity', async (t) => {
  const { a, b, change, check } = copies(t)
  change("DELETE FROM paper_history WHERE owner='first'", a)
  copyFileSync(a, b)
  const x = await check()
  assert.equal(x.status, 'UNRECONCILED')
  assert.equal(x.ledger.historyMismatch, 1)
  change("UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.cash',0)", a)
  copyFileSync(a, b)
  await assert.rejects(check(), /UNBALANCED/)
})
test('D1 backup and validation commands redact all personal data on mismatch', async (t) => {
  const { a, root } = copies(t)
  const save = spawnSync(
    process.execPath,
    ['scripts/reconciliation/backup.mjs', 'save', 'd1-copy', a, root],
    { encoding: 'utf8' },
  )
  assert.equal(save.status, 0)
  const result = JSON.parse(save.stdout)
  const path = join(root, result.directory, 'snapshot.sqlite')
  assert.equal(result.sha256, sha(path))
  const check = () =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'scripts/reconciliation/restore-check.ts',
        '--read-only',
        a,
        sha(a),
        path,
        sha(path),
      ],
      { encoding: 'utf8' },
    )
  assert.equal(check().status, 0)
  const db = new DatabaseSync(path)
  db.exec("UPDATE paper_sessions SET label='changed'")
  db.close()
  const error = check()
  assert.equal(error.status, 2)
  assert.equal(JSON.parse(error.stdout).reason, 'D1_DATA_MISMATCH')
  for (const secret of [root, marker, 'first', 'second', sha(a)])
    assert(!(error.stderr + error.stdout).includes(secret))
})
test('the entire deployed migration prefix and its timestamps are immutable', () => {
  const j = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'))
  checkJournal(j)
  assert.equal(applied[6][0], '0006_reconciliation')
  for (const [i, [tag]] of applied.entries()) {
    const path = 'drizzle/' + tag + '.sql',
      sql = readFileSync(path)
    checkMigration(i, path, sql)
    assert.throws(
      () => checkMigration(i, path, Buffer.concat([sql, Buffer.of(32)])),
      /Modified applied migration/,
    )
    const edited = structuredClone(j)
    edited.entries[i].when++
    assert.throws(() => checkJournal(edited), /Modified applied journal entry/)
  }
})
