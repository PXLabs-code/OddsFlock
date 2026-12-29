import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Archive, seconds } from '../../scripts/reconciliation/archive'
import { checkCaptureDeadline, cooldownReport } from '../../scripts/reconciliation/capture'
import { Reader } from '../../scripts/reconciliation/public-read'

function blocked(db: Archive, group: 'polygon' | 'polymarket', now = seconds()) {
  try {
    checkCaptureDeadline(db, group, now)
  } catch (e) {
    const c = cooldownReport(e)
    assert.equal(c.reason, 'SOURCE_COOLDOWN')
    assert.equal(c.requests, 0)
    assert.equal(Object.keys(c).length, 3)
    return c.retryAt!
  }
  throw Error('expected a cooldown')
}

test('a monthly run cannot start while a short recapture is throttled, including after reopening the archive', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'public-read-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'public.sqlite')
  const db = new Archive(path)
  const before = seconds()
  const reader = new Reader(db, {
    budget: 1,
    fetcher: async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
  })
  await assert.rejects(reader.official('activity'), /HTTP_429/)
  const until = blocked(db, 'polymarket')
  assert.ok(until >= before + 121)
  db.close()
  const other = new Archive(path)
  try {
    assert.equal(blocked(other, 'polymarket', until - 1), until)
    checkCaptureDeadline(other, 'polymarket', until)
    checkCaptureDeadline(other, 'polygon', before)
    assert.deepEqual(cooldownReport(Error('private text')), {})
  } finally {
    other.close()
  }
})

test('a shorter concurrent response cannot undo the host delay, including with a broken body', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const before = seconds()
  let release!: () => void
  let pending!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    pending = resolve
  })
  const lag = new Reader(db, {
    budget: 1,
    fetcher: async () => {
      pending()
      await slow
      return new Response(null, { status: 503, headers: { 'Retry-After': '1' } })
    },
  })
  const short = assert.rejects(lag.rpc('polygon.drpc.org', ['eth_chainId', []]), /HTTP_503/)
  await started
  const when = new Date((before + 80) * 1000).toUTCString()
  let seen = 0
  const fast = new Reader(db, {
    budget: 1,
    fetcher: async () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              seen = blocked(db, 'polygon')
              controller.error(Error('no bytes'))
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 429, headers: { 'Retry-After': when } },
      ),
  })
  await assert.rejects(fast.rpc('polygon.drpc.org', ['eth_chainId', []]), /HTTP_429/)
  release()
  await short
  assert.ok(seen >= before + 80)
  assert.equal(blocked(db, 'polygon'), seen)
  checkCaptureDeadline(db, 'polymarket')
  const other = new Reader(db, {
    budget: 1,
    fetcher: async () => new Response(null, { status: 503, headers: { 'Retry-After': '220' } }),
  })
  await assert.rejects(other.rpc('polygon-bor-rpc.publicnode.com', ['eth_chainId', []]), /HTTP_503/)
  assert.ok(blocked(db, 'polygon') >= before + 221)
})

test('a missing Retry-After preserves a minimum pause and a failed deadline write stops before retrying', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const start = seconds()
  let calls = 0
  const fetcher = async () => {
    calls++
    return new Response(null, { status: 429 })
  }
  await assert.rejects(new Reader(db, { budget: 1, fetcher }).official('activity'), /HTTP_429/)
  assert.ok(blocked(db, 'polymarket', start) >= start + 2)
  db.sql.exec('DROP TABLE public_read_deadlines')
  await assert.rejects(new Reader(db, { budget: 3, fetcher }).official('activity'), /DEADLINE_STORE/)
  assert.equal(calls, 2)
})
