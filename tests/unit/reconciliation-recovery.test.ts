import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Archive } from '../../scripts/reconciliation/archive'
import { runCapture } from '../../scripts/reconciliation/capture'
import { inspectJob, schedule, workOnce } from '../../scripts/reconciliation/jobs'
import { Markets } from '../../scripts/reconciliation/markets'
import { decodePage, lossless, manifestJson, publishedPage } from '../../scripts/reconciliation/pages'
import { Reader } from '../../scripts/reconciliation/public-read'
import { incident } from '../../scripts/reconciliation/xtx'

const { wallet, start, end, period } = incident
const w = { wallet, start, end }
const condition = '0x' + '2'.repeat(64)
const trade = JSON.stringify({
  transaction_hash: '0x' + '1'.repeat(64),
  condition_id: condition,
  token_id: '7',
  proxy_wallet: wallet,
  timestamp: start + 1,
  type: 'TRADE',
  side: 'BUY',
})
// Inject raw JSON tokens so the test itself cannot round them.
function page(size: string, price: string, amount: string) {
  return `{"data":[${trade.slice(0, -1)},"size":${size},"price":${price},"usdc_size":${amount}}],
    "pagination":{"has_more":false,"next_cursor":null}}`
}
const reply = (body: string) => new Response(body, { headers: { 'Content-Type': 'application/json' } })

test('public BUY walks compare the exact values of decimal and exponential JSON numbers on replay', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const desc = page('1.0E+1', '1e-7', '1e-6')
  const asc = page('10', '0.000000100', '0.000001')
  assert.deepEqual(publishedPage(desc, w), publishedPage(asc, w))
  const directions: string[] = []
  const capture = await runCapture(db, ['fetch', 'exponents', '2'], {
    minDelayMs: 0,
    fetcher: async (url) => {
      const dir = new URL(String(url)).searchParams.get('sort_direction')!
      directions.push(dir)
      return reply(dir === 'DESC' ? desc : asc)
    },
  })
  assert.deepEqual(directions, ['DESC', 'ASC'])
  assert.equal(capture.collection, 'MATCHED')
  assert.ok('summary' in capture)
  assert.equal(capture.summary.subMicroPrices, 1)
  assert.equal(capture.summary.simulation.totals.publicNotional, '0.000001')
  const replay = await runCapture(db, ['replay', 'exponents'])
  assert.equal(replay.requests, 0)
  assert.ok('summary' in replay)
  assert.equal(replay.receiptDigest, capture.receiptDigest)
  assert.deepEqual(replay.summary, capture.summary)
  assert.equal(replay.eligible, false)
})

test('a price difference hidden by float conversion still breaks the two-way match', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const left = '1.000000000000000001e-7'
  const right = '1e-7'
  assert.equal(Number(left), Number(right))
  let calls = 0
  const report = await runCapture(db, ['fetch', 'precision', '2'], {
    minDelayMs: 0,
    fetcher: async () => reply(page('10', ++calls === 1 ? left : right, '1e-6')),
  })
  assert.equal(report.collection, 'REVIEW')
  assert.equal(report.reason, 'PAGE_MISMATCH')
})

test('bounded number conversion is confined to published financial tokens and never rounds micro units', () => {
  const raw = page('0.002E-3', '0.05e+01', '1000e-9')
  const [trade] = publishedPage(raw, w).rows
  assert.equal(trade.quantity, '2')
  assert.equal(trade.priceDecimal, '0.5')
  assert.equal(trade.amount, '1')
  assert.throws(() => decodePage(raw, w), /INVALID_DECIMAL/)
  assert.equal(decodePage(page('0.000002', '0.5', '0.000001'), w).rows[0].amount, '1')
  assert.deepEqual(lossless('{"size":1e-6}'), { size: '1e-6' })
  assert.throws(() => manifestJson('{"price":1e0}'), /MANIFEST_INTEGER/)
  for (const value of [
    '1e-7',
    '1.000000000000000001e-6',
    '1e1000000',
    '1e-1000000',
    '1e' + '0'.repeat(99),
  ]) {
    assert.throws(() => publishedPage(page(value, '0.5', '1'), w), /INVALID_DECIMAL/)
    assert.throws(() => publishedPage(page('1', '0.5', value), w), /INVALID_DECIMAL/)
  }
  for (const price of ['1e-99', '1e9999999999999', '1.0000000000000000001e0', '-1e-7'])
    assert.throws(() => publishedPage(page('1', price, '1'), w), /INVALID_DECIMAL/)
  for (const quoted of ['"1e-6"', '"0.000001"']) {
    assert.throws(() => publishedPage(page(quoted, '0.5', '1'), w), /LEGACY_PAGE_SHAPE/)
    assert.throws(() => publishedPage(page('1', quoted, '1'), w), /LEGACY_PAGE_SHAPE/)
    assert.throws(() => publishedPage(page('1', '0.5', quoted), w), /LEGACY_VALUE_MISMATCH/)
  }
})

test('sample loops stop on a long upstream wait and return the original retry time to the queue', async (t) => {
  for (const plan of [
    { task: 'probe' },
    { task: 'references' },
    { task: 'market', token: '7', condition },
  ] as const) {
    const db = new Archive(':memory:')
    t.after(() => db.close())
    const now = end + 1
    const id = schedule(db, { ...w, ...plan, period, run: plan.task, budget: 20 }, now)
    const status = plan.task === 'references' ? 503 : 429
    let calls = 0
    const options = {
      minDelayMs: 0,
      fetcher: async () => {
        if (++calls === 1) return reply(page('2', '0.5', '1'))
        return new Response(null, { status, headers: { 'Retry-After': '300' } })
      },
    }
    const result = await workOnce(db, options, () => now)
    assert.equal(result.state, 'ready')
    assert.equal(calls, 2)
    const job = inspectJob(db, id)
    assert.equal(job.failure, 'HTTP_' + status)
    assert.equal(job.ready, now + 300)
    assert.equal(job.result, null)
    assert.equal((await workOnce(db, options, () => now + 299)).state, 'idle')
    assert.equal(calls, 2)
  }
})

test('an exhausted 429 interrupts sampling even without a hint, while a control 400 stays local', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const waits: number[] = []
  const blocked = new Reader(db, {
    budget: 20,
    minDelayMs: 0,
    wait: async (ms) => waits.push(ms),
    fetcher: async () => new Response(null, { status: 429 }),
  })
  await assert.rejects(new Markets(blocked).officialReferences(w, period), /HTTP_429/)
  assert.equal(blocked.remaining, 17)
  assert.deepEqual(waits, [1000, 2000])
  const reader = new Reader(db, {
    budget: 20,
    minDelayMs: 0,
    fetcher: async (url) => {
      const params = new URL(String(url)).searchParams
      if (params.get('cursor') === 'invalid-control') return new Response(null, { status: 400 })
      return reply(page('2', '0.5', '1'))
    },
  })
  const probe = await new Markets(reader).probe(w)
  assert.equal(probe.status, 'OBSERVED')
  assert.match(JSON.stringify(probe.observations.invalidCursor), /HTTP_400/)
  assert.ok(probe.observations.repeat)
})
