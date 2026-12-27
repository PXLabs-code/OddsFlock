import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { keccak256 } from 'viem'
import { atomic, readJson } from '../../scripts/v32-run/journal'
import {
  limits,
  fees,
  safeRead,
  backoff,
  checkDeadline,
  submitOnce,
  type State,
} from '../../scripts/v32-run/safety'
import { nextCall, sequence } from '../../scripts/v32-run/plan'
import { createLabFixture } from './fixture'

test('The only send is downstream of a durable intent. A lost response or incorrect hash triggers an exact-hash lookup only', async () => {
  const { frames } = await createLabFixture()
  for (const mode of ['ok', 'error', 'unrelated', 'no_receipt'] as const) {
    const state: State = { report: structuredClone(frames[0]), pending: null }
    const raw = '0x12345678'
    const hash = keccak256(raw)
    const log: string[] = []
    const run = () =>
      submitOnce(
        state,
        raw,
        async () => {
          log.push('saved')
          assert.equal(state.pending?.hash, hash)
          assert(!JSON.stringify(state).includes(raw))
        },
        async (data) => {
          log.push('sent')
          assert.equal(data, raw)
          if (mode === 'error') throw Error('timeout')
          return mode === 'unrelated' ? keccak256('0x42') : hash
        },
        async (p) => {
          assert.equal(p.hash, hash)
          assert.equal(p.kind, 'oracle')
          assert.equal(p.nonce, 0)
          assert.equal(p.inputHash, keccak256(nextCall(state.report).data))
          log.push('lookup')
          if (mode === 'no_receipt') throw Error('unconfirmed')
          return hash
        },
      )
    if (mode === 'no_receipt') await assert.rejects(run, /unconfirmed/)
    else assert.equal(await run(), hash)
    await assert.rejects(run)
    assert.deepEqual(log, ['saved', 'sent', 'lookup'])
  }
})

test('A failed journal write, a stopped run or a completed run must not reach a transport', async () => {
  const { frames, data } = await createLabFixture()
  const state: State = { report: frames[0], pending: null }
  let count = 0
  const run = () =>
    submitOnce(
      state,
      '0x90',
      async () => {
        throw Error('disk full')
      },
      async () => {
        count++
        return '0x90'
      },
      async () => {
        count++
      },
    )
  await assert.rejects(run, /disk full/)
  await assert.rejects(run)
  state.pending = null
  state.report.status = 'stopped'
  await assert.rejects(run, assert.AssertionError)
  state.report = data
  await assert.rejects(run, assert.AssertionError)
  assert.equal(count, 0)
})

test('Wallet-free journal is private and complete even after rejecting a proposed overwrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'predictx-journal-'))
  try {
    const file = join(dir, 'run.json')
    const { frames } = await createLabFixture()
    await atomic(file, frames[0])
    await atomic(file, frames[1])
    const saved = await readFile(file, 'utf8')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    for (const item of [
      'privateKey',
      'rawTx',
      'mnemonic',
      'serializedTransaction',
      'session',
      'credential',
      'bearer',
      'https://example.test/',
      '/workspace/',
    ]) {
      await assert.rejects(atomic(file, { item }), assert.AssertionError)
    }
    assert.equal(await readFile(file, 'utf8'), saved)
    assert.deepEqual(await readJson(file), frames[1])
    const link = join(dir, 'link')
    await symlink(file, link)
    await assert.rejects(readJson(link))
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

test('Fee caps bind the individual send, remaining balance, gas limit, pending nonce and sum across both senders', async () => {
  const { data } = await createLabFixture()
  const q = { estimate: 150000n, price: 2000000n, nonce: 1, balance: limits.cost, blockGas: limits.gas }
  const quoted = fees(q, 1, [])
  assert.deepEqual(quoted, { gas: 177500n, maxFeePerGas: 5000000n, maxPriorityFeePerGas: 1000000n })
  for (const diff of [
    { estimate: 0n },
    { estimate: limits.gas },
    { blockGas: 170000n },
    { price: limits.gasPrice },
    { price: 0n },
    { nonce: 2 },
    { balance: 1n },
  ]) {
    assert.throws(() => fees({ ...q, ...diff }, 1, []), assert.AssertionError)
  }
  const tooMuch = data.receipts
    .slice(0, 2)
    .map((t) => ({ ...t, gasUsed: String(limits.gas), gasPrice: String(limits.gasPrice) }))
  assert.throws(() => fees(q, 1, tooMuch), assert.AssertionError)
})

test('A price or grant cannot be submitted beyond its own safety window', async () => {
  const { frames } = await createLabFixture()
  const report = frames[0]
  const first = nextCall(report)
  const c = report.firstClose
  assert.equal(sequence.length, 21)
  checkDeadline(report, first, c - 76)
  assert.throws(() => checkDeadline(report, first, c - 75))
  for (const [kind, low, high] of [
    ['buy', report.startedAt, c - 16],
    ['settle', c + 90, c + 210],
    ['roll', c + 90, c + 224],
    ['claim', c + 90, c + 899],
  ] as const) {
    const call = { ...first, kind, round: 1 }
    checkDeadline(report, call, low)
    checkDeadline(report, call, high)
    assert.throws(() => checkDeadline(report, call, high + 1))
    if (kind === 'settle' || kind === 'claim') assert.throws(() => checkDeadline(report, call, low - 1))
  }
  assert.throws(() => checkDeadline(report, first, report.startedAt - 6))
})

test('Read backoff honours Retry-After and aborts on impossible deadlines or a mismatched invariant', async () => {
  const at = Date.UTC(2026, 0, 1)
  const error = (value: string) => ({
    cause: { status: 429, headers: new Headers({ 'Retry-After': value }) },
  })
  assert.equal(backoff(error('5'), 0, at), 10000)
  assert.equal(backoff(error(new Date(at + 22000).toUTCString()), 0, at), 22000)
  assert.equal(backoff(error('121'), 0, at), null)
  assert.equal(backoff(error('unknown'), 0, at), null)
  assert.equal(backoff(Error('transport'), 9, at), 8000)
  let n = 0
  await assert.rejects(() =>
    safeRead(
      'read only',
      async () => {
        n++
        throw error('5')
      },
      4,
      Date.now() + 5000,
    ),
  )
  await assert.rejects(
    () =>
      safeRead('mismatch', async () => {
        n++
        assert.fail()
      }),
    assert.AssertionError,
  )
  assert.equal(n, 2)
})
