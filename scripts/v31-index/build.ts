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

// Interpret rate limits propagated by the existing viem transport. Wrappers
// may place the HTTP response several causes below a contract-read error.
// Never copy RPC bodies, headers, endpoint data or exception text to logs.
export function throttleMs(error: unknown, now = Date.now()): number | undefined {
  let limited = false
  let ms = 0
  let current = error
  for (let depth = 0; depth < 12 && current && typeof current === 'object'; depth++) {
    const cause = current as {
      cause?: unknown
      status?: number
      code?: number | string
      headers?: Headers
      retryAfterSeconds?: number
    }
    if (cause.status === 429 || [429, -32005, -32007, 'RATE_LIMITED'].includes(cause.code ?? ''))
      limited = true
    const header = cause.headers instanceof Headers ? cause.headers.get('Retry-After')?.trim() : undefined
    const seconds = cause.retryAfterSeconds
    if ((limited || cause.status === 503) && typeof seconds === 'number' && seconds >= 0) {
      limited = true
      ms = Math.max(ms, seconds * 1000)
    }
    if ((limited || cause.status === 503) && header) {
      limited = true
      if (/^\d+$/.test(header)) ms = Math.max(ms, Number(header) * 1000)
      else {
        const date = Date.parse(header)
        if (Number.isFinite(date)) ms = Math.max(ms, date - now)
      }
    }
    current = cause.cause
  }
  if (limited) return Math.max(10000, Math.ceil(ms))
}
const transient = new Set([
  'REORG',
  'RECEIPT_PENDING',
  'STALE_BLOCK',
  'OPERATION_UNAVAILABLE',
  'INDEX_BLOCK_MISMATCH',
])
function retryPolicy(error: unknown) {
  if (error instanceof assert.AssertionError || error instanceof SyntaxError) return
  const ms = throttleMs(error)
  const code = ms === undefined ? errorCode(error) : 'RATE_LIMITED'
  if (ms !== undefined || transient.has(code)) return { code, ms }
}

// Two groups at most. Settle the entire pair before retrying. On throttling,
// tell the other reader to stop at the next RPC boundary, keep completed
// work, and perform all remaining attempts one group at a time.
export async function readGroups<I, O>(
  inputs: readonly I[],
  read: (input: I, signal: AbortSignal) => Promise<O>,
  emit: Report,
  onVerified?: (output: O, index: number) => void,
  pause: (ms: number) => Promise<void> = (ms) => delay(ms),
): Promise<O[]> {
  const queue = inputs.map((input, index) => ({ input, index, attempts: 0 }))
  const results = new Map<number, O>()
  let width = 2,
    progress = 0
  while (queue.length) {
    const group = queue.splice(0, width)
    const controller = new AbortController()
    const interrupted = new Error('INDEX_READ_INTERRUPTED')
    const settled = await Promise.allSettled(
      group.map(async (job) => {
        try {
          return await read(job.input, controller.signal)
        } catch (error) {
          const policy = retryPolicy(error)
          if (!policy || policy.ms !== undefined) controller.abort(interrupted)
          throw error
        }
      }),
    )
    const retry: typeof queue = []
    let wait = 0
    for (const [i, result] of settled.entries()) {
      const job = group[i]
      if (result.status === 'fulfilled') {
        results.set(job.index, result.value)
        continue
      }
      const error: unknown = result.reason
      retry.push(job)
      if (error === interrupted) continue
      const policy = retryPolicy(error)
      if (!policy) throw error
      const { ms, code } = policy
      if (ms !== undefined) {
        width = 1
        emit('read_cooldown', { code, seconds: Math.ceil(ms / 1000), parallel: width })
        // A long cooldown requires an operator to resume later. Never shorten
        // Retry-After or pass an oversized value to a Node timer.
        check(ms <= 300000, 'INDEX_COOLDOWN_REQUIRED')
      }
      if (++job.attempts >= 3) throw error
      emit('read_retry', { code, attempt: job.attempts + 1, index: job.index + 1 })
      wait = Math.max(wait, ms ?? 2000 * job.attempts)
    }
    // Report completions in input order even when a sibling finished first.
    while (results.has(progress)) {
      onVerified?.(results.get(progress)!, progress)
      progress++
    }
    queue.unshift(...retry)
    if (wait) await pause(wait)
  }
  check(progress === inputs.length, 'INDEX_INCOMPLETE')
  return inputs.map((_, i) => results.get(i)!)
}

async function verified<T>(op: () => Promise<T>, emit: Report) {
  return (await readGroups([op], (run) => run(), emit))[0]
}

export async function build(args: ReturnType<typeof parseArgs>, emit: Report) {
  const rows: Receipt[] = []
  const rolls: VerifiedRoll[] = []
  const files = reports(args.keeper, 160)
  const groups = await readGroups(
    files,
    (path, signal) => keeperReceipts(path, undefined, signal),
    emit,
    (verifiedRows, index) =>
      emit('settlement_report_verified', {
        index: index + 1,
        files: files.length,
        receipts: verifiedRows.length,
      }),
  )
  rows.push(...groups.flat())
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
  checkAcceptance(args, data)
  return data
}

function checkAcceptance(args: ReturnType<typeof parseArgs>, data: VerifiedSnapshot) {
  if (args.expected !== undefined) check(data.totals.expected === args.expected, 'INDEX_EXPECTED_COUNT')
  if (args.complete) requireComplete(data)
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
  checkAcceptance(args, data)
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
      try {
        writeFileSync(fd, encode(data))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      assert.deepEqual(load(output), prior)
      renameSync(temp, output)
    } catch (error) {
      unlinkSync(temp)
      throw error
    }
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
