import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbiParameters,
  toHex,
  type Hex,
  zeroAddress,
} from 'viem'
import { abi, bytecode } from '../src/web3/contract'
import { experiment, readProof } from '../src/web3/proof'

// Deterministic offline fixture. No wallet, network access, transaction signing or stored secrets.
const { contract, user, steps } = experiment
const blocks = [50934406, 50934413, 50934418, 50934427, 50934434, 50934773, 50934780]
const times = [1798319626, 1798319630, 1798319633, 1798319637, 1798319641, 1798319823, 1798319827]
const cash = [0n, 1000000n, 1000000n, 993788n, 995964n, 995964n, 1002464n]
const shares = [0n, 0n, 0n, 100n, 65n, 65n, 65n]
const gas = [10130691n, 530068n, 3313269n, 821228n, 77596n, 286424n, 542050n]
const height = 50935245
const question = 'PredictX QA · Will the deployer hold 65 YES shares at close?'
const rules =
  'Test only. YES if the deployer holds exactly 65 YES shares at the deadline, as recorded by position(1, owner()).'
const closesAt = 1798319820n
const inputs = [
  bytecode,
  encodeFunctionData({ abi, functionName: 'faucet' }),
  encodeFunctionData({ abi, functionName: 'createMarket', args: [question, rules, closesAt, 6200n] }),
  encodeFunctionData({ abi, functionName: 'buy', args: [1n, true, 100n, 6243n, 1798319754n, 0n] }),
  encodeFunctionData({ abi, functionName: 'sell', args: [1n, true, 35n, 2166n, 1798319759n, 1n] }),
  encodeFunctionData({ abi, functionName: 'resolve', args: [1n, true] }),
  encodeFunctionData({ abi, functionName: 'claim', args: [1n] }),
]

function state(data: Hex, block: number, fault: string) {
  const { functionName } = decodeFunctionData({ abi, data })
  const index = block === height ? 6 : blocks.indexOf(block)
  assert(index >= 0)
  switch (functionName) {
    case 'owner':
      return encodeFunctionResult({ abi, functionName, result: user })
    case 'market':
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          question,
          rules,
          closesAt,
          yesBps: 6215n,
          yesReserve: 757536n,
          noReserve: 1244036n,
          volume: 8388n,
          paused: false,
          result: 1n,
          kind: 0n,
          target: 0n,
          progress: 0n,
        },
      })
    case 'account':
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          funded: index > 0,
          balance: fault === 'account' && index === 3 ? 0n : cash[index],
          nonce: index < 3 ? 0n : index === 3 ? 1n : 2n,
        },
      })
    case 'position':
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          yes: shares[index],
          no: 0n,
          claimed: index === 6,
          payout: index === 6 ? 6500n : 0n,
        },
      })
    default:
      throw Error('Unexpected contract method')
  }
}

function event(index: number, fault: string) {
  const id = 1n
  const single = (amount: bigint) => encodeAbiParameters(parseAbiParameters('uint256'), [amount])
  if (index === 1)
    return {
      topics: encodeEventTopics({ abi, eventName: 'Funded', args: { user } }),
      data: single(1000000n),
    }
  if (index === 2)
    return {
      topics: encodeEventTopics({ abi, eventName: 'MarketCreated', args: { id } }),
      data: encodeAbiParameters(parseAbiParameters('uint256,uint256'), [closesAt, 6200n]),
    }
  if (index === 5)
    return { topics: encodeEventTopics({ abi, eventName: 'Resolved', args: { id } }), data: single(1n) }
  if (index === 6)
    return {
      topics: encodeEventTopics({ abi, eventName: 'Claimed', args: { id, user } }),
      data: single(fault === 'payout' ? 6499n : 6500n),
    }
  return {
    topics: encodeEventTopics({ abi, eventName: 'Traded', args: { id, user } }),
    data: encodeAbiParameters(
      parseAbiParameters('bool,bool,uint256,uint256,uint256'),
      index === 3 ? [true, true, 100n, 6212n, 0n] : [true, false, 35n, 2176n, 1n],
    ),
  }
}

type Query = { id: number; method: string; params: unknown[] }
function reply({ method, params }: Query, fault: string) {
  if (method === 'eth_chainId') return fault === 'chain' ? '0x1' : '0xa5bf'
  if (method === 'eth_blockNumber') return toHex(height)
  if (method === 'eth_getCode') {
    assert.equal(params[0], contract)
    // The compiled creation code ends with the release's 8,958-byte runtime.
    return fault === 'code' ? '0x01' : '0x' + bytecode.slice(-8958 * 2)
  }
  if (method === 'eth_call') {
    const { to, data } = params[0] as { to: string; data: Hex }
    assert.equal(to, contract)
    return state(data, Number(params[1]), fault)
  }
  const index =
    method === 'eth_getBlockByNumber'
      ? blocks.indexOf(Number(params[0]))
      : steps.findIndex((s) => s.hash === params[0])
  assert(index >= 0)
  const { hash } = steps[index]
  const blockNumber = toHex(blocks[index]),
    blockHash = toHex(blocks[index], { size: 32 })
  const common = {
    blockNumber,
    blockHash,
    transactionIndex: '0x0',
    from: user,
    to: index ? contract : null,
  }
  if (method === 'eth_getBlockByNumber')
    return {
      number: blockNumber,
      hash: blockHash,
      timestamp: toHex(times[index]),
      transactions: fault === 'block' ? [] : [hash],
    }
  if (method === 'eth_getTransactionByHash')
    return {
      ...common,
      hash,
      chainId: '0xa5bf',
      nonce: toHex(index),
      type: '0x2',
      gas: toHex(12000000),
      input: inputs[index],
      value: fault === 'value' ? '0x1' : '0x0',
    }
  assert.equal(method, 'eth_getTransactionReceipt')
  const meta = { ...common, transactionHash: hash, removed: false }
  const logs = [{ ...meta, address: zeroAddress, topics: [], data: '0x' }]
  return {
    ...meta,
    status: fault === 'receipt' ? '0x0' : '0x1',
    gasUsed: toHex(gas[index]),
    contractAddress: index ? null : contract,
    logs: index ? [...logs, { ...meta, address: contract, ...event(index, fault) }] : logs,
  }
}

function install(t: TestContext) {
  const fixture = { fault: '', batches: 0 }
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options: RequestInit) => {
    const req = new Request(url, options)
    assert.equal(req.url, 'https://rpc.moderato.tempo.xyz/')
    assert.equal(req.method, 'POST')
    assert.equal(req.credentials, 'omit')
    assert.equal(req.referrerPolicy, 'no-referrer')
    assert.equal(req.redirect, 'error')
    const batch: Query[] = await req.json()
    assert(Array.isArray(batch) && batch.length <= 16)
    fixture.batches++
    if (fixture.fault === 'outage') throw Error('Private RPC details should never leave this layer')
    const replies = batch.map((query) => ({
      id: query.id,
      result: reply(query, fixture.fault),
      jsonrpc: '2.0',
    }))
    return Response.json(replies.reverse())
  })
  return fixture
}

test('seven public receipts reconcile historical balances and paid shares in bounded RPC batches', async (t) => {
  const fixture = install(t)
  const result = await readProof()
  assert.equal(result.height, BigInt(height))
  assert(fixture.batches <= 5)
  assert.deepEqual(
    result.steps,
    steps.map((step, i) => ({
      ...step,
      block: BigInt(blocks[i]),
      at: times[i] * 1000,
      cashCents: cash[i],
      delta: cash[i] - (cash[i - 1] ?? 0n),
      yes: shares[i],
      gas: gas[i],
    })),
  )
})

test('proof fails closed on mismatched network, runtime, transaction, receipt, block, event or state', async (t) => {
  const fixture = install(t)
  for (const fault of ['chain', 'code', 'value', 'receipt', 'block', 'payout', 'account']) {
    fixture.fault = fault
    await assert.rejects(readProof(), /Proof mismatch/, fault)
  }
  fixture.fault = 'outage'
  await assert.rejects(readProof(), { message: 'Could not read Tempo proof' })
})
