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
import { toast, Toaster } from 'sonner'
import {
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  LoaderCircle,
  LogOut,
  ShieldCheck,
  ShieldAlert,
  WalletCards,
} from 'lucide-react'
import { useWalletUI, WalletModal } from './wallet-ui'
import '../app/wallet.css'
import { allowedChain, networks, defaultChain, type NetworkId } from '@/web3/networks'
import {
  discover,
  friendlyError,
  inspectWallet,
  identityChanged,
  riskWarning,
  login,
  revokeSession,
  sessionInfo,
  short,
  watchWallet,
  type Wallet,
  type Session,
} from '@/web3/client'

const Code = lazy(() => import('qrcode.react').then(({ QRCodeSVG }) => ({ default: QRCodeSVG })))
const base = process.env.NEXT_PUBLIC_BASE_PATH || ''

function MobileTransfer({ url }: { url: string }) {
  const { t } = useWalletUI()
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
  stage: Phase | null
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
  const { t } = useWalletUI()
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
      {([defaultChain, 31337] as const)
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
type Phase = 'request' | 'switch' | 'review' | 'sign' | 'verify' | 'recover' | 'logout'
export function WalletProvider({ children }: { children: React.ReactNode }) {
  const { t, lang } = useWalletUI()
  const [session, setSession] = useState<Session | null>(null)
  const [connected, setConnected] = useState<{ provider: Wallet; session: Session } | null>(null)
  const [providers, setProviders] = useState<Wallet[]>([])
  const duplicate = (p: Wallet) => providers.some((other) => other !== p && other.id === p.id)
  const wallet =
    connected &&
    session &&
    !duplicate(connected.provider) &&
    connected.session.expiresAt === session.expiresAt &&
    connected.session.chainId === session.chainId &&
    connected.session.address === session.address
      ? connected.provider
      : null
  const [ready, setReady] = useState(false)
  const [view, setView] = useState<'connect' | 'manage' | null>(null)
  const [chain, setChain] = useState<NetworkId>(defaultChain)
  const [stage, setStage] = useState<Phase | null>(null)
  const [signingAddress, setSigningAddress] = useState('')
  const [error, setError] = useState('')
  const version = useRef(0),
    lock = useRef(false)
  const pending = useRef<{ id: string; controller: AbortController } | null>(null)
  const dismissed = useRef(false)
  const reviewAction = useRef<null | (() => void)>(null)
  const [unsafe, setUnsafe] = useState(false)
  const invalidate = useCallback(() => {
    ++version.current
    pending.current?.controller.abort()
  }, [])
  const preferred = useRef<NetworkId | null>(null)
  const prefer = useCallback((id: NetworkId) => {
    preferred.current = id
  }, [])
  const hint = useRef<string | null>(null)
  const refresh = useCallback(async () => {
    if (lock.current) return
    const id = ++version.current
    try {
      hint.current = localStorage.getItem(hintKey)
    } catch {
      hint.current = null
    }
    try {
      // Only the HttpOnly cookie carries identity. Local storage may be
      // missing after a privacy cleanup, even with a valid server session.
      const s = await sessionInfo()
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
      if (pending.current?.id === w.id && seen.some((entry) => entry.id === w.id))
        pending.current.controller.abort()
      seen.push(w)
      setProviders([...seen])
    })
    void Promise.resolve().then(refresh)
    const sync = (e: StorageEvent) => {
      if (e.key === hintKey || !e.key) {
        pending.current?.controller.abort()
        setConnected(null)
        void refresh()
      }
    }
    const visible = () => {
      if (!document.hidden) void refresh()
    }
    window.addEventListener('storage', sync)
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', visible)
    return () => {
      invalidate()
      stop()
      window.removeEventListener('storage', sync)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [refresh, invalidate])
  const logout = useCallback(async () => {
    if (lock.current || !session) return
    lock.current = true
    ++version.current
    setStage('logout')
    setConnected(null)
    hint.current = null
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
    // Drop local signing capability at the deadline even if a wallet prompt
    // is open or the network is unavailable.
    const timer = setTimeout(
      () => {
        setSession((current) => (current === session ? null : current))
        setConnected((current) => (current?.session === session ? null : current))
        void refresh()
      },
      Math.max(0, session.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [session, refresh])

  useEffect(() => {
    if (!session || stage || unsafe) return
    let active = true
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
      }
    }
    let checking = false
    let again = false
    const lost = () => {
      if (active && !lock.current) void logout()
    }
    const handle = () => {
      if (!active || lock.current) return
      if (checking) {
        again = true
        return
      }
      checking = true
      // Recheck once after an event burst. A provider may emit an event in
      // response to every read, so never recursively poll from its callback.
      void inspectWallet(wallet.provider, session)
        .then(() => {
          if (again && active && !lock.current) return inspectWallet(wallet.provider, session)
        })
        .catch((e: unknown) => {
          if (!active || lock.current) return
          if (identityChanged(e)) lost()
          else {
            // A transient provider read cannot authorize an action. Detach
            // the signer locally, preserving the verified cookie on the server.
            setConnected(null)
            if (riskWarning(e)) {
              setUnsafe(true)
              setError(friendlyError(e, t))
            }
          }
        })
        .finally(() => {
          checking = false
          again = false
        })
    }
    const visible = () => {
      if (!document.hidden) handle()
    }
    const stop = watchWallet(wallet.provider, handle, lost)
    window.addEventListener('focus', handle)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      stop()
      window.removeEventListener('focus', handle)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [session, wallet, providers, logout, stage, t, unsafe])

  const show = (network?: NetworkId, manage = false) => {
    dismissed.current = false
    // Reopen an outstanding request without starting another prompt.
    if (lock.current) {
      setView(stage === 'logout' ? 'manage' : 'connect')
      return
    }
    setError('')
    const selected = network ?? preferred.current ?? session?.chainId ?? defaultChain
    setChain(allowedChain(selected, location.origin) ? selected : defaultChain)
    setView(manage && session ? 'manage' : 'connect')
  }
  async function connect(target: Wallet) {
    if (lock.current || duplicate(target) || unsafe) return
    lock.current = true
    const id = ++version.current
    const controller = new AbortController()
    pending.current = { id: target.id, controller }
    setError('')
    setStage('request')
    setConnected(null)
    try {
      const start = () =>
        login(target, chain, setStage, {
          signal: controller.signal,
          expected: session,
          review: (address) =>
            new Promise<void>((resolve, reject) => {
              const signal = controller.signal
              const clear = () => {
                clearTimeout(timer)
                signal.removeEventListener('abort', cancel)
                reviewAction.current = null
              }
              const cancel = () => {
                clear()
                reject(Error('loginCancelled'))
              }
              const timer = setTimeout(cancel, 180000)
              if (signal.aborted || dismissed.current) {
                cancel()
                return
              }
              signal.addEventListener('abort', cancel, { once: true })
              reviewAction.current = () => {
                clear()
                resolve()
              }
              setSigningAddress(address)
              setStage('review')
            }),
          issued: (address) => {
            // The challenge replaces the HTTP-only cookie. Invalidate the old
            // display in this window and any tabs that were using that session.
            hint.current = null
            setSigningAddress(address)
            setSession(null)
            try {
              if (session && localStorage.getItem(hintKey)?.endsWith(':' + session.expiresAt))
                localStorage.removeItem(hintKey)
            } catch {}
          },
        })
      const verified = navigator.locks
        ? await navigator.locks.request('predictx.wallet.sign-in', { ifAvailable: true }, (token) => {
            if (!token) throw Error('loginBusy')
            return start()
          })
        : await start()
      if (version.current !== id) return
      hint.current = target.id + ':' + verified.expiresAt
      try {
        localStorage.setItem(hintKey, hint.current)
      } catch {}
      setConnected({ provider: target, session: verified })
      setSession(verified)
      setView(null)
      toast.success(t('钱包签名已验证', 'Wallet signature verified'))
    } catch (e) {
      if (version.current !== id) return
      if (riskWarning(e)) setUnsafe(true)
      const message = friendlyError(e, t)
      setError(message)
      if (dismissed.current) toast.error(message)
      setStage('recover')
      const current = await sessionInfo().catch(() => null)
      if (version.current !== id) return
      try {
        hint.current = localStorage.getItem(hintKey)
      } catch {}
      setSession(current)
      setConnected(null)
    } finally {
      pending.current = null
      reviewAction.current = null
      setSigningAddress('')
      setStage(null)
      lock.current = false
      setReady(true)
    }
  }
  const messages = {
    request: t('请在钱包中核对连接请求', 'Review the connection request in your wallet'),
    switch: t('正在核对测试网络和钱包地址', 'Checking the test network and account'),
    review: t('已连接，尚未登录', 'Connected, not signed in'),
    sign: t('请核对钱包内的登录消息', 'Review the sign-in message in your wallet'),
    verify: t('正在验证签名', 'Verifying your signature'),
    recover: t('正在核对登录状态', 'Checking your session'),
    logout: t('正在退出', 'Signing out'),
  }
  const isPage = typeof window !== 'undefined'
  const home = base + (lang === 'en' ? '/en/' : '/')
  const addr = isPage ? location.host + home : ''
  const dest = isPage ? location.origin + home : ''
  const manage = view === 'manage' && !!session
  const progress = stage && (
    <div className="wallet-safety" role="status">
      {stage === 'review' ? (
        <WalletCards size={18} />
      ) : (
        <LoaderCircle className="animate-spin shrink-0" size={17} />
      )}
      <span className="min-w-0">
        <b>{messages[stage]}</b>
        {(stage === 'review' || stage === 'sign') && isPage && signingAddress && (
          <span className="mt-1 block break-all font-mono text-xs">
            {location.host}
            <br />
            {signingAddress}
            <br />
            {networks[chain].name} · {chain}
          </span>
        )}
      </span>
    </div>
  )
  return (
    <Context.Provider
      value={{
        session: stage ? null : session,
        wallet: stage || unsafe ? null : wallet,
        stage,
        ready,
        show,
        logout,
        prefer,
      }}
    >
      {children}
      <Toaster position="bottom-center" duration={3200} toastOptions={{ className: 'wallet-toast' }} />
      <WalletModal
        title={manage ? t('钱包账户', 'Wallet account') : t('钱包登录', 'Wallet sign-in')}
        open={view !== null}
        close={() => {
          dismissed.current = true
          if (stage === 'review') pending.current?.controller.abort()
          setView(null)
        }}
      >
        {!manage ? (
          <div className="wallet-stack wallet-connect">
            <div className="wallet-risk">
              <ShieldAlert size={17} />
              <span>
                {unsafe ? t('已停止钱包操作。', 'Wallet actions stopped. ') : ''}
                {t(
                  '如果钱包提示网站危险，请拒绝连接，切勿签名、充值或关闭防护。',
                  'If your wallet flags this site, reject the request. Do not sign, send funds or disable protection.',
                )}{' '}
                <a
                  target="_blank"
                  rel="noopener noreferrer"
                  href="https://support.metamask.com/stay-safe/safety-in-web3/deceptive-site-ahead-when-trying-to-connect-to-a-site/"
                >
                  {t('安全说明', 'Safety guide')}
                </a>
              </span>
            </div>
            {progress}
            {stage === 'review' && (
              <>
                <p className="wallet-help">
                  {t(
                    '下一步仅验证此地址的所有权。登录不发交易，不申请代币授权，也无需 ETH。',
                    'The next step verifies ownership of this address. No transaction, token approval or ETH is needed.',
                  )}
                </p>
                <button
                  className="wallet-action wallet-primary wallet-continue"
                  type="button"
                  onClick={() => reviewAction.current?.()}
                >
                  {t('请求一次性登录签名', 'Request sign-in signature')}
                </button>
              </>
            )}
            {(stage === 'request' || stage === 'switch' || stage === 'review' || stage === 'sign') && (
              <button
                type="button"
                className="wallet-action"
                onClick={() => {
                  setStage('recover')
                  pending.current?.controller.abort()
                }}
              >
                {t('停止本次登录', 'Stop sign-in')}
              </button>
            )}
            {stage !== 'review' && !unsafe && (
              <>
                {providers.some(duplicate) && (
                  <div className="wallet-error" role="alert">
                    {t(
                      '多个扩展使用相同的钱包标识。请仅保留可信扩展后刷新。',
                      'Duplicate wallet IDs detected. Disable untrusted extensions and reload.',
                    )}
                  </div>
                )}
                <label>
                  {t('登录网络', 'Sign-in network')}
                  <NetworkPicker id={chain} change={setChain} disabled={!!stage} />
                </label>
                {providers.map((p, i) => (
                  <button
                    key={i}
                    className="wallet-choice"
                    disabled={!!stage || duplicate(p)}
                    onClick={() => connect(p)}
                  >
                    <span className="wallet-glyph">
                      <WalletCards size={21} />
                    </span>
                    <span>
                      <b>
                        <bdi>{p.name}</bdi>
                      </b>
                      <small>
                        {p.id} · {t('连接账户', 'Connect account')}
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
                    <button type="button" className="wallet-action" onClick={() => copy(dest, t)}>
                      <Copy size={16} />
                      {t('复制网站地址', 'Copy site URL')}
                    </button>
                  </div>
                )}
                {isPage && location.protocol === 'https:' && <MobileTransfer url={dest} />}
                <details className="wallet-network">
                  <summary>{t('手动添加网络参数', 'Manual network settings')}</summary>
                  <div>
                    {networks[chain].name} · Chain ID {chain} · {t('测试 ETH', 'Test ETH')}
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
              </>
            )}
            <div className="wallet-safety">
              <ShieldCheck size={18} />
              <span>
                {t(
                  '钱包名称由扩展提供，请只选可信钱包。登录仅签署一次性消息，无代币授权或手续费。请勿输入助记词或私钥。',
                  'Wallet names come from extensions. Choose a trusted wallet. Sign-in needs one message, no gas or token approval. Never enter a seed phrase or private key.',
                )}
              </span>
            </div>
          </div>
        ) : (
          <div className="wallet-stack">
            {session && (
              <>
                <div className="wallet-id">
                  <CheckCircle2 size={17} />
                  {networks[session.chainId].name} · {t('会话已验证', 'Session verified')}
                </div>
                {!wallet && !stage && (
                  <p className="wallet-help">
                    {t(
                      '未连接匹配的钱包。交易前请重新登录。',
                      'No matching wallet is connected. Sign in again to trade.',
                    )}
                  </p>
                )}
                <button className="wallet-addr" onClick={() => copy(session.address, t)}>
                  {session.address}
                  <Copy size={16} />
                </button>
                <p className="wallet-help">
                  {t('会话到期时间', 'Session expires')}{' '}
                  {new Date(session.expiresAt).toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN')}
                  <br />
                  {t(
                    '退出只结束网站会话。退出、换账户或关闭页面后，链上授权仍有效。要提前停止代理交易，请用所有者账户在授权钱包中撤销并核验回执。',
                    'Signing out only ends this session. Agent permissions stay active on-chain after sign-out, an account switch or closing this page. To stop an agent early, use the owner account to revoke access in Agent wallet and verify the receipt.',
                  )}
                </p>
                <button
                  type="button"
                  className="wallet-action wallet-primary"
                  disabled={!!stage}
                  onClick={() => show(session.chainId)}
                >
                  <WalletCards size={16} />
                  {t('更换钱包或网络', 'Change wallet or network')}
                </button>
              </>
            )}
            <button
              type="button"
              className="wallet-action"
              disabled={!!stage || !session}
              onClick={logout}
            >
              <LogOut size={16} />
              {t('退出钱包登录', 'Sign out of wallet')}
            </button>
          </div>
        )}
        {manage && progress}
        {error && (
          <div role="alert" className="wallet-error">
            {error}
          </div>
        )}
      </WalletModal>
    </Context.Provider>
  )
}

export function WalletButton({ className = 'top-wallet' }: { className?: string }) {
  const { session, show, ready, stage } = useWallet()
  const { t } = useWalletUI()
  return (
    <button
      className={'wallet-trigger ' + className}
      type="button"
      aria-haspopup="dialog"
      aria-busy={!!stage}
      data-verified={session ? 'true' : undefined}
      disabled={!ready}
      onClick={() => show(undefined, !!session)}
    >
      <WalletCards size={17} />
      {stage
        ? stage === 'logout'
          ? t('退出中…', 'Signing out…')
          : t('登录中…', 'Signing in…')
        : session
          ? short(session.address)
          : t('钱包登录', 'Connect wallet')}
    </button>
  )
}
