// Local contract checks only. No test account, network or real export required.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { reconcileFollow } from '../../scripts/reconcile-follow.mjs'

const start = 1_800_000_000
const secret = 'private-value@example.invalid'
const first = '0x' + 'a'.repeat(40)
const second = '0x' + 'b'.repeat(40)
const orders = 'orders-v1'
const activity = 'public-activity-v1'
const ref = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('base64')
const rules = {
  mode: 'fixed',
  capital: 1000,
  value: 25,
  cap: 50,
  limit: 250,
  stop: 0,
  take: 0,
  sync: true,
}
const empty = { capital: 1e9, cash: 1e9, realized: 0, cost: 0, positions: 0 }
const balances = { ...empty, cash: 988e6, realized: 500000, cost: 12500000, positions: 1 }
const noTiming = { n: 0, min: null, p50: null, p95: null, max: null, within60Seconds: 0 }

function trade(offset: number, side = 'BUY', token = '12345') {
  const transaction = '0x' + offset.toString(16).padStart(64, '0')
  const at = start + offset
  const size = 2e6,
    price = 5e5
  return {
    transaction,
    at,
    side,
    token,
    price,
    size,
    condition: '0x' + 'd'.repeat(64),
    shortCondition: false,
    amount: 1e6,
    reportedAmount: null,
    ambiguous: false,
    sourceRef: ref([transaction, token, side, at, size, price].join('/')),
  }
}
function observe(address: string, rows: ReturnType<typeof trade>[], through = start + 215) {
  const from = start - 1
  const query = new URLSearchParams({
    user: address,
    start: String(start),
    end: String(through),
    type: 'TRADE',
    limit: '100',
    sort_by: 'TIMESTAMP',
    sort_direction: 'DESC',
  })
  return {
    address,
    from,
    through,
    readAt: through + 2,
    complete: true,
    reason: null,
    ok: true,
    scale: 1e6,
    pages: 1,
    ambiguousRows: 0,
    rows,
    receipts: [
      {
        status: 200,
        requestedAt: through,
        rows: rows.length,
        more: false,
        bodySha256: 'a'.repeat(64),
        querySha256: createHash('sha256')
          .update('/v2/activity?' + query)
          .digest('hex'),
      },
    ],
  }
}
function fixture() {
  const a = { address: first, since: start, checked: start, feed: orders, version: 1, paused: false }
  const b = {
    address: second,
    since: start + 1,
    checked: start + 1,
    feed: activity,
    version: 2,
    paused: false,
  }
  const plans = [
    { ...a, warning: true },
    { ...b, checked: start + 202, warning: false },
  ]
  const sources = [trade(7), trade(9, 'SELL'), trade(15)]
  const claim = { revision: 2, claimed: start + 200, due: start + 61, lease: start + 290 }
  const base = {
    source: 'wallet',
    mode: 'fixed',
    startedAt: start + 201,
    finishedAt: start + 204,
    truncated: false,
  }
  const blocked = {
    ...base,
    address: first,
    feed: orders,
    status: 'BLOCKED',
    reason: 'ORDERS_PENDING',
    since: a.since,
    checkedBefore: a.since,
    checkedAfter: a.since,
    orderStatus: 'PENDING',
    newRows: 0,
    ledgerRows: 0,
    followFills: 0,
    events: [],
  }
  const trace = {
    ...base,
    address: second,
    feed: 'wallet-activity',
    status: 'SCANNED',
    reason: null,
    since: b.since,
    checkedBefore: b.since,
    checkedAfter: start + 202,
    cutoff: start + 202,
    coverageStart: b.since,
    discoveredAt: start + 203,
    newRows: 3,
    ledgerRows: 3,
    followFills: 2,
    events: sources.map((r, i) => ({
      sourceRef: r.sourceRef,
      sourceAt: r.at,
      side: r.side,
      quoteAt: start + 203,
      book: i === 2 ? 'EMPTY' : 'READY',
      result: ['FOLLOW_BUY', 'PARTIAL_SELL', 'NO_ASK'][i],
    })),
  }
  const entries = sources.map((r, i) => ({
    at: start + 204,
    target: 'wallet-' + second,
    action: ['跟随买入', '跟随卖出 · 部分成交', '跳过 · 无可成交卖盘'][i],
    price: [5e5, 52e4, null][i],
    amount: [25e6, 13e6, 0][i],
    gain: [0, 5e5, 0][i],
    shares: [50e6, 25e6, 0][i],
    basis: [25e6, 125e5, 0][i],
    sourceRef: r.sourceRef,
    assetRef: ref(r.token),
    marketRef: ref(r.condition),
    sourceAt: r.at,
    quoteAt: start + 203,
    cashAfter: i === 0 ? 975e6 : 988e6,
    remaining: [50e6, 25e6, undefined][i],
    rulesVersion: 2,
  }))
  const event = (id: number, kind: string, offset: number, payload: object = {}) => ({
    id,
    kind,
    recorded: start + offset,
    payload,
  })
  const follow = [
    event(3, 'ENROLLED', -30),
    event(5, 'PASSWORD_LOGIN', -25),
    event(8, 'FOLLOW', 0, {
      ...empty,
      plans: [a],
      address: first,
      revision: 1,
      entries: 0,
      due: start + 60,
      rules,
    }),
    event(9, 'FOLLOW', 1, {
      ...empty,
      plans: [a, b],
      address: second,
      revision: 2,
      entries: 0,
      due: start + 61,
      rules,
    }),
  ]
  const scanned = {
    ...balances,
    plans,
    revision: 3,
    due: start + 264,
    entries: 3,
    claim,
    traces: [blocked, trace],
  }
  const events = [
    ...follow,
    event(20, 'CLAIMED', 200, claim),
    event(25, 'SCANNED', 204, scanned),
    event(35, 'STOPPED', 212),
  ]
  const progress = {
    ...balances,
    plans,
    slot: 1,
    run: secret,
    revision: 4,
    due: 0,
    lease: 0,
    stopped: true,
  }
  const history = [
    { id: 23, recorded: start + 204, entries: entries.slice(0, 1) },
    { id: 45, recorded: start + 204, entries: entries.slice(1) },
  ]
  const snapshot = { slot: 1, action: 'SNAPSHOT', serverAt: start + 214, progress, history, events }
  const last = { ...snapshot, events: [], history: [] }
  const observer = [
    observe(first, [trade(8)]),
    observe(second, [
      trade(214),
      trade(210),
      trade(100),
      trade(30),
      ...sources.slice().reverse(),
      trade(1),
    ]),
  ]
  const audit = () => reconcileFollow([snapshot, last], observer)
  return {
    last,
    snapshot,
    observer,
    audit,
    events,
    history,
    trace,
    blocked,
    entries,
    scanned,
    plans,
    progress,
    claim,
    follow,
    event,
    a,
    b,
  }
}

test('paper ledger replay across history chunks, source hashes, endpoint and first claim latencies', () => {
  const f = fixture()
  const out = reconcileFollow([f.snapshot, f.snapshot, f.last], f.observer)
  const a = out.accounts[0],
    [order, publicPlan] = out.plans
  assert.equal(out.denominators.accounts, 100)
  assert.equal(out.denominators.plans, 200)
  assert.equal(out.denominators.bothPlans, 1)
  assert.equal(out.denominators.incomplete, 99)
  assert.deepEqual(a.errors, [])
  assert.equal(a.status, 'CONSISTENT')
  assert.deepEqual(a.rereads, { events: 7, history: 2 })
  assert.equal(a.passwordLoginReceipts, 1)
  assert.equal(out.accounts[1].passwordLoginReceipts, 0)
  assert.equal(a.historyChunks, 2)
  assert.equal(a.claimDelaySeconds, 139)
  assert.equal(order.observation.comparison, null)
  assert.equal(order.state, 'NO_COVERAGE')
  assert.deepEqual(order.reasons, { ORDERS_PENDING: 1 })
  assert.equal(publicPlan.firstDiscoveryDelaySeconds, 196)
  assert.equal(publicPlan.followFills, 2)
  assert.equal(publicPlan.linkedFills, 2)
  assert.equal(publicPlan.skipped, 1)
  assert.equal(publicPlan.uncoveredSeconds, 10)
  assert.equal(publicPlan.observation.publicRows, 6)
  assert.equal(publicPlan.observation.covered, 5)
  assert.equal(publicPlan.observation.tail, 1)
  assert.deepEqual(publicPlan.observation.comparison, {
    matched: 3,
    ledgerOnly: 0,
    attemptOnly: 0,
    notSeen: 1,
    lookback: 1,
    unknown: 0,
    traceOnly: 0,
    unmatched: [trade(30).sourceRef],
  })
  assert.equal(publicPlan.observation.afterStop, 1)
  assert.equal(out.channels[activity].newRows, 3)
  assert.equal(publicPlan.events[2].fillTiming, null)
  assert.deepEqual(out.channels[orders].fillTiming.sourceToRecordedSeconds, noTiming)
  const json = JSON.stringify(out)
  for (const privateValue of [
    secret,
    trade(7).transaction,
    trade(7).condition,
    'cashAfter',
    'assetRef',
    'marketRef',
  ])
    assert(!json.includes(privateValue))
})

test('fill times use inclusive 60 seconds and login receipts are counted once per distinct ID', () => {
  const f = fixture()
  f.events.splice(2, 0, f.event(6, 'PASSWORD_LOGIN', -19))
  const trades = [trade(143), trade(144, 'SELL'), trade(145)]
  for (const [i, row] of trades.entries()) {
    const fields = { sourceRef: row.sourceRef, sourceAt: row.at }
    Object.assign(f.entries[i], fields)
    Object.assign(f.trace.events[i], fields)
  }
  f.observer[1] = observe(second, trades.reverse())
  const out = reconcileFollow([f.snapshot, f.snapshot, f.last], f.observer)
  assert.equal(out.accounts[0].status, 'CONSISTENT')
  assert.equal(out.accounts[0].passwordLoginReceipts, 2)
  assert.equal(out.denominators.loggedIn, 1)
  const timing = out.channels[activity].fillTiming
  assert.deepEqual(timing.sourceToRecordedSeconds, {
    n: 2,
    min: 60,
    p50: 60,
    p95: 61,
    max: 61,
    within60Seconds: 1,
  })
  assert.equal(timing.sourceToDiscoverySeconds.within60Seconds, 2)
  assert.equal(timing.discoveryToRecordedSeconds.n, 2)
})

test('pulsing, enrollment or a due time does not prove a claim or any covered row', () => {
  const f = fixture()
  const p = { ...f.progress, ...empty, revision: 2, stopped: false, due: start + 61, plans: [f.a, f.b] }
  const out = reconcileFollow(
    [
      { action: 'RESPONSE', operation: 'pulse', slot: 0, status: 204 },
      { ...f.snapshot, history: [], events: f.follow, progress: p },
    ],
    f.observer,
  )
  assert.equal(out.pulse204, 1)
  assert.equal(out.denominators.claimed, 0)
  assert.equal(out.accounts[0].status, 'INCOMPLETE')
  assert.equal(out.plans[1].state, 'NOT_CLAIMED')
  assert.equal(out.plans[1].observation.covered, 0)
  assert.equal(out.plans[1].observation.comparison?.notSeen, 0)
})

test('reject duplicated source over different chunks, altered reread and individual ledger inconsistencies', () => {
  const f = fixture()
  const reread = structuredClone(f.snapshot)
  reread.history[0].entries[0].amount++
  reread.events[0].recorded++
  assert.deepEqual(reconcileFollow([f.snapshot, reread, f.last], f.observer).accounts[0].errors, [
    'EVENT_ID_CONFLICT',
    'HISTORY_ID_CONFLICT',
  ])
  f.entries[1].sourceRef = f.entries[0].sourceRef
  f.entries[1].basis++
  f.entries[1].gain++
  f.entries[2].amount++
  f.entries[0].cashAfter++
  f.entries[0].marketRef = ref('never')
  const out = f.audit()
  assert.equal(out.accounts[0].status, 'MISMATCH')
  for (const k of [
    'DUPLICATE_LEDGER_SOURCE',
    'SELL_BASIS',
    'SKIP_MOVED_FUNDS',
    'CASH_AFTER',
    'PUBLIC_ASSET',
    'TRACE_ENTRY',
  ])
    assert(out.accounts[0].errors.includes(k), k)
  assert.equal(out.accounts[0].duplicateSources, 1)
  assert.deepEqual(out.channels[activity].fillTiming.sourceToRecordedSeconds, noTiming)
  assert.equal(out.plans[1].observation.comparison?.notSeen, 0)
})

test('failed and lost speculative fills stay separate from committed ledger and checked watermarks', () => {
  const f = fixture()
  const next = { ...f.claim, claimed: start + 250, lease: start + 340, due: start + 235 }
  const events = [
    ...f.follow,
    f.event(16, 'CLAIMED', 200, f.claim),
    f.event(17, 'FAILED', 205, {
      claim: f.claim,
      retryAt: start + 235,
      reason: 'SIGNAL_OR_ACCOUNT_CHANGED',
      traces: f.scanned.traces,
    }),
    f.event(18, 'CLAIMED', 250, next),
    f.event(19, 'STOPPED', 251),
    f.event(21, 'LOST', 252, {
      claim: next,
      retryAt: start + 282,
      reason: 'LEASE_LOST',
      traces: [
        { ...f.trace, startedAt: start + 250, discoveredAt: start + 251, finishedAt: start + 251 },
      ],
    }),
  ]
  const progress = { ...f.progress, ...empty, plans: [f.a, f.b], revision: 3 }
  const result = reconcileFollow(
    [{ ...f.snapshot, serverAt: start + 254, history: [], events, progress }],
    f.observer,
  )
  const a = result.accounts[0],
    p = result.plans[1]
  assert.deepEqual(a.errors, [])
  assert.equal(a.claims, 2)
  assert.equal(a.lost, 1)
  assert.equal(a.failed, 1)
  assert.equal(a.committed, 0)
  assert.equal(a.followFills, 0)
  assert.equal(p.state, 'NO_COMMIT')
  assert.equal(p.firstDiscoveryDelaySeconds, 196)
  assert.equal(p.events[0].firstCommittedDiscoveryAt, null)
  assert.equal(p.events[0].nonCommitAttempts, 2)
  for (const event of p.events) assert.equal(event.fillTiming, null)
  assert.deepEqual(result.channels[activity].fillTiming.sourceToRecordedSeconds, noTiming)
  assert.equal(p.confirmedThrough, f.b.since)
  assert.equal(p.observation.comparison?.notSeen, 0)
})

test('incomplete trace, unfinished paging, missing history, stale source or ambiguous observer cannot prove absence', () => {
  for (const key of [
    'open',
    'page',
    'truncated',
    'history',
    'asset',
    'ambiguity',
    'partial',
    'receipt',
    'conflict',
    'claim',
  ]) {
    const f = fixture()
    if (key === 'open') {
      f.progress.stopped = false
      f.progress.revision = 3
      f.progress.due = start + 264
      f.events.pop()
    }
    if (key === 'page') Object.assign(f.last, { history: f.history })
    if (key === 'history') f.history.shift()
    if (key === 'truncated') {
      f.trace.truncated = true
      f.trace.events.pop()
    }
    if (key === 'asset') f.observer[1].rows[0].token = '5555'
    if (key === 'ambiguity') f.observer[1].rows[1].ambiguous = true
    if (key === 'partial') f.observer[1].complete = false
    if (key === 'receipt') f.observer[1].receipts[0].more = true
    if (key === 'conflict') f.observer.push(observe(second, []))
    if (key === 'claim') f.events.splice(4, 1)
    const out = f.audit()
    const p = out.plans[1]
    if (key === 'open') {
      assert(out.accounts[0].gaps.includes('NO_FINAL_STOP'))
      assert.equal(out.channels[activity].fillTiming.sourceToRecordedSeconds.n, 2)
      assert.equal(out.channels[activity].reconciledFills, 0)
      assert.equal(p.observation.comparison?.unknown, 2)
    }
    if (key === 'history') {
      assert(out.accounts[0].errors.includes('MISSING_LEDGER_ENTRY'))
      assert.deepEqual(out.channels[activity].fillTiming.sourceToRecordedSeconds, noTiming)
    }
    assert.equal(p.observation.comparison?.notSeen, 0, key)
    assert(out.accounts[0].status !== 'CONSISTENT' || !p.observation.complete, key)
  }
})

test('separate order proof never assumes public activity identities or a verified tape from an advanced cutoff', () => {
  const f = fixture()
  Object.assign(f.blocked, {
    status: 'SCANNED',
    orderStatus: 'VERIFIED',
    reason: null,
    checkedAfter: start + 200,
    cutoff: start + 200,
    coverageStart: start,
    discoveredAt: start + 202,
    generation: start + 201,
    expires: start + 320,
  })
  f.plans[0].checked = start + 200
  const out = f.audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.plans[0].observation.covered, 1)
  assert.equal(out.plans[0].observation.comparison, null)
  assert.equal(out.plans[0].state, 'NO_NEW_SIGNALS')
  f.blocked.orderStatus = 'PENDING'
  assert(f.audit().accounts[0].errors.includes('SOURCE_PROVENANCE'))
})

test('multiple slots with shared targets have distinct account exposures and one copy of public observations', () => {
  const f = fixture()
  const snap = structuredClone(f.snapshot)
  snap.slot = snap.progress.slot = 2
  for (const e of [...snap.events, ...snap.history]) e.id += 100
  const output = reconcileFollow(
    [f.snapshot, f.last, snap, { ...snap, history: [], events: [] }],
    f.observer,
  )
  assert.equal(output.denominators.publicRows, 9)
  assert.equal(output.denominators.accountsWithFills, 2)
  assert.equal(output.denominators.committedFollowFills, 4)
  assert.equal(output.denominators.uniqueTargets, 2)
  assert.equal(output.channels[activity].publicRowsAcrossPlans, 12)
  assert.equal(output.denominators.mismatch, 0)
})

test('unknown input strings cannot leak through reason maps, timestamps or source references', () => {
  const f = fixture()
  f.blocked.reason = secret
  Object.assign(f.trace.events[0], { sourceRef: secret, result: secret, book: secret })
  Object.assign(f.observer[0], { reason: secret, readAt: secret })
  const out = f.audit()
  assert(!JSON.stringify(out).includes(secret))
  assert.equal(out.accounts[0].status, 'MISMATCH')
  assert.throws(() => reconcileFollow([{ ...f.snapshot, slot: 2 }], f.observer), /INVALID_EXPORT/)
  assert.throws(
    () => reconcileFollow([f.snapshot, { ...f.last, progress: { ...f.progress, run: 'other' } }], []),
    /INVALID_EXPORT/,
  )
})

test('a blocked attempt may be observed before a later checkpoint without ever being admitted', () => {
  const f = fixture()
  const prior = { revision: 2, due: start + 61, claimed: start + 63, lease: start + 153 }
  const signal = trade(30)
  const delayed = {
    ...f.trace,
    status: 'BLOCKED',
    reason: 'INCOMPLETE_INVENTORY',
    inventoryHttp: 429,
    bookTimeout: true,
    bookHttpErrors: [503],
    startedAt: start + 63,
    finishedAt: start + 64,
    checkedAfter: f.b.since,
    cutoff: start + 63,
    discoveredAt: start + 63,
    ledgerRows: 0,
    followFills: 0,
    newRows: 1,
    events: [
      {
        sourceAt: signal.at,
        sourceRef: signal.sourceRef,
        side: 'BUY',
        book: 'NOT_CHECKED',
        result: 'PLAN_BLOCKED',
        quoteAt: null,
      },
    ],
  }
  f.events.splice(
    4,
    0,
    f.event(10, 'CLAIMED', 63, prior),
    f.event(12, 'SCANNED', 64, {
      ...empty,
      plans: [f.a, f.b],
      revision: 3,
      due: start + 124,
      entries: 0,
      claim: prior,
      traces: [{ ...f.blocked, startedAt: start + 63, finishedAt: start + 64 }, delayed],
    }),
  )
  f.claim.revision = 3
  f.claim.due = start + 124
  f.scanned.revision = 4
  f.progress.revision = 5
  const out = f.audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.plans[1].observation.comparison?.attemptOnly, 1)
  assert.equal(out.plans[1].observation.comparison?.notSeen, 0)
  assert.deepEqual(out.channels[activity].transport, { inventory_429: 1, book_503: 1, book_TIMEOUT: 1 })
  assert.equal(out.plans[1].events.at(-1)?.fillTiming, null)

  // Retry the same signal. The successful event is discovered later and the
  // database records its batch two seconds after the ledger is calculated.
  Object.assign(delayed.events[0], { sourceRef: trade(7).sourceRef, sourceAt: start + 7 })
  for (const chunk of f.history) chunk.recorded += 2
  f.events.find((e) => e.id === 25)!.recorded += 2
  f.scanned.due += 2
  const retried = f.audit()
  assert.equal(retried.accounts[0].status, 'CONSISTENT')
  const buy = retried.plans[1].events[0]
  assert.equal(buy.committedDelaySeconds, 56)
  assert.equal(buy.ledgerAt, start + 204)
  assert.deepEqual(buy.fillTiming, {
    discoveredAt: start + 203,
    recordedAt: start + 206,
    sourceToDiscoverySeconds: 196,
    discoveryToRecordedSeconds: 3,
    sourceToRecordedSeconds: 199,
  })
  assert.deepEqual(retried.channels[activity].fillTiming.discoveryToRecordedSeconds, {
    n: 2,
    min: 3,
    p50: 3,
    p95: 3,
    max: 3,
    within60Seconds: 2,
  })
  assert.equal(retried.channels[activity].fillTiming.sourceToDiscoverySeconds.max, 196)
  assert.equal(retried.channels[activity].fillTiming.sourceToRecordedSeconds.max, 199)
})

test('a settlement clears remaining basis, is never counted as a copied fill and may return zero', () => {
  const f = fixture()
  const claim = { revision: 3, due: start + 264, claimed: start + 265, lease: start + 355 }
  const balances = { capital: 1e9, cash: 988e6, cost: 0, positions: 0, realized: -12e6 }
  const plans = [f.plans[0], { ...f.plans[1], checked: start + 265 }]
  const times = { startedAt: start + 265, finishedAt: start + 266 }
  const next = {
    ...f.trace,
    ...times,
    checkedBefore: start + 202,
    checkedAfter: start + 265,
    cutoff: start + 265,
    coverageStart: start + 82,
    discoveredAt: start + 265,
    ledgerRows: 1,
    newRows: 0,
    followFills: 0,
    events: [],
  }
  const receipt = {
    ...balances,
    plans,
    revision: 4,
    due: start + 326,
    entries: 1,
    claim,
    traces: [{ ...f.blocked, ...times }, next],
  }
  const events = [
    ...f.events.slice(0, -1),
    f.event(36, 'CLAIMED', 265, claim),
    f.event(40, 'SCANNED', 266, receipt),
    f.event(50, 'STOPPED', 270),
  ]
  const entry = {
    ...f.entries[0],
    at: start + 266,
    quoteAt: start + 266,
    action: '结算',
    price: 0,
    amount: 0,
    basis: 12500000,
    gain: -12500000,
    shares: 25e6,
    remaining: 0,
    cashAfter: 988e6,
    sourceRef: null,
    sourceAt: undefined,
  }
  const end = {
    ...f.last,
    serverAt: start + 272,
    progress: { ...f.progress, ...balances, plans, revision: 5 },
  }
  const firstPage = { ...end, events, history: f.history }
  const lastPage = { ...end, history: [{ id: 50, recorded: start + 266, entries: [entry] }] }
  const out = reconcileFollow([firstPage, lastPage], f.observer)
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.channels[activity].settlements, 1)
  assert.equal(out.channels[activity].reconciledFills, 2)
  assert.equal(out.plans[1].observation.complete, false)
  assert.equal(out.plans[1].observation.comparison?.notSeen, 0)
})

test('ledger skips, known silent decisions and historical NO_LEDGER are separate counts', () => {
  const f = fixture()
  const grouped = trade(8)
  const legacy = trade(100)
  const event = (r: ReturnType<typeof trade>, result: string) => ({
    sourceRef: r.sourceRef,
    sourceAt: r.at,
    side: r.side,
    result,
    quoteAt: start + 203,
    book: 'READY',
  })
  f.trace.events.splice(1, 0, event(grouped, 'FIXED_GROUP'))
  f.trace.events.push(event(legacy, 'NO_LEDGER'))
  f.trace.newRows += 2
  const rows = [...f.observer[1].rows, grouped].sort((a, b) => b.at - a.at)
  f.observer[1] = observe(second, rows)
  const out = f.audit()
  assert.deepEqual(out.accounts[0].errors, [])
  for (const report of [out.plans[1], out.channels[activity]]) {
    assert.equal(report.followFills, 2)
    assert.equal(report.skipped, 1)
    assert.equal(report.silentSkips, 1)
    assert.deepEqual(report.silentReasons, { FIXED_GROUP: 1 })
    assert.equal(report.unexplainedNoLedger, 1)
    assert.equal(report.blockedAttempts, 0)
  }
  assert.equal(out.plans[1].events.at(-1)?.result, 'NO_LEDGER')
  f.trace.events[1].result = 'SALE_WITHOUT_HOLDING'
  assert(f.audit().accounts[0].errors.includes('DECISION_SIDE'))
  f.trace.events[1].result = secret
  const invalid = f.audit()
  assert(invalid.accounts[0].errors.includes('MISSING_LEDGER_ENTRY'))
  assert(!JSON.stringify(invalid).includes(secret))
})

test('public activity can have only silent skips and no change to account funds', () => {
  const f = fixture()
  const sale = trade(9, 'SELL')
  const trace = {
    ...f.trace,
    ledgerRows: 0,
    followFills: 0,
    newRows: 1,
    events: [{ ...f.trace.events[1], result: 'SALE_WITHOUT_HOLDING' }],
  }
  const scanned = { ...f.scanned, ...empty, entries: 0, traces: [f.blocked, trace] }
  const events = f.events.map((e) => (e.kind === 'SCANNED' ? { ...e, payload: scanned } : e))
  const snapshot = { ...f.snapshot, history: [], progress: { ...f.progress, ...empty }, events }
  const out = reconcileFollow([snapshot], [f.observer[0], observe(second, [sale])])
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.plans[1].state, 'SILENT_SKIPS')
  assert.deepEqual(out.channels[activity].fillTiming.sourceToRecordedSeconds, noTiming)
  assert.equal(out.plans[1].events[0].fillTiming, null)
  assert.equal(out.plans[1].skipped, 0)
  assert.deepEqual(out.plans[1].silentReasons, { SALE_WITHOUT_HOLDING: 1 })
  assert.equal(out.denominators.accountsWithFills, 0)
  assert.equal(out.plans[1].observation.comparison?.matched, 1)
})

test('inventory not observed and shared cooldown block the plan without declaring any skipped order', () => {
  for (const reason of ['INVENTORY_UNOBSERVED', 'UPSTREAM_COOLDOWN']) {
    const f = fixture()
    const plans = [f.a, { ...f.b, warning: true }]
    const inventory = reason === 'INVENTORY_UNOBSERVED'
    const trace = {
      ...f.trace,
      checkedAfter: f.b.checked,
      status: 'BLOCKED',
      reason,
      ledgerRows: 0,
      followFills: 0,
      retryAt: inventory ? null : start + 240,
      inventoryStartedAt: inventory ? start + 203 : null,
      inventoryPages: inventory ? 2 : 0,
      inventoryRows: inventory ? 251 : 0,
      inventoryComplete: inventory,
      newRows: inventory ? 1 : 0,
      events: inventory
        ? [{ ...f.trace.events[1], book: 'NOT_CHECKED', quoteAt: null, result: 'PLAN_BLOCKED' }]
        : [],
    }
    const scanned = { ...f.scanned, ...empty, plans, entries: 0, traces: [f.blocked, trace] }
    const events = f.events.map((e) => (e.kind === 'SCANNED' ? { ...e, payload: scanned } : e))
    const snapshot = { ...f.snapshot, history: [], progress: { ...f.progress, ...empty, plans }, events }
    const out = reconcileFollow([snapshot], f.observer)
    const p = out.plans[1]
    assert.deepEqual(out.accounts[0].errors, [])
    assert.deepEqual(p.reasons, { [reason]: 1 })
    assert.equal(p.inventory.complete, inventory ? 1 : 0)
    assert.equal(p.inventory.pages, trace.inventoryPages)
    assert.equal(p.inventory.rows, trace.inventoryRows)
    assert.equal(p.latestRetryAt, trace.retryAt)
    assert.equal(p.blockedAttempts, inventory ? 1 : 0)
    assert.equal(p.skipped + p.silentSkips + p.unexplainedNoLedger, 0)
    assert.equal(p.observation.comparison?.notSeen, 0)
  }
})

function busyScan(total: number, sampleSize = 100) {
  const f = fixture()
  const group = Array.from({ length: 97 }, (_, i) => trade(16 + i))
  const close = trade(113, 'SELL'),
    skip = trade(114)
  const rest = Array.from({ length: total - 102 }, (_, i) => trade(115 + i, 'SELL'))
  const extra = [...group, close, skip, ...rest]
  const template = f.trace.events[0]
  const all = [
    ...f.trace.events,
    ...extra.map((r, i) => ({
      ...template,
      sourceRef: r.sourceRef,
      sourceAt: r.at,
      side: r.side,
      book: r === skip ? 'EMPTY' : 'READY',
      result:
        i === 0
          ? 'FOLLOW_BUY'
          : i < group.length
            ? 'FIXED_GROUP'
            : r === close
              ? 'FOLLOW_SELL'
              : r === skip
                ? 'NO_ASK'
                : 'SALE_WITHOUT_HOLDING',
    })),
  ]
  f.trace.events = all.slice(0, sampleSize)
  f.trace.truncated = sampleSize < total
  f.trace.newRows = total
  f.trace.ledgerRows = f.scanned.entries = 6
  f.trace.followFills = 4
  f.history[1].entries.push(
    {
      ...f.entries[0],
      sourceRef: group[0].sourceRef,
      sourceAt: group[0].at,
      cashAfter: 963e6,
      remaining: 75e6,
    },
    {
      ...f.entries[1],
      sourceRef: close.sourceRef,
      sourceAt: close.at,
      action: '跟随卖出',
      amount: 375e5,
      price: 5e5,
      shares: 75e6,
      basis: 375e5,
      gain: 0,
      cashAfter: 10005e5,
      remaining: 0,
    },
    { ...f.entries[2], sourceRef: skip.sourceRef, sourceAt: skip.at, cashAfter: 10005e5 },
  )
  const final = { ...empty, cash: 10005e5, realized: 5e5 }
  Object.assign(f.scanned, final)
  Object.assign(f.progress, final)
  const rows = [
    trade(213),
    trade(212),
    trade(203),
    ...extra.slice().reverse(),
    trade(15),
    trade(9, 'SELL'),
    trade(7),
    trade(1),
  ]
  const packet = observe(second, rows)
  packet.pages = 2
  const first = packet.receipts[0]
  first.rows = 100
  first.more = true
  packet.receipts.push({
    ...first,
    rows: rows.length - 100,
    more: false,
    querySha256: 'b'.repeat(64),
    bodySha256: 'c'.repeat(64),
  })
  f.observer[1] = packet
  return { ...f, all, close, skip }
}

test('legacy public samples keep every linked fill, separate real history-only rows and leave unknown rows unattributed', () => {
  for (const n of [118, 120]) {
    const f = busyScan(n)
    const out = f.audit()
    const p = out.plans[1]
    assert.deepEqual(out.accounts[0].errors, [])
    assert.equal(out.accounts[0].status, 'INCOMPLETE')
    assert.deepEqual(out.accounts[0].gaps, ['TRUNCATED_TRACE', 'UNSAMPLED_LEDGER'])
    for (const r of [p, out.channels[activity]]) {
      assert.equal(r.newRows, n)
      assert.equal(r.followFills, 4)
      assert.equal(r.linkedFills, 3)
      assert.equal(r.reconciledFills, 0)
      assert.equal(r.linkedFillsWithSampleGaps, 3)
      assert.equal(r.ledgerOnlyFills, 1)
      assert.equal(r.ledgerOnlySkips, 1)
      assert.equal(r.skipped, 2)
      assert.equal(r.linkedSkips, 1)
      assert.equal(r.unsampledRows, n - 100)
      assert.equal(r.unclassifiedRows, n - 102)
      assert.equal(r.unexplainedNoLedger, 0)
      assert.deepEqual(r.silentReasons, { FIXED_GROUP: 96 })
      assert.equal(
        r.linkedFills +
          r.linkedSkips +
          r.ledgerOnlyFills +
          r.ledgerOnlySkips +
          r.silentSkips +
          r.unexplainedNoLedger +
          r.unclassifiedRows,
        r.newRows,
      )
    }
    assert.equal(out.denominators.linkedFillsWithSampleGaps, 3)
    assert.equal(out.denominators.committedFollowFills, 4)
    assert.equal(p.events.length, 100)
    assert.equal(out.channels[activity].discoveryDelaySeconds.samples, 100)
    assert.equal(out.channels[activity].fillTiming.sourceToRecordedSeconds.n, 3)
    assert.deepEqual(p.historyOnly, [
      {
        sourceRef: f.close.sourceRef,
        sourceAt: f.close.at,
        ledgerAt: start + 204,
        result: 'FOLLOW_SELL',
      },
      { sourceRef: f.skip.sourceRef, sourceAt: f.skip.at, ledgerAt: start + 204, result: 'NO_ASK' },
    ])
    assert.equal(p.observation.covered, n)
    assert.equal(p.observation.publicRows, n + 2)
    assert.equal(p.observation.tail, 2)
    assert.equal(p.observation.afterStop, 1)
    assert.deepEqual(p.observation.comparison, {
      matched: 100,
      ledgerOnly: 2,
      attemptOnly: 0,
      unknown: n - 102,
      notSeen: 0,
      lookback: 0,
      traceOnly: 0,
      unmatched: [],
    })
  }
})

test('declared limits are exact and feed specific, old receipts do not silently acquire new limits', () => {
  const f = busyScan(120, 120)
  assert(f.audit().accounts[0].errors.includes('TRACE_COUNT'))
  Object.assign(f.trace, { eventLimit: 5000 })
  Object.assign(f.blocked, { eventLimit: 600 })
  const out = f.audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.accounts[0].status, 'CONSISTENT')
  assert.equal(out.channels[activity].reconciledFills, 4)
  assert.equal(out.channels[activity].linkedFillsWithSampleGaps, 0)
  assert.equal(out.channels[activity].unclassifiedRows, 0)
  assert.equal(out.channels[activity].silentSkips, 114)
  for (const limit of [null, 100, 600, '5000', 5001, secret]) {
    Object.assign(f.trace, { eventLimit: limit })
    const invalid = f.audit()
    assert(invalid.accounts[0].errors.includes('TRACE_LIMIT'))
    assert(!JSON.stringify(invalid).includes(secret))
  }
  Object.assign(f.trace, { eventLimit: 5000 })
  Object.assign(f.blocked, { eventLimit: 5000 })
  assert(f.audit().accounts[0].errors.includes('TRACE_LIMIT'))
  const old = busyScan(118, 12)
  assert.equal(old.audit().accounts[0].status, 'INCOMPLETE')
  const ordersOnly = fixture()
  Object.assign(ordersOnly.blocked, {
    events: f.all.slice(0, 13).map((e) => ({ ...e, result: 'PLAN_BLOCKED' })),
    newRows: 13,
    cutoff: start + 202,
    discoveredAt: start + 203,
  })
  assert(ordersOnly.audit().accounts[0].errors.includes('TRACE_COUNT'))
  Object.assign(ordersOnly.blocked, { eventLimit: 600 })
  assert.deepEqual(ordersOnly.audit().accounts[0].errors, [])
})

test('truncation cannot excuse extra ledger rows, changed token or source time, missing ledger, or other evidence gaps', () => {
  const short = busyScan(118)
  short.trace.newRows = 101
  assert(short.audit().accounts[0].errors.includes('MISSING_TRACE_ENTRY'))
  const wrong = busyScan(118)
  const sale = wrong.history[1].entries.at(-2)!
  sale.assetRef = ref('unknown')
  sale.sourceAt--
  const audit = wrong.audit()
  assert(audit.accounts[0].errors.includes('PUBLIC_ASSET'))
  assert(audit.accounts[0].errors.includes('PUBLIC_SOURCE'))
  assert.equal(audit.channels[activity].linkedFillsWithSampleGaps, 0)
  const falseFlag = busyScan(118)
  falseFlag.trace.truncated = false
  assert(falseFlag.audit().accounts[0].errors.includes('TRACE_COUNT'))
  const missing = busyScan(118)
  missing.history[0].entries[0].sourceRef = ref('not-the-sample')
  assert(missing.audit().accounts[0].errors.includes('MISSING_LEDGER_ENTRY'))
  const pending = busyScan(118)
  Object.assign(pending.last, { more: true })
  const partial = pending.audit()
  assert(partial.accounts[0].gaps.includes('PAGE_PENDING'))
  assert.equal(partial.channels[activity].linkedFillsWithSampleGaps, 0)
  assert.equal(partial.channels[activity].linkedFills, 3)
})

test('byte-limited pages use explicit more, older logs still require the terminal page', () => {
  const f = fixture()
  const audit = (lines: unknown[]) => reconcileFollow(lines, f.observer).accounts[0]
  assert(audit([f.snapshot]).gaps.includes('PAGE_PENDING'))
  assert.equal(audit([{ ...f.snapshot, more: false }]).status, 'CONSISTENT')
  assert(audit([f.snapshot, { ...f.last, more: true }]).gaps.includes('PAGE_PENDING'))
  assert.equal(
    audit([
      { ...f.snapshot, more: true },
      { ...f.last, more: false },
    ]).status,
    'CONSISTENT',
  )
  assert(audit([f.snapshot, { ...f.last, more: 'false' }]).errors.includes('PAGE_FLAG'))
})

test('trigger fields are all present or all absent and must pair across the claim and result', () => {
  const wake = { wake: 'paper-clock', wokenAt: start + 199, batch: 5 }
  for (const kind of ['paper-clock', 'account-get', 'server']) {
    const f = fixture()
    Object.assign(f.claim, { ...wake, wake: kind })
    assert.deepEqual(f.audit().accounts[0].errors, [])
  }
  for (const changes of [
    {},
    { batch: 1 },
    { ...wake, wake: secret },
    { ...wake, batch: 0 },
    { ...wake, batch: 6 },
    { ...wake, wokenAt: start + 201 },
    { ...wake, wokenAt: 1.5 },
    { ...wake, wake: 'server' },
  ]) {
    const f = fixture()
    f.scanned.claim = { ...f.claim, ...changes }
    Object.assign(f.claim, wake)
    const report = f.audit()
    assert(report.accounts[0].errors.includes('CLAIM_TRIGGER'))
    assert(!JSON.stringify(report).includes(secret))
  }
})

function unfinishedLease(offset = 110) {
  const f = fixture()
  const prior = { ...f.claim, claimed: start + offset, lease: start + offset + 90 }
  f.events.splice(4, 0, f.event(15, 'CLAIMED', offset, prior))
  return { ...f, prior }
}

test('expired leases and timing alone never replace a missing result or change audit denominators', () => {
  const legacy = unfinishedLease().audit()
  for (const evidence of ['explicit', 'timingOnly', 'possibleRenewal'] as const) {
    const f = unfinishedLease(evidence === 'possibleRenewal' ? 61 : 110)
    if (evidence !== 'timingOnly')
      Object.assign(f.claim, {
        recoveredLease: f.prior.lease + (evidence === 'possibleRenewal' ? 45 : 0),
      })
    const out = f.audit()
    const a = out.accounts[0]
    assert.deepEqual(a.errors, [])
    assert.deepEqual(a.gaps, ['UNFINISHED_CLAIM'])
    assert.equal(a.status, 'INCOMPLETE')
    assert.deepEqual([a.claims, a.openClaims, a.committed, a.lost, a.failed], [2, 1, 1, 0, 0])
    assert.equal(a.reconciledFills, 0)
    assert.equal(a.leaseFollowUp[evidence], 1)
    assert.equal(a.leaseFollowUp.laterScanned, 1)
    assert.equal(a.leaseFollowUp.distinctResults, 1)
    assert.equal(a.leaseFollowUp.withoutMatch, 0)
    assert.deepEqual(out.leaseFollowUp, a.leaseFollowUp)
    assert.deepEqual(out.denominators, legacy.denominators)
    assert(!JSON.stringify(out).includes('recoveredLease'))
  }
  const early = unfinishedLease(111).audit()
  assert.equal(early.leaseFollowUp.withoutMatch, 1)
  assert.equal(early.leaseFollowUp.laterScanned, 0)
})

test('a recovery marker cannot supply a missing claim, missing result or missing ledger', () => {
  const missing = fixture()
  Object.assign(missing.claim, { recoveredLease: start + 200 })
  const orphan = missing.audit()
  assert.deepEqual(orphan.accounts[0].gaps, ['CLAIM_NOT_RECORDED'])
  assert.equal(orphan.accounts[0].status, 'INCOMPLETE')
  assert.equal(orphan.leaseFollowUp.openClaims, 0)
  assert.equal(orphan.denominators.committedFollowFills, 2)
  assert.equal(orphan.denominators.reconciledFills, 0)

  const f = unfinishedLease()
  Object.assign(f.claim, { recoveredLease: f.prior.lease })
  f.history.length = 0
  const noLedger = f.audit()
  assert(noLedger.accounts[0].errors.includes('BATCH_ENTRY_COUNT'))
  assert.equal(noLedger.leaseFollowUp.distinctResults, 0)
  assert.equal(noLedger.denominators.reconciledFills, 0)
  f.events.splice(-2, 1)
  Object.assign(f.progress, empty, { revision: 3, plans: [f.a, f.b] })
  const noReceipt = f.audit()
  assert.deepEqual(noReceipt.accounts[0].errors, [])
  assert.deepEqual(noReceipt.accounts[0].gaps, ['UNFINISHED_CLAIM'])
  assert.equal(noReceipt.leaseFollowUp.openClaims, 2)
  assert.equal(noReceipt.leaseFollowUp.withoutMatch, 2)
  assert.equal(noReceipt.leaseFollowUp.distinctResults, 0)
  assert.equal(noReceipt.denominators.committed, 0)
  assert.equal(noReceipt.denominators.committedFollowFills, 0)
})

test('one later scan cannot close multiple expired leases or balance their clock pulses', () => {
  const f = fixture()
  for (const e of f.follow.slice(-2))
    Object.assign(e.payload, { cadenceSeconds: 20, due: e.recorded + 20 })
  const stats = { requests: 1, shared: 0, sharedOk: 0, expired: 0, failed: 0 }
  Object.assign(f.scanned, {
    cadenceSeconds: 20,
    due: start + 224,
    reads: { activity: stats, inventory: stats, books: stats },
  })
  const clock: object[] = []
  const claims = [21, 111, 201].map((offset, i) => {
    const claimed = start + offset
    const pulseId = i + '1111111-1111-4444-8111-111111111111'
    const at = claimed * 1000
    const attempt = i + 1
    clock.push(
      { event: 'clock_start', attempt, at },
      {
        event: 'clock_result',
        attempt,
        at: at + 4000,
        elapsedMs: 4000,
        skipped: 0,
        ok: true,
        status: 204,
        pulseId,
      },
    )
    return {
      revision: 2,
      claimed,
      due: start + 21,
      lease: claimed + 90,
      wake: 'paper-clock',
      pulseId,
      wokenAt: claimed,
      batch: 1,
      ...(i ? { recoveredLease: claimed } : {}),
    }
  })
  clock.push({
    event: 'clock_end',
    at: (start + 206) * 1000,
    attempts: 3,
    missed: 0,
    failures: 0,
    interrupted: false,
  })
  f.events.splice(4, 1, ...claims.map((c, i) => f.event(15 + i, 'CLAIMED', c.claimed - start, c)))
  f.scanned.claim = { ...claims[2] }
  const audit = () => reconcileFollow([f.snapshot, f.last], f.observer, clock)
  const out = audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.deepEqual(out.accounts[0].gaps, ['UNFINISHED_CLAIM'])
  assert.deepEqual(out.leaseFollowUp, {
    openClaims: 2,
    withoutMatch: 0,
    explicit: 1,
    possibleRenewal: 0,
    timingOnly: 1,
    laterScanned: 2,
    laterFailed: 0,
    distinctResults: 1,
  })
  assert.deepEqual(out.clock?.serviceErrors, ['PULSE_SIZE'])
  assert.equal(out.clock?.matched, 3)
  assert.equal(out.clock?.committed, 1)
  assert.equal(out.denominators.committedFollowFills, 2)
  assert.equal(out.denominators.reconciledFills, 0)
  Reflect.deleteProperty(f.scanned.claim, 'recoveredLease')
  assert(audit().clock?.serviceErrors.includes('CLAIM_RECOVERY'))
})

test('stringified result keys cannot close a claim or establish a later result', () => {
  const f = unfinishedLease()
  Object.assign(f.claim, { recoveredLease: f.prior.lease })
  f.scanned.claim = Object.assign({ ...f.claim }, { lease: String(f.claim.lease) })
  const out = f.audit()
  assert(out.accounts[0].gaps.includes('CLAIM_NOT_RECORDED'))
  assert.equal(out.accounts[0].openClaims, 2)
  assert.equal(out.leaseFollowUp.distinctResults, 0)
  assert.equal(out.denominators.reconciledFills, 0)
})

test('an expired claim can precede a failure, a LOST result is not evidence of completed work', () => {
  for (const kind of ['FAILED', 'LOST']) {
    const f = unfinishedLease()
    Object.assign(f.claim, { recoveredLease: f.prior.lease })
    const resultClaim = { ...f.claim }
    const end = f.event(25, kind, 204, {
      claim: resultClaim,
      retryAt: start + 234,
      reason: 'SCAN_DEADLINE',
      traces: [],
    })
    f.events.splice(-2, 1, end)
    Object.assign(f.progress, empty, { revision: 3, plans: [f.a, f.b] })
    f.history.length = 0
    const out = f.audit()
    const failed = Number(kind === 'FAILED')
    assert.deepEqual(out.accounts[0].errors, [])
    assert.equal(out.accounts[0].status, 'INCOMPLETE')
    assert.equal(out.leaseFollowUp.openClaims, 1)
    assert.equal(out.leaseFollowUp.laterFailed, failed)
    assert.equal(out.leaseFollowUp.explicit, failed)
    assert.equal(out.leaseFollowUp.laterScanned, 0)
    assert.equal(out.denominators.failedClaims, failed)
    assert.equal(out.denominators.lostClaims, 1 - failed)
    Reflect.deleteProperty(resultClaim, 'recoveredLease')
    assert(f.audit().accounts[0].errors.includes('CLAIM_RECOVERY'))
  }
})

test('a recovered lease must be an expired positive second repeated verbatim on the result', () => {
  for (const recoveredLease of [null, 0, -1, 1.5, start + 199, start + 201, secret]) {
    const f = unfinishedLease()
    Object.assign(f.claim, { recoveredLease })
    const out = f.audit()
    assert(out.accounts[0].errors.includes('CLAIM_RECOVERY'))
    assert.equal(out.leaseFollowUp.distinctResults, 0)
    assert(!JSON.stringify(out).includes(secret))
  }
  for (const onlyResult of [true, false]) {
    const f = unfinishedLease()
    f.scanned.claim = { ...f.claim }
    Object.assign(onlyResult ? f.scanned.claim : f.claim, { recoveredLease: f.prior.lease })
    assert(f.audit().accounts[0].errors.includes('CLAIM_RECOVERY'))
  }
})

test('pooled claims require the same bounded scheduler and identity on claim and result', () => {
  const wake = {
    wake: 'paper-clock',
    pulseId: '33333333-3333-4333-a333-333333333333',
    wokenAt: start + 199,
    pool: 5,
    batch: 100,
  }
  const f = fixture()
  Object.assign(f.claim, wake)
  Object.assign(f.scanned, { cadenceSeconds: 20, due: start + 224 })
  assert.deepEqual(f.audit().accounts[0].errors, [])
  for (const change of [
    { batch: 101 },
    { pool: 6, batch: 1 },
    { pool: '5' },
    { wake: 'account-get', batch: 1 },
    { wake: 'server', batch: 1 },
    { pulseId: null },
  ]) {
    const bad = fixture()
    Object.assign(bad.claim, wake, change)
    assert(bad.audit().accounts[0].errors.includes('CLAIM_TRIGGER'))
  }
  Object.assign(f.claim, { batch: 1 })
  f.scanned.claim = { ...f.claim }
  Reflect.deleteProperty(f.scanned.claim, 'pool')
  assert(f.audit().accounts[0].errors.includes('CLAIM_TRIGGER'))
})

test('RPC timeout diagnostics admit only observed bounded fields on blocked public sells', () => {
  const f = fixture()
  const plans = [f.a, { ...f.b, warning: true }]
  const detail = { stage: 'BALANCES', node: 'DRPC', elapsedMs: 2701, limitMs: 2700 }
  const check = (inventoryProof: object) => {
    const event = { ...f.trace.events[1], result: 'PLAN_BLOCKED', inventoryProof }
    const trace = {
      ...f.trace,
      status: 'BLOCKED',
      reason: 'INVENTORY_UNOBSERVED',
      checkedAfter: f.b.checked,
      ledgerRows: 0,
      followFills: 0,
      newRows: 1,
      events: [event],
    }
    const scanned = { ...f.scanned, ...empty, plans, entries: 0, traces: [f.blocked, trace] }
    const events = f.events.map((e) => (e.kind === 'SCANNED' ? { ...e, payload: scanned } : e))
    return reconcileFollow(
      [{ ...f.snapshot, history: [], progress: { ...f.progress, ...empty, plans }, events }],
      f.observer,
    )
  }
  const error = { stage: 'BALANCES', node: 'PUBLICNODE', method: 'eth_call', code: -32602 }
  const blocked = { kind: 'UNOBSERVED', reason: 'UNAVAILABLE' }
  const accepted = check({ ...blocked, rpcErrors: [error, { ...error, method: 'eth_getStorageAt' }] })
  assert.deepEqual(accepted.accounts[0].errors, [])
  assert.equal(accepted.plans[1].transport['polygon_rpc_BALANCES_PUBLICNODE_eth_call_-32602'], 1)
  for (const rpcErrors of [
    [],
    null,
    [null],
    [error, error],
    [error, { ...error, stage: 'CODE', method: 'eth_getCode' }],
    [{ ...error, message: secret }],
    [{ ...error, code: 429 }],
    [{ ...error, stage: 'RECEIPT' }],
    [{ ...error, method: secret }],
    [{ ...error, node: 'BOTH' }],
  ]) {
    const out = check({ ...blocked, rpcErrors })
    assert(out.accounts[0].errors.includes('SALE_PROOF'))
    assert(!JSON.stringify(out).includes(secret))
  }
  const proof = { kind: 'UNOBSERVED', reason: 'TIMEOUT' }
  assert(check({ ...proof, rpcErrors: [error] }).accounts[0].errors.includes('SALE_PROOF'))
  assert.deepEqual(check(proof).accounts[0].errors, [])
  const ok = check({ ...proof, timeout: detail })
  assert.deepEqual(ok.accounts[0].errors, [])
  assert.equal(ok.plans[1].transport.polygon_timeout_BALANCES_DRPC, 1)
  assert.equal(ok.plans[1].saleProofs.UNOBSERVED_TIMEOUT, 1)
  for (const change of [
    { stage: secret },
    { node: secret },
    { elapsedMs: -1 },
    { limitMs: 2701 },
    { limitMs: 0 },
    { value: secret },
  ]) {
    const out = check({ ...proof, timeout: { ...detail, ...change } })
    assert(out.accounts[0].errors.includes('SALE_PROOF'))
    assert(!JSON.stringify(out).includes(secret))
  }
  assert(check({ ...proof, timeout: detail, reason: 'BUDGET' }).accounts[0].errors.includes('SALE_PROOF'))
})

function reusedActivity(source = 'SHARED') {
  return {
    activityReuse: { source, checkedAt: start + 203, until: start + 217 },
    sourceStartedAt: start + 203,
    activityReadAt: start + 202,
    activityHttp: null,
    pages: 1,
    carriedRows: 0,
    retryAt: null,
  }
}

test('a complete activity read reused during a pause is not a new rate limit or a retry', () => {
  for (const source of ['SHARED', 'LOCAL', 'BOTH']) {
    const f = fixture()
    Object.assign(f.trace, reusedActivity(source), { startedAt: start + 203 })
    const out = f.audit()
    assert.deepEqual(out.accounts[0].errors, [])
    assert.deepEqual(out.channels[activity].transport, { ['activity_reuse_' + source]: 1 })
    assert.deepEqual(out.plans[1].transport, out.channels[activity].transport)
    assert.deepEqual(out.plans[0].transport, {})
    assert.equal(out.plans[1].latestRetryAt, null)
    assert.equal(out.plans[1].reconciledFills, 2)
  }
})

test('reused pages require a bounded pause and original read evidence from the public feed', () => {
  const page = reusedActivity()
  const r = page.activityReuse
  for (const change of [
    { activityReuse: null },
    { activityReuse: { ...r, source: 'HTTP_429' } },
    { activityReuse: { ...r, source: secret } },
    { activityReuse: { ...r, extra: secret } },
    { activityReuse: { ...r, until: r.checkedAt } },
    {
      activityReuse: { ...r, checkedAt: start + 200 },
      sourceStartedAt: start + 200,
      activityReadAt: start,
    },
    { activityReuse: { ...r, checkedAt: start + 205 }, sourceStartedAt: start + 205 },
    { sourceStartedAt: start + 201 },
    { pages: 2 },
    { carriedRows: 1 },
    { activityReadAt: null },
    { activityReadAt: start + 204 },
    { activityReadAt: r.checkedAt - 15 },
    { activityHttp: 429 },
    { retryAt: r.until },
    { cooldownSource: 'SHARED', cooldownCheckedAt: r.checkedAt, retryAt: r.until },
  ]) {
    const f = fixture()
    Object.assign(f.trace, page, change)
    const out = f.audit()
    assert(out.accounts[0].errors.includes('ACTIVITY_REUSE'))
    assert.equal(out.plans[1].reconciledFills, 0)
    assert(!Object.keys(out.plans[1].transport).some((k) => k.startsWith('activity_reuse_')))
    assert(!JSON.stringify(out).includes(secret))
  }
  const f = fixture()
  Object.assign(f.blocked, page)
  const out = f.audit()
  assert(out.accounts[0].errors.includes('ACTIVITY_REUSE'))
  assert.deepEqual(out.plans[0].transport, {})
})

test('the scheduler may advance a recheck only to a documented shared rate deadline', () => {
  const f = fixture()
  const plans = [f.a, { ...f.b, warning: true }]
  Object.assign(f.claim, {
    wake: 'paper-clock',
    pulseId: '11111111-1111-4444-8111-111111111111',
    wokenAt: start + 199,
    batch: 1,
    due: start + 21,
  })
  for (const event of f.follow.slice(-2))
    Object.assign(event.payload, { cadenceSeconds: 20, due: event.recorded + 20 })
  const trace = {
    ...f.trace,
    checkedAfter: f.b.checked,
    status: 'BLOCKED',
    reason: 'UPSTREAM_COOLDOWN',
    ledgerRows: 0,
    followFills: 0,
    newRows: 0,
    events: [],
    retryAt: start + 209,
    cooldownCheckedAt: start + 203,
    cooldownSource: 'SHARED',
  }
  const scanned = {
    ...f.scanned,
    ...empty,
    plans,
    entries: 0,
    traces: [f.blocked, trace],
    cadenceSeconds: 20,
    due: start + 209,
    cooldownDue: start + 209,
  }
  const events = f.events.map((e) => (e.kind === 'SCANNED' ? { ...e, payload: scanned } : e))
  const snapshot = { ...f.snapshot, history: [], progress: { ...f.progress, ...empty, plans }, events }
  const audit = () => reconcileFollow([snapshot], f.observer)
  assert.deepEqual(audit().accounts[0].errors, [])
  assert.equal(audit().plans[1].transport.cooldown_SHARED, 1)
  // The inherited activity deadline is distinct from the later pause
  // encountered while checking inventory for this account.
  Object.assign(trace, reusedActivity('LOCAL'), { inventoryStartedAt: start + 203, retryAt: start + 209 })
  const later = audit()
  assert.deepEqual(later.accounts[0].errors, [])
  assert.deepEqual(later.plans[1].transport, { activity_reuse_LOCAL: 1, cooldown_SHARED: 1 })
  assert.equal(later.plans[1].latestRetryAt, start + 209)
  Object.assign(trace, { inventoryStartedAt: start + 202 })
  assert(audit().accounts[0].errors.includes('ACTIVITY_REUSE'))
  Object.assign(trace, { inventoryStartedAt: start + 203 })
  scanned.due--
  assert(audit().accounts[0].errors.includes('DUE'))
  scanned.due++
  trace.retryAt++
  assert(audit().accounts[0].errors.includes('DUE'))
  trace.retryAt--
  trace.cooldownSource = 'HTTP_429'
  assert(audit().accounts[0].errors.includes('COOLDOWN_SOURCE'))
  trace.cooldownSource = 'SHARED'
  trace.cooldownCheckedAt = start + 210
  assert(audit().accounts[0].errors.includes('COOLDOWN_SOURCE'))
  trace.cooldownCheckedAt = start + 203
  trace.reason = 'INVENTORY_UNOBSERVED'
  assert(audit().accounts[0].errors.includes('DUE'))
})

test('scheduled scans require paired IDs, bounded batches and the active wallet cadence', () => {
  const pulseId = '11111111-1111-4444-8111-111111111111'
  const stats = { requests: 1, shared: 2, sharedOk: 2, expired: 0, failed: 0 }
  const reads = { activity: stats, inventory: stats, books: stats }
  const first = (start + 199) * 1000
  const clock = [
    { event: 'clock_start', attempt: 1, at: first },
    {
      event: 'clock_result',
      attempt: 1,
      at: first + 5500,
      elapsedMs: 5500,
      skipped: 1,
      ok: true,
      status: 204,
      pulseId,
    },
    { event: 'clock_end', at: first + 5501, missed: 1, failures: 0, attempts: 1, interrupted: false },
  ]
  const f = fixture()
  Object.assign(f.claim, {
    wake: 'paper-clock',
    pulseId,
    wokenAt: start + 199,
    batch: 20,
    due: start + 21,
  })
  for (const event of f.follow.slice(-2))
    Object.assign(event.payload, { cadenceSeconds: 20, due: event.recorded + 20 })
  Object.assign(f.scanned, { cadenceSeconds: 20, due: start + 224, reads })
  const audit = (updates: object[] = []) =>
    reconcileFollow([f.snapshot, f.last, ...updates], f.observer, clock)
  const out = audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.deepEqual(out.clock?.serviceErrors, [])
  assert.equal(out.clock?.matched, 1)
  assert.equal(out.clock?.reads.activity.sharedOk, 2)
  const secondLog = clock.map((l) => ({
    ...l,
    at: l.at + 10000,
    pulseId: '12345678-0000-4000-8000-000000000000',
  }))
  const joined = reconcileFollow([f.snapshot, f.last], f.observer, [...clock, ...secondLog]).clock!
  assert.deepEqual(joined.serviceErrors, [])
  assert.equal(joined.segments, 2)
  assert.equal(joined.attempts, 2)
  assert.equal(joined.missed, 2)
  assert.equal(joined.startGapMs.max, 10000)
  const invalid = (next: object[]) =>
    reconcileFollow([f.snapshot, f.last], f.observer, [...clock, ...next]).clock!.serviceErrors
  assert(invalid(clock).includes('DUPLICATE_ID'))
  assert(invalid(clock).includes('CLOCK_ORDER'))
  assert(invalid(secondLog.slice(0, -1)).includes('CLOCK_INCOMPLETE'))
  assert(
    invalid([...secondLog.slice(0, -1), { ...secondLog.at(-1), attempts: 2 }]).includes('CLOCK_TERMINAL'),
  )
  for (const operation of ['pulse', 'account-get', 'confirm-session'])
    assert(
      audit([{ action: 'REQUEST', operation, at: first }]).clock?.serviceErrors.includes('CLIENT_WAKE'),
    )
  assert.equal(
    audit([{ action: 'REQUEST', operation: 'confirm-session', at: start * 1000 - 1 }]).clock?.visits,
    0,
  )
  Object.assign(f.scanned, { cadenceSeconds: 60 })
  assert(audit().accounts[0].errors.includes('DUE'))
  Object.assign(f.claim, { batch: 21 })
  assert(audit().accounts[0].errors.includes('CLAIM_TRIGGER'))
  Object.assign(f.claim, { batch: 6, wake: 'account-get' })
  assert(audit().accounts[0].errors.includes('CLAIM_TRIGGER'))
  assert(audit().clock?.serviceErrors.includes('NON_SERVICE_WAKE'))
  Object.assign(f.claim, { batch: 1, wake: 'paper-clock', pulseId: secret })
  assert(audit().accounts[0].errors.includes('CLAIM_TRIGGER'))
  assert(!JSON.stringify(audit()).includes(secret))
  Object.assign(f.claim, { pulseId: '22222222-2222-4222-9222-222222222222' })
  assert(audit().clock?.serviceErrors.includes('UNATTRIBUTED_CLAIM'))
  Object.assign(f.scanned, { reads: { activity: { ...stats, sharedOk: 100 } } })
  assert(audit().clock?.serviceErrors.includes('READ_STATS'))
  clock.pop()
  assert(audit().clock?.serviceErrors.includes('CLOCK_INCOMPLETE'))
})

test('settlement diagnostics preserve unresolved and throttled observations without leaking arbitrary fields', () => {
  const f = fixture()
  Object.assign(f.trace, { holdingSettlementReads: { SETTLED: 1, UNRESOLVED: 2 } })
  const read = { status: 'COOLDOWN', http: 429, attempts: 2 }
  Object.assign(f.trace.events[2], { settlementRead: read })
  const good = f.audit()
  assert.deepEqual(good.accounts[0].errors, [])
  const transport = good.plans[1].transport
  assert.equal(transport.event_settlement_COOLDOWN, 1)
  assert.equal(transport.event_settlement_429, 1)
  assert.equal(transport.event_settlement_second, 1)
  assert.equal(transport.holding_settlement_UNRESOLVED, 2)
  for (const edit of [
    { http: 503 },
    { attempts: 3 },
    { status: secret },
    { raw: secret },
    { status: 'SETTLED' },
  ]) {
    Object.assign(f.trace.events[2], { settlementRead: { ...read, ...edit } })
    const out = f.audit()
    assert(out.accounts[0].errors.includes('SETTLEMENT_READ'))
    assert(!JSON.stringify(out).includes(secret))
  }
  Object.assign(f.trace.events[2], { settlementRead: read })
  Object.assign(f.trace, { holdingSettlementReads: { [secret]: 1 } })
  const bad = f.audit()
  assert(bad.accounts[0].errors.includes('HOLDING_SETTLEMENT_READ'))
  assert(!JSON.stringify(bad).includes(secret))
})

test('a final closed position must match a complete public read, exact final event and ledger', () => {
  const f = fixture()
  Object.assign(f.entries[1], { sourceShares: 2e6, sourceBefore: 3e6, eligibleShares: 50e6 })
  const proof = {
    kind: 'CLOSED_POSITION',
    firstAt: start + 7,
    lastAt: start + 9,
    remaining: 1e6,
    sourceShares: 2e6,
    sourceBefore: 3e6,
  }
  const read = {
    startedAt: start + 203,
    finishedAt: start + 204,
    requested: 1,
    candidates: 1,
    matched: 1,
    status: 'COMPLETE',
    http: null,
  }
  Object.assign(f.trace, {
    pages: 1,
    carriedRows: 0,
    inventoryConditions: 1,
    inventoryComplete: true,
    inventoryStartedAt: start + 203,
    closedInventory: read,
  })
  Object.assign(f.trace.events[1], { inventoryProof: proof })
  assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
  for (const item of f.observer[1].rows) {
    if (item.at <= start + 9) continue
    const replacement = trade(item.at - start, 'BUY', '23456')
    if (item.at === start + 15) {
      f.trace.events[2].sourceRef = replacement.sourceRef
      f.entries[2].sourceRef = replacement.sourceRef
      f.entries[2].assetRef = ref(replacement.token)
    }
    Object.assign(item, replacement)
  }
  const good = f.audit()
  assert.deepEqual(good.accounts[0].errors, [])
  assert.equal(good.plans[1].saleProofs.CLOSED_POSITION, 1)
  assert.equal(good.plans[1].transport.closed_COMPLETE, 1)
  Reflect.deleteProperty(f.trace.events[1], 'inventoryProof')
  assert(f.audit().accounts[0].errors.includes('CLOSED_READ'))
  for (const change of [
    { firstAt: proof.lastAt },
    { lastAt: start + 10 },
    { remaining: 0 },
    { remaining: -1 },
    { sourceBefore: 2e6 },
    { sourceShares: 1e6 },
    { message: secret },
  ]) {
    Object.assign(f.trace.events[1], { inventoryProof: { ...proof, ...change } })
    const invalid = f.audit()
    assert(invalid.accounts[0].errors.includes('SALE_PROOF'))
    assert(!JSON.stringify(invalid).includes(secret))
  }
  Object.assign(f.trace.events[1], { inventoryProof: proof })
  for (const change of [
    { http: 429 },
    { status: 'TIMEOUT' },
    { requested: 0 },
    { requested: 2 },
    { candidates: 0 },
    { matched: 0 },
    { finishedAt: start + 200 },
    { status: secret },
    { tag: secret },
  ]) {
    Object.assign(f.trace, { closedInventory: { ...read, ...change } })
    const out = f.audit()
    assert(out.accounts[0].errors.includes('CLOSED_READ'))
    assert(!JSON.stringify(out).includes(secret))
  }
  Reflect.deleteProperty(f.trace, 'closedInventory')
  assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
})

function closedSeries(count = 3, spacing = 2) {
  const f = fixture()
  const sales = Array.from({ length: count }, (_, i) => trade(9 + spacing * i, 'SELL'))
  // Move the entire scan together for long series. Leave the initial plan,
  // due time and source events unchanged, with the last sale at the cutoff.
  const delay = Math.max(0, sales.at(-1)!.at - f.trace.cutoff)
  if (delay) {
    f.claim.claimed += delay
    f.claim.lease += delay
    for (const e of f.events.slice(-3)) e.recorded += delay
    for (const t of f.scanned.traces) {
      t.startedAt += delay
      t.finishedAt += delay
    }
    f.trace.cutoff += delay
    f.trace.checkedAfter += delay
    f.plans[1].checked += delay
    f.trace.discoveredAt += delay
    for (const e of f.trace.events) e.quoteAt += delay
    for (const h of f.history) {
      h.recorded += delay
      for (const r of h.entries) {
        r.at += delay
        r.quoteAt += delay
      }
    }
    f.scanned.due += delay
    f.snapshot.serverAt += delay
    f.last.serverAt += delay
    f.observer[0] = observe(first, [trade(8)], start + 215 + delay)
  }
  const final = {
    kind: 'CLOSED_POSITION',
    firstAt: start - 10,
    lastAt: sales.at(-1)!.at,
    remaining: 100e6 - count * 2e6,
    sourceShares: 2e6,
  }
  const legs = sales.map(({ at, sourceRef }, i) => {
    const laterCount = count - i - 1
    return {
      ...f.trace.events[1],
      result: 'FOLLOW_SELL',
      sourceRef,
      sourceAt: at,
      inventoryProof: {
        ...final,
        sourceBefore: 100e6 - i * 2e6,
        ...(laterCount && { kind: 'CLOSED_SERIES', laterCount, soldLater: laterCount * 2e6 }),
      },
    }
  })
  const entries = legs.map(({ sourceRef, sourceAt, inventoryProof }, i) => ({
    ...f.entries[1],
    sourceRef,
    sourceAt,
    action: '跟随卖出',
    sourceShares: inventoryProof.sourceShares,
    sourceBefore: inventoryProof.sourceBefore,
    eligibleShares: 50e6 - i * 1e6,
    price: 5e5,
    shares: 1e6,
    amount: 5e5,
    basis: 5e5,
    gain: 0,
    cashAfter: 975e6 + (i + 1) * 5e5,
    remaining: 50e6 - (i + 1) * 1e6,
  }))
  const read = {
    startedAt: f.trace.discoveredAt,
    finishedAt: f.trace.finishedAt,
    requested: 1,
    candidates: 1,
    matched: 1,
    status: 'COMPLETE',
    http: null,
  }
  Object.assign(f.trace, {
    pages: 1,
    carriedRows: 0,
    inventoryConditions: 1,
    inventoryComplete: true,
    inventoryStartedAt: f.trace.discoveredAt,
    closedInventory: read,
    events: [f.trace.events[0], ...legs],
    newRows: count + 1,
    followFills: count + 1,
    ledgerRows: count + 1,
  })
  const balance = { cash: 975e6 + count * 5e5, realized: 0, cost: 25e6 - count * 5e5 }
  Object.assign(f.scanned, balance, { entries: count + 1 })
  Object.assign(f.progress, balance)
  Object.assign(f.history[1], { entries })
  f.observer[1] = observe(
    second,
    [trade(205 + delay, 'SELL'), ...sales.slice().reverse(), trade(7)],
    start + 215 + delay,
  )
  return { ...f, legs, sales, sold: entries, read }
}

test('one closed token can prove each earlier reduction and its actual ledger denominator', () => {
  for (const n of [2, 3, 12]) {
    const f = closedSeries(n)
    const out = f.audit()
    assert.deepEqual(out.accounts[0].errors, [])
    assert.equal(out.accounts[0].status, 'CONSISTENT')
    assert.equal(out.plans[1].reconciledFills, n + 1)
    assert.deepEqual(out.channels[activity].saleProofs, { CLOSED_SERIES: n - 1, CLOSED_POSITION: 1 })
    assert.equal(out.plans[1].transport.closed_COMPLETE, 1)
    assert(!JSON.stringify(out).includes(f.sales[0].transaction))
  }
  const f = closedSeries()
  f.sold[0].sourceBefore--
  assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
  assert.equal(closedSeries(2, 300).audit().accounts[0].status, 'CONSISTENT')
  assert.deepEqual(closedSeries(2, 301).audit().accounts[0].errors, ['SALE_PROOF'])
})

test('series proofs reject altered share sums, windows and missing terminal proofs', () => {
  for (const edit of [
    { laterCount: 0 },
    { laterCount: 1 },
    { laterCount: 12 },
    { soldLater: 4e6 - 1, sourceBefore: 100e6 - 1 },
    { soldLater: 4e6 + 0.5 },
    { sourceShares: 2e6 + 1 },
    { sourceBefore: 100e6 - 1 },
    { sourceBefore: Number.MAX_SAFE_INTEGER + 1 },
    { remaining: -1 },
    { firstAt: start + 9 },
    { lastAt: start + 9 },
    { lastAt: start + 310 },
    { tag: secret },
  ]) {
    const f = closedSeries()
    Object.assign(f.legs[0].inventoryProof, edit)
    const bad = f.audit()
    assert(bad.accounts[0].errors.includes('SALE_PROOF'))
    assert(!JSON.stringify(bad).includes(secret))
  }
  for (const edit of [
    { pages: 2 },
    { carriedRows: 1 },
    { truncated: true },
    { checkedBefore: start + 9 },
    { cutoff: start + 12 },
    { cutoff: start + 204 },
  ]) {
    const f = closedSeries()
    Object.assign(f.trace, edit)
    assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
  }
  for (const i of [1, 2]) {
    const f = closedSeries()
    f.legs[i].inventoryProof.firstAt--
    assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
    Reflect.deleteProperty(f.legs[i], 'inventoryProof')
    assert(f.audit().accounts[0].errors.includes('SALE_PROOF'))
  }
  const f = closedSeries()
  f.read.matched++
  assert(f.audit().accounts[0].errors.includes('CLOSED_READ'))
  assert(closedSeries(13).audit().accounts[0].errors.includes('SALE_PROOF'))
})

test('an independent observation must match all later sales of this token in the same wallet', () => {
  for (const change of [
    'absent',
    'last',
    'wallet',
    'market',
    'token',
    'buy',
    'same-transaction',
    'same-second',
    'later-buy',
    'trace-order',
  ]) {
    const f = closedSeries()
    const [firstSale, middle, last] = f.sales
    const rows = [last, middle, firstSale, trade(7)]
    if (change === 'absent') rows.splice(1, 1)
    if (change === 'last') rows.shift()
    if (change === 'wallet') f.observer[0] = observe(first, rows.splice(0))
    if (change === 'market') middle.condition = '0x' + 'e'.repeat(64)
    if (change === 'token') middle.token = '56789'
    if (change === 'buy') middle.side = 'BUY'
    if (change === 'same-transaction') middle.transaction = firstSale.transaction
    if (change === 'same-second') middle.at = firstSale.at
    if (change === 'later-buy') rows.unshift(trade(15))
    // Keep each revised independent row self-consistent. A broken digest
    // would merely disqualify the entire observation as incomplete.
    const { transaction, token, side, at, size, price } = middle
    middle.sourceRef = ref([transaction, token, side, at, size, price].join('/'))
    f.legs[1].sourceRef = f.sold[1].sourceRef = middle.sourceRef
    f.legs[1].sourceAt = f.sold[1].sourceAt = middle.at
    if (change === 'trace-order') f.trace.events.splice(2, 2, f.legs[2], f.legs[1])
    f.observer[1] = observe(second, rows)
    const out = f.audit()
    assert.equal(out.plans[1].observation.complete, true, change)
    assert(out.accounts[0].errors.includes('SALE_PROOF'), change)
    assert.equal(out.plans[1].reconciledFills, 0)
  }
})

test('an early observation cannot disprove a future leg, a blocked sequence does not book a sale', () => {
  const early = closedSeries()
  early.observer[1] = observe(second, [early.sales[0], trade(7)], start + 10)
  const pending = early.audit()
  assert.deepEqual(pending.accounts[0].errors, [])
  assert(pending.accounts[0].gaps.includes('UNOBSERVED_SERIES'))
  assert.equal(pending.plans[1].reconciledFills, 0)
  const f = closedSeries()
  const plans = [f.a, { ...f.b, warning: true }]
  for (const e of f.trace.events) e.result = 'PLAN_BLOCKED'
  for (const e of f.legs.slice(1)) Reflect.deleteProperty(e, 'inventoryProof')
  Object.assign(f.trace, {
    status: 'BLOCKED',
    reason: 'INVENTORY_UNOBSERVED',
    checkedAfter: f.b.checked,
    ledgerRows: 0,
    followFills: 0,
  })
  Object.assign(f.scanned, empty, { plans, entries: 0 })
  Object.assign(f.progress, empty, { plans })
  f.history.length = 0
  const out = f.audit()
  assert.deepEqual(out.accounts[0].errors, [])
  assert.equal(out.plans[1].saleProofs.CLOSED_SERIES, 1)
  assert.equal(out.plans[1].blockedAttempts, 4)
  assert.equal(out.plans[1].reconciledFills, 0)
})

test('Polygon proof summaries must match the sale, admitted block and two witnesses', () => {
  const f = fixture()
  Object.assign(f.entries[1], { sourceShares: 2e6, sourceBefore: 3e6, eligibleShares: 50e6 })
  const proof = {
    kind: 'POLYGON',
    issuer: 'ctf',
    block: 3,
    blockAt: start + 9,
    txIndex: 0,
    orderIndex: 2,
    finalized: 4,
    observedAt: start + 203,
    witnesses: 2,
    sourceBefore: 3e6,
    sourceShares: 2e6,
    blockAfter: 1e6,
    digest: ref('review'),
  }
  Object.assign(f.trace.events[1], { inventoryProof: proof })
  assert.deepEqual(f.audit().accounts[0].errors, [])
  assert.equal(f.audit().plans[1].saleProofs.POLYGON, 1)
  for (const change of [
    { issuer: 'other' },
    { block: 0 },
    { blockAt: start + 8 },
    { witnesses: 1 },
    { finalized: 3 },
    { observedAt: start + 205 },
    { sourceShares: 1e6 },
    { sourceBefore: 2e6 },
    { blockAfter: -1 },
    { digest: secret },
    { note: secret },
    { kind: 'UNOBSERVED' },
    { kind: 'SETTLED' },
  ]) {
    Object.assign(f.trace.events[1], { inventoryProof: { ...proof, ...change } })
    const out = f.audit()
    assert(out.accounts[0].errors.includes('SALE_PROOF'))
    assert(!JSON.stringify(out).includes(secret))
    assert.equal(out.channels[activity].reconciledFills, 0)
  }
})

test('120-second overlap admits late arrivals, blocked cutoffs never advance coverage, stop excludes later rows', () => {
  for (const blocked of [false, true]) {
    const f = fixture()
    const claim = { revision: 3, due: start + 264, claimed: start + 265, lease: start + 355 }
    const times = { startedAt: start + 265, finishedAt: start + 266 }
    const checked = blocked ? start + 202 : start + 265
    const plans = [f.plans[0], { ...f.plans[1], checked, warning: blocked }]
    const late = [trade(82), trade(202), trade(203), trade(265)]
    const trace = {
      ...f.trace,
      ...times,
      status: blocked ? 'BLOCKED' : 'SCANNED',
      reason: blocked ? 'MISSING_BOOK' : null,
      checkedBefore: start + 202,
      checkedAfter: checked,
      cutoff: start + 265,
      coverageStart: start + 82,
      discoveredAt: start + 266,
      newRows: late.length,
      ledgerRows: 0,
      followFills: 0,
      events: late.map((r) => ({
        sourceRef: r.sourceRef,
        sourceAt: r.at,
        side: r.side,
        book: blocked ? 'MISSING' : 'READY',
        result: blocked ? 'PLAN_BLOCKED' : 'NO_LEDGER',
        quoteAt: blocked ? null : start + 265,
      })),
    }
    const receipt = {
      ...f.scanned,
      claim,
      plans,
      revision: 4,
      due: start + 326,
      entries: 0,
      traces: [{ ...f.blocked, ...times }, trace],
    }
    const events = [
      ...f.events.slice(0, -1),
      f.event(40, 'CLAIMED', 265, claim),
      f.event(45, 'SCANNED', 266, receipt),
      f.event(50, 'STOPPED', 270),
    ]
    const snapshot = {
      ...f.snapshot,
      serverAt: start + 272,
      progress: { ...f.progress, plans, revision: 5 },
      events,
      more: false,
    }
    const rows = [
      ...late,
      trade(271),
      trade(270),
      trade(266),
      trade(145),
      trade(144),
      trade(15),
      trade(9, 'SELL'),
      trade(7),
    ]
    const observer = [
      f.observer[0],
      observe(
        second,
        rows.sort((a, b) => b.at - a.at),
        start + 272,
      ),
    ]
    const out = reconcileFollow([snapshot], observer)
    const p = out.plans[1]
    assert.deepEqual(out.accounts[0].errors, [])
    assert.equal(p.confirmedThrough, checked)
    assert.equal(p.lastCutoff, start + 265)
    assert.equal(p.lateKnownRows, blocked ? 0 : 2)
    assert.equal(p.observation.tail, blocked ? 4 : 2)
    assert.equal(p.observation.afterStop, 1)
    if (!blocked) {
      assert.equal(p.observation.comparison?.lookback, 1)
      assert.equal(p.observation.comparison?.notSeen, 1)
      assert.equal(p.events[3].delaySeconds, 184)
    }
    trace.events[0].sourceAt--
    assert(reconcileFollow([snapshot], observer).accounts[0].errors.includes('SOURCE_TIME'))
  }
  const f = fixture()
  f.events.pop()
  const out = f.audit()
  assert.equal(out.plans[1].end, null)
  assert.equal(out.plans[1].observation.tail, null)
  assert.equal(out.plans[1].observation.complete, false)
  assert.equal(out.plans[1].observation.comparison?.notSeen, 0)
})

test('new sale receipts validate the pre-sale position, public size and exact partial-fill boundary', () => {
  const details = { sourceShares: 2e6, sourceBefore: 3e6, eligibleShares: 50e6 }
  for (const inventoryConditions of [null, 0, 1, 20]) {
    const f = fixture()
    Object.assign(f.trace, { inventoryConditions })
    assert(f.audit().accounts[0].errors.includes('SALE_FIELDS'))
    Object.assign(f.entries[1], details)
    const report = f.audit()
    assert.equal(report.accounts[0].status, 'CONSISTENT')
    assert.equal(report.channels[activity].reconciledFills, 2)
    assert(!/sourceShares|sourceBefore|eligibleShares/.test(JSON.stringify(report)))
    f.observer[1].complete = false
    assert(f.audit().accounts[0].gaps.includes('UNOBSERVED_SALE'))
  }
  for (const [change, code] of [
    [{ sourceBefore: undefined }, 'SALE_FIELDS'],
    [{ sourceBefore: 0 }, 'SALE_FIELDS'],
    [{ sourceShares: 0 }, 'SALE_FIELDS'],
    [{ eligibleShares: 0 }, 'SALE_FIELDS'],
    [{ eligibleShares: 50e6 + 1 }, 'SALE_ELIGIBILITY'],
    [{ sourceBefore: 1999999 }, 'SALE_ELIGIBILITY'],
    [{ eligibleShares: 5.1 }, 'SALE_FIELDS'],
    [{ sourceShares: 2000001 }, 'SALE_SOURCE_SIZE'],
    [{ sourceBefore: 4e6 }, 'SALE_SIZE'],
    [{ sourceBefore: 4e6 + 1 }, 'SALE_SIZE'],
  ] as const) {
    const f = fixture()
    Object.assign(f.trace, { inventoryConditions: 1 })
    Object.assign(f.entries[1], details, change)
    const out = f.audit()
    assert(out.accounts[0].errors.includes(code), code)
    assert.equal(out.channels[activity].reconciledFills, 0)
  }
  for (const inventoryConditions of [-1, 21, 2.5, '1']) {
    const f = fixture()
    Object.assign(f.trace, { inventoryConditions })
    assert(f.audit().accounts[0].errors.includes('INVENTORY_CONDITIONS'))
  }
})

test('a full sell uses integer floor and only older sales with no detail fields use legacy accounting', () => {
  const f = fixture()
  assert.equal(f.audit().accounts[0].status, 'CONSISTENT')
  Object.assign(f.entries[1], { sourceShares: 2e6 })
  assert(f.audit().accounts[0].errors.includes('SALE_FIELDS'))
  Object.assign(f.trace, { inventoryConditions: 2 })
  f.trace.events[1].result = 'FOLLOW_SELL'
  Object.assign(f.entries[1], { action: '跟随卖出', sourceBefore: 3e6, eligibleShares: 37500001 })
  assert.equal(f.audit().accounts[0].status, 'CONSISTENT')
  for (const eligibleShares of [37500002, 37499999]) {
    Object.assign(f.entries[1], { eligibleShares })
    assert(f.audit().accounts[0].errors.includes('SALE_SIZE'))
  }
})
