import { getAddress, isAddress, isAddressEqual, numberToHex, stringToHex } from 'viem/utils'
import type { Address, Hex } from 'viem'
import { allowedChain, networks, type NetworkId } from './networks'
import { base } from '@/lib/utils'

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

// Wallet announcements are untrusted. Don't embed remote images, SVG or provider HTML.
export function discover(announce: (wallet: Wallet) => void) {
  const found = new Set<Provider>()
  function add(provider: Provider, id: string, name: string) {
    if (!provider || typeof provider.request !== 'function' || found.has(provider) || found.size >= 12)
      return
    found.add(provider)
    announce({ provider, id, name })
  }
  function receive(e: Event) {
    const detail = (e as CustomEvent).detail
    const info = detail?.info
    if (
      !info ||
      typeof info.name !== 'string' ||
      typeof info.rdns !== 'string' ||
      !/^[a-z0-9.-]{1,100}$/i.test(info.rdns)
    )
      return
    const name = info.name
      .replace(/[\p{C}]/gu, '')
      .trim()
      .slice(0, 36)
    add(detail.provider, info.rdns, name || 'EVM Wallet')
  }
  window.addEventListener('eip6963:announceProvider', receive)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  const legacy = () => {
    const { ethereum: injected, okxwallet } = window as Window & {
      ethereum?: Provider & { providers?: Provider[] }
      okxwallet?: Provider
    }
    const announced = found.size > 0
    if (okxwallet) add(okxwallet, 'com.okx.wallet', 'OKX Wallet')
    if (!injected || (announced && !Array.isArray(injected.providers))) return
    const wallets =
      Array.isArray(injected.providers) && injected.providers.length ? injected.providers : [injected]
    wallets.forEach((provider, i) =>
      add(provider, 'injected-' + i, 'Browser Wallet' + (i ? ' ' + (i + 1) : '')),
    )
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
  if (!response.headers.get('content-type')?.includes('application/json')) throw Error('unavailable')
  const payload = await response.json()
  if (!response.ok) throw Error(payload.error || 'unavailable')
  return payload
}

function validateSession(s: Session): Session {
  if (
    !s ||
    !allowedChain(s.chainId, location.origin) ||
    !isAddress(s.address) ||
    !Number.isSafeInteger(s.expiresAt) ||
    s.expiresAt <= Date.now()
  )
    throw Error('expired')
  return { address: getAddress(s.address), chainId: s.chainId, expiresAt: s.expiresAt }
}

export async function sessionInfo() {
  const { session } = await api({ action: 'session' })
  return session === null ? null : validateSession(session)
}

export async function revokeSession(expected: Session) {
  await api({ action: 'logout', expected })
}

function account(accounts: unknown) {
  const raw = Array.isArray(accounts) && accounts[0]
  if (typeof raw !== 'string' || !isAddress(raw)) throw Error('account')
  return getAddress(raw)
}

function providerNetwork(value: unknown) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,12}$/i.test(value)) throw Error('chain')
  return Number(value)
}

export async function inspectWallet(provider: Provider, expected: Pick<Session, 'chainId' | 'address'>) {
  const [id, accounts] = await Promise.all([
    provider.request({ method: 'eth_chainId' }),
    provider.request({ method: 'eth_accounts' }),
  ])
  if (!allowedChain(expected.chainId, location.origin) || providerNetwork(id) !== expected.chainId)
    throw Error('chain')
  if (!isAddressEqual(account(accounts), expected.address)) throw Error('account')
}

export async function assertSigner(provider: Provider, expected: Session) {
  const current = await sessionInfo()
  if (
    !current ||
    current.expiresAt !== expected.expiresAt ||
    current.chainId !== expected.chainId ||
    !isAddressEqual(current.address, expected.address)
  )
    throw Error('expired')
  await inspectWallet(provider, current)
}

export async function switchTestnet(provider: Provider, id: NetworkId) {
  if (!allowedChain(id, location.origin)) throw Error('chain')
  if (providerNetwork(await provider.request({ method: 'eth_chainId' })) === id) return
  const chainId = numberToHex(id)
  const change = () => provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] })
  try {
    await change()
  } catch (e) {
    const err = e as { code?: number; data?: { originalError?: { code: number } } }
    if (err?.code !== 4902 && err?.data?.originalError?.code !== 4902) throw e
    const net = networks[id]
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: net.name,
          rpcUrls: [net.rpc],
          // EIP-3085 wallet metadata follows chainlist (18). Tempo's TIP-20 gas tokens use 6.
          nativeCurrency:
            id === 42431
              ? { name: 'USD', symbol: 'USD', decimals: 18 }
              : { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
          ...(net.explorer ? { blockExplorerUrls: [net.explorer] } : {}),
        },
      ],
    })
    if (providerNetwork(await provider.request({ method: 'eth_chainId' })) !== id) await change()
  }
  if (providerNetwork(await provider.request({ method: 'eth_chainId' })) !== id) throw Error('chain')
}

export async function login(
  wallet: Wallet,
  chainId: NetworkId,
  stage: (value: 'switch' | 'sign' | 'verify') => void,
) {
  if (!window.isSecureContext || !allowedChain(chainId, location.origin)) throw Error('origin')
  const p = wallet.provider
  const address = account(await p.request({ method: 'eth_requestAccounts' }))
  stage('switch')
  await switchTestnet(p, chainId)
  await inspectWallet(p, { address, chainId })
  const { message } = await api({ action: 'challenge', address, chainId })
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
  stage('sign')
  const signature = await p.request({ method: 'personal_sign', params: [stringToHex(message), address] })
  if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature)) throw Error('signature')
  stage('verify')
  await inspectWallet(p, { address, chainId })
  const verified = validateSession(
    (await api({ action: 'verify', message, signature: signature as Hex })).session,
  )
  try {
    if (!isAddressEqual(verified.address, address) || verified.chainId !== chainId) throw Error('invalid')
    await assertSigner(p, verified)
    return verified
  } catch (err) {
    await revokeSession(verified).catch(() => {})
    throw err
  }
}

export function friendlyError(error: unknown, t: Translate) {
  const e = error as { code?: number; message?: string; cause?: { code?: number } }
  const msg = e?.message || ''
  if (e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied/i.test(msg))
    return t('已取消钱包请求。', 'Wallet request cancelled.')
  if (e?.code === -32002)
    return t('钱包有待处理的请求，请先打开钱包。', 'Open your wallet to review a pending request.')
  if (
    e?.code === 4902 ||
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
  if (/insufficient funds|fee token|insufficient balance for|gas required exceeds|fee payment/i.test(msg))
    return t('测试网手续费余额不足，请先领取测试币。', 'Get test gas from a faucet first.')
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
  const result = await api({ action, expected, ...(contract ? { contract } : {}) })
  if (
    !Array.isArray(result.contracts) ||
    !result.contracts.every((value: unknown) => typeof value === 'string' && isAddress(value))
  )
    throw Error('unavailable')
  return result.contracts as Address[]
}
