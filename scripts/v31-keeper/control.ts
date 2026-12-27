import { setTimeout as wait } from 'node:timers/promises'
import { ServiceError } from '../../src/agents/protocol'
import type { Journal } from './journal'
import { check, KeeperError, jobKey, unix, type Job } from './policy'

export type Report = (event: string, fields: Record<string, unknown>) => void
const safeCodes = new Set([
  'UNSUPPORTED_DEPLOYMENT',
  'WRONG_CHAIN',
  'UNVERIFIED_DEPLOYMENT',
  'UNVERIFIED_RESPONSE',
  'REORG',
  'MARKET_NOT_FOUND',
  'NOT_READY',
  'NOT_CLOSED',
  'STALE_QUOTE',
  'UNSUPPORTED_ACCOUNT',
  'QUOTE_CHANGED',
  'GAS_REQUIRED',
  'NOT_VOIDABLE',
  'PRICE_LOCKED',
  'INVALID_PROOF',
  'SIMULATION_FAILED',
  'SIMULATION_MISMATCH',
  'RECEIPT_PENDING',
  'INVALID_CALL',
  'RECEIPT_MISMATCH',
  'EVIDENCE_CHANGED',
  'GAS_CHANGED',
  'RATE_LIMITED',
  'REQUEST_FAILED',
  'ORACLE_UNAVAILABLE',
  'STALE_BLOCK',
])
// Never serialize an upstream error: a raw-RPC exception can contain a signed
// transaction, request headers, arguments or the response body.
export function errorCode(error: unknown) {
  if (error instanceof KeeperError) return error.code
  if (error instanceof ServiceError && safeCodes.has(error.code)) return error.code
  return 'OPERATION_UNAVAILABLE'
}

export class Control {
  constructor(
    readonly journal: Journal,
    readonly deadline: number,
    readonly signal: AbortSignal,
    readonly emit: Report,
  ) {}
  guard() {
    check(!this.signal.aborted && !this.journal.stopped(), 'OPERATOR_STOP')
    check(unix() < this.deadline, 'DEADLINE')
    this.journal.guard()
  }
  alert(code: string, job?: Job) {
    this.emit('alert', { code, job: job && jobKey(job) })
    this.journal.alert(code, job)
  }
  async pause(ms: number) {
    const end = Date.now() + ms
    do {
      this.guard()
      await wait(
        Math.max(0, Math.min(15000, end - Date.now(), this.deadline * 1000 - Date.now())),
        undefined,
        { signal: this.signal },
      ).catch(() => this.guard())
    } while (Date.now() < end)
    this.guard()
  }
}
