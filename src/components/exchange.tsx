'use client'
import { useCallback, createContext, useContext, useEffect, useState, useRef } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Toaster, toast } from 'sonner'
import { type Lang, type View, type Action, type Pair } from '@domain/model'
import { errors } from '@domain/engine'
import { base } from '@/lib/utils'
import { run, authenticate, signOut, remote } from '@/lib/gateway'
import { Button } from './ui/button'
import { RefreshCw, CloudOff } from 'lucide-react'
type Data = View & { guest: boolean }
type Store = {
  unavailable: boolean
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
function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Private wallet browsers may allow preferences only for the current tab.
  }
}
function Loader({ walletPath }: { walletPath?: string }) {
  if (walletPath)
    return (
      <div className="wrap boot-wallet" role="status" aria-label="Loading">
        <div className="skeleton h-14" />
        <div className="skeleton h-24" />
        <div className="boot-columns">
          <div className="skeleton h-80" />
          <div className="skeleton h-80" />
        </div>
        <noscript>请启用 JavaScript 以查看链上数据。 Enable JavaScript to view on-chain data.</noscript>
        <a
          className="boot-reload"
          href={base + (walletPath.startsWith('/web3/receipts') ? '/web3/receipts/' : '/web3/')}
        >
          重新加载 · Reload
        </a>
      </div>
    )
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
  const pathname = usePathname()
  const walletOnly = pathname === '/web3' || pathname.startsWith('/web3/')
  const [ready, setReady] = useState(false)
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
    seq = useRef(0)
  const t = useCallback((z: string, e: string) => (lang === 'zh' ? z : e), [lang])
  const label = (p: Pair) => p[lang === 'zh' ? 0 : 1]
  const invalidate = useCallback(() => ++seq.current, [])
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
    const version = invalidate()
    try {
      const v = await run()
      if (version === seq.current) accept(v)
    } catch {
      if (version === seq.current) setError(true)
    }
  }, [accept, invalidate])
  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      try {
        setLang(localStorage.getItem('px-lang') === 'en' ? 'en' : 'zh')
        setDark(localStorage.getItem('px-theme') === 'dark')
        setHidden(localStorage.getItem('px-hide-balance') === '1')
      } catch {}
      setReady(true)
    })
    const syncPreferences = (e: StorageEvent) => {
      if (e.key === 'px-hide-balance') setHidden(e.newValue === '1')
      if (e.key === 'px-lang') setLang(e.newValue === 'en' ? 'en' : 'zh')
      if (e.key === 'px-theme') setDark(e.newValue === 'dark')
    }
    window.addEventListener('storage', syncPreferences)
    return () => {
      active = false
      window.removeEventListener('storage', syncPreferences)
    }
  }, [])
  // Wallet pages use the UI preferences and toast host only. Never create a
  // demo account, open IndexedDB or wait for Supabase on a direct wallet visit.
  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      if (walletOnly) {
        // On return, load the current demo account instead of briefly showing
        // a previous tab's cached balance or identity.
        setData(undefined)
        setError(false)
      } else void refresh()
    })
    if (walletOnly)
      return () => {
        active = false
      }
    const timer = setInterval(() => tick(Date.now() + offset.current), 5000)
    try {
      const channel = new BroadcastChannel('px-sync')
      channel.onmessage = refresh
      peerChannel.current = channel
    } catch {
      // Storage partitions can disable this API. Focus refresh still works.
    }
    const syncAccount = (e: StorageEvent) => {
      if (e.key === 'predictx.user.v1' || !e.key) void refresh()
    }
    window.addEventListener('storage', syncAccount)
    const poll = remote
      ? setInterval(() => {
          if (!document.hidden) void refresh()
        }, 30000)
      : null
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      invalidate()
      pendingRefresh.current = false
      clearInterval(timer)
      peerChannel.current?.close()
      peerChannel.current = null
      window.removeEventListener('storage', syncAccount)
      if (poll) clearInterval(poll)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh, invalidate, walletOnly])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    const section = pathname.startsWith('/web3/receipts')
      ? t('测试网交易回执', 'Testnet receipts')
      : walletOnly
        ? t('链上市场 · 测试网', 'On-chain testnet')
        : t('预测市场', 'Prediction Markets')
    document.title = 'PredictX · ' + section
  }, [lang, dark, pathname, walletOnly, t])
  const toggleHidden = () => {
    setHidden(!hidden)
    remember('px-hide-balance', hidden ? '0' : '1')
  }
  const toggleTheme = () => {
    remember('px-theme', !dark ? 'dark' : 'light')
    setDark(!dark)
  }
  const toggleLang = () => {
    const l = lang === 'zh' ? 'en' : 'zh'
    remember('px-lang', l)
    setLang(l)
  }
  async function submit(task: () => Promise<Data>) {
    if (walletOnly || lock.current) return false
    lock.current = true
    const version = invalidate()
    setBusy(true)
    try {
      const snapshot = await task()
      if (version === seq.current) accept(snapshot)
      peerChannel.current?.postMessage('refresh')
      return true
    } catch (e) {
      if (version !== seq.current) return false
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
  if (!ready) return <Loader walletPath={walletOnly ? pathname : undefined} />
  if (!walletOnly && !data)
    return !error ? (
      <Loader />
    ) : (
      <div className="center-box">
        <CloudOff size={34} />
        <p role="alert">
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
        {/* A synchronous IndexedDB denial can leave its cached open promise
            rejected. A fresh document retries access after permission changes. */}
        <Button onClick={remote ? refresh : () => window.location.reload()}>
          <RefreshCw />
          {t('重试', 'Retry')}
        </Button>
        <Link className="blue text-sm font-medium" href="/web3/">
          {t('进入 Web3 链上市场', 'Open Web3 markets')}
        </Link>
      </div>
    )
  return (
    <Ctx.Provider
      value={{
        unavailable: walletOnly,
        // Only the demo subtree consumes this field. Do not invent an account
        // or a balance to satisfy the data contract on wallet-only routes.
        get data() {
          if (!data) throw Error('Demo data unavailable on this route')
          return data
        },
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
        refresh: () => {
          if (!walletOnly) void refresh()
        },
        execute: (action, key) =>
          data
            ? submit(() => run({ key: key ?? crypto.randomUUID(), action }, data.me.id))
            : Promise.resolve(false),
        auth: (email, pass, name) =>
          submit(async () => {
            if (email && pass) await authenticate(email, pass, name)
            else await signOut()
            return run()
          }),
      }}
    >
      {!walletOnly && error && (
        <button className="error-bar" onClick={refresh}>
          {label(errors.network)} ↻
        </button>
      )}
      {!walletOnly && data?.me.blocked && <div className="error-bar">{label(errors.blocked)}</div>}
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
