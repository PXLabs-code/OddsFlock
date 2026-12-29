// Offline unit tests of instrumentation only. Nothing here is a live
// account, an observation of production, or a publication to a database.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import type { Database } from '@/database/store'
import {
  applyScan,
  blankAccount,
  signals,
  type Quote,
  type SilentDecision,
  type Strategy,
} from '@/features/copy-trading/engine'
import { TraceBatch } from '@/features/copy-trading/scan-trace'
import { encodeReceipt } from '@/features/portfolio/test-audit'
import { scan, type ScanTrace, type SignalHead } from '@/features/copy-trading/execution'
import { fingerprint } from '@/features/leaderboard/integrity'
import { defaults, type Fill } from '@/types/model'
import { addr, end, id } from './reconciliation-fixture'
import { orderFixture } from './reconciliation-orders'

const secret = 'never-export-this-value'
const wallet = addr(1)
const now = end + 2
function plan(changes: Partial<Strategy> = {}): Strategy {
  return {
    target: { source: 'wallet', address: wallet, name: secret },
    rules: { ...defaults('wallet'), stop: 0, take: 0, limit: 500 },
    signalVersion: 'orders-v1',
    since: end - 60,
    checked: end - 60,
    paused: false,
    seen: [],
    bursts: {},
    ...changes,
  }
}
function account(...plans: Strategy[]) {
  return { ...blankAccount(), plans, capital: 1e9, cash: 1e9, limit: 500e6 }
}
async function publication(cutoff = end, revoked: number | null = null) {
  const frame = orderFixture(wallet, cutoff)
  const { stream, generation, expires } = frame
  const row = {
    stream,
    generation,
    expires,
    cutoff,
    digest: await fingerprint(frame),
    payload: JSON.stringify(frame),
    revoked,
  }
  return {
    prepare: () => ({ bind: () => ({ all: async () => ({ results: [row] }) }) }),
  } as unknown as Database
}
const depth = {
  asset_id: '1',
  timestamp: now,
  bids: [{ price: '0.40', size: '500' }],
  asks: [{ price: '0.50', size: '500' }],
}
const digest = (value: string) => 'sha256:' + createHash('sha256').update(value).digest('base64')

beforeEach((t) => {
  if (!('mock' in t)) throw Error('Expected test context')
  t.mock.method(Date, 'now', () => now * 1000)
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error(secret)
  })
})

test('instrumentation preserves entries, guards and state, then distinguishes a replay', async (t) => {
  const db = await publication()
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json([depth]))
  const plain = account(plan())
  const observed = structuredClone(plain)
  const guards: SignalHead[] = []
  const compared: SignalHead[] = []
  const traces: ScanTrace[] = []
  const entries = await scan(plain, undefined, undefined, db, guards)
  assert.deepEqual(await scan(observed, undefined, undefined, db, compared, traces), entries)
  assert.deepEqual(plain, observed)
  assert.deepEqual(compared, guards)
  assert.equal(guards.length, 1)
  assert.equal(entries.length, 1)
  const [row] = traces
  assert.equal(row.feed, 'orders-v1')
  assert.equal(row.status, 'SCANNED')
  assert.equal(row.orderStatus, 'VERIFIED')
  assert.equal(row.checkedBefore, end - 60)
  assert.equal(row.checkedAfter, end)
  assert.equal(row.generation, end)
  assert.equal(row.expires, end + 120)
  assert.equal(row.sourceRows, 1)
  assert.equal(row.newRows, 1)
  assert.equal(row.ledgerRows, 1)
  assert.equal(row.followFills, 1)
  assert.equal(row.truncated, false)
  assert.deepEqual(row.events, [
    {
      sourceRef: digest(entries[0].sourceId!),
      sourceAt: end - 1,
      side: 'BUY',
      quoteAt: now,
      bookHttp: null,
      book: 'READY',
      result: 'FOLLOW_BUY',
    },
  ])
  for (const at of [
    row.startedAt,
    row.sourceStartedAt,
    row.fetchedAt,
    row.discoveredAt,
    row.quotesAt,
    row.finishedAt,
  ])
    assert.equal(at, now)
  const text = JSON.stringify(row)
  for (const value of [secret, 'basis', 'cashAfter', 'shares', entries[0].sourceId!, 'title', 'payload'])
    assert(!text.includes(value))
  const again: ScanTrace[] = []
  assert.deepEqual(await scan(observed, undefined, undefined, db, [], again), [])
  assert.equal(again[0].newRows, 0)
  assert.equal(again[0].replayedRows, 1)
  assert.equal(again[0].quotesAt, now)
  assert.equal(again[0].followFills, 0)
  assert.equal(api.mock.callCount(), 3)
})

test('unavailable and discontinuous orders never fall back to public activity', async (t) => {
  const external = t.mock.method(globalThis, 'fetch', async () => {
    throw Error(secret)
  })
  const db = await publication()
  for (const [database, checked, reason] of [
    [undefined, end - 60, 'ORDERS_PENDING'],
    [await publication(end - 120), end - 60, 'ORDERS_STALE'],
    [await publication(end, now), end - 60, 'ORDERS_INVALID'],
    [db, end + 1, 'ORDERS_BEHIND'],
    [db, end - 86401, 'ORDERS_GAP'],
    [
      {
        prepare() {
          throw Error(secret)
        },
      } as unknown as Database,
      end - 60,
      'ORDERS_INCOMPLETE',
    ],
  ] as const) {
    const traces: ScanTrace[] = []
    const a = account(plan({ since: checked, checked }))
    assert.deepEqual(await scan(a, undefined, undefined, database, [], traces), [])
    const [row] = traces
    assert.equal(row.status, 'BLOCKED')
    assert.equal(row.reason, reason)
    assert.equal(row.checkedAfter, checked)
    assert.equal(row.quotesAt, null)
    assert.equal(row.followFills, 0)
    assert(!JSON.stringify(row).includes(secret))
  }
  const before: ScanTrace[] = []
  await scan(account(plan({ since: end - 1, checked: end - 1 })), undefined, undefined, db, [], before)
  assert.equal(before[0].beforePlanRows, 1)
  assert.equal(before[0].newRows, 0)
  assert.equal(external.mock.callCount(), 0)
})

test('missing, expired, refused and valid empty depth have distinct ledger outcomes', async (t) => {
  const db = await publication()
  for (const [response, expected, status] of [
    [Response.json([]), 'MISSING', null],
    [Response.json([{ ...depth, timestamp: end - 130 }]), 'STALE', null],
    [Response.json({ secret }, { status: 429 }), 'ERROR', 429],
    [Response.json({ secret }, { status: 503 }), 'ERROR', 503],
    [Response.json([{ ...depth, asks: [] }]), 'EMPTY', null],
  ] as const) {
    t.mock.method(globalThis, 'fetch', async (url: string) =>
      url.endsWith('/books') ? response : Response.json([]),
    )
    const traces: ScanTrace[] = []
    const entries = await scan(account(plan()), undefined, undefined, db, [], traces)
    const [row] = traces
    assert.equal(row.events[0].book, expected)
    assert.equal(row.events[0].bookHttp, status)
    assert.deepEqual(row.bookHttpErrors, status ? [status] : [])
    assert.equal(row.followFills, 0)
    if (expected === 'EMPTY') {
      assert.equal(entries.length, 1)
      assert.equal(row.ledgerRows, 1)
      assert.equal(row.events[0].result, 'NO_ASK')
      assert.equal(row.checkedAfter, end)
      assert.equal(row.emptyBooks, 1)
    } else {
      assert.equal(entries.length, 0)
      assert.equal(row.reason, 'MISSING_BOOK')
      assert.equal(row.missingBooks, 1)
      assert.equal(row.checkedAfter, row.checkedBefore)
    }
    assert(!JSON.stringify(row).includes(secret))
  }
})

test('public wallet activity preserves totals beyond the event sample and hashes its public IDs', async (t) => {
  const data = Array.from({ length: 15 }, (_, i) => ({
    proxy_wallet: wallet,
    transaction_hash: id(100 + i),
    token_id: '1',
    condition_id: id(200),
    timestamp: end - i,
    side: 'BUY',
    size: 20,
    price: 0.5,
    type: 'TRADE',
    title: secret,
    outcome: 'yes',
  }))
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('/books')
      ? Response.json([depth])
      : Response.json({ data, pagination: { has_more: false, next_cursor: null } }),
  )
  const a = account(plan({ signalVersion: undefined }))
  const traces: ScanTrace[] = []
  const entries = await scan(a, undefined, undefined, undefined, [], traces)
  const [row] = traces
  assert.equal(row.feed, 'wallet-activity')
  assert.equal(row.orderStatus, null)
  // PublicReads captured its own clock when the service was initialized.
  assert(row.activityReadAt && Number.isSafeInteger(row.activityReadAt))
  assert.equal(row.pages, 1)
  assert.equal(row.sourceRows, 15)
  assert.equal(row.newRows, 15)
  assert.equal(row.events.length, 12)
  assert(row.truncated)
  assert.equal(row.followFills, 1)
  assert.equal(row.ledgerRows, entries.length)
  assert(row.events.every((event) => event.sourceRef?.startsWith('sha256:')))
  assert.equal(row.events[0].sourceRef, digest(entries[0].sourceId!))
  assert.equal(row.events[0].result, 'FOLLOW_BUY')
  assert(row.events.slice(1).every((event) => event.result === 'FIXED_GROUP'))
  assert(!JSON.stringify(row).includes(secret))
  const replay: ScanTrace[] = []
  await scan(a, undefined, undefined, undefined, [], replay)
  assert.equal(replay[0].newRows, 0)
  assert.equal(replay[0].replayedRows, 15)
})

function source(changes: Partial<Fill> = {}): Fill {
  return {
    id: secret,
    token: '1',
    asset: '1',
    condition: id(9),
    at: end - 1,
    price: 5e5,
    size: 2e6,
    amount: 1e6,
    side: 'BUY',
    hash: id(10),
    title: secret,
    outcome: secret,
    payout: null,
    mark: null,
    ...changes,
  }
}
test('dedicated receipts retain full order and activity replay bounds with no public identifiers', async () => {
  const traces: ScanTrace[] = []
  const batch = new TraceBatch(traces, 2)
  const activity = plan({ signalVersion: undefined, activityVersion: 'public-activity-v1' })
  const plans = [plan({ target: { ...activity.target, address: addr(2) } }), activity]
  const caps = [600, 5000]
  for (const [index, p] of plans.entries()) {
    const trace = batch.start(p)!
    assert.equal(trace.row.eventLimit, caps[index])
    const fills = Array.from({ length: caps[index] }, (_, n) =>
      source({ id: secret.repeat(6) + index + '-' + n }),
    )
    const keys = fills.map((f) => digest(f.id).slice(7))
    await trace.discover(fills, keys, new Set(fills.map((f) => f.id)), async () => assert.fail())
    for (const fill of fills) {
      trace.quote(fill, market().get('1'), undefined, 200)
      trace.decision(fill, 'SALE_WITHOUT_HOLDING')
    }
    assert.equal(trace.row.newRows, caps[index])
    assert.equal(trace.row.events.length, caps[index])
    assert.equal(trace.row.truncated, false)
    assert.equal(trace.row.events.at(-1)?.sourceRef, digest(fills[0].id))
    assert(trace.row.events.every((e) => e.result === 'SALE_WITHOUT_HOLDING'))
  }
  batch.finish([])
  const payload = { revision: 3, traces, due: now + 60, entries: 0 }
  const receipt = encodeReceipt(payload)
  assert(Buffer.byteLength(receipt) < 1_400_000)
  assert.deepEqual(JSON.parse(receipt), payload)
  assert(!receipt.includes(secret))
  const blocked = { traces, reason: 'SCAN_ERROR', retryAt: now + 30 }
  assert.deepEqual(JSON.parse(encodeReceipt(blocked)), blocked)
  // A later field expansion must degrade explicitly on every receipt path.
  const oversized = traces.map((tr) => ({
    ...tr,
    events: tr.events.map((e) => ({ ...e, extra: '量'.repeat(40) })),
  }))
  for (const data of [payload, blocked]) {
    const raw = encodeReceipt({ ...data, traces: oversized })
    assert(Buffer.byteLength(raw) <= 1_400_000)
    const copy = JSON.parse(raw) as { traces: ScanTrace[] }
    assert(copy.traces[1].truncated)
    assert.equal(copy.traces[1].newRows, 5000)
    assert(copy.traces[1].events.length < 5000)
    assert.equal(oversized[1].events.length, 5000)
    assert(!oversized[1].truncated)
  }
})

test('activity traces mark one over the replay limit and preserve the exact total', async () => {
  const trace = new TraceBatch([], 1).start(
    plan({ signalVersion: undefined, activityVersion: 'public-activity-v1' }),
  )!
  const fills = Array.from({ length: 5001 }, (_, i) => source({ id: secret.repeat(6) + i }))
  const keys = fills.map((f) => digest(f.id).slice(7))
  await trace.discover(fills, keys, new Set(fills.map((f) => f.id)), async () => assert.fail())
  assert.equal(trace.row.newRows, 5001)
  assert.equal(trace.row.events.length, 5000)
  assert.equal(trace.row.truncated, true)
  assert.equal(trace.row.events.at(-1)?.sourceRef, digest(fills[1].id))
})

function market() {
  return new Map<string, Quote>([
    [
      '1',
      {
        bids: [{ price: 4e5, size: 500e6 }],
        asks: [{ price: 5e5, size: 500e6 }],
        payout: null,
        observedAt: now,
      },
    ],
  ])
}

test('silent engine decisions report only the actual branch and preserve ledger, state and depth', async () => {
  const config = plan().rules
  const sale = source({ side: 'SELL' })
  const cases: [SilentDecision, Strategy, Fill][] = [
    ['SALE_WITHOUT_HOLDING', plan(), sale],
    ['SYNC_DISABLED', plan({ rules: { ...config, sync: false } }), sale],
    ['ZERO_DESIRED', plan({ rules: { ...config, mode: 'ratio' } }), source({ amount: 1 })],
    ['SETTLED', plan(), source({ payout: 0 })],
    ['PLAN_PAUSED', plan({ paused: true }), source()],
    ['BEFORE_PLAN', plan({ since: end - 1 }), source()],
    ['FIXED_GROUP', plan({ bursts: { 1: { spent: 25e6, at: end - 91 } } }), source()],
  ]
  for (const [reason, strategy, fill] of cases) {
    const plain = account(strategy),
      observed = structuredClone(plain),
      tracedPlan = observed.plans[0]
    const traces: ScanTrace[] = []
    const batch = new TraceBatch(traces, 1),
      trace = batch.start(tracedPlan)!
    await trace.discover([fill], [], new Set([fill.id]), async (value) => digest(value).slice(7))
    const book = market(),
      baseline = market()
    const events = [{ plan: tracedPlan, fill }]
    batch.quotes(events, book, [])
    const entries = applyScan(observed, events, book, now, undefined, batch.decision)
    batch.finish(entries)
    assert.deepEqual(entries, applyScan(plain, [{ plan: strategy, fill }], baseline, now))
    assert.deepEqual(entries, [])
    assert.deepEqual(plain, observed)
    assert.deepEqual(book, baseline)
    assert.equal(traces[0].events[0].result, reason)
    assert.equal(traces[0].ledgerRows, 0)
    assert.equal(traces[0].followFills, 0)
    assert(!JSON.stringify(traces).includes(secret))
  }
})

test('already handled asset is distinct from a ledger-backed close and a blocked plan', async () => {
  const strategy = plan()
  const a = account(strategy)
  applyScan(a, [{ plan: strategy, fill: source({ id: 'earlier', at: end - 5 }) }], market(), end - 5)
  strategy.rules.stop = 10
  const fill = source()
  const events = [{ plan: strategy, fill }]
  const traces: ScanTrace[] = []
  const batch = new TraceBatch(traces, 1),
    trace = batch.start(strategy)!
  await trace.discover([fill], [], new Set([fill.id]), async (value) => digest(value).slice(7))
  const book = market()
  batch.quotes(events, book, a.lots)
  const entries = applyScan(a, events, book, now, undefined, batch.decision)
  batch.finish(entries)
  assert.deepEqual(
    entries.map((e) => e.action),
    ['止损'],
  )
  assert.equal(entries[0].sourceId, undefined)
  assert.equal(traces[0].ledgerRows, 1)
  assert.equal(traces[0].followFills, 0)
  assert.equal(traces[0].events[0].result, 'ASSET_ALREADY_HANDLED')
})

test('dedicated activity requires explicit end inventory for each sold token without changing legacy feeds', () => {
  const activity = plan({ signalVersion: undefined, activityVersion: 'public-activity-v1' })
  const sale = source({ side: 'SELL' })
  const other = source({ id: 'other', asset: '2', token: '2', side: 'SELL', at: end - 2 })
  const balances = new Map([['2', 0]])
  const rows = signals(activity, [sale, other], balances)
  assert.deepEqual(
    rows.map((r) => r.before),
    [other.size, undefined],
  )
  assert.deepEqual([...balances], [['2', 0]])
  const explicit = signals(activity, [sale], new Map([['1', 3e6]]))
  assert.equal(explicit[0].before, 3e6 + sale.size)
  for (const strategy of [
    plan(),
    plan({ signalVersion: undefined }),
    plan({
      signalVersion: undefined,
      target: { source: 'agent', address: wallet, name: secret },
    }),
  ])
    assert.equal(signals(strategy, [sale], new Map())[0].before, sale.size)
})

test('inventory and cooldown diagnostics are opt-in and cannot retain arbitrary event results', async () => {
  const strategy = plan({ signalVersion: undefined, activityVersion: 'public-activity-v1' })
  const traces: ScanTrace[] = []
  const batch = new TraceBatch(traces, 1),
    trace = batch.start(strategy)!
  const { inventoryPages, inventoryRows, inventoryComplete, retryAt } = trace.row
  assert.deepEqual([inventoryPages, inventoryRows, inventoryComplete, retryAt], [0, 0, false, null])
  const fill = source()
  await trace.discover([fill], [], new Set([fill.id]), async (value) => digest(value).slice(7))
  batch.decision(strategy, fill, secret as SilentDecision)
  assert.equal(trace.row.events[0].result, 'NOT_PROCESSED')
  trace.block(Error('INVENTORY_UNOBSERVED'))
  assert.equal(trace.row.reason, 'INVENTORY_UNOBSERVED')
  batch.finish([])
  assert.equal(trace.row.events[0].result, 'PLAN_BLOCKED')
  assert(!JSON.stringify(traces).includes(secret))
})

test('a quote-only outage records HTTP status without disclosing positions', async (t) => {
  const db = await publication()
  let offline = false
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.endsWith('/books')) return Response.json([])
    if (offline) return Response.json({ secret }, { status: 503 })
    return Response.json([depth])
  })
  const a = account(plan())
  await scan(a, undefined, undefined, db)
  assert.equal(a.lots.length, 1)
  offline = true
  const traces: ScanTrace[] = []
  await scan(a, undefined, undefined, db, [], traces)
  assert.equal(traces[0].reason, 'MISSING_BOOK')
  assert.deepEqual(traces[0].bookHttpErrors, [503])
  assert.equal(traces[0].quotesAt, now)
  assert.deepEqual(traces[0].events, [])
  assert.doesNotMatch(JSON.stringify(traces), /market|asset|lots|shares|never-export/)
})

test('agent upstream failures and aborted scans remain distinguishable and redacted', async () => {
  const agent = plan({
    target: { source: 'agent', name: secret, address: addr(22) },
    signalVersion: undefined,
    rules: defaults('agent'),
  })
  const traces: ScanTrace[] = []
  await scan(account(agent, plan({ paused: true })), undefined, undefined, undefined, [], traces)
  assert.equal(traces[0].feed, 'olas-bets')
  assert.equal(traces[0].mode, 'ratio')
  assert.equal(traces[0].reason, 'SOURCE_ERROR')
  assert.equal(traces[1].status, 'PAUSED')
  assert(!JSON.stringify(traces).includes(secret))
  const aborted: ScanTrace[] = []
  const stop = async () => {
    throw Error('LEASE_LOST')
  }
  await assert.rejects(scan(account(plan()), undefined, stop, undefined, [], aborted), /LEASE_LOST/)
  assert.equal(aborted[0].status, 'ABORTED')
  assert.equal(aborted[0].aborted, 'LEASE_LOST')
  assert.equal(aborted[0].finishedAt, now)
  assert.equal(aborted[0].checkedAfter, aborted[0].checkedBefore)
})
test('upstream diagnosis separates timeouts, HTTP failures and the shared cooldown without recording error bodies', async (t) => {
  const run = async () => {
    const traces: ScanTrace[] = []
    await scan(
      account(
        plan({
          target: { source: 'wallet', address: addr(92), name: secret },
          signalVersion: undefined,
          activityVersion: 'public-activity-v1',
        }),
      ),
      undefined,
      undefined,
      undefined,
      [],
      traces,
    )
    return traces[0]
  }
  t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException(secret, 'TimeoutError')
  })
  const timeout = await run()
  assert.equal(timeout.reason, 'READ_TIMEOUT')
  assert.equal(timeout.activityHttp, null)
  const books: ScanTrace[] = []
  await scan(account(plan()), undefined, undefined, await publication(), [], books)
  assert.equal(books[0].bookTimeout, true)
  assert.equal(books[0].events[0].book, 'TIMEOUT')
  for (const status of [503, 429]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(secret, { status }))
    const http = await run()
    assert.equal(http.activityHttp, status)
    assert.equal(http.reason, status === 429 ? 'UPSTREAM_COOLDOWN' : 'POLYMARKET_UNAVAILABLE')
    assert(!JSON.stringify(http).includes(secret))
  }
  const cooled = await run()
  assert.equal(cooled.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(cooled.activityHttp, null)
})
