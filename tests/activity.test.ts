import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  encodeAbiParameters,
  encodeEventTopics,
  padHex,
  parseAbiParameters,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { activityWindow, loadActivity, type Activity } from '../src/web3/activity'
import { abi, bytecode } from '../src/web3/contract'
import { moderato } from '../src/web3/deployment'

// Offline RPC fixture. Only the pinned Moderato endpoint is mocked, with no RPC passthrough.
const signer: Address = '0x1111111111111111111111111111111111111111'
const other: Address = '0x2222222222222222222222222222222222222222'
const custom: Address = '0x3333333333333333333333333333333333333333'
const head = moderato.block + 20_000n
const word = (n: bigint) => toHex(n, { size: 32 })
const funded = encodeEventTopics({ abi, eventName: 'Funded' })[0]
const claimed = encodeEventTopics({ abi, eventName: 'Claimed' })[0]
const traded = encodeEventTopics({ abi, eventName: 'Traded' })[0]

function event(type: Activity['type'], height: bigint, index = 0, contract: Address = custom) {
  const topics: Hex[] =
    type === 'faucet'
      ? [funded, padHex(signer)]
      : [type === 'claim' ? claimed : traded, word(1n), padHex(signer)]
  const data =
    type === 'faucet'
      ? word(1_000_000n)
      : type === 'claim'
        ? word(0n)
        : encodeAbiParameters(parseAbiParameters('bool,bool,uint256,uint256,uint256'), [
            false,
            type === 'buy',
            10n,
            type === 'buy' ? 501n : 499n,
            height - moderato.block,
          ])
  return {
    address: contract,
    topics,
    data,
    blockNumber: toHex(height),
    blockHash: word(height),
    transactionHash: word(height * 1000n + 1n),
    transactionIndex: '0x0',
    logIndex: toHex(index),
    removed: false,
  }
}
type Wire = ReturnType<typeof event>
type Query = { id: number; method: string; params: unknown[] }

function fixture(t: TestContext, events: Wire[], address: Address = custom) {
  const state = {
    fault: '',
    deploy: head - 100n,
    methods: [] as string[],
    ranges: [] as [bigint, bigint][],
    alter: (log: Wire) => log,
  }
  function respond({ method, params }: Query) {
    state.methods.push(method)
    switch (method) {
      case 'eth_blockNumber':
        return toHex(head)
      case 'eth_chainId':
        return state.fault === 'chain' ? '0x1' : toHex(moderato.chain)
      case 'eth_getCode': {
        assert.equal(params[0], address)
        const at = BigInt(String(params[1]))
        if (state.fault === 'code') return '0x01'
        // Creation bytecode ends in the pinned 8,958-byte runtime.
        return at < state.deploy ? '0x' : '0x' + bytecode.slice(-8958 * 2)
      }
      case 'eth_getLogs': {
        const filter = params[0] as { address: Address; fromBlock: Hex; toBlock: Hex; topics: unknown[] }
        assert.equal(filter.address, address)
        const lo = BigInt(filter.fromBlock),
          hi = BigInt(filter.toBlock)
        state.ranges.push([lo, hi])
        assert(lo >= 0n && lo <= hi && hi <= head && hi - lo < 10_000n)
        const funding = filter.topics[0] === funded
        assert.deepEqual(
          filter.topics,
          funding ? [funded, padHex(signer)] : [[traded, claimed], null, padHex(signer)],
        )
        const logs = events
          .filter(
            (l) =>
              BigInt(l.blockNumber) >= lo &&
              BigInt(l.blockNumber) <= hi &&
              (l.topics[0] === funded) === funding,
          )
          .map((l) => state.alter(structuredClone(l)))
        if (logs.length && state.fault === 'duplicate') logs.push(logs[0])
        if (logs.length && state.fault === 'conflict')
          logs.push({ ...logs[0], transactionHash: word(123n) })
        return logs
      }
      case 'eth_getBlockByNumber': {
        assert.equal(params[1], false, 'must not request unrelated full transactions')
        const l = events.find((e) => e.blockNumber === params[0])
        assert(l)
        return {
          number: l.blockNumber,
          hash: state.fault === 'reorg' ? word(8n) : l.blockHash,
          timestamp: toHex(1_800_000_000n + BigInt(l.blockNumber)),
          transactions: state.fault === 'tx-missing' ? [] : [l.transactionHash],
        }
      }
      case 'eth_getTransactionReceipt': {
        const matches = events.filter((e) => e.transactionHash === params[0])
        const first = matches[0]
        assert(first)
        const logs = state.fault === 'data' ? matches.map((l) => ({ ...l, data: word(900n) })) : matches
        return {
          from: signer,
          to: address,
          transactionHash: first.transactionHash,
          transactionIndex: first.transactionIndex,
          blockHash: first.blockHash,
          blockNumber: first.blockNumber,
          status: state.fault === 'revert' ? '0x0' : '0x1',
          logs,
        }
      }
      default:
        throw Error('Unexpected RPC ' + method)
    }
  }
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init)
    assert.equal(request.url, 'https://rpc.moderato.tempo.xyz/')
    assert.equal(request.method, 'POST')
    const batch: Query[] = await request.json()
    assert(Array.isArray(batch) && batch.length <= 16)
    return Response.json(batch.map((q) => ({ id: q.id, jsonrpc: '2.0', result: respond(q) })).reverse())
  })
  return state
}

test('one bounded page recovers signer-only activity with real block time and zero claims', async (t) => {
  const f = fixture(t, [
    event('faucet', head - 3n),
    event('buy', head - 1n, 1),
    event('claim', head),
    event('sell', head - 1n, 3),
  ])
  f.fault = 'duplicate'
  const page = await loadActivity(42431, custom, signer)
  assert.equal(page.next, undefined)
  assert.equal(page.fromBlock, head - 9999n)
  assert.equal(page.toBlock, head)
  assert.deepEqual(f.ranges, [
    [head - 9999n, head],
    [head - 9999n, head],
  ])
  assert.deepEqual(
    page.items.map((i) => [i.type, i.amount, i.block, i.logIndex]),
    [
      ['claim', 0n, head, 0],
      ['sell', 499n, head - 1n, 3],
      ['buy', 501n, head - 1n, 1],
      ['faucet', 1_000_000n, head - 3n, 0],
    ],
  )
  assert.equal(page.items[0].at, Number(1_800_000_000n + head) * 1000)
  assert.equal(page.items[1].yes, false)
  assert.equal(page.items[1].market, 1n)
  assert.equal(page.items[1].shares, 10n)
  assert.equal(page.items[1].nonce, head - 1n - moderato.block)
  assert(!page.items.some((i) => 'status' in i || 'inputHash' in i))
  for (const method of ['eth_getBlockByNumber', 'eth_getTransactionReceipt']) {
    assert.equal(f.methods.filter((m) => m === method).length, 3)
  }
})

test('preset stops at its deployment and resumes on inclusive cursor without scanning empty windows', async (t) => {
  const f = fixture(
    t,
    [
      event('faucet', moderato.block, 0, moderato.address),
      event('claim', moderato.block + 1n, 0, moderato.address),
    ],
    moderato.address,
  )
  f.deploy = moderato.block
  assert.equal(activityWindow(42431), 10_000n)
  assert.equal(activityWindow(11155111), 1_000n)
  const recent = await loadActivity(42431, moderato.address, signer)
  assert.deepEqual(recent.items, [])
  assert.equal(f.ranges.length, 2)
  assert.equal(recent.next, head - 10_000n)
  const middle = await loadActivity(42431, moderato.address, signer, recent.next)
  assert.equal(middle.toBlock, recent.fromBlock - 1n)
  assert.equal(middle.items[0].block, moderato.block + 1n)
  const last = await loadActivity(42431, moderato.address, signer, middle.next)
  assert.equal(last.toBlock, middle.fromBlock - 1n)
  assert.equal(last.fromBlock, moderato.block)
  assert.equal(last.next, undefined)
  assert.equal(last.items[0].block, moderato.block)
  assert.equal(f.ranges.length, 6)
})

test('dense windows defer complete blocks and never drop another event in the same transaction', async (t) => {
  const rows = Array.from({ length: 15 }, (_, i) => event('buy', head - BigInt(i)))
  rows.push(event('buy', head - 15n, 0), event('sell', head - 15n, 1))
  const f = fixture(t, rows)
  const first = await loadActivity(42431, custom, signer, head)
  assert.equal(first.items.length, 15)
  assert.equal(first.next, head - 15n)
  assert.equal(f.methods.filter((m) => m === 'eth_getTransactionReceipt').length, 15)
  const last = await loadActivity(42431, custom, signer, first.next)
  assert.equal(last.next, undefined)
  assert.deepEqual(
    last.items.map((i) => i.logIndex),
    [1, 0],
  )
  assert.equal(new Set([...first.items, ...last.items].map((i) => i.hash + ':' + i.logIndex)).size, 17)
})

test('invalid addresses, out-of-bounds jumps and mismatched network or code block all log queries', async (t) => {
  const f = fixture(t, [])
  await assert.rejects(loadActivity(42431, custom, zeroAddress))
  await assert.rejects(loadActivity(42431, zeroAddress, signer))
  assert.equal(f.methods.length, 0)
  await assert.rejects(loadActivity(42431, custom, signer, head + 1n))
  await assert.rejects(loadActivity(42431, moderato.address, signer, moderato.block - 1n))
  await assert.rejects(loadActivity(42431, custom, signer, -1n))
  await assert.rejects(loadActivity(42431, custom, signer, head - 101n), /code/)
  for (const fault of ['chain', 'code']) {
    f.fault = fault
    await assert.rejects(loadActivity(42431, custom, signer), new RegExp(fault))
  }
  assert.equal(f.ranges.length, 0)
})

test('wrong emitter, signer, height or malformed log is rejected before looking up a receipt', async (t) => {
  const f = fixture(t, [event('buy', head)])
  for (const patch of [
    { address: other },
    { topics: [traded, word(1n), padHex(other)] },
    { removed: true },
    { logIndex: '0x00' },
    { blockNumber: toHex(head + 1n) },
    { blockNumber: toHex(head - 10_000n) },
    { transactionHash: '0xff' },
    { transactionIndex: '0xffffffffffffffff' },
    { data: '0x00' },
    { data: '0x' + '0'.repeat(320) },
  ] as Partial<Wire>[]) {
    f.alter = (l) => ({ ...l, ...patch })
    await assert.rejects(loadActivity(42431, custom, signer))
  }
  f.alter = (l) => l
  f.fault = 'conflict'
  await assert.rejects(loadActivity(42431, custom, signer))
  assert(!f.methods.includes('eth_getTransactionReceipt'))
  assert(!f.methods.includes('eth_getBlockByNumber'))
})

test('reorg, absent tx, reverted receipt or mismatched receipt logs never yield a partial page', async (t) => {
  const f = fixture(t, [event('claim', head)])
  for (const fault of ['reorg', 'tx-missing', 'revert', 'data']) {
    f.fault = fault
    await assert.rejects(loadActivity(42431, custom, signer), /activity/)
  }
  f.fault = ''
  assert.equal((await loadActivity(42431, custom, signer, head)).items.length, 1)
})
