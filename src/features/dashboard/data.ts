import type { useCloud } from '@/features/auth/use-cloud'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  boardMaxAge,
  boardRefreshAt,
  windows,
  type Board,
  type Fill,
  key,
  type Page,
  type Source,
  type Target,
} from '@/types/model'
import { absorb, type Book, unique, simulateBook } from '@/features/copy-trading/simulation'

import { blank, parseSaved, mergeWatch, type Saved, type Watch } from '@/features/dashboard/saved'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { observations } from '@/features/trading/observations'
import type { Wire } from '@/features/reconciliation/publications'
import { localTrades, type Tape } from '@/features/reconciliation/signals'
import { checkedOrders, orderWarning, requireCoverage } from '@/features/copy-trading/signal-readiness'
import { requestSignal } from '@/lib/request-signal'

export const now = () => Math.floor(Date.now() / 1000)
export async function read<T>(
  params: Record<string, string>,
  signal?: AbortSignal,
  pass?: string,
): Promise<T> {
  const url =
    (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/api/v4/discover/?' + new URLSearchParams(params)
  const timeout = requestSignal(signal, 90000)
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, {
      cache: 'no-store',
      mode: 'same-origin',
      redirect: 'error',
      credentials: 'omit',
      signal: timeout,
      headers: { 'X-OddsFlock': 'discover', ...(pass ? { Authorization: 'Bearer ' + pass } : {}) },
    })
    const delay = Number(r.headers.get('Retry-After')) || 1
    if (
      (r.status === 202 ||
        (r.status === 503 && delay <= 20 && attempt < 35) ||
        ((params.action === 'positions' || params.action === 'pending') &&
          r.headers.get('X-Cache-Status') === 'refreshing' &&
          attempt < 6)) &&
      attempt < 48
    ) {
      await pause(timeout, Math.min(20000, delay * 1000))
      continue
    }
    if (!r.ok || r.status === 202) {
      if (r.status === 403) throw Error('LOCKED')
      throw Object.assign(Error('UNAVAILABLE'), {
        status: r.status,
        retry: Number(r.headers.get('Retry-After')) || 0,
      })
    }
    return r.json()
  }
}
export async function pause(signal: AbortSignal, delay: number) {
  signal.throwIfAborted()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, delay)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
  signal.throwIfAborted()
}
// Only retain public, completed rankings, never a partially fetched page or an alert.
const snapshots = new Map<string, Board>()
let preloadedAt = -Infinity
async function acceptPreload(b: Board) {
  const s = b?.source,
    w = b?.window
  if (
    !s ||
    !w ||
    !Object.hasOwn(windows, s) ||
    b.partial ||
    b.refreshing ||
    b.at > now() + 60 ||
    now() - b.at >= boardMaxAge ||
    !(await validSnapshot(b, s, w))
  )
    return
  const k = s + '/' + w
  if ((snapshots.get(k)?.at ?? 0) >= b.at) return
  snapshots.set(k, b)
  window.dispatchEvent(new CustomEvent('oddsflock:boards', { detail: k }))
}
async function preload() {
  if (now() - preloadedAt < 120) return
  preloadedAt = now()
  try {
    const list = await read<Board[]>({ action: 'preload' }, AbortSignal.timeout(8000))
    if (!Array.isArray(list) || list.length > 8) return
    // Verify each period independently. A stalled digest or malformed period
    // cannot delay a usable peer, and no extra HTTP request is needed.
    await Promise.allSettled(list.map(acceptPreload))
  } catch {
    /* The selected period has its own retry path. */
  }
}
async function rankedRead<T>(params: Record<string, string>, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read<T>(params, signal)
    } catch (error) {
      const { status, retry } = error as { status?: number; retry?: number }
      if (
        signal.aborted ||
        (error instanceof Error && error.message === 'LOCKED') ||
        (status && status < 500 && status !== 429) ||
        attempt >= (params.action === 'board' ? 2 : 1) ||
        (retry && retry > 12)
      )
        throw error
      const delay = Math.max(650 * 3 ** attempt, (retry ?? 0) * 1000)
      await pause(signal, delay)
    }
  }
}
export function useBoard(source: Source, period: string, reload: number, enabled: boolean) {
  const id = [source, period, reload].join('/')
  const [state, set] = useState<{ id: string; data?: Board; failed?: boolean; retry?: number }>({
    id: '',
  })
  useEffect(() => {
    if (!enabled) return
    const c = new AbortController()
    const { signal } = c
    const cacheKey = source + '/' + period
    let displayed = snapshots.get(cacheKey)
    let next = 0
    let timer: ReturnType<typeof setTimeout>
    let running = false
    let retry = 0
    function preview(event?: Event) {
      if (signal.aborted || (event && (event as CustomEvent).detail !== cacheKey)) return
      const saved = snapshots.get(cacheKey)
      if (
        !saved ||
        now() - saved.at >= boardMaxAge ||
        saved.at > now() + 60 ||
        (displayed && displayed !== saved && displayed.at >= saved.at)
      )
        return
      displayed = { ...saved, stale: !!saved.stale || boardRefreshAt(source, saved) <= now() }
      set({ id, data: displayed })
    }
    function stale() {
      if (displayed && now() - displayed.at >= boardMaxAge) {
        snapshots.delete(cacheKey)
        displayed = undefined
      }
      if (displayed) displayed = { ...displayed, stale: true, refreshing: running }
      set({ id, data: displayed, failed: !running, retry })
    }
    async function load() {
      if (signal.aborted || running || document.hidden) return
      running = true
      retry = 0
      clearTimeout(timer)
      if (displayed && boardRefreshAt(source, displayed) <= now()) stale()
      try {
        for (let attempt = 0; !signal.aborted; attempt++) {
          const data = await rankedRead<Board>({ source, window: period, action: 'board' }, signal)
          if (signal.aborted) return
          if (
            !(await validSnapshot(data, source, period)) ||
            data.at > now() + 60 ||
            now() - data.at >= boardMaxAge ||
            (displayed && data.at < displayed.at)
          )
            throw Error('INVALID_BOARD')
          if (signal.aborted) return
          displayed = { ...data, stale: !!data.stale || boardRefreshAt(source, data) <= now() }
          if (!displayed.partial && !displayed.stale && !displayed.refreshing)
            snapshots.set(cacheKey, displayed)
          set({
            id,
            data: displayed,
            failed: !!displayed.stale && !displayed.refreshing && !displayed.partial,
          })
          if (data.refreshing && attempt >= 40) break
          if (!data.refreshing) break
          await pause(signal, 2000)
        }
      } catch (err) {
        if (signal.aborted) return
        retry = Number((err as { retry?: number }).retry) || 0
        running = false
        stale()
      } finally {
        running = false
        if (!signal.aborted) {
          next =
            !displayed || displayed.stale || displayed.partial || displayed.refreshing
              ? now() + (retry || 60)
              : Math.min(now() + (source === 'agent' ? 900 : 3600), boardRefreshAt(source, displayed))
          timer = setTimeout(wake, Math.max(1000, (next - now()) * 1000))
        }
      }
    }
    function wake() {
      if (signal.aborted || document.hidden) return
      if (displayed && now() - displayed.at >= boardMaxAge) stale()
      if (now() >= next) void load()
    }
    const online = () => void load()
    window.addEventListener('focus', wake)
    window.addEventListener('pageshow', wake)
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('oddsflock:boards', preview)
    queueMicrotask(() => {
      if (signal.aborted) return
      preview()
      wake()
      void preload()
    })
    return () => {
      window.removeEventListener('oddsflock:boards', preview)
      c.abort()
      clearTimeout(timer)
      window.removeEventListener('focus', wake)
      window.removeEventListener('pageshow', wake)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [id, source, period, enabled])
  return state.id === id ? state : { id, data: undefined, failed: false, retry: 0 }
}

export function pageOf(t: Target, cursor: string, signal?: AbortSignal, pass?: string) {
  return read<Page>(
    {
      action: pass ? 'alerts' : 'trades',
      source: t.source,
      address: t.address,
      ...(cursor ? { cursor } : {}),
    },
    signal,
    pass,
  )
}
export function useHistory(t: Target, enabled = true) {
  const path = useRef(new Set<string>())
  const revision = useRef(0)
  const invalidate = useCallback(() => {
    revision.current += 1
  }, [])
  const [page, setPage] = useState<Page>()
  const [busy, setBusy] = useState(true)
  const [failed, fail] = useState(false)
  const { address, source, name } = t
  const load = useCallback(
    async (cursor: string, signal?: AbortSignal) => {
      const request = ++revision.current
      if (!cursor) path.current.clear()
      setBusy(true)
      fail(false)
      try {
        let p = await pageOf({ address, source, name }, cursor, signal)
        for (
          let i = 0;
          signal && !signal.aborted && request === revision.current && !cursor && p.refreshing && i < 10;
          i++
        ) {
          setPage(p)
          await pause(signal, 1500)
          p = await pageOf({ address, source, name }, cursor, signal)
        }
        if (signal?.aborted || request !== revision.current) return
        if ((cursor && !p.rows.length) || (p.next && (p.next === cursor || path.current.has(p.next))))
          throw Error('REPEAT')
        if (cursor) path.current.add(cursor)
        setPage((old) =>
          cursor && old
            ? {
                ...p,
                rows: (source === 'wallet' ? observations : unique)([...old.rows, ...p.rows]),
                missing: p.missing || old.missing,
              }
            : p,
        )
      } catch {
        if (!signal?.aborted && request === revision.current) fail(true)
      } finally {
        if (!signal?.aborted && request === revision.current) setBusy(false)
      }
    },
    [address, source, name],
  )
  useEffect(() => {
    if (!enabled) return
    const c = new AbortController()
    void Promise.resolve().then(() => {
      if (!c.signal.aborted) return load('', c.signal)
    })
    return () => {
      invalidate()
      c.abort()
    }
  }, [load, enabled, invalidate])
  return { page, busy, failed, more: () => load(page?.next || ''), refresh: () => load('') }
}

const storage = 'oddsflock.discovery.1'
function loadSaved() {
  const text = localStorage.getItem(storage)
  return text === null ? blank() : parseSaved(text)
}
// Keep a short overlap for delayed index updates. Do not advance through a truncated page.
async function catchUp(t: Target, after: number, pass?: string, holdings: string[] = []) {
  async function latest(cursor: string) {
    const signal = AbortSignal.timeout(45000)
    for (let i = 0; ; i++) {
      const p = await pageOf(t, cursor, signal, pass)
      if (!p.stale) return p
      if (!p.refreshing || i >= 12) throw Error('STALE')
      await pause(signal, 1500)
    }
  }
  const page = await latest('')
  const rows = page.rows.slice()
  let cursor = page.next
  const visited = new Set<string>()
  const pending = new Set(holdings)
  for (const t of rows) pending.delete(t.token)
  for (let i = 0; cursor; i++) {
    const gap = !rows.length || rows.at(-1)!.at >= after
    if (!gap && (!pending.size || i >= 9)) break
    if (i >= 9 || visited.has(cursor)) throw Error('DENSE')
    visited.add(cursor)
    const older = await latest(cursor)
    if (!older.rows.length || (older.next && visited.has(older.next))) throw Error('DENSE')
    for (const t of older.rows) pending.delete(t.token)
    rows.push(...older.rows)
    cursor = older.next
  }
  if (
    !pass &&
    t.source === 'wallet' &&
    (rows.some((f) => f.ambiguous || f.unverified) || new Set(rows.map((f) => f.id)).size !== rows.length)
  )
    throw Error('AMBIGUOUS')
  return { rows, at: page.at, quotes: undefined }
}

export async function readOrders(address: string, signal: AbortSignal) {
  const wire = await read<Wire<Tape>>({ action: 'signals', address }, signal)
  return checkedOrders(wire, address, now())
}

async function confirmed(item: Book) {
  const address = item.target.address
  const wire = await readOrders(address, AbortSignal.timeout(8000))
  requireCoverage(wire, item.updated)
  return localTrades(wire.frame, address, item.since, item.updated, now())
}

export function bookMessageId(item: Book) {
  return 'book' + key(item.target) + (item.signalVersion ? '/' + item.since : '')
}

export function useAccounts(cloud: ReturnType<typeof useCloud>) {
  const [saved, set] = useState<Saved>(blank)
  const [ready, init] = useState(false)
  const [error, report] = useState('')
  const [messages, notice] = useState<Record<string, string>>({})
  const [pass, authorize] = useState('')
  const [refresh, sync] = useState(0)
  useEffect(() => {
    function restore() {
      try {
        set(loadSaved())
        init(true)
      } catch {
        set(blank())
        init(false)
        report('本机记录无法读取，原记录已保留。请检查记录和浏览器设置。')
      }
    }
    restore()
    window.addEventListener('storage', restore)
    return () => window.removeEventListener('storage', restore)
  }, [])
  const save = useCallback((change: (s: Saved) => Saved) => {
    try {
      const prior = loadSaved(),
        next = change(prior)
      if (next !== prior) {
        const text = JSON.stringify(next)
        const verified = parseSaved(text)
        localStorage.setItem(storage, text)
        set(verified)
      }
      report('')
      return true
    } catch {
      report('无法保存，原记录已保留。请检查本机存储空间。')
      return false
    }
  }, [])
  const bookKeys =
    saved.books
      .filter((b) => !b.paused)
      .map((b) => key(b.target) + b.since)
      .join() + saved.alerts.map((a) => a.since + key(a.target)).join()
  useEffect(() => {
    if (!ready || (!cloud.hosted && location.protocol === 'https:')) return
    const running = new Set<string>()
    let disposed = false
    async function run(item: Book | Watch) {
      const isBook = 'rules' in item
      if (isBook ? item.paused : !pass) return
      const k = key(item.target),
        id = isBook ? bookMessageId(item) : 'alerts' + k
      if (running.has(id)) return
      running.add(id)
      try {
        const { rows, at, quotes } =
          isBook && item.signalVersion
            ? await confirmed(item)
            : await catchUp(
                item.target,
                Math.max(item.since, item.updated - 120),
                isBook ? undefined : pass,
                isBook ? simulateBook(item).positions.map((h) => h.token) : [],
              )
        if (disposed || at < item.since) return
        let fresh: Fill[] = []
        const ok = save((state) => {
          if (isBook) {
            return {
              ...state,
              books: state.books.map((b) => {
                if (
                  key(b.target) !== k ||
                  b.paused ||
                  b.since !== item.since ||
                  b.started !== item.started
                )
                  return b
                if (b.signalVersion !== item.signalVersion) return b
                const next = absorb(b, rows, at, quotes)
                if (next.fills.length > 2000) throw Error('FULL')
                return next
              }),
            }
          }
          return {
            ...state,
            alerts: state.alerts.map((a) => {
              if (key(a.target) !== k || a.since !== item.since || at < a.updated) return a
              const result = mergeWatch(a, rows, at)
              fresh = result.fresh
              return result.watch
            }),
          }
        })
        if (!ok) throw Error('FULL')
        notice((prev) => ({ ...prev, [id]: '' }))
        if (
          fresh.length &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          const f = fresh[0]
          try {
            new Notification(item.target.name + ' · ' + fresh.length + ' 笔新操作', {
              body: (f.side === 'BUY' ? '买入 ' : '卖出 ') + f.outcome + ' · ' + f.title,
              tag: id,
            })
          } catch {
            /* In-app receipt remains available. */
          }
        }
      } catch (e) {
        if (disposed) return
        const msg = e instanceof Error ? e.message : ''
        if (!isBook && msg === 'LOCKED') authorize('')
        notice((prev) => ({
          ...prev,
          [id]:
            isBook && item.signalVersion && msg !== 'FULL'
              ? orderWarning(msg)
              : msg === 'AMBIGUOUS'
                ? '成交标识冲突，保留上次记录。'
                : msg === 'DENSE'
                  ? '成交过密，未跳过缺口。请暂停后重新开始。'
                  : msg === 'FULL'
                    ? '本机记录已满，请清理已停止的模拟。'
                    : msg === 'LOCKED'
                      ? '订阅已失效'
                      : '本次同步失败，保留上次记录。',
        }))
      } finally {
        running.delete(id)
      }
    }
    function update() {
      try {
        const data = loadSaved()
        for (const item of [...(cloud.hosted ? [] : data.books), ...data.alerts]) void run(item)
      } catch {
        report('读取本机记录失败')
      }
    }
    update()
    const timer = setInterval(update, 60000)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [ready, pass, save, bookKeys, refresh, cloud.hosted])
  return {
    cloud,
    legacy: saved,
    saved: cloud.hosted ? { ...saved, stars: cloud.data?.stars ?? [], books: [] } : saved,
    ready,
    save,
    error: cloud.error || error,
    messages,
    pass,
    authorize,
    refresh: () => sync((n) => n + 1),
  }
}
export type Accounts = ReturnType<typeof useAccounts>
