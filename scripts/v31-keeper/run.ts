import type { Address } from 'viem'
import { ServiceError } from '../../src/agents/protocol'
import { createAccount } from './account'
import { errorCode, type Control, type Report } from './control'
import { checkPrior, executeJob, inventory, reconcile, type LocalChain } from './engine'
import { check, checkTargets, KeeperError, maxTotal, unix, type Target } from './policy'
import { writeReports } from './report'

type Options = {
  targets: readonly Target[]
  ephemeral: boolean
  allowVoid: boolean
  once: boolean
  reconcile: boolean
}
type Local = LocalChain & { localFund: (address: Address) => Promise<void> }
type Snapshot = Awaited<ReturnType<typeof inventory>>
const fatal = new Set([
  'LEASE_LOST',
  'OPERATOR_STOP',
  'DEADLINE',
  'KEEPER_ACTIVE',
  'UNSAFE_SIGNER',
  'UNAPPROVED_TARGET',
  'UNSUPPORTED_DEPLOYMENT',
  'WRONG_CHAIN',
  'UNVERIFIED_DEPLOYMENT',
  'ENVELOPE_MISMATCH',
  'UNEXPECTED_CALL',
  'FAUCET_ALREADY_RESERVED',
  'NONEMPTY_DISPOSABLE_ACCOUNT',
  'BUDGET_EXCEEDED',
  'FEE_CAP',
  'NONCE_CHANGED',
  'PENDING_OUTSIDE_SCOPE',
  'RECEIPT_MISMATCH',
  'LOCK_MISMATCH',
  'ORACLE_FORK',
  'INVALID_RECEIPT_COST',
  'JOURNAL_CONFLICT',
  'DUPLICATE_ATTEMPT',
  'REPORT_CONFLICT',
  'PRIOR_UNRESOLVED',
  'ACTION_NOT_ALLOWED',
  'REVERTED',
])

export async function readOnly(targets: readonly Target[], emit: Report) {
  checkTargets(targets)
  let first = 0,
    shared = 0,
    estimate = 0n,
    reserve = 0n,
    feeCapExceeded = false
  for (const target of targets) {
    const snapshot = await inventory(target)
    emit('inventory', snapshot)
    const e = snapshot.estimate
    first += e.first
    shared += e.shared
    estimate += BigInt(e.estimateWei)
    reserve += BigInt(e.projectedReserveWei)
    feeCapExceeded ||= e.feeCapExceeded
  }
  emit('projection', {
    first,
    shared,
    estimateWei: String(estimate),
    projectedReserveWei: String(reserve),
    accountLimitWei: String(maxTotal),
    exceedsBudget: reserve > maxTotal,
    feeCapExceeded,
  })
}

function observe(target: Target, snapshot: Snapshot, ctl: Control) {
  for (const row of snapshot.markets) checkPrior({ target, id: row.marketId }, row, ctl)
  const changes = ctl.journal.observe(target, snapshot.block, snapshot.markets)
  if (changes.length) ctl.emit('state_changes', { series: target.slug, block: snapshot.block, changes })
  writeReports(target, snapshot, ctl)
  const { slug, block, counts, estimate } = snapshot
  ctl.emit('observation', { slug, block, counts, estimate })
}

// Local disk only. An operator starts this foreground loop with an explicit
// stop time. There are no recurring tasks, server jobs, webhooks or daemons.
export async function maintain(options: Options, ctl: Control, local?: Local) {
  const { targets, ephemeral, allowVoid, once } = options
  checkTargets(targets)
  check((targets[0].net.chainId === 31337) === !!local, 'UNSUPPORTED_ENDPOINT')
  ctl.guard()
  if (options.reconcile) {
    await reconcile(targets, ctl)
    for (const target of targets) observe(target, await inventory(target), ctl)
    return
  }
  // The account is held by this invocation only. Its test faucet is never
  // contacted until a specific eligible market passes independent review.
  const account = createAccount(targets, allowVoid, ctl, local ?? (ephemeral ? 'ephemeral' : 'fd3'))
  const next = new Map(targets.map((t) => [t, 0]))
  const failures = new Map<Target, number>()
  let receiptFailures = 0
  let completed = 0
  for (;;) {
    ctl.guard()
    try {
      await reconcile(targets, ctl)
      receiptFailures = 0
    } catch (error) {
      const code = errorCode(error)
      if (once || fatal.has(code) || !ctl.journal.pending()) throw error
      ctl.alert(code)
      await ctl.pause(Math.min(300, 15 * 2 ** Math.min(5, receiptFailures++)) * 1000)
      continue
    }
    for (const target of targets) {
      if (!next.has(target) || next.get(target)! > unix()) continue
      ctl.guard()
      let snapshot: Snapshot | undefined
      let retry = 0
      let refresh = false
      const failedGroups = new Set<string>()
      try {
        snapshot = await inventory(target)
        observe(target, snapshot, ctl)
        for (const row of snapshot.markets) {
          if (!row.action) continue
          const group = row.asset + '-' + row.closesAt
          if (failedGroups.has(group)) continue
          ctl.guard()
          const job = { target, id: row.marketId }
          try {
            if (await executeJob(job, account, allowVoid, ctl, local)) completed++
            refresh = true
            // Space consecutive writes, especially siblings sharing a lock.
            if (!local) await ctl.pause(500)
          } catch (error) {
            const code = errorCode(error)
            if (fatal.has(code) || ctl.journal.pending()) throw error
            ctl.alert(code, job)
            failedGroups.add(group)
            const hint = error instanceof ServiceError ? error.retryAfterSeconds : undefined
            retry = Math.max(retry, hint ?? 0, code === 'VOID_DISABLED' ? 900 : 20)
          }
        }
        if (refresh) {
          snapshot = await inventory(target)
          observe(target, snapshot, ctl)
        }
      } catch (error) {
        const code = errorCode(error)
        if (fatal.has(code)) throw error
        ctl.alert(code)
        if (ctl.journal.pending()) {
          if (once) throw error
          break
        }
        retry = Math.max(retry, 20)
      }
      if (retry) {
        const n = (failures.get(target) ?? 0) + 1
        failures.set(target, n)
        const backoff = Math.max(retry, Math.min(600, 20 * 2 ** Math.min(n - 1, 5)))
        next.set(target, unix() + backoff)
        ctl.emit('retry_later', { series: target.slug, afterSeconds: backoff })
        continue
      }
      failures.delete(target)
      const unresolved = snapshot!.markets.filter((m) => !m.result)
      if (!unresolved.length) {
        next.delete(target)
        continue
      }
      const delta = Math.min(
        ...unresolved.map((m) =>
          m.action ? 5 : Math.max(2, (m.nextCheckAt ?? m.eligibleAt) - snapshot!.block.time),
        ),
      )
      next.set(target, unix() + Math.min(delta, 1800))
    }
    if (ctl.journal.pending()) continue
    if (once || !next.size) {
      ctl.emit('sweep_complete', {
        completed,
        remainingSeries: [...next.keys()].map((t) => t.slug),
        paidWei: String(ctl.journal.spent(account.address)),
        allResolved: !next.size,
      })
      if (failures.size) throw new KeeperError('INCOMPLETE_SWEEP')
      return
    }
    const at = Math.min(...next.values())
    ctl.emit('waiting', { nextReadUtc: new Date(at * 1000).toISOString(), remainingSeries: next.size })
    await ctl.pause(Math.max(0, at - unix()) * 1000)
  }
}
