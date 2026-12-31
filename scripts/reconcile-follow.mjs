// Offline audit of follow-cohort.mjs and observe-follow.ts exports. No credentials,
// remote calls, clock, account store or application code are used. All times are
// server/observer epoch seconds. Quantities in the internal ledger are millionths.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { leaseFollowUp, reconcileClock } from './reconcile-clock.mjs'

const orders = 'orders-v1',
  activity = 'public-activity-v1'
const channels = [orders, activity]
const size = 100
const capital = 1_000_000_000n
const micro = 1_000_000n
const natural = (v) => Number.isSafeInteger(v) && v >= 0
const second = (v) => natural(v) && v > 0 && v < 253402300800
const wallet = (v) => typeof v === 'string' && /^0x[0-9a-f]{40}$/.test(v) && !/^0x0{40}$/.test(v)
const ref = (v) => typeof v === 'string' && /^sha256:[a-zA-Z0-9+/]{43}=$/.test(v)
const hash = (v) => 'sha256:' + createHash('sha256').update(v).digest('base64')
const digest = (v) => createHash('sha256').update(v).digest('hex')
const sum = (list, fn) => list.reduce((s, x) => s + fn(x), 0)
const count = (list, fn) => list.filter(fn).length
const byId = (m) => [...m.values()].sort((a, b) => a.id - b.id)
const add = (group, key, n = 1) => {
  group[key] = (group[key] ?? 0) + n
}
const codes = new Set(
  'ORDERS_PENDING ORDERS_STALE ORDERS_INVALID ORDERS_INCOMPLETE ORDERS_BEHIND ORDERS_GAP SIGNALS_PENDING BUSY UPSTREAM_COOLDOWN READ_QUEUE_FULL READ_TIMEOUT LOCAL_RATE_LIMIT BAD_POLYMARKET_RESPONSE POLYMARKET_TOO_LARGE POLYMARKET_UNAVAILABLE DENSE CLOCK AMBIGUOUS UNKNOWN_ASSET INCOMPLETE_INVENTORY INVENTORY_UNOBSERVED INVENTORY INCOMPLETE SCAN_DEADLINE LEASE_LOST BOOK_LEVEL SOURCE_ERROR SCAN_ERROR MISSING_BOOK UNBALANCED FULL SIGNAL_OR_ACCOUNT_CHANGED NO_QUOTE TEST_DISABLED TIMEOUT NETWORK PAGE_LIMIT REQUEST_LIMIT TIME_LIMIT WRONG_ORDER CURSOR_CYCLE INVALID_JSON INVALID_CONDITION INVALID_TOKEN INVALID_PRICE OUTSIDE_WINDOW WRONG_WALLET INVALID_AMOUNT'.split(
    ' ',
  ),
)
function code(v) {
  if (codes.has(v) || (typeof v === 'string' && /^(STOPPED_)?HTTP_[1-5]\d\d$/.test(v))) return v
  return 'UNKNOWN'
}
const outcomes = new Map([
  ['跟随买入', 'FOLLOW_BUY'],
  ['跟随卖出', 'FOLLOW_SELL'],
  ['跟随卖出 · 部分成交', 'PARTIAL_SELL'],
  ['未成交 · 无买盘', 'NO_BID'],
  ['跳过 · 无可成交卖盘', 'NO_ASK'],
  ['跳过 · 市场标识不完整', 'MISSING_MARKET'],
  ['跳过 · 市场标识不一致', 'MARKET_CONFLICT'],
  ['跳过 · 已执行平仓或风控', 'ALREADY_CLOSED'],
  ['跳过 · 原持仓无法核实', 'UNVERIFIED_INVENTORY'],
  ['跳过 · 低于模拟精度', 'BELOW_PRECISION'],
  ['跳过 · 卖出时尚无跟单持仓', 'NO_ELIGIBLE_SHARES'],
  ['跳过 · 已观察到后续同步卖出', 'LATER_SALE'],
  ['跳过 · 市场投入上限', 'MARKET_LIMIT'],
  ['跳过 · 余额不足', 'INSUFFICIENT_CASH'],
  ['结算', 'SETTLEMENT'],
])
const fills = new Set(['FOLLOW_BUY', 'FOLLOW_SELL', 'PARTIAL_SELL'])
const saleFields = ['sourceShares', 'sourceBefore', 'eligibleShares']
const hasSaleDetails = (row) => saleFields.some((key) => Object.hasOwn(row, key))
const buyActions = new Set(['FOLLOW_BUY', 'NO_ASK', 'LATER_SALE', 'MARKET_LIMIT', 'INSUFFICIENT_CASH'])
const saleActions = new Set([
  'FOLLOW_SELL',
  'PARTIAL_SELL',
  'NO_BID',
  'NO_ELIGIBLE_SHARES',
  'UNVERIFIED_INVENTORY',
  'BELOW_PRECISION',
])
const sampleGaps = new Set(['TRUNCATED_TRACE', 'UNSAMPLED_LEDGER', 'UNIDENTIFIED_EVENT'])
// A blocked attempt can be retried. Legacy NO_LEDGER gives no evidence of
// which rule fired. Neither is a known decision or a ledger-backed skip.
const silent = new Set([
  'PLAN_PAUSED',
  'BEFORE_PLAN',
  'SETTLED',
  'ASSET_ALREADY_HANDLED',
  'SYNC_DISABLED',
  'SALE_WITHOUT_HOLDING',
  'FIXED_GROUP',
  'ZERO_DESIRED',
])
// A string or array in a result must not close a numeric claim by coercion.
const claimKey = (c) => JSON.stringify([c.revision, c.claimed, c.due, c.lease])
function validRecovery(c) {
  return (
    !Object.hasOwn(c, 'recoveredLease') ||
    (second(c.recoveredLease) && second(c.claimed) && c.recoveredLease <= c.claimed)
  )
}
const wakeFields = ['wake', 'wokenAt', 'batch', 'pulseId', 'pool']
const uuid = (v) =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)
function validWake(claim) {
  if (!wakeFields.some((k) => Object.hasOwn(claim, k))) return true
  const current = Object.hasOwn(claim, 'pulseId')
  if (current && (!uuid(claim.pulseId) || claim.due > claim.wokenAt)) return false
  const pooled = Object.hasOwn(claim, 'pool')
  if (pooled && (!current || claim.wake !== 'paper-clock' || claim.pool !== 5)) return false
  return (
    ['paper-clock', 'account-get', 'server'].includes(claim.wake) &&
    second(claim.wokenAt) &&
    claim.wokenAt <= claim.claimed &&
    natural(claim.batch) &&
    claim.batch >= 1 &&
    claim.batch <= (pooled ? 100 : current && claim.wake !== 'account-get' ? 20 : 5)
  )
}
const check = (v) => {
  if (!v) throw Error('INVALID_EXPORT')
}

// Offline receipts can identify a JSON-RPC error, not infer a provider's
// reason from a numeric code. Never export arbitrary methods or messages.
const rpcStages = new Map([
  ['RECEIPT', ['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt']],
  ['RECHECK', ['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt']],
  ['BALANCES', ['eth_getBlockByNumber', 'eth_call', 'eth_getStorageAt']],
  ['CODE', ['eth_getBlockByNumber', 'eth_getLogs', 'eth_getCode']],
])
function validRpcErrors(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 6) return false
  const seen = new Set()
  for (const r of rows) {
    if (
      !r ||
      Object.keys(r).sort().join(' ') !== 'code method node stage' ||
      r.stage !== rows[0].stage ||
      !rpcStages.get(r.stage)?.includes(r.method) ||
      !['DRPC', 'PUBLICNODE'].includes(r.node) ||
      r.code !== -32602
    )
      return false
    seen.add(r.node + '/' + r.method)
  }
  return seen.size === rows.length
}

const settlementStatuses = new Set([
  'SETTLED',
  'UNRESOLVED',
  'NOT_RETURNED',
  'UNAVAILABLE',
  'INVALID',
  'TIMEOUT',
  'COOLDOWN',
  'BUSY',
])
function validSettlementRead(r, event) {
  if (
    !r ||
    Object.keys(r).sort().join(' ') !== 'attempts http status' ||
    !settlementStatuses.has(r.status) ||
    ![1, 2].includes(r.attempts) ||
    event.book === 'NOT_CHECKED' ||
    (event.book === 'SETTLED' && r.status !== 'SETTLED')
  )
    return false
  if (r.http === null) return true
  return r.status === 'COOLDOWN'
    ? r.http === 429
    : r.status === 'UNAVAILABLE' && natural(r.http) && r.http >= 300 && r.http < 600 && r.http !== 429
}

// The earlier read can predate this account's claim. Only an already
// complete first page is reusable. A later inventory check can still pause
// independently and its deadline must not be inferred from the reuse.
function validActivityReuse(t) {
  const r = t.activityReuse
  const paused = Object.hasOwn(t, 'cooldownSource') || t.retryAt != null
  return (
    r &&
    Object.keys(r).sort().join(' ') === 'checkedAt source until' &&
    ['LOCAL', 'SHARED', 'BOTH'].includes(r.source) &&
    t.feed === 'wallet-activity' &&
    t.pages === 1 &&
    t.carriedRows === 0 &&
    t.activityHttp == null &&
    second(r.checkedAt) &&
    second(r.until) &&
    r.until > r.checkedAt &&
    second(t.startedAt) &&
    second(t.finishedAt) &&
    r.checkedAt >= t.startedAt &&
    r.checkedAt <= t.finishedAt &&
    t.sourceStartedAt === r.checkedAt &&
    second(t.activityReadAt) &&
    t.activityReadAt <= r.checkedAt &&
    r.checkedAt - t.activityReadAt < 15 &&
    (!paused ||
      (second(t.inventoryStartedAt) &&
        t.inventoryStartedAt >= r.checkedAt &&
        t.inventoryStartedAt <= t.finishedAt &&
        (!Object.hasOwn(t, 'cooldownCheckedAt') || t.cooldownCheckedAt >= t.inventoryStartedAt)))
  )
}

// Validate the server's proof summary against source time, independently
// exported quantity and the exact ledger row. The offline report does not
// promote a proof digest into independent RPC or order-tape verification.
function validClosedRead(t) {
  const r = t.closedInventory
  const matched = count(t.events, (e) => e.inventoryProof?.kind === 'CLOSED_POSITION')
  return (
    r &&
    Object.keys(r).sort().join(' ') === 'candidates finishedAt http matched requested startedAt status' &&
    t.feed === 'wallet-activity' &&
    t.inventoryComplete === true &&
    t.pages === 1 &&
    t.carriedRows === 0 &&
    natural(t.inventoryConditions) &&
    t.inventoryConditions > 0 &&
    t.inventoryConditions <= 20 &&
    second(t.inventoryStartedAt) &&
    second(r.startedAt) &&
    second(r.finishedAt) &&
    r.startedAt >= t.inventoryStartedAt &&
    r.startedAt <= r.finishedAt &&
    r.finishedAt <= t.finishedAt &&
    natural(r.requested) &&
    r.requested >= 1 &&
    r.requested <= t.newRows &&
    natural(r.matched) &&
    natural(r.candidates) &&
    r.matched <= r.candidates &&
    r.candidates <= r.requested &&
    (r.http !== 429 || r.status === 'COOLDOWN') &&
    (t.truncated ||
      t.events.length !== t.newRows ||
      r.requested <= count(t.events, (e) => e.side === 'SELL')) &&
    r.matched >= matched &&
    (t.status !== 'SCANNED' || t.truncated || t.events.length !== t.newRows || r.matched === matched) &&
    (r.http === null || (natural(r.http) && r.http >= 300 && r.http <= 599)) &&
    (r.status === 'COMPLETE'
      ? r.http === null
      : ['INCOMPLETE', 'INVALID', 'COOLDOWN', 'TIMEOUT', 'UNAVAILABLE'].includes(r.status) &&
        r.matched === 0)
  )
}

// A CLOSED read counts matched tokens, not sales. Earlier reductions must
// all lead to the same final observed position in this account's own scan.
function validSeries(proof, event, t, row, observer, gaps) {
  if (
    Object.keys(proof).sort().join(' ') !==
      'firstAt kind lastAt laterCount remaining soldLater sourceBefore sourceShares' ||
    !validClosedRead(t) ||
    t.closedInventory.status !== 'COMPLETE' ||
    !t.closedInventory.matched ||
    t.truncated !== false ||
    t.events.length !== t.newRows ||
    t.events.length > 100 ||
    t.events.some((e) => !ref(e.sourceRef)) ||
    !['SCANNED', 'BLOCKED', 'ABORTED'].includes(t.status) ||
    (t.status === 'SCANNED' && !['EMPTY', 'READY'].includes(event.book)) ||
    !second(t.checkedBefore) ||
    !second(t.cutoff) ||
    !second(event.sourceAt) ||
    !second(proof.firstAt) ||
    !second(proof.lastAt) ||
    event.sourceAt <= Math.max(t.checkedBefore, proof.firstAt) ||
    event.sourceAt >= proof.lastAt ||
    proof.lastAt > t.cutoff ||
    t.cutoff > t.closedInventory.startedAt ||
    proof.lastAt - event.sourceAt > 300 ||
    !natural(proof.laterCount) ||
    !proof.laterCount ||
    proof.laterCount > Math.min(11, proof.lastAt - event.sourceAt) ||
    !natural(proof.remaining) ||
    !natural(proof.soldLater) ||
    proof.soldLater < proof.laterCount ||
    !natural(proof.sourceShares) ||
    !proof.sourceShares ||
    !natural(proof.sourceBefore) ||
    BigInt(proof.sourceBefore) !==
      BigInt(proof.remaining) + BigInt(proof.soldLater) + BigInt(proof.sourceShares) ||
    (row &&
      fills.has(outcomes.get(row.action)) &&
      (row.sourceBefore !== proof.sourceBefore || row.sourceShares !== proof.sourceShares))
  )
    return false

  // An observer that ran before this scan cannot disprove a later sale.
  // Preserve the gap and withhold reconciliation until it has full coverage.
  const info = observer?.info
  if (!info?.complete || info.from >= event.sourceAt || info.through < t.cutoff) {
    gaps.add('UNOBSERVED_SERIES')
    return true
  }
  const current = observer.refs.get(event.sourceRef)
  if (
    info.address !== t.address ||
    !current ||
    current.side !== 'SELL' ||
    current.at !== event.sourceAt ||
    current.shortCondition ||
    /^0x0+$/.test(current.condition) ||
    current.size !== proof.sourceShares
  )
    return false
  const transactions = new Set()
  let previous = event.sourceAt - 1,
    index = -1,
    sold = 0n
  // The validated observer packet is newest first. Include equal seconds
  // and rows after lastAt through the cutoff so a collision cannot hide.
  for (let i = observer.packet.rows.length - 1; i >= 0; i--) {
    const r = observer.packet.rows[i]
    if (r.token !== current.token || r.at < event.sourceAt || r.at > t.cutoff) continue
    const next = t.events.findIndex((e) => e.sourceRef === r.sourceRef)
    if (
      r.condition !== current.condition ||
      r.side !== 'SELL' ||
      r.at <= previous ||
      r.at > proof.lastAt ||
      /^0x0+$/.test(r.transaction) ||
      transactions.has(r.transaction) ||
      next <= index ||
      t.events[next].sourceAt !== r.at ||
      t.events[next].side !== 'SELL'
    )
      return false
    previous = r.at
    index = next
    transactions.add(r.transaction)
    if (r.sourceRef === event.sourceRef) continue
    sold += BigInt(r.size)
    const p = t.events[next].inventoryProof
    // A preceding blocked calculation can stop before emitting later
    // proofs. The independent events themselves must still match.
    if (!p && t.status !== 'SCANNED') continue
    if (
      p?.kind !== (r.at === proof.lastAt ? 'CLOSED_POSITION' : 'CLOSED_SERIES') ||
      p.firstAt !== proof.firstAt ||
      p.lastAt !== proof.lastAt ||
      p.remaining !== proof.remaining ||
      p.sourceShares !== r.size
    )
      return false
  }
  return (
    previous === proof.lastAt &&
    transactions.size === proof.laterCount + 1 &&
    sold === BigInt(proof.soldLater)
  )
}

function validProof(proof, event, t, claim, row, observer, gaps) {
  const observed = observer?.refs.get(event.sourceRef)
  if (!proof || event.side !== 'SELL' || t.feed !== 'wallet-activity') return false
  const keys = (fields) => Object.keys(proof).sort().join(' ') === fields
  if (proof.kind === 'UNOBSERVED')
    return (
      (keys('kind reason') ||
        (keys('kind reason rpcErrors') &&
          proof.reason === 'UNAVAILABLE' &&
          validRpcErrors(proof.rpcErrors)) ||
        (keys('kind reason timeout') &&
          proof.reason === 'TIMEOUT' &&
          proof.timeout &&
          Object.keys(proof.timeout).sort().join(' ') === 'elapsedMs limitMs node stage' &&
          ['RECEIPT', 'BALANCES', 'CODE', 'RECHECK'].includes(proof.timeout.stage) &&
          ['DRPC', 'PUBLICNODE', 'BOTH'].includes(proof.timeout.node) &&
          natural(proof.timeout.elapsedMs) &&
          natural(proof.timeout.limitMs) &&
          proof.timeout.limitMs >= 1 &&
          proof.timeout.limitMs <= 2700)) &&
      ['BUDGET', 'COOLDOWN', 'TIMEOUT', 'UNFINALIZED', 'INVALID', 'UNAVAILABLE', 'NO_BOOK'].includes(
        proof.reason,
      ) &&
      t.status !== 'SCANNED' &&
      !row
    )
  if (proof.kind === 'SETTLED')
    return (
      keys('kind payout') &&
      natural(proof.payout) &&
      proof.payout <= 1e6 &&
      event.book === 'SETTLED' &&
      event.quoteAt >= event.sourceAt &&
      !row
    )
  if (proof.kind === 'CLOSED_SERIES') return validSeries(proof, event, t, row, observer, gaps)
  if (proof.kind === 'CLOSED_POSITION') {
    if (
      !keys('firstAt kind lastAt remaining sourceBefore sourceShares') ||
      !t.closedInventory?.matched ||
      (t.status === 'SCANNED' && !['EMPTY', 'READY'].includes(event.book)) ||
      t.closedInventory.status !== 'COMPLETE' ||
      !second(proof.firstAt) ||
      !second(proof.lastAt) ||
      proof.firstAt >= proof.lastAt ||
      proof.lastAt !== event.sourceAt ||
      proof.lastAt > t.closedInventory.startedAt ||
      !natural(proof.remaining) ||
      !natural(proof.sourceShares) ||
      !proof.sourceShares ||
      !natural(proof.sourceBefore) ||
      proof.remaining + proof.sourceShares !== proof.sourceBefore ||
      (row &&
        fills.has(outcomes.get(row.action)) &&
        (row.sourceBefore !== proof.sourceBefore || row.sourceShares !== proof.sourceShares))
    )
      return false
    if (observed) {
      if (
        observed.shortCondition ||
        observed.size !== proof.sourceShares ||
        observed.side !== 'SELL' ||
        observed.at !== proof.lastAt
      )
        return false
      for (const later of observer.refs.values())
        if (
          later.token === observed.token &&
          later.sourceRef !== event.sourceRef &&
          later.at >= observed.at &&
          later.at <= t.cutoff
        )
          return false
    }
    return true
  }
  return (
    proof.kind === 'POLYGON' &&
    keys(
      'block blockAfter blockAt digest finalized issuer kind observedAt orderIndex sourceBefore sourceShares txIndex witnesses',
    ) &&
    ['ctf', 'manager'].includes(proof.issuer) &&
    second(proof.block) &&
    proof.blockAt === event.sourceAt &&
    natural(proof.txIndex) &&
    natural(proof.orderIndex) &&
    natural(proof.finalized) &&
    proof.finalized > proof.block &&
    second(proof.observedAt) &&
    proof.observedAt >= Math.max(claim.wokenAt ?? claim.claimed, event.sourceAt) &&
    proof.observedAt <= t.finishedAt &&
    proof.witnesses === 2 &&
    natural(proof.sourceShares) &&
    proof.sourceShares > 0 &&
    natural(proof.sourceBefore) &&
    proof.sourceBefore >= proof.sourceShares &&
    natural(proof.blockAfter) &&
    ref(proof.digest) &&
    (!observed || proof.sourceShares === observed.size) &&
    (!row ||
      !fills.has(outcomes.get(row.action)) ||
      (row.sourceBefore === proof.sourceBefore && row.sourceShares === proof.sourceShares))
  )
}

function observations(packets) {
  const result = new Map()
  for (const p of packets) {
    check(
      wallet(p.address) &&
        second(p.from) &&
        second(p.through) &&
        p.through > p.from &&
        Array.isArray(p.rows) &&
        Array.isArray(p.receipts) &&
        p.rows.length <= 5000,
    )
    const { address, from, through, rows } = p
    const refs = new Map()
    let valid =
      p.scale === 1_000_000 &&
      p.ok === true &&
      p.complete === true &&
      p.reason === null &&
      p.ambiguousRows === 0 &&
      second(p.readAt) &&
      p.readAt >= through &&
      p.pages > 0 &&
      p.pages <= 50 &&
      p.pages === p.receipts.length &&
      p.receipts.every(
        (r, i) =>
          r.status === 200 &&
          natural(r.rows) &&
          r.rows <= 100 &&
          (r.rows > 0 || p.pages === 1) &&
          second(r.requestedAt) &&
          r.requestedAt >= through &&
          r.requestedAt <= p.readAt &&
          r.more === i + 1 < p.pages &&
          /^[0-9a-f]{64}$/.test(r.bodySha256) &&
          /^[0-9a-f]{64}$/.test(r.querySha256),
      ) &&
      sum(p.receipts, (r) => r.rows) === rows.length
    if (valid) {
      const q = new URLSearchParams({
        user: address,
        start: String(from + 1),
        end: String(through),
        type: 'TRADE',
        limit: '100',
        sort_by: 'TIMESTAMP',
        sort_direction: 'DESC',
      })
      valid = p.receipts[0].querySha256 === digest('/v2/activity?' + q)
    }
    let previous = through
    for (const r of rows) {
      const { transaction, token, side, at, size, price, condition, sourceRef } = r
      if (!(
        typeof transaction === 'string' &&
        /^0x[a-f0-9]{64}$/.test(transaction) &&
        typeof token === 'string' &&
        /^[1-9]\d{0,89}$/.test(token) &&
        typeof condition === 'string' &&
        /^0x([a-f0-9]{64}|03[a-f0-9]{60})$/.test(condition) &&
        r.shortCondition === (condition.length === 64) &&
        second(at) &&
        at > from &&
        at <= previous &&
        ['BUY', 'SELL'].includes(side) &&
        natural(size) &&
        size > 0 &&
        natural(price) &&
        price <= 1e6 &&
        natural(r.amount) &&
        BigInt(r.amount) === (BigInt(size) * BigInt(price)) / micro &&
        (r.reportedAmount === null || natural(r.reportedAmount)) &&
        sourceRef === hash([transaction, token, side, at, size, price].join('/')) &&
        !refs.has(sourceRef) &&
        r.ambiguous === false
      ))
        valid = false
      previous = at
      refs.set(sourceRef, r)
    }
    const info = {
      address,
      from,
      through,
      readAt: second(p.readAt) ? p.readAt : null,
      pages: natural(p.pages) ? p.pages : null,
      rows: rows.length,
      unique: refs.size,
      ambiguousRows: count(rows, (r) => r.ambiguous === true),
      complete: valid,
      reason: valid ? null : p.reason ? code(p.reason) : 'INVALID_OBSERVER',
    }
    if (result.has(address)) {
      const old = result.get(address)
      if (!isDeepStrictEqual(old.packet, p)) {
        old.info.complete = false
        old.info.reason = 'CONFLICTING_OBSERVER'
      }
    } else result.set(address, { info, refs, packet: p })
  }
  return result
}

function collect(lines) {
  const slots = Array.from({ length: size }, (_, i) => ({
    slot: i + 1,
    events: new Map(),
    history: new Map(),
    accepted: [],
    errors: new Set(),
    gaps: new Set(),
    rereads: { events: 0, history: 0 },
    clientFailures: 0,
  }))
  const owners = { events: new Map(), history: new Map() }
  let run,
    pulse204 = 0
  for (const line of lines) {
    if (line.action === 'INITIALIZED') check(line.size === size)
    if (line.action === 'RESPONSE' && line.operation === 'pulse' && line.status === 204) pulse204++
    if (!['ACCEPTED', 'SNAPSHOT', 'FAILED'].includes(line.action)) continue
    check(natural(line.slot) && line.slot > 0 && line.slot <= size)
    const s = slots[line.slot - 1]
    if (line.action === 'FAILED') {
      s.clientFailures++
      continue
    }
    if (line.action === 'ACCEPTED') {
      check(wallet(line.address) && channels.includes(line.feed) && second(line.since))
      s.accepted.push(line)
      continue
    }
    const p = line.progress
    check(
      p.slot === s.slot &&
        typeof p.run === 'string' &&
        p.run &&
        second(line.serverAt) &&
        natural(p.revision) &&
        typeof p.stopped === 'boolean' &&
        Array.isArray(p.plans) &&
        p.plans.length <= 2,
    )
    run ??= p.run
    check(p.run === run)
    if (s.last && p.revision < s.last.progress.revision) s.errors.add('REVISION_REGRESSED')
    if (Object.hasOwn(line, 'more') && typeof line.more !== 'boolean') s.errors.add('PAGE_FLAG')
    s.last = line
    for (const key of ['events', 'history']) {
      check(Array.isArray(line[key]))
      if (line[key].length > (key === 'events' ? 40 : 2)) s.errors.add('PAGE_SIZE')
      let before = 0
      for (const row of line[key]) {
        check(natural(row.id) && row.id > 0 && second(row.recorded))
        if (row.id <= before) s.errors.add('PAGE_ORDER')
        before = row.id
        if (owners[key].has(row.id) && owners[key].get(row.id) !== s.slot) {
          s.errors.add('CROSS_SLOT_ID')
          slots[owners[key].get(row.id) - 1].errors.add('CROSS_SLOT_ID')
        }
        owners[key].set(row.id, s.slot)
        const old = s[key].get(row.id)
        if (!old) s[key].set(row.id, row)
        else if (isDeepStrictEqual(old, row)) s.rereads[key]++
        else s.errors.add(key === 'events' ? 'EVENT_ID_CONFLICT' : 'HISTORY_ID_CONFLICT')
      }
    }
  }
  return { slots, pulse204 }
}

// Replay every chunk in history id order, with a shared cash balance per account.
// A settlement may have zero proceeds. An actual copied trade must have nonzero
// shares and proceeds. Repeated ledger rows are errors, unlike repeated reads.
function ledger(s) {
  const lots = new Map()
  const batches = new Map()
  const seen = new Set()
  let cash = capital,
    realized = 0n,
    entries = 0,
    duplicates = 0
  function apply(row, requireSaleDetails) {
    const result = outcomes.get(row.action)
    const settlement = result === 'SETTLEMENT'
    const fill = fills.has(result)
    const buy = result === 'FOLLOW_BUY'
    if (
      !result ||
      !second(row.at) ||
      ![row.amount, row.basis, row.shares, row.cashAfter].every(natural) ||
      !Number.isSafeInteger(row.gain)
    ) {
      s.errors.add('INVALID_ENTRY')
      return
    }
    if (
      settlement
        ? row.sourceRef != null || row.sourceAt != null
        : !ref(row.sourceRef) || !second(row.sourceAt) || row.sourceAt > row.at
    )
      s.errors.add('ENTRY_SOURCE')
    if (!settlement) {
      const key = row.target + '/' + row.sourceRef
      if (seen.has(key)) {
        s.errors.add('DUPLICATE_LEDGER_SOURCE')
        duplicates++
      }
      seen.add(key)
    }
    const asset = row.target + '/' + row.assetRef
    const lot = lots.get(asset) ?? { shares: 0n, cost: 0n, market: row.marketRef }
    const shares = BigInt(row.shares),
      amount = BigInt(row.amount),
      basis = BigInt(row.basis)
    if (fill || settlement) {
      if (
        !ref(row.assetRef) ||
        !ref(row.marketRef) ||
        lot.market !== row.marketRef ||
        !shares ||
        !natural(row.price) ||
        row.price > 1e6 ||
        !natural(row.remaining)
      )
        s.errors.add('ENTRY_POSITION')
      if (
        fill &&
        (!amount ||
          !shares ||
          BigInt(row.price ?? 0) !== (amount * micro) / shares ||
          !second(row.quoteAt) ||
          row.quoteAt < row.at - 120 ||
          row.quoteAt > row.at + 15)
      )
        s.errors.add('ENTRY_EXECUTION')
      if (buy) {
        const cost = [...lots.values()]
          .filter((l) => l.market === row.marketRef)
          .reduce((n, l) => n + l.cost, 0n)
        if (amount > 25n * micro || amount + cost > 250n * micro || basis !== amount || row.gain !== 0)
          s.errors.add('BUY_RULES')
        lot.cost += amount
        lot.shares += shares
        cash -= amount
      } else {
        // Use the position immediately before this entry, including earlier
        // entries in the same chunk. No balance is inferred from later rows.
        if (!settlement && (requireSaleDetails || hasSaleDetails(row))) {
          const { sourceShares, sourceBefore, eligibleShares } = row
          if (!saleFields.every((key) => natural(row[key]) && row[key] > 0)) s.errors.add('SALE_FIELDS')
          else if (sourceShares > sourceBefore || BigInt(eligibleShares) > lot.shares)
            s.errors.add('SALE_ELIGIBILITY')
          else {
            const requested = (BigInt(eligibleShares) * BigInt(sourceShares)) / BigInt(sourceBefore)
            if (!shares || (result === 'PARTIAL_SELL' ? shares >= requested : shares !== requested))
              s.errors.add('SALE_SIZE')
          }
        }
        if (
          !lot.shares ||
          shares > lot.shares ||
          basis !== (lot.cost * shares) / lot.shares ||
          BigInt(row.gain) !== amount - basis ||
          (settlement && (shares !== lot.shares || amount !== (shares * BigInt(row.price ?? 0)) / micro))
        )
          s.errors.add('SELL_BASIS')
        lot.cost -= basis
        lot.shares -= shares
        cash += amount
        realized += BigInt(row.gain)
      }
      if (lot.shares) lots.set(asset, lot)
      else lots.delete(asset)
    } else if (shares || amount || basis || row.gain || row.price !== null)
      s.errors.add('SKIP_MOVED_FUNDS')
    if (row.remaining != null && (!natural(row.remaining) || BigInt(row.remaining) !== lot.shares))
      s.errors.add('REMAINING')
    if (cash < 0n || BigInt(row.cashAfter) !== cash) s.errors.add('CASH_AFTER')
  }
  for (const h of byId(s.history)) {
    check(Array.isArray(h.entries) && h.entries.length > 0 && h.entries.length <= 150)
    if (!batches.has(h.recorded)) batches.set(h.recorded, [])
    batches.get(h.recorded).push(...h.entries)
    entries += h.entries.length
  }
  function totals(p) {
    const cost = [...lots.values()].reduce((n, l) => n + l.cost, 0n)
    if (
      p.capital !== Number(capital) ||
      !natural(p.cash) ||
      BigInt(p.cash) !== cash ||
      !Number.isSafeInteger(p.realized) ||
      BigInt(p.realized) !== realized ||
      !natural(p.cost) ||
      BigInt(p.cost) !== cost ||
      p.positions !== lots.size ||
      cash + cost !== capital + realized
    )
      s.errors.add('LEDGER_TOTALS')
  }
  return { batches, apply, totals, entries, duplicates: () => duplicates }
}

// Only a SCANNED receipt commits a calculated line. FAILED and LOST may carry
// full diagnostics, including a tentative fill and a speculative watermark.
function newPlan(s, p, observer) {
  check(
    wallet(p.address) &&
      channels.includes(p.feed) &&
      second(p.since) &&
      second(p.checked) &&
      p.checked >= p.since &&
      natural(p.version) &&
      p.version > 0,
  )
  const byRef = new Map()
  // Keep ledger-only evidence separate. It has an execution time and an action,
  // but no sampled discovery time, book state or per-event diagnostic.
  const historyOnly = new Map()
  const processed = new Set()
  const reasons = {},
    books = {},
    statuses = {},
    actions = {},
    silentReasons = {},
    transport = {},
    nonCommitReasons = {}
  const inventory = { reads: 0, pages: 0, rows: 0, complete: 0 }
  const saleProofs = {}
  let latestRetryAt = null
  const publicFeed = p.feed === activity
  let checked = p.since,
    coveredThrough = p.since,
    cutoff = null,
    truncated = 0,
    newRows = 0,
    scanned = 0,
    committed = 0,
    failed = 0,
    lost = 0,
    repeats = 0
  let ledgerRows = 0,
    followFills = 0,
    skipped = 0,
    silentSkips = 0,
    unexplainedNoLedger = 0,
    blockedAttempts = 0,
    settlements = 0,
    linkedSkips = 0,
    ledgerOnlyFills = 0,
    ledgerOnlySkips = 0,
    unsampledRows = 0,
    lateKnownRows = 0,
    linkedFills = 0
  const errors = s.errors,
    gaps = s.gaps
  function trace(t, e, rows) {
    const commit = e.kind === 'SCANNED'
    if (!t) {
      if (commit) gaps.add('MISSING_TRACE')
      return
    }
    check(
      Array.isArray(t.events) && natural(t.newRows) && natural(t.ledgerRows) && natural(t.followFills),
    )
    if (
      t.address !== p.address ||
      t.source !== 'wallet' ||
      t.since !== p.since ||
      t.mode !== 'fixed' ||
      t.feed !== (publicFeed ? 'wallet-activity' : orders)
    )
      errors.add('TRACE_PLAN')
    // Earlier receipts have no eventLimit. Never upgrade an old sample to
    // the larger capacity or trust an arbitrary limit supplied by the log.
    const current = Object.hasOwn(t, 'eventLimit')
    const limit = current ? (publicFeed ? 5000 : 600) : publicFeed ? 100 : 12
    if (current && t.eventLimit !== limit) errors.add('TRACE_LIMIT')
    if (
      Object.hasOwn(t, 'inventoryConditions') &&
      t.inventoryConditions !== null &&
      (!natural(t.inventoryConditions) || t.inventoryConditions > 20)
    )
      errors.add('INVENTORY_CONDITIONS')
    const missing = t.newRows - t.events.length
    const unidentified = count(t.events, (event) => event.sourceRef === null)
    if (
      missing < 0 ||
      t.events.length > limit ||
      typeof t.truncated !== 'boolean' ||
      (missing > 0 && !t.truncated)
    )
      errors.add('TRACE_COUNT')
    for (const [source, value] of [
      ['activity', t.activityHttp],
      ['inventory', t.inventoryHttp],
      ...(Array.isArray(t.bookHttpErrors) ? t.bookHttpErrors.map((http) => ['book', http]) : []),
    ]) {
      if (Number.isInteger(value) && value >= 100 && value < 600) add(transport, source + '_' + value)
    }
    if (t.bookTimeout === true) add(transport, 'book_TIMEOUT')
    if (Object.hasOwn(t, 'activityReuse')) {
      if (!publicFeed || !validActivityReuse(t)) errors.add('ACTIVITY_REUSE')
      else add(transport, 'activity_reuse_' + t.activityReuse.source)
    }
    if (Object.hasOwn(t, 'holdingSettlementReads')) {
      const counts = t.holdingSettlementReads
      if (
        !counts ||
        typeof counts !== 'object' ||
        Array.isArray(counts) ||
        !Object.keys(counts).length ||
        !Object.entries(counts).every(
          ([k, n]) => settlementStatuses.has(k) && natural(n) && n > 0 && n <= 5000,
        )
      )
        errors.add('HOLDING_SETTLEMENT_READ')
      else
        for (const [status, n] of Object.entries(counts))
          add(transport, 'holding_settlement_' + status, n)
    }
    if (Object.hasOwn(t, 'closedInventory')) {
      if (!validClosedRead(t)) errors.add('CLOSED_READ')
      else {
        add(transport, 'closed_' + t.closedInventory.status)
        if (t.closedInventory.http) add(transport, 'closed_' + t.closedInventory.http)
      }
    }
    if (Object.hasOwn(t, 'cooldownSource') || Object.hasOwn(t, 'cooldownCheckedAt')) {
      const http = t.cooldownSource === 'HTTP_429'
      if (
        !['SHARED', 'LOCAL', 'BOTH', 'HTTP_429'].includes(t.cooldownSource) ||
        !second(t.cooldownCheckedAt) ||
        t.cooldownCheckedAt < t.startedAt ||
        t.cooldownCheckedAt > e.recorded ||
        t.feed !== 'wallet-activity' ||
        (http
          ? t.activityHttp !== 429 && t.inventoryHttp !== 429 && t.closedInventory?.http !== 429
          : !second(t.retryAt) || t.retryAt <= t.cooldownCheckedAt)
      )
        errors.add('COOLDOWN_SOURCE')
      else add(transport, 'cooldown_' + t.cooldownSource)
    }
    if (second(t.retryAt)) latestRetryAt = Math.max(latestRetryAt ?? 0, t.retryAt)
    // Count only instrumented inventory reads. Older traces do not establish
    // either how many pages were read or whether the cursor chain ended.
    if (
      second(t.inventoryStartedAt) &&
      natural(t.inventoryPages) &&
      natural(t.inventoryRows) &&
      typeof t.inventoryComplete === 'boolean'
    ) {
      inventory.reads++
      inventory.pages += t.inventoryPages
      inventory.rows += t.inventoryRows
      if (t.inventoryComplete) inventory.complete++
    }
    if (!commit) {
      add(nonCommitReasons, code(e.payload.reason))
      if (e.kind === 'FAILED') failed++
      else lost++
    } else {
      committed++
      const ok = t.status === 'SCANNED'
      if (!['SCANNED', 'BLOCKED', 'BACKLOG'].includes(t.status)) errors.add('TRACE_STATUS')
      else add(statuses, t.status)
      if (t.reason) add(reasons, code(t.reason))
      if (t.truncated !== false || t.events.length < t.newRows) {
        truncated++
        gaps.add('TRUNCATED_TRACE')
      }
      if (
        t.checkedBefore !== checked ||
        !second(t.checkedAfter) ||
        t.checkedAfter < t.checkedBefore ||
        (!ok && t.checkedAfter !== t.checkedBefore)
      )
        errors.add('CHECKPOINT')
      if (
        !second(t.startedAt) ||
        t.startedAt < e.payload.claim.claimed ||
        !second(t.finishedAt) ||
        t.finishedAt < t.startedAt ||
        t.finishedAt > e.recorded
      )
        errors.add('TRACE_TIME')
      if (ok) {
        scanned++
        newRows += t.newRows
        unsampledRows += Math.max(0, missing) + unidentified
        if (
          !second(t.cutoff) ||
          t.cutoff !== t.checkedAfter ||
          t.cutoff > e.recorded ||
          !second(t.discoveredAt) ||
          t.discoveredAt < t.startedAt ||
          t.discoveredAt > t.finishedAt ||
          !natural(t.coverageStart) ||
          t.coverageStart > t.checkedBefore
        )
          errors.add('SOURCE_COVERAGE')
        if (
          publicFeed
            ? t.coverageStart !== Math.max(p.since, t.checkedBefore - 120)
            : t.orderStatus !== 'VERIFIED' ||
              !second(t.generation) ||
              t.generation < t.cutoff ||
              t.generation > e.recorded ||
              t.expires !== t.cutoff + 120 ||
              t.expires <= e.recorded
        )
          errors.add('SOURCE_PROVENANCE')
        if (
          coveredThrough === t.checkedBefore &&
          t.checkedAfter === t.cutoff &&
          second(t.cutoff) &&
          t.cutoff >= coveredThrough &&
          t.cutoff <= e.recorded
        )
          coveredThrough = t.cutoff
      }
      cutoff = second(t.cutoff) ? t.cutoff : null
      checked = t.checkedAfter
      if (
        t.ledgerRows !== rows.length ||
        t.followFills !== count(rows, (r) => fills.has(outcomes.get(r.action)) && r.shares > 0)
      )
        errors.add('TRACE_LEDGER_COUNT')
    }
    const sampled = new Set()
    const rowByRef = new Map()
    for (const row of rows) {
      if (!rowByRef.has(row.sourceRef)) rowByRef.set(row.sourceRef, [])
      rowByRef.get(row.sourceRef).push(row)
    }
    function admit(sourceRef, sourceAt) {
      if (processed.has(sourceRef)) errors.add('REPROCESSED_SOURCE')
      processed.add(sourceRef)
      if (publicFeed && sourceAt <= t.checkedBefore) lateKnownRows++
    }
    for (const event of t.events) {
      const { sourceRef, sourceAt, side } = event
      if (Object.hasOwn(event, 'settlementRead')) {
        const read = event.settlementRead
        if (!validSettlementRead(read, event)) errors.add('SETTLEMENT_READ')
        else {
          add(transport, 'event_settlement_' + read.status)
          if (read.http) add(transport, 'event_settlement_' + read.http)
          if (read.attempts === 2) add(transport, 'event_settlement_second')
        }
      }
      if (Object.hasOwn(event, 'inventoryProof')) {
        const proof = event.inventoryProof
        if (!validProof(proof, event, t, e.payload.claim, rowByRef.get(sourceRef)?.[0], observer, gaps))
          errors.add('SALE_PROOF')
        else if (commit) {
          add(saleProofs, proof.kind === 'UNOBSERVED' ? 'UNOBSERVED_' + proof.reason : proof.kind)
          if (proof.timeout)
            add(transport, 'polygon_timeout_' + proof.timeout.stage + '_' + proof.timeout.node)
          for (const rpc of proof.rpcErrors ?? [])
            add(transport, ['polygon_rpc', rpc.stage, rpc.node, rpc.method, rpc.code].join('_'))
        }
      }
      if (!ref(sourceRef)) {
        if (sourceRef !== null) errors.add('INVALID_TRACE_SOURCE')
        else if (commit) gaps.add('UNIDENTIFIED_EVENT')
        continue
      }
      check(second(sourceAt) && ['BUY', 'SELL'].includes(side))
      if (sampled.has(sourceRef)) errors.add('DUPLICATE_TRACE_SOURCE')
      sampled.add(sourceRef)
      if (
        !second(t.discoveredAt) ||
        sourceAt <= p.since ||
        sourceAt > t.cutoff ||
        sourceAt > t.discoveredAt ||
        (publicFeed ? sourceAt < t.checkedBefore - 120 : sourceAt <= t.checkedBefore)
      )
        errors.add('SOURCE_TIME')
      if (!byRef.has(sourceRef))
        byRef.set(sourceRef, {
          sourceRef,
          sourceAt,
          side,
          firstDiscoveredAt: null,
          firstCommittedDiscoveryAt: null,
          fillTiming: null,
          result: null,
          ledgerAt: null,
          nonCommitAttempts: 0,
        })
      const r = byRef.get(sourceRef)
      if (r.sourceAt !== sourceAt || r.side !== side) errors.add('SOURCE_CHANGED')
      if (second(t.discoveredAt))
        r.firstDiscoveredAt = Math.min(r.firstDiscoveredAt ?? Infinity, t.discoveredAt)
      if (!commit) {
        r.nonCommitAttempts++
        continue
      }
      if (r.firstCommittedDiscoveryAt) repeats++
      r.firstCommittedDiscoveryAt ??= second(t.discoveredAt) ? t.discoveredAt : null
      if (t.status === 'SCANNED') admit(sourceRef, sourceAt)
      else if (processed.has(sourceRef)) errors.add('REPROCESSED_SOURCE')
      const book = [
        'READY',
        'EMPTY',
        'MISSING',
        'STALE',
        'INVALID',
        'SETTLED',
        'NOT_CHECKED',
        'ERROR',
        'TIMEOUT',
      ].includes(event.book)
        ? event.book
        : 'UNKNOWN'
      add(books, book)
      const linked = rowByRef.get(sourceRef) ?? []
      const row = linked[0]
      if (!row) {
        const decision = event.result
        if (!silent.has(decision) && decision !== 'PLAN_BLOCKED' && decision !== 'NO_LEDGER') {
          errors.add('MISSING_LEDGER_ENTRY')
          r.result = 'UNMATCHED'
          continue
        }
        r.result = decision
        if (decision === 'PLAN_BLOCKED') {
          if (t.status !== 'BLOCKED') errors.add('BLOCK_OUTCOME')
          else blockedAttempts++
        } else if (t.status !== 'SCANNED') errors.add('BLOCK_OUTCOME')
        else if (decision === 'NO_LEDGER') unexplainedNoLedger++
        else if (
          (['FIXED_GROUP', 'ZERO_DESIRED'].includes(decision) && side !== 'BUY') ||
          (['SALE_WITHOUT_HOLDING', 'SYNC_DISABLED'].includes(decision) && side !== 'SELL')
        )
          errors.add('DECISION_SIDE')
        else {
          silentSkips++
          add(silentReasons, decision)
        }
        continue
      }
      const action = outcomes.get(row.action)
      if (
        linked.length !== 1 ||
        !action ||
        event.result !== action ||
        row.sourceAt !== sourceAt ||
        (row.quoteAt ?? null) !== event.quoteAt ||
        t.status !== 'SCANNED' ||
        row.at < t.discoveredAt ||
        row.at > t.finishedAt ||
        (buyActions.has(action) && side !== 'BUY') ||
        (saleActions.has(action) && side !== 'SELL') ||
        (fills.has(action) && (book !== 'READY' || (action === 'FOLLOW_BUY') !== (side === 'BUY')))
      )
        errors.add('TRACE_ENTRY')
      else if (fills.has(action) && row.shares > 0) {
        linkedFills++
        // A previous blocked plan can have a committed discovery of this
        // signal. Use only the scan that actually wrote the matched fill.
        r.fillTiming = {
          discoveredAt: t.discoveredAt,
          recordedAt: e.recorded,
          sourceToDiscoverySeconds: t.discoveredAt - sourceAt,
          discoveryToRecordedSeconds: e.recorded - t.discoveredAt,
          sourceToRecordedSeconds: e.recorded - sourceAt,
        }
      } else if (!fills.has(action)) linkedSkips++
      r.result = action ?? 'UNMATCHED'
      r.ledgerAt = second(row.at) ? row.at : null
    }
    if (!commit) return
    let unlinked = 0
    for (const row of rows) {
      ledgerRows++
      const action = outcomes.get(row.action)
      if (
        row.rulesVersion !== p.version ||
        row.at > e.recorded ||
        row.at < t.startedAt ||
        row.at > t.finishedAt
      )
        errors.add('LEDGER_PLAN')
      if (action === 'SETTLEMENT') {
        settlements++
        continue
      }
      if (!action) continue
      const observed = observer?.refs.get(row.sourceRef)
      if (publicFeed && (action === 'FOLLOW_SELL' || action === 'PARTIAL_SELL') && hasSaleDetails(row)) {
        if (!observer?.info.complete || !observed) gaps.add('UNOBSERVED_SALE')
        else if (row.sourceShares !== observed.size) errors.add('SALE_SOURCE_SIZE')
      }
      if (publicFeed && observer?.info.complete && observed) {
        if (row.assetRef !== hash(observed.token) || row.marketRef !== hash(observed.condition))
          errors.add('PUBLIC_ASSET')
        if (
          row.sourceAt !== observed.at ||
          (buyActions.has(action) && observed.side !== 'BUY') ||
          (saleActions.has(action) && observed.side !== 'SELL')
        )
          errors.add('PUBLIC_SOURCE')
      }
      if (!sampled.has(row.sourceRef)) {
        unlinked++
        if (unlinked > (t.truncated ? Math.max(0, missing) : 0) + unidentified)
          errors.add('MISSING_TRACE_ENTRY')
        else if (t.status === 'SCANNED' && ref(row.sourceRef) && second(row.sourceAt) && second(row.at)) {
          gaps.add('UNSAMPLED_LEDGER')
          admit(row.sourceRef, row.sourceAt)
          historyOnly.set(row.sourceRef, {
            sourceRef: row.sourceRef,
            sourceAt: row.sourceAt,
            ledgerAt: row.at,
            result: action,
          })
          if (fills.has(action) && row.shares > 0) ledgerOnlyFills++
          else if (!fills.has(action)) ledgerOnlySkips++
        }
      }
      if (
        t.status !== 'SCANNED' ||
        row.at < t.discoveredAt ||
        row.sourceAt <= p.since ||
        row.sourceAt > t.checkedAfter ||
        (publicFeed ? row.sourceAt < t.coverageStart : row.sourceAt <= t.checkedBefore)
      )
        errors.add('LEDGER_COVERAGE')
      add(actions, action)
      if (fills.has(action)) {
        if (row.shares > 0) followFills++
      } else skipped++
    }
  }
  function finish(end, stopped, claims, stopKnown) {
    if (checked !== p.checked) gaps.add('UNPROVEN_CHECKPOINT')
    const confirmedThrough = Math.min(p.checked, coveredThrough, end)
    const obs = observer?.info
    const full = !!obs?.complete && obs.from <= p.since && obs.through >= end && (!stopped || stopKnown)
    const windowKnown = !stopped || stopKnown
    const observed =
      observer?.packet.rows.filter(
        (r) => r.at > p.since && r.at <= (windowKnown ? end : confirmedThrough),
      ) ?? []
    let matched = 0,
      covered = 0,
      tail = 0,
      notSeen = 0,
      lookback = 0,
      unknown = 0,
      traceOnly = 0
    const events = [...byRef.values()].sort((a, b) => a.sourceAt - b.sourceAt)
    for (const e of events) {
      e.delaySeconds = e.firstDiscoveredAt === null ? null : e.firstDiscoveredAt - e.sourceAt
      e.committedDelaySeconds =
        e.firstCommittedDiscoveryAt === null ? null : e.firstCommittedDiscoveryAt - e.sourceAt
      if (!publicFeed || !obs?.complete || e.sourceAt <= obs.from || e.sourceAt > obs.through) continue
      const row = observer.refs.get(e.sourceRef)
      if (!row) traceOnly++
      else if (row.at !== e.sourceAt || row.side !== e.side) errors.add('PUBLIC_SOURCE')
    }
    const unmatched = []
    let attemptOnly = 0,
      ledgerOnly = 0
    if (obs?.complete)
      for (const row of observed) {
        if (row.at > confirmedThrough || !scanned) {
          tail++
          continue
        }
        covered++
        if (!publicFeed) continue
        // A failed/blocked attempt in an earlier round does not supply the
        // missing event for a later committed line in a truncated round.
        if (historyOnly.has(row.sourceRef)) {
          ledgerOnly++
          continue
        }
        const r = byRef.get(row.sourceRef)
        if (r) {
          if (r.firstCommittedDiscoveryAt && r.result !== 'PLAN_BLOCKED' && r.result !== 'UNMATCHED')
            matched++
          else attemptOnly++
          continue
        }
        // Public activity can be indexed late. The next scan still overlaps the
        // last 120 seconds. Even a mature difference is not a proven missed fill.
        if (!full || !stopped || gaps.size || errors.size) unknown++
        else if (row.at >= confirmedThrough - 120) lookback++
        else {
          notSeen++
          unmatched.push(row.sourceRef)
        }
      }
    const relevant = claims.filter((c) => c.revision >= p.version && c.claimed >= p.since)
    const first = relevant[0]
    // Partition only plan-level SCANNED rows, never blocked attempts, retries
    // or risk-only settlements. Do not manufacture an outcome for a gap.
    const unclassifiedRows =
      newRows -
      linkedFills -
      linkedSkips -
      ledgerOnlyFills -
      ledgerOnlySkips -
      silentSkips -
      unexplainedNoLedger
    if (
      unclassifiedRows < 0 ||
      unclassifiedRows > unsampledRows ||
      ledgerOnlyFills + ledgerOnlySkips > unsampledRows
    )
      errors.add('SIGNAL_COUNT')
    const delays = events
      .filter((e) => e.delaySeconds !== null)
      .sort((a, b) => a.firstDiscoveredAt - b.firstDiscoveredAt || a.sourceAt - b.sourceAt)
    const state = !first
      ? 'NOT_CLAIMED'
      : !committed
        ? 'NO_COMMIT'
        : !scanned
          ? 'NO_COVERAGE'
          : !newRows
            ? 'NO_NEW_SIGNALS'
            : followFills
              ? 'LEDGER_FILLS'
              : skipped
                ? 'LEDGER_SKIPS'
                : unclassifiedRows > 0
                  ? 'SAMPLE_GAP'
                  : silentSkips && !unexplainedNoLedger
                    ? 'SILENT_SKIPS'
                    : 'NO_LEDGER'
    return {
      slot: s.slot,
      channel: p.feed,
      address: p.address,
      since: p.since,
      checked: p.checked,
      lastCutoff: cutoff,
      stopped,
      end: windowKnown ? end : null,
      confirmedThrough,
      uncoveredSeconds: windowKnown ? end - confirmedThrough : null,
      state,
      claims: relevant.length,
      firstDue: first?.due ?? null,
      firstClaimed: first?.claimed ?? null,
      claimDelaySeconds: first ? first.claimed - first.due : null,
      committed,
      scanned,
      failedTraces: failed,
      lostTraces: lost,
      nonCommitReasons,
      statuses,
      reasons,
      books,
      transport,
      inventory,
      saleProofs,
      latestRetryAt,
      truncated,
      newRows,
      unsampledRows,
      unclassifiedRows: Math.max(0, unclassifiedRows),
      lateKnownRows,
      distinctDiscovered: events.length,
      repeatedDiscovery: repeats,
      firstDiscoveryDelaySeconds: delays[0]?.delaySeconds ?? null,
      ledgerRows,
      followFills,
      linkedFills,
      linkedSkips,
      ledgerOnlyFills,
      ledgerOnlySkips,
      historyOnly: [...historyOnly.values()],
      skipped,
      silentSkips,
      silentReasons,
      unexplainedNoLedger,
      blockedAttempts,
      settlements,
      actions,
      observation: {
        complete: full,
        publicRows: obs?.complete && windowKnown ? observed.length : null,
        covered: obs?.complete ? covered : null,
        tail: obs?.complete && windowKnown ? tail : null,
        afterStop: obs?.complete && stopKnown ? count(observer.packet.rows, (r) => r.at > end) : null,
        comparison: publicFeed
          ? { matched, ledgerOnly, attemptOnly, notSeen, lookback, unknown, traceOnly, unmatched }
          : null,
      },
      events,
    }
  }
  return { p, trace, finish }
}

// Events and history have separate global sequences. Join only within a slot
// and exact commit second. There is no exported batch id, so reject collisions.
function account(s, observations) {
  const { slot, errors, gaps } = s
  const final = s.last?.progress
  const events = byId(s.events)
  const stopped = final?.stopped === true
  const stop = events.filter((e) => e.kind === 'STOPPED')
  const stopKnown = stopped && stop.length === 1
  const end = stopKnown ? stop[0].recorded : (s.last?.serverAt ?? null)
  if (!final) gaps.add('NO_SNAPSHOT')
  if (!stopped || !stop.length) gaps.add('NO_FINAL_STOP')
  if (stop.length > 1 || (stop.length && !stopped) || (stopped && (final.due || final.lease)))
    errors.add('STOP_STATE')
  // Byte-limited exports provide an explicit flag. Older clients omitted it
  // and always requested one more page after either boundary was reached.
  if (s.last && (s.last.more ?? (s.last.events.length >= 40 || s.last.history.length >= 2)))
    gaps.add('PAGE_PENDING')
  const enrolled = events.some((e) => e.kind === 'ENROLLED')
  const passwordLoginReceipts = count(events, (e) => e.kind === 'PASSWORD_LOGIN')
  const loggedIn = passwordLoginReceipts > 0
  if (!enrolled || !loggedIn) gaps.add('NO_ACCOUNT_RECEIPT')
  const plans = new Map()
  const byTarget = new Map()
  for (const p of final?.plans ?? []) {
    if (plans.has(p.feed) || byTarget.has('wallet-' + p.address) || p.paused !== false || p.checked > end)
      errors.add('PLAN_STATE')
    const plan = newPlan(s, p, observations.get(p.address))
    plans.set(p.feed, plan)
    byTarget.set('wallet-' + p.address, plan)
  }
  if (plans.size !== 2) gaps.add('PARTIAL_PLANS')
  for (const saved of s.accepted) {
    const p = plans.get(saved.feed)?.p
    if (!p) gaps.add('ACCEPTED_NOT_READ_BACK')
    else if (p.address !== saved.address || p.since !== saved.since || saved.revision !== p.version)
      errors.add('ACCEPTED_CHANGED')
  }
  const book = ledger(s),
    open = new Map(),
    results = new Map(),
    claims = [],
    followed = new Set(),
    seenBatches = new Set()
  const failures = {}
  let revision = 0,
    closed = false,
    due = 0,
    committed = 0,
    failed = 0,
    lost = 0
  for (const e of events) {
    const { kind, payload: a, recorded } = e
    if (kind === 'ENROLLED' || kind === 'PASSWORD_LOGIN') continue
    if (kind === 'STOPPED') {
      closed = true
      revision++
      due = 0
      continue
    }
    if (
      (closed || (stopKnown && recorded > end)) &&
      ['FOLLOW', 'CLAIMED', 'SCANNED', 'FAILED'].includes(kind)
    )
      errors.add('AFTER_STOP')
    if (kind === 'CLAIMED') {
      check(natural(a.revision) && second(a.claimed) && second(a.due) && second(a.lease))
      if (!validWake(a)) errors.add('CLAIM_TRIGGER')
      if (!validRecovery(a)) errors.add('CLAIM_RECOVERY')
      else if (Object.hasOwn(a, 'recoveredLease')) {
        // A lease can only be replaced while its original claim is open.
        // An export missing that claim cannot prove a complete audit trail.
        const prior = claims.at(-1)
        if (prior?.revision !== a.revision || prior.due !== a.due || !open.has(claimKey(prior)))
          gaps.add('CLAIM_NOT_RECORDED')
        else if (a.recoveredLease < prior.lease) errors.add('CLAIM_RECOVERY')
      }
      if (
        a.claimed !== recorded ||
        a.claimed < a.due ||
        a.lease !== a.claimed + 90 ||
        a.revision !== revision ||
        a.due !== due ||
        open.has(claimKey(a))
      )
        errors.add('CLAIM_STATE')
      open.set(claimKey(a), a)
      claims.push(a)
      continue
    }
    if (!['FOLLOW', 'SCANNED', 'FAILED', 'LOST'].includes(kind)) {
      gaps.add('UNSUPPORTED_MUTATION')
      continue
    }
    if (kind !== 'FOLLOW') {
      const k = claimKey(a.claim)
      const original = open.get(k)
      if (!validWake(a.claim) || (original && wakeFields.some((key) => original[key] !== a.claim[key])))
        errors.add('CLAIM_TRIGGER')
      if (!validRecovery(a.claim) || (original && original.recoveredLease !== a.claim.recoveredLease))
        errors.add('CLAIM_RECOVERY')
      if (original && kind !== 'LOST') results.set(original, kind)
      if (!open.delete(k)) {
        if (kind !== 'LOST') gaps.add('CLAIM_NOT_RECORDED')
      }
      if (a.claim.claimed > recorded || (kind !== 'LOST' && a.claim.revision !== revision))
        errors.add('CLAIM_RESULT')
      check(Array.isArray(a.traces))
      if (kind === 'FAILED' || kind === 'LOST') {
        add(failures, code(a.reason))
        if (kind === 'FAILED') {
          failed++
          check(second(a.retryAt))
          due = a.retryAt
        } else lost++
        for (const t of a.traces) byTarget.get('wallet-' + t.address)?.trace(t, e, [])
        continue
      }
    }
    if (a.revision !== revision + 1) gaps.add('REVISION_GAP')
    // Legacy receipts predate explicit cadence. Managed plans never
    // pause during the run, so a new receipt always has active wallets.
    const current = Object.hasOwn(a, 'cadenceSeconds')
    let expectedDue = recorded + (current ? 20 : 60)
    // Only a blocked public activity read can bring a scan forward. Rebuild
    // this exception from its private traces, independent of the saved due.
    if (Object.hasOwn(a, 'cooldownDue')) {
      const retries =
        kind === 'SCANNED' && current && Array.isArray(a.traces)
          ? a.traces
              .filter(
                (t) =>
                  t.feed === 'wallet-activity' &&
                  t.status === 'BLOCKED' &&
                  t.reason === 'UPSTREAM_COOLDOWN' &&
                  second(t.retryAt),
              )
              .map((t) => t.retryAt)
          : []
      const resume = Math.max(recorded + 1, ...retries)
      if (!retries.length || resume >= expectedDue || a.cooldownDue !== resume) errors.add('DUE')
      else expectedDue = resume
    }
    if (
      (current && a.cadenceSeconds !== 20) ||
      (kind === 'SCANNED' && current !== Object.hasOwn(a.claim, 'pulseId')) ||
      a.due !== expectedDue
    )
      errors.add('DUE')
    revision = a.revision
    due = a.due
    check(Array.isArray(a.plans) && natural(a.entries))
    const active = a.plans.map((p) => plans.get(p.feed))
    if (
      active.length !== count([...plans.values()], (q) => q.p.version <= revision) ||
      new Set(active).size !== active.length
    )
      errors.add('COMMIT_PLANS')
    for (const state of a.plans) {
      const p = plans.get(state.feed)?.p
      if (
        !p ||
        p.address !== state.address ||
        p.since !== state.since ||
        p.version !== state.version ||
        state.paused !== false ||
        state.version > revision
      )
        errors.add('PLAN_CHANGED')
    }
    if (kind === 'FOLLOW') {
      const plan = byTarget.get('wallet-' + a.address)
      if (
        !plan ||
        plan.p.version !== revision ||
        followed.has(plan) ||
        a.entries !== 0 ||
        !a.plans.some((p) => p.address === a.address && p.since === p.checked)
      )
        errors.add('FOLLOW_STATE')
      followed.add(plan)
      if (
        a.rules?.mode !== 'fixed' ||
        a.rules.value !== 25 ||
        a.rules.capital !== 1000 ||
        a.rules.limit !== 250 ||
        a.rules.sync !== true ||
        a.rules.stop !== 0 ||
        a.rules.take !== 0
      )
        errors.add('RULES')
    } else {
      committed++
      if (seenBatches.has(recorded)) errors.add('AMBIGUOUS_BATCH')
      seenBatches.add(recorded)
      const rows = book.batches.get(recorded) ?? []
      book.batches.delete(recorded)
      if (rows.length !== a.entries) errors.add('BATCH_ENTRY_COUNT')
      // The trace marker is present even when the new reader issued no
      // inventory request. Legacy batches can predate both sets of fields.
      const requireSaleDetails = a.traces.some((t) => Object.hasOwn(t, 'inventoryConditions'))
      for (const r of rows) {
        if (!active.includes(byTarget.get(r.target))) errors.add('UNKNOWN_TARGET')
        book.apply(r, requireSaleDetails)
      }
      if (
        a.traces.length !== active.length ||
        new Set(a.traces.map((t) => t.address)).size !== a.traces.length
      )
        errors.add('TRACE_PLANS')
      for (const state of a.plans) {
        const t = a.traces.find((t) => t.address === state.address)
        if (t && t.checkedAfter !== state.checked) errors.add('COMMIT_CHECKPOINT')
        plans.get(state.feed)?.trace(
          t,
          e,
          rows.filter((r) => r.target === 'wallet-' + state.address),
        )
      }
    }
    book.totals(a)
  }
  if (final) {
    if (revision !== final.revision || due !== final.due) gaps.add('INCOMPLETE_REVISION')
    if (final.plans.length) book.totals(final)
  }
  if (book.batches.size) errors.add('UNMATCHED_HISTORY')
  if (open.size) gaps.add('UNFINISHED_CLAIM')
  if (followed.size !== plans.size) gaps.add('MISSING_FOLLOW')
  const list = [...plans.values()].map((plan) => plan.finish(end, stopped, claims, stopKnown))
  const first = claims[0]
  const status = errors.size ? 'MISMATCH' : gaps.size ? 'INCOMPLETE' : 'CONSISTENT'
  const onlySampleGaps = status === 'INCOMPLETE' && [...gaps].every((g) => sampleGaps.has(g))
  for (const p of list) {
    p.accountAudit = status
    // Do not time contradictory evidence. Missing samples or a pending stop
    // still leave individual linked fills observable, without closing gaps.
    if (status === 'MISMATCH') for (const event of p.events) event.fillTiming = null
    p.reconciledFills = status === 'CONSISTENT' ? p.linkedFills : 0
    p.linkedFillsWithSampleGaps = onlySampleGaps ? p.linkedFills : 0
    if (status !== 'CONSISTENT' && p.observation.comparison) {
      const c = p.observation.comparison
      c.unknown += c.notSeen + c.lookback
      c.notSeen = 0
      c.lookback = 0
      c.unmatched = []
    }
  }
  return {
    list,
    summary: {
      slot,
      status,
      enrolled,
      loggedIn,
      passwordLoginReceipts,
      accepted: new Set(s.accepted.map((p) => p.feed)).size,
      plans: list.length,
      missingChannels: channels.filter((c) => !plans.has(c)),
      stopped,
      end: stopped && !stopKnown ? null : end,
      clientFailures: s.clientFailures,
      claims: claims.length,
      firstDue: first?.due ?? null,
      firstClaimed: first?.claimed ?? null,
      claimDelaySeconds: first ? first.claimed - first.due : null,
      committed,
      failed,
      lost,
      failures,
      openClaims: open.size,
      leaseFollowUp: leaseFollowUp(claims, open, results, errors.size > 0),
      historyChunks: s.history.size,
      entries: book.entries,
      duplicateSources: book.duplicates(),
      rereads: s.rereads,
      followFills: sum(list, (p) => p.followFills),
      reconciledFills: sum(list, (p) => p.reconciledFills),
      linkedFillsWithSampleGaps: sum(list, (p) => p.linkedFillsWithSampleGaps),
      errors: [...errors],
      gaps: [...gaps],
    },
  }
}

function timingStats(timings, key) {
  const values = timings.map((t) => t[key]).sort((a, b) => a - b)
  const n = values.length
  const percentile = (q) => (n ? values[Math.ceil(q * n) - 1] : null)
  return {
    n,
    min: values[0] ?? null,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: values.at(-1) ?? null,
    within60Seconds: count(values, (v) => v <= 60),
  }
}

function summarize(plans, channel) {
  const timings = []
  const states = {},
    reasons = {},
    actions = {},
    silentReasons = {},
    transport = {},
    saleProofs = {}
  for (const p of plans) {
    add(states, p.state)
    for (const event of p.events) if (event.fillTiming) timings.push(event.fillTiming)
    for (const [k, n] of Object.entries(p.reasons)) add(reasons, k, n)
    for (const [k, n] of Object.entries(p.actions)) add(actions, k, n)
    for (const [k, n] of Object.entries(p.silentReasons)) add(silentReasons, k, n)
    for (const [k, n] of Object.entries(p.transport)) add(transport, k, n)
    for (const [k, n] of Object.entries(p.saleProofs)) add(saleProofs, k, n)
  }
  const delays = plans
    .flatMap((p) => p.events.map((e) => e.delaySeconds))
    .filter((n) => n !== null)
    .sort((a, b) => a - b)
  const quantile = (q) => (delays.length ? delays[Math.ceil(q * delays.length) - 1] : null)
  return {
    expectedPlans: size,
    plans: plans.length,
    claimed: count(plans, (p) => p.claims),
    scanned: count(plans, (p) => p.scanned),
    plansWithFills: count(plans, (p) => p.followFills),
    plansWithCompleteObservation: count(plans, (p) => p.observation.complete),
    publicRowsAcrossPlans: sum(plans, (p) => p.observation.publicRows ?? 0),
    coveredAcrossPlans: sum(plans, (p) => p.observation.covered ?? 0),
    tailAcrossPlans: sum(plans, (p) => p.observation.tail ?? 0),
    newRows: sum(plans, (p) => p.newRows),
    unsampledRows: sum(plans, (p) => p.unsampledRows),
    unclassifiedRows: sum(plans, (p) => p.unclassifiedRows),
    lateKnownRows: sum(plans, (p) => p.lateKnownRows),
    followFills: sum(plans, (p) => p.followFills),
    linkedFills: sum(plans, (p) => p.linkedFills),
    linkedSkips: sum(plans, (p) => p.linkedSkips),
    ledgerOnlyFills: sum(plans, (p) => p.ledgerOnlyFills),
    ledgerOnlySkips: sum(plans, (p) => p.ledgerOnlySkips),
    skipped: sum(plans, (p) => p.skipped),
    silentSkips: sum(plans, (p) => p.silentSkips),
    silentReasons,
    unexplainedNoLedger: sum(plans, (p) => p.unexplainedNoLedger),
    blockedAttempts: sum(plans, (p) => p.blockedAttempts),
    settlements: sum(plans, (p) => p.settlements),
    fillTiming: {
      sourceToDiscoverySeconds: timingStats(timings, 'sourceToDiscoverySeconds'),
      discoveryToRecordedSeconds: timingStats(timings, 'discoveryToRecordedSeconds'),
      sourceToRecordedSeconds: timingStats(timings, 'sourceToRecordedSeconds'),
    },
    discoveryDelaySeconds: {
      samples: delays.length,
      p50: quantile(0.5),
      p95: quantile(0.95),
      max: delays.at(-1) ?? null,
    },
    comparison:
      channel === activity
        ? Object.fromEntries(
            ['matched', 'ledgerOnly', 'attemptOnly', 'notSeen', 'unknown', 'lookback', 'traceOnly'].map(
              (k) => [k, sum(plans, (p) => p.observation.comparison[k])],
            ),
          )
        : null,
    reconciledFills: sum(plans, (p) => p.reconciledFills),
    linkedFillsWithSampleGaps: sum(plans, (p) => p.linkedFillsWithSampleGaps),
    states,
    reasons,
    actions,
    transport,
    saleProofs,
  }
}

/** @param {object[]} [clock] Anonymous clock service records for the same run. */
export function reconcileFollow(client, observer, clock) {
  const { slots, pulse204 } = collect(client)
  const packets = observations(observer)
  const results = slots.map((s) => account(s, packets))
  const accounts = results.map((r) => r.summary)
  const plans = results.flatMap((r) => r.list)
  const targets = new Set([...plans.map((p) => p.address), ...packets.keys()])
  const wallets = [...targets].sort().map((address) => ({
    ...(packets.get(address)?.info ?? { address, complete: false, rows: null, reason: 'NO_OBSERVER' }),
    plans: count(plans, (p) => p.address === address),
  }))
  const issues = {}
  for (const a of accounts) for (const k of [...a.errors, ...a.gaps]) add(issues, k)
  const mismatch = count(accounts, (a) => a.status === 'MISMATCH')
  const incomplete = count(accounts, (a) => a.status === 'INCOMPLETE')
  return {
    version: 1,
    scope: 'PAPER_ONLY',
    timeUnit: 'epoch_seconds',
    pulse204,
    ...(clock ? { clock: reconcileClock(clock, slots, client) } : {}),
    leaseFollowUp: Object.fromEntries(
      Object.keys(accounts[0].leaseFollowUp).map((k) => [k, sum(accounts, (a) => a.leaseFollowUp[k])]),
    ),
    denominators: {
      accounts: size,
      plans: size * 2,
      enrolled: count(accounts, (a) => a.enrolled),
      loggedIn: count(accounts, (a) => a.loggedIn),
      bothPlans: count(accounts, (a) => a.plans === 2),
      stopped: count(accounts, (a) => a.stopped),
      claimed: count(accounts, (a) => a.claims),
      committed: count(accounts, (a) => a.committed),
      accountsWithFills: count(accounts, (a) => a.followFills),
      mismatch,
      incomplete,
      configuredPlans: plans.length,
      uniqueTargets: new Set(plans.map((p) => p.address)).size,
      observedWallets: count(wallets, (w) => w.complete),
      publicRows: sum(wallets, (w) => (w.complete ? w.rows : 0)),
      committedFollowFills: sum(accounts, (a) => a.followFills),
      reconciledFills: sum(accounts, (a) => a.reconciledFills),
      linkedFillsWithSampleGaps: sum(accounts, (a) => a.linkedFillsWithSampleGaps),
      failedClaims: sum(accounts, (a) => a.failed),
      lostClaims: sum(accounts, (a) => a.lost),
    },
    channels: Object.fromEntries(
      channels.map((c) => [
        c,
        summarize(
          plans.filter((p) => p.channel === c),
          c,
        ),
      ]),
    ),
    issues,
    wallets,
    accounts,
    plans,
  }
}

function load(path) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size <= 256 * 1024 * 1024)
  const bytes = readFileSync(path)
  check(bytes.length === stat.size)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return {
    sha256: digest(bytes),
    lines: text
      .split(/\r?\n/)
      .filter((s) => s.trim())
      .map((s) => JSON.parse(s)),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    check([4, 5].includes(process.argv.length))
    const client = load(process.argv[2]),
      observer = load(process.argv[3]),
      clock = process.argv.length === 5 ? load(process.argv[4]) : undefined
    const report = reconcileFollow(client.lines, observer.lines, clock?.lines)
    console.log(
      JSON.stringify({
        ...report,
        sha256: { client: client.sha256, observer: observer.sha256, clock: clock?.sha256 },
      }),
    )
  } catch {
    console.log(JSON.stringify({ error: 'INVALID_EXPORT' }))
    process.exitCode = 1
  }
}
