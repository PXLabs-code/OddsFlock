import { useState, useEffect } from 'react'
import { read, pause } from '@/features/dashboard/data'
import type { Target, Page } from '@/types/model'
import { scanPeriod, type Scan } from './period-activity'

type State = { id: string; page?: Scan; failed?: boolean; count?: number }
// Keep only the last completed public scan, never account state or incomplete pages.
let clearLast: ReturnType<typeof setTimeout> | undefined
let last: { key: string; expires: number; page: Scan } | undefined
export function usePeriod(t: Target, window: string, end: number, active: boolean, ordered: boolean) {
  const { address, source } = t
  const [attempt, retry] = useState(0)
  const [expanded, expand] = useState(false)
  const [state, set] = useState<State>({ id: '' })
  const key = [source, address, window, end].join('/')
  const id = key + '/' + attempt
  const current = state.id === id ? state : undefined
  const full = ordered || expanded
  const done = !!current?.page && (!current.page.next || !full)
  useEffect(() => {
    if (!active || !end || done) return
    const c = new AbortController()
    const { signal } = c
    if (!attempt && last?.key === key && Date.now() < last.expires) {
      const page = last.page
      void Promise.resolve().then(() => {
        if (!signal.aborted) set({ id, page })
      })
      return () => c.abort()
    }
    const load = async (cursor: string, prior: string) => {
      const params = {
        action: 'trades',
        address,
        source,
        window,
        end: String(end),
        ...(!full && !prior && !cursor && source === 'wallet' ? { preview: '1' } : {}),
        ...(cursor ? { cursor } : {}),
        ...(prior ? { prior } : {}),
      }
      for (let i = 0; ; i++) {
        try {
          const p = await read<Page>(params, signal)
          signal.throwIfAborted()
          if (p.stale || p.refreshing) throw Error('STALE')
          return p
        } catch (error) {
          const { status, retry } = error as { status?: number; retry?: number }
          if (
            signal.aborted ||
            i >= 3 ||
            (status && status < 500 && status !== 429) ||
            Number(retry) > 180
          )
            throw error
          await pause(signal, 1000 * Math.max(retry || 0, 2 ** i))
        }
      }
    }
    scanPeriod(source, { window, end }, load, full, (count) => {
      if (!signal.aborted) set({ id, count })
    })
      .then((page) => {
        if (signal.aborted) return
        if (!page.next && page.rows.length <= 150000) {
          clearTimeout(clearLast)
          last = { key, page, expires: Date.now() + 120000 }
          clearLast = setTimeout(() => {
            last = undefined
          }, 120000)
        }
        set({ id, page })
      })
      .catch(() => {
        if (!signal.aborted) set({ id, failed: true })
      })
    return () => c.abort()
  }, [id, key, attempt, source, address, window, end, active, done, full])
  const refresh = () => retry((n) => n + 1)
  return {
    page: done ? current?.page : undefined,
    busy: !done && !current?.failed,
    failed: !!current?.failed,
    count: current?.count ?? 0,
    more: () => (current?.failed ? refresh() : expand(true)),
    refresh,
  }
}
