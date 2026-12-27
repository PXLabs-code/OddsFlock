import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readClient } from '../src/eth/rpc'
import { vibenet } from '../src/eth/deployment'

type Query = { id: number; method: string; params?: unknown[] }
async function body(input: RequestInfo | URL, opts?: RequestInit) {
  const req = input instanceof Request ? input : new Request(input, opts)
  assert.equal(new URL(req.url).origin, 'https://rpc.vibes.base.org')
  assert.equal(req.method, 'POST')
  assert.equal(req.credentials, 'omit')
  assert.equal(req.redirect, 'manual')
  const calls = (await req.json()) as Query[]
  assert(Array.isArray(calls) && calls.length <= 5)
  return calls
}
function respond(calls: Query[]) {
  return Response.json(
    calls
      .map(({ id, method }) => ({
        jsonrpc: '2.0',
        id,
        result: method === 'eth_chainId' ? '0x509f455' : '0x39',
      }))
      .reverse(),
  )
}
test('RPC batches are scoped to one request, order-independent and limited to reads', async (t) => {
  const batches: string[][] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const calls = await body(input, init)
    batches.push(calls.map((c) => c.method))
    return respond(calls)
  })
  const a = readClient(),
    b = readClient()
  const sample = async (c: typeof a) =>
    Promise.all([c.getChainId(), c.getBalance({ address: vibenet.address }), c.getGasPrice()])
  assert.deepEqual(await Promise.all([sample(a), sample(b)]), [
    [vibenet.chain, 57n, 57n],
    [vibenet.chain, 57n, 57n],
  ])
  assert.equal(batches.length, 2)
  for (const batch of batches)
    assert.deepEqual(batch.sort(), ['eth_chainId', 'eth_gasPrice', 'eth_getBalance'])
  // A method outside the read allowlist must be rejected before reaching the RPC.
  await assert.rejects(a.request({ method: 'eth_blockNumber' }))
  assert.equal(batches.length, 2)
})
test('read transport retries a transient 503 once and leaves an unavailable RPC offline', async (t) => {
  let count = 0
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const calls = await body(input, init)
    count++
    if (count !== 2) return new Response('Unavailable', { status: 503 })
    return respond(calls)
  })
  assert.equal(await readClient().getChainId(), vibenet.chain)
  assert.equal(count, 2)
  await assert.rejects(readClient().getChainId())
  assert.equal(count, 4)
})

test('read RPC rejects redirects carrying otherwise valid JSON', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const calls = await body(input, init)
    return new Response(await respond(calls).text(), {
      status: 307,
      headers: { 'Content-Type': 'application/json', Location: 'https://other.invalid' },
    })
  })
  await assert.rejects(readClient().getChainId())
})
