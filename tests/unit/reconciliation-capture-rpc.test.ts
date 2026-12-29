import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Archive } from '../../scripts/reconciliation/archive'
import { Reader, SourceFailure, type Call } from '../../scripts/reconciliation/public-read'

const host = 'polygon.drpc.org'
const chain: Call = ['eth_chainId', []]
const response = (raw: string) => new Response(raw, { headers: { 'Content-Type': 'application/json' } })

test('RPC ordinals bind repeated reads to distinct response evidence and retain the default id', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const ids: number[] = []
  const reader = new Reader(db, {
    budget: 3,
    minDelayMs: 0,
    fetcher: async (_, init) => {
      const { id } = JSON.parse(String(init?.body))
      ids.push(id)
      return Response.json({ id, jsonrpc: '2.0', result: '0x89' })
    },
  })
  for (const bad of [0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(reader.rpc(host, chain, 'B', undefined, bad), /INVALID_INTEGER/)
  assert.equal(reader.remaining, 3)
  const first = await reader.rpc(host, chain)
  const second = await reader.rpc(host, chain, 'B', undefined, 2)
  const last = await reader.rpc(host, chain, 'B', undefined, Number.MAX_SAFE_INTEGER)
  assert.deepEqual(ids, [1, 2, Number.MAX_SAFE_INTEGER])
  assert.equal(new Set([first.ref, second.ref, last.ref]).size, 3)
  assert.deepEqual(await reader.rpc(host, chain, 'B', second.ref, 2), second)
  await assert.rejects(
    reader.rpc(host, chain, 'B', first.ref, 2),
    (e) => e instanceof SourceFailure && e.message === 'RPC_CHECKPOINT' && e.ref === first.ref,
  )
  assert.equal(reader.remaining, 0)
})

test('malformed RPC responses preserve the original artifact and safe failure code through replay', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  for (const [code, raw] of [
    ['INVALID_JSON', '{"PRIVATE_TEST_TEXT"'],
    ['OBJECT_REQUIRED', '[]'],
    ['DUPLICATE_JSON_KEY', '{"jsonrpc":"2.0","id":7,"id":7,"result":"0x89"}'],
    ['RPC_PROTOCOL', '{"jsonrpc":"2.0","id":"7","result":"0x89"}'],
    ['RPC_PROTOCOL', '{"jsonrpc":"2.0","id":6,"result":"0x89"}'],
    ['RPC_PROTOCOL', '{"jsonrpc":2.0,"id":7,"result":"0x89"}'],
    ['RPC_PROTOCOL', '{"jsonrpc":"2.0","id":7,"result":"0x89","error":null}'],
    ['RPC_RANGE', '{"jsonrpc":"2.0","id":7,"error":{"code":-32005}}'],
    ['RPC_ERROR', '{"jsonrpc":"2.0","id":7,"error":{"code":-1,"message":"PRIVATE_TEST_TEXT"}}'],
    ['MISSING_HISTORY', '{"jsonrpc":"2.0","id":7,"result":null}'],
  ]) {
    let requests = 0
    const reader = new Reader(db, {
      budget: 1,
      fetcher: async () => {
        requests++
        return response(raw)
      },
    })
    let ref: string | undefined
    const check = (error: unknown) => {
      assert.ok(error instanceof SourceFailure)
      assert.equal(error.message, code)
      assert.equal(error.retryAfter, 0)
      assert.ok(error.ref)
      assert.equal(db.body(error.ref), raw)
      assert.ok(!String(error).includes('PRIVATE_TEST_TEXT'))
      if (ref) assert.equal(error.ref, ref)
      ref = error.ref
      return true
    }
    await assert.rejects(reader.rpc(host, chain, 'B', undefined, 7), check)
    await assert.rejects(reader.rpc(host, chain, 'B', ref, 7), check)
    assert.equal(requests, 1)
  }
})
