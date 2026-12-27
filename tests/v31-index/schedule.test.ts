import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { HttpRequestError } from 'viem'
import { ServiceError } from '../../src/agents/protocol'
import { readGroups, throttleMs } from '../../scripts/v31-index/build'
import { KeeperError } from '../../scripts/v31-keeper/policy'

const limit = (retryAfter?: string, status = 429) =>
  new Error('wrapper', {
    cause: new HttpRequestError({
      url: 'https://rpc.invalid',
      status,
      headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}),
    }),
  })
const silent = () => {}

test('34 reports yield 122 ordered rows with at most two concurrent groups', async () => {
  const sizes = Array.from({ length: 34 }, (_, i) => (i < 22 ? 5 : 1))
  let busy = 0,
    peak = 0
  const events: number[] = []
  const output = await readGroups(
    sizes,
    async (size) => {
      busy++
      peak = Math.max(peak, busy)
      await nextTurn()
      busy--
      return Array.from({ length: size }, (_, i) => i + 1)
    },
    silent,
    (_, index) => events.push(index),
  )
  assert.equal(peak, 2)
  assert.equal(busy, 0)
  assert.equal(output.flat().length, 122)
  assert.deepEqual(
    output.map((a) => a.length),
    sizes,
  )
  assert.deepEqual(
    events,
    sizes.map((_, i) => i),
  )
})

test('nested rate limits support HTTP dates, seconds, RPC overload and a safe fallback', () => {
  const now = Date.UTC(2026, 11, 27, 12, 0)
  assert.equal(throttleMs(limit('43')), 43000)
  assert.equal(throttleMs(limit(new Date(now + 36000).toUTCString(), 503), now), 36000)
  assert.equal(throttleMs(limit('unknown')), 10000)
  assert.equal(throttleMs(new ServiceError('RATE_LIMITED', 'quiet', 429, 22)), 22000)
  assert.equal(throttleMs({ cause: { code: -32005 } }), 10000)
  assert.equal(throttleMs({ code: -32007 }), 10000)
  assert.equal(throttleMs({ code: 429 }), 10000)
  assert.equal(throttleMs(limit('60', 403)), undefined)
  assert.equal(throttleMs(new KeeperError('REORG')), undefined)
})

test('a rate limit stops the sibling before more reads, drains it, waits and stays serial', async () => {
  const calls: number[] = []
  const pauses: number[] = []
  const log: object[] = []
  let busy = 0,
    cooled = false,
    cancelled = false
  const result = await readGroups(
    [1, 2, 3, 4],
    async (n, signal) => {
      calls.push(n)
      busy++
      if (cooled) assert.equal(busy, 1)
      try {
        if (!cooled && n === 1) throw limit('37')
        await nextTurn()
        if (signal.aborted) cancelled = true
        signal.throwIfAborted()
        return n
      } finally {
        busy--
      }
    },
    (event, fields) => log.push({ event, ...fields }),
    undefined,
    async (ms) => {
      assert.equal(busy, 0)
      pauses.push(ms)
      cooled = true
    },
  )
  assert(cancelled)
  assert.deepEqual(calls, [1, 2, 1, 2, 3, 4])
  assert.deepEqual(result, [1, 2, 3, 4])
  assert.deepEqual(pauses, [37000])
  assert.deepEqual(log, [
    { event: 'read_cooldown', code: 'RATE_LIMITED', seconds: 37, parallel: 1 },
    { event: 'read_retry', code: 'RATE_LIMITED', attempt: 2, index: 1 },
  ])
})

test('two simultaneous limits honor the longer wait and never shorten long Retry-After', async () => {
  const waits: number[] = []
  const result = await readGroups(
    [15, 23],
    async (n) => {
      if (!waits.length) throw limit(String(n))
      return n
    },
    silent,
    undefined,
    async (ms) => {
      waits.push(ms)
    },
  )
  assert.deepEqual(result, [15, 23])
  assert.deepEqual(waits, [23000])
  await assert.rejects(
    readGroups(
      [1],
      async () => {
        throw limit('7200')
      },
      silent,
      undefined,
      async () => assert.fail('must exit without an early retry'),
    ),
    /INDEX_COOLDOWN_REQUIRED/,
  )
})

test('only interrupted or temporarily unavailable groups restart. Completed siblings are preserved', async () => {
  const attempts = [0, 0, 0]
  const waits: number[] = []
  const finish: number[] = []
  const result = await readGroups(
    [0, 1, 2],
    async (n) => {
      attempts[n]++
      if (n === 0 && attempts[n] === 1) throw new KeeperError('STALE_BLOCK')
      if (n === 0 && attempts[n] === 2) throw new KeeperError('REORG')
      return n
    },
    silent,
    (_, index) => finish.push(index),
    async (ms) => {
      waits.push(ms)
    },
  )
  assert.deepEqual(attempts, [3, 1, 1])
  assert.deepEqual(waits, [2000, 4000])
  assert.deepEqual(result, [0, 1, 2])
  assert.deepEqual(finish, result)
})

test('receipt or proof mismatches abort the run. Transient attempts are bounded and never yield partial data', async () => {
  for (const failure of [
    new KeeperError('INVALID_PROOF'),
    new KeeperError('RECEIPT_MISMATCH'),
    new SyntaxError('bad json'),
    new assert.AssertionError({ message: 'changed report' }),
    new KeeperError('REORG'),
  ]) {
    let attempts = 0,
      next = false
    await assert.rejects(
      readGroups(
        [1, 2, 3],
        async (n) => {
          if (n === 3) next = true
          if (n !== 1) return n
          attempts++
          throw failure
        },
        silent,
        undefined,
        async () => {},
      ),
      (e) => e === failure,
    )
    const transient = failure.message === 'REORG'
    assert.equal(attempts, transient ? 3 : 1)
    if (!transient) assert.equal(next, false)
  }
})
