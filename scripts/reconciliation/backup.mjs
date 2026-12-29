// Node 24, local operator only. Copy one complete SQLite snapshot (including
// committed WAL pages) into a new private directory. Never replace a database.
import { createHash } from 'node:crypto'
import {
  createReadStream,
  lstatSync,
  realpathSync,
  mkdtempSync,
  openSync,
  closeSync,
  fsyncSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync, backup } from 'node:sqlite'
import assert from 'node:assert/strict'
import { applied } from '../release-inputs.mjs'
import { assertAccountSchema, assertPublishedSchema } from './d1-schema.mjs'

function checkFile(filename) {
  const path = resolve(filename)
  assert.equal(path, realpathSync(path))
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (suffix && !file) continue
    assert(file?.isFile() && file.nlink === 1)
  }
  return path
}
function kindOf(database, kind) {
  const id = database.prepare('PRAGMA application_id').get().application_id
  const tables = new Set(
    database
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((r) => r.name),
  )
  assert(['evidence', 'accounts', 'd1-copy'].includes(kind))
  if (kind === 'd1-copy') {
    assert.equal(id, 0)
    return applied[assertPublishedSchema(database) - 1][0]
  } else if (kind === 'evidence') {
    assert.equal(id, 1347308593)
    assert(![...tables].some((name) => name.startsWith('paper_')) && !tables.has('odds_migrations'))
    for (const name of ['artifacts', 'blocks', 'jobs', 'inputs', 'assessments', 'staged', 'checkpoints'])
      assert(tables.has(name))
  } else {
    assert.equal(id, 0)
    assert(!tables.has('artifacts'))
    for (const name of ['odds_migrations', 'paper_accounts', 'paper_history', 'paper_favorites'])
      assert(tables.has(name))
    const hashes = new Map(
      database
        .prepare('SELECT tag,hash FROM odds_migrations')
        .all()
        .map((r) => [r.tag, r.hash]),
    )
    // Keep supporting the pre-publication 0005 snapshot for upgrade rehearsals.
    assert(hashes.size >= 6 && hashes.size <= applied.length)
    assert.equal(tables.has('pnl_publications'), hashes.has('0006_reconciliation'))
    for (const [tag, hash] of applied.slice(0, hashes.size)) assert.equal(hashes.get(tag), hash)
    assertAccountSchema(database, hashes.size)
    return applied[hashes.size - 1][0]
  }
}
async function checksum(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
function sync(file) {
  const handle = openSync(file, 'r')
  try {
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
}
function standalone(path) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false })
    assert(!file)
  }
}
// Only for a quiescent, independently hashed file after checkStandalone.
// A regular read-only open of a WAL-mode file can still create sidecars.
// Never apply this to the live source of a SQLite backup.
export function standaloneUri(path) {
  const uri = pathToFileURL(path)
  uri.searchParams.set('immutable', '1')
  return uri.href
}
export function assertPrivateCopy(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error('NEED_PRIVATE_COPY')
}
export async function checkStandalone(file, expected) {
  const path = checkFile(file)
  standalone(path)
  assert.match(expected, /^[0-9a-f]{64}$/)
  assert.equal(await checksum(path), expected)
  return path
}
// The expected checksum must be held separately. A checksum next to a
// snapshot alone is insufficient to establish its origin.
export async function inspectSnapshot(kind, file, expected) {
  const path = await checkStandalone(file, expected)
  if (kind === 'd1-copy' || kind === 'accounts') assertPrivateCopy(path)
  const db = new DatabaseSync(standaloneUri(path), { readOnly: true })
  let migration
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    migration = kindOf(db, kind)
    const integrity = db.prepare('PRAGMA integrity_check').all()
    assert(integrity.length === 1 && integrity[0].integrity_check === 'ok')
    if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('FOREIGN_KEY_MISMATCH')
    // Two valid, separate foreign keys can still refer to different owners.
    if (
      migration === '0007_account_security' &&
      db
        .prepare(
          'SELECT 1 FROM paper_password_grants g JOIN paper_sessions s ON s.digest=g.session_digest WHERE s.owner<>g.owner LIMIT 1',
        )
        .get()
    )
      throw Error('GRANT_OWNER_MISMATCH')
  } finally {
    db.close()
  }
  await checkStandalone(path, expected)
  return {
    kind,
    ...(migration && { migration }),
    sha256: expected,
    bytes: lstatSync(path).size,
    integrity: 'ok',
    foreignKeys: 'ok',
  }
}
export async function backupSnapshot(kind, file, root) {
  const path = checkFile(file)
  if (kind === 'd1-copy') assertPrivateCopy(path)
  assert.equal(resolve(root), realpathSync(root))
  const dir = lstatSync(root)
  assert(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid())
  assert.equal(process.umask() & 0o077, 0o077)
  const db = new DatabaseSync(path, { readOnly: true })
  let folder, destination
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=5000')
    kindOf(db, kind)
    folder = mkdtempSync(join(root, kind + '-'))
    destination = join(folder, 'snapshot.sqlite')
    await backup(db, destination)
  } finally {
    db.close()
  }
  sync(destination)
  sync(folder)
  sync(root)
  const receipt = await inspectSnapshot(kind, destination, await checksum(destination))
  return { ...receipt, directory: basename(folder) }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const [action, kind, source, value] = process.argv.slice(2)
    assert(process.argv.length === 6 && (action === 'save' || action === 'verify'))
    console.log(
      JSON.stringify(await (action === 'save' ? backupSnapshot : inspectSnapshot)(kind, source, value)),
    )
  } catch {
    console.error(
      'Backup check failed. No database was replaced. Use save <evidence|accounts|d1-copy> <source> <private-dir> or verify <kind> <standalone-file> <independent-sha256>.',
    )
    process.exitCode = 2
  }
}
