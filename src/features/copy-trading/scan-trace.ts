// Server-side diagnostics for explicitly selected scans. These describe the
// calculation only. Committing the ledger and this record is the caller's job.
import { key, type Fill, type Source } from '@/types/model'
import { seconds } from '@/services/cache/store'
import type { SettlementRead } from '@/services/markets/sources'
import type { Wire } from '@/features/reconciliation/publications'
import { maxTapeRows, type Tape } from '@/features/reconciliation/signals'
import { maxReplayPages } from './backlog'
import type { InventoryProof } from './sale-evidence'
import {
  silentDecisions,
  type Lot,
  type Quote,
  type RecordLine,
  type Signal,
  type SilentDecision,
  type Strategy,
} from './engine'

const maxPlans = 20
const maxEvents = 12
const reasons = [
  'ORDERS_PENDING',
  'ORDERS_STALE',
  'ORDERS_INVALID',
  'ORDERS_INCOMPLETE',
  'ORDERS_BEHIND',
  'ORDERS_GAP',
  'SIGNALS_PENDING',
  'BUSY',
  'UPSTREAM_COOLDOWN',
  'READ_QUEUE_FULL',
  'READ_TIMEOUT',
  'LOCAL_RATE_LIMIT',
  'BAD_POLYMARKET_RESPONSE',
  'POLYMARKET_TOO_LARGE',
  'POLYMARKET_UNAVAILABLE',
  'DENSE',
  'CLOCK',
  'AMBIGUOUS',
  'UNKNOWN_ASSET',
  'INCOMPLETE_INVENTORY',
  'INVENTORY_UNOBSERVED',
  'INVENTORY',
  'INCOMPLETE',
  'SCAN_DEADLINE',
  'LEASE_LOST',
  'BOOK_LEVEL',
] as const
type Reason = (typeof reasons)[number] | 'SOURCE_ERROR' | 'SCAN_ERROR' | 'MISSING_BOOK'
export type BookIssue = 'ERROR' | 'STALE' | 'INVALID' | 'TIMEOUT'
type Event = {
  inventoryProof?: InventoryProof
  settlementRead?: SettlementRead
  sourceRef: string | null
  sourceAt: number
  side: Fill['side']
  quoteAt: number | null
  bookHttp: number | null
  book: BookIssue | 'MISSING' | 'EMPTY' | 'READY' | 'SETTLED' | 'NOT_CHECKED'
  result: string
}
export type ScanTrace = {
  source: Source
  address: string
  mode: 'fixed' | 'ratio'
  feed: 'orders-v1' | 'wallet-activity' | 'olas-bets'
  status: 'SCANNED' | 'PAUSED' | 'BACKLOG' | 'BLOCKED' | 'ABORTED'
  reason: Reason | null
  aborted: Reason | null
  since: number
  checkedBefore: number
  checkedAfter: number
  startedAt: number
  sourceStartedAt: number | null
  fetchedAt: number | null
  activityReadAt: number | null
  discoveredAt: number | null
  quotesAt: number | null
  finishedAt: number
  orderStatus: Wire<Tape>['status'] | null
  coverageStart: number | null
  generation: number | null
  cutoff: number | null
  expires: number | null
  activityHttp: number | null
  activityReuse?: {
    source: 'SHARED' | 'LOCAL' | 'BOTH'
    checkedAt: number
    until: number
  }
  inventoryStartedAt: number | null
  inventoryConditions: number | null
  inventoryHttp: number | null
  inventoryPages: number
  inventoryRows: number
  inventoryComplete: boolean
  closedInventory?: {
    startedAt: number
    finishedAt: number
    requested: number
    candidates: number
    matched: number
    status: 'COMPLETE' | 'UNAVAILABLE' | 'COOLDOWN' | 'TIMEOUT' | 'INVALID' | 'INCOMPLETE'
    http: number | null
  }
  cooldownSource?: 'SHARED' | 'LOCAL' | 'BOTH' | 'HTTP_429'
  cooldownCheckedAt?: number
  retryAt: number | null
  holdingSettlementReads?: Partial<Record<SettlementRead['status'], number>>
  bookTimeout: boolean
  bookHttpErrors: number[]
  pages: number
  carriedRows: number
  sourceRows: number
  beforePlanRows: number
  replayedRows: number
  newRows: number
  missingBooks: number
  emptyBooks: number
  ledgerRows: number
  followFills: number
  eventLimit: number
  events: Event[]
  planCount: number
  truncated: boolean
}

// Never serialize exception text, titles, user-generated fields, holdings,
// cursors, counterparty addresses, or an arbitrary upstream identifier.
function failure(error: unknown, fallback: Reason) {
  if (error instanceof Error && error.name === 'TimeoutError') return 'READ_TIMEOUT'
  return reasons.find((code) => error instanceof Error && error.message === code) ?? fallback
}
const timestamp = (value: number) => (Number.isSafeInteger(value) && value >= 0 ? value : 0)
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
])

export class PlanTrace {
  readonly row: ScanTrace
  private readonly sampled = new Map<string, Event>()

  constructor(
    readonly plan: Strategy,
    count: number,
  ) {
    const { source, address } = plan.target
    this.row = {
      source: source === 'agent' ? 'agent' : 'wallet',
      address: typeof address === 'string' && /^0x[0-9a-f]{40}$/.test(address) ? address : '',
      mode: plan.rules.mode === 'fixed' ? 'fixed' : 'ratio',
      feed: plan.signalVersion ? 'orders-v1' : source === 'agent' ? 'olas-bets' : 'wallet-activity',
      status: plan.paused ? 'PAUSED' : 'SCANNED',
      reason: null,
      aborted: null,
      since: timestamp(plan.since),
      checkedBefore: timestamp(plan.checked),
      checkedAfter: timestamp(plan.checked),
      startedAt: seconds(),
      sourceStartedAt: null,
      fetchedAt: null,
      activityReadAt: null,
      discoveredAt: null,
      quotesAt: null,
      finishedAt: 0,
      orderStatus: null,
      coverageStart: null,
      generation: null,
      cutoff: null,
      expires: null,
      activityHttp: null,
      inventoryStartedAt: null,
      inventoryConditions: null,
      inventoryHttp: null,
      inventoryPages: 0,
      inventoryRows: 0,
      inventoryComplete: false,
      retryAt: null,
      bookTimeout: false,
      bookHttpErrors: [],
      pages: 0,
      carriedRows: 0,
      sourceRows: 0,
      beforePlanRows: 0,
      replayedRows: 0,
      newRows: 0,
      missingBooks: 0,
      emptyBooks: 0,
      ledgerRows: 0,
      followFills: 0,
      // Match the source's complete replay bound. Only the dedicated
      // activity plan can request the extended public feed diagnostics.
      eventLimit: plan.activityVersion
        ? maxReplayPages * 100
        : plan.signalVersion
          ? maxTapeRows
          : maxEvents,
      events: [],
      planCount: count,
      truncated: count > maxPlans,
    }
  }

  orders(wire: Wire<Tape>) {
    const t = this.row
    t.orderStatus = wire.status
    t.fetchedAt = seconds()
    if (wire.status !== 'VERIFIED') {
      t.cutoff = wire.cutoff ?? null
      return
    }
    const { generation, cutoff, expires, body } = wire.frame
    Object.assign(t, { generation, cutoff, expires, coverageStart: wire.frame.start })
    this.page(body.rows)
    for (const r of body.rows) if (r.at > t.since && r.at <= t.checkedBefore) t.replayedRows++
  }

  page(rows: Fill[], carried = false, activityReadAt?: number) {
    const t = this.row
    if (carried) t.carriedRows = rows.length
    else {
      t.pages++
      t.fetchedAt = seconds()
      // The activity reader can return a cached page. Olas page.at is the
      // requested end, not the time of the underlying read.
      if (t.feed === 'wallet-activity' && activityReadAt !== undefined)
        t.activityReadAt = timestamp(activityReadAt)
    }
    t.sourceRows += rows.length
    for (const r of rows) if (r.at <= t.since) t.beforePlanRows++
  }

  // Called only after the existing authorization and deduplication steps.
  // Public feeds can admit late arrivals in the overlap. A finalized order
  // tape instead disallows all rows at or before the previous cutoff.
  async discover(
    rows: Fill[],
    keys: string[],
    incoming: Set<string>,
    digest: (id: string) => Promise<string>,
  ) {
    const t = this.row
    t.discoveredAt = seconds()
    const pending: Promise<void>[] = []
    // Read paths pass newest first. Sample from the execution end so the
    // first fill of a coalesced fixed-budget group remains inspectable.
    for (let index = rows.length - 1; index >= 0; index--) {
      const r = rows[index]
      if (t.feed === 'orders-v1' && r.at <= t.checkedBefore) continue
      if (!incoming.has(r.id)) {
        t.replayedRows++
        continue
      }
      t.newRows++
      if (t.events.length >= t.eventLimit || (r.side !== 'BUY' && r.side !== 'SELL')) {
        t.truncated = true
        continue
      }
      const event: Event = {
        sourceRef: null,
        sourceAt: timestamp(r.at),
        side: r.side,
        quoteAt: null,
        bookHttp: null,
        book: 'NOT_CHECKED',
        result: 'NOT_PROCESSED',
      }
      t.events.push(event)
      this.sampled.set(r.id, event)
      // Long execution IDs already have this digest in admitted(). Never
      // persist an unhashed short ID, even if diagnostics are unavailable.
      if (r.id.length > 96) event.sourceRef = 'sha256:' + keys[index]
      else
        pending.push(
          digest(r.id)
            .then((hash) => {
              event.sourceRef = 'sha256:' + hash
            })
            .catch(() => {}),
        )
    }
    await Promise.all(pending)
  }

  block(error: unknown) {
    this.row.status = 'BLOCKED'
    this.row.reason = failure(error, 'SOURCE_ERROR')
    if (
      this.row.feed === 'wallet-activity' &&
      !this.row.inventoryStartedAt &&
      error instanceof Error &&
      'upstreamHttp' in error
    ) {
      const code = error.upstreamHttp
      if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599)
        this.row.activityHttp = code
    }
  }

  observeBook(http?: number) {
    const t = this.row
    t.quotesAt ??= seconds()
    if (!http || t.bookHttpErrors.includes(http)) return
    if (t.bookHttpErrors.length < 8) t.bookHttpErrors.push(http)
    else t.truncated = true
  }

  quote(fill: Fill, q: Quote | undefined, issue?: BookIssue, http?: number, settlement?: SettlementRead) {
    const t = this.row
    const event = this.sampled.get(fill.id)
    this.observeBook(http)
    if (issue === 'TIMEOUT') t.bookTimeout = true
    const empty = q?.payout === null && !(fill.side === 'BUY' ? q.asks : q.bids).length
    if (!q) {
      t.missingBooks++
      t.status = 'BLOCKED'
      t.reason = 'MISSING_BOOK'
    } else if (empty) t.emptyBooks++
    if (!event) return
    event.quoteAt = q?.observedAt ?? null
    event.bookHttp = http ?? null
    if (settlement) event.settlementRead = settlement
    event.book = !q ? (issue ?? 'MISSING') : q.payout !== null ? 'SETTLED' : empty ? 'EMPTY' : 'READY'
    if (q && (q.payout !== null || fill.payout !== null)) event.result = 'SETTLED'
  }

  inventory(fill: Fill, proof: InventoryProof) {
    const event = this.sampled.get(fill.id)
    if (event) event.inventoryProof = proof
    if (proof.kind === 'UNOBSERVED') this.block(Error('INVENTORY_UNOBSERVED'))
  }

  decision(fill: Fill, reason: SilentDecision) {
    const event = this.sampled.get(fill.id)
    if (event && silentDecisions.includes(reason)) event.result = reason
  }

  entry(line: RecordLine) {
    this.row.ledgerRows++
    if (!line.sourceId) return
    const event = this.sampled.get(line.sourceId)
    const outcome = outcomes.get(line.action)
    if (event) event.result = outcome ?? 'LEDGER_ENTRY'
    if (
      (line.shares ?? 0) > 0 &&
      (outcome === 'FOLLOW_BUY' || outcome === 'FOLLOW_SELL' || outcome === 'PARTIAL_SELL')
    )
      this.row.followFills++
  }
}

export class TraceBatch {
  readonly issues = new Map<string, BookIssue>()
  private readonly settlementReads = new Map<string, SettlementRead>()
  readonly observeSettlement = (token: string, read: SettlementRead) => {
    this.settlementReads.set(token, { status: read.status, attempts: read.attempts, http: read.http })
  }
  private readonly bookCodes = new Map<string, number>()
  private readonly byTarget = new Map<string, PlanTrace>()

  constructor(
    private readonly output: ScanTrace[],
    private readonly count: number,
  ) {}

  start(plan: Strategy) {
    if (this.output.length >= maxPlans) return
    const trace = new PlanTrace(plan, this.count)
    this.output.push(trace.row)
    this.byTarget.set(key(plan.target), trace)
    return trace
  }

  readonly decision = (plan: Strategy, fill: Fill, reason: SilentDecision) => {
    this.byTarget.get(key(plan.target))?.decision(fill, reason)
  }

  inventory(plan: Strategy, fill: Fill, proof: InventoryProof) {
    this.byTarget.get(key(plan.target))?.inventory(fill, proof)
  }

  bookError(assets: string[], status?: number, error?: unknown) {
    for (const asset of assets) {
      this.issues.set(asset, failure(error, 'SOURCE_ERROR') === 'READ_TIMEOUT' ? 'TIMEOUT' : 'ERROR')
      if (status) this.bookCodes.set(asset, status)
    }
  }

  // Snapshot the observed side before applyScan consumes the available depth.
  quotes(events: Signal[], book: Map<string, Quote>, lots: Lot[]) {
    for (const { plan, fill } of events) {
      const asset = fill.asset!
      this.byTarget
        .get(key(plan.target))
        ?.quote(
          fill,
          book.get(asset),
          this.issues.get(asset),
          this.bookCodes.get(asset),
          this.settlementReads.get(asset),
        )
    }
    // A risk-only refresh may have no new event. Record transport and
    // availability without retaining assets, quantities or position counts.
    for (const { target, asset } of lots) {
      const trace = this.byTarget.get(target)
      if (!trace) continue
      trace.observeBook(this.bookCodes.get(asset))
      const settlement = this.settlementReads.get(asset)
      if (settlement) {
        const counts = (trace.row.holdingSettlementReads ??= {})
        counts[settlement.status] = (counts[settlement.status] ?? 0) + 1
      }
      if (this.issues.get(asset) === 'TIMEOUT') trace.row.bookTimeout = true
      if (!book.has(asset)) trace.row.reason ??= 'MISSING_BOOK'
    }
  }

  finish(entries: RecordLine[] | null, error?: unknown) {
    if (entries) for (const line of entries) this.byTarget.get(line.target)?.entry(line)
    const at = seconds()
    for (const { plan, row } of this.byTarget.values()) {
      row.finishedAt = at
      if (!entries) {
        row.aborted = failure(error, 'SCAN_ERROR')
        if (row.status === 'SCANNED') row.status = 'ABORTED'
      } else {
        row.checkedAfter = timestamp(plan.checked)
      }
      for (const event of row.events) {
        if (row.status === 'BLOCKED') event.result = 'PLAN_BLOCKED'
        else if (entries && event.result === 'NOT_PROCESSED') event.result = 'NO_LEDGER'
      }
    }
  }
}
