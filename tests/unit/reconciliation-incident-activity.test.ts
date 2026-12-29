import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import excerpt from '../../docs/reconciliation/evidence/public-cache-20261229.json' with { type: 'json' }
import { Archive } from '../../scripts/reconciliation/archive'
import { runIncidentActivity } from '../../scripts/reconciliation/incident-activity'
import { fixedFills } from '../../scripts/reconciliation/incident-fill-events'
import { incident } from '../../scripts/reconciliation/xtx'

// Only the fixed selectors come from the public excerpt. All responses,
// especially the third cash amount, are fabricated for this in-memory test.
const { wallet, end } = incident
const evidence = excerpt.incident.activity[0]
const rows = fixedFills().map((f, i) => ({
  transaction_hash: f.tx,
  token_id: f.token,
  proxy_wallet: wallet,
  condition_id: evidence.completeRows[i]?.condition ?? evidence.incompleteCondition,
  side: 'BUY',
  type: 'TRADE',
  timestamp: f.at,
  size: [20, 8, 0.42][i],
  price: [0.7, 0.084, 0.855][i],
  usdc_size: [14, 0.672, 0.123456][i],
  title: 'PRIVATE_LABEL',
}))
const page = (data: unknown[], next: string | null = null) =>
  Response.json({ data, pagination: { limit: 500, next_cursor: next, has_more: !!next } })
function fixture(t: TestContext, reply: (url: URL, n: number) => Response) {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const calls: URL[] = []
  const transport = {
    minDelayMs: 0,
    fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push(url)
      assert.equal(init?.method, 'GET')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      return reply(url, calls.length)
    },
  }
  const run = (...args: string[]) => runIncidentActivity(db, args, transport)
  return {
    db,
    calls,
    run,
    fetch: (budget = 2) => run('fetch', 'case', String(budget)),
    replay: () => run('replay', 'case'),
  }
}
const direction = (u: URL) => u.searchParams.get('sort_direction')
const ordered = (u: URL, data: unknown[]) => page(direction(u) === 'DESC' ? data : [...data].reverse())

test('two fixed GETs, distinct third observation, zero-request replay and no accounting side effects', async (t) => {
  const f = fixture(t, (u) => ordered(u, rows))
  assert.equal((await f.replay()).collection, 'PENDING')
  const out = await f.fetch()
  assert.equal(out.requests, 2)
  assert.equal(out.collection, 'MATCHED')
  assert.equal(out.status, 'INCOMPLETE')
  assert.equal(out.decision, 'D')
  assert.equal(out.independent, false)
  assert.equal(out.eligible, false)
  assert.equal(out.profit, null)
  assert.equal(out.originalsRestored, false)
  assert.equal(out.walletLogin, 'BLOCKED')
  assert.deepEqual(
    out.comparison.map((r) => r.originalReportedMicro),
    ['14000000', '672000', null],
  )
  assert.deepEqual(
    out.comparison.map((r) => r.DESC[0].newReportedMicro),
    ['14000000', '672000', '123456'],
  )
  assert.equal(out.comparison[2].ASC[0].newReportedMicro, '123456')
  assert.deepEqual(await f.replay(), { ...out, requests: 0 })
  assert.deepEqual(await f.fetch(), { ...out, requests: 0 })
  assert.equal(f.calls.length, 2)
  for (const [i, u] of f.calls.entries()) {
    assert.equal(u.origin + u.pathname, 'https://data-api.polymarket.com/v2/activity')
    assert.deepEqual(Object.fromEntries(u.searchParams), {
      user: wallet,
      type: 'TRADE',
      side: 'BUY',
      sort_direction: i ? 'ASC' : 'DESC',
      limit: '500',
      start: '1798459605',
      end: '1798459724',
      exclude_deposits_withdrawals: 'false',
    })
  }
  for (const field of [wallet, rows[0].transaction_hash, rows[1].token_id, 'PRIVATE_LABEL', '/v2/'])
    assert(!JSON.stringify(out).includes(field))
  for (const table of ['blocks', 'assessments', 'ledger_entries', 'approvals', 'staged'])
    assert.equal(f.db.sql.prepare('SELECT count(*) n FROM ' + table).get()?.n, 0)
})

test('budget pauses replay and resume at the correct cursor, retaining cross-page duplicates', async (t) => {
  const cursor = 'opaque/+&='
  const f = fixture(t, (u) => {
    const descending = direction(u) === 'DESC'
    return u.searchParams.has('cursor')
      ? page(descending ? rows : [rows[0], rows[0]])
      : page(descending ? [rows[0]] : [rows[2], rows[1]], cursor)
  })
  for (let i = 1; i <= 4; i++) {
    const r = await f.fetch(1)
    assert.equal(r.requests, 1)
    assert.equal(r.collection, i === 4 ? 'REVIEW' : 'PAUSED')
    assert.equal(r.reason, i === 4 ? 'TARGET_REVIEW' : 'REQUEST_BUDGET')
    assert.equal(r.progress.DESC.refs.length + r.progress.ASC.refs.length, i)
    assert.deepEqual(await f.replay(), { ...r, requests: 0 })
    assert.equal(f.calls.length, i)
    assert(!JSON.stringify(r).includes(cursor))
    if (i === 4) {
      assert.equal(r.duplicateGroups, 1)
      assert.equal(r.comparison[0].DESC.length, 2)
      assert.equal(r.comparison[0].ASC.length, 2)
      assert.equal(r.progress.ASC.rows, 4)
    }
  }
  assert.deepEqual(f.calls.map(direction), ['DESC', 'DESC', 'ASC', 'ASC'])
  assert.deepEqual(
    f.calls.map((u) => u.searchParams.get('cursor')),
    [null, cursor, null, cursor],
  )
})

test('exact decimal, condition, token, timestamp, quantity and cash differences are visible', async (t) => {
  const f = fixture(t, (u) =>
    ordered(u, [
      {
        ...rows[0],
        condition_id: rows[1].condition_id,
        token_id: '13',
        timestamp: end,
        size: 19,
        price: 0.7000000001,
        usdc_size: 13,
      },
      { ...rows[1], usdc_size: null },
      { ...rows[2], usdc_size: 0 },
    ]),
  )
  const r = await f.fetch()
  assert.equal(r.collection, 'REVIEW')
  assert.deepEqual(
    r.comparison.map((c) => c.DESC[0].differences),
    [['CONDITION', 'TOKEN', 'TIME', 'SIZE', 'PRICE', 'AMOUNT'], ['MISSING_AMOUNT'], ['ZERO_AMOUNT']],
  )
  assert.equal(r.comparison[0].DESC[0].price, '0.7000000001')
  assert.equal(r.comparison[1].DESC[0].newReportedMicro, null)
  assert.equal(r.comparison[2].DESC[0].newReportedMicro, '0')
  assert.equal(r.comparison[2].originalReportedMicro, null)
})

test('unrelated hashes cannot fill a gap, and two empty walks provide no matches', async (t) => {
  for (const data of [[], [rows[0], rows[1], { ...rows[2], transaction_hash: '0x' + 'f'.repeat(64) }]]) {
    const f = fixture(t, (u) => ordered(u, data))
    const r = await f.fetch()
    assert.equal(r.collection, 'REVIEW')
    assert.deepEqual(r.comparison[2].DESC, [])
    assert.equal(r.comparison[2].originalReportedMicro, null)
  }
})

test('changed multiplicity or a price beyond six decimals prevents agreement', async (t) => {
  for (const data of [
    [rows[0], ...rows],
    [{ ...rows[0], price: 0.700000001 }, ...rows.slice(1)],
  ]) {
    const f = fixture(t, (u) => ordered(u, direction(u) === 'DESC' ? rows : data))
    const r = await f.fetch()
    assert.equal(r.reason, 'PAGE_MISMATCH')
    assert.equal(r.enumeration, null)
    assert.deepEqual(await f.replay(), { ...r, requests: 0 })
  }
})

test('out-of-scope and malformed responses fail closed and replay from rejected raw bytes', async (t) => {
  for (const [reason, reply] of [
    ['ACTIVITY_SCHEMA', () => page([{ ...rows[0], proxy_wallet: '0x' + '1'.repeat(40) }])],
    ['ACTIVITY_SCHEMA', () => page([{ ...rows[0], side: 'SELL' }])],
    ['ACTIVITY_SCHEMA', () => page([{ ...rows[0], type: 'MERGE' }])],
    ['OUT_OF_PERIOD', () => page([{ ...rows[0], timestamp: end - 120 }])],
    ['OUT_OF_PERIOD', () => page([{ ...rows[0], timestamp: end + 1 }])],
    ['DIRECTION_VIOLATION', () => page([...rows].reverse())],
    ['LEGACY_VALUE_MISMATCH', () => page([{ ...rows[0], usdc_size: '14' }])],
    ['INVALID_DECIMAL', () => page([{ ...rows[0], usdc_size: 14.0000001 }])],
    ['RESPONSE_TYPE', () => new Response('not public')],
    ['INVALID_JSON', () => new Response('{', { headers: { 'Content-Type': 'application/json' } })],
    ['HTTP_403', () => new Response('private body', { status: 403 })],
  ] as const) {
    const f = fixture(t, reply)
    const r = await f.fetch()
    assert.equal(r.reason, reason)
    assert.equal(r.collection, 'REVIEW')
    assert.equal(r.progress.DESC.refs.length, 0)
    assert.ok(r.failedRef)
    assert.deepEqual(await f.replay(), { ...r, requests: 0 })
    assert(!JSON.stringify(r).includes('private body'))
    assert.equal(f.calls.length, 1)
  }
})

test('the first 429 or 503 pauses even with spare budget, rounding retry deadlines upwards', async (t) => {
  let now = (end + 1234) * 1000 + 875
  t.mock.method(Date, 'now', () => now)
  for (const status of [429, 503]) {
    const f = fixture(t, (u, n) =>
      n === 2 ? new Response(null, { status, headers: { 'Retry-After': '4' } }) : ordered(u, rows),
    )
    const r = await f.fetch(4)
    assert.equal(r.requests, 2)
    assert.equal(r.reason, 'HTTP_' + status)
    assert.equal(r.collection, 'PAUSED')
    assert.equal(r.retryAfter, 4)
    assert.equal(r.retryAt, Math.floor(now / 1000) + 5)
    assert.equal(r.progress.DESC.terminal, true)
    assert.ok(r.failedRef)
    assert.deepEqual(await f.replay(), { ...r, requests: 0 })
    now = r.retryAt! * 1000 - 1
    assert.deepEqual(await f.fetch(4), { ...r, requests: 0 })
    now++
    assert.equal((await f.fetch(1)).collection, 'MATCHED')
    assert.deepEqual(f.calls.map(direction), ['DESC', 'ASC', 'ASC'])
  }
})

test('a missing page, a swapped direction, an altered terminal or a changed checkpoint never triggers repair', async (t) => {
  for (const sql of [
    'DELETE FROM page_receipts',
    'UPDATE page_receipts SET artifact=(SELECT artifact FROM page_receipts ORDER BY rowid DESC LIMIT 1)',
    'UPDATE page_receipts SET complete=0',
    "UPDATE jobs SET checkpoint=''",
    "UPDATE jobs SET state='ready', failure=NULL",
  ]) {
    const f = fixture(t, (u) => ordered(u, rows))
    await f.fetch()
    f.db.sql.exec(sql)
    await assert.rejects(f.replay(), /CHECKPOINT_MISMATCH|PAGE_BINDING|CAPTURE_TIME/)
    await assert.rejects(f.fetch(), /CHECKPOINT_MISMATCH|PAGE_BINDING|CAPTURE_TIME/)
    assert.equal(f.calls.length, 2)
  }
})

test('failed attempts cannot be reassigned to another direction or retried early', async (t) => {
  for (const mode of ['direction', 'deadline']) {
    const f = fixture(t, () => new Response(null, { status: 429, headers: { 'Retry-After': '55' } }))
    const r = await f.fetch()
    if (mode === 'direction') {
      const failed = f.db.get(r.failedRef!)
      const changed = f.db.put({ ...failed, request: failed.request.replace('DESC', 'ASC') })
      const stamp = f.db.get(r.receipt!)
      const body = f.db.body(r.receipt!).replace(r.failedRef!, changed)
      const replacement = f.db.put({ ...stamp, bytes: Buffer.from(body) })
      f.db.sql.prepare('UPDATE jobs SET checkpoint=?').run(replacement)
    } else f.db.sql.exec('UPDATE jobs SET ready=0')
    await assert.rejects(f.replay(), /PAGE_BINDING|CHECKPOINT_MISMATCH/)
    await assert.rejects(f.fetch(), /PAGE_BINDING|CHECKPOINT_MISMATCH/)
    assert.equal(f.calls.length, 1)
  }
})

test('an interrupted walk cannot be refetched after a deleted terminal or a future capture', async (t) => {
  let now = (end + 120) * 1000
  t.mock.method(Date, 'now', () => now)
  const f = fixture(t, (u) => ordered(u, rows))
  await f.fetch(1)
  now -= 1000
  await assert.rejects(f.fetch(), /CHECKPOINT_MISMATCH|CAPTURE_TIME/)
  now += 1000
  f.db.sql.exec('DELETE FROM page_receipts')
  await assert.rejects(f.fetch(), /CHECKPOINT_MISMATCH/)
  assert.equal(f.calls.length, 1)
})

// Interrupt after savePage commits, but roll back the review receipt and
// queue transition. The original lease and prior checkpoint stay intact.
async function interrupt(t: TestContext, f: ReturnType<typeof fixture>) {
  const finish = t.mock.method(f.db, 'finish', () => {
    throw Error('INTERRUPTED')
  })
  try {
    await assert.rejects(f.fetch(1), /INTERRUPTED/)
  } finally {
    finish.mock.restore()
  }
}

test('a first saved page is recovered only after lease expiry, with no repeat request', async (t) => {
  let now = (end + 800) * 1000
  t.mock.method(Date, 'now', () => now)
  const f = fixture(t, (u) => ordered(u, rows))
  await interrupt(t, f)
  now += 179999
  await assert.rejects(f.fetch(), /CHECKPOINT_MISMATCH/)
  assert.equal(f.calls.length, 1)
  now++
  const read = await f.replay()
  assert.equal(read.requests, 0)
  assert.equal(read.reason, 'EXPIRED_LEASE')
  assert.equal(read.receipt, null)
  assert.equal(read.progress.DESC.terminal, true)
  assert.equal(read.progress.ASC.terminal, false)
  const out = await f.fetch(1)
  assert.equal(out.collection, 'MATCHED')
  assert.equal(out.requests, 1)
  assert.deepEqual(f.calls.map(direction), ['DESC', 'ASC'])
  assert.deepEqual(await f.replay(), { ...out, requests: 0 })
})

test('an expired worker can close two saved terminal pages after a budget or rate pause', async (t) => {
  let now = (end + 800) * 1000
  t.mock.method(Date, 'now', () => now)
  for (const limited of [false, true]) {
    const f = fixture(t, (u, n) =>
      limited && n === 2
        ? new Response(null, { status: 429, headers: { 'Retry-After': '45' } })
        : ordered(u, rows),
    )
    const before = await f.fetch(limited ? 2 : 1)
    assert.equal(before.reason, limited ? 'HTTP_429' : 'REQUEST_BUDGET')
    if (limited) {
      now = before.retryAt! * 1000 - 1
      assert.equal((await f.fetch(1)).requests, 0)
      now++
    }
    await interrupt(t, f)
    now += 180000
    const out = await f.fetch(1)
    assert.equal(out.requests, 0)
    assert.equal(out.collection, 'MATCHED')
    assert.deepEqual(out.progress.DESC.refs, before.progress.DESC.refs)
    assert.deepEqual(f.calls.map(direction), limited ? ['DESC', 'ASC', 'ASC'] : ['DESC', 'ASC'])
    assert.deepEqual(await f.replay(), out)
  }
})

test('a stale busy lease cannot conceal deletion or substitution of an acknowledged prefix', async (t) => {
  let now = (end + 800) * 1000
  t.mock.method(Date, 'now', () => now)
  for (const change of ['delete', 'replace', 'erase-stamp']) {
    const f = fixture(t, (u) => ordered(u, rows))
    const old = await f.fetch(1)
    const ref = old.progress.DESC.refs[0]
    await interrupt(t, f)
    now += 180000
    if (change === 'delete') f.db.sql.prepare('DELETE FROM page_receipts WHERE artifact=?').run(ref)
    else if (change === 'replace') {
      const changed = f.db.put({ ...f.db.get(ref), bytes: Buffer.from(f.db.body(ref) + ' ') })
      f.db.sql.prepare('UPDATE page_receipts SET artifact=? WHERE artifact=?').run(changed, ref)
    } else f.db.sql.exec("UPDATE jobs SET checkpoint='',failure=NULL")
    await assert.rejects(f.fetch(), /CHECKPOINT_MISMATCH|PAGE_BINDING/)
    assert.equal(f.calls.length, 2)
  }
})

test('a stale lease cannot shorten a recorded delay or invent an unrecorded Retry-After', async (t) => {
  let now = (end + 800) * 1000
  t.mock.method(Date, 'now', () => now)
  const limited = () => new Response(null, { status: 429, headers: { 'Retry-After': '7200' } })
  const f = fixture(t, limited)
  await interrupt(t, f)
  now += 181000
  await assert.rejects(f.fetch(), /UNKNOWN_RETRY_DEADLINE/)
  assert.equal(f.calls.length, 1)
  const g = fixture(t, limited)
  await g.fetch(1)
  g.db.sql
    .prepare("UPDATE jobs SET state='busy',lease='abandoned',lease_until=?")
    .run(Math.floor(now / 1000))
  await assert.rejects(g.fetch(), /CHECKPOINT_MISMATCH/)
  assert.equal(g.calls.length, 1)
})

test('no unrestricted input, disabled TLS verification, or access to ordinary manual queues', async (t) => {
  const f = fixture(t, () => page([]))
  for (const args of [
    ['fetch', 'run', '0'],
    ['fetch', 'run', '5'],
    ['fetch', 'run', '1', 'x'],
    ['fetch', 'https://invalid', '1'],
    ['replay', 'run', '1'],
  ])
    await assert.rejects(f.run(...args), /USAGE/)
  const tls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    await assert.rejects(f.fetch(), /TLS_REQUIRED/)
  } finally {
    if (tls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = tls
  }
  assert.equal(f.calls.length, 0)
  await f.fetch(1)
  assert.equal(f.db.claim(), undefined)
})
