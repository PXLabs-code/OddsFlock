import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { archive, archiveSchema, verifyArchives } from '../../scripts/mac/archive'

const through = { event: 50, history: 50 }
const blank = { files: 0, events: 0, history: 0, bytes: 0, pending: 0 }
const receipt = ' { "amount": 1.23000, "message": "中文\\u0301", "stamp": 9007199254740993 }\n'
const privateValue = 'fixture-never-export'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'oddsflock-archive-'))
  const files = join(dir, 'archives')
  const file = join(dir, 'local.sqlite')
  const open = () => {
    const db = new DatabaseSync(file)
    db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000',
    )
    return db
  }
  let db = open()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TABLE paper_test_events(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT,recorded INTEGER,kind TEXT,payload TEXT);
    CREATE TABLE paper_history(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT,recorded INTEGER,entries TEXT);
    CREATE TABLE paper_sessions(digest TEXT);
    ${archiveSchema}
  `)
  db.prepare('INSERT INTO paper_sessions VALUES(?)').run(privateValue)
  const event = (kind: string, data = receipt) =>
    db
      .prepare("INSERT INTO paper_test_events(owner,recorded,kind,payload) VALUES('test:1',100,?,?)")
      .run(kind, data)
  const history = () =>
    db
      .prepare("INSERT INTO paper_history(owner,recorded,entries) VALUES('test:1',100,?)")
      .run('[' + receipt + ']')
  const list = () => readdirSync(files).map((name) => join(files, name))
  const run = (to = through) => archive(db, dir, to)
  const verify = () => verifyArchives(db, dir)
  const restart = () => {
    db.close()
    db = open()
  }
  const failDelete = () => {
    event('CLAIMED')
    history()
    db.exec(
      "CREATE TEMP TRIGGER refuse BEFORE DELETE ON paper_history BEGIN SELECT RAISE(ABORT,'fixture'); END",
    )
    assert.throws(() => run(), /ARCHIVE_IO/)
    assert(!db.isTransaction)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_test_events').get()?.n, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_history').get()?.n, 1)
    restart()
    return list()[0]
  }
  return {
    get db() {
      return db
    },
    dir,
    files,
    list,
    event,
    history,
    run,
    verify,
    failDelete,
  }
}

test('archive moves only summarized scan receipts and history, preserving every original field', (t) => {
  const f = fixture(t)
  assert.deepEqual(f.verify(), blank)
  f.event('ENROLLED')
  f.event('PASSWORD_LOGIN', JSON.stringify({ session: privateValue }))
  f.event('FOLLOW')
  for (const kind of [
    'CLAIMED',
    'SCANNED',
    'FAILED',
    'LOST',
    'STOPPED',
    'ADJUST',
    'PAUSE',
    'REMOVE',
    'CLOSE',
    'FUTURE',
  ])
    f.event(kind)
  f.history()
  f.history()
  const expected = [
    ...f.db
      .prepare("SELECT 'paper_test_events' AS 'table', * FROM paper_test_events WHERE id BETWEEN 4 AND 7")
      .all(),
    ...f.db.prepare("SELECT 'paper_history' AS 'table', * FROM paper_history").all(),
  ].map((row) => ({ ...row }))
  assert.equal(f.run({ event: 5, history: 1 }), 3)
  assert.equal(f.verify().events, 2)
  assert.equal(f.verify().history, 1)
  assert.equal(f.run(), 3)
  assert.equal(f.run(), 0)
  assert.deepEqual(
    f.db
      .prepare('SELECT kind FROM paper_test_events ORDER BY id')
      .all()
      .map((r) => r.kind),
    ['ENROLLED', 'PASSWORD_LOGIN', 'FOLLOW', 'STOPPED', 'ADJUST', 'PAUSE', 'REMOVE', 'CLOSE', 'FUTURE'],
  )
  assert.equal(lstatSync(f.files).mode & 0o777, 0o700)
  let bytes = 0
  const rows = f.list().flatMap((path) => {
    assert.equal(lstatSync(path).mode & 0o777, 0o600)
    const compressed = readFileSync(path)
    bytes += compressed.length
    const raw = gunzipSync(compressed)
    const sha = createHash('sha256').update(raw).digest('hex')
    assert.equal(path, join(f.files, sha + '.ndjson.gz'))
    assert(!raw.includes(privateValue))
    return raw
      .toString()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
  })
  assert.deepEqual(
    rows.sort((a, b) => b.table.localeCompare(a.table) || a.id - b.id),
    expected,
  )
  assert.deepEqual(f.verify(), { files: 2, events: 4, history: 2, bytes, pending: 0 })
  assert.equal(f.history().lastInsertRowid, 3)
})

test('failed deletion rolls back both tables, restart resumes exactly the reservation before any new rows', (t) => {
  const f = fixture(t)
  const file = f.failDelete()
  const inode = lstatSync(file).ino
  assert.deepEqual(f.verify(), { ...blank, pending: 1 })
  f.event('SCANNED')
  f.history()
  assert.throws(() => f.run({ event: 0, history: 1 }), /ARCHIVE_WATERMARK/)
  f.db.exec('UPDATE paper_history SET recorded=99 WHERE id=1')
  assert.throws(() => f.verify(), /ARCHIVE_CHANGED/)
  assert.throws(() => f.run(), /ARCHIVE_CHANGED/)
  f.db.exec('UPDATE paper_history SET recorded=100 WHERE id=1')
  assert.equal(f.run(), 2)
  assert.equal(lstatSync(file).ino, inode)
  assert.equal(f.verify().files, 1)
  assert.equal(f.run(), 2)
  assert.equal(f.verify().files, 2)
  assert.equal(f.verify().pending, 0)
})

test('a partial scratch write is retryable, a corrupt published shard is never overwritten', (t) => {
  const f = fixture(t)
  const file = f.failDelete()
  writeFileSync(file, 'partial')
  assert.throws(() => f.verify(), /ARCHIVE_/)
  assert.throws(() => f.run(), /ARCHIVE_/)
  assert.equal(readFileSync(file, 'utf8'), 'partial')
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM paper_history').get()?.n, 1)
  renameSync(file, file + '.tmp')
  assert.equal(f.verify().pending, 1)
  assert.equal(f.run(), 2)
  assert.deepEqual(f.list(), [file])
  assert.equal(f.verify().files, 1)
})

test('verification detects altered compressed bytes, incorrect row counts, missing and untracked files', (t) => {
  const f = fixture(t)
  f.event('LOST')
  f.run()
  const [file] = f.list()
  const data = readFileSync(file)
  writeFileSync(file, Buffer.concat([data, Buffer.alloc(1)]))
  assert.throws(() => f.verify(), /ARCHIVE_CORRUPT/)
  writeFileSync(file, data)
  f.db.exec('UPDATE mac_archives SET events=2')
  assert.throws(() => f.verify(), /ARCHIVE_CORRUPT/)
  f.db.exec('UPDATE mac_archives SET events=1')
  writeFileSync(file + '.extra', data)
  assert.throws(() => f.verify(), /ARCHIVE_UNKNOWN_FILE/)
  unlinkSync(file)
  assert.throws(() => f.verify(), /ARCHIVE_MISSING/)
})

test('Finder metadata does not invalidate an archive, but a linked substitute does', (t) => {
  const f = fixture(t)
  f.event('LOST')
  f.run()
  const [file] = f.list()
  const prefs = join(f.files, '.DS_Store')
  writeFileSync(prefs, 'display settings')
  assert.equal(f.verify().files, 1)
  assert.equal(readFileSync(prefs, 'utf8'), 'display settings')
  unlinkSync(prefs)
  symlinkSync(file, prefs)
  assert.throws(() => f.verify(), /ARCHIVE_PRIVATE/)
  unlinkSync(prefs)
  linkSync(file, prefs)
  assert.throws(() => f.verify(), /ARCHIVE_PRIVATE/)
})

test('parent, child, published and scratch paths must remain private and unlinked', (t) => {
  const f = fixture(t)
  const other = join(f.dir, 'elsewhere')
  mkdirSync(other, { mode: 0o700 })
  chmodSync(f.dir, 0o750)
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  chmodSync(f.dir, 0o700)
  symlinkSync(other, f.files)
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  unlinkSync(f.files)
  const file = f.failDelete()
  const kept = join(other, 'kept')
  chmodSync(f.files, 0o755)
  assert.throws(() => f.verify(), /ARCHIVE_PRIVATE/)
  chmodSync(f.files, 0o700)
  chmodSync(file, 0o640)
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  chmodSync(file, 0o600)
  linkSync(file, kept)
  assert.throws(() => f.verify(), /ARCHIVE_PRIVATE/)
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  unlinkSync(file)
  symlinkSync(kept, file)
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  renameSync(file, file + '.tmp')
  assert.throws(() => f.run(), /ARCHIVE_PRIVATE/)
  assert(lstatSync(file + '.tmp').isSymbolicLink())
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM paper_test_events').get()?.n, 1)
})

test('invalid watermarks, unexpected credential fields and schema drift cannot move the source', (t) => {
  const f = fixture(t)
  f.event('SCANNED', JSON.stringify({ traces: [{ session_digest: privateValue }] }))
  assert.throws(() => f.run({ event: 1.1, history: -1 }), /ARCHIVE_INPUT/)
  assert.throws(() => f.run(), /ARCHIVE_CREDENTIAL/)
  assert.deepEqual(f.list(), [])
  f.db.exec('ALTER TABLE paper_test_events ADD COLUMN extra TEXT')
  assert.throws(() => f.run(), /ARCHIVE_SCHEMA/)
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM paper_test_events').get()?.n, 1)
})

test('only the public Polygon proof may carry a digest, asset IDs are not authentication tokens', (t) => {
  const f = fixture(t)
  const digest = 'sha256:' + createHash('sha256').update('proof').digest('base64')
  const inventoryProof = { kind: 'POLYGON', digest }
  f.event('SCANNED', JSON.stringify({ traces: [{ events: [{ token: '12345', inventoryProof }] }] }))
  assert.equal(f.run(), 1)
  assert.equal(f.verify().events, 1)
  for (const data of [{ digest }, { token: privateValue }, { passwordHash: privateValue }]) {
    f.event('FAILED', JSON.stringify(data))
    assert.throws(() => f.run(), /ARCHIVE_CREDENTIAL/)
    f.db.exec('DELETE FROM paper_test_events')
  }
  assert.equal(f.verify().files, 1)
})

test('each shard has a bounded row count and later passes drain the remaining rows', (t) => {
  const f = fixture(t)
  f.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4097)
    INSERT INTO paper_test_events(owner,recorded,kind,payload) SELECT 'test:1',i,'CLAIMED','{}' FROM n`)
  const end = { event: 4097, history: 0 }
  assert.equal(f.run(end), 4096)
  assert.equal(f.run(end), 1)
  assert.equal(f.run(end), 0)
  assert.equal(f.verify().events, 4097)
})
