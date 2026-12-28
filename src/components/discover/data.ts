import { useCallback, useEffect, useState } from 'react'
import { type Board, type Fill, key, type Page, type Row, type Source, type Target } from '@/v7/model'
import { absorb, type Book, unique, valid, simulateBook } from '@/v7/simulation'

export const now = () => Math.floor(Date.now() / 1000)
export async function read<T>(
  params: Record<string, string>,
  signal?: AbortSignal,
  pass?: string,
): Promise<T> {
  const url =
    (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/api/v4/discover/?' + new URLSearchParams(params)
  const r = await fetch(url, {
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.any([AbortSignal.timeout(45000), ...(signal ? [signal] : [])]),
    headers: { 'X-OddsFlock': 'discover', ...(pass ? { Authorization: 'Bearer ' + pass } : {}) },
  })
  if (!r.ok) throw Error(r.status === 403 ? 'LOCKED' : 'UNAVAILABLE')
  return r.json()
}
export function useBoard(source: Source, period: string, reload: number, enabled: boolean) {
  const id = [source, period, reload].join('/')
  const [state, set] = useState<{ id: string; data?: Board; failed?: boolean }>({ id: '' })
  useEffect(() => {
    if (!enabled) return
    const c = new AbortController(),
      signal = c.signal
    const query = { source, window: period }
    async function load() {
      const data = await read<Board>({ ...query, action: 'board' }, signal)
      if (signal.aborted) return
      set({ id, data })
      if (source !== 'wallet') return
      const queue = data.rows.slice()
      async function worker() {
        while (queue.length && !signal.aborted) {
          const { address } = queue.shift()!
          const extra = await read<Partial<Row>>({ ...query, address, action: 'stats' }, signal).catch(
            () => ({ reason: '读取失败' }),
          )
          if (!signal.aborted)
            set((old) =>
              old.data && old.id === id
                ? {
                    id,
                    data: {
                      ...old.data,
                      rows: old.data.rows.map((row) =>
                        row.address === address ? { ...row, ...extra } : row,
                      ),
                    },
                  }
                : old,
            )
        }
      }
      await Promise.all(Array.from({ length: 4 }, worker))
    }
    void load().catch(() => {
      if (!signal.aborted) set({ id, failed: true })
    })
    return () => c.abort()
  }, [id, source, period, enabled])
  return state.id === id ? state : { id }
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
export function useHistory(t: Target) {
  const [page, setPage] = useState<Page>()
  const [busy, setBusy] = useState(true)
  const [failed, fail] = useState(false)
  const { address, source, name } = t
  const load = useCallback(
    async (cursor: string, signal?: AbortSignal) => {
      setBusy(true)
      fail(false)
      try {
        const p = await pageOf({ address, source, name }, cursor, signal)
        if (signal?.aborted) return
        if (p.next && p.next === cursor) throw Error('REPEAT')
        setPage((old) =>
          cursor && old
            ? { ...p, rows: unique([...old.rows, ...p.rows]), missing: p.missing || old.missing }
            : p,
        )
      } catch {
        if (!signal?.aborted) fail(true)
      } finally {
        if (!signal?.aborted) setBusy(false)
      }
    },
    [address, source, name],
  )
  useEffect(() => {
    const c = new AbortController()
    void Promise.resolve().then(() => {
      if (!c.signal.aborted) return load('', c.signal)
    })
    return () => c.abort()
  }, [load])
  return { page, busy, failed, more: () => load(page?.next || ''), refresh: () => load('') }
}

type Watch = { target: Target; since: number; updated: number; recent: Fill[]; seen?: string[] }
type Saved = { stars: Target[]; books: Book[]; alerts: Watch[] }
const storage = 'oddsflock.discovery.1'
function blank(): Saved {
  return { stars: [], books: [], alerts: [] }
}
function isTarget(t: Target) {
  return (
    (t.source === 'agent' || t.source === 'wallet') &&
    /^0x[a-f0-9]{40}$/.test(t.address) &&
    typeof t.name === 'string'
  )
}
function isFill(t: Fill) {
  return (
    typeof t.id === 'string' &&
    typeof t.token === 'string' &&
    typeof t.title === 'string' &&
    typeof t.outcome === 'string' &&
    (t.side === 'BUY' || t.side === 'SELL') &&
    [t.price, t.size, t.amount, t.at, t.payout ?? 0, t.mark ?? 0].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    t.at < 253402300800
  )
}
function loadSaved() {
  const text = localStorage.getItem(storage)
  if (!text) return blank()
  const data = JSON.parse(text) as Saved
  if (
    !Array.isArray(data.stars) ||
    !Array.isArray(data.alerts) ||
    !Array.isArray(data.books) ||
    !data.stars.every(isTarget) ||
    !data.alerts.every(
      (w) =>
        isTarget(w.target) &&
        w.target.source === 'wallet' &&
        [w.since, w.updated].every((n) => Number.isSafeInteger(n) && n > 0 && n < 253402300800) &&
        Array.isArray(w.recent) &&
        w.recent.every(isFill) &&
        (!w.seen || Array.isArray(w.seen)),
    ) ||
    !data.books.every(
      (b) =>
        isTarget(b.target) &&
        valid(b.rules) &&
        Array.isArray(b.fills) &&
        b.fills.every(isFill) &&
        (!b.revisions || b.revisions.every((r) => valid(r.rules))) &&
        [b.started, b.since, b.updated].every(
          (n) => Number.isSafeInteger(n) && n > 0 && n < 253402300800,
        ),
    )
  )
    throw Error('DATA')
  return data
}
// Keep a short overlap for delayed index updates. Do not advance through a truncated page.
async function catchUp(t: Target, after: number, pass?: string, holdings: string[] = []) {
  const page = await pageOf(t, '', undefined, pass)
  const rows = page.rows.slice()
  let cursor = page.next
  const pending = new Set(holdings)
  for (const t of rows) pending.delete(t.token)
  for (let i = 0; cursor; i++) {
    const gap = !rows.length || rows.at(-1)!.at >= after
    if (!gap && (!pending.size || i >= 9)) break
    if (i >= 9) throw Error('DENSE')
    const older = await pageOf(t, cursor, undefined, pass)
    if (older.next === cursor) throw Error('DENSE')
    for (const t of older.rows) pending.delete(t.token)
    rows.push(...older.rows)
    cursor = older.next
  }
  return { rows, at: page.at }
}

export function useAccounts() {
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
        report('本机存储不可用，请检查浏览器设置。')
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
        localStorage.setItem(storage, JSON.stringify(next))
        set(next)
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
    if (!ready) return
    const running = new Set<string>()
    let disposed = false
    async function run(item: Book | Watch) {
      const isBook = 'rules' in item
      if (isBook ? item.paused : !pass) return
      const k = key(item.target),
        id = (isBook ? 'book' : 'alerts') + k
      if (running.has(id)) return
      running.add(id)
      try {
        const { rows, at } = await catchUp(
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
                const next = absorb(b, rows, at)
                if (next.fills.length > 2000) throw Error('FULL')
                return next
              }),
            }
          }
          return {
            ...state,
            alerts: state.alerts.map((a) => {
              if (key(a.target) !== k || a.since !== item.since || at < a.updated) return a
              const ids = new Set(a.seen ?? a.recent.map((r) => r.id))
              const candidates = unique(rows).filter(
                (t) => t.at > a.since && t.at >= a.updated - 120 && t.at <= at,
              )
              fresh = candidates.filter((t) => !ids.has(t.id))
              const seen = candidates.filter((t) => t.at >= at - 120).map((t) => t.id)
              return { ...a, updated: at, seen, recent: unique([...fresh, ...a.recent]).slice(0, 50) }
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
        if (msg === 'LOCKED') authorize('')
        notice((prev) => ({
          ...prev,
          [id]:
            msg === 'DENSE'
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
        for (const item of [...data.books, ...data.alerts]) void run(item)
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
  }, [ready, pass, save, bookKeys, refresh])
  return { saved, ready, save, error, messages, pass, authorize, refresh: () => sync((n) => n + 1) }
}
export type Accounts = ReturnType<typeof useAccounts>
