import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, numberToHex } from 'viem'
import { walletLanguage } from '../src/components/wallet-ui'
import { inspectWallet, loginCode, switchTestnet, type Provider } from '../src/web3/client'
import { allowedChain, networks, type NetworkId } from '../src/web3/networks'

const origin = 'https://oddsflock.example'
Object.defineProperty(globalThis, 'location', { value: new URL(origin), configurable: true })
const address = getAddress('0x1234567890abcdef1234567890abcdef12345678')

test('wallet language follows the fixed market and docs routes before any saved language', () => {
  for (const path of ['/', '/docs', '/docs/', '/english/', '/web3-other/', '/portfolio2/'])
    assert.equal(walletLanguage(path, 'en', 'en'), 'zh')
  for (const path of ['/en', '/en/', '/en/docs/']) assert.equal(walletLanguage(path, 'zh', 'zh'), 'en')
})

test('wallet language on account routes prioritizes a supported query over the saved preference', () => {
  for (const path of ['/web3', '/web3/', '/web3/receipts/', '/portfolio/']) {
    assert.equal(walletLanguage(path, 'en', 'zh'), 'en')
    assert.equal(walletLanguage(path, 'zh', 'en'), 'zh')
    assert.equal(walletLanguage(path, 'bad', 'en'), 'en')
    assert.equal(walletLanguage(path, null, 'en'), 'en')
    assert.equal(walletLanguage(path, null, null), 'zh')
  }
})

test('Public origins only permit Base Vibenet, including when restoring an old network', async () => {
  const calls: string[] = []
  const p: Provider = {
    request: async ({ method }) => {
      calls.push(method)
      return '0x1'
    },
  }
  for (const id of [1, 31337, 8453, 42431, 84532, 11155111, 10, 137, 0, NaN]) {
    assert(!allowedChain(id, origin))
    await assert.rejects(switchTestnet(p, id as NetworkId), /chain/)
  }
  assert.deepEqual(calls, [])
  assert(allowedChain(84538453, origin))
  assert.equal(networks[84538453].explorer, 'https://chain.base.org/vibenet/explorer')
  assert(allowedChain(31337, 'http://localhost:3100'))
  assert(!allowedChain(31337, 'https://localhost.example'))
})
for (const nested of [false, true])
  test('Unknown testnet 4902 handled with verified EIP-3085 parameters, nested=' + nested, async () => {
    let id = 1,
      added = false,
      changes = 0
    const provider: Provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_chainId') return numberToHex(id)
        if (method === 'wallet_switchEthereumChain') {
          changes++
          assert.deepEqual(params, [{ chainId: '0x509f455' }])
          if (added) {
            id = 84538453
            return null
          }
          const originalError = { code: 4902 }
          throw nested ? { data: { originalError } } : originalError
        }
        assert.equal(method, 'wallet_addEthereumChain')
        assert.deepEqual(params, [
          {
            chainId: '0x509f455',
            chainName: 'Base Vibenet',
            rpcUrls: ['https://rpc.vibes.base.org'],
            nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
          },
        ])
        added = true
        if (nested) id = 84538453
        return null
      },
    }
    await switchTestnet(provider, 84538453)
    assert(added)
    assert.equal(changes, nested ? 1 : 2)
  })
test('Rejected switches are never retried and a false success cannot authorize a request', async () => {
  let requested = 0
  const provider: Provider = {
    request: async ({ method }) => {
      if (method === 'eth_chainId') return '0x1'
      assert.equal(method, 'wallet_switchEthereumChain')
      requested++
      throw Object.assign(Error('cancelled'), { code: 4001 })
    },
  }
  await assert.rejects(switchTestnet(provider, 84538453), /cancelled/)
  assert.equal(requested, 1)
  await assert.rejects(
    switchTestnet({ request: async ({ method }) => (method === 'eth_chainId' ? '0x1' : null) }, 84538453),
    /chain/,
  )
})
test('Reject malformed provider network and mismatched account responses', async () => {
  const account = { chainId: 84538453, address } as const
  for (const id of [84538453, '84538453', ['0x509f455'], null, '0x1']) {
    await assert.rejects(
      inspectWallet(
        { request: async ({ method }) => (method === 'eth_chainId' ? id : [address]) },
        account,
      ),
      /chain/,
    )
  }
  await assert.rejects(
    inspectWallet(
      { request: async ({ method }) => (method === 'eth_chainId' ? '0x509f455' : []) },
      account,
    ),
    /account/,
  )
  await inspectWallet(
    { request: async ({ method }) => (method === 'eth_chainId' ? '0x509f455' : [address.toLowerCase()]) },
    account,
  )
})

test('Anvil can be selected on a loopback origin only', async () => {
  Object.defineProperty(globalThis, 'location', {
    value: new URL('http://localhost:3100'),
    configurable: true,
  })
  try {
    const provider: Provider = {
      request: async ({ method }) => {
        assert.equal(method, 'eth_chainId')
        return numberToHex(31337)
      },
    }
    await switchTestnet(provider, 31337)
  } finally {
    Object.defineProperty(globalThis, 'location', { value: new URL(origin), configurable: true })
  }
})
test('a delayed MetaMask chain update is checked with reads only', async () => {
  for (const install of [false, true]) {
    let switched = false,
      added = false,
      after = 0,
      changes = 0
    const provider: Provider = {
      request: async ({ method }) => {
        if (method === 'eth_chainId') return (switched || added) && ++after > 2 ? '0x509f455' : '0x1'
        if (method === 'wallet_switchEthereumChain') {
          changes++
          assert.equal(changes, 1)
          if (install) throw { code: 4902 }
          switched = true
          return null
        }
        assert.equal(method, 'wallet_addEthereumChain')
        added = true
        return null
      },
    }
    await switchTestnet(provider, 84538453)
    assert.equal(changes, 1)
    assert.equal(added, install)
  }
})
test('a wallet danger warning takes priority over an add-network error', async () => {
  const calls: string[] = []
  await assert.rejects(
    switchTestnet(
      {
        request: async ({ method }) => {
          calls.push(method)
          if (method === 'eth_chainId') return '0x1'
          throw Object.assign(new Error('Domain flagged as malicious'), { code: 4902 })
        },
      },
      84538453,
    ),
    /malicious/,
  )
  assert.deepEqual(calls, ['eth_chainId', 'wallet_switchEthereumChain'])
})

test('nested warnings and cancellation take precedence over unknown-chain fallback', async () => {
  for (const failure of [
    { code: 4902, data: { originalError: { cause: { message: 'Deceptive site ahead' } } } },
    { code: 4001, data: { originalError: { code: 4902 } } },
    { code: 4902, cause: { code: 4001 } },
    { code: 4902, data: { originalError: { data: { message: '悪質 — 危険フラグ付き' } } } },
  ]) {
    const methods: string[] = []
    const provider: Provider = {
      async request({ method }) {
        methods.push(method)
        if (method === 'eth_chainId') return '0x1'
        if (method === 'wallet_switchEthereumChain') throw failure
        throw Error('unexpected prompt')
      },
    }
    await assert.rejects(switchTestnet(provider, 84538453))
    assert.deepEqual(methods, ['eth_chainId', 'wallet_switchEthereumChain'])
  }
})

for (const method of ['wallet_switchEthereumChain', 'wallet_addEthereumChain']) {
  test('reject resolved warnings and non-null success responses for ' + method, async () => {
    const warning = Object.defineProperty(
      { error: { code: 4001, data: { originalError: { message: 'malicious site' } } } },
      'message',
      {
        get() {
          throw Error('broken getter')
        },
      },
    )
    for (const [value, code] of [
      [warning, 'SECURITY_RISK'],
      [{ error: { code: 4001 } }, 'USER_REJECTED'],
      [{ error: { code: 4902 } }, 'PROVIDER_ERROR'],
      [true, 'PROVIDER_ERROR'],
    ] as const) {
      const calls: string[] = []
      const provider: Provider = {
        async request(input) {
          calls.push(input.method)
          if (input.method === 'eth_chainId') return '0x1'
          if (input.method === method) return value
          if (input.method === 'wallet_switchEthereumChain') throw { code: 4902 }
          throw Error('unexpected request')
        },
      }
      await assert.rejects(switchTestnet(provider, 84538453), (error) => loginCode(error) === code)
      assert.deepEqual(
        calls,
        method === 'wallet_switchEthereumChain'
          ? ['eth_chainId', method]
          : ['eth_chainId', 'wallet_switchEthereumChain', method],
      )
    }
  })
}
