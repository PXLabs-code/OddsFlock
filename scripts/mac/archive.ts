// Local Node 24 only. No database dump, credentials or authentication events.
// Each gzip member holds UTF-8 NDJSON. The original payload / entries text
// stays a string, including its whitespace, number formatting and escapes.
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'

// A reservation survives a crash before the file or the delete transaction.
// A completed manifest and the corresponding deletes commit together.
export const archiveSchema = `
CREATE TABLE IF NOT EXISTS mac_archives (
  sha256 TEXT PRIMARY KEY NOT NULL,
  event_end INTEGER NOT NULL,
  history_end INTEGER NOT NULL,
  events INTEGER NOT NULL,
  history INTEGER NOT NULL,
  compressed TEXT,
  bytes INTEGER,
  CHECK ((compressed IS NULL) = (bytes IS NULL)),
  CHECK (events >= 0 AND history >= 0 AND events + history > 0)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS mac_archive_pending ON mac_archives((1)) WHERE compressed IS NULL;
`

type Bounds = { event: number; history: number }
type Counts = { events: number; history: number; event_end: number; history_end: number }
type Manifest = Counts & { sha256: string; compressed: string | null; bytes: number | null }
const scans = "kind IN ('CLAIMED','SCANNED','FAILED','LOST')"
const maxRows = 4096
const partSize = 8 * 1024 * 1024 // per table, at most 16 MiB before compression
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const integer = (v: number) => Number.isSafeInteger(v) && v >= 0
const empty = (): Counts => ({ events: 0, history: 0, event_end: 0, history_end: 0 })
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class ArchiveError extends Error {}
function check(ok: unknown, code = 'ARCHIVE_CORRUPT'): asserts ok {
  if (!ok) throw new ArchiveError(code)
}

function local<T>(action: () => T) {
  try {
    return action()
  } catch (error) {
    if (error instanceof ArchiveError) throw error
    // Filesystem and JSON errors can include private paths or input fragments.
    throw new ArchiveError('ARCHIVE_IO')
  }
}

function safe(s: Stats | undefined, dir = false): asserts s is Stats {
  check(
    s &&
      s.uid === process.getuid?.() &&
      (s.mode & 0o7777) === (dir ? 0o700 : 0o600) &&
      (dir ? s.isDirectory() : s.isFile() && s.nlink === 1),
    'ARCHIVE_PRIVATE',
  )
}

function opened<T>(path: string, dir: boolean, read: (fd: number, info: Stats) => T) {
  const before = stat(path)
  safe(before, dir)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    safe(info, dir)
    check(info.ino === before.ino && info.dev === before.dev, 'ARCHIVE_PRIVATE')
    return read(fd, info)
  } finally {
    closeSync(fd)
  }
}

function folder(root: string, create: boolean) {
  check(realpathSync(root) === resolve(root), 'ARCHIVE_PRIVATE')
  safe(stat(root), true)
  const path = join(root, 'archives')
  if (!stat(path)) {
    if (!create) return
    mkdirSync(path, { mode: 0o700 })
  }
  safe(stat(path), true)
  if (create) opened(root, true, fsyncSync)
  return path
}

function publicData(this: { kind?: unknown }, key: string, value: unknown) {
  const field = key.replace(/[-_]/g, '').toLowerCase()
  // Polygon inventory proofs carry a public SHA-256 evidence digest. An
  // account digest or session identifier must never enter this format.
  if (field === 'digest')
    check(
      this.kind === 'POLYGON' && typeof value === 'string' && /^sha256:[a-zA-Z0-9+/]{43}=$/.test(value),
      'ARCHIVE_CREDENTIAL',
    )
  else if (field === 'token')
    check(typeof value === 'string' && /^\d{1,78}$/.test(value), 'ARCHIVE_CREDENTIAL')
  else
    check(
      !/^(password|passwordhash|passworddigest|passwordsalt|passphrase|passwd|secret|salt|session|sessionid|sessiondigest|sessiontoken|cookie|setcookie|authorization|bearer|apikey|privatekey|credentials|accesstoken|refreshtoken|email|emailtag|invitation)$/.test(
        field,
      ),
      'ARCHIVE_CREDENTIAL',
    )
  return value
}

// Only these two schemas contain archive data. Fail closed on a new column,
// a credential mistakenly copied into a receipt, or non-roundtrippable text.
function source(db: DatabaseSync, through: Bounds, validate = true) {
  const rows: Buffer[] = []
  const counts = empty()
  for (const event of [true, false]) {
    const table = event ? 'paper_test_events' : 'paper_history'
    const field = event ? 'payload' : 'entries'
    const columns = db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid').all(table)
    check(
      columns.map((c) => c.name).join() === 'id,owner,recorded,' + (event ? 'kind,payload' : 'entries'),
      'ARCHIVE_SCHEMA',
    )
    const select = db.prepare(`SELECT id,recorded,${event ? 'kind,' : ''}
      CASE WHEN typeof(owner)='text' AND length(CAST(owner AS BLOB)) <= 512 THEN CAST(owner AS BLOB) END AS owner,
      CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB)) <= ? THEN CAST(${field} AS BLOB) END AS body
      FROM ${table} WHERE id<=? ${event ? 'AND ' + scans : ''} ORDER BY id LIMIT ?`)
    let size = 0
    for (const row of select.iterate(partSize, event ? through.event : through.history, maxRows)) {
      const { id, recorded } = row
      check(
        typeof id === 'number' &&
          integer(id) &&
          id > 0 &&
          typeof recorded === 'number' &&
          integer(recorded) &&
          row.owner instanceof Uint8Array &&
          row.body instanceof Uint8Array,
        'ARCHIVE_SOURCE',
      )
      const owner = decoder.decode(row.owner)
      const body = decoder.decode(row.body)
      check(owner && !/[\s@\0]/.test(owner), 'ARCHIVE_SOURCE')
      if (validate) JSON.parse(body, publicData)
      const record = event
        ? { table, id, owner, recorded, kind: row.kind, payload: body }
        : { table, id, owner, recorded, entries: body }
      const line = Buffer.from(JSON.stringify(record) + '\n')
      check(line.length <= partSize, 'ARCHIVE_ROW_SIZE')
      if (size + line.length > partSize) break
      rows.push(line)
      size += line.length
      if (event) {
        counts.events++
        counts.event_end = id
      } else {
        counts.history++
        counts.history_end = id
      }
    }
  }
  return { raw: Buffer.concat(rows), counts }
}

function filePath(dir: string, m: Manifest) {
  check(/^[0-9a-f]{64}$/.test(m.sha256))
  return join(dir, m.sha256 + '.ndjson.gz')
}

function inspect(path: string, m: Manifest) {
  const zipped = opened(path, false, (fd, info) => {
    check(info.size > 0 && info.size <= partSize * 2 + 65536)
    const data = readFileSync(fd)
    check(data.length === info.size)
    return data
  })
  const compressed = hash(zipped)
  if (m.compressed !== null) check(m.bytes === zipped.length && m.compressed === compressed)
  let raw
  try {
    raw = gunzipSync(zipped, { maxOutputLength: partSize * 2 })
  } catch {
    throw new ArchiveError('ARCHIVE_CORRUPT')
  }
  check(hash(raw) === m.sha256)
  const counts = empty()
  let from = 0
  while (from < raw.length) {
    const end = raw.indexOf(10, from)
    check(end > from && end - from < partSize)
    const { table, id } = JSON.parse(decoder.decode(raw.subarray(from, end)))
    check(integer(id))
    if (table === 'paper_test_events') {
      check(id > counts.event_end && counts.history === 0)
      counts.events++
      counts.event_end = id
    } else {
      check(table === 'paper_history' && id > counts.history_end)
      counts.history++
      counts.history_end = id
    }
    from = end + 1
  }
  for (const k of Object.keys(counts) as (keyof Counts)[]) check(counts[k] === m[k])
  return { compressed, bytes: zipped.length }
}

function publish(dir: string, m: Manifest, raw: Buffer) {
  const path = filePath(dir, m)
  const tmp = path + '.tmp'
  if (!stat(path)) {
    // Only the reserved scratch name is replaceable after an interrupted
    // write. A published file, even an invalid one, is never overwritten.
    const previous = stat(tmp)
    if (previous) {
      safe(previous)
      unlinkSync(tmp)
    }
    const fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      safe(fstatSync(fd))
      writeFileSync(fd, gzipSync(raw, { level: 1 }))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    safe(stat(tmp))
    check(!stat(path), 'ARCHIVE_EXISTS')
    renameSync(tmp, path)
  }
  check(!stat(tmp), 'ARCHIVE_SCRATCH')
  opened(dir, true, fsyncSync)
  return inspect(path, m)
}

/** Move one bounded shard, or resume the one interrupted transaction first. */
export function archive(db: DatabaseSync, dir: string, through: Bounds): number {
  return local(() => {
    check(!db.isTransaction && integer(through.event) && integer(through.history), 'ARCHIVE_INPUT')
    const path = folder(dir, true)!
    let m = db.prepare('SELECT * FROM mac_archives WHERE compressed IS NULL').get() as
      Manifest | undefined
    const resuming = !!m
    if (!m) {
      const { raw, counts } = source(db, through)
      if (!raw.length) return 0
      m = { ...counts, sha256: hash(raw), compressed: null, bytes: null }
      db.prepare(
        'INSERT INTO mac_archives(sha256,event_end,history_end,events,history) VALUES(?,?,?,?,?)',
      ).run(m.sha256, m.event_end, m.history_end, m.events, m.history)
    }
    check(m.event_end <= through.event && m.history_end <= through.history, 'ARCHIVE_WATERMARK')
    db.exec('BEGIN IMMEDIATE')
    try {
      // Re-read under the write lock. Also protects a reserved shard against
      // missing or changed rows when resuming after a process restart.
      const { raw } = source(db, { event: m.event_end, history: m.history_end }, resuming)
      check(hash(raw) === m.sha256, 'ARCHIVE_CHANGED')
      const { compressed, bytes } = publish(path, m, raw)
      check(
        db.prepare(`DELETE FROM paper_test_events WHERE id<=? AND ${scans}`).run(m.event_end).changes ===
          m.events,
      )
      check(db.prepare('DELETE FROM paper_history WHERE id<=?').run(m.history_end).changes === m.history)
      check(
        db
          .prepare('UPDATE mac_archives SET compressed=?, bytes=? WHERE sha256=? AND compressed IS NULL')
          .run(compressed, bytes, m.sha256).changes === 1,
      )
      db.exec('COMMIT')
      return m.events + m.history
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  })
}

/** Read-only verification. A pending reservation still has its rows in SQLite. */
export function verifyArchives(db: DatabaseSync, dir: string) {
  return local(() => {
    const path = folder(dir, false)
    const files = new Set(path ? readdirSync(path) : [])
    // Opening this directory in Finder can create a display preferences file.
    // It is never read or modified. Keep rejecting links and unknown evidence.
    if (path && files.delete('.DS_Store')) {
      const info = stat(join(path, '.DS_Store'))
      check(info?.isFile() && info.uid === process.getuid?.() && info.nlink === 1, 'ARCHIVE_PRIVATE')
    }
    const totals = { files: 0, events: 0, history: 0, bytes: 0, pending: 0 }
    for (const row of db.prepare('SELECT * FROM mac_archives').iterate()) {
      const m = row as Manifest
      check(path, 'ARCHIVE_MISSING')
      const file = filePath(path, m)
      const name = m.sha256 + '.ndjson.gz'
      if (m.compressed === null) {
        totals.pending++
        const { raw } = source(db, { event: m.event_end, history: m.history_end })
        check(hash(raw) === m.sha256, 'ARCHIVE_CHANGED')
        check(!files.has(name) || !files.has(name + '.tmp'), 'ARCHIVE_SCRATCH')
        if (files.delete(name + '.tmp')) safe(stat(file + '.tmp'))
        if (files.delete(name)) inspect(file, m)
        continue
      }
      check(files.delete(name), 'ARCHIVE_MISSING')
      const { bytes } = inspect(file, m)
      totals.files++
      totals.events += m.events
      totals.history += m.history
      totals.bytes += bytes
    }
    check(files.size === 0, 'ARCHIVE_UNKNOWN_FILE')
    return totals
  })
}
