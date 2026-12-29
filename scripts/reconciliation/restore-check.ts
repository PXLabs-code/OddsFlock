// Compare two independently materialized SQLite files from the same D1 checkpoint.
// No production binding, credentials, SQL import, output files or switching database.
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { assertLedger } from '@/features/copy-trading/engine'
import { passed, reconcile } from '../reconcile-paper.mjs'
import { assertPrivateCopy, checkStandalone, inspectSnapshot, standaloneUri } from './backup.mjs'
import { compareSnapshots } from './d1-schema.mjs'

function compare(source: string, restored: string) {
  const original = new DatabaseSync(standaloneUri(source), { readOnly: true })
  try {
    const copy = new DatabaseSync(standaloneUri(restored), { readOnly: true })
    try {
      for (const db of [original, copy])
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN')
      const counts = compareSnapshots(original, copy)
      let staleLeases = !!copy
        .prepare("SELECT 1 FROM discovery_cache WHERE lease<>0 OR owner<>'' LIMIT 1")
        .get()
      for (const row of copy.prepare('SELECT portfolio,lease FROM paper_accounts').iterate()) {
        if (typeof row.portfolio !== 'string') throw Error('INVALID_PORTFOLIO')
        assertLedger(JSON.parse(row.portfolio))
        if (row.lease !== 0) staleLeases = true
      }
      return {
        applicationTables: Object.keys(counts).length - 1,
        emptyAccounts: counts.paper_accounts === 0,
        historyBatches: counts.paper_history,
        favorites: counts.paper_favorites,
        publications: counts.pnl_publications,
        reviewLeases: staleLeases,
        reviewCredentials: !!(
          counts.wallet_logins ||
          counts.paper_sessions ||
          counts.paper_verification ||
          counts.paper_passwords ||
          counts.paper_password_grants
        ),
        reviewTestAccounts: !!(counts.paper_test_accounts || counts.paper_test_events),
      }
    } finally {
      copy.close()
    }
  } finally {
    original.close()
  }
}

export async function verifyRestore(
  file: string,
  expected: string,
  candidate: string,
  candidateHash: string,
) {
  const source = resolve(file),
    restored = resolve(candidate)
  assertPrivateCopy(source)
  assertPrivateCopy(restored)
  if (source === restored) throw Error('NEED_TWO_COPIES')
  const { migration } = await inspectSnapshot('d1-copy', source, expected)
  await inspectSnapshot('d1-copy', restored, candidateHash)
  const comparison = compare(source, restored)
  const ledger = reconcile(standaloneUri(restored))
  await checkStandalone(source, expected)
  await checkStandalone(restored, candidateHash)
  return {
    scope: 'OFFLINE_D1_COPIES',
    migration,
    status: passed(ledger) ? 'MATCH' : 'UNRECONCILED',
    productionVerified: false,
    cutoverAuthorized: false,
    ...comparison,
    ledger,
  }
}

// Do not print exceptions, parameters, file paths, database values or digests.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const [flag, file, hash, copy, digest] = process.argv.slice(2)
    if (flag !== '--read-only' || process.argv.length !== 7) throw Error('USAGE')
    const result = await verifyRestore(file, hash, copy, digest)
    console.log(JSON.stringify(result))
    if (result.status !== 'MATCH') process.exitCode = 2
  } catch (error) {
    const messages = [
      'D1_DATA_MISMATCH',
      'D1_SCHEMA_MISMATCH',
      'GRANT_OWNER_MISMATCH',
      'NEED_PRIVATE_COPY',
      'NEED_TWO_COPIES',
      'UNBALANCED',
      'MIGRATION_CHANGED',
      'USAGE',
    ]
    const reason =
      error instanceof Error && messages.includes(error.message) ? error.message : 'UNVERIFIABLE'
    console.log(
      JSON.stringify({
        scope: 'OFFLINE_D1_COPIES',
        status: 'BLOCKED',
        reason,
        productionVerified: false,
        cutoverAuthorized: false,
      }),
    )
    process.exitCode = 2
  }
}
