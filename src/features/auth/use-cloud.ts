import { useCallback, useEffect, useRef, useState } from 'react'
import type { Summary } from '@/features/copy-trading/engine'

type Profile = {
  status: 'anonymous' | 'active'
  sessionId?: string
  email?: string
  configured: boolean
  failed?: boolean
  expires?: number
  passwordEnabled?: boolean
  hasPassword?: boolean
  passwordSetupUntil?: number
  managedTest?: boolean
  setupDeadline?: number
}
type Notice = { sessionId: string; message: string }
function successMessage(action: unknown, profile: Profile) {
  if (action === 'password-set') return '密码已更新，下次可使用邮箱和密码登录。'
  if (action === 'password-login') return '密码登录成功。'
  if (
    action === 'verify' &&
    profile.passwordEnabled &&
    profile.managedTest === false &&
    profile.setupDeadline
  ) {
    return profile.hasPassword
      ? '登录成功。如需重设密码，请在验证后 5 分钟内打开「我的账户」。'
      : '登录成功。验证后 5 分钟内可在「我的账户」设置密码。'
  }
}
function notifySession(channel: BroadcastChannel | null) {
  // Posting through the existing listener skips this tab. A second channel
  // would invalidate its own just-confirmed session and success feedback.
  if (channel) {
    try {
      channel.postMessage('refresh')
      return
    } catch {}
  }
  try {
    localStorage.setItem('oddsflock.session-change', crypto.randomUUID())
  } catch {}
}
async function api(body?: object) {
  const started = Date.now()
  const r = await fetch('/api/paper/', {
    method: body ? 'POST' : 'GET',
    headers: { 'X-OddsFlock': 'account', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  if (!r.ok) {
    const failure = await r.json().catch(() => null)
    throw Object.assign(Error(failure?.error || '账户操作失败'), { status: r.status })
  }
  const data = await r.json()
  if (location.protocol !== 'https:') delete data.passwordEnabled
  if (
    data.status === 'active' &&
    (!Number.isSafeInteger(data.expires) || data.expires * 1000 <= Date.now())
  )
    throw Object.assign(Error('登录已过期，请重新登录。'), { status: 401 })
  if (data.status === 'active') {
    // Anchor the short setup window to the server clock, rounding down for
    // transport time. Older profiles cannot enable the password editor.
    const asOf = Number.isSafeInteger(data.asOf) ? data.asOf : Math.floor(started / 1000)
    const remaining = Number.isSafeInteger(data.passwordSetupUntil) ? data.passwordSetupUntil - asOf : 0
    data.setupDeadline = remaining > 0 && remaining <= 300 ? started + remaining * 1000 : 0
  }
  return data
}
export function useCloud() {
  const [hosted, setHosted] = useState(false)
  const [profile, setProfile] = useState<Profile>()
  const [data, setData] = useState<Summary>()
  const [login, setLogin] = useState(false)
  const [notice, announce] = useState<Notice>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const sending = useRef(0)
  const updates = useRef<BroadcastChannel | null>(null)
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
    announce(undefined)
    setProfile(undefined)
    setData(undefined)
    setError('')
  }, [supersede])
  const request = useCallback(async (body?: { action?: string; [k: string]: unknown }) => {
    if (sending.current) return false
    const password = body?.action === 'password-login' || body?.action === 'password-set'
    if (password && location.protocol !== 'https:') {
      setError('密码操作需要 HTTPS 账户服务。')
      return false
    }
    const id = ++sequence.current
    if (body) {
      sending.current = id
      setBusy(true)
    }
    let authenticated = false
    try {
      let result = await api(body)
      if (id !== sequence.current) return false
      if (body?.action === 'logout' && (result.status !== 'anonymous' || result.authenticated))
        throw Error('LOGOUT_RECEIPT')
      authenticated = result.authenticated === true
      if (password && !authenticated) throw Error('AUTH_RECEIPT')
      if (authenticated) {
        result = await api()
        if (
          result.status !== 'active' ||
          !result.sessionId ||
          (body?.action === 'password-set' &&
            (result.hasPassword !== true || result.sessionId === body.sessionId))
        )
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
      if (body?.action === 'logout' || authenticated) {
        const message = successMessage(body?.action, result)
        announce(message ? { sessionId: result.sessionId, message } : undefined)
        notifySession(updates.current)
      }
      return true
    } catch (e) {
      if (id === sequence.current) {
        const status = (e as { status?: number }).status
        const uncertain =
          !authenticated &&
          (body?.action === 'password-set' || body?.action === 'logout') &&
          !(status && status >= 400 && status < 500)
        const message = status && e instanceof Error ? e.message : '账户服务暂时不可用，请稍后重试。'
        setError(uncertain ? '' : message)
        if (authenticated || uncertain) {
          // The server may have revoked this session even if the POST receipt
          // was lost. Retire private views in every tab before reading it back.
          setData(undefined)
          setProfile(undefined)
          announce(undefined)
          notifySession(updates.current)
        }
        if (
          uncertain ||
          status === 409 ||
          (status === 401 && (authenticated || body?.action !== 'password-login'))
        ) {
          if (!authenticated && status === 401) {
            setData(undefined)
            setProfile(undefined)
          }
          const current = await api().catch(() => null)
          if (id === sequence.current) {
            if (uncertain) {
              if (
                current?.status !== 'anonymous' &&
                !(current?.status === 'active' && current.sessionId)
              ) {
                setError('操作结果未确认，请重新读取账户。')
                return false
              }
              if (body?.action === 'logout' && current.status === 'anonymous') setLogin(false)
              else
                setError(
                  body?.action === 'logout'
                    ? '退出结果未确认，当前仍处于登录状态。'
                    : '密码更新结果未确认，请核对当前账户状态。',
                )
            }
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
    if (!notice) return
    const timer = setTimeout(() => announce(undefined), 8000)
    return () => clearTimeout(timer)
  }, [notice])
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
    try {
      updates.current = new BroadcastChannel('oddsflock.account')
      updates.current.onmessage = changed
    } catch {}
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pagehide', pageHide)
    window.addEventListener('storage', storage)
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', refresh)
    return () => {
      updates.current?.close()
      updates.current = null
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
  const loginNotice = notice && notice.sessionId === profile?.sessionId ? notice.message : undefined
  return {
    hosted,
    profile,
    data,
    login: login || !!loginNotice,
    loginNotice,
    setLogin: (open: boolean) => {
      setError('')
      announce(undefined)
      setLogin(open)
    },
    request,
    command,
    busy,
    error,
  }
}
