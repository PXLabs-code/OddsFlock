import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createSiweMessage } from 'viem/siwe'
import { getAddress, zeroAddress } from 'viem'
import {
  assertSigner,
  readSessionAfterLogin,
  riskWarning,
  discover,
  friendlyError,
  inspectWallet,
  login,
  revokeSession,
  savedContracts,
  sessionInfo,
  watchWallet,
  type Provider,
  type Wallet,
} from '../src/web3/client'

const origin = new URL('https://predictx.example')
const address = getAddress('0x1234567890abcdef1234567890abcdef12345678')
const chainId = 84538453
const account = { chainId, address } as const

function browser(t: TestContext) {
  const target = Object.assign(new EventTarget(), { isSecureContext: true })
  for (const [name, value] of Object.entries({ window: target, location: origin })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  return target
}

test('wallet discovery ignores broken getters, normalizes metadata and bounds legacy lists', (t) => {
  const target = browser(t)
  const broken = () => {
    throw Error('extension error')
  }
  let reads = 0
  const legacy = Array.from({ length: 50 }, () => ({ request: async () => [] }))
  Object.defineProperty(legacy, '0', { get: broken })
  Object.defineProperty(target, 'okxwallet', { get: broken })
  Object.assign(target, {
    ethereum: {
      providers: new Proxy(legacy, {
        get(items, prop, receiver) {
          if (prop !== 'length') reads++
          return Reflect.get(items, prop, receiver)
        },
      }),
    },
  })
  const provider = { request: async () => [] }
  const info = { rdns: 'Test.Example', name: '  Trusted\u202e  Test\u0000   ' }
  const emit = (detail: unknown) =>
    target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
  target.addEventListener('eip6963:requestProvider', () => {
    emit(Object.defineProperty({}, 'info', { get: broken }))
    emit({ provider: Object.defineProperty({}, 'request', { get: broken }), info })
    emit({ provider, info: { ...info, name: 'z'.repeat(129) } })
    emit({ provider, info: { ...info, rdns: 'invalid..id' } })
    emit({ provider, info })
    emit({ provider, info })
  })
  const found: Wallet[] = []
  const stop = discover((wallet) => found.push(wallet))
  assert.equal(found.length, 12)
  assert.equal(reads, 12)
  assert.deepEqual(found[0], { id: 'test.example', name: 'Trusted Test', provider })
  stop()
  target.dispatchEvent(new Event('ethereum#initialized'))
  assert.equal(reads, 12)
  const faulty = new Proxy(provider, { get: broken })
  const unsubscribe = watchWallet(faulty, broken, broken)
  assert.doesNotThrow(unsubscribe)
  const en = (_zh: string, english: string) => english
  for (const error of [faulty, { message: Symbol() }, { message: { toString: broken } }])
    assert.match(friendlyError(error, en), /network or wallet/)
})

test('an unresponsive read expires without retrying or authorizing a wallet prompt', async (t) => {
  browser(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  const provider: Provider = {
    request: ({ method }) => {
      calls.push(method)
      return new Promise(() => {})
    },
  }
  const pending = inspectWallet(provider, account)
  t.mock.timers.tick(10000)
  await assert.rejects(pending, /walletTimeout/)
  assert.deepEqual(calls, ['eth_chainId', 'eth_accounts'])
})

test('session expiration during a slow provider check blocks the signer', async (t) => {
  browser(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const session = { ...account, expiresAt: Date.now() + 1 }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ session }))
  const provider: Provider = {
    request: async ({ method }) => {
      if (method === 'eth_chainId') return '0x509f455'
      t.mock.timers.tick(2)
      return [address]
    },
  }
  await assert.rejects(assertSigner(provider, session), /expired/)
})

function signInFixture(t: TestContext) {
  browser(t)
  const prompted = Promise.withResolvers<void>()
  const signature = Promise.withResolvers<string>()
  const actions: string[] = []
  let current = address
  let issued = false
  const wallet: Wallet = {
    id: 'test.example',
    name: 'Test',
    provider: {
      async request({ method }) {
        if (method === 'eth_chainId') return '0x509f455'
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [current]
        assert.equal(method, 'personal_sign')
        assert.equal(issued, true)
        prompted.resolve()
        return signature.promise
      },
    },
  }
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const request = JSON.parse(String(options.body))
    actions.push(request.action)
    assert.deepEqual(request, { ...account, action: 'challenge', expected: null })
    const issuedAt = new Date()
    const message = createSiweMessage({
      ...account,
      domain: origin.host,
      uri: origin.href,
      version: '1',
      nonce: '1234567890',
      issuedAt,
      expirationTime: new Date(issuedAt.getTime() + 300000),
      statement: 'Sign in to PredictX for testnet use only. No transaction or token approval.',
    })
    return Response.json({ message })
  })
  const controller = new AbortController()
  const start = (onIssue?: () => void) =>
    login(wallet, chainId, () => {}, {
      expected: null,
      review: async () => {},
      signal: controller.signal,
      issued: () => {
        issued = true
        onIssue?.()
      },
    })
  return {
    start,
    prompted: prompted.promise,
    actions,
    sign: () => signature.resolve('0x' + '01'.repeat(65)),
    cancel: () => controller.abort(),
    change: () => {
      current = zeroAddress
    },
  }
}

test('stopping sign-in ignores a late wallet response and sends no verification', async (t) => {
  const flow = signInFixture(t)
  const result = flow.start()
  await flow.prompted
  flow.cancel()
  await assert.rejects(result, /loginCancelled/)
  flow.sign()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(flow.actions, ['challenge'])
})

test('account drift before the prompt blocks signing', async (t) => {
  const flow = signInFixture(t)
  await assert.rejects(flow.start(flow.change), /account/)
  assert.deepEqual(flow.actions, ['challenge'])
})

test('account drift during signing blocks verification', async (t) => {
  const flow = signInFixture(t)
  const result = flow.start()
  await flow.prompted
  flow.change()
  flow.sign()
  await assert.rejects(result, /account/)
  assert.deepEqual(flow.actions, ['challenge'])
})

test('expired or malformed API responses cannot confirm sessions, bookmarks or sign-out', async (t) => {
  browser(t)
  const session = { ...account, expiresAt: Date.now() + 60000 }
  let payload: unknown
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload))
  for (const response of [
    { ...session, address: zeroAddress },
    { ...session, expiresAt: Date.now() },
    { ...session, expiresAt: Number.MAX_SAFE_INTEGER },
    { ...session, chainId: 1 },
  ]) {
    payload = { session: response }
    await assert.rejects(sessionInfo(), /expired/)
  }
  for (const contracts of [[zeroAddress], [address, address], [address.toLowerCase()], null]) {
    payload = { contracts }
    await assert.rejects(savedContracts('saved', session), /unavailable/)
  }
  payload = { session }
  await assert.rejects(revokeSession(session), /unavailable/)
  payload = { contracts: [address] }
  assert.deepEqual(await savedContracts('save', session, address), [address])
})
test('security blocks never look like ordinary cancelled prompts or invite retries', () => {
  for (const error of [
    { message: 'This domain has been flagged as malicious', code: 4001 },
    { data: { originalError: { message: 'potential phishing site' } }, code: -32002 },
    { cause: { message: '悪質 — 危険フラグ付き' } },
    '网站有钓鱼风险',
  ]) {
    assert(riskWarning(error))
    assert.match(
      friendlyError(error, (zh) => zh),
      /安全风险/,
    )
    assert.doesNotMatch(
      friendlyError(error, (zh) => zh),
      /重试/,
    )
  }
})
test('a network blip only repeats session reads and cannot retry a signature or logout', async (t) => {
  browser(t)
  const session = { ...account, expiresAt: Date.now() + 60000 }
  const actions: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    actions.push(JSON.parse(String(options.body)).action)
    if (actions.length === 1) throw new TypeError('Disconnected')
    return Response.json({ session })
  })
  assert.deepEqual(await readSessionAfterLogin(), session)
  assert.deepEqual(actions, ['session', 'session'])
})
test('a missing server session fails closed without asking to sign again', async (t) => {
  browser(t)
  let reads = 0
  t.mock.method(globalThis, 'fetch', async () => {
    reads++
    return Response.json({ session: null })
  })
  await assert.rejects(readSessionAfterLogin(), /cookie/)
  assert.equal(reads, 1)
})
