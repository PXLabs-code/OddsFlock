// Offline tests only. No credentials, accounts, RPC, faucet or deployment code are invoked.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Hex } from 'viem'
import { runLaunchStep, type LaunchReceipt, type RecoveryNotice } from '../scripts/launch-v3'

const actions = [
  'deployOracle',
  'deployMarkets',
  'faucet',
  'buy',
  'sell',
  'settle',
  'settleShared',
  'claim',
] as const
const entry = (i: number): LaunchReceipt => ({
  action: actions[i],
  hash: ('0x' + String(i + 1).padStart(64, '0')) as Hex,
  block: String(50 + i * 2),
  gasUsed: '100000',
})
const signedData = '0x1234' as const
const otherHash = entry(0).hash
type Faults = {
  preflight?: boolean
  submission?: 'lost' | 'mismatch'
  receipt?: 'timeout' | 'different' | 'earlier'
  storage?: boolean
  stop?: RecoveryNotice['command']
}
function simulation(index: number, faults: Faults = {}) {
  const before = Array.from({ length: index }, (_, i) => entry(i))
  const records = [...before]
  const row = entry(index)
  const attempts = { preflight: 0, send: 0, confirm: 0, save: 0 }
  const notices: RecoveryNotice[] = []
  const lookups: Hex[] = []
  const snapshots: LaunchReceipt[][] = []
  const start = () =>
    runLaunchStep(row.action, records, {
      prepare: async (nonce) => {
        if (++attempts.preflight === 1 && faults.preflight) throw new Error('RPC unavailable')
        assert.equal(nonce, index)
        return {
          expected: row.hash,
          data: signedData,
          send: async () => {
            attempts.send++
            if (faults.submission === 'lost') throw new Error('internal diagnostic, never displayed')
            return faults.submission === 'mismatch' ? otherHash : row.hash
          },
        }
      },
      confirm: async (hash, data, nonce) => {
        lookups.push(hash)
        assert.equal(data, signedData)
        assert.equal(nonce, index)
        if (++attempts.confirm === 1) {
          if (faults.receipt === 'timeout') throw new Error('No receipt yet')
          if (faults.receipt === 'different') return { ...row, hash: otherHash }
          if (faults.receipt === 'earlier') return { ...row, block: entry(index - 1).block }
        }
        return row
      },
      persist: async (all) => {
        snapshots.push([...all])
        if (++attempts.save === 1 && faults.storage) throw new Error('Temporary disk failure')
      },
      pause: async (notice) => {
        notices.push(notice)
        if (notices.length > 6) throw new Error('Too many recovery attempts')
        if (notice.command === faults.stop) throw new Error('Operator stopped')
      },
    })
  return { start, row, records, before, attempts, notices, lookups, snapshots }
}

test('The standard five- and eight-receipt records retain order, shape and one submission per step', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No network allowed')
  })
  for (let i = 0; i < actions.length; i++) {
    const s = simulation(i)
    assert.deepEqual(await s.start(), s.row)
    assert.deepEqual(s.records, [...s.before, entry(i)])
    assert.deepEqual(s.snapshots, [s.records])
    assert.deepEqual(s.attempts, { preflight: 1, send: 1, confirm: 1, save: 1 })
    assert.deepEqual(s.notices, [])
    await assert.rejects(s.start())
    assert.equal(s.attempts.send, 1)
  }
  assert.equal(network.mock.callCount(), 0)
})

test('Only a failed preflight may rebuild an unsent action', async () => {
  const s = simulation(5, { preflight: true })
  await s.start()
  assert.deepEqual(s.attempts, { preflight: 2, send: 1, confirm: 1, save: 1 })
  assert.deepEqual(
    s.notices.map((n) => n.command),
    ['retry'],
  )
  assert.equal(s.notices[0].expected, undefined)
})

test('Lost submit responses and receipt timeouts cannot send again, even with a mismatching RPC hash', async () => {
  for (const submission of ['lost', 'mismatch'] as const) {
    for (const receipt of ['timeout', 'different', 'earlier'] as const) {
      const s = simulation(5, { submission, receipt })
      await s.start()
      assert.deepEqual(s.attempts, { preflight: 1, send: 1, confirm: 2, save: 1 })
      assert.deepEqual(s.lookups, [s.row.hash, s.row.hash])
      assert.deepEqual(
        s.notices.map((n) => n.command),
        ['check', 'check', 'resume'],
      )
      assert(s.notices.every((n) => n.expected === s.row.hash))
      assert(!JSON.stringify(s.notices).includes('internal diagnostic'))
      assert.deepEqual(s.records, [...s.before, s.row])
    }
  }
})

test('A manifest write failure only retries persistence, with the exact confirmed receipt', async () => {
  const s = simulation(6, { storage: true })
  await s.start()
  assert.deepEqual(s.attempts, { preflight: 1, send: 1, confirm: 1, save: 2 })
  assert.deepEqual(
    s.notices.map((n) => n.command),
    ['save', 'resume'],
  )
  assert.deepEqual(s.snapshots, [s.records, s.records])
  assert.equal(s.records.length, 7)
})

test('Aborting a pending check cannot append a receipt, sign or broadcast a replacement', async () => {
  const s = simulation(7, { receipt: 'timeout', stop: 'check' })
  await assert.rejects(s.start(), /Operator stopped/)
  assert.deepEqual(s.records, s.before)
  assert.deepEqual(s.attempts, { preflight: 1, send: 1, confirm: 1, save: 0 })
  assert.deepEqual(s.lookups, [s.row.hash])
  const complete = simulation(7, { receipt: 'timeout' })
  await complete.start()
  assert.deepEqual(
    complete.notices.map((n) => n.command),
    ['check'],
  )
  assert.equal(complete.records.length, 8)
})

test('A read-only check cannot silently authorize the next step', async () => {
  const s = simulation(5, { receipt: 'timeout', stop: 'resume' })
  await assert.rejects(s.start(), /Operator stopped/)
  assert.deepEqual(
    s.notices.map((n) => n.command),
    ['check', 'resume'],
  )
  assert.deepEqual(s.records, [...s.before, s.row])
  assert.equal(s.attempts.send, 1)
})
