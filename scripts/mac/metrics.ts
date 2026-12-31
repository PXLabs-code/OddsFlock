import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Account, RecordLine } from '@/features/copy-trading/engine'
import type { ScanTrace } from '@/features/copy-trading/execution'
import { key } from '@/types/model'
import type { Latency, PlanStats } from './present'

export function requireLocal(value: unknown, code: string): asserts value {
  if (!value) throw Error('MAC_' + code)
}

// Keep the exact microdollar gain for each plan. A separate source counter
// prevents 10 followers of one trade being counted as 10 independent trades.
type Plan = PlanStats & { gain: number; unique: number; cost: number }
export type Metrics = {
  plans: Plan[]
  claims: number
  scanned: number
  failed: number
  lost: number
  event: number
  history: number
}
export const metricSchema = `
CREATE TABLE mac_pending (
  slot INTEGER NOT NULL, pulse TEXT NOT NULL, claim TEXT NOT NULL, event INTEGER NOT NULL,
  PRIMARY KEY(slot,pulse)
) STRICT;
CREATE TABLE mac_sources (
  wallet INTEGER NOT NULL, channel INTEGER NOT NULL, ref BLOB NOT NULL, followers INTEGER NOT NULL,
  PRIMARY KEY (wallet,channel,ref)
) WITHOUT ROWID, STRICT;
CREATE TABLE mac_delays (
  wallet INTEGER NOT NULL, channel INTEGER NOT NULL, lag INTEGER NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (wallet,channel,lag)
) WITHOUT ROWID, STRICT;`

export function initial(accounts: { slot: number; account: Account }[], event: number): Metrics {
  const plans = accounts.flatMap(({ slot, account }) =>
    account.plans.map((p): Plan => ({
      slot,
      feed: p.activityVersion ?? p.signalVersion!,
      wallet: p.target.address,
      scans: 0,
      advanced: 0,
      empty: 0,
      blocked: 0,
      backlog: 0,
      truncated: 0,
      buys: 0,
      sells: 0,
      timely: 0,
      skips: 0,
      checked: p.checked,
      reasons: {},
      gain: 0,
      cost: 0,
      unique: 0,
    })),
  )
  return { plans, event, history: 0, claims: 0, scanned: 0, failed: 0, lost: 0 }
}

type Claim = {
  pulseId: string
  wake: string
  claimed: number
  due: number
  revision: number
  lease: number
}
type Receipt = {
  claim: Claim
  reason?: string
  traces: ScanTrace[]
  revision: number
  entries: number
  realized: number
  cash: number
  cost: number
  capital: number
}
type Row = { id: number; slot: number; kind: string; payload: string; recorded: number; owner: string }
const buy = '跟随买入'
const fills = new Map([
  [buy, 'FOLLOW_BUY'],
  ['跟随卖出', 'FOLLOW_SELL'],
  ['跟随卖出 · 部分成交', 'PARTIAL_SELL'],
])
const fillCodes = new Set(fills.values())

// Replay cash and cost in original order across both wallets. A skipped
// action never consumes capital and a settlement can pay exactly zero.
function cashFlow(plans: Plan[], lines: RecordLine[], receipt: Receipt) {
  const capital = 1_000_000_000
  let cash = plans.reduce((s, p) => s + p.gain - p.cost, capital)
  for (const line of lines) {
    const p = plans.find((x) => line.target === 'wallet-' + x.wallet)
    const { amount, basis, shares, gain, action } = line
    requireLocal(
      p &&
        Number.isSafeInteger(amount) &&
        amount >= 0 &&
        basis !== undefined &&
        Number.isSafeInteger(basis) &&
        basis >= 0 &&
        shares !== undefined &&
        Number.isSafeInteger(shares) &&
        shares >= 0,
      'LEDGER_LINE',
    )
    if (action === buy) {
      requireLocal(gain === 0 && amount === basis && amount > 0 && shares > 0, 'LEDGER_BUY')
      cash -= amount
      p.cost += amount
    } else if (fills.has(action) || action === '结算') {
      requireLocal(gain === amount - basis && shares > 0 && basis <= p.cost, 'LEDGER_SALE')
      cash += amount
      p.cost -= basis
    } else {
      requireLocal(
        (action.startsWith('跳过 · ') || action === '未成交 · 无买盘') &&
          shares === 0 &&
          gain === 0 &&
          amount === 0 &&
          basis === 0,
        'LEDGER_SKIP',
      )
    }
    requireLocal(Number.isSafeInteger(cash) && cash >= 0 && cash === line.cashAfter, 'LEDGER_CASH')
  }
  requireLocal(
    capital === receipt.capital &&
      cash === receipt.cash &&
      plans[0].cost + plans[1].cost === receipt.cost,
    'LEDGER_TOTALS',
  )
}

function count(plan: Plan, reason: string) {
  requireLocal(/^[A-Z][A-Z0-9_]+$/.test(reason), 'REASON')
  plan.reasons[reason] = (plan.reasons[reason] ?? 0) + 1
}
function scan(plan: Plan, trace: ScanTrace) {
  requireLocal(
    trace.checkedBefore === plan.checked && trace.checkedAfter >= trace.checkedBefore,
    'SCAN_CURSOR',
  )
  plan.scans++
  if (trace.truncated) plan.truncated++
  if (trace.checkedAfter > trace.checkedBefore) plan.advanced++
  plan.checked = trace.checkedAfter
  if (trace.status === 'BLOCKED') plan.blocked++
  else if (trace.status === 'BACKLOG') plan.backlog++
  else if (trace.status === 'SCANNED' && !trace.newRows) plan.empty++
  if (trace.reason || trace.status !== 'SCANNED') count(plan, trace.reason ?? trace.status)
  for (const e of trace.events) {
    if (fillCodes.has(e.result) || e.result === 'PLAN_BLOCKED') continue
    count(plan, e.result)
    if (trace.status === 'SCANNED' && e.result !== 'SETTLED') plan.skips++
  }
}

const feed = (t: ScanTrace) => (t.feed === 'wallet-activity' ? 'public-activity-v1' : t.feed)

// Reconcile one completed or interrupted pulse in the caller's transaction.
// Only a SCANNED receipt can consume committed history. Rows written by an
// aborted calculation are evidence of attempts, never ledger fills.
export function collect(db: DatabaseSync, m: Metrics, targets: string[], expected?: string) {
  const channels = new Map<number, Plan[]>()
  for (const p of m.plans) channels.set(p.slot, [...(channels.get(p.slot) ?? []), p])
  const cursor = new Map<number, number>()
  const prior = m.history
  const next = db.prepare(
    'SELECT id,recorded,entries FROM paper_history WHERE owner=? AND id>? ORDER BY id LIMIT 1',
  )
  const seen = db.prepare('SELECT followers FROM mac_sources WHERE wallet=? AND channel=? AND ref=?')
  const remember = db.prepare(`INSERT INTO mac_sources VALUES(?,?,?,?)
    ON CONFLICT(wallet,channel,ref) DO UPDATE SET followers=followers|excluded.followers`)
  const delay = db.prepare(`INSERT INTO mac_delays VALUES(?,?,?,1)
    ON CONFLICT(wallet,channel,lag) DO UPDATE SET n=n+1`)
  const pending = db.prepare('INSERT INTO mac_pending(slot,pulse,claim,event) VALUES(?,?,?,?)')
  const closed = db.prepare('DELETE FROM mac_pending WHERE slot=? AND pulse=? RETURNING claim')
  let historyRows = 0
  let pulse = expected
  function ledger(plan: Plan, trace: ScanTrace, entries: RecordLine[], at: number) {
    const wallet = targets.indexOf(plan.wallet)
    const channel = Number(plan.feed === 'orders-v1')
    const bit = 1 << Math.floor((plan.slot - 1) / 10)
    requireLocal(wallet >= 0 && trace.ledgerRows === entries.length, 'LEDGER_COUNT')
    const events = new Map(trace.events.filter((e) => e.sourceRef).map((e) => [e.sourceRef, e]))
    let executions = 0
    for (const entry of entries) {
      requireLocal(
        Number.isSafeInteger(entry.gain) && Number.isSafeInteger(plan.gain + entry.gain),
        'GAIN',
      )
      plan.gain += entry.gain
      if (!fills.has(entry.action)) continue
      requireLocal(
        entry.sourceId &&
          entry.sourceAt &&
          Number.isSafeInteger(entry.sourceAt) &&
          entry.sourceAt <= at &&
          (entry.shares ?? 0) > 0,
        'LEDGER_SOURCE',
      )
      const lag = at - entry.sourceAt
      const digest = createHash('sha256').update(entry.sourceId).digest()
      const event = events.get('sha256:' + digest.toString('base64'))
      // Receipt size limits can omit individual decisions. Retain that
      // diagnostic explicitly and still require a matching committed batch.
      requireLocal(
        event
          ? event.sourceAt === entry.sourceAt && event.result === fills.get(entry.action)
          : trace.truncated,
        'LEDGER_EVENT',
      )
      const known = seen.get(wallet, channel, digest)
      requireLocal(!known || !(Number(known.followers) & bit), 'DUPLICATE_FILL')
      if (!known) plan.unique++
      remember.run(wallet, channel, digest, bit)
      delay.run(wallet, channel, lag)
      if (entry.action === buy) plan.buys++
      else plan.sells++
      if (lag <= 60) plan.timely++
      executions++
    }
    requireLocal(executions === trace.followFills, 'LEDGER_FILLS')
  }

  const rows = db.prepare(`SELECT e.*,t.slot FROM paper_test_events e JOIN paper_test_accounts t
     ON e.owner=t.owner WHERE e.id>? ORDER BY e.id`)
  for (const raw of rows.iterate(m.event)) {
    const row = raw as Row
    const { id, slot, owner, recorded, kind, payload } = row
    m.event = id
    const data = JSON.parse(payload)
    const c: Claim = kind === 'CLAIMED' ? data : data.claim
    requireLocal(c && c.wake === 'paper-clock' && c.pulseId && (!pulse || pulse === c.pulseId), 'WAKE')
    pulse = c.pulseId
    if (kind === 'CLAIMED') {
      requireLocal(c.claimed === recorded && c.due <= recorded && c.lease > recorded, 'CLAIM')
      pending.run(slot, pulse, payload, id)
      m.claims++
      continue
    }
    const original = closed.get(slot, pulse)
    requireLocal(original && isDeepStrictEqual(JSON.parse(String(original.claim)), c), 'CLAIM_RESULT')
    const plans = channels.get(slot)
    requireLocal(plans?.length === 2, 'PLANS')
    const receipt: Receipt = data
    if (kind === 'FAILED' || kind === 'LOST') {
      if (kind === 'FAILED') m.failed++
      else m.lost++
      for (const plan of plans) count(plan, receipt.reason ?? kind)
      continue
    }
    requireLocal(
      kind === 'SCANNED' &&
        receipt.revision === c.revision + 1 &&
        receipt.traces.length === 2 &&
        Number.isSafeInteger(receipt.entries) &&
        receipt.entries >= 0,
      'RECEIPT',
    )
    const lines: RecordLine[] = []
    while (lines.length < receipt.entries) {
      const h = next.get(owner, cursor.get(slot) ?? prior)
      requireLocal(h && h.recorded === recorded, 'HISTORY')
      const batch = JSON.parse(String(h.entries))
      requireLocal(
        Array.isArray(batch) && batch.length > 0 && lines.length + batch.length <= receipt.entries,
        'HISTORY',
      )
      lines.push(...batch)
      cursor.set(slot, Number(h.id))
      m.history = Math.max(m.history, Number(h.id))
      historyRows++
    }
    cashFlow(plans, lines, receipt)
    let matched = 0
    for (const plan of plans) {
      const trace = receipt.traces.find((t) => feed(t) === plan.feed && t.address === plan.wallet)
      requireLocal(trace, 'TRACE')
      scan(plan, trace)
      const relevant = lines.filter(
        (line) => line.target === key({ source: 'wallet', name: '', address: plan.wallet }),
      )
      matched += relevant.length
      ledger(plan, trace, relevant, recorded)
    }
    requireLocal(
      matched === lines.length && receipt.realized === plans[0].gain + plans[1].gain,
      'LEDGER_BALANCE',
    )
    m.scanned++
  }
  requireLocal(
    db.prepare('SELECT count(*) AS n FROM paper_history WHERE id>?').get(prior)?.n === historyRows,
    'EXTRA_HISTORY',
  )
  return pulse
}

export function latencies(db: DatabaseSync, m: Metrics, targets: string[]): Latency[] {
  const rows: Latency[] = []
  const bins = db.prepare(
    `SELECT lag,sum(n) AS n FROM mac_delays WHERE channel=? AND (?=-1 OR wallet=?) GROUP BY lag ORDER BY lag`,
  )
  for (const [channel, feed] of ['public-activity-v1', 'orders-v1'].entries()) {
    for (const [index, wallet] of [...targets, 'ALL'].entries()) {
      const group = m.plans.filter((p) => p.feed === feed && (wallet === 'ALL' || p.wallet === wallet))
      const n = group.reduce((s, p) => s + p.buys + p.sells, 0)
      const unique = group.reduce((s, p) => s + p.unique, 0)
      const timely = group.reduce((s, p) => s + p.timely, 0)
      const item: Latency = { wallet, feed, n, unique, timely, p50: null, p95: null, max: null }
      let total = 0
      for (const b of bins.iterate(channel, wallet === 'ALL' ? -1 : index, index)) {
        total += Number(b.n)
        if (total >= Math.ceil(n * 0.5)) item.p50 ??= Number(b.lag)
        if (total >= Math.ceil(n * 0.95)) item.p95 ??= Number(b.lag)
        item.max = Number(b.lag)
      }
      requireLocal(total === n, 'DELAY_COUNT')
      rows.push(item)
    }
  }
  return rows
}
