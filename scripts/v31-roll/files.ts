import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { pins, type Pin } from '../../src/v31/series/pins'
import { check } from '../v31-keeper/policy'
import { official, type Certificate } from './plan'
import { verifyCertificate } from './verify'

export const rollState = () =>
  process.env.PX_V31_ROLL_STATE ?? join(homedir(), '.local', 'state', 'predictx', 'roll-v31')
export const certificateFile = (dir: string, round: string) =>
  join(dir, 'reports', 'v31-roll-' + round + '.json')
export const pendingFile = (dir: string, slug: string) => join(dir, 'reserved', slug + '.json')
export function load<T>(path: string) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024, 'INVALID_FILE')
  return JSON.parse(readFileSync(path, 'utf8')) as T
}
function syncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
function staged(path: string, value: unknown, mode: number) {
  const temp = path + '.writing-' + randomUUID()
  const fd = openSync(temp, 'wx', mode)
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return temp
}
export function persist(path: string, value: unknown) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  check(
    realpathSync(dir) === dir && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    'UNSAFE_STATE_PATH',
  )
  if (lstatSync(path, { throwIfNoEntry: false })) {
    assert.deepEqual(load(path), value)
    return
  }
  const temp = staged(path, value, 0o600)
  try {
    linkSync(temp, path)
  } finally {
    unlinkSync(temp)
  }
  syncDir(dir)
}

export function extend(current: readonly Pin[], extra: readonly Pin[]) {
  const next = [...current]
  for (const pin of extra) {
    check(
      pin.automatic && pin.catalogue.length === 5 && pin.factory === current[0].factory,
      'UNEXPECTED_PIN',
    )
    const duplicate = next.find((p) => p.slug === pin.slug)
    if (duplicate) {
      assert.deepEqual(duplicate, pin)
      continue
    }
    check(
      !next.some(
        (p) =>
          p.address === pin.address ||
          p.transaction === pin.transaction ||
          (p.factory === pin.factory && p.batch === pin.batch) ||
          p.catalogue.some((m) =>
            pin.catalogue.some(
              (n) => m.asset === n.asset && m.targetE8 === n.targetE8 && m.closesAt === n.closesAt,
            ),
          ),
      ),
      'PIN_CONFLICT',
    )
    next.push(pin)
  }
  return next
}

let accepted: readonly Pin[] = pins
// This is the only function permitted to update the repository. There is no
// destination argument, and every new pin is reconstructed from chain data.
export async function appendPins(candidate: Certificate, beforeWrite?: () => void) {
  const verified = await verifyCertificate(official, candidate)
  beforeWrite?.()
  const extra = verified.records.map((r) => r.pin)
  const path = resolve('src/v31/series/published.json')
  check(realpathSync(path) === path && lstatSync(path).isFile(), 'UNSAFE_REGISTRY')
  const lock = path + '.roll-lock'
  const fd = openSync(lock, 'wx', 0o600)
  try {
    const current = load<Pin[]>(path)
    assert.deepEqual(current, accepted)
    const next = extend(current, extra)
    if (next.length === current.length) return 0
    const temp = staged(path, next, lstatSync(path).mode & 0o777)
    assert.deepEqual(load(path), current)
    renameSync(temp, path)
    syncDir(dirname(path))
    accepted = next
    return next.length - current.length
  } finally {
    closeSync(fd)
    unlinkSync(lock)
  }
}
