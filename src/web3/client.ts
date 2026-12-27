import { getAddress, isAddress, isAddressEqual, numberToHex, stringToHex } from 'viem/utils'
import { parseSiweMessage, createSiweMessage } from 'viem/siwe'
import type { Address, Hex } from 'viem'
import { allowedChain, networks, type NetworkId } from './networks'
import { blockWallet, walletBlockReason } from './wallet-policy'
import {
  LoginFailure,
  loginCode,
  providerCode,
  riskWarning,
  type LoginCode,
  type LoginDiagnostic,
  type LoginStage,
} from './login-diagnostics'

export { loginCode, riskWarning, type LoginCode, type LoginDiagnostic, type LoginStage }

const base = process.env.NEXT_PUBLIC_BASE_PATH || ''

export type Session = { address: Address; chainId: NetworkId; expiresAt: number }
export type Provider = {
  request: (input: { method: string; params?: unknown[] }) => Promise<unknown>
  on?: (event: string, listener: (value?: unknown) => void) => void
  removeListener?: (event: string, listener: (value?: unknown) => void) => void
}
export type Wallet = { name: string; id: string; provider: Provider; uuid?: string }
type Translate = (zh: string, en: string) => string

// Both rdns and uuid are untrusted. A UUID only distinguishes provider
// sessions on this page. Never use it to restore an identity across visits.
export function walletConflict(a: Wallet, b: Wallet) {
  return a.provider !== b.provider && (a.id === b.id || (!!a.uuid && a.uuid === b.uuid))
}

export function short(value: string) {
  return value.slice(0, 6) + '…' + value.slice(-4)
}

// Extensions can expose getters that throw. A broken wallet must not prevent
// discovery of another wallet or interrupt the rest of the application.
function optional<T>(read: () => T) {
  try {
    return read()
  } catch {
    return undefined
  }
}

// Wallet announcements are untrusted. Don't embed remote images, SVG or provider HTML.
export function discover(announce: (wallet: Wallet) => void) {
  const found = new Map<Provider, 'fallback' | 'eip6963'>()
  const limit = 12
  function add(
    provider: Provider,
    id: string,
    name: string,
    uuid?: string,
    source: 'fallback' | 'eip6963' = 'fallback',
  ) {
    // Some bridges announce asynchronously after window.ethereum is visible.
    // Replace a fallback once, only for the exact same provider object.
    const previous = found.get(provider)
    if (
      !provider ||
      (!previous && found.size >= limit) ||
      (previous && (previous !== 'fallback' || source !== 'eip6963')) ||
      typeof optional(() => provider.request) !== 'function'
    )
      return
    found.set(provider, source)
    announce({ provider, id, name, ...(uuid ? { uuid } : {}) })
  }
  function receive(e: Event) {
    const metadata = optional(() => {
      const { info, provider } = (e as CustomEvent).detail
      return { name: info.name, id: info.rdns, uuid: info.uuid, provider }
    })
    if (
      !metadata ||
      typeof metadata.name !== 'string' ||
      metadata.name.length > 128 ||
      typeof metadata.id !== 'string' ||
      metadata.id.length > 100 ||
      !metadata.id
        .split('.')
        .every((label: string) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    )
      return
    const name = metadata.name
      .replace(/[\p{C}]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
    const uuid = metadata.uuid
    if (
      uuid !== undefined &&
      (typeof uuid !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid))
    )
      return
    add(
      metadata.provider,
      metadata.id.toLowerCase(),
      Array.from(name).slice(0, 36).join('') || 'EVM Wallet',
      uuid?.toLowerCase(),
      'eip6963',
    )
  }
  window.addEventListener('eip6963:announceProvider', receive)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  const legacy = () => {
    const browser = window as Window & {
      ethereum?: Provider & { providers?: Provider[] }
      okxwallet?: Provider
    }
    const announced = found.size > 0
    const okxwallet = optional(() => browser.okxwallet)
    if (okxwallet) add(okxwallet, 'com.okx.wallet', 'OKX Wallet')
    const injected = optional(() => browser.ethereum)
    if (!injected) return
    const wallets = optional(() => injected.providers)
    const length = optional(() => Array.isArray(wallets) && wallets.length)
    if (!length || !Number.isSafeInteger(length)) {
      if (!announced) add(injected, 'injected-0', 'Browser Wallet')
      return
    }
    for (let i = 0; i < Math.min(length, limit); i++) {
      const provider = optional(() => wallets?.[i])
      if (provider) add(provider, 'injected-' + i, 'Browser Wallet' + (i ? ' ' + (i + 1) : ''))
    }
  }
  legacy()
  window.addEventListener('ethereum#initialized', legacy)
  window.addEventListener('okxwallet#initialized', legacy)
  return () => {
    window.removeEventListener('eip6963:announceProvider', receive)
    window.removeEventListener('ethereum#initialized', legacy)
    window.removeEventListener('okxwallet#initialized', legacy)
  }
}

export function watchWallet(
  provider: Provider,
  changed: (event: 'accountsChanged' | 'chainChanged', value?: unknown) => void,
  disconnected: () => void,
) {
  const events = [
    ['accountsChanged', (value?: unknown) => changed('accountsChanged', value)],
    ['chainChanged', (value?: unknown) => changed('chainChanged', value)],
    [
      'disconnect',
      (error?: unknown) => {
        if (riskWarning(error)) blockWallet('risk')
        disconnected()
      },
    ],
  ] as const
  for (const [event, callback] of events) optional(() => provider.on?.(event, callback))
  return () => {
    for (const [event, callback] of events) optional(() => provider.removeListener?.(event, callback))
  }
}

function interruption(signal?: AbortSignal): LoginCode | undefined {
  const reason = walletBlockReason()
  if (reason) return reason === 'risk' ? 'SECURITY_RISK' : 'READ_ONLY'
  if (signal?.aborted) {
    const code = loginCode(signal.reason)
    if (
      code === 'ACCOUNT_CHANGED' ||
      code === 'CHAIN_CHANGED' ||
      code === 'PROVIDER_DISCONNECTED' ||
      code === 'SESSION_CHANGED'
    )
      return code
    return 'LOGIN_CANCELLED'
  }
}

function active(signal?: AbortSignal) {
  const code = interruption(signal)
  if (code) throw new LoginFailure(code)
}

let retryAt = 0
export function loginRetryAfter() {
  return Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
}

const apiErrors = new Map<string, LoginCode>([
  ['invalid', 'API_INVALID'],
  ['chain', 'CHAIN_CHANGED'],
  ['expired', 'EXPIRED'],
  ['signature', 'SIGNATURE_INVALID'],
  ['cookie', 'COOKIE_MISSING'],
  ['origin', 'ORIGIN_INVALID'],
  ['changedSession', 'SESSION_CHANGED'],
  ['limit', 'BOOKMARK_LIMIT'],
  ['rate', 'RATE_LIMITED'],
  ['unavailable', 'API_UNAVAILABLE'],
  ['readOnly', 'READ_ONLY'],
])

async function api(body: Record<string, unknown>, signal?: AbortSignal) {
  const signing = body.action === 'challenge' || body.action === 'verify'
  const protectedAction = body.action !== 'session' && body.action !== 'logout'
  if (protectedAction) active(signal)
  // Older in-wallet browsers may not implement AbortSignal.timeout/any.
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, 15000)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(base + '/api/wallet/', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (response.status === 429) {
      if (signing) {
        const value = response.headers.get('retry-after')?.trim() ?? ''
        const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
        const delay = Number.isFinite(ms) ? Math.max(1000, Math.min(ms, 3600000)) : 60000
        retryAt = Math.max(retryAt, Date.now() + delay)
      }
      throw new LoginFailure('RATE_LIMITED')
    }
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))
      throw new LoginFailure('API_UNAVAILABLE')
    const payload = await response.json().catch(() => null)
    if (controller.signal.aborted) throw new LoginFailure('API_TIMEOUT')
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new LoginFailure('API_UNAVAILABLE')
    if (payload.readOnly === true || payload.error === 'readOnly') {
      blockWallet('readOnly')
      if (body.action !== 'session' || !response.ok) throw new LoginFailure('READ_ONLY')
    }
    if (payload.readOnly !== undefined && typeof payload.readOnly !== 'boolean')
      throw new LoginFailure('API_UNAVAILABLE')
    if (!response.ok || Object.hasOwn(payload, 'error')) {
      // Server error bodies are untrusted. Never echo arbitrary error strings.
      throw new LoginFailure(apiErrors.get(payload.error) ?? 'API_UNAVAILABLE')
    }
    // A successful in-flight verify must return its exact snapshot so that
    // a risk stop can still revoke it. The next step always rechecks policy.
    if (protectedAction && body.action !== 'verify') active(signal)
    return payload
  } catch (error) {
    if (signal?.aborted) active(signal)
    if (error instanceof LoginFailure) throw error
    throw new LoginFailure(controller.signal.aborted ? 'API_TIMEOUT' : 'API_NETWORK')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

function canonical(value: unknown): value is Address {
  return (
    typeof value === 'string' &&
    isAddress(value) &&
    !/^0x0{40}$/i.test(value) &&
    getAddress(value) === value
  )
}

function validateSession(s: Session): Session {
  if (
    !s ||
    !allowedChain(s.chainId, location.origin) ||
    !canonical(s.address) ||
    !Number.isSafeInteger(s.expiresAt) ||
    s.expiresAt <= Date.now() ||
    s.expiresAt > Date.now() + 8 * 3600000 + 300000
  )
    throw Error('expired')
  return { address: getAddress(s.address), chainId: s.chainId, expiresAt: s.expiresAt }
}

export async function sessionStatus(
  signal?: AbortSignal,
): Promise<{ session: Session | null; readOnly: boolean }> {
  const payload = await api({ action: 'session' }, signal)
  const readOnly = payload.readOnly === true
  // A read-only snapshot is for guarded logout only. It must never restore
  // signing (even when the browser still has a valid HttpOnly cookie).
  const session = readOnly ? (payload.logoutSession ?? null) : payload.session
  return { session: session === null ? null : validateSession(session), readOnly }
}

export async function sessionInfo(signal?: AbortSignal) {
  const { session, readOnly } = await sessionStatus(signal)
  if (readOnly) throw new LoginFailure('READ_ONLY')
  return session
}

// A provider may resolve switch/add before it updates eth_chainId. Read again
// briefly without repeating any permission, switch, signature or transaction.
async function networkReady(provider: Provider, target: NetworkId, signal?: AbortSignal) {
  for (const ms of [0, 120, 280, 600, 900]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms))
    const id = providerNetwork(await requestWallet(provider, { method: 'eth_chainId' }, signal))
    if (id === target) return true
  }
  return false
}
export function identityChanged(e: unknown) {
  return (
    e instanceof Error &&
    ['account', 'chain', 'expired', 'changedSession', 'invalid', 'origin'].includes(e.message)
  )
}
// A network read failure is not proof of a changed identity. Never resubmit
// challenge or verify, and never allow an order on a stale session.
export async function readSessionAfterLogin(signal?: AbortSignal) {
  for (const ms of [0, 240, 720]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms))
    active(signal)
    try {
      const value = await sessionInfo(signal)
      active(signal)
      if (value) return value
      throw Error('cookie')
    } catch (e) {
      if (ms === 720 || !['API_TIMEOUT', 'API_NETWORK', 'API_UNAVAILABLE'].includes(loginCode(e))) throw e
    }
  }
  throw Error('unavailable')
}

export async function revokeSession(expected: Session) {
  const result = await api({ action: 'logout', expected })
  if (result.session !== null) throw Error('unavailable')
}

function account(accounts: unknown) {
  const raw = optional(() => Array.isArray(accounts) && accounts[0])
  if (typeof raw !== 'string' || !isAddress(raw) || /^0x0{40}$/i.test(raw)) throw Error('account')
  return getAddress(raw)
}

function providerNetwork(value: unknown) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,12}$/i.test(value)) throw Error('chain')
  return Number(value)
}

// Only read-only checks and sign-in prompts can time out locally. A submitted
// transaction may still settle and must never be retried by this helper.
type WalletRequest = {
  method:
    | 'eth_chainId'
    | 'eth_accounts'
    | 'eth_requestAccounts'
    | 'wallet_switchEthereumChain'
    | 'wallet_addEthereumChain'
    | 'personal_sign'
  params?: unknown[]
}
// EIP-1193 has no cancellation primitive. Keep a guard until the *provider*
// settles, even if this tab has stopped waiting for a permission or signature.
const prompts = new WeakSet<Provider>()

function walletResult(method: WalletRequest['method'], value: unknown, rejected: boolean) {
  // Non-standard bridges sometimes resolve an error envelope. A warning is
  // terminal even after a local timeout, and only a rejected 4902 can propose
  // an additional network. Both chain RPCs require null on success.
  let code = providerCode(value, 'UNKNOWN')
  if (code === 'SECURITY_RISK') blockWallet('risk')
  if (!rejected && code === 'CHAIN_UNKNOWN') code = 'PROVIDER_ERROR'
  if (code === 'UNKNOWN' && rejected) code = 'PROVIDER_ERROR'
  if (code === 'PROVIDER_ERROR' || code === 'PROVIDER_INTERNAL') {
    if (method === 'eth_accounts') code = 'ACCOUNT_READ_FAILED'
    if (method === 'eth_chainId') code = 'CHAIN_READ_FAILED'
  }
  if (code !== 'UNKNOWN') throw new LoginFailure(code)
  if ((method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') && value !== null)
    throw new LoginFailure('PROVIDER_ERROR')
  return value
}

async function requestWallet(
  provider: Provider,
  input: WalletRequest,
  signal?: AbortSignal,
  waitMs?: number,
) {
  active(signal)
  const { method } = input
  const read = method === 'eth_chainId' || method === 'eth_accounts'
  if (!read && prompts.has(provider)) throw new LoginFailure('REQUEST_PENDING')
  const limit = waitMs ?? (read ? 10000 : 90000)
  if (limit <= 0) throw Error('expired')
  let stop = () => {}
  const timeout = new Promise<never>((_, reject) => {
    const cancel = () => reject(new LoginFailure('LOGIN_CANCELLED'))
    const timer = setTimeout(() => reject(new LoginFailure('WALLET_TIMEOUT')), limit)
    signal?.addEventListener('abort', cancel, { once: true })
    stop = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  })
  try {
    // Some injected providers throw synchronously instead of rejecting.
    if (!read) prompts.add(provider)
    const request = new Promise<unknown>((resolve) => resolve(provider.request(input)))
      .then(
        (value) => walletResult(method, value, false),
        (error) => walletResult(method, error, true),
      )
      .finally(() => {
        if (!read) prompts.delete(provider)
      })
    const result = await Promise.race([request, timeout])
    active(signal)
    return result
  } catch (error) {
    active(signal)
    throw error
  } finally {
    stop()
  }
}

export async function inspectWallet(
  provider: Provider,
  expected: Pick<Session, 'chainId' | 'address'>,
  signal?: AbortSignal,
) {
  const [id, accounts] = await Promise.all([
    requestWallet(provider, { method: 'eth_chainId' }, signal),
    requestWallet(provider, { method: 'eth_accounts' }, signal),
  ])
  if (!allowedChain(expected.chainId, location.origin) || providerNetwork(id) !== expected.chainId)
    throw Error('chain')
  if (!isAddressEqual(account(accounts), expected.address)) throw Error('account')
}

export async function assertSigner(provider: Provider, expected: Session) {
  active()
  validateSession(expected)
  const current = await sessionInfo()
  if (
    !current ||
    current.expiresAt !== expected.expiresAt ||
    current.chainId !== expected.chainId ||
    !isAddressEqual(current.address, expected.address)
  )
    throw Error('expired')
  await inspectWallet(provider, current)
  active()
  if (current.expiresAt <= Date.now()) throw Error('expired')
}

export async function switchTestnet(provider: Provider, id: NetworkId, signal?: AbortSignal) {
  if (!allowedChain(id, location.origin)) throw Error('chain')
  const request = (input: WalletRequest) => requestWallet(provider, input, signal)
  if (providerNetwork(await request({ method: 'eth_chainId' })) === id) return
  const chainId = numberToHex(id)
  const change = () => request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] })
  try {
    await change()
  } catch (e) {
    if (loginCode(e) !== 'CHAIN_UNKNOWN') throw e
    // Vibenet has a web explorer without a generic transaction URL prefix.
    const net = networks[id]
    await request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: net.name,
          rpcUrls: [net.rpc],
          nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
        },
      ],
    })
    if (await networkReady(provider, id, signal)) return
    await change()
  }
  if (!(await networkReady(provider, id, signal))) throw Error('chain')
}

// SIWE is a static dependency. Never issue a one-use challenge and *then*
// depend on a second network request for the code that validates it.
function checkMessage(message: unknown, address: Address, chainId: NetworkId) {
  if (typeof message !== 'string' || message.length > 1024) throw new LoginFailure('SIWE_INVALID')
  const parsed = parseSiweMessage(message)
  if (
    !parsed.nonce ||
    !/^[a-z0-9]{8,128}$/i.test(parsed.nonce) ||
    !parsed.issuedAt ||
    !parsed.expirationTime ||
    Math.abs(parsed.issuedAt.getTime() - Date.now()) > 300000 ||
    parsed.expirationTime.getTime() - parsed.issuedAt.getTime() !== 300000 ||
    parsed.expirationTime.getTime() <= Date.now() ||
    createSiweMessage({
      address,
      chainId,
      domain: location.host,
      uri: location.origin + '/',
      version: '1',
      scheme: location.protocol === 'https:' ? undefined : 'http',
      nonce: parsed.nonce,
      issuedAt: parsed.issuedAt,
      expirationTime: parsed.expirationTime,
      statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
    }) !== message
  )
    throw new LoginFailure('SIWE_INVALID')
  return { message, deadline: parsed.expirationTime.getTime() }
}

function needsGesture() {
  return (
    (typeof document !== 'undefined' && document.hidden) ||
    window.navigator?.userActivation?.isActive === false
  )
}

type Resume = (address: Address, signal: AbortSignal) => Promise<void>

// Network delays or a backgrounded tab can outlive a click's activation.
// Wait for one fresh gesture using the original challenge and its deadline.
async function waitForGesture(
  resume: Resume | undefined,
  address: Address,
  deadline: number,
  signal?: AbortSignal,
) {
  if (!resume) throw new LoginFailure('USER_GESTURE_REQUIRED')
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new LoginFailure('EXPIRED')
  const controller = new AbortController()
  const cancel = () => controller.abort(new LoginFailure(interruption(signal) ?? 'LOGIN_CANCELLED'))
  const timer = setTimeout(() => controller.abort(new LoginFailure('EXPIRED')), remaining)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const stop = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    await Promise.race([resume(address, controller.signal), stop])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export async function login(
  wallet: Wallet,
  chainId: NetworkId,
  stage: (value: 'switch' | 'challenge' | 'sign' | 'verify') => void,
  options: {
    signal?: AbortSignal
    expected?: Session | null
    issued?: (address: Address) => void
    review: (address: Address) => Promise<void>
    resume?: Resume
    diagnose?: (event: LoginDiagnostic) => void
  },
) {
  const p = wallet.provider
  const { signal, expected = null } = options
  const step = async <T>(name: LoginStage, work: () => T | Promise<T>): Promise<T> => {
    const report = (result: LoginDiagnostic['result'], code?: LoginCode) =>
      optional(() => options.diagnose?.({ stage: name, result, ...(code ? { code } : {}) }))
    report('start')
    try {
      active(signal)
      const value = await work()
      report('ok')
      return value
    } catch (error) {
      const code = interruption(signal) ?? loginCode(error)
      report('error', code)
      throw new LoginFailure(code, name)
    }
  }

  const address = await step('account_request', async () => {
    if (!window.isSecureContext || !allowedChain(chainId, location.origin)) throw Error('origin')
    if (loginRetryAfter()) throw new LoginFailure('RATE_LIMITED')
    return account(await requestWallet(p, { method: 'eth_requestAccounts' }, signal))
  })
  const recheck = () => inspectWallet(p, { address, chainId }, signal)
  stage('switch')
  await step('chain_check', async () => {
    await switchTestnet(p, chainId, signal)
    await recheck()
  })
  // Connecting is not consent to sign. Request no challenge until explicit
  // review, and never reuse a review if the account or network changed.
  await step('account_review', () => options.review(address))
  stage('challenge')
  await step('pre_challenge_recheck', recheck)
  const response = await step('challenge_request', () =>
    api({ action: 'challenge', address, chainId, expected }, signal),
  )
  await step('challenge_received', () => options.issued?.(address))
  const { message, deadline } = await step('siwe_validation', () =>
    checkMessage(response.message, address, chainId),
  )
  await step('signer_recheck', async () => {
    await recheck()
    if (Date.now() >= deadline) throw Error('expired')
  })
  if (needsGesture()) {
    await step('signature_gesture', async () => {
      await waitForGesture(options.resume, address, deadline, signal)
      if (Date.now() >= deadline) throw Error('expired')
      await recheck()
      if (Date.now() >= deadline) throw Error('expired')
      if (needsGesture()) throw new LoginFailure('USER_GESTURE_REQUIRED')
    })
  }
  stage('sign')
  // This records an EIP-1193 call, never a claim that a popup was visible.
  const raw = await step('signature_requested', () =>
    requestWallet(
      p,
      { method: 'personal_sign', params: [stringToHex(message), address] },
      signal,
      Math.min(300000, deadline - Date.now()),
    ),
  )
  const signature = await step('signature_received', () => {
    if (typeof raw !== 'string' || !/^0x[0-9a-f]{130}$/i.test(raw)) throw Error('signature')
    return raw as Hex
  })
  stage('verify')
  await step('post_sign_recheck', async () => {
    await recheck()
    if (Date.now() >= deadline) throw Error('expired')
  })
  const verified = await step('signature_verified', async () => {
    // Let an in-flight verify return so a stopped attempt can revoke exactly
    // the resulting session. Do not replay it on an unknown transport outcome.
    const result = validateSession((await api({ action: 'verify', message, signature })).session)
    if (!isAddressEqual(result.address, address) || result.chainId !== chainId) throw Error('invalid')
    return result
  })
  try {
    await step('session_confirmed', async () => {
      const live = await readSessionAfterLogin(signal)
      if (
        live.address !== verified.address ||
        live.chainId !== chainId ||
        live.expiresAt !== verified.expiresAt
      )
        throw Error('changedSession')
      await recheck()
      active(signal)
      if (Date.now() >= verified.expiresAt) throw Error('expired')
    })
    return verified
  } catch (err) {
    if (identityChanged(err) || signal?.aborted || riskWarning(err))
      await revokeSession(verified).catch(() => {})
    throw err
  }
}

export function friendlyError(error: unknown, t: Translate) {
  const e = error as { message?: string }
  const message = optional(() => e?.message)
  const msg = typeof message === 'string' ? message.slice(0, 512) : ''
  const reason = loginCode(error)
  const step = optional(() => (error instanceof LoginFailure ? error.stage : undefined))
  if (reason === 'SECURITY_RISK')
    return t(
      '钱包报告了安全风险。请拒绝请求并返回安全位置，不要签名、转账或关闭安全防护。',
      'Your wallet reported a security risk. Reject the request and return to safety. Do not sign, transfer or turn off protection.',
    )
  if (reason === 'READ_ONLY')
    return t(
      '当前仅可浏览公开信息或退出。请勿连接、签名或转账。',
      'Read-only mode. Browse public information or sign out. Do not connect, sign or transfer.',
    )
  if (reason === 'USER_GESTURE_REQUIRED')
    return t(
      '签名请求需要在当前页面确认。未向钱包请求签名，请返回页面后重新开始。',
      'Sign-in needs an active page and a fresh click. No signature was requested. Return to the page to start again.',
    )
  if (reason === 'SIWE_INVALID')
    return t(
      '登录消息未通过验证，未向钱包请求签名。请核对来源、账户、网络和设备时间。',
      'The sign-in message failed validation. No signature was requested. Check the site, account, network and device time.',
    )
  if (reason === 'API_NETWORK' || reason === 'API_TIMEOUT') {
    if (step === 'challenge_request')
      return t(
        '未收到登录挑战，未向钱包请求签名。请检查网络和站点状态。',
        'The sign-in challenge was not received. No signature was requested. Check your connection and the site status.',
      )
    if (step === 'signature_verified')
      return t(
        '未收到验签结果。请检查网络并刷新核对会话，切勿重复签名。',
        'Verification outcome unknown. Check your connection and refresh to confirm the session. Do not sign again.',
      )
    return t(
      '未能确认登录状态。请检查网络并刷新核对会话，切勿重复签名。',
      'Session not confirmed. Check your connection and refresh. Do not sign again.',
    )
  }
  if (reason === 'ACCOUNT_READ_FAILED')
    return t(
      '无法读取钱包账户。请在钱包中核对连接和锁定状态。',
      'Cannot read the wallet account. Check the connection and lock status in your wallet.',
    )
  if (reason === 'CHAIN_READ_FAILED')
    return t(
      '无法读取钱包网络。请在钱包中核对网络连接。',
      'Cannot read the wallet network. Check network connectivity in your wallet.',
    )
  if (reason === 'PROVIDER_INTERNAL')
    return t(
      '钱包内部错误。请核对钱包状态和待处理请求，切勿重复签名。',
      'Internal wallet error. Check the wallet and pending requests. Do not sign again.',
    )
  if (reason === 'PROVIDER_DISCONNECTED')
    return t('钱包已断开，请核对钱包和网络状态。', 'Wallet disconnected. Check the wallet and network.')
  if (reason === 'PROVIDER_UNAUTHORIZED')
    return t(
      '钱包未授权此请求。请检查当前账户和站点连接。',
      'Request not authorized. Check the current account and site connection.',
    )
  if (reason === 'PROVIDER_UNSUPPORTED' || reason === 'PROVIDER_PARAMS')
    return t(
      '钱包不支持此请求或参数。已停止登录，请核对钱包版本。',
      'Unsupported wallet request or parameters. Sign-in stopped. Check your wallet version.',
    )
  if (reason === 'PROVIDER_ERROR' || (reason === 'UNKNOWN' && step))
    return t(
      '钱包请求未完成。请核对钱包状态和待处理请求，看到安全提示请立即停止。',
      'Wallet request failed. Check your wallet and pending requests. Stop if you see a security alert.',
    )
  if (msg === 'cookie')
    return t(
      '未能保存登录会话。请检查浏览器是否允许本站的第一方 Cookie，暂未启用签名操作。',
      'The sign-in session was not retained. Check first-party cookies for this site. Signing remains unavailable.',
    )
  if (msg === 'loginBusy')
    return t(
      '另一个标签页正在登录，请先在那里完成或停止登录。',
      'Finish or stop the sign-in already open in another tab.',
    )
  if (msg === 'loginCancelled')
    return t(
      '已停止本次登录，请在钱包中关闭未完成的请求。',
      'Sign-in stopped. Dismiss the pending request in your wallet.',
    )
  if (msg === 'walletTimeout')
    return t(
      '等待钱包超时，请关闭钱包中未完成的请求后重试。',
      'Wallet timed out. Dismiss any pending request before retrying.',
    )
  if (reason === 'USER_REJECTED' || /user rejected|user denied/i.test(msg))
    return t(
      '已取消钱包请求。如看到风险提示，请停止操作，切勿签名。',
      'Wallet request cancelled. If you saw a security alert, stop and do not sign.',
    )
  if (reason === 'REQUEST_PENDING')
    return t('钱包有待处理的请求，请先打开钱包。', 'Open your wallet to review a pending request.')
  if (
    reason === 'CHAIN_UNKNOWN' ||
    msg === 'chain' ||
    /chain is not supported|unrecognized chain|unsupported chain|unsupported network/i.test(msg)
  )
    return t('钱包网络不匹配，请切换到所选测试网。', 'Switch your wallet to the selected testnet.')
  if (msg === 'changedSession')
    return t(
      '钱包会话已在别处更新，请刷新后重试。',
      'Wallet session changed in another tab. Refresh and retry.',
    )
  if (msg === 'account')
    return t('钱包地址已更换或锁定，请重新登录。', 'Your account changed or is locked. Sign in again.')
  if (msg === 'origin')
    return t('此域名未启用安全登录。', 'Secure sign-in is unavailable on this origin.')
  if (msg === 'unavailable')
    return t('签名登录服务暂不可用，请稍后重试。', 'The sign-in service is unavailable. Try again later.')
  if (msg === 'expired') return t('登录已过期，请重新签名。', 'Session expired. Please sign in again.')
  if (msg === 'signature' || msg === 'invalid')
    return t(
      '签名未通过验证。请确认钱包地址和设备时间。',
      'Signature verification failed. Check your account and device time.',
    )
  if (reason === 'RATE_LIMITED' && loginRetryAfter()) {
    const seconds = loginRetryAfter()
    return t(
      '登录请求过于频繁，请至少等待 ' + seconds + ' 秒再试。',
      'Too many sign-in requests. Wait at least ' + seconds + ' seconds.',
    )
  }
  if (msg === 'rate' || /too many requests|429/i.test(msg))
    return t('操作过于频繁，请稍后重试。', 'Too many requests. Try again shortly.')
  if (msg === 'code')
    return t(
      '合约字节码与 OddsFlock 版本不符，已停止交互。',
      'This contract does not match the OddsFlock bytecode. Interaction blocked.',
    )
  if (/insufficient funds|insufficient balance for|gas required exceeds|fee payment/i.test(msg))
    return t('测试 ETH 不足以支付订单或手续费。', 'Insufficient test ETH for the order or network fee.')
  if (/revert|simulation|call exception/i.test(msg))
    return t(
      '合约预检未通过，请刷新余额、价格和市场状态。',
      'Contract check failed. Refresh your balance, quote and market status.',
    )
  if (msg === 'invalid-hash')
    return t(
      '钱包未返回有效的交易哈希，请先在钱包中核对结果。',
      'Check your wallet history before retrying. No valid transaction hash was returned.',
    )
  if (msg === 'receipt')
    return t('交易已在链上回滚，持仓未变。', 'Transaction reverted. Your positions are unchanged.')
  if (msg === 'staleBlock')
    return t(
      '链上区块过旧或发生变化，请刷新并检查设备时间。',
      'Chain data is stale or changed. Refresh and check your device clock.',
    )
  if (msg === 'changedReceipt')
    return t(
      '交易回执与请求不一致，请在区块浏览器中核对，切勿重复提交。',
      'Receipt differs from your request. Verify in the explorer before retrying.',
    )
  if (msg === 'changed')
    return t(
      '报价或持仓已变化，请检查后重新确认。',
      'Price or position changed. Check your order and try again.',
    )
  return t(
    '网络或钱包未响应，请检查连接后重试。',
    'Cannot reach the network or wallet. Check your connection.',
  )
}

export async function savedContracts(
  action: 'save' | 'remove' | 'saved',
  expected: Session,
  contract?: Address,
) {
  validateSession(expected)
  if (action !== 'saved' && !canonical(contract)) throw Error('invalid')
  const result = await api({ action, expected, ...(contract ? { contract } : {}) })
  if (Date.now() >= expected.expiresAt) throw Error('expired')
  if (
    !Array.isArray(result.contracts) ||
    result.contracts.length > 12 ||
    !result.contracts.every(canonical) ||
    new Set(result.contracts).size !== result.contracts.length
  )
    throw Error('unavailable')
  return result.contracts as Address[]
}
