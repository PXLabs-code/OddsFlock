import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestSignal } from '../../src/lib/request-signal'

test('a browser without AbortSignal.any respects both the deadline and cancellation', (t) => {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!
  Object.defineProperty(AbortSignal, 'any', { ...original, value: undefined })
  t.after(() => Object.defineProperty(AbortSignal, 'any', original))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = new AbortController()
  const second = new AbortController()
  const preview = requestSignal(first.signal, 5000)
  const refresh = requestSignal(second.signal, 5000)
  t.mock.timers.tick(4999)
  assert.equal(preview.aborted, false)
  first.abort()
  assert.equal(preview.aborted, true)
  assert.equal(requestSignal(first.signal, 1).aborted, true)
  assert.equal(refresh.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(refresh.aborted, true)
  assert.equal(second.signal.aborted, false)
})
