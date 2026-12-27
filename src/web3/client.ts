import { getAddress, isAddress, isAddressEqual, numberToHex, stringToHex } from 'viem/utils'
import type { Address, Hex } from 'viem'
import { allowedChain, networks, type NetworkId } from './networks'

const base = process.env.NEXT_PUBLIC_BASE_PATH || ''

export type Session = { address: Address; chainId: NetworkId; expiresAt: number }
export type Provider = {
  request: (input: { method: string; params?: unknown[] }) => Promise<unknown>
  on?: (event: string, listener: (value?: unknown) => void) => void
  removeListener?: (event: string, listener: (value?: unknown) => void) => void
}
export type Wallet = { name: string; id: string; provider: Provider }
type Translate = (zh: string, en: string) => string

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
  const found = new Set<Provider>()
  const limit = 12
  function add(provider: Provider, id: string, name: string) {
    if (
      !provider ||
      found.size >= limit ||
      found.has(provider) ||
      typeof optional(() => provider.request) !== 'function'
    )
      return
    found.add(provider)
    announce({ provider, id, name })
  }
  function receive(e: Event) {
    if (found.size >= limit) return
    const metadata = optional(() => {
      const { info, provider } = (e as CustomEvent).detail
      return { name: info.name, id: info.rdns, provider }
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
    add(
      metadata.provider,
      metadata.id.toLowerCase(),
      Array.from(name).slice(0, 36).join('') || 'EVM Wallet',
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

export function watchWallet(provider: Provider, changed: () => void, disconnected: () => void) {
  const events = [
    ['accountsChanged', changed],
    ['chainChanged', changed],
    ['disconnect', disconnected],
  ] as const
  for (const [event, callback] of events) optional(() => provider.on?.(event, callback))
  return () => {
    for (const [event, callback] of events) optional(() => provider.removeListener?.(event, callback))
  }
}

async function api(body: Record<string, unknown>) {
  const response = await fetch(base + '/api/wallet/', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))
    throw Error('unavailable')
  const payload = await response.json().catch(() => null)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error('unavailable')
  if (!response.ok) throw Error(typeof payload.error === 'string' ? payload.error : 'unavailable')
  return payload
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

export async function sessionInfo() {
  const { session } = await api({ action: 'session' })
  return session === null ? null : validateSession(session)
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
export function riskWarning(error: unknown) {
  const value = error as {
    message?: unknown
    cause?: { message?: unknown }
    data?: { message?: unknown; originalError?: { message?: unknown } }
  }
  return [
    optional(() => value?.message),
    optional(() => value?.cause?.message),
    optional(() => value?.data?.message),
    optional(() => value?.data?.originalError?.message),
    error,
  ].some(
    (m) =>
      typeof m === 'string' &&
      /(?:\bphishing\b|\bmalicious\b|\bunsafe (?:domain|site|origin|request|url)\b|\bdeceptive site\b|\bsecurity (?:warning|alert|risk)\b|恶意|危险网站|风险网站|钓鱼|危険フラグ|悪質)/i.test(
        m.slice(0, 512),
      ),
  )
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
    if (signal?.aborted) throw Error('loginCancelled')
    try {
      const value = await sessionInfo()
      if (value) return value
      throw Error('cookie')
    } catch (e) {
      if (
        ms === 720 ||
        !(e instanceof Error) ||
        !(
          e instanceof TypeError ||
          ['AbortError', 'TimeoutError'].includes(e.name) ||
          e.message === 'unavailable'
        )
      )
        throw e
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
async function requestWallet(
  provider: Provider,
  input: WalletRequest,
  signal?: AbortSignal,
  waitMs?: number,
) {
  if (signal?.aborted) throw Error('loginCancelled')
  const read = input.method === 'eth_chainId' || input.method === 'eth_accounts'
  const limit = waitMs ?? (read ? 10000 : 90000)
  if (limit <= 0) throw Error('expired')
  let stop = () => {}
  const timeout = new Promise<never>((_, reject) => {
    const cancel = () => reject(Error('loginCancelled'))
    const timer = setTimeout(() => reject(Error('walletTimeout')), limit)
    signal?.addEventListener('abort', cancel, { once: true })
    stop = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  })
  try {
    // Some injected providers throw synchronously instead of rejecting.
    const request = new Promise<unknown>((resolve) => resolve(provider.request(input)))
    const result = await Promise.race([request, timeout])
    if (signal?.aborted) throw Error('loginCancelled')
    return result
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
    const err = e as { code?: number; data?: { originalError?: { code: number } } }
    if (riskWarning(e) || !optional(() => err?.code === 4902 || err?.data?.originalError?.code === 4902))
      throw e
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

export async function login(
  wallet: Wallet,
  chainId: NetworkId,
  stage: (value: 'switch' | 'sign' | 'verify') => void,
  options: {
    signal?: AbortSignal
    expected?: Session | null
    issued?: (address: Address) => void
    review: (address: Address) => Promise<void>
  },
) {
  if (!window.isSecureContext || !allowedChain(chainId, location.origin)) throw Error('origin')
  const p = wallet.provider
  const { signal, expected } = options
  const address = account(await requestWallet(p, { method: 'eth_requestAccounts' }, signal))
  stage('switch')
  await switchTestnet(p, chainId, signal)
  await inspectWallet(p, { address, chainId }, signal)
  if (signal?.aborted) throw Error('loginCancelled')
  // Connecting an account does not grant permission to sign. The UI asks for
  // a separate gesture and shows the site, chain and address before any nonce
  // is issued. Refresh the identity again after that potentially long pause.
  await options.review(address)
  if (signal?.aborted) throw Error('loginCancelled')
  await inspectWallet(p, { address, chainId }, signal)
  if (signal?.aborted) throw Error('loginCancelled')
  const { message } = await api({ action: 'challenge', address, chainId, expected })
  options.issued?.(address)
  if (signal?.aborted) throw Error('loginCancelled')
  const { parseSiweMessage, createSiweMessage } = await import('viem/siwe')
  if (typeof message !== 'string' || message.length > 1024) throw Error('invalid')
  const parsed = parseSiweMessage(message)
  // Reject arbitrary text from a stale proxy, bad origin, or malformed challenge before prompting.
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
      statement: 'Sign in to PredictX for testnet use only. No transaction or token approval.',
    }) !== message
  )
    throw Error('invalid')
  // The user can switch accounts while the challenge or SIWE module loads.
  await inspectWallet(p, { address, chainId }, signal)
  const deadline = parsed.expirationTime.getTime()
  stage('sign')
  const signature = await requestWallet(
    p,
    { method: 'personal_sign', params: [stringToHex(message), address] },
    signal,
    Math.min(300000, deadline - Date.now()),
  )
  if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature)) throw Error('signature')
  stage('verify')
  await inspectWallet(p, { address, chainId }, signal)
  if (signal?.aborted) throw Error('loginCancelled')
  if (Date.now() >= deadline) throw Error('expired')
  const verified = validateSession(
    (await api({ action: 'verify', message, signature: signature as Hex })).session,
  )
  try {
    if (!isAddressEqual(verified.address, address) || verified.chainId !== chainId) throw Error('invalid')
    const live = await readSessionAfterLogin(signal)
    if (
      live.address !== verified.address ||
      live.chainId !== chainId ||
      live.expiresAt !== verified.expiresAt
    )
      throw Error('changedSession')
    await inspectWallet(p, verified, signal)
    if (signal?.aborted) throw Error('loginCancelled')
    if (Date.now() >= verified.expiresAt) throw Error('expired')
    return verified
  } catch (err) {
    if (identityChanged(err) || signal?.aborted || riskWarning(err))
      await revokeSession(verified).catch(() => {})
    throw err
  }
}

export function friendlyError(error: unknown, t: Translate) {
  const e = error as { code?: number; message?: string; cause?: { code?: number } }
  const code = optional(() => e?.code)
  const message = optional(() => e?.message)
  const msg = typeof message === 'string' ? message.slice(0, 512) : ''
  if (riskWarning(error))
    return t(
      '钱包报告了安全风险。请拒绝请求并返回安全位置，不要签名、转账或关闭安全防护。',
      'Your wallet reported a security risk. Reject the request and return to safety. Do not sign, transfer or turn off protection.',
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
  if (code === 4001 || optional(() => e?.cause?.code) === 4001 || /user rejected|user denied/i.test(msg))
    return t(
      '已取消钱包请求。如看到风险提示，请停止操作，切勿签名。',
      'Wallet request cancelled. If you saw a security alert, stop and do not sign.',
    )
  if (code === -32002)
    return t('钱包有待处理的请求，请先打开钱包。', 'Open your wallet to review a pending request.')
  if (
    code === 4902 ||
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
  if (msg === 'rate' || /too many requests|429/i.test(msg))
    return t('操作过于频繁，请稍后重试。', 'Too many requests. Try again shortly.')
  if (msg === 'code')
    return t(
      '合约字节码与 PredictX 版本不符，已停止交互。',
      'This contract does not match the PredictX bytecode. Interaction blocked.',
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
