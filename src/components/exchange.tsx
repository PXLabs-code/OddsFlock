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
    [dark, setDark] = useState(false)
  const [error, setError] = useState(false),
    [now, tick] = useState(0),
    [busy, setBusy] = useState(false)
  const lock = useRef(false),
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
    if (lock.current) return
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
      } catch {}
      void refresh()
    }
    void Promise.resolve().then(boot)
    const timer = setInterval(() => tick(Date.now() + offset.current), 5000)
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('px-sync')
    if (channel) channel.onmessage = refresh
    const poll = remote
      ? setInterval(() => {
          if (!document.hidden) void refresh()
        }, 30000)
      : null
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      channel?.close()
      if (poll) clearInterval(poll)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    document.title = lang === 'zh' ? 'PredictX · 预测市场' : 'PredictX · Prediction Markets'
  }, [lang, dark])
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
      if (typeof BroadcastChannel !== 'undefined') {
        const c = new BroadcastChannel('px-sync')
        c.postMessage('refresh')
        c.close()
      }
      return true
    } catch (e) {
      const code =
        e instanceof Error && Object.hasOwn(errors, e.message)
          ? (e.message as keyof typeof errors)
          : 'network'
      toast.error(label(errors[code]))
      if (['duplicate', 'closed', 'settled', 'conflict', 'blocked', 'moved'].includes(code)) {
        try {
          accept(await run())
        } catch {
          setError(true)
        }
      }
      return false
    } finally {
      lock.current = false
      setBusy(false)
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
      <Toaster theme={dark ? 'dark' : 'light'} position="top-center" richColors closeButton />
    </Ctx.Provider>
  )
}
