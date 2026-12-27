import assert from 'node:assert/strict'
import test from 'node:test'
import { pendingWindow } from '../../src/v31/keeper/window'
import type { KeeperStage } from '../../src/v31/keeper/status'

const m = (closesAt: number, state: KeeperStage) => ({ closesAt, eligibleAt: closesAt + 660, state })

test('next cutoff groups all strikes with the oldest unfinished close, ignoring table order', () => {
  const rows = [m(2400, 'open'), m(600, 'resolved'), m(1200, 'waiting'), m(1200, 'waiting')]
  assert.deepEqual(pendingWindow(Object.freeze(rows)), {
    closesAt: 1200,
    eligibleAt: 1860,
    total: 2,
    ended: 0,
    state: 'waiting',
  })
  assert.equal(rows[0].state, 'open')
})

test('price locks and voidable positions never count as finished or leak across assets', () => {
  const rows = [m(60, 'shared'), m(60, 'resolved'), m(60, 'void'), m(60, 'voidable')]
  assert.deepEqual(pendingWindow(rows), {
    closesAt: 60,
    eligibleAt: 720,
    total: 4,
    ended: 2,
    state: 'mixed',
  })
  assert.equal(pendingWindow(rows.slice(0, 3))?.state, 'shared')
  assert.equal(pendingWindow([m(60, 'eligible')])?.state, 'eligible')
  assert.equal(pendingWindow([m(60, 'open')])?.state, 'open')
})

test('a completed batch advances to the next close without using the device clock', () => {
  const rows = [m(60, 'resolved'), m(60, 'void')]
  assert.equal(pendingWindow([]), null)
  assert.equal(pendingWindow(rows), null)
  assert.equal(pendingWindow([...rows, m(120, 'open')])?.closesAt, 120)
})
