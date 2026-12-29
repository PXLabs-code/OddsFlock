import { loadBacklog, saveBacklog, maxReplayPages } from '@/features/copy-trading/backlog'
import { type Depth, bookTime, side } from './depth'
import { key, type Fill } from '@/types/model'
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
import { walletPage, agentPage, quotes, retryAfter } from '@/services/markets/sources'
import { json } from '@/services/polymarket/source'
import { toMicro } from '@/lib/metrics'
import { unique } from '@/features/copy-trading/simulation'
import { seconds, SnapshotStore } from '@/services/cache/store'
import type { Database } from '@/database/store'
import { load, type Stored } from '@/features/reconciliation/publications'
import { ticket, validTape, tapeAfter } from '@/features/reconciliation/signals'
import { orderWarning, requireCoverage } from './signal-readiness'
import { type PlanTrace, type ScanTrace, TraceBatch } from './scan-trace'
export type { ScanTrace } from './scan-trace'

async function publicData(url: string, body?: string, failed?: (status: number) => void) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' },
    body,
    redirect: 'manual',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) failed?.(response.status)
  return (await json(response)).payload
}

type Checkpoint = () => Promise<void>
async function inventory(user: string, checkpoint?: Checkpoint, trace?: PlanTrace) {
  if (trace) trace.row.inventoryStartedAt = seconds()
  const after = new Map<string, number>()
  const cursors = new Set<string>()
  const params = new URLSearchParams({ user, status: 'OPEN', limit: '250' })
  for (let i = 0; i < 5; i++) {
    await checkpoint?.()
    const result = (await publicData(
      'https://data-api.polymarket.com/v2/positions?' + params,
      undefined,
      trace ? (code) => (trace.row.inventoryHttp = code) : undefined,
    )) as {
      data: Array<{ proxy_wallet: string; token_id: string; current_size: number }>
      pagination: { has_more?: boolean; next_cursor: string | null }
    }
    if (!Array.isArray(result.data) || result.data.length > 250) throw Error('INVENTORY')
    for (const r of result.data) {
      if (
        r.proxy_wallet.toLowerCase() !== user ||
        !Number.isFinite(r.current_size) ||
        r.current_size < 0 ||
        typeof r.token_id !== 'string' ||
        !/^[1-9]\d{0,89}$/.test(r.token_id) ||
        after.has(r.token_id)
      )
        throw Error('INVENTORY')
      after.set(r.token_id, toMicro(r.current_size))
    }
    const { next_cursor: cursor, has_more: more } = result.pagination
    if (more !== undefined && more !== !!cursor) break
    if (cursor === null) return after
    if (
      typeof cursor !== 'string' ||
      !cursor ||
      cursor.length > 4096 ||
      !result.data.length ||
      cursors.has(cursor)
    )
      break
    cursors.add(cursor)
    params.set('cursor', cursor)
  }
  throw Error('INCOMPLETE')
}

export { quoteLifetime }
const fresh = (at: number) => at >= seconds() - quoteLifetime && at <= seconds() + 15
export async function marketQuotes(ids: string[], checkpoint?: Checkpoint, trace?: TraceBatch) {
  const assets = [...new Set(ids)]
  const result = new Map<string, Quote>()
  for (let i = 0; i < assets.length; i += 25) {
    await checkpoint?.()
    const batch = assets.slice(i, i + 25)
    // Never use a source trade price or a midpoint for a simulated execution.
    const raw = await publicData(
      'https://clob.polymarket.com/books',
      JSON.stringify(batch.map((token_id) => ({ token_id }))),
      trace ? (code) => trace.bookError(batch, code) : undefined,
    ).catch((error: unknown) => {
      trace?.bookError(batch, undefined, error)
      return null
    })
    if (Array.isArray(raw)) {
      const observed = new Set<string>()
      for (const r of raw as Depth[]) {
        if (!r || !batch.includes(r.asset_id)) continue
        if (!Array.isArray(r.asks) || !Array.isArray(r.bids)) {
          trace?.issues.set(r.asset_id, 'INVALID')
          continue
        }
        const observedAt = bookTime(r.timestamp)
        if (observedAt === null || !fresh(observedAt)) {
          trace?.issues.set(r.asset_id, observedAt === null ? 'INVALID' : 'STALE')
          continue
        }
        if (observed.has(r.asset_id)) {
          trace?.issues.set(r.asset_id, 'INVALID')
          result.delete(r.asset_id)
          continue
        }
        observed.add(r.asset_id)
        const asks = side(r.asks, true),
          bids = side(r.bids, false)
        if (asks.length && bids.length && bids[0].price > asks[0].price) {
          trace?.issues.set(r.asset_id, 'INVALID')
          continue
        }
        result.set(r.asset_id, { asks, bids, observedAt, payout: null })
      }
    } else if (trace && raw !== null) for (const id of batch) trace.issues.set(id, 'INVALID')
    const missing = batch.filter((id) => !result.get(id)?.bids.length || !result.get(id)?.asks.length)
    if (missing.length) {
      const marks = await quotes(missing, false, checkpoint)
      for (const [id, mark] of marks)
        if (mark.payout !== null)
          result.set(id, { asks: [], bids: [], payout: mark.payout, observedAt: seconds() })
    }
  }
  for (const [id, q] of result) {
    if (q.payout === null && !fresh(q.observedAt!)) {
      trace?.issues.set(id, 'STALE')
      result.delete(id)
    }
  }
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
function saleInventoryScope(plan: Strategy, rows: Fill[], incoming: Set<string>) {
  const scope = new Map<string, string>()
  for (const row of rows) {
    if (row.side !== 'SELL' || !incoming.has(row.id) || !ruleAt(plan, row.at).rules.sync) continue
    if (!row.asset || !row.condition || !/^0x[0-9a-f]{64}$/.test(row.condition)) return
    scope.set(row.asset, row.condition)
  }
  for (const { asset, condition } of rows)
    if (asset && scope.has(asset) && scope.get(asset) !== condition) throw Error('AMBIGUOUS')
  if (scope.size && new Set(scope.values()).size <= 20) return scope
}

const signalPages = 10
export type SignalHead = Pick<Stored, 'stream' | 'generation' | 'cutoff' | 'expires' | 'digest'>
async function recent(
  plan: Strategy,
  checkpoint?: Checkpoint,
  db?: Database,
  remember?: (head: SignalHead) => void,
  trace?: PlanTrace,
  held?: Set<string>,
) {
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
  const currentInventory = (scope?: ReadonlyMap<string, string>) => {
    if (!plan.activityVersion) return inventory(plan.target.address, checkpoint, trace)
    if (trace) trace.row.inventoryConditions = scope ? new Set(scope.values()).size : 0
    return getActivityInventory(plan.target.address, checkpoint, trace, scope)
  }
  const tape = await loadBacklog(plan)
  const cutoff = Math.max(plan.since, plan.checked - overlap)
  const list = tape.rows
  const cursors = new Set(tape.cursors)
  let cursor = tape.cursors.at(-1) ?? ''
  const until = tape.until || seconds()
  tape.until = until
  if (trace) {
    trace.row.cutoff = until
    if (plan.target.source === 'wallet') trace.row.coverageStart = cutoff
    trace.page(list, true)
  }
  for (let i = 0; i < signalPages; i++) {
    await checkpoint?.()
    if (trace) trace.row.sourceStartedAt ??= seconds()
    const page =
      plan.target.source === 'wallet'
        ? await walletPage(plan.target.address, cursor, false, undefined, { start: cutoff, end: until })
        : await agentPage(plan.target.address, cursor || until + ':0', checkpoint)
    trace?.page(page.rows, false, page.at)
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
  // A complete, filtered inventory is sufficient when every incoming sync
  // sale has a known market. A staged replay must keep the snapshot at its
  // original cutoff. Never substitute a later filtered read for that snapshot.
  const scope =
    sales && plan.activityVersion && !tape.inventory
      ? saleInventoryScope(plan, rows, incoming)
      : undefined
  const remaining = !sales
    ? null
    : tape.inventory
      ? new Map(tape.inventory)
      : await currentInventory(scope)
  // Rebuild the source's inventory with *all* later trades, including those
  // already copied. Only the newly observed identities may hit the ledger.
  const result = signals(plan, rows, remaining).filter((e) => incoming.has(e.fill.id))
  // An absent public position cannot establish the seller's prior quantity.
  // No denominator is required when a sale cannot affect the user's balance:
  // no shares and no preceding buy for the same token in this batch.
  const exposure = plan.activityVersion ? new Set(held) : undefined
  for (const { fill, before } of result) {
    if (fill.side === 'BUY') {
      if (fill.asset) exposure?.add(fill.asset)
      continue
    }
    if (!ruleAt(plan, fill.at).rules.sync || before) continue
    if (exposure && fill.asset && !remaining?.has(fill.asset)) {
      if (exposure.has(fill.asset)) throw Error('INVENTORY_UNOBSERVED')
      continue
    }
    throw Error('INCOMPLETE_INVENTORY')
  }
  plan.checked = until
  delete plan.backlog
  return result
}

export function scan(
  a: Account,
  manual?: Lot,
  checkpoint?: Checkpoint,
  db?: Database,
  guards?: SignalHead[],
  traces?: ScanTrace[],
) {
  if (!traces || manual) return runScan(a, manual, checkpoint, db, guards)
  const batch = new TraceBatch(traces, a.plans.length)
  return runScan(a, manual, checkpoint, db, guards, batch).then(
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
) {
  const pending = new Map<Strategy, Strategy>()
  const used = new Map<Strategy, SignalHead>()
  const events: Signal[] = []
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
      const guard = quota
        ? async () => {
            await checkpoint?.()
            const at = seconds()
            const retryAt = Math.max(at + retryAfter(), await quota.pausedUntil(scope))
            if (retryAt > at) {
              if (current) current.row.retryAt = retryAt
              throw Error('UPSTREAM_COOLDOWN')
            }
          }
        : checkpoint
      try {
        const held = plan.activityVersion
          ? new Set(
              a.lots.filter((h) => h.target === key(plan.target) && h.shares > 0).map((h) => h.asset),
            )
          : undefined
        const incoming = await recent(next, guard, db, (head) => used.set(next, head), current, held)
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
        for (const e of incoming) events.push({ ...e, plan })
      } catch (error) {
        current?.block(error)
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
  const book = await marketQuotes(assets, checkpoint, trace)
  await checkpoint?.()
  for (const h of a.lots) {
    const q = book.get(h.asset)
    if (q && q.payout === null && q.observedAt! < h.marked && fresh(h.marked)) {
      trace?.issues.set(h.asset, 'STALE')
      book.delete(h.asset)
    }
  }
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
