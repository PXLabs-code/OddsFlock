'use client'
import { useCallback, createContext, useContext, useEffect, useState, useRef } from 'react'
import { Toaster, toast } from 'sonner'
import { type Lang, type View, type Action, type Pair } from '@domain/model'
import { errors } from '@domain/engine'
import { run, authenticate, signOut, remote } from '@/lib/gateway'
import { Button } from './ui/button'
import { RefreshCw, CloudOff } from 'lucide-react'
type Data = View & { guest: boolean }
type Store = {
  data: Data
  now: number
  lang: Lang
  dark: boolean
  hidden: boolean
  toggleHidden: () => void
  busy: boolean
  t: (z: string, e: string) => string
  label: (a: Pair) => string
  toggleLang: () => void
  toggleTheme: () => void
  execute: (action: Action, key?: string) => Promise<boolean>
  auth: (email?: string, pass?: string, name?: string) => Promise<boolean>
  refresh: () => void
}
const Ctx = createContext<Store | null>(null)
export function useX() {
  const v = useContext(Ctx)
  if (!v) throw Error('Missing Exchange')
  return v
}
function Loader() {
  return (
    <div role="status" aria-label="Loading" className="wrap loading">
      <div className="skeleton my-6 h-12" />
      <div className="skeleton my-8 h-8 w-48" />
      <div className="market-grid">
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} className="skeleton h-56" />
        ))}
      </div>
    </div>
  )
}
export function Exchange({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState<Data>(),
    [lang, setLang] = useState<Lang>('zh'),
    [dark, setDark] = useState(false),
    [hidden, setHidden] = useState(false)
  const [error, setError] = useState(false),
    [now, tick] = useState(0),
    [busy, setBusy] = useState(false)
  const lock = useRef(false),
    pendingRefresh = useRef(false),
    peerChannel = useRef<BroadcastChannel | null>(null),
    offset = useRef(0),
    seq = useRef(0),
    started = useRef(false)
  const t = (z: string, e: string) => (lang === 'zh' ? z : e)
  const label = (p: Pair) => p[lang === 'zh' ? 0 : 1]
  const accept = useCallback((v: Data) => {
    offset.current = v.serverTime - Date.now()
    tick(v.serverTime)
    setData(v)
    setError(false)
  }, [])
  const refresh = useCallback(async () => {
    // A second tab can commit while this tab is submitting a competing order.
    // Defer its notification until the transaction has either committed or aborted.
    if (lock.current) {
      pendingRefresh.current = true
      return
    }
    const version = ++seq.current
    try {
      const v = await run()
      if (version === seq.current) accept(v)
    } catch {
      if (version === seq.current) setError(true)
    }
  }, [accept])
  useEffect(() => {
    function boot() {
      if (started.current) return
      started.current = true
      try {
        setLang(localStorage.getItem('px-lang') === 'en' ? 'en' : 'zh')
        setDark(localStorage.getItem('px-theme') === 'dark')
        setHidden(localStorage.getItem('px-hide-balance') === '1')
      } catch {}
      void refresh()
    }
    void Promise.resolve().then(boot)
    const timer = setInterval(() => tick(Date.now() + offset.current), 5000)
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('px-sync')
    peerChannel.current = channel
    if (channel) channel.onmessage = refresh
    const syncPreferences = (e: StorageEvent) => {
      if (e.key === 'px-hide-balance') setHidden(e.newValue === '1')
      if (e.key === 'px-lang') setLang(e.newValue === 'en' ? 'en' : 'zh')
      if (e.key === 'px-theme') setDark(e.newValue === 'dark')
      if (e.key === 'predictx.user.v1' || !e.key) void refresh()
    }
    window.addEventListener('storage', syncPreferences)
    const poll = remote
      ? setInterval(() => {
          if (!document.hidden) void refresh()
        }, 30000)
      : null
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      peerChannel.current = null
      channel?.close()
      window.removeEventListener('storage', syncPreferences)
      if (poll) clearInterval(poll)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    document.title = lang === 'zh' ? 'PredictX · 预测市场' : 'PredictX · Prediction Markets'
  }, [lang, dark])
  const toggleHidden = () => {
    setHidden(!hidden)
    localStorage.setItem('px-hide-balance', hidden ? '0' : '1')
  }
  const toggleTheme = () => {
    localStorage.setItem('px-theme', !dark ? 'dark' : 'light')
    setDark(!dark)
  }
  const toggleLang = () => {
    const l = lang === 'zh' ? 'en' : 'zh'
    localStorage.setItem('px-lang', l)
    setLang(l)
  }
  async function submit(task: () => Promise<Data>) {
    if (lock.current) return false
    lock.current = true
    ++seq.current
    setBusy(true)
    try {
      accept(await task())
      peerChannel.current?.postMessage('refresh')
      return true
    } catch (e) {
      const code =
        e instanceof Error && Object.hasOwn(errors, e.message)
          ? (e.message as keyof typeof errors)
          : 'network'
      toast.error(label(errors[code]))
      if (
        [
          'duplicate',
          'closed',
          'settled',
          'conflict',
          'blocked',
          'moved',
          'funds',
          'holdings',
          'locked',
        ].includes(code)
      )
        pendingRefresh.current = true
      return false
    } finally {
      lock.current = false
      setBusy(false)
      if (pendingRefresh.current) {
        pendingRefresh.current = false
        await refresh()
      }
    }
  }
  if (!data)
    return !error ? (
      <Loader />
    ) : (
      <div className="center-box">
        <CloudOff size={34} />
        <p>
          {remote
            ? t(
                '无法连接 Supabase，请检查函数配置与匿名登录设置。',
                'Check your Supabase function and anonymous sign-in settings.',
              )
            : t(
                '无法加载演示账户，请允许浏览器使用本地存储。',
                'Enable browser storage to access this demo.',
              )}
        </p>
        <Button onClick={refresh}>
          <RefreshCw />
          {t('重试', 'Retry')}
        </Button>
      </div>
    )
  return (
    <Ctx.Provider
      value={{
        data,
        lang,
        now,
        t,
        label,
        dark,
        hidden,
        toggleHidden,
        toggleTheme,
        toggleLang,
        busy,
        refresh,
        execute: (action, key = crypto.randomUUID()) => submit(() => run({ key, action }, data.me.id)),
        auth: (email, pass, name) =>
          submit(async () => {
            if (email && pass) await authenticate(email, pass, name)
            else await signOut()
            return run()
          }),
      }}
    >
      {error && (
        <button className="error-bar" onClick={refresh}>
          {label(errors.network)} ↻
        </button>
      )}
      {data.me.blocked && <div className="error-bar">{label(errors.blocked)}</div>}
      {children}
      <Toaster
        theme={dark ? 'dark' : 'light'}
        position="bottom-center"
        className="trade-feedback"
        offset={{ bottom: 'var(--feedback-bottom)' }}
        mobileOffset={{ bottom: 'var(--feedback-bottom)', left: 0, right: 0 }}
        duration={3000}
        visibleToasts={2}
        richColors
      />
    </Ctx.Provider>
  )
}
