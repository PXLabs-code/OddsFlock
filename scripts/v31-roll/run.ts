import { existsSync } from 'node:fs'
import { zeroAddress } from 'viem'
import { V3Reader } from '../../src/v3/reader'
import { errorCode, type Control, type Report } from '../v31-keeper/control'
import { check } from '../v31-keeper/policy'
import { keeperFiles, occupied, tip, trustRoot } from './anchor'
import { appendPins, certificateFile, load, pendingFile, persist } from './files'
import {
  official,
  phase,
  plans,
  type Certificate,
  type Context,
  type RecordRoll,
  type Round,
  type Spec,
} from './plan'
import { readRoll, verifyCertificate, type Pending } from './verify'

export async function inspect(ctx: Context, rounds: Round[], emit: Report) {
  await trustRoot(ctx, rounds)
  for (const round of rounds)
    for (const spec of plans(ctx, round)) {
      const reader = await V3Reader.open(spec.source.net)
      const m = await reader.market(spec.source.id)
      const { head, seconds, wall } = await tip(ctx)
      const next = await occupied(ctx, spec, head.number)
      await reader.confirm()
      emit('roll_inventory', {
        slug: spec.slug,
        source: spec.source.slug,
        id: spec.source.id,
        sourceResult: m.result,
        proofHash: m.proofHash,
        matchingDaily: spec.daily?.id,
        factory: ctx.factory,
        chainId: ctx.chainId,
        block: String(head.number),
        period: spec.period,
        eligibleAt: spec.opensAt,
        submitBefore: spec.expiresAt,
        nextClose: spec.nextClose,
        phase: next !== zeroAddress ? 'occupied' : phase(spec, seconds, wall),
        nextContract: next === zeroAddress ? null : next,
      })
    }
}

async function waitFor(ctx: Context, spec: Spec, root: string, ctl: Control) {
  for (;;) {
    ctl.guard()
    const { head, seconds, wall } = await tip(ctx)
    check((await occupied(ctx, spec, head.number)) === zeroAddress, 'ALREADY_LISTED')
    const stage = phase(spec, seconds, wall)
    check(stage !== 'expired', 'OUTSIDE_WINDOW')
    const archived = keeperFiles(root, spec).every((p) => existsSync(p))
    if (stage === 'ready' && archived) return
    check(ctx === official, stage === 'ready' ? 'MISSING_RECEIPTS' : 'TOO_EARLY')
    const wait =
      stage === 'ready' ? 15 : Math.min(900, Math.max(1, spec.opensAt - Math.min(seconds, wall)))
    ctl.emit('roll_waiting', { slug: spec.slug, stage, archived, afterSeconds: wait })
    await ctl.pause(wait * 1000)
  }
}

async function retryReads<T>(ctx: Context, ctl: Control, op: () => Promise<T>) {
  for (let tries = 0; ; tries++) {
    ctl.guard()
    try {
      return await op()
    } catch (error) {
      const code = errorCode(error)
      if (
        ctx !== official ||
        ![
          'REORG',
          'STALE_BLOCK',
          'WRONG_CHAIN',
          'UNCONFIRMED_ROLL',
          'ARCHIVE_UNAVAILABLE',
          'REQUEST_FAILED',
          'RATE_LIMITED',
          'OPERATION_UNAVAILABLE',
          'FAUCET_NOT_CONFIRMED',
          'RECEIPT_PENDING',
        ].includes(code) ||
        (error instanceof Error && error.name === 'AssertionError')
      )
        throw error
      ctl.alert(code)
      await ctl.pause(Math.min(60, 2 * 2 ** Math.min(5, tries)) * 1000)
    }
  }
}

export async function execute(
  ctx: Context,
  rounds: Round[],
  keeperPath: string,
  ctl: Control,
  append = false,
  reconcile = false,
) {
  check(!append || ctx === official, 'LOOPBACK_REQUIRED')
  check(!reconcile || !append, 'RECONCILE_ONLY')
  check(keeperPath !== ctl.journal.dir, 'SEPARATE_STATE_REQUIRED')
  await retryReads(ctx, ctl, () => trustRoot(ctx, rounds))
  const sender = reconcile ? undefined : (await import('./submit')).rollSigner(ctx, ctl, keeperPath)
  const certificates: Certificate[] = []
  for (const round of rounds) {
    const specs = plans(ctx, round)
    const records: RecordRoll[] = []
    // Verify both assets before the first application write. A reconciliation
    // never loads the signer module, calls the archive or initiates funding.
    if (sender)
      for (const [index, spec] of specs.entries()) {
        if (!existsSync(pendingFile(ctl.journal.dir, spec.slug))) {
          await retryReads(ctx, ctl, () => waitFor(ctx, spec, keeperPath, ctl))
          await retryReads(ctx, ctl, () => sender.authorize(round, index))
        }
      }
    for (const [index, spec] of specs.entries()) {
      const path = pendingFile(ctl.journal.dir, spec.slug)
      const pending = await retryReads(ctx, ctl, async () => {
        if (existsSync(path)) return load<Pending>(path)
        check(sender, 'MISSING_RESERVATION')
        await waitFor(ctx, spec, keeperPath, ctl)
        return sender.submit(round, index)
      })
      ctl.emit('roll_reconciling', { series: spec.slug, hash: pending.hash })
      const record = await retryReads(ctx, ctl, () => readRoll(ctx, spec, pending))
      const { from, gasUsed, gasPrice, hash, block } = record.receipt
      const fee = BigInt(gasUsed) * BigInt(gasPrice)
      sender?.confirm(from, hash, fee)
      ctl.emit('roll_confirmed', {
        series: spec.slug,
        hash,
        block,
        feeWei: String(fee),
        contract: record.pin.address,
      })
      records.push(record)
    }
    const item: Certificate = {
      format: 'predictx-roll/1',
      chainId: ctx.chainId,
      factory: ctx.factory,
      oracle: ctx.oracle,
      round,
      records,
    }
    const verified = await retryReads(ctx, ctl, () => verifyCertificate(ctx, item))
    ctl.guard()
    persist(certificateFile(ctl.journal.dir, round), verified)
    certificates.push(verified)
    ctl.emit('roll_certificate', { round, contracts: verified.records.map((r) => r.pin.address) })
    if (append) {
      ctl.guard()
      const added = await appendPins(verified, () => ctl.guard())
      ctl.emit('roll_registry_updated', { round, added })
    }
  }
  return certificates
}
