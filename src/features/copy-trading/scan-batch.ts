// One instance per scheduler invocation. Never put an account, a lease,
// database operations or a caller's diagnostics in a shared promise.
import { seconds } from '@/services/cache/store'
import {
  readWalletEvents,
  readActivityInventory,
  retryAfter,
  walletPage,
} from '@/services/markets/sources'
import type { Page } from '@/types/model'
import {
  confirmedSales,
  type FinalSale,
  closedInventory,
  type ClosedPosition,
  type ClosedSale,
} from './closed-inventory'
import { quoteLifetime, type Quote } from './engine'
import type { BookIssue } from './scan-trace'

export type InventoryPage = {
  rows: [token: string, amount: number, condition?: string][]
  next: string | null
}
export type BookObservation = {
  quote?: Quote
  issue?: BookIssue
  http?: number
  invalidLevel?: boolean
}

const counters = () => ({ requests: 0, shared: 0, sharedOk: 0, expired: 0, failed: 0 })
type Counter = ReturnType<typeof counters>
type Slot<T> = { id: number; since: number; task: Promise<T> }
const maxAge = 15
const alive = (since: number, now: number) => now >= since && now - since < maxAge

// Cache only compact projections. The caller keeps its own cursor history,
// ownership checks, mutable balances and admission/watermark logic.
function pages<T>(limit: number, count: Counter) {
  const cache = new Map<string, Slot<T>>()
  return (key: string, fetchPage: () => Promise<T>) => {
    const now = seconds()
    const hit = cache.get(key)
    if (hit && alive(hit.since, now)) {
      count.shared++
      return {
        id: hit.id,
        task: hit.task.then((page) => {
          count.sharedOk++
          return page
        }),
      }
    }
    if (hit) count.expired++
    if (cache.size >= limit) cache.delete(cache.keys().next().value!)
    const id = ++count.requests
    const task = fetchPage().catch((error: unknown) => {
      count.failed++
      if (cache.get(key)?.id === id) cache.delete(key)
      throw error
    })
    const slot = { id, since: now, task }
    cache.set(key, slot)
    return slot
  }
}

// Only the managed public feed needs to combine staggered activations.
export function createScanBatch(projectWindows = true) {
  const cutoff = seconds()
  const counts = { activity: counters(), inventory: counters(), books: counters() }
  const activity = pages<Page>(16, counts.activity)
  const positions = pages<InventoryPage>(10, counts.inventory)
  const confirmations = pages<Set<string>>(10, counts.activity)
  const closed = pages<Map<string, ClosedPosition>>(10, counts.inventory)
  const books = new Map<string, Slot<BookObservation> & { validThrough?: number }>()

  return {
    cutoff,
    // Requests count source calls (including any lower-level cache hits).
    // For books a request is a POST group, shares and expiry are per asset.
    stats: () => structuredClone(counts),
    async activity(
      user: string,
      cursor: string,
      start: number,
      end: number,
      checkpoint?: () => Promise<void>,
    ) {
      const read = (from: number) => {
        if (retryAfter()) throw Error('UPSTREAM_COOLDOWN')
        return activity(JSON.stringify([user, from, end, cursor]), () =>
          walletPage(user, cursor, false, undefined, { start: from, end }),
        ).task
      }
      // First scans often have slightly different activation times. Project
      // only a fully validated terminal page, never a foreign window's cursor.
      const wide = Math.max(1, cutoff - 300)
      if (projectWindows && !cursor && end === cutoff && start > wide) {
        const page = await read(wide)
        if (!page.next)
          return structuredClone({ ...page, rows: page.rows.filter((row) => row.at >= start) })
        await checkpoint?.()
      }
      return structuredClone(await read(start))
    },
    // Chain each cursor to its exact predecessor. A restarted first page
    // cannot splice in an older continuation, even if its cursor is reused.
    inventory(until: number) {
      let parent = 0
      return async (params: URLSearchParams, load: () => Promise<InventoryPage>) => {
        if (retryAfter()) throw Error('UPSTREAM_COOLDOWN')
        const key = JSON.stringify([until, parent, params.toString()])
        const slot = positions(key, load)
        parent = slot.id
        return slot.task
      }
    },
    async confirm(user: string, sales: ReadonlyMap<string, FinalSale>) {
      if (retryAfter()) throw Error('UPSTREAM_COOLDOWN')
      const entries = Array.from(
        sales,
        ([token, { condition, at, size, hash }]) => [token, { condition, at, size, hash }] as const,
      ).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const slot = confirmations(JSON.stringify([user, entries]), () =>
        confirmedSales(user, new Map(entries), readWalletEvents),
      )
      return new Set(await slot.task)
    },
    async closed(until: number, user: string, sales: ReadonlyMap<string, ClosedSale>) {
      if (retryAfter()) throw Error('UPSTREAM_COOLDOWN')
      if (!Number.isSafeInteger(until) || until <= 0 || !sales.size || sales.size > 1000)
        throw Error('INVENTORY')
      // CLOSED matches the last economic event, not just a market query.
      // Snapshot every input before joining. Neither a caller's mutable sale
      // nor the raw positions response belongs in the batch cache.
      const entries = Array.from(sales, ([token, { condition, at, size }]) => {
        if (!Number.isSafeInteger(at) || at > until) throw Error('INVENTORY')
        return [token, { condition, at, size }] as const
      }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const key = JSON.stringify([until, user, entries])
      const slot = closed(key, () => closedInventory(user, new Map(entries), readActivityInventory))
      return structuredClone(await slot.task)
    },
    async books(ids: string[], load: (ids: string[]) => Promise<Map<string, BookObservation>>) {
      const now = seconds()
      const count = counts.books
      const waiting = new Map<string, Promise<BookObservation>>()
      const missing: string[] = []
      for (const id of ids) {
        const slot = books.get(id)
        if (slot && alive(slot.since, now) && (slot.validThrough ?? Infinity) >= now) {
          count.shared++
          waiting.set(
            id,
            slot.task.then((row) => {
              if (row.quote && row.quote.observedAt! + quoteLifetime >= seconds()) count.sharedOk++
              return row
            }),
          )
        } else {
          if (slot) count.expired++
          missing.push(id)
        }
      }
      if (missing.length) {
        const group = ++count.requests
        const request = load(missing).then((rows) => {
          if (missing.some((id) => !rows.get(id)?.quote)) count.failed++
          return rows
        })
        for (const id of missing) {
          const task = request.then((rows) => {
            const row = rows.get(id) ?? {}
            const slot = books.get(id)
            if (slot?.id === group) {
              const q = row.quote
              // Oversize books can serve current waiters, but never stay
              // resident for the rest of the tick.
              if (!q || q.bids.length + q.asks.length > 256) books.delete(id)
              else slot.validThrough = q.observedAt! + quoteLifetime
            }
            return row
          })
          if (books.size >= 128) books.delete(books.keys().next().value!)
          books.set(id, { id: group, since: now, task })
          waiting.set(id, task)
        }
      }
      const result = new Map<string, BookObservation>()
      await Promise.all(
        ids.map(async (id) => {
          // Paper executions consume depth. Never share those mutable levels.
          result.set(id, structuredClone(await waiting.get(id)!))
        }),
      )
      return result
    },
  }
}

export type ScanBatch = ReturnType<typeof createScanBatch>
