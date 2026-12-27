import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPolymarket } from '../../src/v4/polymarket'
import { limits, PublicReads } from '../../src/v4/polymarket/source'
import { walkClosed } from '../../src/v4/polymarket/closed'
import { coverage, realizedDrawdown } from '../../src/v4/metrics/evidence'
import { wallet } from './public-data.mjs'

const address = wallet(1),
  asOf = 1_790_000_000
const now = () => asOf * 1000
function row(id: number, pnl = 1, price = 0.5, size = 4) {
  return {
    status: 'CLOSED',
    proxy_wallet: address,
    token_id: String(id),
    last_event_at: asOf - id,
    avg_price: price,
    total_size: size,
    realized_pnl: pnl,
  }
}
function page(rows: ReturnType<typeof row>[], cursor: string | null) {
  return Response.json({ data: rows, pagination: { next_cursor: cursor, has_more: cursor !== null } })
}

test('win rate includes zero outcomes, groups by UTC, and distinguishes a zero return from a missing basis', () => {
  const rows = [row(1, 2), row(2, 0), row(3, -1.125, 0.3, 0), row(86401, 1)]
  const result = coverage(rows, asOf, true)
  assert.deepEqual(result.summary, {
    profitable: 2,
    losing: 1,
    flat: 1,
    activeDays: 2,
    worstMicro: -1125000,
    bestMicro: 2000000,
    winRateBps: 5000,
  })
  assert.equal(result.missingCost, 1)
  assert.equal(coverage(rows, asOf, false).summary, null)
  assert.equal(coverage([], asOf, true).summary, null)
})

test('realized decline uses an earlier peak, handles negative levels, no decline and unavailable input', () => {
  const points = (...values: number[]) => values.map((pnlMicro, i) => ({ at: i + 1, pnlMicro }))
  assert.deepEqual(realizedDrawdown(points(20, 18, 29, 21, 25, 35)), {
    peakAt: 3,
    troughAt: 4,
    declineMicro: 8,
    observations: 6,
  })
  assert.equal(realizedDrawdown(points(-10, -50, -1, -3))?.declineMicro, 40)
  assert.equal(realizedDrawdown(points(1, 2, 3))?.declineMicro, 0)
  assert.equal(realizedDrawdown(points(1)), null)
  assert.equal(realizedDrawdown(points(Number.MAX_SAFE_INTEGER, -1)), null)
  assert.equal(realizedDrawdown(points(5, 2).reverse()), null)
  assert.equal(realizedDrawdown(null), null)
})

test('all cursor requests carry the same window and owner, with explicit left-open start and inclusive end', async () => {
  for (const [period, days] of [
    ['day', 1],
    ['week', 7],
    ['month', 30],
    ['all', Infinity],
  ] as const) {
    const calls: URLSearchParams[] = []
    const reads = new PublicReads({
      now,
      fetcher: async (input) => {
        const q = new URL(String(input)).searchParams
        calls.push(q)
        return q.has('cursor') ? page([row(1)], null) : page([row(0)], 'opaque cursor +&=')
      },
    })
    const result = await walkClosed(reads, address, period, asOf, reads.deadline(), 'board')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].get('cursor'), 'opaque cursor +&=')
    for (const q of calls) {
      assert.equal(q.get('user'), address)
      assert.equal(q.get('start'), days === Infinity ? null : String(asOf - days * 86400 + 1))
      assert.equal(q.get('end'), String(asOf))
      assert.equal(q.get('limit'), String(limits.pageSize))
    }
    assert.equal(result.coverage?.complete, true)
    assert.equal(result.coverage?.checked, 2)
    assert.equal(result.closed.roiBps, 5000)
  }
})

test('an early cost gap stops only the fast scan and never grants a partial ROI or win rate', async () => {
  let reads = 0
  const fetcher: typeof fetch = async (input) => {
    reads++
    const q = new URL(String(input)).searchParams
    return q.has('cursor') ? page([row(2, -1)], null) : page([row(1, 2, 0.5, 0)], 'more')
  }
  const reader = new PublicReads({ now, fetcher })
  const result = await walkClosed(reader, address, 'month', asOf, reader.deadline(), 'board')
  assert.equal(reads, 1)
  assert.equal(result.closed.events, null)
  assert.equal(result.coverage?.complete, false)
  assert.equal(result.coverage?.missingCost, 1)
  assert.equal(result.coverage?.summary, null)
  assert.equal(result.sample, null)
  const deep = await createPolymarket({ now, fetcher }).inspectHistory(address, 'month')
  assert.equal(reads, 3)
  assert.equal(deep.pages, 2)
  assert.equal(deep.closed.reason, 'unknown_cost')
  assert.equal(deep.closed.roiBps, null)
  assert.equal(deep.coverage?.summary?.winRateBps, 5000)
  assert.equal(deep.coverage?.complete, true)
  assert(!JSON.stringify(deep).includes('token_id'))
})

test('deep review can finish beyond the board cap without changing the shared ranking or cached read', async () => {
  const api = createPolymarket({
    now,
    fetcher: async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/leaderboard'))
        return Response.json({ data: [{ user_id: address, pnl: 1, rank: 1 }] })
      const i = Number(url.searchParams.get('cursor') ?? 1)
      return page([row(i)], i < 6 ? String(i + 1) : null)
    },
  })
  const local = { asOf, agents: [], viewer: { id: 'demo-a' as const, nextCreationAt: 0 } }
  const board = async () => (await api.getBoard(local, 'week')).references[0]
  const fast = await board()
  assert.equal(fast.closedPages, limits.pages)
  assert.equal(fast.roiRank, null)
  const deep = await api.inspectHistory(address, 'week')
  assert.equal(deep.closed.roiBps, 5000)
  assert.equal(deep.coverage?.checked, 6)
  assert.equal(deep.pages, 6)
  assert.equal((await board()).roiRank, null)
  assert.equal((await api.inspectHistory(address, 'week')).cached, true)
})

test('deep review rejects oversized pages, future activity, mixed wallets, loops, duplicates and excessive pagination', async () => {
  for (const problem of ['oversized', 'future', 'other', 'cycle', 'duplicate', 'cap']) {
    let calls = 0
    const api = createPolymarket({
      now,
      fetcher: async () => {
        calls++
        switch (problem) {
          case 'oversized':
            return page(
              Array.from({ length: limits.deepPageSize + 1 }, (_, i) => row(i)),
              null,
            )
          case 'future':
            return page([{ ...row(1), last_event_at: asOf + 1 }], null)
          case 'other':
            return page([{ ...row(1), proxy_wallet: wallet(7) }], null)
          case 'cycle':
            return page([row(calls)], 'same')
          case 'duplicate':
            return page([row(1)], calls === 1 ? 'more' : null)
          default:
            return page([row(calls)], String(calls))
        }
      },
    })
    const pending = api.inspectHistory(address, 'week')
    if (problem === 'cap' || problem === 'duplicate') {
      const result = await pending
      assert.equal(result.closed.reason, problem === 'cap' ? 'incomplete' : 'invalid')
      assert.equal(result.closed.events, null)
      assert(!result.coverage?.summary)
      assert.equal(calls, problem === 'cap' ? limits.deepPages : 2)
    } else await assert.rejects(pending, /BAD_POLYMARKET_RESPONSE/)
  }
})

test('cache anchor expires on elapsed registry time and never reuses future observations after clock rollback', async () => {
  let stamp = asOf
  const ends: number[] = []
  const api = createPolymarket({
    now: () => stamp * 1000,
    fetcher: async (input) => {
      ends.push(Number(new URL(String(input)).searchParams.get('end')))
      return page([], null)
    },
  })
  for (const offset of [0, 59, 60, -5]) {
    stamp = asOf + offset
    const result = await api.inspectHistory(address, 'day')
    assert.equal(result.asOf, offset === 59 ? asOf : stamp)
  }
  assert.deepEqual(ends, [asOf, asOf + 60, asOf - 5])
})

test('stream client accepts fragmented records only with one matching completion and monotonic counts', async () => {
  const { parseReview } = await import('../../src/v4/client')
  const inspect = { inspection: { address, period: 'week', pages: 1, coverage: null } }
  const count = { progress: { pages: 1, received: 3 } }
  const stream = (records: unknown[], truncated = false) => {
    const text = records.map((r) => JSON.stringify(r)).join('\n') + (truncated ? '' : '\n')
    const body = new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
  }
  const emitted: number[] = []
  assert.deepEqual(
    await parseReview(stream([count, inspect]), address, 'week', (r) => emitted.push(r.received)),
    inspect.inspection,
  )
  assert.deepEqual(emitted, [3])
  for (const invalid of [
    [count],
    [inspect],
    [count, count, inspect],
    [count, inspect, inspect],
    [count, { error: { code: 'READ_FAILED' } }],
    [count, { progress: { pages: 2, received: 1 } }, inspect],
    [count, { inspection: { ...inspect.inspection, address: wallet(9) } }],
  ]) {
    await assert.rejects(parseReview(stream(invalid), address, 'week', () => {}))
  }
  await assert.rejects(parseReview(stream([count, inspect], true), address, 'week', () => {}))
})
