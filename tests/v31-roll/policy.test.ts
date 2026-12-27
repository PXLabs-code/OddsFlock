import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { argumentsFor, checkContext, official, phase, plans } from '../../scripts/v31-roll/plan'
import { certificateFile, load, persist } from '../../scripts/v31-roll/files'
import { keeperFiles } from '../../scripts/v31-roll/anchor'

const utc = (iso: string) => Date.parse(iso) / 1000
const now = utc('2026-12-27T08:00:00Z')
const until = '2026-12-28T00:50:00Z'
const send = ['--execute-vibenet', '--ephemeral-faucet', '--until', until]

test('only the four approved proof-bound roll slots are reachable and their clocks are closed on either stale edge', () => {
  const hours = plans(official, 'hourly')
  const weeks = plans(official, 'weekly')
  assert.deepEqual(
    hours.map((s) => [s.source.slug, s.source.id]),
    [
      ['btc-hour-b', 21],
      ['eth-hour-b', 21],
    ],
  )
  assert.deepEqual(
    weeks.map((s) => [s.source.slug, s.source.id, s.daily?.slug, s.daily?.id]),
    [
      ['weekly', 1, 'daily', 1],
      ['weekly', 2, 'daily', 2],
    ],
  )
  for (const spec of [...hours, ...weeks]) {
    const hourly = spec.round === 'hourly'
    assert.equal(spec.nextClose, utc(hourly ? '2026-12-27T20:00:00Z' : '2027-01-04T00:00:00Z'))
    assert.equal(spec.opensAt, utc(hourly ? '2026-12-27T19:11:00Z' : '2026-12-28T00:11:00Z'))
    assert.equal(spec.expiresAt, utc(hourly ? '2026-12-27T19:44:30Z' : '2026-12-28T23:59:30Z'))
    assert.equal(phase(spec, spec.opensAt - 1, spec.opensAt), 'waiting')
    assert.equal(phase(spec, spec.opensAt, spec.opensAt - 1), 'waiting')
    assert.equal(phase(spec, spec.opensAt, spec.opensAt), 'ready')
    assert.equal(phase(spec, spec.expiresAt - 1, spec.expiresAt - 1), 'ready')
    assert.equal(phase(spec, spec.expiresAt - 1, spec.expiresAt), 'expired')
    assert.equal(phase(spec, spec.expiresAt, spec.expiresAt - 1), 'expired')
    assert.equal(keeperFiles('/tmp', spec).length, hourly ? 1 : 2)
    assert.throws(() => phase(spec, NaN, 0), /INVALID_CLOCK/)
  }
  assert.throws(() => checkContext({ ...official, factory: official.oracle }), /UNSUPPORTED_FACTORY/)
  assert.throws(() => checkContext({ ...official }), /UNSUPPORTED_FACTORY/)
})

test('read-only, reconciliation and explicitly bounded execution modes do not overlap', () => {
  assert.equal(argumentsFor([], now).execute, false)
  assert.equal(argumentsFor(['--reconcile'], now).reconcile, true)
  assert.equal(argumentsFor(['--verify', 'x.json'], now).append, false)
  assert.equal(argumentsFor(['--verify', 'x.json', '--append-pins'], now).append, true)
  assert.deepEqual(argumentsFor(send, now).rounds, ['hourly', 'weekly'])
  assert.deepEqual(argumentsFor([...send, '--round', 'weekly'], now).rounds, ['weekly'])
  for (const args of [
    ['--round', 'daily'],
    ['--round', 'hourly', '--round', 'weekly'],
    ['--append-pins'],
    ['--until', until],
    ['--ephemeral-faucet'],
    ['--execute-vibenet'],
    [...send, '--reconcile'],
    [...send, '--verify', 'x.json'],
    ['--verify', 'x', '--reconcile'],
    ['--verify', 'x', '--round', 'hourly'],
    ['--reconcile', '--append-pins'],
    [...send, '--rpc', 'https://example.invalid'],
    [...send, '--source', '0x1'],
    [...send, '--price', '123'],
    [...send, '--target', '1'],
    [...send, '--proof', '0x'],
    [...send, '--key', 'key'],
    ['--execute-vibenet', '--ephemeral-faucet', '--until', '2026-12-28T08:00:01Z'],
    ['--execute-vibenet', '--ephemeral-faucet', '--until', '2026-12-27T18:00:00Z'],
  ])
    assert.throws(() => argumentsFor(args, now))
  assert.throws(() => argumentsFor(send, utc('2026-12-27T19:44:30Z')), /OUTSIDE_WINDOW/)
})

test('public certificates are immutable after the first atomic write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roll-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = certificateFile(dir, 'hourly')
  const expected = { chain: 31337, fixture: 'test-only' }
  persist(path, expected)
  persist(path, expected)
  assert.throws(() => persist(path, { ...expected, chain: 1 }))
  assert.deepEqual(load(path), expected)
  assert.deepEqual(readdirSync(join(dir, 'reports')), ['v31-roll-hourly.json'])
})
