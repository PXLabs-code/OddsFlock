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
  useSyncExternalStore,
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
import {
  diagnosticStep,
  startDiagnosticAttempt,
  WalletDiagnostics,
  stageName,
} from './wallet-diagnostics'
import '../app/wallet.css'
import { allowedChain, networks, defaultChain, type NetworkId } from '@/web3/networks'
import { blockWallet, subscribeWalletBlock, walletBlocked, walletBlockReason } from '@/web3/wallet-policy'
import {
  assertSigner,
  discover,
  friendlyError,
  inspectWallet,
  identityChanged,
  riskWarning,
  login,
  loginCode,
  loginRetryAfter,
  revokeSession,
  sessionStatus,
  short,
  walletConflict,
  watchWallet,
  type LoginCode,
  type LoginDiagnostic,
  type LoginStage,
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
              title={t('OddsFlock 链上市场网址', 'OddsFlock on-chain markets URL')}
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
  blocked: boolean
  status: string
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
type Phase =
  'request' | 'switch' | 'review' | 'challenge' | 'resume' | 'sign' | 'verify' | 'recover' | 'logout'
type Failure = { stage: LoginStage; code: LoginCode; message: string; logout?: boolean }
function savedProvider() {
  try {
    return localStorage.getItem(hintKey)
  } catch {
    return null
  }
}

export function WalletProvider({
  children,
  staticExport = false,
}: {
  children: React.ReactNode
  staticExport?: boolean
}) {
  const { t, lang } = useWalletUI()
  // The Worker serves static HTML. Render the public restriction even before
  // hydration. The live policy still comes from the actual browser origin.
  const block = useSyncExternalStore(subscribeWalletBlock, walletBlockReason, () =>
    staticExport ? ('readOnly' as const) : null,
  )
  const blocked = block !== null
  const [reportedRisk, setReportedRisk] = useState(false)
  const [session, setSession] = useState<Session | null>(null)
  const [connected, setConnected] = useState<{ provider: Wallet; session: Session } | null>(null)
  const [providers, setProviders] = useState<Wallet[]>([])
  const duplicate = (p: Wallet) => {
    const current = providers.find((other) => other.provider === p.provider) ?? p
    return providers.some((other) => walletConflict(current, other))
  }
  const wallet =
    !blocked &&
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
  const [error, setError] = useState<Failure | null>(null)
  const [sessionFailure, setSessionFailure] = useState<Failure | null>(null)
  const [steps, setSteps] = useState<ReturnType<typeof diagnosticStep>[]>([])
  const [attempt, setAttempt] = useState('')
  const started = useRef(0)
  function beginDiagnostic() {
    const { start, label } = startDiagnosticAttempt()
    setAttempt(label)
    started.current = start
    setSteps([diagnosticStep({ stage: 'wallet_discovery', result: 'ok' }, start)])
  }
  function recordStep(event: LoginDiagnostic) {
    const row = diagnosticStep(event, started.current)
    setSteps((old) => [...old.filter((step) => step.stage !== row.stage), row])
  }
  const [cooldown, setCooldown] = useState(0)
  const [checking, setChecking] = useState(false)
  const [recheck, setRecheck] = useState<{ wallet: Wallet; session: Session } | null>(null)
  const version = useRef(0),
    lock = useRef(false)
  const pending = useRef<{ wallet: Wallet; controller: AbortController } | null>(null)
  const dismissed = useRef(false)
  const reviewAction = useRef<null | (() => void)>(null)
  const cooling = cooldown > 0
  useEffect(() => {
    if (!cooling) return
    const timer = setInterval(() => setCooldown(loginRetryAfter()), 1000)
    return () => clearInterval(timer)
  }, [cooling])
  const invalidate = useCallback(() => {
    ++version.current
    pending.current?.controller.abort()
  }, [])
  const preferred = useRef<NetworkId | null>(null)
  const prefer = useCallback((id: NetworkId) => {
    preferred.current = id
  }, [])
  const hint = useRef<string | null>(null)
  const sessionChanges = useRef<BroadcastChannel | null>(null)
  // A legacy bridge may advertise its identifier only after sign-in has
  // completed. Upgrade the hint only for the verified, unambiguous object.
  // Never use a fallback index for restoration or overwrite another login.
  useEffect(() => {
    if (!wallet || !session || checking || stage || sessionFailure || walletBlocked()) return
    if (!wallet.id.startsWith('injected-') || session.expiresAt <= Date.now()) return
    const announced = providers.find((candidate) => candidate.provider === wallet.provider)
    if (!announced || announced.id.startsWith('injected-')) return
    const previous = wallet.id + ':' + session.expiresAt
    const next = announced.id + ':' + session.expiresAt
    try {
      if (hint.current !== previous || localStorage.getItem(hintKey) !== previous) return
      localStorage.setItem(hintKey, next)
      hint.current = next
    } catch {
      // Without storage the user can reconnect explicitly after a reload.
    }
  }, [wallet, session, checking, stage, sessionFailure, providers])
  const invalidateHint = useCallback((expected: Session) => {
    // Never overwrite a newer hint just to notify another tab. Where storage
    // isn't available, a transient signal asks tabs to recheck their Cookie.
    try {
      if (localStorage.getItem(hintKey)?.endsWith(':' + expected.expiresAt)) {
        localStorage.removeItem(hintKey)
        return
      }
    } catch {}
    try {
      sessionChanges.current?.postMessage('changed')
    } catch {}
  }, [])
  const refresh = useCallback(async () => {
    if (lock.current) return
    const id = ++version.current
    hint.current = savedProvider()
    try {
      // Only the HttpOnly cookie carries identity. Local storage may be
      // missing after a privacy cleanup, even with a valid server session.
      const { session: s, readOnly } = await sessionStatus()
      if (version.current !== id) return
      setSessionFailure(null)
      setSession((old) =>
        s &&
        old &&
        old.address === s.address &&
        old.expiresAt === s.expiresAt &&
        old.chainId === s.chainId
          ? old
          : s,
      )
      if (!s || readOnly || walletBlocked()) setConnected(null)
      return s
    } catch (e) {
      if (version.current === id) {
        setSessionFailure({
          stage: 'session_confirmed',
          code: loginCode(e),
          message: friendlyError(e, t),
        })
        setSession(null)
        setConnected(null)
      }
    } finally {
      if (version.current === id) setReady(true)
    }
  }, [t])
  useEffect(() => {
    // Never even discover an extension before the server policy is known.
    if (!ready || sessionFailure || blocked || walletBlocked()) return
    const seen = new Map<Wallet['provider'], Wallet>()
    return discover((w) => {
      seen.set(w.provider, w)
      const available = [...seen.values()]
      const attempt = pending.current
      if (attempt) {
        if (attempt.wallet.provider === w.provider) attempt.wallet = w
        if (available.some((other) => walletConflict(attempt.wallet, other)))
          attempt.controller.abort(Error('changedSession'))
      }
      setProviders(available)
    })
  }, [ready, sessionFailure, blocked])
  useEffect(() => {
    const stop = subscribeWalletBlock(() => pending.current?.controller.abort())
    void Promise.resolve().then(refresh)
    const recheck = () => {
      pending.current?.controller.abort(Error('changedSession'))
      setConnected(null)
      void refresh()
    }
    const sync = (e: StorageEvent) => {
      if (e.key === hintKey || !e.key) recheck()
    }
    try {
      const channel = new BroadcastChannel(hintKey)
      channel.onmessage = ({ data }) => {
        if (data === 'changed') recheck()
      }
      sessionChanges.current = channel
    } catch {
      // Focus, visibility and the final server check still apply.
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
      sessionChanges.current?.close()
      sessionChanges.current = null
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
    setChecking(false)
    setRecheck(null)
    hint.current = null
    setError(null)
    let sync = false
    try {
      await revokeSession(session)
      invalidateHint(session)
      // A guarded logout cannot erase another tab's replacement Cookie.
      // Confirm that the browser actually sees an empty session.
      const current = (await sessionStatus()).session
      if (current) throw Error(current.expiresAt === session.expiresAt ? 'unavailable' : 'changedSession')
      setSession(null)
      setView(null)
      toast.success(t('已退出钱包登录', 'Signed out of wallet session'))
    } catch (e) {
      if (e instanceof Error && e.message === 'changedSession') {
        setSession(null)
        setView(null)
        sync = true
      } else {
        setError({
          stage: 'session_confirmed',
          code: loginCode(e),
          logout: true,
          message: t(
            '服务器未确认退出，请检查网络并重试。',
            'Could not confirm sign-out. Check your connection and retry.',
          ),
        })
        setView('manage')
      }
    } finally {
      setStage(null)
      lock.current = false
      setReady(true)
      if (sync) void refresh()
    }
  }, [session, t, refresh, invalidateHint])

  useEffect(() => {
    if (!session) return
    // Drop local signing capability at the deadline even if a wallet prompt
    // is open or the network is unavailable.
    const timer = setTimeout(
      () => {
        setSession((current) => (current === session ? null : current))
        setConnected((current) => (current?.session === session ? null : current))
        if (!lock.current && !walletBlocked()) {
          const message = t(
            '登录会话已到期，已停止签名操作。',
            'Session expired. Signing is unavailable.',
          )
          setError({ stage: 'session_confirmed', code: 'EXPIRED', message })
          toast.info(message)
        }
        void refresh()
      },
      Math.max(0, session.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [session, refresh, t])

  useEffect(() => {
    if (!session || stage || blocked || sessionFailure) return
    let active = true
    // Matching a saved provider is a local check. A different tab may own the
    // new HTTP-only session. Never sign it out on a failed initial match.
    const matches = providers.filter(
      (p) =>
        !p.id.startsWith('injected-') &&
        p.id + ':' + session.expiresAt === hint.current &&
        !providers.some((other) => walletConflict(p, other)),
    )
    if (!wallet) {
      if (matches.length === 1 && !lock.current) {
        const candidate = matches[0]
        void inspectWallet(candidate.provider, session)
          .then(() => {
            if (active && !lock.current && !walletBlocked())
              setConnected({ provider: candidate, session })
          })
          .catch((e: unknown) => {
            if (riskWarning(e)) blockWallet()
            if (active && !lock.current)
              setError({ stage: 'application_ready', code: loginCode(e), message: friendlyError(e, t) })
          })
      }
      return () => {
        active = false
      }
    }
    let inFlight = false
    let again = false
    const lost = () => {
      if (active && !lock.current && !walletBlocked()) void logout()
    }
    const handle = () => {
      if (!active || lock.current) return
      if (inFlight) {
        again = true
        return
      }
      inFlight = true
      setChecking(true)
      // Recheck once after an event burst. A provider may emit an event in
      // response to every read, so never recursively poll from its callback.
      void inspectWallet(wallet.provider, session)
        .then(() => {
          if (again && active && !lock.current) return inspectWallet(wallet.provider, session)
        })
        .catch((e: unknown) => {
          if (!active || lock.current) return
          if (riskWarning(e)) blockWallet()
          else if (identityChanged(e)) lost()
          else {
            // A transient provider read cannot authorize an action. Detach
            // the signer locally, preserving the verified cookie on the server.
            setConnected(null)
            hint.current = null
            setError({ stage: 'application_ready', code: loginCode(e), message: friendlyError(e, t) })
          }
        })
        .finally(() => {
          inFlight = false
          if (active) setChecking(false)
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
      if (inFlight) setChecking(false)
      stop()
      window.removeEventListener('focus', handle)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [session, wallet, providers, logout, stage, t, blocked, sessionFailure])

  const show = (network?: NetworkId, manage = false) => {
    dismissed.current = false
    // Reopen an outstanding request without starting another prompt.
    if (lock.current) {
      setView(stage === 'logout' ? 'manage' : 'connect')
      return
    }
    if (!blocked) setError(null)
    const selected = network ?? preferred.current ?? session?.chainId ?? defaultChain
    setChain(allowedChain(selected, location.origin) ? selected : defaultChain)
    setView((manage || blocked) && session ? 'manage' : 'connect')
  }
  function enableWallet(target: Wallet, verified: Session) {
    if (pending.current?.wallet.provider === target.provider) target = pending.current.wallet
    hint.current = target.id + ':' + verified.expiresAt
    try {
      localStorage.setItem(hintKey, hint.current)
    } catch {
      try {
        sessionChanges.current?.postMessage('changed')
      } catch {}
    }
    setConnected({ provider: target, session: verified })
    setSession(verified)
    setError(null)
    setRecheck(null)
    recordStep({ stage: 'application_ready', result: 'ok' })
    setView(null)
  }

  // A dropped verify response leaves the origin of any observed session
  // uncertain. Only a deliberate, read-only match can enable this signer.
  async function matchSession(target: Wallet, expected: Session, resume = false) {
    if (
      expected !== session ||
      lock.current ||
      checking ||
      sessionFailure ||
      walletBlocked() ||
      duplicate(target) ||
      !providers.some((candidate) => candidate.provider === target.provider)
    )
      return
    lock.current = true
    const id = ++version.current
    const controller = new AbortController()
    pending.current = { wallet: target, controller }
    if (!resume) beginDiagnostic()
    recordStep({ stage: 'application_ready', result: 'start' })
    setStage('recover')
    setError(null)
    try {
      // Only session, eth_accounts and eth_chainId. Never ask for new
      // permission, switch a network, request a challenge or replay a proof.
      await assertSigner(target.provider, expected)
      if (version.current !== id || controller.signal.aborted || walletBlocked()) return
      enableWallet(target, expected)
      toast.success(t('已核对当前会话、账户和网络', 'Session, account and network confirmed'))
    } catch (e) {
      if (riskWarning(e)) blockWallet()
      if (version.current === id) {
        recordStep({ stage: 'application_ready', result: 'error', code: loginCode(e) })
        setError({ stage: 'application_ready', code: loginCode(e), message: friendlyError(e, t) })
      }
    } finally {
      pending.current = null
      lock.current = false
      setStage(null)
      if (controller.signal.aborted) void refresh()
    }
  }

  async function connect(target: Wallet) {
    if (
      lock.current ||
      !ready ||
      sessionFailure ||
      duplicate(target) ||
      walletBlocked() ||
      loginRetryAfter()
    )
      return
    lock.current = true
    const id = ++version.current
    const controller = new AbortController()
    pending.current = { wallet: target, controller }
    let currentStage: LoginStage = 'account_request'
    let reviewedAddress: string | undefined
    let stopWatching = () => {}
    const diagnose = (event: LoginDiagnostic) => {
      if (version.current !== id) return
      currentStage = event.stage
      recordStep(event)
    }
    const waitForClick = (address: string, step: 'review' | 'resume', signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const clear = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
          reviewAction.current = null
        }
        const cancel = () => {
          clear()
          reject(
            signal.reason instanceof Error && signal.reason.name !== 'AbortError'
              ? signal.reason
              : Error('loginCancelled'),
          )
        }
        // The Web3 layer owns the original challenge deadline for resume.
        const timer = step === 'review' ? setTimeout(cancel, 180000) : undefined
        if (signal.aborted || dismissed.current || walletBlocked()) {
          cancel()
          return
        }
        signal.addEventListener('abort', cancel, { once: true })
        reviewAction.current = () => {
          clear()
          resolve()
        }
        setSigningAddress(address)
        setStage(step)
      })
    setError(null)
    setRecheck(null)
    beginDiagnostic()
    setStage('request')
    setChecking(false)
    setConnected(null)
    try {
      const start = () =>
        login(
          target,
          chain,
          (phase) => {
            if (dismissed.current) controller.abort()
            if (version.current === id && !controller.signal.aborted) setStage(phase)
          },
          {
            signal: controller.signal,
            expected: session,
            diagnose,
            review: (address) => {
              reviewedAddress = address
              // Ignore duplicate notifications about the reviewed identity.
              // A changed identity invalidates even an outstanding signature.
              stopWatching = watchWallet(
                target.provider,
                (type, value) => {
                  if (type === 'accountsChanged') {
                    if (
                      !Array.isArray(value) ||
                      typeof value[0] !== 'string' ||
                      value[0].toLowerCase() !== address.toLowerCase()
                    )
                      controller.abort(Error('account'))
                  } else if (typeof value !== 'string' || Number(value) !== chain)
                    controller.abort(Error('chain'))
                },
                () => controller.abort(Error('providerDisconnected')),
              )
              return waitForClick(address, 'review', controller.signal)
            },
            resume: (address, signal) => waitForClick(address, 'resume', signal),
            issued: (address) => {
              // The challenge replaces the HTTP-only cookie. Invalidate the old
              // display in this window and any tabs that were using that session.
              hint.current = null
              setSigningAddress(address)
              setSession(null)
              if (session) invalidateHint(session)
            },
          },
        )
      const verified = navigator.locks
        ? await navigator.locks.request('predictx.wallet.sign-in', { ifAvailable: true }, (token) => {
            if (!token) throw Error('loginBusy')
            return start()
          })
        : await start()
      if (version.current !== id) return
      if (controller.signal.aborted || walletBlocked()) throw Error('loginCancelled')
      enableWallet(target, verified)
      toast.success(t('钱包签名已验证', 'Wallet signature verified'))
    } catch (e) {
      if (riskWarning(e)) blockWallet()
      if (version.current !== id) return
      const message = friendlyError(e, t)
      const failure: Failure = { stage: currentStage, code: loginCode(e), message }
      setError(failure)
      diagnose({ stage: failure.stage, code: failure.code, result: 'error' })
      setCooldown(loginRetryAfter())
      if (dismissed.current) toast.error(message)
      setStage('recover')
      const current = await sessionStatus()
        .then((s) => s.session)
        .catch((failure: unknown) => {
          if (version.current === id)
            setSessionFailure({
              stage: 'session_confirmed',
              code: loginCode(failure),
              message: friendlyError(failure, t),
            })
          return null
        })
      if (version.current !== id) return
      hint.current = savedProvider()
      if (
        current &&
        !walletBlocked() &&
        (failure.stage === 'signature_verified' || failure.stage === 'session_confirmed') &&
        ['API_NETWORK', 'API_TIMEOUT', 'API_UNAVAILABLE'].includes(failure.code)
      ) {
        hint.current = null
        if (current.address === reviewedAddress && current.chainId === chain)
          setRecheck({ wallet: target, session: current })
      }
      setSession(current)
      setConnected(null)
    } finally {
      stopWatching()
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
    challenge: t('正在申请并核对一次性登录消息', 'Requesting and checking the sign-in challenge'),
    resume: t('登录消息已就绪，请确认继续', 'Sign-in message ready. Confirm to continue.'),
    sign: t('等待钱包签名，请核对登录消息', 'Waiting for your wallet. Review the sign-in message.'),
    verify:
      steps.at(-1)?.stage === 'session_confirmed'
        ? t('正在确认会话和当前钱包', 'Confirming the session and wallet')
        : t('正在验证签名', 'Verifying your signature'),
    recover: t('正在核对登录状态', 'Checking your session'),
    logout: t('正在退出', 'Signing out'),
  }
  const isPage = typeof window !== 'undefined'
  const home = base + (lang === 'en' ? '/en/' : '/')
  const addr = isPage ? location.host + home : ''
  const dest = isPage ? location.origin + home : ''
  const manage = view === 'manage' && !!session
  const canMatch =
    recheck &&
    !wallet &&
    !blocked &&
    recheck.session === session &&
    !sessionFailure &&
    !duplicate(recheck.wallet)
  const failure = error ?? sessionFailure
  const status = blocked
    ? 'blocked'
    : (stage ??
      (!ready || checking
        ? 'checking'
        : wallet
          ? 'ready'
          : session
            ? 'unmatched'
            : failure?.code === 'EXPIRED'
              ? 'expired'
              : failure
                ? 'failed'
                : 'disconnected'))
  const issue = failure && (
    <div role="alert" className="wallet-error" data-stage={failure.stage} data-code={failure.code}>
      <b>{stageName(failure.stage, t)}</b>
      <p>{failure.message}</p>
      <code>
        {failure.stage} · {failure.code}
      </code>
    </div>
  )
  const match = canMatch && (
    <div className="wallet-stack">
      <p className="wallet-help">
        {t(
          '浏览器已有会话，但无法确认是否属于这次登录。请核对账户和网络。此检查不会发起签名。',
          'A session exists, but it may belong to another sign-in. Check the account and network without signing again.',
        )}
        <br />
        {short(recheck.session.address)} · {networks[recheck.session.chainId].name}
      </p>
      <button
        className="wallet-action wallet-recheck"
        type="button"
        disabled={!!stage}
        onClick={() => matchSession(recheck.wallet, recheck.session, true)}
      >
        {t('只读核对已连接钱包', 'Check connected wallet without signing')}
      </button>
    </div>
  )
  const leave = session && (
    <button type="button" className="wallet-action" disabled={!!stage} onClick={logout}>
      <LogOut size={16} />
      {t('退出钱包登录', 'Sign out of wallet')}
    </button>
  )
  const progress = stage && (
    <div
      className="wallet-safety"
      role="status"
      data-stage={stage === 'recover' || stage === 'logout' ? 'session_confirmed' : steps.at(-1)?.stage}
    >
      {stage === 'review' || stage === 'resume' ? (
        <WalletCards size={18} />
      ) : (
        <LoaderCircle className="animate-spin shrink-0" size={17} />
      )}
      <span className="min-w-0">
        <b>{messages[stage]}</b>
        {['review', 'challenge', 'resume', 'sign'].includes(stage) && isPage && signingAddress && (
          <span className="mt-1 block break-all font-mono text-xs">
            {location.host}
            <br />
            {signingAddress}
            <br />
            {networks[chain].name} · {chain}
          </span>
        )}
        {stage === 'sign' && (
          <span className="mt-1 block">
            {t(
              '没有弹窗时，请在钱包中检查待处理请求。只核对本次登录消息，切勿重复请求。',
              'No prompt? Check pending requests in your wallet. Review only this sign-in and do not submit again.',
            )}
          </span>
        )}
      </span>
    </div>
  )
  return (
    <Context.Provider
      value={{
        session: stage || blocked ? null : session,
        wallet: stage || blocked || checking ? null : wallet,
        stage,
        ready,
        blocked,
        status,
        show,
        logout,
        prefer,
      }}
    >
      {children}
      <Toaster position="bottom-center" duration={3200} toastOptions={{ className: 'wallet-toast' }} />
      <WalletModal
        title={
          blocked
            ? t('钱包已停用', 'Wallet actions paused')
            : manage
              ? t('钱包账户', 'Wallet account')
              : t('钱包登录', 'Wallet sign-in')
        }
        open={view !== null}
        close={() => {
          dismissed.current = true
          // Reopening an outstanding account prompt must not launch a second
          // one. Closing a review or pending signature stops that attempt.
          if (stage !== 'request') pending.current?.controller.abort()
          setView(null)
        }}
      >
        {blocked ? (
          <div className="wallet-stack">
            <div className="wallet-risk">
              <ShieldAlert size={17} />
              {t(
                '已停止钱包操作。仍可浏览公开信息或退出本站会话。',
                'Wallet actions stopped. Public information and sign-out remain available.',
              )}
            </div>
            <div
              role="alert"
              className="wallet-error"
              data-stage={failure?.stage ?? steps.at(-1)?.stage ?? 'wallet_discovery'}
              data-code={block === 'risk' ? 'SECURITY_RISK' : 'READ_ONLY'}
              data-risk-source={reportedRisk ? 'user' : undefined}
            >
              {block === 'risk'
                ? t(
                    '已收到钱包安全风险提示。请拒绝请求并返回安全位置，不要签名、转账或关闭安全防护。',
                    'A wallet security warning was reported. Reject the request and return to safety. Keep protection enabled.',
                  )
                : t(
                    '此站点处于只读模式。暂停连接、签名、授权和交易，请保留钱包安全防护。',
                    'This site is read-only. Connections, signatures, approvals and transactions are paused. Keep wallet protection on.',
                  )}
              <code>{block === 'risk' ? 'SECURITY_RISK' : 'READ_ONLY'}</code>
            </div>
            {stage === 'logout' && progress}
            {failure?.logout && issue}
            {session && !stage && (
              <p className="wallet-help" data-session-retained="">
                {t(
                  '服务器仍有登录会话。钱包操作已停用，可单独退出，无需签名。',
                  'A server session remains. Wallet actions are paused. You can sign out without signing.',
                )}
              </p>
            )}
            {leave}
          </div>
        ) : !manage ? (
          <div className="wallet-stack wallet-connect">
            <div className="wallet-risk">
              <ShieldAlert size={17} />
              <span>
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
            {issue}
            {match}
            {sessionFailure && (
              <button
                type="button"
                className="wallet-action"
                disabled={!ready || !!stage}
                onClick={() => {
                  setError(null)
                  setReady(false)
                  void refresh().then((current) => {
                    if (current && !dismissed.current && !lock.current) setView('manage')
                  })
                }}
              >
                {t('重新检查会话', 'Check session again')}
              </button>
            )}
            {(stage === 'review' || stage === 'resume') && (
              <>
                <p className="wallet-help">
                  {stage === 'resume'
                    ? t(
                        '页面曾暂停或等待时间过长。确认后只会使用现有登录消息，不会申请新消息。',
                        'The page was inactive or the request took longer than expected. Continue with the existing sign-in message only.',
                      )
                    : t(
                        '下一步仅验证此地址的所有权。登录不发交易，不申请代币授权，也无需 ETH。',
                        'The next step verifies ownership of this address. No transaction, token approval or ETH is needed.',
                      )}
                </p>
                <button
                  className={
                    'wallet-action wallet-primary ' +
                    (stage === 'resume' ? 'wallet-resume' : 'wallet-continue')
                  }
                  type="button"
                  onClick={() => reviewAction.current?.()}
                >
                  {stage === 'resume'
                    ? t('继续请求钱包签名', 'Continue to wallet signature')
                    : t('请求一次性登录签名', 'Request sign-in signature')}
                </button>
              </>
            )}
            {stage && !['verify', 'recover', 'logout'].includes(stage) && (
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
            {((stage && stage !== 'logout' && stage !== 'recover') ||
              (!stage && failure && !failure.logout)) && (
              <button
                type="button"
                className="wallet-action wallet-report-risk"
                onClick={() => {
                  // A provider may return only 4001 or never settle. Keep
                  // its original result distinct from a user's own report.
                  setReportedRisk(true)
                  blockWallet()
                }}
              >
                <ShieldAlert size={16} />
                {t('钱包提示危险，停止本站钱包操作', 'Wallet warning? Stop wallet actions on this site')}
              </button>
            )}
            {stage !== 'review' && stage !== 'resume' && !sessionFailure && ready && (
              <>
                {providers.some(duplicate) && (
                  <div
                    className="wallet-error"
                    role="alert"
                    data-stage="wallet_discovery"
                    data-code="WALLET_CONFLICT"
                  >
                    {t(
                      '多个扩展使用相同的钱包标识。请仅保留可信扩展后刷新。',
                      'Duplicate wallet IDs detected. Disable untrusted extensions and reload.',
                    )}
                  </div>
                )}
                {cooling && (
                  <p className="wallet-help">
                    {t(
                      `请等待 ${cooldown} 秒后再尝试登录。不会自动重试。`,
                      `Wait ${cooldown}s before signing in again. No automatic retry.`,
                    )}
                  </p>
                )}
                <label>
                  {t('登录网络', 'Sign-in network')}
                  <NetworkPicker id={chain} change={setChain} disabled={!!stage} />
                </label>
                {providers.map((p, i) => (
                  <button
                    key={i}
                    className="wallet-choice"
                    disabled={!!stage || cooling || duplicate(p)}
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
                  <div className="w3-callout" data-stage="wallet_discovery" data-code="NO_PROVIDER">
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
                {match}
                {!wallet && !stage && !canMatch && (
                  <>
                    <p className="wallet-help">
                      {t(
                        '会话已验证，尚未核对当前钱包。请选择已连接的钱包，只读取账户和网络，不会请求签名。账户不同时请先核对身份。',
                        'Session verified. Select an already connected wallet to check its account and network without signing. Check your identity if accounts differ.',
                      )}
                    </p>
                    {providers.map((candidate, index) => (
                      <button
                        type="button"
                        key={index}
                        className="wallet-action wallet-match-provider"
                        disabled={checking || duplicate(candidate)}
                        onClick={() => matchSession(candidate, session)}
                      >
                        <WalletCards size={16} />
                        <span>
                          {duplicate(candidate)
                            ? t('钱包标识冲突', 'Wallet ID conflict')
                            : t('只读核对', 'Check without signing')}
                          {' · '}
                          <bdi>{candidate.name}</bdi>
                          <small className="block break-all">{candidate.id}</small>
                        </span>
                      </button>
                    ))}
                  </>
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
            {leave}
            {progress}
            {issue}
          </div>
        )}
        <WalletDiagnostics
          steps={steps}
          attempt={attempt}
          reportedRisk={reportedRisk}
          onCopy={(value) => void copy(value, t)}
        />
      </WalletModal>
    </Context.Provider>
  )
}

export function WalletButton({ className = 'top-wallet' }: { className?: string }) {
  const { session, wallet, show, ready, stage, blocked, status } = useWallet()
  const { t } = useWalletUI()
  return (
    <button
      className={'wallet-trigger ' + className}
      type="button"
      aria-haspopup="dialog"
      aria-busy={!!stage}
      data-verified={session ? 'true' : undefined}
      data-wallet-ready={session && wallet ? 'true' : undefined}
      data-blocked={blocked ? 'true' : undefined}
      data-wallet-state={status}
      disabled={!ready && !blocked}
      onClick={() => show(undefined, !!session)}
    >
      {blocked ? <ShieldAlert size={17} /> : <WalletCards size={17} />}
      {blocked
        ? t('只读模式', 'Read-only')
        : stage
          ? stage === 'logout'
            ? t('退出中…', 'Signing out…')
            : t('登录中…', 'Signing in…')
          : session
            ? wallet
              ? short(session.address)
              : t('待核对', 'Check') + ' · …' + session.address.slice(-4)
            : t('钱包登录', 'Connect wallet')}
    </button>
  )
}
