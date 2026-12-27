import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pins } from '../../src/v31/series/pins'
import type { VerifiedRoll, VerifiedSnapshot } from '../../src/v31/verified'
import { check } from '../v31-keeper/policy'
import { errorCode, type Report } from '../v31-keeper/control'
import { load } from '../v31-roll/files'
import type { Certificate } from '../v31-roll/plan'
import { project, hourly, weekly, type Receipt } from './project'
import { keeperReceipts, reviewedReceipt, rollReceipts } from './verify'

export function parseArgs(argv: readonly string[]) {
  const keeper: string[] = [],
    roll: string[] = [],
    review: string[] = []
  const flags = new Set<string>()
  let expected: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (['--keeper', '--roll', '--review', '--expected'].includes(arg)) {
      const value = argv[++i]
      check(value && !value.startsWith('-') && value.length <= 2048, 'INVALID_ARGUMENT')
      if (arg === '--expected') {
        check(expected === undefined && (value === '112' || value === '122'), 'INDEX_EXPECTED_COUNT')
        expected = Number(value)
      } else (arg === '--keeper' ? keeper : arg === '--roll' ? roll : review).push(value)
    } else {
      check(
        ['--write', '--check', '--empty', '--require-complete', '--json'].includes(arg) &&
          !flags.has(arg),
        'INVALID_ARGUMENT',
      )
      flags.add(arg)
    }
  }
  const empty = flags.has('--empty'),
    write = flags.has('--write'),
    verify = flags.has('--check')
  const complete = flags.has('--require-complete')
  check(
    !(write && verify) &&
      (empty
        ? !keeper.length && !review.length && !roll.length && !complete
        : keeper.length + review.length > 0),
    'INDEX_INPUT_REQUIRED',
  )
  check(expected !== 112 || !roll.length, 'INDEX_BASE_ONLY')
  return { keeper, roll, review, expected, empty, write, verify, complete, json: flags.has('--json') }
}
function reports(paths: readonly string[], limit: number) {
  const files = new Set<string>()
  for (const path of paths) {
    const stat = lstatSync(path)
    const candidates = stat.isDirectory()
      ? readdirSync(path)
          .filter((p) => p.endsWith('.json') && !p.startsWith('.'))
          .map((p) => join(path, p))
      : [path]
    check(candidates.length > 0 && candidates.length <= limit, 'INDEX_REPORT_COUNT')
    for (const file of candidates) {
      const s = lstatSync(file)
      check(s.isFile() && s.size > 0 && s.size <= 128 * 1024, 'INVALID_REPORT')
      files.add(realpathSync(file))
    }
  }
  check(files.size <= limit, 'INDEX_REPORT_COUNT')
  return [...files].sort()
}

export function dedupe(receipts: readonly Receipt[]) {
  const exact = new Map<string, Receipt>()
  for (const item of receipts) {
    const id = item.series + '#' + item.marketId
    const prior = exact.get(id)
    if (prior) assert.deepEqual(item, prior)
    else exact.set(id, item)
  }
  return [...exact.values()]
}

async function verified<T>(op: () => Promise<T>, emit: Report) {
  for (let index = 0; ; index++)
    try {
      return await op()
    } catch (error) {
      const code = errorCode(error)
      if (
        index >= 2 ||
        error instanceof assert.AssertionError ||
        ![
          'REORG',
          'RECEIPT_PENDING',
          'STALE_BLOCK',
          'OPERATION_UNAVAILABLE',
          'INDEX_BLOCK_MISMATCH',
        ].includes(code)
      )
        throw error
      emit('read_retry', { code, attempt: index + 2 })
      await delay((index + 1) * 2000)
    }
}

export async function build(args: ReturnType<typeof parseArgs>, emit: Report) {
  const rows: Receipt[] = []
  const rolls: VerifiedRoll[] = []
  const files = reports(args.keeper, 160)
  for (const [index, path] of files.entries()) {
    const verifiedRows = await verified(() => keeperReceipts(path), emit)
    rows.push(...verifiedRows)
    emit('settlement_report_verified', {
      index: index + 1,
      files: files.length,
      receipts: verifiedRows.length,
    })
  }
  for (const path of args.review) {
    const stat = lstatSync(path)
    check(stat.isFile() && stat.size > 0 && stat.size <= 8 * 1024 * 1024, 'INDEX_INVALID_HISTORY')
    const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
    check(lines.length <= 256, 'INDEX_INVALID_HISTORY')
    for (const line of lines) {
      const result = await verified(() => reviewedReceipt(JSON.parse(line)), emit)
      if (result) rows.push(result)
    }
  }
  const receipts = dedupe(rows)
  for (const file of reports(args.roll, 2)) {
    const records = await verified(() => rollReceipts(load<Certificate>(file), receipts), emit)
    rolls.push(...records)
    emit('roll_report_verified', { series: records.map((p) => p.slug) })
  }
  // A base snapshot remains independently reproducible even after new
  // contracts have been pinned. The full release still needs every proof.
  if (!args.empty && args.expected !== 112)
    for (const slug of [...hourly, ...weekly]) {
      if (pins.some((p) => p.slug === slug))
        check(
          rolls.some((r) => r.slug === slug),
          'INDEX_MISSING_ROLL_REPORT',
        )
    }
  const data = project(receipts, rolls)
  if (args.expected !== undefined) check(data.totals.expected === args.expected, 'INDEX_EXPECTED_COUNT')
  if (args.complete) requireComplete(data)
  return data
}

export function requireComplete(data: VerifiedSnapshot) {
  const { expected, confirmed, first, shared, voided, failed, unobserved } = data.totals
  const expanded = expected === 122
  check(
    (expected === 112 || expanded) &&
      confirmed === expected &&
      !voided &&
      !failed &&
      !unobserved &&
      first === (expanded ? 34 : 32) &&
      shared === (expanded ? 88 : 80),
    'INDEX_INCOMPLETE',
  )
  if (expanded)
    check(
      data.rolls.length === 4 &&
        [...hourly, ...weekly].every((slug) => data.rolls.some((r) => r.slug === slug)),
      'INDEX_MISSING_ROLL_REPORT',
    )
}

export function assertAdvance(previous: VerifiedSnapshot, next: VerifiedSnapshot) {
  check(
    previous.format === next.format &&
      previous.chainId === next.chainId &&
      (previous.asOf ?? 0) <= (next.asOf ?? 0),
    'INDEX_REGRESSION',
  )
  for (const old of previous.series) {
    const current = next.series.find((s) => s.slug === old.slug)
    check(current && current.contract === old.contract, 'INDEX_REGRESSION')
    for (const row of old.markets)
      if (row.status !== 'unobserved') {
        assert.deepEqual(
          current.markets.find((m) => m.marketId === row.marketId),
          row,
        )
      }
  }
  for (const r of previous.rolls)
    assert.deepEqual(
      next.rolls.find((m) => m.slug === r.slug),
      r,
    )
}
const output = resolve('src/v31/verified/snapshot.json')
export const encode = (s: VerifiedSnapshot) => JSON.stringify(s) + '\n'
export function save(args: ReturnType<typeof parseArgs>, data: VerifiedSnapshot) {
  if (args.verify) {
    check(readFileSync(output, 'utf8') === encode(data), 'INDEX_DIFFERENT')
    return
  }
  if (!args.write) return
  check(lstatSync(output).isFile() && realpathSync(output) === output, 'INDEX_UNSAFE_FILE')
  const lock = output + '.lock'
  const held = openSync(lock, 'wx', 0o600)
  try {
    const prior = load<VerifiedSnapshot>(output)
    assertAdvance(prior, data)
    const temp = output + '.tmp-' + randomUUID()
    const fd = openSync(temp, 'wx', 0o644)
    try {
      writeFileSync(fd, encode(data))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    assert.deepEqual(load(output), prior)
    renameSync(temp, output)
    const dir = openSync(dirname(output), 'r')
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  } finally {
    closeSync(held)
    unlinkSync(lock)
  }
}
