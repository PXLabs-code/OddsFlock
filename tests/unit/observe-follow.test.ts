// Contract tests only. Injected transports do not access a network and are
// never accepted by the CLI as evidence of a real account or a live fill.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeFollow } from '../../scripts/observe-follow'

const now = 1_800_000_000
const from = now - 120
const user = '0x' + '1'.repeat(40)
const other = '0x' + '2'.repeat(40)
const secret = 'do-not-print-this'
const tx = '0x' + 'a'.repeat(64)
const row = {
  type: 'TRADE',
  proxy_wallet: user,
  token_id: '123',
  transaction_hash: tx,
  condition_id: '0x' + 'b'.repeat(64),
  timestamp: now,
  side: 'BUY',
  price: 0.3000005,
  size: 2.0000005,
  usdc_size: 0.63,
  name: secret,
  title: secret,
}
function page(data: unknown[] = [row], next: string | null = null, offset = 0) {
  return { data, pagination: { limit: 100, offset, has_more: next !== null, next_cursor: next } }
}
function collect(send: (req: Request) => Promise<Response>, args = [String(from), user]) {
  let tick = now * 1000
  return Array.fromAsync(
    observeFollow(args, {
      send,
      now: () => tick,
      wait: async (ms) => {
        tick += ms
      },
    }),
  )
}

test('one common cutoff, same-second continuation, exact micro units and public ID', async () => {
  const calls: Request[] = []
  const outputs = await collect(
    async (req) => {
      calls.push(req)
      if (calls.length === 1) return Response.json(page([row], secret))
      if (calls.length === 2)
        return Response.json(
          page(
            [
              { ...row, side: 'SELL', usdc_size: null },
              { ...row, timestamp: from + 1, condition_id: '0x03' + '1'.repeat(60) },
            ],
            null,
            1,
          ),
        )
      return Response.json(page([]))
    },
    [String(from), user, other],
  )
  assert.equal(calls.length, 3)
  for (const [i, req] of calls.entries()) {
    const url = new URL(req.url)
    assert.equal(url.origin + url.pathname, 'https://data-api.polymarket.com/v2/activity')
    assert.equal(url.searchParams.get('start'), String(from + 1))
    assert.equal(url.searchParams.get('end'), String(now))
    assert.equal(url.searchParams.get('type'), 'TRADE')
    assert.equal(url.searchParams.get('sort_direction'), 'DESC')
    assert.equal(url.searchParams.get('cursor'), i === 1 ? secret : null)
    assert.equal(url.searchParams.get('user'), i < 2 ? user : other)
    assert.equal(req.method, 'GET')
    assert.equal(req.credentials, 'omit')
    assert.equal(req.redirect, 'manual')
    assert(!req.headers.has('cookie') && !req.headers.has('authorization'))
  }
  const [first, empty] = outputs
  assert(first.ok && first.complete)
  assert.equal(first.pages, 2)
  assert.equal(first.rows.length, 3)
  const [buy, sell, short] = first.rows
  assert.equal(buy.size, 2_000_001)
  assert.equal(buy.price, 300_001)
  assert.equal(buy.amount, 600_002)
  assert.equal(buy.reportedAmount, 630_000)
  assert.equal(sell.reportedAmount, null)
  assert(short.shortCondition)
  const raw = [tx, '123', 'BUY', now, 2000001, 300001].join('/')
  assert.equal(buy.sourceRef, 'sha256:' + createHash('sha256').update(raw).digest('base64'))
  assert.equal(first.through, empty.through)
  assert.equal(first.readAt, now + 1)
  assert(empty.ok && empty.complete && empty.rows.length === 0)
  assert(!JSON.stringify(outputs).includes(secret))
})

test('an identity collision across pages retains every observation and fails closed', async () => {
  let n = 0
  const [out] = await collect(async () =>
    Response.json(n++ ? page([{ ...row, usdc_size: 1 }, row], null, 1) : page([row], secret)),
  )
  assert.equal(out.ok, false)
  assert.equal(out.complete, true)
  assert.equal(out.reason, 'AMBIGUOUS')
  assert.equal(out.ambiguousRows, 3)
  assert.equal(out.rows.length, 3)
  assert(out.rows.every((r) => r.ambiguous))
  assert.notEqual(out.rows[0].reportedAmount, out.rows[1].reportedAmount)
})

test('invalid windows, identity, fields, ordering and incomplete envelopes are never accepted', async () => {
  for (const bad of [
    page([{ ...row, timestamp: from }]),
    page([{ ...row, timestamp: now + 1 }]),
    page([{ ...row, timestamp: now - 1 }, row]),
    page([{ ...row, proxy_wallet: other }]),
    page([{ ...row, type: 'TIP' }]),
    page([{ ...row, token_id: secret }]),
    page([{ ...row, size: '1' }]),
    page([{ ...row, usdc_size: -1 }]),
    page([{ ...row, price: 1.1 }]),
    page([{ ...row, transaction_hash: secret }]),
    page([{ ...row, condition_id: secret }]),
    page([{ ...row, side: secret }]),
    page([], secret),
    page([row], null, 1),
    { ...page(), pagination: { ...page().pagination, has_more: true } },
    { data: [] },
    { ...page(), error: secret },
  ]) {
    const [out] = await collect(async () => Response.json(bad))
    assert(!out.ok && !out.complete && out.reason)
    assert(!JSON.stringify(out).includes(secret))
  }
  const repeated = JSON.stringify(page()).replace('"price":', '"price":1,"price":')
  const [json] = await collect(
    async () => new Response(repeated, { headers: { 'Content-Type': 'application/json' } }),
  )
  assert.equal(json.reason, 'INVALID_JSON')
  assert.equal(json.ok, false)
})

test('a cyclic cursor or the page cap never turns a prefix into a completed observation', async () => {
  for (const cycle of [true, false]) {
    let n = 0
    const [out] = await collect(async () => {
      const i = n++
      return Response.json(page([{ ...row, timestamp: now - i }], cycle ? secret : String(i), i))
    })
    assert.equal(out.reason, cycle ? 'CURSOR_CYCLE' : 'PAGE_LIMIT')
    assert.equal(n, cycle ? 2 : 50)
    assert.equal(out.pages, cycle ? 1 : 50)
    assert(!out.complete && !out.ok)
  }
})

test('429 stops dispatch immediately and emits explicit unread packets for remaining addresses', async () => {
  let n = 0
  const [out, skipped] = await collect(async () => {
    if (n++ === 0) return Response.json(page([row], secret))
    return new Response(secret, { status: 429, headers: { 'Retry-After': '7' } })
  }, [String(from), user, other])
  assert.equal(n, 2)
  assert.equal(out.reason, 'HTTP_429')
  assert.equal(out.rows.length, 1)
  assert(!out.ok && !out.complete)
  assert.equal(skipped.reason, 'STOPPED_HTTP_429')
  assert.equal(skipped.readAt, null)
  assert.equal(skipped.receipts.length, 0)
  assert(!JSON.stringify([out, skipped]).includes(secret))
})

test('bad arguments fail before dispatch and private network errors remain opaque', async () => {
  let calls = 0
  const send = async () => {
    calls++
    throw Error(secret)
  }
  for (const args of [
    [],
    [String(now), user],
    ['0', user],
    [String(from), user, user],
    [String(from), user, secret],
    [String(from), '0x' + '0'.repeat(40)],
  ])
    await assert.rejects(collect(send, args), /USAGE/)
  assert.equal(calls, 0)
  const [out] = await collect(send)
  assert.equal(out.reason, 'NETWORK')
  assert(!JSON.stringify(out).includes(secret))
})
