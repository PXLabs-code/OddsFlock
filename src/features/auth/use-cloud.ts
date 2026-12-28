import { useCallback, useEffect, useRef, useState } from 'react'
import type { Summary } from '@/features/copy-trading/engine'

type Profile = {
  status: 'anonymous' | 'active'
  sessionId?: string
  email?: string
  configured: boolean
  failed?: boolean
  expires?: number
}
async function api(body?: object) {
  const r = await fetch('/api/paper/', {
    method: body ? 'POST' : 'GET',
    headers: { 'X-OddsFlock': 'account', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  const data = await r.json()
  if (!r.ok) throw Object.assign(Error(data.error || '账户操作失败'), { status: r.status })
  if (
    data.status === 'active' &&
    (!Number.isSafeInteger(data.expires) || data.expires * 1000 <= Date.now())
  )
    throw Object.assign(Error('登录已过期，请重新登录。'), { status: 401 })
  return data
}
export function useCloud() {
  const [hosted, setHosted] = useState(false)
  const [profile, setProfile] = useState<Profile>()
  const [data, setData] = useState<Summary>()
  const [login, setLogin] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const sending = useRef(0)
  const supersede = useCallback(() => {
    // Supersede in-flight writes before reading the new session. A delayed
    // response must not restore any data or release another request's lock.
    ++sequence.current
    sending.current = 0
  }, [])
  const invalidate = useCallback(() => {
    supersede()
    setBusy(false)
    setLogin(false)
    setProfile(undefined)
    setData(undefined)
    setError('')
  }, [supersede])
  const request = useCallback(async (body?: { action?: string; [k: string]: unknown }) => {
    if (sending.current) return false
    const id = ++sequence.current
    if (body) {
      sending.current = id
      setBusy(true)
    }
    try {
      let result = await api(body)
      if (id !== sequence.current) return false
      if (result.authenticated) {
        result = await api()
        if (result.status !== 'active')
          throw Object.assign(Error('登录会话保存失败，请允许此站点使用 Cookie 后重试。'), {
            status: 401,
          })
      }
      if (id !== sequence.current) return false
      setError('')
      if (result.sent) return true
      setProfile(result)
      setData(result.status === 'active' ? result : undefined)
      if (body && (body.action === 'logout' || result.status === 'active')) setLogin(false)
      if (body?.action === 'logout' || body?.action === 'verify') {
        try {
          const channel = new BroadcastChannel('oddsflock.account')
          channel.postMessage('refresh')
          channel.close()
        } catch {
          try {
            localStorage.setItem('oddsflock.session-change', crypto.randomUUID())
          } catch {}
        }
      }
      return true
    } catch (e) {
      if (id === sequence.current) {
        const status = (e as { status?: number }).status
        setError(status && e instanceof Error ? e.message : '账户服务暂时不可用，请稍后重试。')
        if (status === 409 || status === 401) {
          if (status === 401) {
            setData(undefined)
            setProfile(undefined)
          }
          const current = await api().catch(() => null)
          if (id === sequence.current) {
            setProfile(current ?? undefined)
            setData(current?.status === 'active' ? current : undefined)
          }
        }
      }
      return false
    } finally {
      if (sending.current === id) {
        sending.current = 0
        setBusy(false)
      }
    }
  }, [])
  useEffect(() => {
    if (location.protocol !== 'https:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))
      return
    let mounted = true
    queueMicrotask(() => {
      if (!mounted) return
      setHosted(true)
      if (new URLSearchParams(location.search).get('account') === '1') {
        setLogin(true)
        history.replaceState(history.state, '', '/')
      }
      void request()
    })
    const refresh = () => {
      if (!document.hidden) void request()
    }
    const changed = () => {
      invalidate()
      void request()
    }
    const storage = (event: StorageEvent) => {
      if (event.key === 'oddsflock.session-change') changed()
    }
    const pageHide = (event: PageTransitionEvent) => {
      if (event.persisted) invalidate()
    }
    let channel: BroadcastChannel | undefined
    try {
      channel = new BroadcastChannel('oddsflock.account')
      channel.onmessage = changed
    } catch {}
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pagehide', pageHide)
    window.addEventListener('storage', storage)
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', refresh)
    return () => {
      channel?.close()
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pagehide', pageHide)
      window.removeEventListener('storage', storage)
      supersede()
      mounted = false
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [request, invalidate, supersede])
  useEffect(() => {
    if (!profile?.expires) return
    const timer = setTimeout(
      () => {
        invalidate()
        void request()
      },
      Math.max(0, profile.expires * 1000 - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [profile?.expires, profile?.sessionId, invalidate, request])
  function command(body: object, confirmedRevision?: number) {
    if (!data) {
      setLogin(true)
      return Promise.resolve(false)
    }
    return request({
      ...body,
      revision: confirmedRevision ?? data.revision,
      sessionId: profile?.sessionId,
    })
  }
  return {
    hosted,
    profile,
    data,
    login,
    setLogin: (open: boolean) => {
      setError('')
      setLogin(open)
    },
    request,
    command,
    busy,
    error,
  }
}
