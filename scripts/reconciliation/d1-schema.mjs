// D1 does not have the standalone server's odds_migrations table. Only
// recognize a materialized, isolated copy of this application's schema.
// No database URL, SQL dump or input-provided statement is executed.
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { applied, checkMigration } from '../release-inputs.mjs'

function schema(db) {
  return db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT IN ('sqlite_stat1','sqlite_stat4') ORDER BY type,name",
    )
    .all()
}

// SQL and identifiers below are derived only from repository files with pinned digests.
// Reject any schema drift (including triggers, views, absent indexes or edited constraints).
function reference(count) {
  const db = new DatabaseSync(':memory:')
  try {
    for (const [index, [tag]] of applied.slice(0, count).entries()) {
      const bytes = readFileSync(new URL('../../drizzle/' + tag + '.sql', import.meta.url))
      checkMigration(index, tag, bytes)
      db.exec(bytes.toString('utf8'))
    }
    const structure = schema(db)
    const tables = new Map()
    for (const { type, name } of structure) {
      if (type !== 'table') continue
      const columns = db.prepare('SELECT name,pk FROM pragma_table_info(?) ORDER BY cid').all(name)
      const order =
        name === 'sqlite_sequence'
          ? ['name', 'seq']
          : columns
              .filter((c) => c.pk)
              .sort((a, b) => a.pk - b.pk)
              .map((c) => c.name)
      if (
        !order.length ||
        ![name, ...columns.map((c) => c.name)].every((v) => /^[a-z_][a-z0-9_]*$/i.test(v))
      )
        throw Error('INVALID_SCHEMA')
      // Preserve storage class, 64-bit integers, invalid UTF-8 and embedded NULs.
      const fields = columns.map(
        ({ name: c }) =>
          'typeof("' +
          c +
          '"),CASE typeof("' +
          c +
          '") WHEN \'text\' THEN CAST("' +
          c +
          '" AS BLOB) ELSE "' +
          c +
          '" END',
      )
      tables.set(
        name,
        'SELECT ' +
          fields.join(',') +
          ' FROM "' +
          name +
          '" ORDER BY ' +
          order.map((c) => '"' + c + '"').join(','),
      )
    }
    return { structure, tables }
  } finally {
    db.close()
  }
}
// D1 has no migration ledger. Match one complete, pinned schema, and never
// interpret a partially restored 0007 database as the previous release.
const references = new Map()
function pinned(count) {
  if (!references.has(count)) references.set(count, reference(count))
  return references.get(count)
}
export function assertPublishedSchema(db) {
  const actual = schema(db)
  for (const count of [8, 7]) if (isDeepStrictEqual(actual, pinned(count).structure)) return count
  throw Error('D1_SCHEMA_MISMATCH')
}

// The standalone server also supports pre-publication (0005) copies. Its
// migration ledger identifies the exact expected prefix before any restore.
export function assertAccountSchema(db, count) {
  const actual = schema(db).filter(
    (row) =>
      !(row.type === 'table' && row.name === 'odds_migrations') &&
      !(row.type === 'index' && row.name === 'sqlite_autoindex_odds_migrations_1'),
  )
  if (![6, 7, 8].includes(count) || !isDeepStrictEqual(actual, pinned(count).structure))
    throw Error('ACCOUNT_SCHEMA_MISMATCH')
}

function rows(db, sql) {
  const query = db.prepare(sql)
  query.setReadBigInts(true)
  query.setReturnArrays(true)
  return query.iterate()
}

export function compareSnapshots(original, restored) {
  const migrationCount = assertPublishedSchema(original)
  if (assertPublishedSchema(restored) !== migrationCount) throw Error('D1_SCHEMA_MISMATCH')
  const expected = pinned(migrationCount)
  /** @type {Record<string, number>} */
  const counts = {}
  // Each table is compared in primary key order. A matching number of rows is insufficient.
  for (const [name, sql] of expected.tables) {
    const a = rows(original, sql)
    const b = rows(restored, sql)
    let count = 0
    try {
      for (;;) {
        const left = a.next(),
          right = b.next()
        if (left.done && right.done) break
        if (left.done || right.done || !isDeepStrictEqual(left.value, right.value))
          throw Error('D1_DATA_MISMATCH')
        count++
      }
    } finally {
      a.return?.()
      b.return?.()
    }
    counts[name] = count
  }
  return counts
}
