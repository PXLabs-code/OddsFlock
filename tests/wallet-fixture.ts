// Browser-side discovery is EIP-6963 only. Keys and all Anvil operations stay
// in the Playwright process. Neither RPC URLs nor private keys are configurable.
import type { Page } from '@playwright/test'
import {
  createTestClient,
  decodeFunctionData,
  getAddress,
  hexToString,
  http,
  isHex,
  keccak256,
  numberToHex,
  parseEther,
  publicActions,
  walletActions,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { foundry } from 'viem/chains'
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe'
import { abi, bytecode, runtimeHash } from '../src/web3/contract'

type Options = { chainId?: number; rejectSign?: boolean; rejectTransaction?: boolean; name?: string }
type RequestData = { method: string; params?: unknown[] }
type Result = { value: unknown } | { error: { code: number; message: string } }
type Tx = { from?: string; to?: string; data?: string; value?: string; chainId?: string }
const denied = { error: { code: 4001, message: 'User rejected the request' } }
const blocked = { error: { code: 4100, message: 'Outside the local test wallet policy' } }

export function loopback(url: string) {
  const u = new URL(url)
  return (
    ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  )
}

export async function setupWallet(page: Page, options: Options = {}) {
  const accounts = [0, 1].map(() => privateKeyToAccount(generatePrivateKey()))
  const wallet = createTestClient({
    mode: 'anvil',
    chain: foundry,
    cacheTime: 0,
    transport: http('http://127.0.0.1:8545', {
      retryCount: 0,
      timeout: 5000,
      fetchOptions: { redirect: 'error' },
    }),
  })
    .extend(publicActions)
    .extend(walletActions)
  let chain = options.chainId ?? foundry.id
  let index = 0,
    connected = false
  let rejectSign = !!options.rejectSign,
    rejectTx = !!options.rejectTransaction
  let origin = ''
  const calls: string[] = []
  const transactions: Hex[] = []
  const name = options.name || 'PredictX Test Wallet'

  async function ensureAnvil() {
    if ((await wallet.getChainId()) !== foundry.id) throw Error('Expected Anvil chain 31337')
    const version = await wallet.request<{
      Method: 'web3_clientVersion'
      Parameters: []
      ReturnType: string
    }>({
      method: 'web3_clientVersion',
      params: [],
    })
    if (!/^anvil\b/i.test(version)) throw Error('Expected Anvil at 127.0.0.1:8545')
  }

  async function emit(event: string, value: unknown) {
    await page.evaluate(
      ({ event, value }) => {
        window.dispatchEvent(new CustomEvent('predictx:test-wallet-event', { detail: { event, value } }))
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
      if (Number((params[0] as { chainId?: string })?.chainId) !== foundry.id) return blocked
      chain = foundry.id
      await emit('chainChanged', numberToHex(chain))
      return { value: null }
    }
    if (!connected || chain !== foundry.id) return blocked
    if (method === 'personal_sign') {
      if (rejectSign) return denied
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
          'Sign in to PredictX for testnet use only. No transaction or token approval.' ||
        !validateSiweMessage({
          message: fields,
          address: account.address,
          domain: url.host,
          chainId: foundry.id,
          scheme: url.protocol.slice(0, -1),
        })
      )
        return blocked
      return { value: await account.signMessage({ message }) }
    }
    if (method === 'eth_sendTransaction') {
      if (rejectTx) return denied
      const tx = params[0] as Tx
      if (
        !tx ||
        tx.from !== account.address ||
        Number(tx.chainId) !== foundry.id ||
        BigInt(tx.value ?? '0') !== 0n ||
        !isHex(tx.data) ||
        params.length !== 1 ||
        Object.keys(tx).some((key) => !['from', 'chainId', 'value', 'data', 'to'].includes(key))
      )
        return blocked
      await ensureAnvil()
      const to = tx.to ? getAddress(tx.to) : undefined
      if (to) {
        const code = await wallet.getCode({ address: to })
        if (!code || keccak256(code) !== runtimeHash) return blocked
        decodeFunctionData({ abi, data: tx.data })
      } else if (tx.data !== bytecode) return blocked
      if (!connected || chain !== foundry.id || account !== accounts[index]) return blocked
      const hash = await wallet.sendTransaction({ account, to, data: tx.data, value: 0n })
      transactions.push(hash)
      return { value: hash }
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
    ({ name }) => {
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
      window.addEventListener('predictx:test-wallet-event', (e) => {
        const { event, value } = (e as CustomEvent).detail
        listeners.get(event)?.forEach((listener) => listener(value))
      })
      const info = {
        uuid: crypto.randomUUID(),
        name,
        rdns: 'test.predictx.wallet',
        icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
      }
      const announce = () =>
        window.dispatchEvent(
          new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }),
        )
      window.addEventListener('eip6963:requestProvider', announce)
      announce()
    },
    { name },
  )

  return {
    address: accounts[0].address,
    secondAddress: accounts[1].address,
    calls,
    transactions,
    async fund() {
      await ensureAnvil()
      for (const account of accounts)
        await wallet.setBalance({ address: account.address, value: parseEther('10') })
    },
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
    rejectTransaction(flag = true) {
      rejectTx = flag
    },
  }
}

export async function openWallet(page: Page) {
  await page.locator('.account-btn').click()
  await page.getByRole('menuitem', { name: '钱包登录', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('select.net-picker').selectOption('31337')
  return dialog
}

export async function signInWallet(page: Page) {
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await page.waitForURL(/\/web3\/(?:[?#].*)?$/)
}
