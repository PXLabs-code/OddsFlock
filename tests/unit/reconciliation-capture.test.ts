import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Archive } from '../../scripts/reconciliation/archive'
import { capturePlan } from '../../scripts/reconciliation/capture-core'
import { runCapture } from '../../scripts/reconciliation/capture'
import { schedule, workOnce } from '../../scripts/reconciliation/jobs'
import { activityParams, activityStream } from '../../scripts/reconciliation/markets'
import { captureBuyPage, decodePage, publishedPage } from '../../scripts/reconciliation/pages'
import { incident, incidentGate } from '../../scripts/reconciliation/xtx'

const { wallet, start, end } = incident
const w = { wallet, start, end }
const row = {
  transaction_hash: '0x' + '1'.repeat(64),
  token_id: '7',
  type: 'TRADE',
  condition_id: '0x' + '2'.repeat(64),
  proxy_wallet: wallet,
  timestamp: start + 1,
  side: 'BUY',
  size: 14.285715,
  price: 0.9300000035,
  usdc_size: 13.285715,
}
const page = (data: unknown[] = [row], next: string | null = null) =>
  Response.json({ data, pagination: { limit: 500, offset: 0, has_more: !!next, next_cursor: next } })
const forbidden = async () => {
  throw Error('NETWORK_FORBIDDEN')
}
const instant = { minDelayMs: 0, wait: async () => {} }

test('frozen manual slices resume after restart, keep request filters and survive over eight budgets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buy-capture-'))
  const file = join(dir, 'public.sqlite')
  let db = new Archive(file)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let now = end + 1
  const clock = () => now
  const trades = [
    row,
    row,
    { ...row, price: 0.9300000036 },
    ...[2, 3, 4].map((n) => ({ ...row, timestamp: start + n })),
    { ...row, timestamp: end },
  ]
  const queries: URL[] = []
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.method, 'GET')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    const u = new URL(String(url))
    queries.push(u)
    const dir = u.searchParams.get('sort_direction')
    const items = dir === 'ASC' ? trades : [...trades].reverse()
    const index = Number(u.searchParams.get('cursor')?.split('/').at(-1) ?? '0')
    const next = index + 1 < items.length ? 'opaque+&=/' + (index + 1) : null
    return page([items[index]], next)
  }
  // A different wallet's ordinary queued operation must not be claimed.
  const other = schedule(
    db,
    { ...w, wallet: '0x' + '4'.repeat(40), task: 'probe', run: 'ordinary', period: 'month', budget: 1 },
    now,
  )
  const count = trades.length * 2
  for (let i = 0; i < count; i++) {
    const result = await runCapture(db, ['fetch', 'resume', '1'], { fetcher, ...instant }, clock)
    assert.equal(result.requests, 1)
    assert.equal(result.progress.ASC.pages + result.progress.DESC.pages, i + 1)
    assert.equal(result.attempts, 0)
    if (i + 1 < count) {
      assert.equal(result.collection, 'PAUSED')
      assert.equal(result.reason, 'REQUEST_BUDGET')
      assert.equal((await runCapture(db, ['fetch', 'resume', '5'], { fetcher }, clock)).requests, 0)
    } else assert.equal(result.collection, 'MATCHED')
    now += 2
    if (i === 2) {
      db.close()
      db = new Archive(file)
      assert.equal(db.sql.prepare('SELECT state FROM jobs WHERE id=?').get(other)?.state, 'ready')
      const job = db.claim(now)!
      assert.equal(job.id, other)
      db.finish(job, 'stop', '', 'TEST', now)
      assert.equal((await workOnce(db, { fetcher: forbidden }, clock)).state, 'idle')
    }
  }
  assert.equal(queries.length, count)
  for (const [i, url] of queries.entries()) {
    const n = i % trades.length
    assert.equal(url.origin + url.pathname, 'https://data-api.polymarket.com/v2/activity')
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      user: wallet,
      type: 'TRADE',
      side: 'BUY',
      limit: '500',
      sort_direction: i < trades.length ? 'DESC' : 'ASC',
      exclude_deposits_withdrawals: 'false',
      start: String(start + 1),
      end: String(end),
      ...(n && { cursor: 'opaque+&=/' + n }),
    })
  }
  assert.equal((await runCapture(db, ['fetch', 'resume', '10'], { fetcher }, clock)).requests, 0)
  assert.equal((await runCapture(db, ['status', 'resume'])).collection, 'RECORDED')
  db.close()
  db = new Archive(file, { readOnly: true })
  const replay = await runCapture(db, ['replay', 'resume'], { fetcher: forbidden })
  assert.equal(replay.requests, 0)
  assert.equal(replay.collection, 'MATCHED')
  assert.equal(replay.eligible, false)
  assert.equal(replay.status, 'INCOMPLETE')
  assert.equal(replay.decision, 'D')
  assert.equal(replay.regression, 'BLOCKED')
  assert.ok('summary' in replay)
  const { summary } = replay
  assert.equal(summary.rows, trades.length)
  assert.equal(summary.identicalGroups, 1)
  assert.ok(!('unsupportedConditionRows' in summary))
  assert.equal(summary.subMicroPrices, trades.length)
  assert.equal(summary.simulation.totals.lost, 2)
  assert.equal(summary.simulation.totals.legacyLostNotional, '26.571430')
  assert.equal(summary.simulation.totals.publicNotional, '93.000005')
  assert.equal(summary.simulation.replay.preserved, trades.length)
  assert.equal(summary.simulation.replay.unrelatedFlagged, 0)
  assert.equal(summary.simulation.matches.volume, false)
  assert.ok(!JSON.stringify(replay).includes('opaque'))
  assert.equal((await incidentGate(dir)).regression, 'BLOCKED')
  assert.throws(() => db.enqueue('forbidden', 'lane'))
})

test('sub-micro quotes survive exact multiset checking but cannot become ledger values', async (t) => {
  const raw = await page().text()
  assert.throws(() => decodePage(raw, w), /INVALID_DECIMAL/)
  assert.equal(publishedPage(raw, w).rows[0].priceDecimal, '0.9300000035')
  const db = new Archive(':memory:')
  t.after(() => db.close())
  for (const [name, asc] of [
    ['price', [{ ...row, price: 0.9300000036 }, row]],
    ['count', [row]],
    ['cash', [row, { ...row, usdc_size: 13.285716 }]],
    ['condition', [row, { ...row, condition_id: '0x' + '3'.repeat(64) }]],
  ] as const) {
    let n = 0
    const report = await runCapture(db, ['fetch', name, '4'], {
      ...instant,
      fetcher: async () => (++n === 1 ? page([row, row]) : page([...asc])),
    })
    assert.equal(report.collection, 'REVIEW')
    assert.equal(report.reason, 'PAGE_MISMATCH')
    assert.equal(report.requests, 2)
    assert.ok(!('summary' in report))
    assert.equal((await runCapture(db, ['fetch', name, '3'], { fetcher: forbidden })).requests, 0)
  }
})

test('long recapture retains unsupported conditions across cursors without allowing ledger use', async (t) => {
  const id = '0x03' + 'aB'.repeat(30)
  const item = { ...row, price: 0.93, condition_id: id }
  const raw = await page([item]).text()
  assert.equal(captureBuyPage(raw, w, 500).rows[0].condition, id.toLowerCase())
  assert.throws(() => decodePage(raw, w, 500, 'BUY'), /INVALID_HASH/)
  assert.throws(() => publishedPage(raw, w, 500, 'BUY'), /INVALID_HASH/)
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const fetcher: typeof fetch = async (input) => {
    const u = new URL(String(input))
    const second = u.searchParams.has('cursor')
    const asc = u.searchParams.get('sort_direction') === 'ASC'
    return page(asc === second ? [item, item] : [row], second ? null : 'next-page')
  }
  const first = await runCapture(db, ['fetch', 'opaque', '4'], { ...instant, fetcher })
  assert.equal(first.requests, 4)
  assert.equal(first.collection, 'REVIEW')
  assert.equal(first.reason, 'UNSUPPORTED_CONDITION')
  assert.equal(first.progress.DESC.terminal, true)
  assert.equal(first.progress.ASC.terminal, true)
  assert.ok('summary' in first)
  assert.equal(first.summary.unsupportedConditionRows, 2)
  assert.equal(first.summary.rows, 3)
  assert.equal(first.summary.simulation.totals.publicNotional, '39.857145')
  assert.equal(first.summary.simulation.totals.lost, 2)
  assert.equal(first.summary.identicalGroups, 1)
  const replay = await runCapture(db, ['replay', 'opaque'], { fetcher: forbidden })
  assert.equal(replay.reason, 'UNSUPPORTED_CONDITION')
  assert.equal(replay.collection, 'REVIEW')
  assert.equal(replay.requests, 0)
  assert.equal(replay.eligible, false)
  assert.equal(replay.decision, 'D')
  assert.ok('summary' in replay)
  assert.deepEqual(replay.summary, first.summary)
  assert.equal(replay.receiptDigest, first.receiptDigest)
  assert.ok(!JSON.stringify(replay).includes(id.toLowerCase()))
  const both = await runCapture(db, ['fetch', 'short-missing', '2'], {
    ...instant,
    fetcher: async () => page([{ ...item, usdc_size: null }]),
  })
  assert.equal(both.collection, 'REVIEW')
  assert.equal(both.reason, 'BUY_AMOUNT_UNUSABLE')
  assert.ok('summary' in both)
  assert.equal(both.summary.unsupportedConditionRows, 1)
  assert.equal(both.summary.simulation.totals.publicNotional, null)
})

test('short IDs remain distinct and cannot substitute for a full condition or transaction', async (t) => {
  const id = '0x03' + 'a'.repeat(60)
  const original = { ...row, condition_id: id }
  const db = new Archive(':memory:')
  t.after(() => db.close())
  for (const [i, condition_id] of ['0x00' + id.slice(2), id.slice(0, -1) + 'b'].entries()) {
    let calls = 0
    const report = await runCapture(db, ['fetch', 'diff-' + i, '2'], {
      ...instant,
      fetcher: async () => page([calls++ ? { ...row, condition_id } : original]),
    })
    assert.equal(report.reason, 'PAGE_MISMATCH')
    assert.equal(report.collection, 'REVIEW')
    assert.ok(!('summary' in report))
  }
  for (const bad of ['0x04' + 'a'.repeat(60), id + '0', id.slice(0, -1), id.slice(0, -1) + 'z']) {
    const raw = await page([{ ...row, condition_id: bad }]).text()
    assert.throws(() => captureBuyPage(raw, w, 500), /INVALID_HASH/)
  }
  const tx = await page([{ ...row, transaction_hash: id }]).text()
  assert.throws(() => captureBuyPage(tx, w, 500), /INVALID_HASH/)
  const sell = await page([{ ...original, side: 'SELL' }]).text()
  assert.throws(() => captureBuyPage(sell, w, 500), /ACTIVITY_SCHEMA/)
})

test('all attempts cost requests, including retries and bodyless 429 backoffs', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1,
    calls = 0
  const clock = () => now
  const waits: number[] = []
  const fetcher = async () => {
    calls++
    if (calls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '45' } })
    if (calls === 2) return new Response('DO_NOT_LOG', { status: 503 })
    return page()
  }
  const options = {
    fetcher,
    minDelayMs: 0,
    wait: async (ms: number) => {
      waits.push(ms)
    },
  }
  const first = await runCapture(db, ['fetch', 'retry', '5'], options, clock)
  assert.equal(first.reason, 'HTTP_429')
  assert.equal(first.requests, 1)
  assert.equal(first.retryAt, now + 45)
  assert.match(first.ref!, /^[a-f0-9]{64}$/)
  assert.equal(db.get(first.ref!).status, 429)
  assert.equal(db.get(first.ref!).bytes.length, 0)
  now += 44
  assert.equal((await runCapture(db, ['fetch', 'retry', '5'], options, clock)).requests, 0)
  now++
  const capped = await runCapture(db, ['fetch', 'retry', '2'], options, clock)
  assert.equal(capped.requests, 2)
  assert.equal(capped.reason, 'REQUEST_BUDGET')
  assert.deepEqual(waits, [1000])
  assert.equal(capped.progress.DESC.pages, 1)
  assert.equal(capped.progress.ASC.pages, 0)
  now += 2
  const last = await runCapture(db, ['fetch', 'retry', '1'], options, clock)
  assert.equal(last.collection, 'MATCHED')
  assert.equal(calls, 4)
  assert.equal(db.sql.prepare('SELECT count(*) n FROM artifacts').get()?.n, 4)
  assert.ok(!JSON.stringify(last).includes('DO_NOT_LOG'))
})

test('progress before rate limits keeps the cursor, Retry-After and a fresh stall budget', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1
  let calls = 0
  const clock = () => now
  const fetcher: typeof fetch = async (input) => {
    const cursor = new URL(String(input)).searchParams.get('cursor')
    if (++calls % 2 === 0) return new Response(null, { status: 429, headers: { 'Retry-After': '62' } })
    return page([row], String(Number(cursor) + 1))
  }
  for (let i = 1; i <= 10; i++) {
    const report = await runCapture(db, ['fetch', 'slow', '2'], { ...instant, fetcher }, clock)
    assert.equal(report.collection, 'PAUSED')
    assert.equal(report.progress.DESC.pages, i)
    assert.equal(report.attempts, 0)
    assert.equal(report.retryAt, now + 62)
    assert.equal(db.get(report.ref!).status, 429)
    now += 61
    assert.equal(
      (await runCapture(db, ['fetch', 'slow', '2'], { ...instant, fetcher }, clock)).requests,
      0,
    )
    now++
  }
  assert.equal(calls, 20)
  for (let i = 1; i <= 8; i++) {
    const report = await runCapture(
      db,
      ['fetch', 'slow', '1'],
      { ...instant, fetcher: async () => new Response(null, { status: 429 }) },
      clock,
    )
    assert.equal(report.collection, i === 8 ? 'REVIEW' : 'PAUSED')
    assert.equal(report.progress.DESC.pages, 10)
    assert.equal(report.attempts, i)
    now += 3601
  }
})

test('broken error bodies do not mask a rate limit or trigger a retry loop', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const now = end + 1
  for (const mode of ['broken', 'oversize']) {
    const report = await runCapture(
      db,
      ['fetch', mode, '4'],
      {
        ...instant,
        fetcher: async () => {
          const headers = new Headers({ 'Retry-After': '95' })
          if (mode === 'oversize') headers.set('Content-Length', '33554432')
          const body = new ReadableStream({
            start(c) {
              c.error(Error('PRIVATE_BODY'))
            },
          })
          return new Response(body, { status: 429, headers })
        },
      },
      () => now,
    )
    assert.equal(report.reason, 'HTTP_429')
    assert.equal(report.retryAt, now + 95)
    assert.equal(report.requests, 1)
    assert.equal(db.get(report.ref!).status, 429)
    assert.equal(db.get(report.ref!).bytes.length, 0)
  }
})

test('the real queue respects the last partial second and fences cleared transient checkpoints', async (t) => {
  let now = (end + 1) * 1000 + 900
  t.mock.method(Date, 'now', () => now)
  for (const progressed of [true, false]) {
    const db = new Archive(':memory:')
    t.after(() => db.close())
    let calls = 0
    const options = {
      ...instant,
      fetcher: async () => {
        calls++
        return progressed && calls === 1
          ? page([row], 'more')
          : new Response(null, { status: 429, headers: { 'Retry-After': '61' } })
      },
    }
    const first = await runCapture(db, ['fetch', 'real', '2'], options)
    assert.equal(first.reason, 'HTTP_429')
    assert.equal(first.progress.DESC.pages, Number(progressed))
    assert.equal(first.retryAt, Math.ceil(now / 1000) + 61)
    now += 61000
    assert.equal((await runCapture(db, ['fetch', 'real', '2'], options)).requests, 0)
    db.sql.exec("UPDATE jobs SET checkpoint=''; DELETE FROM page_receipts")
    now += 1000
    assert.equal((await runCapture(db, ['replay', 'real'])).reason, 'CHECKPOINT_MISMATCH')
    const stopped = await runCapture(db, ['fetch', 'real', '2'], options)
    assert.equal(stopped.reason, 'CHECKPOINT_MISMATCH')
    assert.equal(stopped.requests, 0)
    assert.equal(calls, progressed ? 2 : 1)
  }
})

test('terminal malformed pages and response errors stop with only sanitized diagnostics', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const bad: [string, () => Response][] = [
    ['HTTP_403', () => new Response('PRIVATE_BODY', { status: 403 })],
    ['RESPONSE_TYPE', () => new Response('PRIVATE_BODY')],
    [
      'INVALID_JSON',
      () => new Response('{"PRIVATE_BODY":', { headers: { 'Content-Type': 'application/json' } }),
    ],
    ['OUT_OF_PERIOD', () => page([{ ...row, timestamp: start }])],
    ['OUT_OF_PERIOD', () => page([{ ...row, timestamp: end + 1 }])],
    ['ACTIVITY_SCHEMA', () => page([{ ...row, side: 'SELL' }])],
    ['ACTIVITY_SCHEMA', () => page([{ ...row, proxy_wallet: '0x' + '8'.repeat(40) }])],
    ['INVALID_DECIMAL', () => page([{ ...row, usdc_size: 0.0000011 }])],
    ['INVALID_DECIMAL', () => page([{ ...row, price: 1.01 }])],
    ['PAGE_SHAPE', () => page([], 'PRIVATE_BODY')],
    ['DIRECTION_VIOLATION', () => page([row, { ...row, timestamp: end }])],
    [
      'DUPLICATE_JSON_KEY',
      () =>
        new Response('{"pagination":{},"pagination":{}}', {
          headers: { 'Content-Type': 'application/json' },
        }),
    ],
  ]
  for (const [index, [reason, response]] of bad.entries()) {
    const report = await runCapture(db, ['fetch', 'invalid-' + index, '4'], {
      ...instant,
      fetcher: async () => response(),
    })
    assert.equal(report.reason, reason)
    assert.equal(report.collection, 'REVIEW')
    assert.equal(report.requests, 1)
    assert.equal(report.progress.DESC.pages, 0)
    assert.match(report.ref!, /^[a-f0-9]{64}$/)
    assert.ok(!JSON.stringify(report).includes('PRIVATE_BODY'))
    assert.equal(report.eligible, false)
  }
})

test('incomplete evidence, repeated cursors and empty tail pages never become a usable capture', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const cases: [string, (n: number) => Response][] = [
    ['EMPTY_CAPTURE', () => page([])],
    ['EMPTY_TAIL', (n) => (n === 1 ? page([row], 'next') : page([]))],
    ['CURSOR_CYCLE', () => page([row], 'next')],
    ['BUY_AMOUNT_UNUSABLE', () => page([{ ...row, usdc_size: null }])],
    ['BUY_AMOUNT_UNUSABLE', () => page([{ ...row, usdc_size: 0 }])],
  ]
  for (const [i, [reason, response]] of cases.entries()) {
    let n = 0
    const report = await runCapture(db, ['fetch', 'partial-' + i, '4'], {
      ...instant,
      fetcher: async () => response(++n),
    })
    assert.equal(report.collection, 'REVIEW')
    assert.equal(report.reason, reason)
    assert.equal(report.requests, 2)
    if (i === 3) {
      assert.ok('summary' in report)
      assert.equal(report.summary.simulation.totals.publicNotional, null)
      assert.equal(report.summary.simulation.totals.legacyLostNotional, null)
    }
  }
})

test('replay detects swapped, missing and tampered evidence without fetching replacements', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const fetcher = async () => page()
  for (const dir of ['ASC', 'DESC'] as const)
    assert.notEqual(activityStream(w, 'verify', dir, 500), activityStream(w, 'verify', dir, 500, 'BUY'))
  const result = await runCapture(db, ['fetch', 'verify', '2'], { ...instant, fetcher })
  const desc = activityStream(w, 'verify', 'DESC', 500, 'BUY')
  const asc = activityStream(w, 'verify', 'ASC', 500, 'BUY')
  const original = db.savedPage(desc, '')!
  const edit = db.sql.prepare('UPDATE page_receipts SET artifact=? WHERE stream=?')
  const replay = () => runCapture(db, ['replay', 'verify'], { fetcher: forbidden })
  edit.run(db.savedPage(asc, '')!.artifact, desc)
  assert.equal((await replay()).reason, 'PAGE_BINDING')
  edit.run(original.artifact, desc)
  assert.equal((await replay()).collection, 'MATCHED')
  db.sql.prepare("UPDATE jobs SET checkpoint='wrong' WHERE id=?").run(result.id)
  assert.equal((await replay()).reason, 'REPLAY_MISMATCH')
  db.sql.prepare('DELETE FROM page_receipts WHERE stream=?').run(desc)
  assert.equal((await replay()).reason, 'PAGE_TRUNCATED')
  const rerun = await runCapture(db, ['fetch', 'verify', '2'], { fetcher: forbidden })
  assert.equal(rerun.reason, 'PAGE_TRUNCATED')
  assert.equal(rerun.requests, 0)
})

test('invalid arguments and foreign incident plans cannot start the worker', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  for (const args of [
    [],
    ['status'],
    ['fetch', 'x'],
    ['fetch', 'x', '0'],
    ['fetch', 'x', '2.1'],
    ['fetch', 'x', '501'],
    ['fetch', '../p', '1'],
    ['fetch', 'x', '1', 'more'],
    ['replay', 'x', '1'],
    ['status', 'x', '1'],
    ['fetch', 'x', '02'],
  ])
    await assert.rejects(runCapture(db, args, { fetcher: forbidden }))
  assert.throws(() => schedule(db, { ...capturePlan('scope'), end: end + 1 }), /INCIDENT_SCOPE/)
  assert.equal(db.sql.prepare('SELECT count(*) n FROM jobs').get()?.n, 0)
  assert.equal((await runCapture(db, ['status', 'x'])).reason, 'NO_CAPTURE')
  assert.equal((await runCapture(db, ['replay', 'x'])).requests, 0)
})

test('consecutive network failures stop at eight and never disclose the thrown exception', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1
  for (let i = 1; i <= 9; i++) {
    const result = await runCapture(
      db,
      ['fetch', 'down', '1'],
      {
        fetcher: async () => {
          throw Error('PRIVATE_FAIL_URL')
        },
      },
      () => now,
    )
    assert.equal(result.collection, i >= 8 ? 'REVIEW' : 'PAUSED')
    assert.equal(result.reason, 'UNAVAILABLE')
    assert.equal(result.requests, i > 8 ? 0 : 1)
    assert.ok(!JSON.stringify(result).includes('PRIVATE_FAIL_URL'))
    now += 4000
  }
})

test('partial checkpoints reject deleted internal or final receipts before any re-fetch', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1
  for (const run of ['middle', 'tail']) {
    let calls = 0
    const options = { ...instant, fetcher: async () => page([row], String(++calls)) }
    const first = await runCapture(db, ['fetch', run, '3'], options, () => now)
    assert.equal(first.progress.DESC.pages, 3)
    assert.equal(first.collection, 'PAUSED')
    assert.equal((await runCapture(db, ['replay', run])).reason, 'REQUEST_BUDGET')
    const stream = activityStream(w, run, 'DESC', 500, 'BUY')
    db.sql
      .prepare('DELETE FROM page_receipts WHERE stream=? AND step=?')
      .run(stream, run === 'middle' ? '1' : '2')
    const reason = run === 'middle' ? 'CURSOR_GAP' : 'CHECKPOINT_MISMATCH'
    assert.equal((await runCapture(db, ['replay', run])).reason, reason)
    now += 10
    const resumed = await runCapture(db, ['fetch', run, '2'], options, () => now)
    assert.equal(calls, 3)
    assert.equal(resumed.requests, 0)
    assert.equal(resumed.collection, 'REVIEW')
    assert.equal(resumed.reason, reason)
  }
})

test('recapture refuses reused pages from before the cutoff, the future or reversed capture times', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const bytes = Buffer.from(await page().text())
  const now = Math.floor(Date.now() / 1000)
  for (const [run, desc, asc] of [
    ['early', start + 1, now],
    ['future', now + 86400, now + 86400],
    ['reversed', now, now - 1],
    ['partial-reversed', now, now - 1],
  ] as const) {
    schedule(db, capturePlan(run))
    for (const dir of ['DESC', 'ASC'] as const) {
      const params = activityParams(w, dir, 500, null, 'BUY')
      const next = run === 'partial-reversed' && dir === 'ASC' ? 'second' : null
      const ref = db.put({
        source: 'A',
        upstream: 'data-api.polymarket.com',
        request: '/v2/activity?' + new URLSearchParams(params),
        captured: dir === 'DESC' ? desc : asc,
        status: 200,
        bytes: next ? Buffer.from(await page([row], next).text()) : bytes,
      })
      db.savePage(activityStream(w, run, dir, 500, 'BUY'), '', next, ref)
    }
    const report = await runCapture(db, ['fetch', run, '2'], { fetcher: forbidden })
    assert.equal(report.collection, 'REVIEW')
    assert.equal(report.reason, 'CAPTURE_TIME')
    assert.equal(report.requests, 0)
    assert.equal((await runCapture(db, ['replay', run])).reason, 'CAPTURE_TIME')
  }
})

test('legacy wire types and decimal conversion cannot silently change the old-key experiment', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const pair = (await page([row, row]).text())
    .replace('"size":14.285715', '"size":9000000000.000001')
    .replace('"size":14.285715', '"size":9000000000.000002')
  const exact = publishedPage(pair, w)
  assert.notEqual(exact.rows[0].quantity, exact.rows[1].quantity)
  for (const [run, reason, reply] of [
    [
      'unsafe-size',
      'LEGACY_VALUE_MISMATCH',
      () => new Response(pair, { headers: { 'Content-Type': 'application/json' } }),
    ],
    ['string-amount', 'LEGACY_VALUE_MISMATCH', () => page([{ ...row, usdc_size: '0.5' }])],
    ['number-token', 'LEGACY_PAGE_SHAPE', () => page([{ ...row, token_id: 123 }])],
    ['string-size', 'LEGACY_PAGE_SHAPE', () => page([{ ...row, size: '99' }])],
    ['string-price', 'LEGACY_PAGE_SHAPE', () => page([{ ...row, price: '0.7' }])],
  ] as const) {
    const report = await runCapture(db, ['fetch', run, '2'], { ...instant, fetcher: async () => reply() })
    assert.equal(report.collection, 'REVIEW')
    assert.equal(report.reason, reason)
    assert.equal(report.requests, 1)
    assert.equal(report.progress.DESC.pages, 0)
    assert.equal(db.get(report.ref!).status, 200)
  }
})

test('losing a manual lease while waiting or reading cannot spend extra requests or commit a page', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1
  for (const phase of ['response', 'retry', 'delay']) {
    const id = schedule(db, capturePlan(phase), now)
    let calls = 0
    const takeover = () => {
      now += 10801
      const replacement = db.claim(now, 3600, id)!
      db.finish(replacement, 'stop', replacement.checkpoint, 'HTTP_403', now)
    }
    const result = await runCapture(
      db,
      ['fetch', phase, '5'],
      {
        minDelayMs: phase === 'delay' ? 10000 : 0,
        wait: async () => takeover(),
        fetcher: async () => {
          calls++
          if (phase === 'response') takeover()
          if (phase === 'retry') return new Response(null, { status: 503 })
          return page()
        },
      },
      () => now,
    )
    assert.equal(result.reason, 'LEASE_LOST')
    assert.equal(result.requests, 1)
    assert.equal(calls, 1)
    assert.equal(result.progress.DESC.pages, phase === 'delay' ? 1 : 0)
    assert.equal(result.progress.ASC.pages, 0)
    assert.equal((await runCapture(db, ['status', phase])).reason, 'HTTP_403')
  }
})

test('a cleared budget checkpoint cannot trigger a fresh read or interfere with another active job', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let now = end + 1
  const other = schedule(
    db,
    { ...w, wallet: '0x' + 'a'.repeat(40), task: 'probe', run: 'other', period: 'month', budget: 1 },
    now,
  )
  const busy = db.claim(now, 300)!
  assert.equal(busy.id, other)
  let calls = 0
  const options = { ...instant, fetcher: async () => page([row], String(++calls)) }
  const first = await runCapture(db, ['fetch', 'dropped', '3'], options, () => now)
  assert.equal(first.reason, 'REQUEST_BUDGET')
  db.sql.prepare("UPDATE jobs SET checkpoint='' WHERE id=?").run(first.id)
  now += 10
  assert.equal((await runCapture(db, ['replay', 'dropped'])).reason, 'CHECKPOINT_MISMATCH')
  for (let i = 0; i < 2; i++) {
    const blocked = await runCapture(db, ['fetch', 'dropped', '3'], options, () => now)
    assert.equal(blocked.collection, 'REVIEW')
    assert.equal(blocked.reason, 'CHECKPOINT_MISMATCH')
    assert.equal(blocked.requests, 0)
  }
  assert.equal(calls, 3)
  db.checkLease(busy, now)
  assert.equal(db.finish(busy, 'done', 'untouched', '', now), 'done')
  assert.equal(db.sql.prepare('SELECT count(*) n FROM assessments').get()?.n, 0)
})
