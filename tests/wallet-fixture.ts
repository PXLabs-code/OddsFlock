// Offline EIP-6963 fixture. Ephemeral keys remain in Playwright and may
// sign only the local OddsFlock login message. An optional isolated EVM fixture
// handles the order path entirely on loopback, without the login signing key.
import type { BrowserContext, Page } from '@playwright/test'
import { hexToString, isHex, numberToHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe'
import { defaultChain } from '../src/web3/networks'

type Options = {
  chainId?: number
  rejectSign?: boolean
  delayedAnnouncement?: true | 'manual'
  name?: string
  signatureGate?: Promise<void>
  localOrder?: (tx: unknown) => Promise<Result>
}
type RequestData = { method: string; params?: unknown[] }
type Result = { value: unknown } | { error: { code: number; message: string } }
const denied = { error: { code: 4001, message: 'User rejected the request' } }
const blocked = { error: { code: 4100, message: 'Outside the local test wallet policy' } }

export function loopback(url: string) {
  const u = new URL(url)
  return (
    ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  )
}

export async function isolateLogin(context: BrowserContext, baseURL?: string) {
  if (!baseURL || !loopback(baseURL)) throw Error('Wallet login tests require a loopback server')
  const origin = new URL(baseURL).origin
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin && (!url.pathname.startsWith('/api/') || url.pathname === '/api/wallet/')
      ? route.fallback()
      : route.abort()
  })
}

export async function setupWallet(page: Page, options: Options = {}) {
  const accounts = [0, 1].map(() => privateKeyToAccount(generatePrivateKey()))
  let chain = options.chainId ?? defaultChain
  let index = 0,
    connected = false
  let rejectSign = !!options.rejectSign
  let origin = ''
  const calls: string[] = []
  const name = options.name || 'OddsFlock Test Wallet'

  async function emit(event: string, value: unknown) {
    await page.evaluate(
      ({ event, value }) => {
        window.dispatchEvent(new CustomEvent('oddsflock:test-wallet-event', { detail: { event, value } }))
      },
      { event, value },
    )
  }

  async function request({ method, params = [] }: RequestData): Promise<Result> {
    const account = accounts[index]
    calls.push(method)
    if (method === 'eth_chainId') return { value: numberToHex(chain) }
    if (method === 'eth_requestAccounts') connected = true
    if (method === 'eth_accounts' || method === 'eth_requestAccounts')
      return { value: connected ? [account.address] : [] }
    if (method === 'wallet_switchEthereumChain') {
      if (Number((params[0] as { chainId?: string })?.chainId) !== defaultChain) return blocked
      chain = defaultChain
      await emit('chainChanged', numberToHex(chain))
      return { value: null }
    }
    if (!connected || chain !== defaultChain) return blocked
    if (
      method === 'eth_sendTransaction' &&
      options.localOrder &&
      loopback(origin) &&
      params.length === 1 &&
      account === accounts[0]
    )
      return options.localOrder(params[0])
    if (method === 'personal_sign') {
      if (options.signatureGate) await options.signatureGate
      if (rejectSign) return denied
      if (!connected || account !== accounts[index] || chain !== defaultChain) return blocked
      const [hex, address] = params
      if (!isHex(hex) || hex.length > 2050 || address !== account.address) return blocked
      const message = hexToString(hex)
      const fields = parseSiweMessage(message)
      const url = new URL(origin)
      if (
        !fields.nonce ||
        !fields.issuedAt ||
        !fields.expirationTime ||
        fields.uri !== origin + '/' ||
        fields.statement !==
          'Sign in to OddsFlock for testnet use only. No transaction or token approval.' ||
        !validateSiweMessage({
          message: fields,
          address: account.address,
          domain: url.host,
          chainId: defaultChain,
          scheme: url.protocol.slice(0, -1),
        })
      )
        return blocked
      return { value: await account.signMessage({ message }) }
    }
    return blocked
  }

  // No request to a public RPC or third party can leave a test page.
  await page.route(/^https?:\/\//, (route) =>
    loopback(route.request().url()) ? route.fallback() : route.abort(),
  )
  await page.exposeBinding('__pxTestRequest', async ({ frame }, input: RequestData): Promise<Result> => {
    if (frame !== page.mainFrame() || !loopback(frame.url())) return blocked
    const current = new URL(frame.url()).origin
    if (!origin) origin = current
    if (origin !== current) return blocked
    try {
      return await request(input)
    } catch {
      return { error: { code: -32000, message: 'Local wallet request failed' } }
    }
  })
  await page.addInitScript(
    ({ name, delayedAnnouncement }) => {
      if (window.top !== window || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))
        return
      type Listener = (payload: unknown) => void
      const listeners = new Map<string, Set<Listener>>()
      const provider = {
        async request(input: RequestData) {
          const bridge = (window as Window & { __pxTestRequest?: (r: RequestData) => Promise<Result> })
            .__pxTestRequest
          if (!bridge) throw Error('Wallet bridge unavailable')
          const result = await bridge(input)
          if ('error' in result) throw Object.assign(new Error(result.error.message), result.error)
          return result.value
        },
        on(event: string, listener: Listener) {
          if (!listeners.has(event)) listeners.set(event, new Set())
          listeners.get(event)!.add(listener)
        },
        removeListener(event: string, listener: Listener) {
          listeners.get(event)?.delete(listener)
        },
      }
      window.addEventListener('oddsflock:test-wallet-event', (e) => {
        const { event, value } = (e as CustomEvent).detail
        listeners.get(event)?.forEach((listener) => listener(value))
      })
      const info = {
        uuid: crypto.randomUUID(),
        name,
        rdns: 'test.oddsflock.wallet',
        icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
      }
      const announce = () =>
        window.dispatchEvent(
          new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }),
        )
      if (delayedAnnouncement) {
        Object.defineProperty(window, 'ethereum', { value: provider })
        if (delayedAnnouncement === 'manual') window.addEventListener('oddsflock:test-announce', announce)
        else window.addEventListener('eip6963:requestProvider', () => setTimeout(announce, 0))
      } else {
        window.addEventListener('eip6963:requestProvider', announce)
        announce()
      }
    },
    { name, delayedAnnouncement: options.delayedAnnouncement },
  )

  return {
    address: accounts[0].address,
    secondAddress: accounts[1].address,
    calls,
    async setAccount(next: 0 | 1) {
      index = next
      await emit('accountsChanged', [accounts[index].address])
    },
    async setChain(next: number) {
      chain = next
      await emit('chainChanged', numberToHex(chain))
    },
    async disconnect() {
      connected = false
      await emit('disconnect', { code: 4900, message: 'Test wallet disconnected' })
    },
    rejectSign(flag = true) {
      rejectSign = flag
    },
  }
}

export async function openWallet(page: Page) {
  await page.locator('.ax-head .top-wallet').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('select.net-picker').selectOption(String(defaultChain))
  return dialog
}

export async function signInWallet(page: Page) {
  const url = page.url()
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await dialog.locator('.wallet-continue').click()
  await dialog.waitFor({ state: 'hidden' })
  if (page.url() !== url) throw Error('Unexpected navigation after wallet sign-in')
}
