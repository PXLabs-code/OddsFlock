// Synthetic, exact-integer fixtures only. Never load a production wallet,
// credential, response file or external transport.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Database, Statement } from '@/database/store'
import { candidates, topics, word, type Log } from '@/features/reconciliation/polygon'
import { createScanBatch, marketQuotes, scan, type ScanTrace } from '@/features/copy-trading/execution'
import {
  bindReceipt,
  reconstruct,
  block as header,
  type Sale,
} from '@/features/copy-trading/sale-evidence'
import { checkpointKey, saleReader } from '@/features/copy-trading/sale-polygon'
import {
  fingerprint,
  loadSales,
  saleKey,
  saleLifetime,
  saveSale,
  type SavedSale,
} from '@/features/copy-trading/sale-cache'
import {
  applyScan,
  assertLedger,
  blankAccount,
  type Account,
  type Strategy,
} from '@/features/copy-trading/engine'
import { defaults, key, unit, type Fill } from '@/types/model'
import { addr, id } from './reconciliation-fixture'

const at = 1_800_000_000
const block = (number: number) => '0x' + number.toString(16)
const words = (...values: (number | string | bigint)[]) =>
  '0x' + values.map((value) => word(BigInt(value))).join('')
const wallet = addr(814)
function evidence(manager = false, offset = 0) {
  const height = 300 + offset * 5
  const time = at + offset * 8
  const condition = manager ? (1n << 248n) + (2n << 104n) : 12n
  const token = manager ? String(condition + 1n) : '123'
  const sale: Sale = {
    hash: id(902 + offset * 10),
    token,
    side: 'SELL',
    at: time,
    price: 500_000,
    size: 10 * unit,
    condition: id(condition),
  }
  const head = {
    number: block(height),
    timestamp: block(time),
    hash: id(height),
    parentHash: id(height - 1),
    transactions: [id(901 + offset * 10), sale.hash, id(903 + offset * 10)],
  }
  const previous = {
    number: block(height - 1),
    timestamp: block(time - 2),
    hash: id(height - 1),
    parentHash: id(height - 2),
  }
  const final = {
    number: block(height + 1),
    timestamp: block(time + 2),
    hash: id(height + 1),
    parentHash: id(height),
  }
  const venue = manager ? candidates.v3 : candidates.v2
  const issuer = manager ? candidates.manager : candidates.ctf
  function move(tx: number, i: number, from: string, to: string, amount: number): Log {
    return {
      transactionHash: head.transactions[tx],
      transactionIndex: block(tx),
      blockNumber: head.number,
      blockHash: head.hash,
      logIndex: block(i),
      address: issuer,
      topics: [topics.single, words(venue), words(from), words(to)],
      data: words(token, amount),
      removed: false,
    }
  }
  const buy = move(0, 1, addr(10), wallet, 15 * unit)
  const sold = move(1, 3, wallet, addr(11), 10 * unit)
  const order: Log = {
    ...sold,
    logIndex: block(4),
    address: venue,
    topics: [topics.orderV2, id(54), words(wallet), words(addr(11))],
    data: words(1, token, 10 * unit, 5 * unit, 1000, 0, 0),
  }
  const redeem = move(2, 5, wallet, addr(0), 30 * unit)
  const receipt = {
    transactionHash: sale.hash,
    transactionIndex: block(1),
    blockNumber: head.number,
    blockHash: head.hash,
    status: '0x1',
    logs: [sold, order],
  }
  const rows: unknown[] = [head, previous, [sold, redeem], [buy], id(25 * unit), id(0), id(0), id(0)]
  const read = () => reconstruct(wallet, sale, bindReceipt(wallet, sale, receipt), rows)
  return { sale, head, previous, final, buy, sold, order, redeem, receipt, rows, read }
}

function account(address: string, sale: Sale) {
  const target = { source: 'wallet' as const, address, name: 'Test' }
  const plan: Strategy = {
    target,
    since: at - 60,
    checked: at - 60,
    seen: [],
    bursts: {},
    paused: false,
    activityVersion: 'public-activity-v1',
    rules: { ...defaults('wallet'), stop: 0, take: 0, limit: 500 },
  }
  const a: Account = {
    ...blankAccount(),
    plans: [plan],
    capital: 1000 * unit,
    cash: 980 * unit,
    limit: 500 * unit,
    lots: [
      {
        target: key(target),
        market: sale.condition!,
        asset: sale.token,
        title: 'Test',
        outcome: 'Yes',
        shares: 40 * unit,
        cost: 20 * unit,
        bid: null,
        marked: at - 60,
      },
    ],
  }
  assertLedger(a)
  return { a, plan }
}

test('sale quantity is reconstructed at transaction order, before a later full redemption', () => {
  for (const manager of [false, true]) {
    const f = evidence(manager)
    const { sourceBefore, blockAfter } = f.read()
    assert.equal(sourceBefore, 40 * unit)
    assert.equal(blockAfter, 0)
    const { a, plan } = account(wallet, f.sale)
    const fill: Fill = {
      ...f.sale,
      id: 'public-sale',
      asset: f.sale.token,
      amount: 5 * unit,
      title: 'Test',
      outcome: 'Yes',
      mark: null,
      payout: null,
    }
    const [line] = applyScan(
      a,
      [{ plan, fill, before: sourceBefore }],
      new Map([
        [
          f.sale.token,
          { payout: null, bids: [{ price: 400_000, size: 100 * unit }], asks: [], observedAt: at + 4 },
        ],
      ]),
      at + 4,
    )
    assert.equal(line.action, '跟随卖出')
    assert.equal(line.sourceBefore, 40 * unit)
    assert.equal(line.shares, 10 * unit)
    assert.equal(line.amount, 4 * unit)
    assert.equal(a.lots[0].shares, 30 * unit)
    assertLedger(a)
  }
})

test('ERC1155 batch and microshare dust are retained exactly', () => {
  const f = evidence()
  f.buy.topics[0] = topics.batch
  f.buy.data = words(64, 160, 2, 456, f.sale.token, 2, 7, 15 * unit)
  f.rows[4] = id(25 * unit + 1)
  f.rows[5] = id(1)
  const proof = f.read()
  assert.equal(proof.sourceBefore, 40 * unit + 1)
  assert.equal(proof.blockAfter, 1)
})

test('conflicting source row, order, issuer, receipt, block or either balance cannot size a sale', () => {
  type Case = ReturnType<typeof evidence>
  const invalid: ((f: Case) => void)[] = [
    (f) => {
      f.sale.side = 'BUY'
    },
    (f) => {
      f.sale.token = String(1n << 256n)
    },
    (f) => {
      f.sale.price = 600_000
    },
    (f) => {
      f.sale.size--
    },
    (f) => {
      f.sale.at--
    },
    (f) => {
      f.sold.removed = true
    },
    (f) => {
      f.sold.address = candidates.manager
    },
    (f) => {
      f.sold.topics[2] = words(addr(88))
    },
    (f) => {
      f.order.topics[2] = words(addr(88))
    },
    (f) => {
      f.order.address = addr(92)
    },
    (f) => {
      f.receipt.status = '0x0'
    },
    (f) => {
      f.receipt.logs.pop()
    },
    (f) => {
      f.receipt.logs.push({ ...f.order, logIndex: '0x5' })
    },
    (f) => {
      f.receipt.logs.push({ ...f.sold, logIndex: '0x5' })
    },
    (f) => {
      f.receipt.transactionIndex = '0x2'
    },
    (f) => {
      f.head.parentHash = id(111)
    },
    (f) => {
      f.head.transactions[1] = id(99)
    },
    (f) => {
      f.rows[2] = [f.redeem]
    },
    (f) => {
      f.rows[3] = []
    },
    (f) => {
      f.rows[3] = [f.buy, f.buy]
    },
    (f) => {
      f.rows[5] = id(1)
    },
    (f) => {
      f.rows[6] = id(1)
    },
    (f) => {
      f.rows[7] = '0x0'
    },
    (f) => {
      f.buy.logIndex = '0x8'
    },
    (f) => {
      f.redeem.transactionHash = id(77)
    },
    (f) => {
      f.rows[4] = id(BigInt(Number.MAX_SAFE_INTEGER) + 1n)
    },
  ]
  for (const [i, change] of invalid.entries()) {
    const f = evidence()
    change(f)
    assert.throws(f.read, 'case ' + i)
  }
  const managed = evidence(true)
  managed.sale.condition = id(888)
  assert.throws(managed.read)
})

function market(t: TestContext, n: number, payout: number, conflict = false, held = true) {
  const user = addr(n)
  const { sale } = evidence()
  sale.token = String(n)
  const { a, plan } = account(user, sale)
  if (!held) {
    a.lots = []
    a.cash = a.capital
  }
  const clock = t.mock.method(Date, 'now', () => (at + 10) * 1000)
  const fill = {
    proxy_wallet: user,
    type: 'TRADE',
    transaction_hash: sale.hash,
    condition_id: sale.condition,
    token_id: sale.token,
    size: 10,
    price: 0.5,
    side: 'SELL',
    timestamp: at,
    title: 'Test',
    outcome: 'Yes',
  }
  const page = [fill]
  const quote = {
    conditionId: conflict ? id(44) : sale.condition,
    closed: true,
    umaResolutionStatus: 'resolved',
    clobTokenIds: JSON.stringify([sale.token, '4000']),
    outcomePrices: JSON.stringify([payout, 1 - payout]),
  }
  const pagination = { next_cursor: null, has_more: false }
  const books: unknown[] = []
  const reads = {
    split: false,
    incomplete: false,
    inventory: [] as unknown[],
    conditions: [] as (string | null)[],
  }
  let unexpected = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname === '/v2/activity') {
      if (!reads.split) return Response.json({ data: page, pagination })
      if (url.searchParams.get('cursor') === 'more')
        return Response.json({ data: page.slice(1), pagination })
      return Response.json({
        data: page.slice(0, 1),
        pagination: { next_cursor: 'more', has_more: true },
      })
    }
    if (url.pathname === '/v2/positions') {
      reads.conditions.push(url.searchParams.get('condition'))
      if (reads.incomplete)
        return Response.json({ data: [], pagination: { next_cursor: 'missing', has_more: true } })
      return Response.json({ data: reads.inventory, pagination })
    }
    if (url.pathname === '/books') return Response.json(books)
    if (url.pathname === '/markets') return Response.json([quote])
    unexpected++
    throw Error('Unexpected request')
  })
  t.after(() => assert.equal(unexpected, 0))
  const traces: ScanTrace[] = []
  return {
    a,
    plan,
    page,
    quote,
    books,
    reads,
    traces,
    clock,
    run: () => scan(a, undefined, undefined, undefined, [], traces),
  }
}

const activeBook = (token: string) => ({
  asset_id: token,
  timestamp: at,
  bids: [{ price: '0.4', size: '100' }],
  asks: [{ price: '0.6', size: '100' }],
})
test('an unheld public sale needs a book but no inventory read or synthetic zero', async (t) => {
  const { a, plan, page, books, reads, run, traces } = market(t, 921, 0, false, false)
  reads.incomplete = true
  books.push(activeBook(page[0].token_id))
  assert.deepEqual(await run(), [])
  assert.deepEqual(reads.conditions, [])
  const [trace] = traces
  assert.equal(trace.status, 'SCANNED')
  assert.equal(trace.inventoryStartedAt, null)
  assert.equal(trace.inventoryConditions, null)
  assert.equal(trace.inventoryComplete, false)
  assert.equal(trace.events[0].book, 'READY')
  assert.equal(trace.events[0].result, 'SALE_WITHOUT_HOLDING')
  assert.equal(trace.events[0].inventoryProof, undefined)
  assert.equal(plan.checked, at + 10)
  assert.equal(a.cash, a.capital)
  assert.deepEqual(await run(), [])
  assert.equal(traces[1].newRows, 0)
  assertLedger(a)
})

test('omitting unnecessary inventory never waives the market quote gate', async (t) => {
  const { a, plan, quote, reads, run, traces } = market(t, 922, 0, false, false)
  quote.umaResolutionStatus = 'proposed'
  assert.deepEqual(await run(), [])
  assert.deepEqual(reads.conditions, [])
  assert.equal(traces[0].reason, 'MISSING_BOOK')
  assert.equal(traces[0].events[0].result, 'PLAN_BLOCKED')
  assert.equal(plan.checked, at - 60)
  assertLedger(a)
})

test('an unheld token must still have a consistent market throughout the activity page', async (t) => {
  const { a, plan, page, reads, run, traces } = market(t, 925, 0, false, false)
  page.push({ ...page[0], timestamp: at - 4, transaction_hash: id(503), condition_id: id(13) })
  assert.deepEqual(await run(), [])
  assert.deepEqual(reads.conditions, [])
  assert.equal(traces[0].reason, 'AMBIGUOUS')
  assert.equal(plan.checked, at - 60)
  assert.equal(plan.seen.length, 0)
  assertLedger(a)
})

test('a missing later execution still blocks an unheld sale during replay', async (t) => {
  const { a, plan, reads, run, traces } = market(t, 926, 0, false, false)
  plan.checked = at + 4
  plan.seen = [at + 2 + '#earlier-observation']
  assert.deepEqual(await run(), [])
  assert.deepEqual(reads.conditions, [])
  assert.equal(traces[0].reason, 'INCOMPLETE_INVENTORY')
  assert.equal(plan.checked, at + 4)
  assert.deepEqual(plan.seen, [at + 2 + '#earlier-observation'])
  assertLedger(a)
})

test('a mixed scan still checks the held token and applies the correct denominator', async (t) => {
  const { a, plan, page, books, reads, run, traces } = market(t, 923, 0)
  const first = page[0]
  const other = {
    ...first,
    timestamp: at - 3,
    transaction_hash: id(500),
    token_id: '924',
    condition_id: id(13),
  }
  page.push(other)
  books.push(activeBook(first.token_id), activeBook(other.token_id))
  reads.inventory.push({
    proxy_wallet: first.proxy_wallet,
    token_id: first.token_id,
    condition_id: first.condition_id,
    current_size: 30,
    status: 'OPEN',
  })
  const lines = await run()
  assert.deepEqual(reads.conditions, [first.condition_id!])
  assert.equal(lines.length, 1)
  assert.equal(lines[0].sourceBefore, 40 * unit)
  assert.equal(lines[0].shares, 10 * unit)
  assert.equal(a.lots[0].shares, 30 * unit)
  assert.equal(traces[0].inventoryConditions, 1)
  assert.deepEqual(
    traces[0].events.map((e) => e.result),
    ['SALE_WITHOUT_HOLDING', 'FOLLOW_SELL'],
  )
  assert.equal(plan.checked, at + 10)
  assertLedger(a)
})

for (const [i, scenario] of [
  'prior buy',
  'tied buy',
  'tied sales',
  'late',
  'pages',
  'one atom',
].entries())
  test('public inventory remains mandatory for ' + scenario, async (t) => {
    const atom = scenario === 'one atom'
    const { a, plan, page, books, reads, run, traces } = market(t, 930 + i, 0, false, atom)
    const first = page[0]
    books.push(activeBook(first.token_id))
    reads.incomplete = true
    if (atom) a.lots[0].shares = 1
    else if (scenario === 'late') plan.checked = at + 1
    else {
      reads.split = scenario === 'pages'
      page.push({
        ...first,
        timestamp: scenario.startsWith('tied') ? at : at - 10,
        side: scenario.endsWith('buy') ? 'BUY' : 'SELL',
        transaction_hash: id(502),
      })
    }
    const before = plan.checked
    assert.deepEqual(await run(), [])
    assert.deepEqual(reads.conditions, [first.condition_id!])
    assert.equal(traces[0].status, 'BLOCKED')
    assert.equal(traces[0].reason, 'INCOMPLETE_INVENTORY')
    assert.equal(plan.checked, before)
    assert.equal(plan.seen.length, 0)
    assertLedger(a)
  })

test('a bound resolved market with payout zero consumes a missing sale without fabricating a sale', async (t) => {
  const { a, plan, traces, run } = market(t, 901, 0)
  const lines = await run()
  assert.deepEqual(
    lines.map((l) => l.action),
    ['结算'],
  )
  assert.equal(a.realized, -20 * unit)
  assert.equal(traces[0].events[0].result, 'SETTLED')
  assert.deepEqual(traces[0].events[0].inventoryProof, { kind: 'SETTLED', payout: 0 })
  assert.equal(traces[0].followFills, 0)
  assert.equal(plan.checked, at + 10)
  assertLedger(a)
  assert.equal((await run()).length, 0)
  assert.equal(traces[1].newRows, 0)
})

test('settlement also resolves missing inventory after an earlier buy in the batch', async (t) => {
  const { a, plan, page, traces, run } = market(t, 902, 1, false, false)
  page.push({ ...page[0], side: 'BUY', timestamp: at - 10, transaction_hash: id(353) })
  assert.deepEqual(await run(), [])
  assert.equal(plan.checked, at + 10)
  assert.deepEqual(
    traces[0].events.map((e) => e.result),
    ['SETTLED', 'SETTLED'],
  )
  assert.deepEqual(traces[0].events[1].inventoryProof, { kind: 'SETTLED', payout: unit })
  assertLedger(a)
})

test('wrong settlement condition cannot consume the cursor or settle a paper lot', async (t) => {
  const { a, plan, traces, run } = market(t, 903, 1, true)
  assert.deepEqual(await run(), [])
  assert.equal(plan.checked, at - 60)
  assert.equal(a.lots[0].shares, 40 * unit)
  assert.equal(traces[0].status, 'BLOCKED')
  assert.deepEqual(traces[0].events[0].inventoryProof, { kind: 'UNOBSERVED', reason: 'INVALID' })
  assertLedger(a)
})

test('a closed but unresolved market without a book is not settlement evidence', async (t) => {
  const { a, plan, quote, traces, run } = market(t, 904, 1)
  quote.umaResolutionStatus = 'proposed'
  assert.deepEqual(await run(), [])
  assert.equal(plan.checked, at - 60)
  assert.equal(a.lots[0].shares, 40 * unit)
  assert.equal(traces[0].reason, 'MISSING_BOOK')
  assert.deepEqual(traces[0].events[0].settlementRead, { status: 'UNRESOLVED', http: null, attempts: 1 })
  assert.deepEqual(traces[0].holdingSettlementReads, { UNRESOLVED: 1 })
  assert.deepEqual(traces[0].events[0].inventoryProof, { kind: 'UNOBSERVED', reason: 'NO_BOOK' })
  assertLedger(a)
})

test('a cached settlement predating the trade cannot certify the newly observed sale', async (t) => {
  const { a, plan, traces, clock, run } = market(t, 905, 1)
  clock.mock.mockImplementation(() => (at - 1) * 1000)
  assert.equal((await marketQuotes(['905'])).get('905')?.observedAt, at - 1)
  clock.mock.mockImplementation(() => (at + 10) * 1000)
  assert.deepEqual(await run(), [])
  assert.equal(plan.checked, at - 60)
  assert.equal(a.lots[0].shares, 40 * unit)
  assert.equal(traces[0].status, 'BLOCKED')
  assert.deepEqual(traces[0].events[0].inventoryProof, { kind: 'UNOBSERVED', reason: 'INVALID' })
  clock.mock.mockImplementation(() => (at + 31) * 1000)
  assert.deepEqual(
    (await run()).map((l) => l.action),
    ['结算'],
  )
  assert.equal(plan.checked, at + 31)
  assertLedger(a)
})

test('same-time activity without a demonstrated source order keeps its prior cursor', async (t) => {
  const { a, plan, page, books, traces, run } = market(t, 906, 0)
  page.push({ ...page[0], transaction_hash: id(354) })
  books.push({
    asset_id: '906',
    timestamp: at,
    bids: [{ price: '0.4', size: '100' }],
    asks: [{ price: '0.5', size: '100' }],
  })
  assert.deepEqual(await run(), [])
  assert.equal(plan.checked, at - 60)
  assert.equal(a.lots[0].shares, 40 * unit)
  assert.equal(traces[0].reason, 'INVENTORY_UNOBSERVED')
  assert.ok(traces[0].events.every((event) => event.result === 'PLAN_BLOCKED'))
  assertLedger(a)
})

type Mode =
  | 'manager'
  | 'precision'
  | 'changed-header'
  | 'reorg'
  | 'finality'
  | 'duplicate'
  | 'runtime'
  | 'network'
  | 'timeout'
  | 'balance-timeout'
  | 'code-timeout'
  | 'cooldown'
  | 'unbalanced'
function transport(t: TestContext, mode: Mode) {
  const managed = mode === 'manager'
  const f = evidence(managed)
  let ms = (at + 10) * 1000 + 501
  t.mock.method(Date, 'now', () => ms)
  const calls: string[] = []
  const methods: string[][] = []
  const violations: string[] = []
  const timers: { limit: number; timer: AbortController }[] = []
  if (mode === 'code-timeout')
    t.mock.method(AbortSignal, 'timeout', (limit: number) => {
      const timer = new AbortController()
      timers.push({ limit, timer })
      return timer.signal
    })
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const host = new URL(raw).hostname
    const input = JSON.parse(String(init.body)) as { method: string; id: number; params: unknown[] }[]
    calls.push(host)
    methods.push(input.map((v) => v.method))
    if (
      !['polygon.drpc.org', 'polygon-bor-rpc.publicnode.com'].includes(host) ||
      init.method !== 'POST' ||
      init.credentials !== 'omit' ||
      init.redirect !== 'manual' ||
      init.cache !== 'no-store' ||
      !init.signal ||
      new Headers(init.headers).has('Cookie') ||
      new Headers(init.headers).has('Authorization') ||
      input.length > 10 ||
      input.some(
        (v, i) =>
          v.id !== i ||
          ![
            'eth_chainId',
            'eth_getBlockByNumber',
            'eth_getTransactionReceipt',
            'eth_call',
            'eth_getLogs',
            'eth_getCode',
            'eth_getStorageAt',
          ].includes(v.method),
      )
    )
      violations.push('request')
    if (mode === 'cooldown') return new Response(null, { status: 429, headers: { 'Retry-After': '31' } })
    if (mode === 'timeout') throw new DOMException('test', 'TimeoutError')
    const other = host === 'polygon-bor-rpc.publicnode.com'
    if (mode === 'balance-timeout' && !other && input.some((call) => call.method === 'eth_call')) {
      ms += 63
      throw new DOMException('private upstream detail', 'TimeoutError')
    }
    if (mode === 'code-timeout' && other) {
      if (!input.some((call) => call.method === 'eth_getCode')) ms += 2300
      else {
        // Headers arrived. The stalled body does not honor signal cancellation.
        const { limit, timer } = timers.at(-1)!
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            setImmediate(() => {
              ms += limit
              timer.abort()
              setImmediate(() => controller.close())
            })
          },
        })
        return new Response(body, { headers: { 'Content-Type': 'application/json' } })
      }
    }
    let results: unknown[]
    if (input[0].method === 'eth_chainId') {
      results = [
        other && mode === 'network' ? '0x1' : '0x89',
        mode === 'finality' ? f.head : f.final,
        mode === 'reorg' && other ? { ...f.receipt, blockHash: id(60) } : f.receipt,
      ]
    } else if (input[1].method === 'eth_call') {
      results = [f.head, id(6), ...f.rows.slice(4)]
      if (mode === 'unbalanced' && other) results[3] = id(1)
      if (mode === 'precision' && other) results[1] = id(5)
      const token = managed ? candidates.manager : candidates.ctf
      const alternate = managed ? candidates.ctf : candidates.manager
      const data = '0x00fdd58e' + words(wallet, f.sale.token).slice(2)
      const { number: tag } = f.head,
        { number: previous } = f.previous
      if (
        JSON.stringify(input.slice(0, 6).map((c) => c.params)) !==
        JSON.stringify([
          [tag, false],
          [{ to: candidates.pUSD, data: '0x313ce567' }, tag],
          [{ to: token, data }, previous],
          [{ to: token, data }, tag],
          [{ to: alternate, data }, previous],
          [{ to: alternate, data }, tag],
        ])
      )
        violations.push('balance height')
      if (managed) {
        const slots = input.slice(6).map(({ params }) => [params[0], params[2]])
        if (
          JSON.stringify(slots) !==
          JSON.stringify(
            [tag, previous].flatMap((height) =>
              [candidates.manager, candidates.v3].map((address) => [address, height]),
            ),
          )
        )
          violations.push('slot height')
        // Both witnesses agree, but these are not the reviewed implementations.
        results.push(id(1000), id(1001), id(1000), id(1001))
      }
    } else {
      // Structurally valid answers from both providers are insufficient if
      // both return deployment code that does not match the reviewed release.
      results = [...f.rows.slice(0, 4), '0x01', '0x01', '0x02', '0x02']
      if (mode === 'changed-header' && other) results[0] = { ...f.head, parentHash: id(901) }
      const { number: tag } = f.head,
        { number: previous } = f.previous
      const filter = [topics.single, topics.batch]
      const logs = (topics: unknown[]) => [{ fromBlock: tag, toBlock: tag, topics }]
      if (
        JSON.stringify(input.map((c) => c.params)) !==
        JSON.stringify([
          [tag, false],
          [previous, false],
          logs([filter, null, words(wallet)]),
          logs([filter, null, null, words(wallet)]),
          [candidates.ctf, previous],
          [candidates.ctf, tag],
          [candidates.v2, previous],
          [candidates.v2, tag],
        ])
      )
        violations.push('code or logs')
    }
    return Response.json(
      input
        .map(({ id: i }) => ({ jsonrpc: '2.0', id: mode === 'duplicate' ? 0 : i, result: results[i] }))
        .reverse(),
    )
  })
  t.after(() => assert.equal(violations.length, 0))
  return {
    f,
    calls,
    methods,
    advance: (n: number) => {
      ms += n
    },
  }
}

// Wrap only the synthetic RPC transport installed by transport() or replay().
// Responses are reversed to catch any reliance on array order rather than id.
function rpcFaults(t: TestContext, fault: (method: string, other: boolean, i: number) => unknown) {
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const calls = JSON.parse(String(init.body)) as { method: string }[]
    const other = new URL(raw).hostname === 'polygon-bor-rpc.publicnode.com'
    const response = await original(raw, init)
    const rows = (await response.json()) as { id: number }[]
    return Response.json(
      rows.map((row) => {
        const code = fault(calls[row.id].method, other, row.id)
        if (code === undefined) return row
        return {
          jsonrpc: '2.0',
          id: row.id,
          error: { code, message: 'archive fixture only', data: wallet, method: 'untrusted' },
        }
      }),
    )
  })
}

test('the managed issuer queries all four historical slots before rejecting an unreviewed implementation', async (t) => {
  const { f, methods } = transport(t, 'manager')
  const proof = await saleReader(createScanBatch())(wallet, f.sale)
  assert.deepEqual(proof, { kind: 'UNOBSERVED', reason: 'INVALID' })
  assert.deepEqual(
    methods.map((v) => v.length),
    [3, 3, 10, 10],
  )
  for (const batch of methods.slice(2))
    assert.deepEqual(batch, [
      'eth_getBlockByNumber',
      ...Array(5).fill('eth_call'),
      ...Array(4).fill('eth_getStorageAt'),
    ])
})

for (const [mode, stage, methods, count] of [
  ['runtime', 'RECEIPT', ['eth_getTransactionReceipt'], 2],
  ['manager', 'BALANCES', ['eth_call', 'eth_getStorageAt'], 4],
  ['runtime', 'CODE', ['eth_getLogs', 'eth_getCode'], 6],
] as const)
  test('the RPC error report uses only local method and node names for ' + stage, async (t) => {
    const { f, calls } = transport(t, mode)
    rpcFaults(t, (method, other) =>
      other && methods.some((name) => name === method) ? -32602 : undefined,
    )
    assert.deepEqual(await saleReader(createScanBatch())(wallet, f.sale), {
      kind: 'UNOBSERVED',
      reason: 'UNAVAILABLE',
      rpcErrors: methods.map((method) => ({ stage, node: 'PUBLICNODE', method, code: -32602 })),
    })
    assert.equal(calls.length, count)
  })

test('an RPC error needs an exact numeric code', async (t) => {
  const { f } = transport(t, 'runtime')
  rpcFaults(t, (method) => (method === 'eth_call' ? '-32602' : undefined))
  assert.deepEqual(await saleReader(createScanBatch())(wallet, f.sale), {
    kind: 'UNOBSERVED',
    reason: 'UNAVAILABLE',
  })
})

test('duplicate RPC response ids never justify method attribution', async (t) => {
  const { f } = transport(t, 'duplicate')
  rpcFaults(t, () => -32602)
  assert.deepEqual(await saleReader(createScanBatch())(wallet, f.sale), {
    kind: 'UNOBSERVED',
    reason: 'INVALID',
  })
})

test('a PublicNode timeout outranks an error on the other provider', async (t) => {
  const { f, calls } = transport(t, 'manager')
  rpcFaults(t, (method, other) => {
    if (method !== 'eth_getStorageAt') return
    if (other) throw new DOMException('private node detail', 'TimeoutError')
    return -32602
  })
  assert.deepEqual(await saleReader(createScanBatch())(wallet, f.sale), {
    kind: 'UNOBSERVED',
    reason: 'TIMEOUT',
    timeout: { stage: 'BALANCES', node: 'PUBLICNODE', elapsedMs: 0, limitMs: 2700 },
  })
  assert.equal(calls.length, 4)
})

test('a later rate error in an unordered response still fences the next tick', async (t) => {
  const { f, calls } = transport(t, 'manager')
  const { db } = store(t)
  rpcFaults(t, (method, other, i) => {
    if (other && method === 'eth_getStorageAt') return i === 6 ? -32005 : -32602
  })
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await saleReader(createScanBatch(), db)(wallet, f.sale), {
      kind: 'UNOBSERVED',
      reason: 'COOLDOWN',
    })
  assert.equal(calls.length, 4)
})

test('the combined code and logs response keeps its one MiB limit', async (t) => {
  const { f, calls } = transport(t, 'runtime')
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const response = await original(raw, init)
    if (String(init.body).includes('eth_getCode')) response.headers.set('Content-Length', '1048577')
    return response
  })
  assert.deepEqual(await saleReader(createScanBatch())(wallet, f.sale), {
    kind: 'UNOBSERVED',
    reason: 'UNAVAILABLE',
  })
  assert.equal(calls.length, 6)
})

test('two accounts in a tick share one bounded dual-provider read and reject unpinned code', async (t) => {
  const { f, calls, methods } = transport(t, 'runtime')
  const tick = createScanBatch()
  const x = saleReader(tick),
    y = saleReader(tick)
  const result = await Promise.all([x(wallet, f.sale), y(wallet, { ...f.sale })])
  for (const proof of result) assert.deepEqual(proof, { kind: 'UNOBSERVED', reason: 'INVALID' })
  assert.equal(calls.filter((h) => h === 'polygon.drpc.org').length, 3)
  assert.equal(calls.filter((h) => h === 'polygon-bor-rpc.publicnode.com').length, 3)
  assert.deepEqual(
    methods,
    [
      ['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt'],
      ['eth_getBlockByNumber', ...Array(5).fill('eth_call')],
      [
        'eth_getBlockByNumber',
        'eth_getBlockByNumber',
        'eth_getLogs',
        'eth_getLogs',
        ...Array(4).fill('eth_getCode'),
      ],
    ].flatMap((group) => [group, group]),
  )
  await y(wallet, f.sale)
  assert.equal(calls.length, 6)
  await x(addr(905), f.sale)
  assert.equal(calls.length, 8)
  assert.deepEqual(await x(addr(906), f.sale), { kind: 'UNOBSERVED', reason: 'BUDGET' })
  assert.equal(calls.length, 8)
})

for (const [mode, reason, count] of [
  ['network', 'INVALID', 2],
  ['precision', 'INVALID', 4],
  ['changed-header', 'INVALID', 6],
  ['unbalanced', 'INVALID', 4],
  ['finality', 'UNFINALIZED', 2],
  ['duplicate', 'INVALID', 2],
  ['reorg', 'INVALID', 2],
] as const)
  test('one missing or inconsistent Polygon witness stays unobserved: ' + mode, async (t) => {
    const { f, calls } = transport(t, mode)
    const proof = await saleReader(createScanBatch())(wallet, f.sale)
    assert.deepEqual(proof, { kind: 'UNOBSERVED', reason })
    assert.equal(calls.length, count)
  })

for (const [mode, stage, node, elapsedMs, limitMs, count] of [
  ['timeout', 'RECEIPT', 'BOTH', 0, 2700, 2],
  ['balance-timeout', 'BALANCES', 'DRPC', 63, 2700, 4],
  ['code-timeout', 'CODE', 'PUBLICNODE', 1900, 1900, 6],
] as const)
  test('a shared Polygon timeout reports only the affected stage and node: ' + stage, async (t) => {
    const { f, calls } = transport(t, mode)
    const batch = createScanBatch()
    const results = await Promise.all([
      saleReader(batch)(wallet, f.sale),
      saleReader(batch)(wallet, f.sale),
    ])
    for (const proof of results)
      assert.deepEqual(proof, {
        kind: 'UNOBSERVED',
        reason: 'TIMEOUT',
        timeout: { stage, node, elapsedMs, limitMs },
      })
    assert.equal(calls.length, count)
  })

test('a 429 stops the provider pair through its entire Retry-After window across ticks', async (t) => {
  const { f, calls, advance } = transport(t, 'cooldown')
  const attempt = () => saleReader(createScanBatch())(wallet, f.sale)
  assert.deepEqual(await attempt(), { kind: 'UNOBSERVED', reason: 'COOLDOWN' })
  assert.equal(calls.length, 2)
  advance(30999)
  assert.deepEqual(await attempt(), { kind: 'UNOBSERVED', reason: 'COOLDOWN' })
  assert.equal(calls.length, 2)
  advance(500)
  await attempt()
  assert.equal(calls.length, 4)
})

function store(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec(readFileSync('drizzle/0003_discovery_cache.sql', 'utf8'))
  const db: Database = {
    prepare(sql) {
      const query = sqlite.prepare(sql)
      let args: (string | number)[] = []
      const statement: Statement = {
        bind(...values) {
          args = values
          return statement
        },
        async first<T>() {
          return (query.get(...args) as T) ?? null
        },
        async all<T>() {
          return { results: query.all(...args) as T[] }
        },
      }
      return statement
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = []
        for (const s of statements) result.push(await s.all())
        sqlite.exec('COMMIT')
        return result
      } catch (e) {
        sqlite.exec('ROLLBACK')
        throw e
      }
    },
  }
  return { sqlite, db }
}
async function stage(db: Database, f: ReturnType<typeof evidence>, observedAt = at + 40) {
  const bound = bindReceipt(wallet, f.sale, f.receipt)
  const { sourceBefore, blockAfter } = f.read()
  const key = await checkpointKey(wallet, f.sale)
  const saved: SavedSale = {
    proof: {
      kind: 'POLYGON',
      issuer: bound.issuer,
      txIndex: bound.txIndex,
      orderIndex: bound.orderIndex,
      block: bound.height,
      blockAt: bound.at,
      observedAt,
      witnesses: 2,
      finalized: bound.height + 1,
      sourceShares: f.sale.size,
      sourceBefore,
      blockAfter,
      digest: await fingerprint(['synthetic verification', bound, f.rows]),
    },
    anchor: await fingerprint([header(f.head), bound]),
  }
  await saveSale(db, key, saved)
  return { key, saved }
}

async function replay(t: TestContext, count = 4, warm = count) {
  const { db, sqlite } = store(t)
  // Public activity reads are cached by wallet and exact time window.
  // Give distinct histories distinct windows, even with a mocked clock.
  const start = at + 60 + count
  let now = start
  t.mock.method(Date, 'now', () => now * 1000)
  const fixtures = Array.from({ length: count }, (_, i) => evidence(false, i))
  for (const f of fixtures.slice(0, warm)) await stage(db, f)
  const starts: number[] = []
  const final = { number: block(322), timestamp: block(at + 35), hash: id(322), parentHash: id(321) }
  const pagination = { next_cursor: null, has_more: false }
  const changes = {
    remove: false,
    fork: false,
    alter: false,
    expire: false,
    throttle: false,
    timeout: false,
  }
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    if (url.pathname === '/v2/activity')
      return Response.json({
        data: fixtures
          .map(({ sale }) => ({
            proxy_wallet: wallet,
            type: 'TRADE',
            transaction_hash: sale.hash,
            condition_id: sale.condition,
            token_id: sale.token,
            size: 10,
            price: 0.5,
            side: 'SELL',
            timestamp: sale.at,
            title: 'Test',
            outcome: 'Yes',
          }))
          .reverse(),
        pagination,
      })
    if (url.pathname === '/v2/positions') return Response.json({ data: [], pagination })
    if (url.pathname === '/books')
      return Response.json([
        {
          asset_id: '123',
          timestamp: now,
          bids: [{ price: '0.4', size: '100' }],
          asks: [{ price: '0.6', size: '100' }],
        },
      ])
    const calls = JSON.parse(String(init.body)) as { method: string; id: number; params: string[] }[]
    starts.push(calls.length)
    if (changes.timeout && url.hostname === 'polygon-bor-rpc.publicnode.com')
      throw new DOMException('private fixture field', 'TimeoutError')
    if (changes.throttle) return new Response(null, { status: 429, headers: { 'Retry-After': '31' } })
    if (changes.expire) now = at + 40 + saleLifetime
    return Response.json(
      calls.map(({ id: index, method, params }) => {
        const other = url.hostname === 'polygon-bor-rpc.publicnode.com'
        if (method === 'eth_call')
          return { id: index, jsonrpc: '2.0', error: { code: -32602, message: 'not retained' } }
        let result: unknown
        if (method === 'eth_chainId') result = '0x89'
        else if (method === 'eth_getBlockByNumber') {
          if (params[0] === 'finalized') result = final
          else {
            const head = fixtures.find((f) => f.head.number === params[0])!.head
            result = other && changes.fork ? { ...head, hash: id(88) } : head
          }
        } else if (method === 'eth_getTransactionReceipt') {
          const receipt = structuredClone(fixtures.find((f) => f.sale.hash === params[0])!.receipt)
          if (other && changes.remove) receipt.logs[0].removed = true
          if (other && changes.alter) receipt.logs[1].topics[1] = id(888)
          result = receipt
        } else throw Error('unexpected RPC')
        return { id: index, result, jsonrpc: '2.0' }
      }),
    )
  })
  const run = async () => {
    const { a, plan } = account(wallet, fixtures[0].sale)
    const traces: ScanTrace[] = []
    const lines = await scan(a, undefined, undefined, db, [], traces, createScanBatch())
    assertLedger(a)
    return { a, plan, lines, trace: traces[0] }
  }
  return {
    db,
    sqlite,
    fixtures,
    run,
    changes,
    starts,
    start,
    advance: (delta: number) => {
      now += delta
    },
  }
}

test('a four-sale recheck emits at most six provider and method pairs without updating the cache', async (t) => {
  const { db, fixtures, sqlite, starts } = await replay(t)
  const original = sqlite.prepare('SELECT * FROM discovery_cache ORDER BY cache_key').all()
  rpcFaults(t, () => -32602)
  const sales = fixtures.map((f) => f.sale)
  const read = saleReader(createScanBatch(), db)
  const expected = ['DRPC', 'PUBLICNODE'].flatMap((node) =>
    ['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt'].map((method) => ({
      stage: 'RECHECK',
      node,
      method,
      code: -32602,
    })),
  )
  for (const [i, sale] of sales.entries())
    assert.deepEqual(await read(wallet, sale, sales.slice(i + 1)), {
      kind: 'UNOBSERVED',
      reason: 'UNAVAILABLE',
      rpcErrors: expected,
    })
  assert.deepEqual(starts, [10, 10])
  assert.deepEqual(sqlite.prepare('SELECT * FROM discovery_cache ORDER BY cache_key').all(), original)
})

test('a timed-out recheck preserves the cursor and never exposes RPC details', async (t) => {
  const { run, changes, starts } = await replay(t, 2)
  changes.timeout = true
  const { trace, lines, plan } = await run()
  assert.deepEqual(starts, [6, 6])
  assert.equal(trace.status, 'BLOCKED')
  assert.equal(trace.events[0].result, 'PLAN_BLOCKED')
  assert.equal(plan.checked, at - 60)
  assert.equal(lines.length, 0)
  assert.deepEqual(trace.events[0].inventoryProof, {
    kind: 'UNOBSERVED',
    reason: 'TIMEOUT',
    timeout: { stage: 'RECHECK', node: 'PUBLICNODE', elapsedMs: 0, limitMs: 2700 },
  })
})

test('one timeout cannot override a concurrent 429 or its cross-tick deadline', async (t) => {
  const { db, fixtures, starts, changes } = await replay(t, 1)
  changes.timeout = changes.throttle = true
  const attempt = () => saleReader(createScanBatch(), db)(wallet, fixtures[0].sale)
  const expected = { kind: 'UNOBSERVED', reason: 'COOLDOWN' }
  assert.deepEqual(await attempt(), expected)
  changes.timeout = changes.throttle = false
  assert.deepEqual(await attempt(), expected)
  assert.deepEqual(starts, [4, 4])
})

async function concurrentChecks(t: TestContext, expire: boolean) {
  const { db, fixtures, starts, advance } = await replay(t)
  const original = globalThis.fetch
  const gate = Promise.withResolvers<void>()
  let active = 0,
    peak = 0
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    active++
    peak = Math.max(peak, active)
    if (active === 4)
      setImmediate(() => {
        if (expire) advance(7)
        gate.resolve()
      })
    try {
      await gate.promise
      return await original(input, init)
    } finally {
      active--
    }
  })
  const tick = createScanBatch()
  const jobs = fixtures.map(({ sale }) => saleReader(tick, db)(wallet, sale))
  const results = await Promise.all(jobs)
  assert.equal(peak, 4)
  assert.equal(active, 0)
  return { starts, results }
}

test('distinct checkpoint rechecks leave room for other Worker requests in the same tick', async (t) => {
  const { starts, results } = await concurrentChecks(t, false)
  for (const result of results) assert.equal(result.kind, 'POLYGON')
  assert.equal(starts.length, 8)
})

test('waiting for a connection cannot restart the group deadline or admit late replies', async (t) => {
  const { starts, results } = await concurrentChecks(t, true)
  assert.equal(starts.length, 4)
  assert.deepEqual(results.map((r) => r.kind === 'UNOBSERVED' && r.reason).sort(), [
    'BUDGET',
    'BUDGET',
    'TIMEOUT',
    'TIMEOUT',
  ])
})

test('a second plan cannot consume a shared checkpoint after expiry or for another seller', async (t) => {
  const { db, fixtures, starts, advance, start } = await replay(t, 1)
  const tick = createScanBatch()
  const sale = fixtures[0].sale
  advance(at + 40 + saleLifetime - start - 1)
  const first = await saleReader(tick, db)(wallet, sale)
  assert.equal(first.kind, 'POLYGON')
  assert.deepEqual(starts, [4, 4])
  const foreign = await saleReader(tick, db)(addr(888), sale)
  assert.deepEqual(foreign, { kind: 'UNOBSERVED', reason: 'INVALID' })
  assert.deepEqual(starts, [4, 4, 3, 3])
  advance(1)
  const late = await saleReader(tick, db)(wallet, sale)
  assert.deepEqual(late, { kind: 'UNOBSERVED', reason: 'INVALID' })
  assert.deepEqual(starts, [4, 4, 3, 3])
})

test('throttled rechecks share only the Polygon deadline and preserve its reason for other plans', async (t) => {
  const { db, sqlite, fixtures, changes, starts, start } = await replay(t, 2)
  sqlite.exec("INSERT INTO discovery_cache(cache_key,retry_at) VALUES ('cooldown:polymarket',123456)")
  changes.throttle = true
  const tick = createScanBatch()
  const failed = { kind: 'UNOBSERVED', reason: 'COOLDOWN' }
  const [first, second] = fixtures.map((f) => f.sale)
  assert.deepEqual(await saleReader(tick, db)(wallet, first, [second]), failed)
  assert.deepEqual(await saleReader(tick, db)(wallet, second), failed)
  assert.deepEqual(await saleReader(createScanBatch(), db)(wallet, second), failed)
  assert.deepEqual(starts, [6, 6])
  const deadline = sqlite.prepare('SELECT retry_at FROM discovery_cache WHERE cache_key=?')
  assert.equal(deadline.get('cooldown:polygon:sale')?.retry_at, start + 31)
  assert.equal(deadline.get('cooldown:polymarket')?.retry_at, 123456)
})

test('a cold tick rechecks the first two sales together and reaches a third without partial execution', async (t) => {
  const { db, fixtures, run, starts, start, advance } = await replay(t, 3, 2)
  const first = await run()
  assert.deepEqual(starts, [6, 6, 3, 3, 6, 6])
  assert.equal(first.trace.status, 'BLOCKED')
  assert.deepEqual(
    first.trace.events.map((e) => e.inventoryProof?.kind),
    ['POLYGON', 'POLYGON', 'UNOBSERVED'],
  )
  assert.deepEqual(first.trace.events[2].inventoryProof, {
    kind: 'UNOBSERVED',
    reason: 'UNAVAILABLE',
    rpcErrors: ['DRPC', 'PUBLICNODE'].map((node) => ({
      stage: 'BALANCES',
      node,
      method: 'eth_call',
      code: -32602,
    })),
  })
  assert.equal(first.lines.length, 0)
  assert.equal(first.a.lots[0].shares, 40 * unit)
  assert.equal(first.plan.checked, at - 60)
  // Supply the independently reconstructed missing sale, then start a new
  // tick. No previously checked sale may execute twice or bypass a recheck.
  await stage(db, fixtures[2], start)
  advance(60)
  const next = await run()
  assert.deepEqual(starts, [6, 6, 3, 3, 6, 6, 8, 8])
  assert.equal(next.trace.status, 'SCANNED')
  assert.equal(next.lines.length, 3)
  assert.equal(next.a.lots[0].shares, 16_875_000)
  assert.equal(next.plan.checked, start + 60)
})

test('four persisted sales survive a cold tick only after both providers reconfirm every block and receipt', async (t) => {
  const { sqlite, fixtures, run, starts, start, advance } = await replay(t)
  const original = sqlite.prepare('SELECT * FROM discovery_cache ORDER BY cache_key').all()
  const stored = JSON.stringify(original)
  assert.equal(original.length, 4)
  for (const v of [wallet, fixtures[0].sale.hash, fixtures[0].head.hash, fixtures[0].sale.condition!])
    assert.equal(stored.includes(v), false)
  for (const offset of [0, 60]) {
    if (offset) advance(offset)
    const { a, plan, trace, lines } = await run()
    assert.equal(trace.status, 'SCANNED')
    assert.equal(plan.checked, start + offset)
    assert.equal(lines.length, 4)
    assert.equal(a.lots[0].shares, 12_656_250)
    for (const event of trace.events) {
      const proof = event.inventoryProof
      assert(proof?.kind === 'POLYGON')
      assert.equal(proof.sourceBefore, 40 * unit)
      assert.equal(proof.sourceShares, 10 * unit)
      assert.equal(proof.blockAt, event.sourceAt)
      assert.equal(proof.observedAt, start + offset)
      assert.equal(proof.finalized, 322)
      assert.equal(event.result, 'FOLLOW_SELL')
    }
  }
  assert.deepEqual(starts, [10, 10, 10, 10])
  assert.deepEqual(sqlite.prepare('SELECT * FROM discovery_cache ORDER BY cache_key').all(), original)
})

for (const mode of ['fork', 'alter', 'remove', 'expire'] as const)
  test('cached evidence cannot outlive a failed dual-source confirmation: ' + mode, async (t) => {
    const { run, changes, starts } = await replay(t, 1)
    changes[mode] = true
    const { a, plan, lines, trace } = await run()
    assert.deepEqual(starts, [4, 4])
    assert.equal(trace.status, 'BLOCKED')
    assert.equal(trace.events[0].result, 'PLAN_BLOCKED')
    assert.equal(plan.checked, at - 60)
    assert.equal(a.lots[0].shares, 40 * unit)
    assert.equal(lines.length, 0)
  })

test('sale cache binds every public fact, rejects corrupt and expired rows and leaves unrelated quotas alone', async (t) => {
  const { db, sqlite } = store(t)
  let now = at + 50
  t.mock.method(Date, 'now', () => now * 1000)
  const f = evidence()
  const { sale } = f
  sqlite.exec("INSERT INTO discovery_cache(cache_key,retry_at) VALUES ('cooldown:polymarket',123456)")
  const { key: cacheKey, saved } = await stage(db, f)
  const load = (key = cacheKey) => loadSales(db, new Map([[key, sale]]))
  assert.equal((await load()).size, 1)
  for (const key of [
    await checkpointKey(addr(404), sale),
    await saleKey('old-version', wallet, sale),
    ...(await Promise.all(
      [
        { at: sale.at + 1 },
        { side: 'BUY' as const },
        { token: '999' },
        { hash: id(33) },
        { price: sale.price + 1 },
        { size: sale.size + 1 },
        { condition: id(341) },
      ].map((update) => checkpointKey(wallet, { ...sale, ...update })),
    )),
  ])
    assert.equal((await load(key)).size, 0)
  sqlite
    .prepare(
      "UPDATE discovery_cache SET payload=replace(payload,'40000000','40000001') WHERE cache_key=?",
    )
    .run(cacheKey)
  assert.equal((await load()).size, 0)
  await saveSale(db, cacheKey, saved)
  now = at + 40 + saleLifetime
  assert.equal((await load()).size, 0)
  for (let i = 0; i < 129; i++) await saveSale(db, await checkpointKey(addr(2000 + i), sale), saved)
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM discovery_cache WHERE cache_key GLOB 'sale-proof:*'").get()
      ?.n,
    128,
  )
  assert.equal(
    sqlite.prepare("SELECT retry_at FROM discovery_cache WHERE cache_key='cooldown:polymarket'").get()
      ?.retry_at,
    123456,
  )
})
