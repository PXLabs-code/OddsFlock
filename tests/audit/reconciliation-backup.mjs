// Only disposable, synthetic databases. Never accepts a database parameter.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  readFileSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../../scripts/vps.mjs'
import { applied } from '../../scripts/release-inputs.mjs'
import { Archive } from '../../scripts/reconciliation/archive.ts'
import { backupSnapshot, inspectSnapshot } from '../../scripts/reconciliation/backup.mjs'
import { publish, load, revoke } from '../../src/features/reconciliation/publications.ts'
import { validRankings } from '../../src/features/reconciliation/ranking.ts'
import { cohort } from '../unit/reconciliation-boards.ts'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
process.umask(0o077)
const root = mkdtempSync(join(tmpdir(), 'oddsflock-restore-'))
const file = (name) => join(root, name)
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const summary = { synthetic: true }
async function save(kind, path) {
  const receipt = await backupSnapshot(kind, path, root)
  const snapshot = join(root, receipt.directory, 'snapshot.sqlite')
  assert.equal(statSync(snapshot).mode & 0o077, 0)
  assert.equal(sha(snapshot), receipt.sha256)
  const { integrity, foreignKeys } = await inspectSnapshot(kind, snapshot, receipt.sha256)
  assert.equal(integrity, 'ok')
  assert.equal(foreignKeys, 'ok')
  const dest = file('restored-' + receipt.directory + '.sqlite')
  copyFileSync(snapshot, dest)
  await inspectSnapshot(kind, dest, receipt.sha256)
  const bad = dest + '.bad'
  copyFileSync(snapshot, bad)
  appendFileSync(bad, 'damage')
  await assert.rejects(inspectSnapshot(kind, bad, receipt.sha256))
  symlinkSync(snapshot, dest + '.link')
  await assert.rejects(inspectSnapshot(kind, dest + '.link', receipt.sha256))
  assert.equal(sha(snapshot), receipt.sha256)
  return dest
}
const account = JSON.stringify({
  capital: 1000000000,
  cash: 1000000000,
  limit: 100000000,
  realized: 0,
  plans: [],
  lots: [],
})
const read = (db, sql) => db.prepare(sql).first()
const balances = async (db) => {
  assert.equal((await read(db, 'SELECT portfolio FROM paper_accounts')).portfolio, account)
  assert.equal((await read(db, 'SELECT revision FROM paper_accounts')).revision, 7)
  assert.equal((await read(db, 'SELECT count(*) AS n FROM paper_history')).n, 1)
  assert.equal((await read(db, 'SELECT count(*) AS n FROM paper_favorites')).n, 1)
}
try {
  const path = file('synthetic-account.sqlite')
  const old = new DatabaseSync(path)
  try {
    old.exec(
      'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE odds_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)',
    )
    for (const [tag, digest] of applied.slice(0, 6)) {
      const sql = 'drizzle/' + tag + '.sql'
      assert.equal(sha(sql), digest)
      old.exec(readFileSync(sql, 'utf8'))
      old.prepare('INSERT INTO odds_migrations VALUES(?,?)').run(tag, digest)
    }
    old
      .prepare(
        "INSERT INTO paper_accounts(owner,email_tag,created,revision,portfolio) VALUES ('fixture','mock',100,7,?)",
      )
      .run(account)
    old.exec(
      "INSERT INTO paper_favorites VALUES ('fixture','item','{}',100); INSERT INTO paper_history(owner,recorded,entries) VALUES ('fixture',100,'[]')",
    )
    assert(statSync(path + '-wal').size > 0)
    await assert.rejects(backupSnapshot('evidence', path, root))
    const before = await save('accounts', path)
    const migrated = openStore(before)
    try {
      await balances(migrated)
      assert.equal((await read(migrated, 'SELECT count(*) AS n FROM pnl_publications')).n, 0)
      assert.equal((await read(migrated, 'SELECT count(*) AS n FROM odds_migrations')).n, 8)
      await migrated.batch([
        migrated.prepare("INSERT INTO paper_passwords VALUES('fixture','mock','sample',100000,100)"),
        migrated.prepare(
          "INSERT INTO paper_sessions VALUES('mock','fixture','https://example.invalid','mock',300)",
        ),
        migrated.prepare("INSERT INTO paper_password_grants VALUES('mock','fixture',200)"),
      ])
      const { frame } = cohort()
      await publish(migrated, frame, validRankings, frame.generation)
      const after = await save('accounts', before)
      const fromBackup = openStore(after)
      try {
        const status = async (db) =>
          (await load(db, [frame.stream], frame.generation, validRankings))[0].status
        assert.equal(await status(fromBackup), 'VERIFIED')
        await revoke(fromBackup, frame.stream, frame.generation, frame.generation)
        assert.equal(await status(fromBackup), 'INVALID')
        await balances(fromBackup)
        assert.equal((await read(fromBackup, 'SELECT count(*) AS n FROM paper_passwords')).n, 1)
        assert.equal((await read(fromBackup, 'SELECT count(*) AS n FROM paper_password_grants')).n, 1)
        await fromBackup.prepare('DELETE FROM paper_sessions').all()
        assert.equal((await read(fromBackup, 'SELECT count(*) AS n FROM paper_password_grants')).n, 0)
        assert.equal((await read(migrated, 'SELECT count(*) AS n FROM paper_password_grants')).n, 1)
        assert.equal(await status(migrated), 'VERIFIED')
      } finally {
        fromBackup.close()
      }
      const reopened = openStore(after)
      try {
        await balances(reopened)
        assert.equal(
          (await load(reopened, [frame.stream], frame.generation, validRankings))[0].status,
          'INVALID',
        )
      } finally {
        reopened.close()
      }
    } finally {
      migrated.close()
    }
    assert.equal(old.prepare('SELECT count(*) AS n FROM odds_migrations').get().n, 6)
    summary.accounts = {
      liveWAL: true,
      beforeAndAfter: true,
      upgrade: '0005 to 0007',
      restored: true,
      paperUnchanged: true,
      grantsRevokedWithSessions: true,
      tombstoneSurvivesRestart: true,
    }
  } finally {
    old.close()
  }

  const pubPath = file('synthetic-public.sqlite')
  const archive = new Archive(pubPath)
  try {
    const raw = new TextEncoder().encode('{"synthetic":true}')
    const id = archive.put({
      source: 'A',
      upstream: 'data-api.polymarket.com',
      request: 'fixture',
      captured: 100,
      status: 200,
      bytes: raw,
    })
    archive.enqueue('fixture', 'offline', 100)
    const job = archive.claim(100, 10)
    assert(job)
    await assert.rejects(backupSnapshot('accounts', pubPath, root))
    assert(statSync(pubPath + '-wal').size > 0)
    const copy = await save('evidence', pubPath)
    const restored = new Archive(copy)
    try {
      assert.deepEqual(restored.get(id).bytes, raw)
      assert.throws(() => restored.sql.exec('DELETE FROM artifacts'), /immutable/)
      assert.equal(restored.claim(109), undefined)
      const next = restored.claim(110)
      assert.equal(next.id, job.id)
      assert.notEqual(next.lease, job.lease)
      assert.throws(() => restored.finish(job, 'done', '', '', 111))
      restored.finish(next, 'done', '', '', 111)
      assert.equal(restored.claim(122), undefined)
      assert.equal(archive.sql.prepare('SELECT state FROM jobs').get().state, 'busy')
    } finally {
      restored.close()
    }
    summary.evidence = { liveWAL: true, rawPreserved: true, immutable: true, leaseFenced: true }
  } finally {
    archive.close()
  }
  console.log(
    JSON.stringify({
      ...summary,
      wrongDatabaseRejected: true,
      symlinksRejected: true,
      tamperRejected: true,
    }),
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
