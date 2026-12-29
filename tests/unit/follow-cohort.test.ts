// Faults are injected only into a fresh private sandbox. No production client,
// service, credential, or environment configuration is needed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { cohortFiles, CohortFileError } from '../../scripts/follow-cohort-files.mjs'

const secret = 'synthetic-private-marker'
const slot = 'slot-001.json'
const temporary = slot + '.0123456789abcdef'
const disk = () => Object.assign(Error(secret), { code: 'ENOSPC' })

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'cohort-files-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, state: join(root, slot), log: join(root, 'client.ndjson'), files: cohortFiles(root) }
}

function failure(code: string) {
  return (e: unknown) =>
    e instanceof CohortFileError &&
    e.message === code &&
    e.code === code &&
    !JSON.stringify(e).includes(secret) &&
    !String(e.stack).includes(secret)
}

test('first publication, private replacements and NDJSON appends retain their original formats', (t) => {
  const { files, root, state, log } = sandbox(t)
  const first = { password: secret, invitation: secret }
  files.save(slot, first)
  assert.deepEqual(files.read(slot), first)
  assert.throws(() => files.save(slot, { cookie: secret }), failure('RUN_LOCAL_WRITE_EEXIST'))
  assert.deepEqual(files.read(slot), first)
  files.save(slot, { cookie: secret }, true)
  assert.equal(fs.readFileSync(state, 'utf8'), JSON.stringify({ cookie: secret }) + '\n')
  files.append({ action: 'A' })
  files.append({ action: 'B' })
  assert.equal(fs.readFileSync(log, 'utf8'), '{"action":"A"}\n{"action":"B"}\n')
  for (const path of [log, state]) {
    assert.equal(fs.statSync(path).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path).nlink, 1)
  }
  assert.deepEqual(fs.readdirSync(root).sort(), ['client.ndjson', slot])
})

test('partial first and replacement writes leave no secret fragments and preserve existing state', (t) => {
  const { root, files } = sandbox(t)
  const prior = { slot: 1 }
  files.save(slot, prior)
  t.mock.method(fs, 'writeFileSync', (fd: number) => {
    fs.writeSync(fd, secret)
    throw disk()
  })
  for (const replace of [false, true]) {
    assert.throws(
      () => files.save(replace ? slot : 'slot-002.json', { password: secret }, replace),
      failure('RUN_LOCAL_WRITE_ENOSPC'),
    )
    assert.deepEqual(fs.readdirSync(root), [slot])
    assert.deepEqual(files.read(slot), prior)
  }
})

test('sync and rename errors keep the previous credential intact', (t) => {
  const { root, files } = sandbox(t)
  files.save(slot, { prior: true })
  for (const op of ['fsyncSync', 'renameSync'] as const) {
    const mock = t.mock.method(fs, op, () => {
      throw disk()
    })
    assert.throws(() => files.save(slot, { cookie: secret }, true), failure('RUN_LOCAL_WRITE_ENOSPC'))
    mock.mock.restore()
    assert.deepEqual(fs.readdirSync(root), [slot])
    assert.deepEqual(files.read(slot), { prior: true })
  }
})

test('failed exclusive creation never unlinks a colliding file and the next run reports the orphan', (t) => {
  const { files, root } = sandbox(t)
  const open = fs.openSync
  const mock = t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (flags === 'wx') {
      const fd = open(path, flags, mode)
      fs.writeSync(fd, 'existing')
      fs.closeSync(fd)
    }
    return open(path, flags, mode)
  })
  assert.throws(() => files.save(slot, { invitation: secret }), failure('RUN_LOCAL_WRITE_EEXIST'))
  mock.mock.restore()
  const names = fs.readdirSync(root)
  assert.equal(names.length, 1)
  assert.throws(() => cohortFiles(root), failure('RUN_LOCAL_TEMP_REMAINS'))
  assert.equal(fs.readFileSync(join(root, names[0]), 'utf8'), 'existing')
})

test('a changed temporary path is not ours to remove after rename failure', (t) => {
  const { files, root } = sandbox(t)
  files.save(slot, { prior: true })
  const decoy = join(root, 'decoy')
  fs.writeFileSync(decoy, 'unrelated', { mode: 0o600 })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike) => {
    rename(decoy, from)
    throw disk()
  })
  assert.throws(() => files.save(slot, { cookie: secret }, true), failure('RUN_LOCAL_TEMP_CHANGED'))
  const remaining = fs.readdirSync(root).filter((name) => name !== slot)
  assert.equal(remaining.length, 1)
  assert.equal(fs.readFileSync(join(root, remaining[0]), 'utf8'), 'unrelated')
  assert.deepEqual(files.read(slot), { prior: true })
})

test('an interrupted legacy replacement is detected before the next phase and never removed', (t) => {
  const { root } = sandbox(t)
  const tmp = join(root, temporary)
  fs.writeFileSync(tmp, secret, { mode: 0o600 })
  assert.throws(() => cohortFiles(root), failure('RUN_LOCAL_TEMP_REMAINS'))
  assert.equal(fs.readFileSync(tmp, 'utf8'), secret)
})

test('nonprivate files, directories and soft or hard links are rejected at startup and on each append', (t) => {
  for (const type of ['permissions', 'directory', 'symlink', 'hardlink']) {
    const { files, root, log, state } = sandbox(t)
    files.save(slot, { prior: true })
    if (type === 'permissions') {
      fs.writeFileSync(log, '')
      fs.chmodSync(log, 0o644)
    } else if (type === 'directory') fs.mkdirSync(log)
    else if (type === 'symlink') fs.symlinkSync(state, log)
    else fs.linkSync(state, log)
    assert.throws(() => cohortFiles(root), failure('RUN_LOCAL_PRIVATE_LOG'))
    assert.throws(() => files.append({ action: 'DONE' }), failure('RUN_LOCAL_PRIVATE_LOG'))
    assert.equal(fs.readFileSync(state, 'utf8'), '{"prior":true}\n')
  }
})

test('short writes and failed sync roll back only their own log suffix', (t) => {
  const { files, log } = sandbox(t)
  files.append({ ok: true })
  const prior = fs.readFileSync(log)
  const write = fs.writeSync
  const mock = t.mock.method(fs, 'writeSync', (fd: number, line: Buffer) =>
    write(fd, line.subarray(0, 4)),
  )
  assert.throws(() => files.append({ action: 'REQUEST' }), failure('RUN_LOCAL_LOG_SHORT_WRITE'))
  mock.mock.restore()
  assert.deepEqual(fs.readFileSync(log), prior)
  t.mock.method(fs, 'fsyncSync', () => {
    throw disk()
  })
  assert.throws(() => files.append({ action: 'REQUEST' }), failure('RUN_LOCAL_LOG_WRITE_ENOSPC'))
  assert.deepEqual(fs.readFileSync(log), prior)
})

test('a preexisting torn log is not silently repaired or extended', (t) => {
  const { files, log } = sandbox(t)
  fs.writeFileSync(log, '{"partial":', { mode: 0o600 })
  assert.throws(() => files.append({ action: 'REQUEST' }), failure('RUN_LOCAL_LOG_PARTIAL'))
  assert.equal(fs.readFileSync(log, 'utf8'), '{"partial":')
})

test('a cleanup failure is explicit, redacted, and blocks the next invocation', (t) => {
  const { files, root } = sandbox(t)
  files.save(slot, { prior: true })
  t.mock.method(fs, 'renameSync', () => {
    throw disk()
  })
  const mock = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(Error(secret), { code: 'EACCES' })
  })
  assert.throws(() => files.save(slot, { cookie: secret }, true), failure('RUN_LOCAL_CLEANUP_EACCES'))
  mock.mock.restore()
  assert.throws(() => cohortFiles(root), failure('RUN_LOCAL_TEMP_REMAINS'))
  assert.deepEqual(files.read(slot), { prior: true })
  const [orphan] = fs.readdirSync(root).filter((name) => name !== slot)
  assert.equal(fs.statSync(join(root, orphan)).size, 0)
})

test('cleanup after a successful first link never empties the published state', (t) => {
  const { files, root, state } = sandbox(t)
  const mock = t.mock.method(fs, 'unlinkSync', () => {
    throw disk()
  })
  assert.throws(() => files.save(slot, { prior: true }), failure('RUN_LOCAL_CLEANUP_ENOSPC'))
  mock.mock.restore()
  assert.equal(fs.readFileSync(state, 'utf8'), '{"prior":true}\n')
  assert.throws(() => cohortFiles(root), failure('RUN_LOCAL_TEMP_REMAINS'))
})

test('a concurrent log append is never rolled back by the failing writer', (t) => {
  const { files, log } = sandbox(t)
  files.append({ prior: true })
  t.mock.method(fs, 'fsyncSync', () => {
    fs.appendFileSync(log, '{"other":true}\n')
    throw disk()
  })
  assert.throws(() => files.append({ ok: true }), failure('RUN_LOCAL_LOG_WRITE_ENOSPC'))
  assert.equal(fs.readFileSync(log, 'utf8'), '{"prior":true}\n{"ok":true}\n{"other":true}\n')
})

test('corrupt state and a linked replacement are rejected without exposing file contents', (t) => {
  const { files, state, root } = sandbox(t)
  fs.writeFileSync(state, secret, { mode: 0o600 })
  assert.throws(() => files.read(slot), failure('RUN_LOCAL_READ'))
  fs.linkSync(state, join(root, 'linked'))
  assert.throws(() => files.read(slot), failure('RUN_LOCAL_PRIVATE_FILE'))
  assert.throws(() => files.save(slot, { cookie: secret }, true), failure('RUN_LOCAL_PRIVATE_FILE'))
  assert.equal(fs.readFileSync(state, 'utf8'), secret)
})
