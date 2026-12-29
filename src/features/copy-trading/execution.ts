import { loadBacklog, saveBacklog, maxReplayPages } from '@/features/copy-trading/backlog'
import { type Depth, bookTime, side } from './depth'
import { key, type Fill, type Page } from '@/types/model'
import {
  type Account,
  type Signal,
  type Strategy,
  type Quote,
  type Lot,
  signals,
  ruleAt,
  retireGroups,
  applyScan,
  quoteLifetime,
} from '@/features/copy-trading/engine'
import { getActivityInventory } from './activity-inventory'
import {
  closedInventory,
  confirmedSales,
  type ClosedLeg,
  type ClosedPosition,
  type FinalSale,
} from './closed-inventory'
import { missing, type InventoryProof } from './sale-evidence'
import { saleReader } from './sale-polygon'
import {
  walletPage,
  agentPage,
  quotes,
  retryAfter,
  readWalletEvents,
  readActivityInventory,
  readBookDepth,
} from '@/services/markets/sources'
import { json } from '@/services/polymarket/source'
import { toMicro } from '@/lib/metrics'
import { unique } from '@/features/copy-trading/simulation'
import { seconds, SnapshotStore } from '@/services/cache/store'
import type { Database } from '@/database/store'
import { load, type Stored } from '@/features/reconciliation/publications'
import { ticket, validTape, tapeAfter } from '@/features/reconciliation/signals'
import { orderWarning, requireCoverage } from './signal-readiness'
import { type PlanTrace, type ScanTrace, TraceBatch } from './scan-trace'
import type { BookObservation, InventoryPage, ScanBatch } from './scan-batch'
export type { ScanTrace } from './scan-trace'
export { createScanBatch, type ScanBatch } from './scan-batch'

async function publicData(url: string, body?: string) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' },
    body,
    redirect: 'manual',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  return (await json(response)).payload
}

type Checkpoint = () => Promise<void>
function httpStatus(error: unknown) {
  const code = error instanceof Error && 'upstreamHttp' in error ? error.upstreamHttp : null
  return typeof code === 'number' && Number.isInteger(code) && code >= 300 && code <= 599
    ? code
    : undefined
}

async function legacyPage(params: URLSearchParams, guarded: boolean): Promise<InventoryPage> {
  const result = (
    guarded
      ? await readActivityInventory(params)
      : await publicData('https://data-api.polymarket.com/v2/positions?' + params)
  ) as {
    data: Array<{ proxy_wallet: string; token_id: string; current_size: number }>
    pagination: { has_more?: boolean; next_cursor: string | null }
  }
  if (!Array.isArray(result.data) || result.data.length > 250) throw Error('INVENTORY')
  const rows: InventoryPage['rows'] = []
  const user = params.get('user')
  for (const r of result.data) {
    if (
      r.proxy_wallet.toLowerCase() !== user ||
      !Number.isFinite(r.current_size) ||
      r.current_size < 0 ||
      typeof r.token_id !== 'string' ||
      !/^[1-9]\d{0,89}$/.test(r.token_id)
    )
      throw Error('INVENTORY')
    rows.push([r.token_id, toMicro(r.current_size)])
  }
  const { next_cursor: next, has_more: more } = result.pagination
  if (
    (more !== undefined && more !== !!next) ||
    (next !== null && (typeof next !== 'string' || !next || next.length > 4096 || !rows.length))
  )
    throw Error('INCOMPLETE')
  return { rows, next }
}

async function inventory(
  user: string,
  checkpoint?: Checkpoint,
  trace?: PlanTrace,
  shared?: ReturnType<ScanBatch['inventory']>,
) {
  if (trace) trace.row.inventoryStartedAt = seconds()
  const after = new Map<string, number>()
  const cursors = new Set<string>()
  const params = new URLSearchParams({ user, status: 'OPEN', limit: '250' })
  for (let i = 0; i < 5; i++) {
    await checkpoint?.()
    const task = shared ? shared(params, () => legacyPage(params, true)) : legacyPage(params, false)
    const { rows, next: cursor } = await task.catch((error: unknown) => {
      if (trace) trace.row.inventoryHttp = httpStatus(error) ?? null
      throw error
    })
    for (const [token, amount] of rows) {
      if (after.has(token)) throw Error('INVENTORY')
      after.set(token, amount)
    }
    if (cursor === null) return after
    if (cursors.has(cursor)) break
    cursors.add(cursor)
    params.set('cursor', cursor)
  }
  throw Error('INCOMPLETE')
}

export { quoteLifetime }
const fresh = (at: number) => at >= seconds() - quoteLifetime && at <= seconds() + 15
function discardStale(book: Map<string, Quote>, trace?: TraceBatch) {
  for (const [id, q] of book) {
    if (q.payout === null && !fresh(q.observedAt!)) {
      trace?.issues.set(id, 'STALE')
      book.delete(id)
    }
  }
}

// Only immutable public projections enter the scheduler's read batch.
// A malformed level on one asset cannot poison an unrelated joined asset.
async function observeBooks(ids: string[], guarded = true) {
  const result = new Map<string, BookObservation>()
  let raw: unknown
  try {
    raw = guarded
      ? await readBookDepth(ids)
      : await publicData(
          'https://clob.polymarket.com/books',
          JSON.stringify(ids.map((token_id) => ({ token_id }))),
        )
  } catch (error) {
    const issue = error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'ERROR'
    for (const id of ids) result.set(id, { issue, http: httpStatus(error) })
    return result
  }
  if (!Array.isArray(raw)) {
    if (raw !== null) for (const id of ids) result.set(id, { issue: 'INVALID' })
    return result
  }
  const observed = new Set<string>()
  for (const r of raw as Depth[]) {
    if (!r || !ids.includes(r.asset_id)) continue
    const id = r.asset_id
    const entry = result.get(id) ?? {}
    result.set(id, entry)
    if (!Array.isArray(r.asks) || !Array.isArray(r.bids)) {
      entry.issue = 'INVALID'
      continue
    }
    const observedAt = bookTime(r.timestamp)
    if (observedAt === null || !fresh(observedAt)) {
      entry.issue = observedAt === null ? 'INVALID' : 'STALE'
      continue
    }
    if (observed.has(id)) {
      entry.issue = 'INVALID'
      delete entry.quote
      continue
    }
    observed.add(id)
    try {
      const asks = side(r.asks, true),
        bids = side(r.bids, false)
      if (asks.length && bids.length && bids[0].price > asks[0].price) {
        entry.issue = 'INVALID'
        continue
      }
      entry.quote = { asks, bids, observedAt, payout: null }
    } catch (error) {
      if (!guarded) throw error
      entry.invalidLevel = true
    }
  }
  return result
}

export async function marketQuotes(
  ids: string[],
  checkpoint?: Checkpoint,
  trace?: TraceBatch,
  reads?: ScanBatch,
) {
  const assets = [...new Set(ids)]
  const result = new Map<string, Quote & { condition?: string }>()
  for (let i = 0; i < assets.length; i += 25) {
    await checkpoint?.()
    const batch = assets.slice(i, i + 25)
    // Never use a source trade price or a midpoint for a simulated execution.
    const rows = reads ? await reads.books(batch, observeBooks) : await observeBooks(batch, false)
    for (const [id, row] of rows) {
      if (row.invalidLevel) throw Error('BOOK_LEVEL')
      if (row.http) trace?.bookError([id], row.http)
      if (row.issue) trace?.issues.set(id, row.issue)
      if (row.quote) result.set(id, row.quote)
    }
    const missing = batch.filter((id) => !result.get(id)?.bids.length || !result.get(id)?.asks.length)
    if (missing.length) {
      const marks = await quotes(missing, false, checkpoint, true, trace?.observeSettlement)
      for (const [id, mark] of marks)
        if (mark.payout !== null && mark.observedAt !== undefined)
          result.set(id, {
            asks: [],
            bids: [],
            payout: mark.payout,
            observedAt: mark.observedAt,
            ...(mark.condition && { condition: mark.condition }),
          })
    }
  }
  discardStale(result, trace)
  return result
}

const overlap = 120
const encoder = new TextEncoder()
// Prefix the stable identity with event time. A temporarily missing row must
// survive until it can no longer be admitted by this plan's replay window.
async function compact(id: string, alwaysHash = false) {
  if (id.length <= 96 && !alwaysHash) return id
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(id))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}
async function admitted(plan: Strategy, recentRows: Fill[], until: number, trace?: PlanTrace) {
  const known = new Map<string, number>()
  for (const entry of plan.seen) {
    const split = entry.indexOf('#')
    const id = split > 0 ? entry.slice(split + 1) : entry
    const stable =
      plan.target.source === 'agent' && /^0x[0-9a-f]{64}_\d+$/i.test(id) ? id.toLowerCase() : id
    known.set(
      split > 0 ? stable : await compact(stable),
      split > 0 ? Number(entry.slice(0, split)) : plan.checked,
    )
  }
  const keys = await Promise.all(recentRows.map((f) => compact(f.id)))
  const incoming = new Set<string>()
  const missing = new Map(known)
  for (const [i, f] of recentRows.entries()) {
    const id = keys[i]
    if (!known.has(id)) incoming.add(f.id)
    else missing.delete(id)
    known.set(id, f.at)
  }
  if (trace) await trace.discover(recentRows, keys, incoming, (id) => compact(id, true))
  const toSell = recentRows.filter(
    (f) => incoming.has(f.id) && f.side === 'SELL' && ruleAt(plan, f.at).rules.sync,
  )
  if (toSell.length && [...missing.values()].some((at) => at >= toSell.at(-1)!.at)) {
    throw Error('INCOMPLETE_INVENTORY')
  }
  plan.seen = [...known].filter(([, at]) => at >= until - overlap).map(([id, at]) => at + '#' + id)
  return { incoming, sales: toSell.length }
}

// The official user+condition query accepts at most 20 different markets.
// Read the whole inventory for larger sets or nonstandard condition ids.
function saleInventoryScope(
  plan: Strategy,
  rows: Fill[],
  incoming: Set<string>,
  ties: ReadonlySet<string>,
  held?: ReadonlySet<string>,
) {
  const scope = new Map<string, string>()
  for (const row of rows) {
    if (row.side !== 'SELL' || !incoming.has(row.id) || !ruleAt(plan, row.at).rules.sync) continue
    if (!row.asset || !row.condition || !/^0x[0-9a-f]{64}$/.test(row.condition)) return
    scope.set(row.asset, row.condition)
  }
  // Narrow only a complete single page with known paper holdings. Keep
  // every token with a buy (even a replay), a tie or a late sale. Validate
  // all market bindings before dropping anything from the request.
  const needed = held && new Set(held)
  for (const { asset, condition, side, at, id } of rows) {
    if (!asset || !scope.has(asset)) continue
    if (scope.get(asset) !== condition) throw Error('AMBIGUOUS')
    if (side === 'BUY' || ties.has(asset + '/' + at) || (incoming.has(id) && at <= plan.checked))
      needed?.add(asset)
  }
  if (needed) for (const asset of scope.keys()) if (!needed.has(asset)) scope.delete(asset)
  // An empty map means no denominator is needed. Undefined means the
  // original full inventory walk is required.
  if (new Set(scope.values()).size <= 20) return scope
}

const signalPages = 10
type Candidate = Signal & {
  unobserved?: 'SALE' | 'TIED'
  checkClosed?: boolean
  earlier?: ClosedLeg[]
  series?: { lastAt: number; soldLater: number; laterCount: number }
}

// Bind an earlier sale to a candidate terminal balance only if the whole
// suffix can be independently checked. No allocation or watermark changes
// here. The unfiltered read must still confirm every leg and exclude other
// movements before any of these quantities can become evidence.
function linkClosedSeries(plan: Strategy, rows: Fill[], events: Candidate[], trace: ScanTrace) {
  if (
    trace.truncated ||
    trace.events.length !== events.length ||
    trace.events.some((e) => !e.sourceRef) ||
    events.length > 100
  )
    return
  for (const last of events) {
    if (!last.checkClosed) continue
    const { token, condition, at } = last.fill
    if (!condition) continue
    const group = events.filter((e) => e.fill.token === token && e.unobserved)
    if (group.length < 2 || group.length > 12 || group.at(-1) !== last) continue
    const start = group[0].fill.at
    if (
      start <= plan.checked ||
      at - start > 300 ||
      rows.filter((r) => r.token === token && r.at >= start).length !== group.length ||
      new Set(group.map((e) => e.fill.hash)).size !== group.length ||
      group.some(
        (e, i) =>
          e.unobserved !== 'SALE' ||
          e.fill.side !== 'SELL' ||
          e.fill.condition !== condition ||
          (i > 0 && e.fill.at <= group[i - 1].fill.at),
      )
    )
      continue
    // Amounts are positive integer microshares. Check the sum again once
    // the residual has been read, before exposing any intermediate result.
    if (!Number.isSafeInteger(group.reduce((n, e) => n + e.fill.size, 0))) continue
    last.earlier = group.slice(0, -1).map(({ fill }) => ({
      condition,
      hash: fill.hash,
      at: fill.at,
      size: fill.size,
    }))
    let soldLater = last.fill.size
    for (let i = group.length - 2; i >= 0; i--) {
      group[i].series = { lastAt: at, soldLater, laterCount: group.length - i - 1 }
      soldLater += group[i].fill.size
    }
  }
}
export type SignalHead = Pick<Stored, 'stream' | 'generation' | 'cutoff' | 'expires' | 'digest'>
async function recent(
  plan: Strategy,
  checkpoint?: Checkpoint,
  db?: Database,
  remember?: (head: SignalHead) => void,
  trace?: PlanTrace,
  held?: Set<string>,
  reads?: ScanBatch,
  firstActivity?: (start: number, end: number) => Promise<Page | undefined>,
): Promise<Candidate[]> {
  if (plan.signalVersion === 'orders-v1') {
    const wallet = plan.target.address
    if (trace) trace.row.sourceStartedAt = seconds()
    const [wire] = await load(db, [ticket(wallet)], seconds(), validTape)
    trace?.orders(wire)
    requireCoverage(wire, plan.checked)
    const rows = tapeAfter(wire.frame, wallet, plan.since, plan.checked, seconds())
    const { incoming } = await admitted(
      plan,
      wire.frame.body.rows.filter((r) => r.at > plan.since && r.at >= plan.checked - overlap).reverse(),
      wire.frame.cutoff,
      trace,
    )
    plan.checked = wire.frame.cutoff
    const { stream, generation, cutoff, expires } = wire.frame
    remember?.({ stream, generation, cutoff, expires, digest: wire.digest })
    return rows
      .filter((f) => incoming.has(f.id))
      .map((fill) => ({ fill, plan, before: fill.sourceBefore }))
  }
  const tape = await loadBacklog(plan)
  const cutoff = Math.max(plan.since, plan.checked - overlap)
  const list = tape.rows
  const cursors = new Set(tape.cursors)
  let singlePage = !plan.backlog
  let cursor = tape.cursors.at(-1) ?? ''
  const now = seconds()
  // A cursor always belongs to its original range. A strategy activated or
  // checked after this tick began must never have its watermark rewound.
  const until =
    tape.until ||
    (reads &&
    plan.target.source === 'wallet' &&
    reads.cutoff <= now &&
    reads.cutoff >= Math.max(plan.since, plan.checked)
      ? reads.cutoff
      : now)
  tape.until = until
  const currentInventory = (scope?: ReadonlyMap<string, string>) => {
    const shared = reads?.inventory(until)
    if (!plan.activityVersion) return inventory(plan.target.address, checkpoint, trace, shared)
    if (trace) trace.row.inventoryConditions = scope ? new Set(scope.values()).size : 0
    return getActivityInventory(plan.target.address, checkpoint, trace, scope, shared)
  }
  if (trace) {
    trace.row.cutoff = until
    if (plan.target.source === 'wallet') trace.row.coverageStart = cutoff
    trace.page(list, true)
  }
  for (let i = 0; i < signalPages; i++) {
    let ready: Page | undefined
    // A completed page cannot satisfy a continuation or supply the
    // inventory of a staged batch. Always use the normal guard for those.
    if (firstActivity && singlePage && !cursor && i === 0 && plan.target.source === 'wallet')
      ready = await firstActivity(cutoff, until)
    else await checkpoint?.()
    if (trace) trace.row.sourceStartedAt ??= seconds()
    const page =
      ready ??
      (plan.target.source === 'wallet'
        ? reads
          ? await reads.activity(plan.target.address, cursor, cutoff, until, checkpoint)
          : await walletPage(plan.target.address, cursor, false, undefined, { start: cutoff, end: until })
        : await agentPage(plan.target.address, cursor || until + ':0', checkpoint))
    trace?.page(page.rows, false, page.at)
    if (page.next) singlePage = false
    if (page.rows.length && list.length && page.rows[0].at > list.at(-1)!.at) throw Error('DENSE')
    list.push(...page.rows)
    if (!page.next || (list.length && list[list.length - 1].at < cutoff)) break
    if (cursors.has(page.next) || cursors.size >= maxReplayPages - 1) throw Error('DENSE')
    cursors.add(page.next)
    tape.cursors.push(page.next)
    cursor = page.next
    if (i === signalPages - 1) {
      // Capture remaining shares on the same round as the newest page.
      // Later buys must not inflate the denominator for historical sales.
      if (!tape.inventory && (plan.rules.sync || plan.revisions?.some((r) => r.rules.sync)))
        tape.inventory = [...(await currentInventory())]
      plan.backlog = await saveBacklog(tape)
      return []
    }
  }
  if (until < plan.checked) throw Error('CLOCK')
  if (
    plan.target.source === 'wallet' &&
    (list.some((f) => f.ambiguous || f.unverified) || new Set(list.map((f) => f.id)).size !== list.length)
  )
    throw Error('AMBIGUOUS')
  const rows = unique(list).filter((f) => f.at > plan.since && f.at >= cutoff && f.at <= until)
  for (const f of rows) {
    if (plan.target.source === 'wallet') f.asset = f.token
    if (!f.asset) throw Error('UNKNOWN_ASSET')
  }
  const { incoming, sales } = await admitted(plan, rows, until, trace)
  const times = new Set<string>(),
    ties = new Set<string>()
  if (plan.activityVersion && sales)
    for (const f of rows) {
      const stamp = f.token + '/' + f.at
      if (times.has(stamp)) ties.add(stamp)
      times.add(stamp)
    }
  // A complete, filtered inventory is sufficient when every incoming sync
  // sale has a known market. A staged replay must keep the snapshot at its
  // original cutoff. Never substitute a later filtered read for that snapshot.
  const scope =
    sales && plan.activityVersion && !tape.inventory
      ? saleInventoryScope(plan, rows, incoming, ties, singlePage ? held : undefined)
      : undefined
  const remaining =
    !sales || scope?.size === 0
      ? null
      : tape.inventory
        ? new Map(tape.inventory)
        : await currentInventory(scope)
  // Rebuild the source's inventory with *all* later trades, including those
  // already copied. Only the newly observed identities may hit the ledger.
  const result: Candidate[] = signals(plan, rows, remaining).filter((e) => incoming.has(e.fill.id))
  // An absent public position cannot establish the seller's prior quantity.
  // No denominator is required when a sale cannot affect the user's balance:
  // no shares and no preceding buy for the same token in this batch.
  const exposure = plan.activityVersion ? new Set(held) : undefined
  for (const signal of result) {
    const { fill, before } = signal
    if (fill.side === 'BUY') {
      if (fill.asset) exposure?.add(fill.asset)
      continue
    }
    if (!ruleAt(plan, fill.at).rules.sync || before) continue
    if (exposure && fill.asset && !remaining?.has(fill.asset)) {
      // Defer until the same market quote used by the ledger is available.
      // Neither the tentative cursor nor these fills are committed yet.
      if (exposure.has(fill.asset)) {
        signal.unobserved = ties.has(fill.token + '/' + fill.at) ? 'TIED' : 'SALE'
        // This is the only sale that may anchor a CLOSED balance. Include
        // replays and all later activity in this check.
        if (
          singlePage &&
          signal.unobserved === 'SALE' &&
          scope?.has(fill.asset) &&
          !rows.some((r) => r.token === fill.token && r.at > fill.at)
        )
          signal.checkClosed = true
      }
      continue
    }
    throw Error('INCOMPLETE_INVENTORY')
  }
  if (singlePage && plan.activityVersion && trace && sales > 1)
    linkClosedSeries(plan, rows, result, trace.row)
  plan.checked = until
  delete plan.backlog
  return result
}

// CLOSED can contain an exact nonzero residual and rows for other wallets.
// Only query a whole, attributable final sale with a usable live book. Keep
// the original two-witness path when this optional source provides no proof.
type CloseReader = (sales: Map<string, FinalSale>) => Promise<Map<string, ClosedPosition>>
function closureReader(
  user: string,
  until: number,
  guard?: Checkpoint,
  current?: PlanTrace,
  reads?: ScanBatch,
  quota?: SnapshotStore,
): CloseReader {
  return async (sales) => {
    const receipt: NonNullable<ScanTrace['closedInventory']> = {
      startedAt: seconds(),
      finishedAt: 0,
      requested: sales.size,
      candidates: 0,
      matched: 0,
      status: 'UNAVAILABLE',
      http: null,
    }
    if (current) current.row.closedInventory = receipt
    let reading = false
    try {
      await guard?.()
      reading = true
      const matched = reads
        ? await reads.closed(until, user, sales)
        : await closedInventory(user, sales, readActivityInventory)
      receipt.candidates = matched.size
      for (const [token, position] of matched) {
        const { earlier, size } = sales.get(token)!
        if (
          earlier &&
          (position.firstAt >= earlier[0].at ||
            !Number.isSafeInteger(earlier.reduce((n, leg) => n + leg.size, position.remaining + size)))
        )
          matched.delete(token)
      }
      if (matched.size) {
        reading = false
        await guard?.()
        reading = true
        const candidates = new Map([...matched.keys()].map((token) => [token, sales.get(token)!]))
        const confirmed = reads
          ? await reads.confirm(user, candidates)
          : await confirmedSales(user, candidates, readWalletEvents)
        for (const token of matched.keys()) if (!confirmed.has(token)) matched.delete(token)
      }
      receipt.status = 'COMPLETE'
      receipt.matched = matched.size
      return matched
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if ((!reading && code !== 'UPSTREAM_COOLDOWN') || code === 'LEASE_LOST' || code === 'SCAN_DEADLINE')
        throw error
      receipt.http = httpStatus(error) ?? null
      if (code === 'UPSTREAM_COOLDOWN' || receipt.http === 429) {
        receipt.status = 'COOLDOWN'
        const retry = retryAfter()
        const at = seconds()
        if (current) {
          if (receipt.http === 429) {
            current.row.cooldownSource = 'HTTP_429'
            current.row.cooldownCheckedAt = at
          } else if (!current.row.cooldownSource && retry) {
            current.row.cooldownSource = 'LOCAL'
            current.row.cooldownCheckedAt = at
          }
          if (retry) current.row.retryAt = Math.max(current.row.retryAt ?? 0, at + retry)
        }
        if (quota && retry) await quota.pauseSource('detail:wallet:follow', at + retry)
      } else if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
        receipt.status = 'TIMEOUT'
      } else if (code === 'INCOMPLETE_INVENTORY') receipt.status = 'INCOMPLETE'
      else if (code === 'INVENTORY') receipt.status = 'INVALID'
      return new Map()
    } finally {
      receipt.finishedAt = seconds()
    }
  }
}

export function scan(
  a: Account,
  manual?: Lot,
  checkpoint?: Checkpoint,
  db?: Database,
  guards?: SignalHead[],
  traces?: ScanTrace[],
  reads?: ScanBatch,
) {
  if (!traces || manual)
    return runScan(a, manual, checkpoint, db, guards, undefined, manual ? undefined : reads)
  const batch = new TraceBatch(traces, a.plans.length)
  return runScan(a, manual, checkpoint, db, guards, batch, reads).then(
    (entries) => {
      batch.finish(entries)
      return entries
    },
    (error: unknown) => {
      batch.finish(null, error)
      throw error
    },
  )
}

async function runScan(
  a: Account,
  manual?: Lot,
  checkpoint?: Checkpoint,
  db?: Database,
  guards?: SignalHead[],
  trace?: TraceBatch,
  reads?: ScanBatch,
) {
  const pending = new Map<Strategy, Strategy>()
  const closures = new Map<Strategy, CloseReader>()
  const used = new Map<Strategy, SignalHead>()
  const events: Candidate[] = []
  if (!manual) {
    for (const plan of a.plans) {
      const current = trace?.start(plan)
      if (plan.paused) continue
      await checkpoint?.()
      const next = structuredClone(plan)
      const quota = plan.activityVersion && db ? new SnapshotStore(db) : undefined
      const scope = 'detail:wallet:follow'
      // Public follow and discovery share the same data host. Check each
      // page, even across different Workers, without affecting the order tape.
      const checkSource = quota
        ? async (start?: number, end?: number) => {
            await checkpoint?.()
            const sharedUntil = await quota.pausedUntil(scope)
            const at = seconds()
            const localUntil = at + retryAfter()
            const retryAt = Math.max(localUntil, sharedUntil)
            if (retryAt > at) {
              const source = sharedUntil > at ? (localUntil > at ? 'BOTH' : 'SHARED') : 'LOCAL'
              if (current) {
                // No network fallback while paused. Only the dedicated
                // first-page path supplies a range. A miss must throw.
                if (reads && start !== undefined && end !== undefined) {
                  const ready = reads.readyActivity(plan.target.address, start, end)
                  if (ready) {
                    current.row.activityReuse = { source, checkedAt: at, until: retryAt }
                    current.row.sourceStartedAt = at
                    return ready
                  }
                }
                current.row.retryAt = retryAt
                current.row.cooldownCheckedAt = at
                current.row.cooldownSource = source
              }
              throw Error('UPSTREAM_COOLDOWN')
            }
            return undefined
          }
        : undefined
      const guard = checkSource
        ? async () => {
            await checkSource()
          }
        : checkpoint
      try {
        const held = plan.activityVersion
          ? new Set(a.lots.filter((h) => h.target === key(plan.target)).map((h) => h.asset))
          : undefined
        const incoming = await recent(
          next,
          guard,
          db,
          (head) => used.set(next, head),
          current,
          held,
          reads,
          plan.activityVersion === 'public-activity-v1' && current && reads ? checkSource : undefined,
        )
        if (next.backlog) {
          const previous = plan.backlog
          plan.backlog = next.backlog
          // Leave room for fills and checkpoints of unrelated strategies.
          if (encoder.encode(JSON.stringify(a)).length > 1250000) {
            plan.backlog = previous
            throw Error('DENSE')
          }
          plan.warning = '正在分批核对积压成交，核对完成前不执行该批跟单'
          if (current) current.row.status = 'BACKLOG'
          continue
        }
        pending.set(plan, next)
        if (plan.activityVersion && incoming.some((e) => e.checkClosed))
          closures.set(
            plan,
            closureReader(plan.target.address, next.checked, guard, current, reads, quota),
          )
        for (const e of incoming) events.push({ ...e, plan })
      } catch (error) {
        current?.block(error)
        if (current && plan.activityVersion && httpStatus(error) === 429) {
          current.row.cooldownSource = 'HTTP_429'
          current.row.cooldownCheckedAt = seconds()
        }
        if (quota && error instanceof Error && error.message === 'UPSTREAM_COOLDOWN') {
          const retryAt = seconds() + retryAfter()
          if (retryAt > seconds()) {
            if (current) current.row.retryAt = Math.max(current.row.retryAt ?? 0, retryAt)
            await quota.pauseSource(scope, retryAt)
          }
        }
        plan.warning = plan.signalVersion
          ? orderWarning(error instanceof Error ? error.message : '')
          : error instanceof Error && error.message === 'AMBIGUOUS'
            ? '成交标识冲突，保留同步位置'
            : error instanceof Error && error.message === 'DENSE'
              ? '成交过密，已保留同步位置'
              : '行情暂不可用，稍后重试'
      }
    }
  }
  const assets = manual
    ? [manual.asset]
    : [...a.lots.map((h) => h.asset), ...events.map((e) => e.fill.asset!)]
  const book = await marketQuotes(assets, checkpoint, trace, reads)
  await checkpoint?.()
  for (const h of a.lots) {
    const q = book.get(h.asset)
    if (q && q.payout === null && q.observedAt! < h.marked && fresh(h.marked)) {
      trace?.issues.set(h.asset, 'STALE')
      book.delete(h.asset)
    }
  }
  const gaps = events.filter((event) => event.unobserved)
  if (gaps.length) {
    const readSale = saleReader(reads, db)
    const closed = new Map<Strategy, Map<string, ClosedPosition>>()
    for (const [i, event] of gaps.entries()) {
      const { plan, fill } = event
      const q = book.get(fill.token)
      let proof: InventoryProof
      if (!q) proof = missing('NO_BOOK')
      else if (q.payout !== null) {
        // Reuse the verified settlement, including a zero payout. This is
        // not evidence that the source sold all of its shares.
        if (
          q.condition &&
          q.condition === fill.condition &&
          q.observedAt! >= fill.at &&
          !a.lots.some((lot) => lot.asset === fill.token && lot.market !== q.condition)
        )
          proof = { kind: 'SETTLED', payout: q.payout }
        else {
          book.delete(fill.token)
          proof = missing('INVALID')
        }
      } else if (event.unobserved === 'TIED') proof = missing('INVALID')
      else if (!pending.has(plan)) continue
      else {
        await checkpoint?.()
        const checkClosed = closures.get(plan)
        if ((event.checkClosed || event.series) && checkClosed && !closed.has(plan)) {
          const sales = new Map<string, FinalSale>()
          for (const e of gaps) {
            const { token, condition, at, size } = e.fill
            if (
              e.plan === plan &&
              e.checkClosed &&
              condition &&
              book.get(token)?.payout === null &&
              !a.lots.some((lot) => lot.asset === token && lot.market !== condition)
            )
              sales.set(token, {
                condition,
                at,
                size,
                hash: e.fill.hash,
                ...(e.earlier && { earlier: e.earlier }),
              })
          }
          if (sales.size) closed.set(plan, await checkClosed(sales))
        }
        const position = closed.get(plan)?.get(fill.token)
        if (event.series && position && position.lastAt === event.series.lastAt)
          proof = {
            kind: 'CLOSED_SERIES',
            ...position,
            ...event.series,
            sourceBefore: position.remaining + event.series.soldLater + fill.size,
            sourceShares: fill.size,
          }
        else if (event.checkClosed && position && position.lastAt === fill.at)
          proof = {
            kind: 'CLOSED_POSITION',
            ...position,
            sourceBefore: position.remaining + fill.size,
            sourceShares: fill.size,
          }
        else {
          const following = gaps
            .slice(i + 1, i + 4)
            .filter(
              (e) =>
                e.plan === plan &&
                e.unobserved === 'SALE' &&
                !((e.checkClosed || e.series) && closed.get(plan)?.has(e.fill.token)) &&
                book.get(e.fill.token)?.payout === null,
            )
            .map((e) => e.fill)
          proof = await readSale(plan.target.address, fill, following)
        }
      }
      trace?.inventory(plan, fill, proof)
      if (proof.kind === 'POLYGON' || proof.kind === 'CLOSED_POSITION' || proof.kind === 'CLOSED_SERIES')
        event.before = proof.sourceBefore
      if (proof.kind === 'UNOBSERVED') {
        pending.delete(plan)
        plan.warning = '卖出前持仓尚未核实，保留同步位置'
      }
    }
    await checkpoint?.()
  }
  // Neither a slow lease renewal nor independent evidence can extend a quote.
  discardStale(book, trace)
  trace?.quotes(events, book, a.lots)
  if (manual && !book.has(manual.asset)) throw Error('NO_QUOTE')
  // Missing order books must not advance the affected strategy past unpriced fills.
  for (const [plan, next] of pending) {
    if (events.some((e) => e.plan === plan && !book.has(e.fill.asset!))) {
      plan.warning = '盘口暂不可用，稍后重试'
      pending.delete(plan)
    } else {
      const head = used.get(next)
      if (head) guards?.push(head)
      Object.assign(plan, next, { warning: undefined, backlog: undefined })
    }
  }
  const entries = applyScan(
    a,
    events.filter((e) => pending.has(e.plan)),
    book,
    seconds(),
    manual,
    trace?.decision,
  )
  if (manual && entries.every((e) => e.action.startsWith('未成交'))) throw Error('NO_QUOTE')
  for (const p of a.plans) {
    if (manual) continue
    if (pending.has(p)) {
      // Consume the backlog before discarding burst and rule state.
      retireGroups(p, p.checked - overlap - 90)
      for (const h of a.lots) {
        if (h.target !== key(p.target) || !h.recentBuys) continue
        for (const t of Object.keys(h.recentBuys))
          if (Number(t) <= p.checked - overlap) delete h.recentBuys[t]
        if (!Object.keys(h.recentBuys).length) delete h.recentBuys
      }
      if (p.revisions) p.revisions = p.revisions.filter((r) => r.until >= p.checked - overlap)
    }
    if (!p.warning && a.lots.some((l) => l.target === key(p.target) && !book.has(l.asset)))
      p.warning = '盘口暂不可用，稍后重试'
    else if (p.paused && a.lots.every((l) => l.target !== key(p.target) || book.has(l.asset)))
      delete p.warning
  }
  if (a.limits) {
    const oldest = Math.min(...a.plans.filter((p) => !p.paused).map((p) => p.checked))
    a.limits = a.limits.filter((r) => r.until >= oldest - overlap)
  }
  return entries
}
