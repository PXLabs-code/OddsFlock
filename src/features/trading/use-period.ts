import { useState, useEffect } from 'react'
import { read } from '@/features/dashboard/data'
import type { Target, Page } from '@/types/model'
import { scanPeriod, type Scan } from './period-activity'

type State = { id: string; page?: Scan; failed?: boolean; count?: number }
export function usePeriod(t: Target, window: string, end: number, active: boolean, ordered: boolean) {
  const { address, source } = t
  const [attempt, retry] = useState(0)
  const [expanded, expand] = useState(false)
  const [state, set] = useState<State>({ id: '' })
  const id = [source, address, window, end, attempt].join('/')
  const current = state.id === id ? state : undefined
  const full = ordered || expanded
  const done = !!current?.page && (!current.page.next || !full)
  useEffect(() => {
    if (!active || !end || done) return
    const c = new AbortController()
    const { signal } = c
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
      const p = await read<Page>(params, signal)
      signal.throwIfAborted()
      return p
    }
    scanPeriod(source, { window, end }, load, full, (count) => {
      if (!signal.aborted) set({ id, count })
    })
      .then((page) => {
        if (!signal.aborted) set({ id, page })
      })
      .catch(() => {
        if (!signal.aborted) set({ id, failed: true })
      })
    return () => c.abort()
  }, [id, source, address, window, end, active, done, full])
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
