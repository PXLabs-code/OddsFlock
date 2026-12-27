import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleAgentRequest } from '../src/agents/server'
import { POST } from '../src/app/api/wallet/route'
import { savedContracts } from '../src/web3/client'
import { requestWalletAction } from '../src/web3/wallet-action'
import {
  blockWallet,
  subscribeWalletBlock,
  walletBlocked,
  walletBlockReason,
  walletReadOnly,
} from '../src/web3/wallet-policy'

test('only an exact loopback origin can use the isolated wallet lab', () => {
  for (const origin of ['http://127.0.0.1:3100', 'https://localhost', 'http://[::1]:3101']) {
    assert(!walletReadOnly(origin))
    assert(!walletReadOnly(origin, '0'))
    for (const stop of ['1', 'true', 'invalid', ' ']) assert(walletReadOnly(origin, stop))
  }
  for (const origin of [
    'https://oddsflock.invalid',
    'https://localhost.example',
    'https://localhost@site.invalid',
    'https://site.invalid@localhost',
    'http://127.0.0.1:3000/',
    'http://127.0.0.2',
    'http://localhost?wallet=1',
    'null',
    'file://localhost',
    'data:text/html,hello',
    '',
  ]) {
    assert(walletReadOnly(origin))
    assert(walletReadOnly(origin, '0'))
  }
})

test('a loopback Origin and Host cannot authorize a non-loopback Next request', async () => {
  for (const url of ['https://oddsflock.invalid', 'https://localhost:8888', 'http://localhost']) {
    const response = await POST(
      new Request(url + '/api/wallet/', {
        method: 'POST',
        headers: { Origin: 'https://localhost', Host: 'localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'session' }),
      }),
    )
    assert.equal(response.status, 403)
    assert(!response.headers.has('set-cookie'))
  }
})

test('the safety stop blocks forecast writes and preserves anonymous directory reads', async () => {
  const origin = 'https://oddsflock.invalid'
  for (const path of ['/api/v31/forecasts', '/api/v31/forecasts/']) {
    const response = await handleAgentRequest(
      new Request(origin + path, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      origin,
      undefined,
      undefined,
      { readOnly: true },
    )
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'WALLET_READ_ONLY')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert(!response.headers.has('set-cookie'))
  }
  const response = await handleAgentRequest(
    new Request(origin + '/api/v31/'),
    origin,
    undefined,
    undefined,
    {
      readOnly: true,
    },
  )
  assert.equal(response.status, 200)
  assert.equal((await response.json()).publicForecast.readOnly, true)
})

test('a provider warning stops every later signing method even if storage fails', async (t) => {
  const browser = Object.assign(new EventTarget(), {
    location: new URL('http://127.0.0.1:3100'),
    localStorage: {
      getItem() {
        throw Error('denied')
      },
      setItem() {
        throw Error('denied')
      },
    },
  })
  let updates = 0
  t.after(() => unsubscribe())
  for (const [name, value] of Object.entries({
    window: browser,
    document: {},
    location: browser.location,
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const unsubscribe = subscribeWalletBlock(() => {
    updates++
  })
  assert(!walletBlocked())
  let calls = 0
  const provider = {
    request: async () => {
      calls++
      return { error: { code: 4001, data: { originalError: { message: 'Malicious site' } } } }
    },
  }
  await assert.rejects(requestWalletAction(provider, { method: 'eth_signTypedData_v4', params: [] }))
  assert.equal(walletBlockReason(), 'risk')
  blockWallet('readOnly')
  assert.equal(walletBlockReason(), 'risk')
  assert.equal(updates, 1)
  for (const method of ['eth_signTypedData_v4', 'eth_sendTransaction'] as const)
    await assert.rejects(requestWalletAction(provider, { method, params: [] }), /readOnly/)
  assert.equal(calls, 1)
  const address = '0x0000000000000000000000000000000000000001'
  for (const action of ['saved', 'save', 'remove'] as const)
    await assert.rejects(
      savedContracts(action, { address, chainId: 84538453, expiresAt: Date.now() + 30000 }, address),
      (error: unknown) => (error as { code?: string })?.code === 'SECURITY_RISK',
    )
})
