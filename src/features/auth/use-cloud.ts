import { useCallback, useEffect, useRef, useState } from 'react'
import type { Summary } from '@/features/copy-trading/engine'

type Profile = {
  status: 'anonymous' | 'active'
  sessionId?: string
  email?: string
  configured: boolean
  failed?: boolean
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
  const sending = useRef(false)
  const request = useCallback(async (body?: { action?: string; [k: string]: unknown }) => {
    if (sending.current) return false
    if (body) {
      sending.current = true
      setBusy(true)
    }
    const id = ++sequence.current
    try {
      let result = await api(body)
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
        } catch {}
      }
      return true
    } catch (e) {
      if (id === sequence.current) {
        const status = (e as { status?: number }).status
        setError(status && e instanceof Error ? e.message : '账户服务暂时不可用，请稍后重试。')
        if (status === 409 || status === 401) {
          const current = await api().catch(() => null)
          if (id === sequence.current) {
            setProfile(current ?? undefined)
            setData(current?.status === 'active' ? current : undefined)
          }
        }
      }
      return false
    } finally {
      if (body) {
        sending.current = false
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
    let channel: BroadcastChannel | undefined
    try {
      channel = new BroadcastChannel('oddsflock.account')
      channel.onmessage = () => {
        setData(undefined)
        setLogin(false)
        void request()
      }
    } catch {}
    window.addEventListener('pageshow', refresh)
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', refresh)
    return () => {
      channel?.close()
      window.removeEventListener('pageshow', refresh)
      mounted = false
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [request])
  function command(body: object) {
    if (!data) {
      setLogin(true)
      return Promise.resolve(false)
    }
    return request({ ...body, revision: data.revision, sessionId: profile?.sessionId })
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
