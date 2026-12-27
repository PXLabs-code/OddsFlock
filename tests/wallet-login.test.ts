import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createSiweMessage } from 'viem/siwe'
import { getAddress, stringToHex, zeroAddress } from 'viem'
import {
  assertSigner,
  readSessionAfterLogin,
  riskWarning,
  discover,
  friendlyError,
  inspectWallet,
  login,
  loginCode,
  loginRetryAfter,
  revokeSession,
  savedContracts,
  sessionInfo,
  sessionStatus,
  walletConflict,
  watchWallet,
  type LoginDiagnostic,
  type Provider,
  type Wallet,
} from '../src/web3/client'

const origin = new URL('https://oddsflock.example')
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

test('a delayed EIP-6963 provider can replace its own fallback once even when the list is full', (t) => {
  const target = browser(t)
  const providers = Array.from({ length: 13 }, () => ({ request: async () => [] }))
  Object.assign(target, { ethereum: { providers } })
  const found: Wallet[] = []
  const stop = discover((wallet) => found.push(wallet))
  const announce = (provider: Provider, rdns: string) =>
    target.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', { detail: { provider, info: { name: 'Test', rdns } } }),
    )
  assert.equal(found.length, 12)
  announce(providers[12], 'test.overflow')
  announce(providers[0], 'test.late')
  announce(providers[0], 'test.rename')
  stop()
  assert.equal(found.length, 13)
  assert.equal(new Set(found.map((entry) => entry.provider)).size, 12)
  assert.equal(found.at(-1)?.id, 'test.late')
  assert.equal(found.at(-1)?.provider, providers[0])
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
      statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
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

// No real signer, transaction, network access or credential logging. A valid-shaped
// signature is enough to exercise this client's transport and state transitions.
function injectedLogin(t: TestContext, fault = '') {
  browser(t)
  const actions: string[] = []
  const methods: string[] = []
  const events: LoginDiagnostic[] = []
  const phases: string[] = []
  const session = { ...account, expiresAt: Date.now() + 60000 }
  const issuedAt = new Date()
  const message = createSiweMessage({
    ...account,
    domain: fault === 'origin' ? 'wrong.invalid' : origin.host,
    uri: origin.href,
    version: '1',
    nonce: 'diagnosticCanary',
    issuedAt,
    expirationTime: new Date(issuedAt.getTime() + 300000),
    statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
  })
  const signature = '0x' + '23'.repeat(65)
  let exactParams = false
  const prompted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<string>()
  const wallet: Wallet = {
    id: 'test.example',
    name: 'Local',
    provider: {
      request({ method, params }) {
        methods.push(method)
        const issued = actions.includes('challenge')
        if (method === 'eth_requestAccounts' && fault === 'denyConnect') throw { code: 4001 }
        if (method === 'eth_chainId') {
          if (issued && fault === 'chainRead') throw new Error('diagnosticCanary')
          if (issued && fault === 'chainInternal') throw { code: -32603 }
          return Promise.resolve('0x509f455')
        }
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') {
          if (issued && fault === 'accountRead') return Promise.reject(new Error('diagnosticCanary'))
          if (issued && fault === 'accountInternal') throw { code: -32603 }
          return Promise.resolve([address.toLowerCase()])
        }
        if (method !== 'personal_sign') throw Error('Out of scope')
        prompted.resolve()
        exactParams = params?.length === 2 && params[0] === stringToHex(message) && params[1] === address
        if (fault === 'internal') throw { code: -32603, message: 'diagnosticCanary ' + address }
        if (fault === 'resolvedRisk')
          return Promise.resolve({ error: { code: 4001, data: { message: 'Deceptive site ahead' } } })
        if (fault === 'user') throw { code: 4001 }
        if (fault === 'pending') throw { code: -32603, data: { originalError: { code: -32002 } } }
        if (fault === 'risk')
          throw { code: 4001, data: { originalError: { cause: { message: '恶意网站' } } } }
        if (fault === 'disconnected') throw { cause: { code: 4900 } }
        if (fault === 'wait') return answer.promise
        return Promise.resolve(fault === 'badSignature' ? '0x12' : signature)
      },
    },
  }
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const { action } = JSON.parse(String(options.body))
    actions.push(action)
    if (fault === action) throw new TypeError('diagnosticCanary ' + signature)
    if (action === 'challenge') {
      if (fault === 'readOnly') return Response.json({ error: 'readOnly' }, { status: 403 })
      if (fault === 'apiError') return Response.json({ error: 'diagnosticCanary' }, { status: 503 })
      if (fault === 'mixedError') return Response.json({ message, error: 'origin' })
      if (fault === 'mixedMode') return Response.json({ message, readOnly: 'true' })
      if (fault === 'cooldown')
        return Response.json({ error: 'rate' }, { status: 429, headers: { 'Retry-After': '17' } })
      return Response.json({ message })
    }
    if (action === 'verify' && fault === 'cookieVerify')
      return Response.json({ error: 'cookie' }, { status: 401 })
    if (action === 'verify' && fault === 'wrongSession')
      return Response.json({ session: { ...session, address: '0x' + '1'.repeat(40) } })
    if (action === 'verify' && fault === 'serverReject')
      return Response.json({ error: 'signature' }, { status: 401 })
    if (action === 'verify') return Response.json({ session })
    if (action === 'session') {
      if (fault === 'cookie') return Response.json({ session: null })
      if (fault === 'paused')
        return Response.json({ session: null, logoutSession: session, readOnly: true })
      return Response.json({ session })
    }
    throw Error('Unexpected API action')
  })
  const start = (options?: Partial<Parameters<typeof login>[3]>) =>
    login(wallet, chainId, (phase) => phases.push(phase), {
      expected: null,
      review: async () => {},
      diagnose: (event) => events.push(event),
      ...options,
    })
  return {
    actions,
    methods,
    events,
    phases,
    start,
    session,
    exactParams: () => exactParams,
    prompted: prompted.promise,
    late: () => answer.resolve(signature),
  }
}

for (const [fault, stage, code, signs, verifications] of [
  ['denyConnect', 'account_request', 'USER_REJECTED', 0, 0],
  ['challenge', 'challenge_request', 'API_NETWORK', 0, 0],
  ['apiError', 'challenge_request', 'API_UNAVAILABLE', 0, 0],
  ['mixedError', 'challenge_request', 'ORIGIN_INVALID', 0, 0],
  ['mixedMode', 'challenge_request', 'API_UNAVAILABLE', 0, 0],
  ['readOnly', 'challenge_request', 'READ_ONLY', 0, 0],
  ['origin', 'siwe_validation', 'SIWE_INVALID', 0, 0],
  ['accountRead', 'signer_recheck', 'ACCOUNT_READ_FAILED', 0, 0],
  ['chainRead', 'signer_recheck', 'CHAIN_READ_FAILED', 0, 0],
  ['accountInternal', 'signer_recheck', 'ACCOUNT_READ_FAILED', 0, 0],
  ['chainInternal', 'signer_recheck', 'CHAIN_READ_FAILED', 0, 0],
  ['internal', 'signature_requested', 'PROVIDER_INTERNAL', 1, 0],
  ['pending', 'signature_requested', 'REQUEST_PENDING', 1, 0],
  ['risk', 'signature_requested', 'SECURITY_RISK', 1, 0],
  ['resolvedRisk', 'signature_requested', 'SECURITY_RISK', 1, 0],
  ['user', 'signature_requested', 'USER_REJECTED', 1, 0],
  ['disconnected', 'signature_requested', 'PROVIDER_DISCONNECTED', 1, 0],
  ['badSignature', 'signature_received', 'SIGNATURE_INVALID', 1, 0],
  ['verify', 'signature_verified', 'API_NETWORK', 1, 1],
  ['cookieVerify', 'signature_verified', 'COOKIE_MISSING', 1, 1],
  ['wrongSession', 'signature_verified', 'API_INVALID', 1, 1],
  ['serverReject', 'signature_verified', 'SIGNATURE_INVALID', 1, 1],
  ['cookie', 'session_confirmed', 'COOKIE_MISSING', 1, 1],
  ['paused', 'session_confirmed', 'READ_ONLY', 1, 1],
] as const) {
  test('diagnose and stop sign-in on ' + fault, async (t) => {
    const flow = injectedLogin(t, fault)
    await assert.rejects(flow.start(), (error: Error) => {
      const ui = friendlyError(error, (zh) => zh)
      const diagnostic = JSON.stringify([error, error.message, ui, flow.events])
      assert(!/diagnosticCanary|0x[a-f0-9]{40}|wants you to sign/i.test(diagnostic))
      assert(!ui.includes('网络或钱包未响应'))
      assert.equal(riskWarning(error), code === 'SECURITY_RISK')
      return true
    })
    assert.deepEqual(
      flow.events.filter((event) => event.result === 'error'),
      [{ stage, result: 'error', code }],
    )
    assert.equal(flow.methods.filter((method) => method === 'personal_sign').length, signs)
    assert.equal(flow.actions.filter((action) => action === 'verify').length, verifications)
    assert.equal(
      flow.actions.filter((action) => action === 'challenge').length,
      fault === 'denyConnect' ? 0 : 1,
    )
    assert(!flow.actions.includes('logout'))
    assert(!flow.methods.includes('eth_sendTransaction'))
  })
}

test('one UTF-8 hex personal_sign uses the reviewed account, then confirms the cookie', async (t) => {
  const flow = injectedLogin(t)
  assert.deepEqual(await flow.start(), flow.session)
  assert(flow.exactParams())
  assert.deepEqual(flow.actions, ['challenge', 'verify', 'session'])
  assert.deepEqual(flow.phases, ['switch', 'challenge', 'sign', 'verify'])
  assert.deepEqual(
    flow.methods.filter((method) => !['eth_chainId', 'eth_accounts'].includes(method)),
    ['eth_requestAccounts', 'personal_sign'],
  )
  assert.deepEqual(
    flow.events.filter((event) => event.result === 'ok').map((event) => event.stage),
    [
      'account_request',
      'chain_check',
      'account_review',
      'pre_challenge_recheck',
      'challenge_request',
      'challenge_received',
      'siwe_validation',
      'signer_recheck',
      'signature_requested',
      'signature_received',
      'post_sign_recheck',
      'signature_verified',
      'session_confirmed',
    ],
  )
})

test('a timed-out signature never verifies a late response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flow = injectedLogin(t, 'wait')
  const result = flow.start()
  await flow.prompted
  t.mock.timers.tick(300000)
  await assert.rejects(result)
  flow.late()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(flow.actions, ['challenge'])
  assert.deepEqual(flow.events.at(-1), {
    stage: 'signature_requested',
    result: 'error',
    code: 'WALLET_TIMEOUT',
  })
})

test('a read-only session must never restore signing ability', async (t) => {
  browser(t)
  const session = { ...account, expiresAt: Date.now() + 60000 }
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ session: null, logoutSession: session, readOnly: true }),
  )
  assert.deepEqual(await sessionStatus(), { session, readOnly: true })
  await assert.rejects(sessionInfo(), /readOnly/)
  let calls = 0
  await assert.rejects(
    assertSigner(
      {
        request: async () => {
          calls++
          return []
        },
      },
      session,
    ),
    /readOnly/,
  )
  assert.equal(calls, 0)
})

test('duplicate EIP-6963 UUIDs conflict across different providers but never identify a signer', (t) => {
  const target = browser(t)
  const found: Wallet[] = []
  const stop = discover((wallet) => found.push(wallet))
  const uuid = crypto.randomUUID()
  for (const [rdns, id] of [
    ['io.metamask', uuid],
    ['other.wallet', uuid.toUpperCase()],
    ['invalid.wallet', 'x'],
  ]) {
    const detail = { provider: { request: async () => [] }, info: { name: 'Wallet', rdns, uuid: id } }
    for (let i = 0; i < 2; i++)
      target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
  }
  stop()
  assert.equal(found.length, 2)
  assert(walletConflict(found[0], found[1]))
  assert(!walletConflict(found[0], found[0]))
  assert(!walletConflict(found[0], { ...found[1], uuid: undefined }))
})

test('nested warnings survive cycles and throwing fields, numeric rejection alone is not a risk', () => {
  const error = { code: 4001, cause: { message: 'Deceptive site ahead' } }
  Object.assign(error, { data: error })
  Object.defineProperty(error, 'message', {
    get() {
      throw Error('broken provider')
    },
  })
  assert.equal(loginCode(error), 'SECURITY_RISK')
  assert.equal(loginCode({ code: 4001 }), 'USER_REJECTED')
  assert.equal(loginCode({ code: 4100 }), 'PROVIDER_UNAUTHORIZED')
  assert.equal(loginCode({ data: { originalError: { code: 4901 } } }), 'PROVIDER_DISCONNECTED')
  assert.equal(loginCode({ code: 4200 }), 'PROVIDER_UNSUPPORTED')
})

test('a stale gesture requires one fresh click and wallet recheck with the same challenge', async (t) => {
  const flow = injectedLogin(t)
  const userActivation = { isActive: false }
  Object.assign(window, { navigator: { userActivation } })
  let resumed = 0
  const result = await flow.start({
    resume: async () => {
      resumed++
      assert(!flow.methods.includes('personal_sign'))
      assert.deepEqual(flow.actions, ['challenge'])
      userActivation.isActive = true
    },
  })
  assert.equal(resumed, 1)
  assert.deepEqual(result, flow.session)
  const i = flow.methods.indexOf('personal_sign')
  assert.deepEqual(flow.methods.slice(i - 2, i), ['eth_chainId', 'eth_accounts'])
  assert.deepEqual(flow.actions, ['challenge', 'verify', 'session'])
})

test('a second stale gesture stops before asking for a signature', async (t) => {
  const flow = injectedLogin(t)
  Object.assign(window, { navigator: { userActivation: { isActive: false } } })
  await assert.rejects(flow.start({ resume: async () => {} }), /gestureRequired/)
  assert.deepEqual(flow.events.at(-1), {
    stage: 'signature_gesture',
    result: 'error',
    code: 'USER_GESTURE_REQUIRED',
  })
  assert(!flow.methods.includes('personal_sign'))
  assert.deepEqual(flow.actions, ['challenge'])
})

test('waiting for a new click expires at the original challenge deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const flow = injectedLogin(t)
  Object.assign(window, { navigator: { userActivation: { isActive: false } } })
  const waiting = Promise.withResolvers<AbortSignal>()
  const result = flow.start({
    resume: (_, signal) => {
      waiting.resolve(signal)
      return new Promise(() => {})
    },
  })
  const signal = await waiting.promise
  t.mock.timers.tick(300000)
  await assert.rejects(result, /expired/)
  assert(signal.aborted)
  assert(!flow.methods.includes('personal_sign'))
  assert.deepEqual(flow.actions, ['challenge'])
})

test('stop during a prompt preserves an account change and forbids overlapping prompts', async (t) => {
  const flow = injectedLogin(t, 'wait')
  const controller = new AbortController()
  const result = flow.start({ signal: controller.signal })
  await flow.prompted
  controller.abort(Error('account'))
  await assert.rejects(result, /account/)
  assert.deepEqual(flow.events.at(-1), {
    stage: 'signature_requested',
    result: 'error',
    code: 'ACCOUNT_CHANGED',
  })
  await assert.rejects(flow.start(), /pending/)
  flow.late()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(flow.actions, ['challenge'])
  assert.equal(flow.methods.filter((m) => m === 'eth_requestAccounts').length, 1)
})

test('429 Retry-After applies before a new wallet call with no automatic retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 7200000 })
  const flow = injectedLogin(t, 'cooldown')
  await assert.rejects(flow.start(), /rate/)
  assert.equal(loginRetryAfter(), 17)
  const calls = flow.methods.length
  t.mock.timers.tick(16000)
  await assert.rejects(flow.start(), /rate/)
  assert.equal(loginRetryAfter(), 1)
  t.mock.timers.tick(1000)
  assert.equal(loginRetryAfter(), 0)
  assert.equal(flow.methods.length, calls)
  assert.deepEqual(flow.actions, ['challenge'])
})
