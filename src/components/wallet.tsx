'use client'
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  LoaderCircle,
  LogOut,
  ShieldCheck,
  WalletCards,
} from 'lucide-react'
import { useX } from './exchange'
import { Modal } from './common'
import { Button } from './ui/button'
import { base } from '@/lib/utils'
import { allowedChain, networks, defaultChain, type NetworkId } from '@/web3/networks'
import {
  discover,
  friendlyError,
  inspectWallet,
  login,
  revokeSession,
  sessionInfo,
  short,
  type Wallet,
  type Session,
} from '@/web3/client'

const Code = lazy(() => import('qrcode.react').then(({ QRCodeSVG }) => ({ default: QRCodeSVG })))

function MobileTransfer({ url }: { url: string }) {
  const { t } = useX()
  const [render, show] = useState(false)
  return (
    <details className="wallet-transfer" onToggle={(e) => show(e.currentTarget.open)}>
      <summary>{t('扫码在手机上打开', 'Open on your phone')}</summary>
      {render && (
        <div>
          <Suspense fallback={<LoaderCircle className="animate-spin" size={18} />}>
            <Code
              value={url}
              size={152}
              level="M"
              marginSize={4}
              role="img"
              title={t('PredictX 链上市场网址', 'PredictX on-chain markets URL')}
            />
          </Suspense>
          <p>
            {t(
              '用手机钱包的浏览器扫码。二维码仅包含网站地址，登录只在手机上生效。',
              'Scan with your wallet browser. This code only opens the site. You sign in on the phone.',
            )}
            <span>{url}</span>
          </p>
        </div>
      )}
    </details>
  )
}

type State = {
  session: Session | null
  wallet: Wallet | null
  ready: boolean
  prefer: (network: NetworkId) => void
  show: (chain?: NetworkId, manage?: boolean) => void
  logout: () => Promise<void>
}
const Context = createContext<State | null>(null)
export function useWallet() {
  const state = useContext(Context)
  if (!state) throw Error('Missing wallet context')
  return state
}

export function NetworkPicker({
  id,
  change,
  disabled = false,
}: {
  id: NetworkId
  change: (c: NetworkId) => void
  disabled?: boolean
}) {
  const { t } = useX()
  return (
    <select
      className="field net-picker"
      aria-label={t('测试网络', 'Test network')}
      disabled={disabled}
      value={id}
      onChange={(e) => {
        const next = Number(e.target.value)
        if (allowedChain(next, location.origin)) change(next)
      }}
    >
      {([42431, 84532, 11155111, 31337] as const)
        .filter(
          (chain) =>
            chain !== 31337 || (typeof location !== 'undefined' && allowedChain(31337, location.origin)),
        )
        .map((chain) => (
          <option key={chain} value={chain}>
            {networks[chain].name}
            {chain === 31337 ? t(' · 本地', ' · Local') : ''}
          </option>
        ))}
    </select>
  )
}

export async function copy(text: string, t: (zh: string, en: string) => string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(t('已复制', 'Copied'))
  } catch {
    toast.error(t('无法访问剪贴板，请长按复制。', 'Clipboard unavailable. Select the text to copy.'))
  }
}
const hintKey = 'predictx.wallet.provider.v1'
type Phase = 'request' | 'switch' | 'sign' | 'verify' | 'logout'
export function WalletProvider({ children }: { children: React.ReactNode }) {
  const { t } = useX()
  const router = useRouter()
  const [session, setSession] = useState<Session | null>(null)
  const [connected, setConnected] = useState<{ provider: Wallet; session: Session } | null>(null)
  const wallet =
    connected &&
    session &&
    connected.session.expiresAt === session.expiresAt &&
    connected.session.chainId === session.chainId &&
    connected.session.address === session.address
      ? connected.provider
      : null
  const [ready, setReady] = useState(false)
  const [providers, setProviders] = useState<Wallet[]>([])
  const [view, setView] = useState<'connect' | 'manage' | null>(null)
  const [chain, setChain] = useState<NetworkId>(defaultChain)
  const [stage, setStage] = useState<Phase | null>(null)
  const [error, setError] = useState('')
  const version = useRef(0),
    lock = useRef(false)
  const preferred = useRef<NetworkId>(defaultChain)
  const prefer = useCallback((id: NetworkId) => {
    preferred.current = id
  }, [])
  const hint = useRef<string | null>(null)
  const onWeb3 = () => window.location.pathname.startsWith(base + '/web3')
  const refresh = useCallback(async () => {
    if (lock.current) return
    const id = ++version.current
    try {
      hint.current = localStorage.getItem(hintKey)
    } catch {}
    try {
      const s = hint.current ? await sessionInfo() : null
      if (version.current !== id) return
      setSession((old) =>
        s &&
        old &&
        old.address === s.address &&
        old.expiresAt === s.expiresAt &&
        old.chainId === s.chainId
          ? old
          : s,
      )
      if (!s) setConnected(null)
    } catch {
      if (version.current === id) {
        setSession(null)
        setConnected(null)
      }
    } finally {
      if (version.current === id) setReady(true)
    }
  }, [])
  useEffect(() => {
    const seen: Wallet[] = []
    const stop = discover((w) => {
      seen.push(w)
      setProviders([...seen])
    })
    void Promise.resolve().then(refresh)
    const sync = (e: StorageEvent) => {
      if (e.key === hintKey || !e.key) {
        setConnected(null)
        void refresh()
      }
    }
    window.addEventListener('storage', sync)
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    return () => {
      stop()
      window.removeEventListener('storage', sync)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
    }
  }, [refresh])
  const logout = useCallback(async () => {
    if (lock.current || !session) return
    lock.current = true
    ++version.current
    setStage('logout')
    setConnected(null)
    setError('')
    let sync = false
    try {
      await revokeSession(session)
      setSession(null)
      setView(null)
      try {
        const local = localStorage.getItem(hintKey)
        if (local?.endsWith(':' + session.expiresAt)) localStorage.removeItem(hintKey)
        else if (local) sync = true
      } catch {}
      hint.current = null
      toast.success(t('已退出钱包登录', 'Signed out of wallet session'))
    } catch (e) {
      if (e instanceof Error && e.message === 'changedSession') {
        setSession(null)
        setView(null)
        sync = true
      } else {
        setError(
          t('服务器未确认退出，请检查网络并重试。', 'Could not revoke the session. Reconnect and retry.'),
        )
        setView('manage')
      }
    } finally {
      setStage(null)
      lock.current = false
      setReady(true)
      if (sync) void refresh()
    }
  }, [session, t, refresh])

  useEffect(() => {
    if (!session) return
    let active = true
    const timer = setTimeout(
      () => {
        if (active) void refresh()
      },
      Math.max(0, session.expiresAt - Date.now() + 200),
    )
    // Matching a saved provider is a local check. A different tab may own the
    // new HTTP-only session. Never sign it out on a failed initial match.
    const matches = providers.filter((p) => p.id + ':' + session.expiresAt === hint.current)
    if (!wallet) {
      if (matches.length === 1 && !lock.current) {
        const candidate = matches[0]
        void inspectWallet(candidate.provider, session)
          .then(() => {
            if (active && !lock.current) setConnected({ provider: candidate, session })
          })
          .catch(() => {})
      }
      return () => {
        active = false
        clearTimeout(timer)
      }
    }
    const handle = () => {
      if (!active || lock.current) return
      void inspectWallet(wallet.provider, session).catch(() => {
        if (active && !lock.current) void logout()
      })
    }
    const lost = () => {
      if (active && !lock.current) void logout()
    }
    wallet.provider.on?.('accountsChanged', handle)
    wallet.provider.on?.('chainChanged', handle)
    wallet.provider.on?.('disconnect', lost)
    return () => {
      active = false
      clearTimeout(timer)
      wallet.provider.removeListener?.('accountsChanged', handle)
      wallet.provider.removeListener?.('chainChanged', handle)
      wallet.provider.removeListener?.('disconnect', lost)
    }
  }, [session, wallet, providers, logout, refresh])

  const show = (network?: NetworkId, manage = false) => {
    // Reopen an outstanding request without starting another prompt.
    if (lock.current) {
      setView(stage === 'logout' ? 'manage' : 'connect')
      return
    }
    setError('')
    setChain(network || (onWeb3() ? preferred.current : session?.chainId) || defaultChain)
    setView(manage && session ? 'manage' : 'connect')
  }
  async function connect(target: Wallet) {
    if (lock.current) return
    lock.current = true
    ++version.current
    setError('')
    setStage('request')
    try {
      const verified = await login(target, chain, setStage)
      hint.current = target.id + ':' + verified.expiresAt
      try {
        localStorage.setItem(hintKey, hint.current)
      } catch {}
      setConnected({ provider: target, session: verified })
      setSession(verified)
      setView(null)
      toast.success(t('钱包签名已验证', 'Wallet signature verified'))
      if (!onWeb3()) router.push('/web3/')
    } catch (e) {
      setError(friendlyError(e, t))
      const current = await sessionInfo().catch(() => null)
      setSession(current)
      setConnected(null)
    } finally {
      setStage(null)
      lock.current = false
      setReady(true)
    }
  }
  const messages = {
    request: t('请在钱包中允许连接', 'Allow the connection in your wallet'),
    switch: t('请确认切换测试网', 'Confirm the test network'),
    sign: t('请核对域名并签署登录消息', 'Check the domain and sign the message'),
    verify: t('正在验证签名', 'Verifying your signature'),
    logout: t('正在退出', 'Signing out'),
  }
  const isPage = typeof window !== 'undefined'
  const addr = isPage ? location.host + base + '/web3/' : ''
  const dest = isPage ? location.origin + base + '/web3/' : ''
  return (
    <Context.Provider value={{ session, wallet, ready, show, logout, prefer }}>
      {children}
      <Modal
        title={view === 'manage' ? t('钱包账户', 'Wallet account') : t('钱包登录', 'Wallet sign-in')}
        open={view !== null}
        close={() => setView(null)}
      >
        {view === 'connect' ? (
          <div className="stack wallet-connect">
            <label>
              {t('登录网络', 'Sign-in network')}
              <NetworkPicker id={chain} change={setChain} disabled={!!stage} />
            </label>
            {providers.map((p, i) => (
              <button key={i} className="wallet-choice" disabled={!!stage} onClick={() => connect(p)}>
                <span className="wallet-glyph">
                  <WalletCards size={21} />
                </span>
                <span>
                  <b>{p.name}</b>
                  <small>
                    {p.id} · {t('签名登录', 'Sign in')}
                  </small>
                </span>
                <ChevronRight size={17} />
              </button>
            ))}
            {!providers.length && (
              <div className="w3-callout">
                <b>{t('在钱包浏览器中打开', 'Open in a wallet browser')}</b>
                <p>
                  {t(
                    '手机可使用 MetaMask、OKX 或其他 EVM 钱包内置浏览器。电脑请启用钱包扩展后刷新。',
                    'Use MetaMask, OKX or another EVM wallet browser. On desktop, enable your wallet extension and reload.',
                  )}
                </p>
                {isPage && location.protocol === 'https:' && (
                  <a
                    className="blue inline-flex items-center gap-1"
                    rel="noopener noreferrer"
                    href={'https://link.metamask.io/dapp/' + addr}
                  >
                    {t('在 MetaMask 中打开', 'Open in MetaMask')} <ExternalLink size={14} />
                  </a>
                )}
                <Button type="button" variant="outline" onClick={() => copy(dest, t)}>
                  <Copy />
                  {t('复制网站地址', 'Copy site URL')}
                </Button>
              </div>
            )}
            {isPage && location.protocol === 'https:' && <MobileTransfer url={dest} />}
            <details className="wallet-network">
              <summary>{t('手动添加网络参数', 'Manual network settings')}</summary>
              <div>
                {networks[chain].name} · Chain ID {chain} · {chain === 42431 ? 'USD' : 'ETH'}
              </div>
              <button type="button" onClick={() => copy(networks[chain].rpc, t)}>
                {networks[chain].rpc}
                <Copy size={14} />
              </button>
              {networks[chain].explorer && (
                <button type="button" onClick={() => copy(networks[chain].explorer, t)}>
                  {networks[chain].explorer}
                  <Copy size={14} />
                </button>
              )}
            </details>
            <div className="wallet-safety">
              <ShieldCheck size={18} />
              <span>
                {t(
                  '仅签署一次性登录消息，不授权代币，不收取手续费。请勿输入助记词或私钥。',
                  'Only sign a one-time login message. No gas or token approval. Never enter a seed phrase or private key.',
                )}
              </span>
            </div>
          </div>
        ) : (
          <div className="stack">
            {session && (
              <>
                <div className="wallet-id">
                  <CheckCircle2 size={17} />
                  {networks[session.chainId].name} · {t('已验证', 'Verified')}
                </div>
                <button className="wallet-addr" onClick={() => copy(session.address, t)}>
                  {session.address}
                  <Copy size={16} />
                </button>
                <p className="helper">
                  {t('会话到期时间', 'Session expires')} {new Date(session.expiresAt).toLocaleString()}
                  <br />
                  {t(
                    '退出将撤销本网站的登录会话，钱包连接权限可在钱包内管理。',
                    'Signing out ends the website session. Manage site permissions in your wallet.',
                  )}
                </p>
                <Button disabled={!!stage} onClick={() => show(session.chainId)}>
                  <WalletCards />
                  {t('更换钱包或网络', 'Change wallet or network')}
                </Button>
              </>
            )}
            <Button disabled={!!stage || !session} variant="outline" onClick={logout}>
              <LogOut />
              {t('退出钱包登录', 'Sign out of wallet')}
            </Button>
          </div>
        )}
        {stage && (
          <div className="wallet-safety" role="status">
            <LoaderCircle className="animate-spin" size={17} />
            {messages[stage]}
          </div>
        )}
        {error && (
          <div role="alert" className="wallet-error">
            {error}
          </div>
        )}
      </Modal>
    </Context.Provider>
  )
}

export function WalletButton({ className = '' }: { className?: string }) {
  const { session, show, ready } = useWallet()
  const { t } = useX()
  return (
    <button
      className={'wallet-trigger ' + className}
      disabled={!ready}
      onClick={() => show(undefined, !!session)}
    >
      <WalletCards size={17} />
      {session ? short(session.address) : t('钱包登录', 'Connect wallet')}
    </button>
  )
}
