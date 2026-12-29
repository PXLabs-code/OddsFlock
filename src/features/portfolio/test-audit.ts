// Private receipts for explicitly enrolled, expiring test accounts. Nothing from
// these rows is returned by the public clock, discovery API or activity feed.
import type { Database } from '@/database/store'
import { error, result } from '@/features/auth/session'
import type { Account, RecordLine } from '@/features/copy-trading/engine'
import { seconds } from '@/services/cache/store'

export type Session = { owner: string; site: string; digest: string }
export const activeSession =
  'EXISTS (SELECT 1 FROM paper_sessions WHERE owner=? AND digest=? AND origin=? AND expires>?)'
export const credentials = (s: Session) => [s.owner, s.digest, s.site, seconds()]
export const dedicated = (owner: string) => owner.startsWith('test:')
export const liveTest = `EXISTS (SELECT 1 FROM paper_test_accounts t WHERE t.owner=paper_accounts.owner AND t.expires>?)
 AND NOT EXISTS (SELECT 1 FROM paper_test_events e WHERE e.owner=paper_accounts.owner AND e.kind='STOPPED')`

export type Receipt = {
  kind: 'FOLLOW' | 'SCANNED' | 'PAUSE' | 'REMOVE' | 'ADJUST' | 'CLOSE' | 'STOPPED'
  payload: Record<string, unknown>
}
// The activity replay and order tape are both bounded. Keep a final byte
// guard for future trace fields so diagnostics cannot overflow a D1 row,
// including the failure path. A trimmed trace is never considered complete.
const encoder = new TextEncoder()
const receiptBudget = 1_400_000
export function encodeReceipt(payload: Record<string, unknown>) {
  const raw = JSON.stringify(payload)
  if (encoder.encode(raw).length <= receiptBudget) return raw
  if (!Array.isArray(payload.traces) || !payload.traces.length) throw Error('FULL')
  const traces = payload.traces.map((t) => ({ ...t }))
  for (;;) {
    const longest = traces.reduce((a, b) => (b.events.length > a.events.length ? b : a))
    if (!longest.events.length) throw Error('FULL')
    longest.events = longest.events.slice(0, Math.floor(longest.events.length / 2))
    longest.truncated = true
    const shortened = JSON.stringify({ ...payload, traces })
    if (encoder.encode(shortened).length <= receiptBudget) return shortened
  }
}

// The batch_id check ties the receipt to the exact account mutation. An
// optimistic-lock miss writes neither a history entry nor a success event.
export function committedEvent(
  db: Database,
  owner: string,
  batchId: string,
  at: number,
  receipt: Receipt,
) {
  return db
    .prepare(
      `INSERT INTO paper_test_events(owner,recorded,kind,payload)
    SELECT owner,?,?,? FROM paper_accounts WHERE owner=? AND batch_id=?`,
    )
    .bind(at, receipt.kind, encodeReceipt(receipt.payload), owner, batchId)
}

export function ledgerTotals(a: Account) {
  return {
    capital: a.capital,
    cash: a.cash,
    realized: a.realized,
    cost: a.lots.reduce((n, l) => n + l.cost, 0),
    positions: a.lots.length,
  }
}
export function planState(a: Account) {
  return a.plans.map((p) => ({
    address: p.target.address,
    feed: p.signalVersion ?? p.activityVersion,
    since: p.since,
    checked: p.checked,
    paused: p.paused,
    backlog: !!p.backlog,
    warning: !!p.warning,
    version: p.version,
  }))
}

export async function stopTest(db: Database, s: Session) {
  const id = crypto.randomUUID(),
    at = seconds()
  const [write, , stopped] = (await db.batch([
    db
      .prepare(
        `UPDATE paper_accounts SET due=0,lease=0,revision=revision+1,batch_id=?
      WHERE owner=? AND ` +
          activeSession +
          ' AND ' +
          liveTest +
          ' RETURNING revision',
      )
      .bind(id, s.owner, ...credentials(s), at),
    committedEvent(db, s.owner, id, at, { kind: 'STOPPED', payload: {} }),
    db.prepare("SELECT id FROM paper_test_events WHERE owner=? AND kind='STOPPED'").bind(s.owner),
  ])) as { results: unknown[] }[]
  return write.results.length || stopped.results.length
    ? result({ stopped: true })
    : error('请重新登录', 401)
}

type Snapshot = {
  run: string
  slot: number
  expires: number
  revision: number
  due: number
  lease: number
  failures: number
  stopped: number
  portfolio: string
}
type EventRow = { id: number; recorded: number; kind: string; payload: string; remaining: number }
type HistoryRow = { id: number; recorded: number; entries: string; remaining: number }

// Keep the large JSON out of the window sort. Select a contiguous prefix of
// ids before returning any payloads. Always let the first row make progress.
const eventPage = `WITH candidates AS (
  SELECT id,length(CAST(payload AS BLOB)) AS bytes FROM paper_test_events
  WHERE owner=? AND id>? ORDER BY id LIMIT 40
), bounds AS (
  SELECT id,row_number() OVER (ORDER BY id) AS rank,
    sum(bytes) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) AS total FROM candidates
)
SELECT e.id,e.recorded,e.kind,e.payload,
  EXISTS(SELECT 1 FROM paper_test_events n WHERE n.owner=e.owner AND n.id>e.id) AS remaining
FROM bounds b JOIN paper_test_events e ON e.id=b.id
WHERE b.rank=1 OR b.total<=1500000 ORDER BY e.id`
const historyPage = `SELECT h.id,h.recorded,h.entries,
  EXISTS(SELECT 1 FROM paper_history n WHERE n.owner=h.owner AND n.id>h.id) AS remaining
FROM paper_history h WHERE h.owner=? AND h.id>? ORDER BY h.id LIMIT 2`
const cursor = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
// Read-only POST so observing does not wake tick(). A single read transaction
// binds state, ordered diagnostics and ledger pages to this exact session.
export async function readTest(db: Database, s: Session, input: Record<string, unknown>) {
  const after = input.after ?? 0,
    historyAfter = input.historyAfter ?? 0
  if (!cursor(after) || !cursor(historyAfter)) return error('日志游标无效')
  const at = seconds()
  const [state, events, history] = (await db.batch([
    db
      .prepare(
        `SELECT t.run,t.slot,t.expires,a.revision,a.due,a.lease,a.failures,a.portfolio,
      EXISTS(SELECT 1 FROM paper_test_events e WHERE e.owner=a.owner AND e.kind='STOPPED') AS stopped
      FROM paper_accounts a JOIN paper_test_accounts t ON a.owner=t.owner
      WHERE a.owner=? AND t.expires>? AND ` + activeSession,
      )
      .bind(s.owner, at, ...credentials(s)),
    db.prepare(eventPage).bind(s.owner, after),
    db.prepare(historyPage).bind(s.owner, historyAfter),
  ])) as [{ results: Snapshot[] }, { results: EventRow[] }, { results: HistoryRow[] }]
  const row = state.results[0]
  if (!row) return error('请重新登录', 401)
  const { portfolio, stopped, ...data } = row
  const a: Account = JSON.parse(portfolio)
  return result({
    at,
    progress: { ...data, stopped: !!stopped, plans: planState(a), ...ledgerTotals(a) },
    events: events.results.map(({ id, recorded, kind, payload }) => ({
      id,
      recorded,
      kind,
      payload: JSON.parse(payload),
    })),
    history: history.results.map((h) => ({
      id: h.id,
      recorded: h.recorded,
      entries: (JSON.parse(h.entries) as RecordLine[]).map(
        ({
          at,
          target,
          action,
          price,
          amount,
          gain,
          shares,
          basis,
          sourceId,
          sourceAt,
          sourceShares,
          sourceBefore,
          eligibleShares,
          quoteAt,
          cashAfter,
          remaining,
          rulesVersion,
          asset,
          market,
        }) => ({
          at,
          target,
          action,
          price,
          amount,
          gain,
          shares,
          basis,
          sourceId,
          sourceAt,
          ...(action === '跟随卖出' || action === '跟随卖出 · 部分成交'
            ? { sourceShares, sourceBefore, eligibleShares }
            : {}),
          quoteAt,
          cashAfter,
          remaining,
          rulesVersion,
          asset,
          market,
        }),
      ),
    })),
    more: !!(events.results.at(-1)?.remaining || history.results.at(-1)?.remaining),
  })
}

const failureCodes = [
  'SCAN_DEADLINE',
  'LEASE_LOST',
  'UNBALANCED',
  'FULL',
  'SIGNAL_OR_ACCOUNT_CHANGED',
  'NO_QUOTE',
  'TEST_DISABLED',
]
export const scanFailure = (e: unknown) =>
  failureCodes.find((code) => e instanceof Error && e.message === code) ?? 'SCAN_ERROR'
