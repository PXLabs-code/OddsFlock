import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { canonical } from '@/features/reconciliation/amount'
import { candidates } from '@/features/reconciliation/polygon'
import { Archive } from '../../scripts/reconciliation/archive'
import { compareIncidentCash } from '../../scripts/reconciliation/incident-cash'
import { incident } from '../../scripts/reconciliation/xtx'

const { claimedOpening: open, claimedClosing: close, start, end, wallet } = incident
const hex = (v: number) => '0x' + v.toString(16)
const word = (v: bigint | number) => '0x' + v.toString(16).padStart(64, '0')
const blocks = new Map([
  [open, start],
  [open + 1, start + 2],
  [close, end - 1],
  [close + 1, end + 1],
  [close + 10, end + 18],
])
type Mutate = (result: unknown, index: number, node: number) => unknown
function fixture(t: TestContext, mutate: Mutate = (r) => r) {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const count = [0, 0]
  const options = {
    minDelayMs: 0,
    wait: async () => {},
    fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const node = ['https://polygon-bor-rpc.publicnode.com/', 'https://polygon.drpc.org/'].indexOf(
        String(input),
      )
      assert(node !== -1)
      assert.equal(init?.method, 'POST')
      assert.equal(init?.credentials, 'omit')
      assert.equal(init?.redirect, 'error')
      const { method, params, id } = JSON.parse(String(init?.body))
      const index = count[node]++
      let result: unknown
      if (method === 'eth_chainId') result = '0x89'
      else if (method === 'eth_getBlockByNumber') {
        const n = params[0] === 'finalized' ? close + 10 : Number(params[0])
        assert(blocks.has(n))
        assert.equal(params[1], false)
        result = {
          number: hex(n),
          hash: word(n),
          parentHash: word(n - 1),
          timestamp: hex(blocks.get(n)!),
        }
      } else {
        assert([hex(open), hex(close)].includes(params[1]))
        if (method === 'eth_getCode') {
          assert.equal(params[0], candidates.pUSD)
          result = '0x1234'
        } else {
          assert.equal(method, 'eth_call')
          assert.equal(params[0].to, candidates.pUSD)
          if (params[0].data === '0x313ce567') result = word(6)
          else {
            assert.equal(params[0].data, '0x70a08231' + wallet.slice(2).padStart(64, '0'))
            result = word(params[1] === hex(open) ? 11072327360n : 40994501843n)
          }
        }
      }
      const value = mutate(result, index, node)
      if (value instanceof Response) return value
      return Response.json({ id, jsonrpc: '2.0', result: value })
    },
  }
  return {
    db,
    count,
    fetch: (fetchPerHost = 16) => compareIncidentCash(db, { fetchPerHost }, options),
    replay: (receipt: string) => compareIncidentCash(db, { replay: receipt }, options),
  }
}

test('two independent sets of pinned observations replay without I/O or mutating canonical blocks', async (t) => {
  const f = fixture(t)
  const report = await f.fetch()
  assert.equal(report.status, 'OBSERVATIONS_AGREE')
  assert.equal(report.receiptVersion, 'v2')
  for (const { headers } of report.nodes) {
    assert.equal(headers.rangeChecked, true)
    assert.equal(headers.opening.rechecked, true)
    assert.equal(headers.closing.rechecked, true)
  }
  assert.deepEqual(report.observation, {
    opening: '11072.327360',
    closing: '40994.501843',
    cashChange: '29922.174483',
    openingBlock: open,
    closingBlock: close,
    sameRuntime: true,
    matchesReportedBalances: true,
  })
  assert.equal(report.eligible, false)
  assert.equal(report.decision, 'D')
  assert.equal(report.profit, null)
  assert.deepEqual(f.count, [16, 16])
  const replay = await f.replay(report.receipt)
  assert.equal(replay.status, report.status)
  assert.deepEqual(replay.observation, report.observation)
  assert.deepEqual(
    replay.nodes.map((n) => n.headers),
    report.nodes.map((n) => n.headers),
  )
  assert.deepEqual(f.count, [16, 16])
  for (const node of replay.nodes) assert.equal(node.requests, 0)
  for (const table of ['blocks', 'assessments', 'staged', 'approvals', 'jobs'])
    assert.equal(f.db.sql.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
})

test('six calls capture both boundaries before any state request, partial pairs stay explicit', async (t) => {
  const f = fixture(t)
  const r = await f.fetch(6)
  assert.deepEqual(f.count, [6, 6])
  assert.equal(r.status, 'INCOMPLETE')
  assert.equal(r.observation, null)
  for (const { refs } of JSON.parse(f.db.body(r.receipt))) {
    assert.deepEqual(
      refs.map((ref: string) => {
        const { method, params } = JSON.parse(f.db.get(ref).request)
        return [method, params]
      }),
      [
        ['eth_chainId', []],
        ...['finalized', hex(open), hex(open + 1), hex(close), hex(close + 1)].map((n) => [
          'eth_getBlockByNumber',
          [n, false],
        ]),
      ],
    )
  }
  for (const { headers, reason } of r.nodes) {
    assert.equal(reason, 'REQUEST_BUDGET')
    assert.equal(headers.chainId, 137)
    assert.equal(headers.finalized?.number, close + 10)
    assert.equal(headers.rangeChecked, true)
    for (const [edge, n] of [
      [headers.opening, open],
      [headers.closing, close],
    ] as const) {
      assert.equal(edge.boundaryChecked, true)
      assert.equal(edge.rechecked, null)
      assert.deepEqual(edge.before, { number: n, hash: word(n), parent: word(n - 1), at: blocks.get(n) })
      assert.deepEqual(edge.after, {
        number: n + 1,
        hash: word(n + 1),
        parent: word(n),
        at: blocks.get(n + 1),
      })
    }
  }
  assert.deepEqual(await f.replay(r.receipt), {
    ...r,
    nodes: r.nodes.map((n) => ({ ...n, requests: 0 })),
  })
  assert.deepEqual(f.count, [6, 6])
  const partial = await fixture(t).fetch(5)
  for (const { headers } of partial.nodes) {
    assert.equal(headers.opening.boundaryChecked, true)
    assert.equal(headers.closing.before?.at, end - 1)
    assert.equal(headers.closing.after, null)
    assert.equal(headers.closing.boundaryChecked, false)
    assert.equal(headers.rangeChecked, false)
  }
})

test('a pruned first state, missing last balance or rate failure leaves headers but no balances', async (t) => {
  for (const step of [6, 8, 13]) {
    const f = fixture(t, (r, i, node) =>
      !node || step !== i
        ? r
        : step === 8
          ? new Response(null, { status: 429, headers: { 'Retry-After': '35' } })
          : null,
    )
    const report = await f.fetch()
    assert.equal(report.status, 'INCOMPLETE')
    assert.equal(report.observation, null)
    assert.equal(report.profit, null)
    assert.equal(report.decision, 'D')
    assert.equal(report.eligible, false)
    assert.doesNotMatch(
      JSON.stringify(report),
      /11072\.327360|40994\.501843|cashChange|matchesReportedBalances/,
    )
    assert.deepEqual(f.count, [16, step + 1])
    const [full, partial] = report.nodes
    assert.equal(full.reason, null)
    assert.equal(partial.reason, step === 8 ? 'HTTP_429' : 'MISSING_HISTORY')
    assert.equal(partial.headers.rangeChecked, true)
    assert.equal(partial.headers.opening.rechecked, step === 13 ? true : null)
    assert.equal(partial.headers.closing.rechecked, null)
    for (const key of ['opening', 'closing'] as const) {
      assert.deepEqual(partial.headers[key].before, full.headers[key].before)
      assert.deepEqual(partial.headers[key].after, full.headers[key].after)
    }
    if (step === 8) {
      const failure = JSON.parse(f.db.body(report.receipt))[1].failedRef
      assert.equal(partial.retryAt, f.db.get(failure).captured + 36)
    }
    const replay = await f.replay(report.receipt)
    assert.deepEqual(replay, { ...report, nodes: report.nodes.map((n) => ({ ...n, requests: 0 })) })
    assert.deepEqual(f.count, [16, step + 1])
  }
})

// Build a synthetic old receipt from the fixture's replies. The old and new
// orders differ at calls 5–11. Regenerate each wire id, including rereads.
function legacyReceipt(db: Archive, current: string, stopBeforeOpeningState = false) {
  const raw = db.get(current)
  const request = canonical({ ...JSON.parse(raw.request), kind: 'incident-cash/v1' })
  const sets = JSON.parse(db.body(current)) as { series: number; refs: string[] }[]
  const order = [0, 1, 2, 3, 6, 7, 8, 9, 10, 4, 5, 11, 12, 13, 14, 15]
  const legacy = sets.map(({ series, refs }) => {
    const copy = (index: number, position: number) => {
      const source = db.get(refs[index])
      const id = series * 16 + position + 1
      const rpc = canonical({ ...JSON.parse(source.request), id })
      const body = canonical({ ...JSON.parse(db.body(refs[index])), id })
      return db.put({ ...source, request: rpc, captured: raw.captured, bytes: Buffer.from(body) })
    }
    return {
      series,
      refs: (stopBeforeOpeningState ? order.slice(0, 4) : order).map(copy),
      reason: stopBeforeOpeningState ? 'REQUEST_BUDGET' : null,
      failedRef: null,
    }
  })
  return db.put({ ...raw, request, bytes: Buffer.from(canonical(legacy)) })
}

test('v1 receipts retain the interleaved order and a changed version cannot pass as a new capture', async (t) => {
  const f = fixture(t)
  const now = await f.fetch()
  const id = legacyReceipt(f.db, now.receipt)
  const old = await f.replay(id)
  assert.equal(old.receiptVersion, 'v1')
  assert.equal(old.status, 'OBSERVATIONS_AGREE')
  assert.deepEqual(old.observation, now.observation)
  assert.deepEqual(
    old.nodes,
    now.nodes.map((n) => ({ ...n, requests: 0 })),
  )
  const partial = await f.replay(legacyReceipt(f.db, now.receipt, true))
  assert.equal(partial.status, 'INCOMPLETE')
  assert.equal(partial.nodes[0].headers.opening.boundaryChecked, true)
  assert.equal(partial.nodes[0].headers.closing.before, null)
  assert.equal(partial.observation, null)
  for (const [a, b] of [
    [id, now.receipt],
    [now.receipt, id],
  ]) {
    const bad = f.db.put({ ...f.db.get(a), request: f.db.get(b).request })
    const replay = await f.replay(bad)
    assert.equal(replay.status, 'INCOMPLETE')
    assert.equal(replay.observation, null)
    assert.equal(replay.nodes[0].reason, 'RPC_CHECKPOINT')
  }
  assert.deepEqual(f.count, [16, 16])
})

test('a v1 chain probe without series or retry metadata replays as failure with no inferred headers', async (t) => {
  const f = fixture(t)
  const current = await f.fetch(1)
  const raw = f.db.get(current.receipt)
  const request = canonical({ ...JSON.parse(raw.request), kind: 'incident-cash/v1' })
  const probes = current.nodes.map(({ host }) => ({
    refs: [],
    reason: 'UNAVAILABLE',
    failedRef: f.db.put({
      source: 'B',
      upstream: host,
      status: 0,
      captured: raw.captured,
      request: canonical({ method: 'eth_chainId', params: [], jsonrpc: '2.0', id: 1 }),
      bytes: Buffer.from('UNAVAILABLE'),
    }),
  }))
  const id = f.db.put({ ...raw, request, bytes: Buffer.from(canonical(probes)) })
  const r = await f.replay(id)
  assert.equal(r.receiptVersion, 'v1')
  assert.equal(r.observation, null)
  assert.equal(r.status, 'INCOMPLETE')
  for (const n of r.nodes) {
    assert.equal(n.requests, 0)
    assert.equal(n.reason, 'UNAVAILABLE')
    assert.equal(n.headers.chainId, null)
    assert.equal(n.headers.finalized, null)
    assert.equal(n.headers.opening.before, null)
    assert.equal(n.headers.closing.before, null)
  }
  assert.deepEqual(f.count, [1, 1])
})

test('single-node forks, balances or runtime disagreements never emit an aggregate', async (t) => {
  for (const step of [2, 6, 8, 13]) {
    const f = fixture(t, (r, i, n) => {
      if (!n) return r
      if (step === 2 && (i === 2 || i === 9)) return { ...(r as object), parentHash: word(73) }
      if (i !== step) return r
      return step === 6 ? '0xaabb' : word(1)
    })
    const report = await f.fetch()
    assert.equal(report.status, 'DISAGREEMENT')
    assert.equal(report.observation, null)
    assert.equal((await f.replay(report.receipt)).status, 'DISAGREEMENT')
  }
})
test('equal data can contradict prior claims or require contract review while cash remains separate from PnL', async (t) => {
  const f = fixture(t, (r, i) => (i === 8 ? word(9007199254740993n) : i === 13 ? word(0) : r))
  const report = await f.fetch()
  assert.equal(report.observation?.matchesReportedBalances, false)
  assert.equal(report.observation?.cashChange, '-9007199254.740993')
  const change = await fixture(t, (r, i) => (i === 11 ? '0xaabb' : r)).fetch()
  assert.equal(change.status, 'CONTRACT_REVIEW')
  assert.equal(change.eligible, false)
})
test('invalid chain, missing finality, bad bracketing, decimals, reorgs and stale state fail closed', async (t) => {
  for (const [step, bad] of [
    [0, '0x1'],
    [1, null],
    [1, { timestamp: hex(end) }],
    [2, { number: hex(open + 1) }],
    [2, { timestamp: hex(start + 1) }],
    [3, { parentHash: word(1) }],
    [3, { timestamp: hex(start) }],
    [4, { timestamp: hex(end + 1) }],
    [5, { parentHash: word(1) }],
    [6, '0x'],
    [7, word(18)],
    [8, '0x0'],
    [9, { hash: word(1) }],
    [10, { hash: word(1) }],
    [12, word(0)],
    [13, null],
    [15, { timestamp: hex(end + 2) }],
  ] as const) {
    const f = fixture(t, (r, i, n) =>
      n && step === i ? (bad && typeof bad === 'object' ? { ...(r as object), ...bad } : bad) : r,
    )
    const report = await f.fetch()
    assert.equal(report.status, 'INCOMPLETE', String(step))
    assert.equal(report.observation, null)
    if (step === 4 || step === 5) {
      assert.equal(f.count[1], 6)
      assert.equal(report.nodes[1].headers.closing.boundaryChecked, false)
      assert.equal(report.nodes[1].headers.rangeChecked, false)
    }
    if (step === 9 || step === 10 || step === 15) {
      const heads = report.nodes[1].headers
      assert.equal(step === 15 ? heads.closing.rechecked : heads.opening.rechecked, false)
      assert.equal(report.nodes[1].reason, 'CASH_REORG')
    }
    assert.equal((await f.replay(report.receipt)).status, 'INCOMPLETE')
  }
})
test('partial reads, malformed envelopes and network errors do not leak or turn into successful replays', async (t) => {
  const f = fixture(t, (_, i, n) =>
    i === 0 && n === 0
      ? Response.json({ id: '1', jsonrpc: '2.0', result: '0x89' })
      : Response.json({ error: 'private-test-data' }, { status: 429, headers: { 'retry-after': '95' } }),
  )
  const report = await f.fetch(1)
  assert.deepEqual(f.count, [1, 1])
  assert.deepEqual(
    report.nodes.map((n) => n.reason),
    ['RPC_PROTOCOL', 'HTTP_429'],
  )
  assert(!JSON.stringify(report).includes('private-test-data'))
  const retry = report.nodes[1]
  assert.equal(report.nodes[0].retryAt, null)
  assert.equal(retry.retryAfter, 95)
  const failure = JSON.parse(f.db.body(report.receipt))[1].failedRef
  assert.equal(retry.retryAt, f.db.get(failure).captured + 96)
  assert.equal((await f.replay(report.receipt)).nodes[1].retryAt, retry.retryAt)
  assert.deepEqual(
    (await f.replay(report.receipt)).nodes.map((n) => n.reason),
    ['RPC_PROTOCOL', 'HTTP_429'],
  )
  assert.equal((await f.replay(report.receipt)).status, 'INCOMPLETE')
  assert.deepEqual(f.count, [1, 1])
  const partial = fixture(t)
  for (const n of [0, 49]) await assert.rejects(partial.fetch(n))
  const cut = await partial.fetch(15)
  assert.equal(cut.status, 'INCOMPLETE')
  assert.equal((await partial.replay(cut.receipt)).status, 'INCOMPLETE')
  assert.deepEqual(partial.count, [15, 15])
})
test('replay binds responder, selector, ordering, count, capture time and receipt scope', async (t) => {
  // This fixture swaps responses between nodes. Keep the observation time
  // fixed so crossing a second cannot turn a selector test into CASH_TIME.
  // The next test explicitly moves capture times backwards.
  t.mock.method(Date, 'now', () => (end + 3600) * 1000)
  const f = fixture(t)
  const report = await f.fetch()
  const raw = f.db.get(report.receipt)
  for (const rec of JSON.parse(f.db.body(report.receipt))) assert.equal(new Set(rec.refs).size, 16)
  const make = (fn: (refs: string[]) => void) => {
    const saved = JSON.parse(f.db.body(report.receipt))
    fn(saved[0].refs)
    return f.db.put({ ...raw, bytes: Buffer.from(canonical(saved)) })
  }
  for (const id of [
    make((r) => r.pop()),
    make((r) => {
      r[9] = r[2]
    }),
    make((r) => {
      r[15] = r[5]
    }),
    make((r) => {
      r[0] = r[1]
    }),
    make((r) => {
      r[6] = JSON.parse(f.db.body(report.receipt))[1].refs[6]
    }),
  ])
    assert.equal((await f.replay(id)).status, 'INCOMPLETE')
  const future = make((refs) => {
    refs[0] = f.db.put({ ...f.db.get(refs[0]), captured: raw.captured + 86400 })
  })
  await assert.rejects(f.replay(future), /CASH_TIME/)
  await assert.rejects(f.replay(f.db.put({ ...raw, request: 'other' })), /CASH_SCOPE/)
  await assert.rejects(f.replay('f'.repeat(64)), /CORRUPT_ARTIFACT/)
  assert.deepEqual(f.count, [16, 16])
})
test('replay rejects retrograde captures across endpoints, empty failure flags and future receipts', async (t) => {
  const f = fixture(t)
  const r = await f.fetch()
  const raw = f.db.get(r.receipt)
  const body = JSON.parse(f.db.body(r.receipt))
  const save = () => f.db.put({ ...raw, bytes: Buffer.from(canonical(body)) })
  body[1].reason = ''
  await assert.rejects(f.replay(save()), /CASH_RECEIPT/)
  body[1].reason = null
  const before = f.db.get(body[0].refs.at(-1)).captured
  body[1].refs[0] = f.db.put({ ...f.db.get(body[1].refs[0]), captured: before - 1 })
  await assert.rejects(f.replay(save()), /CASH_TIME/)
  const future = f.db.put({ ...raw, captured: raw.captured + 20 })
  await assert.rejects(f.replay(future), /CASH_SCOPE/)
})
test('concurrent finality observations allow different heights but never conflicting or disconnected adjacent headers', async (t) => {
  for (const [data, status] of [
    [{ hash: word(400) }, 'DISAGREEMENT'],
    [{ number: hex(close + 11), hash: word(close + 11), timestamp: hex(end + 21) }, 'DISAGREEMENT'],
    [
      {
        number: hex(close + 11),
        hash: word(close + 11),
        timestamp: hex(end + 21),
        parentHash: word(close + 10),
      },
      'OBSERVATIONS_AGREE',
    ],
    [{ number: hex(close + 2), hash: word(close + 2), timestamp: hex(end + 3) }, 'INCOMPLETE'],
  ] as const) {
    const f = fixture(t, (r, i, n) => (n && i === 1 ? { ...(r as object), ...data } : r))
    const report = await f.fetch()
    assert.equal(report.status, status)
    assert.equal((await f.replay(report.receipt)).status, status)
  }
})
test('malformed data is archived, and failed reads are position- and endpoint-specific', async (t) => {
  const f = fixture(t, () => new Response('{', { headers: { 'content-type': 'application/json' } }))
  const r = await f.fetch()
  const raw = f.db.get(r.receipt)
  const body = JSON.parse(f.db.body(r.receipt))
  assert.equal(f.db.body(body[0].failedRef), '{')
  assert.deepEqual(
    (await f.replay(r.receipt)).nodes.map((n) => n.reason),
    ['INVALID_JSON', 'INVALID_JSON'],
  )
  body[0].failedRef = body[1].failedRef
  const bad = f.db.put({ ...raw, bytes: Buffer.from(canonical(body)) })
  assert.equal((await f.replay(bad)).nodes[0].reason, 'CASH_RECEIPT')
})
