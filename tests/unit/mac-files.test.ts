import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { folder, lock, privatePath, publish, read, save, writeReport } from '../../scripts/mac/files'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'oddsflock-files-'))
  const before = { HOME: process.env.HOME, ODDSFLOCK_MAC_DIR: process.env.ODDSFLOCK_MAC_DIR }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('default and custom directories are private, canonical, outside repositories and opt-in', (t) => {
  const dir = fixture(t)
  process.env.HOME = dir
  delete process.env.ODDSFLOCK_MAC_DIR
  assert.equal(homedir(), dir)
  assert.throws(() => folder(), /MAC_NO_DIRECTORY/)
  const path = join(dir, 'Library', 'Application Support', 'OddsFlock', 'Follow-30d')
  assert.equal(folder(true), path)
  assert.equal(folder(), path)
  assert.equal(lstatSync(path).mode & 0o777, 0o700)
  process.env.ODDSFLOCK_MAC_DIR = dir
  assert.equal(folder(true), dir)
  chmodSync(path, 0o755)
  symlinkSync(dir, join(dir, 'alias'))
  for (const bad of ['relative', resolve('test-data'), path, join(dir, 'alias', 'nested')]) {
    process.env.ODDSFLOCK_MAC_DIR = bad
    assert.throws(() => folder(true), { message: /^MAC_[A-Z_]+$/ })
  }
  mkdirSync(join(dir, '.git'))
  process.env.ODDSFLOCK_MAC_DIR = join(dir, 'private')
  assert.throws(() => folder(true), /MAC_REPOSITORY/)
})

test('no-clobber text writes, replacement and SQLite sidecar checks fail closed', (t) => {
  const dir = fixture(t)
  for (const name of ['', '.', '..', '../outside', '/tmp/out', 'a/b', 'a\\b', 'bad\0name'])
    assert.throws(() => privatePath(dir, name), /MAC_NAME/)
  const file = privatePath(dir, 'progress.json')
  save(dir, 'progress.json', 'first')
  assert.throws(() => save(dir, 'progress.json', 'ignored'), /MAC_EXISTS/)
  assert.equal(read(dir, 'progress.json'), 'first')
  save(dir, 'progress.json', '完成\n', true)
  assert.equal(read(dir, 'progress.json'), '完成\n')
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), ['progress.json'])
  const wal = privatePath(dir, 'cohort.sqlite-wal')
  const shm = privatePath(dir, 'cohort.sqlite-shm')
  symlinkSync(file, wal)
  assert.throws(() => privatePath(dir, 'cohort.sqlite-wal'), /MAC_PRIVATE/)
  assert.throws(() => save(dir, 'cohort.sqlite-wal', 'replace', true), /MAC_PRIVATE/)
  linkSync(file, shm)
  assert.throws(() => privatePath(dir, 'cohort.sqlite-shm'), /MAC_PRIVATE/)
  assert.throws(() => read(dir, 'progress.json'), /MAC_PRIVATE/)
  unlinkSync(shm)
  chmodSync(file, 0o640)
  assert.throws(() => read(dir, 'progress.json'), /MAC_PRIVATE/)
  assert.throws(() => save(dir, 'progress.json', 'third', true), /MAC_PRIVATE/)
  assert.equal(readFileSync(file, 'utf8'), '完成\n')
})

test('another process cannot take the lock, process death releases it without deleting the file', (t) => {
  const dir = fixture(t)
  const source = JSON.stringify(new URL('../../scripts/mac/files.ts', import.meta.url).href)
  const child = () =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { lock } from ${source}
      try { lock(process.argv[1]) } catch(e) { console.log(e.message);process.exit(23) }
      process.kill(process.pid, 'SIGKILL')`,
        dir,
      ],
      { encoding: 'utf8', timeout: 30000, env: { NODE_ENV: 'test', TSX_DISABLE_CACHE: '1' } },
    )
  const release = lock(dir)
  assert.throws(() => lock(dir), /MAC_LOCKED/)
  assert.throws(() => read(dir, 'operator.sqlite'), /MAC_LOCK_FILE/)
  assert.throws(() => save(dir, 'operator.sqlite', 'replace', true), /MAC_LOCK_FILE/)
  const blocked = child()
  assert.equal(blocked.status, 23)
  assert.equal(blocked.stdout.trim(), 'MAC_LOCKED')
  release()
  release()
  const file = privatePath(dir, 'operator.sqlite')
  const before = lstatSync(file)
  assert.equal(child().signal, 'SIGKILL')
  lock(dir)()
  assert.equal(lstatSync(file).ino, before.ino)
  linkSync(file, join(dir, 'linked'))
  assert.throws(() => lock(dir), /MAC_PRIVATE/)
})

function memory(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA secure_delete=OFF;
    CREATE TABLE paper_passwords(digest TEXT);
    CREATE TABLE paper_sessions(digest TEXT);
    CREATE TABLE plans(slot INTEGER);
    INSERT INTO plans VALUES (100)`)
  return db
}

test('publish rejects credentials, vacuums deleted secrets and cannot overwrite the cohort', (t) => {
  const dir = fixture(t)
  const db = memory(t)
  const marker = 'private-fixture-value'.repeat(256)
  for (const table of ['paper_passwords', 'paper_sessions']) {
    db.prepare('INSERT INTO ' + table + ' VALUES (?)').run(marker)
    assert.throws(() => publish(dir, db), { message: 'MAC_CREDENTIALS' })
    assert.deepEqual(readdirSync(dir), [])
    db.exec('DELETE FROM ' + table)
  }
  publish(dir, db)
  const path = privatePath(dir, 'cohort.sqlite')
  assert(!readFileSync(path).includes('private-fixture-value'))
  const copy = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(copy.prepare('SELECT slot FROM plans').get()?.slot, 100)
    assert.throws(() => publish(dir, copy), /MAC_MEMORY/)
  } finally {
    copy.close()
  }
  assert.throws(() => publish(dir, db), /MAC_EXISTS/)
  assert.deepEqual(readdirSync(dir), ['cohort.sqlite'])
})

test('a stale WAL or failed integrity check cannot publish a cohort or leave staging files', (t) => {
  const dir = fixture(t)
  const db = memory(t)
  save(dir, 'cohort.sqlite-wal', 'stale')
  assert.throws(() => publish(dir, db), /MAC_EXISTS/)
  unlinkSync(join(dir, 'cohort.sqlite-wal'))
  db.exec(`PRAGMA foreign_keys=OFF; CREATE TABLE owner(id INTEGER PRIMARY KEY);
    CREATE TABLE orphan(owner INTEGER REFERENCES owner(id)); INSERT INTO orphan VALUES(7)`)
  assert.throws(() => publish(dir, db), /MAC_INTEGRITY/)
  assert.deepEqual(readdirSync(dir), [])
})

test('reports stay private and publish the index after all supporting files', (t) => {
  const dir = fixture(t)
  const reports = join(dir, 'reports')
  writeReport(dir, {
    get 'index.html'() {
      return 'version=' + read(reports, 'summary.json')
    },
    'summary.json': '1',
  })
  assert.equal(lstatSync(reports).mode & 0o777, 0o700)
  assert.equal(read(reports, 'index.html'), 'version=1')
  writeReport(dir, { 'index.html': 'v2', 'summary.json': '2' })
  symlinkSync(join(reports, 'index.html'), join(reports, 'groups.csv'))
  assert.throws(() => writeReport(dir, { 'index.html': 'v3', 'groups.csv': 'x' }), /MAC_PRIVATE/)
  assert.equal(read(reports, 'index.html'), 'v2')
  chmodSync(reports, 0o755)
  assert.throws(() => writeReport(dir, { 'index.html': 'v4' }), /MAC_PRIVATE/)
})
