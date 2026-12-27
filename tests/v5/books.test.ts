import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PublicReads } from '../../src/v4/polymarket/source'
import { defaults } from '../../src/v5/paper/model'
import { bookLimits, bounds, type BookCommand } from '../../src/v5/paper/books'
import { openBooks } from '../../src/v5/paper/storage'
import { parseBookCommand } from '../../src/v5/paper/commands'
import { reviewArchive } from '../../src/v5/paper/verify'

const start = 1_790_000_000
const source = '0x' + 'a'.repeat(40)
const create = { kind: 'paper.create', mode: 'forward', source, riskAccepted: true, ...defaults } as const
const replay = { ...create, mode: 'replay' } as const
const id = '22ae94c6-abf6-42ba-95f0-afc58ad928fb'
const progress = (id: string, revision = 0) => ({ kind: 'paper.advance', id, revision }) as const
const stop = (id: string, revision = 0) => ({ kind: 'paper.stop', id, revision }) as const
const remove = (id: string, revision = 1) =>
  ({ kind: 'paper.remove', id, revision, confirmed: true }) as const
const row = (timestamp: number, tick = false) => ({
  timestamp,
  condition_id: '0x' + '1'.repeat(64),
  token_id: '39',
  transaction_hash: '0x' + timestamp.toString(16).padStart(64, '0'),
  proxy_wallet: tick ? '0x' + 'b'.repeat(40) : source,
  side: 'BUY',
  price: tick ? 0.4 : 0.2,
  size: 100,
  title: 'Test market',
  outcome: 'Yes',
  profile_image: 'DO-NOT-SAVE',
  bio: 'never-saved-bio',
})
function setup(t: TestContext, persisted = false) {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-books-'))
  const path = persisted ? join(dir, 'paper.sqlite') : ':memory:'
  const state = { at: start, requests: 0, network: true, wait: false, events: 1 }
  const paused = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  const reader = new PublicReads({
    now: () => state.at * 1000,
    fetcher: async (url) => {
      state.requests++
      if (!state.network) throw Error('upstream-down')
      if (state.wait) {
        paused.resolve()
        await resume.promise
      }
      const q = new URL(String(url)).searchParams
      const market = q.has('condition')
      const anchor = state.at - 900
      const data = Array.from({ length: state.events }, (_, i) =>
        row(anchor - i + (market ? 100 : 0), market),
      )
      return Response.json({ data, pagination: { next_cursor: null } })
    },
  })
  const open = () => openBooks({ path, reader })
  let db = open()
  let seq = 0
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    path,
    state,
    open,
    paused,
    resume,
    read: db.read.bind(db),
    reopen: () => {
      db.close()
      db = open()
    },
    current: () => db,
    send: (cmd: BookCommand, req = 'local-request-' + ++seq) => db.execute('demo-a', req, cmd),
  }
}

test('accepts flat bounded simulation commands only and requires explicit risk or deletion confirmation', () => {
  assert.deepEqual(parseBookCommand(create), create)
  for (const cmd of [
    null,
    {},
    [],
    { ...create, riskAccepted: false },
    { ...create, mode: 'vault' },
    { ...create, source: source.toUpperCase() },
    { ...create, source: '0x' + '0'.repeat(40) },
    { ...create, signature: 'extra' },
    { ...create, wallet: 'extra' },
    { ...create, feeBps: undefined },
    { ...create, delaySeconds: 14 },
    { ...create, capitalMicro: 1.2 },
    { ...create, start },
    { ...create, marketCapBps: 10001 },
    { ...create, copyBps: 0 },
    progress('abc'),
    progress(id, -1),
    { ...progress(id), viewer: 'demo-b' },
    { ...remove(id), confirmed: false },
  ])
    assert.throws(() => parseBookCommand(cmd))
})

test('beginning a forward run never imports earlier positions; duplicate commands and other viewers stay isolated', async (t) => {
  const { read, state, send, current } = setup(t)
  const created = await send(create, 'idempotent-one')
  const a = created.selected!
  assert.equal(a.status, 'active')
  assert.equal(a.start, start)
  assert.equal(a.ledger.cursor, start)
  assert.equal(a.revision, 0)
  assert.equal(a.ledger.fills, 0)
  assert.deepEqual(reviewArchive(current().download('demo-a', a.id, 0)), {
    ok: true,
    simulated: true,
    entries: 0,
    checkpoints: 0,
    unpriced: 0,
  })
  assert.equal(state.requests, 0)
  assert.deepEqual(await send(create, 'idempotent-one'), created)
  await assert.rejects(send(replay, 'idempotent-one'), /IDEMPOTENCY_CONFLICT/)
  assert.equal(read('demo-b').selected, null)
  assert.throws(() => read('demo-b', a.id), /BOOK_NOT_FOUND/)
  await assert.rejects(current().execute('demo-b', 'other-request', progress(a.id)), /BOOK_NOT_FOUND/)
  assert.throws(() => current().download('demo-b', a.id, 0), /BOOK_NOT_FOUND/)
  await assert.rejects(send(remove(a.id, 0)), /STOP_FIRST/)
  state.at += 90
  await assert.rejects(send(progress(a.id)), /NOT_READY/)
  assert.equal(state.requests, 0)
  state.at += 3600
  const next = await send(progress(a.id), 'update-request')
  assert.equal(next.selected?.revision, 1)
  assert.equal(next.selected?.ledger.positions.length, 1)
  assert.equal(next.selected?.ledger.equityMicro, null)
  assert.deepEqual(reviewArchive(current().download('demo-a', a.id, 1)), {
    ok: true,
    simulated: true,
    entries: 1,
    checkpoints: 1,
    unpriced: 1,
  })
  const limits = bounds(next.selected!.ledger)!
  assert.equal(limits.count, 1)
  assert.equal(limits.upperMicro - limits.lowerMicro, 10_000000)
  assert.deepEqual(await send(progress(a.id), 'update-request'), next)
  await assert.rejects(send(progress(a.id)), /BOOK_CHANGED/)
  assert.throws(() => current().download('demo-a', a.id, 0), /BOOK_CHANGED/)
  const reads = state.requests
  state.network = false
  const closed = await send(stop(a.id, 1))
  assert.equal(closed.selected?.status, 'stopped')
  assert.equal(closed.selected?.ledger.cashMicro, next.selected?.ledger.cashMicro)
  assert.equal(closed.selected?.ledger.positions.length, 1)
  assert.deepEqual(reviewArchive(current().download('demo-a', a.id, 2)), {
    ok: true,
    simulated: true,
    entries: 1,
    checkpoints: 2,
    unpriced: 1,
  })
  assert.equal(state.requests, reads)
  await assert.rejects(send(progress(a.id, 2)), /BOOK_CLOSED/)
  const removed = await send(remove(a.id, 2))
  assert.deepEqual(removed.books, [])
  assert.equal((await send(create, 'idempotent-one')).selected, null)
  assert.equal((await send(progress(a.id), 'update-request')).selected, null)
  assert.equal(state.requests, reads)
})

test('a failed data read leaves no book, stale ledger, or consumed request ID', async (t) => {
  const { state, send, current } = setup(t)
  state.network = false
  await assert.rejects(send(replay, 'offline-replay'), /SIGNAL_UNAVAILABLE/)
  assert.equal(current().read('demo-a').books.length, 0)
  state.network = true
  const result = await send(replay, 'offline-replay')
  const a = result.selected!
  assert.equal(a.status, 'complete')
  assert.equal(a.start, start - 3690)
  assert.equal(a.end, start - 90)
  assert.equal(a.ledger.cursor, a.end)
  assert.equal(a.revision, 1)
  assert.equal(a.ledger.fills, 1)
  assert.equal(a.ledger.pending.length, 0)
  assert.equal(a.history.length, 1)
  assert.equal(a.recent.length, 1)
  await assert.rejects(send(progress(a.id, 1)), /BOOK_CLOSED/)
})

test('export includes every virtual entry in chronological order and pagination has neither gaps nor repeats', async (t) => {
  const { state, send, current, reopen, path } = setup(t, true)
  state.events = 120
  const result = await send(replay)
  const first = result.selected!
  assert.equal(first.recent.length, bookLimits.page)
  assert.equal(first.recent[0].seq, 120)
  assert.equal(first.before, 71)
  const mid = current().read('demo-a', first.id, first.before!).selected!
  assert.equal(mid.recent[0].seq, 70)
  assert.equal(mid.before, 21)
  const last = current().read('demo-a', first.id, mid.before!).selected!
  assert.equal(last.recent.length, 20)
  assert.equal(last.before, null)
  const file = current().download('demo-a', first.id, first.revision)
  assert(file.simulated)
  assert.deepEqual(reviewArchive(file), {
    ok: true,
    simulated: true,
    entries: 120,
    checkpoints: 1,
    unpriced: 1,
  })
  assert.deepEqual(file.journal, [...first.recent, ...mid.recent, ...last.recent].reverse())
  assert.doesNotMatch(
    JSON.stringify(file),
    /demo-a|DO-NOT-SAVE|never-saved-bio|transaction_hash|proxy_wallet/,
  )
  reopen()
  assert.deepEqual(current().read('demo-a', first.id), result)
  assert(!readFileSync(path).includes('DO-NOT-SAVE'))
  await send(remove(first.id))
  const raw = new DatabaseSync(path)
  try {
    for (const name of ['books', 'checkpoints', 'journal'])
      assert.equal(raw.prepare('SELECT count(*) n FROM ' + name).get()?.n, 0)
    assert.equal(raw.prepare('SELECT count(*) n FROM receipts WHERE book IS NOT NULL').get()?.n, 0)
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    raw.close()
  }
})

test('stopping from another connection wins a race with an in-flight market read and the book never revives', async (t) => {
  const { open, state, send, paused, resume, current } = setup(t, true)
  const item = (await send(create)).selected!
  state.at += 3600
  state.wait = true
  const update = send(progress(item.id))
  await paused.promise
  const other = open()
  try {
    const done = await other.execute('demo-a', 'stop-in-other-tab', stop(item.id))
    assert.equal(done.selected?.status, 'stopped')
  } finally {
    other.close()
    resume.resolve()
  }
  await assert.rejects(update, /BOOK_CHANGED/)
  const final = current().read('demo-a', item.id).selected!
  assert.equal(final.ledger.signals, 0)
  assert.equal(final.status, 'stopped')
  assert.equal(final.history.length, 1)
  assert.equal(final.recent.length, 0)
  assert.equal(reviewArchive(current().download('demo-a', item.id, 1)).ok, true)
})

test('two concurrent advances of one revision apply only once, identical retries return the committed state', async (t) => {
  const { send, state, open, paused, resume } = setup(t, true)
  const id = (await send(create)).selected!.id
  const other = open()
  state.at += 3600
  state.wait = true
  const one = send(progress(id), 'same-command')
  await paused.promise
  const two = other.execute('demo-a', 'same-command', progress(id))
  resume.resolve()
  try {
    const [a, b] = await Promise.all([one, two])
    assert.deepEqual(a, b)
    assert.equal(a.selected?.revision, 1)
    assert.equal(a.selected?.ledger.signals, 1)
    assert.equal(a.selected?.recent.length, 1)
    assert.equal(state.requests, 2)
  } finally {
    other.close()
  }
})

test('simulated debit, journal, request and checkpoint commit together and preserve immutable terms', async (t) => {
  const { state, path, send, current } = setup(t, true)
  const item = (await send(create)).selected!
  state.at += 3600
  const db = new DatabaseSync(path)
  try {
    db.exec("CREATE TRIGGER inject BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'injected');END")
    await assert.rejects(send(progress(item.id), 'atomic-update'), /injected/)
    assert.deepEqual(current().read('demo-a').selected, item)
    assert.throws(
      () => db.exec("UPDATE books SET source='0x" + 'c'.repeat(40) + "',revision=revision+1"),
      /fixed paper terms/,
    )
    assert.throws(() => db.exec('DELETE FROM books'), /stop paper simulation/)
    db.exec('DROP TRIGGER inject')
  } finally {
    db.close()
  }
  const result = await send(progress(item.id), 'atomic-update')
  assert.equal(result.selected?.history.length, 1)
  assert.equal(result.selected?.recent.length, 1)
  assert.equal(result.selected?.ledger.fills, 1)
})

test('separate storage refuses unrelated or future schema files without modifications', (t) => {
  const { path } = setup(t, true)
  for (const sql of [
    'CREATE TABLE unrelated(id TEXT)',
    'PRAGMA application_id=0x4f465050; PRAGMA user_version=99',
  ]) {
    const other = path + String(sql.length)
    const db = new DatabaseSync(other)
    db.exec(sql)
    db.close()
    const previous = readFileSync(other)
    assert.throws(() => openBooks({ path: other }), /UNSUPPORTED_PAPER_SCHEMA/)
    assert.deepEqual(readFileSync(other), previous)
  }
})

test('per-viewer storage limits are applied before network I/O and leave room for local stop and deletion', async (t) => {
  const { send, state, current } = setup(t)
  for (let n = 0; n < bookLimits.active; n++) await send(create)
  await assert.rejects(send(replay), /ACTIVE_LIMIT/)
  assert.equal(state.requests, 0)
  const first = current().read('demo-a').books[0]
  await send(stop(first.id))
  for (let n = bookLimits.active; n < bookLimits.books; n++) await send(replay)
  await assert.rejects(send(create), /BOOK_LIMIT/)
  await send(remove(first.id))
  assert.equal((await send(create)).books.length, bookLimits.books)
  assert.equal(current().read('demo-b').books.length, 0)
})
