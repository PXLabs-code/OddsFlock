import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { parseTarget, runSimulation } from '../scripts/testnet-readonly.ts'
import { mode, runVibenet } from '../scripts/testnet-vibenet.ts'

// All network traffic in this suite is mocked. No credentials, faucet requests or transactions.
function fakeRpc(t: TestContext, replies: Record<string, unknown>) {
  const methods: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init)
    const { id, method } = await request.json()
    methods.push(method)
    assert.equal(request.method, 'POST')
    assert.equal(request.redirect, 'error')
    assert(Object.hasOwn(replies, method), 'Unexpected method ' + String(method))
    return Response.json({ jsonrpc: '2.0', id, result: replies[method] })
  })
  return methods
}

test('read-only CLI accepts only known Sepolia networks and positive decimal block numbers', () => {
  assert.equal(parseTarget([]).chainId, 84532)
  assert.deepEqual(parseTarget(['sepolia', '12418693']), {
    chainId: 11155111,
    endpoint: 'https://ethereum-sepolia-rpc.publicnode.com',
    blockTag: '0x' + (12418693).toString(16),
  })
  for (const args of [
    ['1'],
    ['mainnet'],
    ['__proto__'],
    ['https://example.org'],
    ['sepolia', '0'],
    ['base-sepolia', '-23'],
    ['sepolia', 'latest'],
    ['sepolia', '1', 'other'],
  ]) {
    assert.throws(() => parseTarget(args), /Usage/)
  }
})

test('read-only simulation stops at wrong chain or bytecode mismatch', async (t) => {
  const replies: Record<string, unknown> = { eth_chainId: '0x1' }
  const calls = fakeRpc(t, replies)
  await assert.rejects(runSimulation([]), /Unexpected chain ID/)
  assert.deepEqual(calls, ['eth_chainId'])
  calls.length = 0
  Object.assign(replies, {
    eth_chainId: '0x14a34',
    eth_getBlockByNumber: { number: '0x1', timestamp: '0x123' },
    eth_estimateGas: '0x1abcdef',
    eth_call: '0x00',
  })
  await assert.rejects(runSimulation([]), /Runtime hash mismatch/)
  assert.deepEqual(calls, ['eth_chainId', 'eth_getBlockByNumber', 'eth_estimateGas', 'eth_call'])
})

test('Vibenet never writes implicitly and rejects any extra parameters or unsafe targets', async (t) => {
  const calls = fakeRpc(t, {})
  const flag = '--confirm-vibenet-experiment'
  for (const args of [
    [],
    ['--verify'],
    ['--verify', '0xdead'],
    [flag, '--rpc=https://example.org'],
    [flag, flag],
    ['--deploy'],
  ]) {
    await assert.rejects(runVibenet(args), /explicit Vibenet/)
  }
  assert.deepEqual(calls, [])
  const hash = '0x' + '42'.repeat(32)
  assert.deepEqual(mode(['--verify', hash]), { write: false, hash })
  assert.deepEqual(mode([flag]), { write: true })
})

test('Vibenet verification refuses a wrong chain before reading a receipt', async (t) => {
  const calls = fakeRpc(t, { eth_chainId: '0x1' })
  await assert.rejects(runVibenet(['--verify', '0x' + '11'.repeat(32)]), /84538453/)
  assert.deepEqual(calls, ['eth_chainId'])
})

test('Tempo release verification cannot switch RPC, override the deployment or run on a different network', async (t) => {
  const { verifyTempo } = await import('../scripts/testnet-verify-tempo.ts')
  const calls = fakeRpc(t, { eth_chainId: '0x1' })
  await assert.rejects(verifyTempo(['--rpc=https://example.org']), /No overrides/)
  assert.deepEqual(calls, [])
  await assert.rejects(verifyTempo(), /Unexpected chain ID/)
  assert.deepEqual(calls, ['eth_chainId'])
})
