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
import { fileURLToPath } from 'node:url'
import { DatabaseSync, backup } from 'node:sqlite'
import assert from 'node:assert/strict'
import { applied } from '../release-inputs.mjs'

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
  assert(['evidence', 'accounts'].includes(kind))
  if (kind === 'evidence') {
    assert.equal(id, 1347308593)
    assert(!tables.has('paper_accounts') && !tables.has('odds_migrations'))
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
    for (const [tag, hash] of applied) assert.equal(hashes.get(tag), hash)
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
  for (const suffix of ['-journal', '-wal']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false })
    assert(!file || file.size === 0)
  }
}
// The expected checksum must be held separately. A checksum next to a
// snapshot alone is insufficient to establish its origin.
export async function inspectSnapshot(kind, file, expected) {
  const path = checkFile(file)
  standalone(path)
  assert.match(expected, /^[0-9a-f]{64}$/)
  assert.equal(await checksum(path), expected)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    kindOf(db, kind)
    const integrity = db.prepare('PRAGMA integrity_check').all()
    assert(integrity.length === 1 && integrity[0].integrity_check === 'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally {
    db.close()
  }
  standalone(path)
  assert.equal(await checksum(path), expected)
  return { kind, sha256: expected, bytes: lstatSync(path).size, integrity: 'ok', foreignKeys: 'ok' }
}
export async function backupSnapshot(kind, file, root) {
  const path = checkFile(file)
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
      'Backup check failed. No database was replaced. Use save <evidence|accounts> <source> <private-dir> or verify <kind> <standalone-file> <independent-sha256>.',
    )
    process.exitCode = 2
  }
}
