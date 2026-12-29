import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { canonical } from '@/features/reconciliation/amount'
import { candidates, topics, word } from '@/features/reconciliation/polygon'
import { Archive } from '../../scripts/reconciliation/archive'
import { fixedFills } from '../../scripts/reconciliation/incident-fill-events'
import { compareIncidentFills } from '../../scripts/reconciliation/incident-fills'
import { incident } from '../../scripts/reconciliation/xtx'

// Only the fixed request selectors and quantities come from the excerpt.
// Heights, timestamps of the finalized head, block hashes and logs are synthetic.
const fills = fixedFills()
const hex = (n: number) => '0x' + n.toString(16)
const hash = (n: number) => '0x' + word(BigInt(n))
const who = '0x' + incident.wallet.slice(2).padStart(64, '0')
const height = [220, 210, 200]
function receipt(row: number) {
  const f = fills[row]
  const base = {
    blockNumber: hex(height[row]),
    blockHash: hash(height[row]),
    transactionHash: f.tx,
    transactionIndex: '0x0',
  }
  const cash = {
    ...base,
    logIndex: '0x1',
    address: candidates.pUSD,
    topics: [topics.transfer, who, hash(123)],
    data: hash(400),
    removed: false,
  }
  const position = {
    ...base,
    logIndex: '0x3',
    address: String(row ? candidates.ctf : candidates.manager),
    topics: [topics.single, hash(44), hash(123), who],
    data: '0x' + word(BigInt(f.token)) + word(BigInt(f.size)),
    removed: false,
  }
  return { ...base, status: '0x1', logs: [cash, position] }
}
function block(index: number) {
  const n = index < 0 ? 350 : height[index]
  return {
    number: hex(n),
    hash: hash(n),
    parentHash: hash(n - 1),
    timestamp: hex(index < 0 ? incident.end + 300 : fills[index].at),
    transactions: index < 0 ? [] : [fills[index].tx],
  }
}
type Hooks = {
  chain?: (node: number) => string
  change?: (r: ReturnType<typeof receipt>, index: number, node: number) => unknown
  header?: (r: ReturnType<typeof block>, index: number, node: number) => unknown
  fail?: (node: number, step: number) => Response | null
}
function fixture(t: TestContext, hooks: Hooks = {}) {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const seen = new Set<number>()
  const counts = [0, 0],
    delays: number[] = []
  const options = {
    minDelayMs: 0,
    wait: async (n: number) => {
      delays.push(n)
    },
    fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const node = ['https://polygon-bor-rpc.publicnode.com/', 'https://polygon.drpc.org/'].indexOf(
        String(input),
      )
      assert(node >= 0)
      assert.equal(init?.method, 'POST')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      const { method, params, id } = JSON.parse(String(init?.body))
      assert.equal(seen.has(id), false)
      seen.add(id)
      const step = counts[node]++
      const fault = hooks.fail?.(node, step)
      if (fault) return fault
      let result: unknown
      if (method === 'eth_chainId') {
        assert.deepEqual(params, [])
        result = hooks.chain ? hooks.chain(node) : '0x89'
      } else if (method === 'eth_getTransactionReceipt') {
        const i = fills.findIndex((f) => f.tx === params[0])
        assert(i >= 0 && params.length === 1)
        result = hooks.change ? hooks.change(receipt(i), i, node) : receipt(i)
      } else {
        assert.equal(method, 'eth_getBlockByNumber')
        const i = height.indexOf(Number(params[0]))
        assert(i >= 0 || params[0] === 'finalized')
        assert.equal(params[1], false)
        result = hooks.header ? hooks.header(block(i), i, node) : block(i)
      }
      return Response.json({ jsonrpc: '2.0', id, result })
    },
  }
  return {
    db,
    counts,
    delays,
    fetch: (fetchPerHost = 8) => compareIncidentFills(db, { fetchPerHost }, options),
    replay: (replay: string) => compareIncidentFills(db, { replay }, options),
  }
}

test('fixed three-row scope checks both endpoints, retains the missing amount and replays with zero I/O', async (t) => {
  const f = fixture(t)
  const out = await f.fetch()
  assert.equal(out.status, 'OBSERVATIONS_AGREE')
  assert.equal(out.eligible, false)
  assert.equal(out.decision, 'D')
  assert.equal(out.profit, null)
  assert.equal(out.contractReviewed, false)
  assert.deepEqual(
    out.comparison.map((r) => r.reportedMicro),
    ['14000000', '672000', null],
  )
  assert.deepEqual(
    out.comparison.map((r) => r.expectedAtoms),
    ['20000000', '8000000', '420000'],
  )
  const obs = out.nodes[0].rows[0].observation!
  assert.deepEqual(
    obs.legs.map((l) => [l.kind, l.direction, l.atoms]),
    [
      ['pUSD', 'OUT', '400'],
      ['manager', 'IN', '20000000'],
    ],
  )
  assert(!JSON.stringify(out).includes(who))
  const replay = await f.replay(out.receipt)
  assert.deepEqual(replay, { ...out, nodes: out.nodes.map((n) => ({ ...n, requests: 0 })) })
  assert.deepEqual(f.counts, [8, 8])
  for (const table of ['blocks', 'assessments', 'staged', 'approvals', 'jobs'])
    assert.equal(f.db.sql.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
})

test('wrong chain id stops that host without sending any transaction hash', async (t) => {
  const f = fixture(t, { chain: (node) => (node ? '0x89' : '0x1') })
  const out = await f.fetch()
  assert.equal(out.nodes[0].stopped, 'FILL_NETWORK')
  assert(out.comparison.every((r) => r.agreement === 'SINGLE_NODE'))
  assert.equal((await f.replay(out.receipt)).status, 'INCOMPLETE')
  assert.deepEqual(f.counts, [1, 8])
})

test('identical ERC1155 batch items remain separate even at the same log index', async (t) => {
  const f = fixture(t, {
    change: (r, i) => {
      if (i !== 1) return r
      const l = r.logs[1],
        token = BigInt(fills[i].token)
      l.topics[0] = topics.batch
      l.data = '0x' + [64n, 160n, 2n, token, token, 2n, 8000000n, 8000000n].map(word).join('')
      return r
    },
  })
  const out = await f.fetch()
  const row = out.nodes[0].rows[1].observation!
  assert.equal(row.exactIncoming, 2)
  assert.deepEqual(
    row.legs.map((l) => [l.logIndex, l.subIndex]),
    [
      [1, 0],
      [3, 0],
      [3, 1],
    ],
  )
  assert.equal(out.status, 'REVIEW')
  assert.equal((await f.replay(out.receipt)).status, 'REVIEW')
})

test('an unavailable transaction does not suppress other rows or count as zero', async (t) => {
  const f = fixture(t, { change: (r, i, node) => (i === 1 && !node ? null : r) })
  const out = await f.fetch()
  assert.equal(out.status, 'INCOMPLETE')
  assert.equal(out.nodes[0].rows[1].reason, 'MISSING_HISTORY')
  assert.equal(out.nodes[0].rows[1].observation, null)
  assert.deepEqual(
    out.comparison.map((r) => r.agreement),
    ['AGREE', 'SINGLE_NODE', 'AGREE'],
  )
  assert.deepEqual((await f.replay(out.receipt)).comparison, out.comparison)
  assert.deepEqual(f.counts, [7, 8])
})

test('reject reverted, mismatched, duplicated or removed logs and incorrect block identity', async (t) => {
  const variants: Hooks[] = [
    { change: (r) => ({ ...r, status: '0x0' }) },
    { change: (r) => ({ ...r, transactionHash: hash(4) }) },
    { change: (r) => ({ ...r, logs: [r.logs[0], r.logs[0]] }) },
    {
      change: (r) => {
        r.logs[0].removed = true
        return r
      },
    },
    {
      change: (r) => {
        r.logs[1].blockHash = hash(9)
        return r
      },
    },
    {
      change: (r) => {
        r.logs[1].transactionIndex = '0x1'
        return r
      },
    },
    {
      change: (r) => {
        r.logs[1].data = '0x12'
        return r
      },
    },
    { header: (b, i) => (i < 0 ? b : { ...b, transactions: [] }) },
    { header: (b, i) => (i < 0 ? b : { ...b, timestamp: hex(incident.end + 1) }) },
    { header: (b, i) => (i < 0 ? b : { ...b, hash: hash(99) }) },
    { header: (b, i) => (i >= 0 ? b : { ...b, timestamp: hex(incident.end) }) },
  ]
  for (const hooks of variants) {
    const f = fixture(t, hooks)
    const out = await f.fetch()
    assert.equal(out.status, 'INCOMPLETE')
    assert(out.comparison.every((r) => r.agreement === 'MISSING'))
    assert.equal((await f.replay(out.receipt)).status, out.status)
  }
})

test('clock discrepancies, absent transfers, unknown issuers and self-transfers stay unverified', async (t) => {
  const f = fixture(t, {
    header: (b, i) => (i === 0 ? { ...b, timestamp: hex(fills[i].at - 1) } : b),
    change: (r, i) => {
      if (i === 1) r.logs[1].address = '0x' + 'f'.repeat(40)
      if (i === 2) r.logs[1].topics[2] = who
      return r
    },
  })
  const out = await f.fetch()
  assert.equal(out.status, 'REVIEW')
  assert.equal(out.nodes[0].rows[0].observation!.timeMatches, false)
  assert.equal(out.nodes[1].rows[1].observation!.unknownTransfers, 1)
  assert.equal(out.nodes[1].rows[2].observation!.exactIncoming, 0)
  assert(out.comparison.every((c) => c.agreement === 'REVIEW'))
})

test('cross-node log, header or finality differences reject agreement', async (t) => {
  for (const hooks of [
    {
      change: (r, i, n) => {
        if (n && i === 0) r.logs[0].data = hash(421)
        return r
      },
    },
    { header: (b, i, n) => (n && i === 1 ? { ...b, parentHash: hash(103) } : b) },
    { header: (b, i, n) => (n && i < 0 ? { ...b, hash: hash(961) } : b) },
  ] as Hooks[]) {
    const f = fixture(t, hooks)
    const out = await f.fetch()
    assert.equal(out.status, 'DISAGREEMENT')
    assert.equal((await f.replay(out.receipt)).status, 'DISAGREEMENT')
  }
})

test('persistent 429 stops only that node, retaining the Retry-After and earlier successes', async (t) => {
  const f = fixture(t, {
    fail: (n, s) =>
      !n && s === 4 ? new Response(null, { status: 429, headers: { 'Retry-After': '125' } }) : null,
  })
  const out = await f.fetch(24)
  assert.deepEqual(f.counts, [5, 8])
  const node = out.nodes[0]
  assert.equal(node.stopped, 'HTTP_429')
  assert.equal(node.retryAfter, 125)
  assert(node.retryAt && node.retryAt >= out.captured + 120)
  assert.deepEqual(
    out.comparison.map((r) => r.agreement),
    ['AGREE', 'SINGLE_NODE', 'SINGLE_NODE'],
  )
  assert.equal((await f.replay(out.receipt)).nodes[0].retryAt, node.retryAt)
  assert.deepEqual(f.counts, [5, 8])
})

test('retries debit only their node and bad RPC, wrong chain, transport and budget failures are replayable', async (t) => {
  const f = fixture(t, {
    fail: (n, s) => (n === 1 && s === 0 ? new Response('DO_NOT_LOG', { status: 503 }) : null),
  })
  const out = await f.fetch(9)
  assert.deepEqual(f.counts, [8, 9])
  assert.equal(out.status, 'OBSERVATIONS_AGREE')
  assert(f.delays.includes(1000))
  assert.equal((await f.replay(out.receipt)).status, out.status)
  for (const fail of [
    () => new Response('DO_NOT_LOG', { status: 403 }),
    () => new Response('DO_NOT_LOG'),
    () => Response.json({ jsonrpc: '2.0', id: 0, result: '0x89' }),
    () => {
      throw new Error('DO_NOT_LOG')
    },
  ]) {
    const g = fixture(t, { fail })
    const r = await g.fetch()
    assert.equal(r.status, 'INCOMPLETE')
    assert(!JSON.stringify(r).includes('DO_NOT_LOG'))
    assert.equal((await g.replay(r.receipt)).nodes[0].stopped, r.nodes[0].stopped)
  }
  const h = fixture(t)
  const partial = await h.fetch(3)
  assert.equal(partial.nodes[1].stopped, 'REQUEST_BUDGET')
  assert.equal(partial.status, 'INCOMPLETE')
  await h.replay(partial.receipt)
  assert.deepEqual(h.counts, [3, 3])
  await assert.rejects(h.fetch(25), /FILL_USAGE/)
})

test('replay rejects swapped endpoints, changed order, removed or extra artifacts', async (t) => {
  const f = fixture(t)
  const out = await f.fetch()
  const manifest = f.db.get(out.receipt)
  type Refs = { ref: string }[][]
  const mutations: ((a: Refs) => void)[] = [
    (a) => {
      a[0][0] = a[1][0]
    },
    (a) => {
      a[1][4] = a[1][2]
    },
    (a) => {
      a[0].pop()
    },
    (a) => {
      a[0].push(a[0][0])
    },
  ]
  for (const mutate of mutations) {
    const data = JSON.parse(f.db.body(out.receipt))
    mutate(data.attempts)
    const ref = f.db.put({ ...manifest, bytes: Buffer.from(canonical(data)) })
    await assert.rejects(f.replay(ref), /FILL_TRACE/)
  }
  await assert.rejects(f.replay(f.db.put({ ...manifest, request: 'unrelated' })), /FILL_TRACE/)
  assert.deepEqual(f.counts, [8, 8])
})
