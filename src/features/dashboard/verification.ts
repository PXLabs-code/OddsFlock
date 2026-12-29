import { useEffect, useState } from 'react'
import { now, read } from './data'
import { takeVerification } from './initial-verification'
import { periods, streamFor, validRankings } from '@/features/reconciliation/ranking'
import { validateWire } from '@/features/reconciliation/publications'
import type { Verification } from '@/features/reconciliation/public-view'

// One bounded same-origin read for both metrics and all four periods.
// There is no localStorage trust path, including for a returning browser.
export function useVerification(
  enabled: boolean,
  reload: number,
  period: string,
): Verification | undefined {
  const [list, set] = useState<Verification[]>([])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    // Give the public projection first use of the connection. A slow or
    // missing projection must not block the reference page indefinitely.
    const fallback = setTimeout(
      () => set((previous) => (previous.length ? previous : periods.map(() => ({ status: 'PENDING' })))),
      900,
    )
    let pending = false,
      timer: ReturnType<typeof setTimeout>,
      next = 0
    const refresh = async () => {
      if (document.hidden || pending || controller.signal.aborted) return
      pending = true
      clearTimeout(timer)
      let delay = 60
      try {
        const warm = await takeVerification()
        if (controller.signal.aborted) return
        const result =
          warm ??
          (await read<Verification[]>(
            { action: 'verification' },
            AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
          ))
        if (!Array.isArray(result) || result.length !== periods.length) throw Error('BAD_PUBLICATIONS')
        const checked = await Promise.all(
          result.map(async (w, i): Promise<Verification> => {
            if (w?.status === 'VERIFIED') {
              if (!(await validateWire(w, streamFor(periods[i]), now(), validRankings)))
                return { status: 'INVALID' }
              delay = Math.min(delay, Math.max(1, w.frame.expires - now()))
              return w
            }
            if (w?.status === 'STALE' && Number.isSafeInteger(w.cutoff))
              return { status: 'STALE', cutoff: w.cutoff }
            if (w?.status === 'PENDING' || w?.status === 'INCOMPLETE') return { status: w.status }
            return { status: 'INVALID' }
          }),
        )
        if (!controller.signal.aborted) set(checked)
      } catch {
        if (!controller.signal.aborted) set(periods.map(() => ({ status: 'INCOMPLETE' })))
      } finally {
        pending = false
        next = now() + delay
        if (!controller.signal.aborted) timer = setTimeout(wake, Math.max(1, next * 1000 - Date.now()))
      }
    }
    function wake() {
      if (now() >= next && !document.hidden) {
        set((values) =>
          values.map((v) =>
            v.status === 'VERIFIED' && v.frame.expires <= now()
              ? { status: 'STALE', cutoff: v.frame.cutoff }
              : v,
          ),
        )
        void refresh()
      }
    }
    queueMicrotask(refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('focus', wake)
    window.addEventListener('pageshow', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      controller.abort()
      clearTimeout(fallback)
      clearTimeout(timer)
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', wake)
      window.removeEventListener('pageshow', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [enabled, reload])
  const w = list[periods.findIndex((p) => p === period)]
  if (!enabled) return { status: 'PENDING' }
  if (!w) return
  if (w.status === 'VERIFIED' && w.frame.expires <= now())
    return { status: 'STALE', cutoff: w.frame.cutoff }
  return w
}
