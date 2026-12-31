import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { checkJournal, checkMigration } from '../release-inputs.mjs'
import type { Database, Statement } from '@/database/store'

// A batch must have the same single-writer semantics as the D1/VPS adapters.
// Never hold a transaction across a network request or a timer.
export function transaction<T>(db: DatabaseSync, work: () => T, read = false): T {
  db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

type Bound = Statement & { execute: () => { results: unknown[] } }
export function adapter(db: DatabaseSync): Database {
  function prepare(sql: string, values: (string | number)[] = []): Bound {
    const execute = () => ({ results: db.prepare(sql).all(...values) })
    return {
      bind: (...args) => prepare(sql, args),
      first: async <T>() => (execute().results[0] as T | undefined) ?? null,
      all: async <T>() => ({ results: execute().results as T[] }),
      execute,
    }
  }
  return {
    prepare,
    batch: async (statements) =>
      transaction(db, () => statements.map((statement) => (statement as Bound).execute())),
  }
}

function migrations() {
  const read = (name: string) => readFileSync(new URL('../../drizzle/' + name, import.meta.url), 'utf8')
  const journal = JSON.parse(read('meta/_journal.json'))
  if (journal.dialect !== 'sqlite' || !Array.isArray(journal.entries) || !journal.entries.length)
    throw Error('MAC_JOURNAL')
  checkJournal(journal)
  const tags = new Set<string>()
  return journal.entries.map(({ tag, idx }: { tag: string; idx: number }, index: number) => {
    if (idx !== index || !/^\d{4}_[\w-]+$/.test(tag) || tags.has(tag)) throw Error('MAC_JOURNAL')
    tags.add(tag)
    const sql = read(tag + '.sql')
    checkMigration(index, tag, sql)
    return { tag, sql, hash: createHash('sha256').update(sql).digest('hex') }
  })
}

// Only provision an empty, dedicated database. Never auto-upgrade an active
// observation or attach the Mac tables to a pre-existing website database.
export function migrate(db: DatabaseSync) {
  transaction(db, () => {
    if (db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw Error('MAC_NOT_EMPTY')
    db.exec('CREATE TABLE mac_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)')
    for (const { tag, hash, sql } of migrations()) {
      db.exec(sql)
      db.prepare('INSERT INTO mac_migrations(tag,hash) VALUES(?,?)').run(tag, hash)
    }
    db.exec("CREATE INDEX mac_stopped ON paper_test_events(owner) WHERE kind='STOPPED'")
  })
}

export function checkMigrations(db: DatabaseSync) {
  const expected = migrations()
  const rows = db.prepare('SELECT tag,hash FROM mac_migrations ORDER BY rowid').all()
  if (
    rows.length !== expected.length ||
    rows.some((r, i) => r.tag !== expected[i].tag || r.hash !== expected[i].hash)
  )
    throw Error('MAC_MIGRATION_MISMATCH')
}
