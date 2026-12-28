import { unit, key, type Fill } from '@/types/model'
import {
  type Account,
  type Signal,
  type Strategy,
  type Quote,
  type Lot,
  signals,
  applyScan,
} from '@/features/copy-trading/engine'
import { walletPage, agentPage, quotes } from '@/services/markets/sources'
import { json } from '@/services/polymarket/source'
import { toMicro } from '@/lib/metrics'
import { unique } from '@/features/copy-trading/simulation'
import { seconds } from '@/services/cache/store'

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

async function inventory(user: string) {
  const after = new Map<string, number>()
  const params = new URLSearchParams({ user, status: 'OPEN', limit: '250' })
  for (let i = 0; i < 5; i++) {
    const result = (await publicData('https://data-api.polymarket.com/v2/positions?' + params)) as {
      data: Array<{ proxy_wallet: string; token_id: string; current_size: number }>
      pagination: { has_more?: boolean; next_cursor: string | null }
    }
    for (const r of result.data) {
      if (
        r.proxy_wallet.toLowerCase() !== user ||
        !Number.isFinite(r.current_size) ||
        r.current_size < 0 ||
        !/^\d+$/.test(r.token_id) ||
        after.has(r.token_id)
      )
        throw Error('INVENTORY')
      after.set(r.token_id, toMicro(r.current_size))
    }
    if (result.pagination.next_cursor === null && !result.pagination.has_more) return after
    if (!result.pagination.next_cursor) break
    params.set('cursor', result.pagination.next_cursor)
  }
  throw Error('INCOMPLETE')
}

type BookLevel = { price: string; size: string }
type Depth = { asset_id: string; asks: BookLevel[]; bids: BookLevel[] }
function side(rows: BookLevel[], buy: boolean) {
  return rows
    .map((r) => ({ price: toMicro(Number(r.price)), size: toMicro(Number(r.size)) }))
    .filter((l) => l.price > 0 && l.price <= unit && l.size > 0)
    .sort((a, b) => (buy ? a.price - b.price : b.price - a.price))
}
export async function marketQuotes(ids: string[]) {
  const assets = [...new Set(ids)]
  const result = new Map<string, Quote>()
  for (let i = 0; i < assets.length; i += 25) {
    const batch = assets.slice(i, i + 25)
    // Never use a source trade price or a midpoint for a simulated execution.
    const raw = await publicData(
      'https://clob.polymarket.com/books',
      JSON.stringify(batch.map((token_id) => ({ token_id }))),
    ).catch(() => null)
    if (Array.isArray(raw)) {
      for (const r of raw as Depth[]) {
        if (!r || !batch.includes(r.asset_id) || !Array.isArray(r.asks) || !Array.isArray(r.bids))
          continue
        result.set(r.asset_id, { asks: side(r.asks, true), bids: side(r.bids, false), payout: null })
      }
    }
    const missing = batch.filter((id) => !result.get(id)?.bids.length || !result.get(id)?.asks.length)
    if (missing.length) {
      const marks = await quotes(missing)
      for (const [id, mark] of marks)
        if (mark.payout !== null) result.set(id, { asks: [], bids: [], payout: mark.payout })
    }
  }
  return result
}

async function recent(plan: Strategy) {
  const list: Fill[] = []
  const read =
    plan.target.source === 'wallet'
      ? (user: string, cursor: string) => walletPage(user, cursor, false)
      : agentPage
  const cutoff = Math.max(plan.since, plan.checked - 120)
  let cursor = '',
    until = 0
  for (let i = 0; i < 5; i++) {
    const page = await read(plan.target.address, cursor)
    until ||= page.at
    list.push(...page.rows)
    if (!page.next || (list.length && list[list.length - 1].at < cutoff)) break
    if (page.next === cursor || i === 4) throw Error('DENSE')
    cursor = page.next
  }
  if (until < plan.checked) return []
  const ids = new Set(plan.seen)
  const rows = unique(list).filter(
    (f) => f.at > plan.since && f.at >= cutoff && f.at <= until && !ids.has(f.id),
  )
  for (const f of rows) {
    if (plan.target.source === 'wallet') f.asset = f.token
    if (!f.asset) throw Error('UNKNOWN_ASSET')
  }
  const remaining =
    rows.some((f) => f.side === 'SELL') && plan.rules.sync ? await inventory(plan.target.address) : null
  const result = signals(plan, rows, remaining)
  plan.checked = until
  plan.seen = [...new Set(list.filter((f) => f.at >= until - 120 && f.at <= until).map((f) => f.id))]
  for (const id of Object.keys(plan.bursts)) if (plan.bursts[id].at < until - 240) delete plan.bursts[id]
  return result
}

export async function scan(a: Account, manual?: Lot) {
  const pending = new Map<Strategy, Strategy>()
  const events: Signal[] = []
  if (!manual) {
    for (const plan of a.plans) {
      if (plan.paused) continue
      const next = structuredClone(plan)
      try {
        const incoming = await recent(next)
        pending.set(plan, next)
        for (const e of incoming) events.push({ ...e, plan })
      } catch (error) {
        plan.warning =
          error instanceof Error && error.message === 'DENSE'
            ? '成交过密，已保留同步位置'
            : '行情暂不可用，稍后重试'
      }
    }
  }
  const assets = manual
    ? [manual.asset]
    : [...a.lots.map((h) => h.asset), ...events.map((e) => e.fill.asset!)]
  const book = await marketQuotes(assets)
  if (manual && !book.has(manual.asset)) throw Error('NO_QUOTE')
  // Missing order books must not advance the affected strategy past unpriced fills.
  for (const [plan, next] of pending) {
    if (events.some((e) => e.plan === plan && !book.has(e.fill.asset!))) {
      plan.warning = '盘口暂不可用，稍后重试'
      pending.delete(plan)
    } else Object.assign(plan, next, { warning: undefined })
  }
  const entries = applyScan(
    a,
    events.filter((e) => pending.has(e.plan)),
    book,
    seconds(),
    manual,
  )
  if (manual && entries.every((e) => e.action.startsWith('未成交'))) throw Error('NO_QUOTE')
  for (const p of a.plans)
    if (!p.paused && a.lots.some((l) => l.target === key(p.target) && !book.has(l.asset)))
      p.warning = '盘口暂不可用，稍后重试'
  return entries
}
