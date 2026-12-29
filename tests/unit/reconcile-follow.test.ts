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

function trade(offset: number, side = 'BUY') {
  const transaction = '0x' + offset.toString(16).padStart(64, '0')
  const at = start + offset
  const token = '12345'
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
function observe(address: string, rows: ReturnType<typeof trade>[]) {
  const from = start - 1,
    through = start + 215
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
    attemptOnly: 0,
    notSeen: 1,
    lookback: 1,
    unknown: 0,
    traceOnly: 0,
    unmatched: [trade(30).sourceRef],
  })
  assert.equal(out.channels[activity].newRows, 3)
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
    f.event(21, 'LOST', 252, { claim: next, retryAt: start + 282, reason: 'LEASE_LOST', traces: [] }),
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
