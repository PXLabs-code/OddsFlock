import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quotes, retryAfter, type SettlementRead } from '@/services/markets/sources'
import { id } from './reconciliation-fixture'

const market = (a: string, b: string, closed = true) => ({
  conditionId: id(300),
  clobTokenIds: JSON.stringify([a, b]),
  outcomePrices: JSON.stringify(['0', '1']),
  umaResolutionStatus: closed ? 'resolved' : 'proposed',
  closed,
})
function run(ids: string[], check?: () => Promise<void>) {
  const reports: [string, SettlementRead][] = []
  return quotes(ids, false, check, true, (token, details) => reports.push([token, details])).then(
    (prices) => ({ reports, prices }),
  )
}
const read = (status: SettlementRead['status'], attempts = 1, http: number | null = null) => ({
  status,
  http,
  attempts,
})
test('reordered settlement batches share one response, retain the observation time and report in each caller’s order', async (t) => {
  const now = 1800000000
  const clock = t.mock.method(Date, 'now', () => now * 1000)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls++
    const url = new URL(input)
    assert.equal(url.host, 'gamma-api.polymarket.com')
    assert.deepEqual(url.searchParams.getAll('clob_token_ids'), ['301', '302'])
    return Response.json([market('302', '301')])
  })
  const [a, b] = await Promise.all([run(['302', '301', '301']), run(['301', '302'])])
  assert.deepEqual(a.reports, [
    ['302', read('SETTLED')],
    ['301', read('SETTLED')],
  ])
  assert.deepEqual(b.reports, [...a.reports].reverse())
  assert.equal(a.prices.get('302')?.payout, 0)
  assert.equal(b.prices.get('301')?.payout, 1e6)
  assert.equal(b.prices.get('301')?.condition, id(300))
  clock.mock.mockImplementation(() => (now + 29) * 1000)
  assert.equal((await run(['302', '301'])).prices.get('301')?.observedAt, now)
  assert.equal(calls, 1)
  clock.mock.mockImplementation(() => (now + 30) * 1000)
  assert.equal((await run(['302', '301'])).prices.get('301')?.observedAt, now + 30)
  assert.equal(calls, 2)
})
test('each outcome carries only its own retry evidence including absent or pending prices', async (t) => {
  const inputs: string[][] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const p = new URL(input).searchParams
    inputs.push(p.getAll('clob_token_ids'))
    return Response.json(p.has('closed') ? [market('304', '305')] : [market('303', '399', false)])
  })
  const { prices, reports } = await run(['306', '303', '305', '304'])
  assert.deepEqual(inputs, [
    ['303', '304', '305', '306'],
    ['304', '305', '306'],
  ])
  assert.deepEqual(reports, [
    ['306', read('NOT_RETURNED', 2)],
    ['303', read('UNRESOLVED')],
    ['305', read('SETTLED', 2)],
    ['304', read('SETTLED', 2)],
  ])
  assert.equal(prices.get('303')?.payout, null)
  assert.equal(prices.has('306'), false)
})
test('a failed second query does not redirect, overwrite or taint a successful first read', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const p = new URL(input).searchParams
    assert.equal(init.redirect, 'manual')
    return p.has('closed')
      ? new Response('private', { status: 302, headers: { location: '/private' } })
      : Response.json([market('307', '399', false)])
  })
  assert.deepEqual((await run(['307', '308'])).reports, [
    ['307', read('UNRESOLVED')],
    ['308', read('UNAVAILABLE', 2, 302)],
  ])
})
test('invalid data, timeouts and transport errors return distinct redacted evidence', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    switch (new URL(input).searchParams.get('clob_token_ids')) {
      case '309':
        return new Response('private', { headers: { 'content-type': 'application/json' } })
      case '310':
        throw new DOMException('private', 'TimeoutError')
      case '311':
        throw Error('private')
      case '312':
        return new Response('private', { status: 503 })
      default:
        return Response.json({ error: 'private' })
    }
  })
  for (const [token, status] of [
    ['309', read('INVALID')],
    ['310', read('TIMEOUT')],
    ['311', read('UNAVAILABLE')],
    ['312', read('UNAVAILABLE', 1, 503)],
    ['313', read('INVALID')],
  ] as const) {
    assert.deepEqual((await run([token])).reports, [[token, status]])
  }
})
test('no report for general discovery, and an interrupted lease never submits a second request', async (t) => {
  let count = 0
  t.mock.method(globalThis, 'fetch', async () => {
    count++
    return Response.json([])
  })
  await quotes(['314'], false, undefined, false, () => assert.fail('display is not a settlement'))
  await quotes([id(316)], true, undefined, true, () => assert.fail('agent is not a settlement'))
  let guard = 0
  await assert.rejects(
    run(['315'], async () => {
      if (++guard === 2) throw Error('LEASE_LOST')
    }),
    /LEASE_LOST/,
  )
  assert.equal(count, 5)
})
test('Gamma HTTP 429 and an inherited host cooldown are distinct and do not contaminate the public data source', async (t) => {
  let count = 0
  const clock = t.mock.method(Date, 'now', () => 1800000500000)
  t.mock.method(globalThis, 'fetch', async () => {
    count++
    return count === 1
      ? new Response(null, { status: 429, headers: { 'retry-after': '9' } })
      : Response.json([market('317', '318')])
  })
  assert.deepEqual((await run(['317'])).reports, [['317', read('COOLDOWN', 1, 429)]])
  assert.deepEqual((await run(['318'])).reports, [['318', read('COOLDOWN')]])
  assert.equal(count, 1)
  assert.equal(retryAfter(), 0)
  clock.mock.mockImplementation(() => 1800000509000)
  assert.deepEqual((await run(['318'])).reports, [['318', read('SETTLED')]])
  assert.equal(count, 2)
})
