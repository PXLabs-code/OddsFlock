import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, numberToHex } from 'viem'
import { abi } from '../src/web3/contract'
import { moderato } from '../src/web3/deployment'
import { callData, priceLimit, conflicting, journal, type Order, type Pending } from '../src/web3/chain'
import { inspectWallet, switchTestnet, type Provider } from '../src/web3/client'
import { allowedChain, networks, type NetworkId } from '../src/web3/networks'

const origin = 'https://predictx.example'
Object.defineProperty(globalThis, 'location', { value: new URL(origin), configurable: true })
const address = moderato.address
const order: Order = {
  type: 'buy',
  market: 1n,
  shares: 100n,
  yes: true,
  expected: 5013n,
  nonce: 3n,
  deadline: 12346n,
  slippage: 50n,
}
const previous: Pending = {
  type: 'buy',
  network: 42431,
  signer: address,
  contract: address,
  market: '1',
  hash: moderato.transaction,
  inputHash: moderato.rounds[0],
  created: 100,
  status: 'pending',
  nonce: '3',
  deadline: '12346',
}

test('Production restricts network switching to known testnets, never mainnet or loopback', async () => {
  const calls: string[] = []
  const p: Provider = {
    request: async ({ method }) => {
      calls.push(method)
      return '0x1'
    },
  }
  for (const id of [1, 31337, 8453, 10, 137, 0, NaN]) {
    assert(!allowedChain(id, origin))
    await assert.rejects(switchTestnet(p, id as NetworkId), /chain/)
  }
  assert.deepEqual(calls, [])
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
          assert.deepEqual(params, [{ chainId: '0xa5bf' }])
          if (added) {
            id = 42431
            return null
          }
          const originalError = { code: 4902 }
          throw nested ? { data: { originalError } } : originalError
        }
        assert.equal(method, 'wallet_addEthereumChain')
        assert.deepEqual(params, [
          {
            chainId: '0xa5bf',
            chainName: 'Tempo Moderato',
            rpcUrls: ['https://rpc.moderato.tempo.xyz'],
            nativeCurrency: { name: 'USD', symbol: 'USD', decimals: 18 },
            blockExplorerUrls: [networks[42431].explorer],
          },
        ])
        added = true
        if (nested) id = 42431
        return null
      },
    }
    await switchTestnet(provider, 42431)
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
  await assert.rejects(switchTestnet(provider, 42431), /cancelled/)
  assert.equal(requested, 1)
  await assert.rejects(
    switchTestnet({ request: async ({ method }) => (method === 'eth_chainId' ? '0x1' : null) }, 42431),
    /chain/,
  )
})
test('Reject malformed provider network and mismatched account responses', async () => {
  const account = { chainId: 42431, address } as const
  for (const id of [42431, '42431', ['0xa5bf'], null, '0x1']) {
    await assert.rejects(
      inspectWallet(
        { request: async ({ method }) => (method === 'eth_chainId' ? id : [address]) },
        account,
      ),
      /chain/,
    )
  }
  await assert.rejects(
    inspectWallet({ request: async ({ method }) => (method === 'eth_chainId' ? '0xa5bf' : []) }, account),
    /account/,
  )
  await inspectWallet(
    { request: async ({ method }) => (method === 'eth_chainId' ? '0xa5bf' : [address.toLowerCase()]) },
    account,
  )
})
test('Buy costs and sell proceeds never exceed the chosen slippage bound in fractional cents', () => {
  assert.equal(priceLimit(order), 5038n)
  assert.equal(priceLimit({ ...order, type: 'sell' }), 4988n)
  assert.equal(priceLimit({ ...order, expected: 1n, slippage: 200n }), 1n)
  for (const slippage of [-1n, 501n]) assert.throws(() => priceLimit({ ...order, slippage }))
  for (const type of ['buy', 'sell'] as const) {
    const action = { ...order, type }
    const { functionName, args } = decodeFunctionData({ abi, data: callData(action) })
    assert.equal(functionName, type)
    assert.deepEqual(args, [1n, true, 100n, priceLimit(action), 12346n, 3n])
  }
})
test('Scan all pending receipts and block only the matching contract, round or open trading nonce', () => {
  const list: Pending[] = [{ ...previous, type: 'deploy', contract: undefined }, previous]
  assert.equal(conflicting(list, { ...order, type: 'sell', market: 8n }, address, 12345n, 200), previous)
  assert.equal(conflicting(list, order, address, 12346n, 1000000), previous)
  assert(!conflicting(list, order, address, 12347n, 1000000))
  assert(!conflicting(list, order, undefined, 12345n, 200))
  assert(!conflicting(list, { ...order, nonce: 4n }, address, 12345n, 200))
  assert(!conflicting([{ ...previous, status: 'confirmed' }], order, address, 12345n, 200))
  assert(conflicting(list, { type: 'deploy' }, address, 12345n, 200))
  assert(!conflicting(list, { type: 'deploy' }, address, 12345n, 121000))
  assert(
    !conflicting(
      [{ ...previous, type: 'openRound', kind: '1' }],
      { type: 'openRound', kind: 2n },
      address,
      12345n,
      200,
    ),
  )
})
test('Corrupted device activity cannot inject amounts, hashes or network IDs into UI state', () => {
  let raw = JSON.stringify([
    previous,
    { ...previous, type: 'toString' },
    { ...previous, amount: 'NaN' },
    { ...previous, hash: 'bad' },
    { ...previous, network: 1 },
    { ...previous, deadline: 'x' },
  ])
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => raw }, configurable: true })
  assert.deepEqual(journal(42431, address), [previous])
  raw = 'invalid-json'
  assert.deepEqual(journal(42431, address), [])
})
