// Fast, offline controls for the local acceptance tools.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { serializeTransaction, zeroAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  agents,
  decide,
  gasBudget,
  initialBudget,
  passes,
  policies,
  unit,
  withinBudget,
} from '../../scripts/v3-agents/strategies'
import { localChainId, localOnly } from './anvil'
import { callGas, maxGasPrice, validateEnvelope } from './envelope'

test('accept only an explicit 127.0.0.1 HTTP origin without credentials, routes or query', () => {
  localOnly('http://127.0.0.1:8545')
  for (const addr of [
    'https://rpc.invalid',
    'http://localhost:8545',
    'http://0.0.0.0:8545',
    'http://127.0.0.1',
    'http://127.0.0.1:8545/path',
    'http://user:pw@127.0.0.1:8545',
    'http://127.0.0.1:8545?redirect=true',
  ])
    assert.throws(() => localOnly(addr))
})

test('the isolated replay gate checks signature, chain, target, fee and amount', async () => {
  const wallet = privateKeyToAccount(generatePrivateKey())
  const tx = {
    type: 'eip1559',
    chainId: localChainId,
    nonce: 0,
    to: zeroAddress,
    gas: callGas,
    data: '0x11223344',
    maxFeePerGas: maxGasPrice,
    maxPriorityFeePerGas: 1n,
    value: 0n,
  } as const
  const raw = await wallet.signTransaction(tx)
  assert.equal(validateEnvelope(raw, zeroAddress, callGas), tx.data)
  assert.throws(() => validateEnvelope(serializeTransaction(tx), zeroAddress, callGas), /signature/i)
  assert.throws(() => validateEnvelope(serializeTransaction({ ...tx, chainId: 1 }), zeroAddress, callGas))
  assert.throws(() => validateEnvelope(raw, wallet.address, callGas))
  assert.throws(() => validateEnvelope(raw, zeroAddress, callGas - 1n))
  for (const change of [{ value: 1n }, { maxFeePerGas: maxGasPrice + 1n }, { data: '0x' as const }]) {
    const invalid = await wallet.signTransaction({ ...tx, ...change })
    assert.throws(() => validateEnvelope(invalid, zeroAddress, callGas))
  }
})

test('fee, single trade, shares, exposure and cumulative purchases are bounded for each actor', () => {
  for (const name of agents) {
    const { perOrder, maxShares, gross, exposure } = policies[name]
    const buy = { marketId: 1, action: 'buy', side: 'YES', shares: maxShares } as const
    const empty = initialBudget()
    const held = withinBudget(name, empty, 1n, buy, perOrder)
    const reduced = withinBudget(name, held, 1n, { ...buy, action: 'sell' }, unit)
    assert.deepEqual(reduced, { gas: 2n, gross: perOrder, exposure: perOrder - unit })
    assert.deepEqual(empty, initialBudget())
    assert.throws(() => withinBudget(name, empty, gasBudget + 1n))
    assert.throws(() => withinBudget(name, empty, 1n, buy, perOrder + 1n))
    assert.throws(() => withinBudget(name, empty, 1n, { ...buy, shares: maxShares + 1 }, unit))
    assert.throws(() => withinBudget(name, { ...empty, gross }, 1n, buy, unit))
    assert.throws(() => withinBudget(name, { ...empty, exposure }, 1n, buy, unit))
  }
})

test('a changing strike, price, prior and inventory induce distinct policy choices', () => {
  const book = [97, 99, 100, 101, 103].map((target, i) => ({
    asset: 'BTC',
    targetE8: String(target),
    marketId: i + 1,
    yesBps: 5020,
  }))
  const held = { yes: 0, no: 0 }
  const order = agents.map((name) => decide(name, 0, book[1], book, held, 5015))
  assert.deepEqual(
    order.map((o) => [o.side, o.shares]),
    [
      ['YES', 12],
      ['NO', 8],
      ['YES', 14],
    ],
  )
  assert.equal(decide('ladder', 0, book[4], book, held).side, 'NO')
  assert.equal(decide('impulse', 1, book[1], book, { yes: 12, no: 0 }, 5030).action, 'sell')
  assert.throws(() => decide('parity', passes, book[0], book, held))
})
