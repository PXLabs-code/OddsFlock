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
  assert.deepEqual(f.count, [16, 16])
  for (const node of replay.nodes) assert.equal(node.requests, 0)
  for (const table of ['blocks', 'assessments', 'staged', 'approvals', 'jobs'])
    assert.equal(f.db.sql.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
})
test('single-node forks, balances or runtime disagreements never emit an aggregate', async (t) => {
  for (const step of [2, 4, 6, 13]) {
    const f = fixture(t, (r, i, n) => {
      if (!n) return r
      if (step === 2 && (i === 2 || i === 7)) return { ...(r as object), parentHash: word(73) }
      if (i !== step) return r
      return step === 4 ? '0xaabb' : word(1)
    })
    const report = await f.fetch()
    assert.equal(report.status, 'DISAGREEMENT')
    assert.equal(report.observation, null)
    assert.equal((await f.replay(report.receipt)).status, 'DISAGREEMENT')
  }
})
test('equal data can contradict prior claims or require contract review while cash remains separate from PnL', async (t) => {
  const f = fixture(t, (r, i) => (i === 6 ? word(9007199254740993n) : i === 13 ? word(0) : r))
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
    [4, '0x'],
    [5, word(18)],
    [6, '0x0'],
    [7, { hash: word(1) }],
    [8, { hash: word(1) }],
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
      r[7] = r[2]
    }),
    make((r) => {
      r[15] = r[10]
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
