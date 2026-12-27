'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MarketFeed } from '@/agents/markets'
import { browserClient } from '@/agents/browser'

// The client validates network, runtime hash, freshness, ids and reserve-derived prices.
export function useFeed() {
  const [feed, update] = useState<MarketFeed>()
  const [status, setStatus] = useState<'loading' | 'ready' | 'offline'>('loading')
  const [refreshing, setRefreshing] = useState(false)
  const seq = useRef(0)
  const invalidate = useCallback(() => {
    seq.current += 1
  }, [])
  const refresh = useCallback(async () => {
    const current = ++seq.current
    setRefreshing(true)
    try {
      const next = await browserClient().markets()
      if (current === seq.current) {
        if (
          !Array.isArray(next.markets) ||
          next.markets.some((m) => !Number.isInteger(m.kind) || m.kind < 1 || m.kind > 3)
        )
          throw Error('Unexpected response')
        update(next)
        setStatus('ready')
      }
    } catch {
      if (current === seq.current) setStatus('offline')
    } finally {
      if (current === seq.current) setRefreshing(false)
    }
  }, [])
  useEffect(() => {
    let running = true
    const check = () => {
      if (running && document.visibilityState !== 'hidden') void refresh()
    }
    queueMicrotask(check)
    const timer = setInterval(check, 30000)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    window.addEventListener('px-eth-settled', check)
    return () => {
      running = false
      invalidate()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      window.removeEventListener('px-eth-settled', check)
    }
  }, [refresh, invalidate])
  return { feed, status, refresh, refreshing }
}
